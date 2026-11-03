/**
 * The mocked Jira of the cache tests: test/fixtures/jira/samples.json (a Data
 * Center project as REST API v2 answers it) served by URL path, never the
 * network. The search honours `updated >= "<date>"`, `ORDER BY updated
 * ASC|DESC`, `startAt` and `maxResults`, and `key = X` / `issue = X OR parent = X ...`
 * only as far as the tests need.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { packageRoot } from '../../../src/lib/paths';
import type { HttpGet } from '../../../src/commands/reviews';

export interface RawIssue {
  id: string;
  key: string;
  fields: Record<string, unknown>;
}

export interface JiraFixture {
  field: unknown[];
  serverInfo: unknown;
  createmeta: unknown;
  issues: RawIssue[];
}

export const TOKEN = 'jira-test-token-value-1234';
export const BASE = 'https://jira.example.test';

export function loadFixture(): JiraFixture {
  return JSON.parse(fs.readFileSync(path.join(packageRoot(), 'test', 'fixtures', 'jira', 'samples.json'), 'utf8')) as JiraFixture;
}

export interface MockOptions {
  /** Answer /rest/api/2/search with 410 (Jira Cloud) so the client moves to /search/jql. */
  cloudSearch?: boolean;
  /** Answer the classic createmeta with 404 (Jira Cloud). */
  createmeta404?: boolean;
  /** Override the answer for a path (status and body). */
  answer?: (url: URL) => { status: number; body?: unknown; headers?: Record<string, string> } | undefined;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return { status, headers, body: JSON.stringify(body) };
}

/** `yyyy-MM-dd HH:mm` of a fixture timestamp (all are +0200, the offset the JQL dates use). */
function minute(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ');
}

/** Issues the JQL selects, in its order. */
export function selectIssues(fx: JiraFixture, jql: string): RawIssue[] {
  let out = [...fx.issues];
  const key = /key = ([A-Z]+-\d+)/.exec(jql)?.[1];
  if (key) out = out.filter((i) => i.key === key);
  const epic = /issue = ([A-Z]+-\d+) OR parent = /.exec(jql)?.[1];
  if (epic) out = out.filter((i) => i.key === epic || i.fields.customfield_10014 === epic || (i.fields.parent as { key?: string } | undefined)?.key === epic);
  const since = /updated >= "([^"]+)"/.exec(jql)?.[1];
  if (since) out = out.filter((i) => minute(String(i.fields.updated)) >= since);
  const asc = /ORDER BY updated ASC/.test(jql);
  out.sort((a, b) => (String(a.fields.updated) < String(b.fields.updated) ? -1 : 1) * (asc ? 1 : -1));
  return out;
}

export function jiraMock(fx: JiraFixture, seen: string[], opts: MockOptions = {}): HttpGet {
  return async (url) => {
    seen.push(url);
    const u = new URL(url);
    const custom = opts.answer?.(u);
    if (custom) return json(custom.status, custom.body ?? {}, custom.headers);
    const p = u.pathname;
    if (p === '/rest/api/2/field') return json(200, fx.field);
    if (p === '/rest/api/2/serverInfo') return json(200, fx.serverInfo);
    if (p === '/rest/api/2/issue/createmeta') return opts.createmeta404 ? json(404, {}) : json(200, fx.createmeta);
    const perType = /^\/rest\/api\/2\/issue\/createmeta\/([A-Z]+)\/issuetypes(?:\/(\d+))?$/.exec(p);
    if (perType) {
      const types = ((fx.createmeta as { projects: Array<{ issuetypes: Array<{ id: string; fields: Record<string, unknown> }> }> }).projects[0].issuetypes);
      if (!perType[2]) return json(200, { values: types.map((t) => ({ ...t, fields: undefined })) });
      const t = types.find((x) => x.id === perType[2]);
      return json(200, { values: Object.values(t?.fields ?? {}) });
    }
    if (p === '/rest/api/2/search' || p === '/rest/api/2/search/jql') {
      if (p === '/rest/api/2/search' && opts.cloudSearch) return json(410, {});
      const jql = u.searchParams.get('jql') ?? '';
      const all = selectIssues(fx, jql);
      const max = Number(u.searchParams.get('maxResults') ?? 50);
      if (p === '/rest/api/2/search') {
        const start = Number(u.searchParams.get('startAt') ?? 0);
        return json(200, { startAt: start, maxResults: max, total: all.length, issues: all.slice(start, start + max) });
      }
      const start = Number(u.searchParams.get('nextPageToken') ?? 0);
      const page = all.slice(start, start + max);
      const next = start + max < all.length ? String(start + max) : undefined;
      return json(200, { issues: page, ...(next ? { nextPageToken: next } : {}), isLast: !next });
    }
    const one = /^\/rest\/api\/2\/issue\/([A-Z]+-\d+)$/.exec(p);
    if (one) {
      const i = fx.issues.find((x) => x.key === one[1]);
      return i ? json(200, i) : json(404, { errorMessages: ['Issue does not exist'] });
    }
    return json(404, {});
  };
}

/** Every file under a folder (for "the token is written nowhere"). */
export function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

/** Fetch the fixture project into the cache of the current HARNESS_HOME (mocked HTTP, restored after). */
export async function cacheFixture(fx: JiraFixture = loadFixture(), cfg: { baseUrl: string; project?: string } = { baseUrl: BASE, project: 'SHOP' }): Promise<void> {
  const { setHttpGet } = await import('../../../src/commands/reviews');
  const { fetchProject } = await import('../../../src/jira/fetch');
  const restore = setHttpGet(jiraMock(fx, []));
  try {
    const r = await fetchProject({ scope: 'project', key: 'SHOP-102', cfg, env: { HARNESS_JIRA_TOKEN: TOKEN } });
    if (r.exitCode !== 0) throw new Error(`fixture fetch failed: ${r.message}`);
  } finally {
    setHttpGet(restore);
  }
}

/** An epic understanding as `import-understanding` stores it (for tests that read one). */
export function epicUnderstanding(epic: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    kind: 'jira-epic',
    project: 'SHOP',
    epic,
    bundleId: 'je20261028-a1b2c3',
    importedAt: '2026-10-28T10:00:00.000Z',
    provenance: { bundleId: 'je20261028-a1b2c3', session: 'unknown' },
    ticketsHash: 'x',
    hashVersion: 1,
    tickets: 4,
    keys: ['SHOP-41', 'SHOP-42'],
    purpose: { text: 'Alert staff when stock runs low.', keys: ['SHOP-40'] },
    state: { text: 'Thresholds ship; the dashboard view is the open part.', keys: ['SHOP-41', 'SHOP-43'] },
    done: [{ text: 'A threshold per product.', keys: ['SHOP-41'] }],
    open: [{ text: 'The dashboard view.', keys: ['SHOP-43'] }],
    decisions: [],
    dropped: { count: 0, noCitation: 0, unknownKey: 0, badText: 0, overCap: 0 },
    ...over,
  };
}
