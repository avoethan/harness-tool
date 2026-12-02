/**
 * The method and path of an endpoint a ticket does not write out, read from what the code registers.
 *
 * - `registeredMethod`: a route written without its method takes the method of its registration. Registered with
 *   several (`get('/')` and `post('/')`): the one the wording picks, and the why line says so.
 * - `ticketMethodApplies`: the method a ticket gives once for a path is not forced on a criterion whose own
 *   wording describes another kind of request, or whose route the code registers with other methods.
 * - `namedEndpoint`: "the orders endpoint", "the order detail endpoint", "the bookings API route", "posts to the
 *   renew endpoint": the words before endpoint/route/API are matched against the last plain part of every
 *   registered route of the workspace. One route: its path and method, as an assumption (the words are not a
 *   path). Several: they are listed for the agent. None: nothing is invented. A route that is not registered
 *   with the method the criterion's verb describes ("Deleting through the order endpoint", only GET registered)
 *   is not taken.
 *
 * Pure: facts in, reading out.
 */
import { methodFor, methodForProse, type CriterionFacts } from './classify';
import { foldName } from './definitions';
import type { RegisteredRoute, ScoutDefinition, ScoutRepo } from './scout';

/** Words that say the request carries something or is refused for what it carries: a write. */
const WRITE_HINT = /\b(?:body|payload|missing|invalid|malformed|without\s+an?|empty|required|rejected|refused|not\s+accepted|validation|duplicate|already)\b/i;

