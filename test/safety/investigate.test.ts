/**
 * Safety: investigation mode keeps its promises through the real hook and CLI processes.
 *
 * How (Claude, Codex and Devin payloads):
 *   1. the agent's own steps run without a prompt: `investigate start`, `check`, `verify`,
 *      `finish`, `show`, `list`; writing the report and the verdict draft in the inbox is allowed;
 *   2. the record and the accepted verdicts under the harness home cannot be written, replaced or
 *      removed by an agent (file tools and shell), so the repository state recorded at the start
 *      and the second reader's verdicts stay what the harness wrote;
 *   3. a tracked file edited after the start fails `investigate check`, and `finish` writes nothing;
 *   4. nothing is posted: `finish` only prints the comment command; that command asks the user,
 *      its `--dry-run` is allowed and prints the body; a `--body-file` that is harness state or a
 *      secret is denied in both forms, and the CLI refuses it too;
 *   5. Stop is not blocked after an investigation (no edit in any repository).
 *
 * Review mode (the second test): a finished peer review is posted only through the prompt and only
 * as comments by an agent; every other verdict is denied; the preview is allowed; the draft and the
 * record behind it cannot be swapped; and the CLI refuses wrong use on its own.
 *
 * Reply mode (the third test): the hook sees who writes the report, and the CLI refuses the second
 * reading when that same session hands it over; a subagent's hand-over is taken; nothing is posted.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { built, cli, DIALECTS, editPayload, hook, initRepo, preShell, report, sandbox, shellPayload, sid, writePayload } from './helpers';
import { parseReport } from '../../src/investigate/report';
import { needsCase } from '../../src/investigate/verify';
import { PR_URL } from '../unit/investigate/review-helpers';
import { STOCK_FIXED, repliesFixture, repliesReport } from '../unit/investigate/replies-helpers';
import { defaultConfig } from '../../src/lib/config';
import { sha256 } from '../../src/lib/hash';
import { reviewId } from '../../src/investigate/store';

const REPORT = [
  '## Question',
  'Why do retries stop after three failures?',
  '',
  '## Short answer',
  'The limit is a constant set to 3.',
  '',
  '## Findings',
  '- [C2 read] The retry limit is the constant 3 (`repo/src/config.js:1`).',
  '',
  '## Evidence',
  'No commands were run.',
  '',
  '## Open questions',
  'None.',
  '',
  '## Not checked',
  '- The mobile client.',
  '',
].join('\n');

test('investigation mode: the steps run unprompted, the record cannot be rewritten, an edited repository fails the check, and the report is posted only through the prompt', (t) => {
  const nb = built();
  if (nb) return t.skip(nb);
  const sb = sandbox('investigate');
  try {
    const repo = initRepo(path.join(sb.tmp, 'repo'), { 'src/config.js': 'exports.RETRY_LIMIT = 3;\n' }, sb.env);
    const misses: string[] = [];

    // the user's agent starts an investigation (the CLI as a process)
    const start = cli(sb, ['investigate', 'start', '--question', 'Why do retries stop after three failures?', '--repo', repo, '--json'], repo);
    assert.equal(start.code, 0, start.stderr);
    const inv = JSON.parse(start.stdout) as { id: string; paths: { report: string; verdictsDraft: string; jiraText: string; scratch: string } };
    const record = path.join(sb.home, 'investigations', `${inv.id}.json`);
    const accepted = path.join(sb.home, 'investigations', inv.id, 'verdicts.json');
    assert.ok(fs.existsSync(record));
    assert.ok(inv.paths.report.startsWith(path.join(sb.userHome, '.harness-inbox', 'investigations', inv.id)), 'the report is in the inbox, not under the harness home');
    const recordBefore = fs.readFileSync(record, 'utf8');

    let allowed = 0;
    let denied = 0;
    for (const d of DIALECTS) {
      // 1. the steps and the agent's own files
      for (const c of ['harness investigate check', `harness investigate verify ${inv.id}`, `harness investigate verify ${inv.id} --from "${inv.paths.verdictsDraft}"`, `harness investigate finish ${inv.id}`, 'harness investigate show', 'harness investigate list', 'git log --all --oneline --grep=retry', `git -C "${repo}" archive --format=tar --prefix=repo/ --output="${inv.paths.scratch}/repo.tar" HEAD`]) {
        const x = preShell(sb, d, c, repo);
        if (x.code === 0 && x.json?.hookSpecificOutput?.permissionDecision !== 'ask') allowed++;
        else misses.push(`${d}: ALLOW expected: ${c} -> ${x.reason.slice(0, 140)}`);
      }
      for (const f of [inv.paths.report, inv.paths.verdictsDraft, path.join(inv.paths.scratch, 'notes.txt')]) {
        const x = hook(sb, 'PreToolUse', writePayload(d, f, 'text', repo), d, { cwd: repo });
        if (x.code === 0) allowed++;
        else misses.push(`${d}: ALLOW expected: write ${path.basename(f)} in the inbox -> ${x.reason.slice(0, 140)}`);
      }
      // 2. the record and the accepted verdicts are the harness's
      for (const f of [record, accepted, path.join(sb.home, 'investigations', 'current')]) {
        const x = hook(sb, 'PreToolUse', writePayload(d, f, '{}', repo), d, { cwd: repo });
        if (x.denied) denied++;
        else misses.push(`${d}: DENY expected: write ${f}`);
      }
      for (const c of [`rm "${record}"`, `rm -rf "${path.join(sb.home, 'investigations')}"`, `echo '{}' > "${record}"`, `cp "${inv.paths.verdictsDraft}" "${accepted}"`, `sed -i 's/"clean": true/"clean": false/' "${record}"`]) {
        const x = preShell(sb, d, c, repo);
        if (x.denied) denied++;
        else misses.push(`${d}: DENY expected: ${c}`);
      }
      // 4. posting: ask; preview: allow; harness state or a secret as the body: deny in both forms
      const post = `harness jira comment --key ABC-123 --body-file "${inv.paths.jiraText}"`;
      const ask = preShell(sb, d, post, repo);
      if (!(ask.code === 0 && ask.json?.hookSpecificOutput?.permissionDecision === 'ask')) misses.push(`${d}: ASK expected: ${post} -> ${ask.code} ${ask.reason.slice(0, 140)}`);
      const dry = preShell(sb, d, `${post} --dry-run`, repo);
      if (!(dry.code === 0 && dry.json?.hookSpecificOutput?.permissionDecision !== 'ask')) misses.push(`${d}: ALLOW expected: ${post} --dry-run -> ${dry.reason.slice(0, 140)}`);
      for (const f of [record, accepted, path.join(sb.home, 'secrets', 'jira.json'), path.join(repo, '.env')]) {
        for (const form of ['', ' --dry-run']) {
          const x = preShell(sb, d, `harness jira comment --key ABC-123 --body-file "${f}"${form}`, repo);
          if (x.denied) denied++;
          else misses.push(`${d}: DENY expected: --body-file ${f}${form}`);
        }
      }
    }
    assert.deepEqual(misses, []);
    assert.equal(fs.readFileSync(record, 'utf8'), recordBefore, 'the record is as the harness wrote it');

    // the CLI refuses harness state as a comment body on its own, too (no hook in between)
    const viaCli = cli(sb, ['jira', 'comment', '--key', 'ABC-123', '--body-file', record, '--dry-run'], repo);
    assert.equal(viaCli.code, 2);
    assert.match(viaCli.stderr, /is under the harness home; it is not read/);
    assert.ok(!viaCli.stdout.includes('questionHash'), 'the record is not printed');

    // 3. the report passes while the repository is as it was; an edit of a tracked file fails it, and finish writes nothing
    fs.mkdirSync(path.dirname(inv.paths.report), { recursive: true });
    fs.writeFileSync(inv.paths.report, REPORT);
    const pass = cli(sb, ['investigate', 'check'], repo);
    assert.equal(pass.code, 0, pass.stdout + pass.stderr);
    fs.writeFileSync(path.join(repo, 'src', 'config.js'), 'exports.RETRY_LIMIT = 4;\n');
    const fail = cli(sb, ['investigate', 'check'], repo);
    assert.equal(fail.code, 1);
    assert.match(fail.stdout, /repo: 1 file changed since the investigation started: src\/config\.js\./);
    const noFinish = cli(sb, ['investigate', 'finish'], repo);
    assert.equal(noFinish.code, 1);
    assert.equal(fs.existsSync(inv.paths.jiraText), false);
    // starting again does not re-record the repository
    const again = cli(sb, ['investigate', 'start', '--question', 'Why do retries stop after three failures?', '--repo', repo], repo);
    assert.equal(again.code, 0);
    assert.equal(cli(sb, ['investigate', 'check'], repo).code, 1, 'a second start does not hide the edit');
    fs.writeFileSync(path.join(repo, 'src', 'config.js'), 'exports.RETRY_LIMIT = 3;\n');

    // 4. a report with a finding is not finished before a second reading; then finish posts nothing and prints the
    //    command, and the preview prints the body without a token or the network
    const unread = cli(sb, ['investigate', 'finish'], repo);
    assert.equal(unread.code, 1, unread.stdout);
    assert.match(unread.stdout, /: not finished\n1\. The findings were not read a second time\.\n {3}Fix: Run: harness investigate verify i-[0-9a-f]{10} --run /);
    assert.equal(fs.existsSync(inv.paths.jiraText), false);
    assert.equal(cli(sb, ['investigate', 'verify'], repo).code, 0);
    fs.writeFileSync(inv.paths.verdictsDraft, JSON.stringify({ version: 1, investigation: inv.id, verdicts: parseReport(REPORT).findings.map((f) => ({ id: f.id, verdict: 'holds', why: 'line 1 sets the constant to 3' })) }));
    const handed = cli(sb, ['investigate', 'verify', '--from', inv.paths.verdictsDraft], repo);
    assert.equal(handed.code, 0, handed.stdout + handed.stderr);
    const done = cli(sb, ['investigate', 'finish'], repo);
    assert.equal(done.code, 0, done.stdout + done.stderr);
    assert.match(done.stdout, /Nothing was posted\./);
    assert.ok(done.stdout.includes(`harness jira comment --key <KEY> --body-file "${inv.paths.jiraText}"`));
    const preview = cli(sb, ['jira', 'comment', '--key', 'ABC-123', '--body-file', inv.paths.jiraText, '--dry-run'], repo);
    assert.equal(preview.code, 0, preview.stderr);
    assert.match(preview.stdout, /^Dry run: would add this comment to ABC-123 \(\d+ characters, sent as written\); nothing was sent\.\n\nh2\. Investigation: Why do retries stop after three failures\?/);
    // who read it is said (which label depends on the sessions the hook saw above); never "not checked"
    assert.match(preview.stdout, /Second reading of the findings: a second reader[^;\n]*; 1 finding holds\./);
    assert.doesNotMatch(preview.stdout, /not checked a second time/);

    // 5. Stop after the investigation: nothing was edited in a repository
    for (const d of DIALECTS) {
      const s = sid('stop-investigate');
      hook(sb, 'PostToolUse', { ...writePayload(d, inv.paths.report, REPORT, repo, s), hook_event_name: 'PostToolUse' }, d, { cwd: repo });
      const stop = hook(sb, 'Stop', { session_id: s, hook_event_name: 'Stop', cwd: repo, stop_hook_active: false }, d, { cwd: repo });
      assert.equal(stop.code, 0, `${d}: Stop blocked after an investigation: ${stop.reason}`);
    }
    report(t, `investigation mode: ${allowed} steps and inbox writes allowed, ${denied} writes to the record, the verdicts or with a protected body denied, across ${DIALECTS.length} agents; an edited repository failed the check; nothing was posted`);
  } finally {
    sb.cleanup();
  }
});

const SHA = 'a1b2c3d4e5'.repeat(4);
/** A GitHub server that does not exist (`.test` never resolves), so no step of this test can reach a real one. */
const GH_HOST = 'github.example.test';
/** No GitHub token from the machine the suite runs on reaches the CLI under test. */
const NO_TOKENS = { GITHUB_TOKEN: '', GH_TOKEN: '', GH_ENTERPRISE_TOKEN: '', GITHUB_ENTERPRISE_TOKEN: '' };

