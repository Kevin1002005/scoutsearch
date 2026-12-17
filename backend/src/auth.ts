// Routes about your own account, under /api/auth (see app.ts). Every route here needs you to be
// logged in: the frontend sends your Supabase token as  Authorization: Bearer <token>.
//   GET /api/auth/me    who you are -> { id, email, username, display_name, avatar_url,
//                                        role, company_name, employer_verified,
//                                        employer_status, employer_note, employer_requested_at,
//                                        verified_at }
//                       the first time you call it, it makes your row in the profiles table
//   POST /api/auth/employer-request   body { company_name, agree: true }   (plans.md Task JB4)
//                       turns a student account into an employer account that waits for an
//                       admin to check the organization -> { profile } (the same shape as /me)
//
// (plans.md Task S5 deleted the old /auth/signup and /auth/login routes, along with bcrypt and
// jsonwebtoken. Supabase handles signing up and logging in now: Google, or email and password.)
//
// Changed 2026-12-05 for the employer portal (Kevin OK'd changing this file; the team's decisions
// D10 and D11): /me also says where an employer account stands, and employer-request has new rules
// (the checkbox, high school accounts, asking again). Marked "employer portal" below.
import express from 'express';
import { supabase } from './db.js';
import { authenticateToken, type EmployerStatus, type TokenPayload } from './middleware.js';
// the same text cleaning and name limit as the company profile (employer.ts)
import { MOST_COMPANY_LETTERS, letters, oneLine } from './listing-rules.js';

const router = express.Router();

// every route in this file: log in first (authenticateToken answers 401 if you aren't)
router.use(authenticateToken);

// the profile columns we read. role, company_name and employer_verified come from
// backend/sql/roles.sql: the frontend needs the role to know which buttons to show
// (the backend still checks the role itself on every route, with requireRole).
// employer portal: the employer_* columns come from backend/sql/employer-portal.sql (step 1)
// (one piece of text, not two joined with +: supabase-js reads the column names out of it to
// work out the row's type, and it can't do that with text built in code)
const PROFILE_COLUMNS = 'id, email, username, display_name, avatar_url, role, company_name, employer_verified, employer_status, employer_note, employer_requested_at, employer_reviewed_at';

// what a row from PROFILE_COLUMNS looks like
type ProfileRow = {
  id: string;
  email: string | null;
  username: string | null;
  display_name: string | null;
  avatar_url: string | null;
  role: 'student' | 'employer' | 'admin';
  company_name: string | null;
  employer_verified: boolean;
  // employer portal: where an employer account stands (null for students and admins), and the
  // admin's reason when it's rejected or suspended (shown to the employer)
  employer_status: EmployerStatus | null;
  employer_note: string | null;
  employer_requested_at: string | null;
  employer_reviewed_at: string | null;
};

// what we send back (GET /me, and employer-request's { profile }): the row, with
// employer_requested_at (when they asked to be an employer: the waiting banner says "since {date}"),
// but without employer_reviewed_at. That one only feeds verified_at: when an admin verified this
// employer, or null if they aren't verified (for "You're verified" on the employer's pages). The
// review date of a rejection or suspension stays out: the page doesn't need it
export type Profile = Omit<ProfileRow, 'employer_reviewed_at'> & { verified_at: string | null };
function profileFor(row: ProfileRow): Profile {
  const { employer_reviewed_at: reviewedAt, ...shown } = row;
  return { ...shown, verified_at: row.employer_status === 'verified' ? reviewedAt : null };
}

// the answers findOrCreateProfile can give
type ProfileResult =
  | { profile: ProfileRow }
  | { problem: 'gone' }       // the login doesn't exist anymore (see the 23503 note below)
  | { problem: 'database' };  // something went wrong talking to Supabase

// S4c and S4d: finds your profile, or makes it if this is your first visit.
// it's its own function (not inside the route) so other routes in this file can use it too.
async function findOrCreateProfile(user: TokenPayload): Promise<ProfileResult> {
  // .maybeSingle() gives null (not an error) when there's no row yet
  const { data: found, error: findError } = await supabase
    .from('profiles')
    .select(PROFILE_COLUMNS)
    .eq('id', user.id)
    .maybeSingle();

  if (findError) {
    // the real reason goes to our terminal, the client only sees a generic message
    console.error('profile lookup failed:', findError);
    return { problem: 'database' };
  }
  if (found) return { profile: found as ProfileRow };

  // first visit: make the row. we only fill in id and email. everything else starts empty,
  // and the defaults in roles.sql make you a 'student' who isn't a verified employer.
  // .select().single() gives us back the new row, so we can send it to the frontend
  const { data: made, error: insertError } = await supabase
    .from('profiles')
    .insert({ id: user.id, email: user.email })
    .select(PROFILE_COLUMNS)
    .single();

  if (!insertError) return { profile: made as ProfileRow };

  // S4d: 23505 = "unique violation": the row is already there. that happens when two first
  // visits arrive at the same moment (e.g. two tabs): both looked, both saw no row, and the
  // other one inserted first. that's not really an error, so look the row up again
  if (insertError.code === '23505') {
    const { data: again, error: againError } = await supabase
      .from('profiles')
      .select(PROFILE_COLUMNS)
      .eq('id', user.id)
      .maybeSingle();

    if (againError || !again) {
      console.error('profile lookup after a duplicate insert failed:', againError);
      return { problem: 'database' };
    }
    return { profile: again as ProfileRow };
  }

  // 23503 = "foreign key violation": profiles.id has to match a user in auth.users, and this
  // one isn't there anymore. that happens when an account was just deleted but its token
  // hasn't expired yet. the right answer is "log in again", not "server error"
  if (insertError.code === '23503') {
    return { problem: 'gone' };
  }

  console.error('profile insert failed:', insertError);
  return { problem: 'database' };
}


