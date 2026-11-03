/**
 * `harness propose` reuses the saved assessment with the agent's judgment:
 * the plan is built from the stamped report (a line the judgment
 * reclassified moves), the output says `Assessment: reused ...`, and
 * `--fresh-assess` assesses anew and says why.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as assessMain } from '../../../src/commands/assess';
import { main as proposeMain } from '../../../src/commands/propose';
import { capture } from './capture';
import { sandbox, write } from '../assess/helpers';
import type { Bundle } from '../../../src/assess/judgment';
import type { Plan } from '../../../src/types';

test('propose builds the plan from the stamped assessment; --fresh-assess does not', async () => {
  const sb = sandbox({ fixture: 'workspace', home: 'home' });
  try {
    const res = await capture(() => assessMain(['--workspace', sb.ws, '--judgment']));
    assert.equal(res.code, 0, res.stderr);
    const id = /Judgment bundle ([a-f0-9]{12})/.exec(res.stdout)![1];
    const dir = path.join(sb.harnessHome, 'judgment', id);
    const bundle = JSON.parse(fs.readFileSync(path.join(dir, 'bundle.json'), 'utf8')) as Bundle;
    const item = bundle.items.find((x) => x.kind === 'classify' && x.allowed.includes('TRIM') && x.current === 'KEEP')!;
    assert.ok(item, 'a KEEP line the judgment may trim');
    write(path.join(dir, 'result.json'), JSON.stringify({ version: 1, bundleId: id, items: [{ id: item.id, decision: 'reclassify', cls: 'TRIM', message: 'The agent can read this from the code.' }] }));
    const imp = await capture(() => assessMain(['--import-judgment', id]));
    assert.equal(imp.code, 0, imp.stderr);

    const reused = await capture(() => proposeMain(['--workspace', sb.ws, '--no-diff']));
    assert.equal(reused.code, 0, reused.stderr);
    assert.match(reused.stdout, new RegExp(`^Assessment: reused the saved judgment \\(${id}, imported \\d{4}-\\d{2}-\\d{2}\\)`));
    const fresh = await capture(() => proposeMain(['--workspace', sb.ws, '--no-diff', '--fresh-assess', '--json']));
    assert.equal(fresh.code, 0, fresh.stderr);
    const freshJson = JSON.parse(fresh.stdout) as { assessment: { fresh?: string }; plan: Plan };
    assert.match(freshJson.assessment.fresh ?? '', /--fresh-assess/);
    const reusedJson = JSON.parse((await capture(() => proposeMain(['--workspace', sb.ws, '--no-diff', '--json']))).stdout) as { assessment: { reused?: string }; plan: Plan };
    assert.equal(reusedJson.assessment.reused, id);
    // the reclassified line moves only in the plan built from the judgment (its hunk is the judgment's)
    const judged = (p: Plan) => p.targets.filter((t) => t.hunks.some((h) => h.checkId === 'judgment')).map((t) => path.basename(t.path));
    assert.deepEqual(judged(reusedJson.plan), ['CLAUDE.md']);
    assert.deepEqual(judged(freshJson.plan), []);
  } finally {
    sb.cleanup();
  }
});
