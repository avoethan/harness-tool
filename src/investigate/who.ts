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
 *   <id>.writer   the sessions on the writer's side of a round of replies: the one
 *                 that started the round (`investigate start --replies`), the
 *                 ones that wrote the report file (a write or an edit of
 *                 `report.md` in the investigation's folder, or a shell command
 *                 that writes it), and one that said so itself (`--same-session`)
 *
 * `investigate check` compares author and reader as `harness learn review`
 * compares author and reviewer (every submitter of each, the weakest pairing
 * wins). A call outside a hook leaves no record, which reads as unknown. For
 * an investigation and a review the record never decides anything.
 *
 * A round of replies is posted in the user's name, so there the record does
 * decide one thing: the session that wrote the replies cannot hand over the
 * second reading of them unseen. For that the hook also leaves a note of the
 * very call it allowed (`<id>.handover.call`, `<id>.finish.call`, and
 * `replies-start.call` for a round that has no id yet), which the command
 * takes when it starts: who starts the round, who is handing these verdicts
 * over, who is finishing. A hand-over by a session on record as the writer is
 * refused unless it says so (`--same-session`), and the reply file then says
 * so too.
 *
 * A command line is read loosely on purpose: every `harness investigate ...`
 * in it counts, also after `&&`, on a continued line, inside `bash -c "..."`
 * and with quoted words. A command that only prints such a line leaves a note
 * too; the note is taken by the next real call, which in a session with hooks
 * has just left its own.
 *
 * Kept free of heavy imports: the hook loads this module on every tool call.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { recordSubmit, submitRecord, submitsDir, type SubmitEntry, type SubmitRecord } from '../judgment/submits';
import { readJsonOr, writeJson } from '../lib/fsx';
import { currentInvestigation, recordPath, reportPath, validInvestigationId } from './store';

/**
 * `harness investigate check|finish|verify|start ...` in a command line, in each spelling the agents
 * use (`harness`, `harness.cmd`, `bin/harness`, `node "<path>/dist/src/cli.js"`); group 1 is the
 * verb, group 2 the rest of that command.
 */
