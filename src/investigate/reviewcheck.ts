/**
 * The rules a peer review's report passes on top of the investigation check
 * (./check.ts runs both): what `harness investigate check` adds when the
 * record has `kind: 'review'`.
 *
 *   - the proposed verdict is one of approve, request changes, comment, with one line why;
 *     a quick review cannot propose approve, and says "quick review" under what it checked;
 *   - `## Findings` is a list of findings or the single line "None." ("no findings" is a
 *     legal result);
 *   - every finding carries a class tag: [correctness], [criteria] or [standards];
 *   - every finding ends with its one citation (it becomes a comment on that line);
 *   - the cited lines are lines the pull request changes, or the finding is tagged
 *     [pre-existing] (GitHub only takes a comment on a changed line; a pre-existing
 *     finding goes into the review body);
 *   - `## Needs your eyes` names every sensitive file the start listed;
 *   - the PR worktree is there, still on the head commit, and no tracked file in it
 *     changed (the agent reads it and runs tests there, nothing else).
 *
 * Citations resolve in the PR worktree (the pull request's head commit),
 * never in the user's own checkout.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NEEDS_EYES, REVIEW_CLASSES, labelOf, sectionOf, sectionText, type ParsedReport, type ReviewClass, type ReviewVerdict } from './report';
import { changesSince } from './scope';
import { prWorktreeDir, type Investigation, type ReviewFacts, type ReviewFile, type ScopeRepo } from './store';
import type { CiteContext, Problem } from './check';

export const REVIEW_WHAT: Record<string, string> = {
  'Pull request': 'what the pull request changes, in your own words, one paragraph',
  'Proposed verdict': 'one of "approve", "request changes" or "comment", then one line why (the user decides)',
  Summary: 'the text of the review body: what a reader of the pull request should know, in a few sentences',
  Findings: 'a list; each item starts with a certainty label and a class tag and ends with one citation in backticks; or the single line "None."',
  [NEEDS_EYES]: 'a list with one item for each sensitive file the start listed: the file, and what a person should look at in it',
  Checked: 'what you read and ran, each command as a line starting with "$ ", and what it printed (short)',
  'Not checked': 'what you did not look at or could not check; "Nothing." only when that is true',
};

/** A finding as the review will carry it: where it points, and whether it can be a comment on that line. */
export interface PlacedFinding {
  /** The finding's number in the report. */
  n: number;
  /** Path inside the pull request, forward slashes. */
  path: string;
  from: number;
  to: number;
  klass: ReviewClass;
  level: number;
  preExisting: boolean;
  /** The comment text (no label, no tags, no citation). */
  comment: string;
  /** A comment on the cited line: every cited line is changed by the pull request, and the finding is not tagged pre-existing. */
  inline: boolean;
}

export interface ReviewCounts {
  verdict: ReviewVerdict | null;
  /** Findings that become comments on changed lines. */
  inline: number;
  /** Findings tagged pre-existing: they go into the review body. */
  preExisting: number;
  byClass: Record<ReviewClass, number>;
  /** Every finding that passed, in report order (empty while the check fails on one of them). */
  findings: PlacedFinding[];
}

/** The PR worktree as a repository to cite in, named after the repository; null when it is not there. */
export function reviewWorktree(inv: Investigation): ScopeRepo | null {
  const w = inv.review?.worktree;
  if (!w) return null;
  try {
    // a worktree's `.git` is a file that points at the repository
    if (!fs.statSync(w.path).isDirectory() || !fs.existsSync(path.join(w.path, '.git'))) return null;
  } catch {
    return null;
  }
  return w;
}

function startAgain(inv: Investigation): string {
  return `harness investigate start --pr ${inv.review?.url ?? '<PR url>'}${inv.review?.quick ? ' --quick' : ''}`;
}

