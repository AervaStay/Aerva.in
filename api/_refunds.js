// /api/_refunds.js — every refund goes through here. Not an endpoint.
//
// No double refunds, ever:
//   • one refund per booking per purpose (refunds table, unique), claimed
//     atomically, so double-clicks and retries cannot create a second;
//   • before creating one, Razorpay is asked what has ACTUALLY happened:
//     an existing refund for this booking and purpose (tagged in its notes)
//     is adopted instead of creating another, and nothing is refunded
//     beyond what the payment has left;
//   • status is then tracked from Razorpay (pending → processed / failed).
// A FAILED refund is retried by an admin (Admin → Payouts → Refunds),
// through the same checks — or, when Razorpay refused it because Aerva's
// balance was too low, automatically every hour until it goes
// (retryLowBalance below; owner, 22 Nov 2026: "Retry until it goes"). A
// super admin is emailed the first time a refund fails for that reason,
// and again when it finally goes through.
//   kind: 'cancellation' | 'deposit' | 'deposit_dispute'
//         | 'cancellation:<payment>' | 'change-<id>:<payment>' | 'dispute-<id>:<payment>'
//         | 'change-pay-<id>'   (allowed by sql/migration_refund_kinds.sql)

const ACTIVE = ['pending', 'processed'];

async function razorpayRefundsFor(razorpay, paymentId) {
  try {
    if (razorpay.payments && typeof razorpay.payments.fetchMultipleRefund === 'function') {
      const r = await razorpay.payments.fetchMultipleRefund(paymentId, { count: 100 });
      return (r && r.items) || [];
    }
  } catch (e) { /* fall through: rely on the payment's refunded amount */ }
  return [];
}

