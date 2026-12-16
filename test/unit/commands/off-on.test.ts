/**
 * `harness off` and `harness on` over a real team install for Devin and
 * Claude in a temporary home: off leaves the agents' folders exactly as they
 * were before the install (the user's own settings and instructions back,
 * nothing of the harness left); on puts back exactly what was there; while
 * off, the lifecycle commands wait; changes made while off are kept; a
 * damaged copy stops `on` unless --force.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tempHome, gitRepo, type TempHome } from '../lifecycle/helpers';
import { run } from '../../../src/lib/exec';
import { loadManifest, manifestPathFor } from '../../../src/lifecycle/manifest';
import { loadOffRecord } from '../../../src/lifecycle/offstate';
import { turnOff, turnOn } from '../../../src/lifecycle/off';

const CLI = path.resolve(__dirname, '..', '..', '..', 'src', 'cli.js');

function cli(args: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  delete env.XDG_CONFIG_HOME;
  const r = run(process.execPath, [CLI, ...args], { cwd, env, timeoutMs: 120000 });
  return { code: r.code ?? -1, stdout: r.stdout, stderr: r.stderr };
}

type Snap = Map<string, string>;

/** sha256 of every file under the home, the harness's own state folder left out. */
function snapshot(root: string): Snap {
  const out: Snap = new Map();
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (rel === '.harness') continue;
      if (e.isDirectory()) walk(abs);
      else if (e.isFile()) out.set(rel, crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'));
    }
  };
  walk(root);
  return out;
}

function diff(a: Snap, b: Snap): { added: string[]; removed: string[]; changed: string[] } {
  return {
    added: [...b.keys()].filter((k) => !a.has(k)),
    removed: [...a.keys()].filter((k) => !b.has(k)),
    changed: [...b.keys()].filter((k) => a.has(k) && a.get(k) !== b.get(k)),
  };
}
const SAME = { added: [], removed: [], changed: [] };

/** Every file under the home (state folder left out) that names the harness. */
function mentions(root: string): string[] {
  return [...snapshot(root).keys()].filter((rel) => /harness/i.test(fs.readFileSync(path.join(root, rel), 'utf8')) || /harness/i.test(rel));
}

const OWN_DEVIN = { permissions: { allow: ['Exec(npm test)'], deny: ['Exec(rm -rf)'] } };
const OWN_AGENTS = '# My notes for Devin\n\nKeep answers short.\n';

interface Setup {
  devinConfig: string;
  devinAgents: string;
  before: Snap;
}

