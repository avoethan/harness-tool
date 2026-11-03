/**
 * `harness jira draft`, `jira draft --check` and `jira create --draft` through the CLI (HTTP mocked,
 * never the network): defaults from the brief, the notes, the config and the practice, with hints;
 * which ticket a draft is about (D8, H2); an unedited skeleton replaced, an edited one kept; the
 * check's rewrite confined to the inbox; the payload shown before and with --yes (R1), the created
 * record and the second create refused; refusals; counts-only events.
 */
import { test, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as jiraMain } from '../../../src/commands/jira';
import { setHttpGet, setHttpPost, type HttpPost } from '../../../src/commands/reviews';
import { buildBrief, saveBrief, setCurrentTask, type BriefJira } from '../../../src/intake/brief';
import { runPractice } from '../../../src/jira/practice';
import { loadFields, loadSamples, notesPath, saveFields, saveSamples } from '../../../src/jira/cache';
import { defaultConfig, repoIdFor, saveConfig } from '../../../src/lib/config';
import { sha256 } from '../../../src/lib/hash';
import { inboxHome, logsDir } from '../../../src/lib/paths';
import { capture } from '../commands/capture';
import { gitRepo, tempHome, type TempHome } from '../lifecycle/helpers';
import { BASE, cacheFixture, TOKEN } from './fixture';

let h: TempHome;
let gets = 0;
const posts: Array<{ url: string; body: unknown }> = [];

before(async () => {
  h = tempHome('harness-jira-draft-');
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: { baseUrl: BASE, project: 'SHOP' } }));
  await cacheFixture();
  runPractice('SHOP');
  setHttpGet(async () => {
    gets++;
    throw new Error('network disabled in tests');
  });
  setHttpPost(async () => {
    throw new Error('network disabled in tests');
  });
});
after(() => h.cleanup());
beforeEach(() => {
  fs.rmSync(path.join(inboxHome(), 'drafts'), { recursive: true, force: true });
  posts.length = 0;
});

const drafts = () => path.join(inboxHome(), 'drafts');

const META: BriefJira = { key: 'SHOP-102', project: 'SHOP', type: 'Story', status: 'In Progress', statusCategory: 'indeterminate', epic: { key: 'SHOP-40' }, team: { id: '7', name: 'Falcon' }, components: ['Web'], fixVersions: ['v2.3'], labels: [], readAt: '2026-10-28T10:00:00.000Z' };

function brief(jiraKey: string | undefined, jira: BriefJira | undefined, title = 'Low-stock endpoint') {
  const b = buildBrief(`h1. ${title}\n\nh2. Description\nStaff need to see low stock.\n\nh2. Acceptance Criteria\n# GET /products/low-stock returns 200\n`, { config: { repos: [] }, noScout: true, ...(jiraKey ? { jiraKey } : {}), ...(jira ? { jira } : {}) });
  saveBrief(b);
  return b;
}

/** Fill a skeleton: a summary and a real body. */
function fill(file: string, body = 'h2. Description\nThe stock list is slow.\n\nh2. Acceptance Criteria\n# p95 under 200 ms\n'): void {
  const t = fs.readFileSync(file, 'utf8');
  const head = t.slice(0, t.indexOf('\n\n')).replace(/^Summary: .*$/m, 'Summary: Cache the stock list');
  fs.writeFileSync(file, `${head}\n\n${body}`);
}

function postMock(answer: (url: string) => { status: number; body: unknown }): HttpPost {
  return async (url, _headers, body) => {
    posts.push({ url, body: JSON.parse(body) });
    const a = answer(url);
    return { status: a.status, headers: {}, body: JSON.stringify(a.body) };
  };
}

