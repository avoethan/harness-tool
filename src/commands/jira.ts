/**
 * `harness jira fetch|practice|map|show|epic ...`: the read-only Jira cache (the agent's; see src/jira/fetch.ts).
 * `harness jira digest|import-understanding ...`: the agent-written, harness-checked understanding of
 * the project's epics and of the project (judgment bundles; src/jira/digest.ts, understanding.ts).
 * `harness jira draft [--check <file>]`: a ticket draft in the inbox, checked offline (the agent's).
 * `harness jira comment|create|update ...`: the writes to Jira (the agent may run them: the preview
 * forms are allowed, and the form that sends is answered `ask` by the guard, so the user approves it
 * at the agent's prompt; `jira.agentWrites user` denies them to agents). `harness jira token`: the
 * credential (the user's; denied to every agent in every spelling, HARNESS_ADMIN_SECOND). The cache
 * verbs only read Jira or the local copy under the harness home and run without a prompt. The guard
 * reads the verb and the flags with this module's own parser (JIRA_BOOLEANS), so a flag that swallows
 * a word cannot make the two disagree. See src/jira/README.md.
 *
 * Exit codes: 0 done, drafted or dry run; 1 refused or failed (no cache, not cached, Jira answered an error);
 * 2 usage (no key, no project, Jira or its token not set up).
 */
import type { CommandMeta } from '../cli';
import { flagStr, flagValues, parseArgv } from '../lib/argv';
import { JIRA_BOOLEANS } from '../guard/rails';
import { harnessHome } from '../lib/paths';
import { isSecretPath, SECRET_EXTRA_RE } from '../lib/redact';
import { instrument } from '../lib/log';
import * as fs from 'node:fs';
import { jiraComment, jiraCreate, jiraCreateDraft, jiraDraft, jiraDraftCheck, jiraUpdate, type DraftOutcome, type JiraOutcome, type TicketFields } from '../jira/run';
import { acceptanceItems } from '../jira/compose';
import * as path from 'node:path';
import { ask, askHidden, isInteractive } from '../lib/prompt';
import { loadConfig } from '../lib/config';
import { clearJiraCredentials, DEFAULT_EMAIL_ENV, DEFAULT_TOKEN_ENV, jiraCredentialsPath, loadJiraCredentials, saveJiraCredentials } from '../intake/jira';
import { fetchProject, type CommandOutcome, type FetchScope } from '../jira/fetch';
import { runPractice } from '../jira/practice';
import { runMap } from '../jira/map';
import { showEpic, showTarget } from '../jira/show';
import { projectLine, resolveProject } from '../jira/cache';
import { runDigest } from '../jira/digest';
import { importUnderstanding } from '../jira/understanding';
import { JIRA_KEY_RE } from '../intake/jira';

const USAGE = [
  'harness jira comment [--task <id>] [--repo <path>] [--key <KEY>] [--pr <url>] [--dry-run] [--json]',
  'harness jira comment --key <KEY> --body-file <file> [--dry-run] [--json]',
  'harness jira create [--task <id>] [--repo <path>] [--key <KEY>] [--from blocked|feedback|"<text>"] [--one] [--project <KEY>] [--type <name>] [--pr <url>] [--yes] [--dry-run] [--json]',
  'harness jira create --title "<text>" [--description "<text>" | --description-file <file>] [--acceptance "<criterion>"]... [--acceptance-file <file>] [--from-brief [<id>]] [--project <KEY>] [--type <name>] [--key <KEY>] [--yes] [--dry-run] [--json]',
  'harness jira create --draft <file> [--project <KEY>] [--type <name>] [--key <KEY>] [--yes] [--dry-run] [--json]',
  'harness jira update <KEY> [--title "<text>"] [--description "<text>" | --description-file <file>] [--acceptance "<criterion>"]... [--acceptance-file <file>] [--from-brief [<id>]] [--yes] [--dry-run] [--json]',
  'harness jira token set [--email <address>] [--from-env]',
  'harness jira token status',
  'harness jira token clear',
  'harness jira draft [--for <KEY>] [--task <id>] [--repo <path>] [--name <slug>] [--project <KEY>] [--type <name>] [--summary "<text>"] [--epic <KEY>] [--relates <KEY>] [--json]',
  'harness jira draft --check <file> [--json]',
  'harness jira fetch (--from <KEY> | --scope mine | --scope epic <KEY> | --jql "<jql>") [--project <KEY>] [--all] [--max <n>] [--since [<yyyy-mm-dd>]] [--full] [--json]',
  'harness jira practice [--project <KEY>] [--json]',
  'harness jira map [--project <KEY>] [--json]',
  'harness jira digest [--project <KEY>] [--epic <KEY>] [--all] [--json]',
  'harness jira import-understanding <id> [--json]',
  'harness jira show <KEY|PROJECT> [--json]',
  'harness jira epic <KEY> [--json]',
];

