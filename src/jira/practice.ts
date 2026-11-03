/**
 * `harness jira practice`: how the project fills its fields, from the cache
 * only (no network). Fill rates, the values in use, the story point scale,
 * where acceptance criteria live, the people and teams seen. Deterministic:
 * `computedAt` is the cache's `fetchedAt`, so two runs on one cache write the
 * same bytes. Writes practice.json (read by `jira draft` for defaults and
 * hints) and practice.txt.
 */
import * as path from 'node:path';
import { writeJson, writeTextAtomic } from '../lib/fsx';
import { instrument } from '../lib/log';
import { jiraDir, loadFields, loadSamples, type CachedIssue, type FieldsFile, type PracticeFile, type SamplesFile } from './cache';

const TOP = 20;
const AC_HEADING_RE = /^h[1-6]\.\s*(acceptance criteria)\s*$/im;
const AC_LABEL_RE = /^\*?acceptance criteria\*?:?\s*$/im;

function top(counts: Map<string, number>, n = TOP): Array<{ value: string; count: number }> {
  return [...counts]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, n)
    .map(([value, count]) => ({ value, count }));
}

function bump(m: Map<string, number>, k: string | undefined): void {
  if (k) m.set(k, (m.get(k) ?? 0) + 1);
}

function rate(n: number, of: number): number {
  return of ? Math.round((n / of) * 100) / 100 : 0;
}

/** The newest value by ticket creation among the tickets that have one. */
function lastUsed(issues: CachedIssue[], get: (i: CachedIssue) => string | undefined): string | undefined {
  let best: CachedIssue | undefined;
  for (const i of issues) if (get(i) && (!best || i.created > best.created)) best = i;
  return best ? get(best) : undefined;
}

export function isEpic(i: Pick<CachedIssue, 'type' | 'hierarchyLevel'>): boolean {
  return /^epic$/i.test(i.type) || i.hierarchyLevel === 1;
}

export function computePractice(samples: SamplesFile, fields: FieldsFile | null): PracticeFile {
  const issues = Object.values(samples.issues).sort((a, b) => (a.key < b.key ? -1 : 1));
  const n = issues.length;
  const named = fields?.named;
  const types = new Map<string, number>();
  for (const i of issues) bump(types, i.type || 'unknown');

  const out: PracticeFile['fields'] = {};
  const field = (id: string, name: string, has: (i: CachedIssue) => boolean, values?: (i: CachedIssue) => string[], last?: (i: CachedIssue) => string | undefined) => {
    const filled = issues.filter(has).length;
    const entry: PracticeFile['fields'][string] = { name, filled, fillRate: rate(filled, n) };
    if (values) {
      const m = new Map<string, number>();
      for (const i of issues) for (const v of values(i)) bump(m, v);
      entry.values = top(m);
    }
    const lu = last ? lastUsed(issues, last) : undefined;
    if (lu) entry.lastUsed = lu;
    out[id] = entry;
  };
  field('description', 'Description', (i) => !!i.description.trim());
  field('labels', 'Labels', (i) => i.labels.length > 0, (i) => i.labels);
  field('components', 'Components', (i) => i.components.length > 0, (i) => i.components);
  field('fixVersions', 'Fix versions', (i) => i.fixVersions.length > 0, (i) => i.fixVersions, (i) => i.fixVersions[i.fixVersions.length - 1]);
  field('priority', 'Priority', (i) => !!i.priority, (i) => (i.priority ? [i.priority] : []));
  field('assignee', 'Assignee', (i) => !!i.assignee);
  field(named?.sprint ?? 'sprint', 'Sprint', (i) => !!i.sprint, (i) => (i.sprint ? [i.sprint.name] : []), (i) => i.sprint?.name);
  field(named?.storyPoints ?? 'storyPoints', 'Story points', (i) => i.storyPoints !== undefined);
  field(named?.team ?? 'team', 'Team', (i) => !!i.team, (i) => (i.team ? [i.team.name] : []));
  field(named?.epicLink ?? 'epic', 'Epic', (i) => !!i.epic);
  if (named?.acceptance) field(named.acceptance, 'Acceptance criteria field', (i) => !!i.acceptance?.trim());

  const points = issues.map((i) => i.storyPoints).filter((p): p is number => typeof p === 'number');
  const pc = new Map<number, number>();
  for (const p of points) pc.set(p, (pc.get(p) ?? 0) + 1);
  const scale = [...pc].filter(([, c]) => points.length < 10 || c >= 2).map(([v]) => v).sort((a, b) => a - b);
  const sorted = [...points].sort((a, b) => a - b);
  const median = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null;

  // Acceptance criteria: in the field, in a description section, both, or nowhere (majority rule).
  let inField = 0;
  let inDesc = 0;
  let heading: string | undefined;
  for (const i of issues) {
    if (i.acceptance?.trim()) inField++;
    const m = AC_HEADING_RE.exec(i.description);
    if (m || AC_LABEL_RE.test(i.description)) {
      inDesc++;
      if (m && !heading) heading = m[0].trim();
    }
  }
  const either = issues.filter((i) => i.acceptance?.trim() || AC_HEADING_RE.test(i.description) || AC_LABEL_RE.test(i.description)).length;
  const location: PracticeFile['acceptance']['location'] =
    !either ? 'none' : inField >= 0.3 * either && inDesc >= 0.3 * either ? 'mixed' : inField >= inDesc ? 'field' : 'description';

  const people = new Map<string, { display: string; id?: string; count: number }>();
  for (const i of issues) {
    for (const p of [i.assignee, i.reporter]) {
      if (!p) continue;
      const k = p.id ?? p.name;
      const cur = people.get(k) ?? { display: p.name, ...(p.id ? { id: p.id } : {}), count: 0 };
      cur.count++;
      people.set(k, cur);
    }
  }
  const teams = new Map<string, { id?: string; name: string; count: number }>();
  for (const i of issues) {
    if (!i.team) continue;
    const k = i.team.id ?? i.team.name;
    const cur = teams.get(k) ?? { ...(i.team.id ? { id: i.team.id } : {}), name: i.team.name, count: 0 };
    cur.count++;
    teams.set(k, cur);
  }
  const byCount = <T extends { count: number; name?: string; display?: string }>(a: T, b: T) => b.count - a.count || String(a.display ?? a.name).localeCompare(String(b.display ?? b.name));
  const nonEpics = issues.filter((i) => !isEpic(i) && !i.subtask);

  return {
    version: 1,
    project: samples.project,
    computedAt: samples.fetchedAt,
    tickets: n,
    types: top(types, 50).map((t) => ({ name: t.value, count: t.count })),
    fields: out,
    storyPoints: { filled: points.length, scale, median },
    acceptance: { location, ...(named?.acceptance ? { fieldId: named.acceptance } : {}), ...(heading ? { heading } : {}), rate: rate(either, n) },
    people: [...people.values()].sort(byCount).slice(0, 200),
    teams: [...teams.values()].sort(byCount).slice(0, 100),
    epics: { withEpic: nonEpics.filter((i) => i.epic).length, withoutEpic: nonEpics.filter((i) => !i.epic).length, epicCount: issues.filter(isEpic).length },
  };
}

