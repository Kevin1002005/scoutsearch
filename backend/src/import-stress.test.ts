// Stress tests for the job importer: hundreds of company boards, hiring sites that say "too many
// requests" (HTTP 429) or break at random, a second try that runs out of time, the database going
// down partway, and the real import-jobs.ts command's exit code. Against fake job sites and the
// fake Supabase (fake-supabase.ts), so nothing goes to the real sites or the real database.
// The waits are shortened (milliseconds instead of seconds), so it takes about half a minute.
// run them:   cd backend  &&  npm test
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeSupabase, resetFake, tables, addRow, brokenTables } from './fake-supabase.js';
import type { ImportedJob, SlowDown } from './job-sources/shared.js';

// the fake has to be running before import-runner.ts is loaded (db.ts reads SUPABASE_URL right away)
const fake = await startFakeSupabase();
process.env.SUPABASE_URL = fake.url;
process.env.SUPABASE_SECRET_KEY = 'not-a-real-key';
// the first pass: no waiting (part A below tests the waits with times of its own)
process.env.WORKABLE_GAP_MS = '0';
process.env.BOARDS_PAUSE_MS = '0';
process.env.BOARDS_MOST_GAP_MS = '0';
// the second try: a short wait before each call, no wait after a 429, and 5 seconds in all
// (instead of 10 minutes), so a test can run it out of time
process.env.RETRY_GAP_MS = '5';
process.env.RETRY_WAIT_MS = '0';
process.env.RETRY_PASS_MOST_MS = '5000';
// only the boards a test lists, not the hundreds in found-boards.json
const folder = mkdtempSync(join(tmpdir(), 'import-stress-test-'));
const foundBoardsFile = join(folder, 'found-boards.json');
process.env.FOUND_BOARDS_FILE = foundBoardsFile;
// no AI tagging: without a key it's skipped, and nothing is sent
delete process.env.AI_API_KEY;
const { runImport, whyTheRunFailed } = await import('./import-runner.js');
const { readEachBoard, HttpError, sleep } = await import('./job-sources/shared.js');

// The same list of numbers every run (a "seeded" random), so a test that fails fails the same way
// again. (Math.random would pick different boards to break each time)
function randomNumbers(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// runs some work with the log captured (so the test output stays readable), and gives back what
// it returned and every line it printed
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

beforeEach(() => {
  resetFake();
  brokenTables.clear();
  for (const list of [script, asked, refuseFirst]) for (const key of Object.keys(list)) delete list[key];
  answered.clear();
  onCall = null;
  workableNow = 0;
  workableMost = 0;
  writeFileSync(foundBoardsFile, '{}');
});

after(async () => {
  globalThis.fetch = realFetch;
  await fake.stop();
  rmSync(folder, { recursive: true, force: true });
});


// ==================== A. readEachBoard (shared.ts) against made-up sites ====================
// No network and no database here: read() stands in for one call to a hiring site.

const boardsNamed = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `company${i}` }));
// one job per board that answered, so a test can see which boards' jobs came back
const jobFor = (board: string) => ({ external_id: `${board}:1` }) as ImportedJob;

// the slow-down with short times, so these tests take a second, not minutes
const SHORT: SlowDown = { pauseMs: 100, mostPauseMs: 300, slowGapMs: 5, mostGapMs: 20, giveUpAfter: 5 };
// how the importer used to work: just as fast after a 429, and never giving up
const NO_SLOW_DOWN: SlowDown = { pauseMs: 0, mostPauseMs: 0, slowGapMs: 0, mostGapMs: 0, giveUpAfter: Infinity };

// A made-up site that answers at most `most` calls in any `windowMs`, and says "too many requests"
// (429) to the rest, the way most rate limits work
function rateLimitedSite(most: number, windowMs: number) {
  const starts: number[] = [];
  let calls = 0;
  const read = async (board: { id: string }) => {
    calls++;
    const now = Date.now();
    while (starts.length > 0 && starts[0]! <= now - windowMs) starts.shift();
    if (starts.length >= most) {
      await sleep(2);
      throw new HttpError(429, null);
    }
    starts.push(now);
    await sleep(5);
    return [jobFor(board.id)];
  };
  return { read, calls: () => calls };
}

