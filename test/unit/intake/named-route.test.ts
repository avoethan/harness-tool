/**
 * A ticket that names its route in a sentence ("the existing order-history route additionally returns these fields
 * for each listed tab: ..."), with no slash, no method, and the fields as a screen shows them. The example is
 * invented; it has the shape of a real ticket that got three manual screenshot checks under 0.15.0.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { displayFields, extractFacts, fieldNameGuesses, classifyKind } from '../../../src/intake/classify';
import { buildBrief } from '../../../src/intake/brief';
import { repoIdFor } from '../../../src/lib/config';
import { gitRepo, tempHome, type TempHome } from '../lifecycle/helpers';

let h: TempHome;
before(() => {
  h = tempHome('harness-named-route-');
});
after(() => h.cleanup());

let n = 0;
function repo(name: string, files: Record<string, string>): string {
  const p = path.join(h.workspace, `w${++n}`, name);
  gitRepo(p, files);
  return p;
}
const cfg = (...paths: string[]) => ({ repos: paths.map((p) => ({ id: repoIdFor(p), name: path.basename(p), path: p })) }) as never;

const TICKET = `Title: Extra Order History fields

Acceptance Criteria:

The existing order-history route additionally returns these fields for each listed tab:
- Open, Shipped, Saved, and Returned tabs: Placed On, Last Viewed
- Open: Ship By
- Shipped tab: Rating, Delivered On

Description:

As a shopper I want to see the dates of the orders I placed, saved or returned.
`;

const SERVER = {
  'package.json': '{"name":"shop-api","scripts":{"test":"mocha"}}',
  'src/app.js': "const app = require('express')();\napp.use('/api/shop', require('./routes/history'));\n",
  'src/routes/history.js': "const router = require('express').Router();\nrouter.post('/order-history', list);\nmodule.exports = router;\n",
};
const CLIENT = {
  'package.json': '{"name":"shop-web","scripts":{"test":"jest"}}',
  'src/history.ts': "export const load = (tab) => fetch('/api/shop/order-history', { method: 'POST', body: JSON.stringify({ tab }) });\n",
  'src/tabs/OpenTab.tsx': 'export const OpenTab = () => null;\n',
};

test('a route named in a sentence by a code-like name is a route; a plain word is not', () => {
  assert.deepEqual(extractFacts('The existing order-history route returns the list').routes, [{ path: '/order-history', named: true }]);
  assert.deepEqual(extractFacts('The `orderHistory` endpoint answers 400 for an empty body').routes, [{ path: '/orderHistory', named: true }]);
  assert.deepEqual(extractFacts('the order_history API returns the totals').routes, [{ path: '/order_history', named: true }]);
  for (const t of ['The orders route returns the list', 'The new route is fast', 'Follow the happy-path flow of the wizard']) assert.deepEqual(extractFacts(t).routes, [], t);
  // a written path wins over the name
  assert.deepEqual(extractFacts('The order-history route (GET /api/shop/order-history) returns the list').routes, [{ method: 'GET', path: '/api/shop/order-history' }]);
  // a route that returns something is an API criterion even when it mentions tabs
  const text = 'The existing order-history route additionally returns these fields for each listed tab: Open tab: Placed On';
  assert.equal(classifyKind(text, extractFacts(text)).kind, 'api');
});

test('fields named as a screen shows them are read as such, with the names they may have in the code', () => {
  assert.deepEqual(displayFields('The route returns these fields for each listed tab: Open, Shipped tabs: Placed On, Last Viewed'), ['Placed On', 'Last Viewed']);
  assert.deepEqual(displayFields('The route returns these fields: Rating and Delivered On'), ['Rating', 'Delivered On']);
  assert.deepEqual(displayFields('The route returns the list: it is sorted by date'), [], 'a sentence after the colon is not a list of fields');
  assert.deepEqual(displayFields('Open tab: Placed On'), [], 'no word for fields');
  assert.deepEqual(fieldNameGuesses('Placed On'), ['placedOn', 'placed_on', 'PlacedOn']);
  assert.ok(!extractFacts('The route returns these fields: Placed On').bodyFacts.includes('these'));
});

test('the invented ticket: three API checks on the server, with the method and the whole path from the code, and the fields to find', () => {
  const client = repo('shop-web', CLIENT);
  const server = repo('shop-api', SERVER);
  const b = buildBrief(TICKET, { config: cfg(client, server) });
  assert.equal(b.criteria.length, 3);
  for (const c of b.criteria) {
    assert.equal(c.kind, 'api', `${c.id}: not a screenshot`);
    assert.match(c.check!.command!, /--method POST --path \/api\/shop\/order-history --expect-status 200 --criterion AC\d/);
    assert.deepEqual(b.repoMap.byCriterion[c.id], [repoIdFor(server)]);
    const why = b.criteriaMeta[c.id].why!.join('; ');
    assert.match(why, /method POST: registered as POST in src\/routes\/history\.js/);
    assert.match(why, /the ticket names the route; its path is the one registered in src\/routes\/history\.js, with its mount/);
    assert.equal(c.check!.liveOptional, undefined, 'fields are expected: a status alone does not prove it');
  }
  assert.match(b.criteria[0].check!.description, /body has the fields shown as "Placed On", "Last Viewed"/);
  assert.match(b.criteria[2].check!.description, /body has the fields shown as "Rating", "Delivered On"/);
  const obs = b.observations.find((o) => o.criterionId === 'AC1' && /as a screen shows them/.test(o.text));
  assert.ok(obs, 'Devin is told to find the field names in the code');
  assert.match(obs!.command!, /grep -n -i -e placedOn -e placed_on -e PlacedOn -e lastViewed/);
  assert.ok(!b.questionDetails.length, 'nothing to ask');
});

test('a router mounted by name, or with no mount at all, still gives the whole path; an unknown mount is asked for', () => {
  const byName = repo('shop-api', {
    'package.json': '{"name":"shop-api","scripts":{"test":"mocha"}}',
    'src/app.js': "const express = require('express');\nconst history = require('./routes/history');\nconst app = express();\napp.use('/api/shop', history);\n",
    'src/routes/history.js': SERVER['src/routes/history.js'],
  });
  const b1 = buildBrief(TICKET, { config: cfg(byName) });
  assert.match(b1.criteria[0].check!.command!, /--method POST --path \/api\/shop\/order-history /);

  const flat = repo('shop-api', { 'package.json': '{"name":"shop-api"}', 'src/server.js': "const app = require('express')();\napp.post('/order-history', list);\n" });
  const b2 = buildBrief(TICKET, { config: cfg(flat) });
  assert.match(b2.criteria[0].check!.command!, /--method POST --path \/order-history /);

  const unknown = repo('shop-api', {
    'package.json': '{"name":"shop-api"}',
    'src/app.js': "const app = require('express')();\napp.use(prefixFromConfig(), loadRouters());\napp.use('/health', health);\n",
    'src/routes/history.js': SERVER['src/routes/history.js'],
  });
  const b3 = buildBrief(TICKET, { config: cfg(unknown) });
  assert.match(b3.criteria[0].check!.command!, /--method POST --path \/order-history /);
  assert.ok(b3.observations.some((o) => o.criterionId === 'AC1' && /names the route only by its last part/.test(o.text)), 'Devin is told to find the part in front');
});
