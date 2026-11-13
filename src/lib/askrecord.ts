/**
 * A record that the guard saw a command and asked the user about it.
 *
 * Some harness commands are the agent's to run only with the user's approval (the guard answers `ask`;
 * src/guard/rails.ts HARNESS_ASK). The guard can only ask about a command it can read: a script file, or a
 * package script under another name, runs the same command without the hook ever seeing it. So the
 * command itself has a second check: outside a terminal it runs only when the hook, a moment ago, saw this
 * very command and asked about it. The hook writes the record when it answers `ask`; the command takes it
 * (once) when it starts.
 *
 *   ~/.harness/state/asks/<sha256 of the command's words>.json   { at }
 *
 * The folder is harness state: an agent cannot write there (protect rail) and cannot run the hook itself
 * (admin rail). The key is the sorted list of the command's words, so the guard's reading and the shell's
 * must agree on the words but not on their order. A record is good for ten minutes and for one run.
 *
 * What this does not do: the record is written when the question is asked, not when it is answered. A
 * command the user declined can still be replayed, unseen by the hook, with exactly the same words, until
 * the record expires. It turns "any time, unseen" into "only what the user was just shown".
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sha256 } from './hash';
import { harnessHome } from './paths';

export const ASK_TTL_MS = 10 * 60 * 1000;

function asksDir(): string {
  return path.join(harnessHome(), 'state', 'asks');
}

/** The key of a command: its words (after the program), order aside. */
export function askKey(args: string[]): string {
  return sha256(JSON.stringify([...args].sort()));
}

/** Written by the PreToolUse hook when it answers `ask` for this command. Never throws. */
export function recordAsk(args: string[], now: number = Date.now()): void {
  try {
    const dir = asksDir();
    fs.mkdirSync(dir, { recursive: true });
    // old records go as new ones come
    for (const n of fs.readdirSync(dir)) {
      const p = path.join(dir, n);
      try {
        if (now - fs.statSync(p).mtimeMs > ASK_TTL_MS) fs.rmSync(p, { force: true });
      } catch {
        /* another process removed it */
      }
    }
    fs.writeFileSync(path.join(dir, `${askKey(args)}.json`), JSON.stringify({ at: new Date(now).toISOString() }) + '\n');
  } catch {
    /* the hook must never fail on bookkeeping; without the record the command refuses, which is the safe side */
  }
}

/** Whether the guard asked about this command within the last ten minutes; the record is used up. */
export function takeAsk(args: string[], now: number = Date.now()): boolean {
  const p = path.join(asksDir(), `${askKey(args)}.json`);
  try {
    const at = Date.parse((JSON.parse(fs.readFileSync(p, 'utf8')) as { at?: string }).at ?? '');
    fs.rmSync(p, { force: true });
    return Number.isFinite(at) && now - at >= 0 && now - at <= ASK_TTL_MS;
  } catch {
    return false;
  }
}