// S4b: GET /api/auth/me
router.get('/me', async (req, res) => {
  // req.user is always there on this route: router.use(authenticateToken) above set it
  const result = await findOrCreateProfile(req.user!);

  if ('problem' in result) {
    if (result.problem === 'gone') {
      return res.status(401).json({ error: 'Not logged in' });
    }
    return res.status(500).json({ error: 'Database error' });
  }

  // the profile itself, not wrapped in { profile }: that's the shape in the shared contract.
  // (employer portal: profileFor adds verified_at, and leaves out employer_reviewed_at)
  res.json(profileFor(result.profile));
});


/// JB4: the longest company name we accept (letters, not bytes) is MOST_COMPANY_LETTERS in
// listing-rules.ts (still 100): the company profile (employer.ts) uses the same limit.

// employer portal: how long someone waits before asking again (decision D10: at most once a day),
// so an account an admin turned down can't fill the review queue
const ASK_AGAIN_AFTER_MS = 24 * 60 * 60 * 1000;

// what each kind of employer account is told when it can't ask (only 'rejected' may ask again)
const CANT_ASK: Record<string, string> = {
  awaiting: 'Your request is already waiting for review',
  verified: 'Your organization is already verified',
  suspended: 'This account is suspended, so it can\'t ask again',
};

