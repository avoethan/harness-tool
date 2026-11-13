/**
 * The Jira writes through the hook: `harness jira create --yes`, `comment` and `update --yes`
 * come back as exit 0 with the PreToolUse `ask` JSON (the agent's own prompt puts the call to
 * the user), the preview forms as a plain allow, and with `jira.agentWrites user` in the config
 * as a deny; a deny of another rail in the same command wins; the event log records guard.ask.
 */
import { test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { handle, askOutput } from '../../../src/hooks/PreToolUse';
import { renderOutput } from '../../../src/hook';
import type { HookContext } from '../../../src/hook';
import { sandbox, type Sandbox } from './helpers';

let sb: Sandbox;
let repo: string;
beforeEach(() => {
  sb = sandbox('harness-ask-');
  repo = path.join(sb.tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
});
afterEach(() => sb.restore());

function config(extra: Record<string, unknown> = {}): void {
  fs.mkdirSync(sb.hh, { recursive: true });
  fs.writeFileSync(path.join(sb.hh, 'config.json'), JSON.stringify({ version: 1, setting: 'team', workspaceRoot: sb.tmp, agents: ['claude', 'devin', 'codex'], repos: [], ...extra }));
}

const ctxFor = (agent: 'claude' | 'devin' | 'codex'): HookContext => ({ agent, event: 'PreToolUse', sessionId: `sess-${agent}` });
const call = (agent: 'claude' | 'devin' | 'codex', command: string) =>
  handle({ session_id: `sess-${agent}`, tool_name: agent === 'devin' ? 'exec' : 'Bash', tool_input: { command }, cwd: repo }, ctxFor(agent));

test('a sending Jira write is answered ask for every agent, in the Claude JSON shape; the event log says guard.ask', async () => {
  config();
  for (const agent of ['claude', 'devin', 'codex'] as const) {
    for (const cmd of ['harness jira create --draft /tmp/x.ticket.txt --yes', 'harness jira comment --pr https://github.com/acme/app/pull/7', 'harness jira update SHOP-1 --title x --yes']) {
      const r = await call(agent, cmd);
      assert.equal(r.exitCode, 0, `${agent}: ${cmd}`);
      assert.deepEqual(Object.keys(r.stdout ?? {}), ['hookSpecificOutput'], `${agent}: ${cmd} carries the ask JSON`);
      const out = renderOutput(agent, 'PreToolUse', r) as { hookSpecificOutput: Record<string, string> };
      assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
      assert.equal(out.hookSpecificOutput.permissionDecision, 'ask');
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /approves this exact command in your permission prompt/);
      assert.ok(!r.stderr, 'nothing on stderr: it is not a block');
    }
  }
  const events = fs.readFileSync(path.join(sb.hh, 'logs', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { event: string; ids?: { rail?: string } });
  assert.equal(events.filter((e) => e.event === 'guard.ask').length, 9);
  assert.ok(events.filter((e) => e.event === 'guard.ask').every((e) => e.ids?.rail === 'harness-admin'));
  assert.equal(events.filter((e) => e.event === 'guard.deny').length, 0);
});

test('the preview forms are a plain allow; a deny of another rail in the same command wins over the ask', async () => {
  config();
  // a preview is an explicit allow (the rendered prefix ask rule would prompt otherwise); a read verb is a plain allow
  for (const cmd of ['harness jira create --draft /tmp/x.ticket.txt', 'harness jira comment --dry-run', 'harness jira update SHOP-1 --title x']) {
    const r = await call('claude', cmd);
    assert.equal(r.exitCode, 0, cmd);
    assert.equal((r.stdout as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, 'allow', cmd);
  }
  assert.deepEqual(await call('claude', 'harness jira draft --for SHOP-1'), { exitCode: 0 });
  for (const cmd of ['harness jira comment && git push --force', 'HARNESS_HOME=/tmp/x harness jira create --yes']) {
    const r = await call('claude', cmd);
    assert.equal(r.exitCode, 2, cmd);
    assert.equal(r.stdout, undefined);
  }
});

test('jira.agentWrites user: the writes are denied to agents as in 0.13, previews included; the token always is', async () => {
  config({ jira: { agentWrites: 'user' } });
  for (const cmd of ['harness jira create --draft /tmp/x.ticket.txt --yes', 'harness jira create --draft /tmp/x.ticket.txt', 'harness jira comment --dry-run', 'harness jira update SHOP-1 --title x']) {
    const r = await call('devin', cmd);
    assert.equal(r.exitCode, 2, cmd);
    assert.match(r.stderr ?? '', /jira\.agentWrites is set to user/);
  }
  config();
  for (const agent of ['claude', 'devin', 'codex'] as const) {
    const r = await call(agent, 'harness jira token status');
    assert.equal(r.exitCode, 2, `${agent}: token`);
  }
});

test('a --body-file comment: the send asks, the --dry-run preview is an explicit allow, and a file that is a secret or harness state is denied in both forms', async () => {
  config();
  const file = '/home/u/.harness-inbox/investigations/i-1a2b3c4d5e/report.jira.txt';
  for (const agent of ['claude', 'devin', 'codex'] as const) {
    const send = await call(agent, `harness jira comment --key ABC-123 --body-file "${file}"`);
    assert.equal(send.exitCode, 0, agent);
    assert.equal((send.stdout as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, 'ask', agent);
    const preview = await call(agent, `harness jira comment --key ABC-123 --body-file "${file}" --dry-run`);
    assert.equal(preview.exitCode, 0, agent);
    assert.equal((preview.stdout as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, 'allow', agent);
    for (const bad of [path.join(sb.hh, 'secrets', 'jira.json'), path.join(sb.hh, 'investigations', 'i-1a2b3c4d5e.json'), '.env', '~/.ssh/id_ed25519']) {
      for (const dry of ['', ' --dry-run']) {
        const r = await call(agent, `harness jira comment --key ABC-123 --body-file ${bad}${dry}`);
        assert.equal(r.exitCode, 2, `${agent}: ${bad}${dry}`);
        assert.match(r.stderr ?? '', /harness jira comment would read .*it is never read into a ticket or the transcript/);
      }
    }
  }
});

test('a review send through the hook: comments only asks, a verdict is denied with the reason, the preview is an explicit allow; jira.agentWrites does not change it; the draft file is checked in every form', async () => {
  const draft = '/home/u/.harness-inbox/investigations/i-1a2b3c4d5e/review.draft.json';
  const send = `harness github review send --draft "${draft}"`;
  for (const cfg of [{}, { jira: { agentWrites: 'user' } }]) {
    config(cfg);
    for (const agent of ['claude', 'devin', 'codex'] as const) {
      const ask = await call(agent, `${send} --verdict comment`);
      assert.equal(ask.exitCode, 0, agent);
      const out = ask.stdout as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
      assert.deepEqual([out.hookSpecificOutput.hookEventName, out.hookSpecificOutput.permissionDecision], ['PreToolUse', 'ask'], agent);
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /harness github review posts a review on a pull request \(comments only, no verdict\); the user approves this exact command in your permission prompt/);
      for (const verdict of ['--verdict approve', '--verdict request-changes', '--verdict=approve', '', '--verdict lgtm', '--verdict comment --verdict approve']) {
        const r = await call(agent, `${send} ${verdict}`);
        assert.equal(r.exitCode, 2, `${agent}: ${verdict}`);
        assert.match(r.stderr ?? '', /a verdict other than comment .* is the user's decision.*ask the user to run: harness github review send/);
      }
      for (const verdict of ['comment', 'approve', 'request-changes']) {
        const preview = await call(agent, `${send} --verdict ${verdict} --dry-run`);
        assert.equal(preview.exitCode, 0, `${agent}: ${verdict}`);
        assert.equal((preview.stdout as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, 'allow', `${agent}: ${verdict}`);
      }
      for (const bad of [path.join(sb.hh, 'secrets', 'github.json'), path.join(sb.hh, 'investigations', 'i-1a2b3c4d5e.json'), '.env']) {
        for (const dry of ['', ' --dry-run']) {
          const r = await call(agent, `harness github review send --draft ${bad} --verdict comment${dry}`);
          assert.equal(r.exitCode, 2, `${agent}: ${bad}${dry}`);
          assert.match(r.stderr ?? '', /harness github(?: review)? would read .*it is never read into (?:a review|a brief, a report) or the transcript/);
        }
      }
    }
  }
  const log = fs.readFileSync(path.join(sb.hh, 'logs', 'events.jsonl'), 'utf8');
  assert.ok(log.includes('"guard.ask"') && !log.includes('review.draft.json') && !log.includes('approve'), 'the event log carries the decision, never the command');
});

test('askOutput is the documented PreToolUse ask shape', () => {
  assert.deepEqual(askOutput('why'), { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'why' } });
});
