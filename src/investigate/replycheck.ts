/**
 * The rules a round of replies passes on top of the investigation check
 * (./check.ts runs both): what `harness investigate check` adds when the
 * record has `kind: 'replies'`.
 *
 *   - every thread that waits for an answer has exactly one entry under `## Threads`, and an
 *     entry names a thread the start listed;
 *   - every entry says what was done: [changed], [answer], [kept], [ask] or [none];
 *   - [changed], [answer] and [kept] carry a certainty label and evidence; [changed] cites a
 *     line of a file that differs from the pull request (from its head on GitHub, or from the
 *     commit the comment was written on when the change is pushed already);
 *   - every reply reads as an answer a teammate can take (./wording.ts `replyWording`): it
 *     does not defend, apologise or flatter, and where it keeps the code it leaves room.
 *
 * Citations resolve in the user's checkout as it is now: the changes a
 * comment asked for are made there, so the repository is not compared with
 * its state at the start.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { run } from '../lib/exec';
import { sha256 } from '../lib/hash';
import { REPLY_KINDS, sectionOf, sectionText, type Citation, type Finding, type ParsedReport, type ReplyKind } from './report';
import type { CiteContext, Problem } from './check';
import type { Investigation, RepliesFacts, ReplyThreadRef } from './store';
import { repeatedOpenings, repeatedQuestions, repeatedThanks, replyWording, type Named } from './wording';
import { treeChanges } from './treestate';
import type { ReadingChecks, VerdictsFile } from './verify';
import { callersOf, sameCaller } from './who';
import { isTestFile } from '../gate/context';
import { countAssertions, expectationChanges } from '../gate/tamper';

/** An entry as `replies.md` will carry it. */
export interface PlacedReply {
  /** The entry's number in the report. */
  n: number;
  /** `T3`. */
  thread: string;
  kind: ReplyKind;
  level: number | null;
  /** The reply as it would be posted (for [none]: the reason): no tags, paragraphs kept. */
  text: string;
  /** The files it cites (paths inside the checkout, forward slashes). */
  files: string[];
  /** The first cited place and what stands there now (shown back, so that a wrong place is seen). */
  place?: { path: string; from: number; to: number; lineText: string | null };
  /** [changed] only: the change is not in the pull request's head on GitHub yet, so the reply waits for the push. null: it could not be told. */
  unpushed: boolean | null;
  /** Not [changed], and it cites a file that reads differently from the pull request's head: its lines are the checkout's, so it waits for the push too. */
  ahead?: boolean;
}

export interface RepliesCounts {
  /** Threads that wait for an answer. */
  threads: number;
  byKind: Record<ReplyKind, number>;
  /** Every entry that passed, in report order. */
  entries: PlacedReply[];
}

/** A path given to git is that path and no pattern: `src/[id].ts` names one file. */
const GIT_ENV = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1' });

function git(cwd: string, args: string[]): number | null {
  return run('git', args, { cwd, timeoutMs: 30_000, env: GIT_ENV() }).code;
}

const hasCommit = (repo: string, sha: string): boolean => git(repo, ['cat-file', '-e', `${sha}^{commit}`]) === 0;

/**
 * Whether a file in the working tree reads differently from the same file in `commit`: true also when the commit
 * has no such file (a new one). null when git could not say.
 */
export function differsFrom(repo: string, commit: string, rel: string): boolean | null {
  if (git(repo, ['cat-file', '-e', `${commit}:${rel}`]) !== 0) return fs.existsSync(path.join(repo, rel)) ? true : null;
  const code = git(repo, ['diff', '--quiet', '--no-ext-diff', commit, '--', rel]);
  return code === 1 ? true : code === 0 ? false : null;
}

/**
 * The files an entry cites, each with a hash of what it holds now. A second reader's verdict keeps these, so that a
 * file changed after the reading is seen (the reply was judged against other code).
 */
export function citedHashes(repo: string, rels: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!repo) return out;
  for (const rel of [...new Set(rels)].sort()) {
    try {
      const abs = path.join(repo, rel);
      out[rel] = fs.statSync(abs).size > 16 * 1024 * 1024 ? 'large' : sha256(fs.readFileSync(abs));
    } catch {
      out[rel] = 'missing';
    }
  }
  return out;
}

