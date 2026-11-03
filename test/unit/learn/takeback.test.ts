/**
 * What the user took back stays out until the user brings it back (C-3):
 * `learn prove` (agent-runnable) never re-installs a reverted, rejected or
 * expired lesson, nor a check whose rule is tombstoned; the tombstone's
 * refusal names the one command that works (`--approve` of the lesson the
 * user took back), and that command does bring it back. A learned check id
 * is one lesson's: another lesson's answer cannot take it over.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { decide, proveAndRecord } from '../../../src/learn/index';
import { applyPending, revertLesson } from '../../../src/learn/apply';
import { importLearnJudgment } from '../../../src/learn/judgment';
import { installLearnedCheck } from '../../../src/learn/install';
import { loadLearnedRecords } from '../../../src/learn/learned';
import { listApplied, loadLesson, loadTombstones, saveLesson, tombstoneReason, userWaitReason, type LearnedCheck, type LessonRecord } from '../../../src/learn/store';
import { installHarness, proseLesson, reviewed, tempHome, type TempHome } from './helpers';

const NOW = new Date('2026-10-29T10:00:00.000Z');
const LINE = 'Never call the payments sandbox from a unit test; use the fake client instead.';

function withHome(fn: (h: TempHome) => Promise<void>): () => Promise<void> {
  return async () => {
    const h = tempHome('harness-learn-takeback-');
    try {
      await fn(h);
    } finally {
      h.cleanup();
    }
  };
}

const ctx = (h: TempHome, extra: object = {}) => ({ setting: 'team' as const, agents: ['claude' as const], workspaceRoot: h.workspace, now: NOW, ...extra });

function debuggerCheck(id = 'lint.learned-no-debugger', pattern = '\\bdebugger;'): LearnedCheck {
  return { id, family: 'lint', statement: 'Never leave a debugger statement.', fixText: 'Remove it.', engine: 'regex', spec: { target: 'match', violate: [pattern] }, scope: { repos: ['*'] } };
}

/** A proposed tier-0 check lesson from a judgment answer, provable by its own samples. */
function checkLesson(key: string, check = debuggerCheck(), extra: Partial<LessonRecord> = {}): LessonRecord {
  return proseLesson(key, 'instruction', 'x', {
    tier: 0,
    proposal: { rung: 'lint', ref: `learned/${check.id}.json`, why: 'a code shape', existing: false, source: 'judgment', check, fixtures: { valid: ['x;'], invalid: ['debugger;'], source: 'judgment' } },
    ...extra,
  });
}

const specFile = (h: TempHome, id = 'lint.learned-no-debugger') => path.join(h.harnessHome, 'ledger', 'checks', 'learned', `${id}.json`);

test('learn prove refuses a lesson the user reverted, rejected or expired; the check stays out', withHome(async (h) => {
  const l = checkLesson('correction:style');
  saveLesson(l);
  const p1 = proveAndRecord(l.id, { now: NOW });
  assert.ok(!('error' in p1) && p1.approved, 'a proven tier-0 check lands');
  assert.ok(fs.existsSync(specFile(h)));
  const rv = await revertLesson(loadLesson(l.id)!, ctx(h));
  assert.equal(rv.status, 'applied');
  assert.equal(fs.existsSync(specFile(h)), false);
  // the agent runs learn prove again: refused, nothing written
  const p2 = proveAndRecord(l.id, { now: NOW });
  assert.ok('error' in p2);
  assert.equal(p2.error, `lesson ${l.id} is reverted; only the user brings it back (harness learn review --approve ${l.id})`);
  assert.equal(fs.existsSync(specFile(h)), false, 'the reverted check is not re-installed');
  assert.equal(loadLesson(l.id)!.status, 'reverted');
  assert.deepEqual(listApplied().map((r) => r.action), ['add', 'revert'], 'nothing journalled after the revert');
  for (const status of ['rejected', 'expired'] as const) {
    const x = checkLesson(`correction:${status}x`, debuggerCheck(`lint.learned-${status}x`), { status });
    saveLesson(x);
    const p = proveAndRecord(x.id, { now: NOW });
    assert.ok('error' in p && p.error.startsWith(`lesson ${x.id} is ${status}; only the user brings it back`), status);
    assert.equal(fs.existsSync(specFile(h, `lint.learned-${status}x`)), false, status);
  }
}));

