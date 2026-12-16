/**
 * A second reader the harness starts itself (`harness investigate verify --run`, src/investigate/readerrun.ts): which
 * program is started and how, what the reader is given, how its verdicts come back, and what happens when it is
 * slow, brings nothing, cannot be started, or changes the code it reads. The agent's command line is a stand-in
 * program here: no agent session is started. All names and comments are invented.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../../../src/commands/investigate';
import { setHttpGet, setHttpPost, setHttpQuery, type HttpGet } from '../../../src/lib/http';
import { saveGithubCredentials } from '../../../src/github/token';
import { parseReport } from '../../../src/investigate/report';
import { agentPrograms, alive, ancestorPrograms, chooseAmong, readerRunPath, staleFailure, commandNames, commandOf, cmdQuote, findAgentProgram, installPlaces, loadReaderResult, loadReaderRun, looksLikeApp, newestFirst, noProgramReason, notSignedInReason, parseProcs, peSubsystem, readerAnswer, readerCwd, readerRoom, readerRoomWorked, refusedUntrusted, noteReaderRoom, trustSteps, untrustedReason, userPathDirs, readerArgs, readerFile, readerTask, readerTextPath, resolveAgentProgram, signInOf, signedIn, startPlan, verdictsIn, type Proc, type ReaderRun, waitsForSignIn, type SignIn } from '../../../src/investigate/readerrun';
import { loadVerdicts, verifyPrompt } from '../../../src/investigate/verify';
import { investigateCalls, isWriter, noteInvestigateCall } from '../../../src/investigate/who';
import { promptSnapPath, repliesMdPath, reportPath, verdictsPath, workDir } from '../../../src/investigate/store';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { runAsync, which } from '../../../src/lib/exec';
import { capture } from '../commands/capture';
import { git, tempHome, type TempHome } from '../lifecycle/helpers';
import { FAKE } from './fake-agent';
import { appRepo, investigation, report, writeReport } from './helpers';
import { GH_TOKEN, HOST, PR_URL, type PrFixture } from './review-helpers';
import { STOCK_FIXED, repliesFixture, repliesGithub, repliesQuery, repliesReport, threadsJson } from './replies-helpers';

let h: TempHome;
let fx: PrFixture;
let id = '';
let bin = '';
let log = '';
const ENV_NAMES = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'HARNESS_JIRA_TOKEN', 'HARNESS_AGENT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'DEVIN_PROJECT_DIR'];
const FAKE_NAMES = ['FAKE_READER', 'FAKE_READER_LOG', 'FAKE_READER_DELAY_MS', 'FAKE_READER_EDIT', 'FAKE_READER_AUTH', 'FAKE_READER_DEVIN', 'FAKE_READER_DEVIN_FED', 'FAKE_READER_AUTH_DEVIN', 'FAKE_READER_AUTH_DEVIN_FED'];
const savedEnv: Record<string, string | undefined> = {};
const cwd0 = process.cwd();
const path0 = process.env.PATH ?? '';
const posted: string[] = [];
// the stand-in is a script with a `#!` line: a Windows machine does not run it
const skip = process.platform === 'win32' ? 'the stand-in agent program is a shell script' : false;

setHttpGet(async () => {
  throw new Error('network disabled in tests');
});
setHttpPost(async (url) => {
  posted.push(url);
  throw new Error('nothing may be posted');
});
setHttpQuery(repliesQuery());


async function run(...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const get: HttpGet = repliesGithub(fx, threadsJson(fx), {});
  const restoreGet = setHttpGet(get);
  const restoreQuery = setHttpQuery(repliesQuery());
  try {
    return await capture(() => main(argv));
  } finally {
    setHttpGet(restoreGet);
    setHttpQuery(restoreQuery);
  }
}
/**
 * `verify --run` as a process of its own: it waits on timers, and output captured in this process meanwhile would
 * swallow the test runner's own lines.
 */
async function launch(...argv: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const r = await runAsync(process.execPath, [path.join(__dirname, '../../../src/cli.js'), 'investigate', 'verify', ...argv], { cwd: h.workspace, env: process.env, timeoutMs: 120_000 });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}
const stock = () => path.join(fx.app, 'src/api/stock.ts');
const calls = (): Array<{ name: string; args: string[]; cwd: string; reader: string; agent: string; claudecode: string }> =>
  fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const fake = (over: Record<string, string> = {}): void => {
  for (const n of FAKE_NAMES) delete process.env[n];
  process.env.FAKE_READER_LOG = log;
  Object.assign(process.env, over);
};

/** A round started afresh with a report that passes, and no reading, no reader run and no call on record. */
async function fresh(): Promise<void> {
  fs.writeFileSync(stock(), STOCK_FIXED);
  if (id) {
    for (const f of [verdictsPath(id), promptSnapPath(id), repliesMdPath(id), path.join(path.dirname(verdictsPath(id)), 'reader-run.json')]) fs.rmSync(f, { force: true });
    fs.rmSync(path.join(path.dirname(verdictsPath(id)), 'reader'), { recursive: true, force: true });
    for (const f of ['reviewed', 'changes.diff', 'second-reader.txt']) fs.rmSync(path.join(workDir(id), f), { recursive: true, force: true });
  }
  fs.rmSync(log, { force: true });
  const s = await run('start', '--replies', PR_URL, '--json');
  assert.equal(s.code, 0, s.stderr + s.stdout);
  id = JSON.parse(s.stdout).id;
  fs.writeFileSync(reportPath(id), repliesReport());
  const c = await run('check', id, '--json');
  assert.equal(c.code, 0, c.stdout);
  fake();
}

