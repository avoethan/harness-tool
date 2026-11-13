/**
 * Who ran which step of an investigation: the evidence behind the
 * second-reader label.
 *
 * The CLI cannot see which session called it; the PreToolUse hook can. When
 * the hook allows a `harness investigate ...` call it notes, with the same
 * submit records `harness judgment submit` leaves (src/judgment/submits.ts):
 *
 *   <id>.author   the sessions that checked or finished the report
 *                 (`investigate check`, `investigate finish`)
 *   <id>.reader   the sessions that handed the second reader's verdicts over
 *                 (`investigate verify --from <file>`)
 *
 * `investigate check` compares the two as `harness learn review` compares
 * author and reviewer (every submitter of each, the weakest pairing wins).
 * A call outside a hook leaves no record, which reads as unknown. The record
 * never decides anything.
 *
 * Kept free of heavy imports: the hook loads this module on every tool call.
 */
import * as fs from 'node:fs';
import { recordSubmit, submitRecord, type SubmitEntry, type SubmitRecord } from '../judgment/submits';
import { currentInvestigation, recordPath, validInvestigationId } from './store';

/**
 * `harness investigate check|finish|verify ...` in a command line, in each spelling the agents
 * use (`harness`, `harness.cmd`, `bin/harness`, `node "<path>/dist/src/cli.js"`); group 1 is the
 * verb, group 2 the rest of that command.
 */
export const INVESTIGATE_COMMAND_RE = /(?:^|[\s"'/\\])(?:harness|harness\.cmd|harness\.ps1|cli\.js|cli|bin\/harness)["']?\s+investigate\s+(check|finish|verify)(?=\s|$)([^\n;&|]*)/;

export type Side = 'author' | 'reader';

/** The step a command line runs, or null: `check`/`finish` are the author's, `verify --from` the reader's. */
export function investigateCall(command: string): { side: Side; id: string | null } | null {
  const m = INVESTIGATE_COMMAND_RE.exec(command);
  if (!m) return null;
  const rest = m[2] ?? '';
  const side: Side | null = m[1] === 'verify' ? (/(?:^|\s)--from(?:[=\s]|$)/.test(rest) ? 'reader' : null) : 'author';
  if (!side) return null;
  return { side, id: /(?:^|\s)(i-[0-9a-f]{10})(?=\s|$)/.exec(rest)?.[1] ?? null };
}

export function whoKey(id: string, side: Side): string {
  return `${id}.${side}`;
}

/** Called by the PreToolUse hook after it allowed a command. Never throws. */
export function noteInvestigateCall(command: string | null, who: Omit<SubmitEntry, 'at'>): void {
  try {
    const call = command ? investigateCall(command) : null;
    if (!call) return;
    const id = call.id ?? currentInvestigation();
    if (!id || !validInvestigationId(id) || !fs.existsSync(recordPath(id))) return;
    recordSubmit(whoKey(id, call.side), who);
  } catch {
    /* the record is evidence for a label; it never breaks the tool call */
  }
}

export function whoRecord(id: string, side: Side): SubmitRecord | null {
  return validInvestigationId(id) ? submitRecord(whoKey(id, side)) : null;
}
