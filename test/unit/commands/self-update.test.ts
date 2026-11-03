/**
 * `harness self-update` over an install an older harness made (0.13): the
 * skills the new version adds are created through the lifecycle (backup,
 * manifest, undo), and the harness-added permission rules the new version no
 * longer renders (0.13's deny of all of `harness jira`) are removed, while the
 * user's own entries stay. The 0.13 install is simulated on a 0.14 one: the
 * jira skill and its manifest entries taken away, the old denies put back in
 * the settings files and in the manifest's settings edits.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tempHome, gitRepo, type TempHome } from '../lifecycle/helpers';
import { run } from '../../../src/lib/exec';
import { writeJson } from '../../../src/lib/fsx';
import { loadManifest, manifestPathFor, samePath } from '../../../src/lifecycle/manifest';
import type { Manifest } from '../../../src/types';

const CLI = path.resolve(__dirname, '..', '..', '..', 'src', 'cli.js');

function cli(args: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  delete env.XDG_CONFIG_HOME;
  const r = run(process.execPath, [CLI, ...args], { cwd, env, timeoutMs: 120000 });
  return { code: r.code ?? -1, stdout: r.stdout, stderr: r.stderr };
}

type Settings = { permissions: { deny: string[]; ask?: string[]; allow: string[] } };
const readJson = (p: string): Settings => JSON.parse(fs.readFileSync(path.join(p), 'utf8')) as Settings;

/** Put 0.13's whole-word jira deny back into a settings file, as the harness wrote it (recorded in the manifest's settings edit). */
function addOldDeny(m: Manifest, file: string, rules: string[]): void {
  const s = readJson(file);
  s.permissions.deny.push(...rules);
  fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
  const e = m.settingsEdits.find((x) => samePath(x.path, file) && (x.key === 'permissions' || x.key === 'permissions.deny'))!;
  if (e.key === 'permissions') (e.after as Settings['permissions']).deny.push(...rules);
  else (e.after as string[]).push(...rules);
}

/** Add rules of the user's to a settings file's deny list, as the user would by hand (no manifest edit records them). */
function userDeny(file: string, rules: string[]): void {
  const s = readJson(file);
  s.permissions.deny.push(...rules);
  fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
}

/** Settings files the user had before any install: Claude's and Devin's, each with a deny list. */
function ownSettings(h: TempHome, claudeDeny: string[], devinDeny: string[] = ['Exec(rm -rf)']): { claudeSettings: string; devinConfig: string } {
  const claudeSettings = path.join(h.userHome, '.claude', 'settings.json');
  const devinConfig = path.join(h.userHome, '.config', 'devin', 'config.json');
  writeJson(claudeSettings, { permissions: { deny: claudeDeny } });
  writeJson(devinConfig, { permissions: { deny: devinDeny } });
  return { claudeSettings, devinConfig };
}

const INSTALL = ['install', '--setting', 'team', '--agents', 'claude,devin', '--yes', '--no-exec', '--db-none'];

interface OldInstall {
  mp: string;
  claudeSettings: string;
  devinConfig: string;
  jiraSkills: string[];
  fresh: string[];
}

/** A 0.14 team install for Claude and Devin, then turned into what 0.13 left: no jira skill, the whole-word jira deny, and the user's own rules. */
function oldInstall(h: TempHome): OldInstall {
  gitRepo(path.join(h.workspace, 'svc'), { 'package.json': JSON.stringify({ name: 'svc', scripts: { test: 'node --test' } }) + '\n' });
  const inst = cli(['install', '--setting', 'team', '--agents', 'claude,devin', '--workspace', h.workspace, '--yes', '--no-exec', '--db-none'], h.workspace);
  assert.equal(inst.code, 0, inst.stdout + inst.stderr);
  const mp = manifestPathFor('team', null);
  const m = loadManifest(mp)!;
  const claudeSettings = path.join(h.userHome, '.claude', 'settings.json');
  const devinConfig = path.join(h.userHome, '.config', 'devin', 'config.json');
  const jiraSkills = [path.join(h.userHome, '.claude', 'skills', 'jira', 'SKILL.md'), path.join(h.userHome, '.agents', 'skills', 'jira', 'SKILL.md')];
  const fresh = jiraSkills.map((p) => fs.readFileSync(p, 'utf8'));
  // 0.13: no jira skill ...
  for (const p of jiraSkills) fs.rmSync(path.dirname(p), { recursive: true });
  m.files = m.files.filter((f) => !jiraSkills.some((p) => samePath(p, f.path)));
  // ... and the whole-word deny of `harness jira`
  addOldDeny(m, claudeSettings, ['Bash(harness jira)', 'Bash(harness jira *)']);
  addOldDeny(m, devinConfig, ['Exec(harness jira)']);
  m.harnessVersion = '0.13.0';
  writeJson(mp, m);
  // the user's own rules, which no manifest edit records
  for (const [file, rule] of [[claudeSettings, 'Bash(harness uninstall *)'], [devinConfig, 'Exec(harness uninstall)']]) {
    const s = readJson(file);
    s.permissions.deny.push(rule);
    fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
  }
  return { mp, claudeSettings, devinConfig, jiraSkills, fresh };
}