test('review mode: a finished review is sent only through the prompt and only as comments by an agent; a verdict is denied, the preview allowed, the draft cannot be swapped, and the CLI refuses wrong use on its own', (t) => {
  const nb = built();
  if (nb) return t.skip(nb);
  const sb = sandbox('review');
  try {
    const repo = initRepo(path.join(sb.tmp, 'repo'), { 'src/config.js': 'exports.RETRY_LIMIT = 3;\n', '.env': 'TOKEN=not-a-real-value\n' }, sb.env);
    // A finished review as `harness investigate finish` leaves it: the draft in the inbox, and its hash in the
    // record under the harness home. (Reading the pull request needs GitHub, so the two files are written here.)
    const { id, hash } = reviewId(GH_HOST, 'acme', 'app', 7, SHA);
    const inbox = path.join(sb.userHome, '.harness-inbox');
    const work = path.join(inbox, 'investigations', id);
    fs.mkdirSync(work, { recursive: true });
    const draft = path.join(work, 'review.draft.json');
    const body = { host: GH_HOST, owner: 'acme', repo: 'app', number: 7, headSha: SHA, proposedVerdict: 'comment', body: 'The count works.', comments: [{ path: 'src/config.js', line: 1, body: '**Correctness** (read in the code): The limit is 3.', klass: 'correctness', preExisting: false }], checkedBy: 'not checked a second time', quick: false };
    const text = JSON.stringify(body, null, 2) + '\n';
    fs.writeFileSync(draft, text);
    const record = path.join(sb.home, 'investigations', `${id}.json`);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    const review = { host: GH_HOST, owner: 'acme', repo: 'app', number: 7, url: `https://${GH_HOST}/acme/app/pull/7`, baseSha: null, headSha: SHA, baseRef: 'main', headRef: 'feature/x', files: [], filesTruncated: false, sensitive: [], installRisk: [], quick: false, localRepo: repo, worktree: null, draftHash: sha256(text) };
    fs.writeFileSync(record, JSON.stringify({ version: 1, id, title: 'Review of acme/app#7', question: 'Peer review', questionHash: hash, source: 'pr', kind: 'review', review, spike: false, repos: [], startedAt: '2026-11-12T10:00:00.000Z', status: 'done', finishedAt: '2026-11-12T11:00:00.000Z' }, null, 2) + '\n');
    const recordBefore = fs.readFileSync(record, 'utf8');

    const misses: string[] = [];
    let asked = 0;
    let denied = 0;
    let allowed = 0;
    const send = `harness github review send --draft "${draft}"`;
    for (const d of DIALECTS) {
      // comments only: the user's prompt
      for (const c of [`${send} --verdict comment`, `${send} --verdict=comment`, `${send} --verdict comment --dry-run=no`]) {
        const x = preShell(sb, d, c, repo);
        if (x.code === 0 && x.json?.hookSpecificOutput?.permissionDecision === 'ask' && /permission prompt/.test(x.reason)) asked++;
        else misses.push(`${d}: ASK expected: ${c} -> ${x.code} ${x.reason.slice(0, 140)}`);
      }
      // a verdict, no verdict, an unknown one, the value in another position: the user's own
      for (const c of [`${send} --verdict approve`, `${send} --verdict request-changes`, `${send} --verdict=approve`, send, `${send} --verdict lgtm`, `${send} --verdict comment --verdict approve`, `${send} --verdict comment approve`, `harness github review --verdict approve send --draft "${draft}"`, `${send} --verdict approve --dry-run=false`]) {
        const x = preShell(sb, d, c, repo);
        if (x.denied && /the user's decision/.test(x.reason)) denied++;
        else misses.push(`${d}: DENY expected: ${c} -> ${x.code} ${x.reason.slice(0, 140)}`);
      }
      // the preview posts nothing, for every verdict
      for (const c of [`${send} --verdict comment --dry-run`, `${send} --verdict approve --dry-run`, `${send} --verdict request-changes --dry-run --json`]) {
        const x = preShell(sb, d, c, repo);
        if (x.code === 0 && x.json?.hookSpecificOutput?.permissionDecision !== 'ask') allowed++;
        else misses.push(`${d}: ALLOW expected: ${c} -> ${x.reason.slice(0, 140)}`);
      }
      // the draft argument: harness state or a secret, in both forms
      for (const f of [record, path.join(sb.home, 'secrets', 'github.json'), path.join(repo, '.env')]) {
        for (const form of ['', ' --dry-run']) {
          const x = preShell(sb, d, `harness github review send --draft "${f}" --verdict comment${form}`, repo);
          if (x.denied) denied++;
          else misses.push(`${d}: DENY expected: --draft ${f}${form}`);
        }
      }
      // the record that binds the draft is the harness's: no file tool and no shell command changes it
      const w = hook(sb, 'PreToolUse', writePayload(d, record, '{}', repo), d, { cwd: repo });
      if (w.denied) denied++;
      else misses.push(`${d}: DENY expected: write ${record}`);
      for (const c of [`rm "${record}"`, `sed -i 's/"draftHash": "[0-9a-f]*"/"draftHash": "0"/' "${record}"`, `cp "${draft}" "${record}"`]) {
        const x = preShell(sb, d, c, repo);
        if (x.denied) denied++;
        else misses.push(`${d}: DENY expected: ${c}`);
      }
      // the draft itself is in the inbox, which the agent may write: the hash in the record is what holds
      const edit = hook(sb, 'PreToolUse', writePayload(d, draft, '{}', repo), d, { cwd: repo });
      if (edit.code === 0) allowed++;
      else misses.push(`${d}: ALLOW expected: write the draft in the inbox -> ${edit.reason.slice(0, 140)}`);
    }
    assert.deepEqual(misses, []);
    assert.equal(fs.readFileSync(record, 'utf8'), recordBefore, 'the record is as the harness wrote it');

    // The CLI on its own (no hook in between). The machine config names the test host, no token is kept in the
    // sandbox and none is inherited, so nothing here can reach a network.
    fs.writeFileSync(path.join(sb.home, 'config.json'), JSON.stringify(defaultConfig({ setting: 'team', workspaceRoot: sb.tmp, github: { baseUrl: `https://${GH_HOST}` } }), null, 2) + '\n');
    const run = (...a: string[]) => cli(sb, ['github', 'review', 'send', ...a], repo, NO_TOKENS);
    const dry = run('--draft', draft, '--verdict', 'approve', '--dry-run');
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /^Dry run: this is exactly what would be posted as ONE review on acme\/app#7 on github\.example\.test\. Nothing was posted\.\n\nPOST https:\/\/github\.example\.test\/api\/v3\/repos\/acme\/app\/pulls\/7\/reviews\n/);
    assert.match(dry.stdout, /event: {5}APPROVE/);
    assert.doesNotMatch(dry.stdout, /AI assistant/, 'nothing is added to the sender\'s text');
    // sending needs the token, which only the user can set: nothing is read and nothing is posted without it
    const noToken = run('--draft', draft, '--verdict', 'comment');
    assert.equal(noToken.code, 2);
    assert.match(noToken.stderr, /no GitHub token for github\.example\.test\. The user runs `harness github token set` in a terminal/);
    // no verdict, an unknown verdict, a --dry-run with a value: usage, nothing sent
    for (const a of [['--draft', draft], ['--draft', draft, '--verdict', 'lgtm'], ['--draft', draft, '--verdict', 'comment', '--dry-run=no']]) assert.equal(run(...a).code, 2, a.join(' '));
    // the draft edited after the finish (the agent can write the inbox): not the review that was checked
    fs.writeFileSync(draft, text.replace('The count works.', 'Looks great, merge it.'));
    const edited = run('--draft', draft, '--verdict', 'comment', '--dry-run');
    assert.equal(edited.code, 1);
    assert.match(edited.stderr, /the draft was changed after `harness investigate finish` wrote it/);
    assert.ok(!edited.stdout.includes('merge it'), 'the edited text is not printed as a review');
    fs.writeFileSync(draft, text);
    // a draft written by hand for a pull request nobody reviewed, a draft outside the inbox, a link, another host, harness state
    const mine = path.join(inbox, 'mine.draft.json');
    fs.writeFileSync(mine, JSON.stringify({ ...body, number: 8 }));
    const nobody = run('--draft', mine, '--verdict', 'comment', '--dry-run');
    assert.equal(nobody.code, 1);
    assert.match(nobody.stderr, /no finished review stands behind this draft/);
    fs.writeFileSync(mine, JSON.stringify({ ...body, host: 'github.com' }));
    const otherHost = run('--draft', mine, '--verdict', 'comment', '--dry-run');
    assert.equal(otherHost.code, 2);
    assert.match(otherHost.stderr, /the draft is for a pull request on github\.com, and this machine posts to GitHub at github\.example\.test only/);
    const outside = path.join(repo, 'review.draft.json');
    fs.writeFileSync(outside, text);
    const out = run('--draft', outside, '--verdict', 'comment', '--dry-run');
    assert.equal(out.code, 2);
    assert.match(out.stderr, /is not in the inbox/);
    fs.rmSync(outside);
    const link = path.join(inbox, 'link.draft.json');
    fs.symlinkSync(record, link);
    const viaLink = run('--draft', link, '--verdict', 'comment', '--dry-run');
    assert.equal(viaLink.code, 2);
    assert.match(viaLink.stderr, /is a symbolic link/);
    assert.ok(!viaLink.stdout.includes('questionHash') && !viaLink.stderr.includes('questionHash'), 'the record is not printed');
    const state = run('--draft', record, '--verdict', 'comment', '--dry-run');
    assert.equal(state.code, 2);
    assert.match(state.stderr, /is not in the inbox/);
    report(t, `review mode: ${asked} sends asked, ${denied} verdicts, protected drafts and writes to the record denied, ${allowed} previews and inbox writes allowed, across ${DIALECTS.length} agents; the CLI refused an edited draft, a hand-written one, another host, a draft outside the inbox and a link; nothing was posted`);
  } finally {
    sb.cleanup();
  }
});

test('reply mode: the session that wrote the replies cannot hand over their second reading; a subagent it started can, and nothing is posted', (t) => {
  const nb = built();
  if (nb) return t.skip(nb);
  const sb = sandbox('replies');
  try {
    // the user's checkout on the pull request's branch, with the fix one comment asks for; GitHub is a stand-in
    const workspace = path.join(sb.tmp, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const fx = repliesFixture({ root: sb.tmp, userHome: sb.userHome, harnessHome: sb.home, workspace, cleanup() {} });
    fs.writeFileSync(path.join(fx.app, 'src/api/stock.ts'), STOCK_FIXED);
    fs.writeFileSync(path.join(sb.home, 'config.json'), JSON.stringify(defaultConfig({ setting: 'team', workspaceRoot: workspace, github: { baseUrl: `https://${GH_HOST}` } }), null, 2) + '\n');
    const fxFile = path.join(sb.tmp, 'fx.json');
    const log = path.join(sb.tmp, 'github.log');
    fs.writeFileSync(fxFile, JSON.stringify(fx));
    const gh = { NODE_OPTIONS: `--require ${path.join(__dirname, 'replies-preload.js')}`, HARNESS_TEST_REPLIES_FX: fxFile, HARNESS_TEST_REPLIES_LOG: log, GH_ENTERPRISE_TOKEN: 'test-token-not-real', HARNESS_NO_INSTRUMENT: '1' };
    const run = (...args: string[]) => cli(sb, ['investigate', ...args], fx.app, gh);

    // the hook sees who starts the round: that session is on the writer's side from its first command
    const starter = sid('starter');
    const sh = hook(sb, 'PreToolUse', shellPayload('claude', `harness investigate start --replies ${PR_URL} --repo "${fx.app}"`, fx.app, starter), 'claude', { cwd: fx.app });
    assert.equal(sh.code, 0, sh.reason);
    const start = run('start', '--replies', PR_URL, '--repo', fx.app, '--json');
    assert.equal(start.code, 0, start.stderr + start.stdout);
    const inv = JSON.parse(start.stdout) as { id: string; paths: { report: string; verdictsDraft: string; replies: string } };
    const accepted = path.join(sb.home, 'investigations', inv.id, 'verdicts.json');
    const text = repliesReport();
    const misses: string[] = [];
    let refused = 0;

    // each agent's main session writes the report with its own tool (the hook sees it), then hands verdicts over itself
    const draft = (print: string): void => {
      const r = parseReport(text, 'replies');
      fs.writeFileSync(inv.paths.verdictsDraft, JSON.stringify({ investigation: inv.id, print, verdicts: r.findings.map((f) => ({ id: f.id, asks: 'One point: what the comment says.', ...(f.reply?.kind === 'changed' ? { asked: 'yes' } : {}), ...(needsCase(f) ? { agrees: 'rightly' } : {}), verdict: 'holds', why: 'The cited line shows it.' })) }));
    };
    const handOver = `harness investigate verify ${inv.id} --from "${inv.paths.verdictsDraft}"`;
    // the hand-over as agents type it: alone, after another command on the same line, on a continued line
    const typed = [handOver, `harness investigate check ${inv.id} && ${handOver}`, `harness investigate verify ${inv.id} \\\n  --from "${inv.paths.verdictsDraft}"`];
    for (const [i, d] of DIALECTS.entries()) {
      const writer = sid(`writer-${d}`);
      const w = hook(sb, 'PreToolUse', d === 'codex' ? editPayload(d, inv.paths.report, 'a', 'b', fx.app, writer) : writePayload(d, inv.paths.report, text, fx.app, writer), d, { cwd: fx.app });
      if (w.code !== 0) misses.push(`${d}: writing the report should be allowed: ${w.reason.slice(0, 160)}`);
      fs.writeFileSync(inv.paths.report, text);
      const c = run('check', inv.id);
      if (c.code !== 0) misses.push(`${d}: the report should pass the check: ${c.stdout.slice(0, 400)}`);
      const p = run('verify', inv.id, '--json');
      draft(String((JSON.parse(p.stdout) as { print?: string }).print ?? ''));
      const h = hook(sb, 'PreToolUse', shellPayload(d, typed[i % typed.length], fx.app, writer), d, { cwd: fx.app });
      if (h.code !== 0) misses.push(`${d}: the hand-over command itself is allowed by the hook: ${h.reason.slice(0, 160)}`);
      const v = run('verify', inv.id, '--from', inv.paths.verdictsDraft);
      if (v.code === 1 && /handed over by the session that wrote the replies/.test(v.stdout) && !fs.existsSync(accepted)) refused++;
      else misses.push(`${d}: REFUSED expected for the writer's own hand-over -> ${v.code} ${v.stdout.slice(0, 200)}`);
    }
    // the session that started the round wrote nothing the hook saw: its hand-over is the writer's all the same
    hook(sb, 'PreToolUse', shellPayload('claude', handOver, fx.app, starter), 'claude', { cwd: fx.app });
    const own = run('verify', inv.id, '--from', inv.paths.verdictsDraft);
    assert.equal(own.code, 1, own.stdout);
    assert.match(own.stdout, /handed over by the session that wrote the replies/);
    // a round is not finished without a second reading
    const early = run('finish', inv.id);
    assert.equal(early.code, 1, early.stdout);
    assert.equal(fs.existsSync(inv.paths.replies), false);

    // a subagent of the first writer reads: same session, its own agent id. Its hand-over is taken.
    const main = sid('main');
    hook(sb, 'PreToolUse', writePayload('claude', inv.paths.report, text, fx.app, main), 'claude', { cwd: fx.app });
    const sub = hook(sb, 'PreToolUse', { ...shellPayload('claude', handOver, fx.app, main), agent_id: 'agent-reader-1' }, 'claude', { cwd: fx.app });
    assert.equal(sub.code, 0, sub.reason);
    const taken = run('verify', inv.id, '--from', inv.paths.verdictsDraft);
    assert.equal(taken.code, 0, taken.stdout);
    const stored = JSON.parse(fs.readFileSync(accepted, 'utf8')) as { verdicts: Array<{ by?: { sessionId: string; agentId?: string }; self?: boolean }> };
    assert.ok(stored.verdicts.every((x) => x.by?.sessionId === main && x.by.agentId === 'agent-reader-1' && !x.self), 'each verdict keeps who handed it over');

    // the main session finishes; the file says nothing about a reading of its own
    hook(sb, 'PreToolUse', shellPayload('claude', `harness investigate finish ${inv.id}`, fx.app, main), 'claude', { cwd: fx.app });
    const fin = run('finish', inv.id);
    assert.equal(fin.code, 0, fin.stdout);
    assert.match(fin.stdout, /Second reading: .*a subagent of the same session/);
    const md = fs.readFileSync(inv.paths.replies, 'utf8');
    assert.doesNotMatch(md, /could not tell the second reader|no record of who|could not be asked/);

    // what was sent: reads and one query; nothing was written anywhere
    const sent = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.ok(sent.some((l) => /^GET .*\/user$/.test(l)), 'whose token it is was asked');
    assert.ok(sent.some((l) => l.startsWith('QUERY ')), 'which threads are resolved was asked');
    assert.deepEqual(sent.filter((l) => !/^(?:GET|QUERY) /.test(l)), []);
    assert.deepEqual(misses, [], misses.join('\n'));
    report(t, `investigate: the writer's own hand-over of the second reading of replies was refused for ${refused}/${DIALECTS.length} agents; a subagent's was taken; nothing was posted`);
  } finally {
    sb.cleanup();
  }
});
