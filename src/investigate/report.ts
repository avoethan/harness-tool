/**
 * Read an investigation report (Markdown the agent wrote) into its sections,
 * findings, citations and commands. Pure text work: no file or git access
 * here (see ./check.ts for what is checked against the repositories).
 *
 * The grammar is small on purpose, so the check is mechanical:
 *
 *   ## Question | ## Short answer | ## Findings | ## Evidence | ## Open questions |
 *   ## Not checked | ## Follow-up tickets (a Spike)        level-2 headings, in this order
 *
 *   a finding     a top-level list item under ## Findings that starts with a certainty
 *                 label: [C1 stated] [C2 read] [C3 traced] [C4 ran] [C5 reproduced]
 *   a citation    a code span that is exactly `repo/path/to/file.ext:12` or `...:12-20`
 *   a command     a code span that starts with "$ " (`$ npm test -- -t retry`); under
 *                 ## Evidence also a line that starts with "$ "
 *   an open question    a list item that carries "Default: ..."
 *   a follow-up ticket  a "### <title>" heading, then a list of acceptance criteria
 *
 * A peer review of a pull request (`parseReport(text, 'review')`) is the same grammar with
 * other sections and a stricter finding:
 *
 *   ## Pull request | ## Proposed verdict | ## Summary | ## Findings | ## Needs your eyes |
 *   ## Checked | ## Not checked
 *
 *   a review finding   label, then a class tag [correctness] [criteria] or [standards], then
 *                      optionally [pre-existing] and [small], the comment, and its place as the
 *                      citation at the end:
 *                      - [C3 traced] [correctness] The empty list returns 500 (`src/api/stock.ts:42`).
 *                      The comment may run over several paragraphs inside the list item (and
 *                      hold a fenced block); it is posted as written, so its paragraphs are kept.
 *   no findings        the single line "None." under ## Findings
 *   the commands       shown under ## Checked (a review has no ## Evidence)
 *
 * The replies to the comments on the user's own pull request (`parseReport(text, 'replies')`):
 *
 *   ## Summary | ## Threads | ## Open questions | ## Checked | ## Not checked
 *
 *   an entry           a top-level list item under ## Threads: the thread it is for, how it is known,
 *                      what was done, then the reply as it would be posted:
 *                      - [T2] [C4 ran] [changed] With an empty list this returned `null` ... (`src/api/stock.ts:42`)
 *                      [changed] [answer] [kept] carry a certainty label and evidence; [ask] (a question
 *                      back) and [none] (no reply needed, with the reason) need neither.
 */
import { sha256 } from '../lib/hash';

export const LEVEL_WORDS = ['stated', 'read', 'traced', 'ran', 'reproduced'] as const;
/** `[C1 stated]` ... `[C5 reproduced]`. */
export const LABELS: readonly string[] = LEVEL_WORDS.map((w, i) => `[C${i + 1} ${w}]`);

export function labelOf(level: number): string {
  return LABELS[level - 1] ?? `[C${level}]`;
}

export const SECTION_NAMES = ['Question', 'Short answer', 'Findings', 'Evidence', 'Open questions', 'Not checked'] as const;
export const FOLLOW_UP = 'Follow-up tickets';

/** The sections of a review report, in order. `Needs your eyes` is required only when sensitive files were found. */
export const REVIEW_SECTION_NAMES = ['Pull request', 'Proposed verdict', 'Summary', 'Findings', 'Needs your eyes', 'Checked', 'Not checked'] as const;
export const NEEDS_EYES = 'Needs your eyes';
export const REVIEW_CLASSES = ['correctness', 'criteria', 'standards'] as const;
export type ReviewClass = (typeof REVIEW_CLASSES)[number];
export const REVIEW_VERDICTS = ['approve', 'request changes', 'comment'] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
export type ReportKind = 'review' | 'replies';

