/**
 * `harness jira digest` on a cache fetched from the mocked Jira: one jira-epic bundle per epic and
 * group (allowed keys, caps, escaping, data-only prompts naming the hand-over), waiting bundles
 * printed again and never doubled, a lost or old bundle asked again, --all superseding, the project
 * bundle once every epic is understood, the refresh rule on the content hash (H5), and the size cap.
 */
import { test, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as jiraMain } from '../../../src/commands/jira';
import { main as judgmentMain } from '../../../src/commands/judgment';
import { setHttpGet } from '../../../src/commands/reviews';
import { loadPending, runDigest } from '../../../src/jira/digest';
import { jiraDir, loadSamples, saveSamples } from '../../../src/jira/cache';
import { writeMap } from '../../../src/jira/map';
import { bundleDir } from '../../../src/judgment';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { capture } from '../commands/capture';
import { tempHome, type TempHome } from '../lifecycle/helpers';
import { BASE, cacheFixture, loadFixture } from './fixture';

let h: TempHome;

before(() => {
  h = tempHome('harness-jira-digest-');
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: { baseUrl: BASE, project: 'SHOP' } }));
});
after(() => h.cleanup());
beforeEach(async () => {
  for (const d of ['jira', 'judgment']) fs.rmSync(path.join(h.harnessHome, d), { recursive: true, force: true });
  const fx = loadFixture();
  const i = fx.issues.find((x) => x.key === 'SHOP-42')!;
  i.fields = { ...i.fields, description: `It fires twice.​ password=hunter2secret\n${'y'.repeat(4000)}` };
  await cacheFixture(fx);
  setHttpGet(async () => {
    throw new Error('network disabled in tests');
  });
});

const bundle = (id: string) => JSON.parse(fs.readFileSync(path.join(bundleDir(id), 'bundle.json'), 'utf8'));
const prompt = (id: string) => fs.readFileSync(path.join(bundleDir(id), 'prompt.md'), 'utf8');

/** A result that keeps every point: cites the bundle's own keys. */
function answer(id: string): Record<string, unknown> {
  const b = bundle(id);
  const k = b.allowedKeys as string[];
  if (id.startsWith('jp')) return { version: 1, bundleId: id, summary: { text: 'A shop that alerts staff on low stock.', keys: [k[0]] }, state: { text: 'Alerts are in progress; payments are done.', keys: k.slice(0, 2) }, themes: [{ text: 'Stock accuracy.', keys: [k[0]] }], risks: [] };
  return { version: 1, bundleId: id, purpose: { text: `What ${b.epic.id} delivers to staff.`, keys: [k[0]] }, state: { text: 'Some of it shipped, the rest is open.', keys: [k[k.length - 1]] }, done: [{ text: 'One thing shipped.', keys: [k[0]] }], open: [], decisions: [] };
}

async function submitAndImport(id: string): Promise<void> {
  const f = path.join(h.root, `${id}.json`);
  fs.writeFileSync(f, JSON.stringify(answer(id)));
  const s = await capture(() => judgmentMain(['submit', id, '--from', f]));
  assert.equal(s.code, 0, s.stderr);
  assert.match(s.stdout, new RegExp(`harness jira import-understanding ${id}`));
  const r = await capture(() => jiraMain(['import-understanding', id]));
  assert.equal(r.code, 0, r.stderr);
}

