// /api/_money-trail.js — where every rupee of one booking went. Not an endpoint.
//
// Owner, 22 Nov 2026: "I need clear tracking of how money is coming in,
// what Aerva is getting and the host is getting, and on refund or
// cancellation what and how much is being paid, with success, error or
// failure. Do number reconciliation at each point."
//
// One booking, read from the database as it is now:
//
//   IN      what the guest paid: money through Razorpay (the booking's
//           payment, any extra payment for a change, every group payer),
//           plus any Aerva coupon or Aerva credit used
//   WHERE   where it went, each with its state:
//           refunds to the guest (done / with Razorpay / failed),
//           Aerva credit and coupons given back,
//           the host's share (sent / not sent yet / failed) and the TDS on it,
//           co-hosts' shares, Aerva's commission and service fee,
//           GST owed to the government, the security deposit
//   CHECK   IN − WHERE = 0. Anything else is listed as a problem, with the
//           amount, so it can be put right.
//
// All amounts are rupees with paise (two decimals), never rounded to the
// rupee: a ₹0.45 TDS must not read as ₹0.
//
// Rules it follows (owner's, as written elsewhere in the code):
//   • Aerva's income is its commission and the guest service fee only.
//   • GST on the stay is collected for the government (not income).
//   • TDS (0.1% with a PAN, 5% without) comes out of the host's share.
//   • The deposit is the guest's until it is refunded or paid to the host.
//   • A coupon and Aerva credit are not money through Razorpay: the coupon
//     was paid for earlier (by a host), the credit came from an earlier booking.

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const rs = (n) => { const v = Math.round((Number(n) || 0) * 100) / 100; return '₹' + v.toLocaleString('en-IN', { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 }); };
const sum = (list, f) => r2(list.reduce((t, x) => t + (Number(f(x)) || 0), 0));
const soft = async (q, fallback = []) => { try { return await q; } catch (e) { return fallback; } };

const REFUND_STATE = { processed: 'done', pending: 'moving', new: 'moving', creating: 'moving', failed: 'failed' };
const PAYOUT_STATE = { sent: 'done', due: 'waiting', failed: 'failed' };
function refundWhat(kind) {
  const k = String(kind || '');
  if (/^deposit/.test(k)) return 'Security deposit back';
  if (/^cancellation/.test(k)) return 'Cancellation refund';
  if (/^change-pay-/.test(k)) return 'Extra payment refunded';
  if (/^change-/.test(k)) return 'Booking changed: difference back';
  if (/^dispute-/.test(k)) return 'Deposit dispute decided';
  if (/^goodwill-/.test(k)) return 'Goodwill refund';
  return 'Refund';
}

