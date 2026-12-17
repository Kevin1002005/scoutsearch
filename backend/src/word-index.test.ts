// Tests for the word index (word-index.ts): it finds the same jobs as mentions() in fit.ts, and odd
// made-up words can't make one request read every job over and over (security audit run-5).
// run them:   cd backend  &&  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, jobsMentioning, slowChecksFor, SLOW_PASSES, type SlowChecks } from './word-index.js';
import { mentions } from './fit.js';

// a few job texts, in lower case like OpenJob.text in jobs.ts
const texts = [
  'c++ developer intern: node.js, machine learning, and c# too. excel/sql.',
  'data intern: maintain the pipeline. big data at a u.s. company',
  'marketing intern for the team, with customer service',
];
const index = buildIndex(texts);
// the positions of the jobs that mention a word
const found = (word: string, slow: SlowChecks = slowChecksFor(texts)) =>
  [...jobsMentioning(index, texts, word, slow)].flatMap((mark, i) => (mark === 1 ? [i] : []));

test('finds the same jobs as mentions() for real skills and phrases', () => {
  for (const word of ['C++', 'c#', 'Node.js', 'machine learning', 'Excel', 'sql', 'ai', 'customer service', 'data',
    'u.s.', '.NET', 'learning and', 'big data']) {
    assert.deepEqual(found(word), texts.flatMap((text, i) => (mentions(text, word) ? [i] : [])), word);
  }
  // and the tricky ones find what they should: "ai" isn't in "maintain", "learning and" has a comma between
  assert.deepEqual(found('ai'), []);
  assert.deepEqual(found('learning and'), []);
  assert.deepEqual(found('C++'), [0]);
});

test('a word with no letters or digits matches nothing', () => {
  for (const word of ['#', '++', '..', '-', '#+#+']) assert.deepEqual(found(word), [], word);
});

test('one request can only read so much the slow way', () => {
  // an allowance just big enough to check job 0's text once
  const slow = { left: texts[0]!.length, skipped: 0 };
  assert.deepEqual(found('machine learning', slow), [0]);   // only job 0 has both words: it fits
  assert.equal(slow.left, 0);
  assert.deepEqual(found('big data', slow), []);            // job 1 has it, but the allowance is used up
  assert.equal(slow.skipped, 1);
  assert.deepEqual(found('excel', slow), [0]);              // one-word skills don't use the allowance
});

test('many made-up words stop after SLOW_PASSES times through every job', () => {
  // 300 jobs that all use the same common words, and made-up pairs of those words
  const many = Array.from({ length: 300 }, (_, i) => `job ${i}: the and a team, with data. for the u.s. and more`);
  const manyIndex = buildIndex(many);
  const common = ['the', 'and', 'a', 'team', 'with', 'data', 'for', 'u', 's', 'more'];
  const pairs = common.flatMap((x) => common.filter((y) => y !== x).map((y) => `${x} ${y}`));
  const slow = slowChecksFor(many);
  for (const word of pairs) jobsMentioning(manyIndex, many, word, slow);
  // every pair has to read all 300 jobs, so only the first SLOW_PASSES of them get checked
  assert.equal(slow.left, 0);
  assert.equal(slow.skipped, pairs.length - SLOW_PASSES);
});

test('a word made of many parts, or the same part over and over, still finds exactly the right jobs', () => {
  // (the security review of 2026-12-16: only a word's 4 rarest parts are compared by list now, and
  // a repeated part counts once. mentions() still checks every job that's left, so the answer is
  // the same as checking each job the slow way)
  for (const word of ['c++ developer intern: node.js, machine learning', 'the team, with customer service',
    'data data data data data data', 'intern intern: node.js', 'for the team with customer service and more',
    'marketing intern for the team, with customer', 'a u.s. company big data at']) {
    assert.deepEqual(found(word), texts.flatMap((text, i) => (mentions(text, word) ? [i] : [])), word);
  }
  assert.deepEqual(found('marketing intern for the team, with customer'), [2]);
});
