/**
 * The local, read-only copy of one Jira project, and its loaders.
 *
 *   ~/.harness/jira/<PROJECT>/samples.json     the tickets (SamplesFile), merged over every scope fetched
 *   ~/.harness/jira/<PROJECT>/fields.json      the field catalogue and createmeta (FieldsFile)
 *   ~/.harness/jira/<PROJECT>/practice.json    how the project fills its fields (+ practice.txt)
 *   ~/.harness/jira/<PROJECT>/map.json         epics -> tickets, the rest by component (+ map.txt)
 *   ~/.harness/jira/<PROJECT>/signals.json     the reopened signals already recorded
 *   ~/.harness/jira/<PROJECT>/understanding/   the agent-written, harness-checked understanding
 *       epics/<fileId>.json (+ .prev.json), project.json (+ .prev.json), project.txt,
 *       notes.txt (the user's, created once), pending.json, journal.jsonl
 *
 * Every string in these files came from Jira through `clean()` (hidden Unicode
 * removed, secrets redacted); the folder is under the harness home, so the
 * agent's file tools cannot write it and nothing in it reaches a repository or
 * the report. No id with `:` reaches the file system (`fileIdOf`).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { JiraConfig } from '../types';
import { readJsonOr, readTextOr, writeJson } from '../lib/fsx';
import { harnessHome } from '../lib/paths';
import { repoIdFor } from '../lib/config';
import { nearestRepoRoot } from '../lib/git';
import { FIELD_ID_RE, JIRA_KEY_RE, JIRA_PROJECT_RE } from '../intake/jira';
import { getCurrentTask, listBriefs, loadBrief, type BriefFile } from '../intake/brief';
import { clean } from './compose';

/** A cache older than this many days is stale: the brief, drafts and `show` say so and name the refresh. */
export const STALE_DAYS = 14;
/** An understanding older than this many days is past review: it is shown with that note and re-analysed. */
export const REVIEW_DAYS = 90;

export type StatusCategory = 'new' | 'indeterminate' | 'done';

/** The JQL date `fetch --all` starts from (every ticket of the scope); a resume record with this `from` is a walk. */
export const EPOCH_FROM = '1970-01-01 00:00';

export interface ScopeRecord {
  scope: 'project' | 'mine' | 'epic' | 'jql';
  /** The JQL sent, without the incremental clause and the order. */
  jql: string;
  seed?: string;
  /** max(updated) over every run of this scope, as Jira returned it. */
  watermark: string | null;
  fetchedAt: string;
  issues: number;
  total: number | null;
  /** Set by an incremental run cut at --max: the next run of the scope goes on from here. */
  resume?: { from: string; startAt: number; maxUpdated: string | null };
}

export interface CachedIssue {
  key: string;
  id: string;
  type: string;
  subtask: boolean;
  hierarchyLevel?: number;
  status: string;
  statusCategory: StatusCategory;
  resolution?: string;
  summary: string;
  description: string;
  descriptionTruncated?: true;
  acceptance?: string;
  labels: string[];
  components: string[];
  fixVersions: string[];
  priority?: string;
  assignee?: { name: string; id?: string };
  reporter?: { name: string; id?: string };
  created: string;
  updated: string;
  resolved?: string;
  epic?: string;
  parent?: string;
  sprint?: { id?: number; name: string };
  storyPoints?: number;
  team?: { id?: string; name: string };
  links: Array<{ type: string; dir: 'in' | 'out'; key: string }>;
  /** sha256 of what a digest bundle shows of the ticket (H5); `updated` is not in it. */
  contentHash: string;
  fetchedAt: string;
}

export interface SamplesFile {
  version: 1;
  baseUrl: string;
  project: string;
  fetchedAt: string;
  scopes: Record<string, ScopeRecord>;
  issues: Record<string, CachedIssue>;
}

export interface CatalogueField {
  id: string;
  name: string;
  custom: boolean;
  type: string;
  items?: string;
  clauseNames: string[];
}

