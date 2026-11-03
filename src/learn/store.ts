/**
 * Lesson records: one JSON file per mistake class at
 * ~/.harness/lessons/<id>.json, a superset of `Lesson` (src/types.ts).
 *
 * Records are raw and append-only in spirit (R-32): a re-scan adds source
 * event ids and counts, every status change appends to `history`, and
 * nothing ever rewrites a record into a summary or deletes it (gc only lists).
 * A record holds ids, counts, rule ids, file paths and the enforcer the
 * harness or the judgment pass proposed; never the text of a conversation.
 *
 * Every change that put a lesson into the agents' files or took it out is
 * journalled in ~/.harness/learn/applied/<id>.json (an index: what, which
 * plan, proof or review label, provenance); `harness changes` and the weekly
 * digest read it.
 *
 * Tombstones (~/.harness/learn/tombstones.json) remember what the user took
 * back (a revert, a rejection, an expired check) by the hash of its
 * normalised text or rule, so the same line or rule cannot come back through
 * a new lesson unattended.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EnforcerRung, Lesson } from '../types';
import { harnessHome } from '../lib/paths';
import { readJsonOr, writeJson } from '../lib/fsx';
import { sha256, stableStringify } from '../lib/hash';
import { redactText } from '../lib/redact';
import { stripHiddenUnicode } from '../lib/unicode';
import { isLessonId, type ClassKind } from './classes';
import { TEAM_REFUSAL } from './tiers';

export type LessonStatus = Lesson['status'];

export type ProofMethod = 'ast-grep-test' | 'regex-fixture' | 'eslint-fixture' | 'regression' | 'gate-event' | 'prose' | 'none';

export interface ProofRecord {
  at: string;
  /** proven: the enforcer fails on the mistake; unprovable: prose the harness cannot test. */
  result: 'proven' | 'not-proven' | 'error' | 'unprovable';
  method: ProofMethod;
  detail: string;
  /** Where the mistake sample came from. */
  fixtureSource?: FixtureSource;
  counts?: Record<string, number>;
}

export type FixtureSource = 'probe-library' | 'judgment' | 'user' | 'gate-event' | 'commits';

/** A learned check for the private ledger (tier 0). */
export interface LearnedCheck {
  /** Ledger record id the check runs as (same id as the record it promotes, or `<family>.learned-<slug>`). */
  id: string;
  family: string;
  statement: string;
  fixText: string;
  /** The ledger record this check promotes from warn to block (same id), if any. */
  overrides?: string;
  /** Runner engine (src/discover/checks.ts). */
  engine: 'ast-grep' | 'regex' | 'eslint' | 'builtin' | 'subjects';
  /** The check spec body (rules, patterns, builtin data, eslint rule), copied into the spec file. */
  spec: Record<string, unknown>;
  scope: { repos: string[]; paths?: string[] };
}

/** What the harness (or the judgment pass) proposes to enforce a lesson with. */
export interface EnforcerPlan {
  rung: EnforcerRung;
  /** ledger:<id> | learned/<lesson>.json | gate:<step> | test:<repo>:<file> | instruction | skill | rail */
  ref: string;
  /** Why this rung and not a higher one, in plain words. */
  why: string;
  /** An enforcer already in place: the lesson records and proves it, nothing is written. */
  existing: boolean;
  source: 'ledger' | 'gate-step' | 'judgment' | 'rail';
  check?: LearnedCheck;
  fixtures?: { valid: string[]; invalid: string[]; source: FixtureSource; ext?: string };
  test?: { repo: string; files: string[]; preFix: string; fix: string };
  /** Instruction line (a negative constraint) or skill text. */
  text?: string;
}