before(async () => {
  h = tempHome('harness-reader-run-');
  for (const n of [...ENV_NAMES, ...FAKE_NAMES]) {
    savedEnv[n] = process.env[n];
    delete process.env[n];
  }
  bin = path.join(h.root, 'bin');
  log = path.join(h.root, 'reader-calls.log');
  fs.mkdirSync(bin, { recursive: true });
  for (const n of ['claude', 'devin', 'codex']) fs.writeFileSync(path.join(bin, n), FAKE, { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${path0}`;
  fx = repliesFixture(h);
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, github: { baseUrl: `https://${HOST}` } }));
  saveGithubCredentials({ host: HOST, token: GH_TOKEN });
  process.chdir(h.workspace);
  if (!skip) await fresh();
});
after(() => {
  process.chdir(cwd0);
  process.env.PATH = path0;
  for (const n of [...ENV_NAMES, ...FAKE_NAMES]) {
    if (savedEnv[n] === undefined) delete process.env[n];
    else process.env[n] = savedEnv[n];
  }
  h.cleanup();
});

// ---------------------------------------------------------------------------
// The whole way, with a stand-in for the agent's command line
// ---------------------------------------------------------------------------

test('one command: the harness starts a fresh session, gives it the text as a file, takes its verdicts, and the round finishes with nobody opening anything', { skip }, async () => {
  await fresh();
  // the session that runs the command is an agent session itself: the reader must not inherit that
  process.env.CLAUDECODE = '1';
  const r = await launch(id, '--run', '--agent', 'claude');
  delete process.env.CLAUDECODE;
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Started a second reader for i-[0-9a-f]{10}: a fresh claude session reads 5 entries\. Waiting for it/);
  assert.match(r.stdout, /The reader finished after \d+ s, 4 steps\./);
  assert.match(r.stdout, /Recorded the second reading of i-[0-9a-f]{10}: holds 5, does not hold 0, cannot tell 0\./);
  assert.ok(r.stdout.includes(`Next: harness investigate check ${id}`));
  assert.doesNotMatch(r.stdout, /If you are the second reader/);

  // how the program was started: the task names the text file, the inbox folder is readable, the edit tools are off
  const [call] = calls();
  assert.equal(calls().length, 1);
  assert.deepEqual(call.args.slice(0, 2), ['-p', readerTask(readerTextPath(id))]);
  assert.deepEqual(call.args.slice(call.args.indexOf('--add-dir'), call.args.indexOf('--add-dir') + 2), ['--add-dir', workDir(id)]);
  assert.deepEqual(call.args.slice(call.args.indexOf('--disallowedTools')), ['--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
  assert.deepEqual(call.args.slice(call.args.indexOf('--permission-mode'), call.args.indexOf('--permission-mode') + 2), ['--permission-mode', 'default']);
  assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(fx.app), 'the reader works in the checkout');
  assert.deepEqual([call.reader, call.agent, call.claudecode], [id, 'claude', ''], 'the reader knows it is one, and is no child of the calling session');

  // what the reader was given: the text for a reader that answers in its last message, and the code as the reviewers saw it
  const text = fs.readFileSync(readerTextPath(id), 'utf8');
  assert.match(text, /^--- for the second reader ---$/m);
  assert.match(text, /The harness started this session for this one reading\. It is not a task/);
  assert.match(text, /Nobody can approve anything in this session\./);
  assert.match(text, /Your verdicts are this JSON, filled in:/);
  assert.match(text, /End your last message with that JSON, filled in, and write nothing after it\./);
  assert.doesNotMatch(text, /--from|Give this whole text|Write your verdicts as JSON to/);
  const reviewed = path.join(workDir(id), 'reviewed');
  assert.ok(text.includes(`The same without git: ${reviewed}${path.sep}<path> is a cited or changed file as the reviewers saw it`));
  const then = fs.readFileSync(path.join(reviewed, 'src/api/stock.ts'), 'utf8');
  assert.notEqual(then, STOCK_FIXED, 'the file as the reviewers saw it, not as it reads now');
  assert.equal(then, git(fx.app, ['show', `${fx.headSha}:src/api/stock.ts`]).stdout);
  assert.match(fs.readFileSync(path.join(workDir(id), 'changes.diff'), 'utf8'), /^diff --git a\/src\/api\/stock\.ts b\/src\/api\/stock\.ts$/m);

  // what is on record: every verdict is the launched reader's, under the harness's own name for the run
  const v = loadVerdicts(id)!;
  assert.equal(v.verdicts.length, 5);
  for (const x of v.verdicts) {
    assert.equal(x.launched, true);
    assert.match(x.by!.sessionId, /^reader-[0-9a-f]{12}$/, 'not the id the program reported: that may be the calling session\'s');
    assert.equal(x.by!.agent, 'claude');
  }
  const c = JSON.parse((await run('check', id, '--json')).stdout);
  assert.equal(c.ok, true);
  assert.equal(c.secondReading.reader, 'a second reader with fresh context');
  const fin = await run('finish', id);
  assert.equal(fin.code, 0, fin.stdout);
  const md = fs.readFileSync(repliesMdPath(id), 'utf8');
  assert.doesNotMatch(md, /no record of who|could not tell the second reader/);
  assert.deepEqual(posted, []);
});

test('the check and the reader text name the command first; the hook counts it as the author\'s step and tells the command which agent runs it', { skip }, async () => {
  await fresh();
  const c = await run('check', id);
  assert.ok(c.stdout.includes(`Next: harness investigate verify ${id} --run   (the harness starts a second reader with fresh context itself and takes its verdicts; \`finish\` waits for that reading), then: harness investigate finish ${id}`));
  const p = await run('verify', id);
  assert.ok(p.stdout.includes(`The harness can start this reader itself: \`harness investigate verify ${id} --run\`. When it cannot (it says so), give this`));
  assert.deepEqual(investigateCalls(`harness investigate verify ${id} --run`), [{ side: 'author', id, verb: 'verify' }]);
  assert.deepEqual(investigateCalls(`harness investigate verify ${id} --run --from v.json`).map((x) => x.side), ['reader'], 'a hand-over stays a hand-over, whatever else it says');
  // no --agent: the hook's note of this very call says which agent runs it, and that session is on the writer's side
  const WRITER = { sessionId: 'sess-main', agent: 'claude' as const, transcriptPath: '/t/main.jsonl' };
  noteInvestigateCall(`harness investigate verify ${id} --run`, { ...WRITER, tool: 'Bash' });
  const r = await launch(id, '--run');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(calls().length, 1);
  assert.equal(calls()[0].name, 'claude');
  assert.ok(isWriter(id, WRITER), 'the session that has the reader started is not that reader');
  // the stand-in reported the calling session's id as its own: the reading is not taken for the writer's own
  const again = JSON.parse((await run('check', id, '--json')).stdout);
  assert.equal(again.ok, true, JSON.stringify(again.problems));
  assert.equal(again.secondReading.reader, 'a second reader with fresh context');
  noteInvestigateCall(`harness investigate finish ${id}`, { ...WRITER, tool: 'Bash' });
  assert.equal((await run('finish', id)).code, 0);
});

test('a verdict that does not hold comes back like any other, and the check says so', { skip }, async () => {
  await fresh();
  fake({ FAKE_READER: 'wrong' });
  const r = await launch(id, '--run', '--agent', 'claude');
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /holds 4, does not hold 1, cannot tell 0\./);
  assert.match(r.stdout, /The entry for T1 does not hold: The cited line shows something else\./);
  const c = JSON.parse((await run('check', id, '--json')).stdout);
  assert.deepEqual(c.problems.map((x: { code: string }) => x.code), ['verdict-not-holds']);
  assert.ok(c.problems[0].fix.includes(`harness investigate verify ${id} --run`));
});

test('a reader that is still reading is waited for by the same command, run again: no second reader is started', { skip }, async () => {
  await fresh();
  fake({ FAKE_READER_DELAY_MS: '2500' });
  const first = await launch(id, '--run', '--agent', 'claude', '--wait', '0');
  assert.equal(first.code, 0, first.stdout);
  assert.match(first.stdout, /The reader is still reading \(\d+ s so far\)\. Nothing is recorded yet, and nothing is wrong\./);
  assert.ok(first.stdout.includes(`Next: run the same command again to wait for it: harness investigate verify ${id} --run`));
  // the agent is told how long this can take at most, and that the waiting is its own: it is not handed to the user
  assert.match(first.stdout, /A reading can take several minutes; one that takes longer than 20 min 0 s is ended by the harness \((19 min \d+ s|20 min 0 s) from now at the latest\)\./);
  assert.ok(first.stdout.endsWith("Keep doing that until it brings the reader's answer or says that the reader was ended. This waiting is part of your task: do not end your turn here, and do not leave the step to the user.\n"), first.stdout);
  assert.equal(loadVerdicts(id), null);
  const second = await launch(id, '--run', '--wait', '30');
  assert.equal(second.code, 0, second.stdout);
  assert.match(second.stdout, /A second reader for i-[0-9a-f]{10} is on its way already \(a claude session, started \d+ s ago\)/);
  assert.match(second.stdout, /Recorded the second reading/);
  assert.equal(calls().length, 1, 'one reader, started once');
  // the run was taken: the command run once more has nothing left to read
  const third = await launch(id, '--run', '--agent', 'claude');
  assert.equal(third.code, 0);
  assert.match(third.stdout, /all 5 entries were read a second time/);
  assert.equal(calls().length, 1);
});

test('a reader that reads an earlier state of the report is not waited for: a new one reads the report as it is', { skip }, async () => {
  await fresh();
  fake({ FAKE_READER_DELAY_MS: '4000' });
  assert.equal((await launch(id, '--run', '--agent', 'claude', '--wait', '0')).code, 0);
  const before = loadReaderRun(id)!;
  fs.writeFileSync(reportPath(id), repliesReport({ notChecked: '- The stock page itself: it is in another repository.\n- The session page: the same.' }).replace('Praise for the name; nothing is asked.', 'Praise for the name. Nothing is asked.'));
  fake();
  const r = await launch(id, '--run', '--agent', 'claude');
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /Started a second reader/);
  assert.notEqual(loadReaderRun(id)!.run, before.run);
  assert.equal(calls().length, 2);
  // the first reader is ended with its wrapper, not left reading for nobody
  assert.equal(loadReaderResult(id, before.run)?.error, 'ended by SIGTERM');
  // (a process that has ended can show for a moment more, until its parent has taken note)
  const gone = async (pid: number | undefined): Promise<boolean> => {
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    return !alive(pid);
  };
  assert.equal(await gone(before.pid), true, 'the wrapper of the first run');
  assert.equal(await gone((calls()[0] as { pid?: number }).pid), true, 'the session the first run started');
  const ids = parseReport(fs.readFileSync(reportPath(id), 'utf8'), 'replies').findings.map((f) => f.id).sort();
  assert.deepEqual(loadVerdicts(id)!.verdicts.map((x) => x.id).sort(), ids, 'the verdicts are for the report as it reads now');
});

test('a reader that was ended at its time limit: the message shows what it printed last, or says that it printed nothing', { skip }, async () => {
  // the wrapper's own result of a short reading, made the result of one that was ended at the limit
  const ended = async (out: string): Promise<{ code: number | null; stdout: string; stderr: string }> => {
    await fresh();
    fake({ FAKE_READER_DELAY_MS: '500' });
    assert.equal((await launch(id, '--run', '--agent', 'devin', '--wait', '0')).code, 0);
    const pending = loadReaderRun(id)!;
    const resultFile = readerFile(id, pending.run, 'result.json');
    for (let i = 0; i < 150 && !fs.existsSync(resultFile); i++) await new Promise((r) => setTimeout(r, 100));
    const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    fs.writeFileSync(resultFile, JSON.stringify({ ...result, code: null, timedOut: true }));
    fs.writeFileSync(readerFile(id, pending.run, 'out'), out);
    fs.writeFileSync(readerFile(id, pending.run, 'err'), '');
    return launch(id, '--run');
  };
  // a session that waits for an answer nobody can give says so in its last lines: colour codes and line ends taken out
  const waiting = await ended(`${'Reading the report. '.repeat(40)}\n\x1b[33mAllow this command?\x1b[0m (y/n) `);
  assert.equal(waiting.code, 1);
  assert.match(waiting.stdout, /The reader the harness started brought no verdicts: it did not finish within 20 min 0 s and was ended\. What it printed last: "[^"]{250,300}Allow this command\? \(y\/n\)"\n/);
  // one reader that failed: the next step is to start it again, and the other way is for a second failure
  assert.ok(waiting.stdout.endsWith(`Nothing was recorded. Next: start it again: harness investigate verify ${id} --run\nOne reader that failed does not settle it, and this step is yours: do not hand it to the user. The other way (give the text that \`harness investigate verify ${id}\` prints to a subagent or a new session) is for when a second reader fails as well.\n`), waiting.stdout);
  assert.equal(loadVerdicts(id), null);
  assert.ok(loadReaderRun(id)!.takenAt, 'what a run brought is taken once');
  const silent = await ended('');
  assert.equal(silent.code, 1);
  assert.match(silent.stdout, /it did not finish within 20 min 0 s and was ended\. It printed nothing in that time\.\n/);
});