export const meta: CommandMeta = {
  name: 'jira',
  summary: 'Jira: cache and understand a project read-only, draft tickets (agent); comment, create, update tickets (the agent runs them; the send asks you at its prompt); keep the token (yours)',
  usage: USAGE.join(' | '),
  examples: ['harness jira draft --for SHOP-102 --summary "Cache the stock list"', 'harness jira draft --check ~/.harness-inbox/drafts/shop-102-followup-1.ticket.txt', 'harness jira create --draft ~/.harness-inbox/drafts/shop-102-followup-1.ticket.txt --yes', 'harness jira fetch --from SHOP-102 --since', 'harness jira practice', 'harness jira map', 'harness jira show SHOP-102', 'harness jira epic SHOP-40', 'harness jira digest', 'harness jira digest --epic SHOP-40 --all', 'harness jira import-understanding je20261028-a1b2c3', 'harness jira update SHOP-102 --title "Low-stock endpoint" --acceptance "GET /products/low-stock returns the products below their threshold" --acceptance "The dashboard lists them" --dry-run', 'harness jira update SHOP-102 --from-brief --yes', 'harness jira create --title "Cache the stock list" --description "It is slow." --acceptance "p95 under 200 ms" --project SHOP --yes', 'harness jira token set --email you@company.com', 'harness jira token status', 'harness jira comment --dry-run', 'harness jira comment --pr https://github.com/acme/app/pull/7', 'harness jira create --from blocked', 'harness jira create --from feedback --yes'],
};

/** The read-only cache verbs (the agent's); each instruments its own event. */
const CACHE_SUBS = new Set(['fetch', 'practice', 'map', 'show', 'epic', 'digest', 'import-understanding']);

