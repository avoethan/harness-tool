/**
 * `harness learn`: the learning loop (DESIGN 2.9; src/learn/README.md).
 *
 *   harness learn --scan [--since <date>] [--token-cap <n>] [--json]
 *       Group the instrumentation log's mistake events into classes and write
 *       or update the lesson records (~/.harness/lessons/); propose an enforcer
 *       by the ladder; write a judgment bundle for what needs code or a judgment.
 *   harness learn --import-judgment <id> [--json]
 *       Import a submitted learn answer (it asks for the second-agent review of
 *       the prose it proposed) or review answer (it applies what it accepted).
 *   harness learn cycle [--task <id>] [--repo <path>] [--since <date>] [--json]
 *       The end-of-ticket loop (src/learn/cycle.ts): imports, scan, proofs,
 *       reviewed prose applied, prose past its date expired, what waits.
 *   harness learn retro [--since <date|Nd>] [--json]
 *       A look back over the last tickets (src/learn/retro.ts): a bundle of
 *       names and counts in which the agent names lessons worth enforcing.
 *   harness learn prove <lesson> [--fixture <file>] [--repo <path>] [--json]
 *       The enforcer must fail on the original mistake. A proven tier-0 lesson
 *       is approved at once (its check goes into the private ledger).
 *   harness learn review [--approve <id>]... [--reject <id>]... [--expire <id>]... [--renew <id>]... [--revert <id>]... [--json]
 *       The user's decisions (the guard blocks it from agents). Without flags
 *       it asks about each lesson that waits for the user, or lists them. An
 *       approval, expiry, renewal or revert of prose is written at once through
 *       the agent applier; `--revert` also takes a learned check's id.
 *   harness learn digest [--since <7d|date>] [--mark-read] [--json]
 *       The weekly page for the user (src/learn/digest.ts); only `--mark-read`,
 *       which the user types in their own terminal, marks it read.
 *   harness learn gc [--json]        rot control (lists; never deletes)
 *   harness learn stats [--json]     repeat corrections per class, before and after the enforcer landed
 *   harness learn list [--json] | show <lesson>
 *   harness learn show [--json]
 *       What intake learned from the user's answers and corrections (src/learn/answers.ts): each
 *       remembered default with its count and when it was last used. Read-only.
 *   harness learn forget <id> | forget --all
 *       Remove one of those remembered defaults, or all of them (the user's; the guard blocks it from agents).
 *
 * Exit codes: 0 ok; 1 failure (not proven, a refusal, a rejected import); 2 usage; 4 refused by a rail (team repository, or the applier's rail).
 */
import { agentShell } from '../lib/person';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CommandMeta } from '../cli';
import { flagBool, flagStr, flagValues, parseArgv } from '../lib/argv';
import { instrument } from '../lib/log';
import { isInteractive, askChoice } from '../lib/prompt';
import { RUNG_WORDS } from '../learn/ladder';
import { captureAll, decide, proveAndRecord, scan, type Decision, type ReviewContext } from '../learn/index';
import { findAstGrep } from '../discover/astgrep';
import { isPending, listLessons, loadLesson, saveLesson, userWaitReason, type LessonRecord } from '../learn/store';
import { computeStats, formatStats } from '../learn/stats';
import { formatGc, gcReport, applyGcMarks } from '../learn/gc';
import { cycleSettings, formatCycle, importJudgment, runCycle } from '../learn/cycle';
import { RETRO_WINDOW_DAYS, writeRetroBundle } from '../learn/retro';
import { describeIntakeLesson, forgetIntakeLessons, intakeLessonsPath, isIntakeLessonId, learnSettings, listIntakeLessons, DEFAULT_LEARN_AFTER } from '../learn/answers';
import { loadConfig, repoIdFor } from '../lib/config';
import { buildLearnDigest, formatLearnDigest, loadDigestState, writeLearnDigest } from '../learn/digest';

