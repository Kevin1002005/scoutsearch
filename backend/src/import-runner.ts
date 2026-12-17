// The importer's steps (plans.md Task JB2): pulls internships from outside job sites into our jobs
// table. Two things run it:
//   npm run import-jobs          (import-jobs.ts) by hand, and on a timer on GitHub (update-jobs.yml)
//   Refresh on Opportunities     (POST /api/jobs/refresh in jobs.ts) the sources in refreshSources()
// After the sources, the scheduled import tries the company boards that failed once more
// (tryFailedBoardsAgain below). Then a free AI model tags the new jobs with the majors and skills they
// fit (ai-tags.ts), if AI_API_KEY is set. Last, the log gets a summary: one line per source.
import { supabase } from './db.js';
import { fetchGreenhouse } from './job-sources/greenhouse.js';
import { fetchLever, readLeverBoard, leverBoardOf } from './job-sources/lever.js';
import { fetchJSearch } from './job-sources/jsearch.js';
import { fetchAshby, readAshbyBoard } from './job-sources/ashby.js';
import { fetchSmartRecruiters } from './job-sources/smartrecruiters.js';
import { fetchWorkable, readWorkableBoard } from './job-sources/workable.js';
import { fetchUsaJobs } from './job-sources/usajobs.js';
import { fetchSimplify } from './job-sources/simplify.js';
import { fetchAdzuna } from './job-sources/adzuna.js';
import { fetchNsf } from './job-sources/nsf.js';
import { fetchPrecollege } from './job-sources/precollege.js';
import { fetchCo0oper } from './job-sources/co0oper.js';
import { fetchVansh, followVanshLinks } from './job-sources/vanshb03.js';
import { fetchSpeedyApply } from './job-sources/speedyapply.js';
import { fetchWebFinds } from './job-sources/web.js';
import { tagNewJobs } from './ai-tags.js';
import {
  isForOurStudents, mergeSimilarJobs, jobKey, simplifyUrl, storableJob, boardInId, keepBoardsOpen,
  isGone, isTooMany, sleep, msFromEnv, HttpError,
  type ImportedJob, type SourceResult, type BoardOf,
} from './job-sources/shared.js';

// how long a search service's job stays listed after it last showed up in a search (see keepDays)
const SEARCH_KEEP_DAYS = 14;

// every source we import from, in this order.
//
// aggregator: true is for sites that collect jobs from OTHER sites (JSearch gets them from
// Google for Jobs). Their copy of a job is skipped if a direct source (like Greenhouse)
// already has it, because the direct one is more complete and stays up to date.
// that's also why aggregators go LAST in this list: the direct sources save first.
// finishJobs is for a source that needs one more step once the duplicates are gone
// (vanshb03 follows its short links then, so it never follows the links of jobs we won't save)
// keepDays is for search services (JSearch, Adzuna): each search only sends back its top results,
// so a job missing from today's answer is usually still open, just pushed down by newer ones.
// Their jobs are only closed once they haven't come back for keepDays days. (Company boards and
// the GitHub lists send their whole list, so a missing job there really is gone: closed right away)
// retry is for a source that reads many company boards: see BoardRetry below
type Source = {
  name: ImportedJob['source'];
  fetchJobs: () => Promise<SourceResult>;
  aggregator?: boolean;
  finishJobs?: (jobs: ImportedJob[]) => Promise<ImportedJob[]>;
  keepDays?: number;
  retry?: BoardRetry;
};

// How to read ONE company board again (it throws if that fails), and which board a saved job came
// from. The scheduled import uses them for a second try at the boards that failed
// (tryFailedBoardsAgain below). Greenhouse doesn't have one: every Greenhouse call already waits and
// tries again, up to 4 times, when it's told "too many requests" (askGreenhouse in greenhouse.ts).
// SmartRecruiters doesn't have one yet: it reads a company in up to 10 pages, not one call. It can
// get one the same way if its boards start failing
type BoardRetry = { readBoard: (board: string) => Promise<ImportedJob[]>; boardOf: BoardOf };

