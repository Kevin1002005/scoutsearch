-- The employer portal: employer accounts, company profiles, listing review, reports, and Apply-press
-- counts (the employer team's decisions D1-D27, 2026-12-05).
-- Paste this whole file into Supabase -> SQL Editor -> Run, AFTER profiles.sql, jobs.sql, roles.sql
-- and applications.sql (DEVELOPMENT.md setup step 7). Safe to run more than once: "if not exists",
-- "create or replace" and "drop ... if exists" skip or redo what's already there.
--
-- Run it BEFORE the server code that uses it goes live (Render), and run it again whenever it
-- changes. From now on an employer listing can only be open once an admin has approved that exact
-- version of it: the old "a verified employer's post opens right away" route fails on purpose.
-- Employer listings that were live before this go back to waiting for review (step 4): no admin
-- ever read them.
--
-- The same locks as the rest of backend/sql:
--   - new tables: RLS on and NO policies. Only our backend reads and writes them, with the secret
--     key (which skips RLS), so the publishable key in the browser can't read or change them
--   - new functions run with the CALLER's permissions (never "security definer") and are revoked
--     from public, anon and authenticated (step 14), the same as verify_employer in roles.sql.
--     With "security definer", anyone allowed to call one could verify themselves


-- 1. the employer account's state:
--      awaiting   asked to post, waiting for an admin to check the organization
--      verified   an admin checked it (their listings still need approving one by one)
--      rejected   an admin said no, with a reason (employer_note); they may fix it and ask again
--      suspended  stopped by an admin: read-only, every listing taken down, can't ask again
-- employer_verified (roles.sql) stays, and the trigger below keeps it in step: it's true exactly
-- when employer_status is 'verified'
alter table public.profiles
  add column if not exists employer_status text check (employer_status in ('awaiting', 'verified', 'rejected', 'suspended')),
  add column if not exists employer_note text check (char_length(employer_note) <= 500),   -- the admin's reason, shown to the employer
  add column if not exists employer_requested_at timestamptz,   -- when they last asked (asking again: once a day)
  add column if not exists employer_reviewed_at timestamptz;    -- when an admin last set their state
-- employers that already exist: verified ones stay verified, the rest are waiting
update public.profiles
   set employer_status = case when employer_verified then 'verified' else 'awaiting' end,
       employer_requested_at = coalesce(employer_requested_at, created_at)
 where role = 'employer' and employer_status is null;

-- Keeps employer_status and employer_verified in step, on every insert and update of a profile:
-- employer_verified is true exactly when employer_status is 'verified'.
-- A NEW row made with only employer_verified (an old script, or the SQL Editor) follows it.
-- But an existing account's state only ever changes through set_employer_status (step 12), never
-- by writing either column by hand (the security review of P1). set_employer_status is what also
-- takes down the listings of an account that stops being verified, so a hand write like
-- "update profiles set employer_verified = false" would have left its listings live. Now the
-- database refuses those writes, with a message that says what to use instead.
-- How it knows set_employer_status is the one making the change: that function turns on the setting
-- 'scoutsearch.employer_status_change' (only until the end of its transaction) just for its own
-- update. Anyone in the SQL Editor could turn it on by hand too, so it's a guard against mistakes,
-- not a lock: the locks are step 14's revokes and RLS (the publishable key can't write profiles).
-- The two changes the website makes itself are allowed without it:
--   null -> 'awaiting'        a student asks to become an employer (POST /api/auth/employer-request)
--   'rejected' -> 'awaiting'  a rejected employer asks again (the same route)
-- And an account stops being an employer (its role changed by hand) only when that can't leave
-- anything behind: never a suspended one (it would come back unsuspended later), and never one
-- with listings students could have seen (anything but drafts: an admin deletes those first)
create or replace function public.profiles_keep_employer_status()
returns trigger language plpgsql set search_path = '' as $$
declare
  -- true while set_employer_status is changing this row (see above). current_setting's "true"
  -- means "give back null instead of an error if it was never set"
  by_set_employer_status boolean :=
    coalesce(current_setting('scoutsearch.employer_status_change', true), '') = 'on';
