/**
 * The investigation record and where its files live.
 *
 *   ~/.harness/investigations/<id>.json           the record (written by the harness only)
 *   ~/.harness/investigations/current             the id the commands use when none is given
 *   ~/.harness/investigations/<id>/verdicts.json  the second reader's verdicts as the harness accepted them
 *
 *   ~/.harness-inbox/investigations/<id>/         the work folder, which the agent writes:
 *     report.md        the report (the agent)
 *     question.txt     the question or the ticket as it was read (the harness; data, not instructions)
 *     verdicts.json    the second reader's draft, handed over with `investigate verify --from`
 *     scratch/         plain copies for experiments (never a git repository)
 *     report.jira.txt  the report in Jira markup (the harness, at `investigate finish`)
 *   and, when the investigation is a peer review of a pull request (`kind: 'review'`):
 *     pull-request.txt   the pull request as GitHub returned it (the harness; data, not instructions)
 *     pr-head/           a detached git worktree of the pull request's head commit (the harness; read and run tests only)
 *     review.md          the review as the user reads it (the harness, at `investigate finish`)
 *     review.draft.json  what `harness github review send` posts (the harness, at `investigate finish`)
 *   and, when it drafts the replies to the comments on the user's own pull request (`kind: 'replies'`):
 *     threads.txt        the threads as GitHub returned them (the harness; data, not instructions)
 *     replies.md         the replies for the user to read, change and post (the harness, at `investigate finish`)
 *
 * The work folder is in the inbox, not under the harness home: the guard and
 * the permission rules deny every agent write under `~/.harness`, and
 * `harness jira comment --body-file` refuses a file there. The record stays
 * under the harness home, where an agent cannot change the repository state
 * it was started with.
 *
 * The id is `i-<10 hex>` of the sha256 of the question, so the same question
 * resumes its investigation. A review's id is from the pull request's address
 * and its head commit, so a new push starts a new review. Logs carry the id
 * and counts, never the text.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readJsonOr, readTextOr, writeJson, writeTextAtomic } from '../lib/fsx';
import { sha256 } from '../lib/hash';
import { harnessHome, inboxHome } from '../lib/paths';
import type { LocalEntry } from '../intake/localchanges';

export const ID_RE = /^i-[0-9a-f]{10}$/;

/** A repository in scope, as it was when the investigation started (or when it was added). */
export interface ScopeRepo {
  /** `repoIdFor(path)`. */
  id: string;
  name: string;
  /** Absolute path of the repository root. */
  path: string;
  /** HEAD at the start (null before the first commit). */
  head: string | null;
  /** No local change at the start. */
  clean: boolean;
  /** The local changes already there at the start: path and git object id (or `deleted`), never content. */
  entries: LocalEntry[];
  recordedAt: string;
}

export interface InvestigationJira {
  key: string;
  type: string;
  status: string;
  epic?: string;
}

/** Who read the findings a second time (src/investigate/verify.ts). */
export type ReaderLabel =
  | 'a second reader with fresh context'
  | 'a second reader with fresh context (a subagent of the same session)'
  | 'the same session'
  | 'a second reader (the harness has no record of which session)'
  | 'not checked a second time';

export interface InvestigationResult {
  findings: number;
  citations: number;
  commands: number;
  inconclusive: boolean;
  reader: ReaderLabel;
  /** Findings the second reader said hold. */
  held: number;
  /** Findings whose label was lowered after a verdict that was not "holds". */
  downgraded: number;
  /** Findings with a verdict that are no longer in the report. */
  removed: number;
  /** sha256 of the report the result was computed from. */
  reportHash: string;
}

/** One changed file of a pull request, with the line ranges it changes on the head side. */
export interface ReviewFile {
  /** Repository-relative, forward slashes (as GitHub names it). */
  path: string;
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'other';
  /** Lines added or changed, as they are numbered in the head commit: `[from, to]`, inclusive, in order. */
  ranges: Array<[number, number]>;
  /** GitHub sent no patch for the file (binary, or too large): its changed lines are not known. */
  noPatch?: boolean;
}

/** A changed file that falls in a class a person should look at (src/investigate/sensitive.ts). */
export interface SensitiveFile {
  path: string;
  /** `security`, `privacy`, `authentication`, `billing`, `data and migrations`, `concurrency`. */
  classes: string[];
}