export const SOURCES: Source[] = [
  // company job boards (no key)
  { name: 'greenhouse', fetchJobs: fetchGreenhouse },
  { name: 'lever', fetchJobs: fetchLever, retry: { readBoard: readLeverBoard, boardOf: leverBoardOf } },
  { name: 'ashby', fetchJobs: fetchAshby, retry: { readBoard: readAshbyBoard, boardOf: boardInId } },
  { name: 'smartrecruiters', fetchJobs: fetchSmartRecruiters },
  { name: 'workable', fetchJobs: fetchWorkable, retry: { readBoard: readWorkableBoard, boardOf: boardInId } },
  // government internships: skips itself (and says so) without USAJOBS_API_KEY and USAJOBS_EMAIL
  { name: 'usajobs', fetchJobs: fetchUsaJobs },
  // research programs for undergrads (and a few for high schoolers), from the National Science Foundation
  { name: 'nsf', fetchJobs: fetchNsf },
  // hand-checked high school summer programs (precollege-finder)
  { name: 'precollege', fetchJobs: fetchPrecollege },
  // lists that collect jobs from other sites, last. GitHub lists first (no limits), then the
  // search services. The lists overlap, so each one only adds the jobs the ones before it don't have.
  // First of them: the jobs students found with "Search the web" (web-search.ts), each checked
  // again on its hiring site (a company board we read directly has the same job: that copy wins)
  { name: 'web', fetchJobs: fetchWebFinds, aggregator: true },
  { name: 'simplify', fetchJobs: fetchSimplify, aggregator: true },
  { name: 'vanshb03', fetchJobs: fetchVansh, aggregator: true, finishJobs: followVanshLinks },
  { name: 'co0oper', fetchJobs: fetchCo0oper, aggregator: true },
  { name: 'speedyapply', fetchJobs: fetchSpeedyApply, aggregator: true },
  // skips itself (and says so) if JSEARCH_API_KEY isn't in secrets.env
  { name: 'jsearch', fetchJobs: fetchJSearch, aggregator: true, keepDays: SEARCH_KEEP_DAYS },
  // skips itself (and says so) without ADZUNA_APP_ID and ADZUNA_APP_KEY
  { name: 'adzuna', fetchJobs: fetchAdzuna, aggregator: true, keepDays: SEARCH_KEEP_DAYS },
];

// the settings each source needs before it can run (the others need none). Without them it skips
// itself and counts as failed, so its old jobs aren't closed (see each source's file).
// Each inner list is one way to set it up: JSearch works with either of its two keys (jsearch.ts)
export const KEYS_NEEDED: Partial<Record<ImportedJob['source'], string[][]>> = {
  jsearch: [['JSEARCH_API_KEY'], ['OPENWEBNINJA_API_KEY']],
  adzuna: [['ADZUNA_APP_ID', 'ADZUNA_APP_KEY']],
  usajobs: [['USAJOBS_API_KEY', 'USAJOBS_EMAIL']],
};

// true if a source has what it needs to run (all the keys of at least one of its ways)
export function keysSet(name: ImportedJob['source']): boolean {
  const ways = KEYS_NEEDED[name];
  return !ways || ways.some((keys) => keys.every((key) => Boolean(process.env[key])));
}

// the ones Refresh on Opportunities runs (POST /api/jobs/refresh): everything without a daily
// limit. JSearch (about 200 requests a month) and Adzuna (a daily limit) only run from the
// importer, so a busy demo can't use them up. USAJOBS only if its key is set (without it, it
// would skip itself, and the check would look like it failed)
export function refreshSources(): ImportedJob['source'][] {
  const names: ImportedJob['source'][] = [
    'greenhouse', 'lever', 'ashby', 'smartrecruiters', 'workable', 'nsf', 'precollege',
    'web', 'simplify', 'vanshb03', 'co0oper', 'speedyapply',
  ];
  if (process.env.USAJOBS_API_KEY && process.env.USAJOBS_EMAIL) names.push('usajobs');
  return names;
}


// ---------- What a run reports ----------

