// /api/_booking-rules.js — money and time rules shared by payment
// confirmation and cancellation. Not an endpoint (leading underscore).
//
// 1. WHAT THE GUEST ACTUALLY PAID FOR EACH ROW
//    One Razorpay payment can cover several order rows (a cart with more
//    than one home, or an experience that includes a stay). A coupon is
//    stored on the first row only (orders.coupon_discount), but it paid for
//    booking prices across the whole cart. orders.total is the price BEFORE
//    the coupon, so refunding `total` asks Razorpay for more than was ever
//    captured, and the refund is refused.
//    allocatePaid() spreads the coupon over the rows in id order, each row
//    absorbing at most its own booking price (subtotal) — the same limit
//    create-order.js applies. The rows' paid amounts always add up to what
//    Razorpay captured.
//
// 2. HOURS UNTIL CHECK-IN, ON THE PROPERTY'S CLOCK
//    orders.arrival is a DATE column; the database driver returns it as a
//    JS Date, and `new Date(date + 'T00:00:00Z')` on that is Invalid Date —
//    which made the 48-hour host cancellation cut-off never apply. Check-in
//    day starts at midnight where the property is (listings.timezone), not
//    at midnight UTC.

const { safeZone } = require('./_timezones');

// 'YYYY-MM-DD' from a DATE value (driver Date = local midnight of that date)
// or from a string.
function dateStr(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    if (isNaN(value.getTime())) return null;
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function zoneOffsetMs(zone, atMs) {
  const parts = {};
  new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(atMs)).forEach(p => { parts[p.type] = p.value; });
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(atMs / 1000) * 1000;
}

// The instant midnight begins on `day` in `zone`, as epoch milliseconds.
function localMidnightMs(day, zone) {
  const d = dateStr(day);
  if (!d) return NaN;
  const z = safeZone(zone);
  const [y, m, dd] = d.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, dd);
  let t = guess - zoneOffsetMs(z, guess);
  const second = zoneOffsetMs(z, t);
  if (guess - second !== t) t = guess - second;
  return t;
}

// Hours from `nowMs` until check-in day begins at the property (negative
// once it has begun). NaN only for an unusable date — callers must treat
// NaN as "too late", never as "allowed".
function hoursUntilCheckIn(arrival, zone, nowMs = Date.now()) {
  return (localMidnightMs(arrival, zone) - nowMs) / 3600000;
}

// ---- The check-in MOMENT, not just the day ----
// Cancellation brackets and the host's 48-hour limit are counted to the
// listing's check-in time on the property's clock. Check-in tomorrow at
// 1:00 PM: asking today at 12:59:59 PM is still 24 hours or more; asking
// at 2:00 PM is less. listings.check_in_time is free text ("2:00 PM",
// "14:00", "2 pm"); a listing without one is treated as 2:00 PM.
const DEFAULT_CHECK_IN_MINUTES = 14 * 60;
function checkInMinutes(text) {
  const t = String(text || '').trim().toLowerCase();
  const m = t.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?/);
  if (!m) return DEFAULT_CHECK_IN_MINUTES;
  let h = Number(m[1]); const min = Number(m[2] || 0);
  if (m[3] === 'pm' && h < 12) h += 12;
  if (m[3] === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59) return DEFAULT_CHECK_IN_MINUTES;
  return h * 60 + min;
}
function checkInMomentMs(arrival, zone, checkInTime) {
  return localMidnightMs(arrival, zone) + checkInMinutes(checkInTime) * 60000;
}
// Hours from now to the check-in moment (negative once it has passed).
function hoursUntilCheckInTime(arrival, zone, checkInTime, nowMs = Date.now()) {
  return (checkInMomentMs(arrival, zone, checkInTime) - nowMs) / 3600000;
}
// Whole days before check-in, as the cancellation brackets count them
// (-1 once check-in time has passed). 47.9 hours → 1 day; 48 hours → 2.
function daysBeforeCheckIn(arrival, zone, checkInTime, nowMs = Date.now()) {
  const h = hoursUntilCheckInTime(arrival, zone, checkInTime, nowMs);
  return h < 0 ? -1 : Math.floor(h / 24);
}

