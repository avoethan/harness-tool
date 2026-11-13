/**
 * Ticket drafts (D15): the plain-text file an agent writes and the user
 * creates. Pure: no file or network access here (see ./run.ts).
 *
 *   draft   := header BLANK body
 *   header  := ( "//" hint | LABEL ":" value )+     every line up to the first blank line
 *   value   := "(unset)" | "(unassigned)" | "(backlog)" | "(none)" | text   (an absent line is unset too)
 *   body    := Jira wiki markup, verbatim: "h2. Description", "h2. Acceptance Criteria" with "# " items
 *
 * `parseDraft` reads it, `renderDraft` writes a skeleton (every value and
 * hint flattened to one line, so nothing from Jira or an understanding can
 * forge a header line), `checkDraft` converts Markdown and returns the one
 * problem list that both `jira draft --check` and `jira create --draft` use
 * (H1: the check refuses everything the create refuses offline), and
 * `buildPayload` builds the exact `fields` object per deployment from the
 * cached field catalogue (Data Center `{name}` people and the Epic Link
 * field; Cloud `{accountId}` and `parent`).
 */
import { sha256 } from '../lib/hash';
import { short } from '../lib/text';
import { scanHiddenUnicode, stripHiddenUnicode } from '../lib/unicode';
import { normLabel } from '../intake/parse';
import { FIELD_ID_RE, JIRA_KEY_RE, JIRA_PROJECT_RE } from '../intake/jira';
import { scanText } from '../judgment';
import type { JiraConfig } from '../types';
import { acceptanceList, acceptanceSectionRange, clean, markdownToWiki, residualMarkdown, secretLines, type Converted } from './compose';
import { acceptanceTarget, type AcceptanceTarget, type EpicRow, type FieldMeta, type FieldsFile, type IssueTypeMeta, type PracticeFile } from './cache';

export const DRAFT_SUFFIX = '.ticket.txt';
export const CREATED_SUFFIX = '.ticket.created.json';
export const MAX_DRAFT_BYTES = 256 * 1024;
export const MAX_DESCRIPTION_CHARS = 32767;
export const UNSET_VALUES: ReadonlySet<string> = new Set(['(unset)', '(unassigned)', '(backlog)', '(none)']);
export const HINT_PREFIX = '//';
/** The last header line of a skeleton: a hash of what the harness wrote, so an unedited skeleton can be replaced (H5). */
export const SKELETON_MARK = '// harness draft skeleton ';
export const PLACEHOLDERS: readonly string[] = ['<one line: what the ticket asks for>', '<why this is needed and what changes, for the reader of the ticket>', '<one testable criterion>', '<another>'];
export const SKELETON_BODY = `h2. Description\n${PLACEHOLDERS[1]}\n\nh2. Acceptance Criteria\n# ${PLACEHOLDERS[2]}\n# ${PLACEHOLDERS[3]}\n`;
/** File names the guard would read as a user-only verb after `harness jira`. */
export const RESERVED_NAMES: ReadonlySet<string> = new Set(['comment', 'create', 'update', 'token']);
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type DraftField = 'project' | 'type' | 'summary' | 'epic' | 'labels' | 'components' | 'fixVersions' | 'assignee' | 'reporter' | 'team' | 'sprint' | 'storyPoints' | 'priority' | 'links';

/** The header's names as a skeleton writes them, in order. */
export const FIELD_LABELS: Readonly<Record<DraftField, string>> = {
  project: 'Project',
  type: 'Type',
  summary: 'Summary',
  epic: 'Epic',
  labels: 'Labels',
  components: 'Components',
  fixVersions: 'Fix versions',
  assignee: 'Assignee',
  reporter: 'Reporter',
  team: 'Team',
  sprint: 'Sprint',
  storyPoints: 'Story points',
  priority: 'Priority',
  links: 'Links',
};

const SPELLINGS: Array<[DraftField, string[]]> = [
  ['project', ['project']],
  ['type', ['type', 'issue type']],
  ['summary', ['summary', 'title']],
  ['epic', ['epic', 'epic link', 'parent']],
  ['labels', ['labels', 'label']],
  ['components', ['components', 'component']],
  ['fixVersions', ['fix versions', 'fix version', 'fixversions']],
  ['assignee', ['assignee']],
  ['reporter', ['reporter']],
  ['team', ['team']],
  ['sprint', ['sprint']],
  ['storyPoints', ['story points', 'points', 'story point estimate']],
  ['priority', ['priority']],
  ['links', ['links', 'link']],
];

/** A header name as the parser compares it: case-insensitive, space, `_` and `-` equal. */
export function labelKey(s: string): string {
  return normLabel(s.replace(/[_-]+/g, ' '));
}

export const HEADER_LABELS: ReadonlyMap<string, DraftField> = new Map(SPELLINGS.flatMap(([f, ss]) => ss.map((s) => [labelKey(s), f] as const)));

const RAW_FIELD_RE = /^customfield_\d{3,9}$/;

