/**
 * What intake learned from the user's answers and corrections: remembered defaults.
 *
 *   ~/.harness/learn/intake-lessons.json     { version: 1, lessons: IntakeLesson[] }
 *
 * Each time the user answers an intake question (which of several repositories, which method) or sets a
 * check right with `harness correct` (repository, kind, method, route, status), one small lesson is stored:
 * the kind of decision, the general signal it was made on, and the answer. When a later intake would ask
 * the same thing, or would guess, and a lesson for the same signal has been given often enough
 * (`intake.learnAfter`, default 2), intake uses the answer and says so in the brief.
 *
 * What a lesson holds, and what it never holds:
 * - the signal is general: a route prefix (`/api/shop/*`), a route as the code writes it, a table name, a
 *   criterion kind with the names of the classifier's rules, repository ids. Never a ticket's title, a
 *   criterion's sentence, a ticket key or a brief id;
 * - the scope is the set of configured repositories (their ids): a lesson made in one workspace is never
 *   used in another;
 * - counts and dates.
 *
 * A wrong lesson cannot stick: an answer or a correction that says something else for the same signal
 * lowers the lesson by one, two in a row remove it, and while two different answers stand for one signal
 * neither is used (intake asks again). `harness learn forget` removes a lesson at once.
 *
 * This file holds only the store and the signal builders; where a lesson may replace a question or a guess
 * (never a fact read from the code or written in the ticket) is decided in src/intake/brief.ts.
 */
import * as path from 'node:path';
import type { HarnessConfig } from '../types';
import { harnessHome } from '../lib/paths';
import { readJsonOr, writeJson } from '../lib/fsx';
import { sha256 } from '../lib/hash';
import { repoIdFor } from '../lib/config';

export type IntakeDecision = 'repo' | 'kind' | 'method' | 'path' | 'status';

export interface IntakeLesson {
  /** `in-<8 hex>` of the scope, the decision, the signal and the answer. */
  id: string;
  decision: IntakeDecision;
  /** The general signal the decision was made on (see the builders below); never ticket text. */
  signal: string;
  /** Repository ids joined with `+`, a kind, a method, a route, or a status code. */
  answer: string;
  /** The ids of the configured repositories, sorted: the workspace the lesson belongs to. */
  scope: string[];
  /** How often this answer was given for this signal (less one for each time another answer was given). */
  count: number;
  from: { answers: number; corrections: number };
  /** Times in a row another answer was given for the same signal; at 2 the lesson is removed. */
  contradicted: number;
  firstAt: string;
  lastAt: string;
  /** When an intake last used it in place of a question or a guess. */
  lastUsedAt?: string;
}

interface LessonFile {
  version: 1;
  lessons: IntakeLesson[];
}

/** How intake learns in this run: absent when `intake.learn` is off. */
export interface LearnSettings {
  /** A lesson is used once it was given this many times. */
  after: number;
  /** The workspace: the ids of the configured repositories (`lessonScope`). Absent: read from the intake's own repositories. */
  scope?: string[];
  /**
   * False: an answer given in this run records nothing (it was not typed by a person: `harness intake answer` run
   * by an agent). Lessons are still used. Corrections have their own rule (an agent's own correction never teaches).
   */
  answersTeach?: boolean;
}

export const DEFAULT_LEARN_AFTER = 2;
/** A lesson contradicted this many times in a row is removed. */
export const DROP_AFTER_CONTRADICTIONS = 2;
const MAX_LESSONS = 500;

export function learnSettings(config: Pick<HarnessConfig, 'intake'> | null | undefined): LearnSettings | undefined {
  if (config?.intake?.learn === 'off') return undefined;
  const n = config?.intake?.learnAfter;
  return { after: typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 20 ? n : DEFAULT_LEARN_AFTER };
}

export function intakeLessonsPath(): string {
  return path.join(harnessHome(), 'learn', 'intake-lessons.json');
}

export function isIntakeLessonId(id: string): boolean {
  return /^in-[0-9a-f]{8}$/.test(id);
}

function valid(l: IntakeLesson): boolean {
  return !!l && isIntakeLessonId(l.id) && typeof l.signal === 'string' && typeof l.answer === 'string' && Array.isArray(l.scope) && Number.isInteger(l.count);
}

export function listIntakeLessons(): IntakeLesson[] {
  const f = readJsonOr<LessonFile | null>(intakeLessonsPath(), null);
  return f && f.version === 1 && Array.isArray(f.lessons) ? f.lessons.filter(valid) : [];
}

function save(lessons: IntakeLesson[]): void {
  const file: LessonFile = { version: 1, lessons };
  writeJson(intakeLessonsPath(), file);
}

/** The workspace a lesson belongs to: the ids of the configured repositories, or of the one repository intake ran in when none is configured. */
export function lessonScope(config: Pick<HarnessConfig, 'repos'>, defaultRepoPath?: string): string[] {
  const ids = (config.repos ?? []).filter((r) => r && typeof r.path === 'string').map((r) => repoIdFor(r.path));
  if (!ids.length && defaultRepoPath) ids.push(repoIdFor(defaultRepoPath));
  return [...new Set(ids)].sort();
}