export interface FieldMeta {
  name: string;
  required: boolean;
  hasDefault: boolean;
  type: string;
  items?: string;
  custom?: string;
  allowedValues?: Array<{ id?: string; name?: string; value?: string; key?: string }>;
}

export interface IssueTypeMeta {
  id: string;
  name: string;
  subtask: boolean;
  hierarchyLevel?: number;
  fields: Record<string, FieldMeta>;
}

export interface NamedFields {
  /** Data Center's Epic Link custom field. */
  epicLink: string | null;
  /** The epic goes through `parent` (Jira Cloud, or no Epic Link field). */
  parent: boolean;
  /** How JQL names the epic relation: `parent` or `cf[NNNNN]`. */
  epicJql: string | null;
  epicName?: string;
  sprint: string | null;
  storyPoints: string | null;
  team: string | null;
  acceptance: string | null;
}

export interface FieldsFile {
  version: 1;
  baseUrl: string;
  project: string;
  fetchedAt: string;
  deployment: 'cloud' | 'datacenter' | 'unknown';
  /** Written by `intake --jira` from the field catalogue alone (no createmeta); `jira fetch` completes it. */
  partial?: true;
  catalogue: CatalogueField[];
  /** Lower-cased field name -> id. */
  byName: Record<string, string>;
  named: NamedFields;
  issueTypes: IssueTypeMeta[];
}

export interface PracticeFile {
  version: 1;
  project: string;
  /** = samples.fetchedAt, so two runs on one cache write the same bytes. */
  computedAt: string;
  tickets: number;
  types: Array<{ name: string; count: number }>;
  fields: Record<string, { name: string; filled: number; fillRate: number; values?: Array<{ value: string; count: number }>; lastUsed?: string }>;
  storyPoints: { filled: number; scale: number[]; median: number | null };
  acceptance: { location: 'field' | 'description' | 'mixed' | 'none'; fieldId?: string; heading?: string; rate: number };
  people: Array<{ display: string; id?: string; count: number }>;
  teams: Array<{ id?: string; name: string; count: number }>;
  epics: { withEpic: number; withoutEpic: number; epicCount: number };
}

export interface EpicRow {
  key: string;
  summary: string;
  status: string;
  statusCategory: StatusCategory;
  tickets: number;
  done: number;
  inProgress: number;
  todo: number;
  updated: string;
  children: string[];
  /** The tickets' content hash as the digest computes it (H5), to tell a changed epic from a current one. */
  ticketsHash: string;
  state?: string;
  understoodAt?: string;
}

export interface NoEpicGroup {
  id: `no-epic:${string}`;
  component: string;
  tickets: number;
  done: number;
  children: string[];
  ticketsHash: string;
  state?: string;
  understoodAt?: string;
}

export interface MapFile {
  version: 1;
  project: string;
  computedAt: string;
  epics: EpicRow[];
  noEpic: NoEpicGroup[];
}

export interface SignalsFile {
  version: 1;
  project: string;
  signals: Array<{ key: string; kind: 'reopened'; at: string; brief: string }>;
}

export interface Claim {
  text: string;
  keys: string[];
}

export interface DroppedCounts {
  count: number;
  noCitation: number;
  unknownKey: number;
  badText: number;
  overCap: number;
}

export interface EpicUnderstanding {
  version: 1;
  kind: 'jira-epic';
  project: string;
  /** The epic key, or `no-epic:<slug>`. */
  epic: string;
  epicSummary?: string;
  component?: string;
  bundleId: string;
  importedAt: string;
  provenance: { bundleId: string; session: string; agent?: string };
  ticketsHash: string;
  hashVersion: 1;
  tickets: number;
  keys: string[];
  purpose: Claim;
  state: Claim;
  done: Claim[];
  open: Claim[];
  decisions: Claim[];
  dropped: DroppedCounts;
  /** Set when the understanding was combined from that many part answers (an epic of more than 40 tickets). */
  parts?: number;
}

/**
 * One part of a big epic (more than 40 tickets): the agent's reading of up to 40 of its tickets.
 * Kept beside the epic file as `<epic>.part-<n>.json` until the fold bundle combines the parts
 * into the epic understanding; never listed as an epic understanding itself.
 */
