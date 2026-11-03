/**
 * `harness understand` end to end in process: area -> submit -> import ->
 * list / show / list --due / render; a current note, an open bundle and a
 * note the user reverted are reported instead of a new bundle (`--force`
 * writes one); usage errors exit 2, a refused repository exits 1; the
 * events carry counts and ids only.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../../../src/commands/understand';
import { main as judgmentMain } from '../../../src/commands/judgment';
import { main as learnMain } from '../../../src/commands/learn';
import { revertUnderstanding } from '../../../src/understanding/refresh';
import { capture } from './capture';
import { tempHome } from '../lifecycle/helpers';
import { areaWorkspace, events, GOOD } from '../understanding/helpers';

test('understand: area, submit, import, list, show, render; current, open and reverted notes are reported', async () => {
  const h = tempHome('harness-understand-cmd-');
  delete process.env.HARNESS_NO_INSTRUMENT;
  try {
    const { repoId } = areaWorkspace(h, { agents: ['claude', 'codex'] });
    const first = await capture(() => main(['area', 'shop', 'src/billing', '--json']));
    assert.equal(first.code, 0, first.stderr);
    const b = JSON.parse(first.stdout) as { status: string; bundle: string; dir: string; heads: number };
    assert.equal(b.status, 'bundle');
    assert.match(b.bundle, /^ua\d{8}-[0-9a-f]{6}$/);
    // asked again before the answer: the open bundle, not a second one
    const open = await capture(() => main(['area', 'shop', 'src/billing']));
    assert.equal(open.code, 0);
    assert.match(open.stdout, new RegExp(`^Bundle ${b.bundle} for shop/src/billing is already open; answer it: follow \\S+prompt\\.md, then harness judgment submit ${b.bundle} --from <file> and harness understand import ${b.bundle}\\. Pass --force for a new bundle\\.`));
    const answerFile = path.join(h.root, 'answer.json');
    fs.writeFileSync(answerFile, JSON.stringify({ version: 1, bundleId: b.bundle, ...GOOD }));
    const sub = await capture(() => judgmentMain(['submit', b.bundle, '--from', answerFile]));
    assert.equal(sub.code, 0, sub.stderr);
    assert.match(sub.stdout, new RegExp(`Next: harness understand import ${b.bundle}`));
    const imp = await capture(() => main(['import', b.bundle]));
    assert.equal(imp.code, 0, imp.stderr);
    assert.match(imp.stdout, /^Area note shop\/src\/billing: 1 convention\(s\), 1 trap\(s\) kept; 0 point\(s\) or citation\(s\) dropped\./);
    assert.match(imp.stdout, /Rendered \(plan a-\d{8}-\d{6}-[0-9a-f]{4}\): create ~\/\.claude\/rules\/shop--area--src-billing\.md/);
    assert.match(imp.stdout, new RegExp(`Stored ${repoId}/src-billing \\(expires \\d{4}-\\d{2}-\\d{2}\\)`));
    // a current note: reported, no bundle; --force writes one
    const current = await capture(() => main(['area', 'shop', 'src/billing']));
    assert.equal(current.code, 0);
    assert.match(current.stdout, /^A current note exists for shop\/src\/billing \(understood \d{4}-\d{2}-\d{2}, 0 of 5 files changed since; expires .*harness understand show shop src\/billing\. Pass --force to understand it again\./);
    const forced = await capture(() => main(['area', 'shop', 'src/billing', '--force', '--files', '2', '--commits', '0']));
    assert.equal(forced.code, 0, forced.stderr);
    assert.match(forced.stdout, /^Area bundle ua\d{8}-[0-9a-f]{6}: 2 file heads, 0 commits/);
    // list, show, list --due, render
    const list = await capture(() => main(['list']));
    assert.match(list.stdout, new RegExp(`^shop \\(${repoId}\\) src/billing: understood \\d{4}-\\d{2}-\\d{2}, expires \\d{4}-\\d{2}-\\d{2}; 1 conventions, 1 traps; bundle ${b.bundle}`));
    const show = await capture(() => main(['show', 'shop', 'src/billing']));
    assert.equal(show.code, 0, show.stderr);
    assert.ok(show.stdout.includes(GOOD.traps[0].statement));
    assert.match(show.stdout, /provenance: bundle ua\S+, session unknown; written by an agent, validated by the harness/);
    assert.match(show.stdout, /tree: 0 of 5 files changed since the import/);
    assert.equal((await capture(() => main(['show', 'shop', 'src/orders']))).code, 1);
    assert.match((await capture(() => main(['list', '--due']))).stdout, /^No area note is due\./);
    const render = await capture(() => main(['render']));
    assert.equal(render.code, 0, render.stderr);
    assert.match(render.stdout, /^Rendered: nothing to change on disk/);
    // the user reverts the note: not understood again without --force
    await revertUnderstanding(`${repoId}/src-billing`);
    assert.ok(!fs.existsSync(path.join(h.userHome, '.claude', 'rules', 'shop--area--src-billing.md')));
    const reverted = await capture(() => main(['area', 'shop', 'src/billing']));
    assert.match(reverted.stdout, /^The user reverted the note for shop\/src\/billing on \d{4}-\d{2}-\d{2}; it is understood again only when the user asks for it: then run harness understand area shop src\/billing --force\./);
    assert.ok(!/renew/.test(reverted.stdout), 'no renewal is offered: a reverted note is never renewed');
    // the user's review: renewing a reverted note is refused and names the command that works; the list names the review id
    const renew = await capture(() => learnMain(['review', '--renew', `understanding:${repoId}/src-billing`]));
    assert.equal(renew.code, 1);
    assert.match(renew.stdout + renew.stderr, /was reverted on \d{4}-\d{2}-\d{2}; a reverted note is not renewed: understand the area again with harness understand area shop src\/billing --force/);
    assert.match((await capture(() => main(['list']))).stdout, new RegExp(`^shop \\(${repoId}\\) src/billing: understood .*, reverted \\d{4}-\\d{2}-\\d{2}; .*; review id understanding:${repoId}/src-billing$`, 'm'));
    // the log: counts and ids, never text
    const ev = events(h.harnessHome).filter((e) => e.event.startsWith('understand.'));
    assert.deepEqual(ev.map((e) => e.event), ['understand.area', 'understand.import', 'understand.area']);
    assert.deepEqual(Object.keys(ev[0].counts).sort(), ['commits', 'files', 'heads', 'standards']);
    const log = fs.readFileSync(path.join(h.harnessHome, 'logs', 'events.jsonl'), 'utf8');
    for (const s of [GOOD.purpose.text, GOOD.conventions[0].statement, 'billing']) assert.ok(!log.includes(s), s);
  } finally {
    process.env.HARNESS_NO_INSTRUMENT = '1';
    h.cleanup();
  }
});

test('understand: usage errors exit 2; a repository outside the workspace, a bad folder or no install exit 1', async () => {
  const h = tempHome('harness-understand-usage-');
  try {
    assert.equal((await capture(() => main([]))).code, 2);
    assert.equal((await capture(() => main(['area', 'shop']))).code, 2);
    assert.equal((await capture(() => main(['import']))).code, 2);
    const noInstall = await capture(() => main(['area', '.', 'src']));
    assert.equal(noInstall.code, 1);
    assert.match(noInstall.stderr, /no install on this machine/);
    areaWorkspace(h);
    assert.equal((await capture(() => main(['area', 'shop', 'src/billing', '--files', '0']))).code, 2);
    assert.equal((await capture(() => main(['area', 'shop', 'src/billing', '--commits', '101']))).code, 2);
    const harness = await capture(() => main(['area', h.harnessHome, 'secrets']));
    assert.equal(harness.code, 1);
    const root = await capture(() => main(['area', 'shop', '.']));
    assert.equal(root.code, 1);
    assert.match(root.stderr, /name a folder, not the repository root/);
    assert.match((await capture(() => main(['import', 'ua20261029-a1b2c3']))).stderr, /no area bundle ua20261029-a1b2c3/);
  } finally {
    h.cleanup();
  }
});
