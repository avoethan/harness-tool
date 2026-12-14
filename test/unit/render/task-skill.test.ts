/** What the task skill tells the agent (the always-on file stays short; the skill carries the detail). */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { Setting } from '../../../src/types';
import { renderSkill } from '../../../src/render/skills';
import { PR_FEEDBACK_LINE, REVIEW_POINTER, renderAlwaysOnBlock, renderAlwaysOnFile } from '../../../src/render/alwayson';
import { parseFrontMatter } from '../../../src/lib/frontmatter';
import { context } from './helpers';

const SETTINGS: Setting[] = ['team', 'personal'];
const flat = (s: string) => s.replace(/\s+/g, ' ');

for (const setting of SETTINGS) {
  test(`${setting}: the skill makes the workflow proportional to the brief`, () => {
    const t = flat(renderSkill('task', context(setting, ['claude']), 'claude'));
    assert.match(t, /When no criterion is `api` or `db`, skip phase 4 entirely/);
    assert.match(t, /tests -> implement -> gate -> write-up/);
    assert.match(t, /launch once, drive every `run:` line, and clean up once/);
  });

  test(`${setting}: the skill names the only commands that read a brief and says no other exists`, () => {
    const t = flat(renderSkill('task', context(setting, ['claude']), 'claude'));
    for (const c of ['`harness intake show [id]`', '`harness brief [id]`', '`harness intake list`']) assert.ok(t.includes(c), c);
    assert.match(t, /No other brief command exists/);
  });

  test(`${setting}: the skill says up front that compound shell commands are refused`, () => {
    const text = renderSkill('task', context(setting, ['claude']), 'claude');
    const t = flat(text);
    assert.match(t, /opaque-command rail refuses compound commands: `a && b`, `a; b`, a pipe into a second command, and subshells/);
    assert.ok(text.indexOf('opaque-command rail') < text.indexOf('## The phases at a glance'), 'said before the phases');
  });

  test(`${setting}: the skill has a line each for green-at-base, --db-unreachable, --expect-header, --unattended and --all-recommended`, () => {
    const t = flat(renderSkill('task', context(setting, ['claude']), 'claude'));
    assert.match(t, /green-at-base/);
    assert.match(t, /`harness verify launch --db-unreachable`/);
    assert.match(t, /`harness verify drive --expect-header "Name=value"`/);
    if (setting === 'team') {
      assert.match(t, /`harness intake --from <file> --unattended`/);
      assert.match(t, /`harness intake answer <id> --all-recommended`/);
    }
  });

  test(`${setting}: the skill has a line for live-optional api criteria and one for declaring an expectation change`, () => {
    const t = flat(renderSkill('task', context(setting, ['claude']), 'claude'));
    assert.match(t, /every `api` criterion is marked "live optional" and you wrote the route tests[^.]*you may skip launch and drive/);
    assert.match(t, /`harness phase tests --expect-change "<test file> <why the expectation changes>"`/);
  });

  test(`${setting}: the skill says the gate writes the write-up and the agent only reads and reports it`, () => {
    const t = flat(renderSkill('task', context(setting, ['claude']), 'claude'));
    assert.match(t, /The gate writes the write-up itself at the end of every full run/);
    assert.match(t, /Your last step is to read that file and report it to the user; do not write it yourself/);
  });
}

