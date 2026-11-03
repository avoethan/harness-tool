/**
 * Which area notes are due, and their expiry, revert and renewal (D11, D13).
 *
 * A note expires 90 days after its import unless renewed; `notesDue` lists
 * the expired ones and the ones expiring within 14 days, by date only (how
 * far a folder moved is measured by `understand area` and `understand
 * import`, where one repository is already resolved). The end-of-ticket
 * cycle expires what is due with `expireUnderstanding` and then renders
 * once with `renderUnderstandingAll`, which removes the files; marking a
 * note expired or reverted does not change what it renders, so the files on
 * disk stay what the stored notes show until that render (`appliedNotes`).
 * `revertUnderstanding` and `renewUnderstanding` render themselves; a renewal
 * changes the note's text (its expiry date), so it is stored only after its
 * render went through.
 */
import type { UnderstandingNote } from '../types';
import type { ScopedApplyResult } from '../lifecycle/agent-apply';
import { applyNotes, renderUnderstandingAll } from './render';
import { currentNotes, listNotes, noteByKey, noteKey, saveNote } from './store';

export { renderUnderstandingAll } from './render';

/** Days before the expiry a note is listed as expiring. */
export const EXPIRING_DAYS = 14;
const RENEW_DAYS = 90;
const DAY = 86_400_000;

export type DueReason = 'expired' | 'changed' | 'expiring';

export interface NoteDue {
  repoId: string;
  repoName: string;
  folder: string;
  area: string;
  reason: DueReason;
  ratio?: number;
  daysLeft?: number;
  /** `expired`: the expiry date; `expiring`: the date it expires. */
  date?: string;
}

/** Notes past or near their expiry (by date), and expired ones whose files a render has not removed yet. */
export function notesDue(o: { now?: Date } = {}): NoteDue[] {
  const now = (o.now ?? new Date()).getTime();
  const out: NoteDue[] = [];
  for (const n of listNotes()) {
    if (n.revertedAt) continue;
    const base = { repoId: n.repoId, repoName: n.repoName, folder: n.folder, area: n.area };
    const exp = Date.parse(n.expiresAt);
    if (n.expiredAt) {
      if (n.rendered.length) out.push({ ...base, reason: 'expired', date: n.expiredAt.slice(0, 10) });
      continue;
    }
    if (!(exp > now)) out.push({ ...base, reason: 'expired', date: n.expiresAt.slice(0, 10) });
    else if (exp - now <= EXPIRING_DAYS * DAY) out.push({ ...base, reason: 'expiring', daysLeft: Math.ceil((exp - now) / DAY), date: n.expiresAt.slice(0, 10) });
  }
  return out;
}

/** One line per due note, with the command that refreshes it. */
export function notesDueLines(due: NoteDue[]): string[] {
  return due.map((d) => {
    const who = `${d.repoName} (${d.repoId}) ${d.folder}`;
    const refresh = `harness understand area ${d.repoName} ${d.folder}, then answer, submit, harness understand import <id>`;
    if (d.reason === 'expired') return `area note expired: ${who} (expired ${d.date ?? 'now'}); its files are removed by the cycle. To understand it again: ${refresh}`;
    if (d.reason === 'changed') return `area note due: ${who} (${Math.round((d.ratio ?? 0) * 100)}% of its files changed). Run: ${refresh}`;
    return `area note due: ${who} (expires in ${d.daysLeft ?? '?'} days, ${d.date ?? ''}). Run: ${refresh}`;
  });
}

/** Mark a note expired (`<repoId>/<area>`); the caller renders afterwards. */
export function expireUnderstanding(key: string, o: { now?: Date } = {}): { ok: boolean; message: string } {
  const n = noteByKey(key);
  if (!n) return { ok: false, message: `no area note ${key}` };
  if (n.expiredAt) return { ok: true, message: `area note ${key} already expired (${n.expiredAt.slice(0, 10)})` };
  const at = (o.now ?? new Date()).toISOString();
  saveNote({ ...n, expiredAt: at, updatedAt: at, history: [...n.history, { at, event: 'expired' as const, note: `expired (review date ${n.expiresAt.slice(0, 10)})` }].slice(-50) });
  return { ok: true, message: `area note ${key} expired; the next render removes its files` };
}

/** Revert a note (the user's call): marked reverted, then every note rendered without it. */
export async function revertUnderstanding(key: string, o: { now?: Date; by?: string } = {}): Promise<{ ok: boolean; message: string; apply?: ScopedApplyResult }> {
  const n = noteByKey(key);
  if (!n) return { ok: false, message: `no area note ${key}` };
  const at = (o.now ?? new Date()).toISOString();
  if (!n.revertedAt) saveNote({ ...n, revertedAt: at, updatedAt: at, history: [...n.history, { at, event: 'reverted' as const, note: `reverted${o.by ? ` by ${o.by}` : ''}` }].slice(-50) });
  const apply = await renderUnderstandingAll({ now: o.now });
  const done = apply.ok && !apply.held && !apply.refused;
  return { ok: true, message: done ? `area note ${key} reverted; its files are removed` : `area note ${key} reverted; its files go at the next render (${apply.held ?? apply.refused ?? 'not applied'})`, apply };
}

/** Renew a note for another 90 days (an expired one too): rendered with the new date first, stored after. */
export async function renewUnderstanding(key: string, o: { now?: Date } = {}): Promise<{ ok: boolean; message: string; apply?: ScopedApplyResult }> {
  const n = noteByKey(key);
  if (!n) return { ok: false, message: `no area note ${key}` };
  if (n.revertedAt) return { ok: false, message: `area note ${key} was reverted on ${n.revertedAt.slice(0, 10)}; a reverted note is not renewed: understand the area again with harness understand area ${n.repoName} ${n.folder} --force` };
  const now = o.now ?? new Date();
  const at = now.toISOString();
  const from = Math.max(Date.parse(n.expiresAt) || 0, now.getTime());
  const renewed: UnderstandingNote = { ...n, expiresAt: new Date(from + RENEW_DAYS * DAY).toISOString(), updatedAt: at, history: [...n.history, { at, event: 'renewed' as const, note: `renewed until ${new Date(from + RENEW_DAYS * DAY).toISOString().slice(0, 10)}` }].slice(-50) };
  delete renewed.expiredAt;
  const intended = [...currentNotes().filter((x) => noteKey(x) !== key), renewed];
  const a = await applyNotes({ intended, provenance: { item: `understanding ${key}`, bundle: n.bundleId }, ownKeys: [key], now });
  if (!a.applied) return { ok: false, message: `area note ${key} not renewed: ${a.res.held ?? a.res.refused ?? 'the render did not go through'}`, apply: a.res };
  saveNote({ ...renewed, rendered: a.renderedOf.get(key) ?? [] });
  return { ok: true, message: `area note ${key} renewed until ${renewed.expiresAt.slice(0, 10)}`, apply: a.res };
}
