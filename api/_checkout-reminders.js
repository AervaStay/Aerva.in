// /api/_checkout-reminders.js — a booking started and not paid. Not an endpoint.
//
// Owner, 16 Dec 2026: "if guest forgot to take action before pending booking,
// send a notification and email reminding the guest to book it."
//
// A checkout that a signed-in guest started (create-order.js saved its cart)
// and did not pay gets ONE reminder, by email and in the bell, once it has
// been left for REMIND_AFTER_MINUTES, while:
//   • the stay is still ahead (check-in not passed),
//   • nothing in that cart was paid, and the guest has not booked the same
//     home for the same dates since,
//   • the dates are still free (checked the way checkout checks them).
// One reminder per guest per home and dates, never more than one a day per
// guest, and nothing for carts older than 3 days. The bell item stays for 3
// days or until booked. Group payments and gifts are left out (they have
// their own reminders).
//
// Needs migrations/2026-12-16-02-checkout-reminders.sql (checkout_carts.reminded_at).

const REMIND_AFTER_MINUTES = 45;
const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const day = (d) => String(d instanceof Date ? d.toISOString() : d || '').slice(0, 10);
const nice = (iso) => { const d = new Date(day(iso) + 'T00:00:00Z'); return isNaN(d) ? String(iso) : d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); };

function resumeLink(st) {
  const q = new URLSearchParams({ listing: String(st.listingId), arrival: day(st.arrival), departure: day(st.departure),
    adults: String(Number(st.adults) || Number(st.guests) || 1), children: String(Number(st.children) || 0), infants: String(Number(st.infants) || 0) });
  if (st.specialOfferId) q.set('offer', String(st.specialOfferId));
  return 'index.html?' + q.toString();
}

async function due(sql, { limit = 20 } = {}) {
  try {
    return await sql`
      SELECT c.id, c.guest_id, c.payload, c.razorpay_order_id, c.created_at
      FROM checkout_carts c
      WHERE c.guest_id IS NOT NULL AND c.reminded_at IS NULL
        AND c.created_at < now() - (${REMIND_AFTER_MINUTES}::int || ' minutes')::interval
        AND c.created_at > now() - interval '3 days'
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE c.razorpay_order_id IS NOT NULL AND o.razorpay_order_id = c.razorpay_order_id)
      ORDER BY c.created_at
      LIMIT ${limit}`;
  } catch (e) { return []; }
}

