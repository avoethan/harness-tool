/**
 * Discovery runs after the install and the re-discovery cadence:
 *   - `harness discover` refuses a root other than the installed workspace
 *     (exit 4, the ledger untouched); `--max-files` after the install writes
 *     the report and findings only; `discover.run` says which runs carried a
 *     judgment bundle, an import, or left the ledger as it was;
 *   - `rediscoveryStatus` counts distinct tickets that passed the gate since
 *     the last discovery that carried no waiting bundle, `rediscoveryLine`
 *     names the counts and the flag-first commands, a waiting bundle is
 *     named instead of asking again, and no ledger is due at once.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { InstrumentationEvent } from '../../../src/types';
import { main as discoverMain } from '../../../src/commands/discover';
import { rediscoveryLine, rediscoveryStatus } from '../../../src/discover/cadence';
import { defaultConfig, saveConfig } from '../../../src/lib/config';
import { writeJson } from '../../../src/lib/fsx';
import { ledgerPath } from '../../../src/lib/paths';
import { capture } from '../commands/capture';
import { syntheticWorkspace, tempEnv } from './helpers';

function events(home: string): InstrumentationEvent[] {
  const f = path.join(home, 'logs', 'events.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

test('discover after the install: another root is refused with exit 4; --max-files leaves the ledger; the runs say what they carried', async () => {
  const env = tempEnv('harness-disc-guard-');
  delete process.env.HARNESS_NO_INSTRUMENT;
  try {
    syntheticWorkspace(env.workspace);
    saveConfig(defaultConfig({ workspaceRoot: env.workspace }));
    const first = await capture(() => discoverMain(['--no-exec', '--quiet']));
    assert.equal(first.code, 0, first.stderr);
    const ledger = fs.readFileSync(ledgerPath(), 'utf8');
    const checks = fs.readdirSync(path.join(env.harnessHome, 'ledger', 'checks')).sort();
    const other = path.join(env.root, 'other');
    fs.mkdirSync(other);
    for (const argv of [['--root', other], [other], ['--judgment', '--root', other]]) {
      const r = await capture(() => discoverMain([...argv, '--no-exec', '--quiet']));
      assert.equal(r.code, 4, `${argv.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, new RegExp(`is not this machine's configured workspace \\(${env.workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} in the harness config\\); run with that root or change it with harness install --workspace`));
    }
    assert.equal(fs.readFileSync(ledgerPath(), 'utf8'), ledger, 'the ledger is untouched');
    // the installed root, spelled out, is fine; --max-files writes the report and the findings only
    const findings = path.join(env.harnessHome, 'ledger', 'findings.json');
    fs.rmSync(findings);
    const partial = await capture(() => discoverMain(['--root', env.workspace, '--max-files', '1', '--no-exec']));
    assert.equal(partial.code, 0, partial.stderr);
    assert.match(partial.stdout, /--max-files after the install: the ledger and its checks are left as they were/);
    assert.equal(fs.readFileSync(ledgerPath(), 'utf8'), ledger, '--max-files never writes the ledger');
    assert.deepEqual(fs.readdirSync(path.join(env.harnessHome, 'ledger', 'checks')).sort(), checks, 'nor the checks');
    assert.ok(fs.existsSync(findings), 'findings.json is written');
    // the judgment form: its bundle id is on the run, the prompt and the output name the flag-first import
    const j = await capture(() => discoverMain(['--judgment', '--no-exec']));
    assert.equal(j.code, 0, j.stderr);
    const id = /judgment bundle (j\d{8}-[0-9a-f]{6})/.exec(j.stdout)![1];
    assert.match(j.stdout, new RegExp(`harness discover --import-judgment ${id} --root "`));
    const prompt = fs.readFileSync(path.join(env.harnessHome, 'judgment', id, 'prompt.md'), 'utf8');
    assert.ok(prompt.includes(`harness discover --import-judgment ${id} --root ${JSON.stringify(env.workspace)}`), prompt);
    const runs = events(env.harnessHome).filter((e) => e.event === 'discover.run');
    assert.deepEqual(runs.map((e) => e.ids ?? {}), [{}, { write: 'report-only' }, { judgment: id }]);
  } finally {
    process.env.HARNESS_NO_INSTRUMENT = '1';
    env.cleanup();
  }
});

function ev(ts: string, event: string, extra: Partial<InstrumentationEvent> = {}): InstrumentationEvent {
  return { ts, event, ...extra };
}

const pass = (ts: string, task: string, repo = 'shop-a1b2c3') => ev(ts, 'gate.verdict', { repo, task, ids: { verdict: 'PASS', mode: 'full' } });

test('the cadence counts distinct tickets that passed the gate since the last discovery', () => {
  const env = tempEnv('harness-cadence-');
  try {
    const cfg = defaultConfig({ workspaceRoot: env.workspace });
    // no ledger yet: due at once
    const none = rediscoveryStatus({ config: cfg, events: [] });
    assert.equal(none.reason, 'no-ledger');
    assert.equal(none.due, true);
    assert.match(rediscoveryLine(none)!, /^rediscovery due: no standards ledger yet\. Run: harness discover --judgment --root /);
    writeJson(ledgerPath(), { version: 1, generatedAt: '2026-10-01T00:00:00.000Z', workspaceRoot: env.workspace, records: [], skipped: [], scanners: [] });
    const log = [
      pass('2026-10-02T00:00:00.000Z', 'T-0'),
      ev('2026-10-03T00:00:00.000Z', 'discover.run'),
      pass('2026-10-04T00:00:00.000Z', 'T-1'),
      pass('2026-10-04T01:00:00.000Z', 'T-1'),
      pass('2026-10-05T00:00:00.000Z', 'T-2'),
      ev('2026-10-05T01:00:00.000Z', 'gate.verdict', { repo: 'shop-a1b2c3', task: 'T-9', ids: { verdict: 'FAIL' } }),
      pass('2026-10-06T00:00:00.000Z', 'T-3', 'web-d4e5f6'),
    ];
    const s = rediscoveryStatus({ config: cfg, events: log });
    assert.deepEqual({ due: s.due, reason: s.reason, ticketsSince: s.ticketsSince, every: s.every, lastDiscoverAt: s.lastDiscoverAt }, { due: true, reason: 'count', ticketsSince: 3, every: 1, lastDiscoverAt: '2026-10-03T00:00:00.000Z' });
    assert.match(rediscoveryLine(s)!, /^rediscovery due: 3 ticket\(s\) passed the gate since the last discovery \(2026-10-03; every 1, default\)\. /);
    // a longer cadence: not due yet, no line
    const ten = rediscoveryStatus({ config: { ...cfg, standards: { rediscoverEvery: 10 } }, events: log });
    assert.deepEqual([ten.due, ten.reason, ten.every, ten.defaultEvery], [false, 'not-due', 10, false]);
    assert.equal(rediscoveryLine(ten), null);
    const three = rediscoveryStatus({ config: { ...cfg, standards: { rediscoverEvery: 3 } }, events: log });
    assert.equal(three.due, true);
    const line = rediscoveryLine(three)!;
    assert.match(line, /^rediscovery due: 3 ticket\(s\) passed the gate since the last discovery \(2026-10-03; every 3\)\. /);
    assert.ok(line.includes(`harness discover --judgment --root ${JSON.stringify(env.workspace)}`));
    assert.ok(line.includes(`harness discover --import-judgment <id> --root ${JSON.stringify(env.workspace)}`));
    // the default is named as such
    assert.match(rediscoveryLine(rediscoveryStatus({ config: { ...cfg, standards: { rediscoverEvery: 1 } }, events: log }))!, /every 1\)/);
    assert.match(rediscoveryLine({ ...s, due: true, reason: 'count' })!, /every 1, default\)/);
    // a report-only run (--max-files after the install) does not restart the count
    const partial = rediscoveryStatus({ config: { ...cfg, standards: { rediscoverEvery: 3 } }, events: [...log, ev('2026-10-07T00:00:00.000Z', 'discover.run', { ids: { write: 'report-only' } })] });
    assert.equal(partial.ticketsSince, 3);
    // no events at all: counted from the ledger's date
    assert.equal(rediscoveryStatus({ config: cfg, events: [pass('2026-10-02T00:00:00.000Z', 'T-0')] }).ticketsSince, 1);
    // not installed: never due
    assert.equal(rediscoveryStatus({ config: null, events: log }).due, false);
  } finally {
    env.cleanup();
  }
});

test('a --judgment run newer than the last discovery is named until its import runs', () => {
  const env = tempEnv('harness-cadence-wait-');
  try {
    const cfg = { ...defaultConfig({ workspaceRoot: env.workspace }), standards: { rediscoverEvery: 1 } };
    writeJson(ledgerPath(), { version: 1, generatedAt: '2026-10-01T00:00:00.000Z', workspaceRoot: env.workspace, records: [], skipped: [], scanners: [] });
    const now = new Date('2026-10-08T00:00:00.000Z');
    const log = [ev('2026-10-03T00:00:00.000Z', 'discover.run'), pass('2026-10-04T00:00:00.000Z', 'T-1'), ev('2026-10-05T00:00:00.000Z', 'discover.run', { ids: { judgment: 'j20261005-a1b2c3' } })];
    const s = rediscoveryStatus({ config: cfg, events: log, now });
    assert.equal(s.waiting, 'j20261005-a1b2c3');
    assert.equal(s.ticketsSince, 1, 'the --judgment run does not restart the count');
    const line = rediscoveryLine(s)!;
    assert.match(line, /^discovery bundle j20261005-a1b2c3 waits for its answer: follow \S+prompt\.md, then harness judgment submit j20261005-a1b2c3 --from <file> and harness discover --import-judgment j20261005-a1b2c3 --root /);
    // the import run restarts the count and clears the wait
    const after = rediscoveryStatus({ config: cfg, events: [...log, ev('2026-10-06T00:00:00.000Z', 'discover.run', { ids: { imported: 'j20261005-a1b2c3' } })], now });
    assert.equal(after.waiting, undefined);
    assert.equal(after.ticketsSince, 0);
    assert.equal(rediscoveryLine(after), null);
    // a bundle left unanswered for more than 14 days no longer holds the cadence back
    const stale = rediscoveryStatus({ config: cfg, events: log, now: new Date('2026-10-25T00:00:00.000Z') });
    assert.equal(stale.waiting, undefined);
    assert.match(rediscoveryLine(stale)!, /^rediscovery due: 1 ticket/);
  } finally {
    env.cleanup();
  }
});
