/**
 * Reply mode, the limits that were closed: a thread resolved on GitHub needs no entry; the round is refused on
 * somebody else's pull request; a writer cannot hand over its own second reading unseen; a reading is bound to
 * the print it read and to the code as it was; agreeing with an example nobody ran, a "change" that is only a new
 * file, and an old test that was only reformatted are each told apart. All names and comments are invented.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../../../src/commands/investigate';
import { setHttpGet, setHttpPost, setHttpQuery, type HttpGet, type HttpPost } from '../../../src/lib/http';
import { GITHUB_COM, githubGraphqlRead, githubHostOf, graphqlUrl, readOnlyQuery } from '../../../src/github/api';
import { saveGithubCredentials } from '../../../src/github/token';
import { RESOLVED_QUERY } from '../../../src/github/threads';
import { parseReport } from '../../../src/investigate/report';
import { oldTestChanges, withoutLayout } from '../../../src/investigate/replycheck';
import { replyAgrees } from '../../../src/investigate/wording';
import { expectationChanges } from '../../../src/gate/tamper';
import { MAX_PRINTS, judgeFindings, loadVerdicts, needsCase } from '../../../src/investigate/verify';
import { treeChanges, treeState } from '../../../src/investigate/treestate';
import { isWriter, noteInvestigateCall, takeCall } from '../../../src/investigate/who';
import { submitsDir } from '../../../src/judgment/submits';

import { loadInvestigation, promptSnapPath, readerDraftPath, recordPath, repliesMdPath, reportPath, threadsPath, verdictsPath } from '../../../src/investigate/store';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { capture } from '../commands/capture';
import { git, gitRepo, tempHome, type TempHome } from '../lifecycle/helpers';
import { GH_TOKEN, HOST, PR_URL, type Answer, type PrFixture } from './review-helpers';
import { DEFAULT_ENTRIES, ENTRY_T1, STOCK_FIXED, inline, lastPrint, repliesFixture, repliesGithub, repliesQuery, repliesReport, threadsJson, type RepliesParts } from './replies-helpers';

let h: TempHome;
let fx: PrFixture;
let id = '';
const ENV_NAMES = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'HARNESS_JIRA_TOKEN'];
const savedEnv: Record<string, string | undefined> = {};
const cwd0 = process.cwd();
const posted: string[] = [];
const USER_URL = `https://${HOST}/api/v3/user`;

setHttpGet(async () => {
  throw new Error('network disabled in tests');
});
setHttpPost(async (url) => {
  posted.push(url);
  throw new Error('nothing may be posted');
});
setHttpQuery(repliesQuery());

interface World {
  /** What the reviewers wrote (default: the fixture's threads). */
  threads?: ReturnType<typeof threadsJson>;
  /** Other answers of the fake GitHub, by address. */
  over?: Record<string, Answer>;
  /** How GraphQL answers (default: no thread is resolved). */
  query?: HttpPost;
}

async function runIn(w: World, ...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const get: HttpGet = repliesGithub(fx, w.threads ?? threadsJson(fx), w.over ?? {});
  const restoreGet = setHttpGet(get);
  const restoreQuery = setHttpQuery(w.query ?? repliesQuery());
  try {
    return await capture(() => main(argv));
  } finally {
    setHttpGet(restoreGet);
    setHttpQuery(restoreQuery);
  }
}
const run = (...argv: string[]) => runIn({}, ...argv);
const stock = () => path.join(fx.app, 'src/api/stock.ts');
const withEntry = (thread: string, text: string): string[] => DEFAULT_ENTRIES.map((e) => (e.startsWith(`- [${thread}]`) ? text : e));
const without = (thread: string): string[] => DEFAULT_ENTRIES.filter((e) => !e.startsWith(`- [${thread}]`));

/** Write the report, run the check, return the problem codes. */
async function codes(parts: RepliesParts, w: World = {}): Promise<{ codes: string[]; text: string; json: Record<string, any> }> {
  fs.writeFileSync(reportPath(id), repliesReport(parts));
  const j = await runIn(w, 'check', id, '--json');
  const t = await runIn(w, 'check', id);
  const o = JSON.parse(j.stdout);
  return { codes: (o.problems as Array<{ code: string }>).map((p) => p.code), text: t.stdout, json: o };
}

/**
 * The verdicts a second reader writes for the report as it stands (each entry holds), with any field replaced by
 * thread. The reader's text is printed first, as a reader has it, unless `top` says which print the file names.
 */
async function verdictsFor(over: Record<string, Record<string, unknown>> = {}, top: Record<string, unknown> = {}): Promise<string> {
  if (!('print' in top)) await run('verify', id);
  const r = parseReport(fs.readFileSync(reportPath(id), 'utf8'), 'replies');
  const file = { investigation: id, ...lastPrint(id), ...top, verdicts: r.findings.map((f) => ({ id: f.id, asks: 'One point: what the comment says.', verdict: 'holds', why: 'The cited line shows it.', ...(f.reply?.kind === 'changed' ? { asked: 'yes' } : {}), ...(needsCase(f) ? { agrees: 'rightly' } : {}), ...(over[f.reply!.thread!] ?? {}) })) };
  fs.writeFileSync(readerDraftPath(id), JSON.stringify(file, null, 2));
  return readerDraftPath(id);
}

/** A round started afresh, with the fix T1 asks for in the checkout and no second reading on record. */
async function fresh(w: World = {}, ...more: string[]): Promise<Record<string, any>> {
  fs.writeFileSync(stock(), STOCK_FIXED);
  if (id) for (const f of [verdictsPath(id), promptSnapPath(id), repliesMdPath(id)]) fs.rmSync(f, { force: true });
  const s = await runIn(w, 'start', '--replies', PR_URL, '--json', ...more);
  assert.equal(s.code, 0, s.stderr + s.stdout);
  const o = JSON.parse(s.stdout);
  id = o.id;
  return o;
}

before(async () => {
  h = tempHome('harness-replies-limits-');
  for (const n of ENV_NAMES) {
    savedEnv[n] = process.env[n];
    delete process.env[n];
  }
  fx = repliesFixture(h);
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, github: { baseUrl: `https://${HOST}` } }));
  saveGithubCredentials({ host: HOST, token: GH_TOKEN });
  process.chdir(h.workspace);
  await fresh();
});
after(() => {
  process.chdir(cwd0);
  for (const n of ENV_NAMES) {
    if (savedEnv[n] === undefined) delete process.env[n];
    else process.env[n] = savedEnv[n];
  }
  h.cleanup();
});

// ---------------------------------------------------------------------------
// Resolved threads
// ---------------------------------------------------------------------------