/** The sections of a replies report, in order. */
export const REPLIES_SECTION_NAMES = ['Summary', 'Threads', 'Open questions', 'Checked', 'Not checked'] as const;
/** What an entry did with its thread. */
export const REPLY_KINDS = ['changed', 'answer', 'kept', 'ask', 'none'] as const;
export type ReplyKind = (typeof REPLY_KINDS)[number];

/** What an entry of a replies report carries beside the label and the evidence. */
export interface ReplyEntry {
  /** `T3`: the thread the entry is for; null when the item names none. */
  thread: string | null;
  /** What was done; null when the tag is missing or is not one of the five. */
  kind: ReplyKind | null;
  /** What stands where a tag should be (`[fixed it]`), when it is none of the tags an entry has. */
  badTag?: string;
  /** The reply as it would be posted (for [none]: the reason): the item without its tags, paragraphs and fenced blocks kept. */
  text: string;
}

/** What a review finding carries beside the investigation's label and evidence. */
export interface ReviewFinding {
  /** The class tag after the label, or null when there is none or it is not one of the three. */
  klass: ReviewClass | null;
  /** What stands where the class tag should be (`[style]`), when it is not one of the three. */
  badTag?: string;
  /** A second class tag after the first (`[standards]`): it is not part of the comment, and the check asks for one class. */
  extraClass?: string;
  /** Tagged `[pre-existing]`: about code the pull request did not change (it goes into the review body, not onto a line). */
  preExisting: boolean;
  /** Tagged `[small]`: a point the author can leave as it is (a short comment that says so). */
  small: boolean;
  /** The comment text as it is posted: the finding without its label, its tags and its closing citation, paragraphs and fenced blocks kept. */
  comment: string;
  /** The last citation is the last thing in the item (only closing punctuation after it). */
  citationLast: boolean;
}

export interface Line {
  /** 1-based line number in the report. */
  n: number;
  text: string;
  /** Inside a fenced code block (the fence lines included). */
  fenced: boolean;
}

export interface Section {
  /** The canonical name when it is one of the known sections, else the heading text. */
  name: string;
  known: boolean;
  line: number;
  body: Line[];
}

export interface Item {
  line: number;
  /** The item's text on one line (continuation lines joined). */
  text: string;
  /** The same text with its paragraphs kept (a blank line between them) and fenced blocks as written. */
  rich: string;
  /** The lines of the item's fenced blocks (they are not part of `text`). */
  fencedText?: string;
}

export interface Citation {
  raw: string;
  path: string;
  from: number;
  to: number;
  /** No slash in the path: a citation only when the file exists (see `citationOf`). */
  weak?: boolean;
}

export interface Finding extends Item {
  /** 1-based position in the list. */
  n: number;
  /** 1..5, or null when the item does not start with a valid label. */
  level: number | null;
  /** What stands where the label should be (`[C2 traced]`), when it is not a valid label. */
  badLabel?: string;
  /** The text after the label. */
  claim: string;
  /** Eight hex of the claim's hash: how a second reader names it (for a finding the label is not part of it; for a reply it is). */
  id: string;
  /** The whole hash the id is the start of: what an accepted verdict is bound to. */
  full: string;
  /** A reply's words without its certainty label: two readings of the same words are known as that, whatever the label. */
  words?: string;
  /** The same without the finding's place (its closing citation and the line numbers in its words). */
  loose: string;
  citations: Citation[];
  commands: string[];
  /** The commands the finding's own fenced blocks show with what they printed (a "$ " line with output under it). */
  shownCommands: string[];
  /** A `path:line` written outside a code span (not counted as evidence; the check says so). */
  bareCitation?: string;
  /** A review report only. */
  review?: ReviewFinding;
  /** A replies report only. */
  reply?: ReplyEntry;
}

export interface FollowUp {
  title: string;
  line: number;
  criteria: Item[];
}

