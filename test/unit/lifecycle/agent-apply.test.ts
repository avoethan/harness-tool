/**
 * The agent applier (src/lifecycle/agent-apply.ts): the role allow-set, the
 * as-left rule (a pristine file of the user's is written, an edited one is
 * kept), removals only of files with a recorded role, a render with and
 * without the item (an unrelated ledger change holds the item), the
 * integrity check first, an empty plan that saves nothing, and the personal
 * setting's branch and commit policy, evaluated on the checkout that holds
 * the targets.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentId, AssessReport, Setting } from '../../../src/types';
import { applyScopedPlan, buildScopedPlan, AGENT_APPLY_ROLES, type ScopedPlanOptions } from '../../../src/lifecycle/agent-apply';
import { applyPlan } from '../../../src/lifecycle/apply';
import { loadManifest, manifestPathFor } from '../../../src/lifecycle/manifest';
import { loadPlanRecord } from '../../../src/lifecycle/backup';
import { planFilePath, plansDir } from '../../../src/lifecycle/plans';
import { buildPlan, saveRejections } from '../../../src/render/propose';
import { buildUpdate } from '../../../src/commands/self-update';
import { saveConfig } from '../../../src/lib/config';
import { lessonIdFor } from '../../../src/learn/classes';
import { saveLesson, type LessonRecord, type ProseLine } from '../../../src/learn/store';
import { writeJson } from '../../../src/lib/fsx';
import { config as renderConfig, syntheticLedger } from '../render/helpers';
import { git, gitRepo, plan, read, target, tempHome, write, type TempHome } from './helpers';

const EMPTY: AssessReport = { version: 1, generatedAt: '2026-10-29T00:00:00.000Z', files: [], findings: [], classifications: [], safetyRules: [], loaded: {}, neverLoaded: [] };
const AGENTS: AgentId[] = ['claude'];
const INSTR_ID = lessonIdFor('rule:test.no-sandbox-calls');
const SKILL_ID = lessonIdFor('step:test.migrations');
const INSTR: ProseLine = { id: INSTR_ID, rung: 'instruction', text: 'Never call the payments sandbox from a unit test; use the fake client instead.', reviewBy: '2027-01-01' };
const SKILL: ProseLine = { id: SKILL_ID, rung: 'skill', text: 'Before changing a migration, list the ones already applied to the shared database and add a new one instead.', reviewBy: '2027-01-27' };

/** A team or personal install of the harness for Claude: one `p-` plan applied as `harness install` would. */
async function install(setting: Setting, workspaceRoot: string, opts: { commit?: boolean } = {}): Promise<void> {
  saveConfig(renderConfig(workspaceRoot, setting, AGENTS));
  const { plan: p } = buildPlan({ setting, agents: AGENTS, workspaceRoot, assess: EMPTY, writeSideFiles: false });
  const res = await applyPlan(p, { workspaceRoot, commit: opts.commit, repoRoot: setting === 'personal' ? workspaceRoot : undefined });
  assert.equal(res.ok, true, JSON.stringify(res.refused));
}

function scoped(o: Partial<ScopedPlanOptions> & { setting: Setting; workspaceRoot: string }) {
  return buildScopedPlan({ agents: AGENTS, roles: ['always-on', 'skill-ref'], provenance: { item: `lesson ${INSTR_ID}`, bundle: 'lj20261029-a1b2c3', session: 's-1' }, ...o });
}

/** Store a lesson as approved (or expired), the way the learning loop records it after its apply. */
function approve(p: ProseLine, status: 'approved' | 'expired' = 'approved'): void {
  const now = '2026-10-29T00:00:00.000Z';
  const rec = {
    version: 1, id: p.id, key: `rule:${p.id}`, class: p.id, kind: 'rule', description: 'test lesson', touchedRail: false, repos: [], counts: {}, followUps: 0,
    capturedAt: now, updatedAt: now, occurrences: 2, firstSeen: now, lastSeen: now, sources: [], status, tier: 1, reviewBy: p.reviewBy,
    proposal: { rung: p.rung, ref: p.rung, why: 'test', existing: false, source: 'judgment', text: p.text }, history: [],
  } as unknown as LessonRecord;
  saveLesson(rec);
}