const pct = (r: number) => `${Math.round(r * 100)}%`;

export function renderPractice(p: PracticeFile): string {
  const L: string[] = [];
  L.push(`Field practice for ${p.project} (${p.tickets} tickets cached on ${p.computedAt.slice(0, 10)})`);
  L.push(`Types: ${p.types.map((t) => `${t.name} ${t.count}`).join(', ') || 'none'}`);
  L.push(`Filled: ${Object.values(p.fields).map((f) => `${f.name.toLowerCase()} ${pct(f.fillRate)}`).join(', ')}`);
  for (const f of Object.values(p.fields)) {
    if (f.values?.length) L.push(`${f.name} in use: ${f.values.map((v) => `${v.value} ${v.count}`).join(', ')}${f.lastUsed ? ` (latest: ${f.lastUsed})` : ''}`);
  }
  L.push(p.storyPoints.filled ? `Story points: ${p.storyPoints.filled} tickets; scale ${p.storyPoints.scale.join(', ') || '-'}; median ${p.storyPoints.median ?? '-'}` : 'Story points: not used');
  const ac = p.acceptance;
  L.push(
    ac.location === 'none'
      ? 'Acceptance criteria: not found in the tickets'
      : `Acceptance criteria: ${ac.location === 'field' ? `in the field ${ac.fieldId ?? ''}`.trim() : ac.location === 'description' ? `in the description${ac.heading ? ` under "${ac.heading}"` : ''}` : 'both in the field and in the description'} (${pct(ac.rate)} of tickets have them)`,
  );
  L.push(`People: ${p.people.length} seen as assignee or reporter${p.teams.length ? `; teams in use: ${p.teams.map((t) => `${t.name} ${t.count}`).join(', ')}` : ''}`);
  L.push(`Epics: ${p.epics.withEpic} tickets in ${p.epics.epicCount} epics, ${p.epics.withoutEpic} without an epic`);
  return L.join('\n') + '\n';
}

/** `harness jira practice`: compute, write practice.json and practice.txt, return the text. */
export function runPractice(project: string): { exitCode: number; message: string; json: Record<string, unknown> } {
  const samples = loadSamples(project);
  if (!samples) return { exitCode: 1, message: `no Jira cache for ${project}; run: harness jira fetch --from <a ${project} ticket key>`, json: { exitCode: 1 } };
  const p = computePractice(samples, loadFields(project));
  writeJson(path.join(jiraDir(project), 'practice.json'), p);
  const text = renderPractice(p);
  writeTextAtomic(path.join(jiraDir(project), 'practice.txt'), text);
  instrument({ event: 'jira.practice', counts: { tickets: p.tickets } });
  return { exitCode: 0, message: text.trimEnd(), json: { exitCode: 0, ...p } };
}
