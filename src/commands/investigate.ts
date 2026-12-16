/**
 * `harness investigate`: investigation mode. Answer a question (a Spike, "why does X happen",
 * "where would Y go") without changing any repository, and end with a cited report.
 *
 *   harness investigate start (--jira <KEY> | --question "<text>" | --from <file>) [--repo <path>]... [--json]
 *   harness investigate start --pr <PR url> [--jira <KEY>] [--quick] [--repo <path>] [--json]
 *   harness investigate start --branch <name|.> [--base <branch>] [--jira <KEY>] [--quick] [--repo <path>] [--json]
 *   harness investigate start --replies <PR url> [--jira <KEY>] [--repo <path>] [--mine] [--json]
 *   harness investigate check [id] [--json]
 *   harness investigate verify [id] [--run [--agent <name>] [--wait <seconds>] | --from <file> [--same-session]] [--json]
 *   harness investigate finish [id] [--json]
 *   harness investigate close [id] [--json]
 *   harness investigate show [id] [--json]
 *   harness investigate list [--json]
 *
 * `start --pr` is review mode: a peer review of a pull request is an investigation with the pull
 * request as its subject (the same record, check and second reading; src/investigate/review.ts).
 * It reads the pull request from the configured GitHub host, fetches its head commit and adds a
 * detached worktree of it in the investigation's inbox folder. `finish` then writes the review and
 * the draft that `harness github review send` posts, and removes the worktree; `close` gives an
 * investigation up (and removes a review's worktree).
 *
 * `start --replies` drafts the replies to the comments on the user's own pull request
 * (src/investigate/replies.ts): it reads the threads from the configured GitHub host, the agent checks
 * each comment, makes the changes that are asked for in the user's checkout (the one kind that is not
 * read-only; the gate applies to those changes as to any) and writes one entry for each thread. `finish`
 * writes `replies.md` for the user to read, and the draft `harness github replies send` posts once the user approved it.
 *
 * There is no skill for this mode: `start` prints the steps, and every command ends with the
 * next one. `check` is the finish predicate (src/investigate/check.ts); `verify` prints the
 * prompt for a second reader with fresh context and, with `--from`, takes that reader's
 * verdicts; `finish` writes the report in Jira markup and prints the command that posts it.
 * Nothing here writes to Jira, GitHub or a repository's files: the commands write the record under
 * `~/.harness/investigations` and the Jira text or the review in the investigation's inbox folder
 * (a review also fetches one commit into the local repository and adds a worktree outside it).
 * `--jira` reads one issue (the same read-only GET as `harness intake --jira`); `--pr` reads one
 * pull request (GETs on the configured GitHub host).
 *
 * The ticket and the question are never logged; events carry the id and counts.
 *
 * Exit codes: 0 ok; 1 the report does not pass, the verdicts are refused, nothing found, or
 * Jira refused; 2 usage (no source, two sources, a bad key, a path that is not a git
 * repository, an unreadable file).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CommandMeta } from '../cli';
import { DEFAULT_BOOLEANS, flagBool, flagStr, flagValues, parseArgv } from '../lib/argv';
import { loadConfig, repoIdFor, resolveConfig } from '../lib/config';
import { getCurrentTask, loadBrief } from '../intake/brief';
import { readJsonOr, writeJson, writeTextAtomic } from '../lib/fsx';
import { sha256 } from '../lib/hash';
import { rawGit } from '../lib/git';
import { instrument } from '../lib/log';
import { inboxHome } from '../lib/paths';
import { redactText } from '../lib/redact';
import { stripHiddenUnicode } from '../lib/unicode';
import { fetchJiraTicket } from '../intake/jira';
import { firstSentence } from '../jira/compose';
import { knownFieldsFor } from '../jira/fetch';
import { configuredGithubHost, githubGet, parseGithubPrUrl } from '../github/api';
import { readPrFiles } from '../github/files';
import { cleanLine, readPrStatus } from '../github/status';
import { readPrThreads } from '../github/threads';
import { resolveGithubToken } from '../github/token';
import { checkInvestigation, readReport, readerSummary, renderCheck, secondReadingText, type CheckResult } from '../investigate/check';
import { MAX_JIRA_BODY_CHARS, reportToJira } from '../investigate/jiratext';
import { playbook, reviewPlaybook, sectionLines, summaryLines } from '../investigate/playbook';
import { labelOf } from '../investigate/report';
import { addWorktree, branchKeyOf, classifyFiles, ensureHeadCommit, localBranchText, pullRequestText, readLocalBranch, removeWorktree, reposWithOrigin, ticketKeyOf } from '../investigate/review';
import { buildReview } from '../investigate/reviewdraft';
import { changedThreads, checkoutState, repliesKey, repliesPlaybook, shownLogin, threadRefs, threadsFileText } from '../investigate/replies';
import { entryHashes, entryWhere, oldTestWords, replyReadingChecks } from '../investigate/replycheck';
import {
  READER_AGENTS,
  READER_QUIET_RESTARTS,
  READER_WAIT_MS,
  READER_WALL_MS,
  isReaderAgent,
  loadReaderRun,
  newRunName,
  readerAnswer,
  readerArgs,
  readerCwd,
  readerRoom,
  refusedUntrusted,
  noteReaderRoom,
  untrustedReason,
  readerErrors,
  readerFile,
  readerRunPath,
  readerState,
  readerTail,
  waitsForSignIn,
  readerTask,
  readerTextPath,
  staleFailure,
  type ReaderEnd,
  agentPrograms,
  chooseAmong,
  commandOf,
  noProgramReason,
  notSignedInReason,
  startPlan,
  startReader,
  verdictsIn,
  waitForReader,
  endReader,
  type AgentProgram,
  type FoundBy,
  type ReaderState,
  type ReaderAgent,
  type ReaderRun,
} from '../investigate/readerrun';
import { treeChanges, treeState, type TreeState } from '../investigate/treestate';
import { isWriter, noteWriter, sameCaller, takeCall, type Caller } from '../investigate/who';
import { buildReplies } from '../investigate/replydraft';
import { recordRepo, repoRootOf } from '../investigate/scope';
import {
  isReplies,
  isReview,
  kindWord,
  repliesId,
  promptSnapPath,
  repliesMdPath,
  repliesDraftPath,
  threadsPath,
  type RepliesFacts,
  reviewSubject,
  prWorktreeDir,
  pullRequestPath,
  reviewDraftPath,
  reviewId,
  reviewMdPath,
  type ReviewFacts,
  currentInvestigation,
  ensureWorkDir,
  workDir,
  investigationId,
  isInvestigationType,
  jiraTextPath,
  listInvestigations,
  loadInvestigation,
  MAX_QUESTION_CHARS,
  pickInvestigation,
  questionPath,
  readerDraftPath,
  reportPath,
  saveInvestigation,
  scratchDir,
  setCurrentInvestigation,
  verdictsPath,
  type Investigation,
  type InvestigationJira,
  type ScopeRepo,
} from '../investigate/store';
import { parseRepliesDraft } from '../github/replies';
import { MAX_PRINTS, acceptVerdicts, loadVerdicts, saveVerdicts, settledVerdicts, verifyPrompt, type LaunchedText, type PromptSnaps } from '../investigate/verify';
import { withLiveRepos } from './intake';
import { readFieldFile } from './jira';

export const meta: CommandMeta = {
  name: 'investigate',
  summary: 'Investigation mode (read-only, no gate): start, check the cited report, have it read a second time, finish with the Jira text; with --pr, a peer review of a pull request; with --replies, the replies to the comments on your own pull request',
  usage:
    'harness investigate start (--jira <KEY> | --question "<text>" | --from <file>) [--repo <path>]... [--json] | start --pr <PR url> [--jira <KEY>] [--quick] [--repo <path>] [--json] | start --branch <name|.> [--base <branch>] [--jira <KEY>] [--quick] [--repo <path>] [--json] | start --replies <PR url> [--jira <KEY>] [--repo <path>] [--mine] [--json] | check [id] [--json] | verify [id] [--run [--agent <name>] [--wait <seconds>] | --from <file> [--same-session]] [--json] | finish [id] [--json] | close [id] [--json] | show [id] [--json] | list [--json]',
  examples: [
    'harness investigate start --jira SHOP-140',
    'harness investigate start --pr https://github.com/acme/app/pull/7',
    'harness investigate start --branch .',
    'harness investigate start --replies https://github.com/acme/app/pull/7',
    'harness investigate start --question "Why do retries stop after three failures?" --repo ../api',
    'harness investigate check',
    'harness investigate verify',
    'harness investigate finish',
    'harness investigate list',
  ],
};

function say(json: boolean, value: unknown, text: string): void {
  process.stdout.write(json ? JSON.stringify(value, null, 2) + '\n' : text);
}

function usage(message: string): number {
  process.stderr.write(`investigate: ${message}\nUsage: ${meta.usage}\n`);
  return 2;
}

function cleanText(s: string): string {
  return redactText(stripHiddenUnicode(s.replace(/^﻿/, '').replace(/\r\n?/g, '\n'))).trim().slice(0, MAX_QUESTION_CHARS);
}

function titleOf(text: string): string {
  const first = text.split('\n').find((l) => l.trim()) ?? '';
  return firstSentence(first.replace(/^(#{1,6}|h[1-6]\.)\s*/, ''), 120) || 'Investigation';
}

/** The repositories in scope when none is named: the ones the harness knows here, else the one the session is in. */
function defaultRepoRoots(): string[] {
  const cwd = process.cwd();
  const cfg = withLiveRepos(resolveConfig(cwd).config, cwd);
  const roots = (cfg.repos ?? []).map((r) => path.resolve(r.path)).filter((p) => fs.existsSync(path.join(p, '.git')));
  if (roots.length) return [...new Set(roots)];
  const here = repoRootOf(cwd);
  return here.ok ? [here.root] : [];
}

function paths(id: string) {
  return { report: reportPath(id), scratch: scratchDir(id), question: questionPath(id), verdictsDraft: readerDraftPath(id), jiraText: jiraTextPath(id) };
}

/** The command that starts a review again. */
function restartLine(rv: ReviewFacts): string {
  return rv.local ? `harness investigate start --branch ${rv.headRef} --base ${rv.baseRef} --repo "${rv.localRepo}"` : `harness investigate start --pr ${rv.url}`;
}

function reviewPaths(id: string) {
  return { report: reportPath(id), scratch: scratchDir(id), pullRequest: pullRequestPath(id), worktree: prWorktreeDir(id), verdictsDraft: readerDraftPath(id), review: reviewMdPath(id), draft: reviewDraftPath(id) };
}

/** A status that is still being worked on: a closed investigation started again is resumed, never recorded afresh. */
function resumable(inv: Investigation | null): inv is Investigation {
  return !!inv && (inv.status === 'open' || inv.status === 'closed');
}

// ---------------------------------------------------------------------------
// start --pr: review mode
// ---------------------------------------------------------------------------

/** The ticket of a review: the one the user names with `--jira`, else the key the change names, else the one its branch name spells in small letters. */
function reviewTicket(p: ReturnType<typeof parseArgv>, title: string, headRef: string, body: string): { ok: true; key?: string; how?: 'given' | 'guessed' } | { ok: false; message: string } {
  if (p.flags.jira !== undefined) {
    const key = (flagStr(p, 'jira') ?? '').trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9]{1,19}-\d{1,7}$/.test(key)) return { ok: false, message: '--jira names the ticket this change is for, as an issue key, for example: --jira SHOP-140' };
    return { ok: true, key, how: 'given' };
  }
  const named = ticketKeyOf(title, headRef, body);
  if (named) return { ok: true, key: named };
  const guessed = branchKeyOf(headRef);
  return guessed ? { ok: true, key: guessed, how: 'guessed' } : { ok: true };
}

/** What to tell the agent when the ticket's text was not read. */
function ticketNote(key: string, how: 'given' | 'guessed' | undefined, subject: 'pull request' | 'branch', problem: string | null): string {
  const says = subject === 'pull request' ? 'what the pull request says it does' : 'what the commits say the change does';
  const named = how === 'given' ? `The ticket ${key} was named with --jira` : how === 'guessed' ? `The branch name reads like the ticket ${key} (a guess from its first word and number)` : `The ${subject} names ${key}`;
  if (problem === null) return `${named}, and Jira is not set up on this machine: the acceptance criteria were not read. Ask the user for them, or say so under "## Not checked".`;
  return `${named}, and it could not be read from Jira (${problem}). ${how === 'guessed' ? 'If that is not a ticket, leave it; otherwise ask the user for the criteria. ' : ''}Review against ${says}, and say under "## Not checked" that the acceptance criteria were not read.`;
}

