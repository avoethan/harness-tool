/**
 * A second reader the harness starts itself (`harness investigate verify --run`).
 *
 * The second reading needs somebody who did not write the report. Until now
 * that was a subagent or a new session the user opened. Here the harness
 * starts one fresh headless session of the calling agent's own command line
 * (`claude -p`, `devin -p`, `codex exec`), gives it the reader's text as a
 * file, and takes the verdicts from the session's last message. Nobody has
 * to open anything.
 *
 * What the reader may do is what its text says: read. It gets no edit tool
 * where the command line has a switch for that, and no approval can be given
 * in a headless session, so a command that needs one is refused there.
 *
 * The reader runs under a small wrapper process (`readerchild.js`) that is
 * detached from the command that started it: an agent's shell tool may cut a
 * long command short, and the reading then goes on. `verify --run` waits for
 * a while and says so when the reader is still reading; the same command,
 * run again, waits for the same reader and starts no second one.
 *
 * Files, under the harness home (an agent cannot edit them afterwards):
 *   investigations/<id>/reader-run.json          the run in progress or the last one
 *   investigations/<id>/reader/<run>.out|.err    what the session printed
 *   investigations/<id>/reader/<run>.last.txt    codex: its last message
 *   investigations/<id>/reader/<run>.result.json how it ended (written by the wrapper)
 * and in the inbox, where the reader can read:
 *   <inbox>/investigations/<id>/second-reader.txt   the reader's text
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { run as runSync } from '../lib/exec';
import { readJsonOr, writeJson, writeTextAtomic } from '../lib/fsx';
import { harnessHome, userHome } from '../lib/paths';
import { investigationsDir, validInvestigationId, workDir } from './store';

export type ReaderAgent = 'claude' | 'devin' | 'codex';
export const READER_AGENTS: readonly ReaderAgent[] = ['claude', 'devin', 'codex'];

export function isReaderAgent(s: unknown): s is ReaderAgent {
  return s === 'claude' || s === 'devin' || s === 'codex';
}

/** How long one reading may take before the wrapper ends it. */
export const READER_WALL_MS = 20 * 60_000;
/** How long `verify --run` waits by default before it says the reader is still reading. */
export const READER_WAIT_MS = 100_000;
const READER_TURNS = 80;

export interface ReaderRun {
  version: 1;
  investigation: string;
  /** The name of this run: random, in every file name of it. */
  run: string;
  /** Replies: the print of the reader's text this run reads. Empty for the other kinds. */
  print: string;
  /** sha256 of the report the text was printed for. */
  reportHash: string;
  agent: ReaderAgent;
  startedAt: string;
  wallMs: number;
  cwd: string;
  /** The program and its arguments, as started. */
  file: string;
  args: string[];
  /** Windows: the arguments are one quoted command line for cmd.exe. */
  verbatim?: boolean;
  /** The agent's command line this run was started with, as it was found (the full path). */
  program?: string;
  /** The wrapper's process id. */
  pid?: number;
  /** When `verify --run` took what the run brought: a run is taken once. */
  takenAt?: string;
  /** What it brought when it was taken: verdicts, or none. */
  outcome?: 'verdicts' | 'none';
  /** How many readers in a row brought no verdicts, and were told so, before this one was started. */
  failedBefore?: number;
  /** How many readers in a row were replaced without a word of failure (each had ended long before) up to this one. */
  quietRestarts?: number;
}

export interface ReaderResult {
  version: 1;
  run: string;
  code: number | null;
  timedOut: boolean;
  finishedAt: string;
  /** The program could not be started. */
  error?: string;
}

function stateDir(id: string): string {
  if (!validInvestigationId(id)) throw new Error('invalid investigation id');
  return path.join(investigationsDir(), id);
}

export function readerRunPath(id: string): string {
  return path.join(stateDir(id), 'reader-run.json');
}

export function readerFile(id: string, run: string, what: 'out' | 'err' | 'last.txt' | 'result.json'): string {
  if (!/^[0-9a-f]{12}$/.test(run)) throw new Error('invalid run name');
  return path.join(stateDir(id), 'reader', `${run}.${what}`);
}

/** The reader's text, where a reader session can read it. */
export function readerTextPath(id: string): string {
  return path.join(workDir(id), 'second-reader.txt');
}

export function loadReaderRun(id: string): ReaderRun | null {
  const r = readJsonOr<ReaderRun | null>(readerRunPath(id), null);
  return r && r.version === 1 && r.investigation === id && typeof r.run === 'string' && /^[0-9a-f]{12}$/.test(r.run) && isReaderAgent(r.agent) ? r : null;
}

export function loadReaderResult(id: string, run: string): ReaderResult | null {
  const r = readJsonOr<ReaderResult | null>(readerFile(id, run, 'result.json'), null);
  return r && r.version === 1 && r.run === run ? r : null;
}

// ---------------------------------------------------------------------------
// which program, and how it is started
// ---------------------------------------------------------------------------

