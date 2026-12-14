/**
 * The one GitHub client: which host GitHub is, a GET against its REST API,
 * one POST (`githubPost`, used only by `harness github review send`), and one
 * read through the GraphQL API (`githubGraphqlRead`: a query, never a
 * mutation; used only to ask which review threads are resolved, which the
 * REST API does not say).
 * The GET is used by `harness github status`, `harness reviews fetch`, the
 * learning loop (src/learn/signals.ts), `harness github token status` and
 * `harness investigate start --pr`. See src/github/README.md.
 *
 * The host comes from `github.baseUrl` in the machine config only
 * (`loadConfig()`, never a repository's `.harness/config.json`): unset means
 * github.com (API `https://api.github.com`); any other host is GitHub
 * Enterprise Server (API `<baseUrl>/api/v3`). Every request is https, to
 * that API host and under that API path, and nothing else: a redirect is
 * reported and never followed, and a `Link` header is followed only when it
 * stays on the same API. So the token is only ever sent to the configured
 * host. It travels in the `Authorization` header and nowhere else: every
 * message built here is redacted, the token is cut out of it by value as
 * well, and a response body is never shown.
 */
import { loadConfig } from '../lib/config';
import { httpGetOnce, httpPostOnce, httpQueryOnce } from '../lib/http';
import { redactText } from '../lib/redact';
import { stripHiddenUnicode } from '../lib/unicode';
import { CERT_HELP, isCertChainError } from '../lib/tlsca';
import type { HarnessConfig } from '../types';

// ---------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------

export interface GithubHost {
  /** The host of the web address as a URL spells it, lower case, with the port when one is set: `github.com`, `github.example.test`. */
  host: string;
  /** The web origin: `https://github.com`, `https://github.example.test`. Pull request addresses start with it. */
  web: string;
  /** The API base, no trailing slash: `https://api.github.com`, or `<web>/api/v3` on GitHub Enterprise Server. */
  api: string;
  /** True for any host other than github.com. */
  enterprise: boolean;
}

export const GITHUB_COM: GithubHost = Object.freeze({ host: 'github.com', web: 'https://github.com', api: 'https://api.github.com', enterprise: false });

const HOST_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const BASE_URL_HELP = 'It is the web address of your GitHub server, for example https://github.yourcompany.com: https, a host name, no user name or password, no path (the harness adds /api/v3 itself). For github.com leave it unset, or set https://github.com';

/**
 * Check a `github.baseUrl` value and return it in its one stored spelling
 * (`https://<host>[:port]`, lower case, no trailing slash). Strict, because
 * the host named here is where the GitHub token goes.
 */
export function checkGithubBaseUrl(value: unknown): { ok: true; baseUrl: string } | { ok: false; message: string } {
  const bad = (why: string): { ok: false; message: string } => ({ ok: false, message: `github.baseUrl ${why}. ${BASE_URL_HELP}` });
  if (typeof value !== 'string' || !value.trim()) return bad('must be an address');
  const raw = value.trim();
  if (/[\s\\\u0000-\u001f\u007f]/.test(raw)) return bad('must not contain spaces, backslashes or control characters');
  if (!/^https:\/\//i.test(raw)) return bad('must start with https://');
  if (raw.includes('@')) return bad('must not carry a user name or password');
  if (raw.includes('?') || raw.includes('#')) return bad('must not carry a query or a fragment');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return bad('is not a valid address');
  }
  if (u.protocol !== 'https:') return bad('must be https');
  if (u.username || u.password) return bad('must not carry a user name or password');
  if (u.search || u.hash) return bad('must not carry a query or a fragment');
  if (u.pathname !== '/' && u.pathname !== '') return bad('must not carry a path');
  if (!u.hostname || !HOST_NAME_RE.test(u.hostname)) return bad('needs a host name (letters, digits, dots and hyphens)');
  if (u.hostname === 'api.github.com') return bad('is the web address, not the API address: use https://github.com, or leave it unset');
  if (u.hostname === 'www.github.com' && !u.port) return { ok: true, baseUrl: GITHUB_COM.web };
  return { ok: true, baseUrl: `https://${u.host}` };
}

