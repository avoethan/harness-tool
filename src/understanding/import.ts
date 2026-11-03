/**
 * `harness understand import <id>`: the agent's answer to an area bundle,
 * validated, stored and rendered.
 *
 * The result file passes the judgment module's checks (id, kind, size,
 * hidden Unicode, JSON, version, `bundleId`, no unknown keys), and the
 * bundle's folder passes `understand area`'s name rules again. Then every
 * point on its own: one line within its length, no injection, autonomy or
 * agent-file phrasing (`scanText`), no URL, no `@` path reference (a rules
 * loader may follow it), no value that looks like a secret (nothing
 * redacted is ever stored); at most 8 conventions and 6 traps, no repeats.
 * Citations are checked by membership: the path is one the bundle offered
 * (its `files` and `moreFiles`), still a file of the area in the tree now,
 * and a `:line` is within the file. A point left without a valid citation
 * is dropped; every drop is counted and reported. A purpose without one, or
 * nothing left, refuses the import (the answer may be submitted again), and
 * so does an area that moved too far since the bundle (added or removed
 * files, and modified files whose cited lines no longer hold, at
 * max(3, 20%) of the files): that bundle is done, `understand area` writes
 * a new one. A bundle written before the user reverted the note is done the
 * same way: the revert stands until a bundle written after it (`understand
 * area --force`, when the user asks) is answered.
 *
 * The note is stored only after the agent applier wrote its files (or had
 * nothing to write); a held apply (other pending changes, a personal
 * checkout off its main branch) stores nothing and the import can run again.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { UnderstandingNote } from '../types';
import { instrument } from '../lib/log';
import { findSecrets, redactText } from '../lib/redact';
import { resolveRepo, type ResolvedRepo } from '../lib/repos';
import { stripHiddenUnicode } from '../lib/unicode';
import { escapeData, markImported, readResult, scanText, submitRecord } from '../judgment';
import { shortId } from '../lib/hash';
import { atProblem, noteLines } from '../render/understanding';
import { applyNotes, type NotesApply } from './render';
import { currentNotes, loadNote, noteKey, saveNote } from './store';
import { areaTree, dueAt, treeChange, treeRecord, type AreaTree } from './tree';
import { folderNameProblem, type AreaBundle } from './bundle';

export const MAX_CONVENTIONS = 8;
export const MAX_TRAPS = 6;
export const NOTE_DAYS = 90;
const MAX_CITES = 5;

type Dropped = UnderstandingNote['dropped'];

export interface ImportAreaOk {
  ok: true;
  note: UnderstandingNote;
  /** False when the apply was held: nothing stored, the import can run again. */
  stored: boolean;
  accepted: { conventions: number; traps: number };
  dropped: Dropped;
  droppedDetail: string[];
  apply: NotesApply;
  repo: ResolvedRepo;
}

export type ImportAreaResult = ImportAreaOk | { ok: false; error: string; rail?: boolean };

/** `ids.area` of the events: a short hash, never the folder name. */
export function areaEventId(repoId: string, folder: string): string {
  return shortId(`${repoId}/${folder}`).slice(0, 8);
}

/** Agent text and cites are also checked for a JSON-quoted secret key (src/lib/redact.ts). */
const JSON_KEYS = { jsonKeys: true };

