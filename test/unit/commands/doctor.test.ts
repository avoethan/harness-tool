import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkReader, formatDoctor, heartbeatPath, hookCommands, main, runDoctor, type Check } from '../../../src/commands/doctor';
import type { AgentProgram } from '../../../src/investigate/readerrun';
import { allowlistHash, defaultConfig, saveConfig } from '../../../src/lib/config';
import { writeIntegrity } from '../../../src/lib/integrity';
import { hookEntryPath } from '../../../src/lib/paths';
import { capture } from './capture';
import { git, tempHome, write, type TempHome } from '../lifecycle/helpers';

let h: TempHome;
before(() => {
  h = tempHome('harness-doctor-');
});
after(() => h.cleanup());

const byName = (checks: Check[], name: string) => checks.find((c) => c.name === name)!;

test('doctor on an empty HARNESS_HOME: readable report, no crash, exit 0, every expected check present', async () => {
  fs.rmSync(h.harnessHome, { recursive: true, force: true });
  const r = await runDoctor();
  const names = r.checks.map((c) => c.name);
  for (const n of ['node', 'built', 'integrity', 'config', 'db-allowlist', 'scanner:ast-grep', 'scanner:repo-tools', 'scanner:sqlcmd', 'scanner:semgrep', 'hooks:devin', 'hooks:claude', 'hooks:codex', 'state-repo', 'codex-hooks-trusted']) {
    assert.ok(names.includes(n), `check ${n} present`);
  }
  assert.equal(byName(r.checks, 'node').status, 'ok');
  assert.equal(byName(r.checks, 'built').status, 'ok');
  assert.match(byName(r.checks, 'built').message, /\/dist\/src\/hook\.js$/, 'absolute forward-slash hook path');
  assert.equal(byName(r.checks, 'integrity').status, 'warn');
  assert.match(byName(r.checks, 'integrity').message, /not yet signed: run install/);
  assert.equal(byName(r.checks, 'config').status, 'warn');
  assert.match(byName(r.checks, 'db-allowlist').message, /empty: every database command is denied until you mark a test server/);
  assert.equal(byName(r.checks, 'state-repo').status, 'warn');
  for (const c of r.checks) if (c.status !== 'ok') assert.ok(c.fix, `${c.name} has a fix hint`);
  assert.equal(r.summary.fail, 0);
  assert.equal(r.ok, true);
  const text = formatDoctor(r);
  assert.match(text, /\d+ ok, \d+ warnings?, 0 failures/);
  const cli = await capture(() => main([]));
  assert.equal(cli.code, 0);
  assert.match(cli.stdout, /doctor/);
  const json = await capture(() => main(['--json']));
  assert.equal(json.code, 0);
  assert.equal(JSON.parse(json.stdout).ok, true);
});

test('doctor --fix creates the private state repository; a remote is reported', async () => {
  const r = await runDoctor({ fix: true });
  assert.equal(byName(r.checks, 'state-repo').status, 'ok');
  assert.ok(fs.existsSync(path.join(h.harnessHome, '.git')));
  const again = await runDoctor();
  assert.equal(byName(again.checks, 'state-repo').status, 'ok');
  assert.match(byName(again.checks, 'state-repo').message, /no remote/);
  git(h.harnessHome, ['remote', 'add', 'origin', 'https://example.invalid/private.git']);
  const withRemote = await runDoctor();
  assert.equal(byName(withRemote.checks, 'state-repo').status, 'warn');
  assert.match(byName(withRemote.checks, 'state-repo').message, /has a remote/);
  git(h.harnessHome, ['remote', 'remove', 'origin']);
});