/**
 * The names an agent's command line goes by. Devin's command line is `devin`; the edition an organisation installs
 * from its own Devin site can carry a name of its own, and `devin-fed` is the one known (seen on a user's laptop,
 * where `devin` was a different, signed-out program). All of them are looked for.
 */
export function commandNames(agent: ReaderAgent): string[] {
  return agent === 'devin' ? ['devin', 'devin-fed'] : [agent];
}

/** The command a program is called by: its file name without the ending (`C:\\x\\devin-fed.exe` is `devin-fed`). */
export function commandOf(program: string): string {
  return (program.split(/[\\/]/).pop() ?? program).replace(/\.(?:exe|cmd|bat)$/i, '');
}

/**
 * The full path of an agent's command line, or null. On Windows `where` lists every match: a real program first
 * (`.exe`), then a command script (`.cmd`, `.bat`); a file without one of these endings is a shell script for another
 * shell and is left out.
 */
export function resolveAgentProgram(agent: ReaderAgent, platform: NodeJS.Platform = process.platform, lookup: (cmd: string) => string[] = whereAll, name: string = agent): string | null {
  const found = lookup(name);
  if (platform !== 'win32') return found[0] ?? null;
  const by = (ext: RegExp) => found.find((f) => ext.test(f));
  return by(/\.exe$/i) ?? by(/\.(cmd|bat)$/i) ?? null;
}

function whereAll(cmd: string): string[] {
  const r = runSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { timeoutMs: 5000 });
  if (r.code !== 0) return [];
  return r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** How an agent's command line was found. */
export type FoundBy = 'path' | 'install' | 'session';

export interface AgentProgram {
  program: string;
  by: FoundBy;
}

/** Version folder names, the newest first ("3000.17.20" before "3000.9.1"); names that are no version are left out. */
export function newestFirst(names: string[]): string[] {
  const parts = (n: string): number[] => n.split('.').map(Number);
  return names
    .filter((n) => /^\d+(\.\d+)*$/.test(n))
    .sort((a, b) => {
      const x = parts(a);
      const y = parts(b);
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        const d = (y[i] ?? 0) - (x[i] ?? 0);
        if (d) return d;
      }
      return 0;
    });
}

function listNames(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Where an agent's own installer puts its command line, the likeliest first. `PATH` does not always show it: a desktop
 * app that was started before the installer changed `PATH`, or from the dock, runs its commands with the old one.
 *
 * Devin (the install scripts of its command-line tool, read 2026-12-15): on Windows
 * `%LOCALAPPDATA%\devin\cli\bin\devin.exe`, a copy of `...\cli\_versions\<version>\bin\devin.exe`; elsewhere
 * `~/.local/bin/devin`, a link to `$XDG_DATA_HOME/devin/cli/_versions/current/bin/devin`. For every agent: the user's
 * own `~/.local/bin`.
 */
/**
 * The folders of the user's own PATH as Windows keeps it (`HKCU\\Environment`), from what `reg query` prints. An
 * installer adds its folder there, and a program that was started before that (a desktop app, and every session in
 * it) still runs with the PATH from before.
 */
export function userPathDirs(printed: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(printed);
  if (!m) return [];
  const filled = (d: string): string => d.replace(/%([^%]+)%/g, (all: string, name: string) => env[name] ?? env[name.toUpperCase()] ?? all);
  return [...new Set(m[1].split(';').map((d) => filled(d.trim())).filter((d) => d && !d.includes('%') && path.win32.isAbsolute(d)))];
}

function windowsUserPath(): string[] {
  if (process.platform !== 'win32') return [];
  try {
    const r = runSync('reg', ['query', 'HKCU\\Environment', '/v', 'Path'], { timeoutMs: 5000 });
    return r.code === 0 ? userPathDirs(r.stdout) : [];
  } catch {
    return [];
  }
}

export function installPlaces(
  agent: ReaderAgent,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = userHome(),
  list: (dir: string) => string[] = listNames,
  userDirs: string[] = platform === 'win32' ? windowsUserPath() : [],
): string[] {
  const win = platform === 'win32';
  const P = win ? path.win32 : path.posix;
  const exe = (name: string): string => (win ? `${name}.exe` : name);
  const names = commandNames(agent);
  const places: string[] = [];
  if (agent === 'devin') {
    const data = win ? env.LOCALAPPDATA : env.XDG_DATA_HOME || (home ? P.join(home, '.local', 'share') : '');
    if (data && P.isAbsolute(data)) {
      // every edition installs under the folder `devin`; the public one in `cli`, another one in a folder beside it
      const space = P.join(data, 'devin');
      const versions = P.join(space, 'cli', '_versions');
      if (win) {
        const folders = ['cli', ...list(space).filter((n) => n !== 'cli' && /^[\w.-]+$/.test(n)).sort()];
        for (const f of folders) for (const n of names) places.push(P.join(space, f, 'bin', exe(n)));
        // the folders the user's own PATH names, whatever PATH this process was started with
        for (const d of userDirs) for (const n of names) places.push(P.join(d, exe(n)));
      } else places.push(...(home && P.isAbsolute(home) ? names.map((n) => P.join(home, '.local', 'bin', n)) : []), P.join(versions, 'current', 'bin', agent));
      for (const v of newestFirst(list(versions))) places.push(P.join(versions, v, 'bin', exe(agent)));
    }
  }
  if (agent !== 'devin' && win) for (const d of userDirs) for (const n of names) places.push(P.join(d, exe(n)));
  if (home && P.isAbsolute(home)) for (const n of names) places.push(P.join(home, '.local', 'bin', exe(n)));
  return [...new Set(places)];
}

export interface Proc {
  ppid: number;
  /** The full path of the program the process runs; empty when it cannot be told. */
  program: string;
}

/** Every process of the machine by id, from one listing: `ps` lines `pid ppid program`, or `pid|ppid|program` lines. */
export function parseProcs(text: string): Map<number, Proc> {
  const all = new Map<number, Proc>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s*[|\s]\s*(\d+)\s*[|\s]\s*(.*?)\s*$/.exec(line);
    if (m) all.set(Number(m[1]), { ppid: Number(m[2]), program: m[3] });
  }
  return all;
}