export interface EpicPartUnderstanding {
  version: 1;
  kind: 'jira-epic-part';
  project: string;
  epic: string;
  part: { n: number; of: number };
  /** The hash of this part's own tickets: a status change elsewhere in the epic does not re-ask this part. */
  chunkHash: string;
  bundleId: string;
  importedAt: string;
  provenance: { bundleId: string; session: string; agent?: string };
  ticketsHash: string;
  keys: string[];
  purpose: Claim;
  state: Claim;
  done: Claim[];
  open: Claim[];
  decisions: Claim[];
  dropped: DroppedCounts;
}

export interface ProjectUnderstanding {
  version: 1;
  kind: 'jira-project';
  project: string;
  bundleId: string;
  importedAt: string;
  provenance: { bundleId: string; session: string; agent?: string };
  epics: Array<{ id: string; importedAt: string; ticketsHash: string }>;
  summary: Claim;
  state: Claim;
  themes: Claim[];
  risks: Claim[];
  dropped: DroppedCounts;
  /** Set by `harness jira show <PROJECT>` the first time (kept across re-imports). */
  shownAt?: string;
  /** sha256 of the user's notes the bundle carried (a change is reported, never re-asked by itself). */
  notesHash?: string;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export function jiraRoot(): string {
  return path.join(harnessHome(), 'jira');
}

/** ~/.harness/jira/<PROJECT>; throws on anything that is not a project key. */
export function jiraDir(project: string): string {
  if (!JIRA_PROJECT_RE.test(project)) throw new Error(`"${project.slice(0, 30)}" is not a Jira project key`);
  return path.join(jiraRoot(), project);
}

export function understandingDir(project: string): string {
  return path.join(jiraDir(project), 'understanding');
}

export function notesPath(project: string): string {
  return path.join(understandingDir(project), 'notes.txt');
}

/** The on-disk name of an epic or group id: `no-epic:web` -> `no-epic-web` (no `:` in a file name, D-H7). */
export function fileIdOf(id: string): string {
  const f = id.replace(/:/g, '-');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(f) || f.includes('..')) throw new Error(`"${id.slice(0, 40)}" is not an epic or group id`);
  return f;
}

/** The project of an issue key (`SHOP-102` -> `SHOP`), or null. */
export function projectOf(key: string): string | null {
  if (!JIRA_KEY_RE.test(key)) return null;
  const p = key.replace(/-\d+$/, '');
  return JIRA_PROJECT_RE.test(p) ? p : null;
}

// ---------------------------------------------------------------------------
// Loaders
// ---------------------------------------------------------------------------

function load<T extends { version?: unknown }>(file: string): T | null {
  const j = readJsonOr<T | null>(file, null);
  return j && typeof j === 'object' && j.version === 1 ? j : null;
}

export function loadSamples(project: string): SamplesFile | null {
  const s = load<SamplesFile>(path.join(jiraDir(project), 'samples.json'));
  return s && s.issues && typeof s.issues === 'object' ? s : null;
}

export function saveSamples(s: SamplesFile): void {
  writeJson(path.join(jiraDir(s.project), 'samples.json'), s);
}

function hostOf(url: string | undefined): string | null {
  try {
    return new URL(url ?? '').host;
  } catch {
    return null;
  }
}

/**
 * fields.json with every id it holds checked (an id that is not a field id,
 * issue-type id or JQL clause is dropped: the file came from Jira data). Null
 * when absent, or (with `cfg`) when it was fetched from another host; the
 * reason goes to `notes`.
 */
