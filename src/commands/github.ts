/**
 * `harness github review send --draft <file> --verdict comment|approve|request-changes [--dry-run] [--json]`:
 * post ONE review on a pull request from the draft `harness investigate finish` wrote (src/github/review.ts).
 * The guard asks the user for it when an agent runs it with `--verdict comment`, denies every other verdict
 * to agents (the user runs those in a terminal), and allows `--dry-run`, which posts nothing. The command
 * refuses wrong use on its own as well: a draft outside the inbox, a link, a draft that is not the checked
 * one, another host, a closed or merged pull request, a head that moved.
 *
 * `harness github status [<PR url>] [--task <id>] [--json] [--no-comments]`: one pull request
 * read-only: its state, the checks on its head commit, its reviews and its comments, with what to do
 * next. The agent's (allowed without a prompt): it only reads, and only the configured GitHub host.
 * `harness github token set [--from-env <NAME>] | status | clear`: the GitHub token (the user's;
 * denied to every agent in every spelling, HARNESS_ADMIN_SECOND).
 * See src/github/README.md.
 *
 * Exit codes: 0 printed, posted, or the token kept, shown or removed; 1 GitHub could not be read or did
 * not take the review (unreachable, 401, 403, 404, 422, a redirect), or the draft is not the checked one, or
 * the pull request changed; 2 usage or not set up (no address and no linked pull request, an address or a
 * draft on another host, a draft outside the inbox, no token, a github.baseUrl that is not valid).
 */
import { takeAsk } from '../lib/askrecord';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CommandMeta } from '../cli';
import { flagStr, parseArgv, type Parsed } from '../lib/argv';
import { GITHUB_BOOLEANS } from '../guard/rails';
import { checkStillCurrent, loadDraft, payloadSecrets, postReview, renderPayload, reviewPayload, SEND_VERDICTS, type SendVerdict } from '../github/review';
import { loadInvestigation, saveInvestigation } from '../investigate/store';
import { repoIdFor } from '../lib/config';
import { readJsonOr } from '../lib/fsx';
import { nearestRepoRoot } from '../lib/git';
import { instrument } from '../lib/log';
import { runsDir } from '../lib/paths';
import { askHidden, isInteractive } from '../lib/prompt';
import { getCurrentTask, validId } from '../intake/brief';
import { mainWorktreeRoot } from '../land/gitops';
import { configuredGithubHost, daysUntil, githubGet, headerSafeToken, tokenExpiry, parseGithubPrUrl, type GithubHost } from '../github/api';
import { cleanLine, prStatusJson, readPrStatus, renderPrStatus } from '../github/status';
import { clearGithubCredentials, githubCredentialsPath, githubTokenEnvNames, loadGithubCredentials, resolveGithubToken, saveGithubCredentials } from '../github/token';

const REVIEW_USAGE = 'harness github review send --draft <file> --verdict comment|approve|request-changes [--dry-run] [--json]';
const USAGE = ['harness github status [<PR url>] [--task <id>] [--json] [--no-comments]', 'harness github token set [--from-env <NAME>]', 'harness github token status', 'harness github token clear', REVIEW_USAGE];

export const meta: CommandMeta = {
  name: 'github',
  summary: 'GitHub: read a pull request, its checks, reviews and comments (agent); send a finished peer review (asks you; a verdict is yours); keep the token (yours)',
  usage: USAGE.join(' | '),
  examples: [
    'harness github status https://github.com/acme/app/pull/7',
    'harness github status',
    'harness github status --task t-1a2b3c4d5e --no-comments',
    'harness github review send --draft ~/.harness-inbox/investigations/i-1a2b3c4d5e/review.draft.json --verdict comment --dry-run',
    'harness github review send --draft ~/.harness-inbox/investigations/i-1a2b3c4d5e/review.draft.json --verdict comment',
    'harness github token set',
    'harness github token set --from-env GH_ENTERPRISE_TOKEN',
    'harness github token status',
  ],
};

const MIN_TOKEN = 20;