/** The host a `github.baseUrl` value names (unset or empty: github.com), or why the value is refused. */
export function githubHostOf(baseUrl?: unknown): { ok: true; host: GithubHost } | { ok: false; message: string } {
  if (baseUrl === undefined || baseUrl === null || baseUrl === '') return { ok: true, host: GITHUB_COM };
  const c = checkGithubBaseUrl(baseUrl);
  if (!c.ok) return { ok: false, message: `${c.message}. The user fixes it in a terminal: harness config set github.baseUrl https://github.yourcompany.com` };
  if (c.baseUrl === GITHUB_COM.web) return { ok: true, host: GITHUB_COM };
  return { ok: true, host: { host: new URL(c.baseUrl).host, web: c.baseUrl, api: `${c.baseUrl}/api/v3`, enterprise: true } };
}

/**
 * The GitHub host this machine is set up for: `github.baseUrl` of the machine
 * config (never a repository overlay), checked again here so a hand-edited
 * config cannot name an http address or a path.
 */
export function configuredGithubHost(cfg: Pick<HarnessConfig, 'github'> | null = loadConfig()): { ok: true; host: GithubHost } | { ok: false; message: string } {
  return githubHostOf(cfg?.github?.baseUrl);
}

// ---------------------------------------------------------------------------
// Pull request addresses
// ---------------------------------------------------------------------------

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

const NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;

/** A repository owner or name as it may stand in an API path (never `.` or `..`). */
export function validRepoPart(s: string): boolean {
  return NAME_RE.test(s) && s !== '.' && s !== '..';
}

/**
 * Owner, repository and number of a pull request address on `host`
 * (`https://<host>/<owner>/<repo>/pull/<n>`, with or without a tab such as
 * `/files`). An address on any other host is refused, and the refusal says
 * what the user would set to read it.
 */
export function parseGithubPrUrl(url: string, host: GithubHost): { ok: true; ref: PrRef } | { ok: false; message: string } {
  const example = `${host.web}/acme/app/pull/7`;
  let u: URL;
  try {
    u = new URL(String(url ?? '').trim());
  } catch {
    return { ok: false, message: `that is not a pull request address; it looks like ${example}` };
  }
  if (u.protocol !== 'https:' || u.username || u.password) return { ok: false, message: `a pull request address is https and carries no user name or password; it looks like ${example}` };
  const there = u.host.toLowerCase() === 'www.github.com' ? 'github.com' : u.host.toLowerCase();
  if (there !== host.host) {
    return {
      ok: false,
      message: `that pull request is on ${there}, and this machine reads GitHub at ${host.host} only (${host.enterprise ? 'github.baseUrl' : 'github.baseUrl is not set, which means github.com'}). The GitHub token is never sent to another host. If ${there} is your GitHub server, the user sets it in a terminal: harness config set github.baseUrl https://${there}  and then: harness github token set`,
    };
  }
  const m = /^\/([^/]+)\/([^/]+)\/pull\/(\d{1,9})(?:\/.*)?$/.exec(u.pathname);
  if (!m || !validRepoPart(m[1]) || !validRepoPart(m[2]) || Number(m[3]) < 1) return { ok: false, message: `that is not a pull request address; it looks like ${example}` };
  return { ok: true, ref: { owner: m[1], repo: m[2], number: Number(m[3]) } };
}

// ---------------------------------------------------------------------------
// One GET
// ---------------------------------------------------------------------------

/**
 * Why a read failed. `refused`: the harness did not send it (another host, a
 * token that cannot be a header). `network`: no answer. `redirect`: a 3xx,
 * never followed. `http`: any other status that is not 200. `json`: the
 * answer was not JSON. `shape`: JSON, but not the list that was asked for.
 */
export type GithubFailureKind = 'refused' | 'network' | 'redirect' | 'http' | 'json' | 'shape';

export interface GithubFailure {
  ok: false;
  kind: GithubFailureKind;
  /** The HTTP status, or 0 when there was no answer. */
  status: number;
  /** One or two sentences in plain words, redacted; says what to do next where something can be done. */
  message: string;
  /** `network` only: the error's own text, redacted. */
  detail?: string;
  /** `network` only: a certificate problem a company root certificate would explain. */
  cert?: boolean;
}

export interface GithubAnswer {
  ok: true;
  status: number;
  data: unknown;
  /** Response headers, names in lower case. */
  headers: Record<string, string>;
}

export type GithubGetResult = GithubAnswer | GithubFailure;

export interface GithubGetOptions {
  /** Default 20 seconds. */
  timeoutMs?: number;
  /** The User-Agent (default `harness-github`). */
  agent?: string;
}

export const GITHUB_TIMEOUT_MS = 20000;
const GITHUB_API_VERSION = '2022-11-28';