test('jira draft --for SHOP-102: defaults from the brief and the practice, hints with the allowed values and the epics, Links relate the ticket; a second run replaces the unedited skeleton; an edited one is kept and a new number used', async () => {
  brief('SHOP-102', META);
  const r = await capture(() => jiraMain(['draft', '--for', 'SHOP-102']));
  assert.equal(r.code, 0, r.stderr);
  const file = path.join(drafts(), 'shop-102-followup-1.ticket.txt');
  assert.match(r.stdout, new RegExp(`Wrote ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(a ticket draft for SHOP\\)`));
  assert.match(r.stdout, /Defaults: Project SHOP \(the ticket SHOP-102\); Type Story \(practice: 43% of tickets\); Epic SHOP-40 \(the brief\); Components Web \(the brief\); Team Falcon \(the brief\); Priority Medium \(practice: 86% of tickets\); Links relates SHOP-102 \(the ticket named with --for\)/);
  assert.match(r.stdout, /Next: fill the Summary and the body, then run: harness jira draft --check "/);
  const t = fs.readFileSync(file, 'utf8');
  for (const line of ['Project: SHOP', 'Type: Story', 'Summary: <one line: what the ticket asks for>', 'Epic: SHOP-40', 'Components: Web', 'Fix versions: (unset)', 'Assignee: (unassigned)', 'Team: Falcon', 'Sprint: (backlog)', 'Priority: Medium', 'Links: relates SHOP-102']) assert.match(t, new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'), line);
  assert.match(t, /^\/\/ allowed: Web, API, Infra; filled in 86% of SHOP tickets$/m);
  assert.match(t, /^\/\/ the current ticket's fix version: v2\.3/m);
  assert.match(t, /^\/\/ epics: SHOP-40 Low-stock alerts \(In Progress\); SHOP-12 Payments \(Done\)$/m);
  assert.match(t, /\n\nh2\. Description\n<why this is needed/);
  // the same command again: the unedited skeleton is replaced, not a -2
  const again = await capture(() => jiraMain(['draft', '--for', 'SHOP-102']));
  assert.match(again.stdout, /Replaced the unedited skeleton .*shop-102-followup-1\.ticket\.txt/);
  assert.ok(!fs.existsSync(path.join(drafts(), 'shop-102-followup-2.ticket.txt')));
  fill(file);
  const third = await capture(() => jiraMain(['draft', '--for', 'SHOP-102']));
  assert.match(third.stdout, /Wrote .*shop-102-followup-2\.ticket\.txt/);
  assert.match(third.stdout, /An uncreated draft for SHOP-102 already exists: .*shop-102-followup-1\.ticket\.txt/);
  assert.match(fs.readFileSync(file, 'utf8'), /Summary: Cache the stock list/, 'the edited draft is kept');
  // --name, and the names the guard would read as a user-only verb
  const named = await capture(() => jiraMain(['draft', '--for', 'SHOP-102', '--name', 'stock-cache', '--summary', 'Cache the stock list']));
  assert.equal(named.code, 0, named.stderr);
  assert.match(fs.readFileSync(path.join(drafts(), 'stock-cache.ticket.txt'), 'utf8'), /^Summary: Cache the stock list$/m);
  fill(path.join(drafts(), 'stock-cache.ticket.txt'));
  assert.equal((await capture(() => jiraMain(['draft', '--name', 'stock-cache']))).code, 1, 'an edited named draft is never overwritten');
  for (const bad of ['create', 'Bad Name', 'x/../y']) assert.equal((await capture(() => jiraMain(['draft', '--name', bad]))).code, 2, bad);
  for (const bad of [['--for', 'shop-1'], ['--epic', 'nope'], ['--project', 'shop'], ['--for', 'SHOP-1', '--task', 't-1']]) assert.equal((await capture(() => jiraMain(['draft', ...bad]))).code, 2, bad.join(' '));
  assert.equal(gets, 0, 'no network');
});

test('which ticket: --task beats the current task; a current brief without a Jira key ends the search (no guessed link); the newest Jira brief is only a guess, said so and not a value; the user\'s note defaults come first', async () => {
  const repo = gitRepo(path.join(h.workspace, `app-${Date.now()}`));
  const other = brief('SHOP-77', { ...META, key: 'SHOP-77', epic: { key: 'SHOP-12' } }, 'Footer links');
  const pasted = brief(undefined, undefined, 'A pasted ticket');
  setCurrentTask(repoIdFor(repo), pasted.id);
  let r = await capture(() => jiraMain(['draft', '--repo', repo, '--json']));
  assert.equal(r.code, 0, r.stderr);
  let j = JSON.parse(r.stdout);
  assert.equal(j.source, 'current');
  let t = fs.readFileSync(j.file, 'utf8');
  assert.match(t, /^Links: \(unset\)$/m);
  assert.match(t, /^Epic: \(unset\)$/m);
  assert.match(t, /^Project: SHOP$/m);
  r = await capture(() => jiraMain(['draft', '--task', other.id, '--repo', repo, '--json']));
  j = JSON.parse(r.stdout);
  assert.equal(j.source, 'brief');
  assert.match(fs.readFileSync(j.file, 'utf8'), /^Epic: SHOP-12$/m);
  // no current task anywhere: the newest Jira brief, as a hint only
  fs.rmSync(path.join(h.harnessHome, 'runs'), { recursive: true, force: true });
  r = await capture(() => jiraMain(['draft', '--repo', repo]));
  assert.match(r.stdout, /Related ticket guessed from the newest Jira brief \(SHOP-\d+, t-[0-9a-f]+\); pass --for <KEY> if this ticket is about something else/);
  t = fs.readFileSync(path.join(drafts(), fs.readdirSync(drafts()).filter((f) => f.endsWith('.ticket.txt')).sort().pop()!), 'utf8');
  assert.match(t, /^Links: \(unset\)$/m);
  assert.match(t, /^\/\/ related ticket guessed from the newest Jira brief: relates SHOP-\d+$/m);
  // the user's notes win over the brief and the practice
  fs.mkdirSync(path.dirname(notesPath('SHOP')), { recursive: true });
  fs.writeFileSync(notesPath('SHOP'), '# notes\nDefault Priority: High\nDefault Components: API\n');
  r = await capture(() => jiraMain(['draft', '--task', other.id, '--json']));
  t = fs.readFileSync(JSON.parse(r.stdout).file, 'utf8');
  assert.match(t, /^Priority: High$/m);
  assert.match(t, /^Components: API$/m);
  fs.rmSync(notesPath('SHOP'));
});

test('no brief and no cache for the project: Project from jira.project, Type Story, the rest unset, the absence hint and the refresh to run first', async () => {
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: { baseUrl: BASE, project: 'NEWP' } }));
  try {
    const r = await capture(() => jiraMain(['draft', '--project', 'NEWP', '--json']));
    assert.equal(r.code, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    const t = fs.readFileSync(j.file, 'utf8');
    assert.match(t, /^Project: NEWP$/m);
    assert.match(t, /^Type: Story$/m);
    assert.match(t, /^\/\/ no field catalogue for NEWP yet: values are not checked offline/m);
    const text = await capture(() => jiraMain(['draft', '--project', 'NEWP']));
    assert.match(text.stdout, /The Jira cache for NEWP is missing: run harness jira fetch --from <a NEWP ticket key> --since, then harness jira draft again \(it replaces this unedited skeleton\)/);
  } finally {
    saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: { baseUrl: BASE, project: 'SHOP' } }));
  }
});

