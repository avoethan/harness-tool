/**
 * `harness jira update` and `harness jira create --title ...`: fields written as given, with the HTTP
 * layer mocked (never the network). The issue is read first; only changed fields are sent; acceptance
 * criteria go to the configured field or into the description's section; a brief's clarified
 * criteria can be written back; nothing is sent without --yes.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as jiraMain } from '../../../src/commands/jira';
import { setHttpGet, setHttpPost, setHttpPut, type HttpGet, type HttpPost } from '../../../src/commands/reviews';
import { buildBrief, saveBrief } from '../../../src/intake/brief';
import { briefAcceptanceLines, jiraCreate, jiraUpdate } from '../../../src/jira/run';
import { acceptanceCount, acceptanceItems, acceptanceList, withAcceptanceSection } from '../../../src/jira/compose';
import { acceptanceTarget, jiraDir, saveFields, type FieldsFile, type PracticeFile } from '../../../src/jira/cache';
import { writeJson } from '../../../src/lib/fsx';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import type { JiraConfig } from '../../../src/types';
import { capture } from '../commands/capture';
import { tempHome, type TempHome } from '../lifecycle/helpers';

let h: TempHome;
const TOKEN = 'jira-update-token-0001';
const ENV = { HARNESS_JIRA_TOKEN: TOKEN } as NodeJS.ProcessEnv;
const CFG: JiraConfig = { baseUrl: 'https://jira.example.test', project: 'SHOP' };
const CFG_FIELD: JiraConfig = { ...CFG, acceptanceField: 'customfield_10042' };

interface Sent {
  method: string;
  url: string;
  body: string;
  auth: string;
}
const sent: Sent[] = [];
let issue: Record<string, unknown> = {};
const getMock: HttpGet = async (url, headers) => {
  sent.push({ method: 'GET', url, body: '', auth: headers.Authorization ?? '' });
  return { status: 200, headers: {}, body: JSON.stringify({ fields: issue }) };
};
const sender = (method: string): HttpPost => async (url, headers, body) => {
  sent.push({ method, url, body, auth: headers.Authorization ?? '' });
  return { status: method === 'PUT' ? 204 : 201, headers: {}, body: method === 'PUT' ? '' : JSON.stringify({ key: 'SHOP-300' }) };
};
let restore: Array<() => void> = [];

before(() => {
  h = tempHome('harness-jira-update-');
  const g = setHttpGet(getMock);
  const po = setHttpPost(sender('POST'));
  const pu = setHttpPut(sender('PUT'));
  restore = [() => setHttpGet(g), () => setHttpPost(po), () => setHttpPut(pu)];
  delete process.env.HARNESS_JIRA_TOKEN;
  delete process.env.HARNESS_JIRA_EMAIL;
});
after(() => {
  for (const r of restore) r();
  h.cleanup();
});

test('compose: the acceptance list and the description section (replaced in place, or added at the end)', () => {
  assert.equal(acceptanceList(['1. first', '- second', '# third', '  ', 'fourth']), '# first\n# second\n# third\n# fourth');
  const d = 'Staff need to see low stock.\n\nh2. Acceptance Criteria\n# old one\n# old two\n\nh2. Notes\nkeep this\n';
  assert.equal(withAcceptanceSection(d, '# new one'), 'Staff need to see low stock.\n\nh2. Acceptance Criteria\n# new one\n\nh2. Notes\nkeep this\n');
  assert.equal(withAcceptanceSection('Just a description.', '# a'), 'Just a description.\n\nh2. Acceptance Criteria\n# a\n');
  assert.equal(withAcceptanceSection('', '# a'), 'h2. Acceptance Criteria\n# a\n');
});

test('acceptanceItems: marked items keep their wrapped lines; unmarked blocks split on blank lines; else one item per line', () => {
  // The laptop case: numbered sentences wrapped across lines became fragments.
  assert.deepEqual(acceptanceItems('1. Determine whether\nthe sky\nis blue\n2. The report names\n   the colour\n'), ['1. Determine whether the sky is blue', '2. The report names the colour']);
  // Every marker: #, 1., 1), -, *
  assert.deepEqual(acceptanceItems('# one\ngoes on\n# two'), ['# one goes on', '# two']);
  assert.deepEqual(acceptanceItems('1) one\n  goes on\n2) two\n10) ten'), ['1) one goes on', '2) two', '10) ten']);
  assert.deepEqual(acceptanceItems('- one\ngoes on\n- two\n'), ['- one goes on', '- two']);
  assert.deepEqual(acceptanceItems('* one\n\n  goes on after a blank line\n\n* two'), ['* one goes on after a blank line', '* two']);
  // Windows line ends and a byte order mark
  assert.deepEqual(acceptanceItems('\uFEFF1. one\r\n   wrapped\r\n2. two\r\n'), ['1. one wrapped', '2. two']);
  // A line before the first marker stands alone (nothing to join it to), with its own wrapped lines.
  assert.deepEqual(acceptanceItems('The page loads\nfast\n1. one\n2. two'), ['The page loads fast', '1. one', '2. two']);
  // "#x", "1.x" and a bare number are not markers: the line joins the item before it.
  assert.deepEqual(acceptanceItems('1. the total is\n2 decimal places wide\n#hashtag\n2. two'), ['1. the total is 2 decimal places wide #hashtag', '2. two']);
  // No marker, blank lines between blocks: each block is one item.
  assert.deepEqual(acceptanceItems('The list shows products\nbelow their threshold.\n\nThe page loads\nin under a second.\n'), ['The list shows products below their threshold.', 'The page loads in under a second.']);
  assert.deepEqual(acceptanceItems('first\n\nsecond\n'), ['first', 'second']);
  assert.deepEqual(acceptanceItems('first\n\n\n\nsecond\n   \nthird'), ['first', 'second', 'third']);
  // No marker and no blank line between the lines: each line is one item (as before); blank lines at the ends do not count.
  assert.deepEqual(acceptanceItems('first\nsecond\nthird\n'), ['first', 'second', 'third']);
  assert.deepEqual(acceptanceItems('\n\nfirst\nsecond\n\n'), ['first', 'second']);
  assert.deepEqual(acceptanceItems('only one'), ['only one']);
  assert.deepEqual(acceptanceItems(''), []);
  assert.deepEqual(acceptanceItems('  \n\n '), []);
  // The list Jira receives, and its count.
  assert.equal(acceptanceList(acceptanceItems('1. Determine whether\nthe sky\nis blue\n2. Report it')), '# Determine whether the sky is blue\n# Report it');
  assert.equal(acceptanceCount('# a\n# b\n# c'), '3 items');
  assert.equal(acceptanceCount('# a'), '1 item');
});

test('update --acceptance-file: a hard-wrapped file gives whole criteria, and the preview shows how many', async () => {
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: CFG }));
  const wrapped = path.join(h.root, 'wrapped.txt');
  fs.writeFileSync(wrapped, '1. Determine whether\n   the sky\n   is blue\n2. The report names the colour\n');
  const plain = path.join(h.root, 'plain.txt');
  fs.writeFileSync(plain, 'The list shows products\nbelow their threshold.\n\nThe page loads in under a second.\n');
  issue = { summary: 'S', description: 'D' };
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  try {
    const out = await capture(() => jiraMain(['update', 'SHOP-5', '--acceptance-file', wrapped, '--dry-run']));
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /^Acceptance criteria: 2 items/m);
    assert.match(out.stdout, /# Determine whether the sky is blue\n {4}# The report names the colour/);
    assert.doesNotMatch(out.stdout, /# the sky|# is blue/);
    // --acceptance flags come first, then the file's items
    const both = await capture(() => jiraMain(['update', 'SHOP-5', '--acceptance', 'From a flag', '--acceptance-file', plain, '--dry-run', '--json']));
    assert.equal(both.code, 0, both.stderr);
    const j = JSON.parse(both.stdout) as { message: string; requests: Array<{ body: { fields: Record<string, string> } }> };
    assert.equal(j.requests[0].body.fields.description, 'D\n\nh2. Acceptance Criteria\n# From a flag\n# The list shows products below their threshold.\n# The page loads in under a second.\n');
    assert.match(j.message, /^Acceptance criteria: 3 items/m);
    // create shows the count too
    const made = await capture(() => jiraMain(['create', '--title', 'Sky report', '--acceptance-file', wrapped, '--dry-run']));
    assert.equal(made.code, 0, made.stderr);
    assert.match(made.stdout, /^ {2}Acceptance criteria: 2 items/m);
    assert.match(made.stdout, /h2\. Acceptance Criteria\n {4}# Determine whether the sky is blue\n {4}# The report names the colour/);
  } finally {
    delete process.env.HARNESS_JIRA_TOKEN;
  }
});

test('update: reads the issue, shows before/after, sends nothing without --yes; with --yes PUTs only the changed fields (title and the description with the new section)', async () => {
  sent.length = 0;
  issue = { summary: 'Low stock', description: 'Staff need to see low stock.\n\nh2. Acceptance Criteria\n# it works\n' };
  const dry = await jiraUpdate({ key: 'SHOP-102', title: 'Low-stock endpoint', acceptance: ['GET /products/low-stock returns the products below their threshold', 'The dashboard lists them'], env: ENV, cfg: CFG });
  assert.equal(dry.exitCode, 0, dry.message);
  assert.equal(dry.sent, false);
  assert.deepEqual(sent.map((s) => s.method), ['GET']);
  assert.match(dry.message, /SHOP-102: 2 fields to change/);
  assert.match(dry.message, /Title:\n {2}before:\n {4}Low stock\n {2}after:\n {4}Low-stock endpoint/);
  assert.match(dry.message, /before:\n(?:.*\n)*? {4}# it works/);
  assert.match(dry.message, /# GET \/products\/low-stock returns the products below their threshold\n {4}# The dashboard lists them/);
  assert.match(dry.message, /Nothing was sent\. Add --yes/);
  assert.ok(!dry.message.includes(TOKEN));

  sent.length = 0;
  const r = await jiraUpdate({ key: 'SHOP-102', title: 'Low-stock endpoint', acceptance: ['GET /products/low-stock returns the products below their threshold'], yes: true, env: ENV, cfg: CFG });
  assert.equal(r.exitCode, 0, r.message);
  assert.equal(r.sent, true);
  assert.deepEqual(sent.map((s) => s.method), ['GET', 'PUT']);
  assert.equal(sent[1].url, 'https://jira.example.test/rest/api/2/issue/SHOP-102');
  const body = JSON.parse(sent[1].body) as { fields: Record<string, string> };
  assert.deepEqual(Object.keys(body.fields).sort(), ['description', 'summary']);
  assert.equal(body.fields.summary, 'Low-stock endpoint');
  assert.equal(body.fields.description, 'Staff need to see low stock.\n\nh2. Acceptance Criteria\n# GET /products/low-stock returns the products below their threshold\n');
  assert.equal(sent[1].auth, `Bearer ${TOKEN}`);
  assert.match(r.message, /^Updated SHOP-102: title, description\./);
});

test('update: with jira.acceptanceField the criteria go to that field and the description is untouched; a title equal to Jira\'s is not sent; nothing to change sends nothing', async () => {
  sent.length = 0;
  issue = { summary: 'Low stock', description: 'Desc.', customfield_10042: '# old' };
  const r = await jiraUpdate({ key: 'SHOP-102', title: 'Low stock', acceptance: ['new one', 'new two'], yes: true, env: ENV, cfg: CFG_FIELD });
  assert.equal(r.exitCode, 0, r.message);
  const body = JSON.parse(sent[1].body) as { fields: Record<string, string> };
  assert.deepEqual(body.fields, { customfield_10042: '# new one\n# new two' });
  sent.length = 0;
  const same = await jiraUpdate({ key: 'SHOP-102', acceptance: ['old'], yes: true, env: ENV, cfg: CFG_FIELD });
  assert.equal(same.exitCode, 0);
  assert.equal(same.sent, false);
  assert.match(same.message, /nothing differs from what Jira holds/);
  assert.deepEqual(sent.map((s) => s.method), ['GET']);
});

test('update --from-brief: the brief\'s clarified criteria (the testable rewrite and the answers) replace the ticket\'s; flags win over the brief; the brief is found by the ticket key', async () => {
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: CFG }));
  const b = buildBrief('Title: Faster search\nDescription: Search is slow.\nAcceptance Criteria:\n1. Search is fast enough.\n2. Results are the same as before.\n', { config: { repos: [] }, jiraKey: 'SHOP-77', noScout: true, unattended: true } as never);
  saveBrief(b);
  const lines = briefAcceptanceLines(b);
  assert.equal(lines.length, 2);
  assert.ok(/p95|fast/.test(lines[0]), lines[0]);
  sent.length = 0;
  issue = { summary: 'Faster search', description: 'Search is slow.' };
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  let out;
  try {
    out = await capture(() => jiraMain(['update', 'SHOP-77', '--from-brief', '--title', 'Faster search (p95)', '--yes', '--json']));
  } finally {
    delete process.env.HARNESS_JIRA_TOKEN;
  }
  assert.equal(out.code, 0, out.stderr);
  const j = JSON.parse(out.stdout) as { sent: boolean; requests: Array<{ method: string; body: { fields: Record<string, string> } }> };
  assert.equal(j.sent, true);
  assert.equal(j.requests[0].method, 'PUT');
  assert.equal(j.requests[0].body.fields.summary, 'Faster search (p95)');
  assert.match(j.requests[0].body.fields.description, /^Search is slow\.\n\nh2\. Acceptance Criteria\n# .*\n# Results are the same as before\.\n$/);
  // no brief for the key: exit 2 with the way out
  const none = await capture(() => jiraMain(['update', 'SHOP-78', '--from-brief']));
  assert.equal(none.code, 2);
  assert.match(none.stderr, /no brief was read from SHOP-78; pass --from-brief <id>/);
});

test('update: usage errors (bad key, nothing to change, empty title) exit 2 before any request; files feed --description-file and --acceptance-file', async () => {
  sent.length = 0;
  assert.equal((await jiraUpdate({ key: 'nope', title: 'x', env: ENV, cfg: CFG })).exitCode, 2);
  assert.equal((await jiraUpdate({ key: 'SHOP-1', env: ENV, cfg: CFG })).exitCode, 2);
  assert.equal((await jiraUpdate({ key: 'SHOP-1', title: '  ', env: ENV, cfg: CFG })).exitCode, 2);
  assert.equal(sent.length, 0);
  const df = path.join(h.root, 'd.txt');
  const af = path.join(h.root, 'a.txt');
  fs.writeFileSync(df, 'From a file.\n');
  fs.writeFileSync(af, 'first\n\nsecond\n');
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: CFG }));
  issue = { summary: 'S', description: 'D' };
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  try {
    const out = await capture(() => jiraMain(['update', 'SHOP-5', '--description-file', df, '--acceptance-file', af, '--dry-run', '--json']));
    assert.equal(out.code, 0, out.stderr);
    const j = JSON.parse(out.stdout) as { requests: Array<{ body: { fields: Record<string, string> } }> };
    assert.equal(j.requests[0].body.fields.description, 'From a file.\n\nh2. Acceptance Criteria\n# first\n# second\n');
    const both = await capture(() => jiraMain(['update', 'SHOP-5', '--description', 'x', '--description-file', df]));
    assert.equal(both.code, 2);
    // a field file is a plain, small file outside the harness home and not a secret by its name: the preview prints it
    const link = path.join(h.root, 'link.txt');
    fs.symlinkSync(df, link);
    const secret = path.join(h.root, 'token.json');
    fs.writeFileSync(secret, 'x');
    const inside = path.join(h.harnessHome, 'desc.txt');
    fs.mkdirSync(h.harnessHome, { recursive: true });
    fs.writeFileSync(inside, 'x');
    const big = path.join(h.root, 'big.txt');
    fs.writeFileSync(big, 'x'.repeat(65 * 1024));
    const before = sent.length;
    for (const [f, why] of [[link, /symbolic link/], [secret, /secret file by its name/], [inside, /under the harness home/], [big, /at most 65536/], [path.join(h.root, 'missing.txt'), /cannot read/]] as const) {
      const r = await capture(() => jiraMain(['update', 'SHOP-5', '--description-file', f, '--dry-run']));
      assert.equal(r.code, 2, f);
      assert.match(r.stderr + r.stdout, why, f);
    }
    assert.equal(sent.length, before, 'nothing was sent for a refused file');
  } finally {
    delete process.env.HARNESS_JIRA_TOKEN;
  }
});

test('create from fields: title, description with the criteria section, type Story by default, no task needed; nothing without --yes; --from with fields is refused', async () => {
  sent.length = 0;
  const dry = await jiraCreate({ title: 'Cache the stock list', description: 'It is slow.', acceptance: ['p95 under 200 ms'], env: ENV, cfg: CFG });
  assert.equal(dry.exitCode, 0, dry.message);
  assert.equal(dry.sent, false);
  assert.equal(sent.length, 0);
  assert.match(dry.message, /Summary: Cache the stock list/);
  assert.match(dry.message, /h2\. Acceptance Criteria\n {4}# p95 under 200 ms/);
  assert.match(dry.message, /\(SHOP, Story\)/);
  const r = await jiraCreate({ title: 'Cache the stock list', description: 'It is slow.', acceptance: ['p95 under 200 ms'], yes: true, env: ENV, cfg: CFG });
  assert.equal(r.exitCode, 0, r.message);
  assert.deepEqual(r.created?.map((c) => c.key), ['SHOP-300']);
  const body = JSON.parse(sent[0].body) as { fields: Record<string, unknown> };
  assert.equal(body.fields.summary, 'Cache the stock list');
  assert.equal(body.fields.description, 'It is slow.\n\nh2. Acceptance Criteria\n# p95 under 200 ms\n');
  assert.deepEqual(body.fields.issuetype, { name: 'Story' });
  assert.equal((await jiraCreate({ title: 'x', from: 'blocked', env: ENV, cfg: CFG })).exitCode, 2);
  assert.equal((await jiraCreate({ description: 'no title', env: ENV, cfg: CFG })).exitCode, 2);
});

// ---------------------------------------------------------------------------
// Which field receives the criteria: the config key, else the field found by name, else the description
// ---------------------------------------------------------------------------

const AC = 'customfield_10042';
const META = { name: 'x', required: false, hasDefault: false, type: 'string' };

/** A fields.json for SHOP whose catalogue names an "Acceptance Criteria" field; `screens` lists the types whose create screen carries it. */
function cacheFields(screens: string[] | null, over: Partial<FieldsFile> = {}): void {
  const types = ['Story', 'Bug'].map((name, i) => ({ id: String(10001 + i), name, subtask: false, fields: { summary: META, description: META, ...(screens?.includes(name) ? { [AC]: META } : {}) } }));
  saveFields({
    version: 1,
    baseUrl: CFG.baseUrl!,
    project: 'SHOP',
    fetchedAt: new Date().toISOString(),
    deployment: 'datacenter',
    catalogue: [{ id: AC, name: 'Acceptance Criteria', custom: true, type: 'string', clauseNames: [] }],
    byName: { 'acceptance criteria': AC },
    named: { epicLink: null, parent: true, epicJql: 'parent', sprint: null, storyPoints: null, team: null, acceptance: AC },
    issueTypes: screens === null ? [] : types,
    ...over,
  });
}

