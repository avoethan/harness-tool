/**
 * `harness understand` — area understanding (D13; src/understanding).
 *
 *   harness understand area <repo> <folder> [--files <n>] [--commits <n>] [--force] [--json]
 *   harness understand import <id> [--json]
 *   harness understand render [--json]
 *   harness understand list [--due] [--json]
 *   harness understand show <repo> <folder> [--json]
 *
 * `area` writes a judgment bundle for one folder (file heads redacted, the
 * names of the other files, the standards in scope, recent commit subjects,
 * the folder's tree record) unless a current note exists (then it says
 * where it loads; `--force` writes one anyway), the user reverted the note,
 * or a bundle for the area already waits; `import` validates the agent's
 * answer (every citation checked against the tree), stores the note and
 * renders it through the agent applier as a rule file per agent;
 * `render` applies every current note again (and removes the files of
 * notes that are no longer current); `list` and `show` only read.
 * `<repo>` is the repository's folder, its name or its id (`.` is the
 * repository of the working folder); only a repository of the installed
 * workspace is read.
 *
 * Exit 0 ok (also "a current note exists" and a held render); 1 failure (the
 * message says what to do); 2 usage; 4 the agent applier refused the plan.
 */
import * as path from 'node:path';
import type { CommandMeta } from '../cli';
import type { UnderstandingNote } from '../types';
import { flagBool, flagStr, parseArgv } from '../lib/argv';
import { instrument } from '../lib/log';
import { slug, userHome } from '../lib/paths';
import { matchRepos, resolveRepo } from '../lib/repos';
import { homeRelative } from '../render/model';
import { noteBody } from '../render/understanding';
import { pendingAreaBundle, slugClash, validateFolder, writeAreaBundle, DEFAULT_COMMITS, DEFAULT_FILES, MAX_COMMITS, MAX_FILES } from '../understanding/bundle';
import { areaEventId, importArea } from '../understanding/import';
import { applyLines, renderUnderstandingAll } from '../understanding/render';
import { EXPIRING_DAYS, notesDue, notesDueLines } from '../understanding/refresh';
import { isCurrent, listNotes, loadNote, noteKey } from '../understanding/store';
import { areaTree, dueAt, staleCites, treeChange } from '../understanding/tree';

export const meta: CommandMeta = {
  name: 'understand',
  summary: 'Area understanding: bundle a folder for the agent, import its cited note, load it around those files',
  usage:
    'harness understand area <repo> <folder> [--files <n>] [--commits <n>] [--force] [--json]\n       harness understand import <id> [--json]\n       harness understand render [--json]\n       harness understand list [--due] [--json]\n       harness understand show <repo> <folder> [--json]',
  examples: ['harness understand area . src/billing', 'harness understand import ua20261029-a1b2c3', 'harness understand list --due', 'harness understand show billing-api src/billing'],
};

const BOOLEANS = new Set(['json', 'force', 'due', 'help', 'h']);

function usage(msg: string): number {
  process.stderr.write(`understand: ${msg}\nUsage: ${meta.usage}\n`);
  return 2;
}

function fail(msg: string, code = 1): number {
  process.stderr.write(`understand: ${msg}\n`);
  return code;
}

function shown(p: string): string {
  return homeRelative(p, userHome());
}

function out(json: boolean, value: unknown, lines: string[]): void {
  if (json) process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  else process.stdout.write(lines.join('\n') + '\n');
}

