// The Aerva mark on every email (api/_email-shell.js, owner 14 Nov 2026):
// requiring it brands everything this process sends.
require('./_email-shell');
// /api/host-listings.js
// Returns every listing belonging to the logged-in guest's linked host
// account — pending, approved, and rejected, so the dashboard can show
// real status, not just what's live to guests. Requires a valid
// guest-session token (the single login used across the whole site — see
// guest-auth.js / guest-phone-auth.js), sent as:
//   Authorization: Bearer <sessionToken>
//
// A guest who hasn't listed a property yet simply has no linked host
// account (guests.host_id is null) — that's not an error, it just means
// an empty list, same as a brand-new account.
//
//   GET  — as above, now also returns `verification`: the host's
//          PAN/Aadhaar/bank verification status, plus their name/phone
//          for the profile's Personal Details tab. Each booking now
//          includes its deposit fields (amount, status, release date,
//          any dispute already raised).
//   POST { panNumber?, panDocumentUrl? } — submits PAN, once ever. Like
//          Aadhaar below, this is permanently locked the moment a PAN
//          document exists on file, regardless of the review outcome —
//          contact support for any change after that, never a silent
//          self-service overwrite of identity documents.
//   POST { aadhaarDocumentUrl? } — submits Aadhaar, once ever — same
//          "permanently locked once submitted" rule as PAN above. This
//          used to allow a resubmit after a rejection; it no longer does,
//          to match PAN's stricter policy.
//   POST { bankAccountNumber?, bankIfsc?, bankAccountHolderName? } —
//          unlike PAN/Aadhaar, bank details CAN be changed anytime,
//          because a host's payout account can legitimately change. But
//          changing it is exactly the kind of action a compromised
//          account would take, so a change here re-triggers review of
//          everything: bank_status resets to pending_review as usual,
//          and if PAN/Aadhaar were already submitted, THEIR status also
//          resets to pending_review (same document, freshly re-checked)
//          rather than staying "verified" through an unrelated-looking
//          payout change.
//   POST { hostName?, hostPhone? } — updates the host's own profile
//          name/phone (Personal Details tab). Not identity-sensitive the
//          way PAN/Aadhaar/bank are, so no re-verification triggered.
//   POST { raiseDispute: { orderId, reason } } — flags a concern on one
//          of this host's bookings' held security deposits, before it
//          would otherwise auto-refund to the guest 7 days after
//          checkout. Only works while deposit_status is still 'held' and
//          the release date hasn't passed. See get-pending-listings.js's
//          resolveDispute mode for how an admin follows up.
//   POST { cancelBooking: { orderId, reason } } — cancels a paid booking
//          and refunds the guest in full, but ONLY if check-in is more
//          than 48 hours away. Within that window, the host cannot
//          cancel through this endpoint at all — the guest is protected
//          regardless of the host's reason.
//   POST { buyCouponOrder: { bookingId, amount } } — step 1 of issuing a
//          compensation coupon: creates a Razorpay order for the HOST to
//          pay Aerva (not a guest payment). bookingId must be one of this
//          host's own orders — the coupon is tied to that booking's guest.
//   POST { verifyCouponPayment: { couponId, razorpay_order_id,
//          razorpay_payment_id, razorpay_signature } } — step 2: confirms
//          the host's payment actually succeeded (never trusts the
//          browser's word alone), then activates the coupon, generates
//          its real code, and emails it to the guest. 3-month validity,
//          redeemable on any listing platform-wide.
//   POST { cancelWithCoupon: { orderId } } — cancels a booking to make
//          room for a bigger one, but ONLY if an active coupon already
//          exists for that exact booking (see buyCouponOrder above) —
//          the coupon has to be bought and confirmed FIRST. Same 48-hour
//          check-in cutoff as cancelBooking.

require('./_env'); // production vs UAT safety rails — must load first
const { helpLine } = require('./_help-link');
const { isValidPan, PAN_ERROR } = require('./_tds');
const bankCheck = require('./_bank-check');
const idVerify = require('./_id-verify');
const { neon } = require('@neondatabase/serverless');
const Razorpay = require('razorpay');
const { verifyToken, createToken } = require('./_approval-token');
const { submissionOpen, REVIEW_WINDOW_DAYS } = require('./_review-policy');
const { GUEST_FACTORS, reviewScore } = require('./_tiers');
const { openFlagsForHost } = require('./_compliance');
const { buildProfile, answeredQuestions } = require('./_profiles');
const { DEFAULT_TIMEZONE, localTodayIn } = require('./_timezones');
const { findNameClashInPincode, nameClashMessage } = require('./_listing-rules');
const { isAccountDeleted, isSessionRevoked } = require('./_accounts');
const { logAudit } = require('./_audit-log');
const { refundSubunitForInr } = require('./_currency');
const { verifyRazorpaySignature } = require('./_razorpay-verify');
const { COUPON_RELEASE_DELAY_MINUTES, sendCouponEmail } = require('./_coupons');
const { loadPayoutSummary } = require('./_payouts');
const cohostCoupon = require('./_cohost-coupon');
const { safeRefund, refundAcrossPayments, hasChangePayments, groupPaymentsOf } = require('./_refunds');
const { respondChange } = require('./_booking-changes');
const { respondDispute } = require('./_stay-disputes');
const { hoursUntilCheckIn, hoursUntilCheckInTime, paidByOrderRow, dateStr } = require('./_booking-rules');
const { executePolicyCancellation, returnCouponValue, hostCancellationsLastYear, HOST_CANCELLATIONS_PER_YEAR, HOST_DECISION_TIMEOUT_HOURS, claimForCancellation, releaseClaim, claimRequest, unclaimRequest, hostOption, postThreadMessage, REASON_LABELS, depositStillHeld, guestGetsBackFor, clearUnsentPayouts } = require('./_cancellations');
const { validatePhoneNumber, normalizeToE164 } = require('./_phone-validation');
const { countRecentAttempts, getClientIp } = require('./_rate-limit');
const crypto = require('crypto');
const { sanitizeBody } = require('./_plain-text');
const { AGREEMENT_VERSION, HOST_AGREEMENT_VERSION } = require('./_agreements');
const { requestContext } = require('./_audit-log');
const { encryptField, decryptField, maskPan, maskAccount, maskGstin, encryptionReady } = require('./_secure-fields');
const { COHOST_PERMISSIONS, FULL_ONLY, ALWAYS_LABEL, cleanPermissions, cleanEmail, resolveActingHost, cohostCan,
        cohostHasListing, describeAccess, inviteToken, readInviteToken, emailCohostInvite, cohostDetailsMissing, DETAILS_REQUIRED_MESSAGE,
        cohostManageToken } = require('./_cohosts');

const sql = neon(process.env.DATABASE_URL);
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});
const CANCELLATION_CUTOFF_HOURS = 48;

// What a cancelled booking took away from the host (their share, after
// co-hosts). Host cancellation: the whole payout. Guest cancellation: the
// host keeps payout_amount (already reduced to what they still get), so
// only the refunded part is lost. The original payout isn't stored; under
// the split in _cancellations.js (splitRow) the host keeps (100 − P)% of
// it, which gives it back from the current figure.
function notEarnedFor(b, byGuest) {
  if (!(b.status === 'cancelled' || b.status === 'refunded')) return 0;
  const now = Math.max(0, Number(b.payout_amount) || 0);
  const coShare = Math.max(0, Number(b.cohost_share) || 0);
  if (!byGuest) return Math.max(0, Math.round(now - coShare));
  const p = Math.max(0, Math.min(100, Number(b.refund_percent) || 0));
  let original;
  if (p === 0) original = now;
  else if (p < 100) original = now * 100 / (100 - p);
  else {
    // Full refund: nothing kept, so work it out from the booking itself.
    const subtotal = Math.max(0, Number(b.subtotal) || 0);
    original = Math.round(subtotal - subtotal * (Number(b.commission_rate) || 0) / 100);
  }
  // Co-host shares were scaled the same way, so the host's own part of
  // the loss is in the same proportion.
  const hostPart = now > 0 ? Math.max(0, (now - coShare) / now) : 1;
  return Math.max(0, Math.round((original - now) * hostPart));
}

// Same Resend pattern used everywhere else in this codebase (see
// guest-auth.js, submit-listing.js, approve-listing.js) — never throws;
// a failed notification email shouldn't undo a cancellation that's
// already happened and already been refunded.
// Reasons a host may give for cancelling (the guest is informed the reason).
const HOST_CANCEL_REASONS = {
  property_unavailable: 'Property unavailable (repairs or damage)',
  double_booking: 'Double booking',
  safety: 'Safety concern at the property',
  environmental: 'Environmental hazard (flood, fire, landslide or similar)',
  emergency: 'Personal or family emergency',
  government: 'Government order or travel restriction',
  other: 'Other'
};
// Reasons a guest may give when asking the host to accept a cancellation.
const GUEST_CANCEL_REASONS = {
  environmental: 'Environmental hazard (flood, fire, landslide or similar)',
  life_threatening: 'Life-threatening situation',
  emergency: 'Medical or family emergency',
  travel_restriction: 'Government order or travel restriction'
};