// Refund amountSubunit (paise, or the charge currency's subunit) of a
// payment for one booking and purpose. Returns { id, status, adopted, amount }
// (amount: the subunits actually refunded, or adopted).
// Throws a user-facing error if it cannot be done safely.
// The row's amount is the amount of record: a retry of a row where nothing
// was refunded yet may correct it (checked with Razorpay first); once
// something WAS refunded, a different amount is refused, never added.
async function safeRefund(sql, razorpay, { orderId, paymentId, amountSubunit, kind }) {
  if (!paymentId) throw Object.assign(new Error('No payment is recorded for this booking, so it cannot be refunded automatically.'), { isUserFacing: true, status: 400 });
  const amount = Math.round(Number(amountSubunit) || 0);
  if (amount <= 0) return { id: null, status: 'processed', adopted: false, nothing: true, amount: 0 };
  const key = `${kind}:${orderId}`;
  // 1. The one row for this booking and purpose.
  let row = (await sql`
    INSERT INTO refunds (order_id, kind, razorpay_payment_id, amount, status)
    VALUES (${orderId}, ${kind}, ${paymentId}, ${amount}, 'new')
    ON CONFLICT (order_id, kind) DO NOTHING RETURNING *
  `)[0];
  if (!row) row = (await sql`SELECT * FROM refunds WHERE order_id = ${orderId} AND kind = ${kind}`)[0];
  if (ACTIVE.includes(row.status) && row.razorpay_refund_id) {
    if (Number(row.amount) !== amount) {
      throw Object.assign(new Error(`A refund of a different amount has already been made for this booking (${kind}). Nothing more was refunded — please check Admin → Refunds.`), { isUserFacing: true, status: 409 });
    }
    return { id: row.razorpay_refund_id, status: row.status, adopted: true, amount: Number(row.amount) };
  }
  // 2. Claim it (only one request at a time may create the refund).
  const claimed = await sql`UPDATE refunds SET status = 'creating', attempts = attempts + 1, last_checked_at = now()
                            WHERE id = ${row.id} AND (status IN ('new', 'failed')
                              -- stuck mid-way (e.g. a timeout): retryable after 10 minutes; Razorpay is re-checked first
                              OR (status = 'creating' AND last_checked_at < now() - interval '10 minutes')) RETURNING id`;
  if (!claimed.length) throw Object.assign(new Error('This refund is already being processed.'), { isUserFacing: true, status: 409 });

  // 2b. ONE refund per booking, even across different kinds (owner,
  // 15 Nov 2026: "only 1 refund against 1 booking", and "Yes do a
  // tiebreak").
  //
  // The claim above settles two callers aiming at the SAME row. Two
  // different kinds — a cancellation refund and a goodwill refund fired at
  // the same instant — aim at different rows, so neither claim blocks the
  // other and both would pay. Reading the table and deciding cannot fix
  // that: both read before either writes.
  //
  // So it is settled AFTER both rows exist, by a rule both callers work
  // out identically: the lowest refund id on the booking wins. Whoever got
  // their row in first proceeds; the other marks its own row failed and
  // refuses, before any money moves. Deterministic, so exactly one goes
  // through — never both, and never neither.
  //
  // "A refund of the booking" means the same here as in refundsOn, which
  // is the rule this enforces: a returned deposit is a separate pot and
  // does not count. Rows of one logical refund share the part of the kind
  // before the colon (refundAcrossPayments makes one per payment), so they
  // are compared as one.
  const myBase = String(kind).split(':')[0];
  if (!NOT_BOOKING_MONEY.includes(myBase)) {
    const mine = (await sql`SELECT min(id) AS id FROM refunds
                             WHERE order_id = ${orderId} AND status <> 'failed'
                               AND split_part(kind, ':', 1) = ${myBase}`)[0];
    const rival = (await sql`SELECT id, kind FROM refunds
                              WHERE order_id = ${orderId} AND status <> 'failed'
                                AND split_part(kind, ':', 1) <> ALL(${NOT_BOOKING_MONEY.concat([myBase])}::text[])
                              ORDER BY id LIMIT 1`)[0];
    if (rival && mine && Number(rival.id) < Number(mine.id)) {
      await sql`UPDATE refunds SET status = 'failed', failure_reason = ${`Not sent: a ${rival.kind} refund was already under way on this booking.`}
                 WHERE id = ${row.id}`;
      try {
        await require('./_audit-log').logAudit(sql, { action: 'refund_refused_other_kind_first', success: false, actorType: 'system',
          actorIdentifier: 'system', targetType: 'order', targetId: Number(orderId),
          metadata: { refused: kind, wonBy: rival.kind, refusedRow: row.id, winningRow: rival.id } });
      } catch (err) { console.error('cross-kind refusal not recorded:', err.message); }
      throw Object.assign(new Error('Another refund is already being made on this booking, so this one was not sent. Only one refund is ever made against one booking.'),
        { isUserFacing: true, status: 409 });
    }
  }
  try {
    // 3. What has actually happened at Razorpay. A refund that went through
    // is adopted at its real amount, whatever amount was asked for now.
    const existing = (await razorpayRefundsFor(razorpay, paymentId)).find(r => r.notes && r.notes.aerva_refund_key === key && r.status !== 'failed');
    if (existing) {
      const got = Math.round(Number(existing.amount)) || Number(row.amount);
      await sql`UPDATE refunds SET status = ${existing.status === 'processed' ? 'processed' : 'pending'}, razorpay_refund_id = ${existing.id}, amount = ${got}, failure_reason = NULL WHERE id = ${row.id}`;
      return { id: existing.id, status: existing.status, adopted: true, amount: got };
    }
    // Nothing refunded yet for this row: the amount asked for now is the one of record.
    if (Number(row.amount) !== amount) await sql`UPDATE refunds SET amount = ${amount} WHERE id = ${row.id} AND status = 'creating'`;
    // Never on a payment refunded by hand in the Razorpay Dashboard (_refund-guard.js).
    await require('./_refund-guard').guardRefund(sql, razorpay, paymentId, { source: 'refund', sourceId: Number(row.id) });
    const payment = await razorpay.payments.fetch(paymentId);
    const left = Number(payment.amount) - Number(payment.amount_refunded || 0);
    if (amount > left) {
      await sql`UPDATE refunds SET status = 'failed', failure_reason = ${`Only ${left} left to refund on this payment; nothing refunded again.`} WHERE id = ${row.id}`;
      throw Object.assign(new Error('This payment has already been refunded.'), { isUserFacing: true, status: 409 });
    }
    // 4. Create it, tagged so a retry can always find it.
    const refund = await razorpay.payments.refund(paymentId, { amount, speed: 'normal', notes: { aerva_refund_key: key } });
    await sql`UPDATE refunds SET status = ${refund.status === 'processed' ? 'processed' : 'pending'}, razorpay_refund_id = ${refund.id}, failure_reason = NULL WHERE id = ${row.id}`;
    return { id: refund.id, status: refund.status, adopted: false, amount };
  } catch (err) {
    // Unknown outcome: mark failed. A retry re-checks Razorpay first, so a
    // refund that did go through is found and adopted, never repeated.
    const why = (err && err.error && err.error.description) || String((err && err.message) || err);
    await sql`UPDATE refunds SET status = 'failed', failure_reason = ${why.slice(0, 300)} WHERE id = ${row.id} AND status = 'creating'`;
    if (LOW_BALANCE.test(why)) await lowBalanceAlert(sql, { ...row, kind, amount, failure_reason: why }, 'failed').catch(e => console.error('low-balance alert not sent:', e.message));
    // Razorpay said no (unknown payment, already refunded, a test-mode
    // payment on another key...): say why, instead of a bare "try again".
    if (!err.isUserFacing && (err.error || err.statusCode)) {
      // A cancellation refunds first and cancels only after it: the booking still stands,
      // so it is tried again by cancelling again, not from Admin → Refunds.
      const msg = /^cancellation/.test(String(kind || ''))
        ? `Razorpay could not make the refund: ${why.replace(/\.$/, '')}. No money was refunded, nothing was cancelled and the booking stands. Cancel it again once this is fixed.`
        : `Razorpay could not make the refund: ${why.replace(/\.$/, '')}. No money was refunded. It is listed in Admin → Payouts → Refunds to retry.`;
      throw Object.assign(new Error(msg), { isUserFacing: true, status: 502, cause: err });
    }
    throw err;
  }
}

