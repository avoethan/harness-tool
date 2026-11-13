/**
 * Review mode, the report: the grammar of a review report, what `harness investigate check` adds
 * for a record with `kind: 'review'` (class tags, one citation at the end resolved in the PR
 * worktree, changed lines or `[pre-existing]`, "Needs your eyes", the proposed verdict, a quick
 * review), the second reading, and `finish`: the review and the draft it writes, the worktree it
 * removes, and that it posts nothing.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../../../src/commands/investigate';
import { setHttpGet, setHttpPost, type HttpGet } from '../../../src/lib/http';
import { saveGithubCredentials } from '../../../src/github/token';
import { parseDraft } from '../../../src/github/review';
import { parseReport } from '../../../src/investigate/report';
import { noMentions } from '../../../src/investigate/reviewdraft';
import { loadInvestigation, prWorktreeDir, readerDraftPath, reportPath, reviewDraftPath, reviewId, reviewMdPath, saveInvestigation } from '../../../src/investigate/store';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { sha256 } from '../../../src/lib/hash';
import { capture } from '../commands/capture';
import { git, tempHome, type TempHome } from '../lifecycle/helpers';
import { GH_TOKEN, HOST, PR_URL, fakeGithub, prFixture, reviewReport, type PrFixture, type ReviewParts } from './review-helpers';

let h: TempHome;
let fx: PrFixture;
let id: string;
const ENV_NAMES = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
const savedEnv: Record<string, string | undefined> = {};
const cwd0 = process.cwd();
const posted: string[] = [];

setHttpGet(async () => {
  throw new Error('network disabled in tests');
});
setHttpPost(async (url) => {
  posted.push(url);
  throw new Error('nothing may be posted');
});

async function run(...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const restore = setHttpGet(fakeGithub(fx) as HttpGet);
  try {
    return await capture(() => main(argv));
  } finally {
    setHttpGet(restore);
  }
}

before(async () => {
  h = tempHome('harness-review-check-');
  for (const n of ENV_NAMES) {
    savedEnv[n] = process.env[n];
    delete process.env[n];
  }
  fx = prFixture(h);
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, github: { baseUrl: `https://${HOST}` } }));
  saveGithubCredentials({ host: HOST, token: GH_TOKEN });
  process.chdir(h.workspace);
  const r = await run('start', '--pr', PR_URL);
  assert.equal(r.code, 0, r.stderr);
  id = reviewId(HOST, 'acme', 'app', 7, fx.headSha).id;
});
after(() => {
  process.chdir(cwd0);
  for (const n of ENV_NAMES) {
    if (savedEnv[n] === undefined) delete process.env[n];
    else process.env[n] = savedEnv[n];
  }
  h.cleanup();
});

/** Write the report, run the check, return the problem codes. */
async function codes(parts: ReviewParts): Promise<{ codes: string[]; text: string; json: Record<string, any> }> {
  fs.writeFileSync(reportPath(id), reviewReport(parts));
  const j = await run('check', id, '--json');
  const t = await run('check', id);
  const o = JSON.parse(j.stdout);
  return { codes: (o.problems as Array<{ code: string }>).map((p) => p.code), text: t.stdout, json: o };
}

