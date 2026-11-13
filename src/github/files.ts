/**
 * The changed files of a pull request and the lines each one changes on the
 * head side (`GET /repos/{owner}/{repo}/pulls/{n}/files`, paged, through
 * src/github/api.ts). Used by `harness investigate start --pr`: a review
 * finding is an inline comment only on a line the pull request changed.
 *
 * The line ranges come from the unified diff GitHub sends as `patch`: every
 * `+` line of a hunk, numbered as in the head commit. A file without a patch
 * (binary, or a diff too large for GitHub to send) has no known ranges. The
 * added lines themselves are returned to the caller for one use (the
 * sensitive-class words) and are never kept, printed or logged.
 */
import { githubGetPaged, type GithubFailure, type GithubHost, type PrRef } from './api';
import { cleanLine } from './status';

export interface PrFile {
  /** Repository-relative path as GitHub names it (cleaned). */
  path: string;
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'other';
  /** `[from, to]` inclusive, head-side line numbers, in order, merged when they touch. */
  ranges: Array<[number, number]>;
  noPatch: boolean;
  /** The added lines (without the leading `+`), capped; data from GitHub, for classification only. */
  added: string[];
}

const MAX_ADDED_LINES = 4000;
const MAX_PATCH_CHARS = 2 * 1024 * 1024;

/** A path as it may be cited and posted: relative, forward slashes, no `..`, no control characters. */
export function safeRepoPath(p: string): boolean {
  return !!p && p.length <= 400 && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !/[\u0000-\u001f\u007f\\]/.test(p) && !p.split('/').some((s) => s === '..' || s === '');
}

/** The head-side ranges of added lines in a unified diff, and those lines. */
export function patchRanges(patch: string): { ranges: Array<[number, number]>; added: string[] } {
  const ranges: Array<[number, number]> = [];
  const added: string[] = [];
  let line = 0;
  let inHunk = false;
  for (const l of patch.slice(0, MAX_PATCH_CHARS).split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) {
      line = Number(h[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (l.startsWith('+')) {
      const last = ranges[ranges.length - 1];
      if (last && last[1] === line - 1) last[1] = line;
      else ranges.push([line, line]);
      if (added.length < MAX_ADDED_LINES) added.push(l.slice(1));
      line++;
    } else if (l.startsWith('-') || l.startsWith('\\')) {
      /* a removed line, or "\ No newline at end of file": no head-side line */
    } else line++;
  }
  return { ranges, added };
}

const STATUSES = new Set(['added', 'modified', 'removed', 'renamed']);

/** The changed files of a pull request (up to `maxPages` pages of 100; `truncated` says when GitHub had more). */
export async function readPrFiles(host: GithubHost, token: string, ref: PrRef, o: { maxPages?: number; timeoutMs?: number } = {}): Promise<{ ok: true; files: PrFile[]; truncated: boolean; skipped: number } | GithubFailure> {
  const r = await githubGetPaged(host, token, `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/pulls/${ref.number}/files?per_page=100`, 'the changed files', { maxPages: o.maxPages ?? 10, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) });
  if (!r.ok) return r;
  const files: PrFile[] = [];
  let skipped = 0;
  for (const raw of r.items) {
    const f = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const p = typeof f.filename === 'string' ? f.filename : '';
    // a name that is not a plain relative path is never cited or posted; it is counted, not shown
    if (!safeRepoPath(p) || cleanLine(p, 400) !== p) {
      skipped++;
      continue;
    }
    const status = typeof f.status === 'string' && STATUSES.has(f.status) ? (f.status as PrFile['status']) : 'other';
    const patch = typeof f.patch === 'string' ? f.patch : null;
    const parsed = patch !== null ? patchRanges(patch) : { ranges: [], added: [] };
    files.push({ path: p, status, ranges: parsed.ranges, noPatch: patch === null && status !== 'removed', added: parsed.added });
  }
  return { ok: true, files, truncated: r.truncated, skipped };
}
