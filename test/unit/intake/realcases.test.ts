/**
 * Cases from real use (0.14.1 on a work laptop, 2026-11): each one produced a wrong check, and each is
 * pinned here with the ticket wording that caused it.
 *
 *   - a ticket that writes `GET/path` (no space) got `POST` and `201`, because the route was not read and
 *     the method was guessed from the word "added" in "returns the orders added by the user";
 *   - a criterion about an endpoint's answer was placed in the client that calls the route instead of the
 *     server that defines it, so its test command was the client's jest instead of the server's mocha;
 *   - a server whose router file holds only the end of the path (mounted elsewhere) was not found at all.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkFor, extractFacts, methodFor, repoInfos, ticketMethods } from '../../../src/intake/classify';
import { answerQuestion, buildBrief, correctCriterion, loadBrief, reassemble, saveBrief } from '../../../src/intake/brief';
import { matchRouteDef, routeDefinitions, definesTable, isTestPath as isTestName } from '../../../src/intake/definitions';
import { detectTestRunner } from '../../../src/lib/testrunner';
import { main as intakeMain, renderBrief } from '../../../src/commands/intake';
import { main as correctMain } from '../../../src/commands/correct';
import { repoIdFor } from '../../../src/lib/config';
import { capture as captureRaw, withTty } from '../commands/capture';

/** Commands run as the user would in a terminal (`harness correct` asks for one, or for the hook's ask record). */
const capture = <T extends number>(fn: () => Promise<T>) => {
  let out!: Awaited<ReturnType<typeof captureRaw>>;
  return withTty(true, true, async () => {
    out = await captureRaw(fn);
  }).then(() => out);
};
import { commitAll, put } from '../gate/helpers';
import { gitRepo, tempHome, type TempHome } from '../lifecycle/helpers';

let h: TempHome;
before(() => {
  h = tempHome('harness-realcases-');
});
after(() => h.cleanup());

let n = 0;
function repo(name: string, files: Record<string, string>): string {
  const p = path.join(h.workspace, `w${++n}`, name);
  gitRepo(p, files);
  return p;
}
const cfg = (...paths: string[]) => ({ repos: paths.map((p) => ({ id: repoIdFor(p), name: path.basename(p), path: p })) }) as never;

const CLIENT = (route: string) => ({
  'package.json': JSON.stringify({ name: 'web-client', scripts: { test: 'jest' } }),
  'src/api/orders.ts': `export const OrderSummary = () => fetch("${route}").then((r) => r.json());\nexport const again = () => axios.get("${route}");\n`,
  'src/components/OrderSummary.tsx': `import { OrderSummary } from '../api/orders';\nexport default OrderSummary;\n`,
});

// ---------------------------------------------------------------------------
// Routes and methods
// ---------------------------------------------------------------------------

