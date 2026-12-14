/**
 * Commands that wait for the user's approval other than the Jira writes (rails.ts HARNESS_ASK):
 * the hook answers `ask`, each agent's rendered permission file carries an ask rule, and no allow
 * rule covers them.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { evaluate } from '../../../src/guard';
import { buildPermissions } from '../../../src/guard/permissions';
import { HARNESS_ASK } from '../../../src/guard/rails';
import { TASK_TIME_HARNESS } from '../../../src/render/model';

const base = {
  agent: 'claude' as const,
  setting: 'team' as const,
  env: {},
  config: { db: { allowlist: [] }, mcp: { allowedServers: {} }, intake: { agentCorrections: 'prompt' as const } },
  protectedRoots: ['/tmp/hh'],
  packageRoot: '/opt/tools/harness',
};
function run(command: string, setting: 'team' | 'personal' = 'team') {
  return evaluate({ ...base, setting, toolName: 'Bash', toolInput: { command } });
}

const ASK = [
  'harness correct AC3 --method GET --reason "the ticket says GET"',
  'harness correct AC2 --repo ../api-server --reason "the route is defined there"',
  'harness correct AC2 --existing-test test/orders.test.js --test-name "returns the totals" --reason "already true"',
  'harness correct AC3 --keeps-passing --reason x',
  'harness correct AC3 --clear',
  'harness correct',
  'harness correct --task t-1a2b3c4d5e AC1 --status 200 --reason x',
  'node /opt/tools/harness/dist/src/cli.js correct AC1 --kind unit --reason x',
  'bash -c "harness correct AC1 --kind unit --reason x"',
  'cd /repo && harness correct AC1 --kind unit --reason x',
  'npx agent-harness correct AC1 --kind unit --reason x',
];

test('harness correct asks the user in both settings, however it is spelled', () => {
  for (const setting of ['team', 'personal'] as const) {
    for (const c of ASK) {
      const d = run(c, setting);
      assert.equal(d.decision, 'ask', `${setting}: ${c} -> ${d.decision} (${d.reason})`);
      assert.equal(d.rail, 'harness-admin');
      assert.match(d.reason, /harness correct changes the check of an acceptance criterion.*the user approves this exact command.*do not retry it or respell it/);
    }
  }
});

test('a deny in the same command still wins over the ask, and the intake commands next to it stay allowed', () => {
  assert.equal(run('harness correct AC1 --kind unit --reason x && harness config set setting personal').decision, 'deny');
  assert.equal(run('harness correct AC1 --kind unit --reason x --from-install').decision, 'deny', 'an admin flag');
  assert.equal(run('harness correct AC1 --reason "$(cat .env)"').decision, 'deny', 'a computed word');
  for (const c of ['harness intake show', 'harness intake answer t-1a2b3c4d5e --q 1 --answer B', 'harness intake scout', 'harness gate prove-red', 'harness help correct']) {
    assert.equal(run(c).decision, 'allow', c);
  }
});

// ---------------------------------------------------------------------------
// harness github review send (the one thing posted to GitHub in the team setting)
// ---------------------------------------------------------------------------

const DRAFT = '/home/u/.harness-inbox/investigations/i-1a2b3c4d5e/review.draft.json';
const CLI = '/opt/tools/harness/dist/src/cli.js';

const REVIEW_ASK = [
  `harness github review send --draft ${DRAFT} --verdict comment`,
  `harness github review send --verdict comment --draft ${DRAFT}`,
  `harness github review send --draft=${DRAFT} --verdict=comment`,
  `harness github review send --draft "${DRAFT}" --verdict comment --json`,
  `harness github review --verdict comment send --draft ${DRAFT}`,
  // a --dry-run the CLI does not honour as a preview is not one here either
  `harness github review send --draft ${DRAFT} --verdict comment --dry-run=no`,
  `harness github review send --draft ${DRAFT} --verdict comment --dry-run=false`,
  `harness github review send --draft ${DRAFT} --verdict comment --dry-run=0`,
  `harness github review send --draft ${DRAFT} --verdict comment --no-dry-run`,
  `harness github review send --draft ${DRAFT} --verdict comment --dry-run=true`,
  `node ${CLI} github review send --draft ${DRAFT} --verdict comment`,
  `node "${CLI}" github review send --draft ${DRAFT} --verdict comment`,
  `bash -c "harness github review send --draft ${DRAFT} --verdict comment"`,
  `cd /repo && harness github review send --draft ${DRAFT} --verdict comment`,
  `harness.cmd github review send --draft ${DRAFT} --verdict comment`,
  `npx agent-harness github review send --draft ${DRAFT} --verdict comment`,
];

/** Any verdict other than `comment`, in any spelling or position, and no verdict at all: the user's to run. */
const REVIEW_DENY = [
  `harness github review send --draft ${DRAFT} --verdict approve`,
  `harness github review send --draft ${DRAFT} --verdict request-changes`,
  `harness github review send --draft ${DRAFT} --verdict=approve`,
  `harness github review send --draft ${DRAFT} --verdict=request-changes`,
  `harness github review send --verdict approve --draft ${DRAFT}`,
  `harness github review --verdict approve send --draft ${DRAFT}`,
  `harness github --verdict approve review send --draft ${DRAFT}`,
  // missing, empty, unknown, another letter case
  `harness github review send --draft ${DRAFT}`,
  'harness github review send',
  'harness github review',
  `harness github review send --draft ${DRAFT} --verdict`,
  `harness github review send --draft ${DRAFT} --verdict=`,
  `harness github review send --draft ${DRAFT} --verdict lgtm`,
  `harness github review send --draft ${DRAFT} --verdict Comment`,
  `harness github review send --draft ${DRAFT} --verdict COMMENT`,
  `harness github review send --draft ${DRAFT} --verdict APPROVE`,
  `harness github review send --draft ${DRAFT} --verdict request_changes`,
  `harness github review send --draft ${DRAFT} --verdict REQUEST_CHANGES`,
  // the value in another position: twice, after the flag that swallows it, as a word of its own, behind --
  `harness github review send --draft ${DRAFT} --verdict comment --verdict approve`,
  `harness github review send --draft ${DRAFT} --verdict approve --verdict comment`,
  `harness github review send --draft ${DRAFT} --verdict=comment --verdict=approve`,
  `harness github review send --draft ${DRAFT} --verdict comment approve`,
  `harness github review send approve --draft ${DRAFT} --verdict comment`,
  `harness github review send --draft ${DRAFT} --verdict comment -- --verdict approve`,
  `harness github review send --draft ${DRAFT} --verdict comment --event=APPROVE`,
  `harness github review send --draft ${DRAFT} --verdict comment --event request-changes`,
  // a verdict with a --dry-run the CLI does not honour as a preview
  `harness github review send --draft ${DRAFT} --verdict approve --dry-run=no`,
  `harness github review send --draft ${DRAFT} --verdict approve --no-dry-run`,
  // however the CLI is spelled
  `node ${CLI} github review send --draft ${DRAFT} --verdict approve`,
  `bash -c "harness github review send --draft ${DRAFT} --verdict request-changes"`,
  `harness.cmd github review send --draft ${DRAFT} --verdict approve`,
  `cd /repo && harness github review send --draft ${DRAFT} --verdict approve`,
  `for i in 1; do harness github review send --draft ${DRAFT} --verdict approve; done`,
];

