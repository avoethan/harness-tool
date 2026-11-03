/**
 * Area understanding notes on disk (~/.harness/understanding/<repoId>/<area>.json,
 * `UnderstandingNote` in src/types.ts): read with their shape checked (a note
 * carrying hidden Unicode is not read), written atomically, and the views
 * the renderer, the hook and the end-of-ticket cycle read.
 *
 * A note is current while it is neither expired nor reverted. `rendered`
 * holds the files the last apply wrote for it; it is changed only after an
 * apply, so `appliedNotes()` (current notes, plus expired or reverted ones
 * whose files are still on disk) is what the files on disk show, the state
 * the agent applier renders "without the item" from.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { UnderstandingNote } from '../types';
import { readJsonOr, writeJson } from '../lib/fsx';
import { harnessHome } from '../lib/paths';
import { hasHiddenUnicode } from '../lib/unicode';

/** Repository ids and area slugs as they name folders and files. */
const ID_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;

export function understandingDir(): string {
  return path.join(harnessHome(), 'understanding');
}

/** `<repoId>/<area>`: how a note is named in provenance, the cycle and the digest. */
export function noteKey(n: Pick<UnderstandingNote, 'repoId' | 'area'>): string {
  return `${n.repoId}/${n.area}`;
}

/** `<repoId>/<area>` (an `understanding ` prefix is allowed) split, or null when it is not a key. */
export function parseKey(key: string): { repoId: string; area: string } | null {
  const m = /^(?:understanding:?\s*)?([^/\s]+)\/([^/\s]+)$/.exec(key.trim());
  if (!m || !ID_RE.test(m[1]) || !ID_RE.test(m[2])) return null;
  return { repoId: m[1], area: m[2] };
}

export function notePath(repoId: string, area: string): string {
  if (!ID_RE.test(repoId) || !ID_RE.test(area)) throw new Error(`"${repoId}/${area}" is not an area note key`);
  return path.join(understandingDir(), repoId, `${area}.json`);
}

function strings(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/** The shape a stored note must have; anything else is not read. */
function validNote(n: unknown): n is UnderstandingNote {
  if (!n || typeof n !== 'object') return false;
  const o = n as UnderstandingNote;
  const str = (x: unknown) => typeof x === 'string';
  return (
    o.version === 1 &&
    [o.repoId, o.repoName, o.repoPath, o.repoRelPath, o.folder, o.area, o.bundleId, o.firstImportedAt, o.importedAt, o.updatedAt, o.expiresAt].every(str) &&
    ID_RE.test(o.repoId) &&
    ID_RE.test(o.area) &&
    !!o.tree && str(o.tree.hash) && strings(o.tree.names) &&
    !!o.purpose && str(o.purpose.text) && strings(o.purpose.cites) &&
    Array.isArray(o.conventions) && o.conventions.every((c) => c && str(c.statement) && strings(c.cites)) &&
    Array.isArray(o.traps) && o.traps.every((c) => c && str(c.statement) && strings(c.cites)) &&
    strings(o.rendered) &&
    Array.isArray(o.history)
  );
}

export function loadNote(repoId: string, area: string): UnderstandingNote | null {
  let file: string;
  try {
    file = notePath(repoId, area);
  } catch {
    return null;
  }
  return readNoteFile(file);
}

function readNoteFile(file: string): UnderstandingNote | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  if (hasHiddenUnicode(text)) return null;
  const n = readJsonOr<unknown>(file, null);
  return validNote(n) ? n : null;
}

export function saveNote(n: UnderstandingNote): void {
  writeJson(notePath(n.repoId, n.area), n);
}

export function noteByKey(key: string): UnderstandingNote | null {
  const k = parseKey(key);
  return k ? loadNote(k.repoId, k.area) : null;
}

/** True when any note is stored (a cheap first check for the edit hook). */
export function hasNotes(): boolean {
  try {
    return fs.readdirSync(understandingDir(), { withFileTypes: true }).some((d) => d.isDirectory() && ID_RE.test(d.name));
  } catch {
    return false;
  }
}

/** Every stored note, by repository then folder. */
export function listNotes(): UnderstandingNote[] {
  const out: UnderstandingNote[] = [];
  let repos: fs.Dirent[];
  try {
    repos = fs.readdirSync(understandingDir(), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const r of repos) {
    if (!r.isDirectory() || !ID_RE.test(r.name)) continue;
    let files: string[];
    try {
      files = fs.readdirSync(path.join(understandingDir(), r.name));
    } catch {
      continue;
    }
    for (const f of files) {
      if (!/^[a-z0-9][a-z0-9-]{0,80}\.json$/.test(f)) continue;
      const n = readNoteFile(path.join(understandingDir(), r.name, f));
      if (n && n.repoId === r.name && `${n.area}.json` === f) out.push(n);
    }
  }
  return out.sort((a, b) => (a.repoId === b.repoId ? (a.folder < b.folder ? -1 : 1) : a.repoId < b.repoId ? -1 : 1));
}

export function isCurrent(n: UnderstandingNote): boolean {
  return !n.expiredAt && !n.revertedAt;
}

/** Notes that are neither expired nor reverted. */
export function currentNotes(): UnderstandingNote[] {
  return listNotes().filter(isCurrent);
}

/** What the files on disk show: the current notes, and expired or reverted ones whose files were not removed yet. */
export function appliedNotes(): UnderstandingNote[] {
  return listNotes().filter((n) => isCurrent(n) || n.rendered.length > 0);
}

/** The current notes of one repository (keyed by its main worktree's id). */
export function notesForRepo(repoId: string): UnderstandingNote[] {
  if (!ID_RE.test(repoId)) return [];
  return currentNotes().filter((n) => n.repoId === repoId);
}

/** The note whose folder holds `relPath` (the deepest one), or null. */
export function noteFor(notes: UnderstandingNote[], relPath: string): UnderstandingNote | null {
  const rel = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  let best: UnderstandingNote | null = null;
  for (const n of notes) {
    if (!(rel + '/').startsWith(n.folder + '/')) continue;
    if (!best || n.folder.length > best.folder.length) best = n;
  }
  return best;
}
