// Greenhouse: a hiring site many companies use. Their job boards are public, no key needed,
// but each call only covers one company.
// docs: https://developers.greenhouse.io/job-board.html
import {
  fetchJson, isInternTitle, guessType, guessSetting, toDate, toTime, htmlToText, isWebLink,
  isGone, isOutsideUS, atMostAtOnce, boardsResult, boardInId, BOARDS_AT_ONCE, msFromEnv,
  type ImportedJob, type SourceResult,
} from './shared.js';
import { boardsFor } from './found-boards.js';

// board tokens: the company's name in boards.greenhouse.io/<token>.
// checked 2026-11-13: each of these had at least 2 intern jobs listed.
// to add a company, add its token here (a wrong token just logs "no board there").
// Hundreds more are read from found-boards.json (found-boards.ts), which npm run find-boards fills
const BOARDS = [
  'stripe', 'coinbase', 'lyft', 'pinterest', 'databricks',
  'samsara', 'figma', 'cloudflare', 'airbnb', 'datadog',
];

// only the fields we use (the real response has more)
export type GreenhouseJob = {
  id: number;
  title: string;
  company_name: string | null;
  absolute_url: string;
  location: { name: string } | null;
  content: string | null;               // the description, as HTML with < > written as &lt; &gt;
  application_deadline: string | null;  // usually null
  first_published?: string | null;      // when the company first posted it
};


// ---------- Asking Greenhouse slowly enough ----------
// Greenhouse stops answering ("HTTP 429", too many requests) once we ask it about a thousand
// things in a few seconds, and then refuses every call for a while. In the scheduled imports,
// about 200 of the 372 boards failed that way, all in the same second (2026-11-29), so their
// old jobs were never closed and GitHub marked the run as failed. So:
//   1. fewer calls: a board with 2 or more internships is read in ONE call with every post on
//      it (?content=true), not one call per internship. Only for boards with at most
//      ONE_CALL_MOST jobs: a big company's whole board can be over 40 MB (see fetchGreenhouse)
//   2. spaced out: a new call starts at most every GAP_MS, for all the boards read at once
//   3. after a 429: every call waits (30 seconds, then 60, then 120), then tries again, and
//      the calls after that are spaced out twice as much. A call refused MOST_TRIES times
//      counts as failed, like before

// 138 jobs with every post was 1.6 MB (Figma, 2026-11-30), so 150 is about 2 MB
const ONE_CALL_MOST = 150;
// The most internships read from one board, one call each (a big board, step 2 in fetchGreenhouse).
// A real company has far fewer; without a limit, one board listing thousands of "interns" could
// keep Refresh calling for hours (the security review of 2026-12-16)
const MOST_ONE_BY_ONE = 300;
// A post's words are cut to this many characters as soon as it's read, so a board's posts aren't
// all kept whole (up to 40 MB each) until every board is done. storableJob in shared.ts cuts them
// to 30,000 letters later anyway, so this keeps more than enough
const MOST_KEPT = 100_000;
const GAP_MS = 100;               // at most 10 new calls a second, to start with
const MOST_GAP_MS = 2000;         // ...and never slower than one every 2 seconds
// how long to wait after the first 429. The tests set GREENHOUSE_WAIT_MS to 0, so they don't wait
// (msFromEnv: a setting that isn't a number falls back to 30 seconds. Number('abc') would be NaN,
// and the wait loop in askGreenhouse would never end)
const FIRST_WAIT_MS = msFromEnv('GREENHOUSE_WAIT_MS', 30_000);
const MOST_TRIES = 4;

// The spacing, shared by every Greenhouse call in one import (times are in milliseconds, like
// Date.now()):
//   gapMs        how long between the starts of two calls (it doubles after each 429)
//   nextAt       the earliest time the next call may start (the last call's start + gapMs)
//   pausedUntil  after a 429: no call starts before this
type Pace = { gapMs: number; nextAt: number; pausedUntil: number };

// true when a call failed because Greenhouse said we asked too much (HTTP 429)
function isTooMany(err: unknown): boolean {
  return err instanceof Error && err.message === 'HTTP 429';
}

