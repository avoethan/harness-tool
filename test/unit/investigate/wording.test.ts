/**
 * How a review comment reads: the wording rules of `harness investigate check` for a review
 * (src/investigate/wording.ts). A comment is about the code and not its author, offers an idea
 * and gives no order, does not talk down, leaves the author an opening, and says no more about how
 * it is known than was done. What holds for the whole review (how much the findings matter, that
 * nothing was run) is said once in the summary, and the same sentence on comment after comment is
 * sent back. The examples the start prints are held to the same rules.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { parseReport } from '../../../src/investigate/report';
import { EXAMPLE_RAN, EXAMPLE_READ, EXAMPLE_SMALL, EXAMPLE_SUMMARY } from '../../../src/investigate/playbook';
import {
  MAX_COMMENT_WORDS,
  MAX_SENTENCE_WORDS,
  MAX_SMALL_WORDS,
  fenceInfos,
  findingWording,
  fenceLengths,
  MAX_BLOCK_LINES,
  proseOf,
  questionsOf,
  repeatedOpenings,
  repeatedQuestions,
  sentencesOf,
  suggestionOf,
  summaryWording,
  toneProblems,
} from '../../../src/investigate/wording';

/** A comment that passes: the point with a value, how it is known, an idea, a question. */
const GOOD =
  'With an empty basket, the total comes back as `null` where the page expects `0`. I followed this by hand and have not run it.\n\n' +
  'One idea: start the sum at `0`. Is there a place earlier on that stops an empty basket?';

/** `reviewRan`: another finding of the same review names a command (by default, as this finding does). */
function codes(text: string, o: { small?: boolean; level?: number | null; ran?: boolean; standards?: boolean } = {}): string[] {
  return findingWording('Finding 1 (line 9)', { text, small: o.small ?? false, level: o.level === undefined ? 2 : o.level, ran: o.ran ?? false, behaviour: !o.standards }).map((p) => p.code);
}

/** The good comment with one sentence put in front of its last paragraph. */
function withSentence(s: string): string {
  return GOOD.replace('One idea:', `${s} One idea:`);
}

test('a comment in the shape the start describes passes, and so does every example the start prints', () => {
  assert.deepEqual(codes(GOOD), []);
  const r = parseReport(['## Findings', '', EXAMPLE_READ, '', EXAMPLE_RAN, '', EXAMPLE_SMALL, ''].join('\n'), 'review');
  assert.deepEqual(r.findings.map((f) => [f.level, f.review?.klass, f.review?.small, f.review?.citationLast]), [[3, 'correctness', false, true], [4, 'criteria', false, true], [2, 'standards', true, true]]);
  for (const f of r.findings) {
    assert.deepEqual(findingWording(`Finding ${f.n}`, { text: f.review!.comment, small: f.review!.small, level: f.level, ran: f.commands.length > 0, behaviour: f.review!.klass !== 'standards' }), [], `example ${f.n} holds to the rules it stands for`);
  }
  const texts = r.findings.map((f) => ({ n: f.n, text: f.review!.comment }));
  assert.deepEqual(repeatedQuestions(texts), []);
  assert.deepEqual(repeatedOpenings(texts), []);
  assert.deepEqual(summaryWording(EXAMPLE_SUMMARY, { findings: 3, asks: 2, reviewRan: true }), []);
  // the example that was run carries its suggested change as written, with the line's own indentation
  // (the block is the last thing in it: the citation after it stands on a line of its own, and is not part of the comment)
  assert.ok(r.findings[1].review!.comment.endsWith('I have not tried the line below.\n\n```suggestion\n  orders.sort((a, b) => b.date - a.date);\n```'));
  assert.equal(r.findings[1].review!.citationLast, true);
  assert.deepEqual(suggestionOf(r.findings[1].review!.comment), ['  orders.sort((a, b) => b.date - a.date);']);
  assert.equal(suggestionOf(r.findings[0].review!.comment), null);
  // its command is one the author can run too, from the repository root
  assert.deepEqual(r.findings[1].commands, ['node -e "console.log(require(\'./src/api/orders\').sorted([3, 10]))"']);
});

