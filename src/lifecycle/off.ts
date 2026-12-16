/**
 * `harness off` and `harness on`: take the harness out of the agents for a
 * while (to show the plain agent, say) and put it back exactly as it was.
 *
 * off: for every path the manifest owns, a copy of the file as it is now (or
 * a note that there is none) goes to <harness home>/off/<setting>/files/, the
 * record is written, and only then is each path put back the way it was
 * before the harness:
 *   - a settings file the harness edited: when it is exactly what the harness
 *     wrote, the copy from before the harness (or nothing, when the harness
 *     created it); otherwise the harness's entries are taken out
 *     (`reverseEdit`) and everything else in it stays;
 *   - any other file: the copy from before the harness (its backup), or
 *     nothing when there was none before. Edits made to it since the install
 *     are in the copy and come back with `harness on`.
 * The manifest, the backups and the plan records are left alone: the install
 * itself does not change, only what the agents load. While off, every
 * lifecycle write (install, apply, self-update, undo, uninstall) refuses
 * (offRefusal in offstate.ts).
 *
 * on: every path gets its copy back. A path nobody touched while off gets it
 * byte for byte; a settings file that changed meanwhile gets its copy with
 * what was added in the meantime kept (unionJson); any other file that
 * changed gets its copy, and the version from while off is kept in the
 * record's folder. The folder then moves to off/done/, so the copies stay.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Manifest, ManifestFile, Setting, SettingsEdit } from '../types';
import { ensureDir, exists, isDir, removeFile, writeJson } from '../lib/fsx';
import { sha256 } from '../lib/hash';
import { parseJsonc, unionJson } from '../lib/jsonc';
import { instrument } from '../lib/log';
import { harnessHome } from '../lib/paths';
import { scanHiddenUnicode } from '../lib/unicode';
import { harnessVersion } from '../cli';
import { findEntry, loadManifest, manifestPathFor, ownedPaths, samePath } from './manifest';
import { loadOffRecord, offDir, offRecordPath, type OffEntry, type OffRecord } from './offstate';
import { removeEmptyDirs, reverseEdit } from './undo';

function readBytes(p: string): Buffer | null {
  try {
    return fs.readFileSync(p);
  } catch {
    return null;
  }
}

const shaOf = (b: Buffer | null): string | null => (b === null ? null : sha256(b));

/** Write bytes through a temp file and check they landed. */
function writeBytes(p: string, b: Buffer): void {
  ensureDir(path.dirname(p));
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, b);
  try {
    fs.renameSync(tmp, p);
  } catch (e) {
    removeFile(tmp); // no stray temporary file beside the agent's own (a program holding the file, on Windows)
    throw e;
  }
  if (shaOf(readBytes(p)) !== sha256(b)) throw new Error(`${p} did not land intact`);
}