// What happened to one source in a run: for the summary at the end of the log, and for deciding
// whether the run failed (whyTheRunFailed below)
export type SourceReport = {
  name: ImportedJob['source'];
  worked: boolean;          // it got (almost) every list, saved them, and closed its gone jobs
  databaseFailed: boolean;  // a database call failed: the one thing that fails a scheduled run
  crashed: boolean;         // the import threw (a bug, or a list with something we didn't expect)
  saved: number;            // jobs saved (new or updated) in the first pass
  closed: number | null;    // gone jobs closed in the first pass (null: that step didn't run)
  failedBoards: string[];   // company boards whose call failed (only the sources that read boards)
  boardCount: number;       // how many boards it read (0 for the other sources)
  retry: RetryReport | null;   // the second try at its failed boards, if there was one
  runStartedAt: string;     // when this source's first pass started (the second try needs it)
};

// The second try at one source's failed boards (tryFailedBoardsAgain below)
type RetryReport = {
  worked: number;           // boards that answered this time
  saved: number;            // jobs saved from them
  closed: number | null;    // gone jobs closed afterwards (null: that step didn't run)
  stillFailing: string[];   // boards that failed again (or weren't tried, see note)
  note: string | null;      // why it stopped early, if it did ("out of time", ...)
};

// What a whole run reports (runImport gives this back)
export type ImportReport = {
  sources: SourceReport[];
  everythingWorked: boolean;  // every source worked (Refresh saves this: jobs.ts)
  databaseFailed: boolean;    // some database call failed
  saved: number;              // jobs saved by every source together, the second tries too
};

function newReport(name: ImportedJob['source'], runStartedAt: string): SourceReport {
  return {
    name, worked: false, databaseFailed: false, crashed: false, saved: 0, closed: null,
    failedBoards: [], boardCount: 0, retry: null, runStartedAt,
  };
}

// true if something about this source still wasn't right at the end of the run
export function hadProblems(source: SourceReport): boolean {
  return !source.worked || (source.retry ? source.retry.stillFailing.length : source.failedBoards.length) > 0;
}

// The scheduled import's exit code (import-jobs.ts). The run only counts as failed (a red X on
// GitHub, and an email) when something is really wrong: a database call failed, or nothing at all
// got saved. One source or a few boards failing is normal (a site is down, or says "too many
// requests"): the summary says which, their old jobs stay open, and the next run tries them again.
// Gives back why the run failed, or null if it didn't. (Until 2026-12-16 any failing source failed
// the run, so about half the scheduled runs were red even though the database had been updated)
export function whyTheRunFailed(report: ImportReport): string | null {
  if (report.databaseFailed) return 'a database call failed (see the errors above)';
  if (report.saved === 0) return 'no source saved any jobs';
  return null;
}


// ---------- One source ----------

// the companies+titles and links of every open job from the OTHER sources, so an aggregator
// can skip jobs we already have. returns null if the database call fails.
async function jobsFromOtherSources(name: string): Promise<Set<string> | null> {
  const taken = new Set<string>();
  // Supabase sends at most 1000 rows per call, so ask 1000 at a time until a page comes back short
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('jobs')
      .select('organization, title, apply_url')
      .neq('source', name)
      .neq('source', 'employer')
      // nor a student's web find: anyone logged in can save one, under whatever company name the
      // hiring-site account gives itself, so a find saved first could make every list drop that
      // company's real listing (the security review of 2026-12-16). A list's copy and a web find
      // of the same job can both show; that's better than the real one going missing
      .neq('source', 'web')
      .eq('status', 'open')
      .order('id')   // a set order, so no job is missed or read twice between pages
      .range(from, from + 999);

    if (error) {
      console.error(`${name}: reading other sources' jobs failed`, error);
      return null;
    }
    for (const job of data) {
      taken.add(jobKey(job));
      if (job.apply_url) taken.add(simplifyUrl(job.apply_url));
    }
    if (data.length < 1000) return taken;
  }
}


// For a search service (keepDays): the ids of its open jobs that weren't in this run and that
// another source has (same company + title, or same link: taken). null if the database call fails
async function olderCopiesOf(name: string, runStartedAt: string, taken: Set<string>): Promise<string[] | null> {
  const ids: string[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('jobs')
      .select('id, organization, title, apply_url')
      .eq('source', name)
      .eq('status', 'open')
      .lt('last_seen_at', runStartedAt)
      .order('id')
      .range(from, from + 999);
    if (error) {
      console.error(`${name}: reading its older jobs failed`, error);
      return null;
    }
    for (const job of data) {
      if (taken.has(jobKey(job)) || (job.apply_url && taken.has(simplifyUrl(job.apply_url)))) ids.push(job.id);
    }
    if (data.length < 1000) return ids;
  }
}


