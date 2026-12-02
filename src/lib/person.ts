/**
 * Whether a person is running this command: a terminal on both ends AND no sign of an agent's shell.
 *
 * A terminal alone is not a person: an agent can give a command a pseudo-terminal (`script`, `pty.spawn`,
 * `winpty`). The agents' shells set variables of their own, and a command started from one inherits them. This is
 * a second check under the guard's, not a wall: an agent that also clears its own variables gets through it, which
 * the guard's rails (env prefixes on a harness command are denied) are there to stop. Only variables that an
 * agent's shell alone sets are listed: a name a user may have in their own profile (an API key for an agent's
 * service) would lock the user out of their own terminal. Devin's shell sets none the harness knows of, so a
 * pseudo-terminal from Devin still reads as a person here (SAFETY.md, known limits).
 */
import { isInteractive } from './prompt';

/** Variables an agent's shell carries (Claude Code, the harness's own agent runs, Codex's sandbox, Cursor). */
export const AGENT_SHELL_VARS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'HARNESS_AGENT', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CURSOR_AGENT', 'CURSOR_TRACE_ID', 'GEMINI_CLI'];
/** The first variable of an agent's shell that is set, or null. */
export function agentShell(env: NodeJS.ProcessEnv = process.env): string | null {
  return AGENT_SHELL_VARS.find((v) => !!env[v]) ?? null;
}

export function isPerson(env: NodeJS.ProcessEnv = process.env): boolean {
  return isInteractive() && agentShell(env) === null;
}
