/**
 * Review comments as corrections (src/learn/signals.ts, C-6): the pull
 * request index keyed by host, owner, repository and number; the classifier
 * (class rules only, never `other`; approvals and short notes skipped); one
 * event per comment on a linked pull request, with the comment's time, no
 * top-level task and no text; the cursor; comments older than the link; the
 * fetch for linked repositories (mocked HTTP; no token is one line); the
 * cycle's step; `instrumentAt`; the overturned assumption.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { classifyReviewComment, emitReviewSignals, fetchLinkedReviews, overturnedAssumption, parsePrUrl, prIndex } from '../../../src/learn/signals';
import { setHttpGet, type HttpGet } from '../../../src/commands/reviews';
import { instrumentAt } from '../../../src/lib/log';
import { sha256 } from '../../../src/lib/hash';
import { runCycle } from '../../../src/learn/cycle';
import { tempHome, type TempHome } from './helpers';

// Any HTTP call not mocked by a test fails here instead of reaching the network.
setHttpGet(async () => {
  throw new Error('network disabled in tests');
});

const NOW = new Date('2026-10-29T10:00:00.000Z');

function withHome(fn: (h: TempHome) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const h = tempHome('harness-learn-signals-');
    delete process.env.HARNESS_NO_INSTRUMENT;
    try {
      await fn(h);
    } finally {
      process.env.HARNESS_NO_INSTRUMENT = '1';
      h.cleanup();
    }
  };
}

function put(p: string, v: unknown): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v));
}

function link(h: TempHome, repoId: string, task: string, url: string, at = '2026-10-20T00:00:00.000Z'): void {
  put(path.join(h.harnessHome, 'runs', repoId, task, 'pr.json'), { url, number: Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? 0), at, head: '', base: '', source: 'task link' });
}

function reviews(h: TempHome, id: string, repo: string, comments: Array<{ pr: string; body: string; createdAt?: string }>): void {
  put(path.join(h.harnessHome, 'reviews', `${id}.json`), { version: 1, repo, source: 'github-api', fetchedAt: NOW.toISOString(), notes: [], comments: comments.map((c) => ({ author: 'x', accepted: false, ...c })), clusters: [] });
}

function events(h: TempHome): Array<Record<string, any>> {
  const p = path.join(h.harnessHome, 'logs', 'events.jsonl');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

test('the classifier: the hook\'s class rules only; approvals, short notes and comments no rule names are not corrections', () => {
  assert.equal(classifyReviewComment('please use the logger instead of console here'), 'style');
  assert.equal(classifyReviewComment('this needs a test for the empty cart'), 'test');
  assert.equal(classifyReviewComment('LGTM, nice work on this'), null);
  assert.equal(classifyReviewComment('ok'), null);
  assert.equal(classifyReviewComment('what about the second case here?'), null, 'no rule: not class other');
  assert.deepEqual(parsePrUrl('https://github.com/Acme/App/pull/7'), { host: 'github.com', owner: 'Acme', repo: 'App', number: 7 });
  assert.equal(parsePrUrl('https://github.com/acme/app/issues/7'), null);
});

test('the index of linked pull requests is keyed by host, owner, repository and number; a record without a number is skipped', withHome((h) => {
  link(h, 'shop-1a2b3c', 't-1', 'https://github.com/Acme/Shop/pull/7');
  link(h, 'shop-wt-9f9f9f', 't-2', 'https://github.com/acme/shop/pull/9');
  put(path.join(h.harnessHome, 'runs', 'shop-1a2b3c', 't-3', 'pr.json'), { url: 'https://jira.example.invalid/browse/SHOP-1', number: 0, at: NOW.toISOString(), head: '', base: '', source: 'jira comment' });
  const idx = prIndex();
  assert.deepEqual([...idx.keys()].sort(), ['github.com/acme/shop/7', 'github.com/acme/shop/9']);
  assert.equal(idx.get('github.com/acme/shop/9')!.repoId, 'shop-wt-9f9f9f', 'a worktree run folder counts too');
}));

test('comments on a linked pull request become correction events once, at their own time, with no task and no text', withHome((h) => {
  link(h, 'shop-1a2b3c', 't-1', 'https://github.com/acme/shop/pull/7');
  const token = 'ghp_' + 'z'.repeat(36);
  reviews(h, 'acme-shop', 'acme/shop', [
    { pr: '7', body: 'Please use the logger instead of console, zebracorn.', createdAt: '2026-10-21T08:00:00Z' },
    { pr: '7', body: `This needs a test; also ${token} leaked in the fixture.`, createdAt: '2026-10-21T09:00:00Z' },
    { pr: '7', body: 'LGTM', createdAt: '2026-10-21T10:00:00Z' },
    { pr: '7', body: 'Please add a test for the old path too.', createdAt: '2026-10-01T00:00:00Z' },
    { pr: '7', body: 'Rename this to match our naming conventions.', createdAt: '2099-01-01T00:00:00Z' },
    { pr: '8', body: 'Please use the logger here as well.', createdAt: '2026-10-21T08:00:00Z' },
    { pr: '', body: 'A pasted comment about the logger.' },
  ]);
  const r = emitReviewSignals({ now: NOW });
  // a comment written before the link counts too (the agent often gets the address after the first review)
  assert.deepEqual({ emitted: r.emitted, skipped: r.skipped, byClass: r.byClass }, { emitted: 4, skipped: 1, byClass: { style: 2, test: 2 } });
  const ev = events(h).filter((e) => e.event === 'correction');
  assert.equal(ev.length, 4);
  for (const e of ev) {
    assert.equal(e.task, undefined, 'no top-level task: a late comment does not stretch the ticket');
    assert.equal(e.repo, 'shop-1a2b3c');
    assert.deepEqual(e.ids, { source: 'review', pr: '7', ticket: sha256('t-1') });
  }
  assert.deepEqual(ev.map((e) => e.ts), ['2026-10-21T08:00:00.000Z', '2026-10-21T09:00:00.000Z', '2026-10-01T00:00:00.000Z', NOW.toISOString()], 'the comment\'s time, or now for a time in the future');
  const log = fs.readFileSync(path.join(h.harnessHome, 'logs', 'events.jsonl'), 'utf8');
  assert.ok(!log.includes('zebracorn') && !log.includes('ghp_zzzz'), 'nothing of a comment reaches the log');
  // once: a second run emits nothing; the pull request linked later is read then
  assert.equal(emitReviewSignals({ now: NOW }).emitted, 0);
  link(h, 'shop-1a2b3c', 't-4', 'https://github.com/acme/shop/pull/8');
  const later = emitReviewSignals({ now: NOW });
  assert.equal(later.emitted, 1, 'a comment on a pull request linked later still counts');
  assert.equal(events(h).filter((e) => e.event === 'correction').pop()!.ids.ticket, sha256('t-4'));
}));

test('the fetch for linked repositories saves their comments (mocked HTTP); without a token it says so in one line', withHome(async (h) => {
  link(h, 'shop-1a2b3c', 't-1', 'https://github.com/acme/shop/pull/7');
  const none = await fetchLinkedReviews(prIndex(), { env: {}, gh: () => ({ code: 1, stdout: '' }) });
  assert.deepEqual(none.lines, ['Reviews: no GitHub token (GITHUB_TOKEN, GH_TOKEN or gh auth login), so review comments were not fetched']);
  const urls: string[] = [];
  const get: HttpGet = async (url) => {
    urls.push(url);
    return { status: 200, headers: {}, body: JSON.stringify([{ body: 'Please use the logger instead of console.log.', user: { login: 'rev' }, pull_request_url: 'https://api.github.com/repos/acme/shop/pulls/7', created_at: '2026-10-21T08:00:00Z' }]) };
  };
  const restore = setHttpGet(get);
  try {
    const r = await fetchLinkedReviews(prIndex(), { env: { GITHUB_TOKEN: 'test-token-not-real' } });
    assert.deepEqual([r.repos, r.fetched], [1, 1]);
    assert.ok(urls[0].startsWith('https://api.github.com/repos/acme/shop/pulls/comments'));
    // the cycle fetches and records in one step
    const c = await runCycle({ setting: 'team', agents: ['claude'], workspaceRoot: h.workspace, now: NOW, ast: null, fetchReviews: false });
    assert.ok(!('error' in c));
    if (!('error' in c)) assert.equal(c.signals.emitted, 1);
  } finally {
    setHttpGet(restore);
  }
}));

test('a linked pull request on another host (GitHub Enterprise) is named in one line, with or without a token, never silently skipped (F49)', withHome(async (h) => {
  link(h, 'shop-1a2b3c', 't-1', 'https://github.mycorp.com/team/app/pull/42');
  link(h, 'shop-1a2b3c', 't-2', 'https://github.mycorp.com/team/app/pull/43');
  const line = 'Reviews: 2 linked pull requests on github.mycorp.com not read; review comments are read from github.com only';
  const none = await fetchLinkedReviews(prIndex(), { env: {}, gh: () => ({ code: 1, stdout: '' }) });
  assert.deepEqual([none.repos, none.fetched, none.lines], [0, 0, [line]]);
  const urls: string[] = [];
  const restore = setHttpGet(async (url) => {
    urls.push(url);
    return { status: 200, headers: {}, body: '[]' };
  });
  try {
    const withToken = await fetchLinkedReviews(prIndex(), { env: { GITHUB_TOKEN: 'test-token-not-real' } });
    assert.deepEqual(withToken.lines, [line]);
    assert.deepEqual(urls, [], 'nothing is asked of another host');
    // beside a github.com link: both lines
    link(h, 'shop-1a2b3c', 't-3', 'https://github.com/acme/shop/pull/7');
    const both = await fetchLinkedReviews(prIndex(), { env: { GITHUB_TOKEN: 'test-token-not-real' } });
    assert.deepEqual(both.lines, [line, 'Reviews: fetched 0 comment(s) for acme/shop']);
  } finally {
    setHttpGet(restore);
  }
}));

test('instrumentAt writes the given time and truncates like instrument; the switch turns it off', withHome((h) => {
  instrumentAt({ event: 'x', repo: 'r'.repeat(300) }, '2026-01-02T03:04:05.000Z');
  const e = events(h)[0];
  assert.equal(e.ts, '2026-01-02T03:04:05.000Z');
  assert.equal(e.repo.length, 200);
  process.env.HARNESS_NO_INSTRUMENT = '1';
  instrumentAt({ event: 'y' }, NOW.toISOString());
  assert.equal(events(h).length, 1);
}));

test('an overturned unattended assumption is a correction of class assumption; confirming the default is not', withHome((h) => {
  const q = { unattended: true, options: ['Keep the old path', 'Remove it'], recommended: 0 };
  assert.equal(overturnedAssumption('t-1a2b3c4d5e', q, 'Remove it'), true);
  assert.equal(overturnedAssumption('t-1a2b3c4d5e', q, 'keep the old path'), false, 'the recommended option again');
  assert.equal(overturnedAssumption('t-1a2b3c4d5e', { ...q, unattended: false }, 'Remove it'), false, 'a question someone asked');
  // the recommended option is a non-answer: unattended intake took the second; the user confirming it overturns nothing
  const noAc = { unattended: true, options: ['I will list them (one per line)', 'Use the title as the only criterion'], recommended: 0 };
  assert.equal(overturnedAssumption('t-1a2b3c4d5e', noAc, 'Use the title as the only criterion'), false, 'the option taken, confirmed');
  const ev = events(h).filter((e) => e.event === 'correction');
  assert.deepEqual(ev.map((e) => [e.class, e.task, e.ids]), [['assumption', undefined, { source: 'intake', ticket: sha256('t-1a2b3c4d5e'), brief: 't-1a2b3c4d5e' }]]);
}));

// ---------------------------------------------------------------------------
// The configured GitHub host (github.baseUrl, machine config only)
// ---------------------------------------------------------------------------

test('with github.baseUrl set, the cycle reads linked pull requests on that server with its own token, names github.com links as not read, and counts the comments for the ticket', withHome(async (h) => {
  const { defaultConfig, saveConfig } = await import('../../../src/lib/config');
  const { saveGithubCredentials } = await import('../../../src/github/token');
  saveConfig(defaultConfig({ workspaceRoot: h.workspace, github: { baseUrl: 'https://github.example.test' } }));
  link(h, 'shop-1a2b3c', 't-1', 'https://github.example.test/team/app/pull/42');
  link(h, 'shop-1a2b3c', 't-2', 'https://github.com/acme/shop/pull/7');
  const other = 'Reviews: 1 linked pull request on github.com not read; review comments are read from github.example.test only';
  // a github.com token is not a token for the enterprise host
  const none = await fetchLinkedReviews(prIndex(), { env: { GITHUB_TOKEN: 'test-token-not-real' }, gh: () => ({ code: 0, stdout: 'gh-token-not-real' }) });
  assert.deepEqual(none.lines, [other, 'Reviews: no GitHub token for github.example.test (the user runs harness github token set), so review comments were not fetched']);
  saveGithubCredentials({ host: 'github.example.test', token: 'kept-enterprise-token-not-real' });
  const seen: Array<{ url: string; auth: string }> = [];
  const restore = setHttpGet(async (url, headers) => {
    seen.push({ url, auth: headers.Authorization });
    return { status: 200, headers: {}, body: JSON.stringify([{ body: 'Please use the logger instead of console.log.', user: { login: 'rev' }, pull_request_url: 'https://github.example.test/api/v3/repos/team/app/pulls/42', created_at: '2026-10-21T08:00:00Z' }]) };
  });
  try {
    const r = await fetchLinkedReviews(prIndex(), { env: {} });
    assert.deepEqual([r.repos, r.fetched, r.lines], [1, 1, [other, 'Reviews: fetched 1 comment(s) for team/app']]);
    assert.deepEqual(seen, [{ url: 'https://github.example.test/api/v3/repos/team/app/pulls/comments?per_page=100&sort=created&direction=desc', auth: 'Bearer kept-enterprise-token-not-real' }]);
    const s = emitReviewSignals({ now: NOW });
    assert.deepEqual([s.emitted, s.byClass], [1, { style: 1 }]);
    const ev = events(h).filter((e) => e.event === 'correction');
    assert.deepEqual(ev[0].ids, { source: 'review', pr: '42', ticket: sha256('t-1') });
    assert.ok(!fs.readFileSync(path.join(h.harnessHome, 'logs', 'events.jsonl'), 'utf8').includes('kept-enterprise-token-not-real'));
  } finally {
    setHttpGet(restore);
  }
  // a config whose github.baseUrl is not valid: one line, nothing asked
  const cfgFile = path.join(h.harnessHome, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')), github: { baseUrl: 'http://github.example.test' } }));
  const bad = await fetchLinkedReviews(prIndex(), { env: {} });
  assert.deepEqual([bad.repos, bad.lines.length], [0, 1]);
  assert.match(bad.lines[0], /github\.baseUrl in the config is not a valid address, so review comments were not fetched/);
}));

test('a review file of another server does not count for a github.com pull request of the same owner, name and number, and the other way round', withHome((h) => {
  link(h, 'shop-1a2b3c', 't-1', 'https://github.com/acme/shop/pull/7');
  put(path.join(h.harnessHome, 'reviews', 'acme-shop.json'), { version: 1, repo: 'acme/shop', host: 'github.example.test', source: 'github-api', fetchedAt: NOW.toISOString(), notes: [], comments: [{ pr: '7', body: 'Please use the logger instead of console here.', author: 'x', accepted: false }], clusters: [] });
  assert.equal(emitReviewSignals({ now: NOW }).emitted, 0);
  link(h, 'shop-1a2b3c', 't-2', 'https://github.example.test:8443/acme/shop/pull/7');
  assert.ok(prIndex().has('github.example.test:8443/acme/shop/7'), 'a server on its own port is its own host');
  link(h, 'shop-1a2b3c', 't-3', 'https://github.example.test/acme/shop/pull/7');
  const r = emitReviewSignals({ now: NOW });
  assert.equal(r.emitted, 1);
  assert.equal(events(h).filter((e) => e.event === 'correction').pop()!.ids.ticket, sha256('t-3'));
}));
