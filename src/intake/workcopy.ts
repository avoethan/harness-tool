/**
 * A task's own working copy of a repository: a git worktree on the task's
 * branch, made by intake when the repository folder is busy, so two agents
 * never work in one folder.
 *
 *   busy        another open task is recorded as working in the folder
 *               (`runs/<repoId>/current-task` and that task's brief), or the
 *               folder has uncommitted changes, or it is on a branch other than
 *               the default one that belongs to another open task. Uncommitted
 *               means tracked files modified or something staged; untracked
 *               files alone do not count
 *   the copy    `git worktree add --no-track -b task/<id> <dir> <default branch>`
 *               at `<worktrees.dir>/<repository>/<task>` (default: the
 *               task-worktrees folder beside the harness home), then the
 *               git-ignored local files the app needs (`worktrees.copyFiles`,
 *               default .env and .env.*) are copied in by the harness, then the
 *               install command (`verify.installCommand`, else the lockfile's)
 *   the record  `workingCopies` on the task's brief; `taskRepoPath` in
 *               ./brief.ts makes the copy the task's repository everywhere
 *   removal     `git worktree remove` (never `--force`) and `git worktree
 *               prune`, only for a copy that is clean, whose branch is pushed
 *               or merged, and which holds no git-ignored file that exists
 *               nowhere else (git deletes ignored files with the copy; files
 *               under dependency and build folders and tool caches do not
 *               count). The cleanup takes only copies of closed tasks. A
 *               task's branch is never deleted (only the empty branch of a
 *               `git worktree add` that failed, by the attempt that made it)
 *
 *   the lock    the busy check and the record that the task works in the
 *               folder happen under one lock file per repository, so two
 *               intakes started together do not both take a free folder
 *
 * What this module cannot do: stop an agent that deletes a copy's folder
 * with a shell command of its own (the guard decides that, src/guard). A
 * copy that is gone is noticed and the task placed again (`withStandingCopies`).
 *
 * Every git call is an argv array through src/lib/exec; every path is built
 * with `path`. Nothing here rewrites history, and no branch with a commit of
 * its own is deleted.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HarnessConfig, WorktreesConfig } from '../types';
import { copyFilesProblem, DEFAULT_COPY_FILES, installArgv, loadConfig, repoIdFor, worktreesDirProblem } from '../lib/config';
import { instrument } from '../lib/log';
import { run, type ExecResult } from '../lib/exec';
import { readJsonOr } from '../lib/fsx';
import { sha256 } from '../lib/hash';
import { isWindows, runsDir, slug, subPath, toPosix, worktreesHome } from '../lib/paths';
import { mainCheckoutOf } from '../lib/repos';
import { branchExists, commitTree, dirtyPaths, git, gitOk, isAncestor, listWorktrees, remoteFor, resolveSha, treeOf } from '../land/gitops';
import { readLanding } from '../land/record';
import { briefPath, getCurrentTask, listBriefs, loadBrief, reassemble, runDir, saveBrief, setCurrentTask, workingCopyFor, type BriefFile, type IntakeContext, type WorkingCopy } from './brief';

export type WorktreeMode = 'auto' | 'always' | 'never';

/** A task that has not touched its run folder for this long no longer holds a clean folder on the default branch. */
export const IDLE_DAYS = 14;

/** The worktree settings: the machine config's alone (the folder named there is one the agents may write in). */
export function worktreeSettings(config: Pick<HarnessConfig, 'worktrees'> & Partial<Pick<HarnessConfig, 'repos' | 'workspaceRoot'>> | null | undefined = loadConfig()): { mode: WorktreeMode; dir: string; copyFiles: string[] } {
  const w: WorktreesConfig = config?.worktrees ?? {};
  const mode: WorktreeMode = w.mode === 'always' || w.mode === 'never' ? w.mode : 'auto';
  // checked again here, not only when it was set: never the home folder, a repository, or a place in the harness home
  const dir = typeof w.dir === 'string' && worktreesDirProblem(w.dir, config) === null ? path.resolve(w.dir) : worktreesHome();
  // a hand-edited list that is not plain file-name patterns is not used: the default applies
  const copyFiles = w.copyFiles !== undefined && copyFilesProblem(w.copyFiles) === null ? [...w.copyFiles] : [...DEFAULT_COPY_FILES];
  return { mode, dir, copyFiles };
}

/** Changes that make a folder busy: tracked files modified or deleted, or anything staged. Untracked files alone (a stray note, an editor folder) do not. */
export function trackedChanges(dir: string): string[] {
  const r = git(dir, ['status', '--porcelain=v1', '--untracked-files=no'], 30_000);
  return r.code === 0 ? r.stdout.split(/\r?\n/).filter((l) => l.length > 3).map((l) => l.slice(3)) : [];
}

const MAX_LOCAL_FILES = 50;
const MAX_LOCAL_BYTES = 1024 * 1024;
/** Folders of dependencies and build output: nothing under them is a local file the app's setup needs. */
const NOT_LOCAL_DIRS = new Set(['node_modules', 'bower_components', 'vendor', '.git', 'dist', 'build', 'out', 'target', 'bin', 'obj', 'coverage', '.next', '.nuxt', '.turbo', '.cache', '.venv', 'venv', '__pycache__', '.gradle', '.tox', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.parcel-cache', '.angular', '.vite', '.nyc_output', '.yarn', '.pnpm-store']);
/** Tool caches git ignores that hold nobody's work. */
const CACHE_FILES = ['.eslintcache', '.stylelintcache', '*.tsbuildinfo', '.DS_Store', 'Thumbs.db', '*.pyc'];

function nameMatcher(patterns: readonly string[]): (name: string) => boolean {
  const res = patterns.map((p) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\-]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, isWindows ? 'i' : ''));
  return (name) => res.some((re) => re.test(name));
}