async function sendCancellationEmail(order, opts = {}){
  if (!process.env.RESEND_API_KEY) {
    console.error('RESEND_API_KEY not set — guest will not receive a cancellation notice.');
    return;
  }
  const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // An experience is not a "stay", and its stored end date is the day after its last day.
  const isExp = order.order_type === 'experience';
  const what = isExp ? 'booking' : 'stay';
  const nice = require('./_booking-rules').niceDay;
  const lastDay = isExp && order.departure ? new Date(new Date(require('./_booking-rules').dateStr(order.departure) + 'T00:00:00Z').getTime() - 86400000).toISOString().slice(0, 10) : order.departure;
  const when = isExp && lastDay <= require('./_booking-rules').dateStr(order.arrival) ? esc(nice(order.arrival))
    : `${esc(nice(order.arrival) || order.arrival)} – ${esc(nice(lastDay) || lastDay)}`;
  const lead = opts.guestRequested
    ? `Your host has accepted your request to cancel your ${what} at <strong>${esc(order.suite_name)}</strong> (${when}).`
    : `Your host has cancelled your ${what} at <strong>${esc(order.suite_name)}</strong> (${when}).`;
  const html = `
    <div style="font-family:sans-serif; max-width:480px;">
      <h2 style="font-family:Georgia,serif;">Your booking has been cancelled</h2>
      <p>${lead}</p>
      ${opts.reasonLabel ? `<p><strong>Reason:</strong> ${esc(opts.reasonLabel)}${opts.details ? ' — ' + esc(opts.details) : ''}</p>` : ''}
      <p>${opts.allCredit ? `Everything you paid for this booking — ₹${Number(opts.allCredit).toLocaleString('en-IN')}, including GST and Aerva’s service fee — is held for you as Aerva credit: use it on another stay or experience, or have it refunded to your original payment method at any time from My Bookings (see the separate email). Any security deposit has been refunded to your original payment method.` : opts.feeCredit ? `Your payment has been refunded to your original payment method, apart from Aerva’s service fee of ₹${Number(opts.feeCredit).toLocaleString('en-IN')}, which is held for you as Aerva credit: it is taken off your next Aerva booking, or refunded to you in full if you decide not to book again (see the separate email).` : opts.creditBack ? 'What you paid at checkout has been refunded to your original payment method.' : (String(order.charge_currency || 'INR') !== 'INR' ? 'Your payment has been refunded to your original payment method, including Aerva’s service fee.' : 'Your payment has been refunded to your original payment method, except Aerva’s service fee.')}${opts.creditBack ? ` The ₹${Number(opts.creditBack).toLocaleString('en-IN')} you paid with Aerva credit is back on your credit (My Bookings).` : ''} It should appear within 5–7 business days, depending on your bank.</p>
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">${helpLine({ order: order.id }, 'Questions about this cancellation?')}</p>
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
      to: order.guest_email,
      subject: `Your Aerva booking at ${order.suite_name} has been cancelled`,
      html
    })
  });
  if (!res.ok) {
    let detail;
    try { detail = await res.json(); } catch { detail = { message: res.statusText }; }
    console.error('Resend send failed (cancellation notice):', res.status, detail);
  }
}

// sendCouponEmail now lives in _coupons.js (shared with the automatic release).
const SITE_BASE = 'https://aerva.in';
const TWO_YEARS_MS = 2 * 365 * 24 * 60 * 60 * 1000;

// Returns { guestId, payload } (payload is needed for isSessionRevoked), or null.
function requireGuestId(req) {
  const authHeader = req.headers['authorization'] || '';
  const sessionToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const payload = sessionToken ? verifyToken(sessionToken) : null;
  if (!payload || payload.action !== 'guest-session' || !payload.listingId) return null;
  return { guestId: payload.listingId, payload }; // generically-named token field — see host-auth.js note
}


// ---- Unblocking part of a stored block range ----
// listing_blocked_dates stores one row per blocked RANGE, with end_date
// EXCLUSIVE (a single night on 15 Sep is stored 15 Sep -> 16 Sep; see how
// host-status.html sends nextDayStr(endInclusive) to bulkBlockRange).
// Freeing up part of that range therefore isn't a delete — it's a trim,
// or a split into two rows when the freed dates sit in the middle.
// Deleting the whole row instead, which is what used to happen, quietly
// reopened nights the host never asked to reopen.
//
// [from, to) is the half-open range being freed, matching the storage
// convention so the comparisons stay consistent.
// ---- Splitting a listing-level block into per-room blocks ----
// For a resort, every room is its own inventory. A block row with
// room_id NULL on a resort means "every room" — but the moment a host
// wants to free ONE room's night, that single row can't express it.
// So before acting on a NULL row for a specific room, the row is
// exploded into one identical row per room, the NULL row is deleted,
// and the action proceeds on just the requested room's copy. The other
// rooms end up exactly as blocked as they were, in their own rows.
//
// Returns the id of the row to act on: the original id if nothing
// needed splitting (a room-level row, a non-resort listing, or a
// request with no room), else the new row for the requested room.
async function resolveBlockRowForRoom(sql, rowId, roomId) {
  if (!roomId) return rowId;
  const rows = await sql`SELECT id, listing_id, room_id, start_date, end_date, reason, source_feed_id FROM listing_blocked_dates WHERE id = ${rowId}`;
  const row = rows[0];
  // Dates imported from another site's calendar belong to that feed: the
  // next sync replaces them wholesale. Splitting them into rows without
  // source_feed_id would turn them into permanent manual blocks.
  if (row && row.source_feed_id != null) return null;
  if (!row || row.room_id !== null) return rowId;

  const rooms = await sql`SELECT id FROM listing_rooms WHERE listing_id = ${row.listing_id} ORDER BY id ASC`;
  if (!rooms.length) return rowId; // not a resort — a NULL row is the only kind there is

  let targetId = null;
  for (const room of rooms) {
    const inserted = await sql`
      INSERT INTO listing_blocked_dates (listing_id, room_id, start_date, end_date, reason)
      VALUES (${row.listing_id}, ${room.id}, ${row.start_date}, ${row.end_date}, ${row.reason})
      RETURNING id
    `;
    if (Number(room.id) === Number(roomId)) targetId = inserted[0].id;
  }
  await sql`DELETE FROM listing_blocked_dates WHERE id = ${row.id}`;
  // If the requested room somehow isn't on this listing, there's nothing
  // of it to act on; the split still stands, since it's a pure
  // re-expression of the same block.
  return targetId;
}

async function unblockRangeFromRow(sql, rowId, from, to) {
  const rows = await sql`SELECT id, listing_id, room_id, start_date, end_date, reason, source_feed_id FROM listing_blocked_dates WHERE id = ${rowId}`;
  const row = rows[0];
  // Imported (calendar-sync) rows are never trimmed or split here — see
  // resolveBlockRowForRoom.
  if (!row || row.source_feed_id != null) return;

  const rowStart = new Date(row.start_date).toISOString().slice(0, 10);
  const rowEnd = new Date(row.end_date).toISOString().slice(0, 10);

  const keepLeft = from > rowStart;   // block survives before the freed part
  const keepRight = to < rowEnd;      // block survives after it

  if (!keepLeft && !keepRight) {
    // Freed range covers the whole row.
    await sql`DELETE FROM listing_blocked_dates WHERE id = ${row.id}`;
    return;
  }
  if (keepLeft && keepRight) {
    // Freed range is in the MIDDLE — shorten this row to the left piece
    // and insert a second row for the right piece.
    await sql`UPDATE listing_blocked_dates SET end_date = ${from}::date WHERE id = ${row.id}`;
    await sql`
      INSERT INTO listing_blocked_dates (listing_id, room_id, start_date, end_date, reason)
      VALUES (${row.listing_id}, ${row.room_id}, ${to}::date, ${rowEnd}::date, ${row.reason})
    `;
    return;
  }
  if (keepLeft) {
    await sql`UPDATE listing_blocked_dates SET end_date = ${from}::date WHERE id = ${row.id}`;
  } else {
    await sql`UPDATE listing_blocked_dates SET start_date = ${to}::date WHERE id = ${row.id}`;
  }
}

// An imported (calendar-sync) block overlapping [from, to), with the
// linked calendar's name — or null.
async function importedBlockCovering(sql, listingId, roomId, from, to) {
  const rows = await sql`
    SELECT b.id, b.reason, f.name AS feed_name FROM listing_blocked_dates b
    LEFT JOIN calendar_feeds f ON f.id = b.source_feed_id
    WHERE b.listing_id = ${listingId} AND (b.room_id = ${roomId || null} OR b.room_id IS NULL)
      AND b.start_date < ${to}::date AND b.end_date > ${from}::date
      AND b.source_feed_id IS NOT NULL
    LIMIT 1
  `.catch(() => []);
  return rows[0] || null;
}
function importedBlockMessage(row) {
  const site = row && row.feed_name ? row.feed_name : 'another site';
  return `These dates are booked on ${site}. Free them on ${site} and they reopen here at the next sync.`;
}
function dayAfterStr(ymd) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// ======================================================================
// Co-hosts
// ======================================================================

// Every action a co-host may ever take on a host's side, what it needs,
// and how to find the listing it touches. Anything not listed here is
// refused to a co-host outright — that is what keeps bank details,
// payouts, verification, coupons and co-host management out of reach.
const COHOST_ACTIONS = {
  // POST body keys
  bulkBlockRange:     { perm: 'rates', listingFrom: b => b.listingId },
  unblockRange:       { perm: 'rates', listingFrom: b => b.listingId },
  toggleBlockedDate:  { perm: 'rates', listingFrom: b => b.listingId },
  addPromotion:       { perm: 'rates', listingFrom: b => b.listingId },
  removePromotionRun: { perm: 'rates', listingFrom: b => b.listingId },
  removePromotion:    { perm: 'rates', promotionFrom: b => b.promotionId },
  removePromotionDay: { perm: 'rates', promotionFrom: b => b.promotionId },
  cancelBooking:      { perm: 'cancel', orderFrom: b => b.orderId },
  cancelWithCoupon:   { perm: 'cancel', orderFrom: b => b.orderId },
  buyCouponOrder:     { perm: 'cancel', orderFrom: b => b.bookingId },
  respondCancellationRequest: { perm: 'cancel', requestFrom: b => b.requestId },
  respondBookingChange: { perm: 'cancel', changeFrom: b => b.changeId },
  respondStayDispute: { perm: 'cancel', disputeFrom: b => b.disputeId },
  verifyCouponPayment:{ perm: 'cancel', couponFrom: b => b.couponId },
  raiseDispute:       { perm: 'deposits', orderFrom: b => b.orderId },
  reviewGuest:        { perm: 'review_guests', orderFrom: b => b.orderId }
};

function cohostDenied(res, msg) {
  res.status(403).json({ error: msg || 'Your co-host access does not include this.' });
  return null;
}

// Decides a co-host request before any host code runs: who they are
// helping, whether this action is allowed at all, whether their access
// covers it, and whether the listing is one of theirs. Then trims
// everything the response would otherwise show to what they may see.
async function cohostGate(req, res, accountId) {
  const ctx = await resolveActingHost(sql, accountId, req.query.actingHost);
  // cohostEnded tells the page to leave co-host mode by itself (aerva-cohost.js).
  if (!ctx) { res.status(403).json({ error: 'You are not a co-host for this host, or your access has ended.', cohostEnded: true }); return null; }
  // Nothing may be done for the host until the co-host's own details are in.
  const missing = await cohostDetailsMissing(sql, accountId, ctx.hostId);
  if (missing.length) { res.status(403).json({ error: DETAILS_REQUIRED_MESSAGE, detailsRequired: true, missing }); return null; }

  let perm = null;
  let listingId = null;
  let mode = null;
  if (req.method === 'GET') {
    const q = req.query || {};
    if (q.analytics === '1') { perm = 'analytics'; mode = 'analytics'; }
    else if (q.statusCalendar === '1') { perm = 'status'; mode = 'statusCalendar'; }
    // The co-host's own cancellation-coupon deductions (never the host's).
    else if (q.myPenalties === '1') { perm = 'cancel'; mode = 'myPenalties'; }
    else if (q.cancellationRequests === '1') { perm = 'cancel'; mode = 'cancellationRequests'; }
    else if (q.emergencyActions === '1') { perm = 'cancel'; mode = 'emergencyActions'; }
    else if (q.bookingChanges === '1') { perm = 'cancel'; mode = 'bookingChanges'; }
    else if (q.hostCancelPreview !== undefined) {
      perm = 'cancel'; mode = 'hostCancelPreview';
      const o = await sql`SELECT listing_id FROM orders WHERE id = ${Number(q.hostCancelPreview) || 0}`;
      listingId = o[0] ? o[0].listing_id : -1;
    }
    else if (q.guestReviewsForConversation !== undefined) {
      perm = 'bookings'; mode = 'guestProfile';
      const c = await sql`SELECT listing_id FROM conversations WHERE id = ${Number(q.guestReviewsForConversation) || 0}`;
      listingId = c[0] ? c[0].listing_id : -1;
    }
    else if (q.guestProfileForOrder !== undefined) {
      perm = 'bookings'; mode = 'guestProfile';
      const o = await sql`SELECT listing_id FROM orders WHERE id = ${Number(q.guestProfileForOrder) || 0}`;
      listingId = o[0] ? o[0].listing_id : -1;
    }
    // bookingsPeriod is part of the dashboard, not a mode of its own: it
    // only narrows which bookings come back, and trimForCohost still cuts
    // them to this co-host's own listings. Left out of this list, a
    // co-host clicking a month on the chart would be refused outright.
    else if (Object.keys(q).every(k => k === 'actingHost' || k === 'bookingsPeriod')) { mode = 'dashboard'; }
    else return cohostDenied(res);
  } else if (req.method === 'POST') {
    const body = req.body || {};
    const key = Object.keys(COHOST_ACTIONS).find(k => body[k]);
    if (!key || Object.keys(body).length !== 1) return cohostDenied(res);
    const rule = COHOST_ACTIONS[key];
    const payload = body[key] || {};
    perm = rule.perm; mode = key;
    if (rule.listingFrom) listingId = Number(rule.listingFrom(payload)) || -1;
    if (rule.orderFrom) {
      const o = await sql`SELECT listing_id FROM orders WHERE id = ${Number(rule.orderFrom(payload)) || 0}`;
      listingId = o[0] ? o[0].listing_id : -1;
    }
    if (rule.requestFrom) {
      const rr = await sql`SELECT o.listing_id FROM cancellation_requests r JOIN orders o ON o.id = r.order_id WHERE r.id = ${Number(rule.requestFrom(payload)) || 0}`;
      listingId = rr[0] ? rr[0].listing_id : -1;
    }
    if (rule.disputeFrom) {
      const dr = await sql`SELECT o.listing_id FROM stay_disputes d JOIN orders o ON o.id = d.order_id WHERE d.id = ${Number(rule.disputeFrom(payload)) || 0}`;
      listingId = dr[0] ? dr[0].listing_id : -1;
    }
    if (rule.changeFrom) {
      const cr = await sql`SELECT o.listing_id FROM booking_changes c JOIN orders o ON o.id = c.order_id WHERE c.id = ${Number(rule.changeFrom(payload)) || 0}`;
      listingId = cr[0] ? cr[0].listing_id : -1;
    }
    if (rule.couponFrom) {
      const cr = await sql`SELECT o.listing_id FROM coupons c JOIN orders o ON o.id = c.source_order_id WHERE c.id = ${Number(rule.couponFrom(payload)) || 0}`;
      listingId = cr[0] ? cr[0].listing_id : -1;
    }
    if (rule.promotionFrom) {
      const pr = await sql`SELECT listing_id FROM listing_promotions WHERE id = ${Number(rule.promotionFrom(payload)) || 0}`;
      listingId = pr[0] ? pr[0].listing_id : -1;
    }
  } else {
    return cohostDenied(res);
  }

  if (perm && !cohostCan(ctx, perm)) return cohostDenied(res);
  if (listingId !== null && !cohostHasListing(ctx, listingId)) {
    return cohostDenied(res, 'That listing is not one you co-host.');
  }

  if (req.method === 'POST') {
    await logAudit(sql, {
      action: 'cohost_action', success: true, actorType: 'cohost', actorIdentifier: String(accountId),
      targetType: 'host', targetId: ctx.hostId, metadata: { mode, listingId, cohostId: ctx.cohostId }
    });
  }

  // The co-host's own money, looked up now because the trim below runs
  // synchronously inside res.json.
  await loadCohostMoney(ctx, accountId, mode);

  // Trim the answer to what this co-host may see.
  const originalJson = res.json.bind(res);
  res.json = (body) => originalJson(trimForCohost(ctx, mode, body));
  return { ctx };
}

function cohostManageLink(listingId, cohostRowId) {
  return `${SITE_BASE}/manage-listing.html?token=${cohostManageToken(listingId, cohostRowId)}`;
}

// A co-host never sees the host's money: not the payout, the commission,
// what the guest paid, what a cancellation cost the host, the bank or TDS.
// They see their OWN share only. These keys are removed from every
// co-host response, however deep they sit; the modes below also rebuild
// their rows from an allowlist, so a column added later stays out.
const HOST_MONEY_KEYS = new Set([
  'payout', 'payout_amount', 'payoutAmount', 'hostPayout', 'host_payout', 'net', 'gross', 'earned',
  'commission', 'commission_amount', 'commission_rate', 'commissionAmount', 'commissionRate',
  'subtotal', 'gst', 'total', 'discount_amount', 'guest_service_fee', 'serviceFee',
  'not_earned', 'notEarned', 'deposit_resolution_amount', 'depositResolutionAmount',
  'free_cancel_fee', 'free_cancel_gst', 'free_cancel_commission',
  'refund_amount_subunit', 'cohost_share', 'coupon_cost', 'verification'
]);
const HOST_MONEY_PREFIX = /^(bank|tds|pan)([A-Z_]|$)/;
function stripHostMoney(v, keep) {
  if (Array.isArray(v)) return v.map(x => stripHostMoney(x, keep));
  if (!v || typeof v !== 'object' || v instanceof Date) return v;
  const out = {};
  for (const k of Object.keys(v)) {
    if ((HOST_MONEY_KEYS.has(k) || HOST_MONEY_PREFIX.test(k)) && !(keep && keep.has(k))) continue;
    out[k] = stripHostMoney(v[k], keep);
  }
  return out;
}
const pickKeys = (o, keys) => { const out = {}; for (const k of keys) if (o && o[k] !== undefined) out[k] = o[k]; return out; };

// The same buckets the ?analytics=1 query groups by, so a co-host's share
// lines up with each row they are shown.
const shareBucketKey = (r) => [r.month, r.stayMonth, r.listingId, r.bucket, r.status].join('|');

// The co-host's own money, for the trim: their share of each booking
// (order_cohost_shares) and the guest coupons THEY paid for when they
// cancelled. Fail-safe: before the co-host tables exist everything is 0.
// ---- Where a booking's payout stands (owner, 9 Nov 2026) ----
// The guest has paid for every confirmed booking; the payout goes the day
// after check-in (_payouts.js runAutoPayouts). So a booking's payout is:
//   'due'       not sent yet — due the day after check-in, or the payout
//               row's arriving_by when it has one ('due' / 'processing');
//   'sent'      the payout row (payouts.status 'sent'): date, bank reference;
//   'on_hold'   the rest of it is held while a guest's request is open
//               (orders.payout_rest_held_at);
//   'failed'    the bank refused it (payouts.status 'failed'; Aerva retries);
//   'cancelled' the booking was cancelled and nothing was paid out.
// One payout row per payee per booking (idx_payouts_once_per_kind).
// `who` is { hostId } for the host, or { payeeGuestId } for a co-host's own.
async function loadPayoutRows(sql, ids, who) {
  const out = new Map();
  if (!ids || !ids.length) return out;
  const rows = who.payeeGuestId
    ? await sql`SELECT order_id, status, reference, to_char(arriving_by, 'YYYY-MM-DD') AS arriving_by,
                       to_char(sent_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS sent_on, tds, tds_rate, net, gross, failure_reason
                FROM payouts WHERE order_id = ANY(${ids}) AND payee_type = 'cohost' AND payee_guest_id = ${who.payeeGuestId}
                  AND COALESCE(to_jsonb(payouts)->>'kind', 'booking') = 'booking'`
    : await sql`SELECT order_id, status, reference, to_char(arriving_by, 'YYYY-MM-DD') AS arriving_by,
                       to_char(sent_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS sent_on, tds, tds_rate, net, gross, failure_reason
                FROM payouts WHERE order_id = ANY(${ids}) AND payee_type = 'host' AND host_id = ${who.hostId || 0}
                  AND COALESCE(to_jsonb(payouts)->>'kind', 'booking') = 'booking'`;
  rows.forEach(r => out.set(Number(r.order_id), r));
  return out;
}
// The day each booking's payout falls due, and whether its rest is held.
async function loadPayoutDue(sql, ids) {
  const out = new Map();
  if (!ids || !ids.length) return out;
  const rows = await sql`SELECT id, to_char(arrival + 1, 'YYYY-MM-DD') AS due_on,
                                (to_jsonb(orders)->>'payout_rest_held_at') IS NOT NULL AS held
                         FROM orders WHERE id = ANY(${ids})`;
  rows.forEach(r => out.set(Number(r.id), { dueOn: r.due_on, held: !!r.held }));
  return out;
}
// A listing's FIRST stay arriving on or after the check-in promise date is
// paid after that guest's check-out (_checkin-promise.js payoutHolds), not
// the day after check-in: its due day is the check-out day. id → 'YYYY-MM-DD'.
async function firstStayPayoutDays(sql, ids) {
  const out = new Map();
  try {
    if (!ids || !ids.length) return out;
    const holds = await require('./_checkin-promise').payoutHolds(sql, ids);
    const first = [...holds.entries()].filter(([, why]) => /first stay at this listing/.test(String(why))).map(([id]) => Number(id));
    // Held for another reason (a report on arrival, the listing being checked): no day to promise.
    out.waiting = new Set([...holds.entries()].filter(([, why]) => !/first stay at this listing/.test(String(why))).map(([id]) => Number(id)));
    if (!first.length) return out;
    (await sql`SELECT id, to_char(departure, 'YYYY-MM-DD') AS d FROM orders WHERE id = ANY(${first})`).forEach(r => out.set(Number(r.id), r.d));
  } catch (e) { /* the usual day stands */ }
  return out;
}
// 'YYYY-MM-DD' that is a date on the calendar ('2026-13-45' reached the
// database and came back as a server error).
function isRealDate(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(v + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === v;
}
// b: { status, payout_day (the day after check-in), payout_held }; row: that
// payee's payout row.
function payoutStatusFor(b, row) {
  const none = { payout_status: null, payout_due_on: null, payout_sent_on: null, payout_reference: null };
  const cancelled = b.status === 'cancelled' || b.status === 'refunded';
  // TDS and what reaches the bank (owner, 22 Nov 2026: the host saw only
  // the amount before TDS). From the payout row once there is one.
  if (row && row.net != null) { none.payout_tds = Number(row.tds) || 0; none.payout_tds_rate = row.tds_rate != null ? Number(row.tds_rate) : null; none.payout_net = Number(row.net); }
  if (b.status === 'paid' && b.payout_held) return { ...none, payout_status: 'on_hold' };
  if (row && row.status === 'sent') {
    return { ...none, payout_status: 'sent', payout_sent_on: row.sent_on || null, payout_reference: row.reference || null };
  }
  // The bank refused the last attempt: the row goes back to due with the
  // reason. Shown as failed, so the host knows to check their bank details.
  if (b.status === 'paid' && row && row.status === 'due' && /^Last attempt:/.test(String(row.failure_reason || ''))) return { ...none, payout_status: 'failed' };
  if (cancelled) return { ...none, payout_status: 'cancelled' };
  if (b.status !== 'paid') return none;
  if (row && row.status === 'failed') return { ...none, payout_status: 'failed' };
  return { ...none, payout_status: 'due', payout_due_on: (row && row.arriving_by) || b.payout_day || null };
}
// The same, in Today's camelCase.
const camelPayout = (p) => ({ payoutStatus: p.payout_status, payoutDueOn: p.payout_due_on, payoutSentOn: p.payout_sent_on, payoutReference: p.payout_reference });

async function loadCohostMoney(ctx, accountId, mode) {
  ctx.shareByOrder = new Map();
  ctx.shareByBucket = new Map();
  ctx.sharePaidByBucket = new Map();
  ctx.couponByOrder = new Map();
  ctx.payoutByOrder = new Map();
  if (!['dashboard', 'statusCalendar', 'analytics'].includes(mode)) return;
  try {
    if (mode === 'analytics') {
      const rows = await sql`
        SELECT to_char(date_trunc('month', o.created_at), 'YYYY-MM') AS month,
               to_char(date_trunc('month', o.arrival), 'YYYY-MM')    AS "stayMonth",
               o.listing_id AS "listingId",
               CASE WHEN o.arrival <= CURRENT_DATE THEN 'current' ELSE 'upcoming' END AS bucket,
               o.status AS status,
               COALESCE(SUM(s.amount), 0)::int AS share
        FROM order_cohost_shares s JOIN orders o ON o.id = s.order_id JOIN listings l ON l.id = o.listing_id
        WHERE l.host_id = ${ctx.hostId} AND (s.cohost_id = ${ctx.cohostId} OR s.cohost_guest_id = ${accountId})
        GROUP BY 1, 2, 3, 4, 5`;
      rows.forEach(r => ctx.shareByBucket.set(shareBucketKey(r), Number(r.share) || 0));
      // The part of it already sent to this co-host (their own payout row).
      try {
        const paid = await sql`
          SELECT to_char(date_trunc('month', o.created_at), 'YYYY-MM') AS month,
                 to_char(date_trunc('month', o.arrival), 'YYYY-MM')    AS "stayMonth",
                 o.listing_id AS "listingId",
                 CASE WHEN o.arrival <= CURRENT_DATE THEN 'current' ELSE 'upcoming' END AS bucket,
                 o.status AS status,
                 COALESCE(SUM(s.amount), 0)::int AS share
          FROM order_cohost_shares s JOIN orders o ON o.id = s.order_id JOIN listings l ON l.id = o.listing_id
          WHERE l.host_id = ${ctx.hostId} AND (s.cohost_id = ${ctx.cohostId} OR s.cohost_guest_id = ${accountId})
            AND (to_jsonb(o)->>'payout_rest_held_at') IS NULL
            AND EXISTS (SELECT 1 FROM payouts p WHERE p.order_id = o.id AND p.payee_type = 'cohost' AND p.payee_guest_id = ${accountId}
                          AND p.status = 'sent' AND COALESCE(to_jsonb(p)->>'kind', 'booking') = 'booking')
          GROUP BY 1, 2, 3, 4, 5`;
        paid.forEach(r => ctx.sharePaidByBucket.set(shareBucketKey(r), Number(r.share) || 0));
      } catch (err) { console.error('co-host paid-out shares unavailable (non-fatal):', err.message); }
    } else {
      const rows = await sql`
        SELECT s.order_id, COALESCE(SUM(s.amount), 0)::int AS share
        FROM order_cohost_shares s JOIN orders o ON o.id = s.order_id JOIN listings l ON l.id = o.listing_id
        WHERE l.host_id = ${ctx.hostId} AND (s.cohost_id = ${ctx.cohostId} OR s.cohost_guest_id = ${accountId})
        GROUP BY s.order_id`;
      rows.forEach(r => ctx.shareByOrder.set(Number(r.order_id), Number(r.share) || 0));
    }
  } catch (err) { console.error('co-host shares unavailable (non-fatal):', err.message); }
  if (mode !== 'dashboard') return;
  try {
    // The co-host's OWN payout for each booking they earn a share from.
    ctx.payoutByOrder = await loadPayoutRows(sql, [...ctx.shareByOrder.keys()], { payeeGuestId: accountId });
  } catch (err) { console.error('co-host payouts unavailable (non-fatal):', err.message); }
  try {
    // Same rule as the host's coupon_cost, but only coupons this co-host paid.
    const rows = await sql`
      SELECT c.source_order_id, COALESCE(SUM(c.amount), 0)::int AS amt
      FROM coupons c JOIN orders o ON o.id = c.source_order_id JOIN listings l ON l.id = o.listing_id
      WHERE l.host_id = ${ctx.hostId} AND c.paid_by_guest_id = ${accountId}
        AND c.status NOT IN ('pending_payment', 'abandoned') AND c.razorpay_payment_id IS NOT NULL
      GROUP BY c.source_order_id`;
    rows.forEach(r => ctx.couponByOrder.set(Number(r.source_order_id), Number(r.amt) || 0));
  } catch (err) { console.error('co-host coupon cost unavailable (non-fatal):', err.message); }
}

// What a co-host may see of one booking on the dashboard: the stay, the
// guest, the deposit's state and the cancellation — none of the money.
const COHOST_BOOKING_KEYS = ['id', 'suite_name', 'listing_id', 'arrival', 'departure', 'nights', 'guests',
  'deposit_amount', 'deposit_status', 'deposit_release_at', 'deposit_window_open', 'deposit_window_ends_at', 'dispute_reason', 'dispute_raised_at',
  'cancellation_reason', 'cancelled_at', 'status', 'created_at', 'pet_types', 'service_animal_types', 'young_litter_count',
  'charge_currency', 'guest_email', 'guest_name', 'refund_percent', 'refund_status', 'cancelled_by', 'can_cancel', 'order_type'];
// One booking on the status calendar.
const COHOST_CALENDAR_BOOKING_KEYS = ['id', 'start_date', 'end_date', 'guest_email', 'guests', 'nights',
  'deposit_amount', 'deposit_status', 'created_at', 'razorpay_order_id', 'guest_name', 'guest_phone',
  'confirmation_code', 'guest_phone_verified'];
const COHOST_TODAY_KEYS = ['orderId', 'guestName', 'guests', 'arrival', 'departure', 'nights', 'listingId', 'listingName',
  'photoUrl', 'guestPhotoUrl', 'checkInTime', 'checkOutTime', 'nightsLeft', 'kind', 'startTime', 'petTypes',
  'serviceAnimals', 'youngLitter', 'daysAway'];
// A co-host WITHOUT bookings access still sees the bookings they earn a
// share from (owner, 9 Nov 2026) — but only the stay itself: the listing,
// the dates, the nights, the booking's status and the guest's FIRST name
// (added in trimForCohost). No guest email, phone, photo, party size,
// animals, deposit or messages: those stay behind 'bookings' / 'messages'.
// can_cancel: every co-host may cancel (ALWAYS_PERMISSIONS 'cancel').
const COHOST_SHARE_BOOKING_KEYS = ['id', 'suite_name', 'listing_id', 'arrival', 'departure', 'nights', 'status',
  'created_at', 'cancelled_at', 'cancelled_by', 'can_cancel', 'order_type'];
const COHOST_SHARE_TODAY_KEYS = ['orderId', 'arrival', 'departure', 'nights', 'listingId', 'listingName',
  'photoUrl', 'checkInTime', 'checkOutTime', 'nightsLeft', 'kind', 'startTime', 'daysAway'];
const firstNameOnly = (name) => String(name || '').trim().split(/\s+/)[0] || 'Guest';

function trimForCohost(ctx, mode, body) {
  if (!body || typeof body !== 'object' || body.error) return stripHostMoney(body);
  const inScope = (id) => cohostHasListing(ctx, id);
  const shareOf = (orderId) => (ctx.shareByOrder && ctx.shareByOrder.get(Number(orderId))) || 0;
  // Where the co-host's OWN share stands (never the host's payout row);
  // nothing when they have no share in the booking.
  const myPayout = (b) => shareOf(b.id) > 0
    ? payoutStatusFor(b, ctx.payoutByOrder && ctx.payoutByOrder.get(Number(b.id)))
    : payoutStatusFor({ status: 'none' }, null);
  const myPayoutToday = (r) => shareOf(r.orderId) > 0
    ? camelPayout(payoutStatusFor({ status: 'paid', payout_day: r.payoutDay, payout_held: r.payoutHeld }, ctx.payoutByOrder && ctx.payoutByOrder.get(Number(r.orderId))))
    : {};
  if (mode === 'dashboard') {
    const seesBookings = cohostCan(ctx, 'bookings');
    // What these listings earn (booking total, the host's payout), for the
    // co-host's own listings only — every co-host sees it.
    const seesHostMoney = cohostCan(ctx, 'host_earnings');
    const HOST_FIGURES = ['total', 'subtotal', 'gst', 'payout_amount', 'commission_amount', 'commission_rate', 'not_earned', 'guest_service_fee', 'free_cancel_fee', 'free_cancel_gst', 'free_cancel_commission', 'commission_gst', 'commission_gst_rate'];
    const out = {
      // Every co-host gets the Manage page, through their own link: it
      // stops working when they are removed and cannot rename the listing.
      listings: (body.listings || []).filter(l => inScope(l.id)).map(l => ({ ...l, manageLink: cohostManageLink(l.id, ctx.cohostId) })),
      hostBadge: body.hostBadge || null,
      // Rebuilt from the allowlist, with the co-host's OWN share and the
      // coupons they paid for — never the host's figures.
      bookings: seesBookings ? (body.bookings || []).filter(b => inScope(b.listing_id))
        .map(b => ({ ...pickKeys(b, COHOST_BOOKING_KEYS), ...(seesHostMoney ? pickKeys(b, HOST_FIGURES) : {}), cohost_share: shareOf(b.id),
                     my_coupon_cost: (ctx.couponByOrder && ctx.couponByOrder.get(Number(b.id))) || 0, ...myPayout(b) }))
        // No bookings access: only the bookings this co-host earns a share
        // from, cut to COHOST_SHARE_BOOKING_KEYS (shareOnly).
        : (body.bookings || []).filter(b => inScope(b.listing_id) && shareOf(b.id) > 0)
        .map(b => ({ ...pickKeys(b, COHOST_SHARE_BOOKING_KEYS), guest_name: firstNameOnly(b.guest_name),
                     ...(seesHostMoney ? pickKeys(b, HOST_FIGURES) : {}), cohost_share: shareOf(b.id),
                     my_coupon_cost: (ctx.couponByOrder && ctx.couponByOrder.get(Number(b.id))) || 0, shareOnly: true, ...myPayout(b) })),
      // Which period was fetched, so the co-host's page knows what it is
      // holding. The counts are deliberately NOT carried over: they
      // describe the host's whole list, and this one has been cut to
      // the listings this co-host works on.
      bookingsMeta: { period: (body.bookingsMeta && body.bookingsMeta.period) || null, truncated: false },
      verification: null, // never shown to a co-host
      complianceNotices: (body.complianceNotices || []).filter(n => inScope(n.listingId))
        .map(n => ({ ...n, manageLink: cohostManageLink(n.listingId, ctx.cohostId) })),
      today: { arrivals: [], departures: [], staying: [], experiences: [], upcoming: [] },
      cohost: describeAccess(ctx)
    };
    if (seesBookings && body.today) {
      for (const k of Object.keys(out.today)) {
        out.today[k] = (body.today[k] || []).filter(r => inScope(r.listingId))
          .map(r => ({ ...pickKeys(r, COHOST_TODAY_KEYS), share: shareOf(r.orderId), ...myPayoutToday(r) }));
      }
    } else if (body.today) {
      // No bookings access: the stays they earn a share from, guest's first
      // name only (shareOnly: the page opens no messages for these).
      for (const k of Object.keys(out.today)) {
        out.today[k] = (body.today[k] || []).filter(r => inScope(r.listingId) && shareOf(r.orderId) > 0)
          .map(r => ({ ...pickKeys(r, COHOST_SHARE_TODAY_KEYS), guestName: r.guestFirstName || 'Guest', share: shareOf(r.orderId), shareOnly: true, ...myPayoutToday(r) }));
      }
    }
    if (body.today && Number(body.today.upcomingDays)) out.today.upcomingDays = Number(body.today.upcomingDays);
    const keep = new Set(['cohost_share', 'verification'].concat(seesHostMoney ? HOST_FIGURES : []));
    return stripHostMoney(out, keep);
  }
  if (mode === 'analytics') {
    // Counts stay (bookings, nights); the host's gross, payout and
    // commission go; `share` is the co-host's own share in the same bucket.
    const seesHostMoneyA = cohostCan(ctx, 'host_earnings');
    return stripHostMoney({ ...body,
      rows: (body.rows || []).filter(r => inScope(r.listingId)).map(r => ({
        ...pickKeys(r, ['month', 'stayMonth', 'listingId', 'listingName', 'listingType', 'bucket', 'status', 'nights', 'bookings']),
        share: (ctx.shareByBucket && ctx.shareByBucket.get(shareBucketKey(r))) || 0,
        // The part of that share already sent to them.
        paidOut: (ctx.sharePaidByBucket && ctx.sharePaidByBucket.get(shareBucketKey(r))) || 0,
        // The host's payout in the same bucket (these listings only).
        ...(seesHostMoneyA ? { hostEarned: Number(r.payout) || 0 } : {})
      })),
      listings: Array.isArray(body.listings) ? body.listings.filter(l => inScope(l.id)) : body.listings,
      shareOnly: true });
  }
  if (mode === 'statusCalendar') {
    // Each booking's total and the host's payout, for these listings only.
    const CAL_FIGURES = cohostCan(ctx, 'host_earnings') ? ['total', 'payout_amount'] : [];
    // Status without bookings access: who is booked by first name only —
    // the guest's email and phone stay behind 'bookings'.
    const calKeys = cohostCan(ctx, 'bookings') ? COHOST_CALENDAR_BOOKING_KEYS
      : COHOST_CALENDAR_BOOKING_KEYS.filter(k => !['guest_email', 'guest_phone', 'guest_phone_verified'].includes(k));
    const calName = (b) => (cohostCan(ctx, 'bookings') ? {} : { guest_name: firstNameOnly(/@/.test(b.guest_name || '') ? '' : b.guest_name) });
    return stripHostMoney({ ...body, shareOnly: true, rows: (body.rows || []).filter(r => inScope(r.listingId)).map(r => ({
      ...r, bookings: (r.bookings || []).map(b => ({ ...pickKeys(b, calKeys), ...calName(b), ...pickKeys(b, CAL_FIGURES), cohost_share: shareOf(b.id) }))
    })) }, new Set(['cohost_share'].concat(CAL_FIGURES)));
  }
  // myPenalties is the co-host's own coupon deductions (payer_guest_id is
  // them), so its total is theirs to see.
  if (mode === 'myPenalties') return stripHostMoney(body, new Set(['total']));
  // Everything else (cancellation requests, booking changes, the guest's
  // profile, the result of an action) keeps what the guest pays or gets
  // back, and loses anything that is the host's.
  return stripHostMoney(body);
}

// Inviting, changing and removing co-hosts (the host), and seeing,
// accepting, declining or leaving co-hosting (the co-host). Returns true
// when it has answered the request. Never runs for ?actingHost requests:
// a co-host can never manage co-hosts.
async function handleCohostModes(req, res, accountId) {
  const q = req.query || {};
  const b = (req.method === 'POST' && req.body) || {};
  const isMode = (req.method === 'GET' && (q.cohosts === '1' || q.myCohosting === '1'))
    || (req.method === 'POST' && (b.inviteCohost || b.updateCohost || b.removeCohost || b.acceptCohostInvite || b.declineCohostInvite || b.leaveCohost
        || b.proposeCommission || b.decideCommission || b.savePayoutProfile || b.resendCohostInvite || b.saveCohostDetails))
    || (req.method === 'GET' && q.myPayoutProfile === '1');
  if (!isMode) return false;
  if (q.actingHost !== undefined) { cohostDenied(res, 'Co-hosts cannot manage co-hosts.'); return true; }

  try {
    const meRows = await sql`SELECT id, host_id, email, name FROM guests WHERE id = ${accountId}`;
    const me = meRows[0];
    if (!me) { res.status(401).json({ error: 'Please log in again.' }); return true; }

    // ---- The co-host's side ----
    if (req.method === 'GET' && q.myCohosting === '1') {
      // Invitations waiting for me (sent to my email, within 24 hours): shown
      // on my Co-hosting page even if the email never arrived.
      let invitations = [];
      if (me.email) {
        const inv = await sql`
          SELECT c.id, c.access, c.permissions, c.listing_ids, c.invited_at, h.name AS host_name, h.id AS host_id
          FROM cohosts c JOIN hosts h ON h.id = c.host_id
          WHERE lower(c.invited_email) = ${String(me.email).trim().toLowerCase()} AND c.status = 'invited'
            AND c.invited_at > now() - interval '1 day' AND (${me.host_id || 0}::int = 0 OR c.host_id <> ${me.host_id || 0})
          ORDER BY c.invited_at DESC
        `;
        for (const r of inv) {
          const ls = await sql`SELECT property_name FROM listings WHERE id = ANY(${(r.listing_ids || []).map(Number)})`;
          invitations.push({ id: r.id, hostName: r.host_name || 'A host', access: r.access, permissions: cleanPermissions(r.permissions),
            listingNames: ls.map(l => l.property_name), invitedAt: r.invited_at, token: inviteToken(r.id) });
        }
      }
      const active = await sql`
        SELECT c.id, c.host_id, c.access, c.permissions, c.listing_ids, h.name AS host_name,
               c.commission_percent, c.proposed_percent, c.proposal_status
        FROM cohosts c JOIN hosts h ON h.id = c.host_id
        WHERE c.cohost_guest_id = ${me.id} AND c.status = 'active'
        ORDER BY c.accepted_at DESC
      `;
      // What this person has earned as a co-host: every recorded share,
      // newest first (the last 50), and the total.
      let earnings = { total: 0, rows: [] };
      try {
        // listingId / hostId / month come back too, so the page can
        // total and chart these by host and by listing without asking
        // again. month is the BOOKING month (created_at), the same
        // clock the host's own analytics uses — bucketing a co-host's
        // share by arrival would put it in a month it was not earned in.
        const er = await sql`
          SELECT s.amount, s.percent, o.arrival, o.departure, o.status,
                 to_char(date_trunc('month', o.created_at), 'YYYY-MM') AS month,
                 l.id AS listing_id, l.property_name,
                 h.id AS host_id, h.name AS host_name
          FROM order_cohost_shares s
          JOIN orders o ON o.id = s.order_id
          JOIN listings l ON l.id = o.listing_id
          JOIN hosts h ON h.id = l.host_id
          WHERE s.cohost_guest_id = ${me.id}
          ORDER BY o.created_at DESC NULLS LAST LIMIT 400
        `;
        const tot = await sql`SELECT COALESCE(SUM(s.amount), 0)::int AS t FROM order_cohost_shares s JOIN orders o ON o.id = s.order_id WHERE s.cohost_guest_id = ${me.id} AND o.status = 'paid'`;
        earnings = {
          total: Number(tot[0] && tot[0].t) || 0,
          rows: er.map(r => ({ amount: Number(r.amount), percent: Number(r.percent), arrival: r.arrival, departure: r.departure,
                               status: r.status, month: r.month,
                               listingId: r.listing_id, listingName: r.property_name,
                               hostId: r.host_id, hostName: r.host_name }))
        };
      } catch (err) { console.error('co-host earnings failed:', err.message); }
      // My details (for the "Finish your details" section) and, per host,
      // what is still missing before I can work on their listings.
      let mine = {};
      try { mine = (await sql`SELECT phone, profile_work, profile_about FROM guests WHERE id = ${me.id}`)[0] || {}; } catch (err) { /* details unreadable: page still loads */ }
      let aboutObj = mine.profile_about; if (typeof aboutObj === 'string') { try { aboutObj = JSON.parse(aboutObj); } catch (e) { aboutObj = {}; } }
      const myDetails = { phone: mine.phone || null, work: mine.profile_work || '', aboutMe: (aboutObj && aboutObj.about_me) || '' };
      const missingByHost = {};
      for (const r of active) missingByHost[r.host_id] = await cohostDetailsMissing(sql, me.id, r.host_id);

      // WHICH listings, not just how many. An invitation names the
      // properties it covers, and then accepting it replaced those names
      // with a bare "3 listings" — so the moment a co-host actually had
      // the access, the page stopped telling them what it was over.
      // Fail-safe: the names are a nicety, the page must load without them.
      const namesByCohost = {};
      try {
        const allIds = [...new Set(active.flatMap(r => (r.listing_ids || []).map(Number)))];
        if (allIds.length) {
          const ln = await sql`SELECT id, property_name, status FROM listings WHERE id = ANY(${allIds})`;
          const byId = {};
          ln.forEach(l => { byId[l.id] = { id: l.id, name: l.property_name, status: l.status }; });
          for (const r of active) {
            namesByCohost[r.id] = (r.listing_ids || []).map(Number).map(id => byId[id]).filter(Boolean);
          }
        }
      } catch (err) { console.error('co-host listing names unavailable (non-fatal):', err.message); }

      res.status(200).json({ invitations, myDetails, missingByHost,
        cohosting: active.map(r => ({
          hostId: r.host_id, hostName: r.host_name || 'Host', access: r.access,
          permissions: r.access === 'full' ? COHOST_PERMISSIONS.map(p => p.key) : cleanPermissions(r.permissions),
          listingCount: (r.listing_ids || []).length,
          listings: namesByCohost[r.id] || [],
          commissionPercent: r.commission_percent == null ? null : Number(r.commission_percent),
          proposedPercent: r.proposed_percent == null ? null : Number(r.proposed_percent),
          proposalStatus: r.proposal_status || null
        })),
        earnings,
        permissionLabels: COHOST_PERMISSIONS,
        alwaysLabel: ALWAYS_LABEL
      });
      return true;
    }
    // ---- A co-host's payout details: PAN, optional GSTIN, bank account ----
    // Shown back to them masked; only the admin payout view sees them in
    // full. Any change needs an admin's approval again before payouts.
    if (req.method === 'GET' && q.myPayoutProfile === '1') {
      let p = null;
      try {
        p = (await sql`SELECT * FROM cohost_payout_profiles WHERE guest_id = ${me.id}`)[0] || null;
        // A bank check still running: ask RazorpayX now.
        if (p && p.bank_check_status === 'checking') {
          await bankCheck.pollChecks(sql, { deadlineMs: 2500, only: { kind: 'cohost', key: me.id } });
          p = (await sql`SELECT * FROM cohost_payout_profiles WHERE guest_id = ${me.id}`)[0] || null;
        }
      }
      catch (err) { console.error('payout profile unavailable:', err.message); }
      res.status(200).json({ profile: p ? {
        // Stored encrypted; the co-host only ever sees it masked.
        panMasked: maskPan(p.pan_number),
        gstin: maskGstin(p.gstin),
        accountHolderName: p.account_holder_name,
        accountMasked: maskAccount(p.bank_account_number),
        ifsc: p.bank_ifsc,
        status: p.status,
        rejectionReason: p.status === 'rejected' ? (p.rejection_reason || null) : null,
        panName: p.pan_name || null,
        bankCheck: p.bank_check_status ? { status: p.bank_check_status, message: bankCheck.describeCheck(p, p.status) } : null,
        payoutsFrom: p.bank_changed_at && bankCheck.inChangeHold(p.bank_changed_at)
          ? new Date(new Date(p.bank_changed_at).getTime() + bankCheck.HOLD_HOURS_AFTER_CHANGE * 3600e3).toISOString() : null
      } : null });
      return true;
    }
    if (b.savePayoutProfile) {
      const x = b.savePayoutProfile;
      const pan = String(x.pan || '').trim().toUpperCase();
      const gstin = String(x.gstin || '').trim().toUpperCase();
      const holder = String(x.accountHolderName || '').trim().slice(0, 120);
      const account = String(x.accountNumber || '').replace(/\s+/g, '');
      const ifsc = String(x.ifsc || '').trim().toUpperCase();
      const panName = String(x.panName || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      // Names in letters only (owner, 9 Nov 2026).
      { const bad = bankCheck.nameCharsProblem(holder, 'payout name') || bankCheck.nameCharsProblem(panName, 'name on the PAN'); if (bad) { res.status(400).json({ error: bad }); return true; } }
      // Typed twice on the form; a page that sends both must send the same.
      if (x.accountNumberConfirm != null && String(x.accountNumberConfirm).replace(/\s+/g, '') !== account) {
        res.status(400).json({ error: 'The two account numbers do not match. Type them again.' }); return true;
      }
      // The PAN is optional (5% TDS without one, 0.1% with). When given, it
      // must be valid, belong with the payout name, and be on no other
      // account; the bank account is verified against the payout name
      // either way (_bank-check.js).
      const hasPan = !!pan;
      if (hasPan && !isValidPan(pan)) { res.status(400).json({ error: PAN_ERROR }); return true; }
      if (hasPan) {
        const lastName = String(x.payeeLastName || '').trim();
        const panProblem = (lastName && pan.charAt(3) === 'P' && pan.charAt(4) !== lastName.charAt(0).toUpperCase())
          ? 'The PAN and the name do not match. Check both against your PAN card.' : bankCheck.panNameProblem(pan, panName);
        if (panProblem) { res.status(400).json({ error: panProblem }); return true; }
        if (await bankCheck.panInUseElsewhere(sql, pan, { guestId: me.id, hostId: me.host_id || null })) { res.status(409).json({ error: 'This PAN is already registered to another Aerva account. If it is yours, raise a request in the Resolution Center (Help → Raise a request).' }); return true; }
        const coCompany = bankCheck.companyPanProblem(pan, holder);
        if (coCompany) { res.status(400).json({ error: coCompany }); return true; }
        // A trade-name account on a personal PAN: only with the business's GSTIN under that PAN.
        if (bankCheck.accountKind(holder) === 'trade' && bankCheck.PERSONAL_PAN.has(bankCheck.panLetter(pan))) {
          const gp = bankCheck.tradeGstinProblem(pan, gstin || null);
          if (gp) { res.status(400).json({ error: gp }); return true; }
        }
        if (holder.length >= 2 && bankCheck.accountKind(holder) !== 'trade' && !bankCheck.sameName(panName, holder)) { res.status(400).json({ error: `The payout name must be the same as the name on your PAN (${panName}).` }); return true; }
      }
      if (gstin && !hasPan) { res.status(400).json({ error: 'A GSTIN goes with a PAN. Add the PAN too, or leave the GSTIN empty.' }); return true; }
      if (gstin && !bankCheck.validGstin(gstin)) { res.status(400).json({ error: 'That GSTIN does not look right — it is 15 characters, like 27ABCPE1234F1Z5. Leave it empty if you do not have one.' }); return true; }
      if (gstin && gstin.slice(2, 12) !== pan) { res.status(400).json({ error: 'Your GSTIN should contain your PAN (characters 3 to 12).' }); return true; }
      if (holder.length < 2) { res.status(400).json({ error: 'Please enter the account holder\'s name as the bank has it.' }); return true; }
      if (!/^[0-9]{9,18}$/.test(account)) { res.status(400).json({ error: 'Bank account numbers are 9 to 18 digits.' }); return true; }
      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) { res.status(400).json({ error: 'Please enter a valid IFSC, like HDFC0001234.' }); return true; }
      { const known = await bankCheck.lookupIfsc(ifsc); if (known && known.found === false) { res.status(400).json({ error: bankCheck.IFSC_NOT_FOUND }); return true; } }
      const isCohost = await sql`SELECT 1 FROM cohosts WHERE cohost_guest_id = ${me.id} AND status = 'active' LIMIT 1`;
      if (!isCohost.length) { res.status(403).json({ error: 'Payout details are for active co-hosts.' }); return true; }
      // PAN, GSTIN (which contains the PAN) and account number are stored
      // encrypted (see _secure-fields.js) — or not at all.
      if (!encryptionReady()) {
        console.error('DATA_ENCRYPTION_KEY missing or invalid — refused to save co-host payout details.');
        res.status(503).json({ error: ENCRYPTION_UNAVAILABLE }); return true;
      }
      const encPan = hasPan ? encryptField(pan) : null;
      const encAccount = encryptField(account);
      const encGstin = gstin ? encryptField(gstin) : null;
      await sql`
        INSERT INTO cohost_payout_profiles (guest_id, pan_number, gstin, account_holder_name, bank_account_number, bank_ifsc, status, rejection_reason, submitted_at, reviewed_at)
        VALUES (${me.id}, ${encPan}, ${encGstin}, ${holder}, ${encAccount}, ${ifsc}, 'pending_review', NULL, now(), NULL)
        ON CONFLICT (guest_id) DO UPDATE SET
          pan_number = EXCLUDED.pan_number, gstin = EXCLUDED.gstin, account_holder_name = EXCLUDED.account_holder_name,
          bank_account_number = EXCLUDED.bank_account_number, bank_ifsc = EXCLUDED.bank_ifsc,
          status = 'pending_review', rejection_reason = NULL, submitted_at = now(), reviewed_at = NULL,
          razorpayx_fund_account_id = NULL
      `;
      // A new account starts clean (no payout can go to the old one), with the 48-hour hold.
      try {
        await sql`UPDATE cohost_payout_profiles SET pan_name = ${hasPan ? panName : null}, bank_changed_at = now(), bank_check_id = NULL, bank_check_status = NULL,
                                                    bank_registered_name = NULL, bank_name_match = NULL, bank_checked_at = NULL
                  WHERE guest_id = ${me.id}`;
      } catch (e) { if (e.code !== '42703') throw e; }
      await logAudit(sql, { action: 'cohost_payout_profile_submitted', success: true, actorType: 'guest', actorIdentifier: String(me.id), targetType: 'guest', targetId: me.id });
      const check = await bankCheck.bankDetailsChanged(sql, 'cohost', me.id);
      res.status(200).json({ success: true, status: 'pending_review', bankCheck: check.status });
      return true;
    }

    // A co-host proposes their share of the host's payout; the host decides.
    // ---- The co-host's own details: phone, about, proposed commission ----
    // POST { saveCohostDetails: { phone?, work?, aboutMe?, commissions?: [{ hostId, percent }] } }
    // Anything sent is checked and saved; what is still missing comes back.
    if (b.saveCohostDetails) {
      const d = b.saveCohostDetails;
      const updates = {};
      if (d.phone !== undefined) {
        const e164 = normalizeToE164(String(d.phone || ''));
        if (!e164) { res.status(400).json({ error: 'Enter a valid phone number (with the country code if it is not an Indian number).' }); return true; }
        const taken = await sql`SELECT id FROM guests WHERE phone = ${e164} AND id <> ${me.id} LIMIT 1`;
        if (taken.length) { res.status(409).json({ error: 'That phone number is already used by another Aerva account.' }); return true; }
        updates.phone = e164;
      }
      if (d.work !== undefined || d.aboutMe !== undefined) {
        const work = String(d.work || '').trim().slice(0, 400);
        const aboutMe = String(d.aboutMe || '').trim().slice(0, 400);
        if (!work || !aboutMe) { res.status(400).json({ error: 'Fill in what you do and a few lines about you.' }); return true; }
        updates.work = work; updates.aboutMe = aboutMe;
      }
      const comms = Array.isArray(d.commissions) ? d.commissions : [];
      for (const c of comms) {
        const pct = Math.round(Number(c.percent) * 100) / 100;
        if (c.percent === '' || c.percent == null || !(pct >= 0 && pct <= 100)) { res.status(400).json({ error: 'Enter a commission from 0 to 100%.' }); return true; }
        c.pct = pct;
      }
      if (updates.phone) await sql`UPDATE guests SET phone = ${updates.phone} WHERE id = ${me.id}`;
      if (updates.work) {
        const cur = (await sql`SELECT profile_about FROM guests WHERE id = ${me.id}`)[0] || {};
        let about = cur.profile_about; if (typeof about === 'string') { try { about = JSON.parse(about); } catch (e) { about = {}; } }
        about = Object.assign({}, about && typeof about === 'object' ? about : {}, { about_me: updates.aboutMe });
        await sql`UPDATE guests SET profile_work = ${updates.work}, profile_about = ${JSON.stringify(about)}::jsonb, profile_updated_at = now() WHERE id = ${me.id}`;
      }
      for (const c of comms) {
        const upd = await sql`
          UPDATE cohosts SET proposed_percent = ${c.pct}, proposal_status = 'proposed', proposed_at = now()
          WHERE cohost_guest_id = ${me.id} AND host_id = ${Number(c.hostId) || 0} AND status = 'active'
            AND NOT (COALESCE(proposal_status, '') = 'approved' AND COALESCE(commission_percent, -1) = ${c.pct})
          RETURNING id
        `;
        if (upd.length) await logAudit(sql, { action: 'cohost_commission_proposed', success: true, actorType: 'guest', actorIdentifier: String(me.id), targetType: 'cohost', targetId: upd[0].id, metadata: { percent: c.pct } });
      }
      const hosts = await sql`SELECT host_id FROM cohosts WHERE cohost_guest_id = ${me.id} AND status = 'active'`;
      const missingByHost = {};
      for (const h of hosts) missingByHost[h.host_id] = await cohostDetailsMissing(sql, me.id, h.host_id);
      res.status(200).json({ success: true, missingByHost });
      return true;
    }
    if (b.proposeCommission) {
      const pct = Math.round(Number(b.proposeCommission.percent) * 100) / 100;
      if (!(pct >= 0 && pct <= 100)) { res.status(400).json({ error: 'Enter a percentage from 0 to 100.' }); return true; }
      const upd = await sql`
        UPDATE cohosts SET proposed_percent = ${pct}, proposal_status = 'proposed', proposed_at = now()
        WHERE cohost_guest_id = ${me.id} AND host_id = ${Number(b.proposeCommission.hostId) || 0} AND status = 'active'
        RETURNING id
      `;
      if (!upd.length) { res.status(404).json({ error: 'You are not an active co-host for this host.' }); return true; }
      await logAudit(sql, { action: 'cohost_commission_proposed', success: true, actorType: 'guest', actorIdentifier: String(me.id), targetType: 'cohost', targetId: upd[0].id, metadata: { percent: pct } });
      res.status(200).json({ success: true });
      return true;
    }
    if (b.acceptCohostInvite || b.declineCohostInvite) {
      const token = (b.acceptCohostInvite || b.declineCohostInvite).token;
      const rowId = readInviteToken(token);
      if (!rowId) { res.status(400).json({ error: 'This invitation link is not valid or has expired. Ask the host to send it again.' }); return true; }
      const rows = await sql`SELECT c.*, h.name AS host_name FROM cohosts c JOIN hosts h ON h.id = c.host_id WHERE c.id = ${rowId}`;
      const inv = rows[0];
      const accessInfo = (row) => ({ hostId: row.host_id, hostName: row.host_name || 'Host', access: row.access,
        permissions: row.access === 'full' ? COHOST_PERMISSIONS.map(p => p.key) : cleanPermissions(row.permissions) });
      // Clicked again after accepting: just open the host's listings again.
      if (inv && inv.status === 'active' && Number(inv.cohost_guest_id) === Number(me.id) && b.acceptCohostInvite) {
        res.status(200).json(Object.assign({ success: true, alreadyAccepted: true }, accessInfo(inv))); return true;
      }
      if (!inv || inv.status !== 'invited') { res.status(410).json({ error: 'This invitation is no longer open.' }); return true; }
      if (inv.invited_at && Date.now() - new Date(inv.invited_at).getTime() > 24 * 3600 * 1000) {
        res.status(410).json({ error: 'This invitation has expired. Ask the host to send it again.' }); return true;
      }
      if (!me.email || String(me.email).trim().toLowerCase() !== String(inv.invited_email).toLowerCase()) {
        res.status(403).json({ error: `This invitation was sent to ${inv.invited_email}. Sign in with that email to accept it.` });
        return true;
      }
      if (me.host_id && Number(me.host_id) === Number(inv.host_id)) {
        res.status(400).json({ error: 'You cannot co-host your own listings.' });
        return true;
      }
      if (b.declineCohostInvite) {
        await sql`UPDATE cohosts SET status = 'declined' WHERE id = ${inv.id} AND status = 'invited'`;
        res.status(200).json({ success: true, declined: true });
        return true;
      }
      const upd = await sql`
        UPDATE cohosts SET status = 'active', cohost_guest_id = ${me.id}, accepted_at = now()
        WHERE id = ${inv.id} AND status = 'invited' RETURNING id
      `;
      if (!upd.length) { res.status(410).json({ error: 'This invitation is no longer open.' }); return true; }
      await logAudit(sql, { action: 'cohost_accepted', success: true, actorType: 'guest', actorIdentifier: String(me.id), targetType: 'host', targetId: inv.host_id, metadata: { cohostId: inv.id } });
      res.status(200).json(Object.assign({ success: true }, accessInfo(inv)));
      return true;
    }
    if (b.leaveCohost) {
      await sql`UPDATE cohosts SET status = 'removed', removed_at = now()
                WHERE cohost_guest_id = ${me.id} AND host_id = ${Number(b.leaveCohost.hostId) || 0} AND status = 'active'`;
      res.status(200).json({ success: true });
      return true;
    }

    // ---- The host's side: only the listing owner ----
    if (!me.host_id) { res.status(403).json({ error: 'Only hosts can add co-hosts.' }); return true; }
    const ownListings = await sql`
      SELECT id, property_name, COALESCE(listing_type, 'stay') AS listing_type, status FROM listings
      WHERE host_id = ${me.host_id} AND status NOT IN ('removed', 'rejected')
      ORDER BY property_name ASC
    `;
    const ownIds = new Set(ownListings.map(l => Number(l.id)));
    const pickListings = (ids) => [...new Set((Array.isArray(ids) ? ids : []).map(Number))].filter(id => ownIds.has(id));

    if (req.method === 'GET' && q.cohosts === '1') {
      let rows;
      try {
        rows = await sql`
          SELECT c.id, c.invited_email, c.access, c.permissions, c.listing_ids, c.status, c.invited_at, c.accepted_at,
                 c.commission_percent, c.proposed_percent, c.proposal_status, c.cohost_guest_id,
                 g.name AS cohost_name, g.profile_photo_url, g.profile_work, g.profile_hobbies, g.profile_about, g.created_at AS member_since
          FROM cohosts c LEFT JOIN guests g ON g.id = c.cohost_guest_id
          WHERE c.host_id = ${me.host_id} AND c.status IN ('invited', 'active')
          ORDER BY c.invited_at DESC
        `;
      } catch (err) {
        // Profile columns unreadable: still list the co-hosts, without profiles.
        rows = await sql`
          SELECT c.id, c.invited_email, c.access, c.permissions, c.listing_ids, c.status, c.invited_at, c.accepted_at,
                 c.commission_percent, c.proposed_percent, c.proposal_status, c.cohost_guest_id, g.name AS cohost_name
          FROM cohosts c LEFT JOIN guests g ON g.id = c.cohost_guest_id
          WHERE c.host_id = ${me.host_id} AND c.status IN ('invited', 'active')
          ORDER BY c.invited_at DESC
        `;
      }
      // What each active co-host still has to give (phone, about, commission).
      const pendingById = {};
      for (const r of rows) if (r.status === 'active' && r.cohost_guest_id) pendingById[r.id] = await cohostDetailsMissing(sql, r.cohost_guest_id, me.host_id);
      // Card details for each listing (photo, type, place, price), as the
      // profile's "homes & experiences" cards show them.
      let cards = {};
      try {
        const cr = await sql`
          SELECT id, city, area, property_type, nightly_rate, experience_price_unit,
                 COALESCE(NULLIF(btrim(cover_photo_url), ''),
                   CASE WHEN jsonb_typeof(exterior_photo_urls->0) = 'string' THEN exterior_photo_urls->>0 ELSE exterior_photo_urls->0->>'url' END,
                   CASE WHEN jsonb_typeof(interior_photo_urls->0) = 'string' THEN interior_photo_urls->>0 ELSE interior_photo_urls->0->>'url' END) AS photo_url
          FROM listings WHERE host_id = ${me.host_id}
        `;
        cr.forEach(l => { cards[l.id] = l; });
      } catch (err) { cards = {}; /* card details unreadable: names only */ }
      res.status(200).json({
        cohosts: rows.map(r => ({
          id: r.id, email: r.invited_email, name: r.cohost_name || null, access: r.access,
          permissions: cleanPermissions(r.permissions), listingIds: (r.listing_ids || []).map(Number),
          status: r.status, invitedAt: r.invited_at, acceptedAt: r.accepted_at,
          expired: r.status === 'invited' && !!r.invited_at && Date.now() - new Date(r.invited_at).getTime() > 24 * 3600 * 1000,
          commissionPercent: r.commission_percent == null ? null : Number(r.commission_percent),
          proposedPercent: r.proposed_percent == null ? null : Number(r.proposed_percent),
          proposalStatus: r.proposal_status || null,
          pending: pendingById[r.id] || [],
          // Their Aerva profile, once they have accepted (a pending
          // invitation shows only the email it was sent to).
          profile: r.status === 'active' ? {
            photo: r.profile_photo_url || null, work: r.profile_work || null, hobbies: r.profile_hobbies || null,
            answers: answeredQuestions(r.profile_about), memberSince: r.member_since || null
          } : null
        })),
        isHost: !!me.host_id,
        listings: ownListings.map(l => {
          const c = cards[l.id] || {};
          return { id: l.id, name: l.property_name, type: l.listing_type === 'experience' ? 'experience' : 'stay',
                   place: [c.area, c.city].filter((v, i, arr) => v && !(i === 0 && arr[1] && String(v).trim().toLowerCase() === String(arr[1]).trim().toLowerCase())).join(', '), propertyType: c.property_type || null,
                   price: Number(c.nightly_rate) || null, priceUnit: c.experience_price_unit || null, photoUrl: c.photo_url || null };
        }),
        permissionLabels: COHOST_PERMISSIONS,
        alwaysLabel: ALWAYS_LABEL
      });
      return true;
    }

    // The host approves or declines a co-host's proposed share. Approved
    // shares on any one listing can never add up to more than 100% of the
    // host's payout.
    if (b.decideCommission) {
      const id = Number(b.decideCommission.id) || 0;
      const rows = await sql`SELECT id, proposed_percent, proposal_status, listing_ids FROM cohosts WHERE id = ${id} AND host_id = ${me.host_id} AND status = 'active'`;
      const c = rows[0];
      if (!c || c.proposal_status !== 'proposed' || c.proposed_percent == null) { res.status(404).json({ error: 'There is no proposal waiting for this co-host.' }); return true; }
      if (!b.decideCommission.approve) {
        await sql`UPDATE cohosts SET proposal_status = 'declined' WHERE id = ${id}`;
        await logAudit(sql, { action: 'cohost_commission_declined', success: true, actorType: 'host', actorIdentifier: String(me.host_id), targetType: 'cohost', targetId: id });
        res.status(200).json({ success: true, approved: false });
        return true;
      }
      const pct = Number(c.proposed_percent);
      const others = await sql`
        SELECT l AS listing_id, COALESCE(SUM(o.commission_percent), 0) AS used
        FROM unnest(${c.listing_ids}::int[]) AS l
        LEFT JOIN cohosts o ON o.host_id = ${me.host_id} AND o.status = 'active' AND o.id <> ${id}
             AND o.commission_percent IS NOT NULL AND l = ANY(o.listing_ids)
        GROUP BY l
      `;
      const over = others.find(r => Number(r.used) + pct > 100);
      if (over) { res.status(400).json({ error: `Approving this would give co-hosts more than 100% of your payout on one listing (${Number(over.used)}% is already shared there).` }); return true; }
      await sql`UPDATE cohosts SET commission_percent = ${pct}, proposal_status = 'approved' WHERE id = ${id}`;
      await logAudit(sql, { action: 'cohost_commission_approved', success: true, actorType: 'host', actorIdentifier: String(me.host_id), targetType: 'cohost', targetId: id, metadata: { percent: pct } });
      res.status(200).json({ success: true, approved: true, percent: pct });
      return true;
    }

    // One co-host per listing: a listing held by another co-host (active,
    // or invited within 24 hours) cannot be given to someone else until that
    // co-host is removed from it. Returns a message, or null if all free.
    const takenMessage = async (listingIds, exceptId) => {
      const others = await sql`
        SELECT c.id, c.invited_email, c.listing_ids, g.name FROM cohosts c LEFT JOIN guests g ON g.id = c.cohost_guest_id
        WHERE c.host_id = ${me.host_id} AND c.id <> ${exceptId || 0}
          AND (c.status = 'active' OR (c.status = 'invited' AND c.invited_at > now() - interval '1 day'))
      `;
      for (const id of listingIds) {
        const o = others.find(r => (r.listing_ids || []).map(Number).includes(Number(id)));
        if (o) {
          const name = (ownListings.find(l => Number(l.id) === Number(id)) || {}).property_name || 'That listing';
          return `${name} already has a co-host (${o.name || o.invited_email}). Remove them from that listing first, then add the new co-host.`;
        }
      }
      return null;
    };
    const readAccess = (x) => {
      const access = x.access === 'full' ? 'full' : 'limited';
      const permissions = access === 'full' ? [] : cleanPermissions(x.permissions);
      const listingIds = pickListings(x.listingIds);
      return { access, permissions, listingIds };
    };

    if (b.inviteCohost) {
      const email = cleanEmail(b.inviteCohost.email);
      if (!email) { res.status(400).json({ error: 'Please enter a valid email address.' }); return true; }
      if (me.email && email === String(me.email).trim().toLowerCase()) { res.status(400).json({ error: 'That is your own email.' }); return true; }
      const a = readAccess(b.inviteCohost);
      if (!a.listingIds.length) { res.status(400).json({ error: 'Choose at least one listing for this co-host.' }); return true; }
      const takenI = await takenMessage(a.listingIds, 0);
      if (takenI) { res.status(409).json({ error: takenI }); return true; }
      if (a.access === 'limited' && !a.permissions.length) { res.status(400).json({ error: 'Choose at least one thing this co-host can do.' }); return true; }
      let existing = await sql`SELECT id, status, invited_at FROM cohosts WHERE host_id = ${me.host_id} AND lower(invited_email) = ${email} AND status IN ('invited', 'active')`;
      // An expired invitation is replaced by this new one.
      for (const x of existing.filter(x => x.status === 'invited' && x.invited_at && Date.now() - new Date(x.invited_at).getTime() > 24 * 3600 * 1000)) {
        await sql`UPDATE cohosts SET status = 'removed', removed_at = now() WHERE id = ${x.id} AND status = 'invited'`;
      }
      existing = existing.filter(x => !(x.status === 'invited' && x.invited_at && Date.now() - new Date(x.invited_at).getTime() > 24 * 3600 * 1000));
      if (existing.length) { res.status(409).json({ error: existing[0].status === 'active' ? 'This person is already your co-host.' : 'You have already invited this email.' }); return true; }
      const ins = await sql`
        INSERT INTO cohosts (host_id, invited_email, access, permissions, listing_ids)
        VALUES (${me.host_id}, ${email}, ${a.access}, ${JSON.stringify(a.permissions)}::jsonb, ${a.listingIds})
        RETURNING id
      `;
      const token = inviteToken(ins[0].id);
      const names = ownListings.filter(l => a.listingIds.includes(Number(l.id))).map(l => l.property_name);
      const emailed = await emailCohostInvite({ to: email, hostName: me.name || 'Your host', access: a.access, permissions: a.permissions, listingNames: names, token });
      await logAudit(sql, { action: 'cohost_invited', success: true, actorType: 'host', actorIdentifier: String(me.host_id), targetType: 'cohost', targetId: ins[0].id, metadata: { email, access: a.access } });
      // The link is returned too, so the host can pass it on themselves
      // if the email does not arrive. It only works for that email.
      res.status(200).json({ success: true, id: ins[0].id, emailed, inviteLink: `https://aerva.in/index.html?view=cohost&invite=${encodeURIComponent(token)}` });
      return true;
    }
    if (b.resendCohostInvite) {
      const row = (await sql`SELECT id, invited_email, access, permissions, listing_ids, invited_at FROM cohosts
                             WHERE id = ${Number(b.resendCohostInvite.id) || 0} AND host_id = ${me.host_id} AND status = 'invited'`)[0];
      if (!row) { res.status(404).json({ error: 'Invitation not found.' }); return true; }
      if (row.invited_at && Date.now() - new Date(row.invited_at).getTime() < 60 * 1000) {
        res.status(429).json({ error: 'The invitation was just sent. Wait a minute before sending it again.' }); return true;
      }
      await sql`UPDATE cohosts SET invited_at = now() WHERE id = ${row.id} AND status = 'invited'`;
      const token = inviteToken(row.id);
      const names = ownListings.filter(l => (row.listing_ids || []).map(Number).includes(Number(l.id))).map(l => l.property_name);
      const emailed = await emailCohostInvite({ to: row.invited_email, hostName: me.name || 'Your host', access: row.access, permissions: cleanPermissions(row.permissions), listingNames: names, token });
      await logAudit(sql, { action: 'cohost_invite_resent', success: true, actorType: 'host', actorIdentifier: String(me.host_id), targetType: 'cohost', targetId: row.id, metadata: { emailed } });
      res.status(200).json({ success: true, emailed, inviteLink: `https://aerva.in/index.html?view=cohost&invite=${encodeURIComponent(token)}` });
      return true;
    }
    if (b.updateCohost) {
      const a = readAccess(b.updateCohost);
      if (!a.listingIds.length) { res.status(400).json({ error: 'Choose at least one listing for this co-host.' }); return true; }
      const takenU = await takenMessage(a.listingIds, Number(b.updateCohost.id) || 0);
      if (takenU) { res.status(409).json({ error: takenU }); return true; }
      if (a.access === 'limited' && !a.permissions.length) { res.status(400).json({ error: 'Choose at least one thing this co-host can do.' }); return true; }
      const upd = await sql`
        UPDATE cohosts SET access = ${a.access}, permissions = ${JSON.stringify(a.permissions)}::jsonb, listing_ids = ${a.listingIds}
        WHERE id = ${Number(b.updateCohost.id) || 0} AND host_id = ${me.host_id} AND status IN ('invited', 'active')
        RETURNING id
      `;
      if (!upd.length) { res.status(404).json({ error: 'Co-host not found.' }); return true; }
      await logAudit(sql, { action: 'cohost_updated', success: true, actorType: 'host', actorIdentifier: String(me.host_id), targetType: 'cohost', targetId: upd[0].id, metadata: a });
      res.status(200).json({ success: true });
      return true;
    }
    if (b.removeCohost) {
      const upd = await sql`
        UPDATE cohosts SET status = 'removed', removed_at = now()
        WHERE id = ${Number(b.removeCohost.id) || 0} AND host_id = ${me.host_id} AND status IN ('invited', 'active')
        RETURNING id
      `;
      if (!upd.length) { res.status(404).json({ error: 'Co-host not found.' }); return true; }
      await logAudit(sql, { action: 'cohost_removed', success: true, actorType: 'host', actorIdentifier: String(me.host_id), targetType: 'cohost', targetId: upd[0].id });
      res.status(200).json({ success: true });
      return true;
    }
    res.status(400).json({ error: 'Unknown co-host request.' });
    return true;
  } catch (err) {
    console.error('co-host request failed:', err);
    res.status(500).json({ error: 'Could not complete that co-host request right now.' });
    return true;
  }
}

