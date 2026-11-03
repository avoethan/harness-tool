/**
 * `harness learn cycle` (src/learn/cycle.ts): imports, proofs, the review
 * bundle, reviewed prose landed and expired prose removed through the
 * applier, what waits, the round bound per ticket and the hourly window,
 * idempotence, and the exit codes.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../../../src/commands/learn';
import { formatCycle, runCycle, CYCLE_ROUNDS, WINDOW_RUNS, type CycleOptions, type CycleResult } from '../../../src/learn/cycle';
import { listBundles } from '../../../src/judgment';
import { lessonIdFor } from '../../../src/learn/classes';
import { listLessons, loadLesson, saveLesson } from '../../../src/learn/store';
import type { ProseApplier } from '../../../src/learn/apply';
import { capture } from '../commands/capture';
import { correction, gateFail, proseLesson, reviewed, tempHome, writeEvents, type TempHome } from './helpers';

const NOW = new Date('2026-10-29T10:00:00.000Z');
let planned = 0;
const apply: ProseApplier = async () => ({ ok: true, planId: `a-test-${++planned}`, written: 1, notes: [] });

function withHome(fn: (h: TempHome) => Promise<void>): () => Promise<void> {
  return async () => {
    const h = tempHome('harness-learn-cycle-');
    try {
      await fn(h);
    } finally {
      h.cleanup();
    }
  };
}

function opts(h: TempHome, extra: Partial<CycleOptions> = {}): CycleOptions {
  return { setting: 'team', agents: ['claude'], workspaceRoot: h.workspace, now: NOW, apply, measure: () => [40], ast: null, ...extra };
}

async function cycle(h: TempHome, extra: Partial<CycleOptions> = {}): Promise<CycleResult> {
  const r = await runCycle(opts(h, extra));
  if ('error' in r) throw new Error(r.error);
  return r;
}

function brief(h: TempHome, id: string): void {
  const p = path.join(h.harnessHome, 'briefs', `${id}.json`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ version: 1, id, title: 't', criteria: [], updatedAt: NOW.toISOString(), createdAt: NOW.toISOString() }));
}

test('an existing enforcer is proved and lands as a check; a second run with nothing new changes nothing', withHome(async (h) => {
  writeEvents(h.harnessHome, [gateFail(0, { step: 'typecheck', task: 'x' }), gateFail(5, { step: 'typecheck', task: 'y', session: 's2' })]);
  const out = await capture(() => main(['cycle', '--json']));
  assert.equal(out.code, 0, out.stderr);
  const r = JSON.parse(out.stdout) as CycleResult;
  const id = lessonIdFor('step:typecheck');
  assert.deepEqual(r.proved.map((p) => [p.lesson, p.result, p.method, p.approved]), [[id, 'proven', 'gate-event', true]]);
  assert.deepEqual(r.landed.map((l) => [l.lesson, l.kind, l.ref, l.plan]), [[id, 'check', 'gate:typecheck', null]]);
  assert.equal(loadLesson(id)!.status, 'approved');
  assert.equal(r.task, null);
  assert.match(formatCycle(r), /^Learn cycle \(no current task; round 1 of 2 today\)/);
  const before = fs.readFileSync(path.join(h.harnessHome, 'lessons', `${id}.json`), 'utf8');
  const again = await cycle(h);
  assert.deepEqual([again.imported, again.proved, again.landed, again.expired, again.scan.created], [[], [], [], [], []]);
  assert.equal(fs.readFileSync(path.join(h.harnessHome, 'lessons', `${id}.json`), 'utf8'), before, 'the lesson is unchanged');
}));

test('rounds per ticket: round 1 asks for the review; the final round writes no bundle and says stop; a third run is final too', withHome(async (h) => {
  brief(h, 't-1a2b3c4d5e');
  const a = proseLesson('correction:other', 'instruction', 'Never call the payments sandbox from a unit test; use the fake client instead.');
  saveLesson(a);
  const r1 = await cycle(h, { task: 't-1a2b3c4d5e' });
  assert.deepEqual(r1.round, { n: 1, max: CYCLE_ROUNDS, final: false, window: false });
  assert.ok(r1.reviewBundle, 'a review bundle');
  assert.deepEqual(r1.reviewBundle!.lessons, [a.id]);
  assert.deepEqual(r1.waitingBundles.map((b) => [b.id, b.kind, b.status]), [[r1.reviewBundle!.id, 'review', 'pending']]);
  const text = formatCycle(r1);
  assert.match(text, /^Learn cycle for t-1a2b3c4d5e \(round 1 of 2\)/);
  assert.match(text, /Review asked for: rv\d{8}-[0-9a-f]{6} \(1 item\); answer it in a fresh subagent or session/);
  assert.match(text, /Waiting for the user: 0; 1 in the learning loop/);
  // a second prose lesson appears; the final round does not bundle it
  const b = proseLesson('correction:scope', 'skill', 'Ask before touching files the ticket does not name; say which and why.');
  saveLesson(b);
  writeEvents(h.harnessHome, [correction(0, 'test', 'q1'), correction(1, 'test', 'q2')]);
  const r2 = await cycle(h, { task: 't-1a2b3c4d5e' });
  assert.equal(r2.round.final, true);
  assert.equal(r2.reviewBundle, null);
  assert.deepEqual(r2.deferred, [b.id]);
  assert.equal(r2.scan.bundle, null, 'no learn bundle in the final round');
  assert.ok(loadLesson(lessonIdFor('correction:test'))!.needsJudgment, 'the new lesson waits for the next cycle');
  assert.match(formatCycle(r2), /Round 2 of 2: stop here/);
  const r3 = await cycle(h, { task: 't-1a2b3c4d5e' });
  assert.equal(r3.round.n, 3);
  assert.equal(r3.round.final, true);
  assert.equal(listBundles({ kind: 'review' }).length, 1, 'still the one review bundle');
  // another ticket has its own rounds
  brief(h, 't-2b3c4d5e6f');
  const other = await cycle(h, { task: 't-2b3c4d5e6f' });
  assert.equal(other.round.n, 1);
  assert.ok(other.reviewBundle && other.scan.bundle, 'round 1 of another ticket bundles what waited');
}));

test('the hourly window makes a run final whatever ticket it names', withHome(async (h) => {
  const runs = Array.from({ length: WINDOW_RUNS }, (_, i) => ({ at: new Date(NOW.getTime() - (i + 1) * 60_000).toISOString(), task: `t-${i}`, round: 1, final: false, counts: {} }));
  fs.mkdirSync(path.join(h.harnessHome, 'learn'), { recursive: true });
  fs.writeFileSync(path.join(h.harnessHome, 'learn', 'cycle.json'), JSON.stringify({ version: 1, updatedAt: NOW.toISOString(), rounds: {}, runs }));
  brief(h, 't-fresh00001');
  saveLesson(proseLesson('correction:other', 'instruction', 'Never call the payments sandbox from a unit test; use the fake client instead.'));
  const r = await cycle(h, { task: 't-fresh00001' });
  assert.deepEqual(r.round, { n: 1, max: CYCLE_ROUNDS, final: true, window: true });
  assert.equal(r.reviewBundle, null);
  assert.match(formatCycle(r), new RegExp(`${WINDOW_RUNS} cycles ran in the past hour; this run wrote no new bundle`));
  // an hour later the window is clear
  const later = await cycle(h, { task: 't-fresh00001', now: new Date(NOW.getTime() + 2 * 3_600_000) });
  assert.equal(later.round.window, false);
}));

test('reviewed prose lands, prose past its date expires, a held item says why; the applier\'s rail refusal is exit 4', withHome(async (h) => {
  const a = reviewed(proseLesson('correction:other', 'instruction', 'Never call the payments sandbox from a unit test; use the fake client instead.'));
  const old = proseLesson('correction:scope', 'instruction', 'Never touch files the ticket does not name; ask first.', { status: 'approved', reviewBy: '2026-10-01', landedAt: '2026-08-01T00:00:00.000Z' });
  saveLesson(a);
  saveLesson(old);
  const r = await cycle(h);
  assert.deepEqual(r.landed.map((x) => [x.lesson, x.kind, x.label, x.reviewBy]), [[a.id, 'prose', 'reviewed cold', '2026-12-28']]);
  assert.deepEqual(r.expired.map((x) => [x.lesson, x.reviewBy]), [[old.id, '2026-10-01']]);
  assert.match(r.landed[0].plan!, /^a-test-/);
  assert.equal(loadLesson(old.id)!.status, 'expired');
  const text = formatCycle(r);
  assert.match(text, /Landed: 1 \(applied by the harness, each its own change; the user can take one out with harness learn review --revert <id>\)/);
  assert.match(text, new RegExp(`- ${old.id}: instruction past its review date 2026-10-01 \\(removed in plan a-test-\\d+\\)`));
  assert.equal(r.exitCode, 0);
  // a held item, then a rail refusal
  const b = reviewed(proseLesson('correction:style', 'skill', 'Before changing a migration, list the ones already applied and add a new one.'));
  saveLesson(b);
  const held = await cycle(h, { apply: async () => ({ ok: false, held: 'repository is on task/x; applied at the next cycle on main' }) });
  assert.deepEqual(held.held.map((x) => x.lesson), [b.id]);
  assert.deepEqual(held.waitingUser.map((x) => x.lesson), [b.id], 'a held item waits for the user');
  assert.equal(held.exitCode, 0);
  const rail = await cycle(h, { apply: async () => ({ ok: false, refused: 'refused: plan targets settings.json', rail: true }) });
  assert.equal(rail.exitCode, 4);
  assert.match(formatCycle(rail), /refused by a rail \(this must not happen; the user runs harness doctor\)/);
  const one = await cycle(h, { apply: async () => ({ ok: false, refused: 'drift', rail: false }) });
  assert.equal(one.exitCode, 1);
}));

test('imports: a submitted learn answer is imported and stamped, its check proven and landed in the same run; an unusable answer is exit 1 and stamped with the error', withHome(async (h) => {
  writeEvents(h.harnessHome, [correction(0, 'style', 'a'), correction(1, 'style', 'b')]);
  const first = await cycle(h);
  const bundle = first.scan.bundle!;
  assert.ok(bundle, 'the scan asked for a judgment');
  const id = lessonIdFor('correction:style');
  fs.writeFileSync(
    path.join(bundle.dir, 'result.json'),
    JSON.stringify({ version: 1, bundle: bundle.id, items: [{ lesson: id, decision: 'enforcer', rung: 'lint', rule: { id: 'lint.learned-no-debugger', family: 'lint', statement: 'Never leave a debugger statement.', fixText: 'Remove it.', engine: 'regex', violating: { pattern: '\\bdebugger;' }, valid: ['x;'], invalid: ['debugger;'] } }] }),
  );
  const r = await cycle(h);
  assert.deepEqual(r.imported.map((i) => [i.id, i.kind, i.accepted, i.rejected, i.error]), [[bundle.id, 'learn', 1, 0, undefined]]);
  assert.deepEqual(r.proved.map((p) => [p.lesson, p.result, p.approved]), [[id, 'proven', true]]);
  assert.deepEqual(r.landed.map((l) => [l.lesson, l.kind]), [[id, 'check']]);
  assert.equal(listBundles({ kind: 'learn' }).find((b) => b.id === bundle.id)!.status, 'imported');
  assert.ok(fs.existsSync(path.join(h.harnessHome, 'ledger', 'checks', 'learned', 'lint.learned-no-debugger.json')));
  // an unusable answer (hidden Unicode) to a new bundle, the next day (without a ticket the rounds count per day)
  const next = new Date(NOW.getTime() + 86_400_000);
  writeEvents(h.harnessHome, [correction(10, 'scope', 'c'), correction(11, 'scope', 'd')], true);
  const r2 = await cycle(h, { now: next });
  const b2 = r2.scan.bundle!;
  fs.writeFileSync(path.join(b2.dir, 'result.json'), '{"version":1,"items":[]}\u202e');
  const r3 = await cycle(h, { now: next });
  assert.equal(r3.exitCode, 1);
  assert.match(r3.imported[0].error!, /hidden Unicode/);
  const st = listBundles({ kind: 'learn' }).find((b) => b.id === b2.id)!;
  assert.equal(st.status, 'imported');
  assert.match(st.error!, /hidden Unicode/);
  assert.equal(listLessons().length, 2);
}));

test('usage: a bad or unknown --task and a bad --since are exit 2; a held approval names no plan', withHome(async (h) => {
  assert.equal((await capture(() => main(['cycle', '--task', 'bad/id']))).code, 2);
  const unknown = await capture(() => main(['cycle', '--task', 't-0000000001']));
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /names no brief/);
  assert.equal((await capture(() => main(['cycle', '--since', 'nonsense']))).code, 2);
  // without an install the reviewed prose is held, not lost
  saveLesson(reviewed(proseLesson('correction:other', 'instruction', 'Never call the payments sandbox from a unit test; use the fake client instead.')));
  const out = await capture(() => main(['cycle']));
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /held: no harness config yet \(run harness install first\)/);
}));

test('upgrade from 0.13: a learn bundle answered and imported before 0.14 (no status.json) is not imported again; a landed lesson keeps its promotion', withHome(async (h) => {
  const id = 'lj20260801-abcdef';
  const text = 'Never call the payments sandbox from a unit test; use the fake client instead.';
  const l = reviewed(proseLesson('correction:other', 'instruction', text, { status: 'approved', promote: { at: '2026-09-01T00:00:00.000Z', repeats: 2 }, landedAt: '2026-08-02T00:00:00.000Z', reviewBy: '2026-11-02T00:00:00.000Z' }));
  saveLesson(l);
  // 0.13 wrote bundle.json and prompt.md only, and its import left no record
  const dir = path.join(h.harnessHome, 'judgment', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind: 'learn', id, createdAt: '2026-08-01T00:00:00.000Z', items: [{ lesson: l.id, rungs: ['lint', 'test', 'skill', 'instruction'], suggested: 'lint' }] }));
  fs.writeFileSync(path.join(dir, 'prompt.md'), '# p\n');
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundle: id, items: [{ lesson: l.id, decision: 'enforcer', rung: 'instruction', text }] }));
  assert.equal(listBundles({ kind: 'learn' }).find((b) => b.id === id)!.status, 'imported', 'a pre-0.14 answer counts as imported');
  const r = await cycle(h);
  assert.deepEqual(r.imported, []);
  const after = loadLesson(l.id)!;
  assert.deepEqual([after.status, !!after.promote, after.landedAt, after.reviewBy, after.origin?.bundle], ['approved', true, l.landedAt, l.reviewBy, l.origin?.bundle]);
  // a bundle the 0.14 scan writes carries status.json, so an answer saved into it still waits for the import
  writeEvents(h.harnessHome, [correction(0, 'style', 'a'), correction(1, 'style', 'b')]);
  const b = (await cycle(h, { now: new Date(NOW.getTime() + 86_400_000) })).scan.bundle!;
  assert.ok(b, 'the scan asked for a judgment');
  assert.ok(fs.existsSync(path.join(b.dir, 'status.json')));
  fs.writeFileSync(path.join(b.dir, 'result.json'), JSON.stringify({ version: 1, bundle: b.id, items: [] }));
  assert.equal(listBundles({ kind: 'learn' }).find((x) => x.id === b.id)!.status, 'submitted');
}));

test('upgrade from 0.13: an answer saved but not imported before 0.14 reaches the lessons still waiting for it, once; the others never see it', withHome(async (h) => {
  const id = 'lj20260802-abcdef';
  const landedText = 'Never call the payments sandbox from a unit test; use the fake client instead.';
  const waitingText = 'Never change a table definition in the billing service before the migration check has run.';
  const landed = reviewed(proseLesson('correction:other', 'instruction', landedText, { status: 'approved', promote: { at: '2026-09-01T00:00:00.000Z', repeats: 2 }, landedAt: '2026-08-02T00:00:00.000Z', reviewBy: '2026-11-02T00:00:00.000Z' }));
  const waiting = proseLesson('correction:style', 'instruction', waitingText, { proposal: undefined, origin: undefined, needsJudgment: { reason: 'only a judgment call can name the enforcer', rungs: ['lint', 'test', 'skill', 'instruction'], suggested: 'instruction', bundle: id, at: '2026-08-02T00:00:00.000Z' } });
  saveLesson(landed);
  saveLesson(waiting);
  // 0.13: bundle.json, prompt.md and the saved answer; no status.json, no import yet
  const dir = path.join(h.harnessHome, 'judgment', id);
  fs.mkdirSync(dir, { recursive: true });
  const rungs = ['lint', 'test', 'skill', 'instruction'];
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind: 'learn', id, createdAt: '2026-08-02T00:00:00.000Z', items: [{ lesson: landed.id, rungs, suggested: 'lint' }, { lesson: waiting.id, rungs, suggested: 'instruction' }] }));
  fs.writeFileSync(path.join(dir, 'prompt.md'), '# p\n');
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundle: id, items: [{ lesson: landed.id, decision: 'enforcer', rung: 'instruction', text: landedText }, { lesson: waiting.id, decision: 'enforcer', rung: 'instruction', text: waitingText }] }));
  const r = await cycle(h);
  assert.deepEqual(r.imported.map((i) => [i.id, i.accepted, i.rejected]), [[id, 1, 1]], 'the waiting lesson takes the answer');
  const w = loadLesson(waiting.id)!;
  assert.deepEqual([w.status, w.proposal?.rung, w.proposal?.text, w.origin?.bundle, w.needsJudgment], ['proposed', 'instruction', waitingText, id, undefined]);
  const l = loadLesson(landed.id)!;
  assert.deepEqual([l.status, !!l.promote, l.landedAt, l.reviewBy, l.origin?.bundle], ['approved', true, landed.landedAt, landed.reviewBy, landed.origin?.bundle], 'the landed lesson keeps its promotion');
  assert.equal(listBundles({ kind: 'learn' }).find((b) => b.id === id)!.status, 'imported');
  // once: the next cycle does not import it again
  assert.deepEqual((await cycle(h, { now: new Date(NOW.getTime() + 86_400_000) })).imported.filter((i) => i.id === id), []);
}));

test('upgrade from 0.13: a not-a-lesson answer 0.13 imported is not imported again', withHome(async (h) => {
  const id = 'lj20260803-abcdef';
  // 0.13's import of a not-a-lesson answer left needsJudgment.bundle on the lesson and its reason
  const l = proseLesson('correction:other', 'instruction', 'x', { proposal: undefined, origin: undefined, reason: `judgment ${id}: not a lesson (a one-off); review can reject it`, needsJudgment: { reason: 'r', bundle: id, at: '2026-08-03T00:00:00.000Z' } });
  saveLesson(l);
  const dir = path.join(h.harnessHome, 'judgment', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind: 'learn', id, createdAt: '2026-08-03T00:00:00.000Z', items: [{ lesson: l.id, rungs: ['lint', 'instruction'], suggested: 'lint' }] }));
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundle: id, items: [{ lesson: l.id, decision: 'not-a-lesson', why: 'a one-off' }] }));
  const r = await cycle(h);
  assert.deepEqual(r.imported.filter((i) => i.id === id), []);
  const after = loadLesson(l.id)!;
  assert.equal(after.reason, l.reason);
  assert.ok(!after.history.some((x) => x.note.includes(`judgment ${id}`)), 'no import touched it');
}));

test('C-4: a whole answer refused opens its lessons again; the next cycle bundles them anew (learn and review answers)', withHome(async (h) => {
  const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
  writeEvents(h.harnessHome, [correction(0, 'scope', 'a'), correction(1, 'scope', 'b')]);
  const id = lessonIdFor('correction:scope');
  const first = await cycle(h, { now: day(0) });
  const b1 = first.scan.bundle!;
  assert.equal(loadLesson(id)!.needsJudgment!.bundle, b1.id);
  // the learn answer names another bundle: refused whole
  fs.writeFileSync(path.join(b1.dir, 'result.json'), JSON.stringify({ version: 1, bundle: 'lj20200101-aaaaaa', items: [] }));
  const r = await cycle(h, { now: day(1) });
  assert.match(r.imported[0].error!, /answers bundle lj20200101-aaaaaa/);
  assert.equal(listBundles({ kind: 'learn' }).find((b) => b.id === b1.id)!.status, 'imported');
  const b2 = r.scan.bundle;
  assert.ok(b2 && b2.id !== b1.id, 'the same cycle bundles the lesson again');
  const l = loadLesson(id)!;
  assert.equal(l.needsJudgment!.bundle, b2!.id);
  assert.match(l.needsJudgment!.lastRejection!, new RegExp(`the whole answer to ${b1.id} was refused`));
  const item = JSON.parse(fs.readFileSync(path.join(b2!.dir, 'bundle.json'), 'utf8')).items.find((x: { lesson: string }) => x.lesson === id);
  assert.match(item.previousRejection, /answers bundle lj20200101-aaaaaa/, 'the new bundle says why the last answer was refused');
  // a review answer without its "bundle" key (required for review): refused whole, the item is asked again
  const p = proseLesson('correction:other', 'instruction', 'Never call the payments sandbox from a unit test; use the fake client instead.');
  saveLesson(p);
  const r2 = await cycle(h, { now: day(2) });
  const rv = r2.reviewBundle!;
  assert.deepEqual(rv.lessons, [p.id]);
  fs.writeFileSync(path.join(rv.dir, 'result.json'), JSON.stringify({ version: 1, items: [] }));
  const r3 = await cycle(h, { now: day(3) });
  const imp = r3.imported.find((i) => i.id === rv.id)!;
  assert.match(imp.error!, /must name its bundle/);
  assert.ok(r3.reviewBundle && r3.reviewBundle.id !== rv.id, 'a new review bundle asks again');
  assert.deepEqual(r3.reviewBundle!.lessons, [p.id]);
  assert.equal(loadLesson(p.id)!.review!.bundle, r3.reviewBundle!.id);
  // a bundle with no answer yet keeps its lessons waiting for it, even after an early import attempt
  const { importJudgment } = await import('../../../src/learn/cycle');
  const { needsReview } = await import('../../../src/learn/review');
  const pending = await importJudgment(r3.reviewBundle!.id, { ...opts(h), writeReviews: true });
  assert.match(pending.error!, /no result for bundle/);
  assert.equal(needsReview(loadLesson(p.id)!), false);
  assert.equal(loadLesson(p.id)!.review!.bundle, r3.reviewBundle!.id);
}));

test('an accepted item the import already tried is not tried, or counted, again in the same run', withHome(async (h) => {
  const p = proseLesson('correction:other', 'instruction', 'Never call the payments sandbox from a unit test; use the fake client instead.');
  saveLesson(p);
  const r1 = await cycle(h, { now: NOW });
  const rv = r1.reviewBundle!;
  const ok = { ok: true, why: 'fine' };
  fs.writeFileSync(path.join(rv.dir, 'result.json'), JSON.stringify({ version: 1, bundle: rv.id, items: [{ n: 1, contradiction: ok, specificity: ok, enforceability: ok, scope: ok, verdict: 'accept', why: 'read it' }] }));
  let tries = 0;
  const held: ProseApplier = async () => {
    tries++;
    return { ok: false, held: 'other pending changes' };
  };
  const r2 = await cycle(h, { now: new Date(NOW.getTime() + 86_400_000), apply: held });
  assert.equal(tries, 1, 'the applier ran once for the item');
  assert.deepEqual(r2.held, [{ lesson: p.id, reason: 'other pending changes' }]);
  assert.match(formatCycle(r2), /Not applied: 1\n/);
  // the next run retries it once
  tries = 0;
  const r3 = await cycle(h, { now: new Date(NOW.getTime() + 2 * 86_400_000), apply: held });
  assert.equal(tries, 1);
  assert.equal(r3.held.length, 1);
}));

test('waiting bundles: discover and assess only the newest, any other non-loop kind only within 14 days; the digest agrees', withHome(async (h) => {
  const day = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
  const put = (id: string, kind: string, createdAt: string) => {
    const dir = path.join(h.harnessHome, 'judgment', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind, id, createdAt, items: [] }));
  };
  put('j-old-setup', 'discover', day(3));
  put('j-new-setup', 'discover', day(1));
  put('0123456789ab', 'assess', day(60));
  put('je20260901-aaaaaa', 'jira-epic', day(30));
  put('je20261028-bbbbbb', 'jira-epic', day(1));
  put('rv20260901-cccccc', 'review', day(40));
  const r = await cycle(h);
  assert.deepEqual(r.waitingBundles.map((b) => b.id).sort(), ['je20261028-bbbbbb', 'j-new-setup', 'rv20260901-cccccc'].sort());
  const { buildLearnDigest } = await import('../../../src/learn/digest');
  const d = buildLearnDigest({ since: new Date(0), now: NOW });
  assert.deepEqual(d.waitingAgents.map((b) => b.bundle).sort(), ['je20261028-bbbbbb', 'j-new-setup', 'rv20260901-cccccc'].sort());
}));

test('without --task outside a repository, each pasted ticket (a brief with no Jira key) counts its own rounds', withHome(async (h) => {
  const put = (id: string, updatedAt: string) => {
    const p = path.join(h.harnessHome, 'briefs', `${id}.json`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ version: 1, id, title: 't', criteria: [], updatedAt, createdAt: updatedAt }));
  };
  const outside = fs.mkdtempSync(path.join(h.root, 'ws-'));
  put('t-aaaaaaaaaa', '2026-10-29T08:00:00.000Z');
  const a1 = await cycle(h, { repoPath: outside });
  const a2 = await cycle(h, { repoPath: outside });
  assert.deepEqual([a1.task, a1.how, a1.round.n, a2.round.n, a2.round.final], ['t-aaaaaaaaaa', 'newest', 1, 2, true]);
  // the next pasted ticket the same day starts at round 1, not on a final round
  put('t-bbbbbbbbbb', '2026-10-29T09:30:00.000Z');
  const b1 = await cycle(h, { repoPath: outside });
  assert.deepEqual([b1.task, b1.round.n, b1.round.final], ['t-bbbbbbbbbb', 1, false]);
}));

test('the cycle marks an approved prose lesson that came back twice for a code check (gc), so the promotion starts without the user', withHome(async (h) => {
  const text = 'Never call the payments sandbox from a unit test; use the fake client instead.';
  const l = reviewed(proseLesson('correction:style', 'instruction', text, { status: 'approved', landedAt: '2026-01-01T00:00:00.000Z', reviewBy: '2026-12-01T00:00:00.000Z' }));
  saveLesson(l);
  writeEvents(h.harnessHome, [correction(0, 'style', 'a'), correction(1, 'style', 'b')]);
  const r = await cycle(h);
  assert.deepEqual(r.promotedMarked, [l.id]);
  assert.ok(loadLesson(l.id)!.promote, 'marked for a code check');
  const again = await cycle(h, { now: new Date(NOW.getTime() + 86_400_000) });
  assert.deepEqual(again.promotedMarked, [], 'marked once');
}));