async function startReview(p: ReturnType<typeof parseArgv>, json: boolean): Promise<number> {
  const fail = (code: number, message: string): number => {
    if (json) process.stdout.write(JSON.stringify({ ok: false, exitCode: code, message }, null, 2) + '\n');
    else process.stderr.write(`investigate: ${message}\n`);
    return code;
  };
  const url = flagStr(p, 'pr');
  if (!url) return usage('--pr takes the address of a pull request, for example: harness investigate start --pr https://github.com/acme/app/pull/7');
  const quick = flagBool(p, 'quick');
  const hostR = configuredGithubHost();
  if (!hostR.ok) return fail(2, hostR.message);
  const host = hostR.host;
  const ref = parseGithubPrUrl(url, host);
  if (!ref.ok) return fail(2, ref.message);
  const repoFlags = flagValues(p, 'repo');
  if (repoFlags.length > 1) return usage('a review is of one repository: pass one --repo <path> (your clone of the pull request\'s repository)');
  let named: string | undefined;
  if (repoFlags.length) {
    const hit = repoRootOf(repoFlags[0]);
    if (!hit.ok) return usage(`--repo ${hit.message}`);
    named = hit.root;
  }
  const tok = resolveGithubToken(host);
  if (!tok) return fail(2, `no GitHub token for ${host.host}. The user runs \`harness github token set\` in a terminal (it asks for the token without showing it and keeps it where only the harness reads it); an agent cannot run that command`);

  const st = await readPrStatus(host, tok.token, ref.ref);
  if (!st.ok) return fail(1, st.message);
  const s = st.status;
  if (s.state !== 'open') return fail(1, `pull request ${ref.ref.owner}/${ref.ref.repo}#${ref.ref.number} is ${s.state}: there is nothing to review. For a question about code that is already merged, use: harness investigate start --question "<what you need to find out>"`);
  if (!s.headSha) return fail(1, 'GitHub sent no head commit for this pull request, so it cannot be reviewed. Try again in a moment.');
  const fr = await readPrFiles(host, tok.token, ref.ref);
  if (!fr.ok) return fail(1, fr.message);
  const cls = classifyFiles(fr.files);

  // The local repository: --repo, else the one repository the harness knows whose origin is the pull request's.
  let local = named;
  if (!local) {
    const hits = reposWithOrigin(defaultRepoRoots(), host, ref.ref);
    if (hits.length > 1) return fail(2, `${hits.length} repositories here have ${ref.ref.owner}/${ref.ref.repo} as their origin (${hits.join(', ')}). Say which with --repo <path>`);
    if (!hits.length) return fail(2, `none of the repositories the harness knows here has ${host.web}/${ref.ref.owner}/${ref.ref.repo} as its origin. Run the command inside your clone of it, or name the clone with --repo <path>`);
    local = hits[0];
  }

  const { id, hash } = reviewId(host.host, ref.ref.owner, ref.ref.repo, ref.ref.number, s.headSha);
  const now = new Date();
  const previous = loadInvestigation(id);
  const resumed = resumable(previous) && previous.kind === 'review' && !!previous.review;
  if (resumed && path.resolve(previous.review!.localRepo) !== path.resolve(local)) {
    return fail(2, `this review was started with the repository ${previous.review!.localRepo}; a review keeps the repository it started with. Leave --repo out, or give that path`);
  }
  const work = ensureWorkDir(id);
  if (!work.ok) return fail(1, work.message);

  // The user's checkout is recorded before anything is fetched, and never re-recorded on a resume.
  const repos: ScopeRepo[] = resumed ? previous.repos : [recordRepo(local, now)];

  // The ticket: the key the pull request names, read with the GET of `investigate start --jira` when Jira is set up.
  const notes: string[] = [];
  const tk = reviewTicket(p, s.title, s.head, s.body);
  if (!tk.ok) return usage(tk.message);
  const ticketKey = tk.key;
  let jira: InvestigationJira | undefined;
  let ticketText = '';
  const jcfg = loadConfig()?.jira;
  if (ticketKey && jcfg?.baseUrl) {
    const known = await knownFieldsFor(ticketKey, jcfg);
    const got = known.ok ? await fetchJiraTicket(ticketKey, jcfg, process.env, known.known) : known;
    if (got.ok && 'text' in got) {
      ticketText = cleanText(got.text);
      jira = { key: got.key, type: got.meta.type, status: got.meta.status, ...(got.meta.epic ? { epic: got.meta.epic.key } : {}) };
    } else if (!got.ok) notes.push(ticketNote(ticketKey, tk.how, 'pull request', redactText(got.message).split('\n')[0].slice(0, 200)));
  } else if (ticketKey) notes.push(ticketNote(ticketKey, tk.how, 'pull request', null));

  // The head commit and its worktree.
  const name = path.basename(local);
  let worktree: ScopeRepo | null = null;
  let failure: string | undefined;
  const head = ensureHeadCommit(local, ref.ref.number, s.headSha);
  if (!head.ok) failure = head.message;
  else {
    const wt = addWorktree(id, local, s.headSha, name);
    if (wt.ok) worktree = resumed && previous.review!.worktree && !wt.added ? previous.review!.worktree : wt.worktree;
    else failure = wt.message;
  }

  const facts: ReviewFacts = {
    host: host.host,
    owner: ref.ref.owner,
    repo: ref.ref.repo,
    number: ref.ref.number,
    url: s.url,
    baseSha: s.baseSha,
    headSha: s.headSha,
    baseRef: s.base,
    headRef: s.head,
    files: cls.files,
    filesTruncated: fr.truncated,
    sensitive: cls.sensitive,
    installRisk: cls.installRisk,
    ...(ticketKey ? { ticketKey } : {}),
    ...(ticketKey && tk.how ? { ticketHow: tk.how } : {}),
    quick,
    localRepo: local,
    worktree,
  };
  const question = `Peer review of pull request ${ref.ref.owner}/${ref.ref.repo}#${ref.ref.number} on ${host.host} at ${s.headSha}.`;
  const inv: Investigation = {
    version: 1,
    id,
    title: `Review of ${ref.ref.owner}/${ref.ref.repo}#${ref.ref.number}`,
    question,
    questionHash: hash,
    source: 'pr',
    kind: 'review',
    review: facts,
    ...(jira ? { jira } : {}),
    spike: false,
    repos,
    startedAt: resumed ? previous.startedAt : now.toISOString(),
    status: 'open',
  };
  // A finished review started again begins afresh: the earlier reading was of the earlier report.
  if (previous && !resumed) fs.rmSync(verdictsPath(id), { force: true });
  try {
    saveInvestigation(inv);
    setCurrentInvestigation(id);
  } catch (e) {
    return fail(1, `Could not save the review record: ${(e as Error).message}`);
  }
  try {
    writeTextAtomic(pullRequestPath(id), pullRequestText(s, cls.files, fr.truncated));
    // the ticket as Jira returned it (data, not instructions); without one, the review's own one-line subject
    writeTextAtomic(questionPath(id), (ticketText || question) + '\n');
  } catch {
    /* the record holds the facts either way */
  }
  instrument({ event: 'investigate.start', ids: { investigation: id, source: 'pr' }, counts: { repos: repos.length, resumed: resumed ? 1 : 0, added: 0, spike: 0, files: cls.files.length, sensitive: cls.sensitive.length, quick: quick ? 1 : 0, ticket: jira ? 1 : 0, worktree: worktree ? 1 : 0 } });

  if (resumed) notes.unshift(`This review was already started (${previous.startedAt.slice(0, 16).replace('T', ' ')} UTC). The state of your checkout recorded then is kept.`);
  else if (previous) notes.unshift('This review was finished before; it starts afresh. The report in its folder is the one you wrote then.');
  if (fr.truncated) notes.push('GitHub listed more changed files than the harness read; a finding on a file that is not in the list above needs the [pre-existing] tag.');
  if (fr.skipped) notes.push(`${fr.skipped} changed file${fr.skipped === 1 ? ' has a name' : 's have names'} the harness does not cite (not a plain relative path); look at ${fr.skipped === 1 ? 'it' : 'them'} on the pull request's page.`);
  const out = { ...inv, resumed, paths: reviewPaths(id), next: 'harness investigate check' };
  if (failure) {
    const text = `${summaryLines(inv).slice(0, 2).join('\n')}\n\n${failure}\n\nThe review record is kept; nothing else was done. Your checkout was not changed.\n`;
    if (json) process.stdout.write(JSON.stringify({ ...out, ok: false, exitCode: 1, message: failure }, null, 2) + '\n');
    else process.stderr.write(text);
    return 1;
  }
  say(json, out, reviewPlaybook(inv, notes.join('\n') || undefined));
  return 0;
}

// ---------------------------------------------------------------------------
// start --branch: a review of a local branch that is not a pull request
// ---------------------------------------------------------------------------

/**
 * The same review as `start --pr`, of a branch in the local repository: its commits since the base branch, read in a
 * detached worktree of its head commit. Nothing is read from GitHub, no token is needed, and nothing can be posted:
 * `finish` writes the review for the user to read. Uncommitted changes are not part of it.
 */
async function startLocalReview(p: ReturnType<typeof parseArgv>, json: boolean): Promise<number> {
  const fail = (code: number, message: string): number => {
    if (json) process.stdout.write(JSON.stringify({ ok: false, exitCode: code, message }, null, 2) + '\n');
    else process.stderr.write(`investigate: ${message}\n`);
    return code;
  };
  const branchFlag = flagStr(p, 'branch');
  if (!branchFlag) return usage('--branch takes the name of a local branch, or . for the one checked out, for example: harness investigate start --branch .');
  const quick = flagBool(p, 'quick');
  const repoFlags = flagValues(p, 'repo');
  if (repoFlags.length > 1) return usage('a review is of one repository: pass one --repo <path>');
  let local: string | undefined;
  if (repoFlags.length) {
    const hit = repoRootOf(repoFlags[0]);
    if (!hit.ok) return usage(`--repo ${hit.message}`);
    local = hit.root;
  } else {
    const here = repoRootOf(process.cwd());
    const roots = defaultRepoRoots();
    if (here.ok) local = here.root;
    else if (roots.length === 1) local = roots[0];
    else return fail(2, roots.length ? `say which repository the branch is in with --repo <path> (${roots.join(', ')})` : 'run the command inside the repository the branch is in, or name it with --repo <path>');
  }
  const read = readLocalBranch(local, branchFlag, flagStr(p, 'base'));
  if (!read.ok) return fail(2, read.message);
  const l = read.local;
  const cls = classifyFiles(l.files);
  const name = path.basename(local);

  const { id, hash } = reviewId('local', '', `${name}:${l.branch}`, 0, `${l.baseSha}..${l.headSha}`);
  const now = new Date();
  const previous = loadInvestigation(id);
  const resumed = resumable(previous) && previous.kind === 'review' && !!previous.review;
  if (resumed && path.resolve(previous.review!.localRepo) !== path.resolve(local)) return fail(2, `this review was started with the repository ${previous.review!.localRepo}; a review keeps the repository it started with`);
  const work = ensureWorkDir(id);
  if (!work.ok) return fail(1, work.message);
  const repos: ScopeRepo[] = resumed ? previous.repos : [recordRepo(local, now)];

  const notes: string[] = [];
  const tk = reviewTicket(p, l.branch, l.branch, `${l.commits.join('\n')}\n${l.messages}`);
  if (!tk.ok) return usage(tk.message);
  const ticketKey = tk.key;
  let jira: InvestigationJira | undefined;
  let ticketText = '';
  const jcfg = loadConfig()?.jira;
  if (ticketKey && jcfg?.baseUrl) {
    const known = await knownFieldsFor(ticketKey, jcfg);
    const got = known.ok ? await fetchJiraTicket(ticketKey, jcfg, process.env, known.known) : known;
    if (got.ok && 'text' in got) {
      ticketText = cleanText(got.text);
      jira = { key: got.key, type: got.meta.type, status: got.meta.status, ...(got.meta.epic ? { epic: got.meta.epic.key } : {}) };
    } else if (!got.ok) notes.push(ticketNote(ticketKey, tk.how, 'branch', redactText(got.message).split('\n')[0].slice(0, 200)));
  } else if (ticketKey) notes.push(ticketNote(ticketKey, tk.how, 'branch', null));
  if (l.uncommitted) notes.push(`The checkout has ${l.uncommitted} change${l.uncommitted === 1 ? '' : 's'} that ${l.uncommitted === 1 ? 'is' : 'are'} not committed: a review reads commits, so ${l.uncommitted === 1 ? 'it is' : 'they are'} NOT part of this review. Tell the user; after a commit, start the review again.`);

  let worktree: ScopeRepo | null = null;
  let failure: string | undefined;
  const wt = addWorktree(id, local, l.headSha, name);
  if (wt.ok) worktree = resumed && previous.review!.worktree && !wt.added ? previous.review!.worktree : wt.worktree;
  else failure = wt.message;

  const facts: ReviewFacts = {
    host: 'local',
    owner: '',
    repo: name,
    number: 0,
    url: '',
    baseSha: l.baseSha,
    headSha: l.headSha,
    baseRef: l.baseRef,
    headRef: l.branch,
    files: cls.files,
    filesTruncated: l.truncated,
    sensitive: cls.sensitive,
    installRisk: cls.installRisk,
    ...(ticketKey ? { ticketKey } : {}),
    ...(ticketKey && tk.how ? { ticketHow: tk.how } : {}),
    quick,
    localRepo: local,
    worktree,
    local: true,
  };
  const question = `Review of the local branch ${l.branch} of ${name} at ${l.headSha}, compared with ${l.baseRef}.`;
  const inv: Investigation = {
    version: 1,
    id,
    title: `Review of branch ${l.branch} (${name})`,
    question,
    questionHash: hash,
    source: 'branch',
    kind: 'review',
    review: facts,
    ...(jira ? { jira } : {}),
    spike: false,
    repos,
    startedAt: resumed ? previous.startedAt : now.toISOString(),
    status: 'open',
  };
  if (previous && !resumed) fs.rmSync(verdictsPath(id), { force: true });
  try {
    saveInvestigation(inv);
    setCurrentInvestigation(id);
  } catch (e) {
    return fail(1, `Could not save the review record: ${(e as Error).message}`);
  }
  try {
    writeTextAtomic(pullRequestPath(id), localBranchText(name, l, cls.files, cleanText));
    writeTextAtomic(questionPath(id), (ticketText || question) + '\n');
  } catch {
    /* the record holds the facts either way */
  }
  instrument({ event: 'investigate.start', ids: { investigation: id, source: 'branch' }, counts: { repos: repos.length, resumed: resumed ? 1 : 0, added: 0, spike: 0, files: cls.files.length, sensitive: cls.sensitive.length, quick: quick ? 1 : 0, ticket: jira ? 1 : 0, worktree: worktree ? 1 : 0 } });

  if (resumed) notes.unshift(`This review was already started (${previous.startedAt.slice(0, 16).replace('T', ' ')} UTC). The state of your checkout recorded then is kept.`);
  else if (previous) notes.unshift('This review was finished before; it starts afresh. The report in its folder is the one you wrote then.');
  if (l.truncated) notes.push('The branch changes more files than the harness read; a finding on a file that is not in the list above needs the [pre-existing] tag.');
  if (l.skipped) notes.push(`${l.skipped} changed file${l.skipped === 1 ? ' has a name' : 's have names'} the harness does not cite (not a plain relative path); read ${l.skipped === 1 ? 'it' : 'them'} with git diff.`);
  const out = { ...inv, resumed, paths: reviewPaths(id), next: 'harness investigate check' };
  if (failure) {
    const text = `${summaryLines(inv).slice(0, 2).join('\n')}\n\n${failure}\n\nThe review record is kept; nothing else was done. Your checkout was not changed.\n`;
    if (json) process.stdout.write(JSON.stringify({ ...out, ok: false, exitCode: 1, message: failure }, null, 2) + '\n');
    else process.stderr.write(text);
    return 1;
  }
  say(json, out, reviewPlaybook(inv, notes.join('\n') || undefined));
  return 0;
}

