/**
 * Applying lessons to the agents' files (WS5 on the D1 applier). A prose
 * lesson (an instruction line in the always-on file, skill text in the task
 * skill's `references/lessons.md`) reaches the files only through the agent
 * applier (src/lifecycle/agent-apply.ts): one plan per item, roles
 * `always-on` / `skill-ref` only, the render with and without the item
 * compared, refused whole for any other file.
 *
 * The write is the commit point (C-1): every change (the cycle's apply of
 * reviewed prose, the expiry of prose past its review date, the user's
 * approve, renew, expire and revert) renders the intended state first and
 * changes the lesson record only when the applier wrote it; a held item keeps
 * its status and carries `heldReason`, and the next cycle retries it. Every
 * change is journalled (src/learn/store.ts), which `harness changes` and the
 * weekly digest read. Learned checks are never rendered (C-11): they are
 * live at the gate and the edit hook once installed, and their record names
 * the check files instead of a plan.
 */
import type { AgentId, Hunk, RenderRole, Setting } from '../types';
import { userHome } from '../lib/paths';
import { sha256 } from '../lib/hash';
import { instrument } from '../lib/log';
import { applyScopedPlan, buildScopedPlan } from '../lifecycle/agent-apply';
import { prepareContext } from '../render/propose';
import { alwaysOnTargets, renderAlwaysOnBlock } from '../render/alwayson';
import { renderLessonNotes } from '../render/skills';
import { homeRelative, type RenderContext } from '../render/model';
import { loadLearnedRecords } from './learned';
import { uninstallLearnedCheck } from './install';
import { proseProblems } from './judgment';
import {
  addTombstone,
  clearTombstone,
  duplicateOf,
  isProse,
  journal,
  listApplied,
  listLessons,
  loadApplied,
  loadLesson,
  proseFrom,
  proseInEffect,
  reviewHash,
  reviewLabelOf,
  saveApplied,
  saveLesson,
  setStatus,
  tombstoneFor,
  tombstoneReason,
  type AppliedAction,
  type AppliedRecord,
  type LessonRecord,
  type ProseLine,
} from './store';
import { checkLineBudget, checkSkillBudget, reviewByFor, tierFor } from './tiers';

// ---------------------------------------------------------------------------
// rendering a change through the agent applier
// ---------------------------------------------------------------------------

export interface ProseRequest {
  /** The lesson as it will be once the change is written (status, review date). */
  lesson: LessonRecord;
  action: AppliedAction;
  /** Every prose line as it will render with the change. */
  prose: ProseLine[];
  roles: RenderRole[];
  now: Date;
}

export type ProseApplyResult = { ok: true; planId: string | null; written: number; notes: string[] } | { ok: false; held?: string; refused?: string; rail?: boolean };

/** Writes one prose change into the agents' files (tests inject one). */
export type ProseApplier = (req: ProseRequest) => Promise<ProseApplyResult>;

export interface ApplyContext {
  setting: Setting;
  agents: AgentId[];
  /** Null before an install: nothing can be applied (the item is held). */
  workspaceRoot: string | null;
  now?: Date;
  apply?: ProseApplier;
  /** `learn.autoApply` (default true): false holds every reviewed item for the user. */
  autoApply?: boolean;
  /** Measures the always-on blocks with these instruction lessons (tests inject it). */
  measure?: (lessons: LessonRecord[]) => number[];
}

/** The rendered-file role a prose rung lives in. */
function rolesFor(l: LessonRecord): RenderRole[] {
  return l.proposal?.rung === 'skill' ? ['skill-ref'] : ['always-on'];
}

/** Every prose line as it will render once `next` replaces the stored record of the same id (the store's order). */
export function intendedProse(next: LessonRecord): ProseLine[] {
  const records = listLessons();
  const i = records.findIndex((r) => r.id === next.id);
  if (i >= 0) records[i] = next;
  else records.push(next);
  return proseFrom(records);
}

/** Only the item's own per-line hunks are its change; the other lines of the file were there before. */
function itemHunks(hunks: Hunk[], lessonId: string, action: AppliedAction): Hunk[] {
  const mine = (h: Hunk) => h.provenance === `lesson ${lessonId}` || h.provenance.startsWith(`lesson ${lessonId};`);
  const out = hunks.filter((h) => !h.checkId.startsWith('LEARN') || mine(h));
  if ((action === 'expire' || action === 'revert') && !out.some((h) => h.checkId === 'LEARN.expire')) {
    out.push({ checkId: 'LEARN.expire', reason: `learned ${lessonId} removed (${action === 'expire' ? 'past its review date' : 'reverted by the user'})`, provenance: `lesson ${lessonId}`, contentHash: sha256('') });
  }
  return out;
}

