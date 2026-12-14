/**
 * `harness github replies send`: post the replies of a finished round into
 * their threads, with the user's approval. See src/github/README.md.
 *
 * What is posted is the draft `harness investigate finish` wrote for a round
 * of replies that passed its check and its second reading
 * (`replies.draft.json` in the round's inbox folder). The draft is in a
 * folder an agent can write, so the send does not trust it:
 *
 *   - it is a plain file (not a link), at most 512 KiB, inside the inbox, with exactly the
 *     draft's shape;
 *   - its host is the configured GitHub host, and nothing else is ever called;
 *   - it is byte for byte the draft that `investigate finish` wrote: the round's record (under
 *     the harness home, where an agent cannot write) keeps its hash;
 *   - nothing in a reply looks like a credential.
 *
 * Then each reply is weighed against GitHub as it is now, and posted only
 * when all of this holds:
 *
 *   - the pull request is open;
 *   - the thread is there, reads as it did when the reply was drafted (no new comment, no
 *     edit), and is not resolved;
 *   - a reply that speaks of a change, or cites a file as it reads after one, goes out only
 *     once the pull request has that change: its head moved, the checkout has that commit,
 *     and every file the reply cites reads there as in the checkout;
 *   - once the pull request's head moved, the same holds for every reply that cites a file:
 *     what it cites reads in the pull request as in the checkout the reply was checked in;
 *   - it was not posted before (the record keeps what went out, and a comment with the same
 *     words that is already on the pull request counts as posted).
 *
 * A reply that is held stays in the draft: the same command, run again after
 * a push, posts it. One request for each reply: an inline thread gets
 * `POST /repos/{o}/{r}/pulls/{n}/comments/{id}/replies`; the text of a review
 * and a conversation comment have no thread on GitHub, so the answer is a
 * conversation comment (`POST /repos/{o}/{r}/issues/{n}/comments`) that
 * quotes the first sentence of what it answers, inside a code span, so that
 * nothing in another person's words links, notifies or renders under the
 * user's name. Such an answer is held when the author wrote in the
 * conversation after the comment by other means (by hand, another round):
 * with no thread to look at, that is all that tells it may be answered.
 * Nothing is resolved, pushed or merged.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { run } from '../lib/exec';
import { sha256 } from '../lib/hash';
import { inboxHome } from '../lib/paths';
import { hasHiddenUnicode } from '../lib/unicode';
import { secretLines } from '../jira/compose';
import { threadHash } from '../investigate/replies';
import { repliesDraftPath, type Investigation, type PostedReply, type RepliesFacts } from '../investigate/store';
import { githubGetPaged, githubPost, type GithubFailure, type GithubHost } from './api';
import type { PrThreads } from './threads';

export const MAX_REPLIES_DRAFT_BYTES = 512 * 1024;
export const MAX_REPLY_CHARS = 60000;
export const MAX_REPLIES = 300;

export const REPLY_DID = ['changed', 'answer', 'kept', 'ask'] as const;
export type ReplyDid = (typeof REPLY_DID)[number];
const KINDS = ['inline', 'review', 'conversation'] as const;

export interface ReplyDraftItem {
  /** `T3`: the thread as the round names it. */
  thread: string;
  kind: (typeof KINDS)[number];
  /** GitHub's number of what the thread starts with: an inline reply is posted under it. */
  root: number;
  /** The thread as it read when the reply was drafted (src/investigate/replies.ts threadHash). */
  hash: string;
  did: ReplyDid;
  /** It speaks of a change that was not in the pull request at the finish, or cites a file as it reads after one. */
  waits: boolean;
  /** The files it cites (paths inside the checkout, forward slashes). */
  files: string[];
  /** The text of a review, a conversation comment: the first words of what is answered, quoted above the reply. */
  quote: string;
  /** The reply, word for word. */
  body: string;
}

export interface RepliesDraft {
  version: 1;
  investigation: string;
  host: string;
  owner: string;
  repo: string;
  number: number;
  /** The pull request's head when the round started. */
  headSha: string;
  replies: ReplyDraftItem[];
}

const DRAFT_KEYS = ['version', 'investigation', 'host', 'owner', 'repo', 'number', 'headSha', 'replies'];
const ITEM_KEYS = ['thread', 'kind', 'root', 'hash', 'did', 'waits', 'files', 'quote', 'body'];

