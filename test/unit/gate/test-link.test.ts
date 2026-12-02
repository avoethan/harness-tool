/**
 * Tests keep descriptive names of their own: no ticket key or criterion id goes into the repository. The test written
 * for a criterion is linked with `harness gate link <AC> --file <f> --name <n>`; the link lives in the brief, and the
 * gate runs the linked test by its name.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { Criterion } from '../../../src/types';
import { buildContext } from '../../../src/gate/context';
import { acceptanceOutcome } from '../../../src/gate/tests';
import { loadBrief, linkTest } from '../../../src/intake/brief';
import { main as gateMain } from '../../../src/commands/gate';
import { capture } from '../commands/capture';
import { demoRepo, put, tempHome, writeBrief, type TempHome } from './helpers';

let h: TempHome;
let n = 0;
before(() => {
  h = tempHome('harness-gate-link-');
});
after(() => h.cleanup());

const AC1: Criterion = { id: 'AC1', text: 'mul multiplies two numbers', kind: 'unit', check: { kind: 'unit', description: 'Unit test for "mul multiplies two numbers"', redFirst: true } };
const MUL_TEST = "const { test } = require('node:test');\nconst assert = require('node:assert');\ntest('mul multiplies two numbers', () => {\n  const { mul } = require('../src/mul');\n  assert.equal(mul(2, 3), 6);\n});\n";

test('a descriptively named test, linked to its criterion, is proven red and then passes the acceptance step', async () => {
  const r = demoRepo(path.join(h.workspace, `l${++n}`));
  const task = `t-link-${n}`;
  writeBrief(r, task, [AC1]);
  put(r, 'test/mul.test.js', MUL_TEST);

  // not linked yet: prove-red says how to link it
  const before = await capture(() => gateMain(['prove-red', '--repo', r]));
  assert.equal(before.code, 1);
  assert.match(before.stdout, /no test is linked to AC1: link the test you wrote with harness gate link AC1 --file <test file> --name "<test name>"/);

  // the link is checked: a real test file, holding that name
  assert.equal((await capture(() => gateMain(['link', 'AC1', '--repo', r, '--file', 'test/nope.test.js', '--name', 'x']))).code, 2);
  assert.equal((await capture(() => gateMain(['link', 'AC1', '--repo', r, '--file', 'src/add.js', '--name', 'add']))).code, 2);
  const wrongName = await capture(() => gateMain(['link', 'AC1', '--repo', r, '--file', 'test/mul.test.js', '--name', 'divides']));
  assert.equal(wrongName.code, 2);
  assert.match(wrongName.stderr, /holds no test named "divides"/);
  assert.equal((await capture(() => gateMain(['link', 'AC9', '--repo', r, '--file', 'test/mul.test.js', '--name', 'mul multiplies']))).code, 2);

  const linked = await capture(() => gateMain(['link', 'AC1', '--repo', r, '--file', 'test/mul.test.js', '--name', 'mul multiplies two numbers']));
  assert.equal(linked.code, 0, linked.stderr);
  assert.match(linked.stdout, /Linked "mul multiplies two numbers" in test\/mul\.test\.js to AC1\./);
  assert.deepEqual(loadBrief(task)!.testLinks, { AC1: [{ file: 'test/mul.test.js', name: 'mul multiplies two numbers' }] });

  // red at the base commit (mul does not exist there), by its own name
  const red = await capture(() => gateMain(['prove-red', '--repo', r]));
  assert.equal(red.code, 0, red.stdout + red.stderr);
  assert.match(red.stdout, /RED\s+AC1\s+fails at the base commit/);

  // implement: the linked test passes now
  put(r, 'src/mul.js', 'exports.mul = (a, b) => a * b;\n');
  const ctx = buildContext({ repo: r });
  const o = acceptanceOutcome(ctx, ctx.criteria[0]);
  assert.equal(o.status, 'pass', JSON.stringify(o));
  assert.match(o.reasons[0], /the test "mul multiplies two numbers" in test\/mul\.test\.js passed|1 test\(s\) "mul multiplies two numbers" in test\/mul\.test\.js passed/);
  // nothing in the repository names the criterion
  assert.doesNotMatch(MUL_TEST, /AC1/);
});

test('a linked test that is in a file the ticket did not change is not a test written for it; renaming the test breaks the link', () => {
  const r = demoRepo(path.join(h.workspace, `l${++n}`));
  const task = `t-link-${n}`;
  const b = writeBrief(r, task, [{ ...AC1, check: { ...AC1.check!, redFirst: false, greenAtBase: true, greenAtBaseReason: 'characterisation' } }]);
  // `adds` is in test/add.test.js at the base commit and unchanged
  const linked = linkTest(b, 'AC1', { file: 'test/add.test.js', name: 'adds' }, { config: { repos: [] }, noScout: true });
  assert.deepEqual(linked.testLinks?.AC1, [{ file: 'test/add.test.js', name: 'adds' }]);
  const ctx = buildContext({ repo: r });
  const crit: Criterion = { ...ctx.criteria[0], check: { ...ctx.criteria[0].check!, tests: [{ file: 'test/add.test.js', name: 'adds' }] } };
  const o = acceptanceOutcome(ctx, crit);
  assert.equal(o.status, 'fail');
  assert.match(o.reasons.join('\n'), /test\/add\.test\.js is not changed by this ticket.*harness correct AC1 --existing-test test\/add\.test\.js --test-name "adds"/);
  // the linked name is gone from the file
  put(r, 'test/mul.test.js', MUL_TEST.replace('mul multiplies two numbers', 'multiplies'));
  const ctx2 = buildContext({ repo: r });
  const crit2: Criterion = { ...ctx2.criteria[0], check: { ...ctx2.criteria[0].check!, tests: [{ file: 'test/mul.test.js', name: 'mul multiplies two numbers' }] } };
  assert.match(acceptanceOutcome(ctx2, crit2).reasons.join('\n'), /no longer holds a test named "mul multiplies two numbers"/);
});

test('the link survives a rebuild of the brief, and the brief tells the agent to link instead of putting the id in the name', () => {
  const r = demoRepo(path.join(h.workspace, `l${++n}`));
  const b = writeBrief(r, `t-link-${n}`, [AC1]);
  const linked = linkTest(b, 'AC1', { file: 'test/mul.test.js', name: 'mul multiplies two numbers' }, { config: { repos: [] }, noScout: true });
  void linked;
  const { buildBrief } = require('../../../src/intake/brief') as typeof import('../../../src/intake/brief');
  const fresh = buildBrief('Title: Mul\nAcceptance Criteria:\n1. The mul function multiplies two numbers.\n', { config: { repos: [] }, noScout: true });
  assert.match(fresh.criteria[0].check!.description, /Unit test for "The mul function multiplies two numbers\."/);
  assert.match(fresh.criteria[0].check!.description, /link it: harness gate link AC1 --file <test file> --name "<test name>"/);
  assert.doesNotMatch(fresh.criteria[0].check!.description, /named "AC1/);
  const relinked = linkTest(fresh, 'AC1', { file: 'test/mul.test.js', name: 'mul multiplies two numbers' }, { config: { repos: [] }, noScout: true });
  assert.deepEqual(relinked.criteria[0].check!.tests, [{ file: 'test/mul.test.js', name: 'mul multiplies two numbers' }]);
  assert.match(relinked.criteria[0].check!.description, /linked test: "mul multiplies two numbers" in test\/mul\.test\.js/);
  // an answer or a correction rebuilds the brief: the link stays
  const { reassemble } = require('../../../src/intake/brief') as typeof import('../../../src/intake/brief');
  assert.deepEqual(reassemble(relinked, { config: { repos: [] }, noScout: true }).criteria[0].check!.tests, [{ file: 'test/mul.test.js', name: 'mul multiplies two numbers' }]);
});