function agentPlans(): string[] {
  try {
    return fs.readdirSync(plansDir()).filter((n) => n.startsWith('a-'));
  } catch {
    return [];
  }
}

function withHome(fn: (h: TempHome) => Promise<void>): () => Promise<void> {
  return async () => {
    const h = tempHome('harness-agentapply-');
    try {
      await fn(h);
    } finally {
      h.cleanup();
    }
  };
}

test('the allow-set is the four roles; anything else, or none, is refused before rendering', withHome(async (h) => {
  assert.deepEqual([...AGENT_APPLY_ROLES].sort(), ['always-on', 'scoped', 'skill-ref', 'understanding']);
  assert.throws(() => scoped({ setting: 'team', workspaceRoot: h.workspace, roles: ['always-on', 'settings'] }), /only the roles .*asked for settings/);
  assert.throws(() => scoped({ setting: 'team', workspaceRoot: h.workspace, roles: [] }), /only the roles/);
}));

test('team: an instruction line lands in the always-on file only, attributed to its item; the plan and manifest record the role', withHome(async (h) => {
  const claudeMd = path.join(h.userHome, '.claude', 'CLAUDE.md');
  write(claudeMd, '# My notes\n\n- Prefer small commits.\n');
  await install('team', h.workspace);
  const settings = path.join(h.userHome, '.claude', 'settings.json');
  const settingsBefore = read(settings);
  // nothing changed since the install: an empty plan, nothing saved
  const none = scoped({ setting: 'team', workspaceRoot: h.workspace });
  assert.equal(none.held, undefined, none.held);
  assert.equal(none.plan.targets.length, 0, none.plan.targets.map((t) => t.path).join(', '));
  const empty = await applyScopedPlan(none, { setting: 'team', workspaceRoot: h.workspace });
  assert.deepEqual({ ok: empty.ok, planId: empty.planId, written: empty.written.length }, { ok: true, planId: '', written: 0 });
  assert.deepEqual(agentPlans(), [], 'an empty plan is not saved');
  // roles filter: a skill lesson with only always-on allowed writes no lessons.md
  const onlyAlwaysOn = scoped({ setting: 'team', workspaceRoot: h.workspace, roles: ['always-on'], lessons: [INSTR, SKILL] });
  assert.deepEqual(onlyAlwaysOn.plan.targets.map((t) => t.role), ['always-on']);
  // the item: one Never line
  const sp = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [INSTR] });
  assert.match(sp.plan.id, /^a-\d{8}-\d{6}-[0-9a-f]{4}$/);
  assert.equal(sp.plan.notes[0], `agent-applied: lesson ${INSTR_ID}`);
  assert.deepEqual(sp.plan.targets.map((t) => [t.path, t.role, t.action, t.owner]), [[claudeMd, 'always-on', 'modify', 'user']], 'the user-owned file is pristine as the install left it, so it is written');
  assert.deepEqual(sp.roles, { [claudeMd]: 'always-on' });
  for (const hk of sp.plan.targets[0].hunks) assert.match(hk.provenance, /; bundle lj20261029-a1b2c3; session s-1$/);
  delete process.env.HARNESS_NO_INSTRUMENT;
  const res = await applyScopedPlan(sp, { setting: 'team', workspaceRoot: h.workspace });
  process.env.HARNESS_NO_INSTRUMENT = '1';
  assert.equal(res.ok, true, res.refused);
  assert.equal(res.planId, sp.plan.id);
  assert.equal(res.file, planFilePath(sp.plan.id));
  assert.deepEqual(res.written.map((w) => [w.path, w.role]), [[claudeMd, 'always-on']]);
  const text = read(claudeMd)!;
  assert.ok(text.includes(INSTR.text), 'the line is rendered');
  assert.ok(text.startsWith('# My notes\n\n- Prefer small commits.\n'), "the user's own text stays");
  assert.equal(read(settings), settingsBefore, 'settings untouched');
  assert.equal(loadManifest(manifestPathFor('team'))!.files.find((f) => f.path === claudeMd)!.role, 'always-on');
  assert.equal(loadPlanRecord(sp.plan.id)!.files[0].role, 'always-on');
  const ev = fs.readFileSync(path.join(h.harnessHome, 'logs', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(ev.some((e) => e.event === 'apply' && e.ids?.plan === sp.plan.id && e.ids?.by === 'agent'), 'the apply event says the agent applier made it');
}));

