/**
 * Where a criterion goes when neither its words nor the code search name a repository, and what the agent is
 * told to run when nothing does.
 *
 * The code search (scout.ts) notes once per repository whether it answers requests or owns data (`serves`) and
 * whether it holds screen code (`screens`). From that:
 *
 * - a screen criterion goes to the only repository with screen code; an API or database criterion to the only
 *   one that serves (`placeByRole`);
 * - an API or database criterion whose details the search found only in callers goes to the server among them,
 *   or to the only server of the workspace, never to a client (`serverOverCallers`);
 * - a criterion still unplaced goes where every placed criterion of the ticket is, when that repository can
 *   hold its kind (`homeRepo`, `fitsHome`).
 *
 * Every placement says why in the brief's "why" line. More than one candidate: no placement, and the brief
 * gives an observation whose command searches for the thing the sentence is about (`ownerSearch`).
 *
 * Pure: facts in, placement out.
 */
import type { CriterionKind } from '../types';
import type { CriterionFacts } from './classify';
import type { ScoutRepo } from './scout';

type Roles = Pick<ScoutRepo, 'repoId' | 'serves' | 'screens'>;

const BACKGROUND_WORK = /\b(?:(?:nightly|hourly|daily|weekly|scheduled|background|cron|batch)\s+(?:job|task|run|worker|import|export|sync)|cron|scheduler|worker|queue|webhook\s+(?:is\s+)?(?:sent|retried|delivered)|(?:email|e-mail|mail|sms|notification)\s+is\s+(?:sent|queued))\b/i;
const SERVER_KINDS = new Set<CriterionKind>(['api', 'db']);

/** The only repository whose role fits the criterion's kind; undefined when none or several do, or the roles are unknown. */
export function placeByRole(kind: CriterionKind, repos: Roles[] | undefined, text = ''): { repo: string; why: string } | undefined {
  if (!repos || repos.length < 2) return undefined;
  // work with no person in front of it (a job, a queue, a mail that is sent) runs where the requests are answered
  if (kind === 'unit' && BACKGROUND_WORK.test(text) && repos.every((r) => r.serves !== undefined)) {
    const servers = repos.filter((r) => r.serves);
    return servers.length === 1 ? { repo: servers[0].repoId, why: 'assumed: background work (a job, a queue, a mail) runs in the only repository that serves' } : undefined;
  }
  if (kind === 'ui-artifact') {
    const clients = repos.filter((r) => r.screens);
    return clients.length === 1 ? { repo: clients[0].repoId, why: 'assumed: the only repository with screen code' } : undefined;
  }
  if (SERVER_KINDS.has(kind)) {
    const servers = repos.filter((r) => r.serves);
    return servers.length === 1 ? { repo: servers[0].repoId, why: 'assumed: the only repository that serves routes or owns tables' } : undefined;
  }
  return undefined;
}

/**
 * An API or database criterion found by the search only in repositories that use its route or table (none
 * defines it: the route is new, or the server spells its prefix in a way the text search does not see). A
 * caller is never where the answer is built: the server among them, else the only server of the workspace.
 */
export function serverOverCallers(kind: CriterionKind, found: string[], defines: Record<string, unknown>, repos: Roles[] | undefined): { repos: string[]; why: string; tie?: string[] } | undefined {
  if (!SERVER_KINDS.has(kind) || !repos || found.some((r) => defines[r])) return undefined;
  const role = new Map(repos.map((r) => [r.repoId, r]));
  if (found.some((r) => role.get(r)?.serves === undefined)) return undefined;
  const servers = found.filter((r) => role.get(r)!.serves);
  if (servers.length === 1 && found.length > 1) return { repos: servers, why: 'assumed: it serves routes, and the other repositories that name the route only call it' };
  if (servers.length) return undefined;
  const all = repos.filter((r) => r.serves);
  if (all.length === 1) return { repos: [all[0].repoId], why: 'assumed: the only repository that serves routes (the code search found the route only in code that calls it)' };
  // several servers and the route is only in callers: no guess, and never the caller
  if (all.length > 1) return { repos: [], why: 'not found: only code that calls the route names it' };
  return undefined;
}

