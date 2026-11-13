/**
 * Review comments as a signal (D10, WS4; C-6). The pull request a ticket
 * became is recorded beside the ticket's run (`pr.json`, by `harness pr
 * open`, `harness task link --pr <url>` or `harness jira comment --pr`); the
 * learning cycle fetches the review comments of those repositories once a
 * cycle (`harness reviews fetch`'s reader, read-only) and turns each comment
 * on a linked pull request into one `correction` event:
 *
 *   { event: 'correction', ts: <the comment's time>, repo, class,
 *     ids: { source: 'review', pr: '<n>', ticket: sha256(<task id>) } }
 *
 * Only comments on a pull request a run folder names (keyed by host, owner,
 * repository and number from its URL), and not older than that link minus a
 * day, count; only a comment one of the hook's class rules matches becomes
 * an event (never class `other`, S5); approvals and one-word notes are
 * skipped. The event carries no top-level `task` (a late event would stretch
 * the ticket's wall time in the report) and nothing of the comment: the body
 * is read, classified and dropped. A cursor (~/.harness/learn/review-
 * signals.json, the comment's dedupe hash) makes each comment an event once.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PrRecord } from '../pr/open';
import { unattendedOption, type Question } from '../intake/ambiguity';
import { readJsonOr, writeJson } from '../lib/fsx';
import { sha256 } from '../lib/hash';
import { instrumentAt } from '../lib/log';
import { harnessHome, runsDir } from '../lib/paths';
import { classifyCorrection, type CorrectionClass } from '../hooks/capture';
import { fetchReviewComments, localRepoFor, saveReviews, toStored, type ReviewFile, type StoredComment } from '../commands/reviews';
import { configuredGithubHost, GITHUB_COM } from '../github/api';
import { resolveGithubToken, type TokenRunner } from '../github/token';

const MAX_SEEN = 5000;
const PR_URL_RE = /^https:\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/;

export interface PrLink {
  /** `<host>/<owner>/<repo>/<number>`, lower case. */
  key: string;
  host: string;
  /** `owner/repo` as the URL spells it. */
  slug: string;
  number: number;
  /** The run folder's repo id and task id. */
  repoId: string;
  task: string;
  at: string;
}

/** Host, owner, repository and number of a pull request address, or null. */
export function parsePrUrl(url: string): { host: string; owner: string; repo: string; number: number } | null {
  const m = PR_URL_RE.exec(String(url ?? ''));
  return m ? { host: m[1].toLowerCase(), owner: m[2], repo: m[3], number: Number(m[4]) } : null;
}

