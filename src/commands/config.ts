/**
 * `harness config get [key] [--json]`
 * `harness config set <key> <value> [--from-install]`
 *
 * Reads and changes the machine config (~/.harness/config.json). Dotted keys
 * (`caps.turns`, `reviews.source`); values are parsed as JSON when they are
 * valid JSON, else taken as strings.
 *
 * Self-protection (DESIGN §2.10): `set` runs only from an interactive
 * terminal (stdin and stdout both TTYs). The installer passes
 * `--from-install` because it runs `config set` from a script; nothing else
 * should. An agent running `harness config set` through a tool call has no
 * TTY, so the guard denies it by design; the guard builder may additionally
 * deny the literal command `harness config set` and `--from-install` in
 * agent commands. The database allowlist is never set here: use
 * `harness db mark`, which keeps the marked hash in step.
 */
import * as path from 'node:path';
import type { CommandMeta } from '../cli';
import { ALL_AGENTS, type AgentId, type HarnessConfig } from '../types';
import { flagBool, parseArgv } from '../lib/argv';
import { copyFilesProblem, defaultConfig, installCommandProblem, loadConfig, saveConfig, worktreesDirProblem } from '../lib/config';
import { isSecretPath } from '../lib/redact';
import { getPath, setPath } from '../lib/jsonc';
import { instrument } from '../lib/log';
import { configPath } from '../lib/paths';
import { isInteractive } from '../lib/prompt';
import { resignIntegrity } from '../lifecycle/manifest';
import { checkGithubBaseUrl } from '../github/api';

export const meta: CommandMeta = {
  name: 'config',
  summary: 'Read or change harness settings from an interactive terminal',
  usage: 'harness config get [key] [--json] | harness config set <key> <value> [--from-install]',
  examples: ['harness config get', 'harness config get caps.turns', 'harness config set setting personal', 'harness config set agents \'["claude","codex"]\''],
};

/** Top-level keys `set` may touch. Everything else is refused. */
export const SETTABLE_TOP = new Set(['setting', 'agents', 'workspaceRoot', 'repos', 'mcp', 'caps', 'include', 'reviews', 'verify', 'jira', 'github', 'intake', 'standards', 'learn', 'worktrees']);

/** Keys of the `standards` and `learn` objects, each with its check (a whole object is checked key by key). */
const NESTED_CHECKS: Record<string, (v: unknown) => string | null> = {
  'standards.rediscoverEvery': (v) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? null : 'standards.rediscoverEvery must be a whole number of tickets, at least 1 (default 1: after every ticket)'),
  'learn.autoApply': (v) => (typeof v === 'boolean' ? null : 'learn.autoApply must be true or false (default true)'),
  'worktrees.mode': (v) => (v === 'auto' || v === 'always' || v === 'never' ? null : 'worktrees.mode must be auto (a separate working copy when the repository folder is busy; the default), always or never'),
  'worktrees.copyFiles': (v) => copyFilesProblem(v),
};

/** Keys that `set` must never write: the DB allowlist has its own command with a hash; the rest is bookkeeping. */
export function refusedKeyReason(key: string): string | null {
  const top = key.split('.')[0];
  if (top === 'db') return 'the database allowlist is set with `harness db mark` (it keeps the marked hash in step); `harness config set` never writes db.*';
  if (top === 'version' || top === 'createdAt' || top === 'updatedAt') return `${top} is maintained by the harness`;
  if (!SETTABLE_TOP.has(top)) return `unknown setting "${top}"; settable keys: ${[...SETTABLE_TOP].join(', ')}`;
  return null;
}

/** The `worktrees.copyFiles` patterns whose files the secrets rail would not deny an agent (the pattern with a letter in place of each wildcard is not a secret name). */
export function unprotectedCopyNames(patterns: readonly string[] | undefined): string[] {
  return (patterns ?? []).filter((p) => typeof p === 'string' && !isSecretPath(p.replace(/[*?]/g, 'x')));
}