test('the grammar of a review report: sections, class tags, [pre-existing], the comment without its citation, the verdict, "None."', () => {
  const r = parseReport(reviewReport(), 'review');
  assert.deepEqual(r.sections.map((s) => [s.name, s.known]), [['Pull request', true], ['Proposed verdict', true], ['Summary', true], ['Findings', true], ['Needs your eyes', true], ['Checked', true], ['Not checked', true]]);
  assert.deepEqual(r.findings.map((f) => [f.level, f.review?.klass, f.review?.preExisting, f.review?.citationLast, f.review?.comment]), [
    [3, 'correctness', false, true, 'An empty list now throws instead of returning an empty array.'],
    [4, 'criteria', false, true, 'The threshold of the second criterion is still ignored (`$ npm test -- -t threshold`).'],
    [2, 'standards', true, true, 'The module logs with console.log; the team rule is the shared logger.'],
  ]);
  assert.deepEqual(r.evidenceCommands, ['npm test -- -t threshold'], 'the commands are shown under "## Checked"');
  assert.deepEqual([r.review?.verdict, r.review?.verdictWhy, r.review?.findingsNone], ['request changes', 'the empty list throws, and the threshold is still ignored.', false]);
  assert.equal(r.review?.eyes.length, 1);
  for (const [text, verdict] of [['**Approve**: it is sound.', 'approve'], ['comment. Two small things.', 'comment'], ['Request-changes - see the findings.', 'request changes'], ['LGTM', null], ['Approved by the bot', null], ['Looks fine, approve', null]] as const) {
    assert.equal(parseReport(reviewReport({ verdict: text }), 'review').review?.verdict, verdict, text);
  }
  const tags = parseReport(reviewReport({ findings: ['- [C2 read] [pre-existing] [standards] Either order is read (`src/util.ts:2`).', '- [C2 read] [style] A tag that is not a class (`src/util.ts:1`).', '- [C2 read] No tag at all (`src/util.ts:3`), and text after the citation.'] }), 'review');
  assert.deepEqual(tags.findings.map((f) => [f.review?.klass, f.review?.badTag, f.review?.preExisting, f.review?.citationLast]), [['standards', undefined, true, true], [null, '[style]', false, true], [null, undefined, false, false]]);
  assert.equal(parseReport(reviewReport({ findings: 'None.' }), 'review').review?.findingsNone, true);
  // the same text read as an investigation knows none of these sections: the review rules are behind the kind
  const plain = parseReport(reviewReport());
  assert.equal(plain.review, undefined);
  assert.equal(plain.findings[0].review, undefined);
  assert.deepEqual(plain.sections.filter((s) => s.known).map((s) => s.name), ['Findings', 'Not checked']);
});

test('a good review report passes: citations resolve in the PR worktree, commands are shown under "## Checked", and the counts say what would be posted', async () => {
  const ok = await codes({});
  assert.deepEqual(ok.codes, []);
  assert.equal(ok.json.ok, true);
  assert.deepEqual(ok.json.review, { proposedVerdict: 'request changes', commentsOnChangedLines: 2, preExisting: 1, byClass: { correctness: 1, criteria: 1, standards: 1 }, quick: false });
  assert.match(ok.text, new RegExp(`^Review ${id}: report check PASSED\\n  3 findings \\(C2: 1, C3: 1, C4: 1\\), 3 citations, 1 command\\.\\n  Proposed verdict: request changes \\(the user decides\\)\\. 2 comments on changed lines, 1 pre-existing \\(they go into the review body\\)\\.\\n  No file changed in app since the start\\.`));
  assert.match(ok.text, new RegExp(`Next: harness investigate verify ${id} .*then: harness investigate finish ${id}\\n$`));
  // a file that exists only in the pull request's head is cited from the worktree, with or without the repository's name
  const added = await codes({ findings: ['- [C2 read] [standards] The title is not translated (`src/api/report.ts:1`).', '- [C2 read] [correctness] The lifetime is an hour now (`app/src/auth/session.ts:1`).'] });
  assert.deepEqual(added.codes, []);
  assert.equal(fs.existsSync(path.join(fx.app, 'src/api/report.ts')), false, 'the file is not in the user\'s checkout');
});

