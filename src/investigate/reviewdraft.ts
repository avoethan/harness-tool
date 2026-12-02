/**
 * What `harness investigate finish` writes for a peer review, from a report
 * that passed the check:
 *
 *   review.md          the review as the user reads it: the report, then what the harness
 *                      checked, who read the findings a second time, and what would be posted
 *   review.draft.json  what `harness github review send` posts (src/github/review.ts):
 *                      { host, owner, repo, number, headSha, proposedVerdict, body,
 *                        comments: [{ path, line, body, klass, preExisting }], checkedBy, quick }
 *
 * The body and the comments are built only from the checked report: the body
 * is the text of "## Summary", then the pre-existing findings under their own
 * heading (GitHub takes a comment only on a line the pull request changes);
 * each other finding is a comment on its cited line. A name written as
 * `@name` is put in backticks, so a drafted review notifies nobody. The
 * finish refuses a draft with anything credential-shaped in it.
 */
import { secretLines } from '../jira/compose';
import { stripHiddenUnicode } from '../lib/unicode';
import { MAX_REVIEW_BODY_CHARS, MAX_REVIEW_COMMENTS, type ReviewDraft, type ReviewDraftComment, type SendVerdict } from '../github/review';
import { readerSummary, type CheckResult } from './check';
import { reportLines, sectionOf, type ParsedReport } from './report';
import { howKnown, type PlacedFinding } from './reviewcheck';
import type { Investigation, ReviewFacts } from './store';

const CLASS_WORDS: Record<PlacedFinding['klass'], string> = { correctness: 'Correctness', criteria: 'Acceptance criteria', standards: 'Team standards' };
export const PRE_EXISTING_HEADING = '**Pre-existing (on lines this pull request does not change)**';

/**
 * `@name` outside code becomes `` `@name` ``: GitHub notifies every person or
 * team a comment mentions, and a drafted review should notify nobody the
 * sender did not mean to.
 */
