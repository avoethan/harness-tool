/** The report grammar (src/investigate/report.ts): sections, findings, labels, citations, commands, the short answer. */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { LABELS, citationOf, claimId, commandOf, itemsOf, labelOf, parseReport, reportLines, sectionOf } from '../../../src/investigate/report';
import { report } from './helpers';

test('the five certainty labels are fixed, and a label names its level', () => {
  assert.deepEqual([...LABELS], ['[C1 stated]', '[C2 read]', '[C3 traced]', '[C4 ran]', '[C5 reproduced]']);
  assert.equal(labelOf(4), '[C4 ran]');
});

test('sections are level-2 headings outside code fences; the title line and blank lines above the first one are not text', () => {
  const r = parseReport(report({ evidence: '```\n$ wc -l test/retry.test.ts\n## not a heading\n3 test/retry.test.ts\n```' }));
  assert.deepEqual(r.sections.map((s) => s.name), ['Question', 'Short answer', 'Findings', 'Evidence', 'Open questions', 'Not checked']);
  assert.ok(r.sections.every((s) => s.known));
  assert.equal(r.preamble.length, 0);
  assert.equal(sectionOf(r, 'Question')!.line, 3);
  const odd = parseReport('Some words first.\n\n## question\nQ\n\n## Background\nB\n');
  assert.equal(odd.preamble.length, 1);
  assert.deepEqual(odd.sections.map((s) => [s.name, s.known]), [['Question', true], ['Background', false]]);
});

test('a finding is a top-level list item; it carries its label, its citations and its commands', () => {
  const r = parseReport(report());
  assert.equal(r.findings.length, 3);
  const [a, b, c] = r.findings;
  assert.deepEqual([a.n, a.level, a.line], [1, 2, 10]);
  assert.deepEqual(a.citations, [{ raw: 'app/src/config.ts:1', path: 'app/src/config.ts', from: 1, to: 1 }]);
  assert.deepEqual(b.citations.map((x) => [x.from, x.to]), [[2, 4]]);
  assert.equal(c.level, 4);
  assert.deepEqual(c.commands, ['wc -l test/retry.test.ts']);
  assert.deepEqual(c.citations.map((x) => x.path), ['app/test/retry.test.ts']);
  assert.deepEqual(r.evidenceCommands, ['wc -l test/retry.test.ts']);
});

test('a fenced block inside a finding is code: its backticks are not code spans, a line that starts with "$ " in it is a command, and the paragraphs are kept', () => {
  const lines = reportLines(['- [C4 ran] A fourth failure is not retried:', '', '  ```', '  $ npm test -- -t retry', '  1 failing, see `app/x.ts:9`', '  ```', '', '  It stops after three (`app/test/retry.test.ts:40`).', '- [C2 read] Next.'].join('\n'));
  const [item] = itemsOf(lines);
  assert.equal(item.text, '[C4 ran] A fourth failure is not retried: It stops after three (`app/test/retry.test.ts:40`).');
  assert.equal(item.rich, '[C4 ran] A fourth failure is not retried:\n\n```\n$ npm test -- -t retry\n1 failing, see `app/x.ts:9`\n```\n\nIt stops after three (`app/test/retry.test.ts:40`).');
  assert.equal(item.fencedText, '```\n$ npm test -- -t retry\n1 failing, see `app/x.ts:9`\n```');
  const r = parseReport(report({ findings: [['- [C4 ran] A fourth failure is not retried:', '', '  ```', '  $ npm test -- -t retry', '  1 failing, see `app/x.ts:9`', '  ```', '', '  It stops after three (`app/test/retry.test.ts:40`).'].join('\n')] }));
  assert.deepEqual([r.findings[0].commands, r.findings[0].citations.map((c) => c.raw)], [['npm test -- -t retry'], ['app/test/retry.test.ts:40']]);
  // a finding without a fenced block is bound to the same id as before; with one, the block is part of it
  assert.equal(parseReport(report()).findings[0].id, claimId(parseReport(report()).findings[0].claim));
  assert.notEqual(r.findings[0].id, claimId(r.findings[0].claim));
});

test('continuation lines and nested bullets belong to the item above; numbered items count; a sub-heading ends an item', () => {
  const lines = reportLines(['- [C1 stated] The ticket says so', '  on two lines (`app/a.ts:1`).', '  - a detail', '', '### Later', '1. [C2 read] Second (`app/b.ts:2`).', '* [C3 traced] Third.'].join('\n'));
  const items = itemsOf(lines);
  assert.deepEqual(items.map((i) => i.line), [1, 6, 7]);
  assert.equal(items[0].text, '[C1 stated] The ticket says so on two lines (`app/a.ts:1`). - a detail');
});

