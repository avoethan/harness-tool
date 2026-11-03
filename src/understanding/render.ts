/**
 * Area notes onto disk through the agent applier (D1, D13): one scoped plan
 * of role `understanding` for the notes as they should be, then, only when
 * notes appear or all go, a second plan of role `always-on` for the
 * pointer sentence (src/render/alwayson.ts). The stored note state is
 * changed only after the apply returned a plan (or had nothing to write):
 * each note's `rendered` becomes the files it now has on disk. Files of a
 * note that is no longer current (expired, reverted, its repository gone)
 * are removed through the explicit removal list the notes carry, never by
 * comparing the manifest with the render. What the apply kept back (a note
 * file the user edited) is recorded for the user's digest; the note still
 * reaches the agent through the edit hook.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { UnderstandingNote } from '../types';
import { loadConfig } from '../lib/config';
import { readJsonOr, writeJson } from '../lib/fsx';
import { applyScopedPlan, buildScopedPlan, type ScopedApplyResult } from '../lifecycle/agent-apply';
import { prepareContext } from '../render/propose';
import { notePaths, notesInContext, renderUnderstanding } from '../render/understanding';
import { appliedNotes, currentNotes, listNotes, noteKey, saveNote, understandingDir } from './store';

export interface NotesApply {
  /** The `understanding` plan's outcome. */
  res: ScopedApplyResult;
  /** The always-on pointer plan's outcome, when notes appeared or all went. */
  pointer?: ScopedApplyResult;
  /** Note key -> the files it has on disk now (only when the apply went through). */
  renderedOf: Map<string, string[]>;
  /** True when the apply went through (a plan, or nothing to write) and the state may be saved. */
  applied: boolean;
}

function keptFile(): string {
  return path.join(understandingDir(), 'kept.json');
}

/** Note files the last render kept back (edited since the harness wrote them), for the user's digest. */
export function renderingKeptBack(): Array<{ path: string; why: string; at: string }> {
  const j = readJsonOr<{ at?: string; kept?: Array<{ path: string; why: string }> } | null>(keptFile(), null);
  return (j?.kept ?? []).map((k) => ({ ...k, at: j?.at ?? '' }));
}

function noteRendered(n: UnderstandingNote, paths: string[]): UnderstandingNote {
  return { ...n, rendered: paths };
}

/**
 * Apply the notes as `intended` (the current notes with the item's change)
 * and, when the apply went through, record every stored note's files. The
 * notes named in `ownKeys` (a new or changed note) the caller saves itself,
 * with `renderedOf`.
 */
export async function applyNotes(o: { intended: UnderstandingNote[]; provenance: { item: string; bundle?: string; session?: string }; ownKeys?: string[]; now?: Date }): Promise<NotesApply> {
  const now = o.now ?? new Date();
  const cfg = loadConfig();
  const renderedOf = new Map<string, string[]>();
  if (!cfg?.workspaceRoot) return { res: { ok: true, planId: '', file: null, written: [], kept: [], notes: ['no install on this machine: the note is kept, nothing is rendered'] }, renderedOf, applied: true };
  const base = { setting: cfg.setting, agents: cfg.agents, workspaceRoot: cfg.workspaceRoot };
  const stored = listNotes();
  const { ctx } = prepareContext(base);
  // the files the notes recorded that the render as on disk no longer places (their repository left the
  // workspace, say); the ones it does place the applier removes itself when the item drops them
  const placed = new Set(renderUnderstanding({ ...ctx, understanding: appliedNotes() }).map((f) => path.resolve(f.path)));
  const removals = [...new Set(stored.flatMap((n) => n.rendered))].filter((p) => !placed.has(path.resolve(p)));
  const sp = buildScopedPlan({ ...base, roles: ['understanding'], provenance: o.provenance, understanding: o.intended, removals, now });
  const res = await applyScopedPlan(sp, { setting: cfg.setting, workspaceRoot: cfg.workspaceRoot, now });
  if (!res.ok || res.held || res.refused) return { res, renderedOf, applied: false };
  for (const n of o.intended) renderedOf.set(noteKey(n), notePaths(ctx, n).filter((p) => fs.existsSync(p)));
  // the pointer sentence of the always-on files follows whether any note renders here
  let pointer: ScopedApplyResult | undefined;
  const before = notesInContext({ ...ctx, understanding: appliedNotes() }).length > 0;
  const after = notesInContext({ ...ctx, understanding: o.intended }).length > 0;
  if (before !== after) {
    const sp2 = buildScopedPlan({ ...base, roles: ['always-on'], provenance: { item: 'understanding (the area-note pointer)', ...(o.provenance.session ? { session: o.provenance.session } : {}) }, understanding: o.intended, now });
    pointer = await applyScopedPlan(sp2, { setting: cfg.setting, workspaceRoot: cfg.workspaceRoot, now });
  }
  const own = new Set(o.ownKeys ?? []);
  for (const n of stored) {
    const key = noteKey(n);
    if (own.has(key)) continue;
    const want = renderedOf.get(key) ?? [];
    if (JSON.stringify(want) !== JSON.stringify(n.rendered)) saveNote(noteRendered(n, want));
  }
  const kept = new Map([...res.kept, ...(pointer?.kept ?? [])].map((k) => [path.resolve(k.path), { path: k.path, why: k.why }]));
  writeJson(keptFile(), { version: 1, at: now.toISOString(), kept: [...kept.values()] });
  return { res, ...(pointer ? { pointer } : {}), renderedOf, applied: true };
}

/** The lines a command prints for an apply: written, kept back, held or refused, and the pointer's outcome. */
export function applyLines(a: NotesApply, display: (p: string) => string = (p) => p): string[] {
  const out: string[] = [];
  const r = a.res;
  if (r.refused) out.push(`Rendering refused: ${r.refused}`);
  else if (r.held) out.push(`Rendering held: ${r.held}`);
  else if (r.written.length) out.push(`Rendered (plan ${r.planId}): ${r.written.map((w) => `${w.action} ${display(w.path)}`).join(', ')}`);
  else out.push('Rendered: nothing to change on disk');
  for (const k of r.kept) out.push(`Rendering kept back: ${display(k.path)} (${k.why}); the user sees it in the digest, and the note reaches you through the edit hook`);
  for (const n of r.notes) out.push(`Note: ${n}`);
  if (a.pointer?.written.length) out.push(`Always-on pointer (plan ${a.pointer.planId}): ${a.pointer.written.map((w) => display(w.path)).join(', ')}`);
  else if (a.pointer?.held || a.pointer?.refused) out.push(`Always-on pointer not changed: ${a.pointer.held ?? a.pointer.refused}`);
  return out;
}

/** Render every current note (and remove the files of notes that are no longer current) through the agent applier. */
export async function renderUnderstandingAll(o: { json?: boolean; understanding?: UnderstandingNote[]; now?: Date } = {}): Promise<ScopedApplyResult> {
  const a = await applyNotes({ intended: o.understanding ?? currentNotes(), provenance: { item: 'understanding (all current notes)' }, now: o.now });
  const pointerNotes = a.pointer ? [...(a.pointer.held ? [`always-on pointer held: ${a.pointer.held}`] : []), ...(a.pointer.refused ? [`always-on pointer refused: ${a.pointer.refused}`] : []), ...(a.pointer.written.length ? [`always-on pointer written (plan ${a.pointer.planId})`] : [])] : [];
  return { ...a.res, written: [...a.res.written, ...(a.pointer?.written ?? [])], notes: [...a.res.notes, ...pointerNotes] };
}
