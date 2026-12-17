// The employer portal's routes, under /api/employer (see app.ts). Every route here needs a login
// (authenticateToken) AND an employer account (requireRole('employer')), checked once for the whole
// router below. Hiding links on the website is never the protection: these checks are.
// Admins and students get 403 here: admins have their own routes (/api/admin, later), so no route in
// this file ever asks "is this an admin?" (one place decides each action: the team's decision C7).
//
//   GET /api/employer/company   your company profile and where your account stands
//                               -> { company, employer_status, employer_note }
//   PUT /api/employer/company   save your company profile  -> { company }
//                               body { company_name?, website, industry?, description?, company_size?,
//                                      headquarters?, contact_name?, business_email?, contact_phone? }
//
// company = { company_name, website, industry, description, company_size, headquarters,
//             contact_name, business_email, contact_phone, attested_at, updated_at, version }
// (every one null until it's filled in). version goes up by one every time the company profile
// (or the name) changes, counted by the database (employer-portal.sql step 2b): an admin's verify
// sends the version they read, so nobody verifies words they didn't see. It's read only: PUT never
// takes it. The listing routes below only read and update the signed-in owner’s listings.
//
// What each kind of employer account may do here (employer_status, decision D10):
//   awaiting, rejected   read and change the company profile (a rejected one fixes it, then asks
//                        again with POST /api/auth/employer-request)
//   verified             the same, except the name, website, About and headquarters an admin
//                        checked: changing those -> 409 "Ask us to change it" (an admin changes them)
//   suspended            read only: PUT -> 403
//
// Errors: 400 { error, field } names the box that's wrong, in plain words; 401 not logged in;
// 403 not an employer account, or a suspended one; 409 a box that's locked after verification.
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { supabase } from './db.js';
import { authenticateToken, requireRole } from './middleware.js';
import {
  LISTING_FIELDS, MOST_ACTIVE_JOBS_PER_EMPLOYER, MOST_COMPANY_LETTERS, MOST_JOBS_PER_EMPLOYER,
  MOST_WAITING_BEFORE_VERIFIED, REVIEWED_FIELDS, brokenText, changedFields, contactDetailsProblem,
  letters, listingReadyProblem, manyLines, oneLine, pickListingFields, readListingFields, today,
} from './listing-rules.js';
import { forgetOpenJobs } from './jobs.js';
import { readApplyPresses } from './apply-presses.js';
import { HOUR, limit } from './rate-limit.js';

const router = express.Router();

// every route in this file: logged in, and an employer account (401 / 403 otherwise).
// requireRole also tells us where the account stands (req.employerStatus)
router.use(authenticateToken, requireRole('employer'));


// ---------- the company profile ----------

// the employer_profiles columns we read and send back (backend/sql/employer-portal.sql steps 2 and
// 2b). employer_id and created_at stay out: the page doesn't need them
const COMPANY_COLUMNS = 'website, industry, description, company_size, headquarters, contact_name, business_email, contact_phone, attested_at, updated_at, version';
// what a company profile looks like when nothing has been saved yet
const EMPTY_COMPANY: Record<string, null> = Object.fromEntries(COMPANY_COLUMNS.split(', ').map((column) => [column, null]));

// the sizes the company size menu offers (the same list as the check in employer-portal.sql)
const COMPANY_SIZES = ['1-10', '11-50', '51-200', '201-500', '501-1000', '1001-5000', '5001+'];

// the longest each box may be (letters), the same as the checks in employer-portal.sql
const MOST_LETTERS = { website: 200, industry: 100, description: 2000, headquarters: 200, contact_name: 100, business_email: 254 };

// what each box is called on the Company profile page, for messages
const LABELS: Record<string, string> = {
  company_name: 'Company name', website: 'Website', industry: 'Industry', description: 'About', company_size: 'Company size',
  headquarters: 'Headquarters', contact_name: 'Contact name', business_email: 'Business email', contact_phone: 'Contact phone',
};