/** A token that can stand in a header: printable ASCII without spaces. Anything else is never sent. */
export function headerSafeToken(token: string): boolean {
  return /^[\x21-\x7e]{1,2048}$/.test(token);
}

/** True when `u` is an https address on the API of `host`, under its API path, with no credentials in it. */
function onApi(u: URL, host: GithubHost): boolean {
  const api = new URL(host.api);
  const prefix = api.pathname.replace(/\/+$/, '');
  return u.protocol === 'https:' && !u.username && !u.password && u.host === api.host && (prefix === '' || u.pathname.startsWith(`${prefix}/`));
}

/** What a status usually means, in the harness's own words (the response body is never shown). */
export function githubStatusHint(status: number, headers: Record<string, string> = {}): string {
  if (status === 401) return ' (the token was not accepted: it is wrong, expired or revoked; the user sets a new one in a terminal with `harness github token set`)';
  if (status === 403 || status === 429) {
    if (status === 429 || headers['x-ratelimit-remaining'] === '0') return ' (the rate limit is used up; try again later)';
    if (headers['x-github-sso']) return " (the token is not authorised for this organisation's single sign-on; the user authorises it on GitHub under Settings, Personal access tokens, Configure SSO)";
    return " (access denied: the token lacks the scope for this, or is not authorised for the organisation's single sign-on (SSO), or the rate limit is used up; `harness github token status` shows the token's login and scopes)";
  }
  if (status === 404) return ' (not found, or the token cannot see it)';
  if (status >= 500) return ' (GitHub is having trouble; try again later)';
  return '';
}

/**
 * GitHub's own explanation of a 403 on a read (the `message` of its JSON error body; nothing else of a body is
 * ever shown, and no body of any other status), which names the cause the status cannot ("... forbids access via a personal access token (classic)", "Resource not accessible by personal access
 * token"). It is text from the server: one line, hidden characters and anything secret-shaped removed, cut short,
 * quoted, and never the token.
 */
export function githubSaid(body: string | undefined, scrub: (s: string) => string): string {
  let msg = '';
  try {
    const j = JSON.parse(body ?? '') as { message?: unknown; errors?: unknown };
    if (typeof j?.message === 'string') msg = j.message;
    // a 422 says why in its errors ("Can not request changes on your own pull request"), strings or { message }
    const errs = Array.isArray(j?.errors) ? j.errors.map((e) => (typeof e === 'string' ? e : typeof (e as { message?: unknown })?.message === 'string' ? (e as { message: string }).message : '')).filter(Boolean) : [];
    if (errs.length) msg = `${msg}${msg ? ': ' : ''}${errs.slice(0, 3).join('; ')}`;
  } catch {
    return '';
  }
  // eslint-disable-next-line no-control-regex
  const clean = scrub(stripHiddenUnicode(msg)).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
  return clean ? ` GitHub said: "${clean.replace(/"/g, "'")}"` : '';
}

/**
 * The permissions GitHub says the call needs, from its `X-Accepted-GitHub-Permissions` header (sent with a
 * fine-grained token): `pull_requests=write` or alternatives such as `issues=read; pull_requests=read`. Only
 * permission names survive the cleaning; empty when the header is absent.
 */
/**
 * When the token expires, from GitHub's `GitHub-Authentication-Token-Expiration` header (sent for personal access
 * tokens that have an end date, e.g. "2027-03-01 00:00:00 UTC"); null without one or when it cannot be read.
 */
export function tokenExpiry(headers: Record<string, string> = {}): Date | null {
  const raw = headers['github-authentication-token-expiration'];
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?( ?(UTC|[+-]\d{2}:?\d{2}))?$/.test(raw.trim())) return null;
  const d = new Date(raw.trim().replace(' ', 'T').replace(/ ?UTC$/, 'Z').replace(/ ([+-])/, '$1'));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Days from now to a date, rounded down (negative once it has passed). */
export function daysUntil(d: Date, now: Date = new Date()): number {
  return Math.floor((d.getTime() - now.getTime()) / 86_400_000);
}

let expiryWarned = false;
/** Once per run: a token that ends within 14 days is said on stderr, with what to do (a fine-grained token cannot be extended). */
function warnExpiry(headers: Record<string, string>): void {
  if (expiryWarned) return;
  const d = tokenExpiry(headers);
  if (!d) return;
  const days = daysUntil(d);
  if (days > 14) return;
  expiryWarned = true;
  process.stderr.write(`Note: the GitHub token ends on ${d.toISOString().slice(0, 10)}${days >= 0 ? ` (in ${days} day${days === 1 ? '' : 's'})` : ''}. Make a new one with the same settings before then and keep it with: harness github token set\n`);
}