test('a proven check whose rule the user took back waits for the user; the user\'s approve lands it and clears the tombstone', withHome(async (h) => {
  const a = checkLesson('correction:style');
  saveLesson(a);
  proveAndRecord(a.id, { now: NOW });
  await revertLesson(loadLesson(a.id)!, ctx(h));
  assert.deepEqual(loadTombstones().map((t) => [t.kind, t.id]), [['check', a.id]]);
  // another lesson proposes the same rule under another id (as the ladder or an old answer can): proven, not installed
  const b = checkLesson('correction:other', debuggerCheck('lint.learned-no-debugger-two'));
  saveLesson(b);
  const p = proveAndRecord(b.id, { now: NOW });
  assert.ok(!('error' in p));
  assert.equal(p.proof.result, 'proven');
  assert.equal(p.approved, false);
  assert.equal(fs.existsSync(specFile(h, 'lint.learned-no-debugger-two')), false, 'the tombstoned rule is not installed unattended');
  const rec = loadLesson(b.id)!;
  assert.equal(rec.status, 'proven');
  assert.equal(rec.heldReason, tombstoneReason(loadTombstones()[0]));
  assert.equal(userWaitReason(rec), rec.heldReason, 'it waits for the user, with the reason');
  // the user approves it: installed now, journalled as the user's, the tombstone gone
  const r = await decide([{ action: 'approve', id: b.id }], ctx(h));
  assert.equal(r.decisions[0].ok, true, r.decisions[0].message);
  assert.ok(fs.existsSync(specFile(h, 'lint.learned-no-debugger-two')));
  assert.equal(loadLesson(b.id)!.status, 'approved');
  assert.equal(loadLesson(b.id)!.heldReason, undefined);
  assert.deepEqual(loadTombstones(), []);
  const last = listApplied().pop()!;
  assert.deepEqual([last.lesson, last.action, last.by, last.review], [b.id, 'add', 'user', 'reviewed by the user']);
}));

test('the tombstone refusal names --approve of the lesson taken back, and that command brings it back (prose and checks)', withHome(async (h) => {
  await installHarness(h.workspace);
  const claudeMd = path.join(h.userHome, '.claude', 'CLAUDE.md');
  // a reverted line
  const l = reviewed(proseLesson('correction:other', 'instruction', LINE));
  saveLesson(l);
  await applyPending(ctx(h));
  await revertLesson(loadLesson(l.id)!, ctx(h));
  const t = loadTombstones()[0];
  assert.equal(tombstoneReason(t), `the user reverted this on 2026-10-29 (${l.id}); only the user brings it back (harness learn review --approve ${l.id})`);
  assert.ok(!fs.readFileSync(claudeMd, 'utf8').includes(LINE));
  let r = await decide([{ action: 'approve', id: l.id }], ctx(h));
  assert.equal(r.decisions[0].ok, true, r.decisions[0].message);
  assert.equal(loadLesson(l.id)!.status, 'approved');
  assert.ok(fs.readFileSync(claudeMd, 'utf8').includes(LINE), 'the line is back');
  assert.deepEqual(loadTombstones(), [], 'the tombstone is gone');
  // a rejected line: the user changes their mind
  const rj = proseLesson('correction:scope', 'instruction', 'Never touch files the ticket does not name; ask first.');
  saveLesson(rj);
  r = await decide([{ action: 'reject', id: rj.id }], ctx(h));
  assert.equal(loadLesson(rj.id)!.status, 'rejected');
  assert.equal(loadTombstones()[0].by, 'reject');
  r = await decide([{ action: 'approve', id: rj.id }], ctx(h));
  assert.equal(r.decisions[0].ok, true, r.decisions[0].message);
  assert.equal(loadLesson(rj.id)!.status, 'approved');
  assert.deepEqual(loadTombstones(), []);
  // a check the user expired: approve re-installs it (it was proven)
  const c = checkLesson('correction:style');
  saveLesson(c);
  proveAndRecord(c.id, { now: NOW });
  r = await decide([{ action: 'expire', id: c.id }], ctx(h));
  assert.equal(r.decisions[0].ok, true);
  assert.equal(fs.existsSync(specFile(h)), false);
  assert.equal(loadTombstones()[0].by, 'expire');
  assert.match(tombstoneReason(loadTombstones()[0]), new RegExp(`--approve ${c.id}\\)$`));
  r = await decide([{ action: 'approve', id: c.id }], ctx(h));
  assert.equal(r.decisions[0].ok, true, r.decisions[0].message);
  assert.ok(fs.existsSync(specFile(h)), 'the check is back');
  assert.equal(loadLesson(c.id)!.status, 'approved');
  assert.deepEqual(loadTombstones(), []);
  // expired prose is renewed, not approved
  const ex = proseLesson('correction:verify', 'instruction', 'Never mark a ticket done before the gate passed.', { status: 'expired' });
  saveLesson(ex);
  r = await decide([{ action: 'approve', id: ex.id }], ctx(h));
  assert.equal(r.decisions[0].message, `it is expired, not pending (bring it back with --renew ${ex.id})`);
}));

