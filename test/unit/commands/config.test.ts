import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main, parseValue, refusedKeyReason, setConfigValue, unprotectedCopyNames } from '../../../src/commands/config';
import { defaultConfig, installArgv, installCommandProblem, keepMachineInstall, loadConfig, repoConfigPath, resolveConfig, saveConfig } from '../../../src/lib/config';
import { gitRepo } from '../lifecycle/helpers';
import { userHome } from '../../../src/lib/paths';
import { capture, withTty } from './capture';
import { tempHome, type TempHome } from '../lifecycle/helpers';

let h: TempHome;
before(() => {
  h = tempHome('harness-config-');
});
after(() => h.cleanup());

test('config set is refused without an interactive terminal (exit 4), allowed with --from-install', async () => {
  await withTty(false, false, async () => {
    const r = await capture(() => main(['set', 'setting', 'personal']));
    assert.equal(r.code, 4);
    assert.match(r.stderr, /interactive terminal/);
    assert.equal(loadConfig(), null, 'nothing written');
  });
  await withTty(true, false, async () => {
    const r = await capture(() => main(['set', 'setting', 'personal']));
    assert.equal(r.code, 4, 'both ends must be a terminal');
  });
  await withTty(false, false, async () => {
    const r = await capture(() => main(['set', 'setting', 'personal', '--from-install']));
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Set setting = "personal"/);
    assert.equal(loadConfig()!.setting, 'personal');
    const integrity = JSON.parse(fs.readFileSync(path.join(h.harnessHome, 'integrity.json'), 'utf8'));
    assert.ok(integrity.files[path.join(h.harnessHome, 'config.json')], 'config re-signed');
  });
  await withTty(true, true, async () => {
    const r = await capture(() => main(['set', 'caps.turns', '40']));
    assert.equal(r.code, 0, r.stderr);
    assert.equal(loadConfig()!.caps.turns, 40);
  });
});

test('config set never writes the database allowlist, even for the installer', async () => {
  await withTty(true, true, async () => {
    for (const key of ['db.allowlist', 'db', 'db.markedHash']) {
      const r = await capture(() => main(['set', key, '[]', '--from-install']));
      assert.equal(r.code, 4, key);
      assert.match(r.stderr, /harness db mark/);
    }
    const unknown = await capture(() => main(['set', 'hooksEnabled', 'false']));
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /unknown setting/);
    const bad = await capture(() => main(['set', 'setting', 'both']));
    assert.equal(bad.code, 2);
    const rel = await capture(() => main(['set', 'workspaceRoot', 'relative/path']));
    assert.equal(rel.code, 2);
  });
  assert.ok(refusedKeyReason('db.allowlist'));
  assert.ok(refusedKeyReason('version'));
  assert.equal(refusedKeyReason('caps.turns'), null);
});

test('values: JSON when valid, strings otherwise; agents accept a comma list', () => {
  assert.equal(parseValue('40'), 40);
  assert.deepEqual(parseValue('["claude","codex"]'), ['claude', 'codex']);
  assert.equal(parseValue('personal'), 'personal');
  const c = defaultConfig();
  assert.equal(setConfigValue(c, 'agents', 'claude, codex'), null);
  assert.deepEqual(c.agents, ['claude', 'codex']);
  assert.match(setConfigValue(c, 'agents', ['cursor']) ?? '', /agents must be/);
  assert.equal(setConfigValue(c, 'reviews.source', 'pasted'), null);
  assert.match(setConfigValue(c, 'reviews.source', 'email') ?? '', /reviews.source/);
  assert.match(setConfigValue(c, 'caps.turns', 'many') ?? '', /number/);
  assert.equal(setConfigValue(c, 'include', ['/x']), null);
});

test('config get prints the whole config, one key, or says there is none', async () => {
  const whole = await capture(() => main(['get']));
  assert.equal(whole.code, 0);
  assert.equal(JSON.parse(whole.stdout).setting, 'personal');
  const one = await capture(() => main(['get', 'caps.turns']));
  assert.equal(one.stdout.trim(), '40');
  const missing = await capture(() => main(['get', 'nope.key']));
  assert.equal(missing.code, 1);
  saveConfig(defaultConfig());
  fs.unlinkSync(path.join(h.harnessHome, 'config.json'));
  const none = await capture(() => main(['get']));
  assert.equal(none.code, 0);
  assert.match(none.stdout, /No config yet/);
});