export function neededPermissions(headers: Record<string, string> = {}): string {
  const raw = headers['x-accepted-github-permissions'];
  if (typeof raw !== 'string') return '';
  const alts = raw.split(';').map((a) => a.split(',').map((p) => p.trim()).filter((p) => /^[a-z_]{1,40}=(read|write|admin)$/.test(p)).join(' and ')).filter(Boolean).slice(0, 4);
  return alts.length ? ` For this call GitHub accepts a token with: ${alts.join(', or ').replace(/_/g, ' ')}.` : '';
}

function failure(kind: GithubFailureKind, status: number, message: string, extra: Partial<GithubFailure> = {}): GithubFailure {
  return { ok: false, kind, status, message, ...extra };
}

/** The token cut out of a text by value as well as by shape: an error text must never carry it. */
function scrubber(token: string): (s: string) => string {
  return (s) => redactText(token.length >= 4 ? s.split(token).join('[REDACTED]') : s);
}

/** The checks every request passes before it is sent: the address is on the API of `host`, in its plain form, and the token can stand in a header. */
function requestTarget(host: GithubHost, token: string, url: string, what: string): { ok: true; u: URL; headers: Record<string, string> } | GithubFailure {
  const scrub = scrubber(token);
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return failure('refused', 0, `bad GitHub address for ${what}`);
  }
  if (!onApi(u, host)) return failure('refused', 0, scrub(`refusing to call ${u.host} for ${what}: only the API of the configured GitHub host (${new URL(host.api).host}) is called`));
  // an address that is not in its plain form (`..`, an encoded dot) would be sent as another path than the one checked
  if (u.href !== url) return failure('refused', 0, `bad GitHub address for ${what}: it must not hold \`..\` or an encoded path part`);
  if (!headerSafeToken(token)) return failure('refused', 0, `the GitHub token has characters a token never has (a space, a line break); the user sets it again in a terminal with \`harness github token set\``);
  return { ok: true, u, headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': GITHUB_API_VERSION } };
}

async function getUrl(host: GithubHost, token: string, url: string, what: string, o: GithubGetOptions): Promise<GithubGetResult> {
  const scrub = scrubber(token);
  const t = requestTarget(host, token, url, what);
  if (!t.ok) return t;
  const u = t.u;
  const headers = { ...t.headers, 'User-Agent': o.agent ?? 'harness-github' };
  let res;
  try {
    res = await httpGetOnce(url, headers, o.timeoutMs ?? GITHUB_TIMEOUT_MS);
    warnExpiry(res.headers ?? {});
  } catch (e) {
    const detail = scrub(String((e as Error)?.message ?? e));
    const cert = isCertChainError(e);
    return failure('network', 0, `Could not reach GitHub at ${u.host} for ${what}: ${detail.slice(0, 300)}${cert ? `\n${CERT_HELP}` : ''}`, { detail, cert });
  }
  if (res.status >= 300 && res.status < 400) {
    let same = false;
    try {
      same = !!res.headers.location && new URL(res.headers.location, url).host === u.host;
    } catch {
      same = false;
    }
    return failure('redirect', res.status, same ? `GitHub answered ${res.status} (a redirect) for ${what}; a redirect is never followed. Check github.baseUrl.` : `GitHub answered ${res.status} for ${what} with a redirect to another host; refused. Check github.baseUrl.`);
  }
  if (res.status !== 200) return failure('http', res.status, `GitHub answered ${res.status} for ${what}${githubStatusHint(res.status, res.headers)}.${res.status === 403 && res.headers['x-ratelimit-remaining'] !== '0' ? githubSaid(res.body, scrub) : ''}${res.status === 403 || res.status === 404 ? neededPermissions(res.headers) : ''}`);
  try {
    return { ok: true, status: res.status, data: JSON.parse(res.body), headers: res.headers };
  } catch {
    return failure('json', res.status, `GitHub answered ${what} with something that is not JSON; check github.baseUrl.`);
  }
}

