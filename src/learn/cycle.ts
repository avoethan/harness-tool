/**
 * `harness learn cycle` (D9, WS4): the learning loop at the end of a ticket,
 * run by the agent, at most two rounds per ticket.
 *
 *   1. import every submitted learn, review and retro answer (the import of a
 *      learn answer asks for the review of the prose it proposed; the import
 *      of a review applies what it accepted), and a 0.13 learn answer the
 *      upgrade caught before its import, for the lessons still waiting for it
 *   2. signals: fetch the review comments of the linked pull requests and
 *      record each as a correction (src/learn/signals.ts); then scan the log
 *      into lessons (the final round writes no judgment bundle)
 *   3. prove a promoted prose lesson's code answer (proven, the prose is taken
 *      out through the applier and the code lands), then every provable
 *      proposal (a proven tier-0 check is installed)
 *   4. apply reviewed tier-1 prose, each item its own plan (src/learn/apply.ts)
 *   5. expire prose past its review date, and expired area notes
 *   6. ask for the review of the prose that needs one (not in the final round)
 *   7. print what landed, expired or is held, the bundles that wait for an
 *      answer, what waits for the user, and what is due (rediscovery, area
 *      notes, a retro, the weekly digest)
 *
 * The bound (C-5, S11): rounds are counted per ticket (the brief `--task`
 * names, else the repository's current task, else the newest brief, else
 * one count per day) in ~/.harness/learn/cycle.json, which agents cannot
 * write; a run is final from round CYCLE_ROUNDS on, and whenever WINDOW_RUNS
 * cycles already ran in the past hour, whatever ticket they named. A final
 * run imports, proves, applies and expires, but writes no new bundle.
 */
import * as path from 'node:path';
import { ALL_AGENTS, type AgentId, type Setting } from '../types';
import { readJsonOr, writeJson } from '../lib/fsx';
import { loadConfig, repoIdFor } from '../lib/config';
import { readEvents } from '../report/collect';
import { nearestRepoRoot } from '../lib/git';
import { instrument } from '../lib/log';
import { getCurrentTask, listBriefs, loadBrief, validId } from '../intake/brief';
import { BUNDLE_ID_RE, KINDS, bundleDir, bundleKind, listBundles, markImported, type JudgmentKind } from '../judgment';
import type { AstGrepBinary } from '../discover/astgrep';
import { rediscoveryLine, rediscoveryStatus } from '../discover/cadence';
import { expireUnderstanding, notesDue, notesDueLines, renderUnderstandingAll } from '../understanding/refresh';
import { promoteReplacements, proveAndRecord, scan } from './index';
import { importLearnJudgment, waitsFor } from './judgment';
import { importRetro, retroDue } from './retro';
import { emitReviewSignals, fetchLinkedReviews, prIndex } from './signals';
import { applyPending, expireDue, reviewedProse, type ApplyContext, type ChangeOutcome } from './apply';
import { refreshStandardsFiles } from '../lifecycle/agent-apply';
import { importReview, needsReview, writeReviewBundles, type ReviewBundleResult } from './review';
import { currentBundles, digestReady, learnDir, DIGEST_READY_LINE } from './digest';
import { inLoop, isProse, listLessons, loadLesson, saveLesson, userWaitReason } from './store';
import { applyGcMarks, gcReport } from './gc';
import { captureAll } from './capture';

export const CYCLE_ROUNDS = 2;
/** At most this many cycles in an hour write bundles (whatever ticket they name). */
export const WINDOW_RUNS = 6;
const HOUR = 3_600_000;
/** Kinds the cycle imports itself; the others have their own import command. */
const CYCLE_KINDS: JudgmentKind[] = ['learn', 'review', 'retro'];

export interface CycleOptions extends ApplyContext {
  task?: string;
  repoPath?: string;
  since?: Date;
  ast?: AstGrepBinary | null;
  /** false: do not fetch review comments (they are still read from what is stored). */
  fetchReviews?: boolean;
}

export interface ImportedBundle {
  id: string;
  kind: JudgmentKind;
  accepted: number;
  rejected: number;
  reasons: Array<{ item: number; lesson?: string; reason: string }>;
  error?: string;
  /** The review bundle the import of a learn answer asked for. */
  review?: ReviewBundleResult | null;
  /** What the import of a review applied, held or refused. */
  applied: ChangeOutcome[];
}

