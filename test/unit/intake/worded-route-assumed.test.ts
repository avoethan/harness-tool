/**
 * A route a criterion names only in words ("the orders endpoint") is an assumption, never a fact: the why line and
 * the brief's assumptions say so. When the criterion's verb describes a request the route is not registered for
 * ("Deleting through the order endpoint", only GET registered) the registered method is not taken and no path is
 * filled in. Several routes of that name: none is picked. None of this asks a question.
 *
 * Also here: a very long ticket text is read in seconds.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { buildBrief, type BriefFile } from '../../../src/intake/brief';
import { namedEndpoint } from '../../../src/intake/endpoints';
import { normLabel } from '../../../src/intake/parse';
import { repoIdFor } from '../../../src/lib/config';
import { gitRepo, tempHome, type TempHome } from '../lifecycle/helpers';

let h: TempHome;
before(() => {
  h = tempHome('harness-worded-');
});
after(() => h.cleanup());

let n = 0;
function brief(ticket: string, routes: string[]): BriefFile {
  const dir = path.join(h.workspace, `w${++n}`);
  const api = gitRepo(path.join(dir, 'shop-api'), { 'package.json': '{"name":"shop-api","scripts":{"test":"jest"}}', 'src/app.js': `const express = require('express');\nconst app = express();\n${routes.join('\n')}\n` });
  const web = gitRepo(path.join(dir, 'shop-web'), { 'package.json': '{"name":"shop-web","scripts":{"test":"jest"}}', 'src/page.tsx': 'fetch("/api/orders");\n' });
  return buildBrief(ticket, { config: { repos: [api, web].map((p) => ({ id: repoIdFor(p), name: path.basename(p), path: p })) } as never });
}
const ticket = (...criteria: string[]) => `Title: Shop orders\n\nAcceptance Criteria:\n${criteria.map((c) => `- ${c}`).join('\n')}\n`;
const run = (b: BriefFile) => b.criteria[0].check!.command!;
const why = (b: BriefFile) => b.criteriaMeta[b.criteria[0].id].why!.join('; ');
const blocking = (b: BriefFile) => b.questionDetails.filter((q) => q.blocking);

const LIST = "app.get('/api/orders', listOrders);";
const ONE = "app.get('/api/orders/:id', getOrder);";
const REMOVE = "app.delete('/api/orders/:id', removeOrder);";

test('a route matched by words alone is worded as an assumption in the why line and listed in the assumptions', () => {
  const b = brief(ticket('The orders endpoint no longer returns cancelled orders after an order is deleted.'), [LIST]);
  // the endpoint is read here; the deleting happened before
  assert.match(run(b), /--method GET --path \/api\/orders /);
  assert.match(why(b), /route \/api\/orders: assumed: named in words \("orders"\); the only registered route named so is in src\/app\.js/);
  assert.match(why(b), /method GET: registered as GET in src\/app\.js, for the assumed route/);
  const a = b.assumptions.find((x) => /route \/api\/orders \(assumed: the criterion says "the orders endpoint" and writes no path/.test(x));
  assert.ok(a, b.assumptions.join('\n'));
  assert.match(a!, /harness correct \S+ --path <\/route> --reason/);
  assert.match(b.criteria[0].assumption ?? '', /route \/api\/orders \(assumed/);
  assert.equal(blocking(b).length, 0);
});

test('the verb says delete and only a read is registered: the method is the verb\'s, no path is filled in, and it is said as an assumption', () => {
  const b = brief(ticket('Deleting through the order endpoint returns 204.'), [LIST]);
  assert.match(run(b), /--method DELETE --path "?<route>"? --expect-status 204/);
  assert.ok(!/registered as GET/.test(why(b)), why(b));
  assert.ok(!/route \/api\/orders/.test(why(b)), why(b));
  assert.match(why(b), /method DELETE: read from the wording/);
  const a = b.assumptions.find((x) => /no route filled in \(assumed: the DELETE route of "the order endpoint" is not registered yet; only GET \/api\/orders /.test(x));
  assert.ok(a, b.assumptions.join('\n'));
  const o = b.observations.find((x) => /describes a DELETE request, but the code registers only GET \/api\/orders/.test(x.text));
  assert.ok(o && o.command, JSON.stringify(b.observations));
  assert.equal(blocking(b).length, 0);
});

test('criteria that take the endpoint of a criterion that names it in words say it is assumed; a delete does not take the read', () => {
  const b = brief(ticket('The orders endpoint returns `total` for every order.', 'The response also includes `currency`.', 'Deleting through the order endpoint returns 204.'), [LIST]);
  const [, second, third] = b.criteria;
  assert.match(second.check!.command!, /--method GET --path \/api\/orders /);
  assert.match(b.criteriaMeta[second.id].why!.join('; '), /route \/api\/orders: from another criterion of the ticket \(assumed: that criterion names the route in words\)/);
  assert.match(third.check!.command!, /--method DELETE --path "?<route>"? --expect-status 204/);
  assert.ok(!/\/api\/orders:/.test(b.criteriaMeta[third.id].why!.join('; ')));
  assert.equal(blocking(b).length, 0);
});

test('the verb says delete and one route of that name is registered for it: that route, still as an assumption', () => {
  const b = brief(ticket('Deleting through the order endpoint returns 204.'), [LIST, ONE, REMOVE]);
  assert.match(run(b), /--method DELETE --path \/api\/orders\/:id --expect-status 204/);
  assert.match(why(b), /route \/api\/orders\/:id: assumed: named in words \("order"\); the only registered route named so that takes DELETE is in src\/app\.js/);
  assert.ok(b.assumptions.some((x) => /route \/api\/orders\/:id \(assumed/.test(x)));
  // an update is served by PUT as well as PATCH: the registered one is taken
  const repos = [{ repoId: 'api', routes: [{ method: 'PUT', path: '/api/orders/:id', file: 'o.js', full: true }] }];
  const f = { routes: [], trigger: undefined };
  assert.equal(namedEndpoint('Updating a note through the orders endpoint returns 200', f, repos)!.hit!.method, 'PUT');
  assert.equal(namedEndpoint('Creating one through the orders endpoint returns 201', f, repos)!.unregistered, 'POST');
  assert.equal(namedEndpoint('Creating one through the orders endpoint returns 201', f, repos)!.hit, undefined);
  // the endpoint's own name is not the verb: a request to "the cancel endpoint" takes the registered method
  const cancel = [{ repoId: 'api', routes: [{ method: 'POST', path: '/api/orders/:id/cancel', file: 'o.js', full: true }] }];
  assert.equal(namedEndpoint('A request to the cancel endpoint returns 409 for a shipped order', f, cancel)!.hit!.method, 'POST');
  assert.equal(namedEndpoint('The cancel endpoint returns 409 for a shipped order', f, cancel)!.hit!.method, 'POST');
  // the deleting happened before; the endpoint is read
  assert.equal(namedEndpoint('After an order is deleted, the orders endpoint no longer returns it', f, [{ repoId: 'api', routes: [{ method: 'GET', path: '/api/orders', file: 'o.js', full: true }] }])!.hit!.method, 'GET');
});

test('several registered routes share the name: none is picked, they are listed, and nothing is asked', () => {
  const b = brief(ticket('The reports endpoint answers 400 for an unknown period.'), ["app.get('/api/v1/reports', reportsV1);", "app.get('/api/v2/reports', reportsV2);"]);
  assert.match(run(b), /--path "?<route>"?/);
  assert.ok(!/route \/api\/v[12]\/reports/.test(why(b)), why(b));
  const o = b.observations.find((x) => /several registered routes are named so/.test(x.text));
  assert.ok(o && /\/api\/v1\/reports/.test(o.text) && /\/api\/v2\/reports/.test(o.text));
  assert.equal(blocking(b).length, 0);
});

test('a ticket text of 200 KB is read in seconds, whatever fills it', () => {
  const size = 200 * 1024;
  const fills: Record<string, string> = { tabs: '\t'.repeat(size), 'spaces and tabs': ' \t'.repeat(size / 2), brackets: '('.repeat(size), words: 'order '.repeat(Math.floor(size / 6)), colons: 'a: '.repeat(Math.floor(size / 3)) };
  for (const [name, fill] of Object.entries(fills)) {
    for (const text of [`Title: Shop orders\n\nAcceptance Criteria:\n1. The orders endpoint returns 200 ${fill} done.\n2. GET /api/orders returns 200.\n`, `Title: Shop orders\n\nDescription:\n${fill}\n\nAcceptance Criteria:\n1. The orders endpoint returns 200.\n`]) {
      const t0 = Date.now();
      const b = brief(text, [LIST]);
      const ms = Date.now() - t0;
      assert.ok(b.criteria.length >= 1, name);
      assert.ok(ms < 5000, `${name}: ${ms} ms`);
    }
  }
  // the label of a line is the same as before for the usual shapes
  assert.equal(normLabel('**Acceptance Criteria (must have)** '), 'acceptance criteria');
  assert.equal(normLabel('**Acceptance Criteria (must have):** '), 'acceptance criteria (must have)');
  assert.equal(normLabel('✅ Acceptance   criteria -'), 'acceptance criteria');
  assert.equal(normLabel('Scope (in) (out)'), 'scope (in)');
  assert.equal(normLabel('Notes ) (draft)'), 'notes )');
  assert.equal(normLabel('()'), '');
});
