/**
 * PreToolUse hook: builds a GuardInput from the agent's tool call and
 * denies (exit 2 with the reason) when a safety rail says so.
 *
 * Inputs read here, all local: the effective config (DB and MCP
 * allowlists), the session phase, the manifest of harness-owned files,
 * and git state of the repo under the working directory (only when the
 * command is a git add/commit, to stay well under 2 s).
 *
 * Instrumentation carries the rail name and counts only, never command text.
 *
 * An allowed `harness judgment submit <id>` also records who submitted the
 * bundle (session, agent, tool, transcript path, subagent id) for the review
 * labels of D3 (src/judgment/submits.ts); the record never decides anything.
 * The same record is kept for an allowed `harness investigate check|finish`
 * (the report's author) and `investigate verify --from` (its second reader),
 * for the label on an investigation report (src/investigate/who.ts).
 */
import { worktreeSettings } from '../intake/workcopy';
import { recordAsk } from '../lib/askrecord';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HookInput, HookResult, Manifest } from '../types';
import type { HookContext } from '../hook';
import { loadConfig, resolveConfig } from '../lib/config';
import { readJsonOr } from '../lib/fsx';
import { isTracked, nearestRepoRoot, rawGit, stagedFiles } from '../lib/git';
import { instrument } from '../lib/log';
import { agentHome, harnessHome, manifestPath, packageRoot, sharedSkillsHome, subPath, userHome } from '../lib/paths';
import { getPhase } from '../lib/session';
import { phaseForRepo } from '../intake/phase';
import { argvToCommand, evaluate, patchPaths, type GuardDecision, type GuardInput } from '../guard';
import { WRITE_TOOL_RE } from '../guard/rails';
import { recordSubmit, submittedBundleId } from '../judgment/submits';
import { noteInvestigateCall } from '../investigate/who';

/** Absolute roots the agent must never write. The package root is dropped when the task repo is the harness checkout itself. */
export function protectedRootsFor(repoRoot: string | null): string[] {
  const home = userHome();
  const roots = new Set<string>([
    harnessHome(),
    agentHome('claude'),
    agentHome('codex'),
    agentHome('devin'),
    path.join(home, '.devin'),
    path.join(home, '.claude.json'),
    sharedSkillsHome(),
  ]);
  if (process.env.APPDATA) roots.add(path.join(process.env.APPDATA, 'devin'));
  if (process.env.CLAUDE_CONFIG_DIR) roots.add(process.env.CLAUDE_CONFIG_DIR);
  if (process.env.CODEX_HOME) roots.add(process.env.CODEX_HOME);
  const pkg = packageRoot();
  if (!(repoRoot && (subPath(repoRoot, pkg) || subPath(pkg, repoRoot)))) roots.add(pkg);
  return [...roots];
}

function worktreeStatusOf(repoRoot: string): { modified: string[]; untracked: string[] } {
  const r = rawGit(repoRoot, ['status', '--porcelain', '--untracked-files=all', '--no-renames'], 8000);
  const modified: string[] = [];
  const untracked: string[] = [];
  if (r.code !== 0) return { modified, untracked };
  for (const line of r.stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const x = line[0];
    const y = line[1];
    const file = line.slice(3).trim().replace(/^"|"$/g, '');
    if (x === '?' && y === '?') untracked.push(file);
    else if (y !== ' ') modified.push(file);
  }
  return { modified, untracked };
}

function realpathOf(p: string): string {
  // Resolve the longest existing prefix so symlinked parents are seen through.
  let cur = p;
  let rest = '';
  for (let i = 0; i < 64; i++) {
    try {
      const real = fs.realpathSync.native(cur);
      return rest ? path.join(real, rest) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      rest = rest ? path.join(path.basename(cur), rest) : path.basename(cur);
      cur = parent;
    }
  }
  return p;
}

export function buildGuardInput(input: HookInput, ctx: HookContext): GuardInput {
  const ti = (input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}) as Record<string, unknown>;
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : typeof ti.cwd === 'string' ? ti.cwd : process.cwd();
  const resolved = resolveConfig(cwd);
  const repoRoot = resolved.repoRoot ?? nearestRepoRoot(cwd);
  const manifest = readJsonOr<Manifest | null>(manifestPath(), null);
  const owned = manifest?.files?.map((f) => f.path).filter((p) => typeof p === 'string') ?? [];
  const command = typeof ti.command === 'string' ? ti.command : '';
  const needsGit = !!repoRoot && /\bgit\b/.test(command) && /\b(commit|add)\b/.test(command);
  return {
    agent: ctx.agent,
    setting: resolved.config.setting,
    toolName: String(input.tool_name ?? ''),
    toolInput: input.tool_input,
    env: process.env,
    // jira.agentWrites is read from the machine config only: a repository's .harness/config.json (which a
    // pull request could change) never widens who may send a Jira write.
    config: { db: resolved.config.db, mcp: resolved.config.mcp, ...(machineAgentWrites() ? { jira: { agentWrites: machineAgentWrites()! } } : {}), intake: { agentCorrections: machineAgentCorrections() } },
    protectedRoots: protectedRootsFor(repoRoot),
    repoRoot,
    cwd,
    phase: getPhase(ctx.sessionId) ?? (repoRoot ? phaseForRepo(repoRoot).phase : undefined),
    harnessOwnedPaths: owned,
    excludedPaths: [],
    trackedPathCheck: repoRoot ? (p) => isTracked(repoRoot, p) : undefined,
    stagedFiles: needsGit ? () => stagedFiles(repoRoot!) : undefined,
    worktreeStatus: needsGit ? () => worktreeStatusOf(repoRoot!) : undefined,
    realpath: realpathOf,
    platform: process.platform,
    userHome: userHome(),
    packageRoot: packageRoot(),
    workingCopiesDir: copiesDir(),
  };
}

