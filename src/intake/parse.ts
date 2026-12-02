/**
 * Ticket parser (team intake, first step). Pasted ticket text ->
 * `{ title, description, criteria[] }`.
 *
 * Pure: no I/O, no logging. The ticket text is data, never instructions; the
 * caller stores it only inside the private brief and logs its sha256.
 *
 * Shapes tolerated:
 * - title: an explicit `Title:` / `Summary:` label, else the first heading,
 *   else the first line;
 * - sections: `Description:` / `Background:` / `Context:` …, and an
 *   `Acceptance Criteria` / `AC` / `Definition of Done` … heading in Markdown
 *   (`## AC`), Jira wiki (`h3. AC`), bold (`**AC:**`, `*AC*`) or a bare label line;
 * - criteria: numbered (`1.`, `1)`, `(1)`, `a.`), bulleted (`-`, `*`, `•`),
 *   `AC1:` labels, `[ ]` / `[x]` checkboxes, Given/When/Then scenarios,
 *   Jira lists (`#`, `*`), tables, nested sub-items and continuation lines;
 * - code blocks (``` / ~~~ fences, `{code}`, `{noformat}`) never become
 *   criteria; they stay in the description;
 * - no list at all: every sentence with must/should/shall/need to becomes a
 *   criterion marked low confidence.
 */
import { sha256 } from '../lib/hash';
import { stripHiddenUnicode, scanHiddenUnicode } from '../lib/unicode';

export type CriterionSource =
  | 'list' // an item in an acceptance-criteria section
  | 'ac-label' // `AC1: …` anywhere
  | 'checkbox' // `[ ]` item
  | 'gwt' // a Given/When/Then scenario
  | 'section-line' // a plain line or sentence under an acceptance-criteria heading
  | 'table' // a table row under an acceptance-criteria heading
  | 'expected' // an item under an Expected result heading (bug tickets) when no AC section exists
  | 'list-fallback' // a list item in the description when the ticket has no AC section
  | 'prose'; // a must/should sentence when the ticket has no list at all

export interface ParsedCriterion {
  text: string;
  source: CriterionSource;
  /** 0..1; below LOW_CONFIDENCE the reading is a guess and the brief says so. */
  confidence: number;
  /** The ticket's own label when it numbered the item (`AC3`, `2`, `b`). */
  label?: string;
}

export type TicketFormat = 'jira' | 'markdown' | 'plain';

export interface ParsedTicket {
  title: string;
  description: string;
  criteria: ParsedCriterion[];
  format: TicketFormat;
  /** Code blocks found (kept in the description, never criteria). */
  codeBlocks: number;
  /** Hidden Unicode characters removed before parsing. */
  hiddenRemoved: number;
  /** sha256 of the text exactly as given. */
  hash: string;
  /** True when the criteria were inferred (no AC section, labels, checkboxes or scenarios). */
  inferred: boolean;
}

export const LOW_CONFIDENCE = 0.7;

const CONFIDENCE: Record<CriterionSource, number> = {
  list: 0.95,
  'ac-label': 0.95,
  gwt: 0.95,
  checkbox: 0.85,
  table: 0.85,
  'section-line': 0.8,
  expected: 0.75,
  'list-fallback': 0.55,
  prose: 0.4,
};

// ---------------------------------------------------------------------------
// Section labels
// ---------------------------------------------------------------------------

type SectionKind = 'title' | 'desc' | 'crit' | 'expected' | 'other' | 'meta' | 'unknown';

const LABELS: Array<[SectionKind, string[]]> = [
  ['title', ['title', 'summary', 'ticket title', 'issue title', 'subject', 'name']],
  [
    'desc',
    ['description', 'background', 'context', 'problem', 'problem statement', 'overview', 'details', 'user story', 'story', 'motivation', 'why', 'goal', 'goals', 'business value', 'purpose'],
  ],
  [
    'crit',
    [
      'acceptance criteria',
      'acceptance criterion',
      'acceptance criterias',
      'acceptance',
      'acceptance tests',
      'acceptance test',
      'ac',
      'acs',
      'a/c',
      'definition of done',
      'dod',
      'success criteria',
      'conditions of satisfaction',
      'scenarios',
      'requirements',
      'done when',
      'done means',
      'checklist',
      'acceptance checklist',
      'what done looks like',
    ],
  ],
  ['expected', ['expected result', 'expected results', 'expected behaviour', 'expected behavior', 'expected outcome', 'expected']],
  [
    'other',
    [
      'notes',
      'note',
      'technical notes',
      'tech notes',
      'implementation notes',
      'implementation',
      'out of scope',
      'non-goals',
      'non goals',
      'links',
      'attachments',
      'steps to reproduce',
      'repro steps',
      'reproduction steps',
      'actual result',
      'actual results',
      'actual behaviour',
      'actual behavior',
      'environment',
      'comments',
      'dependencies',
      'open questions',
      'questions',
      'references',
      'resources',
      'design',
      'designs',
      'mockups',
      'test plan',
      'testing notes',
      'tasks',
      'subtasks',
      'sub-tasks',
      'risks',
      'rollout',
      'actual',
      'steps',
      'how to test',
      'testing',
      'tech approach',
      'technical approach',
      'approach',
      'fyi',
      'scope out',
      'not in scope',
    ],
  ],
  [
    'meta',
    ['priority', 'assignee', 'reporter', 'sprint', 'story points', 'labels', 'components', 'component', 'status', 'type', 'issue type', 'epic', 'epic link', 'fix version', 'fix versions', 'affects version', 'affects versions', 'due date', 'created', 'updated', 'resolution'],
  ],
];

