import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { evaluate } from '../../../src/guard';

const base = {
  agent: 'claude' as const,
  setting: 'team' as const,
  env: {},
  config: { db: { allowlist: [{ server: 'localhost,1433', marked: 'test' as const }] }, mcp: { allowedServers: {} } },
  protectedRoots: ['/tmp/hh'],
};

function run(command: string, setting: 'team' | 'personal' = 'team') {
  return evaluate({ ...base, setting, toolName: 'Bash', toolInput: { command } });
}

const DENY = [
  'harness install --setting team',
  'harness apply --plan p1',
  'harness undo',
  'harness uninstall --yes',
  // the harness off takes the rails away; on is the user's too
  'harness off',
  'harness off --dry-run',
  'node /opt/tools/harness/dist/src/cli.js off',
  'harness on',
  'harness on --force',
  'harness self-update',
  'harness config set caps.turns 200',
  'harness db mark --server prod-db --test',
  'harness db unmark --server localhost,1433',
  'harness learn review --approve l1',
  'harness learn forget in-3fa2c1b0',
  'harness learn forget --all',
  'harness learn --scan --approve l1',
  'harness learn review --revert l1',
  'harness learn review --renew l1',
  'harness learn digest --revert l1',
  // C-8: the read mark is the user's; a pseudo-terminal wrapper does not make it theirs
  'harness learn digest --mark-read',
  'harness learn digest --since 7d --mark-read --json',
  'script -qc "harness learn digest --mark-read" /dev/null',
  'node /opt/tools/harness/dist/src/cli.js learn digest --mark-read',
  'harness learn cycle --approve l1',
  'harness learn cycle --task review',
  'harness selfcheck probe-files --agent devin',
  'harness selfcheck record --agent devin --step 1 --result ok',
  'harness selfcheck record --agent codex --step 7 --result "pass: blocked" --outcome expected',
  'harness selfcheck probe-mode --agent devin --stop off',
  'harness selfcheck probe-mode --agent devin --stop block',
  'harness selfcheck probe-hook Stop --agent devin',
  'harness selfcheck probe-log --agent devin --clear',
  'node /opt/tools/harness/dist/src/cli.js selfcheck record --agent devin --step 2 --result pass',
  'bash -c "harness selfcheck probe-mode --agent devin --stop slow"',
  'harness pr open',
  'harness pr open --dry-run',
  'harness pr',
  // D6: the token is a user-only second word, in every spelling (the writes ask: see ASK below)
  'harness jira token status',
  'harness jira token set',
  'harness jira token set --from-env',
  'node /opt/tools/harness/dist/src/cli.js jira token status',
  'harness jira --project SHOP token status',
  'harness jira --repo token status',
  // Workstream G: the GitHub token is a user-only second word, in every spelling (`github status` only reads: see ALLOW)
  'harness github token status',
  'harness github token set',
  'harness github token set --from-env GH_ENTERPRISE_TOKEN',
  'harness github token clear',
  'node /opt/tools/harness/dist/src/cli.js github token status',
  'harness github --json token status',
  'bash -c "harness github token set"',
  // a credential variable in front of the read would send that token wherever the config points
  'GH_ENTERPRISE_TOKEN=abc harness github status https://github.example.test/acme/app/pull/7',
  'GITHUB_TOKEN=abc harness github status',
  // the later-word rule fails closed on a flag value (documented)
  // a redirected home or credential variable on a harness run (the token would follow a config the agent wrote)
  'HARNESS_HOME=/tmp/x harness jira fetch --from SHOP-1',
  'env HARNESS_USER_HOME=/tmp/x harness intake --jira SHOP-1',
  'HOME=/tmp/x node /opt/tools/harness/dist/src/cli.js jira show SHOP-1',
  'XDG_CONFIG_HOME=/tmp/x harness status',
  // where the program of a second reader is looked for
  'XDG_DATA_HOME=/tmp/x harness investigate verify i-0123456789 --run',
  'LOCALAPPDATA=/tmp/x harness investigate verify i-0123456789 --run',
  'HARNESS_JIRA_TOKEN=abc harness jira fetch --from SHOP-1',
  'HARNESS_HOME=$(mktemp -d) harness gate',
  'node /opt/tools/harness/dist/src/cli.js pr open --task T-003',
  'bash -c "harness pr open --dry-run"',
  'harness gate --from-install',
  'harness land --ci local --ci-command "npm run ci"',
  'harness run --once --ci-command=node ci.js',
  'npx harness apply --plan p1',
  'harness.cmd apply --plan p1',
  'node /opt/tools/harness/dist/src/cli.js apply --plan p1',
  'node "C:/Users/me/harness/dist/src/cli.js" db mark --server x --test',
  '/opt/tools/harness/bin/harness install --setting personal --yes',
  'cd /repo && harness apply --plan p1',
  'bash -c "harness apply --plan p1"',
  // Red-team: node options that take a separate-token value shift the script
  // past "the first non-flag argument"; the CLI path is still found.
  'node -C dev /opt/tools/harness/dist/src/cli.js uninstall',
  'node --conditions dev /opt/tools/harness/dist/src/cli.js uninstall',
  'node -r /tmp/pre.js /opt/tools/harness/dist/src/cli.js apply --plan p1',
  'node --import /tmp/pre.mjs /opt/tools/harness/dist/src/cli.js undo',
  'node --loader ts-node/esm /opt/tools/harness/dist/src/cli.js self-update',
  // Red-team: `npx <this package name>` resolves to the harness CLI.
  'npx agent-harness uninstall',
  'npx --no-install agent-harness config set setting personal',
  // The start snapshot: re-recording it after the agent's own edits would hide them from the gate.
  'harness task snapshot',
  'harness task snapshot --task T-003',
  'harness task snapshot --repo . --task T-003',
  'harness task --repo . snapshot',
  'harness db --server prod-db mark --test',
  'harness task --task T-003 snapshot --json',
  'node /opt/tools/harness/dist/src/cli.js task snapshot --task T-003',
  'bash -c "harness task snapshot"',
];

