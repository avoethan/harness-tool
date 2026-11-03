/**
 * The learning loop (DESIGN 2.9): scan -> propose -> (judgment) -> prove ->
 * approve by tier -> stats and gc. The command (`src/commands/learn.ts`)
 * is a thin layer over these functions.
 *
 *   scan()          events.jsonl -> classes -> lesson records (captured -> proposed),
 *                   enforcer by the ladder, a judgment bundle for what needs one
 *   proveAndRecord  run the proof; a proven tier-0 lesson is approved at once
 *                   (its learned check written into the private ledger)
 *   decide()        the user's review decisions: approve (tier 1 prose written at
 *                   once through the agent applier, src/learn/apply.ts), reject,
 *                   expire, renew, revert; tier 2 never automatic; team-repository
 *                   changes refused
 */
import type { AgentId, Ledger, Setting } from '../types';
import { readJsonOr } from '../lib/fsx';
import { ledgerPath } from '../lib/paths';
import { instrument } from '../lib/log';
import { checksDir as discoverChecksDir } from '../discover/checks';
import { loadProbeLibrary } from '../discover/probes';
import { findAstGrep, type AstGrepBinary } from '../discover/astgrep';
import type { ProbeTestCase } from '../discover/model';
import { captureAll, groupByClass, isActive, type ClassGroup } from './capture';
import { describeKey, lessonIdFor, parseKey } from './classes';
import { chooseEnforcer } from './ladder';
import { answerRefused, writeJudgmentBundle } from './judgment';
import { proveLesson, type ProveOptions } from './prove';
import { checkOwner, claimAt, installLearnedCheck } from './install';
import { addTombstone, clearTombstone, isPending, isProse, listLessons, loadLesson, saveLesson, setStatus, tombstoneFor, tombstoneReason, type LessonRecord, type ProofRecord } from './store';
import { tierFor } from './tiers';
import { approveProse, expireLesson, journalCheckAdd, renewProse, resolveLessonId, revertLesson, takeProseOut, type ApplyContext, type ChangeOutcome } from './apply';
import { renewUnderstanding, revertUnderstanding } from '../understanding/refresh';

export function loadDiscoveredLedger(): Ledger | null {
  const l = readJsonOr<Ledger | null>(ledgerPath(), null);
  return l && l.version === 1 && Array.isArray(l.records) ? l : null;
}

export { aliasMap, captureAll } from './capture';

function probeTests(): Map<string, ProbeTestCase> | undefined {
  try {
    return loadProbeLibrary().tests;
  } catch {
    return undefined;
  }
}

export interface ScanOptions {
  since?: Date;
  tokenCap?: number;
  now?: Date;
  setting?: Setting;
  eventsFile?: string;
  ledger?: Ledger | null;
  checksDir?: string;
  probeTests?: Map<string, ProbeTestCase>;
  /** Write no judgment bundle (the learning cycle's final round); what needs one waits for the next cycle. */
  noBundle?: boolean;
}

export interface ScanResult {
  events: number;
  malformed: number;
  occurrences: number;
  classes: number;
  active: number;
  created: string[];
  updated: string[];
  lessons: LessonRecord[];
  bundle?: { id: string; dir: string; items: number };
}

export function newLesson(g: ClassGroup, at: string): LessonRecord {
  const { kind } = parseKey(g.key);
  return {
    version: 1,
    id: lessonIdFor(g.key),
    key: g.key,
    class: g.key,
    kind,
    description: describeKey(g.key),
    occurrences: 0,
    firstSeen: g.firstSeen,
    lastSeen: g.lastSeen,
    sources: [],
    status: 'captured',
    tier: 1,
    touchedRail: false,
    repos: [],
    counts: {},
    followUps: 0,
    capturedAt: at,
    updatedAt: at,
    history: [],
  };
}

