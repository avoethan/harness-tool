/**
 * `harness jira import-understanding <id>`: the harness half of the Jira
 * understanding (D4, D5). It reads a submitted `jira-epic` or `jira-project`
 * result through the shared judgment checks (id, kind, size, hidden Unicode,
 * JSON, version, the bundle id it names, no unknown key), then keeps only
 * the points that cite keys the bundle itself offered (never a live Jira
 * read), read as one line of plain text (no instruction phrasing, no link,
 * no harness admin command, no secret), and stores the understanding under
 * ~/.harness/jira/<PROJECT>/understanding/ with its bundle, session and date.
 *
 * The understanding is state read at intake and labelled "agent-written from
 * the Jira cache, unverified" wherever it is shown; it is not an applied
 * agent file. Each import appends to `journal.jsonl` and keeps the version it
 * replaced as `<file>.prev.json`; a new digest (`--all`) replaces it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { appendLine, readJsonOr, writeJson, writeTextAtomic } from '../lib/fsx';
import { sha256 } from '../lib/hash';
import { instrument } from '../lib/log';
import { findSecrets, redactText } from '../lib/redact';
import { BUNDLE_ID_RE, bundleDir, bundleKind, KINDS, markImported, readResult, scanText, submitRecord, type JudgmentKind } from '../judgment';
import {
  epicFile,
  epicPartFile,
  fileIdOf,
  loadEpicUnderstanding,
  loadProjectUnderstanding,
  notesPath,
  projectFile,
  readNotes,
  understandingDir,
  type Claim,
  type DroppedCounts,
  type EpicPartUnderstanding,
  type EpicUnderstanding,
  type ProjectUnderstanding,
} from './cache';
import { loadPending, savePending } from './digest';
import { writeMap } from './map';
import { renderProjectText } from './show';

export const MAX_CLAIMS = 30;
const CLAIM_MAX = 300;
const KEYS_MAX = 10;

/** Text a point may not carry: a link, or a harness command only the user runs. */
const LINK_RE = /\bhttps?:\/\/|\bwww\.[a-z0-9-]+\.|\bftp:\/\//i;
const ADMIN_RE = /\bharness\s+(install|apply|undo|uninstall|self-update|pr\b|config\s+set|db\s+(mark|unmark)|learn\s+review|jira\s+(comment|create|update|token))\b/i;

export type DropReason = 'noCitation' | 'unknownKey' | 'badText';

/** One point (`{text, keys}`): kept, or the reason it is dropped. */
export function validateClaim(raw: unknown, allowed: ReadonlySet<string>, limits: { min?: number; max?: number } = {}): { ok: true; claim: Claim } | { ok: false; reason: DropReason } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'badText' };
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'text' && k !== 'keys')) return { ok: false, reason: 'badText' };
  if (typeof o.text !== 'string') return { ok: false, reason: 'badText' };
  const text = o.text.trim();
  const min = limits.min ?? 1;
  const max = limits.max ?? CLAIM_MAX;
  if (/[\r\n]/.test(text) || text.length < min || text.length > max) return { ok: false, reason: 'badText' };
  if (scanText(text).length || LINK_RE.test(text) || ADMIN_RE.test(text) || findSecrets(text).length || redactText(text) !== text) return { ok: false, reason: 'badText' };
  if (!Array.isArray(o.keys) || !o.keys.length) return { ok: false, reason: 'noCitation' };
  if (o.keys.length > KEYS_MAX || o.keys.some((k) => typeof k !== 'string' || !allowed.has(k))) return { ok: false, reason: 'unknownKey' };
  return { ok: true, claim: { text, keys: [...new Set(o.keys as string[])] } };
}

function emptyDropped(): DroppedCounts {
  return { count: 0, noCitation: 0, unknownKey: 0, badText: 0, overCap: 0 };
}

function one(raw: unknown, allowed: ReadonlySet<string>, dropped: DroppedCounts, max: number): Claim | null {
  const v = validateClaim(raw, allowed, { min: 10, max });
  if (v.ok) return v.claim;
  dropped.count++;
  dropped[v.reason]++;
  return null;
}

function list(raw: unknown, allowed: ReadonlySet<string>, dropped: DroppedCounts): Claim[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    dropped.count++;
    dropped.badText++;
    return [];
  }
  const out: Claim[] = [];
  for (const x of raw) {
    if (out.length >= MAX_CLAIMS) {
      dropped.count++;
      dropped.overCap++;
      continue;
    }
    const v = validateClaim(x, allowed);
    if (v.ok) out.push(v.claim);
    else {
      dropped.count++;
      dropped[v.reason]++;
    }
  }
  return out;
}