export function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Validate and apply one dotted-key change. Returns an error message or null. */
export function setConfigValue(c: HarnessConfig, key: string, value: unknown): string | null {
  const refused = refusedKeyReason(key);
  if (refused) return refused;
  switch (key) {
    case 'setting':
      if (value !== 'team' && value !== 'personal') return 'setting must be "team" or "personal"';
      break;
    case 'agents': {
      const list = typeof value === 'string' ? value.split(',').map((s) => s.trim()).filter(Boolean) : value;
      if (!Array.isArray(list) || !list.length || !list.every((a) => ALL_AGENTS.includes(a as AgentId))) return `agents must be a list from ${ALL_AGENTS.join(', ')}`;
      value = list;
      break;
    }
    case 'workspaceRoot':
      if (typeof value !== 'string' || !path.isAbsolute(value)) return 'workspaceRoot must be an absolute path';
      break;
    case 'reviews.source':
      if (value !== 'github-api' && value !== 'pasted' && value !== 'none') return 'reviews.source must be github-api, pasted or none';
      break;
    case 'intake.unattended':
      if (typeof value !== 'boolean') return 'intake.unattended must be true or false';
      break;
    case 'intake.learn':
      // `on`/`off` as typed; true and false mean the same
      if (value === true) value = 'on';
      if (value === false) value = 'off';
      if (value !== 'on' && value !== 'off') return 'intake.learn must be on (intake remembers your answers and corrections and stops asking the same thing; the default) or off';
      break;
    case 'intake.learnAfter':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 20) return 'intake.learnAfter must be a whole number from 1 to 20: how often the same answer is given before intake uses it without asking (default 2)';
      break;
    case 'worktrees.dir': {
      const bad = worktreesDirProblem(value, c);
      if (bad) return bad;
      break;
    }
    case 'standards.rediscoverEvery':
    case 'worktrees.mode':
    case 'worktrees.copyFiles':
    case 'learn.autoApply': {
      const bad = NESTED_CHECKS[key](value);
      if (bad) return bad;
      break;
    }
    case 'standards':
    case 'worktrees':
    case 'learn': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return `${key} must be a JSON object`;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const check = NESTED_CHECKS[`${key}.${k}`];
        if (key === 'worktrees' && k === 'dir') {
          const badDir = worktreesDirProblem(v, c);
          if (badDir) return badDir;
          continue;
        }
        if (!check && key === 'worktrees') return `unknown setting "worktrees.${k}"; the worktrees settings are worktrees.mode, worktrees.dir and worktrees.copyFiles`;
        const bad = check?.(v);
        if (bad) return bad;
      }
      break;
    }
    case 'jira.baseUrl': {
      let u: URL | null = null;
      try {
        u = typeof value === 'string' ? new URL(value) : null;
      } catch {
        u = null;
      }
      if (!u || u.protocol !== 'https:' || !u.hostname || u.username || u.password || u.search || u.hash) return 'jira.baseUrl must be an https address without credentials, for example https://yourcompany.atlassian.net';
      value = (value as string).replace(/\/+$/, '');
      break;
    }
    // github.* (GithubConfig): the host the GitHub token is sent to, so the address is checked strictly and stored in one spelling.
    case 'github.baseUrl': {
      const c = checkGithubBaseUrl(value);
      if (!c.ok) return c.message;
      value = c.baseUrl;
      break;
    }
    case 'github': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return 'github must be a JSON object';
      const g = value as Record<string, unknown>;
      const unknown = Object.keys(g).find((k) => k !== 'baseUrl');
      if (unknown) return `unknown setting "github.${unknown}"; the only github setting is github.baseUrl`;
      if (g.baseUrl !== undefined) {
        const c = checkGithubBaseUrl(g.baseUrl);
        if (!c.ok) return c.message;
        value = { ...g, baseUrl: c.baseUrl };
      }
      break;
    }
    case 'jira.acceptanceField':
      if (typeof value !== 'string' || !/^customfield_\d{3,9}$/.test(value)) return 'jira.acceptanceField must be a field id such as customfield_10042';
      break;
    case 'jira.filter':
      if (typeof value === 'number' && Number.isInteger(value) && value > 0) value = String(value);
      if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) return 'jira.filter must be a JQL string or a saved filter id, on one line and not empty';
      value = value.trim();
      break;
    case 'jira.project':
      if (typeof value !== 'string' || !/^[A-Z][A-Z0-9_]{1,19}$/.test(value)) return 'jira.project must be a project key such as SHOP (upper case letters and digits)';
      break;
    case 'intake.agentCorrections':
      if (value !== 'allow' && value !== 'prompt' && value !== 'user') return 'intake.agentCorrections must be allow (an agent corrects a check on its own, marked as its own in the brief; the default), prompt (each correction waits for your approval at the agent\'s prompt) or user (only you run harness correct, in a terminal)';
      break;
    case 'jira.agentWrites':
      if (value !== 'prompt' && value !== 'user') return 'jira.agentWrites must be prompt (an agent may send a Jira write once you approve it at its prompt; the default) or user (only you run the Jira writes, in a terminal)';
      break;
    case 'jira.followupType':
      if (typeof value !== 'string' || !value.trim() || value.length > 60 || /[\r\n]/.test(value)) return 'jira.followupType must be an issue type name such as Task';
      value = value.trim();
      break;
    case 'jira.emailEnv':
    case 'jira.tokenEnv':
      // The *name* of the variable, never the email or the token.
      if (typeof value !== 'string' || !/^[A-Z_][A-Z0-9_]{0,63}$/.test(value)) return `${key} is the NAME of an environment variable (upper case, digits, _), for example HARNESS_JIRA_TOKEN; never the value itself`;
      break;
    // verify.* (VerifyConfig): nothing here widens the DB rail, every identity is still checked against db.allowlist.
    case 'verify.db.passwordEnv':
      // The *name* of the variable, never the password: refuse anything that does not look like a variable name.
      if (typeof value !== 'string' || !/^[A-Z_][A-Z0-9_]{0,63}$/.test(value)) return 'verify.db.passwordEnv is the NAME of an environment variable (upper case, digits, _), for example DB_PASSWORD; never the password itself';
      break;
    case 'verify.db.user':
      if (typeof value !== 'string' || !/^[A-Za-z0-9_.@\\-]{1,128}$/.test(value)) return 'verify.db.user must be a login name (letters, digits, _ . @ \\ -)';
      break;
    case 'verify.db.server':
      if (typeof value !== 'string' || !/^[A-Za-z0-9_.\\-]+(,\d{1,5})?$/.test(value)) return 'verify.db.server must be host[,port], for example localhost,1433';
      break;
    case 'verify.db.sqlcmd':
      if (value !== 'auto' && value !== 'local' && value !== 'docker') return 'verify.db.sqlcmd must be auto, local or docker';
      break;
    case 'verify.db.mode':
      if (value !== 'per-run' && value !== 'existing') return 'verify.db.mode must be per-run or existing';
      break;
    case 'verify.db.migrateAfterSnapshot':
      if (typeof value !== 'boolean') return 'verify.db.migrateAfterSnapshot must be true or false';
      break;
    case 'verify.installCommand': {
      // One command, typed as the agent will type it: it becomes an allow rule and the command the task skill and the gate name.
      // Only plain spaces are tidied: a tab or a line break in the value is refused, never turned into a space.
      if (typeof value === 'string') value = value.replace(/^ +| +$/g, '').replace(/ {2,}/g, ' ');
      const bad = installCommandProblem(value);
      if (bad) return bad;
      break;
    }
    default:
      if (key === 'verify' || key === 'verify.db') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return `${key} must be a JSON object`;
        // The whole object is not a way around the check of the install command.
        const install = key === 'verify' ? (value as { installCommand?: unknown }).installCommand : undefined;
        const bad = install === undefined ? null : installCommandProblem(install);
        if (bad) return bad;
      } else if (key === 'verify.portBase' || key === 'verify.readyTimeoutMs') {
        if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return `${key} must be a positive whole number`;
      } else if (key.startsWith('worktrees.')) {
        return `unknown setting "${key}"; the worktrees settings are worktrees.mode, worktrees.dir and worktrees.copyFiles`;
      } else if (key.startsWith('github.')) {
        return `unknown setting "${key}"; the only github setting is github.baseUrl`;
      } else if (key.startsWith('caps.')) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return `${key} must be a non-negative number`;
      } else if (key === 'caps' || key === 'mcp' || key === 'reviews' || key === 'jira') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return `${key} must be a JSON object`;
      } else if (key === 'repos' || key === 'include') {
        if (!Array.isArray(value)) return `${key} must be a JSON array`;
      }
  }
  setPath(c as unknown as Record<string, unknown>, key, value);
  return null;
}

