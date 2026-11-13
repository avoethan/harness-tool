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
  earsRewrite,
  extractFacts,
  forksFor,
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
  /** Where the ticket's routes, tables, paths and identifiers were found in the code (src/intake/scout.ts). */
  scout?: ScoutResult;
  /** The issue's Jira fields as `intake --jira` read them (names and keys, no description; D7). */
  jira?: BriefJira;
  /** Corrections of single checks (`harness correct`), oldest first; a later one of the same field wins. */
  corrections?: Correction[];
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
  scout?: ScoutResult;
  jira?: BriefJira;
  corrections?: Correction[];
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
    ...(previous && previous.ticketHash === parsed.hash && previous.scout ? { scout: previous.scout } : {}),
    ...((ctx.jira ?? (previous && previous.ticketHash === parsed.hash ? previous.jira : undefined)) ? { jira: (ctx.jira ?? previous?.jira) as BriefJira } : {}),
    reintake: true,
    // a correction outlives a re-intake of the same text (it was a person's decision about this ticket)
    ...(previous && previous.ticketHash === parsed.hash && previous.corrections?.length ? { corrections: previous.corrections } : {}),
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
    ...(b.scout ? { scout: b.scout } : {}),
    ...(b.jira ? { jira: b.jira } : {}),
    ...(b.corrections?.length ? { corrections: b.corrections } : {}),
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
  none: 'not found',
};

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
  return { set, reasons: [...new Set(mine.map((m) => m.reason))] };
}

