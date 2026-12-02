/**
 * The brief: intake output and its store.
 *
 *   ~/.harness/briefs/<id>.json        BriefFile (a superset of Brief in types.ts)
 *   ~/.harness/runs/<repoId>/current-task   the task id the gate and the write-up use
 *   ~/.harness/runs/<repoId>/<taskId>/      run folder (phase.json, evidence.json, writeup.md)
 *
 * The ticket text is stored only as parsed fields inside the brief (title,
 * description, criteria); its sha256 is the only trace that goes to logs. The
 * brief id is derived from that hash (`t-<10 hex>`), never from the ticket's
 * own key.
 *
 * `assemble` runs classification, the ambiguity gate, the size gate and the
 * plan lint over the stored criteria; `answerQuestion` records an answer and
 * re-runs `assemble`, so an answer re-classifies its criterion.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Brief, Criterion, CriterionKind, HarnessConfig } from '../types';
import { readJsonOr, readTextOr, writeJson, writeTextAtomic } from '../lib/fsx';
import { harnessHome, runsDir } from '../lib/paths';
import { repoIdFor } from '../lib/config';
import { headSha, isGitRepo } from '../lib/git';
import { stripHiddenUnicode } from '../lib/unicode';
import { redactText } from '../lib/redact';
import { parseTicket, type CriterionSource, type TicketFormat, LOW_CONFIDENCE } from './parse';
import {
  applyTicketEndpoint,
  checkFor,
  classifyKind,
  pickTicketEndpoint,
  ticketEndpoints,
  ticketMethods,
  earsRewrite,
  extractFacts,
  forksFor,
  methodForProse,
  mapCriterionRepos,
  mentionsRepo,
  repoInfos,
  testCommand,
  type CheckOrigin,
  type CriterionFacts,
  type RepoInfo,
  type RepoMatch,
  type TicketEndpoint,
  type Unclear,
} from './classify';
import { ambiguityGate, lintBrief, questionKey, questionLine, resolveAnswer, unattendedOption, type Observation, type Question } from './ambiguity';
import { planUnits, UNMAPPED } from './units';
import {
  kindSignal,
  learnedFrom,
  lessonScope,
  listIntakeLessons,
  markLessonsUsed,
  methodSignal,
  namedRouteSignal,
  recordDecisions,
  repoSignal,
  routeKey,
  statusSignal,
  usableLesson,
  type DecisionEvent,
  type IntakeDecision,
  type IntakeLesson,
  type LearnSettings,
} from '../learn/answers';
import { fitsHome, homeRepo, namesAnotherRepo, ownerSearchCommand, placeByRole, serverOverCallers, settleTie } from './place';
import { namedEndpoint, registeredMethod, registeredMethods, routeNameSearch, ticketMethodApplies, type NamedEndpoint } from './endpoints';

export interface CriterionMeta {
  /** The ticket's own label (AC3, 2, b) when it had one. */
  label?: string;
  source: CriterionSource;
  /** How sure the parser is that this line is a criterion. */
  parseConfidence: number;
  /** How sure the classifier is about the kind. */
  kindConfidence: number;
  reasons: string[];
  repos: string[];
  repoHow: RepoMatch['how'];
  facts: CriterionFacts;
  /** Where each part of the check came from: method, route, status, repository, test runner (one short phrase each). */
  why?: string[];
  /** A criterion placed in several repositories: the test command of each (`repo` is the repository's name). */
  runs?: Array<{ repo: string; command: string }>;
  /** What `harness correct` set on this criterion, in words, with the reason given. */
  corrected?: string;
  /**
   * The general signals a lesson about this criterion's check is filed under (src/learn/answers.ts): what an
   * answer or a correction of it is remembered by. Route prefixes, rule names, repository ids; never its text.
   */
  signals?: LearnSignals;
  /** Parts of the check taken from earlier answers or corrections instead of asking (each is also an assumption of the brief). */
  learned?: Array<{ decision: IntakeDecision; lesson: string; answer: string }>;
}

export interface LearnSignals {
  repo?: string;
  kind?: string;
  /** The criterion's route as a lesson names it, and the method its check uses. */
  route?: string;
  method?: string;
  /** The route as the ticket names it, when it names it by its last part only. */
  named?: string;
  /** The number of the question whose answer placed the criterion, or gave its method. */
  repoAnswer?: number;
  methodAnswer?: number;
}

/** What `harness correct` may set on one criterion's check. */
export interface CorrectionSet {
  /** Absolute path of the repository the criterion's change and check go in. */
  repo?: string;
  method?: string;
  path?: string;
  status?: number;
  kind?: 'unit' | 'api' | 'db';
  /**
   * An existing test that already proves the criterion: its repository-relative file and the test's own name.
   * `weak`: the file names none of the criterion's routes or tables, so the link rests on the reason alone
   * (the brief and the write-up say so).
   */
  existingTest?: { file: string; name?: string; weak?: boolean };
  /** The criterion already holds at the base commit: its test passes before the change and must keep passing. */
  keepsPassing?: boolean;
}

/** One correction of a criterion's check, kept on the brief so every rebuild applies it and the write-up shows it. */
export interface Correction {
  criterionId: string;
  set: CorrectionSet;
  reason: string;
  at: string;
  /** `agent`: made by an agent on its own (intake.agentCorrections allow), with no person approving it. */
  by?: 'agent';
}

export interface Clarification {
  n: number;
  key: string;
  criterionId?: string;
  topic: string;
  q: string;
  a: string;
  at: string;
  /** The recommended option, taken because no one was there to answer; a person's answer replaces it. */
  unattended?: boolean;
  /** With `unattended`: the options and the recommended index, so the question can stay listed after its criterion is classified. */
  options?: string[];
  recommended?: number;
}

export interface BriefFile extends Brief {
  version: 1;
  source: 'ticket' | 'ledger';
  format: TicketFormat;
  /** True when the criteria were read from prose (no criteria list in the ticket). */
  inferred: boolean;
  codeBlocks: number;
  hiddenRemoved: number;
  criteriaMeta: Record<string, CriterionMeta>;
  /** The open batch (at most 5). */
  questionDetails: Question[];
  /** Blocking questions waiting for a later batch. */
  queued: Question[];
  /** Criteria whose work waits for an answer (at most 3). */
  markers: string[];
  observations: Observation[];
  clarifications: Clarification[];
  /** Criteria removed by an answer. */
  dropped: Criterion[];
  repoMap: {
    /** Repos the ticket as a whole mentions. */
    ticket: string[];
    byCriterion: Record<string, string[]>;
    repos: Record<string, { name: string; path: string }>;
  };
  landingOrder: string[];
  unitEstimates: Record<string, number>;
  /** HEAD of each mapped repo at intake (the base commit unless the gate records another). */
  baseShas: Record<string, string>;
  /** Plan-lint problems; empty when the brief is complete. */
  lint: string[];
  updatedAt: string;
  /** The Jira issue key when the ticket was read with `--jira` / `--jira-next` (used by `harness jira comment`). */
  jiraKey?: string;
  /** The repository the user named with `--repo`; it keeps winning over the guesses when the brief is rebuilt. */
  pinnedRepo?: string;
  /** All repositories named with `--repo` when there were several (the first is `pinnedRepo`). */
  pinnedRepos?: string[];
  /** Repositories added after intake (`harness intake add-repo`), when the work turned out to need them. */
  addedRepos?: AddedRepo[];
  /**
   * The task's own working copies (git worktrees on the task branch), made by intake when a repository folder
   * was busy (src/intake/workcopy.ts). The task works in `path` instead of `repo`: `taskRepoPath` below is the
   * one place that decides it, and every repository id and path of the brief follows from it.
   */
  workingCopies?: WorkingCopy[];
  /** Where the ticket's routes, tables, paths and identifiers were found in the code (src/intake/scout.ts). */
  scout?: ScoutResult;
  /** The issue's Jira fields as `intake --jira` read them (names and keys, no description; D7). */
  jira?: BriefJira;
  /** Corrections of single checks (`harness correct`), oldest first; a later one of the same field wins. */
  corrections?: Correction[];
  /** The tests linked to each criterion (`harness gate link`): kept across rebuilds, applied to the criterion's check. */
  testLinks?: Record<string, Array<{ file: string; name: string }>>;
}

/**
 * The facts of the Jira issue a brief was read from, as one `intake --jira` GET
 * returned them: type, status, epic, team, sprint, points, components, fix
 * versions, labels and people. Draft defaults and the brief's Epic block read
 * these, never Jira (the Epic block itself is computed at print time from the
 * local cache, src/jira/context.ts).
 */
export interface BriefJira {
  key: string;
  project: string;
  type: string;
  status: string;
  statusCategory?: 'new' | 'indeterminate' | 'done';
  epic?: { key: string; summary?: string };
  team?: { id?: string; name: string };
  sprint?: { id?: number; name: string };
  storyPoints?: number;
  priority?: string;
  components: string[];
  fixVersions: string[];
  labels: string[];
  assignee?: { name: string; id?: string };
  reporter?: { name: string; id?: string };
  readAt: string;
}

