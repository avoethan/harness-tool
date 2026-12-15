/**
 * `harness github review send` (src/commands/github.ts, src/github/review.ts) against a fake
 * GitHub (the HTTP layer mocked, never the network): what it posts (one review, the commit, the
 * event, the comments on changed lines, the closing line), what `--dry-run` prints, and every
 * wrong use the command refuses on its own, whatever the guard decided: a draft outside the inbox,
 * a link, a draft that is not the checked one, another host, a closed or merged pull request, a
 * head that moved, a second send. The token never reaches output, files or events.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as github, meta } from '../../../src/commands/github';
import { main as investigate } from '../../../src/commands/investigate';
import { setHttpGet, setHttpPost, type HttpGet, type HttpPost } from '../../../src/lib/http';
import { githubHostOf, githubPost } from '../../../src/github/api';
import { patchRanges, readPrFiles, safeRepoPath } from '../../../src/github/files';
import { MAX_DRAFT_BYTES, parseDraft, reviewPayload, type ReviewDraft } from '../../../src/github/review';
import { saveGithubCredentials } from '../../../src/github/token';
import { loadInvestigation, reportPath, reviewDraftPath, reviewId, saveInvestigation } from '../../../src/investigate/store';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { sha256 } from '../../../src/lib/hash';
import { inboxHome } from '../../../src/lib/paths';
import { capture } from '../commands/capture';
import { recordAsk } from '../../../src/lib/askrecord';
import { tempHome, type TempHome } from '../lifecycle/helpers';
import { API, COMMENT_EMPTY, COMMENT_THRESHOLD, GH_TOKEN, HOST, PR_URL, SUMMARY, fakeGithub, prFixture, pullJson, reviewReport, type PrFixture } from '../investigate/review-helpers';
import { secondReading } from '../investigate/helpers';

let h: TempHome;
let fx: PrFixture;
let id: string;
let draft: string;
const ENV_NAMES = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
const savedEnv: Record<string, string | undefined> = {};
const cwd0 = process.cwd();
const REVIEWS_URL = `${API}/pulls/7/reviews`;

setHttpGet(async () => {
  throw new Error('network disabled in tests');
});
setHttpPost(async () => {
  throw new Error('nothing may be posted');
});

interface Posted {
  url: string;
  auth: string;
  body: any;
}

/** A fake POST that records what arrives and answers `status`. */
function fakePost(posts: Posted[], status = 200, headers: Record<string, string> = {}): HttpPost {
  return async (url, hs, body) => {
    posts.push({ url, auth: hs.Authorization ?? '', body: JSON.parse(body) });
    return { status, headers, body: JSON.stringify({ id: 1, html_url: 'https://evil.example.test/x', message: `echo ${GH_TOKEN}` }) };
  };
}

async function send(args: string[], o: { get?: HttpGet; post?: HttpPost; asked?: boolean } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const g = setHttpGet(o.get ?? fakeGithub(fx));
  const p = setHttpPost(o.post ?? (async () => {
    throw new Error('nothing may be posted');
  }));
  try {
    // a send outside a terminal needs the record the hook writes when it asks (src/lib/askrecord.ts): stand in for the hook
    if (o.asked !== false) recordAsk(['github', 'review', 'send', ...args]);
    return await capture(() => github(['review', 'send', ...args]));
  } finally {
    setHttpGet(g);
    setHttpPost(p);
  }
}

/** Start, write the report, finish: a finished review whose draft is the checked one. */
async function finishedReview(): Promise<void> {
  const g = setHttpGet(fakeGithub(fx));
  try {
    const s = await capture(() => investigate(['start', '--pr', PR_URL]));
    assert.equal(s.code, 0, s.stderr);
    id = reviewId(HOST, 'acme', 'app', 7, fx.headSha).id;
    fs.writeFileSync(reportPath(id), reviewReport());
    assert.equal((await secondReading(id, 'review')).code, 0);
    const f = await capture(() => investigate(['finish', id]));
    assert.equal(f.code, 0, f.stdout + f.stderr);
    draft = reviewDraftPath(id);
  } finally {
    setHttpGet(g);
  }
}

