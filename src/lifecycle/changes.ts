/**
 * What the harness has done to files outside its own state, across every
 * install and self-update that was not undone: each file it added, changed
 * or removed, with how the file stands now (as the harness left it, edited
 * since, deleted since, back to the original). Read-only; the source is the
 * plan records kept with the backups (lifecycle/backup.ts).
 *
 * The agent-authored items in effect (D1-D3) are listed on their own: each
 * lesson the learning loop applied (from its journal, src/learn/store.ts),
 * each other item an agent plan (`a-`) wrote, with where it is, how it
 * stands now, its proof or review label, its provenance and the command
 * that takes it out; and one read-only line per Jira project understanding.
 */
import * as fs from 'node:fs';
import type { SettingsEdit } from '../types';
import { sha256File } from '../lib/hash';
import { unifiedDiff } from '../discover/diff';
import { listPlanIds, listPlanStamps, loadPlanRecord, type PlanRecord } from './backup';
import { DELETED_SHA } from './apply';
import { planFilePath } from './plans';
import * as path from 'node:path';
import type { Hunk, Plan } from '../types';
import { readJsonOr } from '../lib/fsx';
import { harnessHome, userHome } from '../lib/paths';
import { homeRelative } from '../render/model';
import { listApplied, listLessons, type AppliedRecord } from '../learn/store';

export type ChangeKind = 'added' | 'changed' | 'removed';
export type ChangeNow = 'as-left' | 'edited-since' | 'deleted-since' | 'back-to-original';

export interface FileChange {
  path: string;
  kind: ChangeKind;
  owner: 'user' | 'generated';
  now: ChangeNow;
  /** Plan ids that wrote the file, oldest first. */
  plans: string[];
  /** The copy taken before the harness first wrote it; null for a file the harness added. */
  backup: string | null;
  /** Settings keys the harness added to this file (merge-json targets). */
  settingsKeys: string[];
  /** Why: each change the plans made to this file, from the plan saved at install or self-update time. */
  reasons: Array<{ plan: string; checkId: string; reason: string; from: string }>;
}

/**
 * Why a kind of change helps, by the check id or classification the plan
 * recorded. One plain sentence each; an id not listed gets none.
 */
export const WHY_BETTER: Record<string, string> = {
  CONVERT: 'a rule a check can enforce is now enforced by the gate or a hook every time, instead of relying on the agent to remember a sentence',
  TRIM: 'text the agent can work out from the code (file maps, script lists) costs context on every turn and goes stale; removing it leaves room for the rules that matter',
  FIX: 'the instruction pointed at something that no longer exists or was wrong; the agent now follows a correct one',
  SPLIT: 'detail moved out of the always-on file into the task skill, which loads when a task needs it, so the always-on file stays short enough to be read in full',
  QUARANTINE: 'text that could steer the agent against your rules (hidden characters, instruction-like comments, autonomy grants) is set aside for you to review instead of being loaded',
  R04: 'a command that is not defined any more would make the agent fail or improvise',
  R05: 'a path that does not exist any more sends the agent to the wrong place',
  R06: 'the same text in several files is loaded several times and drifts apart; one copy is kept',
  R09: 'over the load limit the agent silently drops part of the file; it now fits',
  R10: 'hidden Unicode can carry instructions you cannot see',
  R11: 'an HTML comment is invisible when you read the file but the agent still reads it',
  R12: 'phrasing that reads like a prompt injection is not loaded until you review it',
  R13: 'an autonomy grant ("without asking", "merge it yourself") would override the safety rails',
  R14: 'a broad permission lets the agent run anything without a prompt; the rails narrow it',
  R22: 'a broken import or link loads nothing; the agent misses what it pointed to',
  R25: 'the rule is now checked by a lint rule, test, hook or gate step, so it holds even when the agent forgets it',
  R26: 'derived content (file maps, structure) goes stale and costs context on every turn',
  R29: 'the rule contradicted your formatter or linter config; the config wins and the agent no longer gets mixed signals',
  R30: 'two agent files said opposite things; the agent no longer has to guess which one holds',
  R31: 'the fact about an agent feature was out of date',
  safety: 'your safety rule is now also enforced by the guard on every command, not only written down',
  'render.alwayson': 'a short always-on block tells the agent the order of work (intake, tests first, gate) in every session',
  'render.hooks': 'the hooks run the guard before each command and the evidence check before the agent stops, so the rules hold without the agent choosing to follow them',
  'render.permissions': 'the rails as permission rules: a cheap first layer that blocks dangerous commands before they reach the guard',
  'render.scoped': 'standards for one part of the code load only around those files, so they do not crowd every session',
  'render.codex-trust': 'Codex only loads a project\'s hooks and rules when it is trusted; without this the rails would not load',
  'render.codex-sandbox': 'the gate can write its evidence from inside the Codex sandbox',
  'render.prettierignore': 'the repository\'s format check does not fail on the harness\'s own files',
  'render.skill': 'the skill holds the step-by-step order of work, and Devin loads it when a task needs it instead of every session carrying it',
  LEARN: 'a lesson from mistakes that came back is now part of the agents\' instructions or skill, proven or reviewed, and reversible per item',
  'LEARN.edit': 'a rule or note the agents found wrong or too broad was changed in place, with its proof or review recorded, instead of firing falsely or going stale',
  'LEARN.expire': 'prose that nobody renewed by its review date stops loading, so the always-on file stays short',
  'render.understanding': 'what a folder is for, its conventions and its traps, with file citations, load only around those files, so the agent does not relearn them every session or guess',
};