test('doctor with a config: hooks found by the harness hook path, Codex heartbeat, allowlist hash mismatch', async () => {
  const c = defaultConfig({ setting: 'team', agents: ['claude', 'codex'], workspaceRoot: h.workspace });
  c.db.allowlist = [{ server: 'localhost,1433', database: 'shop_test', marked: 'test' }];
  c.db.markedHash = allowlistHash(c);
  c.db.markedAt = new Date().toISOString();
  saveConfig(c);
  writeIntegrity();
  const hook = hookEntryPath();
  write(
    path.join(h.userHome, '.claude', 'settings.json'),
    `// comments are fine\n{ "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "node \\"${hook}\\" PreToolUse", "timeout": 20 }] }], "Stop": [{ "hooks": [{ "type": "command", "command": "node \\"${hook}\\" Stop" }] }] }, }\n`,
  );
  write(path.join(h.userHome, '.codex', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'node /opt/other/hook.js' }] }] } }));
  const r = await runDoctor();
  assert.equal(byName(r.checks, 'integrity').status, 'ok');
  assert.equal(byName(r.checks, 'config').status, 'ok');
  assert.match(byName(r.checks, 'config').message, /team setting; agents claude, codex/);
  assert.equal(byName(r.checks, 'db-allowlist').status, 'ok');
  assert.match(byName(r.checks, 'db-allowlist').message, /localhost,1433\/shop_test=test/);
  assert.equal(byName(r.checks, 'hooks:claude').status, 'ok');
  assert.match(byName(r.checks, 'hooks:claude').message, /PreToolUse, Stop/);
  assert.equal(byName(r.checks, 'hooks:codex').status, 'fail', 'registered hooks do not run the harness');
  assert.equal(r.checks.some((x) => x.name === 'hooks:devin'), false, 'only configured agents are checked');
  assert.equal(byName(r.checks, 'codex-hooks-trusted').status, 'warn');
  assert.match(byName(r.checks, 'codex-hooks-trusted').fix!, /\/hooks/);
  assert.equal(r.ok, false);
  const cli = await capture(() => main([]));
  assert.equal(cli.code, 1);

  write(heartbeatPath('codex'), JSON.stringify({ agent: 'codex', at: '2026-10-19T08:00:00Z', sessionId: 's1' }));
  // the allowlist edited by hand: hash mismatch is a failure
  c.db.allowlist.push({ server: 'prod-sql', marked: 'test' });
  saveConfig(c);
  writeIntegrity();
  const r2 = await runDoctor();
  assert.equal(byName(r2.checks, 'codex-hooks-trusted').status, 'ok');
  assert.equal(byName(r2.checks, 'db-allowlist').status, 'fail');
  assert.match(byName(r2.checks, 'db-allowlist').message, /edited outside/);
  // an unparsable settings file is a failure with a hint, not a crash
  write(path.join(h.userHome, '.codex', 'hooks.json'), '{ not json');
  const r3 = await runDoctor();
  assert.equal(byName(r3.checks, 'hooks:codex').status, 'fail');
  assert.match(byName(r3.checks, 'hooks:codex').message, /does not parse/);
});