function withHome(prefix: string, fn: (h: TempHome) => void): () => void {
  return () => {
    const saved = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    const h = tempHome(prefix);
    try {
      fn(h);
    } finally {
      if (saved !== undefined) process.env.XDG_CONFIG_HOME = saved;
      h.cleanup();
    }
  };
}

test('F15/F24: self-update from a 0.13 install creates the new jira skill in both skill folders, through the lifecycle (manifest, undo)', withHome('harness-selfupdate-skill-', (h) => {
  const o = oldInstall(h);
  const dry = cli(['self-update', '--dry-run'], h.workspace);
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /2 new file\(s\) to create/);
  assert.ok(o.jiraSkills.every((p) => !fs.existsSync(p)), 'a dry run writes nothing');
  const res = cli(['self-update', '--yes'], h.workspace);
  assert.equal(res.code, 0, res.stdout + res.stderr);
  assert.deepEqual(o.jiraSkills.map((p) => fs.readFileSync(p, 'utf8')), o.fresh);
  const after = loadManifest(o.mp)!;
  for (const p of o.jiraSkills) {
    const e = after.files.find((f) => samePath(f.path, p));
    assert.ok(e, `${p} is in the manifest`);
    assert.deepEqual([e!.owner, e!.role], ['generated', 'skill']);
  }
  // a second run creates nothing more
  assert.match(cli(['self-update', '--dry-run'], h.workspace).stdout, /0 new file\(s\) to create/);
  // undo takes the created skills away
  const plan = fs.readdirSync(path.join(h.harnessHome, 'plans')).filter((f) => /^u-.*\.json$/.test(f)).map((f) => f.replace(/\.json$/, ''))[0];
  assert.ok(plan, 'the update saved its plan');
  const undo = cli(['undo', '--plan', plan, '--yes'], h.workspace);
  assert.equal(undo.code, 0, undo.stdout + undo.stderr);
  assert.ok(o.jiraSkills.every((p) => !fs.existsSync(p)), 'undo removes the created skills');
}));

test('self-update creates no skill the user rejected or the harness deleted', withHome('harness-selfupdate-kept-', (h) => {
  gitRepo(path.join(h.workspace, 'svc'));
  const inst = cli(['install', '--setting', 'team', '--agents', 'claude', '--workspace', h.workspace, '--yes', '--no-exec', '--db-none'], h.workspace);
  assert.equal(inst.code, 0, inst.stdout + inst.stderr);
  const mp = manifestPathFor('team', null);
  const m = loadManifest(mp)!;
  const jira = path.join(h.userHome, '.claude', 'skills', 'jira', 'SKILL.md');
  const learn = path.join(h.userHome, '.claude', 'skills', 'learn', 'SKILL.md');
  // the jira skill: the harness deleted it (the manifest says so); the learn skill: the user rejected it
  fs.rmSync(path.dirname(jira), { recursive: true });
  m.files.find((f) => samePath(f.path, jira))!.afterSha = '';
  const learnEntry = m.files.find((f) => samePath(f.path, learn))!;
  m.files = m.files.filter((f) => f !== learnEntry);
  writeJson(mp, m);
  const plans = fs.readdirSync(path.join(h.harnessHome, 'plans')).filter((f) => /^p-.*\.json$/.test(f));
  const installPlan = JSON.parse(fs.readFileSync(path.join(h.harnessHome, 'plans', plans[0]), 'utf8')) as { targets: Array<{ path: string; hunks: Array<{ checkId: string; contentHash?: string }> }> };
  const hunks = installPlan.targets.find((t) => samePath(t.path, learn))!.hunks;
  fs.rmSync(path.dirname(learn), { recursive: true });
  assert.match(cli(['self-update', '--dry-run'], h.workspace).stdout, /1 new file\(s\) to create/, 'before the rejection: the learn skill only');
  writeJson(path.join(h.harnessHome, 'plans', 'rejections.json'), { version: 1, rejections: hunks.map((x) => ({ checkId: x.checkId, path: learn, contentHash: x.contentHash, rejectedAt: '2026-10-01T00:00:00.000Z' })) });
  const res = cli(['self-update', '--dry-run'], h.workspace);
  assert.equal(res.code, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /0 new file\(s\) to create/);
}));