export function loadFields(project: string, cfg?: JiraConfig, notes?: string[]): FieldsFile | null {
  const f = load<FieldsFile>(path.join(jiraDir(project), 'fields.json'));
  if (!f) return null;
  if (cfg?.baseUrl && hostOf(f.baseUrl) !== hostOf(cfg.baseUrl)) {
    notes?.push(`the field catalogue for ${project} is for ${hostOf(f.baseUrl) ?? 'another host'}, not the configured Jira; refresh it with: harness jira fetch --from <any ${project} ticket key> --full`);
    return null;
  }
  const id = (x: unknown): string | null => (typeof x === 'string' && FIELD_ID_RE.test(x) ? x : null);
  const n = (f.named ?? {}) as Partial<NamedFields>;
  const named: NamedFields = {
    epicLink: id(n.epicLink),
    parent: n.parent === true,
    epicJql: typeof n.epicJql === 'string' && /^(parent|cf\[\d{1,9}\])$/.test(n.epicJql) ? n.epicJql : null,
    ...(id(n.epicName) ? { epicName: id(n.epicName)! } : {}),
    sprint: id(n.sprint),
    storyPoints: id(n.storyPoints),
    team: id(n.team),
    acceptance: id(n.acceptance),
  };
  const catalogue = (Array.isArray(f.catalogue) ? f.catalogue : []).filter((c) => c && id(c.id)).slice(0, 2000);
  const byName: Record<string, string> = {};
  for (const [k, v] of Object.entries(f.byName ?? {})) if (id(v)) byName[k] = v;
  const issueTypes: IssueTypeMeta[] = [];
  for (const t of Array.isArray(f.issueTypes) ? f.issueTypes : []) {
    if (!t || typeof t.id !== 'string' || !/^\d{1,12}$/.test(t.id)) continue;
    const fields: Record<string, FieldMeta> = {};
    for (const [k, v] of Object.entries(t.fields ?? {})) if (id(k) && v && typeof v === 'object') fields[k] = { ...v, allowedValues: Array.isArray(v.allowedValues) ? v.allowedValues.slice(0, 200) : undefined };
    issueTypes.push({ ...t, fields });
  }
  return { ...f, named, catalogue, byName, issueTypes, deployment: f.deployment === 'cloud' || f.deployment === 'datacenter' ? f.deployment : 'unknown' };
}

export function saveFields(f: FieldsFile): void {
  writeJson(path.join(jiraDir(f.project), 'fields.json'), f);
}

export function loadPractice(project: string): PracticeFile | null {
  return load<PracticeFile>(path.join(jiraDir(project), 'practice.json'));
}

/** Where a ticket's acceptance criteria are written, and why. */
export interface AcceptanceTarget {
  /** The field that receives them; null: the description's "Acceptance Criteria" section. */
  field: string | null;
  /** For the preview: "from your config", "found by name in SHOP", or why the description is used. */
  why: string;
}

/**
 * The field that holds a ticket's acceptance criteria: `jira.acceptanceField`
 * when set; else the field `jira fetch` found by its name ("Acceptance
 * Criteria": `fields.json` `named.acceptance`) for the project; else none
 * (the description's section). The catalogue lists every field of the Jira
 * site, so the field found by name is left alone where the cache shows the
 * project does not use it: its tickets keep the criteria in the description
 * (`practice.json`), the field is not on the create screen of the type being
 * created, or (no type given, no ticket seen using it) on no create screen
 * of the project. `fields` and `practice` are read from the cache unless given.
 */
export function acceptanceTarget(cfg: JiraConfig | undefined, project: string | null | undefined, opts: { type?: string; fields?: FieldsFile | null; practice?: PracticeFile | null } = {}): AcceptanceTarget {
  if (cfg?.acceptanceField) return { field: cfg.acceptanceField, why: 'from your config' };
  if (!project || !JIRA_PROJECT_RE.test(project)) return { field: null, why: 'no acceptance field is set in your config' };
  const fields = opts.fields !== undefined ? opts.fields : loadFields(project, cfg);
  // A custom field only (as `jira.acceptanceField` is): the criteria are never written to a built-in field by its name.
  const id = fields?.named.acceptance && /^customfield_\d{3,9}$/.test(fields.named.acceptance) ? fields.named.acceptance : null;
  if (!fields || !id) return { field: null, why: `no acceptance field is set in your config or found by name in ${project}` };
  const where = (opts.practice !== undefined ? opts.practice : loadPractice(project))?.acceptance?.location;
  if (where === 'description') return { field: null, why: `${project}'s tickets keep them in the description; the field ${id} found by name is not used there` };
  const screens = fields.issueTypes.filter((t) => Object.keys(t.fields).length);
  const type = opts.type ? screens.find((t) => t.name.toLowerCase() === opts.type!.toLowerCase()) : undefined;
  if (type && !(id in type.fields)) return { field: null, why: `the field ${id} found by name is not on the ${type.name} create screen of ${project}` };
  if (!type && where !== 'field' && where !== 'mixed' && screens.length && !screens.some((t) => id in t.fields)) return { field: null, why: `the field ${id} found by name is on no create screen of ${project}` };
  return { field: id, why: `found by name in ${project}` };
}

