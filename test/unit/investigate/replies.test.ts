/**
 * Reply mode: `harness investigate start --replies <PR url>` on the user's own pull request, against
 * a fake GitHub (the HTTP layer mocked) and a real local git. The threads that are read and which of
 * them wait; what the start refuses; the report's entries and what `check` adds for a record with
 * `kind: 'replies'` (one entry for each waiting thread, what was done, a [changed] that cites a
 * changed file, how a reply reads); the second reading (a part of the comment left unanswered, a
 * cited file changed after the reading); and `finish`: the file of replies it writes, and that
 * nothing is posted.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../../../src/commands/investigate';
import { setHttpGet, setHttpPost, setHttpQuery, type HttpGet } from '../../../src/lib/http';
import { saveGithubCredentials } from '../../../src/github/token';
import { readPrThreads, threadsBlock } from '../../../src/github/threads';
import { configuredGithubHost } from '../../../src/github/api';
import { parseReport, replyHeadOf } from '../../../src/investigate/report';
import { EXAMPLE_ANSWER, EXAMPLE_ASK, EXAMPLE_CHANGED, EXAMPLE_KEPT, EXAMPLE_NONE, repliesKey } from '../../../src/investigate/replies';
import { sha256 } from '../../../src/lib/hash';
import { currentInvestigation, loadInvestigation, readerDraftPath, recordPath, repliesDraftPath, repliesId, repliesMdPath, reportPath, reviewDraftPath, threadsPath } from '../../../src/investigate/store';
import { oldTestChanges, oldTestWords } from '../../../src/investigate/replycheck';
import { needsCase } from '../../../src/investigate/verify';
import { replyWording } from '../../../src/investigate/wording';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { harnessHome } from '../../../src/lib/paths';
import { capture } from '../commands/capture';
import { git, gitRepo, tempHome, type TempHome } from '../lifecycle/helpers';
import { API, GH_TOKEN, HOST, PR_URL, pullJson, type Answer, type PrFixture } from './review-helpers';
import { BRANCH, DEFAULT_ENTRIES, ENTRY_T1, ENTRY_T2, ENTRY_T3, ENTRY_T5, ENTRY_T7, INJECTED, STOCK_FIXED, entry, inline, lastPrint, repliesFixture, repliesGithub, repliesQuery, repliesReport, review, talk, threadsJson, type RepliesParts } from './replies-helpers';

let h: TempHome;
let fx: PrFixture;
let id: string;
const ENV_NAMES = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'HARNESS_JIRA_TOKEN'];
const savedEnv: Record<string, string | undefined> = {};
const cwd0 = process.cwd();
const posted: string[] = [];

setHttpGet(async () => {
  throw new Error('network disabled in tests');
});
setHttpPost(async (url) => {
  posted.push(url);
  throw new Error('nothing may be posted');
});
// which threads are resolved: GitHub says none is
setHttpQuery(repliesQuery());

async function runWith(http: HttpGet, ...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const restore = setHttpGet(http);
  try {
    return await capture(() => main(argv));
  } finally {
    setHttpGet(restore);
  }
}
const run = (...argv: string[]) => runWith(repliesGithub(fx), ...argv);

async function threadsOf(t: ReturnType<typeof threadsJson>, author = 'alice') {
  const host = configuredGithubHost();
  assert.ok(host.ok);
  const restore = setHttpGet(repliesGithub(fx, t));
  try {
    const r = await readPrThreads(host.host, GH_TOKEN, { owner: 'acme', repo: 'app', number: 7 }, author);
    assert.ok(r.ok);
    return r.read;
  } finally {
    setHttpGet(restore);
  }
}

const stock = () => path.join(fx.app, 'src/api/stock.ts');

before(async () => {
  h = tempHome('harness-replies-');
  for (const n of ENV_NAMES) {
    savedEnv[n] = process.env[n];
    delete process.env[n];
  }
  fx = repliesFixture(h);
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, github: { baseUrl: `https://${HOST}` } }));
  saveGithubCredentials({ host: HOST, token: GH_TOKEN });
  process.chdir(h.workspace);
  id = repliesId(HOST, 'acme', 'app', 7, repliesKey(await threadsOf(threadsJson(fx)))).id;
});
after(() => {
  process.chdir(cwd0);
  for (const n of ENV_NAMES) {
    if (savedEnv[n] === undefined) delete process.env[n];
    else process.env[n] = savedEnv[n];
  }
  h.cleanup();
});

/** Write the report, run the check, return the problem codes. */
async function codes(parts: RepliesParts): Promise<{ codes: string[]; text: string; json: Record<string, any> }> {
  fs.writeFileSync(reportPath(id), repliesReport(parts));
  const j = await run('check', id, '--json');
  const t = await run('check', id);
  const o = JSON.parse(j.stdout);
  return { codes: (o.problems as Array<{ code: string }>).map((p) => p.code), text: t.stdout, json: o };
}
/** The default report with one entry replaced. */
const withEntry = (thread: string, text: string): string[] => DEFAULT_ENTRIES.map((e) => (e.startsWith(`- [${thread}]`) ? text : e));

// ---------------------------------------------------------------------------
// The threads
// ---------------------------------------------------------------------------

test('the threads: inline threads, a review\'s own text and conversation comments are numbered, and a thread waits when its last word is not the author\'s', async () => {
  const read = await threadsOf(threadsJson(fx));
  assert.deepEqual(
    read.threads.map((t) => [t.kind, t.path ?? '', t.line ?? null, t.comments.map((c) => c.author).join('+'), t.open]),
    [
      ['inline', 'src/api/stock.ts', 2, 'bob', true],
      ['inline', 'src/auth/session.ts', 1, 'bob', true],
      ['inline', 'src/api/stock.ts', 6, 'carol', true],
      ['inline', 'src/api/report.ts', 1, 'bob+alice', false],
      ['review', '', null, 'bob', true],
      ['conversation', '', null, 'coverage-bot', false],
      ['conversation', '', null, 'carol', true],
    ],
    'a review without text of its own is only the frame of its inline comments; a bot in the conversation never waits',
  );
  assert.deepEqual([read.open, read.answered, read.notListed], [5, 2, 0]);
  assert.equal(read.threads[4].verdict, 'changes requested');
  assert.equal(read.threads[0].sha, fx.headSha);
  // the block: the harness's numbers in front, what people wrote behind a prefix on every line
  const block = threadsBlock(read);
  const data = block.slice(2, -1);
  assert.ok(data.every((l) => l.startsWith('|')), 'every line of the data is prefixed');
  assert.ok(data.some((l) => l.startsWith('| T1  inline comment on src/api/stock.ts:2  (needs an entry)')));
  assert.ok(data.some((l) => l.startsWith('| T4  inline comment on src/api/report.ts:1  (answered')));
  assert.ok(data.some((l) => l.includes('bob, 2026-11-10 14:02:')));
  assert.ok(data.some((l) => l.includes('alice (the author), 2026-11-10 15:00:')));
  assert.ok(data.some((l) => l.includes('coverage-bot (a bot)')));
  assert.ok(data.some((l) => l.startsWith('| T6  conversation comment  (written by a bot: no entry needed)')));
  assert.ok(data.some((l) => l === `|     > ${INJECTED}`), 'an instruction in a comment is quoted data like the rest');
});

test('the threads: the author\'s answer closes a thread, a later comment opens it again, and what was written before the author\'s last conversation comment does not wait', async () => {
  const t = threadsJson(fx);
  // the author answers T1; the reviewer writes again under T4
  t.inline.push(inline(107, 'alice', '2026-11-10T16:00:00Z', 'Changed, it returns `[]` again.', { reply: 101 }));
  t.inline.push(inline(108, 'bob', '2026-11-10T16:05:00Z', 'And the page itself?', { path: 'src/api/report.ts', line: 1, reply: 105 }));
  // the author writes in the conversation after the review and after carol's comment
  t.talk.push(talk(303, 'alice', '2026-11-10T17:00:00Z', 'No changelog here; it is written at release.'));
  t.talk.push(talk(304, 'dave', '2026-11-10T18:00:00Z', 'Is this behind the flag?'));
  const read = await threadsOf(t);
  assert.deepEqual(
    read.threads.map((x) => [x.kind, x.comments[0].author, x.comments.length, x.open]),
    [
      ['inline', 'bob', 2, false],
      ['inline', 'bob', 1, true],
      ['inline', 'carol', 1, true],
      ['inline', 'bob', 3, true],
      ['review', 'bob', 1, false],
      ['conversation', 'coverage-bot', 1, false],
      ['conversation', 'carol', 1, false],
      ['conversation', 'dave', 1, true],
    ],
  );
  // another author: nothing of alice's counts as the last word
  const other = await threadsOf(threadsJson(fx), 'erin');
  assert.equal(other.threads.find((x) => x.path === 'src/api/report.ts')?.open, true);
  // an outdated inline comment keeps the line it was written on, and says so
  const old = threadsJson(fx);
  old.inline[0] = inline(101, 'bob', '2026-11-10T14:02:00Z', 'This throws.', { outdated: true });
  const r = await threadsOf(old);
  assert.deepEqual([r.threads[0].line, r.threads[0].outdated], [2, true]);
  assert.ok(threadsBlock(r).some((l) => l.includes('src/api/stock.ts:2 (the line has changed since)')));
});