export const meta: CommandMeta = {
  name: 'learn',
  summary: 'Learning loop: scan captured corrections, prove enforcers, review',
  usage:
    'harness learn --scan [--since <date>] [--token-cap <n>] [--json] | --import-judgment <id> | cycle [--task <id>] [--repo <path>] [--since <date>] [--json] | retro [--since <date|Nd>] [--json] | prove <lesson> [--fixture <file>] [--repo <path>] | review [--approve <id>]... [--reject <id>]... [--expire <id>]... [--renew <id>]... [--revert <id>]... [--json] | digest [--since <7d|date>] [--mark-read] [--json] | gc | stats | list | show [<lesson>] [--json] | forget (<id> | --all)',
  examples: ['harness learn cycle', 'harness learn --scan', 'harness learn prove l-rule-logging-no-console-3fa2c1', 'harness learn review', 'harness learn digest', 'harness learn stats', 'harness learn show', 'harness learn forget in-3fa2c1b0', 'harness learn forget --all'],
};

const BOOLEANS = new Set(['json', 'scan', 'help', 'h', 'yes', 'mark-read', 'all']);

function usage(msg: string): number {
  process.stderr.write(`learn: ${msg}\nUsage: ${meta.usage}\n`);
  return 2;
}

function out(json: boolean, value: unknown, text: string): void {
  process.stdout.write(json ? JSON.stringify(value, null, 2) + '\n' : text);
}

const settingOf = cycleSettings;

function parseSince(raw: string | undefined, flag = '--since'): Date | undefined | null {
  if (raw === undefined) return undefined;
  const days = /^(\d{1,4})d$/.exec(raw);
  if (days) return new Date(Date.now() - Number(days[1]) * 86_400_000);
  const d = new Date(raw);
  return !raw || Number.isNaN(d.getTime()) ? null : d;
}

function lessonLine(l: LessonRecord): string {
  const enf = l.proposal ? `${l.proposal.rung} (${l.proposal.ref})${l.proposal.existing ? ', already in place' : ''}` : l.needsJudgment ? `needs judgment${l.needsJudgment.bundle ? ` (bundle ${l.needsJudgment.bundle})` : ''}` : 'none';
  const proof = l.proof ? `; proof ${l.proof.result} (${l.proof.method})` : '';
  return `- ${l.id} [${l.status}, tier ${l.tier}] ${l.description}: ${l.occurrences} occurrence(s); enforcer ${enf}${proof}`;
}

export async function main(argv: string[]): Promise<number> {
  const a = parseArgv(argv, BOOLEANS);
  const json = flagBool(a, 'json');
  const sub = a.positional[0];
  if (flagBool(a, 'help') || flagBool(a, 'h')) {
    process.stdout.write(`${meta.usage}\n`);
    return 0;
  }
  const importId = flagStr(a, 'import-judgment') ?? (sub === 'import-judgment' ? a.positional[1] : undefined);
  if (importId !== undefined) return importMode(importId, json);
  if (flagBool(a, 'scan') || sub === 'scan') return scanMode(a, json);
  switch (sub) {
    case 'cycle':
      return cycleMode(a, json);
    case 'retro':
      return retroMode(a, json);
    case 'digest':
      return digestMode(a, json);
    case 'prove':
      return proveMode(a.positional[1], flagStr(a, 'fixture'), flagStr(a, 'repo'), json);
    case 'review':
      return reviewMode(a, json);
    case 'gc':
      return gcMode(json);
    case 'stats':
      return statsMode(json);
    case 'list':
      return listMode(json);
    case 'show':
      return a.positional[1] && !isIntakeLessonId(a.positional[1]) ? showMode(a.positional[1]) : intakeShowMode(a.positional[1], json);
    case 'forget':
      return forgetMode(a.positional[1], flagBool(a, 'all'), json);
    case undefined:
      process.stdout.write(`${meta.usage}\n\n`);
      return listMode(false);
    default:
      return usage(`unknown subcommand '${sub}'`);
  }
}