async function sendDue(sql, { deadlineMs = 4000 } = {}) {
  const t0 = Date.now();
  const out = { checked: 0, reminded: 0, skipped: 0 };
  for (const c of await due(sql)) {
    if (Date.now() - t0 > deadlineMs) break;
    out.checked++;
    const p = (typeof c.payload === 'string' ? (() => { try{ return JSON.parse(c.payload); }catch(e){ return {}; } })() : c.payload) || {};
    const st = (p.stays || [])[0];
    // Mark first, so a slow email never makes a second reminder.
    const claimed = await sql`UPDATE checkout_carts SET reminded_at = now() WHERE id = ${c.id} AND reminded_at IS NULL RETURNING id`;
    if (!claimed.length) continue;
    try {
      if (!st || p.group || p.gift || (p.stays || []).some(s => s.includedWithExperienceId)) { out.skipped++; continue; }
      if (day(st.arrival) <= new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10)) { out.skipped++; continue; }
      // Booked since (in another checkout), or already reminded for this stay.
      const since = await sql`SELECT 1 FROM orders WHERE guest_id = ${c.guest_id} AND listing_id = ${st.listingId} AND arrival = ${day(st.arrival)} AND status = 'paid' LIMIT 1`;
      if (since.length) { out.skipped++; continue; }
      const again = await sql`SELECT 1 FROM checkout_carts WHERE guest_id = ${c.guest_id} AND id <> ${c.id} AND reminded_at > now() - interval '1 day' AND reminded_note IS NOT NULL LIMIT 1`;
      if (again.length) { out.skipped++; continue; }
      // Still free? Priced exactly as checkout prices it.
      const priced = await require('./_pricing').priceStay(sql, { listingId: st.listingId, roomId: st.roomId || null, arrival: day(st.arrival), departure: day(st.departure),
        guests: Number(st.guests) || 1, adults: Number(st.adults) || Number(st.guests) || 1, children: Number(st.children) || 0, infants: Number(st.infants) || 0 }, 0);
      if (priced.error) { out.skipped++; continue; }
      const g = (await sql`SELECT email, name FROM guests WHERE id = ${c.guest_id}`)[0];
      if (!g || !g.email) { out.skipped++; continue; }
      const link = 'https://aerva.in/' + resumeLink(st);
      const note = `Finish booking ${st.suite}: ${nice(st.arrival)} – ${nice(st.departure)}`;
      await sql`UPDATE checkout_carts SET reminded_note = ${JSON.stringify({ title: note, href: resumeLink(st), listing: st.suite })} WHERE id = ${c.id}`;
      if (process.env.RESEND_API_KEY) {
        const first = String(g.name || '').trim().split(/\s+/)[0];
        await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to: g.email, subject: `Your stay at ${st.suite} is not booked yet`,
            html: `<div style="font-family:sans-serif; max-width:480px;"><h2 style="font-family:Georgia,serif; font-weight:400;">You did not finish your booking</h2>
              <p>${first ? 'Dear ' + esc(first) + ',' : 'Hello,'}</p>
              <p>You started booking <strong>${esc(st.suite)}</strong> for ${esc(nice(st.arrival))} – ${esc(nice(st.departure))}, but the payment was not completed, so nothing has been charged and the dates are not held for you.</p>
              <p>The dates are still free right now. Homes for these dates can be booked by someone else at any time.</p>
              <p><a href="${link}" style="color:#8a6c39;">Finish your booking</a></p>
              <p style="font-size:13px; color:#6e675d;">If you have changed your plans, you can ignore this email. We will not remind you again about this stay.</p></div>` }) });
      }
      try { await require('./_audit-log').logAudit(sql, { action: 'checkout_reminder_sent', success: true, actorType: 'system', targetType: 'listing', targetId: st.listingId, metadata: { cartId: c.id, guestId: c.guest_id } }); } catch (e) { /* best-effort */ }
      out.reminded++;
    } catch (e) {
      console.error('checkout reminder failed:', c.id, e.message);
    }
  }
  return out;
}

// The bell (guest-auth.js): reminders from the last 3 days that are still not booked.
async function bellNotifications(sql, guestId) {
  try {
    const rows = await sql`
      SELECT c.id, c.reminded_note, c.reminded_at, c.payload->'stays'->0->>'listingId' AS listing_id, c.payload->'stays'->0->>'arrival' AS arrival
      FROM checkout_carts c
      WHERE c.guest_id = ${guestId} AND c.reminded_note IS NOT NULL AND c.reminded_at > now() - interval '3 days'
      ORDER BY c.reminded_at DESC LIMIT 3`;
    const out = [];
    for (const r of rows) {
      const booked = await sql`SELECT 1 FROM orders WHERE guest_id = ${guestId} AND listing_id = ${Number(r.listing_id) || 0} AND arrival = ${day(r.arrival)} AND status = 'paid' LIMIT 1`;
      if (booked.length) continue;
      const n = typeof r.reminded_note === 'string' ? JSON.parse(r.reminded_note) : r.reminded_note;
      out.push({ id: 'resume:' + r.id, kind: 'action', title: n.title, body: 'The dates were still free when we checked. They are not held until you pay.', href: n.href });
    }
    return out;
  } catch (e) { return []; }
}

module.exports = { REMIND_AFTER_MINUTES, sendDue, bellNotifications, resumeLink };