test('whether a second reader can be started: one line per installed agent, a warning with the way on when its command line is not found', () => {
  assert.deepEqual(checkReader(null), [], 'nothing is said before an install');
  const c = defaultConfig({ setting: 'team', workspaceRoot: h.workspace, agents: ['devin', 'claude'] });
  const checks = checkReader(c, (a) => (a === 'claude' ? [{ program: '/usr/local/bin/claude', by: 'path' }] : []), () => 'unknown');
  assert.deepEqual(checks.map((x) => [x.name, x.status]), [['reader-devin', 'warn'], ['reader-claude', 'ok']]);
  assert.equal(checks[1].message, 'a second reader can be started with Claude Code: /usr/local/bin/claude');
  assert.match(checks[0].message, /^no `devin` command was found on this machine \(nor `devin-fed`, as an organisation's edition is called\): it is not on PATH, /);
  assert.match(checks[0].message, /cannot start a second reader with Devin: the second reading is done by a subagent or in the same session, and the report says which\.$/);
  assert.equal(checks[0].fix, 'install the Devin command-line tool, run `devin auth login` once, then run harness doctor again');
  // found, but not on PATH: the line says where
  const off = checkReader(c, (a) => (a === 'devin' ? [{ program: '/home/ana/.local/bin/devin', by: 'install' }] : [{ program: '/opt/claude', by: 'session' }]), () => 'unknown', () => true);
  assert.equal(off[0].message, 'a second reader can be started with Devin: /home/ana/.local/bin/devin (not on PATH; found where its installer puts it); a reader has worked in the folder they start in');
  assert.equal(off[1].message, 'a second reader can be started with Claude Code: /opt/claude (not on PATH; it is the program this session runs from)');
});

test('whether a second reader can be started: a command line that nobody is signed in to is a warning that names the one step', () => {
  const c = defaultConfig({ setting: 'team', workspaceRoot: h.workspace, agents: ['devin', 'claude'] });
  const find = (a: string): AgentProgram[] => [{ program: `/opt/bin/${a}`, by: 'path' }];
  const asked: string[] = [];
  const out = checkReader(c, find, (a, program) => {
    asked.push(`${a} ${program}`);
    return a === 'devin' ? 'out' : 'unknown';
  });
  assert.deepEqual(asked, ['devin /opt/bin/devin', 'claude /opt/bin/claude'], 'each found command line is asked once');
  assert.deepEqual(out.map((x) => [x.name, x.status]), [['reader-devin', 'warn'], ['reader-claude', 'ok']]);
  assert.match(out[0].message, /^the Devin command line is here \(\/opt\/bin\/devin\) and nobody is signed in to it \(`devin auth status` says so\)\./);
  assert.match(out[0].message, /starts no second reader with it/);
  assert.equal(out[0].fix, 'run `devin auth login` once in a terminal of your own, then run harness doctor again');
  assert.equal(out[1].message, 'a second reader can be started with Claude Code: /opt/bin/claude', 'an answer that says nothing either way changes nothing');
  // signed in: the line says so
  const signed = checkReader(c, find, () => 'in', () => true);
  assert.deepEqual(signed.map((x) => x.status), ['ok', 'ok']);
  assert.equal(signed[0].message, 'a second reader can be started with Devin: /opt/bin/devin; signed in; a reader has worked in the folder they start in');
  // signed in, and no reader has worked yet in the folder Devin's readers start in: the one step is named until one has
  const room = path.join(h.harnessHome, 'reader-room');
  const fresh = checkReader(c, find, () => 'in', () => false);
  assert.deepEqual(fresh.map((x) => x.status), ['warn', 'ok'], 'only Devin asks to trust a folder');
  assert.equal(fresh[0].message, `a second reader can be started with Devin: /opt/bin/devin; signed in. No reader has worked yet in the folder they start in (${room}): Devin's command line works without a person only in a folder it was told to trust.`);
  assert.equal(fresh[0].fix, `once, in a terminal of your own: cd "${room}", then \`devin\`, yes to its question about trusting the folder, then leave it (/exit). The first reading after that shows that it worked, and this line then says so`);
  assert.ok(fs.existsSync(path.join(room, 'README.txt')), 'the folder is there for that step');
});

test('whether a second reader can be started: an organisation\'s edition (devin-fed) that is signed in is the one named, whatever `devin` beside it says', () => {
  const c = defaultConfig({ setting: 'team', workspaceRoot: h.workspace, agents: ['devin'] });
  // as on the laptop this came from: a `devin` program that is not signed in, and `devin-fed` on PATH that is
  const both = (): AgentProgram[] => [
    { program: 'C:\\Apps\\Devin\\resources\\bin\\devin.exe', by: 'session' },
    { program: 'C:\\Users\\ana\\AppData\\Local\\devin\\fed\\bin\\devin-fed.exe', by: 'path' },
  ];
  const fed = checkReader(c, both, (_a, program) => (/devin-fed\.exe$/.test(program) ? 'in' : 'out'), () => true);
  assert.deepEqual(fed.map((x) => [x.name, x.status]), [['reader-devin', 'ok']]);
  assert.equal(fed[0].message, 'a second reader can be started with Devin: C:\\Users\\ana\\AppData\\Local\\devin\\fed\\bin\\devin-fed.exe; signed in; a reader has worked in the folder they start in');
  // before a reader has worked in their folder: the step names the edition's own command
  const first = checkReader(c, both, (_a, program) => (/devin-fed\.exe$/.test(program) ? 'in' : 'out'), () => false);
  assert.equal(first[0].status, 'warn');
  assert.match(first[0].fix ?? '', /then `devin-fed`, yes to its question about trusting the folder/);
  // nobody is signed in to either: both are named, and the step names both commands
  const none = checkReader(c, both, () => 'out');
  assert.equal(none[0].status, 'warn');
  assert.match(none[0].message, /^the Devin command lines are here \(C:\\Apps\\Devin\\resources\\bin\\devin\.exe, C:\\Users\\ana\\AppData\\Local\\devin\\fed\\bin\\devin-fed\.exe\) and nobody is signed in to them \(`devin auth status` and `devin-fed auth status` say so\)\./);
  assert.equal(none[0].fix, 'run `devin auth login` or `devin-fed auth login` (the one your organisation uses) once in a terminal of your own, then run harness doctor again');
});

test('hookCommands collects command strings under every event', () => {
  const doc = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'a' }, { type: 'command', command: 'b' }] }], Stop: [{ hooks: [{ command: 'c' }] }] }, other: { command: 'ignored' } };
  assert.deepEqual(hookCommands(doc), [
    { event: 'PreToolUse', command: 'a' },
    { event: 'PreToolUse', command: 'b' },
    { event: 'Stop', command: 'c' },
  ]);
  assert.deepEqual(hookCommands(null), []);
  assert.deepEqual(hookCommands({ hooks: 'nope' }), []);
});
