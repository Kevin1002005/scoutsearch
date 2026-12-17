// Signup.jsx is the Sign up page (yoursite.com/signup).
// Signing up is one screen: "Who are you signing up as?" (Student or Employer),
// then "Continue with Google". Google is the only way to make a new account
// (Kevin's decision, 2026-12-05): there's no email-and-password form anymore, so
// nobody has to make up and remember another password, and Google has already
// checked the email address.
// With Google there's no separate "sign up": the first time someone logs in
// with Google, Supabase makes their account. Google sends them back to the Log in
// page, which finishes logging them in and opens their welcome guide (students)
// or the employer setup (employers). See pageAfterLogin in Login.jsx.
// Employers (people who post positions for an organization) pick Employer.
// /signup?as=employer opens the page with Employer already picked. Google can't
// carry the choice, so it rides along in the address Google sends them back to
// (/login?next=employer), and employers land on the employer setup
// (pages/employer/EmployerSetup.jsx) and never see the student guide.
// (Logging in is Google only since 2026-12-06: the Log in page has no email and
// password form. An old email-and-password account can only log in with Google, and
// only if its email address is a Google account.)
// It looks like the About page (same background, top bar, fonts, and button).
// The styles for this page are in index.css, under "Sign up page" and
// "Sign up page: role choice".

// useState lets the page remember a value and redraw itself when it changes.
import { useState } from 'react';
// Link makes a clickable link to another page of our site.
// useLocation tells the page what's in the address bar (for ?as=employer).
import { Link, useLocation } from 'react-router';
// SmoothLink is a Link that fades smoothly to the next page (components/SmoothLink.jsx).
import SmoothLink from '../components/SmoothLink.jsx';
// ServiceLogo draws the Google logo (components/ServiceLogo.jsx).
import ServiceLogo from '../components/ServiceLogo.jsx';
// SiteLogo is our own logo: the binoculars picture and the name (components/SiteLogo.jsx).
import SiteLogo from '../components/SiteLogo.jsx';
// ThemeToggle is the sun/moon button that switches Light / Dark / System
// (components/ThemeToggle.jsx).
import ThemeToggle from '../components/ThemeToggle.jsx';
// TextType: a line that types itself out, one word after another
import TextType from '../components/reactbits/TextType.jsx';
// supabase is our one shared connection to Supabase (supabase.js).
// The Google button uses it to make your account
import { supabase } from '../supabase.js';

// The words typed after "Join now to find" at the top of the page. It types
// through them once and stops on the last one. (This list lives outside
// Signup, so it stays the same list on every redraw and the typing isn't restarted)
const bannerWords = ['internships', 'co-ops', 'research positions', 'your first opportunity'];