/** Merge a class group into a lesson record: add new source ids and counts, never drop old ones. */
export function mergeGroup(l: LessonRecord, g: ClassGroup): boolean {
  const known = new Set(l.sources);
  let changed = false;
  for (const o of g.occurrences) {
    if (known.has(o.eventId)) continue;
    known.add(o.eventId);
    l.sources.push(o.eventId);
    l.counts[o.event] = (l.counts[o.event] ?? 0) + 1;
    changed = true;
  }
  l.occurrences = l.sources.length;
  if (g.firstSeen < l.firstSeen) l.firstSeen = g.firstSeen;
  if (g.lastSeen > l.lastSeen) l.lastSeen = g.lastSeen;
  for (const r of g.repos) if (!l.repos.includes(r)) l.repos.push(r);
  if (g.followUps > l.followUps) l.followUps = g.followUps;
  if (g.rail && !l.touchedRail) {
    l.touchedRail = true;
    changed = true;
  }
  return changed;
}

/** `harness learn --scan`. */
export function scan(opts: ScanOptions = {}): ScanResult {
  const now = opts.now ?? new Date();
  const at = now.toISOString();
  const setting: Setting = opts.setting ?? 'team';
  const existing = listLessons();
  const byId = new Map(existing.map((l) => [l.id, l]));
  const captured = captureAll({ since: opts.since, eventsFile: opts.eventsFile, lessons: existing });
  const groups = groupByClass(captured);
  const ledger = opts.ledger !== undefined ? opts.ledger : loadDiscoveredLedger();
  const ladderCtx = { ledger, checksDir: opts.checksDir ?? discoverChecksDir(), probeTests: opts.probeTests ?? probeTests() };
  const created: string[] = [];
  const updated: string[] = [];
  const touched = new Map<string, LessonRecord>();
  for (const g of groups) {
    const id = lessonIdFor(g.key);
    let l = byId.get(id);
    if (!l) {
      if (!isActive(g)) continue;
      l = newLesson(g, at);
      mergeGroup(l, g);
      setStatus(l, 'captured', `${g.occurrences.length} occurrence(s)${g.rail ? ', touched a safety rail' : ''}`, at);
      created.push(id);
      touched.set(id, l);
    } else if (mergeGroup(l, g)) {
      l.updatedAt = at;
      updated.push(id);
      touched.set(id, l);
    }
  }
  // Propose (or re-propose) for every lesson not decided yet; a judgment's proposal stays until a decision.
  for (const l of [...existing, ...created.map((id) => touched.get(id)!)]) {
    const rec = touched.get(l.id) ?? l;
    const undecided = rec.status === 'captured' || rec.status === 'proposed' || rec.status === 'proven';
    const promoting = rec.status === 'approved' && !!rec.promote;
    if (!undecided && !promoting) continue;
    // a promotion whose code answer waits for its proof is not asked again
    if (promoting && rec.replacement) continue;
    if (!promoting && rec.proposal?.source === 'judgment') continue;
    if (!promoting && rec.status === 'proven') continue;
    // a second-agent review sent the proposal back: the author's next answer is awaited, not the ladder's
    if (!promoting && !rec.proposal && rec.needsJudgment?.reason.startsWith('reviewer: ')) continue;
    const d = chooseEnforcer({ key: rec.key, touchedRail: rec.touchedRail, gateFails: rec.counts['gate.fail'] ?? 0, promote: promoting, lessonId: rec.id }, ladderCtx);
    const before = JSON.stringify([rec.proposal, rec.needsJudgment?.reason, rec.tier]);
    if (d.proposal) {
      const t = tierFor(d.proposal, { setting });
      rec.proposal = d.proposal;
      rec.enforcer = { rung: d.proposal.rung, ref: d.proposal.ref, fires: rec.enforcer?.fires ?? 0, ...(rec.enforcer?.provenOn ? { provenOn: rec.enforcer.provenOn } : {}) };
      rec.tier = t.tier;
      rec.tierReason = t.refused ?? t.reason;
      rec.needsJudgment = undefined;
      if (t.refused) rec.reason = t.refused;
    } else if (d.needsJudgment) {
      const keepBundle = rec.needsJudgment?.reason === d.needsJudgment.reason ? rec.needsJudgment.bundle : undefined;
      if (!promoting) {
        rec.proposal = undefined;
        rec.enforcer = undefined;
        rec.tier = 1;
        rec.tierReason = 'decided once the judgment pass names the enforcer';
      }
      // why the last answer was refused travels to the next bundle (`previousRejection`)
      const lastRejection = rec.needsJudgment?.lastRejection;
      rec.needsJudgment = { reason: d.needsJudgment.reason, rungs: d.needsJudgment.rungs, suggested: d.needsJudgment.suggested, ...(keepBundle ? { bundle: keepBundle, at: rec.needsJudgment?.at } : {}), ...(lastRejection ? { lastRejection } : {}) };
    }
    const changed = before !== JSON.stringify([rec.proposal, rec.needsJudgment?.reason, rec.tier]);
    if (rec.status === 'captured') {
      setStatus(rec, 'proposed', rec.proposal ? `${rec.proposal.rung} enforcer proposed (tier ${rec.tier})` : 'needs the judgment pass', at);
    } else if (changed) {
      rec.updatedAt = at;
      rec.history.push({ at, status: rec.status, note: rec.proposal ? `proposal now ${rec.proposal.rung} (${rec.proposal.ref})` : 'proposal needs the judgment pass' });
    }
    if (changed || rec.status === 'proposed') touched.set(rec.id, rec);
    if (changed && !created.includes(rec.id) && !updated.includes(rec.id)) updated.push(rec.id);
  }
  // Fires since landing for approved lessons (gate failures of the class). A scan limited by --since
  // sees only part of the window, so it leaves the stored count alone.
  for (const l of existing) {
    if (l.status !== 'approved' || !l.enforcer || !l.landedAt) continue;
    if (opts.since && opts.since.getTime() > Date.parse(l.landedAt)) continue;
    const land = Date.parse(l.landedAt);
    const fires = captured.occurrences.filter((o) => o.key === l.key && o.event === 'gate.fail' && o.t >= land).length;
    if (fires !== l.enforcer.fires) {
      const rec = touched.get(l.id) ?? l;
      rec.enforcer = { ...rec.enforcer!, fires };
      touched.set(l.id, rec);
    }
  }
  // Judgment bundle for the lessons that need one and have none pending.
  const needing = [...touched.values(), ...existing.filter((l) => !touched.has(l.id))].filter((l) => l.needsJudgment && (!l.needsJudgment.bundle || answerRefused(l.needsJudgment.bundle)) && l.status !== 'rejected' && l.status !== 'expired' && l.status !== 'reverted');
  // a lesson whose bundle's answer was refused whole is asked again, with the reason (C-4)
  for (const l of needing) {
    const refused = answerRefused(l.needsJudgment!.bundle);
    if (refused) l.needsJudgment = { ...l.needsJudgment!, lastRejection: `the whole answer to ${l.needsJudgment!.bundle} was refused: ${refused}`.slice(0, 300) };
  }
  let bundle: ScanResult['bundle'];
  if (needing.length && !opts.noBundle) {
    const b = writeJudgmentBundle(
      needing.map((l) => ({ lesson: l, occurrences: captured.occurrences.filter((o) => o.key === l.key), ledger })),
      { tokenCap: opts.tokenCap, now },
    );
    if (b) {
      bundle = b;
      for (const l of needing.slice(0, b.items)) {
        l.needsJudgment = { ...l.needsJudgment!, bundle: b.id, at };
        touched.set(l.id, l);
      }
    }
  }
  for (const l of touched.values()) saveLesson(l);
  const lessons = listLessons();
  const active = groups.filter(isActive).length;
  instrument({ event: 'learn.scan', ids: { ...(bundle ? { bundle: bundle.id } : {}) }, counts: { events: captured.events, occurrences: captured.occurrences.length, classes: groups.length, active, created: created.length, updated: updated.length, lessons: lessons.length, judgment: bundle?.items ?? 0 } });
  return { events: captured.events, malformed: captured.malformed, occurrences: captured.occurrences.length, classes: groups.length, active, created, updated, lessons, bundle };
}