test('a partial field catalogue (intake wrote it, no createmeta) is not a full one: the draft says the rules are not fetched and names the refresh, and the check notes that the type and required fields were not checked (F09)', async () => {
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: { baseUrl: BASE, project: 'PART' } }));
  try {
    saveFields({ ...loadFields('SHOP')!, project: 'PART', partial: true, issueTypes: [] });
    const r = await capture(() => jiraMain(['draft', '--project', 'PART', '--json']));
    assert.equal(r.code, 0, r.stderr);
    const file = JSON.parse(r.stdout).file as string;
    assert.match(fs.readFileSync(file, 'utf8'), /^\/\/ the field rules of PART are not fetched yet: the type, required fields and allowed values are\n\/\/ not checked offline; refresh with: harness jira fetch --from <a PART ticket key> --since$/m);
    const text = await capture(() => jiraMain(['draft', '--project', 'PART']));
    assert.match(text.stdout, /The Jira cache for PART is missing: run harness jira fetch --from <a PART ticket key> --since, then harness jira draft again/);
    // tickets cached, createmeta still missing (it failed during the fetch)
    const s = loadSamples('SHOP')!;
    saveSamples({ ...s, project: 'PART', issues: {} });
    const again = await capture(() => jiraMain(['draft', '--project', 'PART']));
    assert.match(again.stdout, /The Jira cache for PART is without its field rules: run harness jira fetch --from <a PART ticket key> --since, then harness jira draft again/);
    // the check: no type check ran, and it says so with the refresh
    fs.writeFileSync(file, 'Project: PART\nType: Storyy\nSummary: Cache the stock list\n\nh2. Description\nIt is slow.\n');
    const c = await capture(() => jiraMain(['draft', '--check', file]));
    assert.equal(c.code, 0, c.stdout);
    assert.match(c.stdout, /note: the field rules of PART are not fetched yet: the type, required fields and allowed values are not checked offline \(Jira checks them on create\); fetch them with: harness jira fetch --from <a PART ticket key> --since/);
  } finally {
    saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: { baseUrl: BASE, project: 'SHOP' } }));
  }
});

