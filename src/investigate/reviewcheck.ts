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
 *   - every finding ends with a citation: the place it is about (it becomes a comment on that
 *     line; a finding may name other places on the way);
 *   - every finding, and the summary, reads as a comment a teammate can take: about the code,
 *     an idea and not an order, plain words, and no more said about how it was checked than
 *     its label and commands show (./wording.ts);
 *   - a suggested change (a fenced `suggestion` block) only on a finding that is a comment on
 *     one changed line;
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
import { fenceInfos, findingWording, repeatedOpenings, repeatedQuestions, suggestionOf, summaryWording } from './wording';
import { changesSince } from './scope';
import { prWorktreeDir, type Investigation, type ReviewFacts, type ReviewFile, type ScopeRepo } from './store';
import type { CiteContext, Problem } from './check';

export const REVIEW_WHAT: Record<string, string> = {
  'Pull request': 'what the pull request changes, in your own words, one paragraph',
  'Proposed verdict': 'the first line is one of "approve", "request changes" or "comment"; the next line says why (the user decides)',
  Summary: 'the text of the review body, as you would say it to the author, in a few plain sentences: which points you think need a change before it merges and which can wait, and what you ran or only read',
  Findings: 'a list; each item starts with a certainty label and a class tag, is written as a comment to the author, and ends with its place as a citation in backticks; or the single line "None."',
  [NEEDS_EYES]: 'a list with one item for each sensitive file the start listed: the file, and what a person should look at in it',
  Checked: 'what you read and ran, each command as a line starting with "$ " (in a fenced block or not) and under it what it printed, in short; "(no output)" when it printed nothing',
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
  /** Tagged `[small]`: a point the author can leave. */
  small: boolean;
  /** The comment text as it is posted (no label, no tags, no closing citation; paragraphs kept). */
  comment: string;
  /** A comment on the cited line: every cited line is changed by the pull request, and the finding is not tagged pre-existing. */
  inline: boolean;
  /** The first cited line as it is in the head commit (shown back, so that a wrong place is seen); null when it could not be read. */
  lineText: string | null;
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

function startAgain(inv: Investigation, full = false): string {
  const rv = inv.review;
  // a review of a local branch has no URL: it is started from its branch
  const what = rv?.local ? `--branch ${rv.headRef} --base ${rv.baseRef} --repo "${rv.localRepo}"` : `--pr ${rv?.url ?? '<PR url>'}`;
  return `harness investigate start ${what}${rv?.quick && !full ? ' --quick' : ''}`;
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
        out.push({ code: 'quick-approve', line: vs.line, message: 'A quick review cannot propose "approve": the tests were not run and nothing was read a second time.', fix: `Propose "comment" (or "request changes" when a finding calls for it). For an approval, do the full review: ${startAgain(inv, true)}` });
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
  // what holds for the whole review is said once, in the summary: no comment has to say that nothing was run when nothing was
  const reviewRan = r.findings.some((f) => f.commands.length > 0);
  // a finding that says it ran something and names no command is sent back on its own: the summary is not asked
  // to say "nothing was run" on top of that (it goes away with the command)
  let claimsRun = false;
  const worktree = reviewWorktree(inv);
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
    if (rv.klass && rv.extraClass) {
      good = false;
      out.push({
        code: 'class-two',
        line: f.line,
        message: `${where} has two class tags, [${rv.klass}] and ${rv.extraClass}.`,
        fix: 'A finding has one class. Keep [criteria] when the ticket asks for it; else [correctness] when the result is wrong; else [standards]. The comment can say the other reason in words ("the team\'s guide asks for this too").',
      });
    }
    // how the comment reads (the words only; whether it is true is the label's and the second reader's business)
    const unnamed = f.level !== null && f.level >= 4 && !f.commands.length;
    if (unnamed) claimsRun = true;
    for (const w of findingWording(where, { text: rv.comment, small: rv.small, level: f.level, ran: f.commands.length > 0, behaviour: rv.klass !== 'standards' })) {
      if (w.code === 'wording-claims-run') {
        claimsRun = true;
        // the label already asked for the command ("is labelled [C4 ran] but names no command"): one message for one cause
        if (unnamed) continue;
      }
      good = false;
      out.push({ ...w, line: f.line });
    }
    // the place of the comment is the last citation; the ones before it are places the comment names on the way
    const hits = cc.resolved?.get(f.n) ?? [];
    const lastCited = f.citations[f.citations.length - 1];
    const hit = hits.find((h) => h.citation === lastCited);
    if (!hit) {
      // said by the check: no citation, or the last one does not resolve. A last one that is no citation here (`localhost:3000`) is said now.
      if (hits.length) out.push({ code: 'citation-last', line: f.line, message: `${where} does not end with its place.`, fix: `End the finding with the place it is about, as a citation in backticks: \`${hits[hits.length - 1].citation.raw}\` (a closing bracket and a full stop may follow it).` });
      continue;
    }
    if (!rv.citationLast) {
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
    // a suggested change replaces the line the comment sits on, so it needs exactly one changed line
    const suggestions = fenceInfos(rv.comment).filter((i) => i === 'suggestion').length;
    if (suggestions && (suggestions > 1 || rv.preExisting || !inline || hit.citation.from !== hit.citation.to)) {
      good = false;
      out.push({
        code: 'suggestion-place',
        line: f.line,
        message: suggestions > 1 ? `${where} holds ${suggestions} suggested changes.` : `${where} holds a suggested change, and it is not a comment on one changed line (${rv.preExisting || !inline ? 'it is about code the pull request does not change' : `it cites lines ${hit.citation.from}-${hit.citation.to}`}).`,
        fix: 'GitHub replaces the one line the comment sits on with what the `suggestion` block holds. Keep one such block, on a finding that cites a single changed line; otherwise show the idea in a plain fenced block (```ts) or in words.',
      });
    }
    // GitHub puts the block in place of the line as written: it starts as the line does, and it changes something
    const suggested = suggestions === 1 && inline && hit.citation.from === hit.citation.to ? suggestionOf(rv.comment) : null;
    const now = suggested && worktree ? lineOf(path.join(worktree.path, hit.rel), hit.citation.from) : null;
    if (suggested && now !== null) {
      const first = suggested.find((l) => l.trim()) ?? '';
      const indent = (s: string) => /^[ \t]*/.exec(s)![0];
      if (suggested.join('\n').trim() === now.trim()) {
        good = false;
        out.push({ code: 'suggestion-same', line: f.line, message: `${where}: the suggested change is the line as it stands (${hit.rel}:${hit.citation.from}).`, fix: 'Write the line as it should be, or take the block out and say the idea in words.' });
      } else if (indent(first) !== indent(now)) {
        good = false;
        out.push({
          code: 'suggestion-indent',
          line: f.line,
          message: `${where}: the suggested line starts with ${spaceText(indent(first))}, and the line it replaces (${hit.rel}:${hit.citation.from}) starts with ${spaceText(indent(now))}.`,
          fix: 'GitHub puts the block in place of the line exactly as written, so one click would commit the wrong indentation. Start the suggested line as the line it replaces starts (inside the fenced block, after the indentation of the fence itself).',
        });
      }
    }
    if (good && rv.klass && f.level !== null) {
      const lineText = worktree ? lineOf(path.join(worktree.path, hit.rel), hit.citation.from) : null;
      counts.findings.push({ n: f.n, path: hit.rel, from: hit.citation.from, to: hit.citation.to, klass: rv.klass, level: f.level, preExisting: rv.preExisting, small: rv.small, comment: rv.comment, inline: inline && !rv.preExisting, lineText });
    }
  }
  const comments = r.findings.filter((f) => f.review).map((f) => ({ n: f.n, text: f.review!.comment }));
  out.push(...repeatedQuestions(comments), ...repeatedOpenings(comments));

  // The summary is the review body: the same tone holds for it, and it says once what holds for every comment.
  const ss = sectionOf(r, 'Summary');
  if (ss && sectionText(ss)) {
    const text = ss.body.map((l) => l.text).join('\n');
    const asks = r.findings.filter((f) => f.review && !f.review.small).length;
    for (const w of summaryWording(text, { findings: r.findings.length, asks, reviewRan: reviewRan || claimsRun })) out.push({ ...w, line: ss.line });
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

/** Line `n` of a file (1-based) without its line ending, or null when it cannot be read. */
function lineOf(file: string, n: number): string | null {
  try {
    if (fs.statSync(file).size > 2 * 1024 * 1024) return null;
    const line = fs.readFileSync(file, 'utf8').split('\n')[n - 1];
    return line === undefined ? null : line.replace(/\r$/, '');
  } catch {
    return null;
  }
}

function spaceText(indent: string): string {
  if (!indent) return 'no indentation';
  const tabs = (indent.match(/\t/g) ?? []).length;
  const spaces = indent.length - tabs;
  return [tabs ? `${tabs} tab${tabs === 1 ? '' : 's'}` : '', spaces ? `${spaces} space${spaces === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ');
}

/** `[C3 traced]` as plain words for a reader who does not know the ladder. */
export function howKnown(level: number): string {
  return ['stated in the ticket or a comment', 'read in the code', 'traced through the code', 'ran it', 'reproduced it'][level - 1] ?? labelOf(level);
}
