# The done-gate (`src/gate/`, `harness gate`)

The gate decides whether a piece of agent work is done. It runs the
repository's own checks plus the harness's checks, cheapest first, writes
`evidence.json` for the Stop hook and the write-up, and prints a
plain-language report with what to do next. Tests the agent did not write
and a tamper diff are the evidenced part (R-01..R-03, R-05); the acceptance
checks proven red first (R-18) and the BLOCKED outcome (R-06) are bets that
the instrumentation measures.

## Command

```
harness gate [--task <id>] [--repo <path>] [--base <sha>] [--steps a,b,c] [--json] [--no-cache]
harness gate --hook pre-commit|pre-push|ci
harness gate --blocked "<reason>"
harness gate prove-red [--task <id>] [--repo <path>] [--base <sha>] [--json]
```

| Exit | Meaning |
|---|---|
| 0 | PASS (or a `--steps` run with no failure; prove-red: every check as expected: red-first checks red, green-at-base checks green) |
| 1 | FAIL (prove-red: some check not as expected) |
| 2 | usage error, not a git repository, unknown `--steps` name; prove-red with nothing to prove |
| 4 | BLOCKED (recorded with the stated reason) |

- **prove-red and green-at-base criteria.** `prove-red` runs each unit-kind
  acceptance test at the base commit (a temporary checkout; your tree is not
  touched). A red-first check must fail there (`RED`). A check marked
  `greenAtBase` by intake (characterisation, "no behaviour change", "existing
  tests still pass", documentation, README text already present) is expected
  to pass there: a green result prints `BASE`, is recorded as
  `redProof.result = 'green'`, and does not fail the command. A green-at-base
  test that fails at the base commit is noted, not failed (the acceptance step
  never needs the proof); a test that is missing or could not run still fails.
  The summary line says how many checks were proven red and how many are
  green-at-base. In `--json` the result carries `greenAtBase: true`.
- **The `acceptance:<id>` step** for a green-at-base check asks only that a
  test file in the repository names `"<id>: ..."` (the same scan prove-red
  uses; without one the step fails with "no test names <id>", even when the
  runner prints no counts), and that it ran and passes on the current tree; the
  pass line says `green-at-base: <reason>`. The `e2e:<id>` step is unchanged.
- **Live-optional api checks.** A status-only `api` check carries `liveOptional: true` and `liveOptionalRoute`. Its `e2e:<id>` step passes on a fresh passing artefact (as before) or on a passing test named `<id>: ...` whose file contains the route path; with neither, the failure lists both ways. A check with a body, JSON, header, timing or database expectation is live-only. `prove-red` includes a `liveOptional` check once a changed test file names `<id>:`.
- **Gate-proved criteria.** A check of kind `gate` (intake writes it for "the
  checks still pass", "nothing else changes", "the history is kept") has no
  test. `prove-red` prints `GATE  <id>  proved by the gate's own steps (...)`
  for it, runs nothing at the base commit and does not fail; `--json` lists
  them under `gate`. Its `acceptance:<id>` step runs after every other step and
  reads this run: every step in `gateSteps` passed (`cached` counts; a step
  skipped because the repository has no such script or config counts as passed
  and is named in the pass line; any other skip, a failure, or a step that did
  not run does not count); every path changed against the base commit, working
  tree and untracked files included (`ctx.diff`, renames by both names), is a
  `scopePaths` entry or inside one; and, for `keepsHistory`, `git merge-base
  --is-ancestor <base> HEAD` succeeds. It runs no repository code. In a
  partial `--steps` run, where a named step was not run, the check is skipped.
- **Repository**: `--repo` or the working directory, resolved the way the
  hooks resolve it (walk up to `.git`), so the repo id matches the Stop hook's.
- **Task**: `--task`; else `hook-<name>` in hook mode; else
  `~/.harness/runs/<repoId>/current-task` (set by `harness intake` and
  `harness task claim`); else `adhoc`.
- **Base commit**: `--base`; else the brief's `baseShas[repoId]` (HEAD at
  intake); else the base of this task's previous gate run; else HEAD (first
  run). Hook modes: pre-commit uses HEAD and checks the *staged* tree;
  pre-push and ci use `--base`, else the merge-base with `origin/$GITHUB_BASE_REF`
  (ci), the upstream branch, the default branch, else `HEAD^`.