export interface CycleResult {
  /** Prose lessons the gc marks promoted to a code check this run. */
  promotedMarked: string[];
  /** Standards files (always-on blocks, scoped rules) brought up to the current ledger through the applier. */
  refreshed: string[];
  refreshHeld?: string;
  version: 1;
  at: string;
  task: string | null;
  how: 'flag' | 'current' | 'newest' | 'none';
  round: { n: number; max: number; final: boolean; window: boolean };
  imported: ImportedBundle[];
  /** Review comments fetched for the linked pull requests and recorded as corrections. */
  signals: { repos: number; fetched: number; emitted: number; skipped: number; lines: string[] };
  scan: { events: number; occurrences: number; classes: number; created: string[]; updated: string[]; lessons: number; bundle: { id: string; dir: string; items: number } | null };
  proved: Array<{ lesson: string; result: string; method: string; tier: number; approved: boolean }>;
  reviewBundle: ReviewBundleResult | null;
  landed: Array<{ lesson: string; kind: 'check' | 'prose'; rung: string; ref: string; plan: string | null; label?: string; reviewBy?: string }>;
  expired: Array<{ lesson: string; rung: string; reviewBy?: string; plan: string | null }>;
  held: Array<{ lesson: string; reason: string }>;
  refused: Array<{ lesson: string; reason: string; code: 1 | 4 }>;
  /** Prose that needs a review bundle the final round did not write (the next ticket's cycle writes it). */
  deferred: string[];
  waitingBundles: Array<{ id: string; kind: JudgmentKind; status: 'pending' | 'submitted'; prompt: string; createdAt: string; next: string }>;
  waitingUser: Array<{ lesson: string; why: string }>;
  inLoop: number;
  notes: { expired: string[]; refused?: string };
  due: { rediscovery: string | null; notes: string[]; retro: { due: boolean; tickets: number; lastAt: string | null }; digest: { ready: boolean; lastReadAt: string | null } };
  exitCode: 0 | 1 | 4;
}

interface CycleFile {
  version: 1;
  updatedAt: string;
  rounds: Record<string, { count: number; lastAt: string }>;
  runs: Array<{ at: string; task: string | null; round: number; final: boolean; counts: Record<string, number> }>;
}

export function cyclePath(): string {
  return path.join(learnDir(), 'cycle.json');
}

function loadCycleFile(): CycleFile {
  const f = readJsonOr<CycleFile | null>(cyclePath(), null);
  return f && f.version === 1 && f.rounds && Array.isArray(f.runs) ? f : { version: 1, updatedAt: '', rounds: {}, runs: [] };
}

/** D8: the ticket the cycle closes. `--task` must name a brief (exit 2 otherwise). */
export function resolveCycleTask(o: { task?: string; repoPath?: string }): { task: string | null; how: CycleResult['how'] } | { error: string } {
  if (o.task !== undefined) {
    if (!validId(o.task)) return { error: 'learn: --task takes a task id such as t-1a2b3c4d5e or T-007' };
    if (!loadBrief(o.task)) return { error: `learn: --task ${o.task} names no brief (list them with harness intake list)` };
    return { task: o.task, how: 'flag' };
  }
  const root = nearestRepoRoot(o.repoPath ? path.resolve(o.repoPath) : process.cwd());
  const current = root ? getCurrentTask(repoIdFor(root)) : null;
  if (current && loadBrief(current)) return { task: current, how: 'current' };
  // a pasted ticket's brief has no Jira key: the newest brief of any kind is the ticket just worked
  const newest = listBriefs()[0];
  if (newest) return { task: newest.id, how: 'newest' };
  return { task: null, how: 'none' };
}

/**
 * Import one submitted answer by its bundle's kind and stamp the bundle
 * (with the error when the whole result was refused). The cycle and
 * `harness learn --import-judgment` both come here.
 */
