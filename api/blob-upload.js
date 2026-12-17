// /api/blob-upload.js
// Photos (and a few documents) upload directly from
// the browser to Vercel Blob storage — they never pass through this
// server. This endpoint's only job is to hand out a short-lived, scoped
// upload token after checking the request looks legitimate (right file
// type, reasonable size). This is the standard "client upload" pattern
// for Vercel Blob.
//
// Only a signed-in caller gets a token. The browser sends clientPayload
// as a JSON string:
//   { purpose, token }
//   token   — a guest/host session (aerva_guest_session), the long-lived
//             manage-listing link token, or an admin session.
//   purpose — (nothing / anything else) listing and profile photos:
//               images only.
//             'review-photo' — a guest's photos of the stay on their review
//               (up to 5 a review, guest-profile.js submitReview): images
//               only (JPEG, PNG, WebP), checked for contact details after
//               upload like listing and profile photos (_photo-guard.js).
//             'aadhaar-verification' / 'dispute-evidence' / 'support-evidence'
//               — PDF allowed too (e-Aadhaar downloads, stay-dispute and
//               Resolution Center evidence are often PDFs). Kept to those flows only.
//             'guest-id' — a guest's photo ID sent for Aerva to check by hand
//               (_guest-verify.js, "Send it to Aerva to check instead"): PDF
//               allowed, private like a host's Aadhaar — never scanned as a
//               photo (_photo-guard.js), and deleted once Aerva decides.
// The old plain-string clientPayload ('aadhaar-verification') carried no
// session and is refused.
//
// Each token handed out is written to audit_log (blob_upload_token), and
// one account may take at most UPLOADS_PER_DAY in 24 hours, so a signed-in
// account cannot turn Aerva's storage into free file hosting either.

require('./_env'); // production vs UAT safety rails — must load first
const { handleUpload } = require('@vercel/blob/client');
const { neon } = require('@neondatabase/serverless');
const { verifyToken } = require('./_approval-token');
const { logAudit } = require('./_audit-log');
const { countRecentAttempts, getClientIp } = require('./_rate-limit');
const photoGuard = require('./_photo-guard');

const UPLOADS_PER_DAY = 200;
const PDF_PURPOSES = ['aadhaar-verification', 'dispute-evidence', 'support-evidence', 'deposit-evidence', 'cancellation-proof', 'guest-id'];
// A host's proof of damage to a property (a deposit concern): videos too.
const VIDEO_PURPOSES = ['deposit-evidence'];
const SESSION_ACTIONS = ['guest-session', 'manage-pricing', 'manage-cohost', 'admin-session'];

let sqlClient = null;
function db() {
  if (!sqlClient) sqlClient = neon(process.env.DATABASE_URL);
  return sqlClient;
}

// Guest sessions can be signed out everywhere (_accounts.js, once that
// helper exists); checked when it does. Never throws.
async function guestSessionRevoked(sql, payload) {
  try {
    const accounts = require('./_accounts');
    if (typeof accounts.isSessionRevoked === 'function') return await accounts.isSessionRevoked(sql, payload);
  } catch (err) { /* helper not available: the signature check stands alone */ }
  return false;
}

// Who is asking, from the clientPayload. Returns { account, purpose, kind }
// or throws with a message the uploader can show.
async function uploaderFrom(sql, clientPayload) {
  let parsed = null;
  try { parsed = JSON.parse(String(clientPayload || '')); } catch (e) { parsed = null; }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.token !== 'string' || !parsed.token) {
    throw new Error('Please sign in again to upload files.');
  }
  const payload = verifyToken(parsed.token);
  if (!payload || !SESSION_ACTIONS.includes(payload.action) || !payload.listingId) {
    throw new Error('Please sign in again to upload files.');
  }
  if (payload.action === 'guest-session' && await guestSessionRevoked(sql, payload)) {
    throw new Error('Please sign in again to upload files.');
  }
  if (payload.action === 'manage-pricing') {
    // The manage-listing link names a listing; it must still exist.
    const rows = await sql`SELECT id FROM listings WHERE id = ${Number(payload.listingId) || 0}`;
    if (!rows.length) throw new Error('This link is no longer valid.');
    // …and its host must not be suspended or deleted (as update-listing-pricing.js checks).
    try {
      const a = (await sql`SELECT to_jsonb(g)->>'account_status' AS s, to_jsonb(g)->>'deleted_at' AS d FROM listings l JOIN guests g ON g.host_id = l.host_id WHERE l.id = ${Number(payload.listingId) || 0} ORDER BY g.id LIMIT 1`)[0];
      if (a && (a.d || a.s === 'suspended')) throw Object.assign(new Error('This link is no longer valid.'), { refuse: true });
    } catch (err) { if (err && err.refuse) throw err; }
  }
  // A co-host's Manage link: valid only while they are still an active
  // co-host of that listing (same check update-listing-pricing.js makes).
  let cohostListing = null;
  if (payload.action === 'manage-cohost') {
    const { readCohostManageToken } = require('./_cohosts');
    const ok = await readCohostManageToken(sql, payload);
    if (!ok) throw new Error('This link is no longer valid.');
    cohostListing = ok.listingId;
  }
  if (payload.action === 'admin-session') {
    const rows = await sql`SELECT id FROM admins WHERE id = ${Number(payload.listingId) || 0}`;
    if (!rows.length) throw new Error('Please sign in again to upload files.');
    // "Sign out everywhere" and a changed role end an admin session (_admin-auth.js): for uploads too.
    if (!(await require('./_admin-auth').adminSessionActive(sql, payload))) throw new Error('Please sign in again to upload files.');
  }
  const kind = { 'guest-session': 'guest', 'manage-pricing': 'listing', 'manage-cohost': 'listing', 'admin-session': 'admin' }[payload.action];
  // audit_log.actor_type allows admin | host | guest | system only.
  const actorType = { guest: 'guest', listing: 'host', admin: 'system' }[kind];
  return { account: `${kind}:${cohostListing || payload.listingId}`, kind, actorType, purpose: typeof parsed.purpose === 'string' ? parsed.purpose : '' };
}

