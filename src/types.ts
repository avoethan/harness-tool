/**
 * Shared contracts for the harness. Every module imports from here.
 * Add a type here only when two or more modules share it; module-private
 * types stay in the module. Keep this file dependency-free.
 */

export type Setting = 'team' | 'personal';
export type AgentId = 'devin' | 'claude' | 'codex';
export const ALL_AGENTS: AgentId[] = ['devin', 'claude', 'codex'];

/** Hook events the harness handles. Names follow the agents' own spelling. */
export type HookEvent =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop'
  | 'SubagentStop'
  | 'TaskCompleted'
  | 'SessionStart'
  | 'SessionEnd'
  | 'UserPromptSubmit'
  | 'PreCompact'
  | 'PostCompaction'
  | 'ConfigChange';

// ---------------------------------------------------------------------------
// Configuration (~/.harness/config.json)
// ---------------------------------------------------------------------------

export interface HarnessConfig {
  version: 1;
  setting: Setting;
  agents: AgentId[];
  /** Absolute. Team: the parent folder holding the repos. Personal: the repo itself. */
  workspaceRoot: string;
  repos: RepoRef[];
  db: DbConfig;
  /** MCP servers the agent may call, each with the targets it may reach. Everything else is denied. */
  mcp: { allowedServers: Record<string, string[]> };
  caps: Caps;
  /** Extra folders holding instruction files or skills (assess --include). */
  include: string[];
  reviews: { source: 'github-api' | 'pasted' | 'none' };
  /** `harness verify` settings (optional; every DB identity it names is still checked against `db.allowlist`). */
  verify?: VerifyConfig;
  /** Done-gate settings (optional; see src/gate/README.md). */
  gate?: GateConfig;
  /** Landing settings (optional, personal setting; see src/land/README.md). */
  land?: LandConfig;
  /** Jira settings for `harness intake --jira`, `--jira-next` and `harness jira` (optional; machine config only; never the token). */
  jira?: JiraConfig;
  /** GitHub settings for `harness github`, `reviews fetch`, the learning loop and `pr open` (optional; machine config only; never the token). */
  github?: GithubConfig;
  /** Intake settings (optional). */
  intake?: IntakeConfig;
  /** Standards settings (optional): how often the end-of-ticket cycle asks for a fresh discovery. */
  standards?: StandardsConfig;
  /** Learning-loop settings (optional): whether reviewed agent-authored items apply on their own. */
  learn?: LearnConfig;
  /** Working copies for tasks that would share a repository folder (optional; machine config only; see src/intake/workcopy.ts). */
  worktrees?: WorktreesConfig;
  createdAt: string;
  updatedAt: string;
}

/**
 * When intake gives a task its own working copy (a git worktree on the task's branch) instead of the repository
 * folder. Read from the machine config only: the folder named here becomes one the agents may write in.
 */
export interface WorktreesConfig {
  /**
   * `auto` (default): a working copy is made when the repository folder is busy (another open task works there,
   * it has uncommitted changes, or it is on another open task's branch). `always`: every task gets one.
   * `never`: none is made; intake prints a warning that the folder is busy and why.
   */
  mode?: 'auto' | 'always' | 'never';
  /**
   * The folder the working copies are made in, as `<dir>/<repository>/<task>`: an absolute path outside the
   * harness home. Unset: the task-worktrees folder beside the harness home (`~/.harness-worktrees`).
   */
  dir?: string;
  /**
   * Git-ignored local files the app needs (`.env`, a local config), copied by the harness from the repository
   * folder into a new working copy: file-name patterns (`*` and `?`, no folder), matched by base name.
   * Unset: `[".env", ".env.*"]`. `[]` copies nothing.
   */
  copyFiles?: string[];
}

/**
 * Settings for `harness intake --jira <KEY>`, `--jira-next` (read a ticket) and `harness jira` (the user's comment,
 * create, update and token commands). Names of environment variables, never the values: the token is read from the
 * environment or from the file `harness jira token set` keeps (`~/secrets/jira.json`) at the moment of the request,
 * and is never stored in the config.
 */
export interface JiraConfig {
  /** https only; its host is the only host the command may call. */
  baseUrl?: string;
  /** Field id of a custom acceptance-criteria field, for example `customfield_10042`. */
  acceptanceField?: string;
  /** Environment variable holding the Atlassian account email (default HARNESS_JIRA_EMAIL). */
  emailEnv?: string;
  /** Environment variable holding the API token or personal access token (default HARNESS_JIRA_TOKEN). */
  tokenEnv?: string;
  /** `harness intake --jira-next`: a JQL string or a saved filter id (digits). */
  filter?: string;
  /** `harness jira create`: the default project key; also the default project of the Jira cache commands. */
  project?: string;
  /** `harness jira create`: the default issue type name (default "Task"). */
  followupType?: string;
  /**
   * Who sends `harness jira comment`, `create` and `update`: `prompt` (default) lets an agent run
   * them and asks the user in the agent's own permission prompt for the form that sends; `user`
   * denies them to agents (0.13 behaviour), so only the user runs them in a terminal.
   */
  agentWrites?: 'prompt' | 'user';
}

