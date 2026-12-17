// Tests for the job importer's second try at company boards that failed, and for when a scheduled
// run counts as failed (import-runner.ts, import-jobs.ts). Against the fake Supabase
// (fake-supabase.ts) and fake job sites: fetch is swapped for one that answers the Workable and
// Lever calls itself, so nothing goes to the real sites and no real database is touched.
// run them:   cd backend  &&  npm test
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeSupabase, resetFake, tables, addRow, brokenTables } from './fake-supabase.js';

// the fake has to be running before import-runner.ts is loaded (db.ts reads SUPABASE_URL right away)
const fake = await startFakeSupabase();
process.env.SUPABASE_URL = fake.url;
process.env.SUPABASE_SECRET_KEY = 'not-a-real-key';
// no waiting in the tests (the real waits are seconds)
process.env.WORKABLE_GAP_MS = '0';
process.env.BOARDS_PAUSE_MS = '0';
process.env.BOARDS_MOST_GAP_MS = '0';
process.env.RETRY_GAP_MS = '0';
process.env.RETRY_WAIT_MS = '0';
// only the hand-picked boards, not the hundreds in found-boards.json (a test can add some)
const folder = mkdtempSync(join(tmpdir(), 'import-runner-test-'));
const foundBoardsFile = join(folder, 'found-boards.json');
process.env.FOUND_BOARDS_FILE = foundBoardsFile;
// no AI tagging: without a key it's skipped, and nothing is sent
delete process.env.AI_API_KEY;
const { runImport, whyTheRunFailed, waitAfterTooMany, hadProblems } = await import('./import-runner.js');
const { HttpError, retryAfterMs, fetchJson } = await import('./job-sources/shared.js');

// ---------- Fake job sites ----------
// answers['workable:<account>'], answers['lever:<site>'], or answers[<full url>]: what that board
// answers, one per call. The last one repeats. A board with no answers listed: an empty list
const answers: Record<string, (() => Response)[]> = {};
// every job-site address asked for, in order
let calls: string[] = [];
// the most Workable calls running at the same time
let workableNow = 0;
let workableMost = 0;

const tooMany = (retryAfter?: string) => () =>
  new Response('slow down', { status: 429, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter } });
const broken = () => () => new Response('oops', { status: 500 });
const ok = (body: unknown) => () => Response.json(body);

// a Workable account's answer with one internship per code (each with its own title, so they
// aren't merged into one job)
function workableBoard(account: string, codes: string[]) {
  return {
    name: `${account} Inc`,
    jobs: codes.map((code) => ({
      title: `Software Engineering Intern ${code}`, shortcode: code, employment_type: null, telecommuting: false,
      url: `https://apply.workable.com/${account}/j/${code}/`, published_on: '2026-12-01', created_at: null,
      city: 'Boston', state: 'MA', country: 'United States', description: '<p>Build things with us.</p>',
    })),
  };
}

function nextAnswer(key: string, fallback: () => Response): Response {
  const list = answers[key];
  if (!list || list.length === 0) return fallback();
  return (list.length > 1 ? list.shift()! : list[0]!)();
}

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  // the fake Supabase: the real fetch
  if (url.startsWith(fake.url)) return realFetch(input, init);
  calls.push(url);
  const workable = /^https:\/\/apply\.workable\.com\/api\/v1\/widget\/accounts\/([^?]+)/.exec(url);
  if (workable) {
    const account = decodeURIComponent(workable[1]!);
    workableNow++;
    workableMost = Math.max(workableMost, workableNow);
    // a little wait, so calls made at the same time really overlap
    await new Promise((done) => setTimeout(done, 10));
    workableNow--;
    return nextAnswer(`workable:${account}`, ok({ name: account, jobs: [] }));
  }
  const lever = /^https:\/\/api\.lever\.co\/v0\/postings\/([^?]+)/.exec(url);
  if (lever) {
    const site = decodeURIComponent(lever[1]!);
    return nextAnswer(`lever:${site}`, ok([{
      id: `${site}-intern-1`, text: 'Product Design Intern', hostedUrl: `https://jobs.lever.co/${site}/${site}-intern-1`,
      categories: { location: 'New York, NY' },
    }]));
  }
  return nextAnswer(url, () => new Response('not found', { status: 404 }));
}) as typeof fetch;

// how many times a Workable account was asked for
const workableCalls = (account: string) =>
  calls.filter((url) => url.includes(`/widget/accounts/${account}?`)).length;

// an open job saved by an earlier run (last seen on December 1)
function oldJob(external_id: string, title = `Old Intern ${external_id}`) {
  return addRow('jobs', {
    source: 'workable', external_id, title, organization: 'Old Co', type: 'internship', level: 'college',
    status: 'open', apply_url: `https://apply.workable.com/x/j/${external_id}/`, last_seen_at: '2026-12-01T00:00:00.000Z',
  });
}
const jobById = (external_id: string) => tables.jobs!.find((job) => job.external_id === external_id);

