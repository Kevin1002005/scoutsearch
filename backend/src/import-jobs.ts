// plans.md Task JB2. Pulls internships from outside job sites into our jobs table.
//
// run it by hand:   cd backend  &&  npm run import-jobs
// it does NOT run when the server starts: "tsx watch" restarts the server every time you
// save a file, and each restart would call every job site again (and use up Adzuna's daily limit).
// The steps themselves are in import-runner.ts (the Refresh button on Opportunities uses them too).
//
// Two options, for the schedule that runs it on its own (.github/workflows/update-jobs.yml):
//   --quick       only the sources Refresh runs (no daily limits), for the run every few hours
//   --skip-unset  leave out a source whose key isn't set (JSearch without JSEARCH_API_KEY), instead
//                 of listing it as failed in the summary at the end of every scheduled run
// By hand: npm run import-jobs -- --quick   (the -- passes the option through npm)
import { runImport, refreshSources, SOURCES, keysSet, whyTheRunFailed, hadProblems } from './import-runner.js';
// how many older jobs the AI reads again per run (AI_RETAG_PER_RUN, ai-tags.ts)
import { retagPerRun } from './ai-tags.js';

const options = process.argv.slice(2);
// a mistyped option ("--quik") stops here, instead of quietly running everything
const unknown = options.filter((option) => !['--quick', '--skip-unset'].includes(option));
if (unknown.length > 0) {
  console.error(`import-jobs: unknown option ${unknown.join(' ')} (the options are --quick and --skip-unset)`);
  process.exit(1);
}

let names = options.includes('--quick') ? refreshSources() : SOURCES.map((source) => source.name);
if (options.includes('--skip-unset')) {
  const unset = names.filter((name) => !keysSet(name));
  if (unset.length > 0) console.log(`import-jobs: left out ${unset.join(', ')} (no key set)`);
  names = names.filter((name) => !unset.includes(name));
}

// (this runs on its own computer, GitHub's or yours, so it can also read older jobs again, and
// take the time to try the company boards that failed once more: retryFailedBoards)
const report = await runImport(names, retagPerRun(), { retryFailedBoards: true });

// a non-zero exit code tells the terminal (or the schedule) that something went wrong. Only
// something serious counts (whyTheRunFailed in import-runner.ts): a source or a few boards failing
// doesn't, since the summary shows them, their old jobs stay open, and the next run tries again
const failed = whyTheRunFailed(report);
if (failed) {
  console.error(`Result: this run failed: ${failed}`);
  process.exitCode = 1;
} else {
  const problems = report.sources.filter(hadProblems).map((source) => source.name);
  console.log(`Result: the database was updated, so this run passes` +
    (problems.length > 0 ? ` (some calls failed in ${problems.join(', ')}: see the summary)` : ''));
}