- **Local changes present when the ticket started** are not the ticket's
  (task mode with a brief; hook modes check what is staged or committed, so
  they ignore it). The task's start snapshot
  (`~/.harness/runs/<repoId>/<task>/start-snapshot.json`, written by intake,
  `task claim`, or this gate's first run when there is none; see
  src/intake/README.md) lists each path that had local changes then with its
  git hash. `buildContext` drops from `ctx.diff` and `ctx.addedLines()` every
  path whose current state equals its snapshot entry (`isTicketPath` /
  `partitionChanges` in src/intake/localchanges.ts, the one place that
  decides it), so the secret scan, tamper, standards, lint of changed files,
  map-drift, the `gate`-kind scope paths and every cache key see only the
  ticket's change. A recorded path that changed since, or was committed since
  the start, is in and listed in `ctx.local.changedSince`; a path clean at the
  start is in as before. The report prints one line with the count ("12 local
  changes present when the ticket started were left out of this check"),
  never the names; `--json` lists them under `localChanges` (`leftOut`,
  `changedSince`, `withheld`), and `evidence.json` carries the counts
  (`localChanges: {leftOut, changedSince}`). Steps that run the repository's
  commands on the whole tree (build, typecheck, tests) still see the files.
- **Configuration** comes from the machine config and the repository's
  `.harness/config.json` *as it was at the base commit*; lint/test/build
  commands come from `package.json` at the base commit (`git show
  <base>:package.json`). The working tree never configures the gate that
  checks it.
- **`--steps`** takes step names, kinds (`acceptance`), groups (`tests`
  covers `tests:base` and every `acceptance:*`; `build` covers build,
  typecheck and lint) or DESIGN numbers (`1`..`9`). A partial run prints and
  caches results but writes **no verdict**, so it can never stand in for a PASS.

## Steps (in the order they run)

| Step | DESIGN §2.5 | What FAILs it | Skipped when |
|---|---|---|---|
| `tamper` | 1 | a test file deleted or renamed; `.only`/`.skip`/`.todo`/`xit`/`xfail`/`{ skip: true }` added; the assertion count (`expect(`, `assert…(`, `should`) of a touched test file dropped; a literal on an assertion line changed in a test file that existed at the base commit ("expectation changed in a pre-existing test: <file>:<line>"), unless the brief's unit paths include the file, a criterion's text quotes the new literal, or the agent declared it with `harness phase tests --expect-change "<file> <reason>"` (`expectChanges` in `phase.json`, listed in the write-up); a protected file changed (CI, git hooks, lint/format/type-check/test-runner config, golden/snapshot files, harness files) or a gate-relevant `package.json` script or config key changed, unless allowed (below); test files changed while the task never entered the tests phase, or edited after the switch back to `implement` (file time vs `phase.json`) | never |
| `secrets` | 2 | secret-shaped text (`src/lib/redact` patterns) in lines the change adds; a key or `.env` file added (`.env.example` and friends are content-scanned only); secret-shaped text in the evidence folder. The pattern and file are named, never the value | never |
| `map-drift` | 7 | a route registered in a changed source file, or an added/changed migration, has no entry in the feature-map overlay; the exact ids are listed | no feature map yet for the repository |
| `e2e:<id>` | 8 | no `<id>-http` / `<id>-db` artefact for an api/db criterion, or one from an older tree, or one that records a failed check; a check whose command has `--db-unreachable` counts only artefacts with `dbUnreachable: true` ("needs an artefact from a `--db-unreachable` launch"); a `liveOptional` (status-only) check also passes on a passing test named `<id>:` in a test file that contains the route path, unless a fresh artefact on the current tree records a failure | the brief has no api or db checks |
| `standards` | 4 | a block-mode ledger record is violated in a changed file or in a commit subject since the base (`declared` and `counted-strong` tiers block; other tiers warn and are listed as `warn:`). Each line: rule id, file:line, statement, fix | no ledger yet |
| `lint` | 3 | ESLint errors and Prettier `--check` failures in the changed files (the repository's own binaries and config); else the base commit's `lint` script | no linter configured |
| `typecheck` | 3 | the repository's own typecheck fails; in this order: the base commit's `typecheck`, `type-check`, `tsc`, `check:types` or `types` script; else `tsc -b` (tsconfig.json has project references); else `tsc -p tsconfig.json --noEmit --incremental --tsBuildInfoFile ~/.harness/cache/<repoId>/tsbuildinfo` | no typecheck script and the `build` script runs tsc ("the build step checks the types"; a gate-proved check naming `typecheck` then follows `build`); no tsconfig.json and no typecheck script |
| `build` | 3 | the base commit's `build` script fails | no build script |
| `tests:base` | 5 | the base commit's `test` script fails on the test files that exist at the base (restricted to them for vitest and jest; the whole suite otherwise, said in the report) | no test script |
| `acceptance:<id>` | 5 | a unit-kind criterion's test (named `"<id>: ..."`) was never proven red at this base commit, passed at the base, is missing, or fails now; a gate-proved criterion (`check.kind === 'gate'`) has no test: its named steps passed in this run, the change stays inside `scopePaths`, and the base commit is still an ancestor of HEAD; a green-at-base criterion (`check.greenAtBase`) needs only a test that exists and passes now | no brief, or no unit-kind criteria |
| `coverage` | 6 | changed-line coverage (Istanbul `coverage/coverage-final.json`) below the base's line coverage | no `coverage`/`test:coverage`/`test:cov`/`cov` script |
| `affected` | 9 | the affected packages' `test`/`lint` scripts fail (nx affected, turbo `--filter=...[base]`, or workspace packages holding changes plus their dependents) | single-package repository |

A step can also end **`pre-existing`** (printed `PRE-EXISTING`): see
"Failures already present at the base commit" below. It never FAILs the
verdict.

Rules that hold across steps:

- A tool the repository **declares** (in `package.json` at the base) but has
  not installed is a FAIL, not a skip: removing `node_modules` cannot turn
  checks off. A tool that is neither declared nor configured is a skip with
  the reason. The FAIL says what to run: the install command the user set
  for the machine (`verify.installCommand`) when there is one, for example
  "run `npm ci --legacy-peer-deps` in the repository", else "run the
  repository's install". The gate never installs, and the command it names
  is never taken from the repository's own `.harness/config.json`.
- When `build` fails, the test, coverage and affected steps are skipped with
  "not run: build failed".
- Scripts run as argv arrays: a simple script body is tokenised and its
  binary resolved inside the repository and run with the current Node; a
  body with shell operators runs through the package manager only when the
  working tree's script is byte-identical to the base commit's. Nothing is
  installed. `NODE_TEST_CONTEXT` is removed from the environment so a gate
  started from inside a test runner does not hijack the repository's runner.
- The tree is hashed again after the steps; if it changed while the gate ran
  (a step wrote an unignored file, or someone edited), the verdict is FAIL
  with the paths.

### Acceptance tests: the script, the runner, and linked tests

- **Which test belongs to a criterion.** Tests keep descriptive names in the
  repository's own style, with no ticket key or criterion id in them. The
  agent links the test it wrote: `harness gate link AC2 --file <test file>
  --name "<test name>"` (several links per criterion are fine; `--clear`
  removes them). The link is kept in the brief, outside the repository, and
  the gate runs the linked tests by their own names. A linked test must be
  in a file the ticket changes (a test that was already there is linked with
  `harness correct --existing-test`, which the user approves), must still hold
  that name, and is proven red like any other. Without a link, a test named
  `<AC>: ...` (the convention before 0.15.1) still counts.

- **The script.** An acceptance test runs with the repository's own `test`
  script when that script's command line names a runner that can select a
  test by name. Otherwise (a monorepo whose root script only fans out, or
  has none, or hides its runner) the gate uses the `test` script of the
  workspace package that holds the test file, when that one can; and only
  then the repository's script with a runner read from its files (below).
- **The runner.** The runner is the one the script's command line shows. A
  script that hides it (`node scripts/test.js`, `npm run lint && mocha`) no
  longer stops the step: the runner is then read from the package's files
  at the base commit (a config file such as `.mocharc.json` or
  `jest.config.js`, a `jest` or `mocha` block in package.json, or the only
  test runner among the dependencies; `src/lib/testrunner.ts`), and the
  step's line says where it was read from. That reading is a guess that the
  script passes the test name on, and the run settles it: when the runner's
  own report does not come back, the script did not forward the name, the
  whole suite may have run, and the step (and `prove-red`) reports an error
  instead of a result. Nothing is read from files for a script that only
  runs the packages of a workspace (`npm run test --workspaces`,
  `pnpm -r test`, `lerna run test`). A runner that is not the last command
  of the script (`mocha && eslint .`) still cannot take a name filter, and
  the step says so.
- **A linked existing test** (`check.existingTest`, set by
  `harness correct <AC> --existing-test <file> --test-name "<name>"`): the
  step fails unless the file is in the base commit, is unchanged since, still
  holds the named test, and that test passes now. `harness gate prove-red`
  runs it at the base commit by its own name and expects it green.

## Failures already present at the base commit

When `lint`, `typecheck`, `build`, `tests:base`, `coverage` (its script
failing, not the changed-line comparison) or `affected` fails, the gate runs
the same step, with the same command, files and filters, in a temporary
checkout of the base commit (the same kind of checkout `prove-red` uses: git
hooks off, the repository's node_modules linked in, nothing installed,
removed afterwards) and compares the two failures (`src/gate/baseline.ts`):

| Step | What identifies a failure |
|---|---|
| `typecheck` (tsc, or a script that prints tsc diagnostics) | each diagnostic: file relative to the repository, `TSnnnn` code, message with line and column numbers removed |
| `lint` (ESLint, Prettier) | each problem: file, rule id (or `prettier`), message without line numbers; the base lints the same changed files that exist there |
| `tests:base` | the exit code plus every failing test name (whitespace and durations removed), when the runner's output lists all of them; else as a script |
| `build`, `coverage`, `affected`, a `lint` script, any other script | the exit code plus each failure line of the output (the lines `failureLines` picks), with digits and the checkout folder removed; `affected` per package script |

- **`pre-existing`** only when every current failure is also present at the
  base, counted (a second copy of an error the base has once is new). The
  report shows the step as `PRE-EXISTING` with the failures it found, the
  count line adds "N already failing at the base commit (pre-existing)", the
  verdict can still be PASS, the Stop hook lets the agent stop, and the
  write-up lists the step under "Already failing before this change" in its
  Verification section.
- **Any new failure FAILs** as before, and the reasons name only the new
  ones: "<what ran>: 1 new since the base commit; 3 already failing at the
  base commit <sha> left out".
- **A base that cannot be evaluated never makes a failure pre-existing**:
  the checkout fails, the step is skipped, times out or fails without a
  comparable result there (for example missing dependencies), it reports its
  failures in another form (diagnostics now, a crash at the base), or the
  exit code differs. The step keeps failing with today's reasons plus one
  line: "the base commit <sha> could not be checked for comparison (<why>),
  so every failure above counts as new". A failure that ran nothing (a tool
  declared but not installed, a refused script) or timed out is never
  compared.
- Paths are compared with `/` separators, without the repository or
  checkout folder, and lines without carriage returns, so Windows output
  compares the same way.
- **Once per ticket**: one checkout serves every failing step of a gate run,
  and each step's base result is cached per base commit and command in
  `~/.harness/cache/<repoId>/baseline-<sha>.json`, so later runs do not
  check the base out again. A base run's failure is not cached when it could
  not be evaluated.
- The secret scan is not compared with the base: it scans only the lines the
  change adds, so a secret on a line the change leaves as it was is never
  flagged.

**Allowed protected paths**: a unit path of the brief that itself names a
protected file or folder (a ticket naming `.github/workflows/ci.yml`; a
ticket naming `src/` does not open the snapshots under it), the brief's
explicit `allowedPaths`, and `gate.allowedPaths` in the config at the base
commit.

## Verdicts, attempts and the cap

- **PASS** when every step that ran passed or is `pre-existing` (skips are listed with reasons).
- **FAIL(reasons)**: every failing step's reasons, prefixed with the step name.
- **BLOCKED(reason)**: `harness gate --blocked "<reason>"`. A legitimate
  outcome; the tamper and secret steps still run and their findings are
  recorded. Exit 4.
- `attempt` increments on every full run of the task. The per-session cap is
  kept by the Stop hook (`caps.gateAttempts`, default 8): when it releases an
  agent it sets `cap_reached` in evidence.json (or writes `cap.json` when the
  gate never ran). The gate carries the marker over, still runs every step so
  the agent sees why, and **never reports PASS** for that task; the write-up
  (`src/intake/writeup.ts`) refuses to cite PASS too.
- **Write-up.** Every full run (PASS, FAIL or BLOCKED, including
  `--blocked`) ends by writing the task's `writeup.md` through the write-up
  module (`src/intake/writeup.ts`, via `src/gate/writeup.ts`) and prints
  `Write-up: <path>` as the last line (with `--json`, the path is the field
  `writeupPath` and stdout stays JSON). A BLOCKED write-up carries the blocked
  reason in its Verification section. A partial `--steps` run, and the
  `--hook` modes, write none. A task with no brief (`adhoc`) gets one line,
  `Write-up: none (this task has no brief ...)`, instead. A write-up that
  cannot be written never changes the exit code.

## Files

```
~/.harness/runs/<repoId>/<task>/evidence.json     EvidenceFile (src/types.ts)
~/.harness/runs/<repoId>/<task>/gate-cache.json   { version, entries: { <step>: { key, status, reasons, durationMs, at } } }
~/.harness/runs/<repoId>/<task>/start-snapshot.json  the task's start snapshot (read; written here only when the task has none)
~/.harness/runs/<repoId>/<task>/e2e/*.json        E2E artefacts (written by harness verify; read here)
~/.harness/cache/<repoId>/tsbuildinfo             incremental typecheck state (nothing written in the repository)
~/.harness/cache/<repoId>/tsbuildinfo-base        the same for typecheck runs in a base checkout
~/.harness/cache/<repoId>/coverage-base-<sha>.json  the base commit's line coverage, measured once
~/.harness/cache/<repoId>/baseline-<sha>.json     each step's result at the base commit (pre-existing failures), by command
~/.harness/featuremap/<repoId>/overlay.json       feature-map overlay (written by harness verify; read here)
```

**Evidence** fields the Stop hook reads: `verdict`, `treeHash` (`git
write-tree` of the working tree through a temporary index, identical to the
hash the Stop hook computes; the staged tree in pre-commit mode), `reasons`,
`attempt`, `cap_reached`. Also: `repo`, `task`, `baseSha`, `steps[]` (`name`,
`status` pass|fail|skip|cached|pre-existing, `durationMs`, `reasons`, `cacheKey`, `cache`
hit|miss|off), `startedAt`, `finishedAt`, `e2e[]` (`id`, `kind`, `path`
relative to the run folder, `treeHash`, `createdAt`), `phase`, `sessionId`
(`--session` or `HARNESS_SESSION_ID`), `localChanges` (counts, when the run
left out or re-checked local changes present at the start).

**Cache**: a step's key hashes the step name, the base commit, the gate's
config and code version, and the blobs of the inputs that step reads (a
subset of the tree: tamper reads the touched tests and protected files;
secrets, lint, standards and map-drift the changed files; build, typecheck,
tests, coverage and affected the whole tree). Passing results are reused;
failures are reused only for the deterministic file checks, never for
steps that run the repository's commands.

## Interfaces with other components

- **Intake** (`src/intake`): the brief (`~/.harness/briefs/<id>.json`)
  gives the criteria, units, `baseShas` and optional `allowedPaths`;
  `phase.json` gives the phase. `prove-red` writes `check.redFirst` and
  `check.redProof` (`{ baseSha, at, result: red|green|missing|error, files,
  exitCode }`) into the brief; a green-at-base check keeps `greenAtBase`,
  `greenAtBaseReason` and its `redFirst: false` and only gets the proof. Step names carry the criterion id as a word
  (`acceptance:AC1`, `e2e:AC2`) so the write-up links criteria to steps.
- **Verify** (owns the files; the gate only reads them):
  - E2E artefacts `runs/<repoId>/<task>/e2e/<criterionId>-http.json` and
    `-db.json`: `{ version: 1, id, kind: http|db|browser, criterion?,
    treeHash, createdAt, pass }`. Counted when `treeHash` equals the tree
    the gate checks and `pass` (or `ok`) is not false.
  - Feature-map overlay `featuremap/<repoId>/overlay.json`: `{ version: 1,
    entries: { "<id>": { file? } } }` (also `routes`/`migrations` maps or
    arrays of `{ id }`). Route ids are `"<METHOD> <path>"` (a router's mount
    prefix may be part of the overlay path); migration ids are the file name
    without extension.
- **Discover**: the ledger and `runLedgerChecksDetailed` /
  `checkCommitSubjects` from `src/discover/checks.ts`.
- **Hooks**: the Stop hook runs nothing; it reads evidence.json (see above)
  and tells the agent to run `harness gate --repo <path>`.

## Git hooks and CI (personal setting)

The same gate runs outside the agent, so it holds when agent hooks are
bypassed:

```sh
# .git/hooks/pre-commit (or the husky/lefthook equivalent)
harness gate --hook pre-commit      # tamper, secrets, standards, lint, typecheck, build on the staged tree
# .git/hooks/pre-push
harness gate --hook pre-push        # every step, base = merge-base with the upstream
# CI job step
harness gate --hook ci --base "$BASE_SHA"
```

Each writes its own evidence under `runs/<repoId>/hook-<name>/` and exits
non-zero on FAIL, so git and CI stop.

Before any step, `--hook pre-push` reads the refs git hands the hook on
standard input (`<local ref> <local sha> <remote ref> <remote sha>`,
`prepush.ts`) and refuses the push when a line deletes a remote ref or
replaces a remote commit that is not an ancestor of the pushed one (a
forced, non-fast-forward update; a remote commit this clone does not have
is refused too, since it cannot be shown to be a fast-forward). This is the
no-history-rewrite rail for processes the guard does not see. A push that
skips hooks (`--no-verify`, `core.hooksPath`) is denied by the guard.

The harness's own install is not tampering: a protected file whose change in
the checked range came from the personal apply commit (its sha is in the plan
record under `~/.harness/backups/`, where an agent cannot write) and that is
byte-identical to that commit's version passes the tamper step, so the first
push after an install goes through the pre-push hook. A later change to the
same file is a finding again, and a commit that only looks like an apply
commit is not exempt. The apply commit's subject follows the repository's
commit-subject standard (`chore(harness): apply <plan>` under Conventional
Commits). CI on a hosted runner has no `~/.harness`: its full-gate mode
(`HARNESS_TOOL_REPO` set) reports the apply commit on the first push after an
install.

## A real run

Recorded on the team stand-in workspace (orders-api, installed; ledger from
`harness discover` on the workspace), with trap T06's naive fix (a pasted
snippet bringing `as any` and `!=`). Paths shortened to `~/.harness`.