/** Text an agent wrote: why it is not stored, or null. */
function textProblem(s: string, max: number, min = 0): { reason: keyof Dropped; why: string } | null {
  if (stripHiddenUnicode(s) !== s) return { reason: 'text', why: 'hidden characters' };
  if (/[\r\n]/.test(s)) return { reason: 'text', why: 'more than one line' };
  if (s.trim().length < min || s.length > max) return { reason: 'text', why: `length ${s.length} (${min}-${max})` };
  if (findSecrets(s, JSON_KEYS).length || redactText(s, JSON_KEYS) !== s) return { reason: 'secret', why: 'it carries a value that looks like a secret (a note never holds a value)' };
  if (/(^|\s)@[~/.\w]/.test(s)) return { reason: 'text', why: 'an @ path reference (a rules file may load it)' };
  if (/\b[a-z][a-z0-9+.-]*:\/\/\S/i.test(s)) return { reason: 'text', why: 'a URL' };
  // an @ right after markup starts an import too (render/understanding.ts atProblem)
  if (atProblem(s)) return { reason: 'text', why: 'an @ path reference (a rules file may load it)' };
  const hits = scanText(s);
  if (hits.length) return { reason: 'text', why: `it reads like an instruction to an agent (${hits.slice(0, 3).join(', ')})` };
  return null;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

interface CiteCheck {
  allowed: Set<string>;
  tree: AreaTree;
  checkout: string;
  lines: Map<string, number>;
  /** Files with a cited line past their end (they count as changed for the drift). */
  staleLines: Set<string>;
}

function lineCount(c: CiteCheck, rel: string): number {
  const hit = c.lines.get(rel);
  if (hit !== undefined) return hit;
  let n = 0;
  try {
    const abs = path.join(c.checkout, rel);
    if (fs.statSync(abs).size <= 2 * 1024 * 1024) {
      const t = fs.readFileSync(abs, 'utf8');
      n = t.length ? t.split('\n').length - (t.endsWith('\n') ? 1 : 0) : 0;
    } else n = Number.MAX_SAFE_INTEGER; // too large to count: any line is accepted
  } catch {
    n = 0;
  }
  c.lines.set(rel, n);
  return n;
}

/** A citation that looks like a secret drops its whole point (`dropped.secret`). */
const SECRET_CITE = 'it looks like a secret';

/** One citation: the reason it is refused, or null. Membership only: the bundle offered the path and the tree still has it. */
function citeProblem(raw: unknown, c: CiteCheck): string | null {
  if (typeof raw !== 'string') return 'not a string';
  if (raw.length > 300) return 'longer than 300 characters';
  if (stripHiddenUnicode(raw) !== raw || /[\r\n]/.test(raw)) return 'hidden characters or a line break';
  if (findSecrets(raw, JSON_KEYS).length || redactText(raw, JSON_KEYS) !== raw) return SECRET_CITE;
  const m = /^(.*?)(?::(\d{1,7}))?$/.exec(raw.trim())!;
  const p = path.posix.normalize(m[1].replace(/\\/g, '/'));
  if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split('/').includes('..')) return `${escapeData(raw, 80)} is not a path inside the area`;
  if (!c.allowed.has(p)) return `${escapeData(p, 120)} is not in the bundle`;
  if (c.tree.files[p] === undefined) return `${escapeData(p, 120)} is no longer a file of the area`;
  if (m[2] !== undefined) {
    const line = Number(m[2]);
    const n = lineCount(c, p);
    if (line < 1 || line > n) {
      c.staleLines.add(p);
      return `line ${line} past the end of ${escapeData(p, 120)} (${n} lines)`;
    }
  }
  return null;
}

/** The valid citations of a point, with every refused one added to the details; null when one looks like a secret (the point goes). */
function cites(raw: unknown, c: CiteCheck, label: string, detail: string[], dropped: Dropped): string[] | null {
  const list = Array.isArray(raw) ? raw : [];
  const ok: string[] = [];
  for (const x of list.slice(0, MAX_CITES)) {
    const why = citeProblem(x, c);
    if (why === SECRET_CITE) return null;
    if (why) {
      dropped.badCite++;
      detail.push(`${label}: citation dropped (${why})`);
    } else if (!ok.includes((x as string).trim())) ok.push((x as string).trim());
  }
  return ok;
}

/**
 * Validate the result of bundle `id` and, unless refused, store and render
 * the note. See the module comment for every rule.
 */
