/**
 * Where a ticket's concrete details live in the code. For each criterion the
 * terms are its routes, tables, file paths and quoted identifiers (from
 * `extractFacts`); every repository of the workspace is searched for them,
 * read-only and bounded (files, size, time). The result places a criterion in
 * the repositories whose files hold those details (`how: 'code'` in the brief)
 * and backs `harness intake scout`, which shows the evidence and can add the
 * repositories the brief misses. Names in the ticket are a guess; a route
 * string or a table name found in a file is evidence.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CriterionFacts, RepoInfo, Route } from './classify';
import { alignRoute, definesTable, isTestPath, matchRouteDef, mountCarries, mountWords, pathBacks, routeDefinitions, type RouteDef } from './definitions';
import { loadFeatureMap, matchPath, routesOfFiles, routesOfRepo } from '../verify/featuremap';

const WALK_IGNORE = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.turbo', '.cache', 'vendor', 'tmp', '.idea', 'target', 'bin', 'obj', '__pycache__', '.venv', 'venv', '.harness', '.gradle', '.terraform', 'packages-lock', 'bower_components']);
const TEXT_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|json|sql|md|py|cs|java|go|rb|php|yml|yaml|html|cshtml|razor|vue|svelte|css|scss|txt|xml|sh|ps1|toml|graphql|gql|proto|env\.example|csproj|tf|hcl|properties|ini|cfg|conf)$/i;
const SKIP_FILE = /(^|[\\/])(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|.*\.min\.(js|css)|.*\.map|.*\.snap|.*\.d\.ts)$/i;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES_PER_REPO = 8000;
const DEFAULT_BUDGET_MS = 4000;
const MAX_SAMPLES = 3;

/** Words that are quoted in tickets without naming anything in the code. */
const NOT_A_NAME = new Set(['true', 'false', 'null', 'none', 'error', 'success', 'done', 'ok', 'yes', 'no', 'user', 'users', 'admin', 'test', 'tests', 'value', 'values', 'name', 'type', 'data', 'item', 'items', 'list', 'page', 'button', 'click', 'save', 'cancel', 'submit', 'default', 'string', 'number', 'date', 'time', 'today', 'status', 'active', 'inactive', 'enabled', 'disabled', 'open', 'closed', 'new', 'old', 'low', 'high', 'total', 'count', 'id', 'key', 'main', 'master', 'develop']);

export type TermKind = 'route' | 'table' | 'path' | 'column' | 'quoted' | 'command';

export interface ScoutTerm {
  text: string;
  kind: TermKind;
  /** Routes, tables and paths are evidence on their own; the rest only in numbers. */
  strong: boolean;
  /** Route terms: the ticket's route in full (method when named, path without the query), to tell the file that defines it from one that calls it. */
  route?: Route;
}

/** Where a repository defines a criterion's route or table (the server's router, a migration), as opposed to only using it. */
export interface ScoutDefinition {
  /** The term defined (`/orders/summary`, `stock_levels`). */
  term: string;
  kind: 'route' | 'table';
  /** Repository-relative path of the defining file. */
  file: string;
  /**
   * `full`: the file holds the whole route; `suffix`: it holds the end and a mount or its own name carries the start;
   * `family`: the route itself is in no file, and this file mounts the start of its path (a new route under an existing mount).
   */
  how: 'full' | 'suffix' | 'family';
  /** For a route: the method it is registered with (`GET`), when the registration names exactly one. */
  method?: string;
  /** For a route registered with several methods (`get('/')` and `post('/')`): all of them. */
  methods?: string[];
  /** For a route: the path as registered (with its mount when the saved route inventory knows it). */
  path?: string;
  /** `path` is the whole path (from the saved route inventory, or a registration that holds all of it). */
  fullPath?: boolean;
}

export interface ScoutHit {
  term: string;
  kind: TermKind;
  files: number;
  /** Repository-relative paths, a few. */
  sample: string[];
}

export interface ScoutRepo {
  repoId: string;
  name: string;
  path: string;
  hits: ScoutHit[];
  /** Distinct strong terms found. */
  strong: number;
  /** Distinct terms found. */
  score: number;
  /** The walk stopped early (file cap or time budget); what was found still holds. */
  partial: boolean;
  /** The repository answers requests or owns data: a file registers a route (not only a mount), holds a GraphQL schema, or creates a table. Absent in briefs written before 0.16. */
  serves?: boolean;
  /** The repository holds screen code (`*.tsx`, `*.jsx`, `*.vue`, `*.svelte`, HTML templates). Absent in briefs written before 0.16. */
  screens?: boolean;
  /** The routes the repository registers, as far as the walk read them (capped): to find a route a ticket names in plain words. Absent in briefs written before 0.16. */
  routes?: RegisteredRoute[];
}

