/**
 * The same pull request reviewed again and again, at the same head commit, as a user does who wants to see the
 * second reader work: each finished review started again begins afresh, what the round before left behind (a folder
 * where the worktree goes, a reader that ended long ago and was never taken, a second reading that was handed over
 * by the writing session) does not stand in the way, and the harness starts its own reader every time. The agent's
 * command line is a stand-in (./fake-agent.ts): a `devin` nobody is signed in to and a `devin-fed` that is signed in.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../../../src/commands/investigate';
import { setHttpGet, setHttpPost } from '../../../src/lib/http';
import { saveGithubCredentials } from '../../../src/github/token';
import { loadReaderRun, readerFile, readerRoom, readerRunPath } from '../../../src/investigate/readerrun';
import { loadInvestigation, prWorktreeDir, reportPath, reviewDraftPath, reviewId } from '../../../src/investigate/store';
import { loadVerdicts } from '../../../src/investigate/verify';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { runAsync } from '../../../src/lib/exec';
import { capture } from '../commands/capture';
import { git, tempHome, type TempHome } from '../lifecycle/helpers';
import { FAKE } from './fake-agent';
import { secondReading } from './helpers';
import { GH_TOKEN, HOST, PR_URL, fakeGithub, prFixture, reviewReport, type PrFixture } from './review-helpers';

let h: TempHome;
let fx: PrFixture;
let log = '';
const NAMES = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'HARNESS_JIRA_TOKEN', 'HARNESS_AGENT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'DEVIN_PROJECT_DIR', 'FAKE_READER', 'FAKE_READER_LOG', 'FAKE_READER_DELAY_MS', 'FAKE_READER_AUTH', 'FAKE_READER_DEVIN', 'FAKE_READER_DEVIN_FED', 'FAKE_READER_AUTH_DEVIN', 'FAKE_READER_AUTH_DEVIN_FED'];
const savedEnv: Record<string, string | undefined> = {};
const cwd0 = process.cwd();
const path0 = process.env.PATH ?? '';
// the stand-in is a script with a `#!` line: a Windows machine does not run it
const skip = process.platform === 'win32' ? 'the stand-in agent program is a shell script' : false;

setHttpGet(async () => {
  throw new Error('network disabled in tests');
});
setHttpPost(async () => {
  throw new Error('nothing may be posted');
});

before(() => {
  h = tempHome('harness-review-again-');
  for (const n of NAMES) {
    savedEnv[n] = process.env[n];
    delete process.env[n];
  }
  const bin = path.join(h.root, 'bin');
  log = path.join(h.root, 'reader-calls.log');
  fs.mkdirSync(bin, { recursive: true });
  for (const n of ['devin', 'devin-fed']) fs.writeFileSync(path.join(bin, n), FAKE, { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${path0}`;
  process.env.FAKE_READER_LOG = log;
  // as on that laptop: nobody is signed in to `devin`; `devin-fed` is the one in use
  process.env.FAKE_READER_AUTH_DEVIN = 'out';
  fx = prFixture(h);
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, github: { baseUrl: `https://${HOST}` } }));
  saveGithubCredentials({ host: HOST, token: GH_TOKEN });
  process.chdir(h.workspace);
});
after(() => {
  process.chdir(cwd0);
  process.env.PATH = path0;
  for (const n of NAMES) {
    if (savedEnv[n] === undefined) delete process.env[n];
    else process.env[n] = savedEnv[n];
  }
  h.cleanup();
});

async function run(...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const restore = setHttpGet(fakeGithub(fx));
  try {
    return await capture(() => main(argv));
  } finally {
    setHttpGet(restore);
  }
}
/** `verify --run` as a process of its own (it waits on timers). */
async function launch(...argv: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const r = await runAsync(process.execPath, [path.join(__dirname, '../../../src/cli.js'), 'investigate', 'verify', ...argv], { cwd: h.workspace, env: process.env, timeoutMs: 120_000 });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}
const calls = (): Array<{ name: string; cwd: string }> => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const checkedBy = (id: string): string => JSON.parse(fs.readFileSync(reviewDraftPath(id), 'utf8')).checkedBy;
const ago = (min: number): string => new Date(Date.now() - min * 60_000).toISOString();

