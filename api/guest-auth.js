// The Aerva mark on every email (api/_email-shell.js, owner 14 Nov 2026):
// requiring it brands everything this process sends.
require('./_email-shell');
// /api/guest-auth.js
// Email + password accounts for guests — separate from phone/OTP login
// (guest-phone-auth.js). Session tokens use the same signed-token
// approach as everywhere else (see _approval-token.js): a guest's browser
// stores a signed session token, never their actual password.
//
//   POST { mode: 'signup', email, password, name?, phone?, consent: true }
//     consent: the Terms of Service and Privacy Policy tick. Refused
//     without it; version, time and IP are saved on the account (DPDP).
//     Creates a new guest account, UNVERIFIED. Does not log them in —
//     instead sends a verification email with a 24-hour link. The
//     password is hashed with bcrypt before it ever touches the database
//     or a log line; the raw password itself is never stored anywhere.
//
//   POST { mode: 'login', email, password }
//     Verifies credentials. Blocks login with a clear error if the
//     account's email hasn't been verified yet.
//
//   POST { mode: 'resend-verification', email }
//     Sends a fresh verification link, for when the first one expired or
//     got lost.
//
//   POST { mode: 'support-signed-out', problem, accountEmail, phone, contactEmail?, description }
//     "Can't sign in?" — a support request without an account (see below).
//   POST { mode: 'support-signed-out-view', ref, key }
//   POST { mode: 'support-signed-out-reply', ref, key, text }
//   POST { mode: 'support-signed-out-new-link', ref, contactEmail }
//     Following that request on its private link, without signing in.
//
//   POST { mode: 'forgot-password', email }
//     Sends a password reset link if an account exists for this email,
//     and responds with the same success message either way. That is not
//     an account-existence secret: 'check-email' (used by the booking
//     gate) and 'signup' (409) both say whether an email is registered —
//     the owner's decision, for a kinder booking flow. Rate limits are the
//     protection against harvesting.
//
//   POST { mode: 'reset-password', resetToken, newPassword }
//     Sets a new password using a link from the forgot-password email,
//     then logs the guest in immediately (same "one click, verified AND
//     logged in" convenience as the email-verification link below).
//
//   POST { mode: 'google', idToken | accessToken, consent? }
//     Verifies a Google Sign-In credential (see _social-auth.js) and
//     logs the guest in, creating an account on first sign-in. Looked up
//     first by google_id, then by email — a guest who already has an
//     email/password account gets THAT account linked (google_id saved
//     onto it) rather than a duplicate second account. Google's own
//     attestation of the email is trusted, so the account is marked
//     email_verified immediately, no separate verification email needed.
//     Creating a NEW account this way needs consent: true, like sign-up
//     (an existing account just signs in). If the matched account's email
//     was never verified, whoever registered it never proved the inbox:
//     its password and phone are cleared and its sessions ended before
//     Google is linked, so a pre-registered account cannot be kept by
//     someone else.
//
//   GET  ?token=<verifyToken>
//     Called when a guest clicks the link in their verification email.
//     Marks the account verified and returns a session token, so
//     clicking the link both verifies AND logs them in — one step, not two.
//
//   GET  (Authorization: Bearer <sessionToken>)
//     Verifies an existing session token is still valid. Called on page
//     load so a returning guest with a stored token gets logged in
//     automatically, without typing their password again.

require('./_env'); // production vs UAT safety rails — must load first
const bcrypt = require('bcryptjs');
const { neon } = require('@neondatabase/serverless');
const { createToken, verifyToken } = require('./_approval-token');
const { isAccountDeleted, reactivateIfPaused, sessionStatus, newSessionToken, bumpSessionVersion, assertNotSuspended, SUSPENDED_MESSAGE } = require('./_accounts');
const { logAudit } = require('./_audit-log');
const { tierByKey, GUEST_TIERS, HOST_TIERS } = require('./_tiers');
const { REVIEW_WINDOW_DAYS } = require('./_review-policy');
const { DEFAULT_TIMEZONE } = require('./_timezones');
const { openFlagsForHost } = require('./_compliance');
const { verifyGoogleIdToken, verifyGoogleAccessToken } = require('./_social-auth');
const { recentPayoutNotifications } = require('./_payouts');
const { readInviteToken } = require('./_cohosts');
const { getClientIp, countRecentAttempts } = require('./_rate-limit');
const { normalizeToE164 } = require('./_phone-validation');
const { sanitizeBody } = require('./_plain-text');
const emailOtp = require('./_email-otp');

const sql = neon(process.env.DATABASE_URL);

const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000; // 30 days — "stay logged in"
const VERIFY_LINK_LIFETIME_MS = 24 * 60 * 60 * 1000; // 24 hours — plenty of time to check an inbox
const RESET_LINK_LIFETIME_MS = 60 * 60 * 1000; // 1 hour — shorter than email verification since a password reset link is more sensitive if intercepted
const BCRYPT_ROUNDS = 12;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// RFC 5321 caps a whole address at 254 characters. The pattern above has
// no length of its own, so a 300-character address used to sign up
// perfectly happily — creating an account that can never be written to,
// since the verification email would be rejected by the mail provider and
// the person would never learn why. Found by validation_test.js, 22 Nov
// 2026. emailOk is what every check below uses now, so the four copies
// cannot drift apart again.
const EMAIL_MAX = 254;
const emailOk = (e) => typeof e === 'string' && e.trim().length <= EMAIL_MAX && EMAIL_PATTERN.test(e.trim());
const SITE_BASE = 'https://aerva.in';
// The Terms of Service / Privacy Policy a new account agrees to. Kept in
// step by hand with TERMS_VERSION in guest-login.html (and with
// AERVA_POLICIES.version / .updated in aerva-policies.js).
const TERMS_VERSION = '1.0 (26 September 2026)';
// Same lifetime host-listings.js gives a manage link, so the one in the
// bell behaves exactly like the one on the dashboard.
const TWO_YEARS_MS = 2 * 365 * 24 * 60 * 60 * 1000;

// A bcrypt hash of a value nobody will ever type, used only so that a
// login attempt against a non-existent email still runs bcrypt.compare
// once, taking roughly the same time as a real check. Without this, a
// missing-account response would return noticeably faster than a
// wrong-password response, letting an attacker learn which emails have
// accounts just by measuring response time.
const DUMMY_HASH = '$2a$12$CwTycUXWue0Thq9StjUM0uJ8yqxbwmkQ.6qhg0OSyMH0RfaOOKKae';

function safeGuest(guest) {
  // Never send password_hash back to the client, under any circumstance.
  return { id: guest.id, email: guest.email, name: guest.name, phone: guest.phone, accountType: guest.account_type };
}

// Whether this account has a LIVE listing — not merely whether it has ever
// submitted one — and whether it co-hosts one. Sent with every sign-in, not
// only the session check, so the sign-in page can send a host (or co-host)
// straight to Today instead of the Suites page. Never throws: a failure
// here hides host navigation for one page load, it never blocks a sign-in.
//
// Deliberately not restricted to listing_type = 'stay'. An approved
// experience is a live listing too, and its host has real bookings,
// earnings and messages to manage.
async function hostFlags(sql, guest) {
  let hasActiveListing = false, isCohost = false;
  let hostId = guest.host_id;
  try {
    if (hostId === undefined) hostId = ((await sql`SELECT host_id FROM guests WHERE id = ${guest.id}`)[0] || {}).host_id;
    if (hostId) {
      const live = await sql`SELECT 1 FROM listings WHERE host_id = ${hostId} AND status = 'approved' LIMIT 1`;
      hasActiveListing = live.length > 0;
    }
  } catch (err) {
    console.error('hasActiveListing check failed (non-fatal):', err);
  }
  // Does this account co-host for somebody, with at least one live listing
  // in its scope? My Collection and My Earnings hang off this as well as
  // hasActiveListing — a co-host owns no listings, so without it they had
  // no route to the properties they were given at all.
  try {
    const co = await sql`
      SELECT 1 FROM cohosts c
      -- cast spelled out, as elsewhere in this codebase (see the
      -- unnest(...::int[]) in host-listings.js): listing_ids is an
      -- integer[], and leaving the comparison to infer its type is
      -- what turns a schema that is a shade different into a silent
      -- "no operator: bigint = text" and a hidden menu.
      JOIN listings l ON l.id = ANY(c.listing_ids::int[]) AND l.status = 'approved'
      WHERE c.cohost_guest_id = ${guest.id} AND c.status = 'active'
      LIMIT 1
    `;
    isCohost = co.length > 0;
  } catch (err) {
    console.error('co-host check failed (non-fatal):', err);
  }
  // Has this account booked anything — its own bookings, or a paid place in
  // a group (owner, 24 Nov 2026: a host who is also a guest gets "Manage →
  // Bookings / Collection" in the header; a guest gets "My Bookings").
  let hasBookings = false;
  try {
    const b = await sql`SELECT 1 FROM orders WHERE guest_id = ${guest.id} AND razorpay_payment_id IS NOT NULL LIMIT 1`;
    hasBookings = b.length > 0;
    if (!hasBookings) {
      const g = await sql`SELECT 1 FROM group_claims WHERE guest_id = ${guest.id} AND status = 'paid' LIMIT 1`.catch(() => []);
      hasBookings = g.length > 0;
    }
  } catch (err) { console.error('bookings check failed (non-fatal):', err && err.message); }
  return { hasActiveListing, isCohost, hasBookings };
}