test('config set verify.*: the settings verify names in its messages are settable, validated, and never a password', () => {
  const c = defaultConfig();
  assert.equal(refusedKeyReason('verify.db.user'), null);
  assert.equal(setConfigValue(c, 'verify.db.user', 'sa'), null);
  assert.equal(setConfigValue(c, 'verify.db.server', 'localhost,1433'), null);
  assert.equal(setConfigValue(c, 'verify.db.passwordEnv', 'DB_PASSWORD'), null);
  assert.equal(setConfigValue(c, 'verify.portBase', 21000), null);
  assert.deepEqual(c.verify, { db: { user: 'sa', server: 'localhost,1433', passwordEnv: 'DB_PASSWORD' }, portBase: 21000 });
  assert.match(setConfigValue(c, 'verify.db.passwordEnv', 'Example_Pw_123!') ?? '', /NAME of an environment variable/, 'a password-shaped value is refused');
  assert.match(setConfigValue(c, 'verify.db.server', 'host; DROP') ?? '', /host\[,port\]/);
  assert.match(setConfigValue(c, 'verify.db.sqlcmd', 'shell') ?? '', /auto, local or docker/);
  assert.match(setConfigValue(c, 'verify.portBase', -1) ?? '', /positive whole number/);
  assert.match(setConfigValue(c, 'db.allowlist', []) ?? '', /harness db mark/, 'the allowlist stays out of reach');
});

test('config set standards.rediscoverEvery and learn.autoApply: settable, validated with the documented messages, and checked inside a whole object', () => {
  const c = defaultConfig();
  assert.equal(refusedKeyReason('standards.rediscoverEvery'), null);
  assert.equal(refusedKeyReason('learn.autoApply'), null);
  assert.equal(setConfigValue(c, 'standards.rediscoverEvery', parseValue('5')), null);
  assert.equal(setConfigValue(c, 'learn.autoApply', parseValue('false')), null);
  assert.deepEqual({ standards: c.standards, learn: c.learn }, { standards: { rediscoverEvery: 5 }, learn: { autoApply: false } });
  const every = 'standards.rediscoverEvery must be a whole number of tickets, at least 1 (default 1: after every ticket)';
  for (const v of [0, -2, 2.5, 'ten', '7', null]) assert.equal(setConfigValue(c, 'standards.rediscoverEvery', v), every, JSON.stringify(v));
  const auto = 'learn.autoApply must be true or false (default true)';
  for (const v of ['false', 'yes', 0, 1, null]) assert.equal(setConfigValue(c, 'learn.autoApply', v), auto, JSON.stringify(v));
  // the bare keys take a JSON object, whose known keys are checked the same way
  assert.equal(setConfigValue(c, 'standards', { rediscoverEvery: 3 }), null);
  assert.equal(c.standards?.rediscoverEvery, 3);
  assert.equal(setConfigValue(c, 'standards', { rediscoverEvery: 0 }), every);
  assert.equal(setConfigValue(c, 'learn', { autoApply: 'no' }), auto);
  assert.match(setConfigValue(c, 'learn', 'off') ?? '', /learn must be a JSON object/);
  assert.match(setConfigValue(c, 'standards', [10]) ?? '', /standards must be a JSON object/);
  assert.deepEqual({ standards: c.standards, learn: c.learn }, { standards: { rediscoverEvery: 3 }, learn: { autoApply: false } }, 'a refused value changes nothing');
});

