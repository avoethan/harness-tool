import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildPermissions, buildPermissionsByRail, codexRulesFile } from '../../../src/guard/permissions';
import { RAILS, GIT_DENY } from '../../../src/guard/rails';

const ROOTS = ['/home/u/.harness', '/home/u/.claude', '/home/u/.codex', '/home/u/.config/devin', '/opt/harness-pkg', '/home/u/.claude.json', 'C:\\Users\\u\\AppData\\Roaming\\devin'];

const CLAUDE_RULE_RE = /^(Bash|Edit|Write|Read|MultiEdit|NotebookEdit)\([^()]+\)$|^mcp__\*$/;
const DEVIN_RULE_RE = /^(Exec|Write|Read)\([^()]+\)$|^mcp__\*$/;
const CODEX_RULE_RE = /^prefix_rule\(pattern=\[("[^"]+"(, )?)+\], decision="(forbidden|allow|prompt)"(, justification="[^"]*")?\)$/;

test('every rail has at least one rule per agent (team setting)', () => {
  const by = buildPermissionsByRail({ setting: 'team', protectedRoots: ROOTS });
  for (const rail of RAILS) {
    const r = by[rail.id];
    assert.ok(r, rail.id);
    assert.ok(r.claude.length >= 1, `${rail.id} has no Claude rule`);
    assert.ok(r.devin.length >= 1, `${rail.id} has no Devin rule`);
    assert.ok(r.codex.length >= 1, `${rail.id} has no Codex rule`);
  }
});

test('personal setting: every setting-independent rail has rules; team-only rails are empty', () => {
  const by = buildPermissionsByRail({ setting: 'personal', protectedRoots: ROOTS });
  for (const rail of RAILS) {
    const r = by[rail.id];
    if (rail.settings === 'all') {
      assert.ok(r.claude.length >= 1 && r.devin.length >= 1 && r.codex.length >= 1, rail.id);
    } else {
      assert.equal(r.claude.length + r.devin.length + r.codex.length, 0, `${rail.id} should be empty in personal`);
    }
  }
});

test('harness pr is denied in the rendered rules of all three agents, in both settings', () => {
  for (const setting of ['team', 'personal'] as const) {
    const p = buildPermissions({ setting, protectedRoots: ROOTS, verificationAllow: [['harness', 'gate']], runsDir: '/home/u/.harness/runs' });
    assert.ok(p.claude.deny.includes('Bash(harness pr)') && p.claude.deny.includes('Bash(harness pr *)'), `claude ${setting}`);
    assert.ok(p.devin.deny.includes('Exec(harness pr)'), `devin ${setting}`);
    assert.ok(p.codex.rules.some((r) => r.includes('["harness", "pr"]') && r.includes('forbidden')), `codex ${setting}`);
    assert.ok(!p.claude.allow.some((a) => a.includes('harness pr')), `no allow for pr (${setting})`);
  }
});

test('harness github token is denied in the rendered rules of all three agents, in both settings; github status is an allow rule and never a deny or an ask', () => {
  for (const setting of ['team', 'personal'] as const) {
    const p = buildPermissions({ setting, protectedRoots: ROOTS, verificationAllow: [['harness', 'gate'], ['harness', 'github', 'status']], runsDir: '/home/u/.harness/runs' });
    assert.ok(p.claude.deny.includes('Bash(harness github token)') && p.claude.deny.includes('Bash(harness github token *)'), `claude ${setting}`);
    assert.ok(p.devin.deny.includes('Exec(harness github token)'), `devin ${setting}`);
    assert.ok(p.codex.rules.some((r) => r.includes('["harness", "github", "token"]') && r.includes('forbidden')), `codex ${setting}`);
    assert.ok(!p.claude.allow.some((a) => a.includes('harness github token')), `no allow for the token (${setting})`);
    assert.ok(p.claude.allow.includes('Bash(harness github status *)') && p.claude.allow.includes('Bash(harness github status)'), `claude allow ${setting}`);
    assert.ok(p.devin.allow.includes('Exec(harness github status)'), `devin allow ${setting}`);
    assert.ok(p.codex.rules.some((r) => r.includes('["harness", "github", "status"]') && r.includes('decision="allow"')), `codex allow ${setting}`);
    assert.ok(!p.claude.deny.includes('Bash(harness github)') && !p.claude.deny.includes('Bash(harness github *)') && !p.devin.deny.includes('Exec(harness github)'), `the whole github command is not denied (${setting})`);
    // Workstream R: `github review` asks (the review send); `github status` is still neither denied nor asked
    assert.ok(!p.claude.deny.some((d) => d.includes('harness github status')) && !p.claude.ask.some((a) => a.includes('harness github status')) && !p.devin.ask.some((a) => a.includes('harness github status')), `github status neither denied nor asked (${setting})`);
    assert.deepEqual(p.claude.ask.filter((a) => a.includes('harness github')), ['Bash(harness github review)', 'Bash(harness github review *)', 'Bash(harness github replies)', 'Bash(harness github replies *)'], `the only github asks are the two sends: a review, the replies (${setting})`);
    assert.deepEqual(p.devin.ask.filter((a) => a.includes('harness github')), ['Exec(harness github review)', 'Exec(harness github replies)'], `devin: the only github asks are the two sends (${setting})`);
    assert.ok(!p.claude.allow.includes('Bash(harness github *)') && !p.claude.allow.includes('Bash(harness github)'), `never the whole github command (${setting})`);
  }
});

test('harness jira token is denied and comment, create, update ask in the rendered rules of all three agents, in both settings (deny with jira.agentWrites user); the read and draft verbs and intake --jira stay unlisted', () => {
  for (const setting of ['team', 'personal'] as const) {
    const p = buildPermissions({ setting, protectedRoots: ROOTS, verificationAllow: [['harness', 'gate'], ['harness', 'jira', 'draft'], ['harness', 'jira', 'fetch']], runsDir: '/home/u/.harness/runs' });
    for (const w of ['token']) {
      assert.ok(p.claude.deny.includes(`Bash(harness jira ${w})`) && p.claude.deny.includes(`Bash(harness jira ${w} *)`), `claude ${setting} ${w}`);
      assert.ok(p.devin.deny.includes(`Exec(harness jira ${w})`), `devin ${setting} ${w}`);
      assert.ok(p.codex.rules.some((r) => r.includes(`["harness", "jira", "${w}"]`) && r.includes('forbidden')), `codex ${setting} ${w}`);
    }
    for (const w of ['comment', 'create', 'update']) {
      assert.ok(p.claude.ask.includes(`Bash(harness jira ${w})`) && p.claude.ask.includes(`Bash(harness jira ${w} *)`), `claude ask ${setting} ${w}`);
      assert.ok(!p.claude.deny.some((d) => d.includes(`harness jira ${w}`)), `claude: no deny for jira ${w} (${setting})`);
      assert.ok(p.devin.ask.includes(`Exec(harness jira ${w})`) && !p.devin.deny.includes(`Exec(harness jira ${w})`), `devin ask ${setting} ${w}`);
      assert.ok(p.codex.rules.some((r) => r.includes(`["harness", "jira", "${w}"]`) && r.includes('decision="prompt"')), `codex prompt ${setting} ${w}`);
      assert.ok(!p.codex.rules.some((r) => r.includes(`["harness", "jira", "${w}"]`) && r.includes('forbidden')), `codex: no forbidden for jira ${w} (${setting})`);
      assert.ok(!p.claude.allow.some((a) => a.startsWith(`Bash(harness jira ${w}`)), `no allow for jira ${w} (${setting})`);
    }
    const user = buildPermissions({ setting, protectedRoots: ROOTS, verificationAllow: [['harness', 'gate']], runsDir: '/home/u/.harness/runs', jiraAgentWrites: 'user' });
    for (const w of ['comment', 'create', 'update', 'token']) {
      assert.ok(user.claude.deny.includes(`Bash(harness jira ${w})`) && user.claude.deny.includes(`Bash(harness jira ${w} *)`), `user: claude deny ${setting} ${w}`);
      assert.ok(user.devin.deny.includes(`Exec(harness jira ${w})`), `user: devin deny ${setting} ${w}`);
      assert.ok(user.codex.rules.some((r) => r.includes(`["harness", "jira", "${w}"]`) && r.includes('forbidden')), `user: codex forbidden ${setting} ${w}`);
      assert.ok(!user.claude.ask.some((a) => a.includes(`harness jira ${w}`)), `user: no ask ${setting} ${w}`);
    }
    assert.ok(!p.claude.deny.includes('Bash(harness jira)') && !p.claude.deny.includes('Bash(harness jira *)'), `the whole jira command is no longer denied (${setting})`);
    assert.ok(!p.devin.deny.includes('Exec(harness jira)'), `devin: the whole jira command is no longer denied (${setting})`);
    assert.ok(!p.claude.deny.some((d) => d.includes('harness intake') || d.includes('harness jira fetch') || d.includes('harness jira show') || d.includes('harness jira draft')), `intake and the jira read/draft verbs are not denied (${setting})`);
    assert.ok(p.claude.allow.includes('Bash(harness jira draft *)') && p.claude.allow.includes('Bash(harness jira fetch *)'), `the allow-listed jira verbs render (${setting})`);
  }
});

test('Claude rules use the documented syntax', () => {
  const p = buildPermissions({ setting: 'team', protectedRoots: ROOTS, verificationAllow: [['npm', 'test'], ['harness', 'gate']], runsDir: '/home/u/.harness/runs' });
  for (const r of [...p.claude.deny, ...p.claude.allow]) assert.match(r, CLAUDE_RULE_RE, r);
  assert.ok(p.claude.deny.includes('Bash(git push --force *)'));
  assert.ok(p.claude.deny.includes('Bash(git push --force)'));
  assert.ok(p.claude.deny.includes('Bash(git push -f *)'));
  assert.ok(p.claude.deny.includes('Bash(git push *)'));
  assert.ok(p.claude.deny.includes('Bash(git rebase *)'));
  assert.ok(p.claude.deny.includes('Bash(git reset --hard *)'));
  assert.ok(p.claude.deny.includes('Bash(gh pr create *)'));
  assert.ok(p.claude.deny.includes('Edit(//home/u/.claude/**)'));
  assert.ok(p.claude.deny.includes('Write(//home/u/.harness/**)'));
  assert.ok(p.claude.deny.includes('Write(//home/u/.claude.json)'));
  assert.ok(p.claude.deny.includes('Edit(//C:/Users/u/AppData/Roaming/devin/**)'));
  assert.ok(p.claude.deny.includes('Read(**/.env)'));
  assert.ok(p.claude.deny.includes('Read(**/*.pem)'));
  assert.ok(p.claude.deny.includes('Write(.env)'));
  assert.ok(p.claude.deny.includes('Bash(claude --dangerously-skip-permissions *)'));
  assert.ok(p.claude.deny.includes('mcp__*'));
  assert.ok(p.claude.deny.includes('Edit(AGENTS.md)'));
  assert.ok(p.claude.allow.includes('Bash(npm test *)'));
  assert.ok(p.claude.allow.includes('Bash(harness gate)'));
  assert.ok(p.claude.allow.includes('Read(//home/u/.harness/runs/**)'));
  for (const r of p.claude.deny) {
    if (/^(Edit|Write|Read|MultiEdit|NotebookEdit)\(\/\//.test(r)) assert.doesNotMatch(r, /\\/, 'absolute paths use forward slashes: ' + r);
    assert.doesNotMatch(r, /\(\/[^/]/, 'absolute paths start with //: ' + r);
  }
  assert.equal(new Set(p.claude.deny).size, p.claude.deny.length, 'no duplicates');
});

test('Devin rules use Exec/Write/Read with absolute paths', () => {
  const p = buildPermissions({ setting: 'team', protectedRoots: ROOTS, verificationAllow: [['sqlcmd']], runsDir: '/home/u/.harness/runs' });
  for (const r of [...p.devin.deny, ...p.devin.ask, ...p.devin.allow]) assert.match(r, DEVIN_RULE_RE, r);
  assert.ok(p.devin.deny.includes('Exec(git push --force)'));
  assert.ok(p.devin.deny.includes('Exec(git push)'));
  assert.ok(p.devin.deny.includes('Exec(gh pr create)'));
  assert.ok(p.devin.deny.includes('Write(/home/u/.harness/**)'));
  assert.ok(p.devin.deny.includes('Write(/home/u/.claude.json)'));
  assert.ok(p.devin.deny.includes('Write(C:/Users/u/AppData/Roaming/devin/**)'));
  assert.ok(p.devin.deny.includes('Read(**/*.pem)'));
  assert.ok(p.devin.ask.includes('Exec(sqlcmd)'));
  assert.ok(p.devin.allow.includes('Exec(sqlcmd)'));
  assert.ok(p.devin.allow.includes('Read(/home/u/.harness/runs/**)'));
  for (const r of p.devin.deny) if (r.startsWith('Write(/')) assert.doesNotMatch(r, /\\/);
});

test('Codex rules are prefix_rule lines with decision forbidden', () => {
  const p = buildPermissions({ setting: 'team', protectedRoots: ROOTS, verificationAllow: [['npm', 'test']] });
  for (const r of p.codex.rules) assert.match(r, CODEX_RULE_RE, r);
  assert.ok(p.codex.rules.some((r) => r.startsWith('prefix_rule(pattern=["git", "push", "--force"], decision="forbidden"')));
  assert.ok(p.codex.rules.some((r) => r.startsWith('prefix_rule(pattern=["git", "push"], decision="forbidden"')));
  assert.ok(p.codex.rules.some((r) => r.startsWith('prefix_rule(pattern=["git", "rebase"], decision="forbidden"')));
  assert.ok(p.codex.rules.some((r) => r.startsWith('prefix_rule(pattern=["npm", "test"], decision="allow"')));
  const file = codexRulesFile({ setting: 'personal', protectedRoots: ROOTS });
  assert.ok(file.startsWith('#'));
  assert.ok(file.includes('"git", "push", "--force"'));
  assert.ok(!file.includes('"git", "push"], decision="forbidden"'), 'personal setting allows plain push');
});

test('every GIT_DENY spec reaches all three dialects', () => {
  const by = buildPermissionsByRail({ setting: 'team', protectedRoots: ROOTS });
  for (const spec of GIT_DENY) {
    const bucket = by[spec.rail];
    for (const prefix of spec.prefixes) {
      const p = prefix.join(' ');
      assert.ok(bucket.claude.includes(`Bash(${p} *)`), `${spec.id} claude ${p}`);
      assert.ok(bucket.devin.includes(`Exec(${p})`), `${spec.id} devin ${p}`);
      assert.ok(bucket.codex.some((r) => r.includes(prefix.map((w) => JSON.stringify(w)).join(', '))), `${spec.id} codex ${p}`);
    }
  }
});

test('rules never contain setup-specific tokens and are deterministic', () => {
  const a = JSON.stringify(buildPermissions({ setting: 'team', protectedRoots: ROOTS }));
  const b = JSON.stringify(buildPermissions({ setting: 'team', protectedRoots: ROOTS }));
  assert.equal(a, b);
  assert.doesNotMatch(a, /undefined|null/);
});

test('jira.agentWrites user in the config reaches the rendered rules of every agent (deny), and prompt (the default) renders ask/prompt rules', async () => {
  const { context } = await import('../render/helpers');
  const { renderPermissions } = await import('../../../src/render/permissions');
  const { allRepoFacts } = await import('../../../src/render/model');
  const { defaultConfig } = await import('../../../src/lib/config');
  for (const setting of ['team', 'personal'] as const) {
    const ctx = context(setting, ['claude', 'devin', 'codex']);
    const user = renderPermissions({ ...ctx, config: { ...defaultConfig({ setting, workspaceRoot: ctx.workspaceRoot }), jira: { agentWrites: 'user' } } }, allRepoFacts(ctx));
    assert.ok(user.rules.claude.deny.includes('Bash(harness jira create *)') && !user.claudeAsk.some((a) => a.includes('harness jira create')), `${setting}: user -> deny`);
    assert.ok(user.rules.devin.deny.includes('Exec(harness jira comment)') && !user.rules.devin.ask.includes('Exec(harness jira comment)'), `${setting}: devin user -> deny`);
    assert.ok(user.codexRules.includes('["harness", "jira", "update"], decision="forbidden"'), `${setting}: codex user -> forbidden`);
    const prompt = renderPermissions({ ...ctx, config: defaultConfig({ setting, workspaceRoot: ctx.workspaceRoot }) }, allRepoFacts(ctx));
    assert.ok(prompt.claudeAsk.includes('Bash(harness jira create *)') && !prompt.rules.claude.deny.includes('Bash(harness jira create *)'), `${setting}: default -> ask`);
    assert.ok(prompt.rules.devin.ask.includes('Exec(harness jira comment)'), `${setting}: devin default -> ask`);
    assert.ok(prompt.codexRules.includes('["harness", "jira", "update"], decision="prompt"'), `${setting}: codex default -> prompt`);
  }
});
