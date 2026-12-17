// Lever: another hiring site companies use. Public postings, no key needed,
// one company per call.
// docs: https://github.com/lever/postings-api
import {
  fetchJson, isInternTitle, guessType, htmlToText, listItems, isWebLink, toTime,
  isOutsideUS, boardsResult, readEachBoard, BOARDS_AT_ONCE,
  type ImportedJob, type SourceResult, type BoardOf, type BoardPace,
} from './shared.js';
import { boardsFor } from './found-boards.js';

// site = the company's name in jobs.lever.co/<site>.
// Lever doesn't send the company's name with each job, so we write it here.
// checked 2026-11-13: each of these had intern jobs listed.
// More are read from found-boards.json (found-boards.ts), which npm run find-boards fills
const SITES = [
  { site: 'palantir', name: 'Palantir' },
  { site: 'zoox', name: 'Zoox' },
  { site: 'veeva', name: 'Veeva Systems' },
];

// only the fields we use (the real response has more)
export type LeverJob = {
  id: string;
  text: string;                  // the job title
  hostedUrl: string;             // the posting's page on jobs.lever.co
  createdAt?: number;            // when it was posted, in milliseconds since 1970
  categories: { location?: string } | null;
  workplaceType?: string;        // 'onsite' | 'hybrid' | 'remote' | 'unspecified'
  salaryRange?: { min: number; max: number; currency: string; interval: string };
  description?: string;          // the intro, as HTML. (descriptionPlain exists too, but its spacing is messy)
  lists?: { text: string; content: string }[];   // sections like "What You'll Do", "What We Require"
  additional?: string;           // the closing part, as HTML. often has the pay and benefits
};

// Lever writes 'onsite', our table says 'on-site'. Anything else ('unspecified') -> null
const SETTINGS: Record<string, ImportedJob['setting']> = {
  onsite: 'on-site',
  hybrid: 'hybrid',
  remote: 'remote',
};


// the sites to read: the hand-picked ones, then the found ones (see greenhouse.ts: same order every run)
const leverSites = () => boardsFor('lever', SITES.map(({ site, name }) => ({ id: site, name })));

// Lever answers quickly and hasn't said "too many requests" yet, so its sites are read
// BOARDS_AT_ONCE at a time with no wait. If it ever does, readEachBoard (shared.ts) slows down
const PACE: BoardPace = { atOnce: BOARDS_AT_ONCE, gapMs: 0 };

export async function fetchLever(): Promise<SourceResult> {
  const sites = leverSites();
  // failed: the sites whose calls failed this time (their old jobs stay open, see boardsResult)
  const { jobs, failed } = await readEachBoard('lever', sites, PACE, ({ id, name }) => readLeverBoard(id, name));
  return boardsResult('lever', jobs, sites.length, failed, leverBoardOf);
}