export interface ParsedReport {
  /** Lines before the first level-2 heading that are neither blank nor a `# title`. */
  preamble: Line[];
  sections: Section[];
  findings: Finding[];
  /** The commands the Evidence section shows, whitespace collapsed. */
  evidenceCommands: string[];
  openQuestions: Item[];
  /** A round of replies: lines under "## Threads" that stand at the margin after an entry and belong to none. */
  stray?: Line[];
  followUps: FollowUp[];
  /** The short answer starts with "Inconclusive". */
  inconclusive: boolean;
  /** What follows "Inconclusive:" (empty when nothing does). */
  missing: string;
  /** A review report only. */
  review?: {
    /** The proposed verdict, or null when the section does not start with one of the three. */
    verdict: ReviewVerdict | null;
    /** What follows the verdict word: the one line why. */
    verdictWhy: string;
    /** `## Findings` holds the line "None." (no findings is a legal result). */
    findingsNone: boolean;
    /** The list items under `## Needs your eyes`. */
    eyes: Item[];
  };
}

const HEADING2_RE = /^##\s+(.+?)\s*#*\s*$/;
const HEADING3_RE = /^###\s+(.+?)\s*#*\s*$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const ITEM_RE = /^(?:[-*+]|\d{1,3}[.)])\s+(\S.*)$/;
const LABEL_RE = /^\[C([1-5]) (stated|read|traced|ran|reproduced)\]\s*/;
const LABEL_LIKE_RE = /^(\[[^\]\n]{0,40}\]|\*\*\[[^\]\n]{0,40}\]\*\*|C[1-5]\b[^\s]*)/;
// a path may hold spaces (`src/My Component.tsx:2`), and a column after the line (`file.ts:2:5`) is read and dropped
// (never in its first part: `see app/x.ts:12` is prose with a path in it)
const CITATION_RE = /^([^\s:`/]+(?:\/[^:`]*[^\s:`])?):(\d{1,7})(?:-(\d{1,7}))?(?::\d{1,5})?$/;
const BARE_CITATION_RE = /(?:^|[\s(])((?:[\w.@+-]+\/)+[\w.@+-]+:\d{1,7}(?:-\d{1,7})?)(?=$|[\s),.;])/;

export function normSpace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** The level-2 sections a report of this kind may have, in order. */
export function sectionOrder(kind?: ReportKind): string[] {
  return kind === 'review' ? [...REVIEW_SECTION_NAMES] : kind === 'replies' ? [...REPLIES_SECTION_NAMES] : [...SECTION_NAMES, FOLLOW_UP];
}

function canonical(heading: string, kind?: ReportKind): { name: string; known: boolean } {
  const h = normSpace(heading).toLowerCase();
  for (const n of sectionOrder(kind)) if (n.toLowerCase() === h) return { name: n, known: true };
  return { name: normSpace(heading), known: false };
}

/** The lines of a report, each marked when it is inside a fenced code block. */
export function reportLines(text: string): Line[] {
  const out: Line[] = [];
  let fence: string | null = null;
  text
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .forEach((t, i) => {
      const m = FENCE_RE.exec(t);
      if (fence) {
        out.push({ n: i + 1, text: t, fenced: true });
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length && t.trim() === m[1]) fence = null;
      } else if (m) {
        fence = m[1];
        out.push({ n: i + 1, text: t, fenced: true });
      } else out.push({ n: i + 1, text: t, fenced: false });
    });
  return out;
}

/** The top-level list items of a run of lines (indented and continuation lines belong to the item above; a heading ends it). */
export function itemsOf(lines: Line[], stray?: Line[]): Item[] {
  const out: Item[] = [];
  let cur: { line: number; parts: string[]; fenced: string[]; rich: RichLine[] } | null = null;
  // with `stray`: a paragraph that starts at the margin after a blank line is not part of the item above it (as in
  // Markdown); it is collected there, so that the check can say that it belongs to no item
  let blank = false;
  let loose = false;
  const close = () => {
    if (cur) out.push({ line: cur.line, text: normSpace(cur.parts.join(' ')), rich: richText(cur.rich), ...(cur.fenced.length ? { fencedText: cur.fenced.join('\n') } : {}) });
    cur = null;
  };
  for (const l of lines) {
    const m = l.fenced ? null : ITEM_RE.exec(l.text);
    const empty = !l.fenced && !l.text.trim();
    if (stray && !l.fenced && !m && !empty && !/^\s/.test(l.text) && !/^#{1,6}\s/.test(l.text) && (loose || (cur && blank))) {
      close();
      loose = true;
      stray.push(l);
      blank = false;
      continue;
    }
    if (empty) {
      blank = true;
      loose = false;
    } else blank = false;
    if (m) {
      close();
      loose = false;
      cur = { line: l.n, parts: [m[1]], fenced: [], rich: [{ text: m[1].trim(), fenced: false }] };
    } else if (!l.fenced && /^#{1,6}\s/.test(l.text)) close();
    else if (cur) {
      // the one-line text is the prose only: a fenced block is code, and its backticks are not code spans
      if (l.fenced) cur.fenced.push(l.text.trim());
      else if (l.text.trim()) cur.parts.push(l.text.trim());
      cur.rich.push({ text: l.fenced ? l.text.replace(/\s+$/, '') : l.text.trim(), fenced: l.fenced });
    }
  }
  close();
  return out;
}

interface RichLine {
  text: string;
  fenced: boolean;
}

/** An item's lines as paragraphs: a blank line ends one, a fenced block and a nested list line stand on their own lines. */
function richText(parts: RichLine[]): string {
  const blocks: string[] = [];
  let para: string[] = [];
  let fence: string[] | null = null;
  // a fenced block is indented as far as its opening fence; that much is taken off each of its lines (code keeps the rest)
  let indent = 0;
  const flush = () => {
    if (para.length) blocks.push(para.map(normSpace).join('\n'));
    para = [];
  };
  for (const p of parts) {
    if (p.fenced) {
      if (!fence) {
        flush();
        fence = [];
        indent = p.text.length - p.text.trimStart().length;
      }
      let i = 0;
      while (i < indent && p.text[i] === ' ') i++;
      fence.push(p.text.slice(i));
      continue;
    }
    if (fence) {
      blocks.push(fence.join('\n'));
      fence = null;
    }
    if (!p.text) {
      flush();
      continue;
    }
    if (!para.length || /^(?:[-*+]\s|\d{1,3}[.)]\s|>|\|)/.test(p.text)) para.push(p.text);
    else para[para.length - 1] += ` ${p.text}`;
  }
  if (fence) blocks.push(fence.join('\n'));
  flush();
  return blocks.join('\n\n');
}

/** A text with its fenced blocks blanked out (same length, same line breaks), for reading the prose around them. */
export function maskFences(text: string): string {
  let fence: string | null = null;
  return text
    .split('\n')
    .map((line) => {
      const m = FENCE_RE.exec(line);
      if (fence) {
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) fence = null;
        return ' '.repeat(line.length);
      }
      if (m) {
        fence = m[1];
        return ' '.repeat(line.length);
      }
      return line;
    })
    .join('\n');
}

/** The code spans of a line of text (single backticks). */
export function codeSpans(text: string): string[] {
  return [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
}

/**
 * A code span that is a citation (`path:line` or `path:from-to`), or null. A URL is not one. A span
 * without a slash (`package.json:12`, but also `localhost:3000`) is `weak`: the check counts it only
 * when it names a file that exists.
 */
export function citationOf(span: string): Citation | null {
  const m = CITATION_RE.exec(span);
  if (!m) return null;
  const p = m[1].replace(/\\/g, '/');
  if (p.includes('://') || /^\d+(\.\d+)*$/.test(p)) return null;
  const from = Number(m[2]);
  return { raw: span, path: p, from, to: m[3] === undefined ? from : Number(m[3]), ...(p.includes('/') ? {} : { weak: true }) };
}

/** A code span (or a line) that is a command (`$ npm test`), or null. */
export function commandOf(span: string): string | null {
  const m = /^\$\s+(\S.*)$/.exec(span);
  return m ? normSpace(m[1]) : null;
}

/** The commands a finding's fenced blocks show with what they printed: a "$ " line with at least one line under it in the same block. */
function shownInBlocks(fenced: string): string[] {
  const out: string[] = [];
  let pending: string | null = null;
  for (const raw of fenced.split('\n')) {
    const line = raw.trim();
    if (FENCE_RE.test(line)) {
      pending = null;
      continue;
    }
    const cmd = commandOf(line);
    if (cmd) pending = cmd;
    else if (line && pending) {
      if (!out.includes(pending)) out.push(pending);
      pending = null;
    }
  }
  return out;
}

export function claimHash(claim: string): string {
  return sha256(normSpace(claim));
}

export function claimId(claim: string): string {
  return claimHash(claim).slice(0, 8);
}

/**
 * The id of a finding with its place taken out: the closing citation, and every "line 12" in its words. When a second
 * reader says a comment holds and belongs on another line, moving it there changes nothing else, and this id shows that.
 */
export function looseClaimId(claim: string, fenced = ''): string {
  const spans = [...claim.matchAll(/`([^`\n]+)`/g)];
  let text = claim;
  for (let i = spans.length - 1; i >= 0; i--) {
    if (!citationOf(spans[i][1].trim())) continue;
    const at = spans[i].index ?? 0;
    text = claim.slice(0, at) + claim.slice(at + spans[i][0].length);
    break;
  }
  text = text.replace(/\blines? \d+(?:\s?(?:-|\u2013|to|and)\s?\d+)?/gi, 'line #');
  return sha256(normSpace(fenced ? `${text}\n${fenced}` : text)).slice(0, 8);
}

const TAG_RE = /^\[([^\]\n]{1,40})\]\s*/;
const PRE_EXISTING_RE = /^pre[-_ ]?existing$/i;
/** `[small]`, and the words people write for the same thing. */
const SMALL_RE = /^(?:small|minor|optional|nit|non[-_ ]?blocking)$/i;

