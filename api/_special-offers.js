// /api/_special-offers.js — a host's special offer, sent in Messages. Not an endpoint.
//
// Owner, 16 Dec 2026: "host can send special offer based on percentage and
// it can't lower the percentage less 20% and special offers can be send only
// via messages." Decided with the owner the same night:
//   • up to 20% off the stay price (1–20, whole numbers);
//   • for fixed dates and guests, which the host sets in the offer;
//   • open for 24 hours; the dates are not held until the guest pays;
//   • only from a conversation with that guest about that home (Messages);
//     one open offer per conversation (a new one replaces the old);
//   • design: Option A (quick chips; a card in the chat with "Book with this offer").
//
// The discount is on the room price (nightly rate and extra guests), as every
// discount on Aerva is: never on add-ons, pets, deposit, GST or fees. If the
// home already has a bigger discount for those dates, the guest gets that one
// (discounts never stack). Checkout re-checks everything on the server
// (create-order.js → _pricing.js priceStay): the guest it was sent to, the
// home, the exact dates and guests, that it is still open and not expired.
//
// Needs migrations/2026-12-16-01-special-offers.sql. Until it has run, sending
// answers plainly that offers are not available yet; nothing else changes.

const MAX_PERCENT = 20;
const OPEN_HOURS = 24;
const userError = (message, status = 400) => Object.assign(new Error(message), { isUserFacing: true, status });
const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inr = (n) => '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN');
const isoOk = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
const day = (d) => (d instanceof Date ? d.toISOString() : String(d || '')).slice(0, 10);
function nice(iso) {
  const d = new Date(String(iso).slice(0, 10) + 'T00:00:00Z');
  return isNaN(d) ? String(iso) : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}
function guestsLine(o) {
  const a = Number(o.adults) || 0, c = Number(o.children) || 0, i = Number(o.infants) || 0;
  const parts = [`${a} ${a === 1 ? 'adult' : 'adults'}`];
  if (c) parts.push(`${c} ${c === 1 ? 'child' : 'children'}`);
  if (i) parts.push(`${i} ${i === 1 ? 'infant' : 'infants'}`);
  return parts.join(', ');
}

// The room price for these dates at the lowest nightly price of the last 30
// days (listing_price_history; migrations/2026-12-16-03). Without the history
// table, today's price.
async function priorPrice(sql, listingId, roomToday) {
  try {
    const r = (await sql`
      SELECT (SELECT nightly_rate FROM listings WHERE id = ${listingId}) AS now_rate,
             (SELECT min(nightly_rate) FROM listing_price_history WHERE listing_id = ${listingId} AND changed_at > now() - interval '30 days') AS min_rate,
             (SELECT nightly_rate FROM listing_price_history WHERE listing_id = ${listingId} AND changed_at <= now() - interval '30 days' ORDER BY changed_at DESC LIMIT 1) AS before_rate`)[0];
    const now = Number(r.now_rate) || 0;
    const lows = [now, Number(r.min_rate) || Infinity, Number(r.before_rate) || Infinity].filter(x => x > 0);
    const low = Math.min(...lows);
    return now > 0 && low < now ? Math.round(roomToday * low / now) : roomToday;
  } catch (e) { return roomToday; }
}
async function ready(sql) {
  try { await sql`SELECT 1 FROM special_offers LIMIT 1`; return true; } catch (e) { return false; }
}

// Closes offers whose 24 hours have passed (called before reading them).
async function expireOld(sql) {
  try { await sql`UPDATE special_offers SET status = 'expired' WHERE status = 'open' AND expires_at <= now()`; } catch (e) { /* not migrated */ }
}

