/**
 * The files of an area, as git sees the working tree: `writeTree` (a
 * temporary index, the user's index untouched, uncommitted edits included)
 * then `git ls-tree -r -z` with the mode column. Only regular files are
 * kept (modes 100644 and 100755: no symlinks, no submodules), each checked
 * on disk (`lstat` not a link, its real path inside the checkout and outside
 * the harness's own folders) and never one whose path or real path names
 * key material or a token file. That one list builds the bundle's file
 * heads and names, the tree record of the note and the citation checks, so
 * nothing outside it is ever read for the agent or accepted as a citation.
 *
 * `treeChange` compares a recorded tree with the current one: added and
 * removed files always count, a modified file only when the caller says its
 * cited lines no longer hold; a tree too large to keep a blob map (over 2000
 * files) is compared by names only. A change is due at
 * max(3, ceil(20% of the files)) files.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { UnderstandingNote } from '../types';
import { lsTree, writeTree } from '../lib/git';
import { sha256 } from '../lib/hash';
import { subPath } from '../lib/paths';
import { isSecretPath } from '../lib/redact';
import { forbiddenRoots } from '../lib/repos';

/** Above this many files the tree record keeps names only (no blob map). */
export const MAP_MAX = 2000;
export const NAMES_MAX = 20000;

export interface AreaTree {
  /** sha256 over the sorted `path blob` lines of the kept files. */
  hash: string;
  /** Repository-relative path -> blob sha, every kept file. */
  files: Record<string, string>;
  count: number;
  /** Sorted. */
  names: string[];
}

export type TreeRecord = UnderstandingNote['tree'];

export interface TreeChange {
  changed: number;
  /** changed / the recorded file count. */
  ratio: number;
  /** changed >= max(3, ceil(0.2 * files)). */
  due: boolean;
  added: string[];
  removed: string[];
  modified: string[];
  /** False when either side had no blob map (content drift unknown; names only). */
  contentKnown: boolean;
  /** The recorded file count the ratio is taken against. */
  of: number;
}

function real(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** Repository-relative folder with forward slashes and no trailing slash. */
export function posixFolder(folder: string): string {
  return path.posix.normalize(folder.replace(/\\/g, '/')).replace(/\/+$/, '').replace(/^\.\//, '');
}

/**
 * Whether one ls-tree entry may be read for an agent: a regular file, not a
 * link on disk, inside the checkout by its real path, outside the harness
 * state, the inbox and the agents' configuration, and not secret-named (by
 * its path or its real path).
 */
function readable(checkout: string, realCheckout: string, roots: string[], mode: string, rel: string): boolean {
  if (mode !== '100644' && mode !== '100755') return false;
  if (isSecretPath(rel)) return false;
  const abs = path.join(checkout, rel);
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const r = real(abs);
  return !!r && subPath(realCheckout, r) && !isSecretPath(r) && !roots.some((root) => subPath(root, r));
}

/** The kept files of `folder` in `checkout` (working tree, uncommitted edits included); null when git cannot say. */
export function areaTree(checkout: string, folder: string, timeoutMs = 20000): AreaTree | null {
  const tree = writeTree(checkout, timeoutMs);
  if (!tree) return null;
  const f = posixFolder(folder);
  const entries = lsTree(checkout, tree, [f], timeoutMs);
  if (!entries) return null;
  const realCheckout = real(checkout) ?? path.resolve(checkout);
  // the package and the task worktrees may hold or be a workspace repository; the state, the inbox and the agents' homes never
  const roots = forbiddenRoots({ packageRoot: false, worktrees: false });
  const files: Record<string, string> = {};
  for (const e of entries) {
    if (e.type !== 'blob' || !(e.path === f || e.path.startsWith(f + '/'))) continue;
    if (readable(checkout, realCheckout, roots, e.mode, e.path)) files[e.path] = e.object;
  }
  const names = Object.keys(files).sort();
  return { hash: sha256(names.map((n) => `${n} ${files[n]}`).join('\n')), files, count: names.length, names };
}

/** The tree as a bundle or note records it (no blob map above MAP_MAX files). */
export function treeRecord(t: AreaTree): TreeRecord {
  return { hash: t.hash, files: t.count, map: t.count <= MAP_MAX ? { ...t.files } : null, names: t.names.slice(0, NAMES_MAX) };
}

/** The file count a change is due at. */
export function dueAt(files: number): number {
  return Math.max(3, Math.ceil(0.2 * files));
}

/**
 * How far the area moved since `prev` was recorded. `stale(path)` says
 * whether a modified file's cited lines no longer hold (default: no file is
 * cited, so a modified file never counts).
 */
export function treeChange(prev: TreeRecord, cur: AreaTree, stale: (p: string) => boolean = () => false): TreeChange {
  const prevNames = new Set(prev.names);
  const curNames = new Set(cur.names);
  const added = cur.names.filter((n) => !prevNames.has(n));
  const removed = prev.names.filter((n) => !curNames.has(n));
  const contentKnown = !!prev.map && cur.count <= MAP_MAX;
  const modified = contentKnown ? cur.names.filter((n) => prevNames.has(n) && prev.map![n] !== undefined && prev.map![n] !== cur.files[n] && stale(n)) : [];
  const of = prev.files || prev.names.length;
  const changed = added.length + removed.length + modified.length;
  return { changed, ratio: changed / Math.max(1, of), due: changed >= dueAt(of), added, removed, modified, contentKnown, of };
}

/** A predicate for `treeChange`: whether a note cites a line of `p` that is now past the file's end. */
export function staleCites(n: Pick<UnderstandingNote, 'purpose' | 'conventions' | 'traps'>, checkout: string): (p: string) => boolean {
  const lines = new Map<string, number>();
  for (const c of [n.purpose.cites, ...n.conventions.map((x) => x.cites), ...n.traps.map((x) => x.cites)].flat()) {
    const m = /^(.*?):(\d{1,7})$/.exec(c);
    if (m) lines.set(m[1], Math.max(lines.get(m[1]) ?? 0, Number(m[2])));
  }
  return (p) => {
    const want = lines.get(p);
    if (want === undefined) return false;
    try {
      const t = fs.readFileSync(path.join(checkout, p), 'utf8');
      const n = t.length ? t.split('\n').length - (t.endsWith('\n') ? 1 : 0) : 0;
      return want > n;
    } catch {
      return true;
    }
  };
}
