/**
 * Does a file DEFINE a route or a table, or does it only use one?
 *
 * The code search (src/intake/scout.ts) finds a route string in every file
 * that holds it: the server that answers the route and every client that
 * calls it. A criterion about the route's answer belongs to the server, so
 * the search asks each file a second question: is this where the route is
 * registered? Registration is read from the shapes the common frameworks use:
 *
 *   router.get('/orders/summary', handler)       Express, Koa, Fastify, Hono, Gin, chi
 *   app.MapGet("/orders/summary", ...)           ASP.NET minimal API
 *   @Get('summary') under @Controller('orders')  NestJS; @GetMapping / @RequestMapping (Spring)
 *   [HttpGet("summary")] under [Route("orders")] ASP.NET controllers
 *   @app.get("/orders/summary")                  FastAPI, Flask
 *   path('orders/summary/', view)                Django
 *   get '/orders/summary', to: ...               Rails
 *   pages/api/orders/summary.ts                  Next.js file routes
 *
 * A router file usually holds only the end of the path (`router.get('/summary')`
 * in routes/orders.js, mounted with `app.use('/api/orders', ordersRouter)`), so
 * a definition may match the END of the ticket's route when the rest is backed
 * by a mount (`.use('/api/orders'`, `@Controller('orders')`) or by the file's
 * own name. A call (`axios.get('/api/orders/summary')`, `this.http.get(...)`,
 * `fetch(...)`) is never a definition, and neither is anything in a test file.
 *
 * Pure: text in, findings out.
 */

export interface RouteDef {
  /** `get`, `post`, ...; `any` for a registration that takes every method (`use`, `route`, `@RequestMapping`, a file route). */
  verb: string;
  /** The path literal as written (`/summary`, `orders`, `/api/orders/:id`). */
  path: string;
  /** A mount or class-level prefix (`app.use('/api/orders', r)`, `@Controller('orders')`, `[Route("api/orders")]`). */
  mount: boolean;
}

const HTTP_VERBS = 'get|post|put|patch|delete|del|head|options';

/** The last name of a call's receiver decides: these call a server, they never define one. */
const CALLER = /^(?:https?|axios|fetch|client|request|requests|agent|superagent|supertest|chai|ky|got|session|api|\$http|\$|\w*(?:Client|Http|Api|Service|Agent|Axios|Fetch|client|http|api|service))$/;
const DEFINER = /^(?:router|app|server|routes?|fastify|koa|express|hapi|blueprint|bp|mux|engine|web|group|r|e|g|\w*(?:Router|Routes|router|routes|App|Server|Group|Mux|Blueprint))$/;
/** A file that sets up a server framework: an unknown receiver in it registers routes. */
const SERVER_FILE = /\b(?:express|fastify|koa|@hapi\/hapi|restify|hono|@nestjs\/|gin-gonic|labstack\/echo|go-chi|gorilla\/mux|flask|fastapi|Microsoft\.AspNetCore)\b|\bRouter\s*\(/;

export function isTestPath(rel: string): boolean {
  const p = rel.replace(/\\/g, '/');
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(p)) return true;
  if (/(^|\/)test_[^/]+\.py$|_test\.(?:py|go)$/i.test(p)) return true;
  // OrdersTests.cs, OrderTest.java: the word Test with its capital, so Contest.cs and Attest.cs are not tests
  if (/(?:^|[\/a-z0-9_])Tests?\.(?:cs|java)$/.test(p)) return true;
  return /(^|\/)(?:__tests__|tests?|specs?|e2e|cypress|__mocks__|mocks?|fixtures?)\//i.test(p);
}