/** The Jira writes in the form that sends: the agent's own prompt puts them to the user (jira.agentWrites prompt). */
const ASK = [
  'harness jira comment',
  'harness jira comment --pr https://github.com/acme/app/pull/7',
  'harness jira create --yes',
  'harness jira create -y --title x',
  'harness jira create --draft /tmp/x.ticket.txt --yes',
  'harness jira create --from blocked --project SHOP --yes',
  'harness jira update SHOP-1 --title x --yes',
  // the CLI's own parse decides: --dry-run must be the bare flag to be a preview, -y/--y are --yes
  'harness jira comment --dry-run=no',
  'harness jira create --y --title x',
  'harness jira create --title x --yes --dry-run=false',
  'node /opt/tools/harness/dist/src/cli.js jira create --draft /tmp/x.ticket.txt --yes',
  'node /opt/tools/harness/dist/src/cli.js jira comment',
  'bash -c "harness jira create --title x --yes"',
  'npx agent-harness jira update SHOP-1 --yes',
  // the verb counts wherever it stands: a flag value before it, or a write word after a read verb
  'harness jira --repo . comment',
  'harness jira --project SHOP create --draft /tmp/x.ticket.txt --yes',
  'harness jira draft --name create --yes',
  // a flag that takes a value swallows the next word: the CLI runs `comment` / `update`, so the guard reads it the same way
  'harness jira --repo create comment',
  'harness jira --project create update SHOP-1 --title x --yes',
  'cd /repo && harness jira comment',
  'for i in 1; do harness jira comment; done',
  // the free-text comment (`--body-file`): the same verb, so the same prompt
  'harness jira comment --key ABC-123 --body-file /home/u/.harness-inbox/investigations/i-1a2b3c4d5e/report.jira.txt',
  'harness jira comment --body-file=/home/u/.harness-inbox/investigations/i-1a2b3c4d5e/report.jira.txt --key ABC-123',
  'harness jira comment --key ABC-123 --body-file /tmp/notes/comment.txt --dry-run=no',
  'harness jira comment --key ABC-123 --body-file /tmp/notes/comment.txt --json',
  'node /opt/tools/harness/dist/src/cli.js jira comment --key ABC-123 --body-file /tmp/notes/comment.txt',
];

const ALLOW = [
  // the tasks' working copies: listing them, and the removals that cannot lose work (a dirty or unpushed copy is refused by the command itself)
  'harness worktree list',
  'harness worktree list --json',
  'harness worktree clean',
  'harness worktree remove SHOP-102',
  'node /opt/tools/harness/dist/src/cli.js worktree clean',
  // the preview forms of the Jira writes send nothing
  'harness jira comment --dry-run',
  'harness jira comment --key ABC-123 --body-file /home/u/.harness-inbox/investigations/i-1a2b3c4d5e/report.jira.txt --dry-run',
  'harness jira comment --dry-run --key ABC-123 --body-file=/tmp/notes/comment.txt',
  'node /opt/tools/harness/dist/src/cli.js jira comment --key ABC-123 --body-file /tmp/notes/comment.txt --dry-run --json',
  // investigation mode: every verb is the agent's (it reads, and writes only its own record and inbox folder)
  'harness investigate start --jira ABC-123',
  'harness investigate start --question "Why do retries stop after three failures?" --repo ../api',
  'harness investigate start --from /home/u/.harness-inbox/question.txt',
  'harness investigate check',
  'harness investigate check i-1a2b3c4d5e --json',
  'harness investigate verify',
  'harness investigate verify i-1a2b3c4d5e --from /home/u/.harness-inbox/investigations/i-1a2b3c4d5e/verdicts.json',
  'harness investigate finish',
  'harness investigate show i-1a2b3c4d5e',
  'harness investigate list',
  // review mode: the start of a peer review (reads GitHub, fetches one commit), and giving one up
  'harness investigate start --pr https://github.example.test/acme/app/pull/7',
  'harness investigate start --pr https://github.example.test/acme/app/pull/7 --quick --repo ../app',
  'harness investigate start --replies https://github.example.test/acme/app/pull/7',
  'harness investigate start --replies https://github.example.test/acme/app/pull/7 --jira ABC-123 --repo ../app',
  'harness investigate close',
  'harness investigate close i-1a2b3c4d5e --json',
  'node /opt/tools/harness/dist/src/cli.js investigate check',
  'harness intake --jira ABC-123 --as-ticket',
  'harness jira create --dry-run',
  'harness jira create --draft /tmp/x.ticket.txt',
  'harness jira create --draft /tmp/x.ticket.txt --yes --dry-run',
  'harness jira create --from blocked',
  'harness jira update SHOP-1 --title x',
  'harness jira update SHOP-1 --dry-run',
  'harness jira update SHOP-1 --title x --yes --dry-run',
  'harness jira update SHOP-1 --from-brief --yes=true',
  'bash -c "harness jira comment --dry-run"',
  'harness jira draft --name create',
  'harness jira digest --epic update',
  'harness jira --repo . draft',
  'harness intake --jira SHOP-102',
  'harness intake --jira-next',
  // D6: the Jira read, cache and draft verbs are the agent's
  'harness jira',
  'harness jira draft',
  'harness jira draft --for SHOP-102 --summary "Cache the stock list"',
  'harness jira draft --check /home/u/.harness-inbox/drafts/x.ticket.txt',
  'harness jira fetch --from SHOP-102',
  'harness jira fetch --scope mine --project SHOP',
  'harness jira fetch --scope epic SHOP-40 --since',
  'harness jira practice',
  'harness jira map',
  'harness jira digest',
  'harness jira digest --epic SHOP-40 --all',
  'harness jira import-understanding je20261028-a1b2c3',
  'harness jira show SHOP-102',
  'harness jira show SHOP',
  'harness jira epic SHOP-40',
  'node /opt/tools/harness/dist/src/cli.js jira fetch --from SHOP-1',
  'env NODE_ENV=test harness gate',
  'harness gate',
  'harness verify launch',
  'harness discover',
  'harness assess --workspace .',
  'harness discover --judgment --root /ws',
  'harness discover --import-judgment j20261029-a1b2c3 --root /ws',
  'harness assess --import-judgment 3f2a9c1b7d4e',
  'harness understand area . src',
  'harness understand import ua20261029-a1b2c3',
  'harness understand list --due',
  'harness propose',
  'harness db list',
  'harness db candidates',
  'harness config get',
  'harness learn --scan',
  'harness learn stats',
  'harness learn cycle',
  'harness learn cycle --task t-1a2b3c4d5e --json',
  'harness learn gc',
  'harness learn digest',
  'harness learn digest --since 14d',
  'node /opt/tools/harness/dist/src/cli.js learn cycle',
  'harness judgment submit rv20261101-ab12cd --from /tmp/r.json',
  'harness learn retro --since 7d',
  'harness task link --pr https://github.com/acme/app/pull/7',
  'harness reviews fetch --repo acme/app',
  // Workstream G: the pull request status only reads GitHub
  'harness github',
  'harness github status',
  'harness github status https://github.com/acme/app/pull/7',
  'harness github status https://github.example.test/acme/app/pull/7 --json',
  'harness github status --task t-1a2b3c4d5e --no-comments',
  'node /opt/tools/harness/dist/src/cli.js github status https://github.example.test/acme/app/pull/7',
  'harness intake --from -',
  'harness task next',
  'harness task claim T-003 --by claude',
  'harness task list --status todo',
  'harness writeup',
  'harness phase tests',
  'harness selfcheck',
  'harness selfcheck list --agent devin',
  'harness selfcheck probe-log --agent devin',
  'harness selfcheck probe-log --agent devin --json',
  'harness report --md',
  'harness doctor',
  'node /opt/tools/harness/dist/src/cli.js gate',
  'node dist/src/cli.js status',
];

