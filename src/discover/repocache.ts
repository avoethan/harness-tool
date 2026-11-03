/**
 * The per-repository tool results of a discovery (declared settings and the
 * repository's own `eslint --print-config` / `tsc --showConfig`, the commit
 * history, dependency-cruiser and knip), kept under the ledger folder keyed
 * by the repository's git state. A rediscovery runs after every ticket
 * (`standards.rediscoverEvery`, default 1); the files are scanned and the
 * tiers rebuilt workspace-wide every time (so no tier rests on a partial
 * count), while a repository whose HEAD and working tree did not change since
 * its last discovery reuses these results instead of running the tools again.
 *
 * The key: HEAD, a hash of `git status --porcelain` (every path and state,
 * tracked and untracked), the root, whether the tools were run (`exec`), and
 * the harness version; an entry older than 7 days is not used, so a tool
 * installed later is picked up. `harness discover --fresh` ignores the cache.
 * Nothing here is read by the gate or the hooks: it only saves time.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readJsonOr, writeJson } from '../lib/fsx';
import { sha256 } from '../lib/hash';
import { run } from '../lib/exec';
import { packageRoot } from '../lib/paths';
import { redactText } from '../lib/redact';
import type { DeclaredResult } from './declared';
import { ledgerDir } from './emit';
import type { GraphResult } from './graph';
import type { RepoHistory } from './history';

export const CACHE_MAX_AGE_DAYS = 7;

export interface RepoToolResults {
  declared: DeclaredResult;
  history: RepoHistory;
  graph: GraphResult[];
}

interface CacheFile extends RepoToolResults {
  version: 1;
  harnessVersion: string;
  root: string;
  repoId: string;
  fingerprint: string;
  exec: boolean;
  savedAt: string;
}

function harnessVersion(): string {
  try {
    return String((readJsonOr<{ version?: unknown }>(path.join(packageRoot(), 'package.json'), {}) as { version?: unknown }).version ?? '');
  } catch {
    return '';
  }
}

function gitOut(dir: string, args: string[]): string | null {
  try {
    const r = run('git', ['-c', 'core.quotepath=off', ...args], { cwd: dir, timeoutMs: 30_000 });
    return r.code === 0 ? r.stdout : null;
  } catch {
    return null;
  }
}

/** Untracked files beyond this many, or this many bytes in all, make the state too costly to hash: no cache. */
const UNTRACKED_MAX_FILES = 200;
const UNTRACKED_MAX_BYTES = 20 * 1024 * 1024;

/**
 * The repository's git state: HEAD, the content of every tracked change (`git diff HEAD`, so a second
 * edit to an already-modified file changes it), and the content of every untracked file git sees;
 * null when the folder is not a repository's own root (a plain folder, a folder inside a repository),
 * or when the untracked set is too large to read.
 */
export function repoFingerprint(repoPath: string): string | null {
  const top = gitOut(repoPath, ['rev-parse', '--show-toplevel']);
  if (top === null) return null;
  try {
    if (fs.realpathSync.native(top.trim()) !== fs.realpathSync.native(repoPath)) return null;
  } catch {
    return null;
  }
  const head = gitOut(repoPath, ['rev-parse', 'HEAD']);
  if (head === null) return null;
  const status = gitOut(repoPath, ['status', '--porcelain', '--untracked-files=all']);
  if (status === null) return null;
  const diff = gitOut(repoPath, ['diff', 'HEAD', '--no-color', '--no-ext-diff']);
  if (diff === null) return null;
  const untracked = status.split('\n').filter((l) => l.startsWith('?? ')).map((l) => l.slice(3).replace(/^"(.*)"$/, '$1'));
  if (untracked.length > UNTRACKED_MAX_FILES) return null;
  let bytes = 0;
  const parts: string[] = [];
  for (const rel of untracked) {
    try {
      const p = path.join(repoPath, rel);
      const st = fs.lstatSync(p);
      if (!st.isFile()) {
        parts.push(`${rel}:${st.isSymbolicLink() ? 'link' : 'other'}`);
        continue;
      }
      bytes += st.size;
      if (bytes > UNTRACKED_MAX_BYTES) return null;
      parts.push(`${rel}:${sha256(fs.readFileSync(p))}`);
    } catch {
      parts.push(`${rel}:unreadable`);
    }
  }
  return `${head.trim()}:${sha256(status + '\0' + diff + '\0' + parts.join('\n'))}`;
}

/** Every string in a cached value, redacted: a commit subject or a note may carry a secret-shaped value. */
function redactDeep<T>(v: T): T {
  if (typeof v === 'string') return redactText(v) as unknown as T;
  if (Array.isArray(v)) return v.map(redactDeep) as unknown as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, redactDeep(x)])) as unknown as T;
  return v;
}

export function repoCachePath(repoId: string): string {
  return path.join(ledgerDir(), 'cache', `${repoId.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
}

/** The cached results for this repository, when its state, the root, the exec mode and the harness version match and the entry is young. */
export function loadRepoCache(repoId: string, root: string, fingerprint: string, exec: boolean, now: Date = new Date()): RepoToolResults | null {
  const c = readJsonOr<CacheFile | null>(repoCachePath(repoId), null);
  if (!c || c.version !== 1 || c.repoId !== repoId || c.root !== root || c.fingerprint !== fingerprint || c.exec !== exec || c.harnessVersion !== harnessVersion()) return null;
  const age = now.getTime() - Date.parse(c.savedAt);
  if (!Number.isFinite(age) || age < 0 || age > CACHE_MAX_AGE_DAYS * 86_400_000) return null;
  if (!c.declared || !c.history || !Array.isArray(c.graph)) return null;
  return { declared: c.declared, history: c.history, graph: c.graph };
}

export function saveRepoCache(repoId: string, root: string, fingerprint: string, exec: boolean, results: RepoToolResults, now: Date = new Date()): void {
  try {
    const file: CacheFile = { version: 1, harnessVersion: harnessVersion(), root, repoId, fingerprint, exec, savedAt: now.toISOString(), ...redactDeep(results) };
    writeJson(repoCachePath(repoId), file);
  } catch {
    /* the cache only saves time */
  }
}

/** Remove every cached entry (a `--fresh` run writes new ones). */
export function clearRepoCache(): void {
  try {
    fs.rmSync(path.join(ledgerDir(), 'cache'), { recursive: true, force: true });
  } catch {
    /* nothing to clear */
  }
}
