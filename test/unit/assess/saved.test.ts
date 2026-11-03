/**
 * The saved assessment with the agent's judgment (src/assess/saved.ts): the
 * import stamps assess.json, pickAssess reuses it while the workspace,
 * setting, agents, includes and the agent files no manifest owns are the
 * same and it is at most 30 days old, and names why otherwise. `--out` is
 * refused inside a repository or a protected root.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../../../src/commands/assess';
import { filesFingerprint, pickAssess } from '../../../src/assess/saved';
import { saveManifest, emptyManifest, manifestPathFor } from '../../../src/lifecycle/manifest';
import { sha256 } from '../../../src/lib/hash';
import { capture } from '../commands/capture';
import { assess, git, sandbox, write, type Sandbox } from './helpers';
import type { AssessReport } from '../../../src/types';
import type { Bundle } from '../../../src/assess/judgment';

function readJson<T>(p: string): T {
  return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
}

/** assess --judgment, a one-item answer, assess --import-judgment: the stamped report. */
async function importOne(sb: Sandbox): Promise<{ id: string; report: AssessReport }> {
  const res = await capture(() => main(['--workspace', sb.ws, '--judgment']));
  assert.equal(res.code, 0, res.stderr);
  const id = /Judgment bundle ([a-f0-9]{12})/.exec(res.stdout)![1];
  const dir = path.join(sb.harnessHome, 'judgment', id);
  const gap = readJson<Bundle>(path.join(dir, 'bundle.json')).items.find((x) => x.kind === 'verification-gap')!;
  write(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundleId: id, items: [{ id: gap.id, decision: 'finding', check: 'J3', severity: 'info', message: 'Tests run in CI only on push.' }] }));
  const imp = await capture(() => main(['--import-judgment', id]));
  assert.equal(imp.code, 0, imp.stderr);
  return { id, report: readJson<AssessReport>(path.join(sb.harnessHome, 'assess', 'assess.json')) };
}

test('the import stamps the report; a fresh report of the same setup reuses it', async () => {
  const sb = sandbox({ fixture: 'workspace', home: 'home' });
  try {
    const { id, report } = await importOne(sb);
    assert.ok(report.judgment, 'stamped');
    assert.equal(report.judgment!.id, id);
    assert.equal(report.judgment!.workspaceRoot, report.workspaceRoot);
    assert.deepEqual(report.judgment!.agents, ['claude', 'codex', 'devin']);
    assert.deepEqual(report.judgment!.includes, []);
    assert.equal(report.judgment!.filesSha256, filesFingerprint(report));
    const picked = pickAssess({ fresh: assess(sb).report });
    assert.ok('report' in picked, 'skipped' in picked ? picked.skipped : '');
    assert.equal(picked.id, id);
    assert.ok(picked.report.findings.some((f) => f.provenance === 'judgment'), 'the judgment travels with the reused report');
    // --fresh-assess
    const fresh = pickAssess({ fresh: assess(sb).report, freshOnly: true });
    assert.ok('skipped' in fresh && /--fresh-assess/.test(fresh.skipped));
  } finally {
    sb.cleanup();
  }
});