test('F23: self-update from a 0.13 install drops the whole-word `harness jira` deny the harness wrote, for Claude and Devin, and keeps the user\'s own rules', withHome('harness-selfupdate-deny-', (h) => {
  const o = oldInstall(h);
  const dry = cli(['self-update', '--dry-run'], h.workspace);
  assert.match(dry.stdout, /2 settings file\(s\) to extend/);
  assert.ok(readJson(o.claudeSettings).permissions.deny.includes('Bash(harness jira *)'), 'a dry run writes nothing');
  const res = cli(['self-update', '--yes'], h.workspace);
  assert.equal(res.code, 0, res.stdout + res.stderr);
  const c = readJson(o.claudeSettings);
  assert.deepEqual(c.permissions.deny.filter((r) => r === 'Bash(harness jira)' || r === 'Bash(harness jira *)'), []);
  assert.ok(c.permissions.deny.includes('Bash(harness jira token *)'), 'the narrow 0.14 deny stays');
  assert.ok(c.permissions.ask?.includes('Bash(harness jira create *)'), 'the 0.14 writes ask');
  assert.ok(c.permissions.deny.includes('Bash(harness uninstall *)'), 'the user\'s own rule stays');
  assert.ok(c.permissions.allow.includes('Bash(harness jira fetch *)'));
  const d = readJson(o.devinConfig);
  assert.ok(!d.permissions.deny.includes('Exec(harness jira)'));
  assert.ok(d.permissions.deny.includes('Exec(harness jira token)'));
  assert.ok(d.permissions.ask?.includes('Exec(harness jira create)'));
  assert.ok(d.permissions.deny.includes('Exec(harness uninstall)'), 'the user\'s own rule stays');
  assert.match(res.stdout, /replaced 2 harness entries an earlier install wrote/);
  // nothing is left to do, and undo puts the old file back
  assert.match(cli(['self-update', '--dry-run'], h.workspace).stdout, /0 settings file\(s\) to extend/);
  const plan = fs.readdirSync(path.join(h.harnessHome, 'plans')).filter((f) => /^u-.*\.json$/.test(f)).map((f) => f.replace(/\.json$/, ''))[0];
  assert.equal(cli(['undo', '--plan', plan, '--yes'], h.workspace).code, 0);
  assert.ok(readJson(o.claudeSettings).permissions.deny.includes('Bash(harness jira *)'), 'undo restores the settings file');
}));

test('F23: installing again over a 0.13 install drops the old `harness jira` deny too', withHome('harness-reinstall-deny-', (h) => {
  const o = oldInstall(h);
  const inst = cli(['install', '--setting', 'team', '--agents', 'claude,devin', '--workspace', h.workspace, '--yes', '--no-exec', '--db-none'], h.workspace);
  assert.equal(inst.code, 0, inst.stdout + inst.stderr);
  assert.ok(!readJson(o.claudeSettings).permissions.deny.includes('Bash(harness jira *)'));
  assert.ok(!readJson(o.devinConfig).permissions.deny.includes('Exec(harness jira)'));
  assert.ok(readJson(o.claudeSettings).permissions.deny.includes('Bash(harness uninstall *)'), 'the user\'s own rule stays');
}));

