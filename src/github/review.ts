/**
 * `harness github review send`: the one thing the harness posts to GitHub in
 * the team setting, a peer review the user approved. See src/github/README.md.
 *
 * What is posted is a draft `harness investigate finish` wrote from a report
 * that passed the review check (`review.draft.json` in the investigation's
 * inbox folder). The draft is in a folder an agent can write, so the send
 * does not trust it:
 *
 *   - it is a plain file (not a link), at most 256 KiB, inside the inbox, with exactly the
 *     draft's shape;
 *   - its host is the configured GitHub host, and nothing else is ever called;
 *   - it is byte for byte the draft that `investigate finish` wrote: the finished review's
 *     record (under the harness home, where an agent cannot write) keeps its hash;
 *   - nothing in its body or its comments looks like a credential;
 *   - the pull request is still open and its head is still the commit that was reviewed.
 *
 * Then ONE request: `POST /repos/{owner}/{repo}/pulls/{n}/reviews` with the
 * commit, the body, the event and the comments on changed lines. The verdict
 * is the sender's: `comment` may be sent by an agent after the user approved
 * the prompt; `approve` and `request-changes` are the user's own to run (the
 * guard denies them to agents). A review never authorizes merging.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sha256 } from '../lib/hash';
import { inboxHome } from '../lib/paths';
import { isSecretPath } from '../lib/redact';
import { hasHiddenUnicode } from '../lib/unicode';
import { secretLines } from '../jira/compose';
import { loadInvestigation, reviewId } from '../investigate/store';
import { githubGet, githubPost, validRepoPart, type GithubFailure, type GithubHost } from './api';
import { safeRepoPath } from './files';

export const MAX_DRAFT_BYTES = 256 * 1024;
export const MAX_REVIEW_BODY_CHARS = 60000;
export const MAX_REVIEW_COMMENTS = 300;

/** The verdicts of `--verdict`, and the event GitHub knows each by. */
export const SEND_VERDICTS = ['comment', 'approve', 'request-changes'] as const;
export type SendVerdict = (typeof SEND_VERDICTS)[number];
const EVENT: Record<SendVerdict, 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'> = { comment: 'COMMENT', approve: 'APPROVE', 'request-changes': 'REQUEST_CHANGES' };
const CLASSES = ['correctness', 'criteria', 'standards'];

export interface ReviewDraftComment {
  path: string;
  line: number;
  body: string;
  klass: 'correctness' | 'criteria' | 'standards';
  /** True: about code the pull request does not change. It is in the review body already and is never posted on a line. */
  preExisting: boolean;
}

/** `review.draft.json`, as `harness investigate finish` writes it. */
export interface ReviewDraft {
  host: string;
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  /** What the report proposes; the sender's `--verdict` decides. */
  proposedVerdict: SendVerdict;
  body: string;
  comments: ReviewDraftComment[];
  /** Who read the findings a second time (the investigation's reader label). */
  checkedBy: string;
  quick: boolean;
}

const DRAFT_KEYS = ['host', 'owner', 'repo', 'number', 'headSha', 'proposedVerdict', 'body', 'comments', 'checkedBy', 'quick'];
const COMMENT_KEYS = ['path', 'line', 'body', 'klass', 'preExisting'];

function exactKeys(o: Record<string, unknown>, keys: string[]): boolean {
  const have = Object.keys(o);
  return have.length === keys.length && keys.every((k) => have.includes(k));
}

