/**
 * Stress corpus for ticket intake: invented repositories and, per invented ticket (tickets.txt), what a careful
 * person would expect the brief to say. The expectations were written before the first run and are not tuned to
 * what the code does. Nothing here names a real company or product.
 *
 * Not part of the unit suite (test/run.ts lists unit, acceptance, behaviour, safety). Run it with
 *   npm run build && node dist/test/stress/run-stress.js
 */

export type Files = Record<string, string>;
export type Kind = 'api' | 'ui' | 'db' | 'unit' | 'nonfunctional' | 'untestable';

export interface Exp {
  /** The kind, or the kinds a careful person would accept. */
  kind: Kind | Kind[];
  /** Compared only when the brief built an HTTP check. */
  method?: string;
  /** One path or the accepted ones; parameters and the query string are ignored in the comparison. */
  path?: string | string[];
  status?: number | number[];
  /** The repository's name (the folder name). */
  repo?: string;
}

export interface Case {
  id: string;
  /** What the ticket's shape stresses. */
  shape: string;
  /** Repository names, in the order they are configured (a client first where there is one). */
  repos: string[];
  /** Number of criteria (or the accepted numbers). */
  count: number | number[];
  criteria: Exp[];
  /** Questions a careful person would still accept (default 0: the goal is no stop). */
  maxQuestions?: number;
}

// ---------------------------------------------------------------------------
// Invented repositories
// ---------------------------------------------------------------------------

const pkg = (name: string, test: string) => JSON.stringify({ name, scripts: { test } });

