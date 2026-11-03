/**
 * `harness jira fetch` with the HTTP layer mocked (never the network): paged search, the field
 * catalogue and createmeta (and its per-type fallback), incremental runs from the watermark (and a
 * run cut at --max that continues), the four scopes' JQL, Cloud's /search/jql, redaction and caps,
 * refusals (redirect, 400, another project's keys, another Jira's cache, --max), the seed ticket
 * read by key, and a counts-only event.
 */
import { test, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as jiraMain } from '../../../src/commands/jira';
import { setHttpGet } from '../../../src/commands/reviews';
import { fetchProject, jqlDate, checkUserJql } from '../../../src/jira/fetch';
import { jiraDir, loadFields, loadSamples } from '../../../src/jira/cache';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { logsDir } from '../../../src/lib/paths';
import type { JiraConfig } from '../../../src/types';
import { capture } from '../commands/capture';
import { tempHome, type TempHome } from '../lifecycle/helpers';
import { BASE, jiraMock, loadFixture, TOKEN, walk, type JiraFixture, type RawIssue } from './fixture';

setHttpGet(async () => {
  throw new Error('network disabled in tests');
});

let h: TempHome;
const ENV = { HARNESS_JIRA_TOKEN: TOKEN } as NodeJS.ProcessEnv;
const CFG: JiraConfig = { baseUrl: BASE, project: 'SHOP' };

before(() => {
  h = tempHome('harness-jira-fetch-');
});
after(() => h.cleanup());
beforeEach(() => {
  fs.rmSync(path.join(h.harnessHome, 'jira'), { recursive: true, force: true });
});

/** The fixture with `extra` generated stories in SHOP-40 (updated one minute apart, older than the fixture's own). */
function bigger(extra: number): JiraFixture {
  const fx = loadFixture();
  const tpl = fx.issues.find((i) => i.key === 'SHOP-43')!;
  for (let n = 0; n < extra; n++) {
    const t = new Date(Date.UTC(2026, 5, 1, 0, n));
    const iso = t.toISOString().replace('Z', '+0000');
    fx.issues.push({ id: String(20000 + n), key: `SHOP-${1000 + n}`, fields: { ...tpl.fields, summary: `Generated ${n}`, updated: iso, created: iso } });
  }
  return fx;
}

async function fetchWith(fx: JiraFixture, args: Partial<Parameters<typeof fetchProject>[0]>, seen: string[] = [], mockOpts = {}) {
  const restore = setHttpGet(jiraMock(fx, seen, mockOpts));
  try {
    return await fetchProject({ scope: 'project', key: 'SHOP-102', cfg: CFG, env: ENV, ...args });
  } finally {
    setHttpGet(restore);
  }
}

const searches = (seen: string[]) => seen.filter((u) => u.includes('/rest/api/2/search')).map((u) => new URL(u));

test('a paged project fetch: three pages of 100, the merged cache, the watermark, the field list with the resolved custom fields', async () => {
  const fx = bigger(236);
  const seen: string[] = [];
  const r = await fetchWith(fx, {}, seen);
  assert.equal(r.exitCode, 0, r.message);
  const s = searches(seen);
  assert.equal(s.length, 3);
  assert.deepEqual(s.map((u) => u.searchParams.get('startAt')), ['0', '100', '200']);
  assert.ok(s.every((u) => u.searchParams.get('maxResults') === '100'));
  const fields = s[0].searchParams.get('fields')!.split(',');
  for (const f of ['summary', 'description', 'issuetype', 'status', 'parent', 'issuelinks', 'customfield_10014', 'customfield_10016', 'customfield_10020', 'customfield_10030', 'customfield_10042']) assert.ok(fields.includes(f), f);
  assert.equal(s[0].searchParams.get('jql'), 'project = SHOP ORDER BY updated DESC');
  const samples = loadSamples('SHOP')!;
  assert.equal(Object.keys(samples.issues).length, 250);
  assert.equal(samples.scopes['project:SHOP'].watermark, '2026-10-27T10:00:00.000+0200');
  assert.equal(samples.scopes['project:SHOP'].total, 250);
  const i = samples.issues['SHOP-102'];
  assert.equal(i.epic, 'SHOP-40');
  assert.deepEqual(i.sprint, { id: 12, name: 'Sprint 12' });
  assert.deepEqual(i.team, { id: '7', name: 'Falcon' });
  assert.equal(i.storyPoints, 3);
  assert.equal(i.statusCategory, 'indeterminate');
  assert.deepEqual(i.assignee, { name: 'Alice', id: 'alice' });
  assert.match(i.contentHash, /^[0-9a-f]{64}$/);
  assert.equal(samples.issues['SHOP-42'].links[0].key, 'SHOP-41');
  assert.match(r.message, /Fetched SHOP: 250 tickets \(3 pages\), 250 new, 0 changed/);
  assert.match(r.message, /Next: harness jira practice, then harness jira map/);
  // the map follows the cache
  assert.ok(fs.existsSync(path.join(jiraDir('SHOP'), 'map.json')));
});