/** The default applier: a scoped plan for the item, applied by the agent applier. */
export function scopedApplier(ctx: Pick<ApplyContext, 'setting' | 'agents' | 'workspaceRoot'>): ProseApplier {
  return async (req) => {
    if (!ctx.workspaceRoot) return { ok: false, held: 'no harness config yet (run harness install first)' };
    const sp = buildScopedPlan({
      setting: ctx.setting,
      agents: ctx.agents,
      workspaceRoot: ctx.workspaceRoot,
      roles: req.roles,
      provenance: { item: `lesson ${req.lesson.id}`, ...(req.lesson.origin?.session ? { session: req.lesson.origin.session } : {}) },
      lessons: req.prose,
      now: req.now,
    });
    if (sp.held) return { ok: false, held: sp.held };
    for (const t of sp.plan.targets) if (t.action !== 'delete') t.hunks = itemHunks(t.hunks, req.lesson.id, req.action);
    const res = await applyScopedPlan(sp, { setting: ctx.setting, workspaceRoot: ctx.workspaceRoot, now: req.now });
    if (res.refused) return { ok: false, refused: res.refused, rail: res.rail };
    if (res.held) return { ok: false, held: res.held };
    if (!res.planId && sp.kept.length) {
      return { ok: false, held: `${sp.kept.map((k) => `${homeRelative(k.path, userHome())}: ${k.why}`).join('; ')}; the harness writes only files as it left them (harness changes shows them)` };
    }
    return { ok: true, planId: res.planId || null, written: res.written.length, notes: res.notes };
  };
}

/** The always-on block sizes with these instruction lessons (the other prose kept). */
export function measureAlwaysOn(ctx: Pick<ApplyContext, 'setting' | 'agents' | 'workspaceRoot'>, lessons: LessonRecord[]): number[] {
  if (!ctx.workspaceRoot) return [];
  try {
    const prep = prepareContext({ setting: ctx.setting, agents: ctx.agents, workspaceRoot: ctx.workspaceRoot });
    const other = (prep.ctx.lessons ?? []).filter((l) => l.rung !== 'instruction');
    prep.ctx.lessons = [...other, ...lessons.map((l) => ({ id: l.id, rung: 'instruction' as const, text: l.proposal?.text ?? '', reviewBy: l.reviewBy ?? reviewByFor('instruction') }))];
    return alwaysOnTargets(prep.ctx).map((t) => renderAlwaysOnBlock(prep.ctx, t.agents).lines);
  } catch {
    return [];
  }
}

/** Whether the item fits its budget with the others in effect: a refusal text, or null. */
export function budgetProblem(l: LessonRecord, ctx: ApplyContext): string | null {
  const rung = l.proposal?.rung;
  const approved = listLessons().filter((x) => x.id !== l.id && x.status === 'approved' && x.proposal?.rung === rung);
  const all = [...approved, l];
  if (rung === 'instruction') {
    const b = checkLineBudget(ctx.measure ? ctx.measure(all) : measureAlwaysOn(ctx, all), all, { candidate: l.id });
    return b.ok ? null : `${b.reason}. Trim first (the user): ${b.trim.length ? b.trim.map((x) => `harness learn review --expire ${x}`).join('; ') : 'trim the user\'s own text in the always-on file or expire learned lines'}`;
  }
  if (rung === 'skill') {
    const text = renderLessonNotes({ lessons: proseFrom(all.map((x) => ({ ...x, status: 'approved' as const }))) } as RenderContext) ?? '';
    const b = checkSkillBudget(all, Buffer.byteLength(text, 'utf8'), { candidate: l.id });
    return b.ok ? null : `${b.reason}. Trim first (the user): ${b.trim.map((x) => `harness learn review --expire ${x}`).join('; ') || 'expire a skill lesson'}`;
  }
  return null;
}