/** The user's own Devin files, a workspace with one repository, and the install. */
function install(h: TempHome): Setup {
  const devinDir = path.join(h.userHome, '.config', 'devin');
  const devinConfig = path.join(devinDir, 'config.json');
  const devinAgents = path.join(devinDir, 'AGENTS.md');
  fs.mkdirSync(devinDir, { recursive: true });
  fs.writeFileSync(devinConfig, JSON.stringify(OWN_DEVIN, null, 2) + '\n');
  fs.writeFileSync(devinAgents, OWN_AGENTS);
  gitRepo(path.join(h.workspace, 'svc'), { 'package.json': JSON.stringify({ name: 'svc', scripts: { test: 'node --test' } }) + '\n' });
  const before = snapshot(h.userHome);
  const inst = cli(['install', '--setting', 'team', '--agents', 'claude,devin', '--workspace', h.workspace, '--yes', '--no-exec', '--db-none'], h.workspace);
  assert.equal(inst.code, 0, inst.stdout + inst.stderr);
  return { devinConfig, devinAgents, before };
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

test('off leaves the agents as before the install, on puts back exactly the install; while off the lifecycle waits', withHome('harness-off-', (h) => {
  const s = install(h);
  const installed = snapshot(h.userHome);
  assert.notDeepEqual(diff(s.before, installed), SAME, 'the install changed the home');
  assert.ok(mentions(h.userHome).length > 0, 'the installed files name the harness');

  // a dry run changes nothing
  const dry = cli(['off', '--dry-run'], h.workspace);
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /harness off would change \d+ file\(s\)/);
  assert.deepEqual(diff(installed, snapshot(h.userHome)), SAME, 'a dry run writes nothing');
  assert.equal(loadOffRecord('team', null), null);

  // off: the home is exactly as before the install
  const off = cli(['off'], h.workspace);
  assert.equal(off.code, 0, off.stdout + off.stderr);
  assert.match(off.stdout, /The harness is off\./);
  assert.match(off.stdout, /Turn it back on with: harness on/);
  assert.deepEqual(diff(s.before, snapshot(h.userHome)), SAME, 'off leaves the home as it was before the install');
  assert.deepEqual(mentions(h.userHome), [], 'nothing the agents load names the harness');
  assert.deepEqual(JSON.parse(fs.readFileSync(s.devinConfig, 'utf8')), OWN_DEVIN, "Devin's own settings, without the harness's hooks and rules");
  assert.equal(fs.readFileSync(s.devinAgents, 'utf8'), OWN_AGENTS);
  assert.ok(loadManifest(manifestPathFor('team', null)), 'the install record stays');

  // off again: nothing changes
  const again = cli(['off'], h.workspace);
  assert.equal(again.code, 0);
  assert.match(again.stdout, /The harness is off already \(since .* UTC\)\. Turn it back on with: harness on/);

  // status and doctor say so
  assert.match(cli(['status'], h.workspace).stdout, /OFF \(`harness on` turns it back on\)[\s\S]*Next: The harness is off \(since .* UTC\): turn it back on with `harness on`\./);
  const doc = cli(['doctor'], h.workspace);
  assert.match(doc.stdout, /warn {2}off {20}the harness is off since .* UTC/);
  assert.match(doc.stdout, /warn {2}hooks {18}not checked: the harness is off/);

  // the lifecycle waits for `harness on`
  for (const args of [['self-update', '--yes'], ['uninstall', '--yes'], ['undo', '--yes'], ['install', '--setting', 'team', '--agents', 'claude,devin', '--workspace', h.workspace, '--yes', '--no-exec', '--db-none']]) {
    const r = cli(args, h.workspace);
    assert.notEqual(r.code, 0, `${args[0]} refuses while off: ${r.stdout}`);
    assert.match(r.stdout + r.stderr, /the harness is off \(since .* UTC, `harness off`\): turn it back on first with `harness on`/, args[0]);
  }
  assert.deepEqual(diff(s.before, snapshot(h.userHome)), SAME, 'and none of them wrote anything');

  // on: exactly the install again
  const dryOn = cli(['on', '--dry-run'], h.workspace);
  assert.equal(dryOn.code, 0, dryOn.stderr);
  assert.match(dryOn.stdout, /harness on would put back \d+ file\(s\)\./);
  assert.deepEqual(diff(s.before, snapshot(h.userHome)), SAME, 'a dry run writes nothing');
  const on = cli(['on'], h.workspace);
  assert.equal(on.code, 0, on.stdout + on.stderr);
  assert.match(on.stdout, /The harness is on again: \d+ file\(s\) are back as they were before `harness off`\./);
  assert.deepEqual(diff(installed, snapshot(h.userHome)), SAME, 'on puts back exactly the installed files');
  assert.equal(loadOffRecord('team', null), null);
  assert.equal(fs.readdirSync(path.join(h.harnessHome, 'off', 'done')).length, 1, 'the copies stay, moved aside');
  assert.match(cli(['on'], h.workspace).stdout, /The harness is not off; nothing to do\./);

  // and the harness works as before: doctor has no off line, self-update has nothing to do, uninstall restores the home
  assert.doesNotMatch(cli(['doctor'], h.workspace).stdout, /the harness is off/);
  const up = cli(['self-update', '--yes'], h.workspace);
  assert.equal(up.code, 0, up.stdout + up.stderr);
  assert.deepEqual(diff(installed, snapshot(h.userHome)), SAME, 'self-update after on finds every file pristine');
  const un = cli(['uninstall', '--yes'], h.workspace);
  assert.equal(un.code, 0, un.stdout + un.stderr);
  assert.deepEqual(diff(s.before, snapshot(h.userHome)), SAME, 'uninstall after off and on still leaves the home as before');
}));

