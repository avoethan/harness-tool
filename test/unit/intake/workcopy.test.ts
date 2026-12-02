import { test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as intakeMain } from '../../../src/commands/intake';
import { main as worktreeMain, personAtTerminal } from '../../../src/commands/worktree';
import { buildBrief, getCurrentTask, loadBrief, reassemble, runDir, saveBrief, taskRepoPath, type BriefFile } from '../../../src/intake/brief';
import { cleanWorkingCopies, copyLocalFiles, folderBusy, installCommandFor, listWorkingCopies, placeAfterChange, placementLockPath, placeTask, workingCopyPath, worktreeSettings } from '../../../src/intake/workcopy';
import { defaultConfig, repoIdFor, saveConfig } from '../../../src/lib/config';
import { worktreesHome } from '../../../src/lib/paths';
import { scopeRepoId } from '../../../src/discover/checks';
import { listWorktrees } from '../../../src/land/gitops';
import type { HarnessConfig } from '../../../src/types';
import { capture, withTty } from '../commands/capture';
import { git, gitRepo, tempHome, write, type TempHome } from '../lifecycle/helpers';

let h: TempHome;
/** The repository folder, under a workspace whose name has a space. */
let repo: string;
let n = 0;

function config(extra: Partial<HarnessConfig> = {}): HarnessConfig {
  const c = defaultConfig({ setting: 'team', workspaceRoot: path.dirname(repo), repos: [{ id: repoIdFor(repo), path: repo, name: 'shop-api', isGit: true }], ...extra });
  saveConfig(c);
  return c;
}

/** A ticket file with its own text (so its own brief id). */
function ticket(what: string): string {
  const p = path.join(h.root, `ticket-${++n}.txt`);
  fs.writeFileSync(p, `Title: ${what}\nAcceptance Criteria:\n1. GET /orders/:id returns ${what.toLowerCase().replace(/\W+/g, '_')}\n`);
  return p;
}

async function intake(what: string, ...more: string[]): Promise<{ id: string; brief: BriefFile; stdout: string; stderr: string }> {
  const r = await capture(() => intakeMain(['--from', ticket(what), '--repo', repo, ...more]));
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const id = /Brief (t-[0-9a-f]{10})/.exec(r.stdout)![1];
  return { id, brief: loadBrief(id)!, stdout: r.stdout, stderr: r.stderr };
}

/** A bare remote the repository pushes its default branch to. */
function withRemote(): string {
  const remote = path.join(h.root, 'remote.git');
  fs.mkdirSync(remote);
  git(remote, ['init', '-q', '--bare', '-b', 'main']);
  git(repo, ['remote', 'add', 'origin', remote]);
  assert.equal(git(repo, ['push', '-q', '-u', 'origin', 'main']).code, 0);
  return remote;
}

/** Run as the user at a terminal: stdin and stdout are terminals and no agent's shell variable is set. */
async function asPerson<T>(fn: () => Promise<T>): Promise<T> {
  const agentVar = /^(CLAUDECODE$|CLAUDE_CODE_|CODEX_|DEVIN_|CURSOR_AGENT$|CURSOR_TRACE_ID$|GEMINI_CLI$|AIDER_|HARNESS_UNATTENDED$)/;
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(process.env)) {
    if (agentVar.test(k)) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  }
  let out!: T;
  try {
    await withTty(true, true, async () => {
      out = await fn();
    });
  } finally {
    Object.assign(process.env, saved);
  }
  return out;
}

function commitIn(dir: string, file: string, text: string): void {
  write(path.join(dir, file), text);
  git(dir, ['add', '-A']);
  assert.equal(git(dir, ['commit', '-q', '-m', `change ${file}`]).code, 0);
}

beforeEach(() => {
  h = tempHome('harness-workcopy-');
  repo = gitRepo(path.join(h.root, 'my work', 'shop api'), { 'package.json': JSON.stringify({ name: 'shop-api', scripts: { test: 'vitest run' } }) });
  config();
});
afterEach(() => h.cleanup());

test('a clean repository folder with no other task is used as it is: no working copy is made', async () => {
  const a = await intake('Order total');
  assert.deepEqual(a.brief.repos, [repoIdFor(repo)]);
  assert.equal(a.brief.workingCopies, undefined);
  assert.doesNotMatch(a.stdout, /separate working copy/);
  assert.equal(listWorktrees(repo).length, 1);
  // the same ticket read again stays in the folder it already works in, even with its own changes there
  write(path.join(repo, 'notes.txt'), 'work in progress\n');
  const again = await intake('Order total');
  assert.equal(again.id, a.id);
  assert.deepEqual(again.brief.repos, [repoIdFor(repo)]);
});

