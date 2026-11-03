/**
 * The agent applier (D1): the one way an agent-callable verb (the learning
 * cycle, an area-understanding import) changes rendered files. It renders
 * the harness as `propose` does, keeps the files whose role is in an
 * allow-set (always-on blocks, skill references, scoped rules, area notes)
 * and hands the plan to the lifecycle (`applyPlan`: drift check, backups,
 * atomic writes, manifest, plan record, integrity re-signed). A plan that
 * targets a hook, permission or settings file, Codex rules or trust, a git
 * hook, CI, an ignore file or anything under the harness home is refused
 * whole, and so is every plan while the integrity check fails.
 *
 * It lands only the item's own change. It renders twice, with the item (the
 * caller's `lessons` / `understanding`) and without it (what is stored), and
 * holds the item when the render without it already differs from a file on
 * disk: that difference is someone else's change (a new ledger or
 * inventory), which waits for `harness self-update`. It writes a file only
 * as the harness left it (absent, or byte-identical to what a manifest
 * recorded); in the personal setting an edited file holds the item instead,
 * the checkout that holds the targets must be on its main branch with no
 * merge or rebase in progress, and the apply commits only when the install
 * did. Removals are explicit (`removals`) or a pristine generated file of an
 * allowed role that the render no longer produces.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentId, Hunk, ManifestFile, Plan, PlanTarget, RenderRole, Setting, UnderstandingNote } from '../types';
import { ALL_AGENTS } from '../types';
import type { ProseLine } from '../learn/store';
import { readTextOr } from '../lib/fsx';
import { currentBranch, nearestRepoRoot, rawGit } from '../lib/git';
import { sha256 } from '../lib/hash';
import { verifyIntegrity } from '../lib/integrity';
import { instrument } from '../lib/log';
import { harnessHome, subPath, userHome } from '../lib/paths';
import { mainBranchName } from '../land/gitops';
import { renderHarness } from '../render/index';
import { homeRelative, upsertBlock, type RenderContext, type RenderedFile } from '../render/model';
import { hookFilePath } from '../render/hooks';
import { agentDirs } from '../render/permissions';
import { applyMovedState, loadRejections, newPlanId, prepareContext, renderedToTarget, type TargetBuilding } from '../render/propose';
import { currentNotes } from '../understanding/store';
import { applyPlan, type ApplyWritten } from './apply';
import { liveRecords } from './changes';
import { findEntry, loadManifest, manifestPathFor, pathKey, samePath } from './manifest';
import { savePlan } from './plans';

/** Rendered-file roles an agent-callable verb may apply. Never settings, hooks, rules, toml, git-hook, ci, repo-config, tasks, gitignore, prettierignore, claude-pointer or skill. */
export const AGENT_APPLY_ROLES: ReadonlySet<RenderRole> = new Set<RenderRole>(['always-on', 'skill-ref', 'scoped', 'understanding']);

export interface ScopedPlanOptions {
  setting: Setting;
  agents: AgentId[];
  /** Team: the folder holding the repos. Personal: the repository root. */
  workspaceRoot: string;
  /** A subset of AGENT_APPLY_ROLES; anything else throws. */
  roles: RenderRole[];
  /** item: `lesson <id>` | `understanding <repoId>/<area>` | `understanding (all current notes)`. */
  provenance: { item: string; bundle?: string; session?: string };
  /** Absolute paths the caller knows are no longer rendered (notes expired or reverted). */
  removals?: string[];
  /** The lessons with the item applied (default: the approved prose, i.e. no change). */
  lessons?: ProseLine[];
  /** The notes with the item applied (default: the current notes, i.e. no change). */
  understanding?: UnderstandingNote[];
  /**
   * The difference between the files and the current render IS the item (the ledger or inventory an
   * agent-run discovery changed): it is applied instead of holding every item until `harness self-update`.
   * Only for the always-on and scoped roles; the as-left rule and every other check still hold.
   */
  refresh?: boolean;
  planId?: string;
  now?: Date;
}