// ---- Refunds refused for a low Razorpay balance ----
// Razorpay's words for it vary ("Your account does not have enough balance
// to carry out the refund operation", "insufficient balance").
const LOW_BALANCE = /balance/i;
const superAdminEmails = () => String(process.env.SUPER_ADMIN_EMAILS || process.env.ADMIN_ALERT_EMAIL || 'hello@aerva.in')
  .split(',').map(s => s.trim()).filter(Boolean);
async function sendAlert(subject, html) {
  if (!process.env.RESEND_API_KEY) return;
  await fetch('https://api.resend.com/emails', { method: 'POST',
    headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to: superAdminEmails(), subject, html: `<div style="font-family:sans-serif; max-width:520px;">${html}</div>` }) });
}
// A cancellation refund that failed leaves the booking standing (the
// cancellation happens only after its refund), so it cannot simply be sent
// again: that would refund a stay that is still booked. Those are left for
// a super admin to cancel again; everything else is retried here.
async function standsUncancelled(sql, r) {
  if (!/^cancellation/.test(String(r.kind || ''))) return false;
  return (await sql`SELECT 1 FROM orders WHERE id = ${r.order_id} AND status = 'paid'`).length > 0;
}
// Once when a refund first fails for this reason, once when it finally goes.
async function lowBalanceAlert(sql, r, what) {
  const action = what === 'failed' ? 'refund_low_balance_alerted' : 'refund_low_balance_cleared';
  const seen = await sql`SELECT 1 FROM audit_log WHERE action = ${action} AND target_type = 'refund' AND target_id = ${r.id} LIMIT 1`.catch(() => []);
  if (seen.length) return;
  const rupees = (Number(r.amount) / 100).toLocaleString('en-IN', { minimumFractionDigits: Number(r.amount) % 100 ? 2 : 0, maximumFractionDigits: 2 });
  const stands = what === 'failed' && await standsUncancelled(sql, r);
  if (what === 'failed') {
    await sendAlert(`Refund waiting: Razorpay balance too low (₹${rupees}, booking #${r.order_id})`,
      `<p>Razorpay refused a refund of <strong>₹${rupees}</strong> on booking #${Number(r.order_id)} because Aerva's balance is too low.</p>`
      + (stands
        ? `<p>It was a cancellation refund, so <strong>the booking was not cancelled and still stands</strong>. Top up the Razorpay balance, then cancel it again from Admin → Lookup or Approvals.</p>`
        : `<p>Top up the Razorpay balance. Aerva tries this refund again every hour by itself until it goes through, and emails you when it has.</p>`)
      + `<p style="color:#777; font-size:12px;">Refund #${Number(r.id)} · ${String(r.kind)} · Razorpay said: ${String(r.failure_reason || '').replace(/[<>&]/g, '').slice(0, 200)}</p>`);
  } else {
    await sendAlert(`Refund sent: ₹${rupees}, booking #${r.order_id}`,
      `<p>The refund of <strong>₹${rupees}</strong> on booking #${Number(r.order_id)}, refused earlier for a low Razorpay balance, has now gone through (retried automatically).</p>`);
  }
  await require('./_audit-log').logAudit(sql, { action, success: true, actorType: 'system', actorIdentifier: 'system', targetType: 'refund', targetId: r.id,
    metadata: { orderId: r.order_id, kind: r.kind, amountPaise: Number(r.amount), bookingStands: stands } });
}
// Every hour (run from the payouts job): send again each refund Razorpay
// refused for a low balance, through safeRefund (which asks Razorpay what
// already happened first, so nothing is ever refunded twice). No end date.
async function retryLowBalance(sql, razorpay, { deadlineMs = 3000 } = {}) {
  const started = Date.now();
  const out = { tried: 0, sent: 0, stillWaiting: 0, leftForAdmin: 0 };
  let rows = [];
  try {
    rows = await sql`SELECT * FROM refunds WHERE status = 'failed' AND failure_reason ~* 'balance'
                       AND (last_checked_at IS NULL OR last_checked_at < now() - interval '1 hour') ORDER BY id LIMIT 20`;
  } catch (err) { out.skipped = true; return out; }
  for (const r of rows) {
    if (Date.now() - started > deadlineMs) break;
    if (await standsUncancelled(sql, r)) {
      out.leftForAdmin++;
      await sql`UPDATE refunds SET last_checked_at = now() WHERE id = ${r.id}`;
      continue;
    }
    out.tried++;
    try {
      const done = await safeRefund(sql, razorpay, { orderId: r.order_id, paymentId: r.razorpay_payment_id, amountSubunit: Number(r.amount), kind: r.kind });
      if (r.kind === 'deposit' && done.id) {
        await sql`UPDATE orders SET deposit_status = 'refunded', deposit_refund_id = ${done.id} WHERE id = ${r.order_id} AND deposit_status IN ('held', 'refunding')`;
      }
      out.sent++;
      await lowBalanceAlert(sql, r, 'sent').catch(e => console.error('refund-sent alert not sent:', e.message));
      await require('./_audit-log').logAudit(sql, { action: 'refund_retried', success: true, actorType: 'system', actorIdentifier: 'system',
        targetType: 'order', targetId: r.order_id, metadata: { refundId: r.id, kind: r.kind, why: 'low balance, retried automatically' } });
    } catch (err) {
      out.stillWaiting++;
      await sql`UPDATE refunds SET last_checked_at = now() WHERE id = ${r.id}`;
    }
  }
  return out;
}

