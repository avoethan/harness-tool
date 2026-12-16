/**
 * `harness off [--setting team|personal] [--repo <path>] [--dry-run] [--json]`
 *
 * Takes the harness out of the agents for a while: every file it installed
 * goes back to how it was before the install (its instructions, skills,
 * rules, hooks and permission rules leave the agents' folders), after a copy
 * of each is kept. `harness on` puts everything back exactly. Nothing about
 * the install itself changes; while off, install, apply, self-update, undo
 * and uninstall wait for `harness on`. The user's command (the guard blocks
 * it from agent tool calls). See src/lifecycle/off.ts.
 * Exit 0 off (or off already); 1 it cannot be turned off; 2 usage.
 */
import type { CommandMeta } from '../cli';
import { flagBool, flagStr, parseArgv } from '../lib/argv';
import { turnOff, type OffResult } from '../lifecycle/off';
import { locateInstall, offSince } from '../lifecycle/offstate';

export const meta: CommandMeta = {
  name: 'off',
  summary: 'Take the harness out of the agents for a while (`harness on` puts it back exactly)',
  usage: 'harness off [--setting team|personal] [--repo <path>] [--dry-run] [--json]',
  examples: ['harness off', 'harness off --dry-run', 'harness on'],
};

const HOW: Record<string, string> = {
  before: 'as before the harness',
  removed: 'removed (the harness made it)',
  entries: "the harness's entries taken out",
};

function format(r: OffResult): string {
  if (r.already) return `The harness is off already (since ${offSince(r.already)}). Turn it back on with: harness on`;
  const changed = r.entries.filter((e) => e.how !== 'as-is');
  const L: string[] = [];
  L.push(r.dryRun ? `harness off would change ${changed.length} file(s):` : `The harness is off. ${changed.length} file(s) are back the way they were before it was installed:`);
  for (const e of changed) L.push(`  ${HOW[e.how].padEnd(34)} ${e.path}`);
  for (const n of r.notes) L.push(`  Note: ${n}`);
  if (r.dryRun) {
    L.push('Nothing was changed (dry run).');
    return L.join('\n');
  }
  L.push('');
  L.push('Close and reopen Devin (or start a new session) so it loads the change. From then on your agents have');
  L.push('none of its instructions, skills and hooks, and none of its checks and blocks: they ask you before acting');
  L.push('the way they did before the harness.');
  if (r.setting === 'personal') L.push('The repository shows these files as changed until you turn the harness back on.');
  L.push(`A copy of every file is kept in ${r.dir}.`);
  L.push('Turn it back on with: harness on');
  return L.join('\n');
}

export async function main(argv: string[]): Promise<number> {
  const p = parseArgv(argv, new Set(['dry-run', 'json', 'help', 'h']));
  const json = flagBool(p, 'json');
  const where = locateInstall(flagStr(p, 'setting'), flagStr(p, 'repo'));
  if ('error' in where) {
    process.stderr.write(`error: ${where.error}\n`);
    return 2;
  }
  const r = turnOff({ setting: where.setting, repoRoot: where.repoRoot, dryRun: flagBool(p, 'dry-run') });
  if (!r.ok) {
    if (json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    else {
      process.stderr.write(`error: ${r.error}\n`);
      for (const x of r.problems ?? []) process.stderr.write(`  ${x}\n`);
      if (r.problems?.length) process.stderr.write('Nothing was changed.\n');
    }
    return 1;
  }
  process.stdout.write((json ? JSON.stringify(r, null, 2) : format(r)) + '\n');
  return 0;
}