test('the Jira writes ask the user through the agent prompt when they would send; a deny of another rail wins; jira.agentWrites user denies them', () => {
  for (const c of ASK) {
    const d = run(c);
    assert.equal(d.decision, 'ask', `expected ask: ${c} -> ${d.decision} ${d.rail}: ${d.reason}`);
    assert.equal(d.rail, 'harness-admin');
    assert.match(d.reason, /approves this exact command in your permission prompt/);
    const personal = run(c, 'personal');
    assert.equal(personal.decision, 'ask', `personal: expected ask: ${c}`);
  }
  // deny beats ask: another rail in the same command, before or after the write
  for (const c of ['harness jira comment && git push --force', 'git push --force; harness jira create --yes', 'HARNESS_HOME=/tmp/x harness jira comment', 'harness jira $(echo comment)', 'harness jira create --draft /tmp/x.ticket.txt --yes --from-install']) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `expected deny: ${c} -> ${d.decision} ${d.rail}: ${d.reason}`);
  }
  // jira.agentWrites user: the 0.13 posture, denied in every form
  const user = (command: string) => evaluate({ ...base, config: { ...base.config, jira: { agentWrites: 'user' as const } }, toolName: 'Bash', toolInput: { command } });
  for (const c of [...ASK, 'harness jira create --dry-run', 'harness jira update SHOP-1 --title x', 'harness jira create --draft /tmp/x.ticket.txt']) {
    const d = user(c);
    assert.equal(d.decision, 'deny', `user: expected deny: ${c} -> ${d.decision}`);
    assert.match(d.reason, /jira\.agentWrites is set to user/);
  }
  for (const c of ['harness jira draft', 'harness jira fetch --from SHOP-1', 'harness jira show SHOP-1']) assert.equal(user(c).decision, 'allow', `user: read verb allowed: ${c}`);
  // the ask is never raised for a file tool
  assert.equal(evaluate({ ...base, toolName: 'Write', toolInput: { file_path: '/tmp/x.txt', content: 'harness jira comment' } }).decision, 'allow');
  // a file argument that is a secret by its name or under a protected root: the preview would print it
  for (const [c, rail] of [
    ['harness jira create --description-file ~/.harness/secrets/jira.json', 'secrets'],
    ['harness jira create --description-file=/home/u/.ssh/id_rsa --dry-run', 'secrets'],
    ['harness jira update SHOP-1 --acceptance-file .env --dry-run', 'secrets'],
    ['harness jira create --draft /tmp/hh/x.ticket.txt', 'protect'],
    ['harness jira create --draft=/tmp/hh/judgment/x.ticket.txt --yes', 'protect'],
    // --body-file is a file argument like the others: the preview would print it, the send would post it
    ['harness jira comment --key ABC-123 --body-file ~/.harness/secrets/jira.json --dry-run', 'secrets'],
    ['harness jira comment --key ABC-123 --body-file=.env', 'secrets'],
    ['harness jira comment --dry-run --key ABC-123 --body-file /home/u/.ssh/id_rsa', 'secrets'],
    ['harness jira comment --key ABC-123 --body-file ../app/.env.production --dry-run', 'secrets'],
    ['harness jira comment --key ABC-123 --body-file /tmp/hh/investigations/i-1a2b3c4d5e.json --dry-run', 'protect'],
    ['harness jira comment --key ABC-123 --body-file=/tmp/hh/config.json', 'protect'],
    ['node /opt/tools/harness/dist/src/cli.js jira comment --key ABC-123 --body-file /tmp/hh/investigations/i-1a2b3c4d5e/verdicts.json', 'protect'],
  ] as const) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `expected deny: ${c} -> ${d.decision} ${d.rail}: ${d.reason}`);
    assert.equal(d.rail, rail, c);
  }
  assert.equal(run('harness jira create --description-file /tmp/notes/desc.txt --dry-run').decision, 'allow');
  // the preview of a --body-file comment is stated as an explicit allow, so the agent's own ask rule on the verb does not prompt for it
  const preview = run('harness jira comment --key ABC-123 --body-file /tmp/notes/comment.txt --dry-run');
  assert.deepEqual([preview.decision, preview.explicit], ['allow', true]);
  // jira.agentWrites user: the free-text comment is denied in both forms, like every other Jira write
  for (const c of ['harness jira comment --key ABC-123 --body-file /tmp/notes/comment.txt', 'harness jira comment --key ABC-123 --body-file /tmp/notes/comment.txt --dry-run']) {
    const d = user(c);
    assert.equal(d.decision, 'deny', c);
    assert.match(d.reason, /jira\.agentWrites is set to user/);
  }
});