test('draft --check: Markdown converted and the inbox file rewritten (header kept), the lines named, the create command printed; errors exit 1 with the allowed values; outside the inbox nothing is rewritten; a link, a wrong suffix, a large file exit 2', async () => {
  brief('SHOP-102', META);
  await capture(() => jiraMain(['draft', '--for', 'SHOP-102']));
  const file = path.join(drafts(), 'shop-102-followup-1.ticket.txt');
  fill(file, '## Description\nThe list is **slow**; see `getStock()`.\n\n## Acceptance Criteria\n1. p95 under 200 ms\n2. cached for a minute\n');
  const head = fs.readFileSync(file, 'utf8').split('\n\n')[0];
  const r = await capture(() => jiraMain(['draft', '--check', file]));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /rewrote .*: 5 lines converted to Jira wiki markup/);
  assert.match(r.stdout, /line \d+: The list is \*\*slow\*\*; see `getStock\(\)`\. -> The list is \*slow\*; see \{\{getStock\(\)\}\}\./);
  assert.match(r.stdout, new RegExp(`Draft OK\\. Next: harness jira create --draft "${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" --yes`));
  const after = fs.readFileSync(file, 'utf8');
  assert.equal(after.split('\n\n')[0], head);
  assert.match(after, /\n\nh2\. Description\nThe list is \*slow\*; see \{\{getStock\(\)\}\}\.\n\nh2\. Acceptance Criteria\n# p95 under 200 ms\n# cached for a minute\n$/);
  // an error: exit 1, the allowed list and the refresh
  fs.writeFileSync(file, after.replace('Components: Web', 'Components: invntory'));
  const bad = await capture(() => jiraMain(['draft', '--check', file]));
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /error: Components: "invntory" is not one of: Web, API, Infra; refresh the field rules with: harness jira fetch --from SHOP-102 --since/);
  assert.match(bad.stdout, /1 error: fix them in the file and check again/);
  // outside the inbox: validated, the converted body printed, nothing written
  const outside = path.join(h.root, 'x.ticket.txt');
  fs.writeFileSync(outside, `Project: SHOP\nSummary: x\n\nh2. Description\nIt is **slow**.\n`);
  const o = await capture(() => jiraMain(['draft', '--check', outside]));
  assert.equal(o.code, 0, o.stdout);
  assert.match(o.stdout, /1 line would convert to Jira wiki markup; the file is outside .*drafts, so it is not rewritten/);
  assert.match(o.stdout, /The body as it will be sent:\n {2}h2\. Description\n {2}It is \*slow\*\./);
  assert.equal(fs.readFileSync(outside, 'utf8'), `Project: SHOP\nSummary: x\n\nh2. Description\nIt is **slow**.\n`);
  // refusals before reading
  const link = path.join(drafts(), 'link.ticket.txt');
  fs.symlinkSync(outside, link);
  const big = path.join(drafts(), 'big.ticket.txt');
  fs.writeFileSync(big, 'x'.repeat(300 * 1024));
  for (const f of [link, path.join(drafts(), 'x.txt'), big, path.join(drafts(), 'missing.ticket.txt')]) assert.equal((await capture(() => jiraMain(['draft', '--check', f]))).code, 2, f);
  assert.equal((await capture(() => jiraMain(['draft', '--check']))).code, 2);
  assert.equal(gets, 0, 'no network');
});