/** The reason sentence for a recorded hunk: by check id, else by the classification word it starts with. */
export function whyBetter(h: { checkId: string; reason: string }): string | undefined {
  const id = h.checkId.replace(/^self-update:\s*/, '');
  if (WHY_BETTER[id]) return WHY_BETTER[id];
  if (id.startsWith('render.skill.')) return WHY_BETTER['render.skill'];
  const cls = /^(?:self-update: )?(CONVERT|TRIM|FIX|SPLIT|QUARANTINE)\b/.exec(h.reason)?.[1];
  return cls ? WHY_BETTER[cls] : undefined;
}

function planHunks(planId: string, cache: Map<string, Map<string, Hunk[]> | null>): Map<string, Hunk[]> | null {
  if (cache.has(planId)) return cache.get(planId)!;
  const plan = readJsonOr<Plan | null>(planFilePath(planId), null);
  const m = plan && Array.isArray(plan.targets) ? new Map(plan.targets.map((t) => [t.path, t.hunks ?? []])) : null;
  cache.set(planId, m);
  return m;
}

export interface ChangesResult {
  plans: Array<{ planId: string; stamp: string; appliedAt?: string; setting: string; files: number }>;
  files: FileChange[];
}

/** Every apply record that is still in effect, oldest first. */
export function liveRecords(): PlanRecord[] {
  const out: PlanRecord[] = [];
  for (const { planId } of listPlanIds()) {
    for (const stamp of listPlanStamps(planId)) {
      const rec = loadPlanRecord(planId, stamp);
      if (rec && !rec.undoneAt) out.push(rec);
    }
  }
  return out.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));
}

export function collectChanges(records: PlanRecord[] = liveRecords()): ChangesResult {
  const by = new Map<string, { first: PlanRecord['files'][number]; last: PlanRecord['files'][number]; plans: string[]; keys: Set<string> }>();
  for (const rec of records) {
    for (const f of rec.files) {
      const e = by.get(f.path);
      if (!e) by.set(f.path, { first: f, last: f, plans: [rec.planId], keys: new Set() });
      else {
        e.last = f;
        if (!e.plans.includes(rec.planId)) e.plans.push(rec.planId);
      }
    }
    for (const s of rec.settingsEdits as SettingsEdit[]) {
      const e = by.get(s.path);
      if (e) e.keys.add(s.key);
    }
  }
  const files: FileChange[] = [];
  const cache = new Map<string, Map<string, Hunk[]> | null>();
  for (const [p, e] of by) {
    const original = e.first.beforeSha;
    const left = e.last.afterSha;
    const kind: ChangeKind | null = original === null ? (left === DELETED_SHA ? null : 'added') : left === DELETED_SHA ? 'removed' : 'changed';
    if (!kind) continue; // added and removed again: nothing of it is left
    const cur = sha256File(p);
    let now: ChangeNow;
    if (left === DELETED_SHA ? cur === null : cur === left) now = 'as-left';
    else if (cur === original) now = 'back-to-original';
    else if (cur === null) now = 'deleted-since';
    else now = 'edited-since';
    const reasons: FileChange['reasons'] = [];
    for (const planId of e.plans) {
      for (const h of planHunks(planId, cache)?.get(p) ?? []) reasons.push({ plan: planId, checkId: h.checkId, reason: h.reason, from: h.provenance });
    }
    files.push({ path: p, kind, owner: e.last.owner, now, plans: e.plans, backup: e.first.backup, settingsKeys: [...e.keys].sort(), reasons });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    plans: records.map((r) => ({ planId: r.planId, stamp: r.stamp, appliedAt: r.appliedAt, setting: r.setting, files: r.files.length })),
    files,
  };
}

