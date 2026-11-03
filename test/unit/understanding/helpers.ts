/**
 * Shared fixtures for the area-understanding tests: an installed workspace
 * (config, discovery inventory) holding one git repository with a billing
 * folder, the answer to an area bundle, and a stored note.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentId, Setting, UnderstandingNote } from '../../../src/types';
import { defaultConfig, repoIdFor, saveConfig } from '../../../src/lib/config';
import { writeJson } from '../../../src/lib/fsx';
import { submitJudgment } from '../../../src/commands/judgment';
import { saveNote } from '../../../src/understanding/store';
import { gitRepo, type TempHome } from '../lifecycle/helpers';

export const INVOICE = Array.from({ length: 20 }, (_, i) => (i === 0 ? "import { money } from './money';" : i === 5 ? 'export function total(lines: Line[]): number {' : `// line ${i + 1}`)).join('\n') + '\n';

export const AREA_FILES: Record<string, string> = {
  'package.json': '{ "name": "shop", "scripts": { "test": "vitest run" } }\n',
  'src/billing/invoice.ts': INVOICE,
  'src/billing/money.ts': 'export function money(n: number): string {\n  return n.toFixed(2);\n}\n',
  'src/billing/tax.ts': 'export const RATE = 0.2;\n',
  'src/billing/README.md': '# Billing\n\nInvoices and tax.\n',
  'src/billing/invoice.test.ts': "import { total } from './invoice';\n",
  'src/orders/order.ts': 'export const order = 1;\n',
};

export interface Area {
  repo: string;
  repoId: string;
  workspace: string;
}

/**
 * Team: <workspace>/shop is a repository of the installed workspace.
 * Personal: the repository is the workspace.
 */
export function areaWorkspace(h: TempHome, o: { setting?: Setting; agents?: AgentId[]; files?: Record<string, string> } = {}): Area {
  const setting = o.setting ?? 'team';
  const agents = o.agents ?? ['claude', 'devin'];
  const repo = gitRepo(path.join(h.workspace, 'shop'), { ...AREA_FILES, ...(o.files ?? {}) });
  const id = repoIdFor(repo);
  const workspace = setting === 'team' ? h.workspace : repo;
  saveConfig(defaultConfig({ setting, agents, workspaceRoot: workspace, repos: setting === 'team' ? [{ id, name: 'shop', path: repo, packageManager: 'npm', isGit: true }] : [] }));
  writeJson(path.join(h.harnessHome, 'ledger', 'inventory.json'), { version: 1, workspaceRoot: workspace, repos: [{ id, name: 'shop', path: repo, relPath: setting === 'team' ? 'shop' : '.', isGit: true, packageManager: 'npm', packages: [] }] });
  return { repo, repoId: id, workspace };
}

export interface Answer {
  purpose?: { text: string; cites: string[] };
  conventions?: Array<{ statement: string; why?: string; cites: string[] }>;
  traps?: Array<{ statement: string; cites: string[] }>;
}

export const GOOD: Required<Answer> = {
  purpose: { text: 'Billing turns order lines into invoices with tax, formatted as money strings.', cites: ['src/billing/invoice.ts:6', 'src/billing/tax.ts'] },
  conventions: [{ statement: 'Amounts are formatted only through the money helper, never with toFixed inline.', why: 'One rounding rule for every invoice.', cites: ['src/billing/money.ts:1', 'src/billing/invoice.ts:1'] }],
  traps: [{ statement: 'The tax rate is a module constant; tests that change it leak into later tests.', cites: ['src/billing/tax.ts:1'] }],
};

/** Hand the answer over the way the agent does (`harness judgment submit`). */
export function answer(id: string, a: Answer = GOOD, extra: Record<string, unknown> = {}): void {
  const r = submitJudgment(id, JSON.stringify({ version: 1, bundleId: id, ...GOOD, ...a, ...extra }));
  if (!r.ok) throw new Error(`submit refused: ${r.error}`);
}

/** A stored note, as an import leaves it (no files rendered unless `rendered` is given). */
export function storedNote(over: Partial<UnderstandingNote> & Pick<UnderstandingNote, 'repoId' | 'repoPath'>): UnderstandingNote {
  const at = over.importedAt ?? '2026-10-01T00:00:00.000Z';
  const n: UnderstandingNote = {
    version: 1,
    repoName: 'shop',
    repoRelPath: 'shop',
    folder: 'src/billing',
    area: 'src-billing',
    bundleId: 'ua20261001-a1b2c3',
    firstImportedAt: at,
    importedAt: at,
    updatedAt: at,
    expiresAt: new Date(Date.parse(at) + 90 * 86_400_000).toISOString(),
    tree: { hash: 'h', files: 5, map: null, names: [] },
    provenance: { bundle: 'ua20261001-a1b2c3', session: 's-author' },
    purpose: GOOD.purpose,
    conventions: GOOD.conventions,
    traps: GOOD.traps,
    dropped: { noCitation: 0, badCite: 0, text: 0, extra: 0, duplicate: 0, secret: 0 },
    rendered: [],
    history: [{ at, event: 'imported', note: 'test' }],
    ...over,
  };
  saveNote(n);
  return n;
}

export function events(harnessHome: string): Array<Record<string, any>> {
  const f = path.join(harnessHome, 'logs', 'events.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}
