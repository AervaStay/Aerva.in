// The Aerva mark on every email (api/_email-shell.js, owner 14 Nov 2026):
// requiring it brands everything this process sends.
require('./_email-shell');
// /api/get-listings.js
   // redeploy trigger
// Returns APPROVED listings as JSON — read-only, safe to call publicly;
// never exposes pending/rejected submissions, host contact details beyond
// what's guest-facing, or commission_rate.
//
// Supports optional filters via query params, all combinable:
//   ?reviewsFor=<id>&offset=<n>&limit=<n> — standalone mode: published
//                              reviews for one live listing, first names
//                              only. limit defaults to 5, capped at 100.
//   ?city=Pune              — partial, case-insensitive match against city
//                              (fallback only — see lat/lng below)
//   ?lat=...&lng=...&radiusKm=200 — only listings within this distance of
//                              a point (typically a geocoded place name —
//                              see aerva.html's performSearch). Preferred
//                              over ?city, since a plain text match finds
//                              nothing when a guest searches a nearby town
//                              that doesn't literally match any listing's
//                              city field.
//   ?guests=4               — only listings that can sleep at least this many
//   ?arrival=...&departure=... — only listings with no existing paid
//                                booking that overlaps this date range
//                                (both must be given together)
//   ?availabilityFor=<id>[&roomId=<id>] — a completely different mode:
//                              ignores every other param and returns only
//                              that live listing's (or room's) booked and
//                              blocked date ranges — dates only — for the
//                              listing page's availability calendar. Kept
//                              in this file rather than its own /api
//                              endpoint to stay under Vercel's Hobby-plan
//                              12-serverless-function limit.
//   ?siteBackground=1       — another standalone mode: returns the
//                              admin's chosen homepage background photos
//                              (saved via the POST mode on
//                              get-pending-listings.js), or an empty list
//                              if none are set yet.
//   ?experiences=1          — another standalone mode: returns every
//                              approved Aerva Experience (listing_type =
//                              'experience'), each joined with a summary
//                              of the property that hosts it. The default
//                              (no special param) query only ever returns
//                              listing_type = 'stay' rows now — experiences
//                              never appear in the regular Suites results.
//   ?currencyRates=1        — public, returns the currency conversion
//                              rates last cached by the daily cron below
//                              (or { rates: null } if none have been
//                              fetched yet — the frontend falls back to
//                              plain INR in that case).
//   ?refreshCurrencyRates=1 — NOT public — requires an Authorization:
//                              Bearer <CRON_SECRET> header, which only
//                              Vercel's own Cron scheduler sends (see
//                              vercel.json). Fetches fresh rates and
//                              caches them; called automatically once a
//                              day, never by the frontend directly.
//
// max_guests is stored as free text (e.g. "4" going forward, but older
// listings may still have range strings like "3–4" or "9+" from before
// the submission form was changed to exact numbers) — parseMaxGuests()
// below extracts the largest number found either way, so filtering works
// correctly against old and new data alike.

const { IS_PROD: IS_PROD_ENV } = require('./_env'); // production vs UAT safety rails — must load first
const { helpLine } = require('./_help-link');
const { neon } = require('@neondatabase/serverless');
const { hostTier, reviewScore, REVIEW_FACTORS, propertyTier, propertyFlag,
        propertyCutoffs, PROPERTY_TIERS, experienceTier, EXPERIENCE_FACTORS,
        cityCutoffs, cutoffsForCity, isReviewDay, nextReviewDate, reviewPeriodStart } = require('./_tiers');
const { REVIEW_WINDOW_DAYS, reviewPhotosOut } = require('./_review-policy');
const { guestTier, GUEST_FACTORS, QUALIFYING_BOOKING_MIN, GUEST_TIERS, HOST_TIERS,
        tierByKey, applyDecayCap } = require('./_tiers');
const { verifyToken, secretMatches } = require('./_approval-token');
const { adminSessionActive, checkAdminSecret } = require('./_admin-auth');
const { isSessionRevoked } = require('./_accounts');
const { buildIcs, syncStaleFeeds } = require('./_calendar-sync');
const { sendScheduledTemplates } = require('./_template-scheduling');
const { releaseDueCoupons } = require('./_coupons');
const { runAutoPayouts } = require('./_payouts');
const { runScheduled, jobStatus, jobRuns } = require('./_scheduler');
const { reconcilePayments, processScheduledRefunds } = require('./_confirm-booking');
const { settleUnansweredRequests } = require('./_cancellations');
const { heldListingIds } = require('./_booking-rules');
const { runPhotoScan } = require('./_photo-guard');
const { expireChanges } = require('./_booking-changes');
const { releaseDueDeposits } = require('./_deposits');
const { decryptField } = require('./_secure-fields');
const { parseMaxGuests } = require('./_pricing');
const { enforceComplianceDeadlines, runAllComplianceScans } = require('./_compliance');
const { DEFAULT_TIMEZONE } = require('./_timezones');
const { answeredQuestions, placesWithAerva, readPrivacy } = require('./_profiles');
const { hostDisplayName } = require('./_host-name');
const { logAudit } = require('./_audit-log');
const { recordTierChange, pendingTierRecomputes, clearTierRecomputes,
        lastSnapshotRun, markSnapshotRun, standingBefore } = require('./_tier-history');
const sql = neon(process.env.DATABASE_URL);

// Now shared from _pricing.js, so search and checkout can never read the
// same max_guests value differently — imported just below with the rest.

// Normalizes a DATE column value to 'YYYY-MM-DD' whether the driver
// returns it as a JS Date object or an already-formatted string — same
// helper used in create-order.js for the same reason. Only needed here
// for the ?availabilityFor= branch below.
// A DATE column arrives as a Date at local midnight (pg-types): its own
// local year/month/day are the stored date, whatever the server's time zone.
function toDateStr(val) {
  if (!val) return null;
  if (val instanceof Date) {
    if (isNaN(val)) return null;
    const p = (n) => String(n).padStart(2, '0');
    return val.getFullYear() + '-' + p(val.getMonth() + 1) + '-' + p(val.getDate());
  }
  return String(val).slice(0, 10);
}

// What the public may see of where a place is: the area to about a
// kilometre, never the street address. Distances and "X km away" still
// work at that precision; the exact address and pin reach a guest only
// once they have booked (guest-profile.js, in the booking's messages).
function publicLocation(row) {
  if (!row) return row;
  delete row.formatted_address;
  delete row.gst_pincode;   // only for the GST state check (_aerva-gstins.js)
  // Exact distances from a chosen point would give the exact spot back
  // (three searches are enough). Results are already sorted by it.
  delete row.distance_km;
  const round = (v) => (v == null || v === '' || !Number.isFinite(Number(v))) ? null : Math.round(Number(v) * 100) / 100;
  if ('latitude' in row) row.latitude = round(row.latitude);
  if ('longitude' in row) row.longitude = round(row.longitude);
  return row;
}

// Same Haversine formula used client-side for "distance from me" — kept
// in sync deliberately, since both should agree on what "200km" means.
function haversineDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Vercel Cron sends "Authorization: Bearer <CRON_SECRET>" on every
// scheduled call once CRON_SECRET is set in the project's env vars. Both
// cron paths below require it. Fails CLOSED: with no CRON_SECRET
// configured, nothing is authorized — an unset secret must never turn
// into "anyone may run this". Constant-time compare, same reasoning as
// _approval-token.js.
const crypto = require('crypto');
// ---- Stop / resume all jobs (owner, 23 Nov 2026: "neon charges me when i
// am not doing anything") ----
// The 5-minute cron-job.org pinger keeps the database awake all day, so Neon
// never sleeps. "Stop all jobs" switches that pinger off at cron-job.org
// (its own API), and the two daily Vercel crons then skip before touching
// the database. "Resume" switches it back on and runs whatever fell due.
// The state lives at cron-job.org, not in the database: checking it must not
// wake the database it is meant to let sleep.
// Settings (Vercel): CRONJOB_ORG_API_KEY (cron-job.org → Settings → API),
// CRONJOB_ORG_JOB_IDS (the pinger's job id; several comma-separated), and
// UAT_CRONJOB_ORG_JOB_IDS for uat's own pinger, if it has one.
const cronOrgKey = () => String(process.env.CRONJOB_ORG_API_KEY || '').trim();
const cronOrgJobIds = () => String((IS_PROD_ENV ? process.env.CRONJOB_ORG_JOB_IDS : (process.env.UAT_CRONJOB_ORG_JOB_IDS || '')) || '')
  .split(',').map(x => x.trim()).filter(x => /^\d+$/.test(x));
async function cronOrg(method, path, body) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch('https://api.cron-job.org' + path, { method, signal: ctl.signal,
      headers: { 'Authorization': 'Bearer ' + cronOrgKey(), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(`cron-job.org said ${r.status}${j && j.error ? ': ' + j.error : ''}`), { isUserFacing: true, status: 502 });
    return j;
  } finally { clearTimeout(t); }
}
// { configured, paused, jobs: [{ id, title, enabled }] }. Cached for a minute.
async function jobsPauseState({ fresh = false } = {}) {
  const ids = cronOrgJobIds();
  if (!cronOrgKey() || !ids.length) return { configured: false, paused: false, jobs: [] };
  const c = globalThis.__aervaJobsPause;
  if (!fresh && c && Date.now() - c.at < 60000) return c.state;
  const jobs = [];
  for (const id of ids) {
    const d = await cronOrg('GET', '/jobs/' + id);
    const j = (d && (d.jobDetails || d.job)) || {};
    jobs.push({ id: Number(id), title: j.title || null, enabled: j.enabled !== false });
  }
  const state = { configured: true, paused: jobs.every(j => !j.enabled), jobs };
  globalThis.__aervaJobsPause = { at: Date.now(), state };
  return state;
}
// For the daily crons: true only when the pinger is known to be off. If
// cron-job.org cannot be reached, the jobs run (never skip money jobs on a guess).
async function jobsPausedSafe() { try { return (await jobsPauseState()).paused; } catch (e) { return false; } }
async function setJobsPaused(paused) {
  for (const id of cronOrgJobIds()) await cronOrg('PATCH', '/jobs/' + id, { job: { enabled: !paused } });
  globalThis.__aervaJobsPause = null;
  return jobsPauseState({ fresh: true });
}

function isCronAuthorized(req) {
  // Spaces or a line break pasted around the secret (in Vercel or in the
  // pinger's header) are ignored; the secret itself must match exactly.
  const secret = String(process.env.CRON_SECRET || '').trim();
  if (!secret) return false;
  const got = Buffer.from(String(req.headers['authorization'] || '').trim().replace(/^Bearer\s+/i, 'Bearer '));
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// A signed-in ADMIN may also run the sweep, from the admin tool's own
// button. CRON_SECRET can never be put in a browser — it would be visible
// to anyone who opened the page — so the admin's existing session is what
// authorises this instead, exactly as it does for every other admin
// action. Same two ways in as get-pending-listings.js: an admin session
// token, or the x-admin-secret header.
// An admin signed in (a session not signed out everywhere and whose admin
// still exists — _admin-auth.js), or the admin secret (wrong guesses
// counted and limited, same as the other admin endpoints).
// tab: a role holding that Admin tab may use the route too (Admin → Roles);
// without one, admins only. Batch jobs pass no tab: they stay with admins.
async function isAdminAuthorized(req, tab) {
  const header = String(req.headers['authorization'] || '');
  if (header.startsWith('Bearer ')) {
    const payload = verifyToken(header.slice(7));
    if (payload && payload.action === 'admin-session' && await adminSessionActive(sql, payload)) {
      const role = await require('./_support-actions').roleOf(sql, payload, false);
      if (role === 'admin') return true;
      if (!tab) return false;
      try { return await require('./_roles').holds(sql, role, tab); } catch (e) { return false; }
    }
  }
  if (!req.headers['x-admin-secret']) return false;
  return (await checkAdminSecret(sql, req, 'get-listings')).ok;
}


// The booking's thread, created if the two have never messaged. Shared by
// the invite and the delivered host review below.
async function conversationForOrder(sql, order) {
  const existing = await sql`SELECT id FROM conversations WHERE order_id = ${order.id}`;
  if (!existing.length) {   // the guest's enquiry thread for this listing, if any (_inquiries.js)
    const adopted = await require('./_inquiries').adoptInquiryThread(sql, { orderId: order.id, listingId: order.listing_id, guestId: order.guest_id });
    if (adopted) return adopted;
  }
  if (existing[0]) return existing[0].id;
  const ins = await sql`
    INSERT INTO conversations (order_id, listing_id, guest_id, guest_email, host_id)
    VALUES (${order.id}, ${order.listing_id}, ${order.guest_id}, ${order.guest_email}, ${order.host_id})
    RETURNING id`;
  return ins[0].id;
}

// "Please review your stay", in the thread, alongside the email.
async function postReviewInviteToThread(sql, order) {
  const conversationId = await conversationForOrder(sql, order);
  // Says nothing about the host's own review, in either direction. A
  // guest told "published once your host reviews too" learns something
  // about the host's behaviour from the timing alone, which is what the
  // double-blind rule exists to prevent.
  const text = `How was ${order.suite_name || 'your stay'}? Please leave a review from My Bookings — `
    + `you have ${REVIEW_WINDOW_DAYS} days from checkout.`;
  await sql`
    INSERT INTO messages (conversation_id, sender_type, original_text, display_text, was_redacted)
    VALUES (${conversationId}, 'system', ${text}, ${text}, false)`;
}

// The host's review of the guest, once it is public. Written out in full —
// the scores and what they wrote — because a guest should not have to go
// looking for something said about them.
async function postHostReviewToThread(sql, gr) {
  const orders = await sql`
    SELECT o.id, o.guest_id, o.guest_email, o.listing_id, o.suite_name, l.host_id
    FROM orders o JOIN listings l ON l.id = o.listing_id
    WHERE o.id = ${gr.order_id}`;
  const order = orders[0];
  if (!order) return;
  const conversationId = await conversationForOrder(sql, order);
  const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
  const parts = [
    ['Cleanliness', num(gr.cleanliness)], ['Communication', num(gr.communication)],
    ['Respectfulness', num(gr.respectful)], ['Rules followed', num(gr.rules)]
  ].filter(p => p[1] !== null).map(p => `${p[0]} ${p[1].toFixed(1)}`);
  // Older reviews carry only a single overall rating.
  if (!parts.length && num(gr.rating)) parts.push(`Overall ${num(gr.rating).toFixed(1)}`);
  const lines = [`Your host has reviewed your stay at ${order.suite_name || 'this property'}.`];
  if (parts.length) lines.push(parts.join(' · '));
  const comment = String(gr.comment || '').trim();
  if (comment) lines.push(`"${comment}"`);
  lines.push('This counts towards your guest standing on Aerva.');
  const text = lines.join('\n');
  await sql`
    INSERT INTO messages (conversation_id, sender_type, original_text, display_text, was_redacted)
    VALUES (${conversationId}, 'system', ${text}, ${text}, false)`;
}

// The post-checkout review invitation. Plain, short, and it links
// straight to the guest's bookings, where the review form lives. Never
// throws: a failed send must not stop the sweep, and is reported so the
// count in the admin tool stays honest.
async function sendReviewPromptEmail(order) {
  if (!process.env.RESEND_API_KEY) {
    console.error('RESEND_API_KEY not set — review prompts cannot be emailed.');
    return false;
  }
  if (!order.guest_email) return false;
  const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const what = esc(order.suite_name || 'your stay');
  const html = `
    <div style="font-family:sans-serif; max-width:520px;">
      <h2 style="font-family:Georgia,serif;">How was ${what}?</h2>
      <p>Your review helps the next guest choose well, and tells your host what went right or wrong.</p>
      <p>It takes a minute. You have ${REVIEW_WINDOW_DAYS} days from checkout.</p>
      <p><a href="https://aerva.in/index.html?view=my-bookings" style="display:inline-block; background:#1c1a17; color:#f4ebe3; padding:11px 20px; text-decoration:none; border-radius:4px;">Write your review</a></p>
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">${helpLine({ order: order.id })}</p>
    </div>`;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Aerva <hello@aerva.in>', to: order.guest_email,
        subject: `How was ${order.suite_name || 'your stay'}?`, html
      })
    });
    if (!res.ok) { console.error('review prompt email failed:', res.status); return false; }
    return true;
  } catch (err) {
    console.error('review prompt email failed:', err);
    return false;
  }
}

