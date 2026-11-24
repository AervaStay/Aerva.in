// /api/_refund-guard.js — one payment, refunded once. Not an endpoint.
//
// Owner, 24 Nov 2026: "if manually refund issues, collect that transaction
// id and no further issue can be allowed to refund. this will avoid double
// refund", then "Aerva should check with Razorpay and collect refund
// information".
//
// Refunds can be made in two places: by Aerva (through the API, every
// refund tagged with notes.aerva_refund_key) and by a person in the Razorpay
// Dashboard. Until 24 Nov 2026 Aerva only knew about its own. A refund made
// by hand — which is how refunds had to be done while Razorpay answered
// "Access is forbidden" to API refunds — was invisible to it, so the
// automatic retries, a cancellation or a representative could refund the
// same payment again the moment the API started working.
//
// So, before ANY refund is sent:
//   1. Aerva's own record: a payment with a refund made by hand on file is
//      never refunded again, by anything.
//   2. Razorpay itself: the payment's refunds are read. One Aerva did not
//      make (no aerva_refund_key) is a refund made by hand: it is recorded
//      — its refund id, amount, status and date — and this refund stops.
// And on a schedule (refund_sync, every 15 minutes) Aerva looks at every
// payment it still owes back and collects any refund made by hand, so the
// record is right without anybody typing a refund id in.
//
// Never throws on a Razorpay read error: if the refunds cannot be read, the
// payment's own amount_refunded is used, and if that cannot be read either,
// Aerva's record decides.

