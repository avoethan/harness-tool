/**
 * Applying lessons through the agent applier (src/learn/apply.ts) after a
 * real install: reviewed prose lands as its own `a-` plan with its own
 * per-line hunk and provenance, the record changes only after the write
 * (C-1), holds keep the status, expiry and revert take the line out (revert
 * leaves a tombstone the next import respects), renew brings expired prose
 * back, the skill-text budget holds the ninth note, and a check id resolves
 * to its lesson.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { applyPending, expireDue, renewProse, resolveLessonId, revertLesson, type ProseApplier } from '../../../src/learn/apply';
import { importLearnJudgment } from '../../../src/learn/judgment';
import { listApplied, loadLesson, loadTombstones, saveLesson, type LessonRecord } from '../../../src/learn/store';
import { loadPlanRecord } from '../../../src/lifecycle/backup';
import { planFilePath } from '../../../src/lifecycle/plans';
import { installLearnedCheck } from '../../../src/learn/install';
import { readJsonOr } from '../../../src/lib/fsx';
import type { Plan } from '../../../src/types';
import { installHarness, proseLesson, reviewed, tempHome, type TempHome } from './helpers';

const LINE = 'Never call the payments sandbox from a unit test; use the fake client instead.';
const NOW = new Date('2026-10-29T10:00:00.000Z');

function withHome(fn: (h: TempHome) => Promise<void>): () => Promise<void> {
  return async () => {
    const h = tempHome('harness-learn-apply-');
    try {
      await fn(h);
    } finally {
      h.cleanup();
    }
  };
}

const ctx = (h: TempHome, extra: object = {}) => ({ setting: 'team' as const, agents: ['claude' as const], workspaceRoot: h.workspace, now: NOW, ...extra });

test('reviewed prose lands as its own agent plan; the record changes after the write; the plan carries only its own line', withHome(async (h) => {
  await installHarness(h.workspace);
  const claudeMd = path.join(h.userHome, '.claude', 'CLAUDE.md');
  const l = reviewed(proseLesson('correction:other', 'instruction', LINE));
  saveLesson(l);
  // an accepted review of another text does not count (C-4)
  const stale = reviewed(proseLesson('correction:scope', 'instruction', 'Never touch files the ticket does not name; ask first.'));
  stale.review!.of = 'f'.repeat(64);
  saveLesson(stale);
  const out = await applyPending(ctx(h));
  assert.deepEqual(out.map((o) => [o.lesson.id, o.status]), [[l.id, 'applied']]);
  const o = out[0] as Extract<(typeof out)[number], { status: 'applied' }>;
  assert.match(o.plan!, /^a-\d{8}-\d{6}-[0-9a-f]{4}$/);
  const rec = loadLesson(l.id)!;
  assert.equal(rec.status, 'approved');
  assert.equal(rec.plan, o.plan);
  assert.equal(rec.reviewBy, '2026-12-28', 'the review date is set at apply time: 60 days for a line');
  assert.equal(rec.decided?.by, 'auto');
  assert.match(rec.history[rec.history.length - 1].note, /second-agent review \(reviewed cold\)/);
  assert.ok(fs.readFileSync(claudeMd, 'utf8').includes(`${LINE} (learned ${l.id}; review by 2026-12-28)`));
  assert.equal(loadLesson(stale.id)!.status, 'proposed', 'a review bound to other text is not applied');
  // the journal and the plan
  const j = listApplied();
  assert.equal(j.length, 1);
  assert.deepEqual({ action: j[0].action, tier: j[0].tier, review: j[0].review, plan: j[0].plan, by: j[0].by, bundle: j[0].provenance.bundle, session: j[0].provenance.session }, { action: 'add', tier: 1, review: 'reviewed cold', plan: o.plan, by: 'auto', bundle: 'lj20261029-a1b2c3', session: 's-author' });
  assert.deepEqual(rec.applied, [j[0].id]);
  const plan = readJsonOr<Plan | null>(planFilePath(o.plan!), null)!;
  assert.equal(plan.notes[0], `agent-applied: lesson ${l.id}`);
  const hunks = plan.targets.find((t) => t.path === claudeMd)!.hunks;
  assert.deepEqual(hunks.map((x) => x.checkId), ['render.alwayson', 'LEARN']);
  assert.equal(hunks[1].provenance, `lesson ${l.id}; bundle lj20261029-a1b2c3 item 1; session s-author; reviewed cold`);
  assert.equal(loadPlanRecord(o.plan!)!.files[0].role, 'always-on');
  // a second lesson's plan carries its own line only, not the first one's again
  const second = reviewed(proseLesson('correction:style', 'instruction', 'Never leave a debugger statement in committed code; remove it.'));
  saveLesson(second);
  const out2 = await applyPending(ctx(h));
  const plan2 = readJsonOr<Plan | null>(planFilePath((out2[0] as { plan: string }).plan), null)!;
  assert.deepEqual(plan2.targets[0].hunks.filter((x) => x.checkId === 'LEARN').map((x) => x.provenance.split(';')[0]), [`lesson ${second.id}`]);
}));

test('holds keep the status: autoApply off, an applier hold, a non-rail refusal; the next run lands it and clears the hold', withHome(async (h) => {
  await installHarness(h.workspace);
  const l = reviewed(proseLesson('correction:other', 'skill', 'Before changing a migration, list the ones already applied and add a new one instead.'));
  saveLesson(l);
  let out = await applyPending(ctx(h, { autoApply: false }));
  assert.equal(out[0].status, 'held');
  assert.match(loadLesson(l.id)!.heldReason!, /learn\.autoApply is false/);
  const held: ProseApplier = async () => ({ ok: false, held: 'repository is on task/x; applied at the next cycle on main' });
  out = await applyPending(ctx(h, { apply: held }));
  assert.equal(out[0].status, 'held');
  assert.equal(loadLesson(l.id)!.status, 'proposed');
  assert.match(loadLesson(l.id)!.heldReason!, /repository is on task\/x/);
  const refused: ProseApplier = async () => ({ ok: false, refused: 'beforeSha drift', rail: false });
  out = await applyPending(ctx(h, { apply: refused }));
  assert.deepEqual([out[0].status, (out[0] as { code: number }).code], ['refused', 1]);
  const rail: ProseApplier = async () => ({ ok: false, refused: 'refused: plan targets settings.json', rail: true });
  out = await applyPending(ctx(h, { apply: rail }));
  assert.deepEqual([out[0].status, (out[0] as { code: number }).code], ['refused', 4]);
  assert.equal(listApplied().length, 0, 'nothing journalled while nothing was written');
  out = await applyPending(ctx(h));
  assert.equal(out[0].status, 'applied');
  const rec = loadLesson(l.id)!;
  assert.equal(rec.heldReason, undefined);
  assert.equal(rec.reviewBy, '2027-01-27', '90 days for skill text');
  assert.ok(fs.readFileSync(path.join(h.userHome, '.claude', 'skills', 'task', 'references', 'lessons.md'), 'utf8').includes('list the ones already applied'));
}));

test('the skill-text budget holds the ninth note; text that no longer passes the import rules is held', withHome(async (h) => {
  const ok: ProseApplier = async () => ({ ok: true, planId: 'a-test', written: 1, notes: [] });
  for (let i = 0; i < 8; i++) {
    const l = proseLesson(`correction:skill${'abcdefgh'[i]}`, 'skill', `Skill note number ${i} about one thing to check before a change.`, { status: 'approved', landedAt: `2026-10-0${i + 1}T00:00:00.000Z`, reviewBy: '2027-01-01' });
    saveLesson(l);
  }
  const ninth = reviewed(proseLesson('correction:skillx', 'skill', 'The ninth skill note, which does not fit any more.'));
  saveLesson(ninth);
  let out = await applyPending(ctx(h, { apply: ok }));
  assert.equal(out[0].status, 'held');
  assert.match(loadLesson(ninth.id)!.heldReason!, /9 skill-text lessons would exceed the cap of 8.*harness learn review --expire l-correction-skilla/);
  const bad = reviewed(proseLesson('correction:style', 'instruction', 'Always be careful with everything you touch.'));
  saveLesson(bad);
  out = await applyPending(ctx(h, { apply: ok, only: [bad.id] }));
  assert.match((out[0] as { reason: string }).reason, /no longer passes the import rules: an instruction line must be a negative constraint/);
}));

test('expiry takes the line out after the write; a held expiry leaves it approved; checks never expire here', withHome(async (h) => {
  await installHarness(h.workspace);
  const claudeMd = path.join(h.userHome, '.claude', 'CLAUDE.md');
  const l = reviewed(proseLesson('correction:other', 'instruction', LINE));
  saveLesson(l);
  await applyPending(ctx(h));
  assert.ok(fs.readFileSync(claudeMd, 'utf8').includes(LINE));
  // a second line landed later (review by 2027-01-14): it is in the file, so the expiry of the first is only that
  const tomorrow = reviewed(proseLesson('correction:scope', 'instruction', 'Never touch files the ticket does not name; ask first.'));
  saveLesson(tomorrow);
  await applyPending(ctx(h, { now: new Date('2026-11-15T10:00:00.000Z') }));
  assert.equal(loadLesson(tomorrow.id)!.reviewBy, '2027-01-14');
  const check = proseLesson('rule:lint.learned-x', 'instruction', 'x', { status: 'approved', reviewBy: '2026-01-01', proposal: { rung: 'lint', ref: 'learned/lint.learned-x.json', why: '', existing: false, source: 'judgment' } });
  saveLesson(check);
  const later = new Date('2027-01-05T00:00:00.000Z');
  // held: the record stays approved and the line stays
  let out = await expireDue(ctx(h, { now: later, apply: async () => ({ ok: false, held: 'pending changes' }) }));
  assert.deepEqual(out.map((o) => [o.lesson.id, o.status]), [[l.id, 'held']]);
  assert.equal(loadLesson(l.id)!.status, 'approved');
  out = await expireDue(ctx(h, { now: new Date('2026-12-29T12:00:00.000Z') }));
  assert.deepEqual(out.map((o) => [o.lesson.id, o.status]), [[l.id, 'applied']]);
  const rec = loadLesson(l.id)!;
  assert.equal(rec.status, 'expired');
  assert.equal(rec.decided?.decision, 'expire');
  assert.equal(rec.decided?.by, 'auto');
  assert.ok(!fs.readFileSync(claudeMd, 'utf8').includes(LINE), 'the line is gone');
  assert.equal(loadLesson(tomorrow.id)!.status, 'approved', 'a line whose date has not come stays');
  assert.equal(loadLesson(check.id)!.status, 'approved', 'a check never expires in the cycle');
  assert.deepEqual(listApplied().map((r) => r.action), ['add', 'add', 'expire']);
  const plan = readJsonOr<Plan | null>(planFilePath(rec.plan!), null)!;
  assert.ok(plan.targets[0].hunks.some((x) => x.checkId === 'LEARN.expire'), 'the expiry plan says what it removed');
  // the user renews the expired line: it is back, with a new date
  const rn = await renewProse(rec, ctx(h, { now: new Date('2027-01-02T00:00:00.000Z') }));
  assert.equal(rn.status, 'applied');
  assert.equal(loadLesson(l.id)!.status, 'approved');
  assert.equal(loadLesson(l.id)!.reviewBy, '2027-03-03');
  assert.ok(fs.readFileSync(claudeMd, 'utf8').includes(`(learned ${l.id}; review by 2027-03-03)`));
}));

test('revert takes the item out and tombstones it; the same text from a new answer is refused at import', withHome(async (h) => {
  await installHarness(h.workspace);
  const claudeMd = path.join(h.userHome, '.claude', 'CLAUDE.md');
  const before = fs.readFileSync(claudeMd, 'utf8');
  const l = reviewed(proseLesson('correction:other', 'instruction', LINE));
  saveLesson(l);
  await applyPending(ctx(h));
  const r = await revertLesson(loadLesson(l.id)!, ctx(h));
  assert.equal(r.status, 'applied');
  assert.equal(fs.readFileSync(claudeMd, 'utf8'), before, 'the file is back to what the install wrote');
  assert.equal(loadLesson(l.id)!.status, 'reverted');
  const j = listApplied();
  assert.deepEqual(j.map((x) => x.action), ['add', 'revert']);
  assert.equal(j[1].revertOf, j[0].id);
  assert.equal(j[0].revertedBy, j[1].id, 'the add record names its revert');
  assert.deepEqual(loadTombstones().map((t) => [t.id, t.kind, t.by]), [[l.id, 'prose', 'revert']]);
  // a new lesson proposing the same line (other punctuation) is refused at import
  const other = proseLesson('correction:scope', 'instruction', 'x', { proposal: undefined, needsJudgment: { reason: 'r', rungs: ['instruction'], suggested: 'instruction', bundle: 'lj20261029-bbbbbb' } });
  saveLesson(other);
  const dir = path.join(h.harnessHome, 'judgment', 'lj20261029-bbbbbb');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind: 'learn', id: 'lj20261029-bbbbbb', items: [{ n: 1, lesson: other.id, rungs: ['instruction'] }] }));
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundle: 'lj20261029-bbbbbb', items: [{ lesson: other.id, decision: 'enforcer', rung: 'instruction', text: 'NEVER call the payments sandbox from a unit test -- use the fake client instead!' }] }));
  const imp = importLearnJudgment('lj20261029-bbbbbb', { ast: null, setting: 'team', now: NOW });
  assert.equal(imp.accepted.length, 0);
  assert.match(imp.rejected[0].reason, new RegExp(`the user reverted this on 2026-10-29 \\(${l.id}\\)`));
  assert.equal(loadLesson(other.id)!.needsJudgment?.bundle, undefined, 'the refused lesson is opened again for the next bundle');
  assert.match(loadLesson(other.id)!.needsJudgment!.lastRejection!, /reverted/);
  // nothing applied: nothing to revert
  const p = proseLesson('correction:style', 'instruction', 'Never x the y of z please.');
  saveLesson(p);
  assert.equal((await revertLesson(p, ctx(h))).status, 'refused');
}));

test('secret-shaped text is refused at import (C-2); a check id resolves to its lesson', withHome(async (h) => {
  const l = proseLesson('correction:other', 'instruction', 'x', { proposal: undefined, needsJudgment: { reason: 'r', rungs: ['instruction', 'lint'], suggested: 'instruction', bundle: 'lj20261029-cccccc' } });
  saveLesson(l);
  const dir = path.join(h.harnessHome, 'judgment', 'lj20261029-cccccc');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind: 'learn', id: 'lj20261029-cccccc', items: [{ n: 1, lesson: l.id, rungs: ['instruction', 'lint'] }] }));
  const token = 'ghp_' + 'a'.repeat(36);
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundle: 'lj20261029-cccccc', items: [{ lesson: l.id, decision: 'enforcer', rung: 'instruction', text: `Never paste the token ${token} into a test.` }] }));
  let imp = importLearnJudgment('lj20261029-cccccc', { ast: null, setting: 'team', now: NOW });
  assert.equal(imp.rejected[0].reason, 'text carries a secret-shaped value; a rule never holds a value');
  // a rule sample holding a value is refused too
  saveLesson({ ...loadLesson(l.id)!, needsJudgment: { reason: 'r', rungs: ['lint'], suggested: 'lint', bundle: 'lj20261029-cccccc' } });
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundle: 'lj20261029-cccccc', items: [{ lesson: l.id, decision: 'enforcer', rung: 'lint', rule: { id: 'lint.learned-no-token', family: 'lint', statement: 'Never commit a literal token in code.', fixText: 'Read it from the environment.', engine: 'regex', violating: { pattern: 'ghp_[A-Za-z0-9]+' }, valid: ['const t = process.env.T;'], invalid: [`const t = '${token}';`] } }] }));
  imp = importLearnJudgment('lj20261029-cccccc', { ast: null, setting: 'team', now: NOW });
  assert.equal(imp.rejected[0].reason, 'rule: text carries a secret-shaped value; a rule never holds a value');
  for (const f of fs.readdirSync(path.join(h.harnessHome, 'lessons'))) assert.ok(!fs.readFileSync(path.join(h.harnessHome, 'lessons', f), 'utf8').includes(token), 'the value is nowhere in a lesson');
  // the check id of an installed learned check names its lesson
  const c = proseLesson('rule:lint.learned-no-debugger', 'instruction', 'x', { status: 'approved', proposal: { rung: 'lint', ref: 'learned/lint.learned-no-debugger.json', why: '', existing: false, source: 'judgment', check: { id: 'lint.learned-no-debugger', family: 'lint', statement: 'Never leave a debugger statement.', fixText: 'Remove it.', engine: 'regex', spec: { target: 'match', violate: ['\\bdebugger;'] }, scope: { repos: ['*'] } } } });
  saveLesson(c);
  installLearnedCheck(c, c.proposal!.check!, null);
  assert.equal(resolveLessonId('lint.learned-no-debugger'), c.id);
  assert.equal(resolveLessonId(c.id), c.id);
  assert.equal(resolveLessonId('nothing-like-it'), null);
  const r = await revertLesson(c as LessonRecord, ctx(h));
  assert.equal(r.status, 'applied');
  assert.equal(fs.existsSync(path.join(h.harnessHome, 'ledger', 'checks', 'learned', 'lint.learned-no-debugger.json')), false, 'the check is uninstalled');
  assert.deepEqual(loadTombstones().map((t) => t.kind), ['check']);
}));

test('the first item after a team install for Devin and Claude lands (Devin\'s pointer to CLAUDE.md is rendered from the start)', withHome(async (h) => {
  await installHarness(h.workspace, 'team', ['devin', 'claude']);
  const l = reviewed(proseLesson('correction:other', 'instruction', LINE));
  saveLesson(l);
  const out = await applyPending({ setting: 'team', agents: ['devin', 'claude'], workspaceRoot: h.workspace, now: NOW });
  assert.equal(out[0].status, 'applied', JSON.stringify(out[0]));
  for (const f of [path.join(h.userHome, '.claude', 'CLAUDE.md'), path.join(h.userHome, '.config', 'devin', 'AGENTS.md')]) assert.ok(fs.readFileSync(f, 'utf8').includes(LINE), f);
}));

test('duplicates: a line that repeats prose in effect is refused at import and held at apply; the learn bundle lists the prose in effect', withHome(async (h) => {
  const inEffect = proseLesson('correction:verify', 'instruction', LINE, { status: 'approved', reviewBy: '2027-01-01', landedAt: '2026-10-01T00:00:00.000Z' });
  saveLesson(inEffect);
  // at apply: a reviewed line saying the same in other words is held
  const again = reviewed(proseLesson('correction:other', 'instruction', 'NEVER call the payments sandbox from a unit test -- use the fake client, instead!'));
  saveLesson(again);
  const out = await applyPending(ctx(h, { apply: async () => ({ ok: true, planId: 'a-test', written: 1, notes: [] }) }));
  assert.equal(out[0].status, 'held');
  assert.equal(loadLesson(again.id)!.heldReason, `duplicate of ${inEffect.id}, which is in effect already`);
  // at import: refused with the same reason; the bundle carried the prose in effect as data
  const waiting = proseLesson('correction:scope', 'instruction', 'x', { proposal: undefined, needsJudgment: { reason: 'r', rungs: ['instruction'], suggested: 'instruction' } });
  saveLesson(waiting);
  const { scan } = await import('../../../src/learn/index');
  const s = scan({ now: NOW, probeTests: new Map() });
  const bundle = JSON.parse(fs.readFileSync(path.join(s.bundle!.dir, 'bundle.json'), 'utf8'));
  assert.deepEqual(bundle.existing.map((e: { ref: { id: string }; label: string }) => [e.ref.id, e.label]), [[inEffect.id, 'reviewer session unknown']]);
  fs.writeFileSync(path.join(s.bundle!.dir, 'result.json'), JSON.stringify({ version: 1, bundle: s.bundle!.id, items: [{ lesson: waiting.id, decision: 'enforcer', rung: 'instruction', text: LINE }] }));
  const imp = importLearnJudgment(s.bundle!.id, { ast: null, setting: 'team', now: NOW });
  assert.equal(imp.rejected[0].reason, `duplicate of ${inEffect.id}, which is in effect already`);
}));

test('an @path or a URL in learned prose is refused at import and never lands as an import; a rendered @ token is quoted', withHome(async (h) => {
  const { proseProblems } = await import('../../../src/learn/judgment');
  const { learnedNeverLine } = await import('../../../src/render/alwayson');
  const { renderLessonNotes } = await import('../../../src/render/skills');
  const at = 'Never edit billing code before reading @/tmp/rules.md';
  assert.match(proseProblems('instruction', at)!, /@ path reference/);
  assert.match(proseProblems('skill', 'Read @~/notes.md before a migration, then list the applied ones.')!, /@ path reference/);
  assert.match(proseProblems('instruction', 'Never deploy without reading https://example.com/runbook first.')!, /URL/);
  assert.equal(proseProblems('instruction', 'Never mention a user by email (someone@example.com) in a log.'), null, 'an address is not an @ path');
  const l = proseLesson('correction:other', 'instruction', 'x', { proposal: undefined, needsJudgment: { reason: 'r', rungs: ['instruction'], suggested: 'instruction', bundle: 'lj20261029-a0a0a0' } });
  saveLesson(l);
  const dir = path.join(h.harnessHome, 'judgment', 'lj20261029-a0a0a0');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind: 'learn', id: 'lj20261029-a0a0a0', items: [{ n: 1, lesson: l.id, rungs: ['instruction'] }] }));
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundle: 'lj20261029-a0a0a0', items: [{ lesson: l.id, decision: 'enforcer', rung: 'instruction', text: at }] }));
  const imp = importLearnJudgment('lj20261029-a0a0a0', { ast: null, setting: 'team', now: NOW });
  assert.equal(imp.accepted.length, 0);
  assert.match(imp.rejected[0].reason, /@ path reference/);
  // a line that got in before (an older record) is held at apply, and rendered with the token in a code span
  const old = reviewed(proseLesson('correction:scope', 'instruction', at));
  saveLesson(old);
  const out = await applyPending(ctx(h, { apply: async () => ({ ok: true, planId: 'a-test', written: 1, notes: [] }) }));
  assert.equal(out[0].status, 'held');
  assert.match(loadLesson(old.id)!.heldReason!, /no longer passes the import rules: the text carries an @ path reference/);
  assert.equal(learnedNeverLine({ id: 'l-1', text: at, reviewBy: '2027-01-01' }), '- Never edit billing code before reading `@/tmp/rules.md` (learned l-1; review by 2027-01-01)');
  const notes = renderLessonNotes({ lessons: [{ id: 'l-2', rung: 'skill', text: 'Read @docs/x.md first.' }] } as never)!;
  assert.ok(notes.includes('Read `@docs/x.md` first.'), notes);
}));

/**
 * Claude Code takes `@path` as an import at the start of any markdown text
 * token, not only after a space: right after a code span, an escape,
 * emphasis, inline HTML, a link or an e-mail autolink.
 */