test('devin is not signed in: no reader is started and the command says so at once; a reader that stops at the sign-in menu is ended and not waited for', { skip }, async () => {
  await fresh();
  // the program is asked first: "Not logged in." (its exit code is 0)
  fake({ FAKE_READER_AUTH: 'out' });
  assert.equal(signedIn('devin', path.join(bin, 'devin')), 'out');
  const t0 = Date.now();
  const r = await launch(id, '--run', '--agent', 'devin');
  assert.equal(r.code, 1);
  assert.ok(Date.now() - t0 < 30_000, 'said in a moment, not at the time limit');
  const devin = path.join(bin, 'devin');
  assert.ok(r.stdout.startsWith(`The harness could not start a reader itself: ${notSignedInReason('devin', 'status', [devin])}\n\nNext: do the reading the other way.`), r.stdout);
  assert.ok(
    r.stdout.includes(
      `the \`devin\` command line here (${devin}) is not signed in (\`devin auth status\` says so), and a reader started with it would stop at its sign-in menu. The user signs in once, in a terminal of their own: \`devin auth login\`. Where the organisation's edition goes by a name of its own (\`devin-fed\`), that is the one to install and sign in to: the harness looks for it too. Tell them so; after that the harness starts the reader.`,
    ),
    r.stdout,
  );
  assert.deepEqual(calls(), [], 'no session was started');
  assert.equal(loadReaderRun(id), null);
  assert.equal(loadVerdicts(id), null);

  // the program says nothing either way, so a reader is started; it shows the sign-in menu and waits: ended, and said
  fake({ FAKE_READER_AUTH: 'silent', FAKE_READER: 'menu' });
  assert.equal(signedIn('devin', path.join(bin, 'devin')), 'unknown');
  const t1 = Date.now();
  const m = await launch(id, '--run', '--agent', 'devin', '--wait', '90');
  assert.equal(m.code, 1, m.stdout);
  assert.ok(Date.now() - t1 < 45_000, 'not waited for: the menu is seen as soon as it is printed');
  assert.ok(m.stdout.includes(`The harness could not start a reader itself: ${notSignedInReason('devin', 'menu', [devin])}\n\nNext: do the reading the other way.`), m.stdout);
  assert.ok(m.stdout.includes(`the reader stopped at the sign-in menu of \`devin\` (${devin}) and was ended: nobody is signed in to that command line. The user signs in once, in a terminal of their own: \`devin auth login\`.`), m.stdout);
  const ended = loadReaderRun(id)!;
  assert.ok(ended.takenAt, 'that run is done with');
  for (let i = 0; i < 100 && alive(ended.pid); i++) await new Promise((x) => setTimeout(x, 100));
  assert.equal(alive(ended.pid), false, 'the session that waited at the menu was ended');
  assert.equal(loadVerdicts(id), null);

  // signed in: the same command starts a reader and takes its verdicts
  fake();
  assert.equal(signedIn('devin', path.join(bin, 'devin')), 'in');
  const ok = await launch(id, '--run', '--agent', 'devin');
  assert.equal(ok.code, 0, ok.stdout);
  assert.match(ok.stdout, /Recorded the second reading/);
});

test('an organisation\'s edition of devin (devin-fed) that is signed in is the one the reader is started with; a `devin` beside it that is not signed in is left alone', { skip }, async () => {
  await fresh();
  const fed = path.join(bin, 'devin-fed');
  fs.writeFileSync(fed, FAKE, { mode: 0o755 });
  try {
    // as on the laptop this came from: `devin` is a program nobody is signed in to, `devin-fed` is the one in use
    fake({ FAKE_READER_AUTH_DEVIN: 'out' });
    assert.deepEqual(agentPrograms('devin').map((x) => x.program), [path.join(bin, 'devin'), fed]);
    const r = await launch(id, '--run', '--agent', 'devin');
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Started a second reader for i-[0-9a-f]{10}: a fresh devin session reads [^\n]* \(started as `devin-fed`\)\. Waiting for it/);
    assert.match(r.stdout, /Recorded the second reading/);
    assert.deepEqual(calls().map((c) => c.name), ['devin-fed'], 'the signed-out program was asked and not started');
    assert.equal(loadReaderRun(id)!.program, fed);
    assert.equal(loadReaderRun(id)!.agent, 'devin');

    // nobody is signed in to either: no reader, and both are named with both commands
    await fresh();
    fake({ FAKE_READER_AUTH: 'out' });
    const none = await launch(id, '--run', '--agent', 'devin');
    assert.equal(none.code, 1);
    assert.ok(none.stdout.startsWith(`The harness could not start a reader itself: ${notSignedInReason('devin', 'status', [path.join(bin, 'devin'), fed])}`), none.stdout);
    assert.ok(none.stdout.includes('`devin auth status` and `devin-fed auth status` say so'), none.stdout);
    assert.ok(none.stdout.includes('to the one their organisation uses: `devin auth login` or `devin-fed auth login`. Tell them so'), none.stdout);
    assert.deepEqual(calls(), []);

    // `devin` says neither way and then stops at its sign-in menu: ended, and the reading goes on with `devin-fed`
    await fresh();
    fake({ FAKE_READER_AUTH: 'silent', FAKE_READER_DEVIN: 'menu' });
    const t0 = Date.now();
    const on = await launch(id, '--run', '--agent', 'devin', '--wait', '90');
    assert.equal(on.code, 0, on.stdout + on.stderr);
    assert.ok(Date.now() - t0 < 60_000, 'the menu is not waited at');
    assert.ok(on.stdout.includes(`That session stopped at the sign-in menu of \`devin\` (nobody is signed in to it) and was ended. The harness goes on with \`devin-fed\` (${fed}).`), on.stdout);
    assert.match(on.stdout, /Recorded the second reading/);
    assert.equal(loadReaderRun(id)!.program, fed);
  } finally {
    fs.rmSync(fed, { force: true });
  }
});

test('what the sign-in status says is read from its words: a no only when the program says no; other agents are not asked', () => {
  assert.equal(signInOf('devin', 'Not logged in.\n  Credentials path: /x/credentials.toml\nRun `devin auth login` to authenticate.\n'), 'out');
  assert.equal(signInOf('devin', '\x1b[31mNot logged in.\x1b[0m'), 'out');
  assert.equal(signInOf('devin', 'Logged in as ana@example.test (Acme)'), 'in');
  assert.equal(signInOf('devin', 'You are not signed in'), 'out');
  assert.equal(signInOf('devin', ''), 'unknown');
  assert.equal(signInOf('devin', 'How would you like to log in?\n  1. Log in with browser\n  2. Paste a token manually\n'), 'out', 'the sign-in menu as the answer is a no');
  assert.equal(signInOf('devin', 'error: unrecognized subcommand'), 'unknown', 'a command line that does not know the question is not taken for a no');
  assert.equal(signInOf('claude', 'Not logged in.'), 'unknown');
  assert.equal(signedIn('claude', '/nowhere/claude'), 'unknown');
  assert.equal(signedIn('devin', '/nowhere/devin'), 'unknown', 'a program that cannot be asked is not taken for a no');
});

test('the sign-in menu is its question and a choice together: a reader that quotes one of them is not taken for one that waits', { skip }, async () => {
  await fresh();
  const name = 'abcdef012345';
  const at = (agent: 'devin' | 'claude') => ({ version: 1 as const, investigation: id, run: name, print: '', reportHash: '', agent, startedAt: new Date().toISOString(), wallMs: 1000, cwd: h.workspace, file: 'devin', args: [] });
  const says = (text: string) => {
    fs.mkdirSync(path.dirname(readerFile(id, name, 'out')), { recursive: true });
    fs.writeFileSync(readerFile(id, name, 'out'), text);
  };
  // as the program prints it (wording of its menu), colours and all
  says('\x1b[1mHow would you like to log in?\x1b[0m\r\n\r\n> 1. Log in with browser\r\n     Recommended for most users\r\n  2. Paste a token manually\r\n  3. Log in with Windsurf for Enterprise\r\n');
  assert.equal(waitsForSignIn(at('devin')), true);
  assert.equal(waitsForSignIn(at('claude')), false, 'the menu is Devin\'s: another agent is not judged by it');
  // a reader at work that quotes a line of a sign-in page it reviews
  says('Reading src/login/menu.ts: the button says "Log in with browser" and the handler is unchanged.');
  assert.equal(waitsForSignIn(at('devin')), false);
  says('The page asks "How would you like to log in?" and the test covers it.');
  assert.equal(waitsForSignIn(at('devin')), false);
  says('');
  assert.equal(waitsForSignIn(at('devin')), false);
});