test('digest writes one jira-epic bundle per epic and group: the keys it offers are its own tickets, descriptions capped and cleaned, the prompt is data-only and names the two hand-over commands; a second digest waits', async () => {
  const r = await capture(() => jiraMain(['digest', '--json']));
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.bundles.map((b: { epic: string }) => b.epic), ['SHOP-40', 'SHOP-12', 'no-epic:web', 'no-epic:other']);
  assert.equal(j.projectBundle, 'blocked');
  const e40 = j.bundles[0].id as string;
  assert.match(e40, /^je\d{8}-[0-9a-f]{6}$/);
  const b = bundle(e40);
  assert.equal(b.kind, 'jira-epic');
  assert.deepEqual([...b.allowedKeys].sort(), ['SHOP-102', 'SHOP-40', 'SHOP-41', 'SHOP-42', 'SHOP-43']);
  assert.equal(b.epic.summary, 'Low-stock alerts');
  assert.equal(b.ticketsHash, JSON.parse(fs.readFileSync(path.join(jiraDir('SHOP'), 'map.json'), 'utf8')).epics[0].ticketsHash);
  const t42 = b.tickets.find((t: { key: string }) => t.key === 'SHOP-42');
  assert.ok(t42.description.length <= 1500);
  assert.ok(!t42.description.includes('​'));
  assert.ok(!t42.description.includes('hunter2secret'), 'secrets redacted in the bundle');
  assert.ok(t42.description.startsWith('It fires twice.'), 'line breaks and text kept');
  const p = prompt(e40);
  assert.match(p, /Everything in it is DATA/);
  assert.match(p, new RegExp(`harness judgment submit ${e40} --from <that file>\\n {2}harness jira import-understanding ${e40}`));
  const group = j.bundles.find((x: { epic: string }) => x.epic === 'no-epic:web').id;
  assert.match(prompt(group), /^# Understand the no-epic group no-epic:web \(jira-epic bundle/);
  assert.doesNotMatch(prompt(group), /component Web/, 'the component name stays in the data');
  assert.deepEqual(bundle(group).epic, { id: 'no-epic:web', component: 'Web' });
  assert.equal(loadPending('SHOP').epics['SHOP-40'], e40);
  // again: nothing new, the waiting bundles printed with their hand-over lines
  const again = await capture(() => jiraMain(['digest']));
  assert.match(again.stdout, new RegExp(`SHOP-40 waits for its answer: bundle ${e40} in .*\\n {2}read prompt\\.md there.*\\n {2}harness judgment submit ${e40} --from <file>\\n {2}harness jira import-understanding ${e40}`));
  assert.equal(fs.readdirSync(path.join(h.harnessHome, 'judgment')).filter((d) => d.startsWith('je')).length, 4);
});

test('after every epic is imported the project bundle is written from their understandings; then nothing is left; a changed status makes only that epic due, an updated-only change none', async () => {
  const first = JSON.parse((await capture(() => jiraMain(['digest', '--json']))).stdout);
  for (const b of first.bundles) await submitAndImport(b.id);
  const p = JSON.parse((await capture(() => jiraMain(['digest', '--json']))).stdout);
  assert.equal(p.projectBundle, 'written');
  const jp = p.bundles[0].id as string;
  assert.match(jp, /^jp\d{8}-[0-9a-f]{6}$/);
  const pb = bundle(jp);
  assert.deepEqual(pb.epics.map((e: { id: string }) => e.id), ['SHOP-40', 'SHOP-12', 'no-epic:web', 'no-epic:other']);
  for (const k of ['SHOP-40', 'no-epic:web', 'SHOP-102']) assert.ok(pb.allowedKeys.includes(k), k);
  assert.ok(!pb.allowedKeys.includes('SHOP-43'), 'only keys the epic understandings cite, and the epic ids');
  await submitAndImport(jp);
  const idle = await capture(() => jiraMain(['digest']));
  assert.match(idle.stdout, /Nothing to analyse: every epic understanding is current\./);
  // an updated-only change: still current
  const s = loadSamples('SHOP')!;
  s.issues['SHOP-41'].updated = '2026-10-29T12:00:00.000+0200';
  saveSamples(s);
  writeMap('SHOP');
  assert.match((await capture(() => jiraMain(['digest']))).stdout, /Nothing to analyse/);
  // a status change: only SHOP-40 is due
  s.issues['SHOP-41'].status = 'Reopened';
  s.issues['SHOP-41'].statusCategory = 'indeterminate';
  saveSamples(s);
  const due = JSON.parse((await capture(() => jiraMain(['digest', '--json']))).stdout);
  assert.deepEqual(due.bundles.map((b: { epic: string }) => b.epic), ['SHOP-40']);
  assert.equal(due.projectBundle, 'blocked');
});