/** One registered route of a repository. */
export interface RegisteredRoute {
  /** Upper-case method; absent for a registration that takes every method. */
  method?: string;
  /** The path with the prefix of its mount when the walk found it (`full`), else as registered. */
  path: string;
  file: string;
  /** `path` is the whole path. */
  full: boolean;
  handler?: string;
}

const MAX_ROUTES_PER_REPO = 600;

/**
 * The version of the search. A brief keeps its search and reuses it on a rebuild; a search stored by an
 * older version (one that could not tell a definition from a call) is run again instead.
 */
export const SCOUT_VERSION = 3;

export interface ScoutResult {
  /** SCOUT_VERSION when the search ran; absent in briefs written before 0.15. */
  v?: number;
  at: string;
  /** Per criterion id, the repositories with evidence, best first. */
  byCriterion: Record<string, string[]>;
  /** Per criterion id and repository id, the hits. */
  evidence: Record<string, Record<string, ScoutHit[]>>;
  /** Per criterion id and repository id: where that repository defines the criterion's route or table. Absent in briefs written before 0.15. */
  defines?: Record<string, Record<string, ScoutDefinition>>;
  /** Per criterion id and repository id: test files that already name one of its routes, tables or paths (a few). Absent in briefs written before 0.15. */
  tests?: Record<string, Record<string, string[]>>;
  repos: ScoutRepo[];
  /** Criteria with no term worth searching for (vague text). */
  noTerms: string[];
  budgetHit: boolean;
}

function word(s: string): RegExp {
  return new RegExp(`(^|[^A-Za-z0-9_])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_]|$)`, 'i');
}

/** Identifiers written bare in a sentence: `LowStockPanel`, `stock_levels`, `order-service`, `getOrders`. */
const BARE_IDENT_RES = [/\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+\b/g, /\b[a-z]+(?:_[a-z0-9]+)+\b/g, /\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/g, /\b[a-z]+(?:[A-Z][a-z0-9]+)+\b/g];

/**
 * One term's key. Two routes that share their searched text (`/loans` for `/loans/:id/renew` and
 * `/loans/:id/renewals`) are two terms: each has its own registration.
 */
function termKey(t: Pick<ScoutTerm, 'text' | 'kind' | 'route'>): string {
  return `${t.kind}:${t.text.toLowerCase()}${t.route ? `|${t.route.method ?? ''} ${t.route.path.toLowerCase()}${t.route.named ? ' named' : ''}` : ''}`;
}