/** A correction in words, for the brief and the write-up. */
export function describeCorrection(set: CorrectionSet, nameOf: (repoId: string) => string = (x) => x): string {
  const parts: string[] = [];
  if (set.repo) parts.push(`repository ${nameOf(repoIdFor(set.repo))}`);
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
function assemble(seed: Seed, ctx: IntakeContext, now: string, round = 0): BriefFile {
  const pinnedPath = ctx.repoPinned && ctx.defaultRepoPath ? ctx.defaultRepoPath : seed.pinnedRepo;
  const defaultPath = pinnedPath ?? ctx.defaultRepoPath;
  const added = seed.addedRepos ?? [];
  const correctedRepos = (seed.corrections ?? []).map((x) => x.set.repo).filter((x): x is string => !!x);
  const infos = repoInfos(ctx.config, [...(defaultPath ? [defaultPath] : []), ...added.map((a) => a.path), ...correctedRepos]);
  const defaultRepo = defaultPath ? repoIdFor(defaultPath) : undefined;
  const pinned = !!pinnedPath;
  // several named repositories: place each criterion among them, by the same rules as the guess
  const pinnedSet = ctx.repoPinned && ctx.extraRepoPaths?.length && ctx.defaultRepoPath ? [ctx.defaultRepoPath, ...ctx.extraRepoPaths] : seed.pinnedRepos;
  for (const p of pinnedSet ?? []) if (!infos.some((r) => r.id === repoIdFor(p))) infos.push(...repoInfos({ repos: [] }, [p]));
  const pinnedIds = pinnedSet?.length ? new Set(pinnedSet.map((p) => repoIdFor(p))) : null;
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
  /** Criteria the code search found in several repositories with nothing to tell them apart, grouped by that set of repositories. */
  const ties = new Map<string, { pool: string[]; ids: string[] }>();
  const repoAnswers = seed.clarifications.filter((x) => x.topic === 'repo');

  seed.criteria.forEach((c, index) => {
    const clar = seed.clarifications.filter((x) => x.criterionId === c.id);
    const factAnswers = clar.filter((x) => FACT_TOPICS.has(x.topic)).map((x) => x.a);
    const classifyText = factAnswers.length ? `${c.text} (${factAnswers.join('; ')})` : c.text;
    const corr = correctionFor(seed.corrections, c.id);
    const own = extractFacts(classifyText);
    // A criterion about the response of the endpoint the ticket names is checked against that endpoint.
    const eps = endpointsFor(index);
    const inherited = applyTicketEndpoint(classifyText, own, eps);
    let facts = inherited ?? own;
    const origin: CheckOrigin = {};
    const routeAnswer = clar.find((x) => x.topic === 'route');
    if (inherited) {
      const pick = pickTicketEndpoint(classifyText, own, eps);
      const where = headEndpoints.some((e) => e.method === pick.ep.method && e.path === pick.ep.path) ? "the ticket's title or description" : 'another criterion of the ticket';
      origin.endpoint = `from ${where}${pick.by === 'named' ? ' (the criterion names the method)' : pick.by === 'wording' ? ' (picked by the wording)' : pick.by === 'first' ? ' (assumed: the ticket has several endpoints)' : ''}`;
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
      if (methods.length === 1) {
        facts = { ...facts, routes: facts.routes.map((r) => (r.path.split('?')[0] === samePath[0].path && !r.method ? { ...r, method: methods[0] } : r)) };
        origin.endpoint = 'the route is named in the criterion; the method is the one the ticket gives for that route';
      }
    }
    const methodAnswer = clar.find((x) => x.topic === 'method');
    const answeredMethod = methodAnswer ? /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/.exec(methodAnswer.a.toUpperCase())?.[1] : undefined;
    if (answeredMethod && !facts.routes.some((r) => r.method)) {
      origin.method = answeredMethod;
      origin.methodFrom = `your answer to Q${methodAnswer!.n}`;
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
    if (inherited) kr.reasons = [...kr.reasons, `endpoint ${inherited.routes[0].method} ${inherited.routes[0].path.split('?')[0]} from the ticket`];
    let kind: CriterionKind = kr.kind;
    if (corr?.set.kind) kind = corr.set.kind;
    else if (corr && (corr.set.method || corr.set.path || corr.set.status !== undefined) && kind !== 'api' && kind !== 'nonfunctional') kind = 'api';
    if (corr?.set.existingTest && kind === 'untestable') kind = 'unit';

    const guessed = placeAmong
      ? mapCriterionRepos(c.text, facts, placeAmong, ticketRepos.filter((r) => pinnedIds!.has(r)), defaultRepo)
      : mapCriterionRepos(c.text, facts, infos, ticketRepos, defaultRepo);
    let first: RepoMatch;
    let repoWhy: string;
    const correctedRepo = corr?.set.repo ? repoIdFor(corr.set.repo) : undefined;
    if (correctedRepo && byId.has(correctedRepo)) {
      first = { repos: [correctedRepo], how: 'given' };
      repoWhy = `corrected (${corr!.reasons.join('; ')})`;
    } else if (placeAmong) {
      first = guessed.repos.length && guessed.how !== 'default' ? { repos: guessed.repos, how: 'given' } : { repos: [defaultRepo!], how: 'given' };
      repoWhy = 'among the repositories given with --repo';
    } else if (pinned && defaultRepo && guessed.how !== 'mention') {
      first = { repos: [defaultRepo], how: 'given' };
      repoWhy = 'given with --repo';
    } else if (guessed.how !== 'mention' && guessed.how !== 'path' && sc?.byCriterion[c.id]?.length) {
      const found = sc.byCriterion[c.id].filter((id) => byId.has(id));
      const placed = placeByCode(kind, found, sc.defines?.[c.id] ?? {}, sc.tests?.[c.id] ?? {});
      // an answer about where the change goes ("api-server", "All of them") settles a tie, for every criterion found in the same repositories
      const answer = placed.tie ? repoAnswerFor(repoAnswers, c.id, placed.tie, nameOf) : undefined;
      if (answer) {
        first = { repos: answer.repos, how: 'given' };
        repoWhy = `your answer to Q${answer.n}`;
      } else {
        first = { repos: placed.repos, how: 'code' };
        repoWhy = placed.why;
        if (placed.tie) {
          const key = [...placed.tie].sort().join('|');
          const t = ties.get(key) ?? { pool: placed.tie, ids: [] };
          t.ids.push(c.id);
          ties.set(key, t);
        }
      }
    } else {
      first = guessed;
      repoWhy = REPO_HOW[guessed.how] ?? guessed.how;
    }
    // a repository added during the ticket for this criterion: the criterion needs a change there too
    const also = added.filter((a) => a.criteria.includes(c.id)).map((a) => repoIdFor(a.path)).filter((id) => !first.repos.includes(id));
    const match: RepoMatch = also.length ? { repos: [...first.repos, ...also], how: first.how } : first;
    const repo: RepoInfo | undefined = match.repos.length ? byId.get(match.repos[0]) : undefined;
    const system = repo?.name ?? (ticketRepos.length === 1 ? byId.get(ticketRepos[0])?.name : undefined) ?? 'system';
    const ears = kr.needsRewrite ? earsRewrite(classifyText, system, facts, kind) : undefined;
    const res = checkFor(c.id, classifyText, kind, facts, repo, ears, ticketText, origin);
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
    const forkAnswers = clar.filter((x) => !FACT_TOPICS.has(x.topic) && x.topic !== 'method' && x.topic !== 'repo');
    if (check && forkAnswers.length) check = { ...check, description: `${check.description} (clarified: ${forkAnswers.map((x) => x.a).join('; ')})` };
    unclear.push(...res.unclear.filter((u) => !(u.topic === 'method' && u.question && (answeredMethod || corr?.set.method))), ...forksFor(c.id, c.text, kind, facts));
    if (!match.repos.length && infos.length > 1) {
      const tok = facts.routes[0]?.path ?? facts.tables[0] ?? facts.bodyFacts[0] ?? '';
      unclear.push({
        criterionId: c.id,
        topic: 'repo',
        detail: `${c.id} names no repo; find the one that owns ${tok ? `"${tok}"` : 'this behaviour'}`,
        command: `git grep -n -F -e ${JSON.stringify(tok || c.text.split(/\s+/).slice(0, 2).join(' '))} (in each repo: ${infos
          .slice(0, 6)
          .map((r) => r.name)
          .join(', ')})`,
      });
    } else if (!match.repos.length && infos.length === 0) {
      unclear.push({ criterionId: c.id, topic: 'repo', detail: `${c.id}: no repo is configured or given`, command: 'harness intake --from <file> --repo <path to the repo>' });
    }
    criteria.push({ id: c.id, text: c.text, kind, ...(ears ? { ears: ears.ears } : {}), ...(check ? { check } : {}) });
    // why: the check's parts, then the repository, then the runner of a test the repository's own runner runs
    const why = [...res.why];
    if (repo) why.push(`repository ${repo.name}: ${repoWhy}`);
    if (repo && check && (check.kind === 'unit' || check.liveOptional) && repo.testRunner) {
      why.push(`test runner ${repo.testRunner === 'other' ? 'not recognised' : repo.testRunner}: ${repo.testRunnerWhy ?? 'the test script'}${repo.testRunnerNotLast ? ' (it is not the last command of the script, so a name filter cannot be passed through it)' : ''}`);
    }
    const runs = check?.kind === 'unit' && match.repos.length > 1 && !check.existingTest ? match.repos.map((id) => ({ repo: nameOf(id), command: testCommand(byId.get(id), `${c.id}:`) ?? '' })).filter((r) => r.command) : [];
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
      ...(corr ? { corrected: `${describeCorrection(corr.set, nameOf)} (${corr.reasons.join('; ')})` } : {}),
    };
    byCriterion[c.id] = match.repos;
  });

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
  } else if (seed.inferred && seed.criteria.length) {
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
      return assemble({ ...seed, clarifications: [...seed.clarifications, ...taken] }, ctx, now, round + 1);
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
  for (const c of seed.criteria) if (meta[c.id]?.corrected) assumptions.push(`${c.id}: check corrected by hand: ${meta[c.id].corrected}`);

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
  const repos = [...new Set([...plan.units.map((u) => u.repo).filter((r) => r !== UNMAPPED), ...added.map((a) => repoIdFor(a.path))])];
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
    ...(sc ? { scout: sc } : {}),
    ...(seed.jira ? { jira: seed.jira } : {}),
    ...(seed.corrections?.length ? { corrections: seed.corrections } : {}),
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
export function correctCriterion(b: BriefFile, criterionId: string, set: CorrectionSet | 'clear', reason: string, ctx: IntakeContext): BriefFile {
  if (!b.criteria.some((c) => c.id === criterionId)) throw new Error(`${criterionId} is not a criterion of ${b.id} (it has ${b.criteria.map((c) => c.id).join(', ')})`);
  const rest = b.corrections ?? [];
  if (set === 'clear') return reassemble({ ...b, corrections: rest.filter((x) => x.criterionId !== criterionId) }, ctx);
  if (!Object.keys(set).length) throw new Error('the correction sets nothing');
  const at = (ctx.now ?? new Date()).toISOString();
  return reassemble({ ...b, corrections: [...rest, { criterionId, set, reason: reason.replace(/\s+/g, ' ').trim().slice(0, 300), at }] }, ctx);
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
  return { brief: reassemble(next, ctx), question: q, recorded, dropped };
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