export interface LessonRecord extends Lesson {
  version: 1;
  /** Class key (src/learn/classes.ts). */
  key: string;
  kind: ClassKind;
  /** Plain words built from the key only. */
  description: string;
  touchedRail: boolean;
  /** Repo ids seen in the occurrences. */
  repos: string[];
  /** Occurrences by event name. */
  counts: Record<string, number>;
  /** Follow-up failures inside a task already counted (gate attempts), and reverts after a red landing. */
  followUps: number;
  capturedAt: string;
  updatedAt: string;
  proposal?: EnforcerPlan;
  tierReason?: string;
  needsJudgment?: {
    reason: string;
    rungs?: EnforcerRung[];
    suggested?: EnforcerRung;
    bundle?: string;
    at?: string;
    /** The second-agent reviewer's `why` when it sent the proposal back for a revision (the next bundle carries it). */
    lastReview?: string;
    /** Why the last answer for this lesson was rejected at import (the next bundle carries it). */
    lastRejection?: string;
  };
  proof?: ProofRecord;
  /** Why the lesson stays where it is (not proven, refused, waiting for judgment). */
  reason?: string;
  /** When the enforcer landed (tier 0 install, or the review approval that produced a plan). */
  landedAt?: string;
  decided?: { at: string; by: 'auto' | 'user'; decision: 'approve' | 'reject' | 'expire' | 'renew' | 'revert' };
  /** The plan that last wrote the lesson into the agents' files (an `a-` plan from the agent applier). */
  plan?: string;
  /** Which judgment answer proposed the current proposal: the bundle, its item number and the submitting session. */
  origin?: { bundle: string; item: number; session?: string; at?: string };
  /** How many times a second-agent review sent this lesson back for a revision (the second one holds it for the user). */
  revisions?: number;
  /** Applied-change records (~/.harness/learn/applied/<id>.json) for this lesson, oldest first. */
  applied?: string[];
  /** Set by gc: a prose lesson whose class came back twice after it landed needs a code check. */
  promote?: { at: string; repeats: number };
  /**
   * A promoted prose lesson's code enforcer from a judgment answer. The prose
   * stays in effect (and in the record) until the cycle proved the code and
   * the applier took the prose out; only then does it become the proposal.
   */
  replacement?: { plan: EnforcerPlan; tier: Lesson['tier']; tierReason?: string; origin: NonNullable<LessonRecord['origin']>; at: string };
  /** Other class keys that count as this lesson (a learned rule id firing at the gate). */
  aliases?: string[];
  history: Array<{ at: string; status: LessonStatus; note: string }>;
}

export function lessonsDir(): string {
  return path.join(harnessHome(), 'lessons');
}

export function lessonPath(id: string): string {
  if (!isLessonId(id)) throw new Error(`bad lesson id '${id}'`);
  return path.join(lessonsDir(), `${id}.json`);
}

export function loadLesson(id: string): LessonRecord | null {
  if (!isLessonId(id)) return null;
  const r = readJsonOr<LessonRecord | null>(lessonPath(id), null);
  return r && r.version === 1 && r.id === id ? r : null;
}

export function saveLesson(rec: LessonRecord): string {
  const p = lessonPath(rec.id);
  writeJson(p, rec);
  return p;
}

export function listLessons(dir = lessonsDir()): LessonRecord[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: LessonRecord[] = [];
  for (const n of names.sort()) {
    const id = n.slice(0, -'.json'.length);
    if (!isLessonId(id)) continue;
    const r = readJsonOr<LessonRecord | null>(path.join(dir, n), null);
    if (r && r.version === 1 && r.id === id) out.push(r);
  }
  return out;
}

/** A prose lesson the renderer writes: an instruction line in the always-on file, or skill text. */
export interface ProseLine {
  id: string;
  rung: 'instruction' | 'skill';
  text: string;
  reviewBy?: string;
  /** Hunk provenance for the line (D2): `lesson <id>; bundle <b> item <n>; session <sid|unknown>; <review label>`. */
  provenance?: string;
}

/** The review label a landed prose lesson carries (D3), or the user's. */
export function reviewLabelOf(r: Pick<LessonRecord, 'review' | 'decided'>): string {
  return r.review?.verdict === 'accept' && r.review.label ? r.review.label : r.decided?.by === 'user' ? 'reviewed by the user' : 'reviewer session unknown';
}

/** Hunk provenance of a prose line (D2): `lesson <id>; bundle <b> item <n>; session <sid|unknown>; <review label>`. */
export function proseProvenance(r: Pick<LessonRecord, 'id' | 'origin' | 'review' | 'decided'>): string {
  const parts = [`lesson ${r.id}`];
  if (r.origin) parts.push(`bundle ${r.origin.bundle} item ${r.origin.item}`, `session ${r.origin.session ?? 'unknown'}`);
  parts.push(reviewLabelOf(r));
  return parts.join('; ');
}