// ---------------------------------------------------------------------------
// start --replies: the replies to the comments on the user's own pull request
// ---------------------------------------------------------------------------

/** The fields of a round's JSON that are data from GitHub, written by other people (as `harness github status --json` names its own). */
const REPLIES_UNTRUSTED = ['replies.threads[].excerpt', 'replies.threads[].from', 'replies.threads[].path', 'replies.headRef', 'replies.baseRef', 'replies.author', 'replies.tokenLogin'];

function repliesPaths(id: string) {
  return { report: reportPath(id), scratch: scratchDir(id), threads: threadsPath(id), verdictsDraft: readerDraftPath(id), replies: repliesMdPath(id) };
}

/**
 * Read the threads of the user's own pull request and start a round of replies. The checkout must hold the pull
 * request's head commit; it is recorded, and it is where a change a comment asks for is made. Nothing is fetched,
 * switched or posted.
 */
async function startReplies(p: ReturnType<typeof parseArgv>, json: boolean): Promise<number> {
  const fail = (code: number, message: string): number => {
    if (json) process.stdout.write(JSON.stringify({ ok: false, exitCode: code, message }, null, 2) + '\n');
    else process.stderr.write(`investigate: ${message}\n`);
    return code;
  };
  // the hook's note of this very call (who starts the round) is taken now, whatever follows: a note is for one call
  const starter = takeCall('', 'start');
  const url = flagStr(p, 'replies');
  if (!url) return usage('--replies takes the address of your own pull request, for example: harness investigate start --replies https://github.com/acme/app/pull/7');
  if (p.flags.quick !== undefined) return usage('--quick belongs to a review; a round of replies has no quick form');
  const hostR = configuredGithubHost();
  if (!hostR.ok) return fail(2, hostR.message);
  const host = hostR.host;
  const ref = parseGithubPrUrl(url, host);
  if (!ref.ok) return fail(2, ref.message);
  const repoFlags = flagValues(p, 'repo');
  if (repoFlags.length > 1) return usage('the replies are about one repository: pass one --repo <path> (your checkout of the pull request\'s branch)');
  let named: string | undefined;
  if (repoFlags.length) {
    const hit = repoRootOf(repoFlags[0]);
    if (!hit.ok) return usage(`--repo ${hit.message}`);
    named = hit.root;
  }
  const tok = resolveGithubToken(host);
  if (!tok) return fail(2, `no GitHub token for ${host.host}. The user runs \`harness github token set\` in a terminal (it asks for the token without showing it and keeps it where only the harness reads it); an agent cannot run that command`);

  const st = await readPrStatus(host, tok.token, ref.ref, { comments: false });
  if (!st.ok) return fail(1, st.message);
  const s = st.status;
  const subject = `pull request ${ref.ref.owner}/${ref.ref.repo}#${ref.ref.number}`;
  if (s.state !== 'open') return fail(1, `${subject} is ${s.state}: its comments are not answered with this command. For a question about code that is already merged, use: harness investigate start --question "<what you need to find out>"`);
  if (!s.headSha) return fail(1, 'GitHub sent no head commit for this pull request. Try again in a moment.');

  // Whose pull request it is: the replies are drafted in its author's name, so GitHub is asked whose token this is.
  const saidMine = flagBool(p, 'mine');
  const who = await githubGet(host, tok.token, '/user', "the token's login");
  const rawLogin = who.ok ? (who.data as { login?: unknown } | null)?.login : undefined;
  const tokenLogin = typeof rawLogin === 'string' ? cleanLine(rawLogin, 60) : '';
  let mine: 'same' | 'said' | 'unknown' = saidMine ? 'said' : 'unknown';
  if (tokenLogin && s.author) {
    if (tokenLogin.toLowerCase() === s.author.trim().toLowerCase()) mine = 'same';
    else if (!saidMine) {
      return fail(
        2,
        `${subject} was opened by ${shownLogin(s.author)}, and the GitHub token on this machine belongs to ${shownLogin(tokenLogin)}. \`--replies\` drafts replies in the author's name: it is for your own pull request. To review somebody else's pull request: harness investigate start --pr ${s.url}\nIf this pull request is the user's own under another login (a tool opened it for them, or the token is another account of theirs), the user says so, and the same command is run with --mine added. Never add it on your own`,
      );
    }
  }
  const authors = mine === 'said' && tokenLogin ? [s.author, tokenLogin] : [s.author];

  let local = named;
  if (!local) {
    const hits = reposWithOrigin(defaultRepoRoots(), host, ref.ref);
    if (hits.length > 1) return fail(2, `${hits.length} repositories here have ${ref.ref.owner}/${ref.ref.repo} as their origin (${hits.join(', ')}). Say which with --repo <path>`);
    if (!hits.length) return fail(2, `none of the repositories the harness knows here has ${host.web}/${ref.ref.owner}/${ref.ref.repo} as its origin. Run the command inside your clone of it, or name the clone with --repo <path>`);
    local = hits[0];
  }
  const co = checkoutState(local, s.headSha, s.head);
  if (!co.ok) return fail(2, co.message);

  const tr = await readPrThreads(host, tok.token, ref.ref, authors);
  if (!tr.ok) return fail(1, tr.message);
  const read = tr.read;
  if (!read.open) {
    const text = `Nothing waits for an answer on ${subject}: ${read.threads.length + read.notListed ? `${read.answered} thread${read.answered === 1 ? '' : 's'}, and ${read.resolved ? 'each is resolved on GitHub or has the author\'s word last' : 'the last word in each is the author\'s'}` : 'it has no comments'}.\nNo round of replies was started. For red checks: harness github status ${s.url}\n`;
    say(json, { ok: true, started: false, open: 0, answered: read.answered, resolved: read.resolved, url: s.url }, text);
    return 0;
  }

  const { id, hash } = repliesId(host.host, ref.ref.owner, ref.ref.repo, ref.ref.number, repliesKey(read));
  const now = new Date();
  const previous = loadInvestigation(id);
  const resumed = resumable(previous) && previous.kind === 'replies' && !!previous.replies;
  if (resumed && path.resolve(previous.replies!.localRepo) !== path.resolve(local)) return fail(2, `this round of replies was started with the checkout ${previous.replies!.localRepo}; it keeps the checkout it started with. Leave --repo out, or give that path`);
  const work = ensureWorkDir(id);
  if (!work.ok) return fail(1, work.message);
  const repos: ScopeRepo[] = resumed ? previous.repos : [recordRepo(local, now)];

  // The ticket the pull request is for: what a comment is weighed against.
  const notes: string[] = [];
  const tk = reviewTicket(p, s.title, s.head, s.body);
  if (!tk.ok) return usage(tk.message);
  let jira: InvestigationJira | undefined;
  let ticketText = '';
  const jcfg = loadConfig()?.jira;
  if (tk.key && jcfg?.baseUrl) {
    const known = await knownFieldsFor(tk.key, jcfg);
    const got = known.ok ? await fetchJiraTicket(tk.key, jcfg, process.env, known.known) : known;
    if (got.ok && 'text' in got) {
      ticketText = cleanText(got.text);
      jira = { key: got.key, type: got.meta.type, status: got.meta.status, ...(got.meta.epic ? { epic: got.meta.epic.key } : {}) };
    } else if (!got.ok) notes.push(`The ticket ${tk.key} could not be read from Jira (${redactText(got.message).split('\n')[0].slice(0, 200)}). Weigh the comments against what the pull request says it does, and say so under "## Not checked".`);
  } else if (tk.key) notes.push(`The pull request names the ticket ${tk.key}, and Jira is not set up on this machine: its acceptance criteria were not read. When the user gave you the ticket's text, that is the ticket. Otherwise ask the user for the criteria when a comment turns on what the ticket asks, or say so under "## Not checked".`);

  // a round keeps the thread numbers it started with: the report and the second reading name threads by them
  const before = resumed ? previous.replies!.threads : [];
  const facts: RepliesFacts = { host: host.host, owner: ref.ref.owner, repo: ref.ref.repo, number: ref.ref.number, url: s.url, headSha: s.headSha, headRef: s.head, baseRef: s.base, author: s.author, mine, ...(tokenLogin ? { tokenLogin } : {}), resolvedKnown: read.resolvedKnown, localRepo: local, threads: threadRefs(read, before), notListed: read.notListed };
  // what a send of this very round posted stays on record when the round is started again: a reply is never posted twice
  if (previous?.kind === 'replies' && previous.replies?.posted) facts.posted = previous.replies.posted;
  const edited = changedThreads(before, facts.threads);
  const added = resumed ? facts.threads.filter((t) => !before.some((b) => b.t === t.t)).map((t) => t.t) : [];
  const threadsText = threadsFileText(facts, read, now);
  facts.threadsHash = sha256(threadsText);
  const question = `Replies to the comments on pull request ${ref.ref.owner}/${ref.ref.repo}#${ref.ref.number} on ${host.host}.`;
  const inv: Investigation = {
    version: 1,
    id,
    title: `Replies for ${ref.ref.owner}/${ref.ref.repo}#${ref.ref.number}`,
    question,
    questionHash: hash,
    source: 'pr',
    kind: 'replies',
    replies: facts,
    ...(jira ? { jira } : {}),
    spike: false,
    repos,
    startedAt: resumed ? previous.startedAt : now.toISOString(),
    status: 'open',
  };
  // A finished round started again begins afresh: the earlier reading was of the earlier report.
  if (previous && !resumed) fs.rmSync(verdictsPath(id), { force: true });
  try {
    saveInvestigation(inv);
    setCurrentInvestigation(id);
  } catch (e) {
    return fail(1, `Could not save the record: ${(e as Error).message}`);
  }
  // The session that starts a round is on the writer's side of it from here on (src/investigate/who.ts). Starting a
  // round that is already open puts nobody on record: a reader in a new session may find its way in through `start`.
  if (starter && !resumed) noteWriter(id, starter, 'start');
  try {
    // a link left at the place would send the write somewhere else
    fs.rmSync(threadsPath(id), { force: true, recursive: true });
    writeTextAtomic(threadsPath(id), threadsText);
    writeTextAtomic(questionPath(id), (ticketText || question) + '\n');
  } catch (e) {
    return fail(1, `Could not write the threads file: ${(e as Error).message}`);
  }
  instrument({ event: 'investigate.start', ids: { investigation: id, source: 'replies' }, counts: { repos: repos.length, resumed: resumed ? 1 : 0, added: 0, spike: 0, threads: read.threads.length, open: read.open, ticket: jira ? 1 : 0, ahead: co.state.ahead } });

  if (resumed) notes.unshift(`This round was already started (${previous.startedAt.slice(0, 16).replace('T', ' ')} UTC): the same threads wait. ${fs.existsSync(reportPath(id)) ? 'The report in its folder is the one you were writing.' : 'No report is written yet.'}`);
  else if (previous) notes.unshift('This round was finished before; it starts afresh. The report in its folder is the one you wrote then.');
  if (edited.length) notes.push(`${edited.join(', ')}: ${edited.length === 1 ? 'the thread reads' : 'these threads read'} differently than when this round started (a comment was edited, added or removed). Read ${edited.length === 1 ? 'it' : 'them'} again in the threads file and bring ${edited.length === 1 ? 'its entry' : 'their entries'} up to date; a second reading of ${edited.length === 1 ? 'that entry' : 'those entries'} is asked for again.`);
  if (added.length) notes.push(`${added.join(', ')}: listed since this round started (${added.length === 1 ? 'it needs' : 'they need'} no entry unless the list above says so). The other threads keep their numbers.`);
  if (mine === 'said') notes.push(`This pull request was opened by ${shownLogin(s.author)}${tokenLogin ? `, and the GitHub token belongs to ${shownLogin(tokenLogin)}` : ''}: the round was started with --mine, which says it is the user's own.${tokenLogin ? ' A comment by either login counts as the author\'s.' : ''} The reply file says so at its top.`);
  else if (mine === 'unknown') notes.push(`GitHub could not be asked whose token this is (${who.ok ? 'it sent no login' : who.kind === 'http' ? `it answered ${who.status}` : 'no answer'}), so the harness did not check that this pull request is the user's own. It was opened by ${shownLogin(s.author)}; when that is not the user, stop and say so.`);
  if (!read.resolvedKnown) notes.push(`GitHub could not be asked which threads are resolved (${read.resolvedWhy ?? 'no answer'}). A thread that is resolved there and has a reviewer's word last is listed as waiting: give it a [none] entry that says so.`);
  if (co.state.ahead) notes.push(`Your checkout is ${co.state.ahead} commit${co.state.ahead === 1 ? '' : 's'} ahead of the pull request's head on GitHub (not pushed yet): the reviewers have not seen ${co.state.ahead === 1 ? 'it' : 'them'}.`);
  if (co.state.dirty) notes.push(`Your checkout has ${co.state.dirty} change${co.state.dirty === 1 ? '' : 's'} that ${co.state.dirty === 1 ? 'is' : 'are'} not committed. Leave what is not yours as it is.`);
  if (s.checks.failing) notes.push(`${s.checks.failing} check${s.checks.failing === 1 ? ' is' : 's are'} failing on the head commit: harness github status ${s.url} shows ${s.checks.failing === 1 ? 'it' : 'them'}.`);
  // what `harness gate` has to go on for a change made in this checkout
  const taskId = getCurrentTask(repoIdFor(local));
  if (taskId && loadBrief(taskId)) notes.push(`This repository has a task with a brief (${taskId}): \`harness gate\` checks a change you make here against it.`);
  else notes.push('No task with a brief is recorded for this repository, so `harness gate` has no acceptance checks to run here and will say so: that is expected, and no intake is needed for a reply. It may skip other steps as well (standards, coverage) and name a command for them: none of that is needed here. For each change, run the tests that cover it and show the command with what it printed.');
  for (const n of read.notes) notes.push(n);
  if (read.hiddenRemoved) notes.push(`Hidden characters were removed from the comments (${read.hiddenRemoved}): text someone tried to hide. Read those threads with extra care.`);
  say(json, { ...inv, resumed, paths: repliesPaths(id), untrusted: REPLIES_UNTRUSTED, next: 'harness investigate check' }, repliesPlaybook(inv, notes.join('\n') || undefined));
  return 0;
}