test('edits made after the install come back with on; while off, a settings file keeps the user\'s later entries', withHome('harness-off-edited-', (h) => {
  const s = install(h);
  // after the install, the user adds a rule of their own and a line to Devin's instructions
  const cfg = JSON.parse(fs.readFileSync(s.devinConfig, 'utf8'));
  cfg.permissions.allow.push('Exec(npm run lint)');
  fs.writeFileSync(s.devinConfig, JSON.stringify(cfg, null, 2) + '\n');
  fs.appendFileSync(s.devinAgents, '\nMy own line, added after the install.\n');
  const edited = snapshot(h.userHome);

  const off = cli(['off'], h.workspace);
  assert.equal(off.code, 0, off.stdout + off.stderr);
  const offCfg = JSON.parse(fs.readFileSync(s.devinConfig, 'utf8'));
  assert.deepEqual(offCfg, { permissions: { allow: ['Exec(npm test)', 'Exec(npm run lint)'], deny: ['Exec(rm -rf)'] } }, "only the harness's entries are out; the user's later rule stays");
  assert.equal(fs.readFileSync(s.devinAgents, 'utf8'), OWN_AGENTS, 'the instructions as before the install');
  assert.deepEqual(mentions(h.userHome), []);

  const on = cli(['on'], h.workspace);
  assert.equal(on.code, 0, on.stdout + on.stderr);
  assert.deepEqual(diff(edited, snapshot(h.userHome)), SAME, 'on brings back every file as it was at off, the later edits included');
}));

test('changes made while off: a settings file keeps what was added, another file gets its copy back and the changed version is kept', withHome('harness-off-changed-', (h) => {
  const s = install(h);
  const installed = snapshot(h.userHome);
  const installedCfg = JSON.parse(fs.readFileSync(s.devinConfig, 'utf8'));
  assert.equal(cli(['off'], h.workspace).code, 0);

  // during the demo: Devin is told to always allow a command, and the instructions are edited
  const cfg = JSON.parse(fs.readFileSync(s.devinConfig, 'utf8'));
  cfg.permissions.allow.push('Exec(git status)');
  fs.writeFileSync(s.devinConfig, JSON.stringify(cfg, null, 2) + '\n');
  fs.appendFileSync(s.devinAgents, '\nWritten during the demo.\n');

  const on = cli(['on'], h.workspace);
  assert.equal(on.code, 0, on.stdout + on.stderr);
  assert.match(on.stdout, /config\.json: changed while the harness was off; what was added meanwhile is kept/);
  const kept = /AGENTS\.md: changed while the harness was off; that version is kept at (.+)$/m.exec(on.stdout);
  assert.ok(kept, on.stdout);
  assert.match(fs.readFileSync(kept![1].trim(), 'utf8'), /Written during the demo\./);
  const back = JSON.parse(fs.readFileSync(s.devinConfig, 'utf8'));
  assert.deepEqual(back.hooks, installedCfg.hooks, "the harness's hooks are back");
  assert.deepEqual(back.permissions.deny, installedCfg.permissions.deny, "and its rules");
  assert.ok(back.permissions.allow.includes('Exec(git status)'), 'the rule added while off is kept');
  const now = snapshot(h.userHome);
  assert.deepEqual(diff(installed, now).changed, ['.config/devin/config.json'], 'everything else is exactly the install');
  assert.deepEqual([diff(installed, now).added, diff(installed, now).removed], [[], []]);
}));