test('a label must be one of the five, with the word of its level; anything else is reported as what stands there', () => {
  const r = parseReport(report({ findings: ['- [C2 traced] Mixed (`app/src/config.ts:1`).', '- **[C2 read]** Bold (`app/src/config.ts:1`).', '- [C6 sure] Six (`app/src/config.ts:1`).', '- No label at all (`app/src/config.ts:1`).', '- [c2 read] Lower case (`app/src/config.ts:1`).'] }));
  assert.deepEqual(r.findings.map((f) => f.level), [null, null, null, null, null]);
  assert.deepEqual(r.findings.map((f) => f.badLabel), ['[C2 traced]', '**[C2 read]**', '[C6 sure]', undefined, '[c2 read]']);
});

test('a citation is a whole code span `path:line` or `path:from-to`; a URL, a version and prose are not; a span without a slash is weak', () => {
  assert.deepEqual(citationOf('app/src/x.ts:12'), { raw: 'app/src/x.ts:12', path: 'app/src/x.ts', from: 12, to: 12 });
  assert.deepEqual(citationOf('app\\src\\x.ts:120-130'), { raw: 'app\\src\\x.ts:120-130', path: 'app/src/x.ts', from: 120, to: 130 });
  assert.equal(citationOf('package.json:3')!.weak, true);
  assert.equal(citationOf('localhost:3000')!.weak, true);
  for (const s of ['https://example.test:8080', 'see app/src/x.ts:12', 'app/src/x.ts', '1.2.3:4', 'npm test']) assert.equal(citationOf(s), null, s);
  // a column after the line is read and dropped (editors and compilers print `file:line:col`); a path may hold spaces after its first part
  assert.deepEqual(citationOf('app/src/x.ts:12:3'), { raw: 'app/src/x.ts:12:3', path: 'app/src/x.ts', from: 12, to: 12 });
  assert.deepEqual(citationOf('app/src/My Component.tsx:2'), { raw: 'app/src/My Component.tsx:2', path: 'app/src/My Component.tsx', from: 2, to: 2 });
  assert.equal(commandOf('$ npm test -- -t  retry'), 'npm test -- -t retry');
  assert.equal(commandOf('npm test'), null);
  assert.equal(commandOf('$'), null);
});

test('a path:line outside backticks is not evidence; it is kept only to say so', () => {
  const r = parseReport(report({ findings: ['- [C2 read] See app/src/config.ts:1 for it.'] }));
  assert.deepEqual(r.findings[0].citations, []);
  assert.equal(r.findings[0].bareCitation, 'app/src/config.ts:1');
});

test('the finding id is a hash of its text without the label: a new label keeps it, a new word changes it', () => {
  const one = parseReport(report({ findings: ['- [C4 ran] The limit is 3 (`app/src/config.ts:1`).'] })).findings[0];
  const lower = parseReport(report({ findings: ['- [C2 read]   The limit is 3  (`app/src/config.ts:1`).'] })).findings[0];
  const other = parseReport(report({ findings: ['- [C4 ran] The limit is 4 (`app/src/config.ts:1`).'] })).findings[0];
  assert.match(one.id, /^[0-9a-f]{8}$/);
  assert.equal(one.id, lower.id);
  assert.notEqual(one.id, other.id);
  assert.equal(one.id, claimId('The limit is 3 (`app/src/config.ts:1`).'));
});

test('the commands under Evidence: a line that starts with "$ " in a fence, after a list marker, or in a code span', () => {
  const r = parseReport(report({ evidence: '```\n$ npm test\n3 passing\n```\n- `$ git log --all --oneline -SRETRY_LIMIT`: one commit\n$ wc -l a.txt\nnot $ a command' }));
  assert.deepEqual(r.evidenceCommands, ['npm test', 'git log --all --oneline -SRETRY_LIMIT', 'wc -l a.txt']);
});

test('"Inconclusive" as the short answer is read with what is missing; open questions and follow-up tickets are listed', () => {
  const inc = parseReport(report({ short: 'Inconclusive: the staging logs of the failed run are gone.', findings: ['None.'] }));
  assert.equal(inc.inconclusive, true);
  assert.equal(inc.missing, 'the staging logs of the failed run are gone.');
  assert.equal(inc.findings.length, 0);
  assert.equal(parseReport(report({ short: '**Inconclusive**' })).missing, '');
  assert.equal(parseReport(report()).inconclusive, false);
  const fu = parseReport(report({ followUp: '### Make the limit configurable\n- GET /api/config returns 200 with the field retryLimit\n- A request that failed 4 times is not retried\n\n### Document it\n' }));
  assert.deepEqual(fu.followUps.map((t) => [t.title, t.criteria.length]), [['Make the limit configurable', 2], ['Document it', 0]]);
  assert.equal(fu.openQuestions.length, 1);
});
