// Tests for the employer portal's first step (2026-12-05, package P1):
//   - GET /api/auth/me's new fields: employer_status, employer_note, employer_requested_at, verified_at
//   - POST /api/auth/employer-request's rules (the checkbox, high school accounts, asking again)
//   - the company profile: GET and PUT /api/employer/company (employer.ts)
//   - Download my data and Delete my account for employers (account.ts)
// They run the real routes against the FAKE Supabase (fake-supabase.ts), so nothing here touches
// the team's real database or the internet. (Older account and job tests: routes.test.ts)
// run them:   cd backend  &&  npm test
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { startFakeSupabase, resetFake, newUser, addProfile, addRow, tables, brokenTables, afterNextRead, registerRpc } from './fake-supabase.js';
import { forgetLimits } from './rate-limit.js';

// the fake has to be running BEFORE the routes are loaded: db.ts makes the Supabase client
// as soon as it's imported, using SUPABASE_URL
const fake = await startFakeSupabase();
process.env.SUPABASE_URL = fake.url;
process.env.SUPABASE_SECRET_KEY = 'not-a-real-key';
process.env.JOBS_CACHE_SECONDS = '0';
const { default: authRouter } = await import('./auth.js');
const { default: employerRouter } = await import('./employer.js');
const { default: accountRouter } = await import('./account.js');

// a small app with the same mount paths as app.ts
const app = express();
app.use(express.json());
app.use('/api/auth', authRouter);
app.use('/api/employer', employerRouter);
app.use('/api/account', accountRouter);
const { default: applyPressesRouter, bostonWeek } = await import('./apply-presses.js');
app.use('/api/apply-presses', applyPressesRouter);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// the routes print the real reason for a failure with console.error (on purpose): keep the output clean
const realConsoleError = console.error;
before(() => { console.error = () => {}; });
after(async () => {
  console.error = realConsoleError;
  server.close();
  await fake.stop();
});
beforeEach(() => { resetFake(); forgetLimits(); });

// one request to our app. Gives back the status and the parsed answer
async function call(method: string, path: string, options: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + path, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await res.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* not JSON: keep the text */ }
  return { status: res.status, body: body as any };
}

const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

// people with each kind of account (their profiles already made)
function student(level?: 'high-school' | 'college') {
  const user = newUser('student@example.com');
  addProfile(user.id, { email: user.email });
  // the welcome guide's first question, if they've answered it
  if (level) addRow('student_profiles', { student_id: user.id, data: { level }, onboarded_at: null, updated_at: ago(0) });
  return user;
}
function employer(status: 'awaiting' | 'verified' | 'rejected' | 'suspended', fields: Record<string, unknown> = {}) {
  const user = newUser('boss@example.com');
  addProfile(user.id, {
    email: user.email, role: 'employer', company_name: 'Acme Bakery', employer_status: status,
    employer_requested_at: ago(48 * HOUR), ...fields,
  });
  return user;
}
function admin() {
  const user = newUser('admin@example.com');
  addProfile(user.id, { email: user.email, role: 'admin' });
  return user;
}
const profileOf = (id: string) => tables.profiles!.find((p) => p.id === id)!;
const companyOf = (id: string) => tables.employer_profiles!.find((p) => p.employer_id === id);
const ask = (token: string, body: unknown = { company_name: 'Acme Bakery', agree: true }) =>
  call('POST', '/api/auth/employer-request', { token, body });

// a full company profile, the way the Company profile page sends it
const goodCompany = {
  company_name: 'Acme Bakery', website: 'bakery.example', industry: 'Food and drink',
  description: 'A family bakery in Worcester.\nWe hire students every summer.', company_size: '1-10',
  headquarters: 'Worcester, MA', contact_name: 'Pat Baker', business_email: 'jobs@bakery.example', contact_phone: '(508) 555-0134',
};


// ---------- GET /api/auth/me: where an employer account stands ----------