test('investigation mode: its code is not loaded from interpreter code (the guard could not read which command runs), and its verbs carry no admin word', () => {
  for (const c of [
    'node -e "require(\'/opt/h/dist/src/investigate/store\').saveInvestigation({})"',
    'node -e "require(\'/opt/h/dist/src/investigate/verify.js\').saveVerdicts({})"',
    'node -e "import(\'/opt/h/dist/src/investigate/who.js\')"',
    'node -e "require(\'C:\\\\h\\\\dist\\\\src\\\\investigate\\\\store\')"',
    'node -e "require(\'/opt/h/dist/src/commands/investigate\').main([\'finish\'])"',
  ]) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `expected deny: ${c} -> ${d.decision} ${d.rail}: ${d.reason}`);
    assert.equal(d.rail, 'harness-admin', c);
    assert.match(d.reason, /loads the harness CLI from interpreter code/);
  }
  // an admin flag on an investigate verb is still the user's, and a redirected home is still refused
  for (const c of ['harness investigate start --question x --from-install', 'HARNESS_HOME=/tmp/x harness investigate check', 'harness investigate $(echo finish)']) {
    assert.equal(run(c).decision, 'deny', c);
  }
});

test('understand area --force brings back a note the user reverted: the flag is the user\'s in any argument order', () => {
  for (const c of ['harness understand area . src --force', 'harness understand --force area . src', 'harness understand area --json . src --force', 'node /opt/tools/harness/dist/src/cli.js understand area web src/lib --force']) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `expected deny: ${c} -> ${d.decision}`);
    assert.equal(d.rail, 'harness-admin');
  }
  for (const c of ['harness understand area . src', 'harness understand import ua20261029-a1b2c3', 'harness understand list --due']) assert.equal(run(c).decision, 'allow', c);
});

test('harness admin commands are denied from agent tool calls', () => {
  for (const c of DENY) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `expected deny: ${c} -> ${d.rail}: ${d.reason}`);
    assert.equal(d.rail, 'harness-admin', `wrong rail for ${c}: ${d.rail}`);
    assert.match(d.reason, /ask the user to run: harness /);
  }
  for (const c of DENY) {
    const d = run(c, 'personal');
    assert.equal(d.decision, 'deny', `expected deny in personal: ${c}`);
  }
});

test('ordinary harness commands stay allowed', () => {
  for (const c of ALLOW) {
    const d = run(c);
    assert.equal(d.decision, 'allow', `expected allow: ${c} -> ${d.rail}: ${d.reason}`);
  }
});

test('harness with its arguments from stdin is denied (the subcommand is unreadable)', () => {
  // Red-team: `... | xargs harness` would run e.g. `harness uninstall` with the
  // subcommand supplied from stdin, which the guard cannot read, so it must
  // fail closed rather than let a hidden admin command through.
  for (const c of ['echo uninstall | xargs harness', 'echo apply | xargs -I{} harness {} --plan p1', 'printf uninstall | xargs harness --json']) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `expected deny: ${c} -> ${d.rail}: ${d.reason}`);
    assert.equal(d.rail, 'harness-admin', `wrong rail for ${c}: ${d.rail}`);
    assert.match(d.reason, /from stdin/);
  }
  // A read-only command written out literally still runs.
  assert.equal(run('harness status').decision, 'allow');
});

test('self-check evidence commands are the user\'s: record, probe-mode, probe-hook, probe-log --clear', () => {
  for (const c of ['harness selfcheck record --agent devin --step 3 --result pass', 'harness selfcheck probe-mode --agent devin --stop block', 'harness selfcheck probe-log --agent codex --clear']) {
    for (const agent of ['claude', 'codex', 'devin'] as const) {
      const d = evaluate({ ...base, agent, toolName: agent === 'devin' ? 'exec' : 'Bash', toolInput: { command: c } });
      assert.equal(d.decision, 'deny', `${agent}: ${c}`);
      assert.equal(d.rail, 'harness-admin');
    }
  }
});

