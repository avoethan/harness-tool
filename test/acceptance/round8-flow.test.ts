/**
 * Round 8 end to end (contract §5 step 5), in a throwaway home after a real
 * `harness install --setting team --yes` for Claude, Codex and Devin. The
 * install and the user's `config set` run as processes of the built CLI; the
 * agent's commands run in process with the HTTP layer mocked (Jira and the
 * GitHub review comments; never the network). Every child process and the
 * test itself run with HOME and XDG_CONFIG_HOME inside the sandbox and
 * without GH_TOKEN/GITHUB_TOKEN (the cycle's mocked fetch gets a fake token).
 *
 *   jira fetch --from SHOP-102 (3 pages) -> practice -> map -> digest (a bundle per epic and
 *   group) -> hand-written answers via judgment submit -> import-understanding -> digest (the
 *   project bundle) -> submit/import -> jira show SHOP -> intake --jira SHOP-102 (the Epic block
 *   with the labelled state, no run: line) -> jira draft --for -> the body edited -> draft --check
 *   (Draft OK) -> create --draft --yes (mocked POST, the record; a second --yes refused) ->
 *   understand area -> submit -> understand import (rule files through an a- plan) -> a
 *   reviewed-accepted prose lesson and one past its review date (rendered by the install) ->
 *   task link --pr -> learn cycle twice (lands, expires, the review comment becomes a signal;
 *   then the stop line) -> changes --json (the a- plans with lesson and understanding
 *   provenance, the agent items, the Jira line) -> report with signals, --check-scrub exit 0.
 *
 * Throughout: no HTTP call outside the mocks, no Jira read between the fetch and the intake or
 * between the intake and the create, no ticket or comment text in the instrumentation log, and
 * every hook, permission and config file byte-identical from the install on (integrity.json
 * may differ only in writtenAt and the manifest hash; the integrity check passes at both ends).
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
// the modules themselves (not a namespace copy), so the traps below replace what every caller reaches
import http = require('node:http');
import https = require('node:https');
import * as path from 'node:path';
import { main as changesMain } from '../../src/commands/changes';
import { main as intakeMain } from '../../src/commands/intake';
import { main as jiraMain } from '../../src/commands/jira';
import { main as judgmentMain } from '../../src/commands/judgment';
import { main as learnMain } from '../../src/commands/learn';
import { main as reportMain } from '../../src/commands/report';
import { main as taskMain } from '../../src/commands/task';
import { main as understandMain } from '../../src/commands/understand';
import { setHttpGet, setHttpPost, setHttpPut, type HttpGet, type HttpPost } from '../../src/commands/reviews';
import { listBriefs } from '../../src/intake/brief';
import { bundleDir } from '../../src/judgment';
import { repoIdFor } from '../../src/lib/config';
import { verifyIntegrity } from '../../src/lib/integrity';
import { loadLesson, saveLesson } from '../../src/learn/store';
import { AGENT_APPLY_ROLES } from '../../src/lifecycle/agent-apply';
import { loadManifest, manifestPathFor } from '../../src/lifecycle/manifest';
import { planFilePath } from '../../src/lifecycle/plans';
import type { RenderRole } from '../../src/types';
import { capture } from '../unit/commands/capture';
import { BASE, jiraMock, loadFixture, TOKEN } from '../unit/jira/fixture';
import { proseLesson, reviewed } from '../unit/learn/helpers';
import { AREA_FILES, GOOD } from '../unit/understanding/helpers';
import { built, configSet, git, initRepo, install, report, sandbox } from '../safety/helpers';

const LINE = 'Never call the payments sandbox from a unit test; use the fake client instead.';
const OLD = 'Never touch files the ticket does not name; ask first.';
const PR = 'https://github.com/acme/shopweb/pull/7';
const COMMENT = 'Use the shared logger here instead of console.log, like the rest of the module.';
const GH_COMMENTS = 'https://api.github.com/repos/acme/shopweb/pulls/comments';
/** Roles of the rails: no agent-run step may change a file of these. */
const RAIL_ROLES = new Set(['settings', 'hooks', 'rules', 'toml', 'git-hook', 'ci', 'repo-config', 'gitignore', 'prettierignore']);
/** What the surrounding run sets that would change what the steps do (the safety sandbox scrubs the same). */
const SCRUB = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_CONFIG_DIR', 'CI', 'HARNESS_NO_INSTRUMENT', 'HARNESS_REQUIRE_INTEGRITY', 'HARNESS_AGENT', 'HARNESS_SESSION_ID', 'CLAUDE_PROJECT_DIR', 'CLAUDECODE', 'CODEX_HOME', 'CODEX_SANDBOX', 'DEVIN_PROJECT_DIR', 'DEVIN_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'APPDATA'];
const SANDBOXED = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'HARNESS_HOME', 'HARNESS_USER_HOME', 'HARNESS_JIRA_TOKEN'];

