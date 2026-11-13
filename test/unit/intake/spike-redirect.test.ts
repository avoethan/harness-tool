/**
 * `harness intake --jira <KEY>` on an issue whose type is Spike (or Research, or Investigation)
 * makes no brief: it says the ticket is an investigation and prints the command that starts
 * one. `--as-ticket` forces the normal intake. HTTP mocked, never the network.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as intakeMain, meta } from '../../../src/commands/intake';
import { setHttpGet, type HttpGet } from '../../../src/commands/reviews';
import { listBriefs } from '../../../src/intake/brief';
import { isInvestigationType } from '../../../src/investigate/store';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { inboxHome } from '../../../src/lib/paths';
import { capture } from '../commands/capture';
import { tempHome, type TempHome } from '../lifecycle/helpers';

let h: TempHome;
const TOKEN = 'jira-test-token-value-1234';
const savedToken = process.env.HARNESS_JIRA_TOKEN;

setHttpGet(async () => {
  throw new Error('network disabled in tests');
});

function issue(type: string): HttpGet {
  return async (url) => {
    if (new URL(url).pathname === '/rest/api/2/field') return { status: 200, headers: {}, body: '[]' };
    return {
      status: 200,
      headers: {},
      body: JSON.stringify({ fields: { summary: 'Find out why the nightly export is slow', description: 'The export took 40 minutes.\n\nh3. Acceptance Criteria\n# GET /export/status returns 200 with the duration of the last run', issuetype: { name: type }, status: { name: 'To Do' }, project: { key: 'ABC' } } }),
    };
  };
}

before(() => {
  h = tempHome('harness-spike-');
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: { baseUrl: 'https://jira.example.test', filter: 'project = ABC' } }));
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
});
after(() => {
  if (savedToken === undefined) delete process.env.HARNESS_JIRA_TOKEN;
  else process.env.HARNESS_JIRA_TOKEN = savedToken;
  h.cleanup();
});

test('the types that are an investigation: Spike, Research, Investigation, in any letter case; nothing else', () => {
  for (const t of ['Spike', 'spike', 'SPIKE', ' Research ', 'investigation']) assert.equal(isInvestigationType(t), true, t);
  for (const t of ['Story', 'Bug', 'Task', 'Technical Spike', 'Spike Story', '', undefined]) assert.equal(isInvestigationType(t), false, String(t));
});

test('a Spike is not intaken: the command says so, prints the investigate line, saves no brief and exits 0', async () => {
  setHttpGet(issue('Spike'));
  const r = await capture(() => intakeMain(['--jira', 'ABC-140']));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(
    r.stdout,
    'ABC-140 is a Spike: an investigation, not a change to build. No brief was made.\n' +
      'Run: harness investigate start --jira ABC-140\n' +
      'It is read-only and has no gate; it prints the steps and ends with a cited report.\n' +
      'If the user wants ABC-140 built as a normal ticket anyway, run: harness intake --jira ABC-140 --as-ticket\n',
  );
  assert.deepEqual(listBriefs(), []);
  assert.equal(fs.existsSync(path.join(inboxHome(), 'ABC-140.txt')), false, 'the ticket is not saved for intake either');
  assert.ok(!(r.stdout + r.stderr).includes(TOKEN));
});

test('Research and Investigation redirect too, in any letter case; --json carries the command', async () => {
  for (const type of ['research', 'Investigation']) {
    setHttpGet(issue(type));
    const r = await capture(() => intakeMain(['--jira', 'ABC-141', '--json']));
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.stdout), { redirect: 'investigate', key: 'ABC-141', type, command: 'harness investigate start --jira ABC-141', asTicket: 'harness intake --jira ABC-141 --as-ticket' });
  }
  assert.deepEqual(listBriefs(), []);
});

test('--jira-next on a Spike redirects the same way', async () => {
  const inner = issue('Spike');
  setHttpGet(async (url, headers, timeout) => {
    if (new URL(url).pathname === '/rest/api/2/search') return { status: 200, headers: {}, body: JSON.stringify({ issues: [{ key: 'ABC-142' }] }) };
    return inner(url, headers, timeout);
  });
  const r = await capture(() => intakeMain(['--jira-next']));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^ABC-142 is a Spike: an investigation, not a change to build\. No brief was made\.\nRun: harness investigate start --jira ABC-142\n/);
  assert.deepEqual(listBriefs(), []);
});

test('--as-ticket forces the normal intake of a Spike; a Story is intaken as before', async () => {
  assert.ok(meta.usage.includes('[--as-ticket]'));
  setHttpGet(issue('Spike'));
  const forced = await capture(() => intakeMain(['--jira', 'ABC-143', '--as-ticket', '--repo', h.workspace]));
  assert.match(forced.stdout, /^Brief t-[0-9a-f]{10}: Find out why the nightly export is slow/);
  assert.doesNotMatch(forced.stdout, /harness investigate start/);
  assert.equal(listBriefs().length, 1);
  assert.equal(listBriefs()[0].jira?.type, 'Spike');
  assert.ok(fs.existsSync(path.join(inboxHome(), 'ABC-143.txt')));

  setHttpGet(issue('Story'));
  const story = await capture(() => intakeMain(['--jira', 'ABC-144', '--repo', h.workspace]));
  assert.match(story.stdout, /^Brief t-[0-9a-f]{10}: /);
  assert.doesNotMatch(story.stdout, /an investigation, not a change to build/);
});
