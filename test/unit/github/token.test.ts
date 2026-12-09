/**
 * The GitHub token (src/github/token.ts) and `harness github token`
 * (src/commands/github.ts): the store under the harness home (mode 0600, one
 * host), the order every caller resolves it in (the host's environment
 * variable, then the kept token, then `gh` for github.com), the one warning
 * when the environment wins, and that neither the command nor a failure ever
 * prints the token. The HTTP layer is mocked (never the network).
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tempHome, type TempHome } from '../lifecycle/helpers';
import { capture, withTty } from '../commands/capture';
import { setHttpGet } from '../../../src/lib/http';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { GITHUB_COM, type GithubHost } from '../../../src/github/api';
import { clearGithubCredentials, githubCredentialsPath, githubTokenEnvNames, loadGithubCredentials, resolveGithubToken, saveGithubCredentials } from '../../../src/github/token';
import { main as github } from '../../../src/commands/github';

// Any HTTP call not mocked by a test fails here instead of reaching the network.
setHttpGet(async () => {
  throw new Error('network disabled in tests');
});

const STORED = 'stored-token-value-not-real';
const ENVTOK = 'env-token-value-not-real-1234';
const GHE: GithubHost = { host: 'github.example.test', web: 'https://github.example.test', api: 'https://github.example.test/api/v3', enterprise: true };
const ENV_NAMES = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'MY_GHE_TOKEN'];
const noGh = () => ({ code: 1, stdout: '' });

let h: TempHome;
const savedEnv: Record<string, string | undefined> = {};

before(() => {
  h = tempHome('harness-github-token-');
  for (const n of ENV_NAMES) {
    savedEnv[n] = process.env[n];
    delete process.env[n];
  }
});

after(() => {
  for (const n of ENV_NAMES) {
    if (savedEnv[n] === undefined) delete process.env[n];
    else process.env[n] = savedEnv[n];
  }
  h.cleanup();
});

function enterprise(): void {
  saveConfig(defaultConfig({ workspaceRoot: h.workspace, github: { baseUrl: 'https://github.example.test' } }));
}

test('the store: ~/.harness/secrets/github.json holds { host, token, savedAt }, mode 0600 in a 0700 folder; clear removes it', () => {
  assert.equal(loadGithubCredentials(), null);
  const file = saveGithubCredentials({ host: 'GitHub.Example.Test', token: STORED }, new Date('2026-11-12T10:00:00.000Z'));
  assert.equal(file, path.join(h.harnessHome, 'secrets', 'github.json'));
  assert.equal(file, githubCredentialsPath());
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { host: 'github.example.test', token: STORED, savedAt: '2026-11-12T10:00:00.000Z' });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    // a file that was there with wider permissions is narrowed
    fs.chmodSync(file, 0o644);
    saveGithubCredentials({ host: 'github.example.test', token: STORED });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.deepEqual(loadGithubCredentials()?.host, 'github.example.test');
  assert.equal(clearGithubCredentials(), true);
  assert.equal(clearGithubCredentials(), false);
  assert.equal(loadGithubCredentials(), null);
  fs.writeFileSync(file, '{"token":"x"}');
  assert.equal(loadGithubCredentials(), null, 'a file without a host is not a credential');
  fs.rmSync(file);
});

test('the variables: GITHUB_TOKEN and GH_TOKEN are for github.com, GH_ENTERPRISE_TOKEN and GITHUB_ENTERPRISE_TOKEN for any other host', () => {
  assert.deepEqual(githubTokenEnvNames(GITHUB_COM), ['GITHUB_TOKEN', 'GH_TOKEN']);
  assert.deepEqual(githubTokenEnvNames(GHE), ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']);
  assert.deepEqual(resolveGithubToken(GHE, { GITHUB_TOKEN: 'a-github-com-token', GH_TOKEN: 'b' }, { gh: noGh }), null, 'a github.com token is never sent to the enterprise host');
  assert.deepEqual(resolveGithubToken(GITHUB_COM, { GH_ENTERPRISE_TOKEN: 'c' }, { gh: noGh }), null, 'and the other way round');
  assert.deepEqual(resolveGithubToken(GHE, { GITHUB_ENTERPRISE_TOKEN: ' c ' }, { gh: noGh }), { token: 'c', source: 'env', envName: 'GITHUB_ENTERPRISE_TOKEN' });
  assert.deepEqual(resolveGithubToken(GITHUB_COM, { GH_TOKEN: 'd' }, { gh: noGh }), { token: 'd', source: 'env', envName: 'GH_TOKEN' });
});

test('the order: the environment wins over the kept token with one warning line; the kept token is for its own host only; gh is asked last and for github.com only', async () => {
  saveGithubCredentials({ host: 'github.example.test', token: STORED });
  assert.deepEqual(resolveGithubToken(GHE, {}, { gh: noGh }), { token: STORED, source: 'stored' });
  assert.equal(resolveGithubToken(GITHUB_COM, {}, { gh: noGh }), null, 'a token kept for another host is never used');
  assert.deepEqual(resolveGithubToken(GITHUB_COM, {}, { gh: () => ({ code: 0, stdout: 'gh-token\n' }) }), { token: 'gh-token', source: 'gh' });
  assert.equal(resolveGithubToken(GHE, {}, { gh: () => ({ code: 0, stdout: 'gh-token\n' }) })?.source, 'stored', 'gh is not asked for the enterprise host');
  // the environment wins, and says so once
  const first = await capture(async () => (resolveGithubToken(GHE, { GH_ENTERPRISE_TOKEN: ENVTOK }, { gh: noGh })?.source === 'env' ? 0 : 1));
  assert.equal(first.code, 0);
  assert.match(first.stderr, /^warning: the GitHub token comes from the environment variable GH_ENTERPRISE_TOKEN, which every agent command inherits, and it wins over the token `harness github token set` keeps; remove the variable to use the kept one\.\n$/);
  assert.ok(!first.stderr.includes(ENVTOK) && !first.stderr.includes(STORED));
  const second = await capture(async () => (resolveGithubToken(GHE, { GH_ENTERPRISE_TOKEN: ENVTOK }, { gh: noGh }) ? 0 : 1));
  assert.equal(second.stderr, '', 'one warning per run');
  clearGithubCredentials();
  assert.equal(resolveGithubToken(GHE, {}, { gh: () => ({ code: 0, stdout: 'gh-token\n' }) }), null);
});

test('github token set: needs a terminal (or --from-env <NAME>), refuses what cannot be a token, keeps it for the configured host, never prints it', async () => {
  enterprise();
  // no terminal: refused, nothing asked, nothing kept
  await withTty(false, false, async () => {
    const r = await capture(() => github(['token', 'set']));
    assert.equal(r.code, 2);
    assert.match(r.stderr, /run it in your own terminal \(it asks for the token without showing it\), or use --from-env <NAME>/);
  });
  assert.equal(loadGithubCredentials(), null);
  // --from-env takes the NAME of a variable, never a value
  let r = await capture(() => github(['token', 'set', '--from-env', 'MY_GHE_TOKEN']));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /MY_GHE_TOKEN is not set in this terminal/);
  r = await capture(() => github(['token', 'set', '--from-env', 'not a name!']));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /give the NAME of the environment variable/);
  for (const bad of ['tiny-tok-1', 'has a space inside the token value', 'line\nbreak-in-the-token-value-1234']) {
    process.env.MY_GHE_TOKEN = bad;
    r = await capture(() => github(['token', 'set', '--from-env', 'MY_GHE_TOKEN']));
    assert.equal(r.code, 2, bad);
    assert.match(r.stderr, /does not look like a GitHub token .*; nothing changed/);
    assert.ok(!r.stderr.includes(bad) && !r.stdout.includes(bad), 'the value is not echoed');
    assert.equal(loadGithubCredentials(), null);
  }
  process.env.MY_GHE_TOKEN = STORED;
  r = await capture(() => github(['token', 'set', '--from-env', 'MY_GHE_TOKEN']));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Kept the GitHub token for github\.example\.test in .*secrets.github\.json \(agents can neither read nor change it\)\. Check it: harness github token status/);
  assert.ok(!r.stdout.includes(STORED) && !r.stderr.includes(STORED), 'the token is never printed');
  assert.deepEqual([loadGithubCredentials()?.host, loadGithubCredentials()?.token], ['github.example.test', STORED]);
  delete process.env.MY_GHE_TOKEN;
  // a bare --from-env reads the host's own variable, and the command says to remove it afterwards
  process.env.GH_ENTERPRISE_TOKEN = ENVTOK;
  r = await capture(() => github(['token', 'set', '--from-env']));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Now remove GH_ENTERPRISE_TOKEN from your user environment variables/);
  assert.equal(loadGithubCredentials()?.token, ENVTOK);
  assert.ok(!r.stdout.includes(ENVTOK));
  delete process.env.GH_ENTERPRISE_TOKEN;
  // usage
  r = await capture(() => github(['token']));
  assert.equal(r.code, 2);
  r = await capture(() => github(['token', 'print']));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown action print \(set, status or clear\)/);
  r = await capture(() => github(['token', 'clear']));
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Removed the GitHub token the harness kept/);
  r = await capture(() => github(['token', 'clear']));
  assert.match(r.stdout, /The harness kept no GitHub token/);
});

test('github token status: the host, where the token comes from and the login it belongs to (GET /user), never the token', async () => {
  enterprise();
  let r = await capture(() => github(['token', 'status']));
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'GitHub host: github.example.test (github.baseUrl), API https://github.example.test/api/v3\nKept token: none.\nToken in use: none. Run: harness github token set\n');
  saveGithubCredentials({ host: 'github.example.test', token: STORED }, new Date('2026-11-12T10:00:00.000Z'));
  const seen: Array<{ url: string; auth: string }> = [];
  let restore = setHttpGet(async (url, headers) => {
    seen.push({ url, auth: headers.Authorization });
    return { status: 200, headers: { 'x-oauth-scopes': 'repo, read:org' }, body: JSON.stringify({ login: 'alice' }) };
  });
  try {
    r = await capture(() => github(['token', 'status']));
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(seen, [{ url: 'https://github.example.test/api/v3/user', auth: `Bearer ${STORED}` }]);
    assert.match(r.stdout, /Kept token: yes, for github\.example\.test, saved 2026-11-12 \(/);
    assert.match(r.stdout, /Token in use: the kept one\.\nLogin: alice\nEnds: no end date reported by GitHub\.\nScopes: repo, read:org \(the harness only reads/);
    assert.ok(!r.stdout.includes(STORED) && !r.stderr.includes(STORED), 'the token is never printed');
    // the environment wins and is named, with the note that agents inherit it
    process.env.GH_ENTERPRISE_TOKEN = ENVTOK;
    r = await capture(() => github(['token', 'status']));
    assert.match(r.stdout, /Token in use: the environment variable GH_ENTERPRISE_TOKEN \(it wins over a kept token, and every agent command inherits it/);
    assert.equal(seen[1].auth, `Bearer ${ENVTOK}`);
    assert.ok(!r.stdout.includes(ENVTOK) && !r.stderr.includes(ENVTOK));
    delete process.env.GH_ENTERPRISE_TOKEN;
    // a fine-grained token: no scopes, an end date
    setHttpGet(async () => ({ status: 200, headers: { 'github-authentication-token-expiration': '2099-01-31 00:00:00 UTC' }, body: JSON.stringify({ login: 'alice' }) }));
    r = await capture(() => github(['token', 'status']));
    assert.match(r.stdout, /Ends: 2099-01-31 \(in \d+ days; then make a new one with the same settings/);
    assert.match(r.stdout, /Scopes: none reported, so this is a fine-grained token\. It must be owned by the organisation that owns the repositories/);
  } finally {
    setHttpGet(restore);
  }
  // a token GitHub refuses: exit 1 with what to do, and still no token
  restore = setHttpGet(async () => ({ status: 401, headers: {}, body: `{"message":"Bad credentials for ${STORED}"}` }));
  try {
    r = await capture(() => github(['token', 'status']));
    assert.equal(r.code, 1);
    assert.match(r.stdout, /Check failed: GitHub answered 401 for the token check \(the token was not accepted/);
    assert.ok(!r.stdout.includes(STORED));
  } finally {
    setHttpGet(restore);
  }
  // a token kept for another host is said, and not used (an empty PATH: for github.com `gh auth token` is asked last, and this test must not depend on a gh login of the machine it runs on)
  saveConfig(defaultConfig({ workspaceRoot: h.workspace }));
  const pathBefore = process.env.PATH;
  process.env.PATH = path.join(h.root, 'no-programs-here');
  try {
    r = await capture(() => github(['token', 'status']));
  } finally {
    process.env.PATH = pathBefore;
  }
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Token in use: none\. Run: harness github token set\n$/);
  assert.match(r.stdout, /^GitHub host: github\.com \(github\.baseUrl is not set\), API https:\/\/api\.github\.com\n/);
  assert.match(r.stdout, /Kept token: for github\.example\.test, not for github\.com, so it is not used/);
  clearGithubCredentials();
  // a github.baseUrl that is not valid stops the command before any token is read or sent
  const cfgFile = path.join(h.harnessHome, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')), github: { baseUrl: 'http://github.example.test' } }));
  r = await capture(() => github(['token', 'status']));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /github\.baseUrl must start with https/);
});
