/**
 * F21/F25: the agent answers every judgment bundle without a permission
 * prompt. It reads the bundle under <harnessHome>/judgment/<id>/ (a read
 * rule the install renders) and writes its answer at
 * <inbox>/answers/<id>.json (the pre-approved inbox), which every kind's
 * prompt names through the one helper, answerAt.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { answerAt, answerPath, bundleDir, mintId, writeBundle } from '../../../src/judgment';
import { evaluate } from '../../../src/guard';
import { buildPermissions } from '../../../src/guard/permissions';

function withHome<T>(fn: (hh: string, root: string) => T): T {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-jans-')));
  const hh = path.join(root, '.harness');
  const saved = { HARNESS_HOME: process.env.HARNESS_HOME, HARNESS_USER_HOME: process.env.HARNESS_USER_HOME, HARNESS_NO_INSTRUMENT: process.env.HARNESS_NO_INSTRUMENT };
  process.env.HARNESS_HOME = hh;
  process.env.HARNESS_USER_HOME = root;
  process.env.HARNESS_NO_INSTRUMENT = '1';
  try {
    return fn(hh, root);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('the answer path is <inbox>/answers/<id>.json, and writing a bundle creates the answers folder', () => {
  withHome((hh, root) => {
    const id = mintId('area', 'seed', new Date('2026-10-29T10:00:00Z'));
    assert.equal(answerPath(id), path.join(root, '.harness-inbox', 'answers', `${id}.json`));
    assert.throws(() => answerPath('../x'), /not a judgment bundle id/);
    assert.match(answerAt(id), new RegExp(`at ${answerPath(id).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')} `));
    assert.doesNotMatch(answerAt(id), /temp folder|scratch folder/);
    writeBundle('area', id, { repo: { name: 'r' } }, `# p\n\n${answerAt(id)}:\n`);
    assert.ok(fs.statSync(path.dirname(answerPath(id))).isDirectory(), 'answers folder exists');
    assert.ok(fs.readFileSync(path.join(bundleDir(id), 'prompt.md'), 'utf8').includes(answerPath(id)));
    assert.ok(!answerPath(id).startsWith(hh + path.sep), 'the answer is outside the protected harness home');
  });
});

test('every kind\'s prompt names the answer path through answerAt, not the temp folder', () => {
  const src = path.resolve(__dirname, '../../../../src');
  const files = ['discover/judgment.ts', 'assess/judgment.ts', 'learn/judgment.ts', 'learn/review.ts', 'learn/retro.ts', 'jira/digest.ts', 'understanding/bundle.ts'];
  const want: Record<string, number> = { 'jira/digest.ts': 4 };
  for (const f of files) {
    const text = fs.readFileSync(path.join(src, f), 'utf8');
    const uses = text.match(/\$\{answerAt\(/g)?.length ?? 0;
    assert.equal(uses, want[f] ?? 1, `${f}: answerAt in each prompt`);
    assert.doesNotMatch(text, /system temp folder|Write (your answer as )?(one|ONE) JSON file outside every repository/, `${f}: no other answer location`);
  }
});

test('the guard lets the agent read a bundle and write its answer; writes into the judgment folder stay denied', () => {
  withHome((hh, root) => {
    const id = 'ua20261029-a1b2c3';
    const base = { agent: 'claude' as const, setting: 'team' as const, env: {}, config: { db: { allowlist: [] }, mcp: { allowedServers: {} } }, protectedRoots: [hh], cwd: path.join(root, 'repo'), userHome: root };
    const read = evaluate({ ...base, toolName: 'Read', toolInput: { file_path: path.join(bundleDir(id), 'prompt.md') } });
    assert.equal(read.decision, 'allow', read.reason);
    const write = evaluate({ ...base, toolName: 'Write', toolInput: { file_path: answerPath(id), content: '{}' } });
    assert.equal(write.decision, 'allow', write.reason);
    const into = evaluate({ ...base, toolName: 'Write', toolInput: { file_path: path.join(bundleDir(id), 'result.json'), content: '{}' } });
    assert.equal(into.decision, 'deny');
  });
});

test('Claude and Devin pre-approve reading the judgment folder (read only); the inbox stays read-write', () => {
  const p = buildPermissions({ setting: 'team', protectedRoots: ['/home/u/.harness'], judgmentDir: '/home/u/.harness/judgment', inboxDir: '/home/u/.harness-inbox' });
  assert.ok(p.claude.allow.includes('Read(//home/u/.harness/judgment/**)'), p.claude.allow.join(', '));
  assert.ok(p.devin.allow.includes('Read(/home/u/.harness/judgment/**)'), p.devin.allow.join(', '));
  assert.ok(!p.claude.allow.some((r) => /^(Edit|Write)\(.*judgment/.test(r)), 'no write rule for the judgment folder');
  assert.ok(!p.devin.allow.some((r) => /^Write\(.*judgment/.test(r)), 'no Devin write rule for the judgment folder');
  assert.ok(p.claude.allow.includes('Write(//home/u/.harness-inbox/**)'));
});