export interface ProveOutcome {
  lesson: LessonRecord;
  proof: ProofRecord;
  approved: boolean;
  installed: string[];
}

/** Statuses a proof may run on: a lesson the user took back (rejected, expired, reverted) comes back only through the user. */
const PROVABLE: ReadonlySet<LessonRecord['status']> = new Set(['captured', 'proposed', 'proven', 'approved']);

/**
 * Why a proven tier-0 lesson may not land unattended, or null: its check id
 * belongs to another lesson (installed, or claimed first; never, not even
 * for the user), or the user took the same rule back (a tombstone; the
 * user's `--approve` overrides it). A lesson the user brings back (`back`)
 * makes a new claim, so any other lesson's claim stops it.
 */
function landProblem(lesson: LessonRecord, opts: { user: boolean; back?: boolean }): string | null {
  const checkId = lesson.proposal?.check?.id;
  // the user's way to free the id: an approved owner is reverted, a pending one rejected
  const takeBack = (id: string) => `${loadLesson(id)?.status === 'approved' ? '--revert' : '--reject'} ${id}`;
  if (checkId && opts.back) {
    const now = checkOwner(checkId, lesson.id);
    if (now) return `rule id ${checkId} is lesson ${now}'s now; take that lesson back first (harness learn review ${takeBack(now)}), then approve this one`;
  }
  const owner = checkId ? checkOwner(checkId, lesson.id, claimAt(lesson, checkId) ?? undefined) : null;
  if (owner) return `rule id ${checkId} belongs to lesson ${owner}; the user takes one of the two back (harness learn review --reject ${lesson.id}, or ${takeBack(owner)} and then --approve ${lesson.id})`;
  if (opts.user) return null;
  const tomb = tombstoneFor(lesson.proposal);
  return tomb ? tombstoneReason(tomb) : null;
}

