/**
 * The weekly learn digest (D14): the one page the user reads about what the
 * agents changed on their own. `harness learn digest [--since <7d|date>]`
 * prints it and writes ~/.harness/learn/digest-<date>.txt (through the
 * secret redaction):
 *
 *   applied        every change journalled since (what, where, proof or review
 *                  label, provenance, fires, and its revert command)
 *   expiring       prose whose review date falls in the next 14 days (renew)
 *   retire         learned checks that never fired in 182 days (the user's call)
 *   needs you      held items, tier 2, team refusals, proven code
 *   agents' work   bundles still waiting for an agent's answer
 *
 * Readiness (C-8): ~/.harness/learn/digest-state.json `{ at, read }` with the
 * time of the last read. Only `--mark-read`, typed by the user in their own
 * terminal, marks it read (fail closed: a terminal alone may be an agent's
 * pseudo-terminal; the guard denies the flag to agents, and the command
 * refuses it without a terminal or in an agent's shell); any other run gets
 * the page and the clock stays where it was, so
 * `harness status` and the session start keep saying a digest is ready for
 * the user until the user has read it. Ready = something to read, and no read
 * in the last 7 days.
 */
import * as path from 'node:path';
import { harnessHome, userHome } from '../lib/paths';
import { readJsonOr, writeJson, writeTextAtomic } from '../lib/fsx';
import { redactText } from '../lib/redact';
import { instrument } from '../lib/log';
import { listBundles, KINDS, type BundleStatus, type JudgmentKind } from '../judgment';
import { loadPlanRecord } from '../lifecycle/backup';
import { homeRelative } from '../render/model';
import { captureAll } from './capture';
import { gcReport } from './gc';
import { isProse, listApplied, listLessons, userWaitReason, type AppliedRecord, type LessonRecord } from './store';
import { renderingKeptBack } from '../understanding/render';

const DAY = 86_400_000;
export const DIGEST_EVERY_DAYS = 7;
export const EXPIRING_DAYS = 14;
/** A bundle outside the learning loop is offered to the agents for this many days after it was written. */
export const WAITING_DAYS = 14;
/** The learning loop's own kinds: the cycle imports them and their imports release what goes stale. */
const LOOP_KINDS: ReadonlySet<JudgmentKind> = new Set(['learn', 'review', 'retro']);
/** Kinds where a newer bundle replaces an older one (one setup's discovery, one assessment). */
const SUPERSEDED_KINDS: ReadonlySet<JudgmentKind> = new Set(['discover', 'assess']);

/**
 * The bundles still worth an agent's answer: the learning loop's kinds as
 * they are; any other kind only within WAITING_DAYS of being written, and
 * for discover and assess only the newest bundle of the kind (an older one
 * answers a setup that changed since, and its import would refuse it).
 */
export function currentBundles<T extends Pick<BundleStatus, 'id' | 'kind' | 'createdAt'>>(rows: T[], now: Date): T[] {
  const newest = new Map<JudgmentKind, BundleStatus>();
  for (const b of listBundles({ kind: [...SUPERSEDED_KINDS] })) {
    const cur = newest.get(b.kind);
    if (!cur || b.createdAt > cur.createdAt || (b.createdAt === cur.createdAt && b.id > cur.id)) newest.set(b.kind, b);
  }
  return rows.filter((b) => {
    if (LOOP_KINDS.has(b.kind)) return true;
    if (!(now.getTime() - Date.parse(b.createdAt) <= WAITING_DAYS * DAY)) return false;
    return !SUPERSEDED_KINDS.has(b.kind) || newest.get(b.kind)?.id === b.id;
  });
}

export interface DigestState {
  version: 1;
  /** When the last digest was written. */
  at: string;
  /** Whether the user read the last one written. */
  read: boolean;
  /** When the user last read one. */
  readAt?: string;
  file?: string;
}

export function learnDir(): string {
  return path.join(harnessHome(), 'learn');
}

export function digestStatePath(): string {
  return path.join(learnDir(), 'digest-state.json');
}

export function loadDigestState(): DigestState | null {
  const s = readJsonOr<DigestState | null>(digestStatePath(), null);
  return s && s.version === 1 && typeof s.at === 'string' ? s : null;
}

export interface DigestItem {
  /** The applied-change id. */
  id: string;
  lesson: string;
  action: AppliedRecord['action'];
  kind: AppliedRecord['ref']['kind'];
  what: string;
  where: string[];
  at: string;
  by: 'auto' | 'user';
  proof: string;
  review: string;
  provenance: string;
  plan?: string;
  fires?: number;
  /** Still in effect (not reverted, expired or replaced since). */
  inEffect: boolean;
  revert: string;
}

