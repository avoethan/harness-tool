/**
 * `harness correct <AC> ...`: set one acceptance criterion's check right without redoing intake.
 *
 * Intake reads each criterion and picks a check for it: a repository, a kind (a test in the repository's
 * own runner, a live request, a database check), and for a request its method, route and status. When
 * one of those is wrong, this command corrects that one part:
 *
 *   --repo <path|name>        the repository the change and the check go in
 *   --kind unit|api|db        a test in the repository's own runner, a live request, a database check
 *   --method, --path, --status   the request the check makes and the status it expects
 *   --existing-test <file> --test-name "<name>"   a test that was already in the repository proves the
 *                             criterion: it must be in the base commit, unchanged, and pass
 *   --keeps-passing           the criterion already holds: its own test passes before and after
 *   --clear                   remove the corrections of the criterion
 *
 * A correction is kept on the brief (every rebuild applies it; a re-intake of the same ticket keeps it),
 * shown in the brief and the write-up with its reason, and logged as an `intake.correct` event (names and
 * counts only). The corrected check has to be proven again (`harness gate prove-red`).
 *
 * Who may correct is the user's setting, `intake.agentCorrections` (machine config): `allow` (default) lets an
 * agent set the repository, kind, method, route and status right on its own, marked in the brief and the write-up
 * as the agent's; `prompt` makes every correction by an agent wait for the user's approval in its permission
 * prompt (rails.ts HARNESS_ASK); `user` keeps the command the user's. `--existing-test` and `--keeps-passing`
 * say a criterion is already done, and wait for the user under `allow` too.
 *
 * Exit: 0 corrected (1 when the rebuilt brief fails its lint); 1 no brief or nothing to clear; 2 usage;
 * 4 not approved (the message says whether the hook saw the command and what differed).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CommandMeta } from '../cli';
import { DEFAULT_BOOLEANS, flagBool, flagStr, parseArgv } from '../lib/argv';
import { repoIdFor } from '../lib/config';
import { run } from '../lib/exec';
import { nearestRepoRoot } from '../lib/git';
import { instrument } from '../lib/log';
import { takeAsk, unMsysPath, whyNoAsk } from '../lib/askrecord';
import { loadConfig } from '../lib/config';
import { correctNeedsApproval } from '../guard/rails';
import { isPerson } from '../lib/person';
import { placeAfterChange } from '../intake/workcopy';
import { correctCriterion, describeCorrection, loadBrief, saveBrief, type BriefFile, type CorrectionSet } from '../intake/brief';
import { isTestPath } from '../intake/definitions';
import { recordBriefSnapshots } from '../intake/localchanges';
import { ctxFor, logLint, pickBrief, renderBrief, setCurrent } from './intake';

export const meta: CommandMeta = {
  name: 'correct',
  summary: "Set one acceptance criterion's check right (repository, method, route, status, kind, or an existing test)",
  usage:
    'harness correct <AC> [--task <id>] [--repo <path>] [--method <METHOD>] [--path </route>] [--status <code>] [--kind <unit|api|db>] [--existing-test <file>] [--test-name "<name>"] [--keeps-passing] [--clear] --reason "<why>" [--json]',
  examples: [
    'harness correct AC3 --method GET --status 200 --reason "the ticket says GET"',
    'harness correct AC2 --repo ../api-server --reason "the route is defined there"',
    'harness correct AC2 --existing-test test/orders.test.js --test-name "returns the totals" --reason "the endpoint already does this"',
    'harness correct AC3 --clear',
  ],
};

/** The boolean flags of `harness correct` (shared with the guard, which parses the line as the CLI does). */
export const CORRECT_BOOLEANS: ReadonlySet<string> = new Set([...DEFAULT_BOOLEANS, 'keeps-passing', 'clear']);