/** Tier 0 lands: the learned check (if any) goes into the private ledger, the lesson is approved and journalled. */
function landTier0(lesson: LessonRecord, ledger: Ledger | null, now: Date, by: 'auto' | 'user'): string[] {
  const at = now.toISOString();
  const installed = lesson.proposal?.check ? installLearnedCheck(lesson, lesson.proposal.check, ledger, at) : [];
  lesson.landedAt = at;
  lesson.decided = { at, by, decision: 'approve' };
  lesson.reason = undefined;
  delete lesson.heldReason;
  setStatus(lesson, 'approved', lesson.proposal?.check ? `tier 0${by === 'user' ? ', approved by the user' : ''}: learned check ${lesson.proposal.check.id} written to the private ledger` : 'tier 0: the enforcer already exists; recorded', at);
  if (lesson.proposal?.check) journalCheckAdd(lesson, installed, now, by);
  instrument({ event: 'learn.approve', ids: { lesson: lesson.id, tier: '0', by }, counts: { files: installed.length } });
  return installed;
}

/** `harness learn prove <id>`: run the proof, record it; a proven tier-0 lesson is approved at once. */
export function proveAndRecord(id: string, opts: Omit<ProveOptions, 'occurrences' | 'ledger' | 'checksDir'> & { now?: Date } = {}): ProveOutcome | { error: string } {
  const lesson = loadLesson(id);
  if (!lesson) return { error: `no lesson ${id} (list them with \`harness learn list\`)` };
  if (!PROVABLE.has(lesson.status)) return { error: `lesson ${id} is ${lesson.status}; only the user brings it back (harness learn review --${lesson.status === 'expired' && isProse(lesson) ? 'renew' : 'approve'} ${id})` };
  const now = opts.now ?? new Date();
  const at = now.toISOString();
  const captured = captureAll();
  const ledger = loadDiscoveredLedger();
  const proof = proveLesson(lesson, { ...opts, occurrences: captured.occurrences.filter((o) => o.key === lesson.key), ledger, checksDir: discoverChecksDir(), now });
  lesson.proof = proof;
  lesson.updatedAt = at;
  let approved = false;
  let installed: string[] = [];
  if (proof.result === 'proven') {
    lesson.enforcer = { ...(lesson.enforcer ?? { rung: lesson.proposal!.rung, ref: lesson.proposal!.ref, fires: 0 }), provenOn: at };
    lesson.reason = undefined;
    if (lesson.status !== 'approved') setStatus(lesson, 'proven', `${proof.method}: ${proof.detail}`, at);
    else lesson.history.push({ at, status: lesson.status, note: `re-proven: ${proof.method}` });
    if (lesson.status === 'proven' && lesson.tier === 0) {
      const problem = landProblem(lesson, { user: false });
      if (problem) {
        // proven, not landed: the user decides (harness learn review --approve)
        lesson.heldReason = problem;
        lesson.history.push({ at, status: lesson.status, note: `not installed: ${problem}` });
      } else {
        installed = landTier0(lesson, ledger, now, 'auto');
        approved = true;
      }
    }
  } else {
    lesson.reason = proof.result === 'unprovable' ? `not provable by the harness: ${proof.detail}` : `not proven: ${proof.detail}`;
    lesson.history.push({ at, status: lesson.status, note: `proof ${proof.result} (${proof.method})` });
  }
  saveLesson(lesson);
  instrument({ event: 'learn.prove', ids: { lesson: lesson.id, result: proof.result, method: proof.method } });
  return { lesson, proof, approved, installed };
}