test('fields.json: field ids resolved by name, the deployment, createmeta per issue type (required, defaults, allowed values); bad ids dropped; the per-type fallback gives the same', async () => {
  const fx = loadFixture();
  const r = await fetchWith(fx, {});
  assert.equal(r.exitCode, 0, r.message);
  const f = loadFields('SHOP')!;
  assert.equal(f.deployment, 'datacenter');
  assert.equal(f.partial, undefined);
  assert.deepEqual(f.named, { epicLink: 'customfield_10014', parent: false, epicJql: 'cf[10014]', epicName: 'customfield_10011', sprint: 'customfield_10020', storyPoints: 'customfield_10016', team: 'customfield_10030', acceptance: 'customfield_10042' });
  assert.ok(!f.catalogue.some((c) => c.id === 'bad field id'));
  assert.equal(f.byName['epic link'], 'customfield_10014');
  const bug = f.issueTypes.find((t) => t.name === 'Bug')!;
  assert.equal(bug.fields.customfield_10050.required, true);
  assert.deepEqual(bug.fields.customfield_10050.allowedValues?.map((a) => a.value), ['S1', 'S2', 'S3']);
  assert.equal(bug.fields.priority.hasDefault, true);
  assert.equal(f.issueTypes.find((t) => t.name === 'Sub-task')!.subtask, true);
  const story = f.issueTypes.find((t) => t.name === 'Story')!;
  assert.ok(story.fields.customfield_10016);

  fs.rmSync(path.join(h.harnessHome, 'jira'), { recursive: true, force: true });
  const seen: string[] = [];
  const r2 = await fetchWith(fx, {}, seen, { createmeta404: true });
  assert.equal(r2.exitCode, 0, r2.message);
  assert.ok(seen.some((u) => u.includes('/rest/api/2/issue/createmeta/SHOP/issuetypes/10004')), 'the per-type form was read');
  const f2 = loadFields('SHOP')!;
  assert.deepEqual(f2.issueTypes.map((t) => t.name), f.issueTypes.map((t) => t.name));
  assert.equal(f2.issueTypes.find((t) => t.name === 'Bug')!.fields.customfield_10050.required, true);
});

test('incremental: the watermark minus an hour in its own offset, oldest first; changed tickets merge without duplicates; --full omits the clause', async () => {
  assert.equal(jqlDate('2026-10-28T09:14:00.000+0200'), '2026-10-28 08:14');
  assert.equal(jqlDate('2026-10-28T00:30:00.000Z'), '2026-10-27 23:30');
  assert.equal(jqlDate('2026-10-28T09:14:00.000-05:00', 0), '2026-10-28 09:14');
  const fx = loadFixture();
  await fetchWith(fx, {});
  const before = loadSamples('SHOP')!;
  // two tickets change, one moves to Done
  const changed = fx.issues.find((i) => i.key === 'SHOP-43')!;
  changed.fields = { ...changed.fields, status: { name: 'Done', statusCategory: { key: 'done' } }, updated: '2026-10-28T09:00:00.000+0200' };
  const seen: string[] = [];
  const r = await fetchWith(fx, { since: true }, seen);
  assert.equal(r.exitCode, 0, r.message);
  const jql = searches(seen)[0].searchParams.get('jql');
  assert.equal(jql, 'project = SHOP AND updated >= "2026-10-27 09:00" ORDER BY updated ASC');
  const after = loadSamples('SHOP')!;
  assert.equal(Object.keys(after.issues).length, Object.keys(before.issues).length);
  assert.equal(after.issues['SHOP-43'].status, 'Done');
  assert.equal(after.scopes['project:SHOP'].watermark, '2026-10-28T09:00:00.000+0200');
  assert.match(r.message, /0 new, 1 changed/);
  // a scope with a watermark is incremental by default; --full is not
  const seen2: string[] = [];
  await fetchWith(fx, { full: true }, seen2);
  assert.equal(searches(seen2)[0].searchParams.get('jql'), 'project = SHOP ORDER BY updated DESC');
  // --since <date>
  const seen3: string[] = [];
  await fetchWith(fx, { since: '2026-10-01' }, seen3);
  assert.equal(searches(seen3)[0].searchParams.get('jql'), 'project = SHOP AND updated >= "2026-10-01 00:00" ORDER BY updated ASC');
});