test('a second ticket in a folder where another task is still open gets its own working copy, and the task points there', async () => {
  const first = await intake('Order total');
  const second = await intake('Order discount');
  const copy = second.brief.workingCopies![0];
  // outside the repository folder, in the task-worktrees folder, on the task's branch, from the default branch
  assert.equal(copy.path, workingCopyPath(worktreesHome(), repo, second.id));
  assert.ok(!copy.path.startsWith(repo + path.sep));
  assert.equal(copy.branch, `task/${second.id}`);
  assert.equal(copy.base, git(repo, ['rev-parse', 'main']).stdout.trim());
  assert.ok(listWorktrees(repo).some((w) => w.path === copy.path && w.branch === `task/${second.id}`));
  assert.ok(fs.existsSync(path.join(copy.path, 'package.json')));
  // one plain line per repository says where the task works and why
  assert.ok(second.stdout.includes(`shop-api: working in ${copy.path} (a separate working copy, because task ${first.id} is still open in shop api)`), second.stdout);
  assert.match(second.stdout, /run every harness command from that folder/);
  // the brief names the copy everywhere: repository id, path, units, base commit; the name stays the repository's
  const id = repoIdFor(copy.path);
  assert.deepEqual(second.brief.repos, [id]);
  assert.deepEqual(second.brief.repoMap.repos[id], { name: 'shop-api', path: copy.path });
  assert.ok(second.brief.units.every((u) => u.repo === id));
  assert.equal(second.brief.baseShas[id], copy.base);
  assert.deepEqual(Object.keys(second.brief.baseShas), [id]);
  assert.match(second.stdout, /U1 {2}shop-api: /);
  // the copy is the second task's; the folder stays the first task's
  assert.equal(getCurrentTask(id), second.id);
  assert.equal(getCurrentTask(repoIdFor(repo)), first.id);
  // a rebuild of the brief (an answer, a correction) keeps the copy, whether it is started from the copy or from the folder
  for (const from of [copy.path, repo]) {
    const rebuilt = reassemble(second.brief, { config: config(), defaultRepoPath: from });
    assert.deepEqual(rebuilt.repos, [id], from);
    assert.equal(rebuilt.repoMap.repos[id].name, 'shop-api');
  }
  const show = await capture(() => intakeMain(['show', second.id]));
  assert.ok(show.stdout.includes(`working in ${copy.path} (a separate working copy`));
});

test('the one place a task resolves a repository path returns the working copy, else the folder itself', () => {
  const copy = { repo, name: 'shop-api', path: path.join(h.root, 'copies', 'x'), branch: 'task/x', base: '', reason: 'r', createdAt: '' };
  assert.equal(taskRepoPath([copy], repo), copy.path);
  assert.equal(taskRepoPath([copy], copy.path), copy.path);
  assert.equal(taskRepoPath([{ ...copy, removedAt: 'then' }], repo), repo);
  assert.equal(taskRepoPath(undefined, repo), repo);
});

test('untracked files alone do not make a folder busy: a stray note or an editor folder costs no copy and no install', async () => {
  write(path.join(repo, 'scratch.txt'), 'mine\n');
  write(path.join(repo, '.idea', 'workspace.xml'), '<x/>\n');
  assert.equal(folderBusy(repo, 't-other'), null);
  const a = await intake('Order total');
  assert.equal(a.brief.workingCopies, undefined);
  assert.deepEqual(a.brief.repos, [repoIdFor(repo)]);
});

test('a staged file makes a folder busy, even a new one', () => {
  write(path.join(repo, 'new.js'), '1\n');
  assert.equal(folderBusy(repo, 't-other'), null);
  git(repo, ['add', 'new.js']);
  assert.equal(folderBusy(repo, 't-other'), 'shop api has uncommitted changes to tracked files (1 file)');
});

test('a folder with a modified tracked file is busy: the task works in a copy and the change stays where it is', async () => {
  const mine = JSON.stringify({ name: 'shop-api', scripts: { test: 'vitest run --mine' } });
  write(path.join(repo, 'package.json'), mine);
  const a = await intake('Order total');
  const copy = a.brief.workingCopies![0];
  assert.match(a.stdout, /a separate working copy, because shop api has uncommitted changes to tracked files \(1 file\)/);
  assert.notEqual(fs.readFileSync(path.join(copy.path, 'package.json'), 'utf8'), mine);
  assert.equal(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'), mine);
  assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(), 'main');
});

test("a folder left on another open task's branch is busy, and the copy starts from the default branch, not from that branch", async () => {
  const first = await intake('Order total');
  git(repo, ['switch', '-q', '-c', `task/${first.id}`]);
  commitIn(repo, 'total.js', 'module.exports = 1;\n');
  assert.equal(folderBusy(repo, 't-other'), `shop api is on the branch task/${first.id} of task ${first.id}, which is still open`);
  const second = await intake('Order discount');
  const copy = second.brief.workingCopies![0];
  assert.ok(second.stdout.includes(`because shop api is on the branch task/${first.id} of task ${first.id}, which is still open`), second.stdout);
  assert.equal(copy.base, git(repo, ['rev-parse', 'main']).stdout.trim());
  assert.ok(!fs.existsSync(path.join(copy.path, 'total.js')));
  // the folder itself was not switched
  assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(), `task/${first.id}`);
});

test('a folder is free again once its task is handed over (gate passed, write-up written) or its branch is merged', async () => {
  const first = await intake('Order total');
  assert.equal(folderBusy(repo, 't-other'), `task ${first.id} is still open in shop api`);
  const dir = runDir(repoIdFor(repo), first.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify({ version: 1, verdict: 'PASS' }));
  fs.writeFileSync(path.join(dir, 'writeup.md'), '# done\n');
  assert.equal(folderBusy(repo, 't-other'), null);
  // on the task's branch with its work merged into the default branch: nothing of an open task is there
  fs.rmSync(path.join(dir, 'writeup.md'));
  git(repo, ['switch', '-q', '-c', `task/${first.id}`]);
  commitIn(repo, 'total.js', 'module.exports = 1;\n');
  assert.match(folderBusy(repo, 't-other') ?? '', /is on the branch/);
  git(repo, ['branch', '-q', '-f', 'main', 'HEAD']);
  assert.equal(folderBusy(repo, 't-other'), null);
  // a task that left nothing in the folder and has not moved for weeks no longer holds it
  git(repo, ['switch', '-q', 'main']);
  assert.equal(folderBusy(repo, 't-other', new Date(Date.now() + 30 * 86_400_000)), null);
});

