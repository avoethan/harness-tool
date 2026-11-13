/**
 * A harness command is never pointed at a secret: `harness intake --from ~/.harness/secrets/jira.json`
 * printed the token as a "ticket" (found in Round 9). The guard denies it, and the command refuses it.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { evaluate } from '../../../src/guard';
import { main as intakeMain } from '../../../src/commands/intake';
import { capture } from '../commands/capture';
import { tempHome, type TempHome } from '../lifecycle/helpers';

const base = {
  agent: 'claude' as const,
  setting: 'team' as const,
  env: {},
  config: { db: { allowlist: [] }, mcp: { allowedServers: {} } },
  protectedRoots: ['/home/u/.harness', '/home/u/.claude'],
  home: '/home/u',
  cwd: '/work/repo',
};
const run = (command: string) => evaluate({ ...base, toolName: 'Bash', toolInput: { command } });

test('the guard denies a harness command whose file argument is a secret by its name, or harness state for intake and investigate', () => {
  const secrets = [
    'harness intake --from /home/u/.harness/secrets/jira.json',
    'harness intake --from=/home/u/.harness/secrets/github.json',
    'harness intake --from .env',
    'harness intake --from ../other/.env.production --json',
    'harness intake --from /home/u/.ssh/id_rsa',
    'harness investigate start --from /home/u/.aws/credentials',
    'harness investigate verify --from server.pem',
    'node /opt/tools/harness/dist/src/cli.js intake --from /home/u/.harness/secrets/jira.json',
    'harness writeup --from .env',
  ];
  for (const c of secrets) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `${c} -> ${d.decision}`);
    assert.equal(d.rail, 'secrets', c);
    assert.match(d.reason, /is a secret or env file by its name; it is never read/);
  }
  const state = ['harness intake --from /home/u/.harness/config.json', 'harness intake --from /home/u/.harness/briefs/t-1a2b3c4d5e.json', 'harness investigate start --from /home/u/.claude/settings.json'];
  for (const c of state) {
    const d = run(c);
    assert.equal(d.decision, 'deny', `${c} -> ${d.decision}`);
    assert.equal(d.rail, 'protect', c);
  }
  // a ticket file, the inbox, an example env file and prose that mentions a secret name stay allowed
  for (const c of [
    'harness intake --from ticket.txt',
    'harness intake --from /home/u/.harness-inbox/ABC-123.txt',
    'harness intake --from -',
    'harness intake --from docs/.env.example',
    'harness intake answer t-1a2b3c4d5e --q 1 --answer "read it from the .env file"',
    'harness investigate start --question "Why is server.pem loaded twice?"',
    'harness investigate start --from /home/u/.harness-inbox/question.txt',
  ]) {
    assert.equal(run(c).decision, 'allow', c);
  }
});

let h: TempHome;
before(() => {
  h = tempHome('harness-input-files-');
});
after(() => h.cleanup());

test('harness intake --from refuses a secret file and harness state itself, by the path given or the path it resolves to', async () => {
  const secret = path.join(h.harnessHome, 'secrets', 'jira.json');
  fs.mkdirSync(path.dirname(secret), { recursive: true });
  fs.writeFileSync(secret, JSON.stringify({ token: 'not-a-real-token' }));
  const env = path.join(h.root, '.env');
  fs.writeFileSync(env, 'API_KEY=not-a-real-key\n');
  const link = path.join(h.root, 'ticket.txt');
  fs.symlinkSync(secret, link);
  for (const [file, why] of [
    [secret, /is a secret or env file by its name|is under the harness home/],
    [env, /is a secret or env file by its name/],
    [link, /is a secret or env file by its name|is under the harness home/],
    [path.join(h.harnessHome, 'config.json'), /is under the harness home/],
  ] as const) {
    const r = await capture(() => intakeMain(['--from', file]));
    assert.equal(r.code, 2, file);
    assert.match(r.stderr, why, file);
    assert.doesNotMatch(r.stdout + r.stderr, /not-a-real-token|not-a-real-key/, 'nothing of the file is printed');
  }
});