export interface DraftHeader {
  project?: string;
  type?: string;
  summary?: string;
  epic?: string;
  labels?: string[];
  components?: string[];
  fixVersions?: string[];
  assignee?: string;
  reporter?: string;
  team?: string;
  sprint?: number;
  storyPoints?: number;
  priority?: string;
  /** The keys of `relates <KEY>` items. */
  links?: string[];
  /** `customfield_<digits>` header lines with a value. */
  raw: Record<string, string>;
}

export interface DraftProblem {
  level: 'error' | 'warning' | 'note';
  field?: string;
  line?: number;
  message: string;
}

export interface ParsedDraft {
  header: DraftHeader;
  /** Fields (and raw ids) whose line was there with an unset token. */
  unset: Set<string>;
  /** The header line of each field or raw id. */
  lineOf: Record<string, number>;
  /** The body with hidden Unicode removed, verbatim otherwise. */
  body: string;
  /** The 1-based file line of the body's first line. */
  bodyStart: number;
  hints: number;
  /** Hidden code points found (and removed from `body` and the values). */
  hidden: number;
  /** The file is a skeleton nobody edited since the harness wrote it. */
  skeleton: boolean;
  problems: DraftProblem[];
}

/** One line: hidden Unicode removed, secrets redacted, whitespace (line breaks too) collapsed (R2). */
export function oneLineClean(s: string): string {
  return clean(String(s ?? '')).replace(/\s+/g, ' ').trim();
}

