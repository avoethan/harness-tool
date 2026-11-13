/**
 * The GitHub token: where it is kept and how every caller gets it
 * (`harness github status`, `harness reviews fetch`, the learning loop,
 * `harness pr open`). See src/github/README.md.
 *
 * `harness github token set` (the user's command; the guard denies it to
 * every agent) keeps the token in `~/secrets/github.json` under the harness
 * home as `{ host, token, savedAt }`, mode 0600 in a 0700 folder. The guard
 * treats that folder as secret, so agents can neither read nor write it, and
 * the token never enters the environment the agents' commands inherit. A
 * kept token is for one host and is used for that host only.
 *
 * A token in the environment still works and wins over the kept one, with
 * one warning line: `GITHUB_TOKEN` or `GH_TOKEN` for github.com,
 * `GH_ENTERPRISE_TOKEN` or `GITHUB_ENTERPRISE_TOKEN` for any other host (the
 * names the `gh` CLI uses). For github.com `gh auth token` is asked last, as
 * before. The token is never printed, logged or put in an event.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { run } from '../lib/exec';
import { harnessHome } from '../lib/paths';
import type { GithubHost } from './api';

export interface GithubCredentials {
  /** The host the token is for, as `GithubHost.host` spells it. */
  host: string;
  token: string;
  /** ISO time of `harness github token set`. */
  savedAt: string;
}

export function githubCredentialsPath(): string {
  return path.join(harnessHome(), 'secrets', 'github.json');
}

export function loadGithubCredentials(): GithubCredentials | null {
  try {
    const j = JSON.parse(fs.readFileSync(githubCredentialsPath(), 'utf8')) as { host?: unknown; token?: unknown; savedAt?: unknown };
    if (typeof j.token !== 'string' || !j.token.trim() || typeof j.host !== 'string' || !j.host.trim()) return null;
    return { host: j.host.trim().toLowerCase(), token: j.token.trim(), savedAt: typeof j.savedAt === 'string' ? j.savedAt : '' };
  } catch {
    return null;
  }
}

export function saveGithubCredentials(c: { host: string; token: string }, now: Date = new Date()): string {
  const p = githubCredentialsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  fs.writeFileSync(p, JSON.stringify({ host: c.host.toLowerCase(), token: c.token, savedAt: now.toISOString() }) + '\n', { mode: 0o600 });
  try {
    // the mode above applies only to a new file; a file that was there keeps its own
    fs.chmodSync(p, 0o600);
  } catch {
    /* a file system without modes */
  }
  return p;
}

export function clearGithubCredentials(): boolean {
  try {
    fs.rmSync(githubCredentialsPath());
    return true;
  } catch {
    return false;
  }
}

/** The environment variables that carry a token for `host`, in the order they are read. */
export function githubTokenEnvNames(host: GithubHost): string[] {
  return host.enterprise ? ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'] : ['GITHUB_TOKEN', 'GH_TOKEN'];
}

export type TokenRunner = () => { code: number | null; stdout: string };
const ghAuthToken: TokenRunner = () => {
  const r = run('gh', ['auth', 'token'], { timeoutMs: 10000 });
  return { code: r.code, stdout: r.stdout };
};

/** The github.com token as before the token store: `GITHUB_TOKEN` or `GH_TOKEN`, else `gh auth token`. */
export function resolveToken(env: NodeJS.ProcessEnv = process.env, gh: TokenRunner = ghAuthToken): { token: string; source: 'env' | 'gh' } | null {
  const fromEnv = (env.GITHUB_TOKEN || env.GH_TOKEN || '').trim();
  if (fromEnv) return { token: fromEnv, source: 'env' };
  try {
    const r = gh();
    const t = r.code === 0 ? r.stdout.trim() : '';
    if (t && !/\s/.test(t)) return { token: t, source: 'gh' };
  } catch {
    /* gh absent */
  }
  return null;
}

export interface ResolvedGithubToken {
  token: string;
  /** `env`: an environment variable; `stored`: `harness github token set`; `gh`: `gh auth token` (github.com only). */
  source: 'env' | 'stored' | 'gh';
  /** The variable's name when `source` is `env`. */
  envName?: string;
}

let warnedEnvWins = false;

/**
 * The token for `host`, or null when there is none: the host's environment
 * variable first (it wins over a kept token, with one warning line on
 * stderr), then the token `harness github token set` keeps for this very
 * host, then, for github.com only, `gh auth token`. A token kept for another
 * host is never returned.
 */
export function resolveGithubToken(host: GithubHost, env: NodeJS.ProcessEnv = process.env, o: { gh?: TokenRunner } = {}): ResolvedGithubToken | null {
  const kept = loadGithubCredentials();
  const stored = kept && kept.host === host.host ? kept.token : '';
  for (const name of githubTokenEnvNames(host)) {
    const v = (env[name] || '').trim();
    if (!v) continue;
    if (stored && !warnedEnvWins) {
      warnedEnvWins = true;
      process.stderr.write(`warning: the GitHub token comes from the environment variable ${name}, which every agent command inherits, and it wins over the token \`harness github token set\` keeps; remove the variable to use the kept one.\n`);
    }
    return { token: v, source: 'env', envName: name };
  }
  if (stored) return { token: stored, source: 'stored' };
  if (host.enterprise) return null;
  const legacy = resolveToken({}, o.gh);
  return legacy ? { token: legacy.token, source: 'gh' } : null;
}