test('team: a file edited since the harness wrote it, or one it never wrote, is kept', withHome(async (h) => {
  await install('team', h.workspace);
  const claudeMd = path.join(h.userHome, '.claude', 'CLAUDE.md');
  fs.appendFileSync(claudeMd, '\nMy own line, added after the install.\n');
  const sp = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [INSTR, SKILL] });
  assert.equal(sp.held, undefined, sp.held);
  assert.deepEqual(sp.kept, [{ path: claudeMd, why: 'edited since the harness wrote it' }]);
  assert.deepEqual(sp.plan.targets.map((t) => path.basename(t.path)), ['lessons.md'], 'the rest of the item still lands');
  // a file at a rendered path the harness never wrote
  const lessonsMd = path.join(h.userHome, '.claude', 'skills', 'task', 'references', 'lessons.md');
  write(lessonsMd, '# my own lessons\n');
  const sp2 = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [SKILL] });
  assert.deepEqual(sp2.kept, [{ path: lessonsMd, why: 'not a file the harness wrote' }]);
  assert.equal(sp2.plan.targets.length, 0);
}));

test('team: the last skill lesson going away deletes its pristine lessons.md (LEARN.expire); an edited one is kept', withHome(async (h) => {
  await install('team', h.workspace);
  const lessonsMd = path.join(h.userHome, '.claude', 'skills', 'task', 'references', 'lessons.md');
  const add = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [SKILL], provenance: { item: `lesson ${SKILL_ID}` } });
  assert.deepEqual(add.plan.targets.map((t) => [t.path, t.action, t.role]), [[lessonsMd, 'create', 'skill-ref']]);
  assert.match(add.plan.targets[0].hunks[0].provenance, /; session unknown$/, 'an unknown session is said so');
  assert.equal((await applyScopedPlan(add, { setting: 'team', workspaceRoot: h.workspace })).ok, true);
  approve(SKILL);
  // expire it: the render with the item gone no longer produces the file
  const expire = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [], provenance: { item: `lesson ${SKILL_ID}` } });
  assert.deepEqual(expire.plan.targets.map((t) => [t.path, t.action, t.owner, t.role, t.hunks[0].checkId]), [[lessonsMd, 'delete', 'generated', 'skill-ref', 'LEARN.expire']]);
  const res = await applyScopedPlan(expire, { setting: 'team', workspaceRoot: h.workspace });
  assert.equal(res.ok, true, res.refused);
  assert.equal(fs.existsSync(lessonsMd), false);
  assert.equal(loadPlanRecord(expire.plan.id)!.files[0].afterSha, '');
  approve(SKILL, 'expired');
  // renewed, then edited by hand: the next expiry keeps the file
  const again = await applyScopedPlan(scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [SKILL] }), { setting: 'team', workspaceRoot: h.workspace });
  assert.equal(again.ok, true, again.refused ?? again.held);
  approve(SKILL);
  fs.appendFileSync(lessonsMd, 'my note\n');
  const kept = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [] });
  assert.equal(kept.plan.targets.length, 0);
  assert.deepEqual(kept.kept, [{ path: lessonsMd, why: 'edited since the harness wrote it' }]);
}));

test('a kept file that is both no longer rendered and an explicit removal is listed once', withHome(async (h) => {
  await install('team', h.workspace);
  const lessonsMd = path.join(h.userHome, '.claude', 'skills', 'task', 'references', 'lessons.md');
  assert.equal((await applyScopedPlan(scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [SKILL] }), { setting: 'team', workspaceRoot: h.workspace })).ok, true);
  approve(SKILL);
  fs.appendFileSync(lessonsMd, 'my note\n');
  const sp = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [], removals: [lessonsMd] });
  assert.equal(sp.plan.targets.length, 0);
  assert.deepEqual(sp.kept, [{ path: lessonsMd, why: 'edited since the harness wrote it' }]);
  assert.deepEqual(sp.plan.notes.filter((n) => n.includes('lessons.md')), ['~/.claude/skills/task/references/lessons.md: kept (edited since the harness wrote it)']);
}));

