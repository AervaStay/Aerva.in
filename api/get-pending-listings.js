// The Aerva mark on every email (api/_email-shell.js, owner 14 Nov 2026):
// requiring it brands everything this process sends.
require('./_email-shell');
// /api/get-pending-listings.js
// Powers admin.html. Every mode below except the four login/password
// ones needs a signed-in admin (email + password → session token in the
// Authorization header, checked against the admins row on every request
// — see _admin-auth.js) or the master x-admin-secret header (kept as a
// fallback and for creating admin accounts; wrong guesses are rate
// limited). All admins have the same permissions.
//
//   POST { adminSignOutEverywhere: true }
//        — ends every session of the signed-in admin, on every device
//          (raises admins.session_version).
//
//   POST { adminLogin: { email, password } }
//        — real admin login, no secret needed once an account exists.
//   POST { adminSignup: { email, password, name } }
//        — creates a real admin login. Requires x-admin-secret, not a
//          session — this is the one place the master secret still
//          matters day to day.
//   POST { adminForgotPassword: { email } }
//        — sends a password reset link if that email belongs to an
//          admin account, but responds identically either way (same
//          anti-enumeration approach as guest-auth.js).
//   POST { adminResetPassword: { resetToken, newPassword } }
//        — sets a new password from the emailed link, then logs the
//          admin straight in.
//
//   GET  — pending listings for review, as before.
//   POST { guestIdDecision: { reviewId, action, docType?, last4?, reason? } } — a guest's
//     ID sent to Aerva to check (_guest-verify.js); listed in ?verifications=1 as guestIds
//   GET ?verifications=1 — hosts with an Aadhaar or bank submission
//          awaiting review (pending_review), instead of pending listings.
//   GET ?disputes=1 — disputed security deposits awaiting an admin
//          decision (see resolveDispute below), instead of pending listings.
//   POST { verifyDocument: { hostId, field: 'aadhaar'|'bank', action:
//          'approve'|'reject', reason? } }
//        — the actual human check pending_review exists for: an admin
//          looking at the uploaded document (or bank details) and
//          approving or rejecting it. reason is required when rejecting.
//   POST { backgroundImages: [url, url, ...] }
//        — saves the admin's chosen homepage background photos. Kept in
//          this same file (rather than its own /api endpoint) to stay
//          under Vercel's Hobby-plan 12-serverless-function limit, and
//          because it's the same admin-secret gate either way. Uploading
//          the actual image files still goes through the existing
//          blob-upload.js first — this call only saves the resulting
//          URLs. An empty array clears the selection, and the homepage
//          falls back to using every listing's own cover photo instead
//          (see get-listings.js's ?siteBackground=1 mode, which is what
//          the homepage actually reads from).
//   POST { processDeposits: true }
//        — finds every security deposit past its 24-hour hold with no
//          dispute raised, and refunds each one in full to the guest's
//          original payment method via Razorpay. Admin-triggered by
//          design (a button in admin.html), not an unattended cron job —
//          this moves real money. Returns per-order results so a partial
//          failure is visible rather than silent.
//   POST { resolveDispute: { orderId, compensationAmount } }
//        — an admin's decision on a disputed deposit: compensationAmount
//          (capped at the deposit itself) is recorded against the order
//          for the host's payout, and whatever's left of the deposit is
//          refunded to the guest the same way processDeposits does.
//   GET ?liveListings=1
//        — every listing that has ever gone live (status IN ('approved',
//          'blocked', 'removed')), for the admin's moderation view.
//          Pending/rejected submissions aren't included here — those are
//          the default GET's job.
//   POST { setListingStatus: { listingId, action, reason? } }
//        — admin moderation of an already-approved listing. action is
//          one of:
//            'block'   approved -> blocked (reversible; e.g. a quality
//                      or policy concern worth pausing over)
//            'unblock' blocked  -> approved
//            'remove'  approved or blocked -> removed (a more final
//                      takedown, but still reversible if needed)
//            'restore' removed  -> approved
//          reason is optional free text, shown to the host by email and
//          saved so the admin panel can show why a listing is down.
//          Both 'blocked' and 'removed' are equally hidden from guests
//          (get-listings.js only shows status = 'approved') — this never
//          deletes the row, so existing orders/reviews on it are
//          untouched. The host is emailed either way, best-effort.
//
// Requires a site_settings table:
//   CREATE TABLE IF NOT EXISTS site_settings (
//     key TEXT PRIMARY KEY,
//     value JSONB NOT NULL,
//     updated_at TIMESTAMPTZ DEFAULT now()
//   );
//
// processDeposits and resolveDispute both call the Razorpay Refunds API
// (razorpay.payments.refund) — make sure this has been tested against a
// real Razorpay test-mode payment before relying on it in production.

require('./_env'); // production vs UAT safety rails — must load first
const { helpLine } = require('./_help-link');
const { neon } = require('@neondatabase/serverless');
const { listRemovals, restoreRemoval, checkPhoto } = require('./_photo-guard');
const { judgeLocation, flaggedPhotoLocations } = require('./_photo-location');
const Razorpay = require('razorpay');
const bcrypt = require('bcryptjs');
const { logAudit, adminContext, requestContext } = require('./_audit-log');
const { createPayoutRows, markPayoutSent, razorpayxReady, attemptPayout, createDepositCompensationPayout, refreshTds } = require('./_payouts');
const { disputesForAdmin, decideDispute, REASONS: DISPUTE_REASONS } = require('./_stay-disputes');
const support = require('./_support');
const lookup = require('./_admin-lookup');
const migrations = require('./_migrations');

// occasion_overrides rows → the shape aerva-occasions.js merges over its
// own table. A row carries only what DIFFERS from the code, so a null
// column means "leave the file's value alone" rather than "set it to
// nothing" — hence the explicit null checks rather than a spread.
function occasionOverrides(rows) {
  const out = {};
  for (const r of rows || []) {
    const o = {};
    if (r.dates && Object.keys(r.dates).length) o.dates = r.dates;
    if (r.off) o.off = true;
    if (r.accent) o.accent = r.accent;
    if (r.wash) o.wash = r.wash;
    if (r.before_days != null) o.before = r.before_days;
    if (r.after_days != null) o.after = r.after_days;
    if (r.effect) o.effect = r.effect;
    if (r.strength) o.strength = r.strength;
    if (r.greeting) o.greeting = r.greeting;
    if (r.greeting_off) o.greetingOff = true;
    out[r.id] = o;
  }
  return out;
}
const actions = require('./_support-actions');
const priceReview = require('./_price-review');
const { ENV: AERVA_ENV, IS_UAT: IS_UAT_ENV } = require('./_env');
const safety = require('./_data-safety');
const { executePolicyCancellation } = require('./_cancellations');
const bankCheck = require('./_bank-check');
const { safeRefund } = require('./_refunds');
const { releaseDueDeposits, notifyDepositDispute } = require('./_deposits');
const { encryptField, decryptField, isEncrypted, encryptionReady, readableForAdmin, keyOpens, maskAccount, maskPan, UNREADABLE } = require('./_secure-fields');
const { getClientIp, countRecentAttempts } = require('./_rate-limit');
const { convertInrToForeignSubunit, ZERO_DECIMAL_CURRENCIES, refundSubunitForInr } = require('./_currency');
const { createToken, verifyToken, secretMatches } = require('./_approval-token');
const { adminSessionActive, sessionExtra, bumpSessionVersion, checkAdminSecret } = require('./_admin-auth');
const { REVIEW_POLICY, CONFLICT_CHECKS, REVIEW_WINDOW_DAYS, publicationState, reviewPhotosOut } = require('./_review-policy');
const { describeLadders, guestTier, hostTier, reviewScore, weakestFactor,
        REVIEW_FACTORS, GUEST_FACTORS, HOST_TIERS, GUEST_TIERS,
        bookingValueBand, QUALIFYING_BOOKING_MIN,
        propertyTier, propertyFlag, PROPERTY_TIERS, propertyCutoffs } = require('./_tiers');
const { tierHistoryFor, requestTierRecompute } = require('./_tier-history');
const { COMPLIANCE_CHECKS, enforceComplianceDeadlines, runComplianceScan } = require('./_compliance');
const { sanitizeBody } = require('./_plain-text');

const sql = neon(process.env.DATABASE_URL);
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});
const BACKGROUND_IMAGES_KEY = 'homepage_background_images';

// Razorpay's SDK rejects with { statusCode, error: { code, description } }
// rather than an Error, so err.message is usually undefined — which is
// why a failed refund only ever reached the admin as a generic "could not
// resolve". This pulls out the reason Razorpay actually gave. Admin-only
// endpoint, so showing it is safe and is what makes a failure fixable.
function razorpayErrorMessage(err) {
  const d = err && err.error && (err.error.description || err.error.reason);
  if (d) return `Razorpay: ${d}`;
  if (err && err.message) return err.message;
  return 'Razorpay did not accept the refund.';
}
const ADMIN_SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000; // 30 days — same as guest sessions
const ADMIN_RESET_LINK_LIFETIME_MS = 60 * 60 * 1000; // 1 hour — same reasoning as guest-auth.js's password reset link
// Letting someone back onto the team: their old password is made unusable,
// so this is the only way back in, and it is deliberately short (owner,
// 14 Nov 2026). Taking them off again raises session_version, which kills
// the link whether or not the two hours have run out.
const ADMIN_BACK_LINK_LIFETIME_MS = 2 * 60 * 60 * 1000;
const BCRYPT_ROUNDS = 12; // matches guest-auth.js exactly
const SITE_BASE = 'https://aerva.in';
// Keep this in sync with whatever your actual admin page filename is —
// see the note near the top of admin.html about why it's an obscure,
// randomly-generated name rather than the guessable "admin.html".
const ADMIN_PAGE_PATH = 'admin-e75a6e8cd0cf8f34bc57cf65.html';

async function sendAdminPasswordResetEmail(admin, resetTok, invite = null) {
  if (!process.env.RESEND_API_KEY) {
    console.error('RESEND_API_KEY not set — admin cannot receive their password reset link.');
    return; // same "fail quietly, log loudly" approach as guest-auth.js's version — never reveals send failures to the caller
  }
  const link = `${SITE_BASE}/${ADMIN_PAGE_PATH}?resetToken=${resetTok}`;
  const html = `
    <div style="font-family:sans-serif; max-width:480px;">
      ${invite && invite.back ? `<h2 style="font-family:Georgia,serif;">You are back on the Aerva team</h2>
      <p>${invite.by ? invite.by + ' has put you' : 'You have been put'} back on the Aerva team as <strong>${invite.role}</strong>.</p>
      <p>Your old password no longer works. Choose a new one with the link below — <strong>it expires in ${invite.hours || 2} hours</strong>, and it is the only way back in.</p>
      <p><a href="${link}" style="background:#1c1a17; color:#f4eadc; padding:12px 24px; text-decoration:none; display:inline-block;">Choose my password</a></p>
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">If the two hours run out, ask a super admin to put you back on the team again — “Forgot password” will not work until you have set a password with a link like this one.</p>` : invite ? `<h2 style="font-family:Georgia,serif;">You have been added to Aerva Admin</h2>
      <p>${invite.by ? invite.by + ' added you' : 'You have been added'} to the Aerva team as <strong>${invite.role}</strong>. Click below to choose your password and sign in. This link expires in 3 days.</p>
      <p><a href="${link}" style="background:#1c1a17; color:#f4eadc; padding:12px 24px; text-decoration:none; display:inline-block;">Choose my password</a></p>
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">If the link has expired, use “Forgot password” on the admin login page.</p>` : `<h2 style="font-family:Georgia,serif;">Reset your admin password</h2>
      <p>Click below to choose a new password for your Aerva admin account. This link expires in 1 hour.</p>
      <p><a href="${link}" style="background:#1c1a17; color:#f4eadc; padding:12px 24px; text-decoration:none; display:inline-block;">Reset Password</a></p>
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">If you didn't request this, you can safely ignore this email — your password won't change unless you click the link above and set a new one.</p>`}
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
      to: admin.email,
      subject: invite && invite.back ? 'You are back on the Aerva team — set your password' : invite ? 'You have been added to Aerva Admin' : 'Reset your Aerva admin password',
      html
    })
  });
  if (!res.ok) {
    let detail;
    try { detail = await res.json(); } catch { detail = { message: res.statusText }; }
    console.error('Resend send failed (admin password reset):', res.status, detail);
  }
}

