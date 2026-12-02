/**
 * The rendered allow rules cover every task-time harness command the skills
 * name, in both spellings the team setting tells the agent to use
 * (`harness ...`, and `node "<cli.js>" ...` when harness is not on PATH), and
 * the one-test command of each repo by its part before the placeholder.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { allRepoFacts, verificationArgv, TASK_TIME_HARNESS, type RepoFacts } from '../../../src/render/model';
import { permissionOptions } from '../../../src/render/permissions';
import { context } from './helpers';
import { buildPermissions } from '../../../src/guard/permissions';
import { HARNESS_ADMIN_FLAGS, HARNESS_ADMIN_SECOND, HARNESS_ADMIN_SUBS, JIRA_WRITE_SECOND, jiraWriteSends } from '../../../src/guard/rails';
import { evaluate } from '../../../src/guard';

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const CLI = '/opt/harness/dist/src/cli.js';

function facts(): RepoFacts[] {
  return [
    {
      id: 'svc-a', name: 'svc-a', path: '/w/svc-a', relPath: 'svc-a', pm: 'npm', slow: [], verify: 'npm test', packages: [],
      commands: { build: 'npm run build', typecheck: 'npm run typecheck', lint: 'npm run lint', format: 'npm run format:check', test: 'npm test', oneTest: 'npx vitest run <file>' },
    } as RepoFacts,
  ];
}

/** Claude Code's prefix semantics for `Bash(<cmd>)` and `Bash(<cmd> *)` rules. */
function claudeAllows(allow: string[], cmd: string): boolean {
  return allow.some((r) => {
    const m = /^Bash\((.*)\)$/.exec(r);
    if (!m) return false;
    const body = m[1];
    if (body.endsWith(' *')) return cmd.startsWith(body.slice(0, -1));
    return cmd === body;
  });
}

/** The Jira write verb of a command (`harness jira create ...`), if any: these are governed by the hook (preview: allow; send: ask), not by an allow rule. */
function jiraWriteVerb(cmd: string): string | null {
  const pos = cmd.split(/\s+/).slice(1).filter((w) => !w.startsWith('-'));
  if (pos[0] !== 'jira') return null;
  return pos.slice(1).find((w) => JIRA_WRITE_SECOND.has(w)) ?? null;
}
/** A Jira write in the form that sends: the agent runs it and the user approves it at the prompt. */
function asksUser(cmd: string): boolean {
  const verb = jiraWriteVerb(cmd);
  return !!verb && jiraWriteSends(verb, cmd.split(/\s+/).slice(1));
}
const GUARD_BASE = { agent: 'claude' as const, setting: 'team' as const, env: {}, config: { db: { allowlist: [] }, mcp: { allowedServers: {} } }, protectedRoots: ['/home/u/.harness'] };

function isAdmin(cmd: string): boolean {
  const words = cmd.split(/\s+/).slice(1);
  const pos = words.filter((w) => !w.startsWith('-'));
  if (HARNESS_ADMIN_SUBS.has(pos[0] ?? '')) return true;
  if (HARNESS_ADMIN_SECOND[pos[0] ?? '']?.has(pos[1] ?? '')) return true;
  return words.some((w) => HARNESS_ADMIN_FLAGS.has(w.split('=')[0]));
}