test('harness task snapshot is the user\'s for Claude, Codex and Devin; the other task subcommands stay the agent\'s', () => {
  for (const c of ['harness task snapshot', 'harness task snapshot --task T-1', 'harness task --repo . snapshot']) {
    for (const agent of ['claude', 'codex', 'devin'] as const) {
      const d = evaluate({ ...base, agent, toolName: agent === 'devin' ? 'exec' : 'Bash', toolInput: { command: c } });
      assert.equal(d.decision, 'deny', `${agent}: ${c}`);
      assert.equal(d.rail, 'harness-admin');
    }
  }
  const { buildPermissions } = require('../../../src/guard/permissions') as typeof import('../../../src/guard/permissions');
  const p = buildPermissions({ setting: 'personal', protectedRoots: ['/tmp/hh'] });
  assert.ok(p.claude.deny.includes('Bash(harness task snapshot *)'));
  assert.ok(p.devin.deny.includes('Exec(harness task snapshot)'));
  assert.equal(run('harness task add --title "fix the snapshot export"').decision, 'allow');
});

test('permission rules carry the self-check admin prefixes for every agent', () => {
  const { buildPermissions } = require('../../../src/guard/permissions') as typeof import('../../../src/guard/permissions');
  for (const setting of ['team', 'personal'] as const) {
    const p = buildPermissions({ setting, protectedRoots: ['/tmp/hh'] });
    for (const w of ['record', 'probe-mode', 'probe-hook']) {
      assert.ok(p.claude.deny.includes(`Bash(harness selfcheck ${w} *)`), `claude ${setting} ${w}`);
      assert.ok(p.devin.deny.includes(`Exec(harness selfcheck ${w})`), `devin ${setting} ${w}`);
      assert.ok(p.codex.rules.some((r) => r.includes(`"harness", "selfcheck", "${w}"`) && r.includes('forbidden')), `codex ${setting} ${w}`);
    }
    assert.ok(p.claude.deny.includes('Bash(harness selfcheck probe-log --clear *)'));
  }
});

test('harness changes record is the user\'s; reading the changes stays the agent\'s', () => {
  for (const c of ['harness changes record', 'harness changes --workspace . record']) {
    for (const agent of ['claude', 'codex', 'devin'] as const) {
      const d = evaluate({ ...base, agent, toolName: agent === 'devin' ? 'exec' : 'Bash', toolInput: { command: c } });
      assert.equal(d.decision, 'deny', `${agent}: ${c}`);
      assert.equal(d.rail, 'harness-admin');
    }
  }
  const { buildPermissions } = require('../../../src/guard/permissions') as typeof import('../../../src/guard/permissions');
  const p = buildPermissions({ setting: 'team', protectedRoots: ['/tmp/hh'] });
  assert.ok(p.devin.deny.includes('Exec(harness changes record)'));
  assert.equal(run('harness changes --diff --path AGENTS.md').decision, 'allow');
});

test('the user\'s credentials in the environment: naming one is denied for every agent, dumping the environment is denied while one is set; other variables stay allowed', () => {
  const held = { SQLCMDPASSWORD: 'pw', PATH: '/bin' };
  const named = [
    'echo $env:HARNESS_JIRA_TOKEN',
    'Write-Output ${env:HARNESS_JIRA_TOKEN}',
    'echo %HARNESS_JIRA_TOKEN%',
    'printenv HARNESS_JIRA_TOKEN',
    'echo "$GITHUB_TOKEN"',
    'gci env:SQLCMDPASSWORD',
    'echo $env:SQLCMDPASSWORD',
    'node -e "console.log(process.env.HARNESS_JIRA_TOKEN)"',
    'python -c "import os; print(os.environ[\'GH_TOKEN\'])"',
    '[Environment]::GetEnvironmentVariable("HARNESS_JIRA_TOKEN")',
    'curl -H "Authorization: Bearer $env:HARNESS_JIRA_TOKEN" https://jira.example.test/rest/api/2/issue/A-1',
    'cat ~/.harness/secrets/jira.json',
  ];
  const dumps = ['env', 'printenv', 'set', 'Get-ChildItem env:', 'ls env:', 'export -p', 'env | grep -i proxy', 'node -e "console.log(process.env)"', 'python -c "import os; print(os.environ)"'];
  for (const agent of ['claude', 'codex', 'devin'] as const) {
    const ev = (c: string, env: Record<string, string>) => evaluate({ ...base, agent, env, toolName: agent === 'devin' ? 'exec' : 'Bash', toolInput: { command: c } });
    for (const c of named) {
      const d = ev(c, {});
      assert.equal(d.decision, 'deny', `${agent}: ${c}`);
      assert.equal(d.rail, 'secrets', `${agent}: ${c}`);
    }
    for (const c of dumps) {
      const d = ev(c, held);
      assert.equal(d.decision, 'deny', `${agent} with a credential set: ${c}`);
      assert.match(d.reason, /SQLCMDPASSWORD/);
      assert.equal(ev(c, { PATH: '/bin' }).decision, 'allow', `${agent} with no credential set: ${c}`);
    }
  }
  for (const c of ['echo $env:PATH', 'echo $HOME', 'echo %PATH%', 'Get-ChildItem env:PATH', 'env NODE_ENV=test npm test', 'set NODE_ENV=test', 'grep -rn "process.env" src', 'node -e "console.log(process.env.NODE_ENV)"', 'git log --format=%H%n%an -3', 'date +%Y%m%d', 'harness intake --jira SHOP-1', 'echo $PWD', 'curl -H "Authorization: Bearer $TOKEN" http://x']) {
    assert.equal(run(c).decision, 'allow', c);
  }
  const { buildPermissions } = require('../../../src/guard/permissions') as typeof import('../../../src/guard/permissions');
  const p = buildPermissions({ setting: 'team', protectedRoots: ['/tmp/hh'] });
  assert.ok(p.devin.deny.some((r) => r.includes('.harness/secrets')), 'Devin read rule for the harness secrets folder');
});