test('me: says an employer\'s state, the admin\'s note, and when they were verified', async () => {
  const verifiedAt = ago(3 * HOUR);
  const verified = employer('verified', { employer_reviewed_at: verifiedAt });
  const answer = await call('GET', '/api/auth/me', { token: verified.token });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.employer_status, 'verified');
  assert.equal(answer.body.employer_verified, true);
  assert.equal(answer.body.verified_at, verifiedAt);
  assert.equal(answer.body.employer_note, null);
  // when they asked is sent (the waiting banner says "since {date}"); the review date isn't
  // (it's only what verified_at is made from)
  assert.equal(answer.body.employer_requested_at, profileOf(verified.id).employer_requested_at);
  assert.equal('employer_reviewed_at' in answer.body, false);

  // a rejected one sees the reason; verified_at is only for verified accounts
  const rejected = employer('rejected', { employer_note: 'We couldn\'t find your bakery online', employer_reviewed_at: verifiedAt });
  const turnedDown = await call('GET', '/api/auth/me', { token: rejected.token });
  assert.equal(turnedDown.body.employer_status, 'rejected');
  assert.equal(turnedDown.body.employer_note, 'We couldn\'t find your bakery online');
  assert.equal(turnedDown.body.verified_at, null);
  assert.equal(turnedDown.body.employer_verified, false);
  assert.equal('employer_reviewed_at' in turnedDown.body, false);

  // an account still waiting gets the date it asked
  const waiting = employer('awaiting');
  const stillWaiting = await call('GET', '/api/auth/me', { token: waiting.token });
  assert.equal(stillWaiting.body.employer_requested_at, profileOf(waiting.id).employer_requested_at);
  assert.ok(stillWaiting.body.employer_requested_at);

  // students and admins have no state
  for (const user of [student(), admin()]) {
    const answer = await call('GET', '/api/auth/me', { token: user.token });
    assert.equal(answer.body.employer_status, null);
    assert.equal(answer.body.verified_at, null);
  }
});


// ---------- POST /api/auth/employer-request: who may ask ----------

test('employer request: the checkbox (agree) must be exactly true', async () => {
  const user = student();
  for (const body of [{ company_name: 'Acme' }, { company_name: 'Acme', agree: false }, { company_name: 'Acme', agree: 'true' }, { company_name: 'Acme', agree: 1 }]) {
    const answer = await ask(user.token, body);
    assert.equal(answer.status, 400, JSON.stringify(body));
    assert.equal(answer.body.field, 'agree');
  }
  assert.equal(profileOf(user.id).role, 'student');
  assert.equal(tables.employer_profiles!.length, 0);
});

test('employer request: a high school account can\'t become an employer; college, or no answer yet, can', async () => {
  const minor = student('high-school');
  const refused = await ask(minor.token);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /high school/i);
  assert.equal(profileOf(minor.id).role, 'student');
  assert.equal(companyOf(minor.id), undefined);

  for (const user of [student('college'), student()]) {
    const answer = await ask(user.token);
    assert.equal(answer.status, 200);
    assert.equal(answer.body.profile.role, 'employer');
    assert.equal(answer.body.profile.employer_status, 'awaiting');
  }
});

test('employer request: when they ticked the box is kept with the company profile', async () => {
  const user = student('college');
  const before = Date.now();
  assert.equal((await ask(user.token)).status, 200);
  const row = companyOf(user.id)!;
  assert.ok(row, 'an employer_profiles row was made');
  assert.ok(Date.parse(row.attested_at as string) >= before - 1000);
  assert.ok(profileOf(user.id).employer_requested_at);
});

test('employer request: a rejected employer may ask again (back to awaiting, the old reason cleared, their profile kept)', async () => {
  const user = employer('rejected', { employer_note: 'Add a website we can check', employer_requested_at: ago(25 * HOUR) });
  addRow('employer_profiles', { employer_id: user.id, website: 'https://bakery.example/', attested_at: ago(25 * HOUR) });

  const answer = await ask(user.token, { company_name: 'Acme Bakery LLC', agree: true });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.profile.employer_status, 'awaiting');
  assert.equal(answer.body.profile.employer_note, null);
  assert.equal(answer.body.profile.company_name, 'Acme Bakery LLC');
  // the company profile they filled in stays; only the checkbox time is new
  const company = companyOf(user.id)!;
  assert.equal(company.website, 'https://bakery.example/');
  assert.ok(Date.parse(company.attested_at as string) > Date.now() - HOUR);
});

test('employer request: at most once a day', async () => {
  const user = employer('rejected', { employer_note: 'Add a website', employer_requested_at: ago(2 * HOUR) });
  const answer = await ask(user.token);
  assert.equal(answer.status, 429);
  assert.equal(profileOf(user.id).employer_status, 'rejected');
  assert.equal(profileOf(user.id).employer_note, 'Add a website');

  // the same for a student account that asked before (an admin made it a student again by hand)
  const again = student('college');
  profileOf(again.id).employer_requested_at = ago(HOUR);
  assert.equal((await ask(again.token)).status, 429);
  assert.equal(profileOf(again.id).role, 'student');
});

