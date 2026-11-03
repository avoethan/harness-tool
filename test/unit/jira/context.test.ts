/**
 * The brief's Epic block (`epicContextFor`, `epicContextLines`) on a cache fetched from the mocked
 * Jira: a sub-task is in the cache and takes its parent's epic (no fetch line that never resolves),
 * and the digest line of a ticket without an epic names its project, so it runs on that project
 * even when jira.project names another one.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { main as jiraMain } from '../../../src/commands/jira';
import { setHttpGet } from '../../../src/commands/reviews';
import { loadSamples, saveSamples, type CachedIssue } from '../../../src/jira/cache';
import { epicContextFor, epicContextLines } from '../../../src/jira/context';
import { loadPending } from '../../../src/jira/digest';
import { writeMap } from '../../../src/jira/map';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { capture } from '../commands/capture';
import { tempHome, type TempHome } from '../lifecycle/helpers';
import { BASE, cacheFixture } from './fixture';

let h: TempHome;

before(async () => {
  h = tempHome('harness-jira-context-');
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: { baseUrl: BASE, project: 'SHOP' } }));
  await cacheFixture();
  setHttpGet(async () => {
    throw new Error('network disabled in tests');
  });
  writeMap('SHOP');
});
after(() => h.cleanup());

test('a sub-task in the cache takes its parent\'s epic: counts and the digest line, never "not in the Jira cache" and a fetch (F07)', () => {
  // SHOP-44 is a Sub-task of SHOP-42, a ticket of the epic SHOP-40; the map leaves sub-tasks out
  const c = epicContextFor('SHOP-44', undefined)!;
  assert.equal(c.cached, true);
  assert.equal(c.epicKey, 'SHOP-40');
  assert.equal(c.run, 'harness jira digest --epic SHOP-40');
  const lines = epicContextLines(c).join('\n');
  assert.match(lines, /^Epic: SHOP-40 "Low-stock alerts" \(In Progress\): 4 tickets, 1 done, 2 in progress, 1 to do; siblings SHOP-41, SHOP-42, SHOP-43, SHOP-102\n/m);
  assert.ok(!/not in the Jira cache|jira fetch/.test(lines), lines);
  // a walk that stopped (fetch --all cut at --max, or a run that died) is what the run: line continues
  const s0 = loadSamples('SHOP')!;
  const scopeKey = Object.keys(s0.scopes)[0];
  saveSamples({ ...s0, scopes: { ...s0.scopes, 'project:SHOP': { ...(s0.scopes['project:SHOP'] ?? s0.scopes[scopeKey]), scope: 'project', jql: 'project = SHOP', watermark: null, resume: { from: '1970-01-01 00:00', startAt: 100, maxUpdated: null } } } });
  assert.equal(epicContextFor('SHOP-44', undefined)!.run, 'harness jira fetch --from SHOP-44 --all');
  saveSamples(s0);
  writeMap('SHOP');
  // a key the cache does not hold still asks for the fetch
  const missing = epicContextFor('SHOP-999', undefined)!;
  assert.equal(missing.cached, false);
  assert.match(epicContextLines(missing).join('\n'), /Epic: unknown \(SHOP-999 is not in the Jira cache\)\n {2}run: harness jira fetch --from SHOP-999 --since/);
  // a sub-task whose parent is not cached: in the cache, the epic unknown, no fetch that cannot help
  const s = loadSamples('SHOP')!;
  s.issues['SHOP-45'] = { ...s.issues['SHOP-44'], key: 'SHOP-45', parent: 'SHOP-998' } as CachedIssue;
  saveSamples(s);
  writeMap('SHOP');
  const orphan = epicContextFor('SHOP-45', undefined)!;
  assert.equal(orphan.cached, true);
  assert.equal(orphan.run, undefined);
  assert.match(epicContextLines(orphan).join('\n'), /^Epic: unknown \(SHOP-45 is a sub-task of SHOP-998, which is not in the Jira cache\)$/);
});

test('the digest line of a ticket without an epic names its project, so jira.project (SHOP) does not pick another one (F35)', async () => {
  // OPS: a copy of the SHOP cache with every key renamed
  const s = loadSamples('SHOP')!;
  const ren = (k: string | undefined) => k?.replace(/^SHOP-/, 'OPS-');
  const issues: Record<string, CachedIssue> = {};
  for (const i of Object.values(s.issues)) issues[ren(i.key)!] = { ...i, key: ren(i.key)!, ...(i.epic ? { epic: ren(i.epic) } : {}), ...(i.parent ? { parent: ren(i.parent) } : {}) };
  saveSamples({ ...s, project: 'OPS', issues });
  writeMap('OPS');
  const c = epicContextFor('OPS-77', undefined)!;
  assert.equal(c.noEpicGroup?.id, 'no-epic:web');
  assert.equal(c.run, 'harness jira digest --epic no-epic:web --project OPS');
  // the line as printed runs on OPS
  const r = await capture(() => jiraMain(c.run!.split(' ').slice(2).concat('--json')));
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.project, 'OPS');
  assert.deepEqual(j.bundles.map((b: { epic: string }) => b.epic), ['no-epic:web']);
  assert.ok(loadPending('OPS').epics['no-epic:web']);
  // an epic key carries its project already
  assert.equal(epicContextFor('OPS-41', undefined)!.run, 'harness jira digest --epic OPS-40');
  // `jira show` of a ticket without an epic names the project too
  const show = await capture(() => jiraMain(['show', 'OPS-77']));
  assert.match(show.stdout, /Epic state: not analysed yet \(harness jira digest --epic no-epic:web --project OPS\)/);
});