/** Every pull request a run folder names, by `<host>/<owner>/<repo>/<number>` (records without a number are skipped). */
export function prIndex(dir = runsDir()): Map<string, PrLink> {
  const out = new Map<string, PrLink>();
  const subdirs = (p: string) => {
    try {
      return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
  };
  for (const repoId of subdirs(dir).sort()) {
    for (const task of subdirs(path.join(dir, repoId)).sort()) {
      const rec = readJsonOr<PrRecord | null>(path.join(dir, repoId, task, 'pr.json'), null);
      const u = rec && typeof rec.url === 'string' ? parsePrUrl(rec.url) : null;
      if (!rec || !u || !u.number) continue;
      const key = `${u.host}/${u.owner}/${u.repo}/${u.number}`.toLowerCase();
      const prev = out.get(key);
      if (prev && prev.at <= (rec.at ?? '')) continue; // the first link of a pull request names its ticket
      out.set(key, { key, host: u.host, slug: `${u.owner}/${u.repo}`, number: u.number, repoId, task, at: typeof rec.at === 'string' ? rec.at : '' });
    }
  }
  return out;
}

/** The correction class of a review comment, or null (approvals, short notes, nothing a rule names: S5). */
export function classifyReviewComment(body: string): CorrectionClass | null {
  const head = String(body ?? '').split(/\r?\n/).slice(0, 6).join('\n').slice(0, 600).trim();
  if (head.length < 12) return null;
  if (/^(lgtm|looks good|nice|thanks|thank you|\+1|approved|ship it)\b/i.test(head)) return null;
  return classifyCorrection(head, { steering: false });
}

export interface FetchOutcome {
  repos: number;
  fetched: number;
  lines: string[];
}

/**
 * Fetch the review comments of every repository a linked pull request
 * belongs to, on the configured GitHub host (`github.baseUrl` of the machine
 * config; unset: github.com), read-only, through `harness reviews fetch`'s
 * reader and file. No token is one line, never an error; a pull request on
 * any other host is named in one line and never asked.
 */
export async function fetchLinkedReviews(index: Map<string, PrLink>, o: { maxPages?: number; env?: NodeJS.ProcessEnv; gh?: TokenRunner } = {}): Promise<FetchOutcome> {
  const out: FetchOutcome = { repos: 0, fetched: 0, lines: [] };
  const hostR = configuredGithubHost();
  if (!hostR.ok) {
    out.lines.push('Reviews: github.baseUrl in the config is not a valid address, so review comments were not fetched (the user fixes it with harness config set github.baseUrl)');
    return out;
  }
  const host = hostR.host;
  const slugs = [...new Set([...index.values()].filter((l) => l.host === host.host).map((l) => l.slug))].sort();
  // Another host is never asked: say so once per host instead of skipping it silently.
  const elsewhere = new Map<string, number>();
  for (const l of index.values()) if (l.host !== host.host) elsewhere.set(l.host, (elsewhere.get(l.host) ?? 0) + 1);
  for (const [h, n] of [...elsewhere].sort()) out.lines.push(`Reviews: ${n} linked pull request${n === 1 ? '' : 's'} on ${h} not read; review comments are read from ${host.host} only`);
  if (!slugs.length) return out;
  const tok = resolveGithubToken(host, o.env, { gh: o.gh });
  if (!tok) {
    out.lines.push(host.enterprise ? `Reviews: no GitHub token for ${host.host} (the user runs harness github token set), so review comments were not fetched` : 'Reviews: no GitHub token (GITHUB_TOKEN, GH_TOKEN or gh auth login), so review comments were not fetched');
    return out;
  }
  for (const slug of slugs) {
    const res = await fetchReviewComments(slug, tok.token, o.maxPages ?? 3, 30000, host);
    if (!res.ok) {
      out.lines.push(`Reviews: ${slug} not fetched (${res.status ? `GitHub answered ${res.status}` : res.message})`);
      continue;
    }
    const stored = res.comments.map(toStored).filter((x): x is StoredComment => !!x);
    const local = localRepoFor(slug);
    saveReviews(local.id, slug, 'github-api', stored, ['fetched by harness learn cycle for a linked pull request'], host);
    out.repos++;
    out.fetched += stored.length;
    out.lines.push(`Reviews: fetched ${stored.length} comment(s) for ${slug}`);
  }
  return out;
}

interface Cursor {
  version: 1;
  updatedAt: string;
  seen: Record<string, string[]>;
}

export function cursorPath(): string {
  return path.join(harnessHome(), 'learn', 'review-signals.json');
}

export interface SignalOutcome {
  emitted: number;
  /** Comments on a linked pull request that are not a correction (no class, an approval, older than the link). */
  skipped: number;
  /** Review files read. */
  files: number;
  byClass: Record<string, number>;
}

/**
 * Turn the stored review comments on linked pull requests into `correction`
 * events, each once. A comment on a pull request no run folder names stays
 * unread (it may be linked later).
 */
export function emitReviewSignals(o: { now?: Date; index?: Map<string, PrLink>; reviewsDir?: string } = {}): SignalOutcome {
  const now = o.now ?? new Date();
  const index = o.index ?? prIndex();
  const dir = o.reviewsDir ?? path.join(harnessHome(), 'reviews');
  const cursor = readJsonOr<Cursor | null>(cursorPath(), null) ?? { version: 1, updatedAt: '', seen: {} };
  const out: SignalOutcome = { emitted: 0, skipped: 0, files: 0, byClass: {} };
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    const file = readJsonOr<ReviewFile | null>(path.join(dir, name), null);
    if (!file || file.version !== 1 || !Array.isArray(file.comments) || typeof file.repo !== 'string') continue;
    out.files++;
    const id = name.slice(0, -'.json'.length);
    const seen = new Set(cursor.seen[id] ?? []);
    const slug = file.repo.toLowerCase();
    // the host the file was read from (written down only when it is not github.com)
    const host = typeof file.host === 'string' && file.host ? file.host.toLowerCase() : GITHUB_COM.host;
    for (const c of file.comments) {
      if (!c || !c.pr || typeof c.body !== 'string') continue;
      const link = index.get(`${host}/${slug}/${c.pr}`);
      if (!link) continue;
      const key = sha256(`${c.pr}\n${c.body}`);
      if (seen.has(key)) continue;
      seen.add(key);
      // every comment on the ticket's pull request counts, however long before the link it was written
      // (the agent often gets the address after the first review); the hash keeps each one once
      const t = Date.parse(c.createdAt ?? '');
      const cls = classifyReviewComment(c.body);
      if (!cls) {
        out.skipped++;
        continue;
      }
      const ts = Number.isFinite(t) && t <= now.getTime() ? new Date(t).toISOString() : now.toISOString();
      instrumentAt({ event: 'correction', repo: link.repoId, class: cls, ids: { source: 'review', pr: String(link.number), ticket: sha256(link.task) } }, ts);
      out.emitted++;
      out.byClass[cls] = (out.byClass[cls] ?? 0) + 1;
    }
    cursor.seen[id] = [...seen].slice(-MAX_SEEN);
  }
  cursor.updatedAt = now.toISOString();
  writeJson(cursorPath(), cursor);
  return out;
}

/**
 * The correction for an overturned unattended assumption: the question was
 * answered for the user with the option an unattended intake takes (the
 * recommended one, unless that is a non-answer such as "I will list them"),
 * and the user's answer is another one. Emits the event and returns true;
 * false otherwise.
 */
export function overturnedAssumption(briefId: string, q: Pick<Question, 'unattended' | 'options' | 'recommended'>, recorded: string): boolean {
  if (!q.unattended) return false;
  const norm = (x: string) => x.replace(/\s+/g, ' ').trim().toLowerCase();
  if (norm(recorded) === norm(unattendedOption(q) ?? '')) return false;
  instrumentAt({ event: 'correction', class: 'assumption', ids: { source: 'intake', ticket: sha256(briefId), brief: briefId } }, new Date().toISOString());
  return true;
}
