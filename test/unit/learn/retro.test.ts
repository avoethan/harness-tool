/**
 * `harness learn retro` (src/learn/retro.ts): the bundle from the tickets
 * that reached the gate (names and counts, never a title), one at a time;
 * the import: a class becomes its lesson (or reuses the pending one, C-10),
 * the learn import's rules apply, and the refusals (both or neither of
 * lesson and class, a class not in the bundle, a decided class, an 11th
 * item, a wrong bundle).
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../../../src/commands/learn';
import { importRetro, retroDue, writeRetroBundle } from '../../../src/learn/retro';
import { lessonIdFor } from '../../../src/learn/classes';
import { loadLesson, saveLesson } from '../../../src/learn/store';
import { capture } from '../commands/capture';
import { buildFixture, PLANTED } from '../report/fixture';
import { proseLesson, tempHome, type TempHome } from './helpers';

const NOW = new Date('2026-10-29T10:00:00.000Z');
const SINCE = new Date('2026-09-15T00:00:00.000Z');
const RULE = { id: 'lint.learned-no-any', family: 'lint', statement: 'Never declare a value as any in service code.', fixText: 'Give it a type or unknown.', engine: 'regex', violating: { pattern: ':\\s*any\\b' }, valid: ['const x: number = 1;'], invalid: ['const x: any = 1;'] };

function withHome(fn: (h: TempHome) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const h = tempHome('harness-learn-retro-');
    try {
      buildFixture(h.harnessHome, h.workspace);
      await fn(h);
    } finally {
      h.cleanup();
    }
  };
}

function answer(dir: string, v: unknown): void {
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(v));
}

test('the bundle: one row per ticket that reached the gate, counts only, no title; one retro at a time', withHome(async (h) => {
  const w = writeRetroBundle({ since: SINCE, now: NOW });
  assert.ok(!('none' in w), JSON.stringify(w));
  if ('none' in w) return;
  assert.match(w.id, /^rt\d{8}-[0-9a-f]{6}$/);
  const bundle = JSON.parse(fs.readFileSync(path.join(w.dir, 'bundle.json'), 'utf8'));
  assert.equal(bundle.kind, 'retro');
  assert.equal(bundle.tickets.length, 2);
  const t1 = bundle.tickets.find((t: { task: string }) => t.task === 't-1111111111');
  assert.deepEqual(t1.gate, { attempts: 2, final: 'PASS', blocked: false });
  assert.deepEqual(t1.corrections, { style: 2, test: 1 });
  assert.deepEqual(t1.signals, { review: 0, intake: 0, jira: 0 });
  const keys = bundle.classes.map((c: { key: string }) => c.key).sort();
  assert.deepEqual(keys, ['rule:lint.no-explicit-any', 'step:lint']);
  const text = fs.readFileSync(path.join(w.dir, 'bundle.json'), 'utf8') + fs.readFileSync(path.join(w.dir, 'prompt.md'), 'utf8');
  assert.ok(!text.includes(PLANTED.ticketWord) && !text.includes('Second task'), 'no ticket title');
  assert.match(fs.readFileSync(path.join(w.dir, 'prompt.md'), 'utf8'), /harness learn --import-judgment rt/);
  // one at a time: the next waits for this one's answer
  const again = writeRetroBundle({ since: SINCE, now: NOW });
  assert.match('none' in again ? again.none : '', /waits for its answer/);
  assert.equal(retroDue(NOW).due, false);
  // the command: no ticket in the window is not an error
  const empty = await capture(() => main(['retro', '--since', '0d', '--json']));
  assert.equal(empty.code, 0);
  assert.equal(JSON.parse(empty.stdout).id, null);
  assert.equal((await capture(() => main(['retro', '--since', 'soon']))).code, 2);
}));

test('the import: a class becomes its lesson and takes the learn import\'s rules; the refusals', withHome(async (h) => {
  // a pending lesson of one class (C-10: reused) and a decided one of another
  const pending = proseLesson('step:lint', 'skill', 'x', { proposal: undefined, needsJudgment: { reason: 'r', rungs: ['lint', 'test', 'skill', 'instruction'], suggested: 'lint' } });
  saveLesson(pending);
  const w = writeRetroBundle({ since: SINCE, now: NOW });
  if ('none' in w) throw new Error(w.none);
  const bundle = JSON.parse(fs.readFileSync(path.join(w.dir, 'bundle.json'), 'utf8'));
  assert.deepEqual(bundle.items.map((i: { lesson: string }) => i.lesson), [pending.id], 'lessons waiting with no proposal are items');
  const items = [
    { class: 'rule:lint.no-explicit-any', decision: 'enforcer', rung: 'lint', why: 'a code shape', rule: RULE },
    { class: 'step:lint', decision: 'enforcer', rung: 'instruction', why: 'w', text: 'Never leave a lint warning for the gate to find; run the linter first.' },
    { lesson: pending.id, class: 'step:lint', decision: 'not-a-lesson' },
    { class: 'correction:nothing', decision: 'not-a-lesson' },
    ...Array.from({ length: 8 }, () => ({ class: 'rule:lint.no-explicit-any', decision: 'not-a-lesson' })),
  ];
  answer(w.dir, { version: 1, bundle: w.id, items });
  const r = importRetro(w.id, { ast: null, setting: 'team', now: NOW });
  assert.equal(r.error, undefined);
  const anyId = lessonIdFor('rule:lint.no-explicit-any');
  assert.deepEqual(r.accepted.map((a) => [a.lesson, a.rung]), [[anyId, 'lint'], [pending.id, 'instruction']]);
  const born = loadLesson(anyId)!;
  assert.equal(born.status, 'proposed');
  assert.equal(born.tier, 0);
  assert.equal(born.origin?.bundle, w.id);
  assert.ok(born.sources.length >= 1, 'the window\'s occurrences are its sources');
  assert.equal(loadLesson(pending.id)!.proposal?.rung, 'instruction', 'the pending lesson of the class was reused');
  const reasons = r.rejected.map((x) => x.reason);
  assert.ok(reasons.includes('name either lesson or class, not both'));
  assert.ok(reasons.includes('class correction:nothing is not in the bundle'));
  assert.ok(reasons.includes('more than 10 items'));
  assert.ok(reasons.includes('the lesson is answered twice'));
  // a class whose lesson has a proposal now is refused on a second answer
  answer(w.dir, { version: 1, bundle: w.id, items: [{ class: 'rule:lint.no-explicit-any', decision: 'not-a-lesson' }] });
  const again = importRetro(w.id, { ast: null, setting: 'team', now: NOW });
  assert.match(again.rejected[0].reason, /^class rule:lint\.no-explicit-any already has lesson l-rule-lint-no-explicit-any-[0-9a-f]{6} \(proposed, lint proposed\)$/);
  // a wrong bundle refuses the file
  answer(w.dir, { version: 1, bundle: 'rt20261029-000000', items: [] });
  assert.match(importRetro(w.id, { ast: null, setting: 'team', now: NOW }).error!, /answers bundle rt20261029-000000/);
}));

test('the import numbers items as the answer does: provenance and rejections name the answer\'s own item', withHome(async () => {
  const pending = proseLesson('step:lint', 'skill', 'x', { proposal: undefined, needsJudgment: { reason: 'r', rungs: ['lint', 'test', 'skill', 'instruction'], suggested: 'lint' } });
  saveLesson(pending);
  const w = writeRetroBundle({ since: SINCE, now: NOW });
  if ('none' in w) throw new Error(w.none);
  answer(w.dir, {
    version: 1,
    bundle: w.id,
    items: [
      { class: 'correction:nothing', decision: 'not-a-lesson' },
      { class: 'step:lint', decision: 'enforcer', rung: 'instruction', why: 'w', text: 'Never leave a lint warning for the gate to find; run the linter first.' },
      { class: 'rule:lint.no-explicit-any', decision: 'enforcer', rung: 'instruction', text: 'Always type things.' },
    ],
  });
  const r = importRetro(w.id, { ast: null, setting: 'team', now: NOW });
  assert.deepEqual(r.accepted.map((a) => a.lesson), [pending.id]);
  assert.equal(loadLesson(pending.id)!.origin?.item, 2, 'the second item of the answer');
  assert.deepEqual(r.rejected.map((x) => x.item).sort(), [1, 3]);
  assert.match(r.rejected.find((x) => x.item === 3)!.reason, /negative constraint/);
}));