// ---- The stay window ----
// Once a stay has started, a guest may ask to shorten or change it, or
// report a problem, only until 10 AM (property's clock, the standard
// check-out time) on the day after check-in — before the host's payout for
// the booking goes at 5 PM (_payouts.js PAYOUT_HOUR). After that the
// booking cannot be changed and nothing is refunded. A request sent in
// time stays valid however long the host takes to answer. The check-in
// night is never refunded.
const STAY_WINDOW_HOUR = 10;
function stayWindowEndMs(arrival, zone) {
  const d = dateStr(arrival);
  if (!d) return NaN;
  const next = new Date(d + 'T00:00:00Z'); next.setUTCDate(next.getUTCDate() + 1);
  return localMidnightMs(next.toISOString().slice(0, 10), zone) + STAY_WINDOW_HOUR * 3600e3;
}
// The property's calendar date at a moment (ms or Date/ISO).
function localDateAt(at, zone) {
  const ms = at instanceof Date ? at.getTime() : (typeof at === 'number' ? at : Date.parse(at));
  return localClock(zone, Number.isFinite(ms) ? ms : Date.now()).date;
}

// A booking made for the same day (check-in on the day it was booked, on the
// property's calendar) that the host cancels within 1 hour of it being made:
// no coupon is owed for it (host-listings.js cancelTerms, _cancellations.js).
const SAME_DAY_GRACE_MINUTES = 60;
function sameDayGrace(arrival, bookedAt, zone, nowMs = Date.now()) {
  const at = bookedAt instanceof Date ? bookedAt.getTime() : Date.parse(bookedAt);
  if (!Number.isFinite(at) || nowMs - at > SAME_DAY_GRACE_MINUTES * 60e3) return false;
  const day = arrival instanceof Date ? arrival.toISOString().slice(0, 10) : String(arrival || '').slice(0, 10);
  return day === localDateAt(at, zone);
}