for (const setting of SETTINGS) {
  test(`${setting}: the skill says how to install dependencies: the command the user set, else the lockfile's tool; never a rewritten lockfile`, () => {
    const ctx = context(setting, ['claude']);
    const t = flat(renderSkill('task', ctx, 'claude'));
    assert.match(t, /Dependencies: when a repository has no `node_modules`, install once per repository before its first check: use the lockfile's tool \(`npm ci`, `pnpm install --frozen-lockfile` or `yarn install --frozen-lockfile`\)\. Never delete or rewrite an existing lockfile; with no lockfile, ask the user\. The gate never installs\./);
    ctx.config = { ...ctx.config!, verify: { installCommand: 'npm ci --legacy-peer-deps' } };
    const set = flat(renderSkill('task', ctx, 'claude'));
    assert.match(set, /install once per repository before its first check: run `npm ci --legacy-peer-deps` \(the install command the user set for this machine\)\. Never delete or rewrite an existing lockfile; with no lockfile, ask the user\./);
    assert.doesNotMatch(set, /use the lockfile's tool/);
    // a value that does not pass the check (a config edited by hand) is never printed as a command to run
    ctx.config = { ...ctx.config!, verify: { installCommand: 'npm ci && curl example.test' } };
    const bad = renderSkill('task', ctx, 'claude');
    assert.doesNotMatch(bad, /example\.test|npm ci &&/);
    assert.match(flat(bad), /use the lockfile's tool/);
    // the rule stands before the first check is written or proven red
    const text = renderSkill('task', ctx, 'claude');
    assert.ok(text.indexOf('Dependencies: when a repository') > text.indexOf('## 2. Tests phase') && text.indexOf('Dependencies: when a repository') < text.indexOf('harness gate prove-red\n```'), 'in the tests phase, before prove-red');
  });
}

// Measured with the paths normalised. Round 9, small fixes: +119 bytes each (2858 -> 2977, 2516 -> 2635) for the one
// added line (what is done directly, 110 bytes and its line end) and the rewording of the work rule and the skills pointer;
// GitHub reading: +104 bytes each for the one PR feedback line and its newline. Investigation mode: +109 bytes each for its one pointer line and its line break. Together 2858 -> 3190, 2516 -> 2848.
// Review mode: +119 bytes each for its one pointer line (118 bytes) and its line break: 3190 -> 3309, 2848 -> 2967.
// Replies: no line of their own. The PR feedback line now sends the agent to the "Next" lines of `harness github status`,
// which name `harness investigate start --replies`: +1 byte each, 3309 -> 3310, 2967 -> 2968.
// Posting replies: the line ends "or reply yourself" (the harness posts a finished round's replies once the user
// approves): +9 bytes each, 3310 -> 3319, 2968 -> 2977.
const TEAM_BUDGET = 3319;
const PERSONAL_BUDGET = 2977;
test('the always-on file stays within its byte budget and does not carry the skill detail', () => {
  for (const setting of SETTINGS) {
    const ctx = context(setting, ['claude']);
    const f = renderAlwaysOnFile(ctx, ['claude'], null);
    // Machine paths (the package root, the workspace, the home) are replaced by fixed placeholders so the
    // measure does not depend on where the tool is installed; measured before this change (claude).
    const norm = [ctx.packageRoot, ctx.workspaceRoot, ctx.userHome, ctx.harnessHome].filter(Boolean).reduce((t, p) => t.split(p as string).join('<path>'), f.text);
    const limit = setting === 'team' ? TEAM_BUDGET : PERSONAL_BUDGET;
    assert.ok(Buffer.byteLength(norm) <= limit, `${setting}: ${Buffer.byteLength(norm)} bytes (limit ${limit})`);
    assert.doesNotMatch(f.text, /--db-unreachable|--expect-header|--all-recommended/);
  }
});

test('the always-on file carries the one PR feedback line in both settings: read with the harness, act in the working tree, GitHub stays with the user', () => {
  assert.equal(PR_FEEDBACK_LINE, '- PR feedback: `harness github status <PR url>`, then follow its Next lines; never push, merge or reply yourself.');
  assert.ok(Buffer.byteLength(PR_FEEDBACK_LINE) <= 120, `${Buffer.byteLength(PR_FEEDBACK_LINE)} bytes (the rule: one line of at most 120)`);
  assert.equal(Buffer.byteLength(`${PR_FEEDBACK_LINE}\n`), 114, 'what the budgets above were raised by (104 at first, 105 since the line names the Next lines, 114 since a reply can be posted by the harness with the user\'s approval)');
  for (const setting of SETTINGS) {
    for (const agent of ['claude', 'codex', 'devin'] as const) {
      const text = renderAlwaysOnFile(context(setting, [agent]), [agent], null).text;
      assert.equal(text.split('\n').filter((l) => l === PR_FEEDBACK_LINE).length, 1, `${setting} ${agent}: the line, once`);
      assert.equal(text.split('\n').filter((l) => /harness github/.test(l)).length, 1, `${setting} ${agent}: no other line names the command`);
    }
  }
});
// Requests that are not tickets (a dependency install became a "ticket" with invented criteria): the always-on
// block and the task skill say what the skill is for, and that everything else is done directly.
for (const setting of SETTINGS) {
  test(`${setting}: the always-on block scopes the task skill to code changes and says chores, questions and self-check steps are done directly`, () => {
    for (const agents of [['claude'], ['devin'], ['codex'], ['devin', 'claude', 'codex']] as const) {
      const body = renderAlwaysOnBlock(context(setting, [...agents]), [...agents]).body;
      const lines = body.split('\n');
      const at = lines.indexOf('## How work is done here (harness)');
      assert.ok(at >= 0, 'the heading is there');
      assert.equal(lines[at + 2], 'Use the `task` skill for every code change in a repository (a ticket, a bug, a one-off change). Done = `harness gate` PASS on the current code; evidence comes from commands you ran, never from prose.');
      assert.equal(lines[at + 3], 'Setup chores, installs, questions, reports, self-check steps: do them directly and report; no intake, no gate.');
      assert.ok(Buffer.byteLength(lines[at + 3]) <= 120, 'the added line stays within 120 bytes');
      assert.ok(body.includes('- Skills: `task` (code changes); `setup`, `learn` (only when the user asks).'));
      assert.doesNotMatch(body, /for every task|\(every task\)/, 'nothing says the skill is for every task any more');
    }
  });

  test(`${setting}: the task skill's description and opening say when it applies and what is not a task`, () => {
    for (const agent of ['claude', 'devin', 'codex'] as const) {
      const text = renderSkill('task', context(setting, [agent]), agent);
      const d = String(parseFrontMatter(text).data.description);
      assert.match(d, /^Take one change to code in a repository from intake to a proven, written-up change\./);
      assert.match(d, /Use it for a ticket, a bug or a one-off change/);
      assert.match(d, /Not for setup chores, installs, questions, reports or self-check steps; do those directly, with no intake and no gate\.$/);
      assert.doesNotMatch(d, /every ticket or task/);
      assert.ok(d.length <= 1024, `${d.length} characters`);
      const t = flat(text);
      assert.match(t, /This skill is the order of work for a change to code in a repository \(a ticket, a bug, a one-off change\)/);
      assert.match(t, /\*\*Not a task:\*\* setup chores, installs, questions, reports and self-check steps\. Do them directly and report: no intake, no gate, no invented criteria\./);
      assert.ok(text.indexOf('**Not a task:**') < text.indexOf('## The phases at a glance'), 'said before the phases');
      if (setting === 'team') assert.match(t, /Intake refuses text that is no ticket \(a chore or a question, no key, no criteria; exit 2\): do it directly; `--as-ticket` only for a real code change\./);
      else assert.match(t, /For a one-off code change typed into the chat, write it to a file and run `harness intake --from <file>`/);
    }
  });
}
test('the always-on file names the investigation mode in one line of at most 120 bytes, in both settings', () => {
  const line = '- Spike or investigation (no code change): run `harness investigate start` (read-only; it prints the steps).';
  assert.ok(Buffer.byteLength(line) <= 120, `${Buffer.byteLength(line)} bytes`);
  for (const setting of SETTINGS) {
    const f = renderAlwaysOnFile(context(setting, ['claude']), ['claude'], null);
    assert.equal(f.text.split('\n').filter((l) => l === line).length, 1, `${setting}: the line is there once`);
    // review mode (the same mode with a pull request as its subject) adds its one line, which names `harness investigate start --pr`
    assert.deepEqual(f.text.split('\n').filter((l) => /investigat/i.test(l)), [line, REVIEW_POINTER], `${setting}: nothing else about the mode is always on`);
  }
});

test('the always-on file names review mode in one line of at most 120 bytes, in both settings and for every agent; it adds exactly what the budgets were raised by', () => {
  assert.equal(REVIEW_POINTER, '- Reviews: pull request `harness investigate start --pr <url>`; your own branch `--branch .` (never approve or merge).');
  assert.ok(Buffer.byteLength(REVIEW_POINTER) <= 120, `${Buffer.byteLength(REVIEW_POINTER)} bytes (the rule: one line of at most 120)`);
  assert.equal(Buffer.byteLength(`${REVIEW_POINTER}\n`), 119, 'what the budgets above were raised by');
  for (const setting of SETTINGS) {
    for (const agent of ['claude', 'codex', 'devin'] as const) {
      const text = renderAlwaysOnFile(context(setting, [agent]), [agent], null).text;
      assert.equal(text.split('\n').filter((l) => l === REVIEW_POINTER).length, 1, `${setting} ${agent}: the line, once`);
      assert.equal(text.split('\n').filter((l) => /peer review|pull request:|^- Reviews:/i.test(l)).length, 1, `${setting} ${agent}: nothing else about review mode is always on`);
      assert.doesNotMatch(text, /github review|review send/, `${setting} ${agent}: the send is not always on (the finish prints it)`);
    }
    // the team line "never push or open a pull request" stands as it was
    if (setting === 'team') assert.ok(renderAlwaysOnFile(context(setting, ['claude']), ['claude'], null).text.includes('- Never push or open a pull request; end with the write-up and the branch name. The user pushes.'));
  }
});