/** The PR worktree is there, on the head commit, with no tracked file changed. */
export function worktreeProblems(inv: Investigation): Problem[] {
  const review = inv.review as ReviewFacts;
  const w = reviewWorktree(inv);
  if (!w) {
    const dir = prWorktreeDir(inv.id);
    return [
      {
        code: 'review-worktree',
        message: `The PR worktree is not there (${dir}), so the citations cannot be checked against the pull request's head commit.`,
        fix:
          inv.status === 'done'
            ? `This review is finished and its worktree was removed. To check it again, start it again: ${startAgain(inv)}`
            : `Run the start command again; it fetches the head commit and adds the worktree: ${startAgain(inv)}`,
      },
    ];
  }
  const ch = changesSince(w);
  if (ch.error) return [{ code: 'review-worktree', message: `The PR worktree could not be compared with the head commit: ${ch.error}.`, fix: `Remove it with \`harness investigate close ${inv.id}\`, then run: ${startAgain(inv)}` }];
  if (!ch.headMoved && !ch.changed.length) return [];
  const what = [ch.headMoved ? `its HEAD moved from ${review.headSha.slice(0, 10)} to ${(ch.headNow ?? 'no commit').slice(0, 10)}` : '', ch.changed.length ? `${ch.changed.length} tracked file${ch.changed.length === 1 ? '' : 's'} changed (${ch.changed.slice(0, 5).map((c) => c.path).join(', ')}${ch.changed.length > 5 ? ', ...' : ''})` : ''].filter(Boolean).join(' and ');
  return [
    {
      code: 'review-worktree-changed',
      message: `The PR worktree no longer holds the pull request's head commit as it was fetched: ${what}.`,
      fix: `The PR worktree is for reading and running tests only: a review never edits the code it reviews. Put it back (\`git -C "${w.path}" status\` shows what changed), or remove it with \`harness investigate close ${inv.id}\` and run: ${startAgain(inv)}`,
    },
  ];
}

