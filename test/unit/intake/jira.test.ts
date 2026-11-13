/**
 * `harness intake --jira <KEY>` with the HTTP layer mocked (never the network): basic vs bearer
 * auth, the composed ticket with and without the acceptance field, 404, missing token, a bad key,
 * a redirect to another host, the two modes excluding each other, and config validation.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as intakeMain } from '../../../src/commands/intake';
import { setConfigValue } from '../../../src/commands/config';
import { setHttpGet, type HttpGet } from '../../../src/commands/reviews';
import { composeTicket } from '../../../src/intake/jira';
import { loadBrief } from '../../../src/intake/brief';
import { renderWriteup } from '../../../src/intake/writeup';
import { epicFile, projectFile } from '../../../src/jira/cache';
import { cacheFixture, epicUnderstanding, jiraMock, loadFixture } from '../jira/fixture';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { inboxHome } from '../../../src/lib/paths';
import { capture } from '../commands/capture';
import { tempHome, type TempHome } from '../lifecycle/helpers';

let h: TempHome;
const TOKEN = 'jira-test-token-value-1234';
const ENV_KEYS = ['HARNESS_JIRA_EMAIL', 'HARNESS_JIRA_TOKEN', 'MY_JIRA_TOKEN', 'MY_JIRA_EMAIL'];
const saved: Record<string, string | undefined> = {};

setHttpGet(async () => {
  throw new Error('network disabled in tests');
});

/** The issue's facts the read asks for beside the text (D7). */
const META = 'issuetype,status,project,labels,components,fixVersions,priority,assignee,reporter,parent';

const ISSUE = (extra: Record<string, unknown> = {}) => ({
  fields: { summary: 'Low-stock endpoint', description: 'Staff need to see low stock.\n\nh3. Acceptance Criteria\n# GET /products/low-stock returns the products below their threshold', ...extra },
});

function mock(res: { status: number; body?: unknown; headers?: Record<string, string> }, seen: Array<{ url: string; auth: string; accept: string }>): HttpGet {
  return async (url, headers) => {
    seen.push({ url, auth: headers.Authorization ?? '', accept: headers.Accept ?? '' });
    return { status: res.status, headers: res.headers ?? {}, body: JSON.stringify(res.body ?? {}) };
  };
}

function setJira(jira: Record<string, string> | undefined) {
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, ...(jira ? { jira } : {}) }));
}

before(() => {
  h = tempHome('harness-jira-');
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
after(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  h.cleanup();
});

test('composeTicket: summary, description, and the acceptance field only when present', () => {
  assert.equal(composeTicket('T', 'D', null), 'h1. T\n\nh2. Description\nD\n');
  assert.equal(composeTicket('T', 'D', '# one'), 'h1. T\n\nh2. Description\nD\n\nh2. Acceptance Criteria\n# one\n');
  assert.equal(composeTicket('T', 'D', '  '), 'h1. T\n\nh2. Description\nD\n');
});

test('bearer auth without the email variable; ticket saved to the inbox and read into a brief; the token is not written anywhere', async () => {
  setJira({ baseUrl: 'https://jira.example.test' });
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  delete process.env.HARNESS_JIRA_EMAIL;
  const seen: Array<{ url: string; auth: string; accept: string }> = [];
  setHttpGet(mock({ status: 200, body: ISSUE() }, seen));
  const r = await capture(() => intakeMain(['--jira', 'SHOP-102']));
  // no fields.json yet: one read of the field catalogue (it answers no list here), then the issue with its facts
  assert.equal(seen.length, 2);
  assert.equal(seen[0].url, 'https://jira.example.test/rest/api/2/field');
  assert.equal(seen[1].url, `https://jira.example.test/rest/api/2/issue/SHOP-102?fields=summary,description,${META}`);
  assert.equal(seen[0].auth, `Bearer ${TOKEN}`);
  assert.equal(seen[1].auth, `Bearer ${TOKEN}`);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));
  const saved = fs.readFileSync(path.join(inboxHome(), 'SHOP-102.txt'), 'utf8');
  assert.match(saved, /^h1\. Low-stock endpoint\n\nh2\. Description\nStaff need/);
  assert.doesNotMatch(saved, /^h2\. Acceptance Criteria/m);
  assert.match(r.stdout, /Brief t-[0-9a-f]{10}: Low-stock endpoint/);
  assert.match(r.stdout, /GET \/products\/low-stock/);
  // nothing under the harness home holds the token
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of [...walk(h.harnessHome), ...walk(inboxHome())]) assert.ok(!fs.readFileSync(f, 'utf8').includes(TOKEN), f);
});

