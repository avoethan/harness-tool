/**
 * What the user's checkout held when a second reader was given a round of
 * replies to read, and what has changed in it since.
 *
 * A reply says what the code does, and the code is the whole checkout, not
 * only the lines a reply cites: a helper changed afterwards changes what a
 * cited line does. So a reading is bound to the state of the checkout as the
 * reader was given it, and any change after that makes the reading stale
 * (src/investigate/verify.ts).
 *
 * The state is by content, not by commit: every tracked file that reads
 * differently from a base commit (the pull request's head; when the checkout
 * does not have that commit, the commit it stood on when the reader's text
 * was printed), and every untracked file git does not ignore, each with a
 * hash of what it holds. Committing the same content changes nothing; putting
 * a file back as it was makes the reading stand again.
 *
 * The code is what git would take into a commit. So two kinds of file are
 * never a change of it: a file that appears later and is not tracked (the
 * output of a test run; a reply that names such a file is bound to it by the
 * hash of the files it cites), and a file git ignores now (a test report that
 * is rewritten on every run can be told to git as that, in `.gitignore` or
 * in `.git/info/exclude`, and the reading stands again).
 *
 * Only reads: git listings and the files themselves.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { run } from '../lib/exec';
import { sha256 } from '../lib/hash';

export interface TreeState {
  /** The commit the state is told against (hex). */
  base: string;
  /** Path (forward slashes) to a hash of the file's content; an untracked file's hash starts with `u:`. */
  files: Record<string, string>;
  /** More tracked files differ from the base than are kept one by one: `files` is empty and `digest` stands for the tracked ones. */
  overflow?: boolean;
  /** More untracked files than are kept: none of them is in `files`, and a change of one is not seen. */
  untrackedLeftOut?: boolean;
  /** A hash over every path and content hash that is kept (with `overflow`: over the tracked ones). */
  digest: string;
}

const MAX_FILES = 4000;
/** A file up to this size is told by its content; a larger one by its size and the time it was written. */
const MAX_FILE_BYTES = 512 * 1024 * 1024;

function git(repo: string, args: string[]): { ok: boolean; out: string } {
  const r = run('git', ['-c', 'core.quotePath=false', ...args], { cwd: repo, timeoutMs: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 32 * 1024 * 1024 });
  return { ok: r.code === 0, out: r.stdout };
}

function list(repo: string, args: string[]): string[] | null {
  const r = git(repo, args);
  return r.ok ? r.out.split('\0').filter(Boolean) : null;
}

function fileHash(abs: string, size: number): string {
  if (size <= 8 * 1024 * 1024) return sha256(fs.readFileSync(abs));
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function contentHash(repo: string, rel: string): string {
  try {
    const abs = path.join(repo, rel);
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return `link:${sha256(fs.readlinkSync(abs))}`;
    if (st.isDirectory()) return 'dir';
    if (!st.isFile()) return 'other';
    if (st.size > MAX_FILE_BYTES) return `large:${st.size}:${Math.floor(st.mtimeMs)}`;
    return fileHash(abs, st.size);
  } catch {
    return 'gone';
  }
}

const plain = (h: string | undefined): string | undefined => h?.replace(/^u:/, '');
const tracked = (h: string | undefined): boolean => h !== undefined && !h.startsWith('u:');

function digestOf(files: Record<string, string>, only?: (h: string) => boolean): string {
  const names = Object.keys(files)
    .filter((n) => !only || only(files[n]))
    .sort();
  return sha256(names.map((n) => `${n}\n${plain(files[n])}`).join('\n\u0000\n'));
}

/** `base` when the checkout has that commit, else the commit the checkout stands on; null when it has neither. */
function baseFor(repo: string, base: string): string | null {
  if (/^[0-9a-f]{7,64}$/.test(base) && git(repo, ['cat-file', '-e', `${base}^{commit}`]).ok) return base;
  const head = git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const sha = head.ok ? head.out.trim() : '';
  return /^[0-9a-f]{7,64}$/.test(sha) ? sha : null;
}

function stateAgainst(repo: string, base: string): TreeState | null {
  const changed = list(repo, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', base, '--']);
  if (!changed) return null;
  const others = list(repo, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (!others) return null;
  const files: Record<string, string> = {};
  for (const rel of changed) files[rel] = contentHash(repo, rel);
  if (changed.length > MAX_FILES) return { base, files: {}, overflow: true, digest: digestOf(files) };
  const untracked = others.filter((rel) => files[rel] === undefined);
  if (changed.length + untracked.length > MAX_FILES) return { base, files, untrackedLeftOut: true, digest: digestOf(files) };
  for (const rel of untracked) files[rel] = `u:${contentHash(repo, rel)}`;
  return { base, files, digest: digestOf(files) };
}

/**
 * The state of `repo`, told against `base` (when the checkout does not have that commit: against the commit it
 * stands on now). null when git could not list it: not a repository, no commit yet, git did not answer.
 */
export function treeState(repo: string, base: string): TreeState | null {
  if (!repo) return null;
  const against = baseFor(repo, base);
  return against ? stateAgainst(repo, against) : null;
}

/** The file is there, and git ignores it. */
function ignoredNow(repo: string, rel: string): boolean {
  try {
    if (!fs.existsSync(path.join(repo, rel))) return false;
  } catch {
    return false;
  }
  return git(repo, ['check-ignore', '-q', '--', rel]).ok;
}

/**
 * The paths that hold something else now than in `then` (sorted). Left out: a file that is new and not tracked, and
 * a file that was not tracked then and that git ignores now. With `trackedOnly`, only files git tracks count (on
 * either side). `['(many files)']` when more tracked files differ from the base than are kept one by one and they
 * are not the same ones with the same content. null when git could not list the checkout.
 */
export function treeChanges(repo: string, then: TreeState, o: { trackedOnly?: boolean } = {}): string[] | null {
  if (!repo) return null;
  const now = stateAgainst(repo, then.base);
  if (!now) return null;
  if (then.overflow || now.overflow) return (then.overflow ? then.digest : digestOf(then.files, tracked)) === (now.overflow ? now.digest : digestOf(now.files, tracked)) ? [] : ['(many files)'];
  // the untracked files of one side were not kept: only what git tracks can be compared
  const trackedOnly = o.trackedOnly || then.untrackedLeftOut || now.untrackedLeftOut;
  const out: string[] = [];
  for (const rel of Object.keys(then.files)) {
    if (plain(now.files[rel]) === plain(then.files[rel])) continue;
    const wasUntracked = !tracked(then.files[rel]);
    if (wasUntracked && (trackedOnly ? !tracked(now.files[rel]) : now.files[rel] === undefined && ignoredNow(repo, rel))) continue;
    out.push(rel);
  }
  for (const rel of Object.keys(now.files)) if (then.files[rel] === undefined && tracked(now.files[rel])) out.push(rel);
  return out.sort();
}