/** The route registrations a file's text holds. `rel` is the file's repository-relative path (file routes, test files). */
export function routeDefinitions(text: string, rel: string): RouteDef[] {
  const out: RouteDef[] = [];
  if (isTestPath(rel)) return out;
  const push = (verb: string, p: string, mount = false) => {
    const v = verb.toLowerCase().replace(/^map/, '');
    out.push({ verb: v === 'del' ? 'delete' : new RegExp(`^(?:${HTTP_VERBS})$`).test(v) ? v : 'any', path: p, mount });
  };
  const serverFile = SERVER_FILE.test(text);
  let m: RegExpExecArray | null;
  // receiver.verb('/path' ...): Express-style routers, Go routers, ASP.NET minimal API, Flask/FastAPI decorators
  const call = new RegExp(`(?:^|[^\\w$.])((?:[A-Za-z_$][\\w$]*\\.)*[A-Za-z_$][\\w$]*)\\s*\\.\\s*((?:Map)?(?:${HTTP_VERBS})|all|use|route|group|prefix|mapgroup)\\s*\\(\\s*(['"\`])(\\/[^'"\`\\n]*)\\3`, 'gi');
  while ((m = call.exec(text))) {
    const recv = m[1].split('.').pop() ?? m[1];
    // `MapGet`, `MapPost`, `MapGroup` only ever register a route, whatever the receiver is called
    const maps = /^map/i.test(m[2]);
    if (!maps && CALLER.test(recv)) continue;
    if (!maps && !DEFINER.test(recv) && !serverFile) continue;
    const verb = m[2].toLowerCase();
    push(verb, m[4], verb === 'use' || verb === 'group' || verb === 'prefix' || verb === 'mapgroup');
  }
  // a prefix given by name: Flask `Blueprint('orders', __name__, url_prefix='/api/orders')`, FastAPI
  // `APIRouter(prefix="/api/orders")` and `app.include_router(router, prefix="/api/orders")`, Fastify `{ prefix: '/api/orders' }`
  const named = /\b(?:url_prefix|prefix)\s*[=:]\s*(['"`])(\/[^'"`\n]*)\1/g;
  while ((m = named.exec(text))) push('any', m[2], true);
  // decorators: NestJS, Spring, JAX-RS
  const deco = /@(Get|Post|Put|Patch|Delete|All|GetMapping|PostMapping|PutMapping|PatchMapping|DeleteMapping|RequestMapping|Controller|RestController|Path)\s*\(\s*(?:(?:value|path)\s*=\s*)?(['"`])([^'"`\n]*)\2/g;
  while ((m = deco.exec(text))) {
    const name = m[1].replace(/Mapping$/, '');
    push(/^(?:Get|Post|Put|Patch|Delete)$/.test(name) ? name : 'any', m[3], /^(?:Controller|RestController|Request|Path)$/.test(name));
  }
  // ASP.NET attributes
  const attr = /\[(?:Http(Get|Post|Put|Patch|Delete)|Route|RoutePrefix)\s*\(\s*"([^"\n]*)"/g;
  while ((m = attr.exec(text))) {
    push(m[1] ?? 'any', m[2], !m[1]);
    // `[Route("summary")]` on an action (beside a bare `[HttpGet]`) is the end of the path as well as, on a class, its start
    if (!m[1] && !/RoutePrefix/.test(m[0])) push('any', m[2], false);
  }
  // Go net/http: mux.HandleFunc("/x", h), mux.Handle("GET /x", h)
  const handle = /\.(?:HandleFunc|Handle)\s*\(\s*"(?:([A-Z]+)\s+)?(\/[^"\n]*)"/g;
  while ((m = handle.exec(text))) push(m[1] ?? 'any', m[2]);
  // Django
  const dj = /\b(?:re_)?path\s*\(\s*r?(['"])\^?([^'"\n$]+)\$?\1/g;
  if (/\burlpatterns\b/.test(text)) while ((m = dj.exec(text))) push('any', m[2]);
  // Rails
  const rails = new RegExp(`^\\s*(${HTTP_VERBS}|resources?|namespace|scope)\\s+['":]\\/?([\\w/:.-]+)`, 'gm');
  if (/\.rb$/i.test(rel)) while ((m = rails.exec(text))) push(/^(?:resources?|namespace|scope)$/.test(m[1]) ? 'any' : m[1], m[2], /^(?:resources?|namespace|scope)$/.test(m[1]));
  // file routes: pages/api/orders/summary.ts, app/api/orders/[id]/route.ts
  const file = /(?:^|\/)(?:src\/)?(?:pages|app)\/(api\/.+?)(?:\/route|\/index)?\.[cm]?[jt]sx?$/.exec(rel.replace(/\\/g, '/'));
  if (file) push('any', '/' + file[1]);
  return out;
}

function segments(p: string): string[] {
  return p
    .split('?')[0]
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
}

function isParam(s: string): boolean {
  return /^[:{<[*$]/.test(s) || /^\(\?P?</.test(s);
}

function fold(s: string): string {
  return s.toLowerCase().replace(/ies$/, 'y').replace(/(?<!s)s$/, '');
}

export interface RouteMatch {
  how: 'full' | 'suffix';
  /** For `suffix`: the part of the route the definition does not carry must be backed by a mount or the file's name; this is its last word (`orders`). */
  needs?: string;
}

/** Whether a registration answers `route` (`/api/orders/summary`, optional method), wholly or as the end of it. */
export function matchRouteDef(def: RouteDef, route: { method?: string; path: string }): RouteMatch | null {
  if (route.method && def.verb !== 'any' && def.verb !== route.method.toLowerCase()) return null;
  const d = segments(def.path);
  const r = segments(route.path);
  if (d.length > r.length) return null;
  for (let i = 1; i <= d.length; i++) {
    const a = d[d.length - i];
    const b = r[r.length - i];
    if (isParam(a) || isParam(b)) continue;
    if (a.toLowerCase() !== b.toLowerCase()) return null;
  }
  const rest = r.slice(0, r.length - d.length).filter((s) => !isParam(s) && !/^(?:api|v\d+)$/i.test(s));
  if (!rest.length) return d.length ? { how: 'full' } : null;
  // a mount carries the start of the path, never its end
  if (def.mount) return null;
  return { how: 'suffix', needs: fold(rest[rest.length - 1]) };
}

/** The words a file's mounts and its own path give for the start of a route (`orders` from `.use('/api/orders'`, routes/orders.js). */
export function mountWords(defs: RouteDef[]): string[] {
  const out = new Set<string>();
  for (const d of defs) {
    if (!d.mount) continue;
    const segs = segments(d.path).filter((s) => !isParam(s) && !/^(?:api|v\d+)$/i.test(s));
    if (segs.length) out.add(fold(segs[segs.length - 1]));
  }
  return [...out];
}

/** Whether a file's own path names the start of a route (`routes/orders.js`, `OrdersController.cs`, `order.routes.ts` for `orders`). */
export function pathBacks(rel: string, word: string): boolean {
  if (!word) return false;
  return rel
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((part) => part.length >= 3 && (fold(part) === word || fold(part).startsWith(word)));
}

/** Whether a file's text creates or maps a database table of that name (a migration, a schema file, an ORM model). */
export function definesTable(text: string, rel: string, table: string): boolean {
  if (isTestPath(rel)) return false;
  const name = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const open = '[`"\'\\[]?';
  const close = '[`"\'\\]]?';
  const re = new RegExp(
    // SQL, also bracketed T-SQL: CREATE TABLE [dbo].[stock_levels]
    `\\bcreate\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(?:${open}\\w+${close}\\.)?${open}${name}${close}(?![\\w])` +
      // migrations and models in code, also EF Core: CreateTable(name: "stock_levels", ...) and .ToTable("stock_levels")
      `|\\b(?:createTable|create_table|dropTable|sequelize\\.define|define|pgTable|mysqlTable|sqliteTable|Table|ToTable)\\s*\\(\\s*(?:name\\s*:\\s*)?['"\`:]${name}['"\`]?(?![\\w])` +
      `|@(?:Entity|Table)\\s*\\(\\s*(?:\\{?\\s*name\\s*[:=]\\s*)?['"\`]${name}['"\`]` +
      `|\\b(?:tableName|table_name|__tablename__|table)\\s*[:=]\\s*['"\`]${name}['"\`]`,
    'i',
  );
  return re.test(text);
}