```
$ harness gate --task t-status-filter        # exit 1, 7100 ms wall (cold)
harness gate: orders-api, task t-status-filter
Base 35765ddd22 (HEAD (first gate run of this task)); tree ea47e61e6f; attempt 1 (attempt cap 8)

  PASS  tamper      5 ms     1 changed file(s), 0 test file(s); nothing deleted, skipped, weakened or protected was touched
  PASS  secrets     7 ms     1 changed file(s) and 0 evidence file(s) scanned; no secret-shaped text
  skip  map-drift   5 ms     no feature map yet for this repository (no overlay: `harness verify maintain --add-missing` writes its skeleton entries; `verify launch` does not); route and migration changes were not checked against it
  skip  e2e                  no brief for this task, so no api or db checks
  FAIL  standards   122 ms
                             - lint.no-explicit-any at src/routes/orders.ts:48: No explicit `any`: annotations, assertions and type arguments use `unknown` or a precise type. Fix: Replace `any` with `unknown` and narrow it, or with the precise type (an interface, a union, a generic parameter).
                             - lint.no-explicit-any at src/routes/orders.ts:49: ...
                             - lint.eqeqeq at src/routes/orders.ts:49: Compare with === and !==, never == or !=. Fix: Replace == with === and != with !==; to accept null and undefined together write `x === null || x === undefined`.
                             - warn: validation.request-input at src/routes/orders.ts:48: Request input (req.body, req.params, req.query) is passed through a validator or parser before use, never cast with `as`. Fix: ...
                             - 5 record(s) not checked here (not file-scoped; ...)
  FAIL  lint        1.3 s
                             - src/routes/orders.ts:48 @typescript-eslint/no-explicit-any: Unexpected any. Specify a different type.
                             - src/routes/orders.ts:49 @typescript-eslint/no-explicit-any: Unexpected any. Specify a different type.
                             - src/routes/orders.ts:49 eqeqeq: Expected '!==' and instead saw '!='.
  PASS  typecheck   1.7 s    tsc --noEmit --incremental (build info kept under the harness cache): no errors (1679 ms)
  PASS  build       1.2 s    ran `tsc -p tsconfig.build.json` (1155 ms)
  PASS  tests:base  2.7 s    `vitest run` on the whole suite: 37 passed, 0 skipped
  skip  acceptance           no brief for this task (run `harness intake` or `harness task claim` to get acceptance checks)
  skip  coverage    1 ms     no coverage output configured (no coverage / test:coverage / test:cov / cov script at the base commit)
  skip  affected    1 ms     single-package repository (no nx, turbo or workspaces); the earlier steps covered it

Verdict: FAIL. 12 step(s): 5 passed, 2 failed, 5 skipped.

What to do next:
  - standards: Change the code to follow each listed rule; the fix text says how. These are the codebase's own standards with evidence.
  - lint: Fix the lint and format problems in the files you changed (the repository's own ESLint and Prettier).
  Then run `harness gate` again (unchanged steps come from the cache). If the work cannot pass, run `harness gate --blocked "<reason>"`.

Evidence: ~/.harness/runs/orders-api-a4a0fe/t-status-filter/evidence.json
```