test('an incremental run cut at --max says how to continue, and the next run picks up the rest (the watermark of a cut run is still right)', async () => {
  const fx = loadFixture();
  await fetchWith(fx, { max: 1 });
  // everything changes after the first run
  for (const [n, i] of fx.issues.entries()) i.fields = { ...i.fields, summary: `${i.fields.summary} (v2)`, updated: `2026-10-29T10:${String(n).padStart(2, '0')}:00.000+0200` };
  const r = await fetchWith(fx, { since: true, max: 5 });
  assert.equal(r.exitCode, 0, r.message);
  assert.match(r.message, /Fetched 5 of 14 changed; continue: harness jira fetch --from SHOP-102 --since/);
  const mid = loadSamples('SHOP')!;
  assert.equal(Object.values(mid.issues).filter((i) => i.summary.endsWith('(v2)')).length, 5);
  for (let k = 0; k < 3; k++) await fetchWith(fx, { since: true, max: 5 });
  const done = loadSamples('SHOP')!;
  assert.equal(Object.values(done.issues).filter((i) => i.summary.endsWith('(v2)')).length, 14);
});

test('scopes: mine, one epic (with the Epic Link clause), the user\'s JQL inside the project; --jql needs a project and balanced text', async () => {
  const fx = loadFixture();
  const jqlOf = async (args: Partial<Parameters<typeof fetchProject>[0]>) => {
    const seen: string[] = [];
    const r = await fetchWith(fx, args, seen);
    assert.equal(r.exitCode, 0, r.message);
    return searches(seen)[0].searchParams.get('jql');
  };
  await fetchWith(fx, {});
  assert.equal(await jqlOf({ scope: 'mine', key: undefined }), 'project = SHOP AND (assignee = currentUser() OR reporter = currentUser()) ORDER BY updated DESC');
  assert.equal(await jqlOf({ scope: 'epic', key: 'SHOP-40' }), 'project = SHOP AND (issue = SHOP-40 OR parent = SHOP-40 OR cf[10014] = SHOP-40) ORDER BY updated DESC');
  assert.equal(await jqlOf({ scope: 'jql', key: undefined, jql: 'labels = x ORDER BY rank' }), 'project = SHOP AND (labels = x) ORDER BY updated DESC');
  const seen: string[] = [];
  const restore = setHttpGet(jiraMock(fx, seen));
  try {
    fs.rmSync(path.join(h.harnessHome, 'jira'), { recursive: true, force: true });
    const none = await fetchProject({ scope: 'jql', jql: 'labels = x', cfg: { baseUrl: BASE }, env: ENV });
    assert.equal(none.exitCode, 2);
    assert.match(none.message, /pass --project <KEY>/);
    const bad = await fetchProject({ scope: 'jql', jql: 'x) OR (project != SHOP', cfg: CFG, env: ENV });
    assert.equal(bad.exitCode, 2);
    assert.match(bad.message, /unbalanced/);
    assert.equal(seen.length, 0, 'no request before the usage checks');
  } finally {
    setHttpGet(restore);
  }
  assert.equal(checkUserJql('status = "To Do"').ok, true);
  assert.equal(checkUserJql('a\nb').ok, false);
});

