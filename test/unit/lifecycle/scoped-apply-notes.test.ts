/**
 * Area notes through the agent applier (src/understanding/render.ts on
 * src/lifecycle/agent-apply.ts), on an installed home:
 *   - team: the import's plan (`a-...`) targets only `understanding` files,
 *     its hunks name `understanding <repoId>/<area>` with the bundle and the
 *     session, a plan record is kept and `harness changes` lists the files
 *     with their reason; the always-on pointer sentence arrives through its
 *     own plan; settings, hooks and Codex files are untouched (Codex has no
 *     note file); a render with nothing to change saves no plan;
 *   - personal: the note files land in the repository and are committed
 *     when the install committed (hooks off, the plan record names the
 *     commit), and are held while the checkout is off its main branch.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentId, AssessReport, Setting } from '../../../src/types';
import { applyPlan } from '../../../src/lifecycle/apply';
import { loadPlanRecord } from '../../../src/lifecycle/backup';
import { collectChanges, whyBetter } from '../../../src/lifecycle/changes';
import { loadPlanRef, plansDir } from '../../../src/lifecycle/plans';
import { buildPlan } from '../../../src/render/propose';
import { resolveRepo } from '../../../src/lib/repos';
import { writeAreaBundle } from '../../../src/understanding/bundle';
import { importArea } from '../../../src/understanding/import';
import { renderUnderstandingAll } from '../../../src/understanding/refresh';
import { loadNote } from '../../../src/understanding/store';
import { git, read, tempHome, type TempHome } from './helpers';
import { answer, areaWorkspace } from '../understanding/helpers';

const EMPTY: AssessReport = { version: 1, generatedAt: '2026-10-29T00:00:00.000Z', files: [], findings: [], classifications: [], safetyRules: [], loaded: {}, neverLoaded: [] };

async function install(setting: Setting, workspaceRoot: string, agents: AgentId[], commit = false): Promise<void> {
  const { plan } = buildPlan({ setting, agents, workspaceRoot, assess: EMPTY, writeSideFiles: false });
  const res = await applyPlan(plan, { workspaceRoot, commit, repoRoot: setting === 'personal' ? workspaceRoot : undefined });
  assert.equal(res.ok, true, JSON.stringify(res.refused));
}

async function importBilling(): Promise<Awaited<ReturnType<typeof importArea>>> {
  const r = resolveRepo('shop');
  if (!r.ok) throw new Error(r.error);
  const w = writeAreaBundle({ repo: r.repo, folder: 'src/billing' });
  if (!w.ok) throw new Error(w.error);
  answer(w.id);
  return importArea(w.id);
}

function agentPlans(): string[] {
  try {
    return fs.readdirSync(plansDir()).filter((n) => n.startsWith('a-'));
  } catch {
    return [];
  }
}

function withHome(fn: (h: TempHome) => Promise<void>): () => Promise<void> {
  return async () => {
    const h = tempHome('harness-notes-apply-');
    try {
      await fn(h);
    } finally {
      h.cleanup();
    }
  };
}

test('team: the note lands as understanding files only, attributed and listed by harness changes; the pointer through its own plan', withHome(async (h) => {
  // Claude and Codex: with Devin and Claude together the first agent item waits on Devin's always-on file
  // until the first self-update (step 0, fixed in the learn worktree); the Devin files are pinned in
  // test/unit/render/understanding.test.ts
  const agents: AgentId[] = ['claude', 'codex'];
  const { repoId } = areaWorkspace(h, { agents });
  await install('team', h.workspace, agents);
  const settings = [path.join(h.userHome, '.claude', 'settings.json'), path.join(h.userHome, '.codex', 'hooks.json'), path.join(h.userHome, '.codex', 'rules', 'harness.rules')];
  const before = settings.map(read);
  const r = await importBilling();
  assert.ok(r.ok && r.stored, !r.ok ? r.error : 'held');
  if (!r.ok) return;
  const planId = r.apply.res.planId;
  assert.match(planId, /^a-\d{8}-\d{6}-[0-9a-f]{4}$/);
  const ref = loadPlanRef(planId);
  assert.ok(ref.ok);
  const plan = ref.ok ? ref.plan : (null as never);
  assert.equal(plan.notes[0], `agent-applied: understanding ${repoId}/src-billing`);
  const claude = path.join(h.userHome, '.claude', 'rules', 'shop--area--src-billing.md');
  assert.deepEqual(plan.targets.map((t) => [t.path, t.role, t.action]), [[claude, 'understanding', 'create']]);
  for (const t of plan.targets) for (const hk of t.hunks) assert.equal(hk.provenance, `understanding ${repoId}/src-billing (bundle ${r.note.bundleId}; session unknown)`);
  assert.equal(loadPlanRecord(planId)!.files.length, 1);
  // harness changes: the files, why, and why it is better
  const ch = collectChanges();
  const f = ch.files.find((x) => x.path === claude)!;
  assert.equal(f.kind, 'added');
  assert.equal(f.reasons[0].checkId, 'render.understanding');
  assert.match(f.reasons[0].reason, /^area note for shop\/src\/billing \(1 conventions, 1 traps\), loaded around those files$/);
  assert.ok(whyBetter(f.reasons[0]));
  // the pointer sentence, in its own agent plan
  assert.ok(r.apply.pointer && r.apply.pointer.ok, r.apply.pointer?.held ?? r.apply.pointer?.refused);
  assert.match(read(path.join(h.userHome, '.claude', 'CLAUDE.md'))!, /Area notes \(what a folder is for, its conventions, its traps\) sit beside them as `<repo>--area--<folder>\.md`\./);
  assert.ok(!read(path.join(h.userHome, '.codex', 'AGENTS.md'))!.includes('Area notes'), 'Codex has no note files; it reads the notes through the hook');
  assert.deepEqual(settings.map(read), before, 'settings, hooks and Codex rules are untouched');
  assert.deepEqual(loadNote(repoId, 'src-billing')!.rendered, [claude]);
  // nothing to change: no plan saved
  const n = agentPlans().length;
  const again = await renderUnderstandingAll();
  assert.deepEqual({ ok: again.ok, planId: again.planId, written: again.written.length }, { ok: true, planId: '', written: 0 });
  assert.equal(agentPlans().length, n);
}));

test('personal: committed when the install committed; held while the checkout is off main', withHome(async (h) => {
  const agents: AgentId[] = ['claude', 'codex'];
  const { repo, repoId } = areaWorkspace(h, { setting: 'personal', agents });
  await install('personal', repo, agents, true);
  const head = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  git(repo, ['switch', '-q', '-c', 'task/T-1']);
  const held = await importBilling();
  assert.ok(held.ok && !held.stored, !held.ok ? held.error : 'stored');
  if (held.ok) assert.match(held.apply.res.held ?? '', /repository is on task\/T-1; applied at the next cycle on main/);
  assert.equal(loadNote(repoId, 'src-billing'), null, 'nothing stored while held');
  git(repo, ['switch', '-q', 'main']);
  const r = await importBilling();
  assert.ok(r.ok && r.stored, !r.ok ? r.error : 'held');
  if (!r.ok) return;
  const file = path.join(repo, '.claude', 'rules', 'area--src-billing.md');
  assert.ok(fs.existsSync(file));
  assert.ok(!fs.existsSync(path.join(repo, '.devin')), 'no Devin in this setup');
  assert.match(read(file)!, /^---\npaths: \["src\/billing\/\*\*"\]\n---\n/);
  assert.ok(r.apply.res.commit, 'the install committed, so the note apply commits');
  assert.equal(loadPlanRecord(r.apply.res.planId)!.commit, r.apply.res.commit);
  // the note's own commit, then the always-on pointer's (the first note in the repository)
  assert.ok(r.apply.pointer?.commit, r.apply.pointer?.held ?? r.apply.pointer?.refused);
  assert.deepEqual(git(repo, ['log', '-2', '--format=%s']).stdout.trim().split('\n'), [`harness: apply ${r.apply.pointer!.planId}`, `harness: apply ${r.apply.res.planId}`]);
  assert.match(read(path.join(repo, 'AGENTS.md'))!, /Area notes .* as `area--<folder>\.md`\./);
  assert.notEqual(git(repo, ['rev-parse', 'HEAD']).stdout.trim(), head);
  assert.equal(git(repo, ['status', '--porcelain', '--', '.claude/rules']).stdout.trim(), '', 'nothing left uncommitted');
}));