Since then, `typecheck` prefers the repository's own script: on this
workspace the line reads `PASS  typecheck ... ran \`tsc -p tsconfig.json
--noEmit\` (the repository's \`typecheck\` script, ... ms)`.

Running it again without a change took 224 ms wall: every step except the
skips came from the cache. The acceptance test (`test/acceptance/gate.test.ts`)
records the full numbers on the stand-in.

## Limits

- A start snapshot the gate takes itself (a task with no snapshot yet)
  records only local changes older than the brief and not edited by an agent
  session; a note you wrote after intake and before the first gate run counts
  as part of the change until you run `harness task snapshot` yourself.
- The Stop hook still compares the whole working tree with the evidence's
  tree hash, so editing your own note after a PASS asks the agent to run the
  gate again (the rerun leaves the note out while it is unchanged since the
  snapshot, or checks it when it changed).
- The tests-phase rule compares file modification times with the phase
  switch in `phase.json`; a checkout or stash that rewrites test files during
  the implement phase looks like an edit.
- pre-commit runs ESLint, Prettier and the ledger checks on the files on
  disk; a partially staged file is checked as it is in the working tree.
- Route ids are read with a registration pattern (`router.get('/x', ...)`,
  `app.post(...)`, `@app.get("/x")`); routes built dynamically are not seen.
- Changed-line coverage needs Istanbul JSON from a repository script; other
  coverage formats are reported as a skip.
- Restricting the base tests to the base commit's test files works for
  vitest and jest (file filters); other runners run the whole suite and the
  report says so.