test('employer request: waiting, verified, and suspended employers, and admins, never change', async () => {
  for (const status of ['awaiting', 'verified', 'suspended'] as const) {
    const user = employer(status, { employer_note: status === 'suspended' ? 'Scam reports' : null });
    // even with the extra fields a sneaky request might send
    const answer = await ask(user.token, { company_name: 'New Name', agree: true, employer_status: 'verified', employer_verified: true, role: 'admin' });
    assert.equal(answer.status, 409, status);
    const row = profileOf(user.id);
    assert.equal(row.employer_status, status);
    assert.equal(row.company_name, 'Acme Bakery');
    assert.equal(row.role, 'employer');
    assert.equal(companyOf(user.id), undefined, 'the checkbox time isn\'t saved either');
  }
  const staff = admin();
  assert.equal((await ask(staff.token)).status, 409);
  assert.equal(profileOf(staff.id).role, 'admin');
});

test('employer request: a suspended employer who deleted the account and came back with the same email can\'t ask again', async () => {
  // the admins' log from the old account (employer_id was emptied when that account was deleted)
  addRow('admin_actions', { action: 'employer-awaiting', employer_id: null, employer_email: 'Boss@Example.com', created_at: ago(30 * 24 * HOUR) });
  addRow('admin_actions', { action: 'employer-suspended', employer_id: null, employer_email: 'boss@example.com', created_at: ago(10 * 24 * HOUR) });
  const returning = newUser('boss@example.com');
  addProfile(returning.id, { email: returning.email });
  const answer = await ask(returning.token);
  assert.equal(answer.status, 409);
  assert.match(answer.body.error, /suspended/);
  assert.equal(profileOf(returning.id).role, 'student');
  assert.equal(companyOf(returning.id), undefined, 'the checkbox time isn\'t saved either');

  // someone else's email isn't affected
  assert.equal((await ask(student('college').token)).status, 200);

  // and a later decision (an admin lifted it) wins over the older suspension
  resetFake();
  addRow('admin_actions', { action: 'employer-suspended', employer_email: 'boss@example.com', created_at: ago(10 * 24 * HOUR) });
  addRow('admin_actions', { action: 'employer-verified', employer_email: 'boss@example.com', created_at: ago(24 * HOUR) });
  const lifted = newUser('boss@example.com');
  addProfile(lifted.id, { email: lifted.email });
  assert.equal((await ask(lifted.token)).status, 200);
});

test('employer request: two at the same moment change the account once', async () => {
  const user = student('college');
  const answers = await Promise.all([ask(user.token), ask(user.token)]);
  assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
  assert.equal(profileOf(user.id).employer_status, 'awaiting');
});


// ---------- /api/employer: who can use it ----------

test('/api/employer: guests get 401; students and admins get 403', async () => {
  for (const [method, body] of [['GET', undefined], ['PUT', goodCompany]] as const) {
    assert.equal((await call(method, '/api/employer/company', { body })).status, 401);
    for (const user of [student('college'), admin()]) {
      assert.equal((await call(method, '/api/employer/company', { token: user.token, body })).status, 403);
    }
  }
  assert.equal(tables.employer_profiles!.length, 0);
});


// ---------- GET /api/employer/company ----------

test('company: every kind of employer account can read its own, with its state and the admin\'s note', async () => {
  // awaiting, with nothing saved yet: every box empty except the name
  const waiting = employer('awaiting');
  const empty = await call('GET', '/api/employer/company', { token: waiting.token });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, {
    company: {
      company_name: 'Acme Bakery', website: null, industry: null, description: null, company_size: null, headquarters: null,
      contact_name: null, business_email: null, contact_phone: null, attested_at: null, updated_at: null, version: null,
    },
    employer_status: 'awaiting', employer_note: null,
  });

  for (const status of ['verified', 'rejected', 'suspended'] as const) {
    const user = employer(status, { employer_note: status === 'verified' ? null : `Note for ${status}` });
    addRow('employer_profiles', { employer_id: user.id, website: 'https://bakery.example/', headquarters: 'Worcester, MA' });
    const answer = await call('GET', '/api/employer/company', { token: user.token });
    assert.equal(answer.status, 200, status);
    assert.equal(answer.body.employer_status, status);
    assert.equal(answer.body.employer_note, status === 'verified' ? null : `Note for ${status}`);
    assert.equal(answer.body.company.website, 'https://bakery.example/');
    assert.equal(answer.body.company.headquarters, 'Worcester, MA');
    // never another table's id
    assert.equal('employer_id' in answer.body.company, false);
  }
});


// ---------- PUT /api/employer/company ----------

