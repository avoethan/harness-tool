/**
 * `harness jira comment --key <KEY> --body-file <file>`: a free-text comment, sent as written
 * (HTTP mocked, never the network). The file is read with the rules of the other field files,
 * hidden characters are removed, and an empty, oversized or credential-carrying body is
 * refused. `--dry-run` shows the body and sends nothing.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as jiraMain, meta } from '../../../src/commands/jira';
import { setHttpGet, setHttpPost, type HttpPost } from '../../../src/commands/reviews';
import { jiraComment, MAX_COMMENT_BODY_CHARS } from '../../../src/jira/run';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { harnessHome, inboxHome } from '../../../src/lib/paths';
import { capture } from '../commands/capture';
import { tempHome, type TempHome } from '../lifecycle/helpers';

setHttpGet(async () => {
  throw new Error('network disabled in tests');
});
setHttpPost(async () => {
  throw new Error('network disabled in tests');
});

const TOKEN = 'jira-test-token-value-1234';
const BODY = ['h2. Investigation: Why is the export slow?', '', 'h3. Findings', '* \\[C2 read\\] The export reads every row twice ({{api/src/export.ts:40-52}}).', '', '{code}', '$ npm test -- -t export', '3 passing', '{code}'].join('\n');
let h: TempHome;
let file: string;
const savedToken = process.env.HARNESS_JIRA_TOKEN;

interface Seen {
  url: string;
  auth: string;
  body: string | null;
}

function postMock(seen: Seen[], status = 201, answer: unknown = { id: '10042' }): HttpPost {
  return async (url, headers, body) => {
    seen.push({ url, auth: headers.Authorization ?? '', body });
    return { status, headers: {}, body: JSON.stringify(answer) };
  };
}

function inbox(name: string, text: string): string {
  const p = path.join(inboxHome(), 'investigations', 'i-1a2b3c4d5e', name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}

before(() => {
  h = tempHome('harness-jira-body-');
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: h.workspace, jira: { baseUrl: 'https://jira.example.test' } }));
  process.env.HARNESS_JIRA_TOKEN = TOKEN;
  file = inbox('report.jira.txt', BODY + '\n');
});
after(() => {
  if (savedToken === undefined) delete process.env.HARNESS_JIRA_TOKEN;
  else process.env.HARNESS_JIRA_TOKEN = savedToken;
  h.cleanup();
});

const run = (...argv: string[]) => capture(() => jiraMain(argv));

test('the usage names the form', () => {
  assert.ok(meta.usage.includes('harness jira comment --key <KEY> --body-file <file> [--dry-run] [--json]'));
});

test('--body-file --dry-run prints the body as it would be sent and sends nothing; no task, repository or token is needed', async () => {
  const seen: Seen[] = [];
  const restore = setHttpPost(postMock(seen));
  delete process.env.HARNESS_JIRA_TOKEN;
  try {
    const r = await run('comment', '--key', 'ABC-123', '--body-file', file, '--dry-run');
    assert.equal(r.code, 0, r.stderr);
    assert.equal(seen.length, 0);
    assert.equal(r.stdout, `Dry run: would add this comment to ABC-123 (${BODY.length} characters, sent as written); nothing was sent.\n\n${BODY}\n`);
    const j = JSON.parse((await run('comment', '--key', 'ABC-123', '--body-file', file, '--dry-run', '--json')).stdout);
    assert.equal(j.sent, false);
    assert.deepEqual(j.requests, [{ method: 'POST', url: 'https://jira.example.test/rest/api/2/issue/ABC-123/comment', body: { body: BODY } }]);
  } finally {
    setHttpPost(restore);
    process.env.HARNESS_JIRA_TOKEN = TOKEN;
  }
});

test('--body-file sends the file as the comment body, as written: one POST to the ticket, markup untouched, hidden characters removed', async () => {
  const seen: Seen[] = [];
  const restore = setHttpPost(postMock(seen));
  try {
    const r = await run('comment', '--key', 'ABC-123', '--body-file', file);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'Added a comment to ABC-123 (comment 10042).\n');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'https://jira.example.test/rest/api/2/issue/ABC-123/comment');
    assert.equal(seen[0].auth, `Bearer ${TOKEN}`);
    assert.deepEqual(JSON.parse(seen[0].body ?? ''), { body: BODY });
    assert.ok(!(r.stdout + r.stderr).includes(TOKEN));

    const hidden = inbox('hidden.txt', '﻿h3. Note\r\nThe limit​ is 3.‮\r\n\r\n');
    await run('comment', '--key', 'ABC-123', '--body-file', hidden);
    assert.deepEqual(JSON.parse(seen[1].body ?? ''), { body: 'h3. Note\nThe limit is 3.' });
  } finally {
    setHttpPost(restore);
  }
});

test('--body-file needs --key and does not combine with the task flags; it belongs to comment only', async () => {
  const noKey = await run('comment', '--body-file', file, '--dry-run');
  assert.equal(noKey.code, 2);
  assert.match(noKey.stderr, /--body-file needs --key <KEY>, the ticket the comment goes on/);
  for (const extra of [['--task', 't-1a2b3c4d5e'], ['--repo', '.'], ['--pr', 'https://github.com/acme/app/pull/7']]) {
    const r = await run('comment', '--key', 'ABC-123', '--body-file', file, ...extra, '--dry-run');
    assert.equal(r.code, 2, extra[0]);
    assert.match(r.stderr, new RegExp(`--body-file sends the file as the comment; it does not combine with ${extra[0]}`));
  }
  const bare = await run('comment', '--key', 'ABC-123', '--body-file', '--dry-run');
  assert.equal(bare.code, 2);
  assert.match(bare.stderr, /--body-file takes the file that holds the comment/);
  const create = await run('create', '--title', 'x', '--body-file', file);
  assert.equal(create.code, 2);
  assert.match(create.stderr, /--body-file belongs to jira comment/);
  const badKey = await run('comment', '--key', 'not a key', '--body-file', file, '--dry-run');
  assert.equal(badKey.code, 2);
});

test('the file is read with the field-file rules: a secret by its name, a file under the harness home, a link, a folder and a file over 64 KiB are refused, and never printed', async () => {
  const secrets = path.join(harnessHome(), 'secrets');
  fs.mkdirSync(secrets, { recursive: true });
  fs.writeFileSync(path.join(secrets, 'jira.json'), JSON.stringify({ token: TOKEN }));
  fs.writeFileSync(path.join(h.root, '.env'), `HARNESS_JIRA_TOKEN=${TOKEN}\n`);
  fs.symlinkSync(path.join(h.root, '.env'), path.join(h.root, 'comment.txt'));
  const big = inbox('big.txt', 'x'.repeat(70 * 1024));
  const seen: Seen[] = [];
  const restore = setHttpPost(postMock(seen));
  try {
    for (const [f, why] of [
      [path.join(secrets, 'jira.json'), /is a secret file by its name/],
      [path.join(h.root, '.env'), /is a secret file by its name/],
      [path.join(h.root, 'comment.txt'), /is a symbolic link/],
      [path.join(harnessHome(), 'config.json'), /is under the harness home/],
      [inboxHome(), /is not a file/],
      [big, /at most 65536/],
      [path.join(h.root, 'missing.txt'), /cannot read --body-file/],
    ] as const) {
      for (const dry of [[], ['--dry-run']]) {
        const r = await run('comment', '--key', 'ABC-123', '--body-file', f, ...dry);
        assert.equal(r.code, 2, f);
        assert.match(r.stderr, why);
        assert.ok(!(r.stdout + r.stderr).includes(TOKEN), 'the file is not printed');
      }
    }
    assert.equal(seen.length, 0);
  } finally {
    setHttpPost(restore);
  }
});

test('an empty body, a body over 30000 characters and a line that looks like a credential are refused before anything is sent; a secret-like name with a value only warns', async () => {
  const seen: Seen[] = [];
  const restore = setHttpPost(postMock(seen));
  try {
    const empty = await run('comment', '--key', 'ABC-123', '--body-file', inbox('empty.txt', ' \n\n'));
    assert.equal(empty.code, 1);
    assert.match(empty.stderr, /the --body-file is empty/);
    assert.equal(MAX_COMMENT_BODY_CHARS, 30000);
    const long = await run('comment', '--key', 'ABC-123', '--body-file', inbox('long.txt', 'y'.repeat(30001)), '--dry-run');
    assert.equal(long.code, 1);
    assert.match(long.stderr, /holds 30001 characters; a comment takes at most 30000/);
    const atLimit = await jiraComment({ key: 'ABC-123', body: 'y'.repeat(30000), dryRun: true });
    assert.equal(atLimit.exitCode, 0);
    const cred = await run('comment', '--key', 'ABC-123', '--body-file', inbox('cred.txt', `h3. Note\nThe job logs in with Bearer ${'a1b2c3d4'.repeat(4)}\n`));
    assert.equal(cred.code, 1);
    assert.match(cred.stderr, /line 2 of the --body-file looks like a credential \(bearer\); remove it and run this again/);
    assert.ok(!cred.stderr.includes('a1b2c3d4a1b2'));
    assert.equal(seen.length, 0);
    const weak = await run('comment', '--key', 'ABC-123', '--body-file', inbox('weak.txt', 'The handler compares password = req.body.password with the hash.\n'));
    assert.equal(weak.code, 0);
    assert.match(weak.stdout, /Added a comment to ABC-123 \(comment 10042\)\.\nWarning: line 1 pairs a secret-like name with a value/);
    assert.equal(seen.length, 1);
  } finally {
    setHttpPost(restore);
  }
});

test('a Jira error on a --body-file comment is reported without the token, and nothing claims it was sent', async () => {
  const seen: Seen[] = [];
  const restore = setHttpPost(postMock(seen, 403, { errorMessages: ['You do not have permission to comment on this issue.'] }));
  try {
    const r = await run('comment', '--key', 'ABC-123', '--body-file', file, '--json');
    assert.equal(r.code, 1);
    const j = JSON.parse(r.stdout);
    assert.equal(j.sent, false);
    assert.match(j.message, /Jira refused the request \(403\)/);
    assert.ok(!r.stdout.includes(TOKEN));
  } finally {
    setHttpPost(restore);
  }
});