/**
 * Where GitHub is (`harness github`, `harness reviews fetch`, the learning loop, `harness pr open`). Read from the
 * machine config only, never from a repository's `.harness/config.json`: the host named here is the only host the
 * GitHub token is ever sent to. The token itself is never in the config (`harness github token set` keeps it in
 * `~/secrets/github.json`).
 */
export interface GithubConfig {
  /**
   * The web address of the GitHub server, for example `https://github.yourcompany.com` (GitHub Enterprise Server;
   * its API is `<baseUrl>/api/v3`). https only, a host name, no credentials, no path. Unset means github.com.
   */
  baseUrl?: string;
}

/**
 * Settings for `harness land` (personal setting). Read from the machine config and the repository's
 * `.harness/config.json` as it was on main before the landing, so a task cannot change how its own
 * landing is checked.
 */
export interface LandConfig {
  /**
   * The local CI command (`--ci local`): an argv array or one command line without shell features.
   * Runs in the landing checkout at the landed commit with CI=true; exit 0 is green. `{checkout}`,
   * `{sha}` and `{base}` are replaced by the checkout folder, the landed commit and main before the
   * landing. Without it the local CI is `harness gate --hook ci`.
   */
  ciCommand?: string[] | string;
}

/**
 * Settings for `harness verify`. Nothing here can widen the DB rail: the
 * server, the container and the source database of a snapshot must each
 * match an allowlist entry marked `test`. Never holds a password: only the
 * name of the environment variable that carries one.
 */
export interface VerifyConfig {
  db?: {
    /** `host[,port]` the services connect to (and a local sqlcmd uses). Default: the only server-wide test entry. */
    server?: string;
    user?: string;
    /** Name of the environment variable holding the password (never the password itself). */
    passwordEnv?: string;
    /** How sqlcmd is reached. `auto`: PATH first, then a running SQL Server container. */
    sqlcmd?: 'auto' | 'local' | 'docker';
    /** Absolute path of a local sqlcmd (default: found on PATH). */
    sqlcmdPath?: string;
    /** Container that runs SQL Server (docker mode). Default: the only running container of a SQL Server image. */
    container?: string;
    /** sqlcmd inside the container (default /opt/mssql-tools18/bin/sqlcmd). */
    containerSqlcmd?: string;
    /** `per-run` (default): create `test_<runId>` and drop it at cleanup. `existing`: use `database` as is (it must be marked test). */
    mode?: 'per-run' | 'existing';
    database?: string;
    /** Restore the run database from a snapshot: a server-side `.bak` path, or `db:<source database>` (copied with backup/restore or `clone:` for DBCC CLONEDATABASE). */
    snapshot?: string;
    /** Seed script (absolute, or relative to the entry repository). Default: `db/seed.sql`, `seed.sql`, `scripts/seed.sql`. */
    seed?: string;
    /** Migrations folder relative to each repository. Default: the conventional folders. */
    migrations?: string;
    /** Apply the migrations a snapshot does not hold (added or changed since the base commit, or whose tables are missing). Default true. */
    migrateAfterSnapshot?: boolean;
  };
  /**
   * How this machine installs a repository's dependencies, for example `npm ci --legacy-peer-deps`:
   * one command with its arguments (no shell operators, quotes or variables). The task skill names
   * it, the gate's "declared but not installed" messages name it, and the rendered permissions
   * allow it. Machine config only: a repository's own `.harness/config.json` never supplies it.
   */
  installCommand?: string;
  /** First port of the range the allocator probes (default 20000). */
  portBase?: number;
  /** How long a service may take to answer after start (default 90000). */
  readyTimeoutMs?: number;
}

export interface IntakeConfig {
  /**
   * Nobody answers questions during intake: a blocking question takes its
   * recommended option, recorded as an assumption in the brief and the
   * write-up, and the criterion is not held open (`harness config set
   * intake.unattended true`). Same as `--unattended` on every intake.
   */
  unattended?: boolean;
  /**
   * Who sets a criterion's check right with `harness correct` (machine config only):
   * `allow` (default): an agent corrects the repository, kind, method, route and status on its own; the brief
   *   and the write-up mark the correction as the agent's, and the corrected check is proven red again. The two
   *   forms that say "this is already done" (`--existing-test`, `--keeps-passing`) still wait for the user.
   * `prompt`: every correction by an agent waits for the user's approval at the agent's prompt.
   * `user`: only the user runs `harness correct`, in a terminal.
   */
  agentCorrections?: 'allow' | 'prompt' | 'user';
  /**
   * Intake remembers the user's answers and corrections and uses them in place of the same question later
   * (src/learn/answers.ts). `on` by default; `off` neither records nor uses them.
   */
  learn?: 'on' | 'off';
  /** How often the same answer must have been given before intake uses it without asking (default 2; 1 to 20). */
  learnAfter?: number;
}

