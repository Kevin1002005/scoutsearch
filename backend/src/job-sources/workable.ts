// Workable: a hiring site many small and mid-size companies and nonprofits use. Each
// company's job widget is public (no key), with descriptions.
import {
  fetchJson, isInternTitle, guessType, guessSetting, guessLevel, htmlToText, isWebLink, toTime,
  isOutsideUS, boardsResult, boardInId, msFromEnv, readEachBoard,
  type ImportedJob, type SourceResult, type BoardPace,
} from './shared.js';
import { boardsFor } from './found-boards.js';

// account names (the part after apply.workable.com/), checked 2026-11-16.
// to add one, add it here (a wrong name logs "no board there").
// More are read from found-boards.json (found-boards.ts), which npm run find-boards fills
const ACCOUNTS = ['huggingface', 'raspberrypi', 'everlaw'];

// How fast we ask Workable. Reading 4 boards at once with no wait, Workable refused 37 of our 38
// ("HTTP 429", too many requests) in a scheduled run (2026-12-16), so none of their jobs were
// updated. 38 boards is small, so we read them slowly instead: 2 at a time, and a new call starts
// at most once a second (38 boards take about 40 seconds). If Workable still says "too many
// requests", readEachBoard (shared.ts) slows down more, and a board that failed is tried again at
// the end of the scheduled import (import-runner.ts).
// The tests set WORKABLE_GAP_MS to 0, so they don't wait
const PACE: BoardPace = { atOnce: 2, gapMs: msFromEnv('WORKABLE_GAP_MS', 1000) };

// only the fields we use (the real response has more)
export type WorkableJob = {
  title: string;
  shortcode: string;
  employment_type: string | null;
  telecommuting: boolean | null;
  url: string;
  published_on: string | null;
  created_at: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  description: string | null;   // HTML
};

export async function fetchWorkable(): Promise<SourceResult> {
  // the hand-picked accounts, then the found ones (see greenhouse.ts: same order every run)
  const accounts = boardsFor('workable', ACCOUNTS.map((id) => ({ id, name: id })));
  // failed: the accounts whose calls failed this time (their old jobs stay open, see boardsResult)
  const { jobs, failed } = await readEachBoard('workable', accounts, PACE, (account) => readWorkableBoard(account.id));
  return boardsResult('workable', jobs, accounts.length, failed, boardInId);
}

// Reads one Workable account's internships in the US. Throws if the call fails (an HttpError for an
// error code: a 404 means the account is gone), and the caller decides what that means. fetchWorkable
// above uses it, and so does the scheduled import's second try at the end (import-runner.ts)
export async function readWorkableBoard(account: string): Promise<ImportedJob[]> {
  const body = (await fetchJson(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(account)}?details=true`)) as { name?: string; jobs: WorkableJob[] };
  // no list at all means the answer changed shape, not "no jobs": count it as failed
  if (!Array.isArray(body?.jobs)) throw new Error('the answer had no job list');
  const jobs: ImportedJob[] = [];
  for (const job of body.jobs) {
    try {
      if (typeof job.shortcode !== 'string' || typeof job.title !== 'string' || !isWebLink(job.url)) continue;
      // a job clearly in another country is skipped (see isOutsideUS in shared.ts)
      if (isOutsideUS([job.city, job.state, job.country].filter((part) => typeof part === 'string').join(', ') || null)) continue;
      if (isInternTitle(job.title) || /intern/i.test(job.employment_type ?? '')) jobs.push(toImportedJob(job, account, body.name?.trim() || account));
    } catch {
      console.error(`workable ${account}: skipped one job that couldn't be read`);
    }
  }
  return jobs;
}

export function toImportedJob(job: WorkableJob, account: string, name: string): ImportedJob {
  const location = [job.city, job.state, job.country].filter((p) => typeof p === 'string' && p.trim() !== '').join(', ') || null;
  const description = htmlToText(job.description);
  return {
    source: 'workable',
    external_id: `${account}:${job.shortcode}`,
    title: job.title.trim(),
    organization: name,
    type: guessType(job.title),
    level: guessLevel(job.title, description),
    location,
    setting: job.telecommuting ? 'remote' : guessSetting(location),
    paid: null,
    pay_text: null,
    deadline: null,
    description,
    requirements: [],
    apply_url: job.url,
    posted_at: toTime(job.published_on ?? job.created_at),
  };
}