test('draft --check: a separator line of spaces or a tab still ends the header; the rewrite keeps the header and the converted body once (F05)', async () => {
  fs.mkdirSync(drafts(), { recursive: true });
  const header = 'Project: SHOP\nType: Task\nSummary: Cache the stock list';
  for (const [sep, body, sent] of [
    [' ', '## Description\nFirst paragraph with **bold**.\n\nSecond paragraph with `code`.\n', 'First paragraph with *bold*.\n\nSecond paragraph with {{code}}.'],
    ['\t', '## Description\nOne paragraph with **bold**.\n', 'One paragraph with *bold*.'],
  ] as const) {
    const file = path.join(drafts(), 'sep.ticket.txt');
    fs.writeFileSync(file, `${header}\n${sep}\n${body}`);
    const r = await capture(() => jiraMain(['draft', '--check', file]));
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /rewrote .*converted to Jira wiki markup/);
    assert.equal(fs.readFileSync(file, 'utf8'), `${header}\n\nh2. Description\n${sent}\n`);
    const again = await capture(() => jiraMain(['create', '--draft', file, '--json']));
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal(JSON.parse(again.stdout).requests[0].body.fields.description, sent);
  }
});

test('create --draft: without --yes it shows the fields and sends nothing; --yes shows the same block, posts it, links, records the key beside the draft and in the harness home; a second --yes is refused; the dry run of a created draft says so', async () => {
  brief('SHOP-102', META);
  await capture(() => jiraMain(['draft', '--for', 'SHOP-102']));
  const file = path.join(drafts(), 'shop-102-followup-1.ticket.txt');
  fill(file);
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  const restore = setHttpPost(postMock((url) => (url.endsWith('/rest/api/2/issue') ? { status: 201, body: { id: '10310', key: 'SHOP-310' } } : { status: 201, body: {} })));
  try {
    const dry = await capture(() => jiraMain(['create', '--draft', file, '--json']));
    assert.equal(dry.code, 0, dry.stdout + dry.stderr);
    const j = JSON.parse(dry.stdout);
    assert.equal(j.sent, false);
    const fields = j.requests[0].body.fields;
    assert.deepEqual(fields, { project: { key: 'SHOP' }, issuetype: { id: '10001' }, summary: 'Cache the stock list', description: 'The stock list is slow.\n\nh2. Acceptance Criteria\n# p95 under 200 ms', customfield_10014: 'SHOP-40', components: [{ name: 'Web' }], priority: { name: 'Medium' }, customfield_10030: { id: '7' } });
    assert.equal(posts.length, 0);
    const dry2 = await capture(() => jiraMain(['create', '--draft', file, '--dry-run', '--yes']));
    assert.match(dry2.stdout, /Dry run: nothing was sent\./);
    assert.equal(posts.length, 0);
    const sha = sha256(fs.readFileSync(file));
    const r = await capture(() => jiraMain(['create', '--draft', file, '--yes']));
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Ticket as Jira will receive it \(SHOP, Story\)[\s\S]*fields:\n {2}\{\n {4}"project": \{/);
    assert.match(r.stdout, /Created SHOP-310: https:\/\/jira\.example\.test\/browse\/SHOP-310 \(linked to SHOP-102\)/);
    assert.equal(posts.length, 2);
    assert.equal(posts[0].url, `${BASE}/rest/api/2/issue`);
    assert.deepEqual((posts[0].body as { fields: unknown }).fields, fields);
    assert.deepEqual(posts[1].body, { type: { name: 'Relates' }, inwardIssue: { key: 'SHOP-310' }, outwardIssue: { key: 'SHOP-102' } });
    const rec = JSON.parse(fs.readFileSync(file.replace(/\.ticket\.txt$/, '.ticket.created.json'), 'utf8'));
    assert.equal(rec.key, 'SHOP-310');
    assert.equal(rec.url, 'https://jira.example.test/browse/SHOP-310');
    assert.equal(rec.draftSha256, sha);
    assert.deepEqual(rec.fields, Object.keys(fields));
    assert.ok(!JSON.stringify(rec).includes('Cache the stock list'), 'names only, no values');
    const home = JSON.parse(fs.readFileSync(path.join(h.harnessHome, 'jira', 'SHOP', 'created.json'), 'utf8'));
    assert.deepEqual(home.entries.map((e: { key: string; draftSha256: string }) => [e.key, e.draftSha256]), [['SHOP-310', sha]]);
    // again: refused with --yes, the dry run says it was created
    const second = await capture(() => jiraMain(['create', '--draft', file, '--yes']));
    assert.equal(second.code, 1);
    assert.match(second.stderr, /already created as SHOP-310 .*; nothing was sent/);
    assert.equal(posts.length, 2);
    // edited after the create: still this draft file, still refused (another ticket is another draft, F47)
    const created = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, created.replace('Summary: Cache the stock list', 'Summary: Cache the price list'));
    const edited = await capture(() => jiraMain(['create', '--draft', file, '--yes']));
    assert.equal(edited.code, 1);
    assert.match(edited.stderr, /already created as SHOP-310 .*; nothing was sent\. Remove .* only to create another ticket from this draft/);
    assert.equal(posts.length, 2);
    fs.writeFileSync(file, created);
    const next = await capture(() => jiraMain(['draft', '--for', 'SHOP-102', '--json']));
    assert.equal(JSON.parse(next.stdout).file, path.join(drafts(), 'shop-102-followup-2.ticket.txt'), 'a new draft takes the next free name');
    const look = await capture(() => jiraMain(['create', '--draft', file]));
    assert.equal(look.code, 0);
    assert.match(look.stdout, /^already created as SHOP-310 .*; nothing will be sent\./);
    // the record beside the draft removed (by an agent, say): the harness home still knows the draft
    fs.rmSync(file.replace(/\.ticket\.txt$/, '.ticket.created.json'));
    const third = await capture(() => jiraMain(['create', '--draft', file, '--yes']));
    assert.equal(third.code, 1);
    assert.match(third.stderr, /this draft, as it is now, was already created as SHOP-310/);
  } finally {
    setHttpPost(restore);
    delete process.env.HARNESS_JIRA_TOKEN;
  }
});

