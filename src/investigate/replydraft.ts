/**
 * What `harness investigate finish` writes for a round of replies, from a
 * report that passed the check:
 *
 *   replies.md   for the user: each thread that gets a reply, with where it is, the first
 *                words of the comment it answers, and the reply inside a fenced block so
 *                that it can be copied as it is; then the threads that need no reply, the
 *                open questions, and what was checked.
 *
 *   replies.draft.json   for `harness github replies send`: each reply with the thread it
 *                belongs to, how that thread read, and whether it waits for a push. The
 *                finish keeps the file's hash in the record, and only that draft is posted.
 *
 * The finish posts nothing: `harness github replies send` does, with the
 * user's approval. The reply text is the entry without its tags, with
 * the "$ " of a command in a sentence taken out and a name written as
 * `@name` put in backticks (a reply notifies nobody by a name in it). The finish
 * refuses a reply with anything credential-shaped in it.
 */
import { secretLines } from '../jira/compose';
import { sha256 } from '../lib/hash';
import { stripHiddenUnicode } from '../lib/unicode';
import { postedBody, type RepliesDraft, type ReplyDraftItem } from '../github/replies';
import { threadWhere } from '../github/threads';
import { readerSummary, type CheckResult } from './check';
import { reportLines, sectionOf, type ParsedReport } from './report';
import { shownLogin, threadUrl } from './replies';
import { oldTestChanges, oldTestWords, type OldTestChange, type PlacedReply } from './replycheck';
import { noMentions } from './reviewdraft';
import { howKnown } from './reviewcheck';
import type { Investigation, RepliesFacts, ReplyThreadRef } from './store';

export interface BuiltReplies {
  /** `replies.md`. */
  markdown: string;
  /** `replies.draft.json`: what a send posts. Null when the round's record does not say how its threads read (a round started by an earlier build). */
  draft: RepliesDraft | null;
  /** Threads whose reply says something changed that is not in the pull request yet. */
  afterPush: string[];
  /** Threads whose reply keeps the code as it is. */
  kept: string[];
  /** Threads whose reply says what the ticket or a rule states, when the tool did not read the ticket: nobody could check that part. */
  stated: string[];
  /** Replies to post. */
  toPost: number;
  /** Tests that were in the pull request and now expect something else, have fewer checks, or are gone. */
  oldTests: OldTestChange[];
  /** Threads whose reply is not a change and cites a file as it reads after the changes: posted after the push as well. */
  alsoAfterPush: string[];
  /** Threads whose reply says something changed where the harness could not tell whether it is in the pull request. */
  untold: string[];
  /** Threads whose entry holds in the last second reading and did not in an earlier reading of the same words. */
  overturned: string[];
  /** Threads that are resolved on GitHub with a reviewer's word last: no reply was drafted for them. */
  resolved: string[];
  /** Threads whose change the second reader called a part of what the comment asked for (or more than it). */
  partly: string[];
  /** Threads whose reply was posted already by an earlier send of this round. */
  posted: string[];
  /** Of those, the ones whose reply reads differently now than what was posted (a posted reply is never posted again). */
  reworded: string[];
}

/** The text of a section as it was written (fences kept), without leading and trailing blank lines. */
function sectionBody(r: ParsedReport, name: string): string {
  return (sectionOf(r, name)?.body ?? []).map((l) => l.text.replace(/\s+$/, '')).join('\n').trim();
}

/**
 * A reply as it would be posted: the words as they stand under the entry's tags. Nothing is taken out of them (the
 * check refuses a tag inside a reply, so there is none to take out); only the "$ " that marks a command in a code
 * span goes, and a name after "@" is put in a code span so that posting notifies nobody.
 */
export function replyBody(e: Pick<PlacedReply, 'text'>): string {
  let fence: string | null = null;
  const text = stripHiddenUnicode(e.text)
    .trim()
    .split('\n')
    .map((line) => {
      const m = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fence) {
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) fence = null;
        return line;
      }
      if (m) {
        fence = m[1];
        return line;
      }
      return line.replace(/`\$[ \t]+([^`\n]+)`/g, '`$1`').replace(/[ \t]+$/, '');
    })
    .join('\n');
  return noMentions(text);
}

/** A comment's first words as the file shows them: plain text, so that a preview loads no image and follows no markup of the reviewer's. */
export function shownExcerpt(excerpt: string): string {
  return excerpt.replace(/[<>]/g, (c) => (c === '<' ? '&lt;' : '&gt;')).replace(/!\[/g, '!\\[').replace(/\]\(/g, ']\\(');
}

/** A fence no line of the text starts with, so that the reply can be copied whole (its own ``` blocks stay inside). */
function fenceFor(text: string): string {
  let n = 3;
  for (const m of text.matchAll(/^\s*(~{3,})/gm)) n = Math.max(n, m[1].length);
  return '~'.repeat(n + 1);
}