export async function importJudgment(id: string, ctx: ApplyContext & { ast?: AstGrepBinary | null; writeReviews: boolean; waitingOnly?: boolean }): Promise<ImportedBundle> {
  const now = ctx.now ?? new Date();
  let kind: JudgmentKind = id.startsWith('rv') ? 'review' : 'learn';
  const b = BUNDLE_ID_RE.test(id) ? readJsonOr<Record<string, unknown> | null>(path.join(bundleDir(id), 'bundle.json'), null) : null;
  if (b) kind = bundleKind(b);
  const out: ImportedBundle = { id, kind, accepted: 0, rejected: 0, reasons: [], applied: [] };
  if (kind === 'learn') {
    const r = importLearnJudgment(id, { ast: ctx.ast ?? null, setting: ctx.setting, now, ...(ctx.waitingOnly ? { waitingOnly: true } : {}) });
    out.accepted = r.accepted.length;
    out.rejected = r.rejected.length;
    out.reasons = r.rejected;
    if (r.error) out.error = r.error;
    else if (ctx.writeReviews) {
      const prose = r.accepted.map((a) => a.lesson).filter((l) => listLessons().some((x) => x.id === l && needsReview(x)));
      if (prose.length) out.review = writeReviewBundles({ ...ctx, only: prose });
    }
  } else if (kind === 'retro') {
    const r = importRetro(id, { ast: ctx.ast ?? null, setting: ctx.setting, now });
    out.accepted = r.accepted.length;
    out.rejected = r.rejected.length;
    out.reasons = r.rejected;
    if (r.error) out.error = r.error;
    else if (ctx.writeReviews) {
      const prose = r.accepted.map((a) => a.lesson).filter((l) => listLessons().some((x) => x.id === l && needsReview(x)));
      if (prose.length) out.review = writeReviewBundles({ ...ctx, only: prose });
    }
  } else if (kind === 'review') {
    const r = await importReview(id, ctx);
    out.accepted = r.accepted.length;
    out.rejected = r.rejected.length;
    out.reasons = r.rejected;
    out.applied = r.applied;
    if (r.error) out.error = r.error;
  } else {
    out.error = `bundle ${id} is a ${kind} bundle; import it with: ${KINDS[kind].importCommand(id)}`;
    return out;
  }
  // the stamp lands only on a bundle the harness wrote (markImported does nothing without one)
  if (BUNDLE_ID_RE.test(id)) markImported(id, { accepted: out.accepted, rejected: out.rejected, ...(out.error ? { error: out.error } : {}) }, now);
  instrument({ event: 'learn.import-judgment', ids: { bundle: id.slice(0, 40), kind }, counts: { accepted: out.accepted, rejected: out.rejected, error: out.error ? 1 : 0 } });
  return out;
}

function collect(outcomes: ChangeOutcome[], r: CycleResult, as: 'landed' | 'expired'): void {
  for (const o of outcomes) {
    const l = o.lesson;
    if (o.status === 'held') r.held.push({ lesson: l.id, reason: o.reason });
    else if (o.status === 'refused') r.refused.push({ lesson: l.id, reason: o.reason, code: o.code });
    else if (as === 'landed') r.landed.push({ lesson: l.id, kind: 'prose', rung: l.proposal?.rung ?? 'none', ref: l.proposal?.ref ?? '', plan: o.plan, label: o.record.review, reviewBy: l.reviewBy });
    else r.expired.push({ lesson: l.id, rung: l.proposal?.rung ?? 'none', reviewBy: o.record.reviewBy, plan: o.plan });
  }
}

