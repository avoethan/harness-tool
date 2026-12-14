/**
 * The threads of a pull request: what its reviewers wrote, and which of it
 * still waits for an answer. Read-only (three paged GETs through ./api.ts,
 * and one query through GitHub's GraphQL API for which threads are resolved),
 * for `harness investigate start --replies` (src/investigate/replies.ts).
 *
 *   an inline thread         a review comment on a line of the diff and the answers under it
 *                            (GitHub links an answer to the first comment with `in_reply_to_id`)
 *   a review's own text      the body a reviewer wrote when submitting a review
 *   a conversation comment   a comment in the pull request's conversation
 *
 * A thread waits for an answer ("open") when its last word is not the pull
 * request author's: the last comment of an inline thread; a review's text or
 * a conversation comment written after the author's last conversation
 * comment. An inline thread that is resolved on GitHub does not wait,
 * whoever had the last word. GitHub's REST API does not say which threads
 * are resolved; its GraphQL API does, so that is asked once (a query, never a
 * mutation). When that read fails (a token that may not use GraphQL, a server
 * without it), the threads are told by their last word alone, and the
 * threads file says so. Comments by bots in the conversation, and a bot's
 * review text, never wait.
 *
 * Everything a person typed is cleaned as `harness github status` cleans it
 * (./status.ts) and printed inside the marked data block, every line of it
 * prefixed. The numbers (`T1`, `T2`, ...) are the harness's own.
 */
import { githubGetPaged, githubGraphqlRead, type GithubFailure, type GithubHost, type PrRef } from './api';
import { cleanBody, cleanLine, DATA_BEGIN, DATA_END, DATA_NOTE, type ReviewVerdict } from './status';

/** A comment to answer is read in full more often than a status line is: a longer cut than `github status` uses. */
export const THREAD_BODY_MAX = 2000;
const THREAD_PAGES = 10;
const MAX_COMMENTS_SHOWN = 10;
const MAX_ANSWERED_LISTED = 30;
const HUNK_LINES = 4;
export const EXCERPT_MAX = 300;

export type ThreadKind = 'inline' | 'review' | 'conversation';

export interface ThreadComment {
  /** GitHub's own number for the comment (used only to build its address). */
  id: number;
  /** From GitHub (cleaned). */
  author: string;
  /** Written by the pull request's author. */
  mine: boolean;
  /** GitHub marks the account as a bot. */
  bot: boolean;
  /** `2026-11-10 14:03`, or '' when GitHub sent no time. */
  at: string;
  /** From GitHub (cleaned, cut). */
  body: string;
  cut: number;
}

export interface PrThread {
  kind: ThreadKind;
  /** What the thread starts with: an inline thread's first comment, the review, or the conversation comment. */
  id: number;
  /** An inline thread: the file and the line it is on (from GitHub, cleaned). */
  path?: string;
  line?: number | null;
  /** An inline thread whose line has changed since (GitHub no longer places it in the diff). */
  outdated?: boolean;
  /** An inline thread on the old side of the diff (a line the pull request removes, as a rule): `line` is its number in the old file. */
  removed?: boolean;
  /** An inline thread: the last lines of the diff its first comment was written on (from GitHub, cleaned). */
  hunk?: string[];
  /** A review's text: the verdict it came with. */
  verdict?: ReviewVerdict;
  /** The commit the thread was written on (hex), when GitHub names one. */
  sha?: string;
  /** Oldest first; the last `MAX_COMMENTS_SHOWN` of a long thread. */
  comments: ThreadComment[];
  /** Older comments of the thread that are not in `comments`. */
  notShown: number;
  /** The last word is not the author's (for a review's text or a conversation comment: it was written after the author's last comment). */
  unanswered: boolean;
  /** An inline thread that is resolved on GitHub (only known when GitHub could be asked). */
  resolved?: boolean;
  /** It waits for an answer: the last word is not the author's, and the thread is not resolved. */
  open: boolean;
  /** Sort key: when the thread started (GitHub's time as sent). */
  startedAt: string;
}

