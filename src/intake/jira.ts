/**
 * Read one Jira issue (read-only) and compose it as the text a pasted ticket would be.
 *
 * `GET <baseUrl>/rest/api/2/issue/<KEY>?fields=summary,description[,<acceptanceField>],issuetype,status,...`
 * API v2 answers with wiki-markup text, which `parse.ts` already reads. The same GET brings the
 * issue's type, status, epic, team, sprint, points, components, fix versions, labels and people,
 * which the brief keeps as `jira` (D7); the composed text, and so the brief id, does not change.
 *
 * Also the read-only calls of the Jira cache (src/jira/fetch.ts): `jiraGet` (one GET, the
 * ladder every read shares), `searchJira` (one page of a JQL search), the field catalogue,
 * createmeta and the server info.
 *
 * Auth: when the email variable is set, HTTP Basic `email:token` (Jira Cloud); else
 * `Authorization: Bearer <token>` (Data Center personal access tokens). The token comes from
 * `harness jira token set` (kept under the harness home, never in the agents' environment) or,
 * as before, from the environment; it is never printed or logged, and every error message goes
 * through `redactText`. A redirect is never followed; the token is only ever sent to the
 * configured host.
 */
import { CERT_HELP, isCertChainError } from '../lib/tlsca';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { httpGetOnce } from '../commands/reviews';
import { harnessHome } from '../lib/paths';
import type { JiraConfig } from '../types';
import { redactText } from '../lib/redact';
import { stripHiddenUnicode } from '../lib/unicode';
import type { BriefJira } from './brief';

export const DEFAULT_EMAIL_ENV = 'HARNESS_JIRA_EMAIL';
export const DEFAULT_TOKEN_ENV = 'HARNESS_JIRA_TOKEN';
/**
 * The Jira token kept by `harness jira token set`: `~/secrets/jira.json`
 * under the harness home. The guard treats the folder as secret (agents can
 * neither read nor write it), and the token never enters the environment the
 * agents' commands inherit.
 */
export function jiraCredentialsPath(): string {
  return path.join(harnessHome(), 'secrets', 'jira.json');
}

export function loadJiraCredentials(): { token: string; email?: string } | null {
  try {
    const j = JSON.parse(fs.readFileSync(jiraCredentialsPath(), 'utf8')) as { token?: unknown; email?: unknown };
    if (typeof j.token !== 'string' || !j.token.trim()) return null;
    return { token: j.token.trim(), ...(typeof j.email === 'string' && j.email.trim() ? { email: j.email.trim() } : {}) };
  } catch {
    return null;
  }
}

export function saveJiraCredentials(c: { token: string; email?: string }): string {
  const p = jiraCredentialsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  fs.writeFileSync(p, JSON.stringify({ token: c.token, ...(c.email ? { email: c.email } : {}) }) + '\n', { mode: 0o600 });
  return p;
}

export function clearJiraCredentials(): boolean {
  try {
    fs.rmSync(jiraCredentialsPath());
    return true;
  } catch {
    return false;
  }
}

export const JIRA_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;
/** A project key (`jira.project`, `--project`, and the key prefix the cache folders are named by). */
export const JIRA_PROJECT_RE = /^[A-Z][A-Z0-9_]{1,19}$/;
const TIMEOUT_MS = 20000;

export type JiraResult = { ok: true; text: string; key: string } | { ok: false; exit: 1 | 2; message: string };
/** The read of `intake --jira`: the composed ticket text and the issue's facts for the brief. */
export type JiraTicketResult = { ok: true; text: string; key: string; meta: BriefJira } | { ok: false; exit: 1 | 2; message: string };

export function fail(exit: 1 | 2, message: string): { ok: false; exit: 1 | 2; message: string } {
  return { ok: false, exit, message: redactText(message) };
}

export function composeTicket(summary: string, description: string, acceptance: string | null): string {
  const out = [`h1. ${summary.trim()}`, '', 'h2. Description', description.trim()];
  if (acceptance && acceptance.trim()) out.push('', 'h2. Acceptance Criteria', acceptance.trim());
  return out.join('\n') + '\n';
}