test('Jira Cloud: /search answers 410, the fetch pages /search/jql by nextPageToken; total is unknown', async () => {
  const fx = bigger(150);
  const seen: string[] = [];
  const r = await fetchWith(fx, {}, seen, { cloudSearch: true });
  assert.equal(r.exitCode, 0, r.message);
  const jqlPages = seen.filter((u) => u.includes('/rest/api/2/search/jql'));
  assert.equal(jqlPages.length, 2);
  assert.equal(new URL(jqlPages[1]).searchParams.get('nextPageToken'), '100');
  const s = loadSamples('SHOP')!;
  assert.equal(Object.keys(s.issues).length, 164);
  assert.equal(s.scopes['project:SHOP'].total, null);
});

test('redaction and caps: a token and a hidden character in a description are not stored; a long description is cut; the Jira token is in no file', async () => {
  const fx = loadFixture();
  const leak = 'ghp_' + 'B'.repeat(36);
  const i = fx.issues.find((x) => x.key === 'SHOP-42')!;
  i.fields = { ...i.fields, description: `It fires twice. token ${leak} here​.` };
  const j = fx.issues.find((x) => x.key === 'SHOP-43')!;
  j.fields = { ...j.fields, description: 'x'.repeat(30000) };
  const r = await fetchWith(fx, {});
  assert.equal(r.exitCode, 0, r.message);
  const s = loadSamples('SHOP')!;
  assert.match(s.issues['SHOP-42'].description, /\[REDACTED\]/);
  assert.ok(!s.issues['SHOP-42'].description.includes('​'));
  assert.equal(s.issues['SHOP-43'].description.length, 20000);
  assert.equal(s.issues['SHOP-43'].descriptionTruncated, true);
  for (const f of walk(h.harnessHome)) {
    const t = fs.readFileSync(f, 'utf8');
    assert.ok(!t.includes(leak) && !t.includes(TOKEN), f);
  }
});

