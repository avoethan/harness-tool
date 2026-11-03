/**
 * `harness jira show <KEY|PROJECT>` and `harness jira epic <KEY>` answer from the cache only (the
 * throwing HTTP handler stays installed): a ticket with its epic and the labelled epic state, an
 * uncached key with the fetch to run, an epic and a group without an epic with their tickets, the
 * project understanding with the notes path (recorded as shown once), and usage errors.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as jiraMain } from '../../../src/commands/jira';
import { setHttpGet } from '../../../src/commands/reviews';
import { epicFile, loadProjectUnderstanding, notesPath, projectFile } from '../../../src/jira/cache';
import { writeMap } from '../../../src/jira/map';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { capture } from '../commands/capture';
import { tempHome, type TempHome } from '../lifecycle/helpers';
import { BASE, cacheFixture, epicUnderstanding } from './fixture';

let h: TempHome;
let calls = 0;

before(async () => {
  h = tempHome('harness-jira-show-');
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: { baseUrl: BASE, project: 'SHOP' } }));
  await cacheFixture();
  setHttpGet(async () => {
    calls++;
    throw new Error('network disabled in tests');
  });
  const f = epicFile('SHOP', 'SHOP-40');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(epicUnderstanding('SHOP-40')));
  writeMap('SHOP');
});
after(() => h.cleanup());

test('show <KEY>: the cached ticket, its epic and the epic state labelled as agent-written; no network', async () => {
  const r = await capture(() => jiraMain(['show', 'SHOP-41']));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^SHOP-41 \(Story, Done; cached 0 days ago\)\nSummary: Threshold per product/);
  assert.match(r.stdout, /assignee Alice; reporter Carol; priority Medium; 3 points/);
  assert.match(r.stdout, /components Web; fix versions v2\.3; sprint Sprint 11; team Falcon/);
  assert.match(r.stdout, /Description:\nh2\. Description\nWhy and what\./);
  assert.match(r.stdout, /Epic: SHOP-40 "Low-stock alerts" \(In Progress\): 1 of 4 tickets done/);
  assert.match(r.stdout, /Epic state \(agent-written from the Jira cache, unverified\): Thresholds ship; the dashboard view is the open part\. \(understood 2026-10-28\)/);
  const links = await capture(() => jiraMain(['show', 'SHOP-42']));
  assert.match(links.stdout, /Links: Relates to SHOP-41/);
  const group = await capture(() => jiraMain(['show', 'SHOP-77']));
  assert.match(group.stdout, /Epic: none \(group no-epic:web, 3 tickets\)\nEpic state: not analysed yet \(harness jira digest --epic no-epic:web --project SHOP\)/);
  const j = await capture(() => jiraMain(['show', 'SHOP-41', '--json']));
  assert.equal(JSON.parse(j.stdout).understanding.label, 'agent-written from the Jira cache, unverified');
  assert.equal(calls, 0);
});

test('show <KEY> not cached: exit 1 with the fetch that caches it; bad arguments exit 2', async () => {
  const r = await capture(() => jiraMain(['show', 'SHOP-999']));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /SHOP-999 is not in the Jira cache; run: harness jira fetch --jql "key = SHOP-999" --project SHOP/);
  for (const bad of [['show'], ['show', 'shop-1'], ['epic'], ['epic', 'nope']]) assert.equal((await capture(() => jiraMain(bad))).code, 2, bad.join(' '));
  assert.equal(calls, 0);
});

test('epic <KEY>: the epic, its tickets and its understanding; a group without an epic by its id; an unknown epic', async () => {
  const r = await capture(() => jiraMain(['epic', 'SHOP-40']));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^SHOP-40 "Low-stock alerts" \(In Progress\): 4 tickets, 1 done, 2 in progress, 1 to do; cached 0 days ago/);
  assert.match(r.stdout, /\n {2}SHOP-102 {2}Story {2}In Progress {2}Alice {2}v2\.3/);
  assert.match(r.stdout, /Understanding of SHOP-40 \(agent-written from the Jira cache, unverified; imported 2026-10-28 from bundle je20261028-a1b2c3, 4 tickets\):/);
  assert.match(r.stdout, /Open:\n- The dashboard view\. \[SHOP-43\]/);
  const g = await capture(() => jiraMain(['epic', 'no-epic:web']));
  assert.equal(g.code, 0, g.stderr);
  assert.match(g.stdout, /^no-epic:web: 3 tickets without an epic \(component Web\), 1 done/);
  assert.match(g.stdout, /Not analysed yet: harness jira digest --epic no-epic:web --project SHOP/);
  const none = await capture(() => jiraMain(['epic', 'SHOP-77']));
  assert.equal(none.code, 1);
  assert.match(none.stderr, /SHOP-77 is not an epic in the Jira cache/);
  assert.equal(calls, 0);
});

test('show <PROJECT>: the project understanding with the notes path; the first show records shownAt and a later one keeps it', async () => {
  const none = await capture(() => jiraMain(['show', 'SHOP']));
  assert.equal(none.code, 1);
  assert.match(none.stderr, /no project understanding for SHOP yet; run: harness jira digest/);
  fs.writeFileSync(
    projectFile('SHOP'),
    JSON.stringify({ version: 1, kind: 'jira-project', project: 'SHOP', bundleId: 'jp20261028-d4e5f6', importedAt: '2026-10-28T11:00:00.000Z', provenance: { bundleId: 'jp20261028-d4e5f6', session: 'unknown' }, epics: [{ id: 'SHOP-40', importedAt: '2026-10-28T10:00:00.000Z', ticketsHash: 'x' }], summary: { text: 'A shop.', keys: ['SHOP-40'] }, state: { text: 'Alerts in progress.', keys: ['SHOP-40'] }, themes: [{ text: 'Stock.', keys: ['SHOP-41'] }], risks: [], dropped: { count: 0, noCitation: 0, unknownKey: 0, badText: 0, overCap: 0 } }),
  );
  const r = await capture(() => jiraMain(['show', 'SHOP']));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^# SHOP: the project as understood on 2026-10-28\n\n\(agent-written from the Jira cache, unverified; bundle jp20261028-d4e5f6/);
  assert.match(r.stdout, /## Epics\n- SHOP-40 Low-stock alerts \(In Progress\): 1 of 4 done; Thresholds ship; the dashboard view is the open part\./);
  assert.match(r.stdout, new RegExp(`## Your notes\\n\\(none yet; write them in ${notesPath('SHOP').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));
  const shown = loadProjectUnderstanding('SHOP')!.shownAt;
  assert.ok(shown);
  fs.mkdirSync(path.dirname(notesPath('SHOP')), { recursive: true });
  fs.writeFileSync(notesPath('SHOP'), '# a comment\nPayments are frozen until Q1.\n');
  const again = await capture(() => jiraMain(['show', 'SHOP']));
  assert.match(again.stdout, /## Your notes\nPayments are frozen until Q1\./);
  assert.equal(loadProjectUnderstanding('SHOP')!.shownAt, shown);
  assert.equal(calls, 0);
});
