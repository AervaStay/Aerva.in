// /api/_booking-requests.js — Instant book off: booking requests (owner,
// 17 Dec 2026): "host can always select instant booking option toggle button
// to turn on and off. Given it is off, booking request goes to host and if
// host accepts, booking gets confirmed and payment will be done to host per
// payment rules and if host declines, then dates remain open and no bookings
// shown".
//
// Not an endpoint. Used by create-order.js (is this a request?),
// _confirm-booking.js (a paid request waits here instead of being booked),
// host-listings.js (list, accept, decline), guest-profile.js (list,
// withdraw), get-listings.js (the 15-minute job: expire, remind) and
// guest-auth.js (the bell).
//
// How the money works, so a request never costs the guest anything unless
// it becomes a booking:
// - The guest pays at the normal checkout, inside the normal 5-minute
//   window. The Razorpay order is made with manual capture and an
//   authorisation that lasts the host's 24 hours plus 6 hours, so the money
//   is HELD, not taken.
// - Accept: the normal confirmation runs (_confirm-booking.js confirmBooking
//   with acceptRequest), which captures the payment and books exactly as an
//   instant booking — confirmation code, emails, invoice, and the host's
//   payout by the payout rules.
// - Decline, no answer in 24 hours, or the guest withdraws: nothing is
//   captured; Razorpay releases the held amount by itself (the bank shows it
//   back usually within 5–7 working days). The dates are released at once
//   and no booking exists anywhere.
// - While a request waits, its dates are held for that guest (the payment
//   window's own hold is extended to the request's end), so a host who
//   accepts never meets a clash.
//
// What the host sees before accepting: first name, guests, dates, nights and
// their own payout — never the guest's payment details. Why a host declined
// is never shown to the guest (it is kept for Aerva).

require('./_email-shell');
const { logAudit } = require('./_audit-log');

const REQUEST_HOURS = 24;
const AUTH_EXTRA_HOURS = 6;
// Razorpay keeps an uncaptured authorisation this long (minutes).
const AUTH_MINUTES = (REQUEST_HOURS + AUTH_EXTRA_HOURS) * 60;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const day = (d) => (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString() : String(d || '')).slice(0, 10);
const nice = (d) => new Date(day(d) + 'T00:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const whenIst = (t) => new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const inr = (n) => '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN');

async function send(to, subject, html) {
  if (!process.env.RESEND_API_KEY || !to) return;
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to, subject, html: `<div style="font-family:sans-serif; max-width:520px; line-height:1.55;">${html}</div>` })
    });
  } catch (e) { console.error('booking request email failed:', e.message); }
}

// ---- Is this checkout a request? (create-order.js) ----
// Returns { request: boolean, error?: string }. A stay booked with the
// host's own special offer is never a request: the host already said yes.
async function requestModeFor(sql, { stays = [], experiences = [], group = false }) {
  const ids = stays.filter(s => !s.specialOffer).map(s => Number(s.listingId)).filter(Boolean);
  if (!ids.length) return { request: false };
  let off = [];
  try { off = await sql`SELECT id, property_name FROM listings WHERE id = ANY(${ids}) AND instant_book = false`; }
  catch (e) { return { request: false }; }      // before the migration: everything is instant, as before
  if (!off.length) return { request: false };
  const name = off[0].property_name || 'This home';
  if (group) return { request: true, error: `${name} takes booking requests, so the payment cannot be split with friends. Pay for the whole stay to send your request.` };
  if (stays.length > 1 || experiences.length) return { request: true, error: `${name} takes booking requests. Please send the request for this home on its own, then book the rest separately.` };
  return { request: true };
}

async function hostOf(sql, listingId) {
  return (await sql`SELECT l.host_id, l.property_name, g.email, g.name, g.id AS guest_id FROM listings l
                    LEFT JOIN guests g ON g.host_id = l.host_id WHERE l.id = ${listingId} ORDER BY g.id LIMIT 1`)[0] || null;
}

