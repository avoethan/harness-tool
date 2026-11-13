/**
 * A peer review of a pull request: what `harness investigate start --pr`
 * does beyond an investigation's start. The review is an investigation
 * record with `kind: 'review'`; this module reads the pull request into the
 * record's facts and puts its head commit where the agent can read it.
 *
 *   - the pull request is read through src/github (GETs on the configured host only): its
 *     state, base and head, the changed files with the lines each one changes, the checks,
 *     reviews and comments;
 *   - the ticket key is the first one in the title, the head branch or the description;
 *   - the local repository is the one whose `origin` is the pull request's repository on the
 *     configured host, among the repositories the harness knows (or `--repo`);
 *   - the head commit is fetched with `git fetch origin pull/<n>/head` (argv, a timeout, no
 *     shell, no prompt) unless it is already there, and checked out as a DETACHED worktree
 *     in the investigation's inbox folder, with git hooks off: checking out someone else's
 *     commit runs nothing. The user's own checkout is never switched or changed.
 *
 * Everything GitHub sends that a person typed stays data: the record keeps
 * cleaned values, and `pull-request.txt` holds them inside the marked block.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { run } from '../lib/exec';
import { inboxHome } from '../lib/paths';
import { githubRepoFromUrl } from '../land/ci';
import type { GithubHost, PrRef } from '../github/api';
import type { PrFile } from '../github/files';
import { DATA_END, checkSummary, renderPrStatus, type PrStatus } from '../github/status';
import { recordRepo } from './scope';
import { installRiskOf, sensitiveClassesOf } from './sensitive';
import { investigationsDir, prWorktreeDir, type Investigation, type ReviewFile, type ScopeRepo, type SensitiveFile } from './store';

const FETCH_TIMEOUT_MS = 120_000;
const WORKTREE_TIMEOUT_MS = 120_000;

/** Git as the review runs it: argv, a timeout, never a prompt (a fetch that needs a password fails instead of waiting). */
function git(cwd: string, args: string[], timeoutMs = 30_000): { code: number | null; stdout: string; stderr: string; timedOut: boolean } {
  const r = run('git', args, { cwd, timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut };
}

// ---------------------------------------------------------------------------
// The ticket key
// ---------------------------------------------------------------------------

/** Words that look like a key and are not one (`UTF-8`, `SHA-256`, `ISO-8601`). */
const NOT_A_PROJECT = new Set(['UTF', 'SHA', 'ISO', 'RFC', 'CVE', 'CWE', 'HTTP', 'TLS', 'SSL', 'MD', 'AES', 'RSA', 'IPV', 'ES', 'COVID', 'UTC', 'GMT', 'PEP', 'BCP', 'ECMA', 'WCAG', 'OWASP', 'PR', 'V', 'X']);
const KEY_RE = /(?<![A-Za-z0-9])([A-Z][A-Z0-9]+)-(\d{1,7})(?![A-Za-z0-9])/g;

/** The Jira key a pull request names: the first one in its title, then its head branch, then its description. */
export function ticketKeyOf(title: string, headRef: string, body: string): string | undefined {
  for (const text of [title, headRef, body]) {
    for (const m of text.matchAll(KEY_RE)) if (!NOT_A_PROJECT.has(m[1])) return `${m[1]}-${m[2]}`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The local repository
// ---------------------------------------------------------------------------

/** `remote.origin.url` as it is written in the repository's config (not rewritten by `insteadOf`). */
export function originUrl(repo: string): string | null {
  const r = git(repo, ['config', '--get', 'remote.origin.url'], 10_000);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** The repositories among `roots` whose `origin` is `owner/repo` on `host`. */
export function reposWithOrigin(roots: string[], host: GithubHost, ref: PrRef): string[] {
  const want = `${ref.owner}/${ref.repo}`.toLowerCase();
  return roots.filter((root) => {
    const hit = githubRepoFromUrl(originUrl(root), host.host);
    return !!hit && `${hit.owner}/${hit.repo}`.toLowerCase() === want;
  });
}

// ---------------------------------------------------------------------------
// The head commit and its worktree
// ---------------------------------------------------------------------------

function hasCommit(repo: string, sha: string): boolean {
  return git(repo, ['cat-file', '-e', `${sha}^{commit}`], 10_000).code === 0;
}

/** The command the user runs when the harness's own fetch fails. */
export function fetchCommand(repo: string, number: number): string {
  return `git -C "${repo}" fetch origin pull/${number}/head`;
}

/**
 * Make sure the pull request's head commit is in the local repository: it is
 * there already (an earlier fetch, the user's own), or `git fetch origin
 * pull/<n>/head` brings it. No tag is fetched and no branch is created or
 * moved; the working tree is not touched.
 */
export function ensureHeadCommit(repo: string, number: number, headSha: string): { ok: true; fetched: boolean } | { ok: false; message: string } {
  if (hasCommit(repo, headSha)) return { ok: true, fetched: false };
  const r = git(repo, ['fetch', '--no-tags', '--no-recurse-submodules', 'origin', `pull/${number}/head`], FETCH_TIMEOUT_MS);
  const cmd = fetchCommand(repo, number);
  if (r.code !== 0) {
    const why = r.timedOut ? `it did not finish in ${FETCH_TIMEOUT_MS / 1000} seconds` : 'git could not fetch it (no access from this session, no such pull request on origin, or origin is not the repository of the pull request)';
    return { ok: false, message: `The head commit of the pull request could not be fetched: ${why}. Ask the user to run this in a terminal, then run the start command again:\n  ${cmd}` };
  }
  if (!hasCommit(repo, headSha)) {
    return { ok: false, message: `The fetch worked, but the commit GitHub names as the head (${headSha.slice(0, 12)}) is not what origin has at pull/${number}/head: the pull request was pushed to while it was read. Run the start command again.` };
  }
  return { ok: true, fetched: true };
}

/** An empty folder under the harness home to point `core.hooksPath` at: no hook of the repository runs for the checkout. */
function noHooksDir(id: string): string {
  const d = path.join(investigationsDir(), id, 'no-hooks');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** The folder is the worktree of this review: a real folder at its own place in the inbox, with a `.git` file that points into `repo`. */
function isOurWorktree(id: string, repo: string): { ok: true; dir: string } | { ok: false; why: string } {
  const dir = prWorktreeDir(id);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return { ok: false, why: 'missing' };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, why: `${dir} is not a plain folder` };
  try {
    const real = fs.realpathSync.native(dir);
    if (real !== path.join(fs.realpathSync.native(inboxHome()), 'investigations', id, 'pr-head')) return { ok: false, why: `${dir} leads to another place` };
    const dotGit = path.join(dir, '.git');
    if (!fs.lstatSync(dotGit).isFile()) return { ok: false, why: `${dir} is not a git worktree` };
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    const gitDir = m ? fs.realpathSync.native(path.resolve(dir, m[1].trim())) : '';
    const common = fs.realpathSync.native(path.join(repo, '.git'));
    if (!gitDir.startsWith(path.join(common, 'worktrees') + path.sep)) return { ok: false, why: `${dir} is not a worktree of ${repo}` };
  } catch {
    return { ok: false, why: `${dir} is not a git worktree` };
  }
  return { ok: true, dir };
}

function headOf(dir: string): string | null {
  const r = git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 10_000);
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * Add the detached worktree of `headSha` in the review's inbox folder, or
 * keep the one that is there when it is this review's and on that commit.
 * `name` is how the record calls it (the repository's name, so a citation may
 * be written `app/src/x.ts:3` as well as `src/x.ts:3`).
 */
export function addWorktree(id: string, repo: string, headSha: string, name: string): { ok: true; worktree: ScopeRepo; added: boolean } | { ok: false; message: string } {
  const dir = prWorktreeDir(id);
  const have = isOurWorktree(id, repo);
  const record = (added: boolean): { ok: true; worktree: ScopeRepo; added: boolean } => ({ ok: true, worktree: { ...recordRepo(dir), name }, added });
  if (have.ok) {
    if (headOf(dir) === headSha) return record(false);
    return { ok: false, message: `${dir} is a worktree on another commit than the pull request's head. Remove it with \`harness investigate close ${id}\`, then run the start command again.` };
  }
  if (have.why !== 'missing') return { ok: false, message: `${have.why}; the harness will not use it. Remove it (it is in the inbox), then run the start command again.` };
  // a worktree that was deleted by hand leaves its entry behind: prune it, or the add is refused
  git(repo, ['worktree', 'prune'], 30_000);
  const r = git(repo, ['-c', `core.hooksPath=${noHooksDir(id)}`, 'worktree', 'add', '--detach', dir, headSha], WORKTREE_TIMEOUT_MS);
  if (r.code !== 0 || headOf(dir) !== headSha) {
    return { ok: false, message: `git could not add a worktree of the head commit at ${dir}${r.timedOut ? ' (it did not finish in time)' : ''}. Check that the disk has room and that \`git -C "${repo}" worktree list\` works, then run the start command again.` };
  }
  return record(true);
}

/**
 * Remove the review's worktree (at `finish` and `close`). Tolerates it being
 * gone already. Only this review's own folder is ever removed: a link, or a
 * folder that is not a worktree of the recorded repository, is left alone
 * and reported.
 */
export function removeWorktree(inv: Pick<Investigation, 'id' | 'review'>): { removed: boolean; note?: string } {
  const repo = inv.review?.localRepo;
  const dir = prWorktreeDir(inv.id);
  if (!repo) return { removed: false };
  const have = isOurWorktree(inv.id, repo);
  if (!have.ok) {
    // gone already: clear the entry git keeps for it
    if (have.why === 'missing') {
      if (fs.existsSync(path.join(repo, '.git'))) git(repo, ['worktree', 'prune'], 30_000);
      return { removed: false };
    }
    return { removed: false, note: `${have.why}; it was left as it is. Remove it by hand if it is not needed.` };
  }
  // --force: a test run leaves files git does not track (build output, installed dependencies)
  const r = git(repo, ['worktree', 'remove', '--force', dir], WORKTREE_TIMEOUT_MS);
  if (r.code !== 0) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      return { removed: false, note: `The PR worktree at ${dir} could not be removed; remove the folder by hand.` };
    }
    git(repo, ['worktree', 'prune'], 30_000);
  }
  return { removed: !fs.existsSync(dir) };
}

// ---------------------------------------------------------------------------
// The facts
// ---------------------------------------------------------------------------

/** The changed files as the record keeps them (paths and line ranges only), the sensitive ones, and those that decide what an install runs. */
export function classifyFiles(files: PrFile[]): { files: ReviewFile[]; sensitive: SensitiveFile[]; installRisk: string[] } {
  const out: ReviewFile[] = [];
  const sensitive: SensitiveFile[] = [];
  const installRisk: string[] = [];
  for (const f of files) {
    out.push({ path: f.path, status: f.status, ranges: f.ranges, ...(f.noPatch ? { noPatch: true } : {}) });
    const classes = sensitiveClassesOf(f.path, f.added);
    if (classes.length) sensitive.push({ path: f.path, classes });
    if (installRiskOf(f.path, f.added)) installRisk.push(f.path);
  }
  return { files: out, sensitive, installRisk };
}

/**
 * A file name as the harness prints it in its own lists. A name is part of the pull request, so it is data: one made
 * of plain path characters prints as it is; any other (a space, a quote, a sentence) prints in JSON quotes, so it
 * reads as a name and never as a line of the harness's own words.
 */
export function shownPath(p: string): string {
  return /^[A-Za-z0-9._\/@+-]+$/.test(p) ? p : JSON.stringify(p);
}

export function rangeText(f: ReviewFile): string {
  if (f.status === 'removed') return 'removed';
  if (f.noPatch) return 'no line-by-line diff from GitHub (binary or too large)';
  if (!f.ranges.length) return 'no added lines';
  return `lines ${f.ranges.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`)).join(', ')}`;
}

/**
 * `pull-request.txt`: the pull request as it was read. The summary and the
 * file list are the harness's own words (paths were checked to be plain
 * relative paths); the title, the description, the checks, the reviews and
 * the comments stand inside the marked data block, every line prefixed.
 */
export function pullRequestText(s: PrStatus, files: ReviewFile[], truncated: boolean): string {
  const status = renderPrStatus({ ...s, next: [] });
  // The block of `github status`, with the description added inside it. The end marker is the last LINE that is
  // exactly the marker: every line of the block is prefixed, so text from GitHub can never be that line.
  const end = status.lastIndexOf(`\n${DATA_END}\n`) + 1;
  const head = status.slice(0, end);
  const desc = s.body ? ['|', '| Description:', ...s.body.split('\n').map((l) => `|   ${l}`.trimEnd()), ...(s.bodyCut ? [`|   (cut here: ${s.bodyCut} more characters)`] : [])] : ['|', '| Description: (none)'];
  const L = [head.trimEnd(), ...desc, DATA_END, ''];
  if (s.bodyHidden) L.push(`Hidden characters removed from the description: ${s.bodyHidden} (text someone tried to hide; read it with extra care).`, '');
  L.push(`Changed files (${files.length}${truncated ? ', and more that were not read' : ''}), with the lines each one changes in the head commit:`);
  for (const f of files) L.push(`  ${shownPath(f.path)}  ${rangeText(f)}`);
  L.push('', `Checks on the head commit: ${checkSummary(s.checks)}. Green checks and an approval by a bot are not a verdict.`);
  return L.join('\n') + '\n';
}
