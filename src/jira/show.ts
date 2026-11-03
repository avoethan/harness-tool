/**
 * `harness jira show <KEY|PROJECT>` and `harness jira epic <KEY>`: answers
 * from the local cache only (never a Jira call). A ticket with its epic and
 * the epic's state; an epic (or a group without an epic) with its tickets and
 * its understanding; the project understanding with the user's notes, which
 * `show <PROJECT>` records as shown (the one confirmation). Agent-written
 * text is always printed with its label.
 */
import { writeJson } from '../lib/fsx';
import { short } from '../lib/text';
import { JIRA_KEY_RE, JIRA_PROJECT_RE } from '../intake/jira';
import {
  ageOf,
  loadEpicUnderstanding,
  loadProjectUnderstanding,
  listProjects,
  loadSamples,
  notesPath,
  projectFile,
  projectOf,
  readNotes,
  type CachedIssue,
  type Claim,
  type EpicUnderstanding,
  type ProjectUnderstanding,
  type SamplesFile,
} from './cache';
import { AGENT_LABEL } from './context';
import { epicList, mapFor } from './map';

export interface ShowOutcome {
  exitCode: number;
  message: string;
  json: Record<string, unknown>;
}

function out(exitCode: number, message: string, json: Record<string, unknown> = {}): ShowOutcome {
  return { exitCode, message, json: { exitCode, ...json } };
}

function claimLine(c: Claim): string {
  return `- ${c.text} [${c.keys.join(', ')}]`;
}

function cachedLine(s: SamplesFile, now: Date): string {
  const a = ageOf(s.fetchedAt, now);
  return `cached ${a.days} day${a.days === 1 ? '' : 's'} ago${a.stale ? ' (stale)' : ''}`;
}

/** An epic (or group) understanding as text: purpose, state, done, open, decisions, each point with its keys. */
export function renderEpicText(u: EpicUnderstanding): string[] {
  const L = [`Understanding of ${u.epic} (${AGENT_LABEL}; imported ${u.importedAt.slice(0, 10)} from bundle ${u.bundleId}, ${u.tickets} tickets):`];
  L.push(`Purpose: ${u.purpose.text} [${u.purpose.keys.join(', ')}]`);
  L.push(`State: ${u.state.text} [${u.state.keys.join(', ')}]`);
  for (const [name, list] of [['Done', u.done], ['Open', u.open], ['Decisions', u.decisions]] as const) {
    if (!list.length) continue;
    L.push(`${name}:`, ...list.map(claimLine));
  }
  return L;
}

/** The project understanding as project.txt: the two paragraphs, themes, risks, the epics, the user's notes. */
export function renderProjectText(u: ProjectUnderstanding, notes: string, notesFile: string): string {
  const L = [`# ${u.project}: the project as understood on ${u.importedAt.slice(0, 10)}`, '', `(${AGENT_LABEL}; bundle ${u.bundleId}, from ${u.epics.length} epic and group understandings)`, ''];
  L.push(`Summary: ${u.summary.text} [${u.summary.keys.join(', ')}]`, '', `State: ${u.state.text} [${u.state.keys.join(', ')}]`, '');
  if (u.themes.length) L.push('## Themes', ...u.themes.map(claimLine), '');
  if (u.risks.length) L.push('## Risks', ...u.risks.map(claimLine), '');
  let rows: ReturnType<typeof epicList> = [];
  try {
    rows = epicList(u.project);
  } catch {
    rows = [];
  }
  if (rows.length) {
    L.push('## Epics');
    for (const e of rows) L.push(`- ${e.key} ${short(e.summary, 70)}${e.status ? ` (${e.status})` : ''}: ${e.done} of ${e.tickets} done${e.state ? `; ${e.state}` : ''}`);
    L.push('');
  }
  L.push('## Your notes', notes ? notes : `(none yet; write them in ${notesFile})`);
  return L.join('\n') + '\n';
}

function issueText(i: CachedIssue, s: SamplesFile, now: Date): string[] {
  const L = [`${i.key} (${i.type || 'issue'}, ${i.status}; ${cachedLine(s, now)})`, `Summary: ${i.summary}`];
  const people = [i.assignee ? `assignee ${i.assignee.name}` : 'unassigned', ...(i.reporter ? [`reporter ${i.reporter.name}`] : []), ...(i.priority ? [`priority ${i.priority}`] : []), ...(i.storyPoints !== undefined ? [`${i.storyPoints} points`] : [])];
  L.push(people.join('; '));
  const lists = [i.labels.length ? `labels ${i.labels.join(', ')}` : '', i.components.length ? `components ${i.components.join(', ')}` : '', i.fixVersions.length ? `fix versions ${i.fixVersions.join(', ')}` : '', i.sprint ? `sprint ${i.sprint.name}` : '', i.team ? `team ${i.team.name}` : ''].filter(Boolean);
  if (lists.length) L.push(lists.join('; '));
  L.push(`created ${i.created.slice(0, 10)}; updated ${i.updated.slice(0, 10)}${i.resolved ? `; resolved ${i.resolved.slice(0, 10)}` : ''}`);
  if (i.links.length) L.push(`Links: ${i.links.map((l) => `${l.type} ${l.dir === 'in' ? 'from' : 'to'} ${l.key}`).join(', ')}`);
  if (i.description) L.push('', 'Description:', i.description + (i.descriptionTruncated ? '\n(cut at 20000 characters)' : ''));
  if (i.acceptance) L.push('', 'Acceptance criteria (field):', i.acceptance);
  return L;
}