test('worktrees.mode never makes no copy and prints a clear warning that the folder is busy and why', async () => {
  config({ worktrees: { mode: 'never' } });
  write(path.join(repo, 'package.json'), '{}\n');
  const a = await intake('Order total');
  assert.equal(a.brief.workingCopies, undefined);
  assert.deepEqual(a.brief.repos, [repoIdFor(repo)]);
  assert.equal(listWorktrees(repo).length, 1);
  assert.ok(a.stdout.includes(`WARNING: shop-api (${repo}) is busy: shop api has uncommitted changes to tracked files (1 file). worktrees.mode is never, so this task works in the same folder`), a.stdout);
});

test('worktrees.mode always makes a copy for a free folder, and worktrees.dir decides where', async () => {
  const dir = path.join(h.root, 'copies here');
  config({ worktrees: { mode: 'always', dir } });
  const a = await intake('Order total');
  const copy = a.brief.workingCopies![0];
  assert.equal(path.dirname(path.dirname(copy.path)), dir);
  assert.equal(path.basename(copy.path), a.id);
  assert.match(a.stdout, /a separate working copy, because worktrees\.mode is always/);
  assert.deepEqual(a.brief.repos, [repoIdFor(copy.path)]);
  // reading the same ticket again reuses the copy instead of making another
  const again = await intake('Order total');
  assert.equal(again.brief.workingCopies!.length, 1);
  assert.equal(listWorktrees(repo).length, 2);
});

test('the copy folder is short and named after the ticket key when the brief has one', () => {
  const p = workingCopyPath('/copies', '/work/a-very-long-repository-name-that-goes-on-and-on-for-ever', 'SHOP-102');
  assert.equal(path.basename(p), 'SHOP-102');
  assert.ok(path.basename(path.dirname(p)).length <= 31, p);
  assert.match(path.basename(path.dirname(p)), /^a-very-long-repository-n-[0-9a-f]{6}$/);
});

test("dependencies are installed in the copy with the machine's install command, else the lockfile's", () => {
  const dir = path.join(h.root, 'pm');
  const only = (file: string) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
    if (file) fs.writeFileSync(path.join(dir, file), '');
    return dir;
  };
  assert.deepEqual(installCommandFor(only('package-lock.json'), null), ['npm', 'ci']);
  assert.deepEqual(installCommandFor(only('yarn.lock'), null), ['yarn', 'install', '--frozen-lockfile']);
  assert.deepEqual(installCommandFor(only('pnpm-lock.yaml'), null), ['pnpm', 'install', '--frozen-lockfile']);
  assert.equal(installCommandFor(only(''), null), null);
  assert.deepEqual(installCommandFor(only('yarn.lock'), { verify: { installCommand: 'npm ci --legacy-peer-deps' } }), ['npm', 'ci', '--legacy-peer-deps']);
  // a hand-edited value that is not one plain install command is not run
  assert.deepEqual(installCommandFor(only('package-lock.json'), { verify: { installCommand: 'npm ci; rm -rf .' } }), ['npm', 'ci']);
});

test('the install runs in the new copy; when it fails intake still succeeds and the agent is told the exact command', () => {
  const c = config({ worktrees: { mode: 'always' }, verify: { installCommand: 'npm ci --legacy-peer-deps' } });
  const ctx = { config: c, defaultRepoPath: repo, repoPinned: true };
  const calls: Array<{ argv: string[]; cwd: string }> = [];
  const ok = placeTask(buildBrief(fs.readFileSync(ticket('Order total'), 'utf8'), ctx), ctx, {
    config: c,
    install: (argv, cwd) => (calls.push({ argv, cwd }), { code: 0, stdout: '', stderr: '', timedOut: false }),
  });
  assert.deepEqual(calls, [{ argv: ['npm', 'ci', '--legacy-peer-deps'], cwd: ok.made[0].path }]);
  assert.deepEqual(ok.made[0].install, { command: 'npm ci --legacy-peer-deps', ok: true });
  assert.deepEqual(ok.notes, []);
  const failed = placeTask(buildBrief(fs.readFileSync(ticket('Order discount'), 'utf8'), ctx), ctx, {
    config: c,
    install: () => ({ code: 1, stdout: '', stderr: 'npm ERR! code ERESOLVE\nnpm ERR! could not resolve\n', timedOut: false }),
  });
  const copy = failed.brief.workingCopies![0];
  assert.deepEqual(copy.install, { command: 'npm ci --legacy-peer-deps', ok: false, detail: 'npm ERR! could not resolve' });
  assert.deepEqual(failed.brief.repos, [repoIdFor(copy.path)]);
  assert.equal(failed.notes.length, 1);
  assert.ok(failed.notes[0].includes('the dependencies are NOT installed in the working copy (`npm ci --legacy-peer-deps` failed: npm ERR! could not resolve)'), failed.notes[0]);
  assert.ok(failed.notes[0].endsWith(`cd "${copy.path}", then npm ci --legacy-peer-deps`), failed.notes[0]);
});