// ---- A paid request waits here (_confirm-booking.js) ----
// Called with the cart and the Razorpay payment (already checked to be
// authorised and on time). Never captures.
async function createFromPayment(sql, { razorpayOrderId, razorpayPaymentId, cart, amount, currency }) {
  const st = (cart.stays || [])[0];
  if (!st) throw new Error('booking request without a stay');
  let payout = null;
  try {
    const rows = require('./_confirm-booking').planRows({ stays: cart.stays || [], experiences: [], couponId: cart.couponId, couponDiscount: cart.couponDiscount });
    payout = rows[0] ? rows[0].payoutAmount : null;
  } catch (e) { payout = null; }
  const h = await hostOf(sql, st.listingId);
  if (!h) throw new Error('listing not found for request');
  const expires = new Date(Date.now() + REQUEST_HOURS * 3600e3);
  const row = (await sql`
    INSERT INTO booking_requests (razorpay_order_id, razorpay_payment_id, guest_id, listing_id, host_id, suite_name, arrival, departure, guests,
                                  guest_first_name, amount, currency, host_payout, expires_at)
    VALUES (${razorpayOrderId}, ${razorpayPaymentId}, ${Number(cart.guestId) || null}, ${Number(st.listingId)}, ${h.host_id}, ${st.suite || h.property_name},
            ${day(st.arrival)}, ${day(st.departure)}, ${Number(st.guests) || 1}, ${String(cart.firstName || '').trim().slice(0, 60) || null},
            ${amount}, ${currency || 'INR'}, ${payout}, ${expires.toISOString()})
    ON CONFLICT (razorpay_order_id) DO NOTHING
    RETURNING *`)[0];
  if (!row) return (await sql`SELECT * FROM booking_requests WHERE razorpay_order_id = ${razorpayOrderId}`)[0];
  // Hold the dates for this guest until the request is decided.
  try { await sql`UPDATE booking_holds SET expires_at = ${expires.toISOString()} WHERE razorpay_order_id = ${razorpayOrderId} AND released IS NOT TRUE`; }
  catch (e) { console.error('request hold not extended:', e.message); }
  await logAudit(sql, { action: 'booking_request_created', success: true, actorType: 'guest', actorIdentifier: String(cart.guestId || ''),
    targetType: 'listing', targetId: row.listing_id, metadata: { requestId: row.id, razorpayOrderId } });
  const nights = Math.round((new Date(day(row.departure)) - new Date(day(row.arrival))) / 864e5);
  await send(h.email, `New booking request: ${row.suite_name}, ${nice(row.arrival)} – ${nice(row.departure)}`,
    `<h2 style="font-family:Georgia,serif; font-weight:400;">You have a booking request</h2>
     <p><strong>${esc(row.guest_first_name || 'A guest')}</strong> would like to stay at <strong>${esc(row.suite_name)}</strong> from ${esc(nice(row.arrival))} to ${esc(nice(row.departure))} (${nights} night${nights === 1 ? '' : 's'}, ${row.guests} guest${row.guests === 1 ? '' : 's'}).</p>
     ${row.host_payout != null ? `<p>Your payout if you accept: <strong>${inr(row.host_payout)}</strong>, paid by Aerva’s payout rules.</p>` : ''}
     <p><strong>Please answer by ${esc(whenIst(row.expires_at))}.</strong> If you do not answer, the request ends and the dates open again.</p>
     <p><a href="https://aerva.in/host-dashboard.html#requests" style="color:#8a6c39;">Accept or decline</a></p>`);
  await send(cart.email, `Request sent: ${row.suite_name}`,
    `<h2 style="font-family:Georgia,serif; font-weight:400;">Your request has been sent</h2>
     <p>The host of <strong>${esc(row.suite_name)}</strong> has been informed of your request for ${esc(nice(row.arrival))} – ${esc(nice(row.departure))}. They have until ${esc(whenIst(row.expires_at))} to answer.</p>
     <p>Your payment is <strong>held, not taken</strong>. It is taken only if the host accepts. If the host declines or does not answer, nothing is charged and your bank releases the held amount, usually within 5–7 working days.</p>
     <p>You can follow or withdraw the request in My Bookings.</p>`);
  return row;
}