test('a thread that is resolved on GitHub needs no entry, though a reviewer had the last word; the round stays the same round', async () => {
  const plain = await fresh();
  const seen: Array<{ url: string; body: string; auth: string }> = [];
  // carol's praise (T3, first comment 104) was resolved
  const w: World = { query: repliesQuery([104], seen) };
  const o = await fresh(w);
  assert.equal(o.id, plain.id, 'resolving a thread does not start another round');
  const t3 = (o.replies.threads as Array<Record<string, unknown>>).find((t) => t.t === 'T3')!;
  assert.deepEqual([t3.open, t3.resolved], [false, true]);
  assert.equal(o.replies.resolvedKnown, true);
  const tf = fs.readFileSync(threadsPath(id), 'utf8');
  assert.match(tf, /\| T3 {2}inline comment on src\/api\/stock\.ts:6 {2}\(resolved on GitHub: no entry needed\)/);
  assert.match(tf, /GitHub was asked which threads are resolved: 1 with a reviewer's last word is resolved and needs no entry\./);
  assert.match((await runIn(w, 'show', id)).stdout, /T3 .*resolved on GitHub \(no entry needed\)/);

  // one read-only query, to the GraphQL address of the configured host, with the token in the header and nowhere else
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, `https://${HOST}/api/graphql`);
  assert.equal(seen[0].auth, `Bearer ${GH_TOKEN}`);
  const sent = JSON.parse(seen[0].body);
  assert.equal(sent.query, RESOLVED_QUERY);
  assert.deepEqual(sent.variables, { owner: 'acme', name: 'app', number: 7, after: null });
  assert.ok(!seen[0].body.includes(GH_TOKEN));
  assert.deepEqual(posted, [], 'the query does not travel through the layer the writes use');

  // the report needs no entry for T3, and the reply file says why there is none
  assert.deepEqual((await codes({ threads: without('T3') }, w)).codes, []);
  assert.equal((await runIn(w, 'verify', id, '--from', await verdictsFor())).code, 0);
  const fin = await runIn(w, 'finish', id, '--json');
  assert.equal(fin.code, 0, fin.stdout);
  assert.deepEqual(JSON.parse(fin.stdout).resolved, ['T3']);
  assert.match(fs.readFileSync(repliesMdPath(id), 'utf8'), /Resolved on GitHub, so no reply was drafted: T3 \(a reviewer had the last word in it; open the thread if you want to answer it after all\)\./);

  // an entry for it is still taken (the writer may answer a resolved thread), and then the file shows the reply, not the line
  await fresh(w);
  assert.deepEqual((await codes({}, w)).codes, []);
  assert.equal((await runIn(w, 'verify', id, '--from', await verdictsFor())).code, 0);
  assert.equal((await runIn(w, 'finish', id)).code, 0);
  assert.doesNotMatch(fs.readFileSync(repliesMdPath(id), 'utf8'), /Resolved on GitHub, so no reply was drafted/);
});

test('a thread that is opened again on GitHub needs its entry again, in the same round', async () => {
  const w: World = { query: repliesQuery([104]) };
  const first = await fresh(w);
  assert.deepEqual((await codes({ threads: without('T3') }, w)).codes, []);
  const again = await fresh();
  assert.deepEqual([again.id, again.resumed], [first.id, true]);
  const got = await codes({ threads: without('T3') });
  assert.deepEqual(got.codes, ['reply-missing']);
  assert.match(got.text, /No entry for this thread, which waits for an answer: T3\./);
});