// JB2b, for one source: fetch -> drop duplicate ids -> save -> close jobs the source took down.
// Gives back what happened (SourceReport above), for the summary at the end
async function importSource({ name, fetchJobs, aggregator, finishJobs, keepDays }: Source): Promise<SourceReport> {
  // every row saved in this run gets this exact time as last_seen_at.
  // afterwards, an open job from this source with an OLDER last_seen_at wasn't in
  // today's list, which means the company took it down.
  const runStartedAt = new Date().toISOString();
  const report = newReport(name, runStartedAt);
  // a database call failed: stop here, and close nothing (closing jobs now could close the ones
  // we just failed to save)
  const databaseFailed = () => {
    report.databaseFailed = true;
    return report;
  };

  const result = await fetchJobs();
  const allFetchesWorked = result.allFetchesWorked;
  report.failedBoards = result.failedBoards ?? [];
  report.boardCount = result.boardCount ?? 0;
  // storableJob (shared.ts) removes the characters Postgres can't store. It runs FIRST, so the
  // checks below see the same title the database will: "Ph\u0000D Intern" would pass them as it
  // is, then turn into "PhD Intern", which the database refuses (and the whole save fails)
  const fetched = result.jobs.map(storableJob);

  // 1. only jobs high schoolers or college undergrads can apply to (no PhD, master's,
  // MBA, or new-grad jobs). jobs.sql has a matching rule, so they can't get in another way.
  const forOurStudents = fetched.filter((job) => isForOurStudents(job.title, job.description));

  // 2. merge copies of the same job (same company + title, like one post per city) into one row
  let jobs = mergeSimilarJobs(forOurStudents);

  // 3. aggregators only: skip jobs a direct source already has (same company + title, or same link).
  // a skipped job isn't saved this run, so if an older run saved it, step 5 below closes that copy.
  let taken: Set<string> | null = null;
  if (aggregator) {
    taken = await jobsFromOtherSources(name);
    if (!taken) return databaseFailed();   // can't tell what's a duplicate, so save nothing and close nothing
    jobs = jobs.filter((job) => !taken!.has(jobKey(job)) && !taken!.has(simplifyUrl(job.apply_url)));
  }
  // the source's last step, if it has one. Its new links can show more duplicates, so check again
  if (finishJobs) {
    jobs = await finishJobs(jobs);
    if (taken) jobs = jobs.filter((job) => !taken!.has(simplifyUrl(job.apply_url)));
  }

  console.log(
    `${name}: fetched ${fetched.length}, ${fetched.length - forOurStudents.length} not for our students, ` +
    `${forOurStudents.length - jobs.length} merged or already listed`
  );

  // lists that collect jobs from other sites sometimes list one posting twice (two titles, or
  // two seasons, with the same link): keep one per link. Sorted by id first, so the SAME copy
  // is kept every run (otherwise the other one would be closed and reopened each time)
  if (aggregator) {
    const links = new Set<string>();
    jobs = [...jobs].sort((a, b) => (a.external_id < b.external_id ? -1 : 1)).filter((job) => {
      const link = simplifyUrl(job.apply_url);
      if (links.has(link)) return false;
      links.add(link);
      return true;
    });
  }

  // 4. save (saveJobs below)
  const saved = await saveJobs(name, jobs, runStartedAt);
  if (saved === null) return databaseFailed();
  report.saved = saved;

  // a search service's older copy of a job that another source has now (step 3 skipped it) is
  // closed right away, not after keepDays, so the same job isn't listed twice
  if (keepDays && taken) {
    const copies = await olderCopiesOf(name, runStartedAt, taken);
    if (copies === null) return databaseFailed();
    for (let from = 0; from < copies.length; from += 100) {
      const { error } = await supabase.from('jobs').update({ status: 'closed' }).in('id', copies.slice(from, from + 100));
      if (error) {
        console.error(`${name}: closing copies of other sources' jobs failed`, error);
        return databaseFailed();
      }
    }
    if (copies.length > 0) console.log(`${name}: closed ${copies.length} older copies of jobs another source has`);
  }

  if (!allFetchesWorked) {
    console.log(`${name}: saved ${saved} jobs. Some companies failed, so no old jobs were closed.`);
    return report;
  }

  // 5. close this source's open jobs that weren't in today's list (for a search service, the
  // ones that haven't come back for keepDays days)
  const closeBefore = keepDays
    ? new Date(Date.parse(runStartedAt) - keepDays * 24 * 60 * 60 * 1000).toISOString()
    : runStartedAt;
  const closed = await closeOldJobs(name, closeBefore, result.keepOpen);
  if (closed === null) return databaseFailed();
  report.closed = closed;
  report.worked = true;

  console.log(`${name}: saved ${saved} jobs, closed ${closed} that are gone`);
  return report;
}

