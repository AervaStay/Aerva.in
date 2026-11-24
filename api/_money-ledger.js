// /api/_money-ledger.js — every rupee in and out, in one list. Not an endpoint.
//
// Admin → Transactions (GET /api/get-listings?transactions=1) reads this. It
// is for matching Aerva's own records against the Razorpay dashboard, so
// every row carries the Razorpay id that row would be found under:
//   money in   — razorpay_payment_id  (a guest's payment)
//   money out  — razorpay_refund_id   (a refund to a guest)
//              — razorpayx_payout_id  (a payout to a host or co-host)
// Nothing here changes anything; it only reads.
//
// Where each row comes from, and why that is the whole of it:
//   orders          — a guest's payment for a booking. One payment can pay
//                     for several bookings (a cart), so the rows are grouped
//                     by payment id and the amounts added up.
//   group_claims    — one payment per person in a group booking. The order
//                     row for a group carries the organiser's payment id, so
//                     group orders are left out above to avoid counting twice.
//   booking_changes — the extra payment when a booking grew.
//   refunds         — every refund made against a booking, group bookings
//                     included (one row per payment refunded).
//   group_claims    — refunds of group payments made before there was a
//                     booking (the group fell through), which have no
//                     refunds row because there is no booking to hang it on.
//   payouts         — what Aerva pays hosts and co-hosts.
//
// Units, so the figures are right: orders.total, payouts.net and
// group_claims.amount are in rupees; refunds.amount and
// group_claims.refund_amount are in paise.

const PAGE = 200;
const MAX = 500;

// Rupees WITH paise (owner, 22 Nov 2026: a ₹0.45 TDS showed as ₹0 and
// nothing reconciled). Never rounded to the rupee.
const inr = (n) => Math.round((Number(n) || 0) * 100) / 100;
const paise = (n) => Math.round(Number(n) || 0) / 100;
const fmt = (n) => '₹' + inr(n).toLocaleString('en-IN', { minimumFractionDigits: inr(n) % 1 ? 2 : 0, maximumFractionDigits: 2 });
const name = (first, last, fallback) => (`${first || ''} ${last || ''}`.trim() || fallback || '');

// A booking's name for the list: its code if it has one, else #id.
const bookingLabel = (id, code) => (code ? String(code) : id ? '#' + id : '');

// What a refund was for, from refunds.kind. The kind carries the payment id
// after a colon when a refund was split over a group's payments.
function refundFor(kind) {
  const k = String(kind || '');
  if (/^deposit/.test(k)) return 'Security deposit back';
  if (/^cancellation/.test(k)) return 'Cancellation refund';
  if (/^change-pay-/.test(k)) return 'Extra payment refunded';
  if (/^change-/.test(k)) return 'Booking changed — difference back';
  if (/^dispute-/.test(k)) return 'Decided on a deposit dispute';
  if (/^goodwill-/.test(k)) return 'Goodwill refund';
  return 'Refund';
}
const PAYOUT_FOR = {
  booking: 'Booking payout',
  deposit: 'Paid from a guest’s deposit',
  'cohost-coupon': 'Co-host’s cancellation coupon'
};

// Refund status in plain words. 'new' and 'creating' mean Aerva has decided
// to refund it but Razorpay has not been asked yet (or the ask is in flight).
const REFUND_STATE = {
  new: 'Starting', creating: 'Starting', pending: 'With Razorpay', processed: 'Refunded', failed: 'Failed'
};
const PAYOUT_STATE = { due: 'Not sent yet', sent: 'Sent', failed: 'Failed', cancelled: 'Cancelled — not owed' };

// Why a payout has not gone out yet, in the order that matters
// (owner, 12 Nov 2026: "provide reason why not sent"). Read only.
const razorpayxReady = () => !!(process.env.RAZORPAYX_ACCOUNT_NUMBER && process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
function whyNotSent(r) {
  if (r.status === 'sent') return '';
  if (r.failure_reason) return 'The bank refused it: ' + String(r.failure_reason).slice(0, 120);
  if (r.status === 'failed') return 'The last attempt failed — retry it on the Payouts tab';
  if (Number(r.net) <= 0) return 'Nothing to pay on this one';
  if (r.bank_not_ready) return 'Their bank details are not approved yet';
  if (r.arriving_by && String(r.arriving_by).slice(0, 10) > new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10)) {
    return 'Due on ' + String(r.arriving_by).slice(0, 10);
  }
  if (!r.auto_eligible || !razorpayxReady()) return 'Automatic payouts are off — send it by hand, then Mark paid on the Payouts tab';
  return 'Waiting for the next payout run (every 4 hours)';
}

// The same question, answered for the person waiting for the money
// (owner, 12 Nov 2026, suggestion 3: a host should never have to guess
// why a payout has not arrived). Plain, and never the bank's own words:
// those can name internal codes. { why, fix } — `fix` names a page the
// host can act on, or ''.
function whyNotSentForPayee(r) {
  const hold = /^on hold/i.test(String(r.failure_reason || ''));
  if (r.status === 'sent') return { why: '', fix: '' };
  if (hold) return { why: 'Aerva is holding this while it looks at something a guest reported on arrival. It goes out as soon as that is settled.', fix: '' };
  if (Number(r.net) <= 0) return { why: 'There is nothing to pay out on this one.', fix: '' };
  if (r.bank_not_ready) return { why: 'Your bank details are not approved yet — Aerva cannot send money until they are.', fix: 'bank' };
  if (r.status === 'failed' || r.failure_reason) return { why: 'The last attempt did not go through at the bank. Aerva tries again by itself; if your account number or IFSC has changed, correct it and it goes on the next run.', fix: 'bank' };
  if (r.arriving_by && String(r.arriving_by).slice(0, 10) > new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10)) {
    return { why: 'On its way — with your bank by ' + String(r.arriving_by).slice(0, 10) + '.', fix: '' };
  }
  return { why: 'Waiting for the next payout run. Aerva sends payouts every few hours.', fix: '' };
}