export function loadMap(project: string): MapFile | null {
  const m = load<MapFile>(path.join(jiraDir(project), 'map.json'));
  return m && Array.isArray(m.epics) && Array.isArray(m.noEpic) ? m : null;
}

export function loadSignals(project: string): SignalsFile {
  return load<SignalsFile>(path.join(jiraDir(project), 'signals.json')) ?? { version: 1, project, signals: [] };
}

export function saveSignals(s: SignalsFile): void {
  writeJson(path.join(jiraDir(s.project), 'signals.json'), s);
}

export function epicFile(project: string, id: string): string {
  return path.join(understandingDir(project), 'epics', `${fileIdOf(id)}.json`);
}

export function epicPartFile(project: string, id: string, n: number): string {
  return path.join(understandingDir(project), 'epics', `${fileIdOf(id)}.part-${n}.json`);
}

/** The imported parts of an epic, by part number. */
export function loadEpicParts(project: string, id: string): EpicPartUnderstanding[] {
  const dir = path.join(understandingDir(project), 'epics');
  let prefix: string;
  try {
    prefix = `${fileIdOf(id)}.part-`;
  } catch {
    return [];
  }
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith(prefix) && /\.part-\d+\.json$/.test(n));
  } catch {
    return [];
  }
  const out: EpicPartUnderstanding[] = [];
  for (const n of names) {
    const u = load<EpicPartUnderstanding>(path.join(dir, n));
    if (u && u.kind === 'jira-epic-part' && u.epic === id && u.part && Number.isInteger(u.part.n)) out.push(u);
  }
  return out.sort((a, b) => a.part.n - b.part.n);
}

export function loadEpicUnderstanding(project: string, id: string): EpicUnderstanding | null {
  let file: string;
  try {
    file = epicFile(project, id);
  } catch {
    return null;
  }
  const u = load<EpicUnderstanding>(file);
  return u && u.kind === 'jira-epic' && u.epic === id ? u : null;
}

export function listEpicUnderstandings(project: string): EpicUnderstanding[] {
  const dir = path.join(understandingDir(project), 'epics');
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && !n.endsWith('.prev.json') && !/\.part-\d+\.json$/.test(n));
  } catch {
    return [];
  }
  const out: EpicUnderstanding[] = [];
  for (const n of names.sort()) {
    const u = load<EpicUnderstanding>(path.join(dir, n));
    if (u && u.kind === 'jira-epic' && typeof u.epic === 'string') out.push(u);
  }
  return out;
}

export function projectFile(project: string): string {
  return path.join(understandingDir(project), 'project.json');
}

export function loadProjectUnderstanding(project: string): ProjectUnderstanding | null {
  const u = load<ProjectUnderstanding>(projectFile(project));
  return u && u.kind === 'jira-project' ? u : null;
}

/** The user's notes: `notes.txt` without `#` comment lines, cleaned, at most 4000 characters ('' when none). */
export function readNotes(project: string): string {
  let t: string | null;
  try {
    t = readTextOr(notesPath(project), null);
  } catch {
    return '';
  }
  if (!t) return '';
  const body = t
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n')
    .trim();
  return clean(body).slice(0, 4000);
}