test('company: saving cleans every box, adds https:// to a bare website, and keeps the checkbox time', async () => {
  const user = employer('awaiting');
  const attested = ago(HOUR);
  addRow('employer_profiles', { employer_id: user.id, attested_at: attested });

  const answer = await call('PUT', '/api/employer/company', {
    token: user.token,
    body: { ...goodCompany, company_name: '  Acme\tBakery  Co ', industry: 'Food​ and drink', description: 'Line one.\r\nLine two.', employer_id: crypto.randomUUID(), attested_at: null, employer_status: 'verified' },
  });
  assert.equal(answer.status, 200);
  // (version: the row started at 1; the new name and the new boxes each count one change)
  assert.deepEqual({ ...answer.body.company, updated_at: 'x' }, {
    company_name: 'Acme Bakery Co', website: 'https://bakery.example/', industry: 'Food and drink',
    description: 'Line one.\nLine two.', company_size: '1-10', headquarters: 'Worcester, MA', contact_name: 'Pat Baker',
    business_email: 'jobs@bakery.example', contact_phone: '(508) 555-0134', attested_at: attested, updated_at: 'x', version: 3,
  });
  // saved: the name on profiles, the rest in employer_profiles; the body's other fields ignored
  assert.equal(profileOf(user.id).company_name, 'Acme Bakery Co');
  assert.equal(profileOf(user.id).employer_status, 'awaiting');
  assert.equal(tables.employer_profiles!.length, 1);

  // PUT replaces the profile: boxes left out are emptied, and a name left out stays as it is
  const smaller = await call('PUT', '/api/employer/company', { token: user.token, body: { website: 'https://bakery.example/', industry: '' } });
  assert.equal(smaller.status, 200);
  assert.equal(smaller.body.company.company_name, 'Acme Bakery Co');
  assert.equal(smaller.body.company.industry, null);
  assert.equal(smaller.body.company.description, null);
  assert.equal(smaller.body.company.contact_phone, null);
  assert.equal(smaller.body.company.attested_at, attested);
});

test('company: the first save makes the company profile (an employer who never had one)', async () => {
  const user = employer('rejected', { employer_note: 'Add a website' });
  const answer = await call('PUT', '/api/employer/company', { token: user.token, body: { website: 'https://bakery.example/about' } });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.company.website, 'https://bakery.example/about');
  assert.equal(answer.body.company.attested_at, null);
  assert.equal(companyOf(user.id)!.website, 'https://bakery.example/about');
});

test('company: the website is required, https only, and has to be a real web address', async () => {
  const user = employer('awaiting');
  const bad = [
    undefined, '', '   ', 42, 'http://bakery.example', 'ftp://bakery.example', 'javascript:alert(1)', 'mailto:jobs@bakery.example',
    'https://jobs@bakery.example', 'https://google.com:x@evil.example', 'https://localhost', 'https://192.168.0.1', 'bakery',
    'bakery .example', 'https://bakery.example/\u0000', 'https://bakery.example/' + 'a'.repeat(200),
  ];
  for (const website of bad) {
    const answer = await call('PUT', '/api/employer/company', { token: user.token, body: { ...goodCompany, website } });
    assert.equal(answer.status, 400, String(website));
    assert.equal(answer.body.field, 'website');
  }
  assert.equal(tables.employer_profiles!.length, 0);
  // written the standard way: small letters for the name, a / at the end of a bare one
  const answer = await call('PUT', '/api/employer/company', { token: user.token, body: { ...goodCompany, website: 'HTTPS://Bakery.Example/Jobs' } });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.company.website, 'https://bakery.example/Jobs');
});

test('company: a 400 names the box that\'s wrong, in plain words, and saves nothing', async () => {
  const user = employer('awaiting');
  const bad: [Record<string, unknown>, string][] = [
    [{ company_name: '' }, 'company_name'], [{ company_name: 'x'.repeat(101) }, 'company_name'], [{ company_name: 42 }, 'company_name'],
    [{ company_name: '‍' }, 'company_name'], [{ industry: 'x'.repeat(101) }, 'industry'], [{ description: 'x'.repeat(2001) }, 'description'],
    [{ headquarters: 'Worcester \ud800' }, 'headquarters'], [{ contact_name: ['Pat'] }, 'contact_name'], [{ company_size: 'huge' }, 'company_size'],
    [{ business_email: 'not an email' }, 'business_email'], [{ business_email: 'a@b' }, 'business_email'],
    [{ contact_phone: 'call me' }, 'contact_phone'], [{ contact_phone: '555' }, 'contact_phone'],
  ];
  for (const [change, field] of bad) {
    const answer = await call('PUT', '/api/employer/company', { token: user.token, body: { ...goodCompany, ...change } });
    assert.equal(answer.status, 400, JSON.stringify(change));
    assert.equal(answer.body.field, field, JSON.stringify(change));
    assert.equal(typeof answer.body.error, 'string');
  }
  assert.equal(tables.employer_profiles!.length, 0);
  assert.equal(profileOf(user.id).company_name, 'Acme Bakery');
});

