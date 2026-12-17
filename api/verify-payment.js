// /api/verify-payment.js
// Confirms a payment is genuine before a booking is treated as paid.
//
// The browser posts Razorpay's { razorpay_order_id, razorpay_payment_id,
// razorpay_signature } here right after paying. The signature is
// re-computed server-side with the Key Secret — a forged or tampered
// response is refused. Everything after that (asking Razorpay about the
// payment itself, re-checking the dates and coupon, writing the order
// rows, deposits, co-host shares, emails) lives in _confirm-booking.js,
// shared with the payment_reconcile job that records payments whose
// browser never came back.
//
// A guest whose details are not verified yet (name, phone code, photo ID —
// _guest-verify.js, only while GUEST_VERIFICATION_REQUIRED is on) pays as
// always, but the answer is { verified: false, held: {…} }: the payment is
// held and becomes a booking once the details are verified.
//
// Security deposit lifecycle (see orders.deposit_status):
//   'held'     — set when payment is confirmed; released 7 days after
//                departure unless the host raises a concern.
//   'disputed' — host-listings.js raiseDispute.
//   'refunded' — _deposits.js (scheduler / admin).
//   'resolved' — admin resolves a dispute (get-pending-listings.js).

require('./_env'); // production vs UAT safety rails — must load first
const { verifyRazorpaySignature } = require('./_razorpay-verify');
const Razorpay = require('razorpay');
const { neon } = require('@neondatabase/serverless');
const { confirmBooking } = require('./_confirm-booking');
const { verifyToken } = require('./_approval-token');

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});
const sql = neon(process.env.DATABASE_URL);

// Group booking payments (_group-bookings.js) have no checkout cart: they
// are found by their claim.
async function isGroupPayment(oid) {
  try { return (await sql`SELECT 1 FROM group_claims WHERE razorpay_order_id = ${oid}`).length > 0; } catch (e) { return false; }
}
async function groupClaimFor(oid) {
  try { return (await sql`SELECT g.token, c.status, c.failed_reason FROM group_claims c JOIN group_bookings g ON g.id = c.group_id WHERE c.razorpay_order_id = ${oid}`)[0] || null; } catch (e) { return null; }
}

