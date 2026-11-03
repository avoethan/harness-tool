/**
 * The gate's standards baseline is anchored to the base commit, not to the
 * mutable baseline stored in the check specs. Red-team (Lens C, "baseline
 * games"): an agent that introduces a violation and then re-runs
 * `harness discover` rewrites the stored spec baseline so it absorbs the new
 * violation, which used to make the standards step pass. The gate now derives
 * the baseline from the base-commit content of the changed files, so the new
 * violation still blocks; a genuinely pre-existing violation in a modified
 * file is still excused.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runDiscover } from '../../../src/discover/index';
import { runGate } from '../../../src/gate/index';
import { syntheticWorkspace, tempEnv, writeTree, git } from '../discover/helpers';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { loadLedger as hookLedger } from '../../../src/hooks/standards';
import { main as discoverMain } from '../../../src/commands/discover';
import { rediscoveryStatus } from '../../../src/discover/cadence';
import { capture } from '../commands/capture';

function namingReasons(ev: { steps: Array<{ name: string; status: string; reasons?: string[] }> }): string[] {
  const s = ev.steps.find((x) => x.name === 'standards');
  return (s?.reasons ?? []).filter((r) => r.includes('naming.ts-file-case-kebab'));
}

test('gate standards: a new violation still blocks after a laundering `discover` re-baseline', async () => {
  const env = tempEnv('harness-gate-baseline-');
  try {
    const { alpha } = syntheticWorkspace(env.workspace);
    git(alpha, ['init', '-q', '-b', 'main']);
    git(alpha, ['add', '-A']);
    git(alpha, ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'base']);
    await runDiscover({ root: env.workspace, exec: false });
    const base = git(alpha, ['rev-parse', 'HEAD']).stdout.trim();

    // The agent adds a camelCase file (breaks the kebab-case file-name standard) and commits it.
    writeTree(alpha, { 'src/lib/BadName.ts': 'export const x = 1;\n' });
    git(alpha, ['add', '-A']);
    git(alpha, ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'feat: add helper']);

    const g1 = await runGate({ repo: alpha, base, steps: ['standards'], noCache: true });
    const s1 = g1.evidence.steps.find((x) => x.name === 'standards')!;
    assert.equal(s1.status, 'fail', 'the new camelCase file fails the standards step');
    assert.ok(namingReasons(g1.evidence).length >= 1, 'the kebab-case naming standard is named');

    // Launder: re-run discover with the violation present, so the stored spec
    // baseline now lists BadName.ts as a pre-existing exception.
    await runDiscover({ root: env.workspace, exec: false });
    const spec = JSON.parse(fs.readFileSync(path.join(env.harnessHome, 'ledger', 'checks', 'naming.ts-file-case-kebab.json'), 'utf8'));
    assert.ok(JSON.stringify(spec.baseline ?? []).includes('BadName'), 'the re-discover did absorb BadName into the stored baseline');

    // The gate still fails: its baseline comes from the base commit, where
    // BadName.ts did not exist.
    const g2 = await runGate({ repo: alpha, base, steps: ['standards'], noCache: true });
    const s2 = g2.evidence.steps.find((x) => x.name === 'standards')!;
    assert.equal(s2.status, 'fail', 'the standards step still fails after the laundering re-discover');
    assert.ok(namingReasons(g2.evidence).length >= 1, 'the kebab-case naming standard is still named');
  } finally {
    env.cleanup?.();
  }
});

test('gate standards: a violation already present in a modified file at the base commit is still excused', async () => {
  const env = tempEnv('harness-gate-baseline-pre-');
  try {
    const { alpha } = syntheticWorkspace(env.workspace);
    // A camelCase file exists at the base commit (pre-existing debt).
    writeTree(alpha, { 'src/lib/legacyName.ts': 'export const y = 1;\n' });
    git(alpha, ['init', '-q', '-b', 'main']);
    git(alpha, ['add', '-A']);
    git(alpha, ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'base']);
    await runDiscover({ root: env.workspace, exec: false });
    const base = git(alpha, ['rev-parse', 'HEAD']).stdout.trim();

    // The agent edits that same file (its content changes, but the bad name is pre-existing).
    writeTree(alpha, { 'src/lib/legacyName.ts': 'export const y = 2;\n' });
    git(alpha, ['add', '-A']);
    git(alpha, ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'fix(lib): bump value']);

    const g = await runGate({ repo: alpha, base, steps: ['standards'], noCache: true });
    const s = g.evidence.steps.find((x) => x.name === 'standards')!;
    assert.notEqual(s.status, 'fail', `a pre-existing bad name in a modified file is not newly flagged: ${JSON.stringify(s.reasons)}`);
    assert.equal(namingReasons(g.evidence).length, 0, 'the pre-existing naming violation is not reported as new');
  } finally {
    env.cleanup?.();
  }
});

test('gate standards: a ledger built for another folder than the installed workspace fails the step (defence behind discover\'s root guard)', async () => {
  const env = tempEnv('harness-gate-foreign-');
  try {
    const { alpha } = syntheticWorkspace(env.workspace);
    git(alpha, ['init', '-q', '-b', 'main']);
    git(alpha, ['add', '-A']);
    git(alpha, ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'base']);
    saveConfig(defaultConfig({ workspaceRoot: env.workspace }));
    // an emptied ledger: discovery of an empty folder (the guard refuses this in the command; here it is planted)
    const empty = path.join(env.root, 'empty');
    fs.mkdirSync(empty);
    await runDiscover({ root: empty, exec: false });
    const base = git(alpha, ['rev-parse', 'HEAD']).stdout.trim();
    writeTree(alpha, { 'src/lib/BadName.ts': 'export const x = 1;\n' });
    git(alpha, ['add', '-A']);
    git(alpha, ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'feat: add helper']);
    const g = await runGate({ repo: alpha, base, steps: ['standards'], noCache: true });
    const s = g.evidence.steps.find((x) => x.name === 'standards')!;
    assert.equal(s.status, 'fail');
    assert.deepEqual(s.reasons, [`ledger built for ${empty}; run harness discover`]);
    // the hooks do not inject a foreign ledger's standards either
    assert.equal(hookLedger(), null);
    // the workspace's own ledger passes the check again
    await runDiscover({ root: env.workspace, exec: false });
    const g2 = await runGate({ repo: alpha, base, steps: ['standards'], noCache: true });
    assert.ok(namingReasons(g2.evidence).length >= 1, 'back to the real standards');
    assert.ok(hookLedger()!.records.length > 0);
  } finally {
    env.cleanup?.();
  }
});

test('gate standards: a 0.13 personal install whose machine config kept an earlier root gates against its repository ledger; a foreign ledger there names the remedy that works', async () => {
  const env = tempEnv('harness-gate-personal-');
  try {
    const { alpha } = syntheticWorkspace(env.workspace);
    writeTree(alpha, { '.harness/config.json': JSON.stringify({ version: 1, setting: 'personal', agents: ['claude'] }) + '\n' });
    git(alpha, ['init', '-q', '-b', 'main']);
    git(alpha, ['add', '-A']);
    git(alpha, ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'base']);
    // 0.13: an earlier `harness config set` run from another folder wrote the machine config, and the
    // personal install kept its root while it built the ledger for the repository
    saveConfig(defaultConfig({ workspaceRoot: env.root }));
    await runDiscover({ root: alpha, exec: false });
    const base = git(alpha, ['rev-parse', 'HEAD']).stdout.trim();
    writeTree(alpha, { 'src/lib/BadName.ts': 'export const x = 1;\n' });
    git(alpha, ['add', '-A']);
    git(alpha, ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'feat: add helper']);
    const g = await runGate({ repo: alpha, base, steps: ['standards'], noCache: true });
    const s = g.evidence.steps.find((x) => x.name === 'standards')!;
    assert.ok(!(s.reasons ?? []).some((r) => r.startsWith('ledger built for')), JSON.stringify(s.reasons));
    assert.ok(namingReasons(g.evidence).length >= 1, 'the repository\'s own standards gate the work');
    assert.ok(hookLedger(alpha)!.records.length > 0, 'the hooks in the repository use its ledger');
    assert.equal(hookLedger(env.root), null, 'outside the repository the ledger stays foreign');
    // discovery refreshes the repository's ledger at its own root; another root is refused with the configured one named
    const again = await capture(() => discoverMain(['--root', alpha, '--no-exec', '--quiet']));
    assert.equal(again.code, 0, again.stderr);
    const other = path.join(env.root, 'other');
    fs.mkdirSync(other);
    const refused = await capture(() => discoverMain(['--root', other, '--no-exec', '--quiet']));
    assert.equal(refused.code, 4);
    assert.equal(refused.stderr, `discover: ${other} is not this machine's configured workspace (${env.root} in the harness config); run with that root or change it with harness install --workspace\n`);
    // the rediscovery the cycle asks for names the repository, not the config's stale root
    assert.equal(rediscoveryStatus({ events: [] }).workspaceRoot, alpha);
    // a ledger of another folder: the step fails and names the install that rebuilds this repository's
    const empty = path.join(env.root, 'empty');
    fs.mkdirSync(empty);
    await runDiscover({ root: empty, exec: false });
    const g2 = await runGate({ repo: alpha, base, steps: ['standards'], noCache: true });
    const s2 = g2.evidence.steps.find((x) => x.name === 'standards')!;
    assert.equal(s2.status, 'fail');
    assert.deepEqual(s2.reasons, [`ledger built for ${empty}; run harness install --setting personal in ${alpha}`]);
    const inRepo = await capture(() => discoverMain(['--root', alpha, '--no-exec', '--quiet']));
    assert.equal(inRepo.code, 4);
    assert.equal(inRepo.stderr, `discover: ${alpha} is not this machine's configured workspace (${env.root} in the harness config); for this personal repository run harness install --setting personal in ${alpha}\n`);
  } finally {
    env.cleanup?.();
  }
});