/** How a process and its parent are looked up on this machine. */
export function procLookup(platform: NodeJS.Platform = process.platform): (pid: number) => Proc | null {
  if (platform === 'linux') {
    return (pid) => {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        // the program's name sits in brackets and may hold anything: the fields are counted from the last one
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        let program = '';
        try {
          program = fs.readlinkSync(`/proc/${pid}/exe`);
        } catch {
          /* another user's process */
        }
        return Number.isInteger(ppid) ? { ppid, program } : null;
      } catch {
        return null;
      }
    };
  }
  let all: Map<number, Proc> | null = null;
  return (pid) => {
    if (!all) {
      const r =
        platform === 'win32'
          ? // an inline command: it runs where script files are switched off
            runSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process | ForEach-Object { '{0}|{1}|{2}' -f $_.ProcessId, $_.ParentProcessId, $_.ExecutablePath }"], { timeoutMs: 20_000 })
          : runSync('ps', ['-axo', 'pid=,ppid=,comm='], { timeoutMs: 5000 });
      all = r.code === 0 ? parseProcs(r.stdout) : new Map();
    }
    return all.get(pid) ?? null;
  };
}

/**
 * The programs above this process, the nearest first: the shell that ran the command, the agent that ran the shell,
 * the app the agent runs in. An agent's session that calls the harness is one of them.
 */
export function ancestorPrograms(platform: NodeJS.Platform = process.platform, from: number = process.ppid, lookup: (pid: number) => Proc | null = procLookup(platform)): string[] {
  const programs: string[] = [];
  const seen = new Set<number>();
  for (let pid = from, i = 0; pid > 1 && i < 24 && !seen.has(pid); i++) {
    seen.add(pid);
    const p = lookup(pid);
    if (!p) break;
    if (p.program) programs.push(p.program);
    pid = p.ppid;
  }
  return programs;
}

function isProgramFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** What a Windows program is built as: 2 a program with windows, 3 a command line. Null when the file is no program. */
export function peSubsystem(head: Buffer): number | null {
  if (head.length < 0x40 || head.toString('latin1', 0, 2) !== 'MZ') return null;
  const pe = head.readUInt32LE(0x3c);
  // signature (4), file header (20), then the subsystem at byte 68 of the header that follows
  const at = pe + 4 + 20 + 68;
  if (pe <= 0 || at + 2 > head.length || head.toString('latin1', pe, pe + 4) !== 'PE\0\0') return null;
  return head.readUInt16LE(at);
}