// waits ms milliseconds (right away if it's 0 or less)
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// fetchJson, but waiting for this call's turn first, and trying again after a 429 (see above)
async function askGreenhouse(url: string, pace: Pace): Promise<unknown> {
  for (let tries = 1; ; tries++) {
    // wait until this call may start: gapMs after the last call started, and not during a pause.
    // It checks again after waking up, since another call (or a 429) may have come first.
    // Nothing else can run between the check and the start below (JavaScript does one thing at
    // a time until an "await"), so two calls never start closer together than gapMs
    for (;;) {
      const waitMs = Math.max(pace.nextAt, pace.pausedUntil) - Date.now();
      if (waitMs <= 0) break;
      await sleep(waitMs);
    }
    pace.nextAt = Date.now() + pace.gapMs;
    try {
      return await fetchJson(url);
    } catch (err) {
      if (!isTooMany(err) || tries === MOST_TRIES) throw err;
      // 30 seconds, then 60, then 120 (** is "to the power of")
      const waitMs = FIRST_WAIT_MS * 2 ** (tries - 1);
      // every call waits, not just this one: Greenhouse refuses all of them for a while.
      // Several calls can get a 429 at once: the longest wait wins (they don't add up), and the
      // spacing only doubles (and the log only says so) when a NEW pause starts
      const now = Date.now();
      if (pace.pausedUntil <= now) {
        pace.gapMs = Math.min(pace.gapMs * 2, MOST_GAP_MS);
        console.log(`greenhouse: asked too fast (HTTP 429), waiting ${Math.round(waitMs / 1000)} seconds, then one call every ${pace.gapMs}ms`);
      }
      pace.pausedUntil = Math.max(pace.pausedUntil, now + waitMs);
    }
  }
}


