/**
 * Runs the stress corpus (tickets.txt + corpus.ts) through `buildBrief` with the invented repositories and compares
 * each brief with what a careful person would expect. Prints one block per ticket that differs and a summary.
 *
 *   npm run build && node dist/test/stress/run-stress.js [--json <file>] [--only T31,T76] [--all]
 *
 * Exit code 0 always: this is a measuring tool, not a gate. `--all` prints the tickets that match as well.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildBrief, type BriefFile } from '../../src/intake/brief';
import { repoIdFor } from '../../src/lib/config';
import { gitRepo, tempHome } from '../unit/lifecycle/helpers';
import { CASES, REPOS, type Case, type Exp } from './corpus';
import { HELD_CASES, HELD_REPOS } from './heldout';

const ALL_CASES: Case[] = [...CASES, ...HELD_CASES];
const ALL_REPOS = { ...REPOS, ...HELD_REPOS };

function loadTickets(): Record<string, string> {
  // the text file is not compiled: read it from the source tree (dist/test/stress -> test/stress)
  const out: Record<string, string> = {};
  for (const name of ['tickets.txt', 'heldout-tickets.txt']) {
    const file = [path.join(__dirname, name), path.resolve(__dirname, '../../../test/stress', name)].find((p) => fs.existsSync(p));
    if (!file) throw new Error(`${name} not found`);
    const parts = fs.readFileSync(file, 'utf8').split(/^=== ([TH]\d+) ===\s*$/m);
    for (let i = 1; i < parts.length; i += 2) out[parts[i]] = parts[i + 1].replace(/^\n+|\n+$/g, '') + '\n';
  }
  return out;
}

const normPath = (p: string): string =>
  p
    .split('?')[0]
    .replace(/\/(?::[^/]+|\{[^/]+\}|<[^/]+>)/g, '/:p')
    .replace(/\/+$/, '') || '/';
const kindOf = (k: string): string => (k === 'ui-artifact' ? 'ui' : k);
const list = <T>(x: T | T[] | undefined): T[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

export interface Actual {
  id: string;
  text: string;
  kind: string;
  checkKind?: string;
  method?: string;
  path?: string;
  status?: number;
  repos: string[];
  repoHow: string;
  why: string[];
  reasons: string[];
  command?: string;
}

export interface Result {
  id: string;
  shape: string;
  ok: boolean;
  diffs: string[];
  title: string;
  inferred: boolean;
  actual: Actual[];
  questions: Array<{ n: number; topic: string; criterionId?: string; blocking: boolean; text: string }>;
  observations: Array<{ criterionId?: string; text: string; command?: string }>;
  assumptions: string[];
}

function actualOf(b: BriefFile): Actual[] {
  return b.criteria.map((c) => {
    const cmd = c.check?.command ?? '';
    const http = c.check?.kind === 'e2e-http';
    const meta = b.criteriaMeta[c.id];
    return {
      id: c.id,
      text: c.text,
      kind: kindOf(c.kind),
      ...(c.check ? { checkKind: c.check.kind } : {}),
      ...(http ? { method: /--method (\S+)/.exec(cmd)?.[1], path: /--path ("[^"]*"|\S+)/.exec(cmd)?.[1]?.replace(/^"|"$/g, ''), ...(/--expect-status (\d+)/.test(cmd) ? { status: Number(/--expect-status (\d+)/.exec(cmd)![1]) } : {}) } : {}),
      repos: (b.repoMap.byCriterion[c.id] ?? []).map((id) => b.repoMap.repos[id]?.name ?? id),
      repoHow: meta?.repoHow ?? '',
      why: meta?.why ?? [],
      reasons: meta?.reasons ?? [],
      ...(cmd ? { command: cmd } : {}),
    };
  });
}

/**
 * The differences of one brief from the expectation. Each starts with its class:
 *   count     the number of criteria (a section missed, or text that is not a criterion read as one)
 *   wrong     a check was built with a wrong kind, method, path, status, repository or assertion
 *   unplaced  no repository was chosen (the brief gives an observation instead)
 *   noroute   an API check with no path (the brief gives an observation instead)
 *   ask       a question to the user, or a criterion left without a check until one is answered
 */