export interface ScopedPlan {
  plan: Plan;
  /** Target path -> the role of the rendered file it writes. */
  roles: Record<string, RenderRole>;
  /** Files left as they are (`edited since the harness wrote it`, `not a file the harness wrote`). */
  kept: Array<{ path: string; why: string }>;
  /** Set when the item must wait (the plan then has no targets); the caller records it as the item's heldReason. */
  held?: string;
}

export interface ScopedApplyResult {
  ok: boolean;
  /** '' when nothing was applied. */
  planId: string;
  /** The saved plan file. */
  file: string | null;
  written: ApplyWritten[];
  kept: Array<{ path: string; why: string }>;
  /** Why the plan was refused; `rail` when a safety rail refused it (exit 4 in a command). */
  refused?: string;
  rail?: boolean;
  /** Personal setting: the apply commit, when one was made. */
  commit?: string | null;
  /** Why nothing was applied this time; the next cycle retries. */
  held?: string;
  notes: string[];
}

/** A plan id for an agent-applied plan: `a-<YYYYMMDD-HHMMSS>-<4hex>`. */
export function agentPlanId(now: Date): string {
  return newPlanId(now).replace(/^p-/, 'a-');
}

function shown(p: string): string {
  return homeRelative(p, userHome());
}

function textOf(rf: RenderedFile, cur: string | null): string {
  return rf.kind === 'block' ? upsertBlock(cur, rf.content, rf.block?.style ?? 'md', rf.block?.position ?? 'end') : rf.content;
}

function withProvenance(h: Hunk, p: ScopedPlanOptions['provenance']): Hunk {
  let prov = h.provenance;
  if (p.bundle && !prov.includes(`bundle ${p.bundle}`)) prov += `; bundle ${p.bundle}`;
  if (!/\bsession \S/.test(prov)) prov += `; session ${p.session ?? 'unknown'}`;
  return { ...h, provenance: prov };
}

/** The as-left rule: a file is written only when absent or exactly as some manifest recorded it. */
function asLeft(p: string, cur: string | null, manifests: TargetBuilding['manifests']): { ok: true } | { ok: false; recorded: boolean } {
  if (cur === null) return { ok: true };
  const entries = manifests.map((m) => (m ? findEntry(m, p) : undefined)).filter((e): e is ManifestFile => !!e);
  const sha = sha256(cur);
  if (entries.some((e) => e.afterSha === sha)) return { ok: true };
  return { ok: false, recorded: entries.length > 0 };
}

/**
 * Build the plan for one agent-authored item (or for all current notes).
 * Renders with and without the item; see the module comment for the rules.
 */
