/**
 * `harness on [--setting team|personal] [--repo <path>] [--dry-run] [--force] [--json]`
 *
 * Puts the harness back after `harness off`: every file gets the copy that
 * was kept, byte for byte. A settings file that changed while the harness
 * was off keeps what was added meanwhile; any other file that changed gets
 * its copy back, and the version from while off is kept and named. The
 * user's command (the guard blocks it from agent tool calls). See
 * src/lifecycle/off.ts.
 * Exit 0 on (or not off); 1 a copy is damaged (nothing changed); 2 usage.
 */
import type { CommandMeta } from '../cli';
import { flagBool, flagStr, parseArgv } from '../lib/argv';
import { turnOn, type OnResult } from '../lifecycle/off';
import { locateInstall } from '../lifecycle/offstate';

export const meta: CommandMeta = {
  name: 'on',
  summary: 'Put the harness back after `harness off`, exactly as it was',
  usage: 'harness on [--setting team|personal] [--repo <path>] [--dry-run] [--force] [--json]',
  examples: ['harness on', 'harness on --dry-run'],
};

function format(r: OnResult): string {
  if (r.notOff) return 'The harness is not off; nothing to do.';
  const n = r.restored.length + r.merged.length + r.keptAside.length;
  const L: string[] = [];
  L.push(r.dryRun ? `harness on would put back ${n} file(s).` : `The harness is on again: ${n} file(s) are back as they were before \`harness off\`.`);
  for (const p of r.merged) L.push(`  ${p}: changed while the harness was off; what was added meanwhile is kept`);
  for (const k of r.keptAside) L.push(`  ${k.path}: changed while the harness was off; that version is kept at ${k.kept}`);
  for (const d of r.damaged) L.push(`  ${d}: its copy was damaged, so it stays the way \`harness off\` left it`);
  if (r.dryRun) L.push('Nothing was changed (dry run).');
  else L.push('Close and reopen Devin (or start a new session) so it loads the harness again.');
  return L.join('\n');
}


export async function main(argv: string[]): Promise<number> {
  const a = parseArgv(argv, new Set(['dry-run', 'json', 'force', 'help', 'h']));
  const json = flagBool(a, 'json');
  const where = locateInstall(flagStr(a, 'setting'), flagStr(a, 'repo'));
  if ('error' in where) {
    process.stderr.write(`error: ${where.error}\n`);
    return 2;
  }
  const r = turnOn({ setting: where.setting, repoRoot: where.repoRoot, dryRun: flagBool(a, 'dry-run'), force: flagBool(a, 'force') });
  if (!r.ok) {
    if (json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    else {
      process.stderr.write(`error: ${r.error}\n`);
      for (const d of r.damaged ?? []) process.stderr.write(`  ${d}\n`);
      process.stderr.write('Nothing was changed.\n');
    }
    return 1;
  }
  process.stdout.write((json ? JSON.stringify(r, null, 2) : format(r)) + '\n');
  return 0;
}