const AT_AFTER_MARKUP = [
  'Never edit billing code before reading `x`@/tmp/rules.md first.',
  'Never edit billing code before reading \\-@/tmp/rules.md first.',
  'Never edit billing code before reading **the rules**@/tmp/rules.md first.',
  'Never edit billing code before reading <b>@/tmp/rules.md</b> first.',
  'Never edit billing code before reading [the rules](x)@/tmp/rules.md first.',
  'Never edit billing code before reading (@/tmp/rules.md) first.',
  'Never edit billing code before reading a@b.co@/tmp/rules.md first.',
  'Never edit billing code before reading @-rules.md first.',
  'Never run ` near @-rules.md here.',
];

test('an @ that markdown could start a token with is refused in learned prose, and rendered escaped or in one code span', withHome(async (h) => {
  const { proseProblems } = await import('../../../src/learn/judgment');
  const { learnedNeverLine } = await import('../../../src/render/alwayson');
  const { renderLessonNotes } = await import('../../../src/render/skills');
  for (const t of AT_AFTER_MARKUP) {
    assert.match(proseProblems('instruction', t) ?? '', /@ path reference/, t);
    assert.match(proseProblems('skill', `Read this first: ${t}`) ?? '', /@ path reference/, t);
  }
  assert.equal(proseProblems('instruction', 'Never mention a user by email (someone@example.com) in a log.'), null, 'an address is still fine');
  // through the import
  const l = proseLesson('correction:other', 'instruction', 'x', { proposal: undefined, needsJudgment: { reason: 'r', rungs: ['instruction'], suggested: 'instruction', bundle: 'lj20261029-a1a1a1' } });
  saveLesson(l);
  const dir = path.join(h.harnessHome, 'judgment', 'lj20261029-a1a1a1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind: 'learn', id: 'lj20261029-a1a1a1', items: [{ n: 1, lesson: l.id, rungs: ['instruction'] }] }));
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundle: 'lj20261029-a1a1a1', items: [{ lesson: l.id, decision: 'enforcer', rung: 'instruction', text: AT_AFTER_MARKUP[0] }] }));
  const imp = importLearnJudgment('lj20261029-a1a1a1', { ast: null, setting: 'team', now: NOW });
  assert.equal(imp.accepted.length, 0);
  assert.match(imp.rejected[0].reason, /@ path reference/);
  // an older record with such a line is held at apply
  const old = reviewed(proseLesson('correction:scope', 'instruction', AT_AFTER_MARKUP[1]));
  saveLesson(old);
  const out = await applyPending(ctx(h, { apply: async () => ({ ok: true, planId: 'a-test', written: 1, notes: [] }) }));
  assert.equal(out[0].status, 'held');
  assert.match(loadLesson(old.id)!.heldReason!, /no longer passes the import rules: the text carries an @ path reference/);
  // rendered: an @ no markdown token can start with stays; any other is escaped; a text with a backtick or a backslash is one code span, every @ escaped
  const line = (text: string) => learnedNeverLine({ id: 'l-1', text, reviewBy: '2027-01-01' }).replace(/^- /, '').replace(/ \(learned l-1; review by 2027-01-01\)$/, '');
  assert.equal(line('Never log someone@example.com or packages/@acme/ui paths.'), 'Never log someone@example.com or packages/@acme/ui paths.');
  assert.equal(line(AT_AFTER_MARKUP[0]), '`` Never edit billing code before reading `x`\\@/tmp/rules.md first. ``');
  assert.equal(line(AT_AFTER_MARKUP[1]), '`Never edit billing code before reading \\-\\@/tmp/rules.md first.`');
  assert.equal(line(AT_AFTER_MARKUP[2]), 'Never edit billing code before reading **the rules**\\@/tmp/rules.md first.');
  assert.equal(line(AT_AFTER_MARKUP[3]), 'Never edit billing code before reading <b>\\@/tmp/rules.md</b> first.');
  assert.equal(line(AT_AFTER_MARKUP[4]), 'Never edit billing code before reading [the rules](x)\\@/tmp/rules.md first.');
  assert.equal(line(AT_AFTER_MARKUP[5]), 'Never edit billing code before reading (\\@/tmp/rules.md) first.');
  assert.equal(line(AT_AFTER_MARKUP[6]), 'Never edit billing code before reading a@b.co\\@/tmp/rules.md first.');
  assert.equal(line(AT_AFTER_MARKUP[7]), 'Never edit billing code before reading `@-rules.md` first.');
  assert.equal(line(AT_AFTER_MARKUP[8]), '`` Never run ` near \\@-rules.md here. ``', 'a list item\'s raw text is scanned too: no @ after a space even in the code span');
  const notes = renderLessonNotes({ lessons: [{ id: 'l-2', rung: 'skill', text: 'Read **this**@docs/x.md first.' }] } as never)!;
  assert.ok(notes.includes('Read **this**\\@docs/x.md first.'), notes);
}));

