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
 * The guard reads the line as text; the command gets the words its shell made of that line. The two differ in
 * ways that change nothing about what was approved, and those are evened out before the key is made
 * (`askWords`): `--flag=value` and `--flag value`, quotes a shell left on a word, `\` and `/`, the letter case
 * of a flag's name, of the criterion id and of a method, and for `harness correct` a route Git Bash turned into a
 * file path (`--path /orders` -> `C:/Program Files/Git/orders`), the free text of `--reason` and the output flag
 * `--json` (neither changes the check). A value keeps its letter case, and a flag written where the reason's text
 * should be stays in the key.
 * The record keeps those words, so a refusal can say what differed (`whyNoAsk`).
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

/** A route Git Bash rewrote as a path under its own folder, back as the route; anything else unchanged. */
export function unMsysPath(w: string): string {
  const m = /^[A-Za-z]:[\\/](?:[^\\/]+[\\/])*?Git[\\/](.*)$/.exec(w);
  return m ? `/${m[1].replace(/\\/g, '/')}` : w;
}

/** The words a command's key is made of: what was approved, without the ways a shell and the guard spell it differently. */
export function askWords(args: string[]): string[] {
  const flat: string[] = [];
  for (const a of args) {
    const eq = /^(--[A-Za-z][\w-]*)=([\s\S]*)$/.exec(a);
    if (eq) flat.push(eq[1], eq[2]);
    else flat.push(a);
  }
  const unquote = (w: string): string => {
    const x = w.trim();
    const q = /^(["'])([\s\S]*)\1$/.exec(x);
    return q ? q[2] : x;
  };
  const words = flat.map(unquote);
  const isCorrect = (words[0] ?? '').toLowerCase() === 'correct';
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    let w = words[i];
    const flag = /^--[A-Za-z]/.test(w) ? w.toLowerCase() : null;
    // a value is the next word unless that word is itself a flag: the same reading as the CLI's (src/lib/argv.ts),
    // so a flag written where a value is expected stays in the key
    const next = words[i + 1];
    const hasValue = next !== undefined && (next === '-' || !next.startsWith('-'));
    if (isCorrect && flag === '--reason') {
      // the free text of a reason changes nothing about the check
      if (hasValue) i++;
      continue;
    }
    if (isCorrect && flag === '--json') continue;
    if (flag) {
      out.push(flag);
      if (isCorrect && hasValue && (flag === '--path' || flag === '--method')) {
        // a route Git Bash rewrote as a path; a method in another letter case
        out.push(flag === '--path' ? unMsysPath(next) : next.toUpperCase());
        i++;
      }
      continue;
    }
    // the subcommand and a criterion id in any letter case; every other value as written (a path, a test name)
    if (i === 0 || /^ac\d+$/i.test(w)) w = w.toLowerCase();
    else w = w.replace(/\\/g, '/').replace(/\s+/g, ' ');
    if (w !== '') out.push(w);
  }
  return out.sort();
}

/** The key of a command: its words (after the program), order and spelling aside. */
export function askKey(args: string[]): string {
  return sha256(JSON.stringify(askWords(args)));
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
    fs.writeFileSync(path.join(dir, `${askKey(args)}.json`), JSON.stringify({ at: new Date(now).toISOString(), words: askWords(args) }) + '\n');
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

/**
 * Why `takeAsk` found nothing, for the refusal: whether the guard asked about this kind of command at all in the
 * last ten minutes, and if it did, which words differ. Never throws; reads only the records' own words.
 */
export function whyNoAsk(args: string[], now: number = Date.now()): string {
  const mine = askWords(args);
  const sub = args[0] ?? '';
  let recent = 0;
  let near: { age: number; onlyAsked: string[]; onlyRun: string[] } | null = null;
  try {
    for (const n of fs.readdirSync(asksDir())) {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(asksDir(), n), 'utf8')) as { at?: string; words?: string[] };
        const age = now - Date.parse(r.at ?? '');
        if (!Number.isFinite(age) || age < 0 || age > ASK_TTL_MS || !Array.isArray(r.words) || !r.words.includes(sub.toLowerCase())) continue;
        recent++;
        const onlyAsked = r.words.filter((w) => !mine.includes(w));
        const onlyRun = mine.filter((w) => !r.words!.includes(w));
        if (!near || onlyAsked.length + onlyRun.length < near.onlyAsked.length + near.onlyRun.length) near = { age, onlyAsked, onlyRun };
      } catch {
        /* an unreadable record is no record */
      }
    }
  } catch {
    /* no folder: nothing was ever asked */
  }
  if (!near) return `The harness hook has not asked about any \`harness ${sub}\` in the last ten minutes: it never saw this command (it was wrapped in a script or another program, or the hooks are not installed for this agent; \`harness doctor\` checks that).`;
  const show = (ws: string[]) => ws.slice(0, 6).map((w) => JSON.stringify(w.slice(0, 60))).join(', ') || 'nothing';
  return `The harness hook asked about a \`harness ${sub}\` ${Math.round(near.age / 1000)} second(s) ago (${recent} in the last ten minutes), but with other words: it read ${show(near.onlyAsked)} where this run got ${show(near.onlyRun)}. The shell changed the command between the prompt and the run; write those words without quotes or special characters.`;
}