/** The one repository every placed criterion of the ticket is in; undefined when there are none or several. */
export function homeRepo(byCriterion: Record<string, string[]>): string | undefined {
  const placed = new Set(Object.values(byCriterion).flat());
  return placed.size === 1 && Object.values(byCriterion).some((r) => !r.length) ? [...placed][0] : undefined;
}

/**
 * Whether a sentence uses a word of another repository's name ("the web badge" beside `shop-web`, "the service"
 * beside `billing-service`): then it may belong there, and the ticket's home is not assumed for it.
 */
export function namesAnotherRepo(text: string, home: string, repos: Array<{ id: string; aliases: string[] }>): boolean {
  const fold = (w: string) => w.toLowerCase().replace(/ies$/, 'y').replace(/(?<!s)s$/, '');
  const words = new Set((text.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []).map(fold));
  const partsOf = (r: { aliases: string[] }) => new Set(r.aliases.flatMap((a) => a.toLowerCase().split(/[-_\s/@.]+/)).filter((p) => p.length >= 3).map(fold));
  const mine = partsOf(repos.find((r) => r.id === home) ?? { aliases: [] });
  return repos.some((r) => r.id !== home && [...partsOf(r)].some((p) => !mine.has(p) && words.has(p)));
}

/** Whether the ticket's home repository can hold a criterion of this kind: a screen needs screen code, an answer or a table needs a server. */
export function fitsHome(kind: CriterionKind, home: string, repos: Roles[] | undefined): boolean {
  if (kind === 'untestable') return false;
  const r = repos?.find((x) => x.repoId === home);
  if (!r || r.serves === undefined) return kind === 'unit';
  if (kind === 'ui-artifact') return !!r.screens;
  if (SERVER_KINDS.has(kind) || kind === 'nonfunctional') return !!r.serves;
  return true;
}

const STOP = new Set(
  'the a an and or of to in on for with without by from at as is are be been was were it its this that these those when if then than not no only also still each every all any some can may must should shall will would has have had do does did who which what where there their they them he she we you your our new old same other more most less after before again once twice into over under between per via about above below up down out off so such very just even both either neither nor but however while during until since'.split(
    ' ',
  ),
);
/** The thing a sentence is about, named by its role: "the account page", "the sign-up form", "a nightly job". */
const THING = /\b((?:[A-Za-z][\w-]*\s+){1,2})(page|screen|form|button|tab|view|dialog|modal|menu|panel|widget|component|endpoint|route|job|task|worker|service|helper|validator|template|email|table|report|list|badge|banner|field|icon|script|command|queue|event|hook|filter|switch)\b/i;

function variants(words: string[], thing: string): string[] {
  const w = words.map((x) => x.toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean);
  if (!w.length) return [];
  const cap = (x: string) => x[0].toUpperCase() + x.slice(1);
  const t = thing.toLowerCase();
  return [...new Set([w.map(cap).join('') + cap(t), `${w.join('-')}-${t}`, `${w.join('_')}_${t}`, w.map(cap).join(''), w.join('-'), w.join('_'), ...(w.length > 1 ? [w[w.length - 1]] : [])])].filter((x) => x.length >= 4);
}

/**
 * What to search for to find the repository that owns a criterion: its route, table or a name in code when it
 * has one; else the thing the sentence is about in the spellings code uses (`AccountPage`, `account-page`,
 * `account_page`, `account`); else its most telling words. Never the first words of the sentence.
 */