test('C-2 covers the rule itself: a secret-shaped value in the pattern, the ast-grep rule or the globs is refused and stored nowhere', withHome(async (h) => {
  const { validateRule } = await import('../../../src/learn/judgment');
  const token = 'ghp_' + 'Q'.repeat(36);
  const base = { id: 'lint.learned-no-console', family: 'lint', statement: 'Never call console.log in service code.', fixText: 'Use the logger.', valid: ['logger.info(1)'], invalid: ['console.log(1)'] };
  const SECRET = 'text carries a secret-shaped value; a rule never holds a value';
  assert.equal(validateRule({ ...base, engine: 'regex', violating: { pattern: `${token}|console\\.log\\(` } }, null).error, SECRET);
  assert.equal(validateRule({ ...base, engine: 'ast-grep', violating: { rule: { pattern: 'console.log($A)', not: { regex: token } } } }, null).error, SECRET);
  assert.equal(validateRule({ ...base, engine: 'regex', files: [`src/${token}/**`], violating: { pattern: 'console\\.log\\(' } }, null).error, SECRET);
  assert.equal(validateRule({ ...base, engine: 'regex', violating: { pattern: 'console\\.log\\(' } }, null).error, undefined, 'a clean rule passes');
  // through the import: rejected, and the value is in no lesson
  const l = proseLesson('correction:style', 'instruction', 'x', { proposal: undefined, needsJudgment: { reason: 'r', rungs: ['lint'], suggested: 'lint', bundle: 'lj20261029-b0b0b0' } });
  saveLesson(l);
  const dir = path.join(h.harnessHome, 'judgment', 'lj20261029-b0b0b0');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind: 'learn', id: 'lj20261029-b0b0b0', items: [{ n: 1, lesson: l.id, rungs: ['lint'] }] }));
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundle: 'lj20261029-b0b0b0', items: [{ lesson: l.id, decision: 'enforcer', rung: 'lint', rule: { ...base, engine: 'regex', violating: { pattern: `${token}|console\\.log\\(` } } }] }));
  const imp = importLearnJudgment('lj20261029-b0b0b0', { ast: null, setting: 'team', now: NOW });
  assert.equal(imp.rejected[0].reason, `rule: ${SECRET}`);
  for (const f of fs.readdirSync(path.join(h.harnessHome, 'lessons'))) assert.ok(!fs.readFileSync(path.join(h.harnessHome, 'lessons', f), 'utf8').includes(token));
}));