const LABEL_KIND = new Map<string, SectionKind>();
for (const [kind, names] of LABELS) for (const n of names) LABEL_KIND.set(n, kind);

export function normLabel(s: string): string {
  // The two cuts at the end are done by hand, from the end: as patterns (`\s*\([^)]*\)\s*$`, `[:\-–\s]+$`) they are
  // tried again at every space of the line, which takes minutes on a line of 100 KB of tabs.
  // an emoji or another mark in front ("✅ Acceptance criteria") and a remark in brackets behind ("(must have)")
  let t = s.replace(/[*_`]/g, '').replace(/^[^A-Za-z0-9]+/, '').trimEnd();
  if (t.endsWith(')')) {
    const open = t.indexOf('(', t.lastIndexOf(')', t.length - 2) + 1);
    if (open >= 0) t = t.slice(0, open);
  }
  let end = t.length;
  while (end > 0 && /[:\-–\s]/.test(t[end - 1])) end--;
  return t.slice(0, end).replace(/\s+/g, ' ').trim().toLowerCase();
}

interface LabelHit {
  kind: SectionKind | 'heading';
  /** Text after the label on the same line. */
  inline: string;
  /** Heading level (1-6), or 7 for bold / bare label lines. */
  level: number;
  /** The heading text for unknown headings. */
  text: string;
}

function labelOf(line: string, format: TicketFormat): LabelHit | null {
  const t = line.trim();
  if (!t) return null;
  // Markdown heading (in Jira text a leading `#` is a numbered list item)
  let m = format !== 'jira' ? /^(#{1,6})\s+(.*)$/.exec(t) : null;
  if (m) return headingHit(m[2], m[1].length);
  m = /^h([1-6])\.\s+(.*)$/i.exec(t);
  if (m) return headingHit(m[2], Number(m[1]));
  // Whole-line bold label: **Acceptance Criteria:** rest  |  *Acceptance Criteria* rest  |  __AC__
  m = /^(\*\*|__|\*)([^*_][^*]*?)\1\s*:?\s*(.*)$/.exec(t);
  if (m) {
    const kind = LABEL_KIND.get(normLabel(m[2]));
    if (kind) return { kind, inline: m[3].trim(), level: 7, text: m[2] };
    // a whole line in bold that is a few words and no sentence ("**Tech approach**") is a heading, also when unknown
    if (!m[3].trim() && isHeadingText(m[2])) return { kind: 'heading', inline: '', level: 7, text: m[2].replace(/:\s*$/, '') };
  }
  // `Label: inline` or a bare label line
  m = /^([A-Za-z][A-Za-z /&()-]{0,40}?)\s*:\s*(.*)$/.exec(t);
  if (m) {
    const kind = LABEL_KIND.get(normLabel(m[1]));
    if (kind) return { kind, inline: m[2].trim(), level: 7, text: m[1] };
  }
  const bare = LABEL_KIND.get(normLabel(t));
  if (bare && t.length <= 45) return { kind: bare, inline: '', level: 7, text: t };
  return null;
}

/** A few words with no verb and no sentence mark: a heading's text, not a sentence set in bold. */
function isHeadingText(t: string): boolean {
  const words = t.trim().split(/\s+/);
  if (words.length > 5 || /[.!?]$/.test(t.trim()) || /[/`]/.test(t)) return false;
  return !/\b(?:is|are|was|were|must|should|shall|will|can|cannot|has|have|returns?|shows?|answers?|gets?|do|does|not)\b/i.test(t);
}

function headingHit(text: string, level: number): LabelHit {
  const clean = text.replace(/\s*#+\s*$/, '').trim();
  const lm = /^(.*?)\s*:\s*(.*)$/.exec(clean);
  const kind = LABEL_KIND.get(normLabel(clean)) ?? (lm ? LABEL_KIND.get(normLabel(lm[1])) : undefined);
  if (kind) {
    const inline = LABEL_KIND.get(normLabel(clean)) ? '' : (lm?.[2] ?? '').trim();
    return { kind, inline, level, text: clean };
  }
  return { kind: 'heading', inline: '', level, text: clean };
}

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

interface ListItem {
  indent: number;
  kind: 'num' | 'bullet' | 'check' | 'ac' | 'table';
  text: string;
  label?: string;
}

const CODE_MARK = /^@@CODE(\d+)@@$/;

function indentOf(line: string): number {
  return /^\s*/.exec(line)![0].length;
}

function listItem(line: string, format: TicketFormat): ListItem | null {
  const indent = indentOf(line);
  const t = line.trim();
  if (!t) return null;
  if (/^([-*_=])\1{2,}$/.test(t)) return null; // horizontal rule
  // AC1: text   (optionally bulleted or bold)
  let m = /^(?:[-*•+]\s+)?(?:\*\*|\*|__)?(?:AC|A\.C\.|Acceptance criteri(?:on|a))[\s#.-]*(\d{1,3}[a-z]?)(?:\*\*|\*|__)?\s*[:.)\-–]\s*(?:\*\*|\*|__)?\s*(.+)$/i.exec(t);
  if (m) return { indent, kind: 'ac', text: m[2], label: `AC${m[1]}` };
  // checkboxes
  m = /^(?:[-*+•]\s+)?(?:\[([ xX])\]|([☐☑✔✅]))\s+(.+)$/.exec(t);
  if (m) return { indent, kind: 'check', text: m[3] };
  // Jira lists: # numbered, * bullets (depth by repetition)
  if (format === 'jira') {
    m = /^(#+)\s+(.+)$/.exec(t);
    if (m) return { indent: indent + (m[1].length - 1) * 2, kind: 'num', text: m[2] };
    m = /^(\*+|-+)\s+(.+)$/.exec(t);
    if (m) return { indent: indent + (m[1].length - 1) * 2, kind: 'bullet', text: m[2] };
  }
  // numbered: 1. 1) (1) a. a)
  m = /^(?:(\d{1,3})[.)]|\((\d{1,3})\)|([a-z])[.)])\s+(.+)$/.exec(t);
  if (m) return { indent, kind: 'num', text: m[4], label: m[1] ?? m[2] ?? m[3] };
  // bullets
  m = /^[-*•+‣◦▪]\s+(.+)$/.exec(t);
  if (m) return { indent, kind: 'bullet', text: m[1] };
  // table rows (Markdown and Jira); header and separator rows are skipped
  if (/^\|/.test(t)) {
    if (/^\|\|/.test(t) || /^\|[\s:|-]+\|?$/.test(t)) return { indent, kind: 'table', text: '' };
    const cells = t
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((c) => c.trim())
      .filter(Boolean);
    if (!cells.length) return { indent, kind: 'table', text: '' };
    const first = cells[0];
    const rest = cells.length > 1 && /^(?:AC\s*-?\s*)?\d{1,3}[a-z]?\.?$/i.test(first) ? cells.slice(1) : cells;
    const label = rest !== cells ? first.replace(/\.$/, '') : undefined;
    return { indent, kind: 'table', text: rest.join(' — '), label };
  }
  return null;
}

const GWT_RE = /^(?:[-*•+]\s+)?(?:\*\*|\*|__)?(Given|When|Then|And|But)(?:\*\*|\*|__)?\b[:,]?\s*(.*)$/i;
const SCENARIO_RE = /^(?:[-*•+]\s+)?(?:\*\*|\*|__)?Scenario(?:\s+Outline)?(?:\s*\d+)?(?:\*\*|\*|__)?\s*[:.\-–]\s*(?:\*\*|\*|__)?\s*(.*?)(?:\*\*|\*|__)?$/i;

/** Inline markup cleanup for titles and criteria. */
export function cleanInline(s: string): string {
  return s
    .replace(/\{\{([^}]{1,300})\}\}/g, '`$1`')
    .replace(/\[([^\]|[]{1,300})\|([^\]]{1,2000})\]/g, '$1 ($2)')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=$|[\s).,:;!?])/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A line that stands for text to come, not for a criterion. */
const PLACEHOLDER = /^\W*(?:tbd|tba|todo|n\/?a|none|none yet|to be (?:defined|decided|determined|discussed|confirmed|added)|see (?:above|below|description)|same as above|wip|\?+|-+)\W*$/i;
/** An intro that only gives the priority of the items under it. */
const PRIORITY_INTRO = /^(?:must|should|could|won't|nice to)[- ]haves?:?$|^(?:optional|required|mandatory|stretch(?: goals?)?|bonus|mvp|p[0-3]):?$/i;

const ABBREV = /\b(e\.g|i\.e|etc|vs|approx|incl|no|mr|mrs|dr|cf)\.$/i;

/** Split prose into sentences without breaking abbreviations, decimals or paths. */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  const parts = text.split(/(?<=[.!?])\s+(?=[A-Z0-9"'`(\[])/);
  let cur = '';
  for (const p of parts) {
    cur = cur ? `${cur} ${p}` : p;
    if (ABBREV.test(cur)) continue;
    out.push(cur.trim());
    cur = '';
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

const MODAL = /\b(must|should|shall|needs? to|has to|have to|(?:is|are) required to|is expected to|are expected to)\b/i;
/** A rule told as a fact: "Notes are only visible to librarians", "A reader can never see ...". */
const RULE = /\b(?:only|never|always|cannot|can't|may not|no longer|at most|at least)\b/i;
/** A sentence that tells why, not what: the story, the complaint, the state today. */
const BACKGROUND = /\b(?:wants?|wanted|would like|asking|asks?|asked|complain\w*|because|currently|today|at the moment|right now|so that|in order to|we|our|us|i|my|as an?)\b|\?\s*$/i;
/** A sentence that tells what to do: it starts with a verb in the imperative. */
const IMPERATIVE = /^(?:Please\s+)?(?:Put|Add|Show|Make|Remove|Hide|Allow|Display|Return|Send|Use|Create|Change|Rename|Move|Keep|Let|Stop|Prevent|Ensure|Support|Include|Exclude|Limit|Sort|Validate|Reject|Replace|Store|Log|Disable|Enable|Give|Provide|Expose|Render|Print|Round|Cap|Block|Skip|Default|Set|Mark|Highlight|Group|Filter|Paginate|Cache|Redirect|Open|Close|Link|Email|Notify)\b/;
/** A sentence that describes the thing to build: "The file has one row per loan", "Each row shows ...". */
const SPEC = /^(?:The|A|An|Each|Every|All|No)\s+[\w"'` -]{2,60}?\s(?:has|have|is|are|shows?|contains?|returns?|lists?|includes?|uses?|gets?|opens?|starts?|ends?|links?|goes|keeps?|stays?)\b/;

// ---------------------------------------------------------------------------
// Format detection and code blocks
// ---------------------------------------------------------------------------

export function detectFormat(text: string): TicketFormat {
  if (/^h[1-6]\.\s/im.test(text) || /\{(code|noformat|panel|color|quote)(:[^}]*)?\}/i.test(text) || /^\|\|/m.test(text) || /^#\s.*\n#\s/m.test(text)) return 'jira';
  // nested Jira bullets (`** item`) and monospace (`{{name}}`) with no Markdown heading or fence
  if ((/^\*{2,}\s+\S/m.test(text) || /\{\{[^}\n]{1,300}\}\}/.test(text)) && !/^#{1,6}\s/m.test(text) && !/^[^\S\n]*(```|~~~)/m.test(text)) return 'jira';
  if (/^#{1,6}\s/m.test(text) || /^[^\S\n]*(```|~~~)/m.test(text) || /\*\*[^*]+\*\*/.test(text) || /^[^\S\n]*[-*]\s\[[ xX]\]/m.test(text)) return 'markdown';
  return 'plain';
}

function extractCode(text: string): { text: string; blocks: string[] } {
  const blocks: string[] = [];
  const put = (block: string) => {
    blocks.push(block);
    return `\n@@CODE${blocks.length - 1}@@\n`;
  };
  let out = text.replace(/\{(code|noformat)(?::[^}]*)?\}[\s\S]*?\{\1\}/gi, (b) => put(b));
  // Markdown fences: up to the matching fence, or the end of the text.
  const lines = out.split('\n');
  const res: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const fm = /^\s*(`{3,}|~{3,})/.exec(lines[i]);
    if (!fm) {
      res.push(lines[i]);
      continue;
    }
    const fence = fm[1];
    const buf = [lines[i]];
    let j = i + 1;
    for (; j < lines.length; j++) {
      buf.push(lines[j]);
      if (lines[j].trim().startsWith(fence[0].repeat(fence.length)) && lines[j].trim().replace(/[`~]/g, '') === '') break;
    }
    res.push(put(buf.join('\n')).trim());
    i = j;
  }
  out = res.join('\n');
  return { text: out, blocks };
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

interface Section {
  kind: SectionKind | 'preamble';
  level: number;
  lines: string[];
  /** Original heading line, kept for the description. */
  heading?: string;
}

export function parseTicket(input: string): ParsedTicket {
  const hash = sha256(input);
  const hiddenRemoved = scanHiddenUnicode(input.replace(/^﻿/, '')).length;
  const normalised = stripHiddenUnicode(input.replace(/^﻿/, ''))
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ');
  const format = detectFormat(normalised);
  const { text, blocks } = extractCode(format === 'jira' ? jiraMacros(normalised) : normalised);
  const lines = text.split('\n');

  // Pass 1: title and sections.
  let title = '';
  let titleFromLabel = false;
  let expectTitle = false;
  const sections: Section[] = [{ kind: 'preamble', level: 0, lines: [] }];
  let cur = sections[0];
  let critLevel = 0;
  let firstContentSeen = false;
  let keyPrefix = '';

  for (const raw of lines) {
    const line = raw.trimEnd();
    const trimmed = line.trim();
    if (!trimmed) {
      cur.lines.push('');
      continue;
    }
    if (expectTitle) {
      if (!CODE_MARK.test(trimmed)) {
        title = cleanInline(stripHeading(trimmed, format));
        titleFromLabel = true;
        expectTitle = false;
        firstContentSeen = true;
        continue;
      }
    }
    const hit = CODE_MARK.test(trimmed) ? null : labelOf(line, format);
    if (hit) {
      firstContentSeen = true;
      if (hit.kind === 'title') {
        if (hit.inline) {
          title = cleanInline(hit.inline);
          titleFromLabel = true;
        } else expectTitle = true;
        continue;
      }
      if (hit.kind === 'heading') {
        if (!title && cur.kind === 'preamble' && !cur.lines.some((l) => l.trim())) {
          title = cleanInline(hit.text);
          continue;
        }
        // A deeper heading inside the criteria section (e.g. a scenario name) stays in it.
        if (cur.kind === 'crit' && hit.level > critLevel) {
          cur.lines.push(/^scenario\b/i.test(hit.text) ? hit.text : `@@GROUP@@${hit.text}`);
          continue;
        }
        cur = { kind: 'unknown', level: hit.level, lines: [], heading: hit.text };
        sections.push(cur);
        continue;
      }
      cur = { kind: hit.kind, level: hit.level, lines: [], heading: hit.text };
      if (hit.kind === 'crit') critLevel = hit.level;
      sections.push(cur);
      if (hit.inline) cur.lines.push(hit.inline);
      continue;
    }
    if (!firstContentSeen && !title && cur.kind === 'preamble' && !CODE_MARK.test(trimmed) && !listItem(line, format) && !GWT_RE.test(trimmed)) {
      // A first line that is only a ticket key ("ABC-123") is joined with the title that follows.
      if (!keyPrefix && /^\[?[A-Z][A-Z0-9]{1,9}-\d{1,7}\]?:?$/.test(trimmed)) {
        keyPrefix = trimmed.replace(/[[\]:]/g, '');
        continue;
      }
      firstContentSeen = true;
      title = cleanInline(stripHeading(trimmed, format));
      continue;
    }
    firstContentSeen = true;
    cur.lines.push(line);
  }

  // Pass 2: criteria.
  const primary: ParsedCriterion[] = [];
  const explicitElsewhere: ParsedCriterion[] = [];
  const checkboxesElsewhere: ParsedCriterion[] = [];
  const gwtElsewhere: ParsedCriterion[] = [];
  const expected: ParsedCriterion[] = [];
  const fallbackLists: ParsedCriterion[] = [];
  const unknownLists: ParsedCriterion[] = [];
  /** Remarks under the criteria list that are not criteria ("FYI ...", "Thanks!"): kept in the description. */
  const asides: string[] = [];
  const proseText: string[] = [];
  const codeInCriteria: number[] = [];
  let hasCritSection = false;

  for (const s of sections) {
    if (s.kind === 'crit') {
      hasCritSection = true;
      primary.push(...extractCriteria(s.lines, format, 'crit', codeInCriteria, asides));
    } else if (s.kind === 'expected') {
      expected.push(...extractCriteria(s.lines, format, 'expected', codeInCriteria));
    } else if (s.kind !== 'meta') {
      const found = extractCriteria(s.lines, format, 'scan', []);
      for (const c of found) {
        if (c.source === 'ac-label') explicitElsewhere.push(c);
        else if (c.source === 'checkbox') checkboxesElsewhere.push(c);
        else if (c.source === 'gwt') gwtElsewhere.push(c);
        else if (c.source === 'list-fallback' && (s.kind === 'preamble' || s.kind === 'desc')) fallbackLists.push(c);
        // a list under a heading the parser does not know ("## Scope", "## What we need"): criteria only when nothing better exists
        else if (c.source === 'list-fallback' && s.kind === 'unknown') unknownLists.push(c);
        else if (c.source === 'prose' && (s.kind === 'preamble' || s.kind === 'desc')) proseText.push(c.text);
      }
    }
  }

  let criteria: ParsedCriterion[] = [];
  let inferred = false;
  /** Lines outside the criteria sections that became criteria leave the description. */
  const usedElsewhere = { ac: explicitElsewhere.length > 0, check: false, gwt: false };
  // a criteria section that only says the list is to come ("TBD") holds no criterion
  for (let i = primary.length - 1; i >= 0; i--) if (PLACEHOLDER.test(primary[i].text)) primary.splice(i, 1);
  if (primary.length || explicitElsewhere.length) {
    criteria = [...primary, ...explicitElsewhere];
  } else if (checkboxesElsewhere.length || gwtElsewhere.length || expected.length) {
    criteria = [...expected, ...checkboxesElsewhere, ...gwtElsewhere];
    usedElsewhere.check = checkboxesElsewhere.length > 0;
    usedElsewhere.gwt = gwtElsewhere.length > 0;
  } else {
    inferred = true;
    const sentences = proseText.flatMap((p) => splitSentences(p));
    // sentences that say what must hold; beside them, a rule told without "must" ("Notes are only visible to librarians")
    let prose = sentences.filter((s) => MODAL.test(s) || (sentences.some((x) => MODAL.test(x)) && RULE.test(s) && !BACKGROUND.test(s)));
    // no "must" or "should" anywhere and no list: the sentences that tell what to build ("Put an Export button next to
    // the filter.", "The file has one row per loan.")
    const lists = fallbackLists.length ? fallbackLists : unknownLists;
    if (!prose.length && !lists.length) prose = sentences.filter((s) => !BACKGROUND.test(s) && (IMPERATIVE.test(s) || SPEC.test(s)));
    criteria = [...lists, ...prose.map((t) => ({ text: t, source: 'prose' as const, confidence: CONFIDENCE.prose }))];
  }
  if (!hasCritSection && !criteria.length) inferred = true;
  criteria = dedupe(criteria.filter((c) => c.text.length > 2));

  // Description: preamble, description and other sections; code restored.
  const desc: string[] = [];
  if (asides.length) sections.push({ kind: 'other', level: 7, lines: asides, heading: 'Remarks under the criteria' });
  for (const s of sections) {
    if (s.kind === 'crit' || s.kind === 'expected' || s.kind === 'meta') continue;
    const body = s.lines.filter((l) => {
      if (l.startsWith('@@GROUP@@')) return false;
      const it = listItem(l, format);
      if (usedElsewhere.ac && it?.kind === 'ac') return false;
      if (usedElsewhere.check && it?.kind === 'check') return false;
      if (usedElsewhere.gwt && (GWT_RE.test(l.trim()) || SCENARIO_RE.test(l.trim()))) return false;
      return true;
    });
    if (!body.some((l) => l.trim())) continue;
    if ((s.kind === 'other' || s.kind === 'unknown') && s.heading) desc.push('', `${cleanInline(s.heading)}:`);
    desc.push(...body);
  }
  if (codeInCriteria.length) {
    desc.push('', 'Code from the acceptance criteria:');
    for (const n of codeInCriteria) desc.push(`@@CODE${n}@@`);
  }
  if (expected.length && criteria.every((c) => c.source !== 'expected')) {
    // Expected-result lines that did not become criteria stay visible.
    desc.push('', 'Expected result:', ...expected.map((c) => `- ${c.text}`));
  }
  let description = desc
    .join('\n')
    .replace(/@@CODE(\d+)@@/g, (_m, n) => blocks[Number(n)] ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!title) {
    const first = (criteria[0]?.text ?? description.split('\n').find((l) => l.trim()) ?? '').trim();
    title = first.length > 80 ? first.slice(0, 77) + '...' : first || 'Untitled ticket';
  }
  void titleFromLabel;
  if (keyPrefix && !title.includes(keyPrefix)) title = `${keyPrefix} ${title}`;
  description = description.replace(/^h([1-6])\.\s+/gim, (_m, n) => '#'.repeat(Number(n)) + ' ');

  return { title, description, criteria, format, codeBlocks: blocks.length, hiddenRemoved, hash, inferred };
}

/**
 * Jira macros that frame text: `{panel:title=Acceptance Criteria}` is a heading with that title; the closing
 * `{panel}`, `{quote}` and `{color}` marks are markup, never part of a criterion.
 */
function jiraMacros(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const open = /^\s*\{panel:([^}]*)\}\s*(.*)$/i.exec(line);
      if (open) {
        const title = /(?:^|\|)title=([^|}]+)/i.exec(open[1])?.[1].trim();
        return title ? `h3. ${title}${open[2] ? `\n${open[2]}` : ''}` : open[2];
      }
      if (/^\s*\{(?:panel|quote)\}\s*$/i.test(line)) return '';
      return line.replace(/\{color(?::[^}]*)?\}/gi, '').replace(/\{(?:panel|quote)\}\s*$/i, '');
    })
    .join('\n');
}