test('a learned check id is one lesson\'s: the import refuses another lesson\'s answer with it, and install never replaces it', withHome(async (h) => {
  const a = checkLesson('correction:style');
  saveLesson(a);
  proveAndRecord(a.id, { now: NOW });
  assert.deepEqual(loadLearnedRecords().map((r) => [r.id, r.lesson]), [['lint.learned-no-debugger', a.id]]);
  const b = proseLesson('rule:x', 'instruction', 'x', { proposal: undefined, needsJudgment: { reason: 'r', rungs: ['lint'], suggested: 'lint', bundle: 'lj20261029-dddddd' } });
  saveLesson(b);
  const dir = path.join(h.harnessHome, 'judgment', 'lj20261029-dddddd');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind: 'learn', id: 'lj20261029-dddddd', items: [{ n: 1, lesson: b.id, rungs: ['lint'] }] }));
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundle: 'lj20261029-dddddd', items: [{ lesson: b.id, decision: 'enforcer', rung: 'lint', rule: { id: 'lint.learned-no-debugger', family: 'lint', statement: 'Never leave a debugger or a console call.', fixText: 'Remove it.', engine: 'regex', violating: { pattern: 'debugger|console' }, valid: ['x;'], invalid: ['debugger;'] } }] }));
  const imp = importLearnJudgment('lj20261029-dddddd', { ast: null, setting: 'team', now: NOW });
  assert.equal(imp.accepted.length, 0);
  assert.equal(imp.rejected[0].reason, `rule: rule id lint.learned-no-debugger belongs to lesson ${a.id}; pick another slug`);
  // a proposal that names the id anyway (an older record) is proven but never installed over A's check
  const c = checkLesson('rule:y', debuggerCheck('lint.learned-no-debugger', 'debugger|console'));
  saveLesson(c);
  const p = proveAndRecord(c.id, { now: NOW });
  assert.ok(!('error' in p) && !p.approved);
  assert.match(loadLesson(c.id)!.heldReason!, new RegExp(`belongs to lesson ${a.id}`));
  const r = await decide([{ action: 'approve', id: c.id }], ctx(h));
  assert.equal(r.decisions[0].ok, false, 'not even the user lets one lesson take over another\'s check');
  assert.throws(() => installLearnedCheck(c, c.proposal!.check!, null), /belongs to lesson/);
  assert.deepEqual(loadLearnedRecords().map((x) => [x.id, x.lesson]), [['lint.learned-no-debugger', a.id]]);
  // the user's revert of A removes the check that blocks
  await revertLesson(loadLesson(a.id)!, ctx(h));
  assert.equal(fs.existsSync(specFile(h)), false);
  assert.deepEqual(loadLearnedRecords(), []);
}));