export const REPOS: Record<string, Files> = {
  // Express server, routers mounted by path
  'shop-api': {
    'package.json': pkg('shop-api', 'mocha'),
    'README.md': '# shop-api\n\nThe legacy coupons endpoint is kept for old apps.\n',
    'src/app.js': [
      "const express = require('express');",
      'const app = express();',
      "app.use('/api/orders', require('./routes/orders'));",
      "app.use('/api/cart', require('./routes/cart'));",
      "app.use('/api/shop', require('./routes/history'));",
      "app.use('/api/products', require('./routes/products'));",
      "app.use('/api/coupons', require('./routes/coupons'));",
      'module.exports = app;',
      '',
    ].join('\n'),
    'src/routes/orders.js': [
      "const router = require('express').Router();",
      "router.get('/', list);",
      "router.get('/summary', summary);",
      "router.get('/export', exportOrders);",
      "router.post('/search', search);",
      "router.get('/:id', one);",
      "router.post('/', create);",
      "router.delete('/:id', remove);",
      'module.exports = router;',
      '',
    ].join('\n'),
    'src/routes/cart.js': [
      "const router = require('express').Router();",
      "const { lineTotal } = require('../cart/total');",
      "router.get('/', content);",
      "router.post('/items', addItem);",
      "router.patch('/items/:id', setQuantity);",
      "router.delete('/items/:id', removeItem);",
      'module.exports = router;',
      '',
    ].join('\n'),
    'src/cart/total.js': 'exports.lineTotal = (price, qty) => Math.round(price * qty * 100) / 100;\n',
    'src/routes/history.js': "const router = require('express').Router();\nrouter.post('/order-history', list);\nmodule.exports = router;\n",
    'src/routes/products.js': "const router = require('express').Router();\nrouter.get('/', list);\nmodule.exports = router;\n",
    'src/routes/coupons.js': "const router = require('express').Router();\nrouter.get('/legacy', legacy);\nmodule.exports = router;\n",
    'src/middleware/rateLimit.js': 'module.exports = function rateLimit(req, res, next) { next(); };\n',
    'src/events.js': "const bus = require('./bus');\nexports.markShipped = (order) => bus.publish('order.shipped', { id: order.id });\n",
    'config/default.json': '{ "SESSION_TTL_MINUTES": 60 }\n',
    'migrations/001_orders.sql': 'create table orders (id int primary key, total numeric, status text);\ncreate table shoppers (id int primary key, email text);\n',
    'test/orders.test.js': "describe('orders', () => { it('lists', () => request(app).get('/api/orders').expect(200)); });\n",
  },
  // React client of shop-api
  'shop-web': {
    'package.json': pkg('shop-web', 'jest'),
    'README.md': '# shop-web\n',
    'src/api/orders.ts': [
      "export const listOrders = () => fetch('/api/orders');",
      "export const searchOrders = (q) => fetch('/api/orders/search', { method: 'POST', body: JSON.stringify(q) });",
      'export const getOrder = (id) => fetch(`/api/orders/${id}`);',
      "export const summary = () => fetch('/api/orders/summary');",
      "export const history = (tab) => fetch('/api/shop/order-history', { method: 'POST', body: JSON.stringify({ tab }) });",
      '',
    ].join('\n'),
    'src/api/cart.ts': "export const getCart = () => fetch('/api/cart');\n",
    'src/api/products.ts': "export const listProducts = () => fetch('/api/products');\n",
    'src/pages/AccountPage.tsx': 'export const AccountPage = () => null;\n',
    'src/pages/OrderHistoryPage.tsx': 'export const OrderHistoryPage = () => null;\n',
    'src/pages/CheckoutPage.tsx': 'export const CheckoutPage = () => null;\n',
    'src/router.tsx': "export const routes = [{ path: '/checkout' }, { path: '/cart' }, { path: '/products' }, { path: '/orders/:id' }];\n",
    'src/__tests__/orders.test.ts': "test('summary', async () => { mockFetch('/api/orders/summary', { totalSpent: 1 }); });\n",
  },
  'shop-shared': {
    'package.json': pkg('@shop/shared', 'vitest run'),
    'src/validators.ts': 'export function isValidPostcode(code: string, country: string): boolean { return code.length > 3; }\n',
    'src/index.ts': "export * from './validators';\n",
  },
  'shop-mailer': {
    'package.json': pkg('shop-mailer', 'mocha'),
    'src/consumers/shipped.js': "const bus = require('../bus');\nbus.on('order.shipped', sendShippedEmail);\nfunction sendShippedEmail(evt) {}\n",
  },

  // NestJS server
  'library-api': {
    'package.json': pkg('library-api', 'jest'),
    'src/main.ts': "import { NestFactory } from '@nestjs/core';\nasync function bootstrap() { const app = await NestFactory.create(AppModule); app.setGlobalPrefix('api'); await app.listen(3000); }\nbootstrap();\n",
    'src/loans/loans.controller.ts': [
      "import { Controller, Get, Post, Delete, Param } from '@nestjs/common';",
      "@Controller('loans')",
      'export class LoansController {',
      '  @Get() list() {}',
      "  @Get('export') export() {}",
      "  @Get(':id') one(@Param('id') id: string) {}",
      "  @Get(':id/renewals') renewals(@Param('id') id: string) {}",
      "  @Post(':id/renew') renew(@Param('id') id: string) {}",
      '  @Post() create() {}',
      "  @Delete(':id') remove(@Param('id') id: string) {}",
      '}',
      '',
    ].join('\n'),
    'src/books/books.controller.ts': [
      "import { Controller, Get, Post, Delete, Param } from '@nestjs/common';",
      "@Controller('books')",
      'export class BooksController {',
      '  @Get() list() {}',
      "  @Post('search') search() {}",
      "  @Get(':id') one(@Param('id') id: string) {}",
      "  @Get(':bookId/copies') copies() {}",
      "  @Get(':bookId/copies/:copyId') copy() {}",
      "  @Delete(':id') remove(@Param('id') id: string) {}",
      '}',
      '',
    ].join('\n'),
    'migrations/001_init.sql': 'create table books (id int primary key, title text);\ncreate table loans (id int primary key, book_id int, reader_id int);\ncreate table reservations (id int primary key, book_id int, reader_id int, status text);\n',
    'test/loans.e2e-spec.ts': "it('lists loans', () => request(app.getHttpServer()).get('/api/loans').expect(200));\n",
  },
  // Vue client of the library servers
  'library-web': {
    'package.json': pkg('library-web', 'vitest run'),
    'src/services/loans.ts': "import axios from 'axios';\nexport const listLoans = () => axios.get('/api/loans');\nexport const getLoan = (id) => axios.get(`/api/loans/${id}`);\n",
    'src/services/books.ts': "import axios from 'axios';\nexport const searchBooks = (q) => axios.post('/api/books/search', q);\nexport const getBook = (id) => axios.get(`/api/books/${id}`);\n",
    'src/views/LoansView.vue': '<template><table class="loans"></table></template>\n',
    'src/views/BookView.vue': '<template><div></div></template>\n',
  },
  // Spring server
  'library-java': {
    'pom.xml': '<project><artifactId>library-java</artifactId></project>\n',
    'src/main/java/lib/BookController.java': [
      'package lib;',
      '@RestController',
      '@RequestMapping("/api/books")',
      'public class BookController {',
      '  @GetMapping("/{id}") public Book one(@PathVariable long id) { return null; }',
      '  @PostMapping("/search") public List<Book> search(@RequestBody Query q) { return null; }',
      '}',
      '',
    ].join('\n'),
    'src/main/resources/schema.sql': 'create table books (id bigint primary key, title varchar(200));\n',
    'src/test/java/lib/BookControllerTest.java': 'class BookControllerTest { @Test void search() { mvc.perform(post("/api/books/search")); } }\n',
  },
  // Express server with a route under a parameter
  'library-lists': {
    'package.json': pkg('library-lists', 'mocha'),
    'src/app.js': "const express = require('express');\nconst app = express();\napp.use('/api/readers', require('./routes/lists'));\nmodule.exports = app;\n",
    'src/routes/lists.js': "const router = require('express').Router();\nrouter.get('/:id/reading-list', readingList);\nmodule.exports = router;\n",
  },
  // GraphQL server
  'library-graph': {
    'package.json': pkg('library-graph', 'jest'),
    'src/schema.graphql': 'type Book { id: ID! title: String! genre: String }\ntype Query { books: [Book!]! }\ntype Mutation { borrowBook(bookId: ID!): Loan }\n',
    'src/resolvers.ts': 'export const resolvers = { Query: { books: () => [] }, Mutation: { borrowBook: () => null } };\n',
    'src/server.ts': "import { ApolloServer } from '@apollo/server';\napp.use('/graphql', middleware(server));\n",
  },

  // Fastify server, plugins registered with a prefix
  'clinic-api': {
    'package.json': pkg('clinic-api', 'node --test'),
    'src/server.js': [
      "const fastify = require('fastify')();",
      "fastify.register(require('./routes/appointments'), { prefix: '/api/appointments' });",
      "fastify.register(require('./routes/history'), { prefix: '/api/patients' });",
      'fastify.listen({ port: 3000 });',
      '',
    ].join('\n'),
    'src/routes/appointments.js': [
      'module.exports = async function (fastify) {',
      "  fastify.get('/', list);",
      "  fastify.post('/', create);",
      "  fastify.get('/:id', one);",
      "  fastify.patch('/:id', reschedule);",
      "  fastify.delete('/:id', cancel);",
      '};',
      '',
    ].join('\n'),
    'src/routes/history.js': "module.exports = async function (fastify) {\n  fastify.get('/appointment-history', history);\n};\n",
    'migrations/001_appointments.sql': 'create table appointments (id int primary key, slot_id int, patient_id int);\n',
  },
  // Next.js app: pages, API routes of its own, and a client of clinic-api
  'clinic-portal': {
    'package.json': pkg('clinic-portal', 'jest'),
    'pages/api/slots.ts': "export default function handler(req, res) { if (req.method === 'GET') res.json([]); }\n",
    'app/api/bookings/route.ts': 'export async function POST(request: Request) { return Response.json({}, { status: 201 }); }\n',
    'app/bookings/page.tsx': 'export default function BookingPage() { return null; }\n',
    'lib/api.ts': "export const appointments = () => fetch('/api/appointments');\nexport const history = () => fetch('/api/patients/appointment-history');\n",
  },
  // Flask server
  'clinic-py': {
    'requirements.txt': 'flask==3.0.0\npytest==8.0.0\n',
    'app/__init__.py': "from flask import Flask\nfrom .routes import bp\n\ndef create_app():\n    app = Flask(__name__)\n    app.register_blueprint(bp)\n    return app\n",
    'app/routes.py': [
      'from flask import Blueprint, jsonify',
      "bp = Blueprint('api', __name__, url_prefix='/api')",
      '',
      "@bp.get('/doctors')",
      'def doctors():',
      '    return jsonify([])',
      '',
      "@bp.route('/appointments/<int:appt_id>/cancel', methods=['POST'])",
      'def cancel(appt_id):',
      "    return '', 204",
      '',
      "@bp.get('/clinics/<int:clinic_id>')",
      'def clinic(clinic_id):',
      '    return jsonify({})',
      '',
    ].join('\n'),
    'tests/test_doctors.py': "def test_doctors(client):\n    assert client.get('/api/doctors').status_code == 200\n",
  },
  // JS client of clinic-py
  'clinic-app': {
    'package.json': pkg('clinic-app', 'jest'),
    'src/api.js': "export const doctors = () => fetch('/api/doctors');\nexport const cancel = (id) => fetch(`/api/appointments/${id}/cancel`, { method: 'POST' });\nexport const clinic = (id) => fetch(`/api/clinics/${id}`);\n",
    'src/screens/Doctors.jsx': 'export const Doctors = () => null;\n',
  },
  'clinic-bot': {
    'package.json': pkg('clinic-bot', 'node --test'),
    'src/bot.js': "exports.onMessage = (text) => (text.startsWith('/') ? 'Unknown command' : null);\n",
  },

  // Monorepo with packages, and a documentation repository beside it
  bookshop: {
    'package.json': JSON.stringify({ name: 'bookshop', private: true, workspaces: ['packages/*'], scripts: { test: 'vitest run' } }),
    'packages/api/package.json': pkg('@bookshop/api', 'vitest run'),
    'packages/api/src/app.js': "const express = require('express');\nconst app = express();\napp.use('/api', require('./routes/stock'));\nmodule.exports = app;\n",
    'packages/api/src/routes/stock.js': "const router = require('express').Router();\nrouter.get('/stock/:isbn', stock);\nmodule.exports = router;\n",
    'packages/web/package.json': pkg('@bookshop/web', 'vitest run'),
    'packages/web/src/StockBadge.tsx': 'export const StockBadge = ({ isbn }) => { fetch(`/api/stock/${isbn}`); return null; };\n',
    'packages/shared/package.json': pkg('@bookshop/shared', 'vitest run'),
    'packages/shared/src/isbn.ts': 'export function formatIsbn(isbn: string): string { return isbn; }\n',
  },
  'bookshop-docs': {
    'README.md': '# bookshop-docs\n',
    'docs/api.md': '# API\n\n`GET /api/stock/:isbn` returns the stock of one book.\n',
  },

  // Three repositories around one shared validator
  'stock-api': {
    'package.json': pkg('stock-api', 'mocha'),
    'src/server.js': "const app = require('express')();\nconst { isValidIsbn } = require('@stock/shared');\napp.post('/api/stock', (req, res) => res.status(201).end());\n",
  },
  'stock-web': {
    'package.json': pkg('stock-web', 'jest'),
    'src/StockForm.tsx': "import { isValidIsbn } from '@stock/shared';\nexport const StockForm = () => { fetch('/api/stock', { method: 'POST' }); return null; };\n",
  },
  'stock-shared': {
    'package.json': pkg('@stock/shared', 'vitest run'),
    'src/isbn.ts': 'export function isValidIsbn(isbn: string): boolean { return isbn.length === 13; }\n',
    'src/isbn.test.ts': "import { isValidIsbn } from './isbn';\ntest('length', () => expect(isValidIsbn('1')).toBe(false));\n",
  },
};