// Track refunds Razorpay is still processing. Never throws.
async function pollRefunds(sql, razorpay) {
  const out = { checked: 0, processed: 0, failed: 0 };
  try {
    const rows = await sql`SELECT id, razorpay_refund_id, razorpay_payment_id FROM refunds WHERE status = 'pending' AND razorpay_refund_id IS NOT NULL LIMIT 50`;
    for (const r of rows) {
      out.checked++;
      try {
        const rf = razorpay.refunds && typeof razorpay.refunds.fetch === 'function'
          ? await razorpay.refunds.fetch(r.razorpay_refund_id)
          : await razorpay.payments.fetchRefund(r.razorpay_payment_id, r.razorpay_refund_id);
        if (rf.status === 'processed') { await sql`UPDATE refunds SET status = 'processed', last_checked_at = now() WHERE id = ${r.id}`; out.processed++; }
        else if (rf.status === 'failed') { await sql`UPDATE refunds SET status = 'failed', failure_reason = 'Razorpay reported the refund failed', last_checked_at = now() WHERE id = ${r.id}`; out.failed++; }
        else await sql`UPDATE refunds SET last_checked_at = now() WHERE id = ${r.id}`;
      } catch (e) { console.error('refund status check failed:', r.id, e.message); }
    }
  } catch (err) { out.skipped = true; }
  return out;
}

