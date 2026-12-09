/**
 * `harness investigate`: investigation mode. Answer a question (a Spike, "why does X happen",
 * "where would Y go") without changing any repository, and end with a cited report.
 *
 *   harness investigate start (--jira <KEY> | --question "<text>" | --from <file>) [--repo <path>]... [--json]
 *   harness investigate start --pr <PR url> [--jira <KEY>] [--quick] [--repo <path>] [--json]
 *   harness investigate start --branch <name|.> [--base <branch>] [--jira <KEY>] [--quick] [--repo <path>] [--json]
 *   harness investigate check [id] [--json]
 *   harness investigate verify [id] [--from <file>] [--json]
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
import { loadConfig, resolveConfig } from '../lib/config';
import { writeJson, writeTextAtomic } from '../lib/fsx';
import { sha256 } from '../lib/hash';
import { instrument } from '../lib/log';
import { inboxHome } from '../lib/paths';
import { redactText } from '../lib/redact';
import { stripHiddenUnicode } from '../lib/unicode';
import { fetchJiraTicket } from '../intake/jira';
import { firstSentence } from '../jira/compose';
import { knownFieldsFor } from '../jira/fetch';
import { configuredGithubHost, parseGithubPrUrl } from '../github/api';
import { readPrFiles } from '../github/files';
import { readPrStatus } from '../github/status';
import { resolveGithubToken } from '../github/token';
import { checkInvestigation, readReport, readerSummary, renderCheck, type CheckResult } from '../investigate/check';
import { MAX_JIRA_BODY_CHARS, reportToJira } from '../investigate/jiratext';
import { playbook, reviewPlaybook, sectionLines, summaryLines } from '../investigate/playbook';
import { labelOf } from '../investigate/report';
import { addWorktree, branchKeyOf, classifyFiles, ensureHeadCommit, localBranchText, pullRequestText, readLocalBranch, removeWorktree, reposWithOrigin, ticketKeyOf } from '../investigate/review';
import { buildReview } from '../investigate/reviewdraft';
import { recordRepo, repoRootOf } from '../investigate/scope';
import {
  isReview,
  reviewSubject,
  prWorktreeDir,
  pullRequestPath,
  reviewDraftPath,
  reviewId,
  reviewMdPath,
  type ReviewFacts,
  currentInvestigation,
  ensureWorkDir,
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
import { acceptVerdicts, saveVerdicts, verifyPrompt } from '../investigate/verify';
import { withLiveRepos } from './intake';
import { readFieldFile } from './jira';

export const meta: CommandMeta = {
  name: 'investigate',
  summary: 'Investigation mode (read-only, no gate): start, check the cited report, have it read a second time, finish with the Jira text; with --pr, a peer review of a pull request',
  usage:
    'harness investigate start (--jira <KEY> | --question "<text>" | --from <file>) [--repo <path>]... [--json] | start --pr <PR url> [--jira <KEY>] [--quick] [--repo <path>] [--json] | start --branch <name|.> [--base <branch>] [--jira <KEY>] [--quick] [--repo <path>] [--json] | check [id] [--json] | verify [id] [--from <file>] [--json] | finish [id] [--json] | close [id] [--json] | show [id] [--json] | list [--json]',
  examples: [
    'harness investigate start --jira SHOP-140',
    'harness investigate start --pr https://github.com/acme/app/pull/7',
    'harness investigate start --branch .',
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

async function start(p: ReturnType<typeof parseArgv>, json: boolean): Promise<number> {
  const jiraKey = flagStr(p, 'jira');
  const questionFlag = flagStr(p, 'question');
  const fromFlag = flagStr(p, 'from');
  const all = ['jira', 'question', 'from', 'pr', 'branch'].filter((f) => p.flags[f] !== undefined);
  // a review may name its ticket: --pr <url> --jira <KEY>
  const review = all.includes('pr') !== all.includes('branch') && all.length === 2 && all.includes('jira');
  const given = review ? all.filter((f) => f !== 'jira') : all;
  if (given.length > 1) return usage(`use one of --jira <KEY>, --question "<text>", --from <file>, --pr <PR url>, --branch <name>, not ${given.map((g) => `--${g}`).join(' and ')}`);
  if (given[0] === 'pr') return startReview(p, json);
  if (given[0] === 'branch') return startLocalReview(p, json);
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
  return { id: inv.id, ok: res.ok, report: res.reportPath, problems: res.problems, notes: res.notes, counts: res.counts, inconclusive: res.inconclusive, secondReading: { reader: res.reader, held: res.held, downgraded: res.downgraded, removed: res.removed }, ...review };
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

function verify(inv: Investigation, p: ReturnType<typeof parseArgv>, json: boolean): number {
  if (inv.kind === 'review' && inv.review?.quick) {
    say(json, { id: inv.id, findings: [], quick: true, next: `harness investigate finish ${inv.id}` }, `Review ${inv.id} is a quick review: it has no second reading (for one, do the full review: ${restartLine(inv.review)}).\n\nNext: harness investigate finish ${inv.id}\n`);
    return 0;
  }
  const from = p.flags.from === undefined ? undefined : flagStr(p, 'from') || readerDraftPath(inv.id);
  // A reading starts from a report that passes on its own: the reader should not read a moving target.
  const res = checkInvestigation(inv, { verdicts: false });
  if (!res.ok || !res.parsed) {
    say(json, { ...checkJson(inv, res), accepted: false }, `The report does not pass the check yet, so there is nothing stable to read a second time.\n\n${renderCheck(inv, res)}`);
    return 1;
  }
  if (from === undefined) {
    if (!res.parsed.findings.length) {
      say(json, { id: inv.id, findings: [], next: `harness investigate finish ${inv.id}` }, `${inv.kind === 'review' ? 'Review' : 'Investigation'} ${inv.id} has no findings to read a second time (${inv.kind === 'review' ? 'the review found none' : 'the short answer is inconclusive'}).\n\nNext: harness investigate finish ${inv.id}\n`);
      return 0;
    }
    const posted = (res.review?.findings ?? []).map((f) => ({ n: f.n, path: f.path, from: f.from, to: f.to, body: !f.inline, lineText: f.lineText }));
    const prompt = verifyPrompt(inv, res.parsed, posted);
    instrument({ event: 'investigate.verify', ids: { investigation: inv.id, step: 'prompt' }, counts: { findings: res.parsed.findings.length } });
    say(json, { id: inv.id, prompt, findings: res.parsed.findings.map((f) => ({ n: f.n, id: f.id, label: f.level ? labelOf(f.level) : null, claim: f.claim })), verdictsFile: readerDraftPath(inv.id) }, prompt);
    return 0;
  }
  const file = readFieldFile(from, '--from');
  if ('error' in file) return usage(file.error);
  const acc = acceptVerdicts(inv, file.text, res.parsed, res.reportHash ?? '');
  if (!acc.ok) {
    instrument({ event: 'investigate.verify', ids: { investigation: inv.id, step: 'refused' }, counts: { problems: acc.problems.length } });
    say(json, { id: inv.id, accepted: false, problems: acc.problems }, `The verdicts were not accepted (${acc.problems.length} problem${acc.problems.length === 1 ? '' : 's'}):\n${acc.problems.map((x, i) => `${i + 1}. ${x}`).join('\n')}\n\nNext: fix the file, then run: harness investigate verify ${inv.id} --from "${from}"\n`);
    return 1;
  }
  saveVerdicts(acc.file);
  const n = (v: string) => acc.file.verdicts.filter((x) => x.verdict === v).length;
  instrument({ event: 'investigate.verify', ids: { investigation: inv.id, step: 'accepted' }, counts: { holds: n('holds'), notHolds: n('does not hold'), cannotTell: n('cannot tell') } });
  const L = [`Recorded the second reading of ${inv.id}: holds ${n('holds')}, does not hold ${n('does not hold')}, cannot tell ${n('cannot tell')}.`];
  const byId = new Map(res.parsed.findings.map((f) => [f.id, f]));
  for (const v of acc.file.verdicts.filter((x) => x.verdict !== 'holds')) L.push(`  Finding ${byId.get(v.id)?.n} ${v.verdict === 'cannot tell' ? 'cannot be told' : 'does not hold'}: ${v.why}`);
  for (const v of acc.file.verdicts.filter((x) => x.wording)) L.push(`  Finding ${byId.get(v.id)?.n} may sting its author: ${v.wording}`);
  for (const v of acc.file.verdicts.filter((x) => x.doubt)) L.push(`  Finding ${byId.get(v.id)?.n} holds, with a doubt about one detail: ${v.doubt}`);
  for (const v of acc.file.verdicts.filter((x) => x.place)) L.push(`  Finding ${byId.get(v.id)?.n} holds, and its comment belongs on ${v.place}: ${v.why}`);
  L.push('', 'If you are the second reader, you are done: stop here.', `Next (the session that wrote the report): harness investigate check ${inv.id}`);
  say(json, { id: inv.id, accepted: true, verdicts: acc.file.verdicts, next: `harness investigate check ${inv.id}` }, L.join('\n') + '\n');
  return 0;
}

function finish(inv: Investigation, json: boolean): number {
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
  L.push(`  Second reading: ${readerSummary(res)}.`);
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
  if (!isLocal) writeJson(draftPath, b.built.draft);
  const draftHash = isLocal ? undefined : sha256(fs.readFileSync(draftPath, 'utf8'));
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
  L.push(`  Second reading: ${rv.quick && res.reader === 'not checked a second time' ? 'none (a quick review has none)' : readerSummary(res)}.`);
  L.push(`Review (for the user to read): ${mdPath}`);
  if (!isLocal) L.push(`Draft (what would be posted):  ${draftPath}`);
  L.push(gone.note ? `  Note: ${gone.note}` : `  The ${isLocal ? 'review' : 'PR'} worktree was removed; your checkout was never changed.`);
  for (const n of res.notes) L.push(`  Note: ${n}`);
  L.push('');
  if (isLocal) {
    L.push(`Nothing was posted and nothing can be: this was a review of a local branch. Show the user the findings${rv.sensitive.length ? ' and the files that need their eyes' : ''} (the review file above).`);
    L.push('Fixing what it found is the user\'s call: ask before you change anything. After new commits, run the review again: harness investigate start --branch ' + rv.headRef);
    L.push('A review never authorizes merging or pushing; both stay with the user.');
    say(json, { id: inv.id, ok: true, finished: true, local: true, report: res.reportPath, review: mdPath, proposedVerdict: b.built.draft.proposedVerdict, counts: res.counts, comments: rc.inline, preExisting: rc.preExisting, byClass: rc.byClass, quick: rv.quick, secondReading: { reader: res.reader, held: res.held, downgraded: res.downgraded, removed: res.removed } }, L.join('\n') + '\n');
    return 0;
  }
  L.push(`Nothing was posted. Show the user the proposed verdict, the findings${rv.sensitive.length ? ' and the files that need their eyes' : ''}.`);
  L.push('To see exactly what would be posted:');
  L.push(`  ${send.dry}`);
  L.push('To post it as comments only, without a verdict (you may run it; the user approves the prompt):');
  L.push(`  ${send.agent}`);
  L.push('To post it with a verdict (the user runs one of these in a terminal; an agent cannot):');
  for (const u of send.user) L.push(`  ${u}`);
  L.push('A review never authorizes merging; merging stays with the user.');
  say(json, { id: inv.id, ok: true, finished: true, report: res.reportPath, review: mdPath, draft: draftPath, proposedVerdict: b.built.draft.proposedVerdict, counts: res.counts, comments: rc.inline, preExisting: rc.preExisting, byClass: rc.byClass, quick: rv.quick, secondReading: { reader: res.reader, held: res.held, downgraded: res.downgraded, removed: res.removed }, post: { dryRun: send.dry, asComments: send.agent, withVerdict: send.user } }, L.join('\n') + '\n');
  return 0;
}

/** `close`: give an investigation up. A review's worktree is removed; the record stays, and starting it again resumes it. */
function close(inv: Investigation, json: boolean): number {
  const what = inv.kind === 'review' ? 'Review' : 'Investigation';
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
  L.push(`  Its record and its folder are kept. Starting it again resumes it, with the repository state recorded at the first start${isReview(inv) ? `: ${restartLine(inv.review)}` : ''}.`);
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
  const p = parseArgv(argv, DEFAULT_BOOLEANS);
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
  if (sub === 'verify') return verify(picked.inv, p, json);
  if (sub === 'finish') return finish(picked.inv, json);
  if (sub === 'close') return close(picked.inv, json);
  return show(picked.inv, json);
}