export async function runCycle(o: CycleOptions): Promise<CycleResult | { error: string; code: 2 }> {
  const now = o.now ?? new Date();
  const at = now.toISOString();
  const t = resolveCycleTask(o);
  if ('error' in t) return { error: t.error, code: 2 };
  const file = loadCycleFile();
  const key = t.task ?? `none:${at.slice(0, 10)}`;
  const n = (file.rounds[key]?.count ?? 0) + 1;
  const window = file.runs.filter((x) => now.getTime() - Date.parse(x.at) < HOUR).length >= WINDOW_RUNS;
  const final = n >= CYCLE_ROUNDS || window;
  const r: CycleResult = {
    version: 1, at, task: t.task, how: t.how,
    round: { n, max: CYCLE_ROUNDS, final, window },
    imported: [],
    signals: { repos: 0, fetched: 0, emitted: 0, skipped: 0, lines: [] },
    scan: { events: 0, occurrences: 0, classes: 0, created: [], updated: [], lessons: 0, bundle: null },
    proved: [], reviewBundle: null, landed: [], expired: [], held: [], refused: [], deferred: [],
    waitingBundles: [], waitingUser: [], inLoop: 0, notes: { expired: [] },
    promotedMarked: [],
    refreshed: [],
    due: { rediscovery: null, notes: [], retro: { due: false, tickets: 0, lastAt: null }, digest: { ready: false, lastReadAt: null } },
    exitCode: 0,
  };
  const ctx: ApplyContext = { setting: o.setting, agents: o.agents, workspaceRoot: o.workspaceRoot, now, apply: o.apply, autoApply: o.autoApply, measure: o.measure };

  // 1. imports
  for (const b of listBundles({ kind: CYCLE_KINDS, status: 'submitted' })) {
    const imp = await importJudgment(b.id, { ...ctx, ast: o.ast, writeReviews: !final });
    r.imported.push(imp);
    collect(imp.applied, r, 'landed');
  }
  // a 0.13 answer saved but not imported before the upgrade lists as imported (no status.json): the lessons
  // still waiting for it take it, the others are left as they are; the import stamps it, so this happens once
  for (const b of listBundles({ kind: 'learn', status: 'imported' })) {
    if (!b.legacy || !listLessons().some((l) => waitsFor(l, b.id))) continue;
    const imp = await importJudgment(b.id, { ...ctx, ast: o.ast, writeReviews: !final, waitingOnly: true });
    r.imported.push(imp);
    collect(imp.applied, r, 'landed');
  }
  // 2. signals, then the scan
  const links = prIndex();
  const fetched = o.fetchReviews === false ? { repos: 0, fetched: 0, lines: [] } : await fetchLinkedReviews(links);
  const sig = emitReviewSignals({ now, index: links });
  r.signals = { repos: fetched.repos, fetched: fetched.fetched, emitted: sig.emitted, skipped: sig.skipped, lines: fetched.lines };
  // the gc marks before the scan: a prose lesson whose class came back twice is marked for a code check,
  // so the scan asks the judgment pass for the code answer (nothing else in the hands-off loop ran gc)
  const marks = applyGcMarks(gcReport(listLessons(), captureAll({ lessons: listLessons() }), now), { load: loadLesson, save: saveLesson });
  r.promotedMarked = marks.promoted;
  const s = scan({ since: o.since, setting: o.setting, noBundle: final, now });
  r.scan = { events: s.events, occurrences: s.occurrences, classes: s.classes, created: s.created, updated: s.updated, lessons: s.lessons.length, bundle: s.bundle ?? null };
  // 3. promotions first (a proven code enforcer replaces its prose, the prose taken out through the applier),
  //    then prove what can be proved (once per proposal: a failed proof waits for a new answer or the user)
  for (const p of await promoteReplacements({ ...ctx, ast: o.ast, ...(o.repoPath ? { repo: path.resolve(o.repoPath) } : {}) })) {
    const l = loadLesson(p.lesson);
    if (p.proof) r.proved.push({ lesson: p.lesson, result: p.proof.result, method: p.proof.method, tier: l?.tier ?? 1, approved: p.installed });
    if (p.installed) r.landed.push({ lesson: p.lesson, kind: 'check', rung: l?.proposal?.rung ?? 'lint', ref: l?.proposal?.ref ?? '', plan: null });
    if (p.result === 'held') r.held.push({ lesson: p.lesson, reason: p.reason ?? '' });
    if (p.result === 'refused') r.refused.push({ lesson: p.lesson, reason: p.reason ?? '', code: p.code ?? 1 });
  }
  for (const l of listLessons()) {
    if (l.status !== 'proposed' || !l.proposal || l.proposal.source === 'rail' || isProse(l)) continue;
    if (l.proof && Date.parse(l.proof.at) >= Date.parse(l.updatedAt)) continue;
    const p = proveAndRecord(l.id, { ast: o.ast, ...(o.repoPath ? { repo: path.resolve(o.repoPath) } : {}), now });
    if ('error' in p) continue;
    r.proved.push({ lesson: l.id, result: p.proof.result, method: p.proof.method, tier: p.lesson.tier, approved: p.approved });
    if (p.approved) r.landed.push({ lesson: l.id, kind: 'check', rung: p.lesson.proposal?.rung ?? 'lint', ref: p.lesson.proposal?.ref ?? '', plan: null });
  }
  // 4. reviewed prose not tried by an import above (each item is tried, and counted, once a run), 5. expiry (S2)
  const tried = new Set(r.imported.flatMap((i) => i.applied.map((o) => o.lesson.id)));
  // the standards files first: a rediscovery (after every ticket) changed the ledger the always-on blocks and
  // scoped rules render from; landing that difference here keeps the items below from being held for self-update
  if (ctx.workspaceRoot) {
    try {
      const fresh = await refreshStandardsFiles({ setting: ctx.setting, agents: ctx.agents, workspaceRoot: ctx.workspaceRoot, ...(ctx.setting === 'personal' ? { repoRoot: ctx.workspaceRoot } : {}), provenance: { item: 'standards refresh (the ledger after a rediscovery)' }, now });
      r.refreshed = fresh.written;
      if (fresh.held) r.refreshHeld = fresh.held;
    } catch (e) {
      r.refreshHeld = (e as Error).message.slice(0, 200);
    }
  }
  collect(await applyPending({ ...ctx, only: listLessons().filter((l) => reviewedProse(l) && !tried.has(l.id)).map((l) => l.id) }), r, 'landed');
  collect(await expireDue(ctx), r, 'expired');
  const due = notesDue({ now });
  const gone = due.filter((d) => d.reason === 'expired');
  for (const d of gone) if (expireUnderstanding(`${d.repoId}/${d.area}`, { now }).ok) r.notes.expired.push(`${d.repoName}/${d.folder}`);
  if (r.notes.expired.length) {
    const ru = await renderUnderstandingAll();
    if (ru.refused) {
      r.notes.refused = ru.refused;
      r.refused.push({ lesson: 'area notes', reason: ru.refused, code: ru.rail ? 4 : 1 });
    }
  }
  // 6. the review bundle
  const waitingReview = listLessons().filter(needsReview).map((l) => l.id);
  if (!final) r.reviewBundle = writeReviewBundles(ctx);
  else r.deferred = waitingReview;

  // 7. what waits, what is due
  for (const b of currentBundles(listBundles(), now)) {
    if (b.status === 'imported' || (b.status === 'submitted' && CYCLE_KINDS.includes(b.kind))) continue;
    r.waitingBundles.push({ id: b.id, kind: b.kind, status: b.status, prompt: path.join(b.dir, 'prompt.md'), createdAt: b.createdAt, next: b.status === 'pending' ? `harness judgment submit ${b.id} --from <file>` : KINDS[b.kind].importCommand(b.id, o.workspaceRoot ?? undefined) });
  }
  const lessons = listLessons();
  for (const l of lessons) {
    const why = userWaitReason(l);
    if (why) r.waitingUser.push({ lesson: l.id, why });
  }
  r.inLoop = lessons.filter(inLoop).length;
  r.due.rediscovery = rediscoveryLine(rediscoveryStatus({ now, config: loadConfig(), events: readEvents().events }));
  r.due.notes = notesDueLines(due.filter((d) => d.reason !== 'expired'));
  r.due.retro = retroDue(now);
  const dg = digestReady(now);
  r.due.digest = { ready: dg.ready, lastReadAt: dg.lastReadAt };

  if (r.refused.some((x) => x.code === 4)) r.exitCode = 4;
  else if (r.imported.some((x) => x.error) || r.refused.length) r.exitCode = 1;

  // record the round
  file.rounds[key] = { count: n, lastAt: at };
  const counts = { imported: r.imported.length, proved: r.proved.length, landed: r.landed.length, expired: r.expired.length, held: r.held.length, waitingBundles: r.waitingBundles.length, waitingUser: r.waitingUser.length };
  file.runs = [...file.runs, { at, task: t.task, round: n, final, counts }].slice(-50);
  file.updatedAt = at;
  writeJson(cyclePath(), file);
  instrument({ event: 'learn.cycle', ...(t.task ? { task: t.task } : {}), ids: { round: String(n), final: final ? 'yes' : 'no' }, counts: { ...counts, signals: r.signals.emitted } });
  return r;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The cycle's text output (sections in a fixed order; an empty one says none). */
export function formatCycle(r: CycleResult): string {
  const L: string[] = [];
  L.push(r.task ? `Learn cycle for ${r.task} (round ${r.round.n} of ${r.round.max})` : `Learn cycle (no current task; round ${r.round.n} of ${r.round.max} today)`);
  L.push(`Imported: ${plural(r.imported.length, 'answer')}`);
  for (const i of r.imported) {
    L.push(`- ${i.id} (${i.kind}): ${i.accepted} accepted, ${i.rejected} rejected${i.error ? `; error: ${i.error}` : ''}`);
    for (const x of i.reasons) L.push(`  - item ${x.item}${x.lesson ? ` (${x.lesson})` : ''}: ${x.reason}`);
  }
  L.push(...r.signals.lines);
  L.push(`Signals: ${plural(r.signals.emitted, 'review comment')} recorded as corrections${r.signals.skipped ? `; ${r.signals.skipped} not a correction` : ''}`);
  L.push(`Scan: ${r.scan.events} events, ${r.scan.occurrences} occurrences, ${r.scan.classes} classes; lessons ${r.scan.created.length} new, ${r.scan.updated.length} updated, ${r.scan.lessons} in all`);
  L.push(`Proved: ${r.proved.length}`);
  for (const p of r.proved) L.push(`- ${p.lesson}: ${p.result} (${p.method}), tier ${p.tier}${p.approved ? '; approved and installed' : ''}`);
  L.push(`Landed: ${r.landed.length}${r.landed.length ? ' (applied by the harness, each its own change; the user can take one out with harness learn review --revert <id>)' : ''}`);
  for (const x of r.landed) L.push(`- ${x.lesson}: ${x.kind === 'check' ? `check ${x.ref} (live at the gate and the edit hook)` : `${x.rung}${x.plan ? ` (plan ${x.plan}` : ' ('}${x.label ? `${x.plan ? '; ' : ''}${x.label}` : ''}${x.reviewBy ? `; review by ${x.reviewBy}` : ''})`}`);
  L.push(`Expired: ${r.expired.length + r.notes.expired.length}`);
  for (const x of r.expired) L.push(`- ${x.lesson}: ${x.rung} past its review date ${x.reviewBy ?? ''}${x.plan ? ` (removed in plan ${x.plan})` : ''}`);
  for (const x of r.notes.expired) L.push(`- area note ${x} (expired)`);
  L.push(`Not applied: ${r.held.length + r.refused.length}`);
  for (const x of r.held) L.push(`- ${x.lesson}: held: ${x.reason}`);
  for (const x of r.refused) L.push(`- ${x.lesson}: ${x.code === 4 ? 'refused by a rail (this must not happen; the user runs harness doctor)' : 'refused'}: ${x.reason}`);
  if (r.reviewBundle) L.push(`Review asked for: ${r.reviewBundle.id} (${plural(r.reviewBundle.items, 'item')}); answer it in a fresh subagent or session`);
  for (const i of r.imported) if (i.review) L.push(`Review asked for: ${i.review.id} (${plural(i.review.items, 'item')}, from ${i.id}); answer it in a fresh subagent or session`);
  if (r.deferred.length) L.push(`Deferred to the next cycle: ${r.deferred.length} prose lesson(s) wait for a review bundle (${r.deferred.join(', ')})`);
  L.push(`Waiting for an answer: ${r.waitingBundles.length}${r.waitingBundles.length ? ' (read prompt.md, write the answer as one JSON file outside every repository, harness judgment submit <id> --from <file>, then the import command; answer a review bundle in a fresh subagent or session)' : ''}`);
  for (const b of r.waitingBundles) L.push(`- ${b.id}  ${b.kind}  ${b.status === 'pending' ? b.prompt : `submitted; import: ${b.next}`}`);
  L.push(`Waiting for the user: ${r.waitingUser.length}${r.inLoop ? `; ${r.inLoop} in the learning loop (the next cycle handles them)` : ''}`);
  for (const w of r.waitingUser) L.push(`- ${w.lesson}: ${w.why}`);
  if (r.refreshed.length) L.push(`Standards files refreshed from the ledger: ${r.refreshed.length} file(s)`);
  if (r.refreshHeld) L.push(`Standards files not refreshed: ${r.refreshHeld}`);
  if (r.due.rediscovery) L.push(r.due.rediscovery);
  if (r.due.notes.length) L.push(`Notes due: ${r.due.notes.length}`, ...r.due.notes.map((x) => `- ${x}`));
  if (r.due.retro.due) L.push(`Retro due: ${plural(r.due.retro.tickets, 'ticket')} reached the gate in the last 14 days and no retro this week. Run: harness learn retro`);
  if (r.due.digest.ready) L.push(`Weekly digest: ${DIGEST_READY_LINE} (last read ${r.due.digest.lastReadAt?.slice(0, 10) ?? 'never'}); tell the user, do not act on it`);
  if (r.round.final) L.push(r.round.window ? `Learn cycle: ${WINDOW_RUNS} cycles ran in the past hour; this run wrote no new bundle. Stop here.` : `Round ${r.round.n} of ${r.round.max}: stop here. What still waits is for the next ticket or for the user.`);
  return L.join('\n') + '\n';
}

/** Re-exported for the command: the configured setting, agents, workspace and the autoApply switch. */
export function cycleSettings(): { setting: Setting; agents: AgentId[]; workspaceRoot: string | null; autoApply: boolean } {
  const cfg = loadConfig();
  return { setting: cfg?.setting ?? 'team', agents: (cfg?.agents?.length ? cfg.agents : ALL_AGENTS) as AgentId[], workspaceRoot: cfg?.workspaceRoot ?? null, autoApply: cfg?.learn?.autoApply !== false };
}