async function start(p: ReturnType<typeof parseArgv>, json: boolean): Promise<number> {
  const jiraKey = flagStr(p, 'jira');
  const questionFlag = flagStr(p, 'question');
  const fromFlag = flagStr(p, 'from');
  const all = ['jira', 'question', 'from', 'pr', 'branch', 'replies'].filter((f) => p.flags[f] !== undefined);
  // a review or a round of replies may name its ticket: --pr <url> --jira <KEY>
  const review = all.filter((f) => f === 'pr' || f === 'branch' || f === 'replies').length === 1 && all.length === 2 && all.includes('jira');
  const given = review ? all.filter((f) => f !== 'jira') : all;
  if (given.length > 1) return usage(`use one of --jira <KEY>, --question "<text>", --from <file>, --pr <PR url>, --branch <name>, --replies <PR url>, not ${given.map((g) => `--${g}`).join(' and ')}`);
  if (given[0] === 'pr') return startReview(p, json);
  if (given[0] === 'branch') return startLocalReview(p, json);
  if (given[0] === 'replies') return startReplies(p, json);
  if (p.flags.quick !== undefined) return usage('--quick belongs to a review: harness investigate start --pr <PR url> --quick');
  if (p.flags.base !== undefined) return usage('--base belongs to a review of a local branch: harness investigate start --branch <name> --base <branch>');
  if (!given.length) {
    process.stderr.write(
      [
        'investigate: say what to investigate, one of:',
        '  harness investigate start --jira <KEY>           a Jira issue (a Spike, or any ticket that asks a question)',
        '  harness investigate start --question "<text>"    a question in plain words',
        `  harness investigate start --from <file>          a longer question saved in a file, for example ${path.join(inboxHome(), 'question.txt')}`,
        '  harness investigate start --pr <PR url>          a peer review of a pull request (add --quick only when the user asks for a quick one;',
        '                                                   --jira <KEY> names its ticket when the pull request does not)',
        '  harness investigate start --branch <name|.>      a review of a local branch before it is put up (. is the branch checked out)',
        '  harness investigate start --replies <PR url>     the replies to the comments on your own pull request (it checks each comment first)',
        'A question with a backtick or a $ in it goes in a file: the guard refuses a harness command with a word the shell could compute.',
        'Add --repo <path> for each repository to read (default: the repositories of this workspace).',
        '',
      ].join('\n'),
    );
    return 2;
  }
  let text: string;
  let source: Investigation['source'];
  let jira: InvestigationJira | undefined;
  let jiraTitle = '';
  if (given[0] === 'jira') {
    if (!jiraKey) return usage('--jira takes an issue key, for example: harness investigate start --jira SHOP-140');
    // Machine config only: a repository's own config must not be able to point the token at another host.
    const jcfg = loadConfig()?.jira;
    const known = await knownFieldsFor(jiraKey, jcfg);
    if (!known.ok) {
      process.stderr.write(`${known.message}\n`);
      return known.exit;
    }
    const got = await fetchJiraTicket(jiraKey, jcfg, process.env, known.known);
    if (!got.ok) {
      process.stderr.write(`${got.message}\n`);
      return got.exit;
    }
    text = got.text;
    source = 'jira';
    jiraTitle = cleanText(got.text.split('\n')[0].replace(/^h1\.\s*/, '')).replace(/\s+/g, ' ').slice(0, 160);
    jira = { key: got.key, type: got.meta.type, status: got.meta.status, ...(got.meta.epic ? { epic: got.meta.epic.key } : {}) };
  } else if (given[0] === 'question') {
    if (!questionFlag) return usage('--question takes the question in quotes');
    text = questionFlag;
    source = 'question';
  } else {
    if (!fromFlag) return usage('--from takes a file that holds the question');
    const r = readFieldFile(fromFlag, '--from');
    if ('error' in r) return usage(r.error);
    text = r.text;
    source = 'file';
  }
  const question = cleanText(text);
  if (!question) return usage('the question is empty; say what you need to find out');

  const named: string[] = [];
  for (const r of flagValues(p, 'repo')) {
    const hit = repoRootOf(r);
    if (!hit.ok) return usage(`--repo ${hit.message}`);
    if (!named.includes(hit.root)) named.push(hit.root);
  }

  const { id, hash } = investigationId(question);
  const now = new Date();
  const previous = loadInvestigation(id);
  // open, or closed with `investigate close`: the state recorded at the first start is kept either way
  const resumed = resumable(previous);
  let repos: ScopeRepo[];
  let added: ScopeRepo[] = [];
  if (resumed) {
    // The state recorded at the first start is kept: a later start never re-records a repository in scope.
    const have = new Set(previous.repos.map((r) => path.resolve(r.path)));
    added = named.filter((r) => !have.has(r)).map((r) => recordRepo(r, now));
    repos = [...previous.repos, ...added];
  } else repos = (named.length ? named : defaultRepoRoots()).map((r) => recordRepo(r, now));

  const work = ensureWorkDir(id);
  if (!work.ok) {
    process.stderr.write(`${work.message}\n`);
    return 1;
  }
  const inv: Investigation = {
    version: 1,
    id,
    title: resumed ? previous.title : jiraTitle || titleOf(question),
    question,
    questionHash: hash,
    source,
    ...(jira ? { jira } : {}),
    spike: isInvestigationType(jira?.type),
    repos,
    startedAt: resumed ? previous.startedAt : now.toISOString(),
    status: 'open',
  };
  // A finished investigation started again begins afresh: the earlier reading was of the earlier state.
  if (previous && !resumed) fs.rmSync(verdictsPath(id), { force: true });
  try {
    saveInvestigation(inv);
    setCurrentInvestigation(id);
  } catch (e) {
    process.stderr.write(`Could not save the investigation record: ${(e as Error).message}\n`);
    return 1;
  }
  try {
    writeTextAtomic(questionPath(id), question + '\n');
  } catch {
    /* the record holds the question either way */
  }
  instrument({ event: 'investigate.start', ids: { investigation: id, source }, counts: { repos: repos.length, resumed: resumed ? 1 : 0, added: added.length, spike: inv.spike ? 1 : 0 } });

  const notes: string[] = [];
  if (resumed) notes.push(`This investigation was already started (${previous.startedAt.slice(0, 16).replace('T', ' ')} UTC). The repository state recorded then is kept${added.length ? `; added to the scope now: ${added.map((r) => r.name).join(', ')}` : ''}.`);
  else if (previous) notes.push('This investigation was finished before; it starts afresh, and the repositories are recorded as they are now.');
  const other = jira ? listInvestigations().find((x) => x.id !== id && x.status === 'open' && x.jira?.key === jira.key) : undefined;
  if (other) notes.push(`An earlier investigation of ${jira?.key} is still open (${other.id}); this one starts from the ticket as it reads now.`);
  say(json, { ...inv, resumed, paths: paths(id), next: 'harness investigate check' }, playbook(inv, notes.join('\n') || undefined));
  return 0;
}

function checkJson(inv: Investigation, res: CheckResult): Record<string, unknown> {
  const review = res.review ? { review: { proposedVerdict: res.review.verdict, commentsOnChangedLines: res.review.inline, preExisting: res.review.preExisting, byClass: res.review.byClass, quick: !!inv.review?.quick } } : {};
  const replies = res.replies ? { replies: { threads: res.replies.threads, byKind: res.replies.byKind, afterPush: res.replies.entries.filter((e) => e.kind === 'changed' && e.unpushed).map((e) => e.thread) } } : {};
  return { id: inv.id, ok: res.ok, report: res.reportPath, problems: res.problems, notes: res.notes, counts: res.counts, inconclusive: res.inconclusive, secondReading: { reader: res.reader, held: res.held, downgraded: res.downgraded, removed: res.removed }, ...review, ...replies };
}

function logCheck(event: string, inv: Investigation, res: CheckResult): void {
  instrument({ event, ids: { investigation: inv.id, outcome: res.ok ? 'pass' : 'fail' }, counts: { problems: res.problems.length, findings: res.counts.findings, citations: res.counts.citations, commands: res.counts.commands, inconclusive: res.inconclusive ? 1 : 0 } });
}

function check(inv: Investigation, json: boolean): number {
  const res = checkInvestigation(inv);
  logCheck('investigate.check', inv, res);
  say(json, checkJson(inv, res), renderCheck(inv, res));
  return res.ok ? 0 : 1;
}

/**
 * What `verify --run` passes through `verify`: first to get the reader's text for a session the harness starts (`text`
 * unset: the print is made and handed back in `prompt`, `print`, `toRead`, `reportHash`; `nothing` when there is
 * nothing to read), then to hand that session's verdicts over (`text` set, `by` the session).
 */
interface Launch {
  /** Called once the print is known: what a reader that cannot run git is given (written then), or nothing. */
  material?: (print: string, reportHash: string, cited: string[]) => LaunchedText | undefined;
  text?: string;
  by?: Caller;
  prompt?: string;
  print?: string;
  toRead?: number;
  reportHash?: string;
  nothing?: boolean;
}