async function trail(sql, orderId) {
  const o = (await sql`
    SELECT o.*, to_jsonb(o) AS j, l.property_name, l.host_id AS listing_host_id, h.name AS host_name
    FROM orders o LEFT JOIN listings l ON l.id = o.listing_id LEFT JOIN hosts h ON h.id = l.host_id
    WHERE o.id = ${Number(orderId) || 0}`)[0];
  if (!o) return null;
  const j = o.j || {};
  const num = (k) => r2(j[k]);
  const group = j.group_booking_id != null;

  // ---------------- IN ----------------
  const changes = await soft(sql`SELECT id, difference, status, razorpay_payment_id, COALESCE(applied_at, accepted_at, created_at) AS at
                                 FROM booking_changes WHERE order_id = ${o.id} ORDER BY id`);
  const applied = changes.filter(c => c.status === 'applied');
  const changeNet = sum(applied, c => c.difference);          // what changes added (+) or took off (−) the booking's total
  const payments = [];
  if (group) {
    const claims = await soft(sql`SELECT c.id, c.amount, c.razorpay_payment_id, c.paid_at, c.first_name, c.last_name, c.kind
                                  FROM group_claims c JOIN group_bookings g ON g.id = c.group_id
                                  WHERE g.order_id = ${o.id} AND c.status = 'paid' ORDER BY c.id`);
    claims.forEach(c => payments.push({ what: 'Group payment' + (c.first_name ? ` (${c.first_name} ${c.last_name || ''})`.replace(/\s+\)/, ')') : ''),
      amount: r2(c.amount), razorpayId: c.razorpay_payment_id, at: c.paid_at, state: 'done' }));
  } else if (o.razorpay_payment_id) {
    // The booking's own payment: its total as first paid (today's total less
    // what changes added or took off), less coupon and credit.
    payments.push({ what: 'Booking payment', amount: r2(Number(o.total) - changeNet - num('coupon_discount') - num('fee_credit_used')),
      razorpayId: o.razorpay_payment_id, razorpayOrder: o.razorpay_order_id, at: o.created_at, state: 'done',
      currency: o.charge_currency || 'INR', foreign: (o.charge_currency || 'INR') !== 'INR' ? r2(o.charge_amount) : null });
  }
  applied.filter(c => Number(c.difference) > 0 && c.razorpay_payment_id)
    .forEach(c => payments.push({ what: `Extra payment for change #${c.id}`, amount: r2(c.difference), razorpayId: c.razorpay_payment_id, at: c.at, state: 'done' }));
  const creditUses = await soft(sql`SELECT COALESCE(sum(amount), 0) AS used, COALESCE(sum(restored_amount), 0) AS back FROM fee_credit_uses WHERE order_id = ${o.id}`, [{ used: 0, back: 0 }]);
  const creditUsed = num('fee_credit_used');
  const creditGivenBack = r2(Math.min(creditUsed, Number(creditUses[0].back) || 0));
  const coupon = num('coupon_discount');
  const cash = sum(payments, p => p.amount);
  const moneyIn = r2(cash + coupon + creditUsed);

  // ---------------- WHERE ----------------
  // Refunds to the guest's payment.
  const refundRows = await soft(sql`SELECT id, kind, amount, status, razorpay_refund_id, failure_reason, created_at FROM refunds WHERE order_id = ${o.id} ORDER BY id`);
  const refunds = refundRows.map(r => ({ id: r.id, what: refundWhat(r.kind), kind: r.kind, amount: r2(Number(r.amount) / 100),
    state: REFUND_STATE[r.status] || 'moving', status: r.status, razorpayId: r.razorpay_refund_id || '', why: r.failure_reason || '', at: r.created_at,
    deposit: /^deposit/.test(String(r.kind)) }));
  const refundedLive = refunds.filter(r => r.state !== 'failed');
  // A cancellation refunds a still-held deposit inside its own refund.
  const depositInCancelRefund = o.status === 'cancelled' && Number(o.deposit_amount) > 0 && j.deposit_refund_id
    && refundedLive.some(r => !r.deposit && r.razorpayId === j.deposit_refund_id) && !refundedLive.some(r => r.deposit) ? r2(o.deposit_amount) : 0;

  // Aerva credit made from this booking (a host cancelled, a disaster, a
  // shortened stay, a transfer…). Credit given back to the one it used is
  // its own line.
  const credits = await soft(sql`SELECT id, amount, remaining, reason, status, COALESCE(refunded_amount, 0) AS refunded FROM fee_credits
                                 WHERE source_order_id = ${o.id} OR (to_jsonb(fee_credits)->>'group_order_id')::int = ${o.id} ORDER BY id`);
  const creditMade = sum(credits, c => c.amount);
  // A coupon given back (the host cancelled a booking a coupon paid for).
  const couponsBack = await soft(sql`SELECT id, amount, status FROM coupons WHERE source_order_id = ${o.id} AND razorpay_payment_id IS NULL
                                       AND (paid_by_guest_id IS NULL) AND status <> 'reserved'`);
  // The host's cancellation coupon is paid by the host, separately: not this booking's money.
  const couponBack = o.status === 'cancelled' ? sum(couponsBack.filter(c => Number(c.amount) <= coupon + 0.001), c => c.amount) : 0;

  // Host and co-hosts.
  const commission = r2(o.status === 'paid' || j.payout_on_cancel === true ? o.commission_amount : 0);
  // GST on Aerva's commission (_rates.js): taken from the host's share.
  const commissionGst = require('./_rates').commissionGst(commission, j.commission_gst_rate);
  const hostShare = r2(o.status === 'paid' || j.payout_on_cancel === true ? Number(o.payout_amount) - commissionGst : 0);
  const cohostRows = await soft(sql`SELECT COALESCE(sum(amount), 0) AS v FROM order_cohost_shares WHERE order_id = ${o.id}`, [{ v: 0 }]);
  const cohostShares = hostShare > 0 ? r2(cohostRows[0].v) : 0;
  const payoutRows = await soft(sql`SELECT p.id, COALESCE(p.kind, 'booking') AS kind, p.payee_type, p.gross, p.commission, p.cohost_shares, p.deductions, p.tds,
                                           COALESCE((to_jsonb(p)->>'commission_gst')::numeric, 0) AS commission_gst, COALESCE((to_jsonb(p)->>'gst_passed')::numeric, 0) AS gst_passed,
                                           COALESCE((to_jsonb(p)->>'tcs')::numeric, 0) AS tcs,
                                           p.tds_rate, p.tds_reason, p.net, p.status, p.failure_reason, p.razorpayx_payout_id, p.reference, p.sent_at, p.created_at,
                                           to_jsonb(p)->>'arriving_by' AS arriving_by, h.name AS host_name, gu.name AS cohost_name
                                    FROM payouts p LEFT JOIN hosts h ON h.id = p.host_id LEFT JOIN guests gu ON gu.id = p.payee_guest_id
                                    WHERE p.order_id = ${o.id} AND p.status <> 'cancelled' ORDER BY p.id`);  // a payout cancelled with its booking was never owed
  const payouts = payoutRows.map(p => {
    // What this payout row says the payee earns (before TDS): a host's row
    // carries the booking price, less commission and co-host shares.
    const earns = p.payee_type === 'host' && p.kind === 'booking'
      ? r2(Number(p.gross) - Number(p.commission || 0) - Number(p.cohost_shares || 0) - Number(p.commission_gst || 0))
      : r2(p.gross);
    // Not earnings: GST passed to a GST-registered host, less TCS (_host-gst.js).
    const passed = r2(Number(p.gst_passed || 0) - Number(p.tcs || 0));
    return { id: p.id, kind: p.kind, to: p.payee_type === 'cohost' ? 'Co-host' : 'Host', name: p.payee_type === 'cohost' ? (p.cohost_name || '') : (p.host_name || ''),
      earns, tds: r2(p.tds), tdsRate: Number(p.tds_rate) || 0, tdsReason: p.tds_reason || '', deductions: r2(p.deductions), net: r2(p.net),
      // 'due' after an attempt the bank refused: a failure, not just waiting.
      state: p.status === 'due' && /^Last attempt:/.test(String(p.failure_reason || '')) ? 'failed' : (PAYOUT_STATE[p.status] || 'waiting'), status: p.status, razorpayId: p.razorpayx_payout_id || p.reference || '', why: p.failure_reason || '',
      sentAt: p.sent_at, dueOn: p.arriving_by || null,
      // net must be what they earn less TDS and anything deducted for an earlier debt
      netCheck: r2(earns - Number(p.tds || 0) - Number(p.deductions || 0) + passed - Number(p.net)) };
  });
  const bookingPayouts = payouts.filter(p => p.kind === 'booking' || /^adjustment|^rest/.test(p.kind));
  const depositToHost = sum(payouts.filter(p => p.kind === 'deposit'), p => p.earns);

  // Aerva's service fee: in full while the booking stands. On a cancellation
  // it is what is left once everything else is placed (it is kept unless
  // Aerva refunded it, or it went into the guest's credit).
  const fee = r2(o.guest_service_fee);
  const addOnGst = j.free_cancel_refunded === true ? 0 : num('free_cancel_gst');
  const gstNow = (() => {
    if (o.status === 'paid') return r2(Number(o.gst) + addOnGst);
    const pct = j.refund_percent != null && j.refund_percent !== '' ? Math.max(0, Math.min(100, Number(j.refund_percent))) : null;
    return r2(addOnGst + (pct != null ? Math.round(Number(o.gst) * (1 - pct / 100)) : 0));
  })();
  const depositHeld = ['held', 'disputed'].includes(String(o.deposit_status || '')) ? r2(o.deposit_amount) : 0;
  const placedBeforeFee = r2(sum(refundedLive, r => r.amount) + creditMade + couponBack + creditGivenBack
    + hostShare + depositToHost + commission + commissionGst + gstNow + depositHeld);
  const feeKept = o.status === 'paid' ? fee : r2(moneyIn - placedBeforeFee);
  const placed = r2(placedBeforeFee + (o.status === 'paid' ? fee : feeKept));
  // The fee kept carries its GST (fee_gst_rate, _rates.js): GST, not Aerva's.
  const feeSplit = require('./_rates').splitFee(Math.max(0, feeKept), j.fee_gst_rate);
  const difference = r2(moneyIn - placed);

  // ---------------- CHECKS ----------------
  const problems = [];
  if (Math.abs(difference) >= 0.01) problems.push({ amount: difference, text: difference > 0
    ? `${rs(difference)} came in that is not placed anywhere (not refunded, not owed to the host, not Aerva's)`
    : `${rs((-difference))} more has gone out or been promised than came in` });
  if (o.status === 'cancelled' && (feeKept < -0.005 || feeKept > fee + 0.005)) problems.push({ amount: feeKept, text: `Aerva's service fee works out at ${rs(feeKept)}, outside ₹0–${rs(fee)}: refunds, credit or the host's share are not what the cancellation should have left` });
  // A failed cancellation refund on a booking that still stands: nothing is
  // owed (the cancellation did not happen) — a note, not a problem.
  const notes = [];
  refunds.filter(r => r.state === 'failed').forEach(r => {
    if (o.status === 'paid' && /^cancellation/.test(String(r.kind))) notes.push(`A cancellation was tried and Razorpay refused the refund of ${rs(r.amount)} (${r.why || 'no reason given'}). Nothing was refunded and the booking still stands.`);
    else if (/^Not sent: a .* refund was already under way/.test(r.why)) notes.push(`A second refund of ${rs(r.amount)} was stopped (only one refund per booking).`);
    else problems.push({ amount: r.amount, text: `Refund of ${rs(r.amount)} failed: ${r.why || 'no reason given'} — the guest has not got it` });
  });
  refunds.filter(r => r.state === 'moving' && r.at && Date.now() - new Date(r.at).getTime() > 10 * 864e5).forEach(r => problems.push({ amount: r.amount, text: `Refund of ${rs(r.amount)} still not confirmed by Razorpay after 10 days` }));
  payouts.filter(p => p.state === 'failed').forEach(p => problems.push({ amount: p.net, text: `${p.to} payout of ${rs(p.net)} failed: ${(p.why || 'no reason given').replace(/^Last attempt:\s*/, '')}` }));
  payouts.filter(p => Math.abs(p.netCheck) >= 0.01).forEach(p => problems.push({ amount: p.netCheck, text: `${p.to} payout #${p.id}: earns ${rs(p.earns)} − TDS ${rs(p.tds)} − deductions ${rs(p.deductions)} ≠ ${rs(p.net)} sent` }));
  // Paid out before the booking was reduced (a change during the stay, a
  // stay shortened): the overpaid part is recorded to come off the host's
  // later payouts (_payouts.js settleAfterPayout), so it is not a problem here.
  const overpaid = await soft(sql`SELECT COALESCE(sum(amount), 0) AS v FROM host_penalties WHERE order_id = ${o.id}
                                  AND COALESCE(to_jsonb(host_penalties)->>'kind', '') = 'overpaid' AND COALESCE(status, 'owed') <> 'cancelled' AND payer_guest_id IS NULL`, [{ v: 0 }]);
  const hostRowsEarn = r2(sum(bookingPayouts, p => p.earns) - Number(overpaid[0].v || 0));
  if (bookingPayouts.length && Math.abs(hostRowsEarn - hostShare) >= 0.01 && !payouts.some(p => p.state === 'waiting' && /on hold/i.test(p.why))) {
    problems.push({ amount: r2(hostShare - hostRowsEarn), text: `Host's share is ${rs(hostShare)} but the payouts add up to ${rs(hostRowsEarn)}` });
  }
  if (o.status === 'cancelled' && payouts.some(p => p.kind === 'booking' && p.state === 'done') && hostShare === 0) problems.push({ amount: sum(bookingPayouts, p => p.net), text: 'Host was paid, then the booking was cancelled with nothing for the host: the amount must come back from their next payout' });

  const sent = bookingPayouts.filter(p => p.state === 'done');
  // Paid from this booking's own money: its booking payouts and any deposit compensation.
  const ownPaid = payouts.filter(p => p.state === 'done' && (bookingPayouts.includes(p) || p.kind === 'deposit'));
  return {
    booking: { id: o.id, code: j.confirmation_code || null, status: o.status, listing: o.property_name || o.suite_name, host: o.host_name || '',
      arrival: o.arrival, departure: o.departure, currency: o.charge_currency || 'INR', group },
    priced: { price: r2(o.subtotal), addOn: num('free_cancel_fee'), gst: r2(Number(o.gst) + num('free_cancel_gst')), serviceFee: fee, deposit: r2(o.deposit_amount), total: r2(o.total) },
    in: { cash, coupon, credit: creditUsed, total: moneyIn, payments },
    out: {
      refunds, refunded: sum(refundedLive.filter(r => r.state === 'done'), r => r.amount), refundsMoving: sum(refunds.filter(r => r.state === 'moving'), r => r.amount),
      refundsFailed: sum(refunds.filter(r => r.state === 'failed'), r => r.amount),
      creditMade, credits: credits.map(c => ({ amount: r2(c.amount), remaining: r2(c.remaining), reason: c.reason, status: c.status, refundedToCard: r2(c.refunded) })),
      couponBack, creditGivenBack
    },
    host: { share: hostShare, cohostShares, depositToHost, payouts,
      // Every payout sent counts, a deposit compensation too (tested 22 Nov
      // 2026: its TDS was missing from what Aerva holds for the government).
      sentNet: sum(ownPaid, p => p.net), tds: sum(ownPaid, p => p.tds),
      notSent: r2(Math.max(0, hostShare - sum(sent, p => p.earns)) + Math.max(0, depositToHost - sum(payouts.filter(p => p.kind === 'deposit' && p.state === 'done'), p => p.earns))) },
    aerva: { commission, serviceFee: feeSplit.base, total: r2(commission + feeSplit.base) },
    gst: r2(gstNow + commissionGst + feeSplit.gst), gstOnFees: { commission: commissionGst, serviceFee: feeSplit.gst },
    deposit: { amount: r2(o.deposit_amount), status: o.deposit_status || 'none', held: depositHeld, toHost: depositToHost,
      refunded: sum(refundedLive.filter(r => r.deposit), r => r.amount) + depositInCancelRefund },
    check: { in: moneyIn, placed, difference, ok: problems.length === 0, problems, notes }
  };
}

