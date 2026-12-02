/**
 * What a body check may assert: a name the ticket gives in code marks or quotes, or a bare word that looks like a
 * name in code. A plain word after "returns" describes the answer; asserting it would fail a correct implementation.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { checkFor, extractFacts } from '../../../src/intake/classify';

const body = (t: string) => extractFacts(t).bodyFacts;

test('a plain word after "returns" is never a body assertion', () => {
  for (const t of [
    'GET /api/tables/free returns the free tables of that evening',
    'Requesting a menu that does not exist returns not found',
    'Dishes that are sold out return null for all three',
    'GET /api/dishes returns at most 50 dishes',
    'GET /api/dishes/search returns the matching dishes',
    'The response includes every open reservation',
    'GET /api/waiters returns nothing',
  ])
    assert.deepEqual(body(t), [], t);
  const c = checkFor('AC1', 'GET /api/tables/free returns the free tables of that evening', 'api', extractFacts('GET /api/tables/free returns the free tables of that evening'), undefined);
  assert.ok(!c.check!.command!.includes('--expect-body'), c.check!.command);
});

test('names in code marks, in quotes, or shaped like code are asserted', () => {
  assert.deepEqual(body('GET /api/bill returns the balance as `amountDue`'), ['amountDue']);
  assert.deepEqual(body('GET /api/bill returns tableNumber and tip_percent'), ['tableNumber', 'tip_percent']);
  assert.deepEqual(body('The response is 409 with the message "Table already taken"'), ['Table already taken']);
  // the terse form: one singular word with no article that ends the sentence
  assert.deepEqual(body('GET /api/bill/:id returns total'), ['total']);
  assert.deepEqual(body('GET /api/bill/:id returns early'), []);
});

test('what the request carries is not expected in the answer', () => {
  assert.deepEqual(body('POST /api/dishes/search with `{ "course": "dessert" }` returns the matching dishes'), []);
  assert.deepEqual(body('PATCH /api/reservations/:id with a new `tableId` returns 200'), []);
  assert.deepEqual(body('POST /api/reservations returns 201 with the `reservationId`'), ['reservationId']);
});