// What every successful sign-in answers with: a session under the account's
// current session_version (see _accounts.js) and the account, with its
// host flags. Also un-pauses a paused account (logging in brings it back).
async function signedIn(sql, guest) {
  await assertNotSuspended(sql, guest.id);   // suspended by Aerva: no sign-in
  await reactivateIfPaused(sql, guest.id);
  const sessionToken = await newSessionToken(sql, guest.id, SESSION_LIFETIME_MS);
  return { sessionToken, guest: { ...safeGuest(guest), ...(await hostFlags(sql, guest)) } };
}

// A new account's agreement to the Terms and Privacy Policy. Saved
// separately from the INSERT so sign-up still works before
// migration_session_version.sql adds the columns.
async function recordConsent(sql, guestId, ip) {
  try {
    await sql`UPDATE guests SET consent_version = ${TERMS_VERSION}, consent_at = now(), consent_ip = ${ip || null} WHERE id = ${guestId}`;
  } catch (err) {
    console.error('consent not recorded (run migration_session_version.sql):', err.message);
  }
}
const consentGiven = (body) => !!body && (body.consent === true || body.consent === 'true');

// Shared by the 'google' mode below. Three cases, checked in order:
//   1. A guest already has this Google id on file (google_id) — just log
//      them in, nothing to change.
//   2. No google_id match, but the email matches an existing account
//      (most likely one created the normal email/password way) — LINK
//      the Google id onto that existing account rather than creating a
//      confusing second one with the same email. This also flips
//      email_verified to true if it wasn't already, since Google just
//      proved the guest owns that inbox.
//   3. No match at all — create a brand-new account, marked verified
//      immediately (same reasoning as the link case).
async function findOrLinkSocialGuest(sql, { providerId, email, name, consent, ip }) {
  const byProviderId = await sql`SELECT id, email, name, phone, account_type, host_id FROM guests WHERE google_id = ${providerId}`;
  if (byProviderId[0]) return byProviderId[0];

  if (email) {
    const byEmail = await sql`SELECT id, email, name, phone, account_type, host_id, email_verified,
                                     to_jsonb(guests)->>'email_verified_at' AS email_verified_at
                              FROM guests WHERE lower(btrim(email)) = ${String(email).trim().toLowerCase()}`;
    const found = byEmail[0];
    if (found) {
      // Someone registered this email without ever proving the inbox
      // (signed up, never clicked the link). Google has just proved it
      // belongs to THIS person, so that registration was not theirs to
      // keep: its password and phone go, and any session it has ends,
      // before Google is linked. A verified account links as before.
      if (!found.email_verified && !found.email_verified_at) {
        await sql`UPDATE guests SET password_hash = NULL, phone = NULL WHERE id = ${found.id}`;
        try { await sql`UPDATE guests SET phone_verified = false WHERE id = ${found.id}`; }
        catch (e) { require('./_not-migrated').skipIfMissing(e, 'clearing phone_verified on sign-in'); }
        await bumpSessionVersion(sql, found.id);
        await logAudit(sql, { action: 'guest_unverified_account_claimed', success: true, actorType: 'guest', actorIdentifier: email,
          targetType: 'guest', targetId: found.id, metadata: { provider: 'google', ip } });
      }
      const linked = await sql`
        UPDATE guests SET google_id = ${providerId}, email_verified = TRUE, name = COALESCE(name, ${name})
        WHERE id = ${found.id} RETURNING id, email, name, phone, account_type, host_id
      `;
      try { await sql`UPDATE guests SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = ${found.id}`; } catch (e) { /* column not added */ }
      return linked[0];
    }
  }

  // A brand-new account: the same consent sign-up asks for.
  if (!consent) {
    throw Object.assign(new Error('To create your Aerva account, please tick the box to agree to the Terms of Service and Privacy Policy, then continue with Google again.'),
      { isUserFacing: true, status: 400, needsConsent: true });
  }
  const inserted = await sql`
    INSERT INTO guests (email, name, google_id, email_verified) VALUES (${email}, ${name}, ${providerId}, TRUE)
    RETURNING id, email, name, phone, account_type, host_id
  `;
  await recordConsent(sql, inserted[0].id, ip);
  return inserted[0];
}

// Where the verification link should land after signing in (owner, 6 Dec
// 2026: "when user has searched and ask to create account and upon
// verification via email, it should open the booking details that user has
// already searched till the check out page"). Only a page of this site:
// a bare file name with a query, nothing that could point elsewhere.
function safeNext(next) {
  const n = String(next || '').trim();
  if (!n || n.length > 400) return '';
  if (!/^[a-z0-9-]+\.html(\?[A-Za-z0-9_\-.=&%]*)?$/.test(n)) return '';
  if (/^guest-login\.html/i.test(n)) return '';
  return n;
}
async function sendVerificationEmail(guest, verifyTok, next) {
  if (!process.env.RESEND_API_KEY) {
    console.error('RESEND_API_KEY not set — guest cannot receive their verification link.');
    throw new Error('Verification email could not be sent. Please try again shortly.');
  }

  const back = safeNext(next);
  const link = `${SITE_BASE}/guest-login.html?verify=${verifyTok}` + (back ? '&next=' + encodeURIComponent(back) : '');
  const html = `
    <div style="font-family:sans-serif; max-width:480px;">
      <h2 style="font-family:Georgia,serif;">Confirm your email</h2>
      <p>Click below to verify your email and log in to your Aerva account. This link expires in 24 hours.</p>
      <p><a href="${link}" style="background:#1c1a17; color:#f4eadc; padding:12px 24px; text-decoration:none; display:inline-block;">Verify Email</a></p>
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">If you didn't create an Aerva account, you can safely ignore this email.</p>
    </div>
  `;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: 'Aerva <hello@aerva.in>',
      to: guest.email,
      subject: 'Confirm your Aerva account',
      html
    })
  });

  if (!res.ok) {
    let detail;
    try { detail = await res.json(); } catch { detail = { message: res.statusText }; }
    console.error('Resend send failed:', res.status, detail);

    // Only a 422 from Resend actually means "this recipient/request was
    // rejected" (e.g. malformed or undeliverable address) — that's the
    // one case worth blaming on what the guest typed. A 401 means OUR API
    // key is wrong; 403 usually means a domain/sending permission issue;
    // neither has anything to do with the email address itself, and
    // mislabeling them that way (an earlier version of this code did)
    // sends people on a wild goose chase checking their own typing for a
    // problem that's actually on our end.
    if (res.status === 422) {
      const err = new Error("That email address looks like it can't receive mail — double check it and try again.");
      err.isUserFacing = true;
      throw err;
    }
    throw new Error('Verification email could not be sent. Please try again shortly.');
  }
}