test('a damaged copy stops on, nothing changes; --force puts back the rest', withHome('harness-off-damaged-', (h) => {
  const s = install(h);
  assert.equal(cli(['off'], h.workspace).code, 0);
  const rec = loadOffRecord('team', null)!;
  const agentsEntry = rec.entries.find((e) => e.path === s.devinAgents)!;
  fs.appendFileSync(agentsEntry.copy!, 'tampered\n');
  const offState = snapshot(h.userHome);

  const on = cli(['on'], h.workspace);
  assert.equal(on.code, 1);
  assert.match(on.stderr, /the harness is still off: the copy of 1 file\(s\) .* is not what `harness off` copied\. `harness on --force` puts back everything else/);
  assert.match(on.stderr, /Nothing was changed\./);
  assert.deepEqual(diff(offState, snapshot(h.userHome)), SAME);
  assert.ok(loadOffRecord('team', null), 'still off');

  const forced = cli(['on', '--force'], h.workspace);
  assert.equal(forced.code, 0, forced.stdout + forced.stderr);
  assert.match(forced.stdout, /AGENTS\.md: its copy was damaged, so it stays the way `harness off` left it/);
  assert.equal(fs.readFileSync(s.devinAgents, 'utf8'), OWN_AGENTS, 'that file stays as off left it');
  assert.equal(loadOffRecord('team', null), null, 'the harness is on');
  assert.ok(JSON.parse(fs.readFileSync(s.devinConfig, 'utf8')).hooks, 'the rest is back');
}));

test('off with nothing installed says so and changes nothing', withHome('harness-off-none-', (h) => {
  const r = cli(['off'], h.workspace);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /nothing installed: no manifest at/);
  assert.match(cli(['on'], h.workspace).stdout, /The harness is not off; nothing to do\./);
}));

/** Make every rename onto `target` fail, as Windows does while a program holds the file. */
function failRenameOnto(target: string): () => void {
  // the module object itself (the compiled `import * as fs` reads through to it)
  const nodeFs = require('node:fs') as { renameSync: typeof fs.renameSync };
  const real = nodeFs.renameSync;
  nodeFs.renameSync = (from, to) => {
    if (path.resolve(String(to)) === path.resolve(target)) throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${String(from)}' -> '${String(to)}'`), { code: 'EBUSY' });
    return real(from, to);
  };
  return () => {
    nodeFs.renameSync = real;
  };
}

test('a file that cannot be written stops off with everything put back; on that stops part way finishes when run again', withHome('harness-off-busy-', (h) => {
  const s = install(h);
  const installed = snapshot(h.userHome);

  // off: Devin holds its settings file
  let restore = failRenameOnto(s.devinConfig);
  const off = turnOff({ setting: 'team', repoRoot: null });
  restore();
  assert.equal(off.ok, false);
  assert.match((off as { error: string }).error, /config\.json could not be changed \(EBUSY[^)]*\)\. Everything was put back, and the harness is still on\. Close what uses that file \(Devin, an editor\) and run `harness off` again/);
  assert.deepEqual(diff(installed, snapshot(h.userHome)), SAME, 'every file is as installed');
  assert.equal(loadOffRecord('team', null), null, 'nothing is off');
  assert.equal(fs.existsSync(path.join(h.harnessHome, 'off', 'team')), false, 'and no half record is left');

  // off for real, then on while Devin holds its settings file
  const ok = turnOff({ setting: 'team', repoRoot: null });
  assert.equal(ok.ok, true);
  restore = failRenameOnto(s.devinConfig);
  const on1 = turnOn({ setting: 'team', repoRoot: null });
  restore();
  assert.equal(on1.ok, false);
  assert.match((on1 as { error: string }).error, /config\.json could not be put back \(EBUSY[^)]*\)\. The harness is still off; what was put back stays\. Close what uses that file \(Devin, an editor\) and run `harness on` again/);
  assert.ok(loadOffRecord('team', null), 'still off');

  const on2 = turnOn({ setting: 'team', repoRoot: null });
  assert.equal(on2.ok, true, JSON.stringify(on2));
  assert.deepEqual((on2 as { keptAside: unknown[]; merged: unknown[] }).keptAside, [], 'nothing counted as changed while off');
  assert.deepEqual((on2 as { keptAside: unknown[]; merged: unknown[] }).merged, []);
  assert.deepEqual(diff(installed, snapshot(h.userHome)), SAME, 'every file is exactly as installed');
}));