// runs the import with the log captured (so the test output stays readable), and gives back the
// report and every line it printed
async function quietly<T>(work: () => Promise<T>): Promise<{ result: T; log: string }> {
  const lines: string[] = [];
  const { log, error } = console;
  console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
  console.error = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
  try {
    return { result: await work(), log: lines.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

const scheduledRun = (names: Parameters<typeof runImport>[0]) =>
  quietly(() => runImport(names, 0, { retryFailedBoards: true }));

beforeEach(() => {
  resetFake();
  brokenTables.clear();
  for (const key of Object.keys(answers)) delete answers[key];
  calls = [];
  workableNow = 0;
  workableMost = 0;
  writeFileSync(foundBoardsFile, '{}');
});

after(async () => {
  globalThis.fetch = realFetch;
  await fake.stop();
  rmSync(folder, { recursive: true, force: true });
});


test('a board refused at first works on the second try: its jobs are saved, its gone ones closed, and the run passes', async () => {
  answers['workable:huggingface'] = [tooMany(), tooMany('0'), ok(workableBoard('huggingface', ['NEW1', 'NEW2']))];
  answers['workable:raspberrypi'] = [ok(workableBoard('raspberrypi', ['RP1']))];
  answers['workable:everlaw'] = [ok({ name: 'Everlaw', jobs: [] })];
  oldJob('huggingface:OLD');   // taken down since: should be closed
  oldJob('huggingface:NEW1', 'Software Engineering Intern NEW1');   // still listed: stays open, seen again

  const { result: report, log } = await scheduledRun(['workable', 'lever']);

  // asked once in the first pass, then twice in the second try (one more 429, then it answered)
  assert.equal(workableCalls('huggingface'), 3);
  const workable = report.sources.find((source) => source.name === 'workable')!;
  assert.deepEqual(workable.failedBoards, ['huggingface']);
  assert.equal(workable.boardCount, 3);
  assert.equal(workable.retry?.worked, 1);
  assert.deepEqual(workable.retry?.stillFailing, []);
  assert.equal(workable.worked, true);
  assert.equal(hadProblems(workable), false);

  assert.equal(jobById('huggingface:NEW1')?.status, 'open');
  assert.ok(String(jobById('huggingface:NEW1')?.last_seen_at) > '2026-12-01T00:00:00.000Z', 'seen again in this run');
  assert.equal(jobById('huggingface:NEW2')?.status, 'open');
  assert.equal(jobById('huggingface:OLD')?.status, 'closed');
  assert.equal(jobById('raspberrypi:RP1')?.status, 'open');

  // the other source saved as usual
  const lever = report.sources.find((source) => source.name === 'lever')!;
  assert.equal(lever.worked, true);
  assert.equal(lever.saved, 3);   // its 3 hand-picked sites, one internship each

  assert.equal(whyTheRunFailed(report), null);
  assert.match(log, /Summary \(one line per source\):/);
  // the summary counts both passes: 1 job from raspberrypi in the first, 2 from huggingface in the second
  assert.match(log, /workable .*saved 3, closed 1.*failed: 1 of 3 boards.*retry: 1 of 1 worked/);
  assert.match(log, /huggingface: answered this time, saved 2 jobs/);
});

test('a board refused every time keeps its old jobs open, the site\'s other failed boards wait, and the run still passes', async () => {
  answers['workable:huggingface'] = [tooMany()];
  answers['workable:raspberrypi'] = [tooMany()];
  answers['workable:everlaw'] = [ok(workableBoard('everlaw', ['EV1']))];
  oldJob('huggingface:OLD');

  const { result: report } = await scheduledRun(['workable']);

  // huggingface: the first pass, then 3 tries. raspberrypi: only the first pass, since Workable
  // was still saying "too many requests"
  assert.equal(workableCalls('huggingface'), 4);
  assert.equal(workableCalls('raspberrypi'), 1);
  const workable = report.sources[0]!;
  assert.equal(workable.retry?.worked, 0);
  assert.deepEqual(workable.retry?.stillFailing, ['huggingface', 'raspberrypi']);
  assert.match(workable.retry?.note ?? '', /too many requests/);
  assert.equal(workable.worked, false);
  assert.equal(hadProblems(workable), true);

  assert.equal(jobById('huggingface:OLD')?.status, 'open', 'a failed board\'s old jobs stay open');
  assert.equal(jobById('everlaw:EV1')?.status, 'open');
  // the database was updated (everlaw), so the run passes
  assert.equal(whyTheRunFailed(report), null);
});

test('a board failing for another reason is tried 3 times, and the next failed board is still tried', async () => {
  answers['workable:huggingface'] = [broken()];
  answers['workable:raspberrypi'] = [broken(), ok(workableBoard('raspberrypi', ['RP1']))];
  answers['workable:everlaw'] = [ok({ name: 'Everlaw', jobs: [] })];
  oldJob('huggingface:OLD');
  oldJob('raspberrypi:OLD');

  const { result: report } = await scheduledRun(['workable']);

  assert.equal(workableCalls('huggingface'), 4);
  assert.equal(workableCalls('raspberrypi'), 2);
  const workable = report.sources[0]!;
  assert.equal(workable.retry?.worked, 1);
  assert.deepEqual(workable.retry?.stillFailing, ['huggingface']);
  assert.equal(workable.retry?.note, null);
  // the first pass closed nothing (2 of 3 boards failed); now only 1 of 3 is failing, so the
  // jobs missing from this run are closed, except the still-failing board's
  assert.equal(jobById('raspberrypi:OLD')?.status, 'closed');
  assert.equal(jobById('huggingface:OLD')?.status, 'open');
  assert.equal(jobById('raspberrypi:RP1')?.status, 'open');
});

test('the run fails when the database is down', async () => {
  brokenTables.add('jobs');
  const { result: report } = await scheduledRun(['lever']);
  assert.equal(report.databaseFailed, true);
  assert.match(whyTheRunFailed(report) ?? '', /database/);
});

test('the run fails when nothing at all was saved', async () => {
  answers['workable:huggingface'] = [broken()];
  answers['workable:raspberrypi'] = [broken()];
  answers['workable:everlaw'] = [broken()];
  const { result: report } = await scheduledRun(['workable']);
  assert.equal(report.databaseFailed, false);
  assert.equal(report.saved, 0);
  assert.match(whyTheRunFailed(report) ?? '', /no source saved/);
});

test('Refresh (no second try) leaves failed boards for the next run', async () => {
  answers['workable:huggingface'] = [tooMany(), ok(workableBoard('huggingface', ['NEW1']))];
  const { result: report, log } = await quietly(() => runImport(['workable']));
  assert.equal(workableCalls('huggingface'), 1);
  assert.equal(report.sources[0]!.retry, null);
  assert.equal(report.everythingWorked, true);   // 1 of 3 failed: the source still worked, like before
  assert.match(log, /retry: only in the scheduled import/);
});

test('Workable reads at most 2 boards at the same time', async () => {
  const more = Array.from({ length: 8 }, (_, i) => ({ id: `company${i}`, name: `Company ${i}` }));
  writeFileSync(foundBoardsFile, JSON.stringify({ workable: more }));
  await scheduledRun(['workable']);
  assert.equal(calls.length, 11);   // the 3 hand-picked accounts and the 8 found ones
  assert.equal(workableMost, 2);
});

test('waitAfterTooMany: what the site asked for, or else 30 seconds, then 60, then 120, never more than 2 minutes', () => {
  assert.equal(waitAfterTooMany(new HttpError(429, 5000), 1), 5000);
  assert.equal(waitAfterTooMany(new HttpError(429, null), 1, 30_000), 30_000);
  assert.equal(waitAfterTooMany(new HttpError(429, null), 2, 30_000), 60_000);
  assert.equal(waitAfterTooMany(new HttpError(429, null), 3, 30_000), 120_000);
  assert.equal(waitAfterTooMany(new HttpError(429, null), 4, 30_000), 120_000);
  assert.equal(waitAfterTooMany(new HttpError(429, 60 * 60 * 1000), 1), 120_000);
});

test('retryAfterMs reads seconds or a date, and ignores anything else', () => {
  const now = Date.parse('Thu, 17 Dec 2026 01:00:00 GMT');
  assert.equal(retryAfterMs('30', now), 30_000);
  assert.equal(retryAfterMs(' 0 ', now), 0);
  assert.equal(retryAfterMs('Thu, 17 Dec 2026 01:00:30 GMT', now), 30_000);
  assert.equal(retryAfterMs('Thu, 17 Dec 2026 00:59:00 GMT', now), 0);
  assert.equal(retryAfterMs('soon', now), null);
  assert.equal(retryAfterMs(null, now), null);
});

test('fetchJson\'s error has the status and the Retry-After, but not the address', async () => {
  const url = 'https://jobs.example.test/list?api_key=secret';
  answers[url] = [tooMany('7')];
  const err = await fetchJson(url).catch((caught: unknown) => caught);
  assert.ok(err instanceof HttpError);
  assert.equal(err.status, 429);
  assert.equal(err.retryAfterMs, 7000);
  assert.equal(err.message, 'HTTP 429');
});