module.exports = async (req, res) => {
  const allowedOrigin = 'https://aerva.in';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const jsonResponse = await handleUpload({
      body: req.body,
      request: req,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        const sql = db();
        const who = await uploaderFrom(sql, clientPayload);
        // countRecentAttempts fails open on a database error, like every
        // other limit on the site.
        const used = await countRecentAttempts(sql, { action: 'blob_upload_token', windowMinutes: 24 * 60, byActor: who.account });
        if (used >= UPLOADS_PER_DAY) {
          await logAudit(sql, { action: 'blob_upload_refused', success: false, actorType: who.actorType,
            actorIdentifier: who.account, metadata: { reason: 'daily limit', ip: getClientIp(req) } });
          throw new Error(`Upload limit reached (${UPLOADS_PER_DAY} files a day). Please try again tomorrow.`);
        }
        const allowsPdf = PDF_PURPOSES.includes(who.purpose);
        await logAudit(sql, { action: 'blob_upload_token', success: true, actorType: who.actorType,
          actorIdentifier: who.account, metadata: { purpose: who.purpose || 'photo', pathname: String(pathname || '').slice(0, 200), ip: getClientIp(req) } });
        return {
          allowedContentTypes: (allowsPdf
            ? ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
            : ['image/jpeg', 'image/png', 'image/webp']).concat(VIDEO_PURPOSES.includes(who.purpose) ? ['video/mp4', 'video/quicktime', 'video/webm'] : []),
          maximumSizeInBytes: (VIDEO_PURPOSES.includes(who.purpose) ? 60 : 8) * 1024 * 1024, // 8MB per photo; 60MB per video
          addRandomSuffix: true, // avoids filename collisions between hosts
          // Comes back in onUploadCompleted: who uploaded it, and why.
          tokenPayload: JSON.stringify({ account: who.account, purpose: who.purpose || '' }),
        };
      },
      onUploadCompleted: async ({ blob, tokenPayload }) => {
        // Vercel calls this seconds after the file lands. A listing or
        // profile photo is checked for contact details here (_photo-guard.js);
        // one that shows any is removed wherever it is already used, and
        // stripped from the listing when it is saved. Identity documents
        // and dispute evidence are never sent.
        let meta = {};
        try { meta = JSON.parse(tokenPayload || '{}') || {}; } catch (e) { meta = {}; }
        if (!photoGuard.shouldCheckUpload(meta.purpose, blob.contentType)) return;
        try {
          await photoGuard.scanAndAct(db(), blob.url, { uploadedBy: meta.account || null });
        } catch (err) {
          // The 5-minute job checks it instead.
          console.error('photo check after upload failed:', err.message || err);
        }
      },
    });

    return res.status(200).json(jsonResponse);
  } catch (err) {
    console.error('blob-upload error:', err.message);
    // Only our own plain-English refusals (sign in again, link no longer
    // valid, daily limit) reach the screen; anything from the storage
    // service is replaced, so no technical text is ever shown.
    const ours = /^(Please sign in again|This link is no longer valid|Upload limit reached)/.test(String(err && err.message || ''));
    return res.status(400).json({ error: ours ? err.message : 'We could not upload this file. Please try again.' });
  }
};

// For tests.
module.exports.uploaderFrom = uploaderFrom;
