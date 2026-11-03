/**
 * Which repository a command means (`harness propose --for-team <repo>`,
 * `harness understand area <repo> <folder>`): one resolver for a path, a
 * name or an id. `matchRepos` finds the candidates in a list (the
 * configured repositories, the last discovery's inventory); `resolveRepo`
 * adds the rails a command needs before it reads files for an agent: the
 * repository is a git checkout inside the installed workspace, and never
 * the harness home (a git repository after an install, holding the Jira
 * token), the harness package, the task-worktrees folder on its own, the
 * inbox or an agent configuration folder. A task worktree resolves to its
 * main checkout's identity, so a note made from a worktree is the
 * repository's note, while the files are read from the worktree the agent
 * works in.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HarnessConfig } from '../types';
import { loadConfig, repoIdFor, resolveConfig } from './config';
import { readJsonOr } from './fsx';
import { nearestRepoRoot } from './git';
import { harnessHome, inboxHome, packageRoot, subPath, toPosix, worktreesHome } from './paths';

export interface RepoLike {
  id: string;
  name: string;
  path: string;
}

export interface ResolvedRepo {
  /** The id notes and runs are kept under: the main checkout's. */
  id: string;
  name: string;
  /** The main checkout. */
  path: string;
  /** The tree to read: the main checkout, or a task worktree of it. */
  checkout: string;
  /** The main checkout's path within the workspace, forward slashes ('' when it is the workspace). */
  relPath: string;
}