// Each board is read in two steps:
//   1. its list of jobs, titles and places only. Small, even for a company with thousands of jobs
//   2. the full posts of its internships (in the US): one call with every post on the board if
//      it has 2 or more and isn't big (see ONE_CALL_MOST above), or else one call per internship
// (Asking for the list WITH every description right away is one call, but for a big company like
// Anduril it's over 40 MB, more than we read at once (MOST_BYTES in shared.ts), and a few of those
// at the same time could use up the server's memory during Refresh. Step 1 says how big it is)
export async function fetchGreenhouse(): Promise<SourceResult> {
  // the hand-picked boards, then the found ones (no company twice)
  const boards = boardsFor('greenhouse', BOARDS.map((id) => ({ id, name: id }))).map((board) => board.id);
  // each board's jobs in its own spot, so the list comes out in the same order every run
  // (the boards finish in a different order each time, since a few run at once)
  const jobsByBoard: ImportedJob[][] = boards.map(() => []);
  // the boards whose calls failed this time (their old jobs stay open, see boardsResult)
  const failed = new Set<string>();
  // the spacing between calls, for this import (see askGreenhouse)
  const pace: Pace = { gapMs: GAP_MS, nextAt: 0, pausedUntil: 0 };

  // a few companies at a time (BOARDS_AT_ONCE), not all at once, so we don't flood their servers
  await atMostAtOnce(boards, BOARDS_AT_ONCE, async (board, index) => {
    const jobs = jobsByBoard[index]!;
    // encodeURIComponent: the board name goes inside the address, so it can't change the address
    const boardUrl = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs`;
    try {
      // 1. the list (no descriptions)
      const body = (await askGreenhouse(boardUrl, pace)) as { jobs: GreenhouseJob[] };
      // no list at all means the answer changed shape, not "no jobs": count it as failed
      if (!Array.isArray(body?.jobs)) throw new Error('the answer had no job list');

      // the internships in the US. "as { jobs: GreenhouseJob[] }" above only tells TypeScript
      // what to expect, and nothing checks it while running, so a job missing what our table
      // requires (or that's null) is skipped instead of making the whole save fail
      const internships = body.jobs.filter((job) =>
        typeof job?.id === 'number' && typeof job.title === 'string' && isWebLink(job.absolute_url)
        && isInternTitle(job.title) && !isOutsideUS(typeof job.location?.name === 'string' ? job.location.name : null));

      // Keeps one full post (right away, so if the board fails partway, the posts read before
      // that are still saved). A job that can't be read at all (a location that's a number, so
      // .trim() throws) is skipped on its own, so it doesn't lose the rest of this company's jobs
      const keep = (job: GreenhouseJob) => {
        try {
          if (typeof job?.id !== 'number' || typeof job.title !== 'string' || !isWebLink(job.absolute_url)) return;
          const row = toImportedJob(job, board);
          if (row.description && row.description.length > MOST_KEPT) row.description = row.description.slice(0, MOST_KEPT);
          jobs.push(row);
        } catch {
          console.error(`greenhouse ${board}: skipped one job that couldn't be read`);
        }
      };

      // 2. the internships' full posts (the list doesn't have the descriptions)
      if (internships.length >= 2 && body.jobs.length <= ONE_CALL_MOST) {
        // one call with every post on the board
        const full = (await askGreenhouse(`${boardUrl}?content=true`, pace)) as { jobs: GreenhouseJob[] };
        if (!Array.isArray(full?.jobs)) throw new Error('the answer had no job list');
        // each post by its id, to pick out the internships in step 1's order (the same every run).
        // One taken down since step 1 isn't in it, so it's just left out
        const byId = new Map(full.jobs.map((job) => [job?.id, job]));
        for (const listed of internships) {
          const post = byId.get(listed.id);
          if (post) keep(post);
        }
      } else {
        // one call per internship (only one internship, or a big board), at most MOST_ONE_BY_ONE
        if (internships.length > MOST_ONE_BY_ONE) {
          console.log(`greenhouse ${board}: lists ${internships.length} internships, reading the first ${MOST_ONE_BY_ONE}`);
        }
        for (const listed of internships.slice(0, MOST_ONE_BY_ONE)) {
          let job: GreenhouseJob;
          try {
            job = (await askGreenhouse(`${boardUrl}/${listed.id}`, pace)) as GreenhouseJob;
          } catch (err) {
            // taken down since step 1: it's gone, so it's just left out
            if (isGone(err)) continue;
            throw err;   // anything else: this board failed (the catch at the bottom)
          }
          keep(job);
        }
      }
    } catch (err) {
      if (isGone(err)) {
        // the list itself is gone: the company closed this board (or moved to another hiring
        // site), so it has no jobs here now and its old ones can be closed. Not a failure
        console.log(`greenhouse ${board}: no board there any more (npm run find-boards takes it off the list)`);
        return;
      }
      // one company failing shouldn't stop the others. The jobs already read from it are still
      // saved, and its old ones stay open until a run that reads it all (see boardsResult)
      console.error(`greenhouse ${board} failed:`, err);
      failed.add(board);
    }
  });

  return boardsResult('greenhouse', jobsByBoard.flat(), boards.length, failed, boardInId);
}


// turns one Greenhouse job into one row for our jobs table
export function toImportedJob(job: GreenhouseJob, board: string): ImportedJob {
  const location = job.location?.name?.trim() || null;

  return {
    source: 'greenhouse',
    // put the board in front of the id, so two companies can never end up with the same id
    external_id: `${board}:${job.id}`,
    title: job.title.trim(),
    organization: job.company_name?.trim() || board,
    type: guessType(job.title),
    // Greenhouse doesn't say who can apply. Company internships are almost always for
    // college students, so 'college' is the closest fit.
    level: 'college',
    location,
    setting: guessSetting(location),   // e.g. "Hybrid - New York, NY" -> 'hybrid'
    paid: null,       // pay is only written inside the description, if at all
    pay_text: null,
    deadline: toDate(job.application_deadline),
    description: htmlToText(job.content, { escaped: true }),   // escaped: see htmlToText in shared.ts
    requirements: [],
    apply_url: job.absolute_url,
    // first_published, not updated_at: updated_at changes every time the company edits the post
    posted_at: toTime(job.first_published),
  };
}