function exactKeys(o: Record<string, unknown>, keys: string[]): boolean {
  const have = Object.keys(o);
  return have.length === keys.length && keys.every((k) => have.includes(k));
}

const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

export function parseRepliesDraft(text: string): { ok: true; draft: RepliesDraft } | { ok: false; why: string } {
  let o: Record<string, unknown>;
  try {
    const j = JSON.parse(text) as unknown;
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, why: 'it is not a JSON object' };
    o = j as Record<string, unknown>;
  } catch {
    return { ok: false, why: 'it is not JSON' };
  }
  if (!exactKeys(o, DRAFT_KEYS)) return { ok: false, why: 'it does not have exactly the fields of a replies draft' };
  if (o.version !== 1) return { ok: false, why: 'its version is not 1' };
  if (typeof o.investigation !== 'string' || !/^i-[0-9a-f]{10}$/.test(o.investigation)) return { ok: false, why: 'it names no round' };
  for (const k of ['host', 'owner', 'repo'] as const) if (typeof o[k] !== 'string' || !o[k] || (o[k] as string).length > 200) return { ok: false, why: `its ${k} is not a name` };
  if (!posInt(o.number)) return { ok: false, why: 'its pull request number is not a number' };
  if (typeof o.headSha !== 'string' || !/^[0-9a-f]{40,64}$/.test(o.headSha)) return { ok: false, why: 'its head commit is not a commit id' };
  if (!Array.isArray(o.replies) || o.replies.length > MAX_REPLIES) return { ok: false, why: `it does not hold a list of at most ${MAX_REPLIES} replies` };
  const seen = new Set<string>();
  const replies: ReplyDraftItem[] = [];
  for (const raw of o.replies as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, why: 'a reply is not an object' };
    const r = raw as Record<string, unknown>;
    if (!exactKeys(r, ITEM_KEYS)) return { ok: false, why: 'a reply does not have exactly the fields of one' };
    if (typeof r.thread !== 'string' || !/^T[1-9][0-9]{0,3}$/.test(r.thread) || seen.has(r.thread)) return { ok: false, why: 'a reply names no thread, or one twice' };
    seen.add(r.thread);
    if (!(KINDS as readonly unknown[]).includes(r.kind)) return { ok: false, why: `${r.thread}: its kind is not one of ${KINDS.join(', ')}` };
    if (!posInt(r.root)) return { ok: false, why: `${r.thread}: it names no comment` };
    if (typeof r.hash !== 'string' || !/^[0-9a-f]{32}$/.test(r.hash)) return { ok: false, why: `${r.thread}: it does not say how its thread read` };
    if (!(REPLY_DID as readonly unknown[]).includes(r.did)) return { ok: false, why: `${r.thread}: what was done is not one of ${REPLY_DID.join(', ')}` };
    if (typeof r.waits !== 'boolean') return { ok: false, why: `${r.thread}: "waits" is not true or false` };
    if (!Array.isArray(r.files) || r.files.length > 200 || r.files.some((f) => typeof f !== 'string' || !f || f.length > 1000 || f.startsWith('/') || f.split('/').includes('..') || /[\0\r\n]/.test(f))) return { ok: false, why: `${r.thread}: its files are not paths inside the checkout` };
    if (typeof r.quote !== 'string' || r.quote.length > 1000 || /[\r\n`]/.test(r.quote)) return { ok: false, why: `${r.thread}: its quote is not one plain line` };
    if (typeof r.body !== 'string' || !r.body.trim() || r.body.length > MAX_REPLY_CHARS) return { ok: false, why: `${r.thread}: it has no text, or more than ${MAX_REPLY_CHARS} characters` };
    replies.push({ thread: r.thread, kind: r.kind as ReplyDraftItem['kind'], root: r.root, hash: r.hash, did: r.did as ReplyDid, waits: r.waits, files: r.files as string[], quote: r.quote, body: r.body });
  }
  return { ok: true, draft: { version: 1, investigation: o.investigation, host: o.host as string, owner: o.owner as string, repo: o.repo as string, number: o.number, headSha: o.headSha, replies } };
}

export type LoadedReplies = { ok: true; draft: RepliesDraft; file: string } | { ok: false; exit: 1 | 2; message: string };

/**
 * The draft of a finished round, when it may be sent: a plain file in the inbox with the draft's shape, for the
 * configured host and this round's pull request, and byte for byte what `investigate finish` wrote. `exit` 2: the
 * wrong round or host; 1: a draft that is not the checked one.
 */
export function loadRepliesDraft(inv: Investigation | null, id: string, host: GithubHost): LoadedReplies {
  const refuse = (exit: 1 | 2, message: string): { ok: false; exit: 1 | 2; message: string } => ({ ok: false, exit, message });
  const rf = inv?.kind === 'replies' ? inv.replies : undefined;
  if (!inv || !rf) return refuse(2, `${id} is not a round of replies. A round is started with: harness investigate start --replies <PR url>`);
  const finishLine = `harness investigate finish ${id}`;
  if (inv.status !== 'done' || !rf.draftHash) return refuse(1, `the round ${id} is not finished, so its replies are not checked. Finish it first: ${finishLine}`);
  const file = repliesDraftPath(id);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return refuse(1, `the draft of the round is not there (${file}). Write it afresh: ${finishLine}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) return refuse(1, `the draft of the round (${file}) is not a plain file. Write it afresh: ${finishLine}`);
  if (st.size > MAX_REPLIES_DRAFT_BYTES) return refuse(1, `the draft of the round is ${st.size} bytes; a replies draft is at most ${MAX_REPLIES_DRAFT_BYTES}`);
  let real: string;
  let inbox: string;
  try {
    real = fs.realpathSync.native(file);
    inbox = fs.realpathSync.native(inboxHome());
  } catch {
    return refuse(1, `the draft of the round is not in the inbox (${inboxHome()})`);
  }
  if (!real.startsWith(inbox + path.sep)) return refuse(1, `the draft of the round is not in the inbox (${inboxHome()})`);
  let text: string;
  try {
    text = fs.readFileSync(real, 'utf8');
  } catch {
    return refuse(1, `cannot read the draft of the round (${file})`);
  }
  if (sha256(text) !== rf.draftHash) {
    return refuse(1, `the draft was changed after \`harness investigate finish\` wrote it, so it is no longer the replies that were checked and read a second time. To change a reply, change the report and finish the round again (harness investigate check ${id}, harness investigate verify ${id} --run, ${finishLine})`);
  }
  if (hasHiddenUnicode(text)) return refuse(1, `the draft holds hidden characters (zero-width or direction controls); it is not sent. Take them out of the report and finish the round again: ${finishLine}`);
  const parsed = parseRepliesDraft(text);
  if (!parsed.ok) return refuse(1, `the draft of the round is not a replies draft: ${parsed.why}. Write it afresh: ${finishLine}`);
  const d = parsed.draft;
  if (d.investigation !== id || d.owner !== rf.owner || d.repo !== rf.repo || d.number !== rf.number || d.host !== rf.host) return refuse(1, `the draft is not the one of the round ${id}. Write it afresh: ${finishLine}`);
  if (d.host !== host.host) {
    return refuse(2, `the round is for a pull request on ${d.host.slice(0, 100)}, and this machine posts to GitHub at ${host.host} only (${host.enterprise ? 'github.baseUrl' : 'github.baseUrl is not set, which means github.com'}). The GitHub token is never sent to another host`);
  }
  return { ok: true, draft: d, file: real };
}