export type ChangeOutcome =
  | { status: 'applied'; lesson: LessonRecord; record: AppliedRecord; plan: string | null; notes: string[] }
  | { status: 'held'; lesson: LessonRecord; reason: string }
  | { status: 'refused'; lesson: LessonRecord; reason: string; code: 1 | 4 };

/** Render `next` (the intended state of `cur`) through the applier; nothing is saved here. */
async function render(cur: LessonRecord, next: LessonRecord, action: AppliedAction, ctx: ApplyContext): Promise<ProseApplyResult> {
  const now = ctx.now ?? new Date();
  const applier = ctx.apply ?? scopedApplier(ctx);
  return applier({ lesson: next, action, prose: intendedProse(next), roles: rolesFor(cur), now });
}

function hold(l: LessonRecord, reason: string, at: string): ChangeOutcome {
  if (l.heldReason !== reason) {
    l.heldReason = reason;
    l.updatedAt = at;
    l.history.push({ at, status: l.status, note: `held: ${reason}` });
    saveLesson(l);
  }
  return { status: 'held', lesson: l, reason };
}

function notApplied(l: LessonRecord, r: Extract<ProseApplyResult, { ok: false }>, at: string): ChangeOutcome {
  if (r.held) return hold(l, r.held, at);
  const reason = r.refused ?? 'the applier refused it';
  if (!r.rail) hold(l, `not applied: ${reason}`, at);
  return { status: 'refused', lesson: l, reason, code: r.rail ? 4 : 1 };
}

// ---------------------------------------------------------------------------
// the learning cycle's changes (by the harness)
// ---------------------------------------------------------------------------

/** Reviewed prose the cycle may apply: proposed, judged, accepted by a review of this very text. */
export function reviewedProse(l: LessonRecord): boolean {
  return l.status === 'proposed' && isProse(l) && l.proposal?.source === 'judgment' && l.review?.verdict === 'accept' && !!l.review.answeredAt && l.review.of === reviewHash(l.proposal);
}

/** The checks every reviewed or approved prose item passes before it is written (null: fine). */
function selfChecks(l: LessonRecord, ctx: ApplyContext, opts: { user: boolean }): string | null {
  const p = l.proposal!;
  const t = tierFor(p, { setting: ctx.setting });
  if (t.refused) return t.refused;
  if (t.tier !== 1) return `tier ${t.tier}: ${t.reason}`;
  const bad = proseProblems(p.rung as 'instruction' | 'skill', (p.text ?? '').trim());
  if (bad) return `the text no longer passes the import rules: ${bad}`;
  if (!opts.user) {
    const tomb = tombstoneFor(p);
    if (tomb) return tombstoneReason(tomb);
  }
  const dup = duplicateOf((p.text ?? '').trim(), proseInEffect(l.id));
  if (dup) return `duplicate of ${dup}, which is in effect already`;
  return budgetProblem(l, ctx);
}

/**
 * Apply every reviewed prose lesson (or only `only`): the self-checks, then
 * the write, then the record. Lessons that cannot land now are held.
 */
export async function applyPending(ctx: ApplyContext & { only?: string[] }): Promise<ChangeOutcome[]> {
  const now = ctx.now ?? new Date();
  const at = now.toISOString();
  const out: ChangeOutcome[] = [];
  for (const cur of listLessons().filter(reviewedProse)) {
    if (ctx.only && !ctx.only.includes(cur.id)) continue;
    if (ctx.autoApply === false) {
      out.push(hold(cur, `learn.autoApply is false: the user approves prose (harness learn review --approve ${cur.id})`, at));
      continue;
    }
    const problem = selfChecks(cur, ctx, { user: false });
    if (problem) {
      out.push(hold(cur, problem, at));
      continue;
    }
    const rung = cur.proposal!.rung as 'instruction' | 'skill';
    const next: LessonRecord = { ...cur, status: 'approved', landedAt: at, reviewBy: reviewByFor(rung, now) };
    const r = await render(cur, next, 'add', ctx);
    if (!r.ok) {
      out.push(notApplied(cur, r, at));
      continue;
    }
    const label = reviewLabelOf(cur);
    const l = loadLesson(cur.id) ?? cur;
    l.landedAt = at;
    l.reviewBy = next.reviewBy;
    l.decided = { at, by: 'auto', decision: 'approve' };
    l.reason = undefined;
    delete l.heldReason;
    if (r.planId) l.plan = r.planId;
    setStatus(l, 'approved', `tier 1 applied by the harness after a second-agent review (${label}); review by ${l.reviewBy}${r.planId ? `; plan ${r.planId}` : ''}`, at);
    const record = journal(l, { at, action: 'add', tier: 1, proof: 'unproven, labelled', review: label, by: 'auto', provenance: provenanceOf(l), ...(r.planId ? { plan: r.planId } : {}), reviewBy: l.reviewBy }, now);
    saveLesson(l);
    instrument({ event: 'learn.apply', ids: { lesson: l.id, kind: rung, action: 'add', tier: '1', review: label }, counts: { files: r.written } });
    out.push({ status: 'applied', lesson: l, record, plan: r.planId, notes: r.notes });
  }
  return out;
}