function cachePractice(location: PracticeFile['acceptance']['location'] | null): void {
  const file = path.join(jiraDir('SHOP'), 'practice.json');
  if (location === null) fs.rmSync(file, { force: true });
  else writeJson(file, { version: 1, project: 'SHOP', computedAt: '2026-11-01T00:00:00.000Z', tickets: 10, types: [], fields: {}, storyPoints: { filled: 0, scale: [], median: null }, acceptance: { location, fieldId: AC, rate: 0.5 }, people: [], teams: [], epics: { withEpic: 0, withoutEpic: 0, epicCount: 0 } });
}

const dropCache = () => fs.rmSync(path.join(h.harnessHome, 'jira'), { recursive: true, force: true });

test('acceptanceTarget: the config key wins; else the field found by name when the project uses it; else the description, each with its reason', () => {
  dropCache();
  try {
    // nothing cached
    assert.deepEqual(acceptanceTarget(CFG, 'SHOP'), { field: null, why: 'no acceptance field is set in your config or found by name in SHOP' });
    assert.deepEqual(acceptanceTarget(CFG, null), { field: null, why: 'no acceptance field is set in your config' });
    assert.deepEqual(acceptanceTarget(undefined, 'not a key'), { field: null, why: 'no acceptance field is set in your config' });
    // the config key, whatever the cache holds
    assert.deepEqual(acceptanceTarget(CFG_FIELD, 'SHOP'), { field: AC, why: 'from your config' });
    cacheFields(['Story']);
    assert.deepEqual(acceptanceTarget({ ...CFG, acceptanceField: 'customfield_10099' }, 'SHOP'), { field: 'customfield_10099', why: 'from your config' });
    // found by name: on the Story create screen
    assert.deepEqual(acceptanceTarget(CFG, 'SHOP'), { field: AC, why: 'found by name in SHOP' });
    assert.deepEqual(acceptanceTarget(CFG, 'SHOP', { type: 'story' }), { field: AC, why: 'found by name in SHOP' });
    // ... but not on the Bug create screen: a new Bug keeps them in the description
    assert.deepEqual(acceptanceTarget(CFG, 'SHOP', { type: 'Bug' }), { field: null, why: `the field ${AC} found by name is not on the Bug create screen of SHOP` });
    // a type the cache does not know: judged as a ticket of unknown type
    assert.equal(acceptanceTarget(CFG, 'SHOP', { type: 'Spike' }).field, AC);
    // the project's tickets keep the criteria in the description: the field is left alone
    cachePractice('description');
    assert.deepEqual(acceptanceTarget(CFG, 'SHOP'), { field: null, why: `SHOP's tickets keep them in the description; the field ${AC} found by name is not used there` });
    cachePractice('mixed');
    assert.equal(acceptanceTarget(CFG, 'SHOP').field, AC);
    // on no create screen at all: not this project's field, unless its tickets show it in use
    cacheFields([]);
    cachePractice(null);
    assert.deepEqual(acceptanceTarget(CFG, 'SHOP'), { field: null, why: `the field ${AC} found by name is on no create screen of SHOP` });
    cachePractice('none');
    assert.equal(acceptanceTarget(CFG, 'SHOP').field, null);
    cachePractice('field');
    assert.deepEqual(acceptanceTarget(CFG, 'SHOP'), { field: AC, why: 'found by name in SHOP' });
    assert.equal(acceptanceTarget(CFG, 'SHOP', { type: 'Story' }).field, null, 'a new Story cannot take a field its create screen lacks');
    // a catalogue without the create screens (intake's partial copy): the name is all there is to go by
    cachePractice(null);
    cacheFields(null, { partial: true });
    assert.deepEqual(acceptanceTarget(CFG, 'SHOP'), { field: AC, why: 'found by name in SHOP' });
    // a cache fetched from another Jira host is not used
    cacheFields(['Story'], { baseUrl: 'https://other.example.test' });
    assert.equal(acceptanceTarget(CFG, 'SHOP').field, null);
    // only a custom field is ever written by its name
    cacheFields(['Story'], { named: { epicLink: null, parent: true, epicJql: 'parent', sprint: null, storyPoints: null, team: null, acceptance: 'environment' } });
    assert.equal(acceptanceTarget(CFG, 'SHOP').field, null);
    // given, not loaded: the draft check passes what it already read
    assert.equal(acceptanceTarget(CFG, 'SHOP', { fields: null }).field, null);
  } finally {
    dropCache();
  }
});

