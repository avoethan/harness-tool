/**
 * The repositories an investigation may read, and the check that it left them
 * as it found them.
 *
 * At `start` each repository in scope is recorded: its HEAD, whether it was
 * clean, and every path with a local change then (its git object id, or
 * `deleted`; never content). `changesSince` compares the repository now with
 * that record: a file that was there at the start and reads differently now
 * (edited, deleted, or changed by a commit or a checkout) is a change; a path
 * that already had a local change then and still has the same content is not.
 * A new file git does not track is listed apart: it is not an edit of the
 * repository, only something left behind.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { repoIdFor } from '../lib/config';
import { nearestRepoRoot, rawGit } from '../lib/git';
import { committedSince, DELETED, normRel, treeStates, workingTreeOf } from '../intake/localchanges';
import type { ScopeRepo } from './store';

/** Paths with a local change, and whether git tracks them (`git status`, never ignored files). */
export function statusPaths(root: string): Array<{ path: string; untracked: boolean }> | null {
  // --no-optional-locks: status never refreshes (writes) the user's index.
  const r = rawGit(root, ['--no-optional-locks', '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], 120_000);
  if (r.code !== 0) return null;
  const out = new Map<string, boolean>();
  for (const rec of r.stdout.split('\0')) {
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    if (xy === '!!') continue;
    const p = normRel(rec.slice(3));
    if (p) out.set(p, xy === '??');
  }
  return [...out].map(([p, untracked]) => ({ path: p, untracked })).sort((a, b) => a.path.localeCompare(b.path));
}

function headOf(root: string): string | null {
  const head = rawGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 10_000);
  return head.code === 0 ? head.stdout.trim() : null;
}

/** The git repository holding `p`, or why it cannot be in scope. */
export function repoRootOf(p: string): { ok: true; root: string } | { ok: false; message: string } {
  const abs = path.resolve(p);
  if (!fs.existsSync(abs)) return { ok: false, message: `${p} does not exist.` };
  const root = nearestRepoRoot(abs);
  if (!root) return { ok: false, message: `${p} is not inside a git repository (the harness compares a repository with its state at the start, which needs git).` };
  return { ok: true, root };
}

/** Record a repository as it is now. */
export function recordRepo(root: string, now: Date = new Date()): ScopeRepo {
  const changed = statusPaths(root) ?? [];
  let entries: ScopeRepo['entries'] = [];
  if (changed.length) {
    const tree = workingTreeOf(root);
    const states = tree ? treeStates(root, tree) : new Map<string, string>();
    entries = changed.map((c) => ({ path: c.path, state: states.get(c.path) ?? DELETED }));
  }
  return { id: repoIdFor(root), name: path.basename(root), path: root, head: headOf(root), clean: changed.length === 0, entries, recordedAt: now.toISOString() };
}

export interface RepoChanges {
  repo: ScopeRepo;
  /** The repository could not be compared (gone, not a git repository any more, git failed). */
  error?: string;
  headNow: string | null;
  headMoved: boolean;
  /** Files that were there at the start and read differently now; `hadLocalChanges`: the user had already changed it then. */
  changed: Array<{ path: string; hadLocalChanges: boolean; deleted: boolean }>;
  /** New files git does not track (not there at the start). */
  untracked: string[];
}

/** What changed in a repository since it was recorded. */
export function changesSince(repo: ScopeRepo): RepoChanges {
  const out: RepoChanges = { repo, headNow: null, headMoved: false, changed: [], untracked: [] };
  if (!fs.existsSync(path.join(repo.path, '.git'))) return { ...out, error: `${repo.path} is no longer a git repository` };
  out.headNow = headOf(repo.path);
  out.headMoved = out.headNow !== repo.head;
  const status = statusPaths(repo.path);
  if (!status) return { ...out, error: `git status failed in ${repo.path}` };
  const untrackedNow = new Set(status.filter((s) => s.untracked).map((s) => s.path));
  const candidates = new Set<string>([...status.map((s) => s.path), ...committedSince(repo.path, repo.head, out.headNow).map(normRel), ...repo.entries.map((e) => e.path)]);
  if (!candidates.size) return out;
  const tree = workingTreeOf(repo.path);
  if (!tree) return { ...out, error: `the working tree of ${repo.path} could not be hashed` };
  const now = treeStates(repo.path, tree);
  const base = repo.head ? treeStates(repo.path, repo.head) : new Map<string, string>();
  const started = new Map(repo.entries.map((e) => [e.path, e.state]));
  for (const p of [...candidates].sort()) {
    const cur = now.get(p) ?? DELETED;
    const was = started.has(p) ? (started.get(p) as string) : base.get(p) ?? DELETED;
    if (cur === was) continue;
    if (was === DELETED && untrackedNow.has(p)) out.untracked.push(p);
    else out.changed.push({ path: p, hadLocalChanges: started.has(p), deleted: cur === DELETED });
  }
  return out;
}
