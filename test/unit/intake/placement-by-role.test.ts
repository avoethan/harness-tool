/**
 * A criterion that names no repository, and whose details the code search cannot find (a screen sentence, a rule, a
 * route that is in no file yet), goes to the only repository of the right kind: a screen to the only client, an
 * answer or a table to the only server. What is left goes where the ticket's other criteria are. Invented examples.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { buildBrief } from '../../../src/intake/brief';
import { fitsHome, homeRepo, ownerSearch, placeByRole, serverOverCallers } from '../../../src/intake/place';
import { repoIdFor } from '../../../src/lib/config';
import { gitRepo, tempHome, type TempHome } from '../lifecycle/helpers';

let h: TempHome;
before(() => {
  h = tempHome('harness-placement-');
});
after(() => h.cleanup());

let n = 0;
function workspace(repos: Record<string, Record<string, string>>): { config: never; name: (b: ReturnType<typeof buildBrief>, id: string) => string[] } {
  const dir = path.join(h.workspace, `w${++n}`);
  const paths = Object.entries(repos).map(([name, files]) => gitRepo(path.join(dir, name), files));
  return {
    config: { repos: paths.map((p) => ({ id: repoIdFor(p), name: path.basename(p), path: p })) } as never,
    name: (b, id) => (b.repoMap.byCriterion[id] ?? []).map((r) => b.repoMap.repos[r]?.name ?? r),
  };
}

const SERVER = {
  'package.json': '{"name":"bakery-api","scripts":{"test":"mocha"}}',
  'src/app.js': "const app = require('express')();\napp.use('/api/loaves', require('./routes/loaves'));\n",
  'src/routes/loaves.js': "const router = require('express').Router();\nrouter.get('/', list);\nmodule.exports = router;\n",
  'migrations/001.sql': 'create table loaves (id int primary key, name text);\n',
};
const CLIENT = {
  'package.json': '{"name":"bakery-web","scripts":{"test":"jest"}}',
  'src/api.ts': "export const loaves = () => fetch('/api/loaves');\n",
  'src/pages/CounterPage.tsx': 'export const CounterPage = () => null;\n',
};
const LIBRARY = { 'package.json': '{"name":"bakery-units","scripts":{"test":"vitest run"}}', 'src/grams.ts': 'export const toGrams = (oz: number) => oz * 28.35;\n' };

test('a screen sentence goes to the only client, a route that is in no file yet to the only server, and the why line says it is assumed', () => {
  const w = workspace({ 'bakery-web': CLIENT, 'bakery-api': SERVER });
  const b = buildBrief(
    'Title: Pre-orders\n\nAcceptance Criteria:\n1. POST /api/preorders creates a pre-order and returns 201\n2. The counter page shows the number of open pre-orders\n3. The pre-order is stored in the preorders table with status `open`\n',
    { config: w.config },
  );
  assert.deepEqual(w.name(b, 'AC1'), ['bakery-api']);
  assert.deepEqual(w.name(b, 'AC2'), ['bakery-web']);
  assert.deepEqual(w.name(b, 'AC3'), ['bakery-api']);
  assert.equal(b.criteriaMeta.AC1.repoHow, 'role');
  assert.match(b.criteriaMeta.AC1.why!.join('; '), /repository bakery-api: assumed: the only repository that serves/);
  assert.match(b.criteriaMeta.AC2.why!.join('; '), /repository bakery-web: assumed: the only repository with screen code/);
  assert.equal(b.questionDetails.length, 0);
  assert.ok(!b.observations.some((o) => /names no repo/.test(o.text)));
});

test('two servers: an API criterion for a new route is not placed by a guess; the observation searches for the mount of the route', () => {
  const w = workspace({ 'bakery-api': SERVER, 'bakery-billing': { ...SERVER, 'package.json': '{"name":"bakery-billing","scripts":{"test":"mocha"}}', 'src/app.js': "const app = require('express')();\napp.use('/api/invoices', require('./routes/loaves'));\n" } });
  const b = buildBrief('Title: Refunds\n\nAcceptance Criteria:\n1. POST /api/refunds/:id/approve returns 204\n', { config: w.config });
  assert.deepEqual(w.name(b, 'AC1'), []);
  const obs = b.observations.find((o) => /names no repo/.test(o.text));
  assert.ok(obs?.command?.includes('git grep -n -F -e "/refunds"'), obs?.command);
});

test('a rule with no searchable term goes where the other criteria of the ticket are', () => {
  const w = workspace({ 'bakery-web': CLIENT, 'bakery-api': SERVER, 'bakery-units': LIBRARY });
  const b = buildBrief('Title: Loaf weights\n\nAcceptance Criteria:\n- GET /api/loaves returns `weightGrams` for every loaf\n- A loaf under 400 grams must be priced as small\n', { config: w.config });
  assert.deepEqual(w.name(b, 'AC1'), ['bakery-api']);
  assert.equal(b.criteria[1].kind, 'unit');
  assert.deepEqual(w.name(b, 'AC2'), ['bakery-api']);
  assert.equal(b.criteriaMeta.AC2.repoHow, 'inherited');
  assert.match(b.criteriaMeta.AC2.why!.join('; '), /assumed: the repository of the ticket's other criteria/);
});

test('a screen criterion never inherits a repository without screen code, and criteria in two repositories give no home', () => {
  assert.equal(homeRepo({ AC1: ['api'], AC2: [] }), 'api');
  assert.equal(homeRepo({ AC1: ['api'], AC2: ['web'], AC3: [] }), undefined);
  assert.equal(homeRepo({ AC1: ['api'] }), undefined, 'nothing is left to place');
  const roles = [
    { repoId: 'api', serves: true, screens: false },
    { repoId: 'web', serves: false, screens: true },
  ];
  assert.equal(fitsHome('ui-artifact', 'api', roles), false);
  assert.equal(fitsHome('api', 'web', roles), false);
  assert.equal(fitsHome('unit', 'web', roles), true);
  assert.equal(fitsHome('untestable', 'api', roles), false);
});

test('one repository of the right kind is needed: two clients or two servers place nothing', () => {
  const two = [
    { repoId: 'a', serves: true, screens: true },
    { repoId: 'b', serves: true, screens: false },
  ];
  assert.equal(placeByRole('api', two), undefined);
  assert.equal(placeByRole('ui-artifact', two)?.repo, 'a');
  assert.equal(placeByRole('unit', two), undefined);
  assert.equal(placeByRole('api', undefined), undefined);
});

test('an API criterion found only in code that calls its route goes to the server, never to the caller', () => {
  const roles = [
    { repoId: 'web', serves: false, screens: true },
    { repoId: 'api', serves: true, screens: false },
  ];
  assert.deepEqual(serverOverCallers('api', ['web', 'api'], {}, roles)?.repos, ['api']);
  assert.deepEqual(serverOverCallers('api', ['web'], {}, roles)?.repos, ['api']);
  assert.equal(serverOverCallers('ui-artifact', ['web'], {}, roles), undefined);
  assert.equal(serverOverCallers('api', ['web', 'api'], { api: {} }, roles), undefined, 'a repository that defines the route is placed by the definition');
  assert.deepEqual(serverOverCallers('api', ['web'], {}, [...roles, { repoId: 'api2', serves: true, screens: false }])?.repos, [], 'two servers: no guess, and never the caller');
});

test('the search command names the thing the sentence is about in the spellings code uses, never its first two words', () => {
  const none = { routes: [], tables: [], quoted: [], columns: [] };
  const page = ownerSearch('The account page shows the total spent', none);
  assert.equal(page.fixed, false);
  assert.match(page.pattern, /AccountPage/);
  assert.match(page.pattern, /account-page/);
  assert.match(page.pattern, /account_page/);
  assert.equal(ownerSearch('The helper is exported', { ...none, quoted: ['toGrams'] }).pattern, 'toGrams');
  assert.equal(ownerSearch('x', { ...none, routes: [{ path: '/api/refunds/:id/approve' }] }).pattern, '/refunds');
  const rule = ownerSearch('Users can still delete draft orders', none);
  assert.ok(!/Users can/.test(rule.pattern), rule.pattern);
});

test('several repositories name the details: a word of one repository\'s name in the sentence, or the only screen code, settles it without a question', () => {
  const w = workspace({
    'florist-web': { 'package.json': '{"name":"florist-web","dependencies":{"react":"18"}}', 'src/pages/Basket.tsx': 'export const Basket = () => <a href="/basket">basket</a>;\n' },
    'florist-api': { 'package.json': '{"name":"florist-api","scripts":{"test":"mocha"}}', 'src/server.js': "const app = require('express')();\napp.get('/api/bouquets', list);\nbus.publish('bouquet.sent', {});\nconst page = '/basket';\n" },
    'florist-mailer': { 'package.json': '{"name":"florist-mailer","scripts":{"test":"mocha"}}', 'src/consume.js': "bus.on('bouquet.sent', send);\n" },
  });
  const b = buildBrief('Title: Sent mail\n\nAcceptance Criteria:\n- The mailer consumes `bouquet.sent` and sends the "On its way" email\n- The /basket page shows the bouquets\n', { config: w.config });
  assert.deepEqual(w.name(b, 'AC1'), ['florist-mailer']);
  assert.match(JSON.stringify(b.criteriaMeta.AC1), /word of its name/);
  assert.deepEqual(w.name(b, 'AC2'), ['florist-web']);
  assert.equal(b.questionDetails.filter((q) => q.topic === 'repo').length, 0);
});

test('background work with no route goes to the only server; the rest of the ticket follows it', () => {
  const w = workspace({
    'pool-web': { 'package.json': '{"name":"pool-web","dependencies":{"react":"18"}}', 'src/pages/Lanes.tsx': 'export const Lanes = () => <div>lanes</div>;\n' },
    'pool-api': { 'package.json': '{"name":"pool-api","scripts":{"test":"mocha"}}', 'src/server.js': "const app = require('express')();\napp.get('/api/lanes', list);\n" },
  });
  const b = buildBrief('Title: Reminder\n\nAcceptance Criteria:\n- The nightly job sends one email per unpaid season ticket\n- A ticket reminded in the last 3 days is skipped\n', { config: w.config });
  assert.deepEqual(w.name(b, 'AC1'), ['pool-api']);
  assert.match(JSON.stringify(b.criteriaMeta.AC1), /background work/);
  assert.deepEqual(w.name(b, 'AC2'), ['pool-api']);
  assert.equal(placeByRole('unit', [{ repoId: 'a', serves: true, screens: false }, { repoId: 'b', serves: true, screens: false }], 'The nightly job runs')?.repo, undefined);
  assert.equal(placeByRole('unit', [{ repoId: 'a', serves: true, screens: false }, { repoId: 'b', serves: false, screens: true }], 'A stay of 3 hours earns 3 stamps'), undefined);
});