module.exports = async (req, res) => {
  const allowedOrigin = 'https://aerva.in';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    let { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    let source = 'browser';
    // { checkOrder: <razorpay order id> } — the page asks "did my payment go
    // through?" when Razorpay's own answer never reached it: a card paid
    // with a bank OTP page, a window closed or timed out mid-payment, a
    // phone that switched apps. Only the account that made the checkout may
    // ask, and Razorpay itself is asked which payment (if any) completed.
    if (req.body && req.body.checkOrder) {
      const oid = String(req.body.checkOrder).slice(0, 64);
      const auth = String(req.headers['authorization'] || '');
      const tok = auth.startsWith('Bearer ') ? verifyToken(auth.slice(7)) : null;
      if (!tok || tok.action !== 'guest-session') return res.status(401).json({ error: 'Please log in again.' });
      let cart = null;
      try { cart = (await sql`SELECT guest_id FROM checkout_carts WHERE razorpay_order_id = ${oid} LIMIT 1`)[0]; } catch (e) { /* no carts table */ }
      if (!cart) { try { cart = (await sql`SELECT guest_id FROM group_claims WHERE razorpay_order_id = ${oid} LIMIT 1`)[0]; } catch (e) { /* before the database update */ } }
      if (!cart || Number(cart.guest_id) !== Number(tok.listingId)) return res.status(404).json({ error: 'Payment not found.' });
      let pay = null;
      try {
        const list = await razorpay.orders.fetchPayments(oid);
        const items = (list && list.items) || [];
        pay = items.find(p => p.status === 'captured') || items.find(p => p.status === 'authorized') || null;
        if (!pay) {
          const failed = items.length && items.every(p => p.status === 'failed');
          return res.status(200).json({ verified: false, waiting: !failed, failed: !!failed });
        }
      } catch (err) {
        console.error('checkOrder: Razorpay lookup failed:', oid, err.message);
        return res.status(200).json({ verified: false, waiting: true });
      }
      razorpay_order_id = oid; razorpay_payment_id = pay.id; source = 'browser-check';
    } else {
      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({ error: 'The payment details are missing. Please try again.' });
      }
      if (!verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
        // A forged or tampered response — never confirm the booking.
        return res.status(400).json({ verified: false });
      }
    }

    const result = await confirmBooking(sql, razorpay, {
      razorpayOrderId: razorpay_order_id, razorpayPaymentId: razorpay_payment_id, source
    });

    // The booking's confirmation code(s), shown on the page straight away:
    // [{ item, code }]. A repeat call reads them back from the booking.
    const codesFor = async () => {
      try {
        return (await sql`SELECT suite_name, confirmation_code FROM orders
                          WHERE razorpay_order_id = ${razorpay_order_id} AND status = 'paid' AND confirmation_code IS NOT NULL ORDER BY id`)
          .map(r => ({ item: r.suite_name, code: r.confirmation_code }));
      } catch (err) { return []; }
    };
    // What the page shows on its "Booking confirmed" screen: each booking
    // in this payment, and what was paid. Only ever for a payment whose
    // Razorpay signature checked out above.
    const summaryFor = async () => {
      try {
        const rows = await sql`
          SELECT o.id, o.suite_name, o.arrival, o.departure, o.nights, o.guests, o.confirmation_code, o.guest_email,
                 o.listing_id, l.listing_type, l.check_in_time, l.check_out_time, l.city,
                 -- What the guest was charged, so the confirmation can show
                 -- the same breakdown they agreed to at checkout (owner,
                 -- 14 Nov 2026) rather than one total with no parts.
                 o.subtotal, o.discount_amount, o.gst, o.guest_service_fee, o.deposit_amount, o.total,
                 o.coupon_discount, o.fee_credit_used,
                 -- Not on every database yet: read through to_jsonb so an
                 -- older one returns null instead of failing the query.
                 to_jsonb(o)->>'free_cancel_fee' AS free_cancel_fee,
                 to_jsonb(o)->>'free_cancel_gst' AS free_cancel_gst, to_jsonb(o)->>'fee_gst_rate' AS fee_gst_rate
          FROM orders o LEFT JOIN listings l ON l.id = o.listing_id
          WHERE o.razorpay_order_id = ${razorpay_order_id} AND o.status = 'paid' ORDER BY o.id`;
        let paid = null, currency = 'INR', method = null;
        try {
          const p = await razorpay.payments.fetch(razorpay_payment_id);
          paid = Number(p.amount) / 100; currency = p.currency || 'INR'; method = p.method || null;
        } catch (e) { /* the summary still shows, without the amount */ }
        // A DATE column comes back as midnight in the server's own time zone:
        // read it back the same way, never through UTC (which can shift a day).
        const day = (d) => {
          if (!d) return null;
          if (typeof d === 'string') return d.slice(0, 10);
          const pad = (n) => String(n).padStart(2, '0');
          return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        };
        // Added up across every booking in this one payment — a guest who
        // booked two homes together paid one amount and should see one
        // breakdown of it.
        const sum = (f) => rows.reduce((t, r) => t + (Number(r[f]) || 0), 0);
        const feeGst = rows.reduce((t, r) => t + require('./_rates').splitFee(Number(r.guest_service_fee) || 0, r.fee_gst_rate).gst, 0);
        const charges = {
          stay: sum('subtotal'), discount: sum('discount_amount'),
          freeCancel: sum('free_cancel_fee'),
          // GST on the service fee (18% from 18 Dec 2026) is shown inside GST, as at checkout.
          gst: sum('gst') + sum('free_cancel_gst'),
          fee: sum('guest_service_fee') - feeGst, feeGst, deposit: sum('deposit_amount'),
          coupon: sum('coupon_discount'), credit: sum('fee_credit_used'),
          total: sum('total')
        };
        return {
          email: rows[0] ? rows[0].guest_email : null,
          paid, currency, method, paymentId: razorpay_payment_id, charges,
          items: rows.map(r => ({
            orderId: r.id, name: r.suite_name, arrival: day(r.arrival), departure: day(r.departure),
            nights: Number(r.nights) || null, guests: Number(r.guests) || null, code: r.confirmation_code || null,
            experience: r.listing_type === 'experience', city: r.city || null,
            checkIn: r.check_in_time || null, checkOut: r.check_out_time || null
          }))
        };
      } catch (err) { console.error('booking summary failed:', err.message); return null; }
    };
    // A payment for places in a group booking: the page goes back to the
    // group's live status (a repeat call finds the same answer).
    if (result.group || (result.status === 'duplicate' && await isGroupPayment(razorpay_order_id))) {
      if (result.status === 'conflict') return res.status(200).json({ verified: false, refunded: true, message: result.message, group: result.group || null });
      if (result.status === 'confirmed') return res.status(200).json({ verified: true, group: result.group });
      if (result.status === 'duplicate') {
        const c = await groupClaimFor(razorpay_order_id) || {};
        if (c.status === 'paid') return res.status(200).json({ verified: true, alreadyConfirmed: true, group: { token: c.token } });
        return res.status(200).json({ verified: false, refunded: c.status === 'rejected', alreadyHandled: true, group: { token: c.token },
          message: c.status === 'rejected' ? `${c.failed_reason || 'This payment was not counted.'} It is being refunded in full.` : 'This payment is still being checked. Please do not pay again.' });
      }
    }
    switch (result.status) {
      case 'confirmed': return res.status(200).json({ verified: true, confirmationCodes: result.confirmationCodes || [], summary: await summaryFor() });
      // Instant book off: the request is with the host; nothing is taken yet.
      case 'requested': return res.status(200).json({ verified: false, requested: true, request: result.request,
        message: 'Your request has been sent to the host. Your payment is held, not taken: it is taken only if the host accepts within 24 hours.' });
      // Paid, but the guest's details are not verified yet (_guest-verify.js):
      // no booking, code or host email exists. The page shows "Your booking
      // will be confirmed once your details are submitted and verified."
      case 'held': return res.status(200).json({ verified: false, held: result.held, message: result.held && result.held.message });
      case 'duplicate': {
        // A held payment asked about again: still waiting, or what became of it.
        const hold = await require('./_guest-verify').byOrder(sql, razorpay_order_id);
        if (hold && ['waiting', 'confirming'].includes(hold.status)) return res.status(200).json({ verified: false, held: hold.view, message: hold.view.message });
        if (hold && ['refunding', 'refunded'].includes(hold.status)) {
          return res.status(200).json({ verified: false, refunded: true, message: `${hold.outcome || 'Your details were not verified in time.'} The booking was not made, and your payment is being refunded in full — we have emailed you the details.` });
        }
        // Already recorded — by an earlier call, or by the reconcile job.
        const codes = await codesFor();
        return res.status(200).json({ verified: true, alreadyConfirmed: true, confirmationCodes: codes, summary: await summaryFor() });
      }
      // Dates or coupon taken by another payment: nothing is booked and
      // the guest is refunded in full. `message` is what the page shows.
      case 'conflict': return res.status(200).json({ verified: false, refunded: true, message: result.message });
      // Approved after its window: not captured, nothing booked, nothing to refund.
      case 'not_taken': return res.status(200).json({ verified: false, notTaken: true, message: result.message });
      // Payment not settled yet, or a temporary problem: nothing written,
      // and the payment_reconcile job finishes it within minutes.
      case 'pending':
      case 'error':
      default:
        return res.status(200).json({
          verified: false, pending: true,
          message: result.userMessage || 'Your payment was received. We are still confirming your booking — you will get an email within a few minutes. Please do not pay again.'
        });
    }
  } catch (err) {
    console.error('verify-payment error:', err);
    return res.status(500).json({ error: 'We could not confirm your payment just now. If money was taken, we check it again automatically and email you; please do not pay twice.' });
  }
};