function readText(p: string | null): string | null {
  if (!p) return null;
  try {
    const b = fs.readFileSync(p);
    return b.includes(0) ? null : b.toString('utf8');
  } catch {
    return null;
  }
}

/** The diff from the file before the harness first touched it to the file now; '' when nothing to show. */
export function changeDiff(c: FileChange): string {
  const before = c.kind === 'added' ? null : readText(c.backup);
  if (c.kind !== 'added' && before === null) return '';
  const now = readText(c.path) ?? '';
  return unifiedDiff(c.path, before, now);
}

const NOW_TEXT: Record<ChangeNow, string> = {
  'as-left': 'as the harness left it',
  'edited-since': 'edited since (by you or an agent)',
  'deleted-since': 'deleted since',
  'back-to-original': 'back to how it was before the harness',
};

/** One line per reason: the same reason on consecutive lines of one file reads as one line range. */
export function groupReasons(rs: FileChange['reasons']): FileChange['reasons'] {
  const out: FileChange['reasons'] = [];
  let run: { r: FileChange['reasons'][number]; file: string; first: number; last: number } | null = null;
  const flush = () => {
    if (!run) return;
    out.push({ ...run.r, from: run.first === run.last ? `${run.file}:${run.first}` : `${run.file}:${run.first}-${run.last}` });
    run = null;
  };
  for (const r of rs) {
    const m = /^(.*):(\d+)(?:-(\d+))?$/.exec(r.from);
    if (!m) {
      flush();
      out.push(r);
      continue;
    }
    const [file, a, b] = [m[1], Number(m[2]), Number(m[3] ?? m[2])];
    if (run && run.r.plan === r.plan && run.r.checkId === r.checkId && run.r.reason === r.reason && run.file === file && a <= run.last + 1) run.last = Math.max(run.last, b);
    else {
      flush();
      run = { r, file, first: a, last: b };
    }
  }
  flush();
  return out;
}

/** Where text the plan took out of a file is kept. */
function keptWhere(reason: string): string | undefined {
  if (/-> (check \+ )?archive\b/.test(reason)) return 'kept in ~/.harness/archive/, not deleted';
  if (/-> quarantine\b/.test(reason)) return 'kept in ~/.harness/quarantine/ for you to review; not loaded by the agents';
  if (/-> task skill reference\b/.test(reason)) return 'moved into the task skill\'s reference';
  return undefined;
}