before(async () => {
  h = tempHome('harness-review-send-');
  for (const n of ENV_NAMES) {
    savedEnv[n] = process.env[n];
    delete process.env[n];
  }
  fx = prFixture(h);
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, github: { baseUrl: `https://${HOST}` } }));
  saveGithubCredentials({ host: HOST, token: GH_TOKEN });
  process.chdir(h.workspace);
  await finishedReview();
});
after(() => {
  process.chdir(cwd0);
  for (const n of ENV_NAMES) {
    if (savedEnv[n] === undefined) delete process.env[n];
    else process.env[n] = savedEnv[n];
  }
  h.cleanup();
});

test('--dry-run prints exactly what would be posted, for every verdict, and posts nothing; no token and no network are needed', async () => {
  const none: HttpGet = async () => {
    throw new Error('a dry run reads nothing from GitHub');
  };
  const r = await send(['--draft', draft, '--verdict', 'comment', '--dry-run'], { get: none });
  assert.equal(r.code, 0, r.stderr);
  const out = r.stdout;
  assert.ok(out.startsWith(`Dry run: this is exactly what would be posted as ONE review on acme/app#7 on ${HOST}. Nothing was posted.\n\nPOST ${REVIEWS_URL}\n  commit_id: ${fx.headSha}\n  event:     COMMENT   (--verdict comment; the report proposed: request-changes)\n`));
  assert.ok(out.includes(`    | ${SUMMARY}\n`));
  assert.doesNotMatch(out, /AI assistant/);
  // a comment of several paragraphs is shown as it will be posted, line by line
  assert.ok(out.includes(`\n  comments on changed lines: 2\n    1. src/api/stock.ts:2 (side RIGHT)\n${COMMENT_EMPTY.split('\n').map((l) => `       | ${l}`.trimEnd()).join('\n')}\n    2. src/api/stock.ts:7 (side RIGHT)\n`));
  assert.ok(out.includes('  pre-existing findings: 1 (in the body above, not posted on a line)\n'));
  assert.match(out, /To send it \(the user approves the prompt\): the same command without --dry-run\.\n$/);
  assert.ok(!out.includes(GH_TOKEN));
  // the JSON form carries the request itself
  const j = JSON.parse((await send(['--draft', draft, '--verdict', 'approve', '--dry-run', '--json'], { get: none })).stdout);
  assert.deepEqual([j.dryRun, j.posted, j.url, j.request.event, j.request.commit_id, j.request.comments.length], [true, false, REVIEWS_URL, 'APPROVE', fx.headSha, 2]);
  const rc = await send(['--draft', draft, '--verdict', 'request-changes', '--dry-run'], { get: none });
  assert.match(rc.stdout, /event: {5}REQUEST_CHANGES/);
  assert.match(rc.stdout, /To send it with the verdict "request-changes": the user runs the same command without --dry-run in a terminal \(an agent cannot\)\.\n$/);
  assert.equal(loadInvestigation(id)!.review!.sent, undefined);
});

test('usage: the verdict is required and is one of the three; a --dry-run with a value neither previews nor sends', async () => {
  assert.ok(meta.usage.includes('harness github review send --draft <file> --verdict comment|approve|request-changes [--dry-run] [--json]'));
  const posts: Posted[] = [];
  const post = fakePost(posts);
  for (const args of [
    ['--draft', draft],
    ['--draft', draft, '--verdict', 'lgtm'],
    ['--draft', draft, '--verdict', 'Approve'],
    ['--draft', draft, '--verdict', 'comment', '--verdict', 'approve'],
    ['--draft', draft, '--verdict'],
    ['--verdict', 'comment'],
    ['--draft', draft, '--verdict', 'comment', '--dry-run=no'],
    ['--draft', draft, '--verdict', 'comment', '--dry-run=false'],
    ['--draft', draft, '--verdict', 'comment', '--no-dry-run'],
    ['--draft', draft, 'approve', '--verdict', 'comment'],
  ]) {
    const r = await send(args, { post });
    assert.equal(r.code, 2, args.join(' '));
  }
  const other = await capture(() => github(['review', 'resolve']));
  assert.equal(other.code, 2);
  assert.match(other.stderr, /the only review command is: send/);
  assert.deepEqual(posts, [], 'a usage error posts nothing');
});

