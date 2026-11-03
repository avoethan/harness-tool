/**
 * Acceptance: the EVAL-PLAN section 8 learning protocol in miniature, driven
 * through the built CLI on a temp repository and a temp HARNESS_HOME.
 *
 *   1. A ledger (as discovery writes it) holds the probe library's
 *      `logging.logger-not-console` standard in warn mode with its real ast-grep check.
 *   2. Plant a mistake class: a scripted gate.fail naming that rule plus two
 *      scripted corrections in the same session (events.jsonl).
 *   3. `harness learn --scan`: one lesson, three occurrences, a lint enforcer, tier 0.
 *   4. `harness learn prove <id> --fixture <the original mistake>`: ast-grep
 *      test reports the mistake; tier 0, so it is approved at once and the
 *      learned check is written under ledger/checks/learned/.
 *   5. Feed a new event of the same class (scripted), and run the real
 *      `harness gate --steps standards` on the repository with the mistake in
 *      the working tree: the learned check blocks it, and the gate logs
 *      its own gate.fail.
 *   6. `harness learn stats`: repeats after the enforcer landed are counted.
 *   7. An approved instruction line past its review date, then a real
 *      `harness install --setting team` for Claude (it renders the line).
 *   8. A proposed skill-text lesson whose second-agent review accepted it;
 *      `harness learn cycle`: the skill text lands in the task skill's
 *      `references/lessons.md` and the old line leaves CLAUDE.md, each as its
 *      own agent plan; `harness changes` lists the item with its provenance,
 *      and `harness learn digest` shows both changes.
 *   9. The next cycle is the final round: it says stop.
 *  10. Signals: `harness task link --pr <url>` records the pull request of
 *      a ticket with a write-up; two stored review comments on it become
 *      `correction` events through the next day's cycle (class and number
 *      only, no task, no text; no GitHub token, so nothing is fetched), and
 *      the report counts them under `signals`.
 *
 * Skips with a printed reason when git or ast-grep is missing.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { run, which } from '../../src/lib/exec';
import { findAstGrep } from '../../src/discover/astgrep';
import { compileAstRules, loadProbeLibrary } from '../../src/discover/probes';
import { repoIdFor } from '../../src/lib/config';
import { reviewHash } from '../../src/learn/store';

const CLI = path.resolve(__dirname, '..', '..', 'src', 'cli.js');
const RULE = 'logging.logger-not-console';

function git(dir: string, args: string[]): string {
  const r = run('git', ['-c', 'user.name=harness-test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, timeoutMs: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function put(root: string, rel: string, text: string): string {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}

test('learning protocol in miniature: plant, scan, prove (tier 0), repeat, stats; reviewed prose lands and old prose expires through the cycle', (t) => {
  if (!which('git')) return t.skip('git is not installed');
  const ast = findAstGrep();
  if (!ast) return t.skip('ast-grep is not installed (npm install in harness/ adds @ast-grep/cli)');
  const probe = loadProbeLibrary().probes.find((p) => p.id === RULE);
  if (!probe) return t.skip(`the probe library has no ${RULE} probe`);

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-learn-protocol-')));
  const home = path.join(root, 'home');
  const hh = path.join(home, '.harness');
  const repo = path.join(root, 'shop');
  fs.mkdirSync(hh, { recursive: true });
  // no GitHub token and a sandboxed home: the cycle never fetches review comments from the network here
  const env: NodeJS.ProcessEnv = { ...process.env, HARNESS_HOME: hh, HARNESS_USER_HOME: home, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), GH_TOKEN: '', GITHUB_TOKEN: '' };
  delete env.HARNESS_NO_INSTRUMENT;
  delete env.NODE_TEST_CONTEXT;
  const cli = (args: string[], opts: { cwd?: string } = {}) => run(process.execPath, [CLI, ...args], { cwd: opts.cwd ?? root, env, timeoutMs: 180_000 });
  try {
    // ---- a repository that logs through its logger ---------------------------
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'main']);
    put(repo, 'package.json', JSON.stringify({ name: 'shop', version: '1.0.0', private: true }, null, 2) + '\n');
    put(repo, 'src/logger.ts', "export const logger = { info: (m: string, f?: object) => void [m, f], error: (m: string, f?: object) => void [m, f] };\n");
    put(repo, 'src/orders.ts', "import { logger } from './logger';\n\nexport function createOrder(id: string): string {\n  logger.info('order created', { id });\n  return id;\n}\n");
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'init']);
    const repoId = repoIdFor(repo);

    // ---- the ledger discovery would write (warn tier) ------------------------
    const violating = { ...probe, variants: probe.variants.filter((v) => v.name === 'console') };
    const rules = compileAstRules(violating);
    assert.ok(rules.length > 0);
    const rec = {
      id: RULE,
      statement: 'Log through the project logger (logger.info / .warn / .error), never console.*.',
      family: 'logging',
      scope: { repos: ['*'] },
      tier: 'counted-majority',
      confidence: 0.86,
      evidence: { sites: 14, conforming: 12, packages: 1, examples: [], sources: [] },
      check: { type: 'ast-grep', mode: 'warn', ref: `${RULE}.json`, fixText: 'Replace console.log/error with logger.info/logger.error and pass values in the fields object.' },
      conflicts: [],
      provenance: [{ kind: 'count', ref: 'probe' }],
      history: { firstSeen: '2026-01-01T00:00:00Z', lastCounted: '2026-01-01T00:00:00Z', disputes: 0 },
    };
    put(hh, 'ledger/ledger.json', JSON.stringify({ version: 1, generatedAt: '2026-01-01T00:00:00Z', workspaceRoot: repo, records: [rec], skipped: [], scanners: [] }));
    put(hh, `ledger/checks/${RULE}.json`, JSON.stringify({ version: 1, id: RULE, engine: 'ast-grep', mode: 'warn', statement: rec.statement, fixText: rec.check.fixText, scope: rec.scope, files: probe.files, exclude: probe.exclude, rules }));

    // ---- 2. plant the mistake class --------------------------------------------
    const t0 = Date.now() - 2 * 3600_000;
    const ts = (min: number) => new Date(t0 + min * 60_000).toISOString();
    const planted = [
      { ts: ts(0), event: 'gate.fail', repo: repoId, task: 't-1', sessionId: 's-1', ids: { step: 'standards', kind: 'standards', mode: 'task', rules: RULE }, counts: { reasons: 2, attempt: 1 } },
      { ts: ts(2), event: 'correction', sessionId: 's-1', agent: 'claude', class: 'style', ids: { ticket: 'h1' } },
      { ts: ts(4), event: 'correction', sessionId: 's-1', agent: 'claude', class: 'style', ids: { ticket: 'h1' } },
    ];
    put(hh, 'logs/events.jsonl', planted.map((e) => JSON.stringify(e)).join('\n') + '\n');

    // ---- 3. scan ------------------------------------------------------------------
    const s = cli(['learn', '--scan', '--json']);
    assert.equal(s.code, 0, s.stderr);
    const scanOut = JSON.parse(s.stdout) as { lessons: Array<{ id: string; key: string; status: string; tier: number; occurrences: number; rung: string | null }> };
    const lesson = scanOut.lessons.find((l) => l.key === `rule:${RULE}`);
    assert.ok(lesson, `a lesson for the planted class: ${s.stdout}`);
    assert.equal(lesson!.occurrences, 3);
    assert.equal(lesson!.status, 'proposed');
    assert.equal(lesson!.tier, 0);
    assert.equal(lesson!.rung, 'lint');

    // ---- 4. prove on the original mistake (tier 0: approved at once) -------------
    const mistake = "import { logger } from './logger';\n\nexport function createOrder(id: string): string {\n  console.log('order created', id);\n  return id;\n}\n";
    const fixture = put(root, 'mistake/orders.ts', mistake);
    const p = cli(['learn', 'prove', lesson!.id, '--fixture', fixture, '--json']);
    assert.equal(p.code, 0, p.stdout + p.stderr);
    const proved = JSON.parse(p.stdout) as { status: string; proof: { result: string; method: string; fixtureSource: string }; approved: boolean; installed: string[] };
    assert.equal(proved.proof.result, 'proven');
    assert.equal(proved.proof.method, 'ast-grep-test');
    assert.equal(proved.proof.fixtureSource, 'user');
    assert.equal(proved.approved, true);
    assert.equal(proved.status, 'approved');
    const specFile = path.join(hh, 'ledger', 'checks', 'learned', `${RULE}.json`);
    assert.ok(fs.existsSync(specFile), 'the proven check is present under ledger/checks');
    assert.ok(fs.existsSync(path.join(hh, 'ledger', 'checks', 'learned', `${RULE}.yml`)));
    const learned = JSON.parse(fs.readFileSync(path.join(hh, 'ledger', 'learned.json'), 'utf8')) as { records: Array<{ id: string; check: { mode: string } }> };
    assert.equal(learned.records.find((r) => r.id === RULE)?.check.mode, 'block');
    const statsBefore = JSON.parse(cli(['learn', 'stats', '--json']).stdout) as { rows: Array<{ lesson: string; repeats: number; repeatsAfter: number }> };
    const before = statsBefore.rows.find((r) => r.lesson === lesson!.id)!;
    assert.equal(before.repeats, 0, 'nothing repeated yet');

    // ---- 5. a new event of the same class, and the check firing in the real gate --
    const fed = { ts: new Date(Date.now() + 1000).toISOString(), event: 'gate.fail', repo: repoId, task: 't-2', sessionId: 's-2', ids: { step: 'standards', kind: 'standards', mode: 'task', rules: RULE }, counts: { reasons: 1, attempt: 1 } };
    fs.appendFileSync(path.join(hh, 'logs', 'events.jsonl'), JSON.stringify(fed) + '\n');
    put(repo, 'src/orders.ts', mistake);
    const g = cli(['gate', '--steps', 'standards', '--task', 't-3', '--repo', repo], { cwd: repo });
    assert.equal(g.code, 1, `the gate fails on the mistake: ${g.stdout}${g.stderr}`);
    assert.match(g.stdout + g.stderr, new RegExp(`${RULE.replace(/\./g, '\\.')} at src/orders\\.ts:4`), 'the learned check names the rule and the line');
    assert.doesNotMatch(g.stdout, new RegExp(`warn: ${RULE.replace(/\./g, '\\.')}`), 'it blocks now; it is not a warning any more');
    const ev = fs.readFileSync(path.join(hh, 'logs', 'events.jsonl'), 'utf8');
    assert.match(ev, new RegExp(`"event":"gate.fail"[^\\n]*"task":"t-3"|"task":"t-3"[^\\n]*"event":"gate.fail"`), 'the gate logged its own failure');

    // ---- 6. stats count the repeats after the enforcer landed --------------------
    const st = cli(['learn', 'stats', '--json']);
    assert.equal(st.code, 0, st.stderr);
    const stats = JSON.parse(st.stdout) as { rows: Array<{ lesson: string; occurrences: number; repeats: number; repeatsBefore: number; repeatsAfter: number; landedAt?: string }> };
    const row = stats.rows.find((r) => r.lesson === lesson!.id)!;
    assert.ok(row.landedAt);
    assert.equal(row.repeatsBefore, 0);
    assert.ok(row.repeatsAfter >= 1, `a repeat after landing is counted: ${JSON.stringify(row)}`);
    t.diagnostic(`measured: occurrences ${row.occurrences}, repeats ${row.repeats} (before landing ${row.repeatsBefore}, after ${row.repeatsAfter}: the fed event and the real gate run)`);
    // the human report says the same
    const human = cli(['learn', 'stats']).stdout;
    assert.match(human, new RegExp(`after ${row.repeatsAfter} over`));

    // ---- 7. an approved line past its date, rendered by a real team install ------------
    const lessonJson = (id: string, key: string, extra: object) => JSON.stringify({ version: 1, id, key, class: key, kind: 'correction', description: 'd', occurrences: 2, firstSeen: ts(0), lastSeen: ts(0), sources: [], status: 'proposed', tier: 1, touchedRail: false, repos: [], counts: {}, followUps: 0, capturedAt: ts(0), updatedAt: ts(0), history: [], ...extra });
    const OLD = 'Never rename a public function the ticket does not name.';
    put(hh, 'lessons/l-correction-other-0a0a0a.json', lessonJson('l-correction-other-0a0a0a', 'correction:other', { status: 'approved', reviewBy: '2026-01-01', landedAt: '2025-11-01T00:00:00.000Z', proposal: { rung: 'instruction', ref: 'instruction', why: 'w', existing: false, source: 'judgment', text: OLD } }));
    const inst = cli(['install', '--setting', 'team', '--agents', 'claude', '--workspace', root, '--yes', '--no-exec', '--db-none']);
    assert.equal(inst.code, 0, inst.stdout.slice(-800) + inst.stderr.slice(-800));
    const claudeMd = path.join(home, '.claude', 'CLAUDE.md');
    assert.ok(fs.readFileSync(claudeMd, 'utf8').includes(OLD), 'the install rendered the approved line');

    // ---- 8. reviewed skill text lands, the old line expires, one plan each -------------
    const SKILL = 'Before changing a logger call, check the fields object the project logger expects.';
    const proposal = { rung: 'skill' as const, ref: 'skill', why: 'w', existing: false, source: 'judgment' as const, text: SKILL };
    put(hh, 'lessons/l-correction-scope-0b0b0b.json', lessonJson('l-correction-scope-0b0b0b', 'correction:scope', { proposal, origin: { bundle: 'lj20261029-0c0c0c', item: 1, session: 's-author' }, review: { bundle: 'rv20261029-0d0d0d', requestedAt: ts(5), of: reviewHash(proposal), verdict: 'accept', why: 'concrete', answeredAt: ts(6), label: 'reviewed cold' } }));
    const c1 = cli(['learn', 'cycle', '--json']);
    assert.equal(c1.code, 0, c1.stdout + c1.stderr);
    const cyc = JSON.parse(c1.stdout) as { landed: Array<{ lesson: string; kind: string; plan: string | null; label?: string }>; expired: Array<{ lesson: string; plan: string | null }>; round: { n: number; final: boolean } };
    const skillLanded = cyc.landed.find((x) => x.lesson === 'l-correction-scope-0b0b0b');
    assert.ok(skillLanded && skillLanded.plan?.startsWith('a-'), JSON.stringify(cyc.landed));
    assert.equal(skillLanded!.label, 'reviewed cold');
    assert.deepEqual(cyc.expired.map((x) => x.lesson), ['l-correction-other-0a0a0a']);
    assert.ok(cyc.expired[0].plan?.startsWith('a-') && cyc.expired[0].plan !== skillLanded!.plan, 'each change is its own plan');
    assert.ok(fs.readFileSync(path.join(home, '.claude', 'skills', 'task', 'references', 'lessons.md'), 'utf8').includes(SKILL));
    assert.ok(!fs.readFileSync(claudeMd, 'utf8').includes(OLD), 'the expired line is gone');
    const ch = JSON.parse(cli(['changes', '--json']).stdout) as { agentItems: Array<{ id: string; plan?: string; review: string; provenance: string }> };
    const it = ch.agentItems.find((x) => x.id === 'l-correction-scope-0b0b0b');
    assert.ok(it, JSON.stringify(ch.agentItems));
    assert.equal(it!.plan, skillLanded!.plan);
    assert.equal(it!.provenance, 'bundle lj20261029-0c0c0c item 1, session s-author, review rv20261029-0d0d0d');
    const dg = cli(['learn', 'digest']);
    assert.equal(dg.code, 0, dg.stderr);
    assert.match(dg.stdout, /skill l-correction-scope-0b0b0b: Before changing a logger call/);
    assert.match(dg.stdout, /instruction l-correction-other-0a0a0a: Never rename a public function/);

    // ---- 9. the next cycle is the last round of the day ---------------------------
    const c2 = cli(['learn', 'cycle']);
    assert.equal(c2.code, 0, c2.stderr);
    assert.match(c2.stdout, /Round 2 of 2: stop here/);
    t.diagnostic(`cycle: landed ${cyc.landed.length}, expired ${cyc.expired.length}; agent items ${ch.agentItems.length}`);

    // ---- 10. signals: a linked pull request's review comments ---------------------
    const task = 't-3c3c3c3c3c';
    put(hh, `briefs/${task}.json`, JSON.stringify({ version: 1, id: task, title: 'Order logging', criteria: [], createdAt: ts(0), updatedAt: ts(0) }));
    put(hh, `runs/${repoId}/${task}/writeup.md`, '# write-up\n');
    put(hh, `runs/${repoId}/current-task`, `${task}\n`);
    const ln = cli(['task', 'link', '--pr', 'https://github.com/acme/shop/pull/9', '--repo', repo], { cwd: repo });
    assert.equal(ln.code, 0, ln.stdout + ln.stderr);
    assert.match(ln.stdout, /Linked pull request #9 to t-3c3c3c3c3c/);
    const comment = (body: string, i: number) => ({ pr: '9', author: 'x', accepted: false, createdAt: new Date(Date.now() - (5 - i) * 60_000).toISOString(), body });
    put(hh, 'reviews/acme-shop.json', JSON.stringify({ version: 1, repo: 'acme/shop', source: 'github-api', fetchedAt: new Date().toISOString(), notes: [], clusters: [], comments: [comment('use the logger, not console', 1), comment('please add a test for this', 2)] }));
    const c3 = cli(['learn', 'cycle', '--json', '--task', task]);
    assert.equal(c3.code, 0, c3.stdout + c3.stderr);
    const sig = (JSON.parse(c3.stdout) as { signals: { emitted: number; lines: string[] } }).signals;
    assert.equal(sig.emitted, 2, JSON.stringify(sig));
    const derived = fs.readFileSync(path.join(hh, 'logs', 'events.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"source":"review"')).map((l) => JSON.parse(l));
    assert.deepEqual(derived.map((e) => [e.event, e.ids.pr, e.task]), [['correction', '9', undefined], ['correction', '9', undefined]]);
    assert.ok(!derived.some((e) => JSON.stringify(e).includes('logger')), 'no comment text in the log');
    const rp = JSON.parse(cli(['report', '--json']).stdout) as { tasks: Array<{ ticketHash: string; signals?: number; repeatCorrections: number }> };
    const signalled = rp.tasks.find((x) => x.signals);
    assert.equal(signalled?.signals, 2);
    t.diagnostic(`signals: ${sig.emitted} review comment(s) recorded; report signals ${signalled?.signals}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