// ---- The host answers (host-listings.js) ----
async function ownRequest(sql, id, hostId) {
  const r = (await sql`SELECT * FROM booking_requests WHERE id = ${Number(id) || 0} AND host_id = ${hostId}`)[0];
  if (!r) throw Object.assign(new Error('This request was not found.'), { isUserFacing: true, status: 404 });
  return r;
}
const closedText = (r) => ({ accepted: 'You already accepted this request.', declined: 'You already declined this request.',
  expired: 'This request has ended: it was not answered within 24 hours.', withdrawn: 'The guest withdrew this request.',
  failed: 'This request could not be booked.', accepting: 'This request is being booked right now.' }[r.status] || 'This request is closed.');

async function accept(sql, razorpay, { id, hostId, by }) {
  const r = await ownRequest(sql, id, hostId);
  if (r.status !== 'pending') throw Object.assign(new Error(closedText(r)), { isUserFacing: true, status: 409 });
  if (new Date(r.expires_at) < new Date()) throw Object.assign(new Error('This request has ended: it was not answered within 24 hours.'), { isUserFacing: true, status: 409 });
  // One answer only: the guarded update is the lock.
  const claimed = await sql`UPDATE booking_requests SET status = 'accepting', decided_at = now(), decided_by = ${String(by || 'host')}
                            WHERE id = ${r.id} AND status = 'pending' RETURNING id`;
  if (!claimed.length) throw Object.assign(new Error('This request was just answered.'), { isUserFacing: true, status: 409 });
  let result;
  try {
    result = await require('./_confirm-booking').confirmBooking(sql, razorpay, { razorpayOrderId: r.razorpay_order_id, razorpayPaymentId: r.razorpay_payment_id, source: 'host_accept', acceptRequest: true });
  } catch (e) { result = { status: 'error', message: e.message }; }
  if (result.status === 'confirmed' || result.status === 'duplicate') {
    const o = (await sql`SELECT id FROM orders WHERE razorpay_order_id = ${r.razorpay_order_id} ORDER BY id LIMIT 1`)[0];
    await sql`UPDATE booking_requests SET status = 'accepted', booking_order_id = ${o ? o.id : null} WHERE id = ${r.id}`;
    await logAudit(sql, { action: 'booking_request_accepted', success: true, actorType: 'host', actorIdentifier: String(by || hostId), targetType: 'order', targetId: o ? o.id : null, metadata: { requestId: r.id } });
    return { status: 'accepted', orderId: o ? o.id : null };
  }
  // Could not be booked (the payment had lapsed, or something else): nothing
  // is taken, the dates open, and the guest is informed.
  await sql`UPDATE booking_requests SET status = 'failed', decline_note = ${String(result.message || result.status).slice(0, 300)} WHERE id = ${r.id}`;
  try { await require('./_booking-rules').releaseHolds(sql, { razorpayOrderId: r.razorpay_order_id, reason: 'error' }); } catch (e) {}
  await informGuestEnded(sql, r, 'failed');
  await logAudit(sql, { action: 'booking_request_accept_failed', success: false, actorType: 'host', actorIdentifier: String(by || hostId), targetType: 'listing', targetId: r.listing_id, metadata: { requestId: r.id, status: result.status, message: String(result.message || '').slice(0, 200) } });
  throw Object.assign(new Error('This request could not be booked: the guest’s payment is no longer available. The guest has been informed, and the dates are open again.'), { isUserFacing: true, status: 409 });
}

async function informGuestEnded(sql, r, why) {
  const g = r.guest_id ? (await sql`SELECT email, name FROM guests WHERE id = ${r.guest_id}`)[0] : null;
  if (!g || !g.email) return;
  const first = String(g.name || '').trim().split(/\s+/)[0];
  const lead = why === 'expired' ? 'The host did not answer your request in time.'
    : why === 'withdrawn' ? 'You withdrew your request.'
    : why === 'failed' ? 'Your request could not be turned into a booking.'
    : 'The host is not able to accept your request for these dates.';
  await send(g.email, `Your request for ${r.suite_name} was not booked`,
    `<p>${first ? 'Dear ' + esc(first) + ',' : 'Hello,'}</p>
     <p>${lead} Your request for <strong>${esc(r.suite_name)}</strong>, ${esc(nice(r.arrival))} – ${esc(nice(r.departure))}, has been closed.</p>
     <p><strong>Nothing has been charged.</strong> Your bank releases the held amount, usually within 5–7 working days.</p>
     ${why === 'withdrawn' ? '' : '<p><a href="https://aerva.in/index.html" style="color:#8a6c39;">See other homes for your dates</a>, or ask Arya to find some.</p>'}`);
}