export interface PrThreads {
  /** The threads listed, in the order they are numbered: every open one, and the newest answered ones. */
  threads: PrThread[];
  open: number;
  /** Answered threads, listed or not. */
  answered: number;
  /** Answered threads that are not in `threads`. */
  notListed: number;
  /** GitHub said which threads are resolved. False: the threads are told by their last word alone. */
  resolvedKnown: boolean;
  /** Threads that are resolved on GitHub and whose last word is a reviewer's: without the resolution they would wait. */
  resolved: number;
  /** With `resolvedKnown` false: why, in a few plain words of the harness's own. */
  resolvedWhy?: string;
  /** Hidden Unicode characters removed from the text. */
  hiddenRemoved: number;
  /** The harness's own notes: a list that was cut. */
  notes: string[];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0);
const iso = (v: unknown): string => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v) ? v : '');
const when = (v: unknown): string => (iso(v) ? `${iso(v).slice(0, 10)} ${iso(v).slice(11, 16)}` : '');
const hex = (v: unknown): string | undefined => (typeof v === 'string' && /^[0-9a-f]{40,64}$/.test(v) ? v : undefined);

const VERDICTS: Record<string, ReviewVerdict> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested', COMMENTED: 'commented', DISMISSED: 'dismissed' };

/** The thread number as the report writes it: `T1`, `T2`, ... */
export function threadName(index: number): string {
  return `T${index + 1}`;
}

/** The comment of a thread that an answer is for: the last one somebody other than the author wrote (else the last one). */
export function commentToAnswer(t: PrThread): ThreadComment {
  const others = t.comments.filter((c) => !c.mine);
  return others[others.length - 1] ?? t.comments[t.comments.length - 1];
}

/** Where a comment is on the pull request's page (the harness builds it from the address and GitHub's number). */
export function commentUrl(prUrl: string, kind: ThreadKind, id: number): string {
  return `${prUrl}#${kind === 'inline' ? `discussion_r${id}` : kind === 'review' ? `pullrequestreview-${id}` : `issuecomment-${id}`}`;
}

/**
 * Which review threads of a pull request are resolved. A constant document: what varies travels in the variables.
 * Only `isResolved` and the address of each thread's first comment are asked for; no text of anybody's.
 */
export const RESOLVED_QUERY =
  'query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{isResolved comments(first:1){nodes{id url}}}}}}}';

export interface ResolvedRead {
  /** By GitHub's number of the thread's first comment (the `discussion_r<number>` of its address). */
  byComment: Map<number, boolean>;
  /** By the first comment's node id (REST sends the same as `node_id`). */
  byNode: Map<string, boolean>;
  /** GitHub had more threads than were read. */
  truncated: boolean;
}

/** Ask GitHub which review threads are resolved: one query a page (100 threads), through the GraphQL API. A read; nothing is changed. */
export async function readResolvedThreads(host: GithubHost, token: string, ref: PrRef, o: { timeoutMs?: number } = {}): Promise<{ ok: true; read: ResolvedRead } | GithubFailure> {
  const read: ResolvedRead = { byComment: new Map(), byNode: new Map(), truncated: false };
  let after: string | null = null;
  for (let page = 0; page < THREAD_PAGES; page++) {
    const r = await githubGraphqlRead(host, token, RESOLVED_QUERY, { owner: ref.owner, name: ref.repo, number: ref.number, after }, 'which threads are resolved', o.timeoutMs ? { timeoutMs: o.timeoutMs } : {});
    if (!r.ok) return r;
    const rt = obj(obj(obj(obj(r.data).repository).pullRequest).reviewThreads);
    if (!Array.isArray(rt.nodes)) return { ok: false, kind: 'shape', status: r.status, message: 'GitHub answered which threads are resolved in a shape the harness does not know.' };
    for (const n of rt.nodes.map(obj)) {
      if (typeof n.isResolved !== 'boolean') continue;
      const list = obj(n.comments).nodes;
      const first = obj(Array.isArray(list) ? list[0] : null);
      const m = /#discussion_r(\d{1,15})$/.exec(str(first.url));
      if (m) read.byComment.set(Number(m[1]), n.isResolved);
      const node = str(first.id);
      if (node && node.length <= 200) read.byNode.set(node, n.isResolved);
    }
    const pi = obj(rt.pageInfo);
    const next = pi.hasNextPage === true && typeof pi.endCursor === 'string' && /^[\x21-\x7e]{1,400}$/.test(pi.endCursor) ? pi.endCursor : null;
    if (!next) return { ok: true, read };
    after = next;
  }
  read.truncated = true;
  return { ok: true, read };
}