test('a site that allows 12 calls every 200ms: asking just as fast after a 429 loses most boards, slowing down reads nearly all', async () => {
  const boards = boardsNamed(120);
  const before = await quietly(() => readEachBoard('test', boards, { atOnce: 4, gapMs: 0 }, rateLimitedSite(12, 200).read, NO_SLOW_DOWN));
  const now = await quietly(() => readEachBoard('test', boards, { atOnce: 4, gapMs: 0 }, rateLimitedSite(12, 200).read, SHORT));

  assert.ok(before.result.failed.size >= 60, `the old way: ${before.result.failed.size} of 120 failed`);
  assert.ok(now.result.failed.size <= 12, `slowing down: ${now.result.failed.size} of 120 failed`);
  // every board is either read or failed (nothing lost, nothing counted twice)
  assert.equal(now.result.jobs.length + now.result.failed.size, 120);
  for (const job of now.result.jobs) assert.ok(!now.result.failed.has(job.external_id.split(':')[0]!));
});

test('a site that refuses everything: it gives up after 5 pauses, so 300 boards cost a handful of calls, not 300', async () => {
  const boards = boardsNamed(300);
  let calls = 0;
  const started = Date.now();
  const { result, log } = await quietly(() => readEachBoard('test', boards, { atOnce: 4, gapMs: 0 }, async () => {
    calls++;
    throw new HttpError(429, null);
  }, { ...SHORT, pauseMs: 20 }));

  assert.ok(calls <= 12, `${calls} calls`);
  assert.equal(result.failed.size, 300, 'every board counts as failed (their old jobs stay open)');
  assert.equal(result.jobs.length, 0);
  assert.match(log, new RegExp(`after 5 pauses in a row, so the ${300 - calls} boards left weren't asked`));
  assert.ok(Date.now() - started < 2000, 'it stops quickly instead of waiting on every board');
});

test('it waits as long as the site asks (Retry-After), but never longer than the most it allows', async () => {
  // [what the site asks for, the least and most the wait may be]: 20ms of slack below, like the
  // spacing test below
  for (const [askedMs, least, most] of [[250, 230, 600], [60 * 60 * 1000, 280, 1000]] as const) {
    const starts: number[] = [];
    await quietly(() => readEachBoard('test', boardsNamed(3), { atOnce: 1, gapMs: 0 }, async (board) => {
      starts.push(Date.now());
      if (starts.length === 1) throw new HttpError(429, askedMs);
      return [jobFor(board.id)];
    }, { ...SHORT, pauseMs: 0 }));
    const waited = starts[1]! - starts[0]!;
    assert.ok(waited >= least && waited <= most, `asked for ${askedMs}ms, waited ${waited}ms`);
  }
});

test('never more than atOnce calls at the same time, and new calls start at least gapMs apart', async () => {
  const random = randomNumbers(7);
  const starts: number[] = [];
  let now = 0;
  let most = 0;
  await readEachBoard('test', boardsNamed(30), { atOnce: 3, gapMs: 30 }, async (board) => {
    starts.push(Date.now());
    most = Math.max(most, ++now);
    await sleep(1 + Math.floor(random() * 80));
    now--;
    return [jobFor(board.id)];
  });
  assert.ok(most <= 3, `${most} at once`);
  // 10ms of slack: now and then the clock reads a few milliseconds late (once, two calls with a
  // 15ms gap looked 11ms apart), and the real gaps are a second, so that doesn't matter there.
  // Without the gap they'd start 0ms apart
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i]! - starts[i - 1]! >= 20, `calls ${i - 1} and ${i}: ${starts[i]! - starts[i - 1]!}ms apart`);
});