/** The prose line a lesson renders as, or null when it is not approved prose. */
export function proseLineOf(r: LessonRecord): ProseLine | null {
  const p = r.proposal;
  if (r.status !== 'approved' || !p || (p.rung !== 'instruction' && p.rung !== 'skill') || typeof p.text !== 'string' || !p.text.trim()) return null;
  return { id: r.id, rung: p.rung, text: p.text.trim(), reviewBy: r.reviewBy, provenance: proseProvenance(r) };
}

/** The prose lines of these records, in record order (the order `listLessons` returns). */
export function proseFrom(records: LessonRecord[]): ProseLine[] {
  return records.map(proseLineOf).filter((x): x is ProseLine => !!x);
}

/**
 * Approved prose lessons for the renderer (src/render/propose.ts reads them
 * from `<harnessHome>/lessons`). A lesson past its review date stays until
 * the learning cycle expires it (or the user renews it).
 */
export function approvedProse(harnessHomeDir: string): ProseLine[] {
  return proseFrom(listLessons(path.join(harnessHomeDir, 'lessons')));
}

/** C-4: what a second-agent review read, as a hash of the proposal's rung and text (the review is bound to it). */
export function reviewHash(p: Pick<EnforcerPlan, 'rung' | 'text'> | undefined): string {
  return sha256(`${p?.rung ?? ''}\n${(p?.text ?? '').trim()}`);
}

/** Change the status and append the change to the history (the record is never rewritten as a summary). */
export function setStatus(rec: LessonRecord, status: LessonStatus, note: string, at = new Date().toISOString()): void {
  rec.status = status;
  rec.updatedAt = at;
  rec.history.push({ at, status, note: note.slice(0, 300) });
}

/** Lessons waiting for a decision in `harness learn review`. */
export function isPending(rec: LessonRecord): boolean {
  return rec.status === 'proposed' || rec.status === 'proven';
}

/**
 * Why a lesson waits for the user (C-9), or null when the learning cycle
 * handles it (or nothing waits): held items, tier 2, team refusals, budget
 * refusals, proven tier-1 code, and code whose proof failed. Everything else
 * that is still pending is in the learning loop.
 */
export function userWaitReason(l: LessonRecord): string | null {
  if (l.heldReason) return l.heldReason;
  if (l.status !== 'captured' && l.status !== 'proposed' && l.status !== 'proven') return null;
  if (l.reason === TEAM_REFUSAL) return `${TEAM_REFUSAL}; or reject it (harness learn review --reject ${l.id})`;
  if (l.proposal && l.tier === 2) return `tier 2 (${l.tierReason ?? 'never automatic'}): approve or reject it (harness learn review)`;
  if (l.reason?.startsWith('line budget:')) return l.reason;
  if (l.status === 'proven' && l.tier === 1 && !isProse(l)) return `proven; ${l.tierReason ?? 'a change in the repository'} is the user's to approve (harness learn review --approve ${l.id})`;
  if (l.status === 'proposed' && l.proposal?.source === 'judgment' && !isProse(l) && (l.proof?.result === 'not-proven' || l.proof?.result === 'error')) return `${l.reason ?? 'not proven'}; reject it or prove it with a sample (harness learn prove ${l.id} --fixture <file>)`;
  return null;
}