export function ownerSearch(text: string, facts: Pick<CriterionFacts, 'routes' | 'tables' | 'quoted' | 'columns'>): { what: string; pattern: string; fixed: boolean } {
  const route = facts.routes.find((r) => !r.named)?.path.split('?')[0];
  if (route) {
    // the literal start of the path: a new route is not in the code yet, its mount is
    const lit = route.replace(/\/[:{<][^/]*.*$/, '');
    const segs = lit.split('/').filter(Boolean);
    const core = segs.filter((s) => !/^(?:api|v\d+)$/i.test(s));
    return { what: route, pattern: core.length ? `/${core[0]}` : lit || route, fixed: true };
  }
  if (facts.tables[0]) return { what: facts.tables[0], pattern: facts.tables[0], fixed: true };
  const ident = [...facts.quoted, ...(text.match(/\b[a-z]+(?:[A-Z][a-z0-9]+)+\b|\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+\b|\b[a-z]+(?:_[a-z0-9]+)+\b/g) ?? [])].find((x) => /^[A-Za-z_][\w.-]{3,}$/.test(x) && /[A-Z_.-]/.test(x.slice(1)));
  if (ident) return { what: ident, pattern: ident, fixed: true };
  const plain = text.replace(/`[^`]*`|"[^"]*"|“[^”]*”/g, ' ');
  const m = THING.exec(plain);
  if (m) {
    const words = m[1].trim().split(/\s+/).filter((w) => !STOP.has(w.toLowerCase()));
    const v = variants(words.slice(-2), m[2]);
    if (v.length) return { what: `the ${[...words.slice(-2), m[2]].join(' ').toLowerCase()}`, pattern: v.join('|'), fixed: false };
  }
  const words = [...new Set((plain.toLowerCase().match(/[a-z][a-z0-9-]{3,}/g) ?? []).filter((w) => !STOP.has(w)))].sort((a, b) => b.length - a.length).slice(0, 3);
  return { what: 'this behaviour', pattern: words.join('|') || 'TODO', fixed: false };
}

/** The observation command for a criterion no repository could be chosen for. */
export function ownerSearchCommand(text: string, facts: Pick<CriterionFacts, 'routes' | 'tables' | 'quoted' | 'columns'>, repoNames: string[]): { what: string; command: string } {
  const s = ownerSearch(text, facts);
  const grep = s.fixed ? `git grep -n -F -e ${JSON.stringify(s.pattern)}` : `git grep -n -i -E -e ${JSON.stringify(s.pattern)}`;
  return { what: s.what, command: `${grep} (in each repo: ${repoNames.slice(0, 6).join(', ')})` };
}

/**
 * Several repositories hold a criterion's details and the search cannot rank them. Two facts settle it without a
 * question: a screen criterion goes to the only one of them with screen code, and a sentence whose subject is a
 * word of one repository's name ("The mailer consumes ...") goes to that one.
 */
export function settleTie(kind: CriterionKind, text: string, pool: string[], repos: Roles[] | undefined, infos: Array<{ id: string; aliases: string[] }>): { repo: string; why: string } | undefined {
  const fold = (w: string) => w.toLowerCase().replace(/ies$/, 'y').replace(/(?<!s)s$/, '');
  const words = new Set((text.replace(/`[^`]*`/g, ' ').replace(/\S*\/\S*/g, ' ').toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []).map(fold));
  const partsOf = (id: string) => new Set((infos.find((r) => r.id === id)?.aliases ?? []).flatMap((a) => a.toLowerCase().split(/[-_\s/@.]+/)).filter((p) => p.length >= 3).map(fold));
  const parts = pool.map((id) => ({ id, parts: partsOf(id) }));
  const named = parts.filter((r) => [...r.parts].some((p) => words.has(p) && parts.every((o) => o.id === r.id || !o.parts.has(p))));
  if (named.length === 1) return { repo: named[0].id, why: 'assumed: the criterion uses a word of its name, and the code search found the details there' };
  if (kind === 'ui-artifact' && repos) {
    const role = new Map(repos.map((r) => [r.repoId, r]));
    const clients = pool.filter((id) => role.get(id)?.screens);
    if (clients.length === 1 && pool.every((id) => role.get(id)?.screens !== undefined)) return { repo: clients[0], why: 'assumed: the only one with screen code among the repositories that name its details' };
  }
  return undefined;
}