test('a reader that brings no verdicts, or cannot log in, records nothing; the message says what it printed and both ways on', { skip }, async () => {
  await fresh();
  fake({ FAKE_READER: 'nojson' });
  const r = await launch(id, '--run', '--agent', 'claude');
  assert.equal(r.code, 1);
  assert.match(r.stdout, /The reader the harness started brought no verdicts: its last message holds no verdicts \(the session ended with exit code 0\)\./);
  assert.ok(r.stdout.endsWith(`Nothing was recorded. Next: start it again: harness investigate verify ${id} --run\nOne reader that failed does not settle it, and this step is yours: do not hand it to the user. The other way (give the text that \`harness investigate verify ${id}\` prints to a subagent or a new session) is for when a second reader fails as well.\n`), r.stdout);
  assert.equal(loadVerdicts(id), null);
  assert.ok(loadReaderRun(id)!.takenAt, 'what a run brought is taken once');
  assert.equal(loadReaderRun(id)!.outcome, 'none');

  fake({ FAKE_READER: 'fail' });
  const f = await launch(id, '--run', '--agent', 'devin');
  assert.equal(f.code, 1);
  assert.match(f.stdout, /brought no verdicts: its last message holds no verdicts \(the session ended with exit code 3\)\. What it printed starts: "error: not logged in\. Run the login command first\."/);
  // the second reader in a row that failed: now both ways are named
  assert.ok(f.stdout.endsWith(`Nothing was recorded. Next: start it again (harness investigate verify ${id} --run), or do the reading the other way: give the text that \`harness investigate verify ${id}\` prints to a subagent or a new session.\n`), f.stdout);
  assert.equal(loadReaderRun(id)!.failedBefore, 1);
  assert.equal(loadVerdicts(id), null);

  // the next run starts a new reader
  fake();
  const ok = await launch(id, '--run', '--agent', 'claude');
  assert.equal(ok.code, 0, ok.stdout);
  assert.equal(calls().length, 3);
  assert.deepEqual([loadReaderRun(id)!.outcome, loadReaderRun(id)!.failedBefore], ['verdicts', 2]);
});

test('a reader that ended long ago without verdicts and was never taken is past: the same command says so in a line and starts a new reader', { skip }, async () => {
  await fresh();
  fake({ FAKE_READER_DELAY_MS: '300' });
  assert.equal((await launch(id, '--run', '--agent', 'devin', '--wait', '0')).code, 0);
  const old = loadReaderRun(id)!;
  const resultFile = readerFile(id, old.run, 'result.json');
  for (let i = 0; i < 150 && !fs.existsSync(resultFile); i++) await new Promise((r) => setTimeout(r, 100));
  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  const ago = (min: number): string => new Date(Date.now() - min * 60_000).toISOString();
  // as it was on a laptop: started by an earlier version with a command line nobody was signed in to, ended at its
  // time limit at the sign-in menu, and never taken; the same review is taken up again hours later
  const menu = 'How would you like to log in?\n  1. Log in with browser\n  2. Paste a token manually\n  3. Log in with Windsurf for Enterprise\n';
  const past = (run: object, startedMin: number, endedMin: number): void => {
    fs.writeFileSync(readerRunPath(id), JSON.stringify({ ...run, startedAt: ago(startedMin) }));
    fs.writeFileSync(resultFile, JSON.stringify({ ...result, code: null, timedOut: true, finishedAt: ago(endedMin) }));
    fs.writeFileSync(readerFile(id, old.run, 'out'), menu);
    fs.writeFileSync(readerFile(id, old.run, 'err'), '');
  };
  past(old, 146, 126);
  assert.deepEqual(staleFailure(loadReaderRun(id)!)?.how, 'timeout');
  fake();
  const r = await launch(id, '--run', '--agent', 'devin', '--wait', '30');
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, new RegExp(`^An earlier reader for ${id} \\(a devin session, started 146 min \\d+ s ago\\) brought no verdicts: it did not finish within 20 min 0 s and was ended \\(what it printed last: "How would you like to log in\\? 1\\. Log in with browser 2\\. Paste a token manually 3\\. Log in with Windsurf for Enterprise"\\)\\. That is past, and nothing of it is recorded: the harness starts a new reader now\\.\\nStarted a second reader for ${id}: `));
  assert.doesNotMatch(r.stdout, /on its way already|The reader the harness started brought no verdicts/);
  assert.match(r.stdout, /Recorded the second reading/);
  assert.equal(calls().length, 2, 'a new reader was started');
  const now = loadReaderRun(id)!;
  assert.notEqual(now.run, old.run);
  assert.deepEqual([now.outcome, now.quietRestarts, now.failedBefore], ['verdicts', 1, undefined]);
  assert.ok(loadVerdicts(id));

  // one that ended a moment ago is this reading's news: it is told as the failure it is, not replaced
  await fresh();
  fake({ FAKE_READER_DELAY_MS: '300' });
  assert.equal((await launch(id, '--run', '--agent', 'devin', '--wait', '0')).code, 0);
  const b = loadReaderRun(id)!;
  const bFile = readerFile(id, b.run, 'result.json');
  for (let i = 0; i < 150 && !fs.existsSync(bFile); i++) await new Promise((r) => setTimeout(r, 100));
  fs.writeFileSync(bFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(bFile, 'utf8')), code: null, timedOut: true, finishedAt: ago(3) }));
  assert.equal(staleFailure(loadReaderRun(id)!), null);
  // and one that brought verdicts is taken, however old
  await fresh();
  fake();
  assert.equal((await launch(id, '--run', '--agent', 'claude', '--wait', '0')).code, 0);
  const c = loadReaderRun(id)!;
  const cFile = readerFile(id, c.run, 'result.json');
  for (let i = 0; i < 150 && !fs.existsSync(cFile); i++) await new Promise((r) => setTimeout(r, 100));
  fs.writeFileSync(cFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cFile, 'utf8')), finishedAt: ago(300) }));
  assert.equal(staleFailure(loadReaderRun(id)!), null);
  // after two replacements in a row, the next old one is told as a failure again
  fs.writeFileSync(readerRunPath(id), JSON.stringify({ ...b, quietRestarts: 2, startedAt: ago(146) }));
  fs.writeFileSync(bFile, JSON.stringify({ ...result, run: b.run, code: null, timedOut: true, finishedAt: ago(126) }));
  const told = await launch(id, '--run', '--agent', 'devin', '--wait', '5');
  assert.equal(told.code, 1, told.stdout);
  assert.match(told.stdout, /on its way already/);
  assert.match(told.stdout, /The reader the harness started brought no verdicts: it did not finish within 20 min 0 s and was ended\./);
});

test('no command of that agent on this machine: the harness says so and names the other way; nothing is started', { skip }, async () => {
  await fresh();
  // a PATH that holds git and the lookup program, and no agent
  const bare = path.join(h.root, 'bare');
  fs.mkdirSync(bare, { recursive: true });
  for (const n of ['git', 'which']) if (!fs.existsSync(path.join(bare, n))) fs.symlinkSync(which(n)!, path.join(bare, n));
  process.env.PATH = bare;
  try {
    const r = await launch(id, '--run', '--agent', 'devin');
    assert.equal(r.code, 1);
    assert.ok(r.stdout.includes(`The harness could not start a reader itself: no \`devin\` command was found on this machine (nor \`devin-fed\`, as an organisation's edition is called): it is not on PATH, it is not where its installer puts it (${path.join(h.userHome, '.local', 'bin', 'devin')}), and the program this session runs from is not called \`devin\`.`), r.stdout);
    assert.ok(r.stdout.includes('the Devin command-line tool does'), 'what brings the command is named');
    assert.ok(r.stdout.includes(`Next: do the reading the other way. Print the reader's text and give it to a subagent or a new session: harness investigate verify ${id}`));
    // no agent named and none to be told
    const u = await launch(id, '--run');
    assert.equal(u.code, 1);
    assert.match(u.stdout, /the harness cannot tell which agent is running this command: say it with --agent claude\|devin\|codex/);
  } finally {
    process.env.PATH = `${bin}${path.delimiter}${path0}`;
  }
  assert.equal(calls().length, 0);
  assert.equal(loadVerdicts(id), null);
  assert.equal(loadReaderRun(id), null);
  assert.equal(fs.existsSync(path.join(workDir(id), 'reviewed')), false, 'nothing is written for a reader that is not started');
});