/** Why GitHub could not be asked, in the harness's own few words (the answer's text is never repeated). */
function resolvedWhy(f: GithubFailure): string {
  if (f.kind === 'http') return `GitHub answered ${f.status}`;
  if (f.kind === 'network') return 'GitHub did not answer';
  if (f.kind === 'refused') return 'the request was not sent';
  if (f.kind === 'redirect') return 'GitHub answered with a redirect';
  return 'the answer could not be read';
}

/**
 * Read the threads of one pull request. `author` is the pull request author's login as GitHub sent it (more than one
 * when the user says the pull request is theirs under another account: a comment by any of them is the author's).
 * All three lists must be readable: a list that is missing would leave comments without an answer, and nobody would
 * see it. Which threads are resolved is asked as well; when that cannot be read, the threads are told by their last
 * word alone (`resolvedKnown` false).
 */
export async function readPrThreads(host: GithubHost, token: string, ref: PrRef, author: string | string[], o: { timeoutMs?: number } = {}): Promise<{ ok: true; read: PrThreads } | GithubFailure> {
  const repoPath = `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
  const opts = { ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), maxPages: THREAD_PAGES };
  const inline = await githubGetPaged(host, token, `${repoPath}/pulls/${ref.number}/comments?per_page=100`, 'the inline review comments', opts);
  if (!inline.ok) return inline;
  const reviews = await githubGetPaged(host, token, `${repoPath}/pulls/${ref.number}/reviews?per_page=100`, 'the reviews', opts);
  if (!reviews.ok) return reviews;
  const conv = await githubGetPaged(host, token, `${repoPath}/issues/${ref.number}/comments?per_page=100`, 'the conversation comments', opts);
  if (!conv.ok) return conv;
  // only an inline thread can be resolved: with none, there is nothing to ask
  const rs = inline.items.length ? await readResolvedThreads(host, token, ref, o) : ({ ok: true, read: { byComment: new Map<number, boolean>(), byNode: new Map<string, boolean>(), truncated: false } } as const);

  const c = { hidden: 0 };
  const notes: string[] = [];
  const me = new Set((Array.isArray(author) ? author : [author]).map((a) => a.trim().toLowerCase()).filter(Boolean));
  const isMe = (login: string): boolean => me.has(login.trim().toLowerCase());
  const comment = (r: Obj, at: unknown): ThreadComment => {
    const login = str(obj(r.user).login);
    const body = cleanBody(r.body, THREAD_BODY_MAX, c);
    return { id: num(r.id), author: cleanLine(login, 60, c) || '(unknown)', mine: isMe(login), bot: str(obj(r.user).type) === 'Bot' || /\[bot\]$/i.test(login), at: when(at), body: body.text, cut: body.cut };
  };
  const all: PrThread[] = [];

  // Inline threads: an answer names the thread's first comment.
  const roots = new Map<number, Obj[]>();
  for (const raw of inline.items.map(obj).sort((a, b) => iso(a.created_at).localeCompare(iso(b.created_at)))) {
    const id = num(raw.id);
    if (!id) continue;
    const root = num(raw.in_reply_to_id) || id;
    roots.set(root, [...(roots.get(root) ?? []), raw]);
  }
  for (const [root, list] of roots) {
    const first = list.find((r) => num(r.id) === root) ?? list[0];
    const comments = list.map((r) => comment(r, r.created_at));
    const outdated = (first.position === null && typeof first.original_position === 'number') || (first.line === null && typeof first.original_line === 'number');
    const line = typeof first.line === 'number' ? first.line : typeof first.original_line === 'number' ? first.original_line : null;
    const unanswered = !comments[comments.length - 1].mine;
    const resolved = rs.ok ? (rs.read.byComment.get(root) ?? rs.read.byNode.get(str(first.node_id)) ?? false) : false;
    const hunk = str(first.diff_hunk)
      .split('\n')
      .filter((l) => !l.startsWith('@@'))
      .slice(-HUNK_LINES)
      .map((l) => `${/^[+-]/.test(l) ? l[0] : ' '} ${cleanLine(l.slice(1), 160, c)}`.trimEnd())
      .filter((l) => l.trim());
    all.push({
      kind: 'inline',
      id: root,
      path: cleanLine(first.path, 200, c),
      line,
      outdated,
      ...(str(first.side) === 'LEFT' || (!str(first.side) && str(first.original_side) === 'LEFT') ? { removed: true } : {}),
      ...(hunk.length ? { hunk } : {}),
      ...(hex(first.original_commit_id) ? { sha: hex(first.original_commit_id) } : hex(first.commit_id) ? { sha: hex(first.commit_id) } : {}),
      comments: comments.slice(-MAX_COMMENTS_SHOWN),
      notShown: Math.max(0, comments.length - MAX_COMMENTS_SHOWN),
      unanswered,
      ...(resolved ? { resolved: true } : {}),
      open: unanswered && !resolved,
      startedAt: iso(first.created_at),
    });
  }

  // The conversation is flat: what came after the author's last word there still waits.
  const talk = conv.items.map(obj).sort((a, b) => iso(a.created_at).localeCompare(iso(b.created_at)));
  let lastMine = '';
  for (const r of talk) if (isMe(str(obj(r.user).login)) && iso(r.created_at) > lastMine) lastMine = iso(r.created_at);

  for (const r of reviews.items.map(obj).sort((a, b) => iso(a.submitted_at).localeCompare(iso(b.submitted_at)))) {
    const verdict = VERDICTS[str(r.state)];
    const id = num(r.id);
    // PENDING is a draft only its writer sees; a review without text of its own is only the frame of its inline comments
    if (!verdict || !id || !str(r.body).trim()) continue;
    const one = comment(r, r.submitted_at);
    if (one.mine || !one.body) continue;
    const waits = !one.bot && iso(r.submitted_at) > lastMine;
    all.push({ kind: 'review', id, verdict, ...(hex(r.commit_id) ? { sha: hex(r.commit_id) } : {}), comments: [one], notShown: 0, unanswered: waits, open: waits, startedAt: iso(r.submitted_at) });
  }
  for (const r of talk) {
    const id = num(r.id);
    const one = comment(r, r.created_at);
    if (!id || one.mine || !one.body) continue;
    const waits = !one.bot && iso(r.created_at) > lastMine;
    all.push({ kind: 'conversation', id, comments: [one], notShown: 0, unanswered: waits, open: waits, startedAt: iso(r.created_at) });
  }

  if (inline.truncated) notes.push(`More than ${inline.items.length} inline comments: the newest were not read. Read them on the pull request's page.`);
  if (reviews.truncated) notes.push(`More than ${reviews.items.length} reviews: the newest were not read.`);
  if (conv.truncated) notes.push(`More than ${conv.items.length} conversation comments: the newest were not read.`);
  if (rs.ok && rs.read.truncated) notes.push('The pull request has more review threads than GitHub was asked about: a resolved thread among the newest is listed by its last word.');

  const open = all.filter((t) => t.open);
  const answered = all.filter((t) => !t.open);
  // every open thread is listed; of the answered ones, the newest
  const keep = new Set([...open, ...[...answered].sort((a, b) => a.startedAt.localeCompare(b.startedAt)).slice(-MAX_ANSWERED_LISTED)]);
  const order: Record<ThreadKind, number> = { inline: 0, review: 1, conversation: 2 };
  const listed = all.filter((t) => keep.has(t)).sort((a, b) => order[a.kind] - order[b.kind] || a.startedAt.localeCompare(b.startedAt) || a.id - b.id);
  return {
    ok: true,
    read: {
      threads: listed,
      open: open.length,
      answered: answered.length,
      notListed: answered.length - (listed.length - open.length),
      resolvedKnown: rs.ok,
      resolved: all.filter((t) => t.resolved && t.unanswered).length,
      ...(rs.ok ? {} : { resolvedWhy: resolvedWhy(rs) }),
      hiddenRemoved: c.hidden,
      notes,
    },
  };
}