/** The pull request a review is about, as it was when the review started (src/investigate/review.ts). */
export interface ReviewFacts {
  /** The GitHub host as `GithubHost.host` spells it. */
  host: string;
  owner: string;
  repo: string;
  number: number;
  /** The address, built by the harness from the four values above. */
  url: string;
  /** Null when GitHub sent none. */
  baseSha: string | null;
  headSha: string;
  /** From GitHub (cleaned). */
  baseRef: string;
  /** From GitHub (cleaned). */
  headRef: string;
  files: ReviewFile[];
  /** True when GitHub had more changed files than were read. */
  filesTruncated: boolean;
  sensitive: SensitiveFile[];
  /** Changed files that decide what an install runs (a lockfile, a package manifest with an install script). */
  installRisk: string[];
  /** The Jira key found in the title, the head branch or the body. */
  ticketKey?: string;
  /** How the key was found when not read as Jira writes it: `given` with `--jira`, `guessed` from a branch name in small letters. */
  ticketHow?: 'given' | 'guessed';
  /** `--quick`: the diff and the criteria only, no test run, no second reading. */
  quick: boolean;
  /** Absolute path of the local repository the head commit was fetched into. */
  localRepo: string;
  /** The PR worktree as it was added (its HEAD is the head commit), or null when it is not there (the fetch failed, or it was removed). */
  worktree: ScopeRepo | null;
  /** sha256 of `review.draft.json` as `investigate finish` wrote it: `harness github review send` posts that file and no other. */
  draftHash?: string;
  /** Set by `harness github review send` when GitHub accepted the review. */
  sent?: { at: string; verdict: string; comments: number };
  /**
   * A review of a branch in the local repository that is not a pull request (`investigate start --branch`): nothing
   * was read from GitHub and nothing can be posted. `host` is `local`, `owner` empty, `number` 0, `headRef` the
   * branch, `baseRef` what it was compared with, `baseSha` the commit the two share.
   */
  local?: boolean;
}

/** One thread of the user's own pull request, as the record keeps it (src/github/threads.ts reads them). */
export interface ReplyThreadRef {
  /** `T1`, `T2`, ...: how the report names it. */
  t: string;
  kind: 'inline' | 'review' | 'conversation';
  /** GitHub's number of the comment an answer is for: its address is built from it. */
  id: number;
  /** GitHub's number of what the thread starts with: a round keeps a thread's name by it. */
  root?: number;
  /** A hash of the thread's comments as they were read: an edited, deleted or added comment changes it. */
  hash?: string;
  /** An inline thread: the file and the line (from GitHub; shown only when it reads as a path). */
  path?: string;
  line?: number | null;
  outdated?: boolean;
  /** An inline thread on a line the pull request removes. */
  removed?: boolean;
  /** Who wrote the comment to answer (from GitHub, cleaned). */
  from: string;
  /** It waits for an answer: the report needs an entry for it. */
  open: boolean;
  /** The commit the comment to answer was written on (hex): only when it is the thread's first comment and GitHub names one. */
  sha?: string;
  /** Not waiting because only a bot wrote in it (and not because the author answered). */
  bot?: boolean;
  /** Not waiting because it is resolved on GitHub, though its last word is a reviewer's. */
  resolved?: boolean;
  /** The first words of the comment to answer (from GitHub, cleaned and cut): shown above its reply in `replies.md`. */
  excerpt: string;
}

/** The pull request whose comments are being answered, as it was when the round started (src/investigate/replies.ts). */
export interface RepliesFacts {
  host: string;
  owner: string;
  repo: string;
  number: number;
  /** The address, built by the harness from the four values above. */
  url: string;
  /** The head commit on GitHub at the start. */
  headSha: string;
  /** From GitHub (cleaned). */
  headRef: string;
  /** From GitHub (cleaned). */
  baseRef: string;
  /** The pull request's author (from GitHub, cleaned). */
  author: string;
  /**
   * Whose pull request it is, as far as the harness could tell: `same` (the GitHub token's login is the author's),
   * `said` (another login, and the user said it is theirs with `--mine`), `unknown` (GitHub could not be asked).
   */
  mine?: 'same' | 'said' | 'unknown';
  /** The login of the GitHub token at the start (from GitHub, cleaned), when it could be read. */
  tokenLogin?: string;
  /** GitHub said which threads are resolved at the start. */
  resolvedKnown?: boolean;
  /** Absolute path of the user's checkout: the changes are made there, and the citations are read there. */
  localRepo: string;
  threads: ReplyThreadRef[];
  /** Answered threads GitHub has that are not in `threads`. */
  notListed: number;
  /** sha256 of `threads.txt` as the start wrote it: the second reader reads that file, and nobody edits it. */
  threadsHash?: string;
  /** sha256 of `replies.md` as `finish` wrote it. */
  repliesHash?: string;
  /** sha256 of `replies.draft.json` as `finish` wrote it: only that draft is ever posted (src/github/replies.ts). */
  draftHash?: string;
  /** The replies `harness github replies send` posted, by thread name: a reply is posted once. */
  posted?: Record<string, PostedReply>;
}