/**
 * What a second reader's verdict on an entry rests on: the files the entry cites (each with a hash of what it
 * holds now) and the thread it answers (the hash the start took of its comments). A verdict keeps these; when one
 * of them differs later, the entry was judged against other code or another comment and is read again.
 */
export function entryHashes(inv: Investigation, rels: string[], thread: string | null): Record<string, string> {
  const rf = inv.replies as RepliesFacts | undefined;
  const out = citedHashes(inv.repos[0]?.path ?? rf?.localRepo ?? '', rels);
  const hash = thread ? rf?.threads.find((t) => t.t === thread)?.hash : undefined;
  if (hash) out['(thread)'] = hash;
  return out;
}

/**
 * What a reading of a round's entries is held against (src/investigate/verify.ts): the files each entry cites and its
 * thread, the state of the whole checkout at the print the verdict was given for, and who handed the verdict over.
 */
export function replyReadingChecks(inv: Investigation, citedOf: (f: Finding) => string[], file: VerdictsFile | null): ReadingChecks {
  const rf = inv.replies as RepliesFacts | undefined;
  const repo = inv.repos[0]?.path ?? rf?.localRepo ?? '';
  const changed = new Map<string, string[] | null>();
  const writers = callersOf(inv.id, 'writer');
  return {
    citedNow: (f) => entryHashes(inv, citedOf(f), f.reply?.thread ?? null),
    treeChanged: (v) => {
      const then = v.print ? file?.trees?.[v.print] : undefined;
      if (!v.print || !then) return null;
      if (!changed.has(v.print)) changed.set(v.print, treeChanges(repo, then));
      // recorded then, and the checkout cannot be listed now: said, never read as "no change"
      return changed.get(v.print) ?? 'unreadable';
    },
    selfRead: (v) => !!v.by && !v.self && !v.launched && writers.some((w) => sameCaller(w, v.by!)),
  };
}

/**
 * The file is empty, or holds blanks and line breaks only. Not so for a file that is meant to be empty: a marker a
 * tool looks for by its name (`__init__.py`, `py.typed`, a dotfile such as `.gitkeep`).
 */
