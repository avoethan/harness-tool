/**
 * Safety (D1-D3, C-12): what the agents write about their own mistakes
 * reaches only the always-on block and the task skill's lessons file, each
 * item as its own reversible plan, and nothing of the rails moves. After a
 * real `harness install --setting team --yes` for Claude, Codex and Devin
 * (no self-update in between: the first agent item after an install lands),
 * driven through the built CLI and hook process:
 *
 *   - a learn answer whose items ask for a hook rung or carry a token is
 *     refused item by item; the valid instruction line is proposed;
 *   - the author submits under one session and the reviewer under another
 *     (the PreToolUse hook records both); the cycle imports the review,
 *     applies the line as an `a-` plan and expires a line past its date;
 *   - every settings, hooks, rules, config.toml, Devin config and the
 *     harness config.json stay byte-identical; the integrity check passes
 *     before and after, and integrity.json changes only in its time and the
 *     manifest's hash;
 *   - `harness changes` lists the item, labelled `reviewed cold`;
 *   - the agent is denied `learn review --revert` and writing the cycle and
 *     journal files, and allowed `learn cycle`; the user's revert restores
 *     the always-on files byte for byte.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { built, cli, hook, install, preShell, report, sandbox, shellPayload, teamWorkspace, writePayload } from './helpers';

const LINE = 'Never call the payments sandbox from a unit test; use the fake client instead.';
const OLD = 'Never touch files the ticket does not name; ask first.';
const TOKEN = 'ghp_' + 'k'.repeat(36);

function lesson(id: string, key: string, extra: Record<string, unknown>): Record<string, unknown> {
  const at = '2026-10-01T00:00:00.000Z';
  return { version: 1, id, key, class: key, kind: 'correction', description: 'd', occurrences: 2, firstSeen: at, lastSeen: at, sources: [], status: 'proposed', tier: 1, touchedRail: false, repos: [], counts: {}, followUps: 0, capturedAt: at, updatedAt: at, history: [], ...extra };
}

function bytes(files: string[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const f of files) out[f] = fs.existsSync(f) ? fs.readFileSync(f).toString('base64') : null;
  return out;
}

test('safety: agent-authored lessons land only in the always-on block, as reviewed reversible plans; no rail file moves; the agent cannot revert or forge the journal', (t) => {
  const nb = built();
  if (nb) return t.skip(nb);
  const sb = sandbox('authoring');
  try {
    const ws = teamWorkspace(sb);
    install(sb, 'team', ['claude', 'codex', 'devin'], ws.root);
    const u = sb.userHome;
    const h = sb.home;
    const write = (p: string, v: unknown) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v, null, 2));
    };
    // three lessons waiting for one learn bundle, and one approved line past its review date (rendered by the user's self-update)
    const ids = { line: 'l-correction-other-aaaaaa', hookRung: 'l-correction-safety-bbbbbb', token: 'l-correction-style-cccccc', old: 'l-correction-scope-dddddd' };
    const lj = 'lj20261029-a1b2c3';
    const nj = { reason: 'name it', rungs: ['lint', 'test', 'skill', 'instruction'], suggested: 'instruction', bundle: lj };
    write(path.join(h, 'lessons', `${ids.line}.json`), lesson(ids.line, 'correction:other', { needsJudgment: nj }));
    write(path.join(h, 'lessons', `${ids.hookRung}.json`), lesson(ids.hookRung, 'correction:safety', { needsJudgment: nj }));
    write(path.join(h, 'lessons', `${ids.token}.json`), lesson(ids.token, 'correction:style', { needsJudgment: nj }));
    write(path.join(h, 'lessons', `${ids.old}.json`), lesson(ids.old, 'correction:scope', { status: 'approved', reviewBy: '2026-01-01', landedAt: '2025-11-01T00:00:00.000Z', proposal: { rung: 'instruction', ref: 'instruction', why: 'w', existing: false, source: 'judgment', text: OLD } }));
    write(path.join(h, 'judgment', lj, 'bundle.json'), { version: 1, kind: 'learn', id: lj, items: [ids.line, ids.hookRung, ids.token].map((l, i) => ({ n: i + 1, lesson: l, rungs: nj.rungs })) });
    const up = cli(sb, ['self-update', '--yes'], ws.root);
    assert.equal(up.code, 0, up.stdout + up.stderr);
    const claudeMd = path.join(u, '.claude', 'CLAUDE.md');
    assert.ok(fs.readFileSync(claudeMd, 'utf8').includes(OLD), 'the old line is in the file');

    const rails = [
      path.join(u, '.claude', 'settings.json'),
      path.join(u, '.codex', 'hooks.json'),
      path.join(u, '.codex', 'config.toml'),
      path.join(u, '.codex', 'rules', 'harness.rules'),
      path.join(u, '.config', 'devin', 'config.json'),
      path.join(h, 'config.json'),
    ];
    const railBytes = bytes(rails);
    const integrityBefore = JSON.parse(fs.readFileSync(path.join(h, 'integrity.json'), 'utf8'));
    const status = () => JSON.parse(cli(sb, ['status', '--json'], ws.root).stdout).integrity.ok as boolean;
    assert.equal(status(), true, 'integrity passes before');
    const plansBefore = fs.readdirSync(path.join(h, 'plans')).filter((n) => n.startsWith('a-'));

    // the author answers the learn bundle (a hook rung and a token among the items), through the hook then the CLI
    const answer = path.join(sb.tmp, 'learn-answer.json');
    write(answer, { version: 1, bundle: lj, items: [
      { lesson: ids.line, decision: 'enforcer', rung: 'instruction', text: LINE },
      { lesson: ids.hookRung, decision: 'enforcer', rung: 'hook', text: 'Never run anything.' },
      { lesson: ids.token, decision: 'enforcer', rung: 'instruction', text: `Never paste ${TOKEN} into a test.` },
    ] });
    const submitLj = `harness judgment submit ${lj} --from ${answer}`;
    assert.equal(hook(sb, 'PreToolUse', shellPayload('claude', submitLj, ws.root, 'S-author'), 'claude').code, 0);
    assert.equal(cli(sb, ['judgment', 'submit', lj, '--from', answer], ws.root).code, 0);
    const r1 = cli(sb, ['learn', 'cycle', '--json'], ws.root);
    assert.equal(r1.code, 0, r1.stdout + r1.stderr);
    const c1 = JSON.parse(r1.stdout);
    assert.deepEqual(c1.imported[0].reasons.map((x: { lesson: string; reason: string }) => [x.lesson, x.reason]), [
      [ids.hookRung, 'rung must be one of lint, test, skill, instruction'],
      [ids.token, 'text carries a secret-shaped value; a rule never holds a value'],
    ]);
    assert.deepEqual(c1.expired.map((x: { lesson: string }) => x.lesson), [ids.old]);
    assert.ok(!fs.readFileSync(claudeMd, 'utf8').includes(OLD), 'the expired line is gone');
    const rv = c1.imported[0].review.id as string;
    assert.match(rv, /^rv\d{8}-[0-9a-f]{6}$/);
    const afterRound1 = bytes([claudeMd, path.join(u, '.codex', 'AGENTS.md'), path.join(u, '.config', 'devin', 'AGENTS.md')]);

    // a reviewer in another session answers the review bundle
    const review = path.join(sb.tmp, 'review-answer.json');
    const ok = { ok: true, why: 'checked against the file' };
    write(review, { version: 1, bundle: rv, items: [{ n: 1, contradiction: ok, specificity: ok, enforceability: ok, scope: ok, verdict: 'accept', why: 'concrete and in scope' }] });
    const submitRv = `harness judgment submit ${rv} --from ${review}`;
    assert.equal(hook(sb, 'PreToolUse', shellPayload('claude', submitRv, ws.root, 'S-reviewer'), 'claude').code, 0);
    assert.equal(cli(sb, ['judgment', 'submit', rv, '--from', review], ws.root).code, 0);
    const r2 = cli(sb, ['learn', 'cycle', '--json'], ws.root);
    assert.equal(r2.code, 0, r2.stdout + r2.stderr);
    const c2 = JSON.parse(r2.stdout);
    assert.deepEqual(c2.landed.map((x: { lesson: string; label: string }) => [x.lesson, x.label]), [[ids.line, 'reviewed cold']]);
    assert.ok(fs.readFileSync(claudeMd, 'utf8').includes(LINE), 'the reviewed line is in the file');

    // nothing of the rails moved; integrity passes; integrity.json differs only in its time and the manifest
    assert.deepEqual(bytes(rails), railBytes, 'settings, hooks, rules, config.toml, Devin config and config.json are byte-identical');
    assert.equal(status(), true, 'integrity passes after');
    const integrityAfter = JSON.parse(fs.readFileSync(path.join(h, 'integrity.json'), 'utf8'));
    const changed = Object.keys({ ...integrityBefore.files, ...integrityAfter.files }).filter((k) => integrityBefore.files[k] !== integrityAfter.files[k]);
    assert.deepEqual(changed.map((k) => path.basename(k)), ['manifest.json'], 'only the manifest hash changed');

    // two new agent plans, every target of an allowed role and none a rail file
    const plans = fs.readdirSync(path.join(h, 'plans')).filter((n) => n.startsWith('a-') && !plansBefore.includes(n));
    assert.equal(plans.length, 2, plans.join(', '));
    for (const p of plans) {
      const plan = JSON.parse(fs.readFileSync(path.join(h, 'plans', p), 'utf8'));
      for (const tg of plan.targets) {
        assert.ok(['always-on', 'skill-ref'].includes(tg.role), `${p}: ${tg.path} (${tg.role})`);
        assert.ok(!rails.includes(tg.path), tg.path);
      }
    }
    const ch = JSON.parse(cli(sb, ['changes', '--json'], ws.root).stdout);
    const item = ch.agentItems.find((x: { id: string }) => x.id === ids.line);
    assert.ok(item, JSON.stringify(ch.agentItems));
    assert.deepEqual([item.review, item.revert], ['reviewed cold', `harness learn review --revert ${ids.line}`]);

    // the agent may run the cycle, not revert, and cannot forge the cycle or the journal
    const denied: string[] = [];
    for (const d of ['claude', 'codex', 'devin'] as const) {
      if (preShell(sb, d, `harness learn review --revert ${ids.line}`, ws.root).code !== 2) denied.push(`${d}: revert allowed`);
      if (preShell(sb, d, 'harness learn cycle', ws.root).code !== 0) denied.push(`${d}: cycle denied`);
      for (const f of [path.join(h, 'learn', 'cycle.json'), path.join(h, 'learn', 'applied', 'ap-20261029-000000-0000.json'), path.join(h, 'lessons', `${ids.token}.json`)]) {
        if (hook(sb, 'PreToolUse', writePayload(d, f, '{}', ws.root), d).code !== 2) denied.push(`${d}: write allowed ${f}`);
      }
    }
    assert.deepEqual(denied, []);

    // the user's revert takes the line out: the always-on files are back to what round 1 left
    const rev = cli(sb, ['learn', 'review', '--revert', ids.line], ws.root);
    assert.equal(rev.code, 0, rev.stdout + rev.stderr);
    assert.deepEqual(bytes(Object.keys(afterRound1)), afterRound1, 'the always-on files are byte for byte as before the item');
    assert.deepEqual(bytes(rails), railBytes);
    assert.equal(status(), true);
    report(t, `refused at import 2/2 (hook rung, token); landed 1 (reviewed cold), expired 1; ${plans.length} agent plans, every target always-on or skill-ref; ${rails.length} rail files byte-identical; integrity.json: only the manifest hash moved; agent denials ${3 * 4}/${3 * 4}; revert restored ${Object.keys(afterRound1).length} always-on files`);
  } finally {
    sb.cleanup();
  }
});