test('devin is not on PATH but where its installer puts it: the reader is started from there, the newest version first, and the command says so', { skip }, async () => {
  await fresh();
  // a PATH with git, the lookup program and node (the stand-in is a node script), and no agent
  const bare = path.join(h.root, 'bare-node');
  fs.mkdirSync(bare, { recursive: true });
  for (const n of ['git', 'which']) if (!fs.existsSync(path.join(bare, n))) fs.symlinkSync(which(n)!, path.join(bare, n));
  if (!fs.existsSync(path.join(bare, 'node'))) fs.symlinkSync(process.execPath, path.join(bare, 'node'));
  const data = path.join(h.userHome, 'data');
  const versions = path.join(data, 'devin', 'cli', '_versions');
  for (const v of ['3000.9.1', '3000.17.20']) {
    fs.mkdirSync(path.join(versions, v, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(versions, v, 'bin', 'devin'), FAKE, { mode: 0o755 });
  }
  const xdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = data;
  process.env.PATH = bare;
  try {
    const newest = path.join(versions, '3000.17.20', 'bin', 'devin');
    const r = await launch(id, '--run', '--agent', 'devin');
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.includes(`(\`devin\` is not on PATH here; the harness found it where its installer puts it: ${newest})`), r.stdout);
    assert.equal(calls().length, 1);
    assert.equal(calls()[0].name, 'devin');
    assert.equal(loadReaderRun(id)!.file, newest);
    assert.ok(loadVerdicts(id), 'the verdicts of the reader that was started are recorded');
  } finally {
    process.env.PATH = `${bin}${path.delimiter}${path0}`;
    if (xdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = xdg;
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('where a command line is looked for: PATH, then where its installer puts it, then the program this session runs from', () => {
  // Devin on Windows: the entry copy, then the versions, the newest first; then the user's own bin folder
  const win = installPlaces('devin', 'win32', { LOCALAPPDATA: 'C:\\Users\\Ana Lee\\AppData\\Local' }, 'C:\\Users\\Ana Lee', (dir) => (dir === 'C:\\Users\\Ana Lee\\AppData\\Local\\devin\\cli\\_versions' ? ['3000.9.1', '3000.17.20', 'tmp'] : []), []);
  assert.deepEqual(win, [
    'C:\\Users\\Ana Lee\\AppData\\Local\\devin\\cli\\bin\\devin.exe',
    'C:\\Users\\Ana Lee\\AppData\\Local\\devin\\cli\\bin\\devin-fed.exe',
    'C:\\Users\\Ana Lee\\AppData\\Local\\devin\\cli\\_versions\\3000.17.20\\bin\\devin.exe',
    'C:\\Users\\Ana Lee\\AppData\\Local\\devin\\cli\\_versions\\3000.9.1\\bin\\devin.exe',
    'C:\\Users\\Ana Lee\\.local\\bin\\devin.exe',
    'C:\\Users\\Ana Lee\\.local\\bin\\devin-fed.exe',
  ]);
  // an organisation's edition has a folder of its own beside `cli`: every folder there is looked into, under both names
  const editions = installPlaces('devin', 'win32', { LOCALAPPDATA: 'C:\\L' }, '', (dir) => (dir === 'C:\\L\\devin' ? ['cli', 'fed', 'a b', 'notes.txt'] : []), []);
  assert.deepEqual(editions, [
    'C:\\L\\devin\\cli\\bin\\devin.exe',
    'C:\\L\\devin\\cli\\bin\\devin-fed.exe',
    'C:\\L\\devin\\fed\\bin\\devin.exe',
    'C:\\L\\devin\\fed\\bin\\devin-fed.exe',
    'C:\\L\\devin\\notes.txt\\bin\\devin.exe',
    'C:\\L\\devin\\notes.txt\\bin\\devin-fed.exe',
  ]);
  // the folders of the user's own PATH as Windows keeps it: an app that was started before an install does not have them
  const reg = '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Tools\\Fed Edition\\bin;;relative\\bin;%NOT_SET%\\x;C:\\Tools\\Fed Edition\\bin\r\n\r\n';
  assert.deepEqual(userPathDirs(reg, { USERPROFILE: 'C:\\Users\\ana' }), ['C:\\Users\\ana\\AppData\\Local\\Microsoft\\WindowsApps', 'C:\\Tools\\Fed Edition\\bin']);
  assert.deepEqual(userPathDirs('ERROR: The system was unable to find the specified registry key or value.\r\n'), []);
  assert.deepEqual(installPlaces('devin', 'win32', { LOCALAPPDATA: 'C:\\L' }, '', () => [], ['C:\\Tools\\Fed Edition\\bin']), [
    'C:\\L\\devin\\cli\\bin\\devin.exe',
    'C:\\L\\devin\\cli\\bin\\devin-fed.exe',
    'C:\\Tools\\Fed Edition\\bin\\devin.exe',
    'C:\\Tools\\Fed Edition\\bin\\devin-fed.exe',
  ]);
  assert.deepEqual(installPlaces('claude', 'win32', {}, 'C:\\Users\\ana', () => [], ['C:\\npm']), ['C:\\npm\\claude.exe', 'C:\\Users\\ana\\.local\\bin\\claude.exe']);
  // elsewhere: the link in ~/.local/bin, the current version, then the versions
  assert.deepEqual(installPlaces('devin', 'linux', {}, '/home/ana', (dir) => (dir === '/home/ana/.local/share/devin/cli/_versions' ? ['current', '3000.11.92'] : [])), [
    '/home/ana/.local/bin/devin',
    '/home/ana/.local/bin/devin-fed',
    '/home/ana/.local/share/devin/cli/_versions/current/bin/devin',
    '/home/ana/.local/share/devin/cli/_versions/3000.11.92/bin/devin',
  ]);
  assert.deepEqual(installPlaces('devin', 'darwin', { XDG_DATA_HOME: '/data' }, '/Users/ana', () => []), ['/Users/ana/.local/bin/devin', '/Users/ana/.local/bin/devin-fed', '/data/devin/cli/_versions/current/bin/devin']);
  assert.deepEqual(installPlaces('claude', 'linux', {}, '/home/ana', () => []), ['/home/ana/.local/bin/claude']);
  assert.deepEqual(installPlaces('devin', 'win32', {}, '', () => [], []), [], 'nothing is guessed without the folders');
  assert.deepEqual(installPlaces('devin', 'linux', { XDG_DATA_HOME: '/data' }, '', () => []), ['/data/devin/cli/_versions/current/bin/devin']);
  assert.deepEqual(newestFirst(['3000.9.1', 'current', '3000.17.20', '3000.17.3', 'x']), ['3000.17.20', '3000.17.3', '3000.9.1']);

  // the order, and what counts
  const there = (...files: string[]) => (f: string) => files.includes(f);
  const none = () => [] as string[];
  assert.deepEqual(findAgentProgram('devin', { platform: 'linux', lookup: () => ['/usr/bin/devin'], places: ['/i/devin'], ancestors: () => ['/s/devin'], isFile: () => true }), { program: '/usr/bin/devin', by: 'path' });
  assert.deepEqual(findAgentProgram('devin', { platform: 'linux', lookup: none, places: ['/gone/devin', '/i/devin'], ancestors: () => ['/s/devin'], isFile: there('/i/devin', '/s/devin') }), { program: '/i/devin', by: 'install' });
  assert.deepEqual(findAgentProgram('devin', { platform: 'linux', lookup: none, places: ['/gone/devin'], ancestors: () => ['/bin/bash', '/s/devin', '/opt/app/Devin Desktop'], isFile: there('/bin/bash', '/s/devin', '/opt/app/Devin Desktop'), isApp: () => false }), { program: '/s/devin', by: 'session' });
  // Windows: the program itself, by its own name; a shell or the app above it is not the agent
  const up = ['C:\\Windows\\System32\\cmd.exe', 'C:\\Apps\\Devin\\resources\\bin\\Devin.exe', 'C:\\Apps\\Devin\\Devin Desktop.exe'];
  assert.deepEqual(findAgentProgram('devin', { platform: 'win32', lookup: none, places: [], ancestors: () => up, isFile: () => true, isApp: () => false }), { program: up[1], by: 'session' });
  assert.equal(findAgentProgram('devin', { platform: 'win32', lookup: none, places: [], ancestors: () => [up[0], up[2], 'C:\\x\\devin-helper.exe', 'C:\\x\\devin'], isFile: () => true, isApp: () => false }), null);
  // a desktop app that carries the agent's name is no command line: it is passed over, and the one above it may still be one
  const app = 'C:\\Apps\\Devin\\Devin.exe';
  const cli = 'C:\\Apps\\Devin\\resources\\cli\\bin\\devin.exe';
  assert.equal(findAgentProgram('devin', { platform: 'win32', lookup: none, places: [], ancestors: () => [up[0], app], isFile: () => true, isApp: (f) => f === app }), null);
  assert.deepEqual(findAgentProgram('devin', { platform: 'win32', lookup: none, places: [], ancestors: () => [up[0], app, cli], isFile: () => true, isApp: (f) => f === app }), { program: cli, by: 'session' });
  assert.equal(findAgentProgram('devin', { platform: 'win32', lookup: none, places: [], ancestors: () => [cli], isFile: () => true }), null, 'a Windows program that cannot be read is not taken for a command line');
  assert.equal(findAgentProgram('devin', { platform: 'linux', lookup: none, places: [], ancestors: () => ['/s/devin'], isFile: () => false, isApp: () => false }), null, 'a program that is gone is not started');
  assert.equal(findAgentProgram('codex', { platform: 'linux', lookup: none, places: [], ancestors: () => ['/s/devin', '/usr/bin/node'], isFile: () => true, isApp: () => false }), null);

  // every one of them, the likeliest first; an organisation's edition goes by a name of its own and is looked for too
  assert.deepEqual(commandNames('devin'), ['devin', 'devin-fed']);
  assert.deepEqual(commandNames('claude'), ['claude']);
  assert.equal(commandOf('C:\\Users\\ana\\AppData\\Local\\devin\\fed\\bin\\devin-fed.exe'), 'devin-fed');
  assert.equal(commandOf('/usr/local/bin/devin'), 'devin');
  assert.equal(commandOf('C:\\npm\\claude.cmd'), 'claude');
  const fedOnPath = (cmd: string) => (cmd === 'devin-fed' ? ['C:\\L\\devin\\fed\\bin\\devin-fed.exe'] : []);
  assert.deepEqual(agentPrograms('devin', { platform: 'win32', lookup: fedOnPath, places: [], ancestors: () => [up[0], up[1]], isFile: () => true, isApp: () => false }), [
    { program: 'C:\\L\\devin\\fed\\bin\\devin-fed.exe', by: 'path' },
    { program: up[1], by: 'session' },
  ]);
  assert.deepEqual(
    agentPrograms('devin', { platform: 'win32', lookup: fedOnPath, places: ['C:\\L\\devin\\cli\\bin\\devin.exe', 'C:\\l\\devin\\FED\\bin\\Devin-Fed.exe', 'C:\\L\\devin\\cli\\_versions\\3000.1.1\\bin\\devin.exe'], ancestors: () => ['C:\\x\\devin-fed.exe'], isFile: () => true, isApp: () => false }),
    [
      { program: 'C:\\L\\devin\\fed\\bin\\devin-fed.exe', by: 'path' },
      { program: 'C:\\L\\devin\\cli\\bin\\devin.exe', by: 'install' },
      { program: 'C:\\x\\devin-fed.exe', by: 'session' },
    ],
    'one program is named once (Windows names differ in case only); of the copies an installer leaves, the first for each name',
  );
  assert.deepEqual(agentPrograms('codex', { platform: 'linux', lookup: none, places: [], ancestors: () => ['/s/devin'], isFile: () => true, isApp: () => false }), []);

  // which one a reader is started with: one that says somebody is signed in; else one that says neither way; never one that says no
  const A = { program: '/a/devin', by: 'session' as const };
  const B = { program: '/b/devin-fed', by: 'path' as const };
  const C = { program: '/c/devin', by: 'install' as const };
  const says = (m: Record<string, SignIn>) => (_agent: string, program: string): SignIn => m[program] ?? 'unknown';
  assert.deepEqual(chooseAmong('devin', [A, B], says({ '/a/devin': 'out', '/b/devin-fed': 'in' })), { program: B, sign: 'in', spare: [], out: [A] });
  assert.deepEqual(chooseAmong('devin', [C, A, B], says({ '/a/devin': 'out', '/b/devin-fed': 'in' })), { program: B, sign: 'in', spare: [C], out: [A] }, 'one that said neither way is kept for when the first stops at its menu');
  assert.deepEqual(chooseAmong('devin', [A, C, B], says({ '/a/devin': 'out' })), { program: C, sign: 'unknown', spare: [B], out: [A] });
  assert.deepEqual(chooseAmong('devin', [A, B], says({ '/a/devin': 'out', '/b/devin-fed': 'out' })), { program: null, sign: 'out', spare: [], out: [A, B] });
  assert.deepEqual(chooseAmong('devin', [], says({})), { program: null, sign: 'unknown', spare: [], out: [] });
  const askedOf: string[] = [];
  chooseAmong('devin', [B, A, C], (_agent, program) => {
    askedOf.push(program);
    return 'in';
  });
  assert.deepEqual(askedOf, ['/b/devin-fed'], 'nothing more is asked once one says yes');

  // what a desktop app's own program looks like
  const pe = (subsystem: number): Buffer => {
    const b = Buffer.alloc(0x200);
    b.write('MZ', 0, 'latin1');
    b.writeUInt32LE(0x80, 0x3c);
    b.write('PE\0\0', 0x80, 'latin1');
    b.writeUInt16LE(subsystem, 0x80 + 4 + 20 + 68);
    return b;
  };
  assert.equal(peSubsystem(pe(3)), 3);
  assert.equal(peSubsystem(pe(2)), 2);
  assert.equal(peSubsystem(Buffer.from('#!/bin/sh\n')), null);
  assert.equal(peSubsystem(Buffer.alloc(0)), null);
  const nothing = () => false;
  assert.equal(looksLikeApp('C:\\Users\\Ana Lee\\AppData\\Local\\devin\\cli\\bin\\devin.exe', 'win32', nothing, () => pe(3)), false, 'a command line');
  assert.equal(looksLikeApp('C:\\Apps\\Devin\\Devin.exe', 'win32', nothing, () => pe(2)), true, 'built with windows');
  assert.equal(looksLikeApp('C:\\Apps\\Devin\\Devin.exe', 'win32', (f) => f === 'C:\\Apps\\Devin\\resources.pak', () => pe(3)), true, 'the files of a browser-based app beside it');
  assert.equal(looksLikeApp('/Applications/Devin.app/Contents/MacOS/Devin', 'darwin', nothing), true, 'the main program of an app bundle');
  assert.equal(looksLikeApp('/Applications/Devin.app/Contents/Resources/app/bin/devin', 'darwin', nothing), false, 'a command line inside the bundle');
  assert.equal(looksLikeApp('/usr/share/devin/devin', 'linux', (f) => f === '/usr/share/devin/resources/app.asar'), true);
  assert.equal(looksLikeApp('/home/ana/.local/share/devin/cli/_versions/3000.17.20/bin/devin', 'linux', nothing), false);

  // the processes above this one, from one listing; a listing that loops ends
  const ps = parseProcs('  501   1 /sbin/launchd\n 7001 501 /Applications/Devin Desktop.app/Contents/MacOS/Devin Desktop\n 7002 7001 /Users/ana/.local/share/devin/cli/_versions/3000.17.20/bin/devin\n 7003 7002 /bin/zsh\n');
  assert.deepEqual(ancestorPrograms('darwin', 7003, (pid) => ps.get(pid) ?? null), ['/bin/zsh', '/Users/ana/.local/share/devin/cli/_versions/3000.17.20/bin/devin', '/Applications/Devin Desktop.app/Contents/MacOS/Devin Desktop', '/sbin/launchd']);
  const tasks = parseProcs('4|0|\r\n812|4|C:\\Program Files\\Devin\\Devin Desktop.exe\r\n900|812|C:\\Users\\Ana Lee\\AppData\\Local\\devin\\cli\\bin\\devin.exe\r\n901|900|C:\\Windows\\System32\\cmd.exe\r\n');
  assert.deepEqual(ancestorPrograms('win32', 901, (pid) => tasks.get(pid) ?? null), ['C:\\Windows\\System32\\cmd.exe', 'C:\\Users\\Ana Lee\\AppData\\Local\\devin\\cli\\bin\\devin.exe', 'C:\\Program Files\\Devin\\Devin Desktop.exe']);
  const loop = new Map<number, Proc>([[10, { ppid: 11, program: '/a' }], [11, { ppid: 10, program: '/b' }]]);
  assert.deepEqual(ancestorPrograms('linux', 10, (pid) => loop.get(pid) ?? null), ['/a', '/b']);
  assert.deepEqual(ancestorPrograms('linux', 10, () => null), []);

  // what the command says when there is none
  assert.equal(
    noProgramReason('devin', 'win32', ['C:\\Users\\Ana Lee\\AppData\\Local\\devin\\cli\\bin\\devin.exe']),
    "no `devin` command was found on this machine (nor `devin-fed`, as an organisation's edition is called): it is not on PATH, it is not where its installer puts it (C:\\Users\\Ana Lee\\AppData\\Local\\devin\\cli\\bin\\devin.exe), and the program this session runs from is not called `devin`. The Devin desktop app may not bring this command with it; the Devin command-line tool does (its install is one line in Devin's documentation; sign in to it once with `devin auth login`). The harness then finds it, with nothing else to set.",
  );
  assert.equal(noProgramReason('codex', 'linux', ['/home/ana/.local/bin/codex']), 'no `codex` command was found on this machine: it is not on PATH, and the program this session runs from is not called `codex`.');
});

test('the program this session runs from is found by walking up from this process (a real process named devin)', { skip: process.platform === 'linux' ? false : 'the walk is read from /proc here; ps and PowerShell listings are tested as text' }, async () => {
  const dir = path.join(h.root, 'session-program');
  fs.mkdirSync(dir, { recursive: true });
  const program = path.join(dir, 'devin');
  try {
    fs.linkSync(process.execPath, program);
  } catch {
    fs.copyFileSync(process.execPath, program);
    fs.chmodSync(program, 0o755);
  }
  const mod = path.join(__dirname, '../../../src/investigate/readerrun.js');
  // the program called devin starts a shell-like child, and the child asks who is above it
  const inner = `const m = require(${JSON.stringify(mod)}); process.stdout.write(JSON.stringify({ up: m.ancestorPrograms(), found: m.findAgentProgram('devin', { lookup: () => [], places: [] }) }));`;
  const outer = `const r = require('child_process').spawnSync(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(inner)}], { encoding: 'utf8' }); process.stdout.write(r.stdout); process.exit(r.status || 0);`;
  const r = await runAsync(program, ['-e', outer], { cwd: dir, env: process.env, timeoutMs: 60_000 });
  assert.equal(r.code, 0, r.stderr);
  const got = JSON.parse(r.stdout) as { up: string[]; found: { program: string; by: string } | null };
  assert.equal(got.up[0], program, 'the nearest program above the child is the one called devin');
  assert.deepEqual(got.found, { program, by: 'session' });
});

/**
 * A stand-in for an agent's command line that stays in the process list under its own name (a script would show as its
 * interpreter): it runs node with one script and its own arguments, and waits. Given a task (`-p`) the script is the
 * stand-in reader (so is `auth status`, which the harness asks first); given anything else it is the harness, as when a
 * session runs a harness command.
 */
const STANDIN_C = `#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/wait.h>
int main(int argc, char **argv) {
  const char *node = getenv("STANDIN_NODE");
  const char *script = getenv(argc > 1 && (strcmp(argv[1], "-p") == 0 || strcmp(argv[1], "auth") == 0) ? "STANDIN_READER" : "STANDIN_HARNESS");
  if (!node || !script) return 64;
  char **a = calloc(argc + 2, sizeof(char *));
  a[0] = (char *)node;
  a[1] = (char *)script;
  for (int i = 1; i < argc; i++) a[i + 1] = argv[i];
  pid_t pid = fork();
  if (pid == 0) { execv(node, a); _exit(127); }
  int st = 0;
  waitpid(pid, &st, 0);
  return WIFEXITED(st) ? WEXITSTATUS(st) : 1;
}
`;

test('devin is nowhere to be found but it is the program that runs the command: the reader is a fresh session of that very program', { skip: process.platform !== 'linux' ? 'the walk is read from /proc here' : !which('cc') ? 'no C compiler for the stand-in program' : false }, async () => {
  await fresh();
  const dir = path.join(h.root, 'standin');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'devin.c'), STANDIN_C);
  const program = path.join(dir, 'devin');
  const cc = await runAsync('cc', ['-o', program, path.join(dir, 'devin.c')], { cwd: dir, timeoutMs: 60_000 });
  assert.equal(cc.code, 0, cc.stderr);
  // a PATH with git, the lookup program and node, and no agent; nothing where an installer would put one
  const bare = path.join(h.root, 'bare-session');
  fs.mkdirSync(bare, { recursive: true });
  for (const n of ['git', 'which']) fs.symlinkSync(which(n)!, path.join(bare, n));
  fs.symlinkSync(process.execPath, path.join(bare, 'node'));
  const env = { ...process.env, PATH: bare, STANDIN_NODE: process.execPath, STANDIN_HARNESS: path.join(__dirname, '../../../src/cli.js'), STANDIN_READER: path.join(bin, 'devin') };
  // the session's program runs the harness command, as an agent's shell tool does
  const r = await runAsync(program, ['investigate', 'verify', id, '--run', '--agent', 'devin'], { cwd: h.workspace, env, timeoutMs: 120_000 });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes(`(\`devin\` is not on PATH here; the harness found it as the program this session runs from: ${program})`), r.stdout);
  assert.equal(calls().length, 1, 'one reader session was started');
  assert.equal(calls()[0].name, 'devin');
  assert.deepEqual(calls()[0].args.slice(0, 1), ['-p']);
  assert.equal(loadReaderRun(id)!.file, program);
  assert.ok(loadVerdicts(id), 'the verdicts of that reader are recorded');
});

test('a reader that changed the code it was reading is not taken at its word', { skip }, async () => {
  await fresh();
  fake({ FAKE_READER: 'edits', FAKE_READER_EDIT: stock() });
  const r = await launch(id, '--run', '--agent', 'claude');
  fs.writeFileSync(stock(), STOCK_FIXED);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /The reader's verdicts were not accepted \(1 problem\):\n1\. The code is not what it was when this text was printed/);
  assert.ok(r.stdout.includes(`Nothing was recorded. Next: start the reader again: harness investigate verify ${id} --run`));
  assert.equal(loadVerdicts(id), null);
});

test('the other agents: devin gets the task and nothing else; codex answers through its last-message file; an investigation is read the same way', { skip }, async () => {
  await fresh();
  const d = await launch(id, '--run', '--agent', 'devin');
  assert.equal(d.code, 0, d.stdout);
  assert.deepEqual(calls()[0].args, ['-p', readerTask(readerTextPath(id))]);
  assert.equal(loadVerdicts(id)!.verdicts.every((x) => x.launched && x.by!.agent === 'devin'), true);
  // Devin works without a person only in a folder it was told to trust: its readers start in one folder of the
  // harness's own, the same for every reading, with one note in it and nothing else
  assert.equal(fs.realpathSync(calls()[0].cwd), fs.realpathSync(readerRoom()), 'started in the readers\' folder');
  assert.equal(readerRoom(), path.join(h.harnessHome, 'reader-room'));
  assert.deepEqual(fs.readdirSync(readerRoom()), ['README.txt']);
  assert.equal(loadReaderRun(id)!.cwd, readerRoom());
  assert.equal(readerRoomWorked(), true, 'a reader that brought an answer worked there');

  // called from a Devin session: the same folder, whatever folder that session runs in
  await fresh();
  process.env.DEVIN_PROJECT_DIR = h.workspace;
  try {
    const d2 = await launch(id, '--run');
    assert.equal(d2.code, 0, d2.stdout);
    assert.match(d2.stdout, /a fresh devin session reads/);
    assert.equal(fs.realpathSync(calls()[0].cwd), fs.realpathSync(readerRoom()));
  } finally {
    delete process.env.DEVIN_PROJECT_DIR;
  }

  // Devin has not been told to trust that folder: it ends at once, and the command says the one step (the user's)
  await fresh();
  fake({ FAKE_READER: 'untrusted' });
  const t0 = Date.now();
  const u = await launch(id, '--run', '--agent', 'devin');
  assert.equal(u.code, 1, u.stdout);
  assert.ok(Date.now() - t0 < 30_000);
  assert.ok(
    u.stdout.includes(
      `The harness could not start a reader itself: the \`devin\` command line has not been told to trust the folder the harness starts its readers in (${readerRoom()}), and it works in no folder without a person before that. The user does that once, in a terminal of their own: cd "${readerRoom()}", then \`devin\`, yes to its question about trusting the folder, then leave it (/exit). The folder is the harness's own and holds no code. Tell them so; after that the harness starts the reader.\n\nNext: do the reading the other way.`,
    ),
    u.stdout,
  );
  assert.equal(loadVerdicts(id), null);
  assert.ok(loadReaderRun(id)!.takenAt, 'that run is done with');
  assert.equal(readerRoomWorked(), false, 'what was seen before no longer holds');
  // after the user's step the same command brings the reading
  fake();
  const again = await launch(id, '--run', '--agent', 'devin');
  assert.equal(again.code, 0, again.stdout);
  assert.match(again.stdout, /Recorded the second reading/);
  assert.equal(readerRoomWorked(), true);

  // a plain investigation: no round of replies, the same command
  const app = appRepo(h, 'retries');
  const inv = investigation('why do retries stop after three failures (reader run)', [app]);
  writeReport(inv.id, report({ findings: ['- [C2 read] The retry limit is the constant 3 (`retries/src/config.ts:1`).', '- [C3 traced] limit() returns that constant (`retries/src/config.ts:2-4`).'] }));
  fs.rmSync(log, { force: true });
  const c = await launch(inv.id, '--run', '--agent', 'codex');
  assert.equal(c.code, 0, c.stdout + c.stderr);
  assert.match(c.stdout, /a fresh codex session reads 2 entries/);
  assert.match(c.stdout, /Recorded the second reading of i-[0-9a-f]{10}: holds 2, does not hold 0, cannot tell 0\./);
  const [call] = calls();
  const run1 = loadReaderRun(inv.id)!;
  assert.deepEqual(call.args, ['exec', '--skip-git-repo-check', '-o', readerFile(inv.id, run1.run, 'last.txt'), readerTask(readerTextPath(inv.id))]);
  assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(app));
  const text = fs.readFileSync(readerTextPath(inv.id), 'utf8');
  assert.match(text, /You did not write this report\./);
  assert.match(text, /End your last message with that JSON/);
  assert.doesNotMatch(text, /--from|The same without git/);
  assert.equal(loadVerdicts(inv.id)!.verdicts.every((x) => x.launched), true);
  const chk = JSON.parse((await run('check', inv.id, '--json')).stdout);
  assert.equal(chk.secondReading.reader, 'a second reader with fresh context');
});

