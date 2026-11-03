/**
 * `harness jira map`: the project's epics with their tickets, and the tickets
 * without an epic grouped by component, from the cache only (no network).
 * Each epic row carries its counts by status category, its children's keys,
 * the content hash the digest compares (H5) and, once an understanding was
 * imported, the first sentence of its state. Deterministic (`computedAt` is
 * the cache's `fetchedAt`). Writes map.json (keys only; summaries stay in
 * samples.json) and map.txt.
 */
import * as path from 'node:path';
import { sha256 } from '../lib/hash';
import { writeJson, writeTextAtomic } from '../lib/fsx';
import { instrument } from '../lib/log';
import { slug } from '../lib/paths';
import { short } from '../lib/text';
import { jiraDir, listEpicUnderstandings, loadMap, loadSamples, type CachedIssue, type EpicRow, type EpicUnderstanding, type MapFile, type NoEpicGroup, type SamplesFile, type StatusCategory } from './cache';
import { isEpic } from './practice';

/** Groups without an epic smaller than this merge into `no-epic:other`. */
export const MIN_GROUP = 3;
const TEXT_CHILDREN = 25;

/**
 * What a digest compares to tell a changed epic from a current one (H5): per
 * ticket its key, status, resolution date and content hash (never `updated`,
 * which moves on every comment), over the sorted set of tickets.
 */
export function ticketsHashOf(issues: Array<Pick<CachedIssue, 'key' | 'status' | 'resolved' | 'contentHash'>>): string {
  return sha256(
    [...issues]
      .sort((a, b) => (a.key < b.key ? -1 : 1))
      .map((i) => `${i.key}:${i.status}:${i.resolved ?? ''}:${i.contentHash}`)
      .join('\n'),
  );
}

/** Issue keys in their natural order: SHOP-41 before SHOP-102 before SHOP-1000. */
export function byKey(a: string, b: string): number {
  const [pa, na] = [a.replace(/-\d+$/, ''), Number(/-(\d+)$/.exec(a)?.[1] ?? 0)];
  const [pb, nb] = [b.replace(/-\d+$/, ''), Number(/-(\d+)$/.exec(b)?.[1] ?? 0)];
  return pa < pb ? -1 : pa > pb ? 1 : na - nb;
}

/** The first sentence of a text, at most `n` characters. */
export function firstSentenceOf(text: string, n = 160): string {
  const t = text.replace(/\s+/g, ' ').trim();
  const m = /^(.*?[.!?])(\s|$)/.exec(t);
  return short(m ? m[1] : t, n);
}

function counts(children: CachedIssue[]): { done: number; inProgress: number; todo: number } {
  const by = (c: StatusCategory) => children.filter((i) => i.statusCategory === c).length;
  return { done: by('done'), inProgress: by('indeterminate'), todo: by('new') };
}

function maxIso(a: string, b: string): string {
  return b > a ? b : a;
}

export function computeMap(samples: SamplesFile, understandings: EpicUnderstanding[]): MapFile {
  const all = Object.values(samples.issues).sort((a, b) => byKey(a.key, b.key));
  const byId = new Map(understandings.map((u) => [u.epic, u]));
  const epicIssues = new Map(all.filter(isEpic).map((i) => [i.key, i]));
  const work = all.filter((i) => !isEpic(i) && !i.subtask);
  const children = new Map<string, CachedIssue[]>();
  const loose: CachedIssue[] = [];
  for (const i of work) {
    if (i.epic) (children.get(i.epic) ?? children.set(i.epic, []).get(i.epic)!).push(i);
    else loose.push(i);
  }
  for (const k of epicIssues.keys()) if (!children.has(k)) children.set(k, []);
  const understood = (id: string) => {
    const u = byId.get(id);
    return u ? { state: firstSentenceOf(u.state.text), understoodAt: u.importedAt } : {};
  };
  const epics: EpicRow[] = [...children].map(([key, kids]) => {
    const e = epicIssues.get(key);
    const updated = kids.reduce((m, i) => maxIso(m, i.updated), e?.updated ?? '');
    return {
      key,
      summary: e?.summary ?? '(epic not in the cache)',
      status: e?.status ?? '',
      statusCategory: e?.statusCategory ?? 'new',
      tickets: kids.length,
      ...counts(kids),
      updated,
      children: kids.map((i) => i.key),
      ticketsHash: ticketsHashOf([...(e ? [e] : []), ...kids]),
      ...understood(key),
    };
  });
  epics.sort((a, b) => Number(a.statusCategory === 'done') - Number(b.statusCategory === 'done') || (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : 0) || (a.key < b.key ? -1 : 1));

  // Tickets without an epic, by first component; small groups merge into "other".
  const groups = new Map<string, { component: string; issues: CachedIssue[] }>();
  for (const i of loose) {
    const component = [...i.components].sort()[0] ?? 'none';
    const id = `no-epic:${component === 'none' ? 'none' : slug(component)}`;
    const g = groups.get(id) ?? groups.set(id, { component, issues: [] }).get(id)!;
    g.issues.push(i);
  }
  const other: CachedIssue[] = [];
  for (const [id, g] of [...groups]) {
    if (g.issues.length < MIN_GROUP && id !== 'no-epic:other') {
      other.push(...g.issues);
      groups.delete(id);
    }
  }
  if (other.length) {
    const g = groups.get('no-epic:other') ?? groups.set('no-epic:other', { component: 'other', issues: [] }).get('no-epic:other')!;
    g.issues.push(...other);
  }
  const noEpic: NoEpicGroup[] = [...groups]
    .sort((a, b) => b[1].issues.length - a[1].issues.length || (a[0] < b[0] ? -1 : 1))
    .map(([id, g]) => {
      const kids = g.issues.sort((a, b) => byKey(a.key, b.key));
      return { id: id as NoEpicGroup['id'], component: g.component, tickets: kids.length, done: counts(kids).done, children: kids.map((i) => i.key), ticketsHash: ticketsHashOf(kids), ...understood(id) };
    });
  return { version: 1, project: samples.project, computedAt: samples.fetchedAt, epics, noEpic };
}