test('the user\'s approve of a taken-back lesson never makes a second claim on a check id another lesson now holds', withHome(async (h) => {
  // A is a tier-0 check lesson the user rejected before it was proven
  const a = checkLesson('correction:style');
  saveLesson(a);
  let r = await decide([{ action: 'reject', id: a.id }], ctx(h));
  assert.equal(loadLesson(a.id)!.status, 'rejected');
  // B's answer takes the same id with another pattern (A is rejected; the tombstone is A's pattern)
  const b = waiting('rule:x', ['lint'], 'lj20261029-c1c1c1');
  learnAnswer(h, 'lj20261029-c1c1c1', b.id, ['lint'], { rung: 'lint', rule: { id: 'lint.learned-no-debugger', family: 'lint', statement: 'Never leave a debugger or a console call.', fixText: 'Remove it.', engine: 'regex', violating: { pattern: 'debugger|console' }, valid: ['x;'], invalid: ['debugger;'] } });
  assert.equal(importLearnJudgment('lj20261029-c1c1c1', { ast: null, setting: 'team', now: NOW }).accepted.length, 1);
  // the user's approve of A is refused, and says how to choose
  r = await decide([{ action: 'approve', id: a.id }], ctx(h));
  assert.equal(r.decisions[0].ok, false);
  assert.equal(r.decisions[0].message, `refused: rule id lint.learned-no-debugger is lesson ${b.id}'s now; take that lesson back first (harness learn review --reject ${b.id}), then approve this one`);
  assert.equal(loadLesson(a.id)!.status, 'rejected');
  // B is the only claim: it proves and lands
  const p = proveAndRecord(b.id, { now: NOW });
  assert.ok(!('error' in p) && p.approved, 'error' in p ? p.error : loadLesson(b.id)!.heldReason);
  assert.deepEqual(loadLearnedRecords().map((x) => [x.id, x.lesson]), [['lint.learned-no-debugger', b.id]]);
}));

test('two live lessons naming one check id: the earlier claim lands, the later waits and names the reject that frees it', withHome(async (h) => {
  const first = checkLesson('correction:style', debuggerCheck(), { origin: { bundle: 'lj20261029-a1b2c3', item: 1, at: '2026-10-29T08:00:00.000Z' } });
  const later = checkLesson('rule:y', debuggerCheck('lint.learned-no-debugger', 'debugger|console'), { origin: { bundle: 'lj20261029-a1b2c4', item: 1, at: '2026-10-29T09:00:00.000Z' } });
  saveLesson(first);
  saveLesson(later);
  // the later one proves first: held, never installed
  const pl = proveAndRecord(later.id, { now: NOW });
  assert.ok(!('error' in pl) && !pl.approved);
  const held = loadLesson(later.id)!.heldReason!;
  assert.equal(held, `rule id lint.learned-no-debugger belongs to lesson ${first.id}; the user takes one of the two back (harness learn review --reject ${later.id}, or --reject ${first.id} and then --approve ${later.id})`);
  // the earlier one is not held by the later one: it lands
  const pf = proveAndRecord(first.id, { now: NOW });
  assert.ok(!('error' in pf) && pf.approved, 'error' in pf ? pf.error : loadLesson(first.id)!.heldReason);
  assert.deepEqual(loadLearnedRecords().map((x) => [x.id, x.lesson]), [['lint.learned-no-debugger', first.id]]);
  // the user's approve of the later one names the way out for a landed first one, and that way works
  let r = await decide([{ action: 'approve', id: later.id }], ctx(h));
  assert.equal(r.decisions[0].message, `refused: rule id lint.learned-no-debugger belongs to lesson ${first.id}; the user takes one of the two back (harness learn review --reject ${later.id}, or --revert ${first.id} and then --approve ${later.id})`);
  r = await decide([{ action: 'revert', id: first.id }], ctx(h));
  assert.equal(r.decisions[0].ok, true, r.decisions[0].message);
  r = await decide([{ action: 'approve', id: later.id }], ctx(h));
  assert.equal(r.decisions[0].ok, true, r.decisions[0].message);
  assert.deepEqual(loadLearnedRecords().map((x) => [x.id, x.lesson]), [['lint.learned-no-debugger', later.id]]);
}));

