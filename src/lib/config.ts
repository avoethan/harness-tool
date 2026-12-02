import { readJsonOr, writeJson } from './fsx';
import { configPath } from './paths';
import { hashJson } from './hash';
import { DEFAULT_CAPS, type HarnessConfig } from '../types';

export function defaultConfig(partial: Partial<HarnessConfig> = {}): HarnessConfig {
  const now = new Date().toISOString();
  return {
    version: 1,
    setting: 'team',
    agents: ['devin', 'claude', 'codex'],
    workspaceRoot: process.cwd(),
    repos: [],
    db: { allowlist: [] },
    mcp: { allowedServers: {} },
    caps: { ...DEFAULT_CAPS },
    include: [],
    reviews: { source: 'none' },
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
}

export function loadConfig(): HarnessConfig | null {
  const c = readJsonOr<HarnessConfig | null>(configPath(), null);
  return c && c.version === 1 ? c : null;
}

export function saveConfig(c: HarnessConfig): void {
  c.updatedAt = new Date().toISOString();
  writeJson(configPath(), c);
}

/**
 * Why a value cannot be `verify.installCommand`, else null. It is one command
 * with its arguments, as the agent will type it: words of plain characters
 * separated by single spaces, at least two of them (a bare program name would
 * allow every subcommand), no shell operator, quote, variable, glob or line
 * break. The value becomes an allow rule and a command the agent is told to
 * run, so every reader checks it again (`installArgv`).
 */
export function installCommandProblem(value: unknown): string | null {
  const example = 'for example: npm ci --legacy-peer-deps';
  if (typeof value !== 'string') return `verify.installCommand must be one install command as text, ${example}`;
  if (value.length > 200) return `verify.installCommand is longer than 200 characters; write one install command, ${example}`;
  if (!/^[A-Za-z0-9@._\/:=,+-]+( [A-Za-z0-9@._\/:=,+-]+)+$/.test(value)) {
    return `verify.installCommand must be one command with its arguments, separated by single spaces, with no shell operators, quotes, variables, backslashes or line breaks (no ; & | < > $ \` " ' ( ) * ? \\), ${example}`;
  }
  // The value becomes an allow rule, so it must be an install and nothing else: a package manager by its bare
  // name (no folder in front, so nothing else can be put under that name) followed by its install verb.
  const [prog, verb] = value.split(' ');
  const manager = prog.toLowerCase().replace(/\.(?:cmd|exe|bat)$/, '');
  const verbs = INSTALLERS[manager];
  if (!verbs || !verbs.test(verb ?? '')) {
    return `verify.installCommand must be a package manager's install command, written without a folder in front: ${Object.entries(INSTALLER_WORDS).map(([m, v]) => `${m} ${v}`).join(', ')} (with its options), ${example}`;
  }
  return null;
}

const INSTALLER_WORDS: Record<string, string> = { npm: 'ci|install', pnpm: 'install', yarn: 'install', bun: 'install', dotnet: 'restore', pip: 'install', poetry: 'install', bundle: 'install', composer: 'install' };
const INSTALLERS: Record<string, RegExp> = Object.fromEntries([...Object.entries(INSTALLER_WORDS).map(([m, v]) => [m, new RegExp(`^(?:${v}${m === 'npm' || m === 'pnpm' || m === 'bun' ? '|i' : ''})$`)]), ['pip3', /^install$/]]);

/** The machine's install command as argv, or null when unset or not valid (a hand-edited config is not trusted). */
export function installArgv(c: Pick<HarnessConfig, 'verify'> | null | undefined): string[] | null {
  const v = c?.verify?.installCommand;
  return v !== undefined && installCommandProblem(v) === null ? v.split(' ') : null;
}

/**
 * `verify.installCommand` is the machine's alone: a repository's own
 * `.harness/config.json` never supplies it, because it becomes an allow rule
 * and a command the agent is told to run. Applied wherever a repository
 * config is laid over the machine config.
 */
export function keepMachineInstall(merged: HarnessConfig, machine: HarnessConfig | null): HarnessConfig {
  const own = machine?.verify?.installCommand;
  if (merged.verify?.installCommand === own) return merged;
  const verify = { ...(merged.verify ?? {}) };
  if (own === undefined) delete verify.installCommand;
  else verify.installCommand = own;
  return { ...merged, verify };
}

/**
 * Why a value cannot be `worktrees.dir`, else null. The folder becomes one every agent may write in (an allow
 * rule, a Codex writable root), so it is an absolute folder that is not inside the harness home, not the home
 * folder or a folder above it, and not a configured repository or the workspace, nor a folder above or inside
 * one. Checked when the setting is set and again every time it is read (a hand-edited config is not trusted).
 */
export function worktreesDirProblem(v: unknown, c?: Partial<Pick<HarnessConfig, 'repos' | 'workspaceRoot'>> | null): string | null {
  const example = process.platform === 'win32' ? 'C:\\work\\copies' : '/home/you/copies';
  if (typeof v !== 'string' || !v.trim() || /[\r\n\0]/.test(v) || v.length > 400) return `worktrees.dir must be a folder path on one line, for example ${example}`;
  if (!path.isAbsolute(v)) return `worktrees.dir must be an absolute path, for example ${example}`;
  const dir = path.resolve(v);
  if (subPath(harnessHome(), dir)) return 'worktrees.dir must be outside the harness home: agents work in the copies made there, and they cannot write under the harness home';
  if (subPath(dir, userHome())) return `worktrees.dir must not be your home folder or a folder above it: every agent may write anywhere in that folder; name a folder of its own, for example ${example}`;
  const places = [...(c?.repos ?? []).map((r) => r?.path), c?.workspaceRoot].filter((p): p is string => typeof p === 'string' && path.isAbsolute(p));
  for (const p of places) {
    if (subPath(dir, p)) return `worktrees.dir must not be ${path.resolve(p)} or a folder above it: every agent may write anywhere in that folder; name a folder of its own, for example ${example}`;
  }
  for (const r of c?.repos ?? []) if (r && typeof r.path === 'string' && path.isAbsolute(r.path) && subPath(r.path, dir)) return `worktrees.dir must not be inside the repository ${path.resolve(r.path)}: the copies would be files of that repository`;
  return null;
}

/** The local files a new working copy gets when `worktrees.copyFiles` is unset. */
export const DEFAULT_COPY_FILES: readonly string[] = ['.env', '.env.*'];

/**
 * Why a value cannot be `worktrees.copyFiles`, else null: a list of at most 20 plain file-name patterns
 * (letters, digits, `.`, `_`, `-`, `*`, `?`), never a path: no slash, no `..`.
 */
export function copyFilesProblem(v: unknown): string | null {
  const how = 'worktrees.copyFiles must be a JSON list of file-name patterns without folders, for example [".env", ".env.*", "local.settings.json"] ([] copies nothing)';
  if (!Array.isArray(v) || v.length > 20) return how;
  for (const p of v) {
    if (typeof p !== 'string' || !/^[A-Za-z0-9._*?-]{1,80}$/.test(p) || p.includes('..') || /^[*?.]*$/.test(p)) return `${how}; ${JSON.stringify(p)} is not one (no slashes, no "..", not a pattern that matches every file)`;
  }
  return null;
}

/** The hash the guard checks before trusting the DB allowlist. */
export function allowlistHash(c: HarnessConfig): string {
  return hashJson(c.db.allowlist);
}

import * as path from 'node:path';
import { nearestRepoRoot } from './git';
import { sha256 } from './hash';
import { harnessHome, slug, subPath, userHome } from './paths';

/** Personal-setting config file committed in a repo. */
export function repoConfigPath(repoRoot: string): string {
  return path.join(repoRoot, '.harness', 'config.json');
}

export interface ResolvedConfig {
  config: HarnessConfig;
  /** Where the overlay came from, if any. */
  repoRoot: string | null;
  source: 'machine' | 'repo+machine' | 'default';
}

/**
 * Effective config for a working directory: the machine config overlaid with
 * `<repoRoot>/.harness/config.json` when the nearest git root carries one.
 * DB allowlist, MCP allowlist, caps and `verify.installCommand` always come
 * from the machine config.
 */
export function resolveConfig(cwd: string = process.cwd()): ResolvedConfig {
  const machine = loadConfig();
  const repoRoot = nearestRepoRoot(cwd);
  const overlay = repoRoot ? readJsonOr<Partial<HarnessConfig> | null>(repoConfigPath(repoRoot), null) : null;
  if (!machine && !overlay) return { config: defaultConfig({ workspaceRoot: repoRoot ?? cwd }), repoRoot, source: 'default' };
  const base = machine ?? defaultConfig({ workspaceRoot: repoRoot ?? cwd });
  if (!overlay) return { config: base, repoRoot, source: 'machine' };
  const merged: HarnessConfig = {
    ...base,
    ...overlay,
    version: 1,
    db: base.db,
    mcp: base.mcp,
    caps: base.caps,
    workspaceRoot: overlay.workspaceRoot ?? repoRoot ?? base.workspaceRoot,
  };
  return { config: keepMachineInstall(merged, machine), repoRoot, source: 'repo+machine' };
}

/** Stable repo id: slug of the folder name plus a short hash of the absolute path. */
export function repoIdFor(repoPath: string): string {
  const abs = path.resolve(repoPath);
  return `${slug(path.basename(abs))}-${sha256(abs.replace(/\\/g, '/').toLowerCase()).slice(0, 6)}`;
}
