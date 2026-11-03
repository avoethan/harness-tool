/**
 * The per-repository tool-result cache: a second discovery of an unchanged
 * repository reuses its declared/effective settings, history and graph (the
 * result lists it, the command says so); a commit, an uncommitted change, a
 * new untracked file, `--fresh`, another exec mode or an old entry run the
 * tools again; the ledger of a run with reuse equals the ledger of a fresh
 * run; the cache lives under the ledger folder, never in a repository.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runDiscover } from '../../../src/discover/index';
import { loadRepoCache, repoCachePath, repoFingerprint, saveRepoCache } from '../../../src/discover/repocache';
import { main as discoverMain } from '../../../src/commands/discover';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { capture } from '../commands/capture';
import { syntheticWorkspace, tempEnv, writeTree, git } from './helpers';

function commitAll(dir: string, msg: string): void {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', msg]);
}

test('tool results are reused for a repository whose git state did not change, and recomputed after a commit, a working-tree change, an untracked file, --fresh or another exec mode; the ledger is the same either way', async () => {
  const env = tempEnv('harness-repocache-');
  try {
    const { alpha, beta } = syntheticWorkspace(env.workspace);
    for (const d of [alpha, beta]) {
      git(d, ['init', '-q', '-b', 'main']);
      commitAll(d, 'base');
    }
    saveConfig(defaultConfig({ setting: 'team', workspaceRoot: env.workspace }));
    const first = await runDiscover({ root: env.workspace, exec: false });
    assert.deepEqual(first.reused, []);
    const ids = first.ws.repos.map((r) => r.repo.id);
    for (const id of ids) assert.ok(fs.existsSync(repoCachePath(id)), `cache written for ${id}`);
    assert.ok(repoCachePath(ids[0]).startsWith(path.join(env.harnessHome, 'ledger', 'cache')), 'the cache lives under the ledger folder');
    assert.ok(!fs.existsSync(path.join(alpha, '.harness')), 'nothing in the repository');
    const ledger1 = JSON.stringify(first.ledger.records.map((r) => [r.id, r.tier, r.scope]));

    const second = await runDiscover({ root: env.workspace, exec: false });
    assert.deepEqual(second.reused.sort(), [...ids].sort(), 'both repositories unchanged: reused');
    assert.equal(JSON.stringify(second.ledger.records.map((r) => [r.id, r.tier, r.scope])), ledger1, 'the ledger does not depend on the reuse');
    assert.deepEqual([...second.histories.values()].map((h) => h.stats.total), [...first.histories.values()].map((h) => h.stats.total));

    // alpha commits: only beta is reused
    writeTree(alpha, { 'src/lib/extra.ts': 'export const extra = 1;\n' });
    commitAll(alpha, 'feat: extra');
    const third = await runDiscover({ root: env.workspace, exec: false });
    const alphaId = first.ws.repos.find((r) => r.repo.path === alpha)!.repo.id;
    const betaId = first.ws.repos.find((r) => r.repo.path === beta)!.repo.id;
    assert.deepEqual(third.reused, [betaId]);
    assert.equal(third.histories.get(alphaId)!.stats.total, first.histories.get(alphaId)!.stats.total + 1, 'the new commit is in the recomputed history');

    // an uncommitted change and an untracked file each change the fingerprint
    const fp0 = repoFingerprint(beta)!;
    fs.appendFileSync(path.join(beta, 'CONTRIBUTING.md'), '\nMore.\n');
    const fp1 = repoFingerprint(beta)!;
    assert.notEqual(fp1, fp0);
    fs.writeFileSync(path.join(beta, 'notes.txt'), 'private\n');
    const fp2 = repoFingerprint(beta)!;
    assert.notEqual(fp2, fp1);
    const fourth = await runDiscover({ root: env.workspace, exec: false });
    assert.deepEqual(fourth.reused, [alphaId]);
    // and the same dirty state again is a hit (the user's local notes do not defeat the cache)
    const fifth = await runDiscover({ root: env.workspace, exec: false });
    assert.deepEqual(fifth.reused.sort(), [alphaId, betaId].sort());

    // a second edit to an already-modified file changes the state (paths alone would not)
    const fpA = repoFingerprint(beta)!;
    fs.appendFileSync(path.join(beta, 'CONTRIBUTING.md'), 'Even more.\n');
    assert.notEqual(repoFingerprint(beta), fpA, 'the content of a tracked change is part of the state');
    fs.appendFileSync(path.join(beta, 'notes.txt'), 'more private\n');
    assert.notEqual(repoFingerprint(beta), fpA, 'the content of an untracked file is part of the state');
    // a run limited by --max-files reads and writes no cache (its inventory is truncated)
    fs.rmSync(path.join(env.harnessHome, 'ledger', 'cache'), { recursive: true, force: true });
    const limited = await runDiscover({ root: env.workspace, exec: false, maxFiles: 3 });
    assert.deepEqual(limited.reused, []);
    assert.equal(fs.existsSync(path.join(env.harnessHome, 'ledger', 'cache')), false, 'no cache from a truncated run');
    // --fresh and another exec mode run the tools again
    const fresh = await runDiscover({ root: env.workspace, exec: false, fresh: true });
    assert.deepEqual(fresh.reused, []);
    assert.equal(loadRepoCache(alphaId, env.workspace, repoFingerprint(alpha)!, true), null, 'an exec:false entry does not serve an exec:true run');
    // an old entry is not used
    const fp = repoFingerprint(alpha)!;
    saveRepoCache(alphaId, env.workspace, fp, false, loadRepoCache(alphaId, env.workspace, fp, false)!, new Date(Date.now() - 8 * 86_400_000));
    assert.equal(loadRepoCache(alphaId, env.workspace, fp, false), null);
    // the command names the reuse
    await runDiscover({ root: env.workspace, exec: false });
    const out = await capture(() => discoverMain(['--root', env.workspace, '--no-exec']));
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /2 of 2 repositories unchanged since the last discovery: their eslint\/tsc, dependency-cruiser, knip and git-log results were reused \(harness discover --fresh runs them again\)/);
    // --fresh is a flag: a root after it is still the root
    const freshOut = await capture(() => discoverMain(['--fresh', env.workspace, '--no-exec']));
    assert.equal(freshOut.code, 0, freshOut.stderr);
    assert.doesNotMatch(freshOut.stdout, /unchanged since the last discovery/);
    // a folder that is not a git repository, or a folder inside one, has no fingerprint and is never cached
    assert.equal(repoFingerprint(path.join(env.root, 'home')), null);
    assert.equal(repoFingerprint(path.join(alpha, 'src')), null);
  } finally {
    env.cleanup();
  }
});