function intFlag(v: string | undefined, def: number, min: number, max: number): number | null {
  if (v === undefined) return def;
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function days(fromIso: string, now = Date.now()): number {
  return Math.ceil((Date.parse(fromIso) - now) / 86_400_000);
}

export async function main(argv: string[]): Promise<number> {
  const a = parseArgv(argv, BOOLEANS);
  const [sub, ...rest] = a.positional;
  const json = flagBool(a, 'json');
  switch (sub) {
    case 'area':
      return area(rest, a, json);
    case 'import':
      return importCmd(rest, json);
    case 'render':
      return render(json);
    case 'list':
      return list(flagBool(a, 'due'), json);
    case 'show':
      return show(rest, json);
    default:
      return usage(sub ? `unknown subcommand ${sub}` : 'name a subcommand');
  }
}

async function area(args: string[], a: ReturnType<typeof parseArgv>, json: boolean): Promise<number> {
  const [ref, folderRaw] = args;
  if (!ref || !folderRaw || args.length > 2) return usage('area takes <repo> <folder>');
  const files = intFlag(flagStr(a, 'files'), DEFAULT_FILES, 1, MAX_FILES);
  const commits = intFlag(flagStr(a, 'commits'), DEFAULT_COMMITS, 0, MAX_COMMITS);
  if (files === null) return usage(`--files takes a whole number from 1 to ${MAX_FILES}`);
  if (commits === null) return usage(`--commits takes a whole number from 0 to ${MAX_COMMITS}`);
  const r = resolveRepo(ref);
  if (!r.ok) return fail(r.error);
  const repo = r.repo;
  const f = validateFolder(repo.checkout, folderRaw);
  if (!f.ok) return fail(f.error);
  const folder = f.folder;
  const areaSlug = slug(folder);
  const clash = slugClash(repo.id, folder, listNotes());
  if (clash) return fail(`${folder} and ${clash} share the name ${areaSlug}; understand the parent folder instead`);
  const force = flagBool(a, 'force');
  const note = loadNote(repo.id, areaSlug);
  const who = `${repo.name}/${folder}`;
  if (note && !force) {
    if (note.revertedAt) {
      out(json, { repo: repo.id, folder, status: 'reverted', revertedAt: note.revertedAt }, [`The user reverted the note for ${who} on ${note.revertedAt.slice(0, 10)}; it is understood again only when the user asks for it: then run harness understand area ${repo.name} ${folder} --force.`]);
      return 0;
    }
    const left = days(note.expiresAt);
    if (isCurrent(note) && left > EXPIRING_DAYS) {
      const tree = areaTree(repo.checkout, folder);
      const ch = tree ? treeChange(note.tree, tree, staleCites(note, repo.checkout)) : null;
      if (ch && !ch.due) {
        out(json, { repo: repo.id, folder, status: 'current', importedAt: note.importedAt, expiresAt: note.expiresAt, changed: ch.changed, of: ch.of }, [
          `A current note exists for ${who} (understood ${note.importedAt.slice(0, 10)}, ${ch.changed} of ${ch.of} files changed since${ch.contentKnown ? '' : ', contents not compared: the tree is too large'}; expires ${note.expiresAt.slice(0, 10)}). It loads around those files; see it with: harness understand show ${repo.name} ${folder}. Pass --force to understand it again.`,
        ]);
        return 0;
      }
    }
  }
  const pending = force ? null : pendingAreaBundle(repo.id, areaSlug);
  if (pending) {
    const next = pending.status === 'pending' ? `answer it: follow ${path.join(pending.dir, 'prompt.md')}, then harness judgment submit ${pending.id} --from <file> and harness understand import ${pending.id}` : `its answer is saved but not imported: harness understand import ${pending.id} (when the import refuses it, fix the answer and submit it again)`;
    out(json, { repo: repo.id, folder, status: 'waiting', bundle: pending.id, dir: pending.dir }, [`Bundle ${pending.id} for ${who} is already open; ${next}. Pass --force for a new bundle.`]);
    return 0;
  }
  const w = writeAreaBundle({ repo, folder, files, commits });
  if (!w.ok) return fail(w.error);
  instrument({ event: 'understand.area', repo: repo.id, ids: { bundle: w.id, area: areaEventId(repo.id, folder) }, counts: { files: w.files, heads: w.heads, commits: w.commits, standards: w.standards } });
  out(json, { repo: repo.id, folder, status: 'bundle', bundle: w.id, dir: w.dir, files: w.files, heads: w.heads, commits: w.commits, standards: w.standards }, [
    `Area bundle ${w.id}: ${w.heads} file heads, ${w.commits} commits, ${w.standards} standards in ${w.dir}`,
    `Follow ${path.join(w.dir, 'prompt.md')}, then: harness judgment submit ${w.id} --from <file>  and  harness understand import ${w.id}`,
  ]);
  return 0;
}

async function importCmd(args: string[], json: boolean): Promise<number> {
  const [id] = args;
  if (!id || args.length > 1) return usage('import takes the bundle id');
  const r = await importArea(id);
  if (!r.ok) return fail(r.error, r.rail ? 4 : 1);
  const n = r.note;
  const total = Object.values(r.dropped).reduce((x, y) => x + y, 0);
  const lines = [`Area note ${n.repoName}/${n.folder}: ${r.accepted.conventions} convention(s), ${r.accepted.traps} trap(s) kept; ${total} point(s) or citation(s) dropped.`];
  for (const d of r.droppedDetail) lines.push(`  ${d}`);
  lines.push(...applyLines(r.apply, shown));
  if (!r.stored) lines.push(`Nothing stored yet: the render was held. Run harness understand import ${id} again once it can apply (the note reaches the agents then).`);
  else lines.push(`Stored ${noteKey(n)} (expires ${n.expiresAt.slice(0, 10)}); Codex and every agent see it through the edit hook in ${n.folder}.`);
  out(json, { ok: true, stored: r.stored, key: noteKey(n), accepted: r.accepted, dropped: r.dropped, droppedDetail: r.droppedDetail, planId: r.apply.res.planId, written: r.apply.res.written.map((w) => w.path), kept: r.apply.res.kept, held: r.apply.res.held ?? null }, lines);
  return 0;
}

async function render(json: boolean): Promise<number> {
  const res = await renderUnderstandingAll({ json });
  const lines = applyLines({ res, renderedOf: new Map(), applied: res.ok && !res.held && !res.refused }, shown);
  out(json, { ok: res.ok, planId: res.planId, written: res.written.map((w) => w.path), kept: res.kept, held: res.held ?? null, refused: res.refused ?? null }, lines);
  if (res.refused) return res.rail ? 4 : 1;
  return 0;
}

function row(n: UnderstandingNote): string {
  const state = n.revertedAt ? `reverted ${n.revertedAt.slice(0, 10)}` : n.expiredAt ? `expired ${n.expiredAt.slice(0, 10)}` : `expires ${n.expiresAt.slice(0, 10)}`;
  return `${n.repoName} (${n.repoId}) ${n.folder}: understood ${n.importedAt.slice(0, 10)}, ${state}; ${n.conventions.length} conventions, ${n.traps.length} traps; bundle ${n.bundleId}; review id understanding:${noteKey(n)}`;
}

function list(due: boolean, json: boolean): number {
  if (due) {
    const d = notesDue();
    out(json, d, d.length ? notesDueLines(d) : ['No area note is due.']);
    return 0;
  }
  const notes = listNotes();
  out(json, notes.map((n) => ({ key: noteKey(n), repo: n.repoName, folder: n.folder, importedAt: n.importedAt, expiresAt: n.expiresAt, expiredAt: n.expiredAt ?? null, revertedAt: n.revertedAt ?? null, conventions: n.conventions.length, traps: n.traps.length, bundle: n.bundleId, rendered: n.rendered })), notes.length ? notes.map(row) : ['No area notes yet: harness understand area <repo> <folder> writes the first bundle.']);
  return 0;
}

function show(args: string[], json: boolean): number {
  const [ref, folderRaw] = args;
  if (!ref || !folderRaw || args.length > 2) return usage('show takes <repo> <folder>');
  const notes = listNotes();
  const r = resolveRepo(ref);
  const byRepo = r.ok ? notes.filter((n) => n.repoId === r.repo.id) : matchRepos(ref, notes.map((n) => ({ id: n.repoId, name: n.repoName, path: n.repoPath }))).flatMap((x) => notes.filter((n) => n.repoId === x.id));
  const folder = folderRaw.replace(/\\/g, '/').replace(/\/+$/, '').replace(/^\.\//, '');
  const n = byRepo.find((x) => x.folder === folder || x.area === slug(folder));
  if (!n) return fail(`no area note for ${ref} ${folderRaw} (harness understand list shows the notes)`);
  const lines = [row(n), `provenance: bundle ${n.provenance.bundle}, session ${n.provenance.session}; written by an agent, validated by the harness (every point cites files that existed at import)`, ''];
  lines.push(...noteBody(n, 200));
  lines.push('', `dropped at import: ${Object.entries(n.dropped).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  lines.push(`files: ${n.rendered.length ? n.rendered.map(shown).join(', ') : 'none (Codex and every agent read it through the edit hook)'}`);
  if (r.ok) {
    const tree = areaTree(r.repo.checkout, n.folder);
    if (tree) {
      const ch = treeChange(n.tree, tree, staleCites(n, r.repo.checkout));
      lines.push(`tree: ${ch.changed} of ${ch.of} files changed since the import (a refresh is due at ${dueAt(ch.of)})${ch.contentKnown ? '' : `; the tree is too large to compare contents (${n.tree.files} files): refreshed by expiry only`}`);
    }
  } else if (!n.tree.map) lines.push(`tree: too large to compare contents (${n.tree.files} files); refreshed by expiry only`);
  out(json, n, lines);
  return 0;
}