export async function importArea(id: string, o: { now?: Date } = {}): Promise<ImportAreaResult> {
  const now = o.now ?? new Date();
  const r = readResult('area', id, { allowedKeys: ['purpose', 'conventions', 'traps'] });
  if (!r.ok) return { ok: false, error: r.error };
  const b = r.bundle as unknown as AreaBundle;
  if (!b.repo?.id || !b.area?.folder || !b.tree) return { ok: false, error: `bundle ${id} is not an area bundle the harness can read` };
  // the same repository, read in the same checkout when it is still there (a task worktree may be gone: then the main one)
  let res = typeof b.checkout === 'string' && fs.existsSync(b.checkout) ? resolveRepo(b.checkout) : resolveRepo(b.repo.id);
  if (res.ok && res.repo.id !== b.repo.id) res = resolveRepo(b.repo.id);
  if (!res.ok) return { ok: false, error: `repository ${b.repo.name} of bundle ${id}: ${res.error}` };
  const repo = res.repo;
  if (repo.id !== b.repo.id) return { ok: false, error: `repository ${b.repo.name} is not on this machine any more` };
  const folder = b.area.folder;
  // the folder goes into the note's heading and globs: checked again, whatever an older or edited bundle holds
  const badFolder = typeof folder === 'string' ? folderNameProblem(folder) : 'not a folder name';
  if (badFolder) return { ok: false, error: `bundle ${id} names a folder no area may have (${badFolder}); run harness understand area with the folder's real name` };
  // the user's revert stands against an answer to a bundle written before it (H8); a later bundle is the way back
  const prev = loadNote(repo.id, b.area.slug);
  if (prev?.revertedAt && !(Date.parse(b.createdAt) > Date.parse(prev.revertedAt))) {
    const error = `the user reverted the note for ${repo.name}/${folder} on ${prev.revertedAt.slice(0, 10)}, after bundle ${id} was written; understand the area again only when the user asks (harness understand area ${repo.name} ${folder} --force)`;
    markImported(id, { accepted: 0, rejected: 0, error }, now);
    instrument({ event: 'understand.import', repo: repo.id, ids: { bundle: id, area: areaEventId(repo.id, folder), outcome: 'reverted' }, counts: {} });
    return { ok: false, error };
  }
  const tree = areaTree(repo.checkout, folder);
  if (!tree) return { ok: false, error: `${repo.checkout} is not a git repository (the citations are checked against its tree)` };
  const json = r.json as Record<string, unknown>;
  const dropped: Dropped = { noCitation: 0, badCite: 0, text: 0, extra: 0, duplicate: 0, secret: 0 };
  const detail: string[] = [];
  const offered = new Set<string>([...(Array.isArray(b.files) ? b.files.map((f) => f.path) : []), ...(Array.isArray(b.moreFiles) ? b.moreFiles : [])]);
  const cc: CiteCheck = { allowed: offered, tree, checkout: repo.checkout, lines: new Map(), staleLines: new Set() };

  // purpose: required, cited
  const pRaw = json.purpose as { text?: unknown; cites?: unknown } | undefined;
  const pText = typeof pRaw?.text === 'string' ? pRaw.text : '';
  const pBad = textProblem(pText, 400, 10);
  if (pBad) return { ok: false, error: `purpose refused (${pBad.why}); every note needs a purpose of one line, 10-400 characters` };
  const pCites = cites(pRaw?.cites, cc, 'purpose', detail, dropped);
  if (!pCites) return { ok: false, error: 'purpose refused (a citation looks like a secret; a note never holds a value)' };

  // conventions and traps
  const seen = new Set<string>();
  const points = (raw: unknown, max: number, label: 'convention' | 'trap') => {
    const list = Array.isArray(raw) ? raw : [];
    const out: Array<{ statement: string; why?: string; cites: string[] }> = [];
    list.forEach((item, i) => {
      const tag = `${label} ${i + 1}`;
      if (i >= max) {
        dropped.extra++;
        detail.push(`${tag}: dropped (more than ${max} ${label}s)`);
        return;
      }
      const it = (item && typeof item === 'object' ? item : {}) as { statement?: unknown; why?: unknown; cites?: unknown };
      const statement = typeof it.statement === 'string' ? it.statement : '';
      const why = label === 'convention' && typeof it.why === 'string' && it.why.trim() ? it.why : undefined;
      const bad = textProblem(statement, 300, 10) ?? (why !== undefined ? textProblem(why, 200) : null);
      if (bad) {
        dropped[bad.reason]++;
        detail.push(`${tag}: dropped (${bad.why})`);
        return;
      }
      const key = norm(statement);
      if (seen.has(key)) {
        dropped.duplicate++;
        detail.push(`${tag}: dropped (said before)`);
        return;
      }
      const ok = cites(it.cites, cc, tag, detail, dropped);
      if (!ok) {
        dropped.secret++;
        detail.push(`${tag}: dropped (a citation looks like a secret; a note never holds a value)`);
        return;
      }
      if (!ok.length) {
        dropped.noCitation++;
        detail.push(`${tag}: dropped (no valid citation)`);
        return;
      }
      seen.add(key);
      out.push({ statement: statement.trim(), ...(why ? { why: why.trim() } : {}), cites: ok });
    });
    return out;
  };
  const conventions = points(json.conventions, MAX_CONVENTIONS, 'convention');
  const traps = points(json.traps, MAX_TRAPS, 'trap');

  // how far the area moved since the bundle (modified files count only where a cited line no longer holds)
  const drift = treeChange(b.tree, tree, (p) => cc.staleLines.has(p));
  const eventIds = { bundle: id, area: areaEventId(repo.id, folder) };
  const counts = (extra: Record<string, number> = {}) => ({ conventions: conventions.length, traps: traps.length, droppedNoCitation: dropped.noCitation, droppedBadCite: dropped.badCite, droppedText: dropped.text, droppedExtra: dropped.extra, droppedDuplicate: dropped.duplicate, droppedSecret: dropped.secret, ...extra });
  if (drift.due) {
    const error = `the area changed since the bundle was written (${drift.changed} of ${drift.of} files; a new bundle is due at ${dueAt(drift.of)}); run harness understand area ${repo.name} ${folder} again`;
    markImported(id, { accepted: 0, rejected: 0, error }, now);
    instrument({ event: 'understand.import', repo: repo.id, ids: { ...eventIds, outcome: 'stale' }, counts: counts({ lines: 0, written: 0 }) });
    return { ok: false, error };
  }
  if (!pCites.length) return { ok: false, error: 'purpose has no valid citation; every point must cite a file from the bundle' + (detail.length ? `:\n  ${detail.join('\n  ')}` : '') };
  if (!conventions.length && !traps.length) return { ok: false, error: `no point survived validation:\n  ${detail.join('\n  ') || '(no conventions or traps in the answer)'}` };

  const submit = submitRecord(id);
  const at = now.toISOString();
  const total = Object.values(dropped).reduce((a, x) => a + x, 0);
  const note: UnderstandingNote = {
    version: 1,
    repoId: repo.id,
    repoName: repo.name,
    repoPath: repo.path,
    repoRelPath: repo.relPath,
    folder,
    area: b.area.slug,
    bundleId: id,
    firstImportedAt: prev?.firstImportedAt ?? at,
    importedAt: at,
    updatedAt: at,
    expiresAt: new Date(now.getTime() + NOTE_DAYS * 86_400_000).toISOString(),
    tree: treeRecord(tree),
    provenance: { bundle: id, session: submit?.sessionId ?? 'unknown', ...(submit?.agent ? { agent: submit.agent } : {}) },
    purpose: { text: pText.trim(), cites: pCites },
    conventions,
    traps,
    dropped,
    rendered: prev?.rendered ?? [],
    history: [...(prev?.history ?? []), { at, event: prev ? ('refreshed' as const) : ('imported' as const), note: `bundle ${id}: ${conventions.length} conventions, ${traps.length} traps kept; ${total} dropped` }].slice(-50),
  };
  const key = noteKey(note);
  const intended = [...currentNotes().filter((n) => noteKey(n) !== key), note];
  const apply = await applyNotes({ intended, provenance: { item: `understanding ${key}`, bundle: id, session: note.provenance.session }, ownKeys: [key], now });
  const base = { ok: true as const, note, accepted: { conventions: conventions.length, traps: traps.length }, dropped, droppedDetail: detail, apply, repo };
  if (apply.res.refused) {
    markImported(id, { accepted: 0, rejected: total, error: apply.res.refused }, now);
    instrument({ event: 'understand.import', repo: repo.id, sessionId: note.provenance.session, ids: { ...eventIds, outcome: 'refused' }, counts: counts({ lines: 0, written: 0 }) });
    return { ok: false, error: apply.res.refused, rail: !!apply.res.rail };
  }
  if (!apply.applied) {
    instrument({ event: 'understand.import', repo: repo.id, sessionId: note.provenance.session, ids: { ...eventIds, outcome: 'held' }, counts: counts({ lines: 0, written: 0 }) });
    return { ...base, stored: false };
  }
  const rendered = apply.renderedOf.get(key) ?? [];
  const stored: UnderstandingNote = { ...note, rendered, history: [...note.history, { at, event: 'rendered' as const, note: `${rendered.length} file(s)${apply.res.planId ? ` (plan ${apply.res.planId})` : ''}` }].slice(-50) };
  saveNote(stored);
  markImported(id, { accepted: conventions.length + traps.length, rejected: total }, now);
  instrument({ event: 'understand.import', repo: repo.id, sessionId: note.provenance.session, ids: eventIds, counts: counts({ lines: noteLines(stored).length, written: apply.res.written.length }) });
  return { ...base, note: stored, stored: true };
}