// the boxes students will see (on listings, "Posted by ..."), which can't hold an email address, a
// phone number or a link (findContactDetails in listing-rules.ts). The website has its own box,
// and contact name, business email and phone are only ever shown to ScoutSearch's admins
const SHOWN_TO_STUDENTS = ['industry', 'description', 'headquarters'];

// the boxes an admin checked when verifying: once verified, only an admin changes them (decision
// D12, and the security reviews: the About text and the headquarters are shown to students next to
// "Verified employer", so they have to stay what ScoutSearch checked)
const LOCKED_ONCE_VERIFIED = ['company_name', 'website', 'description', 'headquarters'];

type Problem = { problem: string; field: string };

// Website: "a page that shows your organization" (their own site, a Google Maps or Yelp page, a
// school department page...). Required, and only https: "bakery.com" gets https:// added; an
// http:// link is refused (its owner can't be checked the same way, and the browser warns).
// Like a listing's apply link, it can't have a user name in it (https://google.com@evil.example
// goes to evil.example), and it has to be a real web address (a dot in the name, not an IP number
// or "localhost"). Saved the standard way (url.href), so "HTTPS://Bakery.com" becomes "https://bakery.com/"
function readWebsite(value: unknown): { website: string } | Problem {
  const field = 'website';
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return { problem: 'Add a website: any page that shows your organization, like your own site or its Google Maps page', field };
  }
  if (typeof value !== 'string') return { problem: 'Website has to be a web address', field };
  if (brokenText(value)) return { problem: 'Website has a character we can\'t save. Try typing it again', field };
  const typed = value.trim();
  if (/[\s\p{C}]/u.test(typed)) return { problem: 'Website can\'t have spaces in it', field };
  // no "something://" in front: it's a bare address like bakery.com, so add https://
  const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`;
  let url: URL;
  try {
    url = new URL(full);
  } catch {
    return { problem: 'That doesn\'t look like a web address. Try one like https://bakery.com', field };
  }
  if (url.protocol !== 'https:') return { problem: 'Use a web address that starts with https://', field };
  const host = url.hostname;
  const isNumbers = /^[\d.]+$/.test(host) || host.startsWith('[');
  if (url.username || url.password || isNumbers || !/\.[a-z0-9-]{2,}$/i.test(host)) {
    return { problem: 'That doesn\'t look like a web address. Try one like https://bakery.com', field };
  }
  if (letters(url.href) > MOST_LETTERS.website) return { problem: `Website can be at most ${MOST_LETTERS.website} letters`, field };
  return { website: url.href };
}

// Reads the company profile out of a PUT body and checks each box.
// Gives back { companyName, fields } or { problem, field } (for a 400).
//   companyName: the cleaned name, or undefined if the body didn't send one (then it stays as it is)
//   fields: every box of the company profile (website, industry, description, company_size,
//           headquarters, contact_name, business_email, contact_phone). PUT replaces the whole
//           profile, so a box that's left out
//           or empty ("" or null) is saved empty (null). The website is required
// Anything else in the body (employer_id, attested_at, employer_status...) is ignored.
// Text is cleaned like a listing's (listing-rules.ts): invisible characters and the ones that flip
// text right-to-left are removed, and half an emoji (which Postgres can't store) is a 400
function readCompanyFields(body: unknown): { companyName: string | undefined; fields: Record<string, string | null> } | Problem {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { problem: 'Send the company profile as { website, ... }', field: 'website' };
  }
  const input = body as Record<string, unknown>;
  // Object.hasOwn: only the body's own fields, never something inherited like "constructor"
  const given = (key: string) => (Object.hasOwn(input, key) ? input[key] : undefined);
  const fields: Record<string, string | null> = {};

  // the name: optional here (it was set when they asked to become an employer), but never empty
  let companyName: string | undefined;
  const name = given('company_name');
  if (name !== undefined) {
    if (typeof name !== 'string') return { problem: 'Company name has to be text', field: 'company_name' };
    if (brokenText(name)) return { problem: 'Company name has a character we can\'t save. Try typing it again', field: 'company_name' };
    companyName = oneLine(name);
    if (companyName === '') return { problem: 'Company name can\'t be empty', field: 'company_name' };
    if (letters(companyName) > MOST_COMPANY_LETTERS) {
      return { problem: `Company name can be at most ${MOST_COMPANY_LETTERS} letters`, field: 'company_name' };
    }
  }

  const website = readWebsite(given('website'));
  if ('problem' in website) return website;
  fields.website = website.website;

  // the text boxes: one line each, except About (several lines, like a listing's description)
  for (const key of ['industry', 'description', 'headquarters', 'contact_name']) {
    const value = given(key);
    if (value === undefined || value === null) { fields[key] = null; continue; }
    if (typeof value !== 'string') return { problem: `${LABELS[key]} has to be text`, field: key };
    if (brokenText(value)) return { problem: `${LABELS[key]} has a character we can't save. Try typing it again`, field: key };
    const text = key === 'description' ? manyLines(value) : oneLine(value);
    const most = MOST_LETTERS[key as keyof typeof MOST_LETTERS];
    if (letters(text) > most) return { problem: `${LABELS[key]} can be at most ${most} letters`, field: key };
    if (SHOWN_TO_STUDENTS.includes(key)) {
      const contact = contactDetailsProblem(text, LABELS[key]!, 'the Website box');
      if (contact) return { problem: contact, field: key };
    }
    fields[key] = text === '' ? null : text;
  }

  // company size: one of the menu's choices, or empty
  const size = given('company_size');
  if (size === undefined || size === null || size === '') {
    fields.company_size = null;
  } else if (typeof size !== 'string' || !COMPANY_SIZES.includes(size)) {
    return { problem: `Company size has to be one of: ${COMPANY_SIZES.join(', ')}`, field: 'company_size' };
  } else {
    fields.company_size = size;
  }

  // business email: optional, shown only to ScoutSearch's admins (and labelled "not checked" there:
  // nothing proves the employer owns it; admins check the login email instead)
  const email = given('business_email');
  if (email === undefined || email === null || (typeof email === 'string' && email.trim() === '')) {
    fields.business_email = null;
  } else {
    if (typeof email !== 'string' || brokenText(email)) return { problem: 'Business email has to be an email address', field: 'business_email' };
    const text = oneLine(email);
    if (letters(text) > MOST_LETTERS.business_email) {
      return { problem: `Business email can be at most ${MOST_LETTERS.business_email} letters`, field: 'business_email' };
    }
    // the same shape as the check in employer-portal.sql: something@something.something, no spaces
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text)) {
      return { problem: 'That doesn\'t look like an email address. Try one like jobs@bakery.com', field: 'business_email' };
    }
    fields.business_email = text;
  }

  // contact phone: optional, shown only to ScoutSearch's admins. Digits, spaces and + ( ) . -
  // (the same as the check in employer-portal.sql), with at least 7 digits
  const phone = given('contact_phone');
  if (phone === undefined || phone === null || (typeof phone === 'string' && phone.trim() === '')) {
    fields.contact_phone = null;
  } else {
    const text = typeof phone === 'string' ? oneLine(phone) : '';
    if (!/^[0-9+(). -]{7,30}$/.test(text) || (text.match(/\d/g) ?? []).length < 7) {
      return { problem: 'Contact phone can only have numbers, spaces, and + ( ) . - (like 617-555-0134)', field: 'contact_phone' };
    }
    fields.contact_phone = text;
  }

  return { companyName, fields };
}