test('worktree list shows task, repository, path, branch and state for every copy', async () => {
  await intake('Order total');
  const second = await intake('Order discount');
  const copy = second.brief.workingCopies![0];
  const empty = await capture(() => worktreeMain(['list']));
  assert.ok(empty.stdout.includes(`${second.id}  shop-api  ${copy.path}  task/${second.id}  clean, no commits yet, task open`), empty.stdout);
  write(path.join(copy.path, 'new.js'), '1\n');
  const dirty = JSON.parse((await capture(() => worktreeMain(['list', '--json']))).stdout);
  assert.equal(dirty.length, 1);
  assert.deepEqual(
    { task: dirty[0].task, repo: dirty[0].repo, path: dirty[0].path, branch: dirty[0].branch, dirty: dirty[0].dirty, taskOpen: dirty[0].taskOpen },
    { task: second.id, repo: 'shop-api', path: copy.path, branch: `task/${second.id}`, dirty: 1, taskOpen: true },
  );
  fs.rmSync(path.join(copy.path, 'new.js'));
  commitIn(copy.path, 'discount.js', '1\n');
  const unpushed = await capture(() => worktreeMain(['list']));
  assert.match(unpushed.stdout, /clean, unpushed, task open/);
  assert.equal((await capture(() => worktreeMain([]))).code, 2);
});

test('worktree clean removes a clean copy whose task is merged, and keeps dirty, unpushed and open ones with the reason', async () => {
  withRemote();
  await intake('Order total');
  const merged = await intake('Order discount');
  const dirty = await intake('Order tax');
  const unpushed = await intake('Order shipping');
  const open = await intake('Order notes');
  const at = (x: { brief: BriefFile }) => x.brief.workingCopies![0].path;
  // merged: committed, then the default branch moved to it and was pushed
  commitIn(at(merged), 'discount.js', '1\n');
  git(repo, ['merge', '-q', '--ff-only', `task/${merged.id}`]);
  git(repo, ['push', '-q', 'origin', 'main']);
  // dirty: its work is merged too, but a file is left uncommitted
  commitIn(at(dirty), 'tax.js', '1\n');
  git(repo, ['merge', '-q', '--no-edit', `task/${dirty.id}`]);
  git(repo, ['push', '-q', 'origin', 'main']);
  write(path.join(at(dirty), 'left.txt'), 'x\n');
  // unpushed: commits that are nowhere else
  commitIn(at(unpushed), 'shipping.js', '1\n');
  // open: pushed, not merged
  commitIn(at(open), 'notes.js', '1\n');
  git(at(open), ['push', '-q', 'origin', `task/${open.id}`]);

  const r = await capture(() => worktreeMain(['clean']));
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes(`Removed ${at(merged)} (shop-api, task ${merged.id}): its task is closed (its branch is in main). The branch task/${merged.id} stays.`), r.stdout);
  assert.ok(r.stdout.includes(`Kept ${at(dirty)} (shop-api, task ${dirty.id}): it has uncommitted changes (1 file); commit or discard them first.`), r.stdout);
  assert.ok(r.stdout.includes(`Kept ${at(unpushed)} (shop-api, task ${unpushed.id}): its task is still open (its branch task/${unpushed.id} is not in main yet).`), r.stdout);
  assert.ok(r.stdout.includes(`Kept ${at(open)} (shop-api, task ${open.id}): its task is still open`), r.stdout);
  assert.ok(!fs.existsSync(at(merged)));
  for (const kept of [dirty, unpushed, open]) assert.ok(fs.existsSync(at(kept)));
  assert.equal(fs.readFileSync(path.join(at(dirty), 'left.txt'), 'utf8'), 'x\n');
  // the branch of the removed copy stays, git no longer lists the worktree, and the register no longer lists the copy
  assert.equal(git(repo, ['rev-parse', '--verify', '-q', `task/${merged.id}`]).code, 0);
  assert.ok(!listWorktrees(repo).some((w) => w.path === at(merged)));
  assert.deepEqual(listWorkingCopies().map((x) => x.brief.id).sort(), [dirty.id, unpushed.id, open.id].sort());
  assert.ok(loadBrief(merged.id)!.workingCopies![0].removedAt);
});

test('a branch merged as one squashed commit counts as merged', async () => {
  await intake('Order total');
  const t = await intake('Order discount');
  const wt = t.brief.workingCopies![0].path;
  commitIn(wt, 'a.js', '1\n');
  commitIn(wt, 'b.js', '2\n');
  commitIn(repo, 'unrelated.js', '0\n');
  assert.equal(git(repo, ['merge', '-q', '--squash', `task/${t.id}`]).code, 0);
  assert.equal(git(repo, ['commit', '-q', '-m', 'discount (squashed)']).code, 0);
  const res = cleanWorkingCopies();
  assert.deepEqual(res.map((e) => [e.state.task, e.removed]), [[t.id, true]]);
  assert.ok(!fs.existsSync(wt));
});

