/**
 * K: reassurance, forecast and dangling-referent sentences are not written rules.
 * And the harness's own output (generated rule files, the harness block) is never read as one.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { collectProse, isNormative, markdownSentences, proseText } from '../../../src/discover/prose';
import { inventoryWorkspace } from '../../../src/discover/inventory';
import { renderScoped } from '../../../src/render/scoped';
import { renderUnderstanding } from '../../../src/render/understanding';
import { upsertBlock } from '../../../src/render/model';
import { context } from '../render/helpers';

test('K: reassurance, forecast and dangling-referent sentences are not rules', () => {
  // Reassurance.
  assert.ok(!isNormative("Although, don't worry!"));
  assert.ok(!isNormative('Do not worry about the formatting, the formatter fixes it.'));
  // Forecast.
  assert.ok(!isNormative('So, if you propose great ideas, but I do not appropriate them, the idea may not be accepted.'));
  assert.ok(!isNormative('Pull requests that skip the template will be closed, as only the maintainers can reopen them.'));
  assert.ok(!isNormative('Only maintainers are likely to review this quickly.'));
  // A forecast sentence that also carries a real obligation stays a rule.
  assert.ok(isNormative("You may use AI to contribute, but it must never waste a maintainer's time or make their work unpleasant."));
  assert.ok(isNormative('Do not push to the main branch; changes will be reviewed before they merge.'));
  // Dangling referent: the object points at an earlier sentence.
  assert.ok(!isNormative('Developers should install both.'));
  assert.ok(!isNormative('Always use it.'));
  assert.ok(!isNormative('You must do this before every release.'));
  // The referent is in the same sentence, or the object is a noun phrase.
  assert.ok(isNormative('Developers should install `pnpm` and Bun, and always use both.'));
  assert.ok(isNormative('Always use `logger` instead of console, never use it for debug output.'));
  assert.ok(isNormative('Developers should install both tools.'));
  // Ordinary rules are unchanged.
  assert.ok(isNormative('Never edit a migration.'));
  assert.ok(isNormative('Tests must not call the network.'));
});

test('F7: a code span or colon after the referent, and "will be rejected", make a rule', () => {
  assert.ok(isNormative('Always run this before committing: `npm test`.'));
  assert.ok(isNormative('You must do this before every release: `npm run build`.'));
  assert.ok(isNormative('Commits that do not follow the convention will be rejected.'));
  assert.ok(isNormative('Changes without tests will be reverted.'));
  // K rejections stay.
  assert.ok(!isNormative("Don't worry"));
  assert.ok(!isNormative('The idea may not be accepted.'));
  assert.ok(!isNormative('Developers should install both.'));
  assert.ok(!isNormative('Pull requests that skip the template will be closed, as only the maintainers can reopen them.'));
});

test('the harness never learns from its own output: generated rule files and the harness block give no sentence; a user rule file does', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-prose-own-')));
  try {
    const ctx = context('personal', ['claude', 'codex'], root);
    const repo = ctx.repoRoot!;
    const note = {
      version: 1 as const, repoId: 'alpha-111111', repoName: 'alpha', repoPath: repo, repoRelPath: '', folder: 'packages/api', area: 'packages-api', bundleId: 'ua20261029-a1b2c3',
      firstImportedAt: '2026-10-29T00:00:00.000Z', importedAt: '2026-10-29T00:00:00.000Z', updatedAt: '2026-10-29T00:00:00.000Z', expiresAt: '2027-01-27T00:00:00.000Z',
      tree: { hash: 'h', files: 1, map: null, names: [] }, provenance: { bundle: 'ua20261029-a1b2c3', session: 'unknown' },
      purpose: { text: 'Every request must be validated before it reaches the service layer.', cites: ['packages/api/a.ts'] },
      conventions: [{ statement: 'Always throw HTTP errors through the helpers, never with new Error.', cites: ['packages/api/a.ts'] }], traps: [],
      dropped: { noCitation: 0, badCite: 0, text: 0, extra: 0, duplicate: 0, secret: 0 }, rendered: [], history: [],
    };
    const files = [...renderUnderstanding({ ...ctx, understanding: [note] }), ...renderScoped(ctx)];
    const ruleFiles = files.filter((f) => f.kind === 'text');
    assert.ok(ruleFiles.some((f) => f.role === 'understanding') && ruleFiles.some((f) => f.role === 'scoped'));
    for (const f of ruleFiles) assert.deepEqual(markdownSentences(proseText(f.content)), [], `${path.relative(repo, f.path)} gives no sentence`);
    // the Codex variant: a harness block inside a user's AGENTS.md (no generated-by comment of its own)
    const block = files.find((f) => f.kind === 'block');
    assert.ok(block, 'personal Codex gets a nested AGENTS.md block');
    const agents = upsertBlock('# Notes\n\nNever push straight to main; open a pull request first.\n', block!.content, 'md', 'end');
    const kept = markdownSentences(proseText(agents)).map((s) => s.text);
    assert.deepEqual(kept, ['Never push straight to main; open a pull request first.']);
    // end to end: discovery reads the user's rule file and none of the generated ones
    for (const f of ruleFiles) {
      fs.mkdirSync(path.dirname(f.path), { recursive: true });
      fs.writeFileSync(f.path, f.content);
    }
    fs.writeFileSync(path.join(repo, '.claude', 'rules', 'mine.md'), 'Always run the migrations check before a release, never after it.\n');
    fs.writeFileSync(path.join(repo, '.git'), '');
    const prose = collectProse(inventoryWorkspace(repo));
    const fromRules = prose.filter((s) => s.file.includes('.claude/rules/'));
    assert.deepEqual(fromRules.map((s) => [path.basename(s.file), s.text]), [['mine.md', 'Always run the migrations check before a release, never after it.']]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
