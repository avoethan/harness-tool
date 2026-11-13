/**
 * Investigation mode and the hooks.
 *
 * PreToolUse notes who checked or finished a report (the author's side) and who handed the
 * second reading over (`investigate verify --from`, the reader's side), for the label on the
 * report; the note never changes the decision.
 *
 * The Stop hook asks for the gate only after edits inside a git repository. An investigation
 * makes none: its report and its scratch copies live in the inbox, outside every repository.
 * The last test pins the one way that would go wrong (a git clone in the scratch folder), which
 * is why the steps `investigate start` prints forbid it.
 */
import { test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { handle as preHandle } from '../../../src/hooks/PreToolUse';
import { handle as postHandle } from '../../../src/hooks/PostToolUse';
import { handle as stopHandle } from '../../../src/hooks/Stop';
import { editsOf } from '../../../src/hooks/editlog';
import { investigateCall, whoRecord } from '../../../src/investigate/who';
import { ensureWorkDir, investigationId, reportPath, saveInvestigation, scratchDir, setCurrentInvestigation, type Investigation } from '../../../src/investigate/store';
import { loadSession } from '../../../src/lib/session';
import type { HookContext } from '../../../src/hook';
import { ctxFor, makeRepo, payload, sandbox, type Sandbox } from './helpers';

let sb: Sandbox;
let repo: string;
let inv: Investigation;

beforeEach(() => {
  sb = sandbox('harness-investigate-hooks-');
  process.env.HARNESS_NO_INSTRUMENT = '1';
  repo = makeRepo(path.join(sb.tmp, 'app'), { 'src/a.ts': 'export const a = 1;\n' });
  const { id, hash } = investigationId('Why is the export slow?');
  inv = { version: 1, id, title: 'Why is the export slow?', question: 'Why is the export slow?', questionHash: hash, source: 'question', spike: false, repos: [], startedAt: new Date().toISOString(), status: 'open' };
  saveInvestigation(inv);
  setCurrentInvestigation(id);
  assert.ok(ensureWorkDir(id).ok);
});
afterEach(() => sb.restore());

const pre = (sessionId: string, command: string, extra: Record<string, unknown> = {}, agent: HookContext['agent'] = 'claude') =>
  preHandle({ session_id: sessionId, tool_name: agent === 'devin' ? 'exec' : 'Bash', tool_input: agent === 'devin' ? { cmd: command } : { command }, cwd: repo, ...extra }, { agent, event: 'PreToolUse', sessionId });

test('the step a command line runs: check and finish are the author\'s, verify --from the reader\'s; printing the prompt, start, show and list are nobody\'s', () => {
  assert.deepEqual(investigateCall('harness investigate check'), { side: 'author', id: null });
  assert.deepEqual(investigateCall('harness investigate finish i-1a2b3c4d5e --json'), { side: 'author', id: 'i-1a2b3c4d5e' });
  assert.deepEqual(investigateCall('cd /ws && harness investigate verify i-1a2b3c4d5e --from "/home/u/.harness-inbox/investigations/i-1a2b3c4d5e/verdicts.json"'), { side: 'reader', id: 'i-1a2b3c4d5e' });
  assert.deepEqual(investigateCall('node "/opt/harness/dist/src/cli.js" investigate verify --from=/tmp/v.json'), { side: 'reader', id: null });
  for (const c of ['harness investigate verify i-1a2b3c4d5e', 'harness investigate start --question "x"', 'harness investigate show', 'harness investigate list', 'harness gate', 'echo harness investigate checks', 'harness investigate checked --from x']) {
    assert.equal(investigateCall(c), null, c);
  }
  // only the command's own words count: a --from of the next command is not this one's
  assert.equal(investigateCall('harness investigate verify i-1a2b3c4d5e; harness judgment submit x --from y'), null);
});

test('PreToolUse records the author on check and finish, and the reader on verify --from, with the session and the subagent id; the call is allowed as before', async () => {
  const check = await pre('sess-author', 'harness investigate check', { transcript_path: '/home/u/.claude/projects/p/main.jsonl' });
  assert.equal(check.exitCode, 0);
  const author = whoRecord(inv.id, 'author');
  assert.equal(author?.sessionId, 'sess-author');
  assert.equal(author?.transcriptPath, '/home/u/.claude/projects/p/main.jsonl');
  assert.equal(whoRecord(inv.id, 'reader'), null);

  const handover = await pre('sess-author', `harness investigate verify ${inv.id} --from "/home/u/.harness-inbox/investigations/${inv.id}/verdicts.json"`, { transcript_path: '/home/u/.claude/projects/p/sub.jsonl', agent_id: 'agent-7' });
  assert.equal(handover.exitCode, 0);
  const reader = whoRecord(inv.id, 'reader');
  assert.deepEqual([reader?.sessionId, reader?.agentId, reader?.tool], ['sess-author', 'agent-7', 'Bash']);

  // Devin's spelling, and finish by another session: listed after the first author
  await pre('sess-devin', `node "/opt/harness/dist/src/cli.js" investigate finish ${inv.id}`, {}, 'devin');
  assert.deepEqual(whoRecord(inv.id, 'author')?.also?.map((x) => [x.sessionId, x.agent]), [['sess-devin', 'devin']]);
});

test('nothing is recorded for the prompt, for start, show and list, for an unknown investigation, or for a denied call', async () => {
  for (const c of [`harness investigate verify ${inv.id}`, 'harness investigate start --question "Why is the export slow?"', 'harness investigate show', 'harness investigate list', 'harness investigate check i-0000000000']) {
    const r = await pre('s', c);
    assert.equal(r.exitCode, 0, c);
  }
  const denied = await pre('s', 'harness investigate check && git push --force');
  assert.equal(denied.exitCode, 2);
  assert.equal(whoRecord(inv.id, 'author'), null);
  assert.equal(whoRecord(inv.id, 'reader'), null);
  assert.equal(fs.existsSync(path.join(sb.hh, 'state', 'submits')), false);
});

test('an investigation is not asked for the gate: the report and plain scratch copies are outside every repository, so the edit log stays empty and Stop lets the agent go', async () => {
  const sid = 'sess-investigate';
  const report = reportPath(inv.id);
  const copy = path.join(scratchDir(inv.id), 'app', 'src', 'a.ts');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, 'export const a = 2;\n');
  fs.writeFileSync(report, '## Question\n');
  assert.deepEqual(editsOf(payload.claudeWrite(sid, report, repo)), [], 'writing the report is not an edit of a repository');
  assert.deepEqual(editsOf(payload.claudeEdit(sid, copy, repo)), [], 'editing a plain copy in the scratch folder is not one either');
  assert.deepEqual(editsOf(payload.devinEdit(sid, report, repo)), []);
  for (const p of [payload.claudeWrite(sid, report, repo), payload.claudeEdit(sid, copy, repo), payload.bash(sid, 'harness investigate check', repo), payload.bash(sid, 'git log --all --oneline --grep=export', repo), payload.bash(sid, `git -C "${repo}" archive --format=tar --prefix=app/ --output="${scratchDir(inv.id)}/app.tar" HEAD`, repo)]) {
    await postHandle(p, ctxFor('claude', 'PostToolUse', sid));
  }
  assert.deepEqual(loadSession(sid).edits, []);
  const stop = await stopHandle({ session_id: sid, hook_event_name: 'Stop', stop_hook_active: false }, ctxFor('claude', 'Stop', sid));
  assert.equal(stop.exitCode, 0);
  assert.equal(stop.stderr, undefined);
});

test('why the steps forbid a clone in the scratch folder: an edit inside a git repository there is logged, and Stop would ask for a gate on it', async () => {
  const sid = 'sess-clone';
  const clone = makeRepo(path.join(scratchDir(inv.id), 'clone'), { 'src/a.ts': 'export const a = 1;\n' });
  const file = path.join(clone, 'src', 'a.ts');
  assert.equal(editsOf(payload.claudeEdit(sid, file, repo)).length, 1);
  await postHandle(payload.claudeEdit(sid, file, repo), ctxFor('claude', 'PostToolUse', sid));
  const stop = await stopHandle({ session_id: sid, hook_event_name: 'Stop', stop_hook_active: false }, ctxFor('claude', 'Stop', sid));
  assert.equal(stop.exitCode, 2);
  assert.match(String(stop.stderr), /Run `harness gate`/);
});
