/**
 * Plain behaviour sentences are unit criteria, not questions; an answer told in the passive ("is rejected", "are
 * never returned") is the answer of the ticket's endpoint; a sentence about a function is not. Invented examples.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { applyTicketEndpoint, classifyKind, extractFacts, forksFor, pickTicketEndpoint, refusalStatus, type TicketEndpoint } from '../../../src/intake/classify';
import { buildBrief } from '../../../src/intake/brief';

const kind = (t: string) => classifyKind(t).kind;
const build = (t: string) => buildBrief(t, { config: { repos: [] }, noScout: true });

test('a plain sentence about behaviour is a unit criterion and asks nothing', () => {
  for (const t of [
    'The parking permit template exists',
    'Overnight parking adds 4.00 to the daily rate',
    'A stay of 3 hours earns 3 stamps',
    'Stamps expire after 6 months',
    'A paid ticket marks the bay as free',
    'No other file changes',
    'Only wardens may void a ticket',
  ])
    assert.equal(kind(t), 'unit', t);
  const b = build('Title: Stamps\n\nAcceptance Criteria:\n- A stay of 3 hours earns 3 stamps\n- Stamps expire after 6 months\n');
  assert.ok(b.criteria.every((c) => c.check?.kind === 'unit'));
  assert.equal(b.questionDetails.filter((q) => q.blocking).length, 0);
});

test('not testable needs evidence: a vague word, a fragment or a placeholder', () => {
  assert.equal(kind('The garage map feels fast on a slow phone'), 'untestable');
  assert.equal(kind('TBD'), 'untestable');
  assert.equal(kind('Nicer colours'), 'untestable');
  assert.equal(kind('To be decided'), 'untestable');
});

const POST: TicketEndpoint = { method: 'POST', path: '/api/permits', params: [] };
const GET: TicketEndpoint = { method: 'GET', path: '/api/permits', params: [] };

test('an answer told in the passive is read against the endpoint of the ticket', () => {
  for (const t of ['Creating a permit with an end date in the past is rejected', 'Permits older than 5 years are not returned', 'Permits of a suspended driver are not listed', 'A valid permit succeeds']) {
    const f = applyTicketEndpoint(t, extractFacts(t), [POST]);
    assert.equal(f?.routes[0].path, '/api/permits', t);
  }
  // a screen sentence and a sentence about a function stay what they are
  for (const t of ['The permits page shows the list sorted by plate', '`isValidPlate` returns false for an empty plate', 'The plate validator accepts lower-case letters'])
    assert.equal(applyTicketEndpoint(t, extractFacts(t), [POST]), undefined, t);
});

test('a refusal picks the one write of the ticket, what is listed its one read; nothing is asked', () => {
  const eps = [POST, GET];
  assert.deepEqual(pickTicketEndpoint('A plate outside the allowed format is rejected with 422', {}, eps), { ep: POST, by: 'wording' });
  assert.deepEqual(pickTicketEndpoint('Permits of a suspended driver are not listed', {}, eps), { ep: GET, by: 'wording' });
  assert.equal(pickTicketEndpoint('The audit log has an entry', {}, eps).by, 'first');
  const b = build('Title: Permits API\n\nDescription:\nTwo new endpoints: POST /api/permits and GET /api/permits.\n\nAcceptance Criteria:\n1. Creating a permit returns 201 and the permit id\n2. A plate outside the allowed format is rejected with 422\n3. Permits of a suspended driver are not listed\n');
  assert.deepEqual(b.criteria.map((c) => /--method (\S+) --path (\S+) --expect-status (\d+)/.exec(c.check!.command!)!.slice(1).join(' ')), ['POST /api/permits 201', 'POST /api/permits 422', 'GET /api/permits 200']);
  assert.equal(b.questionDetails.length, 0);
});

test('"is rejected" with no status is 400, said to be assumed in the why line and in the assumptions', () => {
  assert.equal(refusalStatus('A negative duration is rejected'), 400);
  assert.equal(refusalStatus('A valid permit succeeds'), undefined);
  const b = build('Title: POST /api/permits validation\n\nAcceptance Criteria:\n1. A permit with a negative duration is rejected\n2. A valid permit succeeds\n');
  assert.match(b.criteria[0].check!.command!, /--method POST --path \/api\/permits --expect-status 400/);
  assert.match(b.criteriaMeta.AC1.why!.join('; '), /status 400: assumed from the wording/);
  assert.ok(b.assumptions.some((a) => /AC1: expected status 400 .*assumed/.test(a)), b.assumptions.join(' | '));
  assert.match(b.criteria[1].check!.command!, /--method POST --path \/api\/permits --expect-status 200/);
});

test('"is forbidden" already says what a caller without access gets: no question about it', () => {
  const t = 'A driver without the warden role is forbidden from calling DELETE /api/permits/:id';
  assert.deepEqual(forksFor('AC1', t, 'api', extractFacts(t)).filter((u) => u.topic === 'security'), []);
});