test('F23: a deny rule the user adds between two installs is theirs: neither the next install, self-update nor the retired-rule cleanup removes it', withHome('harness-selfupdate-userrule-', (h) => {
  gitRepo(path.join(h.workspace, 'svc'));
  const o = ownSettings(h, ['Bash(rm -rf *)']);
  const first = cli([...INSTALL, '--workspace', h.workspace], h.workspace);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  // after the install, the user denies two harness commands of their own, one of them the retired `harness jira`
  userDeny(o.claudeSettings, ['Bash(harness reviews import *)', 'Bash(harness jira *)']);
  const again = cli([...INSTALL, '--workspace', h.workspace], h.workspace);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  const res = cli(['self-update', '--yes'], h.workspace);
  assert.equal(res.code, 0, res.stdout + res.stderr);
  const c = readJson(o.claudeSettings).permissions.deny;
  for (const r of ['Bash(rm -rf *)', 'Bash(harness reviews import *)', 'Bash(harness jira *)']) assert.ok(c.includes(r), `Claude keeps the user's ${r}`);
  const d = readJson(o.devinConfig).permissions.deny;
  for (const r of ['Exec(harness reviews import)', 'Exec(harness jira)']) assert.ok(d.includes(r), `Devin keeps the copy of the user's rule: ${r}`);
  // the manifest records them as the user's
  const m = loadManifest(manifestPathFor('team', null))!;
  const e = m.settingsEdits.find((x) => samePath(x.path, o.claudeSettings) && x.key === 'permissions.deny')!;
  assert.ok((e.before as string[]).includes('Bash(harness reviews import *)'));
}));

test('F23: self-update keeps the copies install made of the user\'s own `harness` deny rules for the other agents, the `harness jira` one too', withHome('harness-selfupdate-translated-', (h) => {
  gitRepo(path.join(h.workspace, 'svc'));
  const o = ownSettings(h, ['Bash(harness reviews import *)', 'Bash(harness jira *)']);
  const inst = cli([...INSTALL, '--workspace', h.workspace], h.workspace);
  assert.equal(inst.code, 0, inst.stdout + inst.stderr);
  const d0 = readJson(o.devinConfig).permissions.deny;
  assert.ok(d0.includes('Exec(harness reviews import)') && d0.includes('Exec(harness jira)'), 'install translated the user\'s rules for Devin');
  assert.match(cli(['self-update', '--dry-run'], h.workspace).stdout, /0 settings file\(s\) to extend/);
  const res = cli(['self-update', '--yes'], h.workspace);
  assert.equal(res.code, 0, res.stdout + res.stderr);
  const d = readJson(o.devinConfig).permissions.deny;
  for (const r of ['Exec(harness reviews import)', 'Exec(harness jira)']) assert.ok(d.includes(r), `Devin keeps ${r}`);
  const c = readJson(o.claudeSettings).permissions.deny;
  for (const r of ['Bash(harness reviews import *)', 'Bash(harness jira *)']) assert.ok(c.includes(r), `Claude keeps ${r}`);
}));

test('F23: installing again over a 0.13 install whose settings files the user had before drops the old `harness jira` deny and keeps none of it as the user\'s', withHome('harness-reinstall-ownfiles-', (h) => {
  gitRepo(path.join(h.workspace, 'svc'), { 'package.json': JSON.stringify({ name: 'svc', scripts: { test: 'node --test' } }) + '\n' });
  const o = ownSettings(h, ['Bash(rm -rf *)']);
  const agents = ['install', '--setting', 'team', '--agents', 'claude,devin,codex', '--workspace', h.workspace, '--yes', '--no-exec', '--db-none'];
  const inst = cli(agents, h.workspace);
  assert.equal(inst.code, 0, inst.stdout + inst.stderr);
  // what 0.13 left: its whole-word deny in both files, recorded as harness-added
  const mp = manifestPathFor('team', null);
  const m = loadManifest(mp)!;
  addOldDeny(m, o.claudeSettings, ['Bash(harness jira)', 'Bash(harness jira *)']);
  addOldDeny(m, o.devinConfig, ['Exec(harness jira)']);
  m.harnessVersion = '0.13.0';
  writeJson(mp, m);
  const again = cli(agents, h.workspace);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  const c = readJson(o.claudeSettings).permissions.deny;
  assert.deepEqual(c.filter((r) => r === 'Bash(harness jira)' || r === 'Bash(harness jira *)'), []);
  assert.ok(c.includes('Bash(rm -rf *)') && c.includes('Bash(harness jira token *)'));
  assert.ok(!readJson(o.devinConfig).permissions.deny.includes('Exec(harness jira)'));
  assert.doesNotMatch(again.stdout, /deny-rule[^\n]*harness jira"/, 'not listed as a rule of the user\'s');
  const rulesDir = path.join(h.userHome, '.codex', 'rules');
  for (const f of fs.readdirSync(rulesDir)) assert.doesNotMatch(fs.readFileSync(path.join(rulesDir, f), 'utf8'), /pattern=\["harness", ?"jira"\]/, `${f} has no whole-word harness jira rule`);
}));