/** A lesson the learning cycle is still working on (pending, nothing waits for the user). */
export function inLoop(l: LessonRecord): boolean {
  if (/: not a lesson \(/.test(l.reason ?? '') && !l.proposal) return false; // judged a one-off: nothing touches it again unless the user rejects it
  return (l.status === 'captured' || l.status === 'proposed' || l.status === 'proven') && !userWaitReason(l);
}

/** Prose lessons: skill text and instruction lines (they expire). */
export function isProse(rec: Pick<LessonRecord, 'proposal'>): boolean {
  return rec.proposal?.rung === 'skill' || rec.proposal?.rung === 'instruction';
}

// ---------------------------------------------------------------------------
// the applied-change journal (~/.harness/learn/applied/)
// ---------------------------------------------------------------------------

export type AppliedAction = 'add' | 'expire' | 'revert' | 'renew';

export interface AppliedRecord {
  version: 1;
  /** `ap-<YYYYMMDD-HHMMSS>-<4hex>`. */
  id: string;
  /** Order of the journal (changes in the same cycle share their time). */
  seq: number;
  at: string;
  action: AppliedAction;
  ref: { kind: 'check' | 'instruction' | 'skill'; id: string; check?: string };
  lesson: string;
  /** One line, escaped and clipped: the text or the check statement. */
  what: string;
  tier: 0 | 1;
  /** `proven: <method>` for a check, `unproven, labelled` for prose. */
  proof: string;
  /** The review label (D3), `reviewed by the user`, or `not required (proven check)`. */
  review: string;
  by: 'auto' | 'user';
  provenance: { bundle?: string; item?: number; session?: string; reviewBundle?: string; reviewerSession?: string };
  /** The agent plan that wrote it (prose); absent for a check. */
  plan?: string;
  /** A check's files (written or removed); prose files live in the plan record. */
  files?: string[];
  reviewBy?: string;
  previousReviewBy?: string;
  revertOf?: string;
  revertedBy?: string;
}

export function appliedDir(): string {
  return path.join(harnessHome(), 'learn', 'applied');
}

const APPLIED_ID_RE = /^ap-\d{8}-\d{6}-[0-9a-f]{4}$/;

export function newAppliedId(now: Date): string {
  const s = now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  return `ap-${s}-${sha256(String(now.getTime()) + process.pid + Math.random()).slice(0, 4)}`;
}

export function saveApplied(r: AppliedRecord): string {
  const p = path.join(appliedDir(), `${r.id}.json`);
  writeJson(p, r);
  return p;
}

export function loadApplied(id: string): AppliedRecord | null {
  if (!APPLIED_ID_RE.test(id)) return null;
  const r = readJsonOr<AppliedRecord | null>(path.join(appliedDir(), `${id}.json`), null);
  return r && r.version === 1 && r.id === id ? r : null;
}

/** Every journalled change, oldest first. */
export function listApplied(): AppliedRecord[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(appliedDir()).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: AppliedRecord[] = [];
  for (const n of names) {
    const r = loadApplied(n.slice(0, -'.json'.length));
    if (r) out.push(r);
  }
  return out.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/** Journal one change of a lesson and link it from the record (the caller saves the lesson). */
export function journal(l: LessonRecord, rec: Omit<AppliedRecord, 'version' | 'id' | 'seq' | 'lesson' | 'ref' | 'what'>, now: Date): AppliedRecord {
  const p = l.proposal;
  const seq = listApplied().reduce((m, r) => Math.max(m, r.seq ?? 0), 0) + 1;
  const kind: AppliedRecord['ref']['kind'] = p?.rung === 'instruction' || p?.rung === 'skill' ? p.rung : 'check';
  const full: AppliedRecord = {
    version: 1,
    id: newAppliedId(now),
    seq,
    lesson: l.id,
    ref: { kind, id: l.id, ...(p?.check ? { check: p.check.id } : {}) },
    what: redactText(stripHiddenUnicode(String(p?.text ?? p?.check?.statement ?? l.description))).replace(/[\r\n\t]+/g, ' ').slice(0, 120),
    ...rec,
  };
  // two changes in the same second get distinct ids
  while (fs.existsSync(path.join(appliedDir(), `${full.id}.json`))) full.id = newAppliedId(new Date(now.getTime() + Math.floor(Math.random() * 1000)));
  saveApplied(full);
  l.applied = [...(l.applied ?? []), full.id];
  return full;
}

// ---------------------------------------------------------------------------
// Tombstones: what the user took back stays out
// ---------------------------------------------------------------------------

export interface Tombstone {
  kind: 'prose' | 'check';
  /** sha256 of the normalised text (prose) or of the rule (check). */
  hash: string;
  /** The lesson the user took back. */
  id: string;
  at: string;
  by: 'revert' | 'reject' | 'expire';
  /** Prose: the normalised text (it passed the import's secret and injection checks), so a reworded line matches too. */
  text?: string;
}

export function tombstonesPath(): string {
  return path.join(harnessHome(), 'learn', 'tombstones.json');
}

/** Lower case, punctuation folded to spaces, one space between words. */
export function normaliseText(t: string): string {
  return t.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * WS5's duplicate rule: two texts say the same when their normalised forms
 * are equal, or both have six words or more and share at least 80% of their
 * word sets (Jaccard). Returns the id of the first `others` entry it repeats.
 */
export function duplicateOf(text: string, others: Array<{ id: string; text: string }>): string | null {
  const a = normaliseText(text);
  const wa = new Set(a.split(' ').filter(Boolean));
  for (const o of others) {
    const b = normaliseText(o.text);
    if (!b) continue;
    if (a === b) return o.id;
    const wb = new Set(b.split(' ').filter(Boolean));
    if (wa.size < 6 || wb.size < 6) continue;
    let both = 0;
    for (const w of wa) if (wb.has(w)) both++;
    if (both / (wa.size + wb.size - both) >= 0.8) return o.id;
  }
  return null;
}

/** The prose in effect (approved lessons) other than `except`, for the duplicate rule. */
export function proseInEffect(except?: string): Array<{ id: string; text: string }> {
  return listLessons()
    .filter((l) => l.id !== except && l.status === 'approved' && isProse(l) && typeof l.proposal?.text === 'string')
    .map((l) => ({ id: l.id, text: l.proposal!.text! }));
}

/** The tombstone hash of a lesson's proposal: its normalised text, or its rule (pattern or ast-grep rule). */
export function tombstoneHash(p: EnforcerPlan | undefined): { kind: Tombstone['kind']; hash: string } | null {
  if (!p) return null;
  if ((p.rung === 'instruction' || p.rung === 'skill') && typeof p.text === 'string' && p.text.trim()) return { kind: 'prose', hash: sha256(normaliseText(p.text)) };
  if (p.check) {
    const spec = p.check.spec as { violate?: unknown; rules?: Array<{ rule?: unknown }> };
    const rule = spec.violate ?? (Array.isArray(spec.rules) ? spec.rules.map((r) => r?.rule) : spec);
    return { kind: 'check', hash: sha256(`${p.check.engine}\n${stableStringify(rule)}`) };
  }
  return null;
}

export function loadTombstones(): Tombstone[] {
  const j = readJsonOr<{ version?: number; entries?: unknown } | null>(tombstonesPath(), null);
  return j && j.version === 1 && Array.isArray(j.entries) ? (j.entries as Tombstone[]).filter((e) => e && typeof e.hash === 'string' && typeof e.id === 'string') : [];
}

/** Record that the user took this lesson's content back (no-op without a proposal). */
export function addTombstone(rec: Pick<LessonRecord, 'id' | 'proposal'>, by: Tombstone['by'], at = new Date().toISOString()): void {
  const h = tombstoneHash(rec.proposal);
  if (!h) return;
  const all = loadTombstones().filter((e) => !(e.hash === h.hash && e.kind === h.kind));
  const text = h.kind === 'prose' ? normaliseText(rec.proposal!.text!) : undefined;
  all.push({ ...h, id: rec.id, at, by, ...(text ? { text } : {}) });
  writeJson(tombstonesPath(), { version: 1, entries: all });
}

/** The user brought it back (`--approve`): forget its tombstone. */
export function clearTombstone(rec: Pick<LessonRecord, 'proposal'>): void {
  const h = tombstoneHash(rec.proposal);
  if (!h) return;
  const all = loadTombstones();
  const rest = all.filter((e) => !(e.hash === h.hash && e.kind === h.kind));
  if (rest.length !== all.length) writeJson(tombstonesPath(), { version: 1, entries: rest });
}

/**
 * The tombstone a proposal matches, or null: the same normalised text or
 * rule, or prose that repeats a tombstoned line by the duplicate rule
 * (`duplicateOf`: one word changed is still the line the user took back).
 */
export function tombstoneFor(p: EnforcerPlan | undefined): Tombstone | null {
  const h = tombstoneHash(p);
  if (!h) return null;
  const all = loadTombstones();
  const exact = all.find((e) => e.hash === h.hash && e.kind === h.kind);
  if (exact || h.kind !== 'prose') return exact ?? null;
  const prose = all.filter((e) => e.kind === 'prose' && typeof e.text === 'string');
  const near = duplicateOf(p!.text!, prose.map((e, i) => ({ id: String(i), text: e.text! })));
  return near === null ? null : prose[Number(near)];
}

/** The refusal text for a proposal the user took back. */
export function tombstoneReason(t: Tombstone): string {
  return `the user ${t.by === 'revert' ? 'reverted' : t.by === 'reject' ? 'rejected' : 'expired'} this on ${t.at.slice(0, 10)} (${t.id}); only the user brings it back (harness learn review --approve ${t.id})`;
}