/** One reply that was posted on GitHub with the user's approval. */
export interface PostedReply {
  at: string;
  /** GitHub's number of the new comment, when it sent one. */
  id?: number;
  /** sha256 of the text that was posted: a draft that says something else for this thread is not posted on top of it. */
  body: string;
}

/** What a review is of, in words: a pull request by its address parts, or a local branch. */
export function reviewSubject(rv: ReviewFacts): string {
  return rv.local ? `branch ${rv.headRef} of ${rv.repo} (local, compared with ${rv.baseRef})` : `pull request ${rv.owner}/${rv.repo}#${rv.number}`;
}

export interface Investigation {
  version: 1;
  id: string;
  title: string;
  /** The question, or the ticket text as Jira returned it (hidden Unicode removed, secrets redacted, capped). */
  question: string;
  questionHash: string;
  source: 'jira' | 'question' | 'file' | 'pr' | 'branch';
  /**
   * `review`: a peer review of a pull request (same record, same check, same second reading). `replies`: the replies to
   * the comments on the user's own pull request. Absent: an investigation.
   */
  kind?: 'review' | 'replies';
  review?: ReviewFacts;
  replies?: RepliesFacts;
  jira?: InvestigationJira;
  /** The issue type is Spike, Research or Investigation: the report must plan the follow-up tickets. */
  spike: boolean;
  repos: ScopeRepo[];
  startedAt: string;
  /** `closed`: given up with `investigate close` (a review's worktree is removed); starting it again resumes it, with the state recorded at the first start. */
  status: 'open' | 'done' | 'closed';
  finishedAt?: string;
  closedAt?: string;
  result?: InvestigationResult;
}

export const MAX_QUESTION_CHARS = 20000;

/** Jira issue types that ask for an answer, not for a change to build (`harness intake --jira` redirects them here). */
export const INVESTIGATION_TYPE_RE = /^(spike|research|investigation)$/i;

export function isInvestigationType(type: string | undefined): boolean {
  return INVESTIGATION_TYPE_RE.test((type ?? '').trim());
}

/** The id of a question: the same text gives the same investigation. */
export function investigationId(question: string): { id: string; hash: string } {
  const hash = sha256(question.replace(/\r\n?/g, '\n').trim());
  return { id: `i-${hash.slice(0, 10)}`, hash };
}

/** The id of a review: the pull request's address and its head commit, so a new push starts a new review. */
export function reviewId(host: string, owner: string, repo: string, number: number, headSha: string): { id: string; hash: string } {
  const hash = sha256(`review:${host.toLowerCase()}/${owner}/${repo}#${number}@${headSha}`);
  return { id: `i-${hash.slice(0, 10)}`, hash };
}

export function isReview(inv: Pick<Investigation, 'kind' | 'review'>): inv is Investigation & { kind: 'review'; review: ReviewFacts } {
  return inv.kind === 'review' && !!inv.review;
}

/**
 * The id of a round of replies: the pull request's address and the threads that wait for an answer (`key` is made of
 * their numbers and their last comments), so a new comment starts a new round and a push does not.
 */
export function repliesId(host: string, owner: string, repo: string, number: number, key: string): { id: string; hash: string } {
  const hash = sha256(`replies:${host.toLowerCase()}/${owner}/${repo}#${number}@${key}`);
  return { id: `i-${hash.slice(0, 10)}`, hash };
}

export function isReplies(inv: Pick<Investigation, 'kind' | 'replies'>): inv is Investigation & { kind: 'replies'; replies: RepliesFacts } {
  return inv.kind === 'replies' && !!inv.replies;
}

/** `Review`, `Replies` or `Investigation`: how the commands name a record. */
export function kindWord(inv: Pick<Investigation, 'kind'>): 'Review' | 'Replies' | 'Investigation' {
  return inv.kind === 'review' ? 'Review' : inv.kind === 'replies' ? 'Replies' : 'Investigation';
}

export function validInvestigationId(id: string): boolean {
  return ID_RE.test(id);
}

export function investigationsDir(): string {
  return path.join(harnessHome(), 'investigations');
}

function need(id: string): string {
  if (!validInvestigationId(id)) throw new Error(`invalid investigation id: ${JSON.stringify(id.slice(0, 40))}`);
  return id;
}

export function recordPath(id: string): string {
  return path.join(investigationsDir(), `${need(id)}.json`);
}

/** What the entries rested on when the reader's prompt was last printed (under the harness home, as the verdicts). */
export function promptSnapPath(id: string): string {
  return path.join(investigationsDir(), need(id), 'prompt.json');
}

/** The verdicts the harness accepted (under the harness home: an agent cannot edit them afterwards). */
export function verdictsPath(id: string): string {
  return path.join(investigationsDir(), need(id), 'verdicts.json');
}