export async function main(argv: string[]): Promise<number> {
  const p = parseArgv(argv, new Set(JIRA_BOOLEANS));
  const sub = p.positional[0];
  if (sub === 'token') return tokenMain(p.positional[1], flagStr(p, 'email'), p.flags['from-env'] === true);
  if (sub && CACHE_SUBS.has(sub)) return print(await cacheMain(sub, p), p.flags.json === true);
  // a check that found errors is still a report (stdout), as `intake lint` prints its failures
  if (sub === 'draft') return print(await draftMain(p), p.flags.json === true, flagStr(p, 'check') !== undefined);
  if (sub !== 'comment' && sub !== 'create' && sub !== 'update') {
    process.stderr.write(`jira: ${sub ? `unknown subcommand ${sub}` : 'a subcommand is required'}\nUsage: ${meta.usage}\n`);
    return 2;
  }
  const json = p.flags.json === true;
  const base = {
    ...(flagStr(p, 'repo') ? { repo: flagStr(p, 'repo') } : {}),
    ...(flagStr(p, 'task') ? { task: flagStr(p, 'task') } : {}),
    ...(flagStr(p, 'key') ? { key: flagStr(p, 'key') } : {}),
    ...(flagStr(p, 'pr') ? { pr: flagStr(p, 'pr') } : {}),
    dryRun: p.flags['dry-run'] === true,
  };
  const draft = sub === 'create' ? flagStr(p, 'draft') : undefined;
  if (draft !== undefined) {
    const mixed = ['title', 'description', 'description-file', 'acceptance', 'acceptance-file', 'from-brief', 'from', 'one'].filter((f) => p.flags[f] !== undefined);
    if (!draft || mixed.length) {
      process.stderr.write(`jira: ${!draft ? '--draft takes the draft file' : `--draft carries the fields; it does not combine with ${mixed.map((f) => `--${f}`).join(', ')}`}\nUsage: ${meta.usage}\n`);
      return 2;
    }
  }
  // `comment --body-file <file>`: the file is the comment, as written (Jira markup); the task write-up is not used.
  let body: string | undefined;
  if (p.flags['body-file'] !== undefined) {
    const file = flagStr(p, 'body-file');
    const mixed = ['task', 'repo', 'pr'].filter((f) => p.flags[f] !== undefined);
    const why = sub !== 'comment' ? '--body-file belongs to jira comment' : !file ? '--body-file takes the file that holds the comment' : mixed.length ? `--body-file sends the file as the comment; it does not combine with ${mixed.map((f) => `--${f}`).join(', ')}` : !base.key ? '--body-file needs --key <KEY>, the ticket the comment goes on' : null;
    if (why) {
      process.stderr.write(`jira: ${why}\nUsage: ${meta.usage}\n`);
      return 2;
    }
    const read = readFieldFile(file as string, '--body-file');
    if ('error' in read) {
      process.stderr.write(`jira: ${read.error}\n`);
      return 2;
    }
    body = read.text;
  }
  const fields = draft !== undefined ? {} : ticketFields(p);
  if ('error' in fields) {
    process.stderr.write(`jira: ${fields.error}\n`);
    return 2;
  }
  let r: JiraOutcome;
  if (draft !== undefined) {
    r = await jiraCreateDraft({
      file: path.resolve(draft),
      ...(flagStr(p, 'project') ? { project: flagStr(p, 'project') } : {}),
      ...(flagStr(p, 'type') ? { type: flagStr(p, 'type') } : {}),
      ...(flagStr(p, 'key') ? { key: flagStr(p, 'key') } : {}),
      dryRun: base.dryRun,
      yes: p.flags.yes === true || p.flags.y === true,
    });
  } else if (sub === 'comment') r = await jiraComment(body !== undefined ? { key: base.key, dryRun: base.dryRun, body } : base);
  else if (sub === 'update') r = await jiraUpdate({ key: p.positional[1] ?? '', ...fields, dryRun: base.dryRun, yes: p.flags.yes === true || p.flags.y === true });
  else {
    r = await jiraCreate({
      ...base,
      ...fields,
      ...(flagStr(p, 'from') !== undefined ? { from: flagStr(p, 'from') } : {}),
      ...(flagStr(p, 'project') ? { project: flagStr(p, 'project') } : {}),
      ...(flagStr(p, 'type') ? { type: flagStr(p, 'type') } : {}),
      one: p.flags.one === true,
      yes: p.flags.yes === true || p.flags.y === true,
    });
  }
  instrument({ event: `jira.${sub}`, ids: { outcome: r.exitCode !== 0 ? 'refused' : r.sent ? 'sent' : 'not-sent' }, counts: { exitCode: r.exitCode, ...(draft !== undefined ? { draft: 1 } : {}), ...(body !== undefined ? { bodyFile: 1 } : {}) } });
  if (json) {
    process.stdout.write(
      JSON.stringify({ exitCode: r.exitCode, message: r.message, sent: !!r.sent, ...(r.requests ? { requests: r.requests } : {}), ...(r.drafts ? { drafts: r.drafts } : {}), ...(r.created ? { created: r.created } : {}), ...(r.commentId ? { commentId: r.commentId } : {}) }, null, 2) + '\n',
    );
  } else if (r.exitCode === 0) {
    process.stdout.write(r.message + '\n');
  } else {
    process.stderr.write(`jira: ${r.message}\n`);
    if (r.exitCode === 2) process.stderr.write(`Usage: ${meta.usage}\n`);
  }
  return r.exitCode;
}

/**
 * `harness jira token set|status|clear`: keep the Jira token where only the
 * harness reads it (`~/secrets/jira.json`), so it is not in the environment
 * every agent command inherits. `set` asks for the token without echoing it;
 * `--from-env` moves it from HARNESS_JIRA_TOKEN (and the email from
 * HARNESS_JIRA_EMAIL) instead. The value is never printed.
 */