test('basic auth when the email variable is set; the acceptance field is requested and composed under its own heading', async () => {
  setJira({ baseUrl: 'https://x.atlassian.net/', acceptanceField: 'customfield_10042', emailEnv: 'MY_JIRA_EMAIL', tokenEnv: 'MY_JIRA_TOKEN' });
  process.env.MY_JIRA_TOKEN = TOKEN;
  process.env.MY_JIRA_EMAIL = 'dev@example.test';
  const seen: Array<{ url: string; auth: string; accept: string }> = [];
  setHttpGet(mock({ status: 200, body: ISSUE({ description: 'Why we want it.', customfield_10042: '# GET /products/low-stock returns 200\n# the list is sorted by stock' }) }, seen));
  const r = await capture(() => intakeMain(['--jira', 'SHOP-7', '--json']));
  assert.equal(seen.length, 2);
  assert.equal(seen[0].url, 'https://x.atlassian.net/rest/api/2/field');
  assert.equal(seen[1].url, `https://x.atlassian.net/rest/api/2/issue/SHOP-7?fields=summary,description,customfield_10042,${META}`);
  assert.equal(seen[1].auth, `Basic ${Buffer.from(`dev@example.test:${TOKEN}`).toString('base64')}`);
  assert.equal(r.code, 0, r.stderr);
  const text = fs.readFileSync(path.join(inboxHome(), 'SHOP-7.txt'), 'utf8');
  assert.equal(text, 'h1. Low-stock endpoint\n\nh2. Description\nWhy we want it.\n\nh2. Acceptance Criteria\n# GET /products/low-stock returns 200\n# the list is sorted by stock\n');
  const brief = JSON.parse(r.stdout);
  assert.equal(brief.criteria.length, 2);
  delete process.env.MY_JIRA_TOKEN;
  delete process.env.MY_JIRA_EMAIL;
});

test('404 exits 1 with the status and key, never the body', async () => {
  setJira({ baseUrl: 'https://jira.example.test' });
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  setHttpGet(mock({ status: 404, body: { errorMessages: ['SECRET-BODY-TEXT'] } }, []));
  const r = await capture(() => intakeMain(['--jira', 'SHOP-9']));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Jira answered 404 for SHOP-9/);
  assert.ok(!r.stderr.includes('SECRET-BODY-TEXT'));
});

test('a missing token exits 2 and names the variable; nothing is requested', async () => {
  setJira({ baseUrl: 'https://jira.example.test' });
  delete process.env.HARNESS_JIRA_TOKEN;
  const seen: Array<{ url: string; auth: string; accept: string }> = [];
  setHttpGet(mock({ status: 200, body: ISSUE() }, seen));
  const r = await capture(() => intakeMain(['--jira', 'SHOP-1']));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /HARNESS_JIRA_TOKEN/);
  assert.equal(seen.length, 0);
});

test('jira not configured exits 2 with the command to run', async () => {
  setJira(undefined);
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  const r = await capture(() => intakeMain(['--jira', 'SHOP-1']));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /harness config set jira\.baseUrl/);
});

test('a key that does not match the shape exits 2 before any request', async () => {
  setJira({ baseUrl: 'https://jira.example.test' });
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  const seen: Array<{ url: string; auth: string; accept: string }> = [];
  setHttpGet(mock({ status: 200, body: ISSUE() }, seen));
  for (const bad of ['shop-1', 'SHOP', 'SHOP-1/../x', '1-2', 'SHOP-1?x=y']) {
    const r = await capture(() => intakeMain(['--jira', bad]));
    assert.equal(r.code, 2, bad);
  }
  assert.equal(seen.length, 0);
});