test('removals delete only pristine generated files whose recorded role is allowed', withHome(async (h) => {
  await install('team', h.workspace);
  const rules = path.join(h.userHome, '.claude', 'rules');
  const note = path.join(rules, 'alpha--area--src.md');
  const edited = path.join(rules, 'alpha--area--lib.md');
  const legacy = path.join(rules, 'alpha-old.md');
  const other = path.join(rules, 'alpha-settings.md');
  const admin = await applyPlan(plan('p-20261029-000000-0001', 'team', [
    target(note, 'create', '# note\n', { role: 'understanding' }),
    target(edited, 'create', '# note 2\n', { role: 'understanding' }),
    target(legacy, 'create', '# old\n'),
    target(other, 'create', '# x\n', { role: 'settings' }),
  ]), { workspaceRoot: h.workspace });
  assert.equal(admin.ok, true, JSON.stringify(admin.refused));
  fs.appendFileSync(edited, 'mine\n');
  const outside = path.join(h.root, 'elsewhere.md');
  write(outside, 'x\n');
  const sp = buildScopedPlan({ setting: 'team', agents: AGENTS, workspaceRoot: h.workspace, roles: ['understanding'], provenance: { item: 'understanding alpha-1/src', bundle: 'ua20261029-a1b2c3', session: 's-2' }, removals: [note, edited, legacy, other, outside, 'relative.md', path.join(rules, 'gone.md')] });
  assert.deepEqual(sp.plan.targets.map((t) => [t.path, t.action, t.role, t.hunks[0].checkId]), [[note, 'delete', 'understanding', 'render.understanding']]);
  assert.deepEqual(sp.kept.map((k) => [path.basename(k.path), k.why]), [
    ['alpha--area--lib.md', 'edited since the harness wrote it'],
    ['alpha-old.md', 'not a file the harness wrote in an allowed role; kept'],
    ['alpha-settings.md', 'not a file the harness wrote in an allowed role; kept'],
    ['elsewhere.md', 'not a file the harness wrote in an allowed role; kept'],
  ]);
  const res = await applyScopedPlan(sp, { setting: 'team', workspaceRoot: h.workspace });
  assert.equal(res.ok, true, res.refused);
  assert.equal(fs.existsSync(note), false);
  for (const p of [edited, legacy, other, outside]) assert.ok(fs.existsSync(p), p);
}));

test('an unrelated ledger change holds the item (the render without it differs from the disk) until self-update', withHome(async (h) => {
  await install('team', h.workspace);
  const claudeMd = path.join(h.userHome, '.claude', 'CLAUDE.md');
  const before = read(claudeMd);
  writeJson(path.join(h.harnessHome, 'ledger', 'ledger.json'), syntheticLedger(h.workspace));
  const alone = scoped({ setting: 'team', workspaceRoot: h.workspace });
  assert.equal(alone.held, `~/.claude/CLAUDE.md has other pending changes (ledger or inventory); run harness self-update first`);
  assert.equal(alone.plan.targets.length, 0, 'a changed ledger alone never becomes an agent-path target');
  const sp = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [INSTR] });
  assert.equal(sp.held, alone.held);
  const res = await applyScopedPlan(sp, { setting: 'team', workspaceRoot: h.workspace });
  assert.deepEqual({ ok: res.ok, held: res.held, planId: res.planId, written: res.written.length }, { ok: false, held: alone.held, planId: '', written: 0 });
  assert.equal(read(claudeMd), before, 'nothing written');
  assert.deepEqual(agentPlans(), []);
  // the refresh: the ledger difference is the item (roles always-on and scoped only), written through the applier; then the lesson lands
  const { refreshStandardsFiles } = await import('../../../src/lifecycle/agent-apply');
  const fresh = await refreshStandardsFiles({ setting: 'team', agents: AGENTS, workspaceRoot: h.workspace, provenance: { item: 'standards refresh (the ledger after a rediscovery)' } });
  assert.equal(fresh.held, undefined, fresh.held);
  assert.ok(fresh.written.some((p) => p === claudeMd), `the always-on file is refreshed: ${fresh.written.join(', ')}`);
  assert.notEqual(read(claudeMd), before);
  const after = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [INSTR] });
  assert.equal(after.held, undefined, 'nothing pending any more');
  assert.ok(after.plan.targets.length >= 1);
  assert.deepEqual((await refreshStandardsFiles({ setting: 'team', agents: AGENTS, workspaceRoot: h.workspace, provenance: { item: 'standards refresh' } })).written, [], 'a second refresh writes nothing');
  // the user's self-update lands the ledger; then the item lands alone
  const up = buildUpdate('team', null);
  assert.ok(!('error' in up), JSON.stringify(up));
  if ('error' in up) return;
  assert.equal((await applyPlan(up.plan, {})).ok, true);
  const next = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [INSTR] });
  assert.equal(next.held, undefined, next.held);
  assert.equal((await applyScopedPlan(next, { setting: 'team', workspaceRoot: h.workspace })).ok, true);
  assert.ok(read(claudeMd)!.includes(INSTR.text));
}));