async function closeRequest(sql, r, status, { by, note } = {}) {
  const done = await sql`UPDATE booking_requests SET status = ${status}, decided_at = now(), decided_by = ${String(by || status)}, decline_note = ${note ? String(note).slice(0, 500) : null}
                         WHERE id = ${r.id} AND status = 'pending' RETURNING id`;
  if (!done.length) return false;
  try { await require('./_booking-rules').releaseHolds(sql, { razorpayOrderId: r.razorpay_order_id, reason: 'closed' }); } catch (e) {}
  await informGuestEnded(sql, r, status === 'declined' ? 'declined' : status);
  await logAudit(sql, { action: 'booking_request_' + status, success: true, actorType: status === 'expired' ? 'system' : (status === 'withdrawn' ? 'guest' : 'host'),
    actorIdentifier: String(by || ''), targetType: 'listing', targetId: r.listing_id, metadata: { requestId: r.id } });
  return true;
}

async function decline(sql, { id, hostId, by, note }) {
  const r = await ownRequest(sql, id, hostId);
  if (r.status !== 'pending') throw Object.assign(new Error(closedText(r)), { isUserFacing: true, status: 409 });
  await closeRequest(sql, r, 'declined', { by, note });
  return { status: 'declined' };
}

async function withdraw(sql, { id, guestId }) {
  const r = (await sql`SELECT * FROM booking_requests WHERE id = ${Number(id) || 0} AND guest_id = ${guestId}`)[0];
  if (!r) throw Object.assign(new Error('This request was not found.'), { isUserFacing: true, status: 404 });
  if (r.status !== 'pending') throw Object.assign(new Error(closedText(r).replace('You already', 'The host already').replace('The guest withdrew', 'You withdrew')), { isUserFacing: true, status: 409 });
  await closeRequest(sql, r, 'withdrawn', { by: 'guest' });
  // The host is informed, so they do not answer a request that is gone.
  const h = await hostOf(sql, r.listing_id);
  if (h) await send(h.email, `Request withdrawn: ${r.suite_name}`, `<p>The guest withdrew their request for <strong>${esc(r.suite_name)}</strong>, ${esc(nice(r.arrival))} – ${esc(nice(r.departure))}. The dates are open again. Nothing for you to do.</p>`);
  return { status: 'withdrawn' };
}

// ---- The 15-minute job (get-listings.js) ----
async function sweep(sql, { deadlineMs = 4000 } = {}) {
  const t0 = Date.now(), out = { expired: 0, reminded: 0 };
  let due = [];
  try { due = await sql`SELECT * FROM booking_requests WHERE status = 'pending' AND expires_at <= now() ORDER BY expires_at LIMIT 25`; } catch (e) { return { skipped: 'not migrated' }; }
  for (const r of due) {
    if (Date.now() - t0 > deadlineMs) break;
    if (await closeRequest(sql, r, 'expired', { by: 'system' })) {
      out.expired++;
      const h = await hostOf(sql, r.listing_id);
      if (h) await send(h.email, `Request ended: ${r.suite_name}`, `<p>The request for <strong>${esc(r.suite_name)}</strong>, ${esc(nice(r.arrival))} – ${esc(nice(r.departure))}, ended because it was not answered within 24 hours. The dates are open again.</p><p>Answering requests quickly helps guests choose your home.</p>`);
    }
  }
  // One reminder to the host when 6 hours are left.
  try {
    const soon = await sql`UPDATE booking_requests SET reminded_at = now()
                           WHERE status = 'pending' AND reminded_at IS NULL AND expires_at <= now() + interval '6 hours' AND expires_at > now()
                           RETURNING *`;
    for (const r of soon) {
      const h = await hostOf(sql, r.listing_id);
      if (h) await send(h.email, `Answer by ${whenIst(r.expires_at)}: request for ${r.suite_name}`, `<p>A booking request for <strong>${esc(r.suite_name)}</strong>, ${esc(nice(r.arrival))} – ${esc(nice(r.departure))}, ends at <strong>${esc(whenIst(r.expires_at))}</strong>.</p><p><a href="https://aerva.in/host-dashboard.html#requests" style="color:#8a6c39;">Accept or decline</a></p>`);
      out.reminded++;
    }
  } catch (e) { /* reminder is best effort */ }
  return out;
}