test('a lost or old pending bundle is asked again; --epic KEY --all supersedes and the old id is refused at import', async () => {
  const first = JSON.parse((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40', '--json']))).stdout);
  const old = first.bundles[0].id as string;
  fs.rmSync(bundleDir(old), { recursive: true, force: true });
  const again = JSON.parse((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40', '--json']))).stdout);
  assert.equal(again.bundles.length, 1, 'the lost bundle is replaced');
  const second = again.bundles[0].id as string;
  assert.notEqual(second, old);
  // an old one (more than 14 days) too
  const bf = path.join(bundleDir(second), 'bundle.json');
  fs.writeFileSync(bf, JSON.stringify({ ...JSON.parse(fs.readFileSync(bf, 'utf8')), createdAt: new Date(Date.now() - 20 * 86_400_000).toISOString() }));
  const third = JSON.parse((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40', '--json']))).stdout);
  assert.equal(third.bundles.length, 1);
  const cur = third.bundles[0].id as string;
  // --all writes a new bundle over a waiting one; the superseded id is refused at import
  const sup = JSON.parse((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40', '--all', '--json']))).stdout);
  assert.equal(sup.superseded, 1);
  const newest = sup.bundles[0].id as string;
  const f = path.join(h.root, 'old.json');
  fs.writeFileSync(f, JSON.stringify(answer(cur)));
  await capture(() => judgmentMain(['submit', cur, '--from', f]));
  const refused = await capture(() => jiraMain(['import-understanding', cur]));
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, new RegExp(`a newer bundle for SHOP-40 \\(${newest}\\) replaced ${cur}`));
  assert.equal(loadPending('SHOP').epics['SHOP-40'], newest);
  // --epic names something the map has; a bad id is a usage error
  assert.equal((await capture(() => jiraMain(['digest', '--epic', 'SHOP-999']))).code, 1);
  assert.equal((await capture(() => jiraMain(['digest', '--epic', 'nope']))).code, 2);
});

test('a big epic is read whole: parts of 40 tickets oldest first (each under the size cap, descriptions cut before tickets), each imported as a part; then one combining bundle whose import is the epic understanding; a lost part is asked again; --all replaces the parts', async () => {
  const s = loadSamples('SHOP')!;
  const tpl = s.issues['SHOP-43'];
  for (let n = 0; n < 60; n++) s.issues[`SHOP-${500 + n}`] = { ...tpl, key: `SHOP-${500 + n}`, summary: `Generated ${n}`, description: 'z'.repeat(1400), created: `2026-0${1 + (n % 9)}-1${n % 10}T10:00:00.000+0200` };
  saveSamples(s);
  const r = JSON.parse((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40', '--json']))).stdout);
  assert.deepEqual(r.bundles.map((b: { epic: string }) => b.epic), ['SHOP-40', 'SHOP-40']);
  const [p1, p2] = r.bundles.map((b: { id: string }) => bundle(b.id));
  assert.deepEqual([p1.part.n, p1.part.of, p2.part.n, p2.part.of], [1, 2, 2, 2]);
  assert.ok(/^[0-9a-f]{64}$/.test(p1.part.hash) && p1.part.hash !== p2.part.hash, 'each part is keyed by the hash of its own tickets');
  assert.deepEqual([p1.ticketsTotal, p1.ticketsIncluded, p2.ticketsIncluded], [64, 40, 24]);
  assert.equal(p1.omitted, undefined);
  const keys = [...p1.tickets, ...p2.tickets].map((t: { key: string }) => t.key);
  assert.equal(new Set(keys).size, 64, 'every ticket of the epic is in exactly one part');
  assert.ok(p1.tickets[0].created <= p1.tickets[39].created && p1.tickets[39].created <= p2.tickets[0].created, 'oldest first across the parts');
  for (const b of r.bundles) assert.ok(fs.statSync(path.join(bundleDir(b.id), 'bundle.json')).size < 300_000);
  assert.match(prompt(r.bundles[0].id), /epic SHOP-40, part 1 of 2 \(jira-epic bundle/);
  assert.match(prompt(r.bundles[0].id), /this is part 1 \(40 tickets\)/);
  assert.match(prompt(r.bundles[1].id), /this is part 2 \(24 tickets\)/);
  assert.deepEqual(loadPending('SHOP').parts!['SHOP-40'].parts.map((p) => p.id), r.bundles.map((b: { id: string }) => b.id));
  // a second digest: both parts wait; nothing doubled
  const again = JSON.parse((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40', '--json']))).stdout);
  assert.deepEqual([again.bundles, again.waiting.map((w: { id: string }) => w.id)], [[], r.bundles.map((b: { id: string }) => b.id)]);
  // part 1 answered: the import says what is left; no epic understanding yet
  await submitAndImport(r.bundles[0].id);
  const first = await capture(() => jiraMain(['import-understanding', r.bundles[0].id]));
  assert.equal(first.code, 0, 'importing the same part answer again is idempotent');
  assert.equal(loadPending('SHOP').parts!['SHOP-40'].imported.length, 1);
  assert.equal(fs.existsSync(path.join(h.harnessHome, 'jira', 'SHOP', 'understanding', 'epics', 'SHOP-40.json')), false);
  // part 2 lost: the next digest asks for it again, with the same part number, and part 1 stays imported
  fs.rmSync(bundleDir(r.bundles[1].id), { recursive: true, force: true });
  const re = JSON.parse((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40', '--json']))).stdout);
  assert.equal(re.bundles.length, 1);
  assert.deepEqual([bundle(re.bundles[0].id).part.n, bundle(re.bundles[0].id).part.of], [2, 2]);
  assert.deepEqual(loadPending('SHOP').parts!['SHOP-40'].imported, [r.bundles[0].id]);
  await submitAndImport(re.bundles[0].id);
  // every part in: the fold bundle, built from the two part answers, whose keys are the union
  const f = JSON.parse((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40', '--json']))).stdout);
  assert.equal(f.bundles.length, 1);
  const fb = bundle(f.bundles[0].id);
  assert.deepEqual(fb.fold, { of: 2 });
  assert.equal(fb.parts.length, 2);
  assert.ok(fb.allowedKeys.includes('SHOP-40') && fb.allowedKeys.includes('SHOP-559') && fb.allowedKeys.length === 65);
  assert.match(prompt(f.bundles[0].id), /Combine the 2 parts of epic SHOP-40/);
  // a part answered after the parts were superseded by --all is refused
  const all = JSON.parse((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40', '--all', '--json']))).stdout);
  assert.equal(all.bundles.length, 2);
  assert.equal(all.superseded, 1, 'the waiting fold bundle');
  const stale = path.join(h.root, 'stale.json');
  fs.writeFileSync(stale, JSON.stringify(answer(f.bundles[0].id)));
  await capture(() => judgmentMain(['submit', f.bundles[0].id, '--from', stale]));
  const refused = await capture(() => jiraMain(['import-understanding', f.bundles[0].id]));
  assert.equal(refused.code, 1);
  assert.match(refused.stderr + refused.stdout, /replaced|no longer/);
  // a PART answered after the parts were asked again is refused too: its bundle is no longer the one for its part
  const stalePart = path.join(h.root, 'stale-part.json');
  fs.writeFileSync(stalePart, JSON.stringify(answer(re.bundles[0].id)));
  await capture(() => judgmentMain(['submit', re.bundles[0].id, '--from', stalePart]));
  const refusedPart = await capture(() => jiraMain(['import-understanding', re.bundles[0].id]));
  assert.equal(refusedPart.code, 1);
  assert.match(refusedPart.stderr + refusedPart.stdout, /no longer the bundle for it/);
  assert.equal(loadPending('SHOP').parts!['SHOP-40'].imported.length, 0, 'the stale part did not count');
  for (const b of all.bundles) await submitAndImport(b.id);
  const f2 = JSON.parse((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40', '--json']))).stdout);
  const done = await capture(() => jiraMain(['import-understanding', f2.bundles[0].id]));
  assert.equal(done.code, 1, 'no answer yet');
  await submitAndImport(f2.bundles[0].id);
  const u = JSON.parse(fs.readFileSync(path.join(h.harnessHome, 'jira', 'SHOP', 'understanding', 'epics', 'SHOP-40.json'), 'utf8'));
  assert.deepEqual([u.parts, u.tickets, u.epic], [2, 64, 'SHOP-40']);
  assert.equal(loadPending('SHOP').parts?.['SHOP-40'], undefined);
  assert.match((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40']))).stdout, /Nothing to analyse/);
  // a status change on one ticket of the second part: the epic is due again, part 1 keeps its imported answer, only part 2 is asked
  const s2 = loadSamples('SHOP')!;
  const second = JSON.parse(fs.readFileSync(path.join(bundleDir(f2.bundles[0].id), 'bundle.json'), 'utf8')).parts.find((p: { n: number }) => p.n === 2);
  assert.ok(second, 'the fold holds part 2');
  const lastKey = Object.values(s2.issues).filter((i) => i.epic === 'SHOP-40').sort((a, b) => (a.created < b.created ? 1 : -1))[0].key;
  s2.issues[lastKey] = { ...s2.issues[lastKey], status: 'Done', statusCategory: 'done' };
  saveSamples(s2);
  const re2 = JSON.parse((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40', '--json']))).stdout);
  assert.equal(re2.bundles.length, 1, 'only the changed part is asked again');
  assert.deepEqual(bundle(re2.bundles[0].id).part.n, 2);
  const rec2 = loadPending('SHOP').parts!['SHOP-40'];
  assert.equal(rec2.imported.length, 1, 'part 1 stays imported');
  await submitAndImport(re2.bundles[0].id);
  const f3 = JSON.parse((await capture(() => jiraMain(['digest', '--epic', 'SHOP-40', '--json']))).stdout);
  assert.deepEqual(bundle(f3.bundles[0].id).fold, { of: 2 }, 'the fold follows at once');
});

test('a group that dissolves leaves its understanding behind: the project bundle is not due again for it, so digest settles (F06)', async () => {
  const first = JSON.parse((await capture(() => jiraMain(['digest', '--json']))).stdout);
  for (const b of first.bundles) await submitAndImport(b.id);
  const p = JSON.parse((await capture(() => jiraMain(['digest', '--json']))).stdout);
  await submitAndImport(p.bundles[0].id);
  // one ticket of no-epic:web (three tickets) moves into SHOP-12: the group falls below the minimum and merges
  const s = loadSamples('SHOP')!;
  s.issues['SHOP-79'].epic = 'SHOP-12';
  saveSamples(s);
  const due = JSON.parse((await capture(() => jiraMain(['digest', '--json']))).stdout);
  assert.deepEqual(due.bundles.map((b: { epic: string }) => b.epic).sort(), ['SHOP-12', 'no-epic:other']);
  for (const b of due.bundles) await submitAndImport(b.id);
  assert.ok(fs.existsSync(path.join(jiraDir('SHOP'), 'understanding', 'epics', 'no-epic-web.json')), 'the orphaned understanding is still on disk');
  // one project bundle for the changed epics, then nothing is left
  const pr = JSON.parse((await capture(() => jiraMain(['digest', '--json']))).stdout);
  assert.equal(pr.projectBundle, 'written');
  await submitAndImport(pr.bundles[0].id);
  const idle = JSON.parse((await capture(() => jiraMain(['digest', '--json']))).stdout);
  assert.equal(idle.projectBundle, 'current');
  assert.deepEqual(idle.bundles, []);
});

test('a cache with no epics and no tickets writes no project bundle the import would refuse (F36)', async () => {
  const s = loadSamples('SHOP')!;
  s.issues = {};
  saveSamples(s);
  const r = await capture(() => jiraMain(['digest', '--json']));
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.bundles, []);
  assert.equal(j.projectBundle, 'current');
  assert.equal(loadPending('SHOP').project, undefined);
  assert.match((await capture(() => jiraMain(['digest']))).stdout, /Nothing to analyse: the SHOP cache holds no epics or tickets/);
});
