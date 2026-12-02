/**
 * `harness investigate start --branch <name|.>`: the review of a pull request, of a branch in the local repository
 * that is not one. Nothing is read from GitHub (no token, no host), the head commit is read in a detached worktree,
 * and `finish` writes the review for the user without a draft: there is nothing to post.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../../../src/commands/investigate';
import { main as github } from '../../../src/commands/github';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { setHttpGet, setHttpPost } from '../../../src/lib/http';
import { loadInvestigation, prWorktreeDir, pullRequestPath, reportPath, reviewDraftPath, reviewMdPath, reviewSubject } from '../../../src/investigate/store';
import { defaultBaseRef, readLocalBranch } from '../../../src/investigate/review';
import { capture } from '../commands/capture';
import { git, gitRepo, tempHome, type TempHome } from '../lifecycle/helpers';
import { BASE_FILES, HEAD_FILES, reviewReport } from './review-helpers';

let h: TempHome;
let app: string;
const cwd0 = process.cwd();

setHttpGet(async () => {
  throw new Error('a local review reads nothing from the network');
});
setHttpPost(async () => {
  throw new Error('nothing may be posted');
});

function write(repo: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), content);
  }
}
function commit(repo: string, files: Record<string, string>, message: string): string {
  write(repo, files);
  git(repo, ['add', '-A']);
  assert.equal(git(repo, ['commit', '-q', '-m', message]).code, 0);
  return git(repo, ['rev-parse', 'HEAD']).stdout.trim();
}

before(() => {
  h = tempHome('harness-review-local-');
  app = gitRepo(path.join(h.workspace, 'app'), BASE_FILES);
  git(app, ['branch', '-M', 'main']);
  git(app, ['checkout', '-q', '-b', 'feature/low-stock-count']);
  commit(app, HEAD_FILES, 'Count the low stock items');
  // no github setting and no token: a local review needs neither
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace }));
  process.chdir(app);
});
after(() => {
  process.chdir(cwd0);
  h.cleanup();
});

const idOf = (stdout: string): string => /Review (i-[0-9a-f]{10}):/.exec(stdout)![1];

test('start --branch . reviews the branch checked out against main: the changed lines, a worktree of its head, the checkout untouched', async () => {
  const head = git(app, ['rev-parse', 'HEAD']).stdout.trim();
  const base = git(app, ['rev-parse', 'main']).stdout.trim();
  const r = await capture(() => main(['start', '--branch', '.']));
  assert.equal(r.code, 0, r.stderr);
  const id = idOf(r.stdout);
  const inv = loadInvestigation(id)!;
  assert.equal(inv.kind, 'review');
  assert.equal(inv.source, 'branch');
  const rv = inv.review!;
  assert.equal(rv.local, true);
  assert.equal(rv.headRef, 'feature/low-stock-count');
  assert.equal(rv.baseRef, 'main');
  assert.equal(rv.headSha, head);
  assert.equal(rv.baseSha, base);
  assert.deepEqual(
    rv.files.map((f) => [f.path, f.status, f.ranges]),
    [
      ['src/api/report.ts', 'added', [[1, 1]]],
      ['src/api/stock.ts', 'modified', [[2, 2], [5, 8]]],
      ['src/auth/session.ts', 'modified', [[1, 1]]],
    ],
  );
  assert.ok(rv.sensitive.some((s) => s.path === 'src/auth/session.ts'), 'sensitive files are found as in a pull request');
  assert.equal(reviewSubject(rv), 'branch feature/low-stock-count of app (local, compared with main)');
  // the head commit is in a detached worktree; the user's checkout is still on its branch, unchanged
  const wt = prWorktreeDir(id);
  assert.equal(git(wt, ['rev-parse', 'HEAD']).stdout.trim(), head);
  assert.equal(git(app, ['symbolic-ref', '--short', 'HEAD']).stdout.trim(), 'feature/low-stock-count');
  assert.equal(git(app, ['status', '--porcelain']).stdout.trim(), '');
  // what the agent is told
  assert.match(r.stdout, /Review i-[0-9a-f]{10}: branch feature\/low-stock-count of app \(local, compared with main\), head /);
  assert.match(r.stdout, /1\. This is a review of a local branch before it is put up: there is no pull request, so nothing is posted/);
  assert.ok(!/harness github review send/.test(r.stdout));
  const text = fs.readFileSync(pullRequestPath(id), 'utf8');
  assert.match(text, /Branch feature\/low-stock-count of app: a local branch, not a pull request\./);
  assert.match(text, /\| {3}[0-9a-f]{7,} Count the low stock items/);
  assert.match(text, /Changed files \(3\)/);
});

test('finish writes the review for the user and no draft; nothing can be sent, and the worktree is removed', async () => {
  const s = await capture(() => main(['start', '--branch', 'feature/low-stock-count', '--base', 'main']));
  assert.equal(s.code, 0, s.stderr);
  const id = idOf(s.stdout);
  assert.match(s.stdout, /This review was already started/);
  fs.writeFileSync(reportPath(id), reviewReport());
  const f = await capture(() => main(['finish', id]));
  assert.equal(f.code, 0, f.stdout + f.stderr);
  assert.match(f.stdout, /is finished: branch feature\/low-stock-count of app \(local, compared with main\)/);
  assert.match(f.stdout, /Nothing was posted and nothing can be: this was a review of a local branch\./);
  assert.match(f.stdout, /Fixing what it found is the user's call/);
  assert.ok(!/review send|Draft \(what would be posted\)/.test(f.stdout));
  assert.equal(fs.existsSync(reviewDraftPath(id)), false, 'no draft: nothing to send');
  const md = fs.readFileSync(reviewMdPath(id), 'utf8');
  assert.match(md, /^# Review of branch feature\/low-stock-count of app \(head [0-9a-f]{12}, compared with main\)\n\nA local branch, not a pull request/);
  assert.equal(fs.existsSync(prWorktreeDir(id)), false);
  assert.equal(loadInvestigation(id)!.review!.draftHash, undefined);
  const show = await capture(() => main(['show', id]));
  assert.match(show.stdout, /A local branch: nothing was posted\. The review: .*review\.md\. After new commits, review again: harness investigate start --branch feature\/low-stock-count --base main/);
  // a send has no draft to read
  const sent = await capture(() => github(['review', 'send', '--draft', reviewDraftPath(id), '--verdict', 'comment', '--dry-run']));
  assert.notEqual(sent.code, 0);
});

test('a new commit is a new review; uncommitted changes are said to be outside it', async () => {
  const first = idOf((await capture(() => main(['start', '--branch', '.']))).stdout);
  await capture(() => main(['close', first]));
  commit(app, { 'src/api/report.ts': 'export const title = "Low stock items";\n' }, 'Rename the report');
  write(app, { 'src/util.ts': 'export function log(m: string) {\n  console.info(m);\n}\n' });
  const r = await capture(() => main(['start', '--branch', '.']));
  assert.equal(r.code, 0, r.stderr);
  assert.notEqual(idOf(r.stdout), first);
  assert.match(r.stdout, /The checkout has 1 change that is not committed: a review reads commits, so it is NOT part of this review\./);
  assert.ok(!loadInvestigation(idOf(r.stdout))!.review!.files.some((f) => f.path === 'src/util.ts'));
  await capture(() => main(['close', idOf(r.stdout)]));
  git(app, ['checkout', '-q', '--', 'src/util.ts']);
});

test('refused with what to do: nothing committed on the branch, an unknown branch or base, a name that is not one, two sources', async () => {
  const none = await capture(() => main(['start', '--branch', 'main']));
  assert.equal(none.code, 2);
  assert.match(none.stderr, /main has no commit that main lacks: there is nothing to review\. Commit the work first/);
  assert.match((await capture(() => main(['start', '--branch', 'no-such-branch']))).stderr, /has no branch or commit named no-such-branch/);
  assert.match((await capture(() => main(['start', '--branch', '.', '--base', 'no-such-base']))).stderr, /no branch or commit named no-such-base to compare with/);
  assert.match((await capture(() => main(['start', '--branch', '--upload-pack=x']))).stderr, /--branch takes the name of a (local )?branch/);
  assert.match((await capture(() => main(['start', '--branch', 'a b']))).stderr, /--branch takes the name of a branch/);
  assert.match((await capture(() => main(['start', '--branch', '.', '--pr', 'https://github.example.test/acme/app/pull/7']))).stderr, /use one of/);
  assert.match((await capture(() => main(['start', '--question', 'why', '--base', 'main']))).stderr, /--base belongs to a review of a local branch/);
});

test('a commit expression is not a branch: the refusal says so and what to type; a name that starts with a dash is never handed to git', async () => {
  for (const expr of ['HEAD~1', '@{u}', 'main^', 'main..feature/discount']) {
    const r = await capture(() => main(['start', '--branch', expr]));
    assert.equal(r.code, 2, expr);
    assert.ok(r.stderr.includes(`${JSON.stringify(expr)} is a commit expression, not a branch`), r.stderr);
    assert.match(r.stderr, /--branch takes the name of a branch, or \. for the one checked out/);
    assert.match(r.stderr, /harness investigate start --branch \./);
    assert.match(r.stderr, /branch --list/);
  }
  const direct = readLocalBranch(app, 'HEAD~1');
  assert.ok(!direct.ok && /commit expression/.test(direct.message));
  // an option in the place of a name stays refused as a name, and is not called a commit expression
  for (const bad of ['-~1', '--output=x^', '-@{u}']) {
    const r = readLocalBranch(app, bad);
    assert.ok(!r.ok && /--branch takes the name of a branch \(letters, digits/.test(r.message) && !/commit expression/.test(r.message), bad);
  }
});

test('the base when none is given: where origin points, else the usual names; a branch cut from another is compared with what is named', () => {
  assert.equal(defaultBaseRef(app), 'main');
  const lone = gitRepo(path.join(h.workspace, 'lone'), { 'a.txt': 'a\n' });
  git(lone, ['branch', '-M', 'trunk']);
  assert.equal(defaultBaseRef(lone), null);
  git(lone, ['checkout', '-q', '-b', 'work']);
  commit(lone, { 'b.txt': 'b\n' }, 'Add b');
  const noBase = readLocalBranch(lone, '.');
  assert.ok(!noBase.ok && /Name it: --base <branch>/.test(noBase.message));
  const named = readLocalBranch(lone, 'work', 'trunk');
  assert.ok(named.ok && named.local.files.length === 1 && named.local.files[0].path === 'b.txt' && named.local.commits.length === 1);
});