/**
 * One GET of `apiPath` (it starts with `/`, for example `/repos/acme/app/pulls/7`)
 * on the API of `host`, with the token in the `Authorization` header. `what`
 * names the thing read in the messages ("the pull request"). https only, the
 * host pinned, a redirect reported and never followed, the answer parsed as
 * JSON; a non-200 is reported by its status with a hint, never by its body.
 */
export function githubGet(host: GithubHost, token: string, apiPath: string, what: string, o: GithubGetOptions = {}): Promise<GithubGetResult> {
  return getUrl(host, token, `${host.api}${apiPath}`, what, o);
}

// ---------------------------------------------------------------------------
// A list, page by page
// ---------------------------------------------------------------------------

/** The `rel="next"` address of a `Link` header, only when it stays on the API of `host`; null otherwise. */
export function githubNextLink(link: string | undefined, host: GithubHost): string | null {
  if (!link) return null;
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part.trim());
    if (m) {
      try {
        const u = new URL(m[1]);
        return onApi(u, host) ? u.toString() : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export interface GithubList {
  ok: true;
  items: unknown[];
  /** Pages read. */
  pages: number;
  /** True when GitHub had more pages than `maxPages`. */
  truncated: boolean;
}

export interface GithubListOptions extends GithubGetOptions {
  /** Pages to read at most (default 5; ask for 100 a page in `apiPath`). */
  maxPages?: number;
  /** The key holding the list when the answer is an object (`check_runs`, `statuses`); without it the answer is the list. */
  itemsKey?: string;
}

/**
 * A list read page by page: the first GET as `githubGet`, then the
 * `rel="next"` address of each `Link` header while it stays on the same API,
 * up to `maxPages`. Any page that fails fails the read.
 */
export async function githubGetPaged(host: GithubHost, token: string, apiPath: string, what: string, o: GithubListOptions = {}): Promise<GithubList | GithubFailure> {
  const maxPages = o.maxPages ?? 5;
  const items: unknown[] = [];
  let url: string | null = `${host.api}${apiPath}`;
  let pages = 0;
  while (url && pages < maxPages) {
    const r = await getUrl(host, token, url, what, o);
    if (!r.ok) return r;
    pages++;
    const list: unknown = o.itemsKey ? (r.data as Record<string, unknown> | null)?.[o.itemsKey] : r.data;
    if (!Array.isArray(list)) return failure('shape', r.status, `GitHub answered ${what} in a shape the harness does not know; check github.baseUrl.`);
    items.push(...list);
    url = githubNextLink(r.headers.link, host);
  }
  return { ok: true, items, pages, truncated: !!url };
}

// ---------------------------------------------------------------------------
// One POST (the review send and the replies send, and nothing else)
// ---------------------------------------------------------------------------

/**
 * One JSON POST of `apiPath` on the API of `host`: the same pinning as the
 * GET (https, the configured host's API and nothing else, the address in its
 * plain form), a redirect reported and never followed, the token only in the
 * `Authorization` header and cut out of every message. Success is 200 or
 * 201; anything else is reported by its status with a hint, never by its
 * body. `writeHint` replaces the hint for 403 and 404 (a token that may read
 * but not write answers one of the two). Never retried: a POST that may have
 * arrived is not sent twice.
 */
export async function githubPost(host: GithubHost, token: string, apiPath: string, body: unknown, what: string, o: GithubGetOptions & { writeHint?: string } = {}): Promise<GithubGetResult> {
  const scrub = scrubber(token);
  const url = `${host.api}${apiPath}`;
  const t = requestTarget(host, token, url, what);
  if (!t.ok) return t;
  const headers = { ...t.headers, 'User-Agent': o.agent ?? 'harness-github' };
  let res;
  try {
    res = await httpPostOnce(url, headers, JSON.stringify(body), o.timeoutMs ?? GITHUB_TIMEOUT_MS);
  } catch (e) {
    const detail = scrub(String((e as Error)?.message ?? e));
    const cert = isCertChainError(e);
    return failure('network', 0, `Could not reach GitHub at ${t.u.host} for ${what}: ${detail.slice(0, 300)}. It may or may not have arrived: look at the pull request before sending again.${cert ? `\n${CERT_HELP}` : ''}`, { detail, cert });
  }
  if (res.status >= 300 && res.status < 400) return failure('redirect', res.status, `GitHub answered ${res.status} (a redirect) for ${what}; a redirect is never followed, and nothing was posted. Check github.baseUrl.`);
  if (res.status !== 200 && res.status !== 201) {
    const hint = o.writeHint && (res.status === 403 || res.status === 404) && res.headers['x-ratelimit-remaining'] !== '0' ? o.writeHint : githubStatusHint(res.status, res.headers);
    // GitHub's own reason names what the status cannot (a token policy, SSO, a verdict not allowed here): cleaned and quoted
    const said = `${res.status === 403 || res.status === 404 || res.status === 422 ? githubSaid(res.body, scrub) : ''}${res.status === 403 || res.status === 404 ? neededPermissions(res.headers) : ''}`;
    return failure('http', res.status, `GitHub answered ${res.status} for ${what}${hint}.${said}`, said ? { detail: said } : {});
  }
  try {
    return { ok: true, status: res.status, data: res.body.trim() ? JSON.parse(res.body) : null, headers: res.headers };
  } catch {
    return { ok: true, status: res.status, data: null, headers: res.headers };
  }
}

// ---------------------------------------------------------------------------
// One read through GraphQL (which review threads are resolved, and nothing else)
// ---------------------------------------------------------------------------

/** The GraphQL address of `host`: `https://api.github.com/graphql`, or `<web>/api/graphql` on GitHub Enterprise Server. */
export function graphqlUrl(host: GithubHost): string {
  return host.enterprise ? `${host.web}/api/graphql` : `${host.api}/graphql`;
}

/** A GraphQL document that only reads: it starts with `query`, and names no other operation anywhere. */
export function readOnlyQuery(query: string): boolean {
  return /^query\b/.test(query) && !/\b(?:mutation|subscription)\b/i.test(query) && query.length <= 4000;
}

/**
 * One read through GitHub's GraphQL API. GraphQL takes every document as a
 * POST, so this is the one POST that is not a write: the document must be a
 * query (`readOnlyQuery`; anything else is refused before a byte is sent),
 * and callers pass a constant, never text built from input (what varies
 * travels in `variables`). The same pinning as the GET: https, the
 * configured host and its one GraphQL address, a redirect reported and never
 * followed, the token only in the `Authorization` header and cut out of
 * every message. An answer that carries `errors` and no `data` is a failure;
 * its text is not shown.
 */
export async function githubGraphqlRead(host: GithubHost, token: string, query: string, variables: Record<string, string | number | null>, what: string, o: GithubGetOptions = {}): Promise<GithubGetResult> {
  const scrub = scrubber(token);
  if (!readOnlyQuery(query)) return failure('refused', 0, `refusing to send ${what}: only a read (a query) is sent to GitHub's GraphQL API`);
  const url = graphqlUrl(host);
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return failure('refused', 0, `bad GitHub address for ${what}`);
  }
  const api = new URL(host.api);
  if (u.protocol !== 'https:' || u.username || u.password || u.host !== api.host || u.href !== url || (u.pathname !== '/graphql' && u.pathname !== '/api/graphql')) {
    return failure('refused', 0, scrub(`refusing to call ${u.host} for ${what}: only the configured GitHub host (${api.host}) is called`));
  }
  if (!headerSafeToken(token)) return failure('refused', 0, 'the GitHub token has characters a token never has (a space, a line break); the user sets it again in a terminal with `harness github token set`');
  const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': o.agent ?? 'harness-github' };
  let res;
  try {
    res = await httpQueryOnce(url, headers, JSON.stringify({ query, variables }), o.timeoutMs ?? GITHUB_TIMEOUT_MS);
  } catch (e) {
    const detail = scrub(String((e as Error)?.message ?? e));
    return failure('network', 0, `Could not reach GitHub at ${u.host} for ${what}: ${detail.slice(0, 300)}`, { detail, cert: isCertChainError(e) });
  }
  if (res.status >= 300 && res.status < 400) return failure('redirect', res.status, `GitHub answered ${res.status} (a redirect) for ${what}; a redirect is never followed.`);
  if (res.status !== 200) return failure('http', res.status, `GitHub answered ${res.status} for ${what}${githubStatusHint(res.status, res.headers)}.`);
  let json: unknown;
  try {
    json = JSON.parse(res.body);
  } catch {
    return failure('json', res.status, `GitHub answered ${what} with something that is not JSON.`);
  }
  const data = (json as { data?: unknown } | null)?.data;
  if (!data || typeof data !== 'object') return failure('shape', res.status, `GitHub answered ${what} with an error and no data (the token may not be allowed to use the GraphQL API).`);
  return { ok: true, status: res.status, data, headers: res.headers };
}
