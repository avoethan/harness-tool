/**
 * The method and the path of a route come from the code that registers it, for the common server layouts: a router
 * mounted elsewhere, a controller with a class prefix, a plugin registered with a prefix, a decorator with its
 * methods in a list, a file route. A parameter never matches a literal on its own, a route named in words is found
 * under any spelling or by its handler, and a name no file registers never becomes a path. Invented examples.
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { buildBrief, type BriefFile } from '../../../src/intake/brief';
import { alignRoute, matchRouteDef, mountCarries, routeDefinitions } from '../../../src/intake/definitions';
import { methodFor, methodForProse, extractFacts } from '../../../src/intake/classify';
import { namedEndpoint, registeredMethod, ticketMethodApplies } from '../../../src/intake/endpoints';
import { repoIdFor } from '../../../src/lib/config';
import { gitRepo, tempHome, type TempHome } from '../lifecycle/helpers';

let h: TempHome;
before(() => {
  h = tempHome('harness-registered-');
});
after(() => h.cleanup());

let n = 0;
function brief(ticket: string, repos: Record<string, Record<string, string>>): BriefFile {
  const dir = path.join(h.workspace, `w${++n}`);
  const paths = Object.entries(repos).map(([name, files]) => gitRepo(path.join(dir, name), files));
  return buildBrief(ticket, { config: { repos: paths.map((p) => ({ id: repoIdFor(p), name: path.basename(p), path: p })) } as never });
}
const run = (b: BriefFile, id: string) => b.criteria.find((c) => c.id === id)!.check!.command!;
const why = (b: BriefFile, id: string) => b.criteriaMeta[id].why!.join('; ');
const ticket = (...criteria: string[]) => `Title: Gym classes\n\nAcceptance Criteria:\n${criteria.map((c) => `- ${c}`).join('\n')}\n`;

const WEB = { 'package.json': '{"name":"gym-web","scripts":{"test":"jest"}}', 'src/api.ts': "export const find = (q) => fetch('/api/classes/search', { method: 'POST' });\nexport const list = () => fetch('/api/classes');\n", 'src/pages/ClassesPage.tsx': 'export const ClassesPage = () => null;\n' };
const EXPRESS = {
  'package.json': '{"name":"gym-api","scripts":{"test":"mocha"}}',
  'src/app.js': "const express = require('express');\nconst app = express();\nconst classes = require('./routes/classes');\napp.use('/api/classes', classes);\napp.use('/api/members', require('./routes/members'));\n",
  'src/routes/classes.js': "const router = require('express').Router();\nrouter.get('/', list);\nrouter.post('/', create);\nrouter.post('/search', search);\nrouter.get('/export', auth, exportClasses);\nrouter.get('/:id', one);\nrouter.delete('/:id', remove);\nmodule.exports = router;\n",
  'src/routes/members.js': "const router = require('express').Router();\nrouter.get('/:memberId/visit-log', visits);\nmodule.exports = router;\n",
};

test('a path written without its method takes the method of the registration that holds only the end of it', () => {
  const b = brief(ticket('/api/classes/search returns the classes between `from` and `to`', '/api/classes/:id returns the `coachName`'), { 'gym-web': WEB, 'gym-api': EXPRESS });
  assert.match(run(b, 'AC1'), /--method POST --path \/api\/classes\/search --expect-status 200/);
  assert.match(why(b, 'AC1'), /method POST: registered as POST in src\/routes\/classes\.js/);
  // GET and DELETE are registered for /:id: the wording picks, and the why line says both
  assert.match(run(b, 'AC2'), /--method GET --path \/api\/classes\/:id/);
  assert.match(why(b, 'AC2'), /registered as GET and DELETE in src\/routes\/classes\.js; GET/);
  assert.equal(b.questionDetails.length, 0);
});

test('two registrations of the same path: a criterion about what the request carries takes the write', () => {
  const b = brief(ticket('/api/classes answers 400 when `coachId` is missing from the body'), { 'gym-web': WEB, 'gym-api': EXPRESS });
  assert.match(run(b, 'AC1'), /--method POST --path \/api\/classes --expect-status 400/);
  assert.match(why(b, 'AC1'), /registered as GET and POST in src\/routes\/classes\.js; POST/);
});

test('class prefixes, decorators without a path, methods given in a list and file routes are read', () => {
  const defs = (text: string, rel: string) => routeDefinitions(text, rel).map((d) => `${d.verb} ${d.path}${d.mount ? ' (mount)' : ''}${d.handler ? ` -> ${d.handler}` : ''}`);
  assert.deepEqual(defs("@Controller('lockers')\nexport class LockersController {\n  @Get() list() {}\n  @Post() create() {}\n  @Post(':id/release') release() {}\n}\n", 'src/lockers.controller.ts'), ['any lockers (mount)', 'post :id/release -> release', 'get  -> list', 'post  -> create']);
  assert.deepEqual(defs("@bp.route('/passes/<int:pass_id>/freeze', methods=['POST', 'DELETE'])\ndef freeze(pass_id):\n    return ''\n", 'app/routes.py'), ['post /passes/<int:pass_id>/freeze -> freeze', 'delete /passes/<int:pass_id>/freeze -> freeze']);
  assert.deepEqual(defs('export async function POST(request: Request) { return Response.json({}); }\n', 'app/api/trials/route.ts'), ['post /api/trials']);
  assert.deepEqual(defs("export default function handler(req, res) { if (req.method === 'GET') res.json([]); }\n", 'pages/api/coaches/[id].ts'), ['get /api/coaches/:id']);
  assert.deepEqual(defs("router.get('/export', auth, exportClasses);\n", 'src/routes/classes.js'), ['get /export -> exportClasses']);
});

test('a parameter never matches a literal on its own, and never the other way round', () => {
  assert.equal(alignRoute(':bookId/copies/:copyId', '/lockers/:id/release'), null, 'the route has a parameter where the registration has a literal');
  assert.equal(alignRoute('/{id}', '/search'), null, 'a lone parameter proves nothing');
  assert.deepEqual(alignRoute('/classes/:id', '/api/classes/export'), { exact: 1, loose: 1 });
  assert.deepEqual(alignRoute(':id/release', '/api/lockers/:lockerId/release'), { exact: 1, loose: 0 });
  assert.equal(matchRouteDef({ verb: 'get', path: ':bookId/copies/:copyId', mount: false }, { path: '/lockers/:id/release' }), null);
});

test('the registration whose literal parts all match wins over one where a parameter swallows a literal', () => {
  const nest = {
    'package.json': '{"name":"gym-nest","scripts":{"test":"jest"}}',
    'src/rooms.controller.ts': "import { Controller, Get } from '@nestjs/common';\n@Controller('rooms')\nexport class RoomsController {\n  @Get(':roomId/slots/:slotId') slot() {}\n}\n",
    'src/lockers.controller.ts': "import { Controller, Get, Post } from '@nestjs/common';\n@Controller('lockers')\nexport class LockersController {\n  @Get(':id') one() {}\n  @Get(':id/releases') releases() {}\n  @Post(':id/release') release() {}\n}\n",
  };
  const b = brief(ticket('/lockers/:id/releases returns `count`', '/lockers/:id/release answers 409 when the locker is already free'), { 'gym-web': WEB, 'gym-nest': nest });
  assert.match(why(b, 'AC1'), /method GET: registered as GET in src\/lockers\.controller\.ts/);
  assert.match(run(b, 'AC2'), /--method POST --path \/lockers\/:id\/release --expect-status 409/);
  assert.match(why(b, 'AC2'), /method POST: registered as POST in src\/lockers\.controller\.ts/);
});

test('the words of a path are not the wording: "search" and "cancel" in a route are names, not verbs', () => {
  const t = '/api/bookings/:id/cancel returns 409 when the class has started';
  assert.equal(methodFor(t).method, 'DELETE', 'the whole text holds the word');
  assert.deepEqual(methodForProse(t, extractFacts(t)), { method: 'GET', from: 'default' });
  assert.equal(methodForProse('/api/classes/search returns at most 50 classes', extractFacts('/api/classes/search returns at most 50 classes')).method, 'GET');
  // a noun is not the request: "Posts are listed" does not post
  assert.equal(methodFor('Posts are listed newest first').method, 'GET');
  assert.equal(methodFor('The member posts a review').method, 'POST');
});

test('a route named in words is found under any spelling and by its handler; its path is the registered one', () => {
  const b = brief(ticket('The existing visit-log route also returns `duration`', 'The `visitLog` endpoint returns 404 for another member', 'The exportClasses endpoint answers 400 when `from` is after `to`'), { 'gym-web': WEB, 'gym-api': EXPRESS });
  assert.match(run(b, 'AC1'), /--method GET --path \/api\/members\/:memberId\/visit-log /);
  assert.match(run(b, 'AC2'), /--method GET --path \/api\/members\/:memberId\/visit-log --expect-status 404/);
  assert.match(run(b, 'AC3'), /--method GET --path \/api\/classes\/export --expect-status 400/);
});

test('a name no file registers never becomes a path: the check has no route and the agent gets a search', () => {
  const b = brief(ticket('The towelRental endpoint answers 400 for a negative count'), { 'gym-web': WEB, 'gym-api': EXPRESS });
  assert.match(run(b, 'AC1'), /--path "<route>"|--path <route>/);
  assert.ok(!run(b, 'AC1').includes('/towelRental'));
  const obs = b.observations.find((o) => /names no route/.test(o.text));
  assert.match(obs!.command!, /towel-rental\|towel_rental\|towelRental/);
});

test('an endpoint named by a plain word is the one registered route named so; several are listed, none is guessed', () => {
  const repos = [{ repoId: 'api', routes: [
    { method: 'GET', path: '/api/classes', file: 'c.js', full: true },
    { method: 'POST', path: '/api/classes', file: 'c.js', full: true },
    { method: 'GET', path: '/api/classes/:id', file: 'c.js', full: true },
    { method: 'POST', path: '/api/passes/:id/freeze', file: 'p.js', full: true },
    { method: 'GET', path: '/api/reports/freeze', file: 'r.js', full: true },
  ] }];
  const f = { routes: [], trigger: undefined };
  const list = namedEndpoint('The classes endpoint returns `coachName` for every class', f, repos)!;
  assert.equal(list.hit!.path, '/api/classes');
  assert.deepEqual(list.hit!.methods, ['GET', 'POST']);
  assert.equal(registeredMethod(list.hit, 'The classes endpoint returns `coachName` for every class', f)!.method, 'GET');
  assert.equal(namedEndpoint('The class detail endpoint returns `room` as well', f, repos)!.hit!.path, '/api/classes/:id');
  const two = namedEndpoint('Posts to the freeze endpoint are refused with 409', f, repos)!;
  assert.equal(two.hit, undefined);
  assert.equal(two.candidates.length, 2);
  assert.equal(namedEndpoint('The sauna endpoint returns the temperature', f, repos), undefined);
  assert.equal(namedEndpoint('The new endpoint is documented', f, repos), undefined);
});

test('a plain-word endpoint in a ticket: path and method from the code, and the why line says where from', () => {
  const b = brief(ticket('The classes endpoint returns `coachName` for every class', 'The class detail endpoint returns `room` as well'), { 'gym-web': WEB, 'gym-api': EXPRESS });
  assert.match(run(b, 'AC1'), /--method GET --path \/api\/classes --expect-status 200 --expect-body coachName/);
  assert.match(why(b, 'AC1'), /named in words \("classes"\); the only registered route named so is in src\/routes\/classes\.js/);
  assert.match(run(b, 'AC2'), /--method GET --path \/api\/classes\/:id /);
});

test('the method a ticket gives once for a path is not forced on a criterion that reads it, or that the code registers otherwise', () => {
  const f = extractFacts('/api/favourites returns at most 100 classes');
  assert.equal(ticketMethodApplies('POST', '/api/favourites returns at most 100 classes', f, []), false);
  assert.equal(ticketMethodApplies('POST', '/api/favourites answers 400 for an unknown class', extractFacts('/api/favourites answers 400 for an unknown class'), []), true);
  assert.equal(ticketMethodApplies('GET', 'x', extractFacts('x'), ['POST']), false);
});

test('a new route under an existing mount goes to the server that mounts its family, with no question', () => {
  assert.equal(mountCarries({ verb: 'any', path: '/api/classes', mount: true }, { path: '/api/classes/:id/waitlist' }), true);
  assert.equal(mountCarries({ verb: 'any', path: 'lockers', mount: true }, { path: '/api/lockers/:id/photo' }), true);
  assert.equal(mountCarries({ verb: 'any', path: '/api/members', mount: true }, { path: '/api/classes/:id/waitlist' }), false);
  const billing = { 'package.json': '{"name":"gym-billing","scripts":{"test":"mocha"}}', 'src/app.js': "const app = require('express')();\napp.use('/api/invoices', require('./routes/invoices'));\n", 'src/routes/invoices.js': "const router = require('express').Router();\nrouter.get('/', list);\nmodule.exports = router;\n" };
  const b = brief(ticket('GET /api/classes/:id/waitlist returns the members waiting, oldest first', 'An unknown class returns 404'), { 'gym-web': WEB, 'gym-billing': billing, 'gym-api': EXPRESS });
  for (const id of ['AC1', 'AC2']) assert.deepEqual(b.repoMap.byCriterion[id].map((r) => b.repoMap.repos[r].name), ['gym-api'], id);
  assert.equal(b.questionDetails.length, 0);
});