export async function handle(input: HookInput, ctx: HookContext): Promise<HookResult> {
  const started = Date.now();
  let decision: GuardDecision;
  try {
    decision = evaluate(buildGuardInput(input, ctx));
  } catch (e) {
    decision = { decision: 'deny', rail: 'internal', reason: `The harness guard failed closed (${(e as Error).message.slice(0, 100)}); run \`harness doctor\`.` };
  }
  instrument({
    event: decision.decision === 'deny' ? 'guard.deny' : decision.decision === 'ask' ? 'guard.ask' : 'guard.allow',
    sessionId: ctx.sessionId,
    agent: ctx.agent,
    ids: { rail: decision.rail, tool: String(input.tool_name ?? '') },
    counts: { ms: Date.now() - started },
  });
  if (decision.decision === 'deny') return { exitCode: 2, stderr: decision.reason };
  noteSubmit(input, ctx);
  // who checked an investigation report and who handed its second reading over (src/investigate/who.ts)
  noteInvestigateCall(commandOf(input), { sessionId: ctx.sessionId, agent: ctx.agent, tool: String(input.tool_name ?? ''), transcriptPath: typeof input.transcript_path === 'string' ? input.transcript_path : undefined, agentId: typeof input.agent_id === 'string' ? input.agent_id : undefined }, filesOf(input), typeof input.cwd === 'string' && input.cwd ? input.cwd : null);
  // `ask`: the agent's own permission prompt puts this one call to the user (the PreToolUse
  // `permissionDecision: ask` every agent reads in the Claude shape); exit 0 carries the JSON.
  if (decision.decision === 'ask') {
    // the command's own second check: it runs outside a terminal only when this record says the guard asked (src/lib/askrecord.ts)
    for (const args of decision.askArgs ?? []) recordAsk(args);
    return { exitCode: 0, stdout: askOutput(decision.reason) };
  }
  // an explicit allow (the preview of a Jira write): the agent's own prefix ask rule does not prompt for it
  if (decision.explicit) return { exitCode: 0, stdout: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: decision.reason } } };
  return { exitCode: 0 };
}

/** The folder of the tasks' working copies, from the machine config; undefined when it cannot be read. */
function copiesDir(): string | undefined {
  try {
    return worktreeSettings().dir;
  } catch {
    return undefined;
  }
}

/** intake.agentCorrections from the machine config only (a repository's own config never widens it). */
function machineAgentCorrections(): 'allow' | 'prompt' | 'user' {
  const v = loadConfig()?.intake?.agentCorrections;
  return v === 'user' || v === 'prompt' ? v : 'allow';
}

function machineAgentWrites(): 'prompt' | 'user' | null {
  const v = loadConfig()?.jira?.agentWrites;
  return v === 'user' || v === 'prompt' ? v : null;
}

/** The PreToolUse JSON that asks the user to approve the call, in the shape Claude, Devin and Codex read. */
export function askOutput(reason: string): Record<string, unknown> {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason } };
}

/** The files a write or edit tool names (its path fields, the paths of a patch); none for any other tool: reading a file is not writing it. */
function filesOf(input: HookInput): string[] {
  if (!WRITE_TOOL_RE.test(String(input.tool_name ?? ''))) return [];
  const ti = (input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}) as Record<string, unknown>;
  const out: string[] = [];
  for (const k of ['file_path', 'path', 'notebook_path', 'target_file', 'TargetFile', 'filename']) if (typeof ti[k] === 'string' && ti[k]) out.push(ti[k] as string);
  for (const k of ['patch', 'input', 'content']) if (typeof ti[k] === 'string' && /^\*\*\* (?:Begin Patch|Add File|Update File)|^diff --git /m.test(ti[k] as string)) out.push(...patchPaths(ti[k] as string));
  return out.slice(0, 50);
}

/** The command line of a shell tool call: a `command` string, an argv array (Codex), or `cmd`/`script` (Devin). */
function commandOf(input: HookInput): string | null {
  const ti = (input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}) as Record<string, unknown>;
  if (typeof ti.command === 'string') return ti.command;
  return argvToCommand(ti.command) ?? argvToCommand(ti.cmd) ?? (typeof ti.cmd === 'string' ? ti.cmd : typeof ti.script === 'string' ? ti.script : null);
}

/** D3: after an allowed `harness judgment submit <id>` of an existing bundle, record who submitted it. Never fails the call. */
export function noteSubmit(input: HookInput, ctx: HookContext): void {
  try {
    const cmd = commandOf(input);
    const id = cmd ? submittedBundleId(cmd) : null;
    if (!id || !fs.existsSync(path.join(harnessHome(), 'judgment', id, 'bundle.json'))) return;
    recordSubmit(id, {
      sessionId: ctx.sessionId,
      agent: ctx.agent,
      tool: String(input.tool_name ?? ''),
      transcriptPath: typeof input.transcript_path === 'string' ? input.transcript_path : undefined,
      agentId: typeof input.agent_id === 'string' ? input.agent_id : undefined,
    });
  } catch {
    /* the record is evidence for a label; it never breaks the tool call */
  }
}
