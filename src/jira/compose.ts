/**
 * Pure text work for `harness jira`: read the facts out of a write-up, and compose the Jira comment and
 * the follow-up ticket drafts; turn the Markdown an agent may write into Jira wiki markup and report
 * what is left (D15); find the lines that look like credentials. No file or network access here
 * (see ./run.ts).
 */
import { findSecrets, redactText } from '../lib/redact';
import { stripHiddenUnicode } from '../lib/unicode';

export const POSTED_BY = 'Posted by the harness from the write-up; details in the pull request';
export const SUMMARY_MAX = 120;
export const MAX_FEEDBACK_TICKETS = 10;

export interface WriteupFacts {
  /** Criterion, check, result (the Artifact column is left out). */
  rows: Array<[string, string, string]>;
  /** The first `Gate:` line of the Verification section, else null. */
  gate: string | null;
  /** The bullets of "Feedback wanted", without the leading dash. */
  feedback: string[];
}

function sectionOf(text: string, heading: string): string[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  if (start < 0) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out;
}

function splitRow(line: string): string[] {
  const t = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return t.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
}

export function readWriteup(text: string): WriteupFacts {
  const ver = sectionOf(text, 'Verification');
  const gate = ver.find((l) => /^Gate:/.test(l.trim()))?.trim() ?? null;
  const rows: Array<[string, string, string]> = [];
  for (const l of ver) {
    if (!l.trim().startsWith('|')) continue;
    const cells = splitRow(l);
    if (cells.length < 3) continue;
    if (cells.every((c) => /^:?-{3,}:?$/.test(c))) continue;
    if (cells[0].toLowerCase() === 'criterion') continue;
    rows.push([cells[0], cells[1], cells[2]]);
  }
  const feedback = sectionOf(text, 'Feedback wanted')
    .map((l) => /^\s*[-*]\s+(.*\S)\s*$/.exec(l)?.[1])
    .filter((x): x is string => !!x);
  return { rows, gate, feedback };
}

/** Text that is safe to send: secrets redacted, hidden characters removed. */
export function clean(s: string): string {
  return redactText(stripHiddenUnicode(s));
}

function wikiLine(s: string): string {
  return clean(s).replace(/\s+/g, ' ').trim().replace(/([{}[\]])/g, '\\$1');
}

/** A table cell in Jira wiki markup: no pipe, no line break, no macro or link brackets. */
function wikiCell(s: string): string {
  return wikiLine(s).replace(/\|/g, '/') || ' ';
}

export function commentBody(facts: WriteupFacts, prUrl: string | null): string {
  const L: string[] = ['h3. Harness verification', ''];
  L.push(facts.gate ? wikiLine(facts.gate) : 'Gate: not recorded in the write-up.');
  L.push('');
  if (facts.rows.length) {
    L.push('||Criterion||Check||Result||');
    for (const r of facts.rows) L.push(`|${wikiCell(r[0])}|${wikiCell(r[1])}|${wikiCell(r[2])}|`);
  } else L.push('(The write-up has no verification table.)');
  L.push('');
  if (prUrl) L.push(`Pull request: ${prUrl}`, '');
  L.push(POSTED_BY);
  return L.join('\n');
}

