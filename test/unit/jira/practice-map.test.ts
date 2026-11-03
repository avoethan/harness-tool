/**
 * `harness jira practice` and `harness jira map` on a cache fetched from the mocked Jira: fill
 * rates, values in use, the point scale, where acceptance criteria live, people and teams; the
 * epics with their children (sub-tasks left out), the groups without an epic (small ones merged),
 * the one-line state of an imported understanding, the epic list, and byte-identical output on the
 * same cache.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as jiraMain } from '../../../src/commands/jira';
import { setHttpGet } from '../../../src/commands/reviews';
import { fetchProject } from '../../../src/jira/fetch';
import { computePractice } from '../../../src/jira/practice';
import { computeMap, epicList } from '../../../src/jira/map';
import { jiraDir, loadFields, loadSamples, type EpicUnderstanding } from '../../../src/jira/cache';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { capture } from '../commands/capture';
import { tempHome, type TempHome } from '../lifecycle/helpers';
import { BASE, jiraMock, loadFixture, TOKEN } from './fixture';

setHttpGet(async () => {
  throw new Error('network disabled in tests');
});

let h: TempHome;

before(async () => {
  h = tempHome('harness-jira-practice-');
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: { baseUrl: BASE, project: 'SHOP' } }));
  const restore = setHttpGet(jiraMock(loadFixture(), []));
  try {
    const r = await fetchProject({ scope: 'project', key: 'SHOP-102', cfg: { baseUrl: BASE, project: 'SHOP' }, env: { HARNESS_JIRA_TOKEN: TOKEN } });
    assert.equal(r.exitCode, 0, r.message);
  } finally {
    setHttpGet(restore);
  }
});
after(() => h.cleanup());

test('computePractice: types, fill rates, values by count then name, the point scale and median, acceptance in the description, people with ids, teams, epics', () => {
  const p = computePractice(loadSamples('SHOP')!, loadFields('SHOP'));
  assert.equal(p.tickets, 14);
  assert.deepEqual(p.types.slice(0, 2), [{ name: 'Story', count: 6 }, { name: 'Task', count: 3 }]);
  assert.equal(p.fields.components.filled, 12);
  assert.equal(p.fields.components.fillRate, 0.86);
  assert.deepEqual(p.fields.components.values, [{ value: 'Web', count: 8 }, { value: 'API', count: 3 }, { value: 'Infra', count: 1 }]);
  assert.deepEqual(p.fields.priority.values?.slice(0, 2), [{ value: 'Medium', count: 12 }, { value: 'High', count: 2 }]);
  assert.equal(p.fields.customfield_10020.lastUsed, 'Sprint 12');
  assert.deepEqual(p.storyPoints, { filled: 8, scale: [1, 2, 3, 5, 8], median: 2.5 });
  assert.equal(p.acceptance.location, 'description');
  assert.equal(p.acceptance.heading, 'h2. Acceptance Criteria');
  assert.equal(p.acceptance.fieldId, 'customfield_10042');
  assert.equal(p.acceptance.rate, 0.36);
  assert.deepEqual(p.people.find((x) => x.display === 'Alice'), { display: 'Alice', id: 'alice', count: 3 });
  assert.deepEqual(p.people[0], { display: 'Carol', id: 'carol', count: 15 });
  assert.deepEqual(p.teams, [{ id: '7', name: 'Falcon', count: 2 }]);
  assert.deepEqual(p.epics, { withEpic: 6, withoutEpic: 5, epicCount: 2 });
  assert.equal(p.computedAt, loadSamples('SHOP')!.fetchedAt);
});

test('computeMap: epics by type, children by epic (the sub-task left out), counts, open epics first; groups by first component, small ones merged into other; the state of an imported understanding', () => {
  const s = loadSamples('SHOP')!;
  const m = computeMap(s, []);
  assert.deepEqual(m.epics.map((e) => e.key), ['SHOP-40', 'SHOP-12']);
  const e40 = m.epics[0];
  assert.deepEqual([...e40.children].sort(), ['SHOP-102', 'SHOP-41', 'SHOP-42', 'SHOP-43']);
  assert.deepEqual({ t: e40.tickets, d: e40.done, p: e40.inProgress, todo: e40.todo }, { t: 4, d: 1, p: 2, todo: 1 });
  assert.equal(e40.summary, 'Low-stock alerts');
  assert.match(e40.ticketsHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(m.noEpic.map((g) => [g.id, g.children]), [['no-epic:web', ['SHOP-77', 'SHOP-78', 'SHOP-79']], ['no-epic:other', ['SHOP-90', 'SHOP-91']]]);
  const u = { version: 1, kind: 'jira-epic', project: 'SHOP', epic: 'SHOP-40', bundleId: 'je20261028-a1b2c3', importedAt: '2026-10-28T10:00:00.000Z', state: { text: 'Alerts ship for single products. The dashboard is open.', keys: ['SHOP-41'] } } as unknown as EpicUnderstanding;
  const m2 = computeMap(s, [u]);
  assert.equal(m2.epics[0].state, 'Alerts ship for single products.');
  assert.equal(m2.epics[0].understoodAt, '2026-10-28T10:00:00.000Z');
  // a status change moves the hash; an `updated`-only change does not (H5)
  const moved = structuredClone(s);
  moved.issues['SHOP-41'].updated = '2026-10-29T10:00:00.000+0200';
  assert.equal(computeMap(moved, []).epics[0].ticketsHash, e40.ticketsHash);
  moved.issues['SHOP-41'].status = 'Reopened';
  assert.notEqual(computeMap(moved, []).epics[0].ticketsHash, e40.ticketsHash);
});

test('epicList: the epics, then the groups without an epic with their id as key', () => {
  const rows = epicList('SHOP');
  assert.deepEqual(rows.map((r) => r.key), ['SHOP-40', 'SHOP-12', 'no-epic:web', 'no-epic:other']);
  assert.equal(rows[2].tickets, 3);
});

test('the commands: practice and map write their files, print them, and write the same bytes twice (the cache time, not the clock)', async () => {
  const p1 = await capture(() => jiraMain(['practice']));
  assert.equal(p1.code, 0, p1.stderr);
  assert.match(p1.stdout, /^project SHOP \(from jira\.project\)\nField practice for SHOP \(14 tickets cached on /);
  assert.match(p1.stdout, /Acceptance criteria: in the description under "h2\. Acceptance Criteria"/);
  assert.match(p1.stdout, /Story points: 8 tickets; scale 1, 2, 3, 5, 8; median 2\.5/);
  const m1 = await capture(() => jiraMain(['map']));
  assert.equal(m1.code, 0, m1.stderr);
  assert.match(m1.stdout, /SHOP-40 {2}Low-stock alerts {2}\[In Progress\] {2}4 tickets: 1 done, 2 in progress, 1 to do/);
  assert.match(m1.stdout, /No epic \(5 tickets\)\nno-epic:web {2}Web \(3\): 1 done/);
  assert.doesNotMatch(m1.stdout, /SHOP-44/);
  const files = ['practice.json', 'practice.txt', 'map.json', 'map.txt'].map((f) => path.join(jiraDir('SHOP'), f));
  const first = files.map((f) => fs.readFileSync(f, 'utf8'));
  await capture(() => jiraMain(['practice']));
  await capture(() => jiraMain(['map']));
  assert.deepEqual(files.map((f) => fs.readFileSync(f, 'utf8')), first);
  const j = await capture(() => jiraMain(['map', '--json']));
  assert.equal(JSON.parse(j.stdout).epics.length, 2);
  const none = await capture(() => jiraMain(['practice', '--project', 'NOPE']));
  assert.equal(none.code, 1);
  assert.match(none.stderr, /no Jira cache for NOPE/);
  const bad = await capture(() => jiraMain(['map', '--project', 'shop']));
  assert.equal(bad.code, 2);
});