/** A draft of exactly the shape `investigate finish` writes, or why it is not one. */
export function parseDraft(text: string): { ok: true; draft: ReviewDraft } | { ok: false; why: string } {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return { ok: false, why: 'it is not valid JSON' };
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, why: 'it is not a JSON object' };
  const o = j as Record<string, unknown>;
  if (!exactKeys(o, DRAFT_KEYS)) return { ok: false, why: `its fields are not exactly: ${DRAFT_KEYS.join(', ')}` };
  const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
  if (!str(o.host, 255) || !/^[a-z0-9.-]+(:\d{1,5})?$/.test(o.host)) return { ok: false, why: '"host" is not a host name' };
  if (!str(o.owner, 100) || !validRepoPart(o.owner) || !str(o.repo, 100) || !validRepoPart(o.repo)) return { ok: false, why: '"owner" and "repo" must name a repository' };
  if (typeof o.number !== 'number' || !Number.isInteger(o.number) || o.number < 1 || o.number > 999_999_999) return { ok: false, why: '"number" is not a pull request number' };
  if (!str(o.headSha, 64) || !/^[0-9a-f]{40,64}$/.test(o.headSha)) return { ok: false, why: '"headSha" is not a commit id' };
  if (!(SEND_VERDICTS as readonly unknown[]).includes(o.proposedVerdict)) return { ok: false, why: `"proposedVerdict" is not one of ${SEND_VERDICTS.join(', ')}` };
  if (!str(o.body, MAX_REVIEW_BODY_CHARS) || !o.body.trim()) return { ok: false, why: `"body" must be text of at most ${MAX_REVIEW_BODY_CHARS} characters` };
  if (!str(o.checkedBy, 200)) return { ok: false, why: '"checkedBy" is missing' };
  if (typeof o.quick !== 'boolean') return { ok: false, why: '"quick" must be true or false' };
  if (!Array.isArray(o.comments) || o.comments.length > MAX_REVIEW_COMMENTS) return { ok: false, why: `"comments" must be a list of at most ${MAX_REVIEW_COMMENTS}` };
  const comments: ReviewDraftComment[] = [];
  for (let i = 0; i < o.comments.length; i++) {
    const c = o.comments[i] as Record<string, unknown> | null;
    const at = `comment ${i + 1}`;
    if (!c || typeof c !== 'object' || Array.isArray(c) || !exactKeys(c, COMMENT_KEYS)) return { ok: false, why: `${at}: its fields are not exactly: ${COMMENT_KEYS.join(', ')}` };
    if (!str(c.path, 400) || !safeRepoPath(c.path)) return { ok: false, why: `${at}: "path" is not a path inside the repository` };
    if (typeof c.line !== 'number' || !Number.isInteger(c.line) || c.line < 1 || c.line > 9_999_999) return { ok: false, why: `${at}: "line" is not a line number` };
    if (!str(c.body, MAX_REVIEW_BODY_CHARS) || !c.body.trim()) return { ok: false, why: `${at}: "body" is empty or too long` };
    if (typeof c.klass !== 'string' || !CLASSES.includes(c.klass)) return { ok: false, why: `${at}: "klass" is not one of ${CLASSES.join(', ')}` };
    if (typeof c.preExisting !== 'boolean') return { ok: false, why: `${at}: "preExisting" must be true or false` };
    comments.push({ path: c.path, line: c.line, body: c.body, klass: c.klass as ReviewDraftComment['klass'], preExisting: c.preExisting });
  }
  return { ok: true, draft: { host: o.host, owner: o.owner, repo: o.repo, number: o.number, headSha: o.headSha, proposedVerdict: o.proposedVerdict as SendVerdict, body: o.body, comments, checkedBy: o.checkedBy, quick: o.quick } };
}

export interface LoadedDraft {
  ok: true;
  draft: ReviewDraft;
  /** The real path of the file. */
  file: string;
  /** The id of the review the draft belongs to. */
  investigation: string;
}

/**
 * Read `--draft <file>` and decide whether it may be sent: a plain file in
 * the inbox, the draft's shape, the configured host, and byte for byte what
 * `investigate finish` wrote for a finished review. `exit` 2: the wrong file
 * or the wrong host; 1: a draft that is not the checked one.
 */