test('company: the boxes students see can\'t hold an email address, a phone number, or a link', async () => {
  const user = employer('awaiting');
  const bad: [Record<string, unknown>, string][] = [
    [{ description: 'Questions? Email pat@gmail.com' }, 'description'],
    [{ description: 'Text me at 508-555-0134' }, 'description'],
    [{ description: 'Apply on bakery.example.com or bit.ly/bakery' }, 'description'],
    [{ headquarters: 'Worcester, MA (call 508 555 0134)' }, 'headquarters'],
    [{ industry: 'See www.bakery.example' }, 'industry'],
  ];
  for (const [change, field] of bad) {
    const answer = await call('PUT', '/api/employer/company', { token: user.token, body: { ...goodCompany, ...change } });
    assert.equal(answer.status, 400, JSON.stringify(change));
    assert.equal(answer.body.field, field);
  }
  assert.equal(tables.employer_profiles!.length, 0);

  // ordinary writing is fine, and the admin-only boxes (contact name, email, phone) aren't checked this way
  const fine = await call('PUT', '/api/employer/company', {
    token: user.token,
    body: { ...goodCompany, description: 'We use Node.js. Staff with a B.S. lead shifts from 9 a.m. for the 2026-2027 year, $25/hr, near 01609.' },
  });
  assert.equal(fine.status, 200);
  assert.equal(fine.body.company.contact_phone, '(508) 555-0134');
});