test('worktree remove refuses a dirty copy and an unpushed one outright, and removes a pushed clean one by task or by path', async () => {
  withRemote();
  await intake('Order total');
  const a = await intake('Order discount');
  const wt = a.brief.workingCopies![0].path;
  write(path.join(wt, 'left.txt'), 'x\n');
  const dirty = await asPerson(() => capture(() => worktreeMain(['remove', a.id])));
  assert.equal(dirty.code, 1);
  assert.ok(dirty.stdout.includes(`Kept ${wt} (shop-api, task ${a.id}): it has uncommitted changes (1 file); commit or discard them first. Nothing was removed; there is no way to force it.`), dirty.stdout);
  // --force is not a way around it
  assert.equal((await asPerson(() => capture(() => worktreeMain(['remove', a.id, '--force'])))).code, 1);
  assert.ok(fs.existsSync(path.join(wt, 'left.txt')));
  fs.rmSync(path.join(wt, 'left.txt'));
  commitIn(wt, 'discount.js', '1\n');
  const unpushed = await asPerson(() => capture(() => worktreeMain(['remove', wt])));
  assert.equal(unpushed.code, 1);
  assert.match(unpushed.stdout, /has commits that are not pushed and not merged; push the branch first/);
  assert.ok(fs.existsSync(wt));
  git(wt, ['push', '-q', 'origin', `task/${a.id}`]);
  const done = await asPerson(() => capture(() => worktreeMain(['remove', wt])));
  assert.equal(done.code, 0, done.stdout + done.stderr);
  assert.ok(done.stdout.includes(`Removed ${wt} (shop-api, task ${a.id}). The branch task/${a.id} stays.`));
  assert.ok(!fs.existsSync(wt));
  assert.equal((await capture(() => worktreeMain(['remove', 't-nothing']))).code, 1);
  assert.equal((await capture(() => worktreeMain(['remove']))).code, 2);
});

test('the next intake cleans up the copies of finished tasks by itself and leaves the others', async () => {
  await intake('Order total');
  const done = await intake('Order discount');
  const open = await intake('Order tax');
  const wt = done.brief.workingCopies![0].path;
  commitIn(wt, 'discount.js', '1\n');
  git(repo, ['merge', '-q', '--ff-only', `task/${done.id}`]);
  commitIn(open.brief.workingCopies![0].path, 'tax.js', '1\n');
  const next = await intake('Order shipping');
  assert.ok(next.stderr.includes(`Removed the working copy ${wt} of task ${done.id} (shop-api)`), next.stderr);
  assert.ok(!fs.existsSync(wt));
  assert.ok(fs.existsSync(open.brief.workingCopies![0].path));
});

test('a copy deleted by hand does not strand its task: the next intake of the ticket places it again', async () => {
  await intake('Order total');
  const a = await intake('Order discount');
  const wt = a.brief.workingCopies![0].path;
  fs.rmSync(wt, { recursive: true, force: true });
  const again = await intake('Order discount');
  const live = again.brief.workingCopies!.filter((c) => !c.removedAt);
  assert.equal(live.length, 1);
  assert.ok(fs.existsSync(path.join(live[0].path, 'package.json')));
  assert.deepEqual(again.brief.repos, [repoIdFor(live[0].path)]);
  saveBrief(again.brief);
});

test("intake started inside one task's working copy is about the repository: the new task gets its own copy, never the other task's", async () => {
  await intake('Order total');
  const a = await intake('Order discount');
  const wtA = a.brief.workingCopies![0].path;
  const r = await capture(() => intakeMain(['--from', ticket('Order tax'), '--repo', wtA]));
  assert.equal(r.code, 0, r.stderr);
  const b = loadBrief(/Brief (t-[0-9a-f]{10})/.exec(r.stdout)![1])!;
  const wtB = b.workingCopies![0].path;
  assert.notEqual(wtB, wtA);
  assert.equal(b.workingCopies![0].repo, repo);
  assert.deepEqual(b.repos, [repoIdFor(wtB)]);
  assert.equal(b.repoMap.repos[repoIdFor(wtB)].name, 'shop-api');
  assert.equal(getCurrentTask(repoIdFor(wtA)), a.id);
  // an answer recorded for the first task from inside its copy keeps it there
  const again = await capture(() => intakeMain(['answer', a.id, '--all-recommended', '--repo', wtA]));
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(loadBrief(a.id)!.repos, [repoIdFor(wtA)]);
});

test("a standard recorded for a repository applies in the task's working copy of it", async () => {
  await intake('Order total');
  const a = await intake('Order discount');
  const wt = a.brief.workingCopies![0].path;
  assert.equal(scopeRepoId(wt), repoIdFor(repo));
  assert.equal(scopeRepoId(repo), repoIdFor(repo));
});

