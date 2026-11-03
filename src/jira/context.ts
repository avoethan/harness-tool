/**
 * The Epic block of a brief and of its write-up, computed at print time from
 * the local Jira cache only (never stored on the brief, never a Jira call):
 * the ticket's epic, its sibling counts and keys, and one paragraph of the
 * epic's state when an understanding was imported, labelled as agent-written.
 * At most one `run:` line says what to do next, in this order: the cache is
 * missing or stale (fetch), the epic is not understood or changed since
 * (digest that epic), the project understanding was never shown (show it).
 * The map leaves sub-tasks out, so a key it does not hold is looked up in
 * samples.json: a cached sub-task takes its parent's epic or group.
 */
import type { BriefJira } from '../intake/brief';
import { short } from '../lib/text';
import {
  ageOf,
  daysSince,
  loadEpicUnderstanding,
  loadProjectUnderstanding,
  EPOCH_FROM,
  loadSamples,
  notesPath,
  projectOf,
  readNotes,
  REVIEW_DAYS,
  STALE_DAYS,
} from './cache';
import { mapFor } from './map';

export const AGENT_LABEL = 'agent-written from the Jira cache, unverified';

export interface EpicContext {
  key: string;
  project: string;
  /** null: no epic (or none known). */
  epicKey: string | null;
  epicSummary?: string;
  epicStatus?: string;
  siblings: { total: number; done: number; inProgress: number; todo: number };
  /** At most 30, map order, the ticket itself excluded. */
  siblingKeys: string[];
  noEpicGroup?: { id: string; component: string; tickets: number };
  understanding?: { state: string; importedAt: string; days: number; past: boolean };
  /** The cache's fetch time; null when there is no cache for the project. */
  cacheFetchedAt: string | null;
  cacheDays: number | null;
  /** The ticket is in the cache. */
  cached: boolean;
  /** A cached sub-task: its parent, through which it has its epic or group. */
  parent?: string;
  projectUnderstood: boolean;
  projectShown: boolean;
  notesEmpty: boolean;
  run?: string;
  label: typeof AGENT_LABEL;
}

/** The Epic block's facts for a ticket key and the issue's fields on the brief; null when the key names no project. */
export function epicContextFor(key: string | undefined, meta: BriefJira | undefined, now: Date = new Date()): EpicContext | null {
  if (!key) return null;
  const project = meta?.project ?? projectOf(key);
  if (!project) return null;
  let map;
  try {
    map = mapFor(project);
  } catch {
    map = null;
  }
  const pu = safe(() => loadProjectUnderstanding(project));
  const ctx: EpicContext = {
    key,
    project,
    epicKey: meta?.epic?.key ?? null,
    ...(meta?.epic?.summary ? { epicSummary: meta.epic.summary } : {}),
    siblings: { total: 0, done: 0, inProgress: 0, todo: 0 },
    siblingKeys: [],
    cacheFetchedAt: map?.computedAt ?? null,
    cacheDays: map ? ageOf(map.computedAt, now).days : null,
    cached: false,
    projectUnderstood: !!pu,
    projectShown: !!pu?.shownAt,
    notesEmpty: !safe(() => readNotes(project)),
    label: AGENT_LABEL,
  };
  let hash: string | undefined;
  let groupId: string | undefined;
  if (map) {
    const inMap = (k: string) => map.epics.some((e) => e.children.includes(k) || e.key === k) || map.noEpic.some((g) => g.children.includes(k));
    let at = key;
    ctx.cached = inMap(key);
    if (!ctx.cached) {
      const issue = safe(() => loadSamples(project))?.issues[key];
      ctx.cached = !!issue;
      if (issue?.subtask && issue.parent) {
        ctx.parent = issue.parent;
        at = issue.parent;
      }
    }
    const row = map.epics.find((e) => e.children.includes(at) || e.key === at) ?? (ctx.epicKey ? map.epics.find((e) => e.key === ctx.epicKey) : undefined);
    const group = row ? undefined : map.noEpic.find((g) => g.children.includes(at));
    if (row) {
      ctx.epicKey = row.key;
      if (row.summary && row.summary !== '(epic not in the cache)') ctx.epicSummary = row.summary;
      if (row.status) ctx.epicStatus = row.status;
      ctx.siblings = { total: row.tickets, done: row.done, inProgress: row.inProgress, todo: row.todo };
      ctx.siblingKeys = row.children.filter((k) => k !== key).slice(0, 30);
      hash = row.ticketsHash;
    } else if (group) {
      ctx.epicKey = null;
      ctx.noEpicGroup = { id: group.id, component: group.component, tickets: group.tickets };
      ctx.siblingKeys = group.children.filter((k) => k !== key).slice(0, 30);
      hash = group.ticketsHash;
      groupId = group.id;
    }
  }
  const uid = ctx.epicKey ?? groupId;
  const u = uid ? safe(() => loadEpicUnderstanding(project, uid)) : null;
  if (u) {
    const days = daysSince(u.importedAt, now);
    ctx.understanding = { state: short(u.state.text, 400), importedAt: u.importedAt, days, past: days > REVIEW_DAYS };
  }
  // The one next step.
  const walk = safe(() => loadSamples(project))?.scopes?.[`project:${project}`]?.resume?.from === EPOCH_FROM;
  if (!map || walk) ctx.run = `harness jira fetch --from ${key} --all`;
  else if ((ctx.cacheDays ?? 0) > STALE_DAYS || !ctx.cached) ctx.run = `harness jira fetch --from ${key} --since`;
  // A group id names no project, and the digest would take jira.project's: name it.
  else if (uid && (!u || (hash && u.ticketsHash !== hash) || ctx.understanding?.past)) ctx.run = `harness jira digest --epic ${uid}${groupId ? ` --project ${project}` : ''}`;
  else if (pu && !pu.shownAt) ctx.run = `harness jira show ${project}`;
  return ctx;
}