// Refunds spread over every payment of a booking: the original payment
// first, then any payments for earlier changes. Each payment is refunded at
// most once per purpose (kind), never beyond what it has left. Returns the
// rupees refunded; anything that could not be refunded in cash is the
// caller's to return as a coupon.
// Safe to call again for the same purpose (a retry, a double click): what
// was already refunded for kindBase counts towards amountInr, so the total
// is refunded once. Rows written ahead by planRefundAcrossPayments are
// used as they are.
async function paymentsOf(sql, orderId) {
  const o = (await sql`SELECT razorpay_payment_id, razorpay_order_id, charge_currency FROM orders WHERE id = ${orderId}`)[0];
  let extra = [];
  // Change payments of any row of the same purchase: a change to an
  // "Includes a Stay" pair is paid once, for both halves.
  try {
    extra = await sql`SELECT DISTINCT bc.id, bc.razorpay_payment_id FROM booking_changes bc JOIN orders x ON x.id = bc.order_id
                      WHERE x.razorpay_order_id = (SELECT razorpay_order_id FROM orders WHERE id = ${orderId})
                        AND bc.status = 'applied' AND bc.razorpay_payment_id IS NOT NULL ORDER BY bc.id`;
  } catch (e) { /* none */ }
  // Newest change payment first, the original payment last: the original
  // carries the security deposit, which must stay refundable.
  const payments = [...new Set([...extra.map(r => r.razorpay_payment_id).reverse(), o && o.razorpay_payment_id].filter(Boolean))];
  return { o, payments };
}
async function rowsFor(sql, orderId, kindBase) {
  try {
    return await sql`SELECT id, kind, razorpay_payment_id, amount, status, razorpay_refund_id FROM refunds
                     WHERE order_id = ${orderId} AND kind LIKE ${kindBase + ':%'} ORDER BY id`;
  } catch (e) { return []; }
}

// ---- A group booking (_group-bookings.js): several people paid ----
// Each payment's part of the booking: what it paid, less anything refunded
// to it before the booking existed (the excess of a smaller booking). A
// change payment made later counts as the organiser's.
// opts.depositOnly: the security deposit is the ORGANISER's alone (owner,
// 12 Nov 2026), so it goes back to the payment that carried it, not over
// everyone. A group paid before that rule has no such payment, and is
// refunded in proportion as it was collected.
const usedOn = (c, already) => Math.max(
  c.refund_status && c.refund_status !== 'failed' ? Math.round(Number(c.refund_amount || 0) / 100) : 0,
  already.get(c.razorpay_payment_id) || 0);
async function groupPaymentsOf(sql, orderId, opts = {}) {
  let gid = null;
  try { gid = ((await sql`SELECT (to_jsonb(orders)->>'group_booking_id')::int AS g FROM orders WHERE id = ${orderId}`)[0] || {}).g || null; } catch (e) { return null; }
  if (!gid) return null;
  let claims = await sql`SELECT razorpay_payment_id, amount, refund_amount, refund_status,
                                COALESCE((to_jsonb(group_claims)->>'carries_deposit')::boolean, false) AS carries_deposit
                         FROM group_claims
                         WHERE group_id = ${gid} AND status = 'paid' AND razorpay_payment_id IS NOT NULL ORDER BY id`;
  // What each payment has had back already — on the claim, and in the
  // refunds table (one cancellation can refund the deposit first and the
  // rest after, so the second part must not ask for more than is left).
  let already = new Map();
  try {
    const rows = await sql`SELECT razorpay_payment_id AS pid, COALESCE(SUM(amount), 0)::bigint AS paise
                           FROM refunds WHERE order_id = ${orderId} AND status IN ('new', 'creating', 'pending', 'processed')
                             AND razorpay_payment_id IS NOT NULL GROUP BY razorpay_payment_id`;
    rows.forEach(r => already.set(r.pid, Math.round(Number(r.paise) / 100)));
  } catch (e) { /* none */ }
  if (opts.depositOnly) {
    const carried = claims.filter(c => c.carries_deposit);
    if (carried.length) return carried.map(c => ({ pid: c.razorpay_payment_id, net: Number(c.amount) - usedOn(c, already) })).filter(x => x.net > 0);
  }
  const list = claims.map(c => ({ pid: c.razorpay_payment_id, net: Number(c.amount) - usedOn(c, already) }));
  try {
    (await sql`SELECT razorpay_payment_id, difference FROM booking_changes WHERE order_id = ${orderId} AND status = 'applied'
               AND razorpay_payment_id IS NOT NULL AND difference > 0 ORDER BY id`).forEach(c => list.push({ pid: c.razorpay_payment_id, net: Number(c.difference) }));
  } catch (e) { /* none */ }
  return list.filter(x => x.net > 0);
}
// Splits a refund over a group's payments in proportion to what each paid,
// in whole rupees that add up exactly (leftover rupees to the last payers).
// Deterministic, so a retry asks each payment for the same amount and
// safeRefund adopts what already went through.
async function refundGroupShares(sql, razorpay, { orderId, amountInr, kindBase, list }) {
  const total = list.reduce((t, x) => t + x.net, 0);
  const want = Math.min(Math.max(0, Math.round(Number(amountInr) || 0)), total);
  const parts = list.map(x => Math.floor(want * x.net / (total || 1)));
  let rem = want - parts.reduce((t, x) => t + x, 0);
  for (let i = parts.length - 1; rem > 0; i = (i - 1 + parts.length) % parts.length) { if (parts[i] < list[i].net) { parts[i]++; rem--; } }
  let refundedInr = 0, firstRefundId = null;
  for (let i = 0; i < list.length; i++) {
    if (!parts[i]) continue;
    const r = await safeRefund(sql, razorpay, { orderId, paymentId: list[i].pid, amountSubunit: parts[i] * 100, kind: `${kindBase}:${list[i].pid}` });
    if (!firstRefundId) firstRefundId = r.id;
    refundedInr += Math.round(Number(r.amount != null ? r.amount : parts[i] * 100) / 100);
  }
  return { refundedInr, shortfallInr: Math.max(0, Math.round(Number(amountInr) || 0) - refundedInr), firstRefundId, shares: list.map((x, i) => ({ paymentId: x.pid, inr: parts[i] })) };
}