/** The search terms of one criterion; `text` adds identifiers written bare in the sentence. */
export function scoutTerms(facts: CriterionFacts, text = ''): ScoutTerm[] {
  const out = new Map<string, ScoutTerm>();
  const add = (text: string, kind: TermKind, strong: boolean, route?: Route) => {
    const t = text.trim();
    if (t.length < 3) return;
    const k = termKey({ text: t, kind, route });
    if (!out.has(k)) out.set(k, { text: t, kind, strong, ...(route ? { route } : {}) });
  };
  for (const r of facts.routes) {
    // the literal path with parameters cut off at the first one: `/orders/:id/items` -> `/orders/`
    const literal = r.path.split('?')[0].replace(/[:{][^/]*.*$/, '');
    const segs = literal.split('/').filter((s) => s && !/^(api|v\d+)$/i.test(s));
    if (segs.length) add('/' + segs.join('/'), 'route', true, { ...(r.method ? { method: r.method } : {}), path: r.path.split('?')[0], ...(r.named ? { named: true } : {}) });
    const last = segs[segs.length - 1];
    if (segs.length > 1 && last.length >= 5) add(last, 'route', false);
  }
  for (const t of facts.tables) add(t, 'table', true);
  for (const p of facts.paths) {
    add(p, 'path', true);
    const base = path.posix.basename(p.replace(/\\/g, '/'));
    if (base && base !== p) add(base, 'path', true);
  }
  for (const c of facts.columns) add(c.includes('.') ? c.split('.').pop()! : c, 'column', false);
  for (const q of facts.quoted) {
    const t = q.replace(/^["'`]+|["'`]+$/g, '');
    if (t.length < 4 || /\s/.test(t) || !/[A-Za-z]/.test(t) || NOT_A_NAME.has(t.toLowerCase())) continue;
    if (/^(GET|POST|PUT|PATCH|DELETE)\b/i.test(t) || t.startsWith('/')) continue;
    // identifiers (camelCase, snake_case, kebab-case, dotted) are names in code; plain words are not
    if (/[A-Z_\-.]/.test(t.slice(1)) || /\d/.test(t)) add(t, 'quoted', false);
  }
  for (const c of facts.commands) {
    const first = c.split(/\s+/)[0];
    if (first && first.length >= 4 && !NOT_A_NAME.has(first.toLowerCase())) add(first, 'command', false);
  }
  const plain = text.replace(/`[^`]*`|"[^"]*"|'[^']*'/g, ' ').replace(/https?:\/\/\S+/g, ' ');
  for (const re of BARE_IDENT_RES) {
    for (const m of plain.match(re) ?? []) {
      if (m.length < 6 || NOT_A_NAME.has(m.toLowerCase()) || /^(e\.g|i\.e)/i.test(m)) continue;
      // a hyphenated English pair ("well-known", "read-only") is not an identifier; a code-looking one is
      if (re === BARE_IDENT_RES[2] && !/\d/.test(m) && m.split('-').every((w) => w.length <= 5)) continue;
      add(m, 'quoted', false);
    }
  }
  return [...out.values()];
}

interface Walked {
  files: Array<{ rel: string; abs: string }>;
  partial: boolean;
}

function walkRepo(root: string, deadline: number): Walked {
  const files: Walked['files'] = [];
  const stack = [root];
  let partial = false;
  while (stack.length) {
    if (files.length >= MAX_FILES_PER_REPO || Date.now() > deadline) {
      partial = true;
      break;
    }
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!WALK_IGNORE.has(e.name) && !e.name.startsWith('.')) stack.push(abs);
        continue;
      }
      if (!e.isFile() || !TEXT_EXT.test(e.name) || SKIP_FILE.test(e.name)) continue;
      files.push({ rel: path.relative(root, abs).replace(/\\/g, '/'), abs });
    }
  }
  return { files, partial };
}

/**
 * Search `repos` for the terms of every criterion. `terms` maps a criterion id
 * to its terms; a term is searched once per file whoever asked for it.
 */
export function scout(terms: Record<string, ScoutTerm[]>, repos: RepoInfo[], opts: { budgetMs?: number; now?: Date } = {}): ScoutResult {
  const started = Date.now();
  const deadline = started + (opts.budgetMs ?? DEFAULT_BUDGET_MS);
  const all = new Map<string, { term: ScoutTerm; re: RegExp; needle: string }>();
  for (const list of Object.values(terms)) {
    for (const t of list) {
      const k = termKey(t);
      if (!all.has(k)) all.set(k, { term: t, re: t.kind === 'route' || t.kind === 'path' ? new RegExp(t.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : word(t.text), needle: t.text.toLowerCase() });
    }
  }
  const noTerms = Object.entries(terms)
    .filter(([, l]) => !l.length)
    .map(([id]) => id);
  const out: ScoutResult = { v: SCOUT_VERSION, at: (opts.now ?? new Date()).toISOString(), byCriterion: {}, evidence: {}, defines: {}, tests: {}, repos: [], noTerms, budgetHit: false };
  // route terms carry the ticket's full route: a file may define it under another spelling than the searched text
  const routeTerms = [...all].filter(([, t]) => t.term.kind === 'route' && t.term.route).map(([k, t]) => ({ k, route: t.term.route!, last: lastWord(t.term.route!.path) }));
  const tableTerms = [...all].filter(([, t]) => t.term.kind === 'table');
  /** Per repository id: term key -> where it is defined, and term key -> test files naming it. */
  type Def = { file: string; how: 'full' | 'suffix' | 'family'; method?: string; methods?: string[]; path?: string; fullPath?: boolean };
  const defsByRepo = new Map<string, Map<string, Def>>();
  const testsByRepo = new Map<string, Map<string, string[]>>();

  for (const repo of repos) {
    const w = walkRepo(repo.path, deadline);
    const found = new Map<string, { files: number; sample: string[] }>();
    const defs = new Map<string, Def>();
    const tests = new Map<string, string[]>();
    /** Every registration that lines up with a searched route; the best one per route is chosen after the walk. */
    const cands: Array<{ k: string; file: string; how: 'full' | 'suffix'; needs: string; verb?: string; path: string; exact: number; loose: number; depth: number; mount: boolean; named: boolean }> = [];
    const family = new Map<string, string>();
    const mounts = new Set<string>();
    /** Per file: its registrations, for the repository's route list. */
    const fileDefs: Array<{ file: string; defs: RouteDef[] }> = [];
    /** Router files mounted under a prefix by path (`app.use('/api/shop', require('./routes/history'))`): resolved file -> prefix. */
    const mountedFiles = new Map<string, string>();
    let partial = w.partial;
    let serves = false;
    let screens = false;
    /** A prefix the framework puts before every route (NestJS `app.setGlobalPrefix('api')`). */
    let globalPrefix = '';
    // the route inventory `harness verify launch` keeps (full paths with their mount prefix) is exact where it exists
    for (const r of routeTerms) {
      const hit = inventoryRoute(repo.id, r.route);
      if (hit) defs.set(r.k, { file: hit.file, how: 'full', method: hit.method, path: hit.path, fullPath: true });
    }
    for (const f of w.files) {
      if (Date.now() > deadline) {
        partial = true;
        break;
      }
      let text: string;
      try {
        const st = fs.statSync(f.abs);
        if (st.size > MAX_FILE_BYTES) continue;
        text = fs.readFileSync(f.abs, 'utf8');
      } catch {
        continue;
      }
      const lower = text.toLowerCase();
      const isTest = isTestPath(f.rel);
      // what the repository is, read once from the same walk: a server (it registers a route, holds a GraphQL schema
      // or creates a table) and/or a client (it holds screen code)
      if (!isTest && !/\.(?:md|txt)$/i.test(f.rel)) {
        if (!screens && SCREEN_FILE.test(f.rel) && !/(^|\/)(?:docs?|emails?|mail|templates\/emails?)\//i.test(f.rel)) screens = true;
        if (!serves && (SERVES_HINT.test(text) || FILE_ROUTE.test(f.rel)) && (SERVES_DATA.test(text) || routeDefinitions(text, f.rel).some((d) => !d.mount))) serves = true;
      }
      for (const [k, t] of all) {
        if (!lower.includes(t.needle)) continue;
        if (!t.re.test(text)) continue;
        const e = found.get(k) ?? { files: 0, sample: [] };
        e.files += 1;
        if (e.sample.length < MAX_SAMPLES) e.sample.push(f.rel);
        found.set(k, e);
        if (isTest && t.term.strong) {
          const ts = tests.get(k) ?? [];
          if (ts.length < MAX_SAMPLES) ts.push(f.rel);
          tests.set(k, ts);
        }
      }
      if (isTest) continue;
      // is this the file that registers the route, or one that only calls it? A file is read for registrations when
      // it could hold the end of a searched route, and also when it mounts routers at all: the mount that carries
      // the start of the path (`app.use('/api/orders', require('./routes/reports'))`) may share no word with the route.
      const relLower = f.rel.toLowerCase();
      const couldDefine = routeTerms.some((r) => !defs.has(r.k) && (!r.last || lower.includes(r.last) || relLower.includes(r.last)));
      for (const [target, prefix] of mountedByPath(text, f.rel)) mountedFiles.set(target, prefix);
      if (!globalPrefix && text.includes('setGlobalPrefix')) globalPrefix = /\.setGlobalPrefix\s*\(\s*['"`]\/?([\w/-]+)['"`]/.exec(text)?.[1] ?? '';
      const readAll = !isDoc(f.rel) && (SERVES_HINT.test(text) || FILE_ROUTE.test(f.rel) || MOUNT_HINT.test(text));
      if (readAll || (routeTerms.length && couldDefine)) {
        const rdefs = routeDefinitions(text, f.rel);
        if (rdefs.length && !isDoc(f.rel)) fileDefs.push({ file: f.rel, defs: rdefs });
        for (const word of mountWords(rdefs)) mounts.add(word);
        for (const r of routeTerms) {
          if (defs.get(r.k)?.fullPath && defs.get(r.k)?.how === 'full' && !r.route.named) continue;
          for (const d of rdefs) {
            if (!family.has(r.k) && mountCarries(d, r.route)) family.set(r.k, f.rel);
            const hit = matchRouteDef(d, r.route);
            if (!hit) continue;
            const q = { ...(r.route.named ? { exact: 1, loose: 0 } : (alignRoute(d.path, r.route.path) ?? { exact: 0, loose: 0 })), depth: d.path.split('/').filter(Boolean).length, mount: d.mount };
            cands.push({ k: r.k, file: f.rel, how: hit.how, needs: hit.needs ?? '', ...(d.verb !== 'any' ? { verb: d.verb.toUpperCase() } : {}), path: d.path.startsWith('/') ? d.path : `/${d.path}`, ...q, named: !!r.route.named });
          }
        }
      }
      for (const [k, t] of tableTerms) if (!defs.has(k) && lower.includes(t.needle) && definesTable(text, f.rel, t.term.text)) defs.set(k, { file: f.rel, how: 'full' });
    }
    // the best registration per route: one whose literal parts all match before one where a parameter swallows a
    // literal (`/:id` for `/export`), the whole path before its end, more equal parts before fewer. The end of a
    // route counts only when a mount, or the file's own name, carries the start. Registrations of the same rank
    // with different methods (`get('/')` and `post('/')`) are all kept.
    for (const r of routeTerms) {
      if (defs.has(r.k)) continue;
      // a path that looks whole in a file whose routes live under a prefix (`@PostMapping("/search")` under
      // `@RequestMapping("/api/books")`, a router mounted at `/api/orders`) is not the route `/search`
      const underOtherPrefix = (c: (typeof cands)[number]) => {
        if (c.how !== 'full' || c.named || c.mount) return false;
        const bare = c.file.replace(/\.[cm]?[jt]sx?$/, '');
        const prefixes = [mountedFiles.get(bare) ?? mountedFiles.get(bare.replace(/\/index$/, '')), ...(fileDefs.find((x) => x.file === c.file)?.defs.filter((d) => d.mount && d.own).map((d) => d.path) ?? [])].filter((x): x is string => !!x);
        const routeSegs = r.route.path.toLowerCase().split('/').filter(Boolean);
        return prefixes.some((p) => p.toLowerCase().split('/').filter((x) => x && !/^(?:api|v\d+)$/.test(x) && !/^[:{<]/.test(x)).some((seg) => !routeSegs.includes(seg)));
      };
      const mine = cands.filter((c) => c.k === r.k && (c.how === 'full' || mounts.has(c.needs) || pathBacks(c.file, c.needs)) && !underOtherPrefix(c));
      if (!mine.length) continue;
      // (a mount that spells the whole path is the start of a router, not the registration: last)
      const rank = (c: (typeof cands)[number]) => (c.mount ? 0 : 10000) + (c.loose ? 0 : 1000) + (c.how === 'full' ? 100 : 0) + c.exact * 10 + c.depth;
      const top = Math.max(...mine.map(rank));
      const best = mine.filter((c) => rank(c) === top);
      const sameFile = best.filter((c) => c.file === best[0].file && c.path === best[0].path);
      const verbs = [...new Set(sameFile.map((c) => c.verb).filter((v): v is string => !!v))];
      defs.set(r.k, {
        file: best[0].file,
        how: best[0].how,
        ...(verbs.length === 1 && sameFile.every((c) => c.verb) ? { method: verbs[0] } : {}),
        ...(verbs.length > 1 ? { methods: verbs } : {}),
        path: best[0].path,
        ...(best[0].how === 'full' && !best[0].named ? { fullPath: true } : {}),
      });
    }
    // a route named by its last part, found in a router file: its full path, mount prefixes applied, from the same
    // reading the route inventory uses (only the source files of the router, the app and their mounts)
    for (const r of routeTerms) {
      const d = defs.get(r.k);
      if (!r.route.named || !d || d.fullPath) continue;
      // mounted by path in another file: the prefix and the router's own path make the whole path
      const prefix = mountedFiles.get(d.file.replace(/\.[cm]?[jt]sx?$/, '')) ?? mountedFiles.get(d.file.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, ''));
      if (prefix !== undefined && d.path) {
        defs.set(r.k, { ...d, path: `${prefix}${d.path.startsWith('/') ? '' : '/'}${d.path}`.replace(/\/{2,}/g, '/'), fullPath: true });
        continue;
      }
      // no mount anywhere in the repository: the registered path is the whole path
      if (!mounts.size && !mountedFiles.size && d.path) {
        defs.set(r.k, { ...d, fullPath: true });
        continue;
      }
      try {
        const src = w.files.filter((f) => /\.[cm]?[jt]sx?$/.test(f.rel) && !isTestPath(f.rel)).map((f) => f.abs);
        const inv = routesOfFiles(src, repo.path).routes;
        const tail = (d.path ?? r.route.path).toLowerCase();
        const full = inv.find((x) => x.path.toLowerCase().endsWith(tail) && x.path !== d.path && (!d.method || x.method === d.method || x.method === 'ALL'));
        if (full) defs.set(r.k, { ...d, path: full.path, fullPath: true, ...(d.method ? {} : full.method && full.method !== 'ALL' ? { method: full.method } : {}) });
      } catch {
        /* the reading is best effort: the brief asks for the path instead */
      }
    }
    // a route that is in no file yet: the file that mounts the start of its path is where its family lives
    for (const [k, file] of family) if (!defs.has(k)) defs.set(k, { file, how: 'family' });
    // a router that holds only the end of the path never matched the searched text: its definition is the evidence
    for (const [k, d] of defs) if (!found.has(k)) found.set(k, { files: 1, sample: [d.file] });
    defsByRepo.set(repo.id, defs);
    testsByRepo.set(repo.id, tests);
    if (partial) out.budgetHit = true;
    const hits: ScoutHit[] = [];
    for (const [k, e] of found) {
      const t = all.get(k)!.term;
      // two routes with the same searched text are one line of evidence
      if (!hits.some((x) => x.kind === t.kind && x.term.toLowerCase() === t.text.toLowerCase())) hits.push({ term: t.text, kind: t.kind, files: e.files, sample: e.sample });
    }
    hits.sort((a, b) => Number(isStrong(b)) - Number(isStrong(a)) || b.files - a.files);
    out.repos.push({ repoId: repo.id, name: repo.name, path: repo.path, hits, strong: hits.filter(isStrong).length, score: hits.length, partial, serves, screens, routes: registeredRoutes(fileDefs, mountedFiles, globalPrefix) });
  }

  for (const [id, list] of Object.entries(terms)) {
    out.byCriterion[id] = [];
    if (!list.length) continue;
    const keys = new Set(list.map((t) => `${t.kind}:${t.text.toLowerCase()}`));
    const ranked: Array<{ repoId: string; strong: number; score: number; hits: ScoutHit[]; defines: boolean }> = [];
    for (const r of out.repos) {
      const hits = r.hits.filter((h) => keys.has(`${h.kind}:${h.term.toLowerCase()}`));
      if (!hits.length) continue;
      // the first of the criterion's terms this repository defines (its route before its table, in the ticket's order)
      const defs = defsByRepo.get(r.repoId);
      const defTerm = list.find((t) => defs?.has(termKey(t)));
      if (defTerm) {
        const d = defs!.get(termKey(defTerm))!;
        (out.defines![id] ??= {})[r.repoId] = { term: defTerm.text, kind: defTerm.kind as 'route' | 'table', file: d.file, how: d.how, ...(d.method ? { method: d.method } : {}), ...(d.methods ? { methods: d.methods } : {}), ...(d.path && d.how !== 'suffix' ? { path: d.path } : {}), ...(d.fullPath ? { fullPath: true } : {}) };
      }
      const testFiles = [...new Set(list.flatMap((t) => testsByRepo.get(r.repoId)?.get(termKey(t)) ?? []))].slice(0, MAX_SAMPLES);
      if (testFiles.length) (out.tests![id] ??= {})[r.repoId] = testFiles;
      ranked.push({ repoId: r.repoId, strong: hits.filter(isStrong).length, score: hits.length, hits, defines: !!defTerm });
      (out.evidence[id] ??= {})[r.repoId] = hits;
    }
    // the repository that defines the route or table comes before one that only uses it
    ranked.sort((a, b) => Number(b.defines) - Number(a.defines) || b.strong - a.strong || b.score - a.score);
    // every repository holding a strong term (a route is defined in one and called from another); else weak
    // evidence counts when two terms agree, or one distinctive identifier (8+ characters) is in at most two repositories
    const strong = ranked.filter((r) => r.strong > 0);
    const reposPerTerm = new Map<string, number>();
    for (const r of ranked) for (const h of r.hits) reposPerTerm.set(h.term, (reposPerTerm.get(h.term) ?? 0) + 1);
    const distinctive = (r: (typeof ranked)[number]) => r.hits.some((h) => h.term.length >= 8 && (reposPerTerm.get(h.term) ?? 0) <= 2);
    const weak = ranked.filter((r) => r.score >= 2 || distinctive(r)).slice(0, 2);
    const picked = strong.length ? strong : weak;
    out.byCriterion[id] = picked.map((r) => r.repoId);
  }
  return out;
}

/** The file that registers `route` according to the repository's saved route inventory (feature map), when it has one. */
function inventoryRoute(repoId: string, route: Route): { file: string; method?: string; path: string } | null {
  let map: ReturnType<typeof loadFeatureMap> = null;
  try {
    map = loadFeatureMap(repoId);
  } catch {
    return null;
  }
  if (!map || !Array.isArray(map.routes)) return null;
  const norm = (x: string) => x.split('?')[0].replace(/:[A-Za-z_][\w]*\??|\{[^}]+\}/g, ':param').replace(/\/+$/, '');
  const want = norm(route.path).toLowerCase();
  const hit = routesOfRepo(map, repoId).find(
    (r) => (!route.method || r.method === route.method || r.method === 'ALL') && (route.named ? norm(r.path).toLowerCase().endsWith(want) : norm(r.path) === norm(route.path) || matchPath(r.path, route.path) !== null),
  );
  return hit ? { file: hit.file, ...(hit.method && hit.method !== 'ALL' ? { method: hit.method } : {}), path: hit.path } : null;
}