test('company: once verified, the name, website, About and headquarters are locked (409, "Ask us"); other boxes can change', async () => {
  const user = employer('verified');
  addRow('employer_profiles', {
    employer_id: user.id, website: 'https://bakery.example/', description: 'A family bakery.', industry: 'Food', headquarters: 'Worcester, MA',
  });
  const same = { company_name: 'Acme Bakery', website: 'https://bakery.example/', description: 'A family bakery.', headquarters: 'Worcester, MA' };

  // (headquarters too: students see it next to "Verified employer", so a verified bakery in
  // Worcester can't quietly move itself to somewhere an admin never checked)
  for (const [change, field] of [[{ company_name: 'Google' }, 'company_name'], [{ website: 'https://google.com' }, 'website'],
    [{ description: 'Now hiring everywhere.' }, 'description'], [{ description: null }, 'description'],
    [{ headquarters: 'Mountain View, CA' }, 'headquarters'], [{ headquarters: '' }, 'headquarters']] as const) {
    const answer = await call('PUT', '/api/employer/company', { token: user.token, body: { ...same, industry: 'Food', ...change } });
    assert.equal(answer.status, 409, JSON.stringify(change));
    assert.equal(answer.body.field, field);
    assert.match(answer.body.error, /Ask us to change it/);
  }
  assert.equal(profileOf(user.id).company_name, 'Acme Bakery');
  assert.equal(companyOf(user.id)!.website, 'https://bakery.example/');
  assert.equal(companyOf(user.id)!.description, 'A family bakery.');
  assert.equal(companyOf(user.id)!.headquarters, 'Worcester, MA');

  // the same name, website (typed the short way), About and headquarters, with a new industry: fine
  const answer = await call('PUT', '/api/employer/company', {
    token: user.token, body: { website: 'bakery.example', description: 'A family bakery.', headquarters: 'Worcester, MA', industry: 'Bakeries' },
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.company.industry, 'Bakeries');
  assert.equal(answer.body.company.headquarters, 'Worcester, MA');
  assert.equal(answer.body.company.company_name, 'Acme Bakery');
});

test('company: the version goes up by one for each change an admin would have to read again', async () => {
  // the version is how an admin's verify proves they read the latest words (employer-portal.sql
  // step 2b): it has to change whenever the name or a box changes, and only then
  const user = employer('awaiting');
  const first = await call('PUT', '/api/employer/company', { token: user.token, body: goodCompany });
  assert.equal(first.status, 200);
  assert.equal(first.body.company.version, 1);
  const read = async () => (await call('GET', '/api/employer/company', { token: user.token })).body.company.version;
  assert.equal(await read(), 1);

  // saving the very same thing again (typed a little differently): no change, no new version
  assert.equal((await call('PUT', '/api/employer/company', { token: user.token, body: { ...goodCompany, website: 'HTTPS://bakery.example' } })).status, 200);
  assert.equal(await read(), 1);

  // one box changes: 2
  assert.equal((await call('PUT', '/api/employer/company', { token: user.token, body: { ...goodCompany, industry: 'Bakeries' } })).status, 200);
  assert.equal(await read(), 2);

  // only the name changes (it lives on profiles, not employer_profiles): still counts, 3
  assert.equal((await call('PUT', '/api/employer/company', { token: user.token, body: { ...goodCompany, industry: 'Bakeries', company_name: 'Acme Bakery LLC' } })).status, 200);
  assert.equal(await read(), 3);

  // the body can't set it
  assert.equal((await call('PUT', '/api/employer/company', { token: user.token, body: { ...goodCompany, industry: 'Bakeries', company_name: 'Acme Bakery LLC', version: 99 } })).status, 200);
  assert.equal(await read(), 3);
});

test('company: before verification the name and website can change; a suspended account can\'t change anything', async () => {
  for (const status of ['awaiting', 'rejected'] as const) {
    const user = employer(status);
    addRow('employer_profiles', { employer_id: user.id, website: 'https://old.example/' });
    const answer = await call('PUT', '/api/employer/company', { token: user.token, body: { ...goodCompany, company_name: 'Acme Bakery LLC' } });
    assert.equal(answer.status, 200, status);
    assert.equal(profileOf(user.id).company_name, 'Acme Bakery LLC');
    assert.equal(companyOf(user.id)!.website, 'https://bakery.example/');
  }

  const suspended = employer('suspended', { employer_note: 'Scam reports' });
  addRow('employer_profiles', { employer_id: suspended.id, website: 'https://old.example/' });
  const answer = await call('PUT', '/api/employer/company', { token: suspended.token, body: goodCompany });
  assert.equal(answer.status, 403);
  assert.equal(companyOf(suspended.id)!.website, 'https://old.example/');
  assert.equal(profileOf(suspended.id).employer_status, 'suspended');
});

test('company: an account an admin verifies while the form is being saved can\'t change a locked box', async () => {
  const user = employer('awaiting');
  // the route reads the profile twice (requireRole, then the company), both saying "awaiting".
  // Right after the second read, an admin verifies the account, before the route saves anything:
  // the save checks the state again inside its own query, so it changes nothing
  let verified = false;
  afterNextRead.profiles = () => {
    afterNextRead.profiles = () => {
      profileOf(user.id).employer_status = 'verified';
      profileOf(user.id).employer_verified = true;
      verified = true;
    };
  };
  const answer = await call('PUT', '/api/employer/company', { token: user.token, body: { ...goodCompany, company_name: 'Somebody Else' } });
  assert.ok(verified);
  assert.equal(answer.status, 409);
  assert.match(answer.body.error, /just changed/);
  assert.equal(profileOf(user.id).company_name, 'Acme Bakery');
  assert.equal(companyOf(user.id), undefined);
});

test('company: when the database fails, the answer is a generic 500', async () => {
  const user = employer('awaiting');
  brokenTables.add('employer_profiles');
  for (const method of ['GET', 'PUT']) {
    const answer = await call(method, '/api/employer/company', { token: user.token, body: method === 'PUT' ? goodCompany : undefined });
    assert.equal(answer.status, 500);
    assert.deepEqual(answer.body, { error: 'Database error' });
  }
});


// ---------- Download my data and Delete my account (account.ts) ----------

// an employer listing put straight into the fake table
function addListing(owner: string, fields: Record<string, unknown> = {}) {
  return addRow('jobs', {
    title: 'Bakery Assistant', organization: 'Acme Bakery', type: 'internship', level: 'high-school', source: 'employer',
    posted_by: owner, external_id: null, status: 'draft', apply_url: 'https://bakery.example/apply', ...fields,
  });
}

test('Download my data: an employer gets their company profile, every listing (with review notes), and only the reports THEY filed', async () => {
  const boss = employer('verified', { employer_reviewed_at: ago(HOUR) });
  addRow('employer_profiles', { employer_id: boss.id, website: 'https://bakery.example/', contact_phone: '508-555-0134', attested_at: ago(2 * HOUR) });
  const reviewer = admin();
  const draft = addListing(boss.id);
  const rejected = addListing(boss.id, { status: 'rejected', review_note: 'Say what the pay is', reviewed_by: reviewer.id, reviewed_at: ago(HOUR) });
  const open = addListing(boss.id, { status: 'open', version: 2, approved_version: 2 });
  // someone else's listing, which the employer reported, and a student's report about the employer's own listing
  const other = employer('verified');
  const theirs = addListing(other.id, { status: 'open', version: 1, approved_version: 1 });
  const reporter = student('college');
  addRow('job_reports', { job_id: theirs.id, job_title: 'Bakery Assistant', organization: 'Acme Bakery', reporter_id: boss.id, reason: 'scam' });
  addRow('job_reports', { job_id: open.id, job_title: 'Bakery Assistant', organization: 'Acme Bakery', reporter_id: reporter.id, reason: 'wrong-details' });

  const answer = await call('GET', '/api/account/export', { token: boss.token });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.company.company_name, 'Acme Bakery');
  assert.equal(answer.body.company.employer_status, 'verified');
  assert.equal(answer.body.company.website, 'https://bakery.example/');
  assert.equal(answer.body.company.contact_phone, '508-555-0134');
  // every listing they posted, in every status, with the admin's note, but not which admin reviewed it
  assert.deepEqual(answer.body.job_listings.map((j: { id: string }) => j.id).sort(), [draft.id, rejected.id, open.id].sort());
  const withNote = answer.body.job_listings.find((j: { id: string }) => j.id === rejected.id);
  assert.equal(withNote.review_note, 'Say what the pay is');
  assert.equal('reviewed_by' in withNote, false);
  // only the report they filed: never the one about their listing (it would say who reported it)
  assert.equal(answer.body.reports_filed.length, 1);
  assert.equal(answer.body.reports_filed[0].job_id, theirs.id);
  assert.equal('reporter_id' in answer.body.reports_filed[0], false);
  assert.ok(!JSON.stringify(answer.body).includes(reporter.id));
});