// Lever's ids don't say the company, but the link does: jobs.lever.co/<site>/<id>
export const leverBoardOf: BoardOf = (job) => /^https:\/\/jobs\.lever\.co\/([^/?#]+)/i.exec(job.apply_url ?? '')?.[1] ?? '';

// Reads one Lever site's internships in the US. Throws if the call fails (an HttpError for an error
// code: a 404 means the board is gone), and the caller decides what that means. fetchLever above
// uses it, and so does the scheduled import's second try at the end (import-runner.ts).
// name: the company's name to show (Lever's jobs don't say it), looked up when it isn't given
export async function readLeverBoard(site: string, name = leverSites().find((board) => board.id === site)?.name ?? site): Promise<ImportedJob[]> {
  // Lever sends back a plain list of postings (not wrapped in { jobs: ... })
  const body = (await fetchJson(
    `https://api.lever.co/v0/postings/${encodeURIComponent(site)}?mode=json`
  )) as LeverJob[];
  // not a list means the answer changed shape, not "no jobs": count it as failed
  if (!Array.isArray(body)) throw new Error('the answer had no job list');

  const jobs: ImportedJob[] = [];
  for (const job of body) {
    // same as greenhouse.ts: one job that can't be read (say, a currency code that
    // makes payText throw) is skipped on its own, instead of losing the rest of the list
    try {
      // same safety check as greenhouse.ts: skip a job missing what our table requires
      if (typeof job.id !== 'string' || typeof job.text !== 'string' || !isWebLink(job.hostedUrl)) {
        continue;
      }
      // a job clearly in another country is skipped (see isOutsideUS in shared.ts)
      if (isInternTitle(job.text) && !isOutsideUS(job.categories?.location ?? null)) {
        jobs.push(toImportedJob(job, name));
      }
    } catch {
      console.error(`lever ${site}: skipped one job that couldn't be read`);
    }
  }
  return jobs;
}

// turns one Lever job into one row for our jobs table
export function toImportedJob(job: LeverJob, organization: string): ImportedJob {
  // the section whose heading mentions requirements or qualifications, if there is one
  const requirementsList = job.lists?.find((list) => /require|qualif/i.test(list.text));

  // Lever splits a posting into an intro (description), sections (lists) and a closing part
  // (additional). the intro alone is often just "about the company", so put all of it
  // together, except the requirements section, which has its own field.
  const sections = (job.lists ?? [])
    .filter((list) => list !== requirementsList)
    .map((list) => [(list.text ?? '').trim(), ...listItems(list.content).map((item) => `- ${item}`)].join('\n'));
  const description = [htmlToText(job.description), ...sections, htmlToText(job.additional)]
    .filter((part) => part)   // drop the empty ones
    .join('\n\n');

  return {
    source: 'lever',
    external_id: job.id,           // Lever ids are long random strings, already unique everywhere
    title: job.text.trim(),
    organization,
    type: guessType(job.text),
    level: 'college',              // same reason as greenhouse.ts
    location: job.categories?.location?.trim() || null,
    // Object.hasOwn: only the names in SETTINGS. A plain SETTINGS[x] also finds what every
    // object has built in, so a workplaceType of "__proto__" would give an object, which the
    // database refuses (and the whole save fails)
    setting: Object.hasOwn(SETTINGS, job.workplaceType ?? '') ? SETTINGS[job.workplaceType!]! : null,
    // a salary range means it's paid. no range means Lever didn't say, so null (not false).
    // a range with no numbers in it counts as no range (payText would write "$NaN per hour")
    paid: hasPay(job.salaryRange) ? true : null,
    pay_text: hasPay(job.salaryRange) ? payText(job.salaryRange) : null,
    deadline: null,                // Lever postings don't have deadlines
    description: description || null,
    requirements: listItems(requirementsList?.content),
    apply_url: job.hostedUrl,
    posted_at: toTime(job.createdAt),
  };
}

// true when the salary range has real numbers in both ends, and its currency is a
// 3-letter code like "USD" (or missing, which payText reads as USD). Intl.NumberFormat
// throws on anything else, like "US$", and that would lose the whole job, not just its pay
function hasPay(range: LeverJob['salaryRange']): range is NonNullable<LeverJob['salaryRange']> {
  return !!range && Number.isFinite(range.min) && Number.isFinite(range.max)
    && (!range.currency || /^[A-Za-z]{3}$/.test(range.currency));
}

// { min: 40, max: 50, currency: 'USD', interval: 'per-hour-wage' } -> "$40 - $50 per hour"
// { min: 45.5, max: 52, ... }                                      -> "$45.50 - $52.00 per hour"
export function payText(range: NonNullable<LeverJob['salaryRange']>): string {
  // cents only when there are cents, so yearly pay reads "$123,000", not "$123,000.00"
  const cents = Number.isInteger(range.min) && Number.isInteger(range.max) ? 0 : 2;
  const money = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: range.currency || 'USD',
    minimumFractionDigits: cents,
    maximumFractionDigits: cents,
  });
  const amount = range.min === range.max
    ? money.format(range.min)
    : `${money.format(range.min)} - ${money.format(range.max)}`;
  // "per-hour-wage" -> "per hour". Anything else (like "one-time") -> no ending
  const per = /^per-([a-z]+)/.exec(range.interval ?? '');
  return per ? `${amount} per ${per[1]}` : amount;
}