function fieldText(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export interface JiraSetup {
  base: URL;
  prefix: string;
  headers: Record<string, string>;
  /** The token came from the environment (every agent command inherits it), not from `harness jira token set`. */
  tokenFromEnv?: boolean;
}

let warnedEnvToken = false;

/** The configured host, the auth header and the common headers, or the refusal. The token comes from `harness jira token set` (or, as before, the environment). */
export function jiraSetup(cfg: JiraConfig | undefined, env: NodeJS.ProcessEnv = process.env, agent = 'harness-intake'): { ok: true; setup: JiraSetup } | { ok: false; exit: 1 | 2; message: string } {
  if (!cfg?.baseUrl) return fail(2, 'Jira is not set up. Run: harness config set jira.baseUrl https://yourcompany.atlassian.net');
  let base: URL;
  try {
    base = new URL(cfg.baseUrl);
  } catch {
    return fail(2, 'jira.baseUrl is not a valid address. Run: harness config set jira.baseUrl https://yourcompany.atlassian.net');
  }
  if (base.protocol !== 'https:') return fail(2, 'jira.baseUrl must be https.');
  const tokenEnv = cfg.tokenEnv || DEFAULT_TOKEN_ENV;
  const emailEnv = cfg.emailEnv || DEFAULT_EMAIL_ENV;
  const stored = loadJiraCredentials();
  const token = (env[tokenEnv] || '').trim() || stored?.token || '';
  if (!token) return fail(2, `No Jira token. Run \`harness jira token set\` in your own terminal (it asks for the token without showing it and keeps it where only the harness reads it; the environment variable ${tokenEnv} still works, but every agent command inherits it).`);
  const email = (env[emailEnv] || '').trim() || (env[tokenEnv] ? '' : stored?.email ?? '');
  const auth = email ? `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` : `Bearer ${token}`;
  const fromEnv = !!(env[tokenEnv] || '').trim();
  if (fromEnv && !warnedEnvToken) {
    warnedEnvToken = true;
    process.stderr.write(`warning: the Jira token comes from the environment variable ${tokenEnv}, which every agent command inherits; keep it with \`harness jira token set\` in your own terminal and remove the variable.\n`);
  }
  return { ok: true, setup: { base, prefix: base.pathname.replace(/\/+$/, ''), headers: { Accept: 'application/json', Authorization: auth, 'User-Agent': agent }, ...(fromEnv ? { tokenFromEnv: true } : {}) } };
}

/** A redirect is never followed: say so, and whether it stayed on the configured host. */
export function redirectMessage(res: { status: number; headers: Record<string, string> }, url: string, base: URL, what: string): string {
  let sameHost = false;
  try {
    sameHost = !!res.headers.location && new URL(res.headers.location, url).host === base.host;
  } catch {
    sameHost = false;
  }
  return sameHost ? `Jira answered ${res.status} (a redirect) for ${what}; check jira.baseUrl.` : `Jira answered ${res.status} for ${what} with a redirect to another host; refused. Check jira.baseUrl.`;
}

export function statusHint(status: number): string {
  return status === 401 || status === 403 ? ' (check the token and email: `harness jira token status`; Jira Data Center takes a personal access token and no email, Jira Cloud an API token and your Atlassian email)' : status === 404 ? ' (no such issue, or no access to it)' : '';
}

export interface JiraFields {
  summary: string;
  description: string;
  /** The acceptance field's text when there is such a field (`jira.acceptanceField`, or the one the caller names), else ''. */
  acceptance: string;
}

/**
 * The issue's summary, description and acceptance field as Jira holds them (read-only).
 * `acceptanceField`: the field to read the criteria from when the config names none
 * (the one the Jira cache found by name; see `acceptanceTarget` in src/jira/cache.ts).
 */
export async function readJiraFields(key: string, cfg: JiraConfig | undefined, env: NodeJS.ProcessEnv = process.env, acceptanceField?: string | null): Promise<{ ok: true; fields: JiraFields } | { ok: false; exit: 1 | 2; message: string }> {
  const ac = acceptanceIdOf(cfg, acceptanceField);
  const r = await fetchRaw(key, cfg, env, ac ? [ac] : []);
  if (!r.ok) return r;
  return { ok: true, fields: { summary: fieldText(r.f.summary), description: fieldText(r.f.description), acceptance: ac ? fieldText(r.f[ac]) : '' } };
}

/** Field ids the cache resolved by name (`fields.json` `named`); the issue read asks for them when known. */
export interface KnownFields {
  epicLink?: string | null;
  team?: string | null;
  sprint?: string | null;
  storyPoints?: string | null;
  /** The field named "Acceptance Criteria": read for the criteria when `jira.acceptanceField` is not set. */
  acceptance?: string | null;
}

/** The acceptance field of a read: `jira.acceptanceField` when set, else the id found by name (when it is a field id). */
function acceptanceIdOf(cfg: JiraConfig | undefined, byName: string | null | undefined): string | null {
  if (cfg?.acceptanceField) return cfg.acceptanceField;
  return typeof byName === 'string' && FIELD_ID_RE.test(byName) ? byName : null;
}

/** The standard fields the issue read asks for beside the text (D7). */
export const ISSUE_META_FIELDS = ['issuetype', 'status', 'project', 'labels', 'components', 'fixVersions', 'priority', 'assignee', 'reporter', 'parent'];

/** A field id as the catalogue gives them (built-ins are camel-case words, custom fields `customfield_<n>`). */
export const FIELD_ID_RE = /^(customfield_\d{3,9}|[a-z][A-Za-z0-9]{1,40})$/;

export async function fetchJiraTicket(key: string, cfg: JiraConfig | undefined, env: NodeJS.ProcessEnv = process.env, known?: KnownFields): Promise<JiraTicketResult> {
  const extra = [...ISSUE_META_FIELDS, ...[known?.epicLink, known?.team, known?.sprint, known?.storyPoints].filter((x): x is string => typeof x === 'string' && FIELD_ID_RE.test(x))];
  // The criteria: the configured field, else the one the cache found by name, else they stay in the description.
  const ac = acceptanceIdOf(cfg, known?.acceptance);
  const r = await fetchRaw(key, cfg, env, ac ? [...extra, ac] : extra);
  if (!r.ok) return r;
  const f = r.f;
  const summary = fieldText(f.summary);
  if (!summary.trim()) return fail(1, `Jira issue ${key} has no summary.`);
  const acceptance = ac ? fieldText(f[ac]) : '';
  return { ok: true, key, text: composeTicket(summary, fieldText(f.description), acceptance), meta: briefJiraOf(key, f, known) };
}

async function fetchRaw(key: string, cfg: JiraConfig | undefined, env: NodeJS.ProcessEnv, extra: string[] = []): Promise<{ ok: true; f: Record<string, unknown> } | { ok: false; exit: 1 | 2; message: string }> {
  if (!JIRA_KEY_RE.test(key)) return fail(2, `"${key}" is not a Jira issue key (expected something like SHOP-102).`);
  const st = jiraSetup(cfg, env);
  if (!st.ok) return st;
  const fields = ['summary', 'description'];
  if (cfg?.acceptanceField) fields.push(cfg.acceptanceField);
  for (const x of extra) if (!fields.includes(x)) fields.push(x);
  const r = await jiraGet(st.setup, `/rest/api/2/issue/${encodeURIComponent(key)}?fields=${fields.map(encodeURIComponent).join(',')}`, key);
  if (!r.ok) return r;
  const f = (r.data as { fields?: unknown } | null)?.fields;
  if (!f || typeof f !== 'object') return fail(1, `Jira answered ${key} without fields.`);
  return { ok: true, f: f as Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// One GET (read-only), shared by every read
// ---------------------------------------------------------------------------

/** `transport`: the request never got an answer from the configured host (network error, a redirect, another host). */
export type JiraGetResult = { ok: true; status: number; data: unknown } | { ok: false; exit: 1 | 2; message: string; status?: number; transport?: true };

/**
 * One GET of `apiPath` on the configured host: https only, the host pinned, a
 * redirect reported and never followed, a non-200 reported by its status (the
 * body is never shown), the answer parsed as JSON. Every message is redacted.
 */
export async function jiraGet(setup: JiraSetup, apiPath: string, what: string, timeoutMs = TIMEOUT_MS): Promise<JiraGetResult> {
  const url = `${setup.base.origin}${setup.prefix}${apiPath}`;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return fail(1, `bad Jira address for ${what}`);
  }
  if (u.protocol !== 'https:' || u.host !== setup.base.host) return { ...fail(1, `refusing to call ${u.host} for ${what}: only the configured Jira host is allowed`), transport: true };
  let res;
  try {
    res = await httpGetOnce(url, setup.headers, timeoutMs);
  } catch (e) {
    return { ...fail(1, `Could not reach Jira for ${what}: ${(e as Error).message}${isCertChainError(e) ? `\n${CERT_HELP}` : ''}`), transport: true };
  }
  if (res.status >= 300 && res.status < 400) return { ...fail(1, redirectMessage(res, url, setup.base, what)), status: res.status, transport: true };
  if (res.status !== 200) return { ...fail(1, `Jira answered ${res.status} for ${what}${statusHint(res.status)}.`), status: res.status };
  try {
    return { ok: true, status: res.status, data: JSON.parse(res.body) };
  } catch {
    return fail(1, `Jira answered ${what} with something that is not JSON; check jira.baseUrl.`);
  }
}

export interface SearchPage {
  issues: unknown[];
  /** Jira's total when the endpoint gives one (Data Center); null on Cloud's /search/jql. */
  total: number | null;
  nextPageToken?: string;
  isLast: boolean;
  /** The endpoint that answered: Cloud retired `/search` (410) for `/search/jql`. */
  endpoint: 'search' | 'jql';
}

/**
 * One page of a JQL search: `GET /rest/api/2/search?jql=&startAt=&maxResults=&fields=`; when
 * Jira answers 410 (Jira Cloud retired it), `GET /rest/api/2/search/jql?jql=&maxResults=&fields=[&nextPageToken=]`.
 */
export async function searchJira(setup: JiraSetup, q: { jql: string; fields: string[]; maxResults: number; startAt?: number; nextPageToken?: string; endpoint?: 'search' | 'jql' }, what = 'the search'): Promise<{ ok: true; page: SearchPage } | { ok: false; exit: 1 | 2; message: string; status?: number }> {
  const fields = q.fields.map(encodeURIComponent).join(',');
  const jql = encodeURIComponent(q.jql);
  if ((q.endpoint ?? 'search') === 'search') {
    const r = await jiraGet(setup, `/rest/api/2/search?jql=${jql}&startAt=${q.startAt ?? 0}&maxResults=${q.maxResults}&fields=${fields}`, what);
    if (r.ok) {
      const d = (r.data ?? {}) as { issues?: unknown; total?: unknown; startAt?: unknown };
      const issues = Array.isArray(d.issues) ? d.issues : [];
      const total = typeof d.total === 'number' ? d.total : null;
      return { ok: true, page: { issues, total, isLast: !issues.length || (total !== null && (q.startAt ?? 0) + issues.length >= total), endpoint: 'search' } };
    }
    if (r.status !== 410) return r;
  }
  const r = await jiraGet(setup, `/rest/api/2/search/jql?jql=${jql}&maxResults=${q.maxResults}&fields=${fields}${q.nextPageToken ? `&nextPageToken=${encodeURIComponent(q.nextPageToken)}` : ''}`, what);
  if (!r.ok) return r;
  const d = (r.data ?? {}) as { issues?: unknown; nextPageToken?: unknown; isLast?: unknown };
  const issues = Array.isArray(d.issues) ? d.issues : [];
  const next = typeof d.nextPageToken === 'string' && d.nextPageToken ? d.nextPageToken : undefined;
  return { ok: true, page: { issues, total: null, ...(next ? { nextPageToken: next } : {}), isLast: d.isLast === true || !next || !issues.length, endpoint: 'jql' } };
}

/** `GET /rest/api/2/field`: every field with its id, name, schema and JQL clause names. */
export async function jiraFieldCatalogue(setup: JiraSetup): Promise<{ ok: true; fields: unknown[] } | { ok: false; exit: 1 | 2; message: string; status?: number; transport?: true }> {
  const r = await jiraGet(setup, '/rest/api/2/field', 'the field catalogue');
  if (!r.ok) return r;
  if (!Array.isArray(r.data)) return fail(1, 'Jira answered the field catalogue with something that is not a list; check jira.baseUrl.');
  return { ok: true, fields: r.data };
}

/** `GET /rest/api/2/serverInfo`: the deployment type (Cloud, Server, DataCenter); null when Jira does not say. */
export async function jiraServerInfo(setup: JiraSetup): Promise<string | null> {
  const r = await jiraGet(setup, '/rest/api/2/serverInfo', 'the server info');
  const t = r.ok ? (r.data as { deploymentType?: unknown } | null)?.deploymentType : undefined;
  return typeof t === 'string' ? t : null;
}

/**
 * The create screen of every issue type of a project: required fields and
 * allowed values. `GET /rest/api/2/issue/createmeta?projectKeys=<P>&expand=projects.issuetypes.fields`;
 * where that is gone (404/410, Jira Cloud) the per-type form
 * `/rest/api/2/issue/createmeta/<P>/issuetypes` then `/issuetypes/<id>`.
 * Returns raw issue types `{ id, name, subtask, hierarchyLevel?, fields }`.
 */
export async function jiraCreateMeta(setup: JiraSetup, project: string): Promise<{ ok: true; issueTypes: Array<Record<string, unknown>> } | { ok: false; exit: 1 | 2; message: string; status?: number }> {
  const p = encodeURIComponent(project);
  const classic = await jiraGet(setup, `/rest/api/2/issue/createmeta?projectKeys=${p}&expand=projects.issuetypes.fields`, 'createmeta');
  if (classic.ok) {
    const projects = (classic.data as { projects?: unknown } | null)?.projects;
    const first = Array.isArray(projects) ? (projects[0] as { issuetypes?: unknown } | undefined) : undefined;
    return { ok: true, issueTypes: Array.isArray(first?.issuetypes) ? (first!.issuetypes as Array<Record<string, unknown>>) : [] };
  }
  if (classic.status !== 404 && classic.status !== 410) return classic;
  const list = await jiraGet(setup, `/rest/api/2/issue/createmeta/${p}/issuetypes?maxResults=100`, 'createmeta');
  if (!list.ok) return list;
  const d = list.data as { values?: unknown; issueTypes?: unknown } | null;
  const types = (Array.isArray(d?.values) ? d!.values : Array.isArray(d?.issueTypes) ? d!.issueTypes : []) as Array<Record<string, unknown>>;
  const out: Array<Record<string, unknown>> = [];
  for (const t of types.slice(0, 50)) {
    const id = String(t.id ?? '');
    if (!/^\d{1,12}$/.test(id)) continue;
    const fr = await jiraGet(setup, `/rest/api/2/issue/createmeta/${p}/issuetypes/${id}?maxResults=200`, 'createmeta');
    if (!fr.ok) return fr;
    const fd = fr.data as { values?: unknown; fields?: unknown } | null;
    const vals = (Array.isArray(fd?.values) ? fd!.values : Array.isArray(fd?.fields) ? fd!.fields : []) as Array<Record<string, unknown>>;
    const fields: Record<string, unknown> = {};
    for (const v of vals) if (typeof v.fieldId === 'string') fields[v.fieldId] = v;
    out.push({ ...t, fields });
  }
  return { ok: true, issueTypes: out };
}

// ---------------------------------------------------------------------------
// Reading Jira field values (names and ids only, cleaned)
// ---------------------------------------------------------------------------

/** A short value from Jira: hidden Unicode removed, secrets redacted, one line, capped. */
export function jiraName(v: unknown, max = 120): string {
  return typeof v === 'string' || typeof v === 'number' ? redactText(stripHiddenUnicode(String(v))).replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/** The names of a list field (components, fix versions: objects with `name`; labels: strings). */
export function jiraNames(v: unknown, max = 50): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    const n = jiraName(typeof x === 'string' ? x : (x as { name?: unknown; value?: unknown } | null)?.name ?? (x as { value?: unknown } | null)?.value);
    if (n && !out.includes(n)) out.push(n);
    if (out.length >= max) break;
  }
  return out;
}

/** A user: the display name and the deployment's id (Cloud `accountId`, Data Center `name` or `key`). */
export function jiraPerson(v: unknown): { name: string; id?: string } | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const u = v as { displayName?: unknown; name?: unknown; accountId?: unknown; key?: unknown };
  const name = jiraName(u.displayName) || jiraName(u.name);
  if (!name) return undefined;
  const id = jiraName(u.accountId, 200) || jiraName(u.name, 200) || jiraName(u.key, 200);
  return { name, ...(id ? { id } : {}) };
}