async function tokenMain(action: string | undefined, emailFlag: string | undefined, fromEnv: boolean): Promise<number> {
  if (action === 'status') {
    const c = loadJiraCredentials();
    const env = !!(process.env[DEFAULT_TOKEN_ENV] || '').trim();
    process.stdout.write(c ? `Jira token: kept by the harness (${jiraCredentialsPath()})${c.email ? `, email ${c.email} (Jira Cloud)` : ', no email (Data Center bearer token)'}.\n` : 'Jira token: not kept by the harness.\n');
    if (env) process.stdout.write(`Note: ${DEFAULT_TOKEN_ENV} is also set in the environment and takes precedence; every agent command inherits it. Remove it once the harness keeps the token.\n`);
    return 0;
  }
  if (action === 'clear') {
    process.stdout.write(clearJiraCredentials() ? 'Removed the Jira token the harness kept.\n' : 'The harness kept no Jira token.\n');
    return 0;
  }
  if (action !== 'set') {
    process.stderr.write(`jira token: ${action ? `unknown action ${action}` : 'an action is required'} (set, status or clear)\n`);
    return 2;
  }
  let token: string;
  let email = emailFlag?.trim() || '';
  if (fromEnv) {
    token = (process.env[DEFAULT_TOKEN_ENV] || '').trim();
    if (!email) email = (process.env[DEFAULT_EMAIL_ENV] || '').trim();
    if (!token) {
      process.stderr.write(`jira token set --from-env: ${DEFAULT_TOKEN_ENV} is not set in this terminal.\n`);
      return 2;
    }
  } else {
    if (!isInteractive()) {
      process.stderr.write('jira token set: run it in your own terminal (it asks for the token without showing it), or use --from-env.\n');
      return 2;
    }
    if (!email) email = await ask('Atlassian account email (Jira Cloud; leave empty for a Data Center personal access token): ');
    token = await askHidden('Jira API token (not shown as you type or paste): ');
    if (!token) {
      process.stderr.write('No token given; nothing changed.\n');
      return 2;
    }
  }
  if (email && !/^[^\s@]+@[^\s@]+$/.test(email)) {
    process.stderr.write('That email does not look like an address; nothing changed.\n');
    return 2;
  }
  const file = saveJiraCredentials({ token, ...(email ? { email } : {}) });
  process.stdout.write(`Kept the Jira token in ${file} (agents can neither read nor change it). Try: harness intake --jira <KEY> in a scratch folder, or ask Devin to.\n`);
  if ((process.env[DEFAULT_TOKEN_ENV] || '').trim()) process.stdout.write(`Now remove ${DEFAULT_TOKEN_ENV} (and ${DEFAULT_EMAIL_ENV}) from your user environment variables, so agent commands no longer inherit it.\n`);
  return 0;
}

const MAX_FIELD_FILE_BYTES = 64 * 1024;

/**
 * A text file named by `--description-file` / `--acceptance-file` / `--body-file` (and the `--from`
 * of `harness investigate`): a plain file (no link), small, not a secret by its name and not under
 * the harness home. The preview of `create`/`update`/`comment` prints what it read, and an agent may
 * run that preview, so these flags must not be a way to print a file into the transcript.
 */
export function readFieldFile(file: string, flag: string): { text: string } | { error: string } {
  const abs = path.resolve(file);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return { error: `cannot read ${flag} ${file}` };
  }
  if (st.isSymbolicLink()) return { error: `${flag} ${file} is a symbolic link; pass a plain file` };
  if (!st.isFile()) return { error: `${flag} ${file} is not a file` };
  if (st.size > MAX_FIELD_FILE_BYTES) return { error: `${flag} ${file} is ${st.size} bytes; at most ${MAX_FIELD_FILE_BYTES}` };
  let real = abs;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    /* keep abs */
  }
  const hh = path.resolve(harnessHome());
  for (const p of [abs, real]) {
    if (isSecretPath(p) || SECRET_EXTRA_RE.test(p)) return { error: `${flag} ${file} is a secret file by its name; it is not read` };
    if (p === hh || p.startsWith(hh + path.sep)) return { error: `${flag} ${file} is under the harness home; it is not read` };
  }
  try {
    return { text: fs.readFileSync(real, 'utf8') };
  } catch {
    return { error: `cannot read ${flag} ${file}` };
  }
}

/** The field flags shared by `create` and `update`; files are read here, never by the Jira layer. */
function ticketFields(p: ReturnType<typeof parseArgv>): TicketFields | { error: string } {
  const out: TicketFields = {};
  const title = flagStr(p, 'title');
  if (title !== undefined) out.title = title;
  const desc = flagStr(p, 'description');
  const descFile = flagStr(p, 'description-file');
  if (desc !== undefined && descFile) return { error: '--description and --description-file do not combine' };
  if (desc !== undefined) out.description = desc;
  if (descFile) {
    const r = readFieldFile(descFile, '--description-file');
    if ('error' in r) return r;
    out.description = r.text;
  }
  const ac = flagValues(p, 'acceptance');
  const acFile = flagStr(p, 'acceptance-file');
  if (acFile) {
    const r = readFieldFile(acFile, '--acceptance-file');
    if ('error' in r) return r;
    // Marked items keep their wrapped lines; see acceptanceItems for the three shapes a file may have.
    ac.push(...acceptanceItems(r.text));
  }
  if (ac.length) out.acceptance = ac;
  const fb = p.flags['from-brief'];
  if (fb === true) out.fromBrief = true;
  else if (typeof fb === 'string' && fb.trim()) out.fromBrief = fb.trim();
  return out;
}

function print(r: CommandOutcome, json: boolean, report = false): number {
  if (json) process.stdout.write(JSON.stringify(r.json, null, 2) + '\n');
  else if (r.exitCode === 0 || (report && r.exitCode === 1)) process.stdout.write(r.message + '\n');
  else {
    process.stderr.write(`jira: ${r.message}\n`);
    if (r.exitCode === 2) process.stderr.write(`Usage: ${meta.usage}\n`);
  }
  return r.exitCode;
}

