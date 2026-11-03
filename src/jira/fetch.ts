/**
 * `harness jira fetch`: copy one Jira project into the local cache, read-only.
 *
 *   GET /rest/api/2/field, /rest/api/2/serverInfo, createmeta      -> fields.json (when absent, partial,
 *                                                                      from another host, --full, or stale)
 *   GET /rest/api/2/search (100 per page; /search/jql on Cloud)     -> samples.json (merged by key)
 *
 * Scopes: the project a key belongs to (`--from`), the user's own tickets
 * (`--scope mine`), one epic (`--scope epic <KEY>`), or the user's JQL inside
 * the project (`--jql`). A scope with a watermark is fetched incrementally
 * (`updated >= watermark - 60 min`, oldest first, so a run cut at `--max`
 * leaves a correct watermark and says how to continue); a first run takes the
 * newest tickets, and `--all` walks the whole scope oldest first in runs of
 * 2000 tickets (the printed command continues it; the cache is checkpointed
 * every few pages, so a run that dies continues where it stopped). Every string is cleaned (hidden Unicode removed, secrets
 * redacted) before it is stored; issues outside the project are skipped and
 * counted. The `jira.fetch` event carries the scope word and counts only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { JiraConfig } from '../types';
import { sha256 } from '../lib/hash';
import { instrument } from '../lib/log';
import { EPOCH_FROM } from './cache';
import {
  FIELD_ID_RE,
  JIRA_KEY_RE,
  jiraCreateMeta,
  jiraEpic,
  jiraFieldCatalogue,
  jiraGet,
  jiraName,
  jiraNames,
  jiraPerson,
  jiraServerInfo,
  jiraSetup,
  jiraSprint,
  jiraTeam,
  searchJira,
  type JiraSetup,
  type KnownFields,
} from '../intake/jira';
import { clean } from './compose';
import { writeMap } from './map';
import { listBriefs, type BriefFile } from '../intake/brief';
import {
  ageOf,
  daysSince,
  jiraDir,
  loadFields,
  loadSamples,
  loadSignals,
  saveSignals,
  projectLine,
  projectOf,
  resolveProject,
  saveFields,
  saveSamples,
  type CachedIssue,
  type CatalogueField,
  type FieldMeta,
  type FieldsFile,
  type IssueTypeMeta,
  type NamedFields,
  type SamplesFile,
  type SignalsFile,
  type StatusCategory,
} from './cache';

export const PAGE_SIZE = 100;
export const DEFAULT_MAX = 1000;
export const MAX_MAX = 5000;
/** `--all` without `--max`: one run takes this many tickets, then prints the command that continues (an agent's shell has a timeout). */
export const ALL_RUN_MAX = 2000;
/** `--all`: the cache and the scope's place are written every this many pages, so a killed run goes on from there. */
export const CHECKPOINT_PAGES = 10;
export { EPOCH_FROM } from './cache';
const DESCRIPTION_MAX = 20000;
const ACCEPTANCE_MAX = 8000;
const MAX_LIST = 50;
/** A continued run starts this many tickets (at most half of --max) before where the cut run stopped. */
const RESUME_OVERLAP = 20;

export type FetchScope = 'project' | 'mine' | 'epic' | 'jql';

export interface FetchOptions {
  scope: FetchScope;
  /** `--from <KEY>` / `--scope epic <KEY>`. */
  key?: string;
  jql?: string;
  project?: string;
  max?: number;
  /** true: from the stored watermark; a `yyyy-mm-dd`: from that day. */
  since?: string | true;
  full?: boolean;
  /** Every ticket of the scope, oldest first, in one run (resumable; `--max` caps a run). */
  all?: boolean;
  cfg?: JiraConfig;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export interface CommandOutcome {
  exitCode: number;
  message: string;
  json: Record<string, unknown>;
}

function refuse(message: string, exitCode = 2): CommandOutcome {
  return { exitCode, message: clean(message), json: { exitCode, message: clean(message) } };
}

// ---------------------------------------------------------------------------
// JQL
// ---------------------------------------------------------------------------

/** The user's JQL as the inside of `project = P AND (...)`: one line, balanced, no ORDER BY; else the reason. */
export function checkUserJql(jql: string): { ok: true; jql: string } | { ok: false; message: string } {
  const t = jql.trim();
  if (!t || t.length > 2000 || /[\r\n]/.test(t)) return { ok: false, message: '--jql takes one line of JQL, at most 2000 characters' };
  const body = t.replace(/\s+ORDER\s+BY\s+[\s\S]*$/i, '').trim();
  if (!body) return { ok: false, message: '--jql has nothing before ORDER BY' };
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth < 0) break;
  }
  if (quote || depth !== 0) return { ok: false, message: '--jql has unbalanced parentheses or quotes' };
  return { ok: true, jql: body };
}