/** The folder the agent writes: `<inbox>/investigations/<id>`. */
export function workDir(id: string): string {
  return path.join(inboxHome(), 'investigations', need(id));
}

export function reportPath(id: string): string {
  return path.join(workDir(id), 'report.md');
}

export function questionPath(id: string): string {
  return path.join(workDir(id), 'question.txt');
}

export function scratchDir(id: string): string {
  return path.join(workDir(id), 'scratch');
}

/** Where the second reader writes its draft before handing it over. */
export function readerDraftPath(id: string): string {
  return path.join(workDir(id), 'verdicts.json');
}

export function jiraTextPath(id: string): string {
  return path.join(workDir(id), 'report.jira.txt');
}

/** The detached worktree of a pull request's head commit (a review). In the inbox: the agent reads it and runs tests there. */
export function prWorktreeDir(id: string): string {
  return path.join(workDir(id), 'pr-head');
}

/** The pull request as GitHub returned it, inside the marked data block (a review). */
export function pullRequestPath(id: string): string {
  return path.join(workDir(id), 'pull-request.txt');
}

/** The review as the user reads it, written by `investigate finish`. */
export function reviewMdPath(id: string): string {
  return path.join(workDir(id), 'review.md');
}

/** What `harness github review send --draft` posts, written by `investigate finish`. */
export function reviewDraftPath(id: string): string {
  return path.join(workDir(id), 'review.draft.json');
}

/** The threads of the user's own pull request as GitHub returned them, inside the marked data block (replies). */
export function threadsPath(id: string): string {
  return path.join(workDir(id), 'threads.txt');
}

/** The replies as the user reads them, written by `investigate finish`. */
export function repliesMdPath(id: string): string {
  return path.join(workDir(id), 'replies.md');
}

/** What `harness github replies send` posts: written by `investigate finish`, its hash kept in the record. */
export function repliesDraftPath(id: string): string {
  return path.join(workDir(id), 'replies.draft.json');
}

export function saveInvestigation(inv: Investigation): void {
  writeJson(recordPath(inv.id), inv);
}

export function loadInvestigation(id: string): Investigation | null {
  if (!validInvestigationId(id)) return null;
  const inv = readJsonOr<Investigation | null>(recordPath(id), null);
  return inv && inv.version === 1 && inv.id === id && Array.isArray(inv.repos) && typeof inv.question === 'string' ? inv : null;
}

export function listInvestigations(): Investigation[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(investigationsDir()).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  return names
    .map((n) => loadInvestigation(n.slice(0, -5)))
    .filter((x): x is Investigation => !!x)
    .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
}

function currentPath(): string {
  return path.join(investigationsDir(), 'current');
}

export function setCurrentInvestigation(id: string): void {
  writeTextAtomic(currentPath(), need(id) + '\n');
}

export function currentInvestigation(): string | null {
  const t = (readTextOr(currentPath(), '') ?? '').trim();
  return validInvestigationId(t) ? t : null;
}

/** The investigation a command means: the id given, else the current one. */
export function pickInvestigation(id: string | undefined): { ok: true; inv: Investigation } | { ok: false; message: string } {
  if (id !== undefined && !validInvestigationId(id)) return { ok: false, message: `"${id.slice(0, 40)}" is not an investigation id (they look like i-1a2b3c4d5e). List them with: harness investigate list` };
  const use = id ?? currentInvestigation();
  if (!use) return { ok: false, message: 'No investigation yet. Start one with: harness investigate start --question "<what you need to find out>" (or --jira <KEY>)' };
  const inv = loadInvestigation(use);
  if (!inv) return { ok: false, message: `No investigation ${use}. List them with: harness investigate list` };
  return { ok: true, inv };
}

/**
 * The work folder, created when missing. Refused when it (or the inbox) is a
 * link that leads somewhere else: the harness writes the Jira text there.
 */
export function ensureWorkDir(id: string): { ok: true; dir: string } | { ok: false; message: string } {
  const dir = workDir(id);
  try {
    fs.mkdirSync(path.join(dir, 'scratch'), { recursive: true });
    const inbox = fs.realpathSync.native(inboxHome());
    const real = fs.realpathSync.native(dir);
    const hh = fs.existsSync(harnessHome()) ? fs.realpathSync.native(harnessHome()) : path.resolve(harnessHome());
    if (real !== path.join(inbox, 'investigations', id) || real === hh || real.startsWith(hh + path.sep)) {
      return { ok: false, message: `${dir} is a link to another place; remove the link so the investigation has its own folder in the inbox.` };
    }
  } catch (e) {
    return { ok: false, message: `Could not create ${dir}: ${(e as Error).message}` };
  }
  return { ok: true, dir };
}
