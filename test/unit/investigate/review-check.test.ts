/**
 * Review mode, the report: the grammar of a review report, what `harness investigate check` adds
 * for a record with `kind: 'review'` (class tags, the citation at the end resolved in the PR
 * worktree, changed lines or `[pre-existing]`, how a comment is worded, "Needs your eyes", the
 * proposed verdict, a quick review), the second reading, and `finish`: the review and the draft
 * it writes (each comment in the reviewer's own words and paragraphs), the worktree it removes,
 * and that it posts nothing.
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
import { noMentions, withoutMarkers } from '../../../src/investigate/reviewdraft';
import { loadInvestigation, prWorktreeDir, readerDraftPath, reportPath, reviewDraftPath, reviewId, reviewMdPath, saveInvestigation } from '../../../src/investigate/store';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { sha256 } from '../../../src/lib/hash';
import { capture } from '../commands/capture';
import { git, tempHome, type TempHome } from '../lifecycle/helpers';
import { secondReading } from './helpers';
import { COMMENT_EMPTY, COMMENT_LOGGER, COMMENT_THRESHOLD, DEFAULT_FINDINGS, GH_TOKEN, HOST, PR_URL, fakeGithub, finding, prFixture, reviewReport, type PrFixture, type ReviewParts } from './review-helpers';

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
  // the comment keeps its paragraphs; the label, the tags and the closing citation are not part of it
  assert.deepEqual(r.findings.map((f) => [f.level, f.review?.klass, f.review?.preExisting, f.review?.small, f.review?.citationLast, f.review?.comment]), [
    [3, 'correctness', false, false, true, COMMENT_EMPTY],
    [4, 'criteria', false, false, true, COMMENT_THRESHOLD.replace('`npm test', '`$ npm test')],
    [2, 'standards', true, true, true, COMMENT_LOGGER],
  ]);
  assert.deepEqual(r.findings.map((f) => f.citations.map((c) => c.raw)), [['src/api/stock.ts:2'], ['src/api/stock.ts:6-7'], ['src/util.ts:2']]);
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

test('a finding is a comment of several paragraphs: they are kept, a fenced block is code as written, and [small] marks a point that can be left', () => {
  const findings = [
    // a fenced block: its backticks are not code spans, its indentation past the fence is kept, and the place comes after it
    ['- [C2 read] [correctness] The lifetime is `3600` now.', '', '    ```suggestion', '    export const TTL = 600;', '      // see `src/other.ts:9`', '    ```', '', '  (`src/auth/session.ts:1`)'].join('\n'),
    // the closing mark of the last sentence may stand after the place
    '- [C2 read] [nit] [standards] Is `items` ever empty here (`src/api/stock.ts:2`)?',
    '- [C1 stated] [criteria] [optional] [pre-existing] A lazy line\nthat goes on,\n  - with a list line\n\n  and a second paragraph (`src/util.ts:2`).',
  ];
  const r = parseReport(reviewReport({ findings }), 'review');
  assert.deepEqual(r.findings.map((f) => [f.review?.klass, f.review?.small, f.review?.preExisting, f.review?.citationLast, f.review?.comment]), [
    ['correctness', false, false, true, 'The lifetime is `3600` now.\n\n```suggestion\nexport const TTL = 600;\n  // see `src/other.ts:9`\n```'],
    ['standards', true, false, true, 'Is `items` ever empty here?'],
    ['criteria', true, true, true, 'A lazy line that goes on,\n- with a list line\n\nand a second paragraph.'],
  ]);
  assert.deepEqual(r.findings.map((f) => f.citations.map((c) => c.raw)), [['src/auth/session.ts:1'], ['src/api/stock.ts:2'], ['src/util.ts:2']], 'nothing inside a fenced block is a citation');
  // what a second reader's verdict is bound to covers the fenced block too
  const other = parseReport(reviewReport({ findings: [findings[0].replace('TTL = 600', 'TTL = 900')] }), 'review');
  assert.notEqual(other.findings[0].id, r.findings[0].id);
  assert.equal(parseReport(reviewReport({ findings: [findings[0]] }), 'review').findings[0].id, r.findings[0].id);
});

test('how a comment is worded is checked: about the code, an idea and not an order, one case, room for the author; the summary says once what holds for all', async () => {
  const bossy = await codes({ findings: ['- [C2 read] [correctness] You forgot the empty list. Fix it (`src/api/stock.ts:2`).'], summary: 'The count works. One thing needs a change before this merges. All of this is from reading the code.' });
  assert.deepEqual(bossy.codes, ['wording-author', 'wording-order', 'wording-example', 'wording-opening']);
  assert.match(bossy.text, /Finding 1 \(line \d+\): "You forgot the empty list\." is about the author, not about the code\.\n {3}Fix: Say what the code does: "This returns \.\.\."/);
  assert.match(bossy.text, /Finding 1 \(line \d+\): "Fix it\." reads as an order\.\n {3}Fix: Offer it as an idea, with its reason/);
  assert.match(bossy.text, /Finding 1 \(line \d+\) is from reading the code and states it as settled: it asks nothing, and does not say what was not run or not checked\.\n {3}Fix: Leave the author room, in your own words and about this finding/);
  // a line that breaks a rule of the team is what it is: no room has to be left
  assert.deepEqual((await codes({ findings: ['- [C2 read] [standards] This module logs with `console.log`, and the rule of the team is the shared logger (`src/api/stock.ts:2`).'], summary: 'The count works. One thing needs a change before this merges. All of this is from reading the code.' })).codes, []);
  // what holds for the whole review is said once, in the summary: how much the findings matter, and that nothing was run
  const bare = await codes({ summary: 'The count works.' });
  assert.deepEqual(bare.codes, ['wording-summary-matters']);
  assert.match(bare.text, /"## Summary" does not say how much the findings matter\.\n {3}Fix: Say it once here, so that no comment has to/);
  const readOnly = await codes({ findings: [DEFAULT_FINDINGS[0]], summary: 'The count works. One thing needs a change before this merges.' });
  assert.deepEqual(readOnly.codes, ['wording-summary-not-run']);
  assert.match(readOnly.text, /"## Summary" does not say that the findings come from reading the code \(no finding names a command that was run\)\./);
  // the same sentence on three comments is a form
  const form = await codes({
    findings: [2, 6, 7].map((line, i) => finding('[C2 read] [correctness]', `Case ${i + 1} gives \`${i}\`. I think this needs fixing before it merges`, `src/api/stock.ts:${line}`)),
    summary: 'The count works. Three things need a change before this merges. All of this is from reading the code.',
  });
  assert.deepEqual(form.codes, ['wording-same-opening']);
  assert.match(form.text, /Findings 1, 2 and 3 each have a sentence that starts "I think this needs fixing before \.\.\."\.\n {3}Fix: Said once it is your judgement; said on every comment it reads as a form\./);
  // it says it was run, and no command stands behind that
  const claims = await codes({ findings: [finding('[C3 traced] [correctness]', 'With `[]` this throws; I ran the tests and one failed', 'src/api/stock.ts:2')] });
  assert.deepEqual(claims.codes, ['wording-claims-run']);
  // a [small] point is short and says it can be left
  const small = await codes({ findings: ['- [C2 read] [standards] [small] The guard has no message for the user (`src/api/stock.ts:2`).'] });
  assert.deepEqual(small.codes, ['wording-small-leave']);
  assert.deepEqual((await codes({ findings: ['- [C2 read] [standards] [small] The guard has no message for the user. Up to you (`src/api/stock.ts:2`).'] })).codes, []);
  // two findings that close with the same question
  const twice = await codes({ findings: [DEFAULT_FINDINGS[0], DEFAULT_FINDINGS[0].replace('With an empty list', 'With a list of none').replace('src/api/stock.ts:2', 'src/api/stock.ts:6')] });
  assert.deepEqual(twice.codes, ['wording-same-question']);
  assert.match(twice.text, /Findings 1 and 2 ask the same question \("is there a caller that relies on the error\?"\)\./);
  // the summary is the review body: the same tone
  const summary = await codes({ summary: 'You should fix the empty list before this merges. LGTM otherwise.' });
  assert.deepEqual(summary.codes, ['wording-author', 'wording-shorthand']);
  assert.match(summary.text, /"## Summary": "You should fix the empty list before this merges\." is about the author, not about the code\./);
  // a suggested change replaces one changed line: not a range, not code the pull request leaves alone
  const block = '\n\n  ```suggestion\n    x\n  ```\n\n  ';
  const onRange = await codes({ findings: [finding('[C2 read] [correctness]', 'The count is of all items', 'src/api/stock.ts:6-7').replace(' (`', `${block}(\``)] });
  assert.deepEqual(onRange.codes, ['suggestion-place']);
  assert.match(onRange.text, /holds a suggested change, and it is not a comment on one changed line \(it cites lines 6-7\)\.\n {3}Fix: GitHub replaces the one line the comment sits on/);
  const onOld = await codes({ findings: [finding('[C2 read] [correctness] [pre-existing]', 'The filter still compares with 10', 'src/api/stock.ts:3').replace(' (`', `${block}(\``)] });
  assert.deepEqual(onOld.codes, ['suggestion-place']);
  const guard = finding('[C2 read] [correctness]', 'The guard throws for `[]`', 'src/api/stock.ts:2');
  assert.deepEqual((await codes({ findings: [guard.replace(' (`', `${block}(\``)] })).codes, []);
  // GitHub puts the block in place of the line as written: it starts as the line does, and it changes something
  const flush = await codes({ findings: [guard.replace(' (`', `${block.replace('    x', '  x')}(\``)] });
  assert.deepEqual(flush.codes, ['suggestion-indent']);
  assert.match(flush.text, /the suggested line starts with no indentation, and the line it replaces \(src\/api\/stock\.ts:2\) starts with 2 spaces\.\n {3}Fix: GitHub puts the block in place of the line exactly as written, so one click would commit the wrong indentation\./);
  const same = await codes({ findings: [guard.replace(' (`', `${block.replace('    x', "    if (!items.length) throw new Error('empty');")}(\``)] });
  assert.deepEqual(same.codes, ['suggestion-same']);
  assert.match(same.text, /the suggested change is the line as it stands \(src\/api\/stock\.ts:2\)\./);
});

test('a good review report passes: citations resolve in the PR worktree, commands are shown under "## Checked", and the counts say what would be posted', async () => {
  const ok = await codes({});
  assert.deepEqual(ok.codes, []);
  assert.equal(ok.json.ok, true);
  assert.deepEqual(ok.json.review, { proposedVerdict: 'request changes', commentsOnChangedLines: 2, preExisting: 1, byClass: { correctness: 1, criteria: 1, standards: 1 }, quick: false });
  assert.match(ok.text, new RegExp(`^Review ${id}: report check PASSED\\n  3 findings \\(C2: 1, C3: 1, C4: 1\\), 3 citations, 1 command shown under "## Checked" \\(1 named in a comment\\)\\.\\n  Proposed verdict: request changes \\(the user decides\\)\\. 2 comments on changed lines, 1 pre-existing \\(they go into the review body\\)\\.\\n`));
  // the line each comment lands on is shown back, so a wrong place is seen before anyone else reads it
  assert.ok(
    ok.text.includes(
      [
        '  Where each comment is posted, and what stands on that line. If a line is not the one its comment is about, correct the citation:',
        "    1. src/api/stock.ts:2   if (!items.length) throw new Error('empty');",
        '    2. src/api/stock.ts:6-7   export function count(items: number[]): number {',
        '    3. src/util.ts:2 (review body)   console.log(m);',
        '  No file changed in app since the start.',
      ].join('\n'),
    ),
    ok.text,
  );
  assert.match(ok.text, new RegExp(`Next: harness investigate verify ${id} .*then: harness investigate finish ${id}\\n$`));
  // a file that exists only in the pull request's head is cited from the worktree, with or without the repository's name
  const added = await codes({ findings: [finding('[C2 read] [standards]', 'The title is not translated', 'src/api/report.ts:1'), finding('[C2 read] [correctness]', 'The lifetime is an hour now', 'app/src/auth/session.ts:1')] });
  assert.deepEqual(added.codes, []);
  assert.equal(fs.existsSync(path.join(fx.app, 'src/api/report.ts')), false, 'the file is not in the user\'s checkout');
});

test('"no findings" is a legal result: the single line "None." passes, with any verdict', async () => {
  const none = await codes({ findings: 'None.', verdict: 'Approve: the change does what the ticket asks and the tests pass.', checked: 'Read every changed file. No commands were run.' });
  assert.deepEqual(none.codes, []);
  assert.match(none.text, /No findings \(a legal result\)\. 0 findings, 0 citations, 0 commands shown under "## Checked" \(0 named in a comment\)\./);
  assert.equal(none.text.includes('Where each comment is posted'), false);
  assert.match(none.text, new RegExp(`Next: harness investigate finish ${id}\\n$`), 'nothing to read a second time');
  const prose = await codes({ findings: 'Nothing stood out.' });
  assert.deepEqual(prose.codes, ['findings-none']);
  const both = await codes({ findings: ['None.', finding('[C2 read] [correctness]', 'The lifetime is an hour now', 'src/auth/session.ts:1')] });
  assert.deepEqual(both.codes, ['findings-none']);
});

test('the review rules, each with its fix: class tag, one citation at the end, a changed line or [pre-existing], Needs your eyes, the verdict', async () => {
  const noClass = await codes({ findings: [finding('[C2 read]', 'The lifetime is an hour now', 'src/auth/session.ts:1'), finding('[C2 read] [style]', 'Odd spacing', 'src/api/stock.ts:2')] });
  assert.deepEqual(noClass.codes, ['class', 'class']);
  assert.match(noClass.text, /Finding 1 \(line \d+\) has no class tag\.\n {3}Fix: Right after the certainty label write one of \[correctness\], \[criteria\], \[standards\]/);
  assert.match(noClass.text, /Finding 2 \(line \d+\) has the tag \[style\], which is not one of the three classes\./);

  const noLabel = await codes({ findings: [finding('[correctness]', 'The lifetime is an hour now', 'src/auth/session.ts:1')] });
  assert.ok(noLabel.codes.includes('label'), 'the certainty label is required as in an investigation');

  // a line the pull request did not change needs [pre-existing]
  const untouched = await codes({ findings: [finding('[C2 read] [standards]', 'The module logs with console.log', 'src/util.ts:2')] });
  assert.deepEqual(untouched.codes, ['not-changed']);
  assert.match(untouched.text, /cites `src\/util\.ts:2`, and src\/util\.ts is not a file this pull request changes\.\n {3}Fix: GitHub only takes a comment on a line the pull request changes\. Cite the changed line you mean, or tag the finding \[pre-existing\] right after its class tag/);
  const context = await codes({ findings: [finding('[C2 read] [correctness]', 'The filter still compares with 10', 'src/api/stock.ts:3')] });
  assert.deepEqual(context.codes, ['not-changed']);
  assert.match(context.text, /this pull request does not change line 3 of src\/api\/stock\.ts \(it changes: 2, 5-8\)/);
  const partly = await codes({ findings: [finding('[C2 read] [correctness]', 'The guard and the filter', 'src/api/stock.ts:2-3')] });
  assert.deepEqual(partly.codes, ['not-changed']);
  assert.match(partly.text, /does not change every line of 2-3 of src\/api\/stock\.ts/);
  const tagged = await codes({ findings: [finding('[C2 read] [correctness] [pre-existing]', 'The filter still compares with 10', 'src/api/stock.ts:3')] });
  assert.deepEqual(tagged.codes, []);
  assert.deepEqual([tagged.json.review.commentsOnChangedLines, tagged.json.review.preExisting], [0, 1]);

  // a citation closes the finding: it is the place of the comment
  const none = await codes({ findings: [finding('[C4 ran] [criteria]', 'The threshold is ignored, as `$ npm test -- -t threshold` shows', '')] });
  assert.deepEqual(none.codes, ['review-citation']);
  assert.match(none.text, /Finding 1 \(line \d+\) carries no citation\./);
  // a comment may name another place on the way; the last citation is where it is put
  const two = await codes({ findings: [finding('[C2 read] [correctness]', 'The guard here and the count at `src/api/stock.ts:6` disagree', 'src/api/stock.ts:2')] });
  assert.deepEqual(two.codes, []);
  assert.deepEqual([two.json.review.commentsOnChangedLines, two.json.counts.citations], [1, 2]);
  const otherGone = await codes({ findings: [finding('[C2 read] [correctness]', 'The guard here and the count at `src/api/nowhere.ts:6` disagree', 'src/api/stock.ts:2')] });
  assert.deepEqual(otherGone.codes, ['citation-file'], 'every place a comment names must be there');
  const middle = await codes({ findings: [`${finding('[C2 read] [correctness]', 'At `src/api/stock.ts:2` an empty list throws', '')} I looked twice.`] });
  assert.deepEqual(middle.codes, ['citation-last']);
  assert.match(middle.text, /Fix: Move `src\/api\/stock\.ts:2` to the end of the finding/);
  // a citation that names no file or no line of the head commit, as in an investigation
  const missing = await codes({ findings: [finding('[C2 read] [correctness]', 'Gone', 'src/api/nowhere.ts:2'), finding('[C2 read] [correctness]', 'Too far', 'src/api/stock.ts:99')] });
  assert.deepEqual(missing.codes, ['citation-file', 'citation-line']);
  assert.match(missing.text, /Check the path: it is relative to the root of the PR worktree/);
  // C4 needs its command, shown under "## Checked"
  const ran = await codes({ findings: [finding('[C4 ran] [correctness]', 'An empty list throws', 'src/api/stock.ts:2').replace('I read this at `HEAD` and followed it by hand; I have not run it. ', '')] });
  assert.deepEqual(ran.codes, ['command']);
  assert.match(ran.text, /show what it printed under it in a fenced block of the finding, or under "## Checked"/);
  const notShown = await codes({ checked: 'Read every changed file.' });
  assert.deepEqual(notShown.codes, ['command-evidence']);
  assert.match(notShown.text, /names the command `\$ npm test -- -t threshold`, and neither the finding nor "## Checked" shows what it printed\.\n {3}Fix: Show what it printed \(a few lines\) right under the command in a fenced block of the finding, or under "## Checked" add the line/);
  // a comment that shows its command with what it printed has shown it: "## Checked" need not repeat it
  const inBlock = (under: string[]): string => ['- [C4 ran] [criteria] The ticket asks that the threshold decides what counts as low, and the list still compares with `10`. I ran the threshold test and 1 test failed:', '', '  ```', '  $ npm test -- -t threshold', ...under.map((l) => `  ${l}`), '  ```', '', '  Did the same test fail when you ran it? (`src/api/stock.ts:6-7`)'].join('\n');
  const shownThere = await codes({ findings: [inBlock(['1 failed, 2 passed'])], checked: 'Read every changed file.' });
  assert.deepEqual(shownThere.codes, [], shownThere.text);
  assert.deepEqual(parseReport(reviewReport({ findings: [inBlock(['1 failed, 2 passed'])] }), 'review').findings[0].shownCommands, ['npm test -- -t threshold']);
  // the command alone shows nothing, and neither does a suggested change after it
  const alone = await codes({ findings: [inBlock([])], checked: 'Read every changed file.' });
  assert.deepEqual(alone.codes, ['command-evidence']);
  assert.deepEqual(parseReport(reviewReport({ findings: [inBlock([]).replace("  Did the same", '  ```ts\n  const low = items.filter((n) => n < threshold);\n  ```\n\n  Did the same')] }), 'review').findings[0].shownCommands, []);

  // one class for a finding: a second class tag is not posted as a word of the comment, and the check says which to keep
  const twoTags = await codes({ findings: [finding('[C2 read] [criteria] [standards]', 'The ticket asks for a guard, and line 2 throws', 'src/api/stock.ts:2')] });
  assert.deepEqual(twoTags.codes, ['class-two']);
  assert.match(twoTags.text, /Finding 1 \(line \d+\) has two class tags, \[criteria\] and \[standards\]\.\n {3}Fix: A finding has one class\. Keep \[criteria\] when the ticket asks for it; else \[correctness\] when the result is wrong; else \[standards\]\./);
  const twoParsed = parseReport(reviewReport({ findings: [finding('[C2 read] [criteria] [standards] [small]', 'The ticket asks for a guard, and line 2 throws', 'src/api/stock.ts:2')] }), 'review').findings[0].review!;
  assert.deepEqual([twoParsed.klass, twoParsed.extraClass, twoParsed.small, twoParsed.comment.startsWith('The ticket asks')], ['criteria', '[standards]', true, true]);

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
  assert.match(p.stdout, /read what the finding's own block or the report's "## Checked" shows for it/);
  assert.match(p.stdout, /"holds" for every finding is a fine result when it is true\. Do not look for something to fault\./);
  const ids = parseReport(reviewReport(), 'review').findings.map((f) => f.id);
  fs.writeFileSync(readerDraftPath(id), JSON.stringify({ version: 1, investigation: id, verdicts: [{ id: ids[0], verdict: 'holds', why: 'line 2 throws on an empty list' }, { id: ids[1], verdict: 'does not hold', why: 'the test output shows no threshold case' }, { id: ids[2], verdict: 'holds', why: 'console.log on line 2' }] }));
  const acc = await run('verify', id, '--from', readerDraftPath(id));
  assert.equal(acc.code, 0, acc.stderr + acc.stdout);
  const blocked = await run('check', id);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /Finding 2 \(line \d+\): the second reader says it does not hold/);
  assert.match(blocked.stdout, /Fix: Open what the reader names\. If the reader is right, take the finding out of "## Findings" \(a sentence under "## Not checked" can keep what is still worth knowing\), or change the comment so that it says only what the evidence shows\. A lower label alone changes nothing: the label is not posted, the comment is\. A changed comment is read again: harness investigate verify /);
  // a lower label posts the same words: in a review it does not settle a verdict that is not "holds"
  fs.writeFileSync(reportPath(id), reviewReport({ findings: [DEFAULT_FINDINGS[0], DEFAULT_FINDINGS[1].replace('[C4 ran]', '[C2 read]'), DEFAULT_FINDINGS[2]] }));
  const lowered = JSON.parse((await run('check', id, '--json')).stdout);
  assert.ok((lowered.problems as Array<{ code: string }>).some((x) => x.code === 'verdict-not-holds'), JSON.stringify(lowered.problems));
  assert.equal(lowered.secondReading.downgraded, 0);
  // the finding leaves the report: the check passes, and the reading is counted
  const kept = reviewReport({ findings: [DEFAULT_FINDINGS[0], DEFAULT_FINDINGS[2]], checked: 'Read every changed file and the tests of the stock module. No commands were run.' });
  fs.writeFileSync(reportPath(id), kept);
  const pass = await run('check', id);
  assert.equal(pass.code, 0, pass.stdout);
  assert.match(pass.stdout, /Second reading: a second reader \(the harness has no record of which session\); 2 findings hold, 1 removed after the reading\./);
});

test('the second reader also reads each comment as its author would: a sentence that would sting is reworded, and the reworded finding is read again', async () => {
  // a comment the word rules let through: no stock phrase in it
  const sting = DEFAULT_FINDINGS[0].replace('With an empty list,', 'A little thought about empty lists would have gone a long way here: with one,');
  fs.writeFileSync(reportPath(id), reviewReport({ findings: [sting, DEFAULT_FINDINGS[1]] }));
  // the words alone pass (what is left comes from the reading of the test before: verdicts for other texts)
  assert.deepEqual(JSON.parse((await run('check', id, '--json')).stdout).problems.map((x: { code: string }) => x.code).filter((c: string) => !c.startsWith('verdict-')), []);
  const p = await run('verify', id);
  assert.match(p.stdout, / {2}4\. Then read the comment once as the person who wrote the code would read it\. If a sentence would sting \(it blames the author,\n/);
  assert.match(p.stdout, / {5}gives an order, talks down, calls the code a name such as "ugly" or "a hack", asks a question that is really a criticism,\n/);
  assert.match(p.stdout, /add "wording" to its entry: that sentence, and a\n {5}few words why\. Leave it out when the comment reads fine, which is the usual case\.\n/);
  assert.match(p.stdout, /An entry carries "wording": "<the sentence, and why>" as well only when a sentence would sting \(step 4\)\. Most do not\./);
  assert.doesNotMatch(p.stdout, /Do not judge style/);
  const ids = parseReport(reviewReport({ findings: [sting, DEFAULT_FINDINGS[1]] }), 'review').findings.map((f) => f.id);
  const said = '"A little thought about empty lists would have gone a long way here": tells the author they did not think';
  fs.writeFileSync(readerDraftPath(id), JSON.stringify({ version: 1, investigation: id, verdicts: [{ id: ids[0], verdict: 'holds', why: 'line 2 throws on an empty list', wording: said }, { id: ids[1], verdict: 'holds', why: 'the test output shows it' }] }));
  const acc = await run('verify', id, '--from', readerDraftPath(id));
  assert.equal(acc.code, 0, acc.stderr + acc.stdout);
  assert.ok(acc.stdout.includes(`  Finding 1 may sting its author: ${said}\n`));
  // true, and still not ready to post
  const blocked = await run('check', id);
  assert.equal(blocked.code, 1);
  assert.ok(blocked.stdout.replace(/\(line \d+\)/, '(line 14)').includes(`Finding 1 (line 14): the second reader found that it may sting its author (${said}).\n   Fix: Say that sentence another way: what the code does, the facts behind the judgement, the idea as an idea. The reworded finding is then read again: harness investigate verify ${id} --run\n`), blocked.stdout);
  // reworded, it is a new text: it has no verdict until it is read again
  fs.writeFileSync(reportPath(id), reviewReport({ findings: [DEFAULT_FINDINGS[0], DEFAULT_FINDINGS[1]] }));
  const reworded = await run('check', id);
  assert.equal(reworded.code, 1);
  assert.match(reworded.stdout, /Finding 1 \(line \d+\) has no verdict from the second reader: it is new, or its wording changed after the reading\./);
  assert.doesNotMatch(reworded.stdout, /may sting/);
});

test('the second reader may doubt one detail of a finding that holds: it is settled before the finish, and the changed finding is read again', async () => {
  // true in its point, and one sentence says more than anyone saw
  const far = DEFAULT_FINDINGS[0].replace('would get an error page.', 'would get an error page, and so would every other page of the shop.');
  const parts = { findings: [far, DEFAULT_FINDINGS[1]] };
  fs.writeFileSync(reportPath(id), reviewReport(parts));
  const p = await run('verify', id);
  assert.match(p.stdout, / {5}If the finding holds and one detail in it says more than the evidence shows \(a number, a consequence, an "always"\), say "holds"\n/);
  assert.match(p.stdout, / {5}and add "doubt" to its entry: that sentence, and what the evidence shows\. Only with a concrete reason; most findings have none\.\n/);
  assert.match(p.stdout, /An entry carries "doubt": "<the sentence, and what the evidence shows>" as well only when the finding holds and one detail in it goes too far \(step 1\)\./);
  assert.match(p.stdout, /A "wording" or a "doubt" is at most 500 characters: quote the sentence, then say why in a few words\./);
  const ids = parseReport(reviewReport(parts), 'review').findings.map((f) => f.id);
  const said = '"and so would every other page of the shop": only the stock page calls this list';
  const draft = (verdict: string): string => JSON.stringify({ version: 1, investigation: id, verdicts: [{ id: ids[0], verdict, why: 'line 2 throws on an empty list', doubt: said }, { id: ids[1], verdict: 'holds', why: 'the test output shows it' }] });
  fs.writeFileSync(readerDraftPath(id), draft('holds'));
  const acc = await run('verify', id, '--from', readerDraftPath(id));
  assert.equal(acc.code, 0, acc.stderr + acc.stdout);
  assert.ok(acc.stdout.includes(`  Finding 1 holds, with a doubt about one detail: ${said}\n`), acc.stdout);
  const blocked = await run('check', id);
  assert.equal(blocked.code, 1);
  assert.deepEqual(JSON.parse((await run('check', id, '--json')).stdout).problems.map((x: { code: string }) => x.code), ['reader-doubt']);
  assert.ok(blocked.stdout.replace(/\(line \d+\)/, '(line 14)').includes(`Finding 1 (line 14): the second reader says it holds, and doubts one detail (${said}).\n   Fix: Check that detail: read the line again or run the case. Then say only what you saw, or take the sentence out. If the detail is right, show in the comment how you know. The changed finding is read again: harness investigate verify ${id} --run\n`), blocked.stdout);
  // a finding that does not hold is dealt with as a whole: no doubt is kept for it
  fs.writeFileSync(readerDraftPath(id), draft('does not hold'));
  assert.equal((await run('verify', id, '--from', readerDraftPath(id))).code, 0);
  assert.deepEqual(JSON.parse((await run('check', id, '--json')).stdout).problems.map((x: { code: string }) => x.code), ['verdict-not-holds']);
  // the sentence taken out: a new text, which is read again
  fs.writeFileSync(readerDraftPath(id), draft('holds'));
  assert.equal((await run('verify', id, '--from', readerDraftPath(id))).code, 0);
  fs.writeFileSync(reportPath(id), reviewReport({ findings: [DEFAULT_FINDINGS[0], DEFAULT_FINDINGS[1]] }));
  assert.deepEqual(JSON.parse((await run('check', id, '--json')).stdout).problems.map((x: { code: string }) => x.code), ['verdict-missing']);
});

test('the second reader sees the line each comment is posted on and may name another: the comment is moved there, and when nothing else changed it needs no new reading', async () => {
  // true, and on the wrong line: the comment is about the `return` on line 7 and cites the line above it
  const wrong = finding('[C2 read] [correctness]', 'On line 6 `count` returns the length of the whole list, and the ticket asks for the low items only', 'src/api/stock.ts:6');
  const parts = { findings: [wrong, DEFAULT_FINDINGS[0]] };
  fs.writeFileSync(reportPath(id), reviewReport(parts));
  const p = await run('verify', id);
  assert.equal(p.code, 0, p.stdout + p.stderr);
  assert.match(p.stdout, / {5}The comment is posted on the line of its last citation \("posted at" below shows that line as it is in the code\)\.\n/);
  assert.match(p.stdout, / {5}and add "place": "<path>:<line>" to its entry, the line it belongs on\.\n/);
  assert.ok(p.stdout.includes('     posted at src/api/stock.ts:6, which reads: export function count(items: number[]): number {\n'), p.stdout);
  assert.ok(p.stdout.includes("     posted at src/api/stock.ts:2, which reads: if (!items.length) throw new Error('empty');\n"), p.stdout);
  assert.match(p.stdout, /An entry carries "place": "<path>:<line>" as well only when the finding holds and belongs on another line than the one it is posted at \(step 1\)\./);
  const ids = parseReport(reviewReport(parts), 'review').findings.map((f) => f.id);
  const draft = (place: unknown, verdict = 'holds') => JSON.stringify({ version: 1, investigation: id, verdicts: [{ id: ids[0], verdict, why: 'the return is on line 7; line 6 is the signature', place }, { id: ids[1], verdict: 'holds', why: 'line 2 throws on an empty list' }] });
  // a place is a line that is there
  for (const [place, said] of [['src/api/nowhere.ts:7', /Entry 1 \(finding 1\): "place" names src\/api\/nowhere\.ts, and there is no such file in the PR worktree\./], ['src/api/stock.ts:99', /Entry 1 \(finding 1\): "place" names line 99 of src\/api\/stock\.ts, which has 8 lines\./], ['line 7', /Entry 1 \(finding 1\): "place" is a path in the pull request and a line, for example "src\/orders\.ts:35"/], ['../app/src/api/stock.ts:7', /there is no such file in the PR worktree/]] as const) {
    fs.writeFileSync(readerDraftPath(id), draft(place));
    const refused = await run('verify', id, '--from', readerDraftPath(id));
    assert.equal(refused.code, 1, String(place));
    assert.match(refused.stdout, said);
  }
  // the place the finding already has is no correction, and neither is one on a finding that does not hold
  fs.writeFileSync(readerDraftPath(id), draft('app/src/api/stock.ts:6'));
  assert.equal((await run('verify', id, '--from', readerDraftPath(id))).code, 0);
  assert.equal((await run('check', id)).code, 0);
  fs.writeFileSync(readerDraftPath(id), draft('src/api/stock.ts:7', 'does not hold'));
  assert.equal((await run('verify', id, '--from', readerDraftPath(id))).code, 0);
  assert.deepEqual(JSON.parse((await run('check', id, '--json')).stdout).problems.map((x: { code: string }) => x.code), ['verdict-not-holds']);

  fs.writeFileSync(readerDraftPath(id), draft('`src/api/stock.ts:7`'));
  const acc = await run('verify', id, '--from', readerDraftPath(id));
  assert.equal(acc.code, 0, acc.stdout + acc.stderr);
  assert.ok(acc.stdout.includes('  Finding 1 holds, and its comment belongs on src/api/stock.ts:7: the return is on line 7; line 6 is the signature\n'), acc.stdout);
  const blocked = await run('check', id);
  assert.equal(blocked.code, 1);
  assert.ok(
    blocked.stdout.replace(/\(line \d+\)/, '(line 14)').includes(
      'Finding 1 (line 14): the second reader says it holds and that the comment belongs on `src/api/stock.ts:7`, not on `src/api/stock.ts:6` ("the return is on line 7; line 6 is the signature").\n' +
        `   Fix: Open both lines. If the reader is right, end the finding with \`src/api/stock.ts:7\` and correct any "line 6" in its words; when nothing else changes, it needs no new reading. If you change more, or you think the reader is wrong, have it read again: harness investigate verify ${id} --run\n`,
    ),
    blocked.stdout,
  );
  assert.deepEqual(JSON.parse((await run('check', id, '--json')).stdout).problems.map((x: { code: string }) => x.code), ['reader-place']);
  // moved to another line than the reader named: still not where it belongs
  fs.writeFileSync(reportPath(id), reviewReport({ findings: [wrong.replace('src/api/stock.ts:6', 'src/api/stock.ts:8'), DEFAULT_FINDINGS[0]] }));
  const elsewhere = await run('check', id);
  assert.match(elsewhere.stdout, /Finding 1 \(line \d+\): the second reader says the comment belongs on `src\/api\/stock\.ts:7`, and it now ends with `src\/api\/stock\.ts:8`\./);
  // moved there with other words changed too: a new text, read again
  fs.writeFileSync(reportPath(id), reviewReport({ findings: [wrong.replace('src/api/stock.ts:6', 'src/api/stock.ts:7').replace('the low items only', 'something else'), DEFAULT_FINDINGS[0]] }));
  assert.deepEqual(JSON.parse((await run('check', id, '--json')).stdout).problems.map((x: { code: string }) => x.code), ['verdict-missing']);
  // moved there, the line number in its words corrected, nothing else: the verdict stands
  const moved = wrong.replace('src/api/stock.ts:6', 'src/api/stock.ts:7').replace('On line 6', 'On line 7');
  fs.writeFileSync(reportPath(id), reviewReport({ findings: [moved, DEFAULT_FINDINGS[0]] }));
  const pass = await run('check', id);
  assert.equal(pass.code, 0, pass.stdout);
  assert.match(pass.stdout, /Second reading: a second reader \(the harness has no record of which session\); 2 findings hold, 1 moved to the line the reader named\./);
  assert.ok(pass.stdout.includes('    1. src/api/stock.ts:7   return items.length;\n'), pass.stdout);
  // the label still cannot be raised on the way
  fs.writeFileSync(reportPath(id), reviewReport({ findings: [moved.replace('[C2 read]', '[C3 traced]'), DEFAULT_FINDINGS[0]] }));
  assert.deepEqual(JSON.parse((await run('check', id, '--json')).stdout).problems.map((x: { code: string }) => x.code), ['label-raised']);
});

test('finish waits for a second reading of the findings, then writes the review and the draft from the checked report, removes the worktree and posts nothing', async () => {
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
  // a review that passes the check, with findings nobody else has read: not finished, and the one command that starts the reading
  const unread = await run('finish', id);
  assert.equal(unread.code, 1);
  assert.equal(unread.stdout, `Review ${id}: not finished\n1. The findings were not read a second time.\n   Fix: Run: harness investigate verify ${id} --run   (the harness starts a reader with fresh context itself and takes its verdicts; when it says it cannot, it names the other way).\n\nNext: harness investigate verify ${id} --run, then: harness investigate finish ${id}\n`);
  assert.deepEqual(JSON.parse((await run('finish', id, '--json')).stdout).problems.map((x: { code: string }) => x.code), ['no-second-reading']);
  assert.equal(fs.existsSync(reviewDraftPath(id)), false);
  assert.equal(fs.existsSync(reviewMdPath(id)), false);
  assert.ok(fs.existsSync(prWorktreeDir(id)), 'the worktree stays: the reader reads it');
  assert.equal(loadInvestigation(id)!.status, 'open');
  assert.equal((await secondReading(id, 'review', run)).code, 0);
  const r = await run('finish', id);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const draftFile = reviewDraftPath(id);
  const text = fs.readFileSync(draftFile, 'utf8');
  const d = JSON.parse(text);
  assert.deepEqual(Object.keys(d), ['host', 'owner', 'repo', 'number', 'headSha', 'proposedVerdict', 'body', 'comments', 'checkedBy', 'quick']);
  assert.deepEqual([d.host, d.owner, d.repo, d.number, d.headSha, d.proposedVerdict, d.checkedBy, d.quick], [HOST, 'acme', 'app', 7, fx.headSha, 'request-changes', 'a second reader (the harness has no record of which session)', false]);
  // the body: the summary, then the pre-existing finding under its own heading; a mention notifies nobody
  assert.equal(
    d.body,
    `The count works; thanks \`@alice\` and \`@acme/backend\`. Two things need a change: the empty list, and the threshold.\n\n**Also noticed, in code this pull request does not change:**\n- \`src/util.ts:2\` ${COMMENT_LOGGER}`,
  );
  // each comment is the finding in the reviewer's own words and paragraphs: no label, no tag, and a command without its "$ "
  assert.deepEqual(d.comments, [
    { path: 'src/api/stock.ts', line: 2, body: COMMENT_EMPTY, klass: 'correctness', preExisting: false },
    { path: 'src/api/stock.ts', line: 7, body: `${COMMENT_THRESHOLD} (lines 6 to 7)`, klass: 'criteria', preExisting: false },
    { path: 'src/util.ts', line: 2, body: COMMENT_LOGGER, klass: 'standards', preExisting: true },
  ]);
  assert.ok(parseDraft(text).ok, 'the draft has exactly the shape the send takes');
  const md = fs.readFileSync(reviewMdPath(id), 'utf8');
  assert.ok(md.startsWith(`# Review of acme/app#7 (head ${fx.headSha.slice(0, 12)})\n\n${PR_URL}\n\n## Pull request\n`));
  assert.match(md, /## Needs your eyes\n- `src\/auth\/session\.ts`: the session lifetime goes from one minute to one hour\./);
  assert.match(md, /\n---\nChecked by the harness: sections, certainty labels and class tags, 3 citations/);
  assert.match(md, /\nSecond reading of the findings: a second reader \(the harness has no record of which session\); 3 findings hold\.\n/);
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
  assert.match(out, /Nothing was posted\. Show the user the proposed verdict, the findings and the files that need their eyes, and give them the paths of the review and the draft above, written out in full\./);
  assert.ok(out.includes(`Review (for the user to read): ${reviewMdPath(id)}\nDraft (what would be posted):  ${draftFile}\n`));
  assert.match(out, /To see exactly what would be posted \(it posts nothing: run it now and show the user what it prints\):\n  harness github review send --draft ".*review\.draft\.json" --verdict comment --dry-run\n/);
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
  assert.equal(d.checkedBy, 'none (a quick review has none)');
  assert.match(fs.readFileSync(reviewMdPath(id), 'utf8'), /\(quick review: the diff and the acceptance criteria only; no test run, no second reading\)/);
  assert.equal(fs.existsSync(prWorktreeDir(id)), false);
  assert.deepEqual(posted, []);
});

test('a mention outside code is put in backticks; code, addresses and file paths are left alone', () => {
  assert.equal(noMentions('ping @alice and @acme/team-a.'), 'ping `@alice` and `@acme/team-a`.');
  assert.equal(noMentions('`@Injectable()` stays, mail a@example.test stays, see src/@types/x.d.ts'), '`@Injectable()` stays, mail a@example.test stays, see src/@types/x.d.ts');
  assert.equal(noMentions('```\n@alice\n```\n@bob'), '```\n@alice\n```\n`@bob`');
});

test('what is posted reads as a person wrote it: the report\'s markers are taken out of the summary and every comment', () => {
  assert.equal(withoutMarkers('[C3 traced] [correctness] The list throws when empty.'), 'The list throws when empty.');
  assert.equal(withoutMarkers('Two problems [C4 ran], one [pre-existing] [standards] note.'), 'Two problems, one note.');
  assert.equal(withoutMarkers('- [C2 read] The log line'), '- The log line');
  assert.equal(withoutMarkers('An array like [1, 2] and a link [docs](https://example.test) stay.'), 'An array like [1, 2] and a link [docs](https://example.test) stay.');
  assert.ok(!/\[C\d|\[(correctness|criteria|standards|pre-existing)\]/i.test(withoutMarkers('[C1 stated][criteria] a\n[C5 reproduced] [Standards] b')));
  // [small] and the "$ " that marks a command are the report's too; a fenced block is code and goes out as written
  assert.equal(withoutMarkers('[small] I ran `$ npm test -- -t stock` and `$x` stayed.'), 'I ran `npm test -- -t stock` and `$x` stayed.');
  assert.equal(withoutMarkers('a [small] b\n```sh\n$ echo "[small] [C2 read]"\n```\n[criteria] c'), 'a b\n```sh\n$ echo "[small] [C2 read]"\n```\nc');
});

test('what is posted keeps the comment\'s paragraphs: a range is named in its own sentence, a suggested change goes out as written, a finding outside the change is one list item', async () => {
  const again = await run('start', '--pr', PR_URL);
  assert.equal(again.code, 0, again.stderr);
  // a full review that finds nothing has nothing to read a second time, and says that (not "not checked")
  fs.writeFileSync(reportPath(id), reviewReport({ findings: 'None.', verdict: 'Comment: nothing stood out.', summary: 'I read the diff against the ticket and found nothing to change.', checked: 'Read the three changed files. No commands were run.' }));
  const none = await run('check', id);
  assert.equal(none.code, 0, none.stdout);
  assert.match(none.stdout, /\n {2}Second reading: none needed \(there are no findings\)\.\n/);
  assert.ok(none.stdout.endsWith(`\nNext: harness investigate finish ${id}\n`), none.stdout.slice(-200));
  const block = ['  ```suggestion', '  export const TTL = 600;', '  ```'].join('\n');
  fs.writeFileSync(
    reportPath(id),
    reviewReport({
      verdict: 'Request changes: the count and the session lifetime.',
      findings: [
        ['- [C3 traced] [correctness] For a list of `[3, 12]` the count says `2` and the low list holds one item. I read this and followed it by hand; I have not run it.', '', '  I think this needs fixing before it merges. Is the count meant to be of all items? (`src/api/stock.ts:6-7`)'].join('\n'),
        ['- [C2 read] [criteria] The session now lasts `3600` seconds, and the ticket asks for `600`. I read this in the diff; I have not run it. Could we set it back? I think this needs fixing before it merges. Is one hour wanted somewhere else?', '', block, '', '  (`src/auth/session.ts:1`)'].join('\n'),
        ["- [C2 read] [standards] [pre-existing] This module logs with `console.log`, and the team's rule is the shared logger. I read this in the file; I have not run it.", '', '  It was there before this change, so it can wait for a follow-up. Is this module left out of the rule on purpose? (`src/util.ts:2`)'].join('\n'),
      ],
      checked: 'Read every changed file. No commands were run.',
    }),
  );
  assert.equal((await secondReading(id, 'review', run)).code, 0);
  const r = await run('finish', id);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const d = JSON.parse(fs.readFileSync(reviewDraftPath(id), 'utf8'));
  const old = "This module logs with `console.log`, and the team's rule is the shared logger. I read this in the file; I have not run it.\n\nIt was there before this change, so it can wait for a follow-up. Is this module left out of the rule on purpose?";
  assert.deepEqual(d.comments, [
    { path: 'src/api/stock.ts', line: 7, body: 'For a list of `[3, 12]` the count says `2` and the low list holds one item. I read this and followed it by hand; I have not run it.\n\nI think this needs fixing before it merges. Is the count meant to be of all items?\n\nThis is about lines 6 to 7.', klass: 'correctness', preExisting: false },
    { path: 'src/auth/session.ts', line: 1, body: 'The session now lasts `3600` seconds, and the ticket asks for `600`. I read this in the diff; I have not run it. Could we set it back? I think this needs fixing before it merges. Is one hour wanted somewhere else?\n\n```suggestion\nexport const TTL = 600;\n```', klass: 'criteria', preExisting: false },
    { path: 'src/util.ts', line: 2, body: old, klass: 'standards', preExisting: true },
  ]);
  // in the body the finding is one list item: its second paragraph is indented, so it stays in the item
  assert.ok(d.body.endsWith(`\n\n**Also noticed, in code this pull request does not change:**\n\n- \`src/util.ts:2\` ${old.replace('\n\n', '\n\n  ')}`), d.body);
  assert.ok(parseDraft(JSON.stringify(d)).ok);
  assert.deepEqual(posted, []);
});