// ---- Same-day bookings ----
// Each host chooses until what time (property's clock) a guest may book the
// same night: 6 PM to 11 PM, or 12 AM (all day, the default) —
// listings.same_day_until, 18…24. A booking at 11:59 PM on 25 November
// with 12 AM is for 25–26 November; from the chosen hour, the earliest
// check-in is the next day.
const SAME_DAY_HOURS = [18, 19, 20, 21, 22, 23, 24];
const LATE_NIGHT_UNTIL_HOUR = 0;            // no longer used: after midnight it is the next day
function localClock(zone, nowMs = Date.now()) {
  const parts = {};
  new Intl.DateTimeFormat('en-US', { timeZone: safeZone(zone), hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' })
    .formatToParts(new Date(nowMs)).forEach(p => { parts[p.type] = p.value; });
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}
// The earliest arrival date a guest may book right now. untilHour: the
// listing's same_day_until (default 24 — all day).
function earliestArrival(zone, nowMs = Date.now(), untilHour = 24) {
  const { date, hour } = localClock(zone, nowMs);
  const until = SAME_DAY_HOURS.includes(Number(untilHour)) ? Number(untilHour) : 24;
  if (hour < until) return date;
  const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// rows: [{ id, subtotal, total, coupon_discount, fee_credit_used }] — every
// row of ONE payment, whatever its status. Returns { [id]: { paid,
// couponAbsorbed, creditUsed } }: paid is what the row was paid in MONEY
// (the coupon and any Aerva credit are not money, and are never refunded
// to the card — _fee-credits.js).
function allocatePaid(rows) {
  const sorted = [...(rows || [])].sort((a, b) => Number(a.id) - Number(b.id));
  let coupon = sorted.reduce((s, r) => s + Math.max(0, Math.round(Number(r.coupon_discount) || 0)), 0);
  const out = {};
  for (const r of sorted) {
    const absorbed = Math.min(coupon, Math.max(0, Math.round(Number(r.subtotal) || 0)));
    coupon -= absorbed;
    const credit = Math.max(0, Math.round(Number(r.fee_credit_used) || 0));
    out[r.id] = { paid: Math.max(0, Math.round(Number(r.total) || 0) - absorbed - credit), couponAbsorbed: absorbed, creditUsed: credit };
  }
  return out;
}
// The rows of one payment, as allocatePaid needs them.
async function paymentRows(sql, { razorpayOrderId = null, ids = null } = {}) {
  return ids
    ? await sql`SELECT id, subtotal, total, coupon_discount, COALESCE((to_jsonb(orders)->>'fee_credit_used')::int, 0) AS fee_credit_used FROM orders WHERE id = ANY(${ids})`
    : await sql`SELECT id, subtotal, total, coupon_discount, COALESCE((to_jsonb(orders)->>'fee_credit_used')::int, 0) AS fee_credit_used FROM orders WHERE razorpay_order_id = ${razorpayOrderId}`;
}

async function paidByOrderRow(sql, razorpayOrderId) {
  return allocatePaid(await paymentRows(sql, { razorpayOrderId }));
}

// SECURITY DEPOSIT WINDOW (owner, 10 Nov 2026): the host has 24 hours from
// check-out to report damage; after that the deposit is refunded. Stored as
// orders.deposit_release_at = the calendar day the window ends (departure +
// 1 day); the window ends on that day at the listing's check-out time.
const DEPOSIT_WINDOW_HOURS = 24;
function depositReleaseDate(departure) {
  const d = dateStr(departure);
  if (!d) return null;
  const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + 1);
  return x.toISOString().slice(0, 10);
}
function depositWindowEndMs(releaseAt, zone, checkOutTime) {
  return localMidnightMs(releaseAt, zone) + checkInMinutes(checkOutTime || '11:00') * 60000;
}
module.exports = { DEPOSIT_WINDOW_HOURS, depositReleaseDate, depositWindowEndMs, dateStr, localMidnightMs, hoursUntilCheckIn, allocatePaid, paidByOrderRow, paymentRows,
  checkInMinutes, checkInMomentMs, hoursUntilCheckInTime, daysBeforeCheckIn, sameDayGrace, SAME_DAY_GRACE_MINUTES, LATE_NIGHT_UNTIL_HOUR, SAME_DAY_HOURS, localClock, earliestArrival,
  STAY_WINDOW_HOUR, stayWindowEndMs, localDateAt };

// ---------------------------------------------------------------------
// 3. THE PAYMENT WINDOW (booking_holds) — strict, no exceptions
//    • Starts when the guest taps Continue to payment; lasts 3 minutes (HOLD_SECONDS).
//    • While it runs, those dates cannot be booked or seen as available by
//      anyone — the same guest included: hidden from search, shown as
//      booked on calendars, and a second checkout is refused.
//    • Paid within the window → the booking takes the dates and the lock
//      goes. Cancelled, closed, failed or timed out → released at once.
//    • A price change by the host closes the window (holdStatus below).
//    • At most 5 payment attempts per guest per listing per 24 hours.
//    The database refuses two live overlapping holds
//    (booking_holds_no_overlap), so two taps in the same instant can never
//    both get one.
// 5 minutes (owner, 6 Dec 2026: "lets do it 5 min"): time to switch to a
// UPI app and back, or get through a bank's OTP page.
const HOLD_SECONDS = 300;
const HOLD_MINUTES = HOLD_SECONDS / 60;          // kept for older callers
const CONFIRM_GRACE_SECONDS = 15;               // network time from Razorpay to our server
const ATTEMPTS_PER_DAY = 5;
const HOLDS_PER_IP_PER_HOUR = 30;

async function holdsReady(sql) {
  try { await sql`SELECT 1 FROM booking_holds LIMIT 0`; return true; } catch (err) { return false; }
}
const userError = (message, status) => Object.assign(new Error(message), { isUserFacing: true, status });

// stays: [{ listingId, roomId, arrival, departure }]. Returns { ids, expiresAt },
// or throws a user-facing error. Before the table exists: no holds, no error.
async function takeHolds(sql, stays, { guestKey, ip }) {
  if (!stays.length || !(await holdsReady(sql))) return { ids: [], expiresAt: null };
  await markExpired(sql);
  await sql`DELETE FROM booking_holds WHERE released = true AND created_at < now() - interval '2 days'`;

  // 5 attempts per guest per listing per 24 hours — counting only the
  // windows that actually tied the dates up.
  //
  // Owner, 15 Nov 2026, asked whether a stuck checkout should burn an
  // attempt: "No". This used to count EVERY window opened, so a checkout
  // that broke — Razorpay never opening, a price change, a clash, or the
  // guest pressing Cancel — spent one of the five. Five of those and the
  // guest was locked out of the listing for a day and told to raise a
  // support request, over nothing they had done. A window the guest closes
  // gives the dates straight back, so it costs nobody anything.
  //
  // What still counts: a window left to run out ('expired'), which holds
  // the dates for the full three minutes and is the thing this limit is
  // for, and one still open. A window that became a booking ('paid') does
  // not count either — booking five times should not block a sixth.
  for (const lid of [...new Set(stays.map(s => Number(s.listingId)))]) {
    const n = (await (async () => {
      try {
        return await sql`SELECT count(*)::int AS n FROM booking_holds
                          WHERE guest_key = ${guestKey} AND listing_id = ${lid} AND created_at > now() - interval '24 hours'
                            AND (released_reason IS NULL OR released_reason = 'expired')`;
      } catch (err) {
        // Before migration_checkout_carts.sql there is no reason column.
        return await sql`SELECT count(*)::int AS n FROM booking_holds
                          WHERE guest_key = ${guestKey} AND listing_id = ${lid} AND created_at > now() - interval '24 hours'`;
      }
    })())[0].n;
    if (n >= ATTEMPTS_PER_DAY) {
      throw userError(`You have used all ${ATTEMPTS_PER_DAY} payment attempts for this listing today. Please try again tomorrow, or raise a request in the Resolution Center (Help → Raise a request).`, 429);
    }
  }
  if (ip) {
    const n = (await sql`SELECT count(*)::int AS n FROM booking_holds WHERE ip = ${ip} AND created_at > now() - interval '1 hour'`)[0].n;
    if (n >= HOLDS_PER_IP_PER_HOUR) throw userError('Too many checkouts started from this connection. Please try again later.', 429);
  }

  const ids = [];
  try {
    for (const s of stays) {
      const r = (await sql`
        INSERT INTO booking_holds (listing_id, room_id, arrival, departure, guest_key, ip, expires_at)
        VALUES (${s.listingId}, ${s.roomId || null}, ${s.arrival}::date, ${s.departure}::date, ${guestKey}, ${ip || null},
                now() + make_interval(secs => ${HOLD_SECONDS}))
        RETURNING id, expires_at`)[0];
      ids.push(r.id);
    }
  } catch (err) {
    if (ids.length) await sql`UPDATE booking_holds SET released = true WHERE id = ANY(${ids})`;
    if (err && err.code === '23P01') {
      // Whose payment is running — this guest's own (another tab or a
      // second tap), or someone else's. Either way: no second checkout.
      let live = null;
      for (const s of stays) {
        live = (await sql`SELECT guest_key, GREATEST(0, ceil(extract(epoch FROM expires_at - now())))::int AS secs FROM booking_holds
                          WHERE released = false AND expires_at > now() AND listing_id = ${s.listingId}
                            AND COALESCE(room_id, 0) = ${s.roomId || 0}
                            AND arrival < ${s.departure}::date AND departure > ${s.arrival}::date LIMIT 1`)[0] || null;
        if (live) break;
      }
      if (live && live.guest_key === guestKey) {
        throw userError(`Your payment for these dates is already open. Finish it there, or wait ${live.secs} seconds and try again.`, 409);
      }
      throw userError('These dates are not available right now. Please choose other dates.', 409);
    }
    throw err;
  }
  const expiresAt = (await sql`SELECT min(expires_at) AS e FROM booking_holds WHERE id = ANY(${ids})`)[0].e;
  return { ids, expiresAt };
}

// Live status of a checkout, polled by the page every few seconds.
// Closes the window (releases the hold) when it has timed out, was
// released, or the host changed a price since it started.
async function holdStatus(sql, razorpayOrderId) {
  if (!(await holdsReady(sql))) return { active: true };
  const rows = await sql`SELECT id, listing_id, released, created_at, expires_at, (expires_at < now()) AS expired,
                                GREATEST(0, ceil(extract(epoch FROM expires_at - now())))::int AS secs
                         FROM booking_holds WHERE razorpay_order_id = ${razorpayOrderId}`;
  if (!rows.length) return { active: false, reason: 'released' };
  if (rows.some(r => r.released)) return { active: false, reason: 'released' };
  if (rows.some(r => r.expired)) { await releaseHolds(sql, { razorpayOrderId, reason: 'expired' }); return { active: false, reason: 'expired' }; }
  let changed = [];
  try {
    const since = rows.reduce((m, r) => (r.created_at < m ? r.created_at : m), rows[0].created_at);
    changed = await sql`SELECT id FROM listings WHERE id = ANY(${rows.map(r => r.listing_id)}) AND price_changed_at > ${since}`;
  } catch (err) { /* price_changed_at not added yet */ }
  if (changed.length) { await releaseHolds(sql, { razorpayOrderId, reason: 'price_changed' }); return { active: false, reason: 'price_changed' }; }
  return { active: true, secondsLeft: Math.min(...rows.map(r => r.secs)) };
}

// At payment confirmation: was this payment completed inside its window?
// A payment for a window that was cancelled or closed by the guest, or
// closed because the host changed a price, is not a booking. A window that
// simply ran out of time (timed out on the page, or swept as expired) still
// counts if the payment reached us within CONFIRM_GRACE_SECONDS of its end —
// lateness is decided by the clock, not by the released flag. A release
// with no known reason (before migration_checkout_carts.sql, or from an
// older caller) is treated the old, strict way. Orders made before windows
// existed (no hold was ever taken) are left to the other checks.
const RELEASES_WITHIN_GRACE = ['expired', 'paid'];
// paidAtMs: when the guest actually paid (Razorpay's payment time). A
// payment made inside the window counts even if Aerva only hears about it
// later (a lost page, the reconcile job). Without it: the time now.
async function holdValidForConfirmation(sql, razorpayOrderId, { heldAtCheckout, paidAtMs = null }) {
  if (!heldAtCheckout || !(await holdsReady(sql))) return { ok: true };
  const at = paidAtMs ? new Date(Number(paidAtMs)).toISOString() : null;
  const rows = await sql`SELECT released, to_jsonb(booking_holds)->>'released_reason' AS released_reason,
                                (COALESCE(${at}::timestamptz, now()) > expires_at + make_interval(secs => ${CONFIRM_GRACE_SECONDS})) AS late
                         FROM booking_holds WHERE razorpay_order_id = ${razorpayOrderId}`;
  if (!rows.length) return { ok: false, reason: 'The payment window had already been closed or cancelled.' };
  if (rows.some(r => r.released && !RELEASES_WITHIN_GRACE.includes(r.released_reason))) {
    return { ok: false, reason: rows.some(r => r.released_reason === 'price_changed')
      ? 'The host changed the price while the payment window was open, so the payment window had been closed.'
      : 'The payment window had already been closed or cancelled.' };
  }
  if (rows.some(r => r.late)) return { ok: false, reason: `The payment was completed after the ${HOLD_SECONDS % 60 === 0 ? (HOLD_SECONDS / 60) + '-minute' : HOLD_SECONDS + '-second'} payment window had ended.` };
  return { ok: true };
}

async function attachHolds(sql, ids, razorpayOrderId) {
  if (!ids || !ids.length) return;
  await sql`UPDATE booking_holds SET razorpay_order_id = ${razorpayOrderId} WHERE id = ANY(${ids})`;
}
// Never throws. reason: why the window closed — 'closed' (the guest closed
// or cancelled it, or the payment failed), 'expired' (ran out of time),
// 'price_changed', 'paid', 'conflict', 'error'. Recorded only once, and
// only once migration_checkout_carts.sql has added the column.
const RELEASE_REASONS = ['closed', 'expired', 'price_changed', 'paid', 'conflict', 'error'];   // a booking request that ends uses 'closed'
async function releaseHolds(sql, { ids = null, razorpayOrderId = null, reason = null }) {
  const why = RELEASE_REASONS.includes(reason) ? reason : null;
  try {
    try {
      if (ids && ids.length) await sql`UPDATE booking_holds SET released = true, released_reason = COALESCE(released_reason, ${why}) WHERE id = ANY(${ids}) AND released = false`;
      if (razorpayOrderId) await sql`UPDATE booking_holds SET released = true, released_reason = COALESCE(released_reason, ${why}) WHERE razorpay_order_id = ${razorpayOrderId} AND released = false`;
    } catch (err) {
      // Before migration_checkout_carts.sql: no released_reason column.
      if (ids && ids.length) await sql`UPDATE booking_holds SET released = true WHERE id = ANY(${ids}) AND released = false`;
      if (razorpayOrderId) await sql`UPDATE booking_holds SET released = true WHERE razorpay_order_id = ${razorpayOrderId} AND released = false`;
    }
  } catch (err) { /* table not there yet */ }
}
// Windows whose time is up, released as 'expired' (not as closed by the guest).
async function markExpired(sql) {
  try { await sql`UPDATE booking_holds SET released = true, released_reason = COALESCE(released_reason, 'expired') WHERE released = false AND expires_at < now()`; }
  catch (err) { await sql`UPDATE booking_holds SET released = true WHERE released = false AND expires_at < now()`; }
}
// Homes (not resort rooms) held by someone else for dates overlapping
// [arrival, departure). For search results. Never throws.
async function heldListingIds(sql, arrival, departure) {
  try {
    const rows = await sql`SELECT DISTINCT listing_id FROM booking_holds
                           WHERE released = false AND expires_at > now() AND room_id IS NULL
                             AND arrival < ${departure}::date AND departure > ${arrival}::date`;
    return new Set(rows.map(r => Number(r.listing_id)));
  } catch (err) { return new Set(); }
}
async function heldRoomIds(sql, listingId, arrival, departure) {
  try {
    const rows = await sql`SELECT DISTINCT room_id FROM booking_holds
                           WHERE released = false AND expires_at > now() AND listing_id = ${listingId} AND room_id IS NOT NULL
                             AND arrival < ${departure}::date AND departure > ${arrival}::date`;
    return new Set(rows.map(r => Number(r.room_id)));
  } catch (err) { return new Set(); }
}

// A calendar date written out for an email ("20 Nov 2026") — never the raw 2026-11-20.
function niceDay(value) {
  const s = dateStr(value);
  if (!s) return '';
  return new Date(s + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}
module.exports.niceDay = niceDay;
module.exports.HOLD_MINUTES = HOLD_MINUTES;
module.exports.HOLD_SECONDS = HOLD_SECONDS;
module.exports.CONFIRM_GRACE_SECONDS = CONFIRM_GRACE_SECONDS;
// A Razorpay order for a payment with a window: captured by Aerva, not
// automatically, so a payment approved after the window is never taken
// (checkPayment). Razorpay gives back anything left uncaptured after
// MANUAL_EXPIRY_MINUTES (its minimum is 12) — long enough for the
// reconcile job to capture an on-time payment whose page was lost. If
// Razorpay ever refuses these options, the order is made as before.
const MANUAL_EXPIRY_MINUTES = 60;
// params.manualExpiryMinutes (not sent to Razorpay as is): how long an
// uncaptured payment is kept — longer for a booking request, which the host
// has 24 hours to accept (_booking-requests.js).
module.exports.createWindowedOrder = async function createWindowedOrder(razorpay, params) {
  const { manualExpiryMinutes, ...rest } = params || {};
  params = rest;
  const keep = Math.max(MANUAL_EXPIRY_MINUTES, Math.round(Number(manualExpiryMinutes) || 0));
  try {
    return await razorpay.orders.create(Object.assign({}, params, {
      payment: { capture: 'manual', capture_options: { manual_expiry_period: keep, refund_speed: 'optimum' } }
    }));
  } catch (err) {
    const msg = String((err && err.error && err.error.description) || (err && err.message) || '');
    if (!/payment|capture/i.test(msg)) throw err;
    console.error('Razorpay refused manual capture; order made with automatic capture:', msg);
    return razorpay.orders.create(params);
  }
};
// Was this payment made after its window closed? Only for orders that took
// a payment window (booking_holds). Used before capturing: a late payment
// is never captured (owner, 6 Dec 2026: "after 5 min, aerva won't capture
// it"), so Razorpay releases it back to the guest on its own.
module.exports.paidAfterWindow = async function paidAfterWindow(sql, razorpayOrderId, paidAtMs) {
  if (!paidAtMs || !(await holdsReady(sql))) return false;
  const rows = await sql`SELECT expires_at FROM booking_holds WHERE razorpay_order_id = ${razorpayOrderId}`;
  if (!rows.length) return false;
  const end = Math.min(...rows.map(r => new Date(r.expires_at).getTime())) + CONFIRM_GRACE_SECONDS * 1000;
  return Number(paidAtMs) > end;
};
module.exports.ATTEMPTS_PER_DAY = ATTEMPTS_PER_DAY;
module.exports.holdStatus = holdStatus;
module.exports.holdValidForConfirmation = holdValidForConfirmation;
module.exports.takeHolds = takeHolds;
module.exports.attachHolds = attachHolds;
module.exports.releaseHolds = releaseHolds;
module.exports.heldListingIds = heldListingIds;
module.exports.heldRoomIds = heldRoomIds;
module.exports.RELEASE_REASONS = RELEASE_REASONS;