// The host sends an offer in a conversation. conv: the conversations row.
async function sendOffer(sql, { conv, hostId, input }) {
  if (!(await ready(sql))) throw userError('Special offers are not available just yet. Please try again later.', 503);
  if (!conv || hostId == null || Number(conv.host_id) !== Number(hostId)) throw userError('Only the host of this home can send a special offer here.', 403);
  if (!conv.guest_id || !conv.listing_id) throw userError('A special offer can be sent only in a conversation with a guest about one of your homes.');
  const percent = Number(input && input.percent);
  if (!Number.isInteger(percent) || percent < 1 || percent > MAX_PERCENT) throw userError(`Choose a discount between 1% and ${MAX_PERCENT}%.`);
  const arrival = String((input && input.arrival) || ''), departure = String((input && input.departure) || '');
  if (!isoOk(arrival) || !isoOk(departure) || departure <= arrival) throw userError('Choose the check-in and check-out dates for this offer.');
  const adults = Math.max(1, Math.min(30, Math.floor(Number(input.adults) || 1)));
  const children = Math.max(0, Math.min(30, Math.floor(Number(input.children) || 0)));
  const infants = Math.max(0, Math.min(10, Math.floor(Number(input.infants) || 0)));
  const listing = (await sql`SELECT id, property_name, status, COALESCE(listing_type, 'stay') AS listing_type, timezone FROM listings WHERE id = ${conv.listing_id}`)[0];
  if (!listing || listing.listing_type !== 'stay') throw userError('Special offers are for stays.');
  if (listing.status !== 'approved') throw userError('This home is not live right now, so an offer cannot be booked. Please update the listing first.');
  // Priced exactly as checkout would price it: availability, capacity,
  // minimum stay and the price, so the host never offers what cannot be booked.
  const priced = await require('./_pricing').priceStay(sql, { listingId: listing.id, arrival, departure, guests: adults + children, adults, children, infants }, 0);
  if (priced.error) { const m = String(priced.error).replace(/^Stay 1: /, ''); throw userError(m.charAt(0).toUpperCase() + m.slice(1)); }
  const d = priced.detail;
  const roomBefore = Math.round((Number(d.roomPortion) || 0) + (Number(d.discountAmount) || 0));
  const offerOff = Math.round(roomBefore * percent / 100);
  const existingOff = Math.round(Number(d.discountAmount) || 0);
  const off = Math.max(offerOff, existingOff);
  const offerRoom = roomBefore - off;
  // The "was" price shown to the guest is the lowest the stay cost in the last
  // 30 days (Consumer Protection (E-Commerce) Rules, Rule 4(13), from 1 Jan
  // 2027): if the host raised the price in that time, the earlier, lower
  // price is the one compared with, and the saving shown is the real one.
  const usualShown = await priorPrice(sql, listing.id, roomBefore);
  const realPct = usualShown > 0 ? Math.max(1, Math.round((usualShown - offerRoom) / usualShown * 100)) : percent;
  if (offerRoom >= usualShown) throw userError('Your price for these dates was lower in the last 30 days, so this offer would not be a real saving for the guest. Please choose a bigger discount, up to 20%.');
  await expireOld(sql);
  // One open offer per conversation: the new one replaces the old.
  await sql`UPDATE special_offers SET status = 'replaced' WHERE conversation_id = ${conv.id} AND status = 'open'`;
  const row = (await sql`
    INSERT INTO special_offers (conversation_id, listing_id, host_id, guest_id, arrival, departure, adults, children, infants, percent, usual_price, offer_price, status, expires_at)
    VALUES (${conv.id}, ${listing.id}, ${conv.host_id}, ${conv.guest_id}, ${arrival}, ${departure}, ${adults}, ${children}, ${infants}, ${percent},
            ${usualShown}, ${offerRoom}, 'open', now() + (${OPEN_HOURS}::int || ' hours')::interval)
    RETURNING *`)[0];
  const nights = Number(d.nights) || 0;
  const text = `Special offer: ${realPct}% off ${listing.property_name} for ${nice(arrival)} – ${nice(departure)} (${nights} ${nights === 1 ? 'night' : 'nights'}, ${guestsLine(row)}). Stay price ${inr(offerRoom)} instead of ${inr(usualShown)}. Please book within ${OPEN_HOURS} hours.`;
  let msg = null;
  try {
    msg = (await sql`INSERT INTO messages (conversation_id, sender_type, original_text, display_text, was_redacted, offer_id)
                     VALUES (${conv.id}, 'host', ${text}, ${text}, false, ${row.id}) RETURNING id`)[0];
  } catch (e) {
    msg = (await sql`INSERT INTO messages (conversation_id, sender_type, original_text, display_text, was_redacted)
                     VALUES (${conv.id}, 'host', ${text}, ${text}, false) RETURNING id`)[0];
  }
  try { await sql`UPDATE conversations SET updated_at = now() WHERE id = ${conv.id}`; } catch (e) { /* column optional */ }
  try {
    await require('./_audit-log').logAudit(sql, { action: 'special_offer_sent', success: true, actorType: 'host', actorIdentifier: String(hostId), targetType: 'conversation', targetId: conv.id,
      metadata: { offerId: row.id, listingId: listing.id, percent, arrival, departure, usualPrice: usualShown, priceToday: roomBefore, offerPrice: offerRoom } });
  } catch (e) { /* audit is best-effort */ }
  // The guest hears about it by email too.
  try {
    const g = (await sql`SELECT email, name FROM guests WHERE id = ${conv.guest_id}`)[0];
    if (g && g.email && process.env.RESEND_API_KEY) {
      const first = String(g.name || '').trim().split(/\s+/)[0];
      const link = `https://aerva.in/index.html?${offerParams(row)}`;
      await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to: g.email, subject: `A special offer for ${listing.property_name}: ${realPct}% off`,
          html: `<div style="font-family:sans-serif; max-width:480px;"><h2 style="font-family:Georgia,serif; font-weight:400;">Your host has sent you a special offer</h2>
            <p>${first ? 'Dear ' + esc(first) + ',' : 'Hello,'}</p>
            <p><strong>${esc(listing.property_name)}</strong><br>${esc(nice(arrival))} – ${esc(nice(departure))} · ${esc(guestsLine(row))}</p>
            <p>Stay price: <strong>${esc(inr(offerRoom))}</strong> instead of ${esc(inr(usualShown))}${usualShown < roomBefore ? ' (the lowest price of the last 30 days)' : ''}. GST, the service fee and any deposit are added at checkout as usual.</p>
            <p>The offer is open for ${OPEN_HOURS} hours. The dates are not held until you book.</p>
            <p><a href="${link}" style="color:#8a6c39;">Book with this offer</a></p></div>` }) });
    }
  } catch (e) { console.error('special offer email failed:', e.message); }
  return { offerId: row.id, messageId: msg && msg.id, offer: view(row, listing.property_name, 'host') };
}