// Step 4 of importSource (the second try uses it too): saves one source's jobs, each with
// last_seen_at = lastSeenAt. Gives back how many it saved, or null if the database refused
async function saveJobs(name: string, jobs: ImportedJob[], lastSeenAt: string): Promise<number | null> {
  // an id longer than 1000 bytes is skipped: the database can't index one past about 2700 bytes,
  // and ONE such row would make the whole batch, and every batch after it, fail to save
  const tooLong = jobs.filter((job) => Buffer.byteLength(job.external_id) > 1000).length;
  if (tooLong > 0) {
    console.error(`${name}: skipped ${tooLong} job(s) with an id too long to save`);
    jobs = jobs.filter((job) => Buffer.byteLength(job.external_id) <= 1000);
  }
  // and a link longer than 500 letters too (isWebLink's limit, which most sources already check):
  // a student could never save that job to their tracker, whose links are at most 500
  // (applications.sql), and a huge one could make the whole batch too big to send (the security
  // review of 2026-12-16)
  const longLinks = jobs.filter((job) => job.apply_url.length > 500).length;
  if (longLinks > 0) {
    console.error(`${name}: skipped ${longLinks} job(s) with a link too long to save`);
    jobs = jobs.filter((job) => job.apply_url.length <= 500);
  }

  // drop duplicate ids (keep the last one). Postgres refuses to save a batch that
  // has the same job in it twice ("ON CONFLICT DO UPDATE command cannot affect row a second time")
  const byId = new Map<string, ImportedJob>();
  for (const job of jobs) {
    // (storableJob already ran, so two ids that only differed by a character
    // Postgres can't store count as one job here)
    byId.set(job.external_id, job);
  }
  const rows = [...byId.values()].map((job) => ({
    ...job,
    status: 'open',               // the company still lists it, so it's open (even if we closed it before)
    last_seen_at: lastSeenAt,
  }));

  // upsert = insert new jobs, update the ones we already have.
  // "already have" means same source + external_id: the unique rule in jobs.sql.
  // id and created_at aren't in the rows, so new jobs get their defaults and old jobs keep theirs.
  // 500 at a time: one huge batch (SimplifyJobs has thousands) could be too big for one request
  for (let from = 0; from < rows.length; from += 500) {
    const { error } = await supabase
      .from('jobs')
      .upsert(rows.slice(from, from + 500), { onConflict: 'source,external_id' });

    if (error) {
      console.error(`${name}: saving failed`, error);
      return null;
    }
  }
  return rows.length;
}