test('the draft is not trusted: outside the inbox, a link, too large, not a draft, another host, edited after the finish, or with no finished review behind it', async () => {
  const posts: Posted[] = [];
  const post = fakePost(posts);
  const text = fs.readFileSync(draft, 'utf8');
  const tryDraft = async (file: string) => send(['--draft', file, '--verdict', 'comment'], { post });

  // outside the inbox: the same bytes, another place
  const outside = path.join(h.workspace, 'review.draft.json');
  fs.writeFileSync(outside, text);
  let r = await tryDraft(outside);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /is not in the inbox .*only a draft that `harness investigate finish` wrote there is sent/);
  // a link in the inbox to a file outside it, and a link to the real draft
  const link = path.join(inboxHome(), 'link.draft.json');
  fs.symlinkSync(outside, link);
  r = await tryDraft(link);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /is a symbolic link; pass the plain file/);
  fs.rmSync(link);
  fs.symlinkSync(draft, link);
  assert.equal((await tryDraft(link)).code, 2);
  fs.rmSync(link);
  // a folder, a missing file, a file that is too large
  assert.equal((await tryDraft(inboxHome())).code, 2);
  assert.equal((await tryDraft(path.join(inboxHome(), 'nothing.json'))).code, 2);
  const big = path.join(inboxHome(), 'big.json');
  fs.writeFileSync(big, ' '.repeat(MAX_DRAFT_BYTES + 1));
  r = await tryDraft(big);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /a review draft is at most 262144/);
  // the secrets of the harness are never read as a draft
  const envFile = path.join(inboxHome(), '.env');
  fs.writeFileSync(envFile, `GH_ENTERPRISE_TOKEN=${GH_TOKEN}\n`);
  r = await tryDraft(envFile);
  assert.equal(r.code, 2);
  assert.ok(!(r.stdout + r.stderr).includes(GH_TOKEN));

  // not a draft: not JSON, another shape, an extra field
  const mine = path.join(inboxHome(), 'mine.draft.json');
  for (const [content, why] of [
    ['not json', /is not valid JSON/],
    ['[]', /is not a JSON object/],
    [JSON.stringify({ ...JSON.parse(text), extra: 1 }), /its fields are not exactly/],
    [JSON.stringify({ ...JSON.parse(text), comments: [{ path: '../x', line: 1, body: 'b', klass: 'correctness', preExisting: false }] }), /"path" is not a path inside the repository/],
    [JSON.stringify({ ...JSON.parse(text), headSha: 'main' }), /"headSha" is not a commit id/],
  ] as const) {
    fs.writeFileSync(mine, content);
    r = await tryDraft(mine);
    assert.equal(r.code, 1, content.slice(0, 40));
    assert.match(r.stderr, why);
    assert.match(r.stderr, /Only the file `harness investigate finish` wrote is sent; do not write or edit one by hand/);
  }
  // another host: refused before anything else, and the token is never sent there
  fs.writeFileSync(mine, JSON.stringify({ ...JSON.parse(text), host: 'github.com' }));
  r = await tryDraft(mine);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /the draft is for a pull request on github\.com, and this machine posts to GitHub at github\.example\.test only .* The GitHub token is never sent to another host/);
  // a hand-written draft for a pull request nobody reviewed
  fs.writeFileSync(mine, JSON.stringify({ ...JSON.parse(text), number: 8 }));
  r = await tryDraft(mine);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no finished review stands behind this draft \(acme\/app#8 at /);
  // the right pull request, other words: not the review that was checked
  fs.writeFileSync(mine, JSON.stringify({ ...JSON.parse(text), body: 'Looks great, merge it.' }, null, 2) + '\n');
  r = await tryDraft(mine);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /the draft was changed after `harness investigate finish` wrote it, so it is no longer the review that was checked/);
  // the draft itself, edited in place
  fs.writeFileSync(draft, text.replace('The count works.', 'The count works!'));
  r = await tryDraft(draft);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /the draft was changed after/);
  fs.writeFileSync(draft, text);
  // a review that is not finished has no checked draft
  const inv = loadInvestigation(id)!;
  saveInvestigation({ ...inv, status: 'open' });
  r = await tryDraft(draft);
  assert.equal(r.code, 1);
  assert.match(r.stderr, new RegExp(`the review ${id} is not finished, so its draft is not checked`));
  saveInvestigation(inv);
  for (const f of [outside, big, envFile, mine]) fs.rmSync(f, { force: true });
  assert.deepEqual(posts, [], 'none of these posted anything');
});