test('a redirect to another host is refused and not followed', async () => {
  setJira({ baseUrl: 'https://jira.example.test' });
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  const seen: Array<{ url: string; auth: string; accept: string }> = [];
  setHttpGet(mock({ status: 302, headers: { location: 'https://evil.example/steal' } }, seen));
  const r = await capture(() => intakeMain(['--jira', 'SHOP-3']));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /redirect to another host; refused/);
  assert.equal(seen.length, 1);
  assert.ok(!r.stderr.includes(TOKEN));
});

test('errors are redacted: a network error carrying a secret-shaped string never reaches the output', async () => {
  setJira({ baseUrl: 'https://jira.example.test' });
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  const leak = 'ghp_' + 'A'.repeat(36);
  setHttpGet(async () => {
    throw new Error(`socket closed ${leak}`);
  });
  const r = await capture(() => intakeMain(['--jira', 'SHOP-4']));
  assert.equal(r.code, 1);
  assert.ok(!r.stderr.includes(leak));
});

test('--jira with --from is a usage error', async () => {
  setJira({ baseUrl: 'https://jira.example.test' });
  const f = path.join(h.root, 't.txt');
  fs.writeFileSync(f, 'Title: x\n');
  const r = await capture(() => intakeMain(['--jira', 'SHOP-1', '--from', f]));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /not both/);
});

test('config set validates jira.*', () => {
  const c = defaultConfig();
  assert.equal(setConfigValue(c, 'jira.baseUrl', 'https://x.atlassian.net/'), null);
  assert.equal(c.jira?.baseUrl, 'https://x.atlassian.net');
  assert.match(setConfigValue(c, 'jira.baseUrl', 'http://x.atlassian.net') ?? '', /https/);
  assert.match(setConfigValue(c, 'jira.baseUrl', 'https://u:p@x.atlassian.net') ?? '', /https/);
  assert.match(setConfigValue(c, 'jira.baseUrl', 'not a url') ?? '', /https/);
  assert.equal(setConfigValue(c, 'jira.acceptanceField', 'customfield_10042'), null);
  assert.match(setConfigValue(c, 'jira.acceptanceField', 'summary') ?? '', /field id/);
  assert.equal(setConfigValue(c, 'jira.tokenEnv', 'MY_JIRA_TOKEN'), null);
  assert.match(setConfigValue(c, 'jira.tokenEnv', 'abc123secret-value') ?? '', /NAME/);
  assert.match(setConfigValue(c, 'jira.emailEnv', 'me@example.com') ?? '', /NAME/);
});

test('the token kept by `harness jira token set` is used when the environment has none; Basic auth with its email; the environment wins when set', async () => {
  const { saveJiraCredentials, clearJiraCredentials, jiraCredentialsPath } = await import('../../../src/intake/jira');
  setJira({ baseUrl: 'https://jira.example.test' });
  delete process.env.HARNESS_JIRA_TOKEN;
  delete process.env.HARNESS_JIRA_EMAIL;
  saveJiraCredentials({ token: 'stored-token-5678', email: 'me@example.test' });
  assert.ok(jiraCredentialsPath().startsWith(h.harnessHome));
  let seen: Array<{ url: string; auth: string; accept: string }> = [];
  setHttpGet(mock({ status: 200, body: ISSUE() }, seen));
  let r = await capture(() => intakeMain(['--jira', 'SHOP-201']));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(seen[0].auth, `Basic ${Buffer.from('me@example.test:stored-token-5678').toString('base64')}`);
  assert.ok(!r.stdout.includes('stored-token-5678') && !r.stderr.includes('stored-token-5678'));
  // an environment token takes precedence, and the stored email does not pair with it
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  seen = [];
  setHttpGet(mock({ status: 200, body: ISSUE() }, seen));
  r = await capture(() => intakeMain(['--jira', 'SHOP-202']));
  assert.equal(seen[0].auth, `Bearer ${TOKEN}`);
  delete process.env.HARNESS_JIRA_TOKEN;
  assert.equal(clearJiraCredentials(), true);
});

