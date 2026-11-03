/**
 * The weekly learn digest (src/learn/digest.ts): its sections from the
 * journal, the lessons and the bundles; the revert command per item in
 * effect and the renew command per expiring line; the page is redacted; an
 * agent's run (no terminal) leaves the read clock where it was (C-8), the
 * user's read in a terminal stops the nudge for a week, and something new
 * after that week makes it ready again.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../../../src/commands/learn';
import { buildLearnDigest, digestReady, formatLearnDigest, loadDigestState, writeLearnDigest } from '../../../src/learn/digest';
import { applyPending } from '../../../src/learn/apply';
import { journal, saveLesson } from '../../../src/learn/store';
import { writeBundle } from '../../../src/judgment';
import { capture, withTty } from '../commands/capture';
import { proseLesson, reviewed, tempHome, type TempHome } from './helpers';

const NOW = new Date('2026-10-29T10:00:00.000Z');

function withHome(fn: (h: TempHome) => Promise<void>): () => Promise<void> {
  return async () => {
    const h = tempHome('harness-learn-digest-');
    try {
      await fn(h);
    } finally {
      h.cleanup();
    }
  };
}

const apply = async () => ({ ok: true as const, planId: 'a-20261029-100000-abcd', written: 1, notes: [] });

test('the sections: applied with label, provenance and revert; expiring with renew; waiting for the user; bundles waiting for an agent; redacted', withHome(async (h) => {
  const a = reviewed(proseLesson('correction:other', 'instruction', 'Never call the payments sandbox from a unit test; use the fake client instead.'));
  saveLesson(a);
  await applyPending({ setting: 'team', agents: ['claude'], workspaceRoot: h.workspace, now: NOW, apply, measure: () => [40] });
  const soon = proseLesson('correction:scope', 'skill', 'Ask before touching files the ticket does not name; say which and why.', { status: 'approved', reviewBy: '2026-11-05', landedAt: '2026-08-07T00:00:00.000Z' });
  saveLesson(soon);
  const held = proseLesson('correction:style', 'instruction', 'Never leave a debugger statement in committed code; remove it.', { heldReason: 'the second-agent review rejected it: vague' });
  saveLesson(held);
  // a journalled change whose text carries a secret-shaped value: the page never shows it
  const leak = proseLesson('correction:verify', 'instruction', 'x', { status: 'approved' });
  journal(leak, { at: NOW.toISOString(), action: 'add', tier: 1, proof: 'unproven, labelled', review: `reviewed cold; token ghp_${'c'.repeat(36)}`, by: 'auto', provenance: {} }, NOW);
  writeBundle('review', 'rv20261029-dddddd', { items: [] }, '# prompt\n', { now: NOW });
  const d = buildLearnDigest({ since: new Date(NOW.getTime() - 7 * 86_400_000), now: NOW });
  assert.deepEqual(d.applied.map((x) => [x.lesson, x.action, x.review, x.inEffect]).slice(0, 1), [[a.id, 'add', 'reviewed cold', true]]);
  assert.deepEqual(d.expiring.map((x) => [x.lesson, x.daysLeft]), [[soon.id, 7]]);
  assert.deepEqual(d.needYou.map((x) => x.lesson), [held.id]);
  assert.deepEqual(d.waitingAgents.map((x) => x.bundle), ['rv20261029-dddddd']);
  const text = formatLearnDigest(d);
  assert.match(text, new RegExp(`take it out: harness learn review --revert ${a.id}`));
  assert.match(text, /from bundle lj20261029-a1b2c3 item 1, session s-author, review rv20261029-a1b2c3; plan a-20261029-100000-abcd/);
  assert.match(text, new RegExp(`- ${soon.id} \\(skill, review by 2026-11-05, 7 day\\(s\\) left\\): harness learn review --renew ${soon.id}`));
  assert.match(text, /Waiting for you \(1\):\n- l-correction-style-[0-9a-f]{6}: the second-agent review rejected it: vague/);
  assert.match(text, /`harness undo` refuses these agent items \(it would leave them in effect\) and names the learn review command instead/);
  const w = writeLearnDigest(d, { read: false, now: NOW });
  assert.equal(path.basename(w.file), 'digest-2026-10-29.txt');
  const page = fs.readFileSync(w.file, 'utf8');
  assert.ok(!page.includes('ghp_cccc'), 'the page is redacted');
  assert.match(page, /\[REDACTED\]/);
}));

/** Run with no agent-shell variable set (the suite may itself run under an agent), then put them back. */
async function withoutAgentShell(fn: () => Promise<void>): Promise<void> {
  const names = ['CLAUDECODE', 'HARNESS_AGENT', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED'];
  const saved = names.map((n) => [n, process.env[n]] as const);
  for (const n of names) delete process.env[n];
  try {
    await fn();
  } finally {
    for (const [n, v] of saved) if (v === undefined) delete process.env[n];
    else process.env[n] = v;
  }
}

test('readiness: an agent run (with or without a terminal) leaves the clock; only the user\'s --mark-read stops it for a week; something new after the week makes it ready again', withHome(async (h) => {
  assert.equal(digestReady(NOW).ready, false, 'nothing to read');
  saveLesson(reviewed(proseLesson('correction:other', 'instruction', 'Never call the payments sandbox from a unit test; use the fake client instead.')));
  await applyPending({ setting: 'team', agents: ['claude'], workspaceRoot: h.workspace, now: NOW, apply, measure: () => [40] });
  assert.deepEqual(digestReady(NOW), { ready: true, lastReadAt: null, items: 1 });
  // the agent runs it (no terminal): the page is written, the clock stays
  const agent = await capture(() => main(['digest']));
  assert.equal(agent.code, 0, agent.stderr);
  assert.match(agent.stdout, /not marked read/);
  assert.equal(loadDigestState()!.read, false);
  assert.equal(digestReady().ready, true, 'still ready for the user');
  // --mark-read without a terminal is refused
  assert.equal((await capture(() => main(['digest', '--mark-read']))).code, 2);
  assert.equal((await capture(() => main(['digest', '--since', '3x']))).code, 2);
  await withoutAgentShell(async () => {
    // a run with a terminal on both ends but without the flag (an agent's pseudo-terminal, `script -qc ...`) leaves the clock
    await withTty(true, true, async () => {
      const pty = await capture(() => main(['digest', '--json']));
      assert.equal(pty.code, 0);
      assert.equal(JSON.parse(pty.stdout).read, false);
    });
    assert.equal(loadDigestState()!.read, false);
    assert.equal(digestReady().ready, true, 'a terminal alone never marks it read');
    // --mark-read in a terminal whose shell is an agent's is refused
    process.env.CLAUDECODE = '1';
    await withTty(true, true, async () => {
      const r = await capture(() => main(['digest', '--mark-read']));
      assert.equal(r.code, 2);
      assert.match(r.stderr, /CLAUDECODE is set/);
    });
    delete process.env.CLAUDECODE;
    assert.equal(loadDigestState()!.read, false);
    // the user types --mark-read in their terminal
    await withTty(true, true, async () => {
      const user = await capture(() => main(['digest', '--mark-read', '--json']));
      assert.equal(user.code, 0, user.stderr);
      assert.equal(JSON.parse(user.stdout).read, true);
    });
  });
  const st = loadDigestState()!;
  assert.equal(st.read, true);
  const readAt = new Date(st.readAt!);
  assert.equal(digestReady(new Date(readAt.getTime() + 86_400_000)).ready, false, 'read a day ago');
  // eight days later with a new change: ready again
  const later = new Date(readAt.getTime() + 8 * 86_400_000);
  saveLesson(reviewed(proseLesson('correction:scope', 'skill', 'Ask before touching files the ticket does not name; say which and why.')));
  await applyPending({ setting: 'team', agents: ['claude'], workspaceRoot: h.workspace, now: later, apply, measure: () => [40] });
  assert.equal(digestReady(later).ready, true);
}));