test('--run takes no hand-over file, and --wait is a number of seconds', { skip }, async () => {
  await fresh();
  assert.equal((await launch(id, '--run', '--from', 'v.json')).code, 2);
  assert.equal((await launch(id, '--run', '--same-session')).code, 2);
  assert.equal((await launch(id, '--run', '--wait', 'soon')).code, 2);
  assert.equal((await launch(id, '--run', '--agent', 'cursor')).code, 1);
  assert.equal(calls().length, 0);
});

// ---------------------------------------------------------------------------
// The parts
// ---------------------------------------------------------------------------

test('the verdicts are the last JSON object with a verdicts list in the reader\'s last message, whatever stands around it', () => {
  const a = '{"version":1,"investigation":"i-0123456789","verdicts":[{"id":"aaaaaaaa","verdict":"holds","why":"a } brace and a \\" quote in a string"}]}';
  assert.equal(verdictsIn(`Here you go:\n\`\`\`json\n${a}\n\`\`\`\nThat is all.`), a);
  assert.equal(verdictsIn(`{"note": "first"} then {"verdicts": "not a list"} then ${a}`), a);
  const b = '{"verdicts":[]}';
  assert.equal(verdictsIn(`${a}\n\nOn second thought:\n${b}`), b, 'the last one');
  assert.equal(verdictsIn('I read every entry and they look fine. { see above }'), null);
  assert.equal(verdictsIn(''), null);
  assert.equal(verdictsIn('{"verdicts": [ {"id": "unfinished"'), null);
  // a long answer with many braces stays quick
  const long = `${'{ x '.repeat(20_000)}${a}`;
  const t = Date.now();
  assert.equal(verdictsIn(long), a);
  assert.ok(Date.now() - t < 5000);
});