export function loadDraft(file: string, host: GithubHost): LoadedDraft | { ok: false; exit: 1 | 2; message: string } {
  const refuse = (exit: 1 | 2, message: string): { ok: false; exit: 1 | 2; message: string } => ({ ok: false, exit, message });
  const abs = path.resolve(file);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return refuse(2, `cannot read --draft ${file}. It is the review.draft.json that \`harness investigate finish\` wrote; that command prints its path`);
  }
  if (st.isSymbolicLink()) return refuse(2, `--draft ${file} is a symbolic link; pass the plain file \`harness investigate finish\` wrote`);
  if (!st.isFile()) return refuse(2, `--draft ${file} is not a file`);
  if (st.size > MAX_DRAFT_BYTES) return refuse(2, `--draft ${file} is ${st.size} bytes; a review draft is at most ${MAX_DRAFT_BYTES}`);
  let real: string;
  let inbox: string;
  try {
    real = fs.realpathSync.native(abs);
    inbox = fs.realpathSync.native(inboxHome());
  } catch {
    return refuse(2, `--draft ${file} is not in the inbox (${inboxHome()}); only a draft that \`harness investigate finish\` wrote there is sent`);
  }
  if (!real.startsWith(inbox + path.sep)) return refuse(2, `--draft ${file} is not in the inbox (${inboxHome()}); only a draft that \`harness investigate finish\` wrote there is sent`);
  if (isSecretPath(real)) return refuse(2, `--draft ${file} is a secret file by its name; it is not read`);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(real);
  } catch {
    return refuse(2, `cannot read --draft ${file}`);
  }
  const text = bytes.toString('utf8');
  if (hasHiddenUnicode(text)) return refuse(1, 'the draft holds hidden characters (zero-width or direction controls); it is not sent. Run `harness investigate finish` again to write it afresh');
  const parsed = parseDraft(text);
  if (!parsed.ok) return refuse(1, `--draft ${file} is not a review draft: ${parsed.why}. Only the file \`harness investigate finish\` wrote is sent; do not write or edit one by hand`);
  const d = parsed.draft;
  if (d.host !== host.host) {
    return refuse(2, `the draft is for a pull request on ${d.host.slice(0, 100)}, and this machine posts to GitHub at ${host.host} only (${host.enterprise ? 'github.baseUrl' : 'github.baseUrl is not set, which means github.com'}). The GitHub token is never sent to another host`);
  }
  // The draft must be the one a finished review wrote: its hash is kept where an agent cannot write.
  const { id } = reviewId(d.host, d.owner, d.repo, d.number, d.headSha);
  const inv = loadInvestigation(id);
  const again = `harness investigate start --pr ${host.web}/${d.owner}/${d.repo}/pull/${d.number}`;
  if (!inv || inv.kind !== 'review' || !inv.review) return refuse(1, `no finished review stands behind this draft (${d.owner}/${d.repo}#${d.number} at ${d.headSha.slice(0, 12)}). Review the pull request first: ${again}`);
  if (inv.status !== 'done' || !inv.review.draftHash) return refuse(1, `the review ${id} is not finished, so its draft is not checked. Finish it first: harness investigate finish ${id}`);
  if (inv.review.draftHash !== sha256(text)) {
    return refuse(1, `the draft was changed after \`harness investigate finish\` wrote it, so it is no longer the review that was checked. To change the review, change the report and finish it again: ${again} (then harness investigate check, harness investigate finish)`);
  }
  if (inv.review.sent) {
    return refuse(1, `this review was already sent (${inv.review.sent.at.slice(0, 16).replace('T', ' ')} UTC, as ${inv.review.sent.verdict}); sending it again would post every comment twice. For another verdict, use the pull request's page; for a new review, start again: ${again}`);
  }
  return { ok: true, draft: d, file: real, investigation: id };
}

/** The line the harness adds under every review it posts. */
export const AI_LINE = '_This review was drafted with an AI assistant and checked by the sender before posting._';
export const QUICK_LINE = '_Quick review: the diff and the acceptance criteria only; the tests were not run._';

export interface ReviewPayload {
  commit_id: string;
  body: string;
  event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
  comments: Array<{ path: string; line: number; side: 'RIGHT'; body: string }>;
}

/** Exactly what is posted: the commit, the body with its closing lines, the event, and the comments on changed lines. */
export function reviewPayload(d: ReviewDraft, verdict: SendVerdict): ReviewPayload {
  const tail = [...(d.quick ? [QUICK_LINE] : []), AI_LINE];
  return {
    commit_id: d.headSha,
    body: `${d.body.trim()}\n\n${tail.join('\n')}`,
    event: EVENT[verdict],
    comments: d.comments.filter((c) => !c.preExisting).map((c) => ({ path: c.path, line: c.line, side: 'RIGHT' as const, body: c.body })),
  };
}