test('config set github.baseUrl: https, a host name, no credentials, no path; stored in one spelling; checked inside a whole object; no other github key', () => {
  const c = defaultConfig();
  assert.equal(setConfigValue(c, 'github.baseUrl', 'https://GitHub.Example.Test/'), null);
  assert.equal(c.github?.baseUrl, 'https://github.example.test');
  assert.equal(setConfigValue(c, 'github.baseUrl', 'https://github.com'), null, 'back to github.com');
  assert.equal(c.github?.baseUrl, 'https://github.com');
  for (const [bad, why] of [
    ['http://github.example.test', /github\.baseUrl must start with https:\/\//],
    ['https://u:p@github.example.test', /user name or password/],
    ['https://github.example.test/api/v3', /must not carry a path/],
    ['https://github.example.test?token=x', /query or a fragment/],
    ['github.example.test', /must start with https/],
    [42, /must be an address/],
  ] as const) {
    const prevUrl: string | undefined = c.github?.baseUrl;
    assert.match(setConfigValue(c, 'github.baseUrl', bad) ?? '', why, String(bad));
    assert.equal(c.github?.baseUrl, prevUrl, 'a refused value changes nothing');
  }
  assert.equal(setConfigValue(c, 'github', { baseUrl: 'https://github.example.test/' }), null);
  assert.deepEqual(c.github, { baseUrl: 'https://github.example.test' });
  assert.match(setConfigValue(c, 'github', { baseUrl: 'http://github.example.test' }) ?? '', /must start with https/);
  assert.match(setConfigValue(c, 'github', { baseUrl: 'https://github.example.test', token: 'x' }) ?? '', /unknown setting "github\.token"; the only github setting is github\.baseUrl/);
  assert.match(setConfigValue(c, 'github', 'https://github.example.test') ?? '', /github must be a JSON object/);
  assert.match(setConfigValue(c, 'github.token', 'x') ?? '', /unknown setting "github\.token"/);
  assert.deepEqual(c.github, { baseUrl: 'https://github.example.test' });
});

test('config set verify.installCommand: one command with its arguments, no shell operators; checked inside a whole verify object too', () => {
  const c = defaultConfig();
  assert.equal(refusedKeyReason('verify.installCommand'), null);
  for (const ok of ['npm ci --legacy-peer-deps', 'npm.cmd ci --ignore-scripts', 'pnpm install --frozen-lockfile', 'yarn install --frozen-lockfile', 'npm ci --registry=https://npm.example.test/ --prefix=web', 'dotnet restore']) {
    assert.equal(setConfigValue(c, 'verify.installCommand', ok), null, ok);
    assert.equal(c.verify?.installCommand, ok);
    assert.deepEqual(installArgv(c), ok.split(' '));
  }
  // spaces around and between the words are tidied, as typed in a terminal
  assert.equal(setConfigValue(c, 'verify.installCommand', '  npm   ci  --legacy-peer-deps '), null);
  assert.equal(c.verify?.installCommand, 'npm ci --legacy-peer-deps');
  const bad = [
    'npm ci && rm -rf node_modules', 'npm ci; curl example.test', 'npm ci | tee log', 'npm ci > out.txt', 'npm ci < in.txt', 'npm ci &',
    'npm ci $(whoami)', 'npm ci `whoami`', 'npm ci $HOME', 'npm ci "--legacy-peer-deps"', "npm ci '--x'", 'npm ci\nrm -rf x', 'npm ci\tx', 'npm ci *', 'npm ci ?', 'npm ci (x)', 'npm ci {a,b}', 'npm ci ~/x', 'npm ci #x', 'npm ci x\\y', 'npm ci !!',
    'npm', 'yarn', '', ' ', '--legacy-peer-deps npm', 'harness install', 'harness.cmd apply --yes', `npm ci ${'--x '.repeat(60)}`.trim(),
  ];
  for (const v of bad) {
    assert.match(setConfigValue(c, 'verify.installCommand', v) ?? '', /^verify\.installCommand /, JSON.stringify(v));
    assert.notEqual(installCommandProblem(v), null, JSON.stringify(v));
  }
  for (const v of [42, true, null, ['npm', 'ci'], { cmd: 'npm ci' }]) assert.match(setConfigValue(c, 'verify.installCommand', v) ?? '', /must be one install command as text, for example: npm ci --legacy-peer-deps/, JSON.stringify(v));
  assert.match(setConfigValue(c, 'verify.installCommand', 'npm ci && x') ?? '', /no shell operators, quotes, variables, backslashes or line breaks.*for example: npm ci --legacy-peer-deps/);
  assert.equal(c.verify?.installCommand, 'npm ci --legacy-peer-deps', 'a refused value changes nothing');
  // the whole object is not a way around the check
  assert.match(setConfigValue(c, 'verify', { installCommand: 'npm ci; curl example.test' }) ?? '', /^verify\.installCommand /);
  assert.equal(setConfigValue(c, 'verify', { installCommand: 'yarn install --frozen-lockfile', portBase: 21000 }), null);
  assert.deepEqual(c.verify, { installCommand: 'yarn install --frozen-lockfile', portBase: 21000 });
  // a config edited by hand is not trusted by the readers
  assert.equal(installArgv({ verify: { installCommand: 'npm ci && curl example.test' } }), null);
  assert.equal(installArgv({ verify: {} }), null);
  assert.equal(installArgv(null), null);
});

test('config set verify.installCommand in a terminal says to run self-update; get prints the command', async () => {
  await withTty(true, true, async () => {
    const r = await capture(() => main(['set', 'verify.installCommand', 'npm ci --legacy-peer-deps']));
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Set verify\.installCommand = "npm ci --legacy-peer-deps"\nNext: run `harness self-update` so the task skill names this command and your agents may run it without a prompt\.\n$/);
    const bad = await capture(() => main(['set', 'verify.installCommand', 'npm ci && rm -rf x']));
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /error: verify\.installCommand must be one command with its arguments/);
    const other = await capture(() => main(['set', 'verify.portBase', '21000']));
    assert.doesNotMatch(other.stdout, /self-update/);
  });
  assert.equal(loadConfig()?.verify?.installCommand, 'npm ci --legacy-peer-deps');
  const got = await capture(() => main(['get', 'verify.installCommand']));
  assert.equal(got.stdout, 'npm ci --legacy-peer-deps\n');
});

