/**
 * Where `harness off` keeps its record, and the refusal the lifecycle gives
 * while the harness is off (src/lifecycle/off.ts). Kept apart from off.ts so
 * apply.ts and undo.ts can ask "is it off?" without importing the off logic.
 *
 *   team setting      <harness home>/off/team/record.json
 *   personal setting  <harness home>/off/personal-<hash of the repository root>/record.json
 *
 * The copies of the files sit beside the record in files/.
 */
import * as path from 'node:path';
import type { Setting } from '../types';
import { isFile, readJsonOr } from '../lib/fsx';
import { sha256 } from '../lib/hash';
import { nearestRepoRoot } from '../lib/git';
import { harnessHome, manifestPath } from '../lib/paths';
import { manifestPathFor, pathKey, samePath } from './manifest';

/** One path the manifest owns, as `harness off` found it and left it. */
export interface OffEntry {
  path: string;
  /** sha256 of the file when the harness was turned off; null when there was none. */
  onSha: string | null;
  /** The copy of that file (under files/), or null when there was none. */
  copy: string | null;
  /** sha256 of what `harness off` left at the path; null when it left nothing there. */
  offSha: string | null;
  /**
   * before   the file as it was before the harness (its backup copy)
   * removed  the harness created the file, so it is taken away
   * entries  a settings file: the harness's entries taken out, the rest kept
   * as-is    nothing to change (already as before the harness)
   */
  how: 'before' | 'removed' | 'entries' | 'as-is';
  /** A settings file the harness edited (merged JSON), so `harness on` can merge what changed while off. */
  settings: boolean;
}

export interface OffRecord {
  version: 1;
  setting: Setting;
  repoRoot: string | null;
  manifestPath: string;
  offAt: string;
  harnessVersion: string;
  entries: OffEntry[];
  /** Empty folders the install had created and `harness off` removed. */
  dirsRemoved: string[];
}

/** The folder of the off record for a setting. */
export function offDir(setting: Setting, repoRoot?: string | null): string {
  const key = setting === 'personal' && repoRoot ? `personal-${sha256(pathKey(repoRoot)).slice(0, 12)}` : 'team';
  return path.join(harnessHome(), 'off', key);
}

export function offRecordPath(setting: Setting, repoRoot?: string | null): string {
  return path.join(offDir(setting, repoRoot), 'record.json');
}

export function loadOffRecord(setting: Setting, repoRoot?: string | null): OffRecord | null {
  const r = readJsonOr<OffRecord | null>(offRecordPath(setting, repoRoot), null);
  if (!r || r.version !== 1 || !Array.isArray(r.entries)) return null;
  return r;
}

/** The off record that belongs to a manifest (the machine manifest, or a repository's). */
export function offRecordForManifest(manifestP: string): OffRecord | null {
  if (samePath(manifestP, manifestPath())) return loadOffRecord('team', null);
  return loadOffRecord('personal', path.dirname(path.dirname(manifestP)));
}

/** When the harness was turned off, for messages (UTC, to the minute). */
export function offSince(r: OffRecord): string {
  return `${r.offAt.slice(0, 16).replace('T', ' ')} UTC`;
}

/** Why a lifecycle write must wait while the harness is off; null when it is on. */
export function offRefusal(manifestP: string): string | null {
  const r = offRecordForManifest(manifestP);
  return r ? `the harness is off (since ${offSince(r)}, \`harness off\`): turn it back on first with \`harness on\`` : null;
}

/**
 * Which install a command run here means, the way `harness uninstall` picks
 * it: --setting and --repo when given; otherwise the personal setting when
 * the current folder lies in a repository with its own manifest, else team.
 */
export function locateInstall(settingFlag: string | undefined, repoFlag: string | undefined, cwd = process.cwd()): { setting: Setting; repoRoot: string | null } | { error: string } {
  if (settingFlag && settingFlag !== 'team' && settingFlag !== 'personal') return { error: '--setting must be team or personal' };
  let repoRoot: string | null = repoFlag ? path.resolve(repoFlag) : null;
  let setting: Setting;
  if (settingFlag) setting = settingFlag as Setting;
  else if (repoRoot) setting = 'personal';
  else {
    const near = nearestRepoRoot(cwd);
    setting = near && isFile(manifestPathFor('personal', near)) ? 'personal' : 'team';
    if (setting === 'personal') repoRoot = near;
  }
  if (setting === 'personal' && !repoRoot) repoRoot = nearestRepoRoot(cwd);
  if (setting === 'personal' && !repoRoot) return { error: 'personal setting: run inside the repository or pass --repo <path>' };
  return { setting, repoRoot: setting === 'personal' ? repoRoot : null };
}