// what a company profile row looks like (COMPANY_COLUMNS: text, except version, a number)
type CompanyRow = Record<string, string | number | null>;
// the profile's own columns this file reads
type AccountRow = { company_name: string | null; employer_status: string | null; employer_note: string | null };

// reads the logged-in employer's company: the name and state on profiles, and the rest from
// employer_profiles (which has no row until something is saved there). 'error' = already answered
async function readCompany(res: express.Response, id: string) {
  const [account, details] = await Promise.all([
    supabase.from('profiles').select('company_name, employer_status, employer_note').eq('id', id).maybeSingle(),
    supabase.from('employer_profiles').select(COMPANY_COLUMNS).eq('employer_id', id).maybeSingle(),
  ]);
  const failed = account.error ?? details.error;
  if (failed || !account.data) {
    // (no profile row can't really happen: requireRole just read it)
    console.error('company profile lookup failed:', failed ?? 'no profile row');
    res.status(500).json({ error: 'Database error' });
    return 'error';
  }
  const row = account.data as AccountRow;
  return {
    account: row,
    company: { company_name: row.company_name, ...EMPTY_COMPANY, ...(details.data as CompanyRow | null) } as CompanyRow,
  };
}


// GET /api/employer/company: every employer account may read its own (a suspended one too)
router.get('/company', async (req, res) => {
  const found = await readCompany(res, req.user!.id);
  if (found === 'error') return;
  res.json({ company: found.company, employer_status: found.account.employer_status, employer_note: found.account.employer_note });
});