// Sent once the link has been clicked and the account is verified.
//
// Owner, 21 Nov 2026: "once account is verified, email should be received
// with confirmation". Until now the only email was the one ASKING them to
// verify; nothing ever said it had worked. That matters most to the person
// who clicks the link on a phone, gets bounced through a browser and is
// left unsure whether it took — and it is the record they keep that an
// account now exists in their name.
//
// Never throws. A confirmation that fails to send must not undo a
// verification that already succeeded: it is logged, and the sign-in
// carries on regardless.
async function sendVerifiedConfirmationEmail(guest) {
  try {
    if (!process.env.RESEND_API_KEY) {
      console.error('RESEND_API_KEY not set — verified confirmation not sent to guest', guest && guest.id);
      return;
    }
    const first = guest && guest.name ? String(guest.name).trim().split(/\s+/)[0] : '';
    const safeFirst = first.replace(/[&<>"']/g, '');
    const html = `
      <div style="font-family:sans-serif; max-width:480px;">
        <h2 style="font-family:Georgia,serif;">Your email is confirmed</h2>
        <p>${safeFirst ? safeFirst + ', your' : 'Your'} Aerva account is verified and ready to use.</p>
        <p>You are signed in on the device where you opened the link — there is nothing else to do.</p>
        <p><a href="${SITE_BASE}/index.html" style="background:#1c1a17; color:#f4eadc; padding:12px 24px; text-decoration:none; display:inline-block;">Browse stays</a></p>
        <p style="font-size:12px; opacity:0.6; margin-top:24px;">If this was not you, raise a request in the Resolution Center (Help → Raise a request) and Aerva will look into it.</p>
      </div>
    `;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to: guest.email, subject: 'Your Aerva account is verified', html })
    });
    if (!res.ok) console.error('verified confirmation email failed:', res.status, guest && guest.id);
  } catch (err) {
    console.error('verified confirmation email failed:', err && err.message);
  }
}

// Same shape as sendVerificationEmail — kept separate rather than a
// shared "sendAuthEmail" helper, since the subject/copy genuinely differ
// and forcing them into one parametrized function would make both harder
// to read for a marginal reduction in duplication.
async function sendPasswordResetEmail(guest, resetTok) {
  if (!process.env.RESEND_API_KEY) {
    console.error('RESEND_API_KEY not set — guest cannot receive their password reset link.');
    throw new Error('Reset email could not be sent. Please try again shortly.');
  }

  // The email rides along so the page can show which account is being
  // reset and hand it to the browser's password manager with the new
  // password; otherwise the saved (old) password keeps being autofilled.
  const link = `${SITE_BASE}/guest-login.html?resetToken=${resetTok}&email=${encodeURIComponent(guest.email || '')}`;
  const html = `
    <div style="font-family:sans-serif; max-width:480px;">
      <h2 style="font-family:Georgia,serif;">Reset your password</h2>
      <p>Click below to choose a new password for your Aerva account. This link expires in 1 hour.</p>
      <p><a href="${link}" style="background:#1c1a17; color:#f4eadc; padding:12px 24px; text-decoration:none; display:inline-block;">Reset Password</a></p>
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">If you didn't request this, you can safely ignore this email — your password won't change unless you click the link above and set a new one.</p>
    </div>
  `;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: 'Aerva <hello@aerva.in>',
      to: guest.email,
      subject: 'Reset your Aerva password',
      html
    })
  });

  if (!res.ok) {
    let detail;
    try { detail = await res.json(); } catch { detail = { message: res.statusText }; }
    console.error('Resend send failed (password reset):', res.status, detail);
    // Deliberately NOT re-thrown as user-facing here — the calling code
    // always returns the same generic success message regardless of
    // whether the email actually sent, to avoid leaking account
    // existence. A real send failure still gets logged server-side above
    // for you to notice and investigate.
  }
}