function ready(sql) { return !!sql; }

// ---------------------------------------------------------------------
// The list. opts: { from, to, before, direction: 'in'|'out', q, limit }
// 'before' pages backwards in time: pass the last row's `at`.
// ---------------------------------------------------------------------
async function ledger(sql, opts = {}) {
  const limit = Math.max(1, Math.min(MAX, Math.floor(Number(opts.limit)) || PAGE));
  const from = opts.from ? String(opts.from).slice(0, 40) : null;
  // `to` is EXCLUSIVE here — the first moment not wanted — and every
  // comparison below is `< to`. The caller converts: the Transactions
  // endpoint takes the last day the owner wants included and passes the day
  // after it. Do not add a day here as well.
  const to = opts.to ? String(opts.to).slice(0, 40) : null;
  const before = opts.before ? String(opts.before).slice(0, 40) : null;
  const want = opts.direction === 'in' || opts.direction === 'out' ? opts.direction : null;
  // Where a rupee has got to, not which way it went (owner, 14 Nov 2026):
  //   waiting — decided, not sent yet (a payout still due)
  //   moving  — on its way (a refund Razorpay is still working through)
  //   failed  — the bank or Razorpay refused it
  //   done    — settled: received, refunded, or sent
  // A source that cannot hold the state asked for is skipped whole, so
  // "Not sent yet" does not page through thousands of payments to find none.
  const state = ['waiting', 'moving', 'failed', 'done'].includes(opts.state) ? opts.state : null;
  const q = String(opts.q || '').trim().slice(0, 120);
  const like = q ? '%' + q.toLowerCase() + '%' : null;
  // One extra row tells us whether there is another page.
  const take = limit + 1;

  const rows = [];
  const skipped = [];
  // A source that cannot be read (an older database without a table or
  // column) leaves the rest of the list alone and is named in the answer.
  const part = async (label, fn) => {
    try { (await fn()).forEach(r => rows.push(r)); }
    catch (err) { skipped.push(label); console.error('transactions: ' + label + ' not read:', err.message); }
  };

  // ---- Money in: a guest's payment for one or more bookings ----
  const moneyInFits = !state || state === 'done';
  if (want !== 'out' && moneyInFits) await part('booking payments', async () => {
    const got = await sql`
      SELECT o.razorpay_payment_id AS pid, min(o.razorpay_order_id) AS rz_order,
             min(o.created_at) AS at, count(*)::int AS bookings,
             sum(o.total)::numeric AS total, sum(o.fee_credit_used)::numeric AS credit,
             sum(COALESCE((to_jsonb(o)->>'coupon_discount')::numeric, 0))::numeric AS coupon,
             sum(COALESCE((SELECT sum(ch.difference) FROM booking_changes ch WHERE ch.order_id = o.id AND ch.status = 'applied'), 0))::numeric AS changed,
             min(o.id)::int AS order_id, min(o.confirmation_code) AS code,
             min(o.suite_name) AS listing, min(o.guest_email) AS email,
             min(o.guest_first_name) AS first_name, min(o.guest_last_name) AS last_name,
             min(o.charge_currency) AS currency, min(o.charge_amount)::numeric AS charge_amount,
             bool_or(o.status = 'cancelled') AS any_cancelled
        FROM orders o
       WHERE o.razorpay_payment_id IS NOT NULL
         AND o.group_booking_id IS NULL
         AND (${from}::text IS NULL OR (o.created_at AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
         AND (${to}::text IS NULL OR (o.created_at AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
         AND (${before}::timestamptz IS NULL OR o.created_at < ${before}::timestamptz)
         AND (${like}::text IS NULL OR lower(o.guest_email) LIKE ${like} OR lower(o.suite_name) LIKE ${like}
              OR lower(coalesce(o.confirmation_code, '')) LIKE ${like} OR lower(o.razorpay_payment_id) LIKE ${like}
              OR lower(o.razorpay_order_id) LIKE ${like} OR lower(coalesce(o.guest_first_name, '') || ' ' || coalesce(o.guest_last_name, '')) LIKE ${like})
       GROUP BY o.razorpay_payment_id
       ORDER BY min(o.created_at) DESC
       LIMIT ${take}`;
    return got.map(r => ({
      at: r.at, direction: 'in', what: r.bookings > 1 ? `Payment for ${r.bookings} bookings` : 'Payment for a booking',
      who: name(r.first_name, r.last_name, r.email), whoEmail: r.email || '', whoIs: 'Guest',
      bookingId: Number(r.order_id) || null, booking: bookingLabel(r.order_id, r.code), listing: r.listing || '',
      // What actually reached Razorpay: the booking as first paid (today's
      // total less what changes added or took off since), less any Aerva
      // coupon and Aerva credit — neither is money through Razorpay. (The
      // coupon was left in before 22 Nov 2026, so money in read too high.)
      amount: inr(Number(r.total) - Number(r.changed || 0) - Number(r.coupon || 0) - Number(r.credit || 0)),
      status: 'Received', why: r.any_cancelled ? 'A booking paid for by this payment was later cancelled' : '',
      paymentId: r.pid || '', refundId: '', payoutId: '', rzOrder: r.rz_order || '',
      note: [
        Number(r.coupon) > 0 ? `plus ${fmt(r.coupon)} paid with an Aerva coupon` : '',
        Number(r.credit) > 0 ? `plus ${fmt(r.credit)} paid with Aerva credit` : '',
        r.currency && r.currency !== 'INR' && r.charge_amount ? `charged ${r.currency} ${Number(r.charge_amount)}` : ''
      ].filter(Boolean).join(' · ')
    }));
  });

  // ---- Money in: one person's place in a group booking ----
  if (want !== 'out' && moneyInFits) await part('group payments', async () => {
    const got = await sql`
      SELECT c.id, c.amount::numeric AS amount, c.razorpay_payment_id AS pid, c.razorpay_order_id AS rz_order,
             COALESCE(c.paid_at, c.created_at) AS at, c.status AS claim_status, c.first_name, c.last_name, c.email, c.places, c.kind,
             g.order_id::int AS order_id, g.token, o.confirmation_code AS code, l.property_name AS listing,
             g.organiser_guest_id, c.guest_id
        FROM group_claims c
        JOIN group_bookings g ON g.id = c.group_id
        LEFT JOIN orders o ON o.id = g.order_id
        LEFT JOIN listings l ON l.id = g.listing_id
       -- Owner, 24 Nov 2026: a payment that arrived but did not count (the
       -- place had been given back) is still money in, and is refunded: it
       -- is listed too, so it can be found by its payment id.
       WHERE c.razorpay_payment_id IS NOT NULL AND c.status IN ('paid', 'rejected', 'failed', 'released')
         AND (${from}::text IS NULL OR (COALESCE(c.paid_at, c.created_at) AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
         AND (${to}::text IS NULL OR (COALESCE(c.paid_at, c.created_at) AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
         AND (${before}::timestamptz IS NULL OR COALESCE(c.paid_at, c.created_at) < ${before}::timestamptz)
         AND (${like}::text IS NULL OR lower(coalesce(c.email, '')) LIKE ${like} OR lower(coalesce(l.property_name, '')) LIKE ${like}
              OR lower(c.razorpay_payment_id) LIKE ${like} OR lower(coalesce(c.razorpay_order_id, '')) LIKE ${like}
              OR lower(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) LIKE ${like}
              OR lower(coalesce(o.confirmation_code, '')) LIKE ${like})
       ORDER BY COALESCE(c.paid_at, c.created_at) DESC
       LIMIT ${take}`;
    return got.map(r => r.claim_status !== 'paid' ? ({
      at: r.at, direction: 'in', what: 'Group booking — a payment that did not count',
      who: name(r.first_name, r.last_name, r.email), whoEmail: r.email || '', whoIs: 'Guest',
      bookingId: Number(r.order_id) || null, booking: bookingLabel(r.order_id, r.code), listing: r.listing || '',
      amount: inr(r.amount), status: 'Received — not counted, to be refunded',
      why: 'It arrived after this payment attempt had been closed, so it is refunded in full — see its refund row.',
      paymentId: r.pid || '', refundId: '', payoutId: '', rzOrder: r.rz_order || '', note: ''
    }) : ({
      at: r.at, direction: 'in',
      what: r.kind === 'gap' ? 'Group booking — the organiser paid the rest'
        : Number(r.organiser_guest_id) === Number(r.guest_id) ? 'Group booking — the organiser’s payment'
        : 'Group booking — one person’s payment',
      who: name(r.first_name, r.last_name, r.email), whoEmail: r.email || '', whoIs: 'Guest',
      bookingId: Number(r.order_id) || null, booking: bookingLabel(r.order_id, r.code), listing: r.listing || '',
      amount: inr(r.amount), status: r.order_id ? 'Received' : 'Received (booking not confirmed yet)',
      paymentId: r.pid || '', refundId: '', payoutId: '', rzOrder: r.rz_order || '',
      note: Number(r.places) ? `${Number(r.places)} place${Number(r.places) === 1 ? '' : 's'}` : ''
    }));
  });

  // ---- Money in: the extra payment when a booking grew ----
  if (want !== 'out' && moneyInFits) await part('change payments', async () => {
    const got = await sql`
      SELECT ch.id, ch.difference::numeric AS amount, ch.razorpay_payment_id AS pid, ch.razorpay_order_id AS rz_order,
             COALESCE(ch.applied_at, ch.accepted_at, ch.created_at) AS at, ch.summary,
             o.id::int AS order_id, o.confirmation_code AS code, o.suite_name AS listing,
             o.guest_email AS email, o.guest_first_name AS first_name, o.guest_last_name AS last_name
        FROM booking_changes ch
        JOIN orders o ON o.id = ch.order_id
       WHERE ch.razorpay_payment_id IS NOT NULL AND ch.difference > 0
         AND (${from}::text IS NULL OR (COALESCE(ch.applied_at, ch.accepted_at, ch.created_at) AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
         AND (${to}::text IS NULL OR (COALESCE(ch.applied_at, ch.accepted_at, ch.created_at) AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
         AND (${before}::timestamptz IS NULL OR COALESCE(ch.applied_at, ch.accepted_at, ch.created_at) < ${before}::timestamptz)
         AND (${like}::text IS NULL OR lower(o.guest_email) LIKE ${like} OR lower(o.suite_name) LIKE ${like}
              OR lower(ch.razorpay_payment_id) LIKE ${like} OR lower(coalesce(o.confirmation_code, '')) LIKE ${like})
       ORDER BY COALESCE(ch.applied_at, ch.accepted_at, ch.created_at) DESC
       LIMIT ${take}`;
    return got.map(r => ({
      at: r.at, direction: 'in', what: 'Booking changed — the guest paid the difference',
      who: name(r.first_name, r.last_name, r.email), whoEmail: r.email || '', whoIs: 'Guest',
      bookingId: Number(r.order_id) || null, booking: bookingLabel(r.order_id, r.code), listing: r.listing || '',
      amount: inr(r.amount), status: 'Received',
      paymentId: r.pid || '', refundId: '', payoutId: '', rzOrder: r.rz_order || '',
      note: String(r.summary || '').slice(0, 90)
    }));
  });

  // ---- Money in: a host paying for a guest's cancellation coupon ----
  // (host-listings.js buyCouponOrder → verifyCouponPayment). Money through
  // Razorpay like any other; it was missing from this list before 22 Nov 2026.
  if (want !== 'out' && moneyInFits) await part('coupon payments', async () => {
    const got = await sql`
      SELECT c.id, c.amount::numeric AS amount, c.razorpay_payment_id AS pid, c.razorpay_order_id AS rz_order, c.created_at AS at, c.status,
             c.source_order_id AS order_id, o.confirmation_code AS code, o.suite_name AS listing, h.name AS host_name, h.email AS host_email,
             c.paid_by_guest_id AS cohost_id, cg.name AS cohost_name, cg.email AS cohost_email
        FROM coupons c LEFT JOIN orders o ON o.id = c.source_order_id LEFT JOIN hosts h ON h.id = c.issuing_host_id
        LEFT JOIN guests cg ON cg.id = c.paid_by_guest_id AND NOT EXISTS (SELECT 1 FROM guests hg WHERE hg.id = c.paid_by_guest_id AND hg.host_id = c.issuing_host_id)
       WHERE c.razorpay_payment_id IS NOT NULL
         AND (${from}::text IS NULL OR (c.created_at AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
         AND (${to}::text IS NULL OR (c.created_at AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
         AND (${before}::timestamptz IS NULL OR c.created_at < ${before}::timestamptz)
         AND (${like}::text IS NULL OR lower(coalesce(h.email, '')) LIKE ${like} OR lower(coalesce(h.name, '')) LIKE ${like}
              OR lower(coalesce(cg.email, '')) LIKE ${like} OR lower(coalesce(cg.name, '')) LIKE ${like}
              OR lower(c.razorpay_payment_id) LIKE ${like} OR lower(coalesce(o.suite_name, '')) LIKE ${like} OR lower(coalesce(o.confirmation_code, '')) LIKE ${like})
       ORDER BY c.created_at DESC
       LIMIT ${take}`;
    // Paid by a co-host (paid_by_guest_id is a co-host's account, not the
    // host's own): labelled as the co-host's payment (owner, 22 Nov 2026).
    return got.map(r => { const co = !!(r.cohost_name || r.cohost_email); return {
      at: r.at, direction: 'in', what: co ? 'Co-host paid for the guest’s cancellation coupon' : 'Host paid for the guest’s cancellation coupon',
      who: co ? (r.cohost_name || r.cohost_email) : (r.host_name || r.host_email || 'Host'), whoEmail: co ? (r.cohost_email || '') : (r.host_email || ''), whoIs: co ? 'Co-host' : 'Host',
      bookingId: Number(r.order_id) || null, booking: bookingLabel(r.order_id, r.code), listing: r.listing || '',
      amount: inr(r.amount), status: 'Received', why: '',
      paymentId: r.pid || '', refundId: '', payoutId: '', rzOrder: r.rz_order || '',
      note: [co ? `for host ${r.host_name || r.host_email || ''}`.trim() : '',
             r.status === 'redeemed' ? 'The guest has used the coupon' : r.status === 'active' ? 'The guest has not used the coupon yet' : ''].filter(Boolean).join(' · ')
    }; });
  });

  // ---- Money out: refunds against a booking ----
  if (want !== 'in') await part('refunds', async () => {
    const got = await sql`
      SELECT r.id, r.kind, r.amount::numeric AS paise, r.status, r.razorpay_refund_id AS refund_id,
             r.razorpay_payment_id AS pid, r.created_at AS at, r.failure_reason,
             o.id::int AS order_id, o.confirmation_code AS code, o.suite_name AS listing,
             o.guest_email AS email, o.guest_first_name AS first_name, o.guest_last_name AS last_name,
             c.first_name AS payer_first, c.last_name AS payer_last, c.email AS payer_email
        FROM refunds r
        JOIN orders o ON o.id = r.order_id
        LEFT JOIN group_claims c ON c.razorpay_payment_id = r.razorpay_payment_id AND c.status = 'paid'
       WHERE (${from}::text IS NULL OR (r.created_at AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
         AND (${to}::text IS NULL OR (r.created_at AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
         AND (${before}::timestamptz IS NULL OR r.created_at < ${before}::timestamptz)
         AND (${state}::text IS NULL OR (${state} = 'failed' AND r.status = 'failed')
              OR (${state} = 'moving' AND r.status IN ('new', 'creating', 'pending'))
              OR (${state} = 'done' AND r.status = 'processed'))
         AND (${like}::text IS NULL OR lower(o.guest_email) LIKE ${like} OR lower(o.suite_name) LIKE ${like}
              OR lower(coalesce(r.razorpay_refund_id, '')) LIKE ${like} OR lower(r.razorpay_payment_id) LIKE ${like}
              OR lower(coalesce(o.confirmation_code, '')) LIKE ${like} OR lower(coalesce(c.email, '')) LIKE ${like})
       ORDER BY r.created_at DESC
       LIMIT ${take}`;
    return got.map(r => ({
      at: r.at, direction: 'out', what: refundFor(r.kind),
      who: name(r.payer_first || r.first_name, r.payer_last || r.last_name, r.payer_email || r.email),
      whoEmail: r.payer_email || r.email || '', whoIs: 'Guest',
      bookingId: Number(r.order_id) || null, booking: bookingLabel(r.order_id, r.code), listing: r.listing || '',
      amount: paise(r.paise), status: REFUND_STATE[r.status] || String(r.status || ''),
      why: r.failure_reason ? 'Razorpay refused it: ' + String(r.failure_reason).slice(0, 120)
        : r.status === 'new' || r.status === 'creating' ? 'Decided — Razorpay is being asked now (the refunds job runs every 15 minutes)'
        : r.status === 'pending' ? 'With Razorpay — usually in the guest’s account in 5–7 working days' : '',
      paymentId: r.pid || '', refundId: r.refund_id || '', payoutId: '', rzOrder: '',
      note: ''
    }));
  });

  // ---- Money out: refunds of group payments with no booking behind them ----
  if (want !== 'in') await part('group refunds', async () => {
    const got = await sql`
      SELECT c.id, c.refund_amount::numeric AS paise, c.refund_status AS status, c.razorpay_refund_id AS refund_id,
             c.razorpay_payment_id AS pid, COALESCE(c.refunded_at, c.refund_claimed_at) AS at, c.refund_reason,
             c.first_name, c.last_name, c.email, g.order_id::int AS order_id, l.property_name AS listing
        FROM group_claims c
        JOIN group_bookings g ON g.id = c.group_id
        LEFT JOIN listings l ON l.id = g.listing_id
       -- Failed ones too (owner, 24 Nov 2026): a refund Razorpay refused
       -- is exactly the one that has to be found here and done by hand.
       WHERE c.refund_amount > 0 AND c.refund_status IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.razorpay_payment_id = c.razorpay_payment_id)
         AND (${from}::text IS NULL OR (COALESCE(c.refunded_at, c.refund_claimed_at) AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
         AND (${to}::text IS NULL OR (COALESCE(c.refunded_at, c.refund_claimed_at) AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
         AND (${before}::timestamptz IS NULL OR COALESCE(c.refunded_at, c.refund_claimed_at) < ${before}::timestamptz)
         AND (${state}::text IS NULL OR (${state} = 'failed' AND c.refund_status = 'failed')
              OR (${state} = 'moving' AND c.refund_status IN ('creating', 'pending'))
              OR (${state} = 'done' AND c.refund_status = 'processed'))
         AND (${like}::text IS NULL OR lower(coalesce(c.email, '')) LIKE ${like} OR lower(coalesce(l.property_name, '')) LIKE ${like}
              OR lower(coalesce(c.razorpay_refund_id, '')) LIKE ${like} OR lower(coalesce(c.razorpay_payment_id, '')) LIKE ${like})
       ORDER BY COALESCE(c.refunded_at, c.refund_claimed_at) DESC
       LIMIT ${take}`;
    return got.map(r => ({
      at: r.at, direction: 'out', what: r.status === 'failed' ? 'Group payment — refund not made yet' : 'Group payment refunded',
      why: r.status === 'failed' ? 'Razorpay refused it: ' + String(r.refund_reason || '').split(' — ').pop().slice(0, 120) + '. Refund it by hand in the Razorpay Dashboard (Payments → this payment id → Issue Refund).'
        : r.status === 'creating' ? 'Decided — Razorpay is being asked now' : r.status === 'pending' ? 'With Razorpay — usually in the guest’s account in 5–7 working days' : '',
      who: name(r.first_name, r.last_name, r.email), whoEmail: r.email || '', whoIs: 'Guest',
      bookingId: Number(r.order_id) || null, booking: bookingLabel(r.order_id, null), listing: r.listing || '',
      amount: paise(r.paise), status: REFUND_STATE[r.status] || String(r.status || ''),
      paymentId: r.pid || '', refundId: r.refund_id || '', payoutId: '', rzOrder: '',
      note: r.refund_reason ? String(r.refund_reason).split(' — ')[0].slice(0, 90) : ''
    }));
  });

  // ---- Money out: payouts to hosts and co-hosts ----
  if (want !== 'in') await part('payouts', async () => {
    const got = await sql`
      SELECT p.id, p.kind, p.payee_type, p.net::numeric AS net, p.gross::numeric AS gross, p.tds::numeric AS tds,
             p.status, p.razorpayx_payout_id AS payout_id, p.reference, p.failure_reason, p.bank_label,
             p.auto_eligible, to_jsonb(p)->>'arriving_by' AS arriving_by,
             -- Not paid until the bank details are approved (api/_payouts.js).
             (p.payee_type = 'host' AND COALESCE(h.bank_status, '') <> 'verified') AS bank_not_ready,
             COALESCE(p.sent_at, p.created_at) AS at,
             o.id::int AS order_id, o.confirmation_code AS code, o.suite_name AS listing,
             h.name AS host_name, h.email AS host_email,
             gu.first_name AS co_first, gu.last_name AS co_last, gu.email AS co_email
        FROM payouts p
        LEFT JOIN orders o ON o.id = p.order_id
        LEFT JOIN hosts h ON h.id = p.host_id
        LEFT JOIN guests gu ON gu.id = p.payee_guest_id
       WHERE (${from}::text IS NULL OR (COALESCE(p.sent_at, p.created_at) AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
         AND (${to}::text IS NULL OR (COALESCE(p.sent_at, p.created_at) AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
         AND (${before}::timestamptz IS NULL OR COALESCE(p.sent_at, p.created_at) < ${before}::timestamptz)
         AND (${state}::text IS NULL OR (${state} = 'waiting' AND p.status = 'due')
              OR (${state} = 'failed' AND p.status = 'failed')
              OR (${state} = 'done' AND p.status = 'sent'))
         AND (${like}::text IS NULL OR lower(coalesce(h.email, '')) LIKE ${like} OR lower(coalesce(h.name, '')) LIKE ${like}
              OR lower(coalesce(gu.email, '')) LIKE ${like} OR lower(coalesce(o.suite_name, '')) LIKE ${like}
              OR lower(coalesce(p.razorpayx_payout_id, '')) LIKE ${like} OR lower(coalesce(p.reference, '')) LIKE ${like}
              OR lower(coalesce(o.confirmation_code, '')) LIKE ${like})
       ORDER BY COALESCE(p.sent_at, p.created_at) DESC
       LIMIT ${take}`;
    return got.map(r => ({
      at: r.at, direction: 'out',
      what: r.payee_type === 'cohost' && r.kind === 'booking' ? 'Co-host’s share of a booking' : (PAYOUT_FOR[r.kind] || 'Payout'),
      who: r.payee_type === 'cohost' ? name(r.co_first, r.co_last, r.co_email) : (r.host_name || r.host_email || ''),
      whoEmail: (r.payee_type === 'cohost' ? r.co_email : r.host_email) || '',
      whoIs: r.payee_type === 'cohost' ? 'Co-host' : 'Host',
      bookingId: Number(r.order_id) || null, booking: bookingLabel(r.order_id, r.code), listing: r.listing || '',
      amount: inr(r.net),
      // 'due' after the bank refused an attempt is a failure, not "not sent yet".
      status: r.status === 'due' && /^Last attempt:/.test(String(r.failure_reason || '')) ? 'Failed' : (PAYOUT_STATE[r.status] || String(r.status || '')),
      why: whyNotSent(r),
      paymentId: '', refundId: '', payoutId: r.payout_id || r.reference || '', rzOrder: '',
      note: [
        Number(r.tds) > 0 ? `${fmt(r.tds)} TDS held back` : '',
        r.bank_label || ''
      ].filter(Boolean).join(' · ')
    }));
  });

  // ---- Money out: refunds made by hand in the Razorpay Dashboard ----
  // (_refund-guard.js, 24 Nov 2026.) Only those no other row already shows:
  // a refund made by hand that settled an owed refund carries its refund
  // id on that row instead.
  if (want !== 'in') await part('refunds made by hand', async () => {
    const got = await sql`
      SELECT m.*, (SELECT string_agg(COALESCE(o.confirmation_code, '#' || o.id), ', ') FROM orders o WHERE o.razorpay_payment_id = m.razorpay_payment_id) AS bookings,
             (SELECT o.guest_email FROM orders o WHERE o.razorpay_payment_id = m.razorpay_payment_id ORDER BY o.id LIMIT 1) AS email,
             (SELECT o.suite_name FROM orders o WHERE o.razorpay_payment_id = m.razorpay_payment_id ORDER BY o.id LIMIT 1) AS listing
        FROM manual_refunds m
       WHERE NOT EXISTS (SELECT 1 FROM refunds r WHERE r.razorpay_refund_id = m.razorpay_refund_id)
         AND NOT EXISTS (SELECT 1 FROM group_claims c WHERE c.razorpay_refund_id = m.razorpay_refund_id)
         AND NOT EXISTS (SELECT 1 FROM verification_holds v WHERE v.razorpay_refund_id = m.razorpay_refund_id)
         AND (${from}::text IS NULL OR (COALESCE(m.refunded_at, m.created_at) AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
         AND (${to}::text IS NULL OR (COALESCE(m.refunded_at, m.created_at) AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
         AND (${before}::timestamptz IS NULL OR COALESCE(m.refunded_at, m.created_at) < ${before}::timestamptz)
         AND (${state}::text IS NULL OR (${state} = 'failed' AND m.flagged_at IS NOT NULL AND m.cleared_at IS NULL)
              OR (${state} = 'done' AND NOT (m.flagged_at IS NOT NULL AND m.cleared_at IS NULL)))
         AND (${like}::text IS NULL OR lower(m.razorpay_refund_id) LIKE ${like} OR lower(m.razorpay_payment_id) LIKE ${like})
       ORDER BY COALESCE(m.refunded_at, m.created_at) DESC
       LIMIT ${take}`;
    return got.map(r => {
      const open = r.flagged_at && !r.cleared_at;
      return {
        at: r.refunded_at || r.created_at, direction: 'out', what: 'Refunded by hand in the Razorpay Dashboard',
        who: r.email || '', whoEmail: r.email || '', whoIs: 'Guest',
        bookingId: null, booking: r.bookings || '', listing: r.listing || '',
        amount: paise(r.amount_paise), status: open ? 'Booking still stands — needs a decision' : 'Refunded',
        why: open ? 'Refunded by hand, but the booking was not cancelled. Decide whether the stay is cancelled or the refund was goodwill, then clear this.'
             : r.cleared_at ? `Cleared by ${r.cleared_by || 'an admin'}.` : 'Found by Aerva’s check with Razorpay. Aerva will never refund this payment again.',
        paymentId: r.razorpay_payment_id || '', refundId: r.razorpay_refund_id || '', payoutId: '', rzOrder: '',
        flagRefundId: open ? r.razorpay_refund_id : null,
        note: ''
      };
    });
  });

  rows.sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
  const page = rows.slice(0, limit);
  const more = rows.length > limit;
  return {
    rows: page,
    more,
    nextBefore: more && page.length ? page[page.length - 1].at : null,
    skipped,
    // Refunded by hand, still booked: shown above the list whatever the
    // filters, until cleared (owner, 24 Nov 2026: "FLAG THEM IMMEDIATELY").
    flagged: await flaggedRefunds(sql),
    totals: await totals(sql, { from, to, q, like })
  };
}
async function flaggedRefunds(sql) {
  try {
    const rows = await sql`SELECT m.razorpay_refund_id, m.razorpay_payment_id, m.amount_paise, m.refunded_at, m.flagged_at, m.flag_order_ids,
                                  (SELECT string_agg(COALESCE(o.confirmation_code, '#' || o.id) || ' — ' || o.suite_name, '; ') FROM orders o WHERE o.id = ANY(m.flag_order_ids)) AS bookings
                           FROM manual_refunds m WHERE m.flagged_at IS NOT NULL AND m.cleared_at IS NULL ORDER BY m.flagged_at DESC LIMIT 50`;
    return rows.map(r => ({ refundId: r.razorpay_refund_id, paymentId: r.razorpay_payment_id, amount: paise(r.amount_paise),
                            refundedAt: r.refunded_at, flaggedAt: r.flagged_at, bookings: r.bookings || '' }));
  } catch (err) { return []; }
}