test('600 boards answering at random: every board ends up read, failed, or gone (never two of these), and the jobs keep the boards\' order', async () => {
  const random = randomNumbers(42);
  const boards = boardsNamed(600);
  // what each board did, by its id
  const outcome = new Map<string, string>();
  const { result } = await quietly(() => readEachBoard('test', boards, { atOnce: 4, gapMs: 0 }, async (board) => {
    assert.ok(!outcome.has(board.id), `${board.id} was asked twice`);
    const roll = random();
    const what = roll < 0.10 ? 'too-many' : roll < 0.18 ? 'broken' : roll < 0.25 ? 'network' : roll < 0.30 ? 'gone'
      : roll < 0.35 ? 'no-list' : roll < 0.40 ? 'slow' : 'ok';
    outcome.set(board.id, what);
    await sleep(what === 'slow' ? 30 : 1);
    if (what === 'too-many') throw new HttpError(429, null);
    if (what === 'broken') throw new HttpError(500, null);
    if (what === 'gone') throw new HttpError(404, null);
    if (what === 'network') throw new TypeError('fetch failed');
    if (what === 'no-list') throw new Error('the answer had no job list');
    return [jobFor(board.id)];
    // short pauses and no extra spacing, so 600 boards take a few seconds
  }, { ...SHORT, pauseMs: 5, slowGapMs: 0, mostGapMs: 0 }));

  const read = new Set(result.jobs.map((job) => job.external_id.split(':')[0]!));
  for (const { id } of boards) {
    const what = outcome.get(id);
    if (what === 'ok' || what === 'slow') assert.ok(read.has(id) && !result.failed.has(id), `${id} answered`);
    else if (what === 'gone') assert.ok(!read.has(id) && !result.failed.has(id), `${id} is gone, not failed`);
    // a failed call, or a board left out after too many refusals (no outcome)
    else assert.ok(result.failed.has(id) && !read.has(id), `${id} failed (${what ?? 'not asked'})`);
  }
  // the jobs come back in the boards' order, whatever order the calls finished in
  const order = result.jobs.map((job) => Number(job.external_id.slice('company'.length, job.external_id.indexOf(':'))));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});


// ==================== B. whole imports (runImport) against fake sites and the fake database ====================

type Site = 'workable' | 'ashby' | 'lever';
type Answer = 'ok' | 'too-many' | 'broken' | 'gone' | 'network';
// script['<site>:<board>']: what that board answers, one per call (the last one repeats). A board
// with nothing listed answers with its jobs
const script: Record<string, Answer[]> = {};
// how many times each board was asked, and the boards that answered with their jobs at least once
const asked: Record<string, number> = {};
const answered = new Set<string>();
// refuseFirst[site]: the site says "too many requests" to its next this-many calls, whatever the board
const refuseFirst: Record<string, number> = {};
// called on every board call, before it's answered (a test can break the database there)
let onCall: ((key: string, call: number) => void) | null = null;
// the most Workable calls running at the same time
let workableNow = 0;
let workableMost = 0;

// one internship per board, with the board in its title (so no two boards' jobs are merged)
function boardAnswer(site: Site, board: string): unknown {
  if (site === 'workable') {
    return {
      name: `${board} Inc`,
      jobs: [{
        title: `Software Engineering Intern ${board}`, shortcode: 'A', employment_type: null, telecommuting: false,
        url: `https://apply.workable.com/${board}/j/A/`, published_on: '2026-12-01', created_at: null,
        city: 'Boston', state: 'MA', country: 'United States', description: '<p>Build things with us.</p>',
      }],
    };
  }
  if (site === 'ashby') {
    return {
      jobs: [{
        id: 'A', title: `Product Intern ${board}`, employmentType: 'Intern', location: 'Boston, MA', isListed: true,
        isRemote: false, workplaceType: 'OnSite', jobUrl: `https://jobs.ashbyhq.com/${board}/A`,
        publishedAt: '2026-12-01T00:00:00.000Z', descriptionPlain: 'Build things with us.',
      }],
    };
  }
  return [{ id: `${board}-A`, text: `Design Intern ${board}`, hostedUrl: `https://jobs.lever.co/${board}/${board}-A`, categories: { location: 'New York, NY' } }];
}
// the external_id of a board's listed job, and of the old job a test saves for it beforehand
const listedId = (site: Site, board: string) => (site === 'lever' ? `${board}-A` : `${board}:A`);
const oldId = (site: Site, board: string) => (site === 'lever' ? `${board}-OLD` : `${board}:OLD`);

// each site's address for one board (the board is the part in brackets)
const SITE_ADDRESSES: [Site, RegExp][] = [
  ['workable', /^https:\/\/apply\.workable\.com\/api\/v1\/widget\/accounts\/([^?]+)/],
  ['ashby', /^https:\/\/api\.ashbyhq\.com\/posting-api\/job-board\/([^?]+)/],
  ['lever', /^https:\/\/api\.lever\.co\/v0\/postings\/([^?]+)/],
];

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  // the fake Supabase: the real fetch
  if (url.startsWith(fake.url)) return realFetch(input, init);
  // which site and board this call is for (anything else: 404)
  const found = SITE_ADDRESSES.map(([name, address]) => [name, address.exec(url)?.[1]] as const).find(([, board]) => board);
  if (!found) return new Response('not found', { status: 404 });
  const site = found[0];
  const board = decodeURIComponent(found[1]!);
  const key = `${site}:${board}`;
  const call = (asked[key] = (asked[key] ?? 0) + 1);
  onCall?.(key, call);
  if (site === 'workable') {
    workableNow++;
    workableMost = Math.max(workableMost, workableNow);
  }
  try {
    // a little wait, so calls made at the same time really overlap
    await sleep(site === 'workable' ? 10 : 2);
    if ((refuseFirst[site] ?? 0) > 0) {
      refuseFirst[site]!--;
      return new Response('slow down', { status: 429 });
    }
    const list = script[key] ?? ['ok'];
    const answer = list[Math.min(call, list.length) - 1]!;
    if (answer === 'too-many') return new Response('slow down', { status: 429 });
    if (answer === 'broken') return new Response('oops', { status: 500 });
    if (answer === 'gone') return new Response('not found', { status: 404 });
    if (answer === 'network') throw new TypeError('fetch failed');
    answered.add(key);
    return Response.json(boardAnswer(site, board));
  } finally {
    if (site === 'workable') workableNow--;
  }
}) as typeof fetch;