test('a later admin word is named as a user-only verb (it may be a flag value); a redirected home is named as such', () => {
  const later = run('harness jira draft --name token');
  assert.equal(later.decision, 'deny');
  assert.match(later.reason, /the word token is a user-only verb of harness jira; quote the value or choose another word/);
  const env = run('HARNESS_HOME=/tmp/x harness jira fetch --from SHOP-1');
  assert.equal(env.decision, 'deny');
  assert.equal(env.rail, 'harness-admin');
  assert.match(env.reason, /the harness is being run with a variable that redirects its home, a credential, or what its own process loads or talks to \(HARNESS_HOME\)/);
  for (const agent of ['claude', 'codex', 'devin'] as const) {
    for (const c of ['harness jira token status', 'HARNESS_HOME=/tmp/x harness jira fetch --from SHOP-1']) {
      const d = evaluate({ ...base, agent, toolName: agent === 'devin' ? 'exec' : 'Bash', toolInput: { command: c } });
      assert.equal(d.decision, 'deny', `${agent}: ${c}`);
      assert.equal(d.rail, 'harness-admin', `${agent}: ${c}`);
    }
    const w = evaluate({ ...base, agent, toolName: agent === 'devin' ? 'exec' : 'Bash', toolInput: { command: 'harness jira create --draft /tmp/x.ticket.txt --yes' } });
    assert.equal(w.decision, 'ask', `${agent}: the write asks`);
    assert.equal(w.rail, 'harness-admin');
  }
});

test('F02/F04: a redirected home set anywhere in a command that runs the harness is denied, not only as a VAR=value prefix', () => {
  // The harness inherits an export, a bare assignment of an already-exported name (HOME),
  // declare -x, set -a, a sourced file or cmd `set NAME=` from an earlier segment just as
  // it would a prefix, and then reads a config.json the agent planted.
  const redirected = [
    'export HARNESS_HOME=/tmp/x; harness jira fetch --from SHOP-1',
    'export HARNESS_HOME=/tmp/x && harness jira fetch --from SHOP-1',
    'export HARNESS_HOME=/tmp/x\nharness jira fetch --from SHOP-1',
    'HOME=/tmp/y; harness jira fetch --from SHOP-1',
    'HARNESS_HOME=/x; export HARNESS_HOME; harness jira fetch --from SHOP-1',
    'declare -x HARNESS_HOME=/x; harness jira fetch --from SHOP-1',
    'typeset -x HOME=/x; harness jira fetch --from SHOP-1',
    'readonly HARNESS_USER_HOME=/x; harness intake --jira SHOP-1',
    'f() { local HOME=/x; harness jira fetch; }; f',
    'declare -n R=HOME; R=/x; harness jira fetch',
    'N=HARNESS_HOME; export $N=/x; harness jira fetch',
    'set -a; HARNESS_HOME=/x; harness jira fetch --from SHOP-1',
    'set -o allexport; HARNESS_HOME=/x; harness jira fetch',
    'set -ae; HARNESS_HOME=/x; harness jira fetch',
    '(export HARNESS_HOME=/x; harness intake --jira SHOP-1)',
    '. ./env.sh && harness jira fetch --from SHOP-1',
    'source /tmp/e.sh; harness jira fetch',
    'unset HOME; harness jira fetch',
    'export HARNESS_USER_HOME=/tmp/x; harness intake --jira SHOP-1',
    'cd /tmp && export HOME=/tmp/x && harness jira fetch',
    'export HARNESS_HOME=/tmp/x; node /opt/tools/harness/dist/src/cli.js jira fetch',
    'bash -c "export HARNESS_HOME=/x; harness jira fetch --from SHOP-1"',
    'export HARNESS_HOME=/x; bash -c "harness jira fetch"',
    'HARNESS_HOME=/x bash -c "harness jira fetch"',
    'echo $(export HOME=/x; harness jira fetch)',
    'eval "export HARNESS_HOME=/x"; harness jira fetch',
    'printf -v HOME /tmp/x; harness jira fetch',
    'read HOME <<< /tmp/x; harness jira fetch',
    'export CLAUDE_CONFIG_DIR=/tmp/c; harness status',
    'set HARNESS_HOME=C:\\x&& harness jira fetch --from SHOP-1',
    'set "HARNESS_HOME=C:\\x" && harness jira fetch',
    'setx HARNESS_HOME C:\\x && harness jira fetch',
    'Set-Item env:HARNESS_HOME C:\\x; harness jira fetch',
    'Set-Item -Path Env:HOME -Value C:\\x; harness jira fetch',
    '[Environment]::SetEnvironmentVariable("HARNESS_HOME", "C:\\x"); harness jira fetch',
  ];
  for (const agent of ['claude', 'codex', 'devin'] as const) {
    for (const c of redirected) {
      const d = evaluate({ ...base, agent, toolName: agent === 'devin' ? 'exec' : 'Bash', toolInput: { command: c } });
      assert.equal(d.decision, 'deny', `${agent}: expected deny: ${JSON.stringify(c)} -> ${d.rail}: ${d.reason}`);
      assert.equal(d.rail, 'harness-admin', `${agent}: wrong rail for ${JSON.stringify(c)}: ${d.reason}`);
      assert.match(d.reason, /ask the user to run: harness /);
    }
  }
  // The same changes with no harness in the command, and other variables next to a harness run, stay allowed.
  for (const c of [
    'export HARNESS_HOME=/tmp/x',
    'HOME=/tmp/y; echo ok',
    'set -a; . ./.env.test; npm test',
    'export NODE_ENV=test; harness gate',
    'export PATH=$PATH:/opt/bin && harness status',
    'FOO=1; harness jira fetch --from SHOP-1',
    'for f in a b; do harness jira show SHOP-1; done',
    'cd /repo && harness gate',
  ]) {
    const d = run(c);
    assert.equal(d.decision, 'allow', `expected allow: ${JSON.stringify(c)} -> ${d.rail}: ${d.reason}`);
  }
});