test('refusals: a redirect to another host, a 400 for the JQL, another project\'s keys, another Jira\'s cache, --max out of range', async () => {
  const fx = loadFixture();
  // redirect on the search: not followed, nothing cached
  let seen: string[] = [];
  let r = await fetchWith(fx, {}, seen, { answer: (u: URL) => (u.pathname.startsWith('/rest/api/2/search') ? { status: 302, headers: { location: 'https://evil.example/x' } } : undefined) });
  assert.equal(r.exitCode, 1);
  assert.match(r.message, /redirect to another host; refused/);
  assert.ok(!seen.some((u) => u.includes('evil.example')));
  assert.equal(loadSamples('SHOP'), null);
  // 400: the harness-built JQL is named
  r = await fetchWith(fx, { scope: 'epic', key: 'SHOP-40' }, [], { answer: (u: URL) => (u.pathname === '/rest/api/2/search' ? { status: 400, body: { errorMessages: ['SECRET-BODY'] } } : undefined) });
  assert.equal(r.exitCode, 1);
  assert.match(r.message, /did not accept the JQL the harness built: project = SHOP AND \(issue = SHOP-40/);
  assert.ok(!r.message.includes('SECRET-BODY'));
  r = await fetchWith(fx, { scope: 'jql', key: undefined, jql: 'labels = x' }, [], { answer: (u: URL) => (u.pathname === '/rest/api/2/search' ? { status: 400 } : undefined) });
  assert.match(r.message, /check --jql/);
  // an issue of another project in the answer is skipped and counted
  const other: RawIssue = { ...fx.issues[0], key: 'HR-12', id: '1' };
  const bad: RawIssue = { ...fx.issues[0], key: 'SHOP-1/../x', id: '2' };
  r = await fetchWith({ ...fx, issues: [...fx.issues, other, bad] }, {});
  assert.equal(r.exitCode, 0, r.message);
  assert.match(r.message, /2 skipped \(not SHOP issues\)/);
  assert.equal(loadSamples('SHOP')!.issues['HR-12'], undefined);
  // a cache from another Jira: refused without --full; with --full the old folder is kept beside it
  const cur = loadSamples('SHOP')!;
  fs.writeFileSync(path.join(jiraDir('SHOP'), 'samples.json'), JSON.stringify({ ...cur, baseUrl: 'https://old-jira.example.test' }));
  fs.mkdirSync(path.join(jiraDir('SHOP'), 'understanding'), { recursive: true });
  fs.writeFileSync(path.join(jiraDir('SHOP'), 'understanding', 'notes.txt'), 'my notes\n');
  seen = [];
  r = await fetchWith(fx, {}, seen);
  assert.equal(r.exitCode, 2);
  assert.match(r.message, /pass --full/);
  assert.equal(seen.length, 0);
  r = await fetchWith(fx, { full: true });
  assert.equal(r.exitCode, 0, r.message);
  const old = fs.readdirSync(path.join(h.harnessHome, 'jira')).find((n) => n.startsWith('SHOP.old-'))!;
  assert.equal(fs.readFileSync(path.join(h.harnessHome, 'jira', old, 'understanding', 'notes.txt'), 'utf8'), 'my notes\n');
  assert.equal(loadSamples('SHOP')!.baseUrl, BASE);
  for (const max of [0, 5001, 1.5]) {
    const m = await fetchWith(fx, { max });
    assert.equal(m.exitCode, 2, String(max));
  }
});

test('the seed ticket is read by key when the window missed it', async () => {
  const fx = loadFixture();
  const seen: string[] = [];
  const r = await fetchWith(fx, { key: 'SHOP-14', max: 3 }, seen);
  assert.equal(r.exitCode, 0, r.message);
  assert.ok(seen.some((u) => new URL(u).pathname === '/rest/api/2/issue/SHOP-14'));
  assert.ok(loadSamples('SHOP')!.issues['SHOP-14']);
});

test('the command: exactly one scope, --scope epic reads its key from the next word; the jira.fetch event carries the scope word and counts only', async () => {
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: CFG }));
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  delete process.env.HARNESS_NO_INSTRUMENT;
  const fx = loadFixture();
  const restore = setHttpGet(jiraMock(fx, []));
  try {
    let r = await capture(() => jiraMain(['fetch']));
    assert.equal(r.code, 2);
    assert.match(r.stderr, /exactly one of --from <KEY>/);
    r = await capture(() => jiraMain(['fetch', '--from', 'SHOP-102', '--scope', 'mine']));
    assert.equal(r.code, 2);
    r = await capture(() => jiraMain(['fetch', '--scope', 'epic', 'SHOP-40', '--json']));
    assert.equal(r.code, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.scope, 'epic');
    assert.equal(loadSamples('SHOP')!.scopes['epic:SHOP-40'].seed, 'SHOP-40');
    r = await capture(() => jiraMain(['fetch', '--from', 'SHOP-102', '--since']));
    assert.equal(r.code, 0, r.stderr);
    const events = fs.readFileSync(path.join(logsDir(), 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === 'jira.fetch');
    assert.equal(events.length, 2);
    for (const e of events) {
      assert.deepEqual(Object.keys(e.ids), ['scope']);
      assert.ok(['epic', 'project'].includes(e.ids.scope));
      assert.equal(typeof e.counts.issues, 'number');
    }
    const raw = fs.readFileSync(path.join(logsDir(), 'events.jsonl'), 'utf8');
    for (const word of ['SHOP-40', 'Low-stock', 'Alice', 'Falcon']) assert.ok(!raw.includes(word), word);
  } finally {
    setHttpGet(restore);
    process.env.HARNESS_NO_INSTRUMENT = '1';
    delete process.env.HARNESS_JIRA_TOKEN;
  }
});