export interface LearnDigest {
  generatedAt: string;
  since: string;
  applied: DigestItem[];
  expiring: Array<{ lesson: string; kind: string; reviewBy: string; daysLeft: number; renew: string }>;
  retire: Array<{ lesson: string; ref: string; landedAt: string; days: number; expire: string }>;
  needYou: Array<{ lesson: string; why: string; command: string }>;
  waitingAgents: Array<{ bundle: string; kind: string; createdAt: string; status: string }>;
}

function provenanceText(r: AppliedRecord): string {
  const p = r.provenance;
  const parts: string[] = [];
  if (p.bundle) parts.push(`bundle ${p.bundle}${p.item ? ` item ${p.item}` : ''}`);
  if (p.session) parts.push(`session ${p.session}`);
  if (p.reviewBundle) parts.push(`review ${p.reviewBundle}`);
  return parts.join(', ') || 'no bundle (proven from the log)';
}

function whereOf(r: AppliedRecord): string[] {
  const files = r.plan ? loadPlanRecord(r.plan)?.files.map((f) => f.path) ?? [] : r.files ?? [];
  return [...new Set(files)].map((f) => homeRelative(f, userHome()));
}

function inEffect(r: AppliedRecord, l: LessonRecord | undefined): boolean {
  if (!l || r.revertedBy) return false;
  if (r.action === 'add' || r.action === 'renew') return l.status === 'approved';
  return false;
}

export function buildLearnDigest(o: { since: Date; now?: Date }): LearnDigest {
  const now = o.now ?? new Date();
  const t = now.getTime();
  const since = o.since.toISOString();
  const lessons = listLessons();
  const byId = new Map(lessons.map((l) => [l.id, l]));
  const applied: DigestItem[] = listApplied()
    .filter((r) => r.at >= since)
    .map((r) => {
      const l = byId.get(r.lesson);
      return {
        id: r.id,
        lesson: r.lesson,
        action: r.action,
        kind: r.ref.kind,
        what: r.what,
        where: whereOf(r),
        at: r.at,
        by: r.by,
        proof: r.proof,
        review: r.review,
        provenance: provenanceText(r),
        ...(r.plan ? { plan: r.plan } : {}),
        ...(r.ref.kind === 'check' && l?.enforcer ? { fires: l.enforcer.fires } : {}),
        inEffect: inEffect(r, l),
        revert: `harness learn review --revert ${r.lesson}`,
      };
    });
  const expiring = lessons
    .filter((l) => l.status === 'approved' && isProse(l) && l.reviewBy)
    .map((l) => ({ l, left: Math.ceil((Date.parse(l.reviewBy!) - t) / DAY) }))
    .filter((x) => x.left >= 0 && x.left <= EXPIRING_DAYS)
    .map((x) => ({ lesson: x.l.id, kind: x.l.proposal!.rung, reviewBy: x.l.reviewBy!, daysLeft: x.left, renew: `harness learn review --renew ${x.l.id}` }));
  const gc = gcReport(lessons, captureAll({ lessons }), now);
  const retire = gc.unfired.map((u) => ({ lesson: u.lesson, ref: u.ref, landedAt: u.landedAt, days: u.days, expire: `harness learn review --expire ${u.lesson}` }));
  const needYou = lessons
    .map((l) => ({ l, why: userWaitReason(l) }))
    .filter((x): x is { l: LessonRecord; why: string } => !!x.why)
    .map((x) => ({ lesson: x.l.id, why: x.why, command: x.l.status === 'approved' ? `harness learn review --revert ${x.l.id}` : `harness learn review --approve ${x.l.id}` }));
  for (const k of renderingKeptBack()) needYou.push({ lesson: homeRelative(k.path, userHome()), why: `area note rendering kept back: ${k.why}`, command: 'harness changes' });
  const waitingAgents = currentBundles(listBundles({ status: 'pending' }), now).map((b) => ({ bundle: b.id, kind: b.kind, createdAt: b.createdAt, status: b.status }));
  return { generatedAt: now.toISOString(), since, applied, expiring, retire, needYou, waitingAgents };
}

const ACTION_WORD: Record<AppliedRecord['action'], string> = { add: 'applied', renew: 'renewed', expire: 'expired', revert: 'reverted' };