/** The first sentence, at most `max` characters (cut with an ellipsis). */
export function firstSentence(text: string, max = SUMMARY_MAX): string {
  const t = clean(text).replace(/\s+/g, ' ').replace(/^[-*]\s+/, '').trim();
  const m = /^(.*?[.!?])(\s|$)/.exec(t);
  const s = (m ? m[1] : t).trim();
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

export interface Draft {
  summary: string;
  description: string;
}

export function draftFor(text: string, sourceKey: string | null, prUrl: string | null): Draft {
  const body = clean(text).trim();
  const prefix = sourceKey ? `${sourceKey} follow-up: ` : 'Follow-up: ';
  const see = prUrl ? `; see ${prUrl}` : '';
  const trailer = sourceKey ? `Opened from ${sourceKey} by the harness${see}` : `Opened by the harness${see}`;
  return { summary: prefix + firstSentence(body), description: `${body}\n\n${trailer}` };
}

/** The reason after "BLOCKED: " in the gate's reasons, else null. */
export function blockedReason(reasons: string[]): string | null {
  for (const r of reasons) {
    const m = /^BLOCKED: (.*)$/s.exec(r);
    if (m && m[1].trim()) return m[1].trim();
  }
  return null;
}

export const AC_HEADING = 'h2. Acceptance Criteria';

/** The start of a marked criterion: `# x`, `1. x`, `1) x`, `- x`, `* x`. */
const AC_MARK_RE = /^(#|\d+[.)]|[-*])\s+/;

/** The acceptance criteria as a wiki numbered list, one `# ...` line each. */
export function acceptanceList(lines: string[]): string {
  return lines.map((l) => clean(l).trim()).filter(Boolean).map((l) => `# ${l.replace(AC_MARK_RE, '')}`).join('\n');
}

/**
 * The criteria of an `--acceptance-file`, one entry each (markers kept;
 * `acceptanceList` strips them). A sentence wrapped over several lines stays
 * one criterion:
 *  - some lines are marked (`#`, `1.`, `1)`, `-`, `*`): each marked line
 *    starts an item and an unmarked line joins the item before it;
 *  - no line is marked and blank lines stand between the lines: each block
 *    of lines is one item;
 *  - no line is marked and there is no blank line between them: each line
 *    is one item.
 */
export function acceptanceItems(text: string): string[] {
  const lines = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    // a heading over the list ("# Acceptance criteria", "h2. Acceptance Criteria") is not a criterion
    .filter((l) => !/^(?:#{1,6}|h[1-6]\.)?\s*acceptance criteria:?\s*$/i.test(l));
  const items: string[] = [];
  if (lines.some((l) => AC_MARK_RE.test(l))) {
    let lastNumber: number | null = null;
    for (const l of lines) {
      if (!l) continue;
      // a number starts an item when it is a list number (up to 99, or the next one after the last); a wrapped
      // line that begins "404. otherwise" belongs to the item before it
      const num = /^(\d+)[.)]\s/.exec(l);
      let marked = AC_MARK_RE.test(l);
      if (marked && num) {
        const n = Number(num[1]);
        if (n > 99 && !(lastNumber !== null && n === lastNumber + 1)) marked = false;
        else lastNumber = n;
      }
      if (marked || !items.length) items.push(l);
      else items[items.length - 1] += ` ${l}`;
    }
    return items;
  }
  const blocks = lines.join('\n').trim().split(/\n{2,}/).map((b) => b.split('\n').join(' ').trim()).filter(Boolean);
  return blocks.length > 1 ? blocks : lines.filter(Boolean);
}

/** The preview line: how many criteria, which field (or the description) receives them, and why. */
export function acceptanceWhere(list: string, field: string | null, why: string): string {
  return `Acceptance criteria: ${acceptanceCount(list)}, ${field ? `to the field ${field}` : 'in the description under "Acceptance Criteria"'} (${why})`;
}

/** "1 item" / "3 items": how many criteria a wiki list (`acceptanceList`) holds. */
export function acceptanceCount(list: string): string {
  const n = list.split('\n').filter((l) => l.trim()).length;
  return `${n} item${n === 1 ? '' : 's'}`;
}

/**
 * Where the Acceptance Criteria section is: from its `hN. Acceptance Criteria`
 * heading to the next `hN.` heading (or the end); null when there is none.
 */
export function acceptanceSectionRange(lines: string[]): { start: number; end: number } | null {
  const start = lines.findIndex((l) => /^h[1-6]\.\s*acceptance criteria\s*$/i.test(l.trim()));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^h[1-6]\.\s/.test(lines[i].trim())) {
      end = i;
      break;
    }
  }
  return { start, end };
}

/**
 * The description with its Acceptance Criteria section replaced (or added at
 * the end). The section runs from the heading to the next `h1.`/`h2.` heading.
 */
export function withAcceptanceSection(description: string, acceptance: string): string {
  const lines = description.replace(/\r\n/g, '\n').split('\n');
  const block = `${AC_HEADING}\n${acceptance.trim()}`;
  const range = acceptanceSectionRange(lines);
  if (!range) return `${description.replace(/\s+$/, '')}${description.trim() ? '\n\n' : ''}${block}\n`;
  const { start, end } = range;
  const before = lines.slice(0, start).join('\n').replace(/\s+$/, '');
  const after = lines.slice(end).join('\n').replace(/^\s+/, '');
  return `${before}${before ? '\n\n' : ''}${block}${after ? '\n\n' + after : '\n'}`;
}

/** A field change for people: the old and new text, side by side as lines. */
export function fieldDiff(name: string, before: string, after: string): string {
  if (before === after) return `${name}: unchanged`;
  const show = (t: string) => (t.trim() ? t.replace(/\r\n/g, '\n').split('\n').map((l) => `    ${l}`).join('\n') : '    (empty)');
  return `${name}:\n  before:\n${show(before)}\n  after:\n${show(after)}`;
}

// ---------------------------------------------------------------------------
// Markdown in a Jira wiki body (D15)
// ---------------------------------------------------------------------------

export interface Converted {
  /** 1-based line number in the text given (add the body's offset for file lines). */
  line: number;
  from: string;
  to: string;
}

const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]{0,30})\s*$/;
const WIKI_BLOCK_RE = /^\s*\{(code|noformat)(?::[^}]*)?\}/i;