export interface RepoRef {
  /** Stable id derived from the path (slug), never the user's wording. */
  id: string;
  path: string;
  name: string;
  packageManager?: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'unknown';
  isGit: boolean;
}

export interface DbConfig {
  allowlist: DbTarget[];
  markedAt?: string;
  /** sha256 of the allowlist as marked; the guard refuses to run when it does not match. */
  markedHash?: string;
}

export interface DbTarget {
  /** Hostname or host,port exactly as a client would be given it (case-insensitive). */
  server: string;
  /** Optional database name; absent means the mark covers every database on that server. */
  database?: string;
  /**
   * `test`: the agent may read and write. `read-only`: the agent may run only
   * inline SQL that the guard proves reads (src/guard/sqlreadonly.ts).
   * `not-test`: every database command is denied.
   */
  marked: 'test' | 'read-only' | 'not-test';
}

export interface GateConfig {
  /** Per-step timeout in milliseconds, keyed by step name (`build`, `typecheck`, `lint`, `tests`, `acceptance`, `coverage`, `affected`). */
  timeoutsMs?: Record<string, number>;
  /** Protected paths (CI, hooks, lint config, ...) the gate lets this repository change (globs or folders). */
  allowedPaths?: string[];
}

export interface Caps {
  turns: number;
  unitMinutes: number;
  ticketMinutes: number;
  gateAttempts: number;
  budgetUsd?: number;
}

export const DEFAULT_CAPS: Caps = { turns: 80, unitMinutes: 25, ticketMinutes: 60, gateAttempts: 8 };

/** Re-discovery cadence (D12): the end-of-ticket cycle asks for `harness discover --judgment` after this many tickets passed the gate since the last discovery. */
export interface StandardsConfig {
  /** Whole number of tickets, at least 1 (default 1: after every ticket). */
  rediscoverEvery?: number;
}

export const DEFAULT_STANDARDS = { rediscoverEvery: 1 } as const;

/** The learning loop (WS5): `autoApply: false` holds every reviewed agent-authored item for `harness learn review` instead of applying it. */
export interface LearnConfig {
  /** Default true. */
  autoApply?: boolean;
}

export const DEFAULT_LEARN = { autoApply: true } as const;

// ---------------------------------------------------------------------------
// Standards ledger (discover output)
// ---------------------------------------------------------------------------

export type Tier = 'declared' | 'counted-strong' | 'counted-majority' | 'review-derived' | 'single-source';

export type CheckType =
  | 'config'
  | 'eslint'
  | 'ast-grep'
  | 'semgrep'
  | 'dependency-cruiser'
  | 'knip'
  | 'sql-lint'
  | 'regex'
  | 'commitlint'
  | 'judgment';

export type CheckMode = 'block' | 'warn' | 'judgment';

export type StandardFamily =
  | 'lint'
  | 'format'
  | 'types'
  | 'naming'
  | 'layout'
  | 'sql'
  | 'tests'
  | 'errors'
  | 'logging'
  | 'api'
  | 'async'
  | 'imports'
  | 'validation'
  | 'commits'
  | 'ci'
  | 'safety'
  | 'other';

export interface LedgerRecord {
  /** Stable: `<family>.<slug>`; the same id across runs when the statement is the same. */
  id: string;
  /** One sentence, as a careful colleague would state the rule. */
  statement: string;
  family: StandardFamily;
  /** Repo ids the rule holds for; `['*']` for the whole workspace. Optional path globs narrow it. */
  scope: { repos: string[]; paths?: string[] };
  tier: Tier;
  /** 0..1 */
  confidence: number;
  evidence: Evidence;
  check: { type: CheckType; mode: CheckMode; ref?: string; fixText?: string };
  conflicts: Conflict[];
  provenance: Provenance[];
  history: { firstSeen: string; lastCounted: string; disputes: number };
}

export interface Evidence {
  /** Sites examined (for counted tiers) */
  sites: number;
  conforming: number;
  packages: number;
  examples: Example[];
  /** Free-form source refs, e.g. `eslint:.eslintrc.cjs`, `ci:.github/workflows/ci.yml#L12`. */
  sources: string[];
}

export interface Example {
  file: string;
  line: number;
  snippet?: string;
  conforms: boolean;
}