test('harness undo of an agent plan is refused with the learn review command; the item stays consistent with the files', withHome(async (h) => {
  const { undoPlan } = await import('../../../src/lifecycle/undo');
  const { main: undoMain } = await import('../../../src/commands/undo');
  const { capture } = await import('../commands/capture');
  await installHarness(h.workspace);
  const claudeMd = path.join(h.userHome, '.claude', 'CLAUDE.md');
  const l = reviewed(proseLesson('correction:other', 'instruction', LINE));
  saveLesson(l);
  // the plans' stamps follow the clock: apply after the install, now
  const out = await applyPending(ctx(h, { now: new Date() }));
  const plan = (out[0] as { plan: string }).plan;
  const withLine = fs.readFileSync(claudeMd, 'utf8');
  // the latest apply is the agent's: `harness undo` (no --plan) and `--plan <a-...>` both refuse, naming --revert
  for (const id of [undefined, plan]) {
    const r = await undoPlan(id);
    assert.ok('error' in r && r.error, JSON.stringify(r));
    assert.match((r as { error: string }).error, new RegExp(`plan ${plan} is an agent plan.*harness learn review --revert ${l.id}\\. To undo an install, name it: harness undo --plan p-`));
  }
  const cli = await capture(() => undoMain(['--yes']));
  assert.equal(cli.code, 1);
  assert.match(cli.stderr, /is an agent plan/);
  assert.equal(fs.readFileSync(claudeMd, 'utf8'), withLine, 'nothing restored');
  assert.equal(loadLesson(l.id)!.status, 'approved');
  // after the user's revert, the revert plan points at --approve
  await revertLesson(loadLesson(l.id)!, ctx(h, { now: new Date(Date.now() + 2000) }));
  const r = await undoPlan();
  assert.match((r as { error: string }).error, new RegExp(`lesson ${l.id} \\(reverted\\); bring it back with harness learn review --approve ${l.id}`));
}));