// An identity document must be a file uploaded to Aerva's own Blob store
// (blob-upload.js) — never any web address a request happens to carry. It
// is also what lets the admin delete it after review: a file anywhere else
// could not be deleted by us at all.
function isAervaBlobUrl(url) {
  return typeof url === 'string' && /^https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com\/[^\s]+$/i.test(url);
}
const ENCRYPTION_UNAVAILABLE = 'Bank and PAN details cannot be saved right now. Please try again later, or raise a request in the Resolution Center (Help → Raise a request).';

// A guest's email address is never shown to a host or co-host (owner, 11
// Nov 2026; the Privacy Policy says the same): every answer this endpoint
// gives has it taken out, and a name that was only ever the email address
// becomes "Guest". Emails Aerva sends to the guest are not affected.
const LOOKS_LIKE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const GUEST_NAME_KEYS = ['guest_name', 'guestName', 'guest_display_name', 'counterpart_name'];
function hideGuestEmails(v, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 8 || v instanceof Date) return v;
  if (Array.isArray(v)) { for (const x of v) hideGuestEmails(x, depth + 1); return v; }
  for (const k of Object.keys(v)) {
    if (k === 'guest_email' || k === 'guestEmail') { v[k] = null; if (k === 'guest_email' && !('guest_name' in v)) v.guest_name = 'Guest'; continue; }
    if (GUEST_NAME_KEYS.includes(k)) { if (v[k] == null || v[k] === '' || (typeof v[k] === 'string' && LOOKS_LIKE_EMAIL.test(v[k].trim()))) v[k] = 'Guest'; continue; }
    if (v[k] && typeof v[k] === 'object') hideGuestEmails(v[k], depth + 1);
  }
  return v;
}