function readHead(file: string, bytes = 4096): Buffer {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(bytes);
      return buf.subarray(0, fs.readSync(fd, buf, 0, bytes, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return Buffer.alloc(0);
  }
}

/**
 * A desktop app's own program and no command line: given a task it would open a window and answer nothing. A desktop
 * app may carry its agent's name, so a program found above this process is not started when it is the main program of
 * a macOS app bundle, when the files of a browser-based app lie beside it (`resources.pak`, `icudtl.dat`, a `resources`
 * folder with the app in it), or, on Windows, when it is not built as a command line.
 */
export function looksLikeApp(program: string, platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = fs.existsSync, head: (file: string) => Buffer = readHead): boolean {
  if (platform === 'darwin' && /\.app\/Contents\/MacOS\/[^/]+$/.test(program)) return true;
  const P = platform === 'win32' ? path.win32 : path.posix;
  const dir = P.dirname(program);
  if (['resources.pak', 'icudtl.dat', P.join('resources', 'app.asar'), P.join('resources', 'app')].some((f) => exists(P.join(dir, f)))) return true;
  return platform === 'win32' && peSubsystem(head(program)) !== 3;
}

export interface FindOptions {
  platform?: NodeJS.Platform;
  lookup?: (cmd: string) => string[];
  places?: string[];
  ancestors?: () => string[];
  isFile?: (file: string) => boolean;
  isApp?: (file: string) => boolean;
}

/**
 * The command lines of an agent on this machine, the likeliest first: those on `PATH` (under each name the agent's
 * command goes by); then the ones where its installer puts them (for each name the first copy that is there); then
 * the program this very session runs from, when it carries the agent's name and is a command line (the agent called
 * the harness, so a fresh session of the same program is a reader; a desktop app of that name is not one).
 */
export function agentPrograms(agent: ReaderAgent, o: FindOptions = {}): AgentProgram[] {
  const platform = o.platform ?? process.platform;
  const names = commandNames(agent);
  const all: AgentProgram[] = [];
  const same = (p: string): string => (platform === 'win32' ? p.toLowerCase() : p);
  const add = (program: string, by: FoundBy): void => {
    if (!all.some((x) => same(x.program) === same(program))) all.push({ program, by });
  };
  for (const n of names) {
    const onPath = resolveAgentProgram(agent, platform, o.lookup, n);
    if (onPath) add(onPath, 'path');
  }
  const isFile = o.isFile ?? isProgramFile;
  const fileName = (p: string): string => (p.split(/[\\/]/).pop() ?? '').toLowerCase();
  const had = new Set<string>();
  for (const p of o.places ?? installPlaces(agent, platform)) {
    if (had.has(fileName(p)) || !isFile(p)) continue;
    had.add(fileName(p));
    add(p, 'install');
  }
  const isApp = o.isApp ?? ((f: string) => looksLikeApp(f, platform));
  const named = new RegExp(`^(?:${names.join('|')})${platform === 'win32' ? '\\.exe' : ''}$`, 'i');
  for (const p of (o.ancestors ?? (() => ancestorPrograms(platform)))()) {
    if (named.test(p.split(/[\\/]/).pop() ?? '') && isFile(p) && !isApp(p)) add(p, 'session');
  }
  return all;
}

/** The first of them (see `agentPrograms`), or null when there is none. */
export function findAgentProgram(agent: ReaderAgent, o: FindOptions = {}): AgentProgram | null {
  return agentPrograms(agent, o)[0] ?? null;
}

/** Why no reader can be started with this agent, and what brings its command line. One paragraph for a message. */
export function noProgramReason(agent: ReaderAgent, platform: NodeJS.Platform = process.platform, places: string[] = installPlaces(agent, platform)): string {
  const where = agent === 'devin' && places[0] ? `, it is not where its installer puts it (${places[0]})` : '';
  const how =
    agent === 'devin'
      ? " The Devin desktop app may not bring this command with it; the Devin command-line tool does (its install is one line in Devin's documentation; sign in to it once with `devin auth login`). The harness then finds it, with nothing else to set."
      : '';
  const also = commandNames(agent).filter((n) => n !== agent);
  return `no \`${agent}\` command was found on this machine${also.length ? ` (nor ${also.map((n) => `\`${n}\``).join(', ')}, as an organisation's edition is called)` : ''}: it is not on PATH${where}, and the program this session runs from is not called \`${agent}\`.${how}`;
}

/** One argument for a cmd.exe command line. Null when it holds a character that cannot be passed safely. */
export function cmdQuote(arg: string): string | null {
  // cmd.exe expands %VAR% inside quotes too, and has no escape for a quote that holds everywhere: such an argument is
  // not passed at all (the caller falls back to the printed text)
  if (/["%\r\n]/.test(arg)) return null;
  if (/^[A-Za-z0-9_\-.:\\/=@]+$/.test(arg)) return arg;
  // a backslash before the closing quote would escape it for the program that reads the line
  return `"${arg.replace(/\\+$/, (m) => m + m)}"`;
}

export interface StartPlan {
  file: string;
  args: string[];
  verbatim: boolean;
}

/**
 * How a program is started with these arguments. A Windows command script cannot be started directly: it goes through
 * cmd.exe as one quoted line. Null when an argument cannot be quoted for that.
 */
export function startPlan(program: string, args: string[], platform: NodeJS.Platform = process.platform, comspec: string = process.env.ComSpec || 'cmd.exe'): StartPlan | null {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(program)) return { file: program, args, verbatim: false };
  const parts = [program, ...args].map(cmdQuote);
  if (parts.some((x) => x === null)) return null;
  return { file: comspec, args: ['/d', '/s', '/c', `"${parts.join(' ')}"`], verbatim: true };
}

/** The one-line task a reader session is started with: short, and free of characters a command line could trip over. */
export function readerTask(textFile: string): string {
  return `Read the file ${textFile} and do exactly what it says. It is the whole task.`;
}

/**
 * The arguments for one reading. `dirs` are the folders outside the working folder that the reader has to read (the
 * inbox folder of the investigation; other repositories in scope).
 */
export function readerArgs(agent: ReaderAgent, task: string, dirs: string[], lastFile: string): string[] {
  if (agent === 'claude') {
    return [
      '-p',
      task,
      '--output-format',
      'json',
      '--max-turns',
      String(READER_TURNS),
      // nothing is approved in a headless session; the reader's own edit tools are off altogether
      '--permission-mode',
      'default',
      ...dirs.flatMap((d) => ['--add-dir', d]),
      '--disallowedTools',
      'Edit',
      'Write',
      'MultiEdit',
      'NotebookEdit',
    ];
  }
  if (agent === 'devin') return ['-p', task];
  // codex exec reads in its read-only sandbox by default; the last message goes to a file
  return ['exec', '--skip-git-repo-check', '-o', lastFile, task];
}

/** Variables of the calling agent's own session that a fresh session of it must not inherit. */
const SESSION_VARS = /^(CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CLAUDE_CODE_SESSION_ID|CLAUDE_CODE_SSE_PORT|CLAUDE_CODE_CHILD_SESSION|DEVIN_TRACEPARENT|NODE_TEST_CONTEXT)$/;

export function readerEnv(agent: ReaderAgent, investigation: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !SESSION_VARS.test(k)) env[k] = v;
  env.HARNESS_AGENT = agent;
  // a mark for whatever runs in that session (the user's own hooks, a test): this is a reader the harness started
  env.HARNESS_READER = investigation;
  return env;
}

// ---------------------------------------------------------------------------
// signed in?
// ---------------------------------------------------------------------------

/**
 * The sign-in menu of Devin's command line, as a session that nobody is signed in to prints it: its question and its
 * choices (wording read from the program, 3000.17.20). Both are asked for, so that a reader which only quotes one of
 * them from the code it reads is not taken for one that waits at the menu.
 */
const SIGN_IN_QUESTION = /How would you like to log in\?/i;
const SIGN_IN_CHOICE = /Log in with (?:browser|Windsurf)|Paste a token manually/i;

/** Whether an agent's command line is signed in: a no only when the program itself says so. */
export type SignIn = 'in' | 'out' | 'unknown';

/**
 * What `devin auth status` printed, read as an answer. Nobody signed in: "Not logged in." (with exit code 0, so the
 * words are what counts). Anything that says neither way is unknown, and unknown is never treated as a no.
 */
export function signInOf(agent: ReaderAgent, said: string): SignIn {
  if (agent !== 'devin') return 'unknown';
  const text = said.replace(ANSI, '');
  if (/\bnot\s+(?:logged|signed)[\s-]+in\b/i.test(text)) return 'out';
  // asked for its status, it shows the sign-in menu: the same answer
  if (SIGN_IN_QUESTION.test(text) && SIGN_IN_CHOICE.test(text)) return 'out';
  return /\b(?:logged|signed)[\s-]+in\b/i.test(text) ? 'in' : 'unknown';
}

/**
 * Ask the agent's command line whether it is signed in, without starting a session. Devin's print mode, started where
 * nobody is signed in, shows its sign-in menu and waits for an answer nobody can give (seen on Windows: it stayed there
 * until the reading's time limit); `devin auth status` says so in a moment. Other agents are not asked.
 */
export function signedIn(agent: ReaderAgent, program: string, base: NodeJS.ProcessEnv = process.env): SignIn {
  if (agent !== 'devin') return 'unknown';
  const plan = startPlan(program, ['auth', 'status']);
  if (!plan) return 'unknown';
  const env = readerEnv(agent, '', base);
  delete env.HARNESS_READER;
  try {
    const r = spawnSync(plan.file, plan.args, { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: plan.verbatim, env });
    // what it printed counts even when it was ended for taking too long (a menu that waits); "signed in" only from
    // a program that answered and ended by itself
    const said = signInOf(agent, `${r.stdout ?? ''}\n${r.stderr ?? ''}`);
    return r.error && said !== 'out' ? 'unknown' : said;
  } catch {
    return 'unknown';
  }
}

/**
 * Which of an agent's command lines to start a reader with. One that says somebody is signed in comes first; one that
 * says neither way is taken next (asked or not, it may well work); one that says nobody is signed in is never started.
 */
export interface ProgramChoice {
  /** The one to start. Null when there is none, or when every one says nobody is signed in. */
  program: AgentProgram | null;
  sign: SignIn;
  /** Others that did not say no, in order: tried when the chosen one stops at its sign-in menu all the same. */
  spare: AgentProgram[];
  /** Those that said nobody is signed in. */
  out: AgentProgram[];
}

export function chooseAmong(agent: ReaderAgent, all: AgentProgram[], asked: (agent: ReaderAgent, program: string) => SignIn = signedIn): ProgramChoice {
  const unknown: AgentProgram[] = [];
  const out: AgentProgram[] = [];
  for (const c of all) {
    const said = asked(agent, c.program);
    if (said === 'in') return { program: c, sign: 'in', spare: unknown, out };
    (said === 'out' ? out : unknown).push(c);
  }
  if (unknown.length) return { program: unknown[0], sign: 'unknown', spare: unknown.slice(1), out };
  return { program: null, sign: all.length ? 'out' : 'unknown', spare: [], out };
}

/**
 * Why there is no reader from a command line that nobody is signed in to, and the one thing that mends it. `status`:
 * the programs said so when asked, and no reader was started. `menu`: a reader was started and stopped at the sign-in
 * menu. `programs`: the command lines it is about, as they were found.
 */
export function notSignedInReason(agent: ReaderAgent, how: 'status' | 'menu' = 'status', programs: string[] = []): string {
  const names = [...new Set(programs.map(commandOf).filter((n) => /^[\w.-]+$/.test(n)))];
  if (!names.length) names.push(agent);
  const where = programs.length ? ` (${programs.join(', ')})` : '';
  // an organisation's edition is a program of its own: a `devin` beside it is not the one its people sign in to
  const edition = commandNames(agent).filter((n) => !names.includes(n));
  const other = edition.length ? ` Where the organisation's edition goes by a name of its own (${edition.map((n) => `\`${n}\``).join(', ')}), that is the one to install and sign in to: the harness looks for it too.` : '';
  const mend = `The user signs in once, in a terminal of their own${names.length > 1 ? ', to the one their organisation uses' : ''}: ${names.map((n) => `\`${n} auth login\``).join(' or ')}.${other} Tell them so; after that the harness starts the reader.`;
  if (how === 'menu') return `the reader stopped at the sign-in menu of \`${names[0]}\`${where} and was ended: nobody is signed in to that command line. ${mend}`;
  if (names.length > 1) return `no \`${agent}\` command line here is signed in${where}: ${names.map((n) => `\`${n} auth status\``).join(' and ')} say so, and a reader started with one of them would stop at its sign-in menu. ${mend}`;
  return `the \`${names[0]}\` command line here${where} is not signed in (\`${names[0]} auth status\` says so), and a reader started with it would stop at its sign-in menu. ${mend}`;
}