export interface Conflict {
  /** Narrowest unit where the alternative holds (repo id or path). */
  scope: string;
  statement: string;
  counts: { a: number; b: number };
}

export interface Provenance {
  kind: 'config' | 'ci' | 'hook' | 'doc' | 'agent-file' | 'count' | 'history' | 'review' | 'judgment';
  ref: string;
  quote?: string;
}

export interface ScannerStatus {
  name: string;
  available: boolean;
  version?: string;
  note?: string;
}

export interface SkippedItem {
  path: string;
  reason: string;
}

export interface Ledger {
  version: 1;
  generatedAt: string;
  workspaceRoot: string;
  records: LedgerRecord[];
  skipped: SkippedItem[];
  scanners: ScannerStatus[];
}

// ---------------------------------------------------------------------------
// Assessment (assess output)
// ---------------------------------------------------------------------------

export type Classification = 'KEEP' | 'CONVERT' | 'TRIM' | 'FIX' | 'SPLIT' | 'QUARANTINE';

export interface AssessFinding {
  /** Check id such as `R10`. */
  check: string;
  severity: 'high' | 'warn' | 'info';
  file: string;
  line?: number;
  message: string;
  agent?: AgentId;
  evidence?: string;
  /** `judgment` when the finding came from an imported judgment result; absent or `deterministic` otherwise. */
  provenance?: 'deterministic' | 'judgment';
}

export interface LineClassification {
  file: string;
  line: number;
  text: string;
  cls: Classification;
  reason: string;
  check?: string;
  /** First line of the paragraph / list item / code fence the line belongs to (the unit that was classified). */
  unitStart?: number;
  /** When the whole file is quarantined: the class the line would have had otherwise. */
  underlying?: Classification;
  provenance?: 'deterministic' | 'judgment';
}

export type AssessLevel = 'user' | 'workspace' | 'repo' | 'ancestor' | 'include';
export type LoadWhen = 'launch' | 'lazy' | 'never';

export interface AssessedFile {
  path: string;
  /** e.g. `instructions`, `rule`, `skill`, `hook-config`, `permissions`, `mcp`, `other`. */
  kind: string;
  bytes: number;
  lines: number;
  loadedBy: AgentId[];
  sha256: string;
  /** Where the file sits. */
  level?: AssessLevel;
  /** Short path for people: `~/...` or workspace-relative. */
  display?: string;
  /** Per agent: when it loads the file and why. */
  loads?: Partial<Record<AgentId, { when: LoadWhen; note: string }>>;
  /** The size limit that applies, in words. */
  limit?: string;
  /** e.g. `legacy (Cursor)`, `imported by Devin from .claude/`. */
  label?: string;
  /** Set when hidden Unicode or injection patterns were found: the whole file is QUARANTINE. */
  quarantine?: { checks: string[]; lines: number[] };
}

export interface SafetyRule {
  source: string;
  kind: 'deny-rule' | 'ask-rule' | 'git-hook' | 'ci-required' | 'never-sentence';
  text: string;
  /** Line in `source` when the rule came from a text file. */
  line?: number;
  /** Where it was promoted to (hook/permission/gate step), once apply ran. */
  promoted?: string;
}

/** One session an agent may start (one working folder) and what it loads at launch. */
export interface AssessLoadSession {
  cwd: string;
  bytes: number;
  lines: number;
  files: string[];
  /** Files over the agent's limit. */
  overLimit: string[];
  /** Codex: the file cut at the budget, and the files dropped after it. */
  truncated?: string;
  dropped?: string[];
}

export interface AssessLoadDetail {
  limit?: number;
  limitNote: string;
  sessions: AssessLoadSession[];
  /** Devin: everything it would load once every sub-repo was touched (launch + lazy rule files). */
  effective?: { bytes: number; lines: number; files: string[] };
}

export interface AssessReport {
  version: 1;
  generatedAt: string;
  files: AssessedFile[];
  findings: AssessFinding[];
  classifications: LineClassification[];
  safetyRules: SafetyRule[];
  loaded: Partial<Record<AgentId, { bytes: number; lines: number; files: string[]; limit?: number }>>;
  neverLoaded: string[];
  workspaceRoot?: string;
  setting?: Setting;
  agents?: AgentId[];
  loadDetail?: Partial<Record<AgentId, AssessLoadDetail>>;
  /** Formats or scanners that could not be read, and things that cannot be known offline. */
  notes?: string[];
  /** The `--include` folders in effect (absolute, sorted). */
  includes?: string[];
  /** Set by `harness assess --import-judgment`: `propose` and `install` reuse this report while it matches. */
  judgment?: AssessJudgmentStamp;
}

/**
 * What an assess report with an imported judgment describes (D12), so the
 * judgment is not lost between the setup chat and the install: `propose` and
 * `install` reuse the saved report while the workspace, setting, agents,
 * includes and the agent files the harness does not own are the same.
 */