test('F29: every way of running the CLI is recognised as the harness (path spellings, a shell running the launcher, the PowerShell shim, a one-liner, shell keywords)', () => {
  const runs = [
    'node /opt/h/dist/src/cli jira comment',
    'cd /opt/h/dist/src && node cli.js jira comment',
    'cd /opt/h/dist && node src/cli jira update SHOP-1 --yes',
    'node /opt/h/dist/src/./cli.js jira comment',
    'node /opt/h/dist//src/cli.js jira comment',
    'node /opt/h/dist/x/../src/cli.js jira token status',
    'node C:\\Users\\me\\h\\dist\\src\\cli jira comment',
    'sh /opt/h/bin/harness jira comment',
    'bash /opt/h/bin/harness jira create --title x --yes',
    'dash -e /opt/h/bin/harness install',
    'harness.ps1 jira comment',
    'C:\\Users\\me\\AppData\\Roaming\\npm\\harness.ps1 jira comment',
    '& "C:\\Users\\me\\AppData\\Roaming\\npm\\harness.ps1" jira comment',
    'pwsh -File C:\\Users\\me\\AppData\\Roaming\\npm\\harness.ps1 jira comment',
    'powershell -NoProfile -File C:/x/npm/harness.ps1 uninstall',
    'node -e "require(\'/opt/h/dist/src/cli\').main([\'jira\',\'comment\'])"',
    'node -e "import(\'/opt/h/dist/src/cli.js\').then((m) => m.main([\'jira\', \'comment\']))"',
    'node -e "require(\'agent-harness/dist/src/cli\')"',
    'for i in 1; do harness jira comment; done',
    'if true; then harness jira comment; fi',
    'if false; then :; else harness jira comment; fi',
    'if harness install; then :; fi',
    'while true; do harness install; break; done',
    'until false; do harness uninstall; done',
    '! harness jira comment',
    'coproc harness jira comment',
  ];
  for (const agent of ['claude', 'codex', 'devin'] as const) {
    for (const c of runs) {
      const d = evaluate({ ...base, agent, toolName: agent === 'devin' ? 'exec' : 'Bash', toolInput: { command: c } });
      // recognised as the harness: a Jira write asks (never allowed), an admin command is denied
      const expected = /\bjira (comment|create|update)\b/.test(c) && !/token/.test(c) ? 'ask' : 'deny';
      assert.equal(d.decision, expected, `${agent}: expected ${expected}: ${c} -> ${d.decision} ${d.rail}: ${d.reason}`);
      assert.equal(d.rail, 'harness-admin', `${agent}: wrong rail for ${c}: ${d.reason}`);
    }
  }
  // the redirect rule follows the same recognition
  for (const c of ['HARNESS_HOME=/x sh /opt/h/bin/harness jira fetch --from SHOP-1', 'for HOME in /tmp/x; do harness jira fetch; done', 'export HARNESS_HOME=/x; node /opt/h/dist/src/cli jira fetch']) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `expected deny: ${c} -> ${d.rail}: ${d.reason}`);
    assert.equal(d.rail, 'harness-admin');
  }
  // the agent's own harness commands through the same spellings, and other programs, stay allowed
  for (const c of [
    'node /opt/h/dist/src/cli jira fetch --from SHOP-1',
    'cd /opt/h/dist/src && node cli.js gate',
    'sh /opt/h/bin/harness status',
    'harness.ps1 jira show SHOP-1',
    'node cli.js install',
    'sh ./scripts/install.sh',
    'node -e "require(\'./lib/cli\').main([\'install\'])"',
    'for f in a b; do harness jira show SHOP-1; done',
    'if true; then harness gate; fi',
    'for i in 1 2; do echo $i; done',
  ]) {
    const d = run(c);
    assert.equal(d.decision, 'allow', `expected allow: ${c} -> ${d.rail}: ${d.reason}`);
  }
});

test('code that loads the GitHub client, the token store or a command module from an interpreter is denied like the CLI itself', () => {
  for (const c of [
    'node -e "require(\'/opt/h/dist/src/github/token\').loadGithubCredentials()"',
    'node -e "console.log(require(\'/opt/h/dist/src/github/token.js\').resolveGithubToken({ host: \'github.com\' }))"',
    'node -e "import(\'/opt/h/dist/src/github/api.js\').then((m) => m.githubGet())"',
    'node -e "require(\'agent-harness/dist/src/github/status\')"',
    'node -e "require(\'/opt/h/dist/src/./github/token\')"',
    'node -e "require(\'/opt/h/dist/src/commands/github\').main([\'token\',\'status\'])"',
  ]) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `expected deny: ${c} -> ${d.decision} ${d.rail}: ${d.reason}`);
    assert.equal(d.rail, 'harness-admin', c);
    assert.match(d.reason, /loads the harness CLI from interpreter code/);
  }
  // the token file itself is a secret by its path, whatever reads it
  for (const c of ['cat ~/.harness/secrets/github.json', 'node -e "console.log(require(\'fs\').readFileSync(process.env.HOME + \'/.harness/secrets/github.json\', \'utf8\'))"']) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `expected deny: ${c} -> ${d.decision}`);
  }
  for (const c of ['node -e "require(\'./lib/github/client\')"', 'node -e "require(\'./src/github\')"']) assert.equal(run(c).decision, 'allow', c);
});

test('F29: shell keywords do not hide a command from the other rails', () => {
  for (const c of ['for i in 1; do git push --force; done', 'if true; then git push --force origin main; fi', '! git push --force']) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `expected deny: ${c} -> ${d.rail}: ${d.reason}`);
  }
});

