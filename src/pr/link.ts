/**
 * `harness task link --pr <url> [--task <id>] [--repo <path>]` (D10, WS4;
 * C-7): record the pull request the user opened for a ticket in the
 * ticket's run folder (`~/.harness/runs/<repo>/<task>/pr.json`, source
 * `task link`), so the learning cycle counts its review comments for that
 * ticket. Agent-runnable in both settings: it writes only under the harness
 * home and never calls GitHub.
 *
 * The ticket: `--task` (a brief), else the repository's current task when it
 * has a write-up and no pull request yet, else the one task of the
 * repository that has a write-up and no pull request; otherwise it stops and
 * names the candidates (by the time the user opens the pull request, the
 * agent may be on the next ticket). Without `--task`, an address already
 * linked to a ticket says so and writes nothing. A record naming another
 * pull request, or the same number at another address, is never replaced.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readJsonOr, writeJson } from '../lib/fsx';
import { repoIdFor } from '../lib/config';
import { nearestRepoRoot } from '../lib/git';
import { runsDir } from '../lib/paths';
import { instrument } from '../lib/log';
import { getCurrentTask, loadBrief, runDir, validId } from '../intake/brief';
import { mainWorktreeRoot } from '../land/gitops';
import type { PrRecord } from './open';

export const PR_URL_RE = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/[\w.-]+\/[\w.-]+\/pull\/(\d+)\/?$/;

export interface LinkResult {
  exitCode: number;
  message: string;
  task?: string;
  record?: PrRecord;
}

function hasWriteup(repoId: string, task: string): boolean {
  return fs.existsSync(path.join(runDir(repoId, task), 'writeup.md'));
}

function prOf(repoId: string, task: string): PrRecord | null {
  return readJsonOr<PrRecord | null>(path.join(runDir(repoId, task), 'pr.json'), null);
}

/** Tasks of the repository with a write-up and no pull request recorded (the ones a new link can be for). */
function unlinked(repoId: string): string[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(runsDir(), repoId), { withFileTypes: true }).filter((d) => d.isDirectory() && validId(d.name)).map((d) => d.name);
  } catch {
    return [];
  }
  return names.filter((t) => hasWriteup(repoId, t) && !prOf(repoId, t)).sort();
}

/** The same pull request address, however it was spelled (case, a trailing slash). */
function samePr(a: string, b: string): boolean {
  const norm = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/** The ticket a pull request address is already linked to, in any repository's run folders, or null. */
function linkedTask(url: string): { repoId: string; task: string } | null {
  const dirs = (p: string): string[] => {
    try {
      return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory() && validId(d.name)).map((d) => d.name).sort();
    } catch {
      return [];
    }
  };
  for (const repoId of dirs(runsDir())) {
    for (const task of dirs(path.join(runsDir(), repoId))) {
      const rec = prOf(repoId, task);
      if (rec && typeof rec.url === 'string' && samePr(rec.url, url)) return { repoId, task };
    }
  }
  return null;
}

export function linkPr(o: { url: string; task?: string; repo?: string; now?: Date }): LinkResult {
  const m = PR_URL_RE.exec(o.url ?? '');
  if (!m) return { exitCode: 2, message: 'task link: --pr takes the pull request address, for example https://github.com/acme/app/pull/7' };
  const number = Number(m[1]);
  const start = o.repo ? path.resolve(o.repo) : process.cwd();
  const root = nearestRepoRoot(start);
  if (!root) return { exitCode: 2, message: `task link: ${start} is not inside a git repository; pass --repo <path>` };
  const repoId = repoIdFor(mainWorktreeRoot(root) ?? root);
  let task = o.task;
  if (task !== undefined) {
    if (!validId(task) || !loadBrief(task)) return { exitCode: 2, message: `task link: --task ${task} names no brief (list them with harness intake list)` };
    const elsewhere = linkedTask(o.url);
    if (elsewhere && elsewhere.task !== task) return { exitCode: 1, message: `task link: pull request #${number} is already linked to ${elsewhere.task}; one pull request belongs to one ticket (it is not replaced)`, task: elsewhere.task };
  } else {
    // a second run with the same address (a retry, the URL given twice) must not link it to another ticket
    const already = linkedTask(o.url);
    if (already) {
      const t = loadBrief(already.task)?.title?.replace(/\s+/g, ' ').slice(0, 60);
      return { exitCode: 0, message: `Pull request #${number} is already linked to ${already.task}${t ? ` (${t})` : ''}.`, task: already.task, record: prOf(already.repoId, already.task) ?? undefined };
    }
    const current = getCurrentTask(repoId);
    const candidates = unlinked(repoId);
    if (current && hasWriteup(repoId, current) && !prOf(repoId, current)) task = current;
    else if (candidates.length === 1) task = candidates[0];
    else return { exitCode: 1, message: `task link: which ticket is this pull request for? Pass --task <id>${candidates.length ? ` (tasks with a write-up and no pull request: ${candidates.join(', ')})` : ' (no task of this repository has a write-up without a pull request)'}` };
  }
  const prev = prOf(repoId, task);
  if (prev && prev.number !== number) return { exitCode: 1, message: `task link: pr.json already names pull request #${prev.number} (${prev.source ?? 'pr open'}); it is not replaced`, task };
  if (prev && prev.url !== o.url) return { exitCode: 1, message: `task link: pr.json already names pull request #${number} at another address (${prev.source ?? 'pr open'}); it is not replaced`, task };
  const title = loadBrief(task)?.title?.replace(/\s+/g, ' ').slice(0, 60);
  if (prev) return { exitCode: 0, message: `Pull request #${number} is already linked to ${task}${title ? ` (${title})` : ''}.`, task, record: prev };
  const record: PrRecord = { url: o.url, number, at: (o.now ?? new Date()).toISOString(), head: '', base: '', source: 'task link' };
  writeJson(path.join(runDir(repoId, task), 'pr.json'), record);
  instrument({ event: 'task.link', repo: repoId, task, ids: { pr: String(number) } });
  return { exitCode: 0, message: `Linked pull request #${number} to ${task}${title ? ` (${title})` : ''}; the learning cycle reads its review comments.`, task, record };
}