/** Lines of the payload that look like a credential (the scanner the Jira drafts and the report check use). */
export function payloadSecrets(p: ReviewPayload): Array<{ where: string; name: string }> {
  const out: Array<{ where: string; name: string }> = [];
  for (const s of secretLines(p.body).filter((x) => x.valueShaped)) out.push({ where: `the review body, line ${s.line}`, name: s.name });
  p.comments.forEach((c, i) => {
    for (const s of secretLines(c.body).filter((x) => x.valueShaped)) out.push({ where: `comment ${i + 1} (${c.path}:${c.line})`, name: s.name });
  });
  return out;
}

const WRITE_HINT = ' (the token may read this repository but not write to it: a review needs a token with write access to pull requests, classic scope `repo`, or fine-grained "Pull requests: read and write", authorised for the organisation; the user sets one in a terminal with `harness github token set`)';

/** The pull request is open and its head is still the reviewed commit; else why the review is not sent. */
export async function checkStillCurrent(host: GithubHost, token: string, d: ReviewDraft): Promise<{ ok: true } | { ok: false; exit: 1; message: string; status: number }> {
  const what = `pull request #${d.number}`;
  const r = await githubGet(host, token, `/repos/${encodeURIComponent(d.owner)}/${encodeURIComponent(d.repo)}/pulls/${d.number}`, what);
  if (!r.ok) return { ok: false, exit: 1, message: r.message, status: r.status };
  const p = (r.data && typeof r.data === 'object' ? r.data : {}) as { state?: unknown; merged?: unknown; merged_at?: unknown; head?: { sha?: unknown } };
  const again = `harness investigate start --pr ${host.web}/${d.owner}/${d.repo}/pull/${d.number}`;
  if (p.merged === true || (typeof p.merged_at === 'string' && p.merged_at)) return { ok: false, exit: 1, status: 200, message: 'the pull request is merged; a review is not sent to a merged pull request. Nothing was posted' };
  if (p.state !== 'open') return { ok: false, exit: 1, status: 200, message: 'the pull request is closed; a review is not sent to a closed pull request. Nothing was posted' };
  if (p.head?.sha !== d.headSha) return { ok: false, exit: 1, status: 200, message: `the pull request changed since the review (its head is no longer ${d.headSha.slice(0, 12)}); review the new head: ${again}. Nothing was posted` };
  return { ok: true };
}

/** The one POST. */
export function postReview(host: GithubHost, token: string, d: ReviewDraft, payload: ReviewPayload): Promise<{ ok: true; status: number } | GithubFailure> {
  return githubPost(host, token, `/repos/${encodeURIComponent(d.owner)}/${encodeURIComponent(d.repo)}/pulls/${d.number}/reviews`, payload, 'the review', { writeHint: WRITE_HINT }).then((r) => {
    if (r.ok) return { ok: true as const, status: r.status };
    if (r.status === 422) return { ...r, message: `GitHub did not accept the review (422). The usual reasons: a comment on a line that is no longer in the diff, or a verdict GitHub does not allow here (nobody can approve or request changes on their own pull request). Nothing was posted. Review the new head, or send it as a comment.` };
    return r;
  });
}

/** What `--dry-run` prints and what a send confirms: the payload, in plain text. */
export function renderPayload(host: GithubHost, d: ReviewDraft, verdict: SendVerdict, p: ReviewPayload): string[] {
  const L: string[] = [];
  L.push(`POST ${host.api}/repos/${d.owner}/${d.repo}/pulls/${d.number}/reviews`);
  L.push(`  commit_id: ${p.commit_id}`);
  L.push(`  event:     ${p.event}   (--verdict ${verdict}; the report proposed: ${d.proposedVerdict})`);
  L.push(`  second reading of the findings: ${d.checkedBy}`);
  L.push('  body:');
  for (const l of p.body.split('\n')) L.push(`    | ${l}`.trimEnd());
  L.push(`  comments on changed lines: ${p.comments.length}`);
  p.comments.forEach((c, i) => {
    L.push(`    ${i + 1}. ${c.path}:${c.line} (side RIGHT)`);
    for (const l of c.body.split('\n')) L.push(`       | ${l}`.trimEnd());
  });
  const pre = d.comments.filter((c) => c.preExisting).length;
  if (pre) L.push(`  pre-existing findings: ${pre} (in the body above, not posted on a line)`);
  return L;
}