/**
 * Copy the local files an app needs from the repository folder into a new working copy: files git ignores
 * there (untracked and ignored, by git's own listing) whose base name matches a pattern. Regular files only
 * (never a symbolic link), at most 1 MB each and 50 in all, to the same relative path, never over a file the
 * copy already has, with the file's mode kept. The harness copies bytes and returns names: nothing is read
 * into a brief, a log or an agent's view, and the secrets rail covers the copies as it covers the originals.
 */
export function copyLocalFiles(folder: string, wt: string, patterns: readonly string[]): string[] {
  if (!patterns.length) return [];
  // `--directory`: a folder that is ignored as a whole (node_modules, a build folder) is one entry, never walked
  const r = git(folder, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], 60_000);
  if (r.code !== 0) return [];
  const matches = nameMatcher(patterns);
  const copied: string[] = [];
  for (const rel of r.stdout.split('\0')) {
    if (copied.length >= MAX_LOCAL_FILES) break;
    if (!rel || rel.endsWith('/')) continue;
    const parts = rel.split('/');
    if (parts.some((p) => p === '..') || parts.slice(0, -1).some((p) => NOT_LOCAL_DIRS.has(p)) || !matches(parts[parts.length - 1])) continue;
    const src = path.join(folder, ...parts);
    const dest = path.join(wt, ...parts);
    try {
      const st = fs.lstatSync(src);
      if (!st.isFile() || st.size > MAX_LOCAL_BYTES) continue;
      if (!subPath(real(folder), real(path.dirname(src))) || !subPath(wt, dest)) continue; // a folder on the way is a link out of the repository
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL); // never over a file that is already there
      fs.chmodSync(dest, st.mode & 0o777);
      // the copy's branch may not ignore the name (its .gitignore can differ): the file can never be committed from the copy
      (require('../lifecycle/apply') as typeof import('../lifecycle/apply')).addToInfoExclude(wt, dest);
      copied.push(rel);
    } catch {
      /* already there, or unreadable: left out */
    }
  }
  return copied;
}

/** The brief's line for the local files of a copy: how many, and their names; null when none were copied. */
export function localFilesLine(c: WorkingCopy): string | null {
  const n = c.localFiles?.length ?? 0;
  if (!n) return null;
  const shown = c.localFiles!.slice(0, 8).join(', ');
  return `${c.name}: ${n} local file${n === 1 ? '' : 's'} (git-ignored) copied into the working copy from the repository folder: ${shown}${n > 8 ? `, and ${n - 8} more` : ''}. The harness copied ${n === 1 ? 'it' : 'them'} so the app and the tests run there; do not read, print or commit ${n === 1 ? 'it' : 'them'}.`;
}

