/**
 * Which test runner a package uses, and how that was read.
 *
 * The `test` script is the first source: its last command names the runner
 * (`nyc mocha`, `cross-env NODE_ENV=test jest`, `npm run lint && vitest run`),
 * following `npm run <other>` inside the same package. When the script hides
 * the runner (`node scripts/test.js`, `ng test`, `make test`), the package's
 * own files decide: a runner's config file (`.mocharc.json`, `jest.config.js`,
 * `vitest.config.ts`, `playwright.config.ts`), a `jest` or `mocha` block in
 * package.json, and last the one test runner among its dependencies.
 *
 * Pure: the caller passes the package.json and a file-existence test, so the
 * brief (working tree) and the gate (base commit) read the same way.
 */

export type DetectedRunner = 'vitest' | 'jest' | 'mocha' | 'node' | 'ava' | 'tap' | 'playwright' | 'unknown';

export interface RunnerPackage {
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  jest?: unknown;
  mocha?: unknown;
  ava?: unknown;
  [k: string]: unknown;
}

export interface RunnerDetection {
  runner: DetectedRunner;
  /** Plain words: where the answer came from (`the test script "nyc mocha"`, `.mocharc.json`). */
  why: string;
  /** `script`: the test script names it; `config`: a config file or package.json block; `dependency`: the only runner installed. */
  from: 'script' | 'config' | 'dependency' | 'none';
  /** The runner is not the last command of the script (`mocha && eslint .`): extra arguments would reach another program. */
  notLast?: boolean;
}

const BIN_RUNNER: Record<string, DetectedRunner> = { vitest: 'vitest', jest: 'jest', mocha: 'mocha', _mocha: 'mocha', ava: 'ava', tap: 'tap', playwright: 'playwright' };

/** Split a script body into its commands (`a && b ; c || d | e`), each as words; quotes are kept simple on purpose. */
export function scriptSegments(body: string): string[][] {
  return body
    .split(/&&|\|\||[;|&]/)
    .map((seg) => seg.trim().split(/\s+/).filter(Boolean))
    .filter((w) => w.length > 0);
}

function stripEnv(words: string[]): string[] {
  let w = [...words];
  const isEnv = (t: string | undefined): boolean => !!t && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t);
  while (isEnv(w[0])) w.shift();
  if (w[0] === 'cross-env' || w[0] === 'env' || w[0] === 'dotenv') {
    w.shift();
    while (w.length && (isEnv(w[0]) || w[0].startsWith('-'))) w.shift();
  }
  if (w[0] === 'npx' || w[0] === 'pnpx' || w[0] === 'bunx') w = w.slice(1).filter((t, i) => i > 0 || !t.startsWith('-'));
  if ((w[0] === 'yarn' || w[0] === 'pnpm') && (w[1] === 'exec' || w[1] === 'dlx')) w = w.slice(2);
  return w;
}