// ---------------------------------------------------------------------------
// The issue's facts (D7) and the Epic block, derived at print time from the cache (H1, H4, H6)
// ---------------------------------------------------------------------------

/** SHOP-102 of the Jira fixture, with a description whose criterion the classifier can check. */
function shop102(): Record<string, unknown> {
  const fx = loadFixture();
  const i = fx.issues.find((x) => x.key === 'SHOP-102')!;
  return { key: 'SHOP-102', fields: { ...i.fields, description: 'Staff need to see low stock.\n\nh3. Acceptance Criteria\n# GET /products/low-stock returns the products below their threshold' } };
}

function issueMock(seen: string[]): HttpGet {
  return jiraMock(loadFixture(), seen, { answer: (u) => (u.pathname === '/rest/api/2/issue/SHOP-102' ? { status: 200, body: shop102() } : undefined) });
}

test('Data Center, no field catalogue yet: one GET of /field resolves the Epic Link, Team, Sprint and Story Points ids (a partial fields.json), the issue read asks for them, the brief keeps the facts; the next intake reads only the issue', async () => {
  fs.rmSync(path.join(h.harnessHome, 'jira'), { recursive: true, force: true });
  setJira({ baseUrl: 'https://jira.example.test' });
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  const seen: string[] = [];
  setHttpGet(issueMock(seen));
  const r = await capture(() => intakeMain(['--jira', 'SHOP-102', '--json']));
  assert.equal(seen.length, 2, seen.join('\n'));
  assert.equal(seen[0], 'https://jira.example.test/rest/api/2/field');
  // customfield_10042: the field named "Acceptance Criteria" in the catalogue, read for the criteria since no acceptance field is configured.
  assert.equal(seen[1], `https://jira.example.test/rest/api/2/issue/SHOP-102?fields=summary,description,${META},customfield_10014,customfield_10030,customfield_10020,customfield_10016,customfield_10042`);
  const fields = JSON.parse(fs.readFileSync(path.join(h.harnessHome, 'jira', 'SHOP', 'fields.json'), 'utf8'));
  assert.equal(fields.partial, true);
  assert.equal(fields.named.epicLink, 'customfield_10014');
  assert.deepEqual(fields.issueTypes, []);
  const brief = JSON.parse(r.stdout);
  const { readAt, ...facts } = brief.jira;
  assert.match(readAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(facts, {
    key: 'SHOP-102',
    project: 'SHOP',
    type: 'Story',
    status: 'In Progress',
    statusCategory: 'indeterminate',
    epic: { key: 'SHOP-40' },
    team: { id: '7', name: 'Falcon' },
    sprint: { id: 12, name: 'Sprint 12' },
    storyPoints: 3,
    priority: 'Medium',
    components: ['Web'],
    fixVersions: ['v2.3'],
    labels: ['customer'],
    assignee: { name: 'Alice', id: 'alice' },
    reporter: { name: 'Carol', id: 'carol' },
  });
  // the composed ticket text (so the brief id) does not carry the facts
  assert.equal(fs.readFileSync(path.join(inboxHome(), 'SHOP-102.txt'), 'utf8'), composeTicket('Low-stock endpoint', 'Staff need to see low stock.\n\nh3. Acceptance Criteria\n# GET /products/low-stock returns the products below their threshold', null));
  const seen2: string[] = [];
  setHttpGet(issueMock(seen2));
  const again = await capture(() => intakeMain(['--jira', 'SHOP-102']));
  assert.equal(seen2.length, 1);
  assert.match(again.stdout, /Epic: SHOP-40 \(from Jira\); siblings unknown: no Jira cache for SHOP yet\n {2}run: harness jira fetch --from SHOP-102 --all\n/);
});

test('the criteria are read from jira.acceptanceField when set, else from the field the cache found by name, else they stay in the description', async () => {
  fs.rmSync(path.join(h.harnessHome, 'jira'), { recursive: true, force: true });
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  const withField = (field: string): HttpGet =>
    jiraMock(loadFixture(), [], {
      answer: (u) => (u.pathname === '/rest/api/2/issue/SHOP-102' ? { status: 200, body: { key: 'SHOP-102', fields: { ...(shop102().fields as Record<string, unknown>), description: 'Staff need to see low stock.', [field]: '# GET /products/low-stock returns 200' } } } : undefined),
    });
  // 1. No config key: the field named "Acceptance Criteria" (customfield_10042 in the catalogue) is read and composed.
  setJira({ baseUrl: 'https://jira.example.test' });
  setHttpGet(withField('customfield_10042'));
  const byName = await capture(() => intakeMain(['--jira', 'SHOP-102', '--json']));
  assert.equal(byName.code, 0, byName.stderr);
  assert.equal(fs.readFileSync(path.join(inboxHome(), 'SHOP-102.txt'), 'utf8'), composeTicket('Low-stock endpoint', 'Staff need to see low stock.', '# GET /products/low-stock returns 200'));
  assert.equal(JSON.parse(byName.stdout).criteria.length, 1);
  // 2. The config key wins over the field found by name.
  setJira({ baseUrl: 'https://jira.example.test', acceptanceField: 'customfield_10099' });
  const seen: string[] = [];
  const m = withField('customfield_10099');
  setHttpGet(async (url, headers, t) => {
    seen.push(url);
    return m(url, headers, t);
  });
  const byConfig = await capture(() => intakeMain(['--jira', 'SHOP-102', '--json']));
  assert.equal(byConfig.code, 0, byConfig.stderr);
  const issueUrl = seen.find((u) => u.includes('/issue/SHOP-102')) ?? '';
  assert.match(issueUrl, /fields=summary,description,customfield_10099,/);
  assert.doesNotMatch(issueUrl, /customfield_10042/);
  assert.equal(fs.readFileSync(path.join(inboxHome(), 'SHOP-102.txt'), 'utf8'), composeTicket('Low-stock endpoint', 'Staff need to see low stock.', '# GET /products/low-stock returns 200'));
  // 3. Neither: a catalogue with no such field leaves the criteria where the description has them.
  fs.rmSync(path.join(h.harnessHome, 'jira'), { recursive: true, force: true });
  setJira({ baseUrl: 'https://jira.example.test' });
  const fx = loadFixture();
  fx.field = (fx.field as Array<{ name?: string }>).filter((f) => f.name !== 'Acceptance Criteria');
  const seen3: string[] = [];
  setHttpGet(jiraMock(fx, seen3, { answer: (u) => (u.pathname === '/rest/api/2/issue/SHOP-102' ? { status: 200, body: shop102() } : undefined) }));
  const none = await capture(() => intakeMain(['--jira', 'SHOP-102', '--json']));
  assert.equal(none.code, 0, none.stderr);
  assert.doesNotMatch(seen3.find((u) => u.includes('/issue/SHOP-102')) ?? '', /customfield_10042/);
  assert.equal(fs.readFileSync(path.join(inboxHome(), 'SHOP-102.txt'), 'utf8'), composeTicket('Low-stock endpoint', 'Staff need to see low stock.\n\nh3. Acceptance Criteria\n# GET /products/low-stock returns the products below their threshold', null));
  delete process.env.HARNESS_JIRA_TOKEN;
});

test('--jira never refuses: a ticket read from Jira whose text reads like a chore still gets its brief', async () => {
  fs.rmSync(path.join(h.harnessHome, 'jira'), { recursive: true, force: true });
  setJira({ baseUrl: 'https://jira.example.test' });
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  // The composed text is "h1. <summary> / h2. Description / ...": the key is not in it, and neither are criteria.
  setHttpGet(
    jiraMock(loadFixture(), [], {
      answer: (u) => (u.pathname === '/rest/api/2/issue/SHOP-102' ? { status: 200, body: { key: 'SHOP-102', fields: { ...(shop102().fields as Record<string, unknown>), summary: 'Install the dependencies in every repository', description: 'Use the lockfile.' } } } : undefined),
    }),
  );
  const r = await capture(() => intakeMain(['--jira', 'SHOP-102', '--json']));
  assert.doesNotMatch(r.stderr, /not a ticket/);
  assert.notEqual(r.code, 2, r.stderr);
  const brief = JSON.parse(r.stdout);
  assert.equal(brief.jiraKey, 'SHOP-102');
  assert.match(brief.title, /Install the dependencies in every repository/);
  delete process.env.HARNESS_JIRA_TOKEN;
});

test('Jira Cloud: the epic is the parent at the epic level, with its summary', async () => {
  fs.rmSync(path.join(h.harnessHome, 'jira'), { recursive: true, force: true });
  setJira({ baseUrl: 'https://shop.atlassian.net' });
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  setHttpGet(async (url) => {
    const u = new URL(url);
    if (u.pathname === '/rest/api/2/field') return { status: 200, headers: {}, body: '[]' };
    return { status: 200, headers: {}, body: JSON.stringify({ fields: { ...ISSUE().fields, issuetype: { name: 'Story' }, status: { name: 'To Do', statusCategory: { key: 'new' } }, project: { key: 'SHOP' }, parent: { key: 'SHOP-40', fields: { summary: 'Low-stock alerts', issuetype: { name: 'Epic', hierarchyLevel: 1 } } } } }) };
  });
  const r = await capture(() => intakeMain(['--jira', 'SHOP-150', '--json']));
  const brief = JSON.parse(r.stdout);
  assert.deepEqual(brief.jira.epic, { key: 'SHOP-40', summary: 'Low-stock alerts' });
  assert.equal(brief.jira.statusCategory, 'new');
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.harnessHome, 'jira', 'SHOP', 'fields.json'), 'utf8')).deployment, 'cloud');
});

