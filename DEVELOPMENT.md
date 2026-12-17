# Developing ScoutSearch

Everything needed to run, change, and deploy ScoutSearch. For what the project is and who it's for, see the [README](README.md).

## Contents

- [Tech stack](#tech-stack)
- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Scripts](#scripts)
- [Testing](#testing)
- [Frontend routes](#frontend-routes)
- [API reference](#api-reference)
- [Job importer](#job-importer)
- [How student data is stored](#how-student-data-is-stored)
- [Privacy and legal pages](#privacy-and-legal-pages)
- [Deployment](#deployment)
- [Project documentation](#project-documentation)
- [Contributing](#contributing)
- [Credits and license](#credits-and-license)

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | React 19, Vite 8, React Router 8, Tailwind CSS 4, supabase-js |
| Backend | Node.js 22+, Express 5, TypeScript (ES modules, run directly with `tsx`, no build step) |
| Database and auth | Supabase: Postgres with row-level security, and Supabase Auth |
| Hosting | Vercel (frontend), Render (backend), GitHub Actions (scheduled job imports) |
| AI (optional) | Google Gemini for job tagging and web search (Groq also works for tagging) |

## Architecture

```text
                      ┌──────────────────────┐
  Browser ──pages───► │ Vercel: React app    │
     │                └──────────┬───────────┘
     │                           │ /api/* (rewrite)
     │                           ▼
     │                ┌──────────────────────┐        ┌──────────────────────┐
     │                │ Render: Express API  │ ─────► │ Supabase             │
     │                └──────────────────────┘        │  Postgres + Auth     │
     └──────────── log in, get a token ─────────────► │                      │
                                                      └──────────────────────┘
                                                                 ▲
                      GitHub Actions: job importer ──────────────┘
```

- **One origin.** The frontend is a static React app on Vercel. Vercel passes every `/api/*` request to the Express API on Render, so the browser only ever talks to the site's own address. That means no CORS setup and a strict Content-Security-Policy. In development, Vite's proxy does the same job.
- **Authentication.** The browser logs in through Supabase Auth and sends the access token as an `Authorization: Bearer` header. `authenticateToken` (`backend/src/middleware.ts`) checks the token on every protected route. `requireRole` looks up the account's role in the `profiles` table on every request, so removing a role takes effect immediately.
- **Data access.** Only the API holds the Supabase secret key. Row-level security is on for every table, so the publishable key in the browser can't read or write app data directly.
- **Safe responses.** API responses are sent with `Cache-Control: no-store`, so a shared computer's browser never keeps a copy of someone's data. Errors return generic messages, and the `X-Powered-By` header is turned off.
- **Imports run separately.** GitHub Actions runs the job importer on a schedule and writes straight to Supabase, so imports never use the web server's memory.

## Repository layout

```text
.
├── backend/
│   ├── src/
│   │   ├── app.ts                Server entry: middleware, routers, error handler (port 3000)
│   │   ├── middleware.ts         authenticateToken and requireRole
│   │   ├── db.ts                 Shared Supabase client
│   │   ├── auth.ts               /api/auth: your account and employer requests
│   │   ├── jobs.ts               /api/jobs: listings, matching, refresh (read only)
│   │   ├── job-status.ts         Which job statuses students can reach (lists, links, tracker)
│   │   ├── employer.ts           /api/employer: the employer's company profile
│   │   ├── listing-rules.ts      Field and text rules for employer listings and company profiles
│   │   ├── applications.ts       /api/applications
│   │   ├── resumes.ts            /api/resumes
│   │   ├── student-profile.ts    /api/student-profile
│   │   ├── account.ts            /api/account: data export and account deletion
│   │   ├── web-search.ts         /api/web-search
│   │   ├── fit.ts, picks.ts      Best fit scoring and Picked for you
│   │   ├── ai-tags.ts            AI tagging of job posts
│   │   ├── import-jobs.ts        Job importer entry point (import-runner.ts lists the sources)
│   │   ├── job-sources/          One file per job source, plus found-boards.json
│   │   └── *.test.ts             Tests (node:test, run against a fake Supabase)
│   ├── sql/                      Database schema, run in the Supabase SQL Editor
│   ├── data/                     US cities and towns list for location search (Census data)
│   ├── plans.md                  Backend task list and API contract
│   └── secrets.env.example       Template for backend/secrets.env
├── frontend/
│   ├── src/
│   │   ├── App.jsx               Routes
│   │   ├── pages/                One component per page
│   │   ├── components/           Shared components
│   │   ├── data/                 Client-side data helpers (profile, tracker, legal facts)
│   │   └── index.css             All styles (Tailwind is loaded here)
│   ├── public/                   Static files, self-hosted fonts, licenses
│   ├── vercel.json               /api rewrite and security headers
│   ├── vite.config.js            Dev proxy and build settings
│   └── plans.md                  Frontend task list
├── .github/workflows/            Scheduled job import
├── docs/employer-portal/         Employer portal decisions and build plan
├── DESIGN.md                     Design system
└── PRODUCT.md                    Product brief
```

The `package.json` and `package-lock.json` at the root of the repo are leftovers and aren't used. Run every command from `backend/` or `frontend/`.

## Getting started

### Prerequisites

- Node.js 22 or newer, and npm
- Access to the team's Supabase project, or a free Supabase project of your own

### 1. Install dependencies

```bash
git clone https://github.com/Oasis-NEU/f26-group-8.git
cd f26-group-8
cd backend && npm install
cd ../frontend && npm install
```

### 2. Set up the database

In Supabase, open **SQL Editor** and run each file in `backend/sql/`, in this order. Every file is safe to run more than once. When a file changes in a pull, run it again to apply the new steps.

| Order | File | What it sets up |
|---|---|---|
| 1 | `profiles.sql` | One row per login, used by `/api/auth/me` |
| 2 | `jobs.sql` | Job listings, refresh status, and AI tags |
| 3 | `roles.sql` | Student, employer, and admin roles, and the `verify_employer` function |
| 4 | `applications.sql` | The Application tracker (needs `jobs.sql` first) |
| 5 | `resumes.sql` | Saved resumes |
| 6 | `student_profiles.sql` | The welcome guide and My info |
| 7 | `employer-portal.sql` | Employer accounts, company profiles, listing review, reports, and Apply-press counts (needs `applications.sql` first) |

> [!IMPORTANT]
> Run `employer-portal.sql` in the SQL Editor **before** deploying the server code that uses it, and again whenever it changes. The employer routes read its columns and tables, and the database now refuses the old "a verified employer's post opens right away" on purpose. The first run also sends employer listings that were live before this back to waiting for review, because no admin ever read them (running it again changes nothing). On the live site, every release goes in this order: **SQL first, then Render (backend), then Vercel (frontend)**. After running it, do the permission check in the [security checklist](#5-security-checklist).

`drop-old-users.sql` is not part of setup. It's a one-time cleanup that drops the `public.users` table used by the old password login (see the [security checklist](#5-security-checklist)).

A project that once ran the old `feed.sql` still has `posts`, `post_comments`, `post_likes`, and `follows` tables. Nothing uses them anymore, so they can be dropped.

### 3. Configure Supabase Auth

- **Authentication → URL Configuration:** set the Site URL to `http://localhost:5173` and add `http://localhost:5173/**` as a redirect URL.
- **Authentication → Sign In / Providers:** turn on **Google** (it needs a Google Cloud OAuth client: follow Supabase's "Login with Google" guide) and turn **Email** off. Logging in is Google only (decided 2026-12-06): there's no email-and-password sign up, log in, or password reset.

### 4. Add environment variables

Both files below are gitignored. Never commit them or share their values.

**`backend/secrets.env`:** copy `backend/secrets.env.example` to `backend/secrets.env` and fill it in. The example explains where to get each value.

| Variable | Required | Purpose |
|---|---|---|
| `SUPABASE_URL` | Yes | `https://<project-id>.supabase.co` |
| `SUPABASE_SECRET_KEY` | Yes | The secret key (`sb_secret_...`). It bypasses row-level security, so it only ever lives on the server. |
| `USAJOBS_API_KEY`, `USAJOBS_EMAIL` | No | USAJOBS source |
| `ADZUNA_APP_ID`, `ADZUNA_APP_KEY` | No | Adzuna source |
| `JSEARCH_API_KEY` or `OPENWEBNINJA_API_KEY` | No | JSearch source |
| `AI_API_KEY` | No | Google Gemini key for AI tags and Search the web |
| `AI_BASE_URL`, `AI_MODEL` | No | Use Groq instead of Gemini for AI tags |
| `AI_JOBS_PER_RUN` | No | New jobs tagged per run (default 100) |

**`frontend/.env.local`:**

| Variable | Purpose |
|---|---|
| `VITE_SUPABASE_URL` | The same project URL |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | The **publishable** key |

> [!WARNING]
> Vite copies every `VITE_` variable into the built site, where anyone can read it. Only the publishable key belongs in the frontend, never the secret key.

### 5. Run the app

In two terminals:

```bash
cd backend && npm run dev      # API on http://localhost:3000
cd frontend && npm run dev     # App on http://localhost:5173
```

Open http://localhost:5173. Vite forwards `/api/*` requests to the backend (`frontend/vite.config.js`).

### 6. Load jobs

A new database has no jobs. To import real listings:

```bash
cd backend && npm run import-jobs -- --skip-unset
```

`--skip-unset` leaves out any source whose key isn't set. See [Job importer](#job-importer) for details.

## Scripts

### Backend (`cd backend`)

| Command | What it does |
|---|---|
| `npm run dev` | Starts the API and restarts it on changes, reading `secrets.env` |
| `npm start` | Starts the API, reading `secrets.env` |
| `npm run start:host` | Starts the API using the host's environment variables (used on Render) |
| `npm test` | Runs the test suite |
| `npm run import-jobs` | Imports jobs from every source. Options: `-- --quick`, `-- --skip-unset` |
| `npm run tag-jobs` | Tags every untagged job with AI, to catch up after a backlog |
| `npm run find-boards` | Finds new company job boards and saves them to `found-boards.json` |

### Frontend (`cd frontend`)

| Command | What it does |
|---|---|
| `npm run dev` | Starts the dev server with hot reload |
| `npm run build` | Builds the production site into `dist/` |
| `npm run preview` | Serves the production build locally |
| `npm run lint` | Runs ESLint |

## Testing

Run all four checks before opening a pull request:

```bash
cd backend && npm test && npx tsc --noEmit
cd frontend && npm run lint && npm run build
```

Backend tests use Node's built-in test runner (`node:test`) through `tsx`. The route tests run the real Express routers against a local fake Supabase (`backend/src/fake-supabase.ts`), so they need no secrets and never touch the real database. There is no CI for these checks yet; the only GitHub Actions workflow is the job importer.

## Frontend routes

Routes are defined in `frontend/src/App.jsx`. `RequireLogin` sends logged-out visitors to the login page, and sends a logged-in account that opens another role's page to its own home page.

| Path | Page | Who can open it |
|---|---|---|
| `/about` | About (`/` redirects here) | Everyone |
| `/login`, `/signup` | Log in and sign up with Google (sign up has the Student / Employer choice). `/reset-password` only sends old reset links to Log in | Everyone |
| `/privacy-policy`, `/cookie-policy`, `/terms-of-service` | Legal pages | Everyone |
| `/discovery` | Opportunities | Everyone (guests see the public list; employers and admins see it the way a guest does) |
| `/home` | Sends you to your own home page | Logged in |
| `/settings` | Settings | Logged in |
| `/welcome` | Welcome guide | Students |
| `/my-info` | My info | Students |
| `/applications` | Application tracker ("My applications") | Students |
| `/resume` | Resume builder | Students |
| `/employer/setup` | Employer setup: turns an account into an employer account, or asks again after a rejection | Students and employers |
| `/employer`, `/employer/company` | Employer pages: Getting started and the Company profile | Employers |

The employer pages are being built in stages (the employer portal, see [`backend/plans.md`](backend/plans.md)). The admin page (`/admin`) comes with the admin routes.

The Feed, Network, Messages, and public Profile pages were removed in November 2026, along with everything posted to the Feed. `/profile` and `/editprofile` redirect to `/my-info`, and `/feed` redirects to `/discovery`. Any other address shows the Not Found page.

## API reference

Every route is under `/api` and returns JSON. Errors look like `{ "error": "<message>" }`. Protected routes need `Authorization: Bearer <Supabase access token>`. Request and response shapes for the older routes are in [`backend/plans.md`](backend/plans.md); the employer portal's routes are described below, and their design is in [`docs/employer-portal/`](docs/employer-portal/). Some errors also name the form box that's wrong: `{ "error": "...", "field": "website" }`.

**Access:** *Public* means no login. *Login* means any logged-in user. *Employer* and *Admin* are roles stored in `profiles`.

### Health

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/api/health` | Public | Returns `{ "ok": true }`. Also wakes the server and preloads the job list. |

### Account

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/api/auth/me` | Login | Your profile and role, and where an employer account stands. Created on the first call. |
| POST | `/api/auth/employer-request` | Login (see below) | Turns the account into an employer account waiting for review. Body: `{ "company_name": "...", "agree": true }` |
| GET | `/api/account/export` | Login | Download my data (for employers, also the company profile and every listing; for everyone, the reports they filed) |
| DELETE | `/api/account` | Login | Deletes the login, along with its profile, tracker, and resumes, and an employer's company profile and listings |

**`GET /api/auth/me`** returns `{ id, email, username, display_name, avatar_url, role, company_name, employer_verified, employer_status, employer_note, employer_requested_at, verified_at }`:

- `employer_status`: where an employer account stands: `awaiting` (waiting for an admin to check the organization), `verified`, `rejected` (an admin said no; they may fix things and ask again), or `suspended` (read-only, can't ask again). `null` for students and admins. `employer_verified` is still sent, and is `true` exactly when the status is `verified`.
- `employer_note`: the admin's reason when the account is rejected or suspended, shown to the employer. Otherwise `null`.
- `employer_requested_at`: when the account last asked to be an employer (the waiting banner's "since {date}"), or `null` if it never asked.
- `verified_at`: when an admin verified this employer, or `null` if they aren't verified.

**`POST /api/auth/employer-request`** answers `{ profile }`, in the same shape as `/me`, with `role: "employer"` and `employer_status: "awaiting"`. Nothing the account posts can reach students until an admin checks the organization **and** approves each listing.

- **Who may ask:** a student, unless their student profile says high school (many are minors); or an employer an admin turned down (`rejected`), which goes back to `awaiting` with the old reason cleared. Never an admin, or an employer who's waiting, verified, or suspended.
- `agree` must be exactly `true`: the required box "I'm 18 or older, I'm allowed to post for this organization, and I'll follow these rules". When it was ticked is kept with the company profile.
- `400 { error, field }`: the company name is missing, empty, over 100 letters, or has a character that can't be saved (`field: "company_name"`), or `agree` isn't `true` (`field: "agree"`).
- `409`: an admin account, an employer who isn't `rejected`, a high school account, or the account changed while the request was being handled.
- `429`: asked less than a day ago (at most once a day).
- Anything else in the body (`role`, `employer_status`, `employer_verified`...) is ignored. No request can verify anyone or make anyone an admin.

### Jobs

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/api/jobs` | Public | Open jobs, newest first, 50 per page. Query: `type`, `level`, `setting`, `paid`, `source` (`employer`: only jobs posted on ScoutSearch, used by "Verified employers only"), `q`, `page` |
| GET | `/api/jobs/:id` | Public | One job, if it's open, paused, or closed (see below) |
| GET | `/api/jobs/for-me` | Login | Opportunities: every filter and sort, with Best fit scores and reasons |
| GET | `/api/jobs/picked` | Login | Picked for you: the 3 best-fitting jobs. Query: `round`, `hide` |
| GET | `/api/jobs/refresh` | Login | When the job sites were last checked |
| POST | `/api/jobs/refresh` | Login | Checks the job sites for new listings, at most once every 30 minutes site-wide |
| POST | `/api/web-search` | Login | Search the web (see [below](#search-the-web)) |

Which jobs students can reach is decided in one place, `backend/src/job-status.ts`:

- **The lists** (`/api/jobs`, `/for-me`, `/picked`) only ever show `open` jobs, and only open jobs are sent for AI tagging.
- **A job by link** (`/api/jobs/:id`) answers for `open`, `paused`, and `closed` jobs, so a link a student saved doesn't turn into "not found". A paused or closed job comes back with `apply_url: null` (the page says it isn't taking applications). A `draft`, `pending` (waiting for review), or `rejected` (needs changes, or taken down) job is a `404`, the same as a job that doesn't exist.
- **Public job answers never include `posted_by`** (which employer account posted the job). The list of columns they send is `PUBLIC_JOB_COLUMNS` in `jobs.ts`.

### Student data

| Method | Path | Access | Description |
|---|---|---|---|
| GET, POST | `/api/applications` | Login | List or add Application tracker entries |
| PATCH, DELETE | `/api/applications/:id` | Login | Update or remove an entry |
| GET, PUT | `/api/resumes/me` | Login | Read or save your resumes. PUT returns `409` if another device saved first. |
| GET, PUT | `/api/student-profile/me` | Login | Read or save your profile |

These routes only ever read or change the logged-in student's own data.

Saving one of our jobs to the tracker (`POST /api/applications` with `{ "job_id": "..." }`) follows the same rule as a job by link: an `open`, `paused`, or `closed` job can be saved, and a `draft`, `pending`, or `rejected` one is a `404` and saves nothing. The card's title, company, deadline, and link are copied from the job, never from the request, and the card keeps the job's apply link only while the job is `open` (a paused or closed job is saved with `link: null`).

### Employer

Every `/api/employer` route needs a login **and** an employer account: guests get `401`, and students and admins get `403`. Hiding links on the website isn't the protection; these checks are.

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/api/employer/company` | Employer | Your company profile and where your account stands: `{ company, employer_status, employer_note }` |
| PUT | `/api/employer/company` | Employer (not suspended) | Saves the whole company profile: `{ company }` |

`company` is `{ company_name, website, industry, description, company_size, headquarters, contact_name, business_email, contact_phone, attested_at, updated_at, version }`, each `null` until it's filled in. `description` is the "About" box, and `attested_at` is when the sign-up box was ticked. `version` is read only: the database adds one every time the name or a box changes, and an admin's verify sends the version they read, so nobody verifies words they didn't see.

- **PUT body:** `{ company_name?, website, industry?, description?, company_size?, headquarters?, contact_name?, business_email?, contact_phone? }`. It replaces the whole profile, so a box that's left out or empty is saved empty. Anything else in the body is ignored. `company_name` is optional (it was set by the employer request) but can't be emptied.
- **Website** is required: any page that shows the organization (its own site, a Google Maps or Yelp page, a school department page). `https://` only; `bakery.com` gets `https://` added. It can't contain a user name, an IP address, or `localhost`.
- **Company size** is one of `1-10`, `11-50`, `51-200`, `201-500`, `501-1000`, `1001-5000`, `5001+`.
- **Industry, About, and headquarters** will be shown to students, so they can't contain an email address, a phone number, or a link. Contact name, business email, and contact phone are only for ScoutSearch's admins. Nothing proves the employer owns the business email, so admins will see it labelled "not checked" and check the confirmed login email instead.
- **Errors:** `400 { error, field }` names the box that's wrong, in plain words. `403` for a suspended account (it can read its profile but not change it). `409 { error, field }` when a verified employer changes the company name, website, About, or headquarters: an admin checked those, so only an admin can change them ("Ask us to change it"). `409` also when the account changed while the form was being saved.

What each employer state may do here: `awaiting` and `rejected` read and change the whole profile (a rejected one fixes it, then asks again with `POST /api/auth/employer-request`); `verified` the same, except the four locked boxes; `suspended` read only.

| Method | Path | Description |
|---|---|---|
| GET | `/api/employer/jobs`, `/api/employer/jobs/:id` | Read your listings in any account state. |
| POST | `/api/employer/jobs` | Create a draft. A title is enough to save a draft. |
| PATCH | `/api/employer/jobs/:id` | Save listing fields, optionally with the version you read. Changing public fields other than the deadline sends a live or paused listing back to review. |
| POST | `/api/employer/jobs/:id/submit` | Validate the whole listing and submit it for review. |
| POST | `/api/employer/jobs/:id/pause`, `/resume`, `/close`, `/reopen` | Change the visibility of an approved listing. Reopening after an old approval requires a new review. |
| POST | `/api/employer/jobs/:id/copy` | Create a draft with the same fields and an empty deadline. |
| DELETE | `/api/employer/jobs/:id` | Delete a listing that has never been approved. |
| GET | `/api/employer/apply-presses` | Read the current Boston week's totals for your listings. Counts below five return `"fewer than 5"`. |

Awaiting and verified employers can save drafts and submit for review. Only verified employers can pause, resume, close, or reopen. Employer listings never open without listing approval. Old `/api/jobs` write routes and `/api/jobs/mine` have been removed.

### Admin

The `/admin` page uses these routes. Every route checks for a signed-in admin.

| Method | Path | Description |
|---|---|---|
| GET | `/api/admin/employers` | List companies, optionally filtered by status. |
| POST | `/api/admin/employers/:id/status` | Verify with the company version read, reject, or suspend. |
| GET | `/api/admin/jobs` | Read the listing queue and review flags. |
| POST | `/api/admin/jobs/:id/approve`, `/reject` | Approve the version read, or send it back with a note. |
| PATCH, DELETE | `/api/admin/jobs/:id` | Edit the version read or remove the listing. Both actions are audited. |
| GET | `/api/admin/reports` | Review filed reports. |
| POST | `/api/admin/reports/:id/resolve` | Dismiss a report, take down the employer listing, or suspend the company. |

Company verification and listing approval are separate decisions. If needed, an admin can set the company state in the Supabase SQL Editor (find the company ID in **Table Editor → profiles**).

```sql
-- verify (verify_employer('<employer-user-id>') does the same)
select public.set_employer_status('<employer-user-id>', 'verified');
-- reject or suspend, with the reason the employer will see
select public.set_employer_status('<employer-user-id>', 'rejected', 'We couldn''t find your organization online');
```

Rejecting or suspending takes down that employer's live, paused, and closed listings (and their waiting ones), and takes those listings' links off students' trackers (the cards stay). Lifting it later reopens nothing.

Always use `set_employer_status`: the database refuses a hand edit of `employer_status` or `employer_verified` in the Table Editor (`Change an employer's state with public.set_employer_status(...)`). It also refuses changing the role of a suspended employer, or of one with listings students could have seen (delete those listings first; drafts can stay). The admin page passes a fifth value, the company profile `version` the admin read, and verifying fails with `The company profile changed while you were reading it` if the employer saved something since. Deleting an employer listing also takes its link off students' trackers.

### Public company information

`GET /api/jobs/:id/company` returns the website domain, description, and headquarters for a linkable employer listing with a verified company profile. Contact details stay private.

### Reports and Apply presses

- `POST /api/reports` takes `{ job_id, reason, details? }` from a signed-in account. Repeated reports from the same account return the original report. A third unresolved report from distinct students hides an open employer listing and clears its tracker links by job ID. Imported listings stay visible while the team reviews their reports.
- `POST /api/apply-presses` accepts `{ job_id }` and returns `204`. It counts presses on open employer listings, skips presses by the signed-in listing owner, and stores only the listing, Boston week, and total.

## Job importer

The importer (`backend/src/import-jobs.ts`) pulls listings from these sources, listed in `backend/src/import-runner.ts` with one file each in `backend/src/job-sources/`:

| Source | Key needed | Notes |
|---|---|---|
| Greenhouse, Lever, Ashby, SmartRecruiters, Workable | None | Company job boards, including about 690 boards in `found-boards.json` |
| SimplifyJobs, vanshb03, CO0Oper, SpeedyApply | None | Community-maintained internship lists on GitHub |
| NSF ETAP | None | Research programs |
| precollege-finder | None | Programs for high school students |
| USAJOBS | `USAJOBS_API_KEY`, `USAJOBS_EMAIL` | Federal jobs |
| Adzuna | `ADZUNA_APP_ID`, `ADZUNA_APP_KEY` | 76 requests per import (every major nationwide, plus near Boston and Worcester), so about one full import a day fits the free plan |
| JSearch | `JSEARCH_API_KEY` or `OPENWEBNINJA_API_KEY` | About 200 requests a month on the free plan |
| Web | `AI_API_KEY` | Postings found by Search the web, confirmed on the hiring site |

How it behaves:

- New and changed listings are saved to the `jobs` table, and listings a company has taken down are closed. If one company's board can't be reached, only that company's existing jobs are left as they are.
- Company boards are read a few at a time. If a hiring site answers "too many requests" (HTTP 429), the importer pauses, then asks more slowly. If the site keeps refusing, the remaining boards are left for later instead of asked again. Workable is always read slowly: 2 boards at a time, one new call a second.
- Only jobs in the US, or that might be, are kept.
- Adzuna and JSearch jobs stay listed for 14 days after they last appear in a search, because each search only returns the newest results.
- After each import, `ai-tags.ts` has the AI model tag new jobs with the majors and skills they fit, the years of experience they ask for, and their must-have skills. Best fit uses these tags. Only public job posts are sent to the AI, never anything about a student.
- `--quick` runs only the sources with no daily limit (the same ones the Refresh button uses). Without `--skip-unset`, a source with no key is skipped and listed as failed in the summary at the end of the log, so the gap gets noticed.
- The live site shows whatever is in the `jobs` table, so run an import before a demo.

To add a company, add it to the list at the top of its source's file in `backend/src/job-sources/`. To find many at once, run `npm run find-boards`. It looks through the GitHub lists for links to company job boards, checks that each board still exists, and saves them to `found-boards.json`. It needs no keys and doesn't touch the database. Run it every few weeks and commit the file.

### Scheduled imports

`.github/workflows/update-jobs.yml` runs the importer on GitHub's servers:

- **Every 6 hours:** a quick run (sources with no daily limit).
- **Daily at 10:43 UTC** (about 6 AM in Boston): a full run, including Adzuna.

Every run reads the committed `found-boards.json`.

A run only fails (a red X in the Actions tab) when a database call fails or no source saved anything. A source or a few company boards failing doesn't fail the run: their existing jobs stay listed, and the next run tries again. At the end of every run:

- **Second try:** the Lever, Ashby, and Workable boards that failed are tried again, one at a time. After a "too many requests" answer, the importer waits as long as the site asks, or else 30 seconds, then 60. Each board gets at most 3 tries, and the whole second try stops after 10 minutes.
- **Summary:** the log ends with one line per source: jobs saved and closed, boards that failed, and what the second try did. Read it now and then, because a run can pass while one source fails every time (JSearch does once its monthly limit is used up).

To turn the workflow on in this repo or a fork:

1. **Actions** tab: if GitHub asks, turn workflows on.
2. **Settings → Secrets and variables → Actions → Secrets:** add `SUPABASE_URL` and `SUPABASE_SECRET_KEY`, plus any of `ADZUNA_APP_ID`, `ADZUNA_APP_KEY`, `USAJOBS_API_KEY`, `USAJOBS_EMAIL`, `JSEARCH_API_KEY` (or `OPENWEBNINJA_API_KEY`), and `AI_API_KEY`. Sources without a key are left out.
3. **Same page → Variables:** add `RUN_JOB_IMPORTS` with the value `true`. Copies of the repo without it skip the workflow. For Groq instead of Gemini, also add `AI_BASE_URL` and `AI_MODEL` (and optionally `AI_JOBS_PER_RUN`).
4. **Test it:** Actions → **Update job listings** → **Run workflow**. Tick the box to run every source. The log shows what each source saved.

GitHub pauses scheduled workflows in a repository with no activity for 60 days.

### Search the web

Once a student has typed a search on Opportunities, they can ask Gemini, with Google Search, for more postings (`backend/src/web-search.ts`).

- Only the typed words are sent, never the student's profile, as the Privacy Policy states.
- Every link is checked against the hiring site's own job feed (Greenhouse, Lever, Ashby, SmartRecruiters, or Workable; `job-sources/web.ts`). Made-up and closed postings are dropped. Confirmed postings are saved for everyone as source `web` and checked again on every import.
- The company name shown comes from the hiring site or `found-boards.json`, never from the AI.
- Limits: 10 searches per student per day and 200 site-wide (set with `WEB_SEARCHES_PER_STUDENT` and `WEB_SEARCHES_PER_DAY`), with at most 3 running at once.
- It needs `AI_API_KEY` on the host. If the key can't use Google Search, the page says web search isn't available, the search isn't counted, and web search pauses for 10 minutes.

## How student data is stored

- **Saved to the account.** The profile, resumes, and Application tracker live in the `student_profiles`, `resumes`, and `applications` tables, so they're the same on every device.
- **Cached in the browser.** Each browser keeps a copy in `localStorage`, keyed by account ID. Pages open instantly, and changes made while the server can't be reached are sent as soon as it's back. The tracker and Resume builder each show whether the latest changes are saved.
- **Shared computers.** Each person only sees their own copy. Logging out doesn't delete the local copy, and a pending change is only ever sent to the account that made it.
- **Conflicts.** If another device saved a resume more recently, the Resume builder asks which version to keep instead of overwriting it.
- **Shared fields.** The profile and resume share a name, city, first school, and skills, kept in sync by `frontend/src/data/profile-resume-sync.js`.
- **Older data.** A resume or tracker saved in the browser before accounts stored them moves to the account the first time the page opens.

## Privacy and legal pages

`/privacy-policy`, `/cookie-policy`, and `/terms-of-service` are public and linked from every page's footer. They describe only what the site actually does (checked 2026-11-16): no cookies, no analytics, no ads, no trackers, and self-hosted fonts, so visitors' browsers only ever contact the site itself and Supabase. That's why there's no cookie banner: there's nothing optional to agree to.

The facts behind these pages are in `frontend/src/data/legal.js`: who runs the site, the contact email, the services used, and everything saved in the browser. Any value still set to `null` appears on the pages as a highlighted **[To fill in: ...]** under a "Draft" notice, which disappears once everything is filled in. Paragraphs marked "Needs legal review" need review by someone qualified.

> [!IMPORTANT]
> Before the site stores anything new in the browser or adds a third-party service (especially analytics or ads), update `legal.js` and the policy pages. Anything optional needs a real consent choice before it loads.

## Deployment

| Part | Host |
|---|---|
| Frontend | Vercel |
| API | Render (Railway also works) |
| Database and auth | Supabase |
| Scheduled imports | GitHub Actions |

**Release order:** when a change includes SQL, run the SQL in the Supabase SQL Editor first, then deploy Render, then Vercel. In any other order, new server code would ask for columns the database doesn't have yet, or new pages would call routes the old server doesn't have.

### 1. Backend (Render)

Create a web service from the GitHub repo:

| Setting | Value |
|---|---|
| Root directory | `backend` |
| Build command | `npm install` |
| Start command | `npm run start:host` |
| Node version | 22 or newer |

Set these environment variables on the host:

- `SUPABASE_URL` and `SUPABASE_SECRET_KEY`: the same values as `secrets.env`. They stay on the host and never go on Vercel.
- `AI_API_KEY` (optional): turns on Search the web. `WEB_SEARCHES_PER_STUDENT` and `WEB_SEARCHES_PER_DAY` can override its limits.
- `JWT_KEY` is no longer used and can be deleted.

The host sets `PORT` itself. To check the deploy, open the backend's address: `/` shows `ABOUT`, `/api/health` returns `{"ok":true}`, and `/api/jobs` returns jobs as JSON.

Render's free plan stops the server after a period with no traffic, and the next request can take up to a minute. To hide most of that wait, every page calls `/api/health` as soon as it opens (`frontend/src/wake-server.js`), which wakes the server and starts loading the job list while the student is still reading.

### 2. Connect the frontend to the backend

The first rule in `rewrites` in `frontend/vercel.json` passes `/api/*` to the Render service:

```json
{ "source": "/api/(.*)", "destination": "https://scoutsearch-4grg.onrender.com/api/$1" }
```

If the backend moves, update that address (keep `https://` and `/api/$1`), then commit and push; Vercel redeploys automatically.

> [!CAUTION]
> Only ever point this rule at an address the team controls. Vercel forwards every user's login token to it.

### 3. Frontend (Vercel)

Import the repo into Vercel:

- **Root directory:** `frontend`. This is required, since the root `package.json` is a leftover.
- **Framework preset:** Vite. This fills in the build command `npm run build` and the output directory `dist`.
- **Environment variables:** `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`, for both Production and Preview. Set them **before** the first build: Vite copies them into the site at build time, so changing one requires a redeploy.

Vercel deploys `main` to production. Every other pushed branch gets its own preview address.

### 4. Supabase (production)

Under **Authentication → URL Configuration**:

- **Site URL:** the live Vercel address.
- **Redirect URLs:** keep `http://localhost:5173/**` and add `https://YOUR-PROJECT.vercel.app/**`.
- **Preview deployments:** don't add a wildcard such as `https://*-YOUR-VERCEL-ACCOUNT.vercel.app/**`. Supabase sends Google login codes to any address on this list, so a wildcard trusts every address that matches it. To test login on a preview, add that one preview's exact address temporarily, or use a separate Supabase project for previews.

Logging in and signing up with Google send people back to `/login` on the site they started on (`/login?next=employer` for employers), so those addresses have to be on this list.

### 5. Security checklist

These settings live in the dashboards, not the code, so someone with access needs to check them (from the 2026-11-17 security audit):

- [ ] **Supabase → Authentication → Attack Protection:** CAPTCHA isn't needed while logging in is Google only. Supabase's CAPTCHA protects email sign-up, log in, and password reset, which are turned off; Google checks every Google login itself. If email login ever comes back, turn CAPTCHA on (Cloudflare Turnstile is free), following the note below.
  > Turn CAPTCHA on **only after** the frontend sends a `captchaToken` in `signUp`, `signInWithPassword`, and `resetPasswordForEmail`, and the Turnstile address is added to the CSP in `frontend/vercel.json`. With CAPTCHA on and no token, Supabase rejects every sign-up and login.
- [ ] **Supabase → Authentication → Sign In / Providers → Email:** turned **off** (logging in is Google only, 2026-12-06). Google has already checked every account's email address, so nobody can sign up with someone else's. Turning it off also locks out email-and-password accounts made before the switch, unless their email is a Google account.
- [ ] **Supabase → Authentication → URL Configuration:** no wildcard redirect URLs.
- [ ] **Supabase → Project Settings → Data API:** note the **Max Rows** value (1000 by default).
- [ ] **Old password login:** `/auth/signup` and `/auth/login` were removed (`backend/plans.md`, Task S5). Redeploy Render so they're gone from the live API too, then run `backend/sql/drop-old-users.sql` to drop the table they used.

**Before employers are invited (the employer portal).** An admin account can verify employers and approve what students see, so it gets more protection than a normal login. Until the admin page has its own two-step login (planned for later), Kevin checks these (the security review's conditions, decision D24):

- [ ] **A separate admin account:** not the account used as a student or for testing.
- [ ] **That account's login is strong:** Google 2-step verification on the Google account it logs in with.
- [ ] **Supabase dashboard:** two-factor authentication on, for everyone with access to the project.
- [ ] **Make it an admin by hand, and only that account.** No route can make anyone an admin. In the SQL Editor:

  ```sql
  update public.profiles set role = 'admin' where id = '<admin-account-id>';
  ```

- [ ] **Supabase → Authentication → URL Configuration:** the live site's `/login?next=employer` is allowed. Sign up sends employers there after Google. The `https://YOUR-PROJECT.vercel.app/**` entry covers it; if the list has exact addresses instead, add `https://YOUR-PROJECT.vercel.app/login?next=employer`.
- [ ] **Email login** is still off (see above). Admins check an employer's login email, and with Google only it's an address Google has checked, so it's one the employer really owns.
- [ ] **A team contact email** is chosen and filled in as `teamEmail` in `frontend/src/data/legal.js`. The About page reads it, and the employer pages and the admin page's "Email this employer" button will too. Until then it's empty and no email is shown.
- [ ] **After running `employer-portal.sql`** (and after every time it's run again): its functions must not be callable with the publishable key. Call one the way a browser could, with placeholders replaced (the all-zeros id matches no account, so nothing can change even if the check fails):

  ```bash
  curl -i -X POST "<SUPABASE_URL>/rest/v1/rpc/set_employer_status" \
    -H "apikey: <PUBLISHABLE_KEY>" \
    -H "Content-Type: application/json" \
    -d '{"target_id":"00000000-0000-0000-0000-000000000000","new_status":"verified"}'
  ```

  The answer must be `401` (or `403`) with `"code":"42501"` and `permission denied for function set_employer_status`. Anything else, such as `No employer profile with id ...`, means anyone can call it: run step 14 of `employer-portal.sql` (the `revoke` lines) again and repeat the check. `Could not find the function` means the file hasn't been run yet. Never use the secret key for this check.

### 6. Check the live site

- Open a deep link such as `/discovery` directly, then refresh it.
- Sign up, log in (email and Google), and log out.
- Request a password reset: the email's link must open the Vercel site, not localhost.
- Opportunities loads real jobs. Save one: it appears on the Application tracker with "Saved to your account." under the title. Log in on a second device or a private window, and it's there too. Do the same check for the Resume builder.
- **Employer accounts** (after `employer-portal.sql` has been run, and with a test email that isn't anyone's real employer account):
  - On `/signup`, choose **Employer** and sign up. The confirm-email link (or Google) brings you to `/employer/setup`, never the student welcome guide. Fill in the company name and tick the box.
  - Log in as that employer: `/employer` loads with the **"We're checking {company}"** banner (status `awaiting`). Opening a student page such as `/applications` sends you back to your own home page.
  - On `/employer/company`, fill in a website such as `bakery.com` and save. It comes back as `https://bakery.com/`, and is still there after a reload.
  - As an admin, verify the account in the SQL Editor (see [Admin](#admin)): `select public.set_employer_status('<employer-user-id>', 'verified');`. Reload `/employer`: the banner says **"You're verified"**. Nothing opens: `select id, status from public.jobs where posted_by = '<employer-user-id>';` shows no `open` listing (each listing still needs its own approval).
  - Delete the test account afterward (**Settings → Delete my account**).
- The browser console (F12) shows no errors. On preview deployments, an error about `vercel.live` is expected: the CSP blocks Vercel's comment toolbar. It's harmless, and the toolbar can be turned off in the project's settings.

### Security headers

`frontend/vercel.json` sends security headers with every page: `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`, and a strict Content-Security-Policy. The CSP allows the two inline blocks in `frontend/index.html` (the theme `<script>` and the `<style>` after it) by their SHA-256 hash.

**If you change either block,** even by one space, rebuild and print the new hashes:

```bash
cd frontend && npm run build
node -e "const h=require('fs').readFileSync('dist/index.html','utf8').replace(/\r\n?/g,'\n');const f=(t)=>'sha256-'+require('crypto').createHash('sha256').update(t).digest('base64');console.log('script-src', f(h.match(/<script>([\s\S]*?)<\/script>/)[1]));console.log('style-src ', f(h.match(/<style>([\s\S]*?)<\/style>/)[1]))"
```

Replace the old hashes in `vercel.json`. Otherwise the browser blocks the theme script and pages briefly show the wrong colors. Read the hashes from `dist/`, not the source, because the build compacts the `<style>` block.

Two other CSP rules to keep in mind:

- `font-src 'self'`: fonts can only come from the site itself, so a font from Google Fonts or another site would be blocked. Put font files in `frontend/public/fonts/`.
- `connect-src`: if the Supabase project moves to a custom domain, add that domain here.

## Project documentation

| File | Contents |
|---|---|
| [`backend/plans.md`](backend/plans.md) | Backend task list, owners, and the API contract |
| [`frontend/plans.md`](frontend/plans.md) | Frontend task list and open decisions |
| [`docs/employer-portal/`](docs/employer-portal/) | The employer portal: the team's binding decisions (`20-decisions-v2.md`) and the build plan (`22-tpm-build-plan.md`) |
| [`PRODUCT.md`](PRODUCT.md) | Product brief: users, positioning, constraints, and principles |
| [`DESIGN.md`](DESIGN.md) | Design system: colors, typography, and components |
| [`CLAUDE.md`](CLAUDE.md), [`AGENTS.md`](AGENTS.md) | Instructions for AI coding assistants |

## Contributing

- **Branches.** Work on your own branch (for example, `Anthony-work`), merge `main` into it often, and open a pull request into `main`. Vercel builds a preview of every pushed branch.
- **Scope.** Work is split by feature, and owners are listed in `backend/plans.md`. Stay inside your own area.
- **Checks.** Run the commands in [Testing](#testing) before opening a pull request.
- **Code style.** Comment in plain language, explaining *why* the code does what it does. Backend relative imports use the `.js` extension (`import { supabase } from './db.js'`). Supabase calls destructure `{ data, error }`, check `error` first, and send the client a generic error message.
- **Secrets.** Never commit `secrets.env`, `.env.local`, or any real key.

## Credits and license

- Fonts: [Atkinson Hyperlegible Next](https://github.com/googlefonts/atkinson-hyperlegible-next), [Inter](https://github.com/rsms/inter), and [Overpass](https://github.com/RedHatOfficial/Overpass), self-hosted under the SIL Open Font License (see `frontend/public/fonts/`).
- The Resume builder's layout is based on Jake's Resume (MIT); see `frontend/public/resume-template-license.txt`.
- Location search uses US Census Bureau place lists (public domain).
- Licenses for the npm packages bundled into the site are written to `third-party-licenses.txt` on every build and served at `/third-party-licenses.txt`.

This repository doesn't have a license yet. Until a `LICENSE` file is added, the code isn't licensed for reuse outside the team.