function verify(inv: Investigation, p: ReturnType<typeof parseArgv>, json: boolean, launch?: Launch): number {
  if (inv.kind === 'review' && inv.review?.quick) {
    if (launch) launch.nothing = true;
    say(json, { id: inv.id, findings: [], quick: true, next: `harness investigate finish ${inv.id}` }, `Review ${inv.id} is a quick review: it has no second reading (for one, do the full review: ${restartLine(inv.review)}).\n\nNext: harness investigate finish ${inv.id}\n`);
    return 0;
  }
  const from = launch ? undefined : p.flags.from === undefined ? undefined : flagStr(p, 'from') || readerDraftPath(inv.id);
  const handing = from !== undefined || launch?.text !== undefined;
  // A hand-over of a round of replies: the hook's note of this very call (who hands the verdicts over) is taken now,
  // whatever follows. A note is for one call: one left behind would speak for the next call. Verdicts of a reader the
  // harness started are that session's.
  const caller = launch?.text !== undefined ? launch.by ?? null : from !== undefined && isReplies(inv) ? takeCall(inv.id, 'handover') : null;
  // A reading starts from a report that passes on its own: the reader should not read a moving target.
  const res = checkInvestigation(inv, { verdicts: false });
  if (!res.ok || !res.parsed) {
    say(json, { ...checkJson(inv, res), accepted: false }, `The report does not pass the check yet, so there is nothing stable to read a second time.\n\n${renderCheck(inv, res)}`);
    return 1;
  }
  // what an earlier reading settled is not read again: a finding that held with nothing to change and is here unchanged
  const citedOf = new Map((res.replies?.entries ?? []).map((e) => [e.n, e.files]));
  const restsOn = (f: { n: number; reply?: { thread: string | null } }): Record<string, string> => entryHashes(inv, citedOf.get(f.n) ?? [], f.reply?.thread ?? null);
  const earlier = loadVerdicts(inv.id);
  const settled = settledVerdicts(res.parsed.findings, earlier, isReplies(inv) ? replyReadingChecks(inv, (f) => citedOf.get(f.n) ?? [], earlier) : {});
  const item = isReplies(inv) ? 'entry' : 'finding';
  // a round of replies: the prints of the reader's text the harness still has, and the checkout the replies are about
  const snaps: PromptSnaps = (() => {
    const got = isReplies(inv) ? readJsonOr<PromptSnaps | null>(promptSnapPath(inv.id), null) : null;
    return got && got.version === 2 && got.prints && typeof got.prints === 'object' && Array.isArray(got.order) ? got : { version: 2, prints: {}, order: [] };
  })();
  const checkout = isReplies(inv) ? inv.repos[0]?.path ?? inv.replies.localRepo : '';
  if (!handing) {
    if (launch && (!res.parsed.findings.length || settled.size === res.parsed.findings.length)) launch.nothing = true;
    if (res.parsed.findings.length && settled.size === res.parsed.findings.length) {
      const n = settled.size;
      say(json, { id: inv.id, findings: [], settled: n, next: `harness investigate finish ${inv.id}` }, `${kindWord(inv)} ${inv.id}: ${n === 1 ? `the ${item} was` : `all ${n} ${isReplies(inv) ? 'entries' : 'findings'} were`} read a second time, ${n === 1 ? 'holds and is' : 'hold and are'} unchanged since. There is nothing to read again.\n\nNext: harness investigate check ${inv.id}, then: harness investigate finish ${inv.id}\n`);
      return 0;
    }
    if (!res.parsed.findings.length) {
      say(json, { id: inv.id, findings: [], next: `harness investigate finish ${inv.id}` }, `${kindWord(inv)} ${inv.id} has no findings to read a second time (${inv.kind === 'review' ? 'the review found none' : inv.kind === 'replies' ? 'the report has no entry' : 'the short answer is inconclusive'}).\n\nNext: harness investigate finish ${inv.id}\n`);
      return 0;
    }
    const posted = (res.review?.findings ?? []).map((f) => ({ n: f.n, path: f.path, from: f.from, to: f.to, body: !f.inline, lineText: f.lineText }));
    const toRead = res.parsed.findings.filter((f) => !settled.has(f.id));
    // What each entry rests on as the reader is given it, and the checkout as it is now, under a name the text carries
    // and the reader hands back: a verdict is bound to the print it was given for, not to what stands there at the
    // hand-over and not to a later print.
    let print = '';
    if (isReplies(inv)) {
      const entries = Object.fromEntries(toRead.map((f) => [f.full, restsOn(f)]));
      const tree = treeState(checkout, inv.replies.headSha);
      const name = sha256(JSON.stringify([entries, tree?.base ?? null, tree?.digest ?? null])).slice(0, 10);
      try {
        snaps.prints[name] = { at: new Date().toISOString(), entries, tree };
        snaps.order = [...snaps.order.filter((x) => x !== name), name].slice(-MAX_PRINTS);
        for (const k of Object.keys(snaps.prints)) if (!snaps.order.includes(k)) delete snaps.prints[k];
        writeJson(promptSnapPath(inv.id), snaps);
        print = name;
      } catch {
        /* the hand-over then takes the state it finds */
      }
    }
    // a reader the harness starts gets the text with its own ending, and what it needs to read without git
    const material = launch ? launch.material?.(print, res.reportHash ?? '', [...new Set(toRead.flatMap((f) => citedOf.get(f.n) ?? []))]) ?? {} : undefined;
    const prompt = verifyPrompt(inv, res.parsed, posted, settled, print, material);
    instrument({ event: 'investigate.verify', ids: { investigation: inv.id, step: launch ? 'launch' : 'prompt' }, counts: { findings: toRead.length, settled: settled.size } });
    if (launch) {
      launch.prompt = prompt;
      launch.print = print;
      launch.toRead = toRead.length;
      launch.reportHash = res.reportHash ?? '';
      return 0;
    }
    say(json, { id: inv.id, prompt, ...(print ? { print } : {}), findings: toRead.map((f) => ({ n: f.n, id: f.id, label: f.level ? labelOf(f.level) : null, claim: f.claim })), settled: settled.size, verdictsFile: readerDraftPath(inv.id) }, prompt);
    return 0;
  }
  const file = launch?.text !== undefined ? { text: launch.text } : readFieldFile(from as string, '--from');
  if ('error' in file) return usage(file.error);
  const refuse = (problems: string[], code?: string): number => {
    instrument({ event: 'investigate.verify', ids: { investigation: inv.id, step: 'refused' }, counts: { problems: problems.length } });
    say(json, { id: inv.id, accepted: false, problems, ...(code ? { code } : {}), ...(launch ? { launched: true } : {}) }, launch ? `The reader's verdicts were not accepted (${problems.length} problem${problems.length === 1 ? '' : 's'}):\n${problems.map((x, i) => `${i + 1}. ${x}`).join('\n')}\n\nNothing was recorded. Next: start the reader again: harness investigate verify ${inv.id} --run\n` : `The verdicts were not accepted (${problems.length} problem${problems.length === 1 ? '' : 's'}):\n${problems.map((x, i) => `${i + 1}. ${x}`).join('\n')}\n\nNext: ${code === 'reader-self' ? `give the text of \`harness investigate verify ${inv.id}\` to a reader that did not write the replies` : `fix the file, then run: harness investigate verify ${inv.id} --from "${from}"`}\n`);
    return 1;
  };
  // A round of replies is posted in the user's name: the session that wrote the replies does not hand over their
  // second reading unseen. Who makes this call is known when the hook saw it (src/investigate/who.ts).
  const sameSession = !launch && flagBool(p, 'same-session');
  const byWriter = !launch && !!caller && isWriter(inv.id, caller);
  if (isReplies(inv) && byWriter && !sameSession) {
    return refuse(
      [
        `These verdicts were handed over by the session that wrote the replies. What is posted in the user's name is read first by someone who did not write it: have the harness start that reader (\`harness investigate verify ${inv.id} --run\`), or give the text that \`harness investigate verify ${inv.id}\` prints to a subagent, or run that command in a new session, and that reader hands its verdicts over. Nothing was recorded. Only when no other reader can be had (no subagent, no second session), or when a subagent did read them and this agent's hooks cannot tell a subagent from its session: run this command again with --same-session added; the reply file then says at its top that the harness could not tell the reader from the writer.`,
      ],
      'reader-self',
    );
  }
  const acc = acceptVerdicts(inv, file.text, res.parsed, res.reportHash ?? '', new Date(), settled, earlier, isReplies(inv) ? snaps.order : undefined);
  if (!acc.ok) return refuse(acc.problems);
  // a reply is judged against the code as the reader was given it: the verdict keeps a hash of each file its entry
  // cites, the print it was given for (with the state of the checkout then), and who handed it over
  if (isReplies(inv) && res.replies) {
    const shown = acc.print ? snaps.prints[acc.print] : null;
    const tree: TreeState | null = shown ? shown.tree : null;
    const name = acc.print ?? '';
    // The reader read the code while it was as the print recorded it, or the reading cannot be told from a reading of
    // other code: a file git tracks that reads differently now than at the print (changed back afterwards or not).
    const during = shown?.tree ? treeChanges(checkout, shown.tree, { trackedOnly: true }) : [];
    if (during === null || during.length) {
      const names = (during ?? []).slice(0, 6).map((x) => `\`${x}\``).join(', ');
      return refuse([
        during === null
          ? `The checkout could not be compared with its state when this text was printed (git did not list it): ${checkout}. Nothing was recorded. When \`git status\` works there again, hand the verdicts over again.`
          : `The code is not what it was when this text was printed ("print": "${acc.print}"): ${names}${during.length > 6 ? ` and ${during.length - 6} more` : ''}. A reading of it cannot be told from a reading of the code as printed, so nothing was recorded. If a run of your own changed the file (a test that rewrites it), put it back (git checkout -- <path>) and hand over again. Otherwise print the text again and read what it lists: harness investigate verify ${inv.id}`,
      ]);
    }
    const notShown: string[] = [];
    // The one who hands over says it is on the writer's side, or that it cannot be told from it: taken at its word,
    // whoever the hook saw, and on record as that from here on.
    const self = sameSession;
    if (self && caller) noteWriter(inv.id, caller, 'same-session');
    for (const v of acc.file.verdicts) {
      const f = res.parsed.findings.find((x) => x.id === v.id);
      if (!f) continue;
      // a verdict an earlier reading settled keeps what it rested on then, and who handed it over
      if (settled.get(v.id) === v) {
        if (!v.files) v.files = restsOn(f);
        continue;
      }
      // an entry an earlier reading settled is not listed in a later print: a verdict handed over for it all the same
      // is taken against what the entry rests on now (unchanged since that reading, or it would not be settled)
      if (shown && !shown.entries[f.full] && !settled.has(v.id)) {
        notShown.push(`${entryWhere(f).replace(/ \(line \d+\)$/, '')} (id ${f.id}): its label or its tag is not the one in the print you read ("print": "${acc.print}"), or that print did not list it. Print the text again and read what it lists: harness investigate verify ${inv.id}`);
        continue;
      }
      // what the entry cites reads as in the print, or the reading cannot be told from a reading of something else
      // (a file git does not track is not in the comparison above)
      const then = shown?.entries[f.full];
      const now = restsOn(f);
      const moved = then ? [...new Set([...Object.keys(then), ...Object.keys(now)])].filter((k) => then[k] !== now[k]) : [];
      if (moved.length) {
        notShown.push(`${entryWhere(f).replace(/ \(line \d+\)$/, '')} (id ${f.id}): what it cites reads differently now than in the print you read ("print": "${acc.print}"). Print the text again and read what it lists: harness investigate verify ${inv.id}`);
        continue;
      }
      v.files = then ?? now;
      v.print = name;
      if (caller) v.by = caller;
      if (self) v.self = true;
      if (launch) v.launched = true;
    }
    if (notShown.length) return refuse(notShown);
    const trees: Record<string, TreeState> = {};
    for (const v of acc.file.verdicts) {
      const t = v.print ? (v.print === name ? tree : earlier?.trees?.[v.print]) : null;
      if (v.print && t) trees[v.print] = t;
    }
    if (Object.keys(trees).length) acc.file.trees = trees;
  }
  // the other kinds: a verdict of a reader the harness started says so (one an earlier reading settled keeps its own)
  if (launch && !isReplies(inv)) for (const v of acc.file.verdicts) if (settled.get(v.id) !== v) v.launched = true;
  saveVerdicts(acc.file);
  const n = (v: string) => acc.file.verdicts.filter((x) => x.verdict === v).length;
  instrument({ event: 'investigate.verify', ids: { investigation: inv.id, step: 'accepted' }, counts: { holds: n('holds'), notHolds: n('does not hold'), cannotTell: n('cannot tell') } });
  const L = [`Recorded the second reading of ${inv.id}: holds ${n('holds')}, does not hold ${n('does not hold')}, cannot tell ${n('cannot tell')}.${acc.kept ? ` (${acc.kept} of these ${acc.kept === 1 ? 'was' : 'were'} read before and ${acc.kept === 1 ? 'keeps its' : 'keep their'} verdict.)` : ''}`];
  const byId = new Map(res.parsed.findings.map((f) => [f.id, f]));
  // a finding by its number; an entry of a round of replies by its thread
  const name = (id: string): string => {
    const f = byId.get(id);
    return isReplies(inv) && f ? entryWhere(f).replace(/ \(line \d+\)$/, '') : `Finding ${f?.n}`;
  };
  for (const v of acc.file.verdicts.filter((x) => x.verdict !== 'holds')) L.push(`  ${name(v.id)} ${v.verdict === 'cannot tell' ? 'cannot be told' : 'does not hold'}: ${v.why}`);
  for (const v of acc.file.verdicts.filter((x) => x.wording)) L.push(`  ${name(v.id)} may sting ${isReplies(inv) ? 'the reviewer' : 'its author'}: ${v.wording}`);
  for (const v of acc.file.verdicts.filter((x) => x.doubt)) L.push(`  ${name(v.id)} holds, with a doubt about one detail: ${v.doubt}`);
  for (const v of acc.file.verdicts.filter((x) => x.missed)) L.push(`  ${name(v.id)} holds, and leaves part of the comment without an answer: ${v.missed}`);
  for (const v of acc.file.verdicts.filter((x) => x.place)) L.push(`  Finding ${byId.get(v.id)?.n} holds, and its comment belongs on ${v.place}: ${v.why}`);
  if (acc.file.verdicts.some((x) => x.self)) L.push('  Handed over with --same-session: the reply file will say at its top that the harness could not tell the reader from the writer.');
  for (const v of acc.file.verdicts.filter((x) => x.asked === 'no' && x.verdict === 'holds')) L.push(`  ${name(v.id)}: the change it names is not the one the comment asked for: ${v.why}`);
  for (const v of acc.file.verdicts.filter((x) => x.agrees === 'wrongly' && x.verdict === 'holds')) L.push(`  ${name(v.id)} takes what the comment says about the code as true (it agrees with it, or changes code for it), and that was not found in the code as the reviewers saw it: ${v.why}`);
  if (launch) L.push('', `Next: harness investigate check ${inv.id}`);
  else L.push('', 'If you are the second reader, you are done: stop here.', `Next (the session that wrote the report): harness investigate check ${inv.id}`);
  say(json, { id: inv.id, accepted: true, verdicts: acc.file.verdicts, next: `harness investigate check ${inv.id}`, ...(launch ? { launched: true } : {}) }, L.join('\n') + '\n');
  return 0;
}

/** The agent whose command line reads: the flag, the hook's note of this call, the shell's own variables, the one agent installed. */
function readerAgentFor(flag: string | undefined, note: Caller | null): { ok: true; agent: ReaderAgent } | { ok: false; reason: string } {
  if (flag !== undefined) return isReaderAgent(flag) ? { ok: true, agent: flag } : { ok: false, reason: `--agent is one of ${READER_AGENTS.join(', ')}` };
  if (note && isReaderAgent(note.agent)) return { ok: true, agent: note.agent };
  const env = process.env;
  if (isReaderAgent(env.HARNESS_AGENT)) return { ok: true, agent: env.HARNESS_AGENT };
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return { ok: true, agent: 'claude' };
  if (env.CODEX_SANDBOX || env.CODEX_SANDBOX_NETWORK_DISABLED) return { ok: true, agent: 'codex' };
  if (env.DEVIN_PROJECT_DIR) return { ok: true, agent: 'devin' };
  const installed = (loadConfig()?.agents ?? []).filter(isReaderAgent);
  if (installed.length === 1) return { ok: true, agent: installed[0] };
  return { ok: false, reason: `the harness cannot tell which agent is running this command: say it with --agent ${READER_AGENTS.join('|')}` };
}

const REVIEWED_MAX_FILES = 300;
const REVIEWED_MAX_BYTES = 2 * 1024 * 1024;

/**
 * A round of replies, for a reader that cannot run git: each cited or changed file as the reviewers saw it (the pull
 * request's head commit) in a folder of the inbox, and everything that changed since in one file. Null when the
 * commit is not in the checkout (the reader's text then names git only).
 */
function writeReviewed(inv: Investigation & { replies: RepliesFacts }, checkout: string, cited: string[]): LaunchedText | null {
  const head = inv.replies.headSha;
  if (rawGit(checkout, ['cat-file', '-e', `${head}^{commit}`], 10_000).code !== 0) return null;
  const dir = path.join(workDir(inv.id), 'reviewed');
  const diffFile = path.join(workDir(inv.id), 'changes.diff');
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const changed = rawGit(checkout, ['diff', '--name-only', '-z', head], 30_000);
    const names = [...new Set([...cited, ...(changed.code === 0 ? changed.stdout.split('\0').filter(Boolean) : [])])].slice(0, REVIEWED_MAX_FILES);
    for (const rel of names) {
      const to = path.resolve(dir, rel);
      // a name that would leave the folder is not written
      if (!to.startsWith(dir + path.sep)) continue;
      const shown = rawGit(checkout, ['show', `${head}:${rel.split(path.sep).join('/')}`], 30_000);
      if (shown.code !== 0 || shown.stdout.length > REVIEWED_MAX_BYTES) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, shown.stdout);
    }
    const diff = rawGit(checkout, ['diff', head], 60_000);
    const fresh = rawGit(checkout, ['ls-files', '--others', '--exclude-standard', '-z'], 30_000);
    const newFiles = fresh.code === 0 ? fresh.stdout.split('\0').filter(Boolean).slice(0, 200) : [];
    const body = diff.code === 0 ? (diff.stdout.length > 4 * REVIEWED_MAX_BYTES ? diff.stdout.slice(0, 4 * REVIEWED_MAX_BYTES) + '\n(cut here: the diff is longer)\n' : diff.stdout) : '(git could not show the diff)\n';
    writeTextAtomic(diffFile, `${body}${newFiles.length ? `\nNew files git does not track (read them in the checkout):\n${newFiles.map((f) => `  ${f}`).join('\n')}\n` : ''}`);
    return { reviewedDir: dir, diffFile };
  } catch {
    return null;
  }
}

function sinceText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/**
 * `verify --run`: the harness starts the second reader itself, as a fresh headless session of the agent's own command
 * line, waits for it, and takes its verdicts (src/investigate/readerrun.ts). The same command, run again, waits for a
 * reader that is still reading. When no reader can be started it says why and names the other way.
 */
