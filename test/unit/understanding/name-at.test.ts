/**
 * The repository name and the folder in an area note: Claude Code takes
 * `@path` as an import at the start of any markdown text token, so an `@`
 * right after emphasis, an e-mail autolink or other markup is one too, not
 * only an `@` after a space. `understand area` refuses such a folder, the
 * import refuses a bundle that names one, and the heading and the
 * more-points line quote a name that holds one (or that cannot be read with
 * certainty), whatever an older note holds.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveRepo } from '../../../src/lib/repos';
import { validateFolder, writeAreaBundle } from '../../../src/understanding/bundle';
import { importArea } from '../../../src/understanding/import';
import { loadNote } from '../../../src/understanding/store';
import { noteBody, noteTitle } from '../../../src/render/understanding';
import { tempHome } from '../lifecycle/helpers';
import { answer, areaWorkspace, storedNote } from './helpers';

const MARKUP_AT = ['_a_@/tmp/x', '__a__@/tmp/x', 'x._y_@/tmp/x', 'a.b@x.co@/tmp/x', '_a/b_@/tmp', 'a-@/tmp/x', 'a+@/tmp/x'];

test('understand area refuses a folder with an @ markdown could start a token with; a scoped package or an address stays', () => {
  const h = tempHome('harness-area-name-at-');
  try {
    const { repo } = areaWorkspace(h);
    for (const f of [...MARKUP_AT, 'packages/@acme/ui', '@acme/ui', 'docs/a@b']) fs.mkdirSync(path.join(repo, ...f.split('/')), { recursive: true });
    for (const f of MARKUP_AT) {
      const v = validateFolder(repo, f);
      assert.equal(v.ok, false, f);
      assert.match(!v.ok ? v.error : '', /^folder names may not have an @ after markup or punctuation, or a second @ in one path segment/, f);
    }
    for (const f of ['packages/@acme/ui', '@acme/ui', 'docs/a@b']) assert.deepEqual(validateFolder(repo, f), { ok: true, folder: f });
  } finally {
    h.cleanup();
  }
});

test('the import refuses a bundle whose folder holds such an @ (one written before the rule); nothing is stored or rendered', async () => {
  const h = tempHome('harness-area-name-at-import-');
  try {
    const folder = '_a_@/tmp/x';
    const { repoId } = areaWorkspace(h, { files: { [`${folder}/pay.ts`]: 'export const pay = 1;\n', [`${folder}/README.md`]: '# Pay\n' } });
    const r = resolveRepo('shop');
    if (!r.ok) throw new Error(r.error);
    const w = writeAreaBundle({ repo: r.repo, folder });
    if (!w.ok) throw new Error(w.error);
    answer(w.id, {
      purpose: { text: 'Payments are computed here from the order totals for each invoice.', cites: [`${folder}/pay.ts`] },
      conventions: [{ statement: 'Payment amounts are constants exported from the pay module only.', cites: [`${folder}/pay.ts`] }],
      traps: [{ statement: 'The README is the only description of the payment flow in this folder.', cites: [`${folder}/README.md`] }],
    });
    const res = await importArea(w.id);
    assert.equal(res.ok, false);
    assert.match(!res.ok ? res.error : '', /^bundle ua\S+ names a folder no area may have \(folder names may not have an @ after markup/);
    const slug = (JSON.parse(fs.readFileSync(path.join(w.dir, 'bundle.json'), 'utf8')) as { area: { slug: string } }).area.slug;
    assert.equal(loadNote(repoId, slug), null, 'nothing stored');
    const rules = path.join(h.userHome, '.claude', 'rules');
    assert.deepEqual(fs.existsSync(rules) ? fs.readdirSync(rules).filter((f) => f.includes('--area--')) : [], [], 'nothing rendered');
  } finally {
    h.cleanup();
  }
});

test('the heading and the more-points line quote a name whose @ markdown could start a token with, or that cannot be read with certainty', () => {
  const h = tempHome('harness-area-name-at-render-');
  try {
    const many = Array.from({ length: 20 }, (_, i) => ({ statement: `Convention number ${i + 1} holds for every module in this folder.`, cites: ['src/billing/tax.ts'] }));
    const title = (repoName: string, folder: string) => noteTitle(storedNote({ repoId: 'shop-1', repoPath: '/w/shop', repoName, folder })).replace(/: what this area is .*$/, '');
    const more = (repoName: string, folder: string) => noteBody(storedNote({ repoId: 'shop-1', repoPath: '/w/shop', repoName, folder, conventions: many }), 11).slice(-1)[0];
    // a folder written before the rule, as an older note holds it
    assert.equal(title('shop', '_a_@/tmp/x'), '# `shop/_a_@/tmp/x`');
    assert.equal(title('shop', 'a.b@x.co@/tmp/x'), '# `shop/a.b@x.co@/tmp/x`');
    assert.equal(more('shop', '_a_@/tmp/x'), '- 14 more points: harness understand show shop `_a_@/tmp/x`');
    // a repository name is a folder name on disk: markup, a backtick or a backslash is one code span with every @ escaped
    assert.equal(title('x._y_@/tmp/r', 'src'), '# `x._y_@/tmp/r/src`');
    assert.equal(title('**a**@/tmp/r', 'src'), '# `**a**\\@/tmp/r/src`');
    assert.equal(title('a`b`@/tmp/r', 'src'), '# `` a`b`\\@/tmp/r/src ``');
    assert.equal(title('a\\-@/tmp/r', 'src'), '# `a\\-\\@/tmp/r/src`');
    assert.equal(more('<b>@/tmp/r</b>', 'src'), '- 14 more points: harness understand show `<b>\\@/tmp/r</b> src`');
    assert.equal(more('a ` @/tmp/r', 'src'), '- 14 more points: harness understand show `` a ` \\@/tmp/r src ``', "a list item's raw text is scanned too");
    // plain names keep their spelling
    assert.equal(title('shop', 'packages/@acme/ui'), '# shop/packages/@acme/ui');
    assert.equal(title('@acme/shop', 'src'), '# `@acme/shop/src`');
    assert.equal(title('my_shop', 'src/billing'), '# my_shop/src/billing');
  } finally {
    h.cleanup();
  }
});