function provenanceOf(l: LessonRecord): AppliedRecord['provenance'] {
  return {
    ...(l.origin ? { bundle: l.origin.bundle, item: l.origin.item, ...(l.origin.session ? { session: l.origin.session } : {}) } : {}),
    ...(l.review?.bundle ? { reviewBundle: l.review.bundle } : {}),
  };
}

/** Prose past its review date (D11): removed from the files, then marked expired. Checks never expire here. */
export async function expireDue(ctx: ApplyContext): Promise<ChangeOutcome[]> {
  const now = ctx.now ?? new Date();
  const out: ChangeOutcome[] = [];
  for (const cur of listLessons()) {
    if (cur.status !== 'approved' || !isProse(cur) || !cur.reviewBy || !(Date.parse(cur.reviewBy) < now.getTime())) continue;
    out.push(await expireProse(cur, ctx, 'auto'));
  }
  return out;
}

async function expireProse(cur: LessonRecord, ctx: ApplyContext, by: 'auto' | 'user'): Promise<ChangeOutcome> {
  const now = ctx.now ?? new Date();
  const at = now.toISOString();
  const r = await render(cur, { ...cur, status: 'expired' }, 'expire', ctx);
  if (!r.ok) return notApplied(cur, r, at);
  const l = loadLesson(cur.id) ?? cur;
  l.decided = { at, by, decision: 'expire' };
  delete l.heldReason;
  if (r.planId) l.plan = r.planId;
  setStatus(l, 'expired', by === 'auto' ? `expired on its review date ${cur.reviewBy}; the user renews it with harness learn review --renew ${l.id}` : 'expired by the user', at);
  const record = journal(l, { at, action: 'expire', tier: 1, proof: 'unproven, labelled', review: reviewLabelOf(l), by, provenance: provenanceOf(l), ...(r.planId ? { plan: r.planId } : {}), reviewBy: cur.reviewBy }, now);
  saveLesson(l);
  instrument({ event: 'learn.expire', ids: { lesson: l.id, by }, counts: { files: r.written } });
  return { status: 'applied', lesson: l, record, plan: r.planId, notes: r.notes };
}

/**
 * A promoted lesson's prose leaves the files (F31): rendered without it
 * through the applier, then journalled as an expiry; the caller swaps in the
 * proven code enforcer once this returned `applied`. Held or refused, the
 * prose stays in effect and the record unchanged (but for the hold).
 */
export async function takeProseOut(cur: LessonRecord, ctx: ApplyContext, why: string): Promise<ChangeOutcome> {
  const now = ctx.now ?? new Date();
  const at = now.toISOString();
  const r = await render(cur, { ...cur, status: 'expired' }, 'expire', ctx);
  if (!r.ok) return notApplied(cur, r, at);
  const l = loadLesson(cur.id) ?? cur;
  delete l.heldReason;
  if (r.planId) l.plan = r.planId;
  l.updatedAt = at;
  l.history.push({ at, status: l.status, note: `${why}; the prose is out${r.planId ? ` (plan ${r.planId})` : ''}` });
  const record = journal(l, { at, action: 'expire', tier: 1, proof: 'unproven, labelled', review: reviewLabelOf(l), by: 'auto', provenance: provenanceOf(l), ...(r.planId ? { plan: r.planId } : {}), ...(l.reviewBy ? { reviewBy: l.reviewBy } : {}) }, now);
  saveLesson(l);
  instrument({ event: 'learn.expire', ids: { lesson: l.id, by: 'promotion' }, counts: { files: r.written } });
  return { status: 'applied', lesson: l, record, plan: r.planId, notes: r.notes };
}

