/**
 * Intake remembers the user's answers and corrections and stops asking the same thing (src/learn/answers.ts).
 * The tickets and the repositories are invented: a shop with a storefront, an admin screen and a small API.
 */
import { test, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { answerQuestion, buildBrief, correctCriterion, reassemble, type BriefFile, type IntakeContext } from '../../../src/intake/brief';
import { forgetIntakeLessons, intakeLessonsPath, kindSignal, learnSettings, listIntakeLessons, repoSignal, routeKey, routePrefix } from '../../../src/learn/answers';
import { main as learnMain } from '../../../src/commands/learn';
import { main as intakeMain, renderBrief } from '../../../src/commands/intake';
import { setConfigValue } from '../../../src/commands/config';
import { defaultConfig, repoIdFor, saveConfig } from '../../../src/lib/config';
import { capture, withTty } from '../commands/capture';
import { git, gitRepo, tempHome, type TempHome } from '../lifecycle/helpers';

let h: TempHome;
let web: string;
let admin: string;
let api: string;
let elsewhereWeb: string;
let elsewhereAdmin: string;

const CALLS = ['/api/shop/order-history', '/api/shop/returns', '/api/shop/wishlist', '/api/shop/gift-cards', '/api/shop/reviews', '/api/shop/cart'].map((r) => `fetch("${r}");`).join('\n') + '\n';
const cfg = (...paths: string[]) => ({ repos: paths.map((p) => ({ id: repoIdFor(p), name: path.basename(p), path: p })) }) as never;

before(() => {
  h = tempHome('harness-learned-');
  const mk = (dir: string, name: string, files: Record<string, string>) => gitRepo(path.join(h.workspace, dir, name), { 'package.json': JSON.stringify({ name, scripts: { test: 'jest' } }), ...files });
  web = mk('one', 'shop-web', { 'src/calls.ts': CALLS });
  admin = mk('one', 'shop-admin', { 'src/calls.ts': CALLS });
  // the API defines one route of its own; the screens only call it
  api = mk('one', 'shop-api', { 'src/routes.js': "const router = require('express').Router();\nrouter.get('/api/shop/cart', cart);\nmodule.exports = router;\n" });
  elsewhereWeb = mk('two', 'shop-web', { 'src/calls.ts': CALLS });
  elsewhereAdmin = mk('two', 'shop-admin', { 'src/calls.ts': CALLS });
});
after(() => h.cleanup());
beforeEach(() => {
  forgetIntakeLessons('all');
});

const ticket = (title: string, criterion: string) => `Title: ${title}\nAcceptance Criteria:\n1. ${criterion}\n`;
const T1 = ticket('Pumpernickel order history', 'GET /api/shop/order-history returns the orders of the last thirty days for the marmalade shopper.');
const T2 = ticket('Returns for the quince team', 'GET /api/shop/returns returns every return with its zeppelin label.');
const T3 = ticket('Wishlist of the walrus', 'GET /api/shop/wishlist returns the saved items in the order the walrus added them.');
const T4 = ticket('Gift cards for the heron', 'GET /api/shop/gift-cards returns the balance of each heron card.');
const T5 = ticket('Reviews by the ocelot', 'GET /api/shop/reviews returns the newest ocelot reviews first.');

const ctx = (after: number | 'off' = 2, ...repos: string[]): IntakeContext => ({ config: cfg(...(repos.length ? repos : [web, admin])), ...(after === 'off' ? {} : { learn: { after } }) });
const repoQuestion = (b: BriefFile) => b.questionDetails.find((q) => q.topic === 'repo' && !!q.options.length);
/** Build the brief and answer its "which repository" question with the repository of that name. */
function intakeAndAnswer(text: string, name: string, c: IntakeContext): BriefFile {
  const b = buildBrief(text, c);
  const q = repoQuestion(b);
  assert.ok(q, 'the question is asked');
  return answerQuestion(b, q.n, name, c).brief;
}

test('signals are general: a route keeps its service prefix, ids and parameters are dropped', () => {
  assert.equal(routePrefix('/api/shop/order-history'), '/api/shop/*');
  assert.equal(routePrefix('/api/v2/shop/orders/:id/lines?open=1'), '/api/v2/shop/*');
  assert.equal(routePrefix('/orders'), '/orders/*');
  assert.equal(routePrefix('/api'), undefined, 'a generic start alone says nothing');
  assert.equal(routeKey('/api/shop/orders/42/lines/{lineId}?x=1'), '/api/shop/orders/:id/lines/:id');
  assert.equal(routeKey('/api/tickets/ABC-123'), '/api/tickets/:id', 'a key-shaped part is an id');
  assert.equal(routeKey('/api/shop/a b'), undefined);
  assert.equal(repoSignal('api', { routes: [{ path: '/api/shop/cart' }], tables: [] }), 'route /api/shop/*');
  assert.equal(repoSignal('db', { routes: [], tables: ['Stock_Levels'] }), 'table stock_levels');
  assert.equal(repoSignal('ui-artifact', { routes: [], tables: [] }, ['b-222222', 'a-111111']), 'ui-artifact criterion found in a-111111 and b-222222');
  const none = { statuses: [], tables: [], columns: [] };
  assert.equal(kindSignal('ui-artifact', ['ui-noun+verb', 'vague: fast, nice'], { ...none, routes: [{ path: '/api/shop/cart' }] }), 'classified ui-artifact by ui-noun+verb, vague; route /api/shop/*');
  assert.equal(kindSignal('unit', ['outcome-verb'], { ...none, routes: [] }), 'classified unit by outcome-verb; no route or table');
  // what the ticket writes out is never filed under a kind lesson: a method with its route, a status, a table
  assert.equal(kindSignal('api', ['method+route'], { ...none, routes: [{ method: 'POST', path: '/api/shop/cart/items' }] }), undefined);
  assert.equal(kindSignal('api', ['route'], { ...none, statuses: [201], routes: [{ path: '/api/shop/cart' }] }), undefined);
  assert.equal(kindSignal('db', ['table/column'], { ...none, tables: ['orders'], routes: [] }), undefined);
});

test('the same question is asked the first and the second time, and answered from memory the third time, with its origin in the brief', () => {
  const c = ctx(2);
  const first = buildBrief(T1, c);
  assert.ok(repoQuestion(first), 'asked the first time');
  assert.deepEqual(first.repoMap.byCriterion.AC1, [repoIdFor(web)], 'until answered, the best ranked');
  answerQuestion(first, repoQuestion(first)!.n, 'shop-admin', c);
  assert.equal(listIntakeLessons().length, 1);
  assert.equal(listIntakeLessons()[0].count, 1);

  const second = buildBrief(T2, c);
  assert.ok(repoQuestion(second), 'one answer is below intake.learnAfter 2: asked again');
  assert.ok(!second.criteriaMeta.AC1.learned);
  answerQuestion(second, repoQuestion(second)!.n, 'B', c);
  assert.equal(listIntakeLessons()[0].count, 2);

  const third = buildBrief(T3, c);
  assert.equal(repoQuestion(third), undefined, 'not asked the third time');
  assert.deepEqual(third.repoMap.byCriterion.AC1, [repoIdFor(admin)]);
  assert.equal(third.criteriaMeta.AC1.repoHow, 'learned');
  assert.ok(third.criteriaMeta.AC1.why?.includes('repository shop-admin: learned from 2 earlier answers (harness learn show)'), third.criteriaMeta.AC1.why?.join(' | '));
  // always listed as an assumption, with the command that overturns it
  assert.ok(third.assumptions.some((a) => /^AC1: repository shop-admin: learned from 2 earlier answers \(harness learn show\); if it is wrong here: harness correct AC1 --repo <path>/.test(a)), third.assumptions.join(' | '));
  assert.match(third.criteria[0].assumption ?? '', /learned from 2 earlier answers/);
  const out = renderBrief(third, []);
  assert.match(out, /why: .*repository shop-admin: learned from 2 earlier answers \(harness learn show\)/);
  assert.match(out, /Assumptions[\s\S]*AC1: repository shop-admin: learned from 2 earlier answers/);
  assert.ok(listIntakeLessons()[0].lastUsedAt, 'the use is noted');
});

test('intake.learnAfter 1 uses the first answer the next time; 3 still asks after two', () => {
  intakeAndAnswer(T1, 'shop-admin', ctx(1));
  const next = buildBrief(T2, ctx(1));
  assert.equal(repoQuestion(next), undefined);
  assert.ok(next.criteriaMeta.AC1.why?.includes('repository shop-admin: learned from 1 earlier answer (harness learn show)'), next.criteriaMeta.AC1.why?.join(' | '));
  intakeAndAnswer(T3, 'shop-admin', ctx(3));
  assert.ok(repoQuestion(buildBrief(T4, ctx(3))), 'two answers, three wanted');
  const s = (v: unknown) => learnSettings({ intake: v as never });
  assert.deepEqual(s({}), { after: 2 });
  assert.deepEqual(s({ learnAfter: 5 }), { after: 5 });
  assert.equal(s({ learn: 'off', learnAfter: 1 }), undefined);
});

test('one answer for a group of criteria counts once', () => {
  const c = ctx(2);
  const b = buildBrief('Title: Two lists\nAcceptance Criteria:\n1. GET /api/shop/order-history returns the list.\n2. GET /api/shop/returns returns the list.\n', c);
  answerQuestion(b, repoQuestion(b)!.n, 'shop-admin', c);
  assert.deepEqual(listIntakeLessons().map((l) => [l.signal, l.count]), [['route /api/shop/*', 1]]);
});

test('what the code says beats a lesson: a route defined in a repository stays there', () => {
  const c = ctx(2, web, admin, api);
  // twice told (by correction) that criteria about /api/shop/* go to the admin screen
  for (const t of [T1, T2]) {
    const b = buildBrief(t, c);
    correctCriterion(b, 'AC1', { repo: admin }, 'the admin screen owns it', c);
  }
  assert.equal(listIntakeLessons()[0].count, 2);
  const learned = buildBrief(T3, c);
  assert.deepEqual(learned.repoMap.byCriterion.AC1, [repoIdFor(admin)], 'where nothing defines the route, the lesson decides');
  assert.ok(learned.criteriaMeta.AC1.why?.includes('repository shop-admin: learned from 2 earlier corrections (harness learn show)'), learned.criteriaMeta.AC1.why?.join(' | '));
  const b = buildBrief(ticket('Cart totals', 'GET /api/shop/cart returns the total of the basket.'), c);
  assert.deepEqual(b.repoMap.byCriterion.AC1, [repoIdFor(api)]);
  assert.equal(b.criteriaMeta.AC1.repoHow, 'code');
  const why = b.criteriaMeta.AC1.why?.find((w) => w.startsWith('repository ')) ?? '';
  assert.match(why, /^repository shop-api: it defines route .* in src\/routes\.js \(earlier answers said shop-admin; the code is followed\)$/);
  assert.ok(!b.criteriaMeta.AC1.learned);
});

test('a repository the criterion itself names beats a lesson', () => {
  const c = ctx(1);
  intakeAndAnswer(T1, 'shop-admin', c);
  const b = buildBrief(ticket('Storefront wishlist', 'In shop-web, GET /api/shop/wishlist returns the saved items.'), c);
  assert.deepEqual(b.repoMap.byCriterion.AC1, [repoIdFor(web)]);
  assert.equal(b.criteriaMeta.AC1.repoHow, 'mention');
});

test('a correction that says otherwise lowers the lesson and intake asks again; a second one removes it', () => {
  const c = ctx(2);
  intakeAndAnswer(T1, 'shop-admin', c);
  intakeAndAnswer(T2, 'shop-admin', c);
  const third = buildBrief(T3, c);
  assert.equal(third.criteriaMeta.AC1.repoHow, 'learned');
  // one `harness correct` overturns it on this ticket
  const fixed = correctCriterion(third, 'AC1', { repo: web }, 'this one is the storefront', c);
  assert.deepEqual(fixed.repoMap.byCriterion.AC1, [repoIdFor(web)]);
  assert.ok(!fixed.criteriaMeta.AC1.learned);
  const byAnswer = () => Object.fromEntries(listIntakeLessons().map((l) => [l.answer, [l.count, l.contradicted]]));
  assert.deepEqual(byAnswer(), { [repoIdFor(admin)]: [1, 1], [repoIdFor(web)]: [1, 0] });
  // two answers stand for one signal: neither is used
  const fourth = buildBrief(T4, c);
  assert.ok(repoQuestion(fourth), 'asked again');
  assert.equal(fourth.criteriaMeta.AC1.repoHow, 'code');
  correctCriterion(fourth, 'AC1', { repo: web }, 'the storefront again', c);
  assert.deepEqual(byAnswer(), { [repoIdFor(web)]: [2, 0] }, 'contradicted twice: gone');
  const fifth = buildBrief(T5, c);
  assert.equal(repoQuestion(fifth), undefined);
  assert.deepEqual(fifth.repoMap.byCriterion.AC1, [repoIdFor(web)]);
  assert.ok(fifth.criteriaMeta.AC1.why?.includes('repository shop-web: learned from 2 earlier corrections (harness learn show)'), fifth.criteriaMeta.AC1.why?.join(' | '));
});

test('correcting the same criterion to the same value twice counts once', () => {
  const c = ctx(2);
  const b = buildBrief(T1, c);
  const once = correctCriterion(b, 'AC1', { repo: admin }, 'the admin screen', c);
  correctCriterion(once, 'AC1', { repo: admin }, 'said again', c);
  assert.deepEqual(listIntakeLessons().map((l) => l.count), [1]);
});

test('with learning off nothing is recorded and nothing learned is used', () => {
  intakeAndAnswer(T1, 'shop-admin', ctx(1));
  const before = fs.readFileSync(intakeLessonsPath(), 'utf8');
  const off = ctx('off');
  const b = buildBrief(T2, off);
  assert.ok(repoQuestion(b), 'asked: the lesson is not used');
  assert.equal(b.criteriaMeta.AC1.signals, undefined);
  answerQuestion(b, repoQuestion(b)!.n, 'shop-web', off);
  correctCriterion(b, 'AC1', { repo: web, kind: 'unit' }, 'off', off);
  assert.equal(fs.readFileSync(intakeLessonsPath(), 'utf8'), before);
});

test('a lesson belongs to its set of repositories: another workspace asks its own question', () => {
  intakeAndAnswer(T1, 'shop-admin', ctx(1));
  assert.equal(repoQuestion(buildBrief(T2, ctx(1))), undefined, 'used where it was learned');
  const other = ctx(1, elsewhereWeb, elsewhereAdmin);
  const b = buildBrief(T2, other);
  assert.ok(repoQuestion(b), 'same names, other folders: asked');
  assert.ok(!b.criteriaMeta.AC1.learned);
  // a third repository in the workspace is another set too: the lesson is not used there
  const wider = buildBrief(T3, ctx(1, web, admin, api));
  assert.ok(!wider.criteriaMeta.AC1.learned);
  assert.notDeepEqual(wider.repoMap.byCriterion.AC1, [repoIdFor(admin)]);
});

test('an unattended run takes the recommended option and teaches nothing', () => {
  const c = { ...ctx(1), unattended: true };
  buildBrief(T1, c);
  buildBrief(T2, c);
  assert.deepEqual(listIntakeLessons(), []);
});

test('a kind set by hand is remembered for criteria read the same way about the same service, and never for a check the ticket writes out', () => {
  const c = { ...ctx(2), noScout: true };
  // a route with no method and no status: the classifier's reading is a guess
  const loose = (n: string, prefix = 'shop') => ticket(`Summary ${n}`, `The /api/${prefix}/${n} endpoint answers with the ${n} totals.`);
  for (const n of ['order-history', 'returns']) {
    const b = buildBrief(loose(n), c);
    assert.equal(b.criteria[0].kind, 'api');
    correctCriterion(b, 'AC1', { kind: 'unit' }, 'endpoints are tested with supertest in the runner', c);
  }
  const l = listIntakeLessons().find((x) => x.decision === 'kind')!;
  assert.deepEqual([l.answer, l.count], ['unit', 2]);
  assert.match(l.signal, /^classified api by [\w+, -]+; route \/api\/shop\/\*$/);
  const b = buildBrief(loose('wishlist'), c);
  assert.equal(b.criteria[0].kind, 'unit');
  assert.equal(b.criteria[0].check?.kind, 'unit');
  assert.ok(b.criteriaMeta.AC1.why?.includes('kind unit: learned from 2 earlier corrections (harness learn show)'), b.criteriaMeta.AC1.why?.join(' | '));
  assert.ok(b.assumptions.some((a) => /^AC1: kind unit: learned from 2 earlier corrections .* harness correct AC1 --kind <unit\|api\|db>/.test(a)));
  // another service's endpoints are another signal
  const billing = buildBrief(loose('invoices', 'billing'), c);
  assert.equal(billing.criteria[0].kind, 'api');
  assert.ok(!billing.criteriaMeta.AC1.learned);
  // a criterion read another way is left alone
  assert.equal(buildBrief(ticket('Screen', 'The wishlist page shows a banner when the list is empty.'), c).criteriaMeta.AC1.learned, undefined);
  // the ticket writes the request out (method, route, status): that is the check, whatever was learned about the service
  const explicit = buildBrief(ticket('Add to cart', 'POST /api/shop/cart/items returns 201 and the new line.'), c);
  assert.equal(explicit.criteria[0].kind, 'api');
  assert.ok(!explicit.criteriaMeta.AC1.learned);
  assert.match(explicit.criteria[0].check?.description ?? '', /POST \/api\/shop\/cart\/items -> 201/);
  // set back by hand: the lesson is lowered, and no longer used
  correctCriterion(b, 'AC1', { kind: 'api' }, 'this one needs the live request', c);
  assert.equal(buildBrief(loose('reviews'), c).criteria[0].kind, 'api');
});

test('two kind corrections of written-out requests teach nothing: a later explicit request stays a live request', () => {
  const c = { ...ctx(2), noScout: true };
  for (const n of ['order-history', 'returns']) {
    const b = buildBrief(ticket(`Summary ${n}`, `GET /api/shop/${n} returns the ${n} totals.`), c);
    const fixed = correctCriterion(b, 'AC1', { kind: 'unit' }, 'tested in the runner', c);
    assert.equal(fixed.criteria[0].kind, 'unit', 'the correction itself holds on its ticket');
  }
  assert.deepEqual(listIntakeLessons().filter((x) => x.decision === 'kind'), []);
  const later = buildBrief(ticket('Add to cart', 'POST /api/shop/cart/items returns 201 and the new line.'), c);
  assert.equal(later.criteria[0].kind, 'api');
  assert.equal(later.criteria[0].check?.kind, 'e2e-http');
  assert.ok(!later.criteriaMeta.AC1.learned);
});

test('a method and a status set by hand replace the assumed ones for the same route, never the ones the ticket names', () => {
  const c = { ...ctx(1), noScout: true };
  const vague = ticket('Gift card top-up', 'The /api/shop/gift-cards/:cardId endpoint answers with the new balance.');
  const b = buildBrief(vague, c);
  assert.ok(b.criteriaMeta.AC1.why?.some((w) => /^method GET: assumed/.test(w)), b.criteriaMeta.AC1.why?.join(' | '));
  correctCriterion(b, 'AC1', { method: 'PATCH', status: 202 }, 'a top-up changes the card and is queued', c);
  assert.deepEqual(
    listIntakeLessons().map((l) => [l.decision, l.signal, l.answer]).sort(),
    [
      ['method', 'route /api/shop/gift-cards/:id', 'PATCH'],
      ['status', 'PATCH /api/shop/gift-cards/:id', '202'],
    ],
  );
  const next = buildBrief(ticket('Gift card limits', 'The /api/shop/gift-cards/:id endpoint answers with the limit of the card.'), c);
  const why = next.criteriaMeta.AC1.why?.join(' | ') ?? '';
  assert.match(why, /method PATCH: learned from 1 earlier correction \(harness learn show\)/);
  assert.match(why, /status 202: learned from 1 earlier correction \(harness learn show\)/);
  assert.match(next.criteria[0].check?.description ?? '', /PATCH/);
  assert.equal(next.assumptions.filter((a) => /learned from/.test(a)).length, 2);
  // the ticket names the method and the status: they stand
  const named = buildBrief(ticket('Gift card read', 'GET /api/shop/gift-cards/:id returns 200 and the card.'), c);
  assert.ok(!named.criteriaMeta.AC1.learned);
  assert.match(named.criteriaMeta.AC1.why?.join(' | ') ?? '', /method GET: named in the criterion.*status 200: named in the criterion/);
});

test('the whole path of a route the ticket names by its last part is remembered, and the code still wins when it gives the path', () => {
  const c = { ...ctx(1), noScout: true };
  const b = buildBrief(ticket('Extra fields', 'The existing order-history route returns the placed-on date of each order.'), c);
  // nothing registers the name, so intake invents no path for it; the name is what a lesson is filed under
  assert.deepEqual(b.criteriaMeta.AC1.facts.routes, []);
  assert.equal(b.criteriaMeta.AC1.signals?.named, '/order-history');
  correctCriterion(b, 'AC1', { path: '/api/shop/order-history' }, 'the router is mounted under /api/shop', c);
  assert.deepEqual(listIntakeLessons().map((l) => [l.decision, l.signal, l.answer]), [['path', 'route named /order-history', '/api/shop/order-history']]);
  const next = buildBrief(ticket('Rating field', 'The existing order-history route returns the rating of each delivered order.'), c);
  assert.deepEqual(next.criteriaMeta.AC1.facts.routes, [{ path: '/api/shop/order-history' }]);
  assert.match(next.criteriaMeta.AC1.why?.join(' | ') ?? '', /route \/api\/shop\/order-history: the ticket names the route by its last part; its path: learned from 1 earlier correction \(harness learn show\)/);
  assert.ok(next.assumptions.some((x) => /^AC1: route \/api\/shop\/order-history: learned from 1 earlier correction .* harness correct AC1 --path <\/route>/.test(x)), next.assumptions.join(' | '));
  // a repository that registers the route with its mount gives the path itself: read from the code, not from the lesson
  const server = gitRepo(path.join(h.workspace, 'three', 'shop-api'), {
    'package.json': '{"name":"shop-api","scripts":{"test":"mocha"}}',
    'src/app.js': "const app = require('express')();\napp.use('/api/store', require('./routes/history'));\n",
    'src/routes/history.js': "const router = require('express').Router();\nrouter.post('/order-history', list);\nmodule.exports = router;\n",
  });
  const s = { config: cfg(server), learn: { after: 1, scope: c.learn!.scope ?? [repoIdFor(web), repoIdFor(admin)].sort() } };
  const fromCode = buildBrief(ticket('Shipped field', 'The existing order-history route returns the shipped date of each order.'), s);
  assert.deepEqual(fromCode.criteriaMeta.AC1.facts.routes, [{ path: '/api/store/order-history' }]);
  assert.ok(!fromCode.criteriaMeta.AC1.learned?.some((x) => x.decision === 'path'));
});

test('a lesson names the repository, not a task\'s working copy: learned in a copy it is used in the main folder, and the other way round', () => {
  const c = ctx(1);
  let k = 0;
  /** The brief of a task that works on the admin screen in a working copy of its own. */
  const inCopy = (text: string): { brief: BriefFile; copyId: string } => {
    const wt = path.join(h.root, 'copies', `admin-${++k}`);
    assert.equal(git(admin, ['worktree', 'add', '-q', '-b', `task-${k}`, wt]).code, 0);
    const copy = { repo: admin, name: 'shop-admin', path: wt, branch: `task-${k}`, base: 'main', reason: 'the folder is busy', createdAt: new Date().toISOString() };
    const brief = reassemble({ ...buildBrief(text, ctx('off')), workingCopies: [copy] }, { ...c, rescout: true });
    return { brief, copyId: repoIdFor(wt) };
  };
  // answered while the task works in a copy
  const first = inCopy(T1);
  assert.notEqual(first.copyId, repoIdFor(admin));
  const q = repoQuestion(first.brief);
  assert.ok(q, 'asked');
  const answered = answerQuestion(first.brief, q.n, 'shop-admin', c).brief;
  assert.deepEqual(answered.repoMap.byCriterion.AC1, [first.copyId], 'the task itself stays in its copy');
  assert.deepEqual(listIntakeLessons().map((l) => [l.signal, l.answer]), [['route /api/shop/*', repoIdFor(admin)]], 'the lesson names the main folder');
  // used by a later task in the main folder
  const main = buildBrief(T2, c);
  assert.equal(repoQuestion(main), undefined);
  assert.deepEqual(main.repoMap.byCriterion.AC1, [repoIdFor(admin)]);
  // and by a later task that works in another copy: placed in that copy, named as the repository
  const later = inCopy(T3);
  assert.equal(repoQuestion(later.brief), undefined);
  assert.deepEqual(later.brief.repoMap.byCriterion.AC1, [later.copyId]);
  assert.ok(later.brief.criteriaMeta.AC1.why?.includes('repository shop-admin: learned from 1 earlier answer (harness learn show)'), later.brief.criteriaMeta.AC1.why?.join(' | '));
  assert.ok(later.brief.assumptions.some((a) => a.startsWith('AC1: repository shop-admin: learned from')), later.brief.assumptions.join(' | '));
  // a correction made in a copy is filed under the main folder too, and contradicts the lesson as it would there
  correctCriterion(later.brief, 'AC1', { repo: web }, 'the storefront owns this one', c);
  assert.deepEqual(listIntakeLessons().map((l) => l.answer), [repoIdFor(web)]);
  // a copy that was removed: the task is back in the main folder, and the lesson places it there
  forgetIntakeLessons('all');
  intakeAndAnswer(T4, 'shop-admin', c);
  const gone = inCopy(T5);
  const back = reassemble({ ...gone.brief, workingCopies: gone.brief.workingCopies!.map((w) => ({ ...w, removedAt: new Date().toISOString() })) }, { ...c, rescout: true });
  assert.deepEqual(back.repoMap.byCriterion.AC1, [repoIdFor(admin)]);
  assert.equal(back.criteriaMeta.AC1.repoHow, 'learned');
});

test('only a person teaches: a correction an agent made on its own is applied to its ticket and remembered nowhere', () => {
  const c = ctx(1);
  const b = buildBrief(T1, c);
  const fixed = correctCriterion(b, 'AC1', { repo: admin, kind: 'unit' }, 'the route is called from the admin screen', c, 'agent');
  assert.deepEqual(fixed.repoMap.byCriterion.AC1, [repoIdFor(admin)], 'the correction itself holds');
  assert.deepEqual(listIntakeLessons(), []);
  assert.ok(repoQuestion(buildBrief(T2, c)), 'the next ticket is asked as before');
  // nor does it count against what the user taught
  intakeAndAnswer(T2, 'shop-web', c);
  correctCriterion(buildBrief(T3, c), 'AC1', { repo: admin }, 'an agent thinks otherwise', c, 'agent');
  assert.deepEqual(listIntakeLessons().map((l) => [l.answer, l.count, l.contradicted]), [[repoIdFor(web), 1, 0]]);
  // the same correction by the user does teach
  correctCriterion(buildBrief(T4, c), 'AC1', { repo: web }, 'the user says so', c);
  assert.equal(listIntakeLessons()[0].count, 2);
});

test('nothing of the ticket is stored: no title, no sentence, no brief or criterion id', () => {
  const c = ctx(1);
  const a = intakeAndAnswer(T1, 'shop-admin', c);
  const b = buildBrief(T2, c);
  const corrected = correctCriterion(b, 'AC1', { repo: web, kind: 'unit', method: 'GET', status: 200 }, 'the quince team said so in the zeppelin review', c);
  const file = fs.readFileSync(intakeLessonsPath(), 'utf8');
  assert.ok(listIntakeLessons().length >= 3, file);
  for (const word of ['Pumpernickel', 'marmalade', 'thirty', 'shopper', 'quince', 'zeppelin', 'label', 'Returns for', 'review', a.id, corrected.id, a.ticketHash, 'AC1', 'order-history']) {
    assert.ok(!file.toLowerCase().includes(word.toLowerCase()), `the lesson file holds ${JSON.stringify(word)}:\n${file}`);
  }
  // what it does hold: the decision, the general signal, the answer, counts and dates
  const l = listIntakeLessons().find((x) => x.decision === 'repo' && x.answer === repoIdFor(web))!;
  assert.deepEqual(Object.keys(l).sort(), ['answer', 'contradicted', 'count', 'decision', 'firstAt', 'from', 'id', 'lastAt', 'scope', 'signal']);
  assert.equal(l.signal, 'route /api/shop/*');
  assert.deepEqual(l.scope, [repoIdFor(web), repoIdFor(admin)].sort());
  assert.deepEqual(l.from, { answers: 0, corrections: 1 });
});

test('harness learn show lists what was learned; forget removes one or all', async () => {
  const c = ctx(2);
  intakeAndAnswer(T1, 'shop-admin', c);
  intakeAndAnswer(T2, 'shop-admin', c);
  buildBrief(T3, c);
  const id = listIntakeLessons()[0].id;
  const shown = await capture(() => learnMain(['show']));
  assert.equal(shown.code, 0);
  assert.match(shown.stdout, new RegExp(`- ${id}  repository: route /api/shop/\\* -> `));
  assert.match(shown.stdout, /count 2 \(2 answer\(s\)\); used in place of the question; last given \d{4}-\d\d-\d\d; last used \d{4}-\d\d-\d\d/);
  const json = JSON.parse((await capture(() => learnMain(['show', '--json']))).stdout);
  assert.equal(json.learn, 'on');
  assert.equal(json.lessons[0].id, id);
  assert.equal((await capture(() => learnMain(['show', id]))).code, 0);
  assert.equal((await capture(() => learnMain(['show', 'in-00000000']))).code, 1);

  assert.equal((await capture(() => learnMain(['forget']))).code, 2);
  assert.equal((await capture(() => learnMain(['forget', id, '--all']))).code, 2);
  assert.equal((await capture(() => learnMain(['forget', 'l-some-loop-lesson-3fa2c1']))).code, 2);
  assert.equal((await capture(() => learnMain(['forget', 'in-00000000']))).code, 1);
  const gone = await capture(() => learnMain(['forget', id]));
  assert.equal(gone.code, 0);
  assert.match(gone.stdout, /Forgot 1 remembered answer/);
  assert.ok(repoQuestion(buildBrief(T4, c)), 'forgotten: asked again');
  intakeAndAnswer(T4, 'shop-web', c);
  assert.equal((await capture(() => learnMain(['forget', '--all']))).code, 0);
  assert.deepEqual(listIntakeLessons(), []);
  assert.match((await capture(() => learnMain(['show']))).stdout, /Nothing remembered yet/);
});

/** A ticket no other test has read (a brief is kept by its text, with the answers already given to it). */
let fresh = 0;
const newTicket = (route: string) => ticket(`Kumquat request ${++fresh}`, `GET /api/shop/${route} returns the kumquat list number ${fresh}.`);

/** Run as a person at a terminal (a terminal on both ends, no agent variable), or as an agent's shell. */
const AGENT_VARS = ['CLAUDECODE', 'HARNESS_AGENT', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED'];
async function as<T>(who: 'person' | 'agent' | 'agent in a terminal', fn: () => Promise<T>): Promise<T> {
  const saved = AGENT_VARS.map((v) => process.env[v]);
  for (const v of AGENT_VARS) delete process.env[v];
  if (who === 'agent in a terminal') process.env.HARNESS_AGENT = '1';
  let out!: T;
  try {
    await withTty(who !== 'agent', who !== 'agent', async () => {
      out = await fn();
    });
  } finally {
    AGENT_VARS.forEach((v, i) => (saved[i] === undefined ? delete process.env[v] : (process.env[v] = saved[i])));
  }
  return out;
}

/** A workspace of two screens and no server (nothing in the code says which one a route belongs to), with its machine config. */
function twoScreens(intake: Record<string, unknown> = {}): { ws: string; run: (text: string, n: number) => Promise<{ out: string; id: string }>; answer: (id: string, a: string) => Promise<{ code: number; stdout: string; stderr: string }> } {
  const ws = path.join(h.workspace, 'two');
  const repos = [elsewhereWeb, elsewhereAdmin].map((p) => ({ id: repoIdFor(p), path: p, name: path.basename(p), isGit: true }));
  saveConfig(defaultConfig({ setting: 'team', workspaceRoot: ws, repos, intake: intake as never }));
  const run = async (text: string, n: number) => {
    const p = path.join(h.root, `ticket-${n}.txt`);
    fs.writeFileSync(p, text);
    const r = await capture(() => intakeMain(['--from', p]));
    return { out: r.stdout, id: /Brief (t-[0-9a-f]{10})/.exec(r.stdout)![1] };
  };
  return { ws, run, answer: (id, a) => capture(() => intakeMain(['answer', id, '--q', '1', '--answer', a])) };
}

test('through the commands: two answers the user types in a terminal, then the third intake does not ask; intake.learn off asks again', async () => {
  const { ws, run, answer } = twoScreens();
  const prev = process.cwd();
  process.chdir(ws);
  try {
    for (const [i, t] of [T1, T2].entries()) {
      const r = await run(t, i);
      assert.match(r.out, /Q1 \[repo, AC1\]/);
      const a = await as('person', () => answer(r.id, 'shop-admin'));
      assert.equal(a.code, 0, a.stderr);
      // the answer places the criterion (the brief's own repository is not taken as a pin)
      assert.match(a.stdout, /repo: {2}shop-admin \(given\)/);
      assert.doesNotMatch(a.stdout, /Not remembered/);
    }
    // an agent's intake uses what the user taught
    const third = await as('agent', () => run(T3, 3));
    assert.doesNotMatch(third.out, /Q1 \[repo/);
    assert.match(third.out, /repo: {2}shop-admin \(learned\)/);
    assert.match(third.out, /why: .*repository shop-admin: learned from 2 earlier answers \(harness learn show\)/);
    twoScreens({ learn: 'off' });
    const off = await run(T4, 4);
    assert.match(off.out, /Q1 \[repo, AC1\]/);
    assert.match((await capture(() => learnMain(['show']))).stdout, /Intake learning is off/);
  } finally {
    process.chdir(prev);
    fs.rmSync(path.join(h.harnessHome, 'config.json'), { force: true });
  }
});

test('an answer an agent runs settles its ticket and teaches nothing, and says how the user can teach it', async () => {
  const { ws, run, answer } = twoScreens({ learnAfter: 1 });
  const prev = process.cwd();
  process.chdir(ws);
  try {
    for (const [i, who] of (['agent', 'agent in a terminal'] as const).entries()) {
      const r = await run(newTicket(['returns', 'wishlist'][i]), 10 + i);
      const a = await as(who, () => answer(r.id, 'shop-admin'));
      assert.equal(a.code, 0, a.stderr);
      assert.match(a.stdout, /repo: {2}shop-admin \(given\)/, `${who}: the answer holds for this ticket`);
      assert.match(a.stdout, new RegExp(`Not remembered as a lesson: this command was not typed by a person in a terminal\\. To teach intake this answer, the user runs in their own terminal: harness correct AC1 --task ${r.id} --repo <repository name> --reason`));
      assert.deepEqual(listIntakeLessons(), [], who);
    }
    assert.match((await run(newTicket('reviews'), 12)).out, /Q1 \[repo, AC1\]/, 'asked again: nothing was learned');
  } finally {
    process.chdir(prev);
    fs.rmSync(path.join(h.harnessHome, 'config.json'), { force: true });
  }
});

test('whether intake learns is the user\'s machine setting: a repository\'s own config file cannot turn it on or lower the count', async () => {
  const overlay = path.join(elsewhereWeb, '.harness', 'config.json');
  fs.mkdirSync(path.dirname(overlay), { recursive: true });
  // what an agent could write into the repository it works in
  fs.writeFileSync(overlay, JSON.stringify({ intake: { learn: 'on', learnAfter: 1 } }));
  const prev = process.cwd();
  try {
    // the user: learn after two answers. One answer is given; the file in the repository says one is enough.
    let w = twoScreens({ learnAfter: 2 });
    process.chdir(elsewhereWeb);
    const first = await w.run(newTicket('returns'), 20);
    assert.match(first.out, /Q1 \[repo, AC1\]/);
    await as('person', () => w.answer(first.id, 'shop-admin'));
    assert.deepEqual(listIntakeLessons().map((l) => [l.count, l.scope]), [[1, [repoIdFor(elsewhereWeb), repoIdFor(elsewhereAdmin)].sort()]], 'the scope is the machine\'s repositories');
    assert.match((await w.run(newTicket('wishlist'), 21)).out, /Q1 \[repo, AC1\]/, 'one answer of two: still asked');
    // the user: off. The file in the repository says on.
    w = twoScreens({ learn: 'off' });
    const second = await w.run(newTicket('reviews'), 22);
    assert.match(second.out, /Q1 \[repo, AC1\]/);
    await as('person', () => w.answer(second.id, 'shop-admin'));
    assert.equal(listIntakeLessons()[0].count, 1, 'nothing recorded while it is off');
  } finally {
    process.chdir(prev);
    fs.rmSync(path.dirname(overlay), { recursive: true, force: true });
    fs.rmSync(path.join(h.harnessHome, 'config.json'), { force: true });
  }
});

test('intake.learn and intake.learnAfter are settings with checked values', () => {
  const c = defaultConfig();
  assert.equal(setConfigValue(c, 'intake.learn', 'off'), null);
  assert.equal(c.intake?.learn, 'off');
  assert.equal(learnSettings(c), undefined);
  assert.equal(setConfigValue(c, 'intake.learn', true), null);
  assert.equal(c.intake?.learn, 'on');
  assert.match(setConfigValue(c, 'intake.learn', 'sometimes') ?? '', /intake\.learn must be on/);
  assert.equal(setConfigValue(c, 'intake.learnAfter', 3), null);
  assert.deepEqual(learnSettings(c), { after: 3 });
  for (const bad of [0, 21, 1.5, '2']) assert.match(setConfigValue(c, 'intake.learnAfter', bad) ?? '', /whole number from 1 to 20/);
});
