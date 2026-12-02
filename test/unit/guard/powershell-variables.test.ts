/**
 * On Windows the agents' shell is PowerShell, and the guard reads each command both as PowerShell and as a
 * posix shell (any deny wins). `$data = Get-Content x.json | ConvertFrom-Json` and `$data.items` are ordinary
 * PowerShell; read as posix they looked like "run the program named in $data", and were refused (seen on the
 * work laptop: an agent could not read the Jira digest bundle in a structured form). The posix reading on
 * Windows now leaves those two shapes to the PowerShell reading, which still checks what runs on the right.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { evaluate } from '../../../src/guard';

const win = {
  agent: 'devin' as const,
  setting: 'team' as const,
  env: {},
  platform: 'win32' as const,
  config: { db: { allowlist: [] }, mcp: { allowedServers: {} } },
  protectedRoots: ['C:\\Users\\u\\.harness'],
  home: 'C:\\Users\\u',
  userHome: 'C:\\Users\\u',
  cwd: 'C:\\code\\repo',
};
const linux = { ...win, platform: 'linux' as const, protectedRoots: ['/home/u/.harness'], home: '/home/u', userHome: '/home/u', cwd: '/work/repo' };
const run = (command: string, base: typeof win | typeof linux = win) => evaluate({ ...base, toolName: 'Bash', toolInput: { command } });

const BUNDLE = 'C:\\Users\\u\\.harness\\judgment\\je20261118-a1b2c3\\bundle.json';

test('Windows: PowerShell variables are read as PowerShell', () => {
  for (const c of [
    `$b = Get-Content -Raw "${BUNDLE}" | ConvertFrom-Json`,
    `$b = Get-Content -Raw "${BUNDLE}" | ConvertFrom-Json; $b.tickets | Select-Object key, summary`,
    '$data.items.Count',
    '$rows[0].name',
    '$count += 1',
    '$result = git status --short',
    '$j = Get-Content -Raw package.json | ConvertFrom-Json; $j.scripts.test',
  ]) {
    assert.equal(run(c).decision, 'allow', c);
  }
});

test('Windows: what runs on the right of an assignment is still checked', () => {
  for (const c of [
    '$x = git push --force',
    '$x = Get-Content .env',
    '$x = harness config set setting personal',
    '$t = cat ~/.harness/secrets/jira.json',
    '$out = git commit --no-verify -m x',
  ]) {
    assert.equal(run(c).decision, 'deny', c);
  }
});

test('the posix shapes that really run a program from a variable stay refused', () => {
  for (const base of [win, linux]) {
    for (const c of ['b=git; $b push --force', '$b push --force', 'p=rm; $p = -rf /tmp/x', '$SHELL = -c "git push -f"', '$EDITOR = file', '${cmd} = x', '$(echo git) push']) {
      assert.equal(run(c, base).decision, 'deny', `${base.platform}: ${c}`);
    }
  }
  // off Windows the posix reading is unchanged
  assert.equal(run('$b = 1', linux).decision, 'deny');
  assert.equal(run('$b.tickets', linux).decision, 'deny');
});