export async function main(argv: string[]): Promise<number> {
  // the guard reads the line with the same boolean set (rails.ts GITHUB_BOOLEANS), so the two cannot disagree on what is a preview
  const p = parseArgv(argv, new Set(GITHUB_BOOLEANS));
  const sub = p.positional[0];
  if (sub === 'token') return tokenMain(p.positional[1], p.flags['from-env']);
  if (sub === 'status') return statusMain(p);
  if (sub === 'review') return reviewMain(p, argv);
  process.stderr.write(`github: ${sub ? `unknown subcommand ${sub}` : 'a subcommand is required'}\nUsage: ${meta.usage}\n`);
  return 2;
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

/** The pull request a task is linked to (`pr.json` in its run folder): `--task`, else the current task of the repository this runs in. */
function linkedPr(taskFlag: string | undefined): { ok: true; url: string } | { ok: false; message: string } {
  const root = nearestRepoRoot(process.cwd());
  const repoIds = root ? [...new Set([repoIdFor(mainWorktreeRoot(root) ?? root), repoIdFor(root)])] : [];
  let task = taskFlag;
  if (task !== undefined && !validId(task)) return { ok: false, message: '--task takes a task id (list them with harness intake list)' };
  if (task === undefined) task = repoIds.map((id) => getCurrentTask(id)).find((t): t is string => !!t);
  if (!task) return { ok: false, message: 'no pull request to read: pass its address (harness github status https://github.com/acme/app/pull/7), or --task <id> for a task with a linked pull request' };
  const files = repoIds.map((id) => path.join(runsDir(), id, task as string, 'pr.json'));
  if (taskFlag !== undefined) {
    // the task named by --task may belong to another repository than the one this runs in
    try {
      for (const d of fs.readdirSync(runsDir(), { withFileTypes: true }).filter((x) => x.isDirectory() && validId(x.name)).map((x) => x.name).sort()) files.push(path.join(runsDir(), d, task, 'pr.json'));
    } catch {
      /* no run folders yet */
    }
  }
  for (const f of files) {
    const rec = readJsonOr<{ url?: unknown } | null>(f, null);
    if (rec && typeof rec.url === 'string' && rec.url) return { ok: true, url: rec.url };
  }
  return { ok: false, message: `task ${task} has no pull request linked: pass the address, or link it first with harness task link --pr <url>` };
}

async function statusMain(p: Parsed): Promise<number> {
  const json = p.flags.json === true;
  const fail = (exitCode: number, message: string, outcome: string, status = 0): number => {
    instrument({ event: 'github.status', ids: { outcome }, counts: { exitCode, status } });
    if (json) process.stdout.write(JSON.stringify({ exitCode, message }, null, 2) + '\n');
    else process.stderr.write(`github: ${message}\n${exitCode === 2 && outcome === 'usage' ? `Usage: ${meta.usage}\n` : ''}`);
    return exitCode;
  };
  const taskFlag = flagStr(p, 'task');
  if (p.positional.length > 2 || (p.positional[1] !== undefined && taskFlag !== undefined)) return fail(2, 'status takes one pull request address, or --task <id>, not both', 'usage');
  const hostR = configuredGithubHost();
  if (!hostR.ok) return fail(2, hostR.message, 'bad-config');
  const host = hostR.host;
  let url = p.positional[1];
  if (url === undefined) {
    const l = linkedPr(taskFlag);
    if (!l.ok) return fail(2, l.message, 'no-pr');
    url = l.url;
  }
  const ref = parseGithubPrUrl(url, host);
  if (!ref.ok) return fail(2, ref.message, 'bad-address');
  const tok = resolveGithubToken(host);
  if (!tok) return fail(2, `no GitHub token for ${host.host}. The user runs \`harness github token set\` in a terminal (it asks for the token without showing it and keeps it where only the harness reads it); an agent cannot run that command`, 'no-token');
  const r = await readPrStatus(host, tok.token, ref.ref, { comments: p.flags.comments !== false });
  if (!r.ok) return fail(1, r.message, 'refused', r.status);
  const s = r.status;
  instrument({
    event: 'github.status',
    ids: { outcome: 'ok', state: s.state, source: tok.source },
    counts: { checks: s.checks.total, failing: s.checks.failing, pending: s.checks.pending, reviews: s.reviews.items.length, changesRequested: s.reviews.changesRequested, inline: s.comments.inlineTotal, conversation: s.comments.conversationTotal, hidden: s.hiddenRemoved },
  });
  process.stdout.write(json ? JSON.stringify(prStatusJson(s), null, 2) + '\n' : renderPrStatus(s));
  return 0;
}

// ---------------------------------------------------------------------------
// review send
// ---------------------------------------------------------------------------

/** The count key of a verdict in the `review.send` event. */
const VERDICT_KEY: Record<SendVerdict, string> = { comment: 'comment', approve: 'approve', 'request-changes': 'requestChanges' };

async function reviewMain(p: Parsed, argv: string[]): Promise<number> {
  // The hook's record that it asked about this command is taken first, whatever happens next (src/lib/askrecord.ts):
  // a run that then stops on a usage error or a stale draft has used its approval up, and the next one asks again.
  const approved = p.flags['dry-run'] === true || isInteractive() || takeAsk(['github', ...argv]);
  const json = p.flags.json === true;
  let investigation = '';
  const fail = (exitCode: number, message: string, outcome: string, status = 0): number => {
    instrument({ event: 'review.send', ids: { outcome, ...(investigation ? { investigation } : {}) }, counts: { exitCode, status } });
    if (json) process.stdout.write(JSON.stringify({ ok: false, exitCode, message }, null, 2) + '\n');
    else process.stderr.write(`github review: ${message}\n${exitCode === 2 && outcome === 'usage' ? `Usage: ${REVIEW_USAGE}\n` : ''}`);
    return exitCode;
  };
  if (p.positional[1] !== 'send' || p.positional.length > 2) return fail(2, p.positional.length > 2 ? `unexpected word ${JSON.stringify(String(p.positional[2]).slice(0, 40))}; the verdict goes after --verdict` : 'the only review command is: send', 'usage');
  // A preview is exactly the bare flag. Any other spelling (--dry-run=no, --no-dry-run) neither previews nor sends.
  const dryFlag = p.flags['dry-run'];
  if (dryFlag !== undefined && dryFlag !== true) return fail(2, 'write --dry-run without a value; nothing was posted', 'usage');
  const dry = dryFlag === true;
  const verdictFlag = p.flags.verdict;
  if (typeof verdictFlag !== 'string' || !(SEND_VERDICTS as readonly string[]).includes(verdictFlag)) {
    return fail(2, `--verdict must be given once, as one of: ${SEND_VERDICTS.join(', ')}. \`comment\` posts the comments without a verdict; a verdict is the user's to choose and to run`, 'usage');
  }
  const verdict = verdictFlag as SendVerdict;
  const draftFlag = p.flags.draft;
  if (typeof draftFlag !== 'string' || !draftFlag) return fail(2, '--draft takes the review.draft.json that `harness investigate finish` wrote (that command prints its path)', 'usage');

  const hostR = configuredGithubHost();
  if (!hostR.ok) return fail(2, hostR.message, 'bad-config');
  const host = hostR.host;
  const loaded = loadDraft(draftFlag, host);
  if (!loaded.ok) return fail(loaded.exit, loaded.message, 'bad-draft');
  investigation = loaded.investigation;
  const d = loaded.draft;
  const payload = reviewPayload(d, verdict);
  const secrets = payloadSecrets(payload);
  if (secrets.length) return fail(1, `the review text looks like it holds a credential (${secrets[0].name}, in ${secrets[0].where}${secrets.length > 1 ? `, and ${secrets.length - 1} more` : ''}); nothing was posted. Remove the value from the report and finish the review again`, 'secret');
  const where = `${d.owner}/${d.repo}#${d.number} on ${host.host}`;
  const lines = renderPayload(host, d, verdict, payload);

  if (dry) {
    instrument({ event: 'review.send', ids: { outcome: 'dry-run', investigation }, counts: { comments: payload.comments.length, [VERDICT_KEY[verdict]]: 1 } });
    const text = [`Dry run: this is exactly what would be posted as ONE review on ${where}. Nothing was posted.`, '', ...lines, '', 'When it is sent, the harness first checks that the pull request is still open and that its head is still this commit.', verdict === 'comment' ? 'To send it (the user approves the prompt): the same command without --dry-run.' : `To send it with the verdict "${verdict}": the user runs the same command without --dry-run in a terminal (an agent cannot).`].join('\n');
    process.stdout.write(json ? JSON.stringify({ ok: true, dryRun: true, posted: false, url: `${host.api}/repos/${d.owner}/${d.repo}/pulls/${d.number}/reviews`, request: payload, proposedVerdict: d.proposedVerdict, checkedBy: d.checkedBy }, null, 2) + '\n' : text + '\n');
    return 0;
  }

  // The command's own check under the guard's (src/lib/askrecord.ts): outside a terminal a review is sent only when
  // the hook, a moment ago, saw this very command and asked the user about it. A spelling the guard cannot read (a
  // script file, a package script under another name) never produced that record, and nothing is posted.
  if (!approved) {
    return fail(
      4,
      'a review is posted only with the user\'s approval: in a terminal, or from an agent as the plain command `harness github review send ...` that the approval prompt shows. This run did not come through that prompt (or the approval is older than ten minutes). Run the plain command again and let the user approve it; do not wrap it in a script or another command. Nothing was posted',
      'not-asked',
    );
  }
  const tok = resolveGithubToken(host);
  if (!tok) return fail(2, `no GitHub token for ${host.host}. The user runs \`harness github token set\` in a terminal; an agent cannot run that command. Nothing was posted`, 'no-token');
  const current = await checkStillCurrent(host, tok.token, d);
  if (!current.ok) return fail(current.exit, current.message, 'not-current', current.status);
  const posted = await postReview(host, tok.token, d, payload);
  if (!posted.ok) return fail(1, posted.message, posted.kind === 'network' ? 'unknown' : 'refused', posted.status);

  // Remember that it went out: a second send would post every comment twice.
  const inv = loadInvestigation(investigation);
  if (inv?.review) saveInvestigation({ ...inv, review: { ...inv.review, sent: { at: new Date().toISOString(), verdict, comments: payload.comments.length } } });
  instrument({ event: 'review.send', ids: { outcome: 'sent', investigation, source: tok.source }, counts: { comments: payload.comments.length, [VERDICT_KEY[verdict]]: 1, status: posted.status } });
  const url = `${host.web}/${d.owner}/${d.repo}/pull/${d.number}`;
  const text = [`Posted one review on ${where}: ${verdict === 'comment' ? 'comments only, no verdict' : `verdict "${verdict}"`}, ${payload.comments.length} comment${payload.comments.length === 1 ? '' : 's'} on changed lines.`, `  ${url}`, 'A review never authorizes merging: merging, replying and resolving threads stay with the user.'].join('\n');
  process.stdout.write(json ? JSON.stringify({ ok: true, posted: true, verdict, comments: payload.comments.length, pullRequest: url }, null, 2) + '\n' : text + '\n');
  return 0;
}

// ---------------------------------------------------------------------------
// token (the user's)
// ---------------------------------------------------------------------------

function hostLine(host: GithubHost): string {
  return `GitHub host: ${host.host} (${host.enterprise ? 'github.baseUrl' : 'github.baseUrl is not set'}), API ${host.api}`;
}

/**
 * `harness github token set|status|clear`: keep the GitHub token where only
 * the harness reads it (`~/secrets/github.json`), so it is not in the
 * environment every agent command inherits. `set` asks for the token without
 * echoing it; `--from-env <NAME>` takes it from that variable instead.
 * `status` says which host, where the token comes from and whose it is
 * (`GET /user`). The value is never printed.
 */
async function tokenMain(action: string | undefined, fromEnv: string | boolean | string[] | undefined): Promise<number> {
  if (action === 'clear') {
    process.stdout.write(clearGithubCredentials() ? 'Removed the GitHub token the harness kept.\n' : 'The harness kept no GitHub token.\n');
    return 0;
  }
  if (action !== 'set' && action !== 'status') {
    process.stderr.write(`github token: ${action ? `unknown action ${action}` : 'an action is required'} (set, status or clear)\n`);
    return 2;
  }
  const hostR = configuredGithubHost();
  if (!hostR.ok) {
    process.stderr.write(`github token: ${hostR.message}\n`);
    return 2;
  }
  const host = hostR.host;
  const envNames = githubTokenEnvNames(host);
  const envSet = envNames.find((n) => (process.env[n] || '').trim());

  if (action === 'status') {
    const kept = loadGithubCredentials();
    const tok = resolveGithubToken(host);
    process.stdout.write(hostLine(host) + '\n');
    if (!kept) process.stdout.write('Kept token: none.\n');
    else if (kept.host === host.host) process.stdout.write(`Kept token: yes, for ${kept.host}${kept.savedAt ? `, saved ${kept.savedAt.slice(0, 10)}` : ''} (${githubCredentialsPath()}).\n`);
    else process.stdout.write(`Kept token: for ${cleanLine(kept.host, 100)}, not for ${host.host}, so it is not used. Run \`harness github token set\` to keep one for ${host.host}.\n`);
    if (!tok) {
      process.stdout.write(`Token in use: none. Run: harness github token set\n`);
      return 0;
    }
    process.stdout.write(
      tok.source === 'stored'
        ? 'Token in use: the kept one.\n'
        : tok.source === 'env'
          ? `Token in use: the environment variable ${tok.envName} (it wins over a kept token, and every agent command inherits it; once the harness keeps the token, remove the variable).\n`
          : 'Token in use: the one `gh auth token` prints.\n',
    );
    const who = await githubGet(host, tok.token, '/user', 'the token check');
    if (!who.ok) {
      process.stdout.write(`Check failed: ${who.message}\n`);
      return 1;
    }
    const login = cleanLine((who.data as { login?: unknown } | null)?.login, 60);
    process.stdout.write(`Login: ${login || '(GitHub sent no login)'}\n`);
    const ends = tokenExpiry(who.headers);
    process.stdout.write(ends ? `Ends: ${ends.toISOString().slice(0, 10)} (in ${Math.max(0, daysUntil(ends))} days; then make a new one with the same settings and keep it with \`harness github token set\`)\n` : 'Ends: no end date reported by GitHub.\n');
    if (typeof who.headers['x-oauth-scopes'] !== 'string') process.stdout.write('Scopes: none reported, so this is a fine-grained token. It must be owned by the organisation that owns the repositories (one owned by your own account can read what everyone in the company sees, and write nothing), with Pull requests: Read and write to send reviews.\n');
    if (typeof who.headers['x-oauth-scopes'] === 'string') process.stdout.write(`Scopes: ${cleanLine(who.headers['x-oauth-scopes'], 300) || 'none'} (the harness only reads pull requests, checks, reviews and comments; the one write is \`harness github review send\`, which needs write access to pull requests).\n`);
    return 0;
  }

  let token: string;
  if (fromEnv !== undefined && fromEnv !== false) {
    const name = fromEnv === true ? envSet ?? envNames[0] : Array.isArray(fromEnv) ? fromEnv[fromEnv.length - 1] : fromEnv;
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
      process.stderr.write('github token set --from-env: give the NAME of the environment variable that holds the token, for example GH_ENTERPRISE_TOKEN; never the token itself.\n');
      return 2;
    }
    token = (process.env[name] || '').trim();
    if (!token) {
      process.stderr.write(`github token set --from-env: ${name} is not set in this terminal.\n`);
      return 2;
    }
  } else {
    if (!isInteractive()) {
      process.stderr.write('github token set: run it in your own terminal (it asks for the token without showing it), or use --from-env <NAME>.\n');
      return 2;
    }
    process.stdout.write(hostLine(host) + '\n');
    token = await askHidden(`Personal access token for ${host.host} (not shown as you type or paste): `);
    if (!token) {
      process.stderr.write('No token given; nothing changed.\n');
      return 2;
    }
  }
  if (!headerSafeToken(token) || token.length < MIN_TOKEN) {
    process.stderr.write(`That does not look like a GitHub token (${token.length < MIN_TOKEN ? `shorter than ${MIN_TOKEN} characters` : 'it has a space or a character a token never has'}); nothing changed.\n`);
    return 2;
  }
  const file = saveGithubCredentials({ host: host.host, token });
  process.stdout.write(`Kept the GitHub token for ${host.host} in ${file} (agents can neither read nor change it). Check it: harness github token status\n`);
  if (envSet) process.stdout.write(`Now remove ${envSet} from your user environment variables, so agent commands no longer inherit it.\n`);
  return 0;
}
