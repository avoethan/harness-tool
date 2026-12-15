/**
 * The report check: the finish predicate of an investigation. Mechanical and
 * strict; every problem is printed with how to fix it.
 *
 * It holds when:
 *   - the report exists and has the required sections, once each, in order, none empty,
 *     and nothing else at level 2;
 *   - the short answer is either backed by at least one finding, or says
 *     "Inconclusive: <what is missing>" (a legal answer);
 *   - every finding starts with a certainty label and carries evidence: a citation
 *     that names a repository in scope, an existing file and an existing line, or a command;
 *   - a finding labelled C4 or C5 names the command, and every command a finding names is
 *     shown under ## Evidence;
 *   - every open question carries a default;
 *   - every follow-up ticket has at least one acceptance criterion and none is untestable
 *     (the intake classifier, `classifyKind`);
 *   - nothing in the report looks like a credential (the redaction scanner);
 *   - no file of a repository in scope changed since the start (./scope.ts);
 *   - when a second reader handed verdicts over, every finding holds or was downgraded
 *     (./verify.ts).
 *
 * A peer review of a pull request (`kind: 'review'`) is checked by the same
 * code with the review's sections, its citations resolved in the PR worktree,
 * its commands shown under ## Checked, and the review rules of
 * ./reviewcheck.ts on top (class tags, one citation at the end, changed lines
 * or `[pre-existing]`, "Needs your eyes", the proposed verdict).
 *
 * A round of replies to the comments on the user's own pull request
 * (`kind: 'replies'`) is checked by the same code with its own sections, its
 * citations resolved in the user's checkout as it is now, and the rules of
 * ./replycheck.ts on top (one entry for each waiting thread, what was done,
 * a [changed] entry points at a real change, how each reply reads). It is the
 * one kind that is not read-only: the repository is not compared with its
 * state at the start.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sha256 } from '../lib/hash';
import { isSecretPath } from '../lib/redact';
import { scanHiddenUnicode, stripHiddenUnicode } from '../lib/unicode';
import { classifyKind } from '../intake/classify';
import { secretLines } from '../jira/compose';
import { FOLLOW_UP, LABELS, NEEDS_EYES, SECTION_NAMES, labelOf, parseReport, sectionOf, sectionOrder, sectionText, type Citation, type Finding, type ParsedReport } from './report';
import { changesSince } from './scope';
import { isReplies, isReview, kindWord, recordPath, reportPath, threadsPath, type Investigation, type ReaderLabel, type ScopeRepo } from './store';
import { REVIEW_WHAT, reviewProblems, reviewWorktree, worktreeProblems, type ReviewCounts } from './reviewcheck';
import { REPLIES_WHAT } from './replies';
import { entryWhere, replyProblems, replyReadingChecks, type RepliesCounts } from './replycheck';
import { judgeFindings, loadVerdicts, placeText, readerLabel, repliesReaderLabel, shownLine } from './verify';

export const MAX_REPORT_BYTES = 256 * 1024;
const MAX_LINE_COUNT_BYTES = 16 * 1024 * 1024;
const MAX_LISTED = 5;

export interface Problem {
  code: string;
  message: string;
  fix: string;
  /** The report line the problem is on, when there is one. */
  line?: number;
}

export interface CheckResult {
  ok: boolean;
  reportPath: string;
  /** sha256 of the report as read; null when there is none. */
  reportHash: string | null;
  problems: Problem[];
  notes: string[];
  counts: { findings: number; citations: number; commands: number; byLevel: Record<string, number> };
  inconclusive: boolean;
  reader: ReaderLabel;
  held: number;
  downgraded: number;
  removed: number;
  /** A review: comments moved to the line the second reader named (their verdict was kept). */
  moved?: number;
  parsed: ParsedReport | null;
  /** A review only: what its findings come to (inline comments, by class, pre-existing) and the proposed verdict. */
  review?: ReviewCounts;
  /** A round of replies only: the entries that passed, by what was done. */
  replies?: RepliesCounts;
  /** Items that hold in the last second reading and did not in an earlier reading of the same words. */
  overturned?: Array<{ where: string; thread: string | null; verdict: string; why: string }>;
  /** Replies: the threads whose change the second reader called a part of what the comment asked for (or more than it). */
  partly?: string[];
  /** Replies: the state of the checkout could not be recorded at the second reading (git did not list it). */
  treeUnknown?: boolean;
}

const INVESTIGATION_WHAT: Record<string, string> = {
  Question: 'the question in your own words, one paragraph',
  'Short answer': 'one or two sentences, or "Inconclusive: <what is missing>"',
  Findings: 'a list; each item starts with a certainty label and carries its evidence in backticks',
  Evidence: 'the commands you ran, each as a line starting with "$ ", and what they printed (short); "No commands were run." when none',
  'Open questions': 'a list of product or preference decisions, each ending with "Default: <what you would do>"; "None." when there are none',
  'Not checked': 'what you did not look at or could not check; "Nothing." only when that is true',
  [FOLLOW_UP]: 'one "### <title>" per ticket, then a list of acceptance criteria a test or a request can check; "None: <why>" when no ticket is needed',
};