test('create --draft: a 201 without a key is recorded as unconfirmed and blocks a second send; refusals: Markdown left, a credential, mixed flags, a missing file; flags win over the header', async () => {
  const file = path.join(drafts(), 'manual.ticket.txt');
  fs.mkdirSync(drafts(), { recursive: true });
  const base = 'Project: SHOP\nType: Story\nSummary: Cache the stock list\nLinks: relates SHOP-41\n\nh2. Description\nIt is slow.\n';
  fs.writeFileSync(file, base);
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  const restore = setHttpPost(postMock(() => ({ status: 201, body: {} })));
  try {
    const r = await capture(() => jiraMain(['create', '--draft', file, '--yes']));
    assert.equal(r.code, 1);
    assert.match(r.stderr, /answered without its key/);
    const rec = JSON.parse(fs.readFileSync(file.replace(/\.ticket\.txt$/, '.ticket.created.json'), 'utf8'));
    assert.equal(rec.key, null);
    assert.equal(rec.unconfirmed, true);
    assert.equal(rec.status, 201);
    const again = await capture(() => jiraMain(['create', '--draft', file, '--yes']));
    assert.match(again.stderr, /accepted by Jira without a key/);
    assert.equal(posts.length, 1);
    // refusals (nothing sent)
    const md = path.join(drafts(), 'md.ticket.txt');
    fs.writeFileSync(md, base.replace('It is slow.', '> a quote\n- [ ] a box'));
    let x = await capture(() => jiraMain(['create', '--draft', md, '--yes']));
    assert.equal(x.code, 1);
    assert.match(x.stderr, /line 7: a Markdown quote[\s\S]*line 8: a Markdown checkbox/);
    assert.match(x.stderr, /Run: harness jira draft --check "/);
    const leak = 'ghp_' + 'Q'.repeat(36);
    const sec = path.join(drafts(), 'sec.ticket.txt');
    fs.writeFileSync(sec, base.replace('It is slow.', `token ${leak}`));
    x = await capture(() => jiraMain(['create', '--draft', sec, '--yes', '--json']));
    assert.equal(x.code, 1);
    assert.ok(!(x.stdout + x.stderr).includes(leak));
    assert.ok(!JSON.parse(x.stdout).requests, 'no payload on an error');
    for (const mixed of [['--title', 'x'], ['--from', 'blocked'], ['--description', 'x']]) assert.equal((await capture(() => jiraMain(['create', '--draft', md, ...mixed]))).code, 2, mixed.join(' '));
    assert.equal((await capture(() => jiraMain(['create', '--draft', path.join(drafts(), 'none.ticket.txt')]))).code, 2);
    assert.equal(posts.length, 1);
    // --project, --type and --key win over the header
    const plain = path.join(drafts(), 'plain.ticket.txt');
    fs.writeFileSync(plain, base);
    const f = await capture(() => jiraMain(['create', '--draft', plain, '--type', 'Task', '--key', 'SHOP-102', '--json']));
    const req = JSON.parse(f.stdout).requests;
    assert.deepEqual(req[0].body.fields.issuetype, { id: '10002' });
    assert.deepEqual(req.slice(1).map((l: { body: { outwardIssue: { key: string } } }) => l.body.outwardIssue.key), ['SHOP-41', 'SHOP-102']);
  } finally {
    setHttpPost(restore);
    delete process.env.HARNESS_JIRA_TOKEN;
  }
});

test('the jira.draft and jira.create events carry outcomes, sources and counts only', async () => {
  delete process.env.HARNESS_NO_INSTRUMENT;
  try {
    brief('SHOP-102', META);
    await capture(() => jiraMain(['draft', '--for', 'SHOP-102']));
    const file = path.join(drafts(), 'shop-102-followup-1.ticket.txt');
    fill(file);
    await capture(() => jiraMain(['draft', '--check', file]));
    await capture(() => jiraMain(['create', '--draft', file]));
    const ev = fs.readFileSync(path.join(logsDir(), 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const d = ev.filter((e) => e.event === 'jira.draft');
    assert.deepEqual(d.map((e) => e.ids), [{ outcome: 'written', source: 'brief' }, { outcome: 'checked-ok', source: 'none' }]);
    assert.deepEqual(Object.keys(d[0].counts).sort(), ['converted', 'defaults', 'errors', 'hints', 'injection', 'warnings']);
    const c = ev.filter((e) => e.event === 'jira.create').pop();
    assert.equal(c.counts.draft, 1);
    const raw = fs.readFileSync(path.join(logsDir(), 'events.jsonl'), 'utf8');
    for (const w of ['Cache the stock list', 'SHOP-102', 'Falcon', 'shop-102-followup']) assert.ok(!raw.includes(w), w);
  } finally {
    process.env.HARNESS_NO_INSTRUMENT = '1';
  }
});
