/**
 * D3 / S0-4: the PreToolUse hook records who submitted a judgment bundle when
 * it allows `harness judgment submit <id>` (session, agent, tool, and the
 * transcript path and subagent id when the hook input has them), in each
 * agent's tool-call shape; a denied call, another command, or an id with no
 * bundle records nothing; the record never changes the decision.
 */
import { test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { handle } from '../../../src/hooks/PreToolUse';
import { submitRecord } from '../../../src/judgment';
import type { HookContext } from '../../../src/hook';
import { sandbox, type Sandbox } from './helpers';

let sb: Sandbox;
let repo: string;
beforeEach(() => {
  sb = sandbox('harness-submit-');
  process.env.HARNESS_NO_INSTRUMENT = '1';
  repo = path.join(sb.tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
});
afterEach(() => sb.restore());

function bundle(id: string): void {
  const dir = path.join(sb.hh, 'judgment', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ version: 1, kind: 'review', id }));
}

const claude: HookContext = { agent: 'claude', event: 'PreToolUse', sessionId: 'sess-reviewer' };

test('an allowed Bash submit records session, agent, tool, transcript path and subagent id', async () => {
  bundle('rv20261101-ab12cd');
  const r = await handle(
    { session_id: 'sess-reviewer', transcript_path: '/home/u/.claude/projects/p/sub.jsonl', agent_id: 'agent-7', tool_name: 'Bash', tool_input: { command: 'harness judgment submit rv20261101-ab12cd --from /tmp/r.json' }, cwd: repo },
    claude,
  );
  assert.equal(r.exitCode, 0);
  const rec = submitRecord('rv20261101-ab12cd');
  assert.ok(rec, 'record written');
  assert.equal(rec!.sessionId, 'sess-reviewer');
  assert.equal(rec!.agent, 'claude');
  assert.equal(rec!.tool, 'Bash');
  assert.equal(rec!.transcriptPath, '/home/u/.claude/projects/p/sub.jsonl');
  assert.equal(rec!.agentId, 'agent-7');
  assert.ok(Date.parse(rec!.at) > 0);
});

test('Codex argv and Devin cmd spellings are recorded too; without transcript or subagent id those fields stay absent', async () => {
  bundle('rv20261101-cdx001');
  bundle('rv20261101-dvn001');
  await handle({ session_id: 'sess-codex', tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'harness judgment submit rv20261101-cdx001 --from /tmp/r.json'] }, cwd: repo }, { agent: 'codex', event: 'PreToolUse', sessionId: 'sess-codex' });
  await handle({ session_id: 'sess-devin', tool_name: 'exec', tool_input: { cmd: `node "/opt/harness/dist/src/cli.js" judgment submit rv20261101-dvn001 --from -` }, cwd: repo }, { agent: 'devin', event: 'PreToolUse', sessionId: 'sess-devin' });
  const c = submitRecord('rv20261101-cdx001')!;
  assert.equal(c.agent, 'codex');
  assert.equal(c.sessionId, 'sess-codex');
  assert.equal(c.transcriptPath, undefined);
  assert.equal(c.agentId, undefined);
  assert.equal(submitRecord('rv20261101-dvn001')!.agent, 'devin');
});

test('nothing is recorded for a denied call, another command, or an id without a bundle', async () => {
  bundle('rv20261101-ab12cd');
  // denied by the guard (the second segment pushes with --force): no record, and the denial stands
  const denied = await handle({ session_id: 's', tool_name: 'Bash', tool_input: { command: 'harness judgment submit rv20261101-ab12cd --from /tmp/r.json && git push --force' }, cwd: repo }, claude);
  assert.equal(denied.exitCode, 2);
  assert.equal(submitRecord('rv20261101-ab12cd'), null);
  await handle({ session_id: 's', tool_name: 'Bash', tool_input: { command: 'harness judgment list' }, cwd: repo }, claude);
  await handle({ session_id: 's', tool_name: 'Bash', tool_input: { command: 'harness judgment submit rv20261101-000000 --from /tmp/r.json' }, cwd: repo }, claude);
  assert.equal(submitRecord('rv20261101-000000'), null, 'no bundle, no record');
  assert.equal(fs.existsSync(path.join(sb.hh, 'state', 'submits')), false);
});

test('an id that names another path never matches; the first submit is the record and a later session goes to `also`', async () => {
  bundle('lj20261101-ab12cd');
  for (const cmd of ['harness judgment submit ../../state/x --from /tmp/r.json', 'harness judgment submit lj20261101-ab12cd/../../x --from /tmp/r.json', 'harness judgment submit .hidden --from -']) {
    await handle({ session_id: 's', tool_name: 'Bash', tool_input: { command: cmd }, cwd: repo }, claude);
  }
  assert.equal(fs.existsSync(path.join(sb.hh, 'state', 'submits')), false, 'no record for a path-shaped id');
  // the author submits, then a reviewer in another session submits the same bundle again
  await handle({ session_id: 'sess-author', tool_name: 'Bash', tool_input: { command: 'harness judgment submit lj20261101-ab12cd --from /tmp/a.json' }, cwd: repo }, { ...claude, sessionId: 'sess-author' });
  await handle({ session_id: 'sess-other', tool_name: 'Bash', tool_input: { command: 'harness judgment submit lj20261101-ab12cd --from /tmp/b.json' }, cwd: repo }, { ...claude, sessionId: 'sess-other' });
  await handle({ session_id: 'sess-author', tool_name: 'Bash', tool_input: { command: 'harness judgment submit lj20261101-ab12cd --from /tmp/a.json' }, cwd: repo }, { ...claude, sessionId: 'sess-author' });
  const rec = submitRecord('lj20261101-ab12cd')!;
  assert.equal(rec.sessionId, 'sess-author', 'the first submit is the record');
  assert.deepEqual(rec.also?.map((x) => x.sessionId), ['sess-other'], 'a later submitter is listed once');
});