export function requiredSections(inv: Pick<Investigation, 'spike' | 'kind' | 'review'>): string[] {
  if (inv.kind === 'replies') return sectionOrder('replies');
  // a review: "Needs your eyes" is required only when sensitive files were found
  if (inv.kind === 'review') return sectionOrder('review').filter((n) => n !== NEEDS_EYES || !!inv.review?.sensitive.length);
  return inv.spike ? [...SECTION_NAMES, FOLLOW_UP] : [...SECTION_NAMES];
}

function plural(n: number, one: string, many = one + 's'): string {
  return `${n} ${n === 1 ? one : many}`;
}

function list(items: string[]): string {
  return items.length > MAX_LISTED ? `${items.slice(0, MAX_LISTED).join(', ')} (and ${items.length - MAX_LISTED} more)` : items.join(', ');
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function sectionProblems(inv: Investigation, r: ParsedReport): Problem[] {
  const out: Problem[] = [];
  const required = requiredSections(inv);
  const review = inv.kind === 'review';
  const order = sectionOrder(inv.kind);
  const WHAT = review ? REVIEW_WHAT : inv.kind === 'replies' ? REPLIES_WHAT : INVESTIGATION_WHAT;
  if (r.preamble.length) {
    out.push({ code: 'preamble', line: r.preamble[0].n, message: `There is text above the first section (line ${r.preamble[0].n}).`, fix: `Move it under a section. Only a "# <title>" line may stand above "## ${order[0]}".` });
  }
  for (const name of required) {
    const hits = r.sections.filter((s) => s.known && s.name === name);
    if (!hits.length) {
      const before = order[order.indexOf(name) - 1];
      out.push({ code: 'section-missing', message: `The section "## ${name}" is missing.`, fix: `Add "## ${name}"${before ? ` after "## ${before}"` : ' as the first section'}: ${WHAT[name]}.` });
    }
  }
  for (const name of order) {
    const hits = r.sections.filter((s) => s.known && s.name === name);
    if (hits.length > 1) out.push({ code: 'section-twice', line: hits[1].line, message: `The section "## ${name}" appears ${hits.length} times (lines ${hits.map((h) => h.line).join(', ')}).`, fix: 'Keep one and move the text of the others into it.' });
    if (hits.length && !sectionText(hits[0])) out.push({ code: 'section-empty', line: hits[0].line, message: `The section "## ${name}" (line ${hits[0].line}) is empty.`, fix: `Write ${WHAT[name]}.` });
  }
  for (const s of r.sections.filter((x) => !x.known)) {
    out.push({ code: 'section-unknown', line: s.line, message: `"## ${s.name}" (line ${s.line}) is not a section of ${review ? 'a review' : inv.kind === 'replies' ? 'a replies' : 'an investigation'} report.`, fix: `Move its text under one of: ${order.map((n) => `"## ${n}"`).join(', ')} (a "### <sub-heading>" inside a section is fine).` });
  }
  const seen = r.sections.filter((s) => s.known).map((s) => order.indexOf(s.name));
  if (seen.some((v, i) => i > 0 && v < seen[i - 1])) {
    out.push({ code: 'section-order', message: 'The sections are not in the required order.', fix: `Order them: ${required.map((n) => `"## ${n}"`).join(', ')}.` });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Citations
// ---------------------------------------------------------------------------

export interface CiteContext {
  repos: ScopeRepo[];
  lines: Map<string, number | null>;
  notes: string[];
  /** A review: citations are paths in the PR worktree, a finding needs exactly one, and the commands are shown under "## Checked". */
  review?: boolean;
  /** A round of replies: citations are paths in the user's checkout, commands are shown as in a review, and [ask] and [none] entries need no label and no evidence. */
  replies?: boolean;
  /** Filled by the check: for each finding (by its number), the citations that resolved, with the path inside the repository. */
  resolved?: Map<number, Array<{ citation: Citation; rel: string }>>;
}

/** How a problem names the item it is about: a finding by its number, an entry of a replies report by its thread. */
function whereOf(f: Finding, cc: CiteContext): string {
  return cc.replies ? entryWhere(f) : `Finding ${f.n} (line ${f.line})`;
}

function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The file a repository-relative path names: a plain file inside the repository (a link is followed only inside it). */
function fileIn(repo: ScopeRepo, rel: string): { ok: true; abs: string } | { ok: false; why: 'missing' | 'folder' | 'outside' } {
  const abs = path.join(repo.path, rel);
  let real: string;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    return { ok: false, why: 'missing' };
  }
  let root = repo.path;
  try {
    root = fs.realpathSync.native(repo.path);
  } catch {
    /* keep */
  }
  if (!inside(root, real)) return { ok: false, why: 'outside' };
  const st = fs.statSync(real);
  if (st.isDirectory()) return { ok: false, why: 'folder' };
  return st.isFile() ? { ok: true, abs: real } : { ok: false, why: 'missing' };
}

/** A resolved file's path inside its repository (both read through links), forward slashes. */
function relInside(repoPath: string, abs: string): string {
  let root = repoPath;
  try {
    root = fs.realpathSync.native(repoPath);
  } catch {
    /* keep */
  }
  return path.relative(root, abs).split(path.sep).join('/');
}

/** Lines of a file; null when it is too large to count (any line is then accepted, with a note). */
function lineCount(abs: string, cc: CiteContext): number | null {
  const hit = cc.lines.get(abs);
  if (hit !== undefined) return hit;
  let n: number | null;
  const size = fs.statSync(abs).size;
  if (size > MAX_LINE_COUNT_BYTES) n = null;
  else {
    const buf = fs.readFileSync(abs);
    let c = 0;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 10) c++;
    n = buf.length === 0 ? 0 : c + (buf[buf.length - 1] === 10 ? 0 : 1);
  }
  cc.lines.set(abs, n);
  return n;
}

function badPath(rel: string): boolean {
  return !rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..');
}

/**
 * One citation: null when it is good, a problem when it is not, and
 * 'not-a-citation' for a span without a slash that names no file (a host and
 * a port, a ratio).
 */
function citationProblem(f: Finding, c: Citation, cc: CiteContext): Problem | null | 'not-a-citation' {
  const where = `${whereOf(f, cc)} cites \`${c.raw}\``;
  const names = cc.repos.map((r) => r.name);
  const scope = cc.repos.length ? `in scope: ${names.join(', ')}` : 'no repository is in scope';
  const addRepo = 'To add a repository to the scope, run the same `harness investigate start ...` command again with --repo <path>.';
  if (c.weak) {
    if (cc.repos.length !== 1 || badPath(c.path) || isSecretPath(c.path)) return 'not-a-citation';
    const hit = fileIn(cc.repos[0], c.path);
    if (!hit.ok) return 'not-a-citation';
  }
  const segs = c.path.split('/');
  let named = cc.repos.filter((r) => r.name === segs[0] || r.id === segs[0]);
  if (!named.length) named = cc.repos.filter((r) => r.name.toLowerCase() === segs[0].toLowerCase());
  if (named.length > 1) {
    return { code: 'citation-ambiguous', line: f.line, message: `${where}, and ${named.length} repositories in scope are called ${segs[0]}.`, fix: `Use the repository id instead of the name: ${named.map((r) => `${r.id} (${r.path})`).join(', ')}.` };
  }
  // candidates: the path under the named repository, then (one repository in scope) the path as written
  const tries: Array<{ repo: ScopeRepo; rel: string }> = [];
  if (named.length === 1 && segs.length > 1) tries.push({ repo: named[0], rel: path.posix.normalize(segs.slice(1).join('/')) });
  if (cc.repos.length === 1) tries.push({ repo: cc.repos[0], rel: path.posix.normalize(c.path) });
  if (!tries.length) {
    return { code: 'citation-repo', line: f.line, message: `${where}, which names no repository in scope (${scope}).`, fix: `Write it as \`<repository>/<path>:<line>\` with ${cc.repos.length ? 'one of those names' : 'a repository in scope'}. ${addRepo}` };
  }
  let firstMiss: Problem | null = null;
  for (const t of tries) {
    if (badPath(t.rel)) {
      firstMiss ??= { code: 'citation-path', line: f.line, message: `${where}, which is not a path inside the repository.`, fix: 'Cite a path relative to the repository root, without ".." or a leading slash.' };
      continue;
    }
    if (isSecretPath(t.rel)) {
      return { code: 'citation-secret', line: f.line, message: `${where}, which is a secret or env file by its name; the harness does not open it.`, fix: 'Cite the code that reads the value instead, and never quote the value.' };
    }
    const hit = fileIn(t.repo, t.rel);
    if (!hit.ok) {
      firstMiss ??=
        hit.why === 'folder'
          ? { code: 'citation-folder', line: f.line, message: `${where}, but ${t.rel} is a folder in ${t.repo.name}.`, fix: 'Cite a file and a line in it.' }
          : hit.why === 'outside'
            ? { code: 'citation-path', line: f.line, message: `${where}, but ${t.rel} is a link that leads outside ${t.repo.name}.`, fix: 'Cite a file inside the repository.' }
            : {
                code: 'citation-file',
                line: f.line,
                message: `${where}, but there is no file ${t.rel} in ${t.repo.name} (${t.repo.path}).`,
                fix: cc.review
                  ? `Check the path: it is relative to the root of the PR worktree (${t.repo.path}), which holds the pull request's head commit.`
                  : cc.replies
                    ? `Check the path: it is relative to the root of the checkout. A file you deleted for the comment is cited by its path alone, in backticks and without a line (\`${t.rel}\`).`
                  : `Check the path: it is relative to the repository root. For code that is only on another branch, name the command that shows it instead: \`$ git -C "${t.repo.path}" show <branch>:${t.rel}\`.`,
              };
      continue;
    }
    // a link with a harmless name that leads to a secret or env file is that file
    if (isSecretPath(relInside(t.repo.path, hit.abs))) {
      return { code: 'citation-secret', line: f.line, message: `${where}, which leads to a secret or env file; the harness does not open it.`, fix: 'Cite the code that reads the value instead, and never quote the value.' };
    }
    const n = lineCount(hit.abs, cc);
    const good = () => {
      const list = cc.resolved?.get(f.n) ?? [];
      list.push({ citation: c, rel: t.rel });
      cc.resolved?.set(f.n, list);
      return null;
    };
    if (n === null) {
      cc.notes.push(`${t.repo.name}/${t.rel} is too large to count its lines; the citation \`${c.raw}\` was accepted as written.`);
      return good();
    }
    if (c.from < 1 || c.to < c.from || c.to > n) {
      const bad = c.from < 1 || c.from > n ? c.from : c.to;
      return {
        code: 'citation-line',
        line: f.line,
        message: c.to < c.from ? `${where}, but the range ends before it starts.` : `${where}, but ${t.rel} has ${plural(n, 'line')}; line ${bad} does not exist.`,
        fix: n ? `Cite a line between 1 and ${n} (open the file and read the line you mean).` : 'The file is empty; cite the file you meant.',
      };
    }
    return good();
  }
  return firstMiss;
}

// ---------------------------------------------------------------------------
// Findings, open questions, follow-up tickets
// ---------------------------------------------------------------------------

function findingProblems(r: ParsedReport, cc: CiteContext, counts: CheckResult['counts']): Problem[] {
  const out: Problem[] = [];
  const labels = LABELS.join(', ');
  // where the commands a finding names must be shown
  const inItem = !!cc.review || !!cc.replies;
  const shown = inItem ? 'Checked' : 'Evidence';
  const item = cc.replies ? 'entry' : 'finding';
  const byId = new Map<string, Finding>();
  for (const f of r.findings) {
    const where = whereOf(f, cc);
    // a question back and a thread that needs no reply say nothing about the code: no label, no evidence
    const bare = !!cc.replies && (f.reply?.kind === 'ask' || f.reply?.kind === 'none');
    if (f.level === null && !bare && !(cc.replies && !f.reply?.kind)) {
      out.push({
        code: 'label',
        line: f.line,
        message: f.badLabel ? `${where} starts with "${f.badLabel}", which is not a certainty label.` : `${where} has no certainty label.`,
        fix: cc.replies ? `After the thread write one of ${labels}: how you know what the reply says. Use the lowest one that is true.` : `Start the item with one of ${labels}. Use the lowest one that is true.`,
      });
    } else if (f.level !== null) counts.byLevel[`C${f.level}`] = (counts.byLevel[`C${f.level}`] ?? 0) + 1;
    const twin = byId.get(f.id);
    if (twin) out.push({ code: 'finding-twice', line: f.line, message: `${where} says the same as ${item} ${twin.n} (line ${twin.line}).`, fix: 'Remove one of them.' });
    else byId.set(f.id, f);
    let cited = 0;
    // a review whose PR worktree is gone has nothing to resolve a citation in: one problem says so (reviewcheck.ts)
    for (const c of cc.review && !cc.repos.length ? [] : f.citations) {
      const p = citationProblem(f, c, cc);
      if (p === 'not-a-citation') continue;
      cited++;
      if (p) out.push(p);
    }
    counts.citations += cited;
    counts.commands += f.commands.length;
    if (cc.review) {
      // a review finding becomes a comment on one place: its last citation (reviewcheck.ts); it may name other places on the way
      if (cc.repos.length && !cited) {
        out.push({
          code: 'review-citation',
          line: f.line,
          message: `${where} carries no citation.`,
          fix: `End the finding with a citation in backticks, a path in the pull request and a line: \`src/path/to/file.ext:line\`.${f.bareCitation ? ` "${f.bareCitation}" is not in backticks, so it does not count.` : ''} If there is no line to point at, it is not a finding: say it under "## Summary" or "## Not checked".`,
        });
      }
    } else if (cc.replies) {
      // [changed] needs a citation of its own kind (replycheck.ts says so); [answer] and [kept] a citation or a command
      // what the ticket or a rule states ([C1 stated]) has no line in the code to cite: the reply says where it is written
      // and what was run with a script of the writer's own is shown under "## Checked" (see `ownRun` below)
      const shownRun = f.level !== null && f.level >= 4 && r.evidenceCommands.length > 0;
      if (!cited && !f.commands.length && f.level !== 1 && !shownRun && (f.reply?.kind === 'answer' || f.reply?.kind === 'kept')) {
        out.push({
          code: 'evidence',
          line: f.line,
          message: `${where} carries no evidence.`,
          fix: `Cite the line that shows it, in backticks (\`src/path/to/file.ext:line\`), or name the command you ran (\`$ <command>\`).${f.bareCitation ? ` "${f.bareCitation}" is not in backticks, so it does not count.` : ''} When it is written in the ticket or a team rule and not in the code, label it ${labelOf(1)} and say where it is written. When there is nothing to show because the comment is not clear, the entry is [ask].`,
        });
      }
    } else if (!cited && !f.commands.length) {
      out.push({
        code: 'evidence',
        line: f.line,
        message: `${where} carries no evidence.`,
        fix: `Add a citation in backticks (\`repository/path/to/file.ext:line\`) or the command you ran (\`$ <command>\`).${f.bareCitation ? ` "${f.bareCitation}" is not in backticks, so it does not count.` : ''} If there is no evidence, it is not a finding: move it to "## Not checked" or "## Open questions".`,
      });
    }
    // a reply that keeps the code or answers may rest on a run of the writer's own (a script in the scratch folder, a stand-in
    // server): the reviewer cannot run that, so it is shown under "## Checked" and told in words; a change names its test
    const ownRun = !!cc.replies && (f.reply?.kind === 'answer' || f.reply?.kind === 'kept' || f.reply?.kind === 'ask') && r.evidenceCommands.length > 0;
    if (f.level !== null && f.level >= 4 && !f.commands.length && !ownRun) {
      const lower = `If you did not run it, lower the label to ${labelOf(3)} or below.`;
      out.push({
        code: 'command',
        line: f.line,
        message: cc.replies && f.reply?.kind !== 'changed' ? `${where} is labelled ${labelOf(f.level)}, and the report shows no command that was run.` : `${where} is labelled ${labelOf(f.level)} but names no command.`,
        fix: !cc.replies
          ? `Add the command as you typed it in the shell, in backticks and starting with "$ " (for example \`$ npm test -- -t retry\`; a function call or a file name is not a command), and show what it printed ${inItem ? `under it in a fenced block of the ${item}, or under "## Checked"` : `under "## ${shown}"`}. ${lower}`
          : f.reply?.kind === 'changed'
            ? `Name the command that shows the change works, as you typed it in the shell, in backticks and starting with "$ ": a test in the repository, which the reviewer can run too (for example \`$ npm test -- -t retry\`; a function call or a file name is not a command). Show what it printed under it in a fenced block of the entry, or under "## Checked". ${lower}`
            : `Under "## Checked", show what you ran: the command on a line that starts with "$ " and, below it, what it printed. Name it in the reply too when the reviewer can run it (a test in the repository); a script of your own stays under "## Checked", and the reply tells its result in words. ${lower}`,
      });
    }
    for (const cmd of f.commands) {
      if (r.evidenceCommands.includes(cmd)) continue;
      // a review comment may show the command and what it printed itself: the author reads it there, and so does the second reader
      if (inItem && f.shownCommands.includes(cmd)) continue;
      if (inItem) {
        out.push({ code: 'command-evidence', line: f.line, message: `${where} names the command \`$ ${cmd}\`, and neither the ${item} nor "## Checked" shows what it printed.`, fix: `Show what it printed (a few lines) right under the command in a fenced block of the ${item}, or under "## Checked" add the line \`$ ${cmd}\` and, below it, what it printed.` });
      } else {
        out.push({ code: 'command-evidence', line: f.line, message: `${where} names the command \`$ ${cmd}\`, but "## ${shown}" does not show it.`, fix: `Under "## ${shown}" add the line \`$ ${cmd}\` and, below it, what it printed (a few lines).` });
      }
    }
  }
  return out;
}

function openQuestionProblems(r: ParsedReport): Problem[] {
  return r.openQuestions
    .filter((q) => !/\bdefault\s*:\s*\S/i.test(q.text))
    .map((q) => ({ code: 'default', line: q.line, message: `The open question on line ${q.line} has no default.`, fix: 'End it with "Default: <what you would do if nobody answers>".' }));
}

function followUpProblems(r: ParsedReport): Problem[] {
  const out: Problem[] = [];
  for (const t of r.followUps) {
    if (!t.criteria.length) {
      out.push({ code: 'ticket-criteria', line: t.line, message: `The follow-up ticket "${t.title}" (line ${t.line}) has no acceptance criterion.`, fix: 'Under its "### <title>" add a list with at least one statement a test or a request can check.' });
      continue;
    }
    for (const c of t.criteria) {
      const k = classifyKind(c.text);
      if (k.kind !== 'untestable') continue;
      out.push({
        code: 'ticket-untestable',
        line: c.line,
        message: `The criterion on line ${c.line} of the follow-up ticket "${t.title}" cannot be checked (${k.reasons.join('; ') || 'no observable outcome'}).`,
        fix: 'Say what a test or a request would observe: a status code, a returned value, a stored row, a printed line, a number with its unit.',
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Repositories
// ---------------------------------------------------------------------------

function repoProblems(inv: Investigation, notes: string[]): Problem[] {
  const out: Problem[] = [];
  for (const repo of inv.repos) {
    const ch = changesSince(repo);
    if (ch.error) {
      out.push({ code: 'repo-state', message: `${repo.name}: ${ch.error}, so the harness cannot tell whether it changed.`, fix: `Make sure ${repo.path} is the repository the investigation started with, then run the check again.` });
      continue;
    }
    if (ch.untracked.length) notes.push(`${repo.name}: ${plural(ch.untracked.length, 'new file')} git does not track (${list(ch.untracked)}). Not a failure; remove what you left behind.`);
    if (!ch.changed.length) continue;
    const mine = ch.changed.filter((c) => !c.hadLocalChanges).map((c) => c.path);
    const users = ch.changed.filter((c) => c.hadLocalChanges).map((c) => c.path);
    const moved = ch.headMoved ? ` HEAD moved from ${(repo.head ?? 'no commit').slice(0, 10)} to ${(ch.headNow ?? 'no commit').slice(0, 10)}.` : '';
    const fix: string[] = [];
    if (ch.headMoved) fix.push(`If a checkout or a commit did this, go back to ${(repo.head ?? '').slice(0, 10) || 'the start'} (\`git -C "${repo.path}" status\` shows where you are).`);
    if (mine.length) fix.push(`Put ${mine.length === 1 ? 'the file' : 'these files'} back exactly as ${mine.length === 1 ? 'it was' : 'they were'} (\`git -C "${repo.path}" diff\` shows what changed).`);
    if (users.length) fix.push(`${list(users)} already had the user's own changes at the start: undo only your edit by hand, never with git restore or checkout (that would discard the user's work).`);
    fix.push(`An investigation is read-only; experiments belong in the scratch folder. If the user made the change themselves, tell them the investigation has to start again from the new state: they delete ${recordPath(inv.id)} (an agent cannot) and you run the start command again.`);
    out.push({ code: 'repo-changed', message: `${repo.name}: ${plural(ch.changed.length, 'file')} changed since the investigation started: ${list(ch.changed.map((c) => (c.deleted ? `${c.path} (deleted)` : c.path)))}.${moved}`, fix: fix.join(' ') });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/** Read the report file: a plain file of a sane size (it is quoted back in problems, so never a link). */
export function readReport(id: string): { ok: true; text: string } | { ok: false; problem: Problem } {
  const p = reportPath(id);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return { ok: false, problem: { code: 'no-report', message: `There is no report at ${p}.`, fix: 'Write it there as Markdown; `harness investigate show` lists the sections it needs.' } };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, problem: { code: 'no-report', message: `${p} is not a plain file.`, fix: 'Remove it and write the report there as a plain Markdown file.' } };
  if (st.size > MAX_REPORT_BYTES) return { ok: false, problem: { code: 'report-size', message: `The report is ${st.size} bytes; at most ${MAX_REPORT_BYTES}.`, fix: 'Shorten it: keep what the answer rests on, and cut command output to the lines that matter.' } };
  return { ok: true, text: fs.readFileSync(p, 'utf8') };
}

/**
 * Check the report of an investigation. `verdicts: false` leaves the second
 * reader's verdicts out (the check a reading starts from).
 */
export function checkInvestigation(inv: Investigation, opts: { verdicts?: boolean } = {}): CheckResult {
  const res: CheckResult = {
    ok: false,
    reportPath: reportPath(inv.id),
    reportHash: null,
    problems: [],
    notes: [],
    counts: { findings: 0, citations: 0, commands: 0, byLevel: {} },
    inconclusive: false,
    reader: 'not checked a second time',
    held: 0,
    downgraded: 0,
    removed: 0,
    parsed: null,
  };
  const read = readReport(inv.id);
  if (!read.ok) {
    res.problems.push(read.problem);
    return res;
  }
  res.reportHash = sha256(read.text);
  const hidden = scanHiddenUnicode(read.text).length;
  if (hidden) res.notes.push(`The report has ${plural(hidden, 'hidden character')}; they are removed from the ${inv.kind === 'review' ? 'review' : inv.kind === 'replies' ? 'replies' : 'Jira'} text.`);
  const text = stripHiddenUnicode(read.text);
  const review = isReview(inv) ? inv.review : null;
  const replies = isReplies(inv) ? inv.replies : null;
  const r = parseReport(text, inv.kind);
  res.parsed = r;
  res.inconclusive = r.inconclusive;
  res.counts.findings = r.findings.length;

  res.problems.push(...sectionProblems(inv, r));
  if (!review && !replies && sectionOf(r, 'Short answer') && sectionOf(r, 'Findings')) {
    if (r.inconclusive && !r.missing) {
      res.problems.push({ code: 'inconclusive', line: sectionOf(r, 'Short answer')!.line, message: 'The short answer says "Inconclusive" without saying what is missing.', fix: 'Write "Inconclusive: <the evidence that would settle it, and why you could not get it>".' });
    }
    if (!r.inconclusive && !r.findings.length) {
      res.problems.push({
        code: 'no-findings',
        line: sectionOf(r, 'Findings')!.line,
        message: 'The short answer gives an answer, but "## Findings" lists nothing it rests on.',
        fix: `List the findings, each a list item starting with a certainty label (${LABELS.join(', ')}). If the evidence does not settle the question, make the short answer "Inconclusive: <what is missing>".`,
      });
    }
  }
  // a review cites the pull request's head commit: its citations resolve in the PR worktree, not in the user's checkout
  const worktree = review ? reviewWorktree(inv) : null;
  const cc: CiteContext = review
    ? { repos: worktree ? [worktree] : [], lines: new Map(), notes: res.notes, review: true, resolved: new Map() }
    : replies
      ? { repos: inv.repos, lines: new Map(), notes: res.notes, replies: true, resolved: new Map() }
      : { repos: inv.repos, lines: new Map(), notes: res.notes };
  res.problems.push(...findingProblems(r, cc, res.counts));
  if (review) {
    const rp = reviewProblems(inv, r, cc);
    res.problems.push(...rp.problems);
    res.review = rp.counts;
  } else if (replies) {
    const rp = replyProblems(inv, r, cc);
    res.problems.push(...rp.problems);
    res.replies = rp.counts;
    res.problems.push(...openQuestionProblems(r));
    // a reply is posted word for word: text that only stands near an entry is said, not guessed into it
    if (r.stray?.length) {
      const first = r.stray[0];
      res.problems.push({
        code: 'reply-stray',
        line: first.n,
        message: `Line ${first.n} under "## Threads" belongs to no entry ("${first.text.trim().slice(0, 60)}${first.text.trim().length > 60 ? '...' : ''}")${r.stray.length > 1 ? `, and ${plural(r.stray.length - 1, 'more line')} like it` : ''}.`,
        fix: 'What is part of a reply is indented under its entry (two spaces). What is a note for the user goes under "## Summary". A thread that needs no reply gets an entry of its own: "- [T3] [none] <why>".',
      });
    }
    const oq = sectionOf(r, 'Open questions');
    if (oq && !r.openQuestions.length) {
      const words = sectionText(oq).trim();
      if (words && !/^[\s*_(]*(?:none|nothing|n\/a|no (?:open )?questions?|there (?:are|is) (?:none|nothing|no (?:open )?questions?))\b[^\n]{0,160}$/i.test(words)) {
        res.problems.push({ code: 'open-question-list', line: oq.line, message: '"## Open questions" holds text and no list: a decision that is the user\'s is not counted, and the user is not told to decide it first.', fix: 'Write each open question as a list item ("- ...") that ends with "Default: <what you would do>". When there is none, write "None."' });
      }
    }
    // the second reader reads the comments in the threads file: it is as the start wrote it, or it is written again
    if (replies.threadsHash) {
      let now = '';
      try {
        const st = fs.lstatSync(threadsPath(inv.id));
        if (st.isFile() && st.size < 64 * 1024 * 1024) now = sha256(fs.readFileSync(threadsPath(inv.id), 'utf8'));
      } catch {
        /* gone */
      }
      if (now !== replies.threadsHash) {
        res.problems.push({ code: 'threads-file', message: `The threads file (${threadsPath(inv.id)}) ${now ? 'was changed after the start wrote it' : 'is gone'}. It holds what the reviewers wrote, as read from GitHub; nobody edits it.`, fix: `Run the start again: harness investigate start --replies ${replies.url}   (it reads the threads again and writes the file afresh; the report stays as it is).` });
      }
    }
  } else {
    res.problems.push(...openQuestionProblems(r));
    res.problems.push(...followUpProblems(r));
  }

  const secrets = secretLines(text);
  const strong = secrets.filter((s) => s.valueShaped);
  for (const s of strong.slice(0, MAX_LISTED)) {
    res.problems.push({ code: 'secret', line: s.line, message: `Line ${s.line} of the report looks like a credential (${s.name}).`, fix: 'Remove the value and say where it is kept instead. A report never holds one.' });
  }
  if (strong.length > MAX_LISTED) res.problems.push({ code: 'secret', message: `${strong.length - MAX_LISTED} more lines look like credentials.`, fix: 'Remove every value.' });
  const weak = secrets.filter((s) => !s.valueShaped);
  if (weak.length) res.notes.push(`${plural(weak.length, 'line')} (${list(weak.map((s) => String(s.line)))}) pair a secret-like name with a value; make sure no real value is in the report.`);

  // a round of replies makes the changes the comments ask for in the checkout: it is not compared with its state at the start
  if (replies) {
    for (const repo of inv.repos) if (!fs.existsSync(path.join(repo.path, '.git'))) res.problems.push({ code: 'repo-state', message: `${repo.name}: ${repo.path} is no longer a git repository, so the citations cannot be read.`, fix: `Make sure ${repo.path} is the checkout the round started with, then run the check again.` });
  } else res.problems.push(...repoProblems(inv, res.notes));
  if (review) res.problems.push(...worktreeProblems(inv));

  const verdicts = opts.verdicts === false ? null : loadVerdicts(inv.id);
  if (verdicts) {
    // a reply is read against the code as it was then: when the checkout changed afterwards, it is read again
    const j = review
      ? judgeFindings(inv.id, r.findings, verdicts, { elsewhere: '"## Not checked"', review: true })
      : replies
        ? judgeFindings(inv.id, r.findings, verdicts, { elsewhere: '"## Not checked"', review: true, replies: true, where: entryWhere, ...replyReadingChecks(inv, (f: Finding) => (cc.resolved?.get(f.n) ?? []).map((h) => h.rel), verdicts) })
        : judgeFindings(inv.id, r.findings, verdicts);
    res.problems.push(...j.problems);
    res.held = j.held;
    res.downgraded = j.downgraded;
    res.removed = j.removed;
    if (j.moved) res.moved = j.moved;
    if (j.partly.length) res.partly = j.partly;
    if (j.treeUnknown) {
      res.treeUnknown = true;
      res.notes.push('The state of the checkout could not be recorded at the second reading (git did not list it: not a repository, or no commit yet). A change after the reading of a file that no reply cites is not seen.');
    }
    if (j.overturned.length) {
      res.overturned = j.overturned;
      for (const o of j.overturned) res.notes.push(`${o.where}: an earlier second reading of the same words said "${o.verdict}" (${o.why}); the last one says it holds. The user is told to read it.`);
    }
  }
  res.reader = replies ? repliesReaderLabel(inv.id, verdicts) : readerLabel(inv.id, !!verdicts, verdicts);
  res.ok = res.problems.length === 0;
  return res;
}

/** The check as text: each problem with its fix, then what to run next. */
export function renderCheck(inv: Investigation, res: CheckResult): string {
  const L: string[] = [];
  const what = kindWord(inv);
  const quick = inv.kind === 'review' && !!inv.review?.quick;
  if (res.ok && res.replies) {
    const k = res.replies.byKind;
    L.push(`${what} ${inv.id}: report check PASSED`);
    L.push(`  ${plural(res.replies.entries.length, 'entry', 'entries')} for ${plural(res.replies.threads, 'thread')} that wait${res.replies.threads === 1 ? 's' : ''}: ${k.changed} changed, ${k.answer} answered, ${k.kept} kept as it is, ${k.ask} asked back, ${k.none} without a reply. ${plural(res.counts.citations, 'citation')}, ${plural(res.parsed?.evidenceCommands.length ?? 0, 'command')} shown under "## Checked" (${res.counts.commands} named in a reply).`);
    const placed = res.replies.entries.filter((e) => e.place);
    if (placed.length) {
      L.push('  What each reply cites first, and what stands on that line now. If a line is not the one the reply is about, correct the citation:');
      for (const e of placed) L.push(`    ${e.thread} [${e.kind}] ${placeText(e.place!)}   ${shownLine(e.place!.lineText)}${e.kind === 'changed' ? (e.unpushed ? '   (not in the pull request yet: the reply waits for the push)' : e.unpushed === null ? '   (reads as in the pull request: the harness could not tell whether the change is in it)' : '   (in the pull request already)') : ''}`);
    }
    const ownRuns = (res.parsed?.findings ?? []).filter((f) => f.reply?.thread && f.level !== null && f.level >= 4 && !f.commands.length).map((f) => f.reply!.thread as string);
    if (ownRuns.length) L.push(`  ${ownRuns.join(', ')}: labelled as run, with no command in the reply. The run ${ownRuns.length === 1 ? 'it rests' : 'they rest'} on is under "## Checked": the second reader looks for it there.`);
    L.push('  The checkout is where the changes are made: it is not compared with its state at the start. Run `harness gate` before you hand a change over.');
    L.push(`  Second reading: ${readerSummary(res)}.`);
  } else if (res.ok) {
    L.push(`${what} ${inv.id}: report check PASSED`);
    const levels = Object.keys(res.counts.byLevel).sort().map((k) => `${k}: ${res.counts.byLevel[k]}`).join(', ');
    L.push(`  ${res.inconclusive ? 'Short answer: inconclusive (a legal answer). ' : ''}${res.review && !res.counts.findings ? 'No findings (a legal result). ' : ''}${plural(res.counts.findings, 'finding')}${levels ? ` (${levels})` : ''}, ${plural(res.counts.citations, 'citation')}, ${res.review ? `${plural(res.parsed?.evidenceCommands.length ?? 0, 'command')} shown under "## Checked" (${res.counts.commands} named in a comment)` : plural(res.counts.commands, 'command')}.`);
    if (res.review) L.push(`  Proposed verdict: ${res.review.verdict ?? 'none'} (the user decides). ${plural(res.review.inline, 'comment')} on changed lines, ${res.review.preExisting} pre-existing (they go into the review body).${quick ? ' Quick review.' : ''}`);
    if (res.review?.findings.length) {
      L.push('  Where each comment is posted, and what stands on that line. If a line is not the one its comment is about, correct the citation:');
      for (const p of res.review.findings) L.push(`    ${p.n}. ${placeText(p)}${p.inline ? '' : ' (review body)'}   ${shownLine(p.lineText)}`);
    }
    L.push(`  ${inv.repos.length ? `No file changed in ${inv.repos.map((r) => r.name).join(', ')} since the start.` : 'No repository in scope.'}`);
    L.push(`  Second reading: ${secondReadingText(res, quick)}.`);
  } else {
    L.push(`${what} ${inv.id}: report check FAILED (${plural(res.problems.length, 'problem')})`);
    L.push(`Report: ${res.reportPath}`);
    L.push('');
    res.problems.forEach((p, i) => {
      L.push(`${i + 1}. ${p.message}`);
      L.push(`   Fix: ${p.fix}`);
    });
  }
  if (res.notes.length) {
    L.push('');
    for (const n of res.notes) L.push(`Note: ${n}`);
  }
  L.push('');
  if (!res.ok) L.push('Next: fix these, then run: harness investigate check');
  else if (res.reader === 'not checked a second time' && res.counts.findings && !quick) L.push(`Next: harness investigate verify ${inv.id} --run   (the harness starts a second reader with fresh context itself and takes its verdicts; \`finish\` waits for that reading), then: harness investigate finish ${inv.id}`);
  else L.push(`Next: harness investigate finish ${inv.id}`);
  return L.join('\n') + '\n';
}

/**
 * What a finished report says about its second reading: who read it and what held, or why nobody did. A quick review
 * has none, and a report without findings has nothing to read; anything else is finished only after a reading
 * (`harness investigate finish` refuses), so "not checked a second time" stands in no finished file.
 */
export function secondReadingText(res: Pick<CheckResult, 'reader' | 'held' | 'downgraded' | 'removed' | 'moved' | 'replies' | 'counts'>, quick = false): string {
  if (res.reader !== 'not checked a second time') return readerSummary(res);
  if (quick) return 'none (a quick review has none)';
  if (!res.counts.findings) return 'none needed (there are no findings)';
  return res.reader;
}

/** "a second reader with fresh context; 5 findings hold, 1 downgraded after the reading". */
export function readerSummary(res: Pick<CheckResult, 'reader' | 'held' | 'downgraded' | 'removed' | 'moved' | 'replies'>): string {
  if (res.reader === 'not checked a second time') return res.reader;
  const parts = [`${res.replies ? plural(res.held, 'entry', 'entries') : plural(res.held, 'finding')} ${res.held === 1 ? 'holds' : 'hold'}`];
  if (res.downgraded) parts.push(`${res.downgraded} downgraded after the reading`);
  if (res.removed) parts.push(`${res.removed} removed after the reading`);
  if (res.moved) parts.push(`${res.moved} moved to the line the reader named`);
  return `${res.reader}; ${parts.join(', ')}`;
}