// ---- Lists ----
const view = (r, forHost) => {
  const nights = Math.round((new Date(day(r.departure)) - new Date(day(r.arrival))) / 864e5);
  const base = { id: r.id, status: r.status, listingId: r.listing_id, suite: r.suite_name, arrival: day(r.arrival), departure: day(r.departure),
    nights, guests: r.guests, createdAt: r.created_at, expiresAt: r.expires_at, decidedAt: r.decided_at };
  if (forHost) return Object.assign(base, { guestFirstName: r.guest_first_name || 'Guest', payout: r.host_payout != null ? Number(r.host_payout) : null, guestId: r.guest_id });
  return Object.assign(base, { amount: r.amount != null ? Number(r.amount) : null, currency: r.currency, bookingOrderId: r.booking_order_id });
};
async function listForHost(sql, hostId) {
  try {
    const rows = await sql`SELECT * FROM booking_requests WHERE host_id = ${hostId} AND (status = 'pending' OR decided_at > now() - interval '7 days') ORDER BY (status = 'pending') DESC, expires_at LIMIT 50`;
    return rows.map(r => view(r, true));
  } catch (e) { return []; }
}
async function listForGuest(sql, guestId) {
  try {
    const rows = await sql`SELECT * FROM booking_requests WHERE guest_id = ${guestId} AND (status = 'pending' OR decided_at > now() - interval '14 days') ORDER BY created_at DESC LIMIT 20`;
    return rows.map(r => view(r, false));
  } catch (e) { return []; }
}

// ---- The bell (guest-auth.js) ----
async function bellNotifications(sql, { guestId, hostId = null }) {
  const out = [];
  try {
    if (hostId) {
      const rows = await sql`SELECT * FROM booking_requests WHERE host_id = ${hostId} AND status = 'pending' AND expires_at > now() ORDER BY expires_at LIMIT 5`;
      rows.forEach(r => out.push({ id: 'breq-host:' + r.id, kind: 'action', title: `Booking request: ${r.suite_name}, ${nice(r.arrival)} – ${nice(r.departure)}`,
        body: `Answer by ${whenIst(r.expires_at)}. If you do not answer, the request ends and the dates open again.`, href: 'host-dashboard.html#requests' }));
    }
    const mine = await sql`SELECT * FROM booking_requests WHERE guest_id = ${guestId} AND (status = 'pending' OR decided_at > now() - interval '3 days') ORDER BY created_at DESC LIMIT 3`;
    mine.forEach(r => {
      const t = r.status === 'pending' ? { title: `Request sent: ${r.suite_name}`, body: `The host has until ${whenIst(r.expires_at)} to answer. Your payment is held, not taken.` }
        : r.status === 'accepted' ? { title: `Request accepted: ${r.suite_name}`, body: 'Your booking is confirmed.' }
        : { title: `Request not booked: ${r.suite_name}`, body: 'Nothing has been charged. Your bank releases the held amount, usually within 5–7 working days.' };
      out.push(Object.assign({ id: 'breq:' + r.id + ':' + r.status, kind: r.status === 'pending' ? 'info' : 'update', href: 'index.html?view=bookings' }, t));
    });
  } catch (e) { /* before the migration */ }
  return out;
}

module.exports = { REQUEST_HOURS, AUTH_MINUTES, requestModeFor, createFromPayment, accept, decline, withdraw, sweep, listForHost, listForGuest, bellNotifications };