async function verifyRun(inv: Investigation, p: ReturnType<typeof parseArgv>, json: boolean): Promise<number> {
  if (p.flags.from !== undefined || flagBool(p, 'same-session')) return usage('--run has the harness start the reader: it takes neither --from nor --same-session');
  // the hook's note of this very call: which agent runs it (taken now, whatever follows)
  const note = takeCall(inv.id, 'run');
  const waitFlag = flagStr(p, 'wait');
  const waitSec = waitFlag === undefined ? READER_WAIT_MS / 1000 : Number(waitFlag);
  if (!Number.isFinite(waitSec) || waitSec < 0 || waitSec > 3600) return usage('--wait is a number of seconds, 0 to 3600');
  const other = (why: string): number => {
    const next = `harness investigate verify ${inv.id}`;
    instrument({ event: 'investigate.verify', ids: { investigation: inv.id, step: 'launch-failed' }, counts: {} });
    say(json, { id: inv.id, launched: false, reason: why, next }, `The harness could not start a reader itself: ${why}\n\nNext: do the reading the other way. Print the reader's text and give it to a subagent or a new session: ${next}\n`);
    return 1;
  };
  // a round of replies is posted in the user's name: the session that has the reader started is not that reader
  if (note && isReplies(inv)) noteWriter(inv.id, note, 'run');
  const pending = loadReaderRun(inv.id);
  const checkout = isReplies(inv) ? inv.repos[0]?.path ?? inv.replies.localRepo : '';
  // The reader's text for this state of the report (and, for replies, of the checkout). Once its print is known: a
  // reader that reads this very state already is waited for; else one is started, when there is a command to start.
  let run: ReaderRun | null = null;
  let who: { agent: ReaderAgent; program: string; by: FoundBy } | null = null;
  // other command lines of the agent that may work: tried when the first stops at its sign-in menu
  let spare: AgentProgram[] = [];
  let cannot = '';
  let stale: { how: ReaderEnd; endedAt: number } | null = null;
  // readers in a row that brought no verdicts and were told so, before the one this call starts
  let failures = pending?.takenAt && pending.outcome === 'none' ? (pending.failedBefore ?? 0) + 1 : 0;
  // and those replaced without a word of failure
  let quiet = 0;
  const again: Launch = {
    material: (print, reportHash, cited) => {
      if (pending && !pending.takenAt && pending.print === print && pending.reportHash === reportHash) {
        // one that ended without verdicts a while ago is past (the harness or the sign-in may have changed since): a
        // new reader is started in its place, unless that was done some times in a row already
        const old = (pending.quietRestarts ?? 0) < READER_QUIET_RESTARTS ? staleFailure(pending) : null;
        if (!old) {
          run = pending;
          return undefined;
        }
        stale = old;
      }
      const agent = readerAgentFor(flagStr(p, 'agent'), note);
      if (!agent.ok) {
        cannot = agent.reason;
        return undefined;
      }
      // every command line of the agent here; one nobody is signed in to stops at its sign-in menu and stays there,
      // so each is asked first, in a moment, and one that says no is not started
      const choice = chooseAmong(agent.agent, agentPrograms(agent.agent));
      if (!choice.program) {
        cannot = choice.out.length ? notSignedInReason(agent.agent, 'status', choice.out.map((x) => x.program)) : noProgramReason(agent.agent);
        return undefined;
      }
      who = { agent: agent.agent, program: choice.program.program, by: choice.program.by };
      spare = choice.spare;
      return (isReplies(inv) ? writeReviewed(inv, checkout, cited) : null) ?? undefined;
    },
  };
  const first = verify(inv, p, json, again);
  if (first !== 0 || again.nothing || again.prompt === undefined) return first;
  stale = stale as { how: ReaderEnd; endedAt: number } | null;
  if (stale && pending) {
    // taken as what it is (it brought nothing), and said in a line: the session need not act on it
    failures = pending.failedBefore ?? 0;
    quiet = (pending.quietRestarts ?? 0) + 1;
    try {
      writeJson(readerRunPath(inv.id), { ...pending, takenAt: new Date().toISOString(), outcome: 'none' });
    } catch {
      /* a run that stays is told by its print and its report */
    }
    const last = stale.how === 'timeout' ? readerTail(pending) : '';
    const how = stale.how === 'timeout' ? `it did not finish within ${sinceText(pending.wallMs)} and was ended${last ? ` (what it printed last: ${JSON.stringify(last)})` : ''}` : stale.how === 'error' ? 'its command did not start' : stale.how === 'lost' ? 'its process ended without a result' : 'its last message held no verdicts';
    if (!json) process.stdout.write(`An earlier reader for ${inv.id} (a ${pending.agent} session, started ${sinceText(Date.now() - Date.parse(pending.startedAt))} ago) brought no verdicts: ${how}. That is past, and nothing of it is recorded: the harness starts a new reader now.\n`);
  }
  if (cannot) return other(cannot);
  run = run as ReaderRun | null;
  const sameAgain = `harness investigate verify ${inv.id} --run`;
  // start a reader with one command line of the agent; a number is the exit code of a start that could not be made
  const start = (picked: { agent: ReaderAgent; program: string; by: FoundBy }): ReaderRun | number => {
    const name = newRunName();
    const folder = isReplies(inv) ? checkout : inv.kind === 'review' && fs.existsSync(prWorktreeDir(inv.id)) ? prWorktreeDir(inv.id) : inv.repos[0]?.path && fs.existsSync(inv.repos[0].path) ? inv.repos[0].path : workDir(inv.id);
    const cwd = readerCwd(picked.agent, folder);
    const dirs = [...new Set([workDir(inv.id), ...inv.repos.map((r) => r.path)])].filter((d) => d && path.resolve(d) !== path.resolve(cwd) && fs.existsSync(d));
    const plan = startPlan(picked.program, readerArgs(picked.agent, readerTask(readerTextPath(inv.id)), dirs, readerFile(inv.id, name, 'last.txt')));
    if (!plan) return other(`the \`${commandOf(picked.program)}\` command here is a command script, and a folder name holds a character (a quote or a percent sign) that cannot be passed to it safely.`);
    const made: ReaderRun = {
      version: 1,
      investigation: inv.id,
      run: name,
      print: again.print ?? '',
      reportHash: again.reportHash ?? '',
      agent: picked.agent,
      startedAt: new Date().toISOString(),
      wallMs: READER_WALL_MS,
      cwd,
      file: plan.file,
      args: plan.args,
      ...(plan.verbatim ? { verbatim: true } : {}),
      program: picked.program,
      ...(failures ? { failedBefore: failures } : {}),
      ...(quiet ? { quietRestarts: quiet } : {}),
    };
    const started = startReader(made, again.prompt ?? '');
    if (!started.ok) return other(started.reason);
    made.pid = started.pid;
    instrument({ event: 'investigate.verify', ids: { investigation: inv.id, step: 'launched' }, counts: { findings: again.toRead ?? 0 } });
    if (!json) process.stdout.write(`Started a second reader for ${inv.id}: a fresh ${picked.agent} session reads ${again.toRead === 1 ? 'the one entry' : `${again.toRead} entries`}${picked.by === 'path' ? (commandOf(picked.program).toLowerCase() === picked.agent ? '' : ` (started as \`${commandOf(picked.program)}\`)`) : ` (\`${commandOf(picked.program)}\` is not on PATH here; the harness found it ${picked.by === 'install' ? 'where its installer puts it' : 'as the program this session runs from'}: ${picked.program})`}. Waiting for it (up to ${sinceText(waitSec * 1000)}) ...\n`);
    return made;
  };
  if (!run) {
    const picked = who as { agent: ReaderAgent; program: string; by: FoundBy } | null;
    if (!picked) return other('no agent command was picked.');
    // a reader that reads an earlier state is not waited for: it is ended where that can be done
    if (pending && !pending.takenAt && readerState(pending).state === 'running') endReader(pending);
    const made = start(picked);
    if (typeof made === 'number') return made;
    run = made;
  } else if (!json) {
    process.stdout.write(`A second reader for ${inv.id} is on its way already (a ${run.agent} session, started ${sinceText(Date.now() - Date.parse(run.startedAt))} ago). Waiting for it (up to ${sinceText(waitSec * 1000)}) ...\n`);
  }
  let state: ReaderState;
  for (;;) {
    const reading: ReaderRun = run;
    state = await waitForReader(reading, waitSec * 1000, undefined, () => waitsForSignIn(reading));
    if (!(state.state === 'running' && waitsForSignIn(reading))) break;
    // it would stay at that menu until its time limit: ended now, and said as what it is
    endReader(reading);
    try {
      writeJson(readerRunPath(inv.id), { ...reading, takenAt: new Date().toISOString() });
    } catch {
      /* a run that stays is told by its print and its report */
    }
    const stopped = reading.program ? [reading.program] : [];
    // another command line of the agent that did not say no: the reading goes on with it
    const next = spare.shift();
    if (!next) return other(notSignedInReason(reading.agent, 'menu', stopped));
    if (!json) process.stdout.write(`That session stopped at the sign-in menu of \`${commandOf(reading.program ?? reading.agent)}\` (nobody is signed in to it) and was ended. The harness goes on with \`${commandOf(next.program)}\` (${next.program}).\n`);
    const made = start({ agent: reading.agent, program: next.program, by: next.by });
    if (typeof made === 'number') return made;
    run = made;
  }
  if (state.state === 'running') {
    say(json, { id: inv.id, launched: true, running: true, agent: run.agent, startedAt: run.startedAt, next: sameAgain }, `The reader is still reading (${sinceText(Date.now() - Date.parse(run.startedAt))} so far). Nothing is recorded yet, and nothing is wrong. A reading can take several minutes; one that takes longer than ${sinceText(run.wallMs)} is ended by the harness (${sinceText(Math.max(0, Date.parse(run.startedAt) + run.wallMs - Date.now()))} from now at the latest).\n\nNext: run the same command again to wait for it: ${sameAgain}\nKeep doing that until it brings the reader's answer or says that the reader was ended. This waiting is part of your task: do not end your turn here, and do not leave the step to the user.\n`);
    return 0;
  }
  // whatever the run brought, it is taken once
  const taken = (outcome: 'verdicts' | 'none' = 'none'): void => {
    try {
      writeJson(readerRunPath(inv.id), { ...run, takenAt: new Date().toISOString(), outcome });
    } catch {
      /* a run that stays is told by its print and its report */
    }
  };
  const failed = (why: string): number => {
    taken();
    instrument({ event: 'investigate.verify', ids: { investigation: inv.id, step: 'launch-failed' }, counts: {} });
    // one reader that failed is no reason to give the reading up: the other way is named once a second one failed too
    const before = run?.failedBefore ?? 0;
    const otherWay = `give the text that \`harness investigate verify ${inv.id}\` prints to a subagent or a new session`;
    const next = before === 0 ? `Next: start it again: ${sameAgain}\nOne reader that failed does not settle it, and this step is yours: do not hand it to the user. The other way (${otherWay}) is for when a second reader fails as well.` : `Next: start it again (${sameAgain}), or do the reading the other way: ${otherWay}.`;
    say(json, { id: inv.id, launched: true, accepted: false, reason: why, failedBefore: before, next: sameAgain }, `The reader the harness started brought no verdicts: ${why}\n\nNothing was recorded. ${next}\n`);
    return 1;
  };
  if (state.state === 'lost') return failed('its process ended without a result.');
  const result = state.result;
  if (result.error) {
    taken();
    return other(`the \`${run.agent}\` command did not start (${result.error.slice(0, 200)}).`);
  }
  if (result.timedOut) {
    // what it was at when it was ended: a session that waits for an answer nobody can give says so in its last lines
    const last = readerTail(run);
    return failed(`it did not finish within ${sinceText(run.wallMs)} and was ended. ${last ? `What it printed last: ${JSON.stringify(last)}` : 'It printed nothing in that time.'}`);
  }
  const answer = readerAnswer(run);
  const verdicts = verdictsIn(answer.text);
  const inRoom = run.agent === 'devin' && path.resolve(run.cwd) === path.resolve(readerRoom());
  if (!verdicts && refusedUntrusted(run)) {
    // Devin does not work in a folder it was not told to trust: said as what it is, with the one step (the user's)
    taken();
    if (inRoom) noteReaderRoom(false);
    return other(untrustedReason(run));
  }
  // a reader that brought its verdicts worked in that folder: Devin trusts it
  if (inRoom && verdicts) noteReaderRoom(true);
  if (!verdicts) {
    const said = readerErrors(run);
    return failed(`${answer.trouble ?? `its last message holds no verdicts (the session ended with exit code ${result.code})`}${answer.denied ? `; ${answer.denied} of its tool calls ${answer.denied === 1 ? 'was' : 'were'} refused` : ''}.${said ? ` What it printed starts: ${JSON.stringify(said)}` : ''}`);
  }
  taken('verdicts');
  if (!json) process.stdout.write(`The reader finished after ${sinceText(Date.parse(result.finishedAt) - Date.parse(run.startedAt))}${answer.turns !== undefined ? `, ${answer.turns} steps` : ''}${answer.denied ? ` (${answer.denied} of its tool calls ${answer.denied === 1 ? 'was' : 'were'} refused: it had no approval to ask for)` : ''}.\n`);
  // The reader is known by the harness's own name for the run: an agent's command line may give a session it starts
  // the id of the session it was started from, and that must not make the reader look like the writer.
  return verify(inv, p, json, { text: verdicts, by: { sessionId: `reader-${run.run}`, agent: run.agent } });
}

/** `finish` without a second reading of what the report holds: not finished, and the one command that starts the reading. */
function noSecondReading(inv: Investigation, json: boolean, what: 'Investigation' | 'Review' | 'Replies', message: string): number {
  const fix = `Run: harness investigate verify ${inv.id} --run   (the harness starts a reader with fresh context itself and takes its verdicts; when it says it cannot, it names the other way).`;
  say(json, { id: inv.id, ok: false, finished: false, problems: [{ code: 'no-second-reading', message, fix }] }, `${what} ${inv.id}: not finished\n1. ${message}\n   Fix: ${fix}\n\nNext: harness investigate verify ${inv.id} --run, then: harness investigate finish ${inv.id}\n`);
  return 1;
}

