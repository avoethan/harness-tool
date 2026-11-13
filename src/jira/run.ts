/**
 * `harness jira comment`, `create` and `update`: the places the harness writes to Jira, run by the user
 * only (the guard denies those words to every agent, HARNESS_ADMIN_SECOND). `harness jira draft` and
 * `draft --check` (the agent's): write a ticket draft in the inbox and check it offline against the
 * cached field catalogue; `create --draft` sends it (the agent runs it; `--yes` asks the user at the agent's prompt). See src/jira/README.md. Only the
 * configured Jira host is ever called; the token comes from `harness jira token set` or the
 * environment and is never printed, stored or logged.
 */
import { CERT_HELP, isCertChainError } from '../lib/tlsca';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EvidenceFile, JiraConfig } from '../types';
import { loadConfig, repoIdFor } from '../lib/config';
import { readJsonOr } from '../lib/fsx';
import { redactText } from '../lib/redact';
import { stripHiddenUnicode } from '../lib/unicode';
import { listBriefs, loadBrief, runDir, validId, type BriefFile } from '../intake/brief';
import { JIRA_KEY_RE, jiraSetup, readJiraFields, redirectMessage, type JiraSetup } from '../intake/jira';
import { mainWorktreeRoot } from '../land/gitops';
import { inferTask } from '../land/land';
import { readRunState } from '../runctl/run';
import { httpPostOnce, httpPutOnce } from '../commands/reviews';
import { acceptanceList, acceptanceWhere, blockedReason, commentBody, draftFor, fieldDiff, MAX_FEEDBACK_TICKETS, readWriteup, secretLines, withAcceptanceSection, type Draft } from './compose';
import { getCurrentTask } from '../intake/brief';
import type { PrRecord } from '../pr/open';
import { JIRA_PROJECT_RE } from '../intake/jira';
import { isSecretFile, redactObject } from '../lib/redact';
import { SECRET_EXTRA_RE } from '../guard/rails';
import { sha256 } from '../lib/hash';
import { instrument } from '../lib/log';
import { inboxHome, slug } from '../lib/paths';
import { nearestRepoRoot } from '../lib/git';
import { writeJson, writeTextAtomic } from '../lib/fsx';
import { short } from '../lib/text';
import { acceptanceTarget, cacheAge, jiraDir, listProjects, loadFields, loadPractice, projectOf, readNotes, type AcceptanceTarget, type FieldsFile, type PracticeFile } from './cache';
import { epicList } from './map';
import { projectSummaryFor } from './context';
import {
  checkDraft,
  createCommand,
  CREATED_SUFFIX,
  defaultOk,
  DRAFT_SUFFIX,
  FIELD_LABELS,
  MAX_DRAFT_BYTES,
  NAME_RE,
  noteDefaults,
  oneLineClean,
  parseDraft,
  renderDraft,
  RESERVED_NAMES,
  type DraftField,
  type DraftProblem,
  type SkeletonField,
} from './draft';

const TIMEOUT_MS = 30000;

export interface JiraOptions {
  repo?: string;
  task?: string;
  key?: string;
  pr?: string;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Tests pass the Jira settings; otherwise the machine config's (never a repository's own). */
  cfg?: JiraConfig;
  /** `comment --body-file`: the comment as written (Jira markup), read by the command module. `key` is then required and no task is used. */
  body?: string;
}

/** The longest free-text comment `harness jira comment --body-file` sends. */
export const MAX_COMMENT_BODY_CHARS = 30000;

/** Fields written as given: a new ticket from them, or an update of an existing one. */
export interface TicketFields {
  title?: string;
  description?: string;
  /** One criterion per entry. */
  acceptance?: string[];
  /** Take title, description and the clarified criteria from a brief (`true`: the brief read from `key`). */
  fromBrief?: string | true;
}

export interface CreateOptions extends JiraOptions, TicketFields {
  from?: string;
  project?: string;
  type?: string;
  one?: boolean;
  yes?: boolean;
}

export interface UpdateOptions extends TicketFields {
  key: string;
  dryRun?: boolean;
  yes?: boolean;
  env?: NodeJS.ProcessEnv;
  cfg?: JiraConfig;
}

export interface JiraRequest {
  method: 'POST' | 'PUT';
  url: string;
  body: unknown;
}

export interface JiraOutcome {
  exitCode: number;
  message: string;
  /** What would be (dry run) or was sent. */
  requests?: JiraRequest[];
  /** The issues created. */
  created?: Array<{ key: string; url: string; linked: boolean }>;
  commentId?: string;
  drafts?: Draft[];
  sent?: boolean;
}