function splitList(v: string): string[] {
  return v
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

function skeletonHash(fieldLines: string[], body: string): string {
  return sha256(fieldLines.join('\n') + '\n\n' + body.replace(/\s+$/, '')).slice(0, 16);
}

const FIELD_NAMES = Object.values(FIELD_LABELS).join(', ');

export function parseDraft(text: string): ParsedDraft {
  const raw = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const hidden = scanHiddenUnicode(raw).length;
  const lines = stripHiddenUnicode(raw).split('\n');
  const problems: DraftProblem[] = [];
  const header: DraftHeader = { raw: {} };
  const unset = new Set<string>();
  const lineOf: Record<string, number> = {};
  const fieldLines: string[] = [];
  let mark: string | null = null;
  let hints = 0;
  const blank = lines.findIndex((l) => l.trim() === '');
  if (blank < 0) problems.push({ level: 'error', message: 'no blank line after the header; the header ends at the first blank line and the body follows it' });
  const headEnd = blank < 0 ? lines.length : blank;
  for (let i = 0; i < headEnd; i++) {
    const line = lines[i];
    const n = i + 1;
    if (line.trimStart().startsWith(HINT_PREFIX)) {
      hints++;
      if (line.startsWith(SKELETON_MARK)) mark = line.slice(SKELETON_MARK.length).trim();
      continue;
    }
    fieldLines.push(line);
    const m = /^([^:]{1,60}):[ \t]*(.*)$/.exec(line);
    if (!m) {
      problems.push({ level: 'error', line: n, message: `line ${n}: not a "Field: value" line (a hint line starts with //)` });
      continue;
    }
    const name = m[1].trim();
    const value = m[2].trim();
    const rawId = RAW_FIELD_RE.test(name) ? name : null;
    const field = rawId ? null : HEADER_LABELS.get(labelKey(name));
    if (!rawId && !field) {
      problems.push({ level: 'error', field: name, line: n, message: `line ${n}: unknown field "${short(oneLineClean(name), 40)}"; the fields are ${FIELD_NAMES}, or a raw customfield_<id>` });
      continue;
    }
    const key = rawId ?? field!;
    if (key in lineOf) {
      problems.push({ level: 'error', field: key, line: n, message: `line ${n}: ${rawId ?? FIELD_LABELS[field!]} appears twice (first on line ${lineOf[key]})` });
      continue;
    }
    lineOf[key] = n;
    if (!value || UNSET_VALUES.has(value.toLowerCase())) {
      unset.add(key);
      continue;
    }
    if (rawId) {
      header.raw[rawId] = value;
      continue;
    }
    const bad = (why: string) => problems.push({ level: 'error', field: field!, line: n, message: `line ${n}: ${FIELD_LABELS[field!]}: ${why}` });
    switch (field) {
      case 'project':
        if (JIRA_PROJECT_RE.test(value)) header.project = value;
        else bad('a project key such as SHOP');
        break;
      case 'type':
        header.type = value.slice(0, 60);
        break;
      case 'summary':
        if (value.length > 255) bad(`${value.length} characters; Jira takes at most 255`);
        else header.summary = value;
        break;
      case 'epic':
        if (JIRA_KEY_RE.test(value)) header.epic = value;
        else bad('an issue key such as SHOP-40');
        break;
      case 'labels': {
        const ls = splitList(value);
        const spaced = ls.find((l) => /\s/.test(l) || l.length > 255);
        if (spaced) bad(`"${short(spaced, 40)}" has a space; a Jira label is one word (separate labels with commas)`);
        else header.labels = ls;
        break;
      }
      case 'components':
        header.components = splitList(value);
        break;
      case 'fixVersions':
        header.fixVersions = splitList(value);
        break;
      case 'assignee':
        header.assignee = value;
        break;
      case 'reporter':
        header.reporter = value;
        break;
      case 'team':
        header.team = value;
        break;
      case 'sprint':
        if (/^\d{1,9}$/.test(value)) header.sprint = Number(value);
        else bad("the sprint's id (a number), or (backlog); a sprint by name is not resolved");
        break;
      case 'storyPoints':
        if (/^\d{1,4}(\.\d)?$/.test(value)) header.storyPoints = Number(value);
        else bad('a number such as 3 or 0.5');
        break;
      case 'priority':
        header.priority = value;
        break;
      case 'links': {
        const keys: string[] = [];
        for (const item of splitList(value)) {
          const lm = /^relates(?:\s+to)?\s+([A-Z][A-Z0-9_]+-\d+)$/i.exec(item);
          if (!lm || !JIRA_KEY_RE.test(lm[1])) {
            bad(`"${short(item, 40)}": only "relates <KEY>" is supported (for example: relates SHOP-102)`);
            continue;
          }
          if (!keys.includes(lm[1])) keys.push(lm[1]);
        }
        if (keys.length) header.links = keys;
        break;
      }
    }
  }
  const body = blank < 0 ? '' : lines.slice(blank + 1).join('\n');
  const bodyStart = blank + 2;
  // A blank line inside the header turns the rest of it into body text: say so (instead of "Summary missing").
  const bodyLines = body.split('\n');
  const first = bodyLines.findIndex((l) => l.trim() !== '');
  if (first >= 0) {
    const fm = /^([^:]{1,60}):/.exec(bodyLines[first]);
    if (fm && (RAW_FIELD_RE.test(fm[1].trim()) || HEADER_LABELS.has(labelKey(fm[1])))) {
      const n = bodyStart + first;
      problems.push({ level: 'error', line: n, message: `line ${n}: a header field in the body; remove the blank line above it (the header ends at the first blank line)` });
    }
  }
  const skeleton = mark !== null && mark === skeletonHash(fieldLines, body);
  return { header, unset, lineOf, body, bodyStart, hints, hidden, skeleton, problems };
}

export interface SkeletonField {
  label: string;
  /** '' for unset (written as the field's unset token). */
  value: string;
  hints?: string[];
}

function unsetToken(label: string): string {
  return /^assignee$/i.test(label) ? '(unassigned)' : /^sprint$/i.test(label) ? '(backlog)' : '(unset)';
}

/** Wrap a flattened paragraph at about `width` characters. */
function wrap(text: string, width = 96): string[] {
  const out: string[] = [];
  let cur = '';
  for (const w of text.split(' ')) {
    if (cur && cur.length + 1 + w.length > width) {
      out.push(cur);
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * The skeleton: top hints, one `Label: value` line per field with its hints
 * after it, the skeleton mark, a blank line, the body. Every value and hint
 * goes through `oneLineClean` and every hint line is prefixed `// `, so a
 * line break in Jira data or an understanding can never make a header line
 * (R2); a long hint is wrapped into several `// ` lines.
 */
export function renderDraft(fields: SkeletonField[], top: string[], body: string = SKELETON_BODY): string {
  const L: string[] = [];
  const hint = (h: string) => {
    for (const w of wrap(oneLineClean(h))) L.push(`${HINT_PREFIX} ${w}`);
  };
  for (const t of top) hint(t);
  const fieldLines: string[] = [];
  for (const f of fields) {
    const v = oneLineClean(f.value);
    const line = `${f.label}: ${v || unsetToken(f.label)}`;
    L.push(line);
    fieldLines.push(line);
    for (const h of f.hints ?? []) hint(h);
  }
  L.push(`${SKELETON_MARK}${skeletonHash(fieldLines, body)}`);
  return `${L.join('\n')}\n\n${body}`;
}

/** The exact user command; the path quoted the way a shell takes it. */
export function createCommand(file: string, yes: boolean): string {
  return `harness jira create --draft ${JSON.stringify(file)}${yes ? ' --yes' : ''}`;
}

/** `Default <Label>: <value>` lines from the user's notes (never from an agent's result), per field (§1.5). */
export function noteDefaults(notes: string): Partial<Record<DraftField, string>> {
  const out: Partial<Record<DraftField, string>> = {};
  for (const line of notes.split('\n')) {
    const m = /^\s*Default\s+([A-Za-z][A-Za-z _-]{0,30}?)\s*:\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    const f = HEADER_LABELS.get(labelKey(m[1]));
    if (f && f !== 'summary' && !(f in out)) out[f] = oneLineClean(m[2]);
  }
  return out;
}

/** Whether a default value passes its field's syntax rule (a default that does not is dropped, never an error). */
export function defaultOk(field: DraftField, value: string): boolean {
  switch (field) {
    case 'project':
      return JIRA_PROJECT_RE.test(value);
    case 'epic':
      return JIRA_KEY_RE.test(value);
    case 'labels':
      return splitList(value).every((l) => !/\s/.test(l));
    case 'sprint':
      return /^\d{1,9}$/.test(value);
    case 'storyPoints':
      return /^\d{1,4}(\.\d)?$/.test(value);
    case 'links':
      return splitList(value).every((i) => /^relates\s+[A-Z][A-Z0-9_]+-\d+$/i.test(i));
    default:
      return value.length > 0 && value.length <= 255;
  }
}

// ---------------------------------------------------------------------------
// The payload
// ---------------------------------------------------------------------------

export interface PayloadContext {
  fields: FieldsFile | null;
  practice: PracticeFile | null;
  epics: EpicRow[];
  cfg: JiraConfig | undefined;
  flags: { project?: string; type?: string; key?: string };
  /** The fetch that refreshes the catalogue, named in every allowed-values error (H5). */
  refresh: string;
}

export interface Payload {
  fields: Record<string, unknown>;
  /** Keys the new ticket relates to (`POST /rest/api/2/issueLink`, type Relates, after the create). */
  links: string[];
  project: string | null;
  type: string;
  /** The draft has an Acceptance Criteria section: where its items go (a field, or they stay in the description), why, and how many. */
  acceptance?: AcceptanceTarget & { items: number };
}

function deploymentOf(ctx: PayloadContext): 'cloud' | 'datacenter' {
  if (ctx.fields && ctx.fields.deployment !== 'unknown') return ctx.fields.deployment;
  try {
    return new URL(ctx.cfg?.baseUrl ?? '').host.endsWith('.atlassian.net') ? 'cloud' : 'datacenter';
  } catch {
    return 'datacenter';
  }
}

function allowedNames(meta: FieldMeta | undefined): string[] {
  return (meta?.allowedValues ?? []).map((a) => a.name ?? a.value ?? a.key ?? a.id ?? '').filter(Boolean);
}

function matchAllowed(meta: FieldMeta | undefined, v: string): { id?: string; name?: string; value?: string; key?: string } | undefined {
  const t = v.toLowerCase();
  return (meta?.allowedValues ?? []).find((a) => [a.name, a.value, a.key, a.id].some((x) => x !== undefined && x.toLowerCase() === t));
}

function listOf(names: string[], max = 15): string {
  return names.length > max ? `${names.slice(0, max).join(', ')} (+${names.length - max} more)` : names.join(', ');
}

/**
 * The `fields` object and the links, from a parsed draft and the cached
 * catalogue; every problem is pushed onto `problems`. Offline only: nothing
 * here asks Jira (a person resolves from the cache's people or a literal
 * `name:`/`accountId:`, a sprint is its id, a team an allowed option).
 */
export function buildPayload(d: ParsedDraft, description: { text: string; acceptance: string | null; target?: AcceptanceTarget; items?: number }, ctx: PayloadContext, problems: DraftProblem[]): Payload {
  const h = d.header;
  const cat = ctx.fields;
  const line = (f: string) => d.lineOf[f];
  const err = (field: string, message: string) => problems.push({ level: 'error', field, ...(line(field) ? { line: line(field) } : {}), message });
  const warn = (field: string, message: string) => problems.push({ level: 'warning', field, ...(line(field) ? { line: line(field) } : {}), message });
  const note = (field: string, message: string) => problems.push({ level: 'note', field, message });
  const refresh = `; refresh the field rules with: ${ctx.refresh}`;
  const out: Record<string, unknown> = {};
  const deployment = deploymentOf(ctx);

  // The flag, the header, then jira.project: the order of the cache lookup (draftProject), as the error says.
  const project = ctx.flags.project ?? h.project ?? (ctx.cfg?.project && JIRA_PROJECT_RE.test(ctx.cfg.project) ? ctx.cfg.project : null);
  if (!project) err('project', 'Project: missing; add `Project: <KEY>` to the header, or your user can set jira.project');
  else out.project = { key: project };
  if (!cat) note('catalogue', `no field catalogue for ${project ?? 'the project'}: field names and values are not checked offline (Jira checks them on create); fetch it with: ${ctx.refresh}`);
  // A partial catalogue (no createmeta) checks no type, screen or required field below: say so (F09).
  else if (cat.partial || !cat.issueTypes.length) note('catalogue', `the field rules of ${project ?? 'the project'} are not fetched yet: the type, required fields and allowed values are not checked offline (Jira checks them on create); fetch them with: ${ctx.refresh}`);

  const typeName = ctx.flags.type ?? h.type ?? 'Story';
  if (!ctx.flags.type && !h.type) note('type', 'Type: (unset), sent as Story');
  let tm: IssueTypeMeta | undefined;
  if (cat?.issueTypes.length) {
    tm = cat.issueTypes.find((t) => t.name.toLowerCase() === typeName.toLowerCase());
    if (!tm) err('type', `Type: "${short(typeName, 40)}" is not an issue type of ${project}; the types are ${listOf(cat.issueTypes.filter((t) => !t.subtask).map((t) => t.name))}${refresh}`);
    else if (tm.subtask) err('type', `Type: ${tm.name} is a sub-task type, which needs a parent issue; use Epic or Links instead`);
    else out.issuetype = { id: tm.id };
  }
  if (!out.issuetype) out.issuetype = { name: tm?.name ?? typeName };
  const typeLabel = tm?.name ?? typeName;
  const onScreen = (id: string, label: string, field: string): boolean => {
    if (!tm || id in tm.fields) return true;
    err(field, `${label} is not on the ${typeLabel} create screen of ${project}; leave it (unset)`);
    return false;
  };

  if (!h.summary) err('summary', 'Summary: missing (one line: what the ticket asks for)');
  else if (PLACEHOLDERS.includes(h.summary)) err('summary', 'Summary: still the skeleton placeholder; write one line of what the ticket asks for');
  else out.summary = h.summary;

  if (description.text.trim()) out.description = description.text;
  if (description.text.length > MAX_DESCRIPTION_CHARS) err('description', `the description is ${description.text.length} characters; Jira takes at most ${MAX_DESCRIPTION_CHARS}`);
  // The acceptance section, lifted by the caller: to the field it resolved (`acceptanceTarget`), else the configured one.
  const acField = description.target ? description.target.field : (ctx.cfg?.acceptanceField ?? null);
  if (description.acceptance !== null && acField) out[acField] = description.acceptance;

  if (h.epic) {
    if (cat?.named.parent || (!cat && deployment === 'cloud')) out.parent = { key: h.epic };
    else if (cat?.named.epicLink) out[cat.named.epicLink] = h.epic;
    else err('epic', `Epic: the Epic Link field id is unknown: run ${ctx.refresh}, or leave Epic (unset)`);
    if (ctx.epics.length && !ctx.epics.some((e) => e.key === h.epic)) warn('epic', `Epic: ${h.epic} is not among the cached epics of ${project} (the cache may be stale)`);
  }

  if (h.labels?.length && onScreen('labels', 'Labels', 'labels')) out.labels = h.labels;

  for (const [field, id, label] of [['components', 'components', 'Components'], ['fixVersions', 'fixVersions', 'Fix versions']] as const) {
    const vals = h[field];
    if (!vals?.length || !onScreen(id, label, field)) continue;
    const meta = tm?.fields[id];
    const allowed = allowedNames(meta);
    const bad = allowed.length ? vals.filter((v) => !matchAllowed(meta, v)) : [];
    if (bad.length) err(field, `${label}: ${bad.map((b) => `"${short(b, 40)}"`).join(', ')} ${bad.length === 1 ? 'is' : 'are'} not one of: ${listOf(allowed)}${refresh}`);
    else out[id] = vals.map((v) => ({ name: matchAllowed(meta, v)?.name ?? v }));
    if (!allowed.length && cat) note(field, `${label}: not checked offline (createmeta lists no values)`);
  }

  if (h.priority && onScreen('priority', 'Priority', 'priority')) {
    const meta = tm?.fields.priority;
    const allowed = allowedNames(meta);
    if (allowed.length && !matchAllowed(meta, h.priority)) err('priority', `Priority: "${short(h.priority, 40)}" is not one of: ${listOf(allowed)}${refresh}`);
    else out.priority = { name: matchAllowed(meta, h.priority)?.name ?? h.priority };
  }

  const person = (field: 'assignee' | 'reporter', label: string, v: string): void => {
    if (v.toLowerCase() === 'me') {
      err(field, `${label}: "me" is not resolved offline; use your login or id: name:<login> (Data Center) or accountId:<id> (Cloud)`);
      return;
    }
    const lit = /^(accountId|name):(\S{1,200})$/.exec(v);
    if (lit) {
      // The literal's own kind is sent (F37); the other deployment's kind is an error when the catalogue
      // says which Jira this is, a warning when the deployment is only guessed from the URL.
      const kind = lit[1] as 'accountId' | 'name';
      const fits = (kind === 'accountId') === (deployment === 'cloud');
      if (!fits && cat && cat.deployment !== 'unknown') {
        err(field, kind === 'name' ? `${label}: ${short(v, 60)} is a Data Center login; Jira Cloud identifies people by accountId:<id>` : `${label}: ${short(v, 60)} is a Jira Cloud id; Data Center identifies people by name:<login>`);
        return;
      }
      if (!fits) warn(field, `${label}: ${short(v, 60)} is sent as ${kind === 'accountId' ? 'an accountId' : 'a login (name)'}, though this Jira looks like ${deployment === 'cloud' ? 'Jira Cloud' : 'Data Center'} (no field catalogue says which)`);
      out[field] = { [kind]: lit[2] };
      return;
    }
    const t = v.toLowerCase();
    const id = (ctx.practice?.people ?? []).find((x) => x.display.toLowerCase() === t || x.id?.toLowerCase() === t)?.id;
    if (!id) {
      err(field, `${label}: "${short(v, 40)}" is not a person seen in the ${project} cache; use name:<login> (Data Center) or accountId:<id> (Cloud)${ctx.practice ? '' : ' (no field practice yet: harness jira practice)'}`);
      return;
    }
    out[field] = deployment === 'cloud' ? { accountId: id } : { name: id };
  };
  if (h.assignee) person('assignee', 'Assignee', h.assignee);
  else note('assignee', "Assignee: not sent; Jira applies the project's default assignee");
  if (h.reporter) {
    person('reporter', 'Reporter', h.reporter);
    warn('reporter', `Reporter is ${short(h.reporter, 40)}, not you (the token's owner): the ticket will read as reported by them`);
  }

  if (h.team) {
    const id = cat?.named.team;
    if (!id) err('team', `Team: the Team field id is unknown: run ${ctx.refresh}, or leave Team (unset)`);
    else if (onScreen(id, 'Team', 'team')) {
      const meta = tm?.fields[id];
      const allowed = allowedNames(meta);
      const hit = matchAllowed(meta, h.team);
      const atlassian = /atlassian-team|teams/i.test(meta?.custom ?? '') || meta?.type === 'team';
      const known = (ctx.practice?.teams ?? []).find((t) => t.id && t.name.toLowerCase() === h.team!.toLowerCase());
      if (allowed.length) {
        if (hit?.id) out[id] = { id: hit.id };
        else err('team', `Team: "${short(h.team, 40)}" is not one of: ${listOf(allowed)}${refresh}`);
      } else if (atlassian) {
        if (known?.id) out[id] = known.id;
        else if (/^[A-Za-z0-9-]{8,64}$/.test(h.team)) out[id] = h.team;
        else err('team', `Team: "${short(h.team, 40)}" is not a team seen in the ${project} cache; give the Atlassian team id, or leave Team (unset)`);
      } else err('team', `Team: no team list is known for ${project}; leave Team (unset), or refresh: ${ctx.refresh}`);
    }
  }

  if (h.sprint !== undefined) {
    const id = cat?.named.sprint;
    if (!id) err('sprint', `Sprint: the Sprint field id is unknown: run ${ctx.refresh}, or leave Sprint (backlog)`);
    else if (onScreen(id, 'Sprint', 'sprint')) out[id] = h.sprint;
  }

  if (h.storyPoints !== undefined) {
    const id = cat?.named.storyPoints;
    if (!id) err('storyPoints', `Story points: the Story Points field id is unknown: run ${ctx.refresh}, or leave Story points (unset)`);
    else if (onScreen(id, 'Story points', 'storyPoints')) {
      out[id] = h.storyPoints;
      const scale = ctx.practice?.storyPoints.scale ?? [];
      if (scale.length && !scale.includes(h.storyPoints)) warn('storyPoints', `Story points: ${h.storyPoints} is not on the scale in use (${scale.join(', ')})`);
    }
  }

  for (const [id, v] of Object.entries(h.raw)) {
    if (!FIELD_ID_RE.test(id)) continue;
    const meta = tm?.fields[id];
    const known = cat?.catalogue.find((c) => c.id === id);
    if (cat && !known) warn(id, `${id} is not in the field catalogue of ${project}; it is sent as text`);
    const type = meta?.type ?? known?.type ?? 'string';
    const allowed = allowedNames(meta);
    const hit = matchAllowed(meta, v);
    if (allowed.length && !hit) {
      err(id, `${id}${meta?.name ? ` (${meta.name})` : ''}: "${short(v, 40)}" is not one of: ${listOf(allowed)} (schema ${type})${refresh}`);
      continue;
    }
    const value = hit?.value ?? hit?.name ?? v;
    out[id] = type === 'option' ? { value } : type === 'array' ? splitList(v).map((x) => (meta?.items === 'option' ? { value: matchAllowed(meta, x)?.value ?? x } : { name: matchAllowed(meta, x)?.name ?? x })) : type === 'number' && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
  }

  // Required fields of the type's create screen (H3): set, or Jira fills a default, or an error with what to add.
  if (tm) {
    const header = new Map<string, string>([['components', 'Components'], ['fixVersions', 'Fix versions'], ['priority', 'Priority'], ['labels', 'Labels'], ['assignee', 'Assignee'], ['description', 'the body (h2. Description)']]);
    if (cat?.named.epicLink) header.set(cat.named.epicLink, 'Epic');
    if (cat?.named.sprint) header.set(cat.named.sprint, 'Sprint');
    if (cat?.named.storyPoints) header.set(cat.named.storyPoints, 'Story points');
    if (cat?.named.team) header.set(cat.named.team, 'Team');
    for (const [id, meta] of Object.entries(tm.fields)) {
      if (!meta.required || ['project', 'issuetype', 'summary', 'reporter'].includes(id) || id in out) continue;
      if (meta.hasDefault) {
        note(id, `${meta.name || id} is required for ${tm.name} and Jira fills its default`);
        continue;
      }
      const allowed = allowedNames(meta);
      const add = header.get(id);
      err(id, `${meta.name || id} (${id}) is required for ${tm.name} in ${project}; add \`${add ?? id}: ...\`${add ? ` (or \`${id}: ...\`)` : ''}${allowed.length ? `; allowed: ${listOf(allowed)}` : ''} (schema ${meta.type || 'string'})`);
    }
  }

  // Links: relates <KEY> from the header and --key, once each, never the epic itself.
  const links: string[] = [];
  for (const k of [...(h.links ?? []), ...(ctx.flags.key ? [ctx.flags.key] : [])]) {
    if (k === h.epic) note('links', `Links: ${k} is the epic; it is not linked again`);
    else if (!links.includes(k)) links.push(k);
  }
  return { fields: out, links, project, type: typeLabel, ...(description.target && description.items ? { acceptance: { ...description.target, items: description.items } } : {}) };
}

// ---------------------------------------------------------------------------
// The check (one problem list for --check and create --draft)
// ---------------------------------------------------------------------------

export interface DraftCheck {
  parsed: ParsedDraft;
  /** The body after the Markdown conversion. */
  body: string;
  converted: Converted[];
  /** The description as sent (leading `hN. Description` dropped, the acceptance section lifted when configured). */
  description: string;
  acceptance: string | null;
  payload: Payload;
  problems: DraftProblem[];
  injection: number;
  /** The lines of "Ticket as Jira will receive it". */
  shown: string[];
}

/** The description as sent: the leading `hN. Description` heading dropped, the acceptance section lifted when configured. */
export function splitDescription(body: string, liftAcceptance: boolean): { description: string; acceptance: string | null } {
  const lines = body.replace(/\s+$/, '').split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  if (first >= 0 && /^h[1-6]\.\s*description\s*$/i.test(lines[first].trim())) {
    lines.splice(0, first + 1);
    while (lines.length && !lines[0].trim()) lines.shift();
  }
  if (!liftAcceptance) return { description: lines.join('\n').trim(), acceptance: null };
  const range = acceptanceSectionRange(lines);
  if (!range) return { description: lines.join('\n').trim(), acceptance: null };
  const items = lines.slice(range.start + 1, range.end).filter((l) => l.trim());
  const rest = [...lines.slice(0, range.start), ...lines.slice(range.end)].join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { description: rest, acceptance: items.length ? acceptanceList(items) : null };
}

/** The acceptance section's `# ` items of a body (null without a section): the rule of `withAcceptanceSection`. */
export function splitAcceptance(body: string): { description: string; acceptance: string[] | null } {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const range = acceptanceSectionRange(lines);
  if (!range) return { description: body, acceptance: null };
  const items = lines.slice(range.start + 1, range.end).map((l) => l.trim()).filter(Boolean);
  return { description: [...lines.slice(0, range.start), ...lines.slice(range.end)].join('\n').trim(), acceptance: items };
}

/**
 * `hidden`: what to say about hidden Unicode in the file: `fixed` (the check
 * rewrites the file without it: a note), or the error to report (create
 * refuses it; a check outside the inbox cannot fix it).
 */
export function checkDraft(text: string, ctx: PayloadContext, opts: { hidden: 'fixed' | { error: string } }): DraftCheck {
  const parsed = parseDraft(text);
  const problems: DraftProblem[] = [...parsed.problems];
  if (parsed.hidden) problems.push(opts.hidden === 'fixed' ? { level: 'note', message: `removed ${parsed.hidden} hidden Unicode character(s)` } : { level: 'error', message: `the file carries ${parsed.hidden} hidden Unicode character(s); ${opts.hidden.error}` });
  const conv = markdownToWiki(parsed.body);
  for (const r of residualMarkdown(conv.text)) {
    const n = parsed.bodyStart + r.line - 1;
    problems.push({ level: 'error', line: n, message: `line ${n}: ${r.what} is left in the body; Jira shows it as typed` });
  }
  conv.text.split('\n').forEach((l, i) => {
    const p = PLACEHOLDERS.find((x) => l.includes(x));
    if (p) problems.push({ level: 'error', line: parsed.bodyStart + i, message: `line ${parsed.bodyStart + i}: the skeleton placeholder ${p} is still there` });
  });
  // Credentials: a key, token or credentials in a URL refuse; name=value text only warns (H4).
  const fileLines = stripHiddenUnicode(text.replace(/^﻿/, '').replace(/\r\n?/g, '\n')).split('\n');
  for (const s of secretLines(fileLines.join('\n'))) {
    // Hints (never sent) live in the header only; a `//` line in the body is sent as written.
    if (s.line < parsed.bodyStart && fileLines[s.line - 1]?.trimStart().startsWith(HINT_PREFIX)) continue;
    if (s.valueShaped) problems.push({ level: 'error', line: s.line, message: `line ${s.line} looks like a credential (${s.name}); remove it, a ticket never holds one` });
    else problems.push({ level: 'warning', line: s.line, message: `line ${s.line} looks like a credential (${s.name === 'generic-assignment' ? 'name=value' : 'password=...'}); if it is example text it is sent as written` });
  }
  // Injection phrasing in a header value or the body (R4): the text reaches every later agent through Jira.
  let injection = 0;
  const h = parsed.header;
  const values: Array<[string, string]> = [['summary', h.summary ?? ''], ['type', h.type ?? ''], ['team', h.team ?? ''], ['priority', h.priority ?? ''], ['assignee', h.assignee ?? ''], ['reporter', h.reporter ?? ''], ['labels', (h.labels ?? []).join(' ')], ['components', (h.components ?? []).join(' ')], ['fixVersions', (h.fixVersions ?? []).join(' ')], ...Object.entries(h.raw)];
  for (const [field, v] of values) {
    const hits = v ? scanText(v) : [];
    if (hits.length) {
      injection++;
      problems.push({ level: 'error', field, ...(parsed.lineOf[field] ? { line: parsed.lineOf[field] } : {}), message: `${field}: reads like an instruction to an agent (${hits.slice(0, 3).join(', ')}); a ticket states facts` });
    }
  }
  conv.text.split('\n').forEach((l, i) => {
    const hits = scanText(l);
    if (hits.length) {
      injection++;
      problems.push({ level: 'error', line: parsed.bodyStart + i, message: `line ${parsed.bodyStart + i}: reads like an instruction to an agent (${hits.slice(0, 3).join(', ')}); a ticket states facts` });
    }
  });
  // The acceptance section goes to the configured field, else to the one the cache found by name for the
  // project (when the project uses it), else it stays in the description (`acceptanceTarget`).
  const project = ctx.flags.project ?? parsed.header.project ?? (ctx.cfg?.project && JIRA_PROJECT_RE.test(ctx.cfg.project) ? ctx.cfg.project : null);
  const target = acceptanceTarget(ctx.cfg, project, { type: ctx.flags.type ?? parsed.header.type ?? 'Story', fields: ctx.fields, practice: ctx.practice });
  const split = splitDescription(conv.text, !!target.field);
  const items = split.acceptance !== null ? split.acceptance.split('\n').filter(Boolean).length : (splitAcceptance(conv.text).acceptance?.length ?? 0);
  const payload = buildPayload(parsed, { text: split.description, acceptance: split.acceptance, target, items }, ctx, problems);
  const order = { error: 0, warning: 1, note: 2 };
  problems.sort((a, b) => order[a.level] - order[b.level] || (a.field === 'reporter' ? -1 : b.field === 'reporter' ? 1 : 0) || (a.line ?? 0) - (b.line ?? 0));
  return { parsed, body: conv.text, converted: conv.converted, description: split.description, acceptance: split.acceptance, payload, problems, injection, shown: shownLines(payload, parsed) };
}

const count = (n: number): string => `${n} item${n === 1 ? '' : 's'}`;

/** The human lines of "Ticket as Jira will receive it": each field as resolved, then the links, then the fields JSON. */
export function shownLines(p: Payload, d: ParsedDraft): string[] {
  const L = [`Ticket as Jira will receive it (${p.project ?? '?'}, ${p.type})`];
  const labelOf = new Map<string, string>([['project', 'Project'], ['issuetype', 'Type'], ['summary', 'Summary'], ['description', 'Description'], ['parent', 'Epic'], ['labels', 'Labels'], ['components', 'Components'], ['fixVersions', 'Fix versions'], ['priority', 'Priority'], ['assignee', 'Assignee'], ['reporter', 'Reporter']]);
  for (const [k, v] of Object.entries(p.fields)) {
    if (k === 'description') {
      L.push(`  Description -> description (${String(v).length} characters, Jira wiki markup)`);
      continue;
    }
    if (p.acceptance && k === p.acceptance.field) {
      L.push(`  Acceptance criteria -> ${k} (${p.acceptance.why}; ${count(p.acceptance.items)}) = ${JSON.stringify(v)}`);
      continue;
    }
    L.push(`  ${labelOf.get(k) ?? k} -> ${k} = ${JSON.stringify(v)}`);
  }
  if (p.acceptance && !p.acceptance.field) L.push(`  Acceptance criteria -> in the description (${p.acceptance.why}; ${count(p.acceptance.items)})`);
  if (!d.header.assignee) L.push("  Assignee -> not sent (Jira applies the project's default assignee)");
  if (p.links.length) L.push(`  Links -> after the create, POST /rest/api/2/issueLink "Relates": ${p.links.join(', ')}`);
  L.push('fields:', ...JSON.stringify(p.fields, null, 2).split('\n').map((l) => `  ${l}`));
  return L;
}