test('git-ignored local files the app needs are copied into a new working copy, by name, and nothing else is', async () => {
  commitIn(repo, '.gitignore', '.env\n.env.*\n!.env.example\nnode_modules/\nlocal/\n*.log\n');
  commitIn(repo, '.env.example', 'KEY=\n');
  write(path.join(repo, '.env'), 'KEY=value-one\n');
  write(path.join(repo, 'apps', 'api', '.env.local'), 'KEY=value-two\n');
  fs.chmodSync(path.join(repo, '.env'), 0o600);
  write(path.join(repo, 'node_modules', 'pkg', '.env'), 'no\n'); // a dependency folder
  write(path.join(repo, 'debug.log'), 'no\n'); // ignored, but not a name on the list
  write(path.join(repo, 'env.untracked'), 'no\n'); // not ignored
  write(path.join(repo, '.env.big'), 'x'.repeat(1024 * 1024 + 1)); // over 1 MB
  fs.symlinkSync(path.join(h.root, 'elsewhere'), path.join(repo, '.env.link')); // a link is never followed
  config({ worktrees: { mode: 'always' } });
  const a = await intake('Order total');
  const copy = a.brief.workingCopies![0];
  assert.deepEqual([...copy.localFiles!].sort(), ['.env', 'apps/api/.env.local']);
  assert.equal(fs.readFileSync(path.join(copy.path, '.env'), 'utf8'), 'KEY=value-one\n');
  assert.equal(fs.readFileSync(path.join(copy.path, 'apps', 'api', '.env.local'), 'utf8'), 'KEY=value-two\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(copy.path, '.env')).mode & 0o777, 0o600);
  for (const not of ['node_modules', 'debug.log', 'env.untracked', '.env.big', '.env.link']) assert.ok(!fs.existsSync(path.join(copy.path, not)), not);
  // the brief names the files and never shows what is in them; the copy stays clean for git
  assert.ok(a.stdout.includes('shop-api: 2 local files (git-ignored) copied into the working copy from the repository folder: '), a.stdout);
  assert.ok(a.stdout.includes('apps/api/.env.local'));
  assert.ok(!a.stdout.includes('value-one') && !JSON.stringify(a.brief).includes('value-'));
  assert.equal(git(copy.path, ['status', '--porcelain']).stdout.trim(), '');
  // a file the copy already has is never overwritten
  fs.writeFileSync(path.join(copy.path, '.env'), 'KEY=changed-in-the-copy\n');
  assert.deepEqual(copyLocalFiles(repo, copy.path, ['.env', '.env.*']), []);
  assert.equal(fs.readFileSync(path.join(copy.path, '.env'), 'utf8'), 'KEY=changed-in-the-copy\n');
});

test('worktrees.copyFiles chooses the names, [] copies nothing, and a list that is not plain names falls back to the default', async () => {
  commitIn(repo, '.gitignore', '.env\nlocal.settings.json\n');
  write(path.join(repo, '.env'), 'A=1\n');
  write(path.join(repo, 'local.settings.json'), '{}\n');
  config({ worktrees: { mode: 'always', copyFiles: ['local.settings.*'] } });
  const a = await intake('Order total');
  assert.deepEqual(a.brief.workingCopies![0].localFiles, ['local.settings.json']);
  config({ worktrees: { mode: 'always', copyFiles: [] } });
  const b = await intake('Order discount');
  assert.equal(b.brief.workingCopies![0].localFiles, undefined);
  assert.doesNotMatch(b.stdout, /local file/);
  assert.deepEqual(worktreeSettings({ worktrees: { copyFiles: ['../.env'] } }).copyFiles, ['.env', '.env.*']);
  assert.deepEqual(worktreeSettings({}).copyFiles, ['.env', '.env.*']);
});

test("an agent cannot remove the working copy of a task that is still open; the user at a terminal can, and the brief then points at the repository folder", async () => {
  await intake('Order total');
  const a = await intake('Order discount');
  const wt = a.brief.workingCopies![0].path;
  // an agent's shell: no terminal, or a terminal with the agent's variable set
  const agent = await capture(() => worktreeMain(['remove', a.id]));
  assert.equal(agent.code, 1);
  assert.match(agent.stdout, /its task is still open \(.*\), so an agent cannot remove it; the user runs this command in a terminal/);
  assert.ok(fs.existsSync(path.join(wt, 'package.json')));
  await withTty(true, true, async () => {
    assert.equal(personAtTerminal({ CLAUDECODE: '1' }), false);
    assert.equal(personAtTerminal({ CODEX_SANDBOX: 'seatbelt' }), false);
    assert.equal(personAtTerminal({ PATH: '/usr/bin' }), true);
  });
  await withTty(false, true, async () => assert.equal(personAtTerminal({}), false));
  const user = await asPerson(() => capture(() => worktreeMain(['remove', a.id])));
  assert.equal(user.code, 0, user.stdout + user.stderr);
  assert.ok(!fs.existsSync(wt));
  // no brief names the folder that is gone: the task is back on the repository folder
  const after = loadBrief(a.id)!;
  assert.ok(after.workingCopies![0].removedAt);
  assert.deepEqual(after.repos, [repoIdFor(repo)]);
  assert.equal(after.repoMap.repos[repoIdFor(repo)].path, repo);
  assert.ok(!JSON.stringify({ ...after, workingCopies: [] }).includes(JSON.stringify(wt).slice(1, -1)));
  const shown = await capture(() => intakeMain(['show', a.id]));
  assert.ok(!shown.stdout.includes(wt), shown.stdout);
});

test('git-ignored files that exist only in the copy keep it, by name; dependency folders, caches and unchanged copied files do not', async () => {
  commitIn(repo, '.gitignore', '.env\nscratch/\nnode_modules/\n.eslintcache\n');
  write(path.join(repo, '.env'), 'KEY=one\n');
  await intake('Order total');
  const a = await intake('Order discount');
  const wt = a.brief.workingCopies![0].path;
  assert.equal(fs.readFileSync(path.join(wt, '.env'), 'utf8'), 'KEY=one\n');
  write(path.join(wt, 'scratch', 'notes.md'), 'what I found\n');
  const notes = await asPerson(() => capture(() => worktreeMain(['remove', a.id])));
  assert.equal(notes.code, 1);
  assert.match(notes.stdout, /it holds 1 git-ignored file or folder that exist nowhere else \(scratch\/\); move them out or delete them first/);
  assert.equal(fs.readFileSync(path.join(wt, 'scratch', 'notes.md'), 'utf8'), 'what I found\n');
  fs.rmSync(path.join(wt, 'scratch'), { recursive: true });
  // the copied local file, edited in the copy
  fs.chmodSync(path.join(wt, '.env'), 0o600);
  fs.writeFileSync(path.join(wt, '.env'), 'KEY=two\n');
  const edited = await asPerson(() => capture(() => worktreeMain(['remove', a.id])));
  assert.equal(edited.code, 1);
  assert.match(edited.stdout, /git-ignored file or folder that exist nowhere else \(\.env\)/);
  assert.ok(!edited.stdout.includes('KEY='));
  assert.match((await capture(() => worktreeMain(['list']))).stdout, /1 ignored file\(s\) of its own/);
  // the automatic cleanup keeps it too, also once the task is closed
  commitIn(wt, 'discount.js', '1\n');
  git(repo, ['merge', '-q', '--ff-only', `task/${a.id}`]);
  const kept = cleanWorkingCopies();
  assert.deepEqual(kept.map((e) => [e.state.task, e.removed]), [[a.id, false]]);
  assert.match(kept[0].why, /exist nowhere else \(\.env\)/);
  assert.equal(fs.readFileSync(path.join(wt, '.env'), 'utf8'), 'KEY=two\n');
  // back to what the repository folder has, plus what an install and a linter leave: nothing of its own
  fs.writeFileSync(path.join(wt, '.env'), 'KEY=one\n');
  write(path.join(wt, 'node_modules', 'x', 'index.js'), '1\n');
  write(path.join(wt, '.eslintcache'), '[]\n');
  assert.deepEqual(cleanWorkingCopies().map((e) => [e.state.task, e.removed]), [[a.id, true]]);
  assert.ok(!fs.existsSync(wt));
});

test('a working copy deleted outside the harness is said so when the brief is shown, and the task is placed again', async () => {
  await intake('Order total');
  const a = await intake('Order discount');
  const wt = a.brief.workingCopies![0].path;
  fs.rmSync(wt, { recursive: true, force: true });
  const shown = await capture(() => intakeMain(['show', a.id]));
  assert.ok(shown.stdout.includes(`the working copy ${wt} is gone (it was deleted outside the harness)`), shown.stdout);
  const b = loadBrief(a.id)!;
  const live = b.workingCopies!.filter((c) => !c.removedAt);
  assert.equal(live.length, 1);
  assert.ok(fs.existsSync(path.join(live[0].path, 'package.json')));
  assert.deepEqual(b.repos, [repoIdFor(live[0].path)]);
  for (const id of b.repos) assert.ok(fs.existsSync(b.repoMap.repos[id].path));
});

test('an answer that leaves a task in a folder another open task now holds moves it to its own copy, and a changed set of repositories is placed the same way', async () => {
  const a = await intake('Order total');
  assert.equal(a.brief.workingCopies, undefined);
  // the folder is taken by another task meanwhile
  config({ worktrees: { mode: 'never' } });
  const other = await intake('Order discount');
  assert.equal(getCurrentTask(repoIdFor(repo)), other.id);
  config();
  const r = await capture(() => intakeMain(['answer', a.id, '--all-recommended', '--repo', repo]));
  assert.equal(r.code, 0, r.stderr);
  const b = loadBrief(a.id)!;
  assert.equal(b.workingCopies?.length, 1);
  assert.match(b.workingCopies![0].reason, new RegExp(`task ${other.id} is still open`));
  assert.deepEqual(b.repos, [repoIdFor(b.workingCopies![0].path)]);
  // the function a correction calls: a brief whose repository is busy comes back placed in a copy
  const ctx = { config: { repos: [{ id: repoIdFor(repo), path: repo, name: 'shop-api', isGit: true }] }, defaultRepoPath: repo };
  const moved = placeAfterChange(buildBrief('Title: Order tax\nAcceptance Criteria:\n1. GET /orders/:id returns tax\n', ctx), ctx, { fetch: false });
  assert.equal(moved.workingCopies?.length, 1);
  assert.deepEqual(moved.repos, [repoIdFor(moved.workingCopies![0].path)]);
});

test('placing a task records it in the folder at once, so a second placement started before the first is saved gets its own copy', () => {
  const ctx = { config: { repos: [{ id: repoIdFor(repo), path: repo, name: 'shop-api', isGit: true }] }, defaultRepoPath: repo };
  const one = buildBrief('Title: Order total\nAcceptance Criteria:\n1. GET /orders/:id returns total\n', ctx);
  const two = buildBrief('Title: Order discount\nAcceptance Criteria:\n1. GET /orders/:id returns discount\n', ctx);
  // the first caller has not saved anything yet
  assert.equal(placeTask(one, ctx, { fetch: false }).made.length, 0);
  assert.equal(getCurrentTask(repoIdFor(repo)), one.id);
  const second = placeTask(two, ctx, { fetch: false });
  assert.equal(second.made.length, 1);
  assert.match(second.made[0].reason, new RegExp(`task ${one.id} is still open`));
  assert.ok(!fs.existsSync(placementLockPath(repo)));
});

test('while another placement holds the lock of a folder the folder counts as busy; a lock left by a crashed run is taken over', () => {
  const ctx = { config: { repos: [{ id: repoIdFor(repo), path: repo, name: 'shop-api', isGit: true }] }, defaultRepoPath: repo };
  const lock = placementLockPath(repo);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  const held = placeTask(buildBrief('Title: Order total\nAcceptance Criteria:\n1. GET /orders/:id returns total\n', ctx), ctx, { fetch: false, lockWaitMs: 120 });
  assert.equal(held.made.length, 1);
  assert.match(held.made[0].reason, /another intake is placing a task in shop api right now/);
  assert.ok(fs.existsSync(lock), 'a lock held by somebody else is not removed');
  // two minutes old: nobody holds it
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);
  const free = placeTask(buildBrief('Title: Order discount\nAcceptance Criteria:\n1. GET /orders/:id returns discount\n', ctx), ctx, { fetch: false, lockWaitMs: 120 });
  assert.equal(free.made.length, 0);
  assert.ok(!fs.existsSync(lock));
});