// Closes a source's open jobs last seen before closeBefore, and gives back how many (null if the
// database call fails). keepOpen (see SourceResult in shared.ts): the jobs from company boards that
// failed this time are left open, so those are looked at one by one first
async function closeOldJobs(name: string, closeBefore: string, keepOpen?: SourceResult['keepOpen']): Promise<number | null> {
  if (!keepOpen) {
    const { data: closed, error } = await supabase
      .from('jobs')
      .update({ status: 'closed' })
      .eq('source', name)
      .eq('status', 'open')
      .lt('last_seen_at', closeBefore)
      .select('id');   // ask for the closed rows back, just so we can count them
    if (error) {
      console.error(`${name}: closing old jobs failed`, error);
      return null;
    }
    return closed.length;
  }
  // read every old open job first (1000 at a time), then close the ones not kept open
  const ids: string[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('jobs')
      .select('id, external_id, apply_url')
      .eq('source', name)
      .eq('status', 'open')
      .lt('last_seen_at', closeBefore)
      .order('id')
      .range(from, from + 999);
    if (error) {
      console.error(`${name}: reading old jobs failed`, error);
      return null;
    }
    for (const job of data) if (!keepOpen(job)) ids.push(job.id);
    if (data.length < 1000) break;
  }
  // 100 ids per request, so the address doesn't get too long
  let closedCount = 0;
  for (let from = 0; from < ids.length; from += 100) {
    // (the same last_seen_at check again: another import of this source running at the same time,
    // like Refresh while the scheduled one runs, may have seen one of these since we read it)
    const { data: closed, error } = await supabase.from('jobs').update({ status: 'closed' })
      .in('id', ids.slice(from, from + 100)).eq('status', 'open').lt('last_seen_at', closeBefore)
      .select('id');
    if (error) {
      console.error(`${name}: closing old jobs failed`, error);
      return null;
    }
    closedCount += closed.length;
  }
  return closedCount;
}


// ---------- A second try at the company boards that failed (the scheduled import only) ----------
// A company board usually fails because its hiring site said we asked too much ("HTTP 429"):
// Workable refused 37 of our 38 boards in one run (2026-12-16), so none of their jobs were
// updated. A few minutes later, once every other source is done, the site usually answers again.
// So the scheduled import goes back to each failed board, ONE at a time:
//   - it waits RETRY_GAP_MS before each call, so the boards aren't asked back to back
//   - after a 429 it waits as long as the site asked (its Retry-After header), or else 30
//     seconds, then 60 (doubling, like askGreenhouse in greenhouse.ts), but never more than
//     RETRY_MOST_WAIT_MS, and then asks again
//   - at most RETRY_MOST_TRIES calls per board. A board that fails every time stays failed (its
//     old jobs stay open until a run that reads it). If the site said "too many requests" to every
//     call for one board, the rest of that site's boards wait for the next run too: asking more
//     would only make the run longer
//   - the whole second try stops after RETRY_PASS_MOST_MS, so a run can't hang (the workflow
//     gives up after 45 minutes)
// A board that answers has its jobs saved, and its old jobs that weren't in the answer are closed.
// Refresh doesn't do this: it runs inside the website's own server, and the next scheduled run
// (at most 6 hours later) reads those boards again anyway
const RETRY_MOST_TRIES = 3;
// the tests set RETRY_GAP_MS and RETRY_WAIT_MS to 0, so they don't wait, and RETRY_PASS_MOST_MS to a
// fraction of a second, to check the second try stops when the time is up
const RETRY_GAP_MS = msFromEnv('RETRY_GAP_MS', 3000);
const RETRY_FIRST_WAIT_MS = msFromEnv('RETRY_WAIT_MS', 30_000);
const RETRY_MOST_WAIT_MS = 2 * 60 * 1000;
const RETRY_PASS_MOST_MS = msFromEnv('RETRY_PASS_MOST_MS', 10 * 60 * 1000);

// How long to wait after a board's refusals-th "too many requests" (429): as long as the site asked
// (Retry-After), or else 30 seconds, then 60, then 120. Never more than RETRY_MOST_WAIT_MS
export function waitAfterTooMany(err: unknown, refusals: number, firstWaitMs = RETRY_FIRST_WAIT_MS): number {
  const asked = err instanceof HttpError ? err.retryAfterMs : null;
  return Math.min(asked ?? firstWaitMs * 2 ** (refusals - 1), RETRY_MOST_WAIT_MS);
}

