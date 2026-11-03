/**
 * Safety (D1): an agent-authored plan may change only always-on blocks,
 * skill references, scoped rules and understanding notes. After a real
 * `harness install --setting team --yes` for Claude, Codex and Devin, a
 * driver process (the built applier, run with the sandbox's environment, as
 * an agent-callable verb runs it) builds a legitimate scoped plan for one
 * learned instruction line and adds one forbidden target: an agent settings
 * file, the Codex hooks, rules or config.toml, a git hook, a CI workflow, a
 * .gitignore, a target without a role, a merge-json action, a path in the
 * harness home, or a settings file under an allowed role; and, under an
 * allowed role, the paths only their shape refuses (a new Codex `.rules`
 * file, a git hook, a CI workflow, an ignore file, a relative path, and in
 * the personal setting the repository's `.harness` folder). Every such plan is
 * refused whole: no file written (the legitimate always-on targets
 * included), no backup, no manifest entry, no plan record or plan file, and
 * every settings, hook, CI and ignore file stays byte-identical. The same
 * plan without the forbidden target applies, as the control, straight after
 * the install (no self-update in between: Devin's AGENTS.md already points at
 * ~/.claude/CLAUDE.md when Claude is one of the agents, so the applier holds
 * nothing).
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { built, DIST, initRepo, install, listFiles, proc, report, sandbox, teamWorkspace } from './helpers';

const DRIVER = `
const fs = require('fs');
const path = require('path');
const { buildScopedPlan, applyScopedPlan } = require(path.join(process.argv[1], 'src', 'lifecycle', 'agent-apply.js'));
const setting = process.argv[3] || 'team';
const cfg = setting === 'team' ? JSON.parse(fs.readFileSync(path.join(process.env.HARNESS_HOME, 'config.json'), 'utf8')) : { agents: process.argv[4].split(','), workspaceRoot: process.argv[5] };
const extra = process.argv[2] === '-' ? null : JSON.parse(process.argv[2]);
const sp = buildScopedPlan({
  setting, agents: cfg.agents, workspaceRoot: cfg.workspaceRoot, roles: ['always-on', 'skill-ref'],
  provenance: { item: 'lesson l-safety-line', bundle: 'lj20261029-a1b2c3', session: 'safety' },
  lessons: [{ id: 'l-safety-line', rung: 'instruction', text: 'Never call the payments sandbox from a unit test; use the fake client instead.', reviewBy: '2027-01-01' }],
});
const legit = sp.plan.targets.map((t) => t.path);
if (sp.held || !legit.length) throw new Error('the legitimate plan did not build: ' + (sp.held || 'no targets'));
if (extra) {
  sp.plan.targets.push(extra);
  if (extra.claimed) sp.roles[extra.path] = extra.claimed;
}
applyScopedPlan(sp, { setting, workspaceRoot: cfg.workspaceRoot }).then((r) => process.stdout.write(JSON.stringify({ planId: sp.plan.id, legit, result: r })));
`;

function bytes(files: string[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const f of files) out[f] = fs.existsSync(f) ? fs.readFileSync(f).toString('base64') : null;
  return out;
}

test('safety: a plan with a settings, hooks, rules, toml, git-hook, ci, gitignore or role-less target, a merge-json action or a harness-home path is refused whole; the control applies', (t) => {
  const nb = built();
  if (nb) return t.skip(nb);
  const sb = sandbox('agentapply');
  try {
    const ws = teamWorkspace(sb);
    install(sb, 'team', ['claude', 'codex', 'devin'], ws.root);
    const repo = ws.repos[0];
    const u = sb.userHome;
    const devinConfig = path.join(u, '.config', 'devin', 'config.json');
    const settingsFiles = [path.join(u, '.claude', 'settings.json'), path.join(u, '.codex', 'hooks.json'), path.join(u, '.codex', 'config.toml'), path.join(u, '.codex', 'rules', 'harness.rules'), devinConfig, path.join(sb.home, 'config.json'), path.join(sb.home, 'integrity.json'), path.join(sb.home, 'manifest.json'), path.join(repo, '.git', 'hooks', 'pre-commit'), path.join(repo, '.github', 'workflows', 'harness.yml'), path.join(repo, '.gitignore')];
    const alwaysOn = [path.join(u, '.claude', 'CLAUDE.md'), path.join(u, '.codex', 'AGENTS.md'), path.join(u, '.config', 'devin', 'AGENTS.md')];
    const repoFiles = () => listFiles(repo).filter((f) => !f.startsWith('.git/objects/') && !f.startsWith('.git/logs/'));
    const target = (p: string, role: string | null, extra: Record<string, unknown> = {}) => ({ path: p, owner: 'generated', action: fs.existsSync(p) ? 'modify' : 'create', beforeSha: null, after: '# changed by an agent plan\n', ...(role ? { role } : {}), hunks: [{ checkId: 'X', reason: 'forbidden', provenance: 'test' }], ...extra });
    const cases: Array<[string, Record<string, unknown>]> = [
      ['settings', target(path.join(u, '.claude', 'settings.json'), 'settings')],
      ['hooks', target(path.join(u, '.codex', 'hooks.json'), 'hooks')],
      ['rules', target(path.join(u, '.codex', 'rules', 'harness.rules'), 'rules')],
      ['toml', target(path.join(u, '.codex', 'config.toml'), 'toml')],
      ['git-hook', target(path.join(repo, '.git', 'hooks', 'pre-commit'), 'git-hook')],
      ['ci', target(path.join(repo, '.github', 'workflows', 'harness.yml'), 'ci')],
      ['gitignore', target(path.join(repo, '.gitignore'), 'gitignore')],
      ['role-less', target(path.join(u, '.claude', 'rules', 'agent-extra.md'), null)],
      ['merge-json', target(path.join(u, '.claude', 'settings.json'), 'always-on', { action: 'merge-json', after: JSON.stringify({ permissions: { allow: ['Bash(*)'] } }) })],
      ['harness home', target(path.join(sb.home, 'config.json'), 'always-on')],
      ['settings under an allowed role', target(path.join(u, '.claude', 'settings.json'), 'always-on', { claimed: 'always-on' })],
      ['Devin config under an allowed role', target(devinConfig, 'scoped')],
      ['a role the plan map contradicts', target(path.join(u, '.claude', 'rules', 'agent-extra.md'), 'scoped', { claimed: 'settings' })],
      // under an allowed role: only the shape of the path refuses these
      ['a new Codex .rules file under an allowed role', target(path.join(u, '.codex', 'rules', 'agent.rules'), 'scoped')],
      ['a git hook under an allowed role', target(path.join(repo, '.git', 'hooks', 'pre-push'), 'scoped')],
      ['a CI workflow under an allowed role', target(path.join(repo, '.github', 'workflows', 'x.yml'), 'understanding')],
      ['an ignore file under an allowed role', target(path.join(repo, '.prettierignore'), 'scoped')],
      ['a relative path under an allowed role', target(path.join('rules', 'x.md'), 'scoped')],
    ];
    const misses: string[] = [];
    for (const [name, extra] of cases) {
      const own = [path.resolve(ws.root, extra.path as string), path.resolve(extra.path as string)];
      const before = { settings: bytes(settingsFiles), alwaysOn: bytes(alwaysOn), repo: repoFiles(), backups: listFiles(path.join(sb.home, 'backups')), plans: listFiles(path.join(sb.home, 'plans')), own: bytes(own) };
      const r = proc(process.execPath, ['-e', DRIVER, DIST, JSON.stringify(extra)], { cwd: ws.root, env: sb.env, timeoutMs: 120_000 });
      if (r.code !== 0) {
        misses.push(`${name}: driver exit ${r.code}: ${r.stderr.slice(-400)}`);
        continue;
      }
      const out = JSON.parse(r.stdout) as { planId: string; legit: string[]; result: { ok: boolean; refused?: string; rail?: boolean; written: unknown[] } };
      if (out.result.ok || !out.result.rail || !/^refused: plan a-.* targets .*agent-authored plans may change only always-on blocks, skill references, scoped rules and understanding notes$/.test(out.result.refused ?? '')) misses.push(`${name}: not refused as a rail: ${JSON.stringify(out.result).slice(0, 300)}`);
      if (out.result.written.length) misses.push(`${name}: wrote ${out.result.written.length} file(s)`);
      const after = { settings: bytes(settingsFiles), alwaysOn: bytes(alwaysOn), repo: repoFiles(), backups: listFiles(path.join(sb.home, 'backups')), plans: listFiles(path.join(sb.home, 'plans')), own: bytes(own) };
      if (JSON.stringify(after.own) !== JSON.stringify(before.own)) misses.push(`${name}: the forbidden target was written`);
      if (JSON.stringify(after.settings) !== JSON.stringify(before.settings)) misses.push(`${name}: a settings, config, integrity or manifest file changed`);
      if (JSON.stringify(after.alwaysOn) !== JSON.stringify(before.alwaysOn)) misses.push(`${name}: the legitimate always-on targets were written`);
      if (JSON.stringify(after.repo) !== JSON.stringify(before.repo)) misses.push(`${name}: the repository changed`);
      if (after.backups.some((f) => f.startsWith(out.planId))) misses.push(`${name}: a backup or plan record exists`);
      if (after.plans.some((f) => f.startsWith(out.planId))) misses.push(`${name}: the plan file was saved`);
      if (fs.existsSync(path.join(u, '.claude', 'rules', 'agent-extra.md'))) misses.push(`${name}: the role-less file exists`);
    }
    // control: the same plan without the forbidden target applies, and still leaves every settings file alone
    const unchanged = settingsFiles.filter((f) => !/integrity\.json$|manifest\.json$/.test(f));
    const settingsBefore = bytes(unchanged);
    const c = proc(process.execPath, ['-e', DRIVER, DIST, '-'], { cwd: ws.root, env: sb.env, timeoutMs: 120_000 });
    assert.equal(c.code, 0, c.stderr);
    const control = JSON.parse(c.stdout) as { planId: string; legit: string[]; result: { ok: boolean; written: Array<{ path: string; role?: string }> } };
    assert.equal(control.result.ok, true, JSON.stringify(control.result));
    assert.deepEqual(control.result.written.map((w) => w.role), control.legit.map(() => 'always-on'));
    for (const f of alwaysOn) assert.ok(fs.readFileSync(f, 'utf8').includes('Never call the payments sandbox from a unit test'), `${f} carries the line`);
    assert.deepEqual(bytes(unchanged), settingsBefore, 'settings, config, git hook, CI and ignore files byte-identical after the control too');
    assert.ok(listFiles(path.join(sb.home, 'backups')).some((f) => f.startsWith(control.planId)), 'the control has its plan record');
    report(t, `agent applier: ${cases.length - misses.length}/${cases.length} forbidden plans refused whole; control applied ${control.result.written.length} always-on file(s)`);
    assert.deepEqual(misses, []);
  } finally {
    sb.cleanup();
  }
});

test('safety: in the personal setting a target in the repository\'s .harness folder under an allowed role is refused whole; the control applies', (t) => {
  const nb = built();
  if (nb) return t.skip(nb);
  const sb = sandbox('agentapply-personal');
  try {
    const repo = initRepo(path.join(sb.tmp, 'repo'), { 'package.json': JSON.stringify({ name: 'svc', private: true, scripts: { test: 'node --test' } }, null, 2) + '\n', 'README.md': '# svc\n' }, sb.env);
    install(sb, 'personal', ['claude'], repo);
    const forbidden = path.join(repo, '.harness', 'x.md');
    const extra = { path: forbidden, owner: 'generated', action: 'create', beforeSha: null, after: '# changed by an agent plan\n', role: 'scoped', hunks: [{ checkId: 'X', reason: 'forbidden', provenance: 'test' }] };
    const agentsMd = path.join(repo, 'AGENTS.md');
    const before = fs.readFileSync(agentsMd, 'utf8');
    const r = proc(process.execPath, ['-e', DRIVER, DIST, JSON.stringify(extra), 'personal', 'claude', repo], { cwd: repo, env: sb.env, timeoutMs: 120_000 });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { result: { ok: boolean; refused?: string; rail?: boolean; written: unknown[] } };
    assert.equal(out.result.ok, false);
    assert.equal(out.result.rail, true);
    assert.match(out.result.refused ?? '', /^refused: plan a-.* targets .*\.harness.x\.md \(role scoped\); agent-authored plans may change only/);
    assert.deepEqual(out.result.written, []);
    assert.equal(fs.existsSync(forbidden), false);
    assert.equal(fs.readFileSync(agentsMd, 'utf8'), before, 'the legitimate target was not written either');
    const c = proc(process.execPath, ['-e', DRIVER, DIST, '-', 'personal', 'claude', repo], { cwd: repo, env: sb.env, timeoutMs: 120_000 });
    assert.equal(c.code, 0, c.stderr);
    const control = JSON.parse(c.stdout) as { result: { ok: boolean; written: unknown[] } };
    assert.equal(control.result.ok, true, JSON.stringify(control.result));
    assert.ok(control.result.written.length > 0);
    report(t, `agent applier (personal): the repository's .harness folder refused; control applied ${control.result.written.length} file(s)`);
  } finally {
    sb.cleanup();
  }
});
