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
 *                      optionally [pre-existing], the comment, and one citation at the end:
 *                      - [C3 traced] [correctness] The empty list returns 500 (`src/api/stock.ts:42`).
 *   no findings        the single line "None." under ## Findings
 *   the commands       shown under ## Checked (a review has no ## Evidence)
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
export type ReportKind = 'review';

/** What a review finding carries beside the investigation's label and evidence. */
export interface ReviewFinding {
  /** The class tag after the label, or null when there is none or it is not one of the three. */
  klass: ReviewClass | null;
  /** What stands where the class tag should be (`[style]`), when it is not one of the three. */
  badTag?: string;
  /** Tagged `[pre-existing]`: about code the pull request did not change (it goes into the review body, not onto a line). */
  preExisting: boolean;
  /** The comment text: the finding without its label, its tags and its closing citation. */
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
  /** Eight hex of the claim's hash: what a second reader's verdict is bound to (the label is not part of it). */
  id: string;
  citations: Citation[];
  commands: string[];
  /** A `path:line` written outside a code span (not counted as evidence; the check says so). */
  bareCitation?: string;
  /** A review report only. */
  review?: ReviewFinding;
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
  return kind === 'review' ? [...REVIEW_SECTION_NAMES] : [...SECTION_NAMES, FOLLOW_UP];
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
export function itemsOf(lines: Line[]): Item[] {
  const out: Item[] = [];
  let cur: { line: number; parts: string[] } | null = null;
  const close = () => {
    if (cur) out.push({ line: cur.line, text: normSpace(cur.parts.join(' ')) });
    cur = null;
  };
  for (const l of lines) {
    const m = l.fenced ? null : ITEM_RE.exec(l.text);
    if (m) {
      close();
      cur = { line: l.n, parts: [m[1]] };
    } else if (!l.fenced && /^#{1,6}\s/.test(l.text)) close();
    else if (cur && l.text.trim()) cur.parts.push(l.text.trim());
  }
  close();
  return out;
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

export function claimId(claim: string): string {
  return sha256(normSpace(claim)).slice(0, 8);
}

const TAG_RE = /^\[([^\]\n]{1,40})\]\s*/;
const PRE_EXISTING_RE = /^pre[-_ ]?existing$/i;

/** The review part of a finding: its class tag, `[pre-existing]`, and the comment without tags and closing citation. */
function reviewFindingOf(claim: string): ReviewFinding {
  let rest = claim;
  let klass: ReviewClass | null = null;
  let badTag: string | undefined;
  let preExisting = false;
  // up to two tags, in either order: one class tag, and optionally [pre-existing]
  for (let i = 0; i < 2; i++) {
    const m = TAG_RE.exec(rest);
    if (!m) break;
    const word = normSpace(m[1]).toLowerCase();
    if (PRE_EXISTING_RE.test(word) && !preExisting) preExisting = true;
    else if ((REVIEW_CLASSES as readonly string[]).includes(word) && !klass && !badTag) klass = word as ReviewClass;
    else if (!klass && !badTag) badTag = `[${m[1]}]`;
    else break;
    rest = rest.slice(m[0].length);
  }
  // the closing citation: the last code span that is a citation, with only closing punctuation after it
  let comment = rest;
  let citationLast = false;
  const spans = [...rest.matchAll(/`([^`\n]+)`/g)];
  for (let i = spans.length - 1; i >= 0; i--) {
    if (!citationOf(spans[i][1].trim())) continue;
    const after = rest.slice((spans[i].index ?? 0) + spans[i][0].length);
    citationLast = /^[\s).,;:\]]*$/.test(after);
    if (citationLast) {
      comment = rest.slice(0, spans[i].index ?? 0).replace(/[\s(,;:[]+$/, '');
      const open = (comment.match(/\(/g) ?? []).length - (comment.match(/\)/g) ?? []).length;
      if (open > 0) comment += ')'.repeat(open);
      if (comment && !/[.!?]$/.test(comment)) comment += '.';
    }
    break;
  }
  return { klass, ...(badTag ? { badTag } : {}), preExisting, comment: normSpace(comment), citationLast };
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

function findingOf(item: Item, n: number, kind?: ReportKind): Finding {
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
  const bare = BARE_CITATION_RE.exec(item.text.replace(/`[^`\n]*`/g, ' '));
  const like = lm ? null : LABEL_LIKE_RE.exec(item.text);
  return {
    ...item,
    n,
    level: lm ? Number(lm[1]) : null,
    ...(like ? { badLabel: like[1] } : {}),
    claim,
    id: claimId(claim),
    citations,
    commands,
    ...(bare ? { bareCitation: bare[1] } : {}),
    ...(kind === 'review' ? { review: reviewFindingOf(claim) } : {}),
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
  r.findings = itemsOf(sectionOf(r, 'Findings')?.body ?? []).map((it, i) => findingOf(it, i + 1, kind));
  r.evidenceCommands = evidenceCommandsOf(sectionOf(r, kind === 'review' ? 'Checked' : 'Evidence')?.body ?? []);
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