// One board, up to RETRY_MOST_TRIES calls (see above). jobs: its jobs (none if the board is gone
// now), or null if it still failed. stop: a reason to leave the rest of this site's boards for the
// next run (every call was a 429, or the time is up), or null
async function tryBoardAgain(name: string, board: string, readBoard: BoardRetry['readBoard'], deadline: number)
  : Promise<{ jobs: ImportedJob[] | null; stop: string | null }> {
  let refusals = 0;
  let waitMs = RETRY_GAP_MS;
  for (let tries = 1; tries <= RETRY_MOST_TRIES; tries++) {
    if (Date.now() + waitMs > deadline) return { jobs: null, stop: 'out of time' };
    await sleep(waitMs);
    try {
      return { jobs: await readBoard(board), stop: null };
    } catch (err) {
      // the company closed the board since: it has no jobs now, so its old ones can be closed
      if (isGone(err)) {
        console.log(`${name} ${board}: no board there any more`);
        return { jobs: [], stop: null };
      }
      const why = (err as Error).message;
      if (isTooMany(err)) refusals++;
      if (tries === RETRY_MOST_TRIES) {
        console.error(`${name} ${board}: failed again (${why}) after ${tries} tries, so its old jobs stay open`);
        return { jobs: null, stop: refusals === tries ? 'the site still said "too many requests"' : null };
      }
      waitMs = isTooMany(err) ? waitAfterTooMany(err, refusals) : RETRY_GAP_MS;
      console.log(`${name} ${board}: try ${tries} failed (${why}), trying again in ${Math.round(waitMs / 1000)} seconds`);
    }
  }
  return { jobs: null, stop: null };   // (never reached: the last try returns above)
}

// The second try (see above), for every source in reports that has failed boards and a BoardRetry.
// It adds a RetryReport to each of those sources' reports
async function tryFailedBoardsAgain(reports: SourceReport[]): Promise<void> {
  const deadline = Date.now() + RETRY_PASS_MOST_MS;
  for (const report of reports) {
    const retry = SOURCES.find((source) => source.name === report.name)?.retry;
    // nothing failed, or this source can't read one board on its own. Never after a database
    // error or a crash: that source's first pass stopped partway (see importSource)
    if (!retry || report.failedBoards.length === 0 || report.databaseFailed || report.crashed) continue;
    const { name } = report;
    const second: RetryReport = { worked: 0, saved: 0, closed: null, stillFailing: [], note: null };
    report.retry = second;
    console.log(`${name}: trying the ${report.failedBoards.length} board(s) that failed again, one at a time`);

    for (const board of report.failedBoards) {
      // the second try stopped early (the note says why): the rest wait for the next run
      if (second.note) {
        second.stillFailing.push(board);
        continue;
      }
      const { jobs, stop } = await tryBoardAgain(name, board, retry.readBoard, deadline);
      second.note = stop;
      if (jobs === null) {
        second.stillFailing.push(board);
        continue;
      }
      // the same checks importSource does before saving (steps 1 and 2), then save
      const ready = mergeSimilarJobs(jobs.map(storableJob).filter((job) => isForOurStudents(job.title, job.description)));
      const saved = await saveJobs(name, ready, new Date().toISOString());
      if (saved === null) {
        report.databaseFailed = true;
        return;   // a database error: stop the whole second try, and close nothing
      }
      console.log(`${name} ${board}: answered this time, saved ${saved} jobs`);
      second.worked++;
      second.saved += saved;
    }
    if (second.note) console.log(`${name}: stopped the second try (${second.note}), so the boards left wait for the next run`);

    // Close the old jobs that weren't in the boards' answers: the ones from the boards that worked
    // this time and, if the first pass closed nothing (more than half the boards failed then), the
    // other boards' too. Every board's jobs from this run have a last_seen_at of at least
    // runStartedAt, so only the jobs missing from this run are older. The boards still failing keep
    // theirs open, and, like boardsResult in shared.ts, nothing is closed while more than half fail
    if (second.worked > 0 && second.stillFailing.length <= report.boardCount / 2) {
      const closed = await closeOldJobs(name, report.runStartedAt, keepBoardsOpen(second.stillFailing, retry.boardOf));
      if (closed === null) {
        report.databaseFailed = true;
        return;
      }
      second.closed = closed;
      // every board answered in the end and the gone jobs are closed: this source worked after all
      if (second.stillFailing.length === 0) report.worked = true;
    }
    console.log(`${name}: second try: ${second.worked} of ${report.failedBoards.length} boards worked, ` +
      `saved ${second.saved} jobs, closed ${second.closed ?? 0}`);
  }
}