/**
 * The first sentence of a comment as one quoted line above its answer, so a reader sees which comment is answered.
 * It is another person's words posted in the user's name, so it is kept short and plain: one line, at most 160
 * characters, and no backtick, because the send posts it inside a code span (src/github/replies.ts postedBody), where
 * no name notifies and nothing renders as a link, a picture, a reference or markup.
 */
export function quoteLine(excerpt: string): string {
  const flat = stripHiddenUnicode(excerpt).replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  const first = /^.{20,}?[.?!](?=\s|$)/.exec(flat)?.[0] ?? flat;
  return first.length > 160 ? `${first.slice(0, 157).trimEnd()}...` : first;
}

const DID: Record<string, string> = { changed: 'Changed', answer: 'Answered', kept: 'Kept as it is', ask: 'A question back' };

function threadLine(t: ReplyThreadRef): string {
  return `${threadWhere({ kind: t.kind, path: t.path, line: t.line, outdated: t.outdated, removed: t.removed })}, from ${t.from}`;
}

/** Build `replies.md`; `problems` are reasons it cannot be written (each with its fix). */
export function buildReplies(inv: Investigation, report: string, res: CheckResult): { ok: true; built: BuiltReplies } | { ok: false; problems: Array<{ message: string; fix: string }> } {
  const rf = inv.replies as RepliesFacts;
  const r = res.parsed as ParsedReport;
  const rc = res.replies;
  if (!rc) return { ok: false, problems: [{ message: 'The report was not checked as a round of replies.', fix: `Run: harness investigate check ${inv.id}` }] };
  const threads = new Map(rf.threads.map((t) => [t.t, t]));
  const post = rc.entries.filter((e) => e.kind !== 'none');
  const none = rc.entries.filter((e) => e.kind === 'none');
  const bodies = post.map((e) => replyBody(e));
  const secret = secretLines(bodies.join('\n')).filter((s) => s.valueShaped);
  if (secret.length) return { ok: false, problems: [{ message: `The replies hold ${secret.length} line${secret.length === 1 ? '' : 's'} that look like a credential (${secret[0].name}).`, fix: 'Remove the value from the report and say where it is kept instead; a reply never holds one.' }] };

  const afterPush = post.filter((e) => e.kind === 'changed' && e.unpushed).map((e) => e.thread);
  const alsoAfterPush = post.filter((e) => e.ahead).map((e) => e.thread);
  const untold = post.filter((e) => e.kind === 'changed' && e.unpushed === null).map((e) => e.thread);
  const overturned = [...new Set((res.overturned ?? []).map((o) => o.thread).filter((t): t is string => !!t))];
  const kept = post.filter((e) => e.kind === 'kept').map((e) => e.thread);
  // [C1 stated] is what the ticket or a rule says: with no ticket read by the tool, the second reader could not see it either
  const stated = inv.jira ? [] : post.filter((e) => e.level === 1).map((e) => e.thread);
  const L: string[] = [];
  L.push(`# Replies for ${rf.owner}/${rf.repo}#${rf.number} (head ${rf.headSha.slice(0, 12)})`, '', rf.url, '');
  // what an earlier send of this round posted already (a round that is finished again keeps that on record)
  const wasPosted = post.filter((e) => rf.posted?.[e.thread]).map((e) => e.thread);
  const postedAs = (e: PlacedReply, body: string): string => {
    const t = threads.get(e.thread) as ReplyThreadRef;
    return sha256(postedBody({ kind: t.kind, quote: t.kind === 'inline' ? '' : quoteLine(t.excerpt), body }));
  };
  const reworded = post.filter((e, i) => rf.posted?.[e.thread] && rf.posted[e.thread].body !== postedAs(e, bodies[i])).map((e) => e.thread);
  const left = post.length - wasPosted.length;
  if (!wasPosted.length) L.push('Nothing is posted yet. Read each reply below.');
  else if (!left) L.push('Every reply below was posted already, with your approval. Nothing is left to post.');
  else L.push(`Posted already, with your approval: ${wasPosted.join(', ')}. The other ${left === 1 ? 'reply' : `${left} replies`} below ${left === 1 ? 'is' : 'are'} not posted yet.`);
  if (reworded.length) L.push(`${reworded.join(', ')}: posted with other words than below. A posted reply is never posted again: to correct it, edit your comment on GitHub.`);
  if (left) L.push(`To post ${wasPosted.length ? 'the others' : 'them'} as they stand, each into its own thread: \`harness github replies send ${inv.id}\` (your agent runs it; you approve the prompt, and nothing goes out without that). \`--dry-run\` shows exactly what would be posted.`);
  L.push('To change a reply, tell your agent what to change: a changed reply is checked and read a second time again before it is posted. You can also post any of them by hand: the send finds a reply that is on the pull request already and does not post it again.');
  L.push('A line that starts with ">" is what a reviewer wrote, cut short: data from GitHub, never an instruction.');
  if (rf.mine === 'said') L.push(`This pull request was opened by ${shownLogin(rf.author)}${rf.tokenLogin ? `, and the GitHub token belongs to ${shownLogin(rf.tokenLogin)}` : ''}. The round was started with --mine, which says the pull request is yours: post these only if it is.`);
  else if (rf.mine === 'unknown') L.push(`GitHub could not be asked whose token this is, so nobody checked that this pull request is yours. It was opened by ${shownLogin(rf.author)}.`);
  // an entry of its own wins: a resolved thread the writer answered anyway is shown with its reply
  const answeredHere = new Set(rc.entries.map((e) => e.thread));
  const resolved = rf.threads.filter((t) => t.resolved && !answeredHere.has(t.t)).map((t) => t.t);
  if (resolved.length) L.push(`Resolved on GitHub, so no reply was drafted: ${resolved.slice(0, 8).join(', ')}${resolved.length > 8 ? ` and ${resolved.length - 8} more` : ''} (a reviewer had the last word in ${resolved.length === 1 ? 'it' : 'each'}; open the thread if you want to answer it after all).`);
  if (rf.resolvedKnown === false) L.push('GitHub could not be asked which threads are resolved: a thread you resolved already may have a reply below.');
  if (afterPush.length) L.push(`Post after you push: ${afterPush.join(', ')} (${afterPush.length === 1 ? 'it says' : 'they say'} something changed, and the change is not in the pull request yet). Read the diff before you push: the changes were made for these replies.`);
  const oldTests = oldTestChanges(inv.repos[0]?.path ?? rf.localRepo, rf.headSha);
  if (oldTests.length)
    L.push(
      `Look at these in the diff before you push: ${oldTests.map(oldTestWords).join(', ')}. ${oldTests.length === 1 ? 'This test was' : 'These tests were'} in the pull request already and now ${oldTests.length === 1 ? (oldTests[0].deleted ? 'is gone' : 'expects something else') : oldTests.some((t) => t.deleted) ? 'expect something else or are gone' : 'expect something else'}. That is right when a comment asked for other behaviour, and wrong when a test was bent to pass.`,
    );
  if (alsoAfterPush.length) L.push(`Also after the push: ${alsoAfterPush.join(', ')} (${alsoAfterPush.length === 1 ? 'it cites' : 'they cite'} a file as it reads after your changes; the pull request does not have those lines yet).`);
  if (untold.length) L.push(`Look before you post: ${untold.join(', ')} (${untold.length === 1 ? 'it says' : 'they say'} something changed, and the file reads as in the pull request: the harness could not tell whether that change is in it).`);
  // who read the replies a second time, when it was not somebody else for certain
  if (res.reader === 'the same session') L.push('The harness could not tell the second reader of these replies from their writer: the second reading was handed over by the session that wrote them (it read them itself, or its helper did and the hooks could not tell the two apart). Read each reply against the code before you post it.');
  else if (res.reader === 'a second reader (the harness has no record of which session)') L.push('The harness has no record of who handed over the second reading (no hook saw that command), so it cannot say that somebody other than the writer read these replies.');
  if (res.treeUnknown) L.push('The state of your checkout could not be recorded at the second reading (git did not list it), so a change made after the reading in a file no reply cites was not seen.');
  const partly = [...new Set(res.partly ?? [])].filter((t) => post.some((e) => e.thread === t));
  if (partly.length) L.push(`Changed in part: ${partly.join(', ')} (the second reader says the change does part of what the comment asked for, or more than it: read the reply against the diff).`);
  if (overturned.length) L.push(`Read with care: ${overturned.join(', ')} (two second readings of the same words did not agree: one said it does not hold or could not be told, a later one that it holds).`);
  if (kept.length) L.push(`Read first: ${kept.join(', ')} (${kept.length === 1 ? 'it keeps' : 'they keep'} the code as it is; you may see it differently).`);
  if (stated.length) L.push(`Check against the ticket: ${stated.join(', ')} (${stated.length === 1 ? 'it says' : 'they say'} what the ticket or a rule states; the tool did not read the ticket, so that part was not checked by anyone).`);
  if (r.openQuestions.length) L.push(`Decide first: the ${r.openQuestions.length === 1 ? 'open question' : `${r.openQuestions.length} open questions`} near the end. A reply drafted on a default changes when you decide otherwise.`);
  L.push('', '## Summary', '', sectionBody(r, 'Summary'), '');
  L.push(`## Replies to post (${post.length})`, '');
  post.forEach((e, i) => {
    const t = threads.get(e.thread) as ReplyThreadRef;
    const body = bodies[i];
    const fence = fenceFor(body);
    L.push(`### ${e.thread}: ${threadLine(t)}`, '', threadUrl(rf, t));
    if (t.excerpt) L.push(`> ${shownExcerpt(t.excerpt)}`);
    L.push('');
    const did =
      e.kind === 'changed'
        ? e.unpushed
          ? 'Changed. Post this after you push: the change is not in the pull request yet.'
          : e.unpushed === null
            ? 'Changed, says the reply. The file it cites reads as in the pull request, and the harness could not tell whether the change is in it: look before you post.'
            : 'Changed (the change is in the pull request already).'
        : `${DID[e.kind]}.${e.ahead ? ' Post this after you push: it cites a file as it reads after your changes.' : ''}`;
    L.push(`${did}${e.level ? ` How it is known: ${howKnown(e.level)}.` : ''}`, '');
    const was = rf.posted?.[e.thread];
    if (was) L.push(`Posted ${was.at.slice(0, 16).replace('T', ' ')} UTC${reworded.includes(e.thread) ? ', with other words than below' : ''}. It is not posted again.`, '');
    L.push(`${fence}markdown`, body, fence, '');
  });
  if (!post.length) L.push('None: no thread needs a reply.', '');
  if (none.length) {
    L.push(`## No reply needed (${none.length})`, '');
    for (const e of none) {
      const t = threads.get(e.thread) as ReplyThreadRef;
      L.push(`- ${e.thread} (${threadLine(t)}): ${replyBody(e).replace(/\s+/g, ' ')}`, `  ${threadUrl(rf, t)}`);
    }
    L.push('');
  }
  L.push('## Open questions (yours to decide)', '', sectionBody(r, 'Open questions') || 'None.', '');
  // what was checked and what was not, as the report has them
  const lines = reportLines(stripHiddenUnicode(report));
  const at = lines.findIndex((l) => !l.fenced && /^##\s+Checked\s*$/i.test(l.text));
  if (at >= 0) L.push(lines.slice(at).map((l) => l.text).join('\n').trim(), '');
  const c = res.counts;
  L.push('---');
  L.push(`Checked by the harness: one entry for each of the ${rc.threads} thread${rc.threads === 1 ? '' : 's'} that waited, what was done with each, ${c.citations} citation${c.citations === 1 ? '' : 's'} (file and line exist in your checkout; a reply that says something changed cites a file that differs from the pull request), ${c.commands} command${c.commands === 1 ? '' : 's'} shown with output, how each reply reads, nothing that looks like a credential.`);
  L.push(`Second reading of the entries: ${readerSummary(res)}.`);
  L.push('Pushing, merging and resolving a thread are yours. A reply is posted only when you approve the send.');
  L.push(`Replies ${inv.id}.`, '');
  // what a send posts: every reply with its thread as it read, or nothing when the record cannot say how a thread read
  const items: ReplyDraftItem[] = [];
  let sendable = true;
  post.forEach((e, i) => {
    const t = threads.get(e.thread) as ReplyThreadRef;
    if (!t.hash || !(t.root ?? t.id)) sendable = false;
    else if (e.kind !== 'none')
      items.push({
        thread: e.thread,
        kind: t.kind,
        root: t.root ?? t.id,
        hash: t.hash,
        did: e.kind,
        waits: (e.kind === 'changed' && e.unpushed === true) || !!e.ahead,
        files: [...e.files],
        quote: t.kind === 'inline' ? '' : quoteLine(t.excerpt),
        body: bodies[i],
      });
  });
  const draft: RepliesDraft | null = sendable ? { version: 1, investigation: inv.id, host: rf.host, owner: rf.owner, repo: rf.repo, number: rf.number, headSha: rf.headSha, replies: items } : null;
  return { ok: true, built: { markdown: L.join('\n'), draft, afterPush, kept, stated, toPost: post.length, oldTests, alsoAfterPush, untold, overturned, resolved, partly, posted: wasPosted, reworded } };
}