function safe<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}

function counts(c: EpicContext): string {
  const s = c.siblings;
  return `${s.total} ticket${s.total === 1 ? '' : 's'}, ${s.done} done, ${s.inProgress} in progress, ${s.todo} to do`;
}

function siblingList(c: EpicContext): string {
  if (!c.siblingKeys.length) return '';
  const shown = c.siblingKeys.slice(0, 4);
  const more = Math.max(0, (c.noEpicGroup ? c.noEpicGroup.tickets : c.siblings.total) - 1 - shown.length);
  return `; siblings ${shown.join(', ')}${more ? ` (+${more})` : ''}`;
}

/** The brief's Epic block (no ticket text but the epic's summary and the labelled state paragraph). */
export function epicContextLines(c: EpicContext | null): string[] {
  if (!c) return [];
  const L: string[] = [];
  const quoted = c.epicSummary ? ` "${short(c.epicSummary, 80)}"` : '';
  if (c.cacheFetchedAt === null) {
    if (c.epicKey) {
      L.push(`Epic: ${c.epicKey}${quoted} (from Jira); siblings unknown: no Jira cache for ${c.project} yet`);
      if (c.run) L.push(`  run: ${c.run}`);
    } else L.push(`Epic: unknown (no Jira cache for ${c.project}; run: harness jira fetch --from ${c.key} --all)`);
    return L;
  }
  const age = `Jira cache ${c.cacheDays} day${c.cacheDays === 1 ? '' : 's'} old`;
  if (c.epicKey) L.push(`Epic: ${c.epicKey}${quoted}${c.epicStatus ? ` (${c.epicStatus})` : ''}: ${counts(c)}${siblingList(c)}`);
  else if (c.noEpicGroup) L.push(`Epic: none (${c.key} has no epic; ${c.noEpicGroup.tickets} tickets without an epic share ${c.noEpicGroup.component === 'none' ? 'no component' : c.noEpicGroup.component === 'other' ? 'a small component' : `component ${c.noEpicGroup.component}`}${siblingList(c)})`);
  else if (c.cached && c.parent) L.push(`Epic: unknown (${c.key} is a sub-task of ${c.parent}, which is not in the Jira cache)`);
  else L.push(`Epic: unknown (${c.key} is not in the Jira cache)`);
  if (c.epicKey || c.noEpicGroup) {
    if (c.understanding) {
      const past = c.understanding.past ? `; understood ${c.understanding.days} days ago, past review` : '';
      L.push(`  State (${c.label}): ${c.understanding.state} (understood ${c.understanding.importedAt.slice(0, 10)}${past}; ${age})`);
    } else L.push(`  State: not analysed yet (${age})`);
  }
  if (c.run) L.push(`  run: ${c.run}`);
  else if (c.projectShown && c.notesEmpty) L.push(`  Project understanding of ${c.project} shown to the user (their notes file is empty: ${notesPath(c.project)})`);
  return L;
}

/** The write-up's Scope line: keys and counts only (the write-up is pasted into a pull request). */
export function epicScopeLine(c: EpicContext | null): string | null {
  if (!c) return null;
  if (c.epicKey) return `- Epic: ${c.epicKey}${c.epicSummary ? ` "${short(c.epicSummary, 80)}"` : ''}${c.cacheFetchedAt !== null && c.siblings.total ? ` (${c.siblings.done} of ${c.siblings.total} tickets done)` : ''}`;
  if (c.noEpicGroup) return '- Epic: none';
  return null;
}

/** The project understanding's two paragraphs for drafts, labelled; null when none was imported. */
export function projectSummaryFor(project: string): { summary: string; state: string; importedAt: string; shown: boolean; label: typeof AGENT_LABEL } | null {
  const u = safe(() => loadProjectUnderstanding(project));
  if (!u) return null;
  return { summary: u.summary.text, state: u.state.text, importedAt: u.importedAt, shown: !!u.shownAt, label: AGENT_LABEL };
}