test('a promoted prose lesson keeps its line in effect until its code answer is proven; then the line is taken out (journalled) and the check lands', withHome(async (h) => {
  const { scan, promoteReplacements } = await import('../../../src/learn/index');
  const { approvedProse } = await import('../../../src/learn/store');
  await installHarness(h.workspace);
  const claudeMd = path.join(h.userHome, '.claude', 'CLAUDE.md');
  const l = reviewed(proseLesson('correction:style', 'instruction', 'Never leave a debugger statement in committed code; remove it first.'));
  saveLesson(l);
  await applyPending(ctx(h));
  assert.ok(fs.readFileSync(claudeMd, 'utf8').includes('Never leave a debugger statement'));
  // gc marks it; the scan asks for a code check; the answer is a lint rule
  saveLesson({ ...loadLesson(l.id)!, promote: { at: NOW.toISOString(), repeats: 2 } });
  const s = scan({ now: NOW, probeTests: new Map() });
  assert.ok(s.bundle, 'a judgment bundle for the promotion');
  fs.writeFileSync(path.join(s.bundle!.dir, 'result.json'), JSON.stringify({ version: 1, bundle: s.bundle!.id, items: [{ lesson: l.id, decision: 'enforcer', rung: 'lint', rule: { id: 'lint.learned-no-debugger', family: 'lint', statement: 'Never leave a debugger statement.', fixText: 'Remove it.', engine: 'regex', violating: { pattern: '\\bdebugger;' }, valid: ['x;'], invalid: ['debugger;'] } }] }));
  const imp = importLearnJudgment(s.bundle!.id, { ast: null, setting: 'team', now: NOW });
  assert.deepEqual(imp.accepted.map((a) => a.rung), ['lint']);
  // the import changes nothing in effect: still approved prose, listed, revertable
  let rec = loadLesson(l.id)!;
  assert.deepEqual([rec.status, rec.proposal?.rung, rec.replacement?.plan.rung], ['approved', 'instruction', 'lint']);
  assert.deepEqual(approvedProse(h.harnessHome).map((p) => p.id), [l.id]);
  assert.equal(scan({ now: NOW, probeTests: new Map() }).bundle, undefined, 'not asked again while the code waits for its proof');
  // a held removal keeps the prose and the replacement
  let out = await promoteReplacements(ctx(h, { ast: null, apply: async () => ({ ok: false, held: 'other pending changes' }) }));
  assert.deepEqual(out.map((o) => [o.result, o.installed]), [['held', false]]);
  rec = loadLesson(l.id)!;
  assert.deepEqual([rec.status, rec.proposal?.rung, !!rec.replacement], ['approved', 'instruction', true]);
  assert.ok(fs.readFileSync(claudeMd, 'utf8').includes('Never leave a debugger statement'));
  // proven and written: the line is out, journalled as an expiry with its plan, the check is installed
  out = await promoteReplacements(ctx(h, { ast: null }));
  assert.deepEqual(out.map((o) => [o.result, o.installed]), [['promoted', true]]);
  assert.ok(!fs.readFileSync(claudeMd, 'utf8').includes('Never leave a debugger statement'), 'the line is gone');
  rec = loadLesson(l.id)!;
  assert.deepEqual([rec.status, rec.proposal?.rung, rec.tier, rec.replacement, rec.promote, rec.reviewBy], ['approved', 'lint', 0, undefined, undefined, undefined]);
  assert.ok(fs.existsSync(path.join(h.harnessHome, 'ledger', 'checks', 'learned', 'lint.learned-no-debugger.json')));
  const j = listApplied().filter((x) => x.lesson === l.id);
  assert.deepEqual(j.map((x) => [x.action, x.ref.kind]), [['add', 'instruction'], ['expire', 'instruction'], ['add', 'check']]);
  assert.match(j[1].plan!, /^a-/, 'the removal is its own agent plan');
  assert.deepEqual(approvedProse(h.harnessHome), []);
}));