test('a method written against its path, or with words between, is read as the route', () => {
  const cases: Array<[string, string, string]> = [
    ['GET/api/orders returns the list', 'GET', '/api/orders'],
    ['GET:/api/orders returns the list', 'GET', '/api/orders'],
    ['GET: /api/orders returns the list', 'GET', '/api/orders'],
    ['GET - /api/orders returns the list', 'GET', '/api/orders'],
    ['[GET] /api/orders returns the list', 'GET', '/api/orders'],
    ['A GET request to /api/orders returns the list', 'GET', '/api/orders'],
    ['The GET endpoint /api/orders returns the list', 'GET', '/api/orders'],
    ['/api/orders (GET) returns the list', 'GET', '/api/orders'],
    ['The /api/orders GET endpoint returns the list', 'GET', '/api/orders'],
    ['GET https://shop.example.test/api/orders returns the list', 'GET', '/api/orders'],
    ['GET {{baseUrl}}/api/orders returns the list', 'GET', '/api/orders'],
    ['DELETE/api/orders/:id removes the order', 'DELETE', '/api/orders/:id'],
    ['GET `/api/orders` returns the list', 'GET', '/api/orders'],
  ];
  for (const [text, method, p] of cases) {
    const f = extractFacts(text);
    assert.deepEqual(f.routes[0], { method, path: p }, text);
    assert.ok(!f.paths.some((x) => /^(GET|DELETE)\//.test(x)), `${text}: the glued method is not a file path (${f.paths.join(', ')})`);
  }
  // several methods for one path
  assert.deepEqual(extractFacts('GET/POST /api/orders are both logged').routes, [
    { method: 'POST', path: '/api/orders' },
    { method: 'GET', path: '/api/orders' },
  ]);
  // HEAD and OPTIONS are also plain words: only the spaced form reads them as a method
  assert.deepEqual(extractFacts('The branch HEAD/main is protected').routes, []);
  assert.deepEqual(extractFacts('HEAD /api/orders answers without a body').routes, [{ method: 'HEAD', path: '/api/orders' }]);
  assert.deepEqual(ticketMethods({ title: 'Rebase onto HEAD', description: 'The POST-deploy hook and the OPTIONS page stay as they are; the handler answers GET.', criteria: [] }), ['GET']);
  assert.deepEqual(ticketMethods({ title: 'Preflight', description: 'An OPTIONS request and a DELETE request are both logged.', criteria: [] }), ['OPTIONS', 'DELETE']);
  // a method word counts only where a method stands: a button label or a heading is not one
  assert.deepEqual(ticketMethods({ title: 'Orders', description: '', criteria: ['/api/orders returns the list of open orders.', 'The DELETE button is hidden for users without the admin role.'] }), []);
  assert.deepEqual(ticketMethods({ title: 'Signup', description: 'The GET STARTED button opens the form.', criteria: ['Submitting the form to /api/signup creates the account and returns 201'] }), []);
  assert.deepEqual(ticketMethods({ title: 'x', description: 'Supports GET and POST. The method PUT is refused; `PATCH` too.', criteria: [] }), ['GET', 'POST', 'PUT', 'PATCH']);
  // lower-case word pairs are words, not a method and a route
  for (const text of ['the get/set accessors stay public', 'the post/pre hooks run in order', 'input/output files are kept']) {
    assert.deepEqual(extractFacts(text).routes, [], text);
  }
});

test('the laptop case: `GET/path` with "added" in the sentence is GET 200, never POST 201', () => {
  const text = 'GET/api/orders returns the orders added by the user';
  const r = checkFor('AC1', text, 'api', extractFacts(text), undefined);
  assert.match(r.check!.command!, /--method GET --path \/api\/orders --expect-status 200/);
  assert.ok(r.why.some((w) => /method GET: named in the criterion/.test(w)), r.why.join(' | '));
  // the same criterion without the route, in a ticket whose title names the endpoint without a space
  const b = buildBrief('Title: Add GET/api/orders/summary\nAcceptance Criteria:\n1. The endpoint returns the totals of the orders added by the user.\n2. It answers 400 when `from` is after `to`.\n', { config: { repos: [] }, noScout: true });
  assert.match(b.criteria[0].check!.command!, /--method GET --path \/api\/orders\/summary --expect-status 200/);
  assert.match(b.criteria[1].check!.command!, /--method GET --path \/api\/orders\/summary --expect-status 400/);
  assert.ok(!JSON.stringify(b.criteria).includes('POST'), 'nothing in the brief says POST');
});

test('the method is guessed from the request part of the sentence, never from a word that describes the answer', () => {
  const m = (text: string) => methodFor(text, extractFacts(text).trigger);
  assert.deepEqual(m('The endpoint returns the newly added orders'), { method: 'GET', from: 'default' }, 'what follows "returns" describes the answer');
  assert.deepEqual(m('The newly created order has the status open'), { method: 'POST', from: 'wording' });
  assert.equal(m('The endpoint returns the orders added by the user').method, 'GET');
  assert.equal(m('The endpoint returns the orders created before 2024').method, 'GET');
  assert.equal(m('It returns the list of updated prices').method, 'GET');
  assert.deepEqual(m('Lists the open orders'), { method: 'GET', from: 'wording' });
  assert.deepEqual(m('Creating an order returns the new id'), { method: 'POST', from: 'wording' });
  assert.deepEqual(m('Returns 400 when the user adds a duplicate'), { method: 'POST', from: 'trigger' });
  assert.deepEqual(m('When an order is deleted, the stock is restored'), { method: 'DELETE', from: 'trigger' });
  assert.deepEqual(m('Renaming a list keeps its items'), { method: 'PATCH', from: 'wording' });
  assert.deepEqual(m('The response has a total field'), { method: 'GET', from: 'default' });
});

test('the one method the ticket names beats the guess; several named and none picked asks', () => {
  const one = { title: 'Order summary', description: 'Expose GET /api/orders/summary for the dashboard.', criteria: ['The summary creates no rows and returns the totals'] };
  assert.deepEqual(ticketMethods(one), ['GET']);
  const b = buildBrief('Title: Order summary\nDescription:\nThe new GET handler lives in the orders service.\nAcceptance Criteria:\n1. The API response creates no rows and has a `total` field.\n', { config: { repos: [] }, noScout: true });
  assert.match(b.criteria[0].check!.command!, /--method GET /);
  assert.ok(b.assumptions.some((a) => /AC1: method GET \(the only method the ticket names\)/.test(a)), b.assumptions.join(' | '));

  const two = buildBrief('Title: Orders\nDescription:\nThe service has a GET and a POST handler.\nAcceptance Criteria:\n1. The API response has a `total` field.\n', { config: { repos: [] }, noScout: true });
  const q = two.questionDetails.find((x) => x.topic === 'method');
  assert.ok(q, 'a question about the method');
  assert.deepEqual(q!.options, ['GET', 'POST']);
  assert.equal(q!.blocking, false, 'the work goes on with the recommended option');
  const answered = answerQuestion(two, q!.n, 'B', { config: { repos: [] }, noScout: true }).brief;
  assert.match(answered.criteria[0].check!.command!, /--method POST /);
  assert.ok(answered.criteriaMeta.AC1.why?.some((w) => /method POST: your answer to Q/.test(w)), answered.criteriaMeta.AC1.why?.join(' | '));
  assert.ok(!answered.questionDetails.some((x) => x.topic === 'method'));
});

test('an endpoint named in one criterion is the endpoint of the criteria after it; several endpoints and nothing to pick one asks', () => {
  const b = buildBrief('Title: Order summary\nAcceptance Criteria:\n1. GET /api/orders/summary returns `total` and `count`.\n2. It answers 400 when `from` is after `to`.\n3. The response is cached for 60 seconds.\n', { config: { repos: [] }, noScout: true });
  assert.match(b.criteria[1].check!.command!, /--method GET --path \/api\/orders\/summary --expect-status 400/);
  assert.ok(b.criteriaMeta.AC2.why?.some((w) => /from another criterion of the ticket/.test(w)), b.criteriaMeta.AC2.why?.join(' | '));
  assert.ok(!b.questionDetails.some((x) => x.topic === 'route'), 'one endpoint: nothing to ask');

  const two = buildBrief('Title: Orders\nAcceptance Criteria:\n1. GET /api/orders returns the list.\n2. POST /api/orders stores the order.\n3. It answers 401 without a token.\n', { config: { repos: [] }, noScout: true });
  const q = two.questionDetails.find((x) => x.topic === 'route' && x.criterionId === 'AC3');
  assert.ok(q, 'AC3 could be either endpoint');
  assert.deepEqual(q!.options, ['POST /api/orders', 'GET /api/orders'], 'the nearest earlier criterion first');
  assert.equal(q!.recommended, 0);
  const a = answerQuestion(two, q!.n, 'GET /api/orders', { config: { repos: [] }, noScout: true }).brief;
  assert.match(a.criteria[2].check!.command!, /--method GET --path \/api\/orders --expect-status 401/);
  // a criterion whose wording picks one is not asked about
  const picked = buildBrief('Title: Orders\nAcceptance Criteria:\n1. GET /api/orders returns the list.\n2. POST /api/orders stores the order.\n3. Creating an order without a name answers 400.\n', { config: { repos: [] }, noScout: true });
  assert.match(picked.criteria[2].check!.command!, /--method POST --path \/api\/orders --expect-status 400/);
  assert.ok(!picked.questionDetails.some((x) => x.topic === 'route'));
});

// ---------------------------------------------------------------------------
// Which repository
// ---------------------------------------------------------------------------

test('route definitions: a registration is told from a call, in the common frameworks', () => {
  const defs = (text: string, rel = 'src/routes/orders.js') => routeDefinitions(text, rel).map((d) => `${d.verb} ${d.path}${d.mount ? ' (mount)' : ''}`);
  assert.deepEqual(defs("router.get('/orders/summary', auth, handler);\napp.use('/api/orders', ordersRouter);"), ['get /orders/summary', 'any /api/orders (mount)']);
  assert.deepEqual(defs('axios.get("/api/orders/summary");\nthis.http.get(`/api/orders/summary`);\nfetch("/api/orders/summary");\napi.get("/api/orders/summary")', 'src/api.ts'), [], 'calls are never definitions');
  assert.deepEqual(defs("@Controller('orders')\nexport class OrdersController {\n  @Get('summary')\n  summary() {}\n}", 'src/orders/orders.controller.ts'), ['any orders (mount)', 'get summary']);
  assert.deepEqual(defs('[Route("api/orders")]\npublic class OrdersController {\n  [HttpGet("summary")]\n  public IActionResult Summary() {}\n}', 'Controllers/OrdersController.cs'), ['any api/orders (mount)', 'any api/orders', 'get summary']);
  assert.deepEqual(defs('@app.get("/api/orders/summary")\ndef summary(): ...', 'app/main.py'), ['get /api/orders/summary']);
  assert.deepEqual(defs('app.MapGet("/api/orders/summary", () => Results.Ok());', 'Program.cs'), ['get /api/orders/summary']);
  assert.deepEqual(defs('export default function handler(req, res) {}', 'pages/api/orders/summary.ts'), ['any /api/orders/summary']);
  assert.deepEqual(defs("request(app).get('/api/orders/summary').expect(200)", 'test/orders.test.js'), [], 'a test file defines nothing');

  const route = { method: 'GET', path: '/api/orders/summary' };
  assert.deepEqual(matchRouteDef({ verb: 'get', path: '/api/orders/summary', mount: false }, route), { how: 'full' });
  assert.deepEqual(matchRouteDef({ verb: 'get', path: '/orders/summary', mount: false }, route), { how: 'full' }, 'only /api is left for the mount');
  assert.deepEqual(matchRouteDef({ verb: 'get', path: '/summary', mount: false }, route), { how: 'suffix', needs: 'order' });
  assert.equal(matchRouteDef({ verb: 'post', path: '/summary', mount: false }, route), null, 'another method');
  assert.equal(matchRouteDef({ verb: 'get', path: '/totals', mount: false }, route), null);
  assert.deepEqual(matchRouteDef({ verb: 'get', path: '/:id', mount: false }, { method: 'GET', path: '/api/orders/:orderId' }), { how: 'suffix', needs: 'order' });
  assert.equal(matchRouteDef({ verb: 'any', path: '/api/orders', mount: true }, route), null, 'a mount carries the start of a path, never its end');

  assert.ok(definesTable('CREATE TABLE dbo.stock_levels (id int)', 'db/migrations/001.sql', 'stock_levels'));
  assert.ok(definesTable("@Entity('stock_levels')\nexport class StockLevel {}", 'src/stock.entity.ts', 'stock_levels'));
  assert.ok(!definesTable('select * from stock_levels', 'src/report.ts', 'stock_levels'));
});

test('the laptop case: a criterion about an endpoint goes to the server that defines it, with the server\'s runner', () => {
  const client = repo('web-client', CLIENT('/api/orders/summary'));
  const server = repo('api-server', {
    'package.json': JSON.stringify({ name: 'api-server', scripts: { test: 'nyc mocha' } }),
    'src/routes.js': "const router = require('express').Router();\nrouter.get('/api/orders/summary', handler);\nmodule.exports = router;\n",
    'test/orders.test.js': "describe('orders', () => {\n  it('GET /api/orders/summary returns totals', () => request(app).get('/api/orders/summary').expect(200));\n});\n",
  });
  // the client is listed first and matches more terms: that is what sent the criterion there before
  const b = buildBrief('Title: Order summary\nAcceptance Criteria:\n1. GET /api/orders/summary returns the OrderSummary totals.\n2. The dashboard page shows the totals from /api/orders/summary.\n', { config: cfg(client, server) });
  assert.deepEqual(b.repoMap.byCriterion.AC1, [repoIdFor(server)]);
  assert.ok(b.criteriaMeta.AC1.why?.some((w) => /repository api-server: it defines route \/orders\/summary in src\/routes\.js/.test(w)), b.criteriaMeta.AC1.why?.join(' | '));
  // a screen criterion goes to the code that shows it
  assert.equal(b.criteria[1].kind, 'ui-artifact');
  assert.deepEqual(b.repoMap.byCriterion.AC2, [repoIdFor(client)]);
  assert.ok(!b.questionDetails.some((q) => q.topic === 'repo'), 'nothing to ask: the code says where each goes');
  const out = renderBrief(b, []);
  assert.match(out, /why: .*method GET: named in the criterion.*repository api-server: it defines route/);
  assert.match(out, /tests: test\/orders\.test\.js already names it\. To prove AC1 with a test in the repository's own runner instead of a live request: harness correct AC1 --kind unit .*--existing-test test\/orders\.test\.js --test-name/);
  // the unit form of the same criterion runs with the server's runner, read from its script
  const info = repoInfos(cfg(client, server)).find((r) => r.name === 'api-server')!;
  assert.equal(info.testRunner, 'mocha');
  assert.match(info.testRunnerWhy!, /the test script "nyc mocha"/);
  const unit = correctCriterion(b, 'AC1', { kind: 'unit' }, 'the team tests endpoints with supertest in mocha', { config: cfg(client, server) });
  assert.equal(unit.criteria[0].check!.command, 'npm test -- --grep "<test name>"');
  assert.match(unit.criteria[0].check!.description, /in api-server/);
});

test('a router file that holds only the end of the path (mounted elsewhere) is still the definer', () => {
  const client = repo('web-client', CLIENT('/api/orders/summary'));
  const server = repo('api-server', {
    'package.json': JSON.stringify({ name: 'api-server', scripts: { test: 'mocha' } }),
    'src/app.js': "const app = require('express')();\napp.use('/api/orders', require('./routes/orders'));\n",
    'src/routes/orders.js': "const router = require('express').Router();\nrouter.get('/summary', summary);\nrouter.get('/:id', one);\nmodule.exports = router;\n",
  });
  const b = buildBrief('Title: Order summary\nAcceptance Criteria:\n1. GET /api/orders/summary returns the totals.\n', { config: cfg(client, server) });
  assert.deepEqual(b.repoMap.byCriterion.AC1, [repoIdFor(server)]);
  assert.deepEqual(b.scout?.defines?.AC1?.[repoIdFor(server)], { term: '/orders/summary', kind: 'route', file: 'src/routes/orders.js', how: 'suffix', method: 'GET' });
  // without a mount and without a telling file name, the end of a path alone proves nothing
  const other = repo('billing', { 'package.json': '{"name":"billing"}', 'src/misc.js': "router.get('/summary', x);\n" });
  const b2 = buildBrief('Title: Order summary\nAcceptance Criteria:\n1. GET /api/orders/summary returns the totals.\n', { config: cfg(other) });
  assert.equal(b2.scout?.defines?.AC1?.[repoIdFor(other)], undefined);
});

test('several repositories and nothing to tell them apart: one question for the group, the answer places every criterion of it', () => {
  const a = repo('reports-web', { 'package.json': '{"name":"reports-web","scripts":{"test":"jest"}}', 'src/a.ts': 'fetch("/api/reports/daily"); fetch("/api/reports/weekly");\n' });
  const c = repo('admin-web', { 'package.json': '{"name":"admin-web","scripts":{"test":"vitest run"}}', 'src/b.ts': 'fetch("/api/reports/daily"); fetch("/api/reports/weekly");\n' });
  const ticket = 'Title: Reports\nAcceptance Criteria:\n1. GET /api/reports/daily returns one row per day.\n2. GET /api/reports/weekly returns one row per week.\n';
  const b = buildBrief(ticket, { config: cfg(a, c) });
  const qs = b.questionDetails.filter((q) => q.topic === 'repo');
  assert.equal(qs.length, 1, 'one question for both criteria');
  assert.match(qs[0].text, /AC1, AC2 in reports-web and admin-web/);
  assert.deepEqual(qs[0].options, ['reports-web', 'admin-web', 'All of them: each needs a change and a test']);
  assert.equal(qs[0].blocking, false);
  assert.deepEqual(b.repoMap.byCriterion.AC1, [repoIdFor(a)], 'until answered, the best ranked');
  const one = answerQuestion(b, qs[0].n, 'B', { config: cfg(a, c) }).brief;
  assert.deepEqual(one.repoMap.byCriterion.AC1, [repoIdFor(c)]);
  assert.deepEqual(one.repoMap.byCriterion.AC2, [repoIdFor(c)], 'the answer holds for the whole group');
  assert.equal(one.criteriaMeta.AC2.repoHow, 'given');
  const all = answerQuestion(b, qs[0].n, 'C', { config: cfg(a, c) }).brief;
  assert.deepEqual(all.repoMap.byCriterion.AC1, [repoIdFor(a), repoIdFor(c)]);
});

test('a criterion in two repositories shows the test command of each', () => {
  const a = repo('orders-api', { 'package.json': '{"name":"orders-api","scripts":{"test":"mocha"}}' });
  const c = repo('pricing-lib', { 'package.json': '{"name":"pricing-lib","scripts":{"test":"vitest run"}}' });
  const b = buildBrief('Title: Rounding\nAcceptance Criteria:\n1. In orders-api and pricing-lib the round function rounds half up.\n', { config: cfg(a, c), noScout: true });
  assert.deepEqual(b.criteriaMeta.AC1.runs, [
    { repo: 'orders-api', command: 'npm test -- --grep "<test name>"' },
    { repo: 'pricing-lib', command: 'npm test -- -t "<test name>"' },
  ]);
  assert.match(renderBrief(b, []), /run in orders-api: npm test -- --grep "<test name>"\n\s+run in pricing-lib: npm test -- -t "<test name>"/);
});

test('the stored search: reused on a rebuild, run again by a re-intake that knows a new repository, and when an older version wrote it', () => {
  const client = repo('web-client', CLIENT('/api/orders/summary'));
  const server = repo('api-server', { 'package.json': '{"name":"api-server","scripts":{"test":"mocha"}}', 'src/routes.js': "router.get('/api/orders/summary', h);\n" });
  const ticket = 'Title: Order summary\nAcceptance Criteria:\n1. GET /api/orders/summary returns the totals.\n';
  // first intake: only the client is known
  const first = buildBrief(ticket, { config: cfg(client) });
  saveBrief(first);
  assert.deepEqual(first.repoMap.byCriterion.AC1, [repoIdFor(client)]);
  // a rebuild keeps the stored search even though the workspace grew
  assert.deepEqual(reassemble(first, { config: cfg(client, server) }).repoMap.byCriterion.AC1, [repoIdFor(client)]);
  // a re-intake of the same ticket searches the repository the stored search never saw
  const again = buildBrief(ticket, { config: cfg(client, server) });
  assert.deepEqual(again.repoMap.byCriterion.AC1, [repoIdFor(server)]);
  // a search stored before 0.15 has no version and no definitions: any rebuild runs it again
  const old = { ...again, scout: { ...again.scout!, v: undefined, defines: undefined, byCriterion: { AC1: [repoIdFor(client), repoIdFor(server)] } } };
  const rebuilt = reassemble(old as never, { config: cfg(client, server) });
  assert.equal(rebuilt.scout?.v, 3);
  assert.deepEqual(rebuilt.repoMap.byCriterion.AC1, [repoIdFor(server)]);
});

// ---------------------------------------------------------------------------
// Test runner
// ---------------------------------------------------------------------------

test('the test runner is read from the last command of the script, then the config files, then the dependencies', () => {
  const none = () => false;
  const d = (scripts: Record<string, string>, files: string[] = [], extra: Record<string, unknown> = {}) => {
    const r = detectTestRunner({ scripts, ...extra }, (rel) => files.includes(rel));
    return `${r.runner}/${r.from}${r.notLast ? '/not-last' : ''}`;
  };
  assert.equal(d({ test: 'mocha' }), 'mocha/script');
  assert.equal(d({ test: 'nyc --reporter=lcov mocha --exit' }), 'mocha/script');
  assert.equal(d({ test: 'cross-env NODE_ENV=test jest --runInBand' }), 'jest/script');
  assert.equal(d({ test: 'npm run lint && mocha "test/**/*.spec.js"' }), 'mocha/script');
  assert.equal(d({ test: 'mocha && eslint .' }), 'mocha/script/not-last');
  assert.equal(d({ test: 'npm run test:unit', 'test:unit': 'vitest run' }), 'vitest/script');
  assert.equal(d({ test: 'yarn test:unit', 'test:unit': 'c8 node --test test/' }), 'node/script');
  assert.equal(d({ test: 'node node_modules/mocha/bin/mocha.js' }), 'mocha/script');
  assert.equal(d({ test: 'react-scripts test' }), 'jest/script');
  assert.equal(d({ test: 'eslint test/mocha' }), 'unknown/none', 'a folder named after a runner is not the runner');
  assert.equal(d({ test: 'node scripts/test.js' }, ['.mocharc.json']), 'mocha/config');
  assert.equal(d({ test: 'node scripts/test.js' }, ['jest.config.js', 'playwright.config.ts']), 'jest/config', 'the unit runner, not the end-to-end one');
  assert.equal(d({ test: 'make test' }, [], { jest: { testEnvironment: 'node' } }), 'jest/config');
  assert.equal(d({ test: 'make test' }, [], { devDependencies: { mocha: '^10', chai: '^4' } }), 'mocha/dependency');
  assert.equal(d({ test: 'make test' }, [], { devDependencies: { mocha: '^10', jest: '^29' } }), 'unknown/none', 'two runners installed: no guess');
  assert.equal(d({}), 'unknown/none');
  assert.match(detectTestRunner({ scripts: { test: 'node scripts/test.js' } }, none).why, /names no known test runner/);
  // the brief's command follows it
  const r = repo('legacy-api', { 'package.json': JSON.stringify({ name: 'legacy-api', scripts: { test: 'node scripts/run-tests.js' } }), '.mocharc.json': '{}' });
  const info = repoInfos(cfg(r))[0];
  assert.equal(info.testRunner, 'mocha');
  assert.equal(info.testRunnerWhy, '.mocharc.json');
});

// ---------------------------------------------------------------------------
// Correcting one check
// ---------------------------------------------------------------------------

test('harness correct: sets one criterion right, keeps the reason, survives a re-intake, and can be cleared', async () => {
  const server = repo('api-server', { 'package.json': JSON.stringify({ name: 'api-server', scripts: { test: 'mocha' } }), 'src/x.js': '1\n' });
  const client = repo('web-client', { 'package.json': JSON.stringify({ name: 'web-client', scripts: { test: 'jest' } }), 'src/y.js': '1\n' });
  const file = path.join(h.root, 'corr.txt');
  fs.writeFileSync(file, 'Title: Order export\nAcceptance Criteria:\n1. Submitting the export form adds a row and the export endpoint answers with the file.\n');
  const prev = process.cwd();
  process.chdir(client);
  try {
    const first = await capture(() => intakeMain(['--from', file, '--json']));
    assert.equal(first.code, 0, first.stderr);
    const id = JSON.parse(first.stdout).id as string;
    assert.match(loadBrief(id)!.criteria[0].check!.command!, /--method POST /);

    const bad = await capture(() => correctMain(['AC1', '--task', id, '--method', 'GET']));
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /needs --reason/);
    assert.equal((await capture(() => correctMain(['AC9', '--task', id, '--method', 'GET', '--reason', 'x']))).code, 2);
    assert.equal((await capture(() => correctMain(['AC1', '--task', id, '--method', 'FETCH', '--reason', 'x']))).code, 2);
    assert.equal((await capture(() => correctMain(['AC1', '--task', id, '--status', '99', '--reason', 'x']))).code, 2);
    assert.equal((await capture(() => correctMain(['AC1', '--task', id, '--reason', 'x']))).code, 2, 'nothing to set');

    const ok = await capture(() => correctMain(['AC1', '--task', id, '--method', 'GET', '--path', '/api/orders/export', '--status', '200', '--repo', server, '--reason', 'the ticket describes the download, a read']));
    assert.equal(ok.code, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /Corrected AC1: repository api-server, method GET, route \/api\/orders\/export, status 200\..*harness gate prove-red/);
    assert.match(ok.stdout, /corrected: repository api-server, method GET, route \/api\/orders\/export, status 200 \(the ticket describes the download, a read\)/);
    let b = loadBrief(id)!;
    assert.match(b.criteria[0].check!.command!, /--method GET --path \/api\/orders\/export --expect-status 200/);
    assert.deepEqual(b.repoMap.byCriterion.AC1, [repoIdFor(server)]);
    assert.ok(b.assumptions.some((a) => /AC1: check corrected by hand: .*the ticket describes the download/.test(a)), 'the write-up lists it with the assumptions');
    assert.ok(b.criteriaMeta.AC1.why?.some((w) => /method GET: corrected \(the ticket describes/.test(w)));

    // a re-intake of the same ticket keeps the correction
    await capture(() => intakeMain(['--from', file, '--json']));
    b = loadBrief(id)!;
    assert.match(b.criteria[0].check!.command!, /--method GET --path \/api\/orders\/export/);
    assert.equal(b.corrections?.length, 1);

    const cleared = await capture(() => correctMain(['AC1', '--task', id, '--clear']));
    assert.equal(cleared.code, 0, cleared.stderr);
    assert.match(loadBrief(id)!.criteria[0].check!.command!, /--method POST /);
    assert.equal((await capture(() => correctMain(['AC1', '--task', id, '--clear']))).code, 1, 'nothing left to clear');
  } finally {
    process.chdir(prev);
  }
});

test('harness correct --existing-test: only a test that was in the base commit, unchanged, with that name', async () => {
  const server = repo('api-server', {
    'package.json': JSON.stringify({ name: 'api-server', scripts: { test: 'node --test' } }),
    'src/sum.js': 'exports.sum = (a, b) => a + b;\n',
    'test/sum.test.js': "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { sum } = require('../src/sum');\ntest('sum adds two numbers', () => assert.equal(sum(2, 3), 5));\n",
  });
  const file = path.join(h.root, 'exist.txt');
  fs.writeFileSync(file, 'Title: Sum\nAcceptance Criteria:\n1. The sum function adds two numbers.\n');
  const prev = process.cwd();
  process.chdir(server);
  try {
    const first = await capture(() => intakeMain(['--from', file, '--json']));
    const id = JSON.parse(first.stdout).id as string;
    const run = (...args: string[]) => capture(() => correctMain(['AC1', '--task', id, ...args, '--reason', 'the behaviour exists and this test pins it']));

    assert.match((await run('--existing-test', 'test/sum.test.js')).stderr, /needs --test-name/);
    assert.match((await run('--existing-test', 'test/nope.test.js', '--test-name', 'sum adds')).stderr, /is not a file/);
    assert.match((await run('--existing-test', 'src/sum.js', '--test-name', 'sum adds')).stderr, /does not look like a test file/);
    assert.match((await run('--existing-test', 'test/sum.test.js', '--test-name', 'multiplies')).stderr, /does not contain a test named "multiplies"/);
    assert.match((await run('--existing-test', 'test/sum.test.js', '--test-name', 'sum adds', '--keeps-passing')).stderr, /give one of/);
    // a test written during the ticket is not an existing test
    put(server, 'test/new.test.js', "const { test } = require('node:test');\ntest('sum is new', () => {});\n");
    assert.match((await run('--existing-test', 'test/new.test.js', '--test-name', 'sum is new')).stderr, /is not in the base commit/);
    // nor one that was changed since
    put(server, 'test/sum.test.js', fs.readFileSync(path.join(server, 'test/sum.test.js'), 'utf8') + '// touched\n');
    assert.match((await run('--existing-test', 'test/sum.test.js', '--test-name', 'sum adds')).stderr, /changed since the base commit/);
    fs.rmSync(path.join(server, 'test/new.test.js'));
    require('node:child_process').execFileSync('git', ['-C', server, 'checkout', '--', 'test/sum.test.js']);

    const ok = await run('--existing-test', 'test/sum.test.js', '--test-name', 'sum adds two numbers');
    assert.equal(ok.code, 0, ok.stderr + ok.stdout);
    const c = loadBrief(id)!.criteria[0];
    assert.deepEqual(c.check!.existingTest, { file: 'test/sum.test.js', name: 'sum adds two numbers' });
    assert.equal(c.check!.greenAtBase, true);
    assert.equal(c.check!.redFirst, false);
    assert.match(c.check!.description, /Existing test "sum adds two numbers" in test\/sum\.test\.js in api-server already proves it/);
    assert.equal(loadBrief(id)!.lint.length, 0);

    // "already true": the criterion's own test must pass before and after
    const kp = await capture(() => correctMain(['AC1', '--task', id, '--keeps-passing', '--reason', 'it already adds']));
    assert.equal(kp.code, 0, kp.stderr);
    const c2 = loadBrief(id)!.criteria[0];
    assert.equal(c2.check!.existingTest, undefined, 'the later correction stands');
    assert.equal(c2.check!.greenAtBase, true);
    assert.match(c2.check!.greenAtBaseReason!, /already true before the change \(.*it already adds/);
  } finally {
    process.chdir(prev);
  }
  void commitAll;
  void saveBrief;
});

test('a linked test that names none of the criterion\'s routes is accepted as a weak link, and the brief says so', async () => {
  const server = repo('api-server', {
    'package.json': JSON.stringify({ name: 'api-server', scripts: { test: 'node --test' } }),
    'src/routes.js': "router.get('/api/orders/summary', h);\n",
    'test/misc.test.js': "const { test } = require('node:test');\ntest('totals are summed', () => {});\n",
    'test/orders.test.js': "const { test } = require('node:test');\ntest('summary returns totals', () => request(app).get('/api/orders/summary'));\n",
  });
  const file = path.join(h.root, 'weak.txt');
  fs.writeFileSync(file, 'Title: Summary\nAcceptance Criteria:\n1. GET /api/orders/summary returns the totals.\n');
  const prev = process.cwd();
  process.chdir(server);
  try {
    const id = JSON.parse((await capture(() => intakeMain(['--from', file, '--json']))).stdout).id as string;
    const weak = await capture(() => correctMain(['AC1', '--task', id, '--existing-test', 'test/misc.test.js', '--test-name', 'totals are summed', '--reason', 'it sums the same totals']));
    assert.equal(weak.code, 0, weak.stderr);
    assert.match(weak.stderr, /names none of "summary" from AC1; the link is recorded as weak/);
    assert.match(loadBrief(id)!.criteria[0].check!.description, /weak link: the file names none of the routes or tables/);
    const strong = await capture(() => correctMain(['AC1', '--task', id, '--existing-test', 'test/orders.test.js', '--test-name', 'summary returns totals', '--reason', 'it calls the endpoint']));
    assert.equal(strong.code, 0, strong.stderr);
    assert.equal(strong.stderr, '');
    assert.equal(loadBrief(id)!.criteria[0].check!.existingTest?.weak, undefined);
  } finally {
    process.chdir(prev);
  }
});

// ---------------------------------------------------------------------------
// The 0.15 correctness review (findings C1 to C13): each case was run by the reviewer and was wrong
// ---------------------------------------------------------------------------

const brief = (ticket: string) => buildBrief(ticket, { config: { repos: [] }, noScout: true });

test('review C1: a button label or a heading in capitals is not the ticket\'s method', () => {
  const b = brief('Title: Orders\nAcceptance Criteria:\n1. /api/orders returns the list of open orders.\n2. The DELETE button is hidden for users without the admin role.\n');
  assert.match(b.criteria[0].check!.command!, /--method GET --path \/api\/orders --expect-status 200/);
  const s = brief('Title: Signup\nDescription:\nThe GET STARTED button opens the form.\nAcceptance Criteria:\n1. Submitting the form to /api/signup creates the account and returns 201.\n');
  assert.match(s.criteria[0].check!.command!, /--method POST --path \/api\/signup --expect-status 201/);
});

test('review C3: a status written bare beside the criterion\'s own route is the expected status', () => {
  const cmd = (text: string) => checkFor('AC1', text, 'api', extractFacts(text), undefined).check!.command!;
  assert.match(cmd('POST /api/orders -> 400 for an empty body'), /--method POST --path \/api\/orders --expect-status 400/);
  assert.match(cmd('DELETE /api/orders/:id: 404 when the order does not exist'), /--method DELETE --path \/api\/orders\/:id --expect-status 404/);
  assert.match(cmd('[GET] /api/orders - 401 without a token'), /--method GET --path \/api\/orders --expect-status 401/);
  assert.match(cmd('GET /api/orders returns the 50 newest orders'), /--expect-status 200/, 'a count is not a status');
});

test('review C5, C6: how the request was made decides the method; replacing is PUT, changing a part is PATCH', () => {
  const m = (text: string) => methodFor(text, extractFacts(text).trigger).method;
  assert.equal(m('An order added through /api/orders returns 201'), 'POST');
  assert.equal(m('/api/orders posted with an empty body returns 400'), 'POST');
  assert.equal(m('The orders added by the user are returned'), 'GET');
  assert.equal(m('Replacing the profile without an email returns 400'), 'PUT');
  assert.equal(m('Changing the email keeps the other fields'), 'PATCH');
  const b = brief('Title: Profile\nDescription:\nPUT /api/profile replaces the profile; PATCH /api/profile changes single fields.\nAcceptance Criteria:\n1. Replacing the profile without an email returns 400.\n2. Changing only the phone number keeps the email and returns 200.\n');
  assert.match(b.criteria[0].check!.command!, /--method PUT --path \/api\/profile --expect-status 400/);
  assert.match(b.criteria[1].check!.command!, /--method PATCH --path \/api\/profile --expect-status 200/);
});

test('review C7: a criterion with its own route keeps it, parameters and all; a bare pattern is only a mention', () => {
  const b = brief('Title: Cart\nDescription:\nGET /api/cart returns the cart.\nAcceptance Criteria:\n1. Removing an item through /api/cart/items/:id returns 204.\n2. The total is recalculated and the call returns 200.\n');
  assert.match(b.criteria[0].check!.command!, /--method DELETE --path \/api\/cart\/items\/:id --expect-status 204/);
  assert.match(b.criteria[1].check!.command!, /--method GET --path \/api\/cart --expect-status 200/);
});

test('review C13: Jira monospace braces and a pattern\'s name are not part of a route', () => {
  assert.deepEqual(extractFacts('The export is at {{GET /api/orders/export}} and returns a file').routes, [{ method: 'GET', path: '/api/orders/export' }]);
  assert.deepEqual(extractFacts('GET /api/orders/{id} returns the order').routes, [{ method: 'GET', path: '/api/orders/{id}' }]);
  assert.deepEqual(extractFacts('POST/Redirect/GET is used after the form is saved').routes, []);
});

test('review C2: the mount may be in another file and share no word with the route; a client\'s test never wins a criterion about an answer', () => {
  const client = repo('web-client', {
    ...CLIENT('/api/orders/summary'),
    'src/api/orders.test.ts': "it('loads the summary', () => fetch('/api/orders/summary'));\n",
  });
  const server = repo('api-server', {
    'package.json': JSON.stringify({ name: 'api-server', scripts: { test: 'mocha' } }),
    'src/app.js': "const app = require('express')();\napp.use('/api/orders', require('./routes/reports'));\n",
    'src/routes/reports.js': "const router = require('express').Router();\nrouter.get('/summary', totals);\nmodule.exports = router;\n",
  });
  const b = buildBrief('Title: Order summary\nAcceptance Criteria:\n1. GET /api/orders/summary returns the totals.\n', { config: cfg(client, server) });
  assert.deepEqual(b.repoMap.byCriterion.AC1, [repoIdFor(server)]);
  assert.equal(b.scout?.defines?.AC1?.[repoIdFor(server)]?.file, 'src/routes/reports.js');
  // two repositories that only call the route, one with a test that names it: a question, never a silent pick
  const other = repo('admin-web', { 'package.json': '{"name":"admin-web","scripts":{"test":"jest"}}', 'src/x.ts': 'fetch("/api/orders/summary");\n' });
  const b2 = buildBrief('Title: Order summary\nAcceptance Criteria:\n1. GET /api/orders/summary returns the totals.\n', { config: cfg(client, other) });
  assert.ok(b2.questionDetails.some((q) => q.topic === 'repo'), 'asked');
  assert.ok(!b2.criteriaMeta.AC1.why?.some((w) => /its tests already name it/.test(w)));
});

test('review C9: more shapes of a definition: bracketed T-SQL, EF Core, Flask and FastAPI prefixes, an ASP.NET action route, MapGroup', () => {
  assert.ok(definesTable('CREATE TABLE [dbo].[stock_levels] (\n  [id] INT NOT NULL\n)', 'db/001.sql', 'stock_levels'));
  assert.ok(definesTable('migrationBuilder.CreateTable(\n    name: "stock_levels",\n    columns: table => new { }', 'Migrations/001_Init.cs', 'stock_levels'));
  assert.ok(definesTable('modelBuilder.Entity<StockLevel>().ToTable("stock_levels");', 'Data/AppDb.cs', 'stock_levels'));
  assert.ok(!definesTable('SELECT * FROM [dbo].[stock_levels]', 'src/q.sql', 'stock_levels'));
  const defs = (text: string, rel: string) => routeDefinitions(text, rel).map((d) => `${d.verb} ${d.path}${d.mount ? ' (mount)' : ''}`);
  assert.deepEqual(defs("bp = Blueprint('orders', __name__, url_prefix='/api/orders')\n@bp.get('/summary')\ndef summary(): ...", 'app/orders.py'), ['get /summary', 'any /api/orders (mount)']);
  assert.deepEqual(defs('router = APIRouter(prefix="/api/orders")\n@router.get("/summary")\ndef summary(): ...', 'app/routers/reports.py'), ['get /summary', 'any /api/orders (mount)']);
  assert.deepEqual(defs('var orders = app.MapGroup("/api/orders");\norders.MapGet("/summary", () => Results.Ok());', 'Program.cs'), ['any /api/orders (mount)', 'get /summary']);
  const action = routeDefinitions('[Route("api/orders")]\npublic class ReportsController {\n  [HttpGet]\n  [Route("summary")]\n  public IActionResult Summary() {}\n}', 'Controllers/ReportsController.cs');
  assert.ok(action.some((d) => !d.mount && d.path === 'summary'), 'the action route is the end of the path');
  assert.ok(action.some((d) => d.mount && d.path === 'api/orders'));
  assert.ok(isTestName('src/OrdersTests.cs') && isTestName('src/OrderTest.java') && !isTestName('src/Contest.cs') && !isTestName('src/Attest.cs'));
});

test('review C11: an answer that names none of the options is refused, so the question is not closed for nothing', () => {
  const a = repo('reports-web', { 'package.json': '{"name":"reports-web"}', 'src/a.ts': 'fetch("/api/reports/daily");\n' });
  const c = repo('admin-web', { 'package.json': '{"name":"admin-web"}', 'src/b.ts': 'fetch("/api/reports/daily");\n' });
  const b = buildBrief('Title: Reports\nAcceptance Criteria:\n1. GET /api/reports/daily returns one row per day.\n', { config: cfg(a, c) });
  const q = b.questionDetails.find((x) => x.topic === 'repo')!;
  assert.throws(() => answerQuestion(b, q.n, 'the server', { config: cfg(a, c) }), /offers A\) reports-web {2}B\) admin-web {2}C\) All of them.*answer with one of the letters/);
  assert.deepEqual(answerQuestion(b, q.n, 'admin-web', { config: cfg(a, c) }).brief.repoMap.byCriterion.AC1, [repoIdFor(c)]);
  assert.deepEqual(answerQuestion(b, q.n, 'put it in admin-web please', { config: cfg(a, c) }).brief.repoMap.byCriterion.AC1, [repoIdFor(c)]);
  assert.equal(answerQuestion(b, q.n, 'both', { config: cfg(a, c) }).brief.repoMap.byCriterion.AC1.length, 2);
});

test('review C12: a method or a status alone on a criterion with no route is refused; a status is three digits', async () => {
  const server = repo('api-server', { 'package.json': '{"name":"api-server","scripts":{"test":"mocha"}}' });
  const file = path.join(h.root, 'noroute.txt');
  fs.writeFileSync(file, 'Title: Totals\nAcceptance Criteria:\n1. The totals are rounded to two decimals.\n');
  const prev = process.cwd();
  process.chdir(server);
  try {
    const id = JSON.parse((await capture(() => intakeMain(['--from', file, '--json']))).stdout).id as string;
    const noRoute = await capture(() => correctMain(['AC1', '--task', id, '--status', '200', '--reason', 'x']));
    assert.equal(noRoute.code, 2);
    assert.match(noRoute.stderr, /AC1 names no route.*add --path/);
    assert.equal((await capture(() => correctMain(['AC1', '--task', id, '--status', '0x1F4', '--path', '/api/totals', '--reason', 'x']))).code, 2);
    const ok = await capture(() => correctMain(['AC1', '--task', id, '--status', '200', '--method', 'GET', '--path', '/api/totals', '--reason', 'x']));
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(loadBrief(id)!.criteria[0].check!.command!, /--method GET --path \/api\/totals --expect-status 200/);
  } finally {
    process.chdir(prev);
  }
});
