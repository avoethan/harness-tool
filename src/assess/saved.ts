/**
 * The saved assessment with the agent's judgment (D12). `harness assess
 * --import-judgment` stamps `~/.harness/assess/assess.json` with what it
 * describes (`judgment`: bundle id, workspace, setting, agents, includes,
 * a fingerprint of the agent files); `harness propose` and `harness
 * install` always run a fresh, offline assess and keep the saved report
 * instead when the stamp still describes this setup, so the judgment the
 * setup chat imported reaches the install. The fingerprint leaves out every
 * file a manifest owns (owner `generated`): a file the harness wrote since
 * (an area note, a lesson, a self-update) does not make the judgment stale; a
 * file the user or an agent changed does, and the reason names it. A user's
 * file that carries a harness block stays in: propose skips a file whose
 * content left the saved report, so reusing it would drop that file's moves.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentId, AssessReport, Setting } from '../types';
import { readJsonOr } from '../lib/fsx';
import { sha256 } from '../lib/hash';
import { nearestRepoRoot } from '../lib/git';
import { harnessHome } from '../lib/paths';
import { loadManifest, manifestPathFor, pathKey } from '../lifecycle/manifest';

/** A stamp older than this is not reused (the setup is re-read). */
export const STAMP_MAX_DAYS = 30;

export interface SavedAssess {
  report: AssessReport;
  id: string;
  importedAt: string;
  path: string;
  /** Agent files compared (the ones no manifest owns). */
  files: number;
}

export interface SavedAssessSkip {
  /** One plain sentence: why the fresh report is used. */
  skipped: string;
}

/** The paths any manifest (the machine's, the repository's in the personal setting) owns: entries with owner `generated`. */
export function manifestOwned(workspaceRoot?: string | null): Set<string> {
  const out = new Set<string>();
  const repoRoot = workspaceRoot ? nearestRepoRoot(workspaceRoot) : null;
  const manifests = [loadManifest(manifestPathFor('team')), repoRoot ? loadManifest(manifestPathFor('personal', repoRoot)) : null];
  for (const m of manifests) for (const f of m?.files ?? []) if (f.owner === 'generated') out.add(pathKey(f.path));
  return out;
}

function files(report: AssessReport, owned: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of report.files ?? []) if (!owned.has(pathKey(f.path))) out.set(f.path, f.sha256);
  return out;
}

/** sha256 over `path` and `sha256` of every assessed file no manifest owns, sorted by path. */
export function filesFingerprint(report: AssessReport, owned: ReadonlySet<string> = manifestOwned(report.workspaceRoot)): string {
  const lines = [...files(report, owned).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([p, h]) => `${p}\n${h}`);
  return sha256(lines.join('\n'));
}

function sorted(xs: readonly string[] | undefined): string {
  return JSON.stringify([...(xs ?? [])].sort());
}

/** The saved report path (`assess.json` in the output folder, default ~/.harness/assess). */
export function savedAssessPath(outDir?: string): string {
  return path.join(outDir ?? path.join(harnessHome(), 'assess'), 'assess.json');
}

/**
 * The saved report when its stamp still describes the setup of `fresh` (the
 * report the caller just produced with runAssess): same workspace, setting,
 * sorted agents and includes, imported at most 30 days ago, the same agent
 * files outside the manifests. Otherwise `{ skipped }` names the first
 * condition that failed (for the files, the first five that differ).
 */
export function pickAssess(o: { fresh: AssessReport; outDir?: string; freshOnly?: boolean; now?: Date }): SavedAssess | SavedAssessSkip {
  if (o.freshOnly) return { skipped: 'a fresh assessment was asked for (--fresh-assess)' };
  const file = savedAssessPath(o.outDir);
  if (!fs.existsSync(file)) return { skipped: 'no saved assessment yet' };
  const saved = readJsonOr<AssessReport | null>(file, null);
  if (!saved || saved.version !== 1 || !Array.isArray(saved.files)) return { skipped: `${file} is not an assessment the harness can read` };
  const st = saved.judgment;
  if (!st || typeof st.id !== 'string' || !st.id) return { skipped: 'the saved assessment carries no imported judgment' };
  const fresh = o.fresh;
  if (st.workspaceRoot !== fresh.workspaceRoot) return { skipped: `the judgment was made for the workspace ${st.workspaceRoot}, not ${fresh.workspaceRoot ?? '(unknown)'}` };
  if (st.setting !== fresh.setting) return { skipped: `the judgment was made for the ${st.setting} setting, not ${fresh.setting ?? '(unknown)'}` };
  if (sorted(st.agents) !== sorted(fresh.agents as AgentId[] | undefined)) return { skipped: `the judgment was made for the agents ${[...st.agents].sort().join(', ')}, not ${[...(fresh.agents ?? [])].sort().join(', ')}` };
  if (sorted(st.includes) !== sorted(fresh.includes)) return { skipped: 'the judgment was made with other --include folders' };
  const age = ((o.now ?? new Date()).getTime() - Date.parse(st.importedAt)) / 86_400_000;
  if (!(age <= STAMP_MAX_DAYS)) return { skipped: `the judgment was imported ${Number.isFinite(age) ? Math.floor(age) : '?'} days ago (reused for ${STAMP_MAX_DAYS} days at most)` };
  const owned = manifestOwned(fresh.workspaceRoot);
  const a = files(saved, owned);
  const b = files(fresh, owned);
  const differ = [...new Set([...a.keys(), ...b.keys()])].filter((p) => a.get(p) !== b.get(p)).sort();
  if (differ.length) return { skipped: `${differ.length} agent file(s) changed since the judgment: ${differ.slice(0, 5).join(', ')}${differ.length > 5 ? ', ...' : ''}` };
  return { report: saved, id: st.id, importedAt: st.importedAt, path: file, files: b.size };
}

/** The stamp `assess --import-judgment` writes into the merged report. */
export function judgmentStamp(report: AssessReport, id: string, now: Date = new Date()): NonNullable<AssessReport['judgment']> {
  return {
    importedAt: now.toISOString(),
    id,
    workspaceRoot: report.workspaceRoot ?? '',
    setting: (report.setting ?? 'team') as Setting,
    agents: [...(report.agents ?? [])].sort(),
    includes: [...(report.includes ?? [])].sort(),
    filesSha256: filesFingerprint(report),
  };
}
