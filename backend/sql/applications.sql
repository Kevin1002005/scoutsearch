-- frontend/plans.md Task B7: the Application tracker's list, saved with each account,
-- so it follows a student to any device. Paste this whole file into Supabase -> SQL Editor -> Run.
-- Run it after jobs.sql: job_id below links to the jobs table.
-- Safe to run more than once: "if not exists" skips what's already there.


-- 1. one row per job a student keeps on their Application tracker (/applications).
create table if not exists public.applications (
  id            uuid primary key default gen_random_uuid(),

  -- whose tracker it is: their id in Supabase Auth. if that login is deleted, their
  -- tracker goes too. (auth.users, not profiles: nothing creates profile rows yet)
  student_id    uuid not null references auth.users(id) on delete cascade,

  -- a real job from our jobs table. null when it isn't one of ours (see example_id).
  -- if that job is deleted later, the row stays (with the title saved below), just unlinked
  job_id        uuid references public.jobs(id) on delete set null,

  -- a made-up example job (numbered 1, 2, 3...). The site used to show a few, and students
  -- could save them; nothing saves new ones now, and old rows keep the title and company
  -- saved below, so their cards still show. null for real jobs
  example_id    integer check (example_id between 1 and 1000),

  -- what the tracker card shows, copied when the job is saved, so the card still makes
  -- sense if the job changes or disappears. for real jobs the backend copies these from
  -- the jobs table itself (it never takes the browser's word for them)
  title         text not null check (char_length(title) between 1 and 300),
  organization  text not null default '' check (char_length(organization) <= 300),
  deadline      date,

  -- which column it's in. decision D8 (2026-11-15): the tracker's 3 columns
  status        text not null default 'saved' check (status in ('saved', 'preparing', 'submitted')),
  notes         text not null default '' check (char_length(notes) <= 5000),

  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  -- a job can only be on someone's tracker once. Postgres never counts two nulls as the
  -- same, so these don't stop a tracker from holding both real jobs and examples
  unique (student_id, job_id),
  unique (student_id, example_id),

  -- a row is a real job OR an example, never both
  check (job_id is null or example_id is null)
);


-- 2. RLS on, no policies (the same as jobs and profiles).
-- only our backend reads and writes it, with the secret key (which skips RLS), and its
-- routes only ever touch the logged-in student's own rows. With no policy, the publishable
-- key in the browser can't read or change anyone's tracker through <SUPABASE_URL>/rest/v1.
alter table public.applications enable row level security;


-- 3. Added 2026-11-16: more details on each card (the tracker's "Details").
-- "add column if not exists", so running this whole file again on a database that
-- already has the table adds just these (and skips them if they're there).
--   link           the job posting's web address (copied from jobs.apply_url for our jobs)
--   status_detail  a short line about where things stand, like "Interview Dec 3"
--   applied_on     the day you applied (filled in when a card moves to Submitted)
alter table public.applications add column if not exists link text
  check (link is null or (char_length(link) <= 500 and link ~* '^https?://'));
alter table public.applications add column if not exists status_detail text not null default ''
  check (char_length(status_detail) <= 200);
alter table public.applications add column if not exists applied_on date;

-- 4. Added 2026-12-16 (the security review): at most 200 jobs per student, checked here too.
-- applications.ts counts first so it can say "Your tracker is full", but a burst of saves sent at
-- the same moment could all be counted before any was saved, and all get in. Here, one save per
-- student at a time: pg_advisory_xact_lock waits for any other save of this student's to finish
-- (it's let go when this one ends), then counts. hashtextextended turns the student's id into the
-- number the lock needs. 23514 is the error code for "a check failed"; the message is how
-- applications.ts tells it apart from the column checks above
create or replace function public.applications_at_most_200()
returns trigger language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('applications:' || new.student_id::text, 0));
  if (select count(*) from public.applications where student_id = new.student_id) >= 200 then
    raise exception 'The tracker is full' using errcode = '23514';
  end if;
  return new;
end;
$$;
drop trigger if exists applications_at_most_200 on public.applications;
create trigger applications_at_most_200 before insert on public.applications
  for each row execute function public.applications_at_most_200();
revoke execute on function public.applications_at_most_200() from public, anon, authenticated;