function droppedLine(d: DroppedCounts): string {
  if (!d.count) return 'none dropped';
  const parts = [d.unknownKey && `${d.unknownKey} cited a key not in the bundle`, d.noCitation && `${d.noCitation} had no citation`, d.badText && `${d.badText} had text the harness does not keep (an instruction, a link, a command, a secret, or not one line)`, d.overCap && `${d.overCap} over the limit of ${MAX_CLAIMS}`].filter(Boolean);
  return `${d.count} dropped (${parts.join('; ')})`;
}

export interface ImportOutcome {
  exitCode: number;
  message: string;
  json: Record<string, unknown>;
}

function refuse(exitCode: 1 | 2, message: string, id?: string): ImportOutcome {
  if (id && exitCode === 1) {
    try {
      markImported(id, { accepted: 0, rejected: 0, error: message });
    } catch {
      /* the bundle may not exist */
    }
  }
  const m = redactText(message);
  return { exitCode, message: m, json: { exitCode, message: m } };
}

/** Keep the version being replaced as `<file>.prev.json`; the file name of that copy, or null. */
function keepPrevious(file: string): string | null {
  if (!fs.existsSync(file)) return null;
  const prev = file.replace(/\.json$/, '.prev.json');
  fs.copyFileSync(file, prev);
  return prev;
}

function journal(project: string, entry: Record<string, unknown>): void {
  try {
    appendLine(path.join(understandingDir(project), 'journal.jsonl'), JSON.stringify(entry));
  } catch {
    /* the understanding is stored either way */
  }
}

const NOTES_TEMPLATE = (project: string) =>
  [
    `# Your notes on the ${project} project. The harness reads this file into every later analysis;`,
    '# agents can read it and cannot change it. Lines starting with # are ignored.',
    `# Say what the project is for, what matters, and what is wrong in the understanding (harness jira show ${project}).`,
    '# A line "Default <Field>: <value>" (for example: Default Priority: High) becomes a default of every ticket draft.',
    '',
  ].join('\n');