function child(i: CachedIssue | undefined, key: string): string {
  if (!i) return `  ${key}`;
  return `  ${key}  ${i.type}  ${i.status}  ${(i.resolved ?? i.updated).slice(0, 10)}  ${i.assignee?.name ?? '-'}  ${i.fixVersions[0] ?? '-'}  ${short(i.summary, 80)}`;
}

export function renderMap(m: MapFile, samples: SamplesFile): string {
  const L: string[] = [];
  const total = Object.keys(samples.issues).length;
  L.push(`Epic map for ${m.project} (${total} tickets cached on ${m.computedAt.slice(0, 10)})`);
  if (!m.epics.length) L.push('No epics in the cache.');
  for (const e of m.epics) {
    const state = e.state ? `  (understood ${e.understoodAt?.slice(0, 10)}: "${e.state}")` : '';
    L.push(`${e.key}  ${short(e.summary, 80)}  [${e.status || '?'}]  ${e.tickets} ticket${e.tickets === 1 ? '' : 's'}: ${e.done} done, ${e.inProgress} in progress, ${e.todo} to do${state}`);
    for (const k of e.children.slice(0, TEXT_CHILDREN)) L.push(child(samples.issues[k], k));
    if (e.children.length > TEXT_CHILDREN) L.push(`  (+${e.children.length - TEXT_CHILDREN} more: harness jira epic ${e.key})`);
  }
  const loose = m.noEpic.reduce((n, g) => n + g.tickets, 0);
  if (m.noEpic.length) L.push(`No epic (${loose} tickets)`);
  for (const g of m.noEpic) {
    const state = g.state ? `  (understood ${g.understoodAt?.slice(0, 10)}: "${g.state}")` : '';
    L.push(`${g.id}  ${g.component} (${g.tickets}): ${g.done} done${state}`);
    for (const k of g.children.slice(0, TEXT_CHILDREN)) L.push(child(samples.issues[k], k));
    if (g.children.length > TEXT_CHILDREN) L.push(`  (+${g.children.length - TEXT_CHILDREN} more: harness jira epic ${g.id})`);
  }
  return L.join('\n') + '\n';
}

/** Compute the map from the cache and the imported understandings, and write map.json and map.txt. */
export function writeMap(project: string): { map: MapFile; text: string } | null {
  const samples = loadSamples(project);
  if (!samples) return null;
  const map = computeMap(samples, listEpicUnderstandings(project));
  const text = renderMap(map, samples);
  writeJson(path.join(jiraDir(project), 'map.json'), map);
  writeTextAtomic(path.join(jiraDir(project), 'map.txt'), text);
  return { map, text };
}

/** map.json, computed and written when absent (null without a cache). */
export function mapFor(project: string): MapFile | null {
  return loadMap(project) ?? writeMap(project)?.map ?? null;
}

/** The epics (open first) then the groups without an epic, as rows with `key` (a group's key is its id). */
export function epicList(project: string): EpicRow[] {
  const m = mapFor(project);
  if (!m) return [];
  return [
    ...m.epics,
    ...m.noEpic.map((g): EpicRow => ({ key: g.id, summary: `tickets without an epic, component ${g.component}`, status: '', statusCategory: 'indeterminate', tickets: g.tickets, done: g.done, inProgress: 0, todo: g.tickets - g.done, updated: '', children: g.children, ticketsHash: g.ticketsHash, ...(g.state ? { state: g.state } : {}), ...(g.understoodAt ? { understoodAt: g.understoodAt } : {}) })),
  ];
}

/** `harness jira map`. */
export function runMap(project: string): { exitCode: number; message: string; json: Record<string, unknown> } {
  const r = writeMap(project);
  if (!r) return { exitCode: 1, message: `no Jira cache for ${project}; run: harness jira fetch --from <a ${project} ticket key>`, json: { exitCode: 1 } };
  instrument({ event: 'jira.map', counts: { epics: r.map.epics.length, groups: r.map.noEpic.length } });
  return { exitCode: 0, message: r.text.trimEnd(), json: { exitCode: 0, ...r.map } };
}