// PUT /api/employer/company: save the company profile (see the top of this file for who may)
router.put('/company', async (req, res) => {
  // a suspended account is read-only (decision D10)
  if (req.employerStatus === 'suspended') {
    return res.status(403).json({ error: 'This account is suspended, so its company profile can\'t be changed' });
  }

  const read = readCompanyFields(req.body);
  if ('problem' in read) {
    return res.status(400).json({ error: read.problem, field: read.field });
  }
  const me = req.user!.id;

  // what's saved now, to see what this changes
  const before = await readCompany(res, me);
  if (before === 'error') return;
  const newName = read.companyName ?? before.company.company_name;
  // (an employer made by hand in the SQL Editor might have no name yet: then it's required here)
  if (!newName) {
    return res.status(400).json({ error: 'Company name is required', field: 'company_name' });
  }
  const changes: Record<string, unknown> = { company_name: newName, ...read.fields };
  // the locked boxes this save would change (null and "" are both "empty")
  const changedLocked = LOCKED_ONCE_VERIFIED.filter((key) => (changes[key] ?? null) !== (before.company[key] ?? null));

  // once verified, the name, website, About and headquarters are what an admin checked: an admin
  // changes them
  if (before.account.employer_status === 'verified' && changedLocked.length > 0) {
    const field = changedLocked[0]!;
    return res.status(409).json({
      error: `${LABELS[field]} can't be changed after your organization is verified. Ask us to change it`,
      field,
    });
  }

  // the name lives on profiles. This update also checks, INSIDE the query, that the account is still
  // allowed to make this change right now (not suspended, and not verified if a locked box changes),
  // so an admin's decision a moment ago can't be undone by a form that was already open.
  // (Only the next step can still overlap with an admin's in the same instant: two separate saves.
  // An admin reads the profile before verifying, so that's a risk we accept)
  const allowed = changedLocked.length > 0 ? ['awaiting', 'rejected'] : ['awaiting', 'rejected', 'verified'];
  const { data: still, error: nameError } = await supabase
    .from('profiles')
    .update({ company_name: newName })
    .eq('id', me)
    .eq('role', 'employer')
    .in('employer_status', allowed)
    .select('company_name')
    .maybeSingle();
  if (nameError) {
    console.error('company name save failed:', nameError);
    return res.status(500).json({ error: 'Database error' });
  }
  if (!still) {
    return res.status(409).json({ error: 'Your account just changed. Reload the page to see where it stands' });
  }

  // the rest goes in employer_profiles: upsert makes the row the first time, and replaces these
  // boxes after that (attested_at, from the sign-up checkbox, isn't one of them, so it stays)
  const { data: saved, error } = await supabase
    .from('employer_profiles')
    .upsert({ employer_id: me, ...read.fields, updated_at: new Date().toISOString() }, { onConflict: 'employer_id' })
    .select(COMPANY_COLUMNS)
    .single();
  if (error) {
    console.error('company profile save failed:', error);
    // 23514: one of employer-portal.sql's checks refused it. readCompanyFields checks the same
    // things first, so this only happens if the two ever disagree
    if (error.code === '23514') return res.status(400).json({ error: 'Something in the company profile isn\'t allowed. Check each box', field: 'website' });
    return res.status(500).json({ error: 'Database error' });
  }

  // (no forgetOpenJobs() here: the open-jobs list in jobs.ts keeps only jobs columns, and the company
  // profile reaches students through its own uncached lookup. Emptying the list on every save would
  // let one employer account, saving over and over, make every student's Opportunities page reload
  // every open job: the security review of 2026-12-16)
  res.json({ company: { company_name: still.company_name, ...(saved as CompanyRow) } });
});


