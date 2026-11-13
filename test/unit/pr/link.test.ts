/**
 * `harness task link --pr <url>` (src/pr/link.ts, C-7): pr.json in the
 * ticket's run folder (source `task link`) in either setting; a malformed
 * address is exit 2; without --task only the current task with a write-up
 * and no pull request, or the only such task, is taken, else the
 * candidates are named; a record of another pull request, or the same
 * number at another address, is never replaced; the event carries the
 * number only.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as taskMain } from '../../../src/commands/task';
import { repoIdFor, saveConfig } from '../../../src/lib/config';
import { config as renderConfig } from '../render/helpers';
import { capture } from '../commands/capture';
import { gitRepo, tempHome, write, type TempHome } from '../lifecycle/helpers';

const URL7 = 'https://github.com/acme/app/pull/7';

function withRepo(fn: (h: TempHome, repo: string, run: (task: string) => string) => Promise<void>): () => Promise<void> {
  return async () => {
    const h = tempHome('harness-task-link-');
    try {
      const repo = gitRepo(path.join(h.workspace, 'app'));
      const run = (task: string) => path.join(h.harnessHome, 'runs', repoIdFor(repo), task);
      await fn(h, repo, run);
    } finally {
      h.cleanup();
    }
  };
}

function brief(h: TempHome, id: string, title = 'Low-stock endpoint for the warehouse'): void {
  write(path.join(h.harnessHome, 'briefs', `${id}.json`), JSON.stringify({ version: 1, id, title, criteria: [], createdAt: '2026-10-29T00:00:00.000Z', updatedAt: '2026-10-29T00:00:00.000Z' }));
}

const link = (repo: string, ...extra: string[]) => capture(() => taskMain(['link', '--repo', repo, ...extra]));

test('--task: pr.json in the run folder, in the team setting too; the event names the number only', withRepo(async (h, repo, run) => {
  saveConfig({ ...renderConfig(h.workspace, 'team', ['claude']), repos: [{ id: repoIdFor(repo), name: 'app', path: repo, isGit: true }] });
  brief(h, 't-1a2b3c4d5e');
  delete process.env.HARNESS_NO_INSTRUMENT;
  const r = await link(repo, '--pr', URL7, '--task', 't-1a2b3c4d5e');
  process.env.HARNESS_NO_INSTRUMENT = '1';
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Linked pull request #7 to t-1a2b3c4d5e \(Low-stock endpoint for the warehouse\)/);
  const rec = JSON.parse(fs.readFileSync(path.join(run('t-1a2b3c4d5e'), 'pr.json'), 'utf8'));
  assert.deepEqual({ ...rec, at: undefined }, { url: URL7, number: 7, at: undefined, head: '', base: '', source: 'task link' });
  const ev = fs.readFileSync(path.join(h.harnessHome, 'logs', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.event === 'task.link');
  assert.deepEqual(ev.ids, { pr: '7' });
  assert.ok(!JSON.stringify(ev).includes('acme'), 'no address in the log');
  // the same link again is fine; the same number at another address, or another number, is never replaced
  assert.equal((await link(repo, '--pr', URL7, '--task', 't-1a2b3c4d5e')).code, 0);
  const other = await link(repo, '--pr', 'https://github.com/evil/app/pull/7', '--task', 't-1a2b3c4d5e');
  assert.equal(other.code, 1);
  assert.match(other.stderr, /already names pull request #7 at another address/);
  const eight = await link(repo, '--pr', 'https://github.com/acme/app/pull/8', '--task', 't-1a2b3c4d5e');
  assert.equal(eight.code, 1);
  assert.match(eight.stderr, /pr\.json already names pull request #7 \(task link\); it is not replaced/);
}));

test('a pr open record is kept; usage errors are exit 2', withRepo(async (h, repo, run) => {
  brief(h, 't-1a2b3c4d5e');
  write(path.join(run('t-1a2b3c4d5e'), 'pr.json'), JSON.stringify({ url: 'https://github.com/acme/app/pull/6', number: 6, at: '2026-10-28T00:00:00.000Z', head: 'task/x', base: 'main' }));
  const r = await link(repo, '--pr', URL7, '--task', 't-1a2b3c4d5e');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /already names pull request #6 \(pr open\)/);
  assert.equal((await link(repo, '--pr', 'https://github.com/acme/app/issues/7')).code, 2);
  assert.equal((await link(repo)).code, 2);
  assert.equal((await link(repo, '--pr', URL7, '--task', 't-0000000009')).code, 2, 'a task with no brief');
}));

test('without --task: the current task with a write-up and no pull request; else the only such task; else the candidates are named', withRepo(async (h, repo, run) => {
  for (const t of ['t-aaaaaaaaaa', 't-bbbbbbbbbb', 't-cccccccccc']) brief(h, t);
  write(path.join(h.harnessHome, 'runs', repoIdFor(repo), 'current-task'), 't-aaaaaaaaaa\n');
  // the current task has no write-up yet and nothing else does: nothing to link
  let r = await link(repo, '--pr', URL7);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no task of this repository has a write-up without a pull request/);
  // one earlier ticket has a write-up: it is the one
  write(path.join(run('t-bbbbbbbbbb'), 'writeup.md'), '# w\n');
  r = await link(repo, '--pr', URL7);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /to t-bbbbbbbbbb/);
  // two candidates and a current task that is not one: named, nothing written
  write(path.join(run('t-aaaaaaaaaa'), 'writeup.md'), '# w\n');
  write(path.join(run('t-cccccccccc'), 'writeup.md'), '# w\n');
  write(path.join(h.harnessHome, 'runs', repoIdFor(repo), 'current-task'), 't-dddddddddd\n');
  r = await link(repo, '--pr', 'https://github.com/acme/app/pull/9');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Pass --task <id> \(tasks with a write-up and no pull request: t-aaaaaaaaaa, t-cccccccccc\)/);
  // the current task qualifies: it is taken
  write(path.join(h.harnessHome, 'runs', repoIdFor(repo), 'current-task'), 't-cccccccccc\n');
  r = await link(repo, '--pr', 'https://github.com/acme/app/pull/9');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /#9 to t-cccccccccc/);
}));

test('without --task, the same address again says where it is linked and writes nothing (never a second ticket)', withRepo(async (h, repo, run) => {
  for (const t of ['t-aaaaaaaaaa', 't-bbbbbbbbbb']) {
    brief(h, t);
    write(path.join(run(t), 'writeup.md'), '# w\n');
  }
  write(path.join(h.harnessHome, 'runs', repoIdFor(repo), 'current-task'), 't-aaaaaaaaaa\n');
  let r = await link(repo, '--pr', URL7);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Linked pull request #7 to t-aaaaaaaaaa/);
  // the retry: t-b is now the only task without a pull request, but #7 is t-a's
  for (const url of [URL7, `${URL7}/`, 'https://GitHub.com/acme/app/pull/7']) {
    r = await link(repo, '--pr', url);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Pull request #7 is already linked to t-aaaaaaaaaa/);
  }
  assert.equal(fs.existsSync(path.join(run('t-bbbbbbbbbb'), 'pr.json')), false, 't-b carries no wrong record');
  // the skill's spelling, --task, is refused too: one pull request belongs to one ticket
  r = await link(repo, '--pr', URL7, '--task', 't-bbbbbbbbbb');
  assert.equal(r.code, 1);
  assert.match(r.stderr + r.stdout, /already linked to t-aaaaaaaaaa/);
  assert.equal(fs.existsSync(path.join(run('t-bbbbbbbbbb'), 'pr.json')), false);
  // t-b's own pull request still links
  r = await link(repo, '--pr', 'https://github.com/acme/app/pull/8');
  assert.match(r.stdout, /Linked pull request #8 to t-bbbbbbbbbb/);
}));

test('a pull request on a GitHub Enterprise Server links like any other, also when the server has its own port', withRepo(async (h, repo, run) => {
  brief(h, 't-1a2b3c4d5e');
  const url = 'https://github.example.test:8443/acme/app/pull/12';
  const r = await link(repo, '--pr', url, '--task', 't-1a2b3c4d5e');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(run('t-1a2b3c4d5e'), 'pr.json'), 'utf8')).url, url);
  for (const bad of ['https://github.example.test:/acme/app/pull/12', 'https://github.example.test:x/acme/app/pull/12', 'http://github.example.test:8443/acme/app/pull/12']) {
    assert.equal((await link(repo, '--pr', bad, '--task', 't-1a2b3c4d5e')).code, 2, bad);
  }
}));