export interface AssessJudgmentStamp {
  importedAt: string;
  /** The assess bundle merged into the report. */
  id: string;
  workspaceRoot: string;
  setting: Setting;
  /** Sorted. */
  agents: AgentId[];
  /** Absolute, sorted. */
  includes: string[];
  /** sha256 over `path` and `sha256` of the report's files that no manifest owns (src/assess/saved.ts). */
  filesSha256: string;
}

// ---------------------------------------------------------------------------
// Plans, manifest, backups (propose / apply / undo / uninstall)
// ---------------------------------------------------------------------------

/** What a rendered file is (src/render): the agent applier may change only always-on, skill-ref, scoped and understanding files. */
export type RenderRole =
  | 'always-on'
  | 'claude-pointer'
  | 'scoped'
  | 'skill'
  | 'skill-ref'
  | 'settings'
  | 'hooks'
  | 'rules'
  | 'toml'
  | 'git-hook'
  | 'ci'
  | 'repo-config'
  | 'tasks'
  | 'gitignore'
  | 'prettierignore'
  | 'understanding';

export interface Plan {
  id: string;
  createdAt: string;
  setting: Setting;
  agents: AgentId[];
  /**
   * Personal setting: the repository the plan targets (absolute). The manifest
   * lives at `<repoRoot>/.harness/manifest.json` and the apply commit is made
   * there. When absent, apply derives it from the nearest git root of the
   * first target. Team setting: ignored.
   */
  repoRoot?: string;
  targets: PlanTarget[];
  notes: string[];
  rejections: Rejection[];
}

export interface PlanTarget {
  /** Absolute path. */
  path: string;
  owner: 'user' | 'generated';
  action: 'create' | 'modify' | 'delete' | 'merge-json';
  /** sha256 of the current content when the plan was written; apply refuses if it changed. */
  beforeSha: string | null;
  /** Full content after apply (for create/modify) or the JSON fragment to union in (merge-json). */
  after?: string;
  /** Unified diff for human reading. */
  diff?: string;
  /**
   * Team setting only: the path lies inside a team repository and must be
   * added to that repository's `.git/info/exclude` before the write. Apply
   * proves the exclusion with `git check-ignore -v` before and after.
   */
  exclude?: boolean;
  /** File mode for create/modify (POSIX), e.g. 0o755 for a git hook git must be able to run. */
  mode?: number;
  /** The role of the rendered file this target writes; user-file moves have none. */
  role?: RenderRole;
  /**
   * merge-json only: the planner found no rule of the user's that names a
   * retired command, so apply may drop the retired harness rules the manifest
   * records as harness-added (src/lifecycle/owned.ts). Absent: they stay.
   */
  pruneRetired?: boolean;
  hunks: Hunk[];
}

export interface Hunk {
  checkId: string;
  reason: string;
  provenance: string;
  /** sha256 of the content this hunk proposes; rejections are keyed by (checkId, path, contentHash). */
  contentHash?: string;
}

export interface Rejection {
  checkId: string;
  path: string;
  contentHash: string;
  rejectedAt: string;
}

export interface Manifest {
  version: 1;
  harnessVersion: string;
  planId?: string;
  appliedAt?: string;
  files: ManifestFile[];
  settingsEdits: SettingsEdit[];
  /** Folders apply created (absolute, deepest first); uninstall removes them when empty. */
  createdDirs?: string[];
}

export interface ManifestFile {
  path: string;
  owner: 'user' | 'generated';
  beforeSha: string | null;
  afterSha: string;
  /** Backup copy path, or null when the file did not exist before. */
  backup: string | null;
  /** The rendered-file role the last write recorded (absent for files written before 0.14 and for user-file moves). */
  role?: RenderRole;
}

export interface SettingsEdit {
  path: string;
  /** Dotted JSON path. */
  key: string;
  before: unknown;
  after: unknown;
}

// ---------------------------------------------------------------------------
// Gate and evidence
// ---------------------------------------------------------------------------

export type Verdict = 'PASS' | 'FAIL' | 'BLOCKED';

export interface GateStep {
  name: string;
  /**
   * `pre-existing`: the step fails, but every failure it reports is also
   * present at the base commit (src/gate/baseline.ts); it does not fail the
   * verdict and the write-up lists it under "Already failing before this change".
   */
  status: 'pass' | 'fail' | 'skip' | 'cached' | 'pre-existing';
  durationMs: number;
  reasons?: string[];
  cacheKey?: string;
  /** Whether the result came from the gate cache (`hit`), was computed (`miss`) or is never cached (`off`). */
  cache?: 'hit' | 'miss' | 'off';
}