export function formatLearnDigest(d: LearnDigest): string {
  const L: string[] = [`Learn digest, ${d.generatedAt.slice(0, 10)} (changes since ${d.since.slice(0, 10)})`, ''];
  L.push(`What the harness applied or took out (${d.applied.length}):`);
  for (const a of d.applied) {
    L.push(`- ${a.kind} ${a.lesson}: ${a.what}`);
    L.push(`    ${ACTION_WORD[a.action]} ${a.at.slice(0, 10)} by ${a.by === 'auto' ? 'the harness' : 'you'}; ${a.proof}; ${a.review}; from ${a.provenance}${a.plan ? `; plan ${a.plan}` : ''}`);
    if (a.where.length) L.push(`    where: ${a.where.join(', ')}`);
    if (a.fires !== undefined) L.push(`    fires since it landed: ${a.fires}`);
    if (a.inEffect) L.push(`    take it out: ${a.revert}`);
  }
  if (!d.applied.length) L.push('- none');
  L.push('', `Prose that expires within ${EXPIRING_DAYS} days unless you renew it (${d.expiring.length}):`);
  for (const e of d.expiring) L.push(`- ${e.lesson} (${e.kind}, review by ${e.reviewBy}, ${e.daysLeft} day(s) left): ${e.renew}`);
  if (!d.expiring.length) L.push('- none');
  L.push('', `Learned checks that never fired in 182 days, candidates to retire (${d.retire.length}):`);
  for (const r of d.retire) L.push(`- ${r.lesson} (${r.ref}, landed ${r.landedAt.slice(0, 10)}, ${r.days} days): keep it if it costs nothing, else ${r.expire}`);
  if (!d.retire.length) L.push('- none');
  L.push('', `Waiting for you (${d.needYou.length}):`);
  for (const n of d.needYou) L.push(`- ${n.lesson}: ${n.why}`);
  if (!d.needYou.length) L.push('- none');
  L.push('', `Bundles waiting for an agent's answer (${d.waitingAgents.length}; the agents answer them at the end of a ticket):`);
  for (const w of d.waitingAgents) L.push(`- ${w.bundle} (${w.kind}, written ${w.createdAt.slice(0, 10)}; then: ${KINDS[w.kind as keyof typeof KINDS]?.importCommand(w.bundle) ?? 'harness judgment list'})`);
  if (!d.waitingAgents.length) L.push('- none');
  L.push(
    '',
    'Every item above is its own change: `harness learn review --revert <lesson>` takes one out (and it is not proposed again), `--renew` keeps prose past its date, `--expire` retires it.',
    '`harness undo` refuses these agent items (it would leave them in effect) and names the learn review command instead; name an install with `harness undo --plan <id>`.',
    '`harness changes` lists every agent-authored item in effect, with where it is and how it stands now.',
  );
  return L.join('\n') + '\n';
}

/** Write the page (secrets redacted) and the state; only the user's read moves the read clock. */
export function writeLearnDigest(d: LearnDigest, o: { read: boolean; now?: Date }): { file: string } {
  const now = o.now ?? new Date();
  const file = path.join(learnDir(), `digest-${now.toISOString().slice(0, 10)}.txt`);
  writeTextAtomic(file, redactText(formatLearnDigest(d)));
  const prev = loadDigestState();
  const state: DigestState = { version: 1, at: now.toISOString(), read: o.read, file, ...(o.read ? { readAt: now.toISOString() } : prev?.readAt ? { readAt: prev.readAt } : {}) };
  writeJson(digestStatePath(), state);
  instrument({ event: 'learn.digest', ids: { read: o.read ? 'user' : 'agent' }, counts: { applied: d.applied.length, expiring: d.expiring.length, retire: d.retire.length, needYou: d.needYou.length, waitingAgents: d.waitingAgents.length } });
  return { file };
}

/**
 * Whether a digest waits for the user (status, the session start, the cycle):
 * something applied since the last read, or something that waits for the
 * user or expires soon, and no read in the last 7 days.
 */
export function digestReady(now: Date = new Date()): { ready: boolean; lastReadAt: string | null; items: number } {
  const st = loadDigestState();
  const lastReadAt = st?.readAt ?? null;
  const t = now.getTime();
  const lessons = listLessons();
  const applied = listApplied().filter((r) => !lastReadAt || r.at > lastReadAt).length;
  const waiting = lessons.filter((l) => !!userWaitReason(l)).length;
  const expiring = lessons.filter((l) => l.status === 'approved' && isProse(l) && l.reviewBy && Date.parse(l.reviewBy) - t <= EXPIRING_DAYS * DAY).length;
  const items = applied + waiting + expiring;
  const fresh = !!lastReadAt && t - Date.parse(lastReadAt) < DIGEST_EVERY_DAYS * DAY;
  return { ready: items > 0 && !fresh, lastReadAt, items };
}

/** The line the agent relays (status, session start, the cycle). */
export const DIGEST_READY_LINE = 'a learn digest is ready for the user: harness learn digest --mark-read';