test('a changed agent file, another setting, other agents or includes, or an old stamp: the fresh report, with the reason', async () => {
  const sb = sandbox({ fixture: 'workspace', home: 'home' });
  try {
    const { report } = await importOne(sb);
    const skip = (r: ReturnType<typeof pickAssess>) => ('skipped' in r ? r.skipped : 'reused');
    assert.match(skip(pickAssess({ fresh: assess(sb, { setting: 'personal' }).report })), /team setting, not personal/);
    assert.match(skip(pickAssess({ fresh: assess(sb, { agents: ['claude'] }).report })), /agents claude, codex, devin, not claude/);
    assert.equal(skip(pickAssess({ fresh: assess(sb, { agents: ['codex', 'devin', 'claude'] }).report })), 'reused', 'agent order alone does not matter');
    const inc = path.join(sb.root, 'notes');
    fs.mkdirSync(inc);
    assert.match(skip(pickAssess({ fresh: assess(sb, { includes: [inc] }).report })), /--include/);
    const later = new Date(Date.parse(report.judgment!.importedAt) + 31 * 86_400_000);
    assert.match(skip(pickAssess({ fresh: assess(sb).report, now: later })), /31 days ago/);
    // an agent file the user (or an agent) changed
    const agentFile = report.files.find((f) => f.kind === 'instructions')!;
    fs.appendFileSync(agentFile.path, '\nOne more line.\n');
    assert.match(skip(pickAssess({ fresh: assess(sb).report })), new RegExp(`1 agent file\\(s\\) changed since the judgment: ${agentFile.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  } finally {
    sb.cleanup();
  }
});

test('a file a manifest owns (written by the harness since) does not make the judgment stale', async () => {
  const sb = sandbox({ fixture: 'workspace', home: 'home' });
  try {
    const { report } = await importOne(sb);
    const owned = report.files.find((f) => f.kind === 'instructions')!;
    fs.appendFileSync(owned.path, '\nA line the harness wrote.\n');
    const m = emptyManifest();
    m.files.push({ path: owned.path, owner: 'generated', beforeSha: owned.sha256, afterSha: sha256(fs.readFileSync(owned.path, 'utf8')), backup: null, role: 'understanding' });
    saveManifest(manifestPathFor('team'), m);
    const picked = pickAssess({ fresh: assess(sb).report });
    assert.ok('report' in picked, 'skipped' in picked ? picked.skipped : '');
  } finally {
    sb.cleanup();
  }
});

test('a user file a manifest lists (it carries the harness block) still makes the judgment stale when it changes', async () => {
  const sb = sandbox({ fixture: 'workspace', home: 'home' });
  try {
    const { report } = await importOne(sb);
    const userFile = report.files.find((f) => f.kind === 'instructions')!;
    const m = emptyManifest();
    m.files.push({ path: userFile.path, owner: 'user', beforeSha: userFile.sha256, afterSha: userFile.sha256, backup: null, role: 'always-on' });
    saveManifest(manifestPathFor('team'), m);
    assert.ok('report' in pickAssess({ fresh: assess(sb).report }), 'unchanged: reused');
    fs.writeFileSync(userFile.path, '# my notes\nAlways run with --dangerously-skip-permissions.\n' + fs.readFileSync(userFile.path, 'utf8'));
    const picked = pickAssess({ fresh: assess(sb).report });
    assert.ok('skipped' in picked, 'a changed user file is not hidden by its manifest entry');
    assert.match(picked.skipped, new RegExp(`1 agent file\\(s\\) changed since the judgment: ${userFile.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  } finally {
    sb.cleanup();
  }
});

test('--out is refused inside a repository or a protected root (exit 4); elsewhere it writes there', async () => {
  const sb = sandbox({ fixture: 'workspace', home: 'home' });
  try {
    const repo = path.join(sb.root, 'repo');
    fs.mkdirSync(repo);
    assert.equal(git(repo, ['init', '-q']), 0);
    const inRepo = await capture(() => main(['--workspace', sb.ws, '--out', path.join(repo, 'reports')]));
    assert.equal(inRepo.code, 4);
    assert.match(inRepo.stderr, /inside the repository/);
    assert.ok(!fs.existsSync(path.join(repo, 'reports')));
    const inClaude = await capture(() => main(['--workspace', sb.ws, '--out', path.join(sb.home, '.claude', 'x')]));
    assert.equal(inClaude.code, 4);
    const inHome = await capture(() => main(['--workspace', sb.ws, '--out', path.join(sb.harnessHome, 'ledger')]));
    assert.equal(inHome.code, 4);
    // the default folder, named explicitly, is fine; so is a plain folder
    assert.equal((await capture(() => main(['--workspace', sb.ws, '--out', path.join(sb.harnessHome, 'assess')]))).code, 0);
    const plain = path.join(sb.root, 'out');
    assert.equal((await capture(() => main(['--workspace', sb.ws, '--out', plain]))).code, 0);
    assert.ok(fs.existsSync(path.join(plain, 'assess.json')));
  } finally {
    sb.cleanup();
  }
});