function scanMode(a: ReturnType<typeof parseArgv>, json: boolean): number {
  const sinceRaw = flagStr(a, 'since');
  let since: Date | undefined;
  if (sinceRaw !== undefined) {
    since = new Date(sinceRaw);
    if (!sinceRaw || Number.isNaN(since.getTime())) return usage('--since needs a date, e.g. 2026-10-01');
  }
  const capRaw = flagStr(a, 'token-cap');
  let tokenCap: number | undefined;
  if (capRaw !== undefined) {
    tokenCap = Number(capRaw);
    if (!Number.isInteger(tokenCap) || tokenCap < 200 || tokenCap > 200_000) return usage('--token-cap must be a whole number of tokens between 200 and 200000');
  }
  const r = scan({ since, tokenCap, setting: settingOf().setting });
  const L: string[] = [];
  L.push(`Scanned ${r.events} mistake event(s)${r.malformed ? ` (${r.malformed} unreadable line(s) skipped)` : ''}: ${r.occurrences} occurrence(s) in ${r.classes} class(es); ${r.active} with 2+ occurrences or a safety rail.`);
  L.push(`Lessons: ${r.created.length} new, ${r.updated.length} updated, ${r.lessons.length} in all (~/.harness/lessons/).`);
  for (const l of r.lessons.filter((x) => x.status !== 'rejected' && x.status !== 'expired')) L.push(lessonLine(l));
  if (r.bundle) {
    L.push('', `Judgment needed for ${r.bundle.items} lesson(s): bundle ${r.bundle.id}. Read ${path.join(r.bundle.dir, 'prompt.md')}, write the answer to a file outside the harness folder, then run:`, `  harness judgment submit ${r.bundle.id} --from <file>`, `  harness learn --import-judgment ${r.bundle.id}`);
  }
  const toProve = r.lessons.filter((l) => l.status === 'proposed' && l.proposal && l.proposal.source !== 'rail');
  if (toProve.length) L.push('', 'Next, prove each proposed enforcer:', ...toProve.map((l) => `  harness learn prove ${l.id}`));
  out(json, { events: r.events, malformed: r.malformed, occurrences: r.occurrences, classes: r.classes, active: r.active, created: r.created, updated: r.updated, lessons: r.lessons.map((l) => ({ id: l.id, key: l.key, status: l.status, tier: l.tier, occurrences: l.occurrences, rung: l.proposal?.rung ?? null, needsJudgment: !!l.needsJudgment })), bundle: r.bundle ?? null }, L.join('\n') + '\n');
  return 0;
}

async function importMode(id: string, json: boolean): Promise<number> {
  if (!id) return usage('--import-judgment needs the bundle id');
  const r = await importJudgment(id, { ...settingOf(), ast: findAstGrep(), writeReviews: true });
  if (r.error) {
    process.stderr.write(`learn: ${r.error}\n`);
    out(json, r, '');
    return 1;
  }
  const L = [`${r.kind === 'review' ? 'Review' : 'Judgment'} ${id}: ${r.accepted} accepted, ${r.rejected} rejected.`];
  for (const x of r.reasons) L.push(`- item ${x.item}${x.lesson ? ` (${x.lesson})` : ''} rejected: ${x.reason}`);
  for (const o of r.applied) {
    if (o.status === 'applied') L.push(`- ${o.lesson.id}: applied${o.plan ? ` as plan ${o.plan}` : ''} (${o.record.review}); review by ${o.lesson.reviewBy}`);
    else L.push(`- ${o.lesson.id}: not applied: ${o.reason}`);
  }
  if (r.review) {
    L.push('', `Second-agent review needed for ${r.review.items} item(s): bundle ${r.review.id}. Answer it in a fresh subagent or a new session (not this one): read ${path.join(r.review.dir, 'prompt.md')}, write the answer to a file outside every repository, then run:`, `  harness judgment submit ${r.review.id} --from <file>`, `  harness learn --import-judgment ${r.review.id}`);
  }
  if (r.kind === 'learn') L.push('', 'Next: harness learn cycle proves the code enforcers and lands what can land.');
  out(json, r, L.join('\n') + '\n');
  if (r.applied.some((o) => o.status === 'refused' && o.code === 4)) return 4;
  return r.rejected && !r.accepted ? 1 : 0;
}

async function cycleMode(a: ReturnType<typeof parseArgv>, json: boolean): Promise<number> {
  const since = parseSince(flagStr(a, 'since'));
  if (since === null) return usage('--since needs a date, e.g. 2026-10-01, or a number of days such as 14d');
  const r = await runCycle({ ...settingOf(), task: flagStr(a, 'task'), repoPath: flagStr(a, 'repo'), since, ast: findAstGrep() });
  if ('error' in r) {
    process.stderr.write(`${r.error}\n`);
    return 2;
  }
  out(json, r, formatCycle(r));
  return r.exitCode;
}