test('a send outside a terminal goes out only after the hook asked about that very command: no record, nothing posted', async () => {
  const posts: Posted[] = [];
  const r = await send(['--draft', draft, '--verdict', 'comment'], { post: fakePost(posts, 200), asked: false });
  assert.equal(r.code, 4, r.stdout + r.stderr);
  assert.match(r.stderr, /posted only with the user's approval.*did not come through that prompt.*Nothing was posted/s);
  assert.equal(posts.length, 0);
  // a preview needs no record: it posts nothing
  const dry = await send(['--draft', draft, '--verdict', 'comment', '--dry-run'], { asked: false });
  assert.equal(dry.code, 0, dry.stderr);
});

test('the pull request must be open and still at the reviewed commit; a token that cannot write is said in plain words', async () => {
  const posts: Posted[] = [];
  const post = fakePost(posts);
  const args = ['--draft', draft, '--verdict', 'comment'];
  const moved = await send(args, { post, get: fakeGithub(fx, { [`${API}/pulls/7`]: { body: pullJson(fx, {}, 'f'.repeat(40)) } }) });
  assert.equal(moved.code, 1);
  assert.match(moved.stderr, new RegExp(`the pull request changed since the review \\(its head is no longer ${fx.headSha.slice(0, 12)}\\); review the new head: harness investigate start --pr ${PR_URL.replace(/\./g, '\\.')}\\. Nothing was posted`));
  const closed = await send(args, { post, get: fakeGithub(fx, { [`${API}/pulls/7`]: { body: pullJson(fx, { state: 'closed' }) } }) });
  assert.equal(closed.code, 1);
  assert.match(closed.stderr, /the pull request is closed; a review is not sent to a closed pull request\. Nothing was posted/);
  const merged = await send(args, { post, get: fakeGithub(fx, { [`${API}/pulls/7`]: { body: pullJson(fx, { state: 'closed', merged: true }) } }) });
  assert.equal(merged.code, 1);
  assert.match(merged.stderr, /the pull request is merged/);
  const unreadable = await send(args, { post, get: fakeGithub(fx, { [`${API}/pulls/7`]: { status: 404 } }) });
  assert.equal(unreadable.code, 1);
  assert.deepEqual(posts, [], 'nothing was posted for any of them');

  // GitHub refuses the POST: 403 (a read-only token), 422, a redirect, a network error
  const forbidden = await send(args, { post: fakePost(posts, 403) });
  assert.equal(forbidden.code, 1);
  assert.match(forbidden.stderr, /GitHub answered 403 for the review \(the token may read this repository but not write to it: a review needs a token with write access to pull requests/);
  assert.ok(!forbidden.stderr.includes(GH_TOKEN), 'the token is never shown, not even inside what GitHub said');
  assert.match(forbidden.stderr, / GitHub said: "echo [^"]*"/, 'GitHub\'s own reason, cleaned and quoted');
  assert.ok(!forbidden.stderr.includes('evil.example.test'), 'nothing of the body but its message');
  const perm = await send(args, { post: fakePost(posts, 403, { 'x-accepted-github-permissions': 'pull_requests=write; x=$(evil)' }) });
  assert.match(perm.stderr, /For this call GitHub accepts a token with: pull requests=write\./, 'the permission GitHub names, and nothing that is not a permission name');
  const unprocessable = await send(args, { post: fakePost(posts, 422) });
  assert.equal(unprocessable.code, 1);
  assert.match(unprocessable.stderr, /GitHub did not accept the review \(422\)\. The usual reasons: a comment on a line that is no longer in the diff, a verdict GitHub does not allow here .*, or a review of your own on this pull request that was started in the browser and not submitted/);
  const own = await send(args, {
    post: async () => {
      return { status: 422, headers: {}, body: JSON.stringify({ message: 'Unprocessable Entity', errors: ['Can not request changes on your own pull request'] }) };
    },
  });
  assert.match(own.stderr, /GitHub said: "Unprocessable Entity: Can not request changes on your own pull request"/);
  const redirect = await send(args, { post: fakePost(posts, 302, { location: 'https://evil.example.test/' }) });
  assert.equal(redirect.code, 1);
  assert.match(redirect.stderr, /a redirect is never followed, and nothing was posted/);
  const down = await send(args, {
    post: async () => {
      throw new Error(`connect ECONNREFUSED with ${GH_TOKEN}`);
    },
  });
  assert.equal(down.code, 1);
  assert.match(down.stderr, /Could not reach GitHub at github\.example\.test for the review: .*It may or may not have arrived: look at the pull request before sending again\./);
  assert.ok(!down.stderr.includes(GH_TOKEN), 'the token is cut out of an error text by value');
  assert.equal(loadInvestigation(id)!.review!.sent, undefined, 'a refused review is not marked sent');
  // no token: nothing is read or posted
  const cred = path.join(h.harnessHome, 'secrets', 'github.json');
  const kept = fs.readFileSync(cred, 'utf8');
  fs.rmSync(cred);
  try {
    const r = await send(args, { post });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /no GitHub token for github\.example\.test\. The user runs `harness github token set` in a terminal; an agent cannot run that command\. Nothing was posted/);
  } finally {
    fs.writeFileSync(cred, kept, { mode: 0o600 });
  }
});

test('the send posts ONE review to the configured host: the commit, the event, the comments on changed lines with side RIGHT, the body with its closing line; then it is marked sent and not sent twice', async () => {
  const posts: Posted[] = [];
  const seen: Array<{ url: string; auth: string }> = [];
  process.env.HARNESS_NO_INSTRUMENT = '';
  try {
    const r = await send(['--draft', draft, '--verdict', 'comment'], { get: fakeGithub(fx, {}, seen), post: fakePost(posts, 200) });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(posts.length, 1, 'one POST');
    const p = posts[0];
    assert.equal(p.url, REVIEWS_URL);
    assert.equal(p.auth, `Bearer ${GH_TOKEN}`);
    assert.deepEqual(Object.keys(p.body), ['commit_id', 'body', 'event', 'comments']);
    assert.equal(p.body.commit_id, fx.headSha);
    assert.equal(p.body.event, 'COMMENT');
    assert.deepEqual(p.body.comments, [
      { path: 'src/api/stock.ts', line: 2, side: 'RIGHT', body: COMMENT_EMPTY },
      { path: 'src/api/stock.ts', line: 7, side: 'RIGHT', body: `${COMMENT_THRESHOLD} (lines 6 to 7)` },
    ]);
    assert.ok(p.body.body.startsWith(`${SUMMARY}\n\n**Also noticed, in code this pull request does not change:**\n- \`src/util.ts:2\` `));
    assert.ok(!/\*\*(Correctness|Acceptance criteria|Team standards)\*\*|traced through the code|\(ran it\)/.test(JSON.stringify(p.body)), 'nothing but the reviewer\'s own words is posted');
    assert.doesNotMatch(p.body.body, /AI assistant|drafted with/i, 'nothing is added to the sender\'s text');
    // the one read before the POST: the pull request itself, on the same host
    assert.deepEqual(seen.map((s) => s.url), [`${API}/pulls/7`]);
    assert.equal(r.stdout, `Posted one review on acme/app#7 on ${HOST}: comments only, no verdict, 2 comments on changed lines.\n  ${PR_URL}\nA review never authorizes merging: merging, replying and resolving threads stay with the user.\n`);
    assert.ok(!r.stdout.includes('evil.example.test'), 'no address from the response is printed');
    const inv = loadInvestigation(id)!;
    assert.deepEqual([inv.review!.sent?.verdict, inv.review!.sent?.comments], ['comment', 2]);

    // a second send would post every comment twice
    const again = await send(['--draft', draft, '--verdict', 'approve'], { post: fakePost(posts) });
    assert.equal(again.code, 1);
    assert.match(again.stderr, /this review was already sent \(.* UTC, as comment\); sending it again would post every comment twice/);
    assert.equal(posts.length, 1);

    // the events carry the id, an outcome word and counts: never the token, the text or the repository
    const log = fs.readFileSync(path.join(h.harnessHome, 'logs', 'events.jsonl'), 'utf8');
    const events = log.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === 'review.send');
    assert.deepEqual(events.map((e) => e.ids.outcome), ['sent', 'bad-draft']);
    assert.deepEqual(events[0].ids, { outcome: 'sent', investigation: id, source: 'stored' });
    assert.deepEqual(events[0].counts, { comments: 2, comment: 1, status: 200 });
    for (const word of [GH_TOKEN, 'acme', 'stock', 'threshold', 'count works']) assert.ok(!log.includes(word), `not in the event log: ${word}`);
  } finally {
    process.env.HARNESS_NO_INSTRUMENT = '1';
  }
});