/** Inline Markdown on one line: `code` -> {{code}}, **bold** / __bold__ -> *bold*, [text](url) -> [text|url]. */
function inlineToWiki(line: string): string {
  // inline code first, and kept apart so nothing inside it is converted
  const parts = line.split(/(`[^`\n]+`)/);
  return parts
    .map((p) => {
      if (/^`[^`\n]+`$/.test(p)) return `{{${p.slice(1, -1)}}}`;
      return p
        .replace(/\*\*([^*\n]+?)\*\*/g, '*$1*')
        .replace(/(^|[^\w])__([^_\n]+?)__(?=[^\w]|$)/g, '$1*$2*')
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '[$1|$2]');
    })
    .join('');
}

/**
 * Markdown an agent may write, as Jira wiki markup, line by line (outside
 * `{code}`/`{noformat}` blocks): fences (with or without a language) ->
 * `{code[:lang]}`, `##`..`######` headings -> `h2.`..`h6.`, bold, inline
 * code, links, one-level `- ` bullets -> `* `, `1. ` items -> `# `. A single
 * `# ` line is a wiki numbered item and is never touched. Nested lists,
 * checkboxes, quotes and rules are left for `residualMarkdown`.
 */
export function markdownToWiki(body: string): { text: string; converted: Converted[] } {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  const converted: Converted[] = [];
  let wiki: string | null = null; // inside {code} or {noformat}
  let fence: string | null = null; // inside a Markdown fence being converted
  lines.forEach((line, i) => {
    let to = line;
    if (wiki) {
      if (new RegExp(`\\{${wiki}\\}`, 'i').test(line)) wiki = null;
    } else if (fence) {
      const m = FENCE_RE.exec(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2]) {
        fence = null;
        to = '{code}';
      }
    } else {
      const fm = FENCE_RE.exec(line);
      const wm = WIKI_BLOCK_RE.exec(line);
      if (fm) {
        fence = fm[1];
        to = fm[2] ? `{code:${fm[2]}}` : '{code}';
      } else if (wm) {
        // a one-line {code}...{code} closes on the same line
        const rest = line.slice(line.toLowerCase().indexOf(`{${wm[1].toLowerCase()}`) + 1);
        if (!new RegExp(`\\{${wm[1]}\\}`, 'i').test(rest.slice(rest.indexOf('}') + 1))) wiki = wm[1].toLowerCase();
      } else {
        const h = /^(#{2,6})\s+(.*)$/.exec(line);
        if (h) to = `h${h[1].length}. ${h[2]}`;
        else if (/^- (?!\[[ xX]\])/.test(line)) to = `* ${line.slice(2)}`;
        else if (/^\d{1,3}\. /.test(line)) to = `# ${line.replace(/^\d{1,3}\. /, '')}`;
        to = inlineToWiki(to);
      }
    }
    if (to !== line) converted.push({ line: i + 1, from: line, to });
    out.push(to);
  });
  return { text: out.join('\n'), converted };
}