// ---------- the employer's listings ----------

type Listing = Record<string, unknown> & {
  id: string;
  status: string;
  version: number;
  deadline: string | null;
  approved_at: string | null;
};

const EMPLOYER_JOB_COLUMNS = [
  'id', 'organization', ...LISTING_FIELDS, 'status', 'version', 'approved_version', 'approved_copy',
  'submitted_at', 'edited_at', 'approved_at', 'posted_at', 'review_note', 'created_at',
].join(', ');
const LISTING_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ACTIVE = ['pending', 'open', 'paused'];
const NINETY_DAYS = 90 * 24 * HOUR;
const WRITE_CONFLICT = { error: 'This listing or account changed. Reload and try again.' };

function ownedListings(me: string) {
  return supabase.from('jobs').select(EMPLOYER_JOB_COLUMNS).eq('source', 'employer').eq('posted_by', me);
}

function showListing(row: Listing) {
  const { approved_copy: copy, ...job } = row;
  const changes = changedFields(row, copy);
  return {
    ...job,
    changed_fields: changes,
    review_state: row.status,
  };
}

function listingFailure(res: Response, error: { code?: string }, context: string) {
  // A simultaneous moderation action, owner write or database check can refuse an otherwise valid
  // request. The client can reload without seeing database internals.
  if (['23514', '55P03', '40P01'].includes(error.code ?? '')) {
    return res.status(409).json(WRITE_CONFLICT);
  }
  console.error(context, error);
  return res.status(500).json({ error: 'Database error' });
}

async function readOwnedListing(req: Request, res: Response): Promise<Listing | undefined> {
  const id = String(req.params.id);
  if (!LISTING_ID.test(id)) {
    res.status(404).json({ error: 'Listing not found' });
    return;
  }
  const { data, error } = await ownedListings(req.user!.id).eq('id', id).maybeSingle();
  if (error) {
    listingFailure(res, error, 'own listing lookup failed:');
    return;
  }
  if (!data) {
    res.status(404).json({ error: 'Listing not found' });
    return;
  }
  return data as unknown as Listing;
}

router.get('/apply-presses', readApplyPresses);

router.get('/jobs', async (req, res) => {
  const { data, error } = await ownedListings(req.user!.id).order('created_at', { ascending: false });
  if (error) return listingFailure(res, error, 'own listings lookup failed:');
  return res.json({
    jobs: (data as unknown as Listing[]).map(showListing),
    employer_status: req.employerStatus,
  });
});

router.get('/jobs/:id', async (req, res) => {
  const row = await readOwnedListing(req, res);
  if (row) res.json({ job: showListing(row) });
});

function mayWriteListing(req: Request, res: Response, next: NextFunction) {
  if (!['awaiting', 'verified'].includes(req.employerStatus ?? '')) {
    return res.status(403).json({ error: "Your employer account can't change listings right now." });
  }
  if (!limit(`listing-write:${req.user!.id}`, 60, HOUR)) {
    return res.status(429).json({ error: 'Too many listing changes. Try again in an hour.' });
  }
  next();
}