/** `harness jira show <KEY>`. */
export function showIssue(key: string, now: Date = new Date()): ShowOutcome {
  const project = projectOf(key);
  if (!project) return out(2, `"${key.slice(0, 40)}" is not a Jira issue key (expected something like SHOP-102)`);
  const s = loadSamples(project);
  const i = s?.issues[key];
  if (!s || !i) return out(1, `${key} is not in the Jira cache; run: harness jira fetch --jql "key = ${key}" --project ${project}`);
  const L = issueText(i, s, now);
  const map = mapFor(project);
  const row = map?.epics.find((e) => e.key === (i.epic ?? '') || e.children.includes(key));
  const group = row ? undefined : map?.noEpic.find((g) => g.children.includes(key));
  const uid = row?.key ?? group?.id;
  const u = uid ? loadEpicUnderstanding(project, uid) : null;
  L.push('');
  if (row) L.push(`Epic: ${row.key} "${short(row.summary, 80)}"${row.status ? ` (${row.status})` : ''}: ${row.done} of ${row.tickets} tickets done`);
  else if (group) L.push(`Epic: none (group ${group.id}, ${group.tickets} tickets)`);
  if (u) L.push(`Epic state (${AGENT_LABEL}): ${u.state.text} (understood ${u.importedAt.slice(0, 10)})`);
  else if (uid) L.push(`Epic state: not analysed yet (harness jira digest --epic ${uid}${group ? ` --project ${project}` : ''})`);
  return out(0, L.join('\n'), { issue: i, epic: uid ?? null, ...(u ? { understanding: { state: u.state, importedAt: u.importedAt, label: AGENT_LABEL } } : {}) });
}

/** `harness jira show <PROJECT>`: the project understanding; records `shownAt` the first time. */
export function showProject(project: string, opts: { markShown: boolean; now?: Date }): ShowOutcome {
  const u = loadProjectUnderstanding(project);
  const notesFile = notesPath(project);
  if (!u) {
    const cached = loadSamples(project);
    return out(1, `no project understanding for ${project} yet; ${cached ? 'run: harness jira digest' : `cache the project first: harness jira fetch --from <a ${project} ticket key>`}`);
  }
  const text = renderProjectText(u, readNotes(project), notesFile);
  let shown = u.shownAt;
  if (opts.markShown && !shown) {
    shown = (opts.now ?? new Date()).toISOString();
    writeJson(projectFile(project), { ...u, shownAt: shown });
  }
  return out(0, `${text.trimEnd()}\n\nThe user's notes file: ${notesFile} (theirs to write; it feeds every later analysis)`, { project, understanding: { ...u, shownAt: shown }, label: AGENT_LABEL, notes: notesFile });
}

/** `harness jira epic <KEY>` (an epic key or a `no-epic:<group>` id). */
export function showEpic(id: string, now: Date = new Date()): ShowOutcome {
  const group = /^no-epic:[a-z0-9-]{1,64}$/.test(id);
  if (!group && !JIRA_KEY_RE.test(id)) return out(2, `"${id.slice(0, 40)}" is not an epic key (SHOP-40) or a group id (no-epic:web)`);
  const project = group ? null : projectOf(id);
  // a group id names no project: look in every cached project
  const projects = project ? [project] : listProjects();
  for (const p of projects) {
    const s = loadSamples(p);
    const map = s ? mapFor(p) : null;
    if (!s || !map) continue;
    let head: string;
    let kids: string[];
    let row: unknown;
    if (group) {
      const g = map.noEpic.find((x) => x.id === id);
      if (!g) continue;
      head = `${id}: ${g.tickets} tickets without an epic (component ${g.component}), ${g.done} done; ${cachedLine(s, now)}`;
      kids = g.children;
      row = g;
    } else {
      const e = map.epics.find((x) => x.key === id);
      if (!e) continue;
      head = `${id} "${short(e.summary, 80)}" (${e.status || '?'}): ${e.tickets} tickets, ${e.done} done, ${e.inProgress} in progress, ${e.todo} to do; ${cachedLine(s, now)}`;
      kids = e.children;
      row = e;
    }
    const L = [head];
    for (const k of kids) {
      const i = s.issues[k];
      L.push(i ? `  ${k}  ${i.type}  ${i.status}  ${i.assignee?.name ?? '-'}  ${i.fixVersions[0] ?? '-'}  ${i.updated.slice(0, 10)}  ${short(i.summary, 80)}` : `  ${k}`);
    }
    const u = loadEpicUnderstanding(p, id);
    L.push('');
    if (u) L.push(...renderEpicText(u));
    else L.push(`Not analysed yet: harness jira digest --epic ${id}${group ? ` --project ${p}` : ''}`);
    return out(0, L.join('\n'), { project: p, epic: row, ...(u ? { understanding: u, label: AGENT_LABEL } : {}) });
  }
  if (!projects.some((p) => loadSamples(p))) return out(1, `no Jira cache${project ? ` for ${project}` : ''}; run: harness jira fetch --from <a ticket key>`);
  return out(1, `${id} is not ${group ? 'a group' : 'an epic'} in the Jira cache${group ? ' (harness jira map lists them)' : `; run: harness jira fetch --scope epic ${id}`}`);
}

/** `show` takes an issue key or a project key. */
export function showTarget(arg: string | undefined, opts: { markShown: boolean; now?: Date }): ShowOutcome {
  if (arg && JIRA_KEY_RE.test(arg)) return showIssue(arg, opts.now);
  if (arg && JIRA_PROJECT_RE.test(arg)) return showProject(arg, opts);
  return out(2, `jira show takes an issue key (SHOP-102) or a project key (SHOP)${arg ? `, not "${arg.slice(0, 40)}"` : ''}`);
}