export async function main(argv: string[]): Promise<number> {
  // The command's own check under the guard's: outside a terminal it runs only when the hook, a moment ago, saw
  // this very command and asked the user about it (src/lib/askrecord.ts). A spelling the guard cannot read (a
  // script file, a package script under another name) never produced that record, and stops here.
  //
  // Who may correct is the user's setting (intake.agentCorrections, machine config): with `allow` (the default) an
  // agent sets the repository, kind, method, route and status right on its own, and the correction is marked as the
  // agent's; the forms that say "already done" (--existing-test, --keeps-passing) wait for the user in every setting.
  const mode = agentCorrections();
  let by: 'agent' | undefined;
  if (!isPerson()) {
    const weak = correctNeedsApproval(argv);
    if (mode === 'user') {
      process.stderr.write('harness correct changes what the gate accepts as done, and intake.agentCorrections is set to user: only the user runs it, in a terminal. Tell the user the exact command and why.\n');
      return 4;
    }
    if (mode === 'prompt' || weak) {
      if (!takeAsk(['correct', ...argv])) {
        process.stderr.write(
          `${weak && mode === 'allow' ? 'harness correct with --existing-test or --keeps-passing says a criterion is already done' : 'harness correct changes what the gate accepts as done'}, so it runs only with the user's approval: in a terminal, or from an agent as the plain command \`harness correct ...\` that the approval prompt shows.\n` +
            `${whyNoAsk(['correct', ...argv])}\n` +
            'Run the plain command once more and let the user approve it; do not wrap it in a script or another command. If it stops here again, give the user the exact command to run in a terminal.\n',
        );
        instrument({ event: 'intake.correct.refused', counts: { weak: weak ? 1 : 0 } });
        return 4;
      }
    } else by = 'agent';
  }
  const p = parseArgv(argv, new Set(CORRECT_BOOLEANS));
  const routeFlag = flagStr(p, 'path');
  return correct(p.positional[0], {
    by,
    task: flagStr(p, 'task'),
    repo: flagStr(p, 'repo'),
    method: flagStr(p, 'method'),
    // Git Bash rewrites a word that starts with a slash into a file path under its own folder: read it back as the route
    path: routeFlag === undefined ? undefined : unMsysPath(routeFlag),
    status: flagStr(p, 'status'),
    kind: flagStr(p, 'kind'),
    existingTest: flagStr(p, 'existing-test'),
    testName: flagStr(p, 'test-name'),
    keepsPassing: flagBool(p, 'keeps-passing'),
    clear: flagBool(p, 'clear'),
    reason: flagStr(p, 'reason'),
    json: flagBool(p, 'json'),
  });
}

/** intake.agentCorrections from the machine config: `allow` unless the user set `prompt` or `user`. */
export function agentCorrections(): 'allow' | 'prompt' | 'user' {
  const v = loadConfig()?.intake?.agentCorrections;
  return v === 'user' || v === 'prompt' ? v : 'allow';
}

interface CorrectFlags {
  by?: 'agent';
  task?: string;
  repo?: string;
  method?: string;
  path?: string;
  status?: string;
  kind?: string;
  existingTest?: string;
  testName?: string;
  keepsPassing: boolean;
  clear: boolean;
  reason?: string;
  json: boolean;
}

const CORRECT_USAGE = `Usage: ${meta.usage}\n`;