test('a promoted lesson\'s waiting code answer holds its check id; one another lesson claimed first never takes the prose out', withHome(async (h) => {
  const { promoteReplacements } = await import('../../../src/learn/index');
  await installHarness(h.workspace);
  const claudeMd = path.join(h.userHome, '.claude', 'CLAUDE.md');
  const text = 'Never leave a debugger statement in committed code; remove it first.';
  const p = reviewed(proseLesson('correction:style', 'instruction', text));
  saveLesson(p);
  await applyPending(ctx(h));
  assert.ok(fs.readFileSync(claudeMd, 'utf8').includes(text));
  const check = debuggerCheck();
  const plan = { rung: 'lint' as const, ref: `learned/${check.id}.json`, why: 'a code shape', existing: false, source: 'judgment' as const, check, fixtures: { valid: ['x;'], invalid: ['debugger;'], source: 'judgment' as const } };
  saveLesson({ ...loadLesson(p.id)!, promote: { at: NOW.toISOString(), repeats: 2 }, replacement: { plan, tier: 0, origin: { bundle: 'lj20261029-d1d1d1', item: 1, at: '2026-10-29T08:00:00.000Z' }, at: '2026-10-29T08:00:00.000Z' } });
  // another lesson's answer with the id the replacement holds is refused
  const b = waiting('rule:x', ['lint'], 'lj20261029-d2d2d2');
  learnAnswer(h, 'lj20261029-d2d2d2', b.id, ['lint'], { rung: 'lint', rule: { id: 'lint.learned-no-debugger', family: 'lint', statement: 'Never leave a debugger or a console call.', fixText: 'Remove it.', engine: 'regex', violating: { pattern: 'debugger|console' }, valid: ['x;'], invalid: ['debugger;'] } });
  const imp = importLearnJudgment('lj20261029-d2d2d2', { ast: null, setting: 'team', now: NOW });
  assert.equal(imp.accepted.length, 0);
  assert.equal(imp.rejected[0].reason, `rule: rule id lint.learned-no-debugger belongs to lesson ${p.id}; pick another slug`);
  // a lesson that claimed the id before the replacement did (an older record): the prose stays, the code answer is asked again
  const c = checkLesson('rule:y', debuggerCheck('lint.learned-no-debugger', 'debugger|console'), { origin: { bundle: 'lj20261029-d3d3d3', item: 1, at: '2026-10-29T07:00:00.000Z' } });
  saveLesson(c);
  const out = await promoteReplacements(ctx(h, { ast: null }));
  assert.deepEqual(out.map((o) => [o.lesson, o.result, o.installed]), [[p.id, 'refused', false]]);
  assert.ok(fs.readFileSync(claudeMd, 'utf8').includes(text), 'the prose is still in effect');
  const rec = loadLesson(p.id)!;
  assert.deepEqual([rec.status, rec.proposal?.rung, rec.replacement], ['approved', 'instruction', undefined]);
  assert.match(rec.needsJudgment?.lastRejection ?? '', new RegExp(`rule id lint\\.learned-no-debugger belongs to lesson ${c.id}; pick another slug`));
  assert.deepEqual(loadLearnedRecords(), []);
}));

/** A learn bundle naming one waiting lesson, and its answer. */
function learnAnswer(h: TempHome, id: string, lesson: string, rungs: string[], item: Record<string, unknown>): void {
  const dir = path.join(h.harnessHome, 'judgment', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind: 'learn', id, items: [{ n: 1, lesson, rungs }] }));
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundle: id, items: [{ lesson, decision: 'enforcer', ...item }] }));
}

function waiting(key: string, rungs: Array<'instruction' | 'lint'>, bundle: string): LessonRecord {
  const l = proseLesson(key, 'instruction', 'x', { proposal: undefined, needsJudgment: { reason: 'r', rungs, suggested: rungs[0], bundle } });
  saveLesson(l);
  return l;
}