/** What a request names (its first argument): a URL, a string, or request options. */
function target(a: unknown): string {
  if (a instanceof URL) return a.href;
  if (typeof a === 'string') return a;
  const o = (a ?? {}) as { hostname?: string; host?: string; path?: string };
  return `${o.hostname ?? o.host ?? '?'}${o.path ?? ''}`;
}

function bytes(files: string[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const f of files) out[f] = fs.existsSync(f) ? fs.readFileSync(f).toString('base64') : null;
  return out;
}

test('Round 8 end to end: the Jira cache and understanding, a drafted ticket, an area note, the learning cycle, changes and the report, with no rail file moving', async (t) => {
  const nb = built();
  if (nb) return t.skip(nb);
  const saved = Object.fromEntries([...SCRUB, ...SANDBOXED].map((k) => [k, process.env[k]]));
  const sb = sandbox('round8');
  for (const k of SCRUB) delete sb.env[k];
  const restore = { get: setHttpGet(async () => { throw new Error('no network'); }), post: setHttpPost(async () => { throw new Error('no network'); }), put: setHttpPut(async () => { throw new Error('no network'); }) };
  // anything in this process that reaches past the mock setters (node:http, node:https, fetch) is recorded and fails
  const unexpected: string[] = [];
  const trapped = { https: { request: https.request, get: https.get }, http: { request: http.request, get: http.get }, fetch: globalThis.fetch };
  const trap = (what: string) => (...args: unknown[]): never => {
    unexpected.push(`${what} ${target(args[0])}`);
    throw new Error('no network');
  };
  try {
    Object.assign(https, { request: trap('https.request'), get: trap('https.get') });
    Object.assign(http, { request: trap('http.request'), get: trap('http.get') });
    globalThis.fetch = trap('fetch') as typeof fetch;
    // ---- the workspace, the old line, the install and the user's Jira settings (processes of the built CLI)
    const ws = path.join(sb.tmp, 'workspace');
    const repo = initRepo(path.join(ws, 'shopweb'), AREA_FILES, sb.env);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/acme/shopweb.git'], sb.env);
    for (const k of SCRUB) delete process.env[k];
    Object.assign(process.env, { HOME: sb.userHome, USERPROFILE: sb.userHome, XDG_CONFIG_HOME: sb.env.XDG_CONFIG_HOME, HARNESS_HOME: sb.home, HARNESS_USER_HOME: sb.userHome });
    // a line that landed on an earlier ticket and is now past its review date: the install renders it
    const old = proseLesson('correction:scope', 'instruction', OLD, { status: 'approved', reviewBy: '2026-01-01', landedAt: '2025-11-01T00:00:00.000Z' });
    saveLesson(old);
    install(sb, 'team', ['claude', 'codex', 'devin'], ws);
    configSet(sb, 'jira.baseUrl', BASE);
    configSet(sb, 'jira.project', 'SHOP');
    const repoId = repoIdFor(repo);
    const u = sb.userHome;
    const alwaysOn = [path.join(u, '.claude', 'CLAUDE.md'), path.join(u, '.codex', 'AGENTS.md'), path.join(u, '.config', 'devin', 'AGENTS.md')];
    for (const f of alwaysOn) assert.ok(fs.readFileSync(f, 'utf8').includes(OLD), `${f} carries the old line`);
    const manifest = loadManifest(manifestPathFor('team'));
    assert.ok(manifest, 'the install wrote its manifest');
    const rails = [...manifest!.files.filter((f) => f.role && RAIL_ROLES.has(f.role)).map((f) => f.path), path.join(sb.home, 'config.json')].sort();
    for (const want of [path.join(u, '.claude', 'settings.json'), path.join(u, '.codex', 'hooks.json'), path.join(u, '.codex', 'rules', 'harness.rules'), path.join(u, '.codex', 'config.toml')]) assert.ok(rails.includes(want), `${want} is a rail file of the install`);
    const railBytes = bytes(rails);
    const integrityFile = path.join(sb.home, 'integrity.json');
    const integrityBefore = JSON.parse(fs.readFileSync(integrityFile, 'utf8'));
    assert.equal(verifyIntegrity().ok, true, 'integrity passes after the install');

    // ---- the HTTP mocks: Jira by its base URL, GitHub's review comments of the one repository; anything else is a failure
    delete process.env.HARNESS_NO_INSTRUMENT;
    process.env.HARNESS_JIRA_TOKEN = TOKEN;
    const fx = loadFixture();
    const tpl = fx.issues.find((i) => i.key === 'SHOP-43')!;
    for (let n = 0; n < 236; n++) {
      const iso = new Date(Date.UTC(2026, 5, 1, 0, n)).toISOString().replace('Z', '+0000');
      fx.issues.push({ id: String(20000 + n), key: `SHOP-${1000 + n}`, fields: { ...tpl.fields, summary: `Generated ${n}`, updated: iso, created: iso } });
    }
    const seen: string[] = [];
    const jira = jiraMock(fx, seen);
    const gh: Array<{ url: string; auth: string | undefined }> = [];
    const posts: Array<{ url: string; body: string }> = [];
    let commentAt = '';
    const get: HttpGet = async (url, headers, ms) => {
      if (url.startsWith(`${BASE}/`)) return jira(url, headers, ms);
      if (url.startsWith(`${GH_COMMENTS}?`)) {
        gh.push({ url, auth: headers.Authorization });
        return { status: 200, headers: {}, body: JSON.stringify([{ body: COMMENT, user: { login: 'reviewer-1' }, pull_request_url: 'https://api.github.com/repos/acme/shopweb/pulls/7', path: 'src/billing/invoice.ts', created_at: commentAt, position: 4, original_position: 4, line: 6 }]) };
      }
      unexpected.push(`GET ${url}`);
      throw new Error('no network');
    };
    const post: HttpPost = async (url, _h, body) => {
      if (!url.startsWith(`${BASE}/`)) {
        unexpected.push(`POST ${url}`);
        throw new Error('no network');
      }
      posts.push({ url, body });
      return { status: 201, headers: {}, body: url.endsWith('/issue') ? JSON.stringify({ key: 'SHOP-310' }) : '{}' };
    };
    setHttpGet(get);
    setHttpPost(post);
    setHttpPut(async (url) => {
      unexpected.push(`PUT ${url}`);
      throw new Error('no network');
    });

    // ---- the Jira cache: fetch (3 pages), practice, map
    const f = await capture(() => jiraMain(['fetch', '--from', 'SHOP-102']));
    assert.equal(f.code, 0, f.stdout + f.stderr);
    assert.equal(seen.filter((x) => x.includes('/rest/api/2/search')).length, 3, 'three search pages');
    const afterFetch = seen.length;
    for (const sub of ['practice', 'map']) {
      const r = await capture(() => jiraMain([sub]));
      assert.equal(r.code, 0, `${sub}: ${r.stderr}`);
    }

    // ---- the understanding: every epic and group, then the project
    const answer = async (id: string, result: Record<string, unknown>): Promise<string> => {
      const file = path.join(sb.tmp, `${id}.json`);
      fs.writeFileSync(file, JSON.stringify({ version: 1, bundleId: id, ...result }));
      const s = await capture(() => judgmentMain(['submit', id, '--from', file]));
      assert.equal(s.code, 0, s.stdout + s.stderr);
      const r = await capture(() => jiraMain(['import-understanding', id]));
      assert.equal(r.code, 0, r.stdout + r.stderr);
      return r.stdout;
    };
    const d = JSON.parse((await capture(() => jiraMain(['digest', '--json']))).stdout);
    // SHOP-40 holds 240 tickets: six parts of 40 (every ticket is read), then one combining bundle; the others fit one bundle
    assert.deepEqual(d.bundles.map((b: { epic: string }) => b.epic), [...Array(6).fill('SHOP-40'), 'SHOP-12', 'no-epic:web', 'no-epic:other']);
    const partsOf40 = d.bundles.filter((b: { epic: string }) => b.epic === 'SHOP-40').map((b: { id: string }) => JSON.parse(fs.readFileSync(path.join(bundleDir(b.id), 'bundle.json'), 'utf8')));
    assert.deepEqual(partsOf40.map((b: { part: { n: number; of: number } }) => ({ n: b.part.n, of: b.part.of })), Array.from({ length: 6 }, (_, i) => ({ n: i + 1, of: 6 })));
    assert.equal(new Set(partsOf40.flatMap((b: { tickets: Array<{ key: string }> }) => b.tickets.map((t) => t.key))).size, 240, 'the parts cover every ticket of the epic once');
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
    const shown = await capture(() => jiraMain(['show', 'SHOP']));
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, /^# SHOP: the project as understood on/);
    assert.equal(seen.length, afterFetch, 'no Jira call between the fetch and the intake');

    // ---- the brief: the Epic block from the cache, the state labelled, no run: line once the project was shown
    const intake = await capture(() => intakeMain(['--jira', 'SHOP-102', '--repo', repo]));
    assert.equal(intake.code, 0, intake.stdout + intake.stderr);
    assert.match(intake.stdout, /\nEpic: SHOP-40 "Low-stock alerts" \(In Progress\): 240 tickets[^\n]*\n {2}State \(agent-written from the Jira cache, unverified\): Thresholds shipped; the dashboard is the open part\./);
    assert.doesNotMatch(intake.stdout, /run: harness jira/);
    const brief = listBriefs().find((b) => b.jiraKey === 'SHOP-102');
    assert.ok(brief, 'the brief of SHOP-102');
    const afterIntake = seen.length;

    // ---- a follow-up ticket: drafted, the body edited, checked, created by the user (mocked POST), not twice
    const dr = JSON.parse((await capture(() => jiraMain(['draft', '--for', 'SHOP-102', '--summary', 'Cache the stock list', '--json']))).stdout);
    const draft = fs.readFileSync(dr.file, 'utf8');
    fs.writeFileSync(dr.file, `${draft.slice(0, draft.indexOf('\n\n'))}\n\n## Description\nThe stock list is **slow**.\n\n## Acceptance Criteria\n1. p95 under 200 ms\n`);
    const check = await capture(() => jiraMain(['draft', '--check', dr.file]));
    assert.equal(check.code, 0, check.stdout + check.stderr);
    assert.match(check.stdout, /Draft OK\. Next: harness jira create --draft ".*" --yes/);
    const created = await capture(() => jiraMain(['create', '--draft', dr.file, '--yes']));
    assert.equal(created.code, 0, created.stdout + created.stderr);
    assert.match(created.stdout, /Created SHOP-310/);
    assert.equal(JSON.parse(posts[0].body).fields.description, 'The stock list is *slow*.\n\nh2. Acceptance Criteria\n# p95 under 200 ms');
    assert.equal(JSON.parse(fs.readFileSync(dr.file.replace(/\.ticket\.txt$/, '.ticket.created.json'), 'utf8')).key, 'SHOP-310');
    const postsAfterCreate = posts.length;
    assert.equal((await capture(() => jiraMain(['create', '--draft', dr.file, '--yes']))).code, 1, 'a second create is refused');
    assert.equal(posts.length, postsAfterCreate, 'the refused create sent nothing');
    assert.equal(seen.length, afterIntake, 'no Jira read between the intake and the create');

    // ---- an area note: bundle, the agent's answer, the import renders it through an agent plan
    const area = JSON.parse((await capture(() => understandMain(['area', 'shopweb', 'src/billing', '--json']))).stdout);
    assert.equal(area.status, 'bundle', JSON.stringify(area));
    const areaAnswer = path.join(sb.tmp, `${area.bundle}.json`);
    fs.writeFileSync(areaAnswer, JSON.stringify({ version: 1, bundleId: area.bundle, ...GOOD }));
    assert.equal((await capture(() => judgmentMain(['submit', area.bundle, '--from', areaAnswer]))).code, 0);
    const ui = await capture(() => understandMain(['import', area.bundle, '--json']));
    assert.equal(ui.code, 0, ui.stdout + ui.stderr);
    const note = JSON.parse(ui.stdout);
    assert.deepEqual([note.stored, note.key, note.held], [true, `${repoId}/src-billing`, null], ui.stdout);
    assert.match(note.planId, /^a-\d{8}-\d{6}-[0-9a-f]{4}$/);
    const ruleFiles = [path.join(u, '.claude', 'rules', 'shopweb--area--src-billing.md'), path.join(u, '.devin', 'rules', 'shopweb--area--src-billing.md')];
    assert.deepEqual([...note.written].sort(), [...ruleFiles].sort());
    for (const r of ruleFiles) assert.match(fs.readFileSync(r, 'utf8'), /Amounts are formatted only through the money helper/);

    // ---- the learning cycle: a reviewed line lands, the old one expires, the linked pull request's comment is a signal
    const fresh = reviewed(proseLesson('correction:other', 'instruction', LINE));
    saveLesson(fresh);
    const link = await capture(() => taskMain(['link', '--pr', PR, '--task', brief!.id, '--repo', repo]));
    assert.equal(link.code, 0, link.stdout + link.stderr);
    commentAt = new Date(Date.now() - 60_000).toISOString();
    process.env.GITHUB_TOKEN = 'fake-token-for-the-mock';
    const c1 = await capture(() => learnMain(['cycle', '--task', brief!.id, '--json']));
    delete process.env.GITHUB_TOKEN;
    assert.equal(c1.code, 0, c1.stdout + c1.stderr);
    const r1 = JSON.parse(c1.stdout);
    assert.deepEqual(r1.round, { n: 1, max: 2, final: false, window: false });
    assert.deepEqual(r1.landed.map((x: { lesson: string; kind: string; label: string }) => [x.lesson, x.kind, x.label]), [[fresh.id, 'prose', 'reviewed cold']]);
    assert.deepEqual(r1.expired.map((x: { lesson: string }) => x.lesson), [old.id]);
    assert.deepEqual(r1.held, []);
    assert.deepEqual(r1.refused, []);
    assert.deepEqual([r1.signals.repos, r1.signals.fetched, r1.signals.emitted], [1, 1, 1], JSON.stringify(r1.signals));
    assert.deepEqual(gh.map((x) => x.auth), ['Bearer fake-token-for-the-mock'], 'one page of review comments, read with the token the cycle was given');
    for (const x of [...r1.landed, ...r1.expired]) assert.match(x.plan, /^a-\d{8}-\d{6}-[0-9a-f]{4}$/);
    for (const f2 of alwaysOn) {
      const text = fs.readFileSync(f2, 'utf8');
      assert.ok(text.includes(LINE), `${f2} carries the reviewed line`);
      assert.ok(!text.includes(OLD), `${f2} no longer carries the expired line`);
    }
    assert.deepEqual([loadLesson(fresh.id)!.status, loadLesson(old.id)!.status], ['approved', 'expired']);
    const c2 = await capture(() => learnMain(['cycle', '--task', brief!.id]));
    assert.equal(c2.code, 0, c2.stdout + c2.stderr);
    assert.match(c2.stdout, /^Learn cycle for t-[0-9a-f]{10} \(round 2 of 2\)/);
    assert.match(c2.stdout, /\nSignals: 0 review comments recorded as corrections\n/, 'each comment is a signal once');
    assert.match(c2.stdout, /\nRound 2 of 2: stop here\. What still waits is for the next ticket or for the user\.\n$/);

    // ---- harness changes: the agent plans with their provenance, the agent items, the Jira line
    const ch = JSON.parse((await capture(() => changesMain(['--json']))).stdout);
    const agentPlans = ch.harness.plans.map((x: { planId: string }) => x.planId).filter((id: string) => id.startsWith('a-'));
    for (const id of [note.planId, ...r1.landed.map((x: { plan: string }) => x.plan), ...r1.expired.map((x: { plan: string }) => x.plan)]) assert.ok(agentPlans.includes(id), `${id} is listed`);
    for (const id of agentPlans) {
      for (const tg of JSON.parse(fs.readFileSync(planFilePath(id), 'utf8')).targets as Array<{ path: string; role: RenderRole }>) {
        assert.ok(AGENT_APPLY_ROLES.has(tg.role) && !rails.includes(tg.path), `${id}: ${tg.path} (${tg.role})`);
      }
    }
    const reasons = ch.harness.files.flatMap((x: { reasons: Array<{ plan: string; from: string }> }) => x.reasons).filter((x: { plan: string }) => x.plan.startsWith('a-'));
    assert.ok(reasons.some((x: { from: string }) => x.from.startsWith(`lesson ${fresh.id}; `)), 'a hunk names the lesson');
    assert.ok(reasons.some((x: { from: string }) => new RegExp(`^understanding ${repoId}/src-billing \\(bundle ${area.bundle}; session `).test(x.from)), 'a hunk names the area note and its bundle');
    const items = ch.agentItems.map((x: { id: string; kind: string; review: string }) => [x.id, x.kind, x.review]);
    assert.deepEqual(items.find((x: string[]) => x[0] === fresh.id), [fresh.id, 'instruction', 'reviewed cold']);
    assert.deepEqual(items.find((x: string[]) => x[0] === `${repoId}/src-billing`), [`${repoId}/src-billing`, 'understanding', 'validated by the harness']);
    assert.ok(!items.some((x: string[]) => x[0] === old.id), 'the expired line is not in effect');
    assert.match(ch.jiraUnderstanding[0]?.line ?? '', /^Jira understanding for SHOP: 4 epics, project summary imported \d{4}-\d{2}-\d{2}; replace with harness jira digest --all$/);
    const text = await capture(() => changesMain([]));
    assert.match(text.stdout, /\nAgent-authored items in effect \(\d+\):\n/);

    // ---- the report: the signal counted for the ticket, the scrub passes
    const rep = await capture(() => reportMain(['--json', '--workspace', ws]));
    assert.equal(rep.code, 0, rep.stderr);
    const rows = JSON.parse(rep.stdout).tasks as Array<{ signals?: number; signalsBySource?: Record<string, number> }>;
    assert.ok(rows.some((r) => r.signals === 1 && r.signalsBySource?.review === 1), JSON.stringify(rows));
    const scrub = await capture(() => reportMain(['--check-scrub', '--workspace', ws]));
    assert.equal(scrub.code, 0, scrub.stdout + scrub.stderr);
    assert.match(scrub.stdout, /^scrub: ok\./);

    // ---- what stayed still: no other HTTP, no text in the log, no rail file moved
    assert.deepEqual(unexpected, [], 'no HTTP call outside the mocks (the setters, node:http, node:https, fetch)');
    const log = fs.readFileSync(path.join(sb.home, 'logs', 'events.jsonl'), 'utf8');
    for (const w of ['Low-stock', 'Thresholds shipped', 'Cache the stock list', 'SHOP-102', 'shared logger', 'money helper', LINE.slice(0, 30)]) assert.ok(!log.includes(w), `the log carries no "${w}"`);
    for (const e of ['jira.fetch', 'jira.digest', 'jira.import-understanding', 'jira.draft', 'jira.create', 'understand.import', 'task.link', 'learn.apply', 'learn.expire', 'learn.cycle', 'correction']) assert.match(log, new RegExp(`"event":"${e.replace('.', '\\.')}"`), e);
    assert.deepEqual(bytes(rails), railBytes, 'every hook, permission and config file is byte-identical');
    assert.equal(verifyIntegrity().ok, true, 'integrity passes at the end');
    const integrityAfter = JSON.parse(fs.readFileSync(integrityFile, 'utf8'));
    const rest = (x: Record<string, unknown>) => JSON.stringify({ ...x, writtenAt: undefined, files: undefined });
    assert.equal(rest(integrityAfter), rest(integrityBefore), 'integrity.json: nothing but writtenAt and the file hashes may differ');
    const moved = Object.keys({ ...integrityBefore.files, ...integrityAfter.files }).filter((k) => integrityBefore.files[k] !== integrityAfter.files[k]);
    assert.deepEqual(moved.map((k) => path.basename(k)), ['manifest.json'], 'integrity.json: only the manifest hash moved');
    report(t, `round 8 flow: Jira ${afterFetch} GETs at the fetch (3 search pages), ${posts.length} POST(s) at the create; ${d.bundles.length} epic bundles + the project imported; area note in plan ${note.planId}; cycle 1 landed ${r1.landed.length}, expired ${r1.expired.length}, signals ${r1.signals.emitted}; cycle 2 stopped; ${agentPlans.length} agent plans in harness changes; ${rails.length} rail files byte-identical; no unexpected HTTP`);
  } finally {
    Object.assign(https, trapped.https);
    Object.assign(http, trapped.http);
    globalThis.fetch = trapped.fetch;
    setHttpGet(restore.get);
    setHttpPost(restore.post);
    setHttpPut(restore.put);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    sb.cleanup();
  }
});
