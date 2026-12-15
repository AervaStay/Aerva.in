// The Aerva mark on every email (api/_email-shell.js, owner 14 Nov 2026):
// requiring it brands everything this process sends.
require('./_email-shell');
// /api/_stay-disputes.js — a guest is unhappy during a stay. Not an endpoint.
//
//   1. During the stay window — from check-in until 10 AM (property's clock)
//      on the day after check-in (_booking-rules.js stayWindowEndMs) — the
//      guest reports the problem with evidence — at least one photo or
//      document — in My Bookings. It appears in the booking's thread. A
//      change the guest asked for in that window and the host declined (or
//      did not answer) can be taken to Aerva this way within
//      DECLINED_GRACE_HOURS of that, counted from the day it was asked.
//   2. The host answers with their justification and any evidence.
//   3. Aerva decides. The host's account is given more weight: the guest is
//      refunded only when their evidence stands and the host cannot justify.
//   4. Refund decided → every night after the check-in night is refunded
//      (booking price and GST; Aerva's service fee is never refunded). The
//      check-in night is always kept.
//      The host is paid for the nights already used, less Aerva's commission
//      on those nights. The security deposit is not part of this.
//   While a dispute is open, the host's payout for the booking is held
//   (_payouts.js), so nothing is paid out that may have to be refunded.
//   Payouts go the day after check-in, so a problem reported later in the
//   stay may come after the payout: then what the host (and co-hosts) are
//   no longer owed is deducted from their next payout (settleAfterPayout).
//   One open dispute per booking; every step moves the status forward with a
//   guarded update, so nothing is decided or refunded twice.

const { refundAcrossPayments } = require('./_refunds');
const { returnValue, postThreadMessage } = require('./_cancellations');
const { logAudit } = require('./_audit-log');
const { dateStr, paidByOrderRow, stayWindowEndMs, localDateAt } = require('./_booking-rules');

const REASONS = {
  not_as_described: 'Not as described in the listing',
  unsafe: 'Unsafe or not working (water, power, locks, etc.)',
  not_clean: 'Not clean',
  no_access: 'Could not get in',
  host_conduct: 'Host behaviour',
  other: 'Something else',
  // Aerva's check-in promise (_checkin-promise.js): urgent, decided by Aerva
  // in Admin → Approvals → Check-in promise; rebook first, refund otherwise.
  arrival_fake: 'On arrival: the property does not exist (fake listing)',
  arrival_failed: 'On arrival: not as listed, or not available'
};
const MAX_FILES = 8;
const userError = (message, status = 400) => Object.assign(new Error(message), { isUserFacing: true, status });
const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inr = (n) => '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN');