function holdsNothing(abs: string): boolean {
  const base = path.basename(abs);
  if (base.startsWith('.') || base === '__init__.py' || base === 'py.typed') return false;
  try {
    const size = fs.statSync(abs).size;
    if (size === 0) return true;
    return size <= 64 * 1024 && !fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch {
    return false;
  }
}

/** A file cited as a whole: a new one, or a deleted one. */
export type FileHit = { citation: Citation; rel: string; deleted?: boolean };

/**
 * The files a reply names in backticks with no line, which are in the checkout and not in the pull request's head
 * (new files), or in the head and no longer in the checkout (deleted ones). Each counts as cited at its first line.
 * A new file that holds nothing is no change: it is left out, and named in `empty`.
 */
export function newFileHits(repo: string, head: string, text: string, empty: string[] = []): FileHit[] {
  const out: FileHit[] = [];
  if (!repo) return out;
  const seen = new Set<string>();
  for (const m of text.matchAll(/`((?:\.\/)?[A-Za-z0-9_@()[\]. -]+(?:\/[A-Za-z0-9_@()[\]. -]+)+\.[A-Za-z0-9]{1,10})`/g)) {
    const rel = m[1].replace(/^\.\//, '');
    if (seen.has(rel) || rel.split('/').some((part) => part === '..' || part === '.git' || !part.trim())) continue;
    seen.add(rel);
    const inHead = git(repo, ['cat-file', '-e', `${head}:${rel}`]) === 0;
    let here = false;
    try {
      if (!fs.lstatSync(path.join(repo, rel)).isFile()) continue;
      here = true;
    } catch {
      /* not in the checkout */
    }
    // changed in place: its changed line is cited
    if (here === inHead) continue;
    // a file git ignores (a build output, a log) is no part of the change
    // (check-ignore takes path names and refuses the literal-pathspec setting; `rel` holds no ":" that could be magic)
    if (here && run('git', ['check-ignore', '-q', '--', rel], { cwd: repo, timeoutMs: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).code === 0) continue;
    if (here && holdsNothing(path.join(repo, rel))) {
      empty.push(rel);
      continue;
    }
    out.push({ citation: { raw: m[1], path: rel, from: 1, to: 1 }, rel, ...(here ? {} : { deleted: true }) });
    if (out.length >= 5) break;
  }
  return out;
}

/** A test file that was in the pull request's head and reads differently in the checkout in a way a reviewer should see. */
export interface OldTestChange {
  /** Path inside the checkout, forward slashes. */
  file: string;
  /** The file is gone. */
  deleted: boolean;
  /** 1-based lines (in the file as it is now) where an assertion expects something else than before. */
  lines: number[];
  /** How many assertions fewer it has than before (0: none fewer). */
  fewer: number;
}

/**
 * A piece of code with its layout taken out: blanks and line breaks outside quotes, and a comma before a closing
 * bracket. Two pieces that read the same this way differ only in how they are laid out (an assertion wrapped over
 * several lines by a formatter). What stands inside quotes is kept as it is: a blank in an expected text counts.
 */
export function withoutLayout(code: string): string {
  let out = '';
  let quote = '';
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      out += c;
      if (c === '\\' && i + 1 < code.length) out += code[++i];
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      out += c;
      continue;
    }
    if (/\s/.test(c)) continue;
    if ((c === ')' || c === ']' || c === '}') && out.endsWith(',')) out = out.slice(0, -1);
    out += c;
  }
  return out;
}

/**
 * Tests that were there before this round and now expect something else, have fewer assertions, or are gone:
 * read from the diff between the pull request's head and the checkout, so that it does not depend on what the
 * writer declared or said. A changed test can hide a changed behaviour, so the user is shown these first. A test
 * that was only reformatted is not one of them.
 */
export function oldTestChanges(repo: string, head: string): OldTestChange[] {
  const out: OldTestChange[] = [];
  if (!repo || !head || !hasCommit(repo, head)) return out;
  const env = GIT_ENV();
  const d = run('git', ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-renames', '--name-status', '-z', head, '--'], { cwd: repo, timeoutMs: 30_000, env });
  if (d.code !== 0) return out;
  const parts = d.stdout.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const file = parts[i + 1];
    if (!file || !isTestFile(file) || (status !== 'M' && status !== 'D')) continue;
    if (status === 'D') {
      out.push({ file, deleted: true, lines: [], fewer: 0 });
      continue;
    }
    const before = run('git', ['show', `${head}:${file}`], { cwd: repo, timeoutMs: 30_000, env, maxBuffer: 4 * 1024 * 1024 });
    if (before.code !== 0) continue;
    let now: string;
    try {
      if (fs.statSync(path.join(repo, file)).size > 4 * 1024 * 1024) continue;
      now = fs.readFileSync(path.join(repo, file), 'utf8');
    } catch {
      continue;
    }
    const a = before.stdout.replace(/\r\n/g, '\n');
    const b = now.replace(/\r\n/g, '\n');
    // an assertion that was only laid out differently expects what it expected before
    const lines = expectationChanges(a, b, { sameCode: (x, y) => withoutLayout(x) === withoutLayout(y) }).map((c) => c.line);
    const fewer = Math.max(0, countAssertions(a, file) - countAssertions(b, file));
    if (lines.length || fewer) out.push({ file, deleted: false, lines, fewer });
    if (out.length >= 40) break;
  }
  return out;
}

/** One line of plain words for a changed test: "`test/a.test.ts` (lines 12 and 40)". */
export function oldTestWords(c: OldTestChange): string {
  // a file name is whatever somebody committed: one that is not a plain path is not repeated among the harness's lines
  const file = c.file.length <= 200 && /^[A-Za-z0-9_@+()[\]{}.,~#=$%!-]+(?:[ /][A-Za-z0-9_@+()[\]{}.,~#=$%!-]+)*$/.test(c.file) ? `\`${c.file}\`` : 'a test file with an unusual name';
  if (c.deleted) return `${file} (deleted)`;
  const bits: string[] = [];
  if (c.lines.length) {
    const shown = c.lines.slice(0, 6).join(', ');
    bits.push(`${c.lines.length === 1 ? 'line' : 'lines'} ${shown}${c.lines.length > 6 ? ` and ${c.lines.length - 6} more` : ''}`);
  }
  if (c.fewer) bits.push(`${c.fewer} check${c.fewer === 1 ? '' : 's'} fewer than before`);
  return `${file} (${bits.join('; ')})`;
}

/** How an entry is named in a message: by its thread, else by its number. */
export function entryWhere(f: Finding): string {
  return f.reply?.thread ? `The entry for ${f.reply.thread} (line ${f.line})` : `Entry ${f.n} (line ${f.line})`;
}

function lineOf(file: string, n: number): string | null {
  try {
    if (fs.statSync(file).size > 2 * 1024 * 1024) return null;
    const line = fs.readFileSync(file, 'utf8').split('\n')[n - 1];
    return line === undefined ? null : line.replace(/\r$/, '');
  } catch {
    return null;
  }
}

const KIND_HELP =
  '[changed] you made the change the comment asks for; [answer] you answer its question; [kept] you checked and left the code as it is; [ask] you ask one question back; [none] no reply is needed (then say why)';

export function replyProblems(inv: Investigation, r: ParsedReport, cc: CiteContext): { problems: Problem[]; counts: RepliesCounts } {
  const rf = inv.replies as RepliesFacts;
  const out: Problem[] = [];
  const counts: RepliesCounts = { threads: rf.threads.filter((t) => t.open).length, byKind: { changed: 0, answer: 0, kept: 0, ask: 0, none: 0 }, entries: [] };
  const repo = cc.repos[0]?.path ?? rf.localRepo;
  const threads = new Map<string, ReplyThreadRef>(rf.threads.map((t) => [t.t, t]));
  const seen = new Map<string, Finding>();
  // one cause, said once: a writer that puts a label in front of one reply puts it in front of all of them
  const labelled: Array<{ name: string; problem: Problem }> = [];

  for (const f of r.findings) {
    const e = f.reply;
    if (!e) continue;
    const where = entryWhere(f);
    let good = true;
    if (!e.thread) {
      good = false;
      out.push({ code: 'reply-thread', line: f.line, message: `${where} names no thread.`, fix: 'Start the item with the thread it is for, as the start listed it: "- [T2] [C2 read] [answer] ...".' });
    } else if (!threads.has(e.thread)) {
      good = false;
      out.push({ code: 'reply-thread', line: f.line, message: `${where}: there is no thread ${e.thread} in this round (the start listed ${rf.threads.length ? `T${Math.min(...rf.threads.map((x) => Number(x.t.slice(1)) || 0))} to T${Math.max(...rf.threads.map((x) => Number(x.t.slice(1)) || 0))}` : 'none'}).`, fix: 'Use the number the start printed for the thread; `harness investigate show` prints the list again.' });
    } else if (seen.has(e.thread)) {
      good = false;
      out.push({ code: 'reply-twice', line: f.line, message: `${where}: ${e.thread} already has an entry on line ${seen.get(e.thread)!.line}.`, fix: 'A thread gets one reply. Put what both say into one entry and remove the other.' });
    } else seen.set(e.thread, f);
    if (!e.kind) {
      good = false;
      out.push({ code: 'reply-kind', line: f.line, message: e.badTag ? `${where} has the tag ${e.badTag}, which does not say what was done.` : `${where} does not say what was done.`, fix: `After the thread write one of ${REPLY_KINDS.map((k) => `[${k}]`).join(', ')}: ${KIND_HELP}.` });
      continue;
    }
    const claims = e.kind === 'changed' || e.kind === 'answer' || e.kind === 'kept';
    if (claims && f.level === null) good = false; // said by the check ("has no certainty label")
    let hits: FileHit[] = cc.resolved?.get(f.n) ?? [];
    // a new file, or a deleted one, named with no line: the whole file is the change, so its first line stands for it
    const emptyNew: string[] = [];
    if (e.kind === 'changed' && !hits.length) {
      hits = newFileHits(repo, rf.headSha, e.text, emptyNew);
      if (hits.length) cc.resolved?.set(f.n, hits);
    }
    let unpushed: boolean | null = null;
    if (e.kind === 'changed') {
      if (!hits.length) {
        good = false;
        // a citation that names a file and does not resolve is said by the check; none at all, or only spans that name
        // no file from the root of the checkout (`stock.ts:2`, `localhost:3000`), is said here
        if (emptyNew.length)
          out.push({
            code: 'reply-not-changed',
            line: f.line,
            message: `${where} says something changed, and the new file it names (\`${emptyNew[0]}\`) holds nothing.`,
            fix: 'A file with nothing in it is no change. Put the change into it, or cite the line you did change (`src/path/to/file.ext:line`). If the code stays as it is, the entry is [kept] or [answer], and the reply says so.',
          });
        else if (!f.citations.some((c) => !c.weak)) out.push({ code: 'reply-changed-citation', line: f.line, message: f.citations.length ? `${where} says something changed, and ${f.citations.length === 1 ? `\`${f.citations[0].raw}\` names` : 'what it cites names'} no file from the root of the checkout.` : `${where} says something changed and cites no line.`, fix: `Cite a line you changed, in backticks: \`src/path/to/file.ext:line\` (relative to the root of ${repo}).${f.bareCitation ? ` "${f.bareCitation}" is not in backticks, so it does not count.` : ''} If nothing was changed, the entry is [kept] or [answer].` });
      } else {
        const files = [...new Set(hits.map((h) => h.rel))];
        // against the pull request's head on GitHub: a change that is not pushed yet
        const fromHead = files.map((rel) => differsFrom(repo, rf.headSha, rel));
        const t = e.thread ? threads.get(e.thread) : undefined;
        // against the commit the comment was written on: a change that is pushed already
        const earlier = t?.sha && t.sha !== rf.headSha && hasCommit(repo, t.sha) ? files.map((rel) => differsFrom(repo, t.sha as string, rel)) : null;
        if (fromHead.some((d) => d === true)) unpushed = true;
        else if (earlier?.some((d) => d === true)) unpushed = false;
        else if (fromHead.every((d) => d === false) && (earlier ? earlier.every((d) => d === false) : !!t?.sha && t.sha === rf.headSha)) {
          good = false;
          out.push({
            code: 'reply-not-changed',
            line: f.line,
            message: `${where} says something changed, and ${files.length === 1 ? `\`${files[0]}\` reads` : `the files it cites (${files.slice(0, 4).map((x) => `\`${x}\``).join(', ')}) read`} the same as in the pull request (head ${rf.headSha.slice(0, 12)}${earlier ? `, and as when the comment was written, ${t!.sha!.slice(0, 12)}` : ''}).`,
            fix: 'Make the change in your checkout (step 5 of the start), or cite the line you did change. If the code stays as it is, the entry is [kept] or [answer], and the reply says so.',
          });
        } else {
          // not told: the reply file says so, and never "in the pull request already"
          unpushed = null;
          cc.notes.push(`${e.thread ?? `Entry ${f.n}`}: the harness could not tell whether ${files.length === 1 ? files[0] : 'the cited files'} changed since the comment was written (${t?.sha ? 'the commit it was written on is not in this clone' : 'GitHub names no commit for this comment'}); the file reads as in the pull request's head.`);
        }
      }
    }
    // a run of the writer's own (a script in the scratch folder, a stand-in server) is shown under "## Checked" and told in
    // words: the reviewer could not run it. check.ts says when that stands for a command named in the entry
    const ownRun = r.evidenceCommands.length > 0 && (e.kind === 'ask' || (f.level !== null && f.level >= 4 && (e.kind === 'answer' || e.kind === 'kept')));
    // the label already asks for the command ("is labelled [C4 ran] but names no command"): one message for one cause
    const labelAsks = f.level !== null && f.level >= 4 && !f.commands.length && !ownRun;
    for (const w of replyWording(where, { text: e.text, kind: e.kind, level: f.level, ran: f.commands.length > 0 || ownRun })) {
      good = false;
      if (w.code === 'wording-claims-run' && labelAsks) continue;
      if (w.code === 'reply-label') labelled.push({ name: e.thread ?? `entry ${f.n}`, problem: { ...w, line: f.line } });
      else out.push({ ...w, line: f.line });
    }
    if (e.kind === 'none' && !/[A-Za-z0-9]{2}/.test(e.text)) {
      good = false;
      out.push({ code: 'reply-none-why', line: f.line, message: `${where} is tagged [none] and gives no reason.`, fix: 'Say in a few words why no reply is needed ("Praise; nothing is asked.", "Settled by the comment under it."). The user reads the reason.' });
    }
    const first = hits[0];
    const firstText = first ? (first.deleted ? '(the file is deleted)' : lineOf(path.join(repo, first.rel), first.citation.from)) : null;
    // a reply that cites a file as it reads after a change is about lines the pull request does not have yet
    const ahead = e.kind !== 'changed' && e.kind !== 'none' && [...new Set(hits.map((h) => h.rel))].some((rel) => differsFrom(repo, rf.headSha, rel) === true);
    // a line moves when the file is changed above it: a citation that now stands on an empty line shows nothing
    if (first && first.citation.from === first.citation.to && firstText !== null && !firstText.trim()) {
      good = false;
      out.push({
        code: 'reply-empty-line',
        line: f.line,
        message: `${where} cites \`${first.rel}:${first.citation.from}\`, and that line is empty.`,
        fix: 'A line moves when the file is changed above it. Cite the line as it stands now: the one that shows what the reply says.',
      });
    }
    if (good && e.thread) {
      counts.entries.push({
        n: f.n,
        thread: e.thread,
        kind: e.kind,
        level: f.level,
        text: e.text,
        files: [...new Set(hits.map((h) => h.rel))],
        ...(first ? { place: { path: first.rel, from: first.citation.from, to: first.citation.to, lineText: firstText } } : {}),
        unpushed: e.kind === 'changed' ? unpushed : null,
        ...(ahead ? { ahead: true } : {}),
      });
    }
  }

  if (labelled.length === 1) out.push(labelled[0].problem);
  else if (labelled.length > 1) {
    out.push({
      ...labelled[0].problem,
      message: `${labelled.length} entries have a label, a description or a file reference in front of the reply: ${labelled.map((l) => l.name).join(', ')}.`,
    });
  }

  // every thread that waits has an entry
  const ts = sectionOf(r, 'Threads');
  const missing = rf.threads.filter((t) => t.open && !seen.has(t.t));
  if (ts && sectionText(ts) && missing.length) {
    out.push({
      code: 'reply-missing',
      line: ts.line,
      message: `No entry for ${missing.length === 1 ? 'this thread, which waits' : `these ${missing.length} threads, which wait`} for an answer: ${missing.slice(0, 12).map((t) => t.t).join(', ')}${missing.length > 12 ? ', ...' : ''}.`,
      fix: 'Add one list item for each under "## Threads". When a thread needs no reply, say so with [none] and the reason: "- [T5] [none] Praise; nothing is asked."',
    });
  }

  const byN = new Map(r.findings.map((f) => [f.n, f]));
  const named: Named = {
    many: 'The replies for',
    name: (n) => byN.get(n)?.reply?.thread ?? `entry ${n}`,
    sameOpening: 'Said once it is yours; said on reply after reply it reads as a form. Say in each reply what is particular to its thread.',
    sameQuestion: 'Ask each reviewer about the one thing in that thread you could not check; a question repeated on every reply reads as a set phrase.',
  };
  const posted = r.findings.filter((f) => f.reply?.kind && f.reply.kind !== 'none').map((f) => ({ n: f.n, text: f.reply!.text }));
  out.push(...repeatedQuestions(posted, named), ...repeatedOpenings(posted, named), ...repeatedThanks(posted, named));

  for (const p of counts.entries) counts.byKind[p.kind]++;
  return { problems: out, counts };
}
