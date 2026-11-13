/**
 * The report check (src/investigate/check.ts): what passes, and each problem with its fix:
 * sections, labels, citations that resolve to a file and a line of a repository in scope,
 * commands, open questions, follow-up tickets, credentials, and the repositories left as found.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkInvestigation, renderCheck, requiredSections, type CheckResult } from '../../../src/investigate/check';
import { recordRepo } from '../../../src/investigate/scope';
import { reportPath, type Investigation } from '../../../src/investigate/store';
import { git, tempHome, type TempHome } from '../lifecycle/helpers';
import { appRepo, investigation, report, writeReport, type ReportParts } from './helpers';

let h: TempHome;
let app: string;
let n = 0;

before(() => {
  h = tempHome('harness-investigate-check-');
  app = appRepo(h);
});
after(() => h.cleanup());

/** A fresh investigation over `roots` with this report, checked. */
function run(parts: ReportParts | string, roots: string[] = [app], over: Partial<Investigation> = {}): { inv: Investigation; res: CheckResult } {
  const inv = investigation(`question ${++n}`, roots, over);
  writeReport(inv.id, typeof parts === 'string' ? parts : report(parts));
  return { inv, res: checkInvestigation(inv) };
}

function codes(res: CheckResult): string[] {
  return res.problems.map((p) => p.code);
}

test('a complete report passes: sections in order, labelled findings, citations that exist, the command shown, a default, nothing changed', () => {
  const { inv, res } = run({});
  assert.deepEqual(res.problems, []);
  assert.equal(res.ok, true);
  assert.deepEqual(res.counts, { findings: 3, citations: 3, commands: 1, byLevel: { C2: 1, C3: 1, C4: 1 } });
  assert.equal(res.reader, 'not checked a second time');
  const text = renderCheck(inv, res);
  assert.match(text, /report check PASSED/);
  assert.match(text, /3 findings \(C2: 1, C3: 1, C4: 1\), 3 citations, 1 command\./);
  assert.match(text, /No file changed in app since the start\./);
  assert.match(text, new RegExp(`Next: harness investigate verify ${inv.id} .*then: harness investigate finish ${inv.id}`));
});

