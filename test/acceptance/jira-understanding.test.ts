/**
 * The Jira workstreams end to end, in process, in a throwaway home with the HTTP layer mocked
 * (never the network): `jira fetch` (3 pages) -> `practice` -> `map` -> `digest` (a bundle per
 * epic and group) -> hand-written answers through `judgment submit` -> `import-understanding`
 * -> `digest` (the project bundle) -> submit/import -> `jira show SHOP` (shown once) ->
 * `intake --jira SHOP-102` with the Epic block (the labelled state, no run line) -> `jira draft`
 * -> the body edited -> `draft --check` (Draft OK) -> `create --draft --yes` (mocked POST, the
 * record) -> `report --check-scrub`. No HTTP call between the fetch and the intake, none between
 * the intake and the create; no ticket text in the instrumentation log.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as jiraMain } from '../../src/commands/jira';
import { main as judgmentMain } from '../../src/commands/judgment';
import { main as intakeMain } from '../../src/commands/intake';
import { main as reportMain } from '../../src/commands/report';
import { setHttpGet, setHttpPost } from '../../src/commands/reviews';
import { bundleDir } from '../../src/judgment';
import { defaultConfig, saveConfig } from '../../src/lib/config';
import { logsDir } from '../../src/lib/paths';
import { capture } from '../unit/commands/capture';
import { gitRepo, tempHome } from '../unit/lifecycle/helpers';
import { BASE, jiraMock, loadFixture, TOKEN } from '../unit/jira/fixture';

test('Jira end to end: fetch, practice, map, digest and import (epics then the project), the Epic block of a brief, a draft checked and created', async () => {
  const h = tempHome('harness-jira-e2e-');
  delete process.env.HARNESS_NO_INSTRUMENT;
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  const restoreGet = setHttpGet(async () => {
    throw new Error('no network');
  });
  const restorePost = setHttpPost(async () => {
    throw new Error('no network');
  });
  try {
    saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: { baseUrl: BASE, project: 'SHOP' } }));
    // 250 tickets: the fixture's 14 and stories in SHOP-40
    const fx = loadFixture();
    const tpl = fx.issues.find((i) => i.key === 'SHOP-43')!;
    for (let n = 0; n < 236; n++) {
      const iso = new Date(Date.UTC(2026, 5, 1, 0, n)).toISOString().replace('Z', '+0000');
      fx.issues.push({ id: String(20000 + n), key: `SHOP-${1000 + n}`, fields: { ...tpl.fields, summary: `Generated ${n}`, updated: iso, created: iso } });
    }
    const seen: string[] = [];
    setHttpGet(jiraMock(fx, seen));
    const f = await capture(() => jiraMain(['fetch', '--from', 'SHOP-102']));
    assert.equal(f.code, 0, f.stderr);
    assert.equal(seen.filter((u) => u.includes('/rest/api/2/search')).length, 3);
    const afterFetch = seen.length;

    for (const sub of ['practice', 'map']) assert.equal((await capture(() => jiraMain([sub]))).code, 0, sub);
    const d = JSON.parse((await capture(() => jiraMain(['digest', '--json']))).stdout);
    // SHOP-40 holds 240 tickets: six parts of 40 (every ticket is read), then one combining bundle; the others fit one bundle
    assert.deepEqual(d.bundles.map((b: { epic: string }) => b.epic), [...Array(6).fill('SHOP-40'), 'SHOP-12', 'no-epic:web', 'no-epic:other']);
    const partsOf40 = d.bundles.filter((b: { epic: string }) => b.epic === 'SHOP-40').map((b: { id: string }) => JSON.parse(fs.readFileSync(path.join(bundleDir(b.id), 'bundle.json'), 'utf8')));
    assert.deepEqual(partsOf40.map((b: { part: { n: number; of: number } }) => ({ n: b.part.n, of: b.part.of })), Array.from({ length: 6 }, (_, i) => ({ n: i + 1, of: 6 })));
    assert.equal(new Set(partsOf40.flatMap((b: { tickets: Array<{ key: string }> }) => b.tickets.map((t) => t.key))).size, 240, 'the parts cover every ticket of the epic once');
    const answer = async (id: string, result: Record<string, unknown>) => {
      const file = path.join(h.root, `${id}.json`);
      fs.writeFileSync(file, JSON.stringify({ version: 1, bundleId: id, ...result }));
      assert.equal((await capture(() => judgmentMain(['submit', id, '--from', file]))).code, 0);
      const r = await capture(() => jiraMain(['import-understanding', id]));
      assert.equal(r.code, 0, r.stderr);
      return r.stdout;
    };
    const answerEpic = async (b: { id: string; epic: string }) => {
      const keys = JSON.parse(fs.readFileSync(path.join(bundleDir(b.id), 'bundle.json'), 'utf8')).allowedKeys as string[];
      return answer(b.id, { purpose: { text: `What ${b.epic} delivers, in one line.`, keys: [keys[0]] }, state: { text: b.epic === 'SHOP-40' ? 'Thresholds shipped; the dashboard is the open part.' : 'Mostly done.', keys: [keys[keys.length - 1]] }, done: [{ text: 'Something shipped.', keys: [keys[0]] }] });
    };
    for (const b of d.bundles) {
      const out = await answerEpic(b);
      if (b.epic === 'SHOP-40') assert.match(out, /Imported part \d of 6 of SHOP-40/);
    }
    // the parts are in: the next digest asks for the combining bundle of SHOP-40 only, then the project
    const fold = JSON.parse((await capture(() => jiraMain(['digest', '--json']))).stdout);
    assert.deepEqual(fold.bundles.map((b: { epic: string }) => b.epic), ['SHOP-40']);
    const fb = JSON.parse(fs.readFileSync(path.join(bundleDir(fold.bundles[0].id), 'bundle.json'), 'utf8'));
    assert.deepEqual(fb.fold, { of: 6 });
    assert.equal(fb.parts.length, 6);
    assert.match(await answerEpic(fold.bundles[0]), /Imported the understanding of SHOP-40 \(combined from 6 parts\)/);
    const p = JSON.parse((await capture(() => jiraMain(['digest', '--json']))).stdout);
    assert.equal(p.projectBundle, 'written');
    const imported = await answer(p.bundles[0].id, { summary: { text: 'A shop that alerts its staff on low stock.', keys: ['SHOP-40'] }, state: { text: 'Alerts in progress, payments done.', keys: ['SHOP-40', 'SHOP-12'] }, themes: [{ text: 'Stock accuracy.', keys: ['SHOP-40'] }] });
    assert.match(imported, /Show it to the user: harness jira show SHOP/);
    assert.match((await capture(() => jiraMain(['digest']))).stdout, /Nothing to analyse/);
    const shown = await capture(() => jiraMain(['show', 'SHOP']));
    assert.match(shown.stdout, /^# SHOP: the project as understood on/);
    assert.equal(seen.length, afterFetch, 'no Jira call after the fetch');

    // the brief of SHOP-102 carries the Epic block from the cache
    const repo = gitRepo(path.join(h.workspace, 'shopweb'));
    const intake = await capture(() => intakeMain(['--jira', 'SHOP-102', '--repo', repo]));
    assert.match(intake.stdout, /\nEpic: SHOP-40 "Low-stock alerts" \(In Progress\): 240 tickets, 1 done, 2 in progress, 237 to do; siblings SHOP-41, SHOP-42, SHOP-43, SHOP-1000 \(\+235\)\n {2}State \(agent-written from the Jira cache, unverified\): Thresholds shipped; the dashboard is the open part\. \(understood \d{4}-\d{2}-\d{2}; Jira cache 0 days old\)\n {2}Project understanding of SHOP shown to the user \(their notes file is empty: .*notes\.txt\)\n\n/);
    assert.doesNotMatch(intake.stdout, /run: harness jira/);
    const afterIntake = seen.length;

    // a follow-up drafted, checked, created
    const dr = JSON.parse((await capture(() => jiraMain(['draft', '--for', 'SHOP-102', '--summary', 'Cache the stock list', '--json']))).stdout);
    const t = fs.readFileSync(dr.file, 'utf8');
    fs.writeFileSync(dr.file, `${t.slice(0, t.indexOf('\n\n'))}\n\n## Description\nThe stock list is **slow**.\n\n## Acceptance Criteria\n1. p95 under 200 ms\n`);
    const check = await capture(() => jiraMain(['draft', '--check', dr.file]));
    assert.equal(check.code, 0, check.stdout + check.stderr);
    assert.match(check.stdout, /Draft OK\. Next: harness jira create --draft ".*" --yes/);
    const posts: string[] = [];
    setHttpPost(async (url, _h, body) => {
      posts.push(body);
      return { status: 201, headers: {}, body: url.endsWith('/issue') ? JSON.stringify({ key: 'SHOP-310' }) : '{}' };
    });
    const created = await capture(() => jiraMain(['create', '--draft', dr.file, '--yes']));
    assert.equal(created.code, 0, created.stderr);
    assert.match(created.stdout, /Ticket as Jira will receive it[\s\S]*Created SHOP-310/);
    assert.equal(JSON.parse(posts[0]).fields.description, 'The stock list is *slow*.\n\nh2. Acceptance Criteria\n# p95 under 200 ms');
    assert.equal(JSON.parse(fs.readFileSync(dr.file.replace(/\.ticket\.txt$/, '.ticket.created.json'), 'utf8')).key, 'SHOP-310');
    assert.equal(seen.length, afterIntake, 'no Jira read between the intake and the create');
    assert.equal((await capture(() => jiraMain(['create', '--draft', dr.file, '--yes']))).code, 1, 'a second create is refused');

    // the report stays code-free
    const scrub = await capture(() => reportMain(['--check-scrub', '--workspace', h.workspace]));
    assert.equal(scrub.code, 0, scrub.stdout + scrub.stderr);
    const log = fs.readFileSync(path.join(logsDir(), 'events.jsonl'), 'utf8');
    for (const w of ['Low-stock', 'Thresholds shipped', 'Cache the stock list', 'SHOP-102', 'Alice']) assert.ok(!log.includes(w), w);
    for (const e of ['jira.fetch', 'jira.practice', 'jira.map', 'jira.digest', 'jira.import-understanding', 'jira.draft', 'jira.create']) assert.match(log, new RegExp(`"event":"${e.replace('.', '\\.')}"`), e);
  } finally {
    setHttpGet(restoreGet);
    setHttpPost(restorePost);
    delete process.env.HARNESS_JIRA_TOKEN;
    process.env.HARNESS_NO_INSTRUMENT = '1';
    h.cleanup();
  }
});