export function buildScopedPlan(o: ScopedPlanOptions): ScopedPlan {
  const outside = o.roles.filter((r) => !AGENT_APPLY_ROLES.has(r));
  if (!o.roles.length || outside.length) throw new Error(`agent-applied plans may use only the roles ${[...AGENT_APPLY_ROLES].join(', ')} (asked for ${outside.join(', ') || 'none'})`);
  const now = o.now ?? new Date();
  const planId = o.planId ?? agentPlanId(now);
  const prep = prepareContext({ setting: o.setting, agents: o.agents, workspaceRoot: o.workspaceRoot });
  applyMovedState(prep.ctx, prep.harnessHome);
  const stored: RenderContext = { ...prep.ctx, understanding: prep.ctx.understanding ?? currentNotes() };
  const wanted: RenderContext = { ...stored, lessons: o.lessons ?? stored.lessons, understanding: o.understanding ?? stored.understanding };
  const roles = new Set(o.roles);
  const pick = (ctx: RenderContext) => renderHarness(ctx, { safety: [] }).files.filter((f) => roles.has(f.role));
  const want = pick(wanted);
  const base = new Map(pick(stored).map((f) => [pathKey(f.path), f]));
  const wantKeys = new Set(want.map((f) => pathKey(f.path)));
  const own = loadManifest(manifestPathFor(o.setting, prep.repoRoot ?? null));
  // a change the user rejected in `harness propose --reject` is not applied by an agent either
  const tb: TargetBuilding = { manifests: prep.manifests, rejections: loadRejections(prep.harnessHome), suppressed: [], notes: [], display: shown };
  const targets: PlanTarget[] = [];
  const roleOf: Record<string, RenderRole> = {};
  const kept: ScopedPlan['kept'] = [];
  let held: string | undefined;
  /** Record a file left as it is, once (a path can be both no longer rendered and an explicit removal). */
  const keep = (p: string, why: string): void => {
    if (!kept.some((k) => samePath(k.path, p))) kept.push({ path: p, why });
  };

  /** The checks every target passes: as left by the harness (personal: else held), nothing else pending. */
  const admit = (p: string, cur: string | null, pending: boolean): boolean => {
    const left = asLeft(p, cur, prep.manifests);
    if (!left.ok) {
      if (o.setting === 'personal' && left.recorded) {
        held ??= `${shown(p)} was edited since the last apply (by you or an agent); review it with harness changes / harness propose and apply once`;
        return false;
      }
      keep(p, left.recorded ? 'edited since the harness wrote it' : 'not a file the harness wrote');
      return false;
    }
    if (pending && !o.refresh) {
      held ??= `${shown(p)} has other pending changes (ledger or inventory); run harness self-update first`;
      return false;
    }
    return true;
  };

  for (const rf of want) {
    const t = renderedToTarget(tb, rf);
    if (!t) continue;
    const cur = readTextOr(rf.path, null);
    const b = base.get(pathKey(rf.path));
    if (!admit(rf.path, cur, (b ? textOf(b, cur) : null) !== cur)) continue;
    t.hunks = t.hunks.map((h) => withProvenance(h, o.provenance));
    targets.push(t);
    roleOf[t.path] = rf.role;
  }

  // Removals: what the item takes away (the render with it no longer produces a pristine generated file
  // the render without it does), and the paths the caller names. Only files of an allowed role the harness
  // created, as recorded in this setting's manifest.
  const removal = (p: string, entry: ManifestFile, pending: boolean): void => {
    const cur = readTextOr(p, null);
    if (cur === null || targets.some((t) => samePath(t.path, p)) || !admit(p, cur, pending)) return;
    const role = entry.role!;
    const hunk: Hunk = { checkId: role === 'understanding' ? 'render.understanding' : 'LEARN.expire', reason: `${shown(p)} is no longer rendered (${o.provenance.item})`, provenance: o.provenance.item, contentHash: sha256(cur) };
    targets.push({ path: p, owner: 'generated', action: 'delete', beforeSha: sha256(cur), role, hunks: [withProvenance(hunk, o.provenance)] });
    roleOf[p] = role;
  };
  const removable = (e: ManifestFile | undefined): e is ManifestFile => !!e && e.owner === 'generated' && e.afterSha !== '' && !!e.role && roles.has(e.role);
  for (const e of own?.files ?? []) {
    const b = base.get(pathKey(e.path));
    if (!removable(e) || wantKeys.has(pathKey(e.path)) || !b) continue;
    const cur = readTextOr(e.path, null);
    removal(e.path, e, textOf(b, cur) !== cur);
  }
  for (const p of o.removals ?? []) {
    if (!path.isAbsolute(p) || wantKeys.has(pathKey(p))) continue;
    const entry = own ? findEntry(own, p) : undefined;
    if (removable(entry)) removal(p, entry, false);
    else if (fs.existsSync(p)) keep(p, 'not a file the harness wrote in an allowed role; kept');
  }

  const plan: Plan = {
    id: planId,
    createdAt: now.toISOString(),
    setting: o.setting,
    agents: o.agents,
    ...(prep.repoRoot ? { repoRoot: prep.repoRoot } : {}),
    targets: held ? [] : targets,
    notes: [`agent-applied: ${o.provenance.item}`, ...kept.map((k) => `${shown(k.path)}: kept (${k.why})`), ...tb.suppressed.map((x) => `${shown(x.path)}: ${x.checkId} left out (you rejected it before)`), ...(held ? [`held: ${held}`] : [])],
    rejections: [],
  };
  return { plan, roles: held ? {} : roleOf, kept, ...(held ? { held } : {}) };
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

/** The agents' settings, hook and rule files of both settings: never a target, whatever role a plan claims. */
function forbiddenPaths(repoRoot: string | undefined): Set<string> {
  const ctx = { userHome: userHome(), platform: process.platform } as RenderContext;
  const d = agentDirs(ctx);
  const out = new Set<string>();
  const add = (p: string) => out.add(pathKey(p));
  for (const a of ALL_AGENTS) {
    add(hookFilePath(a, 'team', d));
    if (repoRoot) add(hookFilePath(a, 'personal', { ...d, repoRoot }));
  }
  for (const root of [d.claudeHome, ...(repoRoot ? [path.join(repoRoot, '.claude')] : [])]) {
    add(path.join(root, 'settings.json'));
    add(path.join(root, 'settings.local.json'));
  }
  for (const root of [d.codexHome, ...(repoRoot ? [path.join(repoRoot, '.codex')] : [])]) {
    add(path.join(root, 'config.toml'));
    add(path.join(root, 'hooks.json'));
    add(path.join(root, 'rules', 'harness.rules'));
  }
  add(path.join(userHome(), '.claude.json'));
  return out;
}

/** Paths that are configuration by their shape, wherever they are. */
function forbiddenShape(p: string, repoRoot: string | undefined): boolean {
  const parts = path.resolve(p).split(path.sep);
  const base = parts[parts.length - 1] ?? '';
  const parent = parts[parts.length - 2] ?? '';
  if (parts.includes('.git')) return true; // git internals, the repository's git hooks among them
  if (parts.join('/').includes('/.github/workflows/')) return true;
  if (base === '.gitignore' || base === '.prettierignore') return true;
  if (parent === '.claude' && /^settings(\.local)?\.json$/.test(base)) return true;
  if (parent === '.codex' && (base === 'hooks.json' || base === 'config.toml')) return true;
  if (base.endsWith('.rules')) return true;
  if ((parent === '.devin' || parent === 'devin') && base === 'config.json') return true;
  return !!repoRoot && subPath(path.join(repoRoot, '.harness'), p);
}

/** The first target no agent-authored plan may have, or null. */
function refusedTarget(sp: ScopedPlan, repoRoot: string | undefined): { path: string; role: string } | null {
  const forbidden = forbiddenPaths(repoRoot);
  for (const t of sp.plan.targets) {
    const role = t.role;
    const claimed = sp.roles[t.path];
    const bad =
      !role ||
      !AGENT_APPLY_ROLES.has(role) ||
      (claimed !== undefined && claimed !== role) ||
      t.action === 'merge-json' ||
      !path.isAbsolute(t.path) ||
      subPath(harnessHome(), t.path) ||
      forbidden.has(pathKey(t.path)) ||
      forbiddenShape(t.path, repoRoot);
    if (bad) return { path: t.path, role: role ?? 'none' };
  }
  return null;
}

/** Personal setting: why the checkout that holds the targets cannot take an apply now, or null. */
/**
 * Bring the always-on blocks and scoped rules up to the current ledger and inventory through the agent
 * path (a rediscovery after every ticket changes the ledger; without this, every agent item would wait
 * for `harness self-update`). Writes only files as the harness left them; returns what it wrote.
 */
export async function refreshStandardsFiles(o: { setting: Setting; agents: AgentId[]; workspaceRoot: string; repoRoot?: string; provenance: ScopedPlanOptions['provenance']; now?: Date }): Promise<{ written: string[]; held?: string; planId?: string }> {
  const sp = buildScopedPlan({ setting: o.setting, agents: o.agents, workspaceRoot: o.workspaceRoot, roles: ['always-on', 'scoped'], provenance: o.provenance, refresh: true, now: o.now });
  if (sp.held) return { written: [], held: sp.held };
  if (!sp.plan.targets.length) return { written: [] };
  const res = await applyScopedPlan(sp, { setting: o.setting, workspaceRoot: o.workspaceRoot, ...(o.repoRoot ? { repoRoot: o.repoRoot } : {}), now: o.now });
  return { written: res.written.map((w) => w.path), ...(res.held ? { held: res.held } : {}), planId: res.planId };
}

export function branchHold(repoRoot: string): string | null {
  const main = mainBranchName(repoRoot);
  for (const marker of ['MERGE_HEAD', 'rebase-merge', 'rebase-apply']) {
    const r = rawGit(repoRoot, ['rev-parse', '--git-path', marker], 5000);
    if (r.code === 0 && fs.existsSync(path.resolve(repoRoot, r.stdout.trim()))) return `repository has a merge or rebase in progress; applied at the next cycle on ${main}`;
  }
  const branch = currentBranch(repoRoot);
  if (branch !== main) return `repository is on ${!branch || branch === 'HEAD' ? 'a detached HEAD' : branch}; applied at the next cycle on ${main}`;
  return null;
}

/** Personal setting: the user's choice at install or apply (the latest live `p-` plan record of the repository) to commit. */
export function installCommitted(repoRoot: string): boolean {
  const recs = liveRecords().filter((r) => r.setting === 'personal' && !!r.repoRoot && samePath(r.repoRoot, repoRoot) && r.planId.startsWith('p-'));
  return !!recs[recs.length - 1]?.commit;
}

/**
 * Apply a scoped plan: integrity first, then the whole-plan role and path
 * refusal, the hold, the personal branch and commit policy, then `applyPlan`.
 */
export async function applyScopedPlan(sp: ScopedPlan, o: { setting: Setting; workspaceRoot: string; repoRoot?: string; now?: Date }): Promise<ScopedApplyResult> {
  const plan = sp.plan;
  const none: ScopedApplyResult = { ok: false, planId: '', file: null, written: [], kept: sp.kept, notes: [] };
  const integrity = verifyIntegrity();
  if (!integrity.ok) {
    instrument({ event: 'apply.refused', ids: { plan: plan.id, why: 'integrity', by: 'agent' } });
    return { ...none, refused: `integrity check failed (${integrity.reason}); run harness doctor`, rail: true };
  }
  const repoRoot = o.setting === 'personal' ? plan.repoRoot ?? o.repoRoot ?? nearestRepoRoot(o.workspaceRoot) ?? undefined : undefined;
  const bad = plan.setting !== o.setting ? { path: plan.targets[0]?.path ?? '(none)', role: `of a ${plan.setting} plan` } : refusedTarget(sp, repoRoot);
  if (bad) {
    instrument({ event: 'apply.refused', ids: { plan: plan.id, why: 'agent-role', by: 'agent' }, counts: { targets: plan.targets.length } });
    return { ...none, refused: `refused: plan ${plan.id} targets ${bad.path} (role ${bad.role}); agent-authored plans may change only always-on blocks, skill references, scoped rules and understanding notes`, rail: true };
  }
  if (sp.held) {
    instrument({ event: 'apply.held', ids: { plan: plan.id, why: 'pending', by: 'agent' } });
    return { ...none, held: sp.held };
  }
  if (!plan.targets.length) return { ...none, ok: true };
  const notes: string[] = [];
  let commit = false;
  if (o.setting === 'personal') {
    if (!repoRoot) return { ...none, refused: 'personal setting: no repository root for the plan' };
    const hold = branchHold(repoRoot);
    if (hold) {
      instrument({ event: 'apply.held', ids: { plan: plan.id, why: 'branch', by: 'agent' } });
      return { ...none, held: hold };
    }
    commit = installCommitted(repoRoot);
    if (!commit) notes.push('files written, not committed: commit them or run harness install --commit');
  }
  const file = savePlan(plan);
  const res = await applyPlan(plan, { commit, repoRoot, workspaceRoot: o.workspaceRoot, now: o.now, by: 'agent' });
  const out: ScopedApplyResult = { ok: res.ok, planId: plan.id, file, written: res.written, kept: sp.kept, commit: res.commit, notes: [...res.notes, ...notes] };
  if (!res.ok) out.refused = res.notes.find((n) => n.startsWith('plan refused')) ?? res.refused.map((r) => `${shown(r.path)}: ${r.reason}`).join('; ');
  return out;
}