/** The preview posts nothing: allowed (an explicit allow, so the rendered ask rule does not prompt), for every verdict. */
const REVIEW_PREVIEW = [
  `harness github review send --draft ${DRAFT} --verdict comment --dry-run`,
  `harness github review send --draft ${DRAFT} --verdict approve --dry-run`,
  `harness github review send --draft ${DRAFT} --verdict request-changes --dry-run`,
  `harness github review send --dry-run --draft ${DRAFT} --verdict=approve --json`,
  `harness github review send --draft ${DRAFT} --dry-run`,
  `node "${CLI}" github review send --draft ${DRAFT} --verdict comment --dry-run`,
];

test('harness github review send with --verdict comment asks the user in both settings, however it is spelled; a --dry-run with a value is not a preview', () => {
  for (const setting of ['team', 'personal'] as const) {
    for (const c of REVIEW_ASK) {
      const d = run(c, setting);
      assert.equal(d.decision, 'ask', `${setting}: ${c} -> ${d.decision} (${d.reason})`);
      assert.equal(d.rail, 'harness-admin');
      assert.match(d.reason, /harness github review posts a review on a pull request \(comments only, no verdict\); the user approves this exact command in your permission prompt.*do not retry it or respell it/);
    }
  }
});

test('any verdict other than comment is denied to agents: approve, request-changes, missing, unknown, --verdict=approve, the value in another position', () => {
  for (const setting of ['team', 'personal'] as const) {
    for (const c of REVIEW_DENY) {
      const d = run(c, setting);
      assert.equal(d.decision, 'deny', `${setting}: ${c} -> ${d.decision} (${d.reason})`);
      assert.equal(d.rail, 'harness-admin');
      assert.match(d.reason, /a verdict other than comment .* is the user's decision: an agent sends comments only.*The user runs that line in a terminal; ask the user to run: harness /, c);
    }
  }
});

test('the preview of a review send is allowed for every verdict and says nothing is sent', () => {
  for (const c of REVIEW_PREVIEW) {
    const d = run(c);
    assert.equal(d.decision, 'allow', `${c} -> ${d.decision} (${d.reason})`);
    assert.equal(d.explicit, true, c);
    assert.match(d.reason, /a preview of harness github review: nothing is sent/);
  }
});

test('the draft argument of a review send is subject to the secret-file and protected-root denies, in the send and the preview form', () => {
  const cases: Array<[string, 'secrets' | 'protect']> = [
    ['harness github review send --draft .env --verdict comment', 'secrets'],
    ['harness github review send --draft .env --verdict comment --dry-run', 'secrets'],
    ['harness github review send --draft=~/.ssh/id_rsa --verdict comment --dry-run', 'secrets'],
    ['harness github review send --verdict comment --dry-run --draft /repo/config/credentials.json', 'secrets'],
    ['harness github review send --draft /tmp/hh/secrets/github.json --verdict comment --dry-run', 'protect'],
    ['harness github review send --draft ~/.harness/secrets/github.json --verdict comment --dry-run', 'secrets'],
    ['harness github review send --draft /tmp/hh/investigations/i-1a2b3c4d5e.json --verdict comment', 'protect'],
    ['harness github review send --draft /tmp/hh/investigations/i-1a2b3c4d5e.json --verdict comment --dry-run', 'protect'],
    ['harness github review send --draft=/tmp/hh/config.json --verdict approve --dry-run', 'protect'],
    [`node "${CLI}" github review send --draft /tmp/hh/config.json --verdict comment --dry-run`, 'protect'],
  ];
  for (const [c, rail] of cases) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `${c} -> ${d.decision} (${d.reason})`);
    assert.equal(d.rail, rail, c);
    assert.match(d.reason, /harness github(?: review)? would read .* it is never read into (?:a review|a brief, a report) or the transcript\./);
  }
});