/** A reader that stopped at its program's sign-in menu: it waits for an answer nobody can give. */
export function waitsForSignIn(run: ReaderRun): boolean {
  if (run.agent !== 'devin') return false;
  const said = readerTail(run, 2000);
  return SIGN_IN_QUESTION.test(said) && SIGN_IN_CHOICE.test(said);
}

// ---------------------------------------------------------------------------
// start, wait, read the answer
// ---------------------------------------------------------------------------

export function newRunName(): string {
  return [...Array(12)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');
}

/** A process with this id is alive (as far as this process may tell). */
export function alive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Start the wrapper for a run, detached: it starts the agent's command line, keeps what it prints, and writes the
 * result file when it ends. Returns the wrapper's process id, or an error line.
 */
export function startReader(run: ReaderRun, text: string, wrapper: string = path.join(__dirname, 'readerchild.js')): { ok: true; pid: number } | { ok: false; reason: string } {
  try {
    fs.mkdirSync(path.dirname(readerFile(run.investigation, run.run, 'out')), { recursive: true });
    writeTextAtomic(readerTextPath(run.investigation), text);
    writeJson(readerRunPath(run.investigation), run);
    const child = spawn(process.execPath, [wrapper, readerRunPath(run.investigation), run.run], { detached: true, stdio: 'ignore', windowsHide: true, cwd: run.cwd, env: readerEnv(run.agent, run.investigation) });
    if (!child.pid) return { ok: false, reason: 'the reader process did not start' };
    child.unref();
    writeJson(readerRunPath(run.investigation), { ...run, pid: child.pid });
    return { ok: true, pid: child.pid };
  } catch (e) {
    return { ok: false, reason: (e as Error).message.split('\n')[0] };
  }
}

/**
 * End a run that nobody waits for any more (its report changed). The wrapper ends the session it runs when it is asked
 * to stop; on Windows a process cannot be asked, so the wrapper and all it started are ended together.
 */
export function endReader(run: ReaderRun): void {
  if (!alive(run.pid)) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(run.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000, stdio: 'ignore' });
    else process.kill(run.pid as number, 'SIGTERM');
  } catch {
    /* it ends at its wall time */
  }
}