function finish(inv: Investigation, json: boolean): number {
  // the hook's note of this very call is taken now, whatever the check says: a note is for one call
  const finisher = isReplies(inv) ? takeCall(inv.id, 'finish') : null;
  const res = checkInvestigation(inv);
  logCheck('investigate.finish', inv, res);
  if (!res.ok) {
    say(json, { ...checkJson(inv, res), finished: false }, renderCheck(inv, res));
    return 1;
  }
  const read = readReport(inv.id);
  const work = ensureWorkDir(inv.id);
  if (!read.ok || !work.ok) {
    process.stderr.write(`${!read.ok ? read.problem.message : !work.ok ? work.message : ''}\n`);
    return 1;
  }
  if (isReplies(inv)) return finishReplies(inv, read.text, res, json, finisher);
  // What is handed to the user as checked is read first by someone who did not write it. A quick review has no second
  // reading, and a report without findings has nothing to read; any other is not finished before one.
  if (res.reader === 'not checked a second time' && res.counts.findings > 0 && !(isReview(inv) && inv.review.quick)) return noSecondReading(inv, json, isReview(inv) ? 'Review' : 'Investigation', 'The findings were not read a second time.');
  if (isReview(inv)) return finishReview(inv, read.text, res, json);
  const jt = reportToJira(inv, read.text, res);
  if (jt.text.length > MAX_JIRA_BODY_CHARS) {
    const msg = `The report in Jira markup is ${jt.text.length} characters; a comment takes at most ${MAX_JIRA_BODY_CHARS}.\n   Fix: shorten the report (cut command output under "## Evidence" to the lines that matter), then run: harness investigate finish ${inv.id}\n`;
    say(json, { id: inv.id, ok: false, finished: false, problems: [{ code: 'jira-size', message: msg.trim(), fix: 'Shorten the report.' }] }, msg);
    return 1;
  }
  const out = jiraTextPath(inv.id);
  writeTextAtomic(out, jt.text);
  const done: Investigation = {
    ...inv,
    status: 'done',
    finishedAt: new Date().toISOString(),
    result: { findings: res.counts.findings, citations: res.counts.citations, commands: res.counts.commands, inconclusive: res.inconclusive, reader: res.reader, held: res.held, downgraded: res.downgraded, removed: res.removed, reportHash: res.reportHash ?? '' },
  };
  saveInvestigation(done);
  const key = inv.jira?.key;
  const post = `harness jira comment --key ${key ?? '<KEY>'} --body-file "${out}"`;
  const L = [`Investigation ${inv.id} is finished: ${inv.title}`];
  L.push(`  ${res.inconclusive ? 'Short answer: inconclusive. ' : ''}${res.counts.findings} finding${res.counts.findings === 1 ? '' : 's'}, ${res.counts.citations} citation${res.counts.citations === 1 ? '' : 's'}, ${res.counts.commands} command${res.counts.commands === 1 ? '' : 's'}.`);
  L.push(`  Second reading: ${secondReadingText(res)}.`);
  L.push(`Report (Markdown):    ${res.reportPath}`);
  L.push(`Report (Jira markup): ${out}`);
  for (const r of jt.residual.slice(0, 5)) L.push(`  Note: line ${r.line} of the Jira text still reads as Markdown (${r.what}); it is posted as written.`);
  for (const n of res.notes) L.push(`  Note: ${n}`);
  L.push('');
  L.push('Nothing was posted. Show the user the short answer and the open questions.');
  L.push(key ? `To post the report as a comment on ${key} (the user approves the prompt):` : 'No Jira ticket is linked. To post the report as a comment on a ticket (the user approves the prompt):');
  L.push(`  ${post} --dry-run     shows what would be sent`);
  L.push(`  ${post}`);
  say(json, { id: inv.id, ok: true, finished: true, report: res.reportPath, jiraText: out, counts: res.counts, secondReading: { reader: res.reader, held: res.held, downgraded: res.downgraded, removed: res.removed }, post }, L.join('\n') + '\n');
  return 0;
}

/** The two ways to post a finished review: by the agent as comments only, by the user with a verdict. */
function sendLines(draft: string): { agent: string; user: string[]; dry: string } {
  const base = `harness github review send --draft "${draft}"`;
  return { agent: `${base} --verdict comment`, user: [`${base} --verdict approve`, `${base} --verdict request-changes`], dry: `${base} --verdict comment --dry-run` };
}

/** `finish` in a review: the review as the user reads it, the draft the send posts, the worktree removed. Nothing is posted. */
function finishReview(inv: Investigation & { review: ReviewFacts }, report: string, res: CheckResult, json: boolean): number {
  const b = buildReview(inv, report, res);
  if (!b.ok) {
    const text = `Review ${inv.id}: the review could not be written (${b.problems.length} problem${b.problems.length === 1 ? '' : 's'})\n${b.problems.map((x, i) => `${i + 1}. ${x.message}\n   Fix: ${x.fix}`).join('\n')}\n\nNext: fix these, then run: harness investigate finish ${inv.id}\n`;
    say(json, { id: inv.id, ok: false, finished: false, problems: b.problems.map((x) => ({ code: 'review-draft', ...x })) }, text);
    return 1;
  }
  const mdPath = reviewMdPath(inv.id);
  const draftPath = reviewDraftPath(inv.id);
  // a link left at either place would send the write somewhere else
  for (const f of [mdPath, draftPath]) fs.rmSync(f, { force: true, recursive: true });
  writeTextAtomic(mdPath, b.built.markdown);
  // a review of a local branch has nothing to post: no draft is written, so `github review send` has nothing to send
  const isLocal = !!inv.review.local;
  // The hash is of the text the harness built, never of the file read back: the folder is one an agent can write,
  // and a file swapped in between the write and a read would get its own content on record as the checked draft.
  const draftText = `${JSON.stringify(b.built.draft, null, 2)}\n`;
  if (!isLocal) writeTextAtomic(draftPath, draftText);
  const draftHash = isLocal ? undefined : sha256(draftText);
  const gone = removeWorktree(inv);
  const rc = res.review!;
  const done: Investigation = {
    ...inv,
    review: { ...inv.review, worktree: null, ...(draftHash ? { draftHash } : {}) },
    status: 'done',
    finishedAt: new Date().toISOString(),
    result: { findings: res.counts.findings, citations: res.counts.citations, commands: res.counts.commands, inconclusive: false, reader: res.reader, held: res.held, downgraded: res.downgraded, removed: res.removed, reportHash: res.reportHash ?? '' },
  };
  delete done.review!.sent;
  saveInvestigation(done);
  instrument({
    event: 'review.draft',
    ids: { investigation: inv.id, verdict: b.built.draft.proposedVerdict },
    counts: { findings: rc.findings.length, correctness: rc.byClass.correctness, criteria: rc.byClass.criteria, standards: rc.byClass.standards, preExisting: rc.preExisting, inline: rc.inline, quick: inv.review.quick ? 1 : 0 },
  });
  const send = sendLines(draftPath);
  const rv = inv.review;
  const L = [`Review ${inv.id} is finished: ${reviewSubject(rv)}, head ${rv.headSha.slice(0, 12)}${rv.quick ? ' (quick review)' : ''}`];
  L.push(`  ${rc.findings.length ? `${rc.findings.length} finding${rc.findings.length === 1 ? '' : 's'}` : 'No findings (a legal result)'}: ${rc.inline} comment${rc.inline === 1 ? '' : 's'} on changed lines, ${rc.preExisting} pre-existing (in the review body).`);
  L.push(`  Proposed verdict: ${rc.verdict}. The user decides.`);
  L.push(`  Second reading: ${secondReadingText(res, rv.quick)}.`);
  L.push(`Review (for the user to read): ${mdPath}`);
  if (!isLocal) L.push(`Draft (what would be posted):  ${draftPath}`);
  L.push(gone.note ? `  Note: ${gone.note}` : `  The ${isLocal ? 'review' : 'PR'} worktree was removed; your checkout was never changed.`);
  for (const n of res.notes) L.push(`  Note: ${n}`);
  L.push('');
  if (isLocal) {
    L.push(`Nothing was posted and nothing can be: this was a review of a local branch. Show the user the findings${rv.sensitive.length ? ' and the files that need their eyes' : ''}, and give them the path of the review file above, written out in full.`);
    L.push('Fixing what it found is the user\'s call: ask before you change anything. After new commits, run the review again: harness investigate start --branch ' + rv.headRef);
    L.push('A review never authorizes merging or pushing; both stay with the user.');
    say(json, { id: inv.id, ok: true, finished: true, local: true, report: res.reportPath, review: mdPath, proposedVerdict: b.built.draft.proposedVerdict, counts: res.counts, comments: rc.inline, preExisting: rc.preExisting, byClass: rc.byClass, quick: rv.quick, secondReading: { reader: res.reader, held: res.held, downgraded: res.downgraded, removed: res.removed } }, L.join('\n') + '\n');
    return 0;
  }
  L.push(`Nothing was posted. Show the user the proposed verdict, the findings${rv.sensitive.length ? ' and the files that need their eyes' : ''}, and give them the paths of the review and the draft above, written out in full.`);
  L.push('To see exactly what would be posted (it posts nothing: run it now and show the user what it prints):');
  L.push(`  ${send.dry}`);
  L.push('To post it as comments only, without a verdict (you may run it; the user approves the prompt):');
  L.push(`  ${send.agent}`);
  L.push('To post it with a verdict (the user runs one of these in a terminal; an agent cannot):');
  for (const u of send.user) L.push(`  ${u}`);
  L.push('A review never authorizes merging; merging stays with the user.');
  say(json, { id: inv.id, ok: true, finished: true, report: res.reportPath, review: mdPath, draft: draftPath, proposedVerdict: b.built.draft.proposedVerdict, counts: res.counts, comments: rc.inline, preExisting: rc.preExisting, byClass: rc.byClass, quick: rv.quick, secondReading: { reader: res.reader, held: res.held, downgraded: res.downgraded, removed: res.removed }, post: { dryRun: send.dry, asComments: send.agent, withVerdict: send.user } }, L.join('\n') + '\n');
  return 0;
}

/** `finish` in a round of replies: the replies as the user reads them, and the draft a send posts (src/github/replies.ts). The finish itself posts nothing. */
/** What of a finished round went out, in a sentence. */
function postedLine(rf: RepliesFacts): string {
  const names = Object.keys(rf.posted ?? {}).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  return names.length ? `Posted with the user's approval: ${names.slice(0, 12).join(', ')}${names.length > 12 ? ` and ${names.length - 12} more` : ''}.` : 'Nothing was posted.';
}

/** For a finished round: how to post what is not posted yet, or that everything went out (read from the draft the send posts). */
function sendHint(inv: Investigation & { replies: RepliesFacts }): string {
  if (!inv.replies.draftHash) return '';
  let left = -1;
  try {
    const d = parseRepliesDraft(fs.readFileSync(repliesDraftPath(inv.id), 'utf8'));
    if (d.ok) left = d.draft.replies.filter((r) => !inv.replies.posted?.[r.thread]).length;
  } catch {
    /* no draft to read: the send says why */
  }
  if (left === 0) return ' Every reply of this round was posted.';
  return ` To post ${left > 0 && Object.keys(inv.replies.posted ?? {}).length ? `the ${left} that ${left === 1 ? 'is' : 'are'} not posted yet` : 'them'} (the user approves the prompt): \`harness github replies send ${inv.id}\`.`;
}