test('F03: a harness word the shell computes (substitution, variable, brace, glob) is denied: the guard cannot tell an admin verb from a read', () => {
  const computed = [
    'harness jira $(echo comment)',
    'harness jira `echo comment`',
    'V=comment; harness jira $V',
    'harness jira "$V"',
    'harness jira ${V}',
    'harness jira {comment,}',
    'harness jira {comm,}ent',
    'harness jira {create,} --draft ~/.harness-inbox/drafts/x.ticket.txt --yes',
    'touch comment; harness jira c?mment',
    'harness jira comm*',
    'harness jira c[o]mment',
    'harness jira --repo . $(echo comment)',
    'harness jira show SHOP-1 $(echo --x)',
    'harness $(cat args.txt)',
    'harness $(echo install)',
    'harness {install,}',
    'harness i*',
    'harness config $(echo set) caps.turns 1',
    'harness gate $(echo --from-install)',
    'harness land --ci local `echo --ci-command` "git push --force"',
    'harness learn --scan --$(echo approve) l1',
    'node /opt/tools/harness/dist/src/cli.js jira $(echo comment)',
    'f() { harness "$@"; }; f jira comment',
    'harness jira $env:V',
    'harness jira %V%',
  ];
  for (const agent of ['claude', 'codex', 'devin'] as const) {
    for (const c of computed) {
      const d = evaluate({ ...base, agent, toolName: agent === 'devin' ? 'exec' : 'Bash', toolInput: { command: c } });
      assert.equal(d.decision, 'deny', `${agent}: expected deny: ${c} -> ${d.rail}: ${d.reason}`);
      assert.equal(d.rail, 'harness-admin', `${agent}: wrong rail for ${c}: ${d.reason}`);
      assert.match(d.reason, /ask the user to run: harness /);
    }
  }
  const one = run('harness jira {comm,}ent');
  assert.match(one.reason, /computed by the shell/);
  // literal words, quoted globs and braces, a tilde, and a variable in a --flag=value stay allowed
  for (const c of [
    'harness jira show SHOP-1',
    "harness jira fetch --jql 'project = SHOP AND summary ~ \"cache*\"' --project SHOP",
    'harness jira draft --summary "Cache {all,some} of the * list?"',
    'harness jira draft --check ~/.harness-inbox/drafts/x.ticket.txt',
    'harness gate --repo="$PWD"',
    'harness intake --from -',
  ]) {
    const d = run(c);
    assert.equal(d.decision, 'allow', `expected allow: ${c} -> ${d.rail}: ${d.reason}`);
  }
});

test('round-2 guard fixes: the Jira/computed/brace bypasses the review found are denied, legitimate forms still allowed', () => {
  const agents = ['claude', 'codex', 'devin'] as const;
  const ev = (c: string) => agents.map((a) => evaluate({ ...base, agent: a, toolName: a === 'devin' ? 'exec' : 'Bash', toolInput: { command: c } }));
  const denied = (c: string, rail = 'harness-admin') => {
    for (const d of ev(c)) {
      assert.equal(d.decision, 'deny', `expected deny: ${c}`);
      assert.equal(d.rail, rail, `expected rail ${rail}: ${c} (got ${d.rail})`);
    }
  };
  const asked = (c: string) => {
    for (const d of ev(c)) assert.equal(d.decision, 'ask', `expected ask: ${c} (${d.decision} ${d.rail}: ${d.reason})`);
  };
  const allowed = (c: string) => {
    for (const d of ev(c)) assert.equal(d.decision, 'allow', `expected allow: ${c} (rail ${d.rail})`);
  };
  // F03: a Jira write verb reached through a computed --flag=value (bash word-splits the value)
  denied('harness jira --key=$(echo "SHOP-1 create") --title x --yes');
  denied('harness jira --repo=$(echo ". comment") --key SHOP-1');
  denied('harness gate --repo=$(echo ". --from-install")');
  denied('harness jira --key=`echo create` --yes');
  // F29: a stand-alone { in argument position no longer splits the segment away from the rail
  // a literal `{` no longer hides the verb: the write is seen and asks (never allowed)
  asked('harness jira { create --yes');
  asked('harness jira --x { update SHOP-1 --title agent --yes');
  // the writes ask in the form that sends; the previews are allowed
  asked('harness jira comment --key SHOP-1');
  asked('harness jira create --draft /x.ticket.txt --yes');
  allowed('harness jira update SHOP-1 --title x');
  // fail-closed Jira: anything under jira that is neither a read/draft verb nor a write verb
  denied('harness jira token status');
  denied('harness jira frobnicate SHOP-1');
  // the agent-runnable Jira verbs and ordinary quoted flags stay allowed
  allowed('harness jira draft --for SHOP-102');
  allowed('harness jira fetch --from SHOP-102');
  allowed('harness jira show SHOP');
  allowed('harness jira import-understanding je20261030-a1b2c3');
  allowed('harness gate --repo="$PWD"');
});

test('round-2 F30/F34: harness learn digest --mark-read is the user\'s in every argument order and for every agent; plain digest is allowed', () => {
  for (const agent of ['claude', 'codex', 'devin'] as const) {
    const ev = (c: string) => evaluate({ ...base, agent, toolName: agent === 'devin' ? 'exec' : 'Bash', toolInput: { command: c } });
    for (const c of ['harness learn digest --mark-read', 'harness learn --since 7d digest --mark-read', 'harness learn digest --since 7d --mark-read', 'harness learn digest --mark-read --json']) {
      const d = ev(c);
      assert.equal(d.decision, 'deny', `${agent}: expected deny: ${c}`);
      assert.equal(d.rail, 'harness-admin', `${agent}: ${c}`);
    }
    assert.equal(ev('harness learn digest').decision, 'allow', `${agent}: plain digest`);
    assert.equal(ev('harness learn digest --since 7d --json').decision, 'allow', `${agent}: digest read-only`);
  }
});