/** The issue's last sprint: Cloud sends objects, Data Center strings like `...Sprint@1f[id=12,...,name=Sprint 12,...]`. */
export function jiraSprint(v: unknown): { id?: number; name: string } | undefined {
  const list = Array.isArray(v) ? v : v ? [v] : [];
  const last = list[list.length - 1];
  if (!last) return undefined;
  if (typeof last === 'string') {
    const name = /[[,]name=([^,\]]*)/.exec(last)?.[1];
    const id = Number(/[[,]id=(\d+)/.exec(last)?.[1]);
    return name ? { ...(Number.isInteger(id) && id > 0 ? { id } : {}), name: jiraName(name) } : undefined;
  }
  const o = last as { id?: unknown; name?: unknown };
  const name = jiraName(o.name);
  if (!name) return undefined;
  return { ...(typeof o.id === 'number' && Number.isInteger(o.id) ? { id: o.id } : {}), name };
}

/** A team field: an option `{id, value}`, an Atlassian team `{id, name|title}`, or a string. */
export function jiraTeam(v: unknown): { id?: string; name: string } | undefined {
  if (typeof v === 'string' || typeof v === 'number') return jiraName(v) ? { name: jiraName(v) } : undefined;
  if (!v || typeof v !== 'object') return undefined;
  const o = v as { id?: unknown; name?: unknown; value?: unknown; title?: unknown };
  const name = jiraName(o.name) || jiraName(o.value) || jiraName(o.title);
  if (!name) return undefined;
  const id = jiraName(o.id, 200);
  return { ...(id ? { id } : {}), name };
}

/** The issue's epic: a parent at the epic level (Cloud and team-managed projects), else the Epic Link field. */
export function jiraEpic(f: Record<string, unknown>, epicLink?: string | null): { key: string; summary?: string } | undefined {
  const parent = f.parent as { key?: unknown; fields?: { summary?: unknown; issuetype?: { name?: unknown; hierarchyLevel?: unknown } } } | undefined;
  const pt = parent?.fields?.issuetype;
  if (parent && typeof parent.key === 'string' && JIRA_KEY_RE.test(parent.key) && (/^epic$/i.test(String(pt?.name ?? '')) || pt?.hierarchyLevel === 1)) {
    const summary = jiraName(parent.fields?.summary, 255);
    return { key: parent.key, ...(summary ? { summary } : {}) };
  }
  const link = epicLink ? f[epicLink] : undefined;
  if (typeof link === 'string' && JIRA_KEY_RE.test(link)) return { key: link };
  return undefined;
}

function statusCategoryOf(f: Record<string, unknown>): BriefJira['statusCategory'] | undefined {
  const k = (f.status as { statusCategory?: { key?: unknown } } | undefined)?.statusCategory?.key;
  return k === 'new' || k === 'indeterminate' || k === 'done' ? k : undefined;
}

/** The facts of the issue the brief keeps (D7): names, keys and ids only, no description. */
export function briefJiraOf(key: string, f: Record<string, unknown>, known?: KnownFields, now: Date = new Date()): BriefJira {
  const projectKey = jiraName((f.project as { key?: unknown } | undefined)?.key, 20);
  const project = JIRA_PROJECT_RE.test(projectKey) ? projectKey : key.replace(/-\d+$/, '');
  const epic = jiraEpic(f, known?.epicLink);
  const team = known?.team ? jiraTeam(f[known.team]) : undefined;
  const sprint = known?.sprint ? jiraSprint(f[known.sprint]) : undefined;
  const points = known?.storyPoints ? f[known.storyPoints] : undefined;
  const cat = statusCategoryOf(f);
  const assignee = jiraPerson(f.assignee);
  const reporter = jiraPerson(f.reporter);
  const priority = jiraName((f.priority as { name?: unknown } | undefined)?.name);
  return {
    key,
    project,
    type: jiraName((f.issuetype as { name?: unknown } | undefined)?.name),
    status: jiraName((f.status as { name?: unknown } | undefined)?.name),
    ...(cat ? { statusCategory: cat } : {}),
    ...(epic ? { epic } : {}),
    ...(team ? { team } : {}),
    ...(sprint ? { sprint } : {}),
    ...(typeof points === 'number' && Number.isFinite(points) ? { storyPoints: points } : {}),
    ...(priority ? { priority } : {}),
    components: jiraNames(f.components),
    fixVersions: jiraNames(f.fixVersions),
    labels: jiraNames(f.labels),
    ...(assignee ? { assignee } : {}),
    ...(reporter ? { reporter } : {}),
    readAt: now.toISOString(),
  };
}

/** `jira.filter`: a bare number is a saved filter id, anything else is JQL. */
export function jqlFor(filter: string): string {
  const f = filter.trim();
  return /^\d+$/.test(f) ? `filter=${f}` : f;
}

/**
 * `--jira-next`: the first issue key of `jira.filter` (read-only).
 * `GET /rest/api/2/search?jql=<jql>&maxResults=1&fields=key`.
 */
export async function fetchNextJiraKey(cfg: JiraConfig | undefined, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: true; key: string } | { ok: false; exit: 1 | 2; message: string }> {
  const filter = (cfg?.filter || '').trim();
  if (!filter) return fail(2, 'No Jira filter. Run: harness config set jira.filter "<JQL or a saved filter id>" (for example: project = SHOP AND status = "Ready for dev" ORDER BY priority DESC)');
  const st = jiraSetup(cfg, env);
  if (!st.ok) return st;
  const { base, prefix, headers } = st.setup;
  const url = `${base.origin}${prefix}/rest/api/2/search?jql=${encodeURIComponent(jqlFor(filter))}&maxResults=1&fields=key`;
  let res;
  try {
    res = await httpGetOnce(url, headers, TIMEOUT_MS);
  } catch (e) {
    return fail(1, `Could not reach Jira for the filter: ${(e as Error).message}${isCertChainError(e) ? `\n${CERT_HELP}` : ''}`);
  }
  if (res.status >= 300 && res.status < 400) return fail(1, redirectMessage(res, url, base, 'the filter'));
  if (res.status !== 200) return fail(1, `Jira answered ${res.status} for the filter${res.status === 400 ? ' (Jira did not accept the JQL; check jira.filter)' : statusHint(res.status).replace('no such issue, or no access to it', 'no such filter, or no access to it')}.`);
  let data: { issues?: Array<{ key?: unknown }> };
  try {
    data = JSON.parse(res.body);
  } catch {
    return fail(1, 'Jira answered the filter with something that is not JSON; check jira.baseUrl.');
  }
  const key = Array.isArray(data?.issues) ? data.issues[0]?.key : undefined;
  if (typeof key !== 'string' || !key) return fail(1, 'no ticket in the filter');
  if (!JIRA_KEY_RE.test(key)) return fail(1, 'Jira answered the filter with something that is not an issue key.');
  return { ok: true, key };
}