async function refundAcrossPayments(sql, razorpay, { orderId, amountInr, kindBase, depositOnly = false }) {
  let remaining = Math.max(0, Math.round(Number(amountInr) || 0));
  if (!remaining) return { refundedInr: 0, shortfallInr: 0, firstRefundId: null };
  const group = await groupPaymentsOf(sql, orderId, { depositOnly });
  if (group && group.length) return refundGroupShares(sql, razorpay, { orderId, amountInr: remaining, kindBase, list: group });
  const { o, payments } = await paymentsOf(sql, orderId);
  // A foreign-currency booking has one payment (changes are INR only): the
  // same share of what was captured, never today's rate (_currency.js).
  if (o && (o.charge_currency || 'INR') !== 'INR') {
    const { refundSubunitForInr } = require('./_currency');
    const want = await refundSubunitForInr(sql, { razorpayOrderId: o.razorpay_order_id, amountInr: remaining, currency: o.charge_currency });
    if (!want) throw Object.assign(new Error(`There is no record of the amount charged in ${o.charge_currency}, so this cannot be refunded automatically.`), { isUserFacing: true, status: 502 });
    const r = await safeRefund(sql, razorpay, { orderId, paymentId: o.razorpay_payment_id, amountSubunit: want, kind: `${kindBase}:${o.razorpay_payment_id}` });
    return { refundedInr: remaining, shortfallInr: 0, firstRefundId: r.id };
  }
  const rows = await rowsFor(sql, orderId, kindBase);
  const rowOf = new Map(rows.map(r => [r.razorpay_payment_id, r]));
  const all = [...new Set([...payments, ...rows.map(r => r.razorpay_payment_id)])];
  let refundedInr = 0, firstRefundId = null;
  for (const pid of all) {
    if (remaining <= 0) break;
    const row = rowOf.get(pid);
    let amount;
    if (row && ACTIVE.includes(row.status) && row.razorpay_refund_id) {
      // Already refunded for this purpose: it counts, and is never made again.
      const got = Math.round(Number(row.amount) / 100);
      if (!firstRefundId) firstRefundId = row.razorpay_refund_id;
      refundedInr += got; remaining -= got;
      continue;
    }
    if (row) {
      // Started before and not finished (failed, or written ahead): Razorpay
      // is asked first, so one that did go through is adopted at its amount.
      const tagged = (await razorpayRefundsFor(razorpay, pid)).find(r => r.notes && r.notes.aerva_refund_key === `${row.kind}:${orderId}` && r.status !== 'failed');
      if (tagged) amount = Math.round(Number(tagged.amount)) || Number(row.amount);
    }
    if (!amount) {
      const pay = await razorpay.payments.fetch(pid);
      const left = Math.floor((Number(pay.amount) - Number(pay.amount_refunded || 0)) / 100);
      const take = Math.min(left, remaining);
      if (take <= 0) continue;
      amount = take * 100;
    }
    const refund = await safeRefund(sql, razorpay, { orderId, paymentId: pid, amountSubunit: amount, kind: `${kindBase}:${pid}` });
    if (!firstRefundId) firstRefundId = refund.id;
    const got = Math.round(Number(refund.amount != null ? refund.amount : amount) / 100);
    refundedInr += got; remaining -= got;
  }
  remaining = Math.max(0, remaining);
  return { refundedInr, shortfallInr: remaining, firstRefundId };
}

