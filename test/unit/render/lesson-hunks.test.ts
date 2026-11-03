/**
 * D2 in the renderer: one `LEARN` hunk per learned Never line of every
 * always-on file (its content hash is the rendered line's, its provenance
 * the lesson's), one hunk per skill-text note in `references/lessons.md`;
 * the task skill names that file whether or not it exists yet (the learning
 * cycle writes it later and never rewrites the skill); and Devin's pointer to
 * Claude's always-on file does not wait for the file to exist.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { renderHarness } from '../../../src/render/index';
import { learnedNeverLine } from '../../../src/render/alwayson';
import { sha256 } from '../../../src/lib/hash';
import type { ProseLine } from '../../../src/learn/store';
import { context } from './helpers';

const LESSONS: ProseLine[] = [
  { id: 'l-correction-other-aaaaaa', rung: 'instruction', text: 'Never call the payments sandbox from a unit test; use the fake client instead.', reviewBy: '2026-12-28', provenance: 'lesson l-correction-other-aaaaaa; bundle lj20261029-a1b2c3 item 1; session s-1; reviewed cold' },
  { id: 'l-correction-scope-bbbbbb', rung: 'instruction', text: 'Never touch files the ticket does not name; ask first.', reviewBy: '2027-01-02' },
  { id: 'l-correction-test-cccccc', rung: 'skill', text: 'Before changing a migration, list the ones already applied and add a new one instead.', reviewBy: '2027-01-27', provenance: 'lesson l-correction-test-cccccc; bundle lj20261029-a1b2c3 item 2; session s-1; reviewed by a subagent' },
  { id: 'l-correction-verify-dddddd', rung: 'skill', text: 'Run the one-test command for the file you changed before the gate.', reviewBy: '2027-01-27' },
];

test('always-on: render.alwayson plus one LEARN hunk per learned line, hashed by the rendered line', () => {
  const ctx = { ...context('team', ['claude', 'codex']), lessons: LESSONS };
  const files = renderHarness(ctx).files.filter((f) => f.role === 'always-on');
  assert.equal(files.length, 2);
  for (const f of files) {
    assert.deepEqual(f.hunks.map((h) => h.checkId), ['render.alwayson', 'LEARN', 'LEARN'], f.path);
    const [, first, second] = f.hunks;
    assert.equal(first.contentHash, sha256(learnedNeverLine(LESSONS[0])));
    assert.ok(f.content.includes(learnedNeverLine(LESSONS[0])), 'the hashed line is the rendered one');
    assert.equal(first.provenance, LESSONS[0].provenance);
    assert.match(first.reason, /^learned instruction line l-correction-other-aaaaaa: "Never call the payments sandbox.*" \(review by 2026-12-28\)$/);
    assert.equal(second.provenance, 'lesson l-correction-scope-bbbbbb', 'a lesson without provenance is named by its id');
  }
});

test('lessons.md: one hunk per note; the header says how notes land and how they are taken out', () => {
  const ctx = { ...context('team', ['claude']), lessons: LESSONS };
  const f = renderHarness(ctx).files.find((x) => x.path.endsWith(path.join('task', 'references', 'lessons.md')))!;
  assert.equal(f.role, 'skill-ref');
  assert.deepEqual(f.hunks.map((h) => [h.checkId, h.provenance]), [
    ['LEARN', LESSONS[2].provenance],
    ['LEARN', 'lesson l-correction-verify-dddddd'],
  ]);
  assert.equal(f.hunks[0].contentHash, sha256(LESSONS[2].text));
  assert.match(f.content, /reviewed by a second agent or approved by the user, and reversible with `harness learn review --revert <id>`/);
});

test('the task skill always names references/lessons.md, when present; Devin points at CLAUDE.md before it exists', () => {
  const ctx = context('team', ['devin', 'claude']);
  assert.ok(!fs.existsSync(path.join(ctx.userHome, '.claude', 'CLAUDE.md')), 'no CLAUDE.md on disk');
  const files = renderHarness(ctx).files;
  for (const f of files.filter((x) => x.path.endsWith(path.join('task', 'SKILL.md')))) assert.match(f.content, /read `references\/lessons\.md` next to this file when present/, f.path);
  assert.equal(files.some((x) => x.path.endsWith('lessons.md')), false, 'no lessons, no lessons file');
  const devin = files.find((x) => x.role === 'always-on' && x.agent === 'devin')!;
  assert.match(devin.content, /Devin does not load `~\/\.claude\/CLAUDE\.md`/);
  // Devin alone: no pointer to an agent that is not configured
  const solo = renderHarness(context('team', ['devin'])).files.find((x) => x.role === 'always-on')!;
  assert.doesNotMatch(solo.content, /CLAUDE\.md/);
});