function rangesText(f: ReviewFile): string {
  if (!f.ranges.length) return 'none';
  const all = f.ranges.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`));
  return all.length > 8 ? `${all.slice(0, 8).join(', ')} (and ${all.length - 8} more)` : all.join(', ');
}

/** Every line `from..to` of `file` is a line the pull request adds or changes. */
export function inChangedRanges(file: ReviewFile | undefined, from: number, to: number): boolean {
  if (!file || file.noPatch) return false;
  for (let l = from; l <= to; l++) if (!file.ranges.some(([a, b]) => l >= a && l <= b)) return false;
  return true;
}

export function reviewProblems(inv: Investigation, r: ParsedReport, cc: CiteContext): { problems: Problem[]; counts: ReviewCounts } {
  const review = inv.review as ReviewFacts;
  const out: Problem[] = [];
  const counts: ReviewCounts = { verdict: r.review?.verdict ?? null, inline: 0, preExisting: 0, byClass: { correctness: 0, criteria: 0, standards: 0 }, findings: [] };

  // The proposed verdict.
  const vs = sectionOf(r, 'Proposed verdict');
  if (vs && sectionText(vs)) {
    if (!r.review?.verdict) {
      out.push({ code: 'verdict', line: vs.line, message: 'The proposed verdict is not one of the three.', fix: 'Start "## Proposed verdict" with one of: approve, request changes, comment. Then one line why. The user decides; you only propose.' });
    } else {
      if (!/[A-Za-z0-9]{2}/.test(r.review.verdictWhy)) out.push({ code: 'verdict-why', line: vs.line, message: `The proposed verdict "${r.review.verdict}" has no reason.`, fix: 'After the verdict word, say in one line why (what the findings come to).' });
      if (review.quick && r.review.verdict === 'approve') {
        out.push({ code: 'quick-approve', line: vs.line, message: 'A quick review cannot propose "approve": the tests were not run and nothing was read a second time.', fix: `Propose "comment" (or "request changes" when a finding calls for it). For an approval, do the full review: harness investigate start --pr ${review.url}` });
      }
    }
  }
  if (review.quick && !/quick review/i.test(`${sectionText(sectionOf(r, 'Checked'))}\n${sectionText(sectionOf(r, 'Not checked'))}`)) {
    out.push({ code: 'quick-said', message: 'This is a quick review, and the report does not say so.', fix: 'Under "## Not checked" write: "Quick review: the tests were not run and the findings were not read a second time."' });
  }

  // Findings: a list, or the single line "None.".
  const fs2 = sectionOf(r, 'Findings');
  if (fs2 && sectionText(fs2)) {
    if (!r.findings.length && !r.review?.findingsNone) {
      out.push({ code: 'findings-none', line: fs2.line, message: '"## Findings" holds neither a list of findings nor the line "None.".', fix: 'Write each finding as a list item ("- [C2 read] [correctness] <the comment> (`path:line`)."), or the single line "None." when there are none. "No findings" is a legal result.' });
    }
    if (r.findings.length && r.review?.findingsNone) {
      out.push({ code: 'findings-none', line: fs2.line, message: '"## Findings" says "None." and lists findings.', fix: 'Remove the line "None.", or remove the findings.' });
    }
  }

  const files = new Map(review.files.map((f) => [f.path, f]));
  for (const f of r.findings) {
    const rv = f.review;
    if (!rv) continue;
    const where = `Finding ${f.n} (line ${f.line})`;
    let good = f.level !== null;
    if (!rv.klass) {
      good = false;
      out.push({
        code: 'class',
        line: f.line,
        message: rv.badTag ? `${where} has the tag ${rv.badTag}, which is not one of the three classes.` : `${where} has no class tag.`,
        fix: `Right after the certainty label write one of ${REVIEW_CLASSES.map((c) => `[${c}]`).join(', ')}: a bug or a wrong result is [correctness], an acceptance criterion of the ticket that is not met is [criteria], a team standard that is not followed is [standards]. Anything else (taste, style the team has no rule for) is not a finding.`,
      });
    }
    const hits = cc.resolved?.get(f.n) ?? [];
    if (hits.length !== 1) continue; // said by the check: no citation, several, or one that does not resolve
    const hit = hits[0];
    if (!rv.citationLast || f.citations[f.citations.length - 1] !== hit.citation) {
      good = false;
      out.push({ code: 'citation-last', line: f.line, message: `${where} does not end with its citation.`, fix: `Move \`${hit.citation.raw}\` to the end of the finding (a closing bracket and a full stop may follow it): the text before it is the comment, the citation is where it is placed.` });
    }
    const file = files.get(hit.rel);
    const inline = inChangedRanges(file, hit.citation.from, hit.citation.to);
    if (!inline && !rv.preExisting) {
      good = false;
      const why = !file
        ? review.filesTruncated
          ? `${hit.rel} is not among the changed files the harness read (GitHub listed more files than were read)`
          : `${hit.rel} is not a file this pull request changes`
        : file.noPatch
          ? `GitHub sent no line-by-line diff for ${hit.rel} (a binary file, or a diff too large), so a comment cannot be placed on a line of it`
          : `this pull request does not change ${hit.citation.from === hit.citation.to ? `line ${hit.citation.from}` : `every line of ${hit.citation.from}-${hit.citation.to}`} of ${hit.rel} (it changes: ${rangesText(file)})`;
      out.push({
        code: 'not-changed',
        line: f.line,
        message: `${where} cites \`${hit.citation.raw}\`, and ${why}.`,
        fix: `GitHub only takes a comment on a line the pull request changes. Cite the changed line you mean, or tag the finding [pre-existing] right after its class tag: it then goes into the review body with its place, not onto a line.`,
      });
    }
    if (good && rv.klass && f.level !== null) {
      counts.findings.push({ n: f.n, path: hit.rel, from: hit.citation.from, to: hit.citation.to, klass: rv.klass, level: f.level, preExisting: rv.preExisting, comment: rv.comment, inline: inline && !rv.preExisting });
    }
  }
  for (const p of counts.findings) {
    counts.byClass[p.klass]++;
    if (p.inline) counts.inline++;
    else counts.preExisting++;
  }

  // Needs your eyes: one item for each sensitive file.
  if (review.sensitive.length) {
    const es = sectionOf(r, NEEDS_EYES);
    const items = r.review?.eyes ?? [];
    const missing = review.sensitive.filter((s) => !items.some((it) => it.text.includes(s.path)));
    if (es && sectionText(es) && missing.length) {
      out.push({
        code: 'eyes-missing',
        line: es.line,
        message: `"## ${NEEDS_EYES}" does not name ${missing.length === 1 ? 'this sensitive file' : `these ${missing.length} sensitive files`}: ${missing.slice(0, 8).map((s) => `${s.path} (${s.classes.join(', ')})`).join('; ')}${missing.length > 8 ? '; ...' : ''}.`,
        fix: 'Add one list item for each, with the path as written here and what a person should look at in it ("- `<path>`: <what to look at, or that you found nothing in it>"). The user reads these files themselves.',
      });
    }
  }
  return { problems: out, counts };
}

/** `[C3 traced]` as plain words for a reader who does not know the ladder. */
export function howKnown(level: number): string {
  return ['stated in the ticket or a comment', 'read in the code', 'traced through the code', 'ran it', 'reproduced it'][level - 1] ?? labelOf(level);
}