/**
 * The review part of a finding: its class tag, `[pre-existing]`, `[small]`, and the comment without tags and
 * closing citation. `claim` is the finding after its label with its paragraphs kept (`Item.rich`).
 */
function reviewFindingOf(claim: string): ReviewFinding {
  let rest = claim;
  let klass: ReviewClass | null = null;
  let badTag: string | undefined;
  let extraClass: string | undefined;
  let preExisting = false;
  let small = false;
  // the tags in front, in any order: one class tag, and optionally [pre-existing] and [small].
  // A second class tag is read as a tag too (the check asks for one class), so that it is not posted as a word of the comment.
  for (let i = 0; i < 4; i++) {
    const m = TAG_RE.exec(rest);
    if (!m) break;
    const word = normSpace(m[1]).toLowerCase();
    const isClass = (REVIEW_CLASSES as readonly string[]).includes(word);
    if (PRE_EXISTING_RE.test(word) && !preExisting) preExisting = true;
    else if (SMALL_RE.test(word) && !small) small = true;
    else if (isClass && !klass && !badTag) klass = word as ReviewClass;
    else if (isClass && klass && !extraClass) extraClass = `[${word}]`;
    else if (!klass && !badTag) badTag = `[${m[1]}]`;
    else break;
    rest = rest.slice(m[0].length);
  }
  // the closing citation: the last code span that is a citation, with only closing punctuation after it
  // (read in the prose only: nothing inside a fenced block is a citation)
  let comment = rest;
  let citationLast = false;
  const prose = maskFences(rest);
  const spans = [...prose.matchAll(/`([^`\n]+)`/g)];
  for (let i = spans.length - 1; i >= 0; i--) {
    if (!citationOf(spans[i][1].trim())) continue;
    const after = prose.slice((spans[i].index ?? 0) + spans[i][0].length);
    citationLast = /^[\s).,;:\]?!]*$/.test(after);
    if (citationLast) {
      comment = rest.slice(0, spans[i].index ?? 0).replace(/[\s(,;:[]+$/, '');
      const shown = maskFences(comment);
      const open = (shown.match(/\(/g) ?? []).length - (shown.match(/\)/g) ?? []).length;
      if (open > 0) comment += ')'.repeat(open);
      // a sentence gets its closing mark (the one written after the citation, else a full stop);
      // a comment that ends with a fenced block is left as it is
      if (comment && /\S$/.test(shown) && !/[.!?]$/.test(comment)) comment += after.includes('?') ? '?' : '.';
    }
    break;
  }
  return { klass, ...(badTag ? { badTag } : {}), ...(extraClass ? { extraClass } : {}), preExisting, small, comment: comment.replace(/\n{3,}/g, '\n\n').trim(), citationLast };
}

const VERDICT_RE = /^[\s*_`'"]*(approve|request[-\s]+changes|comment)(?![A-Za-z])[\s*_`'".:,;-]*/i;

/** The proposed verdict of a review: the section starts with one of the three words, then one line why. */
function verdictOf(text: string): { verdict: ReviewVerdict | null; why: string } {
  const flat = normSpace(text);
  const m = VERDICT_RE.exec(flat);
  if (!m) return { verdict: null, why: '' };
  const w = m[1].toLowerCase().replace(/[-\s]+/g, ' ');
  return { verdict: w as ReviewVerdict, why: flat.slice(m[0].length).trim() };
}

/** The words people write for each kind of entry. */
const REPLY_KIND_WORDS: Record<string, ReplyKind> = {
  changed: 'changed', change: 'changed', fixed: 'changed', done: 'changed',
  answer: 'answer', answered: 'answer', answers: 'answer',
  kept: 'kept', keep: 'kept', 'kept as is': 'kept', 'no change': 'kept',
  ask: 'ask', asks: 'ask', question: 'ask',
  none: 'none', 'no reply': 'none',
};

/**
 * The tags an entry of a replies report starts with, in any order: its thread (`[T3]`), a certainty label and what
 * was done (`[changed]`). `rest` is the text after them.
 */
export function replyHeadOf(text: string): { thread: string | null; level: number | null; badLabel?: string; kind: ReplyKind | null; badTag?: string; rest: string } {
  let rest = text;
  let thread: string | null = null;
  let level: number | null = null;
  let badLabel: string | undefined;
  let kind: ReplyKind | null = null;
  let badTag: string | undefined;
  let ownLine = false;
  for (let i = 0; i < 4; i++) {
    const m = TAG_RE.exec(rest);
    if (!m) break;
    const word = normSpace(m[1]);
    const lm = /^C([1-5]) (stated|read|traced|ran|reproduced)$/.exec(word);
    const k = REPLY_KIND_WORDS[word.toLowerCase()];
    if (/^T\d{1,3}$/i.test(word) && !thread) thread = `T${Number(word.slice(1))}`;
    else if (lm && LEVEL_WORDS[Number(lm[1]) - 1] === lm[2] && level === null && !badLabel) level = Number(lm[1]);
    else if (/^C[1-5]\b/i.test(word) && level === null && !badLabel) badLabel = `[${m[1]}]`;
    else if (k && !kind && !badTag) kind = k;
    else if (!kind && !badTag) badTag = `[${m[1]}]`;
    else break;
    rest = rest.slice(m[0].length);
    ownLine = m[0].includes('\n');
  }
  // "[T2] [kept]: I kept it" and "[T2] [kept] - I kept it": the mark after the tags is not part of the reply. A reply
  // that starts on the next line keeps its first character: there a "-" is the first bullet of a list.
  if ((thread || kind) && !ownLine) rest = rest.replace(/^[ \t]*[:\u2013\u2014-][ \t]+/, '');
  return { thread, level, ...(badLabel ? { badLabel } : {}), kind, ...(badTag ? { badTag } : {}), rest };
}

/** An entry of a replies report: the tags in front in any order, then the reply. */
function replyEntryOf(item: Item, n: number): Finding {
  const head = replyHeadOf(item.text);
  const rich = replyHeadOf(item.rich).rest.replace(/\n{3,}/g, '\n\n').trim();
  // what the reader is shown: the thread, what was done and the words
  const claim = `${head.thread ? `[${head.thread}] ` : ''}${head.kind ? `[${head.kind}] ` : ''}${head.rest}`;
  // what a verdict is bound to: those, the block under it, and the label (the user is told how each reply is known)
  const bound = `${head.level ? `[C${head.level}] ` : ''}${item.fencedText ? `${claim}\n${item.fencedText}` : claim}`;
  const citations: Citation[] = [];
  const commands: string[] = [];
  for (const s of codeSpans(head.rest)) {
    const cmd = commandOf(s);
    if (cmd) {
      if (!commands.includes(cmd)) commands.push(cmd);
      continue;
    }
    const c = citationOf(s);
    if (c) citations.push(c);
  }
  for (const line of (item.fencedText ?? '').split('\n')) {
    const cmd = commandOf(line);
    if (cmd && !commands.includes(cmd)) commands.push(cmd);
  }
  const bare = BARE_CITATION_RE.exec(head.rest.replace(/`[^`\n]*`/g, ' '));
  return {
    ...item,
    n,
    level: head.level,
    ...(head.badLabel ? { badLabel: head.badLabel } : {}),
    claim,
    id: claimId(bound),
    full: claimHash(bound),
    words: claimHash(item.fencedText ? `${claim}\n${item.fencedText}` : claim),
    loose: looseClaimId(claim, item.fencedText ?? ''),
    citations,
    commands,
    shownCommands: shownInBlocks(item.fencedText ?? ''),
    ...(bare ? { bareCitation: bare[1] } : {}),
    reply: { thread: head.thread, kind: head.kind, ...(head.badTag ? { badTag: head.badTag } : {}), text: rich },
  };
}

function findingOf(item: Item, n: number, kind?: ReportKind): Finding {
  if (kind === 'replies') return replyEntryOf(item, n);
  // the word must be the one of its level: `[C2 traced]` does not say which of the two is meant
  const any = LABEL_RE.exec(item.text);
  const lm = any && LEVEL_WORDS[Number(any[1]) - 1] === any[2] ? any : null;
  const claim = lm ? item.text.slice(lm[0].length) : item.text;
  const citations: Citation[] = [];
  const commands: string[] = [];
  for (const s of codeSpans(item.text)) {
    const cmd = commandOf(s);
    if (cmd) {
      if (!commands.includes(cmd)) commands.push(cmd);
      continue;
    }
    const c = citationOf(s);
    if (c) citations.push(c);
  }
  // inside a fenced block of the finding, a line that starts with "$ " is a command too (as under "## Evidence")
  for (const line of (item.fencedText ?? '').split('\n')) {
    const cmd = commandOf(line);
    if (cmd && !commands.includes(cmd)) commands.push(cmd);
  }
  const bare = BARE_CITATION_RE.exec(item.text.replace(/`[^`\n]*`/g, ' '));
  const like = lm ? null : LABEL_LIKE_RE.exec(item.text);
  return {
    ...item,
    n,
    level: lm ? Number(lm[1]) : null,
    ...(like ? { badLabel: like[1] } : {}),
    claim,
    // a fenced block is part of what a second reader's verdict is bound to
    id: claimId(item.fencedText ? `${claim}\n${item.fencedText}` : claim),
    full: claimHash(item.fencedText ? `${claim}\n${item.fencedText}` : claim),
    loose: looseClaimId(claim, item.fencedText ?? ''),
    citations,
    commands,
    shownCommands: shownInBlocks(item.fencedText ?? ''),
    ...(bare ? { bareCitation: bare[1] } : {}),
    ...(kind === 'review' ? { review: reviewFindingOf(lm ? item.rich.replace(LABEL_RE, '') : item.rich) } : {}),
  };
}

/** The commands the Evidence section shows: a code span that starts with "$ ", or a line that does (after a list marker). */
function evidenceCommandsOf(lines: Line[]): string[] {
  const out: string[] = [];
  const add = (c: string | null) => {
    if (c && !out.includes(c)) out.push(c);
  };
  for (const l of lines) {
    const spans = l.fenced ? [] : codeSpans(l.text).map(commandOf).filter((c): c is string => !!c);
    if (spans.length) spans.forEach(add);
    else add(commandOf(l.text.trim().replace(/^[-*+]\s+/, '')));
  }
  return out;
}

function followUpsOf(lines: Line[]): FollowUp[] {
  const out: FollowUp[] = [];
  let cur: { title: string; line: number; body: Line[] } | null = null;
  const close = () => {
    if (cur) out.push({ title: cur.title, line: cur.line, criteria: itemsOf(cur.body) });
  };
  for (const l of lines) {
    const m = l.fenced ? null : HEADING3_RE.exec(l.text);
    if (m) {
      close();
      cur = { title: normSpace(m[1]), line: l.n, body: [] };
    } else if (cur) cur.body.push(l);
  }
  close();
  return out;
}

export function sectionOf(r: ParsedReport, name: string): Section | undefined {
  return r.sections.find((s) => s.known && s.name === name);
}

/** The section's text without blank lines. */
export function sectionText(s: Section | undefined): string {
  return s ? s.body.map((l) => l.text.trim()).filter(Boolean).join('\n') : '';
}

/** Read a report. `kind: 'review'` reads the sections and the findings of a peer review; without it, an investigation. */
export function parseReport(text: string, kind?: ReportKind): ParsedReport {
  const lines = reportLines(text);
  const preamble: Line[] = [];
  const sections: Section[] = [];
  let cur: Section | null = null;
  for (const l of lines) {
    const m = l.fenced ? null : HEADING2_RE.exec(l.text);
    if (m) {
      const c = canonical(m[1], kind);
      cur = { name: c.name, known: c.known, line: l.n, body: [] };
      sections.push(cur);
    } else if (cur) cur.body.push(l);
    else if (l.text.trim() && !/^#\s+\S/.test(l.text)) preamble.push(l);
  }
  const r: ParsedReport = { preamble, sections, findings: [], evidenceCommands: [], openQuestions: [], followUps: [], inconclusive: false, missing: '' };
  // a reply is posted word for word: a line that only looks like part of the entry above it is not taken into it
  const stray: Line[] = [];
  r.findings = itemsOf(sectionOf(r, kind === 'replies' ? 'Threads' : 'Findings')?.body ?? [], kind === 'replies' ? stray : undefined).map((it, i) => findingOf(it, i + 1, kind));
  if (stray.length) r.stray = stray;
  r.evidenceCommands = evidenceCommandsOf(sectionOf(r, kind ? 'Checked' : 'Evidence')?.body ?? []);
  if (kind === 'replies') {
    r.openQuestions = itemsOf(sectionOf(r, 'Open questions')?.body ?? []);
    return r;
  }
  if (kind === 'review') {
    const v = verdictOf(sectionText(sectionOf(r, 'Proposed verdict')));
    const none = (sectionOf(r, 'Findings')?.body ?? []).some((l) => !l.fenced && /^[\s*_]*none\.?[\s*_]*$/i.test(l.text));
    r.review = { verdict: v.verdict, verdictWhy: v.why, findingsNone: none, eyes: itemsOf(sectionOf(r, NEEDS_EYES)?.body ?? []) };
    return r;
  }
  r.openQuestions = itemsOf(sectionOf(r, 'Open questions')?.body ?? []);
  r.followUps = followUpsOf(sectionOf(r, FOLLOW_UP)?.body ?? []);
  const short = sectionText(sectionOf(r, 'Short answer'));
  const inc = /^[*_]{0,2}inconclusive\b[*_]{0,2}\s*[:.\-]?\s*(.*)$/is.exec(short);
  if (inc) {
    r.inconclusive = true;
    r.missing = normSpace(inc[1]);
  }
  return r;
}
