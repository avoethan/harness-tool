/**
 * A path, a method word, "table", "column" and "header" each have a meaning outside the API and the database:
 * a page of the client, an order about the code, a table on a screen, a column of a file. Invented examples
 * (a florist, a cinema, a swimming pool).
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildBrief } from '../../../src/intake/brief';
import { classifyKind, extractFacts, methodForProse, pickTicketEndpoint, applyTicketEndpoint, type TicketEndpoint } from '../../../src/intake/classify';

const kind = (t: string) => classifyKind(t).kind;
const one = (t: string) => buildBrief(`Title: Change\n\nAcceptance Criteria:\n- ${t}\n`, { config: { repos: [] }, noScout: true });
const cmd = (t: string) => one(t).criteria[0].check?.command ?? '';
const routes = (t: string) => extractFacts(t).routes.map((r) => `${r.method ?? '-'} ${r.path}`);

test('a method word that orders a change to the code is not a request', () => {
  for (const t of ['DELETE the route /api/bouquets/legacy from the server', 'Delete the endpoint /api/bouquets/legacy from the router']) {
    assert.deepEqual(routes(t).filter((r) => !r.startsWith('-')), [], t);
    assert.equal(kind(t), 'unit', t);
  }
  assert.deepEqual(routes('DELETE /api/bouquets/7 returns 204'), ['DELETE /api/bouquets/7']);
});

test('a bare path that is a page, or something typed, is not an API route', () => {
  for (const t of [
    'The /basket page returns the customer to /bouquets when the basket is empty',
    '/basket shows "Nothing here yet" with a link to /bouquets',
    'Choosing a film opens /films/12/seats',
    'After payment the customer is redirected to /thanks',
    'Typing /refund in the chat box opens the refund form',
  ]) {
    assert.deepEqual(routes(t), [], t);
    assert.notEqual(kind(t), 'api', t);
  }
  // the page is still a search term for the code
  assert.ok(extractFacts('Choosing a film opens /films/12/seats').paths.includes('/films/12/seats'));
  // an API path stays a route, whatever stands around it
  assert.deepEqual(routes('/api/films returns the films of this week'), ['- /api/films']);
  assert.deepEqual(routes('The page calls /api/films once'), ['- /api/films']);
});

test('"header" is a response header only beside a request, a response or a header name', () => {
  assert.notEqual(kind('The header search box keeps the last search'), 'api');
  assert.equal(kind('The response header Cache-Control is no-store'), 'api');
});

test('a screen that calls a route is a screen criterion', () => {
  assert.equal(kind('Clicking Search calls /api/films/search once, not on every keystroke'), 'ui-artifact');
  assert.equal(kind('Pressing Enter in the search box submits the search'), 'ui-artifact');
});

test('a column of a response or a file, and a table on a screen, are not the database', () => {
  for (const t of ['Add a column `ends_at` to the screenings list response', 'The export file has a column `lane` in the CSV', 'The bookings table in the web app shows it as "Ends"']) {
    const f = extractFacts(t);
    assert.deepEqual([f.tables, f.columns], [[], []], t);
    assert.notEqual(kind(t), 'db', t);
  }
  assert.equal(kind('The bookings table in the web app shows it as "Ends"'), 'ui-artifact');
  assert.equal(kind('The file has one row per booking with the swimmer name'), 'unit');
  // the database, when the sentence says so
  assert.equal(kind('Add a nullable column `ends_at` to the screenings table'), 'db');
  // a field of a GraphQL type is not table.column
  assert.deepEqual(extractFacts('The `Film.rating` field is returned by the films query').columns, []);
});

test('adding a field to an answer is a read: GET, and 200 for a POST that creates nothing', () => {
  assert.equal(methodForProse('Add a `total` count to the screenings list response', { routes: [] }).method, 'GET');
  assert.match(cmd('POST /api/films/search returns the matching films'), /--expect-status 200/);
  assert.match(cmd('POST /api/screenings/search adds a `total` count to its response'), /--expect-status 200/);
  assert.match(cmd('POST /api/bookings creates a booking'), /--expect-status 201/);
});

test('a full URL with no method is a route, and so is a row of an endpoint table', () => {
  assert.deepEqual(routes('https://pool.example.test/api/lanes/{id} returns the lane'), ['- /api/lanes/{id}']);
  assert.deepEqual(routes('| GET | /api/lanes/:id/slots | free slots of a lane |'), ['GET /api/lanes/:id/slots']);
});

test('a time is a limit on the answer only when the sentence is about speed', () => {
  assert.doesNotMatch(cmd('GET /api/lanes is cached for 60 seconds'), /p95|60000/);
  assert.match(cmd('GET /api/lanes is cached for 60 seconds'), /--expect-status 200/);
  assert.match(cmd('GET /api/lanes responds within 300 ms'), /--expect-p95-ms 300/);
});

test('"has a visible label" asks for no wording; a text to show with no words given does', () => {
  assert.equal(one('Every field of the booking form has a visible label').questionDetails.length, 0);
  assert.ok(one('The booking form shows an error message when the lane is full').questionDetails.some((q) => /wording|text|message/i.test(q.text)));
});

test('a noun that is only sometimes a screen does not make a behaviour sentence a screen', () => {
  for (const t of ['The reset link expires after 30 minutes', 'The confirmation email contains the ticket link']) assert.equal(kind(t), 'unit', t);
  for (const t of ['The poster image is hidden on small phones', 'A sold-out screening shows a "Sold out" badge', 'The lane card is greyed out when the lane is closed']) assert.equal(kind(t), 'ui-artifact', t);
  // something in code that is "visible" is not a screen
  assert.notEqual(kind('The `visible` flag is hidden from the helper output'), 'ui-artifact');
});

const POST: TicketEndpoint = { method: 'POST', path: '/api/bookings', params: [] };
const GET: TicketEndpoint = { method: 'GET', path: '/api/bookings', params: [] };

test('what a list holds is the answer of the one read of the ticket; a conflict belongs to its one write', () => {
  assert.deepEqual(pickTicketEndpoint('The bookings list only contains future bookings', {}, [POST, GET]), { ep: GET, by: 'wording' });
  assert.deepEqual(pickTicketEndpoint('Booking a lane twice answers 409', {}, [GET, POST]), { ep: POST, by: 'wording' });
  const t = 'Each booking has an `overdue` boolean';
  assert.equal(applyTicketEndpoint(t, extractFacts(t), [GET])?.routes[0].path, '/api/bookings');
});

test('the columns of a file are not database columns', () => {
  const t = 'The file has the columns `swimmer`, `lane` and `time`';
  assert.deepEqual(extractFacts(t).columns, []);
  assert.notEqual(kind(t), 'db');
});

test('a field an item is said to have is read from the one read of the ticket, not asked about', () => {
  assert.deepEqual(pickTicketEndpoint('The booking has a `paidUntil` field', {}, [POST, GET]), { ep: GET, by: 'wording' });
});

test('words shown to a person make a screen criterion; a function named with where it lives stays a function', () => {
  assert.equal(kind('The till shows the reduced price with the note "Weekly maximum reached"'), 'ui-artifact');
  const t = '`weeklyCap` in the prices library returns 30.00 for an adult';
  assert.equal(applyTicketEndpoint(t, extractFacts(t), [POST]), undefined);
});