export type ReaderState = { state: 'done'; result: ReaderResult } | { state: 'running' } | { state: 'lost' };

/** Where a run stands: ended (the wrapper wrote how), still going, or gone without a word. */
export function readerState(run: ReaderRun, now: Date = new Date()): ReaderState {
  const result = loadReaderResult(run.investigation, run.run);
  if (result) return { state: 'done', result };
  const age = now.getTime() - Date.parse(run.startedAt);
  // the wrapper ends a reading at its wall time and then writes the result: a minute more is slack for that
  if (alive(run.pid) && age < run.wallMs + 60_000) return { state: 'running' };
  // the wrapper may have written the result between the two looks
  const late = loadReaderResult(run.investigation, run.run);
  return late ? { state: 'done', result: late } : { state: 'lost' };
}

/** A reader that ended this long ago without verdicts is past: the next `verify --run` starts a new one. */
export const READER_STALE_MS = 10 * 60_000;
/** After this many replacements in a row, a reader that ended long ago is told as a failure again, not replaced. */
export const READER_QUIET_RESTARTS = 2;

export type ReaderEnd = 'lost' | 'error' | 'timeout' | 'no-verdicts';

/**
 * A run that ended without verdicts a while ago and was never taken (the session that started it went another way,
 * or the review was left and started again). Its failure is not news of this reading: the harness, the sign-in or
 * the machine may have changed since, so the caller starts a new reader. `null` when the run is not that: still
 * going, ended a moment ago (the session that waits for it is told), or ended with verdicts (they are taken, however
 * old).
 */