function retroMode(a: ReturnType<typeof parseArgv>, json: boolean): number {
  const parsed = parseSince(flagStr(a, 'since'));
  if (parsed === null) return usage('retro: --since takes a date or a number of days such as 14d');
  const since = parsed ?? new Date(Date.now() - RETRO_WINDOW_DAYS * 86_400_000);
  const r = writeRetroBundle({ since });
  if ('none' in r) {
    out(json, { id: null, message: r.none }, r.none + '\n');
    return 0;
  }
  const prompt = path.join(r.dir, 'prompt.md');
  out(json, { ...r, prompt }, [`Retro ${r.id}: ${r.tickets} ticket(s), ${r.classes} class(es), ${r.items} lesson(s) waiting for an enforcer. Read ${prompt}, write the answer to a file outside every repository, then run:`, `  harness judgment submit ${r.id} --from <file>`, `  harness learn --import-judgment ${r.id}`].join('\n') + '\n');
  return 0;
}

async function digestMode(a: ReturnType<typeof parseArgv>, json: boolean): Promise<number> {
  const raw = flagStr(a, 'since');
  const parsed = parseSince(raw);
  if (parsed === null) return usage('digest --since takes a number of days such as 7d, or a date');
  const markRead = flagBool(a, 'mark-read');
  const shell = agentShell();
  if (markRead && (!isInteractive() || shell)) {
    process.stderr.write(`learn: --mark-read marks the digest read for the user; the user runs it in their own terminal${shell ? ` (this shell is an agent's: ${shell} is set)` : ''}\n`);
    return 2;
  }
  const now = new Date();
  const st = loadDigestState();
  const since = parsed ?? (st?.readAt ? new Date(st.readAt) : new Date(now.getTime() - 7 * 86_400_000));
  const d = buildLearnDigest({ since, now });
  // C-8, fail closed: only `--mark-read` typed by the user moves the read clock (a terminal alone may be an
  // agent's pseudo-terminal, and the guard denies the flag to agents); any other run prints the page and leaves it
  const read = markRead;
  const w = writeLearnDigest(d, { read, now });
  out(json, { ...d, file: w.file, read }, formatLearnDigest(d) + `\nWritten to ${w.file}${read ? '' : ' (not marked read: harness status keeps saying it is ready until the user runs harness learn digest --mark-read in their terminal)'}.\n`);
  return 0;
}


function proveMode(id: string | undefined, fixture: string | undefined, repo: string | undefined, json: boolean): number {
  if (!id) return usage('prove needs a lesson id (harness learn list)');
  if (fixture !== undefined && (!fixture || !fs.existsSync(fixture) || !fs.statSync(fixture).isFile())) return usage(`--fixture ${fixture} is not a file`);
  if (repo !== undefined && (!repo || !fs.existsSync(repo))) return usage(`--repo ${repo} does not exist`);
  const r = proveAndRecord(id, { fixture: fixture ? path.resolve(fixture) : undefined, repo: repo ? path.resolve(repo) : undefined });
  if ('error' in r) {
    process.stderr.write(`learn: ${r.error}\n`);
    return 1;
  }
  const L = [`${r.lesson.id}: ${r.proof.result} (${r.proof.method}). ${r.proof.detail}`];
  if (r.approved) L.push(r.installed.length ? `Tier 0: approved; the check is in the private ledger (${r.installed.map((f) => path.basename(f)).join(', ')}); the gate's standards step runs it in block mode from now on.` : 'Tier 0: approved; the enforcer was already in place, the lesson records it.');
  else if (r.proof.result === 'proven' && r.lesson.heldReason) L.push(`Proven, not installed: ${r.lesson.heldReason}.`);
  else if (r.proof.result === 'proven') L.push(`Proven. Tier ${r.lesson.tier}: ${r.lesson.tierReason ?? ''}; it waits for \`harness learn review\` (the user's).`);
  else L.push(`The lesson stays ${r.lesson.status}.`);
  out(json, { lesson: r.lesson.id, status: r.lesson.status, tier: r.lesson.tier, proof: r.proof, approved: r.approved, installed: r.installed }, L.join('\n') + '\n');
  return r.proof.result === 'proven' ? 0 : 1;
}

function reviewContext(): ReviewContext {
  return settingOf();
}

function describePending(l: LessonRecord): string[] {
  const p = l.proposal;
  const L = [`${l.id}: ${l.description}. ${l.occurrences} occurrence(s) (${Object.entries(l.counts).map(([k, v]) => `${v} ${k}`).join(', ')}).`];
  if (p) L.push(`  Enforcer: ${RUNG_WORDS[p.rung]} — ${p.ref}${p.text ? `: "${p.text}"` : ''}. ${p.why}`);
  else L.push(`  Enforcer: none yet (${l.needsJudgment?.reason ?? 'run harness learn --scan'})`);
  L.push(`  Proof: ${l.proof ? `${l.proof.result} (${l.proof.method}): ${l.proof.detail}` : 'not run (harness learn prove ' + l.id + ')'}`);
  L.push(`  Tier ${l.tier}: ${l.tierReason ?? ''}`);
  return L;
}

async function reviewMode(a: ReturnType<typeof parseArgv>, json: boolean): Promise<number> {
  const requests: Array<{ action: Decision['action']; id: string }> = [];
  for (const action of ['approve', 'reject', 'expire', 'renew', 'revert'] as const) for (const id of flagValues(a, action)) requests.push({ action, id });
  // pending lessons and approved ones a hold keeps from changing; each says whether it waits for the user or for the loop
  const pending = listLessons().filter((l) => isPending(l) || !!userWaitReason(l));
  const why = (l: LessonRecord) => {
    const w = userWaitReason(l);
    return w ? `  Waits for you: ${w}` : "  In the learning loop: the agents' end-of-ticket cycle handles it; decide now only if you want to.";
  };
  if (!requests.length) {
    if (!pending.length) {
      out(json, { pending: [] }, 'No lessons wait for a decision.\n');
      return 0;
    }
    if (!isInteractive() || json) {
      const L = [`${pending.length} lesson(s) wait for a decision:`, ''];
      for (const l of pending) L.push(...describePending(l), why(l), '');
      L.push('Decide in your own terminal: harness learn review --approve <id> --reject <id> (or run `harness learn review` there to be asked about each).');
      out(json, { pending: pending.map((l) => ({ id: l.id, key: l.key, status: l.status, tier: l.tier, tierReason: l.tierReason, rung: l.proposal?.rung ?? null, proof: l.proof ?? null, waitsForUser: userWaitReason(l) })) }, L.join('\n') + '\n');
      return 0;
    }
    for (const l of pending) {
      process.stdout.write('\n' + describePending(l).join('\n') + '\n' + why(l) + '\n');
      const c = await askChoice('Decision?', l.status === 'approved' ? ['revert', 'skip'] : ['approve', 'reject', 'skip'], 'skip');
      if (c !== 'skip') requests.push({ action: c as Decision['action'], id: l.id });
    }
    if (!requests.length) return 0;
  }
  const r = await decide(requests, reviewContext());
  const L: string[] = [];
  for (const d of r.decisions) L.push(`- ${d.action} ${d.lesson}: ${d.ok ? '' : 'not done: '}${d.message}`);
  out(json, r, L.join('\n') + '\n');
  if (r.decisions.some((d) => d.code === 4)) return 4;
  return r.decisions.some((d) => !d.ok) ? 1 : 0;
}

function gcMode(json: boolean): number {
  const lessons = listLessons();
  const c = captureAll({ lessons });
  const r = gcReport(lessons, c);
  applyGcMarks(r, { load: loadLesson, save: saveLesson });
  instrument({ event: 'learn.gc', counts: { records: r.records, expiring: r.expiring.length, promote: r.promote.length, unfired: r.unfired.length, learnedLines: r.budget.learnedLines } });
  out(json, r, formatGc(r));
  return 0;
}

function statsMode(json: boolean): number {
  const lessons = listLessons();
  const r = computeStats(lessons, captureAll({ lessons }));
  instrument({ event: 'learn.stats', counts: { lessons: r.totals.lessons, repeats: r.totals.repeats, before: r.totals.repeatsBefore, after: r.totals.repeatsAfter } });
  out(json, r, formatStats(r));
  return 0;
}

function listMode(json: boolean): number {
  const lessons = listLessons();
  if (json) {
    out(true, lessons.map((l) => ({ id: l.id, key: l.key, status: l.status, tier: l.tier, occurrences: l.occurrences, rung: l.proposal?.rung ?? null, proof: l.proof?.result ?? null })), '');
    return 0;
  }
  if (!lessons.length) process.stdout.write('No lessons yet: run `harness learn --scan`.\n');
  else process.stdout.write(lessons.map(lessonLine).join('\n') + '\n');
  return 0;
}

function showMode(id: string | undefined): number {
  if (!id) return usage('show needs a lesson id');
  const l = loadLesson(id);
  if (!l) {
    process.stderr.write(`learn: no lesson ${id}\n`);
    return 1;
  }
  process.stdout.write(JSON.stringify(l, null, 2) + '\n');
  return 0;
}

/** `harness learn show [in-<id>]`: what intake learned from the user's answers and corrections. */
function intakeShowMode(id: string | undefined, json: boolean): number {
  const config = loadConfig();
  const settings = learnSettings(config);
  const all = listIntakeLessons();
  const lessons = id ? all.filter((l) => l.id === id) : all;
  if (id && !lessons.length) {
    process.stderr.write(`learn: no remembered answer ${id} (harness learn show lists them)\n`);
    return 1;
  }
  if (json) {
    out(true, { learn: settings ? 'on' : 'off', learnAfter: settings?.after ?? config?.intake?.learnAfter ?? DEFAULT_LEARN_AFTER, file: intakeLessonsPath(), lessons }, '');
    return 0;
  }
  const after = settings?.after ?? DEFAULT_LEARN_AFTER;
  const names = new Map((config?.repos ?? []).map((r) => [repoIdFor(r.path), r.name ?? path.basename(r.path)] as const));
  const nameOf = (rid: string) => names.get(rid) ?? rid;
  const L: string[] = [];
  L.push(settings ? `Intake remembers your answers and corrections, and uses one in place of the question once it was given ${after} time(s) (intake.learnAfter). Every use is listed in the brief; harness correct overturns it.` : 'Intake learning is off (intake.learn off): nothing below is used, and nothing new is recorded.');
  if (!lessons.length) L.push('Nothing remembered yet: answer an intake question or run harness correct, and it appears here.');
  else {
    const here = new Set(names.keys());
    const mine = (l: (typeof lessons)[number]) => l.scope.length === here.size && l.scope.every((x) => here.has(x));
    const local = lessons.filter(mine);
    const other = lessons.filter((l) => !mine(l));
    for (const l of local) L.push(describeIntakeLesson(l, after, nameOf, all));
    if (other.length) {
      L.push('', `From other sets of repositories (not used with the repositories configured now): ${other.length}`);
      for (const l of other) L.push(describeIntakeLesson(l, after, nameOf, all));
    }
    L.push('', 'Remove one: harness learn forget <id>   all of them: harness learn forget --all   (in your own terminal)');
  }
  process.stdout.write(L.join('\n') + '\n');
  return 0;
}

/** `harness learn forget <id> | --all`: the user takes a remembered answer back. */
function forgetMode(id: string | undefined, all: boolean, json: boolean): number {
  if (all === !!id) return usage('forget takes one id from harness learn show, or --all (not both)');
  if (id && !isIntakeLessonId(id)) return usage(`forget takes an id from harness learn show (in-<8 characters>), not ${JSON.stringify(id.slice(0, 40))}; lessons of the learning loop are decided with harness learn review`);
  const removed = forgetIntakeLessons(all ? 'all' : (id as string));
  if (!removed && !all) {
    process.stderr.write(`learn: no remembered answer ${id} (harness learn show lists them)\n`);
    return 1;
  }
  instrument({ event: 'learn.forget', counts: { removed, all: all ? 1 : 0 } });
  out(json, { removed }, removed ? `Forgot ${removed} remembered answer(s). Intake asks again where it used ${removed === 1 ? 'it' : 'them'}.\n` : 'Nothing was remembered; nothing to forget.\n');
  return 0;
}