test('the reopened signal: a ticket the harness worked, done, back to not done within 30 days, is one correction event (no task, no text, once per key); one resolved long ago is not', async () => {
  const { buildBrief, saveBrief } = await import('../../../src/intake/brief');
  const { sha256 } = await import('../../../src/lib/hash');
  const b41 = buildBrief('h1. Threshold per product\n\nh2. Description\nPer product.\n\nh2. Acceptance Criteria\n# GET /thresholds returns 200\n', { config: { repos: [] }, noScout: true, jiraKey: 'SHOP-41' });
  saveBrief(b41);
  const b13 = buildBrief('h1. Card payments\n\nh2. Description\nCards.\n\nh2. Acceptance Criteria\n# GET /payments returns 200\n', { config: { repos: [] }, noScout: true, jiraKey: 'SHOP-13' });
  saveBrief(b13);
  const fx = loadFixture();
  await fetchWith(fx, { now: new Date('2026-10-20T12:00:00Z') });
  for (const k of ['SHOP-41', 'SHOP-13']) {
    const i = fx.issues.find((x) => x.key === k)!;
    i.fields = { ...i.fields, status: { name: 'Reopened', statusCategory: { key: 'indeterminate' } }, updated: '2026-10-28T09:00:00.000+0200' };
  }
  delete process.env.HARNESS_NO_INSTRUMENT;
  try {
    const r = await fetchWith(fx, { since: true, now: new Date('2026-10-21T12:00:00Z') });
    assert.equal(r.exitCode, 0, r.message);
    assert.match(r.message, /Signals: 1 ticket the harness worked was reopened \(recorded for the learning loop\): SHOP-41/);
    assert.equal((r.json.counts as { signals: number }).signals, 1);
    await fetchWith(fx, { since: true, now: new Date('2026-10-22T12:00:00Z') });
    const ev = fs.readFileSync(path.join(logsDir(), 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === 'correction');
    assert.equal(ev.length, 1);
    assert.equal(ev[0].class, 'reopened');
    assert.equal(ev[0].task, undefined, 'a derived event carries no top-level task');
    assert.deepEqual(ev[0].ids, { source: 'jira', ticket: sha256(b41.id), reason: 'reopened' });
    assert.ok(!JSON.stringify(ev[0]).includes('SHOP-41') && !JSON.stringify(ev[0]).includes('Threshold'));
    const sig = JSON.parse(fs.readFileSync(path.join(jiraDir('SHOP'), 'signals.json'), 'utf8'));
    assert.deepEqual(sig.signals.map((s: { key: string; brief: string }) => [s.key, s.brief]), [['SHOP-41', b41.id]]);
  } finally {
    process.env.HARNESS_NO_INSTRUMENT = '1';
    fs.rmSync(path.join(h.harnessHome, 'briefs'), { recursive: true, force: true });
    fs.rmSync(path.join(logsDir(), 'events.jsonl'), { force: true });
  }
});

test('a first run cut at --max prints the command that fetches the older tickets (--full), and running it does (F08, F22)', async () => {
  const fx = bigger(30);
  const r = await fetchWith(fx, { since: true, max: 10 });
  assert.equal(r.exitCode, 0, r.message);
  assert.match(r.message, /Fetched 10 of 44 tickets \(newest first\); the 34 older tickets are not in the cache; to read every ticket of the project: harness jira fetch --from SHOP-102 --all$/m);
  assert.equal(r.json.continue, 'harness jira fetch --from SHOP-102 --all');
  assert.equal(Object.keys(loadSamples('SHOP')!.issues).length, 10);
  // the old advice (a larger --max alone) only copies what changed since: the printed command is the one that works
  const seen: string[] = [];
  const c = await fetchWith(fx, { full: true, max: 44 }, seen);
  assert.equal(c.exitCode, 0, c.message);
  assert.equal(searches(seen)[0].searchParams.get('jql'), 'project = SHOP ORDER BY updated DESC');
  assert.equal(Object.keys(loadSamples('SHOP')!.issues).length, 44);
  assert.doesNotMatch(c.message, /continue:/);
  // Cloud's /search/jql gives no total: the most one run takes
  fs.rmSync(path.join(h.harnessHome, 'jira'), { recursive: true, force: true });
  const cloud = await fetchWith(fx, { max: 10 }, [], { cloudSearch: true });
  assert.match(cloud.message, /Fetched 10 tickets \(newest first\); the older tickets are not in the cache; to read every ticket of the project: harness jira fetch --from SHOP-102 --all$/m);
});

test('--all walks every ticket of the scope oldest first in one run (no cap), sets the watermark, and says it is complete; a later --since run is incremental; --all with --since <date> is refused', async () => {
  const fx = bigger(236);
  const seen: string[] = [];
  const r = await fetchWith(fx, { all: true }, seen);
  assert.equal(r.exitCode, 0, r.message);
  const s = searches(seen);
  assert.equal(s.length, 3);
  assert.equal(s[0].searchParams.get('jql'), 'project = SHOP AND updated >= "1970-01-01 00:00" ORDER BY created ASC, key ASC', 'a walk pages by creation time: an update during it cannot shift the window');
  assert.deepEqual(s.map((u) => u.searchParams.get('startAt')), ['0', '100', '200']);
  assert.match(r.message, /Fetched SHOP \(every ticket of the scope, oldest first\): 250 tickets \(3 pages\)/);
  assert.match(r.message, /Complete: every ticket of the scope is in the cache \(250 in Jira\); later runs with --since copy only what changed\./);
  assert.doesNotMatch(r.message, /continue:/);
  assert.equal(r.json.complete, true);
  const cache = loadSamples('SHOP')!;
  assert.equal(Object.keys(cache.issues).length, 250);
  assert.ok(cache.scopes['project:SHOP'].watermark, 'the watermark is set by a complete walk');
  assert.equal(cache.scopes['project:SHOP'].resume, undefined);
  // the next plain run is incremental from the watermark
  const seen2: string[] = [];
  const inc = await fetchWith(fx, { since: true }, seen2);
  assert.equal(inc.exitCode, 0, inc.message);
  assert.match(searches(seen2)[0].searchParams.get('jql')!, /^project = SHOP AND updated >= "20\d\d-/);
  const bad = await fetchWith(fx, { all: true, since: '2026-01-01' });
  assert.equal(bad.exitCode, 2);
  assert.match(bad.message, /--all reads every ticket of the scope; it does not combine with --since/);
});

test('--all cut by --max keeps its place and prints the --all command that continues; the continued run finishes the walk and nothing is read twice into the cache', async () => {
  const fx = bigger(236);
  const r = await fetchWith(fx, { all: true, max: 150 });
  assert.equal(r.exitCode, 0, r.message);
  assert.match(r.message, /Fetched 150 of 250 \(stopped at --max 150\); continue: harness jira fetch --from SHOP-102 --all$/m);
  assert.equal(r.json.continue, 'harness jira fetch --from SHOP-102 --all');
  const mid = loadSamples('SHOP')!.scopes['project:SHOP'];
  assert.equal(mid.watermark, null, 'a cut walk leaves no watermark');
  assert.deepEqual([mid.resume?.from, mid.resume?.startAt], ['1970-01-01 00:00', 150]);
  // a --since run in between (the brief's own run: line) neither continues the walk nor drops its place
  const seenB: string[] = [];
  const between = await fetchWith(fx, { since: true }, seenB);
  assert.equal(between.exitCode, 0, between.message);
  assert.equal(searches(seenB)[0].searchParams.get('startAt'), '0', 'a --since run does not continue the walk');
  assert.doesNotMatch(searches(seenB)[0].searchParams.get('jql')!, /1970-01-01/, 'nor does it start from the epoch');
  assert.deepEqual(loadSamples('SHOP')!.scopes['project:SHOP'].resume, mid.resume, 'the walk keeps its place');
  // a plain --since run does not continue a cut --all walk (it would start from the epoch); --all does
  const seen: string[] = [];
  const c = await fetchWith(fx, { all: true }, seen);
  assert.equal(c.exitCode, 0, c.message);
  const s = searches(seen);
  assert.equal(s[0].searchParams.get('startAt'), String(150 - 20), 'continues 20 before where it stopped (the overlap)');
  assert.match(c.message, /Complete: every ticket of the scope is in the cache/);
  assert.equal(Object.keys(loadSamples('SHOP')!.issues).length, 250);
  assert.ok(loadSamples('SHOP')!.scopes['project:SHOP'].watermark);
});

test('a run cut at the most one run takes says the older tickets stay out, with no command that cannot help (F08, F22)', async () => {
  const fx = bigger(4990);
  const r = await fetchWith(fx, { max: 5000 });
  assert.equal(r.exitCode, 0, r.message);
  assert.match(r.message, /Fetched 5000 of 5004 tickets \(newest first\); the 4 older tickets are not in the cache; to read every ticket of the project: harness jira fetch --from SHOP-102 --all$/m);
  assert.doesNotMatch(r.message, /raise --max/);
  assert.equal(r.json.continue, 'harness jira fetch --from SHOP-102 --all');
});

test('a fetch from a ticket that has a brief ends by pointing back to the brief, whose Epic block names the next step (F46)', async () => {
  const { buildBrief, saveBrief } = await import('../../../src/intake/brief');
  const b = buildBrief('h1. Low-stock endpoint\n\nh2. Description\nStaff need to see low stock.\n\nh2. Acceptance Criteria\n# GET /products/low-stock returns 200\n', { config: { repos: [] }, noScout: true, jiraKey: 'SHOP-102' });
  saveBrief(b);
  try {
    const r = await fetchWith(loadFixture(), { since: true });
    assert.equal(r.exitCode, 0, r.message);
    assert.match(r.message, new RegExp(`Next: harness jira practice, harness jira map, then harness intake show ${b.id} \\(its Epic block names the next step\\)$`));
    // no brief for the key: the plain next line
    const other = await fetchWith(loadFixture(), { key: 'SHOP-41', since: true });
    assert.match(other.message, /Next: harness jira practice, then harness jira map$/);
  } finally {
    fs.rmSync(path.join(h.harnessHome, 'briefs'), { recursive: true, force: true });
  }
});

test('createmeta that lists no issue types is said in the fetch, and the --since refresh the draft prints reads it again (F09)', async () => {
  const fx = loadFixture();
  const empty = (u: URL) => (u.pathname === '/rest/api/2/issue/createmeta' ? { status: 200, body: { projects: [] } } : undefined);
  const r = await fetchWith(fx, {}, [], { answer: empty });
  assert.equal(r.exitCode, 0, r.message);
  assert.match(r.message, /Jira listed no issue types of SHOP/);
  const f = loadFields('SHOP')!;
  assert.equal(f.partial, undefined);
  assert.equal(f.issueTypes.length, 0);
  // the refresh `jira draft` prints for a catalogue without field rules: it must read createmeta again
  const seen: string[] = [];
  const r2 = await fetchWith(fx, { since: true }, seen);
  assert.equal(r2.exitCode, 0, r2.message);
  assert.ok(seen.some((u) => u.includes('/rest/api/2/issue/createmeta')), 'createmeta was read again');
  assert.deepEqual(loadFields('SHOP')!.issueTypes.map((t) => t.name).sort(), ['Bug', 'Epic', 'Story', 'Sub-task', 'Task']);
  assert.doesNotMatch(r2.message, /listed no issue types/);
});

test('--all checkpoints the cache every 10 pages: a run that dies mid-walk leaves its place, and the next --all continues from it instead of the epoch', async () => {
  const fx = bigger(1286);
  const seen: string[] = [];
  // page 13 (startAt 1200) fails as a connection would: the run ends with an error after the page-10 checkpoint
  const died = await fetchWith(fx, { all: true, max: 5000 }, seen, { answer: (u: URL) => (u.pathname.endsWith('/search') && u.searchParams.get('startAt') === '1200' ? { status: 500, body: '' } : undefined) });
  assert.equal(died.exitCode, 1, died.message);
  const mid = loadSamples('SHOP')!;
  assert.equal(Object.keys(mid.issues).length, 1000, 'the checkpoint holds the first ten pages');
  assert.deepEqual([mid.scopes['project:SHOP'].resume?.from, mid.scopes['project:SHOP'].resume?.startAt, mid.scopes['project:SHOP'].watermark], ['1970-01-01 00:00', 1000, null]);
  const seen2: string[] = [];
  const cont = await fetchWith(fx, { all: true, max: 5000 }, seen2);
  assert.equal(cont.exitCode, 0, cont.message);
  assert.equal(searches(seen2)[0].searchParams.get('startAt'), '980', 'continues from the checkpoint (less the overlap), not the epoch');
  assert.match(cont.message, /Complete: every ticket of the scope is in the cache \(1300 in Jira\)/);
  assert.equal(Object.keys(loadSamples('SHOP')!.issues).length, 1300);
});