// Decides standing for hosts, guests and listings AS OF a moment, and
// records it. Shared by the quarterly review and by admin corrections, so
// both apply identical rules.
//   asOf     — ISO timestamp; only bookings and published reviews before
//              it count, over the twelve months before it.
//   prev     — { host: {id: key}, guest: {id: key} }, standing held going
//              into the review, for the one-rung decay cap.
//   hosts    — null for every host, or an array of host ids.
//   guests   — null for every guest, or an array of guest ids.
//   listings — whether to re-rank listings (always all of them: bands are
//              relative, so one listing cannot be re-ranked alone).
async function runTierSnapshot({ asOf, prev, hosts, guests, listings }) {
  const changes = { listing: 0, host: 0, guest: 0 };
  // Empty array = "none requested", so skip entirely rather than letting
  // ANY('{}') run a pointless query.
  const hostFilter = hosts === null ? null : hosts;
  const guestFilter = guests === null ? null : guests;
  const minPool = Math.min(...PROPERTY_TIERS.map(t => t.minReviews));
  const pool = !listings ? [] : await sql`
    SELECT r.listing_id,
           AVG(r.hygiene) AS hygiene, AVG(r.communication) AS communication,
           AVG(r.services) AS services, AVG(r.value_rating) AS value,
           AVG(r.location) AS location, COUNT(*) AS n,
           BOOL_OR(l.status = 'approved') AS approved,
           MIN(l.city) AS city
    FROM listing_reviews r
    JOIN listings l ON l.id = r.listing_id
    WHERE r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL
      AND r.published_at < ${asOf}
      -- Stay reviews only. Experience reviews carry no hygiene and
      -- are scored on their own factors; counting them here would
      -- inflate review counts and mix their value score into a
      -- property's. See experienceTier for where they do count.
      AND r.hygiene IS NOT NULL
    GROUP BY r.listing_id
  `;
  const scored = pool.map(r => ({
    listingId: r.listing_id,
    approved: r.approved === true,
    city: r.city,
    n: Number(r.n) || 0,
    factors: {
      hygiene: Number(r.hygiene), communication: Number(r.communication),
      services: Number(r.services), value: Number(r.value), location: Number(r.location)
    }
  }));
  // Only APPROVED listings set the bar. A draft, deactivated or
  // removed listing with glowing reviews would otherwise raise the
  // cutoff for every live property, so a real host could lose a
  // badge to something no guest can even book.
  // Ranked within each listing's own CITY, with cities too small to
  // rank internally falling back to the national field. Only live
  // listings set a bar — a draft with glowing reviews must not raise
  // the cutoff for properties a guest can actually book.
  const cityCuts = cityCutoffs(
    scored.filter(x => x.approved && x.n >= minPool)
          .map(x => ({ city: x.city, score: reviewScore(x.factors, REVIEW_FACTORS) })),
    PROPERTY_TIERS
  );

  for (const x of (listings ? scored : [])) {
    // A listing that is not live is skipped entirely: no standing
    // computed, no tier_current update, no history row. Its existing
    // history is left exactly as it stands — an append-only log of
    // what was true while it was live, which is the only honest
    // record of it.
    //
    // The consequence on reactivation is deliberate and worth
    // stating: nothing is restored. The next sweep recomputes from
    // scratch against whatever the bar is THEN, and a listing that
    // was Aerva Exceptional a year ago may come back to nothing,
    // because the field moved on while it was away. Holding a badge
    // earned against a vanished field would be the dishonest option.
    if (!x.approved) continue;

    const t = propertyTier({ reviewCount: x.n, factors: x.factors },
                           cutoffsForCity(cityCuts, x.city));
    const r = await recordTierChange(sql, {
      subjectType: 'listing', subjectId: x.listingId, tier: t,
      score: Number(reviewScore(x.factors, REVIEW_FACTORS).toFixed(3)),
      reviewCount: x.n, cutoffs: cutoffsForCity(cityCuts, x.city)
    });
    if (r.changed) changes.listing++;
    // A rise opens Arya's envelope for the host and co-hosts (owner, 7 Dec 2026).
    if (r.changed) await require('./_celebrations').onTierChange(sql, 'listing', x.listingId, r, { score: Number(reviewScore(x.factors, REVIEW_FACTORS).toFixed(2)), reviewCount: x.n });
  }

  // A live listing that USED to hold a badge but now has no counted
  // reviews at all (every one reverted, say) never appears in the pool
  // above, so it would keep that badge forever. Clear it explicitly.
  // Non-live listings are still left alone, as described above.
  if (listings) {
    const scoredLive = new Set(scored.filter(x => x.approved).map(x => x.listingId));
    const held = await sql`
      SELECT tc.subject_id FROM tier_current tc
      JOIN listings l ON l.id = tc.subject_id AND l.status = 'approved'
      WHERE tc.subject_type = 'listing' AND tc.tier_key IS NOT NULL
    `;
    for (const h of held) {
      if (scoredLive.has(h.subject_id)) continue;
      const r = await recordTierChange(sql, {
        subjectType: 'listing', subjectId: h.subject_id, tier: null,
        score: null, reviewCount: 0, cutoffs: null
      });
      if (r.changed) changes.listing++;
    }
  }

  // Hosts: payout over a rolling twelve months plus their own
  // published reviews. This snapshot is now the ONLY place host
  // standing is decided — the header and listing cards read it.
  const hostRows = (hostFilter && !hostFilter.length) ? [] : await sql`
    SELECT l.host_id,
           COALESCE(SUM(o.payout_amount), 0) AS payout
    FROM listings l
    LEFT JOIN orders o
      ON o.listing_id = l.id AND o.status = 'paid'
      AND o.created_at >= ${asOf}::timestamptz - INTERVAL '12 months'
      AND o.created_at < ${asOf}
    WHERE l.host_id IS NOT NULL
      AND (${hostFilter}::int[] IS NULL OR l.host_id = ANY(${hostFilter}::int[]))
    GROUP BY l.host_id
  `;
  // Host standing counts reviews from the last 12 months across ALL
  // their listings, live or not.
  //
  // Deliberately NOT restricted to approved listings, unlike the
  // property ladder. A host with one excellent property and one poor
  // one could otherwise deactivate the poor one and watch their own
  // average jump — deactivation would become a way to launder a bad
  // record. The rolling window is what handles a genuinely retired
  // property instead: its reviews age out after a year rather than
  // being erased the day it comes down.
  const hostRev = (hostFilter && !hostFilter.length) ? [] : await sql`
    SELECT host_id, AVG(hygiene) AS hygiene, AVG(communication) AS communication,
           AVG(services) AS services, AVG(value_rating) AS value,
           AVG(location) AS location, COUNT(*) AS n
    FROM listing_reviews
    WHERE published_at IS NOT NULL AND admin_reverted_at IS NULL
      AND published_at >= ${asOf}::timestamptz - INTERVAL '12 months'
      AND published_at < ${asOf}
      AND hygiene IS NOT NULL -- stay reviews only; see the property pool above
    GROUP BY host_id
  `;
  const revByHost = {};
  hostRev.forEach(r => { revByHost[r.host_id] = r; });
  // Host cancellations, last 12 months, as a share of bookings.
  const cancelByHost = await require('./_cancellations').hostCancelRates(sql, hostRows.map(h => h.host_id), asOf);
  for (const h of hostRows) {
    const rv = revByHost[h.host_id];
    const n = rv ? Number(rv.n) || 0 : 0;
    const factors = n > 0 ? {
      hygiene: Number(rv.hygiene), communication: Number(rv.communication),
      services: Number(rv.services), value: Number(rv.value), location: Number(rv.location)
    } : undefined;
    const earned = hostTier({ totalPayout: Number(h.payout) || 0, reviewCount: n, factors, cancelRate: cancelByHost[h.host_id] || 0 });
    const t = applyDecayCap(HOST_TIERS, prev.host[h.host_id], earned);
    const r = await recordTierChange(sql, {
      subjectType: 'host', subjectId: h.host_id, tier: t,
      score: factors ? Number(reviewScore(factors, REVIEW_FACTORS).toFixed(3)) : null,
      reviewCount: n, metric: Number(h.payout) || 0
    });
    if (r.changed) changes.host++;
    if (r.changed) await require('./_celebrations').onTierChange(sql, 'host', h.host_id, r, { score: factors ? Number(reviewScore(factors, REVIEW_FACTORS).toFixed(2)) : null, reviewCount: n });
  }

  // Guests: quarterly, like hosts, against a ROLLING twelve months.
  // This used to count from 1 January of the current year, which on
  // the 1 January review day meant one day of spend, so every guest
  // lost their badge at once.
  //
  // Every guest who has EVER had a paid booking is assessed, not just
  // those active in the window. A guest who stopped booking must
  // decay a rung per quarter; leaving them out would freeze their
  // last badge forever.
  const guestRows = (guestFilter && !guestFilter.length) ? [] : await sql`
    SELECT g.id AS guest_id,
           COALESCE(SUM(o.total), 0) AS spend,
           COUNT(o.id)               AS bookings,
           COUNT(o.id) FILTER (WHERE o.total >= ${QUALIFYING_BOOKING_MIN}) AS qualifying
    FROM guests g
    LEFT JOIN orders o ON o.guest_id = g.id AND o.status = 'paid'
      AND o.created_at >= ${asOf}::timestamptz - INTERVAL '12 months'
      AND o.created_at < ${asOf}
    WHERE EXISTS (SELECT 1 FROM orders x WHERE x.guest_id = g.id AND x.status = 'paid' AND x.created_at < ${asOf})
      AND (${guestFilter}::int[] IS NULL OR g.id = ANY(${guestFilter}::int[]))
    GROUP BY g.id
  `;
  // Same twelve-month window as spend, and as the host side.
  const guestRev = (guestFilter && !guestFilter.length) ? [] : await sql`
    SELECT guest_id, AVG(cleanliness) AS cleanliness, AVG(communication) AS communication,
           AVG(respectful) AS respectful, AVG(rules) AS rules, COUNT(*) AS n
    FROM guest_reviews
    WHERE cleanliness IS NOT NULL
      AND published_at IS NOT NULL AND admin_reverted_at IS NULL
      AND published_at >= ${asOf}::timestamptz - INTERVAL '12 months'
      AND published_at < ${asOf}
    GROUP BY guest_id
  `;
  const revByGuest = {};
  guestRev.forEach(r => { revByGuest[r.guest_id] = r; });
  for (const g of guestRows) {
    const rv = revByGuest[g.guest_id];
    const n = rv ? Number(rv.n) || 0 : 0;
    const factors = n > 0 ? {
      cleanliness: Number(rv.cleanliness), communication: Number(rv.communication),
      respectful: Number(rv.respectful), rules: Number(rv.rules)
    } : undefined;
    const earned = guestTier({
      totalSpend: Number(g.spend) || 0,
      bookingCount: Number(g.bookings) || 0,
      qualifyingBookings: Number(g.qualifying) || 0,
      reviewCount: n, factors
    });
    const t = applyDecayCap(GUEST_TIERS, prev.guest[g.guest_id], earned);
    const r = await recordTierChange(sql, {
      subjectType: 'guest', subjectId: g.guest_id, tier: t,
      score: factors ? Number(reviewScore(factors, GUEST_FACTORS).toFixed(3)) : null,
      reviewCount: n, metric: Number(g.spend) || 0
    });
    if (r.changed) changes.guest++;
    if (r.changed) await require('./_celebrations').onTierChange(sql, 'guest', g.guest_id, r, { score: factors ? Number(reviewScore(factors, GUEST_FACTORS).toFixed(2)) : null, reviewCount: n });
  }
  return changes;
}

// Standing each host and guest held going into the review that runs at
// `at`. First review of the quarter: what they hold now (tier_current).
// A later one in the same quarter: what they held before the quarter
// began, read from tier_history (see the full-review branch below).
async function standingGoingInto(sql, at) {
  const periodStart = reviewPeriodStart(new Date(at), 'quarterly');
  const lastRun = await lastSnapshotRun(sql);
  if (lastRun && new Date(lastRun) >= new Date(periodStart)) {
    return {
      host: await standingBefore(sql, 'host', periodStart),
      guest: await standingBefore(sql, 'guest', periodStart)
    };
  }
  const prevRows = await sql`
    SELECT subject_type, subject_id, tier_key FROM tier_current
    WHERE subject_type IN ('host', 'guest')
  `;
  const prev = { host: {}, guest: {} };
  prevRows.forEach(r => { prev[r.subject_type][r.subject_id] = r.tier_key; });
  return prev;
}

// Likes per listing (stays and experiences share listing_likes). Never
// throws: before migration_listing_likes.sql has run, or if the query
// fails, every count is simply 0 — likes are decoration, never a reason
// for the listings themselves not to load.
async function attachLikeCounts(rows) {
  if (!Array.isArray(rows) || !rows.length) return;
  const counts = {};
  try {
    const ids = rows.map(r => r.id);
    const found = await sql`
      SELECT listing_id, COUNT(*)::int AS n FROM listing_likes
      WHERE listing_id = ANY(${ids}) GROUP BY listing_id
    `;
    found.forEach(r => { counts[r.listing_id] = Number(r.n) || 0; });
  } catch (err) {
    console.error('like counts failed (non-fatal):', err.message);
  }
  rows.forEach(r => { r.like_count = counts[r.id] || 0; });
}

// ---- Currency display rates (daily job) ----
// Two free, keyless sources, tried in order. If both fail, the cached
// rates from the last successful run stay in place.
async function refreshCurrencyRates(sql) {
  const sources = [
    { url: 'https://open.er-api.com/v6/latest/INR', extract: (data) => data && data.rates },
    { url: 'https://api.exchangerate-api.com/v4/latest/INR', extract: (data) => data && data.rates },
  ];
  for (const source of sources) {
    try {
      const r = await fetch(source.url);
      if (!r.ok) continue;
      const rates = source.extract(await r.json());
      if (rates && rates.USD && rates.GBP) {
        await sql`
          INSERT INTO site_settings (key, value, updated_at)
          VALUES ('currency_rates', ${JSON.stringify(rates)}, now())
          ON CONFLICT (key) DO UPDATE SET value = ${JSON.stringify(rates)}, updated_at = now()
        `;
        return { success: true, source: source.url };
      }
    } catch (fetchErr) {
      console.error('refreshCurrencyRates: source failed, trying next:', source.url, fetchErr);
    }
  }
  throw new Error('Both currency rate sources failed — cached rates left unchanged.');
}

// ---- Every scheduled job, in priority order (see _scheduler.js) ----
// Fast, time-sensitive jobs run every 5–15 minutes; heavy ones hourly or
// daily. One pinger (?runSchedules=1 every 5 minutes) drives them all.
const JOBS = [
  // Payments whose browser never came back (UPI app switch, closed tab):
  // Razorpay is asked directly and the booking is recorded. First in line —
  // a guest who has paid should never wait behind anything else.
  { name: 'payment_reconcile', label: 'Record paid bookings whose confirmation never arrived from the browser', everyMinutes: 5,
    run: (c) => reconcilePayments(c.sql, razorpayClient(), { deadlineMs: Math.min(4000, c.remainingMs) }) },
  // Refunds made by hand in the Razorpay Dashboard (_refund-guard.js, owner
  // 24 Nov 2026: "Aerva should check with Razorpay and collect refund
  // information"): every payment Aerva still owes back is checked against
  // Razorpay; a refund made by hand is recorded, the owed refund is marked
  // done with its refund id, and the payment is never refunded again.
  { name: 'refund_sync', label: 'Find refunds made by hand in the Razorpay Dashboard for payments Aerva still owes back, record them, and stop any second refund', everyMinutes: 15,
    run: (c) => require('./_refund-guard').syncOwed(c.sql, razorpayClient(), { deadlineMs: Math.min(4000, c.remainingMs) }) },
  // Last-days cancellation requests the host has not answered in 24 hours
  // are settled as no refund of the booking price (_cancellations.js).
  { name: 'unanswered_cancellations', label: 'Settle cancellation requests the host did not answer within 24 hours, and close requests still open at check-in', everyMinutes: 15,
    run: async (c) => {
      const settled = await settleUnansweredRequests(c.sql, razorpayClient(), { deadlineMs: Math.min(4000, c.remainingMs) });
      // Still open when the stay starts (e.g. an emergency Aerva has not
      // decided): closed, the booking stands.
      const closed = await require('./_cancellations').closeRequestsAtCheckin(c.sql, { deadlineMs: 2000 });
      return { ...settled, closedAtCheckin: closed.closed || 0 };
    } },
  // The host's morning brief: today's check-ins and check-outs, and arrivals
  // in the next 7 days (_host-brief.js). Only hosts with something booked.
  { name: 'host_daily_brief', label: 'Hosts: morning email of today’s check-ins/outs and the next 7 days', dailyAtHour: 7, lockMinutes: 15,
    run: (c) => require('./_host-brief').sendBriefs(c.sql, { deadlineMs: Math.min(8000, c.remainingMs) }) },
  // Emergency cancellations the host has not answered: Aerva reaches out —
  // support requests for both sides, 3 reminders to the host, then Aerva
  // decides (_emergency-escalation.js). Runs before the check-in closing above matters.
  { name: 'emergency_escalation', label: 'Emergency cancellations: remind the host 3 times, then hand to Aerva to decide', everyMinutes: 15,
    run: (c) => require('./_emergency-escalation').runEscalations(c.sql, { deadlineMs: Math.min(4000, c.remainingMs) }) },
  // Payments whose amount did not match the booking: refunded in full the
  // day after (_confirm-booking.js).
  { name: 'scheduled_refunds', label: 'Next-day refunds for payments that did not match the booking amount', everyMinutes: 15,
    run: (c) => processScheduledRefunds(c.sql, razorpayClient(), { deadlineMs: Math.min(4000, c.remainingMs) }) },
  // Booking changes that can no longer happen: check-out day has begun,
  // or the 24 hours to pay the difference have passed.
  // Also: a co-host's request that the host cover a cancellation coupon,
  // left unanswered for 7 days — closed, nothing moves (_cohost-coupon.js).
  { name: 'booking_changes_expiry', label: 'Close booking changes past their time limit, and co-hosts’ coupon requests the host did not answer in 7 days', everyMinutes: 15,
    run: async (c) => { const out = await expireChanges(c.sql); const cc = await require('./_cohost-coupon').expireDue(c.sql); return { ...out, couponRequestsExpired: cc.expired || 0 }; } },
  // Group bookings (_group-bookings.js): close groups at 2 hours (confirm, or
  // ask the organiser about a smaller booking), cancel unanswered ones after
  // 30 minutes with full refunds, remind organisers 30 minutes before the end.
  { name: 'group_bookings', label: 'Group bookings: booked by someone else → refund everyone; at 2 hours ask the organiser to pay the rest; not paid in 30 minutes → refund everyone and record the commitment; reminders', everyMinutes: 5,
    run: (c) => require('./_group-bookings').runJob(c.sql, razorpayClient(), { deadlineMs: Math.min(4000, c.remainingMs) }) },
  // Gift bookings (_gifts.js): remind recipients who have not accepted (3 days
  // and 1 day before check-in, the buyer told too); tell recipients of a cancellation.
  { name: 'gift_reminders', label: 'Gift bookings: remind recipients to accept (3 days and 1 day before check-in); cancellation notices', everyMinutes: 60, lockMinutes: 10,
    run: (c) => require('./_gifts').runReminders(c.sql, { deadlineMs: Math.min(4000, c.remainingMs) }) },
  // Payments held until the guest's details are verified (_guest-verify.js):
  // reminders at half-time and 1 hour before the deadline; an ID with Aerva
  // at the deadline waits for the answer (to 10 AM on the check-in day);
  // past the deadline → full refund to source, dates, coupon and credit back.
  { name: 'guest_verification', label: 'Bookings waiting for the guest’s details: reminders; deadline passed → refund in full and release the dates; IDs with Aerva keep the booking waiting until decided', everyMinutes: 5,
    run: (c) => require('./_guest-verify').runJob(c.sql, razorpayClient(), { deadlineMs: Math.min(4000, c.remainingMs) }) },
  { name: 'coupon_release', label: 'Release cancellation coupons (15 minutes after a cancellation)', everyMinutes: 5,
    run: (c) => releaseDueCoupons(c.sql, { force: true }) },
  // Aerva's check-in promise (_checkin-promise.js): at check-in, ask guests
  // of listings no guest has confirmed yet whether the place is real; send
  // payouts that were on hold once their hold ends.
  { name: 'checkin_promise', label: 'Check-in promise: ask guests if the place is real (at check-in); release payouts whose hold has ended', everyMinutes: 15,
    run: (c) => require('./_checkin-promise').runJob(c.sql, { deadlineMs: Math.min(4000, c.remainingMs) }) },
  { name: 'payouts', label: 'Payouts (5 PM on the day after check-in; retries every 4 hours; payout and refund status)', everyMinutes: 5,
    run: (c) => runAutoPayouts(c.sql, { deadlineMs: Math.min(4000, c.remainingMs), razorpay: razorpayClient() }) },
  // Arya's follow-up on host changes (_arya-review.js): notices price, offer,
  // photo and detail changes, and compares bookings before and after once
  // the review window (Admin) has passed.
  { name: 'arya_review', label: 'Arya: notice host changes (price, offers, photos, details) and compare bookings before and after', everyMinutes: 5,
    run: (c) => require('./_arya-review').run(c.sql, { deadlineMs: Math.min(3000, c.remainingMs) }) },
  { name: 'behaviour_cleanup', label: 'Guest behaviour: delete page events older than 400 days', everyMinutes: 1440,
    run: async (c) => { try { const r = await c.sql`DELETE FROM site_events WHERE at < now() - interval '400 days'`; return { deleted: r.count || 0 }; } catch (e) { return { notReady: true }; } } },
  { name: 'template_messages', label: 'Scheduled message templates', everyMinutes: 5,
    run: (c) => sendScheduledTemplates(c.sql, { deadlineMs: Math.min(4000, c.remainingMs) }) },
  // Bank accounts being checked by penny drop: results from RazorpayX (_bank-check.js).
  { name: 'bank_checks', label: 'Bank account checks (penny drop): collect results', everyMinutes: 5,
    run: (c) => require('./_bank-check').pollChecks(c.sql, { deadlineMs: Math.min(4000, c.remainingMs) }) },
  // Resolution Center: requests resolved 48 hours ago with no word from the person are closed (_support.js).
  { name: 'support_autoclose', label: 'Close support requests: resolved with no feedback after 48 hours, or waiting on the guest for 7 days (warned on day 5)', everyMinutes: 15,
    // and (23 Nov 2026) requests waiting on the guest for 7 days, with the day-5 warning
    run: async (c) => { const S = require('./_support'); const a = await S.autoCloseResolved(c.sql); const b = await S.autoCloseWaiting(c.sql); return { ...a, closed: (a.closed || 0) + (b.closed || 0), warned: b.warned, waitingClosed: b.closed, refs: [...(a.refs || []), ...(b.refs || [])] }; } },
  { name: 'deposit_refunds', label: 'Refund security deposits whose hold has ended', everyMinutes: 15,
    run: (c) => releaseDueDeposits(c.sql, razorpayClient(), { deadlineMs: Math.min(4000, c.remainingMs) }) },
  { name: 'review_publish', label: 'Publish reviews (both sides in, or window closed)', everyMinutes: 15,
    run: async (c) => { const r = await runReviewSweep(c.sql, { publishOnly: true }); if (r.status >= 400) throw new Error(r.body.error || 'failed'); return r.body; } },
  // Photos showing contact details (phone, email, website, social, QR):
  // removed silently, admin told (_photo-guard.js). Mostly already done at
  // upload; this checks photos in use that were never checked.
  // Phone numbers shared in a booking's chat are removed once check-out has
  // passed or the booking is cancelled, silently (_message-guard.js).
  // One offers email a quarter to guests who are not booking (_offers-email.js).
  // Hourly in daytime (10 am – 7 pm India time), a batch each run.
  { name: 'offers_email', label: 'Quarterly offers email to guests who have not booked lately', everyMinutes: 60, heavy: true, lockMinutes: 10,
    run: (c) => { const h = new Date(Date.now() + 5.5 * 3600e3).getUTCHours(); return h >= 10 && h < 19
      ? require('./_offers-email').sendQuarterlyOffers(c.sql, { deadlineMs: Math.min(6000, c.remainingMs) }) : { waiting: 'sends between 10 am and 7 pm' }; } },
  // Host Agreement revisions: a formal email to every host who has not
  // accepted the current version; 30 days later, the agreement ends for those
  // who still have not (their listings are deactivated) — _host-agreement.js.
  // A revision of kind 'notice' instead records, from its effective date,
  // that hosts still hosting have accepted it (nothing ends).
  { name: 'host_agreement_notices', label: 'Host Agreement revisions: notices, acceptance by continuing to host, and (for must-accept revisions) ending agreements not accepted in time', everyMinutes: 60, lockMinutes: 10,
    run: (c) => { const h = new Date(Date.now() + 5.5 * 3600e3).getUTCHours(); return h >= 10 && h < 19
      ? require('./_host-agreement').runAgreementNotices(c.sql, { deadlineMs: Math.min(5000, c.remainingMs) }) : { waiting: 'runs between 10 am and 7 pm' }; } },
  // Commission revisions for hosts: an email for each change to come —
  // information only, nothing ends (_rates.js).
  { name: 'commission_notices', label: 'Commission revisions: notices to hosts', everyMinutes: 30, lockMinutes: 10,
    run: (c) => require('./_rates').runRateNotices(c.sql, { deadlineMs: Math.min(5000, c.remainingMs) }) },
  // Material changes to the agreements and policies (AERVA_POLICIES.updates):
  // one email per account, from the publish date until the change takes
  // effect, at least 30 days ahead (_policy-updates.js).
  { name: 'policy_update_notices', label: 'Policy updates: tell everyone affected, 30+ days ahead', everyMinutes: 30, lockMinutes: 10,
    run: (c) => { const h = new Date(Date.now() + 5.5 * 3600e3).getUTCHours(); return h >= 10 && h < 19
      ? require('./_policy-updates').runPolicyUpdateNotices(c.sql, { deadlineMs: Math.min(5000, c.remainingMs) }) : { waiting: 'sends between 10 am and 7 pm' }; } },
  // Daily: any message still showing a contact detail its chat does not
  // allow is removed, and the admin emailed (_contact-checks.js).
  { name: 'contact_check_audit', label: 'Contact check: remove anything the message rules missed', dailyAtHour: 4, lockMinutes: 10,
    run: (c) => require('./_contact-checks').dailyAudit(c.sql) },
  // Aerva credits whose period has ended: what is left is refunded in
  // full to the original payment (_fee-credits.js).
  { name: 'fee_credit_refunds', label: 'Refund Aerva credits that have ended', everyMinutes: 60, lockMinutes: 10,
    run: (c) => require('./_fee-credits').runExpired(c.sql, razorpayClient(), { deadlineMs: Math.min(4000, c.remainingMs) }) },
  // Unused Aerva credit: an email once a quarter, on 15 Feb / May / Aug / Nov
  // (catching up to the 21st), 10 am–7 pm. The pop-up at sign-in is separate.
  { name: 'credit_reminders', label: 'Email guests with unused Aerva credit (15 Feb, 15 May, 15 Aug, 15 Nov)', everyMinutes: 15, lockMinutes: 10,
    run: (c) => require('./_fee-credits').remindQuarterly(c.sql, { deadlineMs: Math.min(4000, c.remainingMs) }) },
  // Aerva credit ending within 7 days: one final email (_fee-credits.js).
  { name: 'credit_ending_reminders', label: 'Email guests whose Aerva credit ends within 7 days', everyMinutes: 60, lockMinutes: 10,
    run: (c) => require('./_fee-credits').remindEnding(c.sql, { deadlineMs: Math.min(4000, c.remainingMs) }) },
  // A booking started and not paid: one reminder, by email and in the bell,
  // while the dates are still free (_checkout-reminders.js; owner, 16 Dec 2026).
  { name: 'checkout_reminders', label: 'Remind guests once about a booking they started and did not pay for, while the dates are still free', everyMinutes: 15,
    run: (c) => require('./_checkout-reminders').sendDue(c.sql, { deadlineMs: Math.min(4000, c.remainingMs) }) },
  // Booking requests (instant book off): end those not answered in 24 hours
  // (dates open, nothing taken) and remind the host once 6 hours before.
  { name: 'booking_requests', label: 'End booking requests the host did not answer in 24 hours, and remind hosts 6 hours before', everyMinutes: 15,
    run: (c) => require('./_booking-requests').sweep(c.sql, { deadlineMs: Math.min(4000, c.remainingMs) }) },
  { name: 'chat_number_cleanup', label: 'Remove phone numbers from chats of finished or cancelled bookings', everyMinutes: 15,
    run: (c) => require('./_message-guard').scrubEndedConversations(c.sql, { deadlineMs: Math.min(4000, c.remainingMs) }) },
  { name: 'photo_scan', label: 'Check photos for contact details (and remove any that show them)', everyMinutes: 5, lockMinutes: 3,
    run: (c) => runPhotoScan(c.sql, { deadlineMs: Math.min(5000, c.remainingMs) }) },
  // EVERY 5 MINUTES (owner, 22 Nov 2026) — as often as the pinger calls at
  // all. A feed is re-read once it is 5 minutes old, so a block made on
  // Airbnb reaches Aerva within about 5 minutes of Airbnb publishing it.
  // The lag left after that is theirs: Airbnb, Booking.com and Agoda
  // rebuild their .ics on their own timetable, and polling faster cannot
  // make their file any fresher.
  //
  // The run is deliberately small: 40 feeds in 5 seconds, stalest first,
  // inside the scheduler's 8-second budget for ALL due jobs. More feeds
  // than that are worked through over the next few ticks rather than
  // starving every other job on this one.
  { name: 'calendar_sync', label: 'Sync external calendars (Airbnb, Booking.com, Agoda…)', everyMinutes: 5, heavy: true, lockMinutes: 4,
    run: (c) => syncStaleFeeds(c.sql, decryptField, { maxAgeMinutes: 5, deadlineMs: Math.min(5000, c.remainingMs), limit: 40 }) },
  { name: 'daily_reviews_compliance_tiers', label: 'Review prompts, compliance flags (flag only: a super admin decides), host/guest standing', dailyAtHour: 3, heavy: true, lockMinutes: 15,
    run: async (c) => { const r = await runReviewSweep(c.sql, { forceTierSnapshot: c.forceTierSnapshot }); if (r.status >= 400) throw new Error(r.body.error || 'failed'); return r.body; } },
  { name: 'currency_rates', label: 'Refresh currency display rates', dailyAtHour: 3, heavy: true,
    run: (c) => refreshCurrencyRates(c.sql) },
  // A full copy of the database every day (Neon backup branch), the oldest
  // removed beyond BACKUP_KEEP (_data-safety.js). Quiet until set up.
  // "Did you know?": a new set every week, never repeated (_travel-facts.js).
  // The week's set is picked when first asked for; this only writes new
  // facts with the AI when fewer than two weeks' worth are left unseen.
  { name: 'travel_facts', label: '“Did you know?”: write new travel facts when fewer than two weeks of unseen ones are left', dailyAtHour: 5, lockMinutes: 5,
    run: (c) => require('./_travel-facts').refill(c.sql, { deadlineMs: Math.min(20000, c.remainingMs) }) },
  { name: 'db_backup', label: 'Daily database backup (copy kept for recovery)', dailyAtHour: 2, lockMinutes: 10,
    run: () => require('./_data-safety').dailyBackup() },
];
async function runJobs(sql, opts = {}) {
  return runScheduled(sql, JOBS, Object.assign({}, opts, { ctx: { sql, forceTierSnapshot: !!opts.forceTierSnapshot } }));
}
// Razorpay client for refund status checks (only when keys are set).
function razorpayClient() {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) return null;
  const Razorpay = require('razorpay');
  return new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
}