function pickAmong(methods: string[], text: string, facts: Pick<CriterionFacts, 'routes' | 'trigger'>): { method: string; picked: string } {
  const w = methodForProse(text, facts);
  if (w.from !== 'default' && methods.includes(w.method)) return { method: w.method, picked: 'picked by the wording' };
  const writes = methods.filter((m) => m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS');
  if (WRITE_HINT.test(text) && writes.length) return { method: writes.includes('POST') ? 'POST' : writes[0], picked: 'the wording describes what the request carries' };
  if (methods.includes('GET')) return { method: 'GET', picked: 'assumed: nothing in the wording says the request writes' };
  return { method: methods[0], picked: 'assumed: the first registered' };
}

/** The method the code gives for a criterion's route, and how to say where it came from. */
export function registeredMethod(def: Pick<ScoutDefinition, 'method' | 'methods' | 'file'> | undefined, text: string, facts: Pick<CriterionFacts, 'routes' | 'trigger'>): { method: string; from: string } | undefined {
  if (!def) return undefined;
  if (def.method) return { method: def.method, from: `registered as ${def.method} in ${def.file}` };
  if (!def.methods?.length) return undefined;
  const p = pickAmong(def.methods, text, facts);
  return { method: p.method, from: `registered as ${def.methods.join(' and ')} in ${def.file}; ${p.method} ${p.picked}` };
}

/** Every method any repository registers for a criterion's route. */
export function registeredMethods(defines: Record<string, ScoutDefinition> | undefined): string[] {
  const out = new Set<string>();
  for (const d of Object.values(defines ?? {})) {
    if (d.kind !== 'route') continue;
    if (d.method) out.add(d.method);
    for (const m of d.methods ?? []) out.add(m);
  }
  return [...out];
}

/**
 * Whether the method the ticket gives elsewhere for the same path is this criterion's method: not when the code
 * registers the path with other methods only, and not when the criterion's own words describe another kind of request.
 */
export function ticketMethodApplies(method: string, text: string, facts: Pick<CriterionFacts, 'routes' | 'trigger'>, registered: string[]): boolean {
  if (registered.length) return registered.includes(method);
  const w = methodForProse(text, facts);
  return !(w.from !== 'default' && w.method !== method);
}

export interface NamedEndpoint {
  /** The words the ticket uses ("order history"). */
  name: string;
  /** The one registered route named so. */
  hit?: { repoId: string; path: string; full: boolean; file: string; method?: string; methods?: string[] };
  /** Several registered routes are named so, or none: what the agent is told. */
  candidates: Array<{ repoId: string; method?: string; path: string; file: string }>;
  /**
   * The method the criterion's own verb describes ("Deleting through the order endpoint") when the one route
   * named so is not registered with it: the route is then probably one the change adds, and none is taken.
   */
  unregistered?: string;
  /** The route was picked among the routes named so because it is the only one registered with the wording's method. */
  byMethod?: boolean;
}

/** PUT and PATCH both update: a criterion that "updates" is served by a route registered with either. */
function sameRequest(a: string, b: string): boolean {
  return a === b || (/^(?:PUT|PATCH)$/.test(a) && /^(?:PUT|PATCH)$/.test(b));
}

const NOT_NAME = new Set(['the', 'a', 'an', 'our', 'this', 'that', 'existing', 'new', 'current', 'same', 'old', 'public', 'internal', 'private', 'rest', 'http', 'json', 'backend', 'server', 'api', 'to', 'of', 'for', 'on', 'from', 'by', 'and', 'or', 'its', 'their', 'each', 'every', 'any', 'no', 'one', 'other', 'another', 'whole', 'main', 'legacy', 'v1', 'v2', 'when', 'if', 'then', 'calls', 'call', 'calling', 'posts', 'post', 'gets', 'get', 'puts', 'put', 'sends', 'send', 'hits', 'hit', 'uses', 'use', 'via', 'with', 'through', 'in', 'at']);
const ROOT_HINT = new Set(['list', 'lists', 'listing', 'index', 'collection', 'all', 'overview']);
const ONE_HINT = new Set(['detail', 'details', 'single', 'item', 'one', 'show', 'get-by-id', 'byid']);
const PHRASE = /((?:[A-Za-z][\w-]*\s+){1,4})(?:endpoints?|routes?|API(?:\s+(?:routes?|endpoints?|calls?))?|handlers?|service\s+calls?|response)\b/g;

/** A request made through the endpoint: "deleting through the order endpoint", "posts to the renew endpoint". */
const THROUGH = /\b(?:through|via|to|on|at|against|using|with|by)(?:\s+[\w-]+){1,6}\s*$/i;

function singular(s: string): string {
  return s.replace(/ies$/, 'y').replace(/(ss|ch|sh|x|z)es$/, '$1').replace(/(?<!s)s$/, '');
}

function isParam(seg: string): boolean {
  return /^[:{<[*$]/.test(seg);
}

/** The endpoint a criterion names in plain words, looked up among the routes the workspace registers. */
export function namedEndpoint(text: string, _facts: Pick<CriterionFacts, 'routes' | 'trigger'>, repos: Array<Pick<ScoutRepo, 'repoId' | 'routes'>> | undefined): NamedEndpoint | undefined {
  if (!repos?.some((r) => r.routes?.length)) return undefined;
  const plain = text.replace(/`([^`]*)`/g, '$1');
  for (const m of plain.matchAll(PHRASE)) {
    const raw = m[1].trim().split(/\s+/);
    // the words directly before "endpoint": back to the first word that is not part of a name
    const words: string[] = [];
    for (let i = raw.length - 1; i >= 0; i--) {
      const w = raw[i].toLowerCase();
      // "the bookings API route": the words between the name and "route" are not the name
      if (!words.length && /^(?:api|rest|http|json|backend|server|public|internal)$/.test(w)) continue;
      if (NOT_NAME.has(w)) break;
      words.unshift(w);
    }
    if (!words.length) continue;
    const root = words.some((w) => ROOT_HINT.has(w));
    const one = words.some((w) => ONE_HINT.has(w));
    const nameWords = words.filter((w) => !ROOT_HINT.has(w) && !ONE_HINT.has(w));
    if (!nameWords.length) continue;
    const want = new Set([foldName(nameWords.join('')), singular(foldName(nameWords.join('')))]);
    const all: Array<RegisteredRoute & { repoId: string }> = [];
    for (const r of repos) {
      for (const rt of r.routes ?? []) {
        const segs = rt.path.split('/').filter(Boolean);
        const lits = segs.filter((s) => !isParam(s));
        const last = lits[lits.length - 1];
        const named = (last !== undefined && (want.has(foldName(last)) || want.has(singular(foldName(last))))) || (rt.handler !== undefined && want.has(foldName(rt.handler)));
        if (named) all.push({ ...rt, repoId: r.repoId });
      }
    }
    if (!all.length) continue;
    const endsWithParam = (p: string) => isParam(p.split('/').filter(Boolean).pop() ?? '');
    // "the orders endpoint" is the collection; "the order detail endpoint" is one of it
    let pool = all.filter((r) => (one ? endsWithParam(r.path) : !endsWithParam(r.path)));
    if (!pool.length && !root && !one) pool = all;
    const paths = [...new Set(pool.map((r) => `${r.repoId} ${r.path}`))];
    const name = nameWords.join(' ');
    if (paths.length !== 1) return { name, candidates: (pool.length ? pool : all).slice(0, 8).map((r) => ({ repoId: r.repoId, ...(r.method ? { method: r.method } : {}), path: r.path, file: r.file })) };
    const methods = [...new Set(pool.map((r) => r.method).filter((x): x is string => !!x))];
    const anyMethod = pool.some((r) => !r.method);
    // The criterion's own verb describes a write ("Deleting through the order endpoint") and the route named so is
    // not registered with that method: the registered method is not the criterion's. The one other route of that
    // name registered with it is taken; else no route is (the change probably adds it).
    // (only a verb that acts through the endpoint counts: "after an order is deleted, the orders endpoint no longer
    // returns it" reads the endpoint)
    const clause = plain.slice(0, (m.index ?? 0) + m[0].length).split(/[,;:]/).pop() ?? '';
    // (the verb stands before "through the ... endpoint"; the endpoint's own name is not a verb: "a request to the
    // cancel endpoint" does not cancel by DELETE)
    const through = THROUGH.exec(clause);
    const w = through ? methodFor(clause.slice(0, through.index)) : undefined;
    const wants = w && w.from === 'wording' && w.method !== 'GET' ? w.method : undefined;
    if (wants && methods.length && !anyMethod && !methods.some((x) => sameRequest(x, wants))) {
      const others = all.filter((r) => r.method && sameRequest(r.method, wants));
      const otherPaths = [...new Set(others.map((r) => `${r.repoId} ${r.path}`))];
      if (otherPaths.length === 1) return { name, hit: { repoId: others[0].repoId, path: others[0].path, full: others[0].full, file: others[0].file, method: others[0].method }, candidates: [], byMethod: true };
      return { name, candidates: (others.length ? others : pool).slice(0, 8).map((r) => ({ repoId: r.repoId, ...(r.method ? { method: r.method } : {}), path: r.path, file: r.file })), ...(others.length ? {} : { unregistered: wants }) };
    }
    return {
      name,
      hit: { repoId: pool[0].repoId, path: pool[0].path, full: pool[0].full, file: pool[0].file, ...(methods.length === 1 && !anyMethod ? { method: methods[0] } : methods.length > 1 ? { methods } : {}) },
      candidates: [],
    };
  }
  return undefined;
}

/** The search for a route a criterion names in words and no file registers under that name. */
export function routeNameSearch(name: string): string {
  const words = name.replace(/^\//, '').split(/[\s_-]+|(?<=[a-z])(?=[A-Z])/).map((w) => w.toLowerCase()).filter(Boolean);
  const cap = (x: string) => x[0].toUpperCase() + x.slice(1);
  const v = [...new Set([words.join('-'), words.join('_'), words[0] + words.slice(1).map(cap).join(''), ...(words.length > 1 ? [] : [singular(words[0])])])].filter((x) => x.length >= 3);
  return `git grep -n -i -E -e ${JSON.stringify(v.join('|'))}`;
}