test('"Inconclusive: <what is missing>" passes with no finding; without saying what is missing it does not; an answer with no finding does not', () => {
  const ok = run({ short: 'Inconclusive: the logs of the failed run were rotated away.', findings: ['None.'], evidence: 'No commands were run.' });
  assert.deepEqual(ok.res.problems, []);
  assert.equal(ok.res.inconclusive, true);
  assert.match(renderCheck(ok.inv, ok.res), /Short answer: inconclusive \(a legal answer\)\. 0 findings/);
  assert.match(renderCheck(ok.inv, ok.res), new RegExp(`Next: harness investigate finish ${ok.inv.id}`));
  const bare = run({ short: 'Inconclusive.', findings: ['None.'], evidence: 'No commands were run.' });
  assert.deepEqual(codes(bare.res), ['inconclusive']);
  assert.match(bare.res.problems[0].fix, /Write "Inconclusive: <the evidence that would settle it/);
  const guess = run({ findings: ['None.'], evidence: 'No commands were run.' });
  assert.deepEqual(codes(guess.res), ['no-findings']);
  assert.match(guess.res.problems[0].fix, /make the short answer "Inconclusive: <what is missing>"/);
});

test('no report: one problem that says where to write it', () => {
  const inv = investigation('no report yet', [app]);
  const res = checkInvestigation(inv);
  assert.equal(res.ok, false);
  assert.deepEqual(codes(res), ['no-report']);
  assert.ok(res.problems[0].message.includes(reportPath(inv.id)));
  assert.match(renderCheck(inv, res), /Next: fix these, then run: harness investigate check/);
});

test('sections: a missing one, an empty one, one twice, an unknown one, the wrong order and text above the first are each a problem with the fix', () => {
  const missing = run('## Question\nQ\n\n## Short answer\nInconclusive: nothing was read.\n\n## Findings\nNone.\n\n## Evidence\nNone.\n\n## Not checked\nEverything.\n');
  assert.deepEqual(codes(missing.res), ['section-missing']);
  assert.match(missing.res.problems[0].message, /The section "## Open questions" is missing/);
  assert.match(missing.res.problems[0].fix, /Add "## Open questions" after "## Evidence"/);

  const empty = run({ notChecked: '' });
  assert.deepEqual(codes(empty.res), ['section-empty']);
  assert.match(empty.res.problems[0].fix, /what you did not look at/);

  const twice = run({ extra: '## Evidence\nMore.' });
  assert.deepEqual(codes(twice.res).sort(), ['section-order', 'section-twice']);

  const unknown = run({ extra: '## Background\nSome history.' });
  assert.deepEqual(codes(unknown.res), ['section-unknown']);
  assert.match(unknown.res.problems[0].message, /"## Background" \(line \d+\) is not a section/);

  const order = run('## Short answer\nInconclusive: nothing was read.\n\n## Question\nQ\n\n## Findings\nNone.\n\n## Evidence\nNone.\n\n## Open questions\nNone.\n\n## Not checked\nAll of it.\n');
  assert.deepEqual(codes(order.res), ['section-order']);
  assert.match(order.res.problems[0].fix, /"## Question", "## Short answer", "## Findings", "## Evidence", "## Open questions", "## Not checked"/);

  const above = run('Here is my report.\n\n' + report());
  assert.deepEqual(codes(above.res), ['preamble']);
});

test('every finding needs a certainty label; the problem names the item, its line and the five labels', () => {
  const { res } = run({ findings: ['- The limit is 3 (`app/src/config.ts:1`).', '- [C2 traced] Mixed (`app/src/config.ts:1`).'] });
  assert.deepEqual(codes(res), ['label', 'label']);
  assert.match(res.problems[0].message, /Finding 1 \(line 10\) has no certainty label/);
  assert.match(res.problems[0].fix, /\[C1 stated\], \[C2 read\], \[C3 traced\], \[C4 ran\], \[C5 reproduced\]/);
  assert.match(res.problems[1].message, /starts with "\[C2 traced\]", which is not a certainty label/);
});

test('citations: `repo/path:line`, `path:line` with one repository in scope, a range and a root file pass; a missing file, a missing line and a backwards range do not', () => {
  const good = run({ findings: ['- [C2 read] With the repository name (`app/src/config.ts:4`).', '- [C2 read] Without it (`src/config.ts:1-4`).', '- [C2 read] A root file (`package.json:2`).', '- [C2 read] By its id (`' + recordRepo(app).id + '/src/config.ts:2`).'], evidence: 'No commands were run.' });
  assert.deepEqual(good.res.problems, []);
  assert.equal(good.res.counts.citations, 4);

  const bad = run({
    findings: ['- [C2 read] Past the end (`app/src/config.ts:5`).', '- [C2 read] A range past the end (`app/src/config.ts:3-9`).', '- [C2 read] No such file (`app/src/missing.ts:1`).', '- [C2 read] Backwards (`app/src/config.ts:4-2`).', '- [C2 read] Line zero (`app/src/config.ts:0`).', '- [C2 read] A folder (`app/src:1`).'],
    evidence: 'No commands were run.',
  });
  assert.deepEqual(codes(bad.res), ['citation-line', 'citation-line', 'citation-file', 'citation-line', 'citation-line', 'citation-folder']);
  assert.match(bad.res.problems[0].message, /Finding 1 \(line 10\) cites `app\/src\/config\.ts:5`, but src\/config\.ts has 4 lines; line 5 does not exist/);
  assert.match(bad.res.problems[0].fix, /Cite a line between 1 and 4/);
  assert.match(bad.res.problems[1].message, /line 9 does not exist/);
  assert.match(bad.res.problems[2].message, /there is no file src\/missing\.ts in app/);
  assert.match(bad.res.problems[2].fix, /only on another branch, name the command that shows it instead: `\$ git -C ".*" show <branch>:src\/missing\.ts`/);
  assert.match(bad.res.problems[3].message, /the range ends before it starts/);
  assert.match(bad.res.problems[4].message, /line 0 does not exist/);
});

test('citations: with two repositories in scope the name is needed; a repository out of scope, a path that leaves the repository and a secret file are refused', () => {
  const api = appRepo(h, 'api', { 'src/server.ts': 'listen();\n' });
  const two = run({ findings: ['- [C2 read] In app (`app/src/config.ts:1`).', '- [C2 read] In api (`api/src/server.ts:1`).', '- [C2 read] No name (`src/config.ts:1`).', '- [C2 read] Not in scope (`web/src/x.ts:1`).'], evidence: 'No commands were run.' }, [app, api]);
  assert.deepEqual(codes(two.res), ['citation-repo', 'citation-repo']);
  assert.match(two.res.problems[0].message, /names no repository in scope \(in scope: app, api\)/);
  assert.match(two.res.problems[0].fix, /Write it as `<repository>\/<path>:<line>`.*run the same `harness investigate start \.\.\.` command again with --repo <path>/);

  const out = run({ findings: ['- [C2 read] Up and out (`app/../api/src/server.ts:1`).', '- [C2 read] The env file (`app/.env:1`).', '- [C2 read] A key (`app/deploy/id_rsa:1`).'], evidence: 'No commands were run.' });
  assert.deepEqual(codes(out.res), ['citation-path', 'citation-secret', 'citation-secret']);
  assert.match(out.res.problems[1].fix, /Cite the code that reads the value instead/);

  const none = run({ findings: ['- [C2 read] Nothing in scope (`app/src/config.ts:1`).'], evidence: 'No commands were run.' }, []);
  assert.deepEqual(codes(none.res), ['citation-repo']);
  assert.match(none.res.problems[0].message, /no repository is in scope/);
  assert.match(renderCheck(none.inv, none.res), /report check FAILED \(1 problem\)/);
});

test('citations: a link that leads outside the repository is refused; a host and a port in backticks is not a citation', () => {
  const linked = appRepo(h, 'linked', { 'a.txt': 'one\n' });
  fs.writeFileSync(path.join(h.root, 'outside.txt'), 'secret words\n');
  fs.symlinkSync(path.join(h.root, 'outside.txt'), path.join(linked, 'link.txt'));
  git(linked, ['add', '-A']);
  git(linked, ['commit', '-q', '-m', 'link']);
  const r = run({ findings: ['- [C2 read] Through the link (`linked/link.txt:1`).', '- [C1 stated] The service listens on `localhost:3000` (`linked/a.txt:1`).'], evidence: 'No commands were run.' }, [linked]);
  assert.deepEqual(codes(r.res), ['citation-path']);
  assert.match(r.res.problems[0].message, /link\.txt is a link that leads outside linked/);
  assert.equal(r.res.counts.citations, 2, 'the host and port is not counted');
});

test('evidence: a finding with none is refused, and a path:line outside backticks is named; C4 and C5 need a command; a named command must be under Evidence', () => {
  const none = run({ findings: ['- [C1 stated] The ticket says three.', '- [C2 read] See app/src/config.ts:1 for it.'], evidence: 'No commands were run.' });
  assert.deepEqual(codes(none.res), ['evidence', 'evidence']);
  assert.match(none.res.problems[0].fix, /Add a citation in backticks .* or the command you ran .*If there is no evidence, it is not a finding/);
  assert.match(none.res.problems[1].fix, /"app\/src\/config\.ts:1" is not in backticks, so it does not count/);

  const ran = run({ findings: ['- [C4 ran] The limit is 3 (`app/src/config.ts:1`).', '- [C5 reproduced] It stops at three (`app/src/config.ts:1`).'], evidence: 'No commands were run.' });
  assert.deepEqual(codes(ran.res), ['command', 'command']);
  assert.match(ran.res.problems[0].message, /Finding 1 \(line 10\) is labelled \[C4 ran\] but names no command/);
  assert.match(ran.res.problems[0].fix, /starting with "\$ ".*lower the label to \[C3 traced\] or below/);

  const hidden = run({ findings: ['- [C4 ran] The test passes (`$ npm test -- -t retry`).'], evidence: 'It passed.' });
  assert.deepEqual(codes(hidden.res), ['command-evidence']);
  assert.match(hidden.res.problems[0].fix, /Under "## Evidence" add the line `\$ npm test -- -t retry`/);

  const command = run({ findings: ['- [C1 stated] A command alone is evidence at any level (`$ git log --all --oneline --grep=retry`).'], evidence: '$ git log --all --oneline --grep=retry\n1a2b3c4 add retry' });
  assert.deepEqual(command.res.problems, []);
});

test('two findings that say the same thing are one too many', () => {
  const { res } = run({ findings: ['- [C2 read] The limit is 3 (`app/src/config.ts:1`).', '- [C3 traced] The limit is 3 (`app/src/config.ts:1`).'], evidence: 'No commands were run.' });
  assert.deepEqual(codes(res), ['finding-twice']);
});

test('an open question needs a default; "None." is fine', () => {
  const { res } = run({ open: '- Should the limit be configurable?\n- Who owns the alert? Default: the platform team.' });
  assert.deepEqual(codes(res), ['default']);
  assert.match(res.problems[0].fix, /End it with "Default: <what you would do if nobody answers>"/);
  assert.deepEqual(run({ open: 'None.' }).res.problems, []);
});

test('a Spike needs "## Follow-up tickets": each ticket with a criterion, none of them untestable; "None: <why>" is allowed', () => {
  const spike = { spike: true, jira: { key: 'ABC-123', type: 'Spike', status: 'In Progress' } };
  assert.deepEqual(requiredSections({ spike: true }).slice(-1), ['Follow-up tickets']);
  const missing = run({}, [app], spike);
  assert.deepEqual(codes(missing.res), ['section-missing']);
  assert.match(missing.res.problems[0].fix, /Add "## Follow-up tickets" after "## Not checked": one "### <title>" per ticket/);

  const good = run({ followUp: '### Make the retry limit configurable\n- GET /api/config returns 200 with the field `retryLimit`\n- A request that failed 4 times is retried at most `retryLimit` times' }, [app], spike);
  assert.deepEqual(good.res.problems, []);

  const bad = run({ followUp: '### Make it better\n- The code should be nicer and more robust\n\n### Write it down' }, [app], spike);
  assert.deepEqual(codes(bad.res), ['ticket-untestable', 'ticket-criteria']);
  assert.match(bad.res.problems[0].message, /The criterion on line \d+ of the follow-up ticket "Make it better" cannot be checked/);
  assert.match(bad.res.problems[0].fix, /a status code, a returned value, a stored row, a printed line/);
  assert.match(bad.res.problems[1].message, /"Write it down" \(line \d+\) has no acceptance criterion/);

  assert.deepEqual(run({ followUp: 'None: the answer needs no change.' }, [app], spike).res.problems, []);
  // not a Spike: the section is optional, and checked when it is there
  assert.deepEqual(codes(run({ followUp: '### Write it down' }).res), ['ticket-criteria']);
});

test('a line that looks like a credential fails the check; a name=value pair with a secret-like name is only a note', () => {
  const key = ['-----BEGIN RSA PRIVATE', 'KEY-----'].join(' ');
  const strong = run({ notChecked: `- The deploy key: ${key}` });
  assert.deepEqual(codes(strong.res), ['secret']);
  assert.match(strong.res.problems[0].message, /Line \d+ of the report looks like a credential \(private-key\)/);
  assert.match(strong.res.problems[0].fix, /Remove the value and say where it is kept instead/);
  const weak = run({ notChecked: '- Whether password = req.body.password is ever logged.' });
  assert.deepEqual(weak.res.problems, []);
  assert.match(weak.res.notes.join('\n'), /pair a secret-like name with a value/);
});

test('the report file must be a plain file of a sane size', () => {
  const inv = investigation('report is a link', [app]);
  fs.writeFileSync(path.join(h.root, 'elsewhere.md'), report());
  fs.symlinkSync(path.join(h.root, 'elsewhere.md'), reportPath(inv.id));
  assert.deepEqual(codes(checkInvestigation(inv)), ['no-report']);
  const big = run(report({ notChecked: '- ' + 'x'.repeat(300 * 1024) }));
  assert.deepEqual(codes(big.res), ['report-size']);
});

test('the repositories must be as they were at the start: an edited file fails with its name; a local change that was already there does not; an untracked new file is a note', () => {
  const repo = appRepo(h, 'changes');
  fs.writeFileSync(path.join(repo, 'NOTES.md'), 'the user\'s own notes\n');
  fs.appendFileSync(path.join(repo, 'package.json'), '\n');
  const findings = ['- [C2 read] The limit is 3 (`changes/src/config.ts:1`).'];
  const inv = investigation('left as found', [repo]);
  assert.deepEqual(inv.repos[0].entries.map((e) => e.path), ['NOTES.md', 'package.json']);
  assert.equal(inv.repos[0].clean, false);
  writeReport(inv.id, report({ findings, evidence: 'No commands were run.' }));
  assert.deepEqual(checkInvestigation(inv).problems, [], 'the local changes of the start are not the investigation\'s');

  fs.writeFileSync(path.join(repo, 'scratch.tmp'), 'left behind\n');
  const withNew = checkInvestigation(inv);
  assert.deepEqual(withNew.problems, []);
  assert.match(withNew.notes.join('\n'), /changes: 1 new file git does not track \(scratch\.tmp\)\. Not a failure/);
  fs.rmSync(path.join(repo, 'scratch.tmp'));

  fs.writeFileSync(path.join(repo, 'src/config.ts'), 'export const RETRY_LIMIT = 4;\n');
  const edited = checkInvestigation(inv);
  assert.deepEqual(codes(edited), ['repo-changed']);
  assert.match(edited.problems[0].message, /changes: 1 file changed since the investigation started: src\/config\.ts\./);
  assert.match(edited.problems[0].fix, /Put the file back exactly as it was .*experiments belong in the scratch folder/);
  git(repo, ['checkout', '--', 'src/config.ts']);
  assert.deepEqual(checkInvestigation(inv).problems, []);

  // the user's own local change, changed again or thrown away
  fs.writeFileSync(path.join(repo, 'NOTES.md'), 'rewritten\n');
  const users = checkInvestigation(inv);
  assert.deepEqual(codes(users), ['repo-changed']);
  assert.match(users.problems[0].fix, /NOTES\.md already had the user's own changes at the start: undo only your edit by hand, never with git restore or checkout/);
  fs.writeFileSync(path.join(repo, 'NOTES.md'), 'the user\'s own notes\n');
  git(repo, ['checkout', '--', 'package.json']);
  assert.match(checkInvestigation(inv).problems[0].message, /1 file changed since the investigation started: package\.json/);
});

test('a deleted file, a new tracked file, a commit and a checkout of another branch are all changes', () => {
  const repo = appRepo(h, 'moves');
  git(repo, ['branch', 'other']);
  const inv = investigation('head stays', [repo]);
  writeReport(inv.id, report({ findings: ['- [C2 read] The limit is 3 (`moves/src/config.ts:1`).'], evidence: 'No commands were run.' }));
  assert.deepEqual(checkInvestigation(inv).problems, []);

  fs.rmSync(path.join(repo, 'test/retry.test.ts'));
  assert.match(checkInvestigation(inv).problems[0].message, /test\/retry\.test\.ts \(deleted\)/);
  git(repo, ['checkout', '--', 'test/retry.test.ts']);

  fs.writeFileSync(path.join(repo, 'added.ts'), 'export {};\n');
  git(repo, ['add', 'added.ts']);
  assert.match(checkInvestigation(inv).problems[0].message, /1 file changed since the investigation started: added\.ts/);
  git(repo, ['commit', '-q', '-m', 'add a file']);
  const committed = checkInvestigation(inv);
  assert.deepEqual(codes(committed), ['repo-changed']);
  assert.match(committed.problems[0].message, /added\.ts\. HEAD moved from [0-9a-f]{10} to [0-9a-f]{10}\./);
  assert.match(committed.problems[0].fix, /If a checkout or a commit did this, go back to [0-9a-f]{10}/);

  // an identical tree on another branch is not a change of any file
  git(repo, ['reset', '-q', '--hard', 'HEAD~1']);
  git(repo, ['checkout', '-q', 'other']);
  assert.deepEqual(checkInvestigation(inv).problems, []);
});

test('a repository that is gone cannot be compared, and the check says so', () => {
  const repo = appRepo(h, 'gone');
  const inv = investigation('repository removed', [repo]);
  writeReport(inv.id, report({ short: 'Inconclusive: the repository was removed.', findings: ['None.'], evidence: 'No commands were run.' }));
  fs.rmSync(repo, { recursive: true, force: true });
  const res = checkInvestigation(inv);
  assert.deepEqual(codes(res), ['repo-state']);
  assert.match(res.problems[0].message, /gone: .* is no longer a git repository, so the harness cannot tell whether it changed/);
});

test('the failing output numbers each problem, prints its fix under it, and ends with the next command', () => {
  const { inv, res } = run({ findings: ['- The limit is 3 (`app/src/config.ts:9`).'], evidence: 'No commands were run.', open: '- Configurable?' });
  const text = renderCheck(inv, res);
  assert.match(text, /^Investigation i-[0-9a-f]{10}: report check FAILED \(3 problems\)\nReport: /);
  assert.match(text, /\n1\. Finding 1 \(line 10\) has no certainty label\.\n   Fix: Start the item with one of /);
  assert.match(text, /\n2\. Finding 1 \(line 10\) cites `app\/src\/config\.ts:9`, but src\/config\.ts has 4 lines; line 9 does not exist\.\n   Fix: /);
  assert.match(text, /\n3\. The open question on line \d+ has no default\.\n   Fix: /);
  assert.match(text, /\nNext: fix these, then run: harness investigate check\n$/);
});