async function checkListingCap(req: Request, res: Response, addingDraft: boolean) {
  const me = req.user!.id;
  let query = supabase.from('jobs').select('id', { count: 'exact', head: true })
    .eq('source', 'employer').eq('posted_by', me);
  let max = MOST_JOBS_PER_EMPLOYER;
  let message = `You have reached the ${max}-listing limit.`;
  if (!addingDraft && req.employerStatus === 'awaiting') {
    max = MOST_WAITING_BEFORE_VERIFIED;
    query = query.eq('status', 'pending');
    message = `You already have ${max} of ${max} listings waiting for review. You can still save drafts.`;
  } else if (!addingDraft) {
    max = MOST_ACTIVE_JOBS_PER_EMPLOYER;
    query = query.in('status', ACTIVE);
    message = `You have reached the ${max} active listing limit. Close a listing and try again.`;
  }
  const { count, error } = await query;
  if (error) {
    listingFailure(res, error, 'listing count lookup failed:');
    return false;
  }
  if ((count ?? 0) >= max) {
    res.status(409).json({ error: message });
    return false;
  }
  return true;
}

async function saveDraft(req: Request, res: Response, fields: Record<string, unknown>) {
  if (!(await checkListingCap(req, res, true))) return;
  const me = req.user!.id;
  const { data: owner, error: ownerError } = await supabase.from('profiles')
    .select('company_name, employer_status').eq('id', me).eq('role', 'employer').maybeSingle();
  if (ownerError) return listingFailure(res, ownerError, 'listing company lookup failed:');
  if (!owner || !['verified', 'awaiting'].includes(owner.employer_status)) {
    return res.status(409).json(WRITE_CONFLICT);
  }
  if (!owner.company_name) return res.status(409).json({ error: 'Add your company name before saving a listing.' });
  const { data, error } = await supabase.from('jobs').insert({
    ...fields,
    organization: owner.company_name,
    source: 'employer',
    posted_by: me,
    status: 'draft',
    external_id: null,
  }).select(EMPLOYER_JOB_COLUMNS).single();
  if (error) return listingFailure(res, error, 'draft save failed:');
  return res.status(201).json({ job: showListing(data as unknown as Listing) });
}

router.post('/jobs', mayWriteListing, (req, res) => {
  const checked = readListingFields(req.body, null);
  if ('problem' in checked) return res.status(400).json({ error: checked.problem, field: checked.field });
  return saveDraft(req, res, checked.fields);
});

router.post('/jobs/:id/copy', mayWriteListing, async (req, res) => {
  const row = await readOwnedListing(req, res);
  if (row) return saveDraft(req, res, { ...pickListingFields(row), deadline: null });
});

// The compare-and-save includes the fields that don't increment version. This makes a concurrent
// status or deadline change visible instead of overwriting it with an answer based on stale data.
async function updateListing(req: Request, res: Response, row: Listing, fields: Record<string, unknown>) {
  let query = supabase.from('jobs').update(fields)
    .eq('id', row.id).eq('posted_by', req.user!.id).eq('source', 'employer')
    .eq('version', row.version).eq('status', row.status);
  query = row.deadline == null ? query.is('deadline', null) : query.eq('deadline', row.deadline);
  const { data, error } = await query.select(EMPLOYER_JOB_COLUMNS).maybeSingle();
  if (error) return listingFailure(res, error, 'listing update failed:');
  if (!data) return res.status(409).json(WRITE_CONFLICT);
  // the open-jobs list in jobs.ts holds open listings only, so it only needs emptying when this
  // listing was open or just opened (resume, reopen). A draft's edits never touch it
  if (row.status === 'open' || fields.status === 'open') forgetOpenJobs();
  return res.json({ job: showListing(data as unknown as Listing), sent_for_review: fields.status === 'pending' });
}