function stripHeading(t: string, format: TicketFormat): string {
  let s = t.replace(/^h[1-6]\.\s+/i, '');
  if (format !== 'jira') s = s.replace(/^#{1,6}\s+/, '');
  return s.replace(/^(\*\*|__|\*)(.+)\1$/, '$2');
}

function dedupe(list: ParsedCriterion[]): ParsedCriterion[] {
  const seen = new Set<string>();
  const out: ParsedCriterion[] = [];
  for (const c of list) {
    const k = c.text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

/**
 * Criteria from the lines of one section.
 * mode 'crit': everything counts (items, scenarios, plain lines);
 * mode 'expected': same, with the lower 'expected' confidence;
 * mode 'scan': items are reported with their source so the caller can decide
 * (AC labels, checkboxes and scenarios count anywhere; plain lists and prose
 * only as a fallback).
 */
function extractCriteria(lines: string[], format: TicketFormat, mode: 'crit' | 'expected' | 'scan', codeRefs: number[], asides: string[] = []): ParsedCriterion[] {
  const out: ParsedCriterion[] = [];
  let baseIndent = -1;
  let listActive = false;
  let last: ParsedCriterion | null = null;
  let lastWasItem = false;
  let prefix = '';
  let scenario: { name: string; parts: string[]; hasThen: boolean } | null = null;
  let prose: string[] = [];
  /** The section has list items, and a blank line has passed since the last one: what follows in prose is a remark unless it says "must". */
  let sawItem = false;
  let blankAfterItems = false;
  let proseAfterList = false;
  let inGroup = false;
  let groupChildIndent = -1;

  /** The next line that is not blank (looked up in place: a copy of the rest per line takes minutes on a long list). */
  const nextText = (i: number): string | undefined => {
    for (let j = i + 1; j < lines.length; j++) if (lines[j].trim()) return lines[j];
    return undefined;
  };
  const src = (s: CriterionSource): CriterionSource => (mode === 'expected' && (s === 'list' || s === 'section-line' || s === 'table') ? 'expected' : s);
  const push = (text: string, source: CriterionSource, label?: string) => {
    const t = cleanInline(text);
    if (!t || CODE_MARK.test(t)) return null;
    const c: ParsedCriterion = { text: t, source, confidence: CONFIDENCE[source], ...(label ? { label } : {}) };
    out.push(c);
    return c;
  };
  const flushScenario = () => {
    if (scenario && scenario.parts.length) {
      const body = scenario.parts.join(', ');
      push(scenario.name ? `${scenario.name}: ${body}` : body, 'gwt');
    }
    scenario = null;
  };
  const flushProse = () => {
    if (!prose.length) return;
    const text = prose.join(' ');
    prose = [];
    if (mode === 'scan') {
      out.push({ text: cleanInline(text), source: 'prose', confidence: CONFIDENCE.prose });
      return;
    }
    const after = proseAfterList;
    proseAfterList = false;
    for (const s of splitSentences(cleanInline(text))) {
      // under a finished list, a paragraph is a remark ("FYI the app already hides prices.", "Thanks!") unless it says what must hold
      if (after && mode === 'crit' && !MODAL.test(s)) {
        asides.push(s);
        continue;
      }
      // one line with its criteria separated by semicolons
      const parts = s.split(/\s*;\s+/).filter(Boolean);
      if (parts.length > 1 && parts.every((x) => x.split(/\s+/).length >= 2 && /\b(?:is|are|has|have|returns?|gives?|gets?|shows?|answers?|must|should|can|cannot|\w+s)\b/i.test(x))) for (const x of parts) push(x.replace(/[.;]$/, ''), src('section-line'));
      else push(s, src('section-line'));
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (!t) {
      flushProse();
      if (sawItem) blankAfterItems = true;
      if (scenario && (scenario as { hasThen: boolean }).hasThen) flushScenario();
      lastWasItem = false;
      prefix = '';
      continue;
    }
    const code = CODE_MARK.exec(t);
    if (code) {
      flushProse();
      if (mode !== 'scan') codeRefs.push(Number(code[1]));
      lastWasItem = false;
      continue;
    }
    if (t.startsWith('@@GROUP@@')) {
      flushProse();
      flushScenario();
      lastWasItem = false;
      listActive = false;
      continue;
    }
    const sc = SCENARIO_RE.exec(t);
    if (sc) {
      flushProse();
      flushScenario();
      scenario = { name: cleanInline(sc[1]), parts: [], hasThen: false };
      lastWasItem = false;
      listActive = false;
      continue;
    }
    const item = listItem(line, format);
    const gwt = GWT_RE.exec(item && item.kind !== 'table' ? item.text : t);
    if (gwt) {
      const kw = gwt[1].toLowerCase();
      const rest = gwt[2];
      const nextT = (nextText(i) ?? '').trim();
      const startsScenario = kw === 'given' || (kw === 'when' && /^(?:[-*•+]\s+)?(?:\*\*|\*)?(then|and)\b/i.test(nextT));
      const sc2 = scenario as { name: string; parts: string[]; hasThen: boolean } | null;
      if (startsScenario && sc2 && sc2.parts.length && (kw === 'given' ? true : sc2.hasThen)) flushScenario();
      const open = scenario as { name: string; parts: string[]; hasThen: boolean } | null;
      if (open || startsScenario) {
        flushProse();
        if (!open) scenario = { name: '', parts: [], hasThen: false };
        const s = scenario as unknown as { name: string; parts: string[]; hasThen: boolean };
        const word = s.parts.length ? kw : gwt[1][0].toUpperCase() + gwt[1].slice(1).toLowerCase();
        s.parts.push(`${word} ${cleanInline(rest)}`.replace(/[.;]$/, ''));
        if (kw === 'then') s.hasThen = true;
        lastWasItem = false;
        continue;
      }
    }
    if (scenario) flushScenario();

    if (item) {
      flushProse();
      sawItem = true;
      blankAfterItems = false;
      if (item.kind === 'table') {
        const next = (lines[i + 1] ?? '').trim();
        if (/^\|[\s:|-]+\|?$/.test(next) && /-/.test(next)) {
          lastWasItem = false;
          continue; // Markdown header row
        }
        if (item.text) last = push(item.text, mode === 'scan' ? 'list-fallback' : src('table'), item.label);
        lastWasItem = false;
        continue;
      }
      if (!listActive) baseIndent = item.indent;
      listActive = true;
      const isChild = last !== null && item.indent > baseIndent + 1 && item.kind !== 'ac';
      // under a parent that is only a group's name ("Loan limits", "Saved baskets") the children are the criteria
      if (item.indent > baseIndent + 1 && inGroup && item.kind !== 'ac') {
        if (groupChildIndent < 0) groupChildIndent = item.indent;
        if (item.indent <= groupChildIndent) {
          last = push(item.text, item.kind === 'check' ? 'checkbox' : mode === 'scan' ? 'list-fallback' : src('list'), item.label);
          lastWasItem = true;
          continue;
        }
      }
      if (isChild && last) {
        const joiner = /:$/.test(last.text) ? ' ' : '; ';
        last.text = `${last.text}${joiner}${cleanInline(item.text)}`;
        lastWasItem = true;
        continue;
      }
      if (item.indent < baseIndent) baseIndent = item.indent;
      if (item.indent <= baseIndent + 1) {
        const nextItem = listItem(nextText(i) ?? '', format);
        inGroup = item.kind !== 'ac' && !!nextItem && nextItem.kind !== 'table' && nextItem.indent > item.indent + 1 && isHeadingText(cleanInline(item.text)) && cleanInline(item.text).split(/\s+/).length <= 4;
        groupChildIndent = -1;
        if (inGroup) {
          last = null;
          lastWasItem = false;
          continue;
        }
      }
      let source: CriterionSource;
      if (item.kind === 'ac') source = 'ac-label';
      else if (item.kind === 'check') source = 'checkbox';
      else source = mode === 'scan' ? 'list-fallback' : src('list');
      const text = prefix && item.kind !== 'ac' ? `${prefix} ${item.text}` : item.text;
      last = push(text, source, item.kind === 'ac' ? item.label : item.label);
      lastWasItem = true;
      continue;
    }
    // A plain line right after an item continues it.
    if (lastWasItem && last) {
      last.text = cleanInline(`${last.text} ${t}`);
      continue;
    }
    // An intro line ending with ':' followed by items prefixes them.
    const nextLine = nextText(i) ?? '';
    if (/:$/.test(t) && listItem(nextLine, format)) {
      flushProse();
      // "Must have:" / "Nice to have:" give the priority of the items, not a part of their text
      prefix = PRIORITY_INTRO.test(cleanInline(t)) ? '' : cleanInline(t);
      if (mode === 'scan') prose.push(t);
      continue;
    }
    if (!prose.length && sawItem && blankAfterItems) proseAfterList = true;
    prose.push(t);
    listActive = false;
  }
  flushProse();
  flushScenario();
  return out;
}

// ---------------------------------------------------------------------------
// Text that is not a ticket (a chore or a question typed into the chat)
// ---------------------------------------------------------------------------

/** A Jira-style issue key anywhere in the text (`SHOP-102`). Look-alikes (`UTF-8`) count too: when in doubt it is a ticket. */
const ANY_KEY_RE = /\b[A-Z][A-Z0-9_]+-\d+\b/;
/** Ticket structure: a heading, a section label, a code block or a user story. A structured text is never refused. */
const TICKET_SHAPE_RE = /^\s*(#{1,6}\s|h[1-6]\.\s|(```|~~~)|\{(code|noformat)|\*{0,2}(title|summary|description|background|context|problem|steps to reproduce|expected|actual|scope|acceptance criteria|ac|definition of done)\b[^\n:]{0,30}:)|\bas an? [^,.\n]{2,60},? i (want|need|can|would like)\b/im;
/** Words that say something is to be changed, or that the writer means a ticket. Any of them: never refused. */
const CHANGE_RE = /\b(fix|implement|refactor|rewrit|renam|commit|merg|add|remov|replac|migrat|patch|automatic|schedul)[a-z]*\b|\b(dockerfile|docker|pipeline|workflow|stage|job|hook|webhook|makefile|startup|production|endpoint|bug|feature|ticket|story|pull request|whenever|every time|each time|nightly|cron)s?\b/i;
const CI_RE = /\bCI\b/;
/**
 * Words that report a problem in the request's own first clause ("npm install fails on Windows ...", "the install
 * step times out ..."): the text is about something broken, not a request to run the install.
 */
const REPORTS_PROBLEM_RE = /\b(fail(?:s|ed|ing|ure)?|crash(?:es|ed|ing)?|broken|breaks?|errors?|times? out|timed out|timeouts?|hangs?|stuck|slow|takes|wrong|cannot|can't|doesn't|does not|not work(?:ing)?)\b/i;
/** A sentence that asks for an answer, not for a change ("List every line ...", "Tell me which ...", "Paste the output."). */
const ANSWER_ME_RE = /^(?:please\s+)?(?:list|tell|show me|paste|quote|print|report|say|answer|reply|give me|name|describe|explain|summari[sz]e)\b/i;
/** A polite or greeting lead before the request itself. */
const LEAD_RE = /^(?:(?:hi|hey|hello)\b[,!. ]*|(?:please|pls|kindly)\b[, ]*|(?:can|could|would|will) you\b[, ]*|i (?:need|want|would like) you to\b[, ]*|i'd like you to\b[, ]*)+/i;
const QUESTION_RE = /^(what|why|how|when|where|which|who|whose)\b[^.\n]*\?/i;
const INSTALL_RE = new RegExp(
  [
    // dependencies, in general (never one named package: "install prettier" is a change)
    '^install(?:ing)?\\s+(?:(?:all|the|any|missing|every|project|repo|repository|required|necessary|its|their|our|your|npm|node|js)\\s+)*(?:dependencies|deps|packages|node_modules|node modules|modules|requirements)\\b',
    // the environment, the machine, the harness
    '^(?:set\\s?up|install|bootstrap|prepare)\\s+(?:(?:the|my|this|a|our|your)\\s+)?(?:(?:local|dev|development|work)\\s+)*(?:environment|env|workspace|machine|laptop|harness|toolchain|tooling)\\b',
    // a package manager's install, typed as the command
    '^(?:npm|pnpm|yarn|bun)(?:\\.cmd)?\\s+(?:ci|install|i)\\b',
  ].join('|'),
  'i',
);
const SELFCHECK_RE = /^(?:(?:run|do|execute)\s+)?(?:the\s+)?(?:harness\s+)?self-?check\b/i;
const RUN_RE = /^(?:run|execute|re-?run)\s+(?:`[^`\n]+`|(?:harness|npm|pnpm|yarn|npx|bun|node|git|docker|make|dotnet|python3?|pip3?|sqlcmd)(?:\.cmd)?\s)/i;
/** Longer than this is more than a chore or a question typed into the chat. */
const NOT_A_TICKET_MAX_CHARS = 1500;

/**
 * Why a text given to `harness intake --from` is not a ticket, else undefined.
 * Refused only when all of this holds, so a real ticket never is:
 *  - no Jira-style key anywhere in it;
 *  - no acceptance-criteria list (a criteria section, `AC1:` labels,
 *    checkboxes, Given/When/Then);
 *  - no ticket structure (a heading, a `Description:` label, a code block, a
 *    user story) and at most 1500 characters;
 *  - no word that says something is to be changed or is to happen on its
 *    own (fix, add, implement, remove, ..., a bug, a feature, an endpoint,
 *    CI, a pipeline, a hook, automatically, nightly);
 *  - its first line clearly reads as a chore or a question: install the
 *    dependencies or set up the environment, run a named command, a
 *    self-check step, or "what/why/how/when/where/which/who ...?" (a
 *    question that goes on to say what must or should happen is a report of
 *    something to change, and is not refused).
 * The reason is a fixed phrase (never the text). `--as-ticket` skips this test.
 */
export function notATicket(text: string): string | undefined {
  const clean = stripHiddenUnicode(text).replace(/\r\n?/g, '\n').trim();
  if (!clean || clean.length > NOT_A_TICKET_MAX_CHARS) return undefined;
  if (ANY_KEY_RE.test(clean) || TICKET_SHAPE_RE.test(clean) || CHANGE_RE.test(clean) || CI_RE.test(clean)) return undefined;
  const t = parseTicket(clean);
  if (t.criteria.length && !t.inferred) return undefined;
  const first = (clean.split('\n').find((l) => l.trim()) ?? '').trim().replace(/^(?:[-*•>]|\d+[.)])\s+/, '').replace(LEAD_RE, '');
  if (SELFCHECK_RE.test(first)) return 'it reads as a self-check step';
  // an install or a set-up is a chore when the request itself asks for it; a first clause that reports a problem
  // ("npm install fails on Windows ...", "the install step times out; cache ...") describes something to fix
  if (INSTALL_RE.test(first) && !REPORTS_PROBLEM_RE.test(first.split(/[.;!?]\s/)[0])) return 'it asks to install or set up something';
  if (RUN_RE.test(first)) return 'it asks to run a command';
  // A question is refused when it is the whole text, or when all that follows asks for an answer ("... ? List every
  // line that starts with MARKER-."). One that goes on to say what is wrong or what to build ("... ? Show the text
  // 'No orders yet'.", "... ? Currently the server crashes.") is a ticket.
  if (QUESTION_RE.test(first) && !MODAL.test(clean)) {
    const rest = clean.slice(clean.indexOf('?') + 1).split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
    if (rest.every((x) => ANSWER_ME_RE.test(x) || /\?$/.test(x))) return 'it reads as a question';
  }
  return undefined;
}