function real(p: string): string {
  try {
    return fs.realpathSync.native(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

function same(a: string, b: string): boolean {
  const x = real(a);
  const y = real(b);
  return isWindows ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** The task's short name for folders and messages: the ticket key when the brief has one, else the brief id. */
export function taskKey(b: Pick<BriefFile, 'id' | 'jiraKey'>): string {
  return b.jiraKey && /^[A-Za-z][A-Za-z0-9]{0,15}-\d{1,8}$/.test(b.jiraKey) ? b.jiraKey : b.id;
}

/** The branch a task's work goes on (the name the runner, `harness land` and `harness pr open` use). */
export function taskBranch(taskId: string): string {
  return `task/${taskId}`;
}

/**
 * Where a task's working copy of a repository goes: `<dir>/<repository>/<task>`. Both names are kept short
 * (Windows refuses long paths): at most 24 characters of the repository's name plus six of a hash of its path.
 */
export function workingCopyPath(dir: string, repoPath: string, key: string): string {
  const abs = path.resolve(repoPath);
  const repo = `${slug(path.basename(abs)).slice(0, 24).replace(/-+$/, '') || 'repo'}-${sha256(abs.replace(/\\/g, '/').toLowerCase()).slice(0, 6)}`;
  return path.join(dir, repo, key.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40));
}

/** The repository's default branch: what the remote calls its head, else `main` or `master`, else the branch checked out. */
export function defaultBranch(repo: string): string {
  const remote = remoteFor(repo, '');
  const head = remote ? gitOk(repo, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`], 5000) : null;
  if (head && head.startsWith(`${remote}/`)) return head.slice(remote!.length + 1);
  for (const b of ['main', 'master', 'develop', 'trunk']) if (branchExists(repo, b)) return b;
  return gitOk(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], 5000) ?? 'main';
}

function currentBranch(dir: string): string | null {
  const b = gitOk(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], 5000);
  return b && b !== 'HEAD' ? b : null;
}

/** The refs a finished branch ends up in: the local default branch and every remote's copy of it. */
function defaultRefs(repo: string, def: string): string[] {
  const out: string[] = [];
  if (branchExists(repo, def)) out.push(`refs/heads/${def}`);
  for (const r of (gitOk(repo, ['remote'], 5000) ?? '').split(/\r?\n/).filter(Boolean)) if (resolveSha(repo, `refs/remotes/${r}/${def}`)) out.push(`refs/remotes/${r}/${def}`);
  return out;
}

/**
 * Whether a branch's work is in the default branch: its tip is an ancestor of it (a merge or a fast-forward),
 * or the whole change of the branch is there as one commit (a squash merge: the same patch, found by `git cherry`).
 */
function mergedIntoDefault(repo: string, tip: string, def: string): boolean {
  for (const ref of defaultRefs(repo, def)) {
    if (isAncestor(repo, tip, ref)) return true;
    const mb = gitOk(repo, ['merge-base', tip, ref], 15_000);
    const tree = treeOf(repo, tip);
    if (!mb || !tree || mb === tip) continue;
    const squashed = commitTree(repo, tree, [mb], 'the branch as one commit (compared with the default branch, never referenced)');
    if (squashed && (gitOk(repo, ['cherry', ref, squashed], 30_000) ?? '+').startsWith('-')) return true;
  }
  return false;
}

/** Whether a commit is on a remote as far as this clone knows (a remote-tracking ref holds it), or in the local default branch. */
function isPushed(repo: string, tip: string, def: string): boolean {
  if ((gitOk(repo, ['for-each-ref', '--contains', tip, '--count=1', '--format=%(refname)', 'refs/remotes'], 30_000) ?? '') !== '') return true;
  return branchExists(repo, def) && isAncestor(repo, tip, `refs/heads/${def}`);
}

// ---------------------------------------------------------------------------
// Busy detection
// ---------------------------------------------------------------------------

function newestActivity(repoId: string, taskId: string): number {
  let newest = 0;
  const look = (p: string) => {
    try {
      newest = Math.max(newest, fs.statSync(p).mtimeMs);
    } catch {
      /* absent */
    }
  };
  look(briefPath(taskId));
  try {
    const dir = runDir(repoId, taskId);
    for (const n of fs.readdirSync(dir)) look(path.join(dir, n));
  } catch {
    /* no run folder yet */
  }
  return newest;
}

const LANDED = new Set(['landed', 'deflaked', 'auto_fixed']);

/**
 * Whether another task still holds a repository folder that is clean: it is the folder's recorded current
 * task, its brief names the folder itself (not a working copy of it), and it is not finished. Finished means:
 * landed; or, with the folder back on the default branch, the gate passed and the write-up exists (the work
 * was handed over) or nothing of the task moved for IDLE_DAYS; or, with the folder on another branch, that
 * branch is already in the default branch.
 */
function otherOpenTask(folder: string, taskId: string, def: string, branch: string | null, now: Date): string | null {
  const repoId = repoIdFor(folder);
  const cur = getCurrentTask(repoId);
  if (!cur || cur === taskId) return null;
  const b = loadBrief(cur);
  if (!b || !b.repos.some((r) => b.repoMap.repos[r] && same(b.repoMap.repos[r].path, folder))) return null;
  const landing = readLanding(repoId, cur);
  if (landing?.outcome && LANDED.has(landing.outcome)) return null;
  if (branch && branch !== def) {
    const tip = resolveSha(folder, 'HEAD');
    return tip && mergedIntoDefault(folder, tip, def) ? null : cur;
  }
  let handedOver = false;
  try {
    const dir = runDir(repoId, cur);
    handedOver = readJsonOr<{ verdict?: string } | null>(path.join(dir, 'evidence.json'), null)?.verdict === 'PASS' && fs.existsSync(path.join(dir, 'writeup.md'));
  } catch {
    /* no run folder */
  }
  if (handedOver) return null;
  const last = newestActivity(repoId, cur);
  if (last && now.getTime() - last > IDLE_DAYS * 86_400_000) return null;
  return cur;
}

/**
 * Why a repository folder is busy for a task, completing "because ...", or null when the task can work there.
 * A folder this task already works in (its recorded current task) is never busy for it.
 */
export function folderBusy(folder: string, taskId: string, now: Date = new Date()): string | null {
  if (getCurrentTask(repoIdFor(folder)) === taskId) return null;
  // tracked files changed, or something staged; files git does not track do not make a folder busy
  const dirty = trackedChanges(folder);
  if (dirty.length) return `${path.basename(folder)} has uncommitted changes to tracked files (${dirty.length} file${dirty.length === 1 ? '' : 's'})`;
  const def = defaultBranch(folder);
  const branch = currentBranch(folder);
  const other = otherOpenTask(folder, taskId, def, branch, now);
  if (!other) return null;
  if (branch && branch !== def) return `${path.basename(folder)} is on the branch ${branch} of task ${other}, which is still open`;
  return `task ${other} is still open in ${path.basename(folder)}`;
}

// ---------------------------------------------------------------------------
// Making a copy
// ---------------------------------------------------------------------------

export type InstallRunner = (argv: string[], cwd: string) => Pick<ExecResult, 'code' | 'stdout' | 'stderr' | 'timedOut'>;

/** The install command for a folder: the machine's (`verify.installCommand`), else the one its lockfile belongs to; null when there is nothing to install. */
export function installCommandFor(dir: string, config: Pick<HarnessConfig, 'verify'> | null | undefined): string[] | null {
  const set = installArgv(config);
  if (set) return set;
  if (fs.existsSync(path.join(dir, 'package-lock.json')) || fs.existsSync(path.join(dir, 'npm-shrinkwrap.json'))) return ['npm', 'ci'];
  if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) return ['pnpm', 'install', '--frozen-lockfile'];
  if (fs.existsSync(path.join(dir, 'yarn.lock'))) return ['yarn', 'install', '--frozen-lockfile'];
  return null;
}

/**
 * Run an install command in a folder without a shell where that is possible: npm through its own script
 * beside the running Node. On Windows the other package managers are `.cmd` files, which only start through
 * the shell; their words are plain (checked by `installArgv`, or fixed above), so nothing is interpreted.
 */
const runInstall: InstallRunner = (argv, cwd) => {
  const opts = { cwd, timeoutMs: 20 * 60_000, env: { ...process.env, CI: process.env.CI ?? 'true' } };
  const prog = argv[0].toLowerCase().replace(/\.(?:cmd|exe|bat)$/, '');
  if (prog === 'npm') {
    const { npmCli } = require('../gate/scripts') as typeof import('../gate/scripts');
    const cli = npmCli();
    if (cli) return run(process.execPath, [cli, ...argv.slice(1)], opts);
  }
  return run(argv[0], argv.slice(1), { ...opts, shell: isWindows });
};

function lastLine(s: string): string {
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? '').slice(0, 200);
}

export interface PlaceOptions {
  /** The machine config (default: read it). */
  config?: HarnessConfig | null;
  /** Runs the install command (tests pass their own). */
  install?: InstallRunner;
  /** False skips the fetch of the default branch (tests without a remote need none). */
  fetch?: boolean;
  /** How long `git worktree add` may take (default five minutes). */
  addTimeoutMs?: number;
  /** How long to wait for another intake that is placing a task in the same folder (default eight seconds). */
  lockWaitMs?: number;
  now?: Date;
}

export interface Placement {
  brief: BriefFile;
  /** One line per repository that has something to say: the copy made, the warning of `never`, a copy that could not be made. */
  notes: string[];
  made: WorkingCopy[];
}

/** The line the brief prints for a working copy. */
export function workingCopyLine(c: WorkingCopy): string {
  return `${c.name}: working in ${c.path} (a separate working copy, because ${c.reason})`;
}

/** What to tell the agent about the dependencies of a copy, or null when they are in place (or there are none). */
export function installLine(c: WorkingCopy): string | null {
  if (!c.install || c.install.ok) return null;
  return `${c.name}: the dependencies are NOT installed in the working copy (\`${c.install.command}\` failed${c.install.detail ? `: ${c.install.detail}` : ''}). Run it there before anything else: cd "${c.path}", then ${c.install.command}`;
}

/** The commit a branch left the default branch at (against the remote's copy of it, else the local one); null when they share none. */
function forkPoint(folder: string, branch: string, def: string): string | null {
  for (const ref of [...defaultRefs(folder, def)].reverse()) {
    const mb = gitOk(folder, ['merge-base', branch, ref], 15_000);
    if (mb) return mb;
  }
  return null;
}

/**
 * After a `git worktree add` that failed or ran out of time: leave nothing that makes the next attempt fail.
 * The registration of a folder that is not there is pruned; the half-made folder goes when this attempt made
 * it (it was absent or empty before, so it holds only what git checked out); the branch goes only when this
 * attempt created it and it still points at the commit it was started from (`update-ref -d` with that value:
 * a branch that moved is never touched).
 */
function undoFailedAdd(folder: string, wt: string, branch: string, created: { folder: boolean; branchAt: string | null }): void {
  try {
    if (created.folder && fs.existsSync(wt)) fs.rmSync(wt, { recursive: true, force: true });
  } catch {
    /* in use: the next attempt says so */
  }
  // a `git worktree add` that was stopped half way leaves its registration locked ("initializing"): prune skips those
  git(folder, ['worktree', 'unlock', wt], 15_000);
  git(folder, ['worktree', 'prune'], 30_000);
  if (created.branchAt && !listWorktrees(folder).some((w) => w.branch === branch) && resolveSha(folder, `refs/heads/${branch}`) === created.branchAt) {
    git(folder, ['update-ref', '-d', `refs/heads/${branch}`, created.branchAt], 15_000);
  }
}

/** Create the worktree for a task on its branch, from the default branch as the remote has it now when there is a remote. */
function addWorktree(folder: string, wt: string, branch: string, opts: PlaceOptions): { ok: true; base: string } | { ok: false; detail: string } {
  git(folder, ['worktree', 'prune'], 30_000);
  const holder = listWorktrees(folder).find((w) => w.branch === branch);
  if (holder) return { ok: false, detail: `the branch ${branch} is already checked out in ${holder.path}` };
  if (fs.existsSync(wt) && fs.readdirSync(wt).length) return { ok: false, detail: `${wt} exists and is not empty; move it away` };
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  const timeout = opts.addTimeoutMs ?? 300_000;
  const failed = (r: { stderr: string; stdout: string; timedOut?: boolean }) => (r.timedOut ? 'git did not finish in time' : lastLine(r.stderr || r.stdout) || 'git failed');
  const def = defaultBranch(folder);
  if (branchExists(folder, branch)) {
    // the task's branch from an earlier copy: its work continues there
    const r = git(folder, ['worktree', 'add', '-q', wt, branch], timeout);
    if (r.code !== 0) {
      undoFailedAdd(folder, wt, branch, { folder: true, branchAt: null });
      return { ok: false, detail: failed(r) };
    }
    // the base is where the branch left the default branch, not its tip: the commits on it are the task's change
    return { ok: true, base: forkPoint(folder, branch, def) ?? resolveSha(folder, branch) ?? '' };
  }
  const remote = remoteFor(folder, def);
  // the default branch as it is on the remote now; without a remote, or when it cannot be reached, as it is here
  if (remote && opts.fetch !== false) git(folder, ['fetch', '--quiet', '--no-tags', remote, def], 60_000);
  const remoteRef = remote ? `refs/remotes/${remote}/${def}` : null;
  const localSha = resolveSha(folder, `refs/heads/${def}`);
  const remoteSha = remoteRef ? resolveSha(folder, remoteRef) : null;
  // the newer of the two: a local default branch that is ahead of the remote's (commits not pushed yet) stays the start
  const start = remoteSha && (!localSha || isAncestor(folder, localSha, remoteSha)) ? remoteSha : (localSha ?? remoteSha ?? resolveSha(folder, 'HEAD'));
  if (!start) return { ok: false, detail: `${path.basename(folder)} has no commit to start from` };
  const r = git(folder, ['worktree', 'add', '-q', '--no-track', '-b', branch, wt, start], timeout);
  if (r.code !== 0) {
    undoFailedAdd(folder, wt, branch, { folder: true, branchAt: start });
    return { ok: false, detail: failed(r) };
  }
  return { ok: true, base: start };
}

/**
 * One placement at a time per repository folder: an exclusive lock file in the folder's run folder, held from
 * the busy check until the task is recorded there (never during an install). A lock older than a minute is a
 * crashed run's and is taken over. `fn` gets false when the lock could not be had in time: the caller then
 * treats the folder as busy, which is the safe side.
 */
const LOCK_STALE_MS = 60_000;
export function placementLockPath(folder: string): string {
  return path.join(runsDir(), repoIdFor(folder), 'place.lock');
}
function withPlacementLock<T>(folder: string, waitMs: number, fn: (locked: boolean) => T): T {
  const file = placementLockPath(folder);
  const until = Date.now() + waitMs;
  let held = false;
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.closeSync(fs.openSync(file, 'wx'));
      held = true;
      break;
    } catch {
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(file, { force: true });
          continue;
        }
      } catch {
        continue; // released meanwhile
      }
      if (Date.now() >= until) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn(held);
  } finally {
    if (held) fs.rmSync(file, { force: true });
  }
}

/** The search result with a repository's id replaced (the copy holds the same code as the folder it was made from). */
function remapScout(b: BriefFile, ids: Map<string, string>): BriefFile['scout'] {
  const sc = b.scout;
  if (!sc || !ids.size) return sc;
  const swap = (r: string) => ids.get(r) ?? r;
  const inner = <T,>(m: Record<string, Record<string, T>> | undefined): Record<string, Record<string, T>> | undefined =>
    m ? Object.fromEntries(Object.entries(m).map(([c, per]) => [c, Object.fromEntries(Object.entries(per ?? {}).map(([r, v]) => [swap(r), v]))])) : undefined;
  const defines = inner(sc.defines);
  const tests = inner(sc.tests);
  return {
    ...sc,
    byCriterion: Object.fromEntries(Object.entries(sc.byCriterion ?? {}).map(([c, rs]) => [c, (rs ?? []).map(swap)])),
    evidence: inner(sc.evidence) ?? {},
    ...(defines ? { defines } : {}),
    ...(tests ? { tests } : {}),
    repos: (sc.repos ?? []).map((r) => ({ ...r, repoId: swap(r.repoId) })),
  };
}

/**
 * Decide, for every repository a fresh brief maps, where the task works, and make the working copies it
 * needs. Returns the brief rebuilt on them (its repository ids and paths name the copies) and what to tell
 * the agent. Never throws and never fails intake: a copy that cannot be made is a note, and the task stays
 * in the folder.
 */
export function placeTask(b: BriefFile, ctx: IntakeContext, opts: PlaceOptions = {}): Placement {
  const config = opts.config === undefined ? loadConfig() : opts.config;
  const { mode, dir, copyFiles } = worktreeSettings(config);
  const now = opts.now ?? new Date();
  const notes: string[] = [];
  const made: WorkingCopy[] = [];
  const copies: WorkingCopy[] = (b.workingCopies ?? []).map((c) => ({ ...c }));
  const ids = new Map<string, string>();
  for (const id of b.repos) {
    const repo = b.repoMap.repos[id];
    if (!repo) continue;
    try {
      const standing = workingCopyFor(copies, repo.path);
      if (standing && fs.existsSync(path.join(standing.path, '.git'))) continue; // the task already works in its copy
      let folder = repo.path;
      if (standing) {
        // the copy was deleted by hand: the task goes back to the repository folder, or to a new copy when that is busy
        standing.removedAt = now.toISOString();
        folder = standing.repo;
        ids.set(id, repoIdFor(folder));
        git(folder, ['worktree', 'prune'], 30_000);
        notes.push(`${repo.name}: the working copy ${standing.path} is gone (it was deleted outside the harness); the task is placed again, see where it works now.`);
      }
      const main = mainCheckoutOf(folder);
      // not a git checkout, or already a linked worktree (the runner's, a reviewer's own): it is used as it is
      if (!main || !same(main, folder)) continue;
      // the folder this task already works in: nothing to check, and nothing to wait for
      if (mode !== 'never' && getCurrentTask(repoIdFor(folder)) === b.id) continue;
      // The busy check and the record that this task works in the folder happen under one lock per folder, so two
      // intakes started together cannot both find a clean folder free. The lock is released before any install.
      const { busy, reason } = withPlacementLock(folder, opts.lockWaitMs ?? 8000, (locked) => {
        const busy = locked ? folderBusy(folder, b.id, now) : `another intake is placing a task in ${path.basename(folder)} right now`;
        // `always`: every task gets a copy, except in a folder it already works in (the same ticket read again)
        const reason = mode === 'never' ? null : (busy ?? (mode === 'always' && getCurrentTask(repoIdFor(folder)) !== b.id ? 'worktrees.mode is always' : null));
        if (!reason) {
          // the task stays in the folder: recorded now (its brief names the folder, and it is the folder's current task)
          if (same(repo.path, folder)) saveBrief(b);
          setCurrentTask(repoIdFor(folder), b.id);
        }
        return { busy, reason };
      });
      if (mode === 'never') {
        if (busy) notes.push(`WARNING: ${repo.name} (${folder}) is busy: ${busy}. worktrees.mode is never, so this task works in the same folder; do not mix its changes with what is there.`);
        continue;
      }
      if (!reason) continue;
      const wt = workingCopyPath(dir, folder, taskKey(b));
      const branch = taskBranch(b.id);
      const added = addWorktree(folder, wt, branch, opts);
      if (!added.ok) {
        notes.push(`WARNING: ${repo.name} (${folder}) is busy: ${busy ?? reason}. A separate working copy could not be made (${added.detail}), so this task works in the same folder; do not mix its changes with what is there.`);
        continue;
      }
      const copy: WorkingCopy = { repo: path.resolve(folder), name: repo.name, path: wt, branch, base: added.base, reason, createdAt: now.toISOString() };
      // the local files the app needs (.env and the like) come along, before the install that may read them
      const local = copyLocalFiles(folder, wt, copyFiles);
      if (local.length) copy.localFiles = local;
      const argv = installCommandFor(wt, config);
      if (argv) {
        const r = (opts.install ?? runInstall)(argv, wt);
        copy.install = { command: argv.join(' '), ok: r.code === 0, ...(r.code === 0 ? {} : { detail: r.timedOut ? 'it did not finish in time' : lastLine(r.stderr) || lastLine(r.stdout) || `exit ${r.code}` }) };
      }
      // a copy of this repository the task had before (removed since) is replaced by the new record
      for (let i = copies.length - 1; i >= 0; i--) if (same(copies[i].repo, folder)) copies.splice(i, 1);
      copies.push(copy);
      made.push(copy);
      ids.set(id, repoIdFor(wt));
    } catch (e) {
      notes.push(`WARNING: ${repo.name}: the check for a separate working copy failed (${(e as Error).message.slice(0, 160)}); this task works in ${repo.path}.`);
    }
  }
  if (!ids.size) return { brief: b, notes, made };
  // The brief again, on the copies: taskRepoPath (brief.ts) turns every repository of the task into its copy.
  const baseShas = Object.fromEntries(Object.entries(b.baseShas ?? {}).filter(([k]) => !ids.has(k)));
  const scoutNow = remapScout(b, ids);
  const seeded: BriefFile = { ...b, workingCopies: copies, baseShas };
  if (scoutNow) seeded.scout = scoutNow;
  let brief: BriefFile;
  try {
    brief = reassemble(seeded, { ...ctx, now });
  } catch (e) {
    notes.push(`WARNING: the brief could not be rebuilt on the working copies (${(e as Error).message.slice(0, 160)}); the copies stay, the task works in the repository folders.`);
    return { brief: b, notes, made: [] };
  }
  for (const c of made) {
    const line = installLine(c);
    if (line) notes.push(line);
  }
  // counts only: never a path, a file name or a reason
  instrument({ event: 'intake.workcopy', task: brief.id, ids: { brief: brief.id }, counts: { copies: made.length, localFiles: made.reduce((n, c) => n + (c.localFiles?.length ?? 0), 0), installed: made.filter((c) => c.install?.ok).length, installFailed: made.filter((c) => c.install && !c.install.ok).length } });
  return { brief, notes, made };
}

// ---------------------------------------------------------------------------
// Listing and removal
// ---------------------------------------------------------------------------

export interface CopyState {
  task: string;
  key: string;
  repo: string;
  /** The repository folder the copy belongs to. */
  repoPath: string;
  path: string;
  branch: string;
  /** False when the folder is gone (removed by hand). */
  exists: boolean;
  dirty: number;
  pushed: boolean;
  merged: boolean;
  /** False while the branch has no commit of its own (nothing to push yet). */
  commits: boolean;
  /**
   * Git-ignored files in the copy that exist nowhere else: not under a dependency or build folder, not a tool
   * cache, and not byte for byte the file at the same place in the repository folder (so a local file the
   * harness copied in and nobody changed is not one). Names only.
   */
  localWork: string[];
  taskOpen: boolean;
  /** Why the task counts as closed, or as open. */
  taskWhy: string;
}

function sameBytes(a: string, b: string): boolean {
  try {
    const sa = fs.lstatSync(a);
    const sb = fs.lstatSync(b);
    return sa.isFile() && sb.isFile() && sa.size === sb.size && fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

/** The git-ignored files (and wholly ignored folders) of a copy that removing it would lose: see CopyState.localWork. */
export function ignoredWork(c: Pick<WorkingCopy, 'path' | 'repo'>): string[] {
  const r = git(c.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], 60_000);
  if (r.code !== 0) return [];
  const cache = nameMatcher(CACHE_FILES);
  const out: string[] = [];
  for (const rel of r.stdout.split('\0')) {
    if (!rel) continue;
    const parts = rel.replace(/\/$/, '').split('/');
    if (parts.some((p) => NOT_LOCAL_DIRS.has(p))) continue;
    if (rel.endsWith('/')) {
      // a folder git ignores as a whole (notes/, scratch/): it counts when anything is in it
      try {
        if (fs.readdirSync(path.join(c.path, ...parts)).length) out.push(rel);
      } catch {
        /* gone */
      }
      continue;
    }
    if (cache(parts[parts.length - 1])) continue;
    if (!sameBytes(path.join(c.path, ...parts), path.join(c.repo, ...parts))) out.push(rel);
  }
  return out;
}

/** Whether a copy's task is finished: its branch's work is in the default branch (merged, squashed, or landed by `harness land`). */
function taskOfCopyClosed(c: WorkingCopy, taskId: string, tip: string | null, def: string): { closed: boolean; why: string } {
  for (const id of [repoIdFor(c.path), repoIdFor(c.repo)]) {
    const l = readLanding(id, taskId);
    if (l?.outcome && LANDED.has(l.outcome)) return { closed: true, why: 'it landed' };
  }
  if (!tip) return { closed: true, why: `its branch ${c.branch} is gone` };
  if (tip === c.base) return { closed: false, why: 'no commit has been made on its branch yet' };
  if (mergedIntoDefault(c.repo, tip, def)) return { closed: true, why: `its branch is in ${def}` };
  return { closed: false, why: `its branch ${c.branch} is not in ${def} yet` };
}

/** The state of one working copy, read from git now. */
export function copyState(b: Pick<BriefFile, 'id' | 'jiraKey'>, c: WorkingCopy): CopyState {
  const exists = fs.existsSync(path.join(c.path, '.git'));
  const def = fs.existsSync(c.repo) ? defaultBranch(c.repo) : 'main';
  const tip = fs.existsSync(c.repo) ? (exists ? resolveSha(c.path, 'HEAD') : resolveSha(c.repo, `refs/heads/${c.branch}`)) : null;
  // a branch with no commit of its own is not "merged": there is nothing of it to merge (and nothing to push)
  const merged = !!tip && tip !== c.base && mergedIntoDefault(c.repo, tip, def);
  const t = taskOfCopyClosed(c, b.id, tip, def);
  return {
    task: b.id,
    key: taskKey(b),
    repo: c.name,
    repoPath: c.repo,
    path: c.path,
    branch: (exists ? currentBranch(c.path) : null) ?? c.branch,
    exists,
    dirty: exists ? dirtyPaths(c.path).length : 0,
    pushed: !!tip && (merged || tip === c.base || isPushed(c.repo, tip, def)),
    merged,
    commits: !!tip && tip !== c.base,
    localWork: exists ? ignoredWork(c) : [],
    taskOpen: !t.closed,
    taskWhy: t.why,
  };
}

/** Every working copy on record that has not been removed, with its state: the briefs are the register. */
export function listWorkingCopies(): Array<{ brief: BriefFile; copy: WorkingCopy; state: CopyState }> {
  const out: Array<{ brief: BriefFile; copy: WorkingCopy; state: CopyState }> = [];
  for (const b of listBriefs()) for (const c of b.workingCopies ?? []) if (!c.removedAt) out.push({ brief: b, copy: c, state: copyState(b, c) });
  return out.sort((x, y) => (x.copy.createdAt < y.copy.createdAt ? -1 : x.copy.createdAt > y.copy.createdAt ? 1 : 0));
}

/** Why a copy must stay whatever its task's state: uncommitted changes, or commits that are nowhere else. Null when removing it loses nothing. */
export function unsafeToRemove(s: CopyState): string | null {
  if (!s.exists) return null;
  if (s.dirty) return `it has uncommitted changes (${s.dirty} file${s.dirty === 1 ? '' : 's'}); commit or discard them first`;
  if (!s.pushed) return `its branch ${s.branch} has commits that are not pushed and not merged; push the branch first`;
  // `git worktree remove` deletes ignored files without a word: the ones that exist nowhere else keep the copy
  if (s.localWork.length) return `it holds ${s.localWork.length} git-ignored file${s.localWork.length === 1 ? '' : 's'} or folder${s.localWork.length === 1 ? '' : 's'} that exist nowhere else (${s.localWork.slice(0, 5).map(toPosix).join(', ')}${s.localWork.length > 5 ? ', ...' : ''}); move them out or delete them first`;
  return null;
}

/**
 * After a copy is gone: its record is marked removed and the task's brief is rebuilt on the repository folder,
 * so no brief names a folder that is not there (taskRepoPath resolves a removed copy to its repository).
 */
function detachCopy(taskId: string, copyPath: string, now: Date): void {
  const b = loadBrief(taskId);
  const copy = b?.workingCopies?.find((c) => c.path === copyPath && !c.removedAt);
  if (!b || !copy) return;
  const marked: BriefFile = { ...b, workingCopies: b.workingCopies!.map((c) => (c === copy ? { ...c, removedAt: now.toISOString() } : c)) };
  let next = marked;
  const wid = repoIdFor(copy.path);
  if (b.repos.includes(wid) || b.repoMap.repos[wid]) {
    try {
      const fid = repoIdFor(copy.repo);
      const ids = new Map([[wid, fid]]);
      const baseShas = Object.fromEntries(Object.entries(b.baseShas ?? {}).filter(([k]) => k !== wid));
      if (b.baseShas?.[wid] && !baseShas[fid]) baseShas[fid] = b.baseShas[wid];
      const seeded: BriefFile = { ...marked, baseShas };
      const sc = remapScout(marked, ids);
      if (sc) seeded.scout = sc;
      const first = b.repos[0] ? b.repoMap.repos[b.repos[0]]?.path : undefined;
      const from = first ? (workingCopyFor(b.workingCopies, first)?.repo ?? first) : copy.repo;
      next = reassemble(seeded, { config: { repos: loadConfig()?.repos ?? [] }, defaultRepoPath: from, now });
    } catch {
      next = marked; // the mark alone already sends every later rebuild to the repository folder
    }
  }
  saveBrief(next);
}

export interface RemoveResult {
  removed: boolean;
  /** Why it was kept, when it was. */
  why?: string;
}

/**
 * Remove one working copy: `git worktree remove` without `--force` (git itself refuses a copy with changes),
 * then `git worktree prune`. Refused for a copy with uncommitted changes, commits that are nowhere else, or
 * git-ignored files that exist nowhere else. The branch stays, and the task's brief is rebuilt on the
 * repository folder. A copy whose folder is already gone is only pruned and detached.
 */
export function removeWorkingCopy(b: Pick<BriefFile, 'id' | 'jiraKey'>, c: WorkingCopy, now: Date = new Date()): RemoveResult {
  const s = copyState(b, c);
  const unsafe = unsafeToRemove(s);
  if (unsafe) return { removed: false, why: unsafe };
  if (!fs.existsSync(c.repo)) return { removed: false, why: `its repository ${c.repo} is not there` };
  if (s.exists) {
    // from the repository folder, never from inside the copy being removed
    const r = git(c.repo, ['worktree', 'remove', c.path], 120_000);
    if (r.code !== 0) return { removed: false, why: `git would not remove it (${lastLine(r.stderr || r.stdout)})` };
  }
  git(c.repo, ['worktree', 'prune'], 30_000);
  try {
    fs.rmdirSync(path.dirname(c.path)); // the repository's folder of copies, when this was the last one
  } catch {
    /* not empty, or not there */
  }
  detachCopy(b.id, c.path, now);
  return { removed: true };
}

export interface CleanEntry {
  state: CopyState;
  removed: boolean;
  why: string;
}

/**
 * The safe cleanup: remove every working copy whose task is closed, which is clean, whose branch is pushed or
 * merged, and which holds no git-ignored file that exists nowhere else. A copy whose task is open is never
 * removed here. Everything kept is listed with the reason. Run by `harness worktree clean`, by intake, and when a
 * task lands or is marked done; it never throws.
 */
export function cleanWorkingCopies(now: Date = new Date()): CleanEntry[] {
  const out: CleanEntry[] = [];
  let all: ReturnType<typeof listWorkingCopies> = [];
  try {
    all = listWorkingCopies();
  } catch {
    return out;
  }
  for (const { brief, copy, state } of all) {
    try {
      if (state.taskOpen) {
        out.push({ state, removed: false, why: `its task is still open (${state.taskWhy})` });
        continue;
      }
      const r = removeWorkingCopy(brief, copy, now);
      out.push({ state, removed: r.removed, why: r.removed ? `its task is closed (${state.taskWhy})` : (r.why ?? 'it could not be removed') });
    } catch (e) {
      out.push({ state, removed: false, why: `the check failed (${(e as Error).message.slice(0, 120)})` });
    }
  }
  return out;
}

/**
 * A brief as a command is about to show or rebuild it: when one of its working copies is gone from the disk
 * (deleted outside the harness), the task is placed again (a new copy when the folder is busy, else the
 * folder) instead of being pointed at a folder that is not there. Returns the brief unchanged when nothing
 * is missing. The caller saves it.
 */
export function withStandingCopies(b: BriefFile, ctx: IntakeContext, opts: PlaceOptions = {}): Placement {
  const gone = (b.workingCopies ?? []).some((c) => !c.removedAt && !fs.existsSync(path.join(c.path, '.git')) && b.repos.some((r) => b.repoMap.repos[r] && same(b.repoMap.repos[r].path, c.path)));
  return gone ? placeTask(b, ctx, opts) : { brief: b, notes: [], made: [] };
}

/**
 * The placement after a brief's repositories may have changed (an answer or a correction moved a criterion to
 * another repository, a repository was added): the same check as at intake, so a busy folder is never shared.
 * The notes (a warning, a failed install) go to stderr; the brief to save is returned.
 */
export function placeAfterChange(b: BriefFile, ctx: IntakeContext, opts: PlaceOptions = {}): BriefFile {
  const placed = placeTask(b, ctx, opts);
  if (placed.notes.length) process.stderr.write(placed.notes.join('\n') + '\n');
  return placed.brief;
}

/** The cleanup as the end of a task runs it: one line per copy removed, on stderr (stdout may be JSON); silent otherwise. */
export function autoClean(): void {
  try {
    for (const e of cleanWorkingCopies()) if (e.removed) process.stderr.write(`Removed the working copy ${e.state.path} of task ${e.state.key} (${e.state.repo}): ${e.why}; clean and nothing unpushed. Its branch ${e.state.branch} stays.\n`);
  } catch {
    /* cleanup is a convenience */
  }
}

/**
 * The repository folder behind a path: for a task's working copy (any task's, as the briefs record them) the
 * folder it was made from, else the path itself. Intake started inside a copy is about that repository, and
 * the new task is placed by the same rules as anywhere: it never moves into another task's copy.
 */
export function repositoryFolderOf(p: string): string {
  const abs = path.resolve(p);
  if (!fs.existsSync(path.join(abs, '.git')) || fs.statSync(path.join(abs, '.git')).isDirectory()) return abs;
  for (const b of listBriefs()) for (const c of b.workingCopies ?? []) if (!c.removedAt && same(c.path, abs)) return c.repo;
  return abs;
}

/** The copies a reference names: a task (brief id or ticket key), or a path (the copy's own, or one inside it). */
export function findWorkingCopies(ref: string, cwd: string = process.cwd()): ReturnType<typeof listWorkingCopies> {
  const all = listWorkingCopies();
  const byTask = all.filter((x) => x.brief.id === ref || (x.brief.jiraKey ?? '').toLowerCase() === ref.toLowerCase());
  if (byTask.length) return byTask;
  const abs = path.resolve(cwd, ref);
  return all.filter((x) => subPath(real(x.copy.path), real(abs)));
}