// ---------------------------------------------------------------------------
// the user's decisions (harness learn review)
// ---------------------------------------------------------------------------

/** The user's approval of tier-1 prose: the user is the reviewer; written at once. */
export async function approveProse(cur: LessonRecord, ctx: ApplyContext): Promise<ChangeOutcome> {
  const now = ctx.now ?? new Date();
  const at = now.toISOString();
  const problem = selfChecks(cur, ctx, { user: true });
  if (problem) return { status: 'refused', lesson: cur, reason: problem, code: tierFor(cur.proposal!, { setting: ctx.setting }).refused ? 4 : 1 };
  const rung = cur.proposal!.rung as 'instruction' | 'skill';
  const decided = { at, by: 'user' as const, decision: 'approve' as const };
  const next: LessonRecord = { ...cur, status: 'approved', landedAt: at, reviewBy: reviewByFor(rung, now), decided };
  const r = await render(cur, next, 'add', ctx);
  if (!r.ok) return notApplied(cur, r, at);
  const l = loadLesson(cur.id) ?? cur;
  l.landedAt = at;
  l.reviewBy = next.reviewBy;
  l.decided = decided;
  l.reason = undefined;
  delete l.heldReason;
  if (r.planId) l.plan = r.planId;
  setStatus(l, 'approved', `tier 1 approved by the user; review by ${l.reviewBy}${r.planId ? `; plan ${r.planId}` : ''}`, at);
  clearTombstone(l);
  const record = journal(l, { at, action: 'add', tier: 1, proof: 'unproven, labelled', review: 'reviewed by the user', by: 'user', provenance: provenanceOf(l), ...(r.planId ? { plan: r.planId } : {}), reviewBy: l.reviewBy }, now);
  saveLesson(l);
  instrument({ event: 'learn.apply', ids: { lesson: l.id, kind: rung, action: 'add', tier: '1', review: 'user' }, counts: { files: r.written } });
  return { status: 'applied', lesson: l, record, plan: r.planId, notes: r.notes };
}

/** `--renew`: a new review date for approved prose, or expired prose back (C-8). */
export async function renewProse(cur: LessonRecord, ctx: ApplyContext): Promise<ChangeOutcome> {
  const now = ctx.now ?? new Date();
  const at = now.toISOString();
  const rung = cur.proposal!.rung as 'instruction' | 'skill';
  const reviewBy = reviewByFor(rung, now);
  if (cur.status === 'expired') {
    const problem = budgetProblem(cur, ctx);
    if (problem) return { status: 'refused', lesson: cur, reason: problem, code: 1 };
  }
  const r = await render(cur, { ...cur, status: 'approved', reviewBy }, 'renew', ctx);
  if (!r.ok) return notApplied(cur, r, at);
  const l = loadLesson(cur.id) ?? cur;
  const previous = l.reviewBy;
  l.reviewBy = reviewBy;
  l.decided = { at, by: 'user', decision: 'renew' };
  delete l.heldReason;
  if (r.planId) l.plan = r.planId;
  const note = `renewed by the user; review by ${reviewBy}${r.planId ? `; plan ${r.planId}` : ''}`;
  if (l.status === 'expired') setStatus(l, 'approved', note, at);
  else {
    l.updatedAt = at;
    l.history.push({ at, status: l.status, note });
  }
  clearTombstone(l);
  const record = journal(l, { at, action: 'renew', tier: 1, proof: 'unproven, labelled', review: reviewLabelOf(l), by: 'user', provenance: provenanceOf(l), ...(r.planId ? { plan: r.planId } : {}), reviewBy, ...(previous ? { previousReviewBy: previous } : {}) }, now);
  saveLesson(l);
  instrument({ event: 'learn.apply', ids: { lesson: l.id, kind: rung, action: 'renew', tier: '1', review: 'user' }, counts: { files: r.written } });
  return { status: 'applied', lesson: l, record, plan: r.planId, notes: r.notes };
}