test('a verdict is the sender\'s: approve and request-changes post that event (the user\'s own run), and a quick review adds nothing to the body', async () => {
  const base = JSON.parse(fs.readFileSync(draft, 'utf8')) as ReviewDraft;
  assert.equal(reviewPayload(base, 'approve').event, 'APPROVE');
  assert.equal(reviewPayload(base, 'request-changes').event, 'REQUEST_CHANGES');
  assert.equal(reviewPayload(base, 'comment').comments.length, 2, 'a pre-existing finding is never posted on a line');
  const quick = reviewPayload({ ...base, quick: true }, 'comment');
  assert.equal(quick.body, base.body.trim(), 'a quick review adds nothing to the sender\'s text');
  // through the command: a finished review of the same commit, sent with a verdict
  const inv = loadInvestigation(id)!;
  saveInvestigation({ ...inv, review: { ...inv.review!, sent: undefined } });
  const posts: Posted[] = [];
  const r = await send(['--draft', draft, '--verdict=request-changes'], { post: fakePost(posts, 201) });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(posts[0].body.event, 'REQUEST_CHANGES');
  assert.match(r.stdout, /^Posted one review on acme\/app#7 on github\.example\.test: verdict "request-changes", 2 comments on changed lines\./);
});

test('a draft with something credential-shaped in it is refused even when it is the finished one', async () => {
  const inv = loadInvestigation(id)!;
  const text = fs.readFileSync(draft, 'utf8');
  const leak = text.replace('The count works.', `The key is ghp_${'A1b2'.repeat(9)}.`);
  fs.writeFileSync(draft, leak);
  saveInvestigation({ ...inv, review: { ...inv.review!, sent: undefined, draftHash: sha256(leak) } });
  try {
    const posts: Posted[] = [];
    const r = await send(['--draft', draft, '--verdict', 'comment'], { post: fakePost(posts) });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /the review text looks like it holds a credential .*nothing was posted/);
    assert.ok(!r.stderr.includes('ghp_'));
    assert.deepEqual(posts, []);
    const dry = await send(['--draft', draft, '--verdict', 'comment', '--dry-run']);
    assert.equal(dry.code, 1, 'the preview does not print it either');
    assert.ok(!(dry.stdout + dry.stderr).includes('ghp_'));
  } finally {
    fs.writeFileSync(draft, text);
    saveInvestigation(inv);
  }
});