test('about the code, not the author: a sentence that starts with "You" or says what the author should have done is sent back', () => {
  for (const s of ['You return `null` here.', 'Your loop skips the last item.', 'I think you forgot the empty case.', 'Here you should check the list first.', 'Why did you remove the check?', 'Did you even run this?']) {
    assert.ok(codes(withSentence(s)).includes('wording-author'), s);
  }
  // a real question to the author, and "you may know", are fine
  for (const s of ['Did you see the same when you ran it?', 'You may know of a caller that I did not find.', 'Could you say which page calls this?']) {
    assert.deepEqual(codes(withSentence(s)), [], s);
  }
  const p = findingWording('Finding 2 (line 14)', { text: withSentence('You return `null` here.'), small: false, level: 2, ran: false, behaviour: true })[0];
  assert.equal(p.message, 'Finding 2 (line 14): "You return `...` here." is about the author, not about the code.');
  assert.match(p.fix, /^Say what the code does: "This returns \.\.\." or "With an empty list, this returns \.\.\.", not "You return \.\.\."\./);
  assert.match(p.fix, /\(Words in backticks or in double quotes are not read\.\)$/);
});

test('no order, no talking down, no verdict without the facts: each is named with a way to say it instead', () => {
  for (const s of ['Fix this before merging.', 'Please add a check for the empty list.', 'Use `??` here.', "Don't mutate the argument.", 'Also, rename this to `total`.', 'This must be fixed.']) {
    assert.ok(codes(withSentence(s)).includes('wording-order'), s);
  }
  for (const s of ['Could we use `??` here?', 'One idea: add a check for the empty list.', 'Maybe use `??` here?', 'With a third item the total stays `9`.', 'The use case here is a basket with no items.', 'Adding a check first would cover it, etc. Fixing the caller would too.']) {
    assert.ok(!codes(withSentence(s)).includes('wording-order'), s);
  }
  for (const s of ['This obviously returns the wrong total.', 'We could simply return early.', 'It would be enough to just add a check.', 'That should be easy to change.', 'The loop is sloppy.']) {
    assert.ok(codes(withSentence(s)).includes('wording-talks-down'), s);
  }
  assert.ok(!codes(withSentence('The check runs just before the loop.')).includes('wording-talks-down'), '"just before" is about time');
  for (const s of ['This is wrong.', 'The naming here is confusing.', 'It looks off.']) {
    assert.ok(codes(withSentence(s)).includes('wording-verdict'), s);
  }
  assert.ok(!codes(withSentence('This is wrong for a basket with no items, because the sum starts at `null`.')).includes('wording-verdict'), 'a verdict with its facts is a statement');
  const order = findingWording('Finding 1', { text: withSentence('Fix this before merging.'), small: false, level: 2, ran: false, behaviour: true }).find((p) => p.code === 'wording-order')!;
  assert.match(order.message, /"Fix this before merging\." reads as an order\./);
  assert.match(order.fix, /Offer it as an idea, with its reason: "Could we return an empty array here\?/);
});

test('a question that holds its answer, a set phrase and shorthand are sent back; the author is left an opening', () => {
  for (const s of ['Have you considered a map here?', "Why doesn't this check the list?", "Shouldn't this return early?", 'Why not just use a map?', 'Are you sure this is right?']) {
    assert.ok(codes(withSentence(s)).includes('wording-leading-question'), s);
  }
  for (const s of ['Does that make sense?', 'This should return early, right?', 'WDYT?']) {
    assert.ok(codes(withSentence(s)).includes('wording-formula'), s);
  }
  for (const s of ['Small nit about the name.', 'IMO the name could say more.', 'This is a code smell in the loop.', 'LGTM otherwise.']) {
    assert.ok(codes(withSentence(s)).includes('wording-shorthand'), s);
  }
  // the same question on two findings is a set phrase; the same words about two things are two questions
  const same = repeatedQuestions([{ n: 1, text: 'It returns `null`. Did you see the same?' }, { n: 2, text: 'It returns `9`. Did you see the same?' }, { n: 3, text: 'Is `a` ever empty?' }, { n: 4, text: 'Is `b` ever empty?' }]);
  assert.deepEqual(same.map((p) => [p.code, p.message]), [['wording-same-question', 'Findings 1 and 2 ask the same question ("did you see the same?").']]);
  assert.deepEqual(questionsOf('Is `a.b` ever "x.y"? And then.'), ['is a b ever x y']);
});

test('how it is known is never more than was done: "I ran" needs its command; what the code will do, said from reading alone, leaves the author room', () => {
  const settled = 'With an empty basket, the total comes back as `null` where the page expects `0`. One idea: start the sum at `0`.';
  assert.deepEqual(codes(settled, { level: 3 }), ['wording-opening']);
  // a command and what it printed speak for themselves, and so does a line that breaks a rule of the team
  assert.deepEqual(codes(`${settled} I ran \`$ node scratch/basket.js\` and it printed \`null\`.`, { level: 4, ran: true }), []);
  assert.deepEqual(codes(settled, { level: 2, standards: true }), []);
  // the room is a question, what was not run or not found, or plainly tentative words: not every comment ends on a question
  for (const s of [
    'Is there a place earlier on that stops an empty basket?',
    'I followed this by hand and have not run it.',
    'From reading the diff, nothing stops it.',
    'The ticket asks for `0` here.',
    'I found no earlier check, but there may be one in the caller.',
    'I have not checked what the page does with it.',
    'It looks as if nothing stops an empty basket earlier on.',
    'I think the page then shows "null".',
  ]) {
    assert.deepEqual(codes(`${settled} ${s}`, { level: 2 }), [], s);
  }
  const room = findingWording('Finding 4 (line 30)', { text: settled, small: false, level: 3, ran: false, behaviour: true })[0];
  assert.equal(room.message, 'Finding 4 (line 30) is from reading the code and states it as settled: it asks nothing, and does not say what was not run or not checked.');
  assert.match(room.fix, /^Leave the author room, in your own words and about this finding: that you read it and did not run it, what you could not check/);
  // it says something was run, and names no command
  for (const s of ['I ran the tests and one failed.', 'When I tried it, the page showed `null`.', 'I added a test for the empty basket.', 'With this change the tests pass.', 'My test printed `null`.']) {
    assert.ok(codes(withSentence(s)).includes('wording-claims-run'), s);
    assert.ok(!codes(withSentence(s), { ran: true, level: 4 }).includes('wording-claims-run'), `${s} (with its command)`);
  }
  assert.ok(!codes(GOOD).includes('wording-claims-run'), '"I have not run it" and "I have not tried it" claim nothing');
  const p = findingWording('Finding 3', { text: withSentence('I ran the tests and one failed.'), small: false, level: 3, ran: false, behaviour: true }).find((x) => x.code === 'wording-claims-run')!;
  assert.equal(p.message, 'Finding 3 says something was run ("I ran the tests and one failed."), and names no command.');
  assert.match(p.fix, /Name the command as you typed it in the shell, in backticks and starting with "\$ " \(`\$ <command>`; a function call is not a command\), show what it printed under it in a fenced block of the finding or under "## Checked", and label the finding \[C4 ran\]\. If you read the code and did not run it, say that/);
  // a suggested change says whether it was tried
  // (what was run shows the problem; it says nothing about the suggested line)
  const ranIt = 'With an empty basket, the total comes back as `null`. I ran `$ node scratch/basket.js` and it printed `null`. Could we start the sum at `0`? Is there an earlier check?';
  const block = '\n\n```suggestion\nlet sum = 0;\n```';
  assert.deepEqual(codes(ranIt + block, { ran: true, level: 4 }), ['wording-suggestion-tried']);
  assert.deepEqual(codes(`${ranIt} I have not run the tests with this change.${block}`, { ran: true, level: 4 }), []);
  assert.deepEqual(codes(GOOD + block), [], 'a reading that says nothing was run has said it');
  // that it was tried is said in the writer's own words, with the command behind it
  for (const s of ['I tried that in a copy of the file outside the branch, and `$ node scratch/basket.js fixed` printed `0`.', 'On a plain copy in the scratch folder, `$ node scratch/basket.js fixed` printed `0`.', 'On copies of the two files, the same call printed `0`.', 'With this change `$ node scratch/basket.js fixed` printed `0`.']) {
    assert.deepEqual(codes(`${ranIt} ${s}${block}`, { ran: true, level: 4 }), [], s);
  }
  assert.deepEqual(fenceInfos('a\n```ts\nx\n```\n~~~Suggestion\ny\n~~~'), ['ts', 'suggestion']);
});

test('a finding shows one case and stays short; a [small] one is shorter and says it can be left', () => {
  const noCase = 'With an empty basket the total is not a number. I followed this by hand and have not run it. Is there an earlier check?';
  assert.deepEqual(codes(noCase), ['wording-example']);
  assert.deepEqual(codes(noCase.replace('not a number', '`null`')), []);
  // how much it matters is the summary's to say: a comment may say it, and none has to
  assert.deepEqual(codes(withSentence('I think this needs fixing before it merges, because the page shows the total on every visit.')), []);
  // a comment is the point, one case, the reason and how it is known: a fenced block is not counted
  const filler = Array.from({ length: MAX_COMMENT_WORDS }, (_, i) => (i % 12 === 11 ? `w${i}.` : `w${i}`)).join(' ');
  assert.deepEqual(codes(`${GOOD}\n\n${filler}`), ['wording-long']);
  assert.deepEqual(codes(`${GOOD}\n\n\`\`\`text\n${filler}\n\`\`\``), []);
  // a block is the command and what it printed, or a short script: a long one loses the point
  const block = (n: number): string => `${GOOD}\n\n\`\`\`ts\n${Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join('\n')}\n\`\`\``;
  assert.deepEqual(codes(block(MAX_BLOCK_LINES)), []);
  assert.deepEqual(codes(block(MAX_BLOCK_LINES + 1)), ['wording-block-long']);
  const longBlock = findingWording('Finding 2', { text: block(40), small: false, level: 2, ran: false, behaviour: true })[0];
  assert.equal(longBlock.message, 'Finding 2 holds a block of 40 lines.');
  assert.match(longBlock.fix, /A block in a comment has at most 25 lines, or the point is lost in it\. Keep the command and the lines of its output that show the point\. A longer script of your own stays in the scratch folder: say in a sentence or two what it does, name the file under "## Checked", and the user can pass it on when the author asks\./);
  assert.deepEqual(fenceLengths('a\n```\n1\n2\n```\nb\n~~~suggestion\nx\n~~~'), [2, 1]);
  // small: two or three sentences, and it says so; none of the other parts are asked for
  const small = 'This file logs with `console.log`, and the rule is the shared logger. Small thing, fine to leave as it is.';
  assert.deepEqual(codes(small, { small: true }), []);
  assert.deepEqual(codes('This file logs with `console.log`, and the rule is the shared logger.', { small: true }), ['wording-small-leave']);
  // a small point with its reason and how it is known runs to a few sentences; past that it is not small
  const roomy =
    'A threshold of 20 digits, such as `threshold=99999999999999999999`, passes `isPositiveInt` on line 38, and I expect the database driver to refuse it and the caller to get a 500 where a 400 would fit. ' +
    'I followed this through the code and the driver\'s parameter check and did not run the request, as there is no database here. ' +
    '`/products/:id` on main lets such an id through in the same way, so this is fine to leave for this change.';
  assert.deepEqual(codes(roomy, { small: true }), []);
  const tooLong = `${Array.from({ length: MAX_SMALL_WORDS }, (_, i) => (i % 20 === 19 ? `w${i}.` : `w${i}`)).join(' ')}. Small thing, fine to leave as it is.`;
  assert.deepEqual(codes(tooLong, { small: true }), ['wording-small-long']);
  assert.deepEqual(codes('It reads `a`. It reads `b`. It reads `c`. It reads `d`. It reads `e`. It reads `f`. Small thing, fine to leave as it is.', { small: true }), [], 'short sentences are welcome: only the words are counted');
  assert.deepEqual(codes('Fix the logger, up to you.', { small: true }), ['wording-order'], 'the tone holds for a small point too');
});

test('only the prose is read: backticks, quotes and fenced blocks are other people\'s words; a label or a long sentence is named', () => {
  const quoted = withSentence('The error says "You must obviously fix this" and the code holds `// just use a map, right?`.');
  assert.deepEqual(codes(quoted), []);
  const fenced = `${GOOD}\n\n\`\`\`ts\n// You should simply fix this. LGTM\n\`\`\``;
  assert.deepEqual(codes(fenced), []);
  assert.equal(proseOf('a `b` "c" d\n```\ne\n```'), 'a  CODE   QUOTE  d\n   \n \n   ');
  assert.deepEqual(sentencesOf('- One thing, e.g. this. Two things? Yes!\n\n  Three.'), ['One thing, e.g this.', 'Two things?', 'Yes!', 'Three.']);
  for (const s of ['**Problem:** the total is `null`.', 'Nit: the name.', 'Blocker (correctness): the total is `null`.', '### The total']) {
    assert.ok(codes(`${s}\n\n${GOOD}`).includes('wording-label'), s);
  }
  assert.ok(!codes(`One idea: start at \`0\`.\n\n${GOOD}`).includes('wording-label'), '"One idea:" is a sentence, not a label');
  const long = `${Array.from({ length: MAX_SENTENCE_WORDS + 1 }, (_, i) => `word${i}`).join(' ')}.`;
  assert.deepEqual(toneProblems('"## Summary"', long).map((p) => [p.code, p.message.startsWith(`"## Summary" has a sentence of ${MAX_SENTENCE_WORDS + 1} words`)]), [['wording-long-sentence', true]]);
  assert.deepEqual(toneProblems('"## Summary"', 'The count works. Two things need a change before this can merge: the empty list, and the threshold.'), []);
});

test('what holds for the whole review is said once, in the summary: how much the findings matter, and that nothing was run', () => {
  const ran = { findings: 3, asks: 2, reviewRan: true };
  assert.deepEqual(summaryWording('The count works. There are two findings on the empty list.', ran).map((p) => p.code), ['wording-summary-matters']);
  for (const s of ['Two things I think need a change before this merges: the empty list and the page count.', 'Neither point should block this; both can wait for a follow-up.', 'The empty list is worth fixing first.']) {
    assert.deepEqual(summaryWording(`The count works. ${s}`, ran), [], s);
  }
  // only small points: nothing is asked of the author, so nothing has to be weighed
  assert.deepEqual(summaryWording('The count works. I left two small notes on names.', { findings: 2, asks: 0, reviewRan: true }), []);
  // no finding names a command: the summary says the review is from reading
  const read = { findings: 2, asks: 2, reviewRan: false };
  const p = summaryWording('The count works. Two things need a change before this merges.', read);
  assert.deepEqual(p.map((x) => x.code), ['wording-summary-not-run']);
  assert.match(p[0].fix, /^Say it once here, so that no comment has to: "I read the change and followed each case by hand; I did not run them\."/);
  for (const s of ['I read the change and followed each case by hand; I did not run them.', 'All of this is from reading the diff.', 'Nothing was run for this review.']) {
    assert.deepEqual(summaryWording(`The count works. Two things need a change before this merges. ${s}`, read), [], s);
  }
  assert.deepEqual(summaryWording('The count works and I found nothing to change.', { findings: 0, asks: 0, reviewRan: false }), []);
  // the tone of a comment holds here too
  assert.deepEqual(summaryWording('You forgot the empty list, which needs a change before this merges.', ran).map((x) => x.code), ['wording-author']);
});

test('the same sentence on comment after comment is a form: three findings that open a sentence alike are sent back', () => {
  const f = (n: number, s: string): { n: number; text: string } => ({ n, text: `The total for case ${n} comes back as \`null\`. ${s} Is case ${n} reached from the page?` });
  const same = repeatedOpenings([f(1, 'I think this needs fixing before it merges, because the page shows it.'), f(2, 'I think this needs fixing before it merges, because the export reads it.'), f(3, 'I think this needs fixing before it merges.'), f(4, 'This one can wait.')]);
  assert.deepEqual(same.map((p) => [p.code, p.message]), [['wording-same-opening', 'Findings 1, 2 and 3 each have a sentence that starts "I think this needs fixing before ...".']]);
  assert.match(same[0].fix, /^Said once it is your judgement; said on every comment it reads as a form\. Say it once under "## Summary"/);
  // the sentence is the same form whatever its reason ends on
  assert.equal(repeatedOpenings([f(1, 'I think this needs fixing before it merges, because it worked on `main`.'), f(2, 'I think this needs fixing before it merges: the rule says never.'), f(3, 'I think this needs fixing before it merges.')]).length, 1);
  // twice is not a form
  assert.deepEqual(repeatedOpenings([f(1, 'I think this needs fixing before it merges.'), f(2, 'I think this needs fixing before it merges.'), f(3, 'This one can wait.')]), []);
  // what is evidence or plain honesty may recur: a command with its output, "not run", "fine to leave"
  for (const s of ['I ran `$ node a.js` and it printed `null` for this case.', 'On the main branch the same command prints the two orders.', 'I followed this by hand and have not run it.', 'Small thing, fine to leave as it is for now.', 'I have not tried the line below on a copy.']) {
    assert.deepEqual(repeatedOpenings([f(1, s), f(2, s), f(3, s)]), [], s);
  }
});

test('the word rules know more than the stock phrase: blame in the passive, a loaded question, a feeling for a fact, a claim of having clicked', () => {
  const has = (code: string, list: string[], o: { ran?: boolean } = {}): void => {
    for (const x of list) assert.ok(codes(withSentence(x), o).includes(code), `${code}: ${x}`);
  };
  const not = (code: string, list: string[]): void => {
    for (const x of list) assert.ok(!codes(withSentence(x)).includes(code), `not ${code}: ${x}`);
  };
  has('wording-author', ['This should have been caught before it went up for review.', 'A bit more care when copying from `cancel` would have avoided this one.', 'The last paragraph of the ticket was skipped when this was written.']);
  not('wording-author', ['A test with an empty basket would have caught this.']);
  has('wording-talks-down', ['It is common knowledge that money never goes in a float.', 'It is a thirty-second fix.', 'It does not take much to see that the wrong field is read.']);
  not('wording-talks-down', ['A second fix is needed where the export reads the total.']);
  // what the code needs is a description, not an order
  not('wording-order', ['The caller has to pass a list today, and the page passes `null`.']);
  has('wording-leading-question', ['Do we really need a third way of sending emails?', 'Was this tested with more than one item at all?', 'Who is going to know what this means at night?', 'Is `flag` really the most helpful name here?', 'Why would we load every order to find one?', 'How is this supposed to cope with an empty basket?']);
  not('wording-leading-question', ['Is the count supposed to include returned items?', 'Is `a` ever empty?', 'Is this ever called with an empty basket?', 'Is there a reason the old check went away? I could not find one in the ticket.']);
  has('wording-verdict', ['The refund flow does not feel right to me.', 'The new class feels more complicated than it needs to be.', 'I do not believe it will hold up under real traffic.', 'The error handling is not good enough for code that takes payments.']);
  not('wording-verdict', ['With page 0 this will not work, because the slice starts at `-2`.']);
  has('wording-shorthand', ['IIUC the count is off by one.', 'This looks like an N+1 to me.', 'FYI the page reads this on every visit.']);
  not('wording-shorthand', ['The dry run prints the same total.', 'The kiss of the two ranges is at line 9.']);
  has('wording-claims-run', ['After running the suite, two cases fail.', 'I verified on my machine that it takes 40 seconds.', 'I clicked through the form with 30 rooms.']);
  not('wording-claims-run', ['I opened `total.js` and read the loop.', 'No test looks at an empty basket, so the tests stay green either way.', 'The sum is kept locally and never returned.', 'After running the migration the old column is gone, and this still reads it.', 'This runs in the browser, where `fs` does not exist.']);
  for (const x of ['[Perf] The job loads every product.', 'Performance \u2014 the job loads every product.', 'Low priority, logging: the message has no id.']) {
    assert.ok(codes(`${x}\n\n${GOOD}`).includes('wording-label'), x);
  }
  // a comment stands alone on its line of the diff: it cannot point at "the comment above"
  has('wording-elsewhere', ['It passes with the change from the two comments above.', 'The copy holds the page change from the next comment as well.', 'See finding 2 for the sort.']);
  not('wording-elsewhere', ['The comment above line 12 says the list is sorted.', 'The line below is the one I tried on a copy.']);
  // with its place named, "my other comment" can be found wherever GitHub puts it
  not('wording-elsewhere', ['It also keeps the number at 0 or above, which my other comment on line 6 of `src/stock/report.js` is about.']);
  assert.deepEqual(summaryWording('Two things need a change before this merges. I ran the command in the second comment; the first comment is from reading.', { findings: 2, asks: 2, reviewRan: true }).map((x) => x.code), ['wording-elsewhere']);
});

test('a name of a thing is not talking down: lazy loading, garbage collection, non-trivial, "more clearly", "see below"', () => {
  const tone = (s: string): string[] => toneProblems('Finding 1', s).map((p) => p.code);
  for (const fine of [
    'The list is lazy-loaded, so the first page shows 20 rows.',
    'With lazy loading on, `rows` is empty until the first scroll.',
    'The old buffer is garbage-collected once the request ends.',
    'After the second read the buffer holds garbage bytes, not the header.',
    'This is a dumb component: it shows what it is given and keeps no state.',
    'The retry adds a non-trivial amount of time: two attempts of 30 seconds each.',
    'The doc comment could say more clearly that the list is copied.',
    'The ticket clearly states that an item at the threshold is not low.',
    'The test fails with the old value (see below).',
    'The output of both runs is shown below.',
  ]) {
    assert.deepEqual(tone(fine), [], fine);
  }
  for (const stings of [
    'This is clearly wrong for an empty list.',
    'Clearly, nobody ran this.',
    'It is a trivial fix.',
    'This is trivially avoidable.',
    'That is a lazy fix for the empty list.',
    'The loop is just garbage.',
    'A dumb mistake on line 4 gives `NaN`.',
  ]) {
    assert.ok(tone(stings).includes('wording-talks-down'), stings);
  }
  // pointing at another comment by its position is still sent back
  assert.ok(tone('As mentioned above, the sort moves nothing.').includes('wording-elsewhere'));
  assert.ok(tone('The earlier comment covers the sort.').includes('wording-elsewhere'));
});

test('a small point may say it can wait in its own words', () => {
  for (const tail of ['This can wait.', 'It could wait for a later change.', 'No change needed for this merge.', 'Not urgent.', 'Optional, as far as I can see.']) {
    const text = `\`lowStock\` is the one exported function here with no doc comment, and the team's guide asks for one. ${tail}`;
    assert.ok(!codes(text, { small: true, standards: true }).includes('wording-small-leave'), tail);
  }
  assert.ok(codes("`lowStock` has no doc comment, and the team's guide asks for one.", { small: true, standards: true }).includes('wording-small-leave'));
});