test('"no findings" is a legal result: the single line "None." passes, with any verdict', async () => {
  const none = await codes({ findings: 'None.', verdict: 'Approve: the change does what the ticket asks and the tests pass.', checked: 'Read every changed file. No commands were run.' });
  assert.deepEqual(none.codes, []);
  assert.match(none.text, /No findings \(a legal result\)\. 0 findings, 0 citations, 0 commands\./);
  assert.match(none.text, new RegExp(`Next: harness investigate finish ${id}\\n$`), 'nothing to read a second time');
  const prose = await codes({ findings: 'Nothing stood out.' });
  assert.deepEqual(prose.codes, ['findings-none']);
  const both = await codes({ findings: ['None.', '- [C2 read] [correctness] The lifetime is an hour now (`src/auth/session.ts:1`).'] });
  assert.deepEqual(both.codes, ['findings-none']);
});

test('the review rules, each with its fix: class tag, one citation at the end, a changed line or [pre-existing], Needs your eyes, the verdict', async () => {
  const noClass = await codes({ findings: ['- [C2 read] The lifetime is an hour now (`src/auth/session.ts:1`).', '- [C2 read] [style] Odd spacing (`src/api/stock.ts:2`).'] });
  assert.deepEqual(noClass.codes, ['class', 'class']);
  assert.match(noClass.text, /Finding 1 \(line \d+\) has no class tag\.\n {3}Fix: Right after the certainty label write one of \[correctness\], \[criteria\], \[standards\]/);
  assert.match(noClass.text, /Finding 2 \(line \d+\) has the tag \[style\], which is not one of the three classes\./);

  const noLabel = await codes({ findings: ['- [correctness] The lifetime is an hour now (`src/auth/session.ts:1`).'] });
  assert.ok(noLabel.codes.includes('label'), 'the certainty label is required as in an investigation');

  // a line the pull request did not change needs [pre-existing]
  const untouched = await codes({ findings: ['- [C2 read] [standards] The module logs with console.log (`src/util.ts:2`).'] });
  assert.deepEqual(untouched.codes, ['not-changed']);
  assert.match(untouched.text, /cites `src\/util\.ts:2`, and src\/util\.ts is not a file this pull request changes\.\n {3}Fix: GitHub only takes a comment on a line the pull request changes\. Cite the changed line you mean, or tag the finding \[pre-existing\] right after its class tag/);
  const context = await codes({ findings: ['- [C2 read] [correctness] The filter still compares with 10 (`src/api/stock.ts:3`).'] });
  assert.deepEqual(context.codes, ['not-changed']);
  assert.match(context.text, /this pull request does not change line 3 of src\/api\/stock\.ts \(it changes: 2, 5-8\)/);
  const partly = await codes({ findings: ['- [C2 read] [correctness] The guard and the filter (`src/api/stock.ts:2-3`).'] });
  assert.deepEqual(partly.codes, ['not-changed']);
  assert.match(partly.text, /does not change every line of 2-3 of src\/api\/stock\.ts/);
  const tagged = await codes({ findings: ['- [C2 read] [correctness] [pre-existing] The filter still compares with 10 (`src/api/stock.ts:3`).'] });
  assert.deepEqual(tagged.codes, []);
  assert.deepEqual([tagged.json.review.commentsOnChangedLines, tagged.json.review.preExisting], [0, 1]);

  // exactly one citation, and it closes the finding
  const none = await codes({ findings: ['- [C4 ran] [criteria] The threshold is ignored (`$ npm test -- -t threshold`).'] });
  assert.deepEqual(none.codes, ['review-citation']);
  assert.match(none.text, /Finding 1 \(line \d+\) carries no citation\./);
  const two = await codes({ findings: ['- [C2 read] [correctness] Both places (`src/api/stock.ts:2`, `src/api/stock.ts:6`).'] });
  assert.deepEqual(two.codes, ['review-citation']);
  assert.match(two.text, /carries 2 citations; a review finding is a comment on one place\./);
  const middle = await codes({ findings: ['- [C2 read] [correctness] At `src/api/stock.ts:2` an empty list throws.'] });
  assert.deepEqual(middle.codes, ['citation-last']);
  assert.match(middle.text, /Fix: Move `src\/api\/stock\.ts:2` to the end of the finding/);
  // a citation that names no file or no line of the head commit, as in an investigation
  const missing = await codes({ findings: ['- [C2 read] [correctness] Gone (`src/api/nowhere.ts:2`).', '- [C2 read] [correctness] Too far (`src/api/stock.ts:99`).'] });
  assert.deepEqual(missing.codes, ['citation-file', 'citation-line']);
  assert.match(missing.text, /Check the path: it is relative to the root of the PR worktree/);
  // C4 needs its command, shown under "## Checked"
  const ran = await codes({ findings: ['- [C4 ran] [correctness] An empty list throws (`src/api/stock.ts:2`).'] });
  assert.deepEqual(ran.codes, ['command']);
  assert.match(ran.text, /show what it printed under "## Checked"/);
  const notShown = await codes({ checked: 'Read every changed file.' });
  assert.deepEqual(notShown.codes, ['command-evidence']);
  assert.match(notShown.text, /but "## Checked" does not show it/);

  // every sensitive file is named under "Needs your eyes"
  const noEyes = await codes({ eyes: null });
  assert.deepEqual(noEyes.codes, ['section-missing']);
  assert.match(noEyes.text, /The section "## Needs your eyes" is missing\./);
  const otherFile = await codes({ eyes: '- `src/api/stock.ts`: the guard.' });
  assert.deepEqual(otherFile.codes, ['eyes-missing']);
  assert.match(otherFile.text, /"## Needs your eyes" does not name this sensitive file: src\/auth\/session\.ts \(authentication\)\./);

  // the proposed verdict is one of the three words, with a reason
  const lgtm = await codes({ verdict: 'LGTM, ship it.' });
  assert.deepEqual(lgtm.codes, ['verdict']);
  assert.match(lgtm.text, /Start "## Proposed verdict" with one of: approve, request changes, comment\. Then one line why\. The user decides; you only propose\./);
  const bare = await codes({ verdict: 'Comment' });
  assert.deepEqual(bare.codes, ['verdict-why']);

  // an investigation's sections are not a review's
  const wrong = await codes({ extra: '## Open questions\n- Should it be configurable? Default: no.' });
  assert.deepEqual(wrong.codes, ['section-unknown']);
  assert.match(wrong.text, /is not a section of a review report/);
  // nothing secret-shaped, as in an investigation
  const secret = await codes({ summary: `The token is ghp_${'A1b2'.repeat(9)} in the test.` });
  assert.ok(secret.codes.includes('secret'));
});