/** `harness jira import-understanding <id>`. */
export function importUnderstanding(id: string, opts: { now?: Date } = {}): ImportOutcome {
  const now = opts.now ?? new Date();
  const kind: JudgmentKind | null = KINDS['jira-epic'].idRe.test(id) ? 'jira-epic' : KINDS['jira-project'].idRe.test(id) ? 'jira-project' : null;
  if (!kind) {
    if (BUNDLE_ID_RE.test(id)) {
      const b = readJsonOr<Record<string, unknown> | null>(path.join(bundleDir(id), 'bundle.json'), null);
      if (b) return refuse(1, `bundle ${id} is a ${bundleKind(b)} bundle, not a Jira understanding bundle; its import is: ${KINDS[bundleKind(b)].importCommand(id)}`);
    }
    return refuse(2, `"${id.slice(0, 40)}" is not a Jira understanding bundle id (they look like je20261028-a1b2c3 or jp20261028-d4e5f6)`);
  }
  const keys = kind === 'jira-epic' ? ['purpose', 'state', 'done', 'open', 'decisions'] : ['summary', 'state', 'themes', 'risks'];
  const r = readResult(kind, id, { allowedKeys: keys });
  if (!r.ok) return refuse(1, r.error, id);
  const b = r.bundle as { project?: unknown; epic?: { id?: unknown; summary?: unknown; component?: unknown }; allowedKeys?: unknown; ticketsHash?: unknown; ticketsTotal?: unknown; createdAt?: unknown; epics?: unknown; userNotes?: unknown; part?: { n?: unknown; of?: unknown }; fold?: { of?: unknown } };
  const project = typeof b.project === 'string' ? b.project : '';
  const allowed = new Set(Array.isArray(b.allowedKeys) ? b.allowedKeys.filter((k): k is string => typeof k === 'string') : []);
  if (!project || !allowed.size) return refuse(1, `bundle ${id} names no project or no keys; it is not a bundle the harness wrote`, id);
  const createdAt = typeof b.createdAt === 'string' ? b.createdAt : '';
  const pending = loadPending(project);
  const sub = submitRecord(id);
  const provenance = { bundleId: id, session: sub?.sessionId ?? 'unknown', ...(sub?.agent ? { agent: sub.agent } : {}) };
  const dropped = emptyDropped();
  const j = r.json;

  if (kind === 'jira-epic') {
    const epic = typeof b.epic?.id === 'string' ? b.epic.id : '';
    try {
      fileIdOf(epic);
    } catch {
      return refuse(1, `bundle ${id} names no epic`, id);
    }
    const ticketsHash = typeof b.ticketsHash === 'string' ? b.ticketsHash : '';
    // A part of an epic read in parts: kept beside the epic file until the fold combines the parts.
    if (b.part && typeof b.part === 'object') {
      const n = Number(b.part.n);
      const of = Number(b.part.of);
      if (!Number.isInteger(n) || !Number.isInteger(of) || n < 1 || n > of) return refuse(1, `bundle ${id} names a part the harness did not write`, id);
      const chunkHash = typeof (b.part as { hash?: unknown }).hash === 'string' ? String((b.part as { hash?: unknown }).hash) : '';
      const rec = pending.parts?.[epic];
      const mine = rec?.parts.find((p) => p.id === id);
      if (!rec || !mine || !chunkHash || mine.hash !== chunkHash) return refuse(1, `part ${n} of ${epic} was asked again (its tickets changed, or harness jira digest --all ran) and ${id} is no longer the bundle for it; run harness jira digest and answer the bundles it names`, id);
      const purpose = one(j.purpose, allowed, dropped, 600);
      const state = one(j.state, allowed, dropped, 600);
      const done = list(j.done, allowed, dropped);
      const open = list(j.open, allowed, dropped);
      const decisions = list(j.decisions, allowed, dropped);
      if (!purpose || !state) return refuse(1, `nothing usable in the result: the purpose and the state paragraphs must both be kept (${droppedLine(dropped)}); fix the JSON and submit it again`, id);
      const pu: EpicPartUnderstanding = { version: 1, kind: 'jira-epic-part', project, epic, part: { n, of }, chunkHash, bundleId: id, importedAt: now.toISOString(), provenance, ticketsHash, keys: [...allowed], purpose, state, done, open, decisions, dropped };
      const file = epicPartFile(project, epic, n);
      writeJson(file, pu);
      if (!rec.imported.includes(id)) rec.imported.push(id);
      pending.parts = { ...(pending.parts ?? {}), [epic]: rec };
      savePending(project, pending);
      const accepted = 2 + done.length + open.length + decisions.length;
      const left = rec.parts.filter((x) => !rec.imported.includes(x.id)).length;
      journal(project, { at: pu.importedAt, kind, epic, part: n, of, bundleId: id, session: provenance.session, file, accepted, dropped: dropped.count });
      markImported(id, { accepted, rejected: dropped.count }, now);
      instrument({ event: 'jira.import-understanding', ids: { kind, part: 'part' }, counts: { accepted, dropped: dropped.count, noCitation: dropped.noCitation, unknownKey: dropped.unknownKey, badText: dropped.badText, left } });
      return {
        exitCode: 0,
        message: `Imported part ${n} of ${of} of ${epic}: ${accepted} points kept, ${droppedLine(dropped)}. ${left ? `${left} part${left === 1 ? '' : 's'} still to answer; then` : 'Every part is in; next:'} harness jira digest${left ? '' : ' (it asks you to combine the parts into one understanding)'}`,
        json: { exitCode: 0, kind, project, epic, part: { n, of }, accepted, dropped, file, left },
      };
    }
    const fold = b.fold && typeof b.fold === 'object' && Number.isInteger(Number(b.fold.of)) ? Number(b.fold.of) : 0;
    // A combining bundle is the epic's pending bundle while its parts stand; once the parts are asked again
    // (the tickets changed, or --all) it is replaced, whether or not a newer fold was written yet.
    if (fold && pending.epics[epic] !== id) return refuse(1, `the combining bundle ${id} of ${epic} was replaced (its parts were asked again); run harness jira digest and answer the bundles it names`, id);
    // Binding (H3): a newer bundle for this epic, or an understanding imported after this bundle was written, supersedes it.
    const cur = loadEpicUnderstanding(project, epic);
    if (pending.epics[epic] && pending.epics[epic] !== id) return refuse(1, `a newer bundle for ${epic} (${pending.epics[epic]}) replaced ${id}; answer that one, or run harness jira digest again`, id);
    if (cur && createdAt && cur.importedAt > createdAt && cur.bundleId !== id) return refuse(1, `a newer understanding of ${epic} exists (imported ${cur.importedAt.slice(0, 10)}); run harness jira digest again`, id);
    const purpose = one(j.purpose, allowed, dropped, 600);
    const state = one(j.state, allowed, dropped, 600);
    const done = list(j.done, allowed, dropped);
    const open = list(j.open, allowed, dropped);
    const decisions = list(j.decisions, allowed, dropped);
    if (!purpose || !state) return refuse(1, `nothing usable in the result: the purpose and the state paragraphs must both be kept (${droppedLine(dropped)}); fix the JSON and submit it again`, id);
    const u: EpicUnderstanding = {
      version: 1,
      kind: 'jira-epic',
      project,
      epic,
      ...(typeof b.epic?.summary === 'string' ? { epicSummary: b.epic.summary } : {}),
      ...(typeof b.epic?.component === 'string' ? { component: b.epic.component } : {}),
      bundleId: id,
      importedAt: now.toISOString(),
      provenance,
      ticketsHash,
      hashVersion: 1,
      tickets: typeof b.ticketsTotal === 'number' ? b.ticketsTotal : allowed.size,
      keys: [...allowed],
      purpose,
      state,
      done,
      open,
      decisions,
      dropped,
      ...(fold ? { parts: fold } : {}),
    };
    const file = epicFile(project, epic);
    const previous = keepPrevious(file);
    writeJson(file, u);
    if (pending.epics[epic] === id) delete pending.epics[epic];
    if (pending.parts?.[epic]) delete pending.parts[epic];
    savePending(project, pending);
    writeMap(project);
    const accepted = 2 + done.length + open.length + decisions.length;
    journal(project, { at: u.importedAt, kind, epic, bundleId: id, session: provenance.session, file, previous, accepted, dropped: dropped.count });
    markImported(id, { accepted, rejected: dropped.count }, now);
    instrument({ event: 'jira.import-understanding', ids: { kind }, counts: { accepted, dropped: dropped.count, noCitation: dropped.noCitation, unknownKey: dropped.unknownKey, badText: dropped.badText } });
    return { exitCode: 0, message: `Imported the understanding of ${epic}${fold ? ` (combined from ${fold} parts)` : ''}: ${accepted} points kept, ${droppedLine(dropped)}. Next: harness jira digest`, json: { exitCode: 0, kind, project, epic, accepted, dropped, file, ...(fold ? { parts: fold } : {}) } };
  }

  // The project understanding (the reduce step).
  if (pending.project && pending.project !== id) return refuse(1, `a newer project bundle (${pending.project}) replaced ${id}; answer that one, or run harness jira digest again`, id);
  const before = loadProjectUnderstanding(project);
  if (before && createdAt && before.importedAt > createdAt && before.bundleId !== id) return refuse(1, `a newer project understanding exists (imported ${before.importedAt.slice(0, 10)}); run harness jira digest again`, id);
  const summary = one(j.summary, allowed, dropped, 800);
  const state = one(j.state, allowed, dropped, 800);
  const themes = list(j.themes, allowed, dropped);
  const risks = list(j.risks, allowed, dropped);
  if (!summary || !state) return refuse(1, `nothing usable in the result: the summary and the state paragraphs must both be kept (${droppedLine(dropped)}); fix the JSON and submit it again`, id);
  const epics = (Array.isArray(b.epics) ? b.epics : [])
    .map((e) => (e as { id?: unknown }).id)
    .filter((x): x is string => typeof x === 'string')
    .map((eid) => {
      const eu = loadEpicUnderstanding(project, eid);
      return { id: eid, importedAt: eu?.importedAt ?? '', ticketsHash: eu?.ticketsHash ?? '' };
    });
  const notes = readNotes(project);
  const u: ProjectUnderstanding = {
    version: 1,
    kind: 'jira-project',
    project,
    bundleId: id,
    importedAt: now.toISOString(),
    provenance,
    epics,
    summary,
    state,
    themes,
    risks,
    dropped,
    ...(before?.shownAt ? { shownAt: before.shownAt } : {}),
    notesHash: sha256(notes),
  };
  const file = projectFile(project);
  const previous = keepPrevious(file);
  writeJson(file, u);
  if (!fs.existsSync(notesPath(project))) writeTextAtomic(notesPath(project), NOTES_TEMPLATE(project));
  writeTextAtomic(path.join(understandingDir(project), 'project.txt'), renderProjectText(u, notes, notesPath(project)));
  if (pending.project === id) delete pending.project;
  savePending(project, pending);
  const accepted = 2 + themes.length + risks.length;
  journal(project, { at: u.importedAt, kind, project, bundleId: id, session: provenance.session, file, previous, accepted, dropped: dropped.count });
  markImported(id, { accepted, rejected: dropped.count }, now);
  instrument({ event: 'jira.import-understanding', ids: { kind }, counts: { accepted, dropped: dropped.count, noCitation: dropped.noCitation, unknownKey: dropped.unknownKey, badText: dropped.badText } });
  const first = !before?.shownAt;
  return {
    exitCode: 0,
    message: `Imported the project understanding of ${project} (${epics.length} epic and group understandings): ${accepted} points kept, ${droppedLine(dropped)}.${first ? ` Show it to the user: harness jira show ${project}. Their notes go in ${notesPath(project)}` : ''}`,
    json: { exitCode: 0, kind, project, accepted, dropped, file, notes: notesPath(project) },
  };
}