/** The scope's JQL without the incremental clause and the order. */
export function scopeJql(scope: FetchScope, project: string, named: NamedFields | null, key?: string, userJql?: string): string {
  const p = `project = ${project}`;
  if (scope === 'mine') return `${p} AND (assignee = currentUser() OR reporter = currentUser())`;
  if (scope === 'epic') {
    const cf = named?.epicJql && named.epicJql !== 'parent' ? ` OR ${named.epicJql} = ${key}` : '';
    return `${p} AND (issue = ${key} OR parent = ${key}${cf})`;
  }
  if (scope === 'jql') return `${p} AND (${userJql})`;
  return p;
}

/** Where a scope's watermark is kept in samples.json (never in an event: it holds keys). */
export function scopeSignature(scope: FetchScope, project: string, key?: string, userJql?: string): string {
  if (scope === 'epic') return `epic:${key}`;
  if (scope === 'jql') return `jql:${project}:${sha256(userJql ?? '').slice(0, 12)}`;
  return `${scope}:${project}`;
}

/**
 * A JQL date `yyyy-MM-dd HH:mm` for an ISO time as Jira stamps `updated`
 * (`2026-10-28T09:14:00.000+0200`), `backoffMinutes` earlier, in that same
 * offset: JQL reads dates in the account's timezone, at minute precision.
 */