// an open job saved by an earlier run (last seen on December 1), from one board
function oldJob(site: Site, board: string) {
  return addRow('jobs', {
    source: site, external_id: oldId(site, board), title: `Old Intern ${board}`, organization: `${board} Inc`,
    type: 'internship', level: 'college', status: 'open', last_seen_at: '2026-12-01T00:00:00.000Z',
    apply_url: site === 'lever' ? `https://jobs.lever.co/${board}/${board}-OLD` : `https://example.com/${board}/OLD`,
  });
}
const jobById = (site: Site, external_id: string) =>
  tables.jobs!.find((job) => job.source === site && job.external_id === external_id);

const scheduledRun = (names: Site[]) => quietly(() => runImport(names, 0, { retryFailedBoards: true }));
const SITES: Site[] = ['workable', 'ashby', 'lever'];

test('300 boards on three sites, some refusing or broken: the run passes, every board that answered has its jobs saved, and the others\' old jobs stay open', async () => {
  const random = randomNumbers(2026);
  const sizes: Record<Site, number> = { workable: 100, ashby: 120, lever: 80 };
  const found: Record<Site, { id: string; name: string }[]> = { workable: [], ashby: [], lever: [] };
  const gone = new Set<string>();
  for (const site of SITES) {
    for (let i = 0; i < sizes[site]; i++) {
      const board = `${site}co${i}`;
      found[site].push({ id: board, name: `${board} Inc` });
      const roll = random();
      const plan: Answer[] =
        roll < 0.10 ? ['too-many', 'ok']        // refused at first, answers on the second try
        : roll < 0.13 ? ['too-many']            // refused every time
        : roll < 0.17 ? ['broken']              // broken every time
        : roll < 0.20 ? ['network', 'ok']       // the connection dropped once
        : roll < 0.24 ? ['gone']                // the company closed its board
        : ['ok'];
      script[`${site}:${board}`] = plan;
      if (plan[0] === 'gone') gone.add(`${site}:${board}`);
      oldJob(site, board);
    }
  }
  writeFileSync(foundBoardsFile, JSON.stringify(found));

  const { result: report, log } = await scheduledRun(SITES);

  assert.equal(whyTheRunFailed(report), null, 'the database was updated, so the run passes');
  for (const site of SITES) {
    for (const { id: board } of found[site]) {
      const key = `${site}:${board}`;
      if (answered.has(key)) {
        assert.equal(jobById(site, listedId(site, board))?.status, 'open', `${key}'s job is saved`);
        assert.equal(jobById(site, oldId(site, board))?.status, 'closed', `${key} answered without its old job, so it's closed`);
      } else if (gone.has(key)) {
        assert.equal(jobById(site, oldId(site, board))?.status, 'closed', `${key} is gone, so its old job is closed`);
      } else {
        assert.equal(jobById(site, oldId(site, board))?.status, 'open', `${key} never answered, so its old job stays open`);
      }
    }
    assert.ok(report.sources.find((source) => source.name === site)?.retry, `${site} had a second try`);
    assert.match(log, new RegExp(`\\n  ${site} +\\|  saved \\d+, closed \\d+ +\\|  failed: \\d+ of \\d+ boards +\\|  retry: \\d+ of \\d+ worked`));
  }
  assert.ok(workableMost <= 2, `${workableMost} Workable calls at once`);
});