test('the POST of the client: the configured host only, https only, no redirect followed, the token only in the header', async () => {
  const host = githubHostOf(`https://${HOST}`);
  assert.ok(host.ok);
  const posts: Posted[] = [];
  const prev = setHttpPost(fakePost(posts, 201));
  try {
    const ok = await githubPost(host.host, GH_TOKEN, '/repos/acme/app/pulls/7/reviews', { a: 1 }, 'the review');
    assert.equal(ok.ok, true);
    assert.deepEqual([posts[0].url, posts[0].auth, posts[0].body], [REVIEWS_URL, `Bearer ${GH_TOKEN}`, { a: 1 }]);
    // an address that leaves the API path, or holds `..`, is refused before any request
    for (const bad of ['/../../evil', '/repos/acme/app/../../../x', '/%2e%2e/x']) {
      const r = await githubPost(host.host, GH_TOKEN, bad, {}, 'the review');
      assert.equal(r.ok, false, bad);
      assert.equal(!r.ok && r.kind, 'refused');
    }
    const other = await githubPost({ ...host.host, api: 'http://github.example.test/api/v3' }, GH_TOKEN, '/x', {}, 'the review');
    assert.equal(!other.ok && other.kind, 'refused', 'never over http');
    const spaced = await githubPost(host.host, 'a token with spaces', '/x', {}, 'the review');
    assert.equal(!spaced.ok && spaced.kind, 'refused');
    assert.equal(posts.length, 1, 'none of the refused calls reached the HTTP layer');
  } finally {
    setHttpPost(prev);
  }
});