export async function main(argv: string[]): Promise<number> {
  const p = parseArgv(argv, new Set(['json', 'from-install', 'help', 'h']));
  const sub = p.positional[0] ?? 'get';
  const json = flagBool(p, 'json');

  if (sub === 'get') {
    const c = loadConfig();
    const key = p.positional[1];
    if (!c) {
      process.stdout.write(json ? 'null\n' : `No config yet at ${configPath()}; run \`harness install\` or \`harness config set <key> <value>\`.\n`);
      return key ? 1 : 0;
    }
    if (!key) {
      process.stdout.write(JSON.stringify(c, null, 2) + '\n');
      return 0;
    }
    const v = getPath(c, key);
    if (v === undefined) {
      process.stderr.write(`no such key: ${key}\n`);
      return 1;
    }
    process.stdout.write((typeof v === 'string' && !json ? v : JSON.stringify(v, null, 2)) + '\n');
    return 0;
  }

  if (sub === 'set') {
    const key = p.positional[1];
    const raw = p.positional[2];
    if (!key || raw === undefined) {
      process.stderr.write(`usage: harness config set <key> <value>\n`);
      return 2;
    }
    const fromInstall = flagBool(p, 'from-install');
    if (!fromInstall && !isInteractive()) {
      process.stderr.write('error: harness config set runs only from an interactive terminal (self-protection: agents cannot change the harness config). Open a terminal and run it there.\n');
      return 4;
    }
    const notes: string[] = [];
    let c = loadConfig();
    if (!c) {
      c = defaultConfig();
      notes.push(`no config yet; creating ${configPath()} with defaults`);
    }
    const err = setConfigValue(c, key, parseValue(raw));
    if (err) {
      process.stderr.write(`error: ${err}\n`);
      return err.startsWith('the database allowlist') ? 4 : 2;
    }
    saveConfig(c);
    resignIntegrity('config.set');
    instrument({ event: 'config.set', ids: { key } });
    for (const n of notes) process.stdout.write(`Note: ${n}\n`);
    process.stdout.write(json ? JSON.stringify({ key, value: getPath(c, key) }) + '\n' : `Set ${key} = ${JSON.stringify(getPath(c, key))}\n`);
    // The task skill and the agents' allow rules are rendered files: they carry the command after the next render.
    if (!json && (key === 'worktrees.copyFiles' || key === 'worktrees')) {
      const open = unprotectedCopyNames(c.worktrees?.copyFiles);
      if (open.length) process.stdout.write(`Note: the secrets rail does not cover ${open.join(', ')}. The harness copies such a file into a working copy and keeps it out of commits there, but an agent can read it in the copy exactly as it can in your repository folder. Only names the rail treats as secret (.env and .env.*, *.pem, *.key, credentials.json, secrets.json and the like) are closed to agents.\n`);
    }
    if (!json && !fromInstall && (key === 'worktrees.dir' || (key === 'worktrees' && c.worktrees?.dir))) process.stdout.write('Next: run `harness self-update` so your agents may work in that folder without a prompt.\n');
    if (!json && !fromInstall && (key === 'verify.installCommand' || (key === 'verify' && c.verify?.installCommand))) process.stdout.write('Next: run `harness self-update` so the task skill names this command and your agents may run it without a prompt.\n');
    if (!json && !fromInstall && (key === 'intake.agentCorrections' || key === 'jira.agentWrites')) process.stdout.write("Next: run `harness self-update --yes` so your agents' permission files follow this setting (the harness hook follows it at once).\n");
    return 0;
  }

  process.stderr.write(`unknown subcommand: ${sub}\nUsage: ${meta.usage}\n`);
  return 2;
}