export interface E2EArtifactRef {
  id: string;
  kind: 'http' | 'db' | 'browser';
  path: string;
  treeHash: string;
  createdAt: string;
}

export interface EvidenceFile {
  version: 1;
  repo: string;
  task: string;
  sessionId?: string;
  verdict: Verdict;
  reasons: string[];
  /** `git write-tree` of the working tree when the verdict was written. */
  treeHash: string;
  baseSha: string;
  steps: GateStep[];
  attempt: number;
  startedAt: string;
  finishedAt: string;
  e2e: E2EArtifactRef[];
  phase?: 'implement' | 'tests';
  /**
   * Written by the Stop hook when the per-session gate-attempt cap was reached
   * for this task (the agent was let go without a fresh PASS). The write-up
   * must not cite PASS for a capped task.
   */
  cap_reached?: boolean;
  cap_reached_at?: string;
  /**
   * Local changes present when the ticket started (counts only; src/intake/localchanges.ts):
   * left out of this check, and recorded paths that changed during the ticket (checked).
   */
  localChanges?: { leftOut: number; changedSince: number };
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

export interface HookInput {
  session_id?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: any;
  tool_response?: any;
  prompt?: string;
  stop_hook_active?: boolean;
  cwd?: string;
  transcript_path?: string;
  source?: string;
  [k: string]: unknown;
}

/** What a hook handler returns; the dispatcher turns it into exit code + stdout JSON. */
export interface HookResult {
  /** 0 = allow / continue; 2 = block (PreToolUse deny, Stop block, UserPromptSubmit block). */
  exitCode: 0 | 2;
  /** JSON object written to stdout (agent-specific shape built by the dispatcher). */
  stdout?: Record<string, unknown>;
  /** Shown to the agent on exit 2; also logged. */
  stderr?: string;
  /** Text injected as additionalContext (SessionStart, UserPromptSubmit, PostToolUse). */
  additionalContext?: string;
}

// ---------------------------------------------------------------------------
// Intake and tasks
// ---------------------------------------------------------------------------

export type CriterionKind = 'unit' | 'api' | 'db' | 'ui-artifact' | 'nonfunctional' | 'untestable';

export interface CheckSpec {
  kind: 'unit' | 'e2e-http' | 'e2e-db' | 'manual' | 'gate';
  description: string;
  command?: string;
  /** Proven red at the base commit before code. */
  redFirst?: boolean;
  /**
   * A check that must keep passing (characterisation, "no behaviour change", "existing tests still pass",
   * documentation-only, "README documents ..."). It is not red-first: `harness gate prove-red` expects it
   * green at the base commit, and the gate's acceptance step only needs the test to exist and pass now.
   */
  greenAtBase?: boolean;
  /** Why the check is green at the base commit; shown in the write-up as "green-at-base: <reason>". */
  greenAtBaseReason?: string;
  /**
   * `e2e-http` checks with a status-only expectation: the gate's `e2e:<id>` step passes on a fresh passing
   * artefact (as always) or on a passing unit test named `<id>:` whose file contains the route path.
   * A check with a body, json, header or database expectation never carries this flag.
   */
  liveOptional?: boolean;
  /** With `liveOptional`: the route the unit test has to name, `<METHOD> <path>`. */
  liveOptionalRoute?: string;
  /** `gate` checks: gate step names that must have passed in this run (`lint`, `typecheck`, `build`, `tests:base`, `coverage`, `affected`, `standards`, `secrets`, `tamper`). */
  gateSteps?: string[];
  /** `gate` checks: repo-relative paths or folders; the change may touch nothing outside them. */
  scopePaths?: string[];
  /** `gate` checks: the brief's base commit stays an ancestor of HEAD (no rebase, no force-push, no rewrite). */
  keepsHistory?: boolean;
  /** `gate` checks: a repo-relative file must contain this exact text in the working tree (read by the gate; no test runner needed). */
  fileContains?: { path: string; text: string };
  /**
   * An existing test linked as the check (`harness correct <AC> --existing-test <file>`): the criterion
   * already holds, and this test, which was in the repository before the change, proves it. The gate runs it by
   * its own name (or the whole file's tests when no name is given), requires the file to exist at the base
   * commit and to be unchanged since, and requires it to pass. Always `greenAtBase`.
   */
  existingTest?: { file: string; name?: string; weak?: boolean };
  /**
   * The tests written for this criterion during the ticket, linked by `harness gate link <AC> --file <f> --name <n>`.
   * Test names in the repository stay descriptive (no ticket or criterion id in them); the link lives in the brief,
   * outside the repository. The gate runs the linked tests by their own names. Without a link, the older convention
   * (a test named `<AC>: ...`) still counts.
   */
  tests?: Array<{ file: string; name: string }>;
  /** Written by `harness gate prove-red`: the run at the base commit that proved (or failed to prove) the check red. */
  redProof?: RedProof;
}

export interface RedProof {
  baseSha: string;
  at: string;
  /** red: failed at the base commit (good); green: passed there; missing: no test carries the criterion id; error: could not run. */
  result: 'red' | 'green' | 'missing' | 'error';
  /** Test files (repo-relative) copied into the base checkout. */
  files: string[];
  exitCode: number | null;
}

export interface Criterion {
  id: string;
  text: string;
  kind: CriterionKind;
  /** EARS-form rewrite when the original was not testable as written. */
  ears?: string;
  check?: CheckSpec;
  question?: string;
  assumption?: string;
}

export interface Unit {
  id: string;
  title: string;
  repo: string;
  paths: string[];
  dependsOn: string[];
  criteria: string[];
}

export interface Brief {
  id: string;
  /** sha256 of the ticket text; ticket text itself is never stored in logs. */
  ticketHash: string;
  title: string;
  description: string;
  criteria: Criterion[];
  units: Unit[];
  repos: string[];
  questions: string[];
  assumptions: string[];
  createdAt: string;
}

export type TaskStatus = 'todo' | 'claimed' | 'done' | 'failed' | 'reverted' | 'blocked';

export interface TaskRecord {
  id: string;
  title: string;
  priority: number;
  status: TaskStatus;
  depends_on: string[];
  paths: string[];
  acceptance: string[];
  evidence?: string;
  claimed_at?: string;
  claimed_by?: string;
  commit?: string;
  /** Markdown body after the front matter. */
  body: string;
  /** File the record was read from. */
  file?: string;
}

// ---------------------------------------------------------------------------
// Instrumentation (event names, ids and counts only; never text)
// ---------------------------------------------------------------------------

export interface InstrumentationEvent {
  ts: string;
  event: string;
  sessionId?: string;
  repo?: string;
  task?: string;
  agent?: AgentId;
  /** Mistake class slug on `correction` events (style|test|scope|verify|safety|other); never text. */
  class?: string;
  counts?: Record<string, number>;
  ids?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Learning loop
// ---------------------------------------------------------------------------

export type EnforcerRung = 'types' | 'lint' | 'test' | 'hook' | 'ci' | 'skill' | 'instruction';

export interface Enforcer {
  rung: EnforcerRung;
  ref: string;
  provenOn?: string;
  fires: number;
}

/**
 * The second-agent review of a lesson's proposal (D3, S0-5). `of` binds it to
 * what was reviewed (sha256 of the text or the check spec); a changed
 * proposal needs a new review. `label` says how independent the reviewer
 * was (reviewed cold, reviewed by a subagent, reviewed in the same session,
 * reviewer session unknown, reviewed by the user); it never blocks.
 */
export interface LessonReview {
  bundle: string;
  requestedAt: string;
  of: string;
  verdict?: 'accept' | 'revise' | 'reject';
  why?: string;
  answeredAt?: string;
  label?: string;
}

export interface Lesson {
  id: string;
  /** Mistake class, a short slug. */
  class: string;
  occurrences: number;
  firstSeen: string;
  lastSeen: string;
  /** Event ids, never text. */
  sources: string[];
  enforcer?: Enforcer;
  status: 'captured' | 'proposed' | 'proven' | 'approved' | 'expired' | 'rejected' | 'reverted';
  tier: 0 | 1 | 2;
  reviewBy?: string;
  review?: LessonReview;
  /** Why the item is held (not a status: it stays proposed or approved): a review verdict, a budget, not on main, pending upstream changes. */
  heldReason?: string;
}

// ---------------------------------------------------------------------------
// Area understanding (src/understanding)
// ---------------------------------------------------------------------------

/**
 * An agent-written, harness-validated note on what a folder of a repository
 * is for, its conventions and its traps, every point citing files that
 * existed at import (~/.harness/understanding/<repoId>/<area>.json). It
 * renders as a scoped file loaded around those files (role `understanding`)
 * and expires 90 days after import or when the folder changed.
 */
export interface UnderstandingNote {
  version: 1;
  repoId: string;
  repoName: string;
  repoPath: string;
  /** The repository's path within the workspace ('' when the repository is the workspace). */
  repoRelPath: string;
  /** Repository-relative posix folder, no trailing slash. */
  folder: string;
  /** slug(folder). */
  area: string;
  bundleId: string;
  firstImportedAt: string;
  importedAt: string;
  updatedAt: string;
  /** importedAt + 90 days. */
  expiresAt: string;
  expiredAt?: string;
  revertedAt?: string;
  tree: { hash: string; files: number; map: Record<string, string> | null; names: string[] };
  provenance: { bundle: string; session: string; agent?: AgentId };
  purpose: { text: string; cites: string[] };
  conventions: Array<{ statement: string; why?: string; cites: string[] }>;
  traps: Array<{ statement: string; cites: string[] }>;
  dropped: { noCitation: number; badCite: number; text: number; extra: number; duplicate: number; secret: number };
  /** Absolute paths written by the last apply: the removal list when the note expires or is reverted. */
  rendered: string[];
  history: Array<{ at: string; event: 'imported' | 'refreshed' | 'expired' | 'renewed' | 'reverted' | 'rendered'; note: string }>;
}

// ---------------------------------------------------------------------------
// Report (counts only)
// ---------------------------------------------------------------------------

export interface TaskReportRow {
  ticketHash: string;
  criteria: number;
  checksRun: number;
  checksFailedThenFixed: number;
  /** Steps whose latest result is `pre-existing` (failing the same way at the base commit); present only when there are any. */
  checksPreExisting?: number;
  gateVerdict: Verdict | 'none';
  verificationEvidence: number;
  standardsFlagged: number;
  clarificationsAsked: number;
  /** Hook corrections of a class already corrected in the same task (derived signals are not counted here). */
  repeatCorrections: number;
  /** Derived signals tied to the task: review comments, overturned assumptions, Jira reopens (counts; D10). */
  signals?: number;
  signalsBySource?: Partial<Record<'review' | 'intake' | 'jira', number>>;
  steeringMessages: number;
  reworkRounds?: number;
  outcome: string;
  /** Full gate runs recorded for the task (gate.verdict events in the period). */
  gateRuns?: number;
  /** The per-session gate-attempt cap released the agent without a fresh PASS. */
  capReached?: boolean;
}

/** One row of the report's per-ticket table: the headline numbers of the ticket's digest (`harness digest`). */
export interface TicketRow {
  ticketHash: string;
  criteria: number;
  gateAttempts: number;
  gateVerdict: Verdict | 'none';
  /** Tool calls the hooks denied in the task's sessions. */
  denials: number;
  testsEntries: number;
  /** Declared expectation changes (`phase.json` `expectChanges`). */
  expectChanges: number;
  sessions: number;
  /** Cost the runner recorded, when it did. */
  costUsd?: number;
  /** Landing outcome word, or `none`. */
  landing: string;
  pullRequest: boolean;
  /** Minutes from the task's first to its last instrumentation event. */
  minutes?: number;
}

export interface Report {
  version: 1;
  generatedAt: string;
  harnessVersion: string;
  standards: { byTier: Record<string, number>; byFamily: Record<string, number> };
  checks: { generated: number; byMode: Record<string, number>; byType?: Record<string, number> };
  assessment: { findingsByCheck: Record<string, number>; classifications: Record<string, number> };
  teamProposals: number;
  tasks: TaskReportRow[];
  learning: { captured: number; proven: number; approved: number; expired: number };
  /** The dates the report covers (first and last dated record it counted) and the `--since` filter. */
  period?: { since?: string; from?: string; to?: string };
  /** Caps that stopped work: tasks the gate-attempt cap released, Stop hooks that let an agent go at the cap. */
  caps?: { tasksAtGateCap: number; stopReleasesAtCap: number };
  /**
   * Checks set right by hand (`harness correct`): how often intake picked a wrong check. `corrections` counts
   * the corrections made, `tickets` the briefs they were made on, `byField` what was corrected (repo, method,
   * path, status, kind, existingTest, keepsPassing). Absent when there were none.
   */
  checkCorrections?: { corrections: number; tickets: number; byField: Record<string, number> };
  /**
   * Peer reviews of pull requests (`harness investigate start --pr`): `drafted` counts the reviews finished
   * (`review.draft` events), `sent` those GitHub accepted (`review.send`), `commentsDrafted` and `commentsSent`
   * the comments on changed lines, `byClass` the drafted findings by class (correctness, criteria, standards,
   * preExisting). Absent when there were none.
   */
  peerReviews?: { drafted: number; sent: number; commentsDrafted: number; commentsSent: number; byClass: Record<string, number> };
  /** Per agent: the self-check steps the user ran on the work machine (`harness selfcheck record`); step ids only. */
  selfcheck?: Partial<Record<AgentId, SelfcheckSummary>>;
  /** Rows of the user's work log the report read (`~/.harness/worklog.csv`). */
  worklogRows?: number;
  /** One row per task folder with the digest's headline numbers. */
  perTicket?: TicketRow[];
  /** Tool calls the guard denied in the period, by rail. */
  rails?: Record<string, number>;
}

export interface SelfcheckSummary {
  steps: number;
  recorded: number;
  /** Step ids whose recorded result matched the expected one. */
  confirmed: string[];
  /** Step ids whose recorded result differed from the expected one. */
  different: string[];
}