export function formatChanges(r: ChangesResult, opts: { diff?: boolean; filtered?: boolean } = {}): string {
  const lines: string[] = [];
  if (!r.files.length) {
    lines.push(r.plans.length ? (opts.filtered ? 'No file the harness changed matches --path.' : 'The installs in effect changed no files.') : 'No install or self-update is in effect: the harness has changed none of your files.');
    return lines.join('\n') + '\n';
  }
  lines.push(`${r.plans.length} install${r.plans.length === 1 ? '' : 's'} or self-update${r.plans.length === 1 ? '' : 's'} in effect (oldest first):`);
  for (const p of r.plans) lines.push(`  ${p.planId}  ${p.appliedAt ?? p.stamp}  ${p.setting} setting, ${p.files} file${p.files === 1 ? '' : 's'}`);
  const groups: Array<[ChangeKind, string]> = [
    ['changed', 'Changed (a copy of the original is kept)'],
    ['added', 'Added by the harness'],
    ['removed', 'Removed by the harness (only files it had generated; a copy is kept)'],
  ];
  for (const [kind, title] of groups) {
    const fs_ = r.files.filter((f) => f.kind === kind);
    if (!fs_.length) continue;
    lines.push('', `${title}: ${fs_.length}`);
    for (const f of fs_) {
      lines.push(`  ${f.path}`);
      lines.push(`    now: ${NOW_TEXT[f.now]}${f.owner === 'user' ? '; your file' : ''}`);
      if (f.settingsKeys.length) lines.push(`    settings entries added: ${f.settingsKeys.join(', ')} (your own entries untouched)`);
      if (f.reasons.length) {
        lines.push('    why:');
        const seen = new Set<string>();
        for (const r of groupReasons(f.reasons)) {
          lines.push(`      - ${r.reason}${r.from ? `  [from ${r.from}]` : ''}`);
          const better = whyBetter(r);
          if (better && !seen.has(better)) {
            seen.add(better);
            lines.push(`        better because: ${better}`);
          }
          const kept = keptWhere(r.reason);
          if (kept) lines.push(`        the text: ${kept}`);
        }
      } else lines.push('    why: not recorded (the plan file is gone from ~/.harness/plans)');
      if (f.backup) lines.push(`    original: ${f.backup}`);
      if (opts.diff && kind !== 'removed') {
        const d = changeDiff(f);
        if (d) lines.push(...d.trimEnd().split('\n').map((l) => `    ${l}`));
      }
    }
  }
  const edited = r.files.filter((f) => f.now === 'edited-since' || f.now === 'deleted-since').length;
  lines.push('');
  if (edited) lines.push(`${edited} file${edited === 1 ? ' was' : 's were'} changed after the harness wrote ${edited === 1 ? 'it' : 'them'}; \`harness undo\` keeps such files and lists them.`);
  lines.push(`See the lines: \`harness changes --diff\` (original to now). Restore: \`harness undo --dry-run\` first, then \`harness undo\`.`);
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// agent-authored items in effect
// ---------------------------------------------------------------------------

export interface AgentItemRow {
  /** The lesson id, or the item an agent plan names (`understanding <repoId>/<area>`). */
  id: string;
  kind: 'instruction' | 'skill' | 'check' | 'understanding' | 'other';
  what: string;
  where: string[];
  appliedAt: string;
  by: 'the harness' | 'you';
  tier?: number;
  proof: string;
  review: string;
  provenance: string;
  /** The agent plan that last wrote it (prose and notes). */
  plan?: string;
  /** Gate failures of its class since a check landed. */
  fires?: number;
  now: ChangeNow | 'undone' | 'not on disk';
  revert: string;
}

export interface JiraUnderstandingRow {
  project: string;
  epics: number;
  projectImportedAt: string | null;
  line: string;
}

export interface AgentItems {
  items: AgentItemRow[];
  jira: JiraUnderstandingRow[];
}

function provenanceOf(r: AppliedRecord): string {
  const p = r.provenance;
  const parts: string[] = [];
  if (p.bundle) parts.push(`bundle ${p.bundle}${p.item ? ` item ${p.item}` : ''}`);
  parts.push(`session ${p.session ?? 'unknown'}`);
  if (p.reviewBundle) parts.push(`review ${p.reviewBundle}`);
  return parts.join(', ');
}

/** How the item's files stand: the worst of them, from the plan records in effect. */
function nowOf(paths: string[], byPath: Map<string, FileChange>, livePlan: boolean): AgentItemRow['now'] {
  if (!livePlan) return 'undone';
  const states = paths.map((p) => byPath.get(path.resolve(p))?.now).filter((x): x is ChangeNow => !!x);
  for (const worst of ['deleted-since', 'edited-since', 'back-to-original'] as ChangeNow[]) if (states.includes(worst)) return worst;
  return states.length ? 'as-left' : 'not on disk';
}

/** One read-only line per Jira project understanding under ~/jira/<PROJECT>/understanding/ (A writes them). */
function jiraUnderstandings(): JiraUnderstandingRow[] {
  const out: JiraUnderstandingRow[] = [];
  let projects: string[] = [];
  try {
    projects = fs.readdirSync(path.join(harnessHome(), 'jira'), { withFileTypes: true }).filter((d) => d.isDirectory() && /^[A-Z][A-Z0-9_]{1,19}$/.test(d.name)).map((d) => d.name);
  } catch {
    return out;
  }
  for (const project of projects.sort()) {
    const dir = path.join(harnessHome(), 'jira', project, 'understanding');
    let epics = 0;
    try {
      epics = fs.readdirSync(path.join(dir, 'epics')).filter((n) => n.endsWith('.json') && !n.endsWith('.prev.json') && !/\.part-\d+\.json$/.test(n)).length;
    } catch {
      /* no epic understood yet */
    }
    const pj = readJsonOr<{ importedAt?: unknown } | null>(path.join(dir, 'project.json'), null);
    const importedAt = typeof pj?.importedAt === 'string' ? pj.importedAt : null;
    if (!epics && !importedAt) continue;
    out.push({ project, epics, projectImportedAt: importedAt, line: `Jira understanding for ${project}: ${epics} epic${epics === 1 ? '' : 's'}, ${importedAt ? `project summary imported ${importedAt.slice(0, 10)}` : 'no project summary yet'}; replace with harness jira digest --all` });
  }
  return out;
}

/** Every agent-authored item still in effect (read-only). */
export function collectAgentItems(records: PlanRecord[] = liveRecords()): AgentItems {
  const changes = collectChanges(records);
  const byPath = new Map(changes.files.map((f) => [path.resolve(f.path), f]));
  const live = new Map(records.map((r) => [r.planId, r]));
  const items: AgentItemRow[] = [];
  const journal = listApplied();
  const shown = (p: string) => homeRelative(p, userHome());
  const lessonPlans = new Set<string>();
  for (const l of listLessons()) {
    if (l.status !== 'approved') continue;
    const mine = journal.filter((r) => r.lesson === l.id);
    const adds = mine.filter((r) => (r.action === 'add' || r.action === 'renew') && !r.revertedBy);
    const last = adds[adds.length - 1];
    if (!last) continue;
    for (const r of mine) if (r.plan) lessonPlans.add(r.plan);
    const planRec = last.plan ? live.get(last.plan) ?? null : null;
    const files = last.plan ? (planRec?.files.map((f) => f.path) ?? []) : (last.files ?? []).filter((f) => !f.endsWith('learned.json'));
    const now: AgentItemRow['now'] = last.plan ? nowOf(files, byPath, !!planRec) : files.some((f) => fs.existsSync(f)) ? 'as-left' : 'not on disk';
    items.push({
      id: l.id,
      kind: last.ref.kind,
      what: last.what,
      where: files.map(shown),
      appliedAt: (adds[0] ?? last).at,
      by: last.by === 'auto' ? 'the harness' : 'you',
      tier: last.tier,
      proof: last.proof,
      review: last.review,
      provenance: provenanceOf(last),
      ...(last.plan ? { plan: last.plan } : {}),
      ...(last.ref.kind === 'check' && l.enforcer ? { fires: l.enforcer.fires } : {}),
      now,
      revert: `harness learn review --revert ${l.id}`,
    });
  }
  // other agent plans (area notes and anything else an agent verb applied), latest per item
  const latest = new Map<string, { rec: PlanRecord; plan: Plan | null }>();
  for (const rec of records) {
    if (!rec.planId.startsWith('a-') || lessonPlans.has(rec.planId)) continue;
    const plan = readJsonOr<Plan | null>(planFilePath(rec.planId), null);
    const item = /^agent-applied: (.+)$/.exec(plan?.notes?.[0] ?? '')?.[1] ?? rec.planId;
    if (item.startsWith('lesson ')) continue;
    latest.set(item, { rec, plan });
  }
  for (const [item, { rec, plan }] of latest) {
    const files = rec.files.filter((f) => f.afterSha !== DELETED_SHA).map((f) => f.path);
    if (!files.length) continue; // it only removed files: nothing of it is in effect
    const prov = plan?.targets.flatMap((t) => t.hunks ?? []).find((h) => h.checkId !== 'render.alwayson')?.provenance ?? item;
    items.push({
      id: item.replace(/^understanding /, ''),
      kind: item.startsWith('understanding') ? 'understanding' : 'other',
      what: item,
      where: files.map(shown),
      appliedAt: rec.appliedAt ?? rec.stamp,
      by: 'the harness',
      proof: 'unproven, labelled (citations checked at import)',
      review: 'validated by the harness',
      provenance: prov,
      plan: rec.planId,
      now: nowOf(files, byPath, true),
      revert: /^understanding [^\s()]+\/[^\s()]+$/.test(item) ? `harness learn review --revert understanding:${item.slice('understanding '.length)}` : `harness undo --plan ${rec.planId}`,
    });
  }
  items.sort((a, b) => (a.appliedAt < b.appliedAt ? -1 : a.appliedAt > b.appliedAt ? 1 : 0));
  return { items, jira: jiraUnderstandings() };
}

const ITEM_NOW: Record<AgentItemRow['now'], string> = { ...NOW_TEXT, undone: 'undone with harness undo (the record still says applied)', 'not on disk': 'not on disk' };

export function formatAgentItems(r: AgentItems): string {
  const L: string[] = [`Agent-authored items in effect (${r.items.length}):`];
  for (const i of r.items) {
    L.push(`  ${i.kind} ${i.id}: ${i.what}`);
    if (i.where.length) L.push(`    where: ${i.where.join(', ')}`);
    L.push(`    applied ${i.appliedAt.slice(0, 10)} by ${i.by}${i.tier !== undefined ? `: tier ${i.tier}` : ''}, ${i.proof}, ${i.review}; from ${i.provenance}${i.plan ? `; plan ${i.plan}` : ''}`);
    if (i.fires !== undefined) L.push(`    fires since it landed: ${i.fires}`);
    L.push(`    now: ${ITEM_NOW[i.now]}`);
    L.push(`    take it out: ${i.revert}`);
  }
  if (!r.items.length) L.push('  none');
  for (const j of r.jira) L.push(`  ${j.line}`);
  return L.join('\n') + '\n';
}