function isDoc(rel: string): boolean {
  return /\.(?:md|txt)$/i.test(rel);
}

/**
 * Router files mounted under a prefix by path, read from one file: resolved file (no extension) -> prefix.
 * `app.use('/api/shop', require('./routes/history'))`, `app.use('/api/shop', historyRouter)` with the router
 * imported or required by name, and Fastify's `register(require('./routes/history'), { prefix: '/api/shop' })`.
 */
function mountedByPath(text: string, rel: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (!/\.use\s*\(|\.register\s*\(/.test(text)) return out;
  const resolve = (spec: string) => path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)).replace(/\.[cm]?[jt]sx?$/, '');
  const named = new Map<string, string>();
  for (const m of text.matchAll(/\b(?:const|let|var)\s+(?:\{\s*)?([A-Za-z_$][\w$]*)(?:\s*\})?\s*=\s*require\s*\(\s*['"`](\.{1,2}\/[^'"`\n]+)['"`]\s*\)|\bimport\s+(?:\*\s+as\s+)?(?:\{\s*)?([A-Za-z_$][\w$]*)(?:\s*\})?\s+from\s+['"`](\.{1,2}\/[^'"`\n]+)['"`]/g)) named.set(m[1] ?? m[3], m[2] ?? m[4]);
  const target = (arg: string): string | undefined => {
    const req = /^require\s*\(\s*['"`](\.{1,2}\/[^'"`\n]+)['"`]\s*\)/.exec(arg)?.[1];
    if (req) return resolve(req);
    const id = /^([A-Za-z_$][\w$]*)\s*$/.exec(arg)?.[1];
    return id && named.has(id) ? resolve(named.get(id)!) : undefined;
  };
  for (const m of text.matchAll(/\.use\s*\(\s*['"`](\/[^'"`\n]*)['"`]\s*,\s*(require\s*\([^)\n]*\)|[A-Za-z_$][\w$]*)\s*\)/g)) {
    const t = target(m[2]);
    if (t) out.push([t, m[1].replace(/\/+$/, '')]);
  }
  for (const m of text.matchAll(/\.register\s*\(\s*(require\s*\([^)\n]*\)|[A-Za-z_$][\w$]*)\s*,\s*\{[^}\n]*\bprefix\s*:\s*['"`](\/[^'"`\n]*)['"`]/g)) {
    const t = target(m[1]);
    if (t) out.push([t, m[2].replace(/\/+$/, '')]);
  }
  return out;
}

/** The repository's routes with the prefix of each file's mount: from another file (`mounted`), or its own class or blueprint prefix. */
function registeredRoutes(fileDefs: Array<{ file: string; defs: RouteDef[] }>, mounted: Map<string, string>, globalPrefix: string): RegisteredRoute[] {
  const out: RegisteredRoute[] = [];
  const join = (a: string, b: string) => `/${a}/${b}`.replace(/\/{2,}/g, '/').replace(/(?<=.)\/$/, '');
  for (const { file, defs } of fileDefs) {
    const bare = file.replace(/\.[cm]?[jt]sx?$/, '');
    const outer = mounted.get(bare) ?? mounted.get(bare.replace(/\/index$/, ''));
    const own = defs.filter((d) => d.mount && d.own);
    const mountsOthers = defs.some((d) => d.mount && !d.own);
    for (const d of defs) {
      if (d.mount || out.length >= MAX_ROUTES_PER_REPO) continue;
      const method = d.verb !== 'any' ? d.verb.toUpperCase() : undefined;
      const fileRoute = /(?:^|\/)(?:pages|app)\/api\//.test(file) && d.path.startsWith('/api/');
      const inner = fileRoute ? '' : outer !== undefined ? join(outer, own[0]?.path ?? '') : own.length === 1 ? own[0].path : undefined;
      const prefix = inner !== undefined && globalPrefix && !fileRoute ? join(globalPrefix, inner) : inner;
      // with no prefix anywhere a path that starts at the root in a file that mounts nothing above it is whole
      const full = prefix !== undefined || fileRoute || (!mountsOthers && !own.length && mounted.size === 0 && d.path.startsWith('/') && segmentsOf(d.path) > 1);
      out.push({ ...(method ? { method } : {}), path: prefix !== undefined ? join(prefix, d.path) : d.path.startsWith('/') ? d.path : `/${d.path}`, file, full, ...(d.handler ? { handler: d.handler } : {}) });
    }
  }
  return out;
}

function segmentsOf(p: string): number {
  return p.split('/').filter(Boolean).length;
}

/** Screen code: a component, a page or an HTML template. */
const SCREEN_FILE = /\.(?:tsx|jsx|vue|svelte|html|cshtml|razor)$/i;
/** A cheap sign that a file may register a route, hold a GraphQL schema or create a table: worth reading for it. */
const SERVES_HINT = /\.(?:get|post|put|patch|delete|all|route|Map(?:Get|Post|Put|Patch|Delete))\s*\(\s*['"`]\/|@(?:Get|Post|Put|Patch|Delete|All|RequestMapping|(?:Get|Post|Put|Patch|Delete)Mapping|Path)\b|\[Http(?:Get|Post|Put|Patch|Delete)\b|\.Handle(?:Func)?\s*\(|\burlpatterns\b|\bcreate\s+table\b|\bcreateTable\b|\bcreate_table\b|\btype\s+(?:Query|Mutation)\b|^\s*(?:get|post|put|patch|delete|resources?)\s+['":]/im;
/** A table created or a GraphQL root type declared: the repository owns data or answers queries. */
const SERVES_DATA = /\bcreate\s+table\b|\bcreateTable\s*\(|\bcreate_table\b|\btype\s+(?:Query|Mutation)\s*\{/i;
const FILE_ROUTE = /(?:^|\/)(?:src\/)?(?:pages|app)\/api\//;

/** A cheap sign that a file mounts routers or gives a route prefix, so it is worth reading for mounts. */
const MOUNT_HINT = /\.use\s*\(|@(?:Rest)?Controller\b|@RequestMapping\b|\[Route(?:Prefix)?\s*\(|\burl_prefix\b|\bprefix\s*[=:]|MapGroup\s*\(|\.group\s*\(|\bnamespace\s+['":]|\bscope\s+['":]/;

/** The last plain word of a route path, lower-cased (`summary` for `/api/orders/:id/summary`); empty when it has none. */
function lastWord(routePath: string): string {
  const segs = routePath.split('/').filter((x) => x && !/^[:{<[*]/.test(x) && !/^(api|v\d+)$/i.test(x));
  return (segs[segs.length - 1] ?? '').toLowerCase();
}

function isStrong(h: ScoutHit): boolean {
  return h.kind === 'route' || h.kind === 'table' || h.kind === 'path';
}

/** One line of evidence for people: `api: route /inventory/low in 3 files (src/routes/inventory.ts, ...)`. */
export function evidenceLine(name: string, hits: ScoutHit[], def?: ScoutDefinition, tests?: string[]): string {
  const parts = hits.slice(0, 4).map((h) => `${h.kind} ${h.term} in ${h.files} file${h.files === 1 ? '' : 's'} (${h.sample.join(', ')})`);
  const defines = def ? (def.how === 'family' ? `mounts the start of route ${def.term} in ${def.file} (the route itself is in no file yet); ` : `defines ${def.kind} ${def.term} in ${def.file}${def.how === 'suffix' ? ' (the end of the path; a mount or the file name carries the start)' : ''}; `) : '';
  const tested = tests?.length ? `; tests that name it: ${tests.join(', ')}` : '';
  return `${name}: ${defines}${parts.join('; ')}${hits.length > 4 ? `; +${hits.length - 4} more` : ''}${tested}`;
}