export const INVESTIGATE_COMMAND_RE = /(?:^|[\s"'/\\(=])(?:harness|harness\.cmd|harness\.exe|harness\.ps1|cli\.js|cli|bin\/harness)["']?\s+investigate(?:\s+--?[A-Za-z][\w-]*(?:=\S*)?)*\s+(check|finish|verify|start)(?=\s|$)([^\n;&|]*)/g;

export type Side = 'author' | 'reader' | 'writer';
/** The calls the hook leaves a note of for the command itself: the start of a round of replies, the hand-over of verdicts, the finish. */
export type CallKind = 'handover' | 'finish' | 'start' | 'run';

export interface InvestigateCall {
  side: Side;
  id: string | null;
  verb: 'check' | 'finish' | 'verify' | 'start';
}

/** A command line as its words run: continued lines joined (sh `\`, PowerShell and cmd), quotes dropped (`"--from"`, `bash -c "..."`). */
function plainCommand(command: string): string {
  return command
    .slice(0, 200_000)
    .replace(/[\\`^]\r?\n/g, ' ')
    .replace(/["']/g, '');
}

/**
 * Every step a command line runs: `check`/`finish` are the author's, `verify --from` the reader's, and
 * `start --replies` the writer's (a round of replies has a writer from its first command). `verify --run` is the
 * author's as well: it has the harness start a reader, and the session that runs it is not that reader. Printing the
 * reader's text (`verify` with neither) and every other start are nobody's.
 */
export function investigateCalls(command: string): InvestigateCall[] {
  const out: InvestigateCall[] = [];
  for (const m of plainCommand(command).matchAll(INVESTIGATE_COMMAND_RE)) {
    const rest = m[2] ?? '';
    const verb = m[1] as InvestigateCall['verb'];
    const has = (flag: string): boolean => new RegExp(`(?:^|\\s)--${flag}(?:[=\\s]|$)`).test(rest);
    const side: Side | null = verb === 'verify' ? (has('from') ? 'reader' : has('run') ? 'author' : null) : verb === 'start' ? (has('replies') ? 'writer' : null) : 'author';
    if (!side) continue;
    out.push({ side, id: verb === 'start' ? null : /(?:^|\s)(i-[0-9a-f]{10})(?=[\s)]|$)/.exec(rest)?.[1] ?? null, verb });
    if (out.length >= 20) break;
  }
  return out;
}

/** The first step of the author or the reader a command line runs, or null. */
export function investigateCall(command: string): InvestigateCall | null {
  return investigateCalls(command).find((c) => c.verb !== 'start') ?? null;
}

const REPORT_FILE_RE = /(?:^|[\\/])(i-[0-9a-f]{10})[\\/]report\.md$/;
const REPORT_DIR_RE = /(?:^|[\\/])(i-[0-9a-f]{10})[\\/]?$/;
/** Commands that write the file they name. */
const WRITES_NAMED_RE = /^(?:tee|out-file|set-content|add-content|truncate|patch)$/;
/** Commands that write the last file they name (or the one after `-Destination`). */
const WRITES_LAST_RE = /^(?:cp|mv|copy|move|install|rsync|copy-item|move-item)$/;
/** Commands that rewrite a file in place when told to. */
const IN_PLACE_RE = /^(?:sed|perl)$/;

function samePath(a: string, b: string): boolean {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** A path as a shell would read it: `~`, `$HOME` and `%USERPROFILE%` at its start stand for the home folder. */
function shellPath(token: string): string {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  return home ? token.replace(/^(?:~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)(?=[\\/]|$)/i, home) : token;
}

/** A path of a command, told from the folder the command runs in (`dir`: the call's own folder, or where a `cd` before it went). */
function fromDir(token: string, dir: string | null): string {
  const f = shellPath(token.trim());
  return dir && f && !path.isAbsolute(f) && !/^[A-Za-z]:[\\/]/.test(f) ? path.join(dir, f) : f;
}

/** The investigation whose report this path is, or null. */
function reportOf(file: string, dir: string | null = null): string | null {
  const f = fromDir(file, dir);
  const m = REPORT_FILE_RE.exec(path.normalize(f)) ?? REPORT_FILE_RE.exec(f);
  return m && validInvestigationId(m[1]) && samePath(f, reportPath(m[1])) ? m[1] : null;
}

/** The investigation whose folder this path is (the report's own folder), or null. */
function reportDirOf(file: string, dir: string | null): string | null {
  const f = fromDir(file, dir);
  const m = REPORT_DIR_RE.exec(path.normalize(f)) ?? REPORT_DIR_RE.exec(f);
  return m && validInvestigationId(m[1]) && samePath(f, path.dirname(reportPath(m[1]))) ? m[1] : null;
}

/**
 * The investigation whose report a tool call writes, or null: `files` are the paths a write or edit tool names;
 * `command` a shell command, run in `cwd`. In a command only a write counts (reading the report with `cat` is what
 * a reader does): a redirect into it, `tee`/`Set-Content`/`Add-Content`/`Out-File`/`truncate`/`patch` naming it,
 * `dd of=`, a copy or a move onto it or of a `report.md` into its folder, or `sed -i`/`perl -i` on it. A path is
 * told from the call's folder and from a `cd` earlier in the same command. A script that opens the file itself, and
 * a path held in a variable, are not seen.
 */
export function reportWritten(command: string | null, files: string[] = [], cwd: string | null = null): string | null {
  for (const file of files) {
    const id = reportOf(file, cwd);
    if (id) return id;
  }
  if (!command || !/report\.md/.test(command) || command.length > 200_000) return null;
  // each simple command of the line by itself (quotes kept whole, so a path with a blank in it stays one word)
  const words = [...command.replace(/[\\`^]\r?\n/g, ' ').matchAll(/"([^"]*)"|'([^']*)'|(>>?\|?|<|[|;&\n]+|[^\s"'<>|;&]+)/g)].map((m) => ({ text: m[1] ?? m[2] ?? m[3], bare: m[3] !== undefined }));
  let start = 0;
  let dir = cwd;
  for (let i = 0; i <= words.length; i++) {
    if (i < words.length && !(words[i].bare && /^[|;&\n]+$/.test(words[i].text))) continue;
    const seg = words.slice(start, i);
    start = i + 1;
    const names = seg.map((w) => (w.bare ? w.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '') : ''));
    const isRedirect = (k: number): boolean => k >= 0 && seg[k].bare && /^>>?\|?$/.test(seg[k].text);
    const isInput = (k: number): boolean => k >= 0 && seg[k].bare && seg[k].text === '<';
    for (let k = 0; k < seg.length; k++) {
      const text = seg[k].bare && /^of=/i.test(seg[k].text) ? seg[k].text.slice(3) : seg[k].text;
      const before = names.slice(0, k);
      const last = !seg.slice(k + 1).some((w) => !(w.bare && /^(?:>>?\|?|<|\d)$/.test(w.text)) && !/^[\\/]dev[\\/]null$/.test(w.text));
      const dest = k > 0 && /^-dest/i.test(seg[k - 1].text);
      const copies = before.some((w) => WRITES_LAST_RE.test(w)) && (last || dest);
      const id = reportOf(text, dir);
      if (id) {
        // what is read from (`tee copy.md < report.md`) is not written
        if (isInput(k - 1)) continue;
        const inPlace = before.some((w) => IN_PLACE_RE.test(w)) && seg.some((w) => w.bare && /^(?:-[A-Za-z]*i[A-Za-z.]*|--in-place(?:=.*)?)$/.test(w.text));
        const dd = text !== seg[k].text && before.includes('dd');
        if (isRedirect(k - 1) || before.some((w) => WRITES_NAMED_RE.test(w)) || copies || inPlace || dd) return id;
        continue;
      }
      // a file named report.md copied or moved into the investigation's folder
      const into = copies ? reportDirOf(text, dir) : null;
      if (into && seg.slice(0, k).some((w) => /(?:^|[\\/])report\.md$/.test(w.text))) return into;
    }
    // `cd <folder>` moves what a later path of the same command is told from
    const cd = names.findIndex((w) => w === 'cd' || w === 'pushd' || w === 'set-location' || w === 'chdir');
    if (cd >= 0 && seg[cd + 1]) dir = fromDir(seg[cd + 1].text, dir);
  }
  return null;
}