test('update: without the config key the criteria go to the field the cache found by name, and the preview says which field and why', async () => {
  dropCache();
  try {
    cacheFields(['Story']);
    cachePractice('field');
    sent.length = 0;
    issue = { summary: 'Low stock', description: 'Desc.', [AC]: '# old' };
    const dry = await jiraUpdate({ key: 'SHOP-102', acceptance: ['new one', 'new two'], env: ENV, cfg: CFG });
    assert.equal(dry.exitCode, 0, dry.message);
    assert.equal(dry.sent, false);
    // the read asks for the field found by name
    assert.equal(sent[0].url, `https://jira.example.test/rest/api/2/issue/SHOP-102?fields=summary,description,${AC}`);
    assert.match(dry.message, /^Acceptance criteria: 2 items, to the field customfield_10042 \(found by name in SHOP\)$/m);
    assert.match(dry.message, /Acceptance criteria \(customfield_10042\):\n {2}before:\n {4}# old\n {2}after:\n {4}# new one\n {4}# new two/);
    assert.match(dry.message, /Description: unchanged/);
    const r = await jiraUpdate({ key: 'SHOP-102', acceptance: ['new one', 'new two'], yes: true, env: ENV, cfg: CFG });
    assert.equal(r.exitCode, 0, r.message);
    assert.deepEqual((JSON.parse(sent[sent.length - 1].body) as { fields: Record<string, string> }).fields, { [AC]: '# new one\n# new two' });
    // the config key still wins, and says so
    sent.length = 0;
    issue = { summary: 'Low stock', description: 'Desc.', customfield_10099: '' };
    const cfgWins = await jiraUpdate({ key: 'SHOP-102', acceptance: ['a'], env: ENV, cfg: { ...CFG, acceptanceField: 'customfield_10099' } });
    assert.match(cfgWins.message, /^Acceptance criteria: 1 item, to the field customfield_10099 \(from your config\)$/m);
    assert.deepEqual(cfgWins.requests?.[0].body, { fields: { customfield_10099: '# a' } });
    assert.match(sent[0].url, /fields=summary,description,customfield_10099$/);
    // the project's tickets keep them in the description: the description section, with the reason
    cachePractice('description');
    sent.length = 0;
    issue = { summary: 'Low stock', description: 'Desc.' };
    const desc = await jiraUpdate({ key: 'SHOP-102', acceptance: ['a'], env: ENV, cfg: CFG });
    assert.match(desc.message, /^Acceptance criteria: 1 item, in the description under "Acceptance Criteria" \(SHOP's tickets keep them in the description; the field customfield_10042 found by name is not used there\)$/m);
    assert.deepEqual(desc.requests?.[0].body, { fields: { description: 'Desc.\n\nh2. Acceptance Criteria\n# a\n' } });
    assert.equal(sent[0].url, 'https://jira.example.test/rest/api/2/issue/SHOP-102?fields=summary,description');
    // a ticket of another project does not borrow SHOP's field
    const other = await jiraUpdate({ key: 'OPS-7', acceptance: ['a'], env: ENV, cfg: CFG });
    assert.match(other.message, /in the description under "Acceptance Criteria" \(no acceptance field is set in your config or found by name in OPS\)/);
    // an update without criteria prints no line about them
    const title = await jiraUpdate({ key: 'SHOP-102', title: 'New title', env: ENV, cfg: CFG });
    assert.doesNotMatch(title.message, /Acceptance criteria:/);
  } finally {
    dropCache();
  }
});

test('create from fields: the criteria go to the configured field, else the one found by name for the type, else the description; the preview says which and why', async () => {
  dropCache();
  try {
    // nothing configured or cached: the description, and the preview says why
    const plain = await jiraCreate({ title: 'Cache the stock list', description: 'It is slow.', acceptance: ['p95 under 200 ms'], env: ENV, cfg: CFG });
    assert.match(plain.message, /^ {2}Acceptance criteria: 1 item, in the description under "Acceptance Criteria" \(no acceptance field is set in your config or found by name in SHOP\)$/m);
    // the config key
    const byCfg = await jiraCreate({ title: 'Cache the stock list', description: 'It is slow.', acceptance: ['p95 under 200 ms', 'cached for a minute'], env: ENV, cfg: CFG_FIELD });
    assert.match(byCfg.message, /^ {2}Acceptance criteria: 2 items, to the field customfield_10042 \(from your config\)\n {4}# p95 under 200 ms\n {4}# cached for a minute$/m);
    assert.deepEqual((byCfg.requests?.[0].body as { fields: Record<string, unknown> }).fields[AC], '# p95 under 200 ms\n# cached for a minute');
    assert.equal((byCfg.requests?.[0].body as { fields: Record<string, unknown> }).fields.description, 'It is slow.');
    // found by name, on the Story create screen
    cacheFields(['Story']);
    sent.length = 0;
    const byName = await jiraCreate({ title: 'Cache the stock list', description: 'It is slow.', acceptance: ['p95 under 200 ms'], yes: true, env: ENV, cfg: CFG });
    assert.equal(byName.exitCode, 0, byName.message);
    const body = JSON.parse(sent[0].body) as { fields: Record<string, unknown> };
    assert.equal(body.fields[AC], '# p95 under 200 ms');
    assert.equal(body.fields.description, 'It is slow.');
    const shown = await jiraCreate({ title: 'Cache the stock list', description: 'It is slow.', acceptance: ['p95 under 200 ms'], env: ENV, cfg: CFG });
    assert.match(shown.message, /^ {2}Acceptance criteria: 1 item, to the field customfield_10042 \(found by name in SHOP\)\n {4}# p95 under 200 ms$/m);
    // a Bug's create screen has no such field: the description, with the reason
    const bug = await jiraCreate({ title: 'Stock list is wrong', description: 'It is.', acceptance: ['the list is right'], type: 'Bug', env: ENV, cfg: CFG });
    assert.match(bug.message, /in the description under "Acceptance Criteria" \(the field customfield_10042 found by name is not on the Bug create screen of SHOP\)/);
    const bugFields = (bug.requests?.[0].body as { fields: Record<string, unknown> }).fields;
    assert.equal(bugFields[AC], undefined);
    assert.equal(bugFields.description, 'It is.\n\nh2. Acceptance Criteria\n# the list is right\n');
    // another project (--project) reads its own cache, not SHOP's
    const ops = await jiraCreate({ title: 'x', acceptance: ['a'], project: 'OPS', env: ENV, cfg: CFG });
    assert.match(ops.message, /no acceptance field is set in your config or found by name in OPS/);
    // a follow-up ticket (--from) has no criteria and no line about them
  } finally {
    dropCache();
  }
});