/** What still reads as Markdown after `markdownToWiki` (outside code blocks), with the line. */
export function residualMarkdown(body: string): Array<{ line: number; what: string }> {
  const out: Array<{ line: number; what: string }> = [];
  let wiki: string | null = null;
  body
    .replace(/\r\n/g, '\n')
    .split('\n')
    .forEach((line, i) => {
      if (wiki) {
        if (new RegExp(`\\{${wiki}\\}`, 'i').test(line)) wiki = null;
        return;
      }
      const wm = WIKI_BLOCK_RE.exec(line);
      if (wm) {
        const rest = line.slice(line.toLowerCase().indexOf(`{${wm[1].toLowerCase()}`) + 1);
        if (!new RegExp(`\\{${wm[1]}\\}`, 'i').test(rest.slice(rest.indexOf('}') + 1))) wiki = wm[1].toLowerCase();
        return;
      }
      const what =
        /^\s*(```|~~~)/.test(line) ? 'a Markdown code fence'
        : /^#{2,6}\s/.test(line) ? 'a Markdown heading (use h2. ... h6.)'
        : /^\s*[-*+]\s\[[ xX]\]/.test(line) ? 'a Markdown checkbox (use a # item)'
        : /^\s{2,}([-*+]|\d{1,3}\.)\s/.test(line) ? 'a nested Markdown list (use ** or ## items)'
        : /^>\s?/.test(line) ? 'a Markdown quote (use bq. or {quote})'
        : /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line) ? 'a Markdown rule (use ----)'
        : /\*\*[^*\s][^*]*\*\*/.test(line) ? 'Markdown bold (**...**; use *...*)'
        : /\[[^\]]+\]\((https?:|\/|#)/.test(line) ? 'a Markdown link ([text](url); use [text|url])'
        : null;
      if (what) out.push({ line: i + 1, what });
    });
  return out;
}

/**
 * Name=value heuristics of `findSecrets`: ordinary ticket text ("password=wrong", a JSON example
 * with a "token" key) hits them, so they only warn. Any other pattern name, including one added
 * to the redaction module later, counts as value-shaped and refuses.
 */
const WEAK_SECRET: ReadonlySet<string> = new Set(['connection-string-password', 'generic-assignment', 'json-secret']);

export function weakSecretPattern(name: string): boolean {
  return WEAK_SECRET.has(name);
}

/**
 * The lines where `findSecrets` hits, with the pattern name; `valueShaped` is
 * false for the two name=value heuristics (a warning), true for a key, token,
 * JWT, bearer value or credentials in a URL (refused).
 */
export function secretLines(text: string): Array<{ line: number; name: string; valueShaped: boolean }> {
  const out: Array<{ line: number; name: string; valueShaped: boolean }> = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  lines.forEach((l, i) => {
    const names = [...new Set(findSecrets(l).map((h) => h.name))];
    const strong = names.filter((n) => !weakSecretPattern(n));
    if (strong.length) out.push({ line: i + 1, name: strong[0], valueShaped: true });
    else if (names.length) out.push({ line: i + 1, name: names[0], valueShaped: false });
  });
  return out;
}