// ---- Reviews, prompts, compliance and tiers (the former daily sweep) ----
// opts.publishOnly: publish what is due (both sides in, or window closed)
// and deliver host reviews, then stop — run every 15 minutes. The full run
// (prompts, compliance, standing, corrections) is the daily job.
async function runReviewSweep(sql, opts = {}) {
  const reply = (status, body) => ({ status, body });
  try {
    // Both sides in — release the pair together.
    const pairs = await sql`
      UPDATE listing_reviews lr SET published_at = now()
      FROM guest_reviews gr
      WHERE gr.order_id = lr.order_id
        AND lr.published_at IS NULL AND lr.admin_reverted_at IS NULL
        AND gr.admin_reverted_at IS NULL
      RETURNING lr.id
    `;
    const pairsBack = await sql`
      UPDATE guest_reviews gr SET published_at = now()
      FROM listing_reviews lr
      WHERE lr.order_id = gr.order_id
        AND gr.published_at IS NULL AND gr.admin_reverted_at IS NULL
        AND lr.admin_reverted_at IS NULL
      RETURNING gr.id, gr.order_id, gr.comment, gr.rating,
                gr.cleanliness, gr.communication, gr.respectful, gr.rules
    `;
    // Window closed — publish whatever is there, unmatched. Anchored to
    // the stay's departure, never to when the review was written.
    const lapsedListing = await sql`
      UPDATE listing_reviews lr SET published_at = now()
      FROM orders o JOIN listings l ON l.id = o.listing_id
      WHERE o.id = lr.order_id
        AND lr.published_at IS NULL AND lr.admin_reverted_at IS NULL
        AND o.departure <= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date - ${REVIEW_WINDOW_DAYS}::int
      RETURNING lr.id
    `;
    const lapsedGuest = await sql`
      UPDATE guest_reviews gr SET published_at = now()
      FROM orders o JOIN listings l ON l.id = o.listing_id
      WHERE o.id = gr.order_id
        AND gr.published_at IS NULL AND gr.admin_reverted_at IS NULL
        AND o.departure <= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date - ${REVIEW_WINDOW_DAYS}::int
      RETURNING gr.id, gr.order_id, gr.comment, gr.rating,
                gr.cleanliness, gr.communication, gr.respectful, gr.rules
    `;

    // ---- The host's review of the guest, delivered to the guest ----
    // Posted into the booking thread at the moment it becomes public,
    // and only then: while it is held, neither side may read the
    // other's. Publication sets published_at once, so each review is
    // delivered exactly once.
    for (const gr of [...pairsBack, ...lapsedGuest]) {
      try {
        await postHostReviewToThread(sql, gr);
      } catch (err) {
        console.error('could not deliver host review for order', gr.order_id, err);
      }
    }

    if (opts.publishOnly) {
      return reply(200, { publishedPaired: pairs.length + pairsBack.length, publishedLapsed: lapsedListing.length + lapsedGuest.length });
    }
    // Prompt yesterday's checkouts. review_prompt_sent_at is what stops
    // this messaging the same guest every morning until they review.
    const toPrompt = await sql`
      SELECT o.id, o.guest_id, o.guest_email, o.listing_id, o.suite_name, l.host_id
      FROM orders o JOIN listings l ON l.id = o.listing_id
      WHERE o.status = 'paid'
        -- Checked out on the property's calendar, same as the window.
        AND o.departure < (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date
        AND o.departure >= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date - 3
        AND o.review_prompt_sent_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM listing_reviews r WHERE r.order_id = o.id)
      LIMIT 200
    `;
    // Three ways, because one is easy to miss: an email, a message in
    // the booking thread, and the bar on the site (that one is counted
    // live from the session, not here). review_prompt_sent_at is what
    // stops any of it repeating every morning.
    let promptedCount = 0;
    for (const o of toPrompt) {
      try {
        const sent = await sendReviewPromptEmail(o);
        try {
          await postReviewInviteToThread(sql, o);
        } catch (err) {
          // The email may well have gone; do not lose it over this.
          console.error('could not post review invite for order', o.id, err);
        }
        // Marked either way: an address that bounces must not be retried
        // every morning for the rest of the window.
        await sql`UPDATE orders SET review_prompt_sent_at = now() WHERE id = ${o.id}`;
        if (sent) promptedCount++;
      } catch (err) {
        // One bad order must not stop the sweep for every other guest.
        console.error('review prompt failed for order', o.id, err);
      }
    }

    // ---- Standing snapshot ----
    // Runs after publication, so today's newly-visible reviews are
    // already counted. Records a row only where standing actually
    // changed; see _tier-history.js for why.
    //
    // The cutoffs are snapshotted with every property row. Without that
    // a historical score is uninterpretable: "4.93" means nothing unless
    // you also know the top-5% bar was 4.92 that day.
    // Standing is recomputed only on a REVIEW DAY — 1 Jan, 1 Apr, 1 Jul,
    // 1 Oct — assessing the quarter just ended, and holds unchanged
    // between them. Everything above (publishing reviews, prompting
    // guests) still runs daily; only the badges are frozen.
    //
    // ?forceTierSnapshot=1 recomputes off-cycle, for testing and for the
    // first run after deploy, when tier_current is empty and waiting for
    // the next quarter would mean no badges anywhere for months.
    // Compliance deadlines are enforced here rather than on a cron of
    // their own: Vercel's Hobby plan allows two cron jobs and both are
    // taken. A listing 15 days past its flag is deactivated the next
    // morning without anyone pressing anything. Never fatal — a failure
    // here must not stop reviews being published.
    // Scan first, then enforce. Scanning daily is what makes this
    // automatic: a listing that stops meeting a requirement is found
    // the next morning and its host told, without an admin running
    // anything. Enforcing afterwards means a listing flagged 15 days
    // ago comes down in the same pass.
    let compliance = null;
    let complianceScan = null;
    try {
      complianceScan = await runAllComplianceScans(sql);
      // Flag only (owner, 25 Nov 2026): overdue listings are listed for a
      // super admin to decide; nothing is blocked here any more.
      compliance = await require('./_compliance').overdueComplianceFlags(sql);
    } catch (err) {
      console.error('compliance run failed (non-fatal):', err);
    }

    const forceSnapshot = !!opts.forceTierSnapshot;
    const summary = {
      publishedPaired: pairs.length + pairsBack.length,
      publishedLapsed: lapsedListing.length + lapsedGuest.length,
      prompted: promptedCount,
      complianceFlagged: complianceScan ? complianceScan.reduce((a, r) => a + (r.flagged || 0), 0) : null,
      complianceOverdue: compliance ? compliance.overdue : null,   // waiting for a super admin (flag only)
      nextReview: nextReviewDate(new Date(), 'quarterly')
    };

    // Full review: every subject, as of right now.
    if (isReviewDay(new Date(), 'quarterly') || forceSnapshot) {
      const startedAt = new Date().toISOString();
      let changes;
      try {
        // The one-rung decay cap is measured against the standing held
        // going INTO this quarter's review. If a review already ran this
        // quarter (the quarterly run, then "recompute all badges", or two
        // clicks), tier_current already holds that review's result, and
        // capping against it again would take a second rung. So a repeat
        // reads the standing from before the quarter began instead, and
        // gives the same result as the first run.
        const prev = await standingGoingInto(sql, startedAt);
        changes = await runTierSnapshot({ asOf: startedAt, prev, hosts: null, guests: null, listings: true });
        await markSnapshotRun(sql, startedAt);
        // A full review covers every pending admin correction too.
        await clearTierRecomputes(sql, startedAt);
      } catch (err) {
        console.error('tier snapshot failed (non-fatal):', err);
        changes = { error: true };
      }
      return reply(200, { ...summary, tierChanges: changes });
    }

    // ---- Admin corrections (within 48 hours) ----
    // Between review days badges stay frozen, EXCEPT where an admin has
    // reverted a review. Those subjects get the last quarterly review
    // re-run for them alone, as of the moment it ran, with the reverted
    // review now excluded. See _tier-history.js.
    const queue = await pendingTierRecomputes(sql);
    if (!queue.length) {
      return reply(200, { ...summary, tierSnapshot: 'skipped — not a review day' });
    }
    const takenUpTo = queue.reduce((m, e) => (e.at && e.at > m ? e.at : m), '');
    const lastRun = await lastSnapshotRun(sql);
    if (!lastRun) {
      // No review has ever run, so no badge exists to correct. The first
      // full review will already leave the reverted review out.
      await clearTierRecomputes(sql, takenUpTo);
      return reply(200, { ...summary, corrections: 'none needed — no review has run yet' });
    }
    try {
      const ids = (type) => [...new Set(queue.filter(e => e.type === type && e.id != null).map(e => Number(e.id)))];
      // Standing going into the review being corrected — from before its
      // quarter began, so a review re-run later in that quarter is not
      // counted as an extra rung.
      const periodStart = reviewPeriodStart(new Date(lastRun), 'quarterly');
      const prev = {
        host: await standingBefore(sql, 'host', periodStart),
        guest: await standingBefore(sql, 'guest', periodStart)
      };
      const changes = await runTierSnapshot({
        asOf: lastRun, prev,
        hosts: ids('host'), guests: ids('guest'),
        listings: queue.some(e => e.type === 'listing')
      });
      await clearTierRecomputes(sql, takenUpTo);
      return reply(200, { ...summary, corrections: { requests: queue.length, asOf: lastRun, changes } });
    } catch (err) {
      // Queue left in place, so tomorrow's sweep retries.
      console.error('tier correction failed (will retry tomorrow):', err);
      return reply(200, { ...summary, corrections: 'failed — will retry at the next sweep' });
    }
  } catch (err) {
    console.error('reviewSweep error:', err);
    return reply(500, { error: 'Review sweep failed.' });
  }
}

