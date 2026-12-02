/**
 * `harness worktree list [--json]`
 * `harness worktree remove <task|path> [--json]`
 * `harness worktree clean [--json]`
 *
 * The working copies intake made for tasks whose repository folder was busy
 * (src/intake/workcopy.ts). The briefs are the register: nothing here reads
 * a list of its own.
 *
 *   list     every copy: task, repository, path, branch, clean or dirty,
 *            pushed or unpushed, task open or closed
 *   remove   the copies of one task (a brief id or a ticket key), or the copy
 *            at a path. Refused for a copy with uncommitted changes, with
 *            commits that are neither pushed nor merged, or with git-ignored
 *            files that exist nowhere else: there is no force. The copy of a
 *            task that is still open is removed only for the user at a
 *            terminal, never for an agent (one agent must not take another
 *            task's folder away).
 *   clean    every copy whose task is closed, which is clean, whose branch is
 *            pushed or merged, and which holds no git-ignored file of its own;
 *            each one kept is printed with the reason. Intake, `harness land`
 *            and `harness task done` run the same.
 *
 * Removal is `git worktree remove` (never `--force`) and `git worktree prune`;
 * the branch stays, and the task's brief is rebuilt on the repository folder.
 * What removal does lose: files under dependency and build folders
 * (node_modules, dist, ...), tool caches, and local files that are byte for
 * byte the ones in the repository folder. Everything else keeps the copy.
 *
 * Exit codes: 0 ok (clean: also when copies were kept); 1 nothing matched, or
 * a copy named to `remove` was kept; 2 usage.
 */
import { isPerson } from '../lib/person';
import type { CommandMeta } from '../cli';
import { flagBool, parseArgv } from '../lib/argv';
import { instrument } from '../lib/log';
import { isInteractive } from '../lib/prompt';
import { cleanWorkingCopies, findWorkingCopies, listWorkingCopies, removeWorkingCopy, type CopyState } from '../intake/workcopy';

export const meta: CommandMeta = {
  name: 'worktree',
  summary: "List or remove the tasks' separate working copies (git worktrees made by intake)",
  usage: 'harness worktree list [--json] | remove <task|path> [--json] | clean [--json]',
  examples: ['harness worktree list', 'harness worktree remove SHOP-102', 'harness worktree clean'],
};

/**
 * True when the command is run by the user at a terminal: stdin and stdout are a terminal and nothing in the
 * environment says an agent's shell started it. The one place this command decides "a person, not an agent".
 */
export function personAtTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
  return isPerson(env);
}

function stateWords(s: CopyState): string {
  return [s.exists ? (s.dirty ? `dirty (${s.dirty})` : 'clean') : 'missing', s.pushed ? (s.merged ? 'merged' : s.commits ? 'pushed' : 'no commits yet') : 'unpushed', ...(s.localWork.length ? [`${s.localWork.length} ignored file(s) of its own`] : []), s.taskOpen ? 'task open' : 'task closed'].join(', ');
}

export async function main(argv: string[]): Promise<number> {
  const p = parseArgv(argv);
  const sub = p.positional[0];
  const json = flagBool(p, 'json');
  const out = (s: string) => process.stdout.write(s + '\n');

  if (sub === 'list') {
    const all = listWorkingCopies().map((x) => x.state);
    if (json) out(JSON.stringify(all, null, 2));
    else if (!all.length) out('No working copies. Intake makes one when a task would share a busy repository folder (worktrees.mode).');
    else {
      for (const s of all) out(`${s.key}  ${s.repo}  ${s.path}  ${s.branch}  ${stateWords(s)}`);
      out('Columns: task, repository, path, branch, state. `harness worktree clean` removes the ones whose task is closed and that are clean, pushed or merged, and hold no ignored file of their own.');
    }
    return 0;
  }

  if (sub === 'remove') {
    const ref = p.positional[1];
    if (!ref) {
      process.stderr.write('usage: harness worktree remove <task|path>   (harness worktree list shows them)\n');
      return 2;
    }
    const hits = findWorkingCopies(ref);
    if (!hits.length) {
      process.stderr.write(`No working copy for "${ref}" (a task id, a ticket key or a path from harness worktree list).\n`);
      return 1;
    }
    // An open task's copy is somebody's working folder: only the user at a terminal takes it away, never an agent.
    const person = personAtTerminal();
    const results = hits.map((h) => ({
      path: h.copy.path,
      task: h.state.key,
      repo: h.state.repo,
      branch: h.state.branch,
      ...(h.state.taskOpen && !person
        ? { removed: false, why: `its task is still open (${h.state.taskWhy}), so an agent cannot remove it; the user runs this command in a terminal, or closes the task first (harness task done)` }
        : removeWorkingCopy(h.brief, h.copy)),
    }));
    instrument({ event: 'worktree.remove', counts: { removed: results.filter((r) => r.removed).length, kept: results.filter((r) => !r.removed).length } });
    if (json) out(JSON.stringify(results, null, 2));
    else for (const r of results) out(r.removed ? `Removed ${r.path} (${r.repo}, task ${r.task}). The branch ${r.branch} stays.` : `Kept ${r.path} (${r.repo}, task ${r.task}): ${r.why}. Nothing was removed; there is no way to force it.`);
    return results.every((r) => r.removed) ? 0 : 1;
  }

  if (sub === 'clean') {
    const res = cleanWorkingCopies();
    instrument({ event: 'worktree.clean', counts: { removed: res.filter((r) => r.removed).length, kept: res.filter((r) => !r.removed).length } });
    if (json) out(JSON.stringify(res.map((r) => ({ ...r.state, removed: r.removed, why: r.why })), null, 2));
    else if (!res.length) out('No working copies to clean.');
    else for (const r of res) out(r.removed ? `Removed ${r.state.path} (${r.state.repo}, task ${r.state.key}): ${r.why}. The branch ${r.state.branch} stays.` : `Kept ${r.state.path} (${r.state.repo}, task ${r.state.key}): ${r.why}.`);
    return 0;
  }

  process.stderr.write(`${sub ? `unknown subcommand: ${sub}\n` : ''}usage: ${meta.usage}\n`);
  return 2;
}