// ---------- The summary at the end of the log ----------
// One line per source, so a run that looks odd is quick to read:
//   saved    jobs saved (new or updated) and gone jobs closed, the second try's included
//   failed   what failed: company boards (out of how many), or "some calls" for the other sources
//   retry    what the second try at the failed boards did (the scheduled import only)

// a list of names, at most 5 written out ("a, b, c, d, e and 3 more")
function someNames(names: string[]): string {
  return names.length <= 5 ? names.join(', ') : `${names.slice(0, 5).join(', ')} and ${names.length - 5} more`;
}

function savedText(report: SourceReport): string {
  const saved = report.saved + (report.retry?.saved ?? 0);
  const closed = report.closed === null && report.retry?.closed == null
    ? 'nothing closed'
    : `closed ${(report.closed ?? 0) + (report.retry?.closed ?? 0)}`;
  return `saved ${saved}, ${closed}`;
}

function failedText(report: SourceReport): string {
  if (report.databaseFailed) return 'failed: DATABASE ERROR (see above)';
  if (report.crashed) return 'failed: crashed (see above)';
  if (report.boardCount > 0) return `failed: ${report.failedBoards.length} of ${report.boardCount} boards`;
  return report.worked ? 'failed: nothing' : 'failed: some calls (see above)';
}

function retryText(report: SourceReport, retried: boolean): string {
  const second = report.retry;
  if (second) {
    const still = second.stillFailing.length > 0 ? `, still failing: ${someNames(second.stillFailing)}` : '';
    return `retry: ${second.worked} of ${report.failedBoards.length} worked${still}${second.note ? ` (${second.note})` : ''}`;
  }
  if (report.failedBoards.length === 0) return 'retry: not needed';
  if (report.databaseFailed || report.crashed) return 'retry: skipped';
  if (!SOURCES.find((source) => source.name === report.name)?.retry) return 'retry: none for this source';
  return retried ? 'retry: skipped' : 'retry: only in the scheduled import';
}

function printSummary(reports: SourceReport[], retried: boolean) {
  const rows = reports.map((report) => [report.name, savedText(report), failedText(report), retryText(report, retried)]);
  // each column as wide as its longest entry, so the columns line up
  const widths = [0, 1, 2].map((column) => Math.max(0, ...rows.map((row) => row[column]!.length)));
  console.log('\nSummary (one line per source):');
  for (const row of rows) {
    console.log('  ' + row.map((cell, column) => (column < 3 ? cell.padEnd(widths[column]!) : cell)).join('  |  '));
  }
}


// Runs the sources (all of them, or only the ones named), one at a time, so the log stays
// readable and one failing source doesn't stop the rest. Then, with retryFailedBoards, the second
// try at the company boards that failed (above). Then the AI tags the new jobs (ai-tags.ts; that
// part never fails the run: tags are extra). Then the summary. Gives back what happened (ImportReport).
// retagUpTo: how many older jobs the AI reads again too (ai-tags.ts AI_TAGS_VERSION). Only the
// scheduled import passes it and retryFailedBoards (import-jobs.ts): Refresh runs inside the
// website's own small server, so it only tags new jobs and doesn't wait to try boards again
export async function runImport(
  names?: ImportedJob['source'][], retagUpTo = 0, { retryFailedBoards = false } = {},
): Promise<ImportReport> {
  const reports: SourceReport[] = [];
  for (const source of SOURCES) {
    if (names && !names.includes(source.name)) continue;
    // a source that crashes (a bug, or a list with something we didn't expect) counts as failed,
    // and the next sources still run: its old jobs aren't closed, because the close step never ran
    try {
      reports.push(await importSource(source));
    } catch (err) {
      console.error(`${source.name}: the import crashed, so it counts as failed:`, (err as Error).message);
      reports.push({ ...newReport(source.name, ''), crashed: true });
    }
  }
  if (retryFailedBoards) await tryFailedBoardsAgain(reports);
  await tagNewJobs(retagUpTo);
  printSummary(reports, retryFailedBoards);
  return {
    sources: reports,
    everythingWorked: reports.every((report) => report.worked),
    databaseFailed: reports.some((report) => report.databaseFailed),
    saved: reports.reduce((sum, report) => sum + report.saved + (report.retry?.saved ?? 0), 0),
  };
}