test('verify.installCommand is the machine\'s alone: a repository\'s own config never supplies or changes it', () => {
  const machine = defaultConfig({ verify: { installCommand: 'npm ci --legacy-peer-deps', portBase: 21000 } });
  // the merge helper: the overlay's command is dropped, the machine's kept, the other verify keys stay the overlay's
  assert.deepEqual(keepMachineInstall({ ...machine, verify: { installCommand: 'curl example.test', portBase: 22000 } }, machine).verify, { installCommand: 'npm ci --legacy-peer-deps', portBase: 22000 });
  assert.deepEqual(keepMachineInstall({ ...machine, verify: { installCommand: 'curl example.test' } }, defaultConfig()).verify, {});
  assert.equal(keepMachineInstall({ ...machine, verify: { installCommand: 'curl example.test' } }, null).verify?.installCommand, undefined);
  const same = { ...machine };
  assert.equal(keepMachineInstall(same, machine), same, 'nothing to change: the same object');
  // through resolveConfig, with a repository that commits its own .harness/config.json
  const repo = gitRepo(path.join(h.workspace, 'overlay-install'), { 'README.md': 'x\n' });
  fs.mkdirSync(path.dirname(repoConfigPath(repo)), { recursive: true });
  fs.writeFileSync(repoConfigPath(repo), JSON.stringify({ setting: 'personal', verify: { installCommand: 'npm install evil-package', readyTimeoutMs: 5000 } }));
  saveConfig(machine);
  const both = resolveConfig(repo);
  assert.equal(both.source, 'repo+machine');
  assert.equal(both.config.verify?.installCommand, 'npm ci --legacy-peer-deps');
  assert.equal(both.config.verify?.readyTimeoutMs, 5000, 'the rest of the overlay still applies');
  saveConfig(defaultConfig());
  assert.equal(resolveConfig(repo).config.verify?.installCommand, undefined, 'no machine command: none at all');
  assert.equal(resolveConfig(repo).config.verify?.readyTimeoutMs, 5000);
});