function compare(c: Case, b: BriefFile, actual: Actual[]): string[] {
  const diffs: string[] = [];
  if (!list(c.count).includes(actual.length)) {
    diffs.push(`count: expected ${list(c.count).join(' or ')} criteria, got ${actual.length}`);
  } else {
    actual.forEach((a, i) => {
      const x: Exp | undefined = c.criteria[i];
      if (!x) return;
      if (!a.checkKind) {
        diffs.push(`ask: ${a.id} has no check (it waits for an answer); expected ${list(x.kind).join('|')}`);
      } else if (!list(x.kind).includes(a.kind as never)) diffs.push(`wrong: ${a.id} kind: expected ${list(x.kind).join('|')}, got ${a.kind}`);
      if (a.checkKind === 'e2e-http') {
        if (a.path === '<route>') {
          diffs.push(`noroute: ${a.id} has no path${x.path ? ` (expected ${list(x.path)[0]})` : ''}`);
          if (x.method && a.method !== x.method) diffs.push(`wrong: ${a.id} method: expected ${x.method}, got ${a.method} (with no path)`);
        } else {
          if (x.method && a.method !== x.method) diffs.push(`wrong: ${a.id} method: expected ${x.method}, got ${a.method}`);
          if (x.path && !list(x.path).map(normPath).includes(normPath(a.path ?? ''))) diffs.push(`wrong: ${a.id} path: expected ${list(x.path).join(' or ')}, got ${a.path}`);
        }
        if (x.status !== undefined && !list(x.status).includes(a.status ?? -1)) diffs.push(`wrong: ${a.id} status: expected ${list(x.status).join('|')}, got ${a.status}`);
        // assertions nobody asked for: a body word the ticket does not give as a name or a text (not in code marks or
        // quotes), and a response-time limit on a criterion that is not about speed. (Added after the first run, when
        // the commands of tickets that "passed" were read: `--expect-body not` for "returns not found".)
        const marked = [...a.text.matchAll(/`([^`]+)`|"([^"]+)"|'([^']+)'/g)].map((m) => (m[1] ?? m[2] ?? m[3]).toLowerCase());
        for (const m of (a.command ?? '').matchAll(/--expect-body ("[^"]*"|\S+)/g)) {
          const word = m[1].replace(/^"|"$/g, '');
          if (!marked.some((q) => q.includes(word.toLowerCase()))) diffs.push(`wrong: ${a.id} asserts the body contains "${word}", a plain word of the sentence`);
        }
        if (/--expect-p\d+-ms/.test(a.command ?? '') && !list(x.kind).includes('nonfunctional')) diffs.push(`wrong: ${a.id} asserts a response time (${/--expect-p\d+-ms \d+/.exec(a.command ?? '')?.[0]}) the criterion does not ask for`);
      }
      if (x.repo && !(a.repos.length === 1 && a.repos[0] === x.repo)) diffs.push(a.repos.length ? `wrong: ${a.id} repo: expected ${x.repo}, got ${a.repos.join('+')} (${a.repoHow})` : `unplaced: ${a.id} repo: expected ${x.repo}, got none`);
    });
  }
  const qs = [...b.questionDetails, ...b.queued].filter((q) => !q.unattended);
  if (qs.length > (c.maxQuestions ?? 0)) diffs.push(`ask: ${qs.length} question(s) (${qs.map((q) => `${q.topic}${q.criterionId ? ' ' + q.criterionId : ''}${q.blocking ? ' BLOCKING' : ''}`).join(', ')}), at most ${c.maxQuestions ?? 0} expected`);
  return diffs;
}

function main(argv: string[]): number {
  const only = argv.includes('--only') ? new Set(argv[argv.indexOf('--only') + 1].split(',')) : null;
  const jsonOut = argv.includes('--json') ? argv[argv.indexOf('--json') + 1] : undefined;
  const all = argv.includes('--all');
  const tickets = loadTickets();
  const h = tempHome('harness-stress-');
  const results: Result[] = [];
  try {
    let n = 0;
    for (const c of ALL_CASES) {
      if (only && !only.has(c.id)) continue;
      const text = tickets[c.id];
      if (!text) throw new Error(`${c.id}: no ticket in tickets.txt`);
      // a fresh copy of the repositories per ticket: nothing one brief stores is seen by the next
      const dir = path.join(h.workspace, `w${++n}`);
      const paths = c.repos.map((name) => {
        if (!ALL_REPOS[name]) throw new Error(`${c.id}: unknown repository ${name}`);
        return gitRepo(path.join(dir, name), ALL_REPOS[name]);
      });
      const config = { repos: paths.map((p) => ({ id: repoIdFor(p), name: path.basename(p), path: p })) } as never;
      const b = buildBrief(text, { config });
      const actual = actualOf(b);
      const diffs = compare(c, b, actual);
      results.push({
        id: c.id,
        shape: c.shape,
        ok: !diffs.length,
        diffs,
        title: b.title,
        inferred: b.inferred,
        actual,
        questions: [...b.questionDetails, ...b.queued].map((q) => ({ n: q.n, topic: q.topic, ...(q.criterionId ? { criterionId: q.criterionId } : {}), blocking: q.blocking, text: q.text })),
        observations: b.observations.map((o) => ({ ...(o.criterionId ? { criterionId: o.criterionId } : {}), text: o.text, ...(o.command ? { command: o.command.split(dir).join('<ws>') } : {}) })),
        assumptions: b.assumptions,
      });
    }
  } finally {
    h.cleanup();
  }
  const out: string[] = [];
  for (const r of results) {
    if (r.ok && !all) continue;
    out.push(`${r.ok ? 'OK  ' : 'DIFF'} ${r.id}  ${r.shape}`);
    for (const d of r.diffs) out.push(`     ! ${d}`);
    for (const a of r.actual) {
      const http = a.checkKind === 'e2e-http' ? ` ${a.method} ${a.path} -> ${a.status}` : '';
      out.push(`     ${a.id} [${a.kind}${a.checkKind ? '/' + a.checkKind : ''}]${http} repo=${a.repos.join('+') || 'none'}(${a.repoHow}) "${a.text.length > 110 ? a.text.slice(0, 109) + '…' : a.text}"`);
      if (a.why.length || a.reasons.length) out.push(`         why: ${a.why.join('; ')} | rules: ${a.reasons.join(', ')}`);
    }
    for (const q of r.questions) out.push(`     Q${q.n} [${q.topic}${q.criterionId ? ' ' + q.criterionId : ''}${q.blocking ? ' BLOCKING' : ''}] ${q.text}`);
    for (const o of r.observations) out.push(`     obs ${o.criterionId ?? ''}: ${o.text}${o.command ? ` $ ${o.command}` : ''}`);
    out.push('');
  }
  // the 81 the rules were shaped on, then the held-out tickets no rule was written for
  const held = new Set(HELD_CASES.map((c) => c.id));
  for (const [label, set] of [['tickets', results.filter((r) => !held.has(r.id))], ['held-out tickets', results.filter((r) => held.has(r.id))]] as const) {
    if (!set.length) continue;
    const ok = set.filter((r) => r.ok).length;
    const withClass = (cls: string) => set.filter((r) => r.diffs.some((d) => d.startsWith(cls + ':')));
    const onlySoft = set.filter((r) => !r.ok && r.diffs.every((d) => /^(unplaced|noroute):/.test(d)));
    const blocking = set.filter((r) => r.questions.some((q) => q.blocking));
    out.push(`${set.length} ${label}, ${ok} fully as expected, ${set.length - ok} differ`);
    out.push(`  ${onlySoft.length} of them differ only by a repository or a path left open with an observation (no wrong answer, no question)`);
    for (const cls of ['wrong', 'ask', 'count', 'unplaced', 'noroute']) out.push(`  ${cls.padEnd(8)} ${String(withClass(cls).length).padStart(2)} tickets: ${withClass(cls).map((r) => r.id).join(' ')}`);
    out.push(`  blocking question ${blocking.length} tickets: ${blocking.map((r) => r.id).join(' ')}`);
  }
  process.stdout.write(out.join('\n') + '\n');
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(results, null, 2));
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