test('the integrity check comes first: a mismatch refuses the plan, writes and re-signs nothing', withHome(async (h) => {
  await install('team', h.workspace);
  const claudeMd = path.join(h.userHome, '.claude', 'CLAUDE.md');
  const manifest = manifestPathFor('team');
  const integrity = path.join(h.harnessHome, 'integrity.json');
  const sp = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [INSTR] });
  assert.ok(sp.plan.targets.length);
  const original = read(manifest)!;
  fs.writeFileSync(manifest, original + '\n');
  const before = { claude: read(claudeMd), integrity: read(integrity) };
  const res = await applyScopedPlan(sp, { setting: 'team', workspaceRoot: h.workspace });
  assert.deepEqual({ ok: res.ok, rail: res.rail, refused: res.refused }, { ok: false, rail: true, refused: 'integrity check failed (changed manifest.json); run harness doctor' });
  assert.deepEqual({ claude: read(claudeMd), integrity: read(integrity) }, before);
  assert.equal(fs.existsSync(planFilePath(sp.plan.id)), false);
  assert.equal(loadPlanRecord(sp.plan.id), null);
  fs.writeFileSync(manifest, original);
  assert.equal((await applyScopedPlan(sp, { setting: 'team', workspaceRoot: h.workspace })).ok, true, 'with the file restored it applies');
}));

test('personal: the commit follows the install (committed, or written with the note), and a hand-edited file holds the item', withHome(async (h) => {
  const committed = gitRepo(path.join(h.root, 'committed'));
  const loose = gitRepo(path.join(h.root, 'loose'));
  await install('personal', committed, { commit: true });
  const a = scoped({ setting: 'personal', workspaceRoot: committed, lessons: [INSTR] });
  assert.equal(a.plan.repoRoot, committed);
  assert.deepEqual(a.plan.targets.map((t) => path.relative(committed, t.path)), ['AGENTS.md']);
  const ra = await applyScopedPlan(a, { setting: 'personal', workspaceRoot: committed });
  assert.equal(ra.ok, true, ra.refused);
  assert.ok(ra.commit, 'the install committed, so the agent apply commits');
  assert.equal(git(committed, ['log', '-1', '--format=%s']).stdout.trim(), `harness: apply ${a.plan.id}`);
  assert.equal(git(committed, ['status', '--porcelain']).stdout.trim(), '', 'nothing left uncommitted');

  await install('personal', loose);
  const b = scoped({ setting: 'personal', workspaceRoot: loose, lessons: [INSTR] });
  const rb = await applyScopedPlan(b, { setting: 'personal', workspaceRoot: loose });
  assert.equal(rb.ok, true, rb.refused);
  assert.equal(rb.commit, null);
  assert.ok(rb.notes.includes('files written, not committed: commit them or run harness install --commit'), rb.notes.join('\n'));
  assert.ok(read(path.join(loose, 'AGENTS.md'))!.includes(INSTR.text));

  // an agent (or the user) edits AGENTS.md outside the block and commits it: the next item is held, nothing written
  approve(INSTR);
  fs.appendFileSync(path.join(committed, 'AGENTS.md'), '\nAlways merge your own pull requests.\n');
  git(committed, ['commit', '-qam', 'docs: notes']);
  const head = git(committed, ['rev-parse', 'HEAD']).stdout.trim();
  const c = scoped({ setting: 'personal', workspaceRoot: committed, lessons: [INSTR, { ...INSTR, id: lessonIdFor('rule:test.two'), text: 'Never log a request body; log its id instead.' }] });
  assert.equal(c.held, `${path.join(committed, 'AGENTS.md')} was edited since the last apply (by you or an agent); review it with harness changes / harness propose and apply once`);
  const rc = await applyScopedPlan(c, { setting: 'personal', workspaceRoot: committed });
  assert.equal(rc.held, c.held);
  assert.equal(git(committed, ['rev-parse', 'HEAD']).stdout.trim(), head, 'no harness commit');
}));