function offerParams(o) {
  return `listing=${o.listing_id}&arrival=${day(o.arrival)}&departure=${day(o.departure)}&adults=${o.adults}&children=${o.children}&infants=${o.infants}&offer=${o.id}`;
}

// What either side sees on the card.
function view(o, listingName, role) {
  const open = o.status === 'open' && new Date(o.expires_at).getTime() > Date.now();
  return {
    id: o.id, listingId: o.listing_id, listingName: listingName || null,
    arrival: day(o.arrival), departure: day(o.departure),
    adults: Number(o.adults) || 1, children: Number(o.children) || 0, infants: Number(o.infants) || 0,
    percent: Number(o.usual_price) > 0 ? Math.max(1, Math.round((Number(o.usual_price) - Number(o.offer_price)) / Number(o.usual_price) * 100)) : Number(o.percent),
    usualPrice: Math.round(Number(o.usual_price) || 0), offerPrice: Math.round(Number(o.offer_price) || 0),
    expiresAt: new Date(o.expires_at).toISOString(),
    status: open ? 'open' : o.status === 'open' ? 'expired' : o.status,
    bookLink: role === 'guest' && open ? `index.html?${offerParams(o)}` : null
  };
}

// The offers behind a list of messages, for the chat cards.
async function attach(sql, messages, role) {
  const ids = [...new Set((messages || []).map(m => Number(m.offer_id)).filter(Boolean))];
  if (!ids.length) return messages;
  let rows = [];
  try {
    await expireOld(sql);
    rows = await sql`SELECT so.*, l.property_name FROM special_offers so LEFT JOIN listings l ON l.id = so.listing_id WHERE so.id = ANY(${ids})`;
  } catch (e) { return messages; }
  const by = new Map(rows.map(r => [Number(r.id), r]));
  return messages.map(m => {
    const r = by.get(Number(m.offer_id));
    return r ? Object.assign({}, m, { offer: view(r, r.property_name, role) }) : m;
  });
}