// ---------------------------------------------------------------------------
// Expectations
// ---------------------------------------------------------------------------

const e = (kind: Kind | Kind[], method?: string, path?: string | string[], status?: number | number[], repo?: string): Exp => ({
  kind,
  ...(method ? { method } : {}),
  ...(path ? { path } : {}),
  ...(status !== undefined ? { status } : {}),
  ...(repo ? { repo } : {}),
});
const api = (method: string, path: string | string[], status: number | number[], repo?: string): Exp => e('api', method, path, status, repo);
const ui = (repo?: string): Exp => e('ui', undefined, undefined, undefined, repo);
const unit = (repo?: string): Exp => e('unit', undefined, undefined, undefined, repo);

const SHOP = ['shop-web', 'shop-api'];
const LIB = ['library-web', 'library-api'];
const LIBJ = ['library-web', 'library-java'];
const CLINIC = ['clinic-portal', 'clinic-api'];
const CLINICPY = ['clinic-app', 'clinic-py'];

export const CASES: Case[] = [
  // --- how the criteria are written -------------------------------------------------------------------------------
  { id: 'T01', shape: 'numbered list; client test names the server route', repos: SHOP, count: 3, criteria: [api('GET', '/api/orders/summary', 200, 'shop-api'), api('GET', '/api/orders/summary', 401, 'shop-api'), ui('shop-web')] },
  { id: 'T02', shape: 'markdown bullets under "## Acceptance"; Notes bullets after', repos: LIB, count: 3, criteria: [api('POST', '/api/reservations', 201, 'library-api'), api('POST', '/api/reservations', 409, 'library-api'), e('db', undefined, undefined, undefined, 'library-api')] },
  { id: 'T03', shape: 'two Given/When/Then scenarios', repos: CLINIC, count: 2, criteria: [api('DELETE', '/api/appointments/:id', 204, 'clinic-api'), api('DELETE', '/api/appointments/:id', 409, 'clinic-api')] },
  { id: 'T04', shape: 'markdown table of criteria', repos: LIB, count: 3, criteria: [api('GET', '/api/loans/:id/renewals', 200, 'library-api'), api('POST', '/api/loans/:id/renew', 409, 'library-api'), e(['unit', 'api'], undefined, undefined, undefined, 'library-api')] },
  { id: 'T05', shape: 'prose paragraph under the heading; monorepo', repos: ['bookshop-docs', 'bookshop'], count: 3, criteria: [api('GET', '/api/stock/:isbn', 200, 'bookshop'), e(['api', 'unit'], 'GET', '/api/stock/:isbn', 200, 'bookshop'), ui('bookshop')] },
  { id: 'T06', shape: 'criterion with sub-bullets of fields', repos: SHOP, count: 2, criteria: [api('GET', '/api/orders/:id', 200, 'shop-api'), api('GET', '/api/orders/:id', 200, 'shop-api')] },
  { id: 'T07', shape: '"AC:" inline, one line', repos: LIB, count: 1, criteria: [api('GET', '/api/books/:id', 404, 'library-api')] },
  { id: 'T08', shape: 'checkboxes, no heading', repos: CLINIC, count: 4, criteria: [unit(), unit(), unit(), api('POST', '/api/bookings', 201, 'clinic-portal')] },
  { id: 'T09', shape: 'Jira wiki: h2., # list, {code} inside the list, {{mono}}', repos: LIB, count: 4, criteria: [api('GET', '/api/loans/export', 200, 'library-api'), e(['api', 'unit'], 'GET', '/api/loans/export', 200, 'library-api'), api('GET', '/api/loans/export', 413, 'library-api'), e(['api', 'unit'], 'GET', '/api/loans/export', 403, 'library-api')] },
  { id: 'T10', shape: 'Jira ||table|| of cases; Flask server', repos: CLINICPY, count: 3, criteria: [api('GET', '/api/doctors', 200, 'clinic-py'), api('GET', '/api/doctors', 200, 'clinic-py'), api('GET', '/api/doctors', 400, 'clinic-py')] },
  { id: 'T11', shape: 'heading "Done when"', repos: LIBJ, count: 3, criteria: [e(['nonfunctional', 'api'], 'POST', '/api/books/search', 200, 'library-java'), e('db', undefined, undefined, undefined, 'library-java'), unit()] },
  { id: 'T12', shape: 'heading "Requirements:"; Open questions after', repos: SHOP, count: 3, criteria: [ui('shop-web'), e(['api', 'db'], 'POST', '/api/orders', [200, 201], 'shop-api'), unit()] },
  { id: 'T13', shape: '"Definition of Done"; DELETE used as an English verb', repos: SHOP, count: 3, criteria: [e(['unit', 'api'], 'GET', '/api/coupons/legacy', 410, 'shop-api'), api('GET', '/api/coupons/legacy', 410, 'shop-api'), unit('shop-api')] },
  { id: 'T14', shape: 'no criteria section: prose with should/must', repos: LIB, count: 3, criteria: [api('GET', '/api/loans/:id', 200, 'library-api'), e('api', undefined, undefined, 400, 'library-api'), e(['api', 'ui', 'unit'])], maxQuestions: 1 },
  { id: 'T15', shape: 'no criteria section, no must/should', repos: LIB, count: 2, criteria: [ui('library-web'), e(['unit', 'api', 'ui'])] },
  { id: 'T16', shape: 'criteria wrapped over several lines; three repositories', repos: ['shop-web', 'shop-api', 'shop-shared'], count: 3, criteria: [api('POST', '/api/orders', 400, 'shop-api'), unit('shop-shared'), ui('shop-web')] },
  { id: 'T17', shape: 'bold labels; an unknown bold heading with bullets after the criteria', repos: CLINIC, count: 2, criteria: [api('POST', '/api/waiting-list', 201), api('POST', '/api/waiting-list', 409)] },
  { id: 'T18', shape: 'a table and a Links list in the description', repos: SHOP, count: 2, criteria: [api('GET', '/api/products/:id/prices', 200, 'shop-api'), api('GET', '/api/products/:id/prices', 404, 'shop-api')] },
  { id: 'T19', shape: 'headings with an emoji and "(must have)"; "How to test" steps after', repos: CLINIC, count: 2, criteria: [api('PATCH', '/api/appointments/:id', 200, 'clinic-api'), api('PATCH', '/api/appointments/:id', 409, 'clinic-api')] },
  { id: 'T20', shape: 'bug: steps to reproduce / expected result / actual result', repos: SHOP, count: 1, criteria: [e(['api', 'unit'], 'GET', '/api/cart', 200, 'shop-api')] },
  { id: 'T21', shape: 'bug: "Steps:", "Expected:", "Actual:" as short labels', repos: CLINIC, count: 1, criteria: [api('POST', '/api/bookings', 409, 'clinic-portal')] },
  { id: 'T22', shape: 'Jira "h2. Scope" bullets and "Out of scope"', repos: LIB, count: 2, criteria: [api('GET', '/api/readers/:id/fines', 200, 'library-api'), api('GET', '/api/readers/:id/fines', 200, 'library-api')] },
  { id: 'T23', shape: 'Jira bold heading, ** nested bullets under group names', repos: SHOP, count: 3, criteria: [api('POST', '/api/cart/save', 201, 'shop-api'), api('GET', '/api/cart/saved', 200, 'shop-api'), e('api', 'POST', '/api/cart/save', 409, 'shop-api')] },
  { id: 'T24', shape: '"Must have:" / "Nice to have:" groups', repos: CLINIC, count: 3, criteria: [api('GET', '/api/appointments', 200, 'clinic-api'), api('GET', '/api/appointments', 200, 'clinic-api'), ui('clinic-portal')] },
  { id: 'T25', shape: 'criteria inside a Jira {panel:title=Acceptance Criteria}', repos: LIB, count: 2, criteria: [api('PUT', '/api/readers/:id/block', 204, 'library-api'), api('POST', '/api/loans', 403, 'library-api')] },
  { id: 'T26', shape: 'code fence inside a numbered item; Next.js pages/api', repos: ['clinic-portal', 'clinic-py'], count: 3, criteria: [api('GET', '/api/slots', 200, 'clinic-portal'), api('GET', '/api/slots', 400, 'clinic-portal'), api('GET', '/api/slots', 200, 'clinic-portal')] },
  { id: 'T27', shape: 'a remark ("FYI ...") and "Thanks!" after the list', repos: SHOP, count: 2, criteria: [api('GET', '/api/products', 200, 'shop-api'), api('GET', '/api/products', 200, 'shop-api')] },
  { id: 'T28', shape: '"AC-1:" / "AC 3 -" labels in the body, no heading', repos: ['shop-api'], count: 3, criteria: [unit('shop-api'), api('GET', '/api/loyalty', 200, 'shop-api'), unit('shop-api')] },

  // --- verbs and statuses that mislead ----------------------------------------------------------------------------
  { id: 'T29', shape: '"the list endpoint", "Posts to the renew endpoint": no path written; NestJS', repos: LIB, count: 3, criteria: [api('GET', '/api/loans', 200, 'library-api'), api('GET', '/api/loans', 200, 'library-api'), api('POST', '/api/loans/:id/renew', 409, 'library-api')] },
  { id: 'T30', shape: 'a POST search that returns 200; "adds a total to its response"', repos: LIBJ, count: 3, criteria: [api('POST', '/api/books/search', 200, 'library-java'), api('POST', '/api/books/search', 200, 'library-java'), api('POST', '/api/books/search', 400, 'library-java')] },
  { id: 'T31', shape: 'path without a method; the code registers it as POST (Spring)', repos: LIBJ, count: 2, criteria: [api('POST', '/api/books/search', 200, 'library-java'), api('POST', '/api/books/search', 400, 'library-java')] },
  { id: 'T32', shape: '"creates a report view" (a screen); "creates no new rows" on a GET', repos: SHOP, count: 3, criteria: [ui('shop-web'), api('GET', '/api/reports/monthly', 200, 'shop-api'), e(['ui', 'unit', 'api'])] },
  { id: 'T33', shape: '"Posts are listed": the noun reads as the verb; new endpoint', repos: SHOP, count: 3, criteria: [api('GET', '/api/posts', 200, 'shop-api'), api('GET', '/api/posts', 200, 'shop-api'), api('GET', '/api/posts', 200, 'shop-api')] },
  { id: 'T34', shape: '"after ... is updated, /x returns the updated list"; "is rejected" with no code', repos: SHOP, count: 3, criteria: [api('GET', '/api/cart', 200, 'shop-api'), api('PATCH', '/api/cart/items/:id', [200, 204], 'shop-api'), api('PATCH', '/api/cart/items/:id', [400, 422], 'shop-api')] },
  { id: 'T35', shape: '"add a column to the response"; "the loans table in the web app"', repos: LIB, count: 2, criteria: [api('GET', '/api/loans', 200, 'library-api'), ui('library-web')] },
  { id: 'T36', shape: '"delete button is hidden"', repos: SHOP, count: 3, criteria: [ui('shop-web'), api('DELETE', '/api/orders/:id', 409, 'shop-api'), e(['api', 'ui', 'unit'], 'DELETE', '/api/orders/:id')] },
  { id: 'T37', shape: '"submit search"; a page URL with a query; a screen that calls an API', repos: LIBJ, count: 3, criteria: [ui('library-web'), ui('library-web'), ui('library-web')] },
  { id: 'T38', shape: 'statuses in words: "is rejected", "validation error", "succeeds"; endpoint in the title', repos: ['clinic-portal', 'clinic-py'], count: 3, criteria: [api('POST', '/api/bookings', [400, 422], 'clinic-portal'), api('POST', '/api/bookings', [400, 422], 'clinic-portal'), api('POST', '/api/bookings', [200, 201], 'clinic-portal')] },
  { id: 'T39', shape: 'statuses in words: not found / forbidden / unauthorised', repos: LIB, count: 3, criteria: [api('GET', '/api/loans/:id', 404, 'library-api'), api('GET', '/api/loans/:id', 403, 'library-api'), api('GET', '/api/loans/:id', 401, 'library-api')] },
  { id: 'T40', shape: '"is forbidden from calling DELETE ..." with a role', repos: LIB, count: 2, criteria: [api('DELETE', '/api/books/:id', 403, 'library-api'), api('DELETE', '/api/books/:id', 204, 'library-api')] },
  { id: 'T41', shape: '"AC:" then a list; "no content", "bad request"; a read after a write', repos: ['shop-api'], count: 3, criteria: [api('PUT', '/api/profile', 204, 'shop-api'), api('PUT', '/api/profile', 400, 'shop-api'), e(['api', 'unit'], 'GET', '/api/profile', 200, 'shop-api')] },
  { id: 'T42', shape: 'upload; "get 413", "gets 415"', repos: LIB, count: 3, criteria: [api('POST', '/api/books/:id/cover', 201, 'library-api'), api('POST', '/api/books/:id/cover', 413, 'library-api'), api('POST', '/api/books/:id/cover', 415, 'library-api')] },
  { id: 'T44', shape: 'endpoint only in the title; terse criteria', repos: CLINICPY, count: 4, criteria: [api('GET', '/api/doctors/:id/slots', 200, 'clinic-py'), api('GET', '/api/doctors/:id/slots', 404, 'clinic-py'), api('GET', '/api/doctors/:id/slots', 200, 'clinic-py'), e(['api', 'unit'], 'GET', '/api/doctors/:id/slots', 200, 'clinic-py')] },
  { id: 'T45', shape: 'two endpoints in the description; criteria choose by wording', repos: LIB, count: 4, criteria: [api('POST', '/api/books/:id/reviews', 201, 'library-api'), api('GET', '/api/books/:id/reviews', 200, 'library-api'), api('POST', '/api/books/:id/reviews', 422, 'library-api'), api('GET', '/api/books/:id/reviews', 200, 'library-api')] },

  // --- how the route is written -----------------------------------------------------------------------------------
  { id: 'T46', shape: 'route named by its handler (camelCase) while the path is another word', repos: SHOP, count: 2, criteria: [api('GET', '/api/orders/export', 200, 'shop-api'), api('GET', '/api/orders/export', 400, 'shop-api')] },
  { id: 'T47', shape: 'full URLs, with a query, one without a method', repos: SHOP, count: 3, criteria: [api('GET', '/api/orders', 200, 'shop-api'), api('GET', '/api/orders', 400, 'shop-api'), api('GET', '/api/orders/:id', 200, 'shop-api')] },
  { id: 'T48', shape: '{param} and :param mixed; path in quotes, glued to punctuation; query', repos: LIB, count: 3, criteria: [api('GET', '/api/books/:bookId/copies/:copyId', 404, 'library-api'), api('GET', '/api/books/:bookId/copies', 200, 'library-api'), api('GET', '/api/books/:bookId/copies', 200, 'library-api')] },
  { id: 'T49', shape: 'lower-case method in code marks; METHOD:/path; METHOD/path; an arrow before the status', repos: CLINICPY, count: 3, criteria: [api('GET', '/api/doctors', 200, 'clinic-py'), api('POST', '/api/doctors', 401, 'clinic-py'), api('DELETE', '/api/doctors/:id', 204, 'clinic-py')] },
  { id: 'T50', shape: 'one route named three ways: kebab, camelCase in code marks, snake_case', repos: ['library-web', 'library-lists'], count: 3, criteria: [api('GET', '/api/readers/:id/reading-list', 200, 'library-lists'), api('GET', '/api/readers/:id/reading-list', 404, 'library-lists'), api('GET', '/api/readers/:id/reading-list', 200, 'library-lists')] },
  { id: 'T51', shape: 'route named by a plain word ("the orders endpoint")', repos: SHOP, count: 3, criteria: [api('GET', '/api/orders', 200, 'shop-api'), api('GET', '/api/orders/:id', 200, 'shop-api'), e(['api', 'unit'], undefined, undefined, undefined, 'shop-api')] },
  { id: 'T52', shape: 'GraphQL query and mutation', repos: ['library-web', 'library-graph'], count: 3, criteria: [e(['api', 'unit'], 'POST', '/graphql', 200, 'library-graph'), e(['api', 'unit'], 'POST', '/graphql', 200, 'library-graph'), e(['api', 'unit'], 'POST', '/graphql', 200, 'library-graph')] },
  { id: 'T53', shape: 'page routes of the client (/checkout, /cart), not API routes', repos: SHOP, count: 3, criteria: [ui('shop-web'), ui('shop-web'), ui('shop-web')] },
  { id: 'T54', shape: 'slashes that are not routes: a chat command, "a /", EUR/visit, on/off, /var/log', repos: ['clinic-bot'], count: 4, criteria: [e(['unit', 'ui'], undefined, undefined, undefined, 'clinic-bot'), unit('clinic-bot'), e(['unit', 'ui'], undefined, undefined, undefined, 'clinic-bot'), unit('clinic-bot')] },
  { id: 'T55', shape: 'file paths beside a route; "still answers"; "no behaviour change"', repos: SHOP, count: 3, criteria: [unit('shop-api'), api('GET', '/api/orders', 429, 'shop-api'), unit('shop-api')] },

  // --- which repository -------------------------------------------------------------------------------------------
  { id: 'T56', shape: 'client + server + shared library; the helper is imported by all three', repos: ['stock-web', 'stock-api', 'stock-shared'], count: 3, criteria: [unit('stock-shared'), api('POST', '/api/stock', 400, 'stock-api'), ui('stock-web')] },
  { id: 'T57', shape: 'a third repository (a mailer) that consumes an event', repos: ['shop-web', 'shop-api', 'shop-mailer'], count: 3, criteria: [unit('shop-api'), unit('shop-mailer'), unit('shop-mailer')] },
  { id: 'T58', shape: 'NestJS decorators; path without a method; global prefix', repos: LIB, count: 3, criteria: [api('GET', ['/api/loans/:id/renewals', '/loans/:id/renewals'], 200, 'library-api'), api('POST', ['/api/loans/:id/renew', '/loans/:id/renew'], 409, 'library-api'), ui('library-web')] },
  { id: 'T59', shape: 'Fastify plugin with a prefix; path without a method', repos: CLINIC, count: 2, criteria: [api('POST', '/api/appointments', 400, 'clinic-api'), api('GET', '/api/appointments/:id', 200, 'clinic-api')] },
  { id: 'T60', shape: 'Next.js pages/api and app/api/route.ts; a second server beside it', repos: ['clinic-portal', 'clinic-py'], count: 3, criteria: [api('GET', '/api/slots', 200, 'clinic-portal'), api('POST', '/api/bookings', 409, 'clinic-portal'), ui('clinic-portal')] },
  { id: 'T61', shape: 'Flask server next to a JS client; methods=["POST"]', repos: CLINICPY, count: 2, criteria: [api('POST', '/api/appointments/:id/cancel', 409, 'clinic-py'), api('GET', '/api/doctors', 200, 'clinic-py')] },
  { id: 'T63', shape: 'monorepo with packages; a docs repository that quotes the route', repos: ['bookshop-docs', 'bookshop'], count: 3, criteria: [api('GET', '/api/stock/:isbn', 200, 'bookshop'), ui('bookshop'), unit('bookshop')] },

  // --- other kinds of ticket --------------------------------------------------------------------------------------
  { id: 'T64', shape: 'screen-only ticket', repos: SHOP, count: 3, criteria: [ui('shop-web'), ui('shop-web'), ui('shop-web')] },
  { id: 'T65', shape: 'database migration', repos: CLINIC, count: 3, criteria: [e('db', undefined, undefined, undefined, 'clinic-api'), e(['db', 'unit'], undefined, undefined, undefined, 'clinic-api'), e(['db', 'unit'], undefined, undefined, undefined, 'clinic-api')] },
  { id: 'T66', shape: 'configuration only', repos: SHOP, count: 3, criteria: [unit('shop-api'), unit('shop-api'), unit('shop-api')] },
  { id: 'T67', shape: 'refactor, no behaviour change', repos: SHOP, count: 3, criteria: [unit('shop-api'), e(['unit', 'api'], 'GET', '/api/cart', 200, 'shop-api'), unit('shop-api')] },
  { id: 'T68', shape: 'a measured target and a vague one', repos: LIB, count: 2, criteria: [e(['nonfunctional', 'api'], 'GET', '/api/books', undefined, 'library-api'), e(['untestable', 'ui', 'nonfunctional'])], maxQuestions: 1 },
  { id: 'T69', shape: 'accessibility of a page', repos: CLINIC, count: 3, criteria: [e(['ui', 'nonfunctional'], undefined, undefined, undefined, 'clinic-portal'), e(['ui', 'nonfunctional'], undefined, undefined, undefined, 'clinic-portal'), e(['ui', 'nonfunctional'], undefined, undefined, undefined, 'clinic-portal')] },
  { id: 'T70', shape: 'webhook: "posts to /webhooks/payments"', repos: SHOP, count: 3, criteria: [api('POST', '/webhooks/payments', 401, 'shop-api'), e(['api', 'unit', 'db'], 'POST', '/webhooks/payments', [200, 204], 'shop-api'), e(['api', 'unit'], 'POST', '/webhooks/payments', [200, 204], 'shop-api')] },
  { id: 'T71', shape: 'HTTP method words as labels of buttons and menus', repos: LIB, count: 3, criteria: [ui('library-web'), ui('library-web'), ui('library-web')] },
  { id: 'T72', shape: 'a nightly job that deletes: not a DELETE request', repos: SHOP, count: 3, criteria: [e(['unit', 'db'], undefined, undefined, undefined, 'shop-api'), e(['unit', 'db'], undefined, undefined, undefined, 'shop-api'), unit('shop-api')] },
  { id: 'T73', shape: 'the endpoints are a table in the description', repos: LIB, count: 2, criteria: [api('POST', '/api/readers/:id/fines/:fineId/pay', 409, 'library-api'), api('GET', '/api/readers/:id/fines', 200, 'library-api')] },
  { id: 'T74', shape: 'named route + fields per tab (the shape fixed last week), Jira markup, Fastify prefix', repos: CLINIC, count: 3, criteria: [api('GET', '/api/patients/appointment-history', 200, 'clinic-api'), api('GET', '/api/patients/appointment-history', 200, 'clinic-api'), api('GET', '/api/patients/appointment-history', 200, 'clinic-api')] },
  { id: 'T75', shape: 'the same, the route in plain words ("the order history API") and plain field names', repos: SHOP, count: [1, 3], criteria: [api('POST', '/api/shop/order-history', 200, 'shop-api'), api('POST', '/api/shop/order-history', 200, 'shop-api'), api('POST', '/api/shop/order-history', 200, 'shop-api')] },
  { id: 'T76', shape: 'full path without a method; Express router registers the end of it as POST', repos: SHOP, count: 2, criteria: [api('POST', '/api/orders/search', 200, 'shop-api'), api('POST', '/api/orders/search', 200, 'shop-api')] },
  { id: 'T77', shape: '"once the invoice is created" on a GET', repos: SHOP, count: 3, criteria: [api('GET', '/api/orders/:id/invoice', 200, 'shop-api'), api('GET', '/api/orders/:id/invoice', 404, 'shop-api'), ui('shop-web')] },
  { id: 'T78', shape: '"succeeds", "are rate limited"; endpoint in the description', repos: ['shop-api'], count: 3, criteria: [api('POST', '/api/password-reset', [200, 202, 204], 'shop-api'), api('POST', '/api/password-reset', 429, 'shop-api'), e(['unit', 'api'], undefined, undefined, undefined, 'shop-api')] },
  { id: 'T79', shape: 'the ticket names POST once; another criterion reads the same path', repos: SHOP, count: 3, criteria: [e(['api', 'unit'], 'POST', '/api/wishlist', [200, 201], 'shop-api'), ui('shop-web'), api('GET', '/api/wishlist', 200, 'shop-api')] },
  { id: 'T80', shape: 'heading "Checklist"', repos: SHOP, count: 3, criteria: [ui('shop-web'), e(['api', 'db'], 'POST', '/api/shoppers', [200, 201], 'shop-api'), api('GET', '/api/newsletter/recipients', 200, 'shop-api')] },
  { id: 'T82', shape: 'criteria section says "TBD"; the description holds the list', repos: SHOP, count: 3, criteria: [e(['ui', 'unit', 'api']), api('POST', '/api/gift-cards/redeem', 404, 'shop-api'), e(['api', 'unit'])], maxQuestions: 1 },
  { id: 'T83', shape: 'one line, criteria separated by semicolons', repos: CLINICPY, count: 3, criteria: [api('GET', '/api/clinics/:id', 200, 'clinic-py'), e(['api', 'unit'], 'GET', '/api/clinics/:id', 200, 'clinic-py'), api('GET', '/api/clinics/:id', 404, 'clinic-py')] },
  { id: 'T84', shape: 'numbered group with lettered sub-criteria', repos: LIB, count: 3, criteria: [api('POST', '/api/loans', 409, 'library-api'), e(['api', 'unit'], undefined, undefined, undefined, 'library-api'), unit('library-api')] },
];