test('Download my data: a student has no company or listings, and gets the reports they filed', async () => {
  const boss = employer('verified');
  const listing = addListing(boss.id, { status: 'open', version: 1, approved_version: 1 });
  const user = student('college');
  addRow('job_reports', { job_id: listing.id, job_title: 'Bakery Assistant', organization: 'Acme Bakery', reporter_id: user.id, reason: 'asks-for-money', details: 'Asked for a fee' });

  const answer = await call('GET', '/api/account/export', { token: user.token });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.company, null);
  assert.deepEqual(answer.body.job_listings, []);
  assert.equal(answer.body.reports_filed.length, 1);
  assert.equal(answer.body.reports_filed[0].details, 'Asked for a fee');
});

test('Delete my account: an employer\'s company profile and listings go with it', async () => {
  const boss = employer('verified');
  addRow('employer_profiles', { employer_id: boss.id, website: 'https://bakery.example/' });
  addListing(boss.id);
  const other = employer('awaiting');
  const kept = addListing(other.id);

  assert.equal((await call('DELETE', '/api/account', { token: boss.token })).status, 204);
  assert.equal(tables.profiles!.some((p) => p.id === boss.id), false);
  assert.equal(companyOf(boss.id), undefined);
  assert.deepEqual(tables.jobs!.map((j) => j.id), [kept.id]);
  // (that Opportunities forgets the listings right away is tested in job-cache.test.ts)
});

const listings = '/api/employer/jobs';
const fullListing = {
  title: 'Bakery Intern', organization: 'Acme Bakery', type: 'internship', level: 'college', description: 'Help the bread team',
  paid: true, apply_url: 'https://bakery.example/apply',
};

test('employer listing: save a minimal draft, edit, submit, then copy into a clean draft', async () => {
  const { token } = employer('awaiting');
  const created = await call('POST', listings, { token, body: { title: 'Bakery Intern', status: 'open' } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id } = created.body.job;
  assert.equal(created.body.job.status, 'draft');
  assert.equal(created.body.job.organization, 'Acme Bakery');
  assert.equal('posted_by' in created.body.job, false);
  const missing = await call('POST', `${listings}/${id}/submit`, { token });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.field, 'type');
  const edit = await call('PATCH', `${listings}/${id}`, { token, body: fullListing });
  assert.equal(edit.status, 200);
  const sent = await call('POST', `${listings}/${id}/submit`, { token });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.job.status, 'pending');
  assert.equal((await call('POST', `${listings}/${id}/pause`, { token })).status, 403);
  const copy = await call('POST', `${listings}/${id}/copy`, { token });
  assert.equal(copy.status, 201);
  assert.equal(copy.body.job.status, 'draft');
  assert.equal(copy.body.job.deadline, null);
  assert.notEqual(copy.body.job.id, id);
  assert.equal((await call('DELETE', `${listings}/${copy.body.job.id}`, { token })).status, 204);
  assert.deepEqual((await call('GET', listings, { token })).body.jobs.map((job: { id: string }) => job.id), [id]);
});