export function jqlDate(iso: string, backoffMinutes = 60): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(iso.trim());
  if (!m) return iso.slice(0, 10);
  const off = !m[7] || m[7] === 'Z' ? 0 : (m[7][0] === '-' ? -1 : 1) * (Number(m[7].slice(1, 3)) * 60 + Number(m[7].slice(-2)));
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)) - off * 60_000;
  const local = new Date(utc + off * 60_000 - backoffMinutes * 60_000);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${local.getUTCFullYear()}-${two(local.getUTCMonth() + 1)}-${two(local.getUTCDate())} ${two(local.getUTCHours())}:${two(local.getUTCMinutes())}`;
}

/** The later of two Jira timestamps (by instant), or the one that is set. */
function later(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  const ta = Date.parse(normIso(a));
  const tb = Date.parse(normIso(b));
  if (!Number.isFinite(ta)) return b;
  if (!Number.isFinite(tb)) return a;
  return tb > ta ? b : a;
}

/** `+0200` -> `+02:00`, so Date.parse reads every Jira timestamp. */
function normIso(s: string): string {
  return s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
}

// ---------------------------------------------------------------------------
// The field catalogue
// ---------------------------------------------------------------------------

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export function catalogueOf(raw: unknown[]): CatalogueField[] {
  const out: CatalogueField[] = [];
  for (const x of raw) {
    const f = (x ?? {}) as { id?: unknown; name?: unknown; custom?: unknown; schema?: { type?: unknown; items?: unknown }; clauseNames?: unknown };
    const id = str(f.id);
    if (!FIELD_ID_RE.test(id)) continue;
    const items = jiraName(f.schema?.items, 40);
    out.push({
      id,
      name: jiraName(f.name),
      custom: f.custom === true,
      type: jiraName(f.schema?.type, 40),
      ...(items ? { items } : {}),
      clauseNames: (Array.isArray(f.clauseNames) ? f.clauseNames : []).filter((c): c is string => typeof c === 'string' && /^[\w[\]. -]{1,60}$/.test(c)).slice(0, 5),
    });
    if (out.length >= 2000) break;
  }
  return out;
}

export function deploymentOf(serverType: string | null, baseUrl: string): FieldsFile['deployment'] {
  if (serverType === 'Cloud') return 'cloud';
  if (serverType === 'Server' || serverType === 'DataCenter') return 'datacenter';
  try {
    if (new URL(baseUrl).host.endsWith('.atlassian.net')) return 'cloud';
  } catch {
    /* unknown */
  }
  return 'unknown';
}

/** The fields the harness needs, found by name (D7): Epic Link, Sprint, Story Points, Team, the acceptance field. */
export function namedOf(catalogue: CatalogueField[], cfg: JiraConfig | undefined, deployment: FieldsFile['deployment']): NamedFields {
  const find = (...names: string[]) => catalogue.find((f) => names.includes(f.name.toLowerCase()))?.id ?? null;
  const epicLink = find('epic link');
  const parent = deployment === 'cloud' || !epicLink;
  const clause = epicLink ? catalogue.find((f) => f.id === epicLink)?.clauseNames.find((c) => /^cf\[\d{1,9}\]$/.test(c)) ?? (/^customfield_(\d{1,9})$/.exec(epicLink) ? `cf[${/^customfield_(\d{1,9})$/.exec(epicLink)![1]}]` : null) : null;
  const epicName = find('epic name');
  return {
    epicLink,
    parent,
    epicJql: parent ? 'parent' : clause,
    ...(epicName ? { epicName } : {}),
    sprint: find('sprint'),
    storyPoints: find('story points', 'story point estimate'),
    team: find('team'),
    acceptance: cfg?.acceptanceField && FIELD_ID_RE.test(cfg.acceptanceField) ? cfg.acceptanceField : find('acceptance criteria'),
  };
}

export function issueTypesOf(raw: Array<Record<string, unknown>>): IssueTypeMeta[] {
  const out: IssueTypeMeta[] = [];
  for (const t of raw.slice(0, 100)) {
    const id = String(t.id ?? '');
    if (!/^\d{1,12}$/.test(id)) continue;
    const fields: Record<string, FieldMeta> = {};
    for (const [fid, v] of Object.entries((t.fields ?? {}) as Record<string, unknown>)) {
      if (!FIELD_ID_RE.test(fid) || !v || typeof v !== 'object') continue;
      const m = v as { name?: unknown; required?: unknown; hasDefaultValue?: unknown; schema?: { type?: unknown; items?: unknown; custom?: unknown }; allowedValues?: unknown };
      const allowed = Array.isArray(m.allowedValues)
        ? m.allowedValues.slice(0, 200).map((a) => {
            const o = (a ?? {}) as { id?: unknown; name?: unknown; value?: unknown; key?: unknown };
            const e: { id?: string; name?: string; value?: string; key?: string } = {};
            for (const k of ['id', 'name', 'value', 'key'] as const) {
              const x = jiraName(o[k], 120);
              if (x) e[k] = x;
            }
            return e;
          })
        : undefined;
      const items = jiraName(m.schema?.items, 40);
      const custom = jiraName(m.schema?.custom, 120);
      fields[fid] = {
        name: jiraName(m.name),
        required: m.required === true,
        hasDefault: m.hasDefaultValue === true,
        type: jiraName(m.schema?.type, 40),
        ...(items ? { items } : {}),
        ...(custom ? { custom } : {}),
        ...(allowed ? { allowedValues: allowed } : {}),
      };
    }
    const level = typeof t.hierarchyLevel === 'number' ? t.hierarchyLevel : undefined;
    out.push({ id, name: jiraName(t.name), subtask: t.subtask === true, ...(level !== undefined ? { hierarchyLevel: level } : {}), fields });
  }
  return out;
}

function byNameOf(catalogue: CatalogueField[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of catalogue) {
    const k = f.name.toLowerCase();
    if (k && !(k in out)) out[k] = f.id;
  }
  return out;
}

/** The catalogue, server info and createmeta of a project, as fields.json. */
async function refreshFields(setup: JiraSetup, project: string, cfg: JiraConfig, now: Date): Promise<{ ok: true; fields: FieldsFile; notes: string[] } | { ok: false; message: string }> {
  const cat = await jiraFieldCatalogue(setup);
  if (!cat.ok) return { ok: false, message: cat.message };
  const catalogue = catalogueOf(cat.fields);
  const deployment = deploymentOf(await jiraServerInfo(setup), cfg.baseUrl ?? '');
  const notes: string[] = [];
  const meta = await jiraCreateMeta(setup, project);
  if (!meta.ok) notes.push(`the field rules (createmeta) were not read: ${meta.message}`);
  // An empty answer (no create permission, or a wrong key) checks no type either; the next fetch asks again (F09).
  else if (!meta.issueTypes.length) notes.push(`Jira listed no issue types of ${project} that you can create (check the project key and your create permission); drafts are not checked for type or required fields, and the next fetch asks again`);
  const fields: FieldsFile = {
    version: 1,
    baseUrl: cfg.baseUrl ?? '',
    project,
    fetchedAt: now.toISOString(),
    deployment,
    catalogue,
    byName: byNameOf(catalogue),
    named: namedOf(catalogue, cfg, deployment),
    issueTypes: meta.ok ? issueTypesOf(meta.issueTypes) : [],
    ...(meta.ok ? {} : { partial: true as const }),
  };
  return { ok: true, fields, notes };
}

/**
 * The field ids the issue read of `intake --jira` should ask for (H4): from
 * fields.json, else one `GET /rest/api/2/field` (saved as a partial
 * fields.json that `jira fetch` completes). A failure that the issue read
 * would meet the same way (network, redirect) is returned; anything else
 * (the issue read reports it) leaves the ids unknown.
 */
export async function knownFieldsFor(key: string, cfg: JiraConfig | undefined, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Promise<{ ok: true; known?: KnownFields } | { ok: false; exit: 1 | 2; message: string }> {
  const project = projectOf(key);
  if (!project || !cfg?.baseUrl) return { ok: true };
  const cur = loadFields(project, cfg);
  if (cur) return { ok: true, known: cur.named };
  const st = jiraSetup(cfg, env);
  if (!st.ok) return { ok: true };
  const cat = await jiraFieldCatalogue(st.setup);
  if (!cat.ok) return cat.transport ? { ok: false, exit: cat.exit, message: cat.message } : { ok: true };
  const catalogue = catalogueOf(cat.fields);
  const deployment = deploymentOf(null, cfg.baseUrl);
  const named = namedOf(catalogue, cfg, deployment);
  try {
    saveFields({ version: 1, baseUrl: cfg.baseUrl, project, fetchedAt: now.toISOString(), deployment, partial: true, catalogue, byName: byNameOf(catalogue), named, issueTypes: [] });
  } catch {
    /* the ids still serve this read */
  }
  return { ok: true, known: named };
}

// ---------------------------------------------------------------------------
// Issues
// ---------------------------------------------------------------------------

function capped(s: string, max: number): { text: string; cut: boolean } {
  return s.length > max ? { text: s.slice(0, max - 1) + '…', cut: true } : { text: s, cut: false };
}

/** The hash of what a digest bundle shows of a ticket (H5): never `updated`, which moves on every comment. */
export function contentHashOf(i: Pick<CachedIssue, 'summary' | 'description' | 'acceptance' | 'labels' | 'components' | 'fixVersions' | 'assignee' | 'storyPoints' | 'epic'>): string {
  return sha256(JSON.stringify([i.summary, i.description, i.acceptance ?? '', i.labels, i.components, i.fixVersions, i.assignee?.name ?? '', i.storyPoints ?? null, i.epic ?? '']));
}

/** One issue of a search page as the cache keeps it; null when its key is not an issue key. */
export function normaliseIssue(raw: unknown, named: NamedFields | null, acceptanceId: string | null, now: string): CachedIssue | null {
  const r = (raw ?? {}) as { key?: unknown; id?: unknown; fields?: unknown };
  if (typeof r.key !== 'string' || !JIRA_KEY_RE.test(r.key)) return null;
  const f = (r.fields && typeof r.fields === 'object' ? r.fields : {}) as Record<string, unknown>;
  const it = (f.issuetype ?? {}) as { name?: unknown; subtask?: unknown; hierarchyLevel?: unknown };
  const st = (f.status ?? {}) as { name?: unknown; statusCategory?: { key?: unknown } };
  const catKey = st.statusCategory?.key;
  const statusCategory: StatusCategory = catKey === 'done' || catKey === 'indeterminate' || catKey === 'new' ? catKey : 'new';
  const desc = capped(clean(str(f.description)).trim(), DESCRIPTION_MAX);
  const acc = acceptanceId ? capped(clean(str(f[acceptanceId])).trim(), ACCEPTANCE_MAX).text : '';
  const epic = jiraEpic(f, named?.epicLink)?.key;
  const parent = (f.parent as { key?: unknown } | undefined)?.key;
  const assignee = jiraPerson(f.assignee);
  const reporter = jiraPerson(f.reporter);
  const sprint = named?.sprint ? jiraSprint(f[named.sprint]) : undefined;
  const team = named?.team ? jiraTeam(f[named.team]) : undefined;
  const points = named?.storyPoints ? f[named.storyPoints] : undefined;
  const links: CachedIssue['links'] = [];
  for (const l of Array.isArray(f.issuelinks) ? f.issuelinks : []) {
    const o = (l ?? {}) as { type?: { name?: unknown; inward?: unknown; outward?: unknown }; inwardIssue?: { key?: unknown }; outwardIssue?: { key?: unknown } };
    const other = o.inwardIssue?.key ?? o.outwardIssue?.key;
    if (typeof other !== 'string' || !JIRA_KEY_RE.test(other)) continue;
    links.push({ type: jiraName(o.type?.name, 60), dir: o.inwardIssue ? 'in' : 'out', key: other });
    if (links.length >= MAX_LIST) break;
  }
  const level = typeof it.hierarchyLevel === 'number' ? it.hierarchyLevel : undefined;
  const resolution = jiraName((f.resolution as { name?: unknown } | undefined)?.name);
  const priority = jiraName((f.priority as { name?: unknown } | undefined)?.name);
  const resolved = str(f.resolutiondate);
  const issue: Omit<CachedIssue, 'contentHash'> = {
    key: r.key,
    id: jiraName(r.id, 30),
    type: jiraName(it.name),
    subtask: it.subtask === true,
    ...(level !== undefined ? { hierarchyLevel: level } : {}),
    status: jiraName(st.name),
    statusCategory,
    ...(resolution ? { resolution } : {}),
    summary: jiraName(f.summary, 255),
    description: desc.text,
    ...(desc.cut ? { descriptionTruncated: true as const } : {}),
    ...(acc ? { acceptance: acc } : {}),
    labels: jiraNames(f.labels, MAX_LIST),
    components: jiraNames(f.components, MAX_LIST),
    fixVersions: jiraNames(f.fixVersions, MAX_LIST),
    ...(priority ? { priority } : {}),
    ...(assignee ? { assignee } : {}),
    ...(reporter ? { reporter } : {}),
    created: jiraName(f.created, 40),
    updated: jiraName(f.updated, 40),
    ...(resolved ? { resolved: jiraName(resolved, 40) } : {}),
    ...(epic ? { epic } : {}),
    ...(typeof parent === 'string' && JIRA_KEY_RE.test(parent) ? { parent } : {}),
    ...(sprint ? { sprint } : {}),
    ...(typeof points === 'number' && Number.isFinite(points) ? { storyPoints: points } : {}),
    ...(team ? { team } : {}),
    links,
    fetchedAt: now,
  };
  return { ...issue, contentHash: contentHashOf(issue) };
}

/** The fields a search asks for: the standard ones and the named custom fields that exist. */
export function searchFields(named: NamedFields | null, acceptanceId: string | null): string[] {
  const base = ['summary', 'description', 'issuetype', 'status', 'resolution', 'labels', 'components', 'fixVersions', 'priority', 'assignee', 'reporter', 'created', 'updated', 'resolutiondate', 'parent', 'issuelinks'];
  for (const x of [named?.epicLink, named?.sprint, named?.storyPoints, named?.team, acceptanceId]) if (x && FIELD_ID_RE.test(x) && !base.includes(x)) base.push(x);
  return base;
}

/** Within this many days of being resolved (or of its brief, when unresolved), a reopened ticket is a signal. */
export const SIGNAL_DAYS = 30;

/**
 * The tickets the harness worked (a brief read from Jira) that went from done
 * back to not done since the last fetch, resolved within the last 30 days, and
 * not recorded before (once per key).
 */
export function detectSignals(project: string, prev: SamplesFile | null, next: Record<string, CachedIssue>, briefs: BriefFile[], known: SignalsFile, now: Date): Array<{ key: string; brief: BriefFile }> {
  const out: Array<{ key: string; brief: BriefFile }> = [];
  for (const b of briefs) {
    const key = b.jiraKey;
    if (!key || projectOf(key) !== project || out.some((o) => o.key === key)) continue;
    const p = prev?.issues[key];
    const n = next[key];
    if (!p || !n || p.statusCategory !== 'done' || n.statusCategory === 'done') continue;
    if (daysSince(p.resolved ?? b.createdAt, now) > SIGNAL_DAYS) continue;
    if (known.signals.some((s) => s.key === key && s.kind === 'reopened')) continue;
    out.push({ key, brief: b });
  }
  return out;
}

/** The command that continues or repeats a scope's fetch (`--since`; with `all`, `--all`). */
export function fetchCommand(scope: FetchScope, project: string, key?: string, userJql?: string, all = false): string {
  const tail = all ? '--all' : '--since';
  if (scope === 'project') return `harness jira fetch --from ${key} ${tail}`;
  if (scope === 'epic') return `harness jira fetch --scope epic ${key} ${tail}`;
  if (scope === 'mine') return `harness jira fetch --scope mine --project ${project} ${tail}`;
  return `harness jira fetch --jql ${JSON.stringify(userJql ?? '')} --project ${project} ${tail}`;
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

/** `harness jira fetch`: see the module header. */
export async function fetchProject(opts: FetchOptions): Promise<CommandOutcome> {
  const now = opts.now ?? new Date();
  // --all walks the whole scope in runs of ALL_RUN_MAX (or --max): a cut run prints the command that continues it
  const max = opts.max ?? (opts.all ? ALL_RUN_MAX : DEFAULT_MAX);
  if (opts.max !== undefined && (!Number.isInteger(max) || max < 1 || max > MAX_MAX)) return refuse(`--max must be a whole number between 1 and ${MAX_MAX}`);
  if (opts.all && typeof opts.since === 'string') return refuse('--all reads every ticket of the scope; it does not combine with --since <date> (use one or the other)');
  if ((opts.scope === 'project' || opts.scope === 'epic') && (!opts.key || !JIRA_KEY_RE.test(opts.key))) return refuse(`"${clean(opts.key ?? '').slice(0, 40)}" is not a Jira issue key (expected something like SHOP-102)`);
  if (typeof opts.since === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(opts.since)) return refuse('--since takes a date like 2026-10-01, or nothing (from the last fetch of this scope)');
  let userJql: string | undefined;
  if (opts.scope === 'jql') {
    const j = checkUserJql(opts.jql ?? '');
    if (!j.ok) return refuse(j.message);
    userJql = j.jql;
  }
  const cfg = opts.cfg;
  const pr = resolveProject(opts.project, cfg, opts.scope === 'project' || opts.scope === 'epic' ? opts.key : undefined);
  if (!pr.ok) return refuse(`jira fetch: ${pr.message}`);
  const project = pr.project;
  const st = jiraSetup(cfg, opts.env ?? process.env, 'harness-jira-read');
  if (!st.ok) return refuse(st.message, st.exit);
  const setup = st.setup;
  const lines: string[] = [];
  const pl = projectLine(project, pr.how);
  if (pl) lines.push(pl);

  // A cache from another Jira is replaced only with --full; the old folder is kept beside it.
  let prev = loadSamples(project);
  if (prev && prev.baseUrl !== cfg!.baseUrl) {
    if (!opts.full) return refuse(`the ${project} cache was fetched from ${hostOf(prev.baseUrl)}, not the configured Jira; pass --full to replace it (the old cache is kept beside it)`);
    const old = `${jiraDir(project)}.old-${now.toISOString().replace(/[:.]/g, '-')}`;
    fs.renameSync(jiraDir(project), old);
    lines.push(`Moved the ${project} cache from ${hostOf(prev.baseUrl)} to ${old} (your notes are there too).`);
    prev = null;
  }

  // Fields: refreshed when absent, partial, without issue types (F09), from another host, older than the stale limit, or --full (C5).
  let fields = loadFields(project, cfg);
  let fieldsRead = false;
  if (!fields || fields.partial || !fields.issueTypes.length || opts.full || ageOf(fields.fetchedAt, now).stale) {
    const rf = await refreshFields(setup, project, cfg!, now);
    if (!rf.ok) return refuse(rf.message, 1);
    fields = rf.fields;
    fieldsRead = true;
    saveFields(fields);
    lines.push(...rf.notes);
  }
  const acceptanceId = cfg?.acceptanceField && FIELD_ID_RE.test(cfg.acceptanceField) ? cfg.acceptanceField : fields.named.acceptance;

  // The search: incremental (oldest first) from the watermark, every ticket (--all, oldest first from
  // the epoch), or the newest tickets (a first run).
  const sig = scopeSignature(opts.scope, project, opts.key, userJql);
  const base = scopeJql(opts.scope, project, fields.named, opts.key, userJql);
  const rec = prev?.scopes[sig];
  const watermark = rec?.watermark ?? null;
  // A cut incremental or --all run left its place: the same `from`, past what it took (less an overlap, as
  // tickets updated since move to the end); a bulk change of more than --max tickets in one hour still moves on.
  // A plain run does not continue a cut --all walk (and the other way round): the two start from different dates.
  const resumable = !opts.full && typeof opts.since !== 'string' ? rec?.resume : undefined;
  const resume = resumable && (resumable.from === EPOCH_FROM) === !!opts.all ? resumable : undefined;
  const from = typeof opts.since === 'string' ? `${opts.since} 00:00` : resume ? resume.from : opts.all ? EPOCH_FROM : !opts.full && watermark ? jqlDate(watermark) : null;
  const skip = resume ? Math.max(0, resume.startAt - Math.min(RESUME_OVERLAP, Number.isFinite(max) ? Math.floor(max / 2) : RESUME_OVERLAP)) : 0;
  // --all pages by creation time: an update during the walk moves a ticket in the `updated` order and
  // shifts the window (one ticket skipped, one read twice); `created` never changes, so the walk is stable
  // and a ticket created meanwhile lands at the end. Incremental runs keep the `updated` order they filter by.
  const jql = `${base}${from ? ` AND updated >= "${from}"` : ''} ORDER BY ${opts.all ? 'created ASC, key ASC' : `updated ${from ? 'ASC' : 'DESC'}`}`;
  const fl = searchFields(fields.named, acceptanceId);
  const nowIso = now.toISOString();
  const issues: Record<string, CachedIssue> = { ...(prev?.issues ?? {}) };
  let added = 0;
  let changed = 0;
  let skipped = 0;
  let taken = 0;
  let maxUpdated: string | null = null;
  const take = (raw: unknown): void => {
    const i = normaliseIssue(raw, fields!.named, acceptanceId, nowIso);
    if (!i || projectOf(i.key) !== project) {
      skipped++;
      return;
    }
    maxUpdated = later(maxUpdated, i.updated);
    const old = issues[i.key];
    if (!old) added++;
    else if (old.contentHash !== i.contentHash || old.status !== i.status || old.updated !== i.updated) changed++;
    issues[i.key] = i;
  };
  let pages = 0;
  let startAt = skip;
  let discard = 0;
  let token: string | undefined;
  let endpoint: 'search' | 'jql' = 'search';
  let total: number | null = null;
  let complete = false;
  /** The scope record and samples file as they stand now; `cut` keeps the old watermark and records where to go on. */
  const scopeRecord = (cut: boolean) => {
    const seenMax = later(resume?.maxUpdated, maxUpdated);
    const scopes = { ...(prev?.scopes ?? {}) };
    scopes[sig] = {
      scope: opts.scope,
      jql: base,
      ...(opts.key ? { seed: opts.key } : {}),
      watermark: cut ? watermark : later(watermark, seenMax),
      fetchedAt: nowIso,
      issues: taken,
      total,
      ...(cut ? { resume: { from: from!, startAt: skip + taken, maxUpdated: seenMax } } : {}),
    };
    // A plain or --since run between a cut walk and its continuation keeps the walk's place (the brief's
    // own run: line triggers exactly that); a complete walk, or a new walk, replaces it.
    if (!cut && !opts.all && rec?.resume?.from === EPOCH_FROM) scopes[sig].resume = rec.resume;
    return scopes;
  };
  while (taken < max) {
    const r = await searchJira(setup, { jql, fields: fl, maxResults: Math.min(PAGE_SIZE, Number.isFinite(max) ? max - taken : PAGE_SIZE), startAt, nextPageToken: token, endpoint }, `the ${opts.scope} search`);
    if (!r.ok) {
      if (r.status === 400) return refuse(opts.scope === 'jql' ? 'Jira answered 400 for the search (Jira did not accept the JQL; check --jql)' : `Jira answered 400 for the ${opts.scope} search (Jira did not accept the JQL the harness built: ${base})`, 1);
      return refuse(r.message, 1);
    }
    pages++;
    if (endpoint === 'search' && r.page.endpoint === 'jql') discard = skip; // /search/jql pages by token from the start
    endpoint = r.page.endpoint;
    if (r.page.total !== null) total = r.page.total;
    const page = r.page.issues.slice(Math.min(discard, r.page.issues.length));
    discard = Math.max(0, discard - r.page.issues.length);
    for (const raw of page) take(raw);
    taken += page.length;
    startAt += r.page.issues.length;
    token = r.page.nextPageToken;
    if (r.page.isLast) {
      complete = true;
      break;
    }
    // --all: checkpoint the cache and the scope's place, so a run that dies continues from here
    if (opts.all && from && pages % CHECKPOINT_PAGES === 0) saveSamples({ version: 1, baseUrl: cfg!.baseUrl ?? '', project, fetchedAt: nowIso, scopes: scopeRecord(true), issues });
  }

  // The seed ticket itself, when the page window missed it (one read, same host).
  if (opts.scope === 'project' && opts.key && !issues[opts.key]) {
    const r = await jiraGet(setup, `/rest/api/2/issue/${encodeURIComponent(opts.key)}?fields=${fl.map(encodeURIComponent).join(',')}`, opts.key);
    if (r.ok) take(r.data);
    else lines.push(`${opts.key} itself was not read: ${r.message}`);
  }

  // A walk that reached the last page but read fewer tickets than Jira counts lost some to a deletion or a
  // move during the walk: it is not complete, and the next --all starts again (no place is kept).
  let short = 0;
  if (opts.all && complete && total !== null && skip + taken < total) {
    short = total - (skip + taken);
    complete = false;
  }
  // A cut incremental or --all run keeps the old watermark and records where to go on; a complete run moves the watermark.
  const cut = !complete && !!from && !short;
  const scopes = scopeRecord(cut);
  if (short) delete scopes[sig].resume;
  const samples: SamplesFile = { version: 1, baseUrl: cfg!.baseUrl ?? '', project, fetchedAt: nowIso, scopes, issues };
  // The reopened signal (D10): a ticket the harness worked went from done back to not done within 30 days.
  const known = loadSignals(project);
  const fired = detectSignals(project, prev, issues, listBriefs(), known, now);
  for (const s of fired) {
    instrument({ event: 'correction', class: 'reopened', ...(s.brief.repos[0] ? { repo: s.brief.repos[0] } : {}), ids: { source: 'jira', ticket: sha256(s.brief.id), reason: 'reopened' } });
    known.signals.push({ key: s.key, kind: 'reopened', at: nowIso, brief: s.brief.id });
  }
  if (fired.length) saveSignals(known);
  saveSamples(samples);
  // The map follows the cache, so the brief's Epic block (read from map.json) is never older than the tickets.
  writeMap(project);

  const all = Object.values(issues);
  const epics = all.filter((i) => /^epic$/i.test(i.type) || i.hierarchyLevel === 1).length;
  const counts = { pages, issues: taken, added, changed, skipped, epics, fields: fields.catalogue.length, issueTypes: fields.issueTypes.length, signals: fired.length, ...(opts.all ? { all: complete ? 1 : 0 } : {}) };
  instrument({ event: 'jira.fetch', ids: { scope: opts.scope }, counts });

  const more = !complete;
  // A cut incremental or --all run continues from where it stopped; a cut first run (newest first) left the older
  // tickets out, and --all (or --full --max) reads them (a later run without it copies only what changed since).
  const older = !from && total !== null ? total - taken : null;
  const everyCmd = fetchCommand(opts.scope, project, opts.key, userJql, true);
  const cont = opts.all ? everyCmd : from ? fetchCommand(opts.scope, project, opts.key, userJql) : everyCmd;
  const got = { length: taken };
  lines.push(
    `Fetched ${project}${opts.all ? ' (every ticket of the scope, oldest first)' : ''}: ${got.length} ticket${got.length === 1 ? '' : 's'} (${pages} page${pages === 1 ? '' : 's'}), ${added} new, ${changed} changed${skipped ? `, ${skipped} skipped (not ${project} issues)` : ''}; the cache holds ${all.length} tickets in ${epics} epic${epics === 1 ? '' : 's'}${fieldsRead ? `; field catalogue ${fields.catalogue.length} fields, createmeta ${fields.issueTypes.length} issue types` : ''}.`,
  );
  if (more) {
    if (opts.all && !short) lines.push(`Fetched ${skip + got.length}${total !== null ? ` of ${total}` : ''} (stopped at --max ${max}); continue: ${cont}`);
    else if (from) lines.push(`Fetched ${skip + got.length}${total !== null ? ` of ${total}` : ''} changed; continue: ${cont}`);
    else lines.push(`Fetched ${got.length}${total !== null ? ` of ${total}` : ''} tickets (newest first); the ${older !== null ? `${older} ` : ''}older tickets are not in the cache; to read every ticket of the project: ${cont}`);
  } else if (opts.all) lines.push(`Complete: every ticket of the scope is in the cache${total !== null ? ` (${total} in Jira)` : ''}; later runs with --since copy only what changed.`);
  if (short) lines.push(`Not complete: ${short} ticket${short === 1 ? '' : 's'} Jira counts ${short === 1 ? 'was' : 'were'} not read (deleted or moved while the walk ran); run it again: ${everyCmd}`);
  if (fired.length) lines.push(`Signals: ${fired.length} ticket${fired.length === 1 ? '' : 's'} the harness worked ${fired.length === 1 ? 'was' : 'were'} reopened (recorded for the learning loop): ${fired.map((s) => s.key).join(', ')}`);
  const wm = scopes[sig].watermark;
  lines.push(`Cache: ${path.join(jiraDir(project), 'samples.json')}${wm ? ` (watermark ${wm.slice(0, 16).replace('T', ' ')}; the next run copies only what changed)` : ''}`);
  // The brief of the ticket fetched from prints its Epic block again, now with the epic and the next step.
  const brief = opts.scope === 'project' && opts.key ? listBriefs().find((b) => b.jiraKey === opts.key) : undefined;
  lines.push(brief ? `Next: harness jira practice, harness jira map, then harness intake show ${brief.id} (its Epic block names the next step)` : 'Next: harness jira practice, then harness jira map');
  return { exitCode: 0, message: lines.join('\n'), json: { exitCode: 0, project, scope: opts.scope, counts, watermark: wm, more, complete, ...(short ? { short } : {}), ...(more && cont ? { continue: cont } : {}), cache: path.join(jiraDir(project), 'samples.json') } };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'another host';
  }
}
