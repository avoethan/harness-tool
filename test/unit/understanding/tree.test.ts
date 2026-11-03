/**
 * The area tree (src/understanding/tree.ts): stable while nothing changes,
 * uncommitted edits included, regular files only (a committed symlink and a
 * secret-named file are never listed), and the change count: added and
 * removed files always, a modified file only when its cited lines no longer
 * hold, due at max(3, 20%) of the files, names only for a tree without a
 * blob map.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { areaTree, dueAt, staleCites, treeChange, treeRecord } from '../../../src/understanding/tree';
import { git, gitRepo, tempHome } from '../lifecycle/helpers';
import { AREA_FILES } from './helpers';

test('the tree hash is stable, sees uncommitted edits, and keeps regular non-secret files only', () => {
  const h = tempHome('harness-area-tree-');
  try {
    const repo = gitRepo(path.join(h.workspace, 'shop'), { ...AREA_FILES, 'src/billing/.env': 'TOKEN=abc\n', 'src/billing/certs/server.pem': 'x\n' });
    fs.symlinkSync(path.join(h.root, 'outside.json'), path.join(repo, 'src', 'billing', 'link.json'));
    fs.writeFileSync(path.join(h.root, 'outside.json'), '{"token": "never-in-a-bundle-123"}\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'symlink']);
    const a = areaTree(repo, 'src/billing')!;
    const b = areaTree(repo, 'src/billing/')!;
    assert.equal(a.hash, b.hash, 'stable, trailing slash or not');
    assert.deepEqual(a.names, ['src/billing/README.md', 'src/billing/invoice.test.ts', 'src/billing/invoice.ts', 'src/billing/money.ts', 'src/billing/tax.ts']);
    assert.equal(a.count, 5);
    // an uncommitted edit changes the hash; the user's index is untouched
    fs.appendFileSync(path.join(repo, 'src', 'billing', 'tax.ts'), 'export const ROUND = 2;\n');
    const c = areaTree(repo, 'src/billing')!;
    assert.notEqual(c.hash, a.hash);
    assert.equal(git(repo, ['diff', '--cached', '--name-only']).stdout.trim(), '');
    // the record keeps a blob map up to 2000 files
    const rec = treeRecord(a);
    assert.deepEqual(rec.names, a.names);
    assert.equal(rec.map!['src/billing/tax.ts'], a.files['src/billing/tax.ts']);
    assert.equal(areaTree(path.join(h.root, 'nope'), 'src'), null, 'no git: null');
  } finally {
    h.cleanup();
  }
});

test('treeChange: added and removed files count, a modified one only when its cited lines no longer hold; due at max(3, 20%)', () => {
  const h = tempHome('harness-area-change-');
  try {
    const repo = gitRepo(path.join(h.workspace, 'shop'), AREA_FILES);
    const before = treeRecord(areaTree(repo, 'src/billing')!);
    fs.appendFileSync(path.join(repo, 'src', 'billing', 'money.ts'), '// more\n');
    const modified = areaTree(repo, 'src/billing')!;
    assert.equal(treeChange(before, modified).changed, 0, 'a modified file whose citations hold does not count');
    assert.equal(treeChange(before, modified, () => true).changed, 1);
    fs.writeFileSync(path.join(repo, 'src', 'billing', 'refund.ts'), 'export const r = 1;\n');
    fs.rmSync(path.join(repo, 'src', 'billing', 'README.md'));
    const moved = treeChange(before, areaTree(repo, 'src/billing')!);
    assert.deepEqual({ changed: moved.changed, added: moved.added, removed: moved.removed, due: moved.due, of: moved.of }, { changed: 2, added: ['src/billing/refund.ts'], removed: ['src/billing/README.md'], due: false, of: 5 });
    assert.equal(moved.ratio, 0.4);
    fs.writeFileSync(path.join(repo, 'src', 'billing', 'credit.ts'), 'export const c = 1;\n');
    assert.equal(treeChange(before, areaTree(repo, 'src/billing')!).due, true, 'three of five files: due');
    assert.equal(dueAt(5), 3);
    assert.equal(dueAt(40), 8);
    // no blob map: names only, content drift unknown
    const noMap = treeChange({ ...before, map: null }, areaTree(repo, 'src/billing')!, () => true);
    assert.equal(noMap.contentKnown, false);
    assert.deepEqual(noMap.modified, []);
    assert.equal(noMap.changed, 3);
  } finally {
    h.cleanup();
  }
});

test('staleCites: a cited line past the end of its file now', () => {
  const h = tempHome('harness-area-stale-');
  try {
    const repo = gitRepo(path.join(h.workspace, 'shop'), AREA_FILES);
    const note = { purpose: { text: 'x', cites: ['src/billing/invoice.ts:20'] }, conventions: [{ statement: 'y', cites: ['src/billing/money.ts'] }], traps: [] };
    assert.equal(staleCites(note, repo)('src/billing/invoice.ts'), false);
    fs.writeFileSync(path.join(repo, 'src', 'billing', 'invoice.ts'), 'export {};\n');
    assert.equal(staleCites(note, repo)('src/billing/invoice.ts'), true);
    assert.equal(staleCites(note, repo)('src/billing/money.ts'), false, 'a cite without a line never goes stale');
  } finally {
    h.cleanup();
  }
});
