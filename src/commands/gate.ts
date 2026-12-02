/**
 * `harness gate`: the done-gate (DESIGN §2.5). See src/gate/README.md.
 *
 *   harness gate [--task <id>] [--repo <path>] [--base <sha>] [--steps a,b,c] [--json]
 *   harness gate --hook pre-commit|pre-push|ci
 *   harness gate --blocked "<reason>"
 *   harness gate prove-red [--task <id>] [--repo <path>] [--base <sha>] [--json]
 *
 * A full run (PASS, FAIL or BLOCKED) ends by writing the task's writeup.md and
 * printing `Write-up: <path>` as the last line; a `--steps` run does not.
 *
 * Exit codes: 0 PASS (or a partial run with no failure); 1 FAIL; 2 usage;
 * 4 BLOCKED. prove-red: 0 every acceptance check proven red; 1 otherwise;
 * 2 nothing to prove (no brief or no unit checks).
 */
import type { CommandMeta } from '../cli';
import { parseArgv, DEFAULT_BOOLEANS } from '../lib/argv';
import { instrument } from '../lib/log';
import { runGate, GateError } from '../gate';
import { writeupAfterGate } from '../gate/writeup';
import { buildContext, isTestFile, resolveRepoRoot, type HookName } from '../gate/context';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { linkTest, loadBrief, saveBrief } from '../intake/brief';
import { proofAsExpected, proveRed } from '../gate/tests';
import { checkPushLines, parsePushLines, readHookInput, refusalMessage } from '../gate/prepush';

export const meta: CommandMeta = {
  name: 'gate',
  summary: 'Run the done-gate and write evidence',
  usage:
    'harness gate [--task <id>] [--repo <path>] [--base <sha>] [--steps a,b,c] [--json] [--no-cache] [--hook pre-commit|pre-push|ci] [--blocked "<reason>"] [--session <id>]\n       harness gate prove-red [--task <id>] [--repo <path>] [--base <sha>] [--json]\n       harness gate link <AC> --file <test file> --name "<test name>" [--task <id>] [--repo <path>] | harness gate link <AC> --clear [--task <id>] [--repo <path>]',
  examples: ['harness gate', 'harness gate --steps tamper,standards', 'harness gate prove-red', 'harness gate link AC2 --file test/orders.test.js --name "returns the totals for the date range"', 'harness gate --hook pre-commit', 'harness gate --blocked "the ticket needs a schema decision from the team"'],
};

const HOOKS = new Set(['pre-commit', 'pre-push', 'ci']);

/**
 * `harness gate link <AC> --file <test file> --name "<test name>"`: say which test was written for a criterion. The
 * test keeps a descriptive name of its own (no ticket or criterion id in the repository); the link is kept in the
 * brief, outside the repository, and the gate runs the linked test by its name. It proves nothing by itself: the
 * test must still fail at the base commit (`harness gate prove-red`) and pass now, and it must be in a file this
 * ticket changes (a test that was already there is linked with `harness correct --existing-test`, which the user approves).
 */