/** `inline comment on src/a.ts:42 (the line has changed since)`, `the text of a review (changes requested)`, `conversation comment`. */
export function threadWhere(t: Pick<PrThread, 'kind' | 'path' | 'line' | 'outdated' | 'verdict' | 'removed'>): string {
  if (t.kind === 'inline') return `inline comment on ${t.path || '(no path)'}${t.line ? `:${t.line}` : ''}${t.removed ? ' (on the old side of the diff: the number is the old file\'s)' : ''}${t.outdated ? ' (the line has changed since)' : ''}`;
  if (t.kind === 'review') return `the text of a review${t.verdict ? ` (${t.verdict})` : ''}`;
  return 'conversation comment';
}

/** Nothing in the thread was written by a person. */
export function botOnly(t: Pick<PrThread, 'comments'>): boolean {
  return t.comments.length > 0 && t.comments.every((c) => c.bot);
}

/**
 * The threads as the marked data block: the harness's own numbers and words in front, what people wrote under them,
 * every line prefixed so that nothing in it can read as the end marker or as a line of the harness.
 */
export function threadsBlock(read: PrThreads, names?: string[]): string[] {
  const data: string[] = [];
  read.threads.forEach((t, i) => {
    if (i) data.push('');
    data.push(`${names?.[i] ?? threadName(i)}  ${threadWhere(t)}  ${t.open ? '(needs an entry)' : botOnly(t) ? '(written by a bot: no entry needed)' : t.resolved && t.unanswered ? '(resolved on GitHub: no entry needed)' : '(answered: the last word is the author\'s, or it was written before the author\'s last comment)'}`);
    if (t.hunk?.length) {
      data.push('  The code it was written on:');
      for (const l of t.hunk) data.push(`    ${l}`);
    }
    if (t.notShown) data.push(`  (${t.notShown} older comment${t.notShown === 1 ? '' : 's'} of this thread not shown)`);
    for (const k of t.comments) {
      data.push(`  ${k.author}${k.mine ? ' (the author)' : k.bot ? ' (a bot)' : ''}${k.at ? `, ${k.at}` : ''}:`);
      for (const l of k.body.split('\n')) data.push(`    > ${l}`.trimEnd());
      if (k.cut) data.push(`    > (cut here: ${k.cut} more characters)`);
    }
  });
  return [DATA_NOTE, DATA_BEGIN, ...data.map((l) => (l ? `| ${l}` : '|')), DATA_END];
}

/** The first words of a comment, on one line (for the reply file, above the reply that answers it). */
export function excerptOf(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length > EXCERPT_MAX ? `${flat.slice(0, EXCERPT_MAX - 3).trimEnd()}...` : flat;
}
