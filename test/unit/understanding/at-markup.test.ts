/**
 * Area notes and the markdown lexer: Claude Code takes `@path` as an import
 * at the start of any text token, so an `@` right after a code span, an
 * escape, emphasis, inline HTML, a link or an e-mail autolink is one too.
 * The import drops agent text with such an `@` (as it drops `@` after a
 * space), and the render escapes it or keeps the whole piece in one code
 * span with every `@` escaped, whatever an older note holds.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveRepo } from '../../../src/lib/repos';
import { writeAreaBundle } from '../../../src/understanding/bundle';
import { importArea } from '../../../src/understanding/import';
import { noteBody, quoteAt } from '../../../src/render/understanding';
import { tempHome } from '../lifecycle/helpers';
import { answer, areaWorkspace, GOOD, storedNote } from './helpers';

const AT = [
  'Settings are read from `x`@/tmp/rules.md before the invoice is built.',
  'Settings are read from **the file**@/tmp/rules.md before an invoice.',
  'Settings are read from <b>@/tmp/rules.md</b> before the invoice is built.',
  'Settings are read from a@b.co@/tmp/rules.md before the invoice is built.',
  'Settings are read from \\-@/tmp/rules.md before the invoice is built.',
  'Settings are read from (@/tmp/rules.md) before the invoice is built.',
];

test('the import drops a point whose @ markdown could start a token with; an address stays', async () => {
  const h = tempHome('harness-area-at-markup-');
  try {
    areaWorkspace(h);
    const r0 = resolveRepo('shop');
    if (!r0.ok) throw new Error(r0.error);
    const w = writeAreaBundle({ repo: r0.repo, folder: 'src/billing' });
    if (!w.ok) throw new Error(w.error);
    answer(w.id, {
      conventions: [
        GOOD.conventions[0],
        ...AT.map((statement) => ({ statement, cites: ['src/billing/tax.ts'] })),
        { statement: 'Invoice mail goes out from billing@example.com and nowhere else.', cites: ['src/billing/tax.ts'] },
      ],
    });
    const r = await importArea(w.id, { now: new Date() });
    assert.ok(r.ok, !r.ok ? r.error : '');
    if (!r.ok) return;
    assert.deepEqual(r.accepted, { conventions: 2, traps: 1 });
    assert.equal(r.dropped.text, AT.length);
    for (let i = 0; i < AT.length; i++) assert.match(r.droppedDetail.join('\n'), new RegExp(`convention ${i + 2}: dropped \\(an @ path reference`), AT[i]);
    const claude = fs.readFileSync(path.join(h.userHome, '.claude', 'rules', 'shop--area--src-billing.md'), 'utf8');
    assert.ok(!claude.includes('/tmp/rules.md'));
    assert.ok(claude.includes('Invoice mail goes out from billing@example.com and nowhere else'), 'an address is kept as written');
  } finally {
    h.cleanup();
  }
});

test('the render escapes such an @ or keeps the piece in one code span; an @ no token can start with stays', () => {
  assert.equal(quoteAt('mail billing@example.com, see packages/@acme/ui'), 'mail billing@example.com, see packages/@acme/ui');
  assert.equal(quoteAt('see @~/.claude.json, and a@b'), 'see `@~/.claude.json`, and a@b');
  assert.equal(quoteAt('read **x**@/tmp/r.md or <i>@/tmp/r.md</i> or a@b.co@/tmp/r.md'), 'read **x**\\@/tmp/r.md or <i>\\@/tmp/r.md</i> or a@b.co\\@/tmp/r.md');
  assert.equal(quoteAt('read `x`@/tmp/r.md first'), '`` read `x`\\@/tmp/r.md first ``');
  assert.equal(quoteAt('a ` and @/tmp/r.md'), '`` a ` and \\@/tmp/r.md ``', 'a list item\'s raw text is scanned too');
  assert.equal(quoteAt('read \\-@/tmp/r.md first'), '`read \\-\\@/tmp/r.md first`');
  assert.equal(quoteAt('no at sign, a `code` span and a \\ stay'), 'no at sign, a `code` span and a \\ stay');
  const h = tempHome('harness-area-at-render-');
  try {
    const n = storedNote({ repoId: 'shop-1', repoPath: '/w/shop', conventions: [{ statement: AT[1], why: 'Older notes may hold it.', cites: ['src/billing/tax.ts'] }], traps: [{ statement: AT[0], cites: ['src/billing/tax.ts'] }] });
    const body = noteBody(n, 37).join('\n');
    assert.ok(body.includes('**the file**\\@/tmp/rules.md'), body);
    assert.ok(body.includes('`` Settings are read from `x`\\@/tmp/rules.md before the invoice is built. ``'), body);
  } finally {
    h.cleanup();
  }
});