/** `--expire` of an approved lesson: prose leaves the files; a learned check leaves the ledger (and is tombstoned). */
export async function expireLesson(cur: LessonRecord, ctx: ApplyContext): Promise<ChangeOutcome> {
  if (isProse(cur)) return expireProse(cur, ctx, 'user');
  const now = ctx.now ?? new Date();
  const at = now.toISOString();
  const removed = uninstallLearnedCheck(cur.id, at);
  const l = loadLesson(cur.id) ?? cur;
  l.decided = { at, by: 'user', decision: 'expire' };
  setStatus(l, 'expired', removed.length ? 'expired by the user; learned check removed' : 'expired by the user', at);
  if (removed.length) addTombstone(l, 'expire', at);
  const record = journal(l, { at, action: 'expire', tier: 0, proof: l.proof ? `${l.proof.result}: ${l.proof.method}` : 'not proven', review: 'not required (proven check)', by: 'user', provenance: provenanceOf(l), files: removed }, now);
  saveLesson(l);
  instrument({ event: 'learn.expire', ids: { lesson: l.id, by: 'user' }, counts: { files: removed.length } });
  return { status: 'applied', lesson: l, record, plan: null, notes: [] };
}

/** The latest change of a lesson that put it into effect and was not reverted. */
export function latestAdd(lessonId: string): AppliedRecord | null {
  const all = listApplied().filter((r) => r.lesson === lessonId && (r.action === 'add' || r.action === 'renew') && !r.revertedBy);
  return all[all.length - 1] ?? null;
}

/**
 * `--revert` (D2): take the item out of effect (prose re-rendered without it,
 * a learned check uninstalled), mark it reverted, and tombstone its content
 * so the loop cannot bring it back unattended.
 */
export async function revertLesson(cur: LessonRecord, ctx: ApplyContext): Promise<ChangeOutcome> {
  const now = ctx.now ?? new Date();
  const at = now.toISOString();
  if (cur.status !== 'approved' && cur.status !== 'expired') return { status: 'refused', lesson: cur, reason: `it is ${cur.status}: nothing of it is applied (reject it instead)`, code: 1 };
  let plan: string | null = null;
  let files: string[] | undefined;
  let notes: string[] = [];
  if (cur.status === 'approved' && isProse(cur)) {
    const r = await render(cur, { ...cur, status: 'reverted' }, 'revert', ctx);
    if (!r.ok) return notApplied(cur, r, at);
    plan = r.planId;
    notes = r.notes;
  } else if (cur.status === 'approved') {
    files = uninstallLearnedCheck(cur.id, at);
  }
  const l = loadLesson(cur.id) ?? cur;
  const of = latestAdd(l.id);
  l.decided = { at, by: 'user', decision: 'revert' };
  delete l.heldReason;
  if (plan) l.plan = plan;
  setStatus(l, 'reverted', `reverted by the user${plan ? `; plan ${plan}` : files?.length ? '; learned check removed' : ''}`, at);
  addTombstone(l, 'revert', at);
  const record = journal(l, { at, action: 'revert', tier: isProse(l) ? 1 : 0, proof: isProse(l) ? 'unproven, labelled' : l.proof ? `${l.proof.result}: ${l.proof.method}` : 'not proven', review: isProse(l) ? reviewLabelOf(l) : 'not required (proven check)', by: 'user', provenance: provenanceOf(l), ...(plan ? { plan } : {}), ...(files ? { files } : {}), ...(of ? { revertOf: of.id } : {}) }, now);
  if (of) saveApplied({ ...of, revertedBy: record.id });
  saveLesson(l);
  instrument({ event: 'learn.revert', ids: { lesson: l.id } });
  return { status: 'applied', lesson: l, record, plan, notes };
}

/** A lesson id, the id of a learned check, or an applied-change id -> the lesson id (or null). */
export function resolveLessonId(id: string): string | null {
  if (loadLesson(id)) return id;
  const check = loadLearnedRecords().find((r) => r.id === id);
  if (check) return check.lesson;
  const rec = loadApplied(id);
  if (rec) return rec.lesson;
  const byCheck = listLessons().find((l) => l.proposal?.check?.id === id);
  return byCheck?.id ?? null;
}

/** Journal a tier-0 learned check the cycle, `learn prove` or the user's `--approve` installed (S4: a record, no backup). */
export function journalCheckAdd(l: LessonRecord, files: string[], now: Date, by: 'auto' | 'user' = 'auto'): AppliedRecord {
  return journal(l, { at: now.toISOString(), action: 'add', tier: 0, proof: l.proof ? `${l.proof.result}: ${l.proof.method}` : 'proven', review: by === 'user' ? 'reviewed by the user' : 'not required (proven check)', by, provenance: provenanceOf(l), files }, now);
}