// The same for many bookings: only those with something to look at, and
// the totals. opts: { from, to } India-time days on the booking's payment.
async function reconcile(sql, { from = null, to = null, limit = 500 } = {}) {
  const ids = await sql`SELECT id FROM orders WHERE status IN ('paid', 'cancelled')
                          AND (${from}::text IS NULL OR (created_at AT TIME ZONE 'Asia/Kolkata')::date >= ${from}::date)
                          AND (${to}::text IS NULL OR (created_at AT TIME ZONE 'Asia/Kolkata')::date <= ${to}::date)
                        ORDER BY id DESC LIMIT ${Math.min(2000, Math.max(1, Number(limit) || 500))}`;
  const out = { bookings: 0, ok: 0, toLook: [], totals: { in: 0, cash: 0, coupon: 0, credit: 0, refunded: 0, refundsMoving: 0, refundsFailed: 0, creditMade: 0,
    hostShare: 0, hostSent: 0, hostNotSent: 0, tds: 0, aervaCommission: 0, aervaFee: 0, gst: 0, depositsHeld: 0, difference: 0 } };
  for (const { id } of ids) {
    const t = await trail(sql, id);
    if (!t) continue;
    out.bookings++;
    const T = out.totals;
    T.in += t.in.total; T.cash += t.in.cash; T.coupon += t.in.coupon; T.credit += t.in.credit;
    T.refunded += t.out.refunded; T.refundsMoving += t.out.refundsMoving; T.refundsFailed += t.out.refundsFailed; T.creditMade += t.out.creditMade;
    T.hostShare += t.host.share; T.hostSent += t.host.sentNet; T.hostNotSent += t.host.notSent; T.tds += t.host.tds;
    T.aervaCommission += t.aerva.commission; T.aervaFee += t.aerva.serviceFee; T.gst += t.gst; T.depositsHeld += t.deposit.held; T.difference += t.check.difference;
    if (t.check.ok) out.ok++;
    else out.toLook.push({ id: t.booking.id, code: t.booking.code, listing: t.booking.listing, status: t.booking.status, in: t.in.total, difference: t.check.difference, problems: t.check.problems });
  }
  Object.keys(out.totals).forEach(k => { out.totals[k] = r2(out.totals[k]); });
  return out;
}

module.exports = { trail, reconcile, r2 };