test('the PR worktree is for reading and running tests: an edited tracked file fails the check, an untracked file from a test run does not', async () => {
  const wt = prWorktreeDir(id);
  fs.mkdirSync(path.join(wt, 'coverage'));
  fs.writeFileSync(path.join(wt, 'coverage', 'out.txt'), 'x\n');
  assert.deepEqual((await codes({})).codes, [], 'what a test run leaves behind is not an edit');
  fs.writeFileSync(path.join(wt, 'src/api/stock.ts'), 'edited\n');
  try {
    const r = await codes({ findings: 'None.', checked: 'Read it. No commands were run.' });
    assert.deepEqual(r.codes, ['review-worktree-changed']);
    assert.match(r.text, /The PR worktree no longer holds the pull request's head commit as it was fetched: 1 tracked file changed \(src\/api\/stock\.ts\)\.\n {3}Fix: The PR worktree is for reading and running tests only: a review never edits the code it reviews\./);
  } finally {
    git(wt, ['checkout', '--', 'src/api/stock.ts']);
  }
  // an edit of the user's own checkout fails as in an investigation
  fs.writeFileSync(path.join(fx.app, 'src/util.ts'), 'edited\n');
  try {
    const r = await codes({});
    assert.deepEqual(r.codes, ['repo-changed']);
  } finally {
    git(fx.app, ['checkout', '--', 'src/util.ts']);
  }
});

test('a quick review says so and cannot propose approve; nothing asks for a second reading', async () => {
  const inv = loadInvestigation(id)!;
  saveInvestigation({ ...inv, review: { ...inv.review!, quick: true } });
  try {
    const approve = await codes({ findings: 'None.', verdict: 'Approve: looks right.', checked: 'Read the diff. No commands were run.', notChecked: 'Quick review: the tests were not run and the findings were not read a second time.' });
    assert.deepEqual(approve.codes, ['quick-approve']);
    assert.match(approve.text, /A quick review cannot propose "approve": the tests were not run and nothing was read a second time\./);
    const silent = await codes({ verdict: 'Comment: two things to look at.' });
    assert.deepEqual(silent.codes, ['quick-said']);
    const ok = await codes({ verdict: 'Comment: two things to look at.', notChecked: '- Quick review: the tests were not run and the findings were not read a second time.' });
    assert.deepEqual(ok.codes, []);
    assert.match(ok.text, /Quick review\.\n/);
    assert.match(ok.text, /Second reading: none \(a quick review has none\)\./);
    assert.match(ok.text, new RegExp(`Next: harness investigate finish ${id}\\n$`));
  } finally {
    saveInvestigation(inv);
  }
});

test('the second reading works as for an investigation: the prompt points at the PR worktree, and a verdict that does not hold blocks until the finding is dealt with', async () => {
  fs.writeFileSync(reportPath(id), reviewReport());
  const p = await run('verify', id);
  assert.equal(p.code, 0, p.stderr);
  assert.match(p.stdout, new RegExp(`^Second reading of review ${id}: Review of acme/app#7\\n`));
  assert.ok(p.stdout.includes(`The code the findings cite (the pull request's head commit; read only, never edit it): ${prWorktreeDir(id)}`));
  assert.match(p.stdout, /read what the report's "## Checked" shows for it/);
  assert.match(p.stdout, /"holds" for every finding is a fine result when it is true\. Do not look for something to fault\./);
  const ids = parseReport(reviewReport(), 'review').findings.map((f) => f.id);
  fs.writeFileSync(readerDraftPath(id), JSON.stringify({ version: 1, investigation: id, verdicts: [{ id: ids[0], verdict: 'holds', why: 'line 2 throws on an empty list' }, { id: ids[1], verdict: 'does not hold', why: 'the test output shows no threshold case' }, { id: ids[2], verdict: 'holds', why: 'console.log on line 2' }] }));
  const acc = await run('verify', id, '--from', readerDraftPath(id));
  assert.equal(acc.code, 0, acc.stderr + acc.stdout);
  const blocked = await run('check', id);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /Finding 2 \(line \d+\): the second reader says it does not hold/);
  assert.match(blocked.stdout, /or move it to "## Not checked"\. If you fix the evidence instead/);
  // the finding leaves the report: the check passes, and the reading is counted
  const kept = reviewReport().split('\n').filter((l) => !l.includes('threshold of the second criterion')).join('\n').replace('```\n$ npm test -- -t threshold\n1 failing\n```', 'No commands were run.');
  fs.writeFileSync(reportPath(id), kept);
  const pass = await run('check', id);
  assert.equal(pass.code, 0, pass.stdout);
  assert.match(pass.stdout, /Second reading: a second reader \(the harness has no record of which session\); 2 findings hold, 1 removed after the reading\./);
});

test('finish writes the review and the draft from the checked report, removes the worktree and posts nothing', async () => {
  // a failing report writes nothing
  fs.writeFileSync(reportPath(id), reviewReport({ verdict: 'LGTM' }));
  const bad = await run('finish', id);
  assert.equal(bad.code, 1);
  assert.equal(fs.existsSync(reviewDraftPath(id)), false);
  assert.equal(fs.existsSync(reviewMdPath(id)), false);
  assert.ok(fs.existsSync(prWorktreeDir(id)), 'the worktree stays while the review is open');

  fs.rmSync(path.join(h.harnessHome, 'investigations', id, 'verdicts.json'), { force: true });
  fs.writeFileSync(reportPath(id), reviewReport({ summary: 'The count works; thanks @alice and @acme/backend. Two things need a change: the empty list, and the threshold.' }));
  const before = { head: git(fx.app, ['rev-parse', 'HEAD']).stdout, status: git(fx.app, ['status', '--porcelain']).stdout };
  const r = await run('finish', id);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const draftFile = reviewDraftPath(id);
  const text = fs.readFileSync(draftFile, 'utf8');
  const d = JSON.parse(text);
  assert.deepEqual(Object.keys(d), ['host', 'owner', 'repo', 'number', 'headSha', 'proposedVerdict', 'body', 'comments', 'checkedBy', 'quick']);
  assert.deepEqual([d.host, d.owner, d.repo, d.number, d.headSha, d.proposedVerdict, d.checkedBy, d.quick], [HOST, 'acme', 'app', 7, fx.headSha, 'request-changes', 'not checked a second time', false]);
  // the body: the summary, then the pre-existing finding under its own heading; a mention notifies nobody
  assert.equal(
    d.body,
    'The count works; thanks `@alice` and `@acme/backend`. Two things need a change: the empty list, and the threshold.\n\n**Pre-existing (on lines this pull request does not change)**\n- `src/util.ts:2` **Team standards** (read in the code): The module logs with console.log; the team rule is the shared logger.',
  );
  assert.deepEqual(d.comments, [
    { path: 'src/api/stock.ts', line: 2, body: '**Correctness** (traced through the code): An empty list now throws instead of returning an empty array.', klass: 'correctness', preExisting: false },
    { path: 'src/api/stock.ts', line: 7, body: '**Acceptance criteria** (ran it): The threshold of the second criterion is still ignored (`$ npm test -- -t threshold`). Lines 6 to 7.', klass: 'criteria', preExisting: false },
    { path: 'src/util.ts', line: 2, body: '**Team standards** (read in the code): The module logs with console.log; the team rule is the shared logger.', klass: 'standards', preExisting: true },
  ]);
  assert.ok(parseDraft(text).ok, 'the draft has exactly the shape the send takes');
  const md = fs.readFileSync(reviewMdPath(id), 'utf8');
  assert.ok(md.startsWith(`# Review of acme/app#7 (head ${fx.headSha.slice(0, 12)})\n\n${PR_URL}\n\n## Pull request\n`));
  assert.match(md, /## Needs your eyes\n- `src\/auth\/session\.ts`: the session lifetime goes from one minute to one hour\./);
  assert.match(md, /\n---\nChecked by the harness: sections, certainty labels and class tags, 3 citations/);
  assert.match(md, /If sent: 2 comments on changed lines, 1 pre-existing finding in the review body\. The verdict is yours; the report proposes "request changes"\. A review never authorizes merging\./);

  // the record: done, the worktree gone, and the draft's hash kept where an agent cannot write
  const inv = loadInvestigation(id)!;
  assert.deepEqual([inv.status, inv.review!.worktree, inv.review!.draftHash, inv.review!.sent], ['done', null, sha256(text), undefined]);
  assert.equal(fs.existsSync(prWorktreeDir(id)), false);
  assert.equal(git(fx.app, ['worktree', 'list']).stdout.trim().split('\n').length, 1);
  assert.deepEqual({ head: git(fx.app, ['rev-parse', 'HEAD']).stdout, status: git(fx.app, ['status', '--porcelain']).stdout }, before, 'the checkout is as it was');
  assert.deepEqual(posted, [], 'finish posts nothing');

  // the two ways to post it
  const out = r.stdout;
  assert.ok(out.startsWith(`Review ${id} is finished: pull request acme/app#7, head ${fx.headSha.slice(0, 12)}\n  3 findings: 2 comments on changed lines, 1 pre-existing (in the review body).\n  Proposed verdict: request changes. The user decides.\n`));
  assert.ok(out.includes(`To post it as comments only, without a verdict (you may run it; the user approves the prompt):\n  harness github review send --draft "${draftFile}" --verdict comment\n`));
  assert.ok(out.includes(`To post it with a verdict (the user runs one of these in a terminal; an agent cannot):\n  harness github review send --draft "${draftFile}" --verdict approve\n  harness github review send --draft "${draftFile}" --verdict request-changes\n`));
  assert.match(out, /Nothing was posted\. Show the user the proposed verdict, the findings and the files that need their eyes\./);
  assert.match(out, /A review never authorizes merging; merging stays with the user\.\n$/);
  assert.ok(!out.includes(GH_TOKEN) && !text.includes(GH_TOKEN) && !md.includes(GH_TOKEN));

  // afterwards: the check says the worktree is gone and how to start again; show says what is next
  const again = await run('check', id);
  assert.equal(again.code, 1);
  assert.match(again.stdout, new RegExp(`This review is finished and its worktree was removed\\. To check it again, start it again: harness investigate start --pr ${PR_URL.replace(/[.]/g, '\\.')}`));
  const show = await run('show', id);
  assert.match(show.stdout, /Finished .* UTC; not sent\. To see what would be posted: harness github review send --draft ".*review\.draft\.json" --verdict comment --dry-run/);
  const list = await run('list');
  assert.match(list.stdout, new RegExp(`\\* ${id}  \\S+  done  Review of acme/app#7`));
});

test('a finished review started again begins afresh; a quick review with no findings finishes with an empty comment list and says it is quick', async () => {
  const again = await run('start', '--pr', PR_URL, '--quick');
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /This review was finished before; it starts afresh\. The report in its folder is the one you wrote then\./);
  const inv = loadInvestigation(id)!;
  assert.deepEqual([inv.status, inv.review!.quick, inv.review!.draftHash, inv.review!.worktree?.head], ['open', true, undefined, fx.headSha]);
  assert.ok(fs.existsSync(reportPath(id)), 'the report written before is still there');
  fs.writeFileSync(reportPath(id), reviewReport({ findings: 'None.', verdict: 'Comment: nothing stood out in the diff.', summary: 'I read the diff against the ticket and found nothing to change.', checked: 'Read the three changed files. No commands were run.', notChecked: 'Quick review: the tests were not run and the findings were not read a second time.' }));
  const r = await run('finish', id);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /is finished: pull request acme\/app#7, head [0-9a-f]{12} \(quick review\)\n {2}No findings \(a legal result\): 0 comments on changed lines, 0 pre-existing \(in the review body\)\.\n {2}Proposed verdict: comment\. The user decides\.\n {2}Second reading: none \(a quick review has none\)\./);
  const d = JSON.parse(fs.readFileSync(reviewDraftPath(id), 'utf8'));
  assert.deepEqual([d.proposedVerdict, d.quick, d.comments, d.body], ['comment', true, [], 'I read the diff against the ticket and found nothing to change.']);
  assert.match(fs.readFileSync(reviewMdPath(id), 'utf8'), /\(quick review: the diff and the acceptance criteria only; no test run, no second reading\)/);
  assert.equal(fs.existsSync(prWorktreeDir(id)), false);
  assert.deepEqual(posted, []);
});

test('a mention outside code is put in backticks; code, addresses and file paths are left alone', () => {
  assert.equal(noMentions('ping @alice and @acme/team-a.'), 'ping `@alice` and `@acme/team-a`.');
  assert.equal(noMentions('`@Injectable()` stays, mail a@example.test stays, see src/@types/x.d.ts'), '`@Injectable()` stays, mail a@example.test stays, see src/@types/x.d.ts');
  assert.equal(noMentions('```\n@alice\n```\n@bob'), '```\n@alice\n```\n`@bob`');
});