test('--reject leaves a prose tombstone: the same text from another lesson (other casing, punctuation) is refused at import', withHome(async (h) => {
  const l = proseLesson('correction:other', 'instruction', LINE);
  saveLesson(l);
  const r = await decide([{ action: 'reject', id: l.id }], ctx(h));
  assert.equal(r.decisions[0].ok, true);
  assert.deepEqual(loadTombstones().map((t) => [t.kind, t.id, t.by]), [['prose', l.id, 'reject']]);
  const other = waiting('correction:scope', ['instruction'], 'lj20261029-eeeeee');
  learnAnswer(h, 'lj20261029-eeeeee', other.id, ['instruction'], { rung: 'instruction', text: 'never CALL the payments sandbox from a unit test: use the fake client instead' });
  const imp = importLearnJudgment('lj20261029-eeeeee', { ast: null, setting: 'team', now: NOW });
  assert.equal(imp.accepted.length, 0);
  assert.equal(imp.rejected[0].reason, `the user rejected this on 2026-10-29 (${l.id}); only the user brings it back (harness learn review --approve ${l.id})`);
  assert.equal(loadLesson(other.id)!.proposal, undefined);
}));

test('a check\'s --expire leaves a check tombstone: the same regex rule from a later answer is refused at import', withHome(async (h) => {
  const c = checkLesson('correction:style');
  saveLesson(c);
  proveAndRecord(c.id, { now: NOW });
  const r = await decide([{ action: 'expire', id: c.id }], ctx(h));
  assert.equal(r.decisions[0].ok, true, r.decisions[0].message);
  assert.deepEqual(loadTombstones().map((t) => [t.kind, t.id, t.by]), [['check', c.id, 'expire']]);
  const other = waiting('rule:z', ['lint'], 'lj20261029-ffffff');
  learnAnswer(h, 'lj20261029-ffffff', other.id, ['lint'], { rung: 'lint', rule: { id: 'lint.learned-no-debugger-again', family: 'lint', statement: 'Never leave a debugger statement in code.', fixText: 'Remove it.', engine: 'regex', violating: { pattern: '\\bdebugger;' }, valid: ['x;'], invalid: ['debugger;'] } });
  const imp = importLearnJudgment('lj20261029-ffffff', { ast: null, setting: 'team', now: NOW });
  assert.equal(imp.accepted.length, 0);
  assert.equal(imp.rejected[0].reason, `the user expired this on 2026-10-29 (${c.id}); only the user brings it back (harness learn review --approve ${c.id})`);
}));

test('a reverted line reworded by one word is still the line the user took back: refused at import and held at apply', withHome(async (h) => {
  await installHarness(h.workspace);
  const l = reviewed(proseLesson('correction:style', 'instruction', 'Never call console.log in service code; use the project logger instead.'));
  saveLesson(l);
  await applyPending(ctx(h));
  await revertLesson(loadLesson(l.id)!, ctx(h));
  assert.equal(loadTombstones()[0].text, 'never call console log in service code use the project logger instead', 'the normalised text is kept');
  const reworded = 'Never call console.log in service code; use the logger instead.';
  const other = waiting('correction:other', ['instruction'], 'lj20261029-abcabc');
  learnAnswer(h, 'lj20261029-abcabc', other.id, ['instruction'], { rung: 'instruction', text: reworded });
  const imp = importLearnJudgment('lj20261029-abcabc', { ast: null, setting: 'team', now: NOW });
  assert.equal(imp.accepted.length, 0);
  assert.match(imp.rejected[0].reason, new RegExp(`^the user reverted this on 2026-10-29 \\(${l.id}\\)`));
  // a reviewed lesson that already held the reworded line is held at apply, not written
  const held = reviewed(proseLesson('rule:logging', 'instruction', reworded));
  saveLesson(held);
  const out = await applyPending(ctx(h));
  assert.deepEqual(out.map((o) => [o.lesson.id, o.status]), [[held.id, 'held']]);
  assert.match(loadLesson(held.id)!.heldReason!, /the user reverted this/);
  assert.ok(!fs.readFileSync(path.join(h.userHome, '.claude', 'CLAUDE.md'), 'utf8').includes(reworded));
  // a different line is not caught by it
  const fine = waiting('correction:verify', ['instruction'], 'lj20261029-defdef');
  learnAnswer(h, 'lj20261029-defdef', fine.id, ['instruction'], { rung: 'instruction', text: 'Never mark a ticket done before the gate passed on the task branch.' });
  assert.equal(importLearnJudgment('lj20261029-defdef', { ast: null, setting: 'team', now: NOW }).accepted.length, 1);
}));