const userError = (message, status = 400) => Object.assign(new Error(message), { isUserFacing: true, status });
const inr = (paise) => '₹' + (Math.round(Number(paise) || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const day = (d) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

const notReady = (err) => err && (err.code === '42P01' || err.code === '42703');

// What is on file for this payment: refunds made by hand, newest first.
async function onFile(sql, paymentId) {
  if (!paymentId) return [];
  try {
    return await sql`SELECT * FROM manual_refunds WHERE razorpay_payment_id = ${String(paymentId)} ORDER BY refunded_at DESC NULLS LAST, id DESC`;
  } catch (err) { if (notReady(err)) return []; throw err; }
}

// Record a refund made by hand. Idempotent by refund id.
async function record(sql, { paymentId, refundId, amountPaise, status, refundedAt, source = null, sourceId = null, by = 'razorpay check', actionId = null }) {
  try {
    const row = (await sql`
      INSERT INTO manual_refunds (razorpay_payment_id, razorpay_refund_id, amount_paise, status, refunded_at, source, source_id, recorded_by, action_id)
      VALUES (${String(paymentId)}, ${String(refundId)}, ${Math.round(Number(amountPaise) || 0)}, ${status || null},
              ${refundedAt ? new Date(refundedAt).toISOString() : null}, ${source}, ${sourceId}, ${by}, ${actionId})
      ON CONFLICT (razorpay_refund_id) DO UPDATE SET status = COALESCE(EXCLUDED.status, manual_refunds.status),
        source = COALESCE(manual_refunds.source, EXCLUDED.source), source_id = COALESCE(manual_refunds.source_id, EXCLUDED.source_id)
      RETURNING *, (xmax = 0) AS inserted`)[0];
    if (row && row.inserted) {
      try {
        await require('./_audit-log').logAudit(sql, { action: 'manual_refund_recorded', success: true, actorType: 'system', actorIdentifier: by,
          targetType: 'payment', targetId: null, metadata: { paymentId, refundId, amountPaise: Math.round(Number(amountPaise) || 0), status, source, sourceId, actionId } });
      } catch (e) { /* the record itself is what matters */ }
    }
    return row;
  } catch (err) { if (notReady(err)) return null; throw err; }
}

// Ask Razorpay what has been refunded on this payment, and record every
// refund Aerva did not make. Returns { amount, refunded, manual: [rows] }
// (paise), or null when Razorpay could not be read at all.
async function checkRazorpay(sql, razorpay, paymentId, { source = null, sourceId = null } = {}) {
  if (!razorpay || !paymentId) return null;
  let pay = null, refunds = null;
  try { pay = await razorpay.payments.fetch(paymentId); } catch (e) { pay = null; }
  try {
    const list = await razorpay.payments.fetchMultipleRefund(paymentId, { count: 100 });
    refunds = (list && list.items) || [];
  } catch (e) { refunds = null; }
  if (!pay && !refunds) return null;
  const manual = [];
  for (const r of refunds || []) {
    if (r.status === 'failed') continue;
    if (r.notes && r.notes.aerva_refund_key) continue;          // one of Aerva's own
    // Refunds Aerva sent before refunds were tagged carried reason notes
    // (host coupon duplicates); those are Aerva's too.
    if (r.notes && (r.notes.reason || r.notes.couponId)) continue;
    const row = await record(sql, { paymentId, refundId: r.id, amountPaise: r.amount, status: r.status,
      refundedAt: r.created_at ? new Date(Number(r.created_at) * 1000) : null, source, sourceId });
    manual.push(row || { razorpay_refund_id: r.id, amount_paise: r.amount, status: r.status });
  }
  if (manual.length) { try { await flagIfStillBooked(sql, paymentId); } catch (e) { console.error('refund flag failed:', e.message); } }
  return { amount: pay ? Number(pay.amount) : null, refunded: pay ? Number(pay.amount_refunded || 0) : null, refunds: refunds || [], manual, refundsRead: !!refunds };
}

// ---- Refunded by hand, still booked: tell super admins and reviewers NOW ----
// Owner, 24 Nov 2026: "FLAG THEM IMMEDIATELY TO SUPER ADMIN AND REVIEWER".
// A booking whose payment was refunded by hand in the Dashboard but which
// is still booked — the money went back, the stay did not go — is the one
// case Aerva cannot settle itself: cancelling decides the host's payout and
// the guest's dates. So every super admin and reviewer is emailed the
// moment it is found (once per refund), and it stays on Admin →
// Transactions as "Refunded by hand — booking still stands" until somebody
// clears it.
async function flagIfStillBooked(sql, paymentId) {
  const booked = await sql`SELECT o.id, o.confirmation_code, o.suite_name, o.arrival, o.departure, o.guest_email, o.total
                           FROM orders o WHERE o.razorpay_payment_id = ${String(paymentId)} AND o.status = 'paid' ORDER BY o.id`;
  if (!booked.length) return null;
  const ids = booked.map(o => Number(o.id));
  const fresh = await sql`UPDATE manual_refunds SET flagged_at = now(), flag_order_ids = ${ids}
                          WHERE razorpay_payment_id = ${String(paymentId)} AND flagged_at IS NULL RETURNING *`;
  if (!fresh.length) return null;                 // already flagged
  const total = fresh.reduce((t, r) => t + Number(r.amount_paise || 0), 0);
  const to = await alertList(sql);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const html = `<div style="font-family:sans-serif; max-width:560px;">
    <p style="font-size:16px;"><strong>Refunded by hand in Razorpay, but the booking still stands.</strong></p>
    <p>${fresh.map(r => `<strong>${esc(r.razorpay_refund_id)}</strong> — ${inr(r.amount_paise)}${r.refunded_at ? ' on ' + day(r.refunded_at) : ''}`).join('<br>')}<br>
       on payment <strong>${esc(paymentId)}</strong> (${inr(total)} refunded by hand in all).</p>
    <p>Still booked:</p><ul>${booked.map(o => `<li>${esc(o.confirmation_code || '#' + o.id)} — ${esc(o.suite_name)}, ${esc(String(o.arrival).slice(0, 10))} to ${esc(String(o.departure).slice(0, 10))}, ${esc(o.guest_email)}</li>`).join('')}</ul>
    <p>Aerva will not refund this payment again, and it has not cancelled anything. Decide whether the stay is cancelled (and what the host is paid), or whether the refund was a goodwill amount and the stay goes ahead. It stays flagged on <strong>Admin → Transactions</strong> until it is cleared there.</p></div>`;
  if (process.env.RESEND_API_KEY && to.length) {
    try {
      await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'Aerva Admin <hello@aerva.in>', to, subject: `URGENT — refunded by hand but still booked: ${booked.map(o => o.confirmation_code || '#' + o.id).join(', ')}`, html }) });
    } catch (e) { console.error('refund flag email failed:', e.message); }
  }
  try {
    await require('./_audit-log').logAudit(sql, { action: 'refunded_by_hand_still_booked', success: false, actorType: 'system', actorIdentifier: 'refund check',
      targetType: 'order', targetId: ids[0], metadata: { paymentId, refunds: fresh.map(r => r.razorpay_refund_id), amountPaise: total, orderIds: ids, told: to } });
  } catch (e) { /* the row and the email are the record */ }
  return { flagged: fresh.length, orderIds: ids, told: to };
}
// Every super admin and every reviewer (and the SUPER_ADMIN_EMAILS list).
async function alertList(sql) {
  const set = new Set(String(process.env.SUPER_ADMIN_EMAILS || process.env.ADMIN_ALERT_EMAIL || 'hello@aerva.in').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
  try {
    const rows = await sql`SELECT email FROM admins a WHERE a.removed_at IS NULL
                             AND (COALESCE((to_jsonb(a)->>'super_admin')::boolean, false) OR COALESCE(to_jsonb(a)->>'role', '') = 'reviewer')`;
    rows.forEach(r => r.email && set.add(String(r.email).toLowerCase()));
  } catch (e) { /* the env list still gets it */ }
  return [...set];
}

// Cleared from Admin → Transactions once somebody has dealt with it.
async function clearFlag(sql, { refundId, by }) {
  const r = await sql`UPDATE manual_refunds SET cleared_at = now(), cleared_by = ${by || null}
                      WHERE razorpay_refund_id = ${String(refundId)} AND flagged_at IS NOT NULL AND cleared_at IS NULL RETURNING *`;
  if (!r.length) throw userError('Nothing to clear — it is not flagged, or it was already cleared.', 409);
  try {
    await require('./_audit-log').logAudit(sql, { action: 'refunded_by_hand_flag_cleared', success: true, actorType: 'admin', actorIdentifier: by || 'admin',
      targetType: 'payment', targetId: null, metadata: { refundId, paymentId: r[0].razorpay_payment_id, orderIds: r[0].flag_order_ids } });
  } catch (e) { /* cleared regardless */ }
  return { cleared: true };
}

function stopMessage(rows) {
  const r = rows[0];
  const total = rows.reduce((t, x) => t + Number(x.amount_paise || 0), 0);
  return `This payment was already refunded by hand in the Razorpay Dashboard (${r.razorpay_refund_id}${rows.length > 1 ? ` and ${rows.length - 1} more` : ''}, ${inr(total)}${r.refunded_at ? ' on ' + day(r.refunded_at) : ''}). Aerva makes no further refund on it, so it can never be refunded twice.`;
}

// THE CHECK, before any refund is sent. Throws a user-facing 409 when the
// payment has a refund made by hand — on file, or found now in Razorpay.
async function guardRefund(sql, razorpay, paymentId, ctx = {}) {
  if (!paymentId) return;
  let rows = await onFile(sql, paymentId);
  if (!rows.length && razorpay) {
    const seen = await checkRazorpay(sql, razorpay, paymentId, ctx);
    if (seen && seen.manual.length) rows = await onFile(sql, paymentId);
    if (!rows.length && seen && seen.manual.length) rows = seen.manual;
  }
  if (rows.length) throw Object.assign(userError(stopMessage(rows), 409), { manualRefund: true, refunds: rows });
}

// For proposals: the same check, from what is on file only (no Razorpay
// call while a representative is typing). The refund itself checks again.
async function stopIfRefundedByHand(sql, paymentId) {
  const rows = await onFile(sql, paymentId);
  if (rows.length) throw Object.assign(userError(stopMessage(rows), 409), { manualRefund: true });
}

// ---- refund_sync: collect refunds made by hand ----
// Every payment Aerva still owes back (a refund that failed or has not been
// made) is checked against Razorpay. A refund made by hand that covers it is
// adopted: recorded, and the owed refund marked done with that refund id, so
// the automatic retries stop and nothing is refunded twice.
async function syncOwed(sql, razorpay, { deadlineMs = 4000, limit = 25 } = {}) {
  const started = Date.now();
  const out = { checked: 0, adopted: 0, found: 0 };
  if (!razorpay) return { ...out, skipped: 'Razorpay keys not set' };
  const soft = async (q) => { try { return await q; } catch (e) { if (notReady(e)) return []; throw e; } };
  const owed = [
    ...(await soft(sql`SELECT 'group_claim' AS source, id, razorpay_payment_id AS pid, COALESCE(refund_amount, amount * 100)::bigint AS want
                        FROM group_claims WHERE razorpay_payment_id IS NOT NULL AND refund_status IN ('failed', 'creating')
                          AND COALESCE(refund_claimed_at, created_at) < now() - interval '2 minutes'
                        ORDER BY id DESC LIMIT ${limit}`)),
    ...(await soft(sql`SELECT 'verification_hold' AS source, id, razorpay_payment_id AS pid, COALESCE(refund_amount, amount_paise)::bigint AS want
                        FROM verification_holds WHERE status = 'refunded' AND refund_status IN ('failed', 'creating')
                        ORDER BY id DESC LIMIT ${limit}`)),
    ...(await soft(sql`SELECT 'refund' AS source, id, razorpay_payment_id AS pid, amount::bigint AS want, kind
                        FROM refunds WHERE status IN ('failed', 'new', 'creating') AND razorpay_payment_id IS NOT NULL
                          AND created_at < now() - interval '2 minutes'
                        ORDER BY id DESC LIMIT ${limit}`))
  ];
  for (const o of owed) {
    if (Date.now() - started > deadlineMs) break;
    out.checked++;
    let seen;
    try { seen = await checkRazorpay(sql, razorpay, o.pid, { source: o.source, sourceId: Number(o.id) }); } catch (e) { continue; }
    if (!seen || !seen.manual.length) continue;
    out.found += seen.manual.length;
    const got = seen.manual.reduce((t, r) => t + Number(r.amount_paise || r.amount || 0), 0);
    const rid = seen.manual[0].razorpay_refund_id || seen.manual[0].id;
    if (got < Number(o.want)) continue;     // less than owed: recorded (so nothing more goes out automatically), left for a person
    // A cancellation refund that failed leaves its booking standing: the
    // cancellation happens only after its refund. Marking the refund done
    // would leave a refunded stay still booked, so it is recorded (and
    // blocked) but left for a person to cancel.
    if (o.source === 'refund' && /^cancellation/.test(String(o.kind || ''))) continue;
    const note = `Refunded by hand in the Razorpay Dashboard (${rid}); found by Aerva's check with Razorpay.`;
    if (o.source === 'group_claim') {
      await sql`UPDATE group_claims SET refund_status = 'processed', razorpay_refund_id = ${rid}, refunded_at = COALESCE(refunded_at, now()),
                  refund_reason = ${String(note).slice(0, 400)} WHERE id = ${o.id} AND refund_status IN ('failed', 'creating')`;
    } else if (o.source === 'verification_hold') {
      await sql`UPDATE verification_holds SET refund_status = 'processed', razorpay_refund_id = ${rid}, refunded_at = COALESCE(refunded_at, now()), refund_error = NULL
                WHERE id = ${o.id} AND refund_status IN ('failed', 'creating')`;
    } else {
      await sql`UPDATE refunds SET status = 'processed', razorpay_refund_id = ${rid}, failure_reason = ${note}
                WHERE id = ${o.id} AND status IN ('failed', 'new', 'creating')`;
    }
    out.adopted++;
  }
  // Then bookings still booked, in turn, oldest check first: a refund made
  // by hand on a booking Aerva owes nothing on is found within a few runs
  // and flagged (flagIfStillBooked, inside checkRazorpay).
  const booked = await soft(sql`
    SELECT o.razorpay_payment_id AS pid FROM orders o
    LEFT JOIN refund_checks rc ON rc.razorpay_payment_id = o.razorpay_payment_id
    WHERE o.status = 'paid' AND o.razorpay_payment_id IS NOT NULL AND o.departure >= current_date - 7
      AND (rc.checked_at IS NULL OR rc.checked_at < now() - interval '6 hours')
    GROUP BY o.razorpay_payment_id, rc.checked_at
    ORDER BY rc.checked_at NULLS FIRST LIMIT ${limit}`);
  for (const b of booked) {
    if (Date.now() - started > deadlineMs) break;
    out.bookingsChecked = (out.bookingsChecked || 0) + 1;
    try {
      const seen = await checkRazorpay(sql, razorpay, b.pid, { source: 'booking' });
      if (seen && seen.manual.length) out.found += seen.manual.length;
      await sql`INSERT INTO refund_checks (razorpay_payment_id, checked_at) VALUES (${b.pid}, now())
                ON CONFLICT (razorpay_payment_id) DO UPDATE SET checked_at = now()`;
    } catch (e) { if (!notReady(e)) console.error('refund check failed for', b.pid, e.message); }
  }
  return out;
}

module.exports = { guardRefund, stopIfRefundedByHand, checkRazorpay, record, onFile, syncOwed, flagIfStillBooked, clearFlag, alertList };
