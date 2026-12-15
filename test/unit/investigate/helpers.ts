/** Fixtures for the investigation tests: a temp home, small git repositories, a record and its report. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main as investigateMain } from '../../../src/commands/investigate';
import { parseReport } from '../../../src/investigate/report';
import { recordRepo } from '../../../src/investigate/scope';
import { ensureWorkDir, investigationId, readerDraftPath, reportPath, saveInvestigation, setCurrentInvestigation, type Investigation } from '../../../src/investigate/store';
import { capture } from '../commands/capture';
import { gitRepo, type TempHome } from '../lifecycle/helpers';

export const APP_FILES: Record<string, string> = {
  'src/config.ts': 'export const RETRY_LIMIT = 3;\nexport function limit() {\n  return RETRY_LIMIT;\n}\n',
  'test/retry.test.ts': 'line 1\nline 2\nline 3\n',
  'package.json': '{\n  "name": "app"\n}\n',
  '.env': 'TOKEN=not-a-real-value\n',
};

export function appRepo(h: TempHome, name = 'app', files: Record<string, string> = APP_FILES): string {
  return gitRepo(path.join(h.workspace, name), files);
}

/** A record for `question` over `roots`, saved and made current, as `investigate start` leaves it. */
export function investigation(question: string, roots: string[], over: Partial<Investigation> = {}): Investigation {
  const { id, hash } = investigationId(question);
  const inv: Investigation = { version: 1, id, title: question, question, questionHash: hash, source: 'question', spike: false, repos: roots.map((r) => recordRepo(r)), startedAt: new Date().toISOString(), status: 'open', ...over };
  saveInvestigation(inv);
  setCurrentInvestigation(id);
  const w = ensureWorkDir(id);
  if (!w.ok) throw new Error(w.message);
  return inv;
}

/**
 * A second reading in which every finding of the report holds, handed over the way a reader does (`verify` prints the
 * text, `verify --from` takes the verdicts). `finish` waits for a reading when the report has findings.
 */
export async function secondReading(
  id: string,
  kind?: 'review',
  run: (...argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }> = (...argv) => capture(() => investigateMain(argv)),
): Promise<{ code: number; stdout: string; stderr: string }> {
  const printed = await run('verify', id);
  if (printed.code !== 0) return printed;
  const ids = parseReport(fs.readFileSync(reportPath(id), 'utf8'), kind).findings.map((f) => f.id);
  fs.writeFileSync(readerDraftPath(id), JSON.stringify({ version: 1, investigation: id, verdicts: ids.map((x) => ({ id: x, verdict: 'holds', why: 'the cited line does what the finding says' })) }));
  return run('verify', id, '--from', readerDraftPath(id));
}

export function writeReport(id: string, text: string): string {
  const p = reportPath(id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}

export interface ReportParts {
  question?: string;
  short?: string;
  findings?: string[];
  evidence?: string;
  open?: string;
  notChecked?: string;
  followUp?: string;
  extra?: string;
}

/** A report that passes for the `app` repository, with any part replaced. */
export function report(parts: ReportParts = {}): string {
  const findings = parts.findings ?? [
    '- [C2 read] The retry limit is the constant 3 (`app/src/config.ts:1`).',
    '- [C3 traced] limit() returns that constant (`app/src/config.ts:2-4`).',
    '- [C4 ran] The retry test file has three lines (`$ wc -l test/retry.test.ts`, `app/test/retry.test.ts:3`).',
  ];
  const L = [
    '# Retries',
    '',
    '## Question',
    parts.question ?? 'Why do retries stop after three failures?',
    '',
    '## Short answer',
    parts.short ?? 'The limit is a constant set to 3.',
    '',
    '## Findings',
    ...findings,
    '',
    '## Evidence',
    parts.evidence ?? '```\n$ wc -l test/retry.test.ts\n3 test/retry.test.ts\n```',
    '',
    '## Open questions',
    parts.open ?? '- Should the limit be configurable per tenant? Default: no, keep one constant.',
    '',
    '## Not checked',
    parts.notChecked ?? '- The mobile client.',
  ];
  if (parts.followUp !== undefined) L.push('', '## Follow-up tickets', parts.followUp);
  if (parts.extra !== undefined) L.push('', parts.extra);
  return L.join('\n') + '\n';
}
