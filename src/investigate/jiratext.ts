/**
 * The report as Jira wiki markup, for `harness jira comment --body-file`.
 * The conversion is the one the Jira write path already uses
 * (`markdownToWiki` in src/jira/compose.ts); this module only frames it: a
 * heading with the title, the sections, and a closing block that says what
 * the harness checked and who read the findings a second time. The certainty
 * labels are escaped, because `[C2 read]` is link syntax in Jira.
 */
import { markdownToWiki, residualMarkdown } from '../jira/compose';
import { redactText } from '../lib/redact';
import { stripHiddenUnicode } from '../lib/unicode';
import { secondReadingText, type CheckResult } from './check';
import { reportLines } from './report';
import type { Investigation } from './store';

export const MAX_JIRA_BODY_CHARS = 30000;

function wikiTitle(s: string): string {
  return redactText(stripHiddenUnicode(s)).replace(/\s+/g, ' ').trim().replace(/([{}[\]])/g, '\\$1');
}

export interface JiraText {
  text: string;
  /** What still reads as Markdown after the conversion (line numbers of the Jira text). */
  residual: Array<{ line: number; what: string }>;
}

export function reportToJira(inv: Investigation, report: string, res: CheckResult): JiraText {
  const lines = reportLines(stripHiddenUnicode(report));
  // From the first section on: a "# title" line above it would read as a numbered item in Jira. The
  // sections go one level down (## -> h3.), under the h2. heading that carries the title.
  const first = lines.findIndex((l) => !l.fenced && /^##\s/.test(l.text));
  const md = lines
    .slice(Math.max(0, first))
    .map((l) => (!l.fenced && /^#{2,5}\s/.test(l.text) ? `#${l.text}` : l.text))
    .join('\n')
    .trim();
  const body = markdownToWiki(md).text.replace(/\[(C[1-5] (?:stated|read|traced|ran|reproduced))\]/g, '\\[$1\\]');
  const c = res.counts;
  const repos = inv.repos.length ? `no file changed in ${inv.repos.map((r) => wikiTitle(r.name)).join(', ')} since the start` : 'no repository in scope';
  const head = [`h2. Investigation: ${wikiTitle(inv.title)}`, ''];
  const tail = [
    '',
    '----',
    `Checked by the harness: sections, certainty labels, ${c.citations} citation${c.citations === 1 ? '' : 's'} (file and line exist), ${c.commands} command${c.commands === 1 ? '' : 's'} shown with output, nothing that looks like a credential, ${repos}.`,
    `Second reading of the findings: ${secondReadingText(res)}.`,
    `Posted from harness investigate (${inv.id}).`,
  ];
  return { text: [...head, body, ...tail].join('\n') + '\n', residual: residualMarkdown(body).map((r) => ({ line: r.line + head.length, what: r.what })) };
}