function usageError(message: string): CommandOutcome {
  return { exitCode: 2, message, json: { exitCode: 2, message } };
}

/** The cache verbs: fetch, practice, map, show, epic (machine config only; no repository config can point them elsewhere). */
async function cacheMain(sub: string, p: ReturnType<typeof parseArgv>): Promise<CommandOutcome> {
  const cfg = loadConfig()?.jira;
  if (sub === 'fetch') {
    const from = flagStr(p, 'from');
    const scopeFlag = flagStr(p, 'scope');
    const jql = flagStr(p, 'jql');
    const picked = [from !== undefined, scopeFlag !== undefined, jql !== undefined].filter(Boolean).length;
    if (picked !== 1) return usageError('jira fetch takes exactly one of --from <KEY>, --scope mine, --scope epic <KEY>, --jql "<jql>"');
    let scope: FetchScope;
    let key: string | undefined;
    if (from !== undefined) {
      scope = 'project';
      key = from;
    } else if (scopeFlag === 'mine') scope = 'mine';
    else if (scopeFlag === 'epic') {
      scope = 'epic';
      key = p.positional[1];
    } else if (scopeFlag !== undefined) return usageError(`--scope takes mine or epic <KEY>, not "${scopeFlag.slice(0, 20)}"`);
    else scope = 'jql';
    const maxRaw = flagStr(p, 'max');
    const since = p.flags.since === true ? true : flagStr(p, 'since') || undefined;
    return fetchProject({ scope, key, jql, project: flagStr(p, 'project'), max: maxRaw === undefined ? undefined : Number(maxRaw), since, full: p.flags.full === true, all: p.flags.all === true, cfg });
  }
  if (sub === 'show') return showTarget(p.positional[1], { markShown: true });
  if (sub === 'import-understanding') {
    const id = p.positional[1];
    if (!id) return usageError('jira import-understanding takes the bundle id, for example: harness jira import-understanding je20261028-a1b2c3');
    return importUnderstanding(id);
  }
  if (sub === 'epic') {
    const id = p.positional[1];
    if (!id) return usageError('jira epic takes an epic key, for example: harness jira epic SHOP-40');
    return showEpic(id);
  }
  const epic = sub === 'digest' ? flagStr(p, 'epic') : undefined;
  if (epic !== undefined && !JIRA_KEY_RE.test(epic) && !/^no-epic:[a-z0-9-]{1,64}$/.test(epic)) return usageError(`--epic takes an epic key (SHOP-40) or a group id (no-epic:web), not "${epic.slice(0, 40)}"`);
  const pr = resolveProject(flagStr(p, 'project'), cfg, epic && JIRA_KEY_RE.test(epic) ? epic : undefined);
  if (!pr.ok) return usageError(`jira ${sub}: ${pr.message}`);
  const r = sub === 'practice' ? runPractice(pr.project) : sub === 'map' ? runMap(pr.project) : runDigest(pr.project, { ...(epic ? { epic } : {}), all: p.flags.all === true });
  const line = projectLine(pr.project, pr.how);
  return line && r.exitCode === 0 ? { ...r, message: `${line}\n${r.message}` } : r;
}

/** `jira draft` (a skeleton in the inbox) and `jira draft --check <file>`; each instruments its own event. */
async function draftMain(p: ReturnType<typeof parseArgv>): Promise<DraftOutcome> {
  const check = flagStr(p, 'check');
  if (check !== undefined) {
    if (!check) return usageError('jira draft --check takes the draft file, for example: harness jira draft --check ~/.harness-inbox/drafts/x.ticket.txt');
    return jiraDraftCheck({ file: path.resolve(check) });
  }
  const opt = (k: string) => flagStr(p, k);
  return jiraDraft({
    ...(opt('for') !== undefined ? { for: opt('for') } : {}),
    ...(opt('task') !== undefined ? { task: opt('task') } : {}),
    ...(opt('repo') ? { repo: opt('repo') } : {}),
    ...(opt('name') !== undefined ? { name: opt('name') } : {}),
    ...(opt('project') !== undefined ? { project: opt('project') } : {}),
    ...(opt('type') ? { type: opt('type') } : {}),
    ...(opt('summary') ? { summary: opt('summary') } : {}),
    ...(opt('epic') !== undefined ? { epic: opt('epic') } : {}),
    ...(opt('relates') !== undefined ? { relates: opt('relates') } : {}),
  });
}