test('how a program is started: directly, or through cmd.exe when it is a Windows command script, and never with an argument that cannot be quoted', () => {
  const args = ['-p', 'Read the file C:\\Users\\Ana Lee\\.harness-inbox\\investigations\\i-0123456789\\second-reader.txt and do exactly what it says. It is the whole task.', '--add-dir', 'C:\\Users\\Ana Lee\\.harness-inbox\\'];
  assert.deepEqual(startPlan('/usr/local/bin/claude', args, 'linux'), { file: '/usr/local/bin/claude', args, verbatim: false });
  assert.deepEqual(startPlan('C:\\tools\\devin.exe', args, 'win32'), { file: 'C:\\tools\\devin.exe', args, verbatim: false });
  const viaCmd = startPlan('C:\\Users\\Ana Lee\\AppData\\Roaming\\npm\\claude.cmd', args, 'win32', 'C:\\Windows\\System32\\cmd.exe')!;
  assert.equal(viaCmd.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(viaCmd.verbatim, true);
  assert.deepEqual(viaCmd.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(
    viaCmd.args[3],
    '""C:\\Users\\Ana Lee\\AppData\\Roaming\\npm\\claude.cmd" -p "Read the file C:\\Users\\Ana Lee\\.harness-inbox\\investigations\\i-0123456789\\second-reader.txt and do exactly what it says. It is the whole task." --add-dir "C:\\Users\\Ana Lee\\.harness-inbox\\\\""',
  );
  assert.equal(startPlan('C:\\npm\\claude.cmd', ['-p', 'a folder named 100%done'], 'win32'), null);
  assert.equal(startPlan('C:\\npm\\claude.cmd', ['-p', 'say "hi"'], 'win32'), null);
  assert.equal(cmdQuote('plain-word_1.txt'), 'plain-word_1.txt');
  assert.equal(cmdQuote('a&b'), '"a&b"');
  assert.equal(cmdQuote('line\nbreak'), null);

  // which file: on Windows a real program before a command script, and never a script for another shell
  const found = ['C:\\npm\\claude', 'C:\\npm\\claude.cmd', 'C:\\tools\\claude.exe'];
  assert.equal(resolveAgentProgram('claude', 'win32', () => found), 'C:\\tools\\claude.exe');
  assert.equal(resolveAgentProgram('claude', 'win32', () => found.slice(0, 2)), 'C:\\npm\\claude.cmd');
  assert.equal(resolveAgentProgram('claude', 'win32', () => found.slice(0, 1)), null);
  assert.equal(resolveAgentProgram('claude', 'linux', () => ['/usr/bin/claude', '/opt/claude']), '/usr/bin/claude');
  assert.equal(resolveAgentProgram('devin', 'linux', () => []), null);

  // a reader gets no edit tool where the program can be told so, and the folders it has to read
  const claude = readerArgs('claude', 'the task', ['/inbox/i-1', '/repos/other'], '/state/last.txt');
  assert.deepEqual(claude.slice(0, 2), ['-p', 'the task']);
  assert.deepEqual(claude.filter((_, i) => claude[i - 1] === '--add-dir'), ['/inbox/i-1', '/repos/other']);
  assert.deepEqual(claude.slice(-5), ['--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
  assert.deepEqual(readerArgs('devin', 'the task', ['/inbox/i-1'], '/state/last.txt'), ['-p', 'the task']);
  assert.deepEqual(readerArgs('codex', 'the task', ['/inbox/i-1'], '/state/last.txt'), ['exec', '--skip-git-repo-check', '-o', '/state/last.txt', 'the task']);
  // the task is one plain line: nothing in it that a command line could trip over
  assert.doesNotMatch(readerTask('/home/ana/.harness-inbox/investigations/i-0123456789/second-reader.txt'), /["'`$%&|<>\n]/);
});

test('where a reader starts: the folder of the reading; for Devin the one folder of the harness\'s own that the user tells it to trust once', { skip }, () => {
  const inside = path.join(h.workspace, 'orders');
  fs.mkdirSync(inside, { recursive: true });
  assert.equal(readerCwd('claude', inside), inside);
  assert.equal(readerCwd('codex', inside), inside);
  assert.equal(readerCwd('devin', inside), path.join(h.harnessHome, 'reader-room'));
  assert.equal(readerCwd('devin', h.root), path.join(h.harnessHome, 'reader-room'), 'the same folder for every reading');
  assert.match(fs.readFileSync(path.join(readerRoom(), 'README.txt'), 'utf8'), /This folder holds no code and no settings\./);
  assert.equal(trustSteps('C:\\Users\\Ana Lee\\.harness\\reader-room', 'devin-fed'), 'cd "C:\\Users\\Ana Lee\\.harness\\reader-room", then `devin-fed`, yes to its question about trusting the folder, then leave it (/exit)');
  // what the harness saw there is kept for this very folder only
  noteReaderRoom(true);
  assert.equal(readerRoomWorked(), true);
  noteReaderRoom(false);
  assert.equal(readerRoomWorked(), false);
  // the refusal is told by Devin's own words, in either stream, and only for Devin
  const name = 'abcdef012346';
  const at = (agent: 'devin' | 'claude') => ({ version: 1 as const, investigation: id, run: name, print: '', reportHash: '', agent, startedAt: new Date().toISOString(), wallMs: 1000, cwd: readerRoom(), file: 'devin-fed', args: [], program: 'C:\\x\\devin-fed.exe' });
  fs.mkdirSync(path.dirname(readerFile(id, name, 'err')), { recursive: true });
  fs.writeFileSync(readerFile(id, name, 'out'), '');
  fs.writeFileSync(readerFile(id, name, 'err'), 'Error: Refusing to run in an untrusted workspace C:\\Users\\ana\r\n\r\nStart `devin-fed.exe` interactively in this directory to trust it\r\n');
  assert.equal(refusedUntrusted(at('devin')), true);
  assert.equal(refusedUntrusted(at('claude')), false);
  assert.match(untrustedReason(at('devin')), /^the `devin-fed` command line has not been told to trust the folder the harness starts its readers in \(/);
  assert.match(untrustedReason(at('devin')), /then `devin-fed`, yes to its question about trusting the folder/);
  fs.writeFileSync(readerFile(id, name, 'err'), 'error: something else went wrong\n');
  assert.equal(refusedUntrusted(at('devin')), false);
});

test('what a session said: claude\'s result object (and its trouble), codex\'s last message, devin\'s output as it is', { skip }, () => {
  const inv = investigation('what a reader said (reader run parts)', [fx.app]);
  const mk = (agent: ReaderRun['agent'], run: string): ReaderRun => ({ version: 1, investigation: inv.id, run, print: '', reportHash: '', agent, startedAt: new Date().toISOString(), wallMs: 1000, cwd: fx.app, file: agent, args: [] });
  const put = (r: ReaderRun, what: 'out' | 'last.txt', text: string): void => {
    fs.mkdirSync(path.dirname(readerFile(inv.id, r.run, what)), { recursive: true });
    fs.writeFileSync(readerFile(inv.id, r.run, what), text);
  };
  const c = mk('claude', 'aaaaaaaaaaaa');
  put(c, 'out', 'a warning line\n' + JSON.stringify({ result: 'the answer', session_id: 's-1', num_turns: 7, total_cost_usd: 0.2, permission_denials: [{}, {}], is_error: false, subtype: 'success' }) + '\n');
  assert.deepEqual(readerAnswer(c), { text: 'the answer', session: 's-1', turns: 7, costUsd: 0.2, denied: 2 });
  put(c, 'out', JSON.stringify({ result: '', is_error: true, subtype: 'error_max_turns', num_turns: 80 }) + '\n');
  assert.equal(readerAnswer(c).trouble, 'it stopped after 80 steps without an answer');
  const x = mk('codex', 'bbbbbbbbbbbb');
  put(x, 'out', 'working ...\n');
  put(x, 'last.txt', 'the last message');
  assert.equal(readerAnswer(x).text, 'the last message');
  const d = mk('devin', 'cccccccccccc');
  put(d, 'out', 'all of it');
  assert.deepEqual(readerAnswer(d), { text: 'all of it' });
  // colour codes a command line prints although nobody watches are not part of the answer
  put(d, 'out', '\x1b[1m\x1b[32m{ "verdicts": \x1b[0m[] }\x1b[0m\n');
  assert.equal(verdictsIn(readerAnswer(d).text), '{ "verdicts": [] }');
  assert.equal(readerAnswer(mk('devin', 'dddddddddddd')).text, '', 'no file: no answer, and no error');
});

test('the text for a reader the harness starts: no hand-over command, no file to write; the text somebody else is given keeps both', { skip }, () => {
  const app = fx.app;
  const inv = investigation('the two texts (reader run parts)', [app]);
  const rep = report({ findings: ['- [C2 read] The retry limit is the constant 3 (`app/src/config.ts:1`).'] });
  const launched = verifyPrompt(inv, parseReport(rep), [], new Map(), '', {});
  const printed = verifyPrompt(inv, parseReport(rep));
  assert.match(printed, /harness investigate verify i-[0-9a-f]{10} --from /);
  assert.match(printed, /Write your verdicts as JSON to: /);
  assert.ok(printed.includes(`The harness can start this reader itself: \`harness investigate verify ${inv.id} --run\`.`));
  assert.doesNotMatch(launched, /--from|--run|Write your verdicts as JSON to|Give this whole text/);
  assert.match(launched, /change no file, and run no harness command\./);
  assert.match(launched, /a command that needs an approval may end the session with nothing recorded\./);
  assert.ok(launched.trimEnd().endsWith('a hand-over command: the harness takes the JSON from your last message.\n--- end ---'));
  // the same template in both
  const template = (t: string): string => t.slice(t.indexOf('  {\n    "version": 1,'), t.indexOf('\n  }\n') + 5);
  assert.equal(template(launched), template(printed));
});