/**
 * Exactly what is posted for a reply: its words; under a review's text or a conversation comment, a quote of what it
 * answers first. The quote is another person's words, so it stands in a code span: nothing in it links, notifies or
 * renders (the draft's quote holds no backtick, so nothing ends the span early).
 */
export function postedBody(item: Pick<ReplyDraftItem, 'kind' | 'quote' | 'body'>): string {
  const body = item.body.trim();
  const quote = item.quote.replace(/`/g, "'").trim();
  return item.kind !== 'inline' && quote ? `> \`${quote}\`\n\n${body}` : body;
}

/** Lines of the replies that look like a credential (the scanner the Jira drafts and the report check use). */
export function repliesSecrets(d: RepliesDraft): Array<{ where: string; name: string }> {
  const out: Array<{ where: string; name: string }> = [];
  for (const r of d.replies) for (const s of secretLines(postedBody(r)).filter((x) => x.valueShaped)) out.push({ where: `the reply for ${r.thread}, line ${s.line}`, name: s.name });
  return out;
}

/** GitHub as it is at the send: the pull request's head, and its threads read the way the round read them. */
export interface Now {
  headSha: string;
  threads: PrThreads;
}

export type HoldCode = 'pushed' | 'behind' | 'thread' | 'resolved' | 'gone' | 'answered';

export type SendStep =
  | { item: ReplyDraftItem; action: 'post' }
  /** `found`: not on record yet; its words were found on the pull request (as the comment `id`), so an earlier send or the user posted it. */
  | { item: ReplyDraftItem; action: 'posted'; at: string; note?: string; found?: true; id?: number }
  | { item: ReplyDraftItem; action: 'hold'; why: string; next: string; code: HoldCode };

export type AsPullRequest = { ok: true } | { ok: false; code: 'no-commit' | 'no-file' | 'differs' | 'git'; file?: string };

/**
 * Whether the files a reply cites read in the pull request (its head `headNow`) as they read in the checkout. The
 * checkout must have that commit; git compares each file, so line endings a checkout converts do not count.
 */
export function asPullRequest(repo: string, headNow: string, files: string[]): AsPullRequest {
  // a path given to git is that path and no pattern
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1' };
  const git = (args: string[], timeoutMs: number): number | null => run('git', ['-c', 'core.quotepath=off', ...args], { cwd: repo, timeoutMs, env }).code;
  if (git(['cat-file', '-e', `${headNow}^{commit}`], 10_000) !== 0) return { ok: false, code: 'no-commit' };
  for (const file of files) {
    if (git(['cat-file', '-e', `${headNow}:${file}`], 10_000) !== 0) {
      // a file the change removed is gone in both: the pull request has the change
      if (!fs.existsSync(path.join(repo, file))) continue;
      return { ok: false, code: 'no-file', file };
    }
    const diff = git(['diff', '--quiet', headNow, '--', file], 30_000);
    if (diff === 1) return { ok: false, code: 'differs', file };
    if (diff !== 0) return { ok: false, code: 'git', file };
  }
  return { ok: true };
}

/** The same words, whatever the line ends and the runs of blanks (GitHub's copy of a comment is read back cleaned). */
const sameWords = (a: string, b: string): boolean => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/**
 * What happens to each reply of the draft at this send, in the draft's order. A reply goes out only when what it
 * cites reads in the pull request as in the checkout: one that speaks of a change waits until the pull request's
 * head moved and has it; once the head moved, every reply that cites a file is compared again.
 */
export function planSend(d: RepliesDraft, rf: RepliesFacts, now: Now, repo: string): SendStep[] {
  const byRoot = new Map(now.threads.threads.map((t) => [`${t.kind}:${t.id}`, t]));
  const again = `harness investigate start --replies ${rf.url}`;
  const moved = now.headSha !== d.headSha;
  const head = now.headSha.slice(0, 12);
  return d.replies.map((item): SendStep => {
    const hold = (code: HoldCode, why: string, next: string): SendStep => ({ item, action: 'hold', code, why, next });
    const was: PostedReply | undefined = rf.posted?.[item.thread];
    if (was) return { item, action: 'posted', at: was.at, ...(was.body !== sha256(postedBody(item)) ? { note: 'with other words than the draft has now; the thread is not answered twice' } : {}) };
    const t = byRoot.get(`${item.kind}:${item.root}`);
    if (!t) return hold('gone', 'its thread was not found on the pull request now (the comment was deleted, or it is among older answered threads that are no longer listed)', 'look at the pull request; post it by hand if it still belongs there');
    if (threadHash(t) !== item.hash) {
      // an earlier send whose answer got lost: the reply is the thread's last word already
      const last = t.comments[t.comments.length - 1];
      if (item.kind === 'inline' && last && last.mine && !last.cut && sameWords(last.body, postedBody(item))) return { item, action: 'posted', at: new Date().toISOString(), note: 'its words are in the thread already', found: true, id: last.id };
      return hold('thread', 'its thread reads differently than when the reply was drafted (a new comment, or an edited one)', `the reply may no longer fit: start a new round for what was added (${again})`);
    }
    if (now.threads.resolvedKnown && t.resolved) return hold('resolved', 'its thread is resolved on GitHub now', 'a resolved thread is left alone; open it again on GitHub if it should be answered after all');
    const afterPush = 'after the user pushed, run the same command again';
    // a reply that is not [changed] waits because it cites a file as it reads after the user's change
    const what = item.did === 'changed' ? 'the change it speaks of is not in the pull request yet' : 'it cites a file as it reads after your change, and that change is not in the pull request yet';
    if (item.waits && !moved) return hold('pushed', `${what} (its head is still the commit the round started with)`, afterPush);
    if (moved && (item.waits || item.files.length)) {
      const same = asPullRequest(repo, now.headSha, item.files);
      if (!same.ok) {
        if (same.code === 'no-commit') return hold(item.waits ? 'pushed' : 'behind', `the pull request's head is now ${head}, and the checkout does not have that commit (somebody else pushed, or the push came from another clone), so the harness cannot tell that ${item.files.length ? 'what the reply cites' : 'the change'} is in the pull request`, 'pull the branch into the checkout, then run the same command again');
        if (same.code === 'git') return hold(item.waits ? 'pushed' : 'behind', `git could not compare ${same.file} with the pull request's head (${head})`, 'run the same command again');
        if (item.waits) return hold('pushed', same.code === 'no-file' ? `${same.file} is not in the pull request yet (its head ${head} does not have the file)` : `${same.file} reads differently in the checkout than in the pull request (its head ${head}): the change is not pushed yet, or not all of it`, afterPush);
        return hold('behind', `${same.file} reads differently in the pull request now (its head ${head}) than in the checkout, so the line the reply cites may not be what the reviewer sees`, `bring the checkout and the pull request together (pull or push), then run the same command again; if the file changed, check the round again first (harness investigate check ${d.investigation})`);
      }
    }
    return { item, action: 'post' };
  });
}

const WRITE_HINT = ' (the token may read this repository but not write to it: a reply needs a token with write access to pull requests, classic scope `repo`, or fine-grained "Pull requests: read and write", authorised for the organisation; the user sets one in a terminal with `harness github token set`)';

/** Where a reply is posted. */
export function replyPath(d: Pick<RepliesDraft, 'owner' | 'repo' | 'number'>, item: Pick<ReplyDraftItem, 'kind' | 'root'>): string {
  const base = `/repos/${encodeURIComponent(d.owner)}/${encodeURIComponent(d.repo)}`;
  return item.kind === 'inline' ? `${base}/pulls/${d.number}/comments/${item.root}/replies` : `${base}/issues/${d.number}/comments`;
}

/** The one POST for one reply. */
export function postReply(host: GithubHost, token: string, d: RepliesDraft, item: ReplyDraftItem): Promise<{ ok: true; status: number; id?: number } | GithubFailure> {
  return githubPost(host, token, replyPath(d, item), { body: postedBody(item) }, `the reply for ${item.thread}`, { writeHint: WRITE_HINT }).then((r) => {
    if (!r.ok) return r;
    const id = (r.data as { id?: unknown } | null)?.id;
    return { ok: true as const, status: r.status, ...(posInt(id) ? { id } : {}) };
  });
}

/** A comment in the pull request's conversation, as the send needs it. */
export interface TalkComment {
  id: number;
  login: string;
  createdAt: string;
  body: string;
}

/** The conversation comments written or changed since `since` (the start of the round): what the send looks at before it posts into the conversation. */
export async function conversationSince(host: GithubHost, token: string, d: Pick<RepliesDraft, 'owner' | 'repo' | 'number'>, since: string): Promise<{ ok: true; comments: TalkComment[]; cut: boolean } | GithubFailure> {
  const q = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(since) ? `&since=${encodeURIComponent(since.slice(0, 19) + 'Z')}` : '';
  const list = await githubGetPaged(host, token, `/repos/${encodeURIComponent(d.owner)}/${encodeURIComponent(d.repo)}/issues/${d.number}/comments?per_page=100${q}`, 'the conversation comments');
  if (!list.ok) return list;
  const comments: TalkComment[] = [];
  for (const raw of list.items) {
    const c = (raw ?? {}) as { id?: unknown; body?: unknown; created_at?: unknown; user?: { login?: unknown } | null };
    if (!posInt(c.id)) continue;
    comments.push({ id: c.id, login: typeof c.user?.login === 'string' ? c.user.login : '', createdAt: typeof c.created_at === 'string' ? c.created_at : '', body: typeof c.body === 'string' ? c.body : '' });
  }
  return { ok: true, comments, cut: list.truncated };
}

/**
 * The replies that go into the conversation have no thread to be told by, so they are weighed against the
 * conversation itself:
 *
 *   - a comment with the reply's words (with or without the quoted line) is that reply: an earlier send whose answer
 *     got lost posted it, or the user did by hand. It counts as posted;
 *   - any other comment of the author's that this round did not post, written after the comment the reply answers,
 *     may be its answer (written by hand, or posted from another round): the reply is held.
 *
 * `ours` are the comments this round posted (the record's ids). `cut` says that GitHub had more comments than were
 * read: the newest are unseen then, so a reply that was not found is held and never posted on a guess.
 */
export function weighConversation(steps: SendStep[], comments: TalkComment[], o: { authors: string[]; ours: number[]; threads: PrThreads; cut?: boolean }): SendStep[] {
  const mine = new Set(o.authors.map((a) => a.trim().toLowerCase()).filter(Boolean));
  const accounted = new Set(o.ours);
  const isReply = (c: TalkComment, item: ReplyDraftItem): boolean => sameWords(c.body, postedBody(item)) || sameWords(c.body, item.body);
  const out = steps.map((s): SendStep => {
    if (s.action !== 'post' || s.item.kind === 'inline') return s;
    const same = comments.find((c) => !accounted.has(c.id) && isReply(c, s.item));
    if (!same) return s;
    accounted.add(same.id);
    return { item: s.item, action: 'posted', at: new Date().toISOString(), note: 'its words are on the pull request already', found: true, id: same.id };
  });
  // a comment with the words of any reply of this round is this round's, whatever the record says of it
  for (const c of comments) if (steps.some((s) => s.item.kind !== 'inline' && isReply(c, s.item))) accounted.add(c.id);
  if (o.cut) {
    return out.map((s): SendStep =>
      s.action !== 'post' || s.item.kind === 'inline'
        ? s
        : {
            item: s.item,
            action: 'hold',
            code: 'answered',
            why: `the conversation got more than ${comments.length} comments since this round started, more than the send reads, so it cannot tell whether this reply is there already`,
            next: 'look at the pull request; if the comment still needs this reply, post it by hand (replies.md has the text)',
          },
    );
  }
  const byHand = comments.filter((c) => mine.has(c.login.trim().toLowerCase()) && !accounted.has(c.id));
  if (!byHand.length) return out;
  const started = new Map(o.threads.threads.map((t) => [`${t.kind}:${t.id}`, t.startedAt]));
  return out.map((s): SendStep => {
    if (s.action !== 'post' || s.item.kind === 'inline') return s;
    const at = started.get(`${s.item.kind}:${s.item.root}`) ?? '';
    if (!byHand.some((c) => c.createdAt > at)) return s;
    return {
      item: s.item,
      action: 'hold',
      code: 'answered',
      why: 'the author wrote in the conversation after this comment, by hand or from another round, so it may be answered already (the text of a review and a conversation comment have no thread that would tell)',
      next: 'look at the pull request; if the comment still needs this reply, post it by hand (replies.md has the text)',
    };
  });
}

/** What `--dry-run` prints and what a send says first: each reply, where it goes, and what holds it. */
export function renderPlan(host: GithubHost, d: RepliesDraft, steps: SendStep[]): string[] {
  const L: string[] = [];
  for (const s of steps) {
    const i = s.item;
    const where = i.kind === 'inline' ? 'in its inline thread' : i.kind === 'review' ? 'in the conversation: it answers the text of a review' : 'in the conversation';
    if (s.action === 'posted') {
      L.push(`${i.thread}: posted already (${s.at.slice(0, 16).replace('T', ' ')} UTC)${s.note ? `, ${s.note}` : ''}.`);
      continue;
    }
    if (s.action === 'hold') {
      L.push(`${i.thread}: NOT posted now: ${s.why}. Next: ${s.next}.`);
      continue;
    }
    L.push(`${i.thread}: POST ${host.api}${replyPath(d, i)}   (${where})`);
    for (const l of postedBody(i).split('\n')) L.push(`    | ${l}`.trimEnd());
  }
  return L;
}