test('a copy made again on the branch a task already has records where the branch left the default branch as its base, not the tip', async () => {
  withRemote();
  await intake('Order total');
  const a = await intake('Order discount');
  const first = a.brief.workingCopies![0];
  commitIn(first.path, 'discount.js', '1\n');
  git(first.path, ['push', '-q', 'origin', `task/${a.id}`]);
  const tip = git(first.path, ['rev-parse', 'HEAD']).stdout.trim();
  assert.equal((await asPerson(() => capture(() => worktreeMain(['remove', a.id])))).code, 0);
  const again = await intake('Order discount');
  const live = again.brief.workingCopies!.filter((c) => !c.removedAt);
  assert.equal(live.length, 1);
  assert.equal(git(live[0].path, ['rev-parse', 'HEAD']).stdout.trim(), tip);
  assert.equal(live[0].base, first.base);
  assert.notEqual(live[0].base, tip);
  // so its commits still count: unpushed work added now is seen
  const state = listWorkingCopies().find((x) => x.brief.id === a.id)!.state;
  assert.equal(state.commits, true);
});

test('a git worktree add that does not finish leaves nothing behind: the next attempt makes the copy', async () => {
  await intake('Order total');
  const ctx = { config: { repos: [{ id: repoIdFor(repo), path: repo, name: 'shop-api', isGit: true }] }, defaultRepoPath: repo };
  const b = buildBrief('Title: Order discount\nAcceptance Criteria:\n1. GET /orders/:id returns discount\n', ctx);
  const wt = workingCopyPath(worktreeSettings().dir, repo, b.id);
  // a folder with somebody's file in it where the copy would go: refused, and the file stays
  write(path.join(wt, 'mine.txt'), 'keep\n');
  const taken = placeTask(b, ctx, { fetch: false });
  assert.match(taken.notes.join('\n'), /A separate working copy could not be made \(.* exists and is not empty; move it away\)/);
  assert.equal(fs.readFileSync(path.join(wt, 'mine.txt'), 'utf8'), 'keep\n');
  fs.rmSync(wt, { recursive: true });
  // git is stopped before it can finish
  const failed = placeTask(b, ctx, { fetch: false, addTimeoutMs: 1 });
  assert.equal(failed.made.length, 0);
  assert.match(failed.notes.join('\n'), /A separate working copy could not be made/);
  assert.ok(!fs.existsSync(wt));
  assert.notEqual(git(repo, ['rev-parse', '--verify', '-q', `refs/heads/task/${b.id}`]).code, 0);
  assert.ok(!listWorktrees(repo).some((w) => w.branch === `task/${b.id}`));
  const ok = placeTask(b, ctx, { fetch: false });
  assert.equal(ok.made.length, 1, ok.notes.join('\n'));
  assert.ok(fs.existsSync(path.join(wt, 'package.json')));
});