test('a deny in the same command wins over the review ask; the token stays the user\'s; github status and the review mode commands stay allowed', () => {
  assert.equal(run(`harness github review send --draft ${DRAFT} --verdict comment && git push --force`).decision, 'deny');
  assert.equal(run(`harness github review send --draft ${DRAFT} --verdict comment --from-install`).decision, 'deny', 'an admin flag');
  assert.equal(run(`harness github review send --draft ${DRAFT} --verdict "$(echo comment)"`).decision, 'deny', 'a computed word');
  assert.equal(run(`harness github review send --draft ${DRAFT} --verdict $V`).decision, 'deny', 'a variable');
  assert.equal(run(`GH_ENTERPRISE_TOKEN=x harness github review send --draft ${DRAFT} --verdict comment`).decision, 'deny', 'a credential variable in front of it');
  assert.equal(run(`HARNESS_HOME=/tmp/x harness github review send --draft ${DRAFT} --verdict comment --dry-run`).decision, 'deny', 'a redirected home');
  assert.equal(run(`node -e "require('/opt/tools/harness/dist/src/github/review').postReview()"`).decision, 'deny', 'the code loaded from an interpreter');
  assert.equal(run('harness github token status').decision, 'deny');
  assert.equal(run('harness github review token').decision, 'deny');
  for (const c of ['harness github status https://github.example.test/acme/app/pull/7', 'harness investigate start --pr https://github.example.test/acme/app/pull/7', 'harness investigate start --pr https://github.example.test/acme/app/pull/7 --quick --repo ../app', 'harness investigate close', 'harness investigate close i-1a2b3c4d5e', 'harness investigate finish i-1a2b3c4d5e', 'harness help github']) {
    assert.equal(run(c).decision, 'allow', c);
  }
  // the gh CLI itself stays denied in the team setting: the exception is the harness command behind the prompt, nothing else
  assert.equal(run('gh pr review 7 --approve').decision, 'deny');
  assert.equal(run('gh pr review 7 --comment -b hi').decision, 'deny');
});