/** Put a path to the given bytes, or take it away (null). */
function putPath(p: string, b: Buffer | null): void {
  if (b === null) {
    removeFile(p);
    if (exists(p)) throw new Error(`${p} could not be removed`);
  } else writeBytes(p, b);
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const jsonText = (v: unknown): string => JSON.stringify(v, null, 2) + '\n';

// ---------------------------------------------------------------------------
// off
// ---------------------------------------------------------------------------

export interface OffOptions {
  setting: Setting;
  repoRoot: string | null;
  dryRun?: boolean;
  now?: Date;
}

export interface OffResult {
  ok: true;
  /** It was off already: the record from then, and nothing changed. */
  already?: OffRecord;
  dryRun: boolean;
  setting: Setting;
  manifestPath: string;
  dir: string;
  entries: OffEntry[];
  dirsRemoved: string[];
  notes: string[];
}

interface Step {
  entry: OffEntry;
  now: Buffer | null;
  target: Buffer | null;
}

/** What `harness off` leaves at one path, or why it cannot. */
function planPath(p: string, m: Manifest, notes: string[]): { target: Buffer | null; how: OffEntry['how']; settings: boolean } | { problem: string } {
  const cur = readBytes(p);
  const curSha = shaOf(cur);
  const edits: SettingsEdit[] = m.settingsEdits.filter((e) => samePath(e.path, p));
  const entry: ManifestFile | undefined = findEntry(m, p);
  const backup = entry?.backup && exists(entry.backup) ? readBytes(entry.backup) : null;
  const settings = edits.length > 0;

  if (settings && cur !== null) {
    if (entry && entry.afterSha !== '' && curSha === entry.afterSha) {
      // exactly what the harness wrote: the bytes from before it
      if (entry.beforeSha === null) return { target: null, how: 'removed', settings };
      if (backup) return { target: backup, how: 'before', settings };
    }
    let doc: unknown;
    try {
      doc = parseJsonc(cur.toString('utf8'));
    } catch (e) {
      return { problem: `${p}: it cannot be read as JSON (${(e as Error).message}), so the harness's entries cannot be taken out of it` };
    }
    if (!isObj(doc)) return { problem: `${p}: it is not a JSON object, so the harness's entries cannot be taken out of it` };
    for (const e of edits) reverseEdit(doc, e);
    if (entry && entry.beforeSha === null && Object.keys(doc).length === 0) return { target: null, how: 'removed', settings };
    const out = jsonText(doc);
    if (scanHiddenUnicode(out).length) return { problem: `${p}: it carries hidden Unicode, so the harness will not rewrite it` };
    if (out !== cur.toString('utf8')) notes.push(`${p}: the harness's entries are taken out; while it is off, the file is written without comments or its own spacing (\`harness on\` brings the file back as it was)`);
    return { target: Buffer.from(out, 'utf8'), how: 'entries', settings };
  }
  if (!entry) return { target: cur, how: 'as-is', settings };
  if (entry.afterSha === '') {
    // the harness deleted this file (a user file it replaced)
    if (cur !== null) return { target: cur, how: 'as-is', settings };
    if (backup) return { target: backup, how: 'before', settings };
    notes.push(`${p}: the harness had removed it and no copy from before was found; it stays away`);
    return { target: null, how: 'as-is', settings };
  }
  if (entry.beforeSha === null) return { target: null, how: 'removed', settings };
  if (backup) return { target: backup, how: 'before', settings };
  return { problem: `${p}: no copy of it from before the harness was found (${entry.backup ?? 'none was recorded'}), so it cannot be put back the way it was` };
}

export function turnOff(o: OffOptions): OffResult | { ok: false; error: string; problems?: string[] } {
  const dryRun = !!o.dryRun;
  let manifestP: string;
  try {
    manifestP = manifestPathFor(o.setting, o.repoRoot);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  const dir = offDir(o.setting, o.repoRoot);
  const base: OffResult = { ok: true, dryRun, setting: o.setting, manifestPath: manifestP, dir, entries: [], dirsRemoved: [], notes: [] };
  const already = loadOffRecord(o.setting, o.repoRoot);
  if (already) return { ...base, already, entries: already.entries };
  const m = loadManifest(manifestP);
  if (!m) return { ok: false, error: `nothing installed: no manifest at ${manifestP}` };

  // 1. work out every path before anything is written
  const steps: Step[] = [];
  const problems: string[] = [];
  const notes: string[] = [];
  for (const p of ownedPaths(m)) {
    const r = planPath(p, m, notes);
    if ('problem' in r) {
      problems.push(r.problem);
      continue;
    }
    const now = readBytes(p);
    const same = shaOf(now) === shaOf(r.target);
    steps.push({
      entry: { path: p, onSha: shaOf(now), copy: null, offSha: shaOf(r.target), how: same ? 'as-is' : r.how, settings: r.settings },
      now,
      target: r.target,
    });
  }
  if (problems.length) return { ok: false, error: `the harness is still on: ${problems.length} file(s) cannot be put back the way they were before it`, problems };
  if (dryRun) return { ...base, entries: steps.map((s) => s.entry), notes };

  // 2. the copies and the record first, so `harness on` can always put everything back
  const filesDir = path.join(dir, 'files');
  if (isDir(dir)) fs.rmSync(dir, { recursive: true, force: true }); // a half-written folder from an earlier run (no record in it)
  steps.forEach((s, i) => {
    if (s.now === null) return;
    const copy = path.join(filesDir, `${String(i + 1).padStart(3, '0')}-${path.basename(s.entry.path)}`);
    writeBytes(copy, s.now);
    s.entry.copy = copy;
  });
  const record: OffRecord = {
    version: 1,
    setting: o.setting,
    repoRoot: o.repoRoot,
    manifestPath: manifestP,
    offAt: (o.now ?? new Date()).toISOString(),
    harnessVersion: harnessVersion(),
    entries: steps.map((s) => s.entry),
    dirsRemoved: [],
  };
  writeJson(offRecordPath(o.setting, o.repoRoot), record);

  // 3. then each path, the way it was before the harness; when one cannot be written, every path goes back and nothing is off
  const done: Step[] = [];
  try {
    for (const s of steps) {
      if (s.entry.how === 'as-is') continue;
      done.push(s);
      putPath(s.entry.path, s.target);
    }
  } catch (e) {
    const failed = done[done.length - 1]?.entry.path ?? '';
    const stuck: string[] = [];
    for (const s of done) {
      try {
        if (shaOf(readBytes(s.entry.path)) !== s.entry.onSha) putPath(s.entry.path, s.now);
      } catch {
        stuck.push(s.entry.path);
      }
    }
    if (stuck.length) return { ok: false, error: `${failed} could not be changed (${(e as Error).message}), and ${stuck.length} file(s) could not be put back either: ${stuck.join(', ')}. Run \`harness on\` to put everything back` };
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: false, error: `${failed} could not be changed (${(e as Error).message}). Everything was put back, and the harness is still on. Close what uses that file (Devin, an editor) and run \`harness off\` again` };
  }
  record.dirsRemoved = removeEmptyDirs(m.createdDirs ?? [], false);
  writeJson(offRecordPath(o.setting, o.repoRoot), record);
  instrument({ event: 'lifecycle.off', ids: { setting: o.setting }, counts: { paths: steps.length, changed: steps.filter((s) => s.entry.how !== 'as-is').length } });
  return { ...base, entries: record.entries, dirsRemoved: record.dirsRemoved, notes };
}

// ---------------------------------------------------------------------------
// on
// ---------------------------------------------------------------------------

export interface OnOptions {
  setting: Setting;
  repoRoot: string | null;
  dryRun?: boolean;
  /** Put back what can be put back even when a copy is damaged (that path is left as it is). */
  force?: boolean;
  now?: Date;
}

export interface OnResult {
  ok: true;
  /** It was not off: nothing to do. */
  notOff?: boolean;
  dryRun: boolean;
  setting: Setting;
  /** Paths given back their copy byte for byte (or taken away again when there was none). */
  restored: string[];
  /** Settings files that changed while off: the copy, with what was added meanwhile kept. */
  merged: string[];
  /** Other files that changed while off: the copy is back; the version from while off is kept here. */
  keptAside: Array<{ path: string; kept: string }>;
  /** Paths whose copy is not what was copied (left as they are; only with force). */
  damaged: string[];
  /** Where the record and the copies went. */
  doneDir: string | null;
  offAt?: string;
  notes: string[];
}

export function turnOn(o: OnOptions): OnResult | { ok: false; error: string; damaged?: string[] } {
  const dryRun = !!o.dryRun;
  const res: OnResult = { ok: true, dryRun, setting: o.setting, restored: [], merged: [], keptAside: [], damaged: [], doneDir: null, notes: [] };
  const rec = loadOffRecord(o.setting, o.repoRoot);
  if (!rec) return { ...res, notOff: true };
  res.offAt = rec.offAt;
  const dir = offDir(o.setting, o.repoRoot);

  // 1. every copy must still be what was copied
  const copies = new Map<string, Buffer | null>();
  for (const e of rec.entries) {
    const b = e.copy ? readBytes(e.copy) : null;
    if (shaOf(b) !== e.onSha) res.damaged.push(e.path);
    else copies.set(e.path, b);
  }
  if (res.damaged.length && !o.force) {
    return {
      ok: false,
      error: `the harness is still off: the copy of ${res.damaged.length} file(s) in ${path.join(dir, 'files')} is not what \`harness off\` copied. \`harness on --force\` puts back everything else and leaves those files as they are`,
      damaged: res.damaged,
    };
  }

  // 2. each path; a path that is back already (an earlier `harness on` that stopped part way) is left alone
  const aside = path.join(dir, 'changed-while-off');
  for (const [i, e] of rec.entries.entries()) {
    if (!copies.has(e.path)) continue;
    const copy = copies.get(e.path)!;
    const cur = readBytes(e.path);
    if (shaOf(cur) === e.onSha) {
      res.restored.push(e.path);
      continue;
    }
    try {
      putBack(e, path.join(aside, `${String(i + 1).padStart(3, '0')}-${path.basename(e.path)}`), copy, cur, dryRun, res);
    } catch (err) {
      return { ok: false, error: `${e.path} could not be put back (${(err as Error).message}). The harness is still off; what was put back stays. Close what uses that file (Devin, an editor) and run \`harness on\` again` };
    }
  }
  if (dryRun) return res;

  // 3. the record and the copies move aside; the harness is on
  const stamp = (o.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
  const doneDir = path.join(harnessHome(), 'off', 'done', `${path.basename(dir)}-${stamp}`);
  ensureDir(path.dirname(doneDir));
  fs.renameSync(dir, doneDir);
  res.doneDir = doneDir;
  res.keptAside = res.keptAside.map((k) => ({ path: k.path, kept: path.join(doneDir, path.relative(dir, k.kept)) }));
  instrument({ event: 'lifecycle.on', ids: { setting: o.setting }, counts: { restored: res.restored.length, merged: res.merged.length, keptAside: res.keptAside.length, damaged: res.damaged.length } });
  return res;
}

/** Give one path its copy back; `keep` is where a version changed while off goes. */
function putBack(e: OffEntry, keep: string, copy: Buffer | null, cur: Buffer | null, dryRun: boolean, res: OnResult): void {
  if (shaOf(cur) === e.offSha) {
    // nobody touched it while off
    if (!dryRun) putPath(e.path, copy);
    res.restored.push(e.path);
    return;
  }
  if (e.settings && copy !== null && cur !== null) {
    let merged: unknown = null;
    try {
      const a = parseJsonc(copy.toString('utf8'));
      const b = parseJsonc(cur.toString('utf8'));
      if (isObj(a) && isObj(b)) merged = unionJson(a, b);
    } catch {
      merged = null;
    }
    if (merged !== null) {
      const out = jsonText(merged);
      if (!scanHiddenUnicode(out).length) {
        if (!dryRun) writeBytes(e.path, Buffer.from(out, 'utf8'));
        res.merged.push(e.path);
        return;
      }
    }
  }
  if (cur !== null) {
    if (!dryRun) writeBytes(keep, cur);
    res.keptAside.push({ path: e.path, kept: keep });
  } else res.restored.push(e.path);
  if (!dryRun) putPath(e.path, copy);
}