router.patch('/jobs/:id', mayWriteListing, async (req, res) => {
  const row = await readOwnedListing(req, res);
  if (!row) return;
  if (row.status === 'closed') return res.status(409).json({ error: 'Reopen this listing or post it again to edit it.' });
  if (req.body?.version !== undefined && req.body.version !== row.version) return res.status(409).json(WRITE_CONFLICT);
  const checked = readListingFields(req.body, row);
  if ('problem' in checked) return res.status(400).json({ error: checked.problem, field: checked.field });
  const changed = changedFields({ ...row, ...checked.fields }, row);
  const deadlineChanged = Object.hasOwn(checked.fields, 'deadline') && checked.fields.deadline !== row.deadline;
  if (!changed.length && !deadlineChanged) return res.json({ job: showListing(row), sent_for_review: false });
  const needsReview = changed.some((field) => REVIEWED_FIELDS.includes(field)) && ['open', 'paused'].includes(row.status);
  const fields = { ...checked.fields };
  if (needsReview) fields.status = 'pending';
  if (needsReview || row.status === 'pending') fields.submitted_at = new Date().toISOString();
  return updateListing(req, res, row, fields);
});

router.post('/jobs/:id/submit', mayWriteListing, async (req, res) => {
  const row = await readOwnedListing(req, res);
  if (!row) return;
  if (!['draft', 'rejected'].includes(row.status)) return res.status(409).json({ error: "This listing can't be submitted from its current status." });
  if (req.body?.version !== undefined && req.body.version !== row.version) return res.status(409).json(WRITE_CONFLICT);
  const problem = listingReadyProblem(row);
  if (problem) return res.status(400).json({ error: problem.problem, field: problem.field });
  if (!(await checkListingCap(req, res, false))) return;
  return updateListing(req, res, row, { status: 'pending', submitted_at: new Date().toISOString() });
});

const STATUS_ACTIONS: Record<string, { from: string[]; unchanged?: string; to: string }> = {
  pause: { from: ['open'], unchanged: 'paused', to: 'paused' },
  close: { from: ['open', 'paused'], unchanged: 'closed', to: 'closed' },
  resume: { from: ['paused'], to: 'open' },
  reopen: { from: ['closed'], to: 'open' },
};
for (const [action, rule] of Object.entries(STATUS_ACTIONS)) {
  router.post(`/jobs/:id/${action}`, mayWriteListing, async (req, res) => {
    if (req.employerStatus !== 'verified') return res.status(403).json({ error: 'Your company must be verified first.' });
    const row = await readOwnedListing(req, res);
    if (!row) return;
    if (row.status === rule.unchanged) return res.json({ job: showListing(row), sent_for_review: false });
    if (!rule.from.includes(row.status)) return res.status(409).json({ error: "This action isn't available for the listing's current status." });
    if (rule.to !== 'open') return updateListing(req, res, row, { status: rule.to });
    if (row.deadline && row.deadline < today()) {
      return res.status(400).json({ error: 'The deadline has passed. Post a new draft with an updated deadline.', field: 'deadline' });
    }
    if (row.status === 'closed' && !(await checkListingCap(req, res, false))) return;
    const approved = row.approved_at && Date.parse(row.approved_at) >= Date.now() - NINETY_DAYS
      && row.approved_version === row.version;
    const fields = approved ? { status: 'open' } : { status: 'pending', submitted_at: new Date().toISOString() };
    return updateListing(req, res, row, fields);
  });
}

router.delete('/jobs/:id', mayWriteListing, async (req, res) => {
  const row = await readOwnedListing(req, res);
  if (!row) return;
  if (row.approved_at || !['draft', 'pending', 'rejected'].includes(row.status)) {
    return res.status(409).json({ error: 'Close this listing instead. Only listings that have never been approved can be deleted.' });
  }
  const { data, error } = await supabase.from('jobs').delete()
    .eq('id', row.id).eq('posted_by', req.user!.id).eq('source', 'employer')
    .eq('version', row.version).eq('status', row.status).is('approved_at', null)
    .select('id').maybeSingle();
  if (error) return listingFailure(res, error, 'draft delete failed:');
  if (!data) return res.status(409).json(WRITE_CONFLICT);
  // (only a listing that was never approved can be deleted, so it was never in jobs.ts's open-jobs
  // list: nothing to forget there)
  return res.status(204).end();
});

export default router;