module.exports = async (req, res) => {
  // Typed text can never become markup — see _plain-text.js.
  sanitizeBody(req);
  { const sendJson = res.json.bind(res); res.json = (body) => { try { hideGuestEmails(body); } catch (e) { /* sent as it is */ } return sendJson(body); }; }

  const allowedOrigin = 'https://aerva.in';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();

  // `let`, not `const`: a co-host request continues below AS the host it
  // is working for, once cohostGate() has checked what it may do.
  const session = requireGuestId(req);
  let guestId = session ? session.guestId : null;
  let cohostActor = null; // set when a co-host acts for the host (?actingHost=)
  if (!guestId) return res.status(401).json({ error: 'Please log in again.' });
  // Logged out everywhere, deleted, or the check could not run → refused
  // (isSessionRevoked covers deleted accounts and fails closed).
  if (await isSessionRevoked(sql, session.payload)) return res.status(401).json({ error: 'Please log in again.' });
  const accountId = guestId; // the person actually signed in, always

  // ---- IFSC → bank and branch (Payout details, co-host payout form) ----
  // GET ?ifsc=HDFC0001234 → { found, bank, branch, city, state, … }
  if (req.method === 'GET' && req.query && req.query.ifsc !== undefined) {
    const info = await bankCheck.lookupIfsc(req.query.ifsc);
    if (!info) return res.status(503).json({ error: 'Could not look up the branch right now.' });
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return res.status(200).json(info);
  }

  // ---- Aerva Host Agreement (see _host-agreement.js) ----
  // Every listing accepts the current version when submitted; a revision is
  // accepted (or declined) here, for all the host's listings at once.
  // GET ?hostAgreement=1 → { isHost, accepted, version, noticeAt, respondBy, declined }
  if (req.method === 'GET' && (req.query || {}).hostAgreement === '1' && (req.query || {}).actingHost === undefined) {
    try {
      const g = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      if (!g[0] || !g[0].host_id) return res.status(200).json({ isHost: false, accepted: false, version: HOST_AGREEMENT_VERSION });
      let h = {};
      try { h = (await sql`SELECT host_agreement_version, host_agreement_accepted_at, host_agreement_notice_version, host_agreement_notice_at, host_agreement_declined_at FROM hosts WHERE id = ${g[0].host_id}`)[0] || {}; }
      catch (err) {
        try { h = (await sql`SELECT host_agreement_version FROM hosts WHERE id = ${g[0].host_id}`)[0] || {}; } catch (e2) { h = {}; }
      }
      const { NOTICE_DAYS, revision } = require('./_host-agreement');
      // Only an 'accept' revision has to be accepted in the dashboard; a
      // 'notice' or 'minor' one does not (continuing to host is acceptance).
      const rev = revision();
      const noticed = h.host_agreement_notice_version === HOST_AGREEMENT_VERSION && h.host_agreement_notice_at;
      const listed = (await sql`SELECT count(*)::int AS n FROM listings WHERE host_id = ${g[0].host_id} AND status IN ('approved', 'pending', 'deactivated')`)[0].n > 0;
      // The agreement has ended (declined, a commission revision declined
      // or not acknowledged, or a revision not accepted in time): listings
      // are off until the host accepts the current agreement again.
      let offForAgreement = 0;
      try { offForAgreement = (await sql`SELECT count(*)::int AS n FROM listings WHERE host_id = ${g[0].host_id} AND status = 'deactivated' AND deactivated_by = 'agreement'`)[0].n; } catch (e) { offForAgreement = 0; }
      const declinedLast = h.host_agreement_declined_at && (!h.host_agreement_accepted_at || new Date(h.host_agreement_declined_at) > new Date(h.host_agreement_accepted_at));
      const ended = !!(offForAgreement > 0 || declinedLast);
      const upToDate = h.host_agreement_version === HOST_AGREEMENT_VERSION || (rev.kind !== 'accept' && !!h.host_agreement_version);
      return res.status(200).json({ isHost: true, hasListings: listed, accepted: upToDate && !ended, ended, listingsOff: offForAgreement, version: HOST_AGREEMENT_VERSION,
        revisionKind: rev.kind, revisionEffective: rev.effective,
        noticeAt: noticed ? h.host_agreement_notice_at : null,
        respondBy: noticed ? new Date(new Date(h.host_agreement_notice_at).getTime() + NOTICE_DAYS * 86400e3).toISOString() : null,
        declinedAt: h.host_agreement_declined_at || null });
    } catch (err) {
      return res.status(500).json({ error: 'Could not check the host agreement right now.' });
    }
  }
  // GET ?hostAgreements=1 → every agreement this host has accepted (and any
  // notice, decline or termination), newest first.
  if (req.method === 'GET' && (req.query || {}).hostAgreements === '1' && (req.query || {}).actingHost === undefined) {
    try {
      const g = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      if (!g[0] || !g[0].host_id) return res.status(200).json({ items: [] });
      let items = [];
      try {
        items = await sql`SELECT a.version, a.action, a.created_at, a.emailed, a.via, l.property_name AS listing
                          FROM host_agreement_acceptances a LEFT JOIN listings l ON l.id = a.listing_id
                          WHERE a.host_id = ${g[0].host_id} ORDER BY a.created_at DESC, a.id DESC LIMIT 200`;
      } catch (err) { items = []; }
      return res.status(200).json({ current: HOST_AGREEMENT_VERSION, items: items.map(r => ({ version: r.version, action: r.action, at: r.created_at, emailed: r.emailed, listing: r.listing || null })) });
    } catch (err) {
      return res.status(500).json({ error: 'Could not load your agreements right now.' });
    }
  }
  // GET ?hostAgreementText=<version> → the exact text of that version.
  if (req.method === 'GET' && typeof (req.query || {}).hostAgreementText === 'string') {
    try {
      const v = String(req.query.hostAgreementText).slice(0, 40);
      let row = null;
      try { row = (await sql`SELECT version, title, content, published_at FROM host_agreement_versions WHERE version = ${v}`)[0] || null; } catch (err) { row = null; }
      if (!row) {
        const a = require('./_host-agreement').loadAgreement();
        if (a && a.version === v) return res.status(200).json({ version: a.version, title: a.title, intro: a.intro, clauses: a.clauses });
        return res.status(404).json({ error: 'That version could not be found.' });
      }
      const c = row.content || {};
      return res.status(200).json({ version: row.version, title: row.title, intro: c.intro || '', clauses: c.clauses || [], publishedAt: row.published_at });
    } catch (err) {
      return res.status(500).json({ error: 'Could not load the agreement right now.' });
    }
  }
  // POST { acceptHostAgreement: { version } } — accepts the current version
  // for every listing of this host, emails a copy, and restores listings that
  // were deactivated only because a revision was not accepted.
  if (req.method === 'POST' && req.body && req.body.acceptHostAgreement && (req.query || {}).actingHost === undefined) {
    try {
      const g = await sql`SELECT g.host_id, g.email, g.name FROM guests g WHERE g.id = ${guestId}`;
      if (!g[0] || !g[0].host_id) return res.status(403).json({ error: 'Only hosts accept the host agreement.' });
      if ((req.body.acceptHostAgreement || {}).version !== HOST_AGREEMENT_VERSION) {
        return res.status(400).json({ error: 'Please accept the current host agreement.', agreementVersion: HOST_AGREEMENT_VERSION });
      }
      const hostId = g[0].host_id;
      const ctx = requestContext(req);
      const mine = await sql`SELECT id, property_name, status FROM listings WHERE host_id = ${hostId} AND status IN ('approved', 'pending', 'deactivated', 'draft', 'rejected')`;
      const r = await require('./_host-agreement').recordAcceptance(sql, { hostId, guestId, email: g[0].email, name: g[0].name || '',
        listings: mine.map(l => ({ id: l.id, name: l.property_name })), ip: ctx.ip, via: 'dashboard' });
      // Listings switched off only because the agreement ended come back,
      // unless their name was taken meanwhile (one name per pincode).
      const restored = [], keptOff = [];
      let off = [];
      try { off = await sql`SELECT id, property_name, pincode, property_type, listing_type FROM listings WHERE host_id = ${hostId} AND status = 'deactivated' AND deactivated_by = 'agreement'`; } catch (e) { off = []; }
      const hs = (await sql`SELECT hosting_status FROM hosts WHERE id = ${hostId}`)[0] || {};
      if (hs.hosting_status !== 'deactivated') {
        for (const l of off) {
          if ((l.listing_type || 'stay') === 'stay') {
            const clash = await findNameClashInPincode(sql, { propertyName: l.property_name, pincode: l.pincode, propertyType: l.property_type, excludeListingId: l.id });
            if (clash) { keptOff.push(l.property_name); continue; }
          }
          await sql`UPDATE listings SET status = 'approved', deactivated_by = NULL, deactivated_at = NULL WHERE id = ${l.id} AND status = 'deactivated' AND deactivated_by = 'agreement'`;
          restored.push(l.id);
        }
      }
      // Accepting again after the agreement ended also accepts the commission
      // in force or announced: a revision declined (or left unanswered) is
      // acknowledged now, so it does not end the agreement again.
      try {
        await sql`UPDATE fee_rate_notices n SET acknowledged_at = now() FROM fee_rates r
                  WHERE n.host_id = ${hostId} AND r.id = n.rate_id AND r.status = 'set' AND n.acknowledged_at IS NULL`;
      } catch (e) { /* database update not applied yet */ }
      await logAudit(sql, { action: 'host_agreement_accepted', success: true, actorType: 'host', actorIdentifier: String(hostId),
        targetType: 'host', targetId: hostId, metadata: { version: HOST_AGREEMENT_VERSION, ip: ctx.ip, via: 'dashboard', listings: mine.map(l => l.id), restored, emailed: r.emailed } });
      return res.status(200).json({ success: true, version: HOST_AGREEMENT_VERSION, emailed: r.emailed, restored: restored.length,
        keptOff: keptOff.length ? keptOff : undefined });
    } catch (err) {
      console.error('acceptHostAgreement failed:', err);
      return res.status(500).json({ error: 'Could not save your acceptance right now. Please try again.' });
    }
  }
  // ---- Commission revisions (Admin → Commission settings, _rates.js) ----
  // GET ?rateNotices=1 → revisions waiting for this host's answer, and the
  // host's commission now (one figure, not per property type).
  if (req.method === 'GET' && (req.query || {}).rateNotices === '1' && (req.query || {}).actingHost === undefined) {
    try {
      const g = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      if (!g[0] || !g[0].host_id) return res.status(200).json({ notices: [], commission: '' });
      const R = require('./_rates');
      const types = (await sql`SELECT DISTINCT CASE WHEN listing_type = 'experience' THEN 'Experience' ELSE COALESCE(property_type, 'Other') END AS t
                               FROM listings WHERE host_id = ${g[0].host_id} AND status IN ('approved', 'pending', 'deactivated')`).map(x => R.PROPERTY_TYPES.includes(x.t) ? x.t : 'Other');
      const rates = [];
      for (const t of [...new Set(types)]) rates.push(await R.rateAt(sql, 'host', t));
      // One commission for the host, never a rate per property type.
      const v = [...new Set(rates.map(Number))].sort((x, y) => x - y);
      const commission = !v.length ? '' : v.length === 1 ? `${v[0]}%` : `${v[0]}–${v[v.length - 1]}%`;
      return res.status(200).json({ notices: await R.pendingNotices(sql, g[0].host_id), commission });
    } catch (err) {
      return res.status(500).json({ error: 'Could not load commission notices right now.' });
    }
  }
  // POST { answerRateNotice: { id } } — "Got it": hides the notice. Commission
  // revisions are information only (owner, 9 Nov 2026): there is nothing to
  // decline, and nothing ends (an old page sending accept:false is treated
  // the same).
  if (req.method === 'POST' && req.body && req.body.answerRateNotice && (req.query || {}).actingHost === undefined) {
    try {
      const g = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      if (!g[0] || !g[0].host_id) return res.status(403).json({ error: 'Only hosts can do this.' });
      const { id } = req.body.answerRateNotice;
      const ctx = requestContext(req);
      const n = (await sql`SELECT n.id, n.rate_id FROM fee_rate_notices n JOIN fee_rates r ON r.id = n.rate_id
                           WHERE n.id = ${Number(id) || 0} AND n.host_id = ${g[0].host_id} AND r.status = 'set' AND r.effective_from > now()
                             AND n.acknowledged_at IS NULL AND n.declined_at IS NULL`)[0];
      if (!n) return res.status(200).json({ success: true });
      await sql`UPDATE fee_rate_notices SET acknowledged_at = now() WHERE id = ${n.id}`;
      await logAudit(sql, { action: 'commission_revision_seen', success: true, actorType: 'host', actorIdentifier: String(g[0].host_id),
        targetType: 'host', targetId: g[0].host_id, metadata: { notice: n.id, rate: n.rate_id, ip: ctx.ip } });
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('answerRateNotice failed:', err);
      return res.status(500).json({ error: 'Could not save your answer right now. Please try again.' });
    }
  }
  // POST { declineHostAgreement: { version } } — the agreement ends: live
  // listings are deactivated; confirmed bookings go ahead, payouts are paid.
  if (req.method === 'POST' && req.body && req.body.declineHostAgreement && (req.query || {}).actingHost === undefined) {
    try {
      const g = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      if (!g[0] || !g[0].host_id) return res.status(403).json({ error: 'Only hosts can do this.' });
      const ctx = requestContext(req);
      const ids = await require('./_host-agreement').endAgreement(sql, g[0].host_id, { action: 'declined', guestId, ip: ctx.ip, via: 'dashboard' });
      await logAudit(sql, { action: 'host_agreement_declined', success: true, actorType: 'host', actorIdentifier: String(g[0].host_id),
        targetType: 'host', targetId: g[0].host_id, metadata: { version: HOST_AGREEMENT_VERSION, ip: ctx.ip, listingsDeactivated: ids } });
      return res.status(200).json({ success: true, listingsDeactivated: ids.length });
    } catch (err) {
      console.error('declineHostAgreement failed:', err);
      return res.status(500).json({ error: 'Could not save your answer right now. Please try again.' });
    }
  }

  // ---- Co-hosts: managing them, and being one ----
  const handledCohost = await handleCohostModes(req, res, accountId);
  if (handledCohost) return;

  // ---- Payouts sent to me (as host, or as a co-host) ----
  // GET ?myPayouts=1 → list; GET ?payoutDetail=<id> → one summary. Only
  // ever the signed-in person's own payouts.
  // ---- Host setup checklist (owner, 9 Nov 2026) ----
  // GET ?setupChecklist=1 → what a host still has to do before they can be
  // booked and paid smoothly, each with where to do it.
  if (req.method === 'GET' && (req.query || {}).setupChecklist === '1' && req.query.actingHost === undefined) {
    try {
      const items = await require('./_setup-steps').hostSteps(sql, accountId);
      return res.status(200).json({ items, done: items.every(i => i.done || i.optional) });
    } catch (err) {
      console.error('setupChecklist failed:', err);
      return res.status(500).json({ error: 'Could not load this right now.' });
    }
  }
  // ---- Monthly payout statement for the host's CA (owner, 9 Nov 2026) ----
  // GET ?payoutStatement=YYYY-MM → CSV of every payout SENT to this account
  // that month (as host, or as co-host): booking, stay, gross, Aerva's
  // commission, co-host shares, deductions, the amount TDS is deducted on,
  // TDS (rate, PAN given), net, date sent and bank reference — with totals.
  // India time.
  if (req.method === 'GET' && req.query && typeof req.query.payoutStatement === 'string' && req.query.actingHost === undefined) {
    const m = /^(\d{4})-(\d{2})$/.exec(req.query.payoutStatement);
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return res.status(400).json({ error: 'Choose a month.' });
    const start = `${m[1]}-${m[2]}-01`;
    const end = Number(m[2]) === 12 ? `${Number(m[1]) + 1}-01-01` : `${m[1]}-${String(Number(m[2]) + 1).padStart(2, '0')}-01`;
    try {
      const me = (await sql`SELECT host_id, name, email FROM guests WHERE id = ${accountId}`)[0] || {};
      const rows = await sql`
        SELECT p.id, p.payee_type, COALESCE(to_jsonb(p)->>'kind', 'booking') AS kind, p.gross, p.commission, p.cohost_shares, p.deductions, p.tds, p.tds_rate, p.pan_furnished, p.net,
               (to_jsonb(p)->>'tds_base')::numeric AS tds_base,
               COALESCE((to_jsonb(p)->>'gst_passed')::numeric, 0) AS gst_passed, COALESCE((to_jsonb(p)->>'tcs')::numeric, 0) AS tcs,
               COALESCE((to_jsonb(p)->>'commission_gst')::numeric, 0) AS commission_gst,
               p.deducted_penalty_ids, p.sent_at, p.reference, COALESCE(o.confirmation_code, '#' || o.id) AS code, o.suite_name, o.arrival, o.departure
        FROM payouts p JOIN orders o ON o.id = p.order_id
        WHERE p.status = 'sent' AND (p.sent_at AT TIME ZONE 'Asia/Kolkata') >= ${start}::timestamp AND (p.sent_at AT TIME ZONE 'Asia/Kolkata') < ${end}::timestamp
          AND ((p.payee_type = 'host' AND p.host_id = ${me.host_id || 0}) OR (p.payee_type = 'cohost' AND p.payee_guest_id = ${accountId}))
        ORDER BY p.sent_at, p.id`;
      const q = (v) => { const t = v == null ? '' : String(v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
      const d = (v) => v ? new Date(v).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : '';
      const n = (v) => (Math.round(Number(v || 0) * 100) / 100).toFixed(2);
      // A coupon a co-host paid and the host agreed to cover (_cohost-coupon.js)
      // is moved between the two payouts: it has its own column (− for the
      // host, + for the co-host) and is in neither Gross nor Deductions, so
      // Net = Gross − commission − co-host shares − deductions − TDS +
      // coupon reimbursement on every row. The host's TDS is unchanged by it;
      // the co-host's row carries TDS on the reimbursement, at their rate.
      // "TDS deducted on": the amount credited that each row's TDS applies to
      // (what Form 26AS shows as the amount credited) — for a booking, the amount
      // due after commission and co-host shares; for a reimbursement to a
      // co-host, the coupon amount.
      const head = ['Payout ID', 'As', 'Type', 'Booking', 'Listing', 'Check-in', 'Check-out', 'Gross (INR)', 'Aerva commission (INR)', 'GST on commission (INR)', 'Co-host shares (INR)', 'Deductions (INR)', 'TDS deducted on (INR)', 'TDS (INR)', 'TDS rate %', 'PAN given', 'Coupon reimbursement (INR)', 'GST passed to you (INR)', 'TCS (INR)', 'Net paid (INR)', 'Sent on', 'Bank reference', 'Notes'];
      const lines = [`Aerva payout statement — ${me.name || me.email || ''} — ${m[1]}-${m[2]}`, '', head.join(',')];
      const tot = { gross: 0, commission: 0, commissionGst: 0, cohost: 0, deductions: 0, tds: 0, net: 0, reimb: 0, tdsOn: 0, gst: 0, tcs: 0 };
      const rupees = (v) => '₹' + (Math.round(Number(v || 0) * 100) / 100).toLocaleString('en-IN');
      let anyReimb = false;
      const js = [];
      for (const r of rows) {
        const isReimb = r.kind === cohostCoupon.PAYOUT_KIND;
        const taken = isReimb ? [] : await cohostCoupon.deductionLines(sql, r.deducted_penalty_ids || []);
        const takenSum = taken.reduce((t, x) => t + x.amount, 0);
        const gross = isReimb ? 0 : Number(r.gross) || 0, deductions = (Number(r.deductions) || 0) - takenSum, reimb = isReimb ? Number(r.gross) || 0 : -takenSum;
        const tdsOn = r.tds_base != null ? Number(r.tds_base) : (r.payee_type === 'host' && !isReimb ? (Number(r.gross) || 0) - (Number(r.commission) || 0) - (Number(r.cohost_shares) || 0) : Number(r.gross) || 0);
        const note = isReimb
          ? `Coupon for booking ${r.code}: +${rupees(r.gross)} (reimbursed by host)` + (Number(r.tds) > 0 ? `; TDS ₹${n(r.tds)} at ${Number(r.tds_rate) || 0}%; ₹${n(r.net)} paid` : '; no TDS due on it')
          : taken.map(x => `${x.label}: −${rupees(x.amount)}`).join('; ');
        if (isReimb || taken.length) anyReimb = true;
        lines.push([r.id, r.payee_type === 'host' ? 'Host' : 'Co-host', r.kind === 'deposit' ? 'Deposit compensation' : isReimb ? 'Coupon reimbursed by host' : 'Booking', r.code, r.suite_name, d(r.arrival), d(r.departure),
          n(gross), n(r.commission), n(r.commission_gst), n(r.cohost_shares), n(deductions), n(tdsOn), n(r.tds), n(r.tds_rate), r.pan_furnished ? 'Yes' : 'No', n(reimb), n(r.gst_passed), n(r.tcs), n(r.net), d(r.sent_at), r.reference || '', note].map(q).join(','));
        tot.gst += Number(r.gst_passed) || 0; tot.tcs += Number(r.tcs) || 0;
        js.push({ id: r.id, as: r.payee_type === 'host' ? 'Host' : 'Co-host', type: r.kind === 'deposit' ? 'Deposit compensation' : isReimb ? 'Coupon reimbursed by host' : 'Booking',
          booking: r.code, listing: r.suite_name, arrival: d(r.arrival), departure: d(r.departure), gross: Number(n(gross)), commission: Number(n(r.commission)), commissionGst: Number(n(r.commission_gst)), cohost: Number(n(r.cohost_shares)),
          deductions: Number(n(deductions)), reimb: Number(n(reimb)), tds: Number(n(r.tds)), tdsRate: Number(r.tds_rate) || 0, gst: Number(n(r.gst_passed)), tcs: Number(n(r.tcs)), net: Number(n(r.net)),
          sentOn: d(r.sent_at), reference: r.reference || '', note });
        tot.gross += gross; tot.commission += Number(r.commission) || 0; tot.commissionGst += Number(r.commission_gst) || 0; tot.cohost += Number(r.cohost_shares) || 0;
        tot.deductions += deductions; tot.tds += Number(r.tds) || 0; tot.net += Number(r.net) || 0; tot.reimb += reimb; tot.tdsOn += tdsOn;
      }
      lines.push(['Total', '', '', '', '', '', '', n(tot.gross), n(tot.commission), n(tot.commissionGst), n(tot.cohost), n(tot.deductions), n(tot.tdsOn), n(tot.tds), '', '', n(tot.reimb), n(tot.gst), n(tot.tcs), n(tot.net), '', '', ''].map(q).join(','));
      if (tot.gst || tot.tcs) lines.push('GST passed to you: the GST guests paid on stays you supplied as a GST-registered host, for you to pay on your GST return. TCS: tax collected at source (section 52 of the CGST Act), deposited by Aerva against your GSTIN; claim it on your GST return.');
      if (tot.commissionGst) lines.push('GST on commission: 18% GST on Aerva’s commission, deducted from the payout. Aerva’s monthly tax invoice for it is under Payouts → Commission invoices.');
      lines.push('', 'TDS is deducted under section 194-O and credited against your PAN; it shows in your Form 26AS. Questions: raise a request in the Resolution Center at aerva.in/index.html?view=help');
      lines.push('TDS deducted on: the amount credited to you that the row’s TDS applies to, as in Form 26AS (for a booking, the amount due after Aerva’s commission and co-host shares).');
      if (anyReimb) lines.push('Coupon reimbursement: a guest’s cancellation coupon paid by a co-host and covered by the host, moved by Aerva between their two payouts, with no commission and no fee. Host: the full coupon amount is taken after the host’s own TDS, which it does not change. Co-host: TDS is deducted from the reimbursement at the co-host’s own rate, as on their share (0.1% with a PAN; 5% without one or with an inoperative PAN); it is in the TDS column of that row, counts in the co-host’s total for the year and shows in their Form 26AS. Please confirm the treatment in your books with your CA.');
      // ?format=json: the same statement for the printable page (host-payouts.html).
      if (req.query.format === 'json') {
        const L = require('./_legal').LEGAL;
        let gstins = [];
        try { gstins = me.host_id ? (await require('./_host-gst').list(sql, me.host_id)).map(x => x.gstin) : []; } catch (e) { gstins = []; }
        const r2 = (v) => Math.round(v * 100) / 100;
        return res.status(200).json({
          month: `${m[1]}-${m[2]}`, payee: { name: me.name || me.email || '', gstins },
          aerva: { name: L.name, gstin: require('./_legal').gstin(), pan: L.pan, tan: L.tan, address: L.officeShown, email: L.email },
          rows: js, totals: Object.fromEntries(Object.entries(tot).map(([k, v]) => [k, r2(v)])), anyReimb
        });
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="aerva-payouts-${m[1]}-${m[2]}.csv"`);
      return res.status(200).send('\ufeff' + lines.join('\r\n'));
    } catch (err) {
      console.error('payoutStatement failed:', err);
      return res.status(500).json({ error: 'Could not make the statement right now.' });
    }
  }
  if (req.method === 'GET' && req.query && (req.query.myPayouts === '1' || req.query.payoutDetail !== undefined) && req.query.actingHost === undefined) {
    try {
      const me = (await sql`SELECT host_id FROM guests WHERE id = ${accountId}`)[0] || {};
      if (req.query.payoutDetail !== undefined) {
        const sum = await loadPayoutSummary(sql, req.query.payoutDetail);
        // The host sees every payout on their bookings (theirs and their
        // co-hosts'). A co-host sees ONLY their own payouts — never the
        // host's, which carry the host's bank label and TDS (co-hosts never
        // get bank/payout access).
        const allowed = sum && ((me.host_id && Number(sum.hostId) === Number(me.host_id))
          || (sum.payeeType === 'cohost' && Number(sum.payeeGuestId) === Number(accountId)));
        if (!allowed || sum.status !== 'sent') return res.status(404).json({ error: 'Payout not found.' });
        return res.status(200).json({ payout: { ...sum, viewerIsPayee: (sum.payeeType === 'host' ? sum.hostId === me.host_id : sum.payeeGuestId === accountId) } });
      }
      let rows = [];
      try {
        rows = await sql`
          SELECT p.id, p.net, p.status, p.sent_at, p.arriving_by, p.payee_type, p.payee_guest_id, p.host_id, o.suite_name, o.arrival, o.departure,
                 COALESCE(to_jsonb(p)->>'kind', 'booking') AS kind, p.created_at,
                 to_jsonb(p)->>'failure_reason' AS failure_reason,
                 -- Why it has not arrived, for the person waiting for it
                 -- (owner, 12 Nov 2026): the bank details this payout is
                 -- going to, host's or co-host's.
                 CASE WHEN p.payee_type = 'host' THEN COALESCE(h.bank_status, '') <> 'verified'
                      ELSE COALESCE(cp.status, '') <> 'approved' END AS bank_not_ready,
                 CASE WHEN p.payee_type = 'host' THEN h.name ELSE pg.name END AS payee_name
          FROM payouts p JOIN orders o ON o.id = p.order_id JOIN hosts h ON h.id = p.host_id LEFT JOIN guests pg ON pg.id = p.payee_guest_id
          LEFT JOIN cohost_payout_profiles cp ON cp.guest_id = p.payee_guest_id
          WHERE p.status IN ('sent', 'due', 'processing', 'failed') AND (p.host_id = ${me.host_id || 0}
             OR (p.payee_type = 'cohost' AND p.payee_guest_id = ${accountId}))
          ORDER BY (p.status = 'sent'), COALESCE(p.sent_at, p.created_at) DESC LIMIT 200
        `;
      } catch (err) {
        // Older deployments: no cohost_payout_profiles, or payouts not made yet.
        try {
          rows = await sql`
            SELECT p.id, p.net, p.status, p.sent_at, p.arriving_by, p.payee_type, p.payee_guest_id, p.host_id, o.suite_name, o.arrival, o.departure,
                   COALESCE(to_jsonb(p)->>'kind', 'booking') AS kind, p.created_at,
                   CASE WHEN p.payee_type = 'host' THEN h.name ELSE pg.name END AS payee_name
            FROM payouts p JOIN orders o ON o.id = p.order_id JOIN hosts h ON h.id = p.host_id LEFT JOIN guests pg ON pg.id = p.payee_guest_id
            WHERE p.status = 'sent' AND (p.host_id = ${me.host_id || 0}
               OR (p.payee_type = 'cohost' AND p.payee_guest_id = ${accountId}))
            ORDER BY p.sent_at DESC LIMIT 200`;
        } catch (e2) { /* migration_payouts.sql not run yet */ }
      }
      const { whyNotSentForPayee } = require('./_money-ledger');
      return res.status(200).json({ payouts: rows.map(r => ({ id: r.id, amount: Number(r.net), sentAt: r.sent_at, arrivingBy: r.arriving_by, as: r.payee_type,
        // Not sent yet: say so, and say why (owner, 12 Nov 2026).
        state: r.status === 'sent' ? 'sent' : 'waiting',
        ...(r.status === 'sent' ? {} : whyNotSentForPayee(r)),
        payeeName: r.payee_name || '', mine: r.payee_type === 'host' ? (me.host_id != null && r.host_id === me.host_id) : r.payee_guest_id === accountId,
        listing: r.suite_name, arrival: r.arrival, departure: r.departure,
        // A deposit dispute paid to the host is its own payout (payouts.kind,
        // migration_payout_kinds.sql) — labelled like _payouts.js does.
        kind: r.kind === 'deposit' ? 'deposit' : r.kind === cohostCoupon.PAYOUT_KIND ? 'cohost-coupon' : /^adjustment/.test(r.kind) ? 'adjustment' : /^rest/.test(r.kind) ? 'rest' : 'booking',
        label: r.kind === 'deposit' ? 'Security deposit compensation' : r.kind === cohostCoupon.PAYOUT_KIND ? 'Coupon reimbursed by host' : /^adjustment/.test(r.kind) ? 'Booking changed after payout' : /^rest/.test(r.kind) ? 'Rest of booking payout' : 'Booking payout' })) });
    } catch (err) {
      console.error('payouts view failed:', err);
      return res.status(500).json({ error: 'Could not load payouts right now.' });
    }
  }

  // ---- A coupon a co-host paid: asking the host to cover it (_cohost-coupon.js) ----
  // Always the signed-in account itself, never "as" a host (no ?actingHost):
  //   GET  ?cohostCoupons=1 → { toAnswer: requests for me as the host,
  //                            mine: { askable, requests } as a co-host }
  //   POST { cohostCouponAsk: { orderId, note } }        the co-host asks (within 30 days)
  //   POST { cohostCouponAnswer: { requestId, accept } } the host's own account answers
  if (req.method === 'GET' && (req.query || {}).cohostCoupons === '1' && req.query.actingHost === undefined) {
    try {
      const host = await cohostCoupon.forHost(sql, accountId);
      const mine = await cohostCoupon.forCohost(sql, accountId);
      return res.status(200).json({ available: host.available && mine.available, answerDays: cohostCoupon.ANSWER_DAYS, askDays: cohostCoupon.ASK_DAYS, noteMax: cohostCoupon.NOTE_MAX,
        toAnswer: host.requests, mine: { askable: mine.askable || [], requests: mine.requests || [] } });
    } catch (err) {
      console.error('cohostCoupons failed:', err);
      return res.status(500).json({ error: 'Could not load this right now.' });
    }
  }
  if (req.method === 'POST' && req.body && (req.body.cohostCouponAsk || req.body.cohostCouponAnswer) && (req.query || {}).actingHost === undefined) {
    try {
      if (req.body.cohostCouponAsk) {
        const b = req.body.cohostCouponAsk;
        const request = await cohostCoupon.ask(sql, { orderId: b.orderId, cohostGuestId: accountId, note: b.note, from: 'later' });
        return res.status(200).json({ success: true, request });
      }
      const b = req.body.cohostCouponAnswer;
      if (typeof b.accept !== 'boolean') return res.status(400).json({ error: 'Choose Accept or Decline.' });
      const out = await cohostCoupon.answer(sql, { requestId: b.requestId, guestId: accountId, accept: b.accept });
      return res.status(200).json({ success: true, ...out });
    } catch (err) {
      if (!err.isUserFacing) console.error('cohost coupon request failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json(Object.assign({ error: err.isUserFacing ? err.message : 'Could not do that right now. Please try again.' }, err.extra || {}));
    }
  }

  // ---- A co-host working on a host's listings (?actingHost=<hostId>) ----
  if (req.query && req.query.actingHost !== undefined) {
    const gate = await cohostGate(req, res, accountId);
    if (!gate) return; // already answered with 403 / 400
    guestId = gate.ctx.ownerGuestId;
    cohostActor = { cohostId: gate.ctx.cohostId, guestId: accountId, ctx: gate.ctx };
  }

  // ---- Send an OTP to verify a host's phone number ----
  // Country-aware format validation (length + digits-only) happens
  // here, server-side, before anything is "sent" — never trusts
  // whatever the frontend already checked, since a direct API call
  // could skip that entirely. Actual SMS delivery is intentionally NOT
  // wired to a real provider yet — see the comment on otpForTesting
  // below for why, and what changes once a provider is chosen.
  if (req.method === 'POST' && req.body && req.body.sendHostPhoneOtp) {
    try {
      const { countryCode, localNumber } = req.body.sendHostPhoneOtp;
      const validation = validatePhoneNumber(countryCode, localNumber);
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }

      const guestRows = await sql`SELECT host_id, email FROM guests WHERE id = ${guestId}`;
      const guest = guestRows[0];
      if (!guest || !guest.host_id) {
        return res.status(403).json({ error: 'You do not have permission to do this.' });
      }

      // Rate-limited per host (not just per IP) — a host retrying OTP
      // requests for their own number shouldn't be able to spam
      // themselves (or, if their session were somehow compromised,
      // spam an SMS provider's bill) unlimited times.
      const recentSends = await countRecentAttempts(sql, {
        action: 'host_phone_otp_sent', windowMinutes: 10, byEmail: String(guest.host_id)
      });
      if (recentSends >= 5) {
        return res.status(429).json({ error: 'Too many code requests. Please wait a few minutes and try again.' });
      }

      const otp = String(crypto.randomInt(100000, 1000000)); // 6 digits, never starts with 0 so it always displays as 6 characters
      const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
      const OTP_LIFETIME_MINUTES = 10;

      await sql`
        UPDATE hosts SET
          phone_country_code = ${countryCode}, phone_otp_hash = ${otpHash},
          phone_otp_expires_at = now() + (${OTP_LIFETIME_MINUTES} || ' minutes')::interval,
          phone_otp_attempts = 0, phone_verified = FALSE
        WHERE id = ${guest.host_id}
      `;

      await logAudit(sql, {
        action: 'host_phone_otp_sent', success: true, actorType: 'host', actorIdentifier: String(guest.host_id),
        targetType: 'host', targetId: guest.host_id, metadata: { ip: getClientIp(req), countryCode }
      });

      // No real SMS provider is connected yet ("we'll take services
      // based on country the host belongs to, later on" — per the
      // request this was built for) — the OTP mechanism itself (
      // generation, hashing, expiry, attempt-limiting, verification) is
      // fully real and working; only the delivery step is a placeholder.
      // Returned directly in the response for now so the flow is
      // actually testable end to end without a provider connected —
      // this MUST be removed the moment a real SMS integration is
      // wired in, since shipping this to production as-is would defeat
      // the entire point of an OTP.
      return res.status(200).json({ success: true, otpForTesting: otp, note: 'No SMS provider connected yet — this code is returned directly for testing. Remove this field once a real provider is wired in.' });
    } catch (err) {
      console.error('host-listings (sendHostPhoneOtp) error:', err);
      return res.status(500).json({ error: 'Could not send a verification code right now. Please try again.' });
    }
  }

  // ---- Verify the OTP just sent ----
  if (req.method === 'POST' && req.body && req.body.verifyHostPhoneOtp) {
    try {
      const { otp } = req.body.verifyHostPhoneOtp;
      if (!otp || typeof otp !== 'string' || !/^[0-9]{6}$/.test(otp.trim())) {
        return res.status(400).json({ error: 'Please enter the 6-digit code.' });
      }

      const guestRows = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      const guest = guestRows[0];
      if (!guest || !guest.host_id) {
        return res.status(403).json({ error: 'You do not have permission to do this.' });
      }

      const hostRows = await sql`
        SELECT phone_otp_hash, phone_otp_expires_at, phone_otp_attempts
        FROM hosts WHERE id = ${guest.host_id}
      `;
      const host = hostRows[0];
      if (!host || !host.phone_otp_hash) {
        return res.status(400).json({ error: 'No verification code was requested — please request a new one.' });
      }
      if (new Date(host.phone_otp_expires_at) < new Date()) {
        return res.status(400).json({ error: 'This code has expired — please request a new one.' });
      }
      // Five wrong guesses invalidates the code entirely, rather than
      // leaving it guessable indefinitely within its 10-minute window —
      // a fresh OTP request is required after this, same recovery path
      // as an expired code.
      if (host.phone_otp_attempts >= 5) {
        return res.status(400).json({ error: 'Too many incorrect attempts — please request a new code.' });
      }

      const submittedHash = crypto.createHash('sha256').update(otp.trim()).digest('hex');
      if (submittedHash !== host.phone_otp_hash) {
        await sql`UPDATE hosts SET phone_otp_attempts = phone_otp_attempts + 1 WHERE id = ${guest.host_id}`;
        await logAudit(sql, {
          action: 'host_phone_otp_verified', success: false, actorType: 'host', actorIdentifier: String(guest.host_id),
          targetType: 'host', targetId: guest.host_id, metadata: { ip: getClientIp(req) }
        });
        return res.status(400).json({ error: 'Incorrect code — please try again.' });
      }

      await sql`
        UPDATE hosts SET phone_verified = TRUE, phone_otp_hash = NULL, phone_otp_expires_at = NULL, phone_otp_attempts = 0
        WHERE id = ${guest.host_id}
      `;
      await logAudit(sql, {
        action: 'host_phone_otp_verified', success: true, actorType: 'host', actorIdentifier: String(guest.host_id),
        targetType: 'host', targetId: guest.host_id, metadata: {}
      });
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('host-listings (verifyHostPhoneOtp) error:', err);
      return res.status(500).json({ error: 'Could not verify this code right now. Please try again.' });
    }
  }

  // ---- Unified 30-day status across this host's WHOLE portfolio, one
  // row per listing — the "Status" tab on host-dashboard.html. Separate
  // from the per-room Calendar tab on manage-listing.html, which is the
  // detailed view for ONE Resort at a time; this is the fast, at-a-
  // glance overview across everything a host manages.
  // ---- Host analytics ----
  // GET ?analytics=1 — one fetch returning the host's OWN paid bookings
  // aggregated by (month × listing × timing bucket), for a two-year
  // window. Folded in here as a mode rather than added as
  // /api/analytics.js because this project is at Vercel's 12-function
  // Hobby limit; a 13th file fails the whole deploy.
  //
  // Deliberately returns the GRAIN, not finished totals. Every filter the
  // dashboard offers — by listing, by stays vs experiences, by year,
  // month drill-down, year-on-year comparison — is a different grouping
  // of these same rows, so shipping the grain once lets all of that
  // happen instantly in the browser instead of a round trip per click.
  // The row count stays small: at most 24 months × listings × 3 buckets,
  // and only combinations that actually have a booking appear at all.
  //
  // Money is bucketed by the BOOKING month (orders.created_at), because
  // that is when the host is actually paid — the full payout lands at
  // booking time, not at check-in. Bucketing by arrival would report
  // money in a month it never arrived in.
  //
  // Each booking is then marked by whether its STAY has been delivered:
  //   current  — the guest has arrived (stay under way or finished)
  //   upcoming — the stay is still ahead
  // So 'upcoming' is revenue already banked against nights not yet
  // delivered: the host has the money but still owes the stay. Splitting
  // on booking month is what makes both meaningful at once — within one
  // arrival month every stay is either all past or all future, so that
  // grouping could never show both.
  //
  // Order status is returned as part of the grain rather than filtered
  // here, so the dashboard can answer "how many bookings did we take
  // that month" including ones later cancelled or refunded — history a
  // paid-only query erases. The dashboard defaults to paid, so money
  // figures are unaffected unless the host deliberately widens it.
  // ---- Host reviews a guest ----
  // POST { reviewGuest: { orderId, cleanliness, communication, respectful,
  // rules, comment } }
  //
  // Mirror of the guest's property review in guest-profile.js: all four
  // ratings and the comment mandatory, one per booking, inside the same
  // window, and published by the same daily sweep rather than here.
  if (req.method === 'POST' && req.body && req.body.reviewGuest) {
    try {
      const guestRows = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      const me = guestRows[0];
      if (!me || !me.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });

      const b = req.body.reviewGuest || {};
      const orderId = Number(b.orderId);
      if (!orderId) return res.status(400).json({ error: 'Which booking is this review for?' });

      // Scoped through listings.host_id, so a host can only ever review a
      // guest who actually stayed at one of their own properties.
      const rows = await sql`
        SELECT o.id, o.listing_id, o.guest_id, o.departure, o.status,
               (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date AS local_today
        FROM orders o JOIN listings l ON l.id = o.listing_id
        WHERE o.id = ${orderId} AND l.host_id = ${me.host_id}
      `;
      const order = rows[0];
      if (!order) return res.status(404).json({ error: 'Booking not found.' });
      if (order.status !== 'paid') return res.status(400).json({ error: 'Only completed stays can be reviewed.' });
      if (!order.guest_id) return res.status(400).json({ error: 'This booking has no guest account to review.' });
      // Judged on the property's calendar, not the server's.
      if (!submissionOpen(order.departure, order.local_today)) {
        return res.status(400).json({ error: `Reviews can be left for ${REVIEW_WINDOW_DAYS} days after checkout. This window has closed.` });
      }

      const FIELDS = ['cleanliness', 'communication', 'respectful', 'rules'];
      const vals = {};
      for (const f of FIELDS) {
        const v = Number(b[f]);
        if (!Number.isFinite(v) || v < 1 || v > 5) {
          return res.status(400).json({ error: `Please rate ${f === 'rules' ? 'rules followed' : f} between 1 and 5.` });
        }
        vals[f] = v;
      }
      const commentRaw = typeof b.comment === 'string' ? b.comment.trim() : '';
      let comment = commentRaw;   // no contact details in a review (16 Dec 2026 audit)
      try { comment = String(require('./_redact').redactContactInfo(commentRaw).displayText || commentRaw); } catch (e) { comment = commentRaw; }
      if (comment.length < 10) return res.status(400).json({ error: 'Please write at least 10 characters about this guest.' });

      // guest_reviews.rating predates the factor columns and is still read
      // by older code paths, so it is kept in step: the plain mean of the
      // four, not a weighted score, because that is what it always meant.
      // ROUNDED: the column is smallint in Neon, and any mean that is not a
      // whole number (5,4,4,4 -> 4.25) was rejected by Postgres, failing
      // the whole review with a 500. Nothing scores from this column any
      // more — standing uses the four factor columns — so rounding loses
      // nothing that matters.
      const blended = Math.round(FIELDS.reduce((a, f) => a + vals[f], 0) / FIELDS.length);

      const existing = await sql`SELECT id FROM guest_reviews WHERE order_id = ${order.id}`;
      if (existing.length) return res.status(409).json({ error: 'You have already reviewed this stay.' });

      const inserted = await sql`
        INSERT INTO guest_reviews
          (order_id, guest_id, host_id, listing_id, rating, comment,
           cleanliness, communication, respectful, rules)
        VALUES
          (${order.id}, ${order.guest_id}, ${me.host_id}, ${order.listing_id}, ${blended}, ${comment},
           ${vals.cleanliness}, ${vals.communication}, ${vals.respectful}, ${vals.rules})
        RETURNING id
      `;
      // No damage: the host releases the deposit with the review — refunded
      // on the next run instead of 24 hours after check-out (_deposits.js).
      let deposit = null;
      if (b.releaseDeposit === true) {
        deposit = await require('./_deposits').releaseEarly(sql, order.id, { hostId: me.host_id });
        if (deposit.refundOn) await logAudit(sql, { action: 'deposit_released_by_host', success: true, actorType: 'host', actorIdentifier: String(guestId), targetType: 'order', targetId: order.id, metadata: { refundOn: deposit.refundOn } });
      }
      await logAudit(sql, {
        action: 'guest_review_submitted', success: true, actorType: 'host', actorIdentifier: String(guestId),
        targetType: 'guest_review', targetId: inserted[0].id,
        metadata: { orderId: order.id, guestId: order.guest_id }
      });
      return res.status(200).json({ success: true, held: true, depositRefundOn: deposit && deposit.refundOn || null });
    } catch (err) {
      console.error('reviewGuest error:', err);
      return res.status(500).json({ error: 'Could not save your review right now.' });
    }
  }

  // ---- Host sends feedback about the website ----
  // POST { hostFeedback: { email, phone, category, message } }
  // One form for a host to tell Aerva something needs fixing or changing.
  // Email AND phone are both required: the point is being able to call
  // them back and understand the problem, and an email address alone has
  // repeatedly not been enough for that.
  //
  // Stored in audit_log rather than a new table, so this needs no
  // migration; the full message lives in the metadata. Also emailed to
  // hello@aerva.in so nobody has to remember to go and look.
  if (req.method === 'POST' && req.body && req.body.hostFeedback) {
    const fb = req.body.hostFeedback || {};
    const email = String(fb.email || '').trim().toLowerCase();
    const phoneRaw = String(fb.phone || '').trim();
    const message = String(fb.message || '').trim();
    const category = String(fb.category || 'Other').trim().slice(0, 60);

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return res.status(400).json({ error: 'Please enter an email address we can reply to.' });
    }
    // Same normaliser the rest of the platform uses, so a number typed
    // any of the usual ways is accepted and stored one way.
    const phone = normalizeToE164(phoneRaw);
    if (!phone) {
      return res.status(400).json({ error: 'Please enter a phone number with its country code, like +919876543210, so we can call you back.' });
    }
    if (message.length < 10) {
      return res.status(400).json({ error: 'Please tell us a little more about what needs looking at (at least 10 characters).' });
    }
    if (message.length > 4000) {
      return res.status(400).json({ error: 'That message is too long — please keep it under 4000 characters.' });
    }

    // A host could otherwise paste the same thing repeatedly, by accident
    // or otherwise, and every one of those is an email to the team.
    const recent = await countRecentAttempts(sql, {
      action: 'host_feedback', windowMinutes: 60, byActor: String(guestId), onlyFailures: false
    });
    if (recent >= 5) {
      return res.status(429).json({ error: 'Thank you, we have received your messages. Please allow us a little time to respond before sending more.' });
    }

    const who = await sql`
      SELECT g.id, g.name, g.email AS account_email, h.id AS host_id
      FROM guests g LEFT JOIN hosts h ON h.id = g.host_id
      WHERE g.id = ${guestId}
    `;
    const me = who[0] || {};

    await logAudit(sql, {
      action: 'host_feedback', success: true, actorType: 'host', actorIdentifier: String(guestId),
      targetType: 'host', targetId: me.host_id || null,
      metadata: {
        category, message, replyEmail: email, replyPhone: phone,
        accountEmail: me.account_email || null, name: me.name || null, ip: getClientIp(req)
      }
    });

    // Emailed for visibility. A send failure must not lose the feedback —
    // it is already recorded above — so the host still gets a thank you.
    try {
      if (process.env.RESEND_API_KEY) {
        const esc = (t) => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        const html = `
          <div style="font-family:sans-serif; max-width:560px;">
            <h2 style="font-family:Georgia,serif;">Host feedback: ${esc(category)}</h2>
            <p><strong>${esc(me.name || 'A host')}</strong> (account ${esc(me.account_email || '—')}, host id ${esc(me.host_id || '—')})</p>
            <p>Reply to: <strong>${esc(email)}</strong> &middot; <strong>${esc(phone)}</strong></p>
            <hr>
            <p style="white-space:pre-wrap;">${esc(message)}</p>
          </div>`;
        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            // Where the team actually reads it: set FEEDBACK_EMAIL in Vercel
            // to any inbox. Every message is also saved and listed in
            // Admin → Feedback, so nothing is lost if email fails.
            from: 'Aerva <hello@aerva.in>', to: process.env.FEEDBACK_EMAIL || 'hello@aerva.in', reply_to: email,
            subject: `Host feedback (${category}) from ${me.name || email}`, html
          })
        });
      }
    } catch (err) {
      console.error('host feedback email failed (feedback itself is saved):', err);
    }

    return res.status(200).json({ success: true, reference: `FB-${Date.now().toString(36).toUpperCase().slice(-6)}`,
      message: 'Thank you — we have your note and will be in touch on the number you gave us.' });
  }

  // ---- Host views a guest's profile ----
  // GET ?guestProfileForOrder=<orderId>
  // Only a guest's NAME and the published reviews other hosts have left
  // about them — never email, phone, photo, spend or booking history.
  //
  // Keyed on the BOOKING, not a guest id, so a host can only ever look up
  // someone who actually booked one of their own properties. Allowed from
  // the moment the booking is confirmed, and still after checkout or a
  // cancellation — the relationship happened, so the host keeps the view.
  // GET ?guestReviewsForConversation=<conversationId>
  // Before a booking (a question to the host): the guest's reviews from
  // other hosts, and their first name — nothing else (owner, 24 Nov 2026:
  // "unless guest book it host can't see these details or cohost also …
  // Only review for guest and host will be visible").
  // GET ?aryaReviews=1[&listingId=] — what Arya noticed this host change
  // and, once its window has passed, how bookings moved (_arya-review.js).
  if (req.method === 'GET' && req.query.aryaReviews === '1') {
    try {
      const me = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!me || !me.host_id) return res.status(200).json({ changes: [] });
      const AR = require('./_arya-review');
      const lid = Number(req.query.listingId) || 0;
      return res.status(200).json({ changes: await AR.forHost(sql, me.host_id, { listingIds: lid ? [lid] : null, limit: lid ? 5 : 20 }),
        window: AR.windowText(await AR.windowMinutes(sql)) });
    } catch (err) { console.error('aryaReviews failed:', err); return res.status(200).json({ changes: [] }); }
  }

  if (req.method === 'GET' && req.query.guestReviewsForConversation !== undefined) {
    try {
      const cid = Number(req.query.guestReviewsForConversation);
      const meRows = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      const me = meRows[0];
      if (!cid || !me || !me.host_id) return res.status(404).json({ error: 'Conversation not found.' });
      const c = (await sql`SELECT c.guest_id, g.name FROM conversations c JOIN listings l ON l.id = c.listing_id JOIN guests g ON g.id = c.guest_id
                           WHERE c.id = ${cid} AND l.host_id = ${me.host_id}`)[0];
      if (!c) return res.status(404).json({ error: 'Conversation not found.' });
      const reviews = await sql`
        SELECT published_at, comment, rating, cleanliness, communication, respectful, rules
        FROM guest_reviews
        WHERE guest_id = ${c.guest_id} AND published_at IS NOT NULL AND admin_reverted_at IS NULL
        ORDER BY published_at DESC, id DESC LIMIT 50`;
      const n = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : 0; };
      const pick = (f) => GUEST_FACTORS.map(x => ({ key: x.key, label: x.label, value: Number(f[x.key].toFixed(2)) })).filter(x => x.value > 0);
      const out = reviews.map(r => {
        const f = { cleanliness: n(r.cleanliness), communication: n(r.communication), respectful: n(r.respectful), rules: n(r.rules) };
        const rated = GUEST_FACTORS.some(x => f[x.key] > 0);
        const d = new Date(r.published_at);
        return { month: isNaN(d) ? null : d.toISOString().slice(0, 7), score: rated ? reviewScore(f, GUEST_FACTORS) : (n(r.rating) || null), factors: rated ? pick(f) : [], comment: String(r.comment || '') };
      });
      const rated = reviews.filter(r => r.cleanliness != null);
      const avg = (k) => rated.reduce((a, r) => a + n(r[k]), 0) / (rated.length || 1);
      const sumF = rated.length ? { cleanliness: avg('cleanliness'), communication: avg('communication'), respectful: avg('respectful'), rules: avg('rules') } : null;
      return res.status(200).json({
        guest: { name: String(c.name || 'Guest').trim().split(/\s+/)[0] || 'Guest' },
        reviewsOnly: true,
        summary: sumF ? { count: reviews.length, score: reviewScore(sumF, GUEST_FACTORS), factors: pick(sumF) } : { count: reviews.length },
        reviews: out
      });
    } catch (err) {
      console.error('guestReviewsForConversation error:', err);
      return res.status(500).json({ error: 'Could not load this guest right now.' });
    }
  }

  if (req.method === 'GET' && req.query.guestProfileForOrder !== undefined) {
    try {
      const orderId = Number(req.query.guestProfileForOrder);
      if (!orderId) return res.status(400).json({ error: 'Which booking?' });
      const meRows = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      const me = meRows[0];
      if (!me || !me.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });

      const rows = await sql`
        SELECT o.guest_id, g.id, g.name, g.created_at, g.profile_photo_url, g.host_id,
               g.profile_work, g.profile_hobbies, g.profile_about
        FROM orders o
        JOIN listings l ON l.id = o.listing_id
        JOIN guests g ON g.id = o.guest_id
        WHERE o.id = ${orderId} AND l.host_id = ${me.host_id}
          AND o.status IN ('paid', 'cancelled')
      `;
      // Same answer for "not yours" and "does not exist": a host must not
      // be able to probe which booking ids are real.
      if (!rows.length) return res.status(404).json({ error: 'Booking not found.' });
      const guest = rows[0];

      // Published and not reverted only — exactly what the review policy
      // allows anyone to read. A review still held (double-blind) stays
      // hidden, including the viewing host's own.
      const reviews = await sql`
        SELECT published_at, comment, rating, cleanliness, communication, respectful, rules
        FROM guest_reviews
        WHERE guest_id = ${guest.guest_id}
          AND published_at IS NOT NULL AND admin_reverted_at IS NULL
        ORDER BY published_at DESC, id DESC
        LIMIT 50
      `;
      const n = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : 0; };
      const pick = (f) => GUEST_FACTORS.map(x => ({ key: x.key, label: x.label, value: Number(f[x.key].toFixed(2)) })).filter(x => x.value > 0);
      const out = reviews.map(r => {
        const f = { cleanliness: n(r.cleanliness), communication: n(r.communication), respectful: n(r.respectful), rules: n(r.rules) };
        const rated = GUEST_FACTORS.some(x => f[x.key] > 0);
        const d = new Date(r.published_at);
        return {
          month: isNaN(d) ? null : d.toISOString().slice(0, 7),
          // Older reviews carry only the single overall rating.
          score: rated ? reviewScore(f, GUEST_FACTORS) : (n(r.rating) || null),
          factors: rated ? pick(f) : [],
          comment: String(r.comment || '')
        };
      });
      const rated = reviews.filter(r => r.cleanliness != null);
      const avg = (k) => rated.reduce((a, r) => a + n(r[k]), 0) / (rated.length || 1);
      const sumF = rated.length ? { cleanliness: avg('cleanliness'), communication: avg('communication'), respectful: avg('respectful'), rules: avg('rules') } : null;
      // The same three sections a guest sees on a host's profile: who
      // they are, where they have been with Aerva, and what others have
      // said. Still no email, phone or spend — see the note above.
      let viewerAbout = null;
      try { viewerAbout = ((await sql`SELECT profile_about FROM guests WHERE id = ${guestId}`)[0] || {}).profile_about || null; } catch (e) {}
      const profile = await buildProfile(sql, guest, { viewerAbout });

      // The guest's badge (tier_current, as the guest's own header shows it) and
      // the id the host's "how was this earned" popover asks about (_badge-facts.js).
      let tier = null;
      try {
        const cur = await sql`SELECT tier_key FROM tier_current WHERE subject_type = 'guest' AND subject_id = ${guest.guest_id}`;
        const T = require('./_tiers'); const t = T.tierByKey(T.GUEST_TIERS, cur[0] && cur[0].tier_key);
        tier = t && t.key !== 'guest' ? { key: t.key, label: t.label } : null;
      } catch (e) { tier = null; }
      return res.status(200).json({
        guest: { name: profile.name, id: guest.guest_id, tier },
        profile,
        summary: sumF ? { count: reviews.length, score: reviewScore(sumF, GUEST_FACTORS), factors: pick(sumF) } : { count: reviews.length },
        reviews: out
      });
    } catch (err) {
      console.error('guestProfileForOrder error:', err);
      return res.status(500).json({ error: 'Could not load this guest right now.' });
    }
  }

  // GET ?priceCheck=1&listingId=&min=&max= → prices of similar homes, guest
  // demand and how offers did (_price-check.js; owner, 16 Dec 2026).
  if (req.method === 'GET' && req.query.priceCheck === '1') {
    try {
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });
      const out = await require('./_price-check').hostReport(sql, { hostId: g.host_id, listingId: Number(req.query.listingId) || 0, min: req.query.min, max: req.query.max });
      if (out.error) return res.status(out.status || 400).json({ error: out.error });
      return res.status(200).json(out);
    } catch (err) {
      console.error('priceCheck failed:', err);
      return res.status(500).json({ error: 'Could not load the price check right now. Please try again.' });
    }
  }
  // GET ?coach=1&listingId= → Arya's plan when bookings are not coming (_host-coach.js).
  // ---- Commission invoices (_fee-invoices.js; owner, 18 Dec 2026) ----
  // GET ?commissionInvoices=1 → Aerva's monthly tax invoices to this host for
  // its commission and the GST on it (finished months are issued on first look).
  if (req.method === 'GET' && req.query.commissionInvoices === '1') {
    try {
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });
      return res.status(200).json(await require('./_fee-invoices').forHost(sql, g.host_id));
    } catch (err) {
      console.error('commissionInvoices failed:', err.message);
      return res.status(500).json({ error: 'Could not load your commission invoices right now. Please try again in a minute.' });
    }
  }
  // ---- GST registration (_host-gst.js; owner, 18 Dec 2026: "same as MMT") ----
  // GET ?gstRegistrations=1 → this host's GSTINs in use.
  // POST { gstRegistration: { action: 'add', gstin, legalName, address } | { action: 'remove', id } }
  if ((req.method === 'GET' && req.query.gstRegistrations === '1') || (req.method === 'POST' && req.body && req.body.gstRegistration)) {
    try {
      const g = (await sql`SELECT g.host_id, h.pan_number FROM guests g JOIN hosts h ON h.id = g.host_id WHERE g.id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });
      const HG = require('./_host-gst');
      if (req.method === 'GET') return res.status(200).json({ registrations: await HG.list(sql, g.host_id), tcsRate: HG.TCS_RATE });
      const b = req.body.gstRegistration || {};
      let out;
      if (b.action === 'add') {
        const { decryptField } = require('./_secure-fields');
        let pan = null; try { pan = g.pan_number ? decryptField(g.pan_number) : null; } catch (e) { pan = null; }
        out = await HG.add(sql, { hostId: g.host_id, gstin: b.gstin, legalName: b.legalName, address: b.address, hostPan: pan });
      } else if (b.action === 'remove') out = await HG.remove(sql, { hostId: g.host_id, id: b.id });
      else return res.status(400).json({ error: 'Something went wrong. Please refresh the page and try again.' });
      return out.error ? res.status(out.status || 400).json({ error: out.error }) : res.status(200).json(out);
    } catch (err) {
      console.error('gstRegistration failed:', err.message);
      return res.status(500).json({ error: 'Could not save your GST details right now. Please try again in a minute.' });
    }
  }

  // ---- Booking requests (instant book off, _booking-requests.js) ----
  // GET ?bookingRequests=1 → this host's requests (pending first).
  // POST { bookingRequest: { id, action: 'accept' | 'decline', note } }
  if ((req.method === 'GET' && req.query.bookingRequests === '1') || (req.method === 'POST' && req.body && req.body.bookingRequest)) {
    try {
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });
      const R = require('./_booking-requests');
      if (req.method === 'GET') return res.status(200).json({ requests: await R.listForHost(sql, g.host_id) });
      const b = req.body.bookingRequest;
      const out = b.action === 'accept'
        ? await R.accept(sql, razorpay, { id: b.id, hostId: g.host_id, by: 'host:' + guestId })
        : b.action === 'decline'
        ? await R.decline(sql, { id: b.id, hostId: g.host_id, by: 'host:' + guestId, note: b.note })
        : null;
      if (!out) return res.status(400).json({ error: 'Choose accept or decline.' });
      return res.status(200).json(Object.assign(out, { requests: await R.listForHost(sql, g.host_id) }));
    } catch (err) {
      if (!err.isUserFacing) console.error('booking request failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'That could not be done right now. Please try again.' });
    }
  }
  if (req.method === 'GET' && req.query.coach === '1') {
    try {
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });
      const manage = typeof req.query.manage === 'string' && /^(https:\/\/aerva\.in\/)?manage-listing\.html\?token=[\w.\-~%]+$/.test(req.query.manage) ? req.query.manage : '';
      const out = await require('./_host-coach').plan(sql, { hostId: g.host_id, listingId: Number(req.query.listingId) || 0, manageLink: manage });
      if (out.error) return res.status(out.status || 400).json({ error: out.error });
      return res.status(200).json(out);
    } catch (err) {
      console.error('coach failed:', err);
      return res.status(500).json({ error: 'Could not load Arya’s plan right now.' });
    }
  }
  if (req.method === 'GET' && req.query.analytics === '1') {
    try {
      const guestRows = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      const guest = guestRows[0];
      if (!guest || !guest.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });

      // Exactly two calendar years — this year and last — which is the
      // only comparison the dashboard offers. Anchored on the server's
      // date so the two years can't disagree with the bucket CASE below.
      const thisYear = new Date().getUTCFullYear();
      const prevYear = thisYear - 1;
      const windowStart = `${prevYear}-01-01`;
      const windowEnd = `${thisYear + 1}-01-01`;

      // past / current / upcoming is about the STAY, not the payment:
      // every row here is already paid. A booking whose guest has checked
      // out is earned, one mid-stay is in progress, one still ahead is
      // expected income the host hasn't realised yet. departure is the
      // day the guest leaves, so departure <= today means fully over.
      const rows = await sql`
        SELECT to_char(date_trunc('month', o.created_at), 'YYYY-MM') AS month,
               to_char(date_trunc('month', o.arrival), 'YYYY-MM')    AS "stayMonth",
               o.listing_id                                        AS "listingId",
               l.property_name                                     AS "listingName",
               COALESCE(l.listing_type, 'stay')                     AS "listingType",
               CASE
                 WHEN o.arrival <= CURRENT_DATE THEN 'current'
                 ELSE 'upcoming'
               END                                                 AS bucket,
               o.status                                            AS status,
               COALESCE(SUM(o.total), 0)             AS gross,
               -- after GST on Aerva's commission (_rates.js), as the host is paid
               COALESCE(SUM((o.payout_amount - round(o.commission_amount * COALESCE((to_jsonb(o)->>'commission_gst_rate')::numeric, 0) / 100, 2))), 0)     AS payout,
               COALESCE(SUM(o.commission_amount), 0) AS commission,
               COALESCE(SUM(o.nights), 0)            AS nights,
               COUNT(*)                              AS bookings
        FROM orders o
        JOIN listings l ON l.id = o.listing_id
        WHERE l.host_id = ${guest.host_id}
          AND o.created_at >= ${windowStart} AND o.created_at < ${windowEnd}
        GROUP BY 1, 2, 3, 4, 5, 6, 7
      `;

      // The host's payout is what is left after co-host shares — the same
      // figure the earnings table shows (payout_amount − cohost_share).
      // Fail-safe: before the co-host tables exist, no shares.
      const sharesByBucket = new Map();
      try {
        const sh = await sql`
          SELECT to_char(date_trunc('month', o.created_at), 'YYYY-MM') AS month,
                 to_char(date_trunc('month', o.arrival), 'YYYY-MM')    AS "stayMonth",
                 o.listing_id AS "listingId",
                 CASE WHEN o.arrival <= CURRENT_DATE THEN 'current' ELSE 'upcoming' END AS bucket,
                 o.status AS status,
                 COALESCE(SUM(s.amount), 0) AS share
          FROM order_cohost_shares s JOIN orders o ON o.id = s.order_id JOIN listings l ON l.id = o.listing_id
          WHERE l.host_id = ${guest.host_id} AND o.created_at >= ${windowStart} AND o.created_at < ${windowEnd}
          GROUP BY 1, 2, 3, 4, 5`;
        sh.forEach(r => sharesByBucket.set(shareBucketKey(r), Number(r.share) || 0));
      } catch (err) { console.error('analytics co-host shares unavailable (non-fatal):', err.message); }

      // The part of the host's payout already SENT (their payout row is
      // 'sent' and nothing of it is held) — the rest is still coming.
      // Same figure as above: payout_amount less co-host shares.
      const paidByBucket = new Map();
      try {
        const pd = await sql`
          SELECT to_char(date_trunc('month', o.created_at), 'YYYY-MM') AS month,
                 to_char(date_trunc('month', o.arrival), 'YYYY-MM')    AS "stayMonth",
                 o.listing_id AS "listingId",
                 CASE WHEN o.arrival <= CURRENT_DATE THEN 'current' ELSE 'upcoming' END AS bucket,
                 o.status AS status,
                 COALESCE(SUM(GREATEST(0, COALESCE((o.payout_amount - round(o.commission_amount * COALESCE((to_jsonb(o)->>'commission_gst_rate')::numeric, 0) / 100, 2)), 0)
                   - COALESCE((SELECT SUM(s.amount) FROM order_cohost_shares s WHERE s.order_id = o.id), 0))), 0) AS paid
          FROM orders o JOIN listings l ON l.id = o.listing_id
          WHERE l.host_id = ${guest.host_id} AND o.created_at >= ${windowStart} AND o.created_at < ${windowEnd}
            AND (to_jsonb(o)->>'payout_rest_held_at') IS NULL
            AND EXISTS (SELECT 1 FROM payouts p WHERE p.order_id = o.id AND p.payee_type = 'host' AND p.host_id = ${guest.host_id}
                          AND p.status = 'sent' AND COALESCE(to_jsonb(p)->>'kind', 'booking') = 'booking')
          GROUP BY 1, 2, 3, 4, 5`;
        pd.forEach(r => paidByBucket.set(shareBucketKey(r), Number(r.paid) || 0));
      } catch (err) { console.error('analytics paid-out unavailable (non-fatal):', err.message); }

      // Every approved listing, including ones with no bookings at all —
      // the filter dropdown should offer them, and "this listing earned
      // nothing this year" is a real answer a host needs to see.
      const listingRows = await sql`
        SELECT id, property_name AS name, COALESCE(listing_type, 'stay') AS type
        FROM listings
        WHERE host_id = ${guest.host_id} AND status = 'approved'
        ORDER BY property_name ASC
      `;

      return res.status(200).json({
        rows: rows.map(r => ({
          month: r.month,
          stayMonth: r.stayMonth,
          listingId: r.listingId,
          listingName: r.listingName,
          listingType: r.listingType,
          bucket: r.bucket,
          status: r.status,
          gross: Number(r.gross) || 0,
          payout: Math.max(0, (Number(r.payout) || 0) - (sharesByBucket.get(shareBucketKey(r)) || 0)),
          // Of that payout, what has been sent (the rest is coming).
          paidOut: paidByBucket.get(shareBucketKey(r)) || 0,
          commission: Number(r.commission) || 0,
          nights: Number(r.nights) || 0,
          bookings: Number(r.bookings) || 0
        })),
        listings: listingRows.map(l => ({ id: l.id, name: l.name, type: l.type })),
        years: [prevYear, thisYear],
        windowStart, windowEnd
      });
    } catch (err) {
      console.error('host analytics error:', err);
      return res.status(500).json({ error: 'Could not load your analytics right now.' });
    }
  }

  if (req.method === 'GET' && req.query.statusCalendar === '1') {
    try {
      const guestRows = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      const guest = guestRows[0];
      if (!guest || !guest.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });

      const listings = await sql`
        SELECT id, property_name, property_type, nightly_rate, timezone FROM listings
        WHERE host_id = ${guest.host_id} AND status = 'approved' AND listing_type = 'stay'
        ORDER BY created_at DESC
      `;

      // The window to show. Default: today and the next 29 days. The page
      // may ask for any range with ?from=&to= — up to ONE YEAR of history
      // and a year ahead, at most 366 days at a time.
      const MAX_SPAN_DAYS = 366, MAX_HISTORY_DAYS = 365, MAX_FUTURE_DAYS = 365;
      // A real calendar date, not just the right shape: "2026-13-45" has
      // the shape but is not a date, and would make a nonsense window.
      const asDay = (v) => {
        const t = String(v || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return null;
        const d = new Date(t + 'T00:00:00Z');
        return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t ? t : null;
      };
      // "Today" is the property's own date, not the server's (UTC): at 2am
      // in India the server is still on yesterday. A host's listings are in
      // one country in practice; the first listing's clock is used.
      const today = new Date(localTodayIn((listings[0] || {}).timezone || DEFAULT_TIMEZONE) + 'T00:00:00Z');
      const shift = (base, n) => { const d = new Date(base); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
      const earliest = shift(today, -MAX_HISTORY_DAYS), latest = shift(today, MAX_FUTURE_DAYS);
      let startStr2 = asDay(req.query.from) || shift(today, 0);
      let endStr2 = asDay(req.query.to) || shift(today, 29);
      if (startStr2 < earliest) startStr2 = earliest;
      if (endStr2 > latest) endStr2 = latest;
      if (endStr2 < startStr2) endStr2 = startStr2;
      const dayStrs = [];
      for (let d = new Date(startStr2 + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= endStr2 && dayStrs.length < MAX_SPAN_DAYS; d.setUTCDate(d.getUTCDate() + 1)) {
        dayStrs.push(d.toISOString().slice(0, 10));
      }
      const endStr = dayStrs[dayStrs.length - 1];
      const startStr = dayStrs[0];
      const todayStr = shift(today, 0);

      // Same real-price-per-date logic as the sidebar's Block Dates/
      // Promotions calendar (sbComputePriceForDate in host-dashboard.html)
      // — a promotion's discount is applied and shown as an actual rupee
      // amount, not a bare percentage, since the number a host gets paid
      // matters more here than how the discount happens to be expressed.
      // That existing function is scoped to whichever single listing is
      // currently open in the sidebar; this is the same math applied
      // across every row here at once instead.
      function priceForDate(baseRate, promotions, dateStr){
        const promo = promotions.find(p => dateStr >= p.start_date && dateStr < p.end_date);
        if (!promo) return { price: baseRate, promoName: null, promoId: null };
        const discounted = promo.discount_type === 'flat'
          ? Math.max(0, baseRate - Number(promo.discount_value))
          : Math.max(0, baseRate - Math.round(baseRate * (Number(promo.discount_value) / 100)));
        return {
          price: discounted, promoName: promo.name, promoId: promo.id,
          promoDiscountType: promo.discount_type, promoDiscountValue: promo.discount_value,
          promoMinNights: promo.min_nights, promoStartDate: promo.start_date, promoEndDate: promo.end_date,
          basePrice: baseRate,
        };
      }

      // Each ROW here is one bookable unit — a Resort's individual
      // rooms each get their own row, not aggregated into one line for
      // the whole resort, so a host can see and act on a specific
      // room's availability directly from this one view without
      // opening that listing separately.
      // Postgres DATE columns can come back from the driver as either
      // plain 'YYYY-MM-DD' strings or JS Date objects, depending on
      // subtle differences in how a column was originally defined —
      // orders/listing_blocked_dates have consistently come back as
      // strings (matching every dateStr comparison elsewhere in this
      // file), but there's no guarantee listing_promotions does too.
      // Comparing a string dateStr against a Date object with >=/< does
      // NOT throw — it just silently evaluates wrong every time, which
      // would produce exactly this symptom: a promotion saves
      // successfully but can never be found as "covering" any date.
      // Normalized here, once, right after fetching, so every
      // downstream comparison is guaranteed to be string-to-string
      // regardless of what the driver actually handed back.
      function toDateStr(d) {
        if (d instanceof Date) return d.toISOString().slice(0, 10);
        return typeof d === 'string' ? d.slice(0, 10) : d;
      }
      // Per day: the linked calendar's name when a blocked night comes ONLY
      // from calendar sync (the page shows it read-only, "Booked on …"),
      // else null. A night the host also blocked by hand stays editable.
      function importedByDay(dayStatuses, blockedRanges) {
        return dayStrs.map((dateStr, i) => {
          if (dayStatuses[i] !== 'blocked') return null;
          const covering = blockedRanges.filter(r => dateStr >= r.start_date && dateStr < r.end_date);
          if (!covering.length || covering.some(r => r.source_feed_id == null)) return null;
          return covering[0].feed_name || 'another site';
        });
      }

      const rows = [];
      for (const listing of listings) {
        const rawPromotions = await sql`
          SELECT id, room_id, name, discount_type, discount_value, min_nights, start_date, end_date FROM listing_promotions
          WHERE listing_id = ${listing.id} AND is_active = TRUE
            AND start_date < ${endStr}::date AND end_date > ${startStr}::date
        `;
        const promotions = rawPromotions.map(p => ({ ...p, start_date: toDateStr(p.start_date), end_date: toDateStr(p.end_date) }));
        if (listing.property_type === 'Resort') {
          const rooms = await sql`SELECT id, room_name, nightly_rate FROM listing_rooms WHERE listing_id = ${listing.id} AND is_active = TRUE ORDER BY sort_order ASC, created_at ASC`;
          for (const room of rooms) {
            const bookedRangesRaw = await sql`
              SELECT o.id, o.arrival AS start_date, o.departure AS end_date, o.guest_email, o.guests, o.nights, o.total,
                     (o.payout_amount - round(o.commission_amount * COALESCE((to_jsonb(o)->>'commission_gst_rate')::numeric, 0) / 100, 2))::float AS payout_amount, o.deposit_amount, o.deposit_status, o.created_at, o.razorpay_order_id,
                     COALESCE(NULLIF(btrim(concat_ws(' ', to_jsonb(o)->>'guest_first_name', to_jsonb(o)->>'guest_last_name')), ''), g.name) AS guest_name,
                     g.phone AS guest_phone, to_jsonb(o)->>'confirmation_code' AS confirmation_code,
                     to_jsonb(g)->>'phone_verified_at' AS guest_phone_verified
              FROM orders o LEFT JOIN guests g ON g.id = o.guest_id
              WHERE o.room_id = ${room.id} AND o.status = 'paid'
                AND o.arrival < ${endStr}::date AND o.departure > ${startStr}::date
            `;
            const bookedRanges = bookedRangesRaw.map(r => ({ ...r, start_date: toDateStr(r.start_date), end_date: toDateStr(r.end_date) }));
            await require('./_gifts').decorateHostRows(sql, bookedRanges);   // a gift: the guest staying, no phone until accepted
            // Dates held while a guest's details are verified: blocked, no guest shown (_guest-verify.js).
            bookedRanges.push(...await require('./_guest-verify').calendarRanges(sql, { listingId: listing.id, roomId: room.id, startStr, endStr }));
            const blockedRangesRaw = await sql`
              SELECT b.start_date, b.end_date, b.source_feed_id, f.name AS feed_name FROM listing_blocked_dates b
              LEFT JOIN calendar_feeds f ON f.id = b.source_feed_id
              WHERE b.listing_id = ${listing.id} AND (b.room_id = ${room.id} OR b.room_id IS NULL)
                AND b.start_date < ${endStr}::date AND b.end_date > ${startStr}::date
            `;
            const blockedRanges = blockedRangesRaw.map(r => ({ ...r, start_date: toDateStr(r.start_date), end_date: toDateStr(r.end_date) }));
            const dayStatuses = dayStrs.map(dateStr => {
              if (bookedRanges.some(r => dateStr >= r.start_date && dateStr < r.end_date)) return 'booked';
              if (blockedRanges.some(r => dateStr >= r.start_date && dateStr < r.end_date)) return 'blocked';
              return 'available';
            });
            // A promotion scoped to THIS room, or one with no room_id at
            // all (a whole-resort promotion, still honored for every
            // room) — never a promotion scoped to a DIFFERENT room.
            const roomPromotions = promotions.filter(p => p.room_id === room.id || p.room_id === null);
            const dayPricing = dayStrs.map(dateStr => priceForDate(Number(room.nightly_rate) || 0, roomPromotions, dateStr));
            rows.push({
              listingId: listing.id, roomId: room.id, label: `${listing.property_name} — ${room.room_name || 'Room'}`,
              propertyType: listing.property_type, dayStatuses, dayPricing, bookings: bookedRanges,
              dayImportedFrom: importedByDay(dayStatuses, blockedRanges)
            });
          }
          if (!rooms.length) {
            // Previously hard-coded to price:0/no-promo regardless of
            // what was actually saved — a listing-wide promotion on a
            // Resort with no rooms yet would silently never show. Now
            // uses the real promotions list, same as the non-Resort
            // path below, with nightly_rate falling back to 0 since a
            // roomless Resort has no meaningful base rate to discount.
            const dayPricing = dayStrs.map(dateStr => priceForDate(0, promotions, dateStr));
            rows.push({ listingId: listing.id, roomId: null, label: `${listing.property_name} (no active rooms yet)`, propertyType: listing.property_type, dayStatuses: dayStrs.map(() => 'available'), dayPricing, bookings: [] });
          }
        } else {
          const bookedRangesRaw = await sql`
            SELECT o.id, o.arrival AS start_date, o.departure AS end_date, o.guest_email, o.guests, o.nights, o.total,
                     (o.payout_amount - round(o.commission_amount * COALESCE((to_jsonb(o)->>'commission_gst_rate')::numeric, 0) / 100, 2))::float AS payout_amount, o.deposit_amount, o.deposit_status, o.created_at, o.razorpay_order_id,
                     COALESCE(NULLIF(btrim(concat_ws(' ', to_jsonb(o)->>'guest_first_name', to_jsonb(o)->>'guest_last_name')), ''), g.name) AS guest_name,
                     g.phone AS guest_phone, to_jsonb(o)->>'confirmation_code' AS confirmation_code,
                     to_jsonb(g)->>'phone_verified_at' AS guest_phone_verified
              FROM orders o LEFT JOIN guests g ON g.id = o.guest_id
            WHERE o.listing_id = ${listing.id} AND o.status = 'paid'
              AND o.arrival < ${endStr}::date AND o.departure > ${startStr}::date
          `;
          const bookedRanges = bookedRangesRaw.map(r => ({ ...r, start_date: toDateStr(r.start_date), end_date: toDateStr(r.end_date) }));
          await require('./_gifts').decorateHostRows(sql, bookedRanges);   // a gift: the guest staying, no phone until accepted
          // Dates held while a guest's details are verified: blocked, no guest shown (_guest-verify.js).
          bookedRanges.push(...await require('./_guest-verify').calendarRanges(sql, { listingId: listing.id, roomId: null, startStr, endStr }));
          const blockedRangesRaw = await sql`
            SELECT b.start_date, b.end_date, b.source_feed_id, f.name AS feed_name FROM listing_blocked_dates b
            LEFT JOIN calendar_feeds f ON f.id = b.source_feed_id
            WHERE b.listing_id = ${listing.id}
              AND b.start_date < ${endStr}::date AND b.end_date > ${startStr}::date
          `;
          const blockedRanges = blockedRangesRaw.map(r => ({ ...r, start_date: toDateStr(r.start_date), end_date: toDateStr(r.end_date) }));
          const dayStatuses = dayStrs.map(dateStr => {
            if (bookedRanges.some(r => dateStr >= r.start_date && dateStr < r.end_date)) return 'booked';
            if (blockedRanges.some(r => dateStr >= r.start_date && dateStr < r.end_date)) return 'blocked';
            return 'available';
          });
          const dayPricing = dayStrs.map(dateStr => priceForDate(Number(listing.nightly_rate) || 0, promotions, dateStr));
          rows.push({ listingId: listing.id, roomId: null, label: listing.property_name, propertyType: listing.property_type, dayStatuses, dayPricing, bookings: bookedRanges,
                      dayImportedFrom: importedByDay(dayStatuses, blockedRanges) });
        }
      }

      return res.status(200).json({ startDate: startStr, endDate: endStr, days: dayStrs.length, today: todayStr,
                                    earliest, latest, dayStrs, rows });
    } catch (err) {
      console.error('host-listings (statusCalendar) error:', err);
      return res.status(500).json({ error: 'Could not load the status calendar right now.' });
    }
  }

  // ---- Toggle a single date blocked/unblocked directly from the
  // Status calendar's clickable cells — clicking an available day
  // blocks it, clicking a day this host already blocked removes it. A
  // real guest booking is never touched here: the frontend only ever
  // makes available/blocked cells clickable in the first place, and
  // this double-checks that server-side too, since a direct API call
  // could try to send a booked date anyway.
  // ---- Removes whichever block entry covers this date, whole entry at
  // once — regardless of whether it was a single day or a multi-day
  // range from a bulk selection. Renamed in behavior (kept the same
  // endpoint key for simplicity) from its original toggle/create-or-
  // delete design: creating a block now always goes through the
  // range-select + confirm flow below (bulkBlockRange), even for a
  // single day, matching exactly how the sidebar's per-listing
  // calendar already works — one consistent flow instead of two
  // different ones depending on whether 1 day or several were picked.
  if (req.method === 'POST' && req.body && req.body.toggleBlockedDate) {
    try {
      const { listingId, roomId, date } = req.body.toggleBlockedDate;
      if (!listingId || !date || !isRealDate(date)) {
        return res.status(400).json({ error: 'Please choose a listing and a date.' });
      }
      const listingRows = await sql`
        SELECT l.id FROM listings l
        JOIN guests g ON g.host_id = l.host_id
        WHERE l.id = ${listingId} AND g.id = ${guestId}
      `;
      if (!listingRows[0]) return res.status(403).json({ error: 'You do not have permission to do this.' });

      const safeRoomId = roomId || null;
      const existing = await sql`
        SELECT id FROM listing_blocked_dates
        WHERE listing_id = ${listingId} AND (room_id = ${safeRoomId} OR room_id IS NULL)
          AND start_date <= ${date}::date AND end_date > ${date}::date
          AND source_feed_id IS NULL
        LIMIT 1
      `;
      if (!existing[0]) {
        const imported = await importedBlockCovering(sql, listingId, safeRoomId, date, dayAfterStr(date));
        if (imported) return res.status(400).json({ error: importedBlockMessage(imported) });
        return res.status(400).json({ error: 'No block was found covering this date.' });
      }
      // Unblocks exactly ONE day, which usually means SPLITTING the row
      // rather than deleting it. Blocks are stored as ranges, so deleting
      // the row outright (as this used to) silently freed every other
      // night in the same block — a host clicking 15 Sep to reopen one
      // night would quietly reopen 13-20 Sep too.
      const dayAfter = dayAfterStr(date);
      const targetRowId = await resolveBlockRowForRoom(sql, existing[0].id, roomId || null);
      if (targetRowId) await unblockRangeFromRow(sql, targetRowId, date, dayAfter);
      return res.status(200).json({ success: true, blocked: false });
    } catch (err) {
      console.error('host-listings (toggleBlockedDate) error:', err);
      return res.status(500).json({ error: 'Could not remove this block right now.' });
    }
  }


// NOTE on block scope (applies to toggleBlockedDate, unblockRange and the
// addPromotion overlap check below): a block row with room_id NULL is a
// LISTING-LEVEL block — for a resort, "the whole property is closed" —
// and it applies to every room. The Status calendar already draws it on
// every room row (see the (room_id = X OR room_id IS NULL) test in the
// status query). These three actions now use the same test, so what a
// host can SEE on a room row they can also ACT on. A request with no
// roomId matches NULL rows only, so a whole-listing action never reaches
// into an individual room's blocks. Consequence worth knowing: unblocking
// a listing-level block from a room row reopens that night for the whole
// resort, because that is what the row is.
  // ---- Unblock a dragged date range ----
  // scope 'selection' frees exactly the dates the host dragged over,
  // splitting or trimming each overlapping block row. scope 'wholeBlock'
  // deletes every block row the selection touches, even the parts outside
  // it — the "remove the whole block, not just these nights" choice the
  // Status calendar offers when a drag lands inside a longer block.
  if (req.method === 'POST' && req.body && req.body.unblockRange) {
    try {
      const { listingId, roomId, startDate, endDate, scope } = req.body.unblockRange;
      if (!listingId || !startDate || !endDate
          || !isRealDate(startDate) || !isRealDate(endDate)) {
        return res.status(400).json({ error: 'Please choose a listing and the dates.' });
      }
      if (endDate <= startDate) {
        return res.status(400).json({ error: 'That date range is empty.' });
      }
      const owns = await sql`
        SELECT l.id FROM listings l
        JOIN guests g ON g.host_id = l.host_id
        WHERE l.id = ${listingId} AND g.id = ${guestId}
      `;
      if (!owns[0]) return res.status(403).json({ error: 'You do not have permission to do this.' });

      const safeRoomId = roomId || null;
      // Overlap test for two half-open ranges: they overlap when each
      // starts before the other ends.
      // Imported rows (source_feed_id set) are left alone: they are the
      // other site's bookings and only that site can free them.
      const overlapping = await sql`
        SELECT id FROM listing_blocked_dates
        WHERE listing_id = ${listingId}
          AND (room_id = ${safeRoomId} OR room_id IS NULL)
          AND start_date < ${endDate}::date AND end_date > ${startDate}::date
          AND source_feed_id IS NULL
      `;
      if (!overlapping.length) {
        const imported = await importedBlockCovering(sql, listingId, safeRoomId, startDate, endDate);
        if (imported) return res.status(400).json({ error: importedBlockMessage(imported) });
        return res.status(400).json({ error: 'No blocked dates were found in that range.' });
      }

      if (scope === 'wholeBlock') {
        for (const r of overlapping) {
          const targetRowId = await resolveBlockRowForRoom(sql, r.id, safeRoomId);
          if (targetRowId) await sql`DELETE FROM listing_blocked_dates WHERE id = ${targetRowId}`;
        }
      } else {
        for (const r of overlapping) {
          const targetRowId = await resolveBlockRowForRoom(sql, r.id, safeRoomId);
          if (targetRowId) await unblockRangeFromRow(sql, targetRowId, startDate, endDate);
        }
      }
      return res.status(200).json({ success: true, affected: overlapping.length });
    } catch (err) {
      console.error('host-listings (unblockRange) error:', err);
      return res.status(500).json({ error: 'Could not unblock those dates right now.' });
    }
  }

  // ---- Bulk block a whole date range in one action — the drag-select
  // outcome on the Status page's calendar, matching the same "select a
  // range, then Block or Add Promotion" flow the sidebar's per-listing
  // calendar already offers, just extended to work across every
  // listing/room from one shared view instead of one listing at a time.
  if (req.method === 'POST' && req.body && req.body.bulkBlockRange) {
    try {
      const { listingId, roomId, startDate, endDate, reason } = req.body.bulkBlockRange;
      const realDay = (t) => /^\d{4}-\d{2}-\d{2}$/.test(String(t || '')) && new Date(t + 'T00:00:00Z').toISOString().slice(0, 10) === t;
      if (!listingId || !realDay(startDate) || !realDay(endDate)) {
        return res.status(400).json({ error: 'Please choose a listing and the dates.' });
      }
      if (endDate <= startDate) {
        return res.status(400).json({ error: 'The last night must be on or after the first night.' });
      }
      const listingRows = await sql`
        SELECT l.id, l.timezone FROM listings l
        JOIN guests g ON g.host_id = l.host_id
        WHERE l.id = ${listingId} AND g.id = ${guestId}
      `;
      if (!listingRows[0]) return res.status(403).json({ error: 'You do not have permission to do this.' });
      // Past nights can't be blocked — "today" on the property's own clock.
      if (startDate < localTodayIn(listingRows[0].timezone || DEFAULT_TIMEZONE)) {
        return res.status(400).json({ error: 'Dates in the past can\'t be blocked. Please start from today or later.' });
      }

      if (roomId) {
        const roomRows = await sql`SELECT id FROM listing_rooms WHERE id = ${roomId} AND listing_id = ${listingId}`;
        if (!roomRows[0]) return res.status(400).json({ error: 'That room could not be found on this listing.' });
      }

      const safeRoomId = roomId || null;
      const bookedRows = safeRoomId
        ? await sql`
            SELECT 1 FROM orders
            WHERE status = 'paid' AND room_id = ${safeRoomId}
              AND arrival < ${endDate}::date AND departure > ${startDate}::date
            LIMIT 1
          `
        : await sql`
            SELECT 1 FROM orders
            WHERE status = 'paid' AND listing_id = ${listingId}
              AND arrival < ${endDate}::date AND departure > ${startDate}::date
            LIMIT 1
          `;
      if (bookedRows[0]) {
        return res.status(400).json({ error: 'Part of this range already has a real booking — please adjust the dates and try again.' });
      }
      // A guest has paid for these dates and their details are being
      // verified (_guest-verify.js): held for them until that is decided.
      if (await require('./_guest-verify').datesHeld(sql, { listingId, roomId: safeRoomId, arrival: startDate, departure: endDate })) {
        return res.status(400).json({ error: 'Part of this range is held for a guest who has paid and whose details are being verified — please adjust the dates, or try again once that is decided.' });
      }

      await sql`
        INSERT INTO listing_blocked_dates (listing_id, room_id, start_date, end_date, reason)
        VALUES (${listingId}, ${safeRoomId}, ${startDate}::date, ${endDate}::date, ${reason && reason.trim() ? reason.trim() : 'Blocked by host'})
      `;
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('host-listings (bulkBlockRange) error:', err);
      return res.status(500).json({ error: 'Could not block this range right now.' });
    }
  }

  // ---- Add a promotion over a selected range — same drag-select flow
  // as above, the other of the two outcomes offered for a selection.
  // roomId is optional: when provided (a Resort room's row was
  // selected), the promotion is scoped to that one room only — every
  // other room at the same resort keeps its own separate pricing,
  // untouched. Omitted for a non-Resort listing, which has no rooms to
  // scope to, matching the previous whole-listing-only behavior exactly.
  if (req.method === 'POST' && req.body && req.body.addPromotion) {
    try {
      const { listingId, roomId, name, discountType, discountValue, minNights, startDate, endDate } = req.body.addPromotion;
      if (!listingId || !startDate || !endDate || !isRealDate(startDate) || !isRealDate(endDate)) {
        return res.status(400).json({ error: 'Please choose a listing and the dates.' });
      }
      if (endDate <= startDate) return res.status(400).json({ error: 'The promotion must end after it starts.' });
      if (minNights !== undefined && minNights !== null && String(minNights).trim() !== '' && !(Number.isInteger(Number(minNights)) && Number(minNights) >= 1)) return res.status(400).json({ error: 'Minimum nights must be 1 or more.' });
      if (!name || !name.trim()) return res.status(400).json({ error: 'Please give this promotion a name.' });
      if (discountType !== 'flat' && discountType !== 'percentage') return res.status(400).json({ error: 'Please choose a discount type.' });
      const value = Number(discountValue);
      if (!value || value <= 0) return res.status(400).json({ error: 'Please enter a discount amount greater than 0.' });
      if (discountType === 'percentage' && value > 100) return res.status(400).json({ error: "A percentage discount can't be more than 100." });

      const listingRows = await sql`
        SELECT l.id FROM listings l
        JOIN guests g ON g.host_id = l.host_id
        WHERE l.id = ${listingId} AND g.id = ${guestId}
      `;
      if (!listingRows[0]) return res.status(403).json({ error: 'You do not have permission to do this.' });

      const safeRoomId = roomId || null;

      // A promotion can't sit on top of a blocked night. Blocked means the
      // night isn't for sale at all, so discounting it would advertise a
      // price for something nobody can book. The host has to unblock
      // first. Checked HERE and not only in the UI because a promotion is
      // set as a RANGE — a host can widen the window across blocked
      // nights without ever clicking one of them, so the calendar's own
      // "clicking a blocked date only offers unblock" behaviour can't
      // catch this case on its own.
      //
      // Blocking OVER an existing promotion stays allowed and is the
      // reverse direction: the block simply wins, and once blocked the
      // same rule applies again if the host later wants to re-promote.
      const blockedOverlap = await sql`
        SELECT start_date, end_date FROM listing_blocked_dates
        WHERE listing_id = ${listingId}
          AND (room_id = ${safeRoomId} OR room_id IS NULL)
          AND start_date < ${endDate}::date AND end_date > ${startDate}::date
        ORDER BY start_date ASC
      `;
      // The promotion runs up to — but not into — the first blocked
      // night, and stops there. The nights after the block aren't
      // silently included: the host returns to the calendar, clicks the
      // next open date, and sets a second promotion for that stretch.
      // That keeps each promotion a continuous window over nights that
      // are actually for sale, instead of one entry that pretends to
      // cover dates nobody can book.
      let effectiveEndDate = endDate;
      let truncatedAt = null;
      let resumeFrom = null; // first open night after the block, for the client to continue from
      if (blockedOverlap.length) {
        const firstBlockedStart = new Date(blockedOverlap[0].start_date).toISOString().slice(0, 10);
        if (firstBlockedStart <= startDate) {
          // The very first night asked for is already blocked, so there's
          // nothing to apply at all.
          return res.status(409).json({
            error: 'Those nights are blocked. Unblock them first, then add the promotion.'
          });
        }
        effectiveEndDate = firstBlockedStart; // exclusive, so it stops the night before
        truncatedAt = firstBlockedStart;
        // end_date is exclusive in storage, so it IS the first night that
        // is open again. The client moves its start date here so the host
        // can add the next stretch with one more click, without being
        // told anything — the calendar makes it obvious what happened.
        resumeFrom = new Date(blockedOverlap[0].end_date).toISOString().slice(0, 10);
      }

      if (safeRoomId) {
        const roomRows = await sql`SELECT id FROM listing_rooms WHERE id = ${safeRoomId} AND listing_id = ${listingId}`;
        if (!roomRows[0]) return res.status(400).json({ error: 'That room could not be found on this listing.' });
      }

      await sql`
        INSERT INTO listing_promotions (listing_id, room_id, name, discount_type, discount_value, min_nights, start_date, end_date, is_active)
        VALUES (${listingId}, ${safeRoomId}, ${name.trim()}, ${discountType}, ${value}, ${minNights ? Number(minNights) : null}, ${startDate}::date, ${effectiveEndDate}::date, TRUE)
      `;
      if (truncatedAt) {
        return res.status(200).json({ success: true, resumeFrom });
      }
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('host-listings (addPromotion) error:', err);
      return res.status(500).json({ error: 'Could not add this promotion right now.' });
    }
  }

  // ---- Removes an entire promotion, whole entry at once — the Status
  // page's equivalent of clicking a promoted date on the sidebar
  // calendar. Deliberately simple: removes the whole promotion, not a
  // single day carved out of it — the sidebar calendar offers that finer
  // single-day-exception option (sbRemovePromoForSingleDay) because it's
  // scoped to one listing already open for editing; here, offering
  // full removal only keeps the interaction fast across a multi-listing
  // view.
  if (req.method === 'POST' && req.body && req.body.removePromotion) {
    try {
      const { promotionId } = req.body.removePromotion;
      if (!promotionId) return res.status(400).json({ error: 'Please choose a promotion.' });
      const rows = await sql`
        SELECT lp.id FROM listing_promotions lp
        JOIN listings l ON l.id = lp.listing_id
        JOIN guests g ON g.host_id = l.host_id
        WHERE lp.id = ${promotionId} AND g.id = ${guestId}
      `;
      if (!rows[0]) return res.status(403).json({ error: 'You do not have permission to do this.' });
      await sql`DELETE FROM listing_promotions WHERE id = ${promotionId}`;
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('host-listings (removePromotion) error:', err);
      return res.status(500).json({ error: 'Could not remove this promotion right now.' });
    }
  }

  // ---- Remove ONE night from a promotion ----
  // The Status page's "Remove for this day only", matching the host
  // dashboard's same button. A promotion is stored as one date range, so
  // taking a single night out means trimming an end or splitting it into
  // two rows around the night — exactly what unblockRangeFromRow does for
  // blocks. Deleting the row (removePromotion above) stays as "Remove
  // entire promotion".
  if (req.method === 'POST' && req.body && req.body.removePromotionDay) {
    try {
      const { promotionId, date } = req.body.removePromotionDay;
      if (!promotionId || !date || !isRealDate(date)) {
        return res.status(400).json({ error: 'Please choose a promotion and a date.' });
      }
      const rows = await sql`
        SELECT lp.id, lp.listing_id, lp.room_id, lp.name, lp.discount_type, lp.discount_value, lp.min_nights, lp.is_active,
               lp.start_date, lp.end_date
        FROM listing_promotions lp
        JOIN listings l ON l.id = lp.listing_id
        JOIN guests g ON g.host_id = l.host_id
        WHERE lp.id = ${promotionId} AND g.id = ${guestId}
      `;
      const promo = rows[0];
      if (!promo) return res.status(403).json({ error: 'You do not have permission to do this.' });

      const start = new Date(promo.start_date).toISOString().slice(0, 10);
      const end = new Date(promo.end_date).toISOString().slice(0, 10); // exclusive
      if (date < start || date >= end) {
        return res.status(400).json({ error: "That date isn't inside this promotion." });
      }
      const next = new Date(date + 'T00:00:00Z'); next.setUTCDate(next.getUTCDate() + 1);
      const dayAfter = next.toISOString().slice(0, 10);

      const keepLeft = date > start;
      const keepRight = dayAfter < end;
      if (!keepLeft && !keepRight) {
        await sql`DELETE FROM listing_promotions WHERE id = ${promo.id}`;
      } else if (keepLeft && keepRight) {
        await sql`UPDATE listing_promotions SET end_date = ${date}::date WHERE id = ${promo.id}`;
        await sql`
          INSERT INTO listing_promotions (listing_id, room_id, name, discount_type, discount_value, min_nights, start_date, end_date, is_active)
          VALUES (${promo.listing_id}, ${promo.room_id}, ${promo.name}, ${promo.discount_type}, ${promo.discount_value}, ${promo.min_nights}, ${dayAfter}::date, ${end}::date, ${promo.is_active})
        `;
      } else if (keepLeft) {
        await sql`UPDATE listing_promotions SET end_date = ${date}::date WHERE id = ${promo.id}`;
      } else {
        await sql`UPDATE listing_promotions SET start_date = ${dayAfter}::date WHERE id = ${promo.id}`;
      }
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('host-listings (removePromotionDay) error:', err);
      return res.status(500).json({ error: 'Could not update this promotion right now.' });
    }
  }

  // ---- Remove the contiguous promoted run around a date ----
  // The Status page's "Remove Entire Promotion". "Entire" is defined by
  // the CALENDAR, not by promotion names or row boundaries: starting at
  // the clicked night, walk outward while nights are promoted and not
  // blocked. A blocked night is a hard stop in either direction. Every
  // promotion row overlapping that run then has the run carved out of it
  // (deleted, trimmed, or split), so the nights on the far side of a
  // block — or beyond the run — keep whatever they had. This makes the
  // result identical whether the promotion is one long row, several rows
  // from the resume-from-block flow, or rows with different names.
  if (req.method === 'POST' && req.body && req.body.removePromotionRun) {
    try {
      const { listingId, roomId, date } = req.body.removePromotionRun;
      if (!listingId || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ error: 'Please choose a listing and a date.' });
      }
      const owns = await sql`
        SELECT l.id FROM listings l JOIN guests g ON g.host_id = l.host_id
        WHERE l.id = ${listingId} AND g.id = ${guestId}
      `;
      if (!owns[0]) return res.status(403).json({ error: 'You do not have permission to do this.' });
      const safeRoomId = roomId || null;

      const ymd = (d) => new Date(d).toISOString().slice(0, 10);
      const shift = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

      const promos = (await sql`
        SELECT id, listing_id, room_id, name, discount_type, discount_value, min_nights, is_active, start_date, end_date
        FROM listing_promotions
        WHERE listing_id = ${listingId} AND is_active = TRUE
          AND (room_id = ${safeRoomId} OR room_id IS NULL)
      `).map(p => ({ ...p, start: ymd(p.start_date), end: ymd(p.end_date) }));
      const blocks = (await sql`
        SELECT start_date, end_date FROM listing_blocked_dates
        WHERE listing_id = ${listingId} AND (room_id = ${safeRoomId} OR room_id IS NULL)
      `).map(b => ({ start: ymd(b.start_date), end: ymd(b.end_date) }));

      const isPromoted = (d) => promos.some(p => d >= p.start && d < p.end);
      const isBlocked = (d) => blocks.some(b => d >= b.start && d < b.end);
      if (!isPromoted(date) || isBlocked(date)) {
        return res.status(400).json({ error: 'That night has no active promotion to remove.' });
      }

      let runStart = date, guard = 0;
      while (guard++ < 400) {
        const prev = shift(runStart, -1);
        if (!isPromoted(prev) || isBlocked(prev)) break;
        runStart = prev;
      }
      let runEnd = shift(date, 1); guard = 0; // exclusive
      while (guard++ < 400) {
        if (!isPromoted(runEnd) || isBlocked(runEnd)) break;
        runEnd = shift(runEnd, 1);
      }

      for (const p of promos) {
        if (runEnd <= p.start || runStart >= p.end) continue; // no overlap
        const keepLeft = runStart > p.start;
        const keepRight = runEnd < p.end;
        if (!keepLeft && !keepRight) {
          await sql`DELETE FROM listing_promotions WHERE id = ${p.id}`;
        } else if (keepLeft && keepRight) {
          await sql`UPDATE listing_promotions SET end_date = ${runStart}::date WHERE id = ${p.id}`;
          await sql`
            INSERT INTO listing_promotions (listing_id, room_id, name, discount_type, discount_value, min_nights, start_date, end_date, is_active)
            VALUES (${p.listing_id}, ${p.room_id}, ${p.name}, ${p.discount_type}, ${p.discount_value}, ${p.min_nights}, ${runEnd}::date, ${p.end}::date, ${p.is_active})
          `;
        } else if (keepLeft) {
          await sql`UPDATE listing_promotions SET end_date = ${runStart}::date WHERE id = ${p.id}`;
        } else {
          await sql`UPDATE listing_promotions SET start_date = ${runEnd}::date WHERE id = ${p.id}`;
        }
      }
      return res.status(200).json({ success: true, removedFrom: runStart, removedToExclusive: runEnd });
    } catch (err) {
      console.error('host-listings (removePromotionRun) error:', err);
      return res.status(500).json({ error: 'Could not remove this promotion right now.' });
    }
  }

  // ---- Raise a concern on a held security deposit ----
  // Separate from the verification-submission branch above — this only
  // ever touches one order's deposit_status, gated on it actually
  // belonging to this host and still being within the 7-day hold.
  if (req.method === 'POST' && req.body && req.body.raiseDispute) {
    try {
      const { orderId, reason } = req.body.raiseDispute;
      if (!orderId || !reason || !String(reason).trim()) {
        return res.status(400).json({ error: 'Please explain the concern before submitting.' });
      }

      const guestRows = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      const guest = guestRows[0];
      if (!guest || !guest.host_id) {
        return res.status(403).json({ error: 'You do not have permission to do this.' });
      }

      // Ownership check: the order's listing has to belong to this host —
      // never trust orderId alone, since it's just a number a guest's
      // browser could also send.
      const rows = await sql`
        SELECT o.id, o.deposit_status, o.deposit_release_at::text AS deposit_release_at, o.deposit_amount,
               COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}) AS tz, to_jsonb(l)->>'check_out_time' AS check_out_time
        FROM orders o
        JOIN listings l ON o.listing_id = l.id
        WHERE o.id = ${orderId} AND l.host_id = ${guest.host_id}
      `;
      const order = rows[0];
      if (!order) {
        return res.status(403).json({ error: 'You do not have permission to do this.' });
      }
      if (order.deposit_status !== 'held') {
        return res.status(400).json({ error: 'This deposit is no longer open to a concern — it has already been refunded, disputed, or resolved.' });
      }
      // Released by the host with their review (no damage): no concern after that.
      try {
        const rel = (await sql`SELECT to_jsonb(orders)->>'deposit_released_by_host_at' AS t FROM orders WHERE id = ${orderId}`)[0];
        if (rel && rel.t) return res.status(400).json({ error: 'You confirmed there was no damage when you reviewed this guest, so the deposit is being refunded.' });
      } catch (e) { /* column not added yet */ }
      // "Within 24 hours of check-out" (aerva-policies.js): deposit_release_at
      // is the day after check-out, and the window ends that day at the
      // listing's check-out time — on the listing's own clock.
      if (order.deposit_release_at && !(require('./_booking-rules').depositWindowEndMs(order.deposit_release_at, order.tz, order.check_out_time) > Date.now())) {
        return res.status(400).json({ error: 'The 24 hours to report damage on this deposit have passed.' });
      }

      // Guarded on 'held' in the UPDATE itself, not just the check above:
      // an admin's deposit run may have claimed this order in between,
      // and flipping a deposit that is mid-refund to 'disputed' would let
      // it be refunded a second time when the dispute is resolved.
      // Proof is required: photos or videos of the damage, shared with Aerva.
      const { isAervaBlobUrl } = require('./_listing-rules');
      const evidence = (Array.isArray((req.body.raiseDispute || {}).evidence) ? req.body.raiseDispute.evidence : [])
        .map(String).filter(u => isAervaBlobUrl(u) && u.length <= 600).slice(0, 10);
      if (!evidence.length) return res.status(400).json({ error: 'Add at least one photo or video of the damage. Aerva can only hold the deposit with proof.' });
      // The host decides how much of the deposit to keep — for damage or
      // extra cleaning — and never more than the deposit.
      const keep = Math.round(Number((req.body.raiseDispute || {}).amount) * 100) / 100;
      if (!(keep > 0)) return res.status(400).json({ error: 'Enter how much of the deposit you ask to keep.' });
      if (keep > Number(order.deposit_amount || 0)) return res.status(400).json({ error: `You can keep at most the deposit (₹${Number(order.deposit_amount || 0)}). Anything above it is between you and the guest.` });
      const raised = await sql`
        UPDATE orders SET deposit_status = 'disputed', dispute_reason = ${String(reason).trim().slice(0, 1000)}, dispute_raised_at = now()
        WHERE id = ${orderId} AND deposit_status = 'held'
        RETURNING id
      `;
      if (raised.length) {
        try { await sql`UPDATE orders SET dispute_evidence = ${JSON.stringify(evidence)}::jsonb, dispute_amount = ${keep} WHERE id = ${orderId}`; }
        catch (e) { console.error('deposit evidence not saved (apply 2026-10-28-02-deposit-early-release.sql):', e.message); }
      }
      if (!raised.length) {
        return res.status(400).json({ error: 'This deposit is no longer open to a concern — it has already been refunded, disputed, or resolved.' });
      }
      await logAudit(sql, {
        action: 'deposit_dispute_raised', success: true, actorType: 'host', actorIdentifier: String(guest.host_id),
        targetType: 'order', targetId: orderId
      });
      // The guest is informed and invited to give their side; the support inbox is alerted.
      await require('./_deposits').notifyDepositDispute(sql, orderId, 'raised');

      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('host-listings (raiseDispute) error:', err);
      return res.status(500).json({ error: 'Could not submit your concern right now. Please try again.' });
    }
  }

  // ---- Shared helpers for both cancellation paths below ----

  // Loads an order and confirms it genuinely belongs to this host,
  // is still a live paid booking, and (if requested) is past the
  // 48-hour check-in cutoff. Returns { error, status } on any failure,
  // or { order, guest } on success — callers check which shape they got.
  // ---- Host cancellation coupon ----
  // When a host cancels, they first buy the guest a coupon worth 10% of
  // what the guest paid for the booking and any linked rooms paid together
  // (excluding security deposits). The amount is set here, never by the
  // host. The coupon is held ('reserved') until the booking is cancelled,
  // then released to the guest ('active', 1 month) and emailed to them.
  async function cancellationCouponAmount(order, orderId){
    // This booking and its linked pair only (an experience that includes a
    // stay). Other homes in the same cart belong to other bookings — often
    // other hosts — and are not part of this cancellation.
    // For an experience that includes a stay: cancelled by the stay's host,
    // the coupon is on the stay's amount only (and paid by the stay's host);
    // cancelled by the experience's host, there is no coupon (cancelTerms).
    const t = await cancelTerms(order, orderId);
    if (!t.couponNeeded) return 0;
    const rows = await sql`SELECT total, deposit_amount FROM orders WHERE id = ${Number(orderId)}`;
    const base = rows.reduce((sum, r) => sum + Math.max(0, (Number(r.total) || 0) - (Number(r.deposit_amount) || 0)), 0);
    return Math.max(1, Math.round(base * 0.10));
  }
  // The terms of a host cancellation:
  //   • always: EVERYTHING the guest paid (price, GST and the fee) is held as
  //     Aerva credit — refundable by the guest at any time, refunded
  //     automatically at the end of the credit period; the deposit is refunded;
  //   • within 48 hours of check-in: the host also pays a 10% coupon first
  //     (not for a same-day booking cancelled within 1 hour of being made);
  //   • an experience that includes a stay, cancelled by the experience's
  //     host: everything as credit, no coupon; cancelled by the stay's host:
  //     the coupon is on the stay's amount only.
  // The coupon (bought by the host) is never refunded; the guest can use it
  // together with the credit.
  async function cancelTerms(order, orderId){
    const sibs = await linkedSiblings(orderId);
    const pairExperience = sibs.length > 0 && (order.order_type || 'stay') === 'experience';
    const late = Number.isFinite(order.hoursToCheckIn) ? order.hoursToCheckIn < CANCELLATION_CUTOFF_HOURS : false;
    const inr = String(order.charge_currency || 'INR') === 'INR';
    // Any host cancellation: everything the guest paid (price, GST, Aerva's
    // fee) is first held for them as Aerva credit — refundable at any time —
    // and the deposit is refunded (bookings charged in another currency are
    // refunded instead).
    // The host pays for a coupon for the guest only when cancelling within
    // 48 hours of check-in (never for the experience half of a pair) — and
    // not for a same-day booking cancelled within 1 hour of being made.
    const { sameDayGrace } = require('./_booking-rules');
    const grace = sameDayGrace(order.arrival_day || order.arrival, order.booked_at, order.timezone);
    return { late, pairExperience, sameDayGrace: grace, couponNeeded: late && !pairExperience && !grace, asCredit: inr };
  }
  // The other half of an "Includes a Stay" purchase: the experience and
  // the nights at the home that hosts it, bought as one thing (same
  // payment, same start date, and the experience names that home as its
  // hosting_listing_id). ONLY these are cancelled together. Every other
  // row sharing the payment is a separate booking in the same cart.
  async function linkedSiblings(orderId){
    return await sql`
      SELECT o2.id, o2.total, o2.charge_currency, o2.deposit_status, o2.deposit_amount, o2.razorpay_payment_id, o2.guest_service_fee
      FROM orders o1
      JOIN orders o2 ON o2.razorpay_order_id = o1.razorpay_order_id AND o2.id <> o1.id
                    AND o2.status = 'paid' AND o2.arrival = o1.arrival
      WHERE o1.id = ${orderId} AND (
        (COALESCE(o1.order_type, 'stay') = 'experience' AND COALESCE(o2.order_type, 'stay') = 'stay'
          AND EXISTS (SELECT 1 FROM listings e WHERE e.id = o1.listing_id AND e.experience_type = 'with_stay' AND e.hosting_listing_id = o2.listing_id))
        OR
        (COALESCE(o1.order_type, 'stay') = 'stay' AND o2.order_type = 'experience'
          AND EXISTS (SELECT 1 FROM listings e WHERE e.id = o2.listing_id AND e.experience_type = 'with_stay' AND e.hosting_listing_id = o1.listing_id))
      )
    `;
  }
  // Host chose not to pay now: the coupon is issued straight away (Aerva
  // fronts it) and the same amount is recorded against the host, to be
  // deducted from their next payout. Never throws: the refund is done.
  async function issueCouponChargedToNextPayout(order, orderId, hostId, amount){
    try {
      const guestAccount = order.guest_id;
      if (!amount || !guestAccount) {
        await logAudit(sql, { action: 'host_cancellation_coupon_skipped', success: false, actorType: 'system', targetType: 'order', targetId: orderId, metadata: { amount, reason: guestAccount ? 'zero amount' : 'no guest account' } });
        return { amount: 0 };
      }
      const code = 'AERVA-' + crypto.randomBytes(5).toString('hex').toUpperCase();
      // Released to the guest automatically after the delay (_coupons.js).
      const coupon = (await sql`
        INSERT INTO coupons (code, guest_id, amount, issuing_host_id, source_order_id, status, release_at)
        VALUES (${code}, ${guestAccount}, ${amount}, ${hostId}, ${orderId}, 'scheduled', now() + make_interval(mins => ${COUPON_RELEASE_DELAY_MINUTES}))
        RETURNING id
      `)[0];
      // Owed by whoever cancelled: the host, or the co-host themselves
      // (from their own co-host share). Aerva is not involved in any money
      // between host and co-host.
      let recorded = false;
      try {
        await sql`INSERT INTO host_penalties (host_id, order_id, coupon_id, amount, payer_guest_id, cohost_id)
                  VALUES (${hostId}, ${orderId}, ${coupon.id}, ${amount}, ${cohostActor ? cohostActor.guestId : null}, ${cohostActor ? cohostActor.cohostId : null})`;
        recorded = true;
      } catch (err) {
        console.error('next-payout deduction not recorded (run migration_host_penalties.sql and migration_coupon_release.sql):', err.message);
      }
      await logAudit(sql, { action: 'cancellation_coupon_charged_to_payout', success: recorded, actorType: cohostActor ? 'cohost' : 'system', targetType: 'order', targetId: orderId,
        metadata: { couponId: coupon.id, amount, hostId, payer: cohostActor ? 'cohost' : 'host', payerGuestId: cohostActor ? cohostActor.guestId : null, deductionRecorded: recorded } });
      return { amount };
    } catch (err) {
      console.error('coupon for next-payout cancellation failed (refund already done):', err);
      await logAudit(sql, { action: 'host_cancellation_coupon_failed', success: false, actorType: 'system', targetType: 'order', targetId: orderId, metadata: { error: String(err.message).slice(0, 200) } });
      return { amount: 0 };
    }
  }
  // After a paid-now cancellation: the held coupon is scheduled for the
  // guest, released automatically after the delay (_coupons.js).
  async function scheduleCancellationCoupon(couponId, orderId){
    try {
      await sql`UPDATE coupons SET status = 'scheduled', release_at = now() + make_interval(mins => ${COUPON_RELEASE_DELAY_MINUTES})
                WHERE id = ${couponId} AND status = 'reserved'`;
      await logAudit(sql, { action: 'cancellation_coupon_scheduled', success: true, actorType: 'system', targetType: 'coupon', targetId: couponId, metadata: { orderId, releaseMinutes: COUPON_RELEASE_DELAY_MINUTES } });
    } catch (err) {
      console.error('scheduleCancellationCoupon failed (booking already cancelled):', err);
      await logAudit(sql, { action: 'cancellation_coupon_schedule_failed', success: false, actorType: 'system', targetType: 'coupon', targetId: couponId, metadata: { orderId, error: String(err.message).slice(0, 200) } });
    }
  }

  async function loadCancellableOrder(orderId, enforceCutoff){
    const guestRows = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
    const guest = guestRows[0];
    if (!guest || !guest.host_id) {
      return { error: 'You do not have permission to do this.', status: 403 };
    }
    const rows = await sql`
      SELECT o.id, o.suite_name, o.arrival, o.departure, o.guest_email, o.guest_id, o.status, COALESCE(o.order_type, 'stay') AS order_type,
             o.total, o.deposit_status, o.deposit_amount, o.charge_currency, o.razorpay_payment_id, o.razorpay_order_id, o.guest_service_fee,
             l.timezone, l.check_in_time, o.created_at AS booked_at, o.arrival::text AS arrival_day,
             (o.departure < (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), 'Asia/Kolkata'))::date) AS stay_ended
      FROM orders o
      JOIN listings l ON o.listing_id = l.id
      WHERE o.id = ${orderId} AND l.host_id = ${guest.host_id}
    `;
    const order = rows[0];
    if (!order) {
      return { error: 'You do not have permission to do this.', status: 403 };
    }
    if (order.status === 'cancelled') {
      return { error: 'This booking has already been cancelled.', status: 400 };
    }
    if (order.status !== 'paid') {
      return { error: 'Only a paid, confirmed booking can be cancelled this way.', status: 400 };
    }
    // Once check-out has passed nothing can be cancelled: the deposit may
    // already have gone back to the guest, and the payout to the host.
    if (order.stay_ended) {
      return { error: 'This stay has already ended, so it can no longer be cancelled.', status: 400 };
    }
    // Counted to the check-in MOMENT on the property's clock (e.g. 1:00 PM),
    // not midnight — the same clock as the guest's cancellation brackets.
    // Within 48 hours a host may still cancel, on stricter terms (see
    // cancelTerms); once check-in time has come, only Aerva can.
    order.hoursToCheckIn = hoursUntilCheckInTime(order.arrival, order.timezone, order.check_in_time);
    if (enforceCutoff && !(order.hoursToCheckIn > 0)) {
      return { error: 'Check-in time has passed, so this booking can no longer be cancelled by the host. If this is urgent, raise a request in the Resolution Center (Help → Raise a request).', status: 400 };
    }
    // Emails and messages show plain dates, not a Date object's long form.
    order.arrival = dateStr(order.arrival) || order.arrival;
    order.departure = dateStr(order.departure) || order.departure;
    return { order, guest };
  }

  // A guest who paid part of a booking with a coupon gets that part back as
  // a new coupon when the booking is cancelled (their cash is refunded
  // separately). Never throws: the cancellation and refund are done.
  async function restoreCouponValue(order, cancelledIds, paidMap){
    // A new coupon valid for 1 month (_cancellations.js).
    const value = cancelledIds.reduce((t, id) => t + ((paidMap[id] || {}).couponAbsorbed || 0), 0);
    if (value > 0) await returnCouponValue(sql, { razorpayOrderId: order.razorpay_order_id, amount: value, sourceOrderId: cancelledIds[0], guestEmail: order.guest_email, suiteName: order.suite_name });
  }

  // At most 3 host cancellations in any 12 months (co-host cancellations
  // count for the host). The 4th is refused here, before any coupon is paid
  // for; Aerva then decides case by case.
  async function hostLimitReached(hostId){
    return (await hostCancellationsLastYear(sql, hostId)) >= HOST_CANCELLATIONS_PER_YEAR;
  }
  // Claim row for host cancellations: hosts.cancel_claim holds a token
  // while one cancellation runs (a stale claim, over 3 minutes old, is
  // taken over — a crashed request must not lock the host out). Returns
  // the token, false when another cancellation holds it, or null before
  // migration_host_listing_fixes.sql has added the columns (no lock then,
  // as before).
  async function claimHostCancelSlot(hostId){
    const token = crypto.randomBytes(8).toString('hex');
    try {
      const got = await sql`UPDATE hosts SET cancel_claim = ${token}, cancel_claimed_at = now()
                            WHERE id = ${hostId} AND (cancel_claim IS NULL OR cancel_claimed_at < now() - interval '3 minutes')
                            RETURNING id`;
      return got.length ? token : false;
    } catch (err) { return null; }
  }
  async function releaseHostCancelSlot(hostId, token){
    if (!token) return;
    try { await sql`UPDATE hosts SET cancel_claim = NULL, cancel_claimed_at = NULL WHERE id = ${hostId} AND cancel_claim = ${token}`; }
    catch (err) { /* columns not added yet */ }
  }
  const HOST_LIMIT_MESSAGE = `You have already cancelled ${HOST_CANCELLATIONS_PER_YEAR} bookings in the last 12 months, which is the limit. To cancel this one, raise a request in the Resolution Center (Help → Raise a request).`;

  // Actually performs the refund + DB update + email — shared by a plain
  // host cancellation and a coupon-gated "prioritize a bigger booking"
  // cancellation. Identical money-handling either way; only the gate
  // checks before calling this differ.
  async function executeCancellationRefund(order, orderId, reason, hostId, auditAction, emailOpts = {}, terms = {}){
    // What is cancelled: this booking, plus its linked half if it is an
    // "Includes a Stay" purchase. Never the other homes in the same cart.
    const siblings = await linkedSiblings(orderId);
    const allIds = [Number(orderId)].concat(siblings.map(r => Number(r.id)));
    // One cancellation at a time: claimed before any money moves, so a guest
    // request, a second click or the scheduler can never cancel it as well.
    const claim = await claimForCancellation(sql, allIds);
    try {
      // A payout already sent (or being sent) cannot be taken back by
      // refunding the guest — Aerva would pay twice — so that refuses. One
      // not sent yet is removed and planned again from the new amounts
      // (_cancellations.js clearUnsentPayouts, same as guest cancellations).
      await clearUnsentPayouts(sql, allIds);
      const result = await cancelClaimed();
      // Anything still carrying this claim (a linked half that could not be
      // finished and was logged for follow-up) is released, never left locked.
      await releaseClaim(sql, allIds, claim);
      return result;
    } catch (err) {
      await releaseClaim(sql, allIds, claim);
      throw err;
    }
    async function cancelClaimed(){

    // Refund what the guest actually PAID for each row: orders.total is the
    // price before any coupon, and Razorpay refuses to refund more than it
    // captured. The coupon part comes back as a coupon (restoreCouponValue).
    const paidMap = await paidByOrderRow(sql, order.razorpay_order_id);
    // A deposit already refunded (or being refunded) is never refunded again.
    const depositOf = new Map([[Number(orderId), order]].concat(siblings.map(r => [Number(r.id), r])));
    const refundSubunit = async (id, currency) => {
      const row = depositOf.get(Number(id)) || {};
      // Aerva's service fee is not part of this refund: paid in rupees, it
      // is held as the guest's service-fee credit (_fee-credits.js — used on
      // their next booking, or refunded in full). Paid in another currency,
      // it is refunded now with the rest.
      const feeHeld = currency === 'INR' ? Math.round(Number(row.guest_service_fee) || 0) : 0;
      // Everything held as Aerva credit (within 48 hours, or an experience
      // that includes a stay cancelled by its host): only the deposit is
      // refunded now.
      if (terms.asCredit && currency === 'INR') {
        const dep = depositStillHeld(row) ? Math.round(Number(row.deposit_amount) || 0) : 0;
        return Math.round(Math.min(dep, (paidMap[id] || {}).paid || 0) * 100);
      }
      const inr = Math.max(0, ((paidMap[id] || {}).paid || 0) - (depositStillHeld(row) ? 0 : Math.round(Number(row.deposit_amount) || 0))
                              - feeHeld);
      if (currency === 'INR') return Math.round(inr * 100);
      // The same share of what was actually captured, never re-converted at
      // today's rate (_currency.js). null = no record of the charge: refuse.
      const amt = await refundSubunitForInr(sql, { razorpayOrderId: row.razorpay_order_id || order.razorpay_order_id, amountInr: inr, currency });
      if (amt == null || (!amt && inr > 0)) {
        throw Object.assign(new Error(`This ${currency} booking cannot be refunded automatically. Please raise a request in the Resolution Center (Help → Raise a request).`), { isUserFacing: true, status: 502 });
      }
      return amt;
    };

    // Guarded: once per booking, checked against Razorpay (_refunds.js).
    // A booking changed with an extra payment is refunded across all its payments.
    const refund = await refundOrder(Number(orderId), order);

    // One booking's refund. A group booking's security deposit is the
    // ORGANISER's alone (owner, 12 Nov 2026), so it goes back to the
    // payment that carried it; anything else is split over everyone's
    // payments in proportion, the way it was collected.
    async function refundOrder(id, row) {
      const inr = Math.round((await refundSubunit(id, 'INR')) / 100);
      const group = inr > 0 && (row.charge_currency || 'INR') === 'INR' ? await groupPaymentsOf(sql, id) : null;
      if (group && group.length) {
        const dep = depositStillHeld(row) ? Math.round(Number(row.deposit_amount) || 0) : 0;
        const depPart = Math.min(Math.max(0, dep), inr);
        let firstId = null;
        if (depPart > 0) firstId = (await refundAcrossPayments(sql, razorpay, { orderId: id, amountInr: depPart, kindBase: 'deposit', depositOnly: true })).firstRefundId;
        if (inr - depPart > 0) {
          const rest = (await refundAcrossPayments(sql, razorpay, { orderId: id, amountInr: inr - depPart, kindBase: 'cancellation' })).firstRefundId;
          if (!firstId) firstId = rest;
        }
        return { id: firstId };
      }
      return await hasChangePayments(sql, id)
        ? { id: (await refundAcrossPayments(sql, razorpay, { orderId: id, amountInr: inr, kindBase: 'cancellation' })).firstRefundId }
        : await safeRefund(sql, razorpay, { orderId: id, paymentId: row.razorpay_payment_id,
            amountSubunit: await refundSubunit(id, row.charge_currency || 'INR'), kind: 'cancellation' });
    }

    // Only the request that actually flips 'paid' → 'cancelled' carries on
    // to coupons and emails, so a double click can never send two.
    const flipped = await sql`
      UPDATE orders SET
        status = 'cancelled',
        cancellation_reason = ${String(reason).trim().slice(0, 1000)},
        cancelled_at = now(),
        deposit_status = ${order.deposit_status === 'held' ? 'refunded' : order.deposit_status},
        deposit_refund_id = ${refund.id},
        cancel_claim = NULL, cancel_claimed_at = NULL
      WHERE id = ${orderId} AND status = 'paid' AND cancel_claim IS NOT DISTINCT FROM ${claim}
      RETURNING id
    `;
    if (!flipped.length) return false;
    const cancelledIds = [Number(orderId)];

    // A same-day booking cancelled within 1 hour of being made does not
    // count towards the 3-a-year limit: logged under its own name.
    // The property's host cancellation rate (not for a same-day booking
    // cancelled within 1 hour of being made).
    if (auditAction === 'booking_cancelled_by_host' && !terms.sameDayGrace) await require('./_cancellations').markCancelledByHost(sql, orderId);
    // A cancellation request the guest was still waiting on is closed with
    // the booking, so neither side is left looking at a dead card and the
    // nightly job does not keep trying to settle it (12 Nov 2026).
    await require('./_cancellations').closeOpenRequests(sql, orderId, 'The host cancelled this booking, so the request was closed.');
    await logAudit(sql, {
      action: terms.sameDayGrace && auditAction === 'booking_cancelled_by_host' ? 'booking_cancelled_by_host_grace' : auditAction,
      success: true, actorType: 'host', actorIdentifier: String(hostId),
      targetType: 'order', targetId: orderId
    });

    // The linked half. Never throws: this booking is already cancelled and
    // refunded; a failure is logged for a person to finish.
    for (const sib of siblings) {
      try {
        // Refunded across all the purchase's payments when it was changed
        // (a change to an "Includes a Stay" pair is paid once, for both halves).
        const sibRefund = await refundOrder(Number(sib.id), sib);
        const done = await sql`
          UPDATE orders SET
            status = 'cancelled',
            cancellation_reason = ${'Cancelled with the linked booking: ' + String(reason).trim().slice(0, 900)},
            cancelled_at = now(),
            deposit_status = ${sib.deposit_status === 'held' ? 'refunded' : sib.deposit_status},
            deposit_refund_id = ${sibRefund.id},
            cancel_claim = NULL, cancel_claimed_at = NULL
          WHERE id = ${sib.id} AND status = 'paid' AND cancel_claim IS NOT DISTINCT FROM ${claim}
          RETURNING id
        `;
        if (done.length) cancelledIds.push(Number(sib.id));
        await logAudit(sql, {
          action: 'order_cancelled_with_linked', success: true, actorType: 'host', actorIdentifier: String(hostId),
          targetType: 'order', targetId: sib.id, metadata: { cancelledWith: orderId }
        });
      } catch (err) {
        console.error('linked cancellation failed (needs manual follow-up):', orderId, err);
        await logAudit(sql, {
          action: 'order_cancelled_with_linked', success: false, actorType: 'host', actorIdentifier: String(hostId),
          targetType: 'order', targetId: sib.id, metadata: { cancelledWith: orderId, reason: String(err && err.message || err).slice(0, 300) }
        });
      }
    }

    // A payout not yet sent is cancelled with the booking.
    try { await sql`UPDATE payouts SET status = 'cancelled' WHERE order_id = ANY(${cancelledIds}) AND status = 'due'`; }
    catch (err) { /* payouts table not created yet */ }
    // The free cancellation add-on went back to the guest with everything
    // else (the host cancelled): recorded for Accounts (_pricing.js).
    try { await sql`UPDATE orders SET free_cancel_refunded = true WHERE id = ANY(${cancelledIds}) AND free_cancel_fee > 0`; }
    catch (err) { require('./_not-migrated').skipIfMissing(err, 'free-cancellation add-on'); }

    await restoreCouponValue(order, cancelledIds, paidMap);
    // The service fee becomes the guest's credit — or, within 48 hours (or
    // an experience with its stay cancelled by its host), everything the
    // guest paid does (emailed separately).
    if (terms.asCredit) {
      let all = { total: 0, back: 0 };
      // A group booking (split payment): each payer's own share, in their own
      // account (owner, 10 Nov 2026); otherwise the booking's guest.
      const isGroup = !!(await sql`SELECT 1 FROM orders WHERE id = ${orderId} AND (to_jsonb(orders)->>'group_booking_id') IS NOT NULL`).length;
      try { all = isGroup ? await require('./_fee-credits').creditForGroupPayers(sql, orderId, 'host_cancelled_late')
                          : await require('./_fee-credits').creditForWholeBooking(sql, cancelledIds, terms.pairExperience ? 'experience_cancelled' : 'host_cancelled_late'); }
      catch (err) { console.error('credit not created (needs follow-up):', orderId, err.message); }
      // The organiser is told their own share; every other payer is told theirs.
      const mine = isGroup ? (all.credits || []).filter(c => Number(c.guestId) === Number(order.guest_id)).reduce((t, c) => t + c.amount, 0) : all.total;
      await sendCancellationEmail(order, Object.assign({}, emailOpts, { allCredit: mine, creditBack: all.back }));
      if (isGroup) await require('./_group-bookings').tellMembersAfterCancel(sql, orderId, 'The host cancelled the group booking. Your own share is held as Aerva credit in your account — use it on another booking, or refund it to your own payment any time from My Bookings. Any deposit goes back to your payment.');
      return true;
    }
    let credits = [];
    try { credits = await require('./_fee-credits').createForHostCancellation(sql, cancelledIds); }
    catch (err) { console.error('fee credit not created (needs follow-up):', orderId, err.message); }
    await sendCancellationEmail(order, Object.assign({}, emailOpts, { feeCredit: credits.reduce((t, c) => t + Number(c.amount || 0), 0), creditBack: credits.restored || 0 }));
    return true;
    }
  }

  // ---- Cancel a booking (host-initiated, no coupon required) ----
  // Only allowed more than 48 hours before check-in — a guest who's
  // already within that window is protected from a last-minute
  // cancellation, no matter the host's reason. Refunds the guest's
  // FULL payment (not just the deposit — this ends the whole stay, not
  // a deposit dispute), in whatever currency they were actually charged.
  // For a legitimate cancellation reason (maintenance, unavailability,
  // etc.) — NOT the "prioritize a bigger booking" scenario, which
  // requires a coupon first (see cancelWithCoupon below).
  // GET ?hostCancelPreview=<orderId> — what cancelling this booking would
  // mean, shown BEFORE the host commits (Messages → booking details):
  // whether it can be cancelled now, the guest's coupon the host pays for,
  // and the host's cancellation score (cancellations in the last 12 months,
  // out of the limit). Nothing is changed.
  if (req.method === 'GET' && (req.query || {}).hostCancelPreview !== undefined) {
    try {
      const orderId = Number(req.query.hostCancelPreview) || 0;
      const loaded = await loadCancellableOrder(orderId, true);
      const reasons = Object.keys(HOST_CANCEL_REASONS).map(code => ({ code, label: HOST_CANCEL_REASONS[code] }));
      // Which cancellation policy applies (shown to the host alongside the impact).
      let isExperience = false;
      try { isExperience = ((await sql`SELECT l.listing_type FROM orders o JOIN listings l ON l.id = o.listing_id WHERE o.id = ${orderId}`)[0] || {}).listing_type === 'experience'; }
      catch (e) { /* stays policy */ }
      if (loaded.error) return res.status(200).json({ canCancel: false, message: loaded.error, reasons, isExperience });
      const used = await hostCancellationsLastYear(sql, loaded.guest.host_id);
      const held = (await sql`SELECT amount, to_jsonb(coupons)->>'paid_by_guest_id' AS paid_by FROM coupons WHERE source_order_id = ${orderId} AND status = 'reserved' ORDER BY id DESC LIMIT 1`)[0];
      const couponAmount = held ? Number(held.amount) : await cancellationCouponAmount(loaded.order, orderId);
      const terms = await cancelTerms(loaded.order, orderId);
      // A co-host paying the coupon may ask the host to cover it (_cohost-coupon.js).
      const canAskHost = !!cohostActor && terms.couponNeeded !== false && couponAmount > 0 && (!held || Number(held.paid_by) === Number(accountId)) && await cohostCoupon.ready(sql);
      // What it costs, in money, before the host presses anything (owner,
      // 12 Nov 2026, suggestion 18): everything the guest paid goes back to
      // them, and the payout for this booking does not happen.
      const sums = (await sql`SELECT COALESCE(total, 0)::int AS total, COALESCE(deposit_amount, 0)::int AS deposit,
                                     COALESCE(payout_amount, 0)::int AS payout FROM orders WHERE id = ${orderId}`)[0] || { total: 0, deposit: 0, payout: 0 };
      return res.status(200).json({
        // The host is informed only that the guest gets a full refund — not how
        // much, nor how it is paid back (Aerva credit, card, deposit): that
        // is the guest's own payment detail (owner, 16 Dec 2026: "why host
        // needs to know how much guest will get as aerva credit?").
        late: terms.late, couponNeeded: terms.couponNeeded, pairExperience: terms.pairExperience, sameDayGrace: terms.sameDayGrace,
        guestFullRefund: (Number(sums.total) || 0) > 0,
        payoutLost: Math.max(0, Number(sums.payout) || 0),
        countsAgainstLimit: !terms.sameDayGrace,
        canCancel: used < HOST_CANCELLATIONS_PER_YEAR || terms.sameDayGrace,
        message: used >= HOST_CANCELLATIONS_PER_YEAR && !terms.sameDayGrace ? HOST_LIMIT_MESSAGE : null,
        cancellationsUsed: used, cancellationsLimit: HOST_CANCELLATIONS_PER_YEAR,
        couponAmount, couponPaid: !!held, canDeductFromPayout: false, // the host always pays the coupon before cancelling
        couponReleaseMinutes: COUPON_RELEASE_DELAY_MINUTES,
        canAskHost, askHostNoteMax: cohostCoupon.NOTE_MAX, askHostAnswerDays: cohostCoupon.ANSWER_DAYS,
        reasons, isExperience
      });
    } catch (err) {
      console.error('hostCancelPreview failed:', err);
      return res.status(500).json({ error: 'Could not check this booking right now.' });
    }
  }

  if (req.method === 'POST' && req.body && req.body.cancelBooking) {
    try {
      const { orderId, reasonCode } = req.body.cancelBooking;
      const details = String(req.body.cancelBooking.details || req.body.cancelBooking.reason || '').trim().slice(0, 800);
      // A reason from the list is required; the guest is informed of it.
      // Older cached pages send free text as "reason" (no list): kept as "Other".
      const legacyText = !reasonCode && req.body.cancelBooking.reason && String(req.body.cancelBooking.reason).trim();
      const reasonLabel = HOST_CANCEL_REASONS[reasonCode] || (legacyText ? 'Other' : null);
      if (!orderId || !reasonLabel || (reasonCode === 'other' && !details)) {
        return res.status(400).json({ error: 'Choose a reason for cancelling this booking.' });
      }
      const reason = reasonLabel + (details ? ' — ' + details : '');
      const loaded = await loadCancellableOrder(orderId, true);
      if (loaded.error) return res.status(loaded.status).json({ error: loaded.error });
      // One host cancellation at a time per host, so two at once (two tabs,
      // host and co-host) can't both pass the 3-a-year check below.
      const slot = await claimHostCancelSlot(loaded.guest.host_id);
      if (slot === false) return res.status(409).json({ error: 'Another cancellation is being processed. Please try again in a minute.' });
      // The slot is released BEFORE the answer goes out: a host who acts on
      // the answer at once (e.g. picks how to pay the coupon) must not find
      // their own cancellation still "being processed".
      let reply;
      try {
      reply = await (async () => {
      const earlyTerms = await cancelTerms(loaded.order, orderId);
      if (!earlyTerms.sameDayGrace && await hostLimitReached(loaded.guest.host_id)) return [403, { error: HOST_LIMIT_MESSAGE, limitReached: true }];

      // The guest's 10% coupon is paid for by the host, one of two ways:
      //  1. up front: buyCouponOrder → verifyCouponPayment (coupon held), or
      //  2. { payLater: true }: Aerva issues the coupon now and the amount is
      //     deducted from the host's next payout (host_penalties).
      // Either way the booking and deposit are refunded in full at once.
      const terms = await cancelTerms(loaded.order, orderId);
      const held = (await sql`SELECT id, amount FROM coupons WHERE source_order_id = ${orderId} AND status = 'reserved' ORDER BY id DESC LIMIT 1`)[0];
      // The host always pays the guest's coupon up front, before cancelling
      // (Razorpay: buyCouponOrder → verifyCouponPayment). Paying it from the
      // next payout is no longer offered.
      const payLater = false;
      if (!terms.couponNeeded) {
        const didCancel = await executeCancellationRefund(loaded.order, orderId, reason, loaded.guest.host_id, 'booking_cancelled_by_host', { reasonLabel, details }, terms);
        if (!didCancel) return [409, { error: 'This booking has already been cancelled.' }];
        return [200, { success: true, couponAmount: 0 }];
      }
      if (req.body.cancelBooking.payLater === true && !held) return [400, { error: 'Pay for the guest’s coupon first — the booking is cancelled as soon as it is paid.', needsCoupon: true, amount: await cancellationCouponAmount(loaded.order, orderId) }];
      // Co-host shares are paid in full, without deductions, so a co-host
      // pays for the coupon before cancelling.
      if (payLater && cohostActor) return [400, { error: 'Co-hosts pay for the guest’s coupon before cancelling.', needsCoupon: true }];
      if (!held && !payLater) {
        const amount = await cancellationCouponAmount(loaded.order, orderId);
        // A co-host may ask the host to cover it (a tick box, before paying).
        return [402, { error: `Pay the guest’s cancellation coupon (₹${amount.toLocaleString('en-IN')}) to cancel.`, needsCoupon: true, amount,
          canAskHost: !!cohostActor && amount > 0 && await cohostCoupon.ready(sql), askHostNoteMax: cohostCoupon.NOTE_MAX, askHostAnswerDays: cohostCoupon.ANSWER_DAYS }];
      }
      const amountLater = held ? 0 : await cancellationCouponAmount(loaded.order, orderId);

      const didCancel = await executeCancellationRefund(loaded.order, orderId, reason, loaded.guest.host_id, 'booking_cancelled_by_host', { reasonLabel, details }, terms);
      // Another request (a double click) already cancelled it: never issue
      // a second coupon or penalty.
      if (!didCancel) return [409, { error: 'This booking has already been cancelled.' }];
      // Refund done: now the coupon goes to the guest. The host never sees
      // its code (it is only emailed to the guest).
      if (held) {
        await scheduleCancellationCoupon(held.id, orderId);
        // The co-host ticked "Ask the host to cover this coupon": the request
        // goes to the host now. The booking is cancelled whatever happens here.
        let askHost;
        if (cohostActor && req.body.cancelBooking.askHost === true) {
          try {
            const rq = await cohostCoupon.ask(sql, { orderId, cohostGuestId: accountId, note: req.body.cancelBooking.askNote, from: 'cancel' });
            askHost = { asked: true, requestId: rq.id, amount: rq.amount, answerBy: rq.answerBy };
          } catch (err) {
            if (!err.isUserFacing) console.error('co-host coupon request not sent (booking cancelled):', orderId, err);
            askHost = { asked: false, error: err.isUserFacing ? err.message : 'The booking is cancelled, but the host could not be asked right now. You can ask from your earnings page within 30 days.' };
          }
        }
        return [200, { success: true, couponAmount: Number(held.amount), paid: 'now', couponReleaseMinutes: COUPON_RELEASE_DELAY_MINUTES, ...(askHost ? { askHost } : {}) }];
      }
      const issued = await issueCouponChargedToNextPayout(loaded.order, orderId, loaded.guest.host_id, amountLater);
      return [200, { success: true, couponAmount: issued.amount, paid: 'next_payout', couponReleaseMinutes: COUPON_RELEASE_DELAY_MINUTES }];
      })();
      } finally {
        await releaseHostCancelSlot(loaded.guest.host_id, slot);
      }
      return res.status(reply[0]).json(reply[1]);
    } catch (err) {
      console.error('host-listings (cancelBooking) error:', err);
      const status = err.isUserFacing ? err.status : 500;
      return res.status(status).json({ error: err.isUserFacing ? err.message : 'Could not cancel this booking right now. Please try again, or raise a request in the Resolution Center (Help → Raise a request).' });
    }
  }

  // ---- Cancel a booking to prioritize a bigger one, using an
  // already-issued coupon as the required compensation gate ----
  // The coupon must exist FIRST (see buyCouponOrder/verifyCouponPayment
  // below) — this is the whole point of the design: the host commits to
  // and pays for the guest's compensation before the cancellation is
  // even allowed to happen, not as a penalty applied afterward.
  // The old "prioritize a bigger booking" route (host pre-pays a coupon,
  // then cancels) is replaced: every host cancellation now refunds in full
  // AND gives the guest a 10% coupon, charged to the host's next payout.
  if (req.method === 'POST' && req.body && req.body.cancelWithCoupon) {
    return res.status(410).json({ error: 'Use Cancel Booking. Everything the guest paid is held for them as Aerva credit (within 48 hours of check-in they also get a 10% Aerva coupon).' });
  }

  // GET ?myPenalties=1 — cancellation coupons to be deducted from this
  // host's next payout.
  if (req.method === 'GET' && (req.query || {}).myPenalties === '1') {
    try {
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(200).json({ owed: [], total: 0 });
      let rows = [];
      try {
        rows = cohostActor
          ? await sql`SELECT p.id, p.amount, p.created_at, o.suite_name, COALESCE(to_jsonb(p)->>'kind', 'coupon') AS kind FROM host_penalties p LEFT JOIN orders o ON o.id = p.order_id
                      WHERE p.payer_guest_id = ${cohostActor.guestId} AND p.status = 'owed' ORDER BY p.created_at`
          : await sql`SELECT p.id, p.amount, p.created_at, o.suite_name, COALESCE(to_jsonb(p)->>'kind', 'coupon') AS kind FROM host_penalties p LEFT JOIN orders o ON o.id = p.order_id
                      WHERE p.host_id = ${g.host_id} AND p.payer_guest_id IS NULL AND p.status = 'owed' ORDER BY p.created_at`;
      } catch (err) {
        try { // before migration_coupon_release.sql: everything is the host's
          if (!cohostActor) rows = await sql`SELECT p.id, p.amount, p.created_at, o.suite_name, COALESCE(to_jsonb(p)->>'kind', 'coupon') AS kind FROM host_penalties p LEFT JOIN orders o ON o.id = p.order_id
                                             WHERE p.host_id = ${g.host_id} AND p.status = 'owed' ORDER BY p.created_at`;
        } catch (e2) { /* table not created yet */ }
      }
      return res.status(200).json({ owed: rows.map(r => ({ id: r.id, amount: Number(r.amount), createdAt: r.created_at, booking: r.suite_name, kind: r.kind || 'coupon' })),
                                    total: Math.round(rows.reduce((t, r) => t + Number(r.amount), 0)) });
    } catch (err) {
      return res.status(500).json({ error: 'Could not load this right now.' });
    }
  }

  // ---- Deactivate / reactivate a listing, or all hosting (host only) ----
  // A deactivated listing is hidden from search and takes no new bookings;
  // existing bookings go ahead. Reactivating puts it straight back live.
  // Deactivating hosting does this to every live listing at once and
  // restores exactly those. Co-hosts cannot (not in COHOST_ACTIONS).
  if (req.method === 'GET' && (req.query || {}).hostingStatus === '1') {
    try {
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(200).json({ hostingStatus: null });
      let st = 'active';
      try { st = ((await sql`SELECT hosting_status FROM hosts WHERE id = ${g.host_id}`)[0] || {}).hosting_status || 'active'; } catch (e) { /* column not added yet */ }
      return res.status(200).json({ hostingStatus: st });
    } catch (err) { return res.status(500).json({ error: 'Could not load this right now.' }); }
  }
  // ---- Remove a listing for good (host only) ----
  // POST { removeListing: { listingId } }
  // Hidden from everyone and gone from the host's own list. Its bookings,
  // reviews and payouts stay on record, so nothing owed or already lived
  // through is lost. Refused while a guest is booked in: taking the roof
  // from someone who has paid for it is never a self-service action.
  // Only an admin can put it back.
  if (req.method === 'POST' && req.body && req.body.removeListing) {
    try {
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });
      const id = Number((req.body.removeListing || {}).listingId) || 0;
      const l = (await sql`SELECT id, property_name, status FROM listings WHERE id = ${id} AND host_id = ${g.host_id}`)[0];
      if (!l) return res.status(404).json({ error: 'Listing not found.' });
      if (l.status === 'removed') return res.status(400).json({ error: 'This listing has already been removed.' });
      const booked = await sql`
        SELECT o.id FROM orders o
        CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE COALESCE(NULLIF(btrim(l2.timezone), ''), 'Asia/Kolkata'))::date AS today
                            FROM listings l2 WHERE l2.id = ${l.id}) t
        WHERE o.listing_id = ${l.id} AND o.status = 'paid' AND o.departure >= t.today LIMIT 1`;
      if (booked.length) {
        return res.status(409).json({ error: 'This listing has guests booked in. Deactivate it instead — it takes no new bookings, and you can remove it once those stays are over.' });
      }
      await sql`UPDATE listings SET status = 'removed', removed_by = 'host', removed_at = now() WHERE id = ${l.id}`;
      await logAudit(sql, { action: 'listing_removed_by_host', success: true, actorType: 'host', actorIdentifier: String(g.host_id),
        targetType: 'listing', targetId: l.id, metadata: { name: l.property_name, fromStatus: l.status } });
      return res.status(200).json({ success: true, status: 'removed' });
    } catch (err) {
      console.error('removeListing failed:', err);
      return res.status(500).json({ error: 'Could not remove this listing right now.' });
    }
  }

  if (req.method === 'POST' && req.body && (req.body.setListingActive || req.body.setHostingActive)) {
    try {
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });
      if (req.body.setListingActive) {
        const { listingId, active } = req.body.setListingActive;
        const l = (await sql`SELECT id, status, deactivated_by, property_name, pincode, property_type, listing_type FROM listings WHERE id = ${Number(listingId) || 0} AND host_id = ${g.host_id}`)[0];
        if (!l) return res.status(404).json({ error: 'Listing not found.' });
        if (active === false) {
          if (l.status !== 'approved') return res.status(400).json({ error: 'Only a live listing can be deactivated.' });
          await sql`UPDATE listings SET status = 'deactivated', deactivated_by = 'host', deactivated_at = now() WHERE id = ${l.id}`;
        } else {
          if (l.status !== 'deactivated') return res.status(400).json({ error: 'This listing is not deactivated.' });
          // Switched off because the agreement ended: it comes back only by
          // accepting the current Host Agreement (which brings back all of them).
          if (l.deactivated_by === 'agreement') return res.status(409).json({ error: 'Your agreement with Aerva has ended. Accept the current Host Agreement on your dashboard to make your listings live again.', needsAgreement: true });
          const h = (await sql`SELECT hosting_status FROM hosts WHERE id = ${g.host_id}`)[0] || {};
          if (h.hosting_status === 'deactivated') return res.status(400).json({ error: 'Reactivate your hosting first.' });
          // One name per pincode: another property may have taken this
          // name while it was switched off (see _listing-rules.js).
          if ((l.listing_type || 'stay') === 'stay') {
            const clash = await findNameClashInPincode(sql, { propertyName: l.property_name, pincode: l.pincode, propertyType: l.property_type, excludeListingId: l.id });
            if (clash) return res.status(409).json({ error: nameClashMessage(l.property_name, String(l.pincode || '').trim()) + ' It stays paused — raise a request in the Resolution Center (Help → Raise a request) and we will help you rename it.' });
          }
          await sql`UPDATE listings SET status = 'approved', deactivated_by = NULL, deactivated_at = NULL WHERE id = ${l.id}`;
        }
        await logAudit(sql, { action: active === false ? 'listing_deactivated_by_host' : 'listing_reactivated_by_host', success: true, actorType: 'host', actorIdentifier: String(g.host_id), targetType: 'listing', targetId: l.id });
        return res.status(200).json({ success: true, status: active === false ? 'deactivated' : 'approved' });
      }
      const active = req.body.setHostingActive.active !== false;
      if (!active) {
        const changed = await sql`UPDATE listings SET status = 'deactivated', deactivated_by = 'hosting', deactivated_at = now()
                                  WHERE host_id = ${g.host_id} AND status = 'approved' RETURNING id`;
        await sql`UPDATE hosts SET hosting_status = 'deactivated' WHERE id = ${g.host_id}`;
        await logAudit(sql, { action: 'hosting_deactivated', success: true, actorType: 'host', actorIdentifier: String(g.host_id), targetType: 'host', targetId: g.host_id, metadata: { listings: changed.map(r => r.id) } });
        return res.status(200).json({ success: true, hostingStatus: 'deactivated', listingsDeactivated: changed.length });
      }
      // Same name-per-pincode check as reactivating one listing: a listing
      // whose name was taken meanwhile stays deactivated, and the host is informed.
      const toRestore = await sql`SELECT id, property_name, pincode, property_type, listing_type FROM listings
                                  WHERE host_id = ${g.host_id} AND status = 'deactivated' AND deactivated_by = 'hosting'`;
      const keepOff = [];
      for (const l of toRestore) {
        if ((l.listing_type || 'stay') !== 'stay') continue;
        const clash = await findNameClashInPincode(sql, { propertyName: l.property_name, pincode: l.pincode, propertyType: l.property_type, excludeListingId: l.id });
        if (clash) keepOff.push(l);
      }
      const keepOffIds = keepOff.map(l => l.id);
      const restored = await sql`UPDATE listings SET status = 'approved', deactivated_by = NULL, deactivated_at = NULL
                                 WHERE host_id = ${g.host_id} AND status = 'deactivated' AND deactivated_by = 'hosting'
                                   AND NOT (id = ANY(${keepOffIds}::int[])) RETURNING id`;
      await sql`UPDATE hosts SET hosting_status = 'active' WHERE id = ${g.host_id}`;
      await logAudit(sql, { action: 'hosting_reactivated', success: true, actorType: 'host', actorIdentifier: String(g.host_id), targetType: 'host', targetId: g.host_id, metadata: { listings: restored.map(r => r.id), keptOffForNameClash: keepOffIds } });
      return res.status(200).json({ success: true, hostingStatus: 'active', listingsRestored: restored.length,
        warning: keepOff.length ? keepOff.map(l => nameClashMessage(l.property_name, String(l.pincode || '').trim())).join(' ') + ' That listing stays paused — raise a request in the Resolution Center (Help → Raise a request) and we will help you rename it.' : undefined });
    } catch (err) {
      console.error('deactivation failed:', err);
      return res.status(500).json({ error: 'Could not do this right now. Please try again.' });
    }
  }

  // When a request answers itself, and what it does then. The scheduler
  // settles 'change_of_plans' and 'late_cancellation' 24 hours after they
  // were sent (_cancellations.js settleUnansweredRequests): at the bracket
  // the guest was quoted, or — where the host chooses — with the booking
  // cancelled and nothing refunded. Owner, 12 Nov 2026: every wait says
  // what happens when it ends, on both sides.
  function answerBy(r) {
    if (!['change_of_plans', 'late_cancellation'].includes(r.reason_code)) return {};
    const opt = hostOption(r);
    const pct = opt.type === 'fixed' ? Number(opt.percent) : 0;
    return { answerBy: new Date(new Date(r.created_at).getTime() + HOST_DECISION_TIMEOUT_HOURS * 3600e3).toISOString(),
      ifNoAnswer: pct > 0
        ? `If you do not answer by then, this is cancelled for you at ${pct}% back to the guest — the same as choosing it now.`
        : 'If you do not answer by then, this is cancelled for you with nothing refunded to the guest. Your dates go back on sale.' };
  }

  // ---- Guest cancellation requests (change of plans; a natural disaster is shown, Aerva decides) ----
  // GET ?cancellationRequests=1 → open requests on my listings.
  // POST { respondCancellationRequest: { requestId, accept, note } }
  //   accept → full refund (booking and deposit), no coupon, no charge to
  //   the host; decline → the guest is informed. Host, or co-host with cancel
  //   access on that listing.
  if (req.method === 'GET' && (req.query || {}).cancellationRequests === '1') {
    try {
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(200).json({ requests: [] });
      let rows = [];
      try {
        rows = await sql`
          SELECT r.id, r.reason_code, r.details, r.created_at, r.policy_percent, r.days_before, o.id AS order_id, o.listing_id, o.suite_name, o.arrival, o.departure, o.total,
                 COALESCE(gu.name, o.guest_email) AS guest_name
          FROM cancellation_requests r JOIN orders o ON o.id = r.order_id JOIN listings l ON l.id = o.listing_id
          LEFT JOIN guests gu ON gu.id = o.guest_id
          WHERE r.status = 'pending' AND r.decided_at IS NULL AND o.status = 'paid' AND l.host_id = ${g.host_id}
          ORDER BY r.created_at
        `;
      } catch (err) { /* migration_cancellation_requests.sql not run yet */ }
      if (cohostActor) rows = rows.filter(r => cohostHasListing(cohostActor.ctx, r.listing_id));
      // A co-host without bookings access: the guest's first name only, never their email.
      if (cohostActor && !cohostCan(cohostActor.ctx, 'bookings')) rows.forEach(r => { r.guest_name = firstNameOnly(/@/.test(r.guest_name || '') ? '' : r.guest_name); });
      for (const r of rows) {
        const opt = hostOption(r);
        // A natural disaster: information only — what Aerva would hold as credit.
        if (opt.type === 'disaster') { r.disaster = await require('./_cancellations').disasterOutcome(sql, r.order_id); r.guest_gets_back = null; continue; }
        r.guest_gets_back = opt.type === 'choose' ? null : await guestGetsBackFor(sql, r.order_id, opt.percent);
      }
      return res.status(200).json({ requests: rows.map(r => ({ id: r.id, orderId: r.order_id, listing: r.suite_name, arrival: r.arrival, departure: r.departure,
        total: Number(r.total), guestName: r.guest_name, details: r.details || '', createdAt: r.created_at,
        reason: REASON_LABELS[r.reason_code] || (r.reason_code === 'late_cancellation' ? 'Cancellation' : r.reason_code),
        daysBefore: r.days_before,
        // Only this booking's own choice — never the other brackets.
        option: hostOption(r), guestGetsBack: r.guest_gets_back, disaster: r.disaster || null, aervaDecides: hostOption(r).type === 'disaster',
        // When the waiting ends and what happens then (owner, 12 Nov 2026).
        ...answerBy(r) })) });
    } catch (err) {
      console.error('cancellationRequests failed:', err);
      return res.status(500).json({ error: 'Could not load cancellation requests right now.' });
    }
  }
  // GET ?checkinPromise=1 → what this host owes Aerva, payouts on hold and
  // why, reports on arrival open on their listings (_checkin-promise.js).
  // The host only (a co-host is refused by cohostGate).
  if (req.method === 'GET' && (req.query || {}).checkinPromise === '1') {
    try {
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(200).json({ owed: 0, owedItems: [], held: [], reports: [], blocked: [], hostHold: null });
      return res.status(200).json(await require('./_checkin-promise').hostView(sql, g.host_id));
    } catch (err) {
      console.error('checkinPromise (host) failed:', err);
      return res.status(500).json({ error: 'Could not load this right now.' });
    }
  }
  // GET ?emergencyActions=1 → the host dashboard: natural-disaster requests Aerva is deciding (information only),
  // and old emergency requests still waiting for this host, with Aerva's reminders.
  if (req.method === 'GET' && (req.query || {}).emergencyActions === '1') {
    try {
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(200).json({ actions: [] });
      let actions = await require('./_emergency-escalation').hostActions(sql, g.host_id);
      if (cohostActor) actions = (await Promise.all(actions.map(async a => ({ a, l: (await sql`SELECT listing_id FROM orders WHERE id = ${a.orderId}`)[0] })))).filter(x => x.l && cohostHasListing(cohostActor.ctx, x.l.listing_id)).map(x => x.a);
      return res.status(200).json({ actions });
    } catch (err) {
      console.error('emergencyActions failed:', err);
      return res.status(500).json({ error: 'Could not load this right now.' });
    }
  }
  if (req.method === 'POST' && req.body && req.body.respondCancellationRequest) {
    let claimedId = null;
    try {
      const { requestId, accept } = req.body.respondCancellationRequest;
      const note = String(req.body.respondCancellationRequest.note || '').trim().slice(0, 500);
      const rq = (await sql`SELECT * FROM cancellation_requests WHERE id = ${Number(requestId) || 0}`)[0];
      if (!rq) return res.status(404).json({ error: 'Request not found.' });
      // A natural disaster is Aerva's to decide (owner, 10 Nov 2026): the host cannot accept or decline it.
      if (hostOption(rq).type === 'disaster') return res.status(409).json({ error: 'Aerva checks the proof and decides a natural-disaster request; there is nothing to accept or decline. You can add anything Aerva should know in the booking’s Messages.' });
      if (rq.status !== 'pending' || rq.decided_at) return res.status(409).json({ error: 'This request has already been answered.' });
      const loaded = await loadCancellableOrder(rq.order_id, false); // requests: no 48-hour cut-off
      if (loaded.error) return res.status(loaded.status).json({ error: loaded.error });
      // Answered once: claimed here, so a second click or the 24-hour job
      // at the same moment can never answer it too.
      if (!(await claimRequest(sql, rq.id))) return res.status(409).json({ error: 'This request has already been answered.' });
      claimedId = rq.id;
      const option = hostOption(rq);
      const decide = async (status, pct) => {
        await sql`UPDATE cancellation_requests SET status = ${status}, refund_percent = ${pct}, host_note = ${note || null}, decided_at = now(), decided_by = ${accountId}
                  WHERE id = ${rq.id} AND status = 'pending'`;
        claimedId = null;
        // An emergency request Aerva was chasing: both sides' support requests close with the answer.
        if (option.type === 'emergency') {
          await require('./_emergency-escalation').closeEscalation(sql, rq.id, status === 'accepted'
            ? { guestText: 'Your host accepted your emergency cancellation. The booking price, GST and any deposit are refunded in full; Aerva’s service fee is not refunded.', hostText: 'Thank you — you accepted the cancellation. The guest has been refunded.' }
            : { guestText: `Your host declined your emergency cancellation${note ? ': “' + note + '”' : ''}. The booking stands and there is no refund. If you need help, reply here.`, hostText: 'You declined the cancellation. The booking stands.' });
        }
      };

      if (option.type === 'emergency') {
        // An old request with a removed reason (before 10 Nov 2026): the
        // booking price, GST and deposit come back in full; Aerva's service
        // fee is kept (no fee credit any more).
        if (accept === true) {
          await executePolicyCancellation(sql, razorpay, { orderId: rq.order_id, pct: 100, by: 'emergency' });
          await decide('accepted', 100);
          return res.status(200).json({ success: true, accepted: true, refundPercent: 100 });
        }
      } else if (option.type === 'fixed') {
        if (accept === true) {
          await executePolicyCancellation(sql, razorpay, { orderId: rq.order_id, pct: option.percent, by: 'host_accept' });
          await decide('accepted', option.percent);
          return res.status(200).json({ success: true, accepted: true, refundPercent: option.percent });
        }
      } else {
        // The host chooses 0–100%; rejecting means no refund. Either way the
        // booking is cancelled.
        const pct = accept === true ? Math.round(Number(req.body.respondCancellationRequest.refundPercent)) : 0;
        if (accept === true && !(pct >= 0 && pct <= 100)) { await unclaimRequest(sql, rq.id); claimedId = null; return res.status(400).json({ error: 'Choose a refund between 0% and 100%.' }); }
        await executePolicyCancellation(sql, razorpay, { orderId: rq.order_id, pct, by: accept === true ? 'host_chose' : 'host_declined', note });
        await decide(accept === true ? 'accepted' : 'declined', pct);
        return res.status(200).json({ success: true, accepted: accept === true, refundPercent: pct });
      }

      // Rejected (emergency or fixed bracket): the booking stands.
      await decide('declined', null);
      await logAudit(sql, { action: 'guest_cancellation_request_declined', success: true, actorType: cohostActor ? 'cohost' : 'host', actorIdentifier: String(accountId), targetType: 'order', targetId: rq.order_id, metadata: { requestId: rq.id } });
      await postThreadMessage(sql, rq.order_id, 'host', `Cancellation request declined. The booking stands.${note ? ' ' + note : ''}`);
      try {
        if (process.env.RESEND_API_KEY && loaded.order.guest_email) {
          const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
          await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to: loaded.order.guest_email, subject: `Your cancellation request for ${loaded.order.suite_name}`,
              html: `<div style="font-family:sans-serif; max-width:480px;"><h2 style="font-family:Georgia,serif;">Your cancellation request was declined</h2><p>Your host has declined your request to cancel your stay at <strong>${esc(loaded.order.suite_name)}</strong> (${esc(require('./_booking-rules').niceDay(loaded.order.arrival) || loaded.order.arrival)} – ${esc(require('./_booking-rules').niceDay(loaded.order.departure) || loaded.order.departure)}). Your booking stands.</p>${note ? `<p><strong>Host’s note:</strong> ${esc(note)}</p>` : ''}<p style="font-size:12px; opacity:0.6; margin-top:24px;">${helpLine({ order: loaded.order.id }, 'Questions?')}</p></div>` }) });
        }
      } catch (err) { console.error('decline email failed:', err.message); }
      return res.status(200).json({ success: true, accepted: false });
    } catch (err) {
      if (claimedId) await unclaimRequest(sql, claimedId);
      console.error('respondCancellationRequest failed:', err);
      const status = err.isUserFacing ? err.status : 500;
      return res.status(status).json({ error: err.isUserFacing ? err.message : 'Could not answer this request right now.' });
    }
  }

  // ---- Booking changes asked for by guests ----
  // GET ?bookingChanges=1 → changes waiting for this host's answer.
  // POST { respondBookingChange: { changeId, accept, note } }
  // The host sees only the change itself: old → new, and what the guest
  // pays or gets back (_booking-changes.js).
  if (req.method === 'GET' && (req.query || {}).bookingChanges === '1') {
    try {
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(200).json({ changes: [] });
      let rows = [];
      try {
        rows = await sql`
          SELECT c.id, c.summary, c.difference, c.created_at, o.id AS order_id, o.listing_id, o.suite_name, COALESCE(gu.name, o.guest_email) AS guest_name
          FROM booking_changes c JOIN orders o ON o.id = c.order_id JOIN listings l ON l.id = o.listing_id LEFT JOIN guests gu ON gu.id = o.guest_id
          WHERE c.status = 'pending' AND c.decided_at IS NULL AND o.status = 'paid' AND l.host_id = ${g.host_id}
          ORDER BY c.created_at`;
      } catch (err) { /* booking_changes not created yet */ }
      if (cohostActor) rows = rows.filter(r => cohostHasListing(cohostActor.ctx, r.listing_id));
      if (cohostActor && !cohostCan(cohostActor.ctx, 'bookings')) rows.forEach(r => { r.guest_name = firstNameOnly(/@/.test(r.guest_name || '') ? '' : r.guest_name); });
      return res.status(200).json({ changes: rows.map(r => ({ id: r.id, orderId: r.order_id, listing: r.suite_name, guestName: r.guest_name,
        summary: r.summary, difference: r.difference, createdAt: r.created_at })) });
    } catch (err) {
      console.error('bookingChanges failed:', err);
      return res.status(500).json({ error: 'Could not load change requests right now.' });
    }
  }
  // ---- The host's side of a problem the guest reported (_stay-disputes.js) ----
  // POST { respondStayDispute: { disputeId, response, evidence: [urls] } }
  if (req.method === 'POST' && req.body && req.body.respondStayDispute) {
    try {
      const b = req.body.respondStayDispute;
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });
      return res.status(200).json(await respondDispute(sql, { disputeId: Number(b.disputeId) || 0, hostId: g.host_id, response: b.response, evidence: b.evidence }));
    } catch (err) {
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not send your reply.' });
    }
  }
  // POST { replyToReview: { reviewId, text } } → the host's one public reply to
  // a guest's review of their home (owner, 16 Dec 2026; Reviews Policy).
  if (req.method === 'POST' && req.body && req.body.replyToReview) {
    try {
      const b = req.body.replyToReview;
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });
      const text = String(b.text || '').replace(/\s+/g, ' ').trim();
      if (text.length < 2) return res.status(400).json({ error: 'Please write your reply.' });
      if (text.length > 1000) return res.status(400).json({ error: 'A reply can be at most 1,000 characters.' });
      // No contact details in a public reply, as in Messages (_redact.js).
      let clean = text;
      try { const out = require('./_redact').redactContactInfo(text); clean = String(typeof out === 'string' ? out : (out && out.displayText) || text); } catch (e) { clean = text; }
      const r = await sql`UPDATE listing_reviews r SET host_reply = ${clean}, host_reply_at = now()
                          FROM listings l
                          WHERE r.id = ${Number(b.reviewId) || 0} AND l.id = r.listing_id AND l.host_id = ${g.host_id}
                            AND r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL AND r.host_reply IS NULL
                          RETURNING r.id`;
      if (!r.length) return res.status(409).json({ error: 'This review cannot be replied to (it is not yours, or it already has a reply).' });
      try { await require('./_audit-log').logAudit(sql, { action: 'review_host_reply', success: true, actorType: 'host', actorIdentifier: String(g.host_id), targetType: 'review', targetId: r[0].id, metadata: { length: clean.length } }); } catch (e) { /* best-effort */ }
      return res.status(200).json({ success: true, reply: clean });
    } catch (err) {
      console.error('replyToReview failed:', err);
      return res.status(500).json({ error: 'Could not save your reply right now.' });
    }
  }
  if (req.method === 'POST' && req.body && req.body.respondBookingChange) {
    try {
      const b = req.body.respondBookingChange;
      const g = (await sql`SELECT host_id FROM guests WHERE id = ${guestId}`)[0];
      if (!g || !g.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });
      const out = await respondChange(sql, razorpay, { changeId: Number(b.changeId) || 0, accept: b.accept === true, hostId: g.host_id, accountId,
        note: String(b.note || '').trim().slice(0, 500) });
      return res.status(200).json({ success: true, ...out });
    } catch (err) {
      if (!err.isUserFacing) console.error('respondBookingChange failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Could not answer this change right now.' });
    }
  }

  // ---- Step 1 of a host cancellation: buy the guest's 10% coupon ----
  // POST { buyCouponOrder: { bookingId } } — the amount is worked out here
  // (cancellationCouponAmount); anything the page sends is ignored.
  if (req.method === 'POST' && req.body && req.body.buyCouponOrder) {
    try {
      const bookingId = Number((req.body.buyCouponOrder || {}).bookingId) || 0;
      const loaded = await loadCancellableOrder(bookingId, true);
      if (loaded.error) return res.status(loaded.status).json({ error: loaded.error });
      if (await hostLimitReached(loaded.guest.host_id)) return res.status(403).json({ error: HOST_LIMIT_MESSAGE, limitReached: true });
      if (!loaded.order.guest_id) return res.status(400).json({ error: 'This booking has no guest account to send a coupon to.' });
      const already = (await sql`SELECT id FROM coupons WHERE source_order_id = ${bookingId} AND status = 'reserved' LIMIT 1`)[0];
      if (already) return res.status(200).json({ alreadyPaid: true });
      const amount = await cancellationCouponAmount(loaded.order, bookingId);
      if (!amount) return res.status(400).json({ error: 'No coupon is needed to cancel this booking.' });
      // One coupon payment per booking. A second tab (or a second click)
      // gets the SAME Razorpay order back, and Razorpay accepts only one
      // payment per order — so the coupon can never be paid for twice.
      const reuse = async () => (await sql`SELECT id, amount, razorpay_order_id FROM coupons
                                           WHERE source_order_id = ${bookingId} AND status = 'pending_payment' ORDER BY id DESC LIMIT 1`)[0];
      const reply = (c) => res.status(200).json({ couponId: c.id, amount: Number(c.amount), razorpayOrderId: c.razorpay_order_id, keyId: process.env.RAZORPAY_KEY_ID, currency: 'INR' });
      const pending = await reuse();
      if (pending && Number(pending.amount) === Number(amount) && pending.razorpay_order_id) return reply(pending);
      // The amount has changed since (e.g. the booking was changed): the
      // old unpaid order is retired, and paying it later is refused.
      if (pending) await sql`UPDATE coupons SET status = 'abandoned' WHERE id = ${pending.id} AND status = 'pending_payment'`;
      const razorpayOrder = await razorpay.orders.create({
        amount: amount * 100, currency: 'INR', receipt: `aerva_coupon_${Date.now()}`,
        notes: { type: 'host_cancellation_coupon', hostId: String(loaded.guest.host_id), bookingId: String(bookingId), paidBy: cohostActor ? 'cohost:' + accountId : 'host' }
      });
      let couponRows;
      try {
        couponRows = await sql`
          INSERT INTO coupons (code, guest_id, amount, issuing_host_id, source_order_id, status, razorpay_order_id)
          VALUES (${'PENDING-' + razorpayOrder.id}, ${loaded.order.guest_id}, ${amount}, ${loaded.guest.host_id}, ${bookingId}, 'pending_payment', ${razorpayOrder.id})
          RETURNING id
        `;
      } catch (err) {
        // Two tabs raced past the check above: the unique index from
        // migration_host_listing_fixes.sql lets only one row in. Hand this
        // tab the winner's order.
        if (err && err.code === '23505') { const w = await reuse(); if (w) return reply(w); }
        throw err;
      }
      return res.status(200).json({ couponId: couponRows[0].id, amount, razorpayOrderId: razorpayOrder.id, keyId: process.env.RAZORPAY_KEY_ID, currency: 'INR' });
    } catch (err) {
      console.error('host-listings (buyCouponOrder) error:', err);
      return res.status(500).json({ error: 'Could not start the coupon payment. Please try again.' });
    }
  }

  // ---- Step 2: confirm the coupon payment ----
  // The coupon is created and HELD ('reserved') for the cancellation. Its
  // code is never returned to the host: the guest receives it by email
  // 15 minutes after the booking is cancelled (_coupons.js).
  if (req.method === 'POST' && req.body && req.body.verifyCouponPayment) {
    try {
      const { couponId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body.verifyCouponPayment;
      if (!verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
        return res.status(400).json({ verified: false, error: 'Payment could not be verified.' });
      }
      const guestRows = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      const guest = guestRows[0];
      if (!guest || !guest.host_id) return res.status(403).json({ error: 'You do not have permission to do this.' });
      const coupon = (await sql`SELECT id, status, razorpay_order_id FROM coupons WHERE id = ${Number(couponId) || 0} AND issuing_host_id = ${guest.host_id}`)[0];
      if (!coupon) return res.status(403).json({ error: 'You do not have permission to do this.' });
      if (coupon.razorpay_order_id !== razorpay_order_id) return res.status(400).json({ error: 'This payment does not match the coupon being confirmed.' });
      if (coupon.status === 'reserved' || coupon.status === 'active') return res.status(200).json({ verified: true });
      const code = 'AERVA-' + crypto.randomBytes(5).toString('hex').toUpperCase();
      // Claimed only if no other coupon for this booking is already held
      // (the unique index in migration_host_listing_fixes.sql makes this
      // airtight between two simultaneous confirmations).
      let flipped = [];
      try {
        flipped = await sql`
          UPDATE coupons SET status = 'reserved', code = ${code}, razorpay_payment_id = ${razorpay_payment_id}
          WHERE id = ${coupon.id} AND status = 'pending_payment'
            AND NOT EXISTS (SELECT 1 FROM coupons c2 WHERE c2.source_order_id = coupons.source_order_id AND c2.status = 'reserved' AND c2.id <> coupons.id)
          RETURNING id
        `;
      } catch (err) {
        if (!(err && err.code === '23505')) throw err;
      }
      if (!flipped.length) {
        // This payment is not needed (a retired order, or the coupon was
        // already paid from another tab): give the money straight back.
        let refunded = false;
        try { await require('./_refund-guard').guardRefund(sql, razorpay, razorpay_payment_id, { source: 'coupon', sourceId: Number(coupon.id) }); await razorpay.payments.refund(razorpay_payment_id, { notes: { reason: 'duplicate_host_coupon_payment', couponId: String(coupon.id) } }); refunded = true; }
        catch (err) { console.error('duplicate coupon payment refund failed (needs manual refund):', razorpay_payment_id, err && err.message); }
        await logAudit(sql, { action: 'coupon_payment_duplicate', success: refunded, actorType: cohostActor ? 'cohost' : 'host', actorIdentifier: String(cohostActor ? accountId : guest.host_id),
          targetType: 'coupon', targetId: coupon.id, metadata: { paymentId: razorpay_payment_id, refunded } });
        return res.status(409).json({ verified: false, error: refunded
          ? 'This coupon was already paid for, so this payment has been refunded to you.'
          : 'This coupon was already paid for. We will refund this second payment — raise a request in the Resolution Center (Help → Raise a request) if it has not arrived in 7 days.' });
      }
      try { await sql`UPDATE coupons SET paid_by_guest_id = ${accountId} WHERE id = ${coupon.id}`; } catch (err) { /* column added by migration_coupon_release.sql */ }
      await logAudit(sql, { action: 'coupon_purchased', success: true, actorType: cohostActor ? 'cohost' : 'host', actorIdentifier: String(cohostActor ? accountId : guest.host_id), targetType: 'coupon', targetId: coupon.id,
        metadata: { paidBy: cohostActor ? 'cohost' : 'host' } });
      return res.status(200).json({ verified: true });
    } catch (err) {
      console.error('host-listings (verifyCouponPayment) error:', err);
      return res.status(500).json({ error: 'Could not confirm the coupon payment right now. Please try again.' });
    }
  }

  if (req.method === 'POST') {
    try {
      const guestRows = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
      const guest = guestRows[0];
      if (!guest || !guest.host_id) {
        return res.status(400).json({ error: 'List a property first to create your host account.' });
      }

      const { aadhaarDocumentUrl, bankAccountNumber, bankAccountNumberConfirm, bankIfsc, bankAccountHolderName, bankGstin, panNumber, panName, panDocumentUrl, panFiles, hostName, hostPhone,
              payeeType, payeeFirstName, payeeLastName } = req.body || {};
      // Payout details (host-payouts.html): the person or business paid —
      // the host or someone else. A person is asked for first and last
      // name. The PAN is optional (without it TDS is 5% instead of 0.1%);
      // when one is given, its name must be the payout name, and the bank
      // account is verified against that name either way (_bank-check.js).
      // Messages say WHAT does not match, never how it is worked out.
      if (payeeType === 'person') {
        const last = String(payeeLastName || '').replace(/\s+/g, ' ').trim();
        const first = String(payeeFirstName || '').replace(/\s+/g, ' ').trim();
        if (!first || !last) return res.status(400).json({ error: 'Enter the first and last name exactly as the bank account holds them.' });
        if (typeof panNumber === 'string' && panNumber.trim()) {
          const panU = panNumber.trim().toUpperCase();
          if (panU.charAt(3) !== 'P' || panU.charAt(4) !== last.charAt(0).toUpperCase()) {
            return res.status(400).json({ error: 'The PAN and the name do not match. Check both against the PAN card.' });
          }
        }
      }
      // Uploaded documents: only Aerva's own storage (see isAervaBlobUrl).
      for (const u of [aadhaarDocumentUrl, panDocumentUrl]) {
        if (typeof u === 'string' && u && !isAervaBlobUrl(u)) {
          return res.status(400).json({ error: 'Please upload the document again from this page.' });
        }
      }
      // PAN and bank numbers are only ever stored encrypted: with no key
      // configured, refuse before writing anything rather than store them readable.
      const writesSecret = (typeof panDocumentUrl === 'string' && panDocumentUrl) || (bankAccountNumber && bankIfsc && bankAccountHolderName);
      if (writesSecret && !encryptionReady()) {
        console.error('DATA_ENCRYPTION_KEY missing or invalid — refused to save PAN / bank details.');
        return res.status(503).json({ error: ENCRYPTION_UNAVAILABLE });
      }
      const current = await sql`
        SELECT aadhaar_status, aadhaar_document_url, aadhaar_rejection_reason,
               bank_status, pan_status, pan_document_url, pan_rejection_reason, pan_number,
               bank_account_holder_name, to_jsonb(hosts)->>'pan_name' AS pan_name,
               (bank_account_number IS NOT NULL) AS had_bank
        FROM hosts WHERE id = ${guest.host_id}
      `;
      const host = current[0];
      // WAS THERE ANYTHING HERE BEFORE? Read now, before the rejected-status
      // resets below wipe it. A host adding their FIRST bank account or PAN
      // was emailed "Your payout bank account was changed", with "Did not
      // make this change? Raise a request" underneath — alarming, and
      // untrue, for somebody who had just added it (owner, 14 Nov 2026).
      const hadBank = host.had_bank === true;
      const hadPan = !!host.pan_number;
      // A rejected PAN is not on file: the host submits a new one, and its
      // number and name no longer bind the payout name.
      if (host.pan_status === 'rejected') { host.pan_number = null; host.pan_name = null; }
      // Likewise rejected bank details: their name no longer binds the PAN
      // (the host enters new bank details, checked against the PAN's name).
      if (host.bank_status === 'rejected') host.bank_account_holder_name = null;
      let didSomething = false;
      let bankChanged = false;
      let panChanged = false;
      let panNameTypedShort = null;      // the name as typed, when the PAN card adds a middle name
      let cleanPanName = typeof panName === 'string' ? panName.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
      // Names in letters only (owner, 9 Nov 2026: a PROD test had "Tanish1 Jain").
      {
        const bad = bankCheck.nameCharsProblem(cleanPanName, 'name on the PAN')
          || (bankAccountNumber && typeof bankAccountHolderName === 'string' ? bankCheck.nameCharsProblem(bankAccountHolderName, 'payout name') : null);
        if (bad) return res.status(400).json({ error: bad });
      }

      // ---- Name as printed on the PAN, for a PAN already on file without it ----
      // (PANs entered before this was asked.) Once only; checked against the
      // PAN's 5th letter like a new one.
      if (cleanPanName && !(typeof panDocumentUrl === 'string' && panDocumentUrl) && !(Array.isArray(panFiles) && panFiles.length)) {
        if (host.pan_name) return res.status(400).json({ error: 'The name on your PAN is already on file. If it needs to change, raise a request in the Resolution Center (Help → Raise a request).' });
        if (!host.pan_number) return res.status(400).json({ error: 'Add your PAN first.' });
        if (host.bank_account_holder_name && !bankCheck.sameName(cleanPanName, host.bank_account_holder_name)) {
          return res.status(400).json({ error: `The name on the PAN must be the same as your payout name (${host.bank_account_holder_name}). Check the name, or change the payout details first.` });
        }
        const problem = bankCheck.panNameProblem(decryptField(host.pan_number), cleanPanName);
        if (problem) return res.status(400).json({ error: problem });
        try { await sql`UPDATE hosts SET pan_name = ${cleanPanName} WHERE id = ${guest.host_id} AND pan_name IS NULL`; }
        catch (e) { if (e.code === '42703') return res.status(503).json({ error: 'This is not switched on yet. Please try again later.' }); throw e; }
        await logAudit(sql, { action: 'host_pan_name_added', success: true, actorType: 'host', actorIdentifier: String(guest.host_id), targetType: 'host', targetId: guest.host_id });
        host.pan_name = cleanPanName;
        didSomething = true;
      }

      // ---- PAN: submit once, then locked — unless the admin rejected it ----
      // Two ways in: panFiles (photo/PDF of the card, checked instantly by
      // _pan-verify.js and never stored → verified at once), or
      // panDocumentUrl (the card sent for Aerva to check by hand — the
      // fallback when the instant check could not verify it).
      const instantPan = Array.isArray(panFiles) && panFiles.length > 0;
      if (instantPan || (typeof panDocumentUrl === 'string' && panDocumentUrl.startsWith('https://'))) {
        // Decided by the status, not by a stored document: after review the
        // PAN card image is erased; the number stays (encrypted) for TDS.
        // A rejected PAN is submitted again, with a new card photo.
        if (host.pan_status && host.pan_status !== 'not_submitted' && host.pan_status !== 'rejected') {
          return res.status(400).json({ error: 'Your PAN has already been submitted and can\'t be changed. If you need to update it, raise a request in the Resolution Center (Help → Raise a request).' });
        }
        const cleanPan = typeof panNumber === 'string' ? panNumber.trim().toUpperCase() : '';
        if (!isValidPan(cleanPan)) {
          return res.status(400).json({ error: PAN_ERROR });
        }
        // The name as printed on the PAN: it must go with the PAN (its 5th
        // letter), and the bank account is later checked against it.
        const nameProblem = bankCheck.panNameProblem(cleanPan, cleanPanName);
        if (nameProblem) return res.status(400).json({ error: nameProblem });
        // The PAN's name must be the payout name: the one sent with it, or
        // the one already on file when the PAN comes later (Verification).
        const payoutNameNow = (bankAccountNumber && bankAccountHolderName) ? String(bankAccountHolderName) : host.bank_account_holder_name;
        if (payoutNameNow && !bankCheck.sameName(cleanPanName, payoutNameNow)) {
          return res.status(400).json({ error: `The name on the PAN must be the same as your payout name (${payoutNameNow}). Check the name, or change the payout details first.` });
        }
        if (await bankCheck.panInUseElsewhere(sql, cleanPan, { hostId: guest.host_id, guestId })) {
          return res.status(409).json({ error: 'This PAN is already registered to another Aerva account. If it is yours, raise a request in the Resolution Center (Help → Raise a request).' });
        }
        if (instantPan) {
          try {
            const v = await require('./_pan-verify').checkPanCard(sql, logAudit, guest.host_id, { pan: cleanPan, name: cleanPanName, files: panFiles });
            // Keep the name as printed on the card (with any middle name the host left out).
            if (v && v.name) { if (!bankCheck.sameName(v.name, cleanPanName)) panNameTypedShort = cleanPanName; cleanPanName = v.name; }
          }
          catch (err) {
            if (!err.isUserFacing) throw err;
            return res.status(err.status || 400).json({ error: err.message, canSendForReview: !!err.canSendForReview });
          }
        }
        const newPanStatus = instantPan ? 'verified' : 'pending_review';
        const docUrl = instantPan ? null : panDocumentUrl;
        try {
          await sql`
            UPDATE hosts SET pan_number = ${encryptField(cleanPan)}, pan_name = ${cleanPanName}, pan_document_url = ${docUrl}, pan_status = ${newPanStatus}, pan_rejection_reason = NULL
            WHERE id = ${guest.host_id}
          `;
        } catch (e) {
          if (e.code !== '42703') throw e;      // before migration_bank_check.sql: saved without the name
          await sql`
            UPDATE hosts SET pan_number = ${encryptField(cleanPan)}, pan_document_url = ${docUrl}, pan_status = ${newPanStatus}, pan_rejection_reason = NULL
            WHERE id = ${guest.host_id}
          `;
        }
        if (instantPan) {
          await logAudit(sql, { action: 'host_pan_verified', success: true, actorType: 'system', actorIdentifier: 'pan-check',
            targetType: 'host', targetId: guest.host_id, metadata: { method: 'instant' } });
          await bankCheck.tellAdminDecision(sql, guest.host_id, 'pan', true, null);
        }
        host.pan_name = cleanPanName;
        host.pan_number = encryptField(cleanPan);      // the bank details below are checked against this PAN
        host.pan_status = newPanStatus;               // and the bank save below must not put back the old status
        // A bank account already on file is checked again against the new PAN,
        // with payouts on hold meanwhile (see below).
        if (host.bank_status && host.bank_status !== 'not_submitted') panChanged = true;
        await logAudit(sql, {
          action: 'host_pan_submitted', success: true, actorType: 'host', actorIdentifier: String(guest.host_id),
          targetType: 'host', targetId: guest.host_id
        });
        didSomething = true;
      }

      // ---- Aadhaar: submit once, then permanently locked (same policy
      // as PAN above — no more resubmitting after a rejection either) ----
      if (typeof aadhaarDocumentUrl === 'string' && aadhaarDocumentUrl.startsWith('https://')) {
        // ID documents are no longer uploaded or stored: the instant check
        // (Account Settings → Verification, _id-verify.js) replaces this.
        if (!process.env.ALLOW_ID_DOCUMENT_UPLOAD) {
          return res.status(400).json({ error: 'Verify your ID in Account Settings → Verification instead. It takes under a minute and your ID is not stored.' });
        }
        if (host.aadhaar_status && host.aadhaar_status !== 'not_submitted') {
          return res.status(400).json({ error: 'Your Aadhaar has already been submitted and can\'t be changed. If you need to update it, raise a request in the Resolution Center (Help → Raise a request).' });
        }
        await sql`
          UPDATE hosts SET aadhaar_document_url = ${aadhaarDocumentUrl}, aadhaar_status = 'pending_review', aadhaar_rejection_reason = NULL
          WHERE id = ${guest.host_id}
        `;
        await logAudit(sql, {
          action: 'host_aadhaar_submitted', success: true, actorType: 'host', actorIdentifier: String(guest.host_id),
          targetType: 'host', targetId: guest.host_id
        });
        didSomething = true;
      }

      // ---- Bank: can always be changed, but doing so re-triggers a
      // full identity re-check, not just the bank details themselves ----
      const hasBankInfo = bankAccountNumber && bankIfsc && bankAccountHolderName;
      if (hasBankInfo) {
        const cleanAccountNumber = String(bankAccountNumber).replace(/\s/g, '');
        const cleanIfsc = String(bankIfsc).trim().toUpperCase();
        // Indian bank account numbers are 9 to 18 digits (same rule as a
        // co-host's, above). Typed twice on the form; both must match.
        if (bankAccountNumberConfirm != null && String(bankAccountNumberConfirm).replace(/\s/g, '') !== cleanAccountNumber) {
          return res.status(400).json({ error: 'The two account numbers do not match. Type them again.' });
        }
        if (!/^\d{9,18}$/.test(cleanAccountNumber)) {
          return res.status(400).json({ error: 'Bank account numbers are 9 to 18 digits.' });
        }
        if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(cleanIfsc)) {
          return res.status(400).json({ error: 'Please enter a valid IFSC code.' });
        }
        // A code that does not exist is refused; if the directory cannot
        // be reached, the bank check (penny drop) still catches it.
        const knownIfsc = await bankCheck.lookupIfsc(cleanIfsc);
        if (knownIfsc && knownIfsc.found === false) return res.status(400).json({ error: bankCheck.IFSC_NOT_FOUND });
        // Payouts go only to the PAN holder: an account typed in a clearly
        // different name is refused here, before any bank check.
        let typedHolder = String(bankAccountHolderName).trim().slice(0, 100);
        // Same save as an instant PAN check that found a middle name on the
        // card: the account holder typed the same way becomes the full name.
        if (panNameTypedShort && host.pan_name && bankCheck.sameName(panNameTypedShort, typedHolder)) typedHolder = host.pan_name;
        const plainPan = host.pan_number ? decryptField(host.pan_number) : null;
        const companyProblem = bankCheck.companyPanProblem(plainPan, typedHolder);
        if (companyProblem) return res.status(400).json({ error: companyProblem });
        // An account in a business (trade) name on a personal PAN: only with
        // that business's GSTIN, registered under the host's own PAN.
        const gstinGiven = typeof bankGstin === 'string' && bankGstin.trim() ? bankGstin.replace(/\s+/g, '').toUpperCase() : null;
        const tradeAccount = bankCheck.accountKind(typedHolder) === 'trade' && bankCheck.PERSONAL_PAN.has(bankCheck.panLetter(plainPan));
        if (tradeAccount || gstinGiven) {
          const gp = bankCheck.tradeGstinProblem(plainPan, gstinGiven);
          if (gp) return res.status(400).json({ error: gp });
        }
        // The payout name, the PAN and the bank account must be the same
        // person: the name typed for the account must BE the name on the PAN
        // (not merely close to it). The bank's own name for the account is
        // then checked against it by the ₹1 check (_bank-check.js).
        // (A sole proprietor's account in its trading name is the exception,
        // allowed above only with that business's GSTIN under this PAN.)
        if (host.pan_name && !tradeAccount && !bankCheck.sameName(host.pan_name, typedHolder)) {
          return res.status(400).json({ error: `The payout name must be the same as the name on your PAN (${host.pan_name}), and the bank account must be held in that name, alone or jointly.` });
        }
        // Only reset PAN/Aadhaar back to pending_review if they'd
        // actually been submitted before — nothing to "re-check" for a
        // PAN/Aadhaar that was never on file in the first place.
        // The recheck of a new account is the bank check against the name on
        // the PAN (_bank-check.js). PAN and Aadhaar keep their status: their
        // documents are erased once reviewed, so there would be nothing to look at again.
        const aadhaarSubmitted = false, panSubmitted = false;
        const reAadhaarStatus = host.aadhaar_status, rePanStatus = host.pan_status;
        const reAadhaarReason = host.aadhaar_rejection_reason, rePanReason = host.pan_rejection_reason;
        await sql`
          UPDATE hosts SET
            bank_account_number = ${encryptField(cleanAccountNumber)}, bank_ifsc = ${cleanIfsc},
            bank_account_holder_name = ${typedHolder},
            bank_status = 'pending_review', bank_rejection_reason = NULL,
            aadhaar_status = ${reAadhaarStatus}, aadhaar_rejection_reason = ${reAadhaarReason},
            pan_status = ${rePanStatus}, pan_rejection_reason = ${rePanReason}
          WHERE id = ${guest.host_id}
        `;
        // A new account starts clean: the old RazorpayX payee is dropped (no
        // payout can go to the old account), and the 48-hour hold starts.
        try {
          await sql`UPDATE hosts SET razorpayx_fund_account_id = NULL, bank_changed_at = now(), bank_check_id = NULL, bank_check_status = NULL,
                                     bank_registered_name = NULL, bank_name_match = NULL, bank_checked_at = NULL
                    WHERE id = ${guest.host_id}`;
        } catch (e) {
          if (e.code !== '42703') throw e;
          await sql`UPDATE hosts SET razorpayx_fund_account_id = NULL WHERE id = ${guest.host_id}`;
        }
        // The GSTIN goes with this account only (encrypted: it contains the PAN).
        try {
          const gstinNow = typeof bankGstin === 'string' && bankGstin.trim() ? encryptField(bankGstin.replace(/\s+/g, '').toUpperCase()) : null;
          await sql`UPDATE hosts SET bank_gstin = ${gstinNow} WHERE id = ${guest.host_id}`;
        } catch (e) { if (e.code !== '42703') throw e; }
        await logAudit(sql, {
          action: 'host_bank_details_submitted', success: true, actorType: 'host', actorIdentifier: String(guest.host_id),
          targetType: 'host', targetId: guest.host_id,
          metadata: { retriggeredAadhaar: aadhaarSubmitted, retriggeredPan: panSubmitted }
        });
        bankChanged = true;
        didSomething = true;
      }

      // ---- What guests call you (owner, 22 Nov 2026) ----
      // The toggle and the alias travel together, because turning the
      // toggle off while an alias is still stored would leave the setting
      // saying one thing and the listings showing another. The real name
      // is never touched here: Aerva, payouts, PAN and the agreement all
      // go on using it (_host-name.js).
      if (req.body && req.body.hostAlias && typeof req.body.hostAlias === 'object') {
        const a = req.body.hostAlias;
        const useAlias = a.useAlias !== false;
        const alias = typeof a.alias === 'string' ? a.alias.trim().slice(0, 60) : '';
        try {
          await sql`UPDATE hosts SET alias = ${alias || null}, use_alias = ${useAlias} WHERE id = ${guest.host_id}`;
          await logAudit(sql, {
            action: 'host_alias_updated', success: true, actorType: 'host', actorIdentifier: String(guest.host_id),
            targetType: 'host', targetId: guest.host_id, metadata: { useAlias, hasAlias: !!alias }
          });
          didSomething = true;
        } catch (err) {
          if (/column .*(alias|use_alias).* does not exist/i.test(String(err && err.message))) {
            return res.status(503).json({ error: 'This setting is not switched on yet. Please try again shortly.' });
          }
          throw err;
        }
      }

      // ---- Personal details: name/phone, not identity-sensitive ----
      if (typeof hostName === 'string' || typeof hostPhone === 'string') {
        const safeName = typeof hostName === 'string' ? hostName.trim().slice(0, 100) : undefined;
        const safePhone = typeof hostPhone === 'string' ? hostPhone.trim().slice(0, 20) : undefined;
        if (safeName || safePhone) {
          await sql`
            UPDATE hosts SET
              name = COALESCE(${safeName ?? null}, name),
              phone = COALESCE(${safePhone ?? null}, phone),
              -- a different number must be verified again
              phone_verified = CASE WHEN ${safePhone ?? null}::text IS NOT NULL AND ${safePhone ?? null}::text IS DISTINCT FROM phone THEN FALSE ELSE phone_verified END
            WHERE id = ${guest.host_id}
          `;
          await logAudit(sql, {
            action: 'host_profile_updated', success: true, actorType: 'host', actorIdentifier: String(guest.host_id),
            targetType: 'host', targetId: guest.host_id
          });
          didSomething = true;
        }
      }

      if (!didSomething) {
        return res.status(400).json({ error: 'Nothing to submit.' });
      }

      // The new bank account: the owner is emailed and the penny drop starts
      // (_bank-check.js). Never fails the save.
      let bank = null;
      if (bankChanged) bank = await bankCheck.payoutDetailsChanged(sql, 'host', guest.host_id, 'bank', { first: !hadBank });
      else if (panChanged) {
        // A new PAN with a bank account on file: the account is checked again
        // against the new name, payouts on hold until then (48 hours at least).
        try {
          await sql`UPDATE hosts SET bank_status = CASE WHEN bank_status = 'verified' THEN 'pending_review' ELSE bank_status END,
                                     razorpayx_fund_account_id = NULL, bank_changed_at = now(), bank_check_id = NULL, bank_check_status = NULL,
                                     bank_registered_name = NULL, bank_name_match = NULL, bank_checked_at = NULL
                    WHERE id = ${guest.host_id}`;
        } catch (e) { if (e.code !== '42703') throw e; await sql`UPDATE hosts SET razorpayx_fund_account_id = NULL WHERE id = ${guest.host_id}`; }
        bank = await bankCheck.payoutDetailsChanged(sql, 'host', guest.host_id, 'pan', { first: !hadPan });
      }
      return res.status(200).json({ success: true, bankCheck: bank ? bank.status : undefined });
    } catch (err) {
      console.error('host-listings (POST verification) error:', err);
      return res.status(500).json({ error: 'Could not save your verification info right now. Please try again.' });
    }
  }

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const guestRows = await sql`SELECT host_id FROM guests WHERE id = ${guestId}`;
    const guest = guestRows[0];
    if (!guest) return res.status(401).json({ error: 'Please log in again.' });

    // Never hosted anything yet — an empty dashboard, not an error.
    if (!guest.host_id) {
      return res.status(200).json({ listings: [], bookings: [], verification: null, complianceNotices: [] });
    }

    const listings = await sql`
      SELECT id, property_name, city, area, property_type, bedrooms, max_guests, nightly_rate, status,
             rejection_reason, admin_status_reason,
             description, amenities, services, host_name, host_phone,
             discount_type, discount_value, discount_min_nights, discount_description,
             latitude, longitude, formatted_address, pincode,
             exterior_photo_urls, interior_photo_urls, cover_photo_url, created_at,
             pending_room_photos, to_jsonb(listings)->'draft_room_photos' AS draft_room_photos, check_in_time, check_out_time,
             (to_jsonb(listings)->>'included_guests')::int AS included_guests, (to_jsonb(listings)->>'extra_guest_fee')::int AS extra_guest_fee,
             listing_type, hosting_listing_id, experience_category, experience_price_unit,
             experience_duration_hours, experience_duration_days, experience_type, experience_arranges_travel,
             experience_travel_details, experience_meeting_point_type,
             experience_meeting_point_details, experience_start_time, experience_refund_policy,
             experience_meeting_point_lat, experience_meeting_point_lng, experience_meeting_point_address,
             experience_instructions, experience_special_instructions,
             experience_available_from, experience_available_until,
             -- read by "Clone listing" (aerva.js) to copy the pet policy and deposit
             pet_friendly, max_pets_allowed, allowed_pet_types, pet_fee, security_deposit,
             -- the refund policy when a guest cancels: resuming a draft or
             -- cloning keeps the host's choice (owner, 12 Nov 2026)
             to_jsonb(listings)->>'cancellation_policy' AS cancellation_policy,
             -- "Offer free cancellation to guests": resuming a draft or cloning keeps it
             COALESCE((to_jsonb(listings)->>'free_cancel_offered')::boolean, false) AS free_cancel_offered,
             (to_jsonb(listings)->>'free_cancel_fee')::int AS free_cancel_fee,
             -- resuming a draft keeps these (_listing-special.js); read this
             -- way so the dashboard loads before the migration
             COALESCE(to_jsonb(listings)->'special_highlights', '[]'::jsonb) AS special_highlights,
             to_jsonb(listings)->>'special_story' AS special_story,
             COALESCE(to_jsonb(listings)->'host_recommendations', '[]'::jsonb) AS host_recommendations,
             COALESCE(to_jsonb(listings)->'suggested_experience_ids', '[]'::jsonb) AS suggested_experience_ids
      FROM listings
      WHERE host_id = ${guest.host_id}
        -- a removed listing is gone for good from the host's own list
        AND status IS DISTINCT FROM 'removed'
      ORDER BY created_at DESC
    `;
    // Generate a fresh "manage price" link for each listing on the spot —
    // the host doesn't have to dig up the one-time email from approval time.
    const listingsWithLinks = listings.map(l => ({
      ...l,
      manageLink: `${SITE_BASE}/manage-listing.html?token=${createToken(l.id, 'manage-pricing', TWO_YEARS_MS)}`
    }));

    // "Aerva Host" status — awarded the moment a host has at least one
    // approved listing. Computed here rather than stored anywhere, so it's
    // always accurate the instant a listing's status flips to 'approved'
    // (see approve-listing.js), with nothing to keep in sync.
    const hostBadge = listings.some(l => l.status === 'approved') ? 'Aerva Host' : null;

    // Bookings/earnings for this host's listings — deliberately selects
    // only host-relevant columns. `total` and `guest_service_fee` are
    // NEVER included here on purpose: total includes the guest's own
    // service fee, which is Aerva's guest-side revenue and none of the
    // host's business, exactly as guests never see the host's commission.
    // subtotal + gst here already reflects what the guest paid for the
    // stay itself, before that split — payout_amount is what actually
    // lands with the host after commission.
    // ?bookingsPeriod=YYYY or YYYY-MM asks for exactly that calendar
    // period instead of the most recent handful.
    //
    // Without it, the earnings page could contradict its own charts. The
    // charts aggregate EVERY order across a two-year window, while this
    // list was capped at the hundred newest — so a host with more than a
    // hundred bookings could click a month on the chart, see it report
    // thirteen bookings, and be told "Nothing booked in MAY 2026" by the
    // table directly underneath it. The month is fetched on demand now,
    // so the two can never disagree.
    //
    // Bucketed with the same expression the analytics query uses
    // (date_trunc on created_at), or the boundaries of a month would be
    // drawn in two different places.
    const rawPeriod = typeof req.query.bookingsPeriod === 'string' ? req.query.bookingsPeriod.trim() : '';
    const bookingsPeriod = /^\d{4}(-(0[1-9]|1[0-2]))?$/.test(rawPeriod) ? rawPeriod : null;
    const BOOKINGS_RECENT_LIMIT = 100;   // the default view: the newest few
    const BOOKINGS_PERIOD_LIMIT = 600;   // one named month or year, in full
    const bookingsLimit = bookingsPeriod ? BOOKINGS_PERIOD_LIMIT : BOOKINGS_RECENT_LIMIT;
    const bookings = await sql`
      SELECT o.id, o.suite_name, o.listing_id, o.arrival, o.departure, o.nights, o.guests,
             o.subtotal, o.discount_amount, o.gst,
             o.commission_rate, o.commission_amount,
             -- What the host is paid: after GST on Aerva's commission (_rates.js).
             (o.payout_amount - round(o.commission_amount * COALESCE((to_jsonb(o)->>'commission_gst_rate')::numeric, 0) / 100, 2))::float AS payout_amount,
             -- GST on Aerva's commission (_rates.js), taken from the payout.
             round(o.commission_amount * COALESCE((to_jsonb(o)->>'commission_gst_rate')::numeric, 0) / 100, 2)::float AS commission_gst,
             COALESCE((to_jsonb(o)->>'commission_gst_rate')::numeric, 0)::float AS commission_gst_rate,
             -- The free cancellation add-on the guest bought (_pricing.js):
             -- inside commission_amount / payout_amount; shown on its own.
             COALESCE((to_jsonb(o)->>'free_cancel_fee')::int, 0) AS free_cancel_fee,
             COALESCE((to_jsonb(o)->>'free_cancel_gst')::int, 0) AS free_cancel_gst,
             COALESCE((to_jsonb(o)->>'free_cancel_commission')::int, 0) AS free_cancel_commission,
             o.deposit_amount, o.deposit_status, o.deposit_release_at,
             -- the host may still raise a concern (same rule as raiseDispute)
             COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}) AS deposit_tz, to_jsonb(l)->>'check_out_time' AS deposit_check_out_time,
             o.dispute_reason, o.dispute_raised_at, o.deposit_resolution_amount,
             o.cancellation_reason, o.cancelled_at,
             o.status, o.created_at, o.pet_types, o.service_animal_types, o.young_litter_count,
             -- not revenue: only so the page knows what unit a refund
             -- amount is in before it prints a ₹ in front of it
             o.charge_currency,
             o.guest_email, g.name AS guest_name, COALESCE(o.order_type, 'stay') AS order_type,
             -- for can_cancel (the host's 48-hour limit, on the property's clock)
             l.timezone AS listing_timezone, l.check_in_time AS listing_check_in_time,
             -- set only when a GUEST cancellation was settled (_cancellations.js)
             (to_jsonb(o)->>'refund_percent')::numeric AS refund_percent
      FROM orders o
      JOIN listings l ON o.listing_id = l.id
      LEFT JOIN guests g ON g.id = o.guest_id
      WHERE l.host_id = ${guest.host_id}
        AND (${bookingsPeriod}::text IS NULL
             OR to_char(date_trunc('month', o.created_at), 'YYYY-MM') LIKE ${bookingsPeriod}::text || '%')
      ORDER BY o.created_at DESC
      LIMIT ${bookingsLimit}
    `;
    // A gift: the guest staying, marked "Gift — booked by …" (_gifts.js).
    await require('./_gifts').decorateHostRows(sql, bookings, { phoneKey: '__none' });
    // Has Aerva checked the ID of the person arriving? One line on every
    // booking, not only a gift (owner, 12 Nov 2026).
    await require('./_guest-verify').idLineForHost(sql, bookings);
    // The host may still report damage (same rule as raiseDispute): until
    // 24 hours after check-out, on the listing's own clock.
    bookings.forEach(b => {
      const rel = b.deposit_release_at ? require('./_booking-rules').dateStr(b.deposit_release_at) : null;
      const end = rel ? require('./_booking-rules').depositWindowEndMs(rel, b.deposit_tz, b.deposit_check_out_time) : NaN;
      b.deposit_window_open = end > Date.now();
      b.deposit_window_ends_at = end > 0 ? new Date(end).toISOString() : null;
      delete b.deposit_tz; delete b.deposit_check_out_time;
    });
    // How a guest is refunded (Aerva credit, card, wallet) is the guest's own
    // detail (owner, 16 Dec 2026), so older cancellation notes that said so
    // are shortened for the host.
    bookings.forEach(b => { if (b.cancellation_reason) b.cancellation_reason = require('./_cancellations').hostSafeReason(b.cancellation_reason); });
    // Each booking's co-host shares, so the host sees what is theirs after
    // co-hosts. Separate and fail-safe: before migration_cohost_commission.sql
    // has run there is no shares table, and bookings must still load.
    try {
      const ids = bookings.map(b => b.id);
      if (ids.length) {
        const sh = await sql`SELECT order_id, COALESCE(SUM(amount), 0)::int AS amt FROM order_cohost_shares WHERE order_id = ANY(${ids}) GROUP BY order_id`;
        const byOrder = {};
        sh.forEach(r => { byOrder[r.order_id] = Number(r.amt) || 0; });
        bookings.forEach(b => { b.cohost_share = byOrder[b.id] || 0; });
      }
    } catch (err) {
      console.error('co-host shares unavailable (non-fatal):', err.message);
    }

    // What a cancellation actually did, for the earnings page's
    // "Cancelled & refunded" view. Needed because cancelling does NOT
    // zero payout_amount — it cancels the payout row instead — so that
    // column still holds what the host WOULD have earned. Showing it as
    // a payout on a cancelled booking would be a lie; these three facts
    // are what makes the row honest:
    //
    //   refund_status  — did the guest's money actually go back? A
    //                    'failed' refund is a problem the host should
    //                    see, not something buried in an admin screen.
    //   coupon_cost    — when the HOST cancels, the guest gets a coupon
    //                    the host pays for. That is the real cost.
    //   cancelled_by   — 'guest' when a cancellation request was
    //                    accepted, otherwise the host's own doing.
    //
    // Separate and fail-safe, like the co-host block above: on a
    // deployment where any of these tables is missing the bookings list
    // must still load, just without the extra detail.
    try {
      const ids = bookings.map(b => b.id);
      const cancelledIds = bookings.filter(b => b.status === 'cancelled' || b.status === 'refunded').map(b => b.id);
      if (ids.length) {
        // A booking can have several refunds (the stay and the deposit).
        // 'failed' is reported ahead of everything else, then 'pending',
        // because those are the two a host may need to chase.
        const RANK = { failed: 3, creating: 2, new: 2, pending: 1, processed: 0 };
        const byOrder = {};
        try {
          const rf = await sql`SELECT order_id, kind, amount, status FROM refunds WHERE order_id = ANY(${ids})`;
          rf.forEach(r => {
            const o = byOrder[r.order_id] || (byOrder[r.order_id] = { amount: 0, status: 'processed' });
            // Stored in the charge currency's subunit (paise for INR).
            if (r.status !== 'failed') o.amount += Number(r.amount) || 0;
            if ((RANK[r.status] || 0) > (RANK[o.status] || 0)) o.status = r.status;
          });
        } catch (e) { console.error('refund detail unavailable (non-fatal):', e.message); }

        const couponByOrder = {};
        if (cancelledIds.length) {
          try {
            // Only coupons the host actually paid for or owes: paid up front
            // (razorpay_payment_id) or charged to the next payout (release_at).
            // Not an unpaid attempt ('pending_payment' / 'abandoned'), and
            // not the guest's own coupon value handed back on a cancellation
            // (returnCouponValue — neither column set).
            const cp = await sql`SELECT source_order_id, COALESCE(SUM(amount), 0)::int AS amt
                                 FROM coupons
                                 WHERE source_order_id = ANY(${cancelledIds}) AND issuing_host_id = ${guest.host_id}
                                   AND status NOT IN ('pending_payment', 'abandoned')
                                   AND (razorpay_payment_id IS NOT NULL OR release_at IS NOT NULL)
                                 GROUP BY source_order_id`;
            cp.forEach(r => { couponByOrder[r.source_order_id] = Number(r.amt) || 0; });
          } catch (e) { console.error('coupon cost unavailable (non-fatal):', e.message); }
        }

        const guestAsked = new Set();
        if (cancelledIds.length) {
          try {
            const cr = await sql`SELECT DISTINCT order_id FROM cancellation_requests
                                 WHERE order_id = ANY(${cancelledIds}) AND status = 'accepted'`;
            cr.forEach(r => guestAsked.add(Number(r.order_id)));
          } catch (e) { console.error('cancellation requests unavailable (non-fatal):', e.message); }
        }

        bookings.forEach(b => {
          const r = byOrder[b.id];
          b.refund_amount_subunit = r ? r.amount : 0;
          b.refund_status = r ? r.status : null;
          b.coupon_cost = couponByOrder[b.id] || 0;
          // A guest cancellation always records refund_percent — including
          // one settled at 0% (declined, or no answer) — so that, not only an
          // 'accepted' request, is what makes it the guest's.
          const byGuest = b.refund_percent != null || guestAsked.has(Number(b.id));
          b.cancelled_by = (b.status === 'cancelled' || b.status === 'refunded')
            ? (byGuest ? 'guest' : 'host')
            : null;
          b.not_earned = notEarnedFor(b, byGuest);
        });
      }
    } catch (err) {
      console.error('cancellation detail unavailable (non-fatal):', err.message);
    }


    // Whether the host may still cancel each booking — the SAME rule the
    // cancel action enforces (48 hours before the check-in moment on the
    // property's clock), so the page never offers a button that fails.
    bookings.forEach(b => {
      const h = hoursUntilCheckInTime(b.arrival, b.listing_timezone, b.listing_check_in_time);
      b.can_cancel = b.status === 'paid' && h >= CANCELLATION_CUTOFF_HOURS;
      delete b.listing_timezone; delete b.listing_check_in_time;
    });

    // Where each booking's payout stands (payoutStatusFor): due the day
    // after check-in until the payout row says it was sent. Fail-safe:
    // without the payouts table every confirmed booking reads as due.
    try {
      const ids = bookings.map(b => b.id);
      const due = await loadPayoutDue(sql, ids);
      const firstStayDays = await firstStayPayoutDays(sql, ids);
      firstStayDays.forEach((d, id) => { const x = due.get(id); if (x) x.dueOn = d; });
      let rows = new Map();
      try { rows = await loadPayoutRows(sql, ids, { hostId: guest.host_id }); }
      catch (e) { console.error('payout rows unavailable (non-fatal):', e.message); }
      // Before a payout row exists, the TDS rate this host's PAN standing
      // gets (0.1% with a PAN, 5% without or inoperative) — an estimate.
      let tdsRate = null;
      try {
        const tds = require('./_tds');
        const h = (await sql`SELECT pan_number, pan_status, to_jsonb(hosts)->>'pan_inoperative' AS inop FROM hosts WHERE id = ${guest.host_id || 0}`)[0];
        if (h) tdsRate = tds.panStanding({ pan: h.pan_number ? decryptField(h.pan_number) : null, present: !!h.pan_number, status: h.pan_status, inoperative: h.inop === 'true' }).furnished ? tds.RATE_WITH_PAN() : tds.RATE_WITHOUT_PAN();
      } catch (e) { console.error('TDS estimate unavailable (non-fatal):', e.message); }
      bookings.forEach(b => {
        const d = due.get(Number(b.id)) || {};
        b.payout_day = d.dueOn || null;
        b.payout_held = !!d.held;
        Object.assign(b, payoutStatusFor(b, rows.get(Number(b.id))));
        if (b.payout_net === undefined && tdsRate != null && b.status === 'paid') b.payout_tds_rate_estimate = tdsRate;
        if (b.payout_status === 'due' && firstStayDays.has(Number(b.id))) b.payout_after_checkout = true;
        if (b.payout_status === 'due' && firstStayDays.waiting && firstStayDays.waiting.has(Number(b.id))) { b.payout_status = 'on_hold'; b.payout_due_on = null; b.payout_hold_checkin = true; }
      });
      // A payout past its day and not yet sent: say why it is waiting, so a
      // host never just sees a date that has gone by.
      let bankOk = null;
      try { const h = (await sql`SELECT bank_status FROM hosts WHERE id = ${guest.host_id}`)[0]; bankOk = !!h && h.bank_status === 'verified'; } catch (e) { bankOk = null; }
      const todayIn = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
      const autoOn = require('./_payouts').razorpayxReady();
      bookings.forEach(b => {
        const dueYmd = b.payout_due_on instanceof Date ? b.payout_due_on.toISOString().slice(0, 10) : String(b.payout_due_on || '').slice(0, 10);
        if (b.payout_status !== 'due' || !/^\d{4}-\d{2}-\d{2}$/.test(dueYmd) || dueYmd >= todayIn) return;
        b.payout_overdue = true;
        b.payout_waiting = bankOk === false ? 'bank' : autoOn ? 'sending' : 'manual';
      });
    } catch (err) {
      console.error('payout status unavailable (non-fatal):', err.message);
    }

    // Identity & address proof: an ID verified on the account (as a guest,
    // before hosting, or here) counts for hosting too (_id-verify.js).
    try {
      const idv = await idVerify.readVerification(sql, guestId);
      if (idv && idVerify.provesHostAddress(idv)) {
        await sql`UPDATE hosts SET aadhaar_status = 'verified', aadhaar_rejection_reason = NULL
                  WHERE id = ${guest.host_id} AND aadhaar_status IS DISTINCT FROM 'verified'`;
      }
    } catch (e) { console.error('ID carry-over skipped:', e.message); }

    // Verification status for the checklist. Bank account number is
    // masked to its last 4 digits — even the host's own dashboard never
    // re-displays the full number once submitted, so there's one fewer
    // place it exists in full anywhere in the UI.
    const hostRows = await sql`
      SELECT name, phone, aadhaar_status, aadhaar_rejection_reason, aadhaar_document_url,
             bank_status, bank_rejection_reason, bank_account_number, bank_account_holder_name, bank_ifsc,
             pan_status, pan_rejection_reason, pan_document_url, pan_number, to_jsonb(hosts) AS j
      FROM hosts WHERE id = ${guest.host_id}
    `;
    let h = hostRows[0];
    // A bank check still running: ask RazorpayX now, so the page shows the
    // result without waiting for the 5-minute job.
    if (h && h.j && h.j.bank_check_status === 'checking') {
      try {
        await bankCheck.pollChecks(sql, { deadlineMs: 2500, only: { kind: 'host', key: guest.host_id } });
        h = (await sql`SELECT name, phone, aadhaar_status, aadhaar_rejection_reason, aadhaar_document_url,
                              bank_status, bank_rejection_reason, bank_account_number, bank_account_holder_name, bank_ifsc,
                              pan_status, pan_rejection_reason, pan_document_url, pan_number, to_jsonb(hosts) AS j
                       FROM hosts WHERE id = ${guest.host_id}`)[0];
      } catch (e) { console.error('bank check poll failed:', e.message); }
    }
    // Separate and fail-safe: before migration_agreements.sql runs, this
    // column does not exist, and My Collection must still load.
    let hostAgreementVersion = null;
    try {
      const a = await sql`SELECT host_agreement_version FROM hosts WHERE id = ${guest.host_id}`;
      hostAgreementVersion = a[0] ? a[0].host_agreement_version : null;
    } catch (err) { console.error('host agreement status unavailable:', err.message); }
    const verification = h ? {
      hostName: h.name,
      // What guests are shown. Missing columns read as "alias on", which
      // is the same answer the listings give before the update runs.
      alias: (h.j && h.j.alias) || null,
      useAlias: !(h.j && h.j.use_alias === false),
      hostPhone: h.phone,
      phoneVerified: !!(h.j && h.j.phone_verified),
      aadhaarStatus: h.aadhaar_status,
      aadhaarRejectionReason: h.aadhaar_rejection_reason,
      aadhaarSubmitted: !!h.aadhaar_status && h.aadhaar_status !== 'not_submitted',
      bankStatus: h.bank_status,
      bankRejectionReason: h.bank_rejection_reason,
      bankAccountNumberMasked: maskAccount(h.bank_account_number),
      bankAccountHolderName: h.bank_account_holder_name,
      bankIfsc: h.bank_ifsc,
      panStatus: h.pan_status,
      panRejectionReason: h.pan_rejection_reason,
      panSubmitted: !!h.pan_status && h.pan_status !== 'not_submitted' && h.pan_status !== 'rejected',
      // PAN is shown, unlike the bank account number — it's not a
      // payment credential the way an account number is, and a host
      // benefits from being able to confirm exactly what's on file.
      // Kept (encrypted) for TDS; shown to the host masked.
      panNumberMasked: maskPan(h.pan_number),
      // The name as printed on the PAN, and the bank check (_bank-check.js).
      panName: (h.j && h.j.pan_name) || null,
      bankCheck: h.j && h.j.bank_check_status ? {
        // Only the outcome: how an account is verified, and what the bank
        // holds it as, stay with Aerva's team (Admin).
        status: h.j.bank_check_status, message: bankCheck.describeCheck(h.j, h.bank_status)
      } : null,
      // What the host must do, or is waiting for (also in the header bell).
      payoutItems: bankCheck.payoutItems({ pan_status: h.pan_status, pan_rejection_reason: h.pan_rejection_reason, pan_number: h.pan_number,
        bank_status: h.bank_status, bank_rejection_reason: h.bank_rejection_reason, bank_account_number: h.bank_account_number,
        pan_name: h.j && h.j.pan_name, bank_changed_at: h.j && h.j.bank_changed_at, bank_checked_at: h.j && h.j.bank_checked_at }, { who: 'host' }),
      bankPayoutsFrom: h.j && h.j.bank_changed_at && bankCheck.inChangeHold(h.j.bank_changed_at)
        ? new Date(new Date(h.j.bank_changed_at).getTime() + bankCheck.HOLD_HOURS_AFTER_CHANGE * 3600e3).toISOString() : null,
      hostAgreementAccepted: hostAgreementVersion === HOST_AGREEMENT_VERSION,
      hostAgreementVersion: HOST_AGREEMENT_VERSION
    } : null;

    // ---- Today ----
    // What is actually happening at this host's properties today: who
    // arrives, who leaves, and who is staying on. Queried separately
    // rather than filtered out of `bookings` above, which is capped at
    // the 100 most recent and would quietly miss today's arrival for a
    // busy host.
    //
    // "Today" is the PROPERTY's today. Each listing carries its own
    // timezone (see _timezones.js), so a stay in Dubai turns over on
    // Dubai's calendar and one in Pune on India's — not on the database's
    // UTC clock, which before this showed yesterday to any Indian host
    // looking before 05:30.
    let today = { arrivals: [], departures: [], staying: [], experiences: [] };
    try {
      const rows = await sql`
        SELECT o.id, o.suite_name, o.listing_id, o.arrival, o.departure, o.guests, o.nights,
               (o.payout_amount - round(o.commission_amount * COALESCE((to_jsonb(o)->>'commission_gst_rate')::numeric, 0) / 100, 2))::float AS payout_amount, (SELECT COALESCE(SUM(s.amount), 0) FROM order_cohost_shares s WHERE s.order_id = o.id)::int AS cohost_shares_total,
               o.guest_email, g.name AS guest_name, g.profile_photo_url,
               COALESCE(l.listing_type, 'stay') AS listing_type,
               l.experience_start_time, l.experience_duration_days,
               l.check_in_time, l.check_out_time,
               -- Cover photo where the host set one, otherwise the first
               -- photo the listing actually has. Nothing is picked at
               -- random: it is that listing's own first exterior shot,
               -- then interior, then whatever gallery it has. Both stored
               -- shapes are handled — a bare URL string, and the
               -- {url, caption} object older listings use.
               COALESCE(
                 NULLIF(btrim(l.cover_photo_url), ''),
                 CASE WHEN jsonb_typeof(l.exterior_photo_urls->0) = 'string'
                      THEN l.exterior_photo_urls->>0 ELSE l.exterior_photo_urls->0->>'url' END,
                 CASE WHEN jsonb_typeof(l.interior_photo_urls->0) = 'string'
                      THEN l.interior_photo_urls->>0 ELSE l.interior_photo_urls->0->>'url' END,
                 CASE WHEN jsonb_typeof(l.photo_urls->0) = 'string'
                      THEN l.photo_urls->>0 ELSE l.photo_urls->0->>'url' END,
                 CASE WHEN jsonb_typeof(l.photos->0) = 'string'
                      THEN l.photos->>0 ELSE l.photos->0->>'url' END
               ) AS cover_photo_url,
               o.pet_types, o.service_animal_types, o.young_litter_count,
               to_char(o.arrival + 1, 'YYYY-MM-DD') AS payout_due_on,
               (to_jsonb(o)->>'payout_rest_held_at') IS NOT NULL AS payout_held,
               (o.arrival = local.today) AS arriving,
               (o.departure = local.today) AS departing,
               (o.departure - local.today) AS nights_left
        FROM orders o
        JOIN listings l ON l.id = o.listing_id
        LEFT JOIN guests g ON g.id = o.guest_id
        CROSS JOIN LATERAL (
          SELECT (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date AS today
        ) local
        WHERE l.host_id = ${guest.host_id} AND o.status = 'paid'
          AND o.arrival <= local.today AND o.departure >= local.today
        ORDER BY o.arrival ASC, o.id ASC
      `;
      await require('./_gifts').decorateHostRows(sql, rows, { phoneKey: '__none' });
      // And on every other booking, whether Aerva has checked the guest's
      // ID (owner, 12 Nov 2026) — the name only, never the document.
      await require('./_guest-verify').idLineForHost(sql, rows);
      const shape = (r) => ({
        orderId: r.id,
        // A gift: who is actually arriving, and whether Aerva has checked
        // their ID (owner, 12 Nov 2026). Never the document itself.
        gift: r.gift || null,
        idChecked: r.id_checked == null ? null : r.id_checked, idNote: r.id_note || '',
        guestName: String(r.guest_name || '').trim() || (r.guest_email || 'Guest').split('@')[0],
        // For a co-host who sees only the stay (trimForCohost): never
        // built from the email address.
        guestFirstName: firstNameOnly(r.guest_name),
        guests: Number(r.guests) || 1,
        // Enough for the panel that opens when a host taps the row: the
        // dates, the stay, and what they paid out. No guest email or
        // phone — a host messages them through Aerva.
        arrival: r.arrival,
        departure: r.departure,
        nights: Number(r.nights) || null,
        // The host's own part: after their co-hosts' shares, as in My Earnings.
        payout: Math.max(0, (Number(r.payout_amount) || 0) - (Number(r.cohost_shares_total) || 0)) || null,
        // When it is paid out (payoutStatusFor; status added below).
        payoutDay: r.payout_due_on || null,
        payoutHeld: !!r.payout_held,
        listingId: r.listing_id,
        listingName: r.suite_name,
        photoUrl: r.cover_photo_url || null,
        guestPhotoUrl: r.profile_photo_url || null,
        checkInTime: r.check_in_time || null,
        checkOutTime: r.check_out_time || null,
        nightsLeft: Number(r.nights_left) || 0,
        // An experience is not checked into: it starts, at its own time,
        // and is over the same day unless it runs longer. Kept separate so
        // the page can say so rather than calling it a check-in.
        kind: (r.listing_type === 'experience') ? 'experience' : 'stay',
        startTime: r.experience_start_time || null,
        // What animals are coming, so the host can prepare: billable pets,
        // any young litter travelling with them, and service / support
        // animals (never charged, never questioned — see the booking page).
        petTypes: Array.isArray(r.pet_types) ? r.pet_types : [],
        serviceAnimals: (Array.isArray(r.service_animal_types) ? r.service_animal_types : [])
          .map(a => (a && typeof a === 'object') ? a.type : a).filter(Boolean),
        youngLitter: Number(r.young_litter_count) || 0
      });
      const all = rows.map(shape);
      const stays = all.filter(r => r.kind === 'stay');
      today = {
        arrivals: stays.filter(r => rows.find(x => x.id === r.orderId).arriving),
        departures: stays.filter(r => { const o = rows.find(x => x.id === r.orderId); return o.departing && !o.arriving; }),
        staying: stays.filter(r => { const o = rows.find(x => x.id === r.orderId); return !o.arriving && !o.departing; }),
        // Everything experience-shaped happening today, whatever day of a
        // multi-day experience it is.
        experiences: all.filter(r => r.kind === 'experience')
      };
      // Coming up: arrivals in the next UPCOMING_DAYS days (the property's
      // calendar), so the host can prepare (owner, 9 Nov 2026).
      const UPCOMING_DAYS = 14;
      const next = await sql`
        SELECT o.id, o.suite_name, o.listing_id, o.arrival, o.departure, o.guests, o.nights, (o.payout_amount - round(o.commission_amount * COALESCE((to_jsonb(o)->>'commission_gst_rate')::numeric, 0) / 100, 2))::float AS payout_amount, (SELECT COALESCE(SUM(s.amount), 0) FROM order_cohost_shares s WHERE s.order_id = o.id)::int AS cohost_shares_total, o.guest_email,
               g.name AS guest_name, g.profile_photo_url, COALESCE(l.listing_type, 'stay') AS listing_type, l.experience_start_time,
               l.check_in_time, l.check_out_time, o.pet_types, o.service_animal_types, o.young_litter_count,
               COALESCE(NULLIF(btrim(l.cover_photo_url), ''), CASE WHEN jsonb_typeof(l.exterior_photo_urls->0) = 'string' THEN l.exterior_photo_urls->>0 ELSE l.exterior_photo_urls->0->>'url' END) AS cover_photo_url,
               to_char(o.arrival + 1, 'YYYY-MM-DD') AS payout_due_on, (to_jsonb(o)->>'payout_rest_held_at') IS NOT NULL AS payout_held,
               false AS arriving, false AS departing, (o.departure - o.arrival) AS nights_left, (o.arrival - local.today) AS days_away
        FROM orders o JOIN listings l ON l.id = o.listing_id LEFT JOIN guests g ON g.id = o.guest_id
        CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date AS today) local
        WHERE l.host_id = ${guest.host_id} AND o.status = 'paid' AND o.arrival > local.today AND o.arrival <= local.today + ${UPCOMING_DAYS}::int::int
        ORDER BY o.arrival ASC, o.id ASC LIMIT 60`;
      today.upcoming = next.map(r => ({ ...shape(r), daysAway: Number(r.days_away) || 0 }));
      today.upcomingDays = UPCOMING_DAYS;
      // The host's payout status on each (a co-host gets their own instead).
      try {
        const lists = ['arrivals', 'departures', 'staying', 'experiences', 'upcoming'];
        const ids = [...new Set(lists.flatMap(k => today[k].map(r => r.orderId)))];
        const prow = await loadPayoutRows(sql, ids, { hostId: guest.host_id });
        const firstDays = await firstStayPayoutDays(sql, ids);
        lists.forEach(k => today[k].forEach(r => { if (firstDays.has(Number(r.orderId))) r.payoutDay = firstDays.get(Number(r.orderId)); }));
        lists.forEach(k => today[k].forEach(r => Object.assign(r, camelPayout(payoutStatusFor(
          { status: 'paid', payout_day: r.payoutDay, payout_held: r.payoutHeld }, prow.get(Number(r.orderId)))))));
      } catch (e) { console.error('today payout status unavailable (non-fatal):', e.message); }
    } catch (err) {
      console.error('today view failed (non-fatal):', err);
    }

    // Outstanding requirements on this host's own listings. Shown as a
    // notice on the dashboard and as a warning on their earnings page —
    // an email alone is too easy to miss, and the consequence here is the
    // listing being taken down.
    // Missing mandatory details are found here too, so a host hears about
    // a new required field the first time they open the dashboard, and a
    // fix made anywhere brings the listing back (owner, 16 Dec 2026).
    await require('./_compliance').checkHostListings(sql, guest.host_id);
    const complianceNotices = await openFlagsForHost(sql, guest.host_id,
      (listingId) => `${SITE_BASE}/manage-listing.html?token=${createToken(listingId, 'manage-pricing', TWO_YEARS_MS)}`);

    // What this list actually covers, so the page never implies it is
    // showing everything when it is not. `truncated` means there are
    // older bookings beyond it.
    const bookingsMeta = {
      period: bookingsPeriod,
      returned: bookings.length,
      limit: bookingsLimit,
      truncated: bookings.length >= bookingsLimit,
      oldest: bookings.length ? bookings[bookings.length - 1].created_at : null
    };
    // Each property's host cancellation rate (last 12 months), as guests see it.
    try {
      const rates = await require('./_cancellations').listingCancelRates(sql, listingsWithLinks.map(l => l.id));
      listingsWithLinks.forEach(l => { const r = rates[l.id]; if (r) { l.host_cancel_rate = r.rate; l.host_cancel_count = r.cancelled; l.host_cancel_bookings = r.bookings; } });
    } catch (err) { /* shown as 0% */ }
    // Payments waiting for the guest's details to be verified (_guest-verify.js):
    // the dates are held and blocked, but there is no booking yet — shown as
    // "Waiting for the guest's details", with no guest name or contact
    // details and no money; and holds that went in the last 3 days, with a
    // short notice. { waiting: [...], released: [...] }
    const waitingForDetails = await require('./_guest-verify').hostWaiting(sql, guest.host_id);
    // A host never sees what a co-host earns (owner, 11 Nov 2026): each
    // booking carries the host's OWN payout (after any co-host share), and
    // the share itself is not sent. A co-host's page gets their own share
    // from trimForCohost (their rows only).
    bookings.forEach(b => {
      const s = Math.max(0, Number(b.cohost_share) || 0);
      if (s > 0) { b.payout_amount = Math.max(0, (Number(b.payout_amount) || 0) - s); b.after_cohost = true; }
      b.cohost_share = 0;
    });
    // Homes that cannot be booked yet: in a state where neither Aerva nor this
    // host is registered for GST (_aerva-gstins.js).
    let gstHolds = [];
    try {
      const AG = require('./_aerva-gstins');
      const mine = await sql`SELECT id, property_name, host_id, listing_type, pincode, city, formatted_address FROM listings WHERE host_id = ${guest.host_id} AND status = 'approved'`;
      const blocked = await AG.blockedIds(sql, mine);
      gstHolds = mine.filter(l => blocked.has(Number(l.id))).map(l => ({ listingId: l.id, name: l.property_name, state: require('./_host-gst').stateName(AG.stateCodeOf(l)) }));
    } catch (err) { gstHolds = []; }
    return res.status(200).json({ listings: listingsWithLinks, hostBadge, bookings, bookingsMeta, verification, complianceNotices, today, waitingForDetails, gstHolds });
  } catch (err) {
    console.error('host-listings error:', err);
    return res.status(500).json({ error: 'Could not load your listings.' });
  }
};