/** The runner one command starts, looking through wrappers (`nyc mocha`, `c8 node --test`, `ts-mocha`, `node node_modules/mocha/bin/mocha`). */
export function runnerOfWords(words: string[]): DetectedRunner {
  const w = stripEnv(words);
  for (const t of w) {
    const norm = t.replace(/\\/g, '/');
    const b = (norm.split('/').pop() ?? norm).replace(/\.[cm]?js$/, '');
    // a bare program name or one inside node_modules; `test/mocha/setup.js` is a file, not the runner
    const program = !norm.includes('/') || /(?:^|\/)node_modules\//.test(norm);
    if (!program) continue;
    if (BIN_RUNNER[b]) return BIN_RUNNER[b];
    if (b === 'ts-mocha' || b === 'mocha-parallel-tests' || b === 'electron-mocha') return 'mocha';
    if (b === 'react-scripts' || b === 'craco' || b === 'react-app-rewired') return w.includes('test') ? 'jest' : 'unknown';
  }
  const first = (w[0] ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  if ((first === 'node' || first === 'tsx' || first === 'c8' || first === 'nyc') && w.includes('--test')) return 'node';
  return 'unknown';
}

/** The script another script hands over to (`npm run test:unit`, `yarn test:unit`, `pnpm test:unit`), within the same package. */
function delegated(words: string[], scripts: Record<string, unknown>): string | undefined {
  const w = stripEnv(words);
  const pm = w[0];
  if (pm !== 'npm' && pm !== 'pnpm' && pm !== 'yarn' && pm !== 'bun') return undefined;
  const rest = w.slice(1);
  if (rest.some((t) => /^(?:-w|--workspace|--workspaces|-ws|--filter|--prefix|-C|--dir|-r|--recursive)/.test(t))) return undefined;
  if ((rest[0] === 'run' || rest[0] === 'run-script') && rest[1]) return rest[1];
  if (/^(?:test|t|tst)$/.test(rest[0] ?? '')) return 'test';
  if (pm !== 'npm' && rest[0] && typeof scripts[rest[0]] === 'string') return rest[0];
  return undefined;
}

function fromScript(scripts: Record<string, unknown>, name: string, depth = 0): { runner: DetectedRunner; body: string; notLast?: boolean } | undefined {
  const body = scripts[name];
  if (typeof body !== 'string' || !body.trim() || depth > 3) return undefined;
  const segs = scriptSegments(body.trim());
  for (let i = segs.length - 1; i >= 0; i--) {
    let hit: { runner: DetectedRunner; body: string; notLast?: boolean } | undefined;
    const direct = runnerOfWords(segs[i]);
    if (direct !== 'unknown') hit = { runner: direct, body: body.trim() };
    else {
      const sub = delegated(segs[i], scripts);
      const inner = sub && sub !== name ? fromScript(scripts, sub, depth + 1) : undefined;
      if (inner) hit = { runner: inner.runner, body: inner.body, ...(inner.notLast ? { notLast: true } : {}) };
    }
    if (hit) return i === segs.length - 1 ? hit : { ...hit, notLast: true };
  }
  return undefined;
}

const CONFIG_FILES: Array<[DetectedRunner, string[]]> = [
  ['vitest', ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs', 'vitest.config.cjs', 'vitest.workspace.ts', 'vitest.workspace.js']],
  ['jest', ['jest.config.js', 'jest.config.ts', 'jest.config.mjs', 'jest.config.cjs', 'jest.config.json']],
  ['mocha', ['.mocharc.json', '.mocharc.js', '.mocharc.cjs', '.mocharc.mjs', '.mocharc.yml', '.mocharc.yaml', '.mocharc.jsonc', 'test/mocha.opts']],
  ['ava', ['ava.config.js', 'ava.config.mjs', 'ava.config.cjs']],
  ['playwright', ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs']],
];

const DEP_RUNNER: Array<[string, DetectedRunner]> = [
  ['vitest', 'vitest'],
  ['jest', 'jest'],
  ['mocha', 'mocha'],
  ['ava', 'ava'],
  ['tap', 'tap'],
  ['@playwright/test', 'playwright'],
];

/**
 * The test runner of one package. `exists(rel)` says whether a file is there, relative to the package folder.
 * `script` is the script to read (default `test`).
 */
export function detectTestRunner(pkg: RunnerPackage | null | undefined, exists: (rel: string) => boolean, script = 'test'): RunnerDetection {
  const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const s = fromScript(scripts, script);
  if (s) return { runner: s.runner, from: 'script', why: `the ${script} script "${short(s.body)}"`, ...(s.notLast ? { notLast: true } : {}) };
  const found: Array<{ runner: DetectedRunner; why: string }> = [];
  for (const [runner, files] of CONFIG_FILES) {
    const f = files.find((x) => exists(x));
    if (f) found.push({ runner, why: f });
  }
  if (pkg && pkg.jest && typeof pkg.jest === 'object' && !found.some((x) => x.runner === 'jest')) found.push({ runner: 'jest', why: 'the "jest" block in package.json' });
  if (pkg && pkg.mocha && typeof pkg.mocha === 'object' && !found.some((x) => x.runner === 'mocha')) found.push({ runner: 'mocha', why: 'the "mocha" block in package.json' });
  if (pkg && pkg.ava && typeof pkg.ava === 'object' && !found.some((x) => x.runner === 'ava')) found.push({ runner: 'ava', why: 'the "ava" block in package.json' });
  // a unit runner beats playwright (end-to-end) when both are configured
  const unit = found.filter((x) => x.runner !== 'playwright');
  if (unit.length === 1 || (found.length === 1 && !unit.length)) {
    const one = unit[0] ?? found[0];
    return { runner: one.runner, from: 'config', why: one.why };
  }
  if (!found.length) {
    const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
    const have = DEP_RUNNER.filter(([name]) => name in deps);
    const unitDeps = have.filter(([, r]) => r !== 'playwright');
    if (unitDeps.length === 1) return { runner: unitDeps[0][1], from: 'dependency', why: `${unitDeps[0][0]} is the only test runner in package.json` };
  }
  return { runner: 'unknown', from: 'none', why: typeof scripts[script] === 'string' ? `the ${script} script "${short(String(scripts[script]))}" names no known test runner` : `no ${script} script` };
}

function short(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > 60 ? t.slice(0, 59) + '…' : t;
}