function real(p: string): string {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

/**
 * The repositories a reference names, by the first rule that matches: the
 * absolute path, the id, the name, the name ignoring case, the id of the
 * path. More than one entry back means the reference is ambiguous.
 */
export function matchRepos<T extends RepoLike>(ref: string, repos: readonly T[], cwd = process.cwd()): T[] {
  const abs = path.resolve(cwd, ref);
  const lower = ref.toLowerCase();
  const rules: Array<(r: T) => boolean> = [(r) => path.resolve(r.path) === abs, (r) => r.id === ref, (r) => r.name === ref, (r) => r.name.toLowerCase() === lower, (r) => r.id === repoIdFor(abs)];
  for (const rule of rules) {
    const hits = repos.filter(rule);
    const byId = new Map(hits.map((r) => [r.id, r]));
    if (byId.size) return [...byId.values()];
  }
  return [];
}

/** The one repository a reference names in a list, or null (none, or more than one). */
export function findRepo<T extends RepoLike>(ref: string, repos: readonly T[], cwd = process.cwd()): T | null {
  const hits = matchRepos(ref, repos, cwd);
  return hits.length === 1 ? hits[0] : null;
}

/** The main working tree of the repository holding `dir` (itself unless `dir` is a linked worktree). */
export function mainCheckoutOf(dir: string): string | null {
  const root = nearestRepoRoot(dir);
  if (!root) return null;
  try {
    if (fs.statSync(path.join(root, '.git')).isDirectory()) return root;
  } catch {
    return null;
  }
  // `.git` is a file: a linked worktree; git knows its main checkout
  const { mainWorktreeRoot } = require('../land/gitops') as typeof import('../land/gitops');
  return mainWorktreeRoot(root);
}

/** The repository id of the main checkout of `root` (its own id unless it is a linked worktree). */
export function mainRepoId(root: string): string {
  const main = mainCheckoutOf(root);
  return repoIdFor(main ?? root);
}

/**
 * Roots nothing read for an agent may lie in (real paths): the harness state,
 * the inbox, the agents' configuration (src/hooks/PreToolUse.ts
 * `protectedRootsFor`), and unless left out the harness package and the
 * task-worktrees folder (a repository may hold the package; a worktree of a
 * workspace repository is read in place).
 */
export function forbiddenRoots(o: { packageRoot?: boolean; worktrees?: boolean } = {}): string[] {
  const { protectedRootsFor } = require('../hooks/PreToolUse') as typeof import('../hooks/PreToolUse');
  const pkg = real(packageRoot());
  const roots = [harnessHome(), inboxHome(), ...protectedRootsFor(null)].map(real).filter((r) => o.packageRoot !== false || r !== pkg);
  if (o.packageRoot !== false) roots.push(pkg);
  if (o.worktrees !== false) roots.push(real(worktreesHome()));
  return [...new Set(roots)];
}

/** The configured repositories and the last discovery's inventory, as candidates for a reference. */
function candidates(cfg: HarnessConfig): RepoLike[] {
  const inv = readJsonOr<{ repos?: RepoLike[] } | null>(path.join(harnessHome(), 'ledger', 'inventory.json'), null);
  const out: RepoLike[] = [...(cfg.repos ?? []), ...(Array.isArray(inv?.repos) ? inv!.repos : [])].filter((r) => r && typeof r.id === 'string' && typeof r.path === 'string' && typeof r.name === 'string');
  if (cfg.setting === 'personal') out.push({ id: repoIdFor(cfg.workspaceRoot), name: path.basename(cfg.workspaceRoot), path: cfg.workspaceRoot });
  return out;
}

function inside(p: string, roots: string[]): string | null {
  return roots.find((r) => subPath(r, p)) ?? null;
}

/**
 * The repository a reference names, checked for reading files for an agent.
 * `ref` is a path, a name or an id; `.` is the repository holding `cwd`.
 */
export function resolveRepo(ref: string, o: { cwd?: string; config?: HarnessConfig | null } = {}): { ok: true; repo: ResolvedRepo } | { ok: false; error: string } {
  const cwd = o.cwd ?? process.cwd();
  const cfg = o.config === undefined ? loadConfig() : o.config;
  if (!cfg?.workspaceRoot) return { ok: false, error: 'no install on this machine: the installed workspace decides which repositories may be read (run harness install first)' };
  const list = candidates(cfg);
  const hits = matchRepos(ref, list, cwd);
  if (hits.length > 1) return { ok: false, error: `"${ref}" names more than one repository: ${hits.map((r) => `${r.name} (${r.id})`).join(', ')}; pass the id or the path` };
  let checkout: string | null = hits[0]?.path ?? null;
  if (!checkout) {
    const abs = path.resolve(cwd, ref);
    if (ref === '.') checkout = nearestRepoRoot(cwd);
    else if (fs.existsSync(abs) && fs.statSync(abs).isDirectory() && nearestRepoRoot(abs) === abs) checkout = abs;
  }
  if (!checkout || !fs.existsSync(checkout)) return { ok: false, error: `no repository "${ref}" (a path, a name or an id from harness config get repos)` };
  const co = real(checkout);
  const mainRaw = mainCheckoutOf(co);
  if (!mainRaw) return { ok: false, error: `${co} is not a git repository` };
  const main = real(mainRaw);
  if (main !== co) {
    const { listWorktrees } = require('../land/gitops') as typeof import('../land/gitops');
    if (!listWorktrees(main).some((w) => real(w.path) === co)) return { ok: false, error: `${co} is not a worktree of ${main}` };
  }
  const ws = real(cfg.workspaceRoot);
  if (!subPath(ws, main)) return { ok: false, error: `${main} is not a repository of this workspace (${ws})` };
  const badMain = inside(main, forbiddenRoots());
  if (badMain) return { ok: false, error: `${main} is not a repository of this workspace (it lies in ${badMain}, which the harness never reads for an agent)` };
  // a linked worktree of a workspace repository may sit in the task-worktrees folder
  const badCheckout = inside(co, forbiddenRoots({ worktrees: co === main }));
  if (badCheckout) return { ok: false, error: `${co} lies in ${badCheckout}, which the harness never reads for an agent` };
  const known = list.find((r) => real(r.path) === main);
  const id = known?.id ?? repoIdFor(main);
  return { ok: true, repo: { id, name: known?.name ?? path.basename(main), path: known ? path.resolve(known.path) : main, checkout: co, relPath: toPosix(path.relative(ws, main)) } };
}

/**
 * The root a ledger was built for when it is not the installed workspace (the
 * gate and the hooks then refuse to use it: a ledger of another folder holds
 * other standards, or none), else null. No install, or a ledger without a
 * root, is never foreign. `personalRepo` names the main checkout of the
 * personal-setting repository being checked, if any: its own ledger is not
 * foreign either (a 0.13 personal install kept the root of a machine config
 * written earlier while it built the ledger for the repository).
 */
export function foreignLedgerRoot(ledgerRoot: unknown, cfg: HarnessConfig | null = loadConfig(), personalRepo?: () => string | null): string | null {
  if (!cfg?.workspaceRoot || typeof ledgerRoot !== 'string' || !ledgerRoot) return null;
  if (real(ledgerRoot) === real(cfg.workspaceRoot)) return null;
  const own = personalRepo?.();
  return own && real(own) === real(ledgerRoot) ? null : ledgerRoot;
}

/** The main checkout of the repository holding `dir` when its `.harness/config.json` says personal, else null. */
export function personalRepoOf(dir: string): string | null {
  const r = resolveConfig(dir);
  if (r.source !== 'repo+machine' || r.config.setting !== 'personal' || !r.repoRoot) return null;
  const main = mainCheckoutOf(r.repoRoot);
  return main ? real(main) : null;
}
