// A word index for the open jobs, like the index at the back of a book: for every word, which
// jobs use it. GET /api/jobs/for-me (jobs.ts) builds it once each time it loads the jobs, then
// "which jobs mention Excel?" is one lookup instead of reading all ~6,700 job posts again.
//
// Why: Best fit checks every skill, major word, and resume word (up to ~130 words) against every
// job. Reading every post for every word took ~160 ms per student, so 200 students at once
// waited over a minute (the 2026-11-17 stress test). With the index it's a few ms.
//
// It gives the same answers as mentions() in fit.ts (a whole word, any case):
//  - a word of only letters and digits ("excel", "python3") is looked up directly: a job's
//    words here are its runs of letters and digits, which is just what mentions() counts as one word
//  - anything else ("C++", "Node.js", "machine learning") first narrows down to the jobs that use
//    ALL of its letter parts (lookups), then checks those few jobs with mentions() itself
// with two differences, on purpose. A student picks their own skills and filter words, and odd
// made-up ones ("the and", "a#", "##") skip the index: each one read every job again, up to ~130 of
// them per page load, on the one small server everyone shares (security audit run-5). So:
//  - a word with no letters or digits at all ("#", "++", "..") matches nothing. It can't be a
//    skill, and checking it means reading every job
//  - one request may only read so much the slow way (SLOW_PASSES below). A word that would go
//    past that counts as not found for that request
import { mentions } from './fit.js';

// word -> the positions (in the jobs list) of every job that uses it, smallest first
export type WordIndex = Map<string, number[]>;

// a run of letters (\p{L}) and digits (\p{N}): the same idea of "a word" as mentions()
const BETWEEN_WORDS = /[^\p{L}\p{N}]+/u;
const ONE_WORD = /^[\p{L}\p{N}]+$/u;

// Builds the index from each job's text (already in lower case, like OpenJob.text in jobs.ts)
export function buildIndex(texts: string[]): WordIndex {
  const index: WordIndex = new Map();
  texts.forEach((text, i) => {
    for (const word of text.split(BETWEEN_WORDS)) {
      if (word === '') continue;
      const jobs = index.get(word);
      if (!jobs) index.set(word, [i]);
      // the jobs go in order, so a word used twice in one job only needs checking against the last one
      else if (jobs[jobs.length - 1] !== i) jobs.push(i);
    }
  });
  return index;
}

// How much one request (one pickJobs in jobs.ts) may read the slow way, counted as "times through
// every job's text". Real skills and filters read a small part of it: a phrase like "machine
// learning" is only checked in the jobs that use both of its words. Made-up words like "the and"
// would read nearly every job, once per word.
// (On 6,000 test jobs, 76 made-up words took ~980 ms per page load; with this limit ~110 ms,
// while a normal student's words took the same time as before and found the same jobs)
export const SLOW_PASSES = 8;

// How many of a word's parts have their job lists compared (jobsMentioning). A real phrase has a
// few parts ("machine learning", "ci/cd", "c++"), and its rarest 4 already narrow it down
const MOST_LISTS = 4;

// What's left of one request's slow reading (in letters), and how many words were skipped for it
export type SlowChecks = { left: number; skipped: number };

// A new allowance for one request, for these job texts
export function slowChecksFor(texts: string[]): SlowChecks {
  let letters = 0;
  for (const text of texts) letters += text.length;
  return { left: SLOW_PASSES * letters, skipped: 0 };
}

// Which jobs mention a word: a list with a 1 for each job that does (marks[i] is job i).
// texts are the same texts the index was built from. slow is this request's allowance for slow
// checks (slowChecksFor); without it there's no limit
export function jobsMentioning(index: WordIndex, texts: string[], word: string, slow?: SlowChecks): Uint8Array {
  const marks = new Uint8Array(texts.length);
  const w = word.toLowerCase();
  if (w === '') return marks;
  if (ONE_WORD.test(w)) {
    for (const i of index.get(w) ?? []) marks[i] = 1;
    return marks;
  }
  // "c++" -> ["c"], "machine learning" -> ["machine", "learning"]
  const parts = w.split(BETWEEN_WORDS).filter((part) => part !== '');
  // no letters or digits at all (like "++" or "#"): not a skill or a word anyone looks for, and
  // checking it would mean reading every job, so it matches nothing
  if (parts.length === 0) return marks;
  // a job has to use EVERY part as a word of its own, so only the jobs on every part's list can
  // have it: start with the shortest list, and keep the jobs that are on each other list too.
  // new Set drops a part said twice ("on on on" is one list, not three), and only the
  // MOST_LISTS shortest lists are walked: each walk reads a whole list, and a skill or resume line
  // made of dozens of common words ("on the to of...") would otherwise walk dozens of lists that
  // hold nearly every job, on every request (the security review of 2026-12-16). Fewer lists can
  // only let MORE jobs through, never fewer, and mentions() below still checks each one exactly
  const lists = [...new Set(parts)].map((part) => index.get(part) ?? []).sort((a, b) => a.length - b.length);
  let candidates = lists[0]!;
  for (const list of lists.slice(1, MOST_LISTS)) candidates = onBothLists(candidates, list);
  // checking those jobs the slow, exact way reads all of their text. If that's more than this
  // request has left, the word counts as not found (see SLOW_PASSES)
  if (slow) {
    let letters = 0;
    for (const i of candidates) letters += texts[i]!.length;
    if (letters > slow.left) {
      slow.skipped++;
      return marks;
    }
    slow.left -= letters;
  }
  for (const i of candidates) if (mentions(texts[i]!, w)) marks[i] = 1;
  return marks;
}

// The positions that are on both lists. Both lists are smallest first (see buildIndex), so one
// walk along them finds the shared ones
function onBothLists(a: number[], b: number[]): number[] {
  const both: number[] = [];
  let j = 0;
  for (const i of a) {
    while (j < b.length && b[j]! < i) j++;   // skip b's positions that are smaller than i
    if (b[j] === i) both.push(i);
  }
  return both;
}