function link(acRaw: string | undefined, f: { file?: string; name?: string; clear: boolean; repo?: string; task?: string }): number {
  const ac = (acRaw ?? '').toUpperCase();
  const bad = (msg: string): number => {
    process.stderr.write(`gate link: ${msg}\n`);
    return 2;
  };
  if (!/^AC\d+$/.test(ac)) return usage('link takes the criterion id first: harness gate link AC2 --file <test file> --name "<test name>"');
  const ctx = buildContext({ repo: f.repo, task: f.task });
  if (!ctx.brief) return bad('no brief for this task (run `harness intake` first, or pass --task <id>)');
  const b = loadBrief(ctx.brief.id);
  if (!b) return bad(`the brief ${ctx.brief.id} could not be read`);
  if (!b.criteria.some((c) => c.id === ac)) return bad(`${ac} is not a criterion of ${b.id} (it has ${b.criteria.map((c) => c.id).join(', ')})`);
  if (f.clear) {
    const next = linkTest(b, ac, 'clear');
    saveBrief(next);
    process.stdout.write(`Cleared the tests linked to ${ac}.\n`);
    return 0;
  }
  if (!f.file || !f.name || !f.name.trim()) return bad('give the test file and the test\'s own name: --file <test file> --name "<test name>"');
  if (f.name.length > 200 || /[\r\n]/.test(f.name)) return bad('--name takes the test\'s name on one line, at most 200 characters (a part of it is enough)');
  const abs = path.resolve(ctx.root, f.file);
  const rel = path.relative(ctx.root, abs).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) return bad(`${f.file} is outside the repository ${ctx.root}`);
  let text: string;
  try {
    if (fs.lstatSync(abs).isSymbolicLink() || !fs.statSync(abs).isFile()) throw new Error('not a file');
    text = fs.readFileSync(abs, 'utf8');
  } catch {
    return bad(`${rel} is not a file in the repository`);
  }
  if (!isTestFile(rel)) return bad(`${rel} does not look like a test file (a .test or .spec file, or a file under test/, tests/, __tests__/ or spec/)`);
  if (!text.includes(f.name)) return bad(`${rel} holds no test named ${JSON.stringify(f.name)}; copy the name exactly as the file writes it (a part of it is enough)`);
  const next = linkTest(b, ac, { file: rel, name: f.name });
  saveBrief(next);
  instrument({ event: 'gate.link', repo: ctx.repoId, task: ctx.taskId, ids: { criterion: ac }, counts: { tests: next.testLinks?.[ac]?.length ?? 0 } });
  const c = next.criteria.find((x) => x.id === ac);
  process.stdout.write(`Linked "${f.name}" in ${rel} to ${ac}.${c?.check?.command ? `\n  run: ${c.check.command}` : ''}\nProve it red at the base commit: harness gate prove-red\n`);
  return 0;
}

function str(v: unknown): string | undefined {
  if (Array.isArray(v)) return str(v[v.length - 1]);
  return typeof v === 'string' ? v : undefined;
}

function usage(msg: string): number {
  process.stderr.write(`gate: ${msg}\nUsage: ${meta.usage}\n`);
  return 2;
}