// Writes down, BEFORE anything else changes, the refunds a purpose will
// need (one 'new' row per payment, in the order refundAcrossPayments uses).
// If the work that follows is interrupted, the rows are there: Admin →
// Refunds shows them and can retry them, and refundAcrossPayments picks them
// up. Returns { plannedInr, shortfallInr } — the shortfall is the part no
// payment has left in cash (for the caller to return as a coupon).
// INR payments only (a changed booking is always INR).
async function planRefundAcrossPayments(sql, razorpay, { orderId, amountInr, kindBase }) {
  let remaining = Math.max(0, Math.round(Number(amountInr) || 0));
  if (!remaining) return { plannedInr: 0, shortfallInr: 0 };
  // A group booking is refunded in proportion when it happens (refundGroupShares).
  const group = await groupPaymentsOf(sql, orderId);
  if (group && group.length) {
    const total = group.reduce((t, x) => t + x.net, 0);
    return { plannedInr: Math.min(remaining, total), shortfallInr: Math.max(0, remaining - total) };
  }
  const { payments } = await paymentsOf(sql, orderId);
  const rows = await rowsFor(sql, orderId, kindBase);
  const rowOf = new Map(rows.map(r => [r.razorpay_payment_id, r]));
  let plannedInr = 0;
  for (const pid of payments) {
    if (remaining <= 0) break;
    const row = rowOf.get(pid);
    let take;
    if (row) take = Math.min(remaining, Math.round(Number(row.amount) / 100));
    else {
      const pay = await razorpay.payments.fetch(pid);
      take = Math.min(remaining, Math.floor((Number(pay.amount) - Number(pay.amount_refunded || 0)) / 100));
      if (take <= 0) continue;
      // Throws before the migration that allows these kinds: then nothing is changed.
      await sql`INSERT INTO refunds (order_id, kind, razorpay_payment_id, amount, status)
                VALUES (${orderId}, ${`${kindBase}:${pid}`}, ${pid}, ${take * 100}, 'new')
                ON CONFLICT (order_id, kind) DO NOTHING`;
    }
    plannedInr += take; remaining -= take;
  }
  return { plannedInr, shortfallInr: remaining };
}
// Undo a plan whose purpose did not go ahead (only rows nothing was done with).
async function dropPlannedRefunds(sql, { orderId, kindBase }) {
  try { await sql`DELETE FROM refunds WHERE order_id = ${orderId} AND kind LIKE ${kindBase + ':%'} AND status = 'new'`; }
  catch (err) { console.error('planned refunds not removed:', orderId, kindBase, err.message); }
}
async function hasChangePayments(sql, orderId) {
  // A group booking was paid by several payments: always refunded across them.
  try { if (((await sql`SELECT (to_jsonb(orders)->>'group_booking_id') AS g FROM orders WHERE id = ${orderId}`)[0] || {}).g) return true; } catch (e) { /* none */ }
  try {
    return (await sql`SELECT 1 FROM booking_changes bc JOIN orders x ON x.id = bc.order_id
                      WHERE x.razorpay_order_id = (SELECT razorpay_order_id FROM orders WHERE id = ${orderId})
                        AND bc.status = 'applied' AND bc.razorpay_payment_id IS NOT NULL LIMIT 1`).length > 0;
  }
  catch (e) { return false; }
}


module.exports = { retryLowBalance, LOW_BALANCE, safeRefund, pollRefunds, refundAcrossPayments, hasChangePayments, planRefundAcrossPayments, dropPlannedRefunds, groupPaymentsOf };

