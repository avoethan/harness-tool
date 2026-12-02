/**
 * Shapes of tickets the parser reads without stopping: criteria under other headings, headings with marks around
 * them, remarks under the list, a placeholder section, priority groups, Jira panels, group names with sub-items,
 * one line with semicolons, prose with no "must". Invented examples.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { detectFormat, normLabel, parseTicket } from '../../../src/intake/parse';
import { buildBrief } from '../../../src/intake/brief';

const texts = (t: string) => parseTicket(t).criteria.map((c) => c.text);

test('"Done when", "Checklist" and a heading with an emoji and a remark in brackets open the criteria', () => {
  assert.deepEqual(texts('# Quieter kennels\n\nDogs bark at night.\n\n## Done when\n- GET /api/kennels returns `noiseLevel`\n- The kennels table has an index on wing\n'), ['GET /api/kennels returns `noiseLevel`', 'The kennels table has an index on wing']);
  assert.deepEqual(texts('# Vaccine reminders\n\n## Checklist\n- A reminder is sent 7 days before the due date\n- Owners can opt out\n'), ['A reminder is sent 7 days before the due date', 'Owners can opt out']);
  assert.equal(normLabel('✅ Acceptance criteria (must have)'), 'acceptance criteria');
  assert.deepEqual(texts('## 🎯 Goal\nFewer missed visits.\n\n## ✅ Acceptance criteria (must have)\n1. PATCH /api/visits/:id returns 200\n\n## 🧪 How to test\n1. Log in as a vet\n2. Open a visit\n'), ['PATCH /api/visits/:id returns 200']);
});

test('"Expected:" / "Actual:" / "Steps:" as short labels of a bug: the expected line is the criterion', () => {
  const p = parseTicket('Bug: wrong status for a double visit\n\nEnvironment: staging\nSteps:\n1. Book kennel 4 for Rex\n2. Book kennel 4 for Bo\n\nExpected: the second POST /api/visits answers 409\nActual: it answers 500\n');
  assert.deepEqual(p.criteria.map((c) => c.text), ['the second POST /api/visits answers 409']);
  assert.match(p.description, /it answers 500/);
});

test('an unknown heading in bold ends the criteria; its bullets are not criteria', () => {
  const t = '**Summary:** Waiting list for the groomer\n\n**Acceptance Criteria**\n- POST /api/grooming/waiting returns 201\n- A pet already on the list gets 409\n\n**Tech approach**\n- Reuse the visits table\n- Add a partial index\n\n**Out of scope**\n- Text messages\n';
  assert.deepEqual(texts(t), ['POST /api/grooming/waiting returns 201', 'A pet already on the list gets 409']);
  assert.match(parseTicket(t).description, /Reuse the visits table/);
  // a sentence set in bold is not a heading
  assert.deepEqual(texts('Acceptance Criteria:\n- The cat ward is quiet\n**The dog ward must be heated.**\n').length, 1);
});

test('a remark under the list stays out of the criteria; a paragraph that says what must hold stays in', () => {
  const t = 'Title: Hide fees\n\nAcceptance Criteria:\n- GET /api/fees returns no `amount` without a session\n- GET /api/fees returns `amount` for a signed-in owner\n\nFYI the kiosk already hides fees, so nothing changes there.\n\nThanks!\n';
  assert.equal(texts(t).length, 2);
  assert.match(parseTicket(t).description, /FYI the kiosk already hides fees/);
  assert.equal(texts('Acceptance Criteria:\n- Fees are hidden\n\nThe export must hide them as well.\n').length, 2);
});

test('a criteria section that only says "TBD" gives way to the list in the description', () => {
  const p = parseTicket('Title: Loyalty stamps\n\nDescription:\n- Owners collect a stamp per visit\n- POST /api/stamps/redeem answers 404 for an unknown card\n\nAcceptance Criteria:\nTBD\n');
  assert.deepEqual(p.criteria.map((c) => c.text), ['Owners collect a stamp per visit', 'POST /api/stamps/redeem answers 404 for an unknown card']);
  assert.ok(p.criteria.every((c) => c.source === 'list-fallback'));
});

test('"Must have:" and "Nice to have:" give the priority, not a part of each criterion', () => {
  const t = 'Title: Filter visits by vet\n\nAcceptance criteria\n\nMust have:\n- GET /api/visits?vetId=7 returns only that vet\'s visits\n\nNice to have:\n- The filter is kept in the address of the page\n';
  assert.deepEqual(texts(t), ["GET /api/visits?vetId=7 returns only that vet's visits", 'The filter is kept in the address of the page']);
  // an intro that says something about the items is still put before them
  assert.deepEqual(texts('Acceptance Criteria:\nThe export contains:\n- the pet name\n- the chip number\n'), ['The export contains: the pet name', 'The export contains: the chip number']);
});

test('a Jira panel with a title is a section; its closing mark is not part of the last criterion', () => {
  const t = 'h2. Story\nAs a vet I want to block an owner with unpaid bills.\n\n{panel:title=Acceptance Criteria}\n* PUT /api/owners/:id/block answers 204\n* A blocked owner gets 403 from POST /api/visits\n{panel}\n';
  assert.deepEqual(texts(t), ['PUT /api/owners/:id/block answers 204', 'A blocked owner gets 403 from POST /api/visits']);
  assert.equal(parseTicket(t).inferred, false);
});

test('a group name with sub-items is not a criterion: its children are, in Markdown and in Jira bullets', () => {
  assert.deepEqual(texts('Title: Visit limits\n\nAcceptance Criteria:\n1. Visit limits\n   a. An owner with 5 open visits gets 409 from POST /api/visits\n   b. A vet can override the limit with `force: true`\n2. The limit is configurable through `MAX_VISITS`\n'), [
    'An owner with 5 open visits gets 409 from POST /api/visits',
    'A vet can override the limit with `force: true`',
    'The limit is configurable through `MAX_VISITS`',
  ]);
  const jira = '*Story*\nAs an owner I want to save a basket of treats.\n\n*Acceptance Criteria*\n* Saved baskets\n** POST /api/treats/save returns 201 with a {{savedId}}\n** GET /api/treats/saved lists the saved baskets\n* Limits\n** An owner keeps at most 5 saved baskets\n';
  assert.equal(detectFormat(jira), 'jira');
  assert.deepEqual(texts(jira), ['POST /api/treats/save returns 201 with a `savedId`', 'GET /api/treats/saved lists the saved baskets', 'An owner keeps at most 5 saved baskets']);
  // a parent that is a sentence keeps its sub-items as parts of it
  assert.equal(texts('Acceptance Criteria:\n- GET /api/pets/:id additionally returns:\n  - breed\n  - chipNumber\n').length, 1);
});

test('one line with its criteria separated by semicolons is split', () => {
  assert.deepEqual(texts('Title: Opening hours\n\nAcceptance criteria: GET /api/wards/:id returns `openingHours`; closed days have an empty list; unknown ward gives 404.\n'), ['GET /api/wards/:id returns `openingHours`', 'closed days have an empty list', 'unknown ward gives 404']);
});

test('prose with no list: a rule told without "must" is kept beside the sentences that say it; with no "must" at all, the sentences that tell what to build', () => {
  const some = texts('Notes on a visit\n\nVets want to leave a note on a visit. The visit endpoint GET /api/visits/:id should include the note text. Notes are only visible to vets.\n');
  assert.deepEqual(some, ['The visit endpoint GET /api/visits/:id should include the note text.', 'Notes are only visible to vets.']);
  const none = parseTicket('Add a CSV export to the visits page\n\nVets keep asking for a way to get all visits into a spreadsheet. Put an "Export CSV" button next to the filter. The file has one line per visit with the pet name and the date.\n');
  assert.deepEqual(none.criteria.map((c) => c.text), ['Put an "Export CSV" button next to the filter.', 'The file has one line per visit with the pet name and the date.']);
  assert.ok(none.inferred && none.criteria.every((c) => c.source === 'prose'));
});

test('a bullet list under an unlabelled heading is read with an assumption, not a question', () => {
  const b = buildBrief('h2. Scope\n* New endpoint GET /api/owners/:id/bills returning the open bills\n* Bills older than 5 years are not returned\n\nh2. Out of scope\n* Paying bills online\n', { config: { repos: [] }, noScout: true });
  assert.equal(b.criteria.length, 2);
  assert.equal(b.questionDetails.filter((q) => q.topic === 'criteria').length, 0);
  assert.ok(b.assumptions.some((a) => /AC1: read from the ticket's prose \(low confidence\)/.test(a)));
});