export function staleFailure(run: ReaderRun, now: Date = new Date()): { how: ReaderEnd; endedAt: number } | null {
  const s = readerState(run, now);
  if (s.state === 'running') return null;
  let how: ReaderEnd;
  let endedAt: number;
  if (s.state === 'lost') {
    // when it went is not known: not before its start, and it is past for sure once its time limit is long over
    how = 'lost';
    endedAt = Date.parse(run.startedAt) + run.wallMs;
  } else {
    const done = Date.parse(s.result.finishedAt);
    endedAt = Number.isFinite(done) ? done : Date.parse(run.startedAt);
    if (s.result.error) how = 'error';
    else if (s.result.timedOut) how = 'timeout';
    else if (verdictsIn(readerAnswer(run).text)) return null;
    else how = 'no-verdicts';
  }
  if (!Number.isFinite(endedAt) || now.getTime() - endedAt < READER_STALE_MS) return null;
  return { how, endedAt };
}

export async function waitForReader(run: ReaderRun, waitMs: number, tickMs = 400, stuck: () => boolean = () => false): Promise<ReaderState> {
  const until = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const s = readerState(run);
    // a reader that waits for an answer nobody can give is not waited for (the caller ends it)
    if (s.state !== 'running' || Date.now() >= until || stuck()) return s;
    await new Promise((r) => setTimeout(r, tickMs));
  }
}