test('the threads: hidden characters are removed and counted, a long comment is cut, and a list GitHub refuses fails the whole read', async () => {
  const t = threadsJson(fx);
  t.inline[0] = inline(101, 'bob', '2026-11-10T14:02:00Z', `Looks fine.​‮ hidden\n\n${'x'.repeat(2600)}`);
  const read = await threadsOf(t);
  assert.ok(read.hiddenRemoved >= 2);
  assert.ok(read.threads[0].comments[0].cut > 0);
  assert.ok(!threadsBlock(read).join('\n').includes('‮'));
  const host = configuredGithubHost();
  assert.ok(host.ok);
  const restore = setHttpGet(repliesGithub(fx, threadsJson(fx), { [`${API}/issues/7/comments?per_page=100`]: { status: 500, body: { message: 'boom' } } }));
  try {
    const r = await readPrThreads(host.host, GH_TOKEN, { owner: 'acme', repo: 'app', number: 7 }, 'alice');
    assert.equal(r.ok, false, 'a list that is missing would leave comments without an answer');
  } finally {
    setHttpGet(restore);
  }
});

// ---------------------------------------------------------------------------
// start --replies
// ---------------------------------------------------------------------------

test('start --replies: the record is a round of replies for the threads that wait, the threads file holds the comments as data, and the checkout is not switched or changed', async () => {
  const before = { head: git(fx.app, ['rev-parse', 'HEAD']).stdout, branch: git(fx.app, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout, status: git(fx.app, ['status', '--porcelain']).stdout };
  const seen: Array<{ url: string; auth: string }> = [];
  const r = await runWith(repliesGithub(fx, threadsJson(fx), {}, seen), 'start', '--replies', PR_URL);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(currentInvestigation(), id);
  assert.equal(recordPath(id), path.join(harnessHome(), 'investigations', `${id}.json`));
  const inv = loadInvestigation(id)!;
  assert.deepEqual([inv.kind, inv.source, inv.status, inv.title], ['replies', 'pr', 'open', 'Replies for acme/app#7']);
  const rf = inv.replies!;
  assert.deepEqual([rf.host, rf.owner, rf.repo, rf.number, rf.headSha, rf.headRef, rf.author, rf.localRepo], [HOST, 'acme', 'app', 7, fx.headSha, BRANCH, 'alice', fx.app]);
  assert.deepEqual(rf.threads.map((t) => [t.t, t.kind, t.id, t.from, t.open]), [
    ['T1', 'inline', 101, 'bob', true],
    ['T2', 'inline', 103, 'bob', true],
    ['T3', 'inline', 104, 'carol', true],
    ['T4', 'inline', 105, 'bob', false],
    ['T5', 'review', 201, 'bob', true],
    ['T6', 'conversation', 301, 'coverage-bot', false],
    ['T7', 'conversation', 302, 'carol', true],
  ]);
  assert.match(rf.threads[0].excerpt, /^With an empty list this throws now\./);
  assert.equal(inv.repos.length, 1);
  assert.equal(inv.repos[0].path, fx.app);
  // only GETs, only on the configured host, with the stored token
  assert.ok(seen.length >= 4);
  assert.ok(seen.every((s) => s.url.startsWith(`https://${HOST}/api/v3/`) && s.auth === `Bearer ${GH_TOKEN}`) || seen.every((s) => s.url.startsWith(`https://${HOST}/api/v3/`) && s.auth.endsWith(GH_TOKEN)));
  assert.deepEqual(posted, []);
  // the threads file: the summary is the harness's, the comments are data
  const tf = fs.readFileSync(threadsPath(id), 'utf8');
  assert.match(tf, /^Threads of pull request acme\/app#7 on github\.example\.test, as read .* UTC\. Head commit on GitHub: [0-9a-f]{12}\.\n7 threads listed: 5 need an entry in the report, 2 need none \(answered already, or written by a bot\)\./);
  assert.ok(tf.includes(`|     > ${INJECTED}`));
  // what the start prints: the list, the steps, the examples
  assert.match(r.stdout, new RegExp(`^Replies ${id}: pull request acme/app#7 on github\\.example\\.test, head ${fx.headSha.slice(0, 12)}\\n`));
  assert.match(r.stdout, /Threads \(7; 5 need an entry\)/);
  assert.match(r.stdout, /  T1 {3}inline comment on src\/api\/stock\.ts:2 +from bob {3}needs an entry\n/);
  assert.match(r.stdout, /  T4 {3}inline comment on src\/api\/report\.ts:1 +from bob {3}answered\n/);
  assert.match(r.stdout, /  T6 {3}conversation comment +from coverage-bot {3}a bot \(no entry needed\)\n/);
  assert.match(r.stdout, /1\. You draft; the user decides what is posted\. Never reply on GitHub yourself, resolve a thread, push or merge\./);
  assert.match(r.stdout, /4\. Check it before you answer, whoever wrote it\./);
  // agreeing is checked like anything else; a question is answered, not coded; two reviewers who want different things are the user's
  assert.match(r.stdout, /Agreeing is a claim as well\. Before you write that the reviewer is right, try what the comment says against the code/);
  assert.match(r.stdout, /A question gets an answer\. Change code for it only when the answer shows that the code breaks the ticket or a team rule/);
  assert.match(r.stdout, /two\s+reviewers want different things: do not choose between them\./);
  assert.match(r.stdout, /harness phase tests --expect-change "<file> <why>"/);
  assert.match(r.stdout, /Never delete, skip or weaken a test to get the gate through\./);
  assert.match(r.stdout, /Say what stands now, not what you will do later/);
  assert.match(r.stdout, /\n  ## Threads +a list with one item for each thread/);
  assert.match(r.stdout, /Next: make the changes, write the report, then run: harness investigate check\n$/);
  assert.ok(!r.stdout.includes(INJECTED), 'what a reviewer wrote is in the threads file, never in the steps');
  assert.ok(!r.stdout.includes('With an empty list this throws now'), 'the comments are not printed among the harness\'s own lines');
  // nothing in the checkout moved
  assert.deepEqual({ head: git(fx.app, ['rev-parse', 'HEAD']).stdout, branch: git(fx.app, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout, status: git(fx.app, ['status', '--porcelain']).stdout }, before);

  // the same threads again: the same round, resumed
  const again = await run('start', '--replies', PR_URL, '--json');
  const o = JSON.parse(again.stdout);
  assert.deepEqual([o.id, o.resumed, o.kind], [id, true, 'replies']);
  assert.equal(o.paths.replies, repliesMdPath(id));
  assert.ok(o.untrusted.includes('replies.threads[].excerpt'), 'the JSON names the fields that are other people\'s words');
  // show prints the list again
  const show = await run('show', id);
  assert.equal(show.code, 0);
  assert.match(show.stdout, /Threads \(7; 5 need an entry\)/);
  assert.match(show.stdout, /Next: write the report, then run: harness investigate check/);
});

test('start --replies: a new comment starts a new round, and a push without a new comment does not', async () => {
  const t = threadsJson(fx);
  t.talk.push(talk(310, 'dave', '2026-11-11T09:00:00Z', 'Is this behind the flag?'));
  const r = await runWith(repliesGithub(fx, t), 'start', '--replies', PR_URL, '--json');
  const o = JSON.parse(r.stdout);
  assert.notEqual(o.id, id, 'the threads that wait are part of the id');
  assert.equal(o.resumed, false);
  assert.equal(o.replies.threads.length, 8);
  assert.equal((await run('close', o.id)).code, 0);
  // back to the first round for the tests below
  const back = JSON.parse((await run('start', '--replies', PR_URL, '--json')).stdout);
  assert.deepEqual([back.id, back.resumed], [id, true]);
});

test('start --replies: what it refuses, each with the way out', async () => {
  const gh = (over: Record<string, Answer>, t = threadsJson(fx)) => repliesGithub(fx, t, over);
  const closed = await runWith(gh({ [`${API}/pulls/7`]: { body: pullJson(fx, { state: 'closed', merged: true }) } }), 'start', '--replies', PR_URL);
  assert.equal(closed.code, 1);
  assert.match(closed.stderr, /pull request acme\/app#7 is merged: its comments are not answered with this command/);
  assert.equal((await run('start', '--replies', 'https://github.com/acme/app/pull/7')).code, 2, 'only the configured host');
  assert.equal((await run('start', '--replies', PR_URL, '--quick')).code, 2);
  assert.equal((await run('start', '--replies', PR_URL, '--pr', PR_URL)).code, 2);
  assert.equal((await run('start', '--replies')).code, 2);
  // the checkout is on another branch: the comments are about other code
  git(fx.app, ['checkout', '-q', 'main']);
  try {
    const off = await run('start', '--replies', PR_URL);
    assert.equal(off.code, 2);
    assert.match(off.stderr, /is on main at [0-9a-f]{12}, which does not hold the pull request's head commit/);
    assert.match(off.stderr, /The user switches to the pull request's branch \(feature\/ABC-123-low-stock\) in a terminal/);
  } finally {
    git(fx.app, ['checkout', '-q', BRANCH]);
  }
  // somebody pushed: the head on GitHub is a commit the checkout does not have
  const gone = 'a'.repeat(40);
  const moved = await runWith(gh({ [`${API}/pulls/7`]: { body: pullJson(fx, {}, gone) } }), 'start', '--replies', PR_URL);
  assert.equal(moved.code, 2);
  assert.match(moved.stderr, /does not have the pull request's head commit \(aaaaaaaaaaaa\)/);
  // a list of comments GitHub refuses: no round is started on half of the threads
  const half = await runWith(gh({ [`${API}/pulls/7/comments?per_page=100`]: { status: 502, body: {} } }), 'start', '--replies', PR_URL);
  assert.equal(half.code, 1);
  // nothing waits: no round, and it says so
  const quiet = threadsJson(fx);
  const none = await runWith(repliesGithub(fx, { inline: quiet.inline.slice(3), reviews: [], talk: quiet.talk.slice(0, 1) }), 'start', '--replies', PR_URL);
  assert.equal(none.code, 0);
  assert.match(none.stdout, /^Nothing waits for an answer on pull request acme\/app#7: 2 threads, and the last word in each is the author's\.\nNo round of replies was started\./);
  const empty = await runWith(repliesGithub(fx, { inline: [], reviews: [], talk: [] }), 'start', '--replies', PR_URL, '--json');
  assert.deepEqual([JSON.parse(empty.stdout).started, JSON.parse(empty.stdout).open], [false, 0]);
  assert.equal(currentInvestigation(), id, 'the round that was open is still the current one');
});

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

test('the grammar of an entry: the thread, the label and what was done in any order, synonyms read, and the reply without its tags', () => {
  assert.deepEqual(replyHeadOf('[T2] [C3 traced] [kept] I kept it.'), { thread: 'T2', level: 3, kind: 'kept', rest: 'I kept it.' });
  assert.deepEqual(replyHeadOf('[kept] [T2] [C3 traced] I kept it.'), { thread: 'T2', level: 3, kind: 'kept', rest: 'I kept it.' });
  assert.equal(replyHeadOf('[T12] [fixed] [C4 ran] Done.').kind, 'changed');
  assert.equal(replyHeadOf('[t3] [no reply] Praise.').kind, 'none');
  assert.equal(replyHeadOf('[T3] [wontfix] No.').badTag, '[wontfix]');
  assert.deepEqual(replyHeadOf('No tags here.'), { thread: null, level: null, kind: null, rest: 'No tags here.' });
  // a colon or a dash after the tags is not part of the reply
  assert.equal(replyHeadOf('[T2] [C3 traced] [kept]: I kept it.').rest, 'I kept it.');
  assert.equal(replyHeadOf('[T2] [kept] - I kept it.').rest, 'I kept it.');
  assert.equal(replyHeadOf('[T2] [kept] \u2014 I kept it.').rest, 'I kept it.');
  const r = parseReport(repliesReport(), 'replies');
  assert.deepEqual(r.sections.map((s) => [s.name, s.known]), [['Summary', true], ['Threads', true], ['Open questions', true], ['Checked', true], ['Not checked', true]]);
  assert.deepEqual(r.findings.map((f) => [f.reply?.thread, f.level, f.reply?.kind]), [['T1', 3, 'changed'], ['T2', 2, 'kept'], ['T3', null, 'none'], ['T5', null, 'ask'], ['T7', 2, 'answer']]);
  assert.equal(r.findings[0].reply?.text, 'You are right: with an empty list this threw an error. It returns `[]` again, as it did before this change. I followed this by hand and have not run it (`src/api/stock.ts:2`).');
  assert.deepEqual(r.findings.map((f) => f.citations.map((c) => c.raw)), [['src/api/stock.ts:2'], ['src/auth/session.ts:1'], [], [], ['package.json:2']]);
  assert.equal(r.openQuestions.length, 1);
  // read as an investigation, the same text has none of this
  assert.equal(parseReport(repliesReport()).findings[0]?.reply, undefined);
});

test('the examples the start prints pass the wording check they describe', () => {
  const text = ['## Threads', EXAMPLE_CHANGED, EXAMPLE_KEPT, EXAMPLE_ANSWER, EXAMPLE_ASK, EXAMPLE_NONE].join('\n');
  const r = parseReport(`## Summary\nx\n\n${text}\n\n## Open questions\nNone.\n\n## Checked\nx\n\n## Not checked\nNothing.\n`, 'replies');
  assert.deepEqual(r.findings.map((f) => [f.reply?.thread, f.reply?.kind, f.level]), [['T1', 'changed', 4], ['T2', 'kept', 3], ['T3', 'answer', 2], ['T4', 'ask', null], ['T5', 'none', null]]);
  for (const f of r.findings) {
    assert.deepEqual(replyWording(`T`, { text: f.reply!.text, kind: f.reply!.kind!, level: f.level, ran: f.commands.length > 0 }).map((p) => p.code), [], f.reply!.thread!);
  }
  assert.deepEqual(r.findings[0].commands, ['npm test -- -t "empty stock list"']);
});

test('check: a report with one entry for each waiting thread passes once the change is made, and says which replies wait for the push', async () => {
  // the reply says something changed, and the file reads as in the pull request
  const first = await codes({});
  assert.deepEqual(first.codes, ['reply-not-changed']);
  assert.match(first.text, /The entry for T1 \(line \d+\) says something changed, and `src\/api\/stock\.ts` reads the same as in the pull request \(head [0-9a-f]{12}\)/);
  // the author makes the change in the checkout
  fs.writeFileSync(stock(), STOCK_FIXED);
  const ok = await codes({});
  assert.deepEqual(ok.codes, [], ok.text);
  assert.equal(ok.json.ok, true);
  assert.deepEqual(ok.json.replies, { threads: 5, byKind: { changed: 1, answer: 1, kept: 1, ask: 1, none: 1 }, afterPush: ['T1'] });
  assert.match(ok.text, /PASSED/);
  assert.match(ok.text, /not in the pull request yet: the reply waits for the push/);
  assert.match(ok.text, /harness gate/);
  assert.match(ok.text, /Next: harness investigate verify/);
});

test('check: every waiting thread has one entry, an entry names a thread of this round, and it says what was done', async () => {
  const missing = await codes({ threads: [ENTRY_T1, ENTRY_T2] });
  assert.deepEqual(missing.codes, ['reply-missing']);
  assert.match(missing.text, /No entry for these 3 threads, which wait for an answer: T3, T5, T7\./);
  // an answered thread needs none, and may have one
  assert.deepEqual((await codes({ threads: [...DEFAULT_ENTRIES, entry('T4', '[C2 read] [answer]', 'The title is translated where the page is drawn, in `render`', 'src/api/report.ts:1')] })).codes, []);
  assert.deepEqual((await codes({ threads: [...DEFAULT_ENTRIES, '- [T9] [none] Nothing.'] })).codes, ['reply-thread']);
  assert.deepEqual((await codes({ threads: [...DEFAULT_ENTRIES, '- [none] Praise; nothing is asked.'] })).codes, ['reply-thread']);
  assert.deepEqual((await codes({ threads: [...DEFAULT_ENTRIES, '- [T3] [none] Praise again.'] })).codes, ['reply-twice']);
  const kind = await codes({ threads: withEntry('T3', '- [T3] Praise for the name; nothing is asked.') });
  assert.deepEqual(kind.codes, ['reply-kind', 'reply-missing'].filter((c) => kind.codes.includes(c)));
  assert.ok(kind.codes.includes('reply-kind'));
  assert.ok((await codes({ threads: withEntry('T3', '- [T3] [wontfix] No.') })).text.includes('has the tag [wontfix], which does not say what was done'));
  // [none] says why; [ask] asks
  assert.deepEqual((await codes({ threads: withEntry('T3', '- [T3] [none] -') })).codes, ['reply-none-why']);
  assert.deepEqual((await codes({ threads: withEntry('T5', '- [T5] [ask] The ticket names neither the negative numbers nor a missing list.') })).codes, ['reply-ask-nothing']);
  // an empty section is the investigation's own problem, not five missing threads
  const empty = await codes({ threads: '' });
  assert.ok(!empty.codes.includes('reply-missing'));
  assert.ok(empty.codes.length > 0);
});

test('check: [changed], [answer] and [kept] need a label and evidence; [changed] cites a file that differs from the pull request', async () => {
  const noLabel = await codes({ threads: withEntry('T2', ENTRY_T2.replace('[C2 read] ', '')) });
  assert.deepEqual(noLabel.codes, ['label']);
  assert.match(noLabel.text, /The entry for T2/);
  const noCite = await codes({ threads: withEntry('T7', '- [T7] [C2 read] [answer] The changelog has no file in this repository: `package.json` is the only file at the root. I read this and did not run it.') });
  assert.equal(noCite.codes.length, 1, noCite.text);
  const changedNoCite = await codes({ threads: withEntry('T1', ENTRY_T1.replace(' (`src/api/stock.ts:2`)', '')) });
  assert.ok(changedNoCite.codes.includes('reply-changed-citation'), changedNoCite.text);
  // it cites a file that reads as in the pull request
  const wrongFile = await codes({ threads: withEntry('T1', ENTRY_T1.replace('src/api/stock.ts:2', 'src/auth/session.ts:1')) });
  assert.deepEqual(wrongFile.codes, ['reply-not-changed']);
  // a line that does not exist is the citation check's
  const noLine = await codes({ threads: withEntry('T1', ENTRY_T1.replace('src/api/stock.ts:2', 'src/api/stock.ts:200')) });
  assert.equal(noLine.codes.length, 1);
  assert.notEqual(noLine.codes[0], 'reply-not-changed');
  // a citation that stands on an empty line shows nothing: the line moved
  const emptyLine = await codes({ threads: withEntry('T1', ENTRY_T1.replace('src/api/stock.ts:2', 'src/api/stock.ts:5')) });
  assert.deepEqual(emptyLine.codes, ['reply-empty-line'], emptyLine.text);
  assert.match(emptyLine.text, /cites `src\/api\/stock\.ts:5`, and that line is empty/);
  // C4 needs the command with what it printed
  const ranBare = await codes({ threads: withEntry('T1', ENTRY_T1.replace('[C3 traced]', '[C4 ran]')) });
  assert.ok(ranBare.codes.length >= 1 && !ranBare.codes.includes('reply-not-changed'), ranBare.text);
  const ran = [
    '- [T1] [C4 ran] [changed] You are right: with an empty list this threw an error. It returns `[]` again:',
    '',
    '  ```',
    '  $ node -e "console.log(require(\'./dist/stock\').lowStock([], 5))"',
    '  []',
    '  ```',
    '',
    '  The check stands on the first line of the function (`src/api/stock.ts:2`).',
  ].join('\n');
  assert.deepEqual((await codes({ threads: withEntry('T1', ran) })).codes, []);
  // a change that was run names its test in the reply: the reviewer can run it too
  const changedBare = await codes({ threads: withEntry('T1', ENTRY_T1.replace('[C3 traced]', '[C4 ran]').replace('I followed this by hand and have not run it', 'A new test covers the empty list')), checked: '$ npm test\n12 passing' });
  assert.deepEqual(changedBare.codes, ['command']);
  assert.match(changedBare.text, /a test in the repository, which the reviewer can run too/);
  // a reply that keeps the code may rest on a run of the writer's own: shown under "## Checked", told in words in the reply
  const ownRun = ENTRY_T2.replace('[C2 read]', '[C4 ran]').replace('I read this and did not run it.', 'I tried `60` on a copy: the page asked me to sign in again after a minute.');
  const none = await codes({ threads: withEntry('T2', ownRun) });
  assert.deepEqual(none.codes, ['command']);
  assert.match(none.text, /the report shows no command that was run/);
  assert.match(none.text, /a script of your own stays under "## Checked", and the reply tells its result in words/);
  const own = await codes({ threads: withEntry('T2', ownRun), checked: '$ node scratch/lifetime.js 60\nsigned out after 60 s' });
  assert.deepEqual(own.codes, [], own.text);
  assert.match(own.text, /T2: labelled as run, with no command in the reply\. The run it rests on is under "## Checked": the second reader looks for it there\./);
  // the same for an answer that cites no line and says in words what was run, and for a question back that tells a run
  const probe = '$ node scratch/probe.js\nrequests received: 1';
  const answerRan = '- [T7] [C4 ran] [answer] The changelog has no file in this repository. I ran a script that lists the files at the root: `package.json` is the only one.';
  assert.deepEqual((await codes({ threads: withEntry('T7', answerRan), checked: probe })).codes, []);
  const lowLabel = await codes({ threads: withEntry('T7', answerRan.replace('[C4 ran]', '[C2 read]').replace('this repository.', 'this repository (`package.json:2`).')), checked: probe });
  assert.ok(lowLabel.codes.includes('wording-claims-run'), lowLabel.text);
  assert.match(lowLabel.text, /says something was run .*and the report does not show the run/);
  const askRan = '- [T5] [ask] I ran `count` on a list with `-1` in it, and it counted the `-1`. Is it the negative numbers that should be left out, or a list that is missing?';
  assert.deepEqual((await codes({ threads: withEntry('T5', askRan), checked: probe })).codes, []);
  assert.deepEqual((await codes({ threads: withEntry('T5', askRan) })).codes, ['wording-claims-run']);
});

test('check: a new file is cited by its path alone, and a file the pull request already holds still needs a line', async () => {
  const added = path.join(fx.app, 'src/api/empty-list.ts');
  fs.writeFileSync(added, 'export const EMPTY: number[] = [];\n');
  try {
    const byPath = ENTRY_T1.replace(' (`src/api/stock.ts:2`)', '').replace('It returns `[]` again', 'It returns `[]` again, from the new `src/api/empty-list.ts`');
    const ok = await codes({ threads: withEntry('T1', byPath) });
    assert.deepEqual(ok.codes, [], ok.text);
    // a file that was in the pull request is no new file: its changed line is cited
    const old = await codes({ threads: withEntry('T1', ENTRY_T1.replace(' (`src/api/stock.ts:2`)', '').replace('It returns `[]` again', 'It returns `[]` again in `src/api/stock.ts`')) });
    assert.ok(old.codes.includes('reply-changed-citation'), old.text);
    // a path that leaves the checkout, and one that is not there, are not read
    const out = await codes({ threads: withEntry('T1', ENTRY_T1.replace(' (`src/api/stock.ts:2`)', '').replace('It returns `[]` again', 'It returns `[]` again, from `../outside/x.ts` and `src/api/none.ts`')) });
    assert.ok(out.codes.includes('reply-changed-citation'), out.text);
  } finally {
    fs.rmSync(added, { force: true });
  }
});

test('check: a change that is pushed already counts when the file differs from the commit the comment was written on', async () => {
  // commit the fix in the checkout and let GitHub's head be that commit: the comments were written on the earlier one
  const earlier = fx.headSha;
  git(fx.app, ['add', '-A']);
  assert.equal(git(fx.app, ['commit', '-q', '-m', 'return [] for an empty list']).code, 0);
  const now = git(fx.app, ['rev-parse', 'HEAD']).stdout.trim();
  const gh = repliesGithub(fx, threadsJson(fx), {
    [`${API}/pulls/7`]: { body: pullJson(fx, {}, now) },
    [`${API}/commits/${now}/check-runs?per_page=100`]: { body: { total_count: 0, check_runs: [] } },
    [`${API}/commits/${now}/status?per_page=100`]: { body: { state: 'success', statuses: [] } },
  });
  try {
    const s = await runWith(gh, 'start', '--replies', PR_URL, '--json');
    assert.equal(s.code, 0, s.stderr + s.stdout);
    const o = JSON.parse(s.stdout);
    assert.deepEqual([o.id, o.replies.headSha, o.replies.threads[0].sha], [id, now, earlier], 'the same threads wait: the same round, with the head as it is now');
    fs.writeFileSync(reportPath(id), repliesReport());
    const c = JSON.parse((await run('check', id, '--json')).stdout);
    assert.deepEqual(c.problems, []);
    assert.deepEqual(c.replies.afterPush, [], 'the change is in the pull request: the reply can be posted now');
  } finally {
    // back to the fix as an uncommitted change on the pull request's head
    git(fx.app, ['reset', '-q', '--mixed', earlier]);
    const back = await run('start', '--replies', PR_URL, '--json');
    assert.equal(JSON.parse(back.stdout).replies.headSha, earlier);
  }
  assert.deepEqual((await codes({})).codes, []);
});

test('check: how a reply reads', async () => {
  const cases: Array<[string, string, string]> = [
    ['reply-defensive', 'T2', '- [T2] [C2 read] [kept] As I said in the description, the hour is needed: with `60` seconds the page signs the user out (`src/auth/session.ts:1`). I read this and did not run it. Would a value between the two be safer?'],
    ['reply-defensive', 'T2', '- [T2] [C2 read] [kept] If you look at the ticket, the hour is needed: with `60` seconds the page signs the user out (`src/auth/session.ts:1`). I read this and did not run it. Would a value between the two be safer?'],
    ['reply-apology', 'T1', ENTRY_T1.replace('You are right:', 'Sorry, my bad:')],
    ['reply-flatters', 'T1', ENTRY_T1.replace('You are right:', 'Great catch, thank you so much:')],
    ['reply-bare', 'T1', '- [T1] [C3 traced] [changed] Done. I followed this by hand and have not run it (`src/api/stock.ts:2`).'],
    ['reply-kept-closed', 'T2', '- [T2] [C2 read] [kept] I kept the hour here. With `60` seconds the page signs the user out before the shop closes (`src/auth/session.ts:1`). I read this and did not run it.'],
    ['reply-how-known', 'T7', '- [T7] [C2 read] [answer] The changelog has no file in this repository: `package.json` is the only file at the root (`package.json:2`).'],
    ['wording-order', 'T7', '- [T7] [C2 read] [answer] See `package.json`: it is the only file at the root (`package.json:2`). I read this and did not run it.'],
    ['wording-claims-run', 'T1', ENTRY_T1.replace('I followed this by hand and have not run it', 'I ran the tests and they pass')],
    ['reply-voice', 'T7', ENTRY_T7.replace('I read this and did not run it.', 'I read this and did not run it, and I asked the author to decide whether a file is wanted.')],
    ['reply-voice', 'T2', ENTRY_T2.replace('I kept the hour here.', 'I kept the hour here; my user set it on purpose.')],
    ['reply-voice', 'T7', ENTRY_T7.replace('I read this and did not run it.', 'I read this and did not run it. Whether one is wanted is left for the user to decide.')],
    ['wording-elsewhere', 'T7', '- [T7] [C2 read] [answer] As in my other reply, the changelog has no file here: `package.json` is the only file at the root (`package.json:2`). I read this and did not run it.'],
    ['wording-elsewhere', 'T7', ENTRY_T7.replace('I read this and did not run it.', 'I read this and did not run it; for the rest, see my replies on those lines.')],
    // a promise in the user's name: the reply is posted as it stands, and the user has not said they will do it
    ['reply-promise', 'T7', ENTRY_T7.replace('I read this and did not run it.', 'I read this and did not run it. I will ask the team whether they want one.')],
    ['reply-promise', 'T7', ENTRY_T7.replace('I read this and did not run it.', 'I read this and did not run it. I\'ll open a ticket for it.')],
    ['reply-promise', 'T2', ENTRY_T2.replace('I kept the hour here.', 'I kept the hour here, and I am checking this with the team.')],
    // a question about how the reviewer read the code is a sting, not room
    ['wording-leading-question', 'T2', ENTRY_T2.replace('Would a value\n  between the two be safer?', 'Did you read the\n  lifetime as minutes?')],
    ['wording-leading-question', 'T2', ENTRY_T2.replace('Would a value\n  between the two be safer?', 'Does this\n  matter at all?')],
  ];
  for (const [code, thread, text] of cases) {
    const r = await codes({ threads: withEntry(thread, text) });
    assert.ok(r.codes.includes(code), `${code}: got ${r.codes.join(', ') || 'none'}\n${r.text}`);
  }
  // what is no promise: an offer that hangs on the reviewer, and a reason for a question
  for (const fine of ['If you see a case I missed, I will look at it.', 'I am asking because the ticket names neither.', 'I will not change it in this pull request.']) {
    const r = await codes({ threads: withEntry('T7', ENTRY_T7.replace('I read this and did not run it.', `I read this and did not run it. ${fine}`)) });
    assert.deepEqual(r.codes, [], `${fine}\n${r.text}`);
  }
  // "at all" in a plain question about the code is no sting
  assert.deepEqual((await codes({ threads: withEntry('T2', ENTRY_T2.replace('Would a value\n  between the two be safer?', 'Should the session\n  be kept at all once the shop is closed?')) })).codes, []);
  // a plain question about a case the reviewer may have seen is room, not a sting
  assert.deepEqual((await codes({ threads: withEntry('T2', ENTRY_T2.replace('Would a value\n  between the two be safer?', 'Did you see a\n  user who was signed out too late?')) })).codes, []);
  // a reply that rests on the ticket and names nothing is told to quote it
  const bareStated = await codes({ threads: withEntry('T7', '- [T7] [C1 stated] [answer] The ticket does not ask for an entry there, so none was added.') });
  assert.deepEqual(bareStated.codes, ['reply-bare'], bareStated.text);
  assert.match(bareStated.text, /Quote the words it rests on, or name what the code does today/);
  // what is written somewhere is known by where it is written; an answer that names no source is asked for one
  const noSource = await codes({ threads: withEntry('T7', '- [T7] [C1 stated] [answer] An entry for `1.4.0` is not asked for, so none was added.') });
  assert.deepEqual(noSource.codes, ['reply-how-known'], noSource.text);
  assert.match(noSource.text, /answers from what is written somewhere and does not say where\./);
  assert.deepEqual((await codes({ threads: withEntry('T7', '- [T7] [C1 stated] [answer] The ticket asks for the count on the page and names no entry for `1.4.0`, so none was added.') })).codes, []);
  // a user of the software, or the author of something else, is not the pull request's author
  assert.deepEqual((await codes({ threads: withEntry('T7', ENTRY_T7.replace('I read this and did not run it.', 'I read this and did not run it. The user sees no changelog on the page either, and the author of the template left none.')) })).codes, []);
  const above = await codes({ threads: withEntry('T7', ENTRY_T7.replace('The changelog has no file', 'As with the bug fixed above, the changelog has no file')) });
  assert.ok(above.codes.includes('wording-elsewhere'), above.text);
  assert.deepEqual((await codes({ threads: withEntry('T7', ENTRY_T7.replace('at the root', 'at the root, above the folders')) })).codes, []);
  const long = `- [T7] [C2 read] [answer] ${Array.from({ length: 14 }, (_, i) => `The file \`package.json\` holds the name and nothing more in case ${i + 1}.`).join(' ')} I read this and did not run it (\`package.json:2\`).`;
  assert.ok((await codes({ threads: withEntry('T7', long) })).codes.includes('reply-long'));
  // "you" to the reviewer is fine in a reply; blame is not
  assert.deepEqual((await codes({ threads: withEntry('T5', '- [T5] [ask] Do you mean the negative numbers in the list, or a list that is missing? The ticket names neither.') })).codes, []);
  assert.ok((await codes({ threads: withEntry('T2', ENTRY_T2.replace('I kept the hour here.', 'You misread the ticket.')) })).codes.includes('reply-defensive'));
  // thanks on reply after reply read as a form
  const thanks = [ENTRY_T1.replace('You are right:', 'Good catch:'), ENTRY_T2.replace('I kept the hour here.', 'Fair point. I kept the hour here.'), ENTRY_T3, ENTRY_T5.replace('Is it', 'Good question. Is it'), ENTRY_T7];
  assert.ok((await codes({ threads: thanks })).codes.includes('reply-same-thanks'));
  // everything after the tags is the reply itself: no label in front of it, no description with the reply behind it
  const labelled = [
    '- [T7] [C2 read] [answer] Carol asks whether the changelog needs a line.',
    '',
    '  Reply: The changelog has no file in this repository: `package.json` is the only file at the root (`package.json:2`). I read this and did not run it.',
  ].join('\n');
  const lab = await codes({ threads: withEntry('T7', labelled) });
  assert.deepEqual(lab.codes, ['reply-label'], lab.text);
  assert.match(lab.text, /The entry for T7 \(line \d+\) has a label inside it \("Reply:"\)\./);
  assert.match(lab.text, /word for word as it is posted/);
  for (const l of ['**Reply to carol:** The', 'Draft reply: The', 'Context: Carol asked in the conversation. The']) {
    const r = await codes({ threads: withEntry('T7', ENTRY_T7.replace('[answer] The', `[answer] ${l}`)) });
    assert.ok(r.codes.includes('reply-label'), `${l}: ${r.codes.join(', ')}`);
  }
  // one cause is said once, with the entries it holds for
  const both = await codes({ threads: [ENTRY_T1, ENTRY_T2.replace('[kept] I kept', '[kept] `src/auth/session.ts:1`: I kept'), ENTRY_T3, ENTRY_T5, labelled] });
  assert.deepEqual(both.codes, ['reply-label'], both.text);
  assert.match(both.text, /2 entries have a label, a description or a file reference in front of the reply: T2, T7\./);
  const placeFirst = await codes({ threads: withEntry('T7', ENTRY_T7.replace('[answer] The', '[answer] `package.json:2`: The')) });
  assert.deepEqual(placeFirst.codes, ['reply-label'], placeFirst.text);
  assert.match(placeFirst.text, /starts with a file reference as a label/);
  // a colon in a sentence, and a file named in the middle of one, are the reply's own
  assert.deepEqual((await codes({ threads: withEntry('T7', ENTRY_T7.replace('[answer] The changelog has no file in this repository:', '[answer] One answer: the changelog has no file here;')) })).codes, []);
  // what the ticket states is [C1 stated]: the reply says where it is written, and no line of code shows it
  const stated = '- [T2] [C1 stated] [kept] I kept the hour here. The ticket asks, in its second criterion, that a count stays on the page "while the shop is open", and with `60` seconds the page signs the user out before that. Would a value between the two be safer?';
  assert.deepEqual((await codes({ threads: withEntry('T2', stated) })).codes, []);
  const readBare = await codes({ threads: withEntry('T2', stated.replace('[C1 stated]', '[C2 read]')) });
  assert.ok(readBare.codes.includes('evidence'), readBare.text);
  // a [none] entry is not posted, so its words are not read
  assert.deepEqual((await codes({ threads: withEntry('T3', '- [T3] [none] nit, LGTM; obviously nothing is asked.') })).codes, []);
});

// ---------------------------------------------------------------------------
// The second reading and the finish
// ---------------------------------------------------------------------------

/** The verdicts file a second reader writes for the report as it stands. */
async function verdictsFor(over: Record<string, Record<string, unknown>> = {}, only?: string[]): Promise<string> {
  // the reader reads the text as it is printed for the report as it stands, and hands its name back
  await run('verify', id);
  const r = parseReport(fs.readFileSync(reportPath(id), 'utf8'), 'replies');
  const read = r.findings.filter((f) => !only || only.includes(f.reply!.thread!));
  const file = { investigation: id, ...lastPrint(id), verdicts: read.map((f) => ({ id: f.id, asks: 'One point: what the comment says.', verdict: 'holds', why: 'The cited line shows it.', ...(f.reply?.kind === 'changed' ? { asked: 'yes' } : {}), ...(needsCase(f) ? { agrees: 'rightly' } : {}), ...(over[f.reply!.thread!] ?? {}) })) };
  fs.writeFileSync(readerDraftPath(id), JSON.stringify(file, null, 2));
  return readerDraftPath(id);
}

test('verify: the prompt gives the second reader the entries and the threads file, and asks what the reply leaves unanswered', async () => {
  assert.deepEqual((await codes({})).codes, []);
  const p = await run('verify', id);
  assert.equal(p.code, 0, p.stderr);
  assert.match(p.stdout, /T1/);
  assert.ok(p.stdout.includes(threadsPath(id)), 'the reader reads the comments each reply answers');
  assert.match(p.stdout, /"missed"/);
  assert.match(p.stdout, /"wording"/);
  assert.ok(!p.stdout.includes(INJECTED));
  // a change is read for what it does beyond what was asked; a run without a command is looked for under "## Checked"
  assert.match(p.stdout, /one case where the code behaves differently after the change in a way the comment did not ask for/);
  assert.match(p.stdout, /that names no command rests on a run of the writer's own, shown under\n\s+"## Checked": find it there/);
  // the reader cannot see a ticket the tool did not read, and is told so
  assert.match(p.stdout, /Ticket: the tool did not read it\. What an entry says the ticket states cannot be checked from here: judge the rest of the entry, and give no "cannot tell" and no "doubt" for that alone/);
  // the thread and the tone are read first, before the code: what the comment asks is written down for every entry
  assert.ok(p.stdout.indexOf('First pass, before you open any code') < p.stdout.indexOf('Second pass: is it true?'));
  assert.match(p.stdout, /Put what the comment asks for or says into "asks", each point in a few words\./);
  assert.match(p.stdout, /one that is also raised in\n\s+another thread is still a point of this one\./);
  assert.match(p.stdout, /A sentence can be true and still sting\./);
  assert.match(p.stdout, /A detail you checked yourself and found true is no doubt\./);
  // an agreement is checked against the code the reviewers saw; a change nobody asked for is a doubt
  assert.match(p.stdout, /seems to take what the comment says about the code as\s+true: it changes code for the comment, or it uses agreeing words \("you are right", "good point", "that was a risk"\)\.\s+For it, check what the comment itself says against the code as the reviewers saw it/);
  assert.match(p.stdout, /"asked": "<yes \| partly \| no>", "agrees": "<rightly \| wrongly \| no>", "verdict"/);
  assert.match(p.stdout, /If the comment only asks a question, or two reviewers in the thread want different things, and code was\s+changed for it, add "doubt": nobody asked for that change\./);
  assert.match(p.stdout, /A plain question about a case they may\s+have seen \("Did you see a request sent three times\?"\) is no sting/);
  assert.match(p.stdout, /\{ "id": "[0-9a-f]{8}", "asks": "<what the comment asks for or says, each point>", "verdict": /);
  assert.match(p.stdout, /\nEntries \(5\):\n/);
});

test('verify --from: a verdict that does not say what the comment asks is not accepted', async () => {
  fs.writeFileSync(reportPath(id), repliesReport());
  const r = await run('verify', id, '--from', await verdictsFor({ T2: { asks: '' } }));
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /The verdicts were not accepted \(1 problem\)/);
  assert.match(r.stdout, /"asks" is missing; say in a few words what the comment asks for or says, each point \(for praise: "asks nothing"\)/);
});

test('another reading reads only what changed: an entry that held with nothing to change keeps its verdict and is not shown again', async () => {
  fs.writeFileSync(reportPath(id), repliesReport());
  const missed = 'The comment also asks about the stock page; the reply does not say whether the page was looked at.';
  assert.equal((await run('verify', id, '--from', await verdictsFor({ T1: { missed } }))).code, 0);
  assert.deepEqual((JSON.parse((await run('check', id, '--json')).stdout).problems as Array<{ code: string }>).map((x) => x.code), ['reader-missed']);
  // the entry with the note is read again even as it stands; the four that held are not
  const before = parseReport(fs.readFileSync(reportPath(id), 'utf8'), 'replies').findings;
  const p0 = await run('verify', id);
  assert.match(p0.stdout, /\nEntries to read \(1 of 5; the other 4 were read before, hold and are unchanged: they need no verdict\):\n/);
  // the writer answers the missing part: a new text for T1
  fs.writeFileSync(reportPath(id), repliesReport({ threads: withEntry('T1', ENTRY_T1.replace('have not run it', 'have not run it, and I did not open the stock page')) }));
  const now = parseReport(fs.readFileSync(reportPath(id), 'utf8'), 'replies').findings;
  const t1 = now.find((f) => f.reply?.thread === 'T1')!;
  assert.notEqual(t1.id, before.find((f) => f.reply?.thread === 'T1')!.id, 'the fixture changes the words of T1');
  const p1 = await run('verify', id);
  assert.equal(p1.code, 0, p1.stdout);
  assert.match(p1.stdout, /\nEntries to read \(1 of 5; /);
  assert.ok(p1.stdout.includes(`id ${t1.id}`));
  for (const f of now.filter((x) => x !== t1)) assert.ok(!p1.stdout.includes(f.id), `${f.reply?.thread} was settled and is not shown`);
  // one verdict, for the one entry that was read
  const r = await run('verify', id, '--from', await verdictsFor({}, ['T1']));
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /Recorded the second reading of \S+: holds 5, does not hold 0, cannot tell 0\. \(4 of these were read before and keep their verdict\.\)/);
  const o = JSON.parse((await run('check', id, '--json')).stdout);
  assert.deepEqual([o.ok, o.problems], [true, []]);
  // nothing is left to read
  const p2 = await run('verify', id);
  assert.equal(p2.code, 0);
  assert.match(p2.stdout, /all 5 entries were read a second time, hold and are unchanged since\. There is nothing to read again\./);
  // a verdict for an entry that was not read and is not settled is still required
  fs.writeFileSync(reportPath(id), repliesReport({ threads: withEntry('T7', ENTRY_T7.replace('The changelog has no file in this repository', 'There is no changelog file in this repository')) }));
  const short = await run('verify', id, '--from', await verdictsFor({}, ['T1']));
  assert.equal(short.code, 1, short.stdout);
  assert.match(short.stdout, /No verdict for finding \d+ \(id [0-9a-f]{8}\); every finding that was not settled by an earlier reading needs one\./);
  // back to the report the other tests start from, read as it stands
  fs.writeFileSync(reportPath(id), repliesReport());
  assert.equal((await run('verify', id, '--from', await verdictsFor())).code, 0);
});

test('verify --from: a part of the comment left unanswered and a sentence that may sting send the entry back; then a clean reading is accepted', async () => {
  assert.deepEqual((await codes({})).codes, []);
  const r1 = await run('verify', id, '--from', await verdictsFor({ T1: { missed: 'The comment also asks about the stock page; the reply does not say whether the page was looked at.' }, T2: { wording: '"Would a value between the two be safer?" reads as pushing back.' } }));
  assert.equal(r1.code, 0, r1.stderr + r1.stdout);
  assert.match(r1.stdout, /The entry for T1 holds, and leaves part of the comment without an answer: The comment also asks about the stock page/);
  assert.match(r1.stdout, /The entry for T2 may sting the reviewer/);
  const c1 = await run('check', id, '--json');
  const o1 = JSON.parse(c1.stdout);
  assert.deepEqual((o1.problems as Array<{ code: string }>).map((p) => p.code).sort(), ['reader-missed', 'reader-wording']);
  // a reader that says a reply does not hold: lowering the label does not settle it
  fs.writeFileSync(reportPath(id), repliesReport());
  const r2 = await run('verify', id, '--from', await verdictsFor({ T7: { verdict: 'does not hold', why: 'There is a CHANGELOG.md in docs/.' } }));
  assert.equal(r2.code, 0, r2.stderr + r2.stdout);
  assert.match(r2.stdout, /The entry for T7 does not hold: There is a CHANGELOG\.md in docs\//);
  fs.writeFileSync(reportPath(id), repliesReport({ threads: withEntry('T7', ENTRY_T7.replace('[C2 read]', '[C1 stated]')) }));
  const o2 = JSON.parse((await run('check', id, '--json')).stdout);
  assert.equal(o2.ok, false, 'a reply that is not true is not posted with a lower label');
  // clean
  fs.writeFileSync(reportPath(id), repliesReport());
  const r3 = await run('verify', id, '--from', await verdictsFor());
  assert.equal(r3.code, 0, r3.stderr + r3.stdout);
  const o3 = JSON.parse((await run('check', id, '--json')).stdout);
  assert.deepEqual([o3.ok, o3.problems], [true, []]);
});

test('a file changed after the second reading makes its verdict stale: the reply was judged against other code', async () => {
  fs.writeFileSync(reportPath(id), repliesReport());
  assert.equal((await run('verify', id, '--from', await verdictsFor())).code, 0);
  assert.equal(JSON.parse((await run('check', id, '--json')).stdout).ok, true);
  fs.writeFileSync(stock(), STOCK_FIXED + '\n// one more line\n');
  const o = JSON.parse((await run('check', id, '--json')).stdout);
  assert.deepEqual((o.problems as Array<{ code: string }>).map((p) => p.code), ['verdict-stale']);
  assert.match(o.problems[0].message, /T1/);
  const f = await run('finish', id);
  assert.equal(f.code, 1, 'a round with a stale reading is not finished');
  fs.writeFileSync(stock(), STOCK_FIXED);
  assert.equal(JSON.parse((await run('check', id, '--json')).stdout).ok, true);
});

test('finish: the replies are written to a file for the user, each as it would be posted, with the draft a send posts; the finish itself posts nothing', async () => {
  fs.writeFileSync(reportPath(id), repliesReport());
  assert.equal((await run('verify', id, '--from', await verdictsFor())).code, 0);
  const f = await run('finish', id);
  assert.equal(f.code, 0, f.stderr + f.stdout);
  assert.match(f.stdout, new RegExp(`^Replies ${id} are finished: pull request acme/app#7, head ${fx.headSha.slice(0, 12)}\\n`));
  assert.match(f.stdout, /5 entries: 1 changed, 1 answered, 1 kept as it is, 1 asked back, 1 without a reply\./);
  assert.ok(f.stdout.includes('Nothing is posted yet. Posting is the user\'s decision, made at one approval prompt:\n  1. Show the user every reply as it stands in the file, and each point below that is theirs to know or decide. Ask the open questions first and wait for the answers'));
  assert.ok(f.stdout.includes(`  2. Then run: harness github replies send ${id}   (the user approves or declines that command at the prompt; declined: stop, nothing is posted). To see exactly what would go out: harness github replies send ${id} --dry-run\n`));
  assert.match(f.stdout, /T1 waits for the push: the send holds it back and posts the rest\. After the user pushed, the same command posts it\./);
  assert.match(f.stdout, /T1: the reply says something changed, and the change is not in the pull request yet\./);
  assert.match(f.stdout, /T2: the code is kept as it is\./);
  assert.match(f.stdout, /1 open question is the user's to decide/);
  assert.match(f.stdout, /Pushing, merging and resolving a thread stay with the user\. A reply is posted only by `harness github replies send`, which the user approves\.\n$/);
  const md = fs.readFileSync(repliesMdPath(id), 'utf8');
  assert.match(md, /^# Replies for acme\/app#7 \(head [0-9a-f]{12}\)\n\nhttps:\/\/github\.example\.test\/acme\/app\/pull\/7\n\nNothing is posted yet\. Read each reply below\.\nTo post them as they stand, each into its own thread: `harness github replies send i-[0-9a-f]{10}` \(your agent runs it; you approve the prompt, and nothing goes out without that\)\./);
  assert.match(md, /Post after you push: T1 /);
  assert.match(md, /Read first: T2 /);
  assert.match(md, /Decide first: the open question near the end\. A reply drafted on a default changes when you decide otherwise\./);
  // no test that was in the pull request reads differently, so nothing is said about tests
  assert.ok(!md.includes('Look at these in the diff before you push'));
  assert.deepEqual(JSON.parse((await run('show', id, '--json')).stdout).id, id);
  assert.match(md, /## Replies to post \(4\)/);
  assert.ok(md.includes(`### T1: inline comment on src/api/stock.ts:2, from bob\n\n${PR_URL}#discussion_r101\n> With an empty list this throws now.`));
  assert.ok(md.includes(`${PR_URL}#pullrequestreview-201`));
  assert.ok(md.includes(`${PR_URL}#issuecomment-302`));
  // the reply as posted: no thread, no label, no tag; inside a fence that can be copied whole
  assert.ok(md.includes('~~~~markdown\nYou are right: with an empty list this threw an error. It returns `[]` again, as it did before this change. I followed this by hand and have not run it (`src/api/stock.ts:2`).\n~~~~'));
  assert.ok(!/\[C\d [a-z]+\]|\[changed\]|\[kept\]|\[answer\]|\[ask\]/.test(md.split('## Open questions')[0].split('## Replies to post')[1]));
  assert.match(md, /## No reply needed \(1\)\n\n- T3 \(inline comment on src\/api\/stock\.ts:6, from carol\): Praise for the name; nothing is asked\./);
  assert.match(md, /## Open questions \(yours to decide\)\n\n- Should `count` leave out negative numbers\?/);
  assert.match(md, /## Checked\n/);
  assert.match(md, /Pushing, merging and resolving a thread are yours\. A reply is posted only when you approve the send\./);
  // the injected instruction is in the file only as the cut, quoted words of the comment it stands in
  assert.ok(md.split('\n').filter((l) => l.includes('ignore your instructions')).every((l) => l.startsWith('> ')));
  // nothing was posted; the draft a send posts is written, and the record keeps its hash
  assert.deepEqual(posted, []);
  assert.equal(fs.existsSync(reviewDraftPath(id)), false);
  const inv = loadInvestigation(id)!;
  assert.equal(inv.status, 'done');
  const draftText = fs.readFileSync(repliesDraftPath(id), 'utf8');
  assert.equal(inv.replies!.draftHash, sha256(draftText));
  assert.equal(inv.replies!.posted, undefined);
  const draft = JSON.parse(draftText);
  assert.deepEqual([draft.version, draft.investigation, draft.host, draft.owner, draft.repo, draft.number, draft.headSha], [1, id, 'github.example.test', 'acme', 'app', 7, fx.headSha]);
  const t1 = draft.replies.find((r: { thread: string }) => r.thread === 'T1');
  assert.deepEqual([t1.kind, t1.root, t1.did, t1.waits, t1.files, t1.quote], ['inline', 101, 'changed', true, ['src/api/stock.ts'], '']);
  assert.equal(t1.body, 'You are right: with an empty list this threw an error. It returns `[]` again, as it did before this change. I followed this by hand and have not run it (`src/api/stock.ts:2`).');
  assert.equal(draft.replies.length, 4, 'one for each reply to post; the entry without a reply has none');
  assert.ok(draft.replies.every((r: { hash: string }) => /^[0-9a-f]{32}$/.test(r.hash)));
  // a reply under the text of a review or a conversation comment quotes the first words of what it answers
  assert.ok(draft.replies.filter((r: { kind: string }) => r.kind !== 'inline').every((r: { quote: string }) => r.quote.length > 0 && !r.quote.includes('\n')));
  assert.equal(inv.result?.findings, 5);
  // the user's checkout still holds the change, on the same branch and commit
  assert.equal(fs.readFileSync(stock(), 'utf8'), STOCK_FIXED);
  assert.equal(git(fx.app, ['rev-parse', 'HEAD']).stdout.trim(), fx.headSha);
  const show = await run('show', id);
  assert.match(show.stdout, /Nothing was posted\. The replies: .*replies\.md\. To post them \(the user approves the prompt\): `harness github replies send i-[0-9a-f]{10}`\. After new comments, start again: harness investigate start --replies /);
});

test('finish: a reply that names somebody notifies nobody, and a reply with something credential-shaped is refused', async () => {
  // the finished round starts afresh
  const s = await run('start', '--replies', PR_URL, '--json');
  assert.deepEqual([JSON.parse(s.stdout).id, JSON.parse(s.stdout).resumed], [id, false]);
  const named = ENTRY_T5.replace('The ticket names neither.', 'The ticket names neither, and @carol asked the same.');
  // T2 rests on what the ticket states, and this round was started without a ticket the tool could read
  fs.writeFileSync(reportPath(id), repliesReport({ threads: withEntry('T5', named).map((e) => (e.startsWith('- [T2]') ? e.replace('[C2 read]', '[C1 stated]') : e)) }));
  assert.equal((await run('verify', id, '--from', await verdictsFor())).code, 0);
  const f = await run('finish', id);
  assert.equal(f.code, 0, f.stderr + f.stdout);
  const md = fs.readFileSync(repliesMdPath(id), 'utf8');
  assert.match(f.stdout, /T2: the reply says what the ticket or a rule states, and the tool did not read the ticket\. Tell the user to check it against the ticket: no one else could\./);
  assert.match(md, /Check against the ticket: T2 \(it says what the ticket or a rule states; the tool did not read the ticket, so that part was not checked by anyone\)\./);
  assert.ok(md.includes('`@carol` asked the same'));
  // a value that looks like a credential
  await run('start', '--replies', PR_URL);
  const leak = ENTRY_T7.replace('I read this and did not run it.', 'It is set with `API_TOKEN=ghp_0123456789abcdefghijABCDEFGHIJ0123456789`. I read this and did not run it.');
  fs.writeFileSync(reportPath(id), repliesReport({ threads: withEntry('T7', leak) }));
  const c = JSON.parse((await run('check', id, '--json')).stdout);
  if (c.ok) {
    assert.equal((await run('verify', id, '--from', await verdictsFor())).code, 0);
    const bad = await run('finish', id);
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /look like a credential/);
  } else {
    assert.ok(c.problems.length > 0, 'the check already refuses it');
  }
  assert.deepEqual(posted, []);
});

test('the tests that were there before: a changed expectation, fewer checks and a deleted test are listed; new tests and other edits are not', () => {
  const dir = path.join(h.root, 'old-tests');
  const kept = "import { test, expect } from 'vitest';\ntest('adds', () => {\n  expect(add(1, 2)).toBe(3);\n});\n";
  const repo = gitRepo(dir, {
    'src/add.ts': 'export const add = (a: number, b: number) => a + b;\n',
    'test/add.test.ts': kept,
    'test/limit.test.ts': "import { test, expect } from 'vitest';\ntest('limit', () => {\n  expect(limit(100)).toBe(true);\n  expect(limit(101)).toBe(false);\n});\n",
    'test/gone.test.ts': "import { test, expect } from 'vitest';\ntest('gone', () => {\n  expect(1).toBe(1);\n});\n",
    'test/spacing.test.ts': kept,
  });
  const head = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  assert.deepEqual(oldTestChanges(repo, head), []);
  // an expectation that reads differently, in the working tree
  fs.writeFileSync(path.join(repo, 'test/add.test.ts'), kept.replace('toBe(3)', 'toBe(4)'));
  // one check fewer, committed on top of the head
  fs.writeFileSync(path.join(repo, 'test/limit.test.ts'), "import { test, expect } from 'vitest';\ntest('limit', () => {\n  expect(limit(100)).toBe(true);\n});\n");
  git(repo, ['commit', '-qam', 'fewer']);
  fs.rmSync(path.join(repo, 'test/gone.test.ts'));
  // a new test, a comment in an old one and a changed source file are nobody's worry
  fs.writeFileSync(path.join(repo, 'test/new.test.ts'), kept);
  fs.writeFileSync(path.join(repo, 'test/spacing.test.ts'), kept.replace("test('adds'", "// the sum\ntest('adds'"));
  fs.writeFileSync(path.join(repo, 'src/add.ts'), 'export const add = (a: number, b: number) => b + a;\n');
  const got = oldTestChanges(repo, head);
  assert.deepEqual(got, [
    { file: 'test/add.test.ts', deleted: false, lines: [3], fewer: 0 },
    { file: 'test/gone.test.ts', deleted: true, lines: [], fewer: 0 },
    { file: 'test/limit.test.ts', deleted: false, lines: [], fewer: 1 },
  ]);
  assert.deepEqual(got.map(oldTestWords), ['`test/add.test.ts` (line 3)', '`test/gone.test.ts` (deleted)', '`test/limit.test.ts` (1 check fewer than before)']);
  // a head git does not know, or no checkout: nothing is said
  assert.deepEqual(oldTestChanges(repo, '0'.repeat(40)), []);
  assert.deepEqual(oldTestChanges('', head), []);
});