export async function main(argv: string[]): Promise<number> {
  const a = parseArgv(argv, new Set([...DEFAULT_BOOLEANS, 'cache', 'clear']));
  if (a.flags.help || a.flags.h) {
    process.stdout.write(`${meta.summary}\n\nUsage: ${meta.usage}\n`);
    return 0;
  }
  const sub = a.positional[0];
  if (sub && sub !== 'prove-red' && sub !== 'run' && sub !== 'link') return usage(`unknown subcommand: ${sub}`);
  if (sub === 'link') return link(a.positional[1], { file: str(a.flags.file), name: str(a.flags.name), clear: a.flags.clear === true, repo: str(a.flags.repo), task: str(a.flags.task) });
  const repo = str(a.flags.repo);
  const task = str(a.flags.task);
  const base = str(a.flags.base);
  const json = a.flags.json === true;
  const hookRaw = a.flags.hook;
  if (hookRaw !== undefined && (typeof hookRaw !== 'string' || !HOOKS.has(hookRaw))) return usage('--hook takes pre-commit, pre-push or ci');
  const hook = hookRaw as HookName | undefined;
  const sessionId = str(a.flags.session) ?? process.env.HARNESS_SESSION_ID ?? undefined;
  try {
    if (sub === 'prove-red') {
      if (hook) return usage('prove-red does not take --hook');
      const ctx = buildContext({ repo, task, base, sessionId });
      const r = proveRed(ctx);
      instrument({ event: 'gate.prove-red', repo: ctx.repoId, task: ctx.taskId, ids: { outcome: r.error ? 'error' : 'ran' }, counts: { checks: r.results.length, gate: r.gate.length, red: r.results.filter((x) => x.proof.result === 'red').length, greenAtBase: r.results.filter((x) => x.greenAtBase).length } });
      if (json) process.stdout.write(JSON.stringify({ task: ctx.taskId, base: ctx.base, error: r.error ?? null, results: r.results, gate: r.gate }, null, 2) + '\n');
      if (r.error) {
        if (!json) process.stderr.write(`gate prove-red: ${r.error}\n`);
        return 2;
      }
      if (!json) for (const g of r.gate) process.stdout.write(`  GATE  ${g.criterion}  ${g.detail}\n`);
      if (r.note) {
        if (!json) process.stdout.write(`gate prove-red: ${r.note}\nNow implement (\`harness phase implement\`).\n`);
        return 0;
      }
      if (!json) {
        process.stdout.write(`Proving the acceptance checks of task ${ctx.taskId} red at the base commit ${ctx.base.slice(0, 10)} (${ctx.baseSource}):\n`);
        for (const x of r.results) process.stdout.write(`  ${x.greenAtBase && proofAsExpected(x) ? 'BASE' : x.proof.result === 'red' ? 'RED ' : 'NOT '}  ${x.criterion}  ${x.detail}${x.proof.files.length ? ` [${x.proof.files.join(', ')}]` : ''}\n`);
        const bad = r.results.filter((x) => !proofAsExpected(x));
        const base = r.results.filter((x) => x.greenAtBase).length;
        process.stdout.write(
          bad.length
            ? `\n${bad.length} check(s) not proven red. A check that passes without the change proves nothing: make it fail at the base commit, then run this again.\n`
            : `\nEvery acceptance check is as expected${base ? ` (${r.results.length - base} proven red, ${base} green-at-base: they must keep passing)` : ' (proven red)'}; the results are recorded in the brief. Now implement (\`harness phase implement\`).\n`,
        );
      }
      return r.results.every(proofAsExpected) ? 0 : 1;
    }
    const blockedRaw = a.flags.blocked;
    let blocked: string | undefined;
    if (blockedRaw !== undefined) {
      blocked = str(blockedRaw);
      if (!blocked || !blocked.trim()) return usage('--blocked needs the reason, in quotes: harness gate --blocked "<reason>"');
    }
    const stepsRaw = a.flags.steps;
    const steps = stepsRaw === undefined ? undefined : (Array.isArray(stepsRaw) ? stepsRaw : [String(stepsRaw)]).flatMap((s) => String(s).split(',')).map((s) => s.trim()).filter(Boolean);
    if (stepsRaw !== undefined && !steps?.length) return usage('--steps needs a comma-separated list (for example --steps tamper,standards)');
    if (hook === 'pre-push') {
      // git hands the pushed refs on standard input: refuse deletions and non-fast-forward updates before any step runs.
      const lines = parsePushLines(readHookInput());
      const root = resolveRepoRoot(repo ?? process.cwd()) ?? (repo ?? process.cwd());
      const refused = checkPushLines(root, lines);
      instrument({ event: 'gate.prepush', ids: { outcome: refused.length ? 'refused' : 'ok' }, counts: { refs: lines.length, refused: refused.length } });
      if (refused.length) {
        process.stderr.write(refusalMessage(refused));
        return 1;
      }
    }
    const r = await runGate({ repo, task, base, hook, steps, blocked, sessionId, noCache: a.flags.cache === false });
    const wu = writeupAfterGate(r);
    if (json) process.stdout.write(JSON.stringify({ verdict: r.partial ? null : r.evidence.verdict, exitCode: r.exitCode, evidencePath: r.evidencePath, writeupPath: wu?.path ?? null, partial: r.partial, durationMs: r.durationMs, localChanges: { leftOut: r.ctx.local.leftOut, changedSince: r.ctx.local.changedSince, withheld: r.ctx.local.snapshot?.withheld ?? 0 }, evidence: r.evidence }, null, 2) + '\n');
    else {
      process.stdout.write(r.report.endsWith('\n') ? r.report : r.report + '\n');
      if (wu) process.stdout.write(wu.line + '\n');
    }
    return r.exitCode;
  } catch (e) {
    if (e instanceof GateError) {
      process.stderr.write(`gate: ${e.message}\n`);
      return e.exitCode;
    }
    process.stderr.write(`gate: internal error: ${(e as Error)?.message ?? String(e)}\n`);
    return 1;
  }
}