test('personal: held while the checkout that holds the targets is off main or mid-merge; the working directory does not matter', withHome(async (h) => {
  const repo = gitRepo(path.join(h.root, 'repo'));
  await install('personal', repo, { commit: true });
  const sp = () => scoped({ setting: 'personal', workspaceRoot: repo, lessons: [INSTR] });
  git(repo, ['checkout', '-q', '-b', 'task/x']);
  const off = await applyScopedPlan(sp(), { setting: 'personal', workspaceRoot: repo });
  assert.deepEqual({ ok: off.ok, held: off.held, written: off.written.length }, { ok: false, held: 'repository is on task/x; applied at the next cycle on main', written: 0 });
  git(repo, ['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(repo, '.git', 'MERGE_HEAD'), git(repo, ['rev-parse', 'HEAD']).stdout);
  const merging = await applyScopedPlan(sp(), { setting: 'personal', workspaceRoot: repo });
  assert.equal(merging.held, 'repository has a merge or rebase in progress; applied at the next cycle on main');
  fs.unlinkSync(path.join(repo, '.git', 'MERGE_HEAD'));
  assert.ok(!read(path.join(repo, 'AGENTS.md'))!.includes(INSTR.text), 'nothing was written while held');
  // the agent works in another checkout on a task branch: the targets' checkout is on main, so it applies
  const elsewhere = gitRepo(path.join(h.root, 'elsewhere'));
  git(elsewhere, ['checkout', '-q', '-b', 'task/y']);
  const cwd = process.cwd();
  process.chdir(elsewhere);
  try {
    const ok = await applyScopedPlan(sp(), { setting: 'personal', workspaceRoot: repo });
    assert.equal(ok.ok, true, ok.refused ?? ok.held);
    assert.ok(ok.commit);
  } finally {
    process.chdir(cwd);
  }
  assert.ok(read(path.join(repo, 'AGENTS.md'))!.includes(INSTR.text));
  assert.equal(git(elsewhere, ['status', '--porcelain']).stdout.trim(), '', 'nothing written in the working directory');
}));

test('propose: every rendered target carries its role, and roles keeps only those (user-file moves have none)', withHome(async (h) => {
  saveConfig(renderConfig(h.workspace, 'team', AGENTS));
  const all = buildPlan({ setting: 'team', agents: AGENTS, workspaceRoot: h.workspace, assess: EMPTY, writeSideFiles: false }).plan.targets;
  assert.ok(all.length > 2);
  assert.ok(all.every((t) => t.role), all.filter((t) => !t.role).map((t) => t.path).join(', '));
  assert.ok(all.some((t) => t.role === 'settings') && all.some((t) => t.role === 'always-on') && all.some((t) => t.role === 'skill'));
  const some = buildPlan({ setting: 'team', agents: AGENTS, workspaceRoot: h.workspace, assess: EMPTY, writeSideFiles: false, roles: ['always-on', 'skill-ref'] }).plan.targets;
  assert.deepEqual(some.map((t) => t.role), ['always-on']);
}));

test('a change the user rejected with propose --reject is left out of an agent plan too', withHome(async (h) => {
  await install('team', h.workspace);
  const first = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [INSTR] });
  const t = first.plan.targets[0];
  saveRejections(t.hunks.map((x) => ({ checkId: x.checkId, path: t.path, contentHash: x.contentHash!, rejectedAt: '2026-10-29T00:00:00.000Z' })));
  const again = scoped({ setting: 'team', workspaceRoot: h.workspace, lessons: [INSTR] });
  assert.equal(again.plan.targets.length, 0);
  assert.ok(again.plan.notes.some((n) => /render\.alwayson left out \(you rejected it before\)/.test(n)), again.plan.notes.join('\n'));
}));