// ---------------------------------------------------------------------
// The four figures above the list, over the whole range asked for (not
// only the page shown). 'Paid out' counts payouts actually sent; what is
// decided but not sent yet is its own figure, so the two are never added
// together by mistake.
// ---------------------------------------------------------------------
async function totals(sql, { from, to, like }) {
  const one = async (fn) => { try { return Number((await fn())[0].n) || 0; } catch (err) { return 0; } };
  const inPaid = await one(() => sql`
    SELECT COALESCE(sum(t.n), 0) AS n FROM (
      SELECT sum(o.total - o.fee_credit_used - COALESCE((to_jsonb(o)->>'coupon_discount')::numeric, 0)
                 - COALESCE((SELECT sum(ch.difference) FROM booking_changes ch WHERE ch.order_id = o.id AND ch.status = 'applied'), 0))::numeric AS n FROM orders o
       WHERE o.razorpay_payment_id IS NOT NULL AND o.group_booking_id IS NULL
         AND (${from}::text IS NULL OR (o.created_at AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
         AND (${to}::text IS NULL OR (o.created_at AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
         AND (${like}::text IS NULL OR lower(o.guest_email) LIKE ${like} OR lower(o.suite_name) LIKE ${like}
              OR lower(coalesce(o.confirmation_code, '')) LIKE ${like} OR lower(o.razorpay_payment_id) LIKE ${like})
      UNION ALL
      SELECT sum(c.amount)::numeric FROM group_claims c
       WHERE c.razorpay_payment_id IS NOT NULL AND c.status IN ('paid', 'rejected', 'failed', 'released')
         AND (${from}::text IS NULL OR (COALESCE(c.paid_at, c.created_at) AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
         AND (${to}::text IS NULL OR (COALESCE(c.paid_at, c.created_at) AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
         AND (${like}::text IS NULL OR lower(coalesce(c.email, '')) LIKE ${like} OR lower(c.razorpay_payment_id) LIKE ${like})
      UNION ALL
      SELECT sum(ch.difference)::numeric FROM booking_changes ch JOIN orders o2 ON o2.id = ch.order_id
       WHERE ch.razorpay_payment_id IS NOT NULL AND ch.difference > 0
         AND (${from}::text IS NULL OR (COALESCE(ch.applied_at, ch.accepted_at, ch.created_at) AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
         AND (${to}::text IS NULL OR (COALESCE(ch.applied_at, ch.accepted_at, ch.created_at) AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
         AND (${like}::text IS NULL OR lower(o2.guest_email) LIKE ${like} OR lower(ch.razorpay_payment_id) LIKE ${like})
    ) t`);
  const couponsPaid = await one(() => sql`
    SELECT COALESCE(sum(c.amount), 0) AS n FROM coupons c LEFT JOIN hosts h ON h.id = c.issuing_host_id LEFT JOIN guests cg ON cg.id = c.paid_by_guest_id
     WHERE c.razorpay_payment_id IS NOT NULL
       AND (${from}::text IS NULL OR (c.created_at AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
       AND (${to}::text IS NULL OR (c.created_at AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
       AND (${like}::text IS NULL OR lower(coalesce(h.email, '')) LIKE ${like} OR lower(coalesce(cg.email, '')) LIKE ${like} OR lower(c.razorpay_payment_id) LIKE ${like})`);
  const refunded = await one(() => sql`
    SELECT COALESCE(sum(r.amount), 0) / 100 AS n FROM refunds r JOIN orders o ON o.id = r.order_id
     WHERE r.status IN ('new', 'creating', 'pending', 'processed')
       AND (${from}::text IS NULL OR (r.created_at AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
       AND (${to}::text IS NULL OR (r.created_at AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
       AND (${like}::text IS NULL OR lower(o.guest_email) LIKE ${like} OR lower(o.suite_name) LIKE ${like}
            OR lower(coalesce(r.razorpay_refund_id, '')) LIKE ${like} OR lower(r.razorpay_payment_id) LIKE ${like}
            OR lower(coalesce(o.confirmation_code, '')) LIKE ${like})`);
  const groupRefunded = await one(() => sql`
    SELECT COALESCE(sum(c.refund_amount), 0) / 100 AS n FROM group_claims c
     WHERE c.refund_amount > 0 AND c.refund_status IS NOT NULL AND c.refund_status <> 'failed'
       AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.razorpay_payment_id = c.razorpay_payment_id)
       AND (${from}::text IS NULL OR (COALESCE(c.refunded_at, c.refund_claimed_at) AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
       AND (${to}::text IS NULL OR (COALESCE(c.refunded_at, c.refund_claimed_at) AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
       AND (${like}::text IS NULL OR lower(coalesce(c.email, '')) LIKE ${like} OR lower(coalesce(c.razorpay_refund_id, '')) LIKE ${like})`);
  const handRefunded = await one(() => sql`
    SELECT COALESCE(sum(m.amount_paise), 0) / 100 AS n FROM manual_refunds m
     WHERE NOT EXISTS (SELECT 1 FROM refunds r WHERE r.razorpay_refund_id = m.razorpay_refund_id)
       AND NOT EXISTS (SELECT 1 FROM group_claims c WHERE c.razorpay_refund_id = m.razorpay_refund_id)
       AND NOT EXISTS (SELECT 1 FROM verification_holds v WHERE v.razorpay_refund_id = m.razorpay_refund_id)
       AND (${from}::text IS NULL OR (COALESCE(m.refunded_at, m.created_at) AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
       AND (${to}::text IS NULL OR (COALESCE(m.refunded_at, m.created_at) AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
       AND (${like}::text IS NULL OR lower(m.razorpay_refund_id) LIKE ${like} OR lower(m.razorpay_payment_id) LIKE ${like})`);
  const paidOut = await one(() => sql`
    SELECT COALESCE(sum(p.net), 0) AS n FROM payouts p LEFT JOIN orders o ON o.id = p.order_id LEFT JOIN hosts h ON h.id = p.host_id
     WHERE p.status = 'sent'
       AND (${from}::text IS NULL OR (COALESCE(p.sent_at, p.created_at) AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
       AND (${to}::text IS NULL OR (COALESCE(p.sent_at, p.created_at) AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
       AND (${like}::text IS NULL OR lower(coalesce(h.email, '')) LIKE ${like} OR lower(coalesce(h.name, '')) LIKE ${like}
            OR lower(coalesce(o.suite_name, '')) LIKE ${like} OR lower(coalesce(p.razorpayx_payout_id, '')) LIKE ${like})`);
  const dueOut = await one(() => sql`
    SELECT COALESCE(sum(p.net), 0) AS n FROM payouts p LEFT JOIN orders o ON o.id = p.order_id LEFT JOIN hosts h ON h.id = p.host_id
     WHERE p.status = 'due'
       AND (${from}::text IS NULL OR (COALESCE(p.sent_at, p.created_at) AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
       AND (${to}::text IS NULL OR (COALESCE(p.sent_at, p.created_at) AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
       AND (${like}::text IS NULL OR lower(coalesce(h.email, '')) LIKE ${like} OR lower(coalesce(h.name, '')) LIKE ${like}
            OR lower(coalesce(o.suite_name, '')) LIKE ${like} OR lower(coalesce(p.razorpayx_payout_id, '')) LIKE ${like})`);
  // Group payments with no booking behind them yet (the group is still
  // collecting, or fell through and is being refunded): held for the payers
  // until the group is confirmed or they are refunded (tested 22 Nov 2026).
  const groupWaiting = await one(() => sql`
    SELECT COALESCE(sum(c.amount - CASE WHEN c.refund_status IS NOT NULL AND c.refund_status <> 'failed' THEN COALESCE(c.refund_amount, 0) / 100.0 ELSE 0 END), 0) AS n
      FROM group_claims c JOIN group_bookings g ON g.id = c.group_id
     WHERE c.status = 'paid' AND c.razorpay_payment_id IS NOT NULL AND g.order_id IS NULL
       AND (${from}::text IS NULL OR (c.paid_at AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
       AND (${to}::text IS NULL OR (c.paid_at AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
       AND (${like}::text IS NULL OR lower(coalesce(c.email, '')) LIKE ${like} OR lower(c.razorpay_payment_id) LIKE ${like})`);
  const tdsHeld = await one(() => sql`
    SELECT COALESCE(sum(p.tds), 0) AS n FROM payouts p LEFT JOIN orders o ON o.id = p.order_id LEFT JOIN hosts h ON h.id = p.host_id
     WHERE p.status = 'sent'
       AND (${from}::text IS NULL OR (COALESCE(p.sent_at, p.created_at) AT TIME ZONE 'Asia/Kolkata') >= ${from}::timestamp)
       AND (${to}::text IS NULL OR (COALESCE(p.sent_at, p.created_at) AT TIME ZONE 'Asia/Kolkata') < ${to}::timestamp)
       AND (${like}::text IS NULL OR lower(coalesce(h.email, '')) LIKE ${like} OR lower(coalesce(h.name, '')) LIKE ${like}
            OR lower(coalesce(o.suite_name, '')) LIKE ${like} OR lower(coalesce(p.razorpayx_payout_id, '')) LIKE ${like})`);
  const moneyIn = inr(inPaid + couponsPaid);
  const out = inr(refunded + groupRefunded + handRefunded + paidOut);
  // "Left with Aerva" is NOT Aerva's money: most of it is owed to someone.
  // The split (owner, 22 Nov 2026) comes from the money trail of the same
  // bookings (_money-trail.js), so it adds up to the same figure.
  let held = null;
  try {
    if (!like) {
      const fromDay = from ? String(from).slice(0, 10) : null;
      const toDay = to ? new Date(new Date(String(to).slice(0, 10) + 'T00:00:00Z').getTime() - 864e5).toISOString().slice(0, 10) : null;
      const rc = await require('./_money-trail').reconcile(sql, { from: fromDay, to: toDay, limit: 1000 });
      const T = rc.totals;
      held = { owedToHosts: T.hostNotSent, tdsToDeposit: T.tds, gstToDeposit: T.gst, depositsHeld: T.depositsHeld,
               refundsOnTheWay: T.refundsMoving, refundsFailed: T.refundsFailed,
               // Credit made on a cancelled booking and spent on a later one is
               // the same money once: only what is still unspent is held.
               guestsCredit: inr(T.creditMade - T.credit),
               // A host-paid coupon sits with Aerva until the guest books with it.
               guestsCoupons: inr(Math.max(0, couponsPaid - T.coupon)),
               groupsNotConfirmed: inr(groupWaiting),
               aervaCommission: T.aervaCommission, aervaServiceFee: T.aervaFee, aervaEarned: inr(T.aervaCommission + T.aervaFee),
               bookingsToLookAt: rc.toLook.length, bookings: rc.bookings };
    }
  } catch (err) { console.error('transactions: split of what is held not worked out:', err.message); }
  return { in: moneyIn, couponPayments: inr(couponsPaid), out, refunded: inr(refunded + groupRefunded + handRefunded), paidOut: inr(paidOut), tdsHeld: inr(tdsHeld),
           dueOut: inr(dueOut), net: inr(moneyIn - out), held };
}

module.exports = { ledger, totals, ready, refundFor, whyNotSent, whyNotSentForPayee };
