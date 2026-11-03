/**
 * The second-agent review (src/learn/review.ts): one review bundle for the
 * prose that needs one, bound to the text it asks about; the import's
 * whole-file and per-item refusals; the label from the submit records; a
 * review answered once; accept applies at once (C-5); revise goes back to
 * the author once (lead decision 4) and a second revise holds it for the
 * user; reject holds it; items without a usable answer are asked again.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { importReview, isReviewId, needsReview, reviewLabel, writeReviewBundles } from '../../../src/learn/review';
import { importLearnJudgment } from '../../../src/learn/judgment';
import { scan, decide } from '../../../src/learn/index';
import { listLessons, loadLesson, saveLesson, reviewHash } from '../../../src/learn/store';
import { recordSubmit, type SubmitRecord } from '../../../src/judgment';
import type { ProseApplier } from '../../../src/learn/apply';
import { proseLesson, tempHome, type TempHome } from './helpers';

const NOW = new Date('2026-10-29T10:00:00.000Z');
const LINE = 'Never call the payments sandbox from a unit test; use the fake client instead.';
let planned = 0;
const apply: ProseApplier = async () => ({ ok: true, planId: `a-test-${++planned}`, written: 1, notes: [] });

function withHome(fn: (h: TempHome) => Promise<void>): () => Promise<void> {
  return async () => {
    const h = tempHome('harness-learn-review-');
    try {
      await fn(h);
    } finally {
      h.cleanup();
    }
  };
}

const ctx = (h: TempHome) => ({ setting: 'team' as const, agents: ['claude' as const], workspaceRoot: h.workspace, now: NOW, apply, measure: () => [40] });

function answer(h: TempHome, id: string, json: unknown): void {
  fs.writeFileSync(path.join(h.harnessHome, 'judgment', id, 'result.json'), typeof json === 'string' ? json : JSON.stringify(json));
}

const ok = (why = 'fine') => ({ ok: true, why });
const item = (n: number, verdict: string, extra: Record<string, unknown> = {}) => ({ n, contradiction: ok(), specificity: ok(), enforceability: ok(), scope: ok(), verdict, why: 'read it against the file', ...extra });

test('labels: cold, by a subagent, the same session, unknown', () => {
  const rec = (sessionId: string, extra: Partial<SubmitRecord> = {}): SubmitRecord => ({ version: 1, sessionId, agent: 'claude', at: NOW.toISOString(), tool: 'Bash', ...extra });
  assert.equal(reviewLabel(rec('s1'), rec('s2')), 'reviewed cold');
  assert.equal(reviewLabel(rec('s1', { transcriptPath: '/t/main.jsonl' }), rec('s1', { transcriptPath: '/t/main.jsonl', agentId: 'agent-7' })), 'reviewed by a subagent');
  assert.equal(reviewLabel(rec('s1'), rec('s1')), 'reviewed in the same session');
  assert.equal(reviewLabel(null, rec('s1')), 'reviewer session unknown');
  assert.equal(reviewLabel(rec('nosession'), rec('s1')), 'reviewer session unknown');
  assert.ok(isReviewId('rv20261029-a1b2c3') && !isReviewId('lj20261029-a1b2c3'));
});

test('one review bundle for the prose that needs it, escaped and stamped; a second call writes nothing', withHome(async (h) => {
  const a = proseLesson('correction:other', 'instruction', LINE);
  const b = proseLesson('correction:scope', 'skill', 'Ask before touching files the ticket does not name; say which and why.');
  const code = proseLesson('correction:style', 'instruction', 'x', { proposal: { rung: 'lint', ref: 'learned/x.json', why: '', existing: false, source: 'judgment' } });
  const neighbour = proseLesson('correction:verify', 'instruction', 'Never claim a check passed without running it; token ghp_' + 'b'.repeat(36) + '.', { status: 'approved', reviewBy: '2027-01-01' });
  for (const l of [a, b, code, neighbour]) saveLesson(l);
  assert.deepEqual([a, b, code, neighbour].map(needsReview), [true, true, false, false]);
  const w = writeReviewBundles({ ...ctx(h), only: undefined })!;
  assert.ok(w && isReviewId(w.id), JSON.stringify(w));
  assert.deepEqual(w.lessons.sort(), [a.id, b.id].sort());
  const bundle = JSON.parse(fs.readFileSync(path.join(w.dir, 'bundle.json'), 'utf8'));
  assert.equal(bundle.kind, 'review');
  assert.deepEqual(bundle.authorBundles, ['lj20261029-a1b2c3']);
  const text = JSON.stringify(bundle);
  assert.ok(!text.includes('ghp_bbbb'), 'neighbours are escaped: no secret-shaped value');
  const instr = bundle.items.find((i: { lesson: string }) => i.lesson === a.id);
  assert.deepEqual(instr.neighbours.map((x: { id: string }) => x.id), [neighbour.id]);
  assert.equal(instr.of, reviewHash(a.proposal));
  assert.equal(bundle.budgets.learnedLines.used, 1);
  assert.match(fs.readFileSync(path.join(w.dir, 'prompt.md'), 'utf8'), /harness learn --import-judgment rv/);
  for (const id of [a.id, b.id]) assert.deepEqual({ bundle: loadLesson(id)!.review!.bundle, of: loadLesson(id)!.review!.of }, { bundle: w.id, of: reviewHash(loadLesson(id)!.proposal) });
  assert.equal(writeReviewBundles(ctx(h)), null, 'nothing more to ask');
}));

test('the import: whole-file refusals, per-item refusals, the label, accept applied at once, answered once', withHome(async (h) => {
  const a = proseLesson('correction:other', 'instruction', LINE);
  const b = proseLesson('correction:scope', 'skill', 'Ask before touching files the ticket does not name; say which and why.');
  const c = proseLesson('correction:test', 'instruction', 'Never mark a criterion covered without a check that ran red first.');
  for (const l of [a, b, c]) saveLesson(l);
  recordSubmit('lj20261029-a1b2c3', { sessionId: 's-author', agent: 'claude', tool: 'Bash' });
  const w = writeReviewBundles(ctx(h))!;
  const ns = JSON.parse(fs.readFileSync(path.join(w.dir, 'bundle.json'), 'utf8')).items as Array<{ n: number; lesson: string }>;
  const n = (id: string) => ns.find((x) => x.lesson === id)!.n;
  recordSubmit(w.id, { sessionId: 's-reviewer', agent: 'claude', tool: 'Bash' });
  // whole file
  answer(h, w.id, `{"version":1,"bundle":"${w.id}","items":[]}\u202e`);
  assert.match((await importReview(w.id, ctx(h))).error!, /hidden Unicode/);
  answer(h, w.id, { version: 1, bundle: 'rv20261029-000000', items: [] });
  assert.match((await importReview(w.id, ctx(h))).error!, /answers bundle rv20261029-000000/);
  answer(h, w.id, { version: 1, items: [] });
  assert.match((await importReview(w.id, ctx(h))).error!, /must name its bundle/);
  // per item: a missing check, `with` not a neighbour, accept with a failed check, a duplicate; then good answers
  answer(h, w.id, {
    version: 1,
    bundle: w.id,
    items: [
      { n: n(a.id), contradiction: ok(), specificity: ok(), scope: ok(), verdict: 'accept', why: 'w' },
      item(n(b.id), 'accept', { contradiction: { ok: false, with: 'l-nope-000000', why: 'clash' } }),
      item(n(c.id), 'accept', { enforceability: { ok: false, why: 'a rule would do' } }),
      item(n(a.id), 'accept'),
      item(99, 'accept'),
    ],
  });
  let r = await importReview(w.id, ctx(h));
  assert.equal(r.error, undefined);
  assert.deepEqual(r.rejected.map((x) => x.reason), [
    'enforceability.ok must be true or false',
    "contradiction.with must be an id from the item's neighbours",
    'accept needs all four checks ok; say revise or reject',
    'the item is answered twice',
    'n is not an item of this bundle',
  ]);
  assert.deepEqual(r.askedAgain.sort(), [a.id, b.id, c.id].sort(), 'every item without a usable answer is asked again');
  assert.equal(loadLesson(a.id)!.review, undefined);
  // answered once: the same bundle never imports twice
  assert.match((await importReview(w.id, ctx(h))).error!, /already imported .*answered once/);
  // a fresh bundle; this time good answers: accept applies at once, labelled cold
  const w2 = writeReviewBundles(ctx(h))!;
  recordSubmit(w2.id, { sessionId: 's-reviewer', agent: 'claude', tool: 'Bash' });
  const ns2 = JSON.parse(fs.readFileSync(path.join(w2.dir, 'bundle.json'), 'utf8')).items as Array<{ n: number; lesson: string }>;
  answer(h, w2.id, { version: 1, bundle: w2.id, items: ns2.map((x) => item(x.n, x.lesson === c.id ? 'reject' : 'accept')) });
  r = await importReview(w2.id, ctx(h));
  assert.deepEqual(r.rejected, []);
  assert.deepEqual(r.accepted.map((x) => [x.lesson, x.verdict, x.label]).sort(), [[a.id, 'accept', 'reviewed cold'], [b.id, 'accept', 'reviewed cold'], [c.id, 'reject', 'reviewed cold']].sort());
  assert.deepEqual(r.applied.map((o) => [o.lesson.id, o.status]).sort(), [[a.id, 'applied'], [b.id, 'applied']].sort());
  assert.equal(loadLesson(a.id)!.status, 'approved');
  assert.match(loadLesson(a.id)!.plan!, /^a-test-/);
  // reject holds it for the user; the user's approval applies it, labelled as the user's
  const held = loadLesson(c.id)!;
  assert.equal(held.status, 'proposed');
  assert.match(held.heldReason!, /second-agent review rejected it: read it against the file; the user decides/);
  const d = await decide([{ action: 'approve', id: c.id }], ctx(h));
  assert.equal(d.decisions[0].ok, true, d.decisions[0].message);
  assert.equal(loadLesson(c.id)!.status, 'approved');
  assert.equal(loadLesson(c.id)!.heldReason, undefined);
}));

test('a replaced proposal clears its review; a late answer is superseded (C-4)', withHome(async (h) => {
  const a = proseLesson('correction:other', 'instruction', LINE, { needsJudgment: undefined });
  saveLesson(a);
  const w = writeReviewBundles(ctx(h))!;
  // the author's answer is re-submitted with another text and imported again
  const dir = path.join(h.harnessHome, 'judgment', 'lj20261029-a1b2c3');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind: 'learn', id: 'lj20261029-a1b2c3', items: [{ n: 1, lesson: a.id, rungs: ['instruction'] }] }));
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundle: 'lj20261029-a1b2c3', items: [{ lesson: a.id, decision: 'enforcer', rung: 'instruction', text: 'Never call any sandbox from a test at all; mock every client.' }] }));
  assert.equal(importLearnJudgment('lj20261029-a1b2c3', { ast: null, setting: 'team', now: NOW }).accepted.length, 1);
  assert.equal(loadLesson(a.id)!.review, undefined, 'the review of the old text is gone');
  assert.ok(needsReview(loadLesson(a.id)!));
  answer(h, w.id, { version: 1, bundle: w.id, items: [item(1, 'accept')] });
  const r = await importReview(w.id, ctx(h));
  assert.match(r.rejected[0].reason, /^superseded/);
  assert.equal(loadLesson(a.id)!.status, 'proposed', 'nothing unreviewed lands');
}));

test('revise goes back to the author once with the reviewer\'s why; the second revise holds it for the user', withHome(async (h) => {
  const a = proseLesson('correction:other', 'instruction', LINE);
  saveLesson(a);
  const w = writeReviewBundles(ctx(h))!;
  answer(h, w.id, { version: 1, bundle: w.id, items: [item(1, 'revise', { why: 'name the fake client module' })] });
  await importReview(w.id, ctx(h));
  let l = loadLesson(a.id)!;
  assert.equal(l.proposal, undefined, 'the proposal goes back to the author');
  assert.deepEqual({ reason: l.needsJudgment?.reason, rungs: l.needsJudgment?.rungs, lastReview: l.needsJudgment?.lastReview }, { reason: 'reviewer: name the fake client module', rungs: ['instruction'], lastReview: 'name the fake client module' });
  assert.equal(l.revisions, 1);
  // the next scan asks the author again, with the reviewer's why on the item; the ladder does not overwrite it
  const s = scan({ now: NOW, probeTests: new Map() });
  assert.ok(s.bundle, 'a new learn bundle');
  const lb = JSON.parse(fs.readFileSync(path.join(s.bundle!.dir, 'bundle.json'), 'utf8'));
  const it = lb.items.find((x: { lesson: string }) => x.lesson === a.id);
  assert.equal(it.lastReview, 'name the fake client module');
  assert.deepEqual(it.rungs, ['instruction']);
  // the author answers; the second review revises again: held for the user
  fs.writeFileSync(path.join(s.bundle!.dir, 'result.json'), JSON.stringify({ version: 1, bundle: s.bundle!.id, items: [{ lesson: a.id, decision: 'enforcer', rung: 'instruction', text: 'Never call the payments sandbox from a unit test; use test/fakes/payments.ts.' }] }));
  assert.equal(importLearnJudgment(s.bundle!.id, { ast: null, setting: 'team', now: NOW }).accepted.length, 1);
  const w2 = writeReviewBundles(ctx(h))!;
  answer(h, w2.id, { version: 1, bundle: w2.id, items: [item(1, 'revise', { why: 'still vague' })] });
  await importReview(w2.id, ctx(h));
  l = loadLesson(a.id)!;
  assert.ok(l.proposal, 'kept for the user this time');
  assert.equal(l.revisions, 2);
  assert.match(l.heldReason!, /asked for a second revision: still vague; the user decides/);
  assert.equal(writeReviewBundles(ctx(h)), null, 'not asked a third time');
  assert.equal(listLessons().filter((x) => x.status === 'approved').length, 0);
}));

test('the label counts every submitter: a result the author\'s own session replaced after a subagent\'s submit is "reviewed in the same session"', withHome(async (h) => {
  const a = proseLesson('correction:other', 'instruction', LINE);
  saveLesson(a);
  recordSubmit('lj20261029-a1b2c3', { sessionId: 's1', agent: 'claude', tool: 'Bash', transcriptPath: '/t/main.jsonl' });
  const w = writeReviewBundles(ctx(h))!;
  // a subagent of the same session submits first, then the author's main session replaces the result
  recordSubmit(w.id, { sessionId: 's1', agent: 'claude', tool: 'Bash', transcriptPath: '/t/main.jsonl', agentId: 'agent-2' });
  recordSubmit(w.id, { sessionId: 's1', agent: 'claude', tool: 'Bash', transcriptPath: '/t/main.jsonl' });
  answer(h, w.id, { version: 1, bundle: w.id, items: [item(1, 'accept')] });
  const r = await importReview(w.id, ctx(h));
  assert.deepEqual(r.accepted.map((x) => x.label), ['reviewed in the same session']);
  assert.equal(loadLesson(a.id)!.review!.label, 'reviewed in the same session');
  // one submitter only, another session: still cold
  const b = proseLesson('correction:scope', 'instruction', 'Never touch files the ticket does not name; ask first.');
  saveLesson(b);
  const w2 = writeReviewBundles(ctx(h))!;
  recordSubmit(w2.id, { sessionId: 's9', agent: 'claude', tool: 'Bash' });
  answer(h, w2.id, { version: 1, bundle: w2.id, items: [item(1, 'accept')] });
  assert.deepEqual((await importReview(w2.id, ctx(h))).accepted.map((x) => x.label), ['reviewed cold']);
}));