test('no cache and no epic known: "Epic: unknown" with the fetch on the line', async () => {
  fs.rmSync(path.join(h.harnessHome, 'jira'), { recursive: true, force: true });
  setJira({ baseUrl: 'https://jira.example.test' });
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  setHttpGet(mock({ status: 200, body: ISSUE() }, []));
  const r = await capture(() => intakeMain(['--jira', 'SHOP-102']));
  assert.match(r.stdout, /\nEpic: unknown \(no Jira cache for SHOP; run: harness jira fetch --from SHOP-102 --all\)\n/);
});

test('the Epic block is derived at print time: intake with no cache, then a fetch, then `intake show` of the same brief has the counts; the run line follows the state; the write-up carries the epic line', async () => {
  fs.rmSync(path.join(h.harnessHome, 'jira'), { recursive: true, force: true });
  setJira({ baseUrl: 'https://jira.example.test', project: 'SHOP' });
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  setHttpGet(issueMock([]));
  const first = await capture(() => intakeMain(['--jira', 'SHOP-102', '--json']));
  const id = JSON.parse(first.stdout).id as string;
  await cacheFixture(loadFixture(), { baseUrl: 'https://jira.example.test', project: 'SHOP' });
  setHttpGet(async () => {
    throw new Error('no network at print time');
  });
  let r = await capture(() => intakeMain(['show', id]));
  assert.match(r.stdout, /\nEpic: SHOP-40 "Low-stock alerts" \(In Progress\): 4 tickets, 1 done, 2 in progress, 1 to do; siblings SHOP-41, SHOP-42, SHOP-43\n {2}State: not analysed yet \(Jira cache 0 days old\)\n {2}run: harness jira digest --epic SHOP-40\n/);
  for (const summary of ['Threshold per product', 'Alert fires twice', 'Dashboard view']) assert.ok(!r.stdout.includes(summary), `no sibling summary: ${summary}`);
  // an understanding of the current tickets: the labelled state, no run line
  const hash = JSON.parse(fs.readFileSync(path.join(h.harnessHome, 'jira', 'SHOP', 'map.json'), 'utf8')).epics[0].ticketsHash;
  const ef = epicFile('SHOP', 'SHOP-40');
  fs.mkdirSync(path.dirname(ef), { recursive: true });
  fs.writeFileSync(ef, JSON.stringify(epicUnderstanding('SHOP-40', { ticketsHash: hash, importedAt: new Date().toISOString() })));
  r = await capture(() => intakeMain(['show', id]));
  assert.match(r.stdout, /\n {2}State \(agent-written from the Jira cache, unverified\): Thresholds ship; the dashboard view is the open part\. \(understood \d{4}-\d{2}-\d{2}; Jira cache 0 days old\)\n\n/);
  // a project understanding never shown: show it
  const pf = projectFile('SHOP');
  const pu = { version: 1, kind: 'jira-project', project: 'SHOP', bundleId: 'jp20261028-d4e5f6', importedAt: new Date().toISOString(), provenance: { bundleId: 'jp20261028-d4e5f6', session: 'unknown' }, epics: [], summary: { text: 'A shop.', keys: ['SHOP-40'] }, state: { text: 'Busy.', keys: ['SHOP-40'] }, themes: [], risks: [], dropped: { count: 0, noCitation: 0, unknownKey: 0, badText: 0, overCap: 0 } };
  fs.writeFileSync(pf, JSON.stringify(pu));
  r = await capture(() => intakeMain(['show', id]));
  assert.match(r.stdout, /\n {2}run: harness jira show SHOP\n/);
  fs.writeFileSync(pf, JSON.stringify({ ...pu, shownAt: new Date().toISOString() }));
  r = await capture(() => intakeMain(['show', id]));
  assert.match(r.stdout, /\n {2}Project understanding of SHOP shown to the user \(their notes file is empty: .*notes\.txt\)\n/);
  // --json carries the derived block, never a stored one
  const j = await capture(() => intakeMain(['show', id, '--json']));
  const shown = JSON.parse(j.stdout);
  assert.equal(shown.epicContext.epicKey, 'SHOP-40');
  assert.equal(shown.epicContext.label, 'agent-written from the Jira cache, unverified');
  assert.equal(loadBrief(id)!.jira?.epic?.key, 'SHOP-40');
  assert.equal((loadBrief(id) as unknown as Record<string, unknown>).epicContext, undefined);
  // the epic changed since it was understood: digest that epic
  fs.writeFileSync(ef, JSON.stringify(epicUnderstanding('SHOP-40', { ticketsHash: 'old', importedAt: new Date().toISOString() })));
  r = await capture(() => intakeMain(['show', id]));
  assert.match(r.stdout, /\n {2}run: harness jira digest --epic SHOP-40\n/);
  // a cache 21 days old: refresh first
  const old = new Date(Date.now() - 21 * 86_400_000).toISOString();
  for (const f of ['samples.json', 'map.json']) {
    const file = path.join(h.harnessHome, 'jira', 'SHOP', f);
    const x = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (f === 'samples.json') x.fetchedAt = old;
    else x.computedAt = old;
    fs.writeFileSync(file, JSON.stringify(x));
  }
  r = await capture(() => intakeMain(['show', id]));
  assert.match(r.stdout, /Jira cache 21 days old\)\n {2}run: harness jira fetch --from SHOP-102 --since\n/);
  // an answer rebuilds the brief: the facts stay
  const before = loadBrief(id)!.jira;
  await capture(() => intakeMain(['answer', id, '--all-recommended']));
  assert.deepEqual(loadBrief(id)!.jira, before);
  // the write-up's Scope line: keys and counts only
  const b = loadBrief(id)!;
  const text = renderWriteup({ brief: b, setting: 'team', repos: [] }, { repoId: 'r', name: 'r', path: null, baseSha: null, changes: [], evidence: null, evidenceStale: false } as unknown as Parameters<typeof renderWriteup>[1]);
  assert.match(text, /\n- Epic: SHOP-40 "Low-stock alerts" \(1 of 4 tickets done\)\n/);
});