module.exports = async (req, res) => {
  // CORS first, before ANY branch can return. The review sweep below used
  // to run ahead of these headers, so the admin tool's Batch Jobs button
  // (a browser request carrying an Authorization header) failed twice
  // over: the preflight never allowed Authorization, and the sweep's own
  // response had no Allow-Origin. Vercel's cron is server-to-server and
  // never noticed, which is why the nightly run kept working.
  const allowedOrigin = 'https://aerva.in';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // ---- What the site is dressed for (aerva-occasions.js) ----
  // GET ?occasions=1 — public, and deliberately tiny: only what Admin →
  // Occasions has CHANGED. The dates themselves live in the file the
  // browser has already loaded, so an untouched festival sends nothing.
  // index.html caches this and the theme reads it on the next load, which
  // is how a corrected Eid date reaches the site without a deploy.
  if (req.method === 'GET' && req.query.occasions === '1') {
    try {
      let rows = [];
      // SELECT *: the effect columns (2026-11-23-02) may not be there yet,
      // and naming them would lose the date corrections too.
      try { rows = await sql`SELECT * FROM occasion_overrides`; }
      catch (e) { rows = []; }          // table not there yet: the file's dates stand
      const out = {};
      for (const r of rows) {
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
      res.setHeader('Cache-Control', 'public, max-age=900');
      return res.status(200).json(out);
    } catch (err) {
      console.error('public occasions failed:', err && err.message);
      return res.status(200).json({});   // a theme must never break the page
    }
  }

  // ---- "Did you know?" on the main page (_travel-facts.js) ----
  // GET ?travelFacts=1 — public: the built-in facts with Admin's edits.
  if (req.method === 'GET' && req.query.travelFacts === '1') {
    try {
      const wk = await require('./_travel-facts').weekList(sql);
      res.setHeader('Cache-Control', 'public, max-age=900');
      return res.status(200).json({ facts: wk.facts, week: wk.week });
    } catch (err) {
      console.error('travel facts failed:', err && err.message);
      return res.status(200).json({ facts: [] });   // a side section must never break the page
    }
  }

  // ---- Pages for search engines (_seo.js) ----
  // GET ?seo=stay&slug=… · ?seo=city&city=… · ?seo=sitemap — reached through
  // the clean addresses in vercel.json (/stays/…, /stays-in/…, /sitemap.xml).
  // Built from this endpoint's own public listing answer, asked in-process,
  // so they show exactly what the site shows.
  if (req.method === 'GET' && typeof req.query.seo === 'string') {
    const seo = require('./_seo');
    const self = module.exports;
    const ask = (query) => new Promise((resolve) => {
      const r = { code: 200, setHeader() {}, status(c) { this.code = c; return this; },
        json(b) { resolve(this.code === 200 ? b : null); return this; }, end() { resolve(null); return this; }, send() { resolve(null); return this; } };
      Promise.resolve(self({ method: 'GET', query, headers: {} }, r)).catch(() => resolve(null));
    });
    const send = (code, type, body, cacheSeconds) => {
      res.setHeader('Content-Type', type);
      res.setHeader('Cache-Control', `public, max-age=0, s-maxage=${cacheSeconds}, stale-while-revalidate=86400`);
      if (!IS_PROD_ENV) res.setHeader('X-Robots-Tag', 'noindex, nofollow'); // UAT and previews never in search
      return res.status(code).send(body);
    };
    try {
      const data = await ask({});
      const { cleanCity } = require('./_city-names');
      const listings = (data && Array.isArray(data.listings) ? data.listings : []).filter(l => (l.listing_type || 'stay') !== 'experience')
        .map(l => ({ ...l, city: cleanCity(l.city, l.latitude, l.longitude) })) // one page per place, even before the clean-up update
        // All-in prices (owner, 8 Dec 2026): search pages show what the site
        // shows, the host's price with Aerva's guest fee in it.
        .map(l => (Number(l.nightly_rate) > 0 && Number(l.guest_fee_rate) > 0 ? { ...l, host_nightly_rate: l.nightly_rate, nightly_rate: Math.round(Number(l.nightly_rate) * (1 + Number(l.guest_fee_rate) / 100)) } : l));
      const slugs = seo.slugMap(listings);
      const more = require('./_seo-pages');
      if (req.query.seo === 'sitemap') return send(200, 'application/xml; charset=utf-8', seo.sitemap(listings, slugs, more.sitemapUrls(listings)), 3600);
      // More pages (owner, 24 Nov 2026): weekend getaways, long weekends, travel facts.
      if (req.query.seo === 'getaways') return send(200, 'text/html; charset=utf-8', more.getawaysIndex(listings), 900);
      if (req.query.seo === 'getaway') {
        const html = more.getawaysPage(seo.slugify(req.query.city), listings, slugs);
        return html ? send(200, 'text/html; charset=utf-8', html, 900) : send(404, 'text/html; charset=utf-8', seo.notFoundPage('No getaways from here yet'), 300);
      }
      if (req.query.seo === 'weekends') {
        let rows = []; try { rows = await sql`SELECT * FROM occasion_overrides`; } catch (e) { rows = []; }
        const over = {};
        rows.forEach(r => { const o = {}; if (r.dates && Object.keys(r.dates).length) o.dates = r.dates; if (r.off) o.off = true; over[r.id] = o; });
        return send(200, 'text/html; charset=utf-8', more.longWeekendsPage(over, listings), 3600);
      }
      if (req.query.seo === 'facts') {
        const TF = require('./_travel-facts');
        let facts = []; try { facts = TF.merge(await TF.readRows(sql)); } catch (e) { facts = TF.merge([]); }
        return send(200, 'text/html; charset=utf-8', more.factsPage(facts, listings), 3600);
      }
      if (req.query.seo === 'about') {
        // Real guest reviews from the most-reviewed homes (the same public answer the home pages use).
        const top = listings.filter(l => Number(l.review_count) > 0).sort((a, b) => Number(b.review_count) - Number(a.review_count)).slice(0, 6);
        const reviews = await Promise.all(top.map(async l => ({ listing: l, reviews: ((await ask({ reviewsFor: String(l.id), limit: '3' })) || {}).reviews || [] })));
        let fees = null;
        try { const R = require('./_rates'); fees = { host: await R.rateAt(sql, 'host', '*'), guest: await R.rateAt(sql, 'guest', '*') }; } catch (e) { fees = null; }
        return send(200, 'text/html; charset=utf-8', more.aboutPage(listings, slugs, reviews, fees), 1800);
      }
      if (req.query.seo === 'stay') {
        const slug = String(req.query.slug || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 120);
        let l = slugs.map.get(slug);
        // An old or hand-typed address ending in the listing number still finds it.
        if (!l) { const m = slug.match(/(?:^|-)(\d+)$/); if (m) l = listings.find(x => x.id === Number(m[1])); }
        if (!l) return send(404, 'text/html; charset=utf-8', seo.notFoundPage('This home is not on Aerva right now'), 300);
        const canonicalSlug = slugs.byId.get(l.id);
        if (canonicalSlug !== slug) { res.setHeader('Location', '/stays/' + canonicalSlug); return res.status(301).end(); }
        const reviews = await ask({ reviewsFor: String(l.id), limit: '6' });
        return send(200, 'text/html; charset=utf-8', seo.stayPage(l, reviews, { slug: canonicalSlug, cityHasPage: !!l.city }), 900);
      }
      if (req.query.seo === 'cities') return send(200, 'text/html; charset=utf-8', seo.citiesPage(listings, slugs), 900);
      if (req.query.seo === 'city') {
        const want = seo.slugify(req.query.city);
        const info = seo.citySummary(listings).find(c => c.slug === want);
        if (!info) return send(404, 'text/html; charset=utf-8', seo.notFoundPage('No Aerva homes here yet'), 300);
        return send(200, 'text/html; charset=utf-8', seo.cityPage(info, listings, slugs), 900);
      }
      return res.status(404).json({ error: 'Unknown page.' });
    } catch (err) {
      console.error('seo page failed:', err);
      return res.status(500).send('Something went wrong. Please try again.');
    }
  }

  // ---- Gift and group booking links, before sign-in ----
  // GET ?giftPreview=<token>  → the gift (stay, who sent it, message; no price, no address)
  // GET ?groupPreview=<token> → the stay and the per-place amount (no names)
  if (req.method === 'GET' && (req.query.giftPreview || req.query.groupPreview)) {
    try {
      const out = req.query.giftPreview
        ? await require('./_gifts').publicView(sql, String(req.query.giftPreview).slice(0, 100))
        : await require('./_group-bookings').publicPreview(sql, String(req.query.groupPreview).slice(0, 64));
      if (out.error) return res.status(out.status || 400).json({ error: out.error });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(out);
    } catch (err) {
      console.error('gift/group preview failed:', err);
      return res.status(500).json({ error: 'Could not load this right now. Please try again.' });
    }
  }

  // ---- The scheduler (see JOBS above and _scheduler.js) ----
  // GET ?runSchedules=1 (cron secret): ONE external pinger every 5 minutes
  // (cron-job.org) runs every job that is due. ?releaseCoupons=1 kept for
  // an older pinger address.
  if (req.method === 'GET' && (req.query.releaseCoupons === '1' || req.query.runSchedules === '1')) {
    if (!isCronAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
    if (await jobsPausedSafe()) return res.status(200).json({ paused: true, ran: [], failed: [] });
    return res.status(200).json(await runJobs(sql, { budgetMs: 8000 }));
  }
  // GET ?jobsPause=status|stop|resume (admin): Admin → Batch Jobs → Stop all
  // jobs / Resume. Resume also runs whatever fell due while stopped.
  if (req.method === 'GET' && typeof req.query.jobsPause === 'string') {
    if (!(await isAdminAuthorized(req))) return res.status(401).json({ error: 'Unauthorized' });
    const what = req.query.jobsPause;
    try {
      if (what === 'status') return res.status(200).json(await jobsPauseState({ fresh: true }));
      if (what !== 'stop' && what !== 'resume') return res.status(400).json({ error: 'Choose stop or resume.' });
      if (!cronOrgKey() || !cronOrgJobIds().length) {
        return res.status(412).json({ error: 'Add CRONJOB_ORG_API_KEY and CRONJOB_ORG_JOB_IDS in Vercel (Settings → Environment Variables), redeploy, then try again.' });
      }
      const state = await setJobsPaused(what === 'stop');
      await logAudit(sql, { action: what === 'stop' ? 'jobs_stopped' : 'jobs_resumed', success: true, actorType: 'admin', actorIdentifier: 'admin',
        targetType: 'jobs', targetId: null, metadata: { jobs: state.jobs } }).catch(() => {});
      const caughtUp = what === 'resume' ? await runJobs(sql, { budgetMs: 15000 }) : null;
      return res.status(200).json({ ...state, caughtUp });
    } catch (err) {
      if (err.isUserFacing) return res.status(err.status || 400).json({ error: err.message });
      return res.status(502).json({ error: 'Could not reach cron-job.org right now. Nothing was changed.' });
    }
  }
  // GET ?jobRuns=1[&job=<name>] (admin): recent runs that affected people,
  // failed, or were run by hand — with who was affected and how.
  if (req.method === 'GET' && req.query.jobRuns === '1') {
    if (!(await isAdminAuthorized(req))) return res.status(401).json({ error: 'Unauthorized' });
    const job = typeof req.query.job === 'string' && JOBS.some(j => j.name === req.query.job) ? req.query.job : null;
    return res.status(200).json({ runs: await jobRuns(sql, { job, limit: req.query.limit, withPeople: req.query.withPeople === '1' }) });
  }
  // GET ?transactions=1 (admin): every rupee in and out, newest first, with
  // the Razorpay id each row would be found under (_money-ledger.js).
  // &from, &to (dates), &before (page back in time), &direction=in|out,
  // &state=waiting|moving|failed|done (where the money has got to — a payout
  // still due, a refund on its way, one the bank refused, or settled),
  // &q (email, name, booking code, listing, any Razorpay id), &limit.
  // GET ?refundFlagClear=<rfnd id> (admin): "Refunded by hand — booking
  // still stands" has been dealt with; it leaves the top of Transactions.
  if (req.method === 'GET' && typeof req.query.refundFlagClear === 'string') {
    if (!(await isAdminAuthorized(req, 'money'))) return res.status(401).json({ error: 'Unauthorized' });
    let by = 'admin';
    try { const pl = verifyToken(String(req.headers['authorization'] || '').slice(7)); if (pl && pl.email) by = pl.email; } catch (e) { /* admin secret */ }
    try { return res.status(200).json(await require('./_refund-guard').clearFlag(sql, { refundId: req.query.refundFlagClear, by })); }
    catch (err) { if (err.isUserFacing) return res.status(err.status || 400).json({ error: err.message }); throw err; }
  }
  if (req.method === 'GET' && req.query.transactions === '1') {
    if (!(await isAdminAuthorized(req, 'money'))) return res.status(401).json({ error: 'Unauthorized' });
    const day = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
    const to = day(req.query.to);
    return res.status(200).json(await require('./_money-ledger').ledger(sql, {
      from: day(req.query.from),
      // 'to' is the last day the owner wants included, so look at the day after.
      to: to ? new Date(Date.parse(to + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10) : null,
      before: typeof req.query.before === 'string' ? req.query.before : null,
      state: typeof req.query.state === 'string' ? req.query.state : null,
      direction: req.query.direction,
      q: req.query.q,
      limit: req.query.limit
    }));
  }
  // GET ?jobStatus=1 (admin): every job, its schedule and how its last run went.
  // GET ?runJob=<name> (admin): run one job now (for when something went wrong).
  if (req.method === 'GET' && (req.query.jobStatus === '1' || req.query.runJob)) {
    if (!(await isAdminAuthorized(req))) return res.status(401).json({ error: 'Unauthorized' });
    if (req.query.runJob) {
      if (!JOBS.some(j => j.name === req.query.runJob)) return res.status(404).json({ error: 'No such job.' });
      const out = await runJobs(sql, { only: String(req.query.runJob), force: true, budgetMs: 20000 });
      if (!out.ran.length && !out.failed.length) return res.status(409).json({ error: 'This job is running right now. Try again in a few minutes.' });
      return res.status(out.failed.length ? 502 : 200).json(out);
    }
    return res.status(200).json({ jobs: await jobStatus(sql, JOBS) });
  }
  // Public page loads never run scheduled jobs: a guest's request must not
  // wait on payouts or refunds. The 5-minute pinger (?runSchedules=1) runs
  // everything, coupon release included (due 15 minutes after a
  // cancellation, so released within 15–20 minutes), and the daily Vercel
  // cron (?reviewSweep=1) is the backstop if the pinger stops.

  // ---- Unsubscribe from offers emails: ?unsubscribeOffers=<signed token> ----
  // GET from the link in the email, or POST (one-click unsubscribe in Gmail etc.).
  if ((req.method === 'GET' || req.method === 'POST') && typeof req.query.unsubscribeOffers === 'string') {
    const offers = require('./_offers-email');
    const id = offers.readUnsubscribeToken(req.query.unsubscribeOffers);
    let done = false;
    if (id) { try { done = await offers.optOut(sql, id); } catch (e) { console.error('unsubscribe failed:', e.message); } }
    if (done) await logAudit(sql, { action: 'offers_email_unsubscribed', success: true, actorType: 'guest', actorIdentifier: String(id), targetType: 'guest', targetId: id });
    if (req.method === 'POST') return res.status(done ? 200 : 400).json({ ok: done });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(done ? 200 : 400).send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Aerva</title></head>
      <body style="font-family:Georgia,serif; background:#f6f1ea; color:#1c1a17; display:flex; min-height:100vh; align-items:center; justify-content:center; margin:0; padding:16px;">
      <div style="max-width:420px; text-align:center;"><h1 style="font-weight:500;">${done ? 'You are unsubscribed' : 'This link has expired'}</h1>
      <p style="font-family:sans-serif; line-height:1.6;">${done ? 'You will not get offers from Aerva by email any more. Emails about your bookings still come. You can switch offers back on in Account Settings → Privacy.' : 'Switch off “Offers from Aerva by email” in Account Settings → Privacy instead.'}</p>
      <p><a href="https://aerva.in" style="color:#8a6c39;">Go to Aerva</a></p></div></body></html>`);
  }

  // ---- Calendar export: GET ?ical=<secret token> ----
  // A listing's (or resort room's) calendar for Airbnb, Agoda, Booking.com,
  // Vrbo…: dates booked on Aerva and dates the host blocked. Dates imported
  // FROM those platforms are left out, so calendars never echo each other.
  // The token is the only key: unknown or replaced tokens get 404.
  if (req.method === 'GET' && typeof req.query.ical === 'string') {
    try {
      const token = req.query.ical.trim();
      if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return res.status(404).send('Not found');
      let listing = (await sql`SELECT id, property_name, property_type FROM listings WHERE ical_token = ${token} AND status = 'approved'`)[0] || null;
      let room = null;
      if (!listing) {
        room = (await sql`SELECT r.id, r.room_name, r.listing_id, l.property_name FROM listing_rooms r JOIN listings l ON l.id = r.listing_id
                          WHERE r.ical_token = ${token} AND l.status = 'approved'`)[0] || null;
        if (!room) return res.status(404).send('Not found');
      }
      const listingId = listing ? listing.id : room.listing_id;
      const roomId = room ? room.id : null;
      // A Resort's whole-property feed carries only what closes the WHOLE
      // resort (blocks and bookings with no room). Each room has its own
      // feed; putting every room's bookings here would close the entire
      // resort on other sites whenever one room is booked. A room's feed
      // carries its own dates plus whole-resort blocks.
      const wholeResortOnly = !!(listing && listing.property_type === 'Resort');
      const orders = await sql`
        SELECT id, arrival::text AS a, departure::text AS d FROM orders
        WHERE listing_id = ${listingId} AND status = 'paid' AND COALESCE(order_type, 'stay') = 'stay'
          AND departure >= CURRENT_DATE - 1
          AND (${roomId}::int IS NULL OR room_id = ${roomId})
          AND (${wholeResortOnly} = false OR room_id IS NULL)
      `;
      const blocks = await sql`
        SELECT id, start_date::text AS s, end_date::text AS e FROM listing_blocked_dates
        WHERE listing_id = ${listingId} AND source_feed_id IS NULL AND end_date >= CURRENT_DATE - 1
          AND (room_id IS NULL OR (${wholeResortOnly} = false AND (${roomId}::int IS NULL OR room_id = ${roomId})))
      `;
      const ranges = [
        ...orders.map(o => ({ uid: `order-${o.id}`, start: o.a, end: o.d, summary: 'Booked on Aerva' })),
        ...blocks.map(b => ({ uid: `block-${b.id}`, start: b.s, end: b.e, summary: 'Not available' }))
      ].filter(r => r.start && r.end && r.end > r.start);
      const name = 'Aerva — ' + (listing ? listing.property_name : `${room.property_name} · ${room.room_name}`);
      res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).send(buildIcs(name, ranges));
    } catch (err) {
      console.error('ical export failed:', err);
      return res.status(500).send('Calendar unavailable');
    }
  }

  // ---- Daily cron: run every due job (backstop for the pinger) ----
  // GET ?reviewSweep=1 — once a day from vercel.json, and the admin's
  // "Run all due jobs now" button. It runs whatever is due in JOBS above,
  // in priority order (payments and payouts included), not only reviews.
  //
  // This is the daily Vercel cron (a backstop). Publishing itself runs
  // every 15 minutes from the 5-minute pinger (the review_publish job), so
  // a pair of reviews goes live within about 15 minutes of the second one.
  //
  // Cron-only. Without this, anyone who found the URL could run the full
  // tier recompute on demand — and with ?forceTierSnapshot=1, re-rate
  // every host, guest and listing on any day of the quarter, not just a
  // review day. To run it by hand (first deploy, testing):
  //   curl -H "Authorization: Bearer $CRON_SECRET" \
  //     "https://aerva-in.vercel.app/api/get-listings?reviewSweep=1&forceTierSnapshot=1"
  if (req.method === 'GET' && req.query.reviewSweep === '1') {
    if (!isCronAuthorized(req) && !(await isAdminAuthorized(req))) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    // The daily Vercel cron (a backstop for the 5-minute pinger): runs
    // whatever is DUE, so daily jobs already run today are not repeated.
    // ?forceTierSnapshot=1 (admin/testing) forces the daily jobs.
    // Jobs stopped (Batch Jobs → Stop all jobs): the cron skips before the
    // database is touched. The admin's own button still runs.
    if (isCronAuthorized(req) && await jobsPausedSafe()) return res.status(200).json({ paused: true, ran: [], failed: [] });
    const forceTier = req.query.forceTierSnapshot === '1';
    const out = await runJobs(sql, { forceDaily: forceTier, budgetMs: 25000, forceTierSnapshot: forceTier });
    return res.status(200).json(out);
  }


  // ---- What guests do (Admin → Guest behaviour, _behaviour.js) ----
  // POST ?track=1 { sid, events: [{ kind, listingId, city, data }] } — from
  // the page, in small batches. Anonymous by default; the account id is
  // added only when the page is signed in. Never blocks anything: any
  // problem answers 204 and the events are dropped.
  if (req.method === 'POST' && req.query.track === '1') {
    try {
      const b = req.body || {};
      const sid = String(b.sid || '').replace(/[^a-z0-9]/gi, '').slice(0, 40);
      const evs = Array.isArray(b.events) ? b.events.slice(0, 40) : [];
      const KINDS = ['visit', 'search', 'view', 'compare', 'wishlist', 'map', 'checkout', 'paid', 'filter', 'photos', 'dates', 'share'];
      if (sid.length >= 8 && evs.length) {
        let gid = null;
        try { const auth = String(req.headers['authorization'] || ''); const p = auth.startsWith('Bearer ') ? verifyToken(auth.slice(7)) : null; if (p && p.action === 'guest-session') gid = Number(p.listingId) || null; } catch (e) { gid = null; }
        const clean = (v, n) => v == null ? null : String(v).slice(0, n);
        for (const e of evs) {
          if (!e || !KINDS.includes(e.kind)) continue;
          let data = e.data && typeof e.data === 'object' ? e.data : null;
          if (data) { const j = JSON.stringify(data); data = j.length > 1500 ? null : JSON.parse(j); }
          await sql`INSERT INTO site_events (sid, guest_id, kind, listing_id, city, data)
                    VALUES (${sid}, ${gid}, ${e.kind}, ${Number(e.listingId) || null}, ${clean(e.city, 80)}, ${data ? JSON.stringify(data) : null}::jsonb)`;
        }
      }
    } catch (err) { /* behaviour is best effort */ }
    return res.status(204).end();
  }

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  try {
    // ---- Visit counter ----
    // GET ?trackVisit=1 — one per browser per day (the page decides that;
    // see index.html), counted into a per-day tally in site_settings
    // rather than a row per visit: the admin wants "how many people came
    // today", not a log of everyone who scrolled past.
    //
    // Sixty days are kept. Nothing about who: no ip, no account, no
    // fingerprint — a count only.
    if (req.query.trackVisit === '1') {
      try {
        const today = new Date().toISOString().slice(0, 10);
        await sql`
          INSERT INTO site_settings (key, value, updated_at)
          VALUES ('visit_counts', jsonb_build_object(${today}::text, 1), now())
          ON CONFLICT (key) DO UPDATE SET
            value = (
              SELECT COALESCE(jsonb_object_agg(k, v), '{}'::jsonb)
              FROM (
                SELECT k, CASE WHEN k = ${today} THEN v + 1 ELSE v END AS v
                FROM jsonb_each_text(COALESCE(site_settings.value, '{}'::jsonb)) AS t(k, raw)
                CROSS JOIN LATERAL (SELECT COALESCE(raw::int, 0) AS v) n
                WHERE k > to_char(now() - interval '60 days', 'YYYY-MM-DD')
              ) kept
            ) || jsonb_build_object(${today}::text,
                  COALESCE((site_settings.value->>${today})::int, 0) + 1),
            updated_at = now()
        `;
      } catch (err) {
        // A counter must never be why a page fails to load.
        console.error('visit tracking failed (non-fatal):', err);
      }
      return res.status(200).json({ ok: true });
    }

    // ---- Public numbers for the site ----
    // GET ?publicStats=1 — what a visitor may see: how many stays have
    // actually happened, and how many guests arrived this month. Counts
    // only completed, paid bookings, so it can never flatter the platform
    // with bookings that were cancelled or never paid for.
    // ---- A host's public profile ----
    // GET ?hostProfile=<listingId>
    // Opened from "Hosted by" on a listing, by anyone browsing. Looked up
    // through a LIVE listing rather than a host id, so it cannot be used to
    // walk through every account on Aerva.
    //
    // Only the host side of the person, and only what they chose to share:
    // name, photo, year joined, work, hobbies, their answers, the cities
    // they host in, and published reviews of their properties. Never an
    // email, phone, address, where they have stayed as a guest, or what
    // other hosts wrote about them as a guest — those stay behind a
    // shared booking, as before.
    if (req.query.hostProfile !== undefined) {
      // Signed-in users only (guest session token).
      const auth = String(req.headers['authorization'] || '');
      const who = auth.startsWith('Bearer ') ? verifyToken(auth.slice(7)) : null;
      if (!who || who.action !== 'guest-session') return res.status(401).json({ error: 'Please log in to view host profiles.' });
      if (await isSessionRevoked(sql, who)) return res.status(401).json({ error: 'Please log in again.' });
      const listingId = Number(req.query.hostProfile);
      if (!Number.isInteger(listingId) || listingId <= 0) return res.status(400).json({ error: 'Which listing?' });
      try {
        // The host's account can be linked either way round (guests.host_id,
        // or the older hosts.guest_id), and some hosts have no account row
        // at all yet. None of that should break the page: the profile falls
        // back to the host record and the listing's own host name, and
        // simply shows less.
        const rows = await sql`
          SELECT l.host_id, l.host_name AS listing_host_name,
                 h.name AS host_record_name, h.created_at AS host_created_at,
                 to_jsonb(h)->>'alias' AS host_alias, to_jsonb(h)->>'use_alias' AS host_use_alias,
                 g.id AS account_id, g.name AS account_name, g.profile_photo_url, g.created_at AS account_created_at,
                 g.profile_work, g.profile_hobbies, g.profile_about
          FROM listings l
          LEFT JOIN hosts h ON h.id = l.host_id
          LEFT JOIN LATERAL (
            SELECT * FROM guests gg
            WHERE (l.host_id IS NOT NULL AND gg.host_id = l.host_id)
               OR (h.guest_id IS NOT NULL AND gg.id = h.guest_id)
            ORDER BY (gg.host_id = l.host_id) DESC NULLS LAST, gg.id
            LIMIT 1
          ) g ON true
          WHERE l.id = ${listingId} AND l.status = 'approved'
        `;
        const a = rows[0];
        if (!a) return res.status(404).json({ error: 'This host profile is not available.' });
        // Only once the booking is made (owner, 24 Nov 2026): a guest with a
        // confirmed booking with this host, or the host themselves.
        {
          const gid = Number(who.listingId) || 0;   // a guest session carries the guest id here
          let allowed = false;
          try {
            const ok = await sql`
              SELECT 1 FROM guests g WHERE g.id = ${gid} AND (
                g.host_id = ${a.host_id}
                OR EXISTS (SELECT 1 FROM orders o JOIN listings l ON l.id = o.listing_id
                           WHERE o.guest_id = g.id AND o.status = 'paid' AND l.host_id = ${a.host_id}))`;
            allowed = ok.length > 0 || (a.account_id && Number(a.account_id) === gid);
          } catch (e) { allowed = false; }
          var hpBooked = allowed;   // before a booking: name, rating and reviews only
        }
        // Reviews come in pages, the same steps as a listing's own reviews:
        // 5 first, then 15, 20, and 100 at a time (the page asks for each
        // batch; capped here at 100 per request). The rating covers ALL of
        // the host's published stay reviews, not only the page shown.
        const offset = Math.max(0, Math.min(10000, Math.floor(Number(req.query.offset)) || 0));
        const askedLimit = Math.floor(Number(req.query.limit));
        const PAGE = Number.isFinite(askedLimit) && askedLimit >= 1 ? Math.min(100, askedLimit) : 5;
        const reviewPage = a.host_id ? await sql`
          SELECT r.published_at, r.comment, r.hygiene, r.communication, r.services, r.value_rating, r.location,
                 l.property_name, COALESCE(to_jsonb(r)->'photos', '[]'::jsonb) AS photos
          FROM listing_reviews r JOIN listings l ON l.id = r.listing_id
          WHERE l.host_id = ${a.host_id} AND l.status = 'approved'
            AND COALESCE(l.listing_type, 'stay') = 'stay'
            AND r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL AND r.hygiene IS NOT NULL
          ORDER BY r.published_at DESC, r.id DESC
          OFFSET ${offset} LIMIT ${PAGE + 1}
        ` : [];
        const n = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : 0; };
        const pageReviews = reviewPage.slice(0, PAGE).map(r => ({
          month: r.published_at ? new Date(r.published_at).toISOString().slice(0, 7) : null,
          property: r.property_name,
          score: reviewScore({ hygiene: n(r.hygiene), communication: n(r.communication), services: n(r.services), value: n(r.value_rating), location: n(r.location) }, REVIEW_FACTORS),
          comment: String(r.comment || ''),
          photos: reviewPhotosOut(r.photos)
        }));
        const hasMoreReviews = reviewPage.length > PAGE;
        // Asked for a further page only: send just that.
        if (req.query.reviewsOnly === '1') {
          return res.status(200).json({ reviews: pageReviews, hasMoreReviews });
        }
        let rating = null;
        if (a.host_id) {
          const agg = await sql`
            SELECT COUNT(*)::int AS n, AVG(r.hygiene) AS hygiene, AVG(r.communication) AS communication,
                   AVG(r.services) AS services, AVG(r.value_rating) AS value, AVG(r.location) AS location
            FROM listing_reviews r JOIN listings l ON l.id = r.listing_id
            WHERE l.host_id = ${a.host_id} AND l.status = 'approved'
              AND COALESCE(l.listing_type, 'stay') = 'stay'
              AND r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL AND r.hygiene IS NOT NULL
          `;
          const g = agg[0] || {};
          if (Number(g.n) > 0) {
            rating = {
              count: Number(g.n),
              score: Math.round(reviewScore({ hygiene: n(g.hygiene), communication: n(g.communication), services: n(g.services), value: n(g.value), location: n(g.location) }, REVIEW_FACTORS) * 100) / 100
            };
          }
        }
        const places = a.host_id ? await placesWithAerva(sql, { guestId: a.account_id || null, hostId: a.host_id }) : { hosting: [] };
        // Everything this host runs that a guest can book right now:
        // live stays and experiences, newest first, with just what a small
        // card needs (photo, name, place, price). Up to 24.
        const hostListings = a.host_id ? await sql`
          SELECT id, property_name, city, area, COALESCE(listing_type, 'stay') AS listing_type, property_type,
                 nightly_rate, experience_price_unit,
                 COALESCE(
                   NULLIF(btrim(cover_photo_url), ''),
                   CASE WHEN jsonb_typeof(exterior_photo_urls->0) = 'string'
                        THEN exterior_photo_urls->>0 ELSE exterior_photo_urls->0->>'url' END,
                   CASE WHEN jsonb_typeof(interior_photo_urls->0) = 'string'
                        THEN interior_photo_urls->>0 ELSE interior_photo_urls->0->>'url' END
                 ) AS photo_url
          FROM listings
          WHERE host_id = ${a.host_id} AND status = 'approved'
          ORDER BY (COALESCE(listing_type, 'stay') = 'stay') DESC, created_at DESC NULLS LAST, id DESC
          LIMIT 24
        ` : [];
        const joined = a.account_created_at || a.host_created_at;
        // What the host chose to show here (Account Settings → Privacy).
        const privacy = await readPrivacy(sql, a.account_id);
        const keepAll = typeof hpBooked === 'undefined' || hpBooked;
        if (!keepAll) {
          return res.status(200).json({ profile: {
            name: hostDisplayName({ name: String(a.account_name || a.host_record_name || a.listing_host_name || '').trim(),
                                    alias: a.host_alias, use_alias: a.host_use_alias === null || a.host_use_alias === undefined ? true : a.host_use_alias !== 'false' }, 'Aerva host'),
            reviewsOnly: true, photoUrl: null, memberSince: null, work: null, hobbies: null, answers: [], taste: null, hostingIn: [], listings: [],
            rating, reviews: pageReviews, hasMoreReviews } });
        }
        return res.status(200).json({
          profile: {
            // The same rule as the listing cards: alias unless the host
            // has chosen to show their full name (_host-name.js).
            name: hostDisplayName({ name: String(a.account_name || a.host_record_name || a.listing_host_name || '').trim(),
                                    alias: a.host_alias, use_alias: a.host_use_alias === null || a.host_use_alias === undefined ? true : a.host_use_alias !== 'false' },
                                  'Aerva host'),
            photoUrl: privacy.show_photo ? (a.profile_photo_url || null) : null,
            memberSince: privacy.show_member_since && joined ? String(new Date(joined).getFullYear()) : null,
            work: privacy.show_about ? (a.profile_work || null) : null,
            hobbies: privacy.show_about ? (a.profile_hobbies || null) : null,
            answers: privacy.show_about ? answeredQuestions(a.profile_about) : [],
            // "My taste" only when they made it public (owner, 24 Nov 2026).
            taste: privacy.show_about ? require('./_profiles').visibleTaste(a.profile_about, 'public') : null,
            hostingIn: privacy.show_hosting_cities ? (places.hosting || []) : [],
            listings: hostListings.filter(l => privacy.show_other_listings || Number(l.id) === listingId).map(l => ({
              id: l.id,
              name: l.property_name,
              place: [l.area, l.city].filter(Boolean).filter((v, i, a) => a.findIndex(x => String(x).trim().toLowerCase() === String(v).trim().toLowerCase()) === i).join(', '),
              city: l.city || null,   // for the "Hosting in" filter on the profile
              type: l.listing_type === 'experience' ? 'experience' : 'stay',
              propertyType: l.property_type || null,
              price: Number(l.nightly_rate) || null,
              priceUnit: l.experience_price_unit || null,
              photoUrl: l.photo_url || null
            })),
            rating,
            reviews: pageReviews,
            hasMoreReviews
          }
        });
      } catch (err) {
        console.error('hostProfile failed:', err);
        return res.status(500).json({ error: 'Could not load this profile right now.' });
      }
    }

    if (req.query.publicStats === '1') {
      try {
        // Public numbers, so every one of them has to be literally true.
        // Counted from real bookings only:
        //   - paid, and a stay (experiences are not "stays hosted");
        //   - paid through Razorpay for real: Razorpay payment ids start
        //     "pay_", so seed or test rows (dummy_pay_…) never count;
        //   - one booking once, even if its row was written twice, and a
        //     multi-room resort booking as one stay;
        //   - dates on each property's own calendar, not the server's.
        // "Guests checked in this month" adds up the guests on bookings
        // that have arrived this month — people, not bookings.
        const rows = await sql`
          WITH real_stays AS (
            SELECT DISTINCT ON (o.razorpay_order_id, o.listing_id, o.room_id, o.arrival)
                   o.razorpay_order_id, o.listing_id, o.guest_id, o.guests, o.arrival, o.departure,
                   (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date AS local_today
            FROM orders o
            LEFT JOIN listings l ON l.id = o.listing_id
            WHERE o.status = 'paid'
              AND COALESCE(o.order_type, 'stay') = 'stay'
              AND o.razorpay_payment_id LIKE 'pay!_%' ESCAPE '!'
            ORDER BY o.razorpay_order_id, o.listing_id, o.room_id, o.arrival, o.id
          )
          SELECT
            -- A resort booking of two rooms is still one stay. A stay counts
            -- as hosted from its check-in day (it used to wait for check-out,
            -- so the page could show guests checked in but 0 stays hosted).
            COUNT(DISTINCT (razorpay_order_id, listing_id, arrival)) FILTER (WHERE arrival <= local_today) AS stays_hosted,
            COALESCE(SUM(guests) FILTER (
              WHERE arrival >= date_trunc('month', local_today)::date AND arrival <= local_today
            ), 0) AS checkins_this_month,
            COUNT(DISTINCT guest_id) AS guests_hosted
          FROM real_stays
        `;
        const r = rows[0] || {};
        return res.status(200).json({
          staysHosted: Number(r.stays_hosted) || 0,
          checkinsThisMonth: Number(r.checkins_this_month) || 0,
          guestsHosted: Number(r.guests_hosted) || 0
        });
      } catch (err) {
        console.error('publicStats failed:', err);
        // An error, not zeros: the page shows 0 when 0 is the true count,
        // so a failed count must never pass itself off as one.
        return res.status(500).json({ error: 'Stats are not available right now.' });
      }
    }

    // ---- Published reviews for one listing ----
    // GET ?reviewsFor=<listingId>&offset=<n>
    // Public: shown under the photos on the listing page. Only what a guest
    // is meant to see — published, non-reverted reviews of a LIVE listing,
    // with the reviewer's FIRST NAME only and the month of the review.
    // Never an email, surname, guest id or order id.
    //
    // The summary uses exactly the rule the listing card uses, so the
    // stars on the card and the stars on the page always agree: stays are
    // scored on stay reviews only; experiences on their own factor set.
    // ---- Nearby: things to do and getting around (_nearby.js) ----
    // GET ?nearby=<listingId> → OpenStreetMap places near the property (cached 30 days).
    // GET ?nearbyConsent=1&listing=&item=&link=&kind= → the guest agreed to the
    //   third-party notice before a link opened (recorded; signed in or not).
    // GET ?cityGuide=<city> — a few lines about the city and 3–4 things to
    // do there, for Arya, as saved in city_guides (_city-guide.js). Never
    // asks Wikipedia or Wikivoyage itself.
    if (req.query.cityGuide !== undefined) {
      try {
        // Only what is saved (filled when a home in the city is approved).
        const out = await require('./_city-guide').cityGuide(String(req.query.cityGuide || ''), sql);
        res.setHeader('Cache-Control', (out.about || out.things.length) ? 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800' : 'public, max-age=0, s-maxage=300');
        return res.status(200).json(out);
      } catch (err) {
        console.error('cityGuide failed:', err && err.message);
        return res.status(200).json({ city: String(req.query.cityGuide || '').slice(0, 60), about: '', things: [], unavailable: true });
      }
    }
    if (req.query.nearby !== undefined) {
      const out = await require('./_nearby').nearbyFor(sql, Number(req.query.nearby));
      if (out.error) return res.status(out.status || 400).json({ error: out.error });
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400');
      return res.status(200).json(out);
    }
    // ---- Aerva experiences a host suggests on a stay (_listing-special.js) ----
    // GET ?suggestedFor=<stayId> → the live ones, for the guest's booking
    //   step, booking confirmation and My Bookings (never the listing page).
    // GET ?experiencePick=1&q=&city=&ids= → live experiences from any host
    //   for the host's picker (same city first); ids= the ones already picked.
    if (req.query.suggestedFor !== undefined) {
      const experiences = await require('./_listing-special').suggestedFor(sql, Number(req.query.suggestedFor));
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=300');
      return res.status(200).json({ experiences });
    }
    if (req.query.experiencePick === '1') {
      const experiences = await require('./_listing-special').pickExperiences(sql, { q: req.query.q, city: req.query.city, ids: req.query.ids });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ experiences });
    }
    if (req.query.nearbyConsent === '1') {
      const auth = String(req.headers['authorization'] || '');
      const who = auth.startsWith('Bearer ') ? verifyToken(auth.slice(7)) : null;
      const guestId = who && who.action === 'guest-session' ? Number(who.listingId) || null : null;
      const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null;
      await require('./_nearby').recordConsent(sql, { guestId, ip, listingId: req.query.listing, item: req.query.item, link: req.query.link, kind: req.query.kind });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ recorded: true });
    }
    // GET ?partnerFeed=1&key=…[&days=180][&format=csv] → homes, prices and
    // taken dates for travel and payment partners (_partner-feed.js; owner,
    // 16 Dec 2026). Only with a partner's own key; public facts only.
    if (req.query.partnerFeed === '1') {
      const PF = require('./_partner-feed');
      const partner = PF.partnerFor(req.query.key || String(req.headers['x-partner-key'] || ''));
      if (!partner) return res.status(401).json({ error: 'A valid partner key is needed.' });
      try {
        const feed = await PF.buildFeed(sql, { partner, days: req.query.days });
        res.setHeader('Cache-Control', 'private, max-age=900');
        try { await require('./_audit-log').logAudit(sql, { action: 'partner_feed_read', success: true, actorType: 'system', actorIdentifier: 'partner:' + partner, metadata: { partner,  homes: feed.count, format: req.query.format === 'csv' ? 'csv' : 'json' } }); } catch (e) { /* best-effort */ }
        if (req.query.format === 'csv') {
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader('Content-Disposition', `attachment; filename="aerva-homes-${partner}.csv"`);
          return res.status(200).send(PF.toCsv(feed));
        }
        return res.status(200).json(feed);
      } catch (err) {
        console.error('partner feed failed:', err);
        return res.status(500).json({ error: 'The feed could not be built right now. Please try again in a few minutes.' });
      }
    }
    // GET ?badgeFacts=host|property&listing=<id> → how a host's or a home's
    // badge was earned (_badge-facts.js; owner, 16 Dec 2026). Safe facts only.
    if (req.query.badgeFacts === 'host' || req.query.badgeFacts === 'property') {
      try {
        const BF = require('./_badge-facts');
        const id = Number(req.query.listing) || 0;
        const facts = req.query.badgeFacts === 'host' ? await BF.hostFacts(sql, id) : await BF.propertyFacts(sql, id);
        res.setHeader('Cache-Control', 'public, s-maxage=900, stale-while-revalidate=3600');
        return res.status(200).json({ facts });
      } catch (err) { return res.status(200).json({ facts: null }); }
    }
    // GET ?fairPrice=<listingId> → Arya's word on whether the price is fair
    // next to similar homes on Aerva (_price-check.js; owner, 16 Dec 2026).
    // Ranges only, and nothing unless at least 5 similar homes exist.
    // GET ?aryaFind=<words> — Arya finds homes (_arya-find.js). Anyone may
    // ask; 40 an hour per IP. Only live homes, free on the dates asked.
    if (typeof req.query.aryaFind === 'string') {
      res.setHeader('Cache-Control', 'private, no-store');
      try {
        const AF = require('./_arya-find');
        const { countRecentAttempts, getClientIp } = require('./_rate-limit');
        const ip = getClientIp(req);
        const n = await countRecentAttempts(sql, { action: 'arya_find', windowMinutes: 60, byIp: ip }).catch(() => 0);
        if (n >= AF.PER_IP_HOUR) return res.status(429).json({ error: 'You have asked Arya a lot in the last hour. Use the search bar, or try again a little later.' });
        const out = await AF.find(sql, req.query.aryaFind.slice(0, 500));
        try { await sql`INSERT INTO audit_log (action, success, actor_type, actor_identifier, metadata) VALUES ('arya_find', true, 'system', 'visitor',  ${JSON.stringify({ ip, found: out.homes.length, want: out.want })})`; } catch (e) {}
        return res.status(200).json(out);
      } catch (err) {
        console.error('aryaFind failed:', err);
        return res.status(200).json({ reply: 'I cannot search right now. Please use the search bar above, and I will be back shortly.', homes: [], want: {} });
      }
    }
    if (req.query.fairPrice !== undefined) {
      try {
        res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
        return res.status(200).json({ fair: await require('./_price-check').fairPrice(sql, Number(req.query.fairPrice) || 0) });
      } catch (err) { return res.status(200).json({ fair: null }); }
    }
    if (req.query.reviewsFor !== undefined) {
      const listingId = Number(req.query.reviewsFor);
      const offset = Math.max(0, Math.min(10000, Number(req.query.offset) || 0));
      // The page asks for how many it wants: 5 on first load, then a
      // larger batch each time the guest presses View more (see
      // REVIEW_PAGE_STEPS in index.html). Capped so no single request can
      // be asked for an unbounded number of rows.
      const askedLimit = Number(req.query.limit);
      const PAGE = Number.isFinite(askedLimit) && askedLimit >= 1 ? Math.min(100, Math.floor(askedLimit)) : 5;
      if (!listingId) return res.status(400).json({ error: 'Which listing?' });
      try {
        const lr = await sql`
          SELECT id, COALESCE(listing_type, 'stay') AS listing_type
          FROM listings WHERE id = ${listingId} AND status = 'approved'
        `;
        if (!lr.length) return res.status(404).json({ error: 'Listing not found.' });
        const isExperience = lr[0].listing_type === 'experience';
        // Which rows count as "a review of this kind of listing". Stays:
        // rows with the stay factors. Experiences: rows with either set
        // (older experience reviews carry the stay set — same fallback
        // as the card and experienceTier).
        const summaryRows = await sql`
          SELECT COUNT(*) AS n,
                 AVG(hygiene) AS hygiene, AVG(communication) AS communication,
                 AVG(services) AS services, AVG(value_rating) AS value, AVG(location) AS location,
                 AVG(organisation) AS organisation, AVG(guide) AS guide, AVG(safety) AS safety
          FROM listing_reviews
          WHERE listing_id = ${listingId}
            AND published_at IS NOT NULL AND admin_reverted_at IS NULL
            AND (hygiene IS NOT NULL OR (${isExperience} AND organisation IS NOT NULL))
        `;
        // Filters and order chosen by the guest (reviews design A, owner 16 Dec 2026):
        // party = families | couples | solo | groups, photos=1, sort = recent | lowest | highest.
        const party = ['families', 'couples', 'solo', 'groups'].includes(req.query.party) ? req.query.party : '';
        const withPhotos = req.query.photos === '1';
        const sort = ['lowest', 'highest'].includes(req.query.sort) ? req.query.sort : 'recent';
        const rows = await sql`
          SELECT r.id, r.published_at, r.comment,
                 r.hygiene, r.communication, r.services, r.value_rating, r.location,
                 r.organisation, r.guide, r.safety,
                 COALESCE(to_jsonb(r)->'photos', '[]'::jsonb) AS photos,
                 to_jsonb(r)->>'host_reply' AS host_reply, to_jsonb(r)->>'host_reply_at' AS host_reply_at,
                 g.name AS guest_name, o.arrival, o.nights, o.guests, to_jsonb(o)->>'children' AS children,
                 (SELECT avg(v) FROM unnest(ARRAY[r.hygiene, r.communication, r.services, r.value_rating, r.location, r.organisation, r.guide, r.safety]::numeric[]) v WHERE v IS NOT NULL) AS avg_score
          FROM listing_reviews r
          LEFT JOIN guests g ON g.id = r.guest_id
          LEFT JOIN orders o ON o.id = r.order_id
          WHERE r.listing_id = ${listingId}
            AND r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL
            AND (r.hygiene IS NOT NULL OR (${isExperience} AND r.organisation IS NOT NULL))
            AND (${!withPhotos} OR jsonb_array_length(COALESCE(to_jsonb(r)->'photos', '[]'::jsonb)) > 0)
            AND (${party} = ''
                 OR (${party} = 'families' AND COALESCE(NULLIF(to_jsonb(o)->>'children', '')::int, 0) > 0)
                 OR (${party} = 'couples' AND COALESCE(o.guests, 0) = 2 AND COALESCE(NULLIF(to_jsonb(o)->>'children', '')::int, 0) = 0)
                 OR (${party} = 'solo' AND COALESCE(o.guests, 0) = 1)
                 OR (${party} = 'groups' AND COALESCE(o.guests, 0) >= 3 AND COALESCE(NULLIF(to_jsonb(o)->>'children', '')::int, 0) = 0))
          ORDER BY CASE WHEN ${sort} = 'lowest' THEN (SELECT avg(v) FROM unnest(ARRAY[r.hygiene, r.communication, r.services, r.value_rating, r.location, r.organisation, r.guide, r.safety]::numeric[]) v WHERE v IS NOT NULL) END ASC NULLS LAST,
                   CASE WHEN ${sort} = 'highest' THEN (SELECT avg(v) FROM unnest(ARRAY[r.hygiene, r.communication, r.services, r.value_rating, r.location, r.organisation, r.guide, r.safety]::numeric[]) v WHERE v IS NOT NULL) END DESC NULLS LAST,
                   r.published_at DESC, r.id DESC
          LIMIT ${PAGE + 1} OFFSET ${offset}
        `;
        // The host of this listing, signed in, may reply once to each review.
        let viewerIsHost = false;
        try {
          const auth = String(req.headers['authorization'] || '');
          const who = auth.startsWith('Bearer ') ? verifyToken(auth.slice(7)) : null;
          if (who && who.action === 'guest-session') {
            const h = await sql`SELECT 1 FROM guests g JOIN listings l ON l.host_id = g.host_id WHERE g.id = ${Number(who.listingId) || 0} AND l.id = ${listingId}`;
            viewerIsHost = h.length > 0;
          }
        } catch (e) { viewerIsHost = false; }
        const n = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : 0; };
        const setFor = (f) => (f.organisation > 0 ? EXPERIENCE_FACTORS : REVIEW_FACTORS);
        const sr = summaryRows[0] || {};
        const count = Number(sr.n) || 0;
        const sumFactors = {
          hygiene: n(sr.hygiene), communication: n(sr.communication), services: n(sr.services),
          value: n(sr.value), location: n(sr.location),
          organisation: n(sr.organisation), guide: n(sr.guide), safety: n(sr.safety)
        };
        // An experience with any new-style reviews is summarised on the
        // experience set; otherwise the stay set.
        const summarySet = isExperience && sumFactors.organisation > 0 ? EXPERIENCE_FACTORS : REVIEW_FACTORS;
        const pick = (f, set) => set.map(x => ({ key: x.key, label: x.label, value: Number(f[x.key].toFixed(2)) })).filter(x => x.value > 0);
        const firstName = (name) => {
          const first = String(name || '').trim().split(/\s+/)[0];
          return first ? first.slice(0, 40) : 'Guest';
        };
        const reviews = rows.slice(0, PAGE).map(r => {
          const f = {
            hygiene: n(r.hygiene), communication: n(r.communication), services: n(r.services),
            value: n(r.value_rating), location: n(r.location),
            organisation: n(r.organisation), guide: n(r.guide), safety: n(r.safety)
          };
          const set = setFor(f);
          const d = new Date(r.published_at);
          return {
            name: firstName(r.guest_name),
            month: isNaN(d) ? null : d.toISOString().slice(0, 7),
            score: reviewScore(f, set),
            factors: pick(f, set),
            comment: (() => { try { return String(require('./_redact').redactContactInfo(String(r.comment || '')).displayText || ''); } catch (e) { return String(r.comment || ''); } })(),   // older reviews too: no contact details shown
            photos: reviewPhotosOut(r.photos),
            verified: true,   // every review on Aerva comes from a paid, completed stay
            stayedMonth: r.arrival ? String(r.arrival instanceof Date ? r.arrival.toISOString() : r.arrival).slice(0, 7) : null,
            nights: Number(r.nights) || null,
            party: (() => { const g = Number(r.guests) || 0, c = Number(r.children) || 0; return !g ? null : c > 0 ? 'Family' : g === 1 ? 'Solo' : g === 2 ? 'Couple' : 'Group'; })(),
            reply: r.host_reply ? { text: String(r.host_reply), at: r.host_reply_at ? String(r.host_reply_at).slice(0, 10) : null } : null,
            canReply: viewerIsHost && !r.host_reply ? Number(r.id) : null
          };
        });
        res.setHeader('Cache-Control', 'private, no-store');   // varies with who is signed in (the host's reply buttons)
        return res.status(200).json({
          viewerIsHost,
          summary: count ? { count, score: reviewScore(sumFactors, summarySet), factors: pick(sumFactors, summarySet) } : { count: 0 },
          reviews,
          nextOffset: rows.length > PAGE ? offset + PAGE : null
        });
      } catch (err) {
        console.error('reviewsFor error:', err);
        return res.status(500).json({ error: 'Could not load reviews right now.' });
      }
    }

    // ---- Availability lookup for one listing ----
    // Folded into this same endpoint (rather than its own /api file) to
    // stay under Vercel's Hobby-plan serverless function limit — adding a
    // 13th function file failed the build outright. ?availabilityFor=<id>
    // takes over the whole request and skips the normal listings query
    // entirely; it returns only which date ranges are already paid and
    // booked for that listing, never anything about who booked them.
    const availabilityForRaw = typeof req.query.availabilityFor === 'string' ? req.query.availabilityFor.trim() : '';
    if (availabilityForRaw) {
      const listingId = Number(availabilityForRaw);
      if (!Number.isInteger(listingId) || listingId <= 0) {
        return res.status(400).json({ error: 'Please choose a home.' });
      }
      // Live listings only, like everything else public in this file.
      const live = await sql`SELECT id FROM listings WHERE id = ${listingId} AND status = 'approved'`;
      if (!live.length) return res.status(404).json({ error: 'This listing is not available.' });
      // A resort room is independently available from every other room
      // in the same resort (and from the resort listing itself, which
      // is never directly booked) — when roomId is present, bookings are
      // that room's own. The room must belong to this listing.
      const roomIdRaw = typeof req.query.roomId === 'string' ? req.query.roomId.trim() : '';
      const roomId = roomIdRaw ? Number(roomIdRaw) : null;
      if (roomIdRaw) {
        if (!Number.isInteger(roomId) || roomId <= 0) return res.status(400).json({ error: 'This room is not available.' });
        const own = await sql`SELECT id FROM listing_rooms WHERE id = ${roomId} AND listing_id = ${listingId}`;
        if (!own.length) return res.status(404).json({ error: 'This room is not part of that listing.' });
      }

      // Every step is guarded on its own and logged with the listing, so
      // one odd row or a missing column never blanks the whole calendar.
      // Bookings are the one part that must load: without them the
      // calendar would show booked nights as free, so that fails loudly.
      const range = (a, b) => {
        try {
          const arrival = toDateStr(a), departure = toDateStr(b);
          return /^\d{4}-\d{2}-\d{2}$/.test(arrival || '') && /^\d{4}-\d{2}-\d{2}$/.test(departure || '') && departure > arrival ? { arrival, departure } : null;
        } catch (e) { return null; }   // an unreadable date: skipped, never fatal
      };
      let orderRows;
      try {
        orderRows = roomId
          ? await sql`SELECT arrival, departure FROM orders WHERE room_id = ${roomId} AND listing_id = ${listingId} AND status = 'paid' ORDER BY arrival ASC`
          : await sql`SELECT arrival, departure FROM orders WHERE listing_id = ${listingId} AND status = 'paid' ORDER BY arrival ASC`;
      } catch (err) {
        console.error('availabilityFor: bookings failed for listing', listingId, err.code, err.message);
        return res.status(503).json({ error: 'Dates could not be loaded right now.' });
      }
      const bookedRanges = orderRows.map(r => range(r.arrival, r.departure)).filter(Boolean);
      // Dates being paid for right now by someone else show as booked.
      try {
        const holdRows = roomId
          ? await sql`SELECT arrival, departure FROM booking_holds WHERE room_id = ${roomId} AND released = false AND expires_at > now()`
          : await sql`SELECT arrival, departure FROM booking_holds WHERE listing_id = ${listingId} AND room_id IS NULL AND released = false AND expires_at > now()`;
        holdRows.forEach(r => { const x = range(r.arrival, r.departure); if (x) bookedRanges.push(x); });
      } catch (err) { /* holds table not created yet */ }

      // Host-blocked dates (maintenance, personal use, calendars imported
      // from other sites) — shown on the same calendar as booked dates so a
      // guest can't even try to select them, though create-order.js is what
      // actually enforces it. A room's calendar includes blocks on the
      // whole resort (room_id NULL), the same rule checkout applies. Dates
      // only: the host's own note on a block is private.
      let blockedRows = [];
      try {
        blockedRows = roomId
          ? await sql`SELECT start_date, end_date FROM listing_blocked_dates WHERE listing_id = ${listingId} AND (room_id IS NULL OR room_id = ${roomId}) ORDER BY start_date ASC`
          : await sql`SELECT start_date, end_date FROM listing_blocked_dates WHERE listing_id = ${listingId} AND room_id IS NULL ORDER BY start_date ASC`;
      } catch (err) {
        console.error('availabilityFor: blocked dates failed for listing', listingId, err.code, err.message);
        // A database without per-room blocks: every block is the listing's.
        try { blockedRows = await sql`SELECT start_date, end_date FROM listing_blocked_dates WHERE listing_id = ${listingId} ORDER BY start_date ASC`; }
        catch (e2) { return res.status(503).json({ error: 'Dates could not be loaded right now.' }); }
      }
      const blockedRanges = blockedRows.map(r => range(r.start_date, r.end_date)).filter(Boolean);

      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ bookedRanges, blockedRanges });
    }

    // ---- Homepage background images, chosen by the admin ----
    // Public and read-only, like everything else in this file. Returns
    // whatever admin.html last saved via the POST mode on
    // get-pending-listings.js. An empty array is a normal, expected
    // result (admin hasn't picked any yet) — the homepage itself decides
    // to fall back to listing cover photos in that case, not this endpoint.
    if (req.query.siteBackground === '1') {
      try {
        const rows = await sql`SELECT value FROM site_settings WHERE key = 'homepage_background_images'`;
        const images = rows[0] && Array.isArray(rows[0].value) ? rows[0].value : [];
        return res.status(200).json({ images });
      } catch (settingsErr) {
        // Most likely cause: the site_settings table hasn't been created
        // yet (see the header comment for the CREATE TABLE statement).
        // Treat that the same as "admin hasn't picked any images" rather
        // than failing the request — the homepage's own cover-photo
        // fallback handles an empty list just fine.
        console.error('siteBackground lookup failed (site_settings may not exist yet):', settingsErr);
        return res.status(200).json({ images: [] });
      }
    }

    // ---- Currency display rates ----
    // Public, read-only — returns whatever was last cached by the daily
    // cron refresh below. Never fetches live from here on a guest's own
    // page load; that's exactly the fragility this replaced (a third-
    // party API being slow/down/CORS-blocked no longer affects guests at
    // all, since they're reading from our own database, not the source
    // directly).
    // Bookings on or off (owner, 8 Dec 2026; _bookings-switch.js), for the site's notice.
    if (req.query.bookingsSwitch === '1') {
      const sw = await require('./_bookings-switch').get(sql);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ open: sw.open, message: sw.open ? null : sw.message });
    }
    if (req.query.currencyRates === '1') {
      try {
        const rows = await sql`SELECT value, updated_at FROM site_settings WHERE key = 'currency_rates'`;
        if (!rows[0]) return res.status(200).json({ rates: null, updatedAt: null });
        return res.status(200).json({ rates: rows[0].value, updatedAt: rows[0].updated_at });
      } catch (settingsErr) {
        console.error('currencyRates lookup failed (site_settings may not exist yet):', settingsErr);
        return res.status(200).json({ rates: null, updatedAt: null });
      }
    }

    // ---- Daily currency rate refresh (Vercel Cron only) ----
    // Vercel calls this automatically once a day per the schedule in
    // vercel.json, with an Authorization header it generates itself from
    // your CRON_SECRET env var — this check is what stops anyone else
    // from hitting this URL and forcing a refresh (harmless on its own,
    // but still not something a public endpoint should allow arbitrarily).
    if (req.query.refreshCurrencyRates === '1') {
      if (!isCronAuthorized(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      if (await jobsPausedSafe()) return res.status(200).json({ paused: true });
      try { return res.status(200).json(await refreshCurrencyRates(sql)); }
      catch (err) { return res.status(502).json({ error: err.message }); }
    }

    // ---- Aerva Experience browsing ----
    // Public, read-only, same pattern as everything else here. Returns
    // every approved experience along with a summary of the property that
    // hosts it — city/photo/whether it has its own bookable stay — so the
    // frontend can show "Hosted at X" and, if that property is itself an
    // approved stay listing, offer the "also book your stay here"
    // cross-sell without a second round trip.
    if (req.query.experiences === '1') {
      // Same lat/lng/radiusKm distance filter stays use — a location
      // search should narrow experiences down exactly the same way it
      // narrows suites, not leave every experience in India showing
      // regardless of where the guest actually searched.
      const expLatRaw = typeof req.query.lat === 'string' ? Number(req.query.lat) : null;
      const expLngRaw = typeof req.query.lng === 'string' ? Number(req.query.lng) : null;
      const expRadiusRaw = typeof req.query.radiusKm === 'string' ? Number(req.query.radiusKm) : null;
      const expDistanceFilter = (expLatRaw != null && !isNaN(expLatRaw) && expLngRaw != null && !isNaN(expLngRaw) && expRadiusRaw != null && !isNaN(expRadiusRaw))
        ? { lat: expLatRaw, lng: expLngRaw, radiusKm: expRadiusRaw }
        : null;
      const expCityRaw = typeof req.query.city === 'string' ? req.query.city.trim() : '';

      // A guest searching specific dates shouldn't see an experience
      // that's actually blocked (or already booked) across the searched
      // span, checked here as a plain overlap the same way stays are
      // below. Whether the experience's own DURATION actually fits
      // inside that span is a separate concern, handled further down
      // (see fitsSearchedRange) — this block is purely about booking
      // conflicts, not duration.
      const expArrivalRaw = typeof req.query.arrival === 'string' ? req.query.arrival.trim() : '';
      const expDepartureRaw = typeof req.query.departure === 'string' ? req.query.departure.trim() : '';
      // Must be a real boolean, not just a truthy value — this gets sent
      // straight into a SQL NOT(...) below, and `&&` on two strings
      // returns the second string itself, not true/false. Sending a raw
      // date string where Postgres expects a boolean is a type error on
      // every single request, which is exactly what was happening here.
      const expDatesFilter = !!(expArrivalRaw && expDepartureRaw);

      const experiences = await sql`
        SELECT
          e.id, e.property_name, e.description, e.experience_category,
          e.nightly_rate AS price, e.experience_price_unit, e.experience_duration_hours, e.experience_duration_days, e.experience_type,
          e.exterior_photo_urls, e.interior_photo_urls, e.cover_photo_url,
          e.host_name, e.created_at,
          e.hosting_listing_id, e.city, e.latitude, e.longitude, e.formatted_address,
          e.experience_arranges_travel, e.experience_travel_details,
          e.experience_meeting_point_type, e.experience_meeting_point_details,
          e.experience_start_time, e.experience_refund_policy,
          e.experience_meeting_point_lat, e.experience_meeting_point_lng, e.experience_meeting_point_address,
          e.experience_instructions, e.experience_special_instructions,
          e.experience_available_from, e.experience_available_until,
          h.property_name AS hosting_property_name, h.city AS hosting_city, h.area AS hosting_area,
          h.nightly_rate AS hosting_nightly_rate, h.cover_photo_url AS hosting_cover_photo_url,
          h.exterior_photo_urls AS hosting_exterior_photo_urls, h.interior_photo_urls AS hosting_interior_photo_urls,
          h.status AS hosting_status,
          -- the booking page's guest cap and earliest date (the experience's
          -- own timezone, else the property that hosts it)
          e.max_guests, COALESCE(NULLIF(btrim(e.timezone), ''), NULLIF(btrim(h.timezone), '')) AS timezone,
          (
            NOT ${expDatesFilter} OR (
              NOT EXISTS (
                SELECT 1 FROM orders o
                WHERE o.listing_id = e.id
                  AND o.status = 'paid'
                  AND o.arrival < ${expDatesFilter ? expDepartureRaw : null}::date
                  AND o.departure > ${expDatesFilter ? expArrivalRaw : null}::date
              )
              AND NOT EXISTS (
                SELECT 1 FROM listing_blocked_dates b
                WHERE b.listing_id = e.id
                  AND b.start_date < ${expDatesFilter ? expDepartureRaw : null}::date
                  AND b.end_date > ${expDatesFilter ? expArrivalRaw : null}::date
              )
              -- For a with_stay experience, the searched dates also need
              -- the LINKED PROPERTY itself free, not just the experience
              -- listing row — booking one without checking the other is
              -- exactly how a guest could end up paying for a "stay"
              -- that was already occupied by someone else. Skipped
              -- entirely when there's no hosting_listing_id (a
              -- without_stay experience, or a with_stay one not yet
              -- linked to a real property).
              AND (
                e.hosting_listing_id IS NULL OR (
                  NOT EXISTS (
                    SELECT 1 FROM orders ho
                    WHERE ho.listing_id = e.hosting_listing_id
                      AND ho.status = 'paid'
                      AND ho.arrival < ${expDatesFilter ? expDepartureRaw : null}::date
                      AND ho.departure > ${expDatesFilter ? expArrivalRaw : null}::date
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM listing_blocked_dates hb
                    WHERE hb.listing_id = e.hosting_listing_id
                      AND hb.start_date < ${expDatesFilter ? expDepartureRaw : null}::date
                      AND hb.end_date > ${expDatesFilter ? expArrivalRaw : null}::date
                  )
                )
              )
            )
          ) AS is_available,
          COALESCE(to_jsonb(e)->>'cancellation_policy', 'flexible') AS cancellation_policy,
          to_jsonb(e)->>'price_changed_at' AS price_changed_at
        FROM listings e
        LEFT JOIN listings h ON h.id = e.hosting_listing_id
        WHERE e.status = 'approved' AND e.listing_type = 'experience'
        ORDER BY e.created_at DESC
      `;

      // Same "no coordinates falls back to city text, otherwise strict
      // distance" rule the suites filter below uses (see the comment
      // there for the reasoning) — kept consistent between the two.
      //
      // Also filters out anything that structurally CAN'T fit the
      // searched date range — e.g. a 15-hour experience genuinely fits a
      // 2-day search window, but not a same-day one. This is separate
      // from is_available above (which only checks for actual booking
      // conflicts): an experience that's simply too long for a short
      // search isn't "unavailable" the way a booked one is — it just
      // isn't a match for THIS particular search, the same way an
      // out-of-radius listing isn't a match. It might work fine for a
      // longer search. Same hours formula create-order.js/index.html use
      // for the equivalent per-experience check on the booking page
      // itself, kept in sync by hand (no shared module between these
      // separate serverless files).
      const searchDays = expDatesFilter
        ? Math.round((new Date(expDepartureRaw) - new Date(expArrivalRaw)) / (1000 * 60 * 60 * 24))
        : null;
      function fitsSearchedRange(e){
        if (!expDatesFilter) return true; // no dates searched — duration doesn't rule anything out
        const requiredHours = (e.experience_duration_days && e.experience_duration_days > 1)
          ? e.experience_duration_days * (Number(e.experience_duration_hours) || 24)
          : (Number(e.experience_duration_hours) || 24);
        return requiredHours <= searchDays * 24;
      }
      const filteredExperiences = experiences.filter(e => {
        if (!fitsSearchedRange(e)) return false;
        if (expDistanceFilter) {
          if (e.latitude == null || e.longitude == null) {
            if (!expCityRaw) return false;
            const needle = expCityRaw.toLowerCase();
            return (e.city && e.city.toLowerCase().includes(needle));
          }
          const km = haversineDistanceKm(expDistanceFilter.lat, expDistanceFilter.lng, Number(e.latitude), Number(e.longitude));
          e.distance_km = km;
          return km <= expDistanceFilter.radiusKm;
        }
        return true;
      });
      // Nearest first — same reasoning as the stays search below.
      if (expDistanceFilter) {
        filteredExperiences.sort((a, b) => {
          const da = a.distance_km == null ? Infinity : a.distance_km;
          const db = b.distance_km == null ? Infinity : b.distance_km;
          return da - db;
        });
      }

      // Same active-promotions teaser data the stays query attaches below
      // — experiences can have their own date-scoped promotions too (see
      // host-dashboard.html's calendar), and this was previously never
      // sent to the frontend at all, so a promoted experience's guest-
      // facing price summary had no way to reflect it.
      if (filteredExperiences.length) {
        const expIds = filteredExperiences.map(e => e.id);
        const expPromoRows = await sql`
          SELECT id, listing_id, name, discount_type, discount_value, min_nights, start_date, end_date
          FROM listing_promotions
          WHERE listing_id = ANY(${expIds}) AND is_active = TRUE AND end_date > CURRENT_DATE
          ORDER BY start_date ASC
        `;
        const expPromotionsByListing = {};
        for (const p of expPromoRows) {
          if (!expPromotionsByListing[p.listing_id]) expPromotionsByListing[p.listing_id] = [];
          expPromotionsByListing[p.listing_id].push({
            id: p.id,
            name: p.name,
            discountType: p.discount_type,
            discountValue: p.discount_value,
            minNights: p.min_nights,
            startDate: toDateStr(p.start_date),
            endDate: toDateStr(p.end_date),
          });
        }
        filteredExperiences.forEach(e => { e.active_promotions = expPromotionsByListing[e.id] || []; });
      }

      // ---- Experience ratings and standing ----
      // Absolute thresholds, no ranking and no pool. An experience earns
      // its badge on its own reviews alone and cannot lose it because
      // another host improved — see EXPERIENCE_TIERS in _tiers.js for why
      // ranking was the wrong fit at this scale.
      try {
        const expIds = [...new Set(filteredExperiences.map(e => e.id).filter(Boolean))];
        if (expIds.length) {
          // Both factor sets are averaged. Experience reviews carry the
          // new four; rows written before those columns existed carry the
          // old five. AVG ignores NULLs, so each set averages only over
          // the rows that actually have it, and experienceTier picks
          // whichever is present.
          const revRows = await sql`
            SELECT r.listing_id,
                   AVG(r.organisation) AS organisation, AVG(r.guide) AS guide,
                   AVG(r.safety) AS safety, AVG(r.value_rating) AS value,
                   AVG(r.hygiene) AS hygiene, AVG(r.communication) AS communication,
                   AVG(r.services) AS services, AVG(r.location) AS location,
                   COUNT(*) AS n
            FROM listing_reviews r
            WHERE r.listing_id = ANY(${expIds})
              AND r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL
            GROUP BY r.listing_id
          `;
          const byExp = {};
          revRows.forEach(r => {
            const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
            const factors = {
              organisation: num(r.organisation), guide: num(r.guide),
              safety: num(r.safety), value: num(r.value),
              hygiene: num(r.hygiene), communication: num(r.communication),
              services: num(r.services), location: num(r.location)
            };
            const set = factors.organisation > 0 ? EXPERIENCE_FACTORS : REVIEW_FACTORS;
            byExp[r.listing_id] = { factors, count: Number(r.n) || 0, rating: reviewScore(factors, set) };
          });

          filteredExperiences.forEach(e => {
            const r = byExp[e.id];
            e.rating = r ? r.rating : null;
            e.review_count = r ? r.count : 0;
            const t = r ? experienceTier({ reviewCount: r.count, factors: r.factors }) : null;
            e.experience_tier = t ? { key: t.key, label: t.label } : null;
          });
        }
      } catch (err) {
        // Standing is decoration; never block the experiences list.
        console.error('experience standing failed (non-fatal):', err);
      }

      try {
        const rates = await require('./_cancellations').listingCancelRates(sql, filteredExperiences.map(e => e.id));
        filteredExperiences.forEach(e => { const x = rates[e.id] || { rate: 0, bookings: 0 }; e.host_cancel_rate = x.rate; e.host_cancel_bookings = Number(x.bookings) || 0; });
      } catch (err) { /* left out: the card then shows nothing rather than a made-up 0% */ }
      await attachLikeCounts(filteredExperiences);
      filteredExperiences.forEach(publicLocation);
      try { const R = require('./_rates'); const now = await R.currentRates(sql); filteredExperiences.forEach(e => { e.guest_fee_rate = now.guest.Experience; }); } catch (err) { /* estimate falls back */ }
      return res.status(200).json({ experiences: filteredExperiences });
    }

    // ?experiencesFor=<listingId> — every approved experience hosted AT
    // this specific stay listing, for the listing detail page to offer
    // as an add-on. 'with_stay' ones can be booked in the SAME order as
    // this stay (create-order.js already accepts a stays[] and an
    // experiences[] together in one request — no new checkout needed);
    // 'without_stay' ones are just shown as a separate thing to book.
    if (req.query.experiencesFor) {
      const hostingId = Number(req.query.experiencesFor);
      if (!hostingId || isNaN(hostingId)) {
        return res.status(400).json({ error: 'This listing is not available.' });
      }
      const experiencesFor = await sql`
        SELECT id, property_name, description, experience_category, experience_type,
               nightly_rate AS price, experience_price_unit, experience_duration_hours, experience_duration_days,
               exterior_photo_urls, interior_photo_urls, cover_photo_url,
               city, latitude, longitude, formatted_address,
               experience_arranges_travel, experience_travel_details,
               experience_meeting_point_type, experience_meeting_point_details,
               experience_start_time, experience_refund_policy,
               experience_meeting_point_lat, experience_meeting_point_lng, experience_meeting_point_address,
               experience_instructions, experience_special_instructions,
               experience_available_from, experience_available_until,
               max_guests,
               COALESCE(NULLIF(btrim(timezone), ''), (SELECT NULLIF(btrim(h.timezone), '') FROM listings h WHERE h.id = listings.hosting_listing_id)) AS timezone,
               COALESCE(to_jsonb(listings)->>'cancellation_policy', 'flexible') AS cancellation_policy,
               to_jsonb(listings)->>'price_changed_at' AS price_changed_at
        FROM listings
        WHERE status = 'approved' AND listing_type = 'experience' AND hosting_listing_id = ${hostingId}
        ORDER BY created_at DESC
      `;
      await attachLikeCounts(experiencesFor);
      experiencesFor.forEach(publicLocation);
      try { const R = require('./_rates'); const now = await R.currentRates(sql); experiencesFor.forEach(e => { e.guest_fee_rate = now.guest.Experience; }); } catch (err) { /* estimate falls back */ }
      return res.status(200).json({ experiences: experiencesFor });
    }

    const cityRaw = typeof req.query.city === 'string' ? req.query.city.trim() : '';
    const guestsRaw = typeof req.query.guests === 'string' ? req.query.guests.trim() : '';
    const arrivalRaw = typeof req.query.arrival === 'string' ? req.query.arrival.trim() : '';
    const departureRaw = typeof req.query.departure === 'string' ? req.query.departure.trim() : '';
    const roomsNeededRaw = typeof req.query.roomsNeeded === 'string' ? req.query.roomsNeeded.trim() : '';
    const latRaw = typeof req.query.lat === 'string' ? Number(req.query.lat) : null;
    const lngRaw = typeof req.query.lng === 'string' ? Number(req.query.lng) : null;
    const radiusRaw = typeof req.query.radiusKm === 'string' ? Number(req.query.radiusKm) : null;

    const cityFilter = cityRaw ? `%${cityRaw}%` : null;
    const guestsFilter = guestsRaw && !isNaN(Number(guestsRaw)) ? Number(guestsRaw) : null;
    // Optional, and a genuinely different question from guestsFilter
    // above: guestsFilter asks "can this property fit N people at all"
    // (summed across rooms for a Resort); this asks "can I book N
    // SEPARATE rooms within one property" — Airbnb-style whole-unit
    // listings can never answer yes to this, no matter how many people
    // they sleep, since there's nothing separate to book there.
    const roomsNeededFilter = roomsNeededRaw && !isNaN(Number(roomsNeededRaw)) ? Number(roomsNeededRaw) : null;
    // Only a genuine, complete lat/lng/radius triple activates distance
    // filtering — a lone or malformed value is ignored rather than
    // crashing or silently filtering everything out.
    const distanceFilter = (latRaw != null && !isNaN(latRaw) && lngRaw != null && !isNaN(lngRaw) && radiusRaw != null && !isNaN(radiusRaw))
      ? { lat: latRaw, lng: lngRaw, radiusKm: radiusRaw }
      : null;
    // Dates only apply as a pair — a lone arrival or departure is ignored
    // rather than causing a confusing partial filter.
    const datesFilter = arrivalRaw && departureRaw;
    const arrivalFilter = datesFilter ? arrivalRaw : null;
    const departureFilter = datesFilter ? departureRaw : null;

    // When a real distance search is active (a guest typed/picked a
    // place, turned into a 200km radius below), the city/area text is
    // NOT also required — a "Mumbai" search legitimately should surface
    // a nearby Pune listing within range, even though its city field
    // says "Pune," not "Mumbai." That's the actual point of a radius
    // search. (An earlier version of this required both together, which
    // broke exactly that — a Mumbai search stopped finding Pune at all.)
    // Only "Near Me" (no typed place, pure geolocation) has no text
    // filter to begin with, so it's unaffected either way.
    const effectiveCityFilter = distanceFilter ? null : cityFilter;

    // City is filtered in SQL as before. Date-availability used to also
    // be a WHERE exclusion — now it's a SELECT column (is_available)
    // instead, so an unavailable-for-these-dates listing still comes
    // back (the frontend shows it in its own "Unavailable" section,
    // rather than just vanishing with no explanation of why a listing
    // a guest saw a minute ago is suddenly gone).
    const listings = await sql`
      SELECT
        id, property_name, city, area, property_type, bedrooms, max_guests,
        nightly_rate, description, amenities, services,
        -- WHAT A GUEST CALLS THE HOST (_host-name.js; owner, 22 Nov 2026).
        -- The host's legal name is Aerva's business, not a stranger's, so
        -- unless the host has turned the toggle off this resolves to their
        -- alias, or to their first name if they have not set one. Read
        -- through to_jsonb so it works before the database update adds the
        -- columns — and so that, missing, it shows LESS rather than more.
        COALESCE((SELECT CASE WHEN COALESCE((to_jsonb(h)->>'use_alias')::boolean, true)
                              THEN COALESCE(NULLIF(btrim(to_jsonb(h)->>'alias'), ''), NULLIF(split_part(btrim(h.name), ' ', 1), ''), h.name)
                              ELSE h.name END
                    FROM hosts h WHERE h.id = listings.host_id), host_name) AS host_name,
        -- Seller details (Consumer Protection (E-Commerce) Rules, Rule 5(3)(a),
        -- from 1 Jan 2027): a registered business name and GSTIN where the host
        -- has one (migrations/2026-12-16-04-host-business.sql); otherwise an
        -- individual host. Public facts only.
        (SELECT jsonb_build_object('business', NULLIF(btrim(to_jsonb(h)->>'business_name'), ''), 'gstin', NULLIF(btrim(to_jsonb(h)->>'gstin'), ''))
           FROM hosts h WHERE h.id = listings.host_id) AS host_registration,
        -- Instant book off → "Request to book" (_booking-requests.js).
        COALESCE((to_jsonb(listings)->>'instant_book')::boolean, true) AS instant_book,
        discount_type, discount_value, discount_min_nights, discount_description,
        exterior_photo_urls, interior_photo_urls, cover_photo_url,
        latitude, longitude, formatted_address, to_jsonb(listings)->>'pincode' AS gst_pincode,
        pet_friendly, max_pets_allowed, allowed_pet_types, pet_fee, security_deposit,
        created_at, timezone,
        -- shown on the listing page before a guest picks dates (owner's guest review, 11 Nov 2026)
        check_in_time, check_out_time,
        COALESCE(to_jsonb(listings)->'walkthrough', '[]'::jsonb) AS walkthrough,
        -- What's special / Recommended by your host (_listing-special.js),
        -- read this way so search works before the migration. The host's
        -- suggested experiences are NOT here: they are shown only while
        -- booking (?suggestedFor= below).
        COALESCE(to_jsonb(listings)->'special_highlights', '[]'::jsonb) AS special_highlights,
        to_jsonb(listings)->>'special_story' AS special_story,
        COALESCE(to_jsonb(listings)->'host_recommendations', '[]'::jsonb) AS host_recommendations,
        (
          ${arrivalFilter}::date IS NULL OR (
            NOT EXISTS (
              SELECT 1 FROM orders o
              WHERE o.listing_id = listings.id
                AND o.status = 'paid'
                AND o.arrival < ${departureFilter}::date
                AND o.departure > ${arrivalFilter}::date
            )
            AND NOT EXISTS (
              SELECT 1 FROM listing_blocked_dates b
              WHERE b.listing_id = listings.id
                AND b.start_date < ${departureFilter}::date
                AND b.end_date > ${arrivalFilter}::date
            )
          )
        ) AS is_available,
        host_id,
        -- read through to_jsonb so this query still works before the
        -- migration adds the column (every listing is then Flexible)
        COALESCE(to_jsonb(listings)->>'cancellation_policy', 'flexible') AS cancellation_policy,
        -- the host offers the free cancellation add-on (2026-11-10-06-free-cancel-optin.sql)
        -- AND has set its price (2026-11-10-07-free-cancel-fee.sql); missing either = off
        (COALESCE((to_jsonb(listings)->>'free_cancel_offered')::boolean, false)
         AND COALESCE((to_jsonb(listings)->>'free_cancel_fee')::int, -1) >= 0) AS free_cancel_offered,
        to_jsonb(listings)->>'price_changed_at' AS price_changed_at,
        -- the host's extra-guest terms (2026-11-11-04); missing = 2 guests, ₹1,500 per extra guest per night
        COALESCE((to_jsonb(listings)->>'included_guests')::int, 2) AS included_guests,
        COALESCE((to_jsonb(listings)->>'extra_guest_fee')::int, 1500) AS extra_guest_fee,
        COALESCE((to_jsonb(listings)->>'same_day_until')::int, 24) AS same_day_until,
        to_jsonb(listings)->'delivery_info' AS delivery_info,
        -- smaller layouts of the home (2026-12-07-02-layouts.sql); missing = none
        to_jsonb(listings)->'layouts' AS layouts
      FROM listings
      WHERE status = 'approved' AND listing_type = 'stay'
        AND (${effectiveCityFilter}::text IS NULL OR city ILIKE ${effectiveCityFilter} OR area ILIKE ${effectiveCityFilter})
      ORDER BY created_at DESC
    `;

    const afterGuestsFilter = guestsFilter
      ? listings.filter(l => {
          const capacity = parseMaxGuests(l.max_guests);
          // A listing with no max_guests set at all isn't excluded by a
          // guest-count search — better to show it and let the guest
          // judge for themselves than to hide it over missing data.
          // Resorts always fall into this "no max_guests" case (their
          // capacity lives per-room, not on the listing itself) — real
          // resort capacity is computed and enforced separately below,
          // this first pass just avoids wrongly excluding one here.
          return capacity === null || capacity >= guestsFilter;
        })
      : listings;

    // A home whose dates are inside someone's 5-minute payment window is
    // not shown at all for those dates — to anyone, the payer included
    // (_booking-rules.js). It reappears the moment the window closes.
    if (arrivalFilter) {
      const held = await heldListingIds(sql, arrivalFilter, departureFilter);
      for (let i = afterGuestsFilter.length - 1; i >= 0; i--) {
        const l = afterGuestsFilter[i];
        if (l.property_type !== 'Resort' && held.has(Number(l.id))) afterGuestsFilter.splice(i, 1);
      }
    }

    // A resort's real availability/capacity lives in its ROOMS, not the
    // listing row itself — is_available above only checked for orders/
    // blocks against the LISTING's own id, which would incorrectly mark
    // an entire resort unavailable the moment ANY one of its rooms gets
    // booked (bookings against a resort reference room_id, but still
    // carry the resort's own listing_id too). Recomputed properly here:
    // a resort is available if at least one room is free (for the
    // searched dates, if any) with enough capacity for the searched
    // guest count.
    const resortListings = afterGuestsFilter.filter(l => l.property_type === 'Resort');
    if (resortListings.length) {
      const resortIds = resortListings.map(l => l.id);
      const roomRows = await sql`
        SELECT listing_rooms.id, listing_rooms.listing_id, listing_rooms.max_occupancy,
          (
            ${arrivalFilter}::date IS NULL OR (
              NOT EXISTS (
                SELECT 1 FROM orders o
                WHERE o.room_id = listing_rooms.id AND o.status = 'paid'
                  AND o.arrival < ${departureFilter}::date AND o.departure > ${arrivalFilter}::date
              )
              AND NOT EXISTS (
                SELECT 1 FROM listing_blocked_dates b
                WHERE b.room_id = listing_rooms.id
                  AND b.start_date < ${departureFilter}::date AND b.end_date > ${arrivalFilter}::date
              )
            )
          ) AS is_free
        FROM listing_rooms
        WHERE listing_id = ANY(${resortIds}) AND is_active = TRUE
      `;
      if (arrivalFilter) {
        try {
          const heldRooms = new Set((await sql`SELECT DISTINCT room_id FROM booking_holds
            WHERE released = false AND expires_at > now() AND listing_id = ANY(${resortIds}) AND room_id IS NOT NULL
              AND arrival < ${departureFilter}::date AND departure > ${arrivalFilter}::date`).map(r => Number(r.room_id)));
          roomRows.forEach(r => { if (heldRooms.has(Number(r.id))) r.is_free = false; });
        } catch (err) { /* holds table not created yet */ }
      }
      const capacityByListing = {};
      for (const r of roomRows) {
        if (!capacityByListing[r.listing_id]) capacityByListing[r.listing_id] = { total: 0, available: 0, count: 0, availableCount: 0 };
        capacityByListing[r.listing_id].total += r.max_occupancy;
        capacityByListing[r.listing_id].count += 1;
        if (r.is_free) {
          capacityByListing[r.listing_id].available += r.max_occupancy;
          capacityByListing[r.listing_id].availableCount += 1;
        }
      }
      // Attached directly onto each listing object so the frontend can
      // show real room-derived capacity/availability without a second
      // round trip, and so the guest-count re-filter just below can use it.
      resortListings.forEach(l => {
        const cap = capacityByListing[l.id] || { total: 0, available: 0, count: 0, availableCount: 0 };
        l.is_available = datesFilter ? cap.available > 0 : cap.total > 0;
        l.resort_total_capacity = cap.total;
        l.resort_available_capacity = cap.available;
        l.resort_room_count = cap.count;
        l.resort_available_room_count = cap.availableCount;
      });
    }
    const afterResortCapacityFilter = guestsFilter
      ? afterGuestsFilter.filter(l => {
          if (l.property_type !== 'Resort') return true; // already correctly handled above
          const capacity = datesFilter ? l.resort_available_capacity : l.resort_total_capacity;
          return (capacity || 0) >= guestsFilter;
        })
      : afterGuestsFilter;

    // "Number of rooms": at least N rooms in ONE property.
    //   - A home (villa, apartment, cottage…) is booked whole, so its
    //     rooms are its bedrooms.
    //   - A Resort is booked room by room, so it counts its bookable
    //     rooms — only the ones free for the searched dates, if any.
    // This used to answer only for Resorts and drop every home, so a
    // guest asking for 2 rooms lost a 4-bedroom villa from the results.
    const afterRoomsNeededFilter = roomsNeededFilter
      ? afterResortCapacityFilter.filter(l => {
          if (l.property_type === 'Resort') {
            const roomCount = datesFilter ? l.resort_available_room_count : l.resort_room_count;
            return (roomCount || 0) >= roomsNeededFilter;
          }
          // bedrooms is free text on older listings ("3-4"); same
          // largest-number reading max_guests gets.
          return (parseMaxGuests(l.bedrooms) || 0) >= roomsNeededFilter;
        })
      : afterResortCapacityFilter;

    // A listing with no coordinates at all can't have a real distance
    // measured — rather than excluding it outright (punishing a data gap
    // that isn't the guest's problem), it falls back to a plain city/area
    // text match instead, same tolerance as the guest-count case above.
    // A listing WITH coordinates goes strictly by measured distance,
    // regardless of what its city/area text says — that's the actually
    // reliable signal once it exists.
    const filtered = distanceFilter
      ? afterRoomsNeededFilter.filter(l => {
          if (l.latitude == null || l.longitude == null) {
            if (!cityRaw) return false;
            const needle = cityRaw.toLowerCase();
            return (l.city && l.city.toLowerCase().includes(needle)) || (l.area && l.area.toLowerCase().includes(needle));
          }
          const km = haversineDistanceKm(distanceFilter.lat, distanceFilter.lng, Number(l.latitude), Number(l.longitude));
          // Attached here rather than recomputed later — this is the
          // one place the actual distance is known, and both the sort
          // below and the frontend's "X km away" display want the exact
          // same number, not a second, potentially-inconsistent
          // calculation.
          l.distance_km = km;
          return km <= distanceFilter.radiusKm;
        })
      : afterRoomsNeededFilter;

    // Nearest first — a 200km radius is wide enough that "somewhere in
    // range" isn't very useful on its own; a guest wants the closest
    // options surfaced first, not an arbitrary or database-insertion
    // order. Listings without coordinates (matched above by city/area
    // text instead) have no distance_km to sort by, so they're pushed to
    // the end rather than sorted arbitrarily among themselves.
    if (distanceFilter) {
      filtered.sort((a, b) => {
        const da = a.distance_km == null ? Infinity : a.distance_km;
        const db = b.distance_km == null ? Infinity : b.distance_km;
        return da - db;
      });
    }

    // One extra query for all paid amenities across every listing being
    // returned, rather than one query per listing — cheaper, and this
    // endpoint can return many listings at once.
    if (filtered.length > 0) {
      const listingIds = filtered.map(l => l.id);
      const amenityRows = await sql`
        SELECT id, listing_id, name, description, price, available_from, available_until, excluded_weekdays
        FROM listing_amenities
        WHERE listing_id = ANY(${listingIds}) AND is_active = TRUE
        ORDER BY created_at ASC
      `;
      const amenitiesByListing = {};
      for (const a of amenityRows) {
        if (!amenitiesByListing[a.listing_id]) amenitiesByListing[a.listing_id] = [];
        amenitiesByListing[a.listing_id].push({
          id: a.id,
          name: a.name,
          description: a.description,
          price: a.price,
          availableFrom: a.available_from,
          availableUntil: a.available_until,
          excludedWeekdays: Array.isArray(a.excluded_weekdays) ? a.excluded_weekdays : []
        });
      }
      filtered.forEach(l => { l.paid_amenities = amenitiesByListing[l.id] || []; });

      // Full room details for any Resort in this result set — the
      // capacity-only numbers computed above (resort_total_capacity /
      // resort_available_capacity) are just for filtering; the booking
      // page itself needs each room's name, price, and description to
      // actually let a guest pick which ones to book.
      const resortIdsInResults = filtered.filter(l => l.property_type === 'Resort').map(l => l.id);
      if (resortIdsInResults.length) {
        const detailedRoomRows = await sql`
          SELECT id, listing_id, room_name, max_occupancy, nightly_rate, description, cover_photo_url, photo_urls,
                 COALESCE((to_jsonb(listing_rooms)->>'included_guests')::int, 2) AS included_guests,
                 COALESCE((to_jsonb(listing_rooms)->>'extra_guest_fee')::int, 1500) AS extra_guest_fee
          FROM listing_rooms
          WHERE listing_id = ANY(${resortIdsInResults}) AND is_active = TRUE
          ORDER BY sort_order ASC, created_at ASC
        `;
        const roomsByListing = {};
        for (const r of detailedRoomRows) {
          if (!roomsByListing[r.listing_id]) roomsByListing[r.listing_id] = [];
          // Cover photo first, then the rest of the room's own gallery,
          // deduplicated — a guest browsing one room's photos shouldn't
          // see its own cover shot appear a second time further down.
          const gallery = Array.isArray(r.photo_urls) ? r.photo_urls : [];
          const photos = r.cover_photo_url
            ? [r.cover_photo_url, ...gallery.filter(u => u !== r.cover_photo_url)]
            : gallery;
          roomsByListing[r.listing_id].push({
            id: r.id,
            roomName: r.room_name,
            maxOccupancy: r.max_occupancy,
            price: r.nightly_rate,
            // Extra guests in this room: how many the price covers, and the fee for each extra one per night.
            includedGuests: r.included_guests, extraGuestFee: r.extra_guest_fee,
            description: r.description,
            coverPhotoUrl: r.cover_photo_url,
            photos,
          });
        }
        filtered.forEach(l => { if (l.property_type === 'Resort') l.rooms = roomsByListing[l.id] || []; });
      }

      // Active/upcoming promotions — same one-query-for-everyone pattern
      // as paid amenities just above. "Active" here means is_active AND
      // not yet ended (end_date > today), so a currently-running or
      // future-dated promotion shows, but a lapsed one quietly stops
      // appearing without the host needing to delete it. This is
      // teaser/display data only — create-order.js is what actually
      // recalculates and applies the discount at checkout, using the
      // guest's real selected dates, not anything read here.
      const promoRows = await sql`
        SELECT id, listing_id, name, discount_type, discount_value, min_nights, start_date, end_date
        FROM listing_promotions
        WHERE listing_id = ANY(${listingIds}) AND is_active = TRUE AND end_date > CURRENT_DATE
        ORDER BY start_date ASC
      `;
      const promotionsByListing = {};
      for (const p of promoRows) {
        if (!promotionsByListing[p.listing_id]) promotionsByListing[p.listing_id] = [];
        promotionsByListing[p.listing_id].push({
          id: p.id,
          name: p.name,
          discountType: p.discount_type,
          discountValue: p.discount_value,
          minNights: p.min_nights,
          startDate: toDateStr(p.start_date),
          endDate: toDateStr(p.end_date),
        });
      }
      filtered.forEach(l => { l.active_promotions = promotionsByListing[l.id] || []; });
    }

    // ---- Host badge ----
    // One aggregate for the whole page, not one per listing: a results
    // page can carry 50 cards from a dozen hosts, and a per-card query
    // would be a dozen round trips for a decoration.
    //
    // Only the three elite rungs are ever sent. Every other host resolves
    // to Rising Host or nothing, and stamping "Rising Host" on a public
    // card tells a guest nothing useful while quietly disparaging a
    // perfectly good property — the absence of a badge is the correct way
    // to say "not yet outstanding". This also means no badge appears at
    // all until listing_reviews exists, which is the honest state.
    //
    // Payout and reviews are summed over a rolling twelve months, the
    // same window _tiers.js's quarterly review uses, so the badge on a
    // card always agrees with the one on the host's own dashboard.
    // ---- Published review ratings ----
    // Only rows that are actually published and not reverted count. A
    // held review must stay invisible in every sense: showing its effect
    // on a listing's average would leak it before the window closes, which
    // is the whole thing double-blind publication exists to prevent.
    try {
      const listingIds = [...new Set(filtered.map(l => l.id).filter(Boolean))];
      if (listingIds.length) {
        const revRows = await sql`
          SELECT listing_id,
                 AVG(hygiene)       AS hygiene,
                 AVG(communication) AS communication,
                 AVG(services)      AS services,
                 AVG(value_rating)  AS value,
                 AVG(location)      AS location,
                 COUNT(*)           AS n
          FROM listing_reviews
          WHERE listing_id = ANY(${listingIds})
            AND published_at IS NOT NULL AND admin_reverted_at IS NULL
            AND hygiene IS NOT NULL -- stay reviews only
          GROUP BY listing_id
        `;
        const byListing = {};
        revRows.forEach(r => {
          // The same weighted score the host ladder uses, so the number a
          // guest sees on a card and the number a badge rests on can never
          // disagree.
          const factors = {
            hygiene: Number(r.hygiene), communication: Number(r.communication),
            services: Number(r.services), value: Number(r.value), location: Number(r.location)
          };
          byListing[r.listing_id] = {
            rating: reviewScore(factors, REVIEW_FACTORS),
            count: Number(r.n) || 0,
            factors
          };
        });
        // ---- Frozen standing ----
        // Read from tier_current, written by the quarterly snapshot. NOT
        // recomputed here: a badge that moved on every page load would
        // contradict the quarterly cadence, and two guests loading the
        // same listing minutes apart could see different badges if a
        // review landed between them.
        //
        // Also far cheaper — this replaced a per-request cutoff
        // computation over every reviewed listing on the platform.
        const standing = {};
        try {
          const cur = await sql`
            SELECT subject_id, tier_key
            FROM tier_current
            WHERE subject_type = 'listing' AND subject_id = ANY(${listingIds})
          `;
          cur.forEach(r => { standing[r.subject_id] = r.tier_key; });
        } catch (err) {
          console.error('standing lookup failed (non-fatal):', err);
        }
        const TIER_LABELS = {};
        PROPERTY_TIERS.forEach(t => { TIER_LABELS[t.key] = t.label; });

        filtered.forEach(l => {
          const r = byListing[l.id];
          l.rating = r ? r.rating : null;
          l.review_count = r ? r.count : 0;
          // Property standing, from the same published-review aggregate
          // the rating came from — so a card's stars and its badge can
          // never rest on different data.
          const stats = r ? { reviewCount: r.count, factors: r.factors } : null;
          // Tier from the frozen snapshot; flags stay live because they are
          // absolute — Spotless and Hidden Treasure describe the listing
          // alone and need no field to rank against.
          const key = standing[l.id] || null;
          const pf = stats ? propertyFlag(stats) : null;
          l.property_tier = key && TIER_LABELS[key] ? { key, label: TIER_LABELS[key] } : null;
          // One badge per stay: a flag only when there is no standing.
          l.property_flag = pf && !l.property_tier ? { key: pf.key, label: pf.label } : null;
        });
      }
    } catch (err) {
      // Ratings are decoration on top of a listing; never block the page.
      console.error('review rating lookup failed (non-fatal):', err);
    }

    try {
      const hostIds = [...new Set(filtered.map(l => l.host_id).filter(Boolean))];
      if (hostIds.length) {
        // Read from tier_current, the quarterly snapshot — the same source
        // as the header badge, so a host sees one badge everywhere and it
        // only moves on a review day. Computing it live here disagreed
        // with the header (different review windows) and ignored the
        // one-rung decay cap.
        const cur = await sql`
          SELECT subject_id, tier_key FROM tier_current
          WHERE subject_type = 'host' AND subject_id = ANY(${hostIds})
        `;
        const byHost = {};
        cur.forEach(r => {
          // EVERY rung is shown, Rising Host upward — a badge is
          // recognition, and withholding it from all but the top three
          // meant almost no host ever carried one. Only a host below the
          // lowest rung (no confirmed payout at all) has none.
          const tier = tierByKey(HOST_TIERS, r.tier_key);
          if (tier) byHost[r.subject_id] = { key: tier.key, label: tier.label, icon: tier.icon };
        });
        filtered.forEach(l => { l.host_tier = byHost[l.host_id] || null; });
      }
    } catch (err) {
      // A badge is decoration. If this fails the listings still render.
      console.error('host tier lookup failed (non-fatal):', err);
    }
    // Host rating and co-host rating (owner, 24 Nov 2026: "show host
    // rating and cohost rating" when comparing). The host's: every published
    // stay review on every home they own. A co-host's: every published stay
    // review on the homes they co-host, whoever owns them. Same weighted
    // score as a listing's stars. Names are first names only.
    try {
      const hostIds = [...new Set(filtered.map(l => l.host_id).filter(Boolean))];
      const ids = filtered.map(l => l.id).filter(Boolean);
      if (hostIds.length) {
        const score = (r) => reviewScore({ hygiene: Number(r.hygiene), communication: Number(r.communication), services: Number(r.services), value: Number(r.value), location: Number(r.location) }, REVIEW_FACTORS);
        const hr = await sql`
          SELECT l.host_id, AVG(r.hygiene) AS hygiene, AVG(r.communication) AS communication, AVG(r.services) AS services,
                 AVG(r.value_rating) AS value, AVG(r.location) AS location, COUNT(*) AS n
          FROM listing_reviews r JOIN listings l ON l.id = r.listing_id
          WHERE l.host_id = ANY(${hostIds}) AND r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL AND r.hygiene IS NOT NULL
          GROUP BY l.host_id`;
        const byHost = {}; hr.forEach(r => { byHost[r.host_id] = { rating: Number(score(r).toFixed(2)), count: Number(r.n) || 0 }; });
        let co = [];
        try {
          co = await sql`
            WITH mine AS (
              SELECT l.id AS listing_id, c.cohost_guest_id
              FROM listings l JOIN cohosts c ON c.host_id = l.host_id
              WHERE l.id = ANY(${ids}) AND c.status = 'active' AND c.cohost_guest_id IS NOT NULL AND l.id = ANY(c.listing_ids)
            )
            SELECT m.listing_id, m.cohost_guest_id,
                   COALESCE(NULLIF(btrim(to_jsonb(g)->>'first_name'), ''), split_part(btrim(COALESCE(to_jsonb(g)->>'name', '')), ' ', 1)) AS first_name,
                   AVG(r.hygiene) AS hygiene, AVG(r.communication) AS communication, AVG(r.services) AS services,
                   AVG(r.value_rating) AS value, AVG(r.location) AS location, COUNT(r.listing_id) AS n
            FROM mine m
            JOIN guests g ON g.id = m.cohost_guest_id
            LEFT JOIN cohosts c2 ON c2.cohost_guest_id = m.cohost_guest_id AND c2.status = 'active'
            LEFT JOIN listing_reviews r ON r.listing_id = ANY(c2.listing_ids)
                 AND r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL AND r.hygiene IS NOT NULL
            GROUP BY m.listing_id, m.cohost_guest_id, first_name`;
        } catch (e) { co = []; }
        const coBy = {};
        co.forEach(r => { (coBy[r.listing_id] = coBy[r.listing_id] || []).push({ name: r.first_name || 'Co-host', count: Number(r.n) || 0, rating: Number(r.n) > 0 ? Number(score(r).toFixed(2)) : null }); });
        filtered.forEach(l => {
          const h = byHost[l.host_id];
          l.host_rating = h ? h.rating : null; l.host_review_count = h ? h.count : 0;
          l.cohosts = coBy[l.id] || [];
        });
      }
    } catch (err) { console.error('host rating lookup failed (non-fatal):', err); }
    // Each property's host cancellation rate, last 12 months (_cancellations.js).
    try {
      const rates = await require('./_cancellations').listingCancelRates(sql, filtered.map(l => l.id));
      filtered.forEach(l => { const x = rates[l.id] || { rate: 0, bookings: 0 }; l.host_cancel_rate = x.rate; l.host_cancel_bookings = Number(x.bookings) || 0; });
    } catch (err) { /* left out: the card then shows nothing rather than a made-up 0% */ }
    // Homes Aerva cannot take bookings for yet (_aerva-gstins.js): in a state
    // where Aerva has no GSTIN and the host has none either. Left out until
    // Aerva registers there (or the host adds their GSTIN for that state).
    try {
      const blocked = await require('./_aerva-gstins').blockedIds(sql, filtered);
      if (blocked.size) for (let i = filtered.length - 1; i >= 0; i--) if (blocked.has(Number(filtered[i].id))) filtered.splice(i, 1);
    } catch (err) { console.error('GST state check skipped (non-fatal):', err.message); }
    // host_id is internal — never send it to a browser.
    // Smaller layouts of the home, cleaned (_pricing.js layoutsOf): [] when none.
    { const { layoutsOf } = require('./_pricing'); filtered.forEach(l => { try { l.layouts = l.property_type === 'Resort' ? [] : layoutsOf(l); } catch (e) { l.layouts = []; } }); }
    filtered.forEach(l => { delete l.host_id; });

    await attachLikeCounts(filtered);
    filtered.forEach(publicLocation);
    // The guest service fee rate in force now for each listing's type, for
    // the price estimate shown before the server's quote (_rates.js).
    try {
      const R = require('./_rates');
      const now = await R.currentRates(sql);
      filtered.forEach(l => { l.guest_fee_rate = now.guest[R.rateType(l)]; });
    } catch (err) { /* the estimate falls back to the starting rate */ }
    return res.status(200).json({ listings: filtered });
  } catch (err) {
    console.error('get-listings error:', err);
    return res.status(500).json({ error: 'Could not load homes right now. Please try again.' });
  }
};

// For tests and tooling: the pieces the handler above is built from.
module.exports.runReviewSweep = runReviewSweep;
module.exports.runTierSnapshot = runTierSnapshot;
module.exports.standingGoingInto = standingGoingInto;
module.exports.JOBS = JOBS;
module.exports.publicLocation = publicLocation;