test('the rendered rules of all three agents ask for the review send, and no allow rule covers it', () => {
  for (const setting of ['team', 'personal'] as const) {
    const p = buildPermissions({ setting, protectedRoots: ['/home/u/.harness'], verificationAllow: TASK_TIME_HARNESS.map((v) => ['harness', ...v.split(' ')]), runsDir: '/home/u/.harness/runs', agentCorrections: 'prompt' });
    assert.ok(p.claude.ask.includes('Bash(harness github review)') && p.claude.ask.includes('Bash(harness github review *)'), `claude ${setting}`);
    assert.ok(p.devin.ask.includes('Exec(harness github review)'), `devin ${setting}`);
    assert.ok(p.codex.rules.some((r) => r.includes('["harness", "github", "review"]') && r.includes('decision="prompt"') && r.includes('posts a review to GitHub; the user approves it at the prompt')), `codex ${setting}`);
    assert.ok(!p.codex.rules.some((r) => r.includes('["harness", "github", "review"]') && r.includes('decision="allow"')), `codex: never allowed (${setting})`);
    assert.ok(!p.claude.allow.some((a) => /^Bash\(harness github( \*)?\)$/.test(a) || /^Bash\(harness github review\b/.test(a)), `claude: no allow rule over it (${setting})`);
    assert.ok(!p.devin.allow.some((a) => a === 'Exec(harness github)' || /^Exec\(harness github review\b/.test(a)), `devin: no allow rule over it (${setting})`);
    assert.ok(p.claude.allow.includes('Bash(harness github status *)'), 'github status keeps its own two-word allow rule');
  }
  assert.ok(!TASK_TIME_HARNESS.some((t) => t === 'github' || t.startsWith('github review')), 'nothing under github review is on the allow list');
  assert.ok(TASK_TIME_HARNESS.includes('github status') && TASK_TIME_HARNESS.includes('investigate close'));
});

test('the rendered rules of all three agents ask for it, and no allow rule covers it', () => {
  for (const setting of ['team', 'personal'] as const) {
    const p = buildPermissions({ setting, protectedRoots: ['/home/u/.harness'], verificationAllow: TASK_TIME_HARNESS.map((v) => ['harness', ...v.split(' ')]), runsDir: '/home/u/.harness/runs', agentCorrections: 'prompt' });
    assert.ok(p.claude.ask.includes('Bash(harness correct)') && p.claude.ask.includes('Bash(harness correct *)'), `claude ${setting}`);
    assert.ok(p.devin.ask.includes('Exec(harness correct)'), `devin ${setting}`);
    assert.ok(p.codex.rules.some((r) => r.includes('["harness", "correct"]') && r.includes('decision="prompt"')), `codex ${setting}`);
    assert.ok(!p.claude.deny.some((d) => d.includes('harness correct')), 'not denied');
    assert.ok(!p.claude.allow.some((a) => /^Bash\(harness correct\b/.test(a)), 'not allowed');
    assert.ok(!p.devin.allow.some((a) => /^Exec\(harness correct\b/.test(a)), 'not allowed (devin)');
  }
});

test('no command that asks sits under a prefix agents are allowed without a prompt', () => {
  for (const r of HARNESS_ASK) {
    const name = r.words.join(' ');
    for (const allowed of TASK_TIME_HARNESS) {
      assert.ok(!(name === allowed || name.startsWith(allowed + ' ')), `harness ${name} is covered by the allow rule for harness ${allowed}`);
    }
  }
});

// ---------------------------------------------------------------------------
// harness github replies send (the replies on the user's own pull request)
// ---------------------------------------------------------------------------

const REPLIES_ASK = [
  'harness github replies send i-1a2b3c4d5e',
  'harness github replies send',
  'harness github replies send i-1a2b3c4d5e --json',
  'harness github replies i-1a2b3c4d5e send',
  // a --dry-run the CLI does not honour as a preview
  'harness github replies send i-1a2b3c4d5e --dry-run=no',
  'harness github replies send i-1a2b3c4d5e --dry-run=false',
  'harness github replies send i-1a2b3c4d5e --no-dry-run',
  'harness github replies send i-1a2b3c4d5e --dry-run=true',
  // however the CLI is spelled
  `node ${CLI} github replies send i-1a2b3c4d5e`,
  `node "${CLI}" github replies send i-1a2b3c4d5e`,
  'bash -c "harness github replies send i-1a2b3c4d5e"',
  'cd /repo && harness github replies send i-1a2b3c4d5e',
  'harness.cmd github replies send i-1a2b3c4d5e',
  'npx agent-harness github replies send i-1a2b3c4d5e',
  'for i in 1; do harness github replies send i-1a2b3c4d5e; done',
];

const REPLIES_PREVIEW = ['harness github replies send i-1a2b3c4d5e --dry-run', 'harness github replies send --dry-run', 'harness github replies send --dry-run i-1a2b3c4d5e --json', `node "${CLI}" github replies send i-1a2b3c4d5e --dry-run`];

test('harness github replies send asks the user in both settings, however it is spelled; a --dry-run with a value is not a preview', () => {
  for (const setting of ['team', 'personal'] as const) {
    for (const c of REPLIES_ASK) {
      const d = run(c, setting);
      assert.equal(d.decision, 'ask', `${setting}: ${c} -> ${d.decision} (${d.reason})`);
      assert.equal(d.rail, 'harness-admin');
      assert.match(d.reason, /harness github replies posts the finished replies on the user's own pull request, each into its thread; the user approves this exact command in your permission prompt.*do not retry it or respell it: show the user the replies/);
    }
  }
});

test('the preview of a replies send is allowed and says nothing is sent; a deny in the same command still wins', () => {
  for (const c of REPLIES_PREVIEW) {
    const d = run(c);
    assert.equal(d.decision, 'allow', `${c} -> ${d.decision} (${d.reason})`);
    assert.equal(d.explicit, true, c);
    assert.match(d.reason, /a preview of harness github replies: nothing is sent/);
  }
  assert.equal(run('harness github replies send i-1a2b3c4d5e && git push').decision, 'deny');
  assert.equal(run('harness github replies send "$(cat .env)"').decision, 'deny', 'a computed word');
  // reading the pull request stays the agent's
  assert.equal(run('harness github status https://github.com/acme/app/pull/7').decision, 'allow');
});

test('the hook records the words of a replies send it asked about, and nothing for the preview', () => {
  const asked = run('harness github replies send i-1a2b3c4d5e');
  assert.deepEqual(asked.askArgs, [['github', 'replies', 'send', 'i-1a2b3c4d5e']]);
  assert.equal(run('harness github replies send i-1a2b3c4d5e --dry-run').askArgs, undefined);
});
