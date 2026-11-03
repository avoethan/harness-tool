/**
 * Who handed a judgment result over (D3): the PreToolUse hook sees an allowed
 * `harness judgment submit <id>` and records the session, agent and tool
 * (and, when the hook input has them, the transcript path and the subagent
 * id) in ~/.harness/state/submits/<id>.json. An import compares the author's
 * and the reviewer's records to label a review (cold, by a subagent, same
 * session, unknown); the label never blocks. The first submit is the record;
 * later submits of the same bundle are appended to `also`. A submit run
 * outside a hook leaves no record, which reads as unknown.
 */
import * as path from 'node:path';
import type { AgentId } from '../types';
import { readJsonOr, writeJson } from '../lib/fsx';
import { stateDir } from '../lib/paths';
import { stripHiddenUnicode } from '../lib/unicode';

export interface SubmitEntry {
  sessionId: string;
  agent: AgentId;
  at: string;
  /** The agent's tool name (Bash, exec, shell, ...). */
  tool: string;
  /** The hook input's `transcript_path`, when it had one. */
  transcriptPath?: string;
  /** The hook input's `agent_id` (a Claude Code subagent), when it had one. */
  agentId?: string;
}

export interface SubmitRecord extends SubmitEntry {
  version: 1;
  /** Later submits of the same bundle, oldest first (at most MAX_ALSO). */
  also?: SubmitEntry[];
}

export const SUBMIT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;
/**
 * A `harness judgment submit <id>` invocation in a command line, in each
 * spelling the agents use: `harness`, `harness.cmd`, `bin/harness`, and the
 * team setting's `node "<path>/dist/src/cli.js"` (a path before the name and
 * a closing quote after it are allowed).
 */
export const SUBMIT_COMMAND_RE = /(?:^|[\s"'/\\])(?:harness|harness\.cmd|cli\.js|bin\/harness)["']?\s+judgment\s+submit\s+([A-Za-z0-9][A-Za-z0-9._-]{0,100})(?=\s|$)/;
const MAX_ALSO = 20;

export function submitsDir(): string {
  return path.join(stateDir(), 'submits');
}

/** The bundle id a command line submits, or null. */
export function submittedBundleId(command: string): string | null {
  return SUBMIT_COMMAND_RE.exec(command)?.[1] ?? null;
}

function clean(s: unknown, max: number): string | undefined {
  return typeof s === 'string' && s ? stripHiddenUnicode(s).replace(/[\r\n\t]+/g, ' ').slice(0, max) : undefined;
}

function entryOf(rec: Omit<SubmitEntry, 'at'> & { at?: string }): SubmitEntry {
  const e: SubmitEntry = { sessionId: clean(rec.sessionId, 200) ?? 'unknown', agent: rec.agent, at: rec.at ?? new Date().toISOString(), tool: clean(rec.tool, 60) ?? 'unknown' };
  const transcript = clean(rec.transcriptPath, 500);
  const agentId = clean(rec.agentId, 200);
  if (transcript) e.transcriptPath = transcript;
  if (agentId) e.agentId = agentId;
  return e;
}

function sameSubmitter(a: SubmitEntry, b: SubmitEntry): boolean {
  return a.sessionId === b.sessionId && a.agent === b.agent && a.transcriptPath === b.transcriptPath && a.agentId === b.agentId;
}

/** Record a submit; the id must be a bundle id (nothing else can name a file). */
export function recordSubmit(id: string, rec: Omit<SubmitEntry, 'at'> & { at?: string }): void {
  if (!SUBMIT_ID_RE.test(id)) throw new Error(`"${id}" is not a judgment bundle id`);
  const file = path.join(submitsDir(), `${id}.json`);
  const entry = entryOf(rec);
  const cur = submitRecord(id);
  if (!cur) {
    writeJson(file, { version: 1, ...entry });
    return;
  }
  if (sameSubmitter(cur, entry) || (cur.also ?? []).some((x) => sameSubmitter(x, entry))) return;
  writeJson(file, { ...cur, also: [...(cur.also ?? []), entry].slice(-MAX_ALSO) });
}

/** The submit record of a bundle, or null (unknown). */
export function submitRecord(id: string): SubmitRecord | null {
  if (!SUBMIT_ID_RE.test(id)) return null;
  const r = readJsonOr<SubmitRecord | null>(path.join(submitsDir(), `${id}.json`), null);
  if (!r || r.version !== 1 || typeof r.sessionId !== 'string' || typeof r.agent !== 'string' || typeof r.at !== 'string') return null;
  return r;
}