export function whoKey(id: string, side: Side): string {
  return `${id}.${side}`;
}

function callPath(id: string, kind: CallKind): string {
  return path.join(submitsDir(), kind === 'start' ? 'replies-start.call.json' : `${id}.${kind}.call.json`);
}

/**
 * Called by the PreToolUse hook after it allowed a tool call (`files`: the paths a write or edit tool names; `cwd`:
 * the folder the call runs in). Never throws.
 */
export function noteInvestigateCall(command: string | null, who: Omit<SubmitEntry, 'at'>, files: string[] = [], cwd: string | null = null): void {
  try {
    const written = reportWritten(command, files, cwd);
    if (written && fs.existsSync(recordPath(written))) recordSubmit(whoKey(written, 'writer'), who);
    const note = { version: 1, sessionId: who.sessionId, agent: who.agent, tool: who.tool, at: new Date().toISOString(), ...(who.transcriptPath ? { transcriptPath: who.transcriptPath } : {}), ...(who.agentId ? { agentId: who.agentId } : {}) };
    for (const call of command ? investigateCalls(command) : []) {
      // a round of replies has no id before its start has run: the command takes this note and puts its caller on record
      if (call.verb === 'start') {
        writeJson(callPath('', 'start'), note);
        continue;
      }
      const id = call.id ?? currentInvestigation();
      if (!id || !validInvestigationId(id) || !fs.existsSync(recordPath(id))) continue;
      recordSubmit(whoKey(id, call.side), who);
      // the very call, for the command to take: who hands these verdicts over, who finishes
      const kind: CallKind | null = call.side === 'reader' ? 'handover' : call.verb === 'finish' ? 'finish' : call.verb === 'verify' ? 'run' : null;
      if (kind) writeJson(callPath(id, kind), note);
    }
  } catch {
    /* the record is evidence; it never breaks the tool call */
  }
}

