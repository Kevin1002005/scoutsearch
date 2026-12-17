// Ashby: a hiring site many startups use. Like Greenhouse and Lever, each company's job board
// is public (no key), and each call covers one company.
// docs: https://developers.ashbyhq.com/docs/public-job-posting-api
import {
  fetchJson, isInternTitle, guessType, guessSetting, guessLevel, isWebLink, toTime,
  isOutsideUS, boardsResult, boardInId, readEachBoard, BOARDS_AT_ONCE,
  type ImportedJob, type SourceResult, type BoardPace,
} from './shared.js';
import { boardsFor } from './found-boards.js';

// board names (the part after jobs.ashbyhq.com/), and the company's name to show.
// checked 2026-11-16: Ramp, Notion, and OpenAI had intern roles. A wrong name logs "no board there".
// More are read from found-boards.json (found-boards.ts), which npm run find-boards fills
const BOARDS = [
  { board: 'ramp', name: 'Ramp' },
  { board: 'notion', name: 'Notion' },
  { board: 'openai', name: 'OpenAI' },
  { board: 'plaid', name: 'Plaid' },
  { board: 'benchling', name: 'Benchling' },
  { board: 'zip', name: 'Zip' },
];

// only the fields we use (the real response has more)
export type AshbyJob = {
  id: string;
  title: string;
  employmentType: string | null;          // 'Intern', 'FullTime', ...
  location: string | null;
  isListed: boolean | null;
  isRemote: boolean | null;
  workplaceType: string | null;           // 'Remote', 'Hybrid', 'OnSite'
  jobUrl: string;
  publishedAt: string | null;
  descriptionPlain: string | null;
  compensation?: { compensationTierSummary?: string | null } | null;
};

const SETTINGS: Record<string, ImportedJob['setting']> = { Remote: 'remote', Hybrid: 'hybrid', OnSite: 'on-site' };

// the boards to read: the hand-picked ones, then the found ones (see greenhouse.ts: same order every run)
const ashbyBoards = () => boardsFor('ashby', BOARDS.map(({ board, name }) => ({ id: board, name })));

// Ashby answers quickly and hasn't said "too many requests" yet, so its boards are read
// BOARDS_AT_ONCE at a time with no wait. If it ever does, readEachBoard (shared.ts) slows down
const PACE: BoardPace = { atOnce: BOARDS_AT_ONCE, gapMs: 0 };

export async function fetchAshby(): Promise<SourceResult> {
  const boards = ashbyBoards();
  // failed: the boards whose calls failed this time (their old jobs stay open, see boardsResult)
  const { jobs, failed } = await readEachBoard('ashby', boards, PACE, ({ id, name }) => readAshbyBoard(id, name));
  return boardsResult('ashby', jobs, boards.length, failed, boardInId);
}

// Reads one Ashby board's internships in the US. Throws if the call fails (an HttpError for an error
// code: a 404 means the board is gone), and the caller decides what that means. fetchAshby above
// uses it, and so does the scheduled import's second try at the end (import-runner.ts).
// name: the company's name to show, looked up when it isn't given
export async function readAshbyBoard(board: string, name = ashbyBoards().find((found) => found.id === board)?.name ?? board): Promise<ImportedJob[]> {
  const body = (await fetchJson(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board)}?includeCompensation=true`)) as { jobs: AshbyJob[] };
  // no list at all means the answer changed shape, not "no jobs": count it as failed
  if (!Array.isArray(body?.jobs)) throw new Error('the answer had no job list');
  const jobs: ImportedJob[] = [];
  for (const job of body.jobs) {
    try {
      if (typeof job.id !== 'string' || typeof job.title !== 'string' || !isWebLink(job.jobUrl) || job.isListed === false) continue;
      // a job clearly in another country is skipped (see isOutsideUS in shared.ts)
      if (isOutsideUS(job.location ?? null)) continue;
      if (job.employmentType === 'Intern' || isInternTitle(job.title)) jobs.push(toImportedJob(job, board, name));
    } catch {
      console.error(`ashby ${board}: skipped one job that couldn't be read`);
    }
  }
  return jobs;
}

export function toImportedJob(job: AshbyJob, board: string, name: string): ImportedJob {
  const location = job.location?.trim() || null;
  const pay = job.compensation?.compensationTierSummary?.trim() || null;
  const description = job.descriptionPlain?.trim() || null;
  return {
    source: 'ashby',
    external_id: `${board}:${job.id}`,
    title: job.title.trim(),
    organization: name,
    type: guessType(job.title),
    level: guessLevel(job.title, description),
    location,
    // Object.hasOwn: only the names in SETTINGS (see lever.ts)
    setting: Object.hasOwn(SETTINGS, job.workplaceType ?? '') ? SETTINGS[job.workplaceType!]! : (job.isRemote ? 'remote' : guessSetting(location)),
    paid: pay ? true : null,
    pay_text: pay,
    deadline: null,
    description,
    requirements: [],
    apply_url: job.jobUrl,
    posted_at: toTime(job.publishedAt),
  };
}