begin
  if tg_op = 'INSERT' then
    -- a row made with only employer_verified (an old script, or the SQL Editor): follow it
    if new.employer_status is null and new.employer_verified then
      new.employer_status := 'verified';
    end if;
  else
    -- employer_verified written on its own (it used to change the state): refused
    if new.employer_verified is distinct from old.employer_verified
       and new.employer_status is not distinct from old.employer_status then
      raise exception 'Change an employer''s state with public.set_employer_status(...)' using errcode = '23514';
    end if;
    -- the state itself: only set_employer_status, except the two changes the website makes.
    -- (coalesce: a write of null isn't 'awaiting'. Without it, "rejected -> null" slipped through,
    -- because comparing null with 'awaiting' gives "unknown", not false: QA's rehearsal caught it)
    if new.role = 'employer' and new.employer_status is distinct from old.employer_status
       and not by_set_employer_status
       and not coalesce(new.employer_status = 'awaiting' and (old.employer_status is null or old.employer_status = 'rejected'), false) then
      raise exception 'Change an employer''s state with public.set_employer_status(...)' using errcode = '23514';
    end if;
    -- no longer an employer (role changed by hand)
    if old.role = 'employer' and new.role is distinct from 'employer' then
      if old.employer_status = 'suspended' then
        raise exception 'A suspended employer account can''t stop being an employer (it would come back unsuspended). Leave it suspended, or delete the account'
          using errcode = '23514';
      end if;
      if exists (select 1 from public.jobs j where j.posted_by = old.id and j.source = 'employer' and j.status <> 'draft') then
        raise exception 'This employer still has listings students could have seen. An admin deletes them first (drafts can stay), then the role can change'
          using errcode = '23514';
      end if;
    end if;
  end if;
  -- only employers have a state, and a new one starts out awaiting
  new.employer_status := case when new.role = 'employer' then coalesce(new.employer_status, 'awaiting') end;
  new.employer_verified := coalesce(new.employer_status = 'verified', false);
  return new;
end;
$$;
drop trigger if exists profiles_keep_employer_status on public.profiles;
create trigger profiles_keep_employer_status before insert or update on public.profiles
  for each row execute function public.profiles_keep_employer_status();


-- 2. the company profile, one per employer account. The name stays on profiles.company_name
-- (/api/auth/me reads it there, and each listing copies it as its organization).
-- Shown to students: website (its domain), description ("About"), headquarters.
-- Only ScoutSearch sees: contact name, business email (typed by the employer and checked by
-- nobody, so admins check the CONFIRMED login email instead), and phone
create table if not exists public.employer_profiles (
  employer_id    uuid primary key references public.profiles(id) on delete cascade,
  -- "a page that shows your organization": their own site, Google Maps, Yelp, a campus page...
  website        text check (char_length(website) <= 200 and website ~* '^https://'),
  industry       text check (char_length(industry) <= 100),
  description    text check (char_length(description) <= 2000),
  company_size   text check (company_size in ('1-10', '11-50', '51-200', '201-500', '501-1000', '1001-5000', '5001+')),
  headquarters   text check (char_length(headquarters) <= 200),   -- city, state
  contact_name   text check (char_length(contact_name) <= 100),
  business_email text check (char_length(business_email) <= 254 and business_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  contact_phone  text check (contact_phone ~ '^[0-9+(). -]{7,30}$'),
  -- when they ticked "I'm 18 or older, I'm allowed to post for this organization, and I'll follow
  -- these rules" (POST /api/auth/employer-request)
  attested_at    timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
alter table public.employer_profiles enable row level security;

-- 2b. the company profile's version: one more every time anything on it changes, the name on
-- profiles included. When an admin verifies, they send the version they read
-- (set_employer_status's seen_company_version, step 12): if the employer changed something since,
-- verifying stops, so an admin never verifies words they didn't read. (Decision D12: the name,
-- website, About and headquarters are shown to students as checked by ScoutSearch.)
-- Compared as a number, not a time, for the same reason as a listing's version (step 4)
alter table public.employer_profiles add column if not exists version integer not null default 1;
-- it starts at 1 and only goes up. Never 0: admin.ts counts "no company profile yet" as version 0,
-- so a row at 0 would look the same as no row to an admin's verify (the security re-review of P1)
alter table public.employer_profiles drop constraint if exists employer_profiles_version_check;
alter table public.employer_profiles add constraint employer_profiles_version_check check (version >= 1);

-- The same trigger also locks what an admin checked (decision D12): once the account is verified,
-- the website, About (description) and headquarters only change through an admin (the company name
-- too: see profiles_count_company_name below). employer.ts already answers 409 "Ask us to change it"
-- before it gets here; this is so the database agrees, even in the moment between PUT
-- /api/employer/company's two saves and an admin verifying (the security re-review of P1).
-- How the timing works out: the account's state is read here without a lock (a lock on the profile
-- row here, after this company row, would be the opposite order to set_employer_status's, and two
-- saves waiting on each other forever is a deadlock). If the verify is saved first, this read sees
-- 'verified' and refuses. If this save is first, set_employer_status then finds the company profile
-- changed since the admin read it (its seen_company_version check, step 12) and stops.
-- A future admin edit of these boxes turns on 'scoutsearch.admin_company_edit' for its own
-- transaction (the same idea as step 1's setting). Nothing does that yet.
create or replace function public.employer_profiles_count_edits()
returns trigger language plpgsql set search_path = '' as $$
declare
  by_admin boolean := coalesce(current_setting('scoutsearch.admin_company_edit', true), '') = 'on';
begin
  if tg_op = 'INSERT' then
    -- a new company profile always starts at version 1, whatever the insert said
    new.version := 1;
    -- (a verified account with no company profile yet, made by hand: its first save can't fill in
    -- the locked boxes either. An upsert (insert ... on conflict) runs this insert part first even
    -- when the row is already there: then it's checked as the update it turns into, below)
    if not by_admin and (new.website, new.description, new.headquarters) is distinct from (null::text, null::text, null::text)
       and not exists (select 1 from public.employer_profiles e where e.employer_id = new.employer_id)
       and exists (select 1 from public.profiles p where p.id = new.employer_id and p.employer_status = 'verified') then
      raise exception 'Ask us to change it: the website, About and headquarters are locked once an organization is verified'
        using errcode = '23514';
    end if;
    return new;
  end if;
  if not by_admin
     and (new.website, new.description, new.headquarters) is distinct from (old.website, old.description, old.headquarters)
     and exists (select 1 from public.profiles p where p.id = new.employer_id and p.employer_status = 'verified') then
    raise exception 'Ask us to change it: the website, About and headquarters are locked once an organization is verified'
      using errcode = '23514';
  end if;
  if (new.website, new.industry, new.description, new.company_size, new.headquarters, new.contact_name,
      new.business_email, new.contact_phone)
     is distinct from
     (old.website, old.industry, old.description, old.company_size, old.headquarters, old.contact_name,
      old.business_email, old.contact_phone)
     or new.version is distinct from old.version then
    -- a company box changed, or something asked for a new version (the name trigger below).
    -- Always exactly one more, never a number someone typed: so it can never go back to a
    -- version an admin already read
    new.version := old.version + 1;
  else
    new.version := old.version;   -- (only attested_at or updated_at changed: same words as before)
  end if;
  return new;
end;
$$;
drop trigger if exists employer_profiles_count_edits on public.employer_profiles;
create trigger employer_profiles_count_edits before insert or update on public.employer_profiles
  for each row execute function public.employer_profiles_count_edits();

-- the company name lives on profiles (step 2's note), so changing it raises the company profile's
-- version too. (An employer with no employer_profiles row yet has nothing to raise: every account
-- made through POST /api/auth/employer-request has one, made when they tick the box)
-- And like the boxes above, a verified organization's name only changes through an admin
-- ('scoutsearch.admin_company_edit', which nothing turns on yet)
create or replace function public.profiles_count_company_name()
returns trigger language plpgsql set search_path = '' as $$
begin
  if 'verified' in (old.employer_status, new.employer_status)
     and coalesce(current_setting('scoutsearch.admin_company_edit', true), '') <> 'on' then
    raise exception 'Ask us to change it: the company name is locked once an organization is verified'
      using errcode = '23514';
  end if;
  update public.employer_profiles set version = version + 1 where employer_id = new.id;
  return null;   -- (an AFTER trigger's answer isn't used)
end;
$$;
drop trigger if exists profiles_count_company_name on public.profiles;
create trigger profiles_count_company_name after update of company_name on public.profiles
  for each row when (new.company_name is distinct from old.company_name)
  execute function public.profiles_count_company_name();


-- 3. listing fields (decision D16). All optional or with a default, so imported jobs and the
-- importer never notice them
alter table public.jobs
  add column if not exists department text check (char_length(department) <= 100),
  add column if not exists responsibilities text[] not null default '{}' check (cardinality(responsibilities) <= 20),
  add column if not exists skills text[] not null default '{}' check (cardinality(skills) <= 30),
  add column if not exists employment_type text check (employment_type in ('full-time', 'part-time', 'contract')),
  add column if not exists start_date date,
  add column if not exists end_date date,
  add column if not exists pay_min numeric(10, 2) check (pay_min >= 0),
  add column if not exists pay_max numeric(10, 2) check (pay_max <= 1000000),
  add column if not exists pay_period text check (pay_period in ('hour', 'week', 'month', 'year', 'total')),
  add column if not exists benefits text[] not null default '{}' check (cardinality(benefits) <= 20),
  add column if not exists coop_term text check (char_length(coop_term) <= 50),
  add column if not exists duration_weeks smallint check (duration_weeks between 1 and 104),
  add column if not exists eligible_majors text[] not null default '{}' check (cardinality(eligible_majors) <= 40),
  add column if not exists eligible_years text[] not null default '{}' check (eligible_years <@ array[
    'grade-9', 'grade-10', 'grade-11', 'grade-12', 'first-year', 'second-year', 'third-year', 'fourth-year', 'fifth-year']),
  add column if not exists min_age smallint check (min_age between 13 and 21),
  add column if not exists min_experience_years smallint check (min_experience_years between 0 and 15),
  add column if not exists schedule text check (char_length(schedule) <= 200),
  add column if not exists apply_instructions text check (char_length(apply_instructions) <= 2000),
  add column if not exists required_documents text[] not null default '{}' check (required_documents <@ array[
    'resume', 'cover-letter', 'transcript', 'portfolio', 'references', 'writing-sample']);
-- A draft only needs a title (the architect's contract: an employer can save half a form and come
-- back), so type and level may be empty, but only on an employer's draft: step 5's
-- jobs_type_level_unless_draft keeps them required for every other listing and every imported job.
-- (jobs.sql made them "not null"; dropping that again changes nothing, so this is safe to re-run)
alter table public.jobs alter column type drop not null, alter column level drop not null;


-- 4. review. An admin approves every employer listing, one version at a time. version goes up by
-- one whenever anything students read changes (step 7). Compare versions, not edited_at: Postgres
-- keeps microseconds and JavaScript dates don't, so a time sent back from the browser wouldn't match
alter table public.jobs
  add column if not exists version integer not null default 1,
  add column if not exists approved_version integer,
  add column if not exists submitted_at timestamptz,   -- last sent for review (the queue's order)
  add column if not exists edited_at timestamptz,      -- last change students would see (for display)
  add column if not exists approved_at timestamptz,    -- last approval (reopening after 90 days needs a new one)
  add column if not exists reviewed_at timestamptz,
  add column if not exists reviewed_by uuid references public.profiles(id) on delete set null,
  add column if not exists review_note text check (char_length(review_note) <= 500);   -- shown to the employer
-- the listing's words as an admin last approved them (review_job's approve, or an admin's own edit,
-- step 7), so the employer's dashboard and the admin queue can say which fields changed since.
-- Only our backend reads it (employer.ts and admin.ts): it's never in PUBLIC_JOB_COLUMNS (jobs.ts)
alter table public.jobs add column if not exists approved_copy jsonb;

-- the listing fields, as one jsonb value, for approved_copy. The same fields, in the same order, as
-- jobs_count_employer_edits compares (step 7): everything an approval covers. Change both together
create or replace function public.job_listing_copy(j public.jobs)
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'title', j.title, 'organization', j.organization, 'type', j.type, 'level', j.level, 'location', j.location,
    'setting', j.setting, 'paid', j.paid, 'pay_text', j.pay_text, 'description', j.description,
    'requirements', j.requirements, 'apply_url', j.apply_url, 'department', j.department,
    'responsibilities', j.responsibilities, 'skills', j.skills, 'employment_type', j.employment_type,
    'start_date', j.start_date, 'end_date', j.end_date, 'pay_min', j.pay_min, 'pay_max', j.pay_max,
    'pay_period', j.pay_period, 'benefits', j.benefits, 'coop_term', j.coop_term, 'duration_weeks', j.duration_weeks,
    'eligible_majors', j.eligible_majors, 'eligible_years', j.eligible_years, 'min_age', j.min_age,
    'min_experience_years', j.min_experience_years, 'schedule', j.schedule, 'apply_instructions', j.apply_instructions,
    'required_documents', j.required_documents)
$$;
-- new listings start with edited_at = when they were made, so the backfill of older rows below
-- (edited_at = created_at) only ever finds rows from before this file, and changes nothing when
-- the file is run again
alter table public.jobs alter column edited_at set default now();
-- Employer listings made before this file (only test listings, from the old JB5 routes) were never
-- read by an admin, so none of them counts as approved (decision D1; the security review of P1):
--   - open ones go back to waiting for review ('pending', in the review queue by submitted_at):
--     students don't see them again until an admin approves each one
--   - closed ones (and paused ones, if there ever are any) still answer by link, as before, so
--     approved_version becomes their current version (step 5's rule needs that), but approved_at
--     stays empty: reopening one needs a new review (step 8 needs an approval from the last 90 days)
-- This runs before step 5 adds jobs_shown_means_approved, which these rows then pass. Run again, it
-- changes nothing: after the first run every open, paused and closed employer listing already has
-- approved_version = version (that rule makes sure of it).
-- To see them first: select id, title, status from public.jobs where source = 'employer' and approved_version is null;
update public.jobs set status = 'pending', submitted_at = coalesce(submitted_at, now())
 where source = 'employer' and status = 'open' and approved_version is null;
-- A database that ran an older draft of this file (the one committed in b8b4c3c) let owners edit
-- paused and closed listings, so one can say version 2 while an admin approved version 1. Step 5's
-- jobs_shown_means_approved would refuse that row and stop the whole file, so it goes back to
-- waiting for review too (an admin never read those words). Run again, it finds nothing
update public.jobs set status = 'pending', submitted_at = coalesce(submitted_at, now())
 where source = 'employer' and status in ('paused', 'closed')
   and approved_version is not null and approved_version is distinct from version;
update public.jobs set approved_version = version
 where source = 'employer' and status in ('paused', 'closed') and approved_version is null;
update public.jobs set edited_at = created_at where source = 'employer' and edited_at is null;
update public.jobs set submitted_at = created_at where source = 'employer' and status <> 'draft' and submitted_at is null;


-- 5. statuses (backend/src/job-status.ts says who can reach each one):
--   draft     only its employer sees it
--   pending   waiting for an admin's review
--   open      live: listed on Opportunities
--   paused    stopped by its employer: not listed; a saved link still answers, with no Apply link
--   closed    over: not listed; a saved link still answers, with no Apply link
--   rejected  needs changes, or taken down by an admin: hidden everywhere
-- jobs_status_check is the name Postgres gave the rule in jobs.sql step 1
alter table public.jobs drop constraint if exists jobs_status_check;
alter table public.jobs add constraint jobs_status_check
  check (status in ('draft', 'pending', 'open', 'paused', 'closed', 'rejected'));
-- imported jobs keep the old three, so the importer's closing step never meets the new ones
alter table public.jobs drop constraint if exists jobs_new_statuses_employer_only;
alter table public.jobs add constraint jobs_new_statuses_employer_only
  check (source = 'employer' or status in ('pending', 'open', 'closed'));
-- type and level: only an employer's draft may leave them empty (step 3). Everything an admin reads,
-- and every imported job, has both
alter table public.jobs drop constraint if exists jobs_type_level_unless_draft;
alter table public.jobs add constraint jobs_type_level_unless_draft
  check ((type is not null and level is not null) or (source = 'employer' and status = 'draft'));
-- an employer listing students can reach (open, or paused or closed by link) is exactly the version
-- an admin approved (decision D4: paused and closed listings always hold approved text). So an
-- owner's edit of an open or paused listing has to send it back to 'pending' (the routes do), and
-- an edit that leaves a closed listing closed is refused (the route answers 409 before that).
-- (The database notes' idea that an admin "close" sets approved_version = null is dropped: there's
-- no admin close in our design. An admin takedown is review_job's reject, which makes it 'rejected'.)
-- It used to be called jobs_open_means_approved and only covered open: that name is dropped too, so
-- a database that ran the older version of this file doesn't keep both
alter table public.jobs drop constraint if exists jobs_open_means_approved;
alter table public.jobs drop constraint if exists jobs_shown_means_approved;
alter table public.jobs add constraint jobs_shown_means_approved
  check (source <> 'employer' or status not in ('open', 'paused', 'closed') or coalesce(version = approved_version, false));
-- nobody reviews their own listing
alter table public.jobs drop constraint if exists jobs_no_self_review;
alter table public.jobs add constraint jobs_no_self_review
  check (reviewed_by is null or posted_by is null or reviewed_by <> posted_by);
alter table public.jobs drop constraint if exists jobs_dates_in_order;
alter table public.jobs add constraint jobs_dates_in_order
  check (end_date is null or start_date is null or end_date >= start_date);
-- pay: max at least min, and a period exactly when there's an amount
alter table public.jobs drop constraint if exists jobs_pay_range;
alter table public.jobs add constraint jobs_pay_range check (
  (pay_min is null or pay_max is null or pay_max >= pay_min)
  and ((pay_min is null and pay_max is null) = (pay_period is null)));


-- 6. indexes: an employer's own listings (their list, the caps, deleting an account), the review
-- queue, and a job's tracker cards (taking a link off trackers)
create index if not exists jobs_by_employer on public.jobs (posted_by, created_at desc) where posted_by is not null;
create index if not exists jobs_waiting_for_review on public.jobs (submitted_at) where source = 'employer' and status = 'pending';
create index if not exists applications_by_job on public.applications (job_id) where job_id is not null;


-- 7. counting edits (decision D3). A change to ANY listing field (everything but the deadline and
-- the status) raises version, so an approval only ever covers the exact text the admin read.
-- start_date, end_date and duration_weeks count too (the lead's correction 1).
-- An admin's own edit of a listing students can already reach (open, paused or closed) stamps
-- reviewed_at and reviewed_by, so it counts as approved as it's saved. Only when the status stays
-- the same (the security review of P1): every move INTO open goes through review_job (or the
-- owner resuming or reopening the exact version an admin approved), never through an edit that
-- happens to stamp a review. Owner routes never write those columns (they copy only listing fields).
-- Postgres runs a table's BEFORE triggers in alphabetical order of their names. This one counts
-- what changed, so any future trigger that edits listing fields must have a name that sorts
-- BEFORE jobs_count_employer_edits: otherwise its changes would slip past the count, and past review
create or replace function public.jobs_count_employer_edits()
returns trigger language plpgsql set search_path = '' as $$
begin
  if (new.title, new.organization, new.type, new.level, new.location, new.setting, new.paid, new.pay_text,
      new.description, new.requirements, new.apply_url, new.department, new.responsibilities, new.skills,
      new.employment_type, new.start_date, new.end_date, new.pay_min, new.pay_max, new.pay_period, new.benefits,
      new.coop_term, new.duration_weeks, new.eligible_majors, new.eligible_years, new.min_age,
      new.min_experience_years, new.schedule, new.apply_instructions, new.required_documents)
     is distinct from
     (old.title, old.organization, old.type, old.level, old.location, old.setting, old.paid, old.pay_text,
      old.description, old.requirements, old.apply_url, old.department, old.responsibilities, old.skills,
      old.employment_type, old.start_date, old.end_date, old.pay_min, old.pay_max, old.pay_period, old.benefits,
      old.coop_term, old.duration_weeks, old.eligible_majors, old.eligible_years, old.min_age,
      old.min_experience_years, old.schedule, old.apply_instructions, old.required_documents) then
    new.version := old.version + 1;
    new.edited_at := now();
  else
    new.version := old.version;   -- nobody sets it by hand
  end if;
  if old.status = new.status and new.status in ('open', 'paused', 'closed')
     and new.reviewed_by is not null and new.reviewed_at is distinct from old.reviewed_at then
    new.approved_version := new.version;
    -- the admin just read the current words, so the 90-day clock for reopening starts again (step 8)
    new.approved_at := now();
    -- and these are the words "changed since the last approval" is measured from (step 4)
    new.approved_copy := public.job_listing_copy(new);
  end if;
  return new;
end;
$$;
drop trigger if exists jobs_count_employer_edits on public.jobs;
create trigger jobs_count_employer_edits before update on public.jobs
  for each row when (new.source = 'employer') execute function public.jobs_count_employer_edits();

-- 7b. a listing's source and owner never change (the security re-review of P1). Otherwise an update
-- could turn an imported job into an "employer listing" of someone's, or move a listing to another
-- employer's account, past every rule above. On EVERY job, imported ones too (no "when"). Deleting
-- an account deletes its listings ("on delete cascade"); nothing ever moves them.
-- (The importer and "Search the web" save with upsert on (source, external_id), so the row they
-- update always has the same source already, and they never send posted_by.)
-- Its name sorts before jobs_count_employer_edits (BEFORE triggers run in name order), so it runs first
create or replace function public.jobs_block_source_owner_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  if (new.source, new.posted_by) is distinct from (old.source, old.posted_by) then
    raise exception 'A listing''s source and owner never change' using errcode = '23514';
  end if;
  return new;
end;
$$;
drop trigger if exists jobs_block_source_owner_change on public.jobs;
create trigger jobs_block_source_owner_change before update on public.jobs
  for each row execute function public.jobs_block_source_owner_change();


-- 8. opening an employer listing (approval, resume, reopen): the employer must be verified and the
-- approval under 90 days old. The first time it opens counts as when it was posted.
-- Only two ways in (decision D1, "nothing opens without an admin's approval"; the lead's hardening
-- of 2026-12-05):
--   - from draft, pending or rejected: only review_job's approve (step 13). It turns on the setting
--     'scoutsearch.review_job_approve' for its own transaction (the same idea as step 1's setting),
--     so a plain update can't open a listing waiting for review, or approve itself by setting
--     approved_version, approved_at and status in one go
--   - from paused or closed: the owner resuming or reopening (employer.ts). Those hold the exact
--     version an admin approved (step 5), so only the 90 days, the verified account (below) and
--     the deadline (the route) are left to check
create or replace function public.jobs_employer_open_rules()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and old.status = 'open' then
    return new;   -- it was open already
  end if;
  if (tg_op = 'INSERT' or old.status not in ('paused', 'closed'))
     and coalesce(current_setting('scoutsearch.review_job_approve', true), '') <> 'on' then
    raise exception 'Only an admin''s approval (review_job) can open this listing' using errcode = '23514';
  end if;
  -- "for share" holds the employer's profile row until this change is saved, so an admin
  -- un-verifying them at the same moment (set_employer_status, which changes that row) has to wait
  -- for us, and then takes this listing down too. Or it goes first, and then this check sees
  -- they aren't verified anymore. Either way no listing stays open for an unverified employer
  perform 1 from public.profiles p
    where p.id = new.posted_by and p.role = 'employer' and p.employer_status = 'verified'
    for share;
  if not found then
    raise exception 'Only a verified employer''s listing can be open' using errcode = '23514';
  end if;
  if new.approved_at is null or new.approved_at < now() - interval '90 days' then
    raise exception 'This listing needs a new review before it can open' using errcode = '23514';
  end if;
  if tg_op = 'INSERT' then
    new.posted_at := now();
  elsif old.approved_at is null then
    new.posted_at := now();
  end if;
  return new;
end;
$$;
-- (on every insert and update that leaves an employer listing open, not only ones that name the
-- status column: whatever makes a listing open, the same rules apply. One that was open already
-- passes straight through, see the first lines above)
drop trigger if exists jobs_employer_open_rules on public.jobs;
create trigger jobs_employer_open_rules before insert or update on public.jobs
  for each row when (new.source = 'employer' and new.status = 'open')
  execute function public.jobs_employer_open_rules();


-- 8b. a NEW employer listing starts as a draft or waiting for review, never already approved (the
-- security review of P1). Whatever a route sends, version starts at 1 and the review columns start
-- empty, so no row can be inserted looking approved. submitted_at is set by the database too.
-- Imported jobs aren't touched.
-- (An insert that says 'open' may be refused by step 8 first, with its own message: refused either way)
create or replace function public.jobs_new_employer_listing()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.status is null or new.status not in ('draft', 'pending') then
    raise exception 'A new employer listing starts as a draft or waiting for review' using errcode = '23514';
  end if;
  -- the organization students will see is the company name on the owner's account right now,
  -- read here, not whatever the request sent (the security review of 2026-12-16; see also
  -- set_employer_status, which brings older drafts up to date when the account is verified)
  new.organization := coalesce(
    (select p.company_name from public.profiles p where p.id = new.posted_by and p.role = 'employer'),
    new.organization);
  new.version := 1;
  new.approved_version := null;
  new.approved_at := null;
  new.reviewed_at := null;
  new.reviewed_by := null;
  new.review_note := null;
  new.approved_copy := null;
  -- one that starts out waiting for review is in the queue from now; a draft hasn't been sent yet.
  -- (So step 4's fix-up of older rows, submitted_at = created_at, never finds a new row, and running
  -- this file again changes nothing)
  new.submitted_at := case when new.status = 'pending' then now() end;
  return new;
end;
$$;
drop trigger if exists jobs_new_employer_listing on public.jobs;
create trigger jobs_new_employer_listing before insert on public.jobs
  for each row when (new.source = 'employer') execute function public.jobs_new_employer_listing();


-- 8c. when an employer listing is deleted (by its owner, by an admin, or along with the employer's
-- whole account), its link comes off students' trackers first. The cards stay, like after a
-- takedown. It has to run BEFORE the delete: afterwards the cards' job_id is already emptied
-- ("on delete set null" in applications.sql), and we only ever match cards by job_id, never by
-- the link itself (an imported listing can have the same link)
create or replace function public.jobs_clear_tracker_links()
returns trigger language plpgsql set search_path = '' as $$
begin
  update public.applications set link = null where job_id = old.id and link is not null;
  return old;   -- (a BEFORE DELETE trigger has to give back old, or the row isn't deleted)
end;
$$;
drop trigger if exists jobs_clear_tracker_links on public.jobs;
create trigger jobs_clear_tracker_links before delete on public.jobs
  for each row when (old.source = 'employer') execute function public.jobs_clear_tracker_links();


-- 9. reports from students. Only admins see who reported. A report stays if its listing is
-- deleted (title and company copied here), and goes when the reporter's account does
create table if not exists public.job_reports (
  id            uuid primary key default gen_random_uuid(),
  job_id        uuid references public.jobs(id) on delete set null,
  job_title     text not null check (char_length(job_title) <= 300),
  organization  text not null check (char_length(organization) <= 300),
  reporter_id   uuid not null references public.profiles(id) on delete cascade,
  reason        text not null check (reason in ('scam', 'asks-for-money', 'asks-for-personal-info',
                  'not-for-students', 'wrong-details', 'offensive', 'other')),
  details       text check (char_length(details) <= 1000),
  created_at    timestamptz not null default now(),
  resolved_at   timestamptz,
  resolved_by   uuid references public.profiles(id) on delete set null,
  resolution    text check (resolution in ('removed', 'no-problem')),
  unique (job_id, reporter_id),
  check ((resolved_at is null) = (resolution is null))
);
alter table public.job_reports enable row level security;
create index if not exists job_reports_open on public.job_reports (job_id) where resolved_at is null;
create index if not exists job_reports_by_reporter on public.job_reports (reporter_id, created_at desc);


-- 10. what admins did, and when. admin_id is null for things run by hand in the SQL Editor.
-- label keeps the company or listing title, so the log still reads after a delete
create table if not exists public.admin_actions (
  id           bigint generated always as identity primary key,
  admin_id     uuid references public.profiles(id) on delete set null,
  action       text not null check (action in (
                 'employer-awaiting', 'employer-verified', 'employer-rejected', 'employer-suspended',
                 'job-approved', 'job-rejected', 'job-edited', 'job-closed', 'job-deleted', 'report-resolved')),
  employer_id  uuid references public.profiles(id) on delete set null,
  job_id       uuid references public.jobs(id) on delete set null,
  report_id    uuid references public.job_reports(id) on delete set null,
  job_version  integer,
  label        text check (char_length(label) <= 300),
  note         text check (char_length(note) <= 500),
  created_at   timestamptz not null default now()
);
alter table public.admin_actions enable row level security;
-- the employer's login email at the time (set_employer_status and review_job fill it in).
-- employer_id is emptied when an account is deleted, so without this a suspended employer who
-- deletes their account and signs up again couldn't be traced back (the security review, finding 14)
alter table public.admin_actions add column if not exists employer_email text;


-- 11. Apply presses on employer listings: a count per listing per week, nothing about who pressed
-- (decision D20: the counter itself goes live in the last milestone, with the Privacy Policy change)
create table if not exists public.job_apply_presses (
  job_id   uuid not null references public.jobs(id) on delete cascade,
  week     date not null,   -- the Monday the week starts (Boston time)
  presses  integer not null default 0 check (presses >= 0),
  primary key (job_id, week)
);
alter table public.job_apply_presses enable row level security;

create or replace function public.count_apply_press(target_job uuid)
returns void language plpgsql set search_path = '' as $$
begin
  insert into public.job_apply_presses as c (job_id, week, presses)
  select j.id, date_trunc('week', now() at time zone 'America/New_York')::date, 1
    from public.jobs j
   where j.id = target_job and j.source = 'employer' and j.status = 'open'
  on conflict (job_id, week) do update set presses = c.presses + 1;
end;
$$;


-- 12. an admin sets an employer's state. Verifying opens nothing: each listing is approved on its
-- own (review_job). Any other state takes down the listings students can reach (paused and closed
-- ones answer by link); rejected or suspended also takes down their waiting ones. Lifting it later
-- reopens nothing. Gives back how many listings were taken down.
-- seen_company_version (when verifying): the company profile's version the admin read (step 2b).
-- If the employer changed their company profile or name since, it stops with error code 40001 and
-- the message "The company profile changed while you were reading it" (nothing is changed; the
-- admin route answers 409 so the admin reads it again). Left out (null), like in the SQL Editor,
-- nothing is compared.
-- This is the only way an employer's state changes: profiles_keep_employer_status (step 1) refuses
-- hand writes to employer_status and employer_verified.
-- (seen_company_version was added on 2026-12-05, which makes this a different function to Postgres.
-- The one without it is dropped first: otherwise both would exist, and the old one would still be
-- allowed for anon and authenticated, since step 14 only revokes this one)
drop function if exists public.set_employer_status(uuid, text, text, uuid);
create or replace function public.set_employer_status(target_id uuid, new_status text,
  admin_note text default null, acting_admin uuid default null, seen_company_version integer default null)
returns integer language plpgsql set search_path = '' as $$
declare
  company text;
  login_email text;
  company_version integer;
  hidden integer := 0;
begin
  if new_status is null or new_status not in ('awaiting', 'verified', 'rejected', 'suspended') then
    raise exception 'Unknown employer status %', new_status;
  end if;
  if acting_admin = target_id then
    raise exception 'Nobody can review their own account';
  end if;
  -- tells profiles_keep_employer_status (step 1) that this change comes from here. The last "true"
  -- means it only lasts until the end of this transaction; it's also turned off right after
  perform set_config('scoutsearch.employer_status_change', 'on', true);
  update public.profiles
     set employer_status = new_status, employer_note = admin_note, employer_reviewed_at = now()
   where id = target_id and role = 'employer'
  returning company_name, email into company, login_email;
  if not found then
    raise exception 'No employer profile with id %', target_id;
  end if;
  perform set_config('scoutsearch.employer_status_change', 'off', true);

  -- verifying: is the company profile still the one the admin read? "for update" holds that row
  -- until we're done, so a save can't slip in between this check and the end. (The profile row
  -- above is held first, the same order the Company profile's save uses, so the two can't end up
  -- waiting for each other.) No company profile row counts as version 0
  if new_status = 'verified' and seen_company_version is not null then
    select e.version into company_version from public.employer_profiles e where e.employer_id = target_id for update;
    if seen_company_version is distinct from coalesce(company_version, 0) then
      raise exception 'The company profile changed while you were reading it' using errcode = '40001';
    end if;
  end if;

  -- verifying: the listings that haven't been approved yet take the company name the admin just
  -- verified. A listing keeps the name it was drafted under, and an account that isn't verified may
  -- still rename itself, so without this someone could draft under another organization's name,
  -- rename back, get verified, and have that other name shown as "Verified employer" (the security
  -- review of 2026-12-16). Once verified, the name is locked (step 2b), so they stay the same.
  -- (Changing organization counts as an edit, step 7: an admin approves the new words)
  if new_status = 'verified' then
    update public.jobs
       set organization = company
     where posted_by = target_id and source = 'employer'
       and status in ('draft', 'pending', 'rejected')
       and organization is distinct from company;
  end if;

  if new_status <> 'verified' then
    with taken_down as (
      update public.jobs
         set status = 'rejected', reviewed_at = now(), reviewed_by = acting_admin,
             review_note = coalesce(admin_note, 'Hidden while ScoutSearch reviews this account')
       where posted_by = target_id and source = 'employer'
         and (status in ('open', 'paused', 'closed') or (status = 'pending' and new_status <> 'awaiting'))
      returning id
    ), unlinked as (
      -- their links come off students' trackers too (the cards stay). Matched by job_id only,
      -- never by the link itself, so an imported listing with the same link is never touched
      update public.applications a set link = null
        from taken_down t where a.job_id = t.id and a.link is not null
    )
    select count(*) into hidden from taken_down;
  end if;

  insert into public.admin_actions (admin_id, action, employer_id, employer_email, label, note)
  values (acting_admin, 'employer-' || new_status, target_id, login_email, company, admin_note);
  return hidden;
end;
$$;

-- roles.sql's verify_employer used to open every waiting listing. Now it only verifies (roles.sql
-- has this same body, so running roles.sql again can't bring the old one back). It passes only the
-- first two inputs; the defaults fill in the rest (no company version: nothing is compared)
create or replace function public.verify_employer(employer_id uuid)
returns void language plpgsql set search_path = '' as $$
begin
  perform public.set_employer_status(employer_id, 'verified');
end;
$$;


-- 13. an admin approves or rejects one listing.
-- Approve: only a waiting listing, and only the version the admin read (seen_version): if it
-- changed since, nothing happens (false: the route answers 409), so an approval only ever covers
-- words the admin read.
-- Reject (a note is required): a waiting listing, or a live, paused or closed one (a takedown). It
-- works on whatever the listing says now, whatever seen_version is (the security review of P1): an
-- owner editing over and over can't dodge a takedown. The log keeps the version it rejected.
-- Gives back true if it changed
create or replace function public.review_job(target_job uuid, decision text, seen_version integer,
  admin_note text default null, acting_admin uuid default null)
returns boolean language plpgsql set search_path = '' as $$
declare
  job record;
  login_email text;
begin
  if decision is null or decision not in ('approve', 'reject') then
    raise exception 'Unknown decision %', decision;
  end if;
  if decision = 'reject' and coalesce(btrim(admin_note), '') = '' then
    raise exception 'Say what needs to change';
  end if;
  -- lock the poster's profile BEFORE the listing, the same order as set_employer_status (profile,
  -- then listings), so the two can never wait on each other forever (a deadlock)
  perform 1 from public.profiles
   where id = (select posted_by from public.jobs where id = target_job and source = 'employer') for share;
  select id, status, version, posted_by, title into job
    from public.jobs where id = target_job and source = 'employer' for update;
  if not found then
    return false;
  end if;
  if (decision = 'approve' and (job.version is distinct from seen_version or job.status <> 'pending'))
     or (decision = 'reject' and job.status not in ('pending', 'open', 'paused', 'closed')) then
    return false;
  end if;
  if acting_admin = job.posted_by then
    raise exception 'Nobody can review their own listing';
  end if;

  if decision = 'approve' then
    -- Only this transaction may move this reviewed version into open.
    perform set_config('scoutsearch.review_job_approve', 'on', true);
    update public.jobs
       set status = 'open', approved_version = version, approved_at = now(),
           approved_copy = public.job_listing_copy(jobs),
           reviewed_at = now(), reviewed_by = acting_admin, review_note = null
     where id = target_job;
    perform set_config('scoutsearch.review_job_approve', 'off', true);
  else
    update public.jobs
       set status = 'rejected', reviewed_at = now(), reviewed_by = acting_admin, review_note = admin_note
     where id = target_job;
    -- if students saved it, its link comes off their trackers (the cards stay)
    update public.applications set link = null where job_id = target_job and link is not null;
  end if;

  update public.job_reports
     set resolved_at = now(), resolved_by = acting_admin,
         resolution = case when decision = 'approve' then 'no-problem' else 'removed' end
   where job_id = target_job and resolved_at is null;
  -- the employer's login email goes in the log too (see admin_actions.employer_email, step 10)
  select p.email into login_email from public.profiles p where p.id = job.posted_by;
  insert into public.admin_actions (admin_id, action, employer_id, employer_email, job_id, job_version, label, note)
  values (acting_admin, case when decision = 'approve' then 'job-approved' else 'job-rejected' end,
          job.posted_by, login_email, target_job, job.version, job.title, admin_note);
  return true;
end;
$$;


-- 13b. File a report and check the threshold in one transaction. The reporter
-- lock protects the daily cap across different jobs. The job lock makes reports
-- from different students arrive in order for counting (including simultaneous reports).
create or replace function public.file_job_report(target_job uuid, acting_reporter uuid,
  report_reason text, report_details text default null)
returns jsonb language plpgsql set search_path = '' as $$
declare
  job public.jobs%rowtype;
  reporter_role text;
  report_id uuid;
  hidden boolean := false;
begin
  perform pg_advisory_xact_lock(hashtextextended('report:' || acting_reporter::text, 0));
  select role into reporter_role from public.profiles where id = acting_reporter for key share;
  if not found then return jsonb_build_object('no_profile', true); end if;

  select * into job from public.jobs where id = target_job for update;
  if not found then return null; end if;

  -- Retrying a report still works if that same report has already hidden the job.
  select id into report_id from public.job_reports
   where job_id = target_job and reporter_id = acting_reporter;
  if found then return jsonb_build_object('id', report_id, 'created', false); end if;
  if job.status not in ('open', 'paused', 'closed') then return null; end if;
  if (select count(*) from public.job_reports
       where reporter_id = acting_reporter and created_at > now() - interval '1 day') >= 10 then
    return jsonb_build_object('limited', true);
  end if;

  insert into public.job_reports (job_id, job_title, organization, reporter_id, reason, details)
  values (job.id, job.title, job.organization, acting_reporter, report_reason, report_details)
  returning id into report_id;

  if job.source = 'employer' and job.status = 'open' and reporter_role = 'student'
     and (select count(*) from public.job_reports r join public.profiles p on p.id = r.reporter_id
           where r.job_id = job.id and r.resolved_at is null and p.role = 'student') >= 3 then
    update public.jobs
       set status = 'pending', review_note = 'Hidden while we check reports', submitted_at = now()
     where id = job.id;
    update public.applications set link = null where job_id = job.id and link is not null;
    hidden := true;
  end if;
  return jsonb_build_object('id', report_id, 'created', true, 'hidden', hidden);
end;
$$;

-- Resolve a report and any resulting moderation atomically. Like review_job,
-- acquire the company's profile lock before locking the listing or its reports.
create or replace function public.resolve_job_report(target_report uuid, action text,
  acting_admin uuid, admin_note text default null)
returns text language plpgsql set search_path = '' as $$
declare
  report public.job_reports%rowtype;
  job public.jobs%rowtype;
  employer_email text;
  employer_id_for_log uuid;
begin
  if action is null or action not in ('no-problem', 'removed', 'suspend') then return 'conflict'; end if;
  if action <> 'no-problem' and coalesce(btrim(admin_note), '') = '' then return 'conflict'; end if;
  if not exists (select 1 from public.profiles where id = acting_admin and role = 'admin') then return 'conflict'; end if;

  select * into report from public.job_reports where id = target_report;
  if not found then return 'missing'; end if;
  if report.resolved_at is not null then return 'resolved'; end if;
  if report.job_id is not null then
    -- Suspension updates the company row; lock it for update up front to avoid lock upgrades.
    select p.email, p.id into employer_email, employer_id_for_log from public.profiles p
     where p.id = (select posted_by from public.jobs where id = report.job_id and source = 'employer') for update;
    select * into job from public.jobs where id = report.job_id for update;
  end if;
  select * into report from public.job_reports where id = target_report for update;
  if not found then return 'missing'; end if;
  if report.resolved_at is not null then return 'resolved'; end if;
  if job.posted_by = acting_admin then return 'self'; end if;

  if action = 'no-problem' then
    -- Dismissing can restore the exact words an admin had already approved. Any
    -- employer edits made in the meantime must go through the Listings queue.
    if job.source = 'employer' and job.status = 'pending' and job.review_note = 'Hidden while we check reports'
       and job.version = job.approved_version and job.approved_at is not null then
      if not public.review_job(job.id, 'approve', job.approved_version, admin_note, acting_admin) then
        return 'conflict';
      end if;
    end if;
  elsif action = 'removed' then
    if job.source is distinct from 'employer' then return 'conflict'; end if;
    if job.status <> 'rejected' and not public.review_job(job.id, 'reject', job.version, admin_note, acting_admin) then
      return 'conflict';
    end if;
  else
    if job.source is distinct from 'employer' or job.posted_by is null then return 'conflict'; end if;
    perform public.set_employer_status(job.posted_by, 'suspended', admin_note, acting_admin);
  end if;

  update public.job_reports
     set resolved_at = now(), resolved_by = acting_admin,
         resolution = case when action = 'no-problem' then 'no-problem' else 'removed' end
   where id = target_report and resolved_at is null;
  if action = 'suspend' then
    update public.job_reports r set resolved_at = now(), resolved_by = acting_admin, resolution = 'removed'
      from public.jobs j where r.job_id = j.id and j.posted_by = job.posted_by and r.resolved_at is null;
  end if;
  insert into public.admin_actions (admin_id, action, employer_id, employer_email, job_id, report_id, job_version, label, note)
  values (acting_admin, 'report-resolved', employer_id_for_log, employer_email, job.id, report.id,
          job.version, report.job_title, admin_note);
  return 'resolved';
end;
$$;

revoke execute on function public.file_job_report(uuid, uuid, text, text) from public, anon, authenticated;
revoke execute on function public.resolve_job_report(uuid, text, uuid, text) from public, anon, authenticated;
grant execute on function public.file_job_report(uuid, uuid, text, text) to service_role;
grant execute on function public.resolve_job_report(uuid, text, uuid, text) to service_role;


-- 14. only our backend (the secret key) and the SQL Editor may run these.
-- Supabase lets anon and authenticated run new functions by default, through
-- <SUPABASE_URL>/rest/v1/rpc/<name>. After running this file, calling one with the publishable key
-- must answer "permission denied" (DEVELOPMENT.md has the check).
-- "public" here means everyone, not the public schema
-- (set_employer_status: the new list of inputs, with seen_company_version. The old one was dropped
-- in step 12)
revoke execute on function public.profiles_keep_employer_status() from public, anon, authenticated;
revoke execute on function public.employer_profiles_count_edits() from public, anon, authenticated;
revoke execute on function public.profiles_count_company_name() from public, anon, authenticated;
revoke execute on function public.jobs_count_employer_edits() from public, anon, authenticated;
revoke execute on function public.jobs_employer_open_rules() from public, anon, authenticated;
revoke execute on function public.jobs_new_employer_listing() from public, anon, authenticated;
revoke execute on function public.jobs_clear_tracker_links() from public, anon, authenticated;
revoke execute on function public.count_apply_press(uuid) from public, anon, authenticated;
revoke execute on function public.set_employer_status(uuid, text, text, uuid, integer) from public, anon, authenticated;
revoke execute on function public.verify_employer(uuid) from public, anon, authenticated;
revoke execute on function public.review_job(uuid, text, integer, text, uuid) from public, anon, authenticated;
revoke execute on function public.job_listing_copy(public.jobs) from public, anon, authenticated;
grant execute on function public.set_employer_status(uuid, text, text, uuid, integer) to service_role;
grant execute on function public.review_job(uuid, text, integer, text, uuid) to service_role;
grant execute on function public.job_listing_copy(public.jobs) to service_role;


-- how an admin uses these (don't run these with the rest of the file; the admin page will call them
-- through our backend later):
--
--   set an employer's state (find their id in Table Editor -> profiles). This verifies them, and opens
--   NOTHING: each listing still needs its own approval
--     select public.set_employer_status('paste-their-id-here', 'verified');
--   reject or suspend, with the reason they'll see
--     select public.set_employer_status('paste-their-id-here', 'rejected', 'We couldn''t find your organization online');
--   (don't write employer_status or employer_verified on profiles by hand: the database refuses it,
--   because only set_employer_status also takes down the listings of an account that stops being
--   verified. See step 1)


-- 15. Check caps in the same transaction as the listing write. The API checks first so it can
-- explain a full queue. This guard catches two writes that both saw the last free place.
create or replace function public.jobs_check_employer_capacity()
returns trigger language plpgsql set search_path = '' as $$
declare
  employer_state text;
  active_count integer;
begin
  -- Admin reviews and automatic report holds must work even when the owner is at a cap.
  if tg_op = 'UPDATE' and (
    (new.reviewed_at is distinct from old.reviewed_at and new.reviewed_by is not null)
    or (new.status = 'rejected' and old.status <> 'rejected')
    or (new.review_note is distinct from old.review_note and new.review_note = 'Hidden while we check reports')
  ) then
    return new;
  end if;
  -- Changes that aren't the owner's either, and touch nothing this step counts (the security
  -- review of 2026-12-16):
  --   - reviewed_by emptied, and nothing else: that's Postgres itself, because the admin who
  --     reviewed this listing deleted their account (reviewed_by is "on delete set null"). Without
  --     this, an admin who ever took down a listing of an employer that's now suspended could
  --     never delete their account: this step refused it, and the whole delete failed with it
  --   - only the AI reading (ai-tags.ts writes these columns). Without this, tagging two listings of
  --     one employer at once made the second wait for the profile lock below and fail (NOWAIT)
  -- ("- array[...]" takes those keys out of the row, so the rest must be exactly the same)
  if tg_op = 'UPDATE'
     and (new.reviewed_by is not distinct from old.reviewed_by or new.reviewed_by is null)
     and (to_jsonb(new) - array['reviewed_by', 'ai_majors', 'ai_skills', 'ai_tagged_at', 'ai_years',
                                'ai_years_quote', 'ai_must_skills', 'ai_version'])
       = (to_jsonb(old) - array['reviewed_by', 'ai_majors', 'ai_skills', 'ai_tagged_at', 'ai_years',
                                'ai_years_quote', 'ai_must_skills', 'ai_version']) then
    return new;
  end if;

  -- A job UPDATE already holds the job row. NOWAIT prevents a deadlock with moderation,
  -- which locks the profile first. A racing request can reload and retry.
  select employer_status into employer_state from public.profiles
    where id = new.posted_by and role = 'employer' for no key update nowait;
  if employer_state is null or employer_state not in ('awaiting', 'verified') then
    raise exception 'The employer account cannot change listings' using errcode = '23514';
  end if;
  if tg_op = 'INSERT' and (
    select count(*) from public.jobs where posted_by = new.posted_by and source = 'employer'
  ) >= 500 then
    raise exception 'The employer has reached the listing limit' using errcode = '23514';
  end if;
  if new.status in ('pending', 'open', 'paused')
     and (tg_op = 'INSERT' or old.status not in ('pending', 'open', 'paused')) then
    select count(*) into active_count from public.jobs
      where posted_by = new.posted_by and source = 'employer' and status in ('pending', 'open', 'paused');
    if active_count >= (case when employer_state = 'awaiting' then 3 else 100 end) then
      raise exception 'The employer has reached the active listing limit' using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists jobs_check_employer_capacity on public.jobs;
create trigger jobs_check_employer_capacity before insert or update on public.jobs
  for each row when (new.source = 'employer') execute function public.jobs_check_employer_capacity();
revoke execute on function public.jobs_check_employer_capacity() from public, anon, authenticated;

-- Write the audit record in the same transaction as the stamped admin edit. Approvals and
-- takedowns change the status and already write their own audit record in review_job.
create or replace function public.jobs_log_admin_edit()
returns trigger language plpgsql set search_path = '' as $$
begin
  insert into public.admin_actions (admin_id, action, employer_id, employer_email, job_id, job_version, label)
  values (new.reviewed_by, 'job-edited', new.posted_by,
          (select email from public.profiles where id = new.posted_by), new.id, new.version, new.title);
  return new;
end;
$$;

drop trigger if exists jobs_log_admin_edit on public.jobs;
create trigger jobs_log_admin_edit after update on public.jobs for each row
  when (new.source = 'employer' and old.status = new.status and new.reviewed_by is not null
        and new.reviewed_at is distinct from old.reviewed_at)
  execute function public.jobs_log_admin_edit();
revoke execute on function public.jobs_log_admin_edit() from public, anon, authenticated;

-- The account is only used to skip an owner pressing their own link. The counter stores
-- the listing, Boston week and total. Lock the listing so a concurrent takedown wins cleanly.
drop function if exists public.count_apply_press(uuid);
create or replace function public.count_apply_press(target_job uuid, clicking_account uuid)
returns void language plpgsql set search_path = '' as $$
begin
  insert into public.job_apply_presses as c (job_id, week, presses)
  select j.id, date_trunc('week', now() at time zone 'America/New_York')::date, 1
    from public.jobs j
   where j.id = target_job and j.source = 'employer' and j.status = 'open'
     and j.posted_by is distinct from clicking_account
     for share of j
  on conflict (job_id, week) do update set presses = c.presses + 1;
end;
$$;
revoke execute on function public.count_apply_press(uuid, uuid) from public, anon, authenticated;
grant execute on function public.count_apply_press(uuid, uuid) to service_role;

-- Keep the delete and its history together. The log keeps the listing title
-- after the job_id FK is cleared, and the existing delete trigger clears tracker links.
create or replace function public.delete_admin_job(target_job uuid, acting_admin uuid)
returns boolean language plpgsql set search_path = '' as $$
declare
  job record;
begin
  -- Use the same lock order as listing review and company moderation.
  perform 1 from public.profiles
   where id = (select posted_by from public.jobs where id = target_job and source = 'employer') for share;
  select id, posted_by, version, title into job
    from public.jobs where id = target_job and source = 'employer' for update;
  if not found then
    return false;
  end if;
  insert into public.admin_actions (admin_id, action, employer_id, job_id, job_version, label)
  values (acting_admin, 'job-deleted', job.posted_by, job.id, job.version, left(job.title, 300));
  delete from public.jobs where id = job.id;
  return true;
end;
$$;
revoke execute on function public.delete_admin_job(uuid, uuid) from public, anon, authenticated;
grant execute on function public.delete_admin_job(uuid, uuid) to service_role;

-- Return only the checked company profile fields for a publicly linkable listing.
create or replace function public.public_job_company(target_job uuid)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'website_domain', substring(c.website from '^https://([^/:?#]+)'),
    'description', c.description,
    'headquarters', c.headquarters
  )
  from public.jobs j
  join public.profiles p on p.id = j.posted_by
  join public.employer_profiles c on c.employer_id = p.id
  where j.id = target_job and j.source = 'employer'
    and j.status in ('open', 'paused', 'closed')
    and p.role = 'employer' and p.employer_status = 'verified'
$$;
revoke execute on function public.public_job_company(uuid) from public, anon, authenticated;
grant execute on function public.public_job_company(uuid) to service_role;