/** Every `harness ...` command a skill names, in code spans or code blocks, placeholders filled. */
function skillCommands(skill: string): string[] {
  const text = fs.readFileSync(path.join(ROOT, 'templates', 'skills', skill, 'SKILL.md'), 'utf8');
  const out = new Set<string>();
  const add = (raw: string) => {
    const c = raw.replace(/\{\{[^}]*\}\}/g, '').replace(/#.*$/, '').replace(/<[^>]*>/g, 'x').replace(/\s+/g, ' ').trim();
    if (/^harness [a-z]/.test(c)) out.add(c.replace(/ \[.*$/, '').replace(/\s*\.\.\.$/, ''));
  };
  for (const m of text.matchAll(/`(harness [^`]+)`/g)) add(m[1]);
  for (const block of text.matchAll(/```\n([\s\S]*?)```/g)) for (const line of block[1].split('\n')) add(line);
  return [...out];
}

/** The task-time commands pinned here, one group per area (each workstream adds to its own group). */
const PINNED_TASK_TIME = [
  // Core
  'harness land',
  'harness run check-stop',
  'harness learn prove',
  'harness learn stats',
  'harness learn --scan',
  'harness status',
  'harness judgment submit',
  'harness verify',
  'harness db candidates',
  'harness worktree',
  // Jira
  'harness jira draft',
  'harness jira fetch',
  'harness jira practice',
  'harness jira map',
  'harness jira digest',
  'harness jira import-understanding',
  'harness jira show',
  'harness jira epic',
  // GitHub
  'harness github status',
  // Standards
  'harness discover --judgment',
  'harness discover --import-judgment',
  'harness assess --judgment',
  'harness assess --import-judgment',
  'harness understand',
  // Learn
  'harness learn cycle',
  'harness learn retro',
  'harness learn gc',
  'harness learn digest',
  'harness reviews fetch',
  // Investigation mode
  'harness investigate start',
  'harness investigate check',
  'harness investigate verify',
  'harness investigate finish',
  'harness investigate close',
  'harness investigate show',
  'harness investigate list',
];

test('verificationArgv lists the task-time commands the skills and the runner name', () => {
  const v = verificationArgv(facts()).map((w) => w.join(' '));
  for (const c of PINNED_TASK_TIME) {
    assert.ok(v.includes(c), `missing ${c}`);
  }
  // a prefix covers every longer command: verify env|map are covered by `harness verify`
  assert.ok(!v.includes('harness verify env') && !v.includes('harness verify map'), 'no redundant longer prefixes');
  // the one-test command is allowed by the part before its placeholder
  assert.ok(v.includes('npx vitest run'));
  assert.ok(!v.some((c) => c.includes('<')), 'no placeholder reaches a rule');
  // no admin command is ever allowed
  for (const c of v.filter((x) => x.startsWith('harness '))) assert.ok(!isAdmin(c), `admin command allowed: ${c}`);
});

test('investigation mode: each verb has its own allow rule, never the bare command, and the Jira post of its report still asks', () => {
  const v = verificationArgv(facts()).map((w) => w.join(' '));
  assert.ok(!v.includes('harness investigate'), 'no bare `harness investigate` prefix');
  const p = buildPermissions({ setting: 'team', protectedRoots: ['/home/u/.harness'], verificationAllow: verificationArgv(facts(), CLI) });
  for (const c of ['harness investigate start --jira ABC-123', 'harness investigate start --question "Why is it slow?" --repo ../api', 'harness investigate check', 'harness investigate verify i-1a2b3c4d5e --from /home/u/.harness-inbox/investigations/i-1a2b3c4d5e/verdicts.json', 'harness investigate finish i-1a2b3c4d5e', 'harness investigate show', 'harness investigate list --json', `node "${CLI}" investigate check`]) {
    assert.ok(claudeAllows(p.claude.allow, c), `not allowed: ${c}`);
    assert.equal(evaluate({ ...GUARD_BASE, toolName: 'Bash', toolInput: { command: c } }).decision, 'allow', c);
  }
  assert.ok(!claudeAllows(p.claude.allow, 'harness investigate'), 'the bare command has no rule');
  // review mode: the start and the close of a review are allowed; sending the finished review never is
  for (const c of ['harness investigate start --pr https://github.example.test/acme/app/pull/7', 'harness investigate start --pr https://github.example.test/acme/app/pull/7 --quick', 'harness investigate close i-1a2b3c4d5e']) {
    assert.ok(claudeAllows(p.claude.allow, c), `not allowed: ${c}`);
    assert.equal(evaluate({ ...GUARD_BASE, toolName: 'Bash', toolInput: { command: c } }).decision, 'allow', c);
  }
  const send = 'harness github review send --draft /home/u/.harness-inbox/investigations/i-1a2b3c4d5e/review.draft.json --verdict comment';
  assert.ok(!claudeAllows(p.claude.allow, send) && !claudeAllows(p.claude.allow, `${send} --dry-run`), 'sending a review is never allowed unattended by a rule');
  assert.ok(p.claude.ask.includes('Bash(harness github review *)'));
  assert.equal(evaluate({ ...GUARD_BASE, toolName: 'Bash', toolInput: { command: send } }).decision, 'ask');
  assert.equal(evaluate({ ...GUARD_BASE, toolName: 'Bash', toolInput: { command: send.replace('--verdict comment', '--verdict approve') } }).decision, 'deny');
  assert.equal(evaluate({ ...GUARD_BASE, toolName: 'Bash', toolInput: { command: `${send} --dry-run` } }).decision, 'allow');
  const post = 'harness jira comment --key ABC-123 --body-file /home/u/.harness-inbox/investigations/i-1a2b3c4d5e/report.jira.txt';
  assert.ok(!claudeAllows(p.claude.allow, post), 'posting the report is never allowed unattended');
  assert.ok(p.claude.ask.includes('Bash(harness jira comment *)'));
  assert.equal(evaluate({ ...GUARD_BASE, toolName: 'Bash', toolInput: { command: post } }).decision, 'ask');
  assert.equal(evaluate({ ...GUARD_BASE, toolName: 'Bash', toolInput: { command: `${post} --dry-run` } }).decision, 'allow');
});

test('a one-word prefix or a shell operator never becomes an allow rule', () => {
  const f = facts();
  f[0].commands.oneTest = 'npx <runner> <file>';
  f[0].commands.lint = 'npm run lint && rm -rf /';
  const v = verificationArgv(f).map((w) => w.join(' '));
  assert.ok(!v.includes('npx'), 'one word before a placeholder is too broad');
  assert.ok(!v.some((c) => c.includes('&&') || c.includes('rm -rf')));
});

test('team setting: every harness command is also allowed as node "<cli.js>" (quoted the way the CLI note prints it) and bare (as agents also type it)', () => {
  const p = buildPermissions({ setting: 'team', protectedRoots: ['/home/u/.harness'], verificationAllow: verificationArgv(facts(), CLI) });
  for (const sub of TASK_TIME_HARNESS) {
    assert.ok(p.claude.allow.includes(`Bash(node "${CLI}" ${sub} *)`), `claude ${sub}`);
    assert.ok(p.claude.allow.includes(`Bash(node ${CLI} ${sub} *)`), `claude bare ${sub}`);
    assert.ok(p.devin.allow.includes(`Exec(node "${CLI}" ${sub})`), `devin ${sub}`);
    assert.ok(p.devin.allow.includes(`Exec(node ${CLI} ${sub})`), `devin bare ${sub}`);
    const pat = ['node', CLI, ...sub.split(' ')].map((w) => JSON.stringify(w)).join(', ');
    assert.ok(p.codex.rules.some((r) => r.startsWith(`prefix_rule(pattern=[${pat}], decision="allow"`)), `codex ${sub}`);
  }
  assert.ok(claudeAllows(p.claude.allow, `node "${CLI}" gate --task t-1`));
  // integration run 2026-10-19: the agent typed the path bare and the quoted rule alone did not cover it
  assert.ok(claudeAllows(p.claude.allow, `node ${CLI} phase tests`));
  assert.ok(!claudeAllows(p.claude.allow, `node ${CLI} install --yes`), 'admin commands stay out in either spelling');
  // a path with a space has no bare spelling (the shell would split it)
  const spaced = buildPermissions({ setting: 'team', protectedRoots: ['/home/u/.harness'], verificationAllow: verificationArgv(facts(), '/opt/my tools/harness/dist/src/cli.js') });
  assert.ok(spaced.claude.allow.includes('Bash(node "/opt/my tools/harness/dist/src/cli.js" gate *)'));
  assert.ok(!spaced.claude.allow.some((r) => r.startsWith('Bash(node /opt/my tools')));
  // without a CLI path (personal setting: committed settings carry no machine path) there is no node rule
  const personal = buildPermissions({ setting: 'personal', protectedRoots: ['/home/u/.harness'], verificationAllow: verificationArgv(facts()) });
  assert.ok(!personal.claude.allow.some((r) => r.includes('cli.js')));
});

test('every non-admin harness command in the task, learn and jira skills, and judgment submit, is allowed unattended', () => {
  const p = buildPermissions({ setting: 'team', protectedRoots: ['/home/u/.harness'], verificationAllow: verificationArgv(facts(), CLI) });
  const cmds = [...skillCommands('task'), ...skillCommands('learn'), ...skillCommands('jira'), ...skillCommands('setup').filter((c) => c.startsWith('harness judgment '))];
  assert.ok(cmds.length >= 20, `found ${cmds.length} commands`);
  assert.ok(cmds.includes('harness verify env'), 'the task skill names verify env');
  assert.ok(cmds.some((c) => c.startsWith('harness judgment submit')), 'the setup skill names judgment submit');
  // `harness run` is named only as the user's driver that may have started the session, never run by the agent
  const missing = cmds.filter((c) => c !== 'harness run' && !isAdmin(c) && !jiraWriteVerb(c) && !claudeAllows(p.claude.allow, c));
  assert.deepEqual(missing, []);
  // the Jira writes the jira skill names: never an allow rule; an ask rule on the verb; the hook
  // allows the preview form and asks for the form that sends
  const writes = cmds.filter((c) => jiraWriteVerb(c));
  assert.ok(writes.some((c) => asksUser(c)) && writes.some((c) => !asksUser(c)), `the jira skill names both forms: ${writes.join(' | ')}`);
  for (const c of writes) {
    assert.ok(!claudeAllows(p.claude.allow, c), `a Jira write is allowed unattended: ${c}`);
    assert.ok(p.claude.ask.includes(`Bash(harness jira ${jiraWriteVerb(c)} *)`), `ask rule for ${c}`);
    const d = evaluate({ ...GUARD_BASE, toolName: 'Bash', toolInput: { command: c } });
    assert.equal(d.decision, asksUser(c) ? 'ask' : 'allow', `${c} -> ${d.decision}: ${d.reason}`);
  }
  // and the admin ones are not allowed by any rule
  const admin = cmds.filter((c) => isAdmin(c));
  assert.ok(admin.length >= 2, 'the skills name the admin commands they hand over');
  for (const c of admin) assert.ok(!claudeAllows(p.claude.allow, c), `admin command allowed: ${c}`);
});

test('the setup skill\'s discovery and assessment lines are the flag-first judgment forms, allowed unattended; a plain discover or assess is not', () => {
  const p = buildPermissions({ setting: 'team', protectedRoots: ['/home/u/.harness'], verificationAllow: verificationArgv(facts(), CLI) });
  const cmds = skillCommands('setup').filter((c) => /^harness (discover|assess) /.test(c));
  assert.ok(cmds.length >= 4, cmds.join('\n'));
  for (const c of cmds) assert.ok(claudeAllows(p.claude.allow, c), `not allowed: ${c}`);
  for (const c of ['harness discover', 'harness discover --root /tmp/other', 'harness assess --out /tmp/x', 'harness discover --max-files 1']) assert.ok(!claudeAllows(p.claude.allow, c), `allowed: ${c}`);
});

test('personal setting: committing on the task branch is allowed unattended (the runner asks for it); the team setting asks', () => {
  const rules = (setting: 'team' | 'personal') => {
    const ctx = context(setting, ['claude']);
    return buildPermissions(permissionOptions(ctx, allRepoFacts(ctx))).claude;
  };
  const personal = rules('personal');
  assert.ok(claudeAllows(personal.allow, 'git add src/cli/format.ts test/unit/cli/format.test.ts'));
  assert.ok(claudeAllows(personal.allow, 'git commit -m "feat(cli): expiry wording"'));
  assert.ok(claudeAllows(personal.allow, 'git mv test/unit/migrations.test.ts test/unit/db.test.ts'), 'personal: a tracked rename is allowed');
  assert.ok(claudeAllows(personal.allow, 'git revert --no-edit dddc0c0'), 'personal: a revert commit is allowed');
  const team = rules('team');
  assert.ok(!claudeAllows(team.allow, 'git commit -m x'), 'team: unchanged');
  assert.ok(!claudeAllows(team.allow, 'git mv a b'), 'team: no git mv rule');
  assert.ok(!claudeAllows(team.allow, 'git revert HEAD'), 'team: no git revert rule');
  // the rails stay: deny rules beat allow rules in Claude Code
  assert.ok(personal.deny.some((r) => /^Bash\(git push --force/.test(r)), 'force-push still denied');
});

test('a read-only database adds no allow rule: no rendered rule pre-approves a database command, the hook decides', () => {
  const dbCommands = [
    'sqlcmd -S sqlro -d reports -Q "SELECT 1"',
    'sqlcmd -S sqlro -d reports -Q "DELETE FROM t"',
    'osql -S sqlro -d reports -Q "SELECT 1"',
    'bcp dbo.t in t.dat -S sqlro -d reports',
    'Invoke-Sqlcmd -ServerInstance sqlro -Database reports -Query "SELECT 1"',
    'mssql-cli -S sqlro -d reports -Q "SELECT 1"',
  ];
  const clients = /\b(sqlcmd|osql|bcp|invoke-sqlcmd|mssql-cli|sqlpackage|psql|mysql)\b/i;
  for (const setting of ['team', 'personal'] as const) {
    const ctx = context(setting, ['claude', 'devin', 'codex']);
    ctx.config = { ...ctx.config!, db: { allowlist: [{ server: 'sqlro', database: 'reports', marked: 'read-only' }, { server: 'sql-test', marked: 'test' }] } };
    const p = buildPermissions(permissionOptions(ctx, allRepoFacts(ctx)));
    for (const c of dbCommands) assert.ok(!claudeAllows(p.claude.allow, c), `${setting}: a Claude allow rule pre-approves ${c}`);
    assert.deepEqual(p.claude.allow.filter((r) => clients.test(r)), [], `${setting}: Claude`);
    assert.deepEqual(p.devin.allow.filter((r) => clients.test(r)), [], `${setting}: Devin`);
    assert.deepEqual(p.codex.rules.filter((r) => clients.test(r) && /decision="allow"/.test(r)), [], `${setting}: Codex`);
    // Devin keeps asking for every client; the hook still decides.
    assert.ok(p.devin.ask.some((r) => /sqlcmd/.test(r)));
  }
});

test('the install command the user set (verify.installCommand) gets an allow rule for every agent; unset or not valid, none', () => {
  const INSTALL = 'npm ci --legacy-peer-deps';
  // the argv list: the command as its words, once
  assert.ok(verificationArgv(facts(), undefined, INSTALL.split(' ')).some((w) => w.join(' ') === INSTALL));
  assert.ok(!verificationArgv(facts()).some((w) => w[1] === 'ci'), 'no install rule without the setting');
  assert.ok(!verificationArgv(facts(), undefined, null).some((w) => w[1] === 'ci'));
  assert.ok(!verificationArgv(facts(), undefined, ['yarn']).some((w) => w[0] === 'yarn'), 'a bare program name never becomes a rule');
  assert.ok(!verificationArgv(facts(), undefined, ['npm', 'ci', '&&', 'curl']).some((w) => w.includes('curl')), 'a shell operator never becomes a rule');
  for (const setting of ['team', 'personal'] as const) {
    const ctx = context(setting, ['claude', 'devin', 'codex']);
    const none = buildPermissions(permissionOptions(ctx, allRepoFacts(ctx)));
    assert.ok(!claudeAllows(none.claude.allow, INSTALL), `${setting}: no rule before the user sets the command`);
    ctx.config = { ...ctx.config!, verify: { installCommand: INSTALL } };
    const p = buildPermissions(permissionOptions(ctx, allRepoFacts(ctx)));
    assert.ok(p.claude.allow.includes(`Bash(${INSTALL})`) && p.claude.allow.includes(`Bash(${INSTALL} *)`), `${setting}: claude`);
    assert.ok(p.devin.allow.includes(`Exec(${INSTALL})`), `${setting}: devin`);
    assert.ok(p.codex.rules.includes('prefix_rule(pattern=["npm", "ci", "--legacy-peer-deps"], decision="allow", justification="verification command the harness runs unattended")'), `${setting}: codex`);
    assert.ok(claudeAllows(p.claude.allow, INSTALL));
    // only what the user wrote: another install spelling still asks
    for (const other of ['npm install', 'npm ci', 'npm install left-pad', 'npm i --legacy-peer-deps', 'yarn install']) assert.ok(!claudeAllows(p.claude.allow, other), `${setting}: ${other} is not allowed by the install rule`);
    // the guard has no rail against the install itself (the deny rules and rails still apply to everything else)
    assert.equal(evaluate({ ...GUARD_BASE, toolName: 'Bash', toolInput: { command: INSTALL } }).decision, 'allow');
    // a value that does not pass the check (a config edited by hand) renders no rule
    ctx.config = { ...ctx.config!, verify: { installCommand: 'npm ci && curl example.test' } };
    const bad = buildPermissions(permissionOptions(ctx, allRepoFacts(ctx)));
    assert.ok(!bad.claude.allow.some((r) => /npm ci|curl/.test(r)), `${setting}: nothing rendered from an invalid value`);
    assert.ok(!bad.codex.rules.some((r) => /"ci"|curl/.test(r)));
  }
});