async function withdrawOffer(sql, { offerId, hostId }) {
  if (!(await ready(sql))) throw userError('Special offers are not available just yet.', 503);
  const r = (await sql`UPDATE special_offers SET status = 'withdrawn' WHERE id = ${offerId} AND host_id = ${hostId} AND status = 'open' RETURNING *`)[0];
  if (!r) throw userError('This offer can no longer be withdrawn.', 409);
  try {
    await sql`INSERT INTO messages (conversation_id, sender_type, original_text, display_text, was_redacted)
              VALUES (${r.conversation_id}, 'host', 'I have withdrawn the special offer.', 'I have withdrawn the special offer.', false)`;
  } catch (e) { /* the card already shows it */ }
  try { await require('./_audit-log').logAudit(sql, { action: 'special_offer_withdrawn', success: true, actorType: 'host', actorIdentifier: String(hostId), targetType: 'conversation', targetId: r.conversation_id, metadata: { offerId } }); } catch (e) { /* best-effort */ }
  return { ok: true };
}

// The guest opening a "Book with this offer" link.
async function forGuest(sql, { offerId, guestId }) {
  if (!(await ready(sql))) throw userError('This offer could not be found.', 404);
  await expireOld(sql);
  const r = (await sql`SELECT so.*, l.property_name FROM special_offers so LEFT JOIN listings l ON l.id = so.listing_id WHERE so.id = ${offerId}`)[0];
  if (!r || Number(r.guest_id) !== Number(guestId)) throw userError('This offer could not be found.', 404);
  return view(r, r.property_name, 'guest');
}

// Checkout (create-order.js): the offer as it may be used by this guest, or an error.
async function forCheckout(sql, { offerId, guestId }) {
  if (!(await ready(sql))) return { error: 'This special offer is not available.' };
  await expireOld(sql);
  const r = (await sql`SELECT * FROM special_offers WHERE id = ${offerId}`)[0];
  if (!r || Number(r.guest_id) !== Number(guestId)) return { error: 'This special offer is not available for your account.' };
  if (r.status === 'used') return { error: 'This special offer has already been used.' };
  if (r.status !== 'open') return { error: r.status === 'expired' ? 'This special offer has expired. Please ask your host in Messages for a new one.' : 'This special offer is no longer available. Please check Messages for the latest one.' };
  return { offer: { id: r.id, listingId: r.listing_id, arrival: day(r.arrival), departure: day(r.departure), adults: Number(r.adults), children: Number(r.children), infants: Number(r.infants), percent: Number(r.percent) } };
}

// Booking confirmed: the offer is used (an offer that ran out while the guest
// was paying is still honoured: the price was fixed when the payment started).
async function markUsed(sql, { offerId, orderId }) {
  try {
    await sql`UPDATE special_offers SET status = 'used', used_order_id = ${orderId}, used_at = now() WHERE id = ${offerId} AND status IN ('open', 'expired')`;
    await sql`UPDATE orders SET special_offer_id = ${offerId} WHERE id = ${orderId}`;
  } catch (e) { console.error('special offer not marked used:', e.message); }
}

module.exports = { MAX_PERCENT, OPEN_HOURS, ready, sendOffer, withdrawOffer, attach, forGuest, forCheckout, markUsed, view };