export interface PromotionOutcome {
  lesson: string;
  result: 'promoted' | 'not-proven' | 'held' | 'refused';
  proof?: ProofRecord;
  installed: boolean;
  reason?: string;
  code?: 1 | 4;
}

/**
 * F31: a promoted prose lesson whose code answer was imported (`replacement`).
 * A check id another lesson holds (installed, or claimed first) refuses the
 * answer before anything else; then the code is proven. Either failure
 * drops the answer and asks the judgment pass again, with the prose left in
 * effect. A proven one takes the prose
 * out through the applier (journalled), and only then becomes the lesson's
 * proposal: proven, and at tier 0 installed (unless a tombstone or another
 * lesson's check id holds it for the user).
 */
export async function promoteReplacements(ctx: ApplyContext & Pick<ProveOptions, 'ast' | 'repo'>): Promise<PromotionOutcome[]> {
  const now = ctx.now ?? new Date();
  const at = now.toISOString();
  const out: PromotionOutcome[] = [];
  const pending = listLessons().filter((l) => l.status === 'approved' && l.promote && l.replacement);
  if (!pending.length) return out;
  const captured = captureAll();
  const ledger = loadDiscoveredLedger();
  for (const cur of pending) {
    const repl = cur.replacement!;
    // the code answer is dropped, the prose stays in effect and the judgment pass is asked again
    const askAgain = (why: string, note: string): void => {
      const l = loadLesson(cur.id) ?? cur;
      delete l.replacement;
      l.needsJudgment = { reason: 'a prose lesson whose class came back twice after it landed: it needs a code check now (a rule or a regression test)', rungs: ['lint', 'test'], suggested: 'lint', lastRejection: `the ${repl.plan.rung} enforcer from ${repl.origin.bundle} ${why}`.slice(0, 300) };
      l.updatedAt = at;
      l.history.push({ at, status: l.status, note: `promotion: the ${repl.plan.rung} enforcer ${note}; the prose stays, the judgment pass is asked again` });
      saveLesson(l);
    };
    // another lesson's check id (installed, or claimed first) is never taken: checked before the prose comes out
    const checkId = repl.plan.check?.id;
    const owner = checkId ? checkOwner(checkId, cur.id, repl.at) : null;
    if (owner) {
      const reason = `rule id ${checkId} belongs to lesson ${owner}; pick another slug`;
      askAgain(`was refused: ${reason}`, `was refused (${reason})`);
      out.push({ lesson: cur.id, result: 'refused', installed: false, reason, code: 1 });
      continue;
    }
    const proof = proveLesson({ ...cur, status: 'proposed', proposal: repl.plan }, { ast: ctx.ast, repo: ctx.repo, occurrences: captured.occurrences.filter((o) => o.key === cur.key), ledger, checksDir: discoverChecksDir(), now });
    if (proof.result !== 'proven') {
      askAgain(`did not prove: ${proof.detail}`, `did not prove (${proof.result})`);
      out.push({ lesson: cur.id, result: 'not-proven', proof, installed: false, reason: proof.detail });
      continue;
    }
    const o = await takeProseOut(cur, ctx, `promotion: the ${repl.plan.rung} enforcer is proven`);
    if (o.status !== 'applied') {
      out.push({ lesson: cur.id, result: o.status, proof, installed: false, reason: o.reason, ...(o.status === 'refused' ? { code: o.code } : {}) });
      continue;
    }
    const l = loadLesson(cur.id) ?? o.lesson;
    l.proposal = repl.plan;
    l.enforcer = { rung: repl.plan.rung, ref: repl.plan.ref, fires: 0, provenOn: at };
    l.tier = repl.tier;
    l.tierReason = repl.tierReason;
    l.origin = repl.origin;
    l.proof = proof;
    l.reason = undefined;
    for (const k of ['replacement', 'promote', 'landedAt', 'reviewBy', 'review', 'decided', 'heldReason'] as const) delete l[k];
    setStatus(l, 'proven', `promotion: ${proof.method}: ${proof.detail}`, at);
    let installed = false;
    if (l.tier === 0) {
      const problem = landProblem(l, { user: false });
      if (problem) l.heldReason = problem;
      else {
        landTier0(l, ledger, now, 'auto');
        installed = true;
      }
    }
    saveLesson(l);
    out.push({ lesson: l.id, result: 'promoted', proof, installed });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Review decisions (the user's; the guard blocks `learn review` from agents)
// ---------------------------------------------------------------------------

/** The user's review: setting, agents, workspace, and the applier and measure tests inject (src/learn/apply.ts). */
export type ReviewContext = ApplyContext;

export interface Decision {
  lesson: string;
  action: 'approve' | 'reject' | 'expire' | 'renew' | 'revert';
  ok: boolean;
  message: string;
  /** Exit code contribution: 4 for a rail refusal, 1 for other refusals. */
  code?: 0 | 1 | 4;
  /** The agent plan that wrote the change, when one did. */
  plan?: string | null;
}

export interface ReviewResult {
  decisions: Decision[];
}

/** `understanding:<repoId>/<area>` names an area note (WS3) in `learn review`. */
export const NOTE_PREFIX = 'understanding:';

/** `--revert` and `--renew` of an area note: the understanding module renders the change itself. */
async function decideNote(r: { action: Decision['action']; id: string }): Promise<Decision> {
  const key = r.id.slice(NOTE_PREFIX.length);
  const fn = r.action === 'revert' ? revertUnderstanding : r.action === 'renew' ? renewUnderstanding : undefined;
  if (!fn) return { lesson: r.id, action: r.action, ok: false, message: `an area note takes --revert or --renew, not --${r.action}`, code: 1 };
  const res = await fn(key);
  // the applier's outcome decides: its rail refusal is exit 4 even when the note's record changed (a revert is stored first)
  const code: 0 | 1 | 4 = res.apply?.rail ? 4 : !res.ok || res.apply?.refused || res.apply?.held ? 1 : 0;
  return { lesson: r.id, action: r.action, ok: code === 0, message: res.message, code, ...(res.apply?.planId ? { plan: res.apply.planId } : {}) };
}

/** The decision text of an applier outcome. */
function outcome(o: ChangeOutcome, done: string): { ok: boolean; message: string; code: 0 | 1 | 4; plan?: string | null } {
  if (o.status === 'applied') return { ok: true, message: `${done}${o.plan ? `; written as plan ${o.plan}` : ''}${o.notes.length ? ` (${o.notes.join('; ')})` : ''}`, code: 0, plan: o.plan };
  if (o.status === 'held') return { ok: false, message: `not written yet: ${o.reason}; the lesson stays ${o.lesson.status}`, code: 1 };
  return { ok: false, message: `refused: ${o.reason}`, code: o.code };
}

/**
 * The user's decisions. Approve, expire, renew and revert of prose write the
 * agents' files at once through the agent applier and change the record only
 * once the write happened; a check's expire or revert removes it from the
 * private ledger. Reject, revert and a check's expire leave a tombstone.
 */
export async function decide(requests: Array<{ action: Decision['action']; id: string }>, ctx: ReviewContext): Promise<ReviewResult> {
  const now = ctx.now ?? new Date();
  const at = now.toISOString();
  const decisions: Decision[] = [];
  for (const r of requests) {
    if (r.id.startsWith(NOTE_PREFIX)) {
      decisions.push(await decideNote(r));
      continue;
    }
    const id = r.action === 'approve' || r.action === 'reject' ? r.id : resolveLessonId(r.id) ?? r.id;
    const l = loadLesson(id);
    const d = (ok: boolean, message: string, code: Decision['code'] = ok ? 0 : 1, extra: Partial<Decision> = {}) => decisions.push({ lesson: id, action: r.action, ok, message, code, ...extra });
    if (!l) {
      d(false, 'no such lesson');
      continue;
    }
    if (r.action === 'approve') {
      // what the user took back (a reject, a revert, a check's expiry) comes back only here (C-3); expired prose is renewed
      const back = l.status === 'rejected' || l.status === 'reverted' || (l.status === 'expired' && !isProse(l));
      if (!isPending(l) && !back) {
        d(false, `it is ${l.status}, not pending${l.status === 'expired' ? ` (bring it back with --renew ${l.id})` : ''}`);
        continue;
      }
      if (!l.proposal) {
        d(false, `no enforcer yet: ${l.needsJudgment?.reason ?? 'run harness learn --scan'}`);
        continue;
      }
      const t = tierFor(l.proposal, { setting: ctx.setting });
      if (t.refused) {
        l.reason = t.refused;
        l.history.push({ at, status: l.status, note: 'approval refused: team repository' });
        saveLesson(l);
        d(false, `refused: ${t.refused}`, 4);
        continue;
      }
      if (t.tier === 0) {
        const proven = l.status === 'proven' || (back && l.proof?.result === 'proven');
        const problem = proven || back ? landProblem(l, { user: true, back }) : null;
        if (problem) {
          d(false, `refused: ${problem}`);
          continue;
        }
        if (proven) {
          // proven, and held from landing by a tombstone (or brought back by the user): the user's approval lands it
          clearTombstone(l);
          const files = landTier0(l, loadDiscoveredLedger(), now, 'user');
          saveLesson(l);
          d(true, `approved (tier 0)${files.length ? `; learned check ${l.proposal.check?.id} written to the private ledger` : ''}`);
          continue;
        }
        if (back) {
          // never proven: back in the loop, where the next proof lands it
          clearTombstone(l);
          delete l.decided;
          delete l.heldReason;
          setStatus(l, 'proposed', 'brought back by the user; it lands once proven', at);
          saveLesson(l);
          d(true, `back in the learning loop; it lands once proven (harness learn prove ${l.id})`);
          continue;
        }
        d(false, `prove it first: harness learn prove ${l.id}${l.reason ? ` (${l.reason})` : ''}`);
        continue;
      }
      if (t.tier === 2) {
        l.decided = { at, by: 'user', decision: 'approve' };
        delete l.heldReason;
        clearTombstone(l);
        setStatus(l, 'approved', `tier 2 approved by the user (${t.reason}); the harness writes nothing for it: make the change by hand`, at);
        saveLesson(l);
        d(true, `approved (tier 2: ${t.reason}); the harness writes nothing for it, make the change by hand`);
        continue;
      }
      if (!isProse(l)) {
        // tier 1 code (a test or CI change in the personal repository): recorded; the change is in the repository already
        l.landedAt = at;
        l.decided = { at, by: 'user', decision: 'approve' };
        l.reason = undefined;
        delete l.heldReason;
        clearTombstone(l);
        setStatus(l, 'approved', 'tier 1 approved by the user', at);
        saveLesson(l);
        d(true, `approved (tier 1: ${t.reason})`);
        instrument({ event: 'learn.approve', ids: { lesson: l.id, tier: '1', by: 'user' } });
        continue;
      }
      const o = await approveProse(l, ctx);
      if (o.status === 'refused' && o.code === 1 && /harness-owned lines|learned instruction lines|skill-text lessons|lessons file/.test(o.reason)) {
        l.reason = `line budget: ${o.reason}`;
        l.history.push({ at, status: l.status, note: `approval refused: ${o.reason}` });
        saveLesson(l);
      }
      const x = outcome(o, `approved (tier 1: ${t.reason}); review by ${o.lesson.reviewBy ?? ''}`);
      d(x.ok, x.message, x.code, { plan: x.plan });
      if (o.status === 'applied') instrument({ event: 'learn.approve', ids: { lesson: l.id, tier: '1', by: 'user' } });
      continue;
    }
    if (r.action === 'reject') {
      if (!isPending(l) && l.status !== 'captured') {
        d(false, `it is ${l.status}; use --expire or --revert for an approved lesson`);
        continue;
      }
      l.decided = { at, by: 'user', decision: 'reject' };
      delete l.heldReason;
      setStatus(l, 'rejected', 'rejected by the user', at);
      addTombstone(l, 'reject', at);
      saveLesson(l);
      d(true, 'rejected (the record is kept; the class and its text are not proposed again)');
      instrument({ event: 'learn.reject', ids: { lesson: l.id } });
      continue;
    }
    if (r.action === 'expire') {
      if (l.status !== 'approved') {
        d(false, `it is ${l.status}, not approved`);
        continue;
      }
      const x = outcome(await expireLesson(l, ctx), isProse(l) ? 'expired' : 'expired; its learned check is removed from the private ledger');
      d(x.ok, x.message, x.code, { plan: x.plan });
      continue;
    }
    if (r.action === 'renew') {
      if (!isProse(l) || (l.status !== 'approved' && l.status !== 'expired')) {
        d(false, 'only approved or expired prose lessons carry a review date');
        continue;
      }
      const o = await renewProse(l, ctx);
      const x = outcome(o, `renewed; review by ${o.status === 'applied' ? o.lesson.reviewBy : ''}`);
      d(x.ok, x.message, x.code, { plan: x.plan });
      continue;
    }
    // revert
    const x = outcome(await revertLesson(l, ctx), 'reverted (taken out of effect; the loop does not propose it again)');
    d(x.ok, x.message, x.code, { plan: x.plan });
  }
  return { decisions };
}

/** The ast-grep binary for proofs and imports (null when absent). */
export function astGrep(): AstGrepBinary | null {
  return findAstGrep();
}
