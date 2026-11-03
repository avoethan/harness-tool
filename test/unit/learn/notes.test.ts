/**
 * `harness learn review --revert understanding:<repoId>/<area>` (an area
 * note through the learn review): the applier's outcome decides the exit
 * code, so a rail refusal (the integrity check) is exit 4 even though the
 * note's record already says reverted, and a held render is not reported
 * as done.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveRepo } from '../../../src/lib/repos';
import { writeAreaBundle } from '../../../src/understanding/bundle';
import { importArea } from '../../../src/understanding/import';
import { loadNote } from '../../../src/understanding/store';
import { decide, NOTE_PREFIX } from '../../../src/learn/index';
import { tempHome } from '../lifecycle/helpers';
import { answer, areaWorkspace } from '../understanding/helpers';

test('a note revert the applier refuses by a rail is exit 4, not ok; with the check passing it is done', async () => {
  const h = tempHome('harness-learn-notes-');
  try {
    const { repoId } = areaWorkspace(h);
    const now = new Date('2026-10-01T00:00:00.000Z');
    const r = resolveRepo('shop');
    if (!r.ok) throw new Error(r.error);
    const w = writeAreaBundle({ repo: r.repo, folder: 'src/billing', now });
    if (!w.ok) throw new Error(w.error);
    answer(w.id);
    const imp = await importArea(w.id, { now });
    if (!imp.ok || !imp.stored) throw new Error('not imported');
    const files = imp.note.rendered;
    assert.ok(files.length && files.every((p) => fs.existsSync(p)));
    const ctx = { setting: 'team' as const, agents: ['claude' as const, 'devin' as const], workspaceRoot: h.workspace, now };
    const id = `${NOTE_PREFIX}${repoId}/src-billing`;
    // the integrity check fails (a signed file changed): the applier refuses by a rail and writes nothing
    const signed = Object.keys(JSON.parse(fs.readFileSync(path.join(h.harnessHome, 'integrity.json'), 'utf8')).files).find((f) => fs.existsSync(f))!;
    const original = fs.readFileSync(signed, 'utf8');
    fs.writeFileSync(signed, original + '\n');
    const refused = (await decide([{ action: 'revert', id }], ctx)).decisions[0];
    assert.deepEqual([refused.ok, refused.code], [false, 4], refused.message);
    assert.ok(files.every((p) => fs.existsSync(p)), 'nothing removed');
    assert.ok(loadNote(repoId, 'src-billing')!.revertedAt, 'the note is marked; its files go at the next render');
    assert.match(refused.message, /its files go at the next render \(integrity check failed/);
    // the check passes again: the revert goes through
    fs.writeFileSync(signed, original);
    const done = (await decide([{ action: 'revert', id }], ctx)).decisions[0];
    assert.deepEqual([done.ok, done.code], [true, 0], done.message);
    assert.ok(files.every((p) => !fs.existsSync(p)));
  } finally {
    h.cleanup();
  }
});