async function email(to, subject, html) {
  if (!process.env.RESEND_API_KEY || !to) return;
  try {
    await fetch('https://api.resend.com/emails', { method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to, subject, html: `<div style="font-family:sans-serif; max-width:480px;">${html}</div>` }) });
  } catch (err) { console.error('dispute email failed:', err.message); }
}
function cleanFiles(list) {
  return (Array.isArray(list) ? list : []).map(String)
    .filter(u => /^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\//i.test(u) && u.length <= 600).slice(0, MAX_FILES);
}
async function loadOrder(sql, orderId) {
  return (await sql`
    SELECT o.*, l.host_id, l.property_name, l.timezone,
           (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), 'Asia/Kolkata'))::date AS local_today
    FROM orders o JOIN listings l ON l.id = o.listing_id WHERE o.id = ${orderId}`)[0] || null;
}
async function hostEmail(sql, hostId) {
  const r = (await sql`SELECT email FROM guests WHERE host_id = ${hostId} ORDER BY id LIMIT 1`)[0];
  return r && r.email;
}

async function raiseDispute(sql, { orderId, guestId, reason, details, evidence }) {
  const o = await loadOrder(sql, orderId);
  // The guest staying on a gift (its accepted recipient) may report a problem
  // ON ARRIVAL too — they are the one at the door (owner, 11 Nov 2026). The
  // report is the booking's: the person who paid is told, chooses any new
  // place and receives any refund, as if they had reported it themselves.
  let byRecipient = false;
  if (o && o.guest_id !== guestId) {
    const role = await require('./_gifts').sharedRole(sql, guestId, orderId);
    if (role !== 'recipient') throw userError('Booking not found.', 404);
    if (!require('./_checkin-promise').isArrivalReason(reason)) throw userError('As the guest staying, you can report a problem on arrival (the place does not exist, is not as listed or is not available). For anything else, ask the person who booked to report it.', 403);
    byRecipient = true;
  }
  const reporterId = guestId;
  if (byRecipient) guestId = o.guest_id;
  if (!o || o.guest_id !== guestId) throw userError('Booking not found.', 404);
  if (o.status !== 'paid' || (o.order_type || 'stay') !== 'stay') throw userError('Only a confirmed stay can be reported.');
  const today = dateStr(o.local_today), arrival = dateStr(o.arrival), departure = dateStr(o.departure);
  if (today < arrival) throw userError('You can report a problem once your stay has started. Before check-in, message your host or request a cancellation.');
  if (today >= departure) throw userError('This stay has ended.');
  // In the stay window: counted from today. After it: only a change asked
  // for in time that the host declined or did not answer, counted from the
  // day it was asked.
  let raisedOn = today;
  if (Date.now() >= stayWindowEndMs(arrival, o.timezone)) {
    const { DECLINED_GRACE_HOURS } = require('./_booking-changes');
    let ch = null;
    try {
      ch = (await sql`SELECT created_at FROM booking_changes WHERE order_id = ${orderId} AND status IN ('declined', 'expired') AND decided_at IS NOT NULL
                        AND decided_at > now() - make_interval(hours => ${DECLINED_GRACE_HOURS}) ORDER BY id DESC LIMIT 1`)[0] || null;
    } catch (e) { ch = null; }
    if (!ch || new Date(ch.created_at).getTime() >= stayWindowEndMs(arrival, o.timezone)) {
      throw userError('Problems with a stay can be reported until 10 AM on the day after check-in.');
    }
    raisedOn = localDateAt(ch.created_at, o.timezone);
  }
  if (!REASONS[reason]) throw userError('Choose what the problem is.');
  const CP = require('./_checkin-promise');
  const onArrival = CP.isArrivalReason(reason);
  if (onArrival && !(await CP.ready(sql))) throw userError(CP.NOT_READY, 503);
  const files = cleanFiles(evidence);
  if (!files.length) throw userError('Please add at least one photo or document as evidence.');
  let text = String(details || '').trim().slice(0, 2000);
  if (text.length < 10) throw userError('Please describe the problem in a few words.');
  if (byRecipient) text = ('Reported by the guest staying (gift recipient). ' + text).slice(0, 2000);
  let row;
  try {
    row = (await sql`INSERT INTO stay_disputes (order_id, guest_id, raised_date, reason, details, evidence)
                     VALUES (${orderId}, ${guestId}, ${raisedOn}, ${reason}, ${text}, ${JSON.stringify(files)}) RETURNING *`)[0];
  } catch (err) {
    if (/idx_stay_disputes_open|duplicate key/.test(err.message)) throw userError('You have already reported a problem on this stay. Aerva is looking into it.', 409);
    throw err;
  }
  await logAudit(sql, { action: 'stay_dispute_raised', success: true, actorType: 'guest', actorIdentifier: String(reporterId), targetType: 'order', targetId: orderId,
    metadata: { disputeId: row.id, reason, files: files.length, ...(byRecipient ? { byGiftRecipient: true } : {}) } });
  await postThreadMessage(sql, orderId, 'guest', `I have reported a problem with this stay to Aerva: ${REASONS[reason]}. ${text}`);
  // On arrival: Aerva's check-in promise takes it from here (urgent requests, holds, emails).
  if (onArrival) {
    let report;
    try { report = await CP.openReport(sql, { dispute: row, order: o }); }
    catch (err) {
      // Nothing half made: without its report, the dispute row goes too.
      const made = await sql`SELECT 1 FROM checkin_reports WHERE dispute_id = ${row.id}`.catch(() => []);
      if (!made.length) await sql`DELETE FROM stay_disputes WHERE id = ${row.id}`;
      throw err;
    }
    row.checkinReportId = report.id;
    return row;
  }
  await email(await hostEmail(sql, o.host_id), `A guest reported a problem at ${o.property_name}`,
    `<h2 style="font-family:Georgia,serif;">A guest reported a problem</h2><p><strong>${esc(o.property_name)}</strong></p><p>${esc(REASONS[reason])}: ${esc(text)}</p>
     <p>Please reply in Messages with your side and any photos. Aerva decides; part of your payout for this booking is held until then.</p>
     <p><a href="https://aerva.in/index.html?view=messages" style="color:#8a6c39;">Open Messages</a></p>`);
  await email(process.env.ADMIN_ALERT_EMAIL || 'hello@aerva.in', `Stay dispute #${row.id}: ${o.property_name}`, `<p>${esc(REASONS[reason])}: ${esc(text)}</p><p>Review it in Admin → Stay disputes.</p>`);
  return row;
}

async function respondDispute(sql, { disputeId, hostId, response, evidence }) {
  const d = (await sql`SELECT d.*, l.host_id FROM stay_disputes d JOIN orders o ON o.id = d.order_id JOIN listings l ON l.id = o.listing_id WHERE d.id = ${disputeId}`)[0];
  if (!d || d.host_id !== hostId) throw userError('Not found.', 404);
  const text = String(response || '').trim().slice(0, 2000);
  if (text.length < 10) throw userError('Please explain your side in a few words.');
  const done = await sql`UPDATE stay_disputes SET host_response = ${text}, host_evidence = ${JSON.stringify(cleanFiles(evidence))}, host_responded_at = now(), status = 'host_responded'
                         WHERE id = ${disputeId} AND status IN ('open', 'host_responded') AND decided_at IS NULL RETURNING id`;
  if (!done.length) throw userError('Aerva has already decided this.', 409);
  await postThreadMessage(sql, d.order_id, 'host', `I have replied to the reported problem: ${text}`);
  return { ok: true };
}

// Aerva's decision. refund: true → the nights from the day it was raised to
// check-out come back; the host keeps the nights used.
async function decideDispute(sql, razorpay, { disputeId, refund, note = '', adminLabel = 'admin' }) {
  const kind = (await sql`SELECT reason FROM stay_disputes WHERE id = ${disputeId}`)[0];
  if (kind && require('./_checkin-promise').isArrivalReason(kind.reason)) throw userError('A report made on arrival is decided in Admin → Approvals → Check-in promise.', 409);
  const claim = await sql`UPDATE stay_disputes SET decided_at = now(), decided_by = ${adminLabel}, decision_note = ${String(note).slice(0, 1000) || null}
                          WHERE id = ${disputeId} AND status IN ('open', 'host_responded') AND decided_at IS NULL RETURNING *`;
  if (!claim.length) throw userError('This dispute has already been decided.', 409);
  const d = claim[0];
  const o = await loadOrder(sql, d.order_id);
  const unclaim = async () => sql`UPDATE stay_disputes SET decided_at = NULL, decided_by = NULL WHERE id = ${disputeId} AND status IN ('open', 'host_responded')`;
  if (!refund) {
    await sql`UPDATE stay_disputes SET status = 'no_refund' WHERE id = ${disputeId}`;
    await logAudit(sql, { action: 'stay_dispute_decided', success: true, actorType: 'admin', actorIdentifier: adminLabel, targetType: 'order', targetId: d.order_id, metadata: { disputeId, refund: false } });
    await postThreadMessage(sql, d.order_id, 'host', 'Aerva has reviewed the reported problem and decided that no refund is due.');
    await email(o.guest_email, `Your report about ${o.property_name}`, `<h2 style="font-family:Georgia,serif;">Aerva has reviewed your report</h2><p>After reviewing both sides, no refund is due for this stay.</p>${note ? `<p>${esc(note)}</p>` : ''}`);
    return { refunded: false };
  }
  try {
    const nights = Math.max(1, Number(o.nights) || 1);
    // Counted from check-in: the check-in night is kept, every night after it is refunded.
    const departure = new Date(dateStr(o.departure) + 'T00:00:00Z'), raised = new Date(dateStr(o.arrival) + 'T00:00:00Z');
    // Nights an earlier upheld report on this stay already refunded (always
    // the last nights of the stay) are never refunded again.
    let before = 0;
    try { before = Number((await sql`SELECT COALESCE(SUM(nights_refunded), 0)::int AS n FROM stay_disputes WHERE order_id = ${o.id} AND status = 'refunded' AND id <> ${disputeId}`)[0].n) || 0; } catch (e) { before = 0; }
    before = Math.min(nights, before);
    // The check-in night is kept: refunded from the next night on.
    const refundNights = Math.max(0, Math.min(nights, Math.max(0, Math.round((departure - raised) / 86400000) - 1)) - before);
    if (!refundNights) throw userError('There are no nights left to refund after the day this was raised.');
    const share = refundNights / nights;
    // What the guest actually paid for this row (allocatePaid): the part of
    // the booking price paid by coupon comes back as a coupon; cash never
    // reaches the security deposit, which is settled on its own.
    const paid = (await paidByOrderRow(sql, o.razorpay_order_id))[o.id] || { paid: Math.round(Number(o.total) || 0), couponAbsorbed: 0 };
    const subtotal = Math.round(Number(o.subtotal) || 0);
    const absorbed = Math.max(0, Math.min(subtotal, Math.round(Number(paid.couponAbsorbed) || 0)));
    const couponBack = Math.round(absorbed * share);
    const bookingCash = Math.round((subtotal - absorbed) * share);
    const gstBack = Math.round(Number(o.gst) * share);
    const feeBack = 0;   // Aerva's service fee is never refunded
    const cashCap = Math.max(0, Math.round(Number(paid.paid) || 0) - Math.round(Number(o.deposit_amount) || 0));
    const cash = Math.min(bookingCash + gstBack + feeBack, cashCap);
    // Paid partly with Aerva credit: what the card cannot take goes back onto the credit.
    const creditBack = Math.min(Math.max(0, Math.round(Number(paid.creditUsed) || 0)), Math.max(0, bookingCash + gstBack + feeBack - cash));
    const total = cash + couponBack + creditBack;
    // The host keeps the nights used. The booking's commission and payout
    // now cover the nights not yet refunded (an earlier upheld report may
    // have reduced them): they shrink to the nights still kept.
    const kept = (nights - before - refundNights) / (nights - before);
    // The free cancellation add-on (_pricing.js) is not refunded here: the
    // host keeps it whole (less its commission); only the stay part shrinks.
    const fc = require('./_pricing').addOnOf(o);
    const fcKeep = fc.refunded ? { fee: 0, commission: 0 } : fc;
    const stayCommission = Math.max(0, Number(o.commission_amount) - fcKeep.commission);
    const stayPayout = Math.max(0, Number(o.payout_amount) - (fcKeep.fee - fcKeep.commission));
    const commissionKept = Math.round(stayCommission * kept) + fcKeep.commission;
    const hostPayout = Math.max(0, Math.round((stayPayout + stayCommission) * kept) - Math.round(stayCommission * kept)) + (fcKeep.fee - fcKeep.commission);
    // Cash as far as the booking's payments allow; the coupon part (and any
    // cash no payment has left) comes back as a coupon.
    const r = await refundAcrossPayments(sql, razorpay, { orderId: o.id, amountInr: cash, kindBase: `dispute-${disputeId}` });
    r.shortfallInr = (r.shortfallInr || 0) + couponBack + creditBack;
    let back = { credit: 0, coupon: 0 };
    if (r.shortfallInr > 0) back = await returnValue(sql, { razorpayOrderId: o.razorpay_order_id, amount: r.shortfallInr, sourceOrderId: o.id, guestEmail: o.guest_email, suiteName: o.suite_name, coupon: true });
    await sql`UPDATE orders SET commission_amount = ${commissionKept}, payout_amount = ${hostPayout} WHERE id = ${o.id}`;
    try { await sql`UPDATE order_cohost_shares SET amount = round(${hostPayout}::numeric * percent / 100) WHERE order_id = ${o.id}`; } catch (e) { /* none */ }
    // Paid out already (payouts go the day after check-in): what the host
    // and co-hosts are no longer owed comes off their next payout.
    const settled = await require('./_payouts').settleAfterPayout(sql, o.id, { reason: 'A problem the guest reported was upheld after the payout was sent' });
    await sql`UPDATE stay_disputes SET status = 'refunded', nights_refunded = ${refundNights}, refund_amount = ${total} WHERE id = ${disputeId}`;
    await logAudit(sql, { action: 'stay_dispute_decided', success: true, actorType: 'admin', actorIdentifier: adminLabel, targetType: 'order', targetId: o.id,
      metadata: { disputeId, refund: true, refundNights, total, hostPayout } });
    const nightsUsed = nights - before - refundNights;
    // Each side reads only its own money (16 Dec 2026): the guest is never told what the host is paid.
    await postThreadMessage(sql, o.id, 'system', `Aerva has reviewed the reported problem and decided in the guest’s favour: ${refundNights} night${refundNights === 1 ? '' : 's'} refunded (${inr(total)}). You are paid for the ${nightsUsed} night${nightsUsed === 1 ? '' : 's'} used.`, { audience: 'host' });
    await postThreadMessage(sql, o.id, 'system', `Aerva has reviewed the problem you reported and decided in your favour: ${refundNights} night${refundNights === 1 ? '' : 's'} refunded (${inr(total)}).`, { audience: 'guest' });
    await email(o.guest_email, `Refund for your stay at ${o.property_name}`,
      `<h2 style="font-family:Georgia,serif;">Your report was upheld</h2><p>${refundNights} night${refundNights === 1 ? '' : 's'}, after the day you reported the problem, to check-out, are refunded: <strong>${inr(total)}</strong>${back.credit ? ` (${inr(back.credit)} of it back on your Aerva credit)` : ''}${back.coupon ? ` (${inr(back.coupon)} of it as a coupon)` : ''}.</p>${note ? `<p>${esc(note)}</p>` : ''}`);
    await email(await hostEmail(sql, o.host_id), `Decision on the reported problem at ${o.property_name}`,
      `<h2 style="font-family:Georgia,serif;">Aerva’s decision</h2><p>The guest’s report was upheld. ${refundNights} night${refundNights === 1 ? '' : 's'} were refunded to the guest. You are paid for the ${nightsUsed} night${nightsUsed === 1 ? '' : 's'} used: ${inr(hostPayout)} after Aerva’s commission${settled.hostRecovered > 0 ? `. Your payout for this booking had already been sent, so the ${inr(settled.hostRecovered)} no longer owed will be deducted from your next payout` : ', on the usual payout day'}.</p>${note ? `<p>${esc(note)}</p>` : ''}`);
    return { refunded: true, refundNights, total, hostPayout };
  } catch (err) {
    await unclaim();
    throw err;
  }
}

// For the thread card and admin.
async function openDisputeFor(sql, orderId) {
  try { return (await sql`SELECT * FROM stay_disputes WHERE order_id = ${orderId} AND status IN ('open', 'host_responded') ORDER BY id DESC LIMIT 1`)[0] || null; }
  catch (e) { return null; }
}
async function disputesForAdmin(sql, { status = 'open' } = {}) {
  try {
    return await sql`
      SELECT d.*, o.suite_name, o.arrival, o.departure, o.nights, o.subtotal, o.gst, o.guest_service_fee, o.guest_email,
             g.name AS guest_name, h.name AS host_name
      FROM stay_disputes d JOIN orders o ON o.id = d.order_id JOIN listings l ON l.id = o.listing_id
      LEFT JOIN guests g ON g.id = d.guest_id LEFT JOIN hosts h ON h.id = l.host_id
      WHERE (${status} = 'all' OR (${status} = 'open' AND d.status IN ('open', 'host_responded')))
        AND d.reason NOT IN ('arrival_fake', 'arrival_failed')   -- Admin → Approvals → Check-in promise
      ORDER BY d.raised_at DESC LIMIT 100`;
  } catch (e) { return []; }
}

module.exports = { REASONS, raiseDispute, respondDispute, decideDispute, openDisputeFor, disputesForAdmin };