/** One working copy of a task: a git worktree of `repo` at `path`, on the task's branch. */
export interface WorkingCopy {
  /** Absolute path of the repository folder the copy was made from (the main checkout). */
  repo: string;
  /** The repository's name (the copy's own folder is named after the task). */
  name: string;
  /** Absolute path of the working copy: where the task works. */
  path: string;
  branch: string;
  /** The commit the branch started at (the tip of the default branch then). */
  base: string;
  /** Why a copy was made, completing "because ...". */
  reason: string;
  createdAt: string;
  /** How the dependencies were installed there: the command, and whether it worked. Absent when nothing was to install. */
  install?: { command: string; ok: boolean; detail?: string };
  /** The git-ignored local files the harness copied in from the repository folder (`worktrees.copyFiles`): repository-relative names, never content. */
  localFiles?: string[];
  /** Set when the copy was removed (`harness worktree remove|clean`); the task then resolves to `repo` again. */
  removedAt?: string;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/** The task's working copy of a repository folder (or the copy at that very path), when it has one that still stands. */
export function workingCopyFor(copies: readonly WorkingCopy[] | undefined, repoPath: string): WorkingCopy | undefined {
  return (copies ?? []).find((c) => !c.removedAt && (samePath(c.repo, repoPath) || samePath(c.path, repoPath)));
}

/**
 * Where a task works on a repository: its own working copy when it has one, else the repository folder.
 * This is the single place a task's repository path is resolved. `assemble` passes every repository through
 * it, so the brief's repository ids, paths, units, base commits and test commands all name the working copy,
 * and the gate, verify, land and the write-up (which read the brief and the folder they run in) follow.
 */
/**
 * A lesson names a repository by the id of its main folder, never of a task's working copy (a copy has an id of its
 * own and is gone when the task is): the id of the main folder for an id that may be a copy's, and back.
 */
function mainRepoId(copies: readonly WorkingCopy[] | undefined, id: string): string {
  const c = (copies ?? []).find((x) => repoIdFor(x.path) === id);
  return c ? repoIdFor(c.repo) : id;
}
function taskRepoId(copies: readonly WorkingCopy[] | undefined, id: string): string {
  // a copy that was removed is no longer where the task works: the task is back in the main folder
  const c = (copies ?? []).find((x) => !x.removedAt && repoIdFor(x.repo) === id);
  return c ? repoIdFor(c.path) : id;
}

export function taskRepoPath(copies: readonly WorkingCopy[] | undefined, repoPath: string): string {
  return workingCopyFor(copies, repoPath)?.path ?? path.resolve(repoPath);
}

/** Repository facts with the task's working copies in place of their folders (the name and aliases stay the repository's). */
export function inWorkingCopies(infos: RepoInfo[], copies: readonly WorkingCopy[] | undefined): RepoInfo[] {
  if (!(copies ?? []).some((c) => !c.removedAt)) return infos;
  const out = new Map<string, { info: RepoInfo; named: boolean }>();
  for (const r of infos) {
    const c = workingCopyFor(copies, r.path);
    const info: RepoInfo = c ? { ...r, id: repoIdFor(c.path), path: c.path, name: samePath(r.path, c.repo) ? r.name : c.name, aliases: [...new Set([...r.aliases, c.name])] } : r;
    // the repository's own entry (its name, its aliases) wins over an entry made from the copy's folder
    const named = !!c && samePath(r.path, c.repo);
    const prev = out.get(info.id);
    if (!prev || (named && !prev.named)) out.set(info.id, { info, named });
  }
  return [...out.values()].map((x) => x.info);
}

export interface AddedRepo {
  /** Absolute path of the repository. */
  path: string;
  /** Criteria that also need a change there; empty for a supporting change with no criterion of its own. */
  criteria: string[];
  reason: string;
  at: string;
}

export interface IntakeContext {
  config: Pick<HarnessConfig, 'repos'>;
  /** `--repo` or the git root of the working directory. */
  defaultRepoPath?: string;
  /**
   * `--repo` given explicitly: the user said which repository the ticket is
   * in, so it wins over the guesses (a path, resource or the ticket as a
   * whole); only a criterion that names another repository by name goes there.
   */
  repoPinned?: boolean;
  /** More repositories named with repeated `--repo`; the ticket's criteria are placed among these and `defaultRepoPath`. */
  extraRepoPaths?: string[];
  /** Search the code again instead of reusing the brief's stored scout (`harness intake scout`). */
  rescout?: boolean;
  /** Skip the code search (tests of other parts). */
  noScout?: boolean;
  now?: Date;
  /**
   * No one is there to answer (`harness intake --unattended`, `HARNESS_UNATTENDED=1`, the personal runner):
   * a blocking question takes its recommended option, recorded as an assumption, and does not hold its criterion open.
   */
  unattended?: boolean;
  /** The Jira issue key the ticket came from. */
  jiraKey?: string;
  /** The issue's Jira fields read with it. */
  jira?: BriefJira;
  /**
   * Remember answers and corrections, and use them in place of the same question later (`intake.learn`,
   * `intake.learnAfter`; src/learn/answers.ts). Absent: nothing is recorded and nothing learned is used.
   */
  learn?: LearnSettings;
  /** Force an id (ledger tasks use their own id). */
  id?: string;
  source?: 'ticket' | 'ledger';
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function validId(id: string): boolean {
  return ID_RE.test(id) && !id.includes('..');
}

export function briefsDir(): string {
  return path.join(harnessHome(), 'briefs');
}

export function briefPath(id: string): string {
  if (!validId(id)) throw new Error(`invalid brief id: ${JSON.stringify(id.slice(0, 40))}`);
  return path.join(briefsDir(), `${id}.json`);
}

export function saveBrief(b: BriefFile): void {
  writeJson(briefPath(b.id), b);
}

export function loadBrief(id: string): BriefFile | null {
  if (!validId(id)) return null;
  const b = readJsonOr<BriefFile | null>(briefPath(id), null);
  return b && b.version === 1 && Array.isArray(b.criteria) ? b : null;
}

export function listBriefs(): BriefFile[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(briefsDir()).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  return names
    .map((n) => loadBrief(n.slice(0, -5)))
    .filter((b): b is BriefFile => !!b)
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

export function runDir(repoId: string, taskId: string): string {
  if (!validId(repoId) || !validId(taskId)) throw new Error('invalid repo or task id');
  return path.join(runsDir(), repoId, taskId);
}

export function currentTaskPath(repoId: string): string {
  if (!validId(repoId)) throw new Error('invalid repo id');
  return path.join(runsDir(), repoId, 'current-task');
}

export function setCurrentTask(repoId: string, taskId: string): void {
  if (!validId(taskId)) throw new Error('invalid task id');
  writeTextAtomic(currentTaskPath(repoId), taskId + '\n');
}

export function getCurrentTask(repoId: string): string | null {
  const t = (readTextOr(currentTaskPath(repoId), '') ?? '').trim();
  return t && validId(t) ? t : null;
}

export function briefIdFor(hash: string): string {
  return `t-${hash.slice(0, 10)}`;
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

interface Seed {
  id: string;
  ticketHash: string;
  title: string;
  description: string;
  createdAt: string;
  source: 'ticket' | 'ledger';
  format: TicketFormat;
  inferred: boolean;
  codeBlocks: number;
  hiddenRemoved: number;
  criteria: Array<{ id: string; text: string; label?: string; source: CriterionSource; parseConfidence: number }>;
  clarifications: Clarification[];
  dropped: Criterion[];
  baseShas: Record<string, string>;
  jiraKey?: string;
  pinnedRepo?: string;
  pinnedRepos?: string[];
  addedRepos?: AddedRepo[];
  workingCopies?: WorkingCopy[];
  scout?: ScoutResult;
  jira?: BriefJira;
  corrections?: Correction[];
  testLinks?: Record<string, Array<{ file: string; name: string }>>;
  /** The ticket was read again (`harness intake`), as opposed to a rebuild of the stored brief. */
  reintake?: boolean;
}

/** Parse a pasted ticket and build the brief. */
export function buildBrief(text: string, ctx: IntakeContext): BriefFile {
  const parsed = parseTicket(text);
  const now = (ctx.now ?? new Date()).toISOString();
  const id = ctx.id ?? briefIdFor(parsed.hash);
  const previous = loadBrief(id);
  const seed: Seed = {
    id,
    ticketHash: parsed.hash,
    // secret-shaped text never reaches a brief: it is printed, stored and copied into the write-up
    title: redactText(parsed.title),
    description: redactText(parsed.description),
    createdAt: previous?.createdAt ?? now,
    source: ctx.source ?? 'ticket',
    format: parsed.format,
    inferred: parsed.inferred,
    codeBlocks: parsed.codeBlocks,
    hiddenRemoved: parsed.hiddenRemoved,
    criteria: parsed.criteria.map((c, i) => ({ id: `AC${i + 1}`, text: redactText(c.text), ...(c.label ? { label: c.label } : {}), source: c.source, parseConfidence: c.confidence })),
    // Re-intake of the same text keeps the answers already given.
    clarifications: previous && previous.ticketHash === parsed.hash ? previous.clarifications : [],
    dropped: previous && previous.ticketHash === parsed.hash ? previous.dropped : [],
    baseShas: previous && previous.ticketHash === parsed.hash ? previous.baseShas : {},
    ...((ctx.jiraKey ?? (previous && previous.ticketHash === parsed.hash ? previous.jiraKey : undefined)) ? { jiraKey: (ctx.jiraKey ?? previous?.jiraKey) as string } : {}),
    ...(ctx.repoPinned && ctx.defaultRepoPath
      ? { pinnedRepo: ctx.defaultRepoPath, ...(ctx.extraRepoPaths?.length ? { pinnedRepos: [ctx.defaultRepoPath, ...ctx.extraRepoPaths] } : {}) }
      : previous && previous.ticketHash === parsed.hash && previous.pinnedRepo
        ? { pinnedRepo: previous.pinnedRepo, ...(previous.pinnedRepos?.length ? { pinnedRepos: previous.pinnedRepos } : {}) }
        : {}),
    ...(previous && previous.ticketHash === parsed.hash && previous.addedRepos?.length ? { addedRepos: previous.addedRepos } : {}),
    // the task keeps the working copies it already has (the same ticket read again works where it worked)
    ...(previous?.workingCopies?.length ? { workingCopies: previous.workingCopies } : {}),
    ...(previous && previous.ticketHash === parsed.hash && previous.scout ? { scout: previous.scout } : {}),
    ...((ctx.jira ?? (previous && previous.ticketHash === parsed.hash ? previous.jira : undefined)) ? { jira: (ctx.jira ?? previous?.jira) as BriefJira } : {}),
    reintake: true,
    // a correction outlives a re-intake of the same text (it was a person's decision about this ticket)
    ...(previous && previous.ticketHash === parsed.hash && previous.corrections?.length ? { corrections: previous.corrections } : {}),
    ...(previous && previous.ticketHash === parsed.hash && previous.testLinks && Object.keys(previous.testLinks).length ? { testLinks: previous.testLinks } : {}),
  };
  return assemble(seed, ctx, now);
}

function seedOf(b: BriefFile): Seed {
  return {
    id: b.id,
    ticketHash: b.ticketHash,
    title: b.title,
    description: b.description,
    createdAt: b.createdAt,
    source: b.source,
    format: b.format,
    inferred: b.inferred,
    codeBlocks: b.codeBlocks,
    hiddenRemoved: b.hiddenRemoved,
    criteria: b.criteria
      .filter((c) => !b.dropped.some((d) => d.id === c.id))
      .map((c) => {
        const m = b.criteriaMeta[c.id];
        return { id: c.id, text: c.text, ...(m?.label ? { label: m.label } : {}), source: m?.source ?? 'list', parseConfidence: m?.parseConfidence ?? 0.95 };
      }),
    clarifications: b.clarifications,
    dropped: b.dropped,
    baseShas: b.baseShas,
    ...(b.jiraKey ? { jiraKey: b.jiraKey } : {}),
    ...(b.pinnedRepo ? { pinnedRepo: b.pinnedRepo } : {}),
    ...(b.pinnedRepos?.length ? { pinnedRepos: b.pinnedRepos } : {}),
    ...(b.addedRepos?.length ? { addedRepos: b.addedRepos } : {}),
    ...(b.workingCopies?.length ? { workingCopies: b.workingCopies } : {}),
    ...(b.scout ? { scout: b.scout } : {}),
    ...(b.jira ? { jira: b.jira } : {}),
    ...(b.corrections?.length ? { corrections: b.corrections } : {}),
    ...(b.testLinks && Object.keys(b.testLinks).length ? { testLinks: b.testLinks } : {}),
  };
}

import { scout as scoutRepos, scoutTerms, SCOUT_VERSION, type ScoutResult } from './scout';

/** Topics whose answer is read as part of the criterion's text (a number, a meaning, an endpoint written as `GET /path`). */
const FACT_TOPICS = new Set(['meaning', 'measure', 'route']);

const REPO_HOW: Record<string, string> = {
  mention: 'the criterion names it',
  path: 'the criterion names a path inside it',
  resource: "its name matches the criterion's route, table or a word of it",
  ticket: 'the only repository the ticket names',
  default: 'the repository intake ran in',
  'only-repo': 'the only repository configured',
  given: 'given with --repo',
  learned: 'learned from earlier answers',
  none: 'not found',
  role: 'assumed from what the repository is',
  inherited: "assumed: the repository of the ticket's other criteria",
};

/** How a correction no person approved is marked in the brief and the write-up. */
export const BY_AGENT = 'set by the agent, not approved by a person';
/** The `harness correct` flag that overturns a learned part of a check. */
const CORRECT_FLAG: Record<IntakeDecision, string> = { repo: '--repo <path>', kind: '--kind <unit|api|db>', method: '--method <METHOD>', path: '--path </route>', status: '--status <code>' };

/** The corrections of one criterion merged (a later one of the same field wins), with their reasons. */
function correctionFor(list: Correction[] | undefined, id: string): { set: CorrectionSet; reasons: string[] } | null {
  const mine = (list ?? []).filter((x) => x.criterionId === id);
  if (!mine.length) return null;
  const set: CorrectionSet = {};
  for (const m of mine) Object.assign(set, m.set);
  // linking an existing test and "already true" are two ways to say the same; the later one stands
  const last = mine[mine.length - 1].set;
  if (last.existingTest) delete set.keepsPassing;
  else if (last.keepsPassing) delete set.existingTest;
  return { set, reasons: [...new Set(mine.map((m) => (m.by === 'agent' ? `${m.reason}; ${BY_AGENT}` : m.reason)))] };
}

/** A correction in words, for the brief and the write-up. */
export function describeCorrection(set: CorrectionSet, nameOf: (repoId: string) => string = (x) => x, copies?: readonly WorkingCopy[]): string {
  const parts: string[] = [];
  if (set.repo) parts.push(`repository ${nameOf(repoIdFor(taskRepoPath(copies, set.repo)))}`);
  if (set.kind) parts.push(`kind ${set.kind}`);
  if (set.method) parts.push(`method ${set.method}`);
  if (set.path) parts.push(`route ${set.path}`);
  if (set.status !== undefined) parts.push(`status ${set.status}`);
  if (set.existingTest) parts.push(`existing test ${set.existingTest.file}${set.existingTest.name ? ` "${set.existingTest.name}"` : ''}`);
  if (set.keepsPassing) parts.push('already true at the base commit (must keep passing)');
  return parts.join(', ');
}

/**
 * Where the code search places a criterion. A criterion about an answer, a rule or data goes to the
 * repository that DEFINES its route or table; a criterion about what a screen shows goes to one that uses
 * it. When several candidates remain and one alone has tests that already name it, that one. Otherwise the
 * best ranked, with `tie` set so the brief asks.
 */
function placeByCode(kind: CriterionKind, found: string[], defines: Record<string, { term: string; kind: string; file: string }>, tests: Record<string, string[]>): { repos: string[]; why: string; tie?: string[] } {
  const definers = found.filter((r) => defines[r]);
  const definedIn = (r: string) => `it defines ${defines[r].kind} ${defines[r].term} in ${defines[r].file}`;
  if (kind === 'ui-artifact') {
    const users = found.filter((r) => !defines[r]);
    const pool = users.length ? users : found;
    if (pool.length === 1) return { repos: pool, why: users.length ? 'it uses the route or table (a screen criterion goes to the code that shows it)' : 'the only repository whose code holds its details' };
    return { repos: [pool[0]], why: 'assumed: the best match of several', tie: pool };
  }
  if (definers.length === 1) return { repos: definers, why: definedIn(definers[0]) };
  const pool = definers.length ? definers : found;
  if (pool.length === 1) return { repos: pool, why: 'the only repository whose code holds its details' };
  // several repositories define it: the one whose tests already name it. Tests never choose among repositories that
  // only use it (a client's test that calls the route says nothing about where the route lives).
  const tested = definers.length ? pool.filter((r) => tests[r]?.length) : [];
  if (tested.length === 1) return { repos: tested, why: `its tests already name it (${tests[tested[0]].join(', ')})` };
  return { repos: [pool[0]], why: 'assumed: the best match of several', tie: pool };
}

/** The repositories an answer to a "which repository" question names, for a criterion found in `pool`. */
function repoAnswerFor(answers: Clarification[], criterionId: string, pool: string[], nameOf: (id: string) => string): { repos: string[]; n: number } | undefined {
  const read = (cl: Clarification): string[] => {
    if (/^\s*all of them\b|^\s*(?:both|all)\b/i.test(cl.a)) return pool;
    const a = cl.a.toLowerCase();
    return pool.filter((id) => new RegExp(`(?<![\\w-])${nameOf(id).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(a));
  };
  const own = answers.find((x) => x.criterionId === criterionId);
  for (const cl of own ? [own] : answers) {
    const repos = read(cl);
    if (repos.length) return { repos, n: cl.n };
  }
  return undefined;
}

/** Classification, ambiguity gate, size gate and lint over the stored criteria. */
function assemble(seed: Seed, ctx: IntakeContext, now: string, round = 0, home?: string): BriefFile {
  const pinnedPath = ctx.repoPinned && ctx.defaultRepoPath ? ctx.defaultRepoPath : seed.pinnedRepo;
  const defaultPath = pinnedPath ?? ctx.defaultRepoPath;
  const added = seed.addedRepos ?? [];
  const correctedRepos = (seed.corrections ?? []).map((x) => x.set.repo).filter((x): x is string => !!x);
  // Where the task works on each repository: its own working copy when it has one (taskRepoPath, the one place).
  const copies = seed.workingCopies;
  const idOf = (p: string) => repoIdFor(taskRepoPath(copies, p));
  const infos = inWorkingCopies(repoInfos(ctx.config, [...(defaultPath ? [defaultPath] : []), ...added.map((a) => a.path), ...correctedRepos]), copies);
  const defaultRepo = defaultPath ? idOf(defaultPath) : undefined;
  const pinned = !!pinnedPath;
  // several named repositories: place each criterion among them, by the same rules as the guess
  const pinnedSet = ctx.repoPinned && ctx.extraRepoPaths?.length && ctx.defaultRepoPath ? [ctx.defaultRepoPath, ...ctx.extraRepoPaths] : seed.pinnedRepos;
  for (const p of pinnedSet ?? []) if (!infos.some((r) => r.id === idOf(p))) infos.push(...inWorkingCopies(repoInfos({ repos: [] }, [p]), copies));
  const pinnedIds = pinnedSet?.length ? new Set(pinnedSet.map((p) => idOf(p))) : null;
  const placeAmong = pinnedIds ? infos.filter((r) => pinnedIds.has(r.id)) : null;
  const byId = new Map(infos.map((r) => [r.id, r]));
  const allText = [seed.title, seed.description, ...seed.criteria.map((c) => c.text)].join('\n');
  const ticketRepos = infos.filter((r) => mentionsRepo(allText, r) !== null).map((r) => r.id);
  // The ticket's endpoints: the title's and the description's, then each criterion's own.
  const headEndpoints = ticketEndpoints(seed.title, seed.description ?? '');
  const ownEndpoints = seed.criteria.map((c) => ticketEndpoints('', c.text));
  /** The endpoints a criterion without one of its own is read against: the title's and description's first, then the other criteria's, the nearest earlier criterion first. */
  const endpointsFor = (i: number): TicketEndpoint[] => {
    const out = [...headEndpoints];
    const push = (e: TicketEndpoint) => {
      if (!out.some((x) => x.method === e.method && x.path === e.path)) out.push(e);
    };
    for (let j = i - 1; j >= 0; j--) ownEndpoints[j].forEach(push);
    for (let j = i + 1; j < ownEndpoints.length; j++) ownEndpoints[j].forEach(push);
    return out;
  };
  const ticketText = { title: seed.title, description: seed.description ?? '', criteria: seed.criteria.map((c) => c.text) };
  const answered = new Set(seed.clarifications.filter((c) => !c.unattended).map((c) => c.key));
  const unattendedKeys = new Map(seed.clarifications.filter((c) => c.unattended).map((c) => [c.key, c.n] as const));

  const unclear: Unclear[] = [];
  const criteria: Criterion[] = [];
  const meta: Record<string, CriterionMeta> = {};
  const byCriterion: Record<string, string[]> = {};

  // Where the ticket's details are in the code: once per ticket, kept in the brief; `rescout` searches again.
  const factsOf = (c: Seed['criteria'][number], i: number): CriterionFacts => {
    const clar = seed.clarifications.filter((x) => x.criterionId === c.id && FACT_TOPICS.has(x.topic)).map((x) => x.a);
    const text = clar.length ? `${c.text} (${clar.join('; ')})` : c.text;
    const own = extractFacts(text);
    return applyTicketEndpoint(text, own, endpointsFor(i)) ?? own;
  };
  // The stored search is reused on a rebuild (an answer, a correction), so a criterion does not move while the
  // work is under way. It is run again when an older version wrote it, and on a re-intake of the ticket when
  // the workspace now has a repository that search never looked at.
  const stored = seed.scout && seed.scout.v === SCOUT_VERSION && !(seed.reintake && infos.some((r) => !seed.scout!.repos.some((x) => x.repoId === r.id))) ? seed.scout : undefined;
  let sc: ScoutResult | undefined = ctx.noScout ? undefined : stored && !ctx.rescout ? stored : undefined;
  if (!sc && !ctx.noScout && infos.length) {
    const terms: Record<string, ReturnType<typeof scoutTerms>> = {};
    seed.criteria.forEach((c, i) => (terms[c.id] = scoutTerms(factsOf(c, i), c.text)));
    sc = scoutRepos(terms, infos);
  }
  const nameOf = (id: string) => byId.get(id)?.name ?? id;
  // What earlier answers and corrections taught (this workspace only). A lesson stands in for a question or a
  // guess; it never beats what the code or the ticket says, and every use is listed as an assumption.
  const learn = ctx.learn;
  const scope = learn ? (learn.scope ?? lessonScope(ctx.config, defaultPath)) : [];
  const lessonList = learn ? listIntakeLessons() : [];
  const lessonOf = (decision: IntakeDecision, signal: string | undefined): IntakeLesson | undefined => (learn ? usableLesson(scope, decision, signal, learn.after, lessonList) : undefined);
  const usedLessons = new Set<string>();
  const learnedNotes: string[] = [];
  // An endpoint a criterion names in plain words ("the orders endpoint"): the one registered route named so. Its
  // method and path then count as that criterion's own, also for the criteria that describe the same endpoint.
  const inWords: Record<string, NamedEndpoint> = {};
  /** Endpoints that are in the ticket only because a criterion names them in words: an assumption wherever they are used. */
  const wordedEndpoints = new Set<string>();
  seed.criteria.forEach((c, i) => {
    const f = extractFacts(c.text);
    const ne = !f.routes.length && !headEndpoints.length ? namedEndpoint(c.text, f, sc?.repos.filter((r) => byId.has(r.repoId))) : undefined;
    if (!ne) return;
    inWords[c.id] = ne;
    const m = ne.hit ? registeredMethod({ ...ne.hit, file: ne.hit.file }, c.text, f) : undefined;
    if (ne.hit && m && !ownEndpoints[i].length) {
      // (not when another criterion writes the same endpoint out)
      if (!ownEndpoints.some((list) => list.some((e) => e.method === m.method && e.path === ne.hit!.path))) wordedEndpoints.add(`${m.method} ${ne.hit.path}`);
      ownEndpoints[i].push({ method: m.method, path: ne.hit.path, params: [] });
    }
  });
  // A criterion that writes its route without the method ("/api/posts lists ..."): the other criteria of the ticket
  // are read against that route too, with the method the code registers, else the one its wording describes.
  seed.criteria.forEach((c, i) => {
    if (ownEndpoints[i].length || headEndpoints.length) return;
    const f = extractFacts(c.text);
    const r = f.routes.find((x) => !x.named && x.path.split('?')[0].split('/').some((seg) => seg && !/^[:{<[*]/.test(seg)));
    if (!r || classifyKind(c.text, f, ticketText).kind !== 'api') return;
    const reg = registeredMethods(sc?.defines?.[c.id]);
    ownEndpoints[i].push({ method: reg.length === 1 ? reg[0] : methodForProse(c.text, f).method, path: r.path.split('?')[0], params: [] });
  });
  /** Criteria the code search found in several repositories with nothing to tell them apart, grouped by that set of repositories. */
  const ties = new Map<string, { pool: string[]; ids: string[] }>();
  const repoAnswers = seed.clarifications.filter((x) => x.topic === 'repo');

  seed.criteria.forEach((c, index) => {
    const clar = seed.clarifications.filter((x) => x.criterionId === c.id);
    const factAnswers = clar.filter((x) => FACT_TOPICS.has(x.topic)).map((x) => x.a);
    const classifyText = factAnswers.length ? `${c.text} (${factAnswers.join('; ')})` : c.text;
    const corr = correctionFor(seed.corrections, c.id);
    let own = extractFacts(classifyText);
    const worded = !own.routes.length && !corr?.set.path ? inWords[c.id] : undefined;
    if (worded?.hit) own = { ...own, routes: [{ path: worded.hit.path }] };
    // A criterion about the response of the endpoint the ticket names is checked against that endpoint.
    const eps = endpointsFor(index);
    // (a criterion whose verb describes a request its named route is not registered for does not take another
    // criterion's endpoint of another method either: "Deleting through the order endpoint" is not GET /api/orders)
    const unregistered = worded?.unregistered;
    const updates = (m: string) => /^(?:PUT|PATCH)$/.test(m);
    const otherRequest = !!unregistered && eps.length > 0 && ((m: string) => m !== unregistered && !(updates(m) && updates(unregistered)))(pickTicketEndpoint(classifyText, own, eps).ep.method);
    const inherited = otherRequest ? undefined : applyTicketEndpoint(classifyText, own, eps);
    let facts = inherited ?? own;
    const origin: CheckOrigin = {};
    const routeAnswer = clar.find((x) => x.topic === 'route');
    if (inherited) {
      const pick = pickTicketEndpoint(classifyText, own, eps);
      const where = headEndpoints.some((e) => e.method === pick.ep.method && e.path === pick.ep.path) ? "the ticket's title or description" : 'another criterion of the ticket';
      origin.endpoint = `from ${where}${pick.by === 'named' ? ' (the criterion names the method)' : pick.by === 'wording' ? ' (picked by the wording)' : pick.by === 'first' ? ' (assumed: the ticket has several endpoints)' : ''}${wordedEndpoints.has(`${pick.ep.method} ${pick.ep.path}`) && where !== "the ticket's title or description" ? ' (assumed: that criterion names the route in words)' : ''}`;
      if (facts.statuses.length && !own.statuses.length) origin.status = 'read from the criterion';
      // several endpoints and nothing in the criterion picks one: go on with the nearest, and ask
      const distinct = eps.filter((e, i) => eps.findIndex((x) => x.method === e.method && x.path === e.path) === i);
      if (pick.by === 'first' && distinct.length > 1) {
        const options = distinct.slice(0, 6).map((e) => `${e.method} ${e.path}`);
        unclear.push({
          criterionId: c.id,
          topic: 'route',
          detail: `${c.id} names no endpoint and the ticket has ${distinct.length}`,
          question: `${c.id} ("${c.text.replace(/\s+/g, ' ').slice(0, 60)}") names no endpoint, and the ticket has ${options.join(', ')}. Which one does ${c.id} check?`,
          options,
          recommended: Math.max(0, options.indexOf(`${pick.ep.method} ${pick.ep.path}`)),
          impact: 3,
          uncertainty: 2,
        });
      }
    } else if (routeAnswer && own.routes.some((r) => r.method)) origin.endpoint = `your answer to Q${routeAnswer.n}`;
    else if (!own.routes.some((r) => r.method) && own.routes.length && classifyKind(classifyText, own, ticketText).kind === 'api') {
      // a route written without its method, in a criterion about its answer: the ticket's endpoint of the same path
      // gives the method (a screen criterion that mentions the route stays a screen criterion)
      const samePath = eps.filter((e) => own.routes.some((r) => r.path.split('?')[0] === e.path));
      const methods = [...new Set(samePath.map((e) => e.method))];
      if (methods.length === 1 && !worded?.hit && ticketMethodApplies(methods[0], classifyText, own, registeredMethods(sc?.defines?.[c.id]))) {
        facts = { ...facts, routes: facts.routes.map((r) => (r.path.split('?')[0] === samePath[0].path && !r.method ? { ...r, method: methods[0] } : r)) };
        origin.endpoint = 'the route is named in the criterion; the method is the one the ticket gives for that route';
      }
    }
    let methodAnswerN: number | undefined;
    const methodAnswer = clar.find((x) => x.topic === 'method');
    const answeredMethod = methodAnswer ? /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/.exec(methodAnswer.a.toUpperCase())?.[1] : undefined;
    if (answeredMethod && !facts.routes.some((r) => r.method)) {
      origin.method = answeredMethod;
      origin.methodFrom = `your answer to Q${methodAnswer!.n}`;
      if (!methodAnswer!.unattended) methodAnswerN = methodAnswer!.n;
    }
    // A correction (`harness correct`) wins over everything read or guessed.
    if (corr && (corr.set.method || corr.set.path || corr.set.status !== undefined)) {
      const base = facts.routes.find((r) => r.method) ?? facts.routes[0];
      const routePath = corr.set.path ?? base?.path;
      const method = corr.set.method ?? base?.method ?? origin.method;
      if (routePath) {
        facts = { ...facts, routes: [{ ...(method ? { method } : {}), path: routePath }] };
        delete origin.method;
        if (corr.set.path || corr.set.method) origin.endpoint = `corrected (${corr.reasons.join('; ')})`;
      } else if (corr.set.method) {
        origin.method = corr.set.method;
        origin.methodFrom = `corrected (${corr.reasons.join('; ')})`;
      }
      if (corr.set.status !== undefined) {
        facts = { ...facts, statuses: [corr.set.status] };
        origin.status = `corrected (${corr.reasons.join('; ')})`;
      }
    }
    const kr = classifyKind(classifyText, facts, ticketText);
    const kindRules = kr.reasons;
    if (inherited) kr.reasons = [...kr.reasons, `endpoint ${inherited.routes[0].method} ${inherited.routes[0].path.split('?')[0]} from the ticket`];
    let kind: CriterionKind = kr.kind;
    const signals: LearnSignals = { kind: kindSignal(kr.kind, kindRules, facts), ...(methodAnswerN ? { methodAnswer: methodAnswerN } : {}) };
    let kindLesson: IntakeLesson | undefined;
    if (corr?.set.kind) kind = corr.set.kind;
    else if (corr && (corr.set.method || corr.set.path || corr.set.status !== undefined) && kind !== 'api' && kind !== 'nonfunctional') kind = 'api';
    else if (!(corr && (corr.set.method || corr.set.path || corr.set.status !== undefined || corr.set.existingTest || corr.set.keepsPassing))) {
      // the kind the user set, twice or more, for criteria the classifier read the same way
      const l = lessonOf('kind', signals.kind);
      if (l && (l.answer === 'unit' || l.answer === 'api' || l.answer === 'db') && l.answer !== kind) {
        kindLesson = l;
        kind = l.answer;
      }
    }
    if (corr?.set.existingTest && kind === 'untestable') kind = 'unit';

    const guessed = placeAmong
      ? mapCriterionRepos(c.text, facts, placeAmong, ticketRepos.filter((r) => pinnedIds!.has(r)), defaultRepo)
      : mapCriterionRepos(c.text, facts, infos, ticketRepos, defaultRepo);
    let first: RepoMatch;
    let repoWhy: string;
    let repoLesson: IntakeLesson | undefined;
    /** The repositories a lesson names, when all of them are among `among`. */
    const lessonRepos = (l: IntakeLesson | undefined, among: (id: string) => boolean): string[] | undefined => {
      const ids = l ? l.answer.split('+').filter(Boolean).map((id) => taskRepoId(copies, id)) : [];
      return ids.length && ids.every(among) ? ids : undefined;
    };
    signals.repo = repoSignal(kind, facts);
    const correctedRepo = corr?.set.repo ? idOf(corr.set.repo) : undefined;
    if (correctedRepo && byId.has(correctedRepo)) {
      first = { repos: [correctedRepo], how: 'given' };
      repoWhy = `corrected (${corr!.reasons.join('; ')})`;
    } else if (placeAmong) {
      first = guessed.repos.length && guessed.how !== 'default' ? { repos: guessed.repos, how: 'given' } : { repos: [defaultRepo!], how: 'given' };
      repoWhy = 'among the repositories given with --repo';
    } else if (pinned && defaultRepo && guessed.how !== 'mention') {
      first = { repos: [defaultRepo], how: 'given' };
      repoWhy = 'given with --repo';
    } else if (worded?.hit && byId.has(worded.hit.repoId) && guessed.how !== 'mention' && guessed.how !== 'path') {
      first = { repos: [worded.hit.repoId], how: 'code' };
      repoWhy = `it registers the route the criterion names in words (${worded.hit.file})`;
    } else if (guessed.how !== 'mention' && guessed.how !== 'path' && sc?.byCriterion[c.id]?.length) {
      const found = sc.byCriterion[c.id].filter((id) => byId.has(id));
      const ranked = serverOverCallers(kind, found, sc.defines?.[c.id] ?? {}, sc.repos) ?? placeByCode(kind, found, sc.defines?.[c.id] ?? {}, sc.tests?.[c.id] ?? {});
      const settled = ranked.tie ? settleTie(kind, c.text, ranked.tie, sc.repos, infos) : undefined;
      const placed = settled ? { repos: [settled.repo], why: settled.why, tie: undefined } : ranked;
      // an answer about where the change goes ("api-server", "All of them") settles a tie, for every criterion found in the same repositories
      const answer = placed.tie ? repoAnswerFor(repoAnswers, c.id, placed.tie, nameOf) : undefined;
      if (placed.tie) signals.repo = repoSignal(kind, facts, placed.tie.map((id) => mainRepoId(copies, id)));
      // the same tie, answered before: the lesson stands in for the question (only among the repositories the code names)
      // A placement the search only assumed (by a repository's role or name; nothing defines the route or table there)
      // is a guess too, and the user's own repeated answer stands in for it; a placement read from the code is not.
      const assumedPlace = !placed.tie && (!placed.repos.length || /^assumed:/.test(placed.why));
      const l = (placed.tie && !answer) || assumedPlace ? lessonOf('repo', signals.repo) : undefined;
      const taught = lessonRepos(l, (id) => (placed.tie ? placed.tie.includes(id) : byId.has(id)));
      if (answer) {
        first = { repos: answer.repos, how: 'given' };
        repoWhy = `your answer to Q${answer.n}`;
        if (!repoAnswers.find((x) => x.n === answer.n)?.unattended) signals.repoAnswer = answer.n;
      } else if (l && taught) {
        repoLesson = l;
        first = { repos: taught, how: 'learned' };
        repoWhy = learnedFrom(l);
      } else {
        first = { repos: placed.repos, how: placed.repos.length ? 'code' : 'none' };
        repoWhy = placed.why;
        // the code says where it is defined, and that stands; an earlier answer that said otherwise is only mentioned
        const other = placed.tie || assumedPlace ? undefined : lessonRepos(lessonOf('repo', signals.repo), (id) => byId.has(id));
        if (other && other.join('+') !== placed.repos.join('+')) repoWhy += ` (earlier answers said ${other.map(nameOf).join(', ')}; the code is followed)`;
        if (placed.tie) {
          const key = [...placed.tie].sort().join('|');
          const t = ties.get(key) ?? { pool: placed.tie, ids: [] };
          t.ids.push(c.id);
          ties.set(key, t);
        }
      }
    } else {
      // nothing in the code and nothing in the criterion places it: where the harness would guess or leave it open, a
      // lesson (the user's own repeated answer) decides; else the only repository of the right kind (a server, a
      // client), else the ticket's own
      const l = guessed.how === 'default' || guessed.how === 'resource' || guessed.how === 'none' ? lessonOf('repo', signals.repo) : undefined;
      const taught = lessonRepos(l, (id) => byId.has(id));
      if (l && taught) {
        repoLesson = l;
        first = { repos: taught, how: 'learned' };
        repoWhy = learnedFrom(l);
      } else {
        const byRole = guessed.repos.length ? undefined : placeByRole(kind, sc?.repos.filter((r) => byId.has(r.repoId)), c.text);
        const inherit = !guessed.repos.length && !byRole && home && byId.has(home) && fitsHome(kind, home, sc?.repos) && !namesAnotherRepo(c.text, home, infos);
        first = byRole ? { repos: [byRole.repo], how: 'role' } : inherit ? { repos: [home!], how: 'inherited' } : guessed;
        repoWhy = byRole?.why ?? REPO_HOW[first.how] ?? first.how;
      }
    }
    // a repository added during the ticket for this criterion: the criterion needs a change there too
    const also = added.filter((a) => a.criteria.includes(c.id)).map((a) => idOf(a.path)).filter((id) => !first.repos.includes(id));
    const match: RepoMatch = also.length ? { repos: [...first.repos, ...also], how: first.how } : first;
    const repo: RepoInfo | undefined = match.repos.length ? byId.get(match.repos[0]) : undefined;
    const system = repo?.name ?? (ticketRepos.length === 1 ? byId.get(ticketRepos[0])?.name : undefined) ?? 'system';
    const ears = kr.needsRewrite ? earsRewrite(classifyText, system, facts, kind) : undefined;
    // A route without a method (or named only by its last part): the code that registers it gives the method and path.
    const def = repo ? sc?.defines?.[c.id]?.[repo.id] : undefined;
    const ownRoute = facts.routes.find((r) => r.method) ?? facts.routes[0];
    const learned: NonNullable<CriterionMeta['learned']> = [];
    const use = (decision: IntakeDecision, l: IntakeLesson, what: string): string => {
      const from = learnedFrom(l);
      learned.push({ decision, lesson: l.id, answer: l.answer });
      usedLessons.add(l.id);
      learnedNotes.push(`${c.id}: ${what}: ${from}; if it is wrong here: harness correct ${c.id} ${CORRECT_FLAG[decision]} --reason "<why>"`);
      return from;
    };
    if (kindLesson) use('kind', kindLesson, `kind ${kindLesson.answer}`);
    if (repoLesson) use('repo', repoLesson, `repository ${repoLesson.answer.split('+').map((id) => nameOf(taskRepoId(copies, id))).join(', ')}`);
    signals.named = ownRoute?.named ? routeKey(ownRoute.path) : undefined;
    // a route the ticket names by its last part, whose whole path the code does not give: the path given for that name before
    const pathLesson = kind === 'api' && ownRoute?.named && !corr?.set.path && !(def?.kind === 'route' && def.path && def.fullPath) && signals.named ? lessonOf('path', namedRouteSignal(signals.named)) : undefined;
    if (pathLesson && ownRoute) {
      facts = { ...facts, routes: [{ ...(ownRoute.method ? { method: ownRoute.method } : {}), path: pathLesson.answer }] };
      origin.endpoint = `the ticket names the route by its last part; its path: ${use('path', pathLesson, `route ${pathLesson.answer}`)}`;
    }
    if (kind === 'api' && worded?.hit && ownRoute && !corr?.set.method && !corr?.set.path) {
      const reg = registeredMethod(worded.hit, classifyText, facts);
      // the words are not a path: the route is an assumption, and so is the method read from its registration
      const only = worded.byMethod ? `the only registered route named so that takes ${worded.hit.method}` : 'the only registered route named so';
      if (reg && !ownRoute.method && !origin.method) Object.assign(origin, { method: reg.method, methodFrom: `${reg.from}, for the assumed route` });
      origin.endpoint = `assumed: named in words ("${worded.name}"); ${only} is in ${worded.hit.file}`;
      unclear.push({ criterionId: c.id, topic: 'route', detail: `${c.id} names its endpoint in words and writes no path`, assume: `${c.id}: route ${worded.hit.path} (assumed: the criterion says "the ${worded.name} endpoint" and writes no path; ${only} is in ${worded.hit.file}); if it is another route: harness correct ${c.id} ${CORRECT_FLAG.path} --reason "<why>"` });
      if (!worded.hit.full) unclear.push({ criterionId: c.id, topic: 'route', detail: `${c.id}: ${worded.hit.file} registers ${worded.hit.path}; find where that router is mounted and put the whole path in the run line`, command: `git -C ${JSON.stringify(repo!.path)} grep -n -e ".use(" -e ".register(" -e "Controller(" -e "prefix"` });
    } else if (kind === 'api' && def?.kind === 'route' && ownRoute && !corr?.set.method && !corr?.set.path) {
      const reg = registeredMethod(def, classifyText, facts);
      if (!ownRoute.method && !origin.method && reg) {
        origin.method = reg.method;
        origin.methodFrom = reg.from;
      }
      if (ownRoute.named && def.path && def.fullPath) {
        facts = { ...facts, routes: [{ ...(ownRoute.method ? { method: ownRoute.method } : {}), path: def.path }] };
        origin.endpoint = `the ticket names the route; its path is the one registered in ${def.file}, with its mount`;
      } else if (ownRoute.named && !pathLesson) {
        origin.endpoint = `the ticket names the route by its last part; ${def.file} registers it, and the part in front comes from where that router is mounted`;
        unclear.push({
          criterionId: c.id,
          topic: 'route',
          detail: `${c.id}: the ticket names the route only by its last part (${ownRoute.path}); find where ${def.file} is mounted and put the whole path in the run line`,
          command: `git -C ${JSON.stringify(repo!.path)} grep -n -e ".use(" -e "Controller(" -e "prefix"`,
        });
      }
    } else if (kind === 'api' && ownRoute?.named && !corr?.set.path && !pathLesson) {
      // a route named in words that no file registers under that name: the name is not a path, and nothing is invented
      facts = { ...facts, routes: facts.routes.filter((r) => !r.named) };
      origin.routeSearch = `${repo ? `git -C ${JSON.stringify(repo.path)} ` : ''}${routeNameSearch(ownRoute.path)}`;
    }
    if (kind === 'api' && !facts.routes.length && worded && !worded.hit && worded.candidates.length) {
      origin.routeSearch = undefined;
      const listed = worded.candidates.map((x) => `${x.method ?? 'ANY'} ${x.path} (${nameOf(x.repoId)}: ${x.file})`).join(', ');
      if (worded.unregistered) {
        // the one route named so is not registered with the method the wording describes: it is not taken as the route
        unclear.push({ criterionId: c.id, topic: 'route', detail: `${c.id} names "the ${worded.name} endpoint" and its wording describes a ${worded.unregistered} request, but the code registers only ${listed} under that name; assumed: the change adds the ${worded.unregistered} route, so no path is filled in. Find or decide the route before writing the check`, command: routeNameSearch(worded.name) });
        unclear.push({ criterionId: c.id, topic: 'route', detail: `${c.id}: no registered route takes ${worded.unregistered}`, assume: `${c.id}: no route filled in (assumed: the ${worded.unregistered} route of "the ${worded.name} endpoint" is not registered yet; only ${listed} is); when the route is known: harness correct ${c.id} ${CORRECT_FLAG.path} --reason "<why>"` });
      } else
        unclear.push({ criterionId: c.id, topic: 'route', detail: `${c.id} names "the ${worded.name} endpoint" and several registered routes are named so: ${worded.candidates.map((x) => `${x.method ?? 'ANY'} ${x.path} (${nameOf(x.repoId)}: ${x.file})`).join(', ')}; pick the one the criterion is about before writing the check`, command: routeNameSearch(worded.name) });
    }
    let res = checkFor(c.id, classifyText, kind, facts, repo, ears, ticketText, origin);
    const checkRoute = facts.routes.find((r) => r.method) ?? facts.routes[0];
    signals.route = checkRoute ? routeKey(checkRoute.path) : undefined;
    let methodLesson: IntakeLesson | undefined;
    if (kind === 'api' && signals.route) {
      // a method the harness assumed (the ticket names none, or names several and the wording picks none): the one given for this route before
      const assumed = res.why.find((w) => /^method [A-Z]+: assumed/.test(w));
      const l = assumed && !corr?.set.method ? lessonOf('method', methodSignal(signals.route)) : undefined;
      const named = l ? ticketMethods(ticketText) : [];
      if (l && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(l.answer) && (named.length < 2 || named.includes(l.answer))) {
        methodLesson = l;
        origin.method = l.answer;
        origin.methodFrom = use('method', l, `method ${l.answer}`);
        res = checkFor(c.id, classifyText, kind, facts, repo, ears, ticketText, origin);
      }
      signals.method = /^method ([A-Z]+):/.exec(res.why.find((w) => /^method [A-Z]+:/.test(w)) ?? '')?.[1];
      // a status the harness assumed for the method: the one given for this request before
      const guessed = res.why.some((w) => /^status \d+: assumed for [A-Z]+$/.test(w));
      const sl = guessed && signals.method && corr?.set.status === undefined ? lessonOf('status', statusSignal(signals.method, signals.route)) : undefined;
      if (sl && /^[1-5]\d\d$/.test(sl.answer)) {
        facts = { ...facts, statuses: [Number(sl.answer)] };
        origin.status = use('status', sl, `status ${sl.answer}`);
        res = checkFor(c.id, classifyText, kind, facts, repo, ears, ticketText, origin);
      }
    }
    let check = res.check;
    // An answered fact question settles the criterion even when the classifier is still unsure.
    if (!check && factAnswers.length) {
      check = { kind: 'manual', description: `Manual: ${factAnswers.join('; ')} (your answer for ${c.id}); the write-up links the artifact`, redFirst: true };
      if (kind === 'untestable' && /screen|page|click|ui|screenshot/i.test(factAnswers.join(' '))) kind = 'ui-artifact';
    }
    // A linked existing test, or "already true at the base": the check must keep passing instead of being proven red.
    if (corr?.set.existingTest) {
      const t = corr.set.existingTest;
      const command = testCommand(repo, t.name ?? `${c.id}:`);
      check = {
        kind: 'unit',
        description: `Existing test ${t.name ? `"${t.name}" in ` : ''}${t.file}${repo ? ` in ${repo.name}` : ''} already proves it; it was there before the change, stays unchanged, and must keep passing${t.weak ? ' (weak link: the file names none of the routes or tables of the criterion; the reviewer should check that it proves it)' : ''}`,
        ...(command && t.name ? { command } : {}),
        redFirst: false,
        greenAtBase: true,
        greenAtBaseReason: `an existing test already proves it (${corr.reasons.join('; ')})`,
        existingTest: t,
      };
    } else if (corr?.set.keepsPassing && check && check.kind !== 'gate' && check.kind !== 'manual') {
      check = { ...check, redFirst: false, greenAtBase: true, greenAtBaseReason: `already true before the change (${corr.reasons.join('; ')})`, description: check.description.replace('; red at the base commit, green after the change', '; green at the base commit and must stay green after the change') };
    }
    // the tests written for this criterion, linked by `harness gate link`: the check runs them by their own names
    const links = seed.testLinks?.[c.id];
    if (links?.length && check && !check.existingTest && (check.kind === 'unit' || check.liveOptional)) {
      const runName = links.length === 1 ? links[0].name : links.map((l) => l.name).join('|');
      const command = check.kind === 'unit' ? testCommand(repo, runName) : undefined;
      const said = links.map((l) => `"${l.name}" in ${l.file}`).join(', ');
      check = {
        ...check,
        tests: links,
        ...(command ? { command } : {}),
        description: `${check.description.replace(/; link it: harness gate link .*$/, '').replace(/, linked with harness gate link .*$/, '')}; linked test${links.length === 1 ? '' : 's'}: ${said}`,
      };
    }
    const forkAnswers = clar.filter((x) => !FACT_TOPICS.has(x.topic) && x.topic !== 'method' && x.topic !== 'repo');
    if (check && forkAnswers.length) check = { ...check, description: `${check.description} (clarified: ${forkAnswers.map((x) => x.a).join('; ')})` };
    unclear.push(...res.unclear.filter((u) => !(u.topic === 'method' && u.question && (answeredMethod || corr?.set.method || methodLesson))), ...forksFor(c.id, c.text, kind, facts));
    if (!match.repos.length && infos.length > 1) {
      const search = ownerSearchCommand(c.text, facts, infos.map((r) => r.name));
      unclear.push({ criterionId: c.id, topic: 'repo', detail: `${c.id} names no repo; find the one that owns ${search.what.startsWith('the ') || search.what === 'this behaviour' ? search.what : `"${search.what}"`}`, command: search.command });
    } else if (!match.repos.length && infos.length === 0) {
      unclear.push({ criterionId: c.id, topic: 'repo', detail: `${c.id}: no repo is configured or given`, command: 'harness intake --from <file> --repo <path to the repo>' });
    }
    criteria.push({ id: c.id, text: c.text, kind, ...(ears ? { ears: ears.ears } : {}), ...(check ? { check } : {}) });
    // why: the check's parts, then the repository, then the runner of a test the repository's own runner runs
    const why = [...res.why];
    if (kindLesson) why.push(`kind ${kind}: ${learnedFrom(kindLesson)}`);
    if (repo) why.push(`repository ${repo.name}: ${repoWhy}`);
    if (repo && check && (check.kind === 'unit' || check.liveOptional) && repo.testRunner) {
      why.push(`test runner ${repo.testRunner === 'other' ? 'not recognised' : repo.testRunner}: ${repo.testRunnerWhy ?? 'the test script'}${repo.testRunnerNotLast ? ' (it is not the last command of the script, so a name filter cannot be passed through it)' : ''}`);
    }
    const runs = check?.kind === 'unit' && match.repos.length > 1 && !check.existingTest ? match.repos.map((id) => ({ repo: nameOf(id), command: testCommand(byId.get(id), links?.length ? links.map((l) => l.name).join('|') : '<test name>') ?? '' })).filter((r) => r.command) : [];
    meta[c.id] = {
      ...(c.label ? { label: c.label } : {}),
      source: c.source,
      parseConfidence: c.parseConfidence,
      kindConfidence: kr.confidence,
      reasons: kr.reasons,
      repos: match.repos,
      repoHow: match.how,
      facts,
      ...(why.length ? { why } : {}),
      ...(runs.length > 1 ? { runs } : {}),
      ...(corr ? { corrected: `${describeCorrection(corr.set, nameOf, copies)} (${corr.reasons.join('; ')})` } : {}),
      ...(learn ? { signals: JSON.parse(JSON.stringify(signals)) as LearnSignals } : {}),
      ...(learned.length ? { learned } : {}),
    };
    byCriterion[c.id] = match.repos;
  });

  // Criteria still unplaced go where every placed criterion of the ticket is: built once more with that repository.
  if (!home) {
    const h = homeRepo(byCriterion);
    if (h && criteria.some((c) => !byCriterion[c.id].length && fitsHome(c.kind, h, sc?.repos) && !namesAnotherRepo(c.text, h, infos))) return assemble({ ...seed, ...(sc ? { scout: sc } : {}), reintake: false }, { ...ctx, rescout: false }, now, round, h);
  }

  // One question per group of criteria the search could not place in a single repository.
  for (const t of ties.values()) {
    const names = t.pool.map(nameOf);
    const ids = t.ids.length > 3 ? `${t.ids.slice(0, 3).join(', ')} and ${t.ids.length - 3} more` : t.ids.join(', ');
    unclear.push({
      criterionId: t.ids[0],
      topic: 'repo',
      detail: `${ids}: found in ${names.join(' and ')}`,
      question: `The code search found the details of ${ids} in ${names.join(' and ')}, and nothing says which one the change goes in. Which repository?`,
      options: [...names, 'All of them: each needs a change and a test'],
      recommended: 0,
      impact: 4,
      uncertainty: 2,
    });
  }

  // Ticket-level points.
  if (!seed.criteria.length && !seed.dropped.length) {
    unclear.push({
      topic: 'criteria',
      detail: 'the ticket has no acceptance criteria the parser could find',
      question: 'I found no acceptance criteria in the ticket. What must be true when this is done?',
      options: ['I will list them (one per line)', 'Use the title as the only criterion'],
      recommended: 0,
      blocking: true,
      impact: 5,
      uncertainty: 3,
    });
  } else if (seed.inferred && seed.criteria.some((c) => c.source === 'prose')) {
    // (a list under an unlabelled heading is the ticket's list: read with a low-confidence assumption, not a question)
    unclear.push({
      topic: 'criteria',
      detail: 'the ticket has no criteria list; criteria were read from prose',
      question: `The ticket has no acceptance-criteria list; I read ${seed.criteria.length} sentence(s) as criteria (${seed.criteria.map((c) => c.id).join(', ')}). Is that the full list?`,
      options: ['Yes, that is the list', 'Only some of them: I will say which', 'There are others: I will add them'],
      recommended: 0,
      impact: 5,
      uncertainty: 3,
    });
  }

  const gate = ambiguityGate(unclear, { answered, unattended: unattendedKeys, firstNumber: Math.max(0, ...seed.clarifications.map((c) => c.n)) + 1 });
  if (ctx.unattended && round < 10) {
    // No one to answer: every blocking question takes its recommended option and the brief is built again with it.
    const blocking = [...gate.questions, ...gate.queued].filter((x) => x.blocking);
    if (blocking.length) {
      const taken: Clarification[] = blocking.map((x) => ({ n: x.n, key: x.key, ...(x.criterionId ? { criterionId: x.criterionId } : {}), topic: x.topic, q: x.text, a: unattendedOption(x), at: now, unattended: true, options: x.options, recommended: x.recommended }));
      return assemble({ ...seed, clarifications: [...seed.clarifications, ...taken] }, ctx, now, round + 1, home);
    }
  }
  // A question answered by default stays listed, so a person can overturn the assumption with `harness intake answer`.
  const listedKeys = new Set([...gate.questions, ...gate.queued].map((x) => x.key));
  for (const cl of seed.clarifications) {
    if (!cl.unattended || !cl.options?.length || listedKeys.has(cl.key)) continue;
    gate.questions.push({ n: cl.n, key: cl.key, ...(cl.criterionId ? { criterionId: cl.criterionId } : {}), topic: cl.topic as Question['topic'], text: cl.q, options: cl.options, recommended: cl.recommended ?? 0, blocking: false, score: 0, unattended: true });
  }
  gate.questions.sort((a, b) => a.n - b.n);
  const assumptions = [...gate.assumptions];
  if (seed.hiddenRemoved) assumptions.push(`removed ${seed.hiddenRemoved} hidden Unicode character(s) from the ticket text before reading it`);
  for (const c of seed.criteria) if (c.parseConfidence < LOW_CONFIDENCE) assumptions.push(`${c.id}: read from the ticket's prose (low confidence)`);
  for (const cl of seed.clarifications) assumptions.push(`${cl.criterionId ? cl.criterionId + ': ' : ''}answered Q${cl.n} (${cl.topic}): ${cl.a}${cl.unattended ? ' (unattended: no one to answer)' : ''}`);
  // a corrected check is listed with its reason, so the reviewer reads in the write-up what was changed by hand and why
  for (const c of seed.criteria) if (meta[c.id]?.corrected) assumptions.push(`${c.id}: check corrected ${meta[c.id].corrected!.includes(BY_AGENT) ? 'by the agent' : 'by hand'}: ${meta[c.id].corrected}`);
  // what was taken from earlier answers instead of asking: always said, so one `harness correct` overturns it
  assumptions.push(...learnedNotes);
  if (usedLessons.size) markLessonsUsed([...usedLessons], new Date(now));

  const open = [...gate.questions, ...gate.queued];
  for (const cr of criteria) {
    const q = open.find((x) => x.criterionId === cr.id && !x.unattended);
    if (q) cr.question = q.text;
    // A non-blocking fork proceeds on its recommended option; the check says so until it is answered.
    const forks = gate.questions.filter((x) => x.criterionId === cr.id && !x.blocking && !x.unattended);
    if (cr.check && forks.length) cr.check = { ...cr.check, description: `${cr.check.description} (until answered: ${forks.map((x) => x.options[x.recommended]).join('; ')})` };
    const as = assumptions.filter((a) => a.startsWith(`${cr.id}: `)).map((a) => a.slice(cr.id.length + 2));
    if (as.length) cr.assumption = as.join('; ');
  }

  const repoNames: Record<string, string> = {};
  for (const r of infos) repoNames[r.id] = r.name;
  const plan = planUnits(
    criteria.map((c) => ({ id: c.id, kind: c.kind, repos: byCriterion[c.id] ?? [], facts: meta[c.id].facts })),
    repoNames,
  );
  const repos = [...new Set([...plan.units.map((u) => u.repo).filter((r) => r !== UNMAPPED), ...added.map((a) => idOf(a.path))])];
  const baseShas = { ...seed.baseShas };
  for (const r of repos) {
    const info = byId.get(r);
    if (info && !baseShas[r] && isGitRepo(info.path)) {
      const sha = headSha(info.path);
      if (sha) baseShas[r] = sha;
    }
  }
  const lint = lintBrief({ criteria, units: plan.units, open, markers: gate.markers, batchSize: gate.questions.filter((x) => !x.unattended).length });
  const reposInfo: BriefFile['repoMap']['repos'] = {};
  for (const r of infos) if (repos.includes(r.id) || ticketRepos.includes(r.id)) reposInfo[r.id] = { name: r.name, path: r.path };

  return {
    version: 1,
    id: seed.id,
    ticketHash: seed.ticketHash,
    title: seed.title,
    description: seed.description,
    criteria,
    units: plan.units,
    repos,
    questions: gate.questions.map(questionLine),
    assumptions,
    createdAt: seed.createdAt,
    updatedAt: now,
    source: seed.source,
    format: seed.format,
    inferred: seed.inferred,
    codeBlocks: seed.codeBlocks,
    hiddenRemoved: seed.hiddenRemoved,
    criteriaMeta: meta,
    questionDetails: gate.questions,
    queued: gate.queued,
    markers: gate.markers,
    observations: gate.observations,
    clarifications: seed.clarifications,
    dropped: seed.dropped,
    repoMap: { ticket: ticketRepos, byCriterion, repos: reposInfo },
    landingOrder: plan.landingOrder,
    unitEstimates: plan.estimates,
    baseShas,
    lint,
    ...(seed.jiraKey ? { jiraKey: seed.jiraKey } : {}),
    ...(seed.pinnedRepo ? { pinnedRepo: seed.pinnedRepo } : {}),
    ...(seed.pinnedRepos?.length ? { pinnedRepos: seed.pinnedRepos } : {}),
    ...(seed.addedRepos?.length ? { addedRepos: seed.addedRepos } : {}),
    ...(seed.workingCopies?.length ? { workingCopies: seed.workingCopies } : {}),
    ...(sc ? { scout: sc } : {}),
    ...(seed.jira ? { jira: seed.jira } : {}),
    ...(seed.corrections?.length ? { corrections: seed.corrections } : {}),
    ...(seed.testLinks && Object.keys(seed.testLinks).length ? { testLinks: seed.testLinks } : {}),
  };
}

/** Counts for the `intake.lint` event: how many criteria have a check, how many wait on a question, how many plan-lint problems there are. */
export function lintCounts(b: Pick<BriefFile, 'criteria' | 'lint' | 'questionDetails' | 'queued'>): { criteria: number; covered: number; open: number; rejected: number } {
  const asked = new Set([...b.questionDetails, ...b.queued].filter((q) => !q.unattended).map((q) => q.criterionId ?? 'ticket'));
  return {
    criteria: b.criteria.length,
    covered: b.criteria.filter((c) => c.check).length,
    open: b.criteria.filter((c) => !c.check && asked.has(c.id)).length,
    rejected: b.lint.length,
  };
}

/**
 * Record a correction of one criterion's check and rebuild the brief with it. `set` holds only the fields
 * being corrected; `clear` removes every earlier correction of the criterion instead. Throws on an unknown
 * criterion or an empty correction. Validation of the values (a real repository, a test file that exists)
 * is the command's job (src/commands/intake.ts).
 */
export function correctCriterion(b: BriefFile, criterionId: string, set: CorrectionSet | 'clear', reason: string, ctx: IntakeContext, by?: 'agent'): BriefFile {
  if (!b.criteria.some((c) => c.id === criterionId)) throw new Error(`${criterionId} is not a criterion of ${b.id} (it has ${b.criteria.map((c) => c.id).join(', ')})`);
  const rest = b.corrections ?? [];
  // an agent on its own clears only what an agent set: a correction a person made or approved stays
  if (set === 'clear') return reassemble({ ...b, corrections: rest.filter((x) => x.criterionId !== criterionId || (by === 'agent' && x.by !== 'agent')) }, ctx);
  if (!Object.keys(set).length) throw new Error('the correction sets nothing');
  const at = (ctx.now ?? new Date()).toISOString();
  if (ctx.learn && !by) learnFromCorrection(b, criterionId, set, ctx);
  return reassemble({ ...b, corrections: [...rest, { criterionId, set, reason: reason.replace(/\s+/g, ' ').trim().slice(0, 300), at, ...(by ? { by } : {}) }] }, ctx);
}

/** The workspace the lessons of a brief belong to (the same one `assemble` looks them up in). */
function scopeOf(b: Pick<BriefFile, 'pinnedRepo'>, ctx: IntakeContext): string[] {
  if (ctx.learn?.scope) return ctx.learn.scope;
  return lessonScope(ctx.config, (ctx.repoPinned && ctx.defaultRepoPath ? ctx.defaultRepoPath : b.pinnedRepo) ?? ctx.defaultRepoPath);
}

/**
 * A correction is a lesson: what was set, filed under the criterion's general signals as they were before it
 * (never its text, never the reason given). A field set to the value it already had is not counted again.
 */
function learnFromCorrection(b: BriefFile, criterionId: string, set: CorrectionSet, ctx: IntakeContext): void {
  const sig = b.criteriaMeta[criterionId]?.signals ?? reassemble(b, ctx).criteriaMeta[criterionId]?.signals;
  if (!sig) return;
  const had = correctionFor(b.corrections, criterionId)?.set ?? {};
  const events: DecisionEvent[] = [];
  if (set.repo && sig.repo && (!had.repo || repoIdFor(had.repo) !== repoIdFor(set.repo))) events.push({ decision: 'repo', signal: sig.repo, answer: mainRepoId(b.workingCopies, repoIdFor(set.repo)) });
  if (set.kind && sig.kind && had.kind !== set.kind) events.push({ decision: 'kind', signal: sig.kind, answer: set.kind });
  const key = (set.path ? routeKey(set.path) : undefined) ?? sig.route;
  const method = set.method ?? sig.method;
  if (set.method && key && had.method !== set.method) events.push({ decision: 'method', signal: methodSignal(key), answer: set.method });
  if (set.status !== undefined && key && method && had.status !== set.status) events.push({ decision: 'status', signal: statusSignal(method, key), answer: String(set.status) });
  // the whole path of a route the ticket named by its last part
  if (set.path && sig.named && routeKey(set.path) && had.path !== set.path) events.push({ decision: 'path', signal: namedRouteSignal(sig.named), answer: set.path.split(/[?#]/)[0] });
  recordDecisions(scopeOf(b, ctx), events, 'correction', ctx.now);
}

/** An answer to "which repository" or "which method" is a lesson, filed under the general signals of the criteria it settled. */
function learnFromAnswer(after: BriefFile, q: Question, ctx: IntakeContext): void {
  const events: DecisionEvent[] = [];
  for (const m of Object.values(after.criteriaMeta)) {
    const sig = m.signals;
    if (!sig) continue;
    if (q.topic === 'repo' && sig.repoAnswer === q.n && sig.repo && m.repos.length) events.push({ decision: 'repo', signal: sig.repo, answer: m.repos.map((id) => mainRepoId(after.workingCopies, id)).sort().join('+') });
    if (q.topic === 'method' && sig.methodAnswer === q.n && sig.route && sig.method) events.push({ decision: 'method', signal: methodSignal(sig.route), answer: sig.method });
  }
  recordDecisions(scopeOf(after, ctx), events, 'answer', ctx.now);
}

/**
 * Link a test written for a criterion (`harness gate link`), or clear the criterion's links, and rebuild the brief.
 * Validation of the file and the name is the command's job (src/commands/gate.ts).
 */
export function linkTest(b: BriefFile, criterionId: string, link: { file: string; name: string } | 'clear', _ctx?: IntakeContext): BriefFile {
  void _ctx;
  if (!b.criteria.some((c) => c.id === criterionId)) throw new Error(`${criterionId} is not a criterion of ${b.id} (it has ${b.criteria.map((c) => c.id).join(', ')})`);
  const all = { ...(b.testLinks ?? {}) };
  if (link === 'clear') delete all[criterionId];
  else {
    const mine = (all[criterionId] ?? []).filter((l) => !(l.file === link.file && l.name === link.name));
    all[criterionId] = [...mine, link];
  }
  // The brief is not rebuilt (that could move a criterion while the work is under way): the link is recorded and put
  // on the criterion's check as it stands. Every later rebuild applies the recorded links again (assemble).
  const links = all[criterionId] ?? [];
  const criteria = b.criteria.map((c) => {
    if (c.id !== criterionId || !c.check || c.check.existingTest || !(c.check.kind === 'unit' || c.check.liveOptional)) return c;
    const { tests: _old, ...rest } = c.check;
    void _old;
    const base = rest.description.replace(/; link it: harness gate link .*$/, '').replace(/, linked with harness gate link .*$/, '').replace(/; linked tests?: .*$/, '');
    if (!links.length) return { ...c, check: { ...rest, description: base } };
    const runName = links.length === 1 ? links[0].name : links.map((l) => l.name).join('|');
    const command = rest.command && rest.kind === 'unit' ? rest.command.replace(/(--grep|-t|--test-name-pattern|-g|--match) ("[^"]*")\s*$/, (_m, flag: string) => `${flag} ${JSON.stringify(flag === '--match' ? `${runName}*` : runName)}`) : rest.command;
    return { ...c, check: { ...rest, tests: links, ...(command ? { command } : {}), description: `${base}; linked test${links.length === 1 ? '' : 's'}: ${links.map((l) => `"${l.name}" in ${l.file}`).join(', ')}` } };
  });
  return { ...b, criteria, testLinks: all, updatedAt: new Date().toISOString() };
}

/** Re-run classification and the gates over a stored brief (after an answer, or with a new config). */
export function reassemble(b: BriefFile, ctx: IntakeContext): BriefFile {
  return assemble(seedOf(b), ctx, (ctx.now ?? new Date()).toISOString());
}

export interface AnswerResult {
  brief: BriefFile;
  question: Question;
  recorded: string;
  dropped: boolean;
}

/** Record the answer to question `n` and re-classify its criterion. Throws when `n` is not an open question. */
export function answerQuestion(b: BriefFile, n: number, answer: string, ctx: IntakeContext): AnswerResult {
  const open = [...b.questionDetails, ...b.queued];
  const q = open.find((x) => x.n === n);
  if (!q) {
    const nums = open.map((x) => x.n);
    throw new Error(nums.length ? `Q${n} is not an open question; open: ${nums.map((x) => 'Q' + x).join(', ')}` : 'this brief has no open questions');
  }
  const resolved = stripHiddenUnicode(resolveAnswer(q, answer));
  const recorded = resolved.replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!recorded) throw new Error('the answer is empty');
  // a question that offers a closed set (which repository, which method, which endpoint) takes one of its options:
  // free text that names none of them would close the question and change nothing
  if (['repo', 'method', 'route'].includes(q.topic) && q.options.length) {
    const low = recorded.toLowerCase();
    const named = q.options.some((o) => {
      const key = o.split(':')[0].trim().toLowerCase();
      return low === o.toLowerCase() || new RegExp(`(?<![\\w/-])${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(low);
    });
    const other =
      (q.topic === 'route' && /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S/.test(recorded)) ||
      (q.topic === 'method' && /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i.test(recorded)) ||
      (q.topic === 'repo' && /^(?:both|all)\b/i.test(recorded));
    if (!named && !other) throw new Error(`Q${n} offers ${q.options.map((o, i) => `${'ABCDEFGHIJ'[i]}) ${o}`).join('  ')}: answer with one of the letters or with an option's own words`);
  }
  // The ticket had no criteria: the answer *is* the criteria (or the title, when that option was chosen).
  const added = !q.criterionId && q.topic === 'criteria' && !b.criteria.length ? criteriaFromAnswer(q, resolved, b.title) : null;
  const at = (ctx.now ?? new Date()).toISOString();
  // a person's answer replaces the recommended option that was taken for them
  const next: BriefFile = { ...b, clarifications: [...b.clarifications.filter((c) => !(c.key === q.key && c.unattended)), { n: q.n, key: q.key, ...(q.criterionId ? { criterionId: q.criterionId } : {}), topic: q.topic, q: q.text, a: recorded, at }] };
  if (added) next.criteria = added.map((text, i) => ({ id: `AC${i + 1}`, text, kind: 'unit' }) as Criterion);
  let dropped = false;
  if (q.criterionId && /^drop it\b|\bout of scope\b|^drop\b/i.test(recorded)) {
    const c = b.criteria.find((x) => x.id === q.criterionId);
    if (c) {
      next.dropped = [...b.dropped, c];
      dropped = true;
    }
  }
  const brief = reassemble(next, ctx);
  // only an answer a person gave teaches (`answersTeach` is false when an agent ran the command)
  if (ctx.learn && ctx.learn.answersTeach !== false && (q.topic === 'repo' || q.topic === 'method')) learnFromAnswer(brief, q, ctx);
  return { brief, question: q, recorded, dropped };
}

/**
 * The criteria an answer to "I found no acceptance criteria" gives: the title when that option was chosen;
 * otherwise the answer's own text, with a leading option letter (`A)`, `A.`, `A:`) removed, one criterion
 * per line, or per `;` when the answer is one line. Throws when only the "I will list them" option was chosen.
 */
export function criteriaFromAnswer(q: Question, answer: string, title: string): string[] {
  const a = answer.trim();
  if (a === q.options[1]) return [title];
  if (a === q.options[0]) throw new Error('give the criteria themselves in the answer, for example --answer "README.md contains the line \\"second line\\"" (several: separate them with ;)');
  const body = a.replace(/^(?:option\s+)?[A-Ja-j][).:]\s*/, '');
  const parts = (body.includes('\n') ? body.split(/\r?\n/) : body.split(';')).map((x) => x.replace(/^\s*(?:[-*\u2022]|\d+[.)])\s*/, '').trim()).filter(Boolean);
  if (!parts.length) throw new Error('the answer names no criterion');
  return parts.map((x) => x.slice(0, 500));
}

/** Synthesize ticket text for a ledger task so personal tasks go through the same pipeline. */
export function ticketTextForTask(t: { title: string; body?: string; acceptance: string[] }): string {
  const lines = [`Title: ${t.title}`];
  const body = (t.body ?? '').trim();
  if (body) lines.push('Description:', body);
  if (t.acceptance.length) lines.push('Acceptance Criteria:', ...t.acceptance.map((a, i) => `${i + 1}. ${a}`));
  return lines.join('\n') + '\n';
}

export function kindCounts(b: Pick<Brief, 'criteria'>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of b.criteria) out[c.kind] = (out[c.kind] ?? 0) + 1;
  return out;
}

export { questionKey };