const sameScope = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

const GENERIC_SEGMENT = /^(?:api|rest|v\d+|services?|internal|public)$/i;
const isParam = (s: string) => /^[:{<[*]/.test(s) || /^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f-]{20,}$/i.test(s) || /^[A-Z][A-Z0-9]+-\d+$/.test(s);

function segments(routePath: string): string[] | null {
  const p = routePath.split(/[?#]/)[0];
  if (!p.startsWith('/') || p.length > 160 || !/^[\w./:{}<>[\]*~-]+$/.test(p)) return null;
  return p.split('/').filter(Boolean).map((s) => (isParam(s) ? ':id' : s));
}

/** A route as a lesson names it: no query, every parameter and id written `:id` (`/api/shop/orders/42` -> `/api/shop/orders/:id`). */
export function routeKey(routePath: string): string | undefined {
  const s = segments(routePath);
  return s && s.length ? '/' + s.join('/') : undefined;
}

/**
 * The part of a route that says which service it belongs to: the generic start (`api`, `v1`) and the first
 * segment after it (`/api/shop/orders/:id` -> `/api/shop/*`, `/orders` -> `/orders/*`).
 */
export function routePrefix(routePath: string): string | undefined {
  const s = segments(routePath);
  if (!s || !s.length) return undefined;
  const out: string[] = [];
  for (const seg of s) {
    if (seg === ':id') break;
    out.push(seg);
    if (!GENERIC_SEGMENT.test(seg)) break;
  }
  return out.length && !GENERIC_SEGMENT.test(out[out.length - 1]) ? `/${out.join('/')}/*` : undefined;
}

/** A name of a classifier rule, a kind or a table, kept to the characters such a name has. */
const word = (s: string) => s.split(':')[0].trim().replace(/[^\w.+/-]/g, '').slice(0, 40);

/**
 * The signal a "which repository" decision is filed under, the most telling part first: the route's prefix,
 * else the table, else the criterion's kind (with the repositories the code search could not tell apart,
 * when that is why the question came up).
 */
export function repoSignal(kind: string, facts: { routes: Array<{ path: string }>; tables: string[] }, tie?: string[]): string {
  const prefix = facts.routes.map((r) => routePrefix(r.path)).find((x) => !!x);
  if (prefix) return `route ${prefix}`;
  const table = facts.tables.map(word).find((t) => t.length >= 3);
  if (table) return `table ${table.toLowerCase()}`;
  return tie?.length ? `${word(kind)} criterion found in ${[...tie].sort().join(' and ')}` : `${word(kind)} criterion with no route or table`;
}

/**
 * The signal a kind decision is filed under: the kind the classifier picked, the rules that fired, and the
 * route prefix or table the criterion is about (so a lesson about one service's endpoints says nothing about
 * another's). Undefined when the ticket writes the check out itself (a method with its route, a status code, a
 * table or column): what the ticket states is never replaced by a lesson, so there is nothing to file.
 */
export function kindSignal(kind: string, rules: string[], facts: { routes: Array<{ path: string; method?: string }>; statuses: unknown[]; tables: string[]; columns: unknown[] }): string | undefined {
  if (facts.routes.some((r) => r.method) || facts.statuses.length || facts.tables.length || facts.columns.length) return undefined;
  const prefix = facts.routes.map((r) => routePrefix(r.path)).find((x) => !!x);
  // a route with no usable prefix is not general enough to file under
  if (facts.routes.length && !prefix) return undefined;
  const fired = [...new Set(rules.map(word).filter(Boolean))].sort();
  return `classified ${word(kind)}${fired.length ? ` by ${fired.join(', ')}` : ''}; ${prefix ? `route ${prefix}` : 'no route or table'}`;
}

export const methodSignal = (key: string) => `route ${key}`;
export const statusSignal = (method: string, key: string) => `${method.toUpperCase()} ${key}`;
export const namedRouteSignal = (key: string) => `route named ${key}`;

// ---------------------------------------------------------------------------
// Record, look up, forget
// ---------------------------------------------------------------------------

export interface DecisionEvent {
  decision: IntakeDecision;
  signal: string;
  answer: string;
}

/**
 * Store one decision per distinct signal. The lesson with the same answer gains one; a lesson with another
 * answer for the same signal loses one, and is removed when that leaves it at zero or was the second time in a row.
 */
export function recordDecisions(scope: string[], events: DecisionEvent[], source: 'answer' | 'correction', now: Date = new Date()): void {
  const seen = new Set<string>();
  const todo = events.filter((e) => {
    const k = `${e.decision}\n${e.signal}`;
    if (!e.signal || !e.answer || e.signal.length > 300 || e.answer.length > 300 || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (!todo.length) return;
  const at = now.toISOString();
  let lessons = listIntakeLessons();
  for (const e of todo) {
    const mine = (l: IntakeLesson) => l.decision === e.decision && l.signal === e.signal && sameScope(l.scope, scope);
    for (const l of lessons.filter((x) => mine(x) && x.answer !== e.answer)) {
      l.count -= 1;
      l.contradicted += 1;
      l.lastAt = at;
    }
    lessons = lessons.filter((l) => !(mine(l) && l.answer !== e.answer && (l.count <= 0 || l.contradicted >= DROP_AFTER_CONTRADICTIONS)));
    const same = lessons.find((l) => mine(l) && l.answer === e.answer);
    if (same) {
      same.count += 1;
      same.contradicted = 0;
      same.from[source === 'answer' ? 'answers' : 'corrections'] += 1;
      same.lastAt = at;
    } else {
      lessons.push({
        id: `in-${sha256([scope.join(','), e.decision, e.signal, e.answer].join('\n')).slice(0, 8)}`,
        decision: e.decision,
        signal: e.signal,
        answer: e.answer,
        scope,
        count: 1,
        from: { answers: source === 'answer' ? 1 : 0, corrections: source === 'correction' ? 1 : 0 },
        contradicted: 0,
        firstAt: at,
        lastAt: at,
      });
    }
  }
  // the oldest go first when the file would grow without end
  if (lessons.length > MAX_LESSONS) lessons = [...lessons].sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1)).slice(0, MAX_LESSONS);
  save(lessons);
}

/** The lessons of this workspace for one signal: every answer that stands for it. */
export function lessonsFor(scope: string[], decision: IntakeDecision, signal: string | undefined, all: IntakeLesson[] = listIntakeLessons()): IntakeLesson[] {
  if (!signal) return [];
  return all.filter((l) => l.decision === decision && l.signal === signal && sameScope(l.scope, scope));
}

/** The one lesson to use for a signal: the only answer that stands for it, given often enough. Two different answers: none. */
export function usableLesson(scope: string[], decision: IntakeDecision, signal: string | undefined, after: number, all?: IntakeLesson[]): IntakeLesson | undefined {
  const found = lessonsFor(scope, decision, signal, all);
  return found.length === 1 && found[0].count >= after ? found[0] : undefined;
}

/** Note that an intake used these lessons (at most one write a minute for each). */
export function markLessonsUsed(ids: string[], now: Date = new Date()): void {
  if (!ids.length) return;
  const lessons = listIntakeLessons();
  let changed = false;
  for (const l of lessons) {
    if (!ids.includes(l.id)) continue;
    if (l.lastUsedAt && now.getTime() - new Date(l.lastUsedAt).getTime() < 60_000) continue;
    l.lastUsedAt = now.toISOString();
    changed = true;
  }
  if (changed) save(lessons);
}

/** Remove one lesson, or all of them. Returns how many were removed. */
export function forgetIntakeLessons(id: string | 'all'): number {
  const lessons = listIntakeLessons();
  const keep = id === 'all' ? [] : lessons.filter((l) => l.id !== id);
  if (keep.length === lessons.length) return 0;
  save(keep);
  return lessons.length - keep.length;
}

/** `learned from 3 earlier answers (harness learn show)`: the origin written in the brief's why line. */
export function learnedFrom(l: Pick<IntakeLesson, 'count' | 'from'>): string {
  const what = l.from.corrections && l.from.answers ? 'answers and corrections' : l.from.corrections ? `correction${l.count === 1 ? '' : 's'}` : `answer${l.count === 1 ? '' : 's'}`;
  return `learned from ${l.count} earlier ${what} (harness learn show)`;
}

const DECISION_WORDS: Record<IntakeDecision, string> = { repo: 'repository', kind: 'kind of check', method: 'method', path: 'route', status: 'status' };

/** One lesson in words, for `harness learn show` (`nameOf` turns a repository id into its name). */
export function describeIntakeLesson(l: IntakeLesson, after: number, nameOf: (id: string) => string = (x) => x, all: IntakeLesson[] = []): string {
  const names = (s: string) => s.replace(/[a-z0-9][a-z0-9._-]*-[0-9a-f]{6}\b/g, (m) => nameOf(m));
  const answer = l.decision === 'repo' ? l.answer.split('+').map(nameOf).join(' and ') : l.answer;
  const rival = all.some((x) => x.id !== l.id && x.decision === l.decision && x.signal === l.signal && sameScope(x.scope, l.scope));
  const state = rival ? 'not used: another answer stands for the same signal, so intake asks' : l.count >= after ? 'used in place of the question' : `not used yet: given ${l.count} of ${after} times`;
  const given = [l.from.answers ? `${l.from.answers} answer(s)` : '', l.from.corrections ? `${l.from.corrections} correction(s)` : ''].filter(Boolean).join(', ');
  return `- ${l.id}  ${DECISION_WORDS[l.decision]}: ${names(l.signal)} -> ${answer}\n    count ${l.count} (${given}${l.contradicted ? `; contradicted ${l.contradicted}` : ''}); ${state}; last given ${l.lastAt.slice(0, 10)}; last used ${l.lastUsedAt ? l.lastUsedAt.slice(0, 10) : 'never'}`;
}