/** How old the cache is: from samples.fetchedAt; null when there is none. */
export function cacheAge(project: string, now: Date = new Date()): { fetchedAt: string; days: number; stale: boolean } | null {
  let s: SamplesFile | null;
  try {
    s = loadSamples(project);
  } catch {
    return null;
  }
  if (!s) return null;
  return ageOf(s.fetchedAt, now);
}

export function ageOf(at: string, now: Date = new Date()): { fetchedAt: string; days: number; stale: boolean } {
  const t = Date.parse(at);
  const days = Number.isFinite(t) ? Math.max(0, Math.floor((now.getTime() - t) / 86_400_000)) : 0;
  return { fetchedAt: at, days, stale: days > STALE_DAYS };
}

/** Whole days since an ISO time (0 when unreadable). */
export function daysSince(at: string | undefined, now: Date = new Date()): number {
  const t = Date.parse(at ?? '');
  return Number.isFinite(t) ? Math.max(0, Math.floor((now.getTime() - t) / 86_400_000)) : 0;
}

/** The projects with a cache folder. */
export function listProjects(): string[] {
  try {
    return fs
      .readdirSync(jiraRoot(), { withFileTypes: true })
      .filter((d) => d.isDirectory() && JIRA_PROJECT_RE.test(d.name) && fs.existsSync(path.join(jiraRoot(), d.name, 'samples.json')))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// The current ticket and the project
// ---------------------------------------------------------------------------

/** The brief of the current task of the repository containing `dir` (the `harness writeup` lookup, D8), or null. */
export function currentBrief(dir: string = process.cwd()): BriefFile | null {
  const root = nearestRepoRoot(dir);
  if (!root) return null;
  const id = getCurrentTask(repoIdFor(root));
  return id ? loadBrief(id) : null;
}

export type ProjectHow = 'key' | 'flag' | 'config' | 'current ticket' | 'newest brief' | 'only cache';

/**
 * Which project a cache command is about (H8): the key's prefix, `--project`,
 * `jira.project`, the current task's Jira key, the newest brief read from
 * Jira, the only cached project; otherwise a usage error that leads with
 * `--project <KEY>`.
 */
export function resolveProject(flag: string | undefined, cfg: JiraConfig | undefined, key?: string, cwd: string = process.cwd()): { ok: true; project: string; how: ProjectHow } | { ok: false; message: string } {
  if (flag !== undefined && !JIRA_PROJECT_RE.test(flag)) return { ok: false, message: `"${clean(flag).slice(0, 30)}" is not a project key (for example SHOP)` };
  if (key) {
    const p = projectOf(key);
    if (!p) return { ok: false, message: `"${clean(key).slice(0, 40)}" is not a Jira issue key (expected something like SHOP-102)` };
    if (flag && flag !== p) return { ok: false, message: `--project ${flag} does not match ${key}` };
    return { ok: true, project: p, how: 'key' };
  }
  if (flag) return { ok: true, project: flag, how: 'flag' };
  if (cfg?.project && JIRA_PROJECT_RE.test(cfg.project)) return { ok: true, project: cfg.project, how: 'config' };
  const cur = currentBrief(cwd)?.jiraKey;
  const fromCur = cur ? projectOf(cur) : null;
  if (fromCur) return { ok: true, project: fromCur, how: 'current ticket' };
  const newest = listBriefs().find((b) => b.jiraKey && projectOf(b.jiraKey))?.jiraKey;
  if (newest) return { ok: true, project: projectOf(newest)!, how: 'newest brief' };
  const cached = listProjects();
  if (cached.length === 1) return { ok: true, project: cached[0], how: 'only cache' };
  return { ok: false, message: `which project? pass --project <KEY>${cached.length ? ` (cached: ${cached.join(', ')})` : ''}, or your user can set the default with harness config set jira.project <KEY>` };
}

/** The line that says where the project came from, when it was not given. */
export function projectLine(project: string, how: ProjectHow): string | null {
  const why: Partial<Record<ProjectHow, string>> = { config: 'jira.project', 'current ticket': 'the current ticket', 'newest brief': 'the newest brief read from Jira', 'only cache': 'the only cached project' };
  return why[how] ? `project ${project} (from ${why[how]})` : null;
}