// ---- "Your Aerva Admin access has changed" ----
// Owner, 14 Nov 2026: "I changed the Roles in admin account, I didn't
// receive any email because I didn't login yet first time. Ideally, user
// should get an email and then first time asked to setup password."
//
// Two versions of the same news. Someone who already has a password is
// told what changed and signs in as usual — no link, because an
// unsolicited password link in an ordinary notification is exactly the
// shape of a phishing email. Someone who has never set one gets the link,
// because without it the role is something they cannot reach.
async function sendAdminRoleChangedEmail(changed, { by, link } = {}) {
  if (!process.env.RESEND_API_KEY) {
    console.error('RESEND_API_KEY not set — admin cannot be told their role changed.');
    return;
  }
  const who = by ? `${by} has changed` : 'A super admin has changed';
  const html = `
    <div style="font-family:sans-serif; max-width:480px;">
      <h2 style="font-family:Georgia,serif;">Your Aerva Admin access has changed</h2>
      <p>${who} what you can do in Aerva Admin. You are now <strong>${changed.to}</strong>${changed.from ? ` (you were ${changed.from})` : ''}.</p>
      ${link ? `<p>You have not set a password yet, so you cannot sign in. Choose one below and you are in. <strong>This link expires in 3 days.</strong></p>
      <p><a href="${link}" style="background:#1c1a17; color:#f4eadc; padding:12px 24px; text-decoration:none; display:inline-block;">Choose my password</a></p>
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">If the link has expired, use “Forgot password” on the admin login page.</p>`
      : `<p>Sign in as usual at the admin page — you will be asked to sign in again, as any change to access ends your current session.</p>
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">If you were not expecting this, reply to this email and tell us.</p>`}
    </div>
  `;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Aerva <hello@aerva.in>',
      to: changed.email,
      subject: link ? 'Your Aerva Admin access has changed — set your password' : 'Your Aerva Admin access has changed',
      html
    })
  });
  if (!res.ok) {
    let detail;
    try { detail = await res.json(); } catch { detail = { message: res.statusText }; }
    console.error('Resend send failed (admin role changed):', res.status, detail);
  }
}

// Tells a host their listing's visibility changed — used by both
// block/remove and unblock/restore. Never thrown on failure: a host not
// getting the email shouldn't undo a moderation action that's already
// taken effect. Same "log loudly, fail quietly" pattern as every other
// Resend call in this codebase.
async function sendListingStatusEmail(listing, action, reason) {
  if (!process.env.RESEND_API_KEY) {
    console.error('RESEND_API_KEY not set — host will not be notified of listing status change.');
    return;
  }
  const copy = {
    block: {
      subject: `Your Aerva listing has been paused: ${listing.property_name}`,
      heading: 'Your listing has been paused',
      body: `Your listing <strong>${listing.property_name}</strong> has been temporarily taken off Aerva and is no longer visible to guests.`,
    },
    remove: {
      subject: `Your Aerva listing has been removed: ${listing.property_name}`,
      heading: 'Your listing has been removed',
      body: `Your listing <strong>${listing.property_name}</strong> has been removed from Aerva and is no longer visible to guests.`,
    },
    unblock: {
      subject: `Your Aerva listing is live again: ${listing.property_name}`,
      heading: 'Your listing is live again',
      body: `Good news — your listing <strong>${listing.property_name}</strong> is visible to guests on Aerva again.`,
    },
    restore: {
      subject: `Your Aerva listing is live again: ${listing.property_name}`,
      heading: 'Your listing is live again',
      body: `Good news — your listing <strong>${listing.property_name}</strong> has been restored and is visible to guests on Aerva again.`,
    },
  }[action];
  if (!copy) return;

  const reasonBlock = reason
    ? `<p style="background:#f4eadc; padding:14px 16px; margin-top:16px;"><strong>Note from Aerva:</strong> ${reason}</p>`
    : '';
  const html = `
    <div style="font-family:sans-serif; max-width:480px;">
      <h2 style="font-family:Georgia,serif;">${copy.heading}</h2>
      <p>${copy.body}</p>
      ${reasonBlock}
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">${helpLine({ category: 'listing_photos', listing: listing.id }, 'Questions about this?')}</p>
    </div>
  `;
  const emailRes = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to: listing.host_email, subject: copy.subject, html })
  }).catch(err => {
    console.error('Resend request failed (listing status change):', err);
    return null;
  });
  if (!emailRes) return; // network/DNS-level failure — never let this bubble up and mask a successful status change
  if (!emailRes.ok) {
    let detail;
    try { detail = await emailRes.json(); } catch { detail = { message: emailRes.statusText }; }
    console.error('Resend send failed (listing status change):', emailRes.status, detail);
  }
}

// ======================================================================
// Identity documents: review, then erase
// ======================================================================
// Aadhaar: only the OUTCOME is kept. An admin sees the document once,
// while reviewing; approving or rejecting deletes the file from Blob
// storage and clears the link. What stays: the status, any rejection
// reason, and the audit log entry.
//
// PAN: the NUMBER is kept, encrypted (_secure-fields.js), because TDS
// under section 194-O needs it; the uploaded PAN card IMAGE is deleted on
// review exactly like an Aadhaar document.
//
// Returns true only when the file is really gone (or there was none). If
// Blob deletion fails the URL is kept, so purgeReviewedIdDocuments can try
// again later — clearing it would leave the file online with nothing
// pointing at it to delete it by.
async function deleteUploadedDocument(url) {
  if (!url) return { ok: true };
  try {
    const { del } = require('@vercel/blob');
    await del(url);
    return { ok: true };
  } catch (err) {
    console.error('Could not delete identity document from Blob (kept for retry):', err.message);
    return { ok: false, reason: String(err.message || 'Blob deletion failed').slice(0, 200) };
  }
}

async function eraseHostIdDocument(hostId, field) {
  const rows = await sql`SELECT aadhaar_document_url, pan_document_url FROM hosts WHERE id = ${hostId}`;
  const h = rows[0];
  if (!h) return { erased: false, reason: 'Host not found' };
  if (field === 'aadhaar') {
    const d = await deleteUploadedDocument(h.aadhaar_document_url);
    if (d.ok) await sql`UPDATE hosts SET aadhaar_document_url = NULL WHERE id = ${hostId}`;
    return { erased: d.ok, reason: d.reason };
  }
  if (field === 'pan') {
    // The card image goes; the (encrypted) number stays for TDS.
    const d = await deleteUploadedDocument(h.pan_document_url);
    if (d.ok) await sql`UPDATE hosts SET pan_document_url = NULL WHERE id = ${hostId}`;
    return { erased: d.ok, reason: d.reason };
  }
  return { erased: true };
}

module.exports = async (req, res) => {
  // Typed text can never become markup — see _plain-text.js.
  sanitizeBody(req);

  const allowedOrigin = 'https://aerva.in';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-secret, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ---- Board of Directors: the decision link from the email (_board.js) ----
  // Public, but only with a signed link made for one director. GET shows
  // the request with Approve / Decline; the buttons POST back here.
  if ((req.method === 'GET' && req.query.boardDecision) || (req.method === 'POST' && req.body && req.body.boardToken)) {
    try {
      const B = require('./_board');
      const html = req.method === 'GET' ? await B.decisionPage(sql, String(req.query.boardDecision)) : await B.decide(sql, String(req.body.boardToken), String(req.body.boardVote || ''));
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('X-Robots-Tag', 'noindex');
      return res.status(200).send(html);
    } catch (err) {
      console.error('board decision failed:', err);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(500).send('<p style="font-family:sans-serif">Something went wrong. Please try the link again in a minute.</p>');
    }
  }

  // ---- Admin login (real email + password, no secret needed) ----
  // Deliberately runs BEFORE the auth gate below — this is how an admin
  // gets in without already having a session or the master secret.
  if (req.method === 'POST' && req.body && req.body.adminLogin) {
    try {
      const { email, password } = req.body.adminLogin;
      const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
      if (!cleanEmail || !password) {
        return res.status(400).json({ error: 'Please enter your email and password.' });
      }
      // Rate limited like guest login. Without it, this form — the one
      // that opens the whole admin tool — could be guessed at without
      // limit. Checked before bcrypt, so a flood costs nothing to refuse.
      const clientIp = getClientIp(req);
      const failedForEmail = await countRecentAttempts(sql, {
        action: 'admin_login', windowMinutes: 15, byActor: cleanEmail, onlyFailures: true
      });
      const attemptsFromIp = await countRecentAttempts(sql, {
        action: 'admin_login', windowMinutes: 15, byIp: clientIp, onlyFailures: false
      });
      if (failedForEmail >= 5 || attemptsFromIp >= 20) {
        await logAudit(sql, {
          action: 'admin_login_blocked', success: false, actorType: 'admin', actorIdentifier: cleanEmail, ...requestContext(req),
          metadata: { reason: failedForEmail >= 5 ? 'too_many_failures' : 'ip_rate_limited', ip: clientIp }
        });
        return res.status(429).json({ error: 'Too many sign-in attempts. Please wait 15 minutes and try again.' });
      }

      const rows = await sql`SELECT id, email, password_hash, name, to_jsonb(a)->>'removed_at' AS removed_at FROM admins a WHERE email = ${cleanEmail}`;
      const admin = rows[0];
      // Same timing-safe pattern as guest-auth.js: always run bcrypt.compare,
      // even against a dummy hash for a non-existent account, so a wrong
      // email can't be distinguished from a wrong password by response time.
      const DUMMY_HASH = '$2a$12$CwTycUXWue0Thq9StjUM0uJ8yqxbwmkQ.6qhg0OSyMH0RfaOOKKae';
      const passwordMatches = await bcrypt.compare(password, admin && admin.password_hash ? admin.password_hash : DUMMY_HASH);
      if (!admin || !passwordMatches) {
        await logAudit(sql, {
          action: 'admin_login', success: false, actorType: 'admin', actorIdentifier: cleanEmail, ...requestContext(req),
          metadata: { reason: !admin ? 'no_such_account' : 'wrong_password', ip: clientIp }
        });
        return res.status(401).json({ error: 'Incorrect email or password.' });
      }
      // Taken off the team (2026-11-12-05): the account stays for the record,
      // but it is no longer a way in. Said plainly rather than as a wrong
      // password — they know their password is right.
      if (admin.removed_at) {
        await logAudit(sql, { action: 'admin_login', success: false, actorType: 'admin', actorIdentifier: cleanEmail, ...requestContext(req),
          targetType: 'admin', targetId: admin.id, metadata: { reason: 'removed_from_team', ip: clientIp } });
        return res.status(403).json({ error: 'This account is no longer on the Aerva team.' });
      }
      const sessionToken = createToken(admin.id, 'admin-session', ADMIN_SESSION_LIFETIME_MS, await sessionExtra(sql, admin.id));
      // Signing in proves the password works, so this account is no longer
      // one that has never been able to get in. Only ever set once, so a
      // later sign-in does not keep rewriting it.
      try { await sql`UPDATE admins SET password_set_at = COALESCE(password_set_at, now()) WHERE id = ${admin.id}`; }
      catch (e) { /* before 2026-11-14-09 */ }
      await logAudit(sql, {
        action: 'admin_login', success: true, actorType: 'admin', actorIdentifier: cleanEmail, ...requestContext(req),
        targetType: 'admin', targetId: admin.id, metadata: { ip: clientIp }
      });
      return res.status(200).json({ sessionToken, admin: { id: admin.id, email: admin.email, name: admin.name } });
    } catch (err) {
      console.error('get-pending-listings (adminLogin) error:', err);
      return res.status(500).json({ error: 'Could not log you in right now. Please try again.' });
    }
  }

  // ---- Create a new admin account ----
  // Gated by ADMIN_SECRET itself, not a session — this is the one place
  // the shared secret still matters day to day: proving you're allowed
  // to create a real login, whether for yourself the first time or for
  // a second admin later. Not reachable with just an admin-session token.
  if (req.method === 'POST' && req.body && req.body.adminSignup) {
    const secret = await checkAdminSecret(sql, req, 'get-pending-listings');
    if (secret.limited) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    if (!secret.ok) {
      return res.status(401).json({ error: 'The master password does not match. Please check it and try again.' });
    }
    try {
      const { email, password, name } = req.body.adminSignup;
      const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
      if (!cleanEmail || !cleanEmail.includes('@')) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }
      if (!password || password.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters.' });
      }
      const existing = await sql`SELECT id FROM admins WHERE email = ${cleanEmail}`;
      if (existing[0]) {
        return res.status(409).json({ error: 'An admin account with this email already exists — log in instead.' });
      }
      const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
      const inserted = await sql`
        INSERT INTO admins (email, password_hash, name)
        VALUES (${cleanEmail}, ${passwordHash}, ${name || null})
        RETURNING id, email, name
      `;
      // A new team member starts as a customer representative (an admin
      // changes it in Admin → Team), unless there is no admin at all yet.
      let role = 'agent';
      try {
        const admins = (await sql`SELECT count(*)::int AS n FROM admins a WHERE id <> ${inserted[0].id} AND COALESCE(to_jsonb(a)->>'role', 'admin') = 'admin'`)[0].n;
        const asked = req.body.adminSignup.role;
        role = admins === 0 ? 'admin' : (['admin', 'reviewer', 'agent'].includes(asked) ? asked : 'agent');
        await sql`UPDATE admins SET role = ${role} WHERE id = ${inserted[0].id}`;
      } catch (e) { role = 'admin'; /* before the roles update: everyone is an admin */ }
      inserted[0].role = role;
      await logAudit(sql, {
        action: 'admin_account_created', success: true, actorType: 'admin', actorIdentifier: cleanEmail, ...requestContext(req),
        targetType: 'admin', targetId: inserted[0].id, metadata: { role }
      });
      return res.status(200).json({ success: true, admin: inserted[0] });
    } catch (err) {
      console.error('get-pending-listings (adminSignup) error:', err);
      return res.status(500).json({ error: 'Could not create the admin account right now. Please try again.' });
    }
  }

  // ---- Admin forgot password ----
  // Same anti-enumeration approach as guest-auth.js's version: identical
  // response whether or not the email belongs to a real admin account.
  if (req.method === 'POST' && req.body && req.body.adminForgotPassword) {
    try {
      const { email } = req.body.adminForgotPassword;
      const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
      if (!cleanEmail || !cleanEmail.includes('@')) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }
      // Each request is logged (whether or not the account exists) so it
      // can be rate limited; otherwise this sends Aerva-branded email to
      // any admin address as often as a script likes. Over the limit it
      // still answers the same generic success, so it reveals nothing.
      const clientIp = getClientIp(req);
      const recentFromIp = await countRecentAttempts(sql, {
        action: 'admin_password_reset_attempt', windowMinutes: 60, byIp: clientIp, onlyFailures: false
      });
      await logAudit(sql, {
        action: 'admin_password_reset_attempt', success: true, actorType: 'admin', actorIdentifier: cleanEmail, ...requestContext(req),
        metadata: { ip: clientIp }
      });
      if (recentFromIp >= 5) return res.status(200).json({ success: true });

      const rows = await sql`SELECT id, email, to_jsonb(a)->>'removed_at' AS removed_at FROM admins a WHERE email = ${cleanEmail}`;
      const admin = rows[0] && !rows[0].removed_at ? rows[0] : null;
      if (admin) {
        const resetTok = createToken(admin.id, 'admin-password-reset', ADMIN_RESET_LINK_LIFETIME_MS, await sessionExtra(sql, admin.id));
        await sendAdminPasswordResetEmail(admin, resetTok);
        await logAudit(sql, {
          action: 'admin_password_reset_requested', success: true, actorType: 'admin', actorIdentifier: cleanEmail, ...requestContext(req),
          targetType: 'admin', targetId: admin.id
        });
      }
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('get-pending-listings (adminForgotPassword) error:', err);
      return res.status(200).json({ success: true }); // still the same generic response — see note above
    }
  }

  // ---- Admin reset password (from the emailed link) ----
  if (req.method === 'POST' && req.body && req.body.adminResetPassword) {
    try {
      const { resetToken, newPassword } = req.body.adminResetPassword;
      if (!resetToken) {
        return res.status(400).json({ error: 'This reset link is incomplete. Please request a new one.' });
      }
      if (!newPassword || newPassword.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters.' });
      }
      const payload = verifyToken(resetToken);
      if (!payload || payload.action !== 'admin-password-reset') {
        return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
      }
      // Off the team: no password is set and no session is handed out,
      // whatever link they are holding (owner, 14 Nov 2026). Sign-in and
      // "Forgot password" already refuse them; this was the way round.
      // Raising session_version on removal kills the link as well, so this
      // is the second lock on the same door rather than the only one.
      const whoRows = await sql`SELECT to_jsonb(a)->>'removed_at' AS removed_at FROM admins a WHERE a.id = ${payload.listingId}`;
      if (whoRows[0] && whoRows[0].removed_at) {
        return res.status(403).json({ error: 'This account is no longer on the Aerva team.' });
      }
      // A link works once: choosing a password raises the account's session
      // version (below), and a link carries the version it was made under.
      // Without this an invite or reset email stayed usable for its whole
      // lifetime (3 days / 1 hour) by anyone who came across it later.
      let linkVersionNow = null;
      try { linkVersionNow = await require('./_admin-auth').adminSessionVersion(sql, payload.listingId); } catch (e) { linkVersionNow = null; }
      if (linkVersionNow !== null && (Number(payload.sv) || 0) !== linkVersionNow) {
        return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
      }
      const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
      let rows;
      try {
        // From here on this account has a password of its own, so a change
        // to its access is a notification, not an invitation to set one.
        rows = await sql`
          UPDATE admins SET password_hash = ${passwordHash}, password_set_at = now() WHERE id = ${payload.listingId}
          RETURNING id, email, name
        `;
      } catch (e) {
        // Before 2026-11-14-09 there is no such column.
        rows = await sql`
          UPDATE admins SET password_hash = ${passwordHash} WHERE id = ${payload.listingId}
          RETURNING id, email, name
        `;
      }
      const admin = rows[0];
      if (!admin) return res.status(404).json({ error: 'Account not found.' });
      // A new password ends every older session (whoever knew the old one
      // is signed out too). Before the migration there is nothing to raise.
      try { await bumpSessionVersion(sql, admin.id); } catch (e) { console.error('admin reset: sessions not ended:', e.message); }

      // Same convenience as the guest-facing version: one click both
      // resets the password and logs the admin straight in.
      const sessionToken = createToken(admin.id, 'admin-session', ADMIN_SESSION_LIFETIME_MS, await sessionExtra(sql, admin.id));
      await logAudit(sql, {
        action: 'admin_password_reset_completed', success: true, actorType: 'admin', actorIdentifier: admin.email, ...requestContext(req),
        targetType: 'admin', targetId: admin.id
      });
      return res.status(200).json({ sessionToken, admin: { id: admin.id, email: admin.email, name: admin.name } });
    } catch (err) {
      console.error('get-pending-listings (adminResetPassword) error:', err);
      return res.status(500).json({ error: 'Could not reset your password right now. Please try again.' });
    }
  }

  // ---- Everything else requires either a valid admin session OR the
  // master secret (kept working so nothing already relying on it breaks) ----
  // The session is checked against the admins row every time, so a
  // deleted admin or "Sign out everywhere" takes effect at once.
  const authHeader = req.headers['authorization'] || '';
  const sessionToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const tokenPayload = sessionToken ? verifyToken(sessionToken) : null;
  const hasValidSession = await adminSessionActive(sql, tokenPayload);
  const sessionPayload = hasValidSession ? tokenPayload : null;
  let hasValidSecret = false;
  if (!hasValidSession) {
    const secret = await checkAdminSecret(sql, req, 'get-pending-listings');
    if (secret.limited) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    hasValidSecret = secret.ok;
  }
  if (!hasValidSession && !hasValidSecret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  // Named on every admin action below: the signed-in admin's email and id,
  // plus the IP and device the request came from (see _audit-log.js).
  const ADMIN_AUDIT = await adminContext(sql, req, sessionPayload, hasValidSecret);
  const ADMIN_ACTOR = ADMIN_AUDIT.actorIdentifier;

  // ---- Roles (_support-actions.js): admin / reviewer / customer representative ----
  // A representative or reviewer reaches only Support, Lookup and Approvals;
  // anything else answers 403 here, whatever the page shows.
  const ADMIN_ROLE = await actions.roleOf(sql, sessionPayload, hasValidSecret);
  // Worked out once, lazily, for the handlers that need it.
  let _isSuper = null;
  const isSuperNow = async () => {
    if (_isSuper !== null) return _isSuper;
    if (hasValidSecret && !sessionPayload) { _isSuper = true; return true; }
    try { _isSuper = await actions.isSuper(sql, Number((sessionPayload || {}).listingId) || 0); }
    catch (err) { _isSuper = false; }
    return _isSuper;
  };
  // RULE 1 (owner, 14 Nov 2026): "CR cant refund, neither Reviewer - Only
  // super admin can." Checked before anything else, on every request, so a
  // direct money route cannot be reached by a role that merely holds the
  // tab it lives on — nor by a plain Admin.
  try {
    const moved = await require('./_money-gate').check(req, { isSuper: await isSuperNow(), sql });
    if (moved) {
      await logAudit(sql, { action: 'money_move_by_super_admin', success: true, actorType: 'admin',
        actorIdentifier: ADMIN_ACTOR, targetType: 'request', targetId: null, metadata: { key: moved }, ...ADMIN_AUDIT }).catch(() => {});
    }
  } catch (err) {
    if (err.isUserFacing) {
      await logAudit(sql, { action: 'money_move_refused', success: false, actorType: 'admin',
        actorIdentifier: ADMIN_ACTOR, targetType: 'request', targetId: null,
        metadata: { role: ADMIN_ROLE, keys: Object.keys(req.body || {}) }, ...ADMIN_AUDIT }).catch(() => {});
      return res.status(err.status).json({ error: err.message });
    }
    throw err;
  }
  if (!(await actions.allowedFor(sql, ADMIN_ROLE, req))) {
    return res.status(403).json({ error: `Your role (${actions.ROLES[ADMIN_ROLE] || 'none'}) cannot do this. Ask an admin.`, role: ADMIN_ROLE });
  }
  const ADMIN_ME = { id: sessionPayload ? Number(sessionPayload.listingId) : 0, email: ADMIN_ACTOR, role: ADMIN_ROLE };

  // WHO OWNS IT (owner, 14 Nov 2026): a representative may not act on
  // another representative's request, and a reviewer may not act on a
  // proposal another reviewer has already decided. A super admin stands
  // outside both, because somebody has to be able to unstick a request
  // when a person is away. See _ownership.js.
  try {
    // decides: may this role decide proposals? Read from the role's tabs
    // and not from the word 'reviewer', because the owner can create roles
    // and call them anything (see _ownership.js).
    let decides = ADMIN_ROLE === 'admin' || ADMIN_ROLE === 'reviewer';
    try {
      const roles = require('./_roles');
      if (await roles.ready(sql)) decides = (await roles.tabsFor(sql, ADMIN_ROLE)).includes('approvals_decide');
    } catch (err) { /* older database: the role names stand in */ }
    // Carried on ADMIN_ME from here on: a super admin self-approves
    // non-money actions and is not held by rule 3 (owner, 14 Nov 2026).
    // Everything downstream reads it from the one place.
    ADMIN_ME.isSuper = await isSuperNow();
    await require('./_ownership').check(sql, req, {
      id: ADMIN_ME.id, email: ADMIN_ACTOR, role: ADMIN_ROLE, decides, isSuper: ADMIN_ME.isSuper
    });
  } catch (err) {
    if (err.isUserFacing) {
      await logAudit(sql, { action: 'acted_on_someone_elses', success: false, actorType: 'admin',
        actorIdentifier: ADMIN_ACTOR, targetType: 'request', targetId: null,
        metadata: { role: ADMIN_ROLE, keys: Object.keys(req.body || {}) }, ...ADMIN_AUDIT }).catch(() => {});
      return res.status(err.status).json({ error: err.message });
    }
    throw err;
  }

  // GET ?adminMe=1 — who is signed in, and their role (the page shows only what it allows)
  if (req.method === 'GET' && req.query.adminMe === '1') {
    const me = await actions.me(sql, sessionPayload, ADMIN_ROLE);
    // Two things have been called "super admin": the Data safety list in
    // the environment, and the admins.super_admin column the owner manages
    // in Admin -> Team. Sign-off goes by the column (or the list), the same
    // check actions.isSuper makes on the server, so the buttons show for
    // exactly the people the server will let act (owner, 14 Nov 2026).
    let canSignOff = false;
    try { canSignOff = await actions.isSuper(sql, ADMIN_ME.id); } catch (err) { /* older database */ }
    return res.status(200).json({ ...me, superAdmin: safety.isSuperAdmin(ADMIN_AUDIT), canSignOff });
  }

  // ---- Company portal (company-8d9f6ed07893f62c535661cd.html, _company.js) ----
  // ---- Bookings on or off for the whole site (owner, 8 Dec 2026) ----
  // GET ?bookingsSwitch=1 (any admin) · POST { bookingsSwitch: { open, message } } (super admin only).
  if ((req.method === 'GET' && req.query.bookingsSwitch === '1') || (req.method === 'POST' && req.body && req.body.bookingsSwitch)) {
    const BS = require('./_bookings-switch');
    try {
      if (req.method === 'GET') return res.status(200).json(Object.assign(await BS.get(sql, { fresh: true }), { superAdmin: await isSuperNow() }));
      if (!(await isSuperNow())) return res.status(403).json({ error: 'Only a super admin can turn bookings on or off.' });
      const b = req.body.bookingsSwitch;
      // Only an explicit on or off counts: a malformed request must never
      // stop every booking on the site (bad-input sweep, 17 Dec 2026).
      if (!b || typeof b !== 'object' || typeof b.open !== 'boolean') return res.status(400).json({ error: 'Choose whether bookings are open or closed.' });
      if (b.message != null && typeof b.message !== 'string') return res.status(400).json({ error: 'The message must be plain text.' });
      const out = await BS.set(sql, { open: b.open, message: b.message, by: ADMIN_ACTOR });
      await logAudit(sql, { action: out.open ? 'bookings_opened' : 'bookings_closed', success: true, actorType: 'admin', ...ADMIN_AUDIT,
        targetType: 'site', targetId: null, metadata: { message: out.message } });
      return res.status(200).json(Object.assign(out, { superAdmin: true }));
    } catch (err) {
      console.error('bookingsSwitch failed:', err);
      return res.status(500).json({ error: 'Could not change the bookings switch right now.' });
    }
  }
  // SUPER ADMIN ONLY (owner, 25 Nov 2026: "separate portal with Super Admin
  // having access only"). Plan to ₹1 crore, checklist, structure, people
  // (salaries), costs, growth, compliance. Anyone else gets 403.
  // GET ?company=1 · GET ?company=1&caPack=YYYY-MM
  // POST { companySave: { what, value } } · { employeeSave: {...} } · { employeeRemove: id }
  const companyAsk = (req.method === 'GET' && req.query.company === '1') ||
    (req.method === 'POST' && req.body && (req.body.companySave || req.body.employeeSave || req.body.employeeRemove));
  if (companyAsk) {
    const company = require('./_company');
    // WHICH TABS (owner, 8 Dec 2026: "I want specific tabs to be shown based
    // on role"). A super admin has every tab; anybody else the Company tabs
    // ticked on their role (Admin → Roles → "Company portal"). Each part is
    // sent and saved only with its tab: salaries only with People, the
    // board only with Board, and changing the board stays a super admin's.
    const superNow = await isSuperNow();
    const coTabs = await require('./_roles').companyTabsFor(sql, ADMIN_ROLE, superNow);
    const has = (t) => coTabs.includes(t);
    if (!coTabs.length) return res.status(403).json({ error: 'Your role has no Company portal tabs. A super admin can add them in Admin → Roles.', superAdmin: false });
    const refuse = (what) => res.status(403).json({ error: `Your role cannot change ${what}. Ask a super admin.` });
    try {
      if (req.method === 'GET') {
        if (req.query.caPack) {
          if (!has('co_compliance')) return refuse('the CA pack');
          return res.status(200).json(await company.caPack(sql, String(req.query.caPack)));
        }
        const B = require('./_board');
        let goLive = null; try { goLive = await require('./_data-safety').liveSince(sql); } catch (e) { goLive = null; }
        const all = await company.load(sql);
        // Without People: who is on the team (for Team structure and Growth),
        // never what they are paid or anything private about them.
        if (!has('co_people') && Array.isArray(all.employees)) {
          all.employees = all.employees.map(e => ({ id: e.id, emp_id: e.emp_id, name: e.name, title: e.title, department: e.department,
            manager_id: e.manager_id, status: e.status, join_date: e.join_date, employment_type: e.employment_type, location: e.location }));
        }
        return res.status(200).json({ ...all, board: has('co_board') ? await B.getBoard(sql) : null,
          boardRequests: has('co_board') ? (await B.listRequests(sql)).slice().reverse() : [],
          liveSince: goLive, hostMode: (await require('./_rates').hostRules(sql)).mode, superAdmin: superNow, tabs: coTabs, me: { email: ADMIN_ACTOR } });
      }
      const b = req.body;
      // Each save belongs to one tab.
      const SAVE_TAB = { plan: 'co_crore', costs: 'co_costs', structure: 'co_structure', checklist: 'co_checklist', compliance: 'co_compliance', growth: 'co_growth' };
      if (b.companySave && b.companySave.what === 'board' && !superNow) return refuse('the board (only a super admin can)');
      if (b.companySave && b.companySave.what !== 'board' && !has(SAVE_TAB[String(b.companySave.what || '')] || '-')) return refuse('this part of the plan');
      if ((b.employeeSave || b.employeeRemove) && !has('co_people')) return refuse('People');
      if (b.companySave && b.companySave.what === 'board') {
        const saved = await require('./_board').saveBoard(sql, b.companySave.value || {});
        await logAudit(sql, { action: 'company_saved', success: true, actorType: 'admin', actorIdentifier: ADMIN_ACTOR,
          targetType: 'company', targetId: null, metadata: { what: 'board', members: saved.members.map(m => m.email) }, ...ADMIN_AUDIT }).catch(() => {});
        return res.status(200).json({ success: true, saved: 'board', board: saved });
      }
      if (b.companySave) {
        const out = await company.save(sql, String(b.companySave.what || ''), b.companySave.value);
        await logAudit(sql, { action: 'company_saved', success: true, actorType: 'admin', actorIdentifier: ADMIN_ACTOR,
          targetType: 'company', targetId: null, metadata: { what: out.saved }, ...ADMIN_AUDIT }).catch(() => {});
        return res.status(200).json({ success: true, ...out });
      }
      if (b.employeeSave) {
        const row = await company.saveEmployee(sql, b.employeeSave);
        await logAudit(sql, { action: b.employeeSave.id ? 'employee_updated' : 'employee_added', success: true, actorType: 'admin', actorIdentifier: ADMIN_ACTOR,
          targetType: 'employee', targetId: String(row.id), metadata: { empId: row.emp_id, status: row.status }, ...ADMIN_AUDIT }).catch(() => {});
        return res.status(200).json({ success: true, employee: row });
      }
      if (b.employeeRemove) {
        const id = Number(b.employeeRemove);
        const r = await sql`DELETE FROM hr_employees WHERE id = ${id} RETURNING emp_id, name`;
        if (!r.length) return res.status(404).json({ error: 'Not found.' });
        await logAudit(sql, { action: 'employee_removed', success: true, actorType: 'admin', actorIdentifier: ADMIN_ACTOR,
          targetType: 'employee', targetId: String(id), metadata: { empId: r[0].emp_id, name: r[0].name }, ...ADMIN_AUDIT }).catch(() => {});
        return res.status(200).json({ success: true });
      }
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      if (/hr_employees/.test(String(err.message))) return res.status(409).json({ error: 'Run the database update 2026-11-25-02 first (Admin → Database updates).' });
      console.error('company failed:', err);
      return res.status(500).json({ error: 'Could not do that just now.' });
    }
  }

  // ---- Data safety (_data-safety.js, _test-data.js): SUPER ADMIN ONLY ----
  // Backups, "Clear test data" (dummy only / from the beginning), restore,
  // go live. Anyone else — other admins included — gets 403, whatever they send.
  // GET ?dataSafety=1 · GET ?dataSafetyPreview=dummy|all
  // POST { dataSafetyBackup } · { dataSafetyPin: { action, keep?, backupId? } }
  //      { dataSafetyRun: { action, keep?, backupId?, pin, confirm } }
  const DS_KEYS = ['dataSafety', 'dataSafetyPreview', 'dataSafetySettle', 'dataSafetyBackup', 'dataSafetyPin', 'dataSafetyRun'];
  const dsAsked = DS_KEYS.some(k => (req.query && req.query[k] !== undefined) || (req.body && typeof req.body === 'object' && req.body[k] !== undefined));
  if (dsAsked) {
    if (!safety.isSuperAdmin(ADMIN_AUDIT)) {
      await logAudit(sql, { action: 'data_safety_refused', success: false, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'database', targetId: null, metadata: { environment: AERVA_ENV } }).catch(() => {});
      return res.status(403).json({ error: 'Only the super admin can use Data safety.' });
    }
    const testData = require('./_test-data');
    const live = await safety.liveSince(sql);
    // What a PIN covers, worked out on the server (never trusted from the page).
    const detailsFor = async (action, b) => {
      if (action === 'clear_dummy') {
        const k = await testData.settle(sql, b.keep || {});
        // realMoney only when switched on, so a PIN for the usual clear is unchanged.
        return { details: { guests: k.guests, listings: k.listings, orders: k.orders, ...(k.realMoney ? { realMoney: true } : {}) }, settled: k };
      }
      if (action === 'clear_all') return { details: { all: true }, all: await testData.previewAll(sql) };
      if (action === 'restore') return { details: { backupId: String(b.backupId || '') } };
      return { details: { goLive: true }, all: await testData.previewAll(sql, { includeLogs: true }) };
    };
    const allowedNow = (action) => {
      // Once live, nothing is cleared any more — neither option (owner, 9 Nov 2026).
      if ((action === 'clear_all' || action === 'clear_dummy') && live) throw Object.assign(new Error('Clearing data was switched off when Aerva went live.'), { isUserFacing: true, status: 403 });
      if (action === 'go_live' && live) throw Object.assign(new Error('Aerva is already live.'), { isUserFacing: true, status: 409 });
      // Going live starts the backups, so their keys must be in Vercel first.
      if (action === 'go_live' && !safety.neonCfg().ok) throw Object.assign(new Error('Before going live, add the backup keys in Vercel (Settings → Environment Variables): NEON_API_KEY, NEON_PROJECT_ID and NEON_BRANCH_ID — then redeploy and come back.'), { isUserFacing: true, status: 412 });
    };
    try {
      if (req.method === 'GET' && req.query.dataSafety === '1') {
        let backups = { configured: false, backups: [] };
        try { backups = await safety.listBackups(); } catch (e) { backups = { configured: true, backups: [], error: e.message }; }
        return res.status(200).json({ environment: AERVA_ENV, live, ownerEmail: safety.mask(safety.ownerEmail()), backups,
          actions: safety.ACTIONS, confirmWords: safety.CONFIRM_WORDS });
      }
      if (req.method === 'GET' && req.query.dataSafetyPreview) {
        allowedNow(req.query.dataSafetyPreview === 'all' ? 'clear_all' : 'clear_dummy');
        if (req.query.dataSafetyPreview === 'all') return res.status(200).json(await testData.previewAll(sql));
        return res.status(200).json(await testData.preview(sql));
      }
      // What a set of ticks would really keep and remove, once everything a
      // kept row needs is kept too (owner, 22 Nov 2026: quick choices —
      // only bookings, only listings, only accounts). Reads only.
      if (req.method === 'POST' && req.body.dataSafetySettle) {
        allowedNow('clear_dummy');
        return res.status(200).json(await testData.settle(sql, (req.body.dataSafetySettle || {}).keep || {}));
      }
      if (req.method === 'POST' && req.body.dataSafetyBackup) {
        const out = await safety.createBackup('manual');
        await logAudit(sql, { action: 'db_backup_created', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'database', targetId: null, metadata: { name: out.backup.name, pruned: out.pruned } });
        return res.status(200).json({ success: true, ...out });
      }
      if (req.method === 'POST' && req.body.dataSafetyPin) {
        const b = req.body.dataSafetyPin || {};
        const action = String(b.action || '');
        if (!safety.ACTIONS[action]) return res.status(400).json({ error: 'Choose what to do first.' });
        allowedNow(action);
        const d = await detailsFor(action, b);
        let summary = '';
        if (action === 'clear_dummy') {
          const r = d.settled.remove;
          summary = `<p><b>Will be deleted:</b> ${r.accounts} accounts, ${r.hosts} host profiles, ${r.listings} listings, ${r.bookings} bookings, with their messages, reviews, coupons and other records.<br>
            <b>Kept:</b> ${d.settled.guests.length} accounts, ${d.settled.listings.length} listings, ${d.settled.orders.length} bookings, admin logins, settings and the audit log.</p>`
            + (d.settled.realMoney ? `<p style="color:#a3402f;"><b>Bookings paid with real money are removed too</b> (${d.settled.realRemoved} of them), with their payments, refunds, payouts, TDS lines and requests. Razorpay keeps its own record of those payments; Aerva's Accounts and TDS reports will no longer show them.</p>` : '');
        } else if (action === 'clear_all') {
          summary = `<p><b>EVERYTHING will be deleted:</b> ${d.all.total} rows in ${d.all.tables.length} tables — every account, host, listing, booking, payment record, message and review, including bookings paid with real money. Aerva starts again from the beginning.<br>
            <b>Kept:</b> admin logins, settings, fee rates and the audit logs.</p>`;
        } else if (action === 'restore') {
          const list = await safety.listBackups();
          const bk = (list.backups || []).find(x => x.id === d.details.backupId);
          if (!bk) return res.status(404).json({ error: 'Choose a backup from the list.' });
          summary = `<p><b>The whole database will be replaced</b> by the backup <b>${safety.esc(bk.name)}</b>. Anything added since then disappears from the site — the current data is kept as its own backup first.</p>`;
        } else {
          summary = `<p><b>Aerva will be marked live, and EVERYTHING from before today is deleted:</b> ${d.all.total} rows in ${d.all.tables.length} tables — every account, host, listing, booking, payment record, message and review, <b>and every log</b> (audit log, admin log, job history), including bookings paid with real money.<br>
            <b>Every old backup is deleted too</b>, and a fresh first backup of the empty site is taken.<br>
            <b>Kept:</b> the admin accounts, as they are, and the site settings, fee rates and agreement texts.<br>
            Afterwards both "Clear" options are switched off for good and cannot be turned back on from Admin.</p>`;
        }
        if ((action === 'clear_dummy' || action === 'clear_all') && !safety.neonCfg().ok) summary += `<p style="color:#a3402f;"><b>No backup will be taken first</b> — backups start when Aerva goes live, so this cannot be recovered.</p>`;
        const out = await safety.requestPin(sql, { action, details: d.details, summaryHtml: summary, adminLabel: ADMIN_ACTOR, ip: ADMIN_AUDIT.ip || null });
        await logAudit(sql, { action: 'data_safety_pin_sent', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'database', targetId: null, metadata: { what: action } });
        return res.status(200).json({ success: true, ...out, kept: d.settled ? { accounts: d.settled.guests, listings: d.settled.listings, bookings: d.settled.orders } : undefined });
      }
      if (req.method === 'POST' && req.body.dataSafetyRun) {
        const b = req.body.dataSafetyRun || {};
        const action = String(b.action || '');
        if (!safety.ACTIONS[action]) return res.status(400).json({ error: 'Choose what to do first.' });
        allowedNow(action);
        if (String(b.confirm || '').trim().toUpperCase() !== safety.CONFIRM_WORDS[action]) return res.status(400).json({ error: `Type ${safety.CONFIRM_WORDS[action]} to confirm.` });
        const d = await detailsFor(action, b);
        await safety.checkPin(sql, { action, details: d.details, pin: b.pin });
        // A copy first, when backups are set up. The owner wants backups
        // only from go-live (9 Nov 2026): until the Neon keys are added in
        // Vercel, clears run without one (the PIN email says so); once they
        // are set, a failed backup stops everything (PROD).
        let backup = null;
        if (safety.neonCfg().ok) {
          try { backup = (await safety.createBackup(action === 'restore' ? 'before-restore-run' : 'before-' + action.replace('_', '-'))).backup; }
          catch (e) {
            if (!IS_UAT_ENV) return res.status(503).json({ error: 'No backup could be taken, so nothing was deleted. ' + (e.isUserFacing ? e.message : String(e.message || e).slice(0, 200)) });
          }
        }
        let result;
        if (action === 'clear_dummy') result = await testData.clear(sql, { guests: d.details.guests, listings: d.details.listings, orders: d.details.orders, realMoney: d.details.realMoney === true });
        else if (action === 'clear_all') result = await testData.clearAll(sql);
        else if (action === 'restore') result = await safety.restore(d.details.backupId);
        else {
          // Launch day: empty everything, logs included (owner, 9 Nov 2026),
          // then mark live. The first log entry is the go-live itself.
          const wiped = await testData.clearAll(sql, { includeLogs: true });
          result = { deleted: wiped.deleted, live: await safety.goLive(sql, ADMIN_ACTOR) };
          // Old backups go too (the safety copy taken just above included):
          // the wipe has already succeeded. Then the first backup of the
          // fresh, empty site.
          try {
            result.backupsDeleted = await safety.deleteAllBackups();
            backup = safety.neonCfg().ok ? (await safety.createBackup('go-live-start')).backup : null;
          } catch (e) { result.backupWarning = 'Aerva is live, but the old backups could not all be deleted: ' + String(e.message || e).slice(0, 200) + ' — delete them in the Neon console.'; }
        }
        await logAudit(sql, { action: 'data_safety_' + action, success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'database', targetId: null,
          metadata: { environment: AERVA_ENV, backup: backup && backup.name, backupsDeleted: result.backupsDeleted ? result.backupsDeleted.length : undefined, deleted: result.deleted || undefined, kept: result.kept || undefined,
            restoredFrom: result.restoredFrom, previousDataKeptAs: result.previousDataKeptAs } }).catch(() => {});
        const lines = result.deleted ? Object.entries(result.deleted).map(([t, n]) => `${safety.esc(t)}: ${n}`).join('<br>') : '';
        await safety.sendOwner(`Aerva ${String(AERVA_ENV).toUpperCase()}: done — ${safety.ACTIONS[action].toLowerCase()}`,
          `<p><b>${safety.esc(safety.ACTIONS[action])}</b> was done by ${safety.esc(ADMIN_ACTOR)}.</p>
           ${backup && action !== 'go_live' ? `<p>Copy taken first: <b>${safety.esc(backup.name)}</b> (Admin → Data safety → Backups).</p>` : ''}
           ${action === 'go_live' ? `<p>${result.backupsDeleted ? result.backupsDeleted.length : 0} old backups deleted.${backup ? ` First backup of the live site: <b>${safety.esc(backup.name)}</b>.` : ''}</p>${result.backupWarning ? `<p style="color:#a3402f;">${safety.esc(result.backupWarning)}</p>` : ''}` : ''}
           ${result.restoredFrom ? `<p>Restored from <b>${safety.esc(result.restoredFrom)}</b>; the data it replaced is kept as <b>${safety.esc(result.previousDataKeptAs)}</b>.</p>` : ''}
           ${lines ? `<p><b>Rows deleted</b><br>${lines}</p>` : ''}`).catch(() => {});
        return res.status(200).json({ success: true, backup, ...result });
      }
    } catch (err) {
      if (!err.isUserFacing) console.error('data safety failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Data safety: ' + String(err.message || err).slice(0, 200) });
    }
    return res.status(400).json({ error: 'Unknown Data safety request.' });
  }
  // GET ?adminTeam=1 · POST { setAdminRole: { adminId, role } } — admins only (see allowed())
  if (req.method === 'GET' && req.query.adminTeam === '1') return res.status(200).json(await actions.team(sql));
  // POST { addTeamMember: { name, email, role } } — admins only (see allowed()).
  // A signed-in admin adds someone without the master secret: the account
  // is made with no usable password, and they are emailed a link to choose
  // one (valid 3 days; after that, Forgot password).
  if (req.method === 'POST' && req.body && req.body.addTeamMember) {
    try {
      const x = req.body.addTeamMember;
      const cleanEmail = typeof x.email === 'string' ? x.email.trim().toLowerCase() : '';
      if (!cleanEmail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) return res.status(400).json({ error: 'Enter a valid email address.' });
      // Any role that exists, not just the three written into the code.
      // setRole was fixed this way earlier today; this one was left with
      // the old list, which meant a role the owner created could not be
      // given to a new person at all. That became a trap the moment a
      // role could no longer be changed before they had signed in (owner,
      // 14 Nov 2026) — invite them on the right role, or they are stuck
      // on the wrong one until they have been in.
      let role = ['admin', 'reviewer', 'agent'].includes(x.role) ? x.role : 'agent';
      try {
        const roles = require('./_roles');
        if (await roles.ready(sql)) role = (x.role && await roles.get(sql, x.role)) ? x.role : 'agent';
      } catch (e) { /* older database: the three built-in names above */ }
      if ((await sql`SELECT id FROM admins WHERE email = ${cleanEmail}`)[0]) return res.status(409).json({ error: 'This email already has an admin account.' });
      const unusable = await bcrypt.hash(require('crypto').randomBytes(24).toString('hex'), BCRYPT_ROUNDS);
      const name = String(x.name || '').trim().slice(0, 80) || null;
      const row = (await sql`INSERT INTO admins (email, password_hash, name) VALUES (${cleanEmail}, ${unusable}, ${name}) RETURNING id, email, name`)[0];
      try { await sql`UPDATE admins SET role = ${role} WHERE id = ${row.id}`; } catch (e) { /* before the roles update: everyone is an admin */ }
      const tok = createToken(row.id, 'admin-password-reset', 72 * 3600 * 1000, await sessionExtra(sql, row.id));
      let emailed = true;
      try { await sendAdminPasswordResetEmail(row, tok, { role: actions.ROLES[role] || role, by: ADMIN_ACTOR }); } catch (e) { emailed = false; }
      await logAudit(sql, { action: 'admin_account_created', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'admin', targetId: row.id, metadata: { role, email: cleanEmail, invited: true } });
      return res.status(200).json({ success: true, admin: Object.assign(row, { role }), emailed: emailed && !!process.env.RESEND_API_KEY });
    } catch (err) {
      console.error('addTeamMember failed:', err);
      return res.status(500).json({ error: 'Could not add this person right now.' });
    }
  }
  // Proposed actions and approvals
  // GET ?supportActions=1[&status=pending|done|all]
  // POST { proposeAction: { kind, params, reason, ticketId? } } · { withdrawAction: { id } }
  // POST { reviewAction: { id, approve, note } } — reviewer or admin, never the proposer
  //      { reviewAction: { id, action: 'return', note } } — sent back to the
  //        representative to do again; nothing is decided (owner, 14 Nov 2026)
  //      { reviewAction: { id, approve: true, changes: { kind?, params?, note } } } —
  //        the reviewer changes it and approves in one go; what they changed
  //        is kept beside what was proposed and shows on the case for ever
  // POST { reproposeAction: { id, kind?, params?, reason? } } — the representative
  //        sends a returned proposal again
  // POST { signoffAction: { id, decision: 'good'|'rejected'|'reverted', note } } —
  //        a super admin signs off on what the two of them did. Moves no money.
  // POST { blockGuestListing: { listingId, guestId, reason } } · { unblockGuestListing: { listingId, guestId } } — admin
  // POST { resolveReport: { id, status: 'actioned'|'dismissed', note } } — admin
  if (req.method === 'GET' && req.query.supportActions === '1') {
    try { return res.status(200).json({ ...(await actions.list(sql, { status: String(req.query.status || 'pending') })), role: ADMIN_ROLE, meId: ADMIN_ME.id }); }
    catch (err) { console.error('supportActions failed:', err); return res.status(500).json({ error: 'Could not load approvals. Has the roles database update been applied?' }); }
  }
  // Unusual price changes held for approval (_price-review.js)
  // GET ?priceReviews=1[&status=pending|done|all] — every role can see them
  // POST { decidePriceReview: { id, approve, note } } — reviewer or admin
  if (req.method === 'GET' && req.query.priceReviews === '1') {
    try { return res.status(200).json({ reviews: await priceReview.list(sql, { status: String(req.query.status || 'pending') }), rules: priceReview.RULES, role: ADMIN_ROLE }); }
    catch (err) { console.error('priceReviews failed:', err); return res.status(500).json({ error: 'Could not load price changes. Has the price review database update been applied?' }); }
  }
  if (req.method === 'POST' && req.body && req.body.decidePriceReview) {
    try {
      const x = req.body.decidePriceReview;
      return res.status(200).json({ success: true, ...(await priceReview.decide(sql, { id: x.id, approve: x.approve === true, note: x.note, admin: ADMIN_ME, audit: ADMIN_AUDIT })) });
    } catch (err) {
      if (!err.isUserFacing) console.error('decidePriceReview failed:', err);
      return res.status(err.isUserFacing ? (err.status || 400) : 500).json({ error: err.isUserFacing ? err.message : 'Could not do this right now.' });
    }
  }
  // POST { assignRequest: { id, adminId } }              who is working it
  if (req.method === 'POST' && req.body && req.body.assignRequest) {
    try {
      const x = req.body.assignRequest;
      const to = x.adminId === null || x.adminId === undefined ? null : (String(x.adminId) === 'me' ? ADMIN_ME.id : Number(x.adminId));
      const email = to === ADMIN_ME.id ? ADMIN_ME.email : null;
      return res.status(200).json({ success: true, ...(await support.assignRequest(sql, { id: x.id, adminId: to, adminEmail: email, byEmail: ADMIN_ACTOR, audit: ADMIN_AUDIT, actor: { id: ADMIN_ME.id, email: ADMIN_ACTOR, role: ADMIN_ROLE, isSuper: await isSuperNow() } })) });
    } catch (err) {
      if (!err.isUserFacing) console.error('assignRequest failed:', err);
      return res.status(err.isUserFacing ? (err.status || 400) : 500).json({ error: err.isUserFacing ? err.message : 'Could not do this right now.' });
    }
  }
  // POST { hostStep: { id, needed, why?, ask? } }        the first decision on a case
  //      { hostReply: { id, reply } | { id, noAnswer: true } }
  if (req.method === 'POST' && req.body && (req.body.hostStep || req.body.hostReply || req.body.messageHost)) {
    try {
      const b = req.body;
      if (b.messageHost) return res.status(200).json({ success: true, ...(await support.messageHost(sql, { id: b.messageHost.id, text: b.messageHost.text, adminEmail: ADMIN_ACTOR, audit: ADMIN_AUDIT })) });
      if (b.hostStep) return res.status(200).json({ success: true, host: await support.setHostStep(sql, { id: b.hostStep.id, needed: b.hostStep.needed === true, why: b.hostStep.why, ask: b.hostStep.ask, adminEmail: ADMIN_ACTOR, audit: ADMIN_AUDIT }) });
      return res.status(200).json({ success: true, host: await support.recordHostReply(sql, { id: b.hostReply.id, reply: b.hostReply.reply, noAnswer: b.hostReply.noAnswer === true, adminEmail: ADMIN_ACTOR, audit: ADMIN_AUDIT }) });
    } catch (err) {
      if (!err.isUserFacing) console.error('hostStep failed:', err);
      return res.status(err.isUserFacing ? (err.status || 400) : 500).json({ error: err.isUserFacing ? err.message : 'Could not do this right now.' });
    }
  }
  if (req.method === 'POST' && req.body && (req.body.setAdminRole || req.body.removeTeamMember || req.body.restoreTeamMember || req.body.setSuperAdmin
      || req.body.proposeAction || req.body.withdrawAction || req.body.reviewAction
      || req.body.reproposeAction || req.body.signoffAction
      || req.body.blockGuestListing || req.body.unblockGuestListing || req.body.resolveReport)) {
    try {
      const b = req.body;
      if (b.setAdminRole) {
        const out = await actions.setRole(sql, { adminId: b.setAdminRole.adminId, role: b.setAdminRole.role, byId: ADMIN_ME.id, audit: ADMIN_AUDIT });
        // Tell them their access changed (owner, 14 Nov 2026). Someone who
        // has never set a password cannot act on that news at all, so for
        // them the email carries the link to set one — otherwise they sit
        // with a role they cannot use and nothing to tell them it exists.
        if (out && out.changed) {
          try {
            const link = out.changed.neverSetPassword
              ? `${SITE_BASE}/${ADMIN_PAGE_PATH}?resetToken=${createToken(out.changed.id, 'admin-password-reset', 72 * 3600 * 1000, { sv: out.changed.sv })}`
              : null;
            await sendAdminRoleChangedEmail(out.changed, { by: ADMIN_ACTOR, link });
            out.emailed = out.changed.email;
          } catch (err) { console.error('role change: email not sent:', err.message); out.emailFailed = true; }
        }
        return res.status(200).json(out);
      }
      // Only a super admin takes someone off the team, lets them back in, or
      // names another super admin (owner, 12 Nov 2026).
      if (b.removeTeamMember) return res.status(200).json(await actions.removeMember(sql, { adminId: b.removeTeamMember.adminId, byId: ADMIN_ME.id, audit: ADMIN_AUDIT }));
      if (b.restoreTeamMember) {
        const out = await actions.restoreMember(sql, { adminId: b.restoreTeamMember.adminId, byId: ADMIN_ME.id, audit: ADMIN_AUDIT });
        // Their old password no longer works, so they need a fresh link to
        // set one — two hours, and dead the moment they are taken off the
        // team again (owner, 14 Nov 2026).
        if (out && out.restored) {
          try {
            const tok = createToken(out.restored.id, 'admin-password-reset', ADMIN_BACK_LINK_LIFETIME_MS, { sv: out.restored.sv });
            await sendAdminPasswordResetEmail({ email: out.restored.email, name: out.restored.name }, tok,
              { role: out.restored.role, by: ADMIN_ACTOR, back: true, hours: 2 });
            out.emailed = out.restored.email;
          } catch (err) { console.error('restore: set-password email not sent:', err.message); out.emailFailed = true; }
        }
        return res.status(200).json(out);
      }
      if (b.setSuperAdmin) return res.status(200).json(await actions.setSuper(sql, { adminId: b.setSuperAdmin.adminId, isSuper: b.setSuperAdmin.isSuper === true, byId: ADMIN_ME.id, audit: ADMIN_AUDIT }));
      if (b.proposeAction) {
        const x = b.proposeAction;
        const row = await actions.propose(sql, { kind: x.kind, params: x.params || {}, reason: x.reason, ticketId: x.ticketId, admin: ADMIN_ME, audit: ADMIN_AUDIT });
        return res.status(200).json({ success: true, action: row });
      }
      if (b.withdrawAction) return res.status(200).json(await actions.withdraw(sql, { id: b.withdrawAction.id, admin: ADMIN_ME, audit: ADMIN_AUDIT }));
      if (b.reviewAction) {
        const x = b.reviewAction;
        return res.status(200).json({ success: true, ...(await actions.review(sql, razorpay, { id: x.id, approve: x.approve === true, action: x.action, changes: x.changes, note: x.note, admin: Object.assign({ role: ADMIN_ROLE }, ADMIN_ME), audit: ADMIN_AUDIT })) });
      }
      if (b.reproposeAction) {
        const x = b.reproposeAction;
        const row = await actions.repropose(sql, { id: x.id, kind: x.kind, params: x.params || {}, reason: x.reason, admin: Object.assign({ role: ADMIN_ROLE, isSuper: await isSuperNow() }, ADMIN_ME), audit: ADMIN_AUDIT });
        return res.status(200).json({ success: true, action: row });
      }
      if (b.signoffAction) {
        const x = b.signoffAction;
        return res.status(200).json({ success: true, ...(await actions.signoff(sql, razorpay, { id: x.id, decision: x.decision, note: x.note,
          admin: Object.assign({ role: ADMIN_ROLE, superAdmin: await actions.isSuper(sql, ADMIN_ME.id) }, ADMIN_ME), audit: ADMIN_AUDIT })) });
      }
      if (b.blockGuestListing) {
        const x = b.blockGuestListing;
        if (String(x.reason || '').trim().length < 5) return res.status(400).json({ error: 'Write the reason.' });
        return res.status(200).json({ success: true, ...(await actions.blockGuest(sql, { listingId: x.listingId, guestId: x.guestId, guestEmail: x.guestEmail, reason: String(x.reason).trim().slice(0, 500), by: ADMIN_ACTOR, audit: ADMIN_AUDIT })) });
      }
      if (b.unblockGuestListing) return res.status(200).json({ success: true, ...(await actions.unblockGuest(sql, { listingId: b.unblockGuestListing.listingId, guestId: b.unblockGuestListing.guestId, audit: ADMIN_AUDIT })) });
      if (b.resolveReport) {
        const x = b.resolveReport;
        if (!['actioned', 'dismissed'].includes(x.status)) return res.status(400).json({ error: 'Choose actioned or dismissed.' });
        const r = await sql`UPDATE user_reports SET status = ${x.status}, resolved_by = ${ADMIN_ACTOR}, resolved_at = now(), resolution = ${String(x.note || '').slice(0, 500) || null} WHERE id = ${Number(x.id) || 0} RETURNING id`;
        if (!r.length) return res.status(404).json({ error: 'Report not found.' });
        await logAudit(sql, { action: 'user_report_resolved', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'user_report', targetId: r[0].id, metadata: { status: x.status } });
        return res.status(200).json({ success: true });
      }
    } catch (err) {
      if (!err.isUserFacing) console.error('support action failed:', err);
      return res.status(err.isUserFacing ? (err.status || 400) : 500).json({ error: err.isUserFacing ? err.message : 'Could not do this right now.' });
    }
  }

  // ---- Sign out everywhere ----
  // Ends every session of the signed-in admin, this one included.
  if (req.method === 'POST' && req.body && req.body.adminSignOutEverywhere) {
    if (!sessionPayload) return res.status(400).json({ error: 'Log in with your admin account to do this.' });
    try {
      const version = await bumpSessionVersion(sql, sessionPayload.listingId);
      if (version === null) return res.status(404).json({ error: 'Account not found.' });
      await logAudit(sql, { action: 'admin_signed_out_everywhere', success: true, actorType: 'admin', ...ADMIN_AUDIT,
        targetType: 'admin', targetId: sessionPayload.listingId });
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('adminSignOutEverywhere failed:', err);
      return res.status(err.isUserFacing ? 409 : 500).json({ error: err.isUserFacing ? err.message : 'Could not sign out everywhere right now.' });
    }
  }

  // ---- Feedback hosts have sent ("Tell us what needs looking at") ----
  // GET ?feedback=1 — read from the audit log, where every message is
  // saved as it arrives, so nothing depends on an email getting through.
  if (req.method === 'GET' && req.query.feedback === '1') {
    let rows = [];
    try {
      rows = await sql`SELECT a.id, a.created_at, a.metadata, g.name AS from_name, g.email AS account_email
                       FROM audit_log a LEFT JOIN guests g ON g.id::text = a.actor_identifier
                       WHERE a.action = 'host_feedback' ORDER BY a.created_at DESC LIMIT 200`;
    } catch (err) { console.error('feedback list failed:', err.message); }
    return res.status(200).json({ feedback: rows.map(r => {
      const m = r.metadata || {};
      return { id: r.id, at: r.created_at, category: m.category || '—', message: m.message || '',
               replyEmail: m.replyEmail || null, replyPhone: m.replyPhone || null,
               name: m.name || r.from_name || null, accountEmail: m.accountEmail || r.account_email || null };
    }) });
  }

  // ---- Stay disputes (guest reported a problem during the stay) ----
  // GET ?cancellationRequests=1 · POST { decideCancellationRequest: { requestId, accept, note } }
  // Natural-disaster requests (from the moment they are sent): Aerva checks
  // the proof and approves (everything paid → ordinary Aerva credit, no
  // host payout) or rejects (booking stands). Also old emergency requests
  // and reviews still open from before 10 Nov 2026. Decided by
  // _cancellations.js decideByAerva. Closed by itself at check-in.
  if (req.method === 'GET' && req.query.cancellationRequests === '1') {
    try { return res.status(200).json({ requests: await require('./_cancellations').requestsForAerva(sql) }); }
    catch (err) { console.error('cancellationRequests failed:', err); return res.status(500).json({ error: 'Could not load cancellation requests.' }); }
  }
  if (req.method === 'POST' && req.body && req.body.decideCancellationRequest) {
    const b = req.body.decideCancellationRequest;
    if (b.accept !== true && String(b.note || '').trim().length < 5) return res.status(400).json({ error: 'Write the reason — the guest is informed of it.' });
    try {
      const out = await require('./_cancellations').decideByAerva(sql, razorpay, { requestId: Number(b.requestId) || 0, accept: b.accept === true, note: String(b.note || ''), adminLabel: ADMIN_ACTOR });
      return res.status(200).json({ success: true, ...out });
    } catch (err) {
      if (!err.isUserFacing) console.error('decideCancellationRequest failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not decide this request right now.' });
    }
  }

  // GET ?groupBookings=1[&scope=all] — Admin → Group bookings. By default
  // the groups that need attention: still collecting or waiting on the
  // organiser, plus organisers' unpaid commitments (the rest they agreed to
  // pay at 2 hours and did not). scope=all gives the whole history, which
  // is what the panel's "Show all" asks for (_group-bookings.js).
  if (req.method === 'GET' && req.query.groupBookings === '1') {
    try { return res.status(200).json(await require('./_group-bookings').adminList(sql, { limit: Number(req.query.limit) || 100, scope: req.query.scope === 'all' ? 'all' : 'open' })); }
    catch (err) { console.error('groupBookings failed:', err); return res.status(500).json({ error: 'Could not load group bookings.' }); }
  }

  // POST { remindHostCancellation: { requestId } } → the next reminder to the host now.
  // POST { logHostContact: { requestId, outcome, note } } → a call/attempt to reach the host.
  if (req.method === 'POST' && req.body && (req.body.remindHostCancellation || req.body.logHostContact)) {
    try {
      const E = require('./_emergency-escalation');
      const out = req.body.remindHostCancellation
        ? await E.remindNow(sql, { requestId: Number(req.body.remindHostCancellation.requestId) || 0, adminLabel: ADMIN_ACTOR })
        : await E.logContact(sql, { requestId: Number(req.body.logHostContact.requestId) || 0, outcome: String(req.body.logHostContact.outcome || ''), note: req.body.logHostContact.note, adminLabel: ADMIN_ACTOR });
      return res.status(200).json({ success: true, ...out });
    } catch (err) {
      if (!err.isUserFacing) console.error('emergency escalation action failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not do this right now.' });
    }
  }

  // ---- Aerva's check-in promise (_checkin-promise.js) ----
  // GET ?checkinPromise=1 — reports on arrival, bookings of listings blocked
  //     as fake, blocked listings, and what hosts owe Aerva.
  // GET ?checkinCandidates=<reportId> — places the guest could move to.
  // POST { checkinDecide: { reportId, upheld, note } }       confirm / clear
  //      { checkinDecide: { reportId, outcome: 'corrected', note } }
  //        real, and the guest can stay, but the listing is wrong: the
  //        payout hold lifts, the host keeps everything and has nothing
  //        held against them, and a correction is filed instead.
  //      { checkinSendOffers: { reportId, options: [{ listingId, roomId }] } }  up to 3
  //      { checkinRefund: { reportId, note } }               refund in full
  //      { checkinListingReview: { orderId, note } }         a blocked listing's booking: move or refund its guest
  //      { checkinUnblockListing: { listingId, note } }      only Aerva unblocks
  if (req.method === 'GET' && (req.query.checkinPromise === '1' || req.query.checkinCandidates !== undefined)) {
    try {
      const CP = require('./_checkin-promise');
      if (req.query.checkinCandidates !== undefined) return res.status(200).json(await CP.candidates(sql, { reportId: Number(req.query.checkinCandidates) || 0 }));
      return res.status(200).json(await CP.adminView(sql));
    } catch (err) {
      if (!err.isUserFacing) console.error('checkinPromise failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not load the check-in promise right now.' });
    }
  }
  const CP_KEYS = ['checkinDecide', 'checkinSendOffers', 'checkinRefund', 'checkinListingReview', 'checkinUnblockListing'];
  if (req.method === 'POST' && req.body && CP_KEYS.some(k => req.body[k])) {
    try {
      const CP = require('./_checkin-promise');
      const b = req.body;
      if (b.checkinDecide) return res.status(200).json({ success: true, ...(await CP.decideReport(sql, { reportId: Number(b.checkinDecide.reportId) || 0, upheld: b.checkinDecide.upheld === true, outcome: b.checkinDecide.outcome, note: b.checkinDecide.note, adminLabel: ADMIN_ACTOR })) });
      if (b.checkinSendOffers) return res.status(200).json({ success: true, ...(await CP.sendOffers(sql, { reportId: Number(b.checkinSendOffers.reportId) || 0, options: b.checkinSendOffers.options, adminLabel: ADMIN_ACTOR })) });
      if (b.checkinRefund) return res.status(200).json({ success: true, ...(await CP.refundInFull(sql, razorpay, { reportId: Number(b.checkinRefund.reportId) || 0, note: b.checkinRefund.note, adminLabel: ADMIN_ACTOR })) });
      if (b.checkinListingReview) return res.status(200).json({ success: true, ...(await CP.startListingReview(sql, { orderId: Number(b.checkinListingReview.orderId) || 0, note: b.checkinListingReview.note, adminLabel: ADMIN_ACTOR })) });
      return res.status(200).json({ success: true, ...(await CP.unblockListing(sql, { listingId: Number(b.checkinUnblockListing.listingId) || 0, note: b.checkinUnblockListing.note, adminLabel: ADMIN_ACTOR })) });
    } catch (err) {
      if (!err.isUserFacing) console.error('check-in promise action failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not do this right now.' });
    }
  }

  // GET ?stayDisputes=1[&status=all] · POST { decideStayDispute: { disputeId, refund, note } }
  // The host's account is given more weight: refund only when the guest's
  // evidence stands and the host cannot justify (_stay-disputes.js).
  if (req.method === 'GET' && req.query.stayDisputes === '1') {
    const rows = await disputesForAdmin(sql, { status: req.query.status === 'all' ? 'all' : 'open' });
    // Listing corrections ride along with Guest Safety: same page, but no
    // money and no penalty, so they are a separate list on it.
    let corrections = { ready: false, rows: [] };
    try { corrections = await require('./_listing-corrections').forAdmin(sql, { status: req.query.status === 'all' ? null : 'open' }); } catch (err) { /* before its database update */ }
    return res.status(200).json({ reasons: DISPUTE_REASONS, disputes: rows, corrections: corrections.rows, correctionsReady: corrections.ready });
  }
  // POST { decideCorrection: { id, action: 'advised'|'dropped'|'escalated', note } }
  // Advising a host costs them nothing and has no deadline (owner,
  // 13 Nov 2026) — 'escalated' is only a note that Aerva has opened the
  // heavier report by hand.
  if (req.method === 'POST' && req.body && req.body.decideCorrection) {
    try {
      const b = req.body.decideCorrection;
      const out = await require('./_listing-corrections').decide(sql, { id: Number(b.id) || 0, action: String(b.action || ''), note: b.note, adminLabel: ADMIN_ACTOR });
      return res.status(200).json({ success: true, status: out.status });
    } catch (err) {
      if (!err.isUserFacing) console.error('decideCorrection failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not do this right now.' });
    }
  }
  if (req.method === 'POST' && req.body && req.body.decideStayDispute) {
    try {
      const b = req.body.decideStayDispute;
      const out = await decideDispute(sql, razorpay, { disputeId: Number(b.disputeId) || 0, refund: b.refund === true, note: String(b.note || ''), adminLabel: ADMIN_ACTOR });
      return res.status(200).json({ success: true, ...out });
    } catch (err) {
      if (!err.isUserFacing) console.error('decideStayDispute failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not decide this dispute.' });
    }
  }

  // ---- Admin → Occasions (aerva-occasions.js) ----
  // The dates the site dresses for. The code holds them; this screen
  // corrects one, switches an occasion off, or adds a year — without a
  // deploy. Both Eids depend on the moon being sighted, so theirs are the
  // dates most likely to need it, which is why this exists at all.
  //
  // GET ?occasions=1 · POST { saveOccasion: { id, dates?, off?, accent?, wash?, before?, after? } }
  if (req.method === 'GET' && req.query.occasions === '1') {
    try {
      const OCC = require('../aerva-occasions.js');
      let rows = [];
      try { rows = await sql`SELECT * FROM occasion_overrides`; }
      catch (e) { require('./_not-migrated').skipIfMissing(e, 'reading occasion overrides'); }
      const by = Object.fromEntries(rows.map(r => [r.id, r]));
      const thisYear = new Date().getUTCFullYear();
      const years = [thisYear, thisYear + 1, thisYear + 2, thisYear + 3];
      const list = OCC.OCCASIONS.map(o => {
        const r = by[o.id];
        const merged = Object.assign({}, o, r ? { dates: Object.assign({}, o.dates || {}, r.dates || {}) } : {});
        const dates = {};
        for (const y of years) dates[y] = OCC.dateFor(merged, y);
        return {
          id: o.id, name: o.name, fixed: !!(o.month && o.day), dates,
          overridden: !!r, off: r ? !!r.off : false,
          accent: (r && r.accent) || o.accent, wash: (r && r.wash) || o.wash,
          before: r && r.before_days != null ? r.before_days : (o.before || 0),
          after: r && r.after_days != null ? r.after_days : (o.after || 0),
          // The photo band effect (aerva-occasion-fx.js). defaultEffect /
          // defaultGreeting are what the code uses when nothing is set.
          effect: (r && r.effect) || null, defaultEffect: OCC.DEFAULT_EFFECT[o.id] || 'none',
          strength: (r && r.strength) || 'festive',
          greeting: (r && r.greeting) || null, defaultGreeting: o.greeting || null,
          greetingOff: !!(r && r.greeting_off),
          updatedAt: r ? r.updated_at : null, updatedBy: r ? r.updated_by : null
        };
      });
      return res.status(200).json({ years, occasions: list, effects: OCC.EFFECTS, today: OCC.current(null, occasionOverrides(rows)) });
    } catch (err) {
      console.error('occasions failed:', err);
      return res.status(500).json({ error: 'Could not read the occasions.' });
    }
  }

  // ---- Database updates (_migrations.js): migrations/*.sql applied from here, never by hand ----
  // GET ?dbMigrations=1 · POST { applyMigrations: { onlyName?, confirm } }
  if (req.method === 'GET' && req.query.dbMigrations === '1') {
    try { return res.status(200).json({ environment: AERVA_ENV, ...(await migrations.status(sql)) }); }
    catch (err) { console.error('dbMigrations failed:', err); return res.status(500).json({ error: 'Could not read the database updates: ' + String(err.message || err).slice(0, 200) }); }
  }
  // GET ?dbSchema=1 — read-only: the structure (no data) as one .sql file, admin only.
  if (req.method === 'GET' && req.query.dbSchema === '1') {
    try {
      const out = await migrations.schemaExport(sql);
      await logAudit(sql, { action: 'db_schema_exported', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'database', targetId: null, metadata: { tables: out.tables, environment: AERVA_ENV } });
      return res.status(200).json({ environment: AERVA_ENV, ...out });
    } catch (err) { console.error('dbSchema failed:', err); return res.status(500).json({ error: 'Could not export the database structure: ' + String(err.message || err).slice(0, 200) }); }
  }
  // ---- Admin → Travel facts ("Did you know?" on the main page) ----
  // GET ?travelFacts=1 — every fact, the ones switched off too.
  // POST { saveTravelFact: { id?, category, region, city, title, body, off } }
  //   id of a built-in fact → saves Admin's version of it; no id → a new fact.
  // POST { resetTravelFact: id } — a built-in fact back to the file's text;
  //   for a fact Admin added, use off instead (nothing is deleted).
  if (req.method === 'GET' && req.query.travelFacts === '1') {
    const TF = require('./_travel-facts');
    let migrated = true;
    try { await sql`SELECT 1 FROM travel_fact_edits LIMIT 1`; } catch (e) { migrated = false; }
    let thisWeek = [], fresh = null;
    try { thisWeek = (await TF.weekList(sql)).facts.map(f => f.id); } catch (e) {}
    try { const fc = await TF.freshCount(sql); fresh = { unseen: fc.fresh, total: fc.total, shown: [...fc.shown] }; } catch (e) {}
    return res.status(200).json({ facts: TF.merge(await TF.readRows(sql)), categories: TF.CATEGORIES, migrated, week: TF.weekOf(), thisWeek, fresh, perWeek: TF.PER_WEEK });
  }
  if (req.method === 'POST' && req.body && req.body.saveTravelFact) {
    const TF = require('./_travel-facts');
    const b = req.body.saveTravelFact || {};
    const category = String(b.category || '');
    if (!TF.CATEGORIES.includes(category)) return res.status(400).json({ error: 'Choose Places, Weird or Haunted.' });
    const title = TF.clean(b.title, 80), body = TF.clean(b.body, 320);
    const region = TF.clean(b.region, 40), city = TF.clean(b.city, 40);
    if (title.length < 3) return res.status(400).json({ error: 'Give the fact a short title.' });
    if (body.length < 20) return res.status(400).json({ error: 'Write the fact itself (at least a sentence).' });
    if (/[<>]/.test(title + body + region + city)) return res.status(400).json({ error: 'Facts cannot contain < or >.' });
    let id = String(b.id || '');
    if (id && !/^[a-z0-9-]{1,40}$/.test(id)) return res.status(400).json({ error: 'That fact is not known.' });
    if (!id) id = 'f-' + Date.now().toString(36);
    try {
      await sql`
        INSERT INTO travel_fact_edits (id, category, region, city, title, body, off, updated_by)
        VALUES (${id}, ${category}, ${region}, ${city}, ${title}, ${body}, ${!!b.off}, ${ADMIN_AUDIT.actorIdentifier || null})
        ON CONFLICT (id) DO UPDATE SET category = EXCLUDED.category, region = EXCLUDED.region, city = EXCLUDED.city,
          title = EXCLUDED.title, body = EXCLUDED.body, off = EXCLUDED.off, updated_at = now(), updated_by = EXCLUDED.updated_by`;
    } catch (e) {
      if (e && e.code === '42P01') return res.status(503).json({ error: 'Apply the database update 2026-11-24-04-travel-facts (Admin → Database updates) to edit facts.' });
      console.error('saveTravelFact failed:', e);
      return res.status(500).json({ error: 'Could not save that fact.' });
    }
    await logAudit(sql, { action: 'travel_fact_saved', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'travel_fact', targetId: null, metadata: { id, category, title, off: !!b.off } });
    return res.status(200).json({ saved: true, id });
  }
  if (req.method === 'POST' && req.body && req.body.resetTravelFact) {
    const TF = require('./_travel-facts');
    const id = String(req.body.resetTravelFact);
    if (!TF.FACTS.some(f => f.id === id)) return res.status(400).json({ error: 'Only a built-in fact can go back to its original text. Switch this one off instead.' });
    try { await sql`DELETE FROM travel_fact_edits WHERE id = ${id}`; }
    catch (e) { if (!(e && e.code === '42P01')) throw e; }
    await logAudit(sql, { action: 'travel_fact_reset', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'travel_fact', targetId: null, metadata: { id } });
    return res.status(200).json({ reset: true, id });
  }
  // POST { saveOccasion: { id, dates?, off?, accent?, wash?, before?, after? } }
  // Saves only what differs from the code. Clearing a field (sending null)
  // removes the override and the occasion goes back to following the file,
  // which is the way out of a mistake.
  if (req.method === 'POST' && req.body && req.body.saveOccasion) {
    const b = req.body.saveOccasion || {};
    try {
      const OCC = require('../aerva-occasions.js');
      const known = OCC.OCCASIONS.find(o => o.id === String(b.id || ''));
      if (!known) return res.status(400).json({ error: 'There is no occasion with that name.' });

      // Dates are typed by a person. A bad one must be refused here, not
      // discovered by the page refusing to paint.
      const dates = {};
      if (b.dates && typeof b.dates === 'object') {
        for (const [y, v] of Object.entries(b.dates)) {
          if (v === null || v === '') continue;                  // cleared: fall back to the file
          if (!/^\d{4}$/.test(String(y))) return res.status(400).json({ error: 'That is not a year.' });
          const iso = String(v);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return res.status(400).json({ error: `"${iso}" is not a date. Use YYYY-MM-DD.` });
          const d = new Date(iso + 'T00:00:00Z');
          if (isNaN(d) || d.toISOString().slice(0, 10) !== iso) return res.status(400).json({ error: `There is no such date as ${iso}.` });
          if (iso.slice(0, 4) !== String(y)) return res.status(400).json({ error: `${iso} is not in ${y}.` });
          dates[String(y)] = iso;
        }
      }
      const colour = (v) => (v === null || v === '' || v === undefined) ? null
        : (/^#[0-9a-fA-F]{6}$/.test(String(v)) ? String(v).toLowerCase() : undefined);
      const accent = colour(b.accent), wash = colour(b.wash);
      if (accent === undefined || wash === undefined) return res.status(400).json({ error: 'A colour must look like #a9884f.' });
      const win = (v) => (v === null || v === undefined || v === '') ? null
        : (Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 30 ? Number(v) : undefined);
      const before = win(b.before), after = win(b.after);
      if (before === undefined || after === undefined) return res.status(400).json({ error: 'The days either side must be a whole number from 0 to 30.' });
      // The photo band effect. Empty = follow the code.
      const effect = (b.effect === null || b.effect === undefined || b.effect === '' || b.effect === OCC.DEFAULT_EFFECT[known.id]) ? null : String(b.effect);
      if (effect !== null && !OCC.EFFECTS.some(e => e.id === effect)) return res.status(400).json({ error: 'There is no effect with that name.' });
      const strength = b.strength === 'subtle' ? 'subtle' : null;          // festive is the default
      let greeting = b.greeting == null ? '' : String(b.greeting).replace(/\s+/g, ' ').trim();
      if (greeting.length > 40) return res.status(400).json({ error: 'Keep the greeting to 40 characters.' });
      if (/[<>]/.test(greeting)) return res.status(400).json({ error: 'The greeting cannot contain < or >.' });
      if (!greeting || greeting === (known.greeting || '')) greeting = null;
      const greetingOff = !!b.greetingOff;
      const fxCols = effect !== null || strength !== null || greeting !== null || greetingOff;

      try {
        await sql`
          INSERT INTO occasion_overrides (id, dates, off, accent, wash, before_days, after_days, effect, strength, greeting, greeting_off, updated_at, updated_by)
          VALUES (${known.id}, ${JSON.stringify(dates)}::jsonb, ${!!b.off}, ${accent}, ${wash}, ${before}, ${after}, ${effect}, ${strength}, ${greeting}, ${greetingOff}, now(), ${ADMIN_AUDIT.actorIdentifier || null})
          ON CONFLICT (id) DO UPDATE SET dates = EXCLUDED.dates, off = EXCLUDED.off, accent = EXCLUDED.accent,
            wash = EXCLUDED.wash, before_days = EXCLUDED.before_days, after_days = EXCLUDED.after_days,
            effect = EXCLUDED.effect, strength = EXCLUDED.strength, greeting = EXCLUDED.greeting, greeting_off = EXCLUDED.greeting_off,
            updated_at = now(), updated_by = EXCLUDED.updated_by`;
      } catch (e) {
        // Before 2026-11-23-02 is applied the effect columns do not exist.
        // Dates and colours still save; an effect choice says what to run.
        if (!(e && e.code === '42703')) throw e;
        if (fxCols) return res.status(503).json({ error: 'Apply the database update 2026-11-23-02-occasion-effects (Admin → Database updates) to save effect choices.' });
        await sql`
          INSERT INTO occasion_overrides (id, dates, off, accent, wash, before_days, after_days, updated_at, updated_by)
          VALUES (${known.id}, ${JSON.stringify(dates)}::jsonb, ${!!b.off}, ${accent}, ${wash}, ${before}, ${after}, now(), ${ADMIN_AUDIT.actorIdentifier || null})
          ON CONFLICT (id) DO UPDATE SET dates = EXCLUDED.dates, off = EXCLUDED.off, accent = EXCLUDED.accent,
            wash = EXCLUDED.wash, before_days = EXCLUDED.before_days, after_days = EXCLUDED.after_days,
            updated_at = now(), updated_by = EXCLUDED.updated_by`;
      }
      await logAudit(sql, { action: 'occasion_saved', success: true, actorType: 'admin', ...ADMIN_AUDIT,
        targetType: 'occasion', targetId: null, metadata: { id: known.id, dates, off: !!b.off, effect, strength, greeting, greetingOff } });
      return res.status(200).json({ saved: true, id: known.id });
    } catch (err) {
      if (err && (err.code === '42P01' || err.code === '42703')) {
        return res.status(503).json({ error: 'Run the database update for Occasions first (Admin → Database updates).' });
      }
      console.error('saveOccasion failed:', err);
      return res.status(500).json({ error: 'Could not save that occasion.' });
    }
  }

  if (req.method === 'POST' && req.body && req.body.applyMigrations) {
    const b = req.body.applyMigrations;
    // On production the admin types the environment name, as a deliberate step.
    if (AERVA_ENV === 'production' && String(b.confirm || '').trim().toUpperCase() !== 'PRODUCTION') {
      return res.status(400).json({ error: 'Type PRODUCTION to confirm.' });
    }
    try {
      const out = await migrations.applyPending(sql, { adminLabel: ADMIN_ACTOR, onlyName: b.onlyName || null });
      for (const a of out.applied) {
        await logAudit(sql, { action: 'db_migration_applied', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'migration', targetId: null, metadata: { name: a.name, statements: a.statements, ms: a.ms, environment: AERVA_ENV } });
      }
      return res.status(200).json({ success: true, ...out });
    } catch (err) {
      await logAudit(sql, { action: 'db_migration_applied', success: false, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'migration', targetId: null,
        metadata: { name: err.failed || null, error: String(err.message || err).slice(0, 400), environment: AERVA_ENV } });
      if (!err.isUserFacing) console.error('applyMigrations failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not apply the database updates.', applied: err.applied || [] });
    }
  }

  // ---- Lookup: find a booking, guest or listing by anything, and act (_admin-lookup.js) ----
  // GET ?lookup=<text> · ?lookupBooking=<id> · ?lookupGuest=<id> · ?lookupListing=<id>
  // POST { adminCancelBooking: { orderId, refundPercent, refundFee, countAgainstHost, reason, preview } }
  // POST { adminPartialRefund: { orderId, amount, reason, hostPays } }
  // POST { adminAccount: { guestId, action: 'signOut'|'suspend'|'unsuspend', reason } }
  // Release the 48-hour payout hold after a change of bank details, early
  // (owner, 22 Nov 2026: a representative may, as well as a super admin).
  // POST { releaseBankHold: { guestId, who: 'host'|'cohost', reason } }
  if (req.method === 'POST' && req.body && req.body.releaseBankHold) {
    try {
      const b = req.body.releaseBankHold || {};
      const g = (await sql`SELECT id, host_id FROM guests WHERE id = ${Number(b.guestId) || 0}`)[0];
      if (!g) return res.status(404).json({ error: 'Account not found.' });
      if (b.who === 'host' && !g.host_id) return res.status(400).json({ error: 'This account is not a host.' });
      const out = await bankCheck.releaseHold(sql, { hostId: b.who === 'host' ? g.host_id : null, cohostGuestId: b.who === 'host' ? null : g.id,
        reason: b.reason, by: ADMIN_ACTOR || null });
      return res.status(200).json(out);
    } catch (err) {
      if (err.isUserFacing) return res.status(err.status || 400).json({ error: err.message });
      console.error('releaseBankHold failed:', err);
      return res.status(500).json({ error: 'Could not release the hold right now.' });
    }
  }
  // Check every booking adds up (owner, 22 Nov 2026: "Do number
  // reconciliation at each point for all scenarios").
  if (req.method === 'GET' && req.query.reconcile) {
    try {
      const day = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
      const out = await require('./_money-trail').reconcile(sql, { from: day(req.query.from), to: day(req.query.to), limit: Math.min(Number(req.query.limit) || 500, 2000) });
      await logAudit(sql, { action: 'admin_money_reconciled', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'orders', targetId: null });
      return res.status(200).json(out);
    } catch (err) { console.error('reconcile failed:', err); return res.status(500).json({ error: 'Could not check the bookings right now. Please try again in a minute.' }); }
  }
  if (req.method === 'GET' && (req.query.lookup || req.query.lookupBooking || req.query.lookupGuest || req.query.lookupListing)) {
    try {
      if (req.query.lookup) return res.status(200).json(await lookup.search(sql, req.query.lookup));
      if (req.query.lookupBooking) {
        const out = await lookup.bookingDetail(sql, req.query.lookupBooking);
        out.records = await actions.recordsFor(sql, { orderId: out.booking.id });
        out.hostCancel = await require('./_host-cancel-confirm').pendingFor(sql, out.booking.id);
        // Where every rupee of this booking went (owner, 22 Nov 2026).
        try { out.trail = await require('./_money-trail').trail(sql, out.booking.id); }
        catch (err) { console.error('lookup: money trail not worked out:', err.message); out.trail = null; }
        out.role = ADMIN_ROLE;
        await logAudit(sql, { action: 'admin_lookup_viewed', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'order', targetId: out.booking.id });
        return res.status(200).json(out);
      }
      if (req.query.lookupGuest) {
        const out = await lookup.guestDetail(sql, req.query.lookupGuest);
        // Group bookings this guest organised and did not pay the rest of (their commitment).
        out.groupCommitments = await require('./_group-bookings').commitmentsOf(sql, out.guest.id);
        out.records = await actions.recordsFor(sql, { guestId: out.guest.id });
        out.role = ADMIN_ROLE;
        await logAudit(sql, { action: 'admin_lookup_viewed', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'guest', targetId: out.guest.id });
        return res.status(200).json(out);
      }
      const lst = await lookup.listingDetail(sql, req.query.lookupListing);
      lst.records = await actions.recordsFor(sql, { listingId: lst.listing.id });
      lst.role = ADMIN_ROLE;
      return res.status(200).json(lst);
    } catch (err) {
      if (!err.isUserFacing) console.error('lookup failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Lookup failed.' });
    }
  }
  if (req.method === 'POST' && req.body && req.body.adminCancelBooking) {
    try {
      const b = req.body.adminCancelBooking;
      // forHost: Aerva cancels for the host (a host over their 3 cancellations
      // a year, or who cannot cancel themselves): everything the guest paid
      // is refunded (price, GST, Aerva's fee, deposit), it counts as the
      // host's cancellation, and, within 48 hours of check-in, the host must
      // first pay the guest's 10% coupon to confirm (Aerva never pays it or
      // deducts it from a payout). Admins only.
      const forHost = b.forHost === true;
      if (forHost && ADMIN_ROLE !== 'admin') return res.status(403).json({ error: 'Only an admin can cancel for the host.' });
      const pct = forHost ? 100 : Number(b.refundPercent);
      if (!(pct >= 0 && pct <= 100)) return res.status(400).json({ error: 'Refund must be 0 to 100%.' });
      const reason = String(b.reason || '').trim().slice(0, 400);
      if (!b.preview && reason.length < 5) return res.status(400).json({ error: 'Write the reason — the guest and host are informed of it.' });
      // For the host: nothing is cancelled yet. The host confirms it in a
      // support request raised for them (_host-cancel-confirm.js).
      if (forHost && !b.preview) {
        const me = await actions.me(sql, sessionPayload, ADMIN_ROLE);
        const r = await require('./_host-cancel-confirm').requestConfirmation(sql, { orderId: Number(b.orderId) || 0, reason, adminLabel: ADMIN_ACTOR, adminName: me && me.name });
        return res.status(200).json({ success: true, awaitingHost: true, ...r });
      }
      const out = await executePolicyCancellation(sql, razorpay, { orderId: Number(b.orderId) || 0, pct, by: 'admin', note: reason,
        refundFee: forHost || (b.refundFee === true && ADMIN_ROLE === 'admin'), feeReason: forHost ? 'Cancelled by Aerva for the host: the guest gets back everything they paid' : b.feeReason,
        countAgainstHost: forHost || b.countAgainstHost === true, adminLabel: ADMIN_ACTOR, preview: b.preview === true, asCredit: forHost });
      if (forHost && b.preview && out) out.couponForGuest = await require('./_cancellations').hostCouponAmount(sql, Number(b.orderId) || 0);
      return res.status(200).json({ success: true, ...out });
    } catch (err) {
      if (!err.isUserFacing) console.error('adminCancelBooking failed:', err);
      return res.status(err.isUserFacing ? (err.status || 400) : 500).json({ error: err.isUserFacing ? err.message : 'Could not cancel this booking. Nothing was refunded unless Admin → Refunds shows it.' });
    }
  }
  // POST { issueHostCancelCoupon } — removed (owner, 10 Nov 2026): Aerva no
  // longer issues the coupon for a host. The host pays it when confirming
  // (_host-cancel-confirm.js). Answered so an older admin page gets a clear message.
  if (req.method === 'POST' && req.body && req.body.issueHostCancelCoupon) {
    return res.status(410).json({ error: 'Aerva no longer issues this coupon. Within 48 hours of check-in the host pays it when confirming the cancellation, and it is sent to the guest automatically.' });
  }
  if (req.method === 'POST' && req.body && req.body.adminPartialRefund) {
    try {
      const b = req.body.adminPartialRefund;
      const out = await lookup.partialRefund(sql, razorpay, { orderId: b.orderId, amount: b.amount, reason: String(b.reason || '').slice(0, 400), hostPays: b.hostPays === true, adminLabel: ADMIN_ACTOR });
      return res.status(200).json({ success: true, ...out });
    } catch (err) {
      if (!err.isUserFacing) console.error('adminPartialRefund failed:', err);
      return res.status(err.isUserFacing ? (err.status || 400) : 500).json({ error: err.isUserFacing ? err.message : 'Could not make this refund.' });
    }
  }
  if (req.method === 'POST' && req.body && req.body.adminAccount) {
    try {
      const b = req.body.adminAccount;
      return res.status(200).json({ success: true, ...(await lookup.accountAction(sql, { guestId: b.guestId, action: String(b.action || ''), reason: b.reason, adminLabel: ADMIN_ACTOR })) });
    } catch (err) {
      if (!err.isUserFacing) console.error('adminAccount failed:', err);
      return res.status(err.isUserFacing ? (err.status || 400) : 500).json({ error: err.isUserFacing ? err.message : 'Could not update this account.' });
    }
  }

  // ---- Bank check (penny drop) run again for a host or co-host (_bank-check.js) ----
  // POST { recheckBank: { hostId } | { cohostGuestId } }
  if (req.method === 'POST' && req.body && req.body.recheckBank) {
    try {
      const b = req.body.recheckBank;
      const kind = b.cohostGuestId ? 'cohost' : 'host';
      const key = Number(b.cohostGuestId || b.hostId) || 0;
      const out = await bankCheck.startCheck(sql, kind, key);
      await logAudit(sql, { action: 'bank_check_rerun', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: kind === 'host' ? 'host' : 'guest', targetId: key, metadata: { status: out.status } });
      if (out.status === 'not_set_up') return res.status(409).json({ error: 'RazorpayX is not set up (RAZORPAYX_ACCOUNT_NUMBER), so the bank cannot be asked. Review by hand.' });
      if (out.status === 'error') return res.status(502).json({ error: 'RazorpayX could not check this account: ' + (out.error || 'unknown error') });
      return res.status(200).json({ success: true, ...out });
    } catch (err) {
      console.error('recheckBank failed:', err);
      return res.status(500).json({ error: 'Could not run the bank check.' });
    }
  }

  // ---- What needs attention, per admin tab (the counts on the sidebar) ----
  // GET ?adminSummary=1 → { counts: { listings, verifications, deposits, compliance, payouts, trust, support, batch } }
  // Each count is worked out on its own; one that cannot be (a table not
  // created yet) is simply left out, never failing the rest.
  if (req.method === 'GET' && req.query.adminSummary === '1') {
    const counts = {};
    const count = async (key, q) => { try { counts[key] = Number((await q)[0].n) || 0; } catch (e) { /* not available yet */ } };
    await Promise.all([
      // Exactly what the Pending Listings tab shows: new listings, and rooms with changes to review.
      count('listings', sql`SELECT (SELECT count(*) FROM listings WHERE status = 'pending')
                                 + (SELECT count(*) FROM listing_rooms lr JOIN listings l ON l.id = lr.listing_id WHERE lr.pending_review = TRUE) AS n`),
      count('verifications', sql`SELECT (SELECT count(*) FROM hosts WHERE aadhaar_status = 'pending_review' OR pan_status = 'pending_review' OR bank_status = 'pending_review')
                                      + (SELECT count(*) FROM cohost_payout_profiles WHERE status = 'pending_review') AS n`)
        // Guest IDs sent to Aerva to check (_guest-verify.js); none before its database update.
        .then(async () => { const n = Number((await sql`SELECT count(*)::int AS n FROM guest_id_reviews WHERE status = 'pending'`)[0].n) || 0; if (n) counts.verifications = (counts.verifications || 0) + n; })
        .catch(() => { /* not available yet */ }),
      count('deposits', sql`SELECT count(*)::int AS n FROM orders WHERE deposit_status = 'disputed'`),
      count('compliance', sql`SELECT count(*)::int AS n FROM compliance_flags WHERE resolved_at IS NULL`),
      count('payouts', sql`SELECT (SELECT count(*) FROM payouts WHERE status = 'failed') + (SELECT count(*) FROM refunds WHERE status = 'failed') AS n`),
      // Reports made on arrival are decided in Approvals → Check-in promise (counted there, below), not in Guest Safety.
      count('trust', sql`SELECT count(*)::int AS n FROM stay_disputes WHERE status IN ('open', 'host_responded') AND reason NOT IN ('arrival_fake', 'arrival_failed')`),
      // Listings a guest found wrong on some small point, while still being
      // able to stay (_listing-corrections.js, 13 Nov 2026). No money and
      // no penalty ride on these, so they sit with Trust rather than take a
      // queue of their own.
      require('./_listing-corrections').openCount(sql).then(n => { if (n) counts.trust = (counts.trust || 0) + n; }).catch(() => {}),
      count('support', sql`SELECT count(*)::int AS n FROM support_tickets WHERE status IN ('open', 'in_progress')
                             AND last_user_message_at IS NOT NULL AND (last_support_message_at IS NULL OR last_user_message_at > last_support_message_at)`),
      count('batch', sql`SELECT count(*)::int AS n FROM job_runs WHERE last_ok IS FALSE`),
      migrations.pendingCount(sql).then(n => { if (n != null) counts.migrations = n; }),
      // Money sitting at the super admin's gate is waiting on somebody too.
      count('approvals', sql`SELECT count(*)::int AS n FROM support_actions WHERE status IN ('pending', 'awaiting_admin')`)
        .then(() => priceReview.pendingCount(sql)).then(n => { if (n) counts.approvals = (counts.approvals || 0) + n; })
        // Natural-disaster requests (at once), old emergency requests with Aerva (escalated, or
        // unanswered for 24 hours) and old reviews: the same requests Approvals lists.
        .then(async () => {
          const C = require('./_cancellations');
          const n = Number((await sql`SELECT count(*)::int AS n FROM cancellation_requests r JOIN orders o ON o.id = r.order_id
            WHERE o.status = 'paid' AND o.arrival >= (now() AT TIME ZONE 'Asia/Kolkata')::date AND (
              (r.status = 'pending' AND r.decided_at IS NULL AND r.reason_code = ANY(${Object.keys(C.EMERGENCY_REASONS)}))
              OR (r.status = 'pending' AND r.decided_at IS NULL AND r.reason_code = ANY(${Object.keys(C.RETIRED_REASONS)})
                AND (to_jsonb(r)->>'escalated_at' IS NOT NULL OR r.created_at < now() - interval '24 hours'))
              OR (to_jsonb(r)->>'review_requested_at' IS NOT NULL AND to_jsonb(r)->>'review_decided_at' IS NULL))`)[0].n) || 0;
          if (n) counts.approvals = (counts.approvals || 0) + n;
        }).catch(() => { /* not available yet */ })
        // Check-in promise: reports on arrival waiting for Aerva (to decide, or to move / refund the guest).
        .then(async () => {
          const n = (Number((await sql`SELECT count(*)::int AS n FROM checkin_reports WHERE status IN ('open', 'confirmed')`)[0].n) || 0)
            + ((await require('./_checkin-promise').adminView(sql)).listingBookings || []).length;   // future bookings of a listing blocked as fake
          if (n) counts.approvals = (counts.approvals || 0) + n;
        }).catch(() => { /* not available yet */ })
    ]);
    return res.status(200).json({ counts });
  }

  // ---- Support: requests raised in the Resolution Center (_support.js) ----
  // GET ?supportTickets=1[&status=active|all|open|in_progress|waiting_on_you|resolved|closed][&q=]
  // GET ?supportTicket=<id>
  // POST { supportReply: { ticketId, text?, status?, internal? } } — a reply (emailed to
  //   the person), an internal note (never shown to them), and/or a new status.
  if (req.method === 'GET' && req.query.supportTickets === '1') {
    try { return res.status(200).json(await support.adminList(sql, { status: String(req.query.status || 'active'), q: req.query.q, page: req.query.page, match: req.query.match })); }
    catch (err) { console.error('supportTickets failed:', err); return res.status(500).json({ error: 'Could not load requests.' }); }
  }
  if (req.method === 'GET' && req.query.supportTicket) {
    try {
      const out = await support.adminGet(sql, Number(req.query.supportTicket));
      if (out.ticket.order_id) { try { out.ticket.refundable = (await lookup.moneyState(sql, out.ticket.order_id)).refundable; } catch (e) { /* shown without it */ } }
      out.role = ADMIN_ROLE;
      await logAudit(sql, { action: 'support_request_viewed', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'support_ticket', targetId: out.ticket.id, metadata: { ref: out.ticket.ref } });
      return res.status(200).json(out);
    } catch (err) {
      if (!err.isUserFacing) console.error('supportTicket failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not load this request.' });
    }
  }
  // GET ?supportTicketLive=<id> — the same as ?supportTicket, read every few
  // seconds while a request is open in Admin → Support so new messages
  // appear without refreshing. Not logged as a view each time (the open
  // itself already was).
  if (req.method === 'GET' && req.query.supportTicketLive) {
    try { return res.status(200).json(await support.adminGet(sql, Number(req.query.supportTicketLive))); }
    catch (err) {
      if (!err.isUserFacing) console.error('supportTicketLive failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not load this request.' });
    }
  }
  // POST { supportSuggest: { ticketId } } — three replies the agent could
  // send next (_support-chat.js suggestReplies). Never sent by itself.
  if (req.method === 'POST' && req.body && req.body.supportSuggest) {
    try { return res.status(200).json(await require('./_support-chat').suggestReplies(sql, Number(req.body.supportSuggest.ticketId) || 0, ADMIN_ACTOR)); }
    catch (err) {
      if (!err.isUserFacing) console.error('supportSuggest failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Suggestions are not available right now.' });
    }
  }
  // POST { supportHostDraft: { ticketId } } — the opening message to the
  // host, written by the model and returned for a representative to read,
  // edit and send. It is NOT sent here; nothing reaches a host unsent.
  if (req.method === 'POST' && req.body && req.body.supportHostDraft) {
    try { return res.status(200).json(await require('./_support-chat').draftHostSummary(sql, Number(req.body.supportHostDraft.ticketId) || 0, ADMIN_ACTOR)); }
    catch (err) {
      if (!err.isUserFacing) console.error('supportHostDraft failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'The draft is not available right now.' });
    }
  }
  // POST { supportHostSuggest: { ticketId } } — three replies a
  // representative could send the host next, as cards. Never sent by itself.
  if (req.method === 'POST' && req.body && req.body.supportHostSuggest) {
    try { return res.status(200).json(await require('./_support-chat').suggestHostReplies(sql, Number(req.body.supportHostSuggest.ticketId) || 0, ADMIN_ACTOR)); }
    catch (err) {
      if (!err.isUserFacing) console.error('supportHostSuggest failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Suggestions are not available right now.' });
    }
  }
  // ---- Roles (owner, 14 Nov 2026) ----------------------------------
  // GET ?adminRoles=1 — every role, every tab, and who holds each.
  // Readable by any role that has been given the Roles tab; changing one is
  // a super admin's alone, because a role IS the permission system and
  // anybody who could edit roles could grant themselves anything.
  if (req.method === 'GET' && req.query && req.query.adminRoles) {
    try { return res.status(200).json({ ...(await require('./_roles').screen(sql)), canEdit: await isSuperNow() }); }
    catch (err) { console.error('adminRoles failed:', err); return res.status(500).json({ error: 'Could not load roles.' }); }
  }
  if (req.method === 'POST' && req.body && (req.body.createRole || req.body.updateRole || req.body.deleteRole)) {
    try {
      if (!(await isSuperNow())) return res.status(403).json({ error: 'Only a super admin can change roles.' });
      const roles = require('./_roles');
      const b = req.body;
      const out = b.createRole ? await roles.create(sql, { ...b.createRole, by: ADMIN_ACTOR, isSuper: true })
                : b.updateRole ? await roles.update(sql, { ...b.updateRole, by: ADMIN_ACTOR, isSuper: true })
                : await roles.remove(sql, { ...b.deleteRole, by: ADMIN_ACTOR });
      await logAudit(sql, { action: b.createRole ? 'role_created' : b.updateRole ? 'role_updated' : 'role_deleted',
        success: true, actorType: 'admin', actorIdentifier: ADMIN_ACTOR, targetType: 'role', targetId: null,
        metadata: out, ...ADMIN_AUDIT }).catch(() => {});
      return res.status(200).json(out);
    } catch (err) {
      if (!err.isUserFacing) console.error('role change failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not change that.' });
    }
  }

  // GET ?aiBudget=1 — what the AI has cost per day, today's ceiling, and
  // each person's own spend and remaining credit.
  if (req.method === 'GET' && req.query && req.query.aiBudget) {
    try { return res.status(200).json(await require('./_ai-budget').report(sql, Number(req.query.days) || 14)); }
    catch (err) {
      console.error('aiBudget failed:', err);
      return res.status(500).json({ error: 'Could not load AI usage.' });
    }
  }
  // POST { aiToggle: { email, enabled } } — turn one person's AI on or off.
  // Anyone may set their own; only a super admin may set somebody else's.
  if (req.method === 'POST' && req.body && req.body.aiToggle) {
    try {
      const budget = require('./_ai-budget');
      let isSuper = false;
      try { isSuper = await require('./_support-actions').isSuper(sql, ADMIN_ME.id); } catch (e) { /* older database */ }
      return res.status(200).json(await budget.setAi(sql, {
        email: req.body.aiToggle.email, enabled: !!req.body.aiToggle.enabled,
        by: ADMIN_ACTOR, bySuper: isSuper
      }));
    } catch (err) {
      if (!err.isUserFacing) console.error('aiToggle failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not change that.' });
    }
  }
  // POST { supportCase: { ticketId, summary?, outcome?, requesterConduct?, otherConduct?, conductNote? } }
  // The case record: every save is kept, so the request's whole history stays.
  if (req.method === 'POST' && req.body && req.body.supportCase) {
    try {
      const b = req.body.supportCase;
      const out = await support.adminSaveCase(sql, { id: Number(b.ticketId) || 0, summary: b.summary, outcome: b.outcome, requesterConduct: b.requesterConduct || null,
        otherConduct: b.otherConduct || null, conductNote: b.conductNote, adminEmail: ADMIN_ACTOR, audit: ADMIN_AUDIT });
      return res.status(200).json({ success: true, ...out });
    } catch (err) {
      if (!err.isUserFacing) console.error('supportCase failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not save the case record.' });
    }
  }
  // ---- Raise a request on a customer's behalf (Lookup) — every role ----
  // GET ?supportCategories=1 · POST { raiseForCustomer: { guestId, category, subject, description, orderId?, listingId?, callback? } }
  // The customer gets the reference number by email; it then goes through
  // Support (and Approvals, for anything a representative proposes) like any request.
  // GET ?adminNotes=1 — internal rules and open items (admins, reviewers and
  // customer representatives only; never in the public policies file).
  if (req.method === 'GET' && req.query.adminNotes === '1') return res.status(200).json(require('./_admin-notes'));
  if (req.method === 'GET' && req.query.supportCategories === '1') return res.status(200).json({ categories: support.categoryList() });
  if (req.method === 'POST' && req.body && req.body.raiseForCustomer) {
    try {
      const b = req.body.raiseForCustomer;
      const me = await actions.me(sql, sessionPayload, ADMIN_ROLE);
      const out = await support.createRequest(sql, { guestId: Number(b.guestId) || 0, category: b.category, subject: b.subject, description: b.description,
        orderId: b.orderId ? Number(b.orderId) : null, listingId: b.listingId ? Number(b.listingId) : null, attachments: [], callback: b.callback === true,
        raisedBy: { email: ADMIN_ACTOR, name: me && me.name } });
      const t = (await sql`SELECT id FROM support_tickets WHERE ref = ${out.ref}`)[0];
      return res.status(200).json({ success: true, ref: out.ref, ticketId: t ? t.id : null });
    } catch (err) {
      if (!err.isUserFacing) console.error('raiseForCustomer failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message.replace(/your account/g, 'this customer’s account').replace(/^Please log in again\.$/, 'That customer account could not be found.') : 'Could not raise this request.' });
    }
  }
  if (req.method === 'POST' && req.body && req.body.supportReply) {
    try {
      const b = req.body.supportReply;
      // THE REPRESENTATIVE CLOSES THEIR OWN CASE (owner, 14 Nov 2026:
      // "once done, ticket should be marked to resolved by CR only").
      //
      // Answering the person is the representative's job and the last step
      // of it. A reviewer decided the proposal and a super admin released
      // the money; neither of them spoke to the guest, so neither of them
      // is in a position to say the guest has been answered.
      //
      // Enforced here rather than in adminReply, because the system marks a
      // request resolved itself when an approved refusal or a full refund
      // is carried out — that is Aerva answering, not a person, and it must
      // keep working. If a representative has left, a super admin moves the
      // request to somebody else, who can then close it.
      if (String(b.status || '') === 'resolved') {
        const t = (await sql`SELECT assigned_to, assigned_to_email FROM support_tickets WHERE id = ${Number(b.ticketId) || 0}`.catch(() => []))[0];
        const holder = t && t.assigned_to != null ? Number(t.assigned_to) : null;
        if (holder !== null && holder !== Number(ADMIN_ME.id)) {
          await logAudit(sql, { action: 'resolve_refused_not_holder', success: false, actorType: 'admin',
            actorIdentifier: ADMIN_ACTOR, targetType: 'support_ticket', targetId: Number(b.ticketId) || 0,
            metadata: { heldBy: t.assigned_to_email || null, role: ADMIN_ROLE }, ...ADMIN_AUDIT }).catch(() => {});
          return res.status(403).json({ error: `${t.assigned_to_email || 'The representative who has this request'} answers the person and closes it. Ask them, or ask a super admin to move the request to you.` });
        }
      }
      const out = await support.adminReply(sql, { id: Number(b.ticketId) || 0, text: b.text, status: b.status || null, internal: b.internal === true,
        adminEmail: ADMIN_ACTOR, audit: ADMIN_AUDIT });
      return res.status(200).json({ success: true, ...out });
    } catch (err) {
      if (!err.isUserFacing) console.error('supportReply failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not save this.' });
    }
  }

  // ---- TDS: what was deducted, when it must be deposited and returned ----
  // GET ?tdsReport=1&fy=2026 — every booking payout credited in that
  // financial year (April–March), with the payee's full PAN (needed for the
  // quarterly return), month totals with deposit dates, quarter totals with
  // return and certificate dates, and each payee's year. Viewing is logged.
  // ---- Accounts: one month as the CA books it (_accounts-report.js) ----
  // GET ?accountsReport=1&month=YYYY-MM — admins only (not in the
  // representatives' list). Viewing is logged.
  // GET ?taxInvoicesCsv=YYYY-MM — every GST tax invoice of the month, one
  // row per line, for the CA's GSTR-1 (_tax-invoice.js). Same people as the
  // accounts report. Viewing is logged.
  // GET ?tcsCsv=YYYY-MM — TCS on GST-registered hosts' stays, per host GSTIN (GSTR-8 working; _host-gst.js).
  if (req.method === 'GET' && typeof req.query.tcsCsv === 'string') {
    try {
      const csv = await require('./_host-gst').tcsCsv(sql, req.query.tcsCsv);
      if (csv == null) return res.status(400).json({ error: 'Choose a month.' });
      await logAudit(sql, { action: 'tcs_report_exported', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'report', metadata: { month: req.query.tcsCsv } });
      return res.status(200).json({ month: req.query.tcsCsv, csv });
    } catch (err) {
      console.error('tcsCsv failed:', err.message);
      return res.status(500).json({ error: 'Could not build the TCS list right now.' });
    }
  }
  // ---- Aerva's GSTIN in each state (_aerva-gstins.js) ----
  // GET ?aervaGstins=1 → every state Aerva is registered in, and the homes held back.
  // POST { aervaGstin: { action: 'add', gstin, address } | { action: 'remove', id } }
  if ((req.method === 'GET' && req.query.aervaGstins === '1') || (req.method === 'POST' && req.body && req.body.aervaGstin)) {
    try {
      const AG = require('./_aerva-gstins');
      let out;
      if (req.method === 'POST') {
        const b = req.body.aervaGstin || {};
        out = b.action === 'add' ? await AG.add(sql, { gstin: b.gstin, address: b.address, by: ADMIN_ACTOR })
            : b.action === 'remove' ? await AG.remove(sql, { id: b.id, by: ADMIN_ACTOR })
            : { error: 'Choose add or remove.', status: 400 };
        if (out.error) return res.status(out.status || 400).json({ error: out.error });
        await logAudit(sql, { action: b.action === 'add' ? 'aerva_gstin_added' : 'aerva_gstin_removed', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'gstin', metadata: { gstin: b.gstin || null, id: b.id || null } });
      } else out = { gstins: await AG.list(sql) };
      // Homes held back now: approved stays in states with no Aerva GSTIN whose host has none.
      const live = await sql`SELECT id, property_name, host_id, listing_type, pincode, city, formatted_address FROM listings WHERE status = 'approved' AND COALESCE(listing_type, 'stay') <> 'experience'`;
      const blocked = await AG.blockedIds(sql, live);
      out.heldBack = live.filter(l => blocked.has(Number(l.id))).map(l => ({ id: l.id, name: l.property_name, state: require('./_host-gst').stateName(AG.stateCodeOf(l)) }));
      return res.status(200).json(out);
    } catch (err) {
      console.error('aervaGstins failed:', err.message);
      return res.status(500).json({ error: 'Could not load Aerva’s GST registrations right now.' });
    }
  }
  // GET ?commissionInvoicesCsv=YYYY-MM — Aerva's commission invoices to hosts for the month (_fee-invoices.js).
  if (req.method === 'GET' && typeof req.query.commissionInvoicesCsv === 'string') {
    try {
      const csv = await require('./_fee-invoices').monthCsv(sql, req.query.commissionInvoicesCsv);
      if (csv == null) return res.status(400).json({ error: 'Choose a month.' });
      await logAudit(sql, { action: 'commission_invoices_exported', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'report', metadata: { month: req.query.commissionInvoicesCsv } });
      return res.status(200).json({ month: req.query.commissionInvoicesCsv, csv });
    } catch (err) {
      console.error('commissionInvoicesCsv failed:', err.message);
      return res.status(500).json({ error: 'Could not build the commission invoice list right now.' });
    }
  }
  if (req.method === 'GET' && typeof req.query.taxInvoicesCsv === 'string') {
    try {
      const csv = await require('./_tax-invoice').monthCsv(sql, req.query.taxInvoicesCsv);
      if (csv == null) return res.status(400).json({ error: 'Choose a month.' });
      await logAudit(sql, { action: 'tax_invoices_exported', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'report', metadata: { month: req.query.taxInvoicesCsv } });
      return res.status(200).json({ month: req.query.taxInvoicesCsv, csv });
    } catch (err) {
      console.error('taxInvoicesCsv failed:', err.message);
      return res.status(500).json({ error: 'Could not build the invoice list right now.' });
    }
  }
  if (req.method === 'GET' && req.query.accountsReport === '1') {
    try {
      const out = await require('./_accounts-report').accountsReport(sql, String(req.query.month || ''));
      await logAudit(sql, { action: 'accounts_report_viewed', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'report', metadata: { month: out.month } });
      return res.status(200).json(out);
    } catch (err) {
      if (err.isUserFacing) return res.status(err.status || 400).json({ error: err.message });
      console.error('accountsReport failed:', err);
      return res.status(500).json({ error: 'Could not build the accounts report right now.' });
    }
  }

  // ---- Commission settings (admins only; _rates.js) ----
  // GET ?feeRates=1 → current rates by property type, every rate set with its
  // state, the earliest date a host rate may take effect.
  if (req.method === 'GET' && req.query.feeRates === '1') {
    try {
      const R = require('./_rates');
      const rules = await R.hostRules(sql);
      const B = require('./_board');
      return res.status(200).json({ types: R.PROPERTY_TYPES, current: await R.currentRates(sql), history: await R.rateHistory(sql),
        earliestHostDate: rules.earliest, minHostDays: rules.minDays, hostMode: rules.mode, superAdmin: await isSuperNow(),
        board: await B.getBoard(sql), boardRequests: (await B.listRequests(sql)).slice(-10).reverse() });
    } catch (err) {
      console.error('feeRates failed:', err);
      return res.status(500).json({ error: 'Could not load commission settings right now.' });
    }
  }
  // POST { setFeeRate: { audience, propertyType, rate, effectiveDate, note } }
  if (req.method === 'POST' && req.body && req.body.setFeeRate) {
    try {
      const R = require('./_rates');
      const b = req.body.setFeeRate;
      const out = await R.scheduleRate(sql, { audience: b.audience, propertyType: b.propertyType, rate: b.rate, effectiveDate: b.effectiveDate, note: b.note, by: ADMIN_ACTOR });
      await logAudit(sql, { action: 'fee_rate_set', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'fee_rate', targetId: out.row.id,
        metadata: { audience: out.row.audience, propertyType: out.row.property_type, rate: Number(out.row.rate), previousRate: out.previousRate, effectiveFrom: out.row.effective_from } });
      // Host changes: the notices start going out now (the job finishes them).
      let notices = null;
      if (out.row.audience === 'host') { try { notices = await R.runRateNotices(sql, { deadlineMs: 6000 }); } catch (e) { notices = null; } }
      return res.status(200).json({ success: true, rate: out.row, previousRate: out.previousRate, notices });
    } catch (err) {
      if (err.isUserFacing) return res.status(err.status || 400).json({ error: err.message });
      if (err.code === '23514') return res.status(400).json({ error: 'A host rate can take effect only 33 days or more after it is set.' });
      if (err.code === '42P01') return res.status(400).json({ error: 'Apply the database update “fee-rates” in Database updates first.' });
      console.error('setFeeRate failed:', err);
      return res.status(500).json({ error: 'Could not save the rate right now.' });
    }
  }
  // POST { boardRateRequest: { propertyType, rate, note, reason } } — after Go
  // live, a host commission that should take effect at once goes to the
  // Board of Directors (_board.js). Super admin only.
  if (req.method === 'POST' && req.body && req.body.boardRateRequest) {
    try {
      if (!(await isSuperNow())) return res.status(403).json({ error: 'Only a super admin can ask the Board.' });
      const rules = await require('./_rates').hostRules(sql);
      if (rules.mode !== 'live') return res.status(400).json({ error: 'Before Go live a host rate can already take effect at once: set it directly.' });
      const b = req.body.boardRateRequest;
      const base = 'https://' + String(req.headers['x-forwarded-host'] || req.headers.host || 'aerva-in.vercel.app');
      const out = await require('./_board').createRequest(sql, { kind: 'host_rate_now', params: { propertyType: b.propertyType, rate: b.rate, note: b.note }, reason: b.reason, by: ADMIN_ACTOR, base });
      await logAudit(sql, { action: 'board_request_created', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'board_request', targetId: out.id, metadata: { kind: out.kind, params: out.params } });
      return res.status(200).json({ success: true, request: out });
    } catch (err) {
      if (err.isUserFacing) return res.status(err.status || 400).json({ error: err.message });
      console.error('boardRateRequest failed:', err);
      return res.status(500).json({ error: 'Could not send it to the Board right now.' });
    }
  }
  // POST { cancelFeeRate: { id } } — withdraw a change before it takes effect.
  if (req.method === 'POST' && req.body && req.body.cancelFeeRate) {
    try {
      const r = await require('./_rates').cancelRate(sql, req.body.cancelFeeRate.id, ADMIN_ACTOR);
      await logAudit(sql, { action: 'fee_rate_withdrawn', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'fee_rate', targetId: r.id, metadata: { audience: r.audience, propertyType: r.property_type, rate: Number(r.rate) } });
      return res.status(200).json({ success: true });
    } catch (err) {
      if (err.isUserFacing) return res.status(err.status || 400).json({ error: err.message });
      console.error('cancelFeeRate failed:', err);
      return res.status(500).json({ error: 'Could not withdraw the rate right now.' });
    }
  }
  // ---- Contact Checks (admins only; _contact-checks.js) ----
  if (req.method === 'GET' && req.query.contactChecks === '1') {
    try { return res.status(200).json(await require('./_contact-checks').checks(sql)); }
    catch (err) { console.error('contactChecks failed:', err); return res.status(500).json({ error: 'Could not run the contact check right now.' }); }
  }
  if (req.method === 'POST' && req.body && req.body.contactChecksFix) {
    try {
      const r = await require('./_contact-checks').fixNow(sql);
      await logAudit(sql, { action: 'contact_check_fixed', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'messages', metadata: r });
      return res.status(200).json(Object.assign({ success: true }, r));
    } catch (err) { console.error('contactChecksFix failed:', err); return res.status(500).json({ error: 'Could not fix them right now.' }); }
  }
  if (req.method === 'POST' && req.body && req.body.contactCheckTry) {
    try { return res.status(200).json(await require('./_contact-checks').tryMessage(req.body.contactCheckTry.text, req.body.contactCheckTry.context)); }
    catch (err) { return res.status(500).json({ error: 'Could not check that message right now.' }); }
  }
  // GET ?insights=1 — Business insights (admins only; _insights.js).
  if (req.method === 'GET' && req.query.insights === '1') {
    try {
      return res.status(200).json(await require('./_insights').insights(sql, { audience: req.query.audience === 'guest' ? 'guest' : 'host', propertyType: String(req.query.type || '*') }));
    } catch (err) {
      console.error('insights failed:', err);
      return res.status(500).json({ error: 'Could not build the insights right now.' });
    }
  }

  if (req.method === 'GET' && req.query.tdsReport === '1') {
    const T = require('./_tds');
    const { decryptField } = require('./_secure-fields');
    const fy = Number(req.query.fy) || T.financialYear(new Date());
    try {
      const rows = await sql`
        SELECT p.id, p.order_id, p.payee_type, p.host_id, p.payee_guest_id, p.status, p.created_at, p.sent_at, p.net, COALESCE(to_jsonb(p)->>'kind', 'booking') AS kind,
               p.tds, p.tds_rate, p.tds_reason, p.tds_base, p.tds_catchup_base, p.pan_furnished,
               -- The name as per PAN (a company's name for a company PAN): what the TDS return and certificates carry.
               CASE WHEN p.payee_type = 'host' THEN COALESCE(NULLIF(to_jsonb(h)->>'pan_name', ''), h.name)
                    ELSE COALESCE(NULLIF(to_jsonb(cp)->>'pan_name', ''), g.name) END AS payee_name,
               CASE WHEN p.payee_type = 'host' THEN h.pan_number ELSE cp.pan_number END AS pan,
               CASE WHEN p.payee_type = 'host' THEN (to_jsonb(h)->>'pan_inoperative')::boolean ELSE (to_jsonb(cp)->>'pan_inoperative')::boolean END AS pan_inoperative
        FROM payouts p
        LEFT JOIN hosts h ON h.id = p.host_id
        LEFT JOIN guests g ON g.id = p.payee_guest_id
        LEFT JOIN cohost_payout_profiles cp ON cp.guest_id = p.payee_guest_id
        WHERE p.tds_fy = ${fy}          -- every payout that carries TDS: booking payouts, deposit compensation, later adjustments, and coupons reimbursed to co-hosts (_cohost-coupon.js)
        ORDER BY p.created_at, p.id`;
      const months = new Map(), quarters = new Map(), payees = new Map();
      const out = rows.map(r => {
        const pan = decryptField(r.pan);
        const d = T.dueDates(r.created_at);
        const row = {
          payoutId: r.id, bookingId: r.order_id, payeeType: r.payee_type, payeeName: r.payee_name || '',
          // What the payment is for (the CSV's "Payment" column).
          kind: r.kind === 'deposit' ? 'deposit' : r.kind === 'cohost-coupon' ? 'cohost-coupon' : /^adjustment/.test(r.kind) ? 'adjustment' : /^rest/.test(r.kind) ? 'rest' : 'booking',
          pan: pan || null, panKind: pan && T.panKind(pan) ? T.PAN_KINDS[T.panKind(pan)] : null,
          creditedOn: r.created_at, paidOn: r.sent_at, status: r.status,
          amount: Number(r.tds_base) || 0, catchupAmount: Number(r.tds_catchup_base) || 0, rate: Number(r.tds_rate) || 0,
          tds: Number(r.tds) || 0, reason: r.tds_reason, depositBy: d.depositBy, month: d.month, quarter: d.quarter
        };
        const m = months.get(d.month) || { month: d.month, depositBy: d.depositBy, tds: 0, payouts: 0 };
        m.tds += row.tds; m.payouts++; months.set(d.month, m);
        const q = quarters.get(d.quarter) || { quarter: d.quarter, returnBy: d.returnBy, certificatesBy: d.certificatesBy, tds: 0, amount: 0, payouts: 0 };
        q.tds += row.tds; q.amount += row.amount; q.payouts++; quarters.set(d.quarter, q);
        const key = r.payee_type === 'host' ? 'host:' + r.host_id : 'cohost:' + r.payee_guest_id;
        const y = payees.get(key) || { key, payeeType: r.payee_type, hostId: r.host_id, cohostGuestId: r.payee_guest_id, name: row.payeeName, pan: row.pan, panKind: row.panKind,
                                       panInoperative: r.pan_inoperative === true, amount: 0, tds: 0, payouts: 0 };
        y.amount += row.amount; y.tds += row.tds; y.payouts++; payees.set(key, y);
        return row;
      });
      const r2 = (x) => Math.round(x * 100) / 100;
      await logAudit(sql, { action: 'tds_report_viewed', success: true, actorType: 'admin', ...ADMIN_AUDIT, metadata: { fy, rows: out.length } });
      return res.status(200).json({
        // The deductor: the LLP's TAN goes on the returns and certificates.
        // Everything before the LLP was test data and is cleared at Go live
        // (owner, 14 Dec 2026), so there is nothing earlier to report.
        deductor: (() => { const G = require('./_legal'); return { name: G.LEGAL.name, tan: G.LEGAL.tan, pan: G.LEGAL.pan, since: G.LEGAL.incorporated }; })(),
        fy, label: T.fyLabel(fy), threshold: T.THRESHOLD(), rateWithPan: T.RATE_WITH_PAN(), rateWithoutPan: T.RATE_WITHOUT_PAN(),
        months: [...months.values()].map(m => ({ ...m, tds: r2(m.tds) })),
        quarters: ['Q1', 'Q2', 'Q3', 'Q4'].map(q => quarters.get(q)).filter(Boolean).map(q => ({ ...q, tds: r2(q.tds), amount: r2(q.amount) })),
        payees: [...payees.values()].map(y => ({ ...y, amount: r2(y.amount), tds: r2(y.tds) })).sort((a, b) => b.amount - a.amount),
        rows: out
      });
    } catch (err) {
      console.error('tdsReport failed:', err);
      return res.status(err.code === '42703' ? 409 : 500).json({ error: err.code === '42703' ? 'Run sql/migration_tds.sql first.' : 'Could not build the TDS report.' });
    }
  }
  // POST { setPanInoperative: { hostId | cohostGuestId, inoperative } } — a PAN
  // not linked to Aadhaar is inoperative: TDS at 5% until it is fixed.
  // Payouts not yet sent pick this up when they are sent.
  if (req.method === 'POST' && req.body && req.body.setPanInoperative) {
    const x = req.body.setPanInoperative;
    const flag = x.inoperative === true;
    try {
      let n = 0;
      if (x.hostId) n = (await sql`UPDATE hosts SET pan_inoperative = ${flag} WHERE id = ${Number(x.hostId) || 0} RETURNING id`).length;
      else if (x.cohostGuestId) n = (await sql`UPDATE cohost_payout_profiles SET pan_inoperative = ${flag} WHERE guest_id = ${Number(x.cohostGuestId) || 0} RETURNING guest_id`).length;
      if (!n) return res.status(404).json({ error: 'Payee not found.' });
      await logAudit(sql, { action: flag ? 'pan_marked_inoperative' : 'pan_marked_operative', success: true, actorType: 'admin', ...ADMIN_AUDIT,
        targetType: x.hostId ? 'host' : 'guest', targetId: Number(x.hostId || x.cohostGuestId) });
      return res.status(200).json({ success: true, inoperative: flag });
    } catch (err) {
      console.error('setPanInoperative failed:', err);
      return res.status(err.code === '42703' ? 409 : 500).json({ error: err.code === '42703' ? 'Run sql/migration_tds.sql first.' : 'Could not update this PAN.' });
    }
  }

  // ---- Photos removed for showing contact details (_photo-guard.js) ----
  // GET ?photoRemovals=1 · POST { restorePhoto: { removalId } }
  if (req.method === 'GET' && req.query.photoRemovals === '1') {
    // New stay photos taken far from the listing's pin, or with no
    // location: listed for review, never refused (_photo-location.js).
    let locationFlags = [];
    try { locationFlags = await flaggedPhotoLocations(sql); } catch (err) { console.error('photo location flags failed:', err.message); }
    return res.status(200).json({ removals: await listRemovals(sql, { limit: 200 }), locationFlags, checking: !!process.env.ANTHROPIC_API_KEY });
  }

  // ---- Photo test: both photo rules on one photo, nothing saved ----
  // POST { photoTest: { url, listingId, location: { lat, lng } | null } }
  // The photo is uploaded by the admin page (purpose 'admin-photo-test', so
  // the upload check leaves it alone), checked here, then deleted.
  if (req.method === 'POST' && req.body && req.body.photoTest) {
    const t = req.body.photoTest;
    const url = String(t.url || '').trim();
    if (!/^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\//i.test(url)) return res.status(400).json({ error: 'Upload the photo first.' });
    try {
      const listing = t.listingId ? (await sql`SELECT id, property_name, latitude, longitude, listing_type FROM listings WHERE id = ${Number(t.listingId) || 0}`)[0] : null;
      const pin = listing && listing.latitude != null && listing.longitude != null ? { lat: Number(listing.latitude), lng: Number(listing.longitude) } : null;
      const loc = t.location && typeof t.location === 'object' ? t.location : null;
      const [contact, location] = await Promise.all([
        checkPhoto(url).catch(err => ({ status: 'error', error: err.message })),
        Promise.resolve(judgeLocation(loc, pin))
      ]);
      await deleteUploadedDocument(url).catch(() => {});
      const contactBad = contact.status === 'flagged';
      const locationBad = !location.ok;
      const verdict = contactBad && locationBad ? 'both' : contactBad ? 'contact' : locationBad ? 'location' : (contact.status === 'clean' ? 'accepted' : 'unchecked');
      await logAudit(sql, { action: 'photo_test_run', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'listing', targetId: listing ? listing.id : null,
        metadata: { verdict, contact: contact.status, location: location.status, km: location.km == null ? null : location.km } });
      return res.status(200).json({
        verdict,
        listing: listing ? { id: listing.id, name: listing.property_name, pinSet: !!pin, experience: listing.listing_type === 'experience' } : null,
        contact: { status: contact.status, findings: contact.findings || [], error: contact.error || null, keyMissing: !!contact.noKey },
        location
      });
    } catch (err) {
      console.error('photoTest failed:', err);
      await deleteUploadedDocument(url).catch(() => {});
      return res.status(500).json({ error: 'The test could not run. Please try again.' });
    }
  }
  if (req.method === 'POST' && req.body && req.body.restorePhoto) {
    try {
      const out = await restoreRemoval(sql, Number(req.body.restorePhoto.removalId) || 0, ADMIN_ACTOR);
      if (out.error) return res.status(out.error === 'Not found.' ? 404 : 409).json({ error: out.error });
      await logAudit(sql, { action: 'photo_restored', success: true, actorType: 'admin', ...ADMIN_AUDIT,
        targetType: 'photo_removal', targetId: Number(req.body.restorePhoto.removalId) || 0 });
      return res.status(200).json({ success: true, note: out.note });
    } catch (err) {
      console.error('restorePhoto failed:', err);
      return res.status(500).json({ error: 'Could not restore this photo.' });
    }
  }

  // Guest ID proofs are no longer collected or reviewed (Sept 2026): the host
  // checks a government photo ID at check-in. Files uploaded before that are
  // erased by purgeReviewedIdDocuments below.

  // ---- Audit history (admin only) ----
  // GET ?auditLog=1 [&who=admin|host|guest|cohost|system] [&q=text]
  //     [&from=YYYY-MM-DD] [&to=YYYY-MM-DD] [&before=<id>]
  // Newest first, 100 at a time; pass the last id as `before` for the
  // next page. Read-only: nothing here can change or delete an entry, and
  // no endpoint anywhere deletes audit rows (DPDP Rules: keep processing
  // logs at least one year — Aerva keeps them indefinitely).
  if (req.method === 'GET' && req.query.auditLog === '1') {
    // ?source=admin — the dedicated, append-only admin_audit_log, with the
    // admin's id, IP and device (see migration_admin_audit_log.sql).
    if (req.query.source === 'admin') {
      try {
        const q = typeof req.query.q === 'string' && req.query.q.trim() ? '%' + req.query.q.trim().slice(0, 80).replace(/[%_\\]/g, m => '\\' + m) + '%' : null;
        const day = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
        const from = day(req.query.from);
        const to = day(req.query.to);
        const before = Number(req.query.before) > 0 ? Number(req.query.before) : null;
        const rows = await sql`
          SELECT id, at, admin_id, admin_email, action, success, target_type, target_id, details, ip, user_agent
          FROM admin_audit_log
          WHERE (${q}::text IS NULL OR action ILIKE ${q} OR admin_email ILIKE ${q} OR ip ILIKE ${q} OR details::text ILIKE ${q})
            -- The page shows India time, so the From / To days are India days (not the database's UTC days).
            AND (${from}::date IS NULL OR at >= (${from}::date::timestamp AT TIME ZONE 'Asia/Kolkata'))
            AND (${to}::date IS NULL OR at < ((${to}::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'))
            AND (${before}::bigint IS NULL OR id < ${before})
          ORDER BY id DESC
          LIMIT 101
        `;
        return res.status(200).json({
          entries: rows.slice(0, 100).map(r => ({
            id: Number(r.id), at: r.at, action: r.action, success: r.success !== false,
            who: 'admin', by: r.admin_email || (r.admin_id ? `admin #${r.admin_id}` : null),
            target: r.target_type ? `${r.target_type}${r.target_id != null ? ' #' + r.target_id : ''}` : null,
            details: r.details || null, ip: r.ip || null, device: r.user_agent || null
          })),
          hasMore: rows.length > 100
        });
      } catch (err) {
        console.error('admin audit view failed:', err);
        return res.status(500).json({ error: 'Could not load admin actions. Has migration_admin_audit_log.sql been run?' });
      }
    }
    try {
      const WHO = ['admin', 'host', 'guest', 'cohost', 'system'];
      const who = WHO.includes(req.query.who) ? req.query.who : null;
      const q = typeof req.query.q === 'string' && req.query.q.trim() ? '%' + req.query.q.trim().slice(0, 80).replace(/[%_\\]/g, m => '\\' + m) + '%' : null;
      const day = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
      const from = day(req.query.from);
      const to = day(req.query.to);
      const before = Number(req.query.before) > 0 ? Number(req.query.before) : null;
      const rows = await sql`
        SELECT id, created_at, action, success, actor_type, actor_identifier, target_type, target_id, metadata
        FROM audit_log
        WHERE (${who}::text IS NULL OR actor_type = ${who})
          AND (${q}::text IS NULL OR action ILIKE ${q} OR actor_identifier ILIKE ${q} OR target_type ILIKE ${q} OR metadata::text ILIKE ${q})
          AND (${from}::date IS NULL OR created_at >= (${from}::date::timestamp AT TIME ZONE 'Asia/Kolkata'))
          AND (${to}::date IS NULL OR created_at < ((${to}::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'))
          AND (${before}::int IS NULL OR id < ${before})
        ORDER BY id DESC
        LIMIT 101
      `;
      return res.status(200).json({
        entries: rows.slice(0, 100).map(r => ({
          id: r.id, at: r.created_at, action: r.action, success: r.success !== false,
          who: r.actor_type || 'system', by: r.actor_identifier || null,
          target: r.target_type ? `${r.target_type}${r.target_id != null ? ' #' + r.target_id : ''}` : null,
          details: r.metadata || null
        })),
        hasMore: rows.length > 100
      });
    } catch (err) {
      console.error('auditLog view failed:', err);
      return res.status(500).json({ error: 'Could not load the audit history right now.' });
    }
  }

  // ---- Review policy + conflicts (admin only) ----
  // GET ?reviewPolicy=1 — the written policy plus the conflict queue.
  // Admin-only by construction: it sits below the auth gate above, and
  // nothing in it is ever served to a guest or host.
  if (req.method === 'GET' && req.query.reviewPolicy === '1') {
    try {
      // Reviews an admin should read, newest first. Deliberately a small
      // set of pointed queries rather than one clever join — each maps to
      // a named check in CONFLICT_CHECKS so the UI can explain WHY a row
      // is here, which a generic "suspicious" list never can.
      const mutualLow = await sql`
        SELECT lr.id AS listing_review_id, gr.id AS guest_review_id, lr.order_id,
               lr.comment AS guest_comment, gr.comment AS host_comment, lr.created_at
        FROM listing_reviews lr
        JOIN guest_reviews gr ON gr.order_id = lr.order_id
        WHERE lr.admin_reverted_at IS NULL AND gr.admin_reverted_at IS NULL
          AND (lr.hygiene + lr.communication + lr.services + lr.value_rating + lr.location) / 5 < 3
          AND gr.rating < 3
        ORDER BY lr.created_at DESC LIMIT 50
      `;
      const reported = await sql`
        SELECT id, order_id, comment, reported_at, reported_reason, 'listing_review' AS kind
        FROM listing_reviews WHERE reported_at IS NOT NULL AND admin_reverted_at IS NULL
        UNION ALL
        SELECT id, order_id, comment, reported_at, reported_reason, 'guest_review' AS kind
        FROM guest_reviews WHERE reported_at IS NOT NULL AND admin_reverted_at IS NULL
        ORDER BY reported_at DESC LIMIT 50
      `;
      // A single review far below the listing's own history — the classic
      // grudge shape. Needs at least 3 prior reviews to mean anything.
      const outliers = await sql`
        SELECT lr.id, lr.order_id, lr.listing_id, lr.comment, lr.created_at,
               (lr.hygiene + lr.communication + lr.services + lr.value_rating + lr.location) / 5 AS this_score,
               agg.avg_score, agg.n
        FROM listing_reviews lr
        JOIN (
          SELECT listing_id, AVG((hygiene + communication + services + value_rating + location) / 5) AS avg_score, COUNT(*) AS n
          FROM listing_reviews WHERE admin_reverted_at IS NULL GROUP BY listing_id
        ) agg ON agg.listing_id = lr.listing_id
        WHERE lr.admin_reverted_at IS NULL AND agg.n >= 3
          AND (lr.hygiene + lr.communication + lr.services + lr.value_rating + lr.location) / 5 < agg.avg_score - 1.5
        ORDER BY lr.created_at DESC LIMIT 50
      `;
      const heldCount = await sql`
        SELECT
          (SELECT COUNT(*) FROM listing_reviews WHERE published_at IS NULL AND admin_reverted_at IS NULL) AS listing_held,
          (SELECT COUNT(*) FROM guest_reviews   WHERE published_at IS NULL AND admin_reverted_at IS NULL) AS guest_held
      `;
      // Guests' photos on reviews (migration 2026-11-09-08), newest first,
      // so an admin can take out any single one. [] before the migration.
      const withPhotos = (await sql`
        SELECT lr.id, lr.order_id, lr.listing_id, l.property_name, g.name AS guest_name, lr.comment,
               lr.created_at, lr.published_at, COALESCE(to_jsonb(lr)->'photos', '[]'::jsonb) AS photos
        FROM listing_reviews lr JOIN listings l ON l.id = lr.listing_id LEFT JOIN guests g ON g.id = lr.guest_id
        WHERE lr.admin_reverted_at IS NULL AND COALESCE(to_jsonb(lr)->'photos', '[]'::jsonb) <> '[]'::jsonb
        ORDER BY lr.created_at DESC LIMIT 50
      `).map(r => Object.assign(r, { photos: reviewPhotosOut(r.photos) }));
      return res.status(200).json({
        policy: REVIEW_POLICY,
        ladders: describeLadders(),
        windowDays: REVIEW_WINDOW_DAYS,
        checks: CONFLICT_CHECKS,
        conflicts: { mutualLow, reported, outliers },
        withPhotos,
        held: heldCount[0] || { listing_held: 0, guest_held: 0 }
      });
    } catch (err) {
      console.error('reviewPolicy error:', err);
      return res.status(500).json({ error: 'Could not load the review policy right now.' });
    }
  }

  // ---- Listing location suggestions (admin only) ----
  // GET ?listingCities=1 — distinct cities and areas across approved
  // listings, each with a count.
  //
  // Deliberately NOT a geocoder lookup. Suggesting places from Google
  // would offer cities Aerva has no property in, so an admin could type a
  // perfectly valid suggestion and get zero results. Sourcing from the
  // listings themselves means every suggestion is guaranteed to match
  // something, and the counts tell you how much before you click.
  if (req.method === 'GET' && req.query.listingCities === '1') {
    try {
      const rows = await sql`
        SELECT city AS name, 'city' AS kind, COUNT(*) AS n
        FROM listings
        WHERE status = 'approved' AND city IS NOT NULL AND btrim(city) <> ''
        GROUP BY city
        UNION ALL
        SELECT area AS name, 'area' AS kind, COUNT(*) AS n
        FROM listings
        WHERE status = 'approved' AND area IS NOT NULL AND btrim(area) <> ''
        GROUP BY area
        ORDER BY n DESC, name ASC
        LIMIT 200
      `;
      // Deduplicated because a place is often recorded as both — Bandra is
      // an area of Mumbai on one listing and the city on another. The
      // higher count wins, since that is the more common usage.
      const seen = {};
      rows.forEach(r => {
        const key = String(r.name).trim().toLowerCase();
        const n = Number(r.n) || 0;
        if (!seen[key] || n > seen[key].count) seen[key] = { name: String(r.name).trim(), kind: r.kind, count: n };
      });
      const places = Object.values(seen).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
      return res.status(200).json({ places });
    } catch (err) {
      console.error('listingCities error:', err);
      return res.status(500).json({ error: 'Could not load locations.' });
    }
  }

  // ---- Property lookup (admin only) ----
  // GET ?propertyLookup=<query> — find a listing by name, city or id, and
  // return its live numbers plus the history of when it reached each rung.
  //
  // Exists because typing scores by hand does not scale: with a thousand
  // listings an admin needs to pull up ONE and see what it actually holds,
  // not approximate it.
  if (req.method === 'GET' && req.query.propertyLookup !== undefined) {
    try {
      const q = String(req.query.propertyLookup || '').trim();
      if (q.length < 2 && !/^[0-9]$/.test(q)) return res.status(400).json({ error: 'Type at least two characters.' });
      const asId = /^[0-9]+$/.test(q) ? Number(q) : -1;
      const like = '%' + q.toLowerCase() + '%';

      const rows = await sql`
        SELECT l.id, l.property_name, l.city, l.area, l.property_type, l.nightly_rate,
               COUNT(r.id)        AS reviews,
               AVG(r.hygiene)       AS hygiene,
               AVG(r.communication) AS communication,
               AVG(r.services)      AS services,
               AVG(r.value_rating)  AS value,
               AVG(r.location)      AS location
        FROM listings l
        LEFT JOIN listing_reviews r
          ON r.listing_id = l.id AND r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL
          AND r.hygiene IS NOT NULL -- stay reviews only, same as the sweep
        WHERE l.status = 'approved'
          AND (l.id = ${asId} OR lower(l.property_name) LIKE ${like} OR lower(COALESCE(l.city,'')) LIKE ${like})
        GROUP BY l.id
        ORDER BY COUNT(r.id) DESC, l.property_name ASC
        LIMIT 25
      `;

      const minPool = Math.min(...PROPERTY_TIERS.map(x => x.minReviews));
      let cutoffs = {};
      try {
        const pool = await sql`
          SELECT AVG(r.hygiene) AS hygiene, AVG(r.communication) AS communication,
                 AVG(r.services) AS services, AVG(r.value_rating) AS value, AVG(r.location) AS location
          FROM listing_reviews r
          JOIN listings l ON l.id = r.listing_id AND l.status = 'approved'
          WHERE r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL
            AND r.hygiene IS NOT NULL -- stay reviews only, same as the sweep
          GROUP BY r.listing_id HAVING COUNT(*) >= ${minPool}
        `;
        cutoffs = propertyCutoffs(pool.map(r => reviewScore({
          hygiene: Number(r.hygiene), communication: Number(r.communication),
          services: Number(r.services), value: Number(r.value), location: Number(r.location)
        }, REVIEW_FACTORS)));
      } catch (err) { console.error('lookup cutoffs failed:', err); }

      const results = rows.map(r => {
        const n = Number(r.reviews) || 0;
        const factors = n > 0 ? {
          hygiene: Number(r.hygiene), communication: Number(r.communication),
          services: Number(r.services), value: Number(r.value), location: Number(r.location)
        } : null;
        const t = factors ? propertyTier({ reviewCount: n, factors }, cutoffs) : null;
        const f = factors ? propertyFlag({ reviewCount: n, factors }) : null;
        return {
          id: r.id, name: r.property_name, city: r.city, area: r.area,
          propertyType: r.property_type, nightlyRate: Number(r.nightly_rate) || 0,
          reviewCount: n,
          factors: factors || { hygiene: 0, communication: 0, services: 0, value: 0, location: 0 },
          score: factors ? Number(reviewScore(factors, REVIEW_FACTORS).toFixed(3)) : null,
          tier: t ? { key: t.key, label: t.label } : null,
          flag: f ? { key: f.key, label: f.label } : null
        };
      });
      return res.status(200).json({ results, cutoffs });
    } catch (err) {
      console.error('propertyLookup error:', err);
      return res.status(500).json({ error: 'Could not search listings right now.' });
    }
  }

  // ---- Recorded standing history (admin only) ----
  // GET ?tierHistory=<id>&subject=listing|host|guest
  //
  // Reads the LOGGED history written by the daily sweep, not a replay.
  // The earlier version replayed old scores against today's cutoffs,
  // which answered a subtly different question: the bands are relative,
  // so "score 4.93" only means something alongside the bar that applied
  // that day. Each logged row carries its own cutoff snapshot, so a row
  // from last March can still be read correctly.
  if (req.method === 'GET' && req.query.tierHistory !== undefined) {
    try {
      const subjectId = Number(req.query.tierHistory);
      const subject = ['listing', 'host', 'guest'].includes(req.query.subject) ? req.query.subject : 'listing';
      if (!subjectId) return res.status(400).json({ error: 'Which subject?' });

      const rows = await tierHistoryFor(sql, subject, subjectId, 100);
      const current = await sql`
        SELECT tier_key, score, review_count, metric, updated_at
        FROM tier_current WHERE subject_type = ${subject} AND subject_id = ${subjectId}
      `;
      return res.status(200).json({
        subject, subjectId,
        current: current[0] || null,
        history: rows,
        note: rows.length ? null
          : 'No recorded changes yet. History is written by the daily sweep (/api/get-listings?reviewSweep=1); nothing is backfilled for the period before it first ran.'
      });
    } catch (err) {
      console.error('tierHistory error:', err);
      return res.status(500).json({ error: 'Could not load that history.' });
    }
  }

  // ---- Tier simulator (admin only) ----
  // POST { simulateTier: { kind: 'guest'|'host', ...inputs } }
  //
  // Runs the REAL ladder from _tiers.js on hypothetical numbers. That is
  // the entire point: a simulator that reimplements the maths would agree
  // with itself and disagree with production, which is worse than having
  // no simulator at all. Any retune of a threshold changes this answer on
  // the next deploy with no edit here.
  //
  // Returns the verdict AND why, gate by gate, so an admin can see which
  // requirement failed rather than just that one did.
  if (req.method === 'POST' && req.body && req.body.simulateTier) {
    try {
      const inp = req.body.simulateTier || {};
      const kind = ['host', 'property'].includes(inp.kind) ? inp.kind : 'guest';
      const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

      if (kind === 'property') {
        const factors = {
          hygiene: num(inp.hygiene), communication: num(inp.communication),
          services: num(inp.services), value: num(inp.value), location: num(inp.location)
        };
        const reviewCount = num(inp.reviewCount);
        const stats = { reviewCount, factors };
        // Property bands are RELATIVE, so a simulation needs a field to
        // rank against. The live cutoffs are used by default, so the
        // simulator answers the question an admin is actually asking:
        // would this listing be badged today, against today's platform.
        const minPool = Math.min(...PROPERTY_TIERS.map(x => x.minReviews));
        let cutoffs = {};
        try {
          const pool = await sql`
            SELECT AVG(r.hygiene) AS hygiene, AVG(r.communication) AS communication,
                   AVG(r.services) AS services, AVG(r.value_rating) AS value,
                   AVG(r.location) AS location
            FROM listing_reviews r
            JOIN listings l ON l.id = r.listing_id AND l.status = 'approved'
            WHERE r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL
              AND r.hygiene IS NOT NULL -- stay reviews only, same as the sweep
            GROUP BY r.listing_id
            HAVING COUNT(*) >= ${minPool}
          `;
          cutoffs = propertyCutoffs(pool.map(r => reviewScore({
            hygiene: Number(r.hygiene), communication: Number(r.communication),
            services: Number(r.services), value: Number(r.value), location: Number(r.location)
          }, REVIEW_FACTORS)));
        } catch (err) { console.error('simulator cutoffs failed:', err); }

        const t = propertyTier(stats, cutoffs), f = propertyFlag(stats);
        const score = reviewScore(factors, REVIEW_FACTORS);
        const haveCutoffs = Object.keys(cutoffs).length > 0;
        const trace = PROPERTY_TIERS.map(tt => {
          const fails = [];
          if (reviewCount < tt.minReviews) fails.push(`fewer than ${tt.minReviews} reviews`);
          if (score < tt.minScore) fails.push(`score ${score.toFixed(3)} below floor ${tt.minScore}`);
          if (!haveCutoffs) fails.push('too few reviewed listings on the platform to rank against');
          else if (score < cutoffs[tt.key]) fails.push(`score ${score.toFixed(3)} below the top ${tt.topPercent}% cutoff of ${Number(cutoffs[tt.key]).toFixed(3)}`);
          return { label: tt.label, pass: fails.length === 0, blockedBy: fails };
        });
        return res.status(200).json({
          kind, score: Number(score.toFixed(3)),
          tier: t ? { key: t.key, label: t.label } : null,
          flag: f ? { key: f.key, label: f.label } : null,
          cutoffs, publicBadge: !!t, trace
        });
      }

      if (kind === 'host') {
        const factors = {
          hygiene: num(inp.hygiene), communication: num(inp.communication),
          services: num(inp.services), value: num(inp.value), location: num(inp.location)
        };
        const hasFactors = REVIEW_FACTORS.some(f => num(factors[f.key]) > 0);
        const reviewCount = num(inp.reviewCount);
        const totalPayout = num(inp.totalPayout);
        const tier = hostTier({ totalPayout, reviewCount, factors: hasFactors ? factors : undefined });
        const score = hasFactors ? reviewScore(factors, REVIEW_FACTORS) : 0;

        // Walk every rung and record which gate stopped them. Reported
        // highest-first, so the first 'pass' is the answer.
        const trace = HOST_TIERS.map(t => {
          const fails = [];
          if (totalPayout < t.minPayout) fails.push(`payout below ${t.minPayout}`);
          if (reviewCount < t.minReviews) fails.push(`fewer than ${t.minReviews} reviews`);
          if (hasFactors && reviewCount > 0) {
            if (score < t.minScore) fails.push(`score ${score.toFixed(3)} below ${t.minScore}`);
            const weak = t.minFactor ? weakestFactor(factors, t.minFactor, REVIEW_FACTORS) : null;
            if (weak) fails.push(`${weak.label.toLowerCase()} ${weak.value.toFixed(2)} below floor ${t.minFactor}`);
          }
          return { label: t.label, pass: fails.length === 0, blockedBy: fails };
        });
        return res.status(200).json({
          kind, score: Number(score.toFixed(3)),
          tier: tier ? { key: tier.key, label: tier.label, icon: tier.icon } : null,
          publicBadge: !!(tier && ['elite', 'golden_elite', 'aerva_elite'].includes(tier.key)),
          trace
        });
      }

      const factors = {
        cleanliness: num(inp.cleanliness), communication: num(inp.communication),
        respectful: num(inp.respectful), rules: num(inp.rules)
      };
      const hasFactors = GUEST_FACTORS.some(f => num(factors[f.key]) > 0);
      const reviewCount = num(inp.reviewCount);
      const bookingCount = num(inp.bookingCount);
      const qualifyingBookings = inp.qualifyingBookings !== undefined ? num(inp.qualifyingBookings) : bookingCount;
      const totalSpend = num(inp.totalSpend);
      const stats = { totalSpend, bookingCount, qualifyingBookings, reviewCount,
                      factors: hasFactors ? factors : undefined };
      const tier = guestTier(stats);
      const score = hasFactors ? reviewScore(factors, GUEST_FACTORS) : 0;
      const avgValue = bookingCount > 0 ? totalSpend / bookingCount : 0;
      const band = bookingValueBand(avgValue);

      const trace = GUEST_TIERS.map(t => {
        const fails = [];
        if (totalSpend < t.minSpend) fails.push(`spend below ${t.minSpend}`);
        const needBookings = reviewCount > 0
          ? t.minBookings
          : (t.unreviewedBookings === null ? Infinity : t.unreviewedBookings);
        if (qualifyingBookings < needBookings) {
          fails.push(needBookings === Infinity
            ? 'unreachable without at least one rated review'
            : `fewer than ${needBookings} qualifying bookings${reviewCount > 0 ? '' : ' (unreviewed bar)'}`);
        }
        if (reviewCount < t.minRatedReviews) fails.push(`fewer than ${t.minRatedReviews} rated reviews`);
        if (t.minAvgValue && bookingCount > 0 && avgValue < t.minAvgValue) {
          fails.push(`average booking ${Math.round(avgValue)} below ${t.minAvgValue}`);
        }
        if (hasFactors && reviewCount > 0 && score < t.minScore) {
          fails.push(`score ${score.toFixed(3)} below ${t.minScore}`);
        }
        return { label: t.label, pass: fails.length === 0, blockedBy: fails };
      });
      return res.status(200).json({
        kind, score: Number(score.toFixed(3)),
        avgBooking: Math.round(avgValue),
        band: { label: band.label, multiplier: band.multiplier },
        qualifyingMin: QUALIFYING_BOOKING_MIN,
        tier: tier ? { key: tier.key, label: tier.label } : null,
        trace
      });
    } catch (err) {
      console.error('simulateTier error:', err);
      return res.status(500).json({ error: 'Could not run that simulation.' });
    }
  }

  // ---- Admin removes one photo from a guest's review ----
  // POST { removeReviewPhoto: { reviewId, url, reason } }
  // The review itself stays; only that photo goes. The URL is kept in the
  // audit log, so it can be put back by hand if it was a mistake.
  if (req.method === 'POST' && req.body && req.body.removeReviewPhoto) {
    try {
      const x = req.body.removeReviewPhoto || {};
      const reviewId = Number(x.reviewId) || 0;
      const url = typeof x.url === 'string' ? x.url.trim() : '';
      const why = typeof x.reason === 'string' ? x.reason.trim().slice(0, 500) : '';
      if (!reviewId || !url) return res.status(400).json({ error: 'Which review, and which photo?' });
      let rows;
      try {
        rows = await sql`
          UPDATE listing_reviews r SET photos = COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(r.photos) e WHERE e <> to_jsonb(${url}::text)), '[]'::jsonb)
          WHERE r.id = ${reviewId} AND r.photos ? ${url}
          RETURNING r.id, r.order_id, r.listing_id, r.photos`;
      } catch (err) {
        if (err && err.code === '42703') return res.status(409).json({ error: 'Review photos are not switched on yet (database update 2026-11-09-08-review-photos.sql).' });
        throw err;
      }
      if (!rows.length) return res.status(404).json({ error: 'That photo is not on this review (already removed?).' });
      await logAudit(sql, {
        action: 'review_photo_removed', success: true, actorType: 'admin', ...ADMIN_AUDIT,
        targetType: 'listing_review', targetId: reviewId,
        metadata: { orderId: rows[0].order_id, listingId: rows[0].listing_id, url, reason: why || null }
      });
      return res.status(200).json({ success: true, photos: reviewPhotosOut(rows[0].photos) });
    } catch (err) {
      console.error('removeReviewPhoto error:', err);
      return res.status(500).json({ error: 'Could not remove that photo right now.' });
    }
  }

  // ---- Admin reverts a review ----
  // POST { revertReview: { kind: 'listing'|'guest', id, reason } }
  // Withdraws it from display AND from every tier calculation. The row is
  // kept, not deleted: a dispute can be re-examined, and deleting would
  // erase the evidence the decision rested on.
  if (req.method === 'POST' && req.body && req.body.revertReview) {
    try {
      const { kind, id, reason } = req.body.revertReview;
      const reviewId = Number(id);
      const why = typeof reason === 'string' ? reason.trim() : '';
      if (!reviewId || (kind !== 'listing' && kind !== 'guest')) {
        return res.status(400).json({ error: 'Which review, and of which kind?' });
      }
      // A reason is required. An unexplained revert is indistinguishable
      // from a mistake when someone reads the audit log a year later.
      if (why.length < 10) return res.status(400).json({ error: 'Please record why this review is being reverted.' });

      const adminId = hasValidSession ? sessionPayload.listingId : null;
      const rows = kind === 'listing'
        ? await sql`
            UPDATE listing_reviews
            SET admin_reverted_at = now(), admin_reverted_by = ${adminId}, admin_revert_reason = ${why}
            WHERE id = ${reviewId} AND admin_reverted_at IS NULL
            RETURNING id, order_id, host_id, listing_id`
        : await sql`
            UPDATE guest_reviews
            SET admin_reverted_at = now(), admin_reverted_by = ${adminId}, admin_revert_reason = ${why}
            WHERE id = ${reviewId} AND admin_reverted_at IS NULL
            RETURNING id, order_id, guest_id`;
      if (!rows.length) return res.status(404).json({ error: 'Review not found, or already reverted.' });

      await logAudit(sql, {
        action: 'review_reverted', success: true, actorType: 'admin', ...ADMIN_AUDIT,
        targetType: kind === 'listing' ? 'listing_review' : 'guest_review', targetId: reviewId,
        metadata: { orderId: rows[0].order_id, reason: why }
      });

      // Badges normally move only on a quarterly review day. A revert is
      // the exception: queue the affected subjects so the next daily sweep
      // (02:00 UTC) re-runs the last review without this review — within
      // 48 hours, and in practice within 24. A property review affects
      // the listing's rank AND its host; a guest review affects the guest.
      const r0 = rows[0];
      const queued = await requestTierRecompute(sql, kind === 'listing'
        ? [{ type: 'listing', id: r0.listing_id, reason: `revert:listing_review:${reviewId}` },
           { type: 'host', id: r0.host_id, reason: `revert:listing_review:${reviewId}` }]
        : [{ type: 'guest', id: r0.guest_id, reason: `revert:guest_review:${reviewId}` }]);
      return res.status(200).json({
        success: true,
        badgeUpdate: queued
          ? 'Review withdrawn now. Affected badges update within 48 hours.'
          : 'Review withdrawn now, but the badge update could not be scheduled. Badges will correct at the next quarterly review.'
      });
    } catch (err) {
      console.error('revertReview error:', err);
      return res.status(500).json({ error: 'Could not revert that review right now.' });
    }
  }

  if (req.method === 'POST') {
    // ---- Compliance requirements: a general mechanism for "every
    // listing needs X, but some already-approved ones don't have it" —
    // not specific to any one field. Adding a future requirement means
    // registering a new key in _compliance.js (a message + a query for
    // which listings are missing it), not building a new one-off
    // feature each time.

    // ---- Admin-triggered: scan every listing for one requirement,
    // flagging whichever don't currently meet it. Safe to re-run — the
    // partial unique index on compliance_flags means a listing that's
    // already flagged and still unresolved doesn't get a second,
    // duplicate flag.
    if (req.body && req.body.runComplianceCheck) {
      try {
        const { key } = req.body.runComplianceCheck;
        if (!COMPLIANCE_CHECKS[key]) return res.status(400).json({ error: `Unknown compliance requirement: ${key}` });
        // Same scan the daily job runs — one implementation, so a manual
        // run and the automatic one can never behave differently.
        const r = await runComplianceScan(sql, key);
        await logAudit(sql, {
          action: 'compliance_check_run', success: true, actorType: 'admin', ...ADMIN_AUDIT,
          targetType: 'compliance', targetId: null,
          metadata: { key, affectedCount: r.affected, newlyFlagged: r.flagged, emailed: r.emailed }
        });
        return res.status(200).json({ success: true, affectedCount: r.affected, newlyFlagged: r.flagged, emailed: r.emailed });
      } catch (err) {
        console.error('get-pending-listings (runComplianceCheck) error:', err);
        return res.status(500).json({ error: 'Could not run this compliance check right now. Please try again in a minute.' });
      }
    }

    // ---- Cron-callable (or admin-triggered): blocks every listing whose
    // deadline has passed without being resolved. Uses the SAME
    // x-admin-secret auth already checked above — a scheduled job sends
    // that header the same way a manual admin action would, no separate
    // secret mechanism needed.
    // POST { complianceDecision: { flagId, action: 'block'|'extend'|'dismiss'|'unblock', note } }
    // A super admin decides each flag (owner, 25 Nov 2026: "Flag them only
    // and then super admin can take action").
    if (req.body && req.body.complianceDecision) {
      if (!(await isSuperNow())) return res.status(403).json({ error: 'Only a super admin can act on a compliance flag.' });
      const { flagId, action, note } = req.body.complianceDecision;
      const f = (await sql`SELECT cf.*, l.status AS listing_status FROM compliance_flags cf JOIN listings l ON l.id = cf.listing_id WHERE cf.id = ${Number(flagId) || 0}`)[0];
      if (!f) return res.status(404).json({ error: 'Flag not found.' });
      const why = String(note || '').trim().slice(0, 500);
      try {
        if (action === 'block') {
          if (f.listing_status === 'approved') {
            await sql`UPDATE listings SET status = 'blocked', admin_status_reason = ${f.message}, status_before_compliance_block = ${f.listing_status} WHERE id = ${f.listing_id}`;
          }
          await sql`UPDATE compliance_flags SET auto_blocked = TRUE WHERE id = ${f.id}`;
        } else if (action === 'unblock') {
          await sql`UPDATE listings SET status = COALESCE(status_before_compliance_block, 'approved'), status_before_compliance_block = NULL WHERE id = ${f.listing_id} AND status = 'blocked'`;
          await sql`UPDATE compliance_flags SET auto_blocked = FALSE, deadline = GREATEST(deadline, now() + interval '7 days') WHERE id = ${f.id}`;
        } else if (action === 'extend') {
          await sql`UPDATE compliance_flags SET deadline = GREATEST(deadline, now()) + interval '7 days' WHERE id = ${f.id}`;
        } else if (action === 'dismiss') {
          if (!why) return res.status(400).json({ error: 'Say why it is dismissed.' });
          await sql`UPDATE compliance_flags SET resolved_at = now() WHERE id = ${f.id}`;
          if (f.auto_blocked) await sql`UPDATE listings SET status = COALESCE(status_before_compliance_block, 'approved'), status_before_compliance_block = NULL WHERE id = ${f.listing_id} AND status = 'blocked'`;
        } else return res.status(400).json({ error: 'Choose block, extend, unblock or dismiss.' });
        await logAudit(sql, { action: 'compliance_decision', success: true, actorType: 'admin', actorIdentifier: ADMIN_ACTOR, targetType: 'listing', targetId: f.listing_id,
          metadata: { flagId: f.id, decision: action, note: why || null, requirement: f.requirement_key }, ...ADMIN_AUDIT });
        return res.status(200).json({ success: true });
      } catch (err) {
        console.error('complianceDecision failed:', err);
        return res.status(500).json({ error: 'Could not save this decision right now.' });
      }
    }
    if (req.body && req.body.enforceCompliance === true) {
      try {
        // Shared with the daily job in get-listings.js — one implementation,
        // so a deadline is enforced identically however it is triggered.
        const r = await enforceComplianceDeadlines(sql, logAudit);
        return res.status(200).json({ success: true, checked: r.checked, blocked: r.blocked });
      } catch (err) {
        console.error('get-pending-listings (enforceCompliance) error:', err);
        return res.status(500).json({ error: 'Could not apply the compliance deadlines right now. Please try again in a minute.' });
      }
    }

    // ---- Block / unblock / remove / restore an already-approved listing ----
    if (req.body && req.body.setListingStatus) {
      try {
        const { listingId, action, reason } = req.body.setListingStatus;
        const id = Number(listingId);
        const VALID_ACTIONS = { block: 'blocked', unblock: 'approved', remove: 'removed', restore: 'approved' };
        if (!id || !VALID_ACTIONS[action]) {
          return res.status(400).json({ error: 'Invalid listing or action.' });
        }
        const rows = await sql`SELECT id, property_name, host_email, status FROM listings WHERE id = ${id}`;
        const listing = rows[0];
        if (!listing) return res.status(404).json({ error: 'Listing not found.' });

        // Only sensible transitions — this is what stops, say, "unblock"
        // being called on a listing that was never blocked in the first
        // place, or a moderation action landing on a submission that's
        // still just pending review (that's approve-listing.js's job).
        const ALLOWED_FROM = {
          block: ['approved'],
          remove: ['approved', 'blocked'],
          unblock: ['blocked'],
          restore: ['removed'],
        };
        if (!ALLOWED_FROM[action].includes(listing.status)) {
          return res.status(400).json({ error: `Can't ${action} a listing that's currently "${listing.status}".` });
        }

        const newStatus = VALID_ACTIONS[action];
        const isTakedown = action === 'block' || action === 'remove';
        const safeReason = isTakedown && typeof reason === 'string' ? reason.trim().slice(0, 500) || null : null;

        await sql`
          UPDATE listings SET status = ${newStatus}, admin_status_reason = ${safeReason}
          WHERE id = ${id}
        `;
        // Unblocking also ends a check-in promise block (only Aerva unblocks).
        if (action === 'unblock') { try { await sql`UPDATE listings SET checkin_blocked_at = NULL WHERE id = ${id}`; } catch (e) { /* before the database update */ } }

        await logAudit(sql, {
          action: 'listing_status_changed', success: true, actorType: 'admin', ...ADMIN_AUDIT,
          targetType: 'listing', targetId: id,
          metadata: { action, fromStatus: listing.status, toStatus: newStatus, reason: safeReason }
        });

        await sendListingStatusEmail(listing, action, safeReason);

        return res.status(200).json({ success: true, status: newStatus });
      } catch (err) {
        console.error('get-pending-listings (setListingStatus) error:', err);
        return res.status(500).json({ error: 'Could not update this listing right now.' });
      }
    }

    // ---- Auto-refund every held deposit past its 24-hour window ----
    // Admin-triggered rather than a blind cron job — this endpoint does
    // real money movement via Razorpay, so a human clicking "Process" in
    // admin.html is the safety check before it runs, at least until this
    // has been tested enough in production to trust running unattended.
    if (req.body && req.body.processDeposits) {
      // Same job the scheduler runs every 15 minutes (_deposits.js).
      try {
        const out = await releaseDueDeposits(sql, razorpay, { deadlineMs: 8000 });
        return res.status(200).json({ processed: out.processed, results: out.results });
      } catch (err) {
        console.error('get-pending-listings (processDeposits) error:', err);
        return res.status(500).json({ error: 'Could not process deposits right now.' });
      }
    }

    // ---- Resolve a disputed deposit ----
    // An admin decides how much of the deposit compensates the host for
    // damage/etc.; whatever's left over (if anything) goes back to the
    // guest the same way processDeposits refunds do — a partial refund on
    // the original payment. The host's compensation isn't paid out
    // as its own payout row (payouts.kind = 'deposit', _payouts.js
    // createDepositCompensationPayout): sent with RazorpayX when it is set
    // up, otherwise waiting in Payouts for Mark paid. deposit_resolution_amount
    // records the decision for the host's dashboard.
    if (req.body && req.body.resolveDispute) {
      const { orderId, compensationAmount } = req.body.resolveDispute;
      let claimed = false;
      try {
        const rows = await sql`SELECT id, razorpay_payment_id, razorpay_order_id, deposit_amount, deposit_status, charge_currency FROM orders WHERE id = ${orderId}`;
        const order = rows[0];
        if (!order) return res.status(404).json({ error: 'Order not found.' });
        if (order.deposit_status === 'resolving') {
          return res.status(409).json({ error: 'This dispute is already being resolved. Refresh the page.' });
        }
        if (order.deposit_status !== 'disputed') {
          return res.status(400).json({ error: 'This deposit is not currently disputed.' });
        }

        const compensation = Math.max(0, Math.min(Number(compensationAmount) || 0, Number(order.deposit_amount)));
        const guestRefundAmount = Number(order.deposit_amount) - compensation;

        if (guestRefundAmount > 0 && !order.razorpay_payment_id) {
          return res.status(400).json({ error: 'No Razorpay payment is recorded for this booking, so the guest\'s share cannot be refunded automatically.' });
        }

        // Worked out before claiming, so a missing rate never leaves the
        // dispute locked. Same currency-matching rule as processDeposits:
        // a refund goes back in whatever currency was actually charged.
        let refundSubunitAmount = null;
        if (guestRefundAmount > 0) {
          const currency = order.charge_currency || 'INR';
          if (currency === 'INR') {
            refundSubunitAmount = Math.round(guestRefundAmount * 100);
          } else {
            // The same share of what was captured, never today's rate (_currency.js).
            refundSubunitAmount = await refundSubunitForInr(sql, { razorpayOrderId: order.razorpay_order_id, amountInr: guestRefundAmount, currency });
            if (!refundSubunitAmount) {
              return res.status(502).json({ error: `There is no record of the amount charged in ${currency} for this booking, so the deposit cannot be refunded automatically.` });
            }
          }
        }

        // Claim it before any money moves: a double click, or two admins
        // on the same dispute, would otherwise both pass the check above
        // and both refund the guest. Only the request that flips
        // disputed -> resolving carries on.
        const claim = await sql`
          UPDATE orders SET deposit_status = 'resolving'
          WHERE id = ${orderId} AND deposit_status = 'disputed'
          RETURNING id
        `;
        if (!claim.length) {
          return res.status(409).json({ error: 'This dispute is already being resolved. Refresh the page.' });
        }
        claimed = true;

        let refundId = null;
        if (refundSubunitAmount) {
          try {
            const refund = await safeRefund(sql, razorpay, { orderId, paymentId: order.razorpay_payment_id, amountSubunit: refundSubunitAmount, kind: 'deposit_dispute' });
            refundId = refund.id;
          } catch (refundErr) {
            // Nothing was refunded, so reopen the dispute for another try.
            console.error('get-pending-listings (resolveDispute) refund failed:', refundErr);
            await sql`UPDATE orders SET deposit_status = 'disputed' WHERE id = ${orderId} AND deposit_status = 'resolving'`;
            claimed = false;
            await logAudit(sql, {
              action: 'deposit_dispute_resolved', success: false, actorType: 'admin', ...ADMIN_AUDIT,
              targetType: 'order', targetId: orderId,
              metadata: { compensation, guestRefundAmount, reason: razorpayErrorMessage(refundErr) }
            });
            return res.status(502).json({ error: razorpayErrorMessage(refundErr) });
          }
        }

        try {
          await sql`
            UPDATE orders SET
              deposit_status = 'resolved', deposit_resolution_amount = ${compensation}, deposit_refund_id = ${refundId}
            WHERE id = ${orderId}
          `;
        } catch (saveErr) {
          // The refund has gone through. Leaving the order 'resolving'
          // means it can never be refunded a second time; it only needs
          // its record finished by hand.
          console.error(`resolveDispute: refund ${refundId} issued for order ${orderId} but saving failed:`, saveErr);
          return res.status(500).json({ error: `Refund ${refundId} was issued, but saving the result failed. The dispute is locked so it cannot be refunded twice; update order ${orderId} by hand.` });
        }

        // The host's compensation: its own payout (once, whatever happens).
        let payoutId = null, payoutWarning = null;
        if (compensation > 0) {
          try {
            const p = await createDepositCompensationPayout(sql, { orderId, amount: compensation });
            payoutId = p ? p.id : null;
            if (!p) payoutWarning = 'The host payout for the compensation could not be created. Pay it by hand.';
          } catch (payErr) {
            console.error('resolveDispute: compensation payout not created:', payErr);
            payoutWarning = /kind/.test(String(payErr.message)) ? 'Run sql/migration_payout_kinds.sql, then pay this compensation by hand.' : 'The host payout for the compensation could not be created. Pay it by hand.';
            await logAudit(sql, { action: 'deposit_compensation_payout_failed', success: false, actorType: 'admin', ...ADMIN_AUDIT,
              targetType: 'order', targetId: orderId, metadata: { compensation, error: String(payErr.message || payErr).slice(0, 300) } });
          }
        }
        await logAudit(sql, {
          action: 'deposit_dispute_resolved', success: true, actorType: 'admin', ...ADMIN_AUDIT,
          targetType: 'order', targetId: orderId,
          metadata: { compensation, guestRefundAmount, refundId, payoutId }
        });
        await notifyDepositDispute(sql, orderId, 'resolved', { compensation, refunded: guestRefundAmount });
        return res.status(200).json({ success: true, compensation, guestRefundAmount, payoutId, warning: payoutWarning });
      } catch (err) {
        console.error('get-pending-listings (resolveDispute) error:', err);
        // Only reached before any refund was attempted (refund and save
        // failures return above), so reopening is always safe here.
        if (claimed) {
          try { await sql`UPDATE orders SET deposit_status = 'disputed' WHERE id = ${orderId} AND deposit_status = 'resolving'`; } catch (_) {}
        }
        return res.status(500).json({ error: 'Could not resolve this dispute right now.' });
      }
    }

    // ---- Approve or reject a pending Aadhaar/bank submission ----
    // This is the actual human check that pending_review exists for —
    // an admin looking at the uploaded document (or the bank details)
    // and deciding whether it's genuine, rather than the old behavior
    // of trusting any upload automatically.
    // ---- Cancellation coupon owed by a host: recovered from a payout, or written off ----
    // POST { settleHostPenalty: { id, action: 'recovered' | 'written_off', note } }
    if (req.body && req.body.settleHostPenalty) {
      try {
        const { id, action, note } = req.body.settleHostPenalty;
        if (action !== 'recovered' && action !== 'written_off') return res.status(400).json({ error: 'Invalid action.' });
        const why = typeof note === 'string' ? note.trim().slice(0, 300) : '';
        if (action === 'written_off' && !why) return res.status(400).json({ error: 'Please give a reason for writing this off.' });
        const upd = await sql`
          UPDATE host_penalties SET status = ${action}, note = ${why || null}, settled_at = now(), settled_by = ${ADMIN_ACTOR}
          WHERE id = ${Number(id) || 0} AND status = 'owed' RETURNING id, host_id, amount
        `;
        if (!upd.length) return res.status(404).json({ error: 'That amount is not owed any more.' });
        await logAudit(sql, { action: action === 'recovered' ? 'host_penalty_recovered' : 'host_penalty_written_off', success: true, actorType: 'admin', ...ADMIN_AUDIT,
          targetType: 'host', targetId: upd[0].host_id, metadata: { penaltyId: upd[0].id, amount: Number(upd[0].amount), note: why || null } });
        // A coupon the host agreed to cover for a co-host (_cohost-coupon.js):
        // recovered → the co-host's payout is created now; written off →
        // the request is closed and nothing is paid to the co-host.
        await require('./_cohost-coupon').settleDeducted(sql);
        return res.status(200).json({ success: true });
      } catch (err) {
        console.error('settleHostPenalty failed:', err);
        return res.status(500).json({ error: 'Could not save that right now.' });
      }
    }

    // ---- Mark a payout as sent (sent by hand), and tell the host / co-host ----
    // POST { markPayoutPaid: { orderId, payee: 'host' | 'cohost', cohostGuestId?,
    //        reference, arrivingBy (YYYY-MM-DD), tds?, deductCoupons?, kind? } }
    // Finishes the booking's payout row (created automatically at 5 PM on
    // the day after check-in, or here if not yet): amounts come from the booking.
    // payoutId: a payout of its own (deposit compensation, or a change made
    // after the booking's payout was sent) instead.
    // kind 'deposit': the host's security deposit compensation instead.
    // Co-host shares are paid in full. Refused if already sent, or being
    // sent by RazorpayX, or if deductions would take it below zero; and
    // before the day after check-in, or while a stay dispute is open
    // (the payout may still shrink), exactly as automatic payouts are.
    if (req.body && req.body.markPayoutPaid) {
      try {
        const b = req.body.markPayoutPaid;
        // A payout of its own (deposit compensation, or an amount added by a
        // change after the booking's payout was sent), by its id.
        const extra = Number(b.payoutId) ? (await sql`SELECT * FROM payouts WHERE id = ${Number(b.payoutId)} AND COALESCE(to_jsonb(payouts)->>'kind', 'booking') <> 'booking'`)[0] : null;
        if (Number(b.payoutId) && !extra) return res.status(404).json({ error: 'Payout not found.' });
        const orderId = extra ? Number(extra.order_id) : (Number(b.orderId) || 0);
        const isCohost = extra ? extra.payee_type === 'cohost' : b.payee === 'cohost';
        const isDeposit = !!extra || (b.kind === 'deposit' && !isCohost);
        const reference = String(b.reference || '').trim().slice(0, 100);
        if (!reference) return res.status(400).json({ error: 'Enter the bank reference (UTR) for this payout.' });
        const arrivingBy = /^\d{4}-\d{2}-\d{2}$/.test(String(b.arrivingBy || '')) ? b.arrivingBy : null;
        const o = (await sql`SELECT o.id, o.status, (to_jsonb(o)->>'payout_on_cancel')::boolean AS payout_on_cancel, o.payout_amount,
                                    (o.arrival + 1 > (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), 'Asia/Kolkata'))::date) AS before_payout_day
                             FROM orders o JOIN listings l ON l.id = o.listing_id WHERE o.id = ${orderId}`)[0];
        // A guest-cancelled booking still pays the host the part not refunded.
        const payable = o && (o.status === 'paid' || (o.status === 'cancelled' && o.payout_on_cancel === true && Number(o.payout_amount) > 0));
        if (!o || (!payable && !isDeposit)) return res.status(404).json({ error: 'This booking has no payout to make.' });
        if (!isDeposit) {
          if (o.before_payout_day) return res.status(409).json({ error: 'A payout can be made from the day after check-in.' });
          let disputed = [];
          try { disputed = await sql`SELECT 1 FROM stay_disputes WHERE order_id = ${orderId} AND status IN ('open', 'host_responded') LIMIT 1`; } catch (e) { /* table not created yet */ }
          if (disputed.length) return res.status(409).json({ error: 'A problem reported on this stay is open. Decide it in Stay disputes first — the payout may change.' });
          const cpHold = await require('./_checkin-promise').holdFor(sql, orderId);
          if (cpHold) return res.status(409).json({ error: 'This payout is on hold (Aerva’s check-in promise): ' + cpHold.replace(/ \(\d{4}-[^)]*\)/, '') + '.' });
          await createPayoutRows(sql, orderId);
        }
        const payeeGuestId = isCohost ? (extra ? Number(extra.payee_guest_id) : (Number(b.cohostGuestId) || 0)) : null;
        let row = extra;
        if (!extra) try {
          row = (await sql`SELECT * FROM payouts WHERE order_id = ${orderId} AND payee_type = ${isCohost ? 'cohost' : 'host'} AND COALESCE(payee_guest_id, 0) = ${payeeGuestId || 0}
                             AND COALESCE(to_jsonb(payouts)->>'kind', 'booking') = ${isDeposit ? 'deposit' : 'booking'}`)[0];
        } catch (e) { row = null; }
        if (!row) return res.status(404).json({ error: isDeposit ? 'No deposit compensation payout found for this booking.' : isCohost ? 'That co-host has no share in this booking.' : 'No payout found for this booking.' });
        if (row.status === 'sent') return res.status(409).json({ error: 'This payout is already marked paid.' });
        // Bank details changed in the last 48 hours: the owner may not have
        // seen the change email yet (_bank-check.js). Wait, as automatic payouts do.
        // And never to details still being checked: a bank account not verified,
        // a PAN under review again, or co-host details not approved.
        const who = isCohost
          ? (await sql`SELECT status, to_jsonb(p)->>'bank_changed_at' AS at FROM cohost_payout_profiles p WHERE guest_id = ${payeeGuestId}`)[0]
          : (await sql`SELECT bank_status, pan_status, to_jsonb(h)->>'bank_changed_at' AS at FROM hosts h WHERE id = ${row.host_id}`)[0];
        if (!who) return res.status(409).json({ error: 'No payout details on file for this payee.' });
        if (isCohost ? who.status !== 'approved' : (who.bank_status !== 'verified' || who.pan_status === 'pending_review')) {
          return res.status(409).json({ error: 'This payee’s payout details are not verified yet (being checked, or rejected). Payouts stay on hold until they are.' });
        }
        if (bankCheck.inChangeHold(who.at)) return res.status(409).json({ error: 'The payout details were changed in the last 48 hours. Wait until the hold ends before paying.' });
        if (row.status === 'processing') return res.status(409).json({ error: 'RazorpayX is sending this payout. Wait for it to finish.' });
        // With automatic payouts on, never pay by hand what the system pays:
        // use Retry. (Payouts created while they were off can still be
        // recorded here.)
        if (razorpayxReady() && row.auto_eligible) return res.status(409).json({ error: 'Automatic payouts are on. Use Retry instead of paying by hand.' });
        // TDS as the rules give it today (a PAN added since, or marked
        // inoperative) — unless the admin typed the amount.
        // A coupon reimbursed to a co-host (_cohost-coupon.js) carries TDS like their share: always as the rules give it today.
        if (row.kind === 'cohost-coupon' || (!isDeposit && (b.tds === undefined || b.tds === null || b.tds === ''))) row = await refreshTds(sql, row);
        let tds = Number(row.tds), deductions = Number(row.deductions), ids = row.deducted_penalty_ids || [];
        // What the host owes Aerva (paid out, then no longer owed) always comes off.
        if (!isCohost && !b.deductCoupons && (await require('./_checkin-promise').balances(sql, row.host_id)).length) b.deductCoupons = true;
        if (!isCohost) {
          if (b.tds !== undefined && b.tds !== null && b.tds !== '') tds = Math.max(0, Math.round((Number(b.tds) || 0) * 100) / 100);
          if (!b.deductCoupons) { deductions = 0; ids = []; }
          else if (ids.length) {
            // Only coupons still owed and not listed on another payout not yet sent.
            const still = await sql`SELECT hp.id, hp.amount FROM host_penalties hp WHERE hp.id = ANY(${ids}) AND hp.status = 'owed'
                                      AND NOT EXISTS (SELECT 1 FROM payouts p WHERE p.id <> ${row.id} AND p.status IN ('due', 'processing', 'failed') AND hp.id = ANY(p.deducted_penalty_ids))`;
            ids = still.map(r => r.id);
            deductions = Math.round(still.reduce((t, r) => t + Number(r.amount), 0) * 100) / 100;
          }
        }
        const net = Math.round((Number(row.gross) - Number(row.commission) - Number(row.cohost_shares) - deductions - tds + Number(row.gst_passed || 0) - Number(row.tcs || 0)) * 100) / 100;
        if (net < 0) return res.status(400).json({ error: `Deductions (₹${(deductions + tds).toLocaleString('en-IN')}) are more than this payout. Leave the coupon deduction for a larger payout.` });
        // If an admin typed the TDS, the rate shown is the one that amount represents.
        const tdsBase = Number(row.gross) - Number(row.commission) - Number(row.cohost_shares);   // amount due (CA's advice)
        const tdsRate = tds === Number(row.tds) ? Number(row.tds_rate || 0) : (tdsBase > 0 ? Math.round(tds / tdsBase * 10000) / 100 : 0);
        await sql`UPDATE payouts SET tds = ${tds}, tds_rate = ${tdsRate}, deductions = ${deductions}, deducted_penalty_ids = ${ids}, net = ${net} WHERE id = ${row.id}`;
        const done = await markPayoutSent(sql, row.id, { reference, arrivingBy, by: ADMIN_ACTOR });
        if (!done) return res.status(409).json({ error: 'This payout could not be marked paid. Refresh and try again.' });
        await logAudit(sql, { action: 'payout_marked_paid', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'order', targetId: orderId,
          metadata: { payoutId: row.id, payee: isCohost ? 'cohost' : 'host', payeeGuestId, net, tds, deductions, reference, emailed: done.emailed } });
        return res.status(200).json({ success: true, payoutId: row.id, net, emailed: done.emailed });
      } catch (err) {
        console.error('markPayoutPaid failed:', err);
        return res.status(500).json({ error: 'Could not record this payout right now.' });
      }
    }

    // ---- Retry a payout (failed at the bank, or left behind) ----
    // POST { retryPayout: { payoutId } } — the same safe attempt the
    // scheduler uses: RazorpayX is checked first, so nothing is paid twice.
    if (req.body && req.body.retryPayout) {
      try {
        const id = Number(req.body.retryPayout.payoutId) || 0;
        const row = (await sql`SELECT id, order_id, status FROM payouts WHERE id = ${id}`)[0];
        if (!row) return res.status(404).json({ error: 'Payout not found.' });
        if (!['failed', 'due'].includes(row.status)) return res.status(409).json({ error: row.status === 'sent' ? 'This payout has already been sent.' : 'This payout is being sent. Wait for it to finish.' });
        if (!razorpayxReady()) return res.status(400).json({ error: 'Automatic payouts are off (RazorpayX not set up).' });
        const result = await attemptPayout(sql, id, { by: ADMIN_ACTOR });
        await logAudit(sql, { action: 'payout_retried', success: result !== 'busy', actorType: 'admin', ...ADMIN_AUDIT, targetType: 'order', targetId: row.order_id, metadata: { payoutId: id, result } });
        return res.status(200).json({ success: true, result });
      } catch (err) {
        console.error('retryPayout failed:', err);
        return res.status(500).json({ error: 'Could not retry this payout right now.' });
      }
    }
    // ---- Retry a refund that failed ----
    // POST { retryRefund: { refundId } } — Razorpay is re-checked first
    // (_refunds.js), so a refund that did go through is never repeated.
    if (req.body && req.body.retryRefund) {
      try {
        const id = Number(req.body.retryRefund.refundId) || 0;
        const rf = (await sql`SELECT *, (created_at < now() - interval '10 minutes') AS stale FROM refunds WHERE id = ${id}`)[0];
        if (!rf) return res.status(404).json({ error: 'Refund not found.' });
        // Failed, or written down ahead and never started (the work that
        // should have made it was interrupted — e.g. a change refund).
        const retryable = rf.status === 'failed' || (rf.status === 'new' && rf.stale);
        if (!retryable) return res.status(409).json({ error: rf.status === 'processed' ? 'This refund has already been processed.' : 'This refund is in progress.' });
        // A failed cancellation refund on a booking that still stands: refunding it here
        // would pay the guest back while the stay stays booked.
        if (/^cancellation/.test(String(rf.kind || '')) && (await sql`SELECT 1 FROM orders WHERE id = ${rf.order_id} AND status = 'paid'`).length) {
          return res.status(409).json({ error: 'This booking was never cancelled (the refund failed first, so it still stands). Cancel it again from Lookup or Approvals instead; that refund is checked with Razorpay so nothing is refunded twice.' });
        }
        // The row's own amount is the amount of record (_refunds.js keeps it
        // current), read fresh here, so a retry refunds exactly what is owed.
        const r = await safeRefund(sql, razorpay, { orderId: rf.order_id, paymentId: rf.razorpay_payment_id, amountSubunit: Number(rf.amount), kind: rf.kind });
        // A retried deposit refund also settles the deposit on the booking.
        if (rf.kind === 'deposit' && r.id) {
          await sql`UPDATE orders SET deposit_status = 'refunded', deposit_refund_id = ${r.id} WHERE id = ${rf.order_id} AND deposit_status IN ('held', 'refunding')`;
        }
        await logAudit(sql, { action: 'refund_retried', success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'order', targetId: rf.order_id, metadata: { refundId: id, kind: rf.kind, result: r.adopted ? 'adopted' : 'created' } });
        return res.status(200).json({ success: true, adopted: !!r.adopted, status: r.status });
      } catch (err) {
        console.error('retryRefund failed:', err);
        return res.status(err.isUserFacing ? err.status : 502).json({ error: err.isUserFacing ? err.message : 'Razorpay could not refund this right now.' });
      }
    }

    // ---- Approve or reject a co-host's payout details ----
    // POST { reviewCohostPayout: { guestId, approve, reason } }
    if (req.body && req.body.reviewCohostPayout) {
      try {
        const { guestId, approve, reason } = req.body.reviewCohostPayout;
        const gid = Number(guestId) || 0;
        const why = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
        if (!approve && !why) return res.status(400).json({ error: 'Please give a reason, so the co-host knows what to fix.' });
        const upd = await sql`
          UPDATE cohost_payout_profiles
          SET status = ${approve ? 'approved' : 'rejected'}, rejection_reason = ${approve ? null : why}, reviewed_at = now()
          WHERE guest_id = ${gid} AND status = 'pending_review'
          RETURNING guest_id
        `;
        if (!upd.length) return res.status(404).json({ error: 'Nothing is waiting for review for this co-host.' });
        await logAudit(sql, {
          action: approve ? 'cohost_payout_profile_approved' : 'cohost_payout_profile_rejected', success: true,
          actorType: 'admin', ...ADMIN_AUDIT, targetType: 'guest', targetId: gid, metadata: { reason: why || null }
        });
        return res.status(200).json({ success: true });
      } catch (err) {
        console.error('reviewCohostPayout failed:', err);
        return res.status(500).json({ error: 'Could not save that review right now.' });
      }
    }

    // ---- Let a host upload a rejected Aadhaar / PAN again ----
    // POST { resetIdVerification: { hostId, field: 'aadhaar' | 'pan' } }
    // Only from 'rejected'. Clears the status back to not_submitted, deletes
    // any file still stored, and — for PAN — the rejected number, since it
    // was not a valid PAN for this host.
    if (req.body && req.body.resetIdVerification) {
      try {
        const { hostId, field } = req.body.resetIdVerification;
        const hid = Number(hostId) || 0;
        if (field !== 'aadhaar' && field !== 'pan') return res.status(400).json({ error: 'Invalid field.' });
        const rows = await sql`SELECT aadhaar_status, pan_status FROM hosts WHERE id = ${hid}`;
        if (!rows[0]) return res.status(404).json({ error: 'Host not found.' });
        if ((field === 'aadhaar' ? rows[0].aadhaar_status : rows[0].pan_status) !== 'rejected') {
          return res.status(400).json({ error: 'Only a rejected document can be reopened for upload.' });
        }
        const e = await eraseHostIdDocument(hid, field);
        if (!e.erased) return res.status(502).json({ error: `The old file could not be deleted yet (${e.reason || 'storage error'}). Nothing was changed — try again shortly.` });
        if (field === 'aadhaar') {
          await sql`UPDATE hosts SET aadhaar_status = 'not_submitted', aadhaar_rejection_reason = NULL WHERE id = ${hid} AND aadhaar_status = 'rejected'`;
        } else {
          await sql`UPDATE hosts SET pan_status = 'not_submitted', pan_rejection_reason = NULL, pan_number = NULL WHERE id = ${hid} AND pan_status = 'rejected'`;
        }
        await logAudit(sql, { action: `host_${field}_reopened`, success: true, actorType: 'admin', ...ADMIN_AUDIT, targetType: 'host', targetId: hid });
        return res.status(200).json({ success: true });
      } catch (err) {
        console.error('resetIdVerification failed:', err);
        return res.status(500).json({ error: 'Could not reopen this right now.' });
      }
    }

    // ---- Erase identity documents that have already been reviewed ----
    // POST { purgeReviewedIdDocuments: true } — for anything reviewed
    // before erasing existed, and to retry any Blob deletion that failed.
    if (req.body && req.body.purgeReviewedIdDocuments) {
      try {
        // Checks before touching anything: a key must be configured, and it
        // must open whatever is already encrypted — otherwise stop, so the
        // database never ends up holding values under two different keys.
        if (!encryptionReady()) {
          return res.status(503).json({ error: 'DATA_ENCRYPTION_KEY is not set (or is not 32 bytes, base64) in Vercel. Nothing was changed.' });
        }
        const samples = await sql`
          SELECT pan_number AS v FROM hosts WHERE pan_number LIKE 'enc:v1:%'
          UNION ALL SELECT bank_account_number FROM hosts WHERE bank_account_number LIKE 'enc:v1:%'
          LIMIT 5
        `;
        let coSamples = [];
        try { coSamples = await sql`SELECT pan_number AS v FROM cohost_payout_profiles WHERE pan_number LIKE 'enc:v1:%' LIMIT 5`; } catch (e) { /* table not created yet */ }
        if (![...samples, ...coSamples].every(r => keyOpens(r.v))) {
          return res.status(409).json({ error: 'The DATA_ENCRYPTION_KEY in Vercel does not open the data already encrypted. It must be the original key — restore it before doing anything else. Nothing was changed.' });
        }
        const out = { aadhaar: 0, pan: 0, encrypted: 0, failed: 0, failures: [] };
        const hosts = await sql`
          SELECT id, aadhaar_status, aadhaar_document_url, pan_status, pan_document_url FROM hosts
          WHERE (aadhaar_status IN ('verified', 'rejected') AND aadhaar_document_url IS NOT NULL)
             OR (pan_status IN ('verified', 'rejected') AND pan_document_url IS NOT NULL)
        `;
        for (const h of hosts) {
          for (const field of ['aadhaar', 'pan']) {
            const status = field === 'aadhaar' ? h.aadhaar_status : h.pan_status;
            const url = field === 'aadhaar' ? h.aadhaar_document_url : h.pan_document_url;
            if (!['verified', 'rejected'].includes(status) || !url) continue;
            const e = await eraseHostIdDocument(h.id, field);
            if (e.erased) out[field]++;
            else { out.failed++; out.failures.push({ hostId: h.id, field, reason: e.reason || 'unknown' }); }
          }
        }
        // Guest ID proofs uploaded before Aerva stopped collecting them
        // (Sept 2026): every file is deleted from storage and its address
        // cleared. A file whose address cannot be read (wrong key) or whose
        // deletion fails is kept and reported, so it can be retried.
        out.guestIds = 0;
        try {
          const guestDocs = await sql`SELECT id, id_document_url FROM guests WHERE id_document_url IS NOT NULL`;
          for (const g of guestDocs) {
            const url = decryptField(g.id_document_url);
            if (!url) { out.failed++; out.failures.push({ guestId: g.id, field: 'ID proof', reason: 'address unreadable — check DATA_ENCRYPTION_KEY' }); continue; }
            const d = await deleteUploadedDocument(url);
            if (!d.ok) { out.failed++; out.failures.push({ guestId: g.id, field: 'ID proof', reason: d.reason }); continue; }
            await sql`UPDATE guests SET id_document_url = NULL WHERE id = ${g.id}`;
            out.guestIds++;
          }
        } catch (err) { /* guests.id_document_url never existed: nothing to erase */ }
        // Encrypt any PAN or bank number still stored in the clear (saved
        // before encryption existed). Values already encrypted are skipped.
        const plainHosts = await sql`
          SELECT id, pan_number, bank_account_number FROM hosts
          WHERE (pan_number IS NOT NULL AND pan_number NOT LIKE 'enc:v1:%')
             OR (bank_account_number IS NOT NULL AND bank_account_number NOT LIKE 'enc:v1:%')
        `;
        for (const h of plainHosts) {
          await sql`UPDATE hosts SET
            pan_number = ${h.pan_number && !isEncrypted(h.pan_number) ? encryptField(h.pan_number) : h.pan_number},
            bank_account_number = ${h.bank_account_number && !isEncrypted(h.bank_account_number) ? encryptField(h.bank_account_number) : h.bank_account_number}
            WHERE id = ${h.id}`;
          out.encrypted++;
        }
        try {
          const plainCo = await sql`
            SELECT guest_id, pan_number, bank_account_number, gstin FROM cohost_payout_profiles
            WHERE (pan_number IS NOT NULL AND pan_number NOT LIKE 'enc:v1:%')
               OR (bank_account_number IS NOT NULL AND bank_account_number NOT LIKE 'enc:v1:%')
               OR (gstin IS NOT NULL AND gstin NOT LIKE 'enc:v1:%')
          `;
          const enc = (v) => (v && !isEncrypted(v) ? encryptField(v) : v);
          for (const c of plainCo) {
            await sql`UPDATE cohost_payout_profiles SET
              pan_number = ${enc(c.pan_number)}, bank_account_number = ${enc(c.bank_account_number)}, gstin = ${enc(c.gstin)}
              WHERE guest_id = ${c.guest_id}`;
            out.encrypted++;
          }
        } catch (err) { /* co-host table not created yet */ }
        await logAudit(sql, { action: 'id_documents_purged', success: true, actorType: 'admin', ...ADMIN_AUDIT, metadata: out });
        return res.status(200).json({ success: true, ...out });
      } catch (err) {
        console.error('purgeReviewedIdDocuments failed:', err);
        return res.status(500).json({ error: 'Could not erase reviewed documents right now.' });
      }
    }

    // ---- A guest's ID sent to Aerva to check (_guest-verify.js) ----
    // POST { guestIdDecision: { reviewId, action: 'approve' | 'reject', docType?, last4?, reason? } }
    // Approve needs the type of ID and the last 4 characters of its number
    // (all that is kept); reject needs the reason (the guest is informed). The
    // image is deleted either way, the guest emailed, and a payment waiting
    // on it becomes a booking — or, with no time left, is refunded.
    if (req.body && req.body.guestIdDecision) {
      try {
        const d = req.body.guestIdDecision || {};
        const out = await require('./_guest-verify').adminDecide(sql, razorpay, { reviewId: d.reviewId, action: d.action, docType: d.docType, last4: d.last4, reason: d.reason, adminLabel: ADMIN_ACTOR });
        return res.status(200).json(out);
      } catch (err) {
        if (err.isUserFacing) return res.status(err.status || 400).json({ error: err.message });
        console.error('get-pending-listings (guestIdDecision) error:', err);
        return res.status(500).json({ error: 'Could not record this decision right now.' });
      }
    }

    if (req.body && req.body.verifyDocument) {
      try {
        const { hostId, field, action, reason } = req.body.verifyDocument;
        if (field !== 'aadhaar' && field !== 'bank' && field !== 'pan') {
          return res.status(400).json({ error: 'Invalid field.' });
        }
        if (action !== 'approve' && action !== 'reject') {
          return res.status(400).json({ error: 'Invalid action.' });
        }
        if (action === 'reject' && (!reason || !String(reason).trim())) {
          return res.status(400).json({ error: 'Please provide a reason for rejecting this.' });
        }

        const newStatus = action === 'approve' ? 'verified' : 'rejected';
        const cleanReason = action === 'reject' ? String(reason).trim().slice(0, 500) : null;

        // PAN and bank are decided independently (the PAN is optional —
        // without one TDS is 5%). Names were already reconciled when the
        // second of the two was submitted (host-listings.js refuses a
        // mismatch); an approval only re-checks that they still match:
        //  • bank approved in the name on a verified PAN;
        //  • PAN approved only in the payout name (unless the bank details
        //    were rejected and will be entered again).
        let panNow = null;
        if (action === 'approve' && (field === 'bank' || field === 'pan')) {
          panNow = (await sql`SELECT pan_status, to_jsonb(hosts)->>'pan_name' AS pan_name, bank_status, bank_account_holder_name AS holder
                              FROM hosts WHERE id = ${hostId}`)[0];
          if (!panNow) return res.status(404).json({ error: 'Host not found.' });
          if (field === 'bank') {
            if (panNow.pan_status === 'verified' && panNow.pan_name && panNow.holder && !bankCheck.sameName(panNow.pan_name, panNow.holder)) {
              return res.status(409).json({ error: `The payout name (${panNow.holder}) is not the name on the PAN (${panNow.pan_name}). Reject the bank details so the host can enter them in the PAN's name.` });
            }
          } else if (panNow.bank_status !== 'rejected' && panNow.pan_name && panNow.holder && !bankCheck.sameName(panNow.pan_name, panNow.holder)) {
            return res.status(409).json({ error: `The name on this PAN (${panNow.pan_name}) is not the payout name (${panNow.holder}). Reject the one that is wrong.` });
          }
        }

        let erased = null;
        let eraseReason = null;
        let decided = false;
        if (field === 'aadhaar') {
          const upd = await sql`
            UPDATE hosts SET aadhaar_status = ${newStatus}, aadhaar_rejection_reason = ${cleanReason}
            WHERE id = ${hostId} AND aadhaar_status = 'pending_review' RETURNING id
          `;
          if (upd.length) { const e = await eraseHostIdDocument(hostId, 'aadhaar'); erased = e.erased; eraseReason = e.reason || null; }
        } else if (field === 'pan') {
          const upd = await sql`
            UPDATE hosts SET pan_status = ${newStatus}, pan_rejection_reason = ${cleanReason}
            WHERE id = ${hostId} AND pan_status = 'pending_review' RETURNING id
          `;
          if (upd.length) { const e = await eraseHostIdDocument(hostId, 'pan'); erased = e.erased; eraseReason = e.reason || null; }
          // Bank details waiting too: now that the PAN's name is settled, ask
          // the bank again against it (quietly skipped without RazorpayX).
          if (upd.length && action === 'approve' && panNow && panNow.bank_status === 'pending_review') {
            try { await bankCheck.startCheck(sql, 'host', Number(hostId)); } catch (e) { console.error('bank re-check after PAN approval failed:', e.message); }
          }
        } else {
          const upd = await sql`
            UPDATE hosts SET bank_status = ${newStatus}, bank_rejection_reason = ${cleanReason}
            WHERE id = ${hostId} AND bank_status = 'pending_review' RETURNING id
          `;
          decided = upd.length > 0;
        }
        if (decided || erased !== null) await require('./_bank-check').tellAdminDecision(sql, hostId, field, action === 'approve', cleanReason);

        await logAudit(sql, {
          action: `host_${field}_${action}d`, success: true, actorType: 'admin', ...ADMIN_AUDIT,
          targetType: 'host', targetId: hostId, metadata: erased === null ? {} : { documentErased: erased }
        });

        return res.status(200).json({ success: true, documentErased: erased, eraseFailedReason: eraseReason });
      } catch (err) {
        console.error('get-pending-listings (verifyDocument) error:', err);
        return res.status(500).json({ error: 'Could not update this verification right now.' });
      }
    }

    try {
      const { backgroundImages } = req.body || {};
      // This is the last stop for an admin POST. A request that is not a
      // background-image save (a typo'd or unknown action) used to land here
      // and erase every homepage photo (bad-input sweep, 17 Dec 2026).
      if (!Array.isArray(backgroundImages)) return res.status(400).json({ error: 'This action is not recognised. Please refresh the page and try again.' });
      // Only real Blob URLs are kept — same defensive pattern used
      // everywhere else photo URLs are accepted from a request body (see
      // submit-listing.js) — never trust an arbitrary string into this.
      const safeImages = Array.isArray(backgroundImages)
        ? backgroundImages.filter(url => typeof url === 'string' && url.startsWith('https://')).slice(0, 20)
        : [];

      await sql`
        INSERT INTO site_settings (key, value, updated_at)
        VALUES (${BACKGROUND_IMAGES_KEY}, ${JSON.stringify(safeImages)}, now())
        ON CONFLICT (key) DO UPDATE SET value = ${JSON.stringify(safeImages)}, updated_at = now()
      `;

      return res.status(200).json({ success: true, images: safeImages });
    } catch (err) {
      console.error('get-pending-listings (POST background) error:', err);
      return res.status(500).json({ error: 'Could not save background images right now.' });
    }
  }

  // ---- Host ID/bank verifications awaiting review ----
  // Same pattern as disputes above — pending_review Aadhaar/bank
  // submissions, which now actually require a human look before
  // becoming 'verified' (see host-listings.js for why this changed).
  // ---- Payouts: co-host payout details, and who is owed what ----
  // GET ?payouts=1 — the 200 most recent paid bookings with the host's
  // payout split between host and co-hosts, and each payee's bank details
  // and approval, so payouts can be made by hand until Razorpay Route
  // automates them. Also every co-host payout profile waiting for review.
  if (req.query.payouts === '1') {
    try {
      let pendingProfiles = [];
      try {
        pendingProfiles = await sql`
          SELECT p.guest_id, g.name, g.email, p.pan_number, p.gstin, p.account_holder_name, p.bank_account_number,
                 p.bank_ifsc, p.status, p.submitted_at, to_jsonb(p) AS j,
                 (SELECT string_agg(DISTINCT h.name, ', ') FROM cohosts c JOIN hosts h ON h.id = c.host_id
                   WHERE c.cohost_guest_id = p.guest_id AND c.status = 'active') AS cohosts_for
          FROM cohost_payout_profiles p JOIN guests g ON g.id = p.guest_id
          WHERE p.status = 'pending_review'
          ORDER BY p.submitted_at ASC
        `;
      } catch (err) { console.error('payout profiles unavailable:', err.message); }
      const orders = await sql`
        SELECT o.id, o.suite_name, o.arrival, o.departure, o.status, o.total, o.commission_amount, o.payout_amount,
               o.refund_percent, o.subtotal, o.gst, o.guest_service_fee, o.deposit_amount, o.fee_credit_used,
               COALESCE((to_jsonb(o)->>'coupon_discount')::numeric, 0) AS coupon_discount,
               COALESCE((to_jsonb(o)->>'free_cancel_fee')::numeric, 0) + COALESCE((to_jsonb(o)->>'free_cancel_gst')::numeric, 0) AS add_on,
               (o.arrival + 1 > (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), 'Asia/Kolkata'))::date) AS before_checkout,
               h.id AS host_id, h.name AS host_name, h.bank_account_holder_name AS host_holder,
               h.bank_account_number AS host_account, h.bank_ifsc AS host_ifsc, h.bank_status AS host_bank_status,
               to_jsonb(h)->>'bank_changed_at' AS host_bank_changed_at, to_jsonb(h)->>'bank_name_match' AS host_bank_match
        FROM orders o JOIN listings l ON l.id = o.listing_id JOIN hosts h ON h.id = l.host_id
        WHERE o.status = 'paid' OR (o.status = 'cancelled' AND (to_jsonb(o)->>'payout_on_cancel')::boolean IS TRUE AND o.payout_amount > 0)
        ORDER BY o.arrival DESC NULLS LAST, o.id DESC
        LIMIT 200
      `;
      let shares = [];
      try {
        const ids = orders.map(o => o.id);
        if (ids.length) shares = await sql`
          SELECT s.order_id, s.percent, s.amount, s.cohost_guest_id, g.name, g.email,
                 p.account_holder_name, p.bank_account_number, p.bank_ifsc, p.status AS profile_status
          FROM order_cohost_shares s
          LEFT JOIN guests g ON g.id = s.cohost_guest_id
          LEFT JOIN cohost_payout_profiles p ON p.guest_id = s.cohost_guest_id
          WHERE s.order_id = ANY(${ids})
        `;
      } catch (err) { console.error('co-host shares unavailable:', err.message); }
      const byOrder = {};
      shares.forEach(x => { (byOrder[x.order_id] = byOrder[x.order_id] || []).push(x); });
      // Cancellation coupons the host chose to pay from their next payout.
      // Rows older than 6 months are flagged for an admin decision.
      let penalties = [];
      try {
        try {
          penalties = await sql`
            SELECT p.id, p.host_id, p.amount, p.created_at, h.name AS host_name, o.suite_name, o.id AS order_id,
                   p.payer_guest_id, pg.name AS payer_name, pg.email AS payer_email, COALESCE(to_jsonb(p)->>'kind', 'coupon') AS kind,
                   (p.created_at < now() - interval '6 months') AS over_six_months
            FROM host_penalties p JOIN hosts h ON h.id = p.host_id LEFT JOIN orders o ON o.id = p.order_id
            LEFT JOIN guests pg ON pg.id = p.payer_guest_id
            WHERE p.status = 'owed' ORDER BY p.created_at
          `;
        } catch (err) { // before migration_coupon_release.sql: all owed by hosts
          penalties = await sql`
            SELECT p.id, p.host_id, p.amount, p.created_at, h.name AS host_name, o.suite_name, o.id AS order_id,
                   (p.created_at < now() - interval '6 months') AS over_six_months
            FROM host_penalties p JOIN hosts h ON h.id = p.host_id LEFT JOIN orders o ON o.id = p.order_id
            WHERE p.status = 'owed' ORDER BY p.created_at
          `;
        }
      } catch (err) { /* table not created yet */ }
      // Owed by the host (from the host's payout) or by a co-host who
      // cancelled (from that co-host's own share).
      // Payouts already sent (Mark paid), per booking and payee.
      let paidRows = [];
      try {
        const ids = orders.map(o => o.id);
        if (ids.length) paidRows = await sql`SELECT id, order_id, payee_type, payee_guest_id, status, net, reference, sent_at, failure_reason, attempts, last_attempt_at, auto_eligible, tds, tds_rate, pan_furnished,
                                                    COALESCE(to_jsonb(payouts)->>'kind', 'booking') AS kind FROM payouts WHERE order_id = ANY(${ids})`;
      } catch (err) { /* migration_payouts.sql not run yet */ }
      // Security deposit compensation payouts are listed on their own.
      let depositPayouts = [];
      try {
        depositPayouts = await sql`SELECT p.id, p.order_id, p.status, p.net, p.reference, p.sent_at, p.failure_reason, p.attempts, p.auto_eligible, o.suite_name, h.name AS host_name,
                                          p.kind, p.payee_type, pg.name AS payee_name
                                   FROM payouts p JOIN orders o ON o.id = p.order_id JOIN hosts h ON h.id = p.host_id LEFT JOIN guests pg ON pg.id = p.payee_guest_id
                                   WHERE COALESCE(p.kind, 'booking') <> 'booking' ORDER BY p.created_at DESC LIMIT 100`;
      } catch (err) { /* migration_payout_kinds.sql not run yet */ }
      const paidKey = (orderId, type, guest) => `${orderId}:${type}:${guest || 0}`;
      const paidMap = {};
      paidRows.filter(p => p.kind === 'booking').forEach(p => { paidMap[paidKey(p.order_id, p.payee_type, p.payee_guest_id)] = { id: p.id, status: p.status, net: Number(p.net), reference: p.reference, sentAt: p.sent_at, failure: p.failure_reason,
        attempts: p.attempts, lastAttemptAt: p.last_attempt_at, autoEligible: p.auto_eligible, tds: Number(p.tds), tdsRate: Number(p.tds_rate), panFurnished: p.pan_furnished }; });
      // Refunds not yet confirmed (in progress, or failed: admin retries).
      let openRefunds = [];
      try {
        openRefunds = await sql`SELECT r.id, r.order_id, r.kind, r.amount, r.status, r.failure_reason, r.attempts, r.created_at, o.suite_name, o.guest_email, o.charge_currency, o.status AS order_status
                                FROM refunds r JOIN orders o ON o.id = r.order_id WHERE r.status IN ('new', 'creating', 'pending', 'failed') ORDER BY r.created_at DESC LIMIT 100`;
      } catch (err) { /* migration_refunds.sql not run yet */ }
      // Bookings whose payout is held: a stay dispute is open (Mark paid refuses these too).
      let heldByDispute = new Set();
      try {
        const ids = orders.map(o => o.id);
        if (ids.length) heldByDispute = new Set((await sql`SELECT order_id FROM stay_disputes WHERE order_id = ANY(${ids}) AND status IN ('open', 'host_responded')`).map(r => r.order_id));
      } catch (err) { /* stay_disputes not created yet */ }
      const owedByHost = {};
      const owedByCohost = {};
      penalties.forEach(p => {
        if (p.payer_guest_id) owedByCohost[p.payer_guest_id] = (owedByCohost[p.payer_guest_id] || 0) + Number(p.amount);
        else owedByHost[p.host_id] = (owedByHost[p.host_id] || 0) + Number(p.amount);
      });
      // Unused coupon balances (coupon worth more than the booking price):
      // forfeited by the guest, kept by Aerva.
      let couponForfeitTotal = 0;
      try {
        couponForfeitTotal = Math.round(Number((await sql`SELECT COALESCE(SUM(forfeited_amount), 0) AS t FROM coupons WHERE status = 'redeemed'`)[0].t) || 0);
      } catch (err) { /* column not added yet */ }
      // Co-hosts' requests that the host cover a cancellation coupon, and
      // where each stands (read-only; _cohost-coupon.js).
      let cohostCoupons = { available: false, requests: [] };
      try { cohostCoupons = await require('./_cohost-coupon').adminList(sql); } catch (err) { console.error('co-host coupon requests unavailable:', err.message); }
      await logAudit(sql, { action: 'admin_viewed_payouts', success: true, actorType: 'admin', ...ADMIN_AUDIT,
        metadata: { bookings: orders.length, pendingProfiles: pendingProfiles.length } });
      return res.status(200).json({
        couponForfeitTotal,
        cohostCouponRequests: cohostCoupons.requests, cohostCouponsAvailable: cohostCoupons.available,
        automaticPayouts: razorpayxReady(),
        depositPayouts: depositPayouts.map(p => ({ id: p.id, orderId: p.order_id, status: p.status, net: Number(p.net), reference: p.reference, sentAt: p.sent_at,
          failure: p.failure_reason, attempts: p.attempts, autoEligible: p.auto_eligible, listing: p.suite_name, hostName: p.host_name,
          kind: p.kind === 'deposit' ? 'deposit' : p.kind === 'cohost-coupon' ? 'cohost-coupon' : /^rest/.test(p.kind || '') ? 'rest' : 'adjustment', payeeType: p.payee_type, payeeName: p.payee_type === 'cohost' ? p.payee_name : p.host_name })),
        refunds: openRefunds.map(r => ({ id: r.id, orderId: r.order_id, kind: r.kind, amount: Number(r.amount) / 100, currency: r.charge_currency || 'INR', status: r.status,
          failure: r.failure_reason, attempts: r.attempts, listing: r.suite_name, guestEmail: r.guest_email, createdAt: r.created_at,
          // A cancellation whose refund failed was never cancelled: retried by cancelling again.
          bookingStands: /^cancellation/.test(String(r.kind || '')) && r.order_status === 'paid' })),
        penalties: penalties.map(p => ({ id: p.id, hostId: p.host_id, hostName: p.host_name, amount: Number(p.amount),
          kind: p.kind || 'coupon', payer: p.payer_guest_id ? 'cohost' : 'host', payerName: p.payer_guest_id ? (p.payer_name || p.payer_email || 'Co-host') : p.host_name,
          booking: p.suite_name, orderId: p.order_id, createdAt: p.created_at, overSixMonths: !!p.over_six_months })),
        pendingProfiles: pendingProfiles.map(p => ({
          guestId: p.guest_id, name: p.name, email: p.email, pan: readableForAdmin(p.pan_number), gstin: readableForAdmin(p.gstin),
          holder: p.account_holder_name, account: readableForAdmin(p.bank_account_number), ifsc: p.bank_ifsc,
          submittedAt: p.submitted_at, cohostsFor: p.cohosts_for || '',
          panName: (p.j && p.j.pan_name) || null, bankCheckStatus: (p.j && p.j.bank_check_status) || null,
          bankRegisteredName: (p.j && p.j.bank_registered_name) || null, bankNameMatch: (p.j && p.j.bank_name_match) || null
        })),
        payouts: orders.map(o => {
          const cs = (byOrder[o.id] || []).map(x => ({
            name: x.name || x.email || 'Co-host', percent: Number(x.percent), amount: Number(x.amount),
            penaltyToDeduct: Math.round(owedByCohost[x.cohost_guest_id] || 0),
            guestId: x.cohost_guest_id, paid: paidMap[paidKey(x.order_id, 'cohost', x.cohost_guest_id)] || null,
            holder: x.account_holder_name || null, account: readableForAdmin(x.bank_account_number), ifsc: x.bank_ifsc || null,
            // Paid only once their payout details are approved.
            ready: x.profile_status === 'approved', profileStatus: x.profile_status || 'missing'
          }));
          const coTotal = cs.reduce((a, x) => a + x.amount, 0);
          return {
            penaltyToDeduct: Math.round(owedByHost[o.host_id] || 0),
            hostPaid: paidMap[paidKey(o.id, 'host', null)] || null,
            orderId: o.id, listing: o.suite_name, arrival: o.arrival, departure: o.departure,
            // Not payable yet: before the day after check-in, or a stay dispute is open.
            notDue: o.before_checkout === true || o.before_checkout === 't', onHold: heldByDispute.has(o.id),
            total: Number(o.total) || 0, commission: Number(o.commission_amount) || 0,
            // What the guest's total is made of (owner, 22 Nov 2026: "Guest
            // paid" mixed the deposit and GST with the host's price).
            status: o.status, refundPercent: o.refund_percent != null ? Number(o.refund_percent) : null,
            price: Number(o.subtotal) || 0, gst: Number(o.gst) || 0, serviceFee: Number(o.guest_service_fee) || 0,
            deposit: Number(o.deposit_amount) || 0, addOn: Number(o.add_on) || 0,
            coupon: Number(o.coupon_discount) || 0, credit: Number(o.fee_credit_used) || 0,
            hostPayout: Number(o.payout_amount) || 0, hostNet: (Number(o.payout_amount) || 0) - coTotal,
            host: { name: o.host_name, holder: o.host_holder, account: readableForAdmin(o.host_account), ifsc: o.host_ifsc,
                    ready: (o.host_bank_status === 'verified' || o.host_bank_status === 'approved') && !bankCheck.inChangeHold(o.host_bank_changed_at),
                    bankStatus: bankCheck.inChangeHold(o.host_bank_changed_at) ? 'bank changed in the last 48 hours' : (o.host_bank_status || 'missing'),
                    bankMatch: o.host_bank_match || null },
            cohosts: cs
          };
        })
      });
    } catch (err) {
      console.error('payouts view failed:', err);
      return res.status(500).json({ error: 'Could not load payouts right now.' });
    }
  }

  if (req.query.verifications === '1') {
    try {
      // No dedicated "submitted at" column exists on hosts itself —
      // reused from audit_log instead (see host-listings.js, which
      // already logs host_aadhaar_submitted / host_bank_details_submitted
      // there), rather than adding a new column just to duplicate a
      // timestamp that's effectively already being recorded.
      const verifications = await sql`
        SELECT h.id, h.guest_id, h.email, h.name, h.phone,
               h.aadhaar_document_url, h.aadhaar_status, h.pan_number, h.pan_document_url, h.pan_status,
               (SELECT MAX(created_at) FROM audit_log WHERE action = 'host_pan_submitted' AND actor_identifier = h.id::text) AS pan_submitted_at,
               h.bank_account_number, h.bank_ifsc, h.bank_account_holder_name, h.bank_status,
               (SELECT MAX(created_at) FROM audit_log WHERE action = 'host_aadhaar_submitted' AND actor_identifier = h.id::text) AS aadhaar_submitted_at,
               (SELECT MAX(created_at) FROM audit_log WHERE action = 'host_bank_details_submitted' AND actor_identifier = h.id::text) AS bank_submitted_at,
               to_jsonb(h)->>'pan_name' AS pan_name, to_jsonb(h)->>'bank_check_status' AS bank_check_status,
               to_jsonb(h)->>'bank_registered_name' AS bank_registered_name, to_jsonb(h)->>'bank_name_match' AS bank_name_match
        FROM hosts h
        WHERE h.aadhaar_status = 'pending_review' OR h.bank_status = 'pending_review' OR h.pan_status = 'pending_review'
        ORDER BY h.id ASC
      `;
      // Numbers are stored encrypted and only ever leave here masked: the
      // last 4 digits of the account, and the PAN as XXXXX1234X. A value
      // that cannot be decrypted shows the loud "unreadable" marker.
      const masked = (stored, mask) => {
        const plain = readableForAdmin(stored);
        if (plain == null || plain === UNREADABLE) return plain;
        return mask(stored) || '\u2022\u2022\u2022\u2022 ' + String(plain).slice(-4);
      };
      verifications.forEach(v => {
        v.pan_number = masked(v.pan_number, maskPan);
        v.bank_account_number = masked(v.bank_account_number, maskAccount);
      });
      // Rejected Aadhaar / PAN: the document is already erased, and the
      // host cannot upload again by themselves, so the admin can reopen it.
      const rejected = await sql`
        SELECT id, name, email, aadhaar_status, aadhaar_rejection_reason, pan_status, pan_rejection_reason
        FROM hosts WHERE aadhaar_status = 'rejected' OR pan_status = 'rejected'
        ORDER BY id DESC LIMIT 100
      `;
      // Viewing PAN and bank numbers is itself recorded.
      // Guest IDs sent to Aerva to check: urgent ones (a paid booking is
      // waiting on them) first, soonest deadline first (_guest-verify.js).
      let guestIds = [];
      try { guestIds = await require('./_guest-verify').adminList(sql); } catch (err) { console.error('guest IDs not listed:', err.message); }
      await logAudit(sql, { action: 'admin_viewed_id_verifications', success: true, actorType: 'admin', ...ADMIN_AUDIT,
        metadata: { pending: verifications.length, rejected: rejected.length, guestIds: guestIds.length } });
      return res.status(200).json({ verifications, rejected, guestIds });
    } catch (err) {
      console.error('get-pending-listings (verifications) error:', err);
      return res.status(500).json({ error: 'Could not fetch verifications' });
    }
  }

  // ---- Disputed deposits awaiting review ----
  // A separate GET mode (?disputes=1) rather than always bundling this in
  // — admin.html only needs it on the deposits tab, not on every load of
  // the pending-listings view.
  if (req.query.disputes === '1') {
    try {
      const disputes = await sql`
        SELECT o.id, o.suite_name, o.arrival, o.departure, o.deposit_amount,
               o.dispute_reason, o.dispute_raised_at, o.guest_email, to_jsonb(o)->'dispute_evidence' AS dispute_evidence, to_jsonb(o)->>'dispute_amount' AS dispute_amount,
               l.host_name, l.host_email
        FROM orders o
        JOIN listings l ON o.listing_id = l.id
        WHERE o.deposit_status = 'disputed'
        ORDER BY o.dispute_raised_at ASC
      `;
      // The guest's side, if they sent it as a Resolution Center request on the booking.
      if (disputes.length) {
        try {
          const reqs = await sql`SELECT id, ref, order_id, status, subject FROM support_tickets
                                 WHERE order_id = ANY(${disputes.map(d => d.id)}) ORDER BY created_at DESC`;
          for (const d of disputes) d.guestRequests = reqs.filter(r => r.order_id === d.id).map(r => ({ id: r.id, ref: r.ref, status: r.status, subject: r.subject }));
        } catch (e) { /* support tables not created yet */ }
      }
      return res.status(200).json({ disputes });
    } catch (err) {
      console.error('get-pending-listings (disputes) error:', err);
      return res.status(500).json({ error: 'Could not fetch disputes' });
    }
  }

  // ---- Every currently-open compliance flag, for admin visibility —
  // which listings have an outstanding requirement, how much time is
  // left, and whether it's already been auto-enforced.
  // ---- Traffic ----
  // GET ?traffic=1 — two questions an admin actually asks: how many
  // people came, and who started a booking and did not finish it.
  //
  // Visits come from the per-day tally get-listings.js keeps. Abandoned
  // checkouts are derived from what is already logged: an order created
  // at Razorpay with no confirmed booking behind it. Nothing new is
  // recorded to answer this.
  if (req.query.traffic === '1') {
    try {
      const vs = await sql`SELECT value FROM site_settings WHERE key = 'visit_counts'`;
      const counts = (vs[0] && vs[0].value) || {};
      const visits = Object.keys(counts)
        .sort().reverse().slice(0, 30)
        .map(day => ({ day, visits: Number(counts[day]) || 0 }));

      const abandoned = await sql`
        SELECT a.created_at, a.actor_identifier AS email, a.metadata
        FROM audit_log a
        WHERE a.action = 'booking_order_created'
          AND a.created_at > now() - interval '30 days'
          AND NOT EXISTS (
            SELECT 1 FROM orders o
            WHERE o.razorpay_order_id = a.metadata->>'razorpayOrderId'
          )
        ORDER BY a.created_at DESC
        LIMIT 100
      `;
      const totalVisits = visits.reduce((n, v) => n + v.visits, 0);
      const started = await sql`
        SELECT COUNT(*) AS n FROM audit_log
        WHERE action = 'booking_order_created' AND created_at > now() - interval '30 days'
      `;
      const startedCount = Number(started[0] && started[0].n) || 0;
      return res.status(200).json({
        visits,
        totalVisits,
        checkoutsStarted: startedCount,
        checkoutsAbandoned: abandoned.length,
        abandoned: abandoned.map(a => ({
          at: a.created_at,
          email: a.email || null,
          amount: Number((a.metadata || {}).totalRupees) || null,
          currency: (a.metadata || {}).chargeCurrency || 'INR',
          items: [
            ...(((a.metadata || {}).stays) || []).map(x => ({ kind: 'stay', listingId: x.listingId, arrival: x.arrival, departure: x.departure, guests: x.guests })),
            ...(((a.metadata || {}).experiences) || []).map(x => ({ kind: 'experience', listingId: x.listingId, date: x.date, guests: x.guests }))
          ]
        }))
      });
    } catch (err) {
      console.error('get-pending-listings (traffic) error:', err);
      return res.status(500).json({ error: 'Could not load traffic right now. Please try again in a minute.' });
    }
  }

  if (req.query.complianceFlags === '1') {
    try {
      const flags = await sql`
        SELECT cf.id, cf.listing_id, cf.requirement_key, cf.message, cf.deadline, cf.created_at, cf.auto_blocked,
               l.property_name, l.host_email, l.status AS listing_status
        FROM compliance_flags cf
        JOIN listings l ON l.id = cf.listing_id
        WHERE cf.resolved_at IS NULL
        ORDER BY cf.deadline ASC
      `;
      const C = require('./_compliance');
      const out = flags.map(f => Object.assign({}, f, C.issueOf(f)));
      // What is not done, in one line per requirement.
      const byKey = {};
      out.forEach(f => { const k = f.issue; const r = byKey[k] || (byKey[k] = { issue: k, open: 0, overdue: 0, blocked: 0 }); r.open++; if (f.overdue && !f.auto_blocked) r.overdue++; if (f.auto_blocked) r.blocked++; });
      return res.status(200).json({ flags: out, summary: Object.values(byKey), superAdmin: await isSuperNow() });
    } catch (err) {
      console.error('get-pending-listings (complianceFlags) error:', err);
      return res.status(500).json({ error: 'Could not load the compliance flags right now. Please try again in a minute.' });
    }
  }

  // ---- Listings that have ever gone live, for admin moderation ----
  // Deliberately separate from the 'pending' GET below — this is the
  // "manage what's already live" view (block/remove/unblock/restore),
  // not the "review a new submission" queue.
  // ---- Admin → Live Listings → Before launch ----
  // GET ?launchCheck=1 — every live stay with what a guest would see first:
  // the price, the cover photo, and names that look like tests. Admin's
  // browser then measures each cover's brightness (owner, 24 Nov 2026:
  // "real prices, a cover photo on every listing, and a pass over photo
  // brightness and angle"). Angle cannot be judged by code; Admin looks.
  // POST { fillCityGuides: true } — save the city information Arya shows
  // (Wikipedia and Wikivoyage) for cities whose homes went live before it
  // was saved on approval. Admin only (no tab grants it). Call again while
  // "left" is above 0.
  // GET ?aryaReviewWindow=1 / POST { aryaReviewMinutes } — how long Arya
  // waits before telling a host how a change did (_arya-review.js). Short
  // while testing; 43200 minutes is one month.
  // GET ?behaviour=1&days=30 — Admin → Guest behaviour (_behaviour.js).
  if (req.method === 'GET' && req.query.behaviour === '1') {
    try { return res.status(200).json(await require('./_behaviour').report(sql, { days: Number(req.query.days) || 30 })); }
    catch (err) { console.error('behaviour report failed:', err); return res.status(500).json({ error: 'Could not build the report right now.' }); }
  }
  if (req.method === 'GET' && req.query.aryaReviewWindow === '1') {
    const AR = require('./_arya-review');
    const m = await AR.windowMinutes(sql);
    let recent = [];
    try { recent = await sql`SELECT c.id, l.property_name, c.summary, c.changed_at, c.review_due_at, c.reviewed_at, c.result, c.window_minutes, c.kinds
                             FROM arya_changes c JOIN listings l ON l.id = c.listing_id ORDER BY c.changed_at DESC LIMIT 15`; } catch (e) { recent = []; }
    return res.status(200).json({ minutes: m, text: AR.windowText(m), recent: recent.map(c => ({ id: c.id, listing: c.property_name, summary: c.summary, changedAt: c.changed_at, dueAt: c.review_due_at,
      reviewed: !!c.reviewed_at, ...(c.reviewed_at ? AR.verdict(c) : {}) })) });
  }
  if (req.method === 'POST' && req.body && req.body.aryaReviewMinutes != null) {
    try { const AR = require('./_arya-review'); const m = await AR.setWindowMinutes(sql, req.body.aryaReviewMinutes); return res.status(200).json({ minutes: m, text: AR.windowText(m) }); }
    catch (err) { console.error('aryaReviewMinutes failed:', err); return res.status(500).json({ error: 'Could not save this right now.' }); }
  }
  if (req.method === 'POST' && req.body && req.body.fillCityGuides) {
    try { return res.status(200).json(await require('./_city-guide').fillMissing(sql, { deadlineMs: 45000 })); }
    catch (err) { console.error('fillCityGuides failed:', err); return res.status(500).json({ error: 'Could not save city information right now.' }); }
  }
  if (req.method === 'GET' && req.query.launchCheck === '1') {
    try {
      const rows = await sql`
        SELECT l.id, l.property_name, l.city, l.host_name, l.host_email, l.nightly_rate,
               NULLIF(btrim(l.cover_photo_url), '') AS cover_photo_url,
               COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(l.exterior_photo_urls) = 'array' THEN l.exterior_photo_urls END), 0)
             + COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(l.interior_photo_urls) = 'array' THEN l.interior_photo_urls END), 0) AS photo_count,
               COALESCE(
                 CASE WHEN jsonb_typeof(l.exterior_photo_urls->0) = 'string' THEN l.exterior_photo_urls->>0 ELSE l.exterior_photo_urls->0->>'url' END,
                 CASE WHEN jsonb_typeof(l.interior_photo_urls->0) = 'string' THEN l.interior_photo_urls->>0 ELSE l.interior_photo_urls->0->>'url' END
               ) AS first_photo
        FROM listings l
        WHERE l.status = 'approved' AND COALESCE(l.listing_type, 'stay') = 'stay'
        ORDER BY l.property_name ASC`;
      const TEST_NAME = /\b(test|testing|dummy|demo|sample|asdf|qwerty|xyz|abc|lorem|temp|fake)\b/i;
      const MIN_RATE = Number(process.env.LAUNCH_MIN_RATE || 1000);
      const listings = rows.map(r => {
        const rate = Number(r.nightly_rate) || 0, issues = [];
        if (!rate) issues.push({ key: 'price', text: 'No nightly price' });
        else if (rate < MIN_RATE) issues.push({ key: 'price', text: `Price ₹${rate.toLocaleString('en-IN')} looks like a test (under ₹${MIN_RATE.toLocaleString('en-IN')})` });
        else if (rate % 1111 === 0 || /^(\d)\1+$/.test(String(rate))) issues.push({ key: 'price', text: `Price ₹${rate.toLocaleString('en-IN')} looks typed in for testing` });
        if (!r.cover_photo_url && !Number(r.photo_count)) issues.push({ key: 'cover', text: 'No photos at all: guests see a letter instead' });
        else if (!r.cover_photo_url) issues.push({ key: 'cover', text: 'No cover chosen: the first photo is used', soft: true });
        if (TEST_NAME.test(r.property_name || '') || TEST_NAME.test(r.host_name || '')) issues.push({ key: 'name', text: 'Name looks like a test listing' });
        return { id: r.id, name: r.property_name, city: r.city, hostName: r.host_name, hostEmail: r.host_email,
          nightlyRate: rate, cover: r.cover_photo_url || r.first_photo || null, coverChosen: !!r.cover_photo_url,
          photoCount: Number(r.photo_count) || 0, issues };
      });
      return res.status(200).json({ listings, minRate: MIN_RATE });
    } catch (err) {
      console.error('launchCheck failed:', err);
      return res.status(500).json({ error: 'Could not check the listings.' });
    }
  }

  if (req.query.liveListings === '1') {
    try {
      const liveListings = await sql`
        SELECT id, property_name, city, area, host_name, host_email, status,
               admin_status_reason, created_at
        FROM listings
        WHERE status IN ('approved', 'blocked', 'removed') AND listing_type = 'stay'
        ORDER BY created_at DESC
      `;
      return res.status(200).json({ liveListings });
    } catch (err) {
      console.error('get-pending-listings (liveListings) error:', err);
      return res.status(500).json({ error: 'Could not load homes right now. Please try again.' });
    }
  }

  try {
    const listings = await sql`
      SELECT l.id, l.property_name, l.city, l.area, l.property_type, l.bedrooms, l.max_guests,
             l.nightly_rate, l.description, l.amenities, l.services,
             l.host_name, l.host_email, l.host_phone,
             l.discount_type, l.discount_value, l.discount_min_nights, l.discount_description,
             l.exterior_photo_urls, l.interior_photo_urls,
             l.latitude, l.longitude, l.formatted_address, l.pincode,
             l.commission_rate, l.created_at,
             l.listing_type, l.hosting_listing_id, l.experience_category,
             l.experience_price_unit, l.experience_duration_hours,
             l.pending_room_photos, COALESCE(to_jsonb(l)->>'cancellation_policy', 'flexible') AS cancellation_policy,
             -- the host's choice, shown read-only (2026-11-10-06-free-cancel-optin.sql; missing = off)
             COALESCE((to_jsonb(l)->>'free_cancel_offered')::boolean, false) AS free_cancel_offered,
             (to_jsonb(l)->>'free_cancel_fee')::int AS free_cancel_fee,
             -- reviewed with the listing (_listing-special.js); before the migration these read empty
             COALESCE(to_jsonb(l)->'special_highlights', '[]'::jsonb) AS special_highlights,
             to_jsonb(l)->>'special_story' AS special_story,
             COALESCE(to_jsonb(l)->'host_recommendations', '[]'::jsonb) AS host_recommendations,
             COALESCE((SELECT jsonb_agg(jsonb_build_object('id', e.id, 'name', e.property_name, 'city', e.city, 'status', e.status) ORDER BY e.id)
                       FROM listings e WHERE e.id IN (SELECT (jsonb_array_elements_text(COALESCE(to_jsonb(l)->'suggested_experience_ids', '[]'::jsonb)))::int)), '[]'::jsonb) AS suggested_experiences,
             h.property_name AS hosting_property_name,
             c.property_name AS cloned_from_property_name, c.status AS cloned_from_status,
             c.rejection_reason AS cloned_from_rejection_reason
      FROM listings l
      LEFT JOIN listings h ON h.id = l.hosting_listing_id
      LEFT JOIN listings c ON c.id = l.cloned_from_listing_id
      WHERE l.status = 'pending'
      ORDER BY l.created_at ASC
    `;

    // Separate from the "brand new submission" queue above — these are
    // individual rooms on ALREADY-approved, live Resorts where the host
    // has since added, edited, or is proposing something new for a
    // specific room. Per-room now, not per-listing: two different rooms
    // on the same resort can be independently pending, and this returns
    // each as its own entry rather than bundling a whole listing's
    // rooms into one review. For an edit to a previously-live room, the
    // room's own fields ARE the still-live version and pending_changes
    // holds the proposal; for a brand-new room, the room's own fields
    // already hold the intended data (it's just inactive) and
    // pending_changes only carries the newRoomIntendedActive marker —
    // admin.html tells these apart the same way update-listing-pricing.js
    // does.
    const roomChangeRequests = await sql`
      SELECT lr.id AS room_id, lr.listing_id, lr.room_name, lr.max_occupancy, lr.nightly_rate,
             lr.description, lr.cover_photo_url, lr.photo_urls, lr.is_active,
             lr.pending_changes, lr.pending_since,
             l.property_name, l.city, l.area, l.host_name, l.host_email, l.host_phone
      FROM listing_rooms lr
      JOIN listings l ON l.id = lr.listing_id
      WHERE lr.pending_review = TRUE
      ORDER BY lr.pending_since ASC NULLS LAST
    `;

    return res.status(200).json({ listings, roomChangeRequests });
  } catch (err) {
    console.error('get-pending-listings error:', err);
    // This is an authenticated, admin-only endpoint — safe to return the
    // actual database error message here, unlike a public-facing one.
    // A generic "Could not fetch listings" with no detail was the reason
    // a missing-migration column error looked identical to every other
    // possible failure on the admin page, with no way to tell them apart
    // without checking server logs directly.
    return res.status(500).json({ error: 'Could not load the listings right now. Please try again in a minute.' });
  }
};