test('the same pull request reviewed three times: what a round leaves behind does not stand in the way, and from the second round on the harness\'s own reader reads the findings', { skip }, async () => {
  const id = reviewId(HOST, 'acme', 'app', 7, fx.headSha).id;
  const wt = prWorktreeDir(id);

  // Round one, as it went on the laptop: the reader that was started ended at its time limit at the sign-in menu and
  // was never taken; the writing session handed its own verdicts over; the review was finished.
  assert.equal((await run('start', '--pr', PR_URL)).code, 0);
  fs.writeFileSync(reportPath(id), reviewReport());
  assert.equal((await run('check', id)).code, 0);
  process.env.FAKE_READER_DELAY_MS = '300';
  const started = await launch(id, '--run', '--agent', 'devin', '--wait', '0');
  assert.equal(started.code, 0, started.stdout + started.stderr);
  delete process.env.FAKE_READER_DELAY_MS;
  const old = loadReaderRun(id)!;
  const oldResult = readerFile(id, old.run, 'result.json');
  for (let i = 0; i < 150 && !fs.existsSync(oldResult); i++) await new Promise((r) => setTimeout(r, 100));
  fs.writeFileSync(readerRunPath(id), JSON.stringify({ ...old, startedAt: ago(146) }));
  fs.writeFileSync(oldResult, JSON.stringify({ ...JSON.parse(fs.readFileSync(oldResult, 'utf8')), code: null, timedOut: true, finishedAt: ago(126) }));
  fs.writeFileSync(readerFile(id, old.run, 'out'), 'How would you like to log in?\n  1. Log in with browser\n  2. Paste a token manually\n  3. Log in with Windsurf for Enterprise\n');
  assert.equal((await secondReading(id, 'review', run)).code, 0);
  const one = await run('finish', id);
  assert.equal(one.code, 0, one.stdout + one.stderr);
  assert.notEqual(checkedBy(id), 'a second reader with fresh context', 'round one was not read by a reader of the harness');
  assert.equal(loadInvestigation(id)!.status, 'done');
  // and the removal of the worktree could not finish: a folder is left where it goes
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'src', 'left-behind.ts'), 'old\n');
  const before = calls().length;

  // Round two: the same command again. The review begins afresh, the folder is cleared, the old reader is said to be
  // past, and a new reader is started with the command line somebody is signed in to, in the readers' folder.
  const again = await run('start', '--pr', PR_URL);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /This review was finished before; it starts afresh\./);
  assert.equal(git(wt, ['rev-parse', 'HEAD']).stdout.trim(), fx.headSha);
  assert.equal(loadVerdicts(id), null, 'the reading of the round before is not kept');
  assert.equal((await run('check', id)).code, 0, 'the report of the round before still passes');
  const unread = await run('finish', id);
  assert.equal(unread.code, 1, 'not finished without a second reading');
  const two = await launch(id, '--run', '--agent', 'devin', '--wait', '60');
  assert.equal(two.code, 0, two.stdout + two.stderr);
  assert.match(two.stdout, new RegExp(`^An earlier reader for ${id} \\(a devin session, started 146 min \\d+ s ago\\) brought no verdicts: it did not finish within 20 min 0 s and was ended \\(what it printed last: "How would you like to log in\\?[^"]*"\\)\\. That is past, and nothing of it is recorded: the harness starts a new reader now\\.\\n`));
  assert.match(two.stdout, /Started a second reader for i-[0-9a-f]{10}: a fresh devin session reads [^\n]*\(started as `devin-fed`\)/);
  assert.match(two.stdout, /Recorded the second reading/);
  const made = calls().slice(before);
  assert.deepEqual(made.map((c) => [c.name, fs.realpathSync(c.cwd)]), [['devin-fed', fs.realpathSync(readerRoom())]]);
  const fin = await run('finish', id);
  assert.equal(fin.code, 0, fin.stdout + fin.stderr);
  assert.equal(checkedBy(id), 'a second reader with fresh context');
  assert.equal(fs.existsSync(wt), false);

  // Round three, straight after: afresh again, and a reader of its own again (the one of round two is not reused)
  const third = await run('start', '--pr', PR_URL);
  assert.equal(third.code, 0, third.stderr);
  assert.equal(loadVerdicts(id), null);
  const three = await launch(id, '--run', '--agent', 'devin', '--wait', '60');
  assert.equal(three.code, 0, three.stdout + three.stderr);
  assert.doesNotMatch(three.stdout, /An earlier reader|on its way already/);
  assert.match(three.stdout, /Started a second reader/);
  assert.match(three.stdout, /Recorded the second reading/);
  assert.equal(calls().length, before + 2, 'one new reader for each round');
  assert.equal((await run('finish', id)).code, 0);
  assert.equal(checkedBy(id), 'a second reader with fresh context');
});