function Signup() {
    // "Who are you signing up as?": 'student' (picked unless the address says
    // otherwise) or 'employer'. /signup?as=employer (the About page's "Sign up as
    // an employer" button) starts with Employer picked.
    // location.search is the "?..." part of the address
    const location = useLocation();
    const [signupAs, setSignupAs] = useState(
        () => (new URLSearchParams(location.search).get('as') === 'employer' ? 'employer' : 'student'),
    );
    const isEmployer = signupAs === 'employer';

    // "message" is the text shown under the Google button when something goes
    // wrong. It starts empty (''). Calling setMessage('...') changes it, and
    // React updates the page.
    const [message, setMessage] = useState('');

    // true while we're sending you to Google, so the button says "Opening
    // Google..." and a second click is ignored (see handleGoogle)
    const [openingGoogle, setOpeningGoogle] = useState(false);

    // Runs when the "Continue with Google" button is clicked. It's the same as
    // the Log in page's Google button, plus the Student / Employer choice.
    // "async" lets us "await": wait for Supabase to answer before going on
    async function handleGoogle() {
        // If it's already on its way to Google, ignore a second click
        if (openingGoogle) return;
        setMessage('');

        // supabase is null when .env.local is missing (see supabase.js)
        if (!supabase) {
            console.error('Google sign up: VITE_SUPABASE_URL or VITE_SUPABASE_PUBLISHABLE_KEY is missing from .env.local');
            setMessage("Couldn't open Google sign-in. Please try again later.");
            return;
        }

        setOpeningGoogle(true);
        // This leaves our site and goes to Google's sign-in page.
        // redirectTo is where Google sends you back afterward. It's the Log in
        // page on purpose: that page finishes logging you in and then goes
        // to your welcome guide or home page (see the useEffect in Login.jsx).
        // Employers come back to /login?next=employer, so Log in sends them to
        // the employer setup: Google can't carry the Student / Employer choice.
        // window.location.origin is the start of our address (http://localhost:5173)
        const { error } = await supabase.auth.signInWithOAuth({
            provider: 'google',
            options: {
                redirectTo: window.location.origin + (isEmployer ? '/login?next=employer' : '/login'),
                // Always show Google's "Choose an account" screen, so you can
                // sign up with a different Google account than the one the
                // browser is already signed into (same as on the Log in page)
                queryParams: { prompt: 'select_account' },
            },
        });
        // An error here means Supabase isn't set up right (for example, the
        // keys in .env.local are missing, or Google isn't turned on in Supabase).
        // The real reason goes to the console (F12), and the page says it didn't work
        if (error) {
            console.error('Google sign up failed:', error);
            setMessage("Couldn't open Google sign-in. Please try again later.");
            setOpeningGoogle(false);
        }
    }

    return (
        // "about-site" gives the page the About page's light blue background, fonts,
        // and keyboard outlines. "signup-site" adds this page's own background
        // (a faint grid and a soft glow, in index.css)
        <div className="about-site signup-site">
            {/* <title> is the name shown on the browser tab (WCAG) */}
            <title>Sign up | ScoutSearch</title>

            {/* The bar at the top, like the About page's but without the
                Sign up button (you're already on that page) or a Log in link
                (that's under the box instead). It has the logo and the section
                tabs. The logo goes back to the About page */}
            <header className="about-bar">
                <div className="about-inner about-bar-row">
                    <SmoothLink className="about-logo" to="/about">
                        <SiteLogo />
                    </SmoothLink>

                    {/* The same section tabs as the About page's top bar.
                        aria-label="Sections" is the name screen readers say for this nav.
                        These are plain <a href> links, not <Link>, on purpose: they
                        jump to a spot on ANOTHER page, and <Link> wouldn't scroll
                        down to it. (The site reloads, which is fine here) */}
                    <nav className="about-bar-nav" aria-label="Sections">
                        <ul className="about-bar-links">
                            <li><a href="/about#who-its-for">Who it's for</a></li>
                            <li><a href="/about#why-use-our-platform">Why use our platform?</a></li>
                            <li><a href="/about#who-we-are">Who we are</a></li>
                            <li><a href="/about#questions">Questions</a></li>
                        </ul>
                    </nav>

                    {/* The sun/moon button, at the right end of the bar, where Log
                        in is on the About page. "about-bar-actions" keeps it in the
                        first row on small screens, so it's never hidden */}
                    <div className="about-bar-actions">
                        <ThemeToggle />
                    </div>

                </div>
            </header>

            {/* <main> tells screen readers where the main content starts */}
            <main className="signup-main">
                {/* "Join now to find ..." typed out above the box. "signup-banner" is its
                    size and font in index.css. It's a <p>, not a heading: the page's one
                    <h1> is "Sign up" inside the box */}
                <TextType
                    as="p"
                    className="signup-banner"
                    prefix="Join now to find"
                    words={bannerWords}
                />

                {/* "signup-box" is the pale blue box around the choices */}
                <div className="signup-box">
                    {/* <h1> is the main heading. Each page should have only one */}
                    <h1 className="signup-title">Sign up</h1>

                    <p className="signup-intro">Create your free ScoutSearch account with Google.</p>

                    {/* "Who are you signing up as?": two choices (radio buttons),
                        Student or Employer. <fieldset> and <legend> group them under
                        the question, which screen readers read with each choice (WCAG).
                        Each whole box is a <label>, so clicking anywhere on it picks
                        it. The two radio buttons share name="signupAs", so picking
                        one un-picks the other, and the arrow keys move between them.
                        (There's no <form> anymore: nothing is typed, and the Google
                        button below does the rest) */}
                    <fieldset className="signup-role-group">
                        <legend className="signup-label signup-role-question">Who are you signing up as?</legend>
                        <label className="signup-role-choice">
                            <input
                                type="radio"
                                name="signupAs"
                                value="student"
                                className="signup-role-radio"
                                checked={signupAs === 'student'}
                                onChange={() => setSignupAs('student')}
                            />
                            <span className="signup-role-text">
                                <span className="signup-role-name">Student</span>
                                <span className="signup-role-description">
                                    I'm in high school or college and looking for opportunities.
                                </span>
                            </span>
                        </label>
                        <label className="signup-role-choice">
                            <input
                                type="radio"
                                name="signupAs"
                                value="employer"
                                className="signup-role-radio"
                                checked={signupAs === 'employer'}
                                onChange={() => setSignupAs('employer')}
                            />
                            <span className="signup-role-text">
                                <span className="signup-role-name">Employer</span>
                                <span className="signup-role-description">
                                    I want to post positions for students. Our team checks your
                                    organization and every listing first.
                                </span>
                            </span>
                        </label>
                        {/* For grown-ups helping a student look */}
                        <p className="signup-role-note">Parents and counselors don't need an account.</p>
                    </fieldset>

                    {/* The "Continue with Google" button: the one way to sign up now.
                        type="button" because it isn't part of a form. While it's on
                        its way to Google the words change to "Opening Google...", and
                        aria-disabled (not "disabled") keeps the keyboard focus on the
                        button; handleGoogle ignores clicks while it's on */}
                    <div className="signup-social-list">
                        <button
                            type="button"
                            className="signup-social-button"
                            onClick={handleGoogle}
                            aria-disabled={openingGoogle}
                        >
                            <ServiceLogo name="google" />
                            {openingGoogle ? 'Opening Google...' : 'Continue with Google'}
                        </button>
                    </div>

                    {/* Only has words when Google sign-in couldn't open. role="status"
                        makes screen readers read the message out loud when it appears (WCAG) */}
                    <p role="status" className="signup-message">{message}</p>
                </div>

                {/* What signing up means, before anyone does it: the rules, the youngest
                    age allowed (COPPA: no accounts for children under 13), and how we
                    handle their information. Under the box, so everyone sees it before
                    pressing the button. Employers confirm more: they're adults, and they
                    may post for their organization (many students are under 18) */}
                <p className="signup-legal">
                    By signing up, you agree to the <Link to="/terms-of-service">Terms of Service</Link> and
                    confirm you're {isEmployer ? "18 or older and allowed to post for your organization" : '13 or older'}.
                    See how we handle your information in the{' '}
                    <Link to="/privacy-policy">Privacy Policy</Link>.
                </p>

                {/* For people who already have an account. It fades smoothly to the Login page */}
                <p className="signup-switch">
                    Already have an account? <SmoothLink to="/login">Log in</SmoothLink>
                </p>
            </main>
        </div>
    )
}

// Lets App.jsx import this page.
export default Signup