test('a copied local file can never be committed from the copy, also when the default branch does not ignore its name', async () => {
  // the folder ignores .env through a .gitignore that is not committed: the copy's checkout has none
  write(path.join(repo, '.gitignore'), '.env\n');
  write(path.join(repo, '.env'), 'KEY=one\n');
  await intake('Order total');
  const a = await intake('Order discount');
  const wt = a.brief.workingCopies![0].path;
  assert.ok(fs.existsSync(path.join(wt, '.env')));
  assert.ok(!fs.existsSync(path.join(wt, '.gitignore')));
  assert.equal(git(wt, ['status', '--porcelain']).stdout.trim(), '');
  git(wt, ['add', '-A']);
  assert.equal(git(wt, ['diff', '--cached', '--name-only']).stdout.trim(), '');
  assert.equal(git(wt, ['check-ignore', '-q', '.env']).code, 0);
});

test('worktrees.dir is checked again when it is read: the home folder, a repository or a folder above one is never where copies go', () => {
  const home = worktreesHome();
  const hand = (dir: string) => worktreeSettings({ worktrees: { dir }, repos: [{ id: 'x', path: repo, name: 'shop-api', isGit: true }], workspaceRoot: path.dirname(repo) }).dir;
  assert.equal(hand(path.dirname(repo)), home);
  assert.equal(hand(path.dirname(path.dirname(repo))), home);
  assert.equal(hand(repo), home);
  assert.equal(hand(path.join(repo, 'copies')), home);
  assert.equal(hand(path.parse(repo).root), home);
  assert.equal(hand(path.join(h.root, 'copies')), path.join(h.root, 'copies'));
});