test('employer listing: only the owner can read or mutate it and blocked employers may only read', async () => {
  const owner = employer('suspended');
  const stranger = employer('verified');
  const row = addRow('jobs', { ...fullListing, source: 'employer', posted_by: owner.id, external_id: null, status: 'draft' });
  const path = `${listings}/${row.id}`;
  assert.equal((await call('GET', path, { token: owner.token })).status, 200);
  assert.equal((await call('GET', path, { token: stranger.token })).status, 404);
  assert.equal((await call('DELETE', path, { token: stranger.token })).status, 404);
  assert.equal((await call('DELETE', path, { token: owner.token })).status, 403);
});

test('employer listing: live deadline change stays open, stale version conflicts, other edits go to review', async () => {
  const owner = employer('verified');
  const row = addRow('jobs', {
    ...fullListing, source: 'employer', posted_by: owner.id, external_id: null,
    status: 'open', version: 1, approved_version: 1, approved_copy: fullListing, approved_at: ago(0),
  });
  const path = `${listings}/${row.id}`;
  const date = new Date(Date.now() + 2 * 24 * HOUR).toISOString().slice(0, 10);
  const deadline = await call('PATCH', path, { token: owner.token, body: { version: 1, deadline: date } });
  assert.equal(deadline.status, 200, JSON.stringify(deadline.body));
  assert.equal(deadline.body.job.status, 'open');
  assert.equal(deadline.body.job.version, 1);
  assert.equal((await call('PATCH', path, { token: owner.token, body: { version: 2, title: 'Other Intern' } })).status, 409);
  assert.equal((await call('DELETE', path, { token: owner.token })).status, 409);
  const pause = await call('POST', `${path}/pause`, { token: owner.token });
  assert.equal(pause.body.job.status, 'paused');
  assert.equal((await call('POST', `${path}/resume`, { token: owner.token })).body.job.status, 'open');
  const sent = await call('PATCH', path, { token: owner.token, body: { version: 1, description: 'Help with the sourdough' } });
  assert.equal(sent.body.job.status, 'pending');
  assert.equal(sent.body.sent_for_review, true);
  assert.equal(sent.body.job.version, 2);
  assert.ok(sent.body.job.changed_fields.includes('description'));
  assert.equal('approved_copy' in sent.body.job, false);
});

test('employer listing: awaiting a company decision caps submitted listings at three', async () => {
  const owner = employer('awaiting');
  for (let index = 0; index < 3; index++) {
    addRow('jobs', { ...fullListing, source: 'employer', posted_by: owner.id, external_id: null, status: 'pending' });
  }
  const draft = await call('POST', listings, { token: owner.token, body: fullListing });
  assert.equal(draft.status, 201);
  const result = await call('POST', `${listings}/${draft.body.job.id}/submit`, { token: owner.token });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /3 of 3/);
});

test('weekly counts mask zero and small numbers and only include this employer’s listings', async () => {
  const owner = employer('verified');
  const other = employer('verified');
  const week = bostonWeek();
  const ownJob = () => addRow('jobs', { ...fullListing, posted_by: owner.id, source: 'employer', external_id: null });
  const small = ownJob();
  const busy = ownJob();
  const zero = ownJob();
  const privateJob = addRow('jobs', { ...fullListing, posted_by: other.id, source: 'employer', external_id: null });
  addRow('job_apply_presses', { job_id: small.id, week, presses: 4 });
  addRow('job_apply_presses', { job_id: busy.id, week, presses: 5 });
  addRow('job_apply_presses', { job_id: privateJob.id, week, presses: 8 });
  const result = await call('GET', '/api/employer/apply-presses', { token: owner.token });
  assert.equal(result.status, 200);
  assert.deepEqual(Object.fromEntries(result.body.job_counts.map((job: { job_id: string; count: unknown }) => [job.job_id, job.count])),
    { [String(small.id)]: 'fewer than 5', [String(busy.id)]: 5, [String(zero.id)]: 'fewer than 5' });
});

test('Apply press sends a verified account to the database without saving it in the response', async () => {
  const owner = employer('verified');
  const id = crypto.randomUUID();
  const requests: unknown[] = [];
  registerRpc('count_apply_press', (request) => { requests.push(request); return null; });
  assert.equal((await call('POST', '/api/apply-presses', { token: owner.token, body: { job_id: id } })).status, 204);
  assert.equal((await call('POST', '/api/apply-presses', { body: { job_id: id } })).status, 204);
  assert.deepEqual(requests, [
    { target_job: id, clicking_account: owner.id },
    { target_job: id, clicking_account: null },
  ]);
  assert.equal(bostonWeek(new Date('2026-11-02T04:59:59Z')), '2026-10-26');
  assert.equal(bostonWeek(new Date('2026-11-02T05:00:00Z')), '2026-11-02');
});