test('when GitHub cannot say which threads are resolved, the threads are told by their last word, and the start and the file say so', async () => {
  for (const query of [repliesQuery([104], [], { status: 403 }), repliesQuery([104], [], { errors: true }), (async () => { throw new Error('socket hang up'); }) as HttpPost]) {
    const w: World = { query };
    const s = await runIn(w, 'start', '--replies', PR_URL);
    assert.equal(s.code, 0, s.stderr + s.stdout);
    assert.match(s.stdout, /GitHub could not be asked which threads are resolved \((?:GitHub answered 403|the answer could not be read|GitHub did not answer)\)\. A thread that is resolved there and has a reviewer's word last is listed as waiting: give it a \[none\] entry that says so\./);
    assert.match(s.stdout, /T3 .*needs an entry/);
    const o = await fresh(w);
    assert.equal(o.replies.resolvedKnown, false);
    assert.match(fs.readFileSync(threadsPath(id), 'utf8'), /GitHub could not be asked which threads are resolved \(/);
    assert.deepEqual((await codes({}, w)).codes, []);
    assert.equal((await runIn(w, 'verify', id, '--from', await verdictsFor())).code, 0);
    assert.equal((await runIn(w, 'finish', id)).code, 0);
    assert.match(fs.readFileSync(repliesMdPath(id), 'utf8'), /GitHub could not be asked which threads are resolved: a thread you resolved already may have a reply below\./);
  }
  // nothing of GraphQL's own error text is repeated
  const s = await runIn({ query: repliesQuery([], [], { errors: true }) }, 'start', '--replies', PR_URL);
  assert.doesNotMatch(s.stdout + s.stderr, /Resource not accessible/);
});

test('the resolved threads are read page by page, and only a query is ever sent', async () => {
  const seen: Array<{ url: string; body: string; auth: string }> = [];
  const o = await fresh({ query: repliesQuery([101, 104], seen, { pageSize: 1 }) });
  assert.equal(seen.length, 2);
  assert.equal(JSON.parse(seen[1].body).variables.after, 'cursor1');
  const open = (o.replies.threads as Array<{ t: string; open: boolean }>).filter((t) => t.open).map((t) => t.t);
  assert.deepEqual(open, ['T2', 'T5', 'T7']);

  assert.equal(readOnlyQuery(RESOLVED_QUERY), true);
  for (const bad of ['mutation{resolveReviewThread(input:{threadId:"x"}){clientMutationId}}', 'query{viewer{login}} mutation{x}', ' query{viewer{login}}', 'subscription{x}', '{viewer{login}}']) {
    assert.equal(readOnlyQuery(bad), false, bad);
    const host = githubHostOf(`https://${HOST}`);
    assert.ok(host.ok);
    const sentBefore: number = seen.length;
    const r = await githubGraphqlRead(host.host, GH_TOKEN, bad, {}, 'a test');
    assert.deepEqual([r.ok, r.ok ? '' : r.kind], [false, 'refused']);
    assert.equal(seen.length, sentBefore, 'nothing was sent');
  }
  assert.equal(graphqlUrl(GITHUB_COM), 'https://api.github.com/graphql');
  // the address is the configured host's, whatever the host object says its API is
  const host = githubHostOf(`https://${HOST}`);
  assert.ok(host.ok);
  const other = await githubGraphqlRead({ ...host.host, web: 'https://evil.example.test' }, GH_TOKEN, RESOLVED_QUERY, {}, 'a test');
  assert.deepEqual([other.ok, other.ok ? '' : other.kind], [false, 'refused']);
  const spaced = await githubGraphqlRead(host.host, 'a token with spaces', RESOLVED_QUERY, {}, 'a test');
  assert.deepEqual([spaced.ok, spaced.ok ? '' : spaced.kind], [false, 'refused']);
});

// ---------------------------------------------------------------------------
// Whose pull request
// ---------------------------------------------------------------------------

test('a pull request somebody else opened is refused; --mine says it is the user\'s own, and the file says so', async () => {
  const w: World = { over: { [USER_URL]: { body: { login: 'mallory' } } } };
  const no = await runIn(w, 'start', '--replies', PR_URL);
  assert.equal(no.code, 2);
  assert.match(no.stderr, /pull request acme\/app#7 was opened by alice, and the GitHub token on this machine belongs to mallory\. `--replies` drafts replies in the author's name: it is for your own pull request\. To review somebody else's pull request: harness investigate start --pr https:\/\/github\.example\.test\/acme\/app\/pull\/7/);
  assert.match(no.stderr, /the user says so, and the same command is run with --mine added\. Never add it on your own/);
  const noJson = await runIn(w, 'start', '--replies', PR_URL, '--json');
  assert.deepEqual([noJson.code, JSON.parse(noJson.stdout).ok], [2, false]);

  // the same login in other letters is the same account
  assert.equal((await runIn({ over: { [USER_URL]: { body: { login: 'Alice' } } } }, 'start', '--replies', PR_URL)).code, 0);

  // with --mine: a comment by the token's login counts as the author's (here: mallory answered bob's question in T2)
  const t = threadsJson(fx);
  t.inline.push(inline(107, 'mallory', '2026-11-10T16:00:00Z', 'An hour is what the ticket asks for.', { path: 'src/auth/session.ts', line: 1, sha: fx.headSha, reply: 103 }));
  const said: World = { ...w, threads: t };
  const text = await runIn(said, 'start', '--replies', PR_URL, '--mine');
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /This pull request was opened by alice, and the GitHub token belongs to mallory: the round was started with --mine, which says it is the user's own\. A comment by either login counts as the author's\./);
  const o = await fresh(said, '--mine');
  assert.deepEqual([o.replies.mine, o.replies.tokenLogin], ['said', 'mallory']);
  assert.equal((o.replies.threads as Array<{ t: string; open: boolean }>).find((x) => x.t === 'T2')!.open, false);
  assert.ok((o.untrusted as string[]).includes('replies.tokenLogin'));
  assert.deepEqual((await codes({ threads: without('T2') }, said)).codes, []);
  assert.equal((await runIn(said, 'verify', id, '--from', await verdictsFor())).code, 0);
  const fin = await runIn(said, 'finish', id);
  assert.equal(fin.code, 0, fin.stdout);
  assert.match(fin.stdout, /The round was started with --mine \(the pull request was opened under another login\): the file says so at its top\./);
  assert.match(fs.readFileSync(repliesMdPath(id), 'utf8'), /This pull request was opened by alice, and the GitHub token belongs to mallory\. The round was started with --mine, which says the pull request is yours: post these only if it is\./);
});

test('when GitHub cannot say whose token it is, the round starts and says that nobody checked', async () => {
  for (const answer of [{ status: 403, body: { message: 'Resource not accessible by integration' } }, { body: { id: 5 } }] as Answer[]) {
    const w: World = { over: { [USER_URL]: answer } };
    const s = await runIn(w, 'start', '--replies', PR_URL);
    assert.equal(s.code, 0, s.stderr);
    assert.match(s.stdout, /GitHub could not be asked whose token this is \((?:it answered 403|it sent no login)\), so the harness did not check that this pull request is the user's own\. It was opened by alice; when that is not the user, stop and say so\./);
    const o = await fresh(w);
    assert.equal(o.replies.mine, 'unknown');
    assert.deepEqual((await codes({}, w)).codes, []);
    assert.equal((await runIn(w, 'verify', id, '--from', await verdictsFor())).code, 0);
    assert.equal((await runIn(w, 'finish', id)).code, 0);
    assert.match(fs.readFileSync(repliesMdPath(id), 'utf8'), /GitHub could not be asked whose token this is, so nobody checked that this pull request is yours\. It was opened by alice\./);
  }
  // the usual case says nothing about it
  const o = await fresh();
  assert.equal(o.replies.mine, 'same');
  assert.deepEqual((await codes({})).codes, []);
  assert.equal((await run('verify', id, '--from', await verdictsFor())).code, 0);
  assert.equal((await run('finish', id)).code, 0);
  assert.doesNotMatch(fs.readFileSync(repliesMdPath(id), 'utf8'), /whose token|--mine|Resolved on GitHub|could not be asked/);
  assert.equal(loadInvestigation(id)?.replies?.mine, 'same');
  void withEntry;
});

// ---------------------------------------------------------------------------
// Who hands the second reading over
// ---------------------------------------------------------------------------

type Who = { sessionId: string; agent: 'claude'; transcriptPath: string; agentId?: string };
/** The session that writes the replies, a subagent it started, and a second session. */
const WRITER: Who = { sessionId: 'sess-main', agent: 'claude', transcriptPath: '/t/main.jsonl' };
const SUB: Who = { ...WRITER, agentId: 'agent-2' };
const OTHER: Who = { sessionId: 'sess-second', agent: 'claude', transcriptPath: '/t/second.jsonl' };

/** Nothing is on record about who did what in this round. */
function forget(): void {
  if (!fs.existsSync(submitsDir())) return;
  for (const f of fs.readdirSync(submitsDir())) if (f.startsWith(id)) fs.rmSync(path.join(submitsDir(), f), { force: true });
}
/** The hook sees `who` write the report file with a write tool. */
const wrote = (who: Who): void => noteInvestigateCall(null, { ...who, tool: 'Write' }, [reportPath(id)]);
/** The hook sees `who` hand a verdicts file over (nobody, when no hook runs), and the command runs. */
async function handOver(who: Who | null, file: string, ...more: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  if (who) noteInvestigateCall(`harness investigate verify ${id} --from "${file}"`, { ...who, tool: 'Bash' });
  return run('verify', id, '--from', file, ...more);
}
async function finishAs(who: Who | null, ...more: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  if (who) noteInvestigateCall(`harness investigate finish ${id}`, { ...who, tool: 'Bash' });
  return run('finish', id, ...more);
}
const checked = async (): Promise<Record<string, any>> => JSON.parse((await run('check', id, '--json')).stdout);
const problemCodes = (o: Record<string, any>): string[] => (o.problems as Array<{ code: string }>).map((x) => x.code);
/** A round started afresh with a report that passes, nobody on record, and the reader's text printed once. */
async function ready(): Promise<string> {
  await fresh();
  forget();
  assert.deepEqual((await codes({})).codes, []);
  const p = JSON.parse((await run('verify', id, '--json')).stdout);
  return p.print as string;
}

test('the session that wrote the replies cannot hand over their second reading unseen; a subagent it started can', async () => {
  await ready();
  wrote(WRITER);
  const mine = await handOver(WRITER, await verdictsFor());
  assert.equal(mine.code, 1);
  assert.match(mine.stdout, /The verdicts were not accepted \(1 problem\):\n1\. These verdicts were handed over by the session that wrote the replies\. What is posted in the user's name is read first by someone who did not write it/);
  assert.match(mine.stdout, /Nothing was recorded\. Only when no other reader can be had \(no subagent, no second session\), or when a subagent did read them and this agent's hooks cannot tell a subagent from its session: run this command again with --same-session added; the reply file then says at its top that the harness could not tell the reader from the writer\./);
  assert.match(mine.stdout, /\nNext: give the text of `harness investigate verify \S+` to a reader that did not write the replies\n/);
  assert.equal(loadVerdicts(id), null);
  const again = JSON.parse((await handOver(WRITER, await verdictsFor(), '--json')).stdout);
  assert.deepEqual([again.accepted, again.code], [false, 'reader-self']);
  // without a second reading the round is not finished
  assert.equal((await finishAs(WRITER)).code, 1);
  // the subagent did not write them: its hand-over is taken, and the verdicts keep who made it
  const sub = await handOver(SUB, await verdictsFor());
  assert.equal(sub.code, 0, sub.stdout);
  assert.ok(loadVerdicts(id)!.verdicts.every((v) => v.by?.agentId === 'agent-2' && v.by.sessionId === 'sess-main' && !v.self));
  const o = await checked();
  assert.deepEqual([o.ok, o.problems, o.secondReading.reader], [true, [], 'a second reader with fresh context (a subagent of the same session)']);
  const fin = await finishAs(WRITER);
  assert.equal(fin.code, 0, fin.stdout);
  assert.doesNotMatch(fs.readFileSync(repliesMdPath(id), 'utf8'), /could not tell the second reader|no record of who/);
  // a second session reads: said as that
  await ready();
  wrote(WRITER);
  assert.equal((await handOver(OTHER, await verdictsFor())).code, 0);
  assert.equal((await checked()).secondReading.reader, 'a second reader with fresh context');
});

test('--same-session: the one who hands over says it cannot be told from the writer, and the reply file says so at its top', async () => {
  await ready();
  wrote(WRITER);
  const r = await handOver(WRITER, await verdictsFor(), '--same-session');
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /Handed over with --same-session: the reply file will say at its top that the harness could not tell the reader from the writer\./);
  assert.ok(loadVerdicts(id)!.verdicts.every((v) => v.self === true));
  const o = await checked();
  assert.deepEqual([o.ok, o.secondReading.reader], [true, 'the same session']);
  const fin = await finishAs(WRITER);
  assert.equal(fin.code, 0, fin.stdout);
  assert.match(fin.stdout, /The second reading was handed over by the session that wrote the replies: the file says at its top that the harness could not tell the reader from the writer\. Tell the user so\./);
  assert.match(fs.readFileSync(repliesMdPath(id), 'utf8'), /The harness could not tell the second reader of these replies from their writer: the second reading was handed over by the session that wrote them \(it read them itself, or its helper did and the hooks could not tell the two apart\)\. Read each reply against the code before you post it\./);
  // the flag is taken at its word, whoever the hook saw: the one who adds it is on the writer's side from here on
  await ready();
  wrote(WRITER);
  assert.equal((await handOver(OTHER, await verdictsFor(), '--same-session')).code, 0);
  assert.ok(loadVerdicts(id)!.verdicts.every((v) => v.self === true && v.by?.sessionId === 'sess-second'));
  assert.equal((await checked()).secondReading.reader, 'the same session');
  assert.equal(isWriter(id, OTHER), true);
  const later = await handOver(OTHER, await verdictsFor());
  assert.equal(later.code, 1);
  assert.match(later.stdout, /These verdicts were handed over by the session that wrote the replies\./);
  // a writer the hook did not see writing says so itself: marked all the same, and its own finish goes through
  await ready();
  assert.equal((await handOver(WRITER, await verdictsFor(), '--same-session')).code, 0);
  assert.ok(loadVerdicts(id)!.verdicts.every((v) => v.self === true));
  const own = await finishAs(WRITER);
  assert.equal(own.code, 0, own.stdout);
  assert.match(fs.readFileSync(repliesMdPath(id), 'utf8'), /The harness could not tell the second reader of these replies from their writer/);
  // with no hook nobody knows who calls: the flag is taken at its word
  await ready();
  assert.equal((await handOver(null, await verdictsFor(), '--same-session')).code, 0);
  assert.equal((await checked()).secondReading.reader, 'the same session');
});

test('the hook reads a command line loosely: a hand-over after `&&`, on a continued line, with a quoted flag or inside `bash -c` is the writer\'s all the same', async () => {
  const forms = (file: string): string[] => [
    `harness investigate check ${id} && harness investigate verify ${id} --from "${file}"`,
    `cd /ws; harness investigate verify ${id} \\\n  --from "${file}"`,
    `harness investigate verify ${id} "--from" '${file}'`,
    `bash -c "harness investigate verify ${id} --from ${file}"`,
    `harness.cmd investigate verify ${id} --from=${file}; harness investigate check`,
  ];
  for (let i = 0; i < 5; i++) {
    await ready();
    wrote(WRITER);
    const file = await verdictsFor();
    noteInvestigateCall(forms(file)[i], { ...WRITER, tool: 'Bash' });
    const r = await run('verify', id, '--from', file);
    assert.equal(r.code, 1, forms(file)[i]);
    assert.match(r.stdout, /These verdicts were handed over by the session that wrote the replies\./);
  }
  // a finish that does not stand first in its command is the finisher's all the same
  await ready();
  assert.equal((await handOver(OTHER, await verdictsFor())).code, 0);
  noteInvestigateCall(`harness investigate check ${id} && harness investigate finish ${id}`, { ...OTHER, tool: 'Bash' });
  assert.equal((await run('finish', id)).code, 1);
});

test('the session that starts a round is on the writer\'s side from its first command; starting a round that is open puts nobody on record', async () => {
  // a round that starts afresh, with the hook seeing who starts it
  fs.rmSync(recordPath(id), { force: true });
  forget();
  noteInvestigateCall(`harness investigate start --replies ${PR_URL}`, { ...WRITER, tool: 'Bash' });
  await fresh();
  assert.equal(isWriter(id, WRITER), true);
  assert.deepEqual((await codes({})).codes, []);
  const mine = await handOver(WRITER, await verdictsFor());
  assert.equal(mine.code, 1);
  assert.match(mine.stdout, /These verdicts were handed over by the session that wrote the replies\./);
  // a reader in a new session finds its way in through `start`: the round is open, and it is no writer for that
  noteInvestigateCall(`harness investigate start --replies ${PR_URL}`, { ...OTHER, tool: 'Bash' });
  const again = await run('start', '--replies', PR_URL, '--json');
  assert.equal(again.code, 0, again.stderr);
  assert.equal(isWriter(id, OTHER), false);
  assert.equal((await handOver(OTHER, await verdictsFor())).code, 0);
  // a start of another kind leaves no note for a later round to take
  noteInvestigateCall('harness investigate start --question "why"', { ...OTHER, tool: 'Bash' });
  assert.equal(takeCall('', 'start'), null);
});

test('a note is for one call: a hand-over that fails leaves none behind for the next one', async () => {
  await ready();
  wrote(WRITER);
  // the subagent's hand-over names a file that is not there: refused, and its note is used up
  noteInvestigateCall(`harness investigate verify ${id} --from /nowhere/verdicts.json`, { ...SUB, tool: 'Bash' });
  assert.notEqual((await run('verify', id, '--from', path.join(h.root, 'nowhere-verdicts.json'))).code, 0);
  // the next hand-over, which no hook saw, is nobody's: it is not taken for the subagent's
  assert.equal((await run('verify', id, '--from', await verdictsFor())).code, 0);
  assert.ok(loadVerdicts(id)!.verdicts.every((v) => !v.by));
  assert.equal((await checked()).secondReading.reader, 'a second reader (the harness has no record of which session)');
});

test('no hand-over without a print: the verdicts name the text the reader read', async () => {
  await fresh();
  forget();
  assert.deepEqual((await codes({})).codes, []);
  const file = await verdictsFor({}, { print: undefined });
  const r = await run('verify', id, '--from', file);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /No text for a second reader is on record for this round \(none was printed, or it was printed too long ago\)\. Print it, read what it lists and hand over the verdicts it asks for: harness investigate verify /);
  assert.equal(loadVerdicts(id), null);
});

test('a hand-over that turns out to be the writer\'s own is found later: by the check when that session writes the report, by the finish when it finishes', async () => {
  // no hook saw the report being written, so the hand-over by the main session is taken
  await ready();
  assert.equal((await handOver(WRITER, await verdictsFor())).code, 0);
  assert.equal((await checked()).ok, true);
  // then the hook sees that session write the report: it is the writer, and its reading is none
  wrote(WRITER);
  const o = await checked();
  assert.deepEqual(problemCodes(o), ['reader-self']);
  assert.match(o.problems[0].message, /^The second reading of 5 entries \(T1, T2, T3, T5, T7\) was handed over by the session that wrote the replies\.$/);
  assert.match(o.problems[0].fix, /Have the harness start that reader: `harness investigate verify \S+ --run`\. When it says it cannot, give the text that `harness investigate verify \S+` prints to a subagent, or run that command in a new session/);
  // every entry is listed again for a reader
  assert.match((await run('verify', id)).stdout, /\nEntries \(5\):\n/);
  assert.equal((await handOver(SUB, await verdictsFor())).code, 0);
  assert.deepEqual(problemCodes(await checked()), []);

  // the session that handed the verdicts over also finishes the round: it is on the writer's side
  await ready();
  assert.equal((await handOver(OTHER, await verdictsFor())).code, 0);
  const f1 = await finishAs(OTHER);
  assert.equal(f1.code, 1);
  assert.match(f1.stdout, /not finished\n1\. The second reading of 5 entries was handed over by this session, the one that finishes the replies\./);
  assert.equal(fs.existsSync(repliesMdPath(id)), false);
  const j = JSON.parse((await finishAs(OTHER, '--json')).stdout);
  assert.deepEqual([j.finished, problemCodes(j)], [false, ['reader-self']]);
  // somebody else reads, and the same session finishes
  await run('verify', id);
  assert.equal((await handOver({ ...OTHER, agentId: 'agent-9' }, await verdictsFor())).code, 0);
  const f2 = await finishAs(OTHER);
  assert.equal(f2.code, 0, f2.stdout);
});

test('with no hook the harness has no record of who read, and the reply file says so', async () => {
  await ready();
  assert.equal((await handOver(null, await verdictsFor())).code, 0);
  assert.ok(loadVerdicts(id)!.verdicts.every((v) => !v.by && !v.self));
  const fin = await finishAs(null);
  assert.equal(fin.code, 0, fin.stdout);
  assert.match(fs.readFileSync(repliesMdPath(id), 'utf8'), /The harness has no record of who handed over the second reading \(no hook saw that command\), so it cannot say that somebody other than the writer read these replies\./);
});

// ---------------------------------------------------------------------------
// Which print a reading belongs to, and the code it was read against
// ---------------------------------------------------------------------------

test('a reading names the print it read: a text printed again meanwhile does not move the verdicts to the later state', async () => {
  const a = await ready();
  assert.match(a, /^[0-9a-f]{10}$/);
  const text = (await run('verify', id)).stdout;
  assert.ok(text.includes(`"print": "${a}"`), 'the text carries its name, and printing it again as it stands gives the same name');
  assert.match(text, /Keep "print" as it stands here/);
  // a hand-over says which print it read
  const none = await run('verify', id, '--from', await verdictsFor({}, { print: undefined }));
  assert.equal(none.code, 1);
  assert.match(none.stdout, /"print" is missing\. Copy it from the text `harness investigate verify` printed, as it stands there/);
  const wrong = await run('verify', id, '--from', await verdictsFor({}, { print: 'abcdef0123' }));
  assert.equal(wrong.code, 1);
  assert.match(wrong.stdout, /"print" is "abcdef0123", and the harness has no print of the entries under that name/);
  // the reader reads print A; meanwhile the writer changes a file and prints the text again
  const draft = await verdictsFor();
  fs.writeFileSync(stock(), STOCK_FIXED.replace('return [];', 'return [0];'));
  const b = JSON.parse((await run('verify', id, '--json')).stdout).print;
  assert.notEqual(b, a);
  // the verdicts are for the code as print A gave it: they are not taken for the code as it is now
  const moved = await run('verify', id, '--from', draft);
  assert.equal(moved.code, 1);
  assert.match(moved.stdout, new RegExp(`The code is not what it was when this text was printed \\("print": "${a}"\\): \`src/api/stock\\.ts\`\\. A reading of it cannot be told from a reading of the code as printed, so nothing was recorded\\.`));
  assert.equal(loadVerdicts(id), null);
  // put back as print A gave it, the reading is taken under that print, and it stands
  fs.writeFileSync(stock(), STOCK_FIXED);
  assert.equal((await run('verify', id, '--from', draft)).code, 0);
  assert.ok(loadVerdicts(id)!.verdicts.every((v) => v.print === a));
  assert.equal((await checked()).ok, true);

  // an entry that changed after the print was not in it: no verdict is taken for it under that print
  const c = await ready();
  fs.writeFileSync(reportPath(id), repliesReport({ threads: withEntry('T2', DEFAULT_ENTRIES.find((e) => e.startsWith('- [T2]'))!.replace('[C2 read]', '[C3 traced]')) }));
  const late = await run('verify', id, '--from', await verdictsFor({}, { print: c }));
  assert.equal(late.code, 1, late.stdout);
  assert.match(late.stdout, new RegExp(`The entry for T2 \\(id [0-9a-f]{8}\\): its label or its tag is not the one in the print you read \\("print": "${c}"\\), or that print did not list it\\. Print the text again and read what it lists`));
  assert.equal(loadVerdicts(id), null);
});

test('only the last prints are kept: a reading of a text printed long ago is asked to read the current one', async () => {
  const first = await ready();
  for (let i = 0; i < MAX_PRINTS; i++) {
    fs.writeFileSync(stock(), `${STOCK_FIXED}// ${i}\n`);
    assert.equal((await run('verify', id)).code, 0);
  }
  const old = await run('verify', id, '--from', await verdictsFor({}, { print: first }));
  assert.equal(old.code, 1);
  assert.match(old.stdout, /no print of the entries under that name \(mistyped, or printed too long ago\)/);
  assert.equal((await run('verify', id, '--from', await verdictsFor())).code, 0);
  fs.writeFileSync(stock(), STOCK_FIXED);
});

test('code that changes after the second reading makes it stale, also in a file no reply cites; undoing the change, a commit of the same content and a new untracked file do not', async () => {
  await ready();
  assert.equal((await run('verify', id, '--from', await verdictsFor())).code, 0);
  assert.equal((await checked()).ok, true);
  // a file no entry cites
  const other = path.join(fx.app, 'src/api/report.ts');
  const was = fs.readFileSync(other, 'utf8');
  fs.writeFileSync(other, `${was}\n// one more line\n`);
  const o = await checked();
  assert.deepEqual(problemCodes(o), ['verdict-stale']);
  assert.match(o.problems[0].message, /^The code changed after the second reading: `src\/api\/report\.ts`\. The reader judged 4 entries \(T1, T2, T5, T7\) against the code as it was\.$/);
  assert.match(o.problems[0].fix, /If the change is not meant \(a tool rewrote a file\), undo it and the reading stands\./);
  assert.equal((await run('finish', id)).code, 1);
  // the next text lists those four again; the entry without a reply says nothing about the code
  assert.match((await run('verify', id)).stdout, /\nEntries to read \(4 of 5; the other one was read before, holds and is unchanged: it needs no verdict\):\n/);
  // undone: the reading stands
  fs.writeFileSync(other, was);
  assert.equal((await checked()).ok, true);
  // a new file that is not tracked (the output of a test run) is no change of the code
  const out = path.join(fx.app, 'junit.xml');
  fs.writeFileSync(out, '<testsuite/>\n');
  assert.equal((await checked()).ok, true);
  fs.rmSync(out);
  // the changes committed as they are: the same code
  assert.equal(git(fx.app, ['add', '-A']).code, 0);
  assert.equal(git(fx.app, ['commit', '-q', '-m', 'the fix']).code, 0);
  try {
    assert.equal((await checked()).ok, true);
    // a file of the pull request deleted afterwards is a change
    fs.rmSync(other);
    assert.deepEqual(problemCodes(await checked()), ['verdict-stale']);
    fs.writeFileSync(other, was);
  } finally {
    git(fx.app, ['reset', '-q', 'HEAD~1']);
  }
  assert.equal((await checked()).ok, true);
});

test('a file a tool rewrites on every run does not keep a reading stale for good: git is told to ignore it, and the reading stands', async () => {
  // a test report that is in the checkout already, not tracked and not ignored
  const out = path.join(fx.app, 'junit.xml');
  const exclude = path.join(fx.app, '.git/info/exclude');
  const wasExclude = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  fs.writeFileSync(out, '<testsuite time="1"/>\n');
  try {
    await ready();
    const file = await verdictsFor();
    // the reader runs the tests, as its text says: the report is written again before the hand-over, which is taken
    fs.writeFileSync(out, '<testsuite time="2"/>\n');
    assert.equal((await run('verify', id, '--from', file)).code, 0);
    const o = await checked();
    assert.deepEqual(problemCodes(o), ['verdict-stale']);
    assert.match(o.problems[0].message, /^The code changed after the second reading: `junit\.xml`\./);
    assert.match(o.problems[0].fix, /A file that a tool writes on every run \(a test report, a coverage file\) is not code: tell git to ignore it \(a line in `\.git\/info\/exclude` of the checkout\), and the reading stands as well\./);
    // told to git as that, the file is no part of the code: the reading stands, however often it is written again
    fs.writeFileSync(exclude, `${wasExclude}\njunit.xml\n`);
    assert.equal((await checked()).ok, true);
    fs.writeFileSync(out, '<testsuite time="3"/>\n');
    assert.equal((await checked()).ok, true);
    // a file git tracks is not let off that way
    const other = path.join(fx.app, 'src/api/report.ts');
    const was = fs.readFileSync(other, 'utf8');
    fs.writeFileSync(other, `${was}\n// later\n`);
    assert.deepEqual(problemCodes(await checked()), ['verdict-stale']);
    fs.writeFileSync(other, was);
    assert.equal((await checked()).ok, true);
  } finally {
    fs.rmSync(out, { force: true });
    fs.writeFileSync(exclude, wasExclude);
  }
});

test('the state of a checkout: told against the commit it stands on when it does not have the pull request\'s head; untracked files are left out when there are too many', () => {
  const repo = gitRepo(path.join(h.root, 'tree-state'), { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n' });
  const head = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  // a commit the checkout does not have (the pull request's head is ahead of it)
  const s0 = treeState(repo, 'f'.repeat(40))!;
  assert.equal(s0.base, head);
  assert.deepEqual(s0.files, {});
  assert.deepEqual(treeChanges(repo, s0), []);
  fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 2;\n');
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'x\n');
  assert.deepEqual(treeChanges(repo, s0), ['src/a.ts'], 'a new file that is not tracked is no change of the code');
  const s1 = treeState(repo, head)!;
  assert.deepEqual(Object.keys(s1.files).sort(), ['notes.txt', 'src/a.ts']);
  // only what git tracks: a change of the untracked file does not count, a change of the tracked one does
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'y\n');
  assert.deepEqual(treeChanges(repo, s1), ['notes.txt']);
  assert.deepEqual(treeChanges(repo, s1, { trackedOnly: true }), []);
  fs.writeFileSync(path.join(repo, 'src/b.ts'), 'export const b = 3;\n');
  assert.deepEqual(treeChanges(repo, s1, { trackedOnly: true }), ['src/b.ts']);
  git(repo, ['checkout', '-q', '--', 'src/b.ts']);
  // an untracked file that is added to the index with other content is a change of what git tracks
  git(repo, ['add', 'notes.txt']);
  assert.deepEqual(treeChanges(repo, s1, { trackedOnly: true }), ['notes.txt']);
  git(repo, ['reset', '-q', '--', 'notes.txt']);
  // not a repository, or one with no commit: no state
  assert.equal(treeState(path.join(h.root, 'not-a-repo-at-all'), head), null);
  // more untracked files than are kept: they are left out, and one more of them is no change
  fs.mkdirSync(path.join(repo, 'out'));
  for (let i = 0; i < 4001; i++) fs.writeFileSync(path.join(repo, 'out', `f${i}.txt`), '');
  const many = treeState(repo, head)!;
  assert.equal(many.untrackedLeftOut, true);
  assert.deepEqual(Object.keys(many.files), ['src/a.ts']);
  fs.writeFileSync(path.join(repo, 'out', 'one-more.txt'), '');
  assert.deepEqual(treeChanges(repo, many), []);
  fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 3;\n');
  assert.deepEqual(treeChanges(repo, many), ['src/a.ts']);
  fs.rmSync(path.join(repo, 'out'), { recursive: true, force: true });
});

test('a checkout that cannot be listed is said, never read as "no change"', () => {
  const r = parseReport(repliesReport(), 'replies');
  const file = { version: 1 as const, investigation: 'i-0123456789', verdicts: r.findings.map((f) => ({ id: f.id, full: f.full, level: f.level ?? 0, verdict: 'holds' as const, why: 'The cited line shows it.', print: 'aaaaaaaaaa' })), reportHash: '', at: new Date().toISOString() };
  // recorded at the reading, and git does not answer now
  const gone = judgeFindings('i-0123456789', r.findings, file as never, { replies: true, review: true, treeChanged: () => 'unreadable' });
  assert.deepEqual(gone.problems.map((x) => x.code), ['verdict-stale']);
  assert.match(gone.problems[0].message, /^The checkout could not be compared with its state at the second reading: git did not list it\.$/);
  assert.match(gone.problems[0].fix, /Run `git status` in the checkout; when it works again, run: harness investigate check i-0123456789/);
  // not recorded at the reading: nothing can be compared, and the check says so in a note
  const never = judgeFindings('i-0123456789', r.findings, file as never, { replies: true, review: true, treeChanged: () => null });
  assert.deepEqual([never.problems.length, never.treeUnknown], [0, true]);
  const fine = judgeFindings('i-0123456789', r.findings, file as never, { replies: true, review: true, treeChanged: () => [] });
  assert.deepEqual([fine.problems.length, fine.treeUnknown], [0, undefined]);
});

// ---------------------------------------------------------------------------
// Is the change the one that was asked for
// ---------------------------------------------------------------------------

test('a [changed] entry: the second reader says whether the change is the one the comment asked for', async () => {
  await ready();
  const text = (await run('verify', id)).stdout;
  assert.match(text, /"asked": "<yes \| partly \| no>", "agrees": "<rightly \| wrongly \| no>", "verdict"/);
  assert.equal(text.match(/"asked": "<yes/g)!.length, 1, 'only the entry that says something changed carries it');
  assert.match(text, /A \[changed\] entry carries "asked" \(step 4\): is the change the one the comment asked for\? "yes", "partly" or "no"\./);
  const missing = await run('verify', id, '--from', await verdictsFor({ T1: { asked: undefined } }));
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /\(finding 1\): "asked" is missing\. The entry says something changed: say whether the change is the one the comment asked for \("yes", "partly" or "no"\)\./);
  // not the change that was asked for: the entry goes back, though what it says is true
  const no = await run('verify', id, '--from', await verdictsFor({ T1: { asked: 'no', why: 'The file the reply names has a new comment line; the empty list is handled as before.' } }));
  assert.equal(no.code, 0, no.stdout);
  assert.match(no.stdout, /The entry for T1: the change it names is not the one the comment asked for: The file the reply names has a new comment line/);
  const o = await checked();
  assert.deepEqual(problemCodes(o), ['reader-not-asked']);
  assert.match(o.problems[0].message, /^The entry for T1 \(line \d+\): the second reader says the change the reply names is not the one the comment asked for \("The file the reply names has a new comment line; the empty list is handled as before\."\)\.$/);
  assert.match((await run('verify', id)).stdout, /\nEntries to read \(1 of 5; /);
  // part of it, or more than it: the user is told to read the reply against the diff
  assert.equal((await run('verify', id, '--from', await verdictsFor({ T1: { asked: 'partly' } }))).code, 0);
  assert.equal((await checked()).ok, true);
  const fin = await run('finish', id);
  assert.equal(fin.code, 0, fin.stdout);
  assert.match(fin.stdout, /T1: the second reader says the change does part of what the comment asked for, or more than it\. Tell the user to read this reply against the diff\./);
  assert.match(fs.readFileSync(repliesMdPath(id), 'utf8'), /Changed in part: T1 \(the second reader says the change does part of what the comment asked for, or more than it: read the reply against the diff\)\./);
});

// ---------------------------------------------------------------------------
// Agreeing in soft words, a "change" that is an empty file, a test that was only laid out differently
// ---------------------------------------------------------------------------

test('a reply that agrees, in strong words or soft ones, is marked for the second reader, who says whether it agrees with something that is so', async () => {
  const agreeing = [
    'Good point, that was a risk here.',
    'You are right about the empty list.',
    'Fair point. I moved the check up.',
    'Thanks for catching this.',
    'I missed that case.',
    'Agreed: the list can be empty.',
    'Yes, the list can be empty.',
    'That is a valid concern for long lists.',
    'This was indeed wrong.',
    'It makes sense to check the list first.',
    // contractions, short forms, a dash after the first word
    "That's a real bug.",
    "It's a risk when the list is long.",
    "There's a race here.",
    'That was wrong.',
    'You have a point about the names.',
    'Spot on.',
    'Yep, the list can be empty.',
    'You are 100% right about the filter.',
    'Thanks for the catch.',
    'Correct - the list can be empty.',
    'Yes — the list can be empty.',
  ];
  for (const t of agreeing) assert.ok(replyAgrees(t), t);
  const notAgreeing = [
    'I kept the hour here. Would a value between the two be safer?',
    'The changelog has no file in this repository.',
    'I do not agree that the hour is too long.',
    'It returns `[]` for an empty list (`src/api/stock.ts:2`).',
    'The page says "you are right" when the answer matches.',
    'The flag `good point` is read from the settings.',
    // words about the code, not about the comment
    'It is correct for an empty list.',
    'The value is indeed checked on line 4.',
    'There is an error handler above the loop.',
    'There was a regression test for this already.',
    'The server answers a bad request with 400.',
    'On a miss the cache asks the catalog.',
    'The two counts agree after the change.',
    "I don't really agree that the hour is too long.",
    'If you are right about the hour, the session test would fail, and it passes.',
  ];
  for (const t of notAgreeing) assert.equal(replyAgrees(t), null, t);
  await ready();
  // T1 changes code for the comment; T2 keeps the code and agrees softly with what the comment says; T7 only answers
  const soft = [
    '- [T2] [C2 read] [kept] Fair point, the ticket names no hour. I kept the hour here: with `60` seconds the page signs the user out',
    '  while the shop is open (`src/auth/session.ts:1`). I read this and did not run it. Would a value between the two be safer?',
  ].join('\n');
  const c = await codes({ threads: withEntry('T2', soft) });
  assert.deepEqual(c.codes, [], c.text);
  const text = (await run('verify', id)).stdout;
  assert.equal(text.match(/"agrees": "<rightly \| wrongly \| no>"/g)!.length, 2, 'T1 and T2 carry it; the others do not');
  assert.match(text, /An entry whose line above carries "agrees" \(step 4\): does the reply take what the comment says about the code as true, and is it so in the code as the reviewers saw it\? "rightly", "wrongly" or "no"\./);
  assert.match(text, /"wrongly" {2}the reply takes it as true or changes code for it, and you could not find it in that code/);
  assert.match(text, /"no" {7}the reply does not take it as true \(it says the case does not happen, or that it was not tried\), or the/);
  const missing = await run('verify', id, '--from', await verdictsFor({ T2: { agrees: undefined } }));
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /\(finding 2\): "agrees" is missing\. The reply changes code for the comment or uses agreeing words: say whether it takes what the comment says about the code as true, and whether that is so in the code as the reviewers saw it \("rightly", "wrongly" or "no"\)\./);
  // a word that says something about the case and not about the reply is not an answer
  assert.equal((await run('verify', id, '--from', await verdictsFor({ T2: { agrees: 'not real' } }))).code, 1);
  // the reader could not find what the reply agrees with: the entry goes back, though each sentence of it may be true
  const why = 'The ticket file names an hour in its second line, so the comment is not right about it.';
  const no = await run('verify', id, '--from', await verdictsFor({ T2: { agrees: 'Wrongly', why } }));
  assert.equal(no.code, 0, no.stdout);
  assert.match(no.stdout, /The entry for T2 takes what the comment says about the code as true \(it agrees with it, or changes code for it\), and that was not found in the code as the reviewers saw it: The ticket file names an hour/);
  const o = await checked();
  assert.deepEqual(problemCodes(o), ['reader-case']);
  assert.match(o.problems[0].message, /^The entry for T2 \(line \d+\): the second reader says the reply takes what the comment says about the code as true \(it agrees with it, or changes code for it\), and could not find that in the code as the reviewers saw it \("The ticket file names an hour in its second line, so the comment is not right about it\."\)\.$/);
  assert.match(o.problems[0].fix, /If you did not try it, say so \("I did not try this input"\)\./);
  assert.equal((await run('finish', id)).code, 1);
  assert.match((await run('verify', id)).stdout, /\nEntries to read \(1 of 5; /);
  // the reply does not take it as true after all (a word of the list stood in a reply that disagrees), or it is so: settled
  assert.equal((await run('verify', id, '--from', await verdictsFor({ T2: { agrees: 'no' } }))).code, 0);
  assert.equal((await checked()).ok, true);
  assert.equal(loadVerdicts(id)!.verdicts.find((v) => v.agrees === 'no')?.verdict, 'holds');
});

test('a new file that holds nothing is no change, whatever the reply says about it', async () => {
  await fresh();
  const abs = path.join(fx.app, 'src/api/empty-list.ts');
  const byPath = ENTRY_T1.replace(' (`src/api/stock.ts:2`)', '').replace('It returns `[]` again', 'It returns `[]` again, from the new `src/api/empty-list.ts`');
  try {
    for (const nothing of ['', '\n\n  \n', '﻿\n']) {
      fs.writeFileSync(abs, nothing);
      const r = await codes({ threads: withEntry('T1', byPath) });
      assert.deepEqual(r.codes, ['reply-not-changed'], r.text);
      assert.match(r.text, /The entry for T1 \(line \d+\) says something changed, and the new file it names \(`src\/api\/empty-list\.ts`\) holds nothing\.\n\s+Fix: A file with nothing in it is no change\./);
    }
    fs.writeFileSync(abs, 'export const EMPTY: number[] = [];\n');
    assert.deepEqual((await codes({ threads: withEntry('T1', byPath) })).codes, []);
  } finally {
    fs.rmSync(abs, { force: true });
  }
  // a file that is meant to be empty (a marker a tool looks for by its name) is a change
  for (const marker of ['src/pkg/__init__.py', 'src/pkg/py.typed']) {
    const m = path.join(fx.app, marker);
    fs.mkdirSync(path.dirname(m), { recursive: true });
    fs.writeFileSync(m, '');
    try {
      const r = await codes({ threads: withEntry('T1', ENTRY_T1.replace(' (`src/api/stock.ts:2`)', '').replace('It returns `[]` again', `It returns \`[]\` again, with the new \`${marker}\``)) });
      assert.ok(!r.codes.includes('reply-not-changed'), `${marker}: ${r.text}`);
    } finally {
      fs.rmSync(path.join(fx.app, 'src/pkg'), { recursive: true, force: true });
    }
  }
});

test('an old test that was only laid out differently is not listed as changed; one that also expects something else still is', () => {
  const one = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('low stock', () => {\n  assert.deepEqual(lowStock([1, 20, 3], 10), [1, 3]);\n  assert.equal(label('a b'), 'A b');\n});\n";
  const repo = gitRepo(path.join(h.root, 'laid-out'), { 'test/wrapped.test.ts': one, 'test/blank.test.ts': one, 'test/both.test.ts': one });
  const head = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  const flat = '  assert.deepEqual(lowStock([1, 20, 3], 10), [1, 3]);\n';
  // a formatter wraps the first assertion over four lines
  const wrapped = one.replace(flat, '  assert.deepEqual(\n    lowStock([1, 20, 3], 10),\n    [1, 3],\n  );\n');
  fs.writeFileSync(path.join(repo, 'test/wrapped.test.ts'), wrapped);
  assert.equal(expectationChanges(one, wrapped).length, 1, 'read line by line, the wrapped assertion looks like another one');
  // a blank more inside an expected text is not layout
  fs.writeFileSync(path.join(repo, 'test/blank.test.ts'), one.replace("'A b'", "'A  b'"));
  // wrapped, and expecting something else
  fs.writeFileSync(path.join(repo, 'test/both.test.ts'), one.replace(flat, '  assert.deepEqual(\n    lowStock([1, 20, 3], 10),\n    [1, 3, 20],\n  );\n'));
  assert.deepEqual(oldTestChanges(repo, head), [
    { file: 'test/blank.test.ts', deleted: false, lines: [5], fewer: 0 },
    { file: 'test/both.test.ts', deleted: false, lines: [4], fewer: 0 },
  ]);
  assert.equal(withoutLayout('f( a,\n  [1, 2,],\n)'), 'f(a,[1,2])');
  assert.equal(withoutLayout("f('a  b' , \"c, )\")"), "f('a  b',\"c, )\")");
  assert.equal(withoutLayout("'it\\'s  x'  +  1"), "'it\\'s  x'+1");
});