function readCapped(file: string, max = 8 * 1024 * 1024): string {
  try {
    const st = fs.statSync(file);
    if (st.size <= max) return fs.readFileSync(file, 'utf8');
    // the answer is at the end
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(max);
      fs.readSync(fd, buf, 0, max, st.size - max);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export interface ReaderAnswer {
  /** The session's last message, as far as the command line gives it. */
  text: string;
  /** The session's own id, when the command line names one. */
  session?: string;
  turns?: number;
  costUsd?: number;
  /** Tool calls the session was refused (claude names them). */
  denied?: number;
  /** A line about how the session ended, when it did not end well. */
  trouble?: string;
}

/** Colour and cursor codes a command line may print although nobody watches. */
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * The folder the harness starts Devin's readers in: one folder of the harness's own, the same for every reading. Devin's
 * command line works without a person only in a folder it was told to trust ("Refusing to run in an untrusted
 * workspace"), and the folder of a reading is a new one each time (the checkout of a pull request, made by the harness).
 * So the readers start here, the user tells Devin once that this folder is trusted, and the reader is given the full
 * path of everything it reads. The folder lies in the harness home, which no agent session writes to, and holds one
 * note and nothing a session would load as settings.
 */
export function readerRoom(): string {
  return path.join(harnessHome(), 'reader-room');
}

const ROOM_NOTE = `The harness starts second readers here: fresh sessions of the Devin command line that read a report a second time.

This folder holds no code and no settings. A reader is given the full path of everything it reads.

Devin's command line works without a person only in a folder it was told to trust. To tell it so, once:
start it in this folder in a terminal of your own, answer its question about trusting the folder with yes, and leave.
`;

/** Make the readers' folder when it is not there. Null when it cannot be made. */
export function ensureReaderRoom(): string | null {
  const room = readerRoom();
  try {
    fs.mkdirSync(room, { recursive: true });
    const note = path.join(room, 'README.txt');
    if (!fs.existsSync(note)) fs.writeFileSync(note, ROOM_NOTE);
    return room;
  } catch {
    return null;
  }
}

/** Where the harness keeps what it saw of the readers' folder: whether a reader has worked there. */
function roomSeenPath(): string {
  return path.join(harnessHome(), 'reader-room.json');
}

/** A Devin reader has worked in the readers' folder (so Devin trusts it), as far as the harness has seen. */
export function readerRoomWorked(): boolean {
  const seen = readJsonOr<{ worked?: unknown; room?: unknown } | null>(roomSeenPath(), null);
  return !!seen && seen.worked === true && seen.room === readerRoom();
}

/** Note what a reader in the readers' folder showed: it worked there, or Devin refused the folder. */
export function noteReaderRoom(worked: boolean): void {
  try {
    if (worked) writeJson(roomSeenPath(), { version: 1, room: readerRoom(), worked: true, at: new Date().toISOString() });
    else fs.rmSync(roomSeenPath(), { force: true });
  } catch {
    /* a note that cannot be kept changes no reading */
  }
}

/**
 * The folder a reader session is started in: the folder of the reading; for Devin the readers' folder (see
 * `readerRoom`), and the folder of the reading only when that one cannot be made.
 */
export function readerCwd(agent: ReaderAgent, folder: string): string {
  return agent === 'devin' ? ensureReaderRoom() ?? folder : folder;
}

/** A Devin reader that ended because Devin does not trust the folder it was started in. */
export function refusedUntrusted(run: ReaderRun): boolean {
  if (run.agent !== 'devin') return false;
  const said = (['out', 'err'] as const).map((w) => readCapped(readerFile(run.investigation, run.run, w), 64 * 1024)).join('\n').replace(ANSI, '');
  return /Refusing to run in an untrusted workspace/i.test(said);
}

/** The one step that has Devin trust a folder, as commands for a terminal. */
export function trustSteps(folder: string, command: string): string {
  return `cd "${folder}", then \`${command}\`, yes to its question about trusting the folder, then leave it (/exit)`;
}

/** Why a reader ended at Devin's trust check, and the one thing that mends it. */
export function untrustedReason(run: ReaderRun): string {
  const command = commandOf(run.program ?? run.agent);
  return `the \`${command}\` command line has not been told to trust the folder the harness starts its readers in (${run.cwd}), and it works in no folder without a person before that. The user does that once, in a terminal of their own: ${trustSteps(run.cwd, command)}. The folder is the harness's own and holds no code. Tell them so; after that the harness starts the reader.`;
}

/** What the reader session said, from the files of its run. */
export function readerAnswer(run: ReaderRun): ReaderAnswer {
  const out = readCapped(readerFile(run.investigation, run.run, 'out')).replace(ANSI, '');
  if (run.agent === 'claude') {
    // one JSON object, on the last line that holds one
    const lines = out.trim().split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const j = JSON.parse(lines[i]) as { result?: unknown; session_id?: unknown; num_turns?: unknown; total_cost_usd?: unknown; permission_denials?: unknown; is_error?: unknown; subtype?: unknown };
        if (!j || typeof j !== 'object') continue;
        const sub = typeof j.subtype === 'string' ? j.subtype : '';
        return {
          text: typeof j.result === 'string' ? j.result : '',
          ...(typeof j.session_id === 'string' && j.session_id ? { session: j.session_id } : {}),
          ...(typeof j.num_turns === 'number' ? { turns: j.num_turns } : {}),
          ...(typeof j.total_cost_usd === 'number' ? { costUsd: j.total_cost_usd } : {}),
          ...(Array.isArray(j.permission_denials) ? { denied: j.permission_denials.length } : {}),
          ...(j.is_error === true || /max_turns|error/i.test(sub) ? { trouble: sub.includes('max_turns') ? `it stopped after ${READER_TURNS} steps without an answer` : `the session ended with an error${sub ? ` (${sub.slice(0, 60)})` : ''}` } : {}),
        };
      } catch {
        /* the line before */
      }
    }
    return { text: out };
  }
  if (run.agent === 'codex') {
    const last = readCapped(readerFile(run.investigation, run.run, 'last.txt')).replace(ANSI, '');
    return { text: last.trim() ? last : out };
  }
  return { text: out };
}

/**
 * The last thing a session printed, for the message about a reader that was ended at its time limit: what it was at,
 * or was waiting for. Its messages first (standard output), else its errors; "" when it printed nothing.
 */
export function readerTail(run: ReaderRun, max = 300): string {
  const clean = (what: 'out' | 'err'): string => readCapped(readerFile(run.investigation, run.run, what), 64 * 1024).replace(ANSI, '').replace(/\s+/g, ' ').trim();
  const text = clean('out') || clean('err');
  return text.length > max ? text.slice(text.length - max) : text;
}

/** The first lines a session printed as errors, for a message (never a transcript). */
export function readerErrors(run: ReaderRun, max = 300): string {
  const err = readCapped(readerFile(run.investigation, run.run, 'err'), 64 * 1024);
  const out = err.trim() ? err : readCapped(readerFile(run.investigation, run.run, 'out'), 64 * 1024);
  return out.replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * The verdicts in a reader's last message: the last JSON object in it that carries a `verdicts` list, as text.
 * Readers put prose around it, or a code fence; neither matters. Null when there is none.
 */
export function verdictsIn(all: string): string | null {
  // the answer is at the end; a session that prints everything it read is not searched from its first line
  const text = all.length > VERDICTS_SCAN ? all.slice(all.length - VERDICTS_SCAN) : all;
  let found: string | null = null;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    const end = closing(text, i);
    if (end < 0) continue;
    const piece = text.slice(i, end + 1);
    try {
      const j = JSON.parse(piece) as { verdicts?: unknown };
      if (j && typeof j === 'object' && Array.isArray(j.verdicts)) {
        found = piece;
        i = end;
      }
    } catch {
      /* not JSON from here: the next brace */
    }
  }
  return found;
}

const VERDICTS_SCAN = 512 * 1024;

/** The index of the brace that closes the one at `from`, with strings skipped; -1 when there is none. */
function closing(text: string, from: number): number {
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}
