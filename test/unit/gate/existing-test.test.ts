/**
 * The gate's side of `harness correct <AC> --existing-test`, of a test script that hides its runner, and
 * of a monorepo whose root script cannot select a test by name.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { Criterion } from '../../../src/types';
import { buildContext } from '../../../src/gate/context';
import { acceptanceOutcome, effectiveRunner, testScriptFor } from '../../../src/gate/tests';
import { scriptCommand } from '../../../src/gate/scripts';
import { loadBrief } from '../../../src/intake/brief';
import { main as gateMain } from '../../../src/commands/gate';
import { capture } from '../commands/capture';
import { demoRepo, gitRepo, put, tempHome, writeBrief, type TempHome } from './helpers';

let h: TempHome;
let n = 0;
before(() => {
  h = tempHome('harness-gate-existing-');
});
after(() => h.cleanup());

const linked = (name = 'adds', file = 'test/add.test.js'): Criterion => ({
  id: 'AC1',
  text: 'add adds two numbers',
  kind: 'unit',
  check: { kind: 'unit', description: 'Existing test', redFirst: false, greenAtBase: true, greenAtBaseReason: 'an existing test already proves it (the behaviour exists)', existingTest: { file, name } },
});

test('a linked existing test passes the acceptance step by its own name, with no test named after the criterion', async () => {
  const r = demoRepo(path.join(h.workspace, `e${++n}`));
  const task = `t-ex-${n}`;
  writeBrief(r, task, [linked()]);
  const ctx = buildContext({ repo: r });
  const o = acceptanceOutcome(ctx, ctx.criteria[0]);
  assert.equal(o.status, 'pass', JSON.stringify(o));
  assert.match(o.reasons[0], /test\/add\.test\.js: 1 test\(s\) named "adds" passed; unchanged since [0-9a-f]{10} \(an existing test already proves it/);
  // prove-red runs it at the base commit by its own name and expects it green
  const out = await capture(() => gateMain(['prove-red', '--repo', r]));
  assert.equal(out.code, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /BASE\s+AC1\s+passes at the base commit/);
  const c = loadBrief(task)!.criteria[0];
  assert.equal(c.check?.redProof?.result, 'green');
  assert.deepEqual(c.check?.existingTest, { file: 'test/add.test.js', name: 'adds' }, 'the link survives prove-red');
});

test('a linked test that changed, is new, is gone or lost its name fails with what to do', () => {
  // changed since the base
  let r = demoRepo(path.join(h.workspace, `e${++n}`));
  writeBrief(r, `t-ex-${n}`, [linked()]);
  put(r, 'test/add.test.js', "const { test } = require('node:test');\ntest('adds', () => {});\n");
  let ctx = buildContext({ repo: r });
  let o = acceptanceOutcome(ctx, ctx.criteria[0]);
  assert.equal(o.status, 'fail');
  assert.match(o.reasons.join('\n'), /test\/add\.test\.js changed since the base commit .*a linked existing test must stay as it was.*harness correct AC1 --clear/);

  // written during the ticket
  r = demoRepo(path.join(h.workspace, `e${++n}`));
  writeBrief(r, `t-ex-${n}`, [linked('is new', 'test/new.test.js')]);
  put(r, 'test/new.test.js', "const { test } = require('node:test');\ntest('is new', () => {});\n");
  ctx = buildContext({ repo: r });
  o = acceptanceOutcome(ctx, ctx.criteria[0]);
  assert.equal(o.status, 'fail');
  assert.match(o.reasons.join('\n'), /test\/new\.test\.js is not in the base commit/);

  // the name is not in the file
  r = demoRepo(path.join(h.workspace, `e${++n}`));
  writeBrief(r, `t-ex-${n}`, [linked('multiplies')]);
  ctx = buildContext({ repo: r });
  o = acceptanceOutcome(ctx, ctx.criteria[0]);
  assert.equal(o.status, 'fail');
  assert.match(o.reasons.join('\n'), /has no test named "multiplies"/);
});

test('a linked test that fails now fails the step', () => {
  const r = demoRepo(path.join(h.workspace, `e${++n}`));
  writeBrief(r, `t-ex-${n}`, [linked()]);
  put(r, 'src/add.js', 'exports.add = (a, b) => a - b;\n');
  const ctx = buildContext({ repo: r });
  const o = acceptanceOutcome(ctx, ctx.criteria[0]);
  assert.equal(o.status, 'fail');
  assert.match(o.reasons[0], /AC1: the linked existing test fails/);
});

test('a script that hides its runner: the config file, the package.json block or the only runner installed names it', () => {
  const mk = (pkg: Record<string, unknown>, files: Record<string, string> = {}) => {
    const r = gitRepo(path.join(h.workspace, `e${++n}`), { 'package.json': JSON.stringify({ name: 'x', ...pkg }), 'scripts/test.js': 'process.exit(0);\n', ...files });
    const ctx = buildContext({ repo: r });
    const s = scriptCommand(ctx, 'test');
    assert.ok(s.ok, JSON.stringify(s));
    return s.ok ? effectiveRunner(ctx, s.cmd) : { runner: 'unknown', note: '' };
  };
  assert.deepEqual(mk({ scripts: { test: 'node scripts/test.js' } }, { '.mocharc.json': '{}' }), { runner: 'mocha', note: ' (runner mocha, read from .mocharc.json)', inferred: true });
  assert.deepEqual(mk({ scripts: { test: 'node scripts/test.js' }, jest: { testEnvironment: 'node' } }), { runner: 'jest', note: ' (runner jest, read from the "jest" block in package.json)', inferred: true });
  assert.equal(mk({ scripts: { test: 'node scripts/test.js' }, devDependencies: { vitest: '^1' } }).runner, 'vitest');
  assert.equal(mk({ scripts: { test: 'node scripts/test.js' } }).runner, 'unknown');
  // the script's own word still wins
  assert.deepEqual(mk({ scripts: { test: 'node --test' } }, { '.mocharc.json': '{}' }), { runner: 'node', note: '' });
});

test('a monorepo whose root script cannot select a test by name: the acceptance test runs with the script of the package that holds it', () => {
  const r = gitRepo(path.join(h.workspace, `e${++n}`), {
    'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'], scripts: { test: 'npm run test --workspaces' } }),
    'packages/api/package.json': JSON.stringify({ name: 'api', scripts: { test: 'node --test' } }),
    'packages/api/src/add.js': 'exports.add = (a, b) => a + b;\n',
    'packages/api/test/add.test.js': "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { add } = require('../src/add');\ntest('AC1: add adds', () => assert.equal(add(1, 2), 3));\n",
  });
  const ac: Criterion = { id: 'AC1', text: 'add adds', kind: 'unit', check: { kind: 'unit', description: 'Unit test named "AC1: ..."', redFirst: false, greenAtBase: true, greenAtBaseReason: 'characterisation' } };
  writeBrief(r, `t-ex-${n}`, [ac]);
  const ctx = buildContext({ repo: r });
  const s = testScriptFor(ctx, ['packages/api/test/add.test.js']);
  assert.ok(s.ok);
  assert.equal(s.ok && path.relative(r, s.cmd.cwd).split(path.sep).join('/'), 'packages/api');
  const o = acceptanceOutcome(ctx, ctx.criteria[0]);
  assert.equal(o.status, 'pass', JSON.stringify(o));
  // a repository whose own script can select by name keeps using it
  const single = demoRepo(path.join(h.workspace, `e${++n}`));
  const sctx = buildContext({ repo: single });
  const root = testScriptFor(sctx, ['test/add.test.js']);
  assert.equal(root.ok && root.cmd.cwd, single);
});

test('review C4: a root script that only fans out is not given the root\'s runner; the package that holds the test runs it', () => {
  const r = gitRepo(path.join(h.workspace, `e${++n}`), {
    'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'], scripts: { test: 'npm run test --workspaces' }, devDependencies: { jest: '^29' } }),
    'packages/api/package.json': JSON.stringify({ name: 'api', scripts: { test: 'node --test' } }),
    'packages/api/src/add.js': 'exports.add = (a, b) => a + b;\n',
    'packages/api/test/add.test.js': "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { add } = require('../src/add');\ntest('AC1: add adds', () => assert.equal(add(1, 2), 3));\n",
  });
  const ac: Criterion = { id: 'AC1', text: 'add adds', kind: 'unit', check: { kind: 'unit', description: 'Unit test named "AC1: ..."', redFirst: false, greenAtBase: true, greenAtBaseReason: 'characterisation' } };
  writeBrief(r, `t-ex-${n}`, [ac]);
  const ctx = buildContext({ repo: r });
  const root = scriptCommand(ctx, 'test');
  assert.ok(root.ok);
  assert.deepEqual(root.ok && effectiveRunner(ctx, root.cmd), { runner: 'unknown', note: ' (the test script only runs the packages of the workspace)' });
  const o = acceptanceOutcome(ctx, ctx.criteria[0]);
  assert.equal(o.status, 'pass', JSON.stringify(o));
});

test('review C4: a wrapper script that does not pass the test name on is an error, never a result (it would run the whole suite)', async () => {
  // the wrapper runs every test and ignores its arguments; mocha is only a dependency, so the runner is a guess
  const r = gitRepo(path.join(h.workspace, `e${++n}`), {
    'package.json': JSON.stringify({ name: 'wrapped', scripts: { test: 'node scripts/test.js' }, devDependencies: { mocha: '^10' } }),
    'scripts/test.js': "const r = require('node:child_process').spawnSync(process.execPath, ['--test', 'test/'], { stdio: 'inherit' });\nprocess.exit(r.status);\n",
    'src/add.js': 'exports.add = (a, b) => a + b;\n',
    'test/add.test.js': "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { add } = require('../src/add');\ntest('AC2: add adds', () => assert.equal(add(1, 2), 3));\n",
  });
  const ac1: Criterion = { id: 'AC1', text: 'mul multiplies', kind: 'unit', check: { kind: 'unit', description: 'Unit test named "AC1: ..."', redFirst: true } };
  const ac2: Criterion = { id: 'AC2', text: 'add adds', kind: 'unit', check: { kind: 'unit', description: 'Unit test named "AC2: ..."', redFirst: true } };
  const task = `t-ex-${n}`;
  writeBrief(r, task, [ac1, ac2]);
  // AC1's test fails at the base (mul does not exist); AC2's test passes there. Run blind, both would read "red".
  put(r, 'test/mul.test.js', "const { test } = require('node:test');\nconst assert = require('node:assert');\ntest('AC1: mul multiplies', () => assert.equal(require('../src/mul').mul(2, 3), 6));\n");
  put(r, 'test/add.test.js', "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { add } = require('../src/add');\ntest('AC2: add adds', () => assert.equal(add(1, 2), 3));\n// touched\n");
  const out = await capture(() => gateMain(['prove-red', '--repo', r, '--json']));
  const res = JSON.parse(out.stdout).results as Array<{ criterion: string; proof: { result: string }; detail: string }>;
  assert.deepEqual(res.map((x) => [x.criterion, x.proof.result]), [['AC1', 'error'], ['AC2', 'error']]);
  assert.match(res[1].detail, /the test script did not pass the test name on to mocha.*make the script forward its arguments, or name the runner in the script/);
  const ctx = buildContext({ repo: r });
  const o = acceptanceOutcome(ctx, ctx.criteria[1]);
  assert.equal(o.status, 'fail');
  assert.match(o.reasons.join('\n'), /did not pass the test name on to mocha/);
});