function finishReplies(inv: Investigation & { replies: RepliesFacts }, report: string, res: CheckResult, json: boolean, me: Caller | null): number {
  // what is posted in the user's name is read by someone who did not write it, before it is handed to the user
  if (res.reader === 'not checked a second time' && (res.parsed?.findings.length ?? 0) > 0) return noSecondReading(inv, json, 'Replies', 'The replies were not read a second time.');
  // the session that finishes is on the writer's side: verdicts it handed over itself, without saying so, are no second reading
  const own = me ? (loadVerdicts(inv.id)?.verdicts ?? []).filter((v) => v.by && !v.self && !v.launched && sameCaller(v.by, me)).length : 0;
  if (me && own) {
    // on record from here on: the check says it too, and the next text for a reader lists these entries again
    noteWriter(inv.id, me);
    const message = `The second reading of ${own === 1 ? 'one entry' : `${own} entries`} was handed over by this session, the one that finishes the replies.`;
    const fix = `What is posted in the user's name is read first by someone who did not write it. Have the harness start that reader: \`harness investigate verify ${inv.id} --run\`. When it says it cannot, give the text that \`harness investigate verify ${inv.id}\` prints to a subagent, or run that command in a new session; that reader hands its verdicts over. Only when no other reader can be had: read them yourself and add --same-session to the hand-over command; the reply file then says so at its top.`;
    say(json, { id: inv.id, ok: false, finished: false, problems: [{ code: 'reader-self', message, fix }] }, `Replies ${inv.id}: not finished\n1. ${message}\n   Fix: ${fix}\n\nNext: harness investigate verify ${inv.id} --run, then: harness investigate finish ${inv.id}\n`);
    return 1;
  }
  const b = buildReplies(inv, report, res);
  if (!b.ok) {
    const text = `Replies ${inv.id}: the replies could not be written (${b.problems.length} problem${b.problems.length === 1 ? '' : 's'})\n${b.problems.map((x, i) => `${i + 1}. ${x.message}\n   Fix: ${x.fix}`).join('\n')}\n\nNext: fix these, then run: harness investigate finish ${inv.id}\n`;
    say(json, { id: inv.id, ok: false, finished: false, problems: b.problems.map((x) => ({ code: 'replies-file', ...x })) }, text);
    return 1;
  }
  const mdPath = repliesMdPath(inv.id);
  // a link left at the place would send the write somewhere else
  fs.rmSync(mdPath, { force: true, recursive: true });
  writeTextAtomic(mdPath, b.built.markdown);
  // What a send posts (src/github/replies.ts): the file is in a folder an agent can write, so its hash goes into the
  // record, and only the draft with that hash is ever posted.
  const draftPath = repliesDraftPath(inv.id);
  fs.rmSync(draftPath, { force: true, recursive: true });
  let draftHash: string | undefined;
  if (b.built.draft && b.built.draft.replies.length) {
    // the hash is of the text the harness built, never of the file read back (see the review's draft above)
    const draftText = `${JSON.stringify(b.built.draft, null, 2)}\n`;
    writeTextAtomic(draftPath, draftText);
    draftHash = sha256(draftText);
  }
  const rc = res.replies!;
  const { draftHash: _earlier, ...kept } = inv.replies;
  void _earlier;
  const done: Investigation = {
    ...inv,
    replies: { ...kept, repliesHash: sha256(b.built.markdown), ...(draftHash ? { draftHash } : {}) },
    status: 'done',
    finishedAt: new Date().toISOString(),
    result: { findings: res.counts.findings, citations: res.counts.citations, commands: res.counts.commands, inconclusive: false, reader: res.reader, held: res.held, downgraded: res.downgraded, removed: res.removed, reportHash: res.reportHash ?? '' },
  };
  saveInvestigation(done);
  const k = rc.byKind;
  instrument({ event: 'replies.draft', ids: { investigation: inv.id }, counts: { threads: rc.threads, changed: k.changed, answer: k.answer, kept: k.kept, ask: k.ask, none: k.none, afterPush: b.built.afterPush.length } });
  const rf = inv.replies;
  const L = [`Replies ${inv.id} are finished: pull request ${rf.owner}/${rf.repo}#${rf.number}, head ${rf.headSha.slice(0, 12)}`];
  L.push(`  ${rc.entries.length} entr${rc.entries.length === 1 ? 'y' : 'ies'}: ${k.changed} changed, ${k.answer} answered, ${k.kept} kept as it is, ${k.ask} asked back, ${k.none} without a reply.`);
  L.push(`  Second reading: ${readerSummary(res)}.`);
  L.push(`Replies (for the user to read): ${mdPath}`);
  for (const n of res.notes) L.push(`  Note: ${n}`);
  L.push('');
  const sendLine = `harness github replies send ${inv.id}`;
  const waiting = [...new Set([...b.built.afterPush, ...b.built.alsoAfterPush])];
  if (!b.built.toPost) L.push('Nothing was posted, and there is nothing to post: no thread needs a reply. Tell the user so.');
  else if (!draftHash) L.push('Nothing was posted. This round was started by an earlier build, which did not record how its threads read, so the harness cannot post these: show the user the file; they post each reply in its thread. (A round started now can be posted with `harness github replies send`.)');
  else if (b.built.posted.length && b.built.posted.length >= b.built.toPost) L.push(`Every reply of this round was posted already (${b.built.posted.join(', ')}). Nothing is left to post.`);
  else {
    L.push(b.built.posted.length ? `Posted already by an earlier send: ${b.built.posted.join(', ')} (never posted again). Posting the others is the user's decision, made at one approval prompt:` : 'Nothing is posted yet. Posting is the user\'s decision, made at one approval prompt:');
    L.push(`  1. Show the user every reply as it stands in the file, and each point below that is theirs to know or decide.${res.parsed?.openQuestions.length ? ' Ask the open questions first and wait for the answers: a reply drafted on a default changes when they decide otherwise.' : ''}`);
    L.push(`  2. Then run: ${sendLine}   (the user approves or declines that command at the prompt; declined: stop, nothing is posted). To see exactly what would go out: ${sendLine} --dry-run`);
    L.push(`  A reply the user wants changed: change the entry in the report, then check, second reading and finish again; only replies that were read a second time are posted.`);
    if (waiting.length) L.push(`  ${waiting.join(', ')} wait${waiting.length === 1 ? 's' : ''} for the push: the send holds ${waiting.length === 1 ? 'it' : 'them'} back and posts the rest. After the user pushed, the same command posts ${waiting.length === 1 ? 'it' : 'them'}.`);
  }
  if (b.built.reworded.length) L.push(`${b.built.reworded.join(', ')}: posted already with other words than the report has now. The send does not post a reply twice: tell the user that the comment on GitHub still has the earlier words, and that correcting it there is theirs.`);
  if (b.built.afterPush.length) L.push(`${b.built.afterPush.join(', ')}: the reply says something changed, and the change is not in the pull request yet. Hand the change over first (\`harness gate\`, then say what you changed); the user pushes, and ${b.built.afterPush.length === 1 ? 'that reply is' : 'those replies are'} posted after it.`);
  if (b.built.oldTests.length)
    L.push(
      `Tests that were in the pull request already now read differently: ${b.built.oldTests.map(oldTestWords).join(', ')}. Tell the user which and why; the file lists them at the top.`,
    );
  if (b.built.alsoAfterPush.length) L.push(`${b.built.alsoAfterPush.join(', ')}: the reply cites a file as it reads after your changes, so it is posted after the push as well.`);
  if (b.built.untold.length) L.push(`${b.built.untold.join(', ')}: the reply says something changed, and the harness could not tell whether that change is in the pull request. Tell the user to look before they post.`);
  if (b.built.overturned.length) L.push(`${b.built.overturned.join(', ')}: two second readings of the same words did not agree (first "does not hold" or "cannot tell", then "holds"). Tell the user to read ${b.built.overturned.length === 1 ? 'this one' : 'these'} with care.`);
  if (b.built.resolved.length) L.push(`${b.built.resolved.slice(0, 8).join(', ')}${b.built.resolved.length > 8 ? ` and ${b.built.resolved.length - 8} more` : ''}: resolved on GitHub, so no reply was drafted. The file says so at its top.`);
  if (inv.replies.mine && inv.replies.mine !== 'same') L.push(inv.replies.mine === 'said' ? 'The round was started with --mine (the pull request was opened under another login): the file says so at its top.' : 'Nobody checked that this pull request is the user\'s own (GitHub could not be asked whose token this is): the file says so at its top.');
  if (b.built.partly.length) L.push(`${b.built.partly.join(', ')}: the second reader says the change does part of what the comment asked for, or more than it. Tell the user to read ${b.built.partly.length === 1 ? 'this reply' : 'these replies'} against the diff.`);
  if (res.reader === 'the same session') L.push('The second reading was handed over by the session that wrote the replies: the file says at its top that the harness could not tell the reader from the writer. Tell the user so.');
  if (b.built.kept.length) L.push(`${b.built.kept.join(', ')}: the code is kept as it is. Point ${b.built.kept.length === 1 ? 'this one' : 'these'} out to the user; they may see it differently.`);
  if (b.built.stated.length) L.push(`${b.built.stated.join(', ')}: the reply says what the ticket or a rule states, and the tool did not read the ticket. Tell the user to check ${b.built.stated.length === 1 ? 'it' : 'them'} against the ticket: no one else could.`);
  if (res.parsed?.openQuestions.length) L.push(`${res.parsed.openQuestions.length} open question${res.parsed.openQuestions.length === 1 ? ' is' : 's are'} the user's to decide before anything is posted.`);
  L.push('Pushing, merging and resolving a thread stay with the user. A reply is posted only by `harness github replies send`, which the user approves.');
  say(json, { id: inv.id, ok: true, finished: true, report: res.reportPath, replies: mdPath, ...(draftHash ? { draft: draftPath, send: sendLine } : {}), counts: res.counts, byKind: k, toPost: b.built.toPost, afterPush: b.built.afterPush, kept: b.built.kept, stated: b.built.stated, oldTests: b.built.oldTests, alsoAfterPush: b.built.alsoAfterPush, untold: b.built.untold, overturned: b.built.overturned, resolved: b.built.resolved, partly: b.built.partly, openQuestions: res.parsed?.openQuestions.length ?? 0, secondReading: { reader: res.reader, held: res.held, downgraded: res.downgraded, removed: res.removed } }, L.join('\n') + '\n');
  return 0;
}

/** `close`: give an investigation up. A review's worktree is removed; the record stays, and starting it again resumes it. */
function close(inv: Investigation, json: boolean): number {
  const what = kindWord(inv);
  const gone = isReview(inv) ? removeWorktree(inv) : { removed: false };
  if (inv.status === 'done') {
    say(json, { id: inv.id, status: inv.status, worktreeRemoved: gone.removed }, `${what} ${inv.id} is already finished${gone.removed ? '; its PR worktree was removed' : ''}.\n`);
    return 0;
  }
  const closed: Investigation = { ...inv, ...(isReview(inv) ? { review: { ...inv.review, worktree: null } } : {}), status: 'closed', closedAt: new Date().toISOString() };
  saveInvestigation(closed);
  instrument({ event: 'investigate.close', ids: { investigation: inv.id, kind: inv.kind ?? 'investigation' }, counts: { worktree: gone.removed ? 1 : 0 } });
  const L = [`${what} ${inv.id} is closed: ${inv.title}`];
  if (isReview(inv)) L.push(gone.note ? `  Note: ${gone.note}` : gone.removed ? '  The PR worktree was removed.' : '  There was no PR worktree to remove.');
  L.push(`  Its record and its folder are kept. Starting it again resumes it, with the repository state recorded at the first start${isReview(inv) ? `: ${restartLine(inv.review)}` : isReplies(inv) ? `: harness investigate start --replies ${inv.replies.url}` : ''}.`);
  say(json, { id: inv.id, status: 'closed', worktreeRemoved: gone.removed, ...(gone.note ? { note: gone.note } : {}) }, L.join('\n') + '\n');
  return 0;
}

function show(inv: Investigation, json: boolean): number {
  const hasReport = fs.existsSync(reportPath(inv.id));
  if (isReview(inv)) {
    const send = sendLines(reviewDraftPath(inv.id));
    const next = inv.status === 'done' ? (inv.review.local ? restartLine(inv.review) : send.dry) : inv.status === 'closed' ? restartLine(inv.review) : 'harness investigate check';
    const L = summaryLines(inv);
    L.push('', 'The report needs these sections, in this order:', ...sectionLines(inv));
    if (inv.review.local && inv.status === 'done') {
      L.push('', `Finished ${inv.finishedAt?.slice(0, 16).replace('T', ' ')} UTC. A local branch: nothing was posted. The review: ${reviewMdPath(inv.id)}. After new commits, review again: ${next}`);
      say(json, { ...inv, current: currentInvestigation() === inv.id, hasReport, paths: reviewPaths(inv.id), next }, L.join('\n') + '\n');
      return 0;
    }
    L.push('', inv.status === 'done' ? `Finished ${inv.finishedAt?.slice(0, 16).replace('T', ' ')} UTC${inv.review.sent ? `; sent ${inv.review.sent.at.slice(0, 16).replace('T', ' ')} UTC as ${inv.review.sent.verdict}` : '; not sent'}. To see what would be posted: ${next}` : inv.status === 'closed' ? `Closed. To take it up again: ${next}` : hasReport ? `Next: ${next}` : `Next: write the report, then run: ${next} (the steps: run the start command again)`);
    say(json, { ...inv, current: currentInvestigation() === inv.id, hasReport, paths: reviewPaths(inv.id), next }, L.join('\n') + '\n');
    return 0;
  }
  if (isReplies(inv)) {
    const again = `harness investigate start --replies ${inv.replies.url}`;
    const next = inv.status === 'open' ? 'harness investigate check' : again;
    const L = summaryLines(inv);
    L.push('', 'The report needs these sections, in this order:', ...sectionLines(inv));
    if (inv.status === 'done' && inv.replies.repliesHash) {
      let now = '';
      try {
        now = sha256(fs.readFileSync(repliesMdPath(inv.id), 'utf8'));
      } catch {
        /* gone */
      }
      if (now !== inv.replies.repliesHash) L.push('', now ? 'The replies file reads differently than when `harness investigate finish` wrote it: the second reading was of the text as it was written then. If you did not change it yourself, run the finish again.' : 'The replies file is gone; `harness investigate start --replies` starts the round again.');
    }
    L.push('', inv.status === 'done' ? `Finished ${inv.finishedAt?.slice(0, 16).replace('T', ' ')} UTC. ${postedLine(inv.replies)} The replies: ${repliesMdPath(inv.id)}.${sendHint(inv as Investigation & { replies: RepliesFacts })} After new comments, start again: ${again}` : inv.status === 'closed' ? `Closed. To take it up again: ${again}` : hasReport ? `Next: ${next}` : `Next: write the report, then run: ${next} (the steps: run the start command again)`);
    say(json, { ...inv, current: currentInvestigation() === inv.id, hasReport, paths: repliesPaths(inv.id), untrusted: REPLIES_UNTRUSTED, next }, L.join('\n') + '\n');
    return 0;
  }
  const next = inv.status === 'done' ? `harness jira comment --key ${inv.jira?.key ?? '<KEY>'} --body-file "${jiraTextPath(inv.id)}" --dry-run` : 'harness investigate check';
  const L = summaryLines(inv);
  L.push('', 'The report needs these sections, in this order:', ...sectionLines(inv));
  L.push('', inv.status === 'done' ? `Finished ${inv.finishedAt?.slice(0, 16).replace('T', ' ')} UTC. To see what would be posted: ${next}` : hasReport ? `Next: ${next}` : `Next: write the report, then run: ${next} (the steps: run the start command again)`);
  say(json, { ...inv, current: currentInvestigation() === inv.id, hasReport, paths: paths(inv.id), next }, L.join('\n') + '\n');
  return 0;
}

function list(json: boolean): number {
  const all = listInvestigations();
  const cur = currentInvestigation();
  if (json) process.stdout.write(JSON.stringify(all.map((i) => ({ id: i.id, title: i.title, status: i.status, startedAt: i.startedAt, ...(i.jira ? { jira: i.jira.key } : {}), ...(i.kind ? { kind: i.kind } : {}), repos: i.repos.map((r) => r.name), current: i.id === cur })), null, 2) + '\n');
  else if (!all.length) process.stdout.write('No investigations yet. Start one with: harness investigate start --question "<what you need to find out>" (or --jira <KEY>)\n');
  else for (const i of all) process.stdout.write(`${i.id === cur ? '*' : ' '} ${i.id}  ${i.startedAt.slice(0, 16)}  ${i.status.padEnd(4)}  ${i.jira ? i.jira.key + '  ' : ''}${i.title}\n`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const p = parseArgv(argv, new Set([...DEFAULT_BOOLEANS, 'mine', 'same-session', 'run']));
  const sub = p.positional[0];
  const json = flagBool(p, 'json');
  if (sub === 'start') return start(p, json);
  if (sub === 'list') return list(json);
  if (sub !== 'check' && sub !== 'verify' && sub !== 'finish' && sub !== 'show' && sub !== 'close') return usage(sub ? `unknown subcommand ${sub}` : 'a subcommand is required');
  const picked = pickInvestigation(p.positional[1]);
  if (!picked.ok) {
    process.stderr.write(`${picked.message}\n`);
    return p.positional[1] !== undefined && !/^i-[0-9a-f]{10}$/.test(p.positional[1]) ? 2 : 1;
  }
  if (sub === 'check') return check(picked.inv, json);
  if (sub === 'verify') return flagBool(p, 'run') ? verifyRun(picked.inv, p, json) : verify(picked.inv, p, json);
  if (sub === 'finish') return finish(picked.inv, json);
  if (sub === 'close') return close(picked.inv, json);
  return show(picked.inv, json);
}
