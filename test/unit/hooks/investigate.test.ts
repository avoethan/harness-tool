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
import { investigateCall, investigateCalls, isWriter, reportWritten, sameCaller, takeCall, whoRecord } from '../../../src/investigate/who';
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
  assert.deepEqual(investigateCall('harness investigate check'), { side: 'author', id: null, verb: 'check' });
  assert.deepEqual(investigateCall('harness investigate finish i-1a2b3c4d5e --json'), { side: 'author', id: 'i-1a2b3c4d5e', verb: 'finish' });
  assert.deepEqual(investigateCall('cd /ws && harness investigate verify i-1a2b3c4d5e --from "/home/u/.harness-inbox/investigations/i-1a2b3c4d5e/verdicts.json"'), { side: 'reader', id: 'i-1a2b3c4d5e', verb: 'verify' });
  assert.deepEqual(investigateCall('node "/opt/harness/dist/src/cli.js" investigate verify --from=/tmp/v.json'), { side: 'reader', id: null, verb: 'verify' });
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

test('PreToolUse records who wrote the report: a write or an edit of report.md, or a shell redirect into it; reading it is not writing it', async () => {
  const report = reportPath(inv.id);
  const tool = (sessionId: string, tool_name: string, tool_input: Record<string, unknown>, extra: Record<string, unknown> = {}) => preHandle({ session_id: sessionId, tool_name, tool_input, cwd: repo, ...extra }, { agent: 'claude', event: 'PreToolUse', sessionId });
  // a reader reads the report and the threads: no record
  await tool('sess-reader', 'Read', { file_path: report });
  await pre('sess-reader', `cat "${report}"`);
  await pre('sess-reader', `grep -n T1 "${report}" > /tmp/out.txt`);
  await tool('sess-reader', 'Write', { file_path: path.join(path.dirname(report), 'notes.md'), content: 'x' });
  assert.equal(whoRecord(inv.id, 'writer'), null);
  // the writer writes it with a tool, then another session rewrites it from the shell
  await tool('sess-writer', 'Write', { file_path: report, content: '## Question\n' }, { transcript_path: '/t/main.jsonl' });
  assert.deepEqual([whoRecord(inv.id, 'writer')?.sessionId, whoRecord(inv.id, 'writer')?.tool], ['sess-writer', 'Write']);
  await tool('sess-writer', 'Edit', { file_path: report, old_string: 'a', new_string: 'b' }, { transcript_path: '/t/main.jsonl' });
  assert.equal(whoRecord(inv.id, 'writer')?.also, undefined, 'the same session is on record once');
  await pre('sess-shell', `cat > "${report}" <<'EOF'\n## Question\nEOF`);
  await pre('sess-tee', `printf 'x' | tee -a ${report}`);
  await pre('sess-ps', `Set-Content -Path "${report}" -Value $text`, {}, 'devin');
  assert.deepEqual(whoRecord(inv.id, 'writer')?.also?.map((x) => x.sessionId), ['sess-shell', 'sess-tee', 'sess-ps']);
  assert.ok(isWriter(inv.id, { sessionId: 'sess-writer', agent: 'claude', transcriptPath: '/t/main.jsonl' }));
  // a subagent of the writing session is somebody else: it did not write the report
  assert.equal(isWriter(inv.id, { sessionId: 'sess-writer', agent: 'claude', transcriptPath: '/t/main.jsonl', agentId: 'agent-3' }), false);
  // a path that only looks like the report is not it
  assert.equal(reportWritten(null, [path.join(sb.tmp, inv.id, 'report.md')]), null);
  assert.equal(reportWritten(`echo x > ./${inv.id}/report.md`), null);
  assert.equal(reportWritten(null, [report]), inv.id);
  // other ways a shell writes it; copying it somewhere else, or changing another file next to it, is not one
  for (const c of [`cp /tmp/draft.md "${report}"`, `mv /tmp/draft.md ${report}`, `sed -i 's/a/b/' "${report}"`, `perl -pi -e 's/a/b/' ${report}`, `cd /tmp && echo x >> '${report}'`, `Copy-Item draft.md -Destination "${report}" -Force`, `$text | Out-File -FilePath "${report}"`, `python3 make.py 2>&1 > ${report}`]) {
    assert.equal(reportWritten(c), inv.id, c);
  }
  for (const c of [`cp "${report}" /tmp/copy.md`, `cat ${report} | tee /tmp/copy.md`, `sed -n 1,20p "${report}"`, `sed -i 's/a/b/' /tmp/other.md; cat ${report}`, `wc -l < ${report}`, `echo "see ${report}" > /tmp/note.txt`, `diff ${report} /tmp/copy.md > /tmp/d.txt`]) {
    assert.equal(reportWritten(c), null, c);
  }
});

