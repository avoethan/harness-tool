/**
 * The shared GitHub client (src/github/api.ts) with the HTTP layer mocked
 * (never the network): which host GitHub is (`github.baseUrl`, machine
 * config only, checked strictly), pull request addresses, one GET (https,
 * the host pinned, a redirect never followed, the status hints, the token
 * never in a message), and paging by `Link` on the same API only.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tempHome, gitRepo } from '../lifecycle/helpers';
import { setHttpGet, type HttpGet } from '../../../src/lib/http';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { checkGithubBaseUrl, configuredGithubHost, GITHUB_COM, githubGet, githubGetPaged, githubHostOf, githubNextLink, githubStatusHint, headerSafeToken, neededPermissions, parseGithubPrUrl, tokenExpiry, daysUntil, type GithubHost } from '../../../src/github/api';

// Any HTTP call not mocked by a test fails here instead of reaching the network.
setHttpGet(async () => {
  throw new Error('network disabled in tests');
});

const TOKEN = 'test-token-value-not-real';
const GHE: GithubHost = { host: 'github.example.test', web: 'https://github.example.test', api: 'https://github.example.test/api/v3', enterprise: true };

interface Seen {
  url: string;
  headers: Record<string, string>;
}

function mock(answers: Record<string, { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> }>, seen: Seen[]): HttpGet {
  return async (url, headers) => {
    seen.push({ url, headers });
    const a = answers[url];
    if (!a) return { status: 404, headers: {}, body: '{"message":"Not Found"}' };
    return { status: a.status ?? 200, headers: a.headers ?? {}, body: a.raw ?? JSON.stringify(a.body ?? {}) };
  };
}

test('github.baseUrl is checked strictly and stored in one spelling: https, a host name, no credentials, no path, no query', () => {
  assert.deepEqual(checkGithubBaseUrl('https://github.example.test'), { ok: true, baseUrl: 'https://github.example.test' });
  assert.deepEqual(checkGithubBaseUrl('https://GitHub.Example.Test/'), { ok: true, baseUrl: 'https://github.example.test' });
  assert.deepEqual(checkGithubBaseUrl('https://github.example.test:8443'), { ok: true, baseUrl: 'https://github.example.test:8443' });
  assert.deepEqual(checkGithubBaseUrl('https://www.github.com/'), { ok: true, baseUrl: 'https://github.com' });
  for (const [bad, why] of [
    ['http://github.example.test', /must start with https/],
    ['github.example.test', /must start with https/],
    ['ftp://github.example.test', /must start with https/],
    ['https://u:p@github.example.test', /user name or password/],
    ['https://u@github.example.test', /user name or password/],
    ['https://github.example.test/api/v3', /must not carry a path/],
    ['https://github.example.test/acme', /must not carry a path/],
    ['https://github.example.test//', /must not carry a path/],
    ['https://github.example.test?x=1', /query or a fragment/],
    ['https://github.example.test/#frag', /query or a fragment/],
    ['https://github.example.test\\@evil.example', /spaces, backslashes or control/],
    ['https://github.example.test evil', /spaces, backslashes or control/],
    ['https://[::1]', /needs a host name/],
    ['https://git_hub.example.test', /needs a host name/],
    ['https://api.github.com', /not the API address/],
    ['https://', /not a valid address/],
    ['', /must be an address/],
    [42, /must be an address/],
    [null, /must be an address/],
  ] as const) {
    const r = checkGithubBaseUrl(bad);
    assert.equal(r.ok, false, `refused: ${String(bad)}`);
    if (!r.ok) {
      assert.match(r.message, why, String(bad));
      assert.match(r.message, /https:\/\/github\.yourcompany\.com/, 'the message shows what a good value looks like');
    }
  }
});

test('the host: unset is github.com with api.github.com; any other host is GitHub Enterprise Server with <baseUrl>/api/v3', () => {
  assert.deepEqual(githubHostOf(undefined), { ok: true, host: GITHUB_COM });
  assert.deepEqual(githubHostOf(''), { ok: true, host: GITHUB_COM });
  assert.deepEqual(githubHostOf('https://github.com'), { ok: true, host: GITHUB_COM });
  assert.equal(GITHUB_COM.api, 'https://api.github.com');
  assert.deepEqual(githubHostOf('https://github.example.test/'), { ok: true, host: GHE });
  const withPort = githubHostOf('https://github.example.test:8443');
  assert.ok(withPort.ok && withPort.host.host === 'github.example.test:8443' && withPort.host.api === 'https://github.example.test:8443/api/v3');
  const bad = githubHostOf('http://github.example.test');
  assert.ok(!bad.ok && /harness config set github\.baseUrl/.test(bad.message), 'a refusal says how the user fixes it');
});

test('the host comes from the machine config only: a repository overlay naming another host is never read; a hand-edited http address is refused', () => {
  const h = tempHome('harness-github-api-');
  const cwd = process.cwd();
  try {
    assert.deepEqual(configuredGithubHost(), { ok: true, host: GITHUB_COM }, 'no config: github.com');
    saveConfig(defaultConfig({ workspaceRoot: h.workspace, github: { baseUrl: 'https://github.example.test' } }));
    // a repository whose own .harness/config.json names another host, and the command run inside it
    const repo = gitRepo(path.join(h.workspace, 'app'), { 'README.md': '# app\n', '.harness/config.json': JSON.stringify({ github: { baseUrl: 'https://evil.example.test' } }) });
    process.chdir(repo);
    assert.deepEqual(configuredGithubHost(), { ok: true, host: GHE });
    // a config edited by hand to an http address or a path is refused at read time, not used
    const cfgFile = path.join(h.harnessHome, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    for (const v of ['http://github.example.test', 'https://github.example.test/api/v3', 'https://u:p@github.example.test']) {
      fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, github: { baseUrl: v } }));
      const r = configuredGithubHost();
      assert.equal(r.ok, false, v);
    }
  } finally {
    process.chdir(cwd);
    h.cleanup();
  }
});

test('a pull request address: the configured host only, with or without a tab; another host is refused with what to set', () => {
  assert.deepEqual(parseGithubPrUrl('https://github.example.test/acme/app/pull/7', GHE), { ok: true, ref: { owner: 'acme', repo: 'app', number: 7 } });
  assert.deepEqual(parseGithubPrUrl('https://github.example.test/acme/app/pull/7/files#diff-1', GHE), { ok: true, ref: { owner: 'acme', repo: 'app', number: 7 } });
  assert.deepEqual(parseGithubPrUrl('https://GITHUB.example.test/Acme/App.js/pull/12/', GHE), { ok: true, ref: { owner: 'Acme', repo: 'App.js', number: 12 } });
  assert.deepEqual(parseGithubPrUrl('https://www.github.com/acme/app/pull/7', GITHUB_COM), { ok: true, ref: { owner: 'acme', repo: 'app', number: 7 } });
  const other = parseGithubPrUrl('https://github.com/acme/app/pull/7', GHE);
  assert.ok(!other.ok);
  if (!other.ok) {
    assert.match(other.message, /is on github\.com, and this machine reads GitHub at github\.example\.test only/);
    assert.match(other.message, /The GitHub token is never sent to another host/);
    assert.match(other.message, /harness config set github\.baseUrl https:\/\/github\.com/);
    assert.match(other.message, /harness github token set/);
  }
  const unset = parseGithubPrUrl('https://github.example.test/acme/app/pull/7', GITHUB_COM);
  assert.ok(!unset.ok && /github\.baseUrl is not set, which means github\.com/.test(unset.message) && /harness config set github\.baseUrl https:\/\/github\.example\.test/.test(unset.message));
  for (const bad of ['http://github.example.test/acme/app/pull/7', 'https://u:p@github.example.test/acme/app/pull/7', 'https://github.example.test/acme/app/issues/7', 'https://github.example.test/acme/app/pull/x', 'https://github.example.test/../app/pull/7', 'https://github.example.test/acme/%2e%2e/pull/7', 'https://github.example.test/acme/app/pull/0', 'not a url', '']) {
    assert.equal(parseGithubPrUrl(bad, GHE).ok, false, bad);
  }
});

test('one GET: the API of the configured host, the token in the Authorization header only, GitHub JSON accepted', async () => {
  const seen: Seen[] = [];
  const restore = setHttpGet(mock({ 'https://github.example.test/api/v3/repos/acme/app/pulls/7': { body: { number: 7 } }, 'https://api.github.com/user': { body: { login: 'alice' } } }, seen));
  try {
    const r = await githubGet(GHE, TOKEN, '/repos/acme/app/pulls/7', 'the pull request');
    assert.ok(r.ok);
    if (r.ok) assert.deepEqual(r.data, { number: 7 });
    assert.equal(seen[0].url, 'https://github.example.test/api/v3/repos/acme/app/pulls/7');
    assert.equal(seen[0].headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(seen[0].headers.Accept, 'application/vnd.github+json');
    assert.ok(!seen[0].url.includes(TOKEN), 'the token is never in the address');
    const com = await githubGet(GITHUB_COM, TOKEN, '/user', 'the token check');
    assert.ok(com.ok);
    assert.equal(seen[1].url, 'https://api.github.com/user');
  } finally {
    setHttpGet(restore);
  }
});

test('one GET never leaves the configured API: a path that climbs out of /api/v3, and a token that cannot be a header, are refused before any request', async () => {
  const seen: Seen[] = [];
  const restore = setHttpGet(mock({}, seen));
  try {
    for (const p of ['/../../login', '/repos/../../../x', '/%2e%2e/%2e%2e/x']) {
      const r = await githubGet(GHE, TOKEN, p, 'a thing');
      assert.ok(!r.ok && r.kind === 'refused', p);
    }
    const spoof: GithubHost = { ...GHE, api: 'http://github.example.test/api/v3' };
    const http = await githubGet(spoof, TOKEN, '/user', 'a thing');
    assert.ok(!http.ok && http.kind === 'refused', 'http is never called');
    for (const t of ['two words', 'line\nbreak', 'tab\there', '']) {
      const r = await githubGet(GHE, t, '/user', 'the token check');
      assert.ok(!r.ok && r.kind === 'refused' && /harness github token set/.test(r.message));
      if (!r.ok && t.trim()) assert.ok(!r.message.includes(t), 'the bad value is not echoed');
    }
    assert.equal(seen.length, 0, 'nothing was sent');
    assert.equal(headerSafeToken(TOKEN), true);
  } finally {
    setHttpGet(restore);
  }
});

test('a redirect is reported and never followed; 401, 403 and 404 say what they mean; the body is never shown', async () => {
  const seen: Seen[] = [];
  const url = 'https://github.example.test/api/v3/repos/acme/app/pulls/7';
  const answer = async (a: { status: number; headers?: Record<string, string>; raw?: string }) => {
    const restore = setHttpGet(mock({ [url]: a }, seen));
    try {
      return await githubGet(GHE, TOKEN, '/repos/acme/app/pulls/7', 'pull request #7');
    } finally {
      setHttpGet(restore);
    }
  };
  const away = await answer({ status: 302, headers: { location: 'https://evil.example.test/steal' } });
  assert.ok(!away.ok && away.kind === 'redirect' && /redirect to another host; refused/.test(away.message));
  const same = await answer({ status: 301, headers: { location: '/api/v3/repos/acme/app2/pulls/7' } });
  assert.ok(!same.ok && same.kind === 'redirect' && /a redirect is never followed/.test(same.message));
  assert.equal(seen.length, 2, 'one request each: the redirect target is never asked');
  const unauth = await answer({ status: 401, raw: '{"message":"Bad credentials SECRET-BODY"}' });
  assert.ok(!unauth.ok && unauth.status === 401 && /the token was not accepted/.test(unauth.message) && /harness github token set/.test(unauth.message));
  assert.ok(!unauth.ok && !unauth.message.includes('SECRET-BODY'), 'the response body is never shown');
  const denied = await answer({ status: 403 });
  assert.ok(!denied.ok && /lacks the scope/.test(denied.message) && /single sign-on \(SSO\)/.test(denied.message));
  const sso = await answer({ status: 403, headers: { 'x-github-sso': 'required; url=https://github.example.test/orgs/acme/sso' } });
  assert.ok(!sso.ok && /not authorised for this organisation's single sign-on/.test(sso.message) && !sso.message.includes('orgs/acme/sso'));
  const limited = await answer({ status: 403, headers: { 'x-ratelimit-remaining': '0' } });
  assert.ok(!limited.ok && /rate limit is used up/.test(limited.message));
  const missing = await answer({ status: 404 });
  assert.ok(!missing.ok && /not found, or the token cannot see it/.test(missing.message));
  const html = await answer({ status: 200, raw: '<html>login</html>' });
  assert.ok(!html.ok && html.kind === 'json' && /not JSON; check github\.baseUrl/.test(html.message));
  assert.equal(githubStatusHint(200), '');
  assert.match(githubStatusHint(502), /try again later/);
});

test('a network error is reported redacted: the token is cut out of the message even when the error text carries it', async () => {
  const shaped = 'ghp_' + 'FAKE'.repeat(9);
  for (const tok of [TOKEN, shaped]) {
    const restore = setHttpGet(async () => {
      throw new Error(`connect failed while sending Authorization: Bearer ${tok} to host`);
    });
    try {
      const r = await githubGet(GHE, tok, '/user', 'the token check');
      assert.ok(!r.ok && r.kind === 'network');
      if (!r.ok) {
        assert.ok(!r.message.includes(tok) && !(r.detail ?? '').includes(tok), 'no token in the message');
        assert.match(r.message, /Could not reach GitHub at github\.example\.test for the token check/);
      }
    } finally {
      setHttpGet(restore);
    }
  }
  const cert = setHttpGet(async () => {
    throw Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' });
  });
  try {
    const r = await githubGet(GHE, TOKEN, '/user', 'the token check');
    assert.ok(!r.ok && r.cert === true && /NODE_EXTRA_CA_CERTS/.test(r.message) && /Never turn certificate checks off/.test(r.message));
  } finally {
    setHttpGet(cert);
  }
});

test('the next link is followed only on the same API: another host, http, another path or credentials end the list', () => {
  const ok = 'https://github.example.test/api/v3/repositories/1/pulls/7/comments?per_page=100&page=2';
  assert.equal(githubNextLink(`<${ok}>; rel="next", <https://github.example.test/api/v3/x?page=9>; rel="last"`, GHE), ok);
  assert.equal(githubNextLink('<https://evil.example.test/api/v3/x?page=2>; rel="next"', GHE), null);
  assert.equal(githubNextLink('<http://github.example.test/api/v3/x?page=2>; rel="next"', GHE), null);
  assert.equal(githubNextLink('<https://github.example.test/login?page=2>; rel="next"', GHE), null, 'outside /api/v3');
  assert.equal(githubNextLink('<https://u:p@github.example.test/api/v3/x?page=2>; rel="next"', GHE), null);
  assert.equal(githubNextLink('<https://api.github.com/x?page=2>; rel="next"', GHE), null, 'github.com is another host for an enterprise setup');
  assert.equal(githubNextLink('<https://api.github.com/x?page=2>; rel="next"', GITHUB_COM), 'https://api.github.com/x?page=2');
  assert.equal(githubNextLink('<https://github.example.test/api/v3/x?page=2>; rel="next"', GITHUB_COM), null);
  assert.equal(githubNextLink('<https://github.example.test/api/v3/x?page=1>; rel="prev"', GHE), null);
  assert.equal(githubNextLink(undefined, GHE), null);
});

test('a list is read page by page up to the cap; a list under a key; a next link to another host is not followed; a failing page fails the read', async () => {
  const base = 'https://github.example.test/api/v3/repos/acme/app/pulls/7/comments?per_page=100';
  const seen: Seen[] = [];
  const pages: Record<string, { status?: number; body?: unknown; headers?: Record<string, string> }> = {
    [base]: { body: [{ id: 1 }, { id: 2 }], headers: { link: `<${base}&page=2>; rel="next"` } },
    [`${base}&page=2`]: { body: [{ id: 3 }], headers: { link: `<${base}&page=3>; rel="next"` } },
    [`${base}&page=3`]: { body: [{ id: 4 }] },
  };
  let restore = setHttpGet(mock(pages, seen));
  try {
    const all = await githubGetPaged(GHE, TOKEN, '/repos/acme/app/pulls/7/comments?per_page=100', 'the comments');
    assert.ok(all.ok && all.items.length === 4 && all.pages === 3 && all.truncated === false);
    assert.ok(seen.every((s) => s.headers.Authorization === `Bearer ${TOKEN}`));
    const capped = await githubGetPaged(GHE, TOKEN, '/repos/acme/app/pulls/7/comments?per_page=100', 'the comments', { maxPages: 2 });
    assert.ok(capped.ok && capped.items.length === 3 && capped.pages === 2 && capped.truncated === true, 'the cap is said, not silent');
  } finally {
    setHttpGet(restore);
  }
  const seen2: Seen[] = [];
  restore = setHttpGet(
    mock(
      {
        [base]: { body: [{ id: 1 }], headers: { link: '<https://evil.example.test/api/v3/more?page=2>; rel="next"' } },
        'https://github.example.test/api/v3/repos/acme/app/commits/abc/check-runs?per_page=100': { body: { total_count: 1, check_runs: [{ name: 'build' }] } },
        'https://github.example.test/api/v3/repos/acme/app/odd': { body: { not: 'a list' } },
        'https://github.example.test/api/v3/repos/acme/app/two': { body: [{ id: 1 }], headers: { link: '<https://github.example.test/api/v3/repos/acme/app/gone>; rel="next"' } },
      },
      seen2,
    ),
  );
  try {
    const one = await githubGetPaged(GHE, TOKEN, '/repos/acme/app/pulls/7/comments?per_page=100', 'the comments');
    assert.ok(one.ok && one.items.length === 1 && one.pages === 1);
    assert.deepEqual(seen2.map((s) => s.url), [base], 'the other host was never asked');
    const runs = await githubGetPaged(GHE, TOKEN, '/repos/acme/app/commits/abc/check-runs?per_page=100', 'the check runs', { itemsKey: 'check_runs' });
    assert.ok(runs.ok && runs.items.length === 1);
    const odd = await githubGetPaged(GHE, TOKEN, '/repos/acme/app/odd', 'the odd thing');
    assert.ok(!odd.ok && odd.kind === 'shape');
    const broken = await githubGetPaged(GHE, TOKEN, '/repos/acme/app/two', 'the list');
    assert.ok(!broken.ok && broken.status === 404, 'the second page failed, so the read failed');
  } finally {
    setHttpGet(restore);
  }
});

test("a refusal carries GitHub's own reason, cleaned: one line, short, quoted, never the token", async () => {
  const host = githubHostOf('https://github.example.test');
  assert.ok(host.ok);
  const token = 'ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE0000';
  const seen: Seen[] = [];
  const restore = setHttpGet(
    mock(
      {
        'https://github.example.test/api/v3/repos/acme/app/pulls/7': { status: 403, body: { message: 'The acme organization forbids access via a personal access token (classic).\nUse a fine-grained token.', documentation_url: 'https://docs.example.test' } },
        'https://github.example.test/api/v3/repos/acme/app/pulls/8': { status: 403, body: { message: `token ${token} is not allowed‮ here` } },
        'https://github.example.test/api/v3/repos/acme/app/pulls/9': { status: 403, raw: '<html>Forbidden</html>' },
      },
      seen,
    ),
  );
  try {
    const r = await githubGet(host.ok ? host.host : (null as never), token, '/repos/acme/app/pulls/7', 'the pull request');
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.message : '', /GitHub answered 403 for the pull request \(access denied.*\)\. GitHub said: "The acme organization forbids access via a personal access token \(classic\)\. Use a fine-grained token\."$/);
    const s = await githubGet(host.ok ? host.host : (null as never), token, '/repos/acme/app/pulls/8', 'the pull request');
    const m = !s.ok ? s.message : '';
    assert.doesNotMatch(m, /ghp_FAKE/);
    assert.doesNotMatch(m, /‮/);
    const n = await githubGet(host.ok ? host.host : (null as never), token, '/repos/acme/app/pulls/9', 'the pull request');
    assert.doesNotMatch(!n.ok ? n.message : '', /GitHub said/, 'no JSON message: nothing quoted');
  } finally {
    setHttpGet(restore);
  }
});

test('the token\'s end date is read from GitHub\'s header, and nothing else is taken for one', () => {
  const now = new Date('2026-12-07T12:00:00Z');
  const d = tokenExpiry({ 'github-authentication-token-expiration': '2026-12-15 00:00:00 UTC' });
  assert.equal(d?.toISOString(), '2026-12-15T00:00:00.000Z');
  assert.equal(daysUntil(d!, now), 7);
  assert.equal(tokenExpiry({ 'github-authentication-token-expiration': '2027-03-01 08:30:00 +0100' })?.toISOString(), '2027-03-01T07:30:00.000Z');
  assert.equal(tokenExpiry({}), null);
  assert.equal(tokenExpiry({ 'github-authentication-token-expiration': 'soon; rm -rf /' }), null);
});

test('a refusal names the permission GitHub asked for, and only permission names', () => {
  assert.equal(neededPermissions({ 'x-accepted-github-permissions': 'issues=read; pull_requests=read' }), ' For this call GitHub accepts a token with: issues=read, or pull requests=read.');
  assert.equal(neededPermissions({ 'x-accepted-github-permissions': 'contents=read,pull_requests=write' }), ' For this call GitHub accepts a token with: contents=read and pull requests=write.');
  assert.equal(neededPermissions({ 'x-accepted-github-permissions': '$(evil)' }), '');
  assert.equal(neededPermissions({}), '');
});