export function noMentions(text: string): string {
  let fenced = false;
  return text
    .split('\n')
    .map((line) => {
      if (/^\s*(`{3,}|~{3,})/.test(line)) {
        fenced = !fenced;
        return line;
      }
      if (fenced) return line;
      // outside code spans only
      return line
        .split(/(`[^`]*`)/)
        .map((part) => (part.startsWith('`') ? part : part.replace(/(^|[^\w`/.@-])@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)?)/g, '$1`@$2`')))
        .join('');
    })
    .join('\n');
}

function place(f: PlacedFinding): string {
  return `${f.path}:${f.from === f.to ? f.from : `${f.from}-${f.to}`}`;
}

/** One finding as a comment: its class and how it is known in plain words, then the text. */
function commentBody(f: PlacedFinding): string {
  const range = f.from !== f.to ? ` Lines ${f.from} to ${f.to}.` : '';
  return noMentions(`**${CLASS_WORDS[f.klass]}** (${howKnown(f.level)}): ${f.comment}${range}`);
}

/** The text of a section as it was written (fences kept), without leading and trailing blank lines. */
function sectionBody(r: ParsedReport, name: string): string {
  return (sectionOf(r, name)?.body ?? []).map((l) => l.text.replace(/\s+$/, '')).join('\n').trim();
}

export function flagVerdict(v: string | null | undefined): SendVerdict {
  return v === 'approve' ? 'approve' : v === 'request changes' ? 'request-changes' : 'comment';
}

export interface BuiltReview {
  draft: ReviewDraft;
  /** `review.md`. */
  markdown: string;
}

/** Build the draft and the review text; `problems` are reasons it cannot be written (each with its fix). */
export function buildReview(inv: Investigation, report: string, res: CheckResult): { ok: true; built: BuiltReview } | { ok: false; problems: Array<{ message: string; fix: string }> } {
  const review = inv.review as ReviewFacts;
  const r = res.parsed as ParsedReport;
  const rc = res.review;
  if (!rc) return { ok: false, problems: [{ message: 'The report was not checked as a review.', fix: `Run: harness investigate check ${inv.id}` }] };
  const pre = rc.findings.filter((f) => !f.inline);
  const bodyParts = [noMentions(sectionBody(r, 'Summary'))];
  if (pre.length) bodyParts.push([PRE_EXISTING_HEADING, ...pre.map((f) => `- \`${place(f)}\` ${commentBody(f)}`)].join('\n'));
  const body = bodyParts.join('\n\n');
  const comments: ReviewDraftComment[] = rc.findings.map((f) => ({ path: f.path, line: f.to, body: commentBody(f), klass: f.klass, preExisting: !f.inline }));
  const problems: Array<{ message: string; fix: string }> = [];
  if (body.length > MAX_REVIEW_BODY_CHARS) problems.push({ message: `The review body would be ${body.length} characters; GitHub takes at most ${MAX_REVIEW_BODY_CHARS} here.`, fix: 'Shorten "## Summary", or the pre-existing findings.' });
  if (comments.length > MAX_REVIEW_COMMENTS) problems.push({ message: `The review has ${comments.length} findings; at most ${MAX_REVIEW_COMMENTS} are sent in one review.`, fix: 'Keep the findings that matter; group the rest under "## Summary".' });
  const secret = secretLines([body, ...comments.map((c) => c.body)].join('\n')).filter((s) => s.valueShaped);
  if (secret.length) problems.push({ message: `The review text holds ${secret.length} line${secret.length === 1 ? '' : 's'} that look like a credential (${secret[0].name}).`, fix: 'Remove the value from the report and say where it is kept instead; a review never holds one.' });
  if (problems.length) return { ok: false, problems };

  const draft: ReviewDraft = { host: review.host, owner: review.owner, repo: review.repo, number: review.number, headSha: review.headSha, proposedVerdict: flagVerdict(rc.verdict), body, comments, checkedBy: res.reader, quick: review.quick };

  // review.md: the report from its first section on, under the harness's own heading, then what was checked.
  const lines = reportLines(stripHiddenUnicode(report));
  const first = lines.findIndex((l) => !l.fenced && /^##\s/.test(l.text));
  const text = lines.slice(Math.max(0, first)).map((l) => l.text).join('\n').trim();
  const c = res.counts;
  const inline = comments.filter((x) => !x.preExisting).length;
  const md = [
    review.local ? `# Review of branch ${review.headRef} of ${review.repo} (head ${review.headSha.slice(0, 12)}, compared with ${review.baseRef})` : `# Review of ${review.owner}/${review.repo}#${review.number} (head ${review.headSha.slice(0, 12)})`,
    '',
    `${review.local ? 'A local branch, not a pull request: nothing was posted and nothing can be.' : review.url}${review.quick ? '  (quick review: the diff and the acceptance criteria only; no test run, no second reading)' : ''}`,
    '',
    text,
    '',
    '---',
    `Checked by the harness: sections, certainty labels and class tags, ${c.citations} citation${c.citations === 1 ? '' : 's'} (file and line exist in the pull request's head commit, and each line is one the pull request changes or the finding is marked pre-existing), ${c.commands} command${c.commands === 1 ? '' : 's'} shown with output, every sensitive file named under "Needs your eyes", nothing that looks like a credential.`,
    `Second reading of the findings: ${review.quick && res.reader === 'not checked a second time' ? 'none (a quick review has none)' : readerSummary(res)}.`,
    review.local
      ? `${inline} finding${inline === 1 ? '' : 's'} on changed lines${pre.length ? `, ${pre.length} pre-existing` : ''}. The report's reading: "${rc.verdict}". A review never authorizes merging.`
      : `If sent: ${inline} comment${inline === 1 ? '' : 's'} on changed lines${pre.length ? `, ${pre.length} pre-existing finding${pre.length === 1 ? '' : 's'} in the review body` : ''}. The verdict is yours; the report proposes "${rc.verdict}". A review never authorizes merging.`,
    `Review ${inv.id}.`,
    '',
  ].join('\n');
  return { ok: true, built: { draft, markdown: md } };
}