test('the 00:00 run again: Workable refuses everything at first, gives up after 5 pauses, and the second try reads every board', async () => {
  const boards = Array.from({ length: 35 }, (_, i) => ({ id: `wk${i}`, name: `Wk ${i}` }));
  writeFileSync(foundBoardsFile, JSON.stringify({ workable: boards }));
  const all = ['huggingface', 'raspberrypi', 'everlaw', ...boards.map((board) => board.id)];
  for (const board of all) oldJob('workable', board);
  refuseFirst.workable = 6;

  const { result: report, log } = await scheduledRun(['workable']);

  const left = Number(/so the (\d+) boards left weren't asked/.exec(log)?.[1]);
  assert.ok(left >= 30, `${left} boards weren't asked after Workable kept refusing`);
  const total = Object.values(asked).reduce((sum, count) => sum + count, 0);
  assert.ok(total <= 38 + 6, `${total} calls: a few refused ones, then each board once`);
  const workable = report.sources[0]!;
  assert.equal(workable.failedBoards.length, 38);
  assert.equal(workable.retry?.worked, 38);
  assert.deepEqual(workable.retry?.stillFailing, []);
  assert.equal(workable.worked, true, 'every board answered in the end');
  for (const board of all) {
    assert.equal(jobById('workable', listedId('workable', board))?.status, 'open');
    assert.equal(jobById('workable', oldId('workable', board))?.status, 'closed');
  }
  assert.equal(whyTheRunFailed(report), null);
});

test('the database goes down during the second try: the run fails, and the failed board\'s old jobs stay open', async () => {
  script['workable:huggingface'] = ['too-many', 'ok'];
  oldJob('workable', 'huggingface');
  onCall = (key, call) => {
    if (key === 'workable:huggingface' && call === 2) brokenTables.add('jobs');
  };

  const { result: report, log } = await scheduledRun(['workable']);

  assert.equal(report.databaseFailed, true);
  assert.match(whyTheRunFailed(report) ?? '', /database/);
  assert.match(log, /failed: DATABASE ERROR/);
  brokenTables.clear();
  assert.equal(jobById('workable', oldId('workable', 'huggingface'))?.status, 'open');
});

test('the second try stops when its time is up, and the run still passes', async () => {
  const boards = Array.from({ length: 300 }, (_, i) => ({ id: `slow${i}`, name: `Slow ${i}` }));
  writeFileSync(foundBoardsFile, JSON.stringify({ workable: boards }));
  for (const { id } of boards) script[`workable:${id}`] = ['broken'];

  const started = Date.now();
  const { result: report, log } = await scheduledRun(['workable']);
  const tookMs = Date.now() - started;

  const workable = report.sources[0]!;
  assert.equal(workable.retry?.note, 'out of time');
  assert.equal(workable.retry!.worked + workable.retry!.stillFailing.length, 300);
  assert.ok(workable.retry!.stillFailing.length > 0);
  assert.match(log, /stopped the second try \(out of time\)/);
  // the first pass (300 boards, 2 at a time, 10ms each) and at most 5 seconds of second try
  assert.ok(tookMs < 15_000, `took ${tookMs}ms`);
  // the 3 hand-picked boards answered, so the database was updated
  assert.equal(whyTheRunFailed(report), null);
});


// ==================== C. the real command: npm run import-jobs -- --quick ====================
// import-jobs.ts runs in its own process, as in the GitHub workflow, with every job site faked by a
// small module loaded first (FAKE_SITES says what each address answers; anything else: 404). Its
// database is the fake Supabase above. The exit code is what GitHub shows: 0 passes, 1 fails

const backendFolder = fileURLToPath(new URL('..', import.meta.url));
const FAKE_SITES_MODULE = 'data:text/javascript,' + encodeURIComponent(`
  const realFetch = globalThis.fetch;
  const plan = JSON.parse(process.env.FAKE_SITES || '{}');
  const asked = {};
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(process.env.SUPABASE_URL)) return realFetch(input, init);
    for (const [part, answers] of Object.entries(plan)) {
      if (!url.includes(part)) continue;
      asked[part] = (asked[part] || 0) + 1;
      const answer = answers[Math.min(asked[part], answers.length) - 1];
      return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not here', { status: 404 });
  };
`);

type FakeAnswer = { status?: number; body?: unknown };
function importJobs(plan: Record<string, FakeAnswer[]>): Promise<{ code: number | null; output: string }> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    SUPABASE_URL: fake.url, SUPABASE_SECRET_KEY: 'not-a-real-key', FOUND_BOARDS_FILE: foundBoardsFile,
    WORKABLE_GAP_MS: '0', BOARDS_PAUSE_MS: '0', BOARDS_MOST_GAP_MS: '0', RETRY_GAP_MS: '0', RETRY_WAIT_MS: '0',
    GREENHOUSE_WAIT_MS: '0', FAKE_SITES: JSON.stringify(plan),
  };
  // no keys: the sources that need one are left out (--skip-unset), and nothing is sent anywhere
  for (const key of ['AI_API_KEY', 'USAJOBS_API_KEY', 'USAJOBS_EMAIL', 'ADZUNA_APP_ID', 'ADZUNA_APP_KEY',
    'JSEARCH_API_KEY', 'OPENWEBNINJA_API_KEY', 'NODE_OPTIONS']) delete env[key];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', FAKE_SITES_MODULE, 'src/import-jobs.ts', '--quick', '--skip-unset'],
      { cwd: backendFolder, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (part) => { output += part; });
    child.stderr.on('data', (part) => { output += part; });
    const timer = setTimeout(() => child.kill(), 90_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

test('import-jobs --quick: Workable refuses a board at first and most other sources fail, but the second try runs and the exit code is 0', async () => {
  oldJob('workable', 'huggingface');
  const { code, output } = await importJobs({
    'widget/accounts/huggingface': [{ status: 429 }, { body: boardAnswer('workable', 'huggingface') }],
    'widget/accounts/raspberrypi': [{ body: boardAnswer('workable', 'raspberrypi') }],
    'api.lever.co/v0/postings/palantir': [{ body: boardAnswer('lever', 'palantir') }],
  });
  assert.equal(code, 0, output);
  assert.match(output, /workable: trying the 1 board\(s\) that failed again/);
  assert.match(output, /workable huggingface: answered this time, saved 1 jobs/);
  assert.match(output, /Result: the database was updated, so this run passes/);
  // the other sources still saved
  assert.equal(jobById('lever', listedId('lever', 'palantir'))?.status, 'open');
  assert.equal(jobById('workable', listedId('workable', 'raspberrypi'))?.status, 'open');
  assert.equal(jobById('workable', listedId('workable', 'huggingface'))?.status, 'open');
  assert.equal(jobById('workable', oldId('workable', 'huggingface'))?.status, 'closed');
});

test('import-jobs --quick: the database is down, so the exit code is 1', async () => {
  brokenTables.add('jobs');
  const { code, output } = await importJobs({ 'widget/accounts/raspberrypi': [{ body: boardAnswer('workable', 'raspberrypi') }] });
  assert.equal(code, 1, output);
  assert.match(output, /Result: this run failed: a database call failed/);
});

test('import-jobs --quick: every site is down, so nothing is saved and the exit code is 1', async () => {
  const { code, output } = await importJobs({});
  assert.equal(code, 1, output);
  assert.match(output, /Result: this run failed: no source saved any jobs/);
});

// ---------- D. odd input from a job site (the security review of 2026-12-16) ----------

test('D: a SpeedyApply table with thousands of columns and rows is read quickly, keeping 30 columns', async () => {
  const { tablesIn } = await import('./job-sources/speedyapply.js');
  // a real table still reads the same
  const normal = tablesIn('| Company | Position |\n|---|---|\n| Acme | Data Intern |\n');
  assert.deepEqual(normal, [{ columns: ['company', 'position'], rows: [{ company: 'Acme', position: 'Data Intern' }] }]);
  // a first line with 100,000 columns, then 50,000 rows: 5 billion steps before, 1.5 million now
  const huge = '|' + ' c |'.repeat(100_000) + '\n' + '|\n'.repeat(50_000);
  const started = Date.now();
  const tables = tablesIn(huge);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  assert.equal(tables[0]!.columns.length, 30);
  assert.equal(tables[0]!.rows.length, 50_000);
});

test('D: a wait setting too big for setTimeout is cut down, and one that isn\'t a number falls back', async () => {
  const { msFromEnv } = await import('./job-sources/shared.js');
  process.env.TEST_WAIT_MS = '1e10';
  assert.equal(msFromEnv('TEST_WAIT_MS', 1000), 2_147_483_647);
  process.env.TEST_WAIT_MS = 'abc';
  assert.equal(msFromEnv('TEST_WAIT_MS', 1000), 1000);
  process.env.TEST_WAIT_MS = '250';
  assert.equal(msFromEnv('TEST_WAIT_MS', 1000), 250);
  delete process.env.TEST_WAIT_MS;
});