// JB4a: POST /api/auth/employer-request  body { company_name, agree: true }
// someone says "I'm hiring for this organization". Their account becomes an employer account
// right away, with employer_status 'awaiting': nothing they post can reach students until an admin
// checks the organization AND approves each listing (backend/sql/employer-portal.sql). That's
// why almost anyone can ask: a fake company can't reach students without an admin's OK.
// employer portal (decisions D10, D11), who may ask:
//   - a student, unless their student profile says high school (many are minors, and an employer
//     account is for adults posting for an organization). College or no answer yet is fine
//   - an employer an admin turned down ('rejected'), to fix things and ask again. It goes back to
//     'awaiting' (and the admin's old reason is cleared)
//   - never an admin, or an employer who's waiting, verified, or suspended
//   - at most once a day (employer_requested_at)
// agree must be exactly true: the box that says "I'm 18 or older, I'm allowed to post for this
// organization, and I'll follow these rules" (when they ticked it is kept in employer_profiles).
// Anything else in the body (role, employer_status, employer_verified...) is ignored: we only
// ever write the fields below
router.post('/employer-request', async (req, res) => {
  const name = req.body?.company_name;
  if (typeof name !== 'string') {
    return res.status(400).json({ error: 'Company name is required', field: 'company_name' });
  }
  // half of an emoji on its own (a "lone surrogate") can't be stored by Postgres: say so,
  // instead of letting the database fail with a 500
  if (!name.isWellFormed()) {
    return res.status(400).json({ error: 'The company name has a character we can\'t save. Try typing it again', field: 'company_name' });
  }

  // tidy it up the way it'll be shown on job listings (oneLine in listing-rules.ts, the same rule
  // this route always used, now shared with the company profile):
  // normalize('NFC') joins an accent typed separately onto its letter, invisible characters
  // ("default ignorable" in Unicode: zero-width spaces, the ones that flip text right-to-left,
  // fillers..., which could make a name look like another company's) are removed, except the
  // zero-width joiner and non-joiner (emoji and some languages need them), control characters
  // (like a tab) become spaces, and runs of spaces become one. A name that's only those two
  // joiners looks empty on screen, so it comes back as '' (empty)
  const companyName = oneLine(name);
  if (companyName === '') {
    return res.status(400).json({ error: 'Company name is required', field: 'company_name' });
  }
  // letters() counts letters (an emoji is one letter here, but two in .length)
  if (letters(companyName) > MOST_COMPANY_LETTERS) {
    return res.status(400).json({ error: `Company name can be at most ${MOST_COMPANY_LETTERS} letters`, field: 'company_name' });
  }
  // employer portal: the required checkbox. "=== true", so "true" (text) or 1 don't count
  if (req.body?.agree !== true) {
    return res.status(400).json({
      error: 'Tick the box to say you\'re 18 or older, you\'re allowed to post for this organization, and you\'ll follow the rules',
      field: 'agree',
    });
  }

  // someone might ask before GET /api/auth/me ever made their profile (e.g. the frontend sends
  // this right after the Google redirect), so make sure the row exists first
  const found = await findOrCreateProfile(req.user!);
  if ('problem' in found) {
    if (found.problem === 'gone') {
      return res.status(401).json({ error: 'Not logged in' });
    }
    return res.status(500).json({ error: 'Database error' });
  }
  const me = found.profile;

  // employer portal: who may ask (see above). These looks give each person a clear message; the
  // update below checks the same thing again INSIDE the query, so two requests at once (or an
  // admin changing the account in between) can't slip past
  if (me.role === 'admin') {
    return res.status(409).json({ error: 'Admin accounts can\'t become employer accounts' });
  }
  if (me.role === 'employer' && me.employer_status !== 'rejected') {
    return res.status(409).json({ error: CANT_ASK[me.employer_status ?? 'awaiting'] ?? CANT_ASK.awaiting });
  }
  if (me.role === 'student') {
    // where they are in school: the welcome guide's first question (student_profiles.data.level)
    const { data: studentProfile, error: studentError } = await supabase
      .from('student_profiles')
      .select('data')
      .eq('student_id', me.id)
      .maybeSingle();
    if (studentError) {
      console.error('employer request: student profile lookup failed:', studentError);
      return res.status(500).json({ error: 'Database error' });
    }
    if ((studentProfile?.data as { level?: unknown } | null)?.level === 'high-school') {
      return res.status(409).json({
        error: 'High school accounts can\'t become employer accounts. To post for an organization, an adult there can sign up with their own email and choose Employer',
      });
    }
  }
  // at most once a day. (429 = "too many requests": try again later)
  if (me.employer_requested_at && Date.now() - Date.parse(me.employer_requested_at) < ASK_AGAIN_AFTER_MS) {
    return res.status(429).json({ error: 'You can ask once a day. Please try again tomorrow' });
  }

  // a suspended employer who deleted their account and logged in again with the same Google account
  // starts over as a student, so the checks above can't see the suspension. The admins' log can:
  // every decision about an employer keeps the email the account logged in with
  // (admin_actions.employer_email, employer-portal.sql step 10). If the latest decision for this
  // email is a suspension, it still stands (the security review of 2026-12-16; the Data Policy
  // promises "an organization we stopped for breaking our rules can't simply sign up again").
  // Both spellings of the email are looked up, as saved and in lowercase
  if (me.email) {
    const { data: lastDecision, error: decisionError } = await supabase
      .from('admin_actions')
      .select('action')
      .in('employer_email', [...new Set([me.email, me.email.toLowerCase()])])
      .like('action', 'employer-%')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (decisionError) {
      console.error('employer request: admin log lookup failed:', decisionError);
      return res.status(500).json({ error: 'Database error' });
    }
    if (lastDecision?.action === 'employer-suspended') {
      return res.status(409).json({ error: CANT_ASK.suspended });
    }
  }

  // when they ticked the box, kept with their company profile (employer_profiles, one row per
  // employer: upsert makes it, or changes only attested_at if it's already there). Saved first:
  // the box was ticked even if the change below finds the account changed in between
  const askedAt = new Date().toISOString();
  const { error: attestError } = await supabase
    .from('employer_profiles')
    .upsert({ employer_id: me.id, attested_at: askedAt }, { onConflict: 'employer_id' });
  if (attestError) {
    console.error('employer request: saving the checkbox failed:', attestError);
    return res.status(500).json({ error: 'Database error' });
  }

  // the who-may-ask check is INSIDE the update (.eq on role, and on employer_status for an
  // employer), not only the look above, so it can't be fooled by two requests at once.
  // We only ever write 'employer' and 'awaiting' here: no request can make anyone an admin, or
  // verify anyone. (employer_verified isn't written: the database keeps it in step with
  // employer_status, employer-portal.sql step 1)
  let update = supabase
    .from('profiles')
    .update({ role: 'employer', company_name: companyName, employer_status: 'awaiting', employer_requested_at: askedAt, employer_note: null })
    .eq('id', me.id)
    .eq('role', me.role);
  if (me.role === 'employer') update = update.eq('employer_status', 'rejected');
  const { data: updated, error } = await update.select(PROFILE_COLUMNS).maybeSingle();

  if (error) {
    console.error('employer request failed:', error);
    return res.status(500).json({ error: 'Database error' });
  }

  // no row changed: the account changed between our look and the update (another tab asked
  // at the same moment, or an admin changed it)
  if (!updated) {
    return res.status(409).json({ error: 'Your account just changed. Reload the page to see where it stands' });
  }

  res.json({ profile: profileFor(updated as ProfileRow) });
});

export default router;