test('the changed files of a pull request: the head-side line ranges of a patch, paging, and names that are not plain paths', async () => {
  assert.deepEqual(patchRanges('@@ -1,3 +1,4 @@\n a\n+b\n c\n d\n@@ -10,2 +11,5 @@ fn\n x\n+y\n+z\n-w\n+v\n\\ No newline at end of file').ranges, [[2, 2], [12, 13], [14, 14]].reduce<Array<[number, number]>>((acc, r) => {
    const last = acc[acc.length - 1];
    if (last && last[1] === r[0] - 1) last[1] = r[1];
    else acc.push([r[0], r[1]]);
    return acc;
  }, []));
  assert.deepEqual(patchRanges('@@ -0,0 +1,2 @@\n+one\n+two').ranges, [[1, 2]]);
  assert.deepEqual(patchRanges('@@ -1,2 +0,0 @@\n-one\n-two').ranges, []);
  for (const p of ['../x', '/etc/passwd', 'a/../b', 'C:\\x', 'a\\b', '', 'a//b', 'a\nb']) assert.equal(safeRepoPath(p), false, JSON.stringify(p));
  assert.equal(safeRepoPath('src/a b/c.ts'), true);
  const host = githubHostOf(`https://${HOST}`);
  assert.ok(host.ok);
  const page2 = `${API}/pulls/7/files?per_page=100&page=2`;
  const noHeaders: Record<string, string> = {};
  const get: HttpGet = async (url) => {
    if (url === `${API}/pulls/7/files?per_page=100`) return { status: 200, headers: { ...noHeaders, link: `<${page2}>; rel="next"` }, body: JSON.stringify([{ filename: 'a.ts', status: 'modified', patch: '@@ -1 +1,2 @@\n a\n+b' }, { filename: '../evil', status: 'added', patch: '@@ -0,0 +1 @@\n+x' }]) };
    if (url === page2) return { status: 200, headers: noHeaders, body: JSON.stringify([{ filename: 'img.png', status: 'added' }, { filename: 'old.ts', status: 'removed' }]) };
    return { status: 404, headers: noHeaders, body: '{}' };
  };
  const prev = setHttpGet(get);
  try {
    const r = await readPrFiles(host.host, GH_TOKEN, { owner: 'acme', repo: 'app', number: 7 });
    assert.ok(r.ok);
    assert.deepEqual(r.files.map((f) => [f.path, f.status, f.ranges, f.noPatch]), [['a.ts', 'modified', [[2, 2]], false], ['img.png', 'added', [], true], ['old.ts', 'removed', [], false]]);
    assert.deepEqual([r.skipped, r.truncated], [1, false]);
  } finally {
    setHttpGet(prev);
  }
  assert.equal(parseDraft('{}').ok, false);
});
