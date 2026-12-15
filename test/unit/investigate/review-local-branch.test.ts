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
import { branchKeyOf, defaultBaseRef, readLocalBranch } from '../../../src/investigate/review';
import { capture } from '../commands/capture';
import { git, gitRepo, tempHome, type TempHome } from '../lifecycle/helpers';
import { BASE_FILES, HEAD_FILES, reviewReport } from './review-helpers';
import { secondReading } from './helpers';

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
  // a local branch is read a second time like a pull request: the review is handed to the user as checked
  const unread = await capture(() => main(['finish', id]));
  assert.equal(unread.code, 1);
  assert.match(unread.stdout, new RegExp(`^Review ${id}: not finished\\n1\\. The findings were not read a second time\\.`));
  assert.equal((await secondReading(id, 'review')).code, 0);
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
  // checked again after the finish: the way back names the branch, as there is no pull request to name
  const again = await capture(() => main(['check', id]));
  assert.equal(again.code, 1);
  assert.match(again.stdout, /This review is finished and its worktree was removed\. To check it again, start it again: harness investigate start --branch feature\/low-stock-count --base main --repo "/);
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

test('the ticket of a branch: a key in a commit message, one the branch name spells small (a guess), or the one named with --jira', async () => {
  for (const [branch, key] of [['feature/shop-103-order-csv', 'SHOP-103'], ['feature/shop-107-109-112-notes', 'SHOP-107'], ['users/jane/abc-12_fix', 'ABC-12']] as const) assert.equal(branchKeyOf(branch), key);
  for (const b of ['fix/node-18-upgrade', 'dependabot/npm_and_yarn/lodash-4.17.21', 'fix/utf-8', 'release/v2-1', 'issue-12', 'feature/low-stock-count', 'bugfix/retry-3times', 'fix/error-404-page', 'chore/drop-node-16']) assert.equal(branchKeyOf(b), undefined, b);

  const shop = gitRepo(path.join(h.workspace, 'shop'), { 'a.txt': 'a\n' });
  git(shop, ['branch', '-M', 'main']);
  git(shop, ['checkout', '-q', '-b', 'feature/order-csv']);
  write(shop, { 'b.txt': 'b\n' });
  git(shop, ['add', '-A']);
  assert.equal(git(shop, ['commit', '-q', '-m', 'Add the export', '-m', 'Refs: SHOP-103']).code, 0);
  process.chdir(shop);
  try {
    // named in the body of a commit, as a trailer
    const trailer = await capture(() => main(['start', '--branch', '.']));
    assert.equal(trailer.code, 0, trailer.stderr);
    assert.ok(trailer.stdout.includes('Ticket:                 SHOP-103 (named by the branch; not read from Jira)'), trailer.stdout);
    assert.ok(trailer.stdout.includes('The branch names SHOP-103, and Jira is not set up on this machine: the acceptance criteria were not read.'));
    assert.equal(loadInvestigation(idOf(trailer.stdout))!.review!.ticketHow, undefined);
    assert.ok(trailer.stdout.includes('When the user gives you the ticket or its criteria in their own words, review against those, and say under "## Not checked" that they came from the user.'));
    // spelled small in the branch name: a guess, and said to be one
    git(shop, ['checkout', '-q', 'main']);
    git(shop, ['checkout', '-q', '-b', 'feature/shop-104-low-stock']);
    commit(shop, { 'c.txt': 'c\n' }, 'Add c');
    const guessed = await capture(() => main(['start', '--branch', '.']));
    assert.equal(guessed.code, 0, guessed.stderr);
    assert.ok(guessed.stdout.includes('Ticket:                 SHOP-104 (a guess from the branch name; not read from Jira)'), guessed.stdout);
    assert.ok(guessed.stdout.includes('The branch name reads like the ticket SHOP-104 (a guess from its first word and number), and Jira is not set up on this machine'));
    assert.equal(loadInvestigation(idOf(guessed.stdout))!.review!.ticketHow, 'guessed');
    // the user names it: that wins over what the branch says
    const given = await capture(() => main(['start', '--branch', '.', '--jira', 'shop-200']));
    assert.equal(given.code, 0, given.stderr);
    assert.ok(given.stdout.includes('Ticket:                 SHOP-200 (named with --jira; not read from Jira)'), given.stdout);
    assert.ok(given.stdout.includes('The ticket SHOP-200 was named with --jira, and Jira is not set up on this machine'));
    assert.deepEqual([loadInvestigation(idOf(given.stdout))!.review!.ticketKey, loadInvestigation(idOf(given.stdout))!.review!.ticketHow], ['SHOP-200', 'given']);
    const bad = await capture(() => main(['start', '--branch', '.', '--jira', 'not a key']));
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /--jira names the ticket this change is for, as an issue key, for example: --jira SHOP-140/);
    assert.match((await capture(() => main(['start', '--branch', '.', '--jira', 'SHOP-1', '--question', 'why']))).stderr, /use one of/);
    // no key anywhere: the steps say how to name one
    git(shop, ['checkout', '-q', 'main']);
    git(shop, ['checkout', '-q', '-b', 'feature/plain']);
    commit(shop, { 'd.txt': 'd\n' }, 'Add d');
    const none = await capture(() => main(['start', '--branch', '.']));
    assert.ok(none.stdout.includes('Ticket:                 none named in the branch or its commits'), none.stdout);
    assert.ok(none.stdout.includes('- no ticket is named. Ask the user which ticket this is for (the same start command with --jira <KEY> reads it)'));
  } finally {
    process.chdir(app);
  }
});