// Choosing a password (sign-up, reset): 8 or more characters with at least
// one letter and one number, and not the commonest ones.
const PASSWORD_RULE = 'Password must be at least 8 characters, with at least one letter and one number.';
const COMMON_PASSWORDS = new Set(['password1', 'password12', 'password123', 'qwerty123', 'abc12345', 'abcd1234', '1234abcd', 'a1234567', '12345678a', 'iloveyou1', 'welcome1', 'welcome123', 'india123', 'aerva123', 'admin123', 'test1234', 'pass1234', 'qwerty12', '1q2w3e4r', 'letmein1']);
function passwordProblem(pw) {
  if (!pw || typeof pw !== 'string' || pw.length < 8 || !/\p{L}/u.test(pw) || !/\d/.test(pw)) return PASSWORD_RULE;
  if (pw.length > 200) return 'Please choose a shorter password.';
  if (COMMON_PASSWORDS.has(pw.toLowerCase())) return 'That password is too easy to guess. Please choose another.';
  return null;
}
// A name at sign-up is optional; when given, letters only (as on a government ID).
function signupNameProblem(name) {
  const v = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  if (!v) return null;
  if ([...v].length > 80) return 'Your name can be at most 80 characters.';
  if (/\d/.test(v)) return 'Your name cannot contain numbers. Please write it as on your government ID.';
  if (!/^[\p{L}\p{M} .'’-]+$/u.test(v) || !/\p{L}/u.test(v)) return 'Your name can only have letters, spaces, dots, apostrophes and hyphens.';
  return null;
}

module.exports = async (req, res) => {
  // Typed text can never become markup — see _plain-text.js.
  sanitizeBody(req);

  const allowedOrigin = 'https://aerva.in';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();

  // ---- GET: either "verify this email link" or "check my session" ----
  // ---- Co-host invitation: who it is for, and do they have an account? ----
  // GET ?inviteInfo=<invite token>. No sign-in needed: only someone holding
  // the invitation link (sent to that email) can ask. The site uses it to
  // send the invitee to sign-in (account exists) or sign-up (it does not).
  // Inviting never creates an account.
  if (req.method === 'GET' && req.query && req.query.inviteInfo) {
    try {
      const id = readInviteToken(String(req.query.inviteInfo));
      const inv = id ? (await sql`SELECT c.status, c.invited_email, c.invited_at, h.name AS host_name FROM cohosts c JOIN hosts h ON h.id = c.host_id WHERE c.id = ${id}`)[0] : null;
      const expired = inv && inv.invited_at && Date.now() - new Date(inv.invited_at).getTime() > 24 * 3600 * 1000;
      if (!inv || (inv.status !== 'invited' && inv.status !== 'active') || (inv.status === 'invited' && expired)) {
        return res.status(410).json({ valid: false, error: 'This invitation has expired or is no longer open. Ask the host to send it again.' });
      }
      const email = String(inv.invited_email).trim().toLowerCase();
      let hasAccount = false;
      try { hasAccount = (await sql`SELECT 1 FROM guests WHERE lower(email) = ${email} AND deleted_at IS NULL LIMIT 1`).length > 0; }
      catch (e) { hasAccount = (await sql`SELECT 1 FROM guests WHERE lower(email) = ${email} LIMIT 1`).length > 0; }
      return res.status(200).json({ valid: true, email, hostName: inv.host_name || 'A host', hasAccount });
    } catch (err) {
      console.error('inviteInfo failed:', err);
      return res.status(500).json({ error: 'Could not check this invitation right now.' });
    }
  }

  if (req.method === 'GET') {
    // A query-string token means this is a click from the verification
    // email — distinct from the Authorization-header session check below.
    if (req.query.token) {
      const payload = verifyToken(req.query.token);
      if (!payload || payload.action !== 'guest-email-verify') {
        return res.status(400).json({ error: 'This verification link is invalid or has expired. Please request a new one.' });
      }
      try {
        // A deleted account can never come back through an old link.
        if (await isAccountDeleted(sql, payload.listingId)) return res.status(401).json({ error: 'This account has been deleted.', deleted: true });
        // One use only (owner, 6 Dec 2026: "On second time, say the link has
        // been verified earlier and use login details to login"). Once the
        // email is verified, the link no longer signs anyone in.
        const before = (await sql`SELECT email, email_verified FROM guests WHERE id = ${payload.listingId}`)[0];
        if (!before) return res.status(404).json({ error: 'Account not found.' });
        if (before.email_verified) {
          return res.status(409).json({ alreadyVerified: true, email: before.email,
            error: 'Your email was already verified with this link. Please log in with your email and password.' });
        }
        const rows = await sql`
          UPDATE guests SET email_verified = TRUE WHERE id = ${payload.listingId} AND email_verified IS NOT TRUE
          RETURNING id, email, name, phone, account_type, host_id
        `;
        if (!rows.length) return res.status(409).json({ alreadyVerified: true, email: before.email,
          error: 'Your email was already verified with this link. Please log in with your email and password.' });
        const guest = rows[0];
        if (!guest) return res.status(404).json({ error: 'Account not found.' });
        try { await sql`UPDATE guests SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = ${guest.id}`; } catch (e) { /* column not added */ }

        const out = await signedIn(sql, guest);   // also un-pauses a paused account
        await logAudit(sql, {
          action: 'guest_email_verified', success: true, actorType: 'guest', actorIdentifier: guest.email,
          targetType: 'guest', targetId: guest.id
        });
        // Tell them it worked. Deliberately after signedIn and the audit
        // line, and deliberately unable to throw: the account is already
        // verified by this point, and a mail failure must not turn a
        // successful verification into an error on their screen.
        await sendVerifiedConfirmationEmail(guest);
        return res.status(200).json(out);
      } catch (err) {
        if (err.suspended) return res.status(403).json({ error: err.message, suspended: true, signinHelp: true });
      console.error('guest-auth (verify) error:', err);
        return res.status(500).json({ error: 'Could not verify your email right now. Please try again.' });
      }
    }

    // Otherwise, this is the normal "is my stored session still valid" check.
    const authHeader = req.headers['authorization'] || '';
    const sessionToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    const payload = sessionToken ? verifyToken(sessionToken) : null;

    if (!payload || payload.action !== 'guest-session') {
      return res.status(401).json({ error: 'Please log in again.' });
    }
    // A deleted account can never be used again, even from an open browser;
    // and a session ended from elsewhere (password reset, email change,
    // pause, "log out of all devices") is over here too. A check that
    // cannot run answers 503, so a database hiccup never signs anyone out.
    {
      const st = await sessionStatus(sql, payload);
      if (st === 'deleted') return res.status(401).json({ error: 'This account has been deleted.', deleted: true });
      if (st === 'suspended') return res.status(401).json({ error: SUSPENDED_MESSAGE, suspended: true, signinHelp: true });
      if (st === 'revoked') return res.status(401).json({ error: 'Please log in again.' });
      if (st !== 'ok') return res.status(503).json({ error: 'Could not check your session right now.' });
    }

    try {
      // Reuses the generically-named "listingId" field from
      // _approval-token.js — same pattern as host-auth.js, here it holds
      // a guest's id instead.
      const rows = await sql`SELECT id, email, name, phone, account_type, host_id, profile_photo_url FROM guests WHERE id = ${payload.listingId}`;
      const guest = rows[0];
      if (!guest) return res.status(401).json({ error: 'Please log in again.' });
      // A session that is still valid is the person being back: a paused
      // account un-pauses, the same as logging in. (Pausing ends every
      // session, so only a sign-in made after the pause gets here.)
      await reactivateIfPaused(sql, guest.id);

      // Host navigation (My Collection, My Earnings, Today): see hostFlags.
      // account_type flips to 'guest_host' the moment a property is
      // submitted, so it is not used — a pending or rejected listing has
      // nothing to show.
      const { hasActiveListing, isCohost, hasBookings } = await hostFlags(sql, guest);

      // ---- Standing shown beside the name in the header ----
      // A host is also a guest, so one of the two has to win. The HOST
      // tier does: it is the one strangers judge a property by, and a host
      // looking at their own name wants to see the badge their listings
      // carry. A host with no badge-worthy standing falls back to their
      // guest tier rather than showing nothing.
      //
      // Standing comes from tier_current, the quarterly snapshot written by
      // the review sweep — the one source the listing cards and profile
      // also read, so the header can never show a different badge. One
      // small indexed lookup, wrapped: a badge must never be the reason a
      // session check fails. A host's standing is shown in preference to
      // their guest standing, as before.
      let tier = null;
      try {
        const rows = await sql`
          SELECT subject_type, tier_key FROM tier_current
          WHERE (subject_type = 'host'  AND subject_id = ${guest.host_id || -1})
             OR (subject_type = 'guest' AND subject_id = ${guest.id})
        `;
        const keyOf = (type) => (rows.find(r => r.subject_type === type) || {}).tier_key;
        const ht = guest.host_id ? tierByKey(HOST_TIERS, keyOf('host')) : null;
        const gt = tierByKey(GUEST_TIERS, keyOf('guest'));
        if (ht) tier = { ...ht, kind: 'host' };
        else if (gt) tier = { ...gt, kind: 'guest' };
      } catch (err) {
        console.error('tier lookup failed (non-fatal):', err);
      }

      // Stays this guest can still review. Returned on every session
      // check so the site itself can prompt them, not only the email that
      // goes out the morning after checkout — an email is easy to miss,
      // and the window is 15 days. Wrapped: a count must never be the
      // reason a session check fails.
      let pendingReviews = 0;
      try {
        const pr = await sql`
          SELECT COUNT(*) AS n
          FROM orders o
          LEFT JOIN listings l ON l.id = o.listing_id
          WHERE o.guest_id = ${guest.id}
            AND o.status = 'paid'
            -- The property's calendar, not the server's: the same window
            -- the review form and the submit check use.
            AND o.departure <= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date
            -- On check-out day, from 12 noon (REVIEW_OPENS_HOUR).
            AND (o.departure < (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date
                 OR extract(hour FROM now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE})) >= 12)
            AND o.departure > (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date - ${REVIEW_WINDOW_DAYS}::int
            AND NOT EXISTS (SELECT 1 FROM listing_reviews r WHERE r.order_id = o.id)
        `;
        pendingReviews = Number(pr[0] && pr[0].n) || 0;
      } catch (err) {
        console.error('pending review count failed (non-fatal):', err);
      }

      // What the bell in the site header shows. Two kinds today:
      //   review — a stay they can still review
      //   action — a listing of theirs with an outstanding requirement
      // Assembled here so the header needs one call, not three. Wrapped:
      // the bell must never be why a session check fails.
      const notifications = [];
      try {
        // One per booking, not one lump: tapping it should open the form
        // for THAT stay, which needs the booking itself.
        if (pendingReviews > 0) {
          const toReview = await sql`
            SELECT o.id, o.suite_name, COALESCE(l.listing_type, 'stay') AS listing_type
            FROM orders o
            LEFT JOIN listings l ON l.id = o.listing_id
            WHERE o.guest_id = ${guest.id}
              AND o.status = 'paid'
              AND o.departure <= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date
              AND o.departure > (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date - ${REVIEW_WINDOW_DAYS}::int
              AND NOT EXISTS (SELECT 1 FROM listing_reviews r WHERE r.order_id = o.id)
            ORDER BY o.departure DESC
            LIMIT 5
          `;
          toReview.forEach(o => {
            notifications.push({
              id: 'review:' + o.id,
              kind: 'review',
              orderId: o.id,
              listingName: o.suite_name,
              listingType: o.listing_type,
              title: `Review your ${o.listing_type === 'experience' ? 'experience' : 'stay'} at ${o.suite_name}`,
              body: 'It takes a minute, and the window closes 15 days after checkout.',
              href: 'index.html?view=my-bookings'
            });
          });
        }
        if (guest.host_id) {
          await require('./_compliance').checkHostListings(sql, guest.host_id);
          const flags = await openFlagsForHost(sql, guest.host_id,
            (listingId) => `${SITE_BASE}/manage-listing.html?token=${createToken(listingId, 'manage-pricing', TWO_YEARS_MS)}`);
          flags.forEach(f => {
            notifications.push({
              id: 'flag:' + f.id,
              kind: 'action',
              title: `${f.propertyName} — ${f.label}`,
              body: f.message,
              due: f.mustFixFirst ? 'Immediate attention required'
                : (f.autoBlocked || f.listingStatus === 'blocked')
                ? 'Taken down — fix to restore'
                : (f.daysLeft <= 0 ? 'Due today' : `${f.daysLeft} day${f.daysLeft === 1 ? '' : 's'} left`),
              href: f.manageLink || 'host-dashboard.html'
            });
          });
        }
        // Co-host invitations waiting for this email (within 24 hours).
        try {
          const invites = await sql`
            SELECT c.id, h.name AS host_name FROM cohosts c JOIN hosts h ON h.id = c.host_id
            WHERE lower(c.invited_email) = ${String(guest.email || '').trim().toLowerCase()} AND c.status = 'invited'
              AND c.invited_at > now() - interval '1 day' AND c.host_id <> ${guest.host_id || 0}
            ORDER BY c.invited_at DESC LIMIT 5
          `;
          invites.forEach(i => notifications.push({
            id: 'cohost-invite:' + i.id, kind: 'action',
            title: `${i.host_name || 'A host'} invited you to co-host`,
            body: 'Accept or decline on your Co-hosting page.',
            href: 'index.html?view=cohost'
          }));
        } catch (err) { /* co-host tables not there */ }
        // Setting up (owner, 9 Nov 2026): the next step, in the fixed order (_setup-steps.js).
        try {
          const S = require('./_setup-steps');
          const gb = S.bellItem(await S.guestSteps(sql, guest.id), 'guest'); if (gb) notifications.push(gb);
          if (guest.host_id) { const hb = S.bellItem(await S.hostSteps(sql, guest.id), 'host'); if (hb) notifications.push(hb); }
        } catch (err) { /* never blocks the bell */ }
        // Unused Aerva credit: a nudge to use it (_fee-credits.js).
        (await require('./_fee-credits').bellNotice(sql, guest.id)).forEach(n => notifications.push(n));
        // A booking started and not paid, once reminded (_checkout-reminders.js).
        (await require('./_checkout-reminders').bellNotifications(sql, guest.id)).forEach(n => notifications.unshift(n));
        (await require('./_booking-requests').bellNotifications(sql, { guestId: guest.id, hostId: guest.host_id })).reverse().forEach(n => notifications.unshift(n));
        // Resolution Center: requests with a reply not opened yet (_support.js).
        (await require('./_support').bellNotifications(sql, guest.id)).forEach(n => notifications.push(n));
        // Payout details: what the host or co-host must do, or is waiting for (_bank-check.js).
        (await require('./_bank-check').payoutNotifications(sql, { hostId: guest.host_id, guestId: guest.id })).forEach(n => notifications.push(n));
        // A coupon a co-host paid: the host is asked to cover it; the co-host hears the answer (_cohost-coupon.js).
        (await require('./_cohost-coupon').bellNotifications(sql, { hostId: guest.host_id, guestId: guest.id })).forEach(n => notifications.push(n));
        // Payouts sent in the last 30 days (as host, or as a co-host).
        (await recentPayoutNotifications(sql, { hostId: guest.host_id, guestId: guest.id })).forEach(n => notifications.push(n));
        // A payment waiting for the guest's details to be verified (a new item at
        // each reminder), one that lapsed; for a host, a hold that went (_guest-verify.js).
        (await require('./_guest-verify').bellNotifications(sql, { guestId: guest.id, hostId: guest.host_id })).reverse().forEach(n => notifications.unshift(n));
        // A cancellation request waiting on the other side, with its
        // deadline — both sides (owner, 12 Nov 2026, suggestion 16).
        (await require('./_cancellations').bellNotifications(sql, { guestId: guest.id, hostId: guest.host_id })).forEach(n => notifications.push(n));
        // A review whose window is about to close, on either side.
        (await require('./_review-policy').bellNotifications(sql, { guestId: guest.id, hostId: guest.host_id })).forEach(n => notifications.push(n));
        // A listing of theirs with one thing to update — on the listing and
        // never on a booking, so no guest can be picked out as the one who
        // mentioned it (owner, 14 Nov 2026; _listing-corrections.js).
        if (guest.host_id) (await require('./_listing-corrections').bellNotifications(sql, { hostId: guest.host_id })).forEach(n => notifications.push(n));
        // A stay someone has given them, first in the list (owner, 12 Nov 2026).
        (await require('./_gifts').bellNotifications(sql, { guestId: guest.id, email: guest.email })).reverse().forEach(n => notifications.unshift(n));
      } catch (err) {
        console.error('notifications failed (non-fatal):', err);
      }

      // Aerva credit and coupons, for the reminder shown after signing in.
      // The browser sends signin=1 the first time it sees this session; the
      // credit part shows (pop-up only, no email) only when remindOnSignIn
      // allows it: 3 sign-ins in the first 3 months, then 1 per 3 months.
      let wallet = { credit: 0, coupons: [], remindCredit: false };
      try {
        wallet = await require('./_fee-credits').wallet(sql, guest.id);
        wallet.remindCredit = false;
        if (wallet.credit > 0 && String((req.query || {}).signin || '') === '1') {
          wallet.remindCredit = await require('./_fee-credits').remindOnSignIn(sql, guest.id);
        }
      } catch (err) { /* non-fatal */ }
      // "Complete your profile" (owner, 10 Nov 2026): what the pop-up needs to
      // decide — first name, last name and phone, whichever is missing; shown
      // at each sign-in and when a booking is started, until done. Hosts get
      // it before their own setup steps. Never the reason a session check fails.
      let profilePrompt = { needed: false, missing: [] };
      try {
        const n = (await sql`SELECT to_jsonb(guests)->>'first_name' AS first_name, to_jsonb(guests)->>'last_name' AS last_name FROM guests WHERE id = ${guest.id}`)[0] || {};
        // A NAME ALREADY GIVEN IS NOT ASKED FOR AGAIN (owner, 24 Nov 2026:
        // "pop up message on profile keep coming up even if the first name
        // and last name are there"). Accounts made by Google sign-in or
        // before first and last names were kept apart have the whole name
        // in one field; the profile shows it split, but the separate fields
        // stayed empty, so the pop-up asked at every sign-in. The split is
        // saved once, the way the profile already shows it.
        if (!String(n.first_name || '').trim() && !String(n.last_name || '').trim()) {
          const parts = String(guest.name || '').trim().split(/\s+/).filter(Boolean);
          if (parts.length >= 2) {
            const first = parts[0].slice(0, 50), last = parts.slice(1).join(' ').slice(0, 50);
            try {
              await sql`UPDATE guests SET first_name = ${first}, last_name = ${last}
                        WHERE id = ${guest.id} AND COALESCE(btrim(first_name), '') = '' AND COALESCE(btrim(last_name), '') = ''`;
              n.first_name = first; n.last_name = last;
            } catch (e) { /* before the name columns: the pop-up asks as before */ }
          }
        }
        profilePrompt = require('./_guest-verify').profilePrompt({ ...guest, first_name: n.first_name, last_name: n.last_name });
      } catch (err) { /* no pop-up */ }
      // A stay given to them and not accepted yet: it opens by itself at the
      // next sign-in, before the profile steps (owner, 12 Nov 2026).
      let giftWaiting = null;
      try { giftWaiting = await require('./_gifts').popupForGuest(sql, { guestId: guest.id, email: guest.email }); }
      catch (err) { /* never the reason a session check fails */ }
      // Ollie's first-visit tour already seen or skipped on any device
      // (migration 2026-12-06-01). Before that migration: unknown, so false.
      let tourSeen = false;
      try { tourSeen = !!((await sql`SELECT tour_seen_at FROM guests WHERE id = ${guest.id}`)[0] || {}).tour_seen_at; }
      catch (err) { /* column not there yet */ }
      // Arya's envelopes: a standing that went up, not opened yet (owner, 7 Dec 2026).
      const envelopes = await require('./_celebrations').waitingFor(sql, guest.id);
      return res.status(200).json({ guest: { ...safeGuest(guest), profile_photo_url: guest.profile_photo_url || null,
        hasActiveListing, isCohost, hasBookings, tier, pendingReviews, notifications, wallet, profilePrompt, giftWaiting, tourSeen, envelopes } });
    } catch (err) {
      console.error('guest-auth (GET) error:', err);
      return res.status(500).json({ error: 'Could not verify your session.' });
    }
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { mode, email, password, name, phone } = req.body || {};
  const clientIp = getClientIp(req);

  // ---- Does this email already have an account? ----
  // Used by the "log in to book" gate in index.html: rather than making
  // a guest guess whether they already have an account (and getting a
  // deliberately-vague "incorrect email or password" if they pick
  // wrong), the checkout flow asks for email first, checks here, then
  // shows either the password field or the signup fields accordingly.
  // This DOES tell anyone whether an email is registered — as signup's
  // own 409 does. That is the owner's decision (a kinder booking flow);
  // the forgot-password and resend answers being the same either way do
  // not undo it. The rate limit below is the protection against harvesting.
  //
  // Rate limited by IP only (there's no "account" to lock out here,
  // just a lookup) — caps how fast one source can harvest which emails
  // are registered. Logged to audit_log itself (success: true always,
  // it's not a pass/fail action) purely so this count has something to
  // count against; nothing else reads these rows.
  if (mode === 'check-email') {
    if (!emailOk(email)) {
      return res.status(400).json({ error: 'Please enter a complete email address.' });
    }
    const recentChecks = await countRecentAttempts(sql, {
      action: 'guest_check_email', windowMinutes: 15, byIp: clientIp
    });
    if (recentChecks >= 20) {
      return res.status(429).json({ error: 'Too many attempts. Please try again in a few minutes.' });
    }
    try {
      const rows = await sql`SELECT id FROM guests WHERE email = ${email.trim().toLowerCase()}`;
      await logAudit(sql, {
        action: 'guest_check_email', success: true, actorType: 'guest',
        actorIdentifier: email.trim().toLowerCase(), metadata: { ip: clientIp }
      });
      return res.status(200).json({ exists: rows.length > 0 });
    } catch (err) {
      console.error('guest-auth (check-email) error:', err);
      return res.status(500).json({ error: 'Could not check that email right now. Please try again.' });
    }
  }

  // ---- "Can't sign in?" — a support request without an account ----
  // POST { mode: 'support-signed-out', problem, accountEmail, phone,
  //        contactEmail?, description, website? }
  // From Help → Can't sign in? (aerva-help.js, index.html?view=help&signin=1),
  // for a suspended account, someone locked out after an email change, or
  // someone who gets no sign-in codes (_support.js createSignedOutRequest).
  // The answer is the same whether or not the email has an account.
  // 'website' is a hidden field people never fill (a bot does). 3 per IP per
  // hour, 3 per account email per day. Before
  // 2026-11-10-05-signed-out-support.sql: 503 "not open yet".
  if (mode === 'support-signed-out') {
    const b = req.body || {};
    try {
      const out = await require('./_support').createSignedOutRequest(sql, { problem: b.problem, accountEmail: b.accountEmail, phone: b.phone,
        contactEmail: b.contactEmail, description: b.description, honeypot: b.website, ip: clientIp });
      // key: the private link's key, shown once on the success screen (also
      // emailed). Present (random, unused) on the honeypot answer too, so a
      // bot learns nothing from the shape of the answer.
      return res.status(200).json({ success: true, ref: out.ref, key: out.key || null, message: out.message });
    } catch (err) {
      if (err.isUserFacing) return res.status(err.status || 400).json({ error: err.message });
      console.error('guest-auth (support-signed-out) error:', err.message);
      return res.status(500).json({ error: 'Your request could not be sent right now. Please try again in a few minutes.' });
    }
  }

  // ---- The request's private link (no sign-in) ----
  // index.html?view=help&request=SR-…&key=… (aerva-help.js). The key is the
  // only proof and opens that one request only (_support.js keyTicket):
  //   'support-signed-out-view'     { ref, key }        → { request }
  //   'support-signed-out-reply'    { ref, key, text }  → { request } (≤ 2000 chars, 20/hour per request and per IP)
  //   'support-signed-out-new-link' { ref, contactEmail } → always the same answer (3/hour per IP)
  // POST only, so the key never sits in a logged URL; errors are logged
  // without the request body.
  if (mode === 'support-signed-out-view' || mode === 'support-signed-out-reply' || mode === 'support-signed-out-new-link') {
    const b = req.body || {};
    const S = require('./_support');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    try {
      if (mode === 'support-signed-out-new-link') {
        return res.status(200).json(await S.signedOutNewLink(sql, { ref: b.ref, contactEmail: b.contactEmail, ip: clientIp }));
      }
      const request = mode === 'support-signed-out-view'
        ? await S.signedOutView(sql, { ref: b.ref, key: b.key, ip: clientIp })
        : await S.signedOutReplyTo(sql, { ref: b.ref, key: b.key, text: b.text, ip: clientIp });
      return res.status(200).json({ request });
    } catch (err) {
      if (err.isUserFacing) return res.status(err.status || 400).json({ error: err.message });
      console.error(`guest-auth (${mode}) error:`, err.message);
      return res.status(500).json({ error: 'Your request could not be opened right now. Please try again in a few minutes.' });
    }
  }

  // ---- Resend a verification link ----
  if (mode === 'resend-verification') {
    if (!emailOk(email)) {
      return res.status(400).json({ error: 'Please enter a complete email address, like you@gmail.com.' });
    }
    const cleanEmail = email.trim().toLowerCase();
    // Per-email limit stops one inbox being bombed with links; per-IP
    // limit (checked against EVERY attempt now, not just real sends —
    // see the logAudit call below) stops one source from probing many
    // made-up emails against this endpoint, which the per-email limit
    // alone couldn't catch since a nonexistent email never repeats.
    const resendsForEmail = await countRecentAttempts(sql, {
      action: 'guest_verification_resent', windowMinutes: 60, byEmail: cleanEmail
    });
    const resendsForIp = await countRecentAttempts(sql, {
      action: 'guest_verification_resent', windowMinutes: 60, byIp: clientIp
    });
    if (resendsForEmail >= 3 || resendsForIp >= 15) {
      // Same generic success response as everywhere else in this mode —
      // silently not sending another one rather than revealing a limit
      // was hit.
      return res.status(200).json({ success: true });
    }
    try {
      const rows = await sql`SELECT id, email, email_verified FROM guests WHERE email = ${cleanEmail}`;
      const guest = rows[0];
      // The same success response whether or not the account exists or is
      // already verified. (Not a secret kept: check-email and signup say
      // whether an email is registered — see the top of this file.)
      //
      // Logged EVERY time now (success reflects whether a real email
      // actually went out), not just on a real send — that's what makes
      // the per-IP count above meaningful against an attacker probing
      // emails that don't exist, which never repeat and so were
      // invisible to a "count real sends only" version of this check.
      if (guest && !guest.email_verified) {
        const verifyTok = createToken(guest.id, 'guest-email-verify', VERIFY_LINK_LIFETIME_MS);
        await sendVerificationEmail(guest, verifyTok, (req.body || {}).next);
        await logAudit(sql, {
          action: 'guest_verification_resent', success: true, actorType: 'guest', actorIdentifier: cleanEmail,
          targetType: 'guest', targetId: guest.id, metadata: { ip: clientIp }
        });
      } else {
        await logAudit(sql, {
          action: 'guest_verification_resent', success: false, actorType: 'guest', actorIdentifier: cleanEmail,
          metadata: { reason: !guest ? 'no_such_account' : 'already_verified', ip: clientIp }
        });
      }
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('guest-auth (resend-verification) error:', err);
      await logAudit(sql, {
        action: 'guest_verification_resent', success: false, actorType: 'guest', actorIdentifier: cleanEmail,
        metadata: { reason: 'server_error', ip: clientIp }
      });
      // Still return success — see note above — but log the real failure.
      return res.status(200).json({ success: true });
    }
  }

  // ---- Forgot password ----
  if (mode === 'forgot-password') {
    if (!emailOk(email)) {
      return res.status(400).json({ error: 'Please enter a complete email address, like you@gmail.com.' });
    }
    const cleanEmail = email.trim().toLowerCase();
    // Same two-layer protection as resend-verification above.
    const resetsForEmail = await countRecentAttempts(sql, {
      action: 'guest_password_reset_requested', windowMinutes: 60, byEmail: cleanEmail
    });
    const resetsForIp = await countRecentAttempts(sql, {
      action: 'guest_password_reset_requested', windowMinutes: 60, byIp: clientIp
    });
    if (resetsForEmail >= 3 || resetsForIp >= 15) {
      return res.status(200).json({ success: true });
    }
    try {
      const rows = await sql`SELECT id, email, to_jsonb(guests)->>'session_version' AS sv FROM guests WHERE email = ${cleanEmail} AND deleted_at IS NULL`;
      const guest = rows[0];
      // The response is identical whether or not an account exists, and
      // takes about as long (see the wait below) — though, as noted at the
      // top of this file, check-email and signup already say whether an
      // email is registered, so this is courtesy and hardening rather than
      // a secret kept. Logged either way, same reasoning as
      // resend-verification, so the per-IP probing count above means
      // something.
      if (guest) {
        // Carries the account's session version: the reset raises it, so
        // a link works once — a second click (or a copy someone else
        // holds) is refused as expired.
        const sv = Number(guest.sv) || 0;
        const resetTok = createToken(guest.id, 'guest-password-reset', RESET_LINK_LIFETIME_MS, { sv });
        await sendPasswordResetEmail(guest, resetTok);
        await logAudit(sql, {
          action: 'guest_password_reset_requested', success: true, actorType: 'guest', actorIdentifier: cleanEmail,
          targetType: 'guest', targetId: guest.id, metadata: { ip: clientIp }
        });
      } else {
        // Roughly the time a real send takes, so the answer's timing does
        // not say "no account" either.
        await new Promise(r => setTimeout(r, 250 + Math.floor(Math.random() * 300)));
        await logAudit(sql, {
          action: 'guest_password_reset_requested', success: false, actorType: 'guest', actorIdentifier: cleanEmail,
          metadata: { reason: 'no_such_account', ip: clientIp }
        });
      }
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('guest-auth (forgot-password) error:', err);
      return res.status(200).json({ success: true }); // still the same generic response — see note above
    }
  }

  // ---- Reset password (from the emailed link) ----
  if (mode === 'reset-password') {
    const { resetToken, newPassword } = req.body || {};
    if (!resetToken) {
      return res.status(400).json({ error: 'This reset link is missing its token — please request a new one.' });
    }
    if (passwordProblem(newPassword)) {
      return res.status(400).json({ error: passwordProblem(newPassword) });
    }
    const payload = verifyToken(resetToken);
    if (!payload || payload.action !== 'guest-password-reset') {
      return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
    }
    try {
      // A deleted account can never act again; a link already used (the
      // session version has moved on since it was sent) is spent.
      const st = await sessionStatus(sql, { action: 'guest-session', listingId: payload.listingId, sv: payload.sv });
      if (st === 'deleted') return res.status(401).json({ error: 'This account has been deleted.', deleted: true });
      if (st === 'error') return res.status(503).json({ error: 'Could not reset your password right now. Please try again.' });
      if (st !== 'ok') return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
      const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
      const rows = await sql`
        UPDATE guests SET password_hash = ${passwordHash} WHERE id = ${payload.listingId} AND deleted_at IS NULL
        RETURNING id, email, name, phone, account_type, host_id
      `;
      const guest = rows[0];
      if (!guest) return res.status(404).json({ error: 'Account not found.' });
      // Every other session ends: whoever else was signed in (the reason
      // people reset a password) is signed out everywhere.
      await bumpSessionVersion(sql, guest.id);

      // Log the guest straight in, same convenience as the email-verify
      // link — one click both resets the password AND signs them in,
      // rather than making them turn around and log in again immediately
      // with the password they just set. (Also un-pauses a paused account.)
      const out = await signedIn(sql, guest);
      await logAudit(sql, {
        action: 'guest_password_reset_completed', success: true, actorType: 'guest', actorIdentifier: guest.email,
        targetType: 'guest', targetId: guest.id
      });
      return res.status(200).json(out);
    } catch (err) {
      if (err.suspended) return res.status(403).json({ error: err.message, suspended: true, signinHelp: true });
      console.error('guest-auth (reset-password) error:', err);
      return res.status(500).json({ error: 'Could not reset your password right now. Please try again.' });
    }
  }

  // ---- Sign in with Google ----
  if (mode === 'google') {
    // idToken: Google's drawn button. accessToken: Google's pop-up, used by
    // Aerva's own Google tile. Both are checked with Google server-side.
    const { idToken, accessToken } = req.body || {};
    const verified = accessToken ? await verifyGoogleAccessToken(accessToken) : await verifyGoogleIdToken(idToken);
    if (verified.error) {
      await logAudit(sql, {
        action: 'guest_login', success: false, actorType: 'guest', actorIdentifier: null,
        metadata: { reason: 'google_verification_failed', detail: verified.error }
      });
      return res.status(401).json({ error: verified.error });
    }
    try {
      const guest = await findOrLinkSocialGuest(sql, { providerId: verified.googleId, email: verified.email, name: verified.name,
                                                       consent: consentGiven(req.body), ip: clientIp });
      const out = await signedIn(sql, guest);   // also un-pauses a paused account
      await logAudit(sql, {
        action: 'guest_login', success: true, actorType: 'guest', actorIdentifier: verified.email,
        targetType: 'guest', targetId: guest.id, metadata: { provider: 'google', ip: clientIp }
      });
      return res.status(200).json(out);
    } catch (err) {
      if (err.needsConsent) return res.status(400).json({ error: err.message, needsConsent: true, termsVersion: TERMS_VERSION });
      if (err.suspended) return res.status(403).json({ error: err.message, suspended: true, signinHelp: true });
      console.error('guest-auth (google) error:', err);
      await logAudit(sql, {
        action: 'guest_login', success: false, actorType: 'guest', actorIdentifier: verified.email,
        metadata: { reason: 'server_error', provider: 'google' }
      });
      return res.status(500).json({ error: 'Could not sign you in with Google right now. Please try again.' });
    }
  }

  if (!emailOk(email)) {
    return res.status(400).json({ error: 'Please enter a complete email address, like you@gmail.com.' });
  }
  const cleanEmail = email.trim().toLowerCase();

  if (!password || typeof password !== 'string' || password.length < 8) {
    // Signing in with a mistyped short password is just a wrong password:
    // the length rule is for choosing one, not for logging in.
    if (mode === 'login' && typeof password === 'string' && password) {
      return res.status(401).json({ error: 'Incorrect email or password.' });
    }
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }

  // ---- Sign up ----
  if (mode === 'signup') {
    // Stricter sign-up (owner, 11 Nov 2026): a password with a letter and a
    // number, and a name written in letters. Existing accounts sign in as before.
    { const bad = passwordProblem(password) || signupNameProblem(name);
      if (bad) return res.status(400).json({ error: bad, field: passwordProblem(password) ? 'password' : 'name' }); }
    // The Terms of Service and Privacy Policy must be agreed to, by a tick
    // the person makes themselves (DPDP). Existing accounts are unaffected.
    if (!consentGiven(req.body)) {
      return res.status(400).json({ error: 'Please tick the box to agree to the Terms of Service and Privacy Policy.', needsConsent: true, termsVersion: TERMS_VERSION });
    }
    // By IP only — there's no existing account to rate-limit against yet
    // (that's the whole point of signup), so this caps how many NEW
    // accounts one source can spam-create rather than protecting an
    // existing one.
    const signupsByIp = await countRecentAttempts(sql, {
      action: 'guest_signup', windowMinutes: 60, byIp: clientIp, onlyFailures: false
    });
    if (signupsByIp >= 8) {
      return res.status(429).json({ error: 'Too many accounts created from this connection recently. Please try again later.' });
    }

    try {
      // Each problem gets its own message (owner, 9 Nov 2026): the email,
      // the phone number, or both. Emails are compared without case and
      // phones by their digits, so an older row saved as "9876543210" or
      // "Name@Gmail.com" is still found (it used to slip through, or end in
      // "Could not create your account").
      let normalizedPhone = null;
      if (phone && String(phone).trim()) {
        normalizedPhone = normalizeToE164(phone);
        if (!normalizedPhone) {
          return res.status(400).json({ error: "That phone number doesn't look right. Include your country code, like +919876543210.", field: 'phone' });
        }
      }
      const emailTaken = (await sql`SELECT id FROM guests WHERE lower(btrim(email)) = ${cleanEmail} LIMIT 1`).length > 0;
      let phoneTaken = false;
      if (normalizedPhone) {
        const digits = normalizedPhone.replace(/\D/g, '');
        phoneTaken = (await sql`SELECT id FROM guests WHERE phone IS NOT NULL
          AND (regexp_replace(phone, '[^0-9]', '', 'g') = ${digits}
               OR (${digits.startsWith('91') && digits.length === 12} AND regexp_replace(phone, '[^0-9]', '', 'g') IN (${digits.slice(2)}, ${'0' + digits.slice(2)})))
          LIMIT 1`).length > 0;
      }
      if (emailTaken || phoneTaken) {
        await logAudit(sql, {
          action: 'guest_signup', success: false, actorType: 'guest', actorIdentifier: cleanEmail,
          metadata: { reason: emailTaken && phoneTaken ? 'email_and_phone_already_registered' : emailTaken ? 'email_already_registered' : 'phone_already_registered', ip: clientIp }
        });
        const error = emailTaken && phoneTaken
          ? 'This email and this phone number are already linked to an Aerva account. Log in instead.'
          : emailTaken
            ? 'An account with this email already exists. Log in instead, or use a different email.'
            : 'This phone number is already linked to another Aerva account. Log in with it, use a different number, or leave the phone blank and add it later.';
        return res.status(409).json({ error, field: emailTaken && phoneTaken ? 'both' : emailTaken ? 'email' : 'phone' });
      }

      const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

      const inserted = await sql`
        INSERT INTO guests (email, password_hash, name, phone, email_verified)
        VALUES (${cleanEmail}, ${passwordHash}, ${name || null}, ${normalizedPhone}, FALSE)
        RETURNING id, email, name, phone, account_type
      `;
      const guest = inserted[0];
      await recordConsent(sql, guest.id, clientIp);

      const verifyTok = createToken(guest.id, 'guest-email-verify', VERIFY_LINK_LIFETIME_MS);
      try {
        await sendVerificationEmail(guest, verifyTok, (req.body || {}).next);
      } catch (emailErr) {
        console.error('guest-auth (signup) verification email failed:', emailErr);
        await logAudit(sql, {
          action: 'guest_signup', success: false, actorType: 'guest', actorIdentifier: cleanEmail,
          metadata: { reason: 'verification_email_failed', ip: clientIp }
        });
        const message = emailErr.isUserFacing
          ? emailErr.message
          : 'Your account was created, but the verification email could not be sent. Please try "Resend verification email" in a moment.';
        return res.status(200).json({ success: true, requiresVerification: true, email: cleanEmail, warning: message });
      }

      await logAudit(sql, {
        action: 'guest_signup', success: true, actorType: 'guest', actorIdentifier: cleanEmail,
        targetType: 'guest', targetId: guest.id, metadata: { ip: clientIp }
      });

      // No session token here on purpose — the account isn't usable until
      // the guest clicks the verification link.
      return res.status(200).json({ success: true, requiresVerification: true, email: cleanEmail });
    } catch (err) {
      // Two sign-ups at the same moment: the database's own unique rule.
      if (err && err.code === '23505') {
        const phoneClash = /phone/i.test(String(err.constraint || err.detail || err.message));
        return res.status(409).json({ field: phoneClash ? 'phone' : 'email', error: phoneClash
          ? 'This phone number is already linked to another Aerva account. Log in with it, or use a different number.'
          : 'An account with this email already exists. Log in instead, or use a different email.' });
      }
      console.error('guest-auth (signup) error:', err);
      await logAudit(sql, {
        action: 'guest_signup', success: false, actorType: 'guest', actorIdentifier: cleanEmail,
        metadata: { reason: 'server_error' }
      });
      return res.status(500).json({ error: 'Could not create your account right now. Please try again.' });
    }
  }

  // ---- Log in ----
  // LOCKOUT. Five wrong passwords within 15 minutes lock the account (a
  // successful login or a completed password reset starts the count again).
  // While locked:
  //   • a wrong password is refused with the locked message — and counts,
  //     so guessing keeps the lock on;
  //   • the RIGHT password is not enough on its own: a 6-digit code goes to
  //     the account's email, and password + code signs in (which unlocks);
  //   • resetting the password by email unlocks it with no code needed.
  // Only wrong passwords count — not "email not verified" or a server error.
  if (mode === 'login') {
    const LOCK_AFTER = 5;
    const LOCKED_MESSAGE = 'Your account has reached the maximum number of login attempts. Please try again after 15 minutes, or reset your password.';
    const attemptsByIp = await countRecentAttempts(sql, {
      action: 'guest_login', windowMinutes: 15, byIp: clientIp
    });
    if (attemptsByIp >= 20) {
      return res.status(429).json({ error: 'Too many attempts from this connection. Please try again in a few minutes.' });
    }
    const failedCount = () => countRecentAttempts(sql, {
      action: 'guest_login', windowMinutes: 15, byEmail: cleanEmail, onlyFailures: true,
      reasons: ['wrong_password', 'no_such_account'],
      sinceSuccessOf: ['guest_login', 'guest_password_reset_completed']
    });

    try {
      const locked = (await failedCount()) >= LOCK_AFTER;
      const rows = await sql`SELECT id, email, password_hash, name, phone, email_verified, account_type, host_id FROM guests WHERE email = ${cleanEmail}`;
      let guest = rows[0];

      // Always run bcrypt.compare, even for a non-existent account — see
      // DUMMY_HASH above for why. This keeps response timing consistent
      // whether the email exists or not.
      const passwordMatches = await bcrypt.compare(password, guest && guest.password_hash ? guest.password_hash : DUMMY_HASH);

      if (!guest || !passwordMatches) {
        await logAudit(sql, {
          action: 'guest_login', success: false, actorType: 'guest', actorIdentifier: cleanEmail,
          metadata: { reason: !guest ? 'no_such_account' : 'wrong_password', locked, ip: clientIp }
        });
        // From the 5th wrong password on, say the account is locked. The same
        // answer whether or not the email has an account.
        if (locked || (await failedCount()) >= LOCK_AFTER) {
          return res.status(429).json({ error: LOCKED_MESSAGE, locked: true });
        }
        // The same message either way: a wrong guess at the password
        // should not confirm the email is right.
        return res.status(401).json({ error: 'Incorrect email or password.' });
      }

      if (locked) {
        const code = String((req.body && req.body.otp) || '').trim();
        if (!code) {
          try {
            await emailOtp.requestCode(sql, guest.email, { purpose: 'locked' });
          } catch (e) {
            // e.g. "please wait 40 seconds" — the code already sent still works.
            return res.status(e.status || 500).json({ error: e.isUserFacing ? e.message : 'We could not send the code right now. Please try again.', otpRequired: true, maskedEmail: emailOtp.maskEmail(guest.email), ...(e.signinHelp ? { signinHelp: true } : {}) });
          }
          await logAudit(sql, {
            action: 'guest_login_otp_sent', success: true, actorType: 'guest', actorIdentifier: cleanEmail,
            targetType: 'guest', targetId: guest.id, metadata: { ip: clientIp }
          });
          return res.status(200).json({
            otpRequired: true, maskedEmail: emailOtp.maskEmail(guest.email),
            message: `Your account is locked after too many wrong passwords. Your password is correct — to finish signing in, enter the 6-digit code we just sent to ${emailOtp.maskEmail(guest.email)}.`
          });
        }
        const check = await emailOtp.checkCode(sql, guest.email, code);
        if (!check.ok) {
          await logAudit(sql, {
            action: 'guest_login', success: false, actorType: 'guest', actorIdentifier: cleanEmail,
            targetType: 'guest', targetId: guest.id, metadata: { reason: 'wrong_login_code', ip: clientIp }
          });
          return res.status(401).json({ error: check.error, otpRequired: true, maskedEmail: emailOtp.maskEmail(guest.email) });
        }
        // The code proves the inbox, which is what verification checks too.
        if (!guest.email_verified) {
          await sql`UPDATE guests SET email_verified = TRUE WHERE id = ${guest.id}`;
          guest = { ...guest, email_verified: true };
        }
      }

      if (!guest.email_verified) {
        await logAudit(sql, {
          action: 'guest_login', success: false, actorType: 'guest', actorIdentifier: cleanEmail,
          metadata: { reason: 'email_not_verified', ip: clientIp }
        });
        return res.status(403).json({
          error: 'Please verify your email before logging in — check your inbox for the link we sent.',
          requiresVerification: true
        });
      }

      const out = await signedIn(sql, guest);   // also un-pauses a paused account
      await logAudit(sql, {
        action: 'guest_login', success: true, actorType: 'guest', actorIdentifier: cleanEmail,
        targetType: 'guest', targetId: guest.id, metadata: { ip: clientIp, ...(locked ? { unlockedWithCode: true } : {}) }
      });

      return res.status(200).json(out);
    } catch (err) {
      if (err.suspended) return res.status(403).json({ error: err.message, suspended: true, signinHelp: true });
      console.error('guest-auth (login) error:', err);
      await logAudit(sql, {
        action: 'guest_login', success: false, actorType: 'guest', actorIdentifier: cleanEmail,
        metadata: { reason: 'server_error' }
      });
      return res.status(500).json({ error: 'Could not log you in right now. Please try again.' });
    }
  }

  return res.status(400).json({ error: 'Invalid request. mode must be "check-email", "signup", "login", or "resend-verification".' });
};
