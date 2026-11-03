/**
 * Expiry, revert and renewal of area notes (src/understanding/refresh.ts):
 * `notesDue` by date (expired, expiring within 14 days); an expired or
 * reverted note leaves `currentNotes`, and the next render deletes its files
 * through the explicit removal list while they are as the harness wrote
 * them (an edited one is kept and recorded for the user); a renewal moves
 * the expiry by 90 days and re-renders the file with the new date.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveRepo } from '../../../src/lib/repos';
import { writeAreaBundle } from '../../../src/understanding/bundle';
import { importArea } from '../../../src/understanding/import';
import { expireUnderstanding, notesDue, notesDueLines, renderUnderstandingAll, renewUnderstanding, revertUnderstanding } from '../../../src/understanding/refresh';
import { renderingKeptBack } from '../../../src/understanding/render';
import { currentNotes, loadNote } from '../../../src/understanding/store';
import { tempHome } from '../lifecycle/helpers';
import { answer, areaWorkspace, storedNote } from './helpers';

const DAY = 86_400_000;

async function imported(folder: string, now: Date): Promise<string[]> {
  const r = resolveRepo('shop');
  if (!r.ok) throw new Error(r.error);
  const w = writeAreaBundle({ repo: r.repo, folder, now });
  if (!w.ok) throw new Error(w.error);
  answer(w.id, folder === 'src/billing' ? undefined : { purpose: { text: 'Orders: what a customer bought, before billing turns it into an invoice.', cites: ['src/orders/order.ts:1'] }, conventions: [{ statement: 'One order constant per module, exported by name and never by default.', cites: ['src/orders/order.ts'] }], traps: [] });
  const res = await importArea(w.id, { now });
  if (!res.ok || !res.stored) throw new Error(res.ok ? 'held' : res.error);
  return res.note.rendered;
}

test('notesDue lists expired and expiring notes by date; the lines name the refresh command', () => {
  const h = tempHome('harness-area-due-');
  try {
    const { repo, repoId } = areaWorkspace(h);
    const now = new Date('2026-12-31T00:00:00.000Z');
    const at = (d: number) => new Date(now.getTime() - d * DAY).toISOString();
    storedNote({ repoId, repoPath: repo, folder: 'src/billing', area: 'src-billing', importedAt: at(91) });
    storedNote({ repoId, repoPath: repo, folder: 'src/orders', area: 'src-orders', importedAt: at(85) });
    storedNote({ repoId, repoPath: repo, folder: 'src/fresh', area: 'src-fresh', importedAt: at(10) });
    storedNote({ repoId, repoPath: repo, folder: 'src/gone', area: 'src-gone', importedAt: at(95), revertedAt: at(1) });
    const due = notesDue({ now });
    assert.deepEqual(due.map((d) => [d.folder, d.reason, d.daysLeft]), [['src/billing', 'expired', undefined], ['src/orders', 'expiring', 5]]);
    const lines = notesDueLines(due);
    assert.match(lines[0], new RegExp(`^area note expired: shop \\(${repoId}\\) src/billing \\(expired \\d{4}-\\d{2}-\\d{2}\\); its files are removed by the cycle`));
    assert.match(lines[1], new RegExp(`^area note due: shop \\(${repoId}\\) src/orders \\(expires in 5 days, .*Run: harness understand area shop src/orders, then answer, submit, harness understand import <id>$`));
    assert.deepEqual(currentNotes().map((n) => n.folder).sort(), ['src/billing', 'src/fresh', 'src/orders'], 'by date a note stays current until the cycle expires it');
  } finally {
    h.cleanup();
  }
});

test('expiry: the next render deletes the pristine files and keeps an edited one; revert removes; renew re-renders with the new date', async () => {
  const h = tempHome('harness-area-expire-');
  try {
    const { repoId } = areaWorkspace(h);
    const t0 = new Date('2026-10-01T00:00:00.000Z');
    const billing = await imported('src/billing', t0);
    const orders = await imported('src/orders', t0);
    assert.equal(billing.length, 2);
    for (const p of [...billing, ...orders]) assert.ok(fs.existsSync(p), p);
    // the user edits one of the orders files; then both notes expire
    const edited = orders.find((p) => p.includes('.claude'))!;
    fs.appendFileSync(edited, '\nmy own line\n');
    const later = new Date(t0.getTime() + 91 * DAY);
    const due = notesDue({ now: later }).filter((d) => d.reason === 'expired');
    assert.equal(due.length, 2);
    for (const d of due) assert.equal(expireUnderstanding(`${d.repoId}/${d.area}`, { now: later }).ok, true);
    assert.equal(expireUnderstanding(`${repoId}/src-billing`).message.includes('already expired'), true);
    assert.deepEqual(currentNotes(), []);
    for (const p of billing) assert.ok(fs.existsSync(p), 'marking expired does not touch the files');
    const res = await renderUnderstandingAll({ now: later });
    assert.ok(res.ok, res.refused ?? res.held);
    for (const p of billing) assert.ok(!fs.existsSync(p), `${p} removed`);
    assert.ok(!fs.existsSync(orders.find((p) => p !== edited)!));
    assert.ok(fs.existsSync(edited), 'an edited note file is kept');
    assert.deepEqual(res.kept.map((k) => [k.path, k.why]), [[edited, 'edited since the harness wrote it']]);
    assert.deepEqual(renderingKeptBack().map((k) => k.path), [edited], 'recorded for the user');
    assert.deepEqual(loadNote(repoId, 'src-billing')!.rendered, []);
    assert.deepEqual(notesDue({ now: later }), [], 'nothing left to remove');
    // renew: an expired note comes back for 90 days, rendered with the new date
    const renewed = await renewUnderstanding(`${repoId}/src-billing`, { now: later });
    assert.ok(renewed.ok, renewed.message);
    const n = loadNote(repoId, 'src-billing')!;
    assert.equal(n.expiredAt, undefined);
    assert.equal(n.expiresAt, new Date(later.getTime() + 90 * DAY).toISOString());
    assert.equal(n.rendered.length, 2);
    assert.ok(fs.readFileSync(n.rendered[0], 'utf8').includes(`expires ${n.expiresAt.slice(0, 10)})`));
    // revert: marked, then rendered without it
    const rev = await revertUnderstanding(`${repoId}/src-billing`, { now: later });
    assert.ok(rev.ok);
    assert.match(rev.message, /reverted; its files are removed/);
    for (const p of n.rendered) assert.ok(!fs.existsSync(p));
    assert.ok(loadNote(repoId, 'src-billing')!.revertedAt);
    assert.equal((await renewUnderstanding(`${repoId}/src-billing`)).ok, false, 'a reverted note is understood again, not renewed');
    assert.equal(expireUnderstanding('nobody/none').ok, false);
    assert.ok(fs.existsSync(path.dirname(edited)));
  } finally {
    h.cleanup();
  }
});