function oneLine(s: unknown, max = 200): string {
  return redactText(stripHiddenUnicode(String(s ?? '')))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function fail(message: string, exitCode = 1): JiraOutcome {
  return { exitCode, message: redactText(message) };
}

interface TaskContext {
  mainRoot: string;
  repoId: string;
  taskId: string;
  dirs: string[];
}

function isOutcome(x: TaskContext | JiraOutcome): x is JiraOutcome {
  return 'exitCode' in x;
}

function taskContext(opts: JiraOptions): TaskContext | JiraOutcome {
  const start = path.resolve(opts.repo ?? process.cwd());
  const mainRoot = fs.existsSync(start) ? mainWorktreeRoot(start) : null;
  if (!mainRoot) return fail(`${start} is not inside a git repository`, 2);
  const repoId = repoIdFor(mainRoot);
  const taskId = opts.task ?? inferTask(start, repoId);
  if (!taskId) return fail('no task: pass --task <id>, or run from the task branch task/<id>, or claim a task first', 2);
  if (!validId(taskId)) return fail(`invalid task id ${JSON.stringify(taskId.slice(0, 40))}`, 2);
  const ids = [repoId];
  const wt = readRunState(repoId, taskId)?.worktree;
  if (wt) ids.unshift(repoIdFor(wt));
  return { mainRoot, repoId, taskId, dirs: [...new Set(ids)].map((id) => runDir(id, taskId)) };
}

function firstFile(dirs: string[], name: string): string | null {
  for (const d of dirs) {
    const f = path.join(d, name);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

function prLink(opts: JiraOptions, dirs: string[]): { ok: true; url: string | null } | { ok: false; message: string } {
  if (opts.pr !== undefined) {
    if (!/^https?:\/\/[^\s]+$/.test(opts.pr)) return { ok: false, message: '--pr takes the pull request address, for example https://github.com/acme/app/pull/7' };
    return { ok: true, url: opts.pr };
  }
  const f = firstFile(dirs, 'pr.json');
  const url = f ? readJsonOr<{ url?: unknown } | null>(f, null)?.url : null;
  return { ok: true, url: typeof url === 'string' && /^https?:\/\/[^\s]+$/.test(url) ? url : null };
}

function sourceKey(opts: JiraOptions, taskId: string): string | null {
  if (opts.key) return opts.key;
  const k = loadBrief(taskId)?.jiraKey;
  return k && JIRA_KEY_RE.test(k) ? k : null;
}

function apiError(status: number, body: string): string {
  let detail = '';
  try {
    const j = JSON.parse(body) as { errorMessages?: string[]; errors?: Record<string, string> };
    detail = [...(j.errorMessages ?? []), ...Object.entries(j.errors ?? {}).map(([k, v]) => `${k}: ${v}`)].join('; ');
  } catch {
    /* not JSON */
  }
  const why =
    status === 401 || status === 403
      ? `Jira refused the request (${status}); check the token and email (harness jira token status; Data Center: personal access token, no email; Cloud: API token and your Atlassian email) and your permission on the project`
      : status === 404
        ? 'Jira says not found (404): no such issue or project, or no access to it'
        : status === 400
          ? 'Jira rejected the request (400)'
          : `Jira answered ${status}`;
  return detail ? `${why}: ${oneLine(detail)}` : why;
}

/** One POST to the configured Jira host only. */
function jiraPost(setup: JiraSetup, apiPath: string, body: unknown, what: string): Promise<{ ok: true; status: number; body: string } | { ok: false; message: string }> {
  return jiraSend(setup, 'POST', apiPath, body, what);
}

/** One POST or PUT to the configured Jira host only. */
async function jiraSend(setup: JiraSetup, method: 'POST' | 'PUT', apiPath: string, body: unknown, what: string): Promise<{ ok: true; status: number; body: string } | { ok: false; message: string }> {
  const url = `${setup.base.origin}${setup.prefix}${apiPath}`;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, message: 'bad address' };
  }
  if (u.protocol !== 'https:' || u.host !== setup.base.host) return { ok: false, message: `refusing to call ${u.host}: only the configured Jira host is allowed` };
  let res;
  try {
    res = await (method === 'PUT' ? httpPutOnce : httpPostOnce)(url, setup.headers, JSON.stringify(body), TIMEOUT_MS);
  } catch (e) {
    return { ok: false, message: redactText(`network error for ${what}: ${oneLine((e as Error).message)}${isCertChainError(e) ? `. ${CERT_HELP}` : ''}`) };
  }
  if (res.status >= 300 && res.status < 400) return { ok: false, message: redactText(redirectMessage(res, url, setup.base, what)) };
  if (res.status !== 200 && res.status !== 201 && res.status !== 204) return { ok: false, message: redactText(apiError(res.status, res.body)) };
  return { ok: true, status: res.status, body: res.body };
}

function jiraConfig(opts: JiraOptions): JiraConfig | undefined {
  return opts.cfg ?? loadConfig()?.jira;
}

function urlFor(cfg: JiraConfig | undefined, apiPath: string): string {
  try {
    const b = new URL(cfg?.baseUrl ?? '');
    return `${b.origin}${b.pathname.replace(/\/+$/, '')}${apiPath}`;
  } catch {
    return `<jira.baseUrl>${apiPath}`;
  }
}

// ---------------------------------------------------------------------------

/**
 * `harness jira comment --key <KEY> --body-file <file>`: the file's text is the comment, sent as
 * written (Jira markup) after hidden Unicode is removed. Empty, longer than 30000 characters, or
 * carrying a line that looks like a credential, it is refused; nothing in it is rewritten.
 */
async function jiraCommentBody(opts: JiraOptions): Promise<JiraOutcome> {
  if (!opts.key) return fail('--body-file needs --key <KEY>, the ticket the comment goes on, for example: harness jira comment --key SHOP-102 --body-file report.jira.txt', 2);
  if (!JIRA_KEY_RE.test(opts.key)) return fail(`"${oneLine(opts.key, 40)}" is not a Jira issue key (expected something like SHOP-102)`, 2);
  const key = opts.key;
  const text = stripHiddenUnicode((opts.body ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')).trim();
  if (!text) return fail('the --body-file is empty; write the comment in it (Jira markup)');
  if (text.length > MAX_COMMENT_BODY_CHARS) return fail(`the --body-file holds ${text.length} characters; a comment takes at most ${MAX_COMMENT_BODY_CHARS}. Shorten it and run this again`);
  const secrets = secretLines(text);
  const strong = secrets.filter((x) => x.valueShaped);
  if (strong.length) return fail(`line ${strong.map((x) => x.line).slice(0, 5).join(', ')} of the --body-file looks like a credential (${strong[0].name}); remove it and run this again. A comment never holds one`);
  const weak = secrets.filter((x) => !x.valueShaped);
  const warn = weak.length ? `\nWarning: line ${weak.map((x) => x.line).slice(0, 5).join(', ')} pairs a secret-like name with a value (${weak[0].name}); make sure no real value is in the comment.` : '';
  const cfg = jiraConfig(opts);
  const apiPath = `/rest/api/2/issue/${encodeURIComponent(key)}/comment`;
  const request: JiraRequest = { method: 'POST', url: urlFor(cfg, apiPath), body: { body: text } };
  if (opts.dryRun) return { exitCode: 0, message: `Dry run: would add this comment to ${key} (${text.length} characters, sent as written); nothing was sent.${warn}\n\n${text}`, requests: [request], sent: false };
  const st = jiraSetup(cfg, opts.env ?? process.env, 'harness-jira');
  if (!st.ok) return fail(st.message, st.exit);
  const r = await jiraPost(st.setup, apiPath, request.body, key);
  if (!r.ok) return fail(r.message);
  let id: string | undefined;
  try {
    const j = JSON.parse(r.body) as { id?: unknown };
    if (typeof j.id === 'string' || typeof j.id === 'number') id = String(j.id);
  } catch {
    /* the comment was accepted either way */
  }
  return { exitCode: 0, message: `Added a comment to ${key}${id ? ` (comment ${id})` : ''}.${warn}`, requests: [request], ...(id ? { commentId: id } : {}), sent: true };
}

export async function jiraComment(opts: JiraOptions): Promise<JiraOutcome> {
  if (opts.body !== undefined) return jiraCommentBody(opts);
  const ctx = taskContext(opts);
  if (isOutcome(ctx)) return ctx;
  const wf = firstFile(ctx.dirs, 'writeup.md');
  if (!wf) return fail(`no write-up for ${ctx.taskId}; run \`harness gate\` first (it writes the write-up when the gate passes), then run this again`);
  if (opts.key !== undefined && !JIRA_KEY_RE.test(opts.key)) return fail(`"${oneLine(opts.key, 40)}" is not a Jira issue key (expected something like SHOP-102)`, 2);
  const key = sourceKey(opts, ctx.taskId);
  if (!key) return fail(`${ctx.taskId} has no Jira ticket key (it was not read with \`harness intake --jira\`); pass --key <KEY>, for example: harness jira comment --key SHOP-102`, 2);
  const pr = prLink(opts, ctx.dirs);
  if (!pr.ok) return fail(pr.message, 2);
  const text = commentBody(readWriteup(fs.readFileSync(wf, 'utf8')), pr.url);
  const cfg = jiraConfig(opts);
  const apiPath = `/rest/api/2/issue/${encodeURIComponent(key)}/comment`;
  const request: JiraRequest = { method: 'POST', url: urlFor(cfg, apiPath), body: { body: text } };
  if (opts.dryRun) return { exitCode: 0, message: `Dry run: would add this comment to ${key}; nothing was sent.\n\n${text}`, requests: [request], sent: false };
  const st = jiraSetup(cfg, opts.env ?? process.env, 'harness-jira');
  if (!st.ok) return fail(st.message, st.exit);
  const r = await jiraPost(st.setup, apiPath, request.body, key);
  if (!r.ok) return fail(r.message);
  // The pull request the user named, recorded for the task when nothing recorded one (team setting: review signals, D10).
  if (opts.pr !== undefined && pr.url && !firstFile(ctx.dirs, 'pr.json')) {
    const rec: PrRecord = { url: pr.url, number: Number(/\/pull\/(\d+)/.exec(pr.url)?.[1] ?? 0), at: new Date().toISOString(), head: '', base: '', source: 'jira comment' };
    try {
      writeJson(path.join(ctx.dirs[0], 'pr.json'), rec);
    } catch {
      /* the comment is posted either way */
    }
  }
  let id: string | undefined;
  try {
    const j = JSON.parse(r.body) as { id?: unknown };
    if (typeof j.id === 'string' || typeof j.id === 'number') id = String(j.id);
  } catch {
    /* the comment was accepted either way */
  }
  return { exitCode: 0, message: `Added a comment to ${key}${id ? ` (comment ${id})` : ''}.`, requests: [request], ...(id ? { commentId: id } : {}), sent: true };
}

// ---------------------------------------------------------------------------

function sourceTexts(opts: CreateOptions, ctx: TaskContext): { ok: true; texts: string[] } | JiraOutcome {
  const from = (opts.from ?? '').trim();
  if (!from) return fail('say what the follow-up is about: --from blocked, --from feedback, or --from "<text>"', 2);
  if (from === 'blocked') {
    const ef = firstFile(ctx.dirs, 'evidence.json');
    const ev = ef ? readJsonOr<EvidenceFile | null>(ef, null) : null;
    if (!ev) return fail(`no gate evidence for ${ctx.taskId}; run \`harness gate\` first`);
    const reason = ev.verdict === 'BLOCKED' ? blockedReason(ev.reasons ?? []) : null;
    if (!reason) return fail(`the gate for ${ctx.taskId} is not BLOCKED (last verdict ${ev.verdict}); there is no blocked reason to open a ticket from`);
    return { ok: true, texts: [`Blocked: ${reason}`] };
  }
  if (from === 'feedback') {
    const wf = firstFile(ctx.dirs, 'writeup.md');
    if (!wf) return fail(`no write-up for ${ctx.taskId}; run \`harness gate\` first`);
    const items = readWriteup(fs.readFileSync(wf, 'utf8')).feedback;
    if (!items.length) return fail('the write-up has no "Feedback wanted" items');
    if (opts.one) return { ok: true, texts: [`Feedback wanted on ${ctx.taskId}:\n${items.map((i) => `* ${i}`).join('\n')}`] };
    if (items.length > MAX_FEEDBACK_TICKETS) return fail(`the write-up has ${items.length} feedback items, more than ${MAX_FEEDBACK_TICKETS} separate tickets; add --one to list them all in one ticket`);
    return { ok: true, texts: items };
  }
  return { ok: true, texts: [from] };
}

export async function jiraCreate(opts: CreateOptions): Promise<JiraOutcome> {
  if (opts.key !== undefined && !JIRA_KEY_RE.test(opts.key)) return fail(`"${oneLine(opts.key, 40)}" is not a Jira issue key (expected something like SHOP-102)`, 2);
  const cfg = jiraConfig(opts);
  const explicit = hasFields(opts);
  // a ticket written from fields needs no task; a follow-up (--from) takes its text from the task's run folder
  const ctx = explicit ? null : taskContext(opts);
  if (ctx && isOutcome(ctx)) return ctx;
  let texts: string[] = [];
  let fieldDraft: Draft | null = null;
  let acceptanceValue: string | null = null;
  /** Where the criteria go (the configured field, the one found by name, or the description) and why. */
  let target: AcceptanceTarget | null = null;
  /** The preview lines about the criteria: how many items (a wrapped file shows here), which field receives them and why. */
  let acceptanceNote = '';
  const project = opts.project ?? cfg?.project;
  const type = (opts.type ?? (explicit ? 'Story' : cfg?.followupType) ?? 'Task').trim() || 'Task';
  if (explicit) {
    if (opts.from) return fail('--from and the field flags (--title, --description, --acceptance, --from-brief) do not combine; a ticket is either a follow-up or written from its fields', 2);
    const f = await resolveFields(opts, null, cfg);
    if ('exitCode' in f) return f;
    if (!f.title) return fail('a new ticket needs a title: --title "<text>" (or --from-brief)', 2);
    const desc = f.description ?? '';
    const ac = f.acceptance ? acceptanceList(f.acceptance) : null;
    if (ac) {
      target = acceptanceTarget(cfg, project, { type });
      if (target.field) acceptanceValue = ac;
      // Criteria sent to a field are not in the description shown above them: print them here.
      acceptanceNote = `\n  ${acceptanceWhere(ac, target.field, target.why)}${target.field ? `\n${ac.split('\n').map((l) => `    ${l}`).join('\n')}` : ''}`;
    }
    fieldDraft = { summary: f.title, description: ac && !target?.field ? withAcceptanceSection(desc, ac) : desc };
  } else {
    const src = sourceTexts(opts, ctx!);
    if (!('texts' in src)) return src;
    texts = src.texts;
  }
  if (!project || !/^[A-Z][A-Z0-9_]+$/.test(project)) return fail(project ? `"${oneLine(project, 40)}" is not a project key (for example SHOP)` : 'no project: pass --project <KEY>, or run: harness config set jira.project SHOP', 2);
  const key = ctx ? sourceKey(opts, ctx.taskId) : (opts.key ?? null);
  const pr = ctx ? prLink(opts, ctx.dirs) : { ok: true as const, url: null };
  if (!pr.ok) return fail(pr.message, 2);
  const drafts = fieldDraft ? [fieldDraft] : texts.map((t) => draftFor(t, key, pr.url));
  const requests: JiraRequest[] = drafts.map((d) => ({
    method: 'POST',
    url: urlFor(cfg, '/rest/api/2/issue'),
    body: { fields: { project: { key: project }, summary: d.summary, description: d.description, issuetype: { name: type }, ...(acceptanceValue && target?.field ? { [target.field]: acceptanceValue } : {}) } },
  }));
  const shown = drafts
    .map((d, i) => `Draft ${i + 1} of ${drafts.length} (${project}, ${type}${key ? `, relates to ${key}` : ''})\n  Summary: ${d.summary}\n  Description:\n${d.description.split('\n').map((l) => `    ${l}`).join('\n')}${acceptanceNote}`)
    .join('\n\n');
  if (opts.dryRun || !opts.yes) {
    const tail = opts.dryRun ? 'Dry run: nothing was sent.' : `Nothing was sent. Add --yes to create the ticket${drafts.length > 1 ? 's' : ''} in Jira.`;
    return { exitCode: 0, message: `${shown}\n\n${tail}`, requests, drafts, sent: false };
  }
  const st = jiraSetup(cfg, opts.env ?? process.env, 'harness-jira');
  if (!st.ok) return fail(st.message, st.exit);
  const created: Array<{ key: string; url: string; linked: boolean }> = [];
  const notes: string[] = [];
  for (const req of requests) {
    const r = await jiraPost(st.setup, '/rest/api/2/issue', req.body, 'the new ticket');
    if (!r.ok) {
      const done = created.length ? ` (already created: ${created.map((c) => c.key).join(', ')})` : '';
      return { ...fail(`${r.message}${done}`), created, drafts, sent: created.length > 0 };
    }
    let newKey = '';
    try {
      const j = JSON.parse(r.body) as { key?: unknown };
      if (typeof j.key === 'string' && JIRA_KEY_RE.test(j.key)) newKey = j.key;
    } catch {
      /* handled below */
    }
    if (!newKey) return { ...fail('Jira accepted the ticket but answered without its key; check the project in Jira before trying again'), created, drafts, sent: true };
    let linked = false;
    if (key) {
      const l = await jiraPost(st.setup, '/rest/api/2/issueLink', { type: { name: 'Relates' }, inwardIssue: { key: newKey }, outwardIssue: { key } }, 'the link');
      if (l.ok) linked = true;
      else notes.push(`${newKey} was created but not linked to ${key}: ${l.message}`);
    }
    created.push({ key: newKey, url: `${st.setup.base.origin}${st.setup.prefix}/browse/${newKey}`, linked });
  }
  const lines = created.map((c) => `Created ${c.key}: ${c.url}${c.linked ? ` (linked to ${key})` : ''}`);
  return { exitCode: 0, message: [...lines, ...notes].join('\n'), created, drafts, requests, sent: true };
}

// ---------------------------------------------------------------------------
// Fields: a new ticket written from them, or an update of an existing one
// ---------------------------------------------------------------------------

function hasFields(o: TicketFields): boolean {
  return o.title !== undefined || o.description !== undefined || (o.acceptance?.length ?? 0) > 0 || o.fromBrief !== undefined;
}

/** The brief's criteria as the ticket should state them: the testable rewrite where one was made, with the answers given. */
export function briefAcceptanceLines(b: BriefFile): string[] {
  const dropped = new Set(b.dropped.map((d) => d.id));
  return b.criteria
    .filter((c) => !dropped.has(c.id))
    .map((c) => {
      const answers = b.clarifications.filter((x) => x.criterionId === c.id && !x.unattended && x.a && x.a !== c.text).map((x) => x.a);
      return `${c.ears ?? c.text}${answers.length ? ` (${answers.join('; ')})` : ''}`;
    });
}

/** Title, description and acceptance from the flags and, when asked, a brief (flags win over the brief). */
async function resolveFields(o: TicketFields, key: string | null, _cfg: JiraConfig | undefined): Promise<{ title?: string; description?: string; acceptance?: string[] } | JiraOutcome> {
  let out: { title?: string; description?: string; acceptance?: string[] } = {};
  if (o.fromBrief !== undefined) {
    const b = o.fromBrief === true ? (key ? listBriefs().find((x) => x.jiraKey === key) : undefined) : loadBrief(o.fromBrief);
    if (!b) return fail(o.fromBrief === true ? `no brief was read from ${key ?? 'this ticket'}; pass --from-brief <id> (harness intake list shows them)` : `no brief ${oneLine(o.fromBrief, 40)}`, 2);
    out = { title: b.title, description: b.description, acceptance: briefAcceptanceLines(b) };
  }
  if (o.title !== undefined) out.title = o.title.trim();
  if (o.description !== undefined) out.description = o.description;
  if (o.acceptance?.length) out.acceptance = o.acceptance;
  if (out.title !== undefined && !out.title) return fail('the title is empty', 2);
  if (out.title && out.title.length > 255) return fail('the title is longer than 255 characters (Jira\'s limit)', 2);
  return out;
}

/**
 * `harness jira update <KEY> [--title] [--description] [--acceptance ...] [--from-brief [id]] [--dry-run] [--yes]`:
 * read the issue, show each changed field before and after, and with `--yes`
 * `PUT /rest/api/2/issue/<KEY>` with only the fields given. Acceptance criteria go
 * to `jira.acceptanceField` when set, else to the field the Jira cache found by
 * name for the ticket's project (`acceptanceTarget`), else into the description's
 * "Acceptance Criteria" section (replaced, or added at the end). The preview says
 * which, and why.
 */
export async function jiraUpdate(opts: UpdateOptions): Promise<JiraOutcome> {
  const key = (opts.key ?? '').trim();
  if (!JIRA_KEY_RE.test(key)) return fail(`"${oneLine(key, 40)}" is not a Jira issue key (expected something like SHOP-102)`, 2);
  if (!hasFields(opts)) return fail('nothing to change: pass --title "<text>", --description "<text>" (or --description-file), --acceptance "<criterion>" (repeat it, or --acceptance-file), or --from-brief', 2);
  const cfg = jiraConfig({ cfg: opts.cfg });
  const f = await resolveFields(opts, key, cfg);
  if ('exitCode' in f) return f;
  const env = opts.env ?? process.env;
  const target = f.acceptance ? acceptanceTarget(cfg, projectOf(key)) : null;
  const cur = await readJiraFields(key, cfg, env, target?.field);
  if (!cur.ok) return fail(cur.message, cur.exit);
  const fields: Record<string, string> = {};
  const shown: string[] = [];
  if (f.title !== undefined && f.title !== cur.fields.summary) fields.summary = f.title;
  shown.push(fieldDiff('Title', cur.fields.summary, f.title ?? cur.fields.summary));
  let description = f.description ?? cur.fields.description;
  if (f.acceptance && target) {
    const ac = acceptanceList(f.acceptance);
    shown.push(acceptanceWhere(ac, target.field, target.why));
    if (target.field) {
      if (ac !== cur.fields.acceptance) fields[target.field] = ac;
      shown.push(fieldDiff(`Acceptance criteria (${target.field})`, cur.fields.acceptance, ac));
    } else description = withAcceptanceSection(description, ac);
  }
  if (description !== cur.fields.description) fields.description = description;
  shown.push(fieldDiff('Description', cur.fields.description, description));
  const apiPath = `/rest/api/2/issue/${encodeURIComponent(key)}`;
  const request: JiraRequest = { method: 'PUT', url: urlFor(cfg, apiPath), body: { fields } };
  const head = `${key}: ${Object.keys(fields).length ? `${Object.keys(fields).length} field${Object.keys(fields).length === 1 ? '' : 's'} to change` : 'nothing differs from what Jira holds'}`;
  if (!Object.keys(fields).length) return { exitCode: 0, message: `${head}.\n\n${shown.join('\n')}`, requests: [], sent: false };
  if (opts.dryRun || !opts.yes) {
    const tail = opts.dryRun ? 'Dry run: nothing was sent.' : 'Nothing was sent. Add --yes to update the ticket in Jira.';
    return { exitCode: 0, message: `${head}\n\n${shown.join('\n')}\n\n${tail}`, requests: [request], sent: false };
  }
  const st = jiraSetup(cfg, env, 'harness-jira');
  if (!st.ok) return fail(st.message, st.exit);
  const r = await jiraSend(st.setup, 'PUT', apiPath, request.body, key);
  if (!r.ok) return fail(r.message);
  return { exitCode: 0, message: `Updated ${key}: ${Object.keys(fields).map((k) => (k === 'summary' ? 'title' : k)).join(', ')}.\n\n${shown.join('\n')}`, requests: [request], sent: true };
}

// ---------------------------------------------------------------------------
// Drafts: `jira draft` and `draft --check` (the agent's), `create --draft` (the agent's; the send asks the user)
// ---------------------------------------------------------------------------

export interface DraftOutcome {
  exitCode: number;
  message: string;
  json: Record<string, unknown>;
}

function draftFail(message: string, exitCode = 1): DraftOutcome {
  const m = redactText(message);
  return { exitCode, message: m, json: { exitCode, message: m } };
}

export type TicketHow = 'for' | 'task' | 'current' | 'newest' | 'none';

/**
 * The ticket a draft is about (D8, H2): `--for <KEY>`, `--task <id>`, the
 * current task of the repository containing `--repo` or the working folder
 * (which ends the search even when its brief has no Jira key), and only when
 * no current task resolves, the newest brief read from Jira (a guess, said so).
 */
export function currentTicket(o: { for?: string; task?: string; repo?: string }): { key: string | null; brief: BriefFile | null; how: TicketHow } | DraftOutcome {
  if (o.for !== undefined && o.task !== undefined) return draftFail('--for and --task do not combine; name the ticket one way', 2);
  if (o.for !== undefined) {
    if (!JIRA_KEY_RE.test(o.for)) return draftFail(`"${oneLine(o.for, 40)}" is not a Jira issue key (expected something like SHOP-102)`, 2);
    return { key: o.for, brief: listBriefs().find((b) => b.jiraKey === o.for) ?? null, how: 'for' };
  }
  if (o.task !== undefined) {
    if (!validId(o.task)) return draftFail(`invalid task id ${JSON.stringify(o.task.slice(0, 40))}`, 2);
    const b = loadBrief(o.task);
    if (!b) return draftFail(`no brief ${o.task} (harness intake list shows them)`, 2);
    return { key: b.jiraKey && JIRA_KEY_RE.test(b.jiraKey) ? b.jiraKey : null, brief: b, how: 'task' };
  }
  const root = o.repo ? path.resolve(o.repo) : nearestRepoRoot(process.cwd());
  const cur = root ? getCurrentTask(repoIdFor(root)) : null;
  const b = cur ? loadBrief(cur) : null;
  if (b) return { key: b.jiraKey && JIRA_KEY_RE.test(b.jiraKey) ? b.jiraKey : null, brief: b, how: 'current' };
  const newest = listBriefs().find((x) => x.jiraKey && JIRA_KEY_RE.test(x.jiraKey));
  if (newest) return { key: newest.jiraKey!, brief: newest, how: 'newest' };
  return { key: null, brief: null, how: 'none' };
}

export function draftsDir(): string {
  return path.join(inboxHome(), 'drafts');
}

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Under `<inbox>/drafts/` (by real path): the only place a check rewrites a file (R3). */
function inDrafts(real: string): boolean {
  const dir = realOrSelf(draftsDir());
  const rel = path.relative(dir, real);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

interface DraftFile {
  abs: string;
  real: string;
  text: string;
  bytes: Buffer;
  inDrafts: boolean;
}

/** The one reader of a draft for --check and create --draft (R3, C4): a regular file, not a link, not a secret, the suffix, the size. */
export function readDraftFile(file: string): DraftFile | DraftOutcome {
  const abs = path.resolve(file);
  if (!abs.endsWith(DRAFT_SUFFIX)) return draftFail(`${abs} is not a ticket draft (the name ends in ${DRAFT_SUFFIX})`, 2);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return draftFail(`cannot read ${abs}`, 2);
  }
  if (st.isSymbolicLink()) return draftFail(`${abs} is a symbolic link; a draft is a plain file`, 2);
  if (!st.isFile()) return draftFail(`${abs} is not a file`, 2);
  if (st.size > MAX_DRAFT_BYTES) return draftFail(`${abs} is ${st.size} bytes; a draft is at most ${MAX_DRAFT_BYTES}`, 2);
  const real = realOrSelf(abs);
  if (isSecretFile(real) || SECRET_EXTRA_RE.test(real) || isSecretFile(abs) || SECRET_EXTRA_RE.test(abs)) return draftFail(`${abs} is a secret file by its name; it is not read`, 2);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(real);
  } catch {
    return draftFail(`cannot read ${abs}`, 2);
  }
  return { abs, real, text: bytes.toString('utf8'), bytes, inDrafts: inDrafts(real) };
}

function isDraftFile(x: DraftFile | DraftOutcome): x is DraftFile {
  return 'real' in x;
}

/** What the check and the create read from the cache for a project. */
function draftContext(project: string | null, cfg: JiraConfig | undefined, key: string | null, flags: { project?: string; type?: string; key?: string }, notes: string[]) {
  let fields: FieldsFile | null = null;
  let practice: PracticeFile | null = null;
  let epics: ReturnType<typeof epicList> = [];
  if (project && JIRA_PROJECT_RE.test(project)) {
    try {
      fields = loadFields(project, cfg, notes);
      practice = loadPractice(project);
      epics = epicList(project);
    } catch {
      /* no cache */
    }
  }
  const refresh = `harness jira fetch --from ${key ?? `<a ${project ?? 'project'} ticket key>`} --since`;
  return { fields, practice, epics, cfg, flags, refresh };
}

function problemLines(problems: DraftProblem[]): string[] {
  return problems.map((p) => `${p.level}: ${p.message}`);
}

/** The project a draft names, for the cache lookup: the flag, the header, the config. */
function draftProject(text: string, flag: string | undefined, cfg: JiraConfig | undefined): string | null {
  const p = flag ?? parseDraft(text).header.project ?? cfg?.project ?? null;
  return p && JIRA_PROJECT_RE.test(p) ? p : null;
}

/** A key of the draft's project to name in the refresh command: a related ticket, else the epic. */
function draftKey(text: string, project: string | null, extra?: string): string | null {
  const h = parseDraft(text).header;
  return [extra, ...(h.links ?? []), h.epic].find((k): k is string => !!k && projectOf(k) === project) ?? null;
}

/** `harness jira draft --check <file>`. */
export async function jiraDraftCheck(opts: { file: string; cfg?: JiraConfig }): Promise<DraftOutcome> {
  const f = readDraftFile(opts.file);
  if (!isDraftFile(f)) return f;
  const cfg = jiraConfig({ cfg: opts.cfg });
  const notes: string[] = [];
  const project = draftProject(f.text, undefined, cfg);
  const ctx = draftContext(project, cfg, draftKey(f.text, project), {}, notes);
  const c = checkDraft(f.text, ctx, { hidden: f.inDrafts ? 'fixed' : { error: `the file is outside ${draftsDir()}, where the check does not rewrite it; remove them, or move the draft there and check it again` } });
  const L: string[] = [`Draft ${f.abs} (${c.payload.project ?? 'no project'}, ${c.payload.type})`];
  const parseErrors = c.parsed.problems.some((p) => p.level === 'error');
  let rewrote = false;
  if ((c.converted.length || c.parsed.hidden) && !parseErrors) {
    if (f.inDrafts) {
      const raw = stripHiddenUnicode(f.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'));
      // The header as parseDraft split it: the lines before the first blank (or whitespace-only) line.
      const head = raw.split('\n').slice(0, c.parsed.bodyStart - 2).join('\n');
      writeTextAtomic(f.real, `${head}\n\n${c.body}`);
      rewrote = true;
      if (c.converted.length) L.push(`rewrote ${f.abs}: ${c.converted.length} line${c.converted.length === 1 ? '' : 's'} converted to Jira wiki markup`);
      else L.push(`rewrote ${f.abs} without its hidden characters`);
    } else if (c.converted.length) L.push(`${c.converted.length} line${c.converted.length === 1 ? '' : 's'} would convert to Jira wiki markup; the file is outside ${draftsDir()}, so it is not rewritten (create --draft sends the converted body below)`);
    for (const x of c.converted.slice(0, 40)) L.push(`  line ${c.parsed.bodyStart + x.line - 1}: ${short(x.from, 70)} -> ${short(x.to, 70)}`);
  }
  const setting = loadConfig()?.setting;
  if (setting === 'team' && nearestRepoRoot(path.dirname(f.real))) c.problems.push({ level: 'warning', message: `the draft is inside a repository; drafts belong in ${draftsDir()}: move it before committing anything` });
  for (const n of notes) c.problems.push({ level: 'note', message: n });
  const errors = c.problems.filter((p) => p.level === 'error');
  L.push(...problemLines(c.problems));
  if (!f.inDrafts && c.converted.length && !parseErrors) L.push('', 'The body as it will be sent:', ...c.body.split('\n').map((l) => `  ${l}`));
  L.push('', ...c.shown, '');
  const command = createCommand(f.abs, true);
  if (errors.length) L.push(`${errors.length} error${errors.length === 1 ? '' : 's'}: fix them in the file and check again: harness jira draft --check ${JSON.stringify(f.abs)}`);
  else L.push(`Draft OK. Next: ${command}   (it shows the ticket as Jira will receive it, then sends it; the user approves the send at your permission prompt; without --yes it only shows it)`);
  const warnings = c.problems.filter((p) => p.level === 'warning').length;
  instrument({ event: 'jira.draft', ids: { outcome: errors.length ? 'checked-errors' : 'checked-ok', source: 'none' }, counts: { defaults: 0, hints: c.parsed.hints, errors: errors.length, warnings, converted: c.converted.length, injection: c.injection } });
  const exitCode = errors.length ? 1 : 0;
  const json = redactObject({ exitCode, file: f.abs, rewrote, problems: c.problems, converted: c.converted.length, command, ...(errors.length ? {} : { payload: { fields: c.payload.fields, links: c.payload.links } }) });
  // redaction by construction: a credential in the draft is an error above and never printed back
  return { exitCode, message: redactText(L.join('\n')), json };
}

/** The created records of a draft: the one beside it, and the harness home's copy (sha + key) per project. */
function createdRecordPath(abs: string): string {
  return abs.slice(0, -DRAFT_SUFFIX.length) + CREATED_SUFFIX;
}

interface CreatedEntry {
  draftSha256: string;
  key: string | null;
  createdAt: string;
  draft: string;
}

function homeCreatedPath(project: string): string {
  return path.join(jiraDir(project), 'created.json');
}

function homeCreated(project: string | null): CreatedEntry[] {
  if (!project) return [];
  try {
    return readJsonOr<{ entries?: CreatedEntry[] }>(homeCreatedPath(project), {}).entries ?? [];
  } catch {
    return [];
  }
}

export interface CreateDraftOptions {
  file: string;
  project?: string;
  type?: string;
  key?: string;
  yes?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  cfg?: JiraConfig;
  now?: Date;
}

/**
 * `harness jira create --draft <file>` (the send asks the user at the agent's prompt): the same check as
 * `draft --check` (any error refuses), the ticket as Jira will receive it,
 * and with `--yes` the POST, the links, and the created record beside the
 * draft and in the harness home (a second `--yes` of the same draft is refused).
 */
export async function jiraCreateDraft(opts: CreateDraftOptions): Promise<JiraOutcome> {
  if (opts.key !== undefined && !JIRA_KEY_RE.test(opts.key)) return fail(`"${oneLine(opts.key, 40)}" is not a Jira issue key (expected something like SHOP-102)`, 2);
  if (opts.project !== undefined && !JIRA_PROJECT_RE.test(opts.project)) return fail(`"${oneLine(opts.project, 40)}" is not a project key (for example SHOP)`, 2);
  const f = readDraftFile(opts.file);
  if (!isDraftFile(f)) return { exitCode: f.exitCode, message: f.message };
  const cfg = jiraConfig({ cfg: opts.cfg });
  const notes: string[] = [];
  const project = draftProject(f.text, opts.project, cfg);
  const flags = { ...(opts.project ? { project: opts.project } : {}), ...(opts.type ? { type: opts.type } : {}), ...(opts.key ? { key: opts.key } : {}) };
  const c = checkDraft(f.text, draftContext(project, cfg, draftKey(f.text, project, opts.key), flags, notes), { hidden: { error: `run: harness jira draft --check ${JSON.stringify(f.abs)} (it removes them when the draft is in ${draftsDir()})` } });
  for (const n of notes) c.problems.push({ level: 'note', message: n });
  const errors = c.problems.filter((p) => p.level === 'error');
  if (errors.length) return fail(`the draft has ${errors.length} error${errors.length === 1 ? '' : 's'}; nothing was sent. Run: harness jira draft --check ${JSON.stringify(f.abs)}\n${problemLines(errors).join('\n')}`);
  const sha = sha256(f.bytes);
  const recordFile = createdRecordPath(f.abs);
  const record = readJsonOr<{ key?: string | null; unconfirmed?: boolean } | null>(recordFile, null);
  const earlier = homeCreated(c.payload.project).find((e) => e.draftSha256 === sha);
  const already = record ? (record.key ? `already created as ${record.key} (${recordFile})` : `an earlier run was accepted by Jira without a key (${recordFile}); look the ticket up in Jira before removing the record`) : earlier ? `this draft, as it is now, was already created as ${earlier.key ?? 'a ticket Jira gave no key for'} on ${earlier.createdAt.slice(0, 10)}; edit it to make another ticket` : null;
  const request: JiraRequest = { method: 'POST', url: urlFor(cfg, '/rest/api/2/issue'), body: { fields: c.payload.fields } };
  const linkReqs: JiraRequest[] = c.payload.links.map((k) => ({ method: 'POST', url: urlFor(cfg, '/rest/api/2/issueLink'), body: { type: { name: 'Relates' }, inwardIssue: { key: 'NEW' }, outwardIssue: { key: k } } }));
  const warnings = problemLines(c.problems.filter((p) => p.level !== 'error'));
  const head = [...(already ? [`${already}; nothing will be sent.`] : []), ...warnings, ...c.shown];
  if (already && opts.yes && !opts.dryRun) return fail(`${already}; nothing was sent. Remove ${recordFile} only to create another ticket from this draft.`);
  if (opts.dryRun || !opts.yes) {
    const tail = already ? '' : opts.dryRun ? 'Dry run: nothing was sent.' : 'Nothing was sent. Add --yes to create the ticket in Jira.';
    return { exitCode: 0, message: [...head, '', tail].join('\n').trimEnd(), requests: redactObject([request, ...linkReqs]), sent: false };
  }
  const st = jiraSetup(cfg, opts.env ?? process.env, 'harness-jira');
  if (!st.ok) return fail(st.message, st.exit);
  const r = await jiraPost(st.setup, '/rest/api/2/issue', request.body, 'the new ticket');
  if (!r.ok) return fail(r.message);
  let newKey = '';
  try {
    const j = JSON.parse(r.body) as { key?: unknown };
    if (typeof j.key === 'string' && JIRA_KEY_RE.test(j.key)) newKey = j.key;
  } catch {
    /* handled below */
  }
  const now = (opts.now ?? new Date()).toISOString();
  const project2 = c.payload.project;
  const saveRecords = (key: string | null, extra: Record<string, unknown>) => {
    writeJson(recordFile, { version: 1, key, ...extra, createdAt: now, draft: f.abs, draftSha256: sha, project: project2, type: c.payload.type, fields: Object.keys(c.payload.fields), by: 'harness jira create --draft' });
    if (project2) {
      try {
        writeJson(homeCreatedPath(project2), { version: 1, entries: [...homeCreated(project2), { draftSha256: sha, key, createdAt: now, draft: f.abs }].slice(-500) });
      } catch {
        /* the record beside the draft holds it */
      }
    }
  };
  if (!newKey) {
    saveRecords(null, { unconfirmed: true, status: r.status });
    return { ...fail(`Jira accepted the ticket but answered without its key; check the project in Jira before trying again (recorded in ${recordFile})`), sent: true };
  }
  const url = `${st.setup.base.origin}${st.setup.prefix}/browse/${newKey}`;
  const links: Array<{ key: string; type: string; ok: boolean }> = [];
  const notesOut: string[] = [];
  for (const k of c.payload.links) {
    const l = await jiraPost(st.setup, '/rest/api/2/issueLink', { type: { name: 'Relates' }, inwardIssue: { key: newKey }, outwardIssue: { key: k } }, 'the link');
    links.push({ key: k, type: 'Relates', ok: l.ok });
    if (!l.ok) notesOut.push(`${newKey} was created but not linked to ${k}: ${l.message}`);
  }
  saveRecords(newKey, { url, links });
  const linked = links.filter((l) => l.ok).map((l) => l.key);
  return {
    exitCode: 0,
    message: [...head, '', `Created ${newKey}: ${url}${linked.length ? ` (linked to ${linked.join(', ')})` : ''}`, ...notesOut, `Recorded in ${recordFile}`].join('\n'),
    requests: redactObject([request, ...linkReqs]),
    created: [{ key: newKey, url, linked: linked.length > 0 }],
    sent: true,
  };
}

export interface DraftOptions {
  for?: string;
  task?: string;
  repo?: string;
  name?: string;
  project?: string;
  type?: string;
  summary?: string;
  epic?: string;
  relates?: string;
  cfg?: JiraConfig;
  now?: Date;
}

const VOCABULARY_IDS = new Set(['project', 'issuetype', 'summary', 'description', 'reporter', 'components', 'fixVersions', 'priority', 'labels', 'assignee', 'parent']);

/** The first draft name free for a base (`shop-102-followup-1`, `-2`, ...), reusing an unedited skeleton. */
function pickName(base: string, numbered: boolean): { name: string; file: string; replace: boolean; uncreated: string[] } {
  const uncreated: string[] = [];
  for (let n = 1; n < 1000; n++) {
    const name = numbered || n > 1 ? `${base}-${n}` : base;
    const file = path.join(draftsDir(), name + DRAFT_SUFFIX);
    if (!fs.existsSync(file)) return { name, file, replace: false, uncreated };
    const created = fs.existsSync(createdRecordPath(file));
    let skeleton = false;
    try {
      skeleton = parseDraft(fs.readFileSync(file, 'utf8')).skeleton;
    } catch {
      skeleton = false;
    }
    if (skeleton && !created) return { name, file, replace: true, uncreated };
    if (!created) uncreated.push(file);
  }
  throw new Error(`no free draft name for ${base}`);
}

/**
 * `harness jira draft`: write a ticket skeleton in `<inbox>/drafts/` with
 * defaults from (in order) the user's notes, the current ticket's brief, the
 * config, the project's field practice, and the built-ins; flags win over
 * all. Hints (`//`) carry the allowed values, the values in use, the epics
 * and the project understanding. An unedited skeleton is replaced (so a
 * draft written before the first fetch can be written again); an edited
 * draft is never overwritten.
 */
export async function jiraDraft(opts: DraftOptions): Promise<DraftOutcome> {
  for (const [flag, v] of [['--for', opts.for], ['--epic', opts.epic], ['--relates', opts.relates]] as const) {
    if (v !== undefined && !JIRA_KEY_RE.test(v)) return draftFail(`${flag}: "${oneLine(v, 40)}" is not a Jira issue key (expected something like SHOP-102)`, 2);
  }
  if (opts.project !== undefined && !JIRA_PROJECT_RE.test(opts.project)) return draftFail(`--project: "${oneLine(opts.project, 40)}" is not a project key (for example SHOP)`, 2);
  if (opts.name !== undefined && (!NAME_RE.test(opts.name) || RESERVED_NAMES.has(opts.name))) return draftFail(`--name takes a short name of lower-case letters, digits and dashes${RESERVED_NAMES.has(opts.name) ? `, not ${opts.name} (a user-only verb of harness jira)` : ''}`, 2);
  const ct = currentTicket(opts);
  if ('exitCode' in ct) return ct;
  const cfg = jiraConfig({ cfg: opts.cfg });
  const brief = ct.how === 'newest' ? null : ct.brief; // a guessed ticket lends no defaults (H2)
  const cached = listProjects();
  const project = opts.project ?? (ct.key ? projectOf(ct.key) : null) ?? brief?.jira?.project ?? (cfg?.project && JIRA_PROJECT_RE.test(cfg.project) ? cfg.project : null) ?? (cached.length === 1 ? cached[0] : null);
  const notesList: string[] = [];
  const ctx = draftContext(project, cfg, ct.key && ct.how !== 'newest' && projectOf(ct.key) === project ? ct.key : null, {}, notesList);
  const { fields: cat, practice, epics } = ctx;
  const userNotes = project ? readNotes(project) : '';
  const understanding = project ? projectSummaryFor(project) : null;
  const age = project ? cacheAge(project) : null;

  // Defaults: notes, then the brief, then config, then practice, then built-ins; flags win.
  const val: Partial<Record<DraftField, { value: string; from: string }>> = {};
  const offer = (f: DraftField, value: string | undefined, from: string) => {
    if (val[f] || !value) return;
    if (!defaultOk(f, value)) return notesList.push(`a default for ${FIELD_LABELS[f]} from ${from} was left out (not a valid value)`);
    val[f] = { value, from };
  };
  for (const [f, v] of Object.entries(noteDefaults(userNotes)) as Array<[DraftField, string]>) offer(f, v, 'from your notes');
  if (brief?.jira) {
    offer('epic', brief.jira.epic?.key, 'the brief');
    offer('team', brief.jira.team?.name, 'the brief');
    offer('components', brief.jira.components.join(', '), 'the brief');
  }
  if (project) offer('project', project, opts.project ? '--project' : ct.key ? `the ticket ${ct.key}` : brief?.jira ? 'the brief' : cfg?.project === project ? 'jira.project' : 'the only cached project');
  offer('type', cfg?.followupType, 'jira.followupType');
  const subtaskOrEpic = new Set((cat?.issueTypes ?? []).filter((t) => t.subtask || t.hierarchyLevel === 1 || /^epic$/i.test(t.name)).map((t) => t.name.toLowerCase()));
  const topType = (practice?.types ?? []).find((t) => !subtaskOrEpic.has(t.name.toLowerCase()) && !/^(epic|sub-?task)$/i.test(t.name));
  offer('type', topType?.name, `practice: ${topType ? Math.round((topType.count / Math.max(1, practice!.tickets)) * 100) : 0}% of tickets`);
  offer('type', 'Story', 'the built-in default');
  const typeName = opts.type ?? val.type?.value ?? 'Story';
  const pri = practice?.fields.priority;
  if (pri && pri.fillRate >= 0.5 && pri.values?.[0] && !/^bug$/i.test(typeName)) offer('priority', pri.values[0].value, `practice: ${Math.round((pri.values[0].count / Math.max(1, practice!.tickets)) * 100)}% of tickets`);
  if (ct.key && ct.how !== 'newest') offer('links', `relates ${ct.key}`, `the ${ct.how === 'for' ? 'ticket named with --for' : ct.how === 'task' ? 'task named with --task' : 'current ticket'}`);
  const set = (f: DraftField, v: string | undefined, from: string) => {
    if (v !== undefined) val[f] = { value: v, from };
  };
  set('project', opts.project, '--project');
  set('type', opts.type, '--type');
  set('summary', opts.summary === undefined ? undefined : oneLineClean(opts.summary).slice(0, 255), '--summary');
  set('epic', opts.epic, '--epic');
  set('links', opts.relates ? `relates ${opts.relates}` : undefined, '--relates');

  // Hints per field.
  const tm = cat?.issueTypes.find((t) => t.name.toLowerCase() === typeName.toLowerCase());
  const allowed = (id: string) => (tm?.fields[id]?.allowedValues ?? []).map((a) => a.name ?? a.value ?? '').filter(Boolean);
  const pct = (r: number) => `${Math.round(r * 100)}%`;
  const inUse = (id: string) => (practice?.fields[id]?.values ?? []).slice(0, 8).map((v) => `${v.value} ${v.count}`).join(', ');
  const hints: Partial<Record<DraftField, string[]>> = {};
  const hint = (f: DraftField, h: string | false | undefined | null) => {
    if (h) (hints[f] ??= []).push(h);
  };
  if (cat?.issueTypes.length) hint('type', `issue types: ${cat.issueTypes.filter((t) => !t.subtask).map((t) => t.name).join(', ')}`);
  const usedTypes = (practice?.types ?? []).filter((t) => !subtaskOrEpic.has(t.name.toLowerCase()) && !/^(epic|sub-?task)$/i.test(t.name));
  if (usedTypes.length) hint('type', `in use: ${usedTypes.slice(0, 5).map((t) => `${t.name} ${pct(t.count / Math.max(1, practice!.tickets))}`).join(', ')}`);
  const openEpics = epics.filter((e) => !e.key.startsWith('no-epic:')).sort((a, b) => Number(a.statusCategory === 'done') - Number(b.statusCategory === 'done')).slice(0, 12);
  if (openEpics.length) hint('epic', `epics: ${openEpics.map((e) => `${e.key} ${short(e.summary, 40)} (${e.status || '?'})`).join('; ')}`);
  for (const [f, id] of [['components', 'components'], ['fixVersions', 'fixVersions'], ['priority', 'priority']] as const) {
    const a = allowed(id);
    const use = inUse(id);
    const fr = practice?.fields[id];
    if (a.length) hint(f, `allowed: ${a.slice(0, 20).join(', ')}${fr ? `; filled in ${pct(fr.fillRate)} of ${project} tickets` : ''}`);
    if (use) hint(f, `in use: ${use}`);
  }
  if (brief?.jira?.fixVersions.length) hint('fixVersions', `the current ticket's fix version: ${brief.jira.fixVersions.join(', ')} (a follow-up often goes to the next release)`);
  if (inUse('labels')) hint('labels', `in use: ${inUse('labels')}`);
  hint('assignee', "(unassigned): not sent; Jira applies the project's default assignee");
  if (practice?.people.length) hint('assignee', `people seen: ${practice.people.slice(0, 8).map((p) => `${p.display}${p.id ? ` (${p.id})` : ''}`).join(', ')}; or name:<login> / accountId:<id>`);
  hint('reporter', '(unset): Jira sets you, the owner of the token');
  if (cat?.named.team) {
    const a = allowed(cat.named.team);
    if (a.length) hint('team', `allowed: ${a.slice(0, 20).join(', ')}`);
    else if (practice?.teams.length) hint('team', `in use: ${practice.teams.slice(0, 8).map((t) => t.name).join(', ')}`);
  }
  hint('sprint', 'a sprint id (a number), or (backlog)');
  if (practice?.storyPoints.scale.length) hint('storyPoints', `points in use: ${practice.storyPoints.scale.join(' ')}`);
  hint('links', 'relates <KEY>, separated by commas');
  if (ct.how === 'newest' && ct.key) hint('links', `related ticket guessed from the newest Jira brief: relates ${ct.key}`);

  const order: DraftField[] = ['project', 'type', 'summary', 'epic', 'labels', 'components', 'fixVersions', 'assignee', 'reporter', 'team', 'sprint', 'storyPoints', 'priority', 'links'];
  const fieldsOut: SkeletonField[] = order.map((f) => ({ label: FIELD_LABELS[f], value: f === 'summary' && !val.summary ? '<one line: what the ticket asks for>' : val[f]?.value ?? '', hints: hints[f] }));
  // Required fields of the type outside the vocabulary (H3): a raw line with what it allows.
  const named = new Set([cat?.named.epicLink, cat?.named.sprint, cat?.named.storyPoints, cat?.named.team].filter((x): x is string => !!x));
  for (const [id, meta] of Object.entries(tm?.fields ?? {})) {
    if (!meta.required || meta.hasDefault || VOCABULARY_IDS.has(id) || named.has(id)) continue;
    const a = (meta.allowedValues ?? []).map((x) => x.name ?? x.value ?? '').filter(Boolean);
    fieldsOut.push({ label: id, value: '', hints: [`${meta.name || id}, required for ${tm!.name}${a.length ? `; allowed: ${a.slice(0, 20).join(', ')}` : ` (schema ${meta.type || 'string'})`}`] });
  }

  const top: string[] = [
    'Jira ticket draft: header lines "Field: value" up to the first blank line, then the body.',
    'The body is Jira wiki markup, not Markdown: *bold*, {{code}}, * bullet, # numbered, h2. heading.',
    'Lines starting with // are hints and are never sent; (unset) leaves a field empty.',
  ];
  if (understanding) top.push(`${project} as understood on ${understanding.importedAt.slice(0, 10)} (${understanding.label}): ${short(understanding.summary, 600)}`);
  const own = ct.key && ct.how !== 'newest' && projectOf(ct.key) === project ? ct.key : null;
  const refreshLine = `harness jira fetch --from ${own ?? `<a ${project ?? 'project'} ticket key>`} --since`;
  // A partial catalogue (intake's bootstrap, or a fetch whose createmeta failed) has no types or field rules (F09).
  const fieldRules = !!cat && !cat.partial && cat.issueTypes.length > 0;
  if (project && !cat) top.push(`no field catalogue for ${project} yet: values are not checked offline (Jira checks them on create); refresh with: ${refreshLine}`);
  else if (project && !fieldRules) top.push(`the field rules of ${project} are not fetched yet: the type, required fields and allowed values are not checked offline; refresh with: ${refreshLine}`);
  else if (age?.stale) top.push(`the Jira cache for ${project} is ${age.days} days old; refresh with: ${refreshLine}`);
  for (const n of notesList) top.push(n);

  // The file: a named one, or the first free default name; an unedited skeleton is replaced, an edited draft never.
  let pick: { name: string; file: string; replace: boolean; uncreated: string[] };
  if (opts.name) {
    const file = path.join(draftsDir(), opts.name + DRAFT_SUFFIX);
    let replace = false;
    if (fs.existsSync(file)) {
      let skeleton = false;
      try {
        skeleton = parseDraft(fs.readFileSync(file, 'utf8')).skeleton;
      } catch {
        skeleton = false;
      }
      if (!skeleton || fs.existsSync(createdRecordPath(file))) return draftFail(`draft ${file} exists and was edited (or created); edit it, or pass another --name`);
      replace = true;
    }
    pick = { name: opts.name, file, replace, uncreated: [] };
  } else if (own) pick = pickName(`${slug(own)}-followup`, true);
  else if (val.summary) pick = pickName(slug(val.summary.value).slice(0, 50), false);
  else pick = pickName('ticket', true);
  const text = renderDraft(fieldsOut, top);
  try {
    fs.mkdirSync(draftsDir(), { recursive: true });
    writeTextAtomic(pick.file, text);
  } catch (e) {
    return draftFail(`cannot write ${pick.file}: ${oneLine((e as Error).message)}`);
  }
  const used = order.filter((f) => val[f] && f !== 'summary');
  const L = [pick.replace ? `Replaced the unedited skeleton ${pick.file}.` : `Wrote ${pick.file}${project ? ` (a ticket draft for ${project})` : ''}.`];
  if (used.length) L.push(`Defaults: ${used.map((f) => `${FIELD_LABELS[f]} ${short(val[f]!.value, 40)} (${val[f]!.from})`).join('; ')}`);
  if (ct.how === 'newest' && ct.key) L.push(`Related ticket guessed from the newest Jira brief (${ct.key}, ${ct.brief?.id}); pass --for <KEY> if this ticket is about something else.`);
  if (pick.uncreated.length) L.push(`An uncreated draft for ${ct.key} already exists: ${pick.uncreated[0]} (edit it, or pass --name for another).`);
  if (project && (!fieldRules || !age || age.stale)) L.push(`The Jira cache for ${project} is ${!cat || !age ? 'missing' : !fieldRules ? 'without its field rules' : `${age.days} days old`}: run ${refreshLine}, then harness jira draft again (it replaces this unedited skeleton).`);
  if (!project) L.push('No project is known: fill Project: in the header (or pass --project <KEY>).');
  L.push(`Next: fill the Summary and the body, then run: harness jira draft --check ${JSON.stringify(pick.file)}`);
  const source = ct.how === 'for' ? (ct.brief ? 'brief' : 'key') : ct.how === 'task' ? 'brief' : ct.how;
  const hintCount = Object.values(hints).reduce((n, h) => n + (h?.length ?? 0), 0) + top.length;
  instrument({ event: 'jira.draft', ids: { outcome: pick.replace ? 'replaced' : 'written', source }, counts: { defaults: used.length, hints: hintCount, errors: 0, warnings: 0, converted: 0, injection: 0 } });
  return { exitCode: 0, message: L.join('\n'), json: { exitCode: 0, file: pick.file, replaced: pick.replace, project, source, defaults: Object.fromEntries(used.map((f) => [f, val[f]!.from])), command: `harness jira draft --check ${JSON.stringify(pick.file)}` } };
}