export function whoRecord(id: string, side: Side): SubmitRecord | null {
  return validInvestigationId(id) ? submitRecord(whoKey(id, side)) : null;
}

/** Who a verdict was handed over by, as the verdicts file keeps it. */
export interface Caller {
  sessionId: string;
  agent: string;
  transcriptPath?: string;
  agentId?: string;
}

const CALL_MAX_AGE_MS = 15 * 60_000;
const known = (s: unknown): s is string => typeof s === 'string' && !!s && s !== 'unknown' && s !== 'nosession';

/**
 * The note the hook left of the call that is running now, taken (the file is removed: a note is for one call). Null
 * when no hook saw the call, when the note is old (a call the hook allowed and that never ran), or when it names
 * no session.
 */
export function takeCall(id: string, kind: CallKind, now: Date = new Date()): Caller | null {
  if (kind !== 'start' && !validInvestigationId(id)) return null;
  const file = callPath(id, kind);
  const e = readJsonOr<(SubmitEntry & { version?: number }) | null>(file, null);
  if (!e) return null;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* read once is the aim; a note that stays is told by its age */
  }
  const at = Date.parse(typeof e.at === 'string' ? e.at : '');
  if (e.version !== 1 || !known(e.sessionId) || typeof e.agent !== 'string' || !Number.isFinite(at) || now.getTime() - at > CALL_MAX_AGE_MS || at - now.getTime() > 60_000) return null;
  return { sessionId: e.sessionId, agent: e.agent, ...(typeof e.transcriptPath === 'string' && e.transcriptPath ? { transcriptPath: e.transcriptPath } : {}), ...(typeof e.agentId === 'string' && e.agentId ? { agentId: e.agentId } : {}) };
}

/** The same session and the same agent in it (a subagent has another transcript or agent id). */
export function sameCaller(a: Caller, b: Caller): boolean {
  return known(a.sessionId) && a.sessionId === b.sessionId && a.agent === b.agent && (a.transcriptPath ?? '') === (b.transcriptPath ?? '') && (a.agentId ?? '') === (b.agentId ?? '');
}

/** Every session on record for a side (the first one and the later ones). */
export function callersOf(id: string, side: Side): Caller[] {
  const r = whoRecord(id, side);
  return r ? [r, ...(r.also ?? [])].filter((e) => known(e.sessionId)) : [];
}

/** `who` is on record as a writer of the report. */
export function isWriter(id: string, who: Caller): boolean {
  return callersOf(id, 'writer').some((w) => sameCaller(w, who));
}

/**
 * Put a session on record as being on the writer's side of the report (`how`: it started the round, it said so itself
 * with `--same-session`, or the finish found that it finishes what it read itself). Never throws.
 */
export function noteWriter(id: string, who: Caller, how: 'start' | 'same-session' | 'finish' | 'run' = 'finish'): void {
  try {
    if (validInvestigationId(id)) recordSubmit(whoKey(id, 'writer'), { sessionId: who.sessionId, agent: who.agent as SubmitEntry['agent'], tool: how, ...(who.transcriptPath ? { transcriptPath: who.transcriptPath } : {}), ...(who.agentId ? { agentId: who.agentId } : {}) });
  } catch {
    /* evidence only */
  }
}