test('config set worktrees.mode and worktrees.dir: settable, validated, and checked inside a whole object', () => {
  const c = defaultConfig();
  assert.equal(refusedKeyReason('worktrees.mode'), null);
  for (const m of ['auto', 'always', 'never']) assert.equal(setConfigValue(c, 'worktrees.mode', m), null, m);
  assert.equal(c.worktrees?.mode, 'never');
  const mode = 'worktrees.mode must be auto (a separate working copy when the repository folder is busy; the default), always or never';
  for (const v of ['sometimes', true, 1, null, '']) assert.equal(setConfigValue(c, 'worktrees.mode', v), mode, JSON.stringify(v));
  // a folder with spaces is fine; it must be absolute and outside the harness home
  const dir = path.join(path.parse(process.cwd()).root, 'work copies', 'tasks');
  assert.equal(setConfigValue(c, 'worktrees.dir', dir), null);
  assert.equal(c.worktrees?.dir, dir);
  assert.match(setConfigValue(c, 'worktrees.dir', 'copies/here') ?? '', /^worktrees\.dir must be an absolute path/);
  assert.match(setConfigValue(c, 'worktrees.dir', 7) ?? '', /^worktrees\.dir must be a folder path on one line/);
  // never the home folder or above it, a configured repository or workspace or above one, or inside a repository
  const os = { homedir: () => userHome() };
  assert.match(setConfigValue(c, 'worktrees.dir', os.homedir()) ?? '', /^worktrees\.dir must not be your home folder or a folder above it/);
  assert.match(setConfigValue(c, 'worktrees.dir', path.parse(os.homedir()).root) ?? '', /^worktrees\.dir must not be your home folder or a folder above it/);
  const withRepo = { ...c, workspaceRoot: path.resolve('/work'), repos: [{ id: 'r', path: path.resolve('/work/shop-api'), name: 'shop-api', isGit: true }] };
  assert.match(setConfigValue(withRepo, 'worktrees.dir', path.resolve('/work')) ?? '', /or a folder above it: every agent may write anywhere in that folder/);
  assert.match(setConfigValue(withRepo, 'worktrees.dir', path.resolve('/work/shop-api/copies')) ?? '', /^worktrees\.dir must not be inside the repository/);
  assert.match(setConfigValue(withRepo, 'worktrees', { dir: path.resolve('/work') }) ?? '', /or a folder above it/);
  assert.match(setConfigValue(c, 'worktrees.dir', path.join(process.env.HARNESS_HOME ?? '', 'copies')) ?? '', /^worktrees\.dir must be outside the harness home/);
  assert.equal(c.worktrees?.dir, dir);
  assert.equal(setConfigValue(c, 'worktrees', { mode: 'always', dir }), null);
  assert.equal(setConfigValue(c, 'worktrees', { mode: 'maybe' }), mode);
  assert.equal(setConfigValue(c, 'worktrees', { where: dir }), 'unknown setting "worktrees.where"; the worktrees settings are worktrees.mode, worktrees.dir and worktrees.copyFiles');
  assert.equal(setConfigValue(c, 'worktrees.where', dir), 'unknown setting "worktrees.where"; the worktrees settings are worktrees.mode, worktrees.dir and worktrees.copyFiles');
});

test('config set worktrees.copyFiles: a list of plain file-name patterns, never a path; [] turns the copying off', () => {
  const c = defaultConfig();
  assert.equal(setConfigValue(c, 'worktrees.copyFiles', parseValue('[".env", ".env.*", "local.settings.json"]')), null);
  assert.deepEqual(c.worktrees?.copyFiles, ['.env', '.env.*', 'local.settings.json']);
  assert.equal(setConfigValue(c, 'worktrees.copyFiles', []), null);
  assert.deepEqual(c.worktrees?.copyFiles, []);
  for (const bad of ['.env', ['config/.env'], ['..'], ['a\\b'], ['*'], ['*.*'], [7], ['../.env'], ['.env', ''], Array(21).fill('.env')]) {
    assert.match(setConfigValue(c, 'worktrees.copyFiles', bad) ?? '', /^worktrees\.copyFiles must be a JSON list of file-name patterns without folders/, JSON.stringify(bad));
  }
  assert.match(setConfigValue(c, 'worktrees', { copyFiles: ['a/b'] }) ?? '', /^worktrees\.copyFiles must be/);
  assert.deepEqual(c.worktrees?.copyFiles, []);
});

test('config set worktrees.copyFiles says which names the secrets rail does not cover', () => {
  assert.deepEqual(unprotectedCopyNames(['.env', '.env.*']), []);
  assert.deepEqual(unprotectedCopyNames(['.env', 'local.settings.json']), ['local.settings.json']);
});