// ---------------------------------------------------------------- no second refund
//
// Owner, 14 Nov 2026: once a guest has been refunded on a booking, a second
// refund is NOT paid — whoever asks. A representative or a reviewer who has
// already acted on it, or approved it, does not change that. The attempt
// goes to a super admin's notice, and the only thing anyone can do with the
// request afterwards, super admin included, is close it with the statement
// below. The amount is never paid twice.
//
// The per-booking guard in safeRefund above is narrower — it stops the SAME
// refund (one order, one kind) going out twice. This one is about the whole
// booking: a cancellation refund followed by a goodwill refund is two
// different kinds, and used to go straight through.
const DAYS_TO_ARRIVE = '5 to 7 working days';

// What has already been refunded of the BOOKING's own money.
//
// The deposit is a separate pot: it is held, and it goes back after a
// normal stay, which says nothing at all about whether the stay itself was
// refunded. Counting it here meant any booking whose deposit had been
// returned — every finished stay — looked like a booking that had already
// been refunded, and the one-refund rule then refused a refund that was
// genuinely owed, on every route at once. The rule was written to exclude
// deposits ("a deposit is a separate pot of money, so it is not caught by
// this") and did not. Found by moneydd_test, 14 Nov 2026.
const NOT_BOOKING_MONEY = ['deposit'];
async function refundsOn(sql, orderId) {
  const rows = await sql`SELECT kind, amount, status, created_at FROM refunds
                         WHERE order_id = ${Number(orderId) || 0} AND status <> 'failed'
                           AND kind <> ALL(${NOT_BOOKING_MONEY}::text[])
                         ORDER BY created_at`;
  const total = rows.reduce((t, r) => t + Math.round(Number(r.amount) || 0), 0);
  return { any: rows.length > 0, rows, totalPaise: total, totalInr: Math.round(total / 100), first: rows[0] || null, last: rows[rows.length - 1] || null };
}

// The words the guest is given, and the words that close the request. Built
// from the refund actually on the booking, so no one has to remember the
// date or the amount.
function alreadyRefundedStatement(state) {
  if (!state || !state.any) return '';
  const when = state.first && state.first.created_at
    ? new Date(new Date(state.first.created_at).getTime() + 5.5 * 3600e3).toISOString().slice(0, 10) : null;
  const amount = '₹' + Number(state.totalInr || 0).toLocaleString('en-IN');
  return `Under this booking's policy a refund of ${amount} has already been made${when ? ' on ' + when : ''}. It reaches the card or account you paid with within ${DAYS_TO_ARRIVE} of that date. Nothing further is due on this booking.`;
}

// Throw this before any refund is created. It carries what a super admin
// needs to see and the statement the request is closed with.
async function refuseSecondRefund(sql, orderId, { ticketId = null, by = null } = {}) {
  const state = await refundsOn(sql, orderId);
  if (!state.any) return null;
  // The attempt itself is the thing a super admin needs to see: someone
  // was about to pay a second time. Recorded on the request and in the
  // audit log, never silently swallowed.
  try {
    if (ticketId) {
      await sql`INSERT INTO support_messages (ticket_id, sender, internal, admin_email, body)
                VALUES (${ticketId}, 'support', true, ${by || 'system'},
                        ${`REFUSED — a second refund was attempted on a booking already refunded (₹${Number(state.totalInr || 0).toLocaleString('en-IN')}). Nothing was paid. For a super admin to look at; the request can only be closed with Aerva's statement.`})`;
    }
    await require('./_audit-log').logAudit(sql, { action: 'refund_refused_already_refunded', success: false, actorType: 'admin',
      actorIdentifier: by || 'unknown', targetType: 'order', targetId: Number(orderId), metadata: { alreadyInr: state.totalInr, ticketId } });
  } catch (err) { console.error('second-refund refusal not recorded:', err.message); }
  const err = new Error('This booking has already been refunded, so nothing more can be paid on it. It has gone to a super admin to look at, and the request can be closed with the statement Aerva has prepared.');
  err.isUserFacing = true;
  err.status = 409;
  err.secondRefund = { orderId: Number(orderId), alreadyInr: state.totalInr, statement: alreadyRefundedStatement(state) };
  return err;
}

module.exports.refundsOn = refundsOn;
module.exports.alreadyRefundedStatement = alreadyRefundedStatement;
module.exports.refuseSecondRefund = refuseSecondRefund;
module.exports.DAYS_TO_ARRIVE = DAYS_TO_ARRIVE;