test('PreToolUse leaves a note of the very hand-over and the very finish for the command to take once; a check leaves none, and an old note is not taken', async () => {
  await pre('sess-a', `harness investigate check ${inv.id}`);
  assert.equal(takeCall(inv.id, 'handover'), null);
  assert.equal(takeCall(inv.id, 'finish'), null);
  await pre('sess-r', `harness investigate verify ${inv.id} --from v.json`, { transcript_path: '/t/sub.jsonl', agent_id: 'agent-7' });
  await pre('sess-a', `harness investigate finish ${inv.id}`);
  assert.deepEqual(takeCall(inv.id, 'handover'), { sessionId: 'sess-r', agent: 'claude', transcriptPath: '/t/sub.jsonl', agentId: 'agent-7' });
  assert.equal(takeCall(inv.id, 'handover'), null, 'a note is for one call');
  assert.deepEqual(takeCall(inv.id, 'finish'), { sessionId: 'sess-a', agent: 'claude' });
  // a call the hook allowed long ago and that never ran says nothing about the call that runs now
  await pre('sess-r', `harness investigate verify ${inv.id} --from v.json`);
  assert.equal(takeCall(inv.id, 'handover', new Date(Date.now() + 16 * 60_000)), null);
  // two callers: the same session and agent is the same caller; a subagent or another transcript is not
  const a = { sessionId: 's', agent: 'claude', transcriptPath: '/t/a.jsonl' };
  assert.ok(sameCaller(a, { ...a }));
  assert.equal(sameCaller(a, { ...a, agentId: 'x' }), false);
  assert.equal(sameCaller(a, { ...a, transcriptPath: '/t/b.jsonl' }), false);
  assert.equal(sameCaller({ sessionId: 'unknown', agent: 'claude' }, { sessionId: 'unknown', agent: 'claude' }), false, 'no session id is nobody');
});

test('a command line is read loosely: every investigate step in it counts, after `&&`, on a continued line, with quoted words and inside `bash -c`', () => {
  const id = 'i-1a2b3c4d5e';
  const steps = (c: string): string[] => investigateCalls(c).map((x) => `${x.verb}:${x.side}:${x.id ?? '-'}`);
  assert.deepEqual(steps(`harness investigate check ${id} && harness investigate verify ${id} --from v.json`), [`check:author:${id}`, `verify:reader:${id}`]);
  assert.deepEqual(steps(`harness investigate verify ${id} \\\n  --from v.json`), [`verify:reader:${id}`]);
  assert.deepEqual(steps(`harness investigate verify ${id} \`\n  --from v.json`), [`verify:reader:${id}`], 'a line continued the PowerShell way');
  assert.deepEqual(steps(`harness investigate verify "${id}" "--from" 'v.json'`), [`verify:reader:${id}`]);
  assert.deepEqual(steps(`bash -c "harness investigate verify ${id} --from v.json"`), [`verify:reader:${id}`]);
  assert.deepEqual(steps(`& "C:\\tools\\harness.cmd" investigate verify ${id} --from=C:\\tmp\\v.json; harness.exe investigate finish ${id}`), [`verify:reader:${id}`, `finish:author:${id}`]);
  assert.deepEqual(steps(`out=$(harness investigate check ${id}); harness investigate finish ${id}`), [`check:author:${id}`, `finish:author:${id}`]);
  // the start of a round of replies is the writer's; any other start is nobody's
  assert.deepEqual(steps('harness investigate start --replies https://github.example.test/acme/app/pull/7 --json'), ['start:writer:-']);
  assert.deepEqual(steps('harness investigate start --pr https://github.example.test/acme/app/pull/7'), []);
  // the first step of the author or the reader, as before
  assert.deepEqual(investigateCall(`harness investigate start --replies u && harness investigate check ${id}`), { side: 'author', id, verb: 'check' });
});

test('PreToolUse leaves a note of who starts a round of replies, for the start to take once', async () => {
  await pre('sess-w', 'harness investigate start --question "why"');
  assert.equal(takeCall('', 'start'), null);
  await pre('sess-w', 'cd /ws && harness investigate start --replies https://github.example.test/acme/app/pull/7', { transcript_path: '/t/main.jsonl' });
  assert.deepEqual(takeCall('', 'start'), { sessionId: 'sess-w', agent: 'claude', transcriptPath: '/t/main.jsonl' });
  assert.equal(takeCall('', 'start'), null, 'a note is for one call');
});

test('who wrote the report, from the folder the command runs in: a path told from it or from a `cd` before it, a copy into the folder, `dd`, `>|`; what is read from is not written', () => {
  const report = reportPath(inv.id);
  const dir = path.dirname(report);
  for (const [c, cwd] of [
    [`cd "${dir}" && cat > report.md <<'EOF'\nx\nEOF`, null],
    ['echo x >> report.md', dir],
    [`cd ${path.dirname(dir)}; printf x | tee ${inv.id}/report.md`, null],
    [`cp /tmp/draft/report.md "${dir}/"`, null],
    [`mv /tmp/report.md ${dir}`, null],
    [`echo x >| "${report}"`, null],
    [`dd if=/tmp/draft.md of=${report}`, null],
    [`truncate -s 0 ${report}`, null],
    [`rsync /tmp/draft.md ${report}`, null],
    [`patch ${report} < /tmp/fix.diff`, null],
  ] as Array<[string, string | null]>) {
    assert.equal(reportWritten(c, [], cwd), inv.id, c);
  }
  for (const [c, cwd] of [
    [`tee /tmp/copy.md < ${report}`, null],
    [`cp /tmp/draft.md "${dir}/"`, null],
    ['echo x >> report.md', repo],
    [`cd "${dir}" && cat report.md`, null],
    [`dd if=${report} of=/tmp/copy.md`, null],
    [`cd /tmp && cp "${report}" .`, null],
  ] as Array<[string, string | null]>) {
    assert.equal(reportWritten(c, [], cwd), null, c);
  }
  // a file tool that names the report from the call's folder
  assert.equal(reportWritten(null, ['report.md'], dir), inv.id);
  assert.equal(reportWritten(null, ['report.md'], repo), null);
});