function correct(acRaw: string | undefined, f: CorrectFlags): number {
  const ac = (acRaw ?? '').toUpperCase();
  if (!/^AC\d+$/.test(ac)) {
    process.stderr.write(CORRECT_USAGE);
    return 2;
  }
  const b = f.task ? loadBrief(f.task) : pickBrief(undefined, undefined);
  if (!b) {
    process.stderr.write(f.task ? `No brief ${f.task}. List them with: harness intake list\n` : 'No brief to correct. Pass --task <id> (harness intake list shows them).\n');
    return 1;
  }
  const crit = b.criteria.find((c) => c.id === ac);
  if (!crit) {
    process.stderr.write(`${ac} is not a criterion of ${b.id} (it has ${b.criteria.map((c) => c.id).join(', ')}).\n`);
    return 2;
  }
  const ctx = ctxFor(undefined);
  const done = (changed: BriefFile, line: string, counts: Record<string, number>): number => {
    // a correction can move the task to another repository: the same placement as intake (a working copy when busy)
    const next = placeAfterChange(changed, ctx);
    saveBrief(next);
    setCurrent(next);
    recordBriefSnapshots(next, 'intake');
    instrument({ event: 'intake.correct', task: next.id, ids: { brief: next.id, criterion: ac }, counts });
    logLint(next);
    if (f.json) process.stdout.write(JSON.stringify({ id: next.id, criterion: next.criteria.find((c) => c.id === ac), corrections: (next.corrections ?? []).filter((x) => x.criterionId === ac) }, null, 2) + '\n');
    else {
      process.stdout.write(`${line}\n\n`);
      process.stdout.write(renderBrief(next));
    }
    return next.lint.length ? 1 : 0;
  };
  // What a person set or approved on this criterion is the person's: an agent on its own neither clears it nor sets
  // the same part of the check again. (With intake.agentCorrections prompt the user approves each one instead.)
  const persons = (b.corrections ?? []).filter((x) => x.criterionId === ac && x.by !== 'agent');
  const personsFields = new Set(persons.flatMap((x) => Object.keys(x.set)));
  const yours = (what: string): number => {
    process.stderr.write(
      `${ac} has a correction the user made or approved (${[...personsFields].join(', ')}); ${what} is the user's to do. Tell the user what you would change and why, with the exact command; the user runs it in a terminal: harness correct ${ac} ...\n`,
    );
    instrument({ event: 'intake.correct.refused', counts: { persons: 1 } });
    return 4;
  };
  if (f.clear) {
    const had = (b.corrections ?? []).filter((x) => x.criterionId === ac && (f.by !== 'agent' || x.by === 'agent')).length;
    if (!had && f.by === 'agent' && persons.length) return yours('clearing it');
    if (!had) {
      process.stderr.write(`${ac} has no correction to clear.\n`);
      return 1;
    }
    if (f.by === 'agent' && persons.length) return done(correctCriterion(b, ac, 'clear', '', ctx, 'agent'), `Cleared ${had} correction(s) of ${ac} that an agent had set; the ${persons.length} the user made or approved stay. Prove the check again: harness gate prove-red`, { cleared: had, byAgent: 1 });
    return done(correctCriterion(b, ac, 'clear', '', ctx), `Cleared ${had} correction(s) of ${ac}; its check is read from the ticket again. Prove it again: harness gate prove-red`, { cleared: had });
  }
  const fail = (msg: string): number => {
    process.stderr.write(`${msg}\n`);
    return 2;
  };
  if (!f.reason || !f.reason.trim()) return fail('correct needs --reason "<why the check was wrong>"; the brief and the write-up show it to the reviewer.');
  const set: CorrectionSet = {};
  if (f.method !== undefined) {
    const m = f.method.toUpperCase();
    if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(m)) return fail(`--method takes GET, POST, PUT, PATCH, DELETE, HEAD or OPTIONS (got ${JSON.stringify(f.method.slice(0, 20))}).`);
    set.method = m;
  }
  if (f.path !== undefined) {
    if (!/^\/[^\s]*$/.test(f.path)) return fail('--path takes the route as the ticket would write it, starting with a slash, for example --path /api/orders/summary');
    set.path = f.path;
  }
  if (f.status !== undefined) {
    const n = /^\d{3}$/.test(f.status) ? Number(f.status) : NaN;
    if (!Number.isInteger(n) || n < 100 || n > 599) return fail(`--status takes an HTTP status code such as 200 or 404 (got ${JSON.stringify(f.status.slice(0, 20))}).`);
    set.status = n;
  }
  if (f.kind !== undefined) {
    if (!/^(unit|api|db)$/.test(f.kind)) return fail('--kind takes unit (a test in the repository\'s own runner), api (a live request) or db (a database check).');
    set.kind = f.kind as CorrectionSet['kind'];
  }
  let repoRoot: string | undefined;
  if (f.repo !== undefined) {
    // a repository's name as the brief shows it, or a folder inside it
    const byName = Object.values(b.repoMap.repos).find((r) => r.name.toLowerCase() === f.repo!.toLowerCase()) ?? (ctx.config.repos ?? []).find((r) => (r.name ?? path.basename(r.path)).toLowerCase() === f.repo!.toLowerCase());
    repoRoot = byName ? byName.path : (nearestRepoRoot(path.resolve(f.repo)) ?? undefined);
    if (!repoRoot || !fs.existsSync(repoRoot)) return fail(`${f.repo} is neither a repository of this brief or of the workspace by name, nor a folder inside a git repository.`);
    set.repo = repoRoot;
  }
  if (f.keepsPassing && f.existingTest) return fail('--existing-test already means the check must keep passing; give one of --existing-test and --keeps-passing.');
  if (f.testName !== undefined && !f.existingTest) return fail('--test-name goes with --existing-test <file>.');
  if (f.existingTest && !f.testName) return fail('--existing-test needs --test-name "<the name of the test, or of its describe block, as the file writes it>" so the gate can run just that test.');
  if (f.testName !== undefined && (!/^[\w .,:()#/'\-]{3,160}$/.test(f.testName) || !f.testName.trim())) return fail('--test-name takes 3 to 160 letters, digits, spaces and . , : ( ) # / \' - only; a part of the name is enough (the runner matches it inside the full name).');
  if (f.keepsPassing) set.keepsPassing = true;
  if (f.existingTest) {
    // the repository the test lives in: the one being set, else the criterion's first
    const metaRepo = b.criteriaMeta[ac]?.repos[0];
    const root = repoRoot ?? (metaRepo ? b.repoMap.repos[metaRepo]?.path : undefined) ?? nearestRepoRoot(process.cwd()) ?? undefined;
    if (!root) return fail(`${ac} is not placed in a repository yet; add --repo <path> so the test file can be found.`);
    const abs = path.resolve(root, f.existingTest);
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (rel.startsWith('..') || path.isAbsolute(rel)) return fail(`${f.existingTest} is outside ${root}; give the test file's path inside the repository.`);
    let text: string;
    try {
      if (fs.lstatSync(abs).isSymbolicLink() || !fs.statSync(abs).isFile()) throw new Error('not a file');
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      return fail(`${rel} is not a file in ${root}.`);
    }
    if (!isTestPath(rel)) return fail(`${rel} does not look like a test file (a .test or .spec file, or a file under test/, tests/, __tests__/ or spec/).`);
    if (f.testName && !text.includes(f.testName)) return fail(`${rel} does not contain a test named ${JSON.stringify(f.testName)}; copy the name exactly as the file writes it.`);
    // an existing test is one that was there before the change, and is still as it was
    const base = b.baseShas[repoIdFor(root)];
    if (base) {
      if (run('git', ['-C', root, 'cat-file', '-e', `${base}:${rel}`], { timeoutMs: 10000 }).code !== 0) return fail(`${rel} is not in the base commit ${base.slice(0, 10)}: an existing test is one that was in the repository before this change. A test written for the ticket is named "${ac}: ..." and proven red instead.`);
      if (run('git', ['-C', root, 'diff', '--quiet', base, '--', rel], { timeoutMs: 10000 }).code !== 0) return fail(`${rel} changed since the base commit ${base.slice(0, 10)}: a linked existing test must stay as it was. Undo the change to it, or write a new test named "${ac}: ..." instead.`);
    }
    // a weak link is allowed and said: the file names none of the criterion's routes or tables
    const facts = b.criteriaMeta[ac]?.facts;
    const terms = [...(facts?.routes ?? []).map((r) => r.path.split('?')[0].split('/').filter((x) => x && !/^[:{<[*]/.test(x) && !/^(?:api|v\d+)$/i.test(x)).pop() ?? ''), ...(facts?.tables ?? [])].filter((t) => t.length >= 3);
    const weak = terms.length > 0 && !terms.some((t) => text.toLowerCase().includes(t.toLowerCase()));
    if (weak) process.stderr.write(`Note: ${rel} names none of ${terms.map((t) => JSON.stringify(t)).join(', ')} from ${ac}; the link is recorded as weak and the write-up says so.\n`);
    set.existingTest = { file: rel, ...(f.testName ? { name: f.testName } : {}), ...(weak ? { weak: true } : {}) };
  }
  // a method or a status belongs to a request: the criterion needs a route, its own or the one given here
  if ((set.method || set.status !== undefined) && !set.path && !(b.criteriaMeta[ac]?.facts.routes ?? []).length) {
    return fail(`${ac} names no route, so a method or a status alone cannot be checked: add --path </route> (for example --path /api/orders).`);
  }
  if (f.by === 'agent' && persons.length) {
    const alreadyDone = personsFields.has('existingTest') || personsFields.has('keepsPassing');
    const same = Object.keys(set).filter((k) => personsFields.has(k));
    if (alreadyDone) return yours('changing a check the user said is already done');
    if (same.length) return yours(`setting ${same.join(', ')} again`);
  }
  if (!Object.keys(set).length) return fail(`Nothing to correct: give at least one of --repo, --method, --path, --status, --kind, --existing-test, --keeps-passing.\n${CORRECT_USAGE.trimEnd()}`);
  let next: BriefFile;
  try {
    next = correctCriterion(b, ac, set, f.reason, ctx, f.by);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 1;
  }
  const nameOf = (id: string) => next.repoMap.repos[id]?.name ?? id;
  const counts: Record<string, number> = { fields: Object.keys(set).length };
  for (const k of Object.keys(set)) counts[k] = 1;
  if (f.by) counts.byAgent = 1;
  return done(next, `Corrected ${ac}: ${describeCorrection(set, nameOf, next.workingCopies)}${f.by ? ' (marked in the brief and the write-up as set by the agent)' : ''}. The check was rebuilt, so prove it again before the gate: harness gate prove-red`, counts);
}
