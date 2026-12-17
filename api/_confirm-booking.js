// The Aerva mark on every email (api/_email-shell.js, owner 14 Nov 2026):
// requiring it brands everything this process sends.
require('./_email-shell');
// /api/_confirm-booking.js — turns a paid Razorpay order into bookings.
// Not an endpoint (leading underscore).
//
// Used in two places, so a paid booking is always recorded exactly once:
//   • verify-payment.js — the browser posts here right after paying;
//   • the payment_reconcile scheduled job (get-listings.js, every 5 min) —
//     for payments whose browser never came back (a UPI app switch that
//     killed the tab, a closed window, a lost connection). The money was
//     taken; without this the booking would never be written.
//
// Before anything is written, it re-checks, from the database as it is NOW:
//   • the dates are still free (another guest may have paid for them while
//     this guest was paying — create-order.js only checked before payment);
//   • the coupon, if one was used, has not been used by another payment
//     (claimed atomically; the first payment to be confirmed keeps it).
// If either fails, the booking is written as CANCELLED with the reason, every
// rupee is refunded through _refunds.js, and the guest is informed by email.
//
// One payment, one run: payment_confirmations is claimed atomically first.
// An optional database constraint (migration_no_double_booking.sql) makes a
// double booking impossible even for two payments confirmed in the same
// instant; this file treats that constraint's refusal as a conflict too.

const { helpLine } = require('./_help-link');
const PDFDocument = require('pdfkit');
const { logAudit } = require('./_audit-log');
const { sendBookingConfirmedTemplates } = require('./_template-scheduling');
const { recordCohostShares } = require('./_cohosts');
const { safeRefund } = require('./_refunds');
const { convertInrToForeignSubunit } = require('./_currency');
const { allocatePaid, paymentRows, releaseHolds, holdValidForConfirmation } = require('./_booking-rules');
const { confirmChangePayment } = require('./_booking-changes');
const { markIdDeadlineIfMissing } = require('./_guest-id');

// Fallback only for orders placed before the split commission existed.
const crypto = require('crypto');
const FALLBACK_COMMISSION_RATE = 5;

// ---- The booking's confirmation code ----
// RANDOM only: eight digits, carrying nothing about the booking, the
// guest, the date or anything else —  48291374.
//
// Never issued twice: every code is claimed in the confirmation_codes
// register before it goes on a booking, so a code cannot come back even
// after a booking is cancelled. A draw that collides is simply redrawn.
//
// Eight digits is one hundred million codes — room for a very long time.
// Draws only begin to collide once a large share is taken, and a collision
// is simply redrawn. Nothing on Aerva looks a booking up by its code, so a
// guessed code opens nothing; if that ever changes, widen the code
// (CODE_LENGTH / CODE_ALPHABET below) before building it.
const CODE_ALPHABET = '0123456789';
const CODE_LENGTH = 8;
function randomCode() {
  const bytes = crypto.randomBytes(CODE_LENGTH * 2);
  let out = '';
  // Only values that divide evenly across the alphabet are used, so every
  // digit is equally likely (a plain % would favour the low digits).
  const limit = Math.floor(256 / CODE_ALPHABET.length) * CODE_ALPHABET.length;
  for (let i = 0; out.length < CODE_LENGTH; i++) {
    const b = i < bytes.length ? bytes[i] : crypto.randomBytes(1)[0];
    if (b < limit) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  }
  return out;
}
// Claims a code that has never been issued. Returns null if the register
// is not there yet (before migration_confirmation_code.sql).
async function issueConfirmationCode(sql, orderId) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const code = randomCode();
    try {
      const got = await sql`INSERT INTO confirmation_codes (code, order_id) VALUES (${code}, ${orderId})
                            ON CONFLICT (code) DO NOTHING RETURNING code`;
      if (got.length) return code;
    } catch (err) {
      console.error('confirmation code register unavailable:', err.message);
      return null;
    }
  }
  // 25 collisions in a row means the code space is filling up.
  console.error('could not claim a confirmation code after 25 tries — consider a longer code (CODE_LENGTH in _confirm-booking.js)');
  return null;
}

// Builds a simple, single-page-per-item PDF summarizing everything in
// this booking — generated fresh from the SAME trusted stays/experiences
// data read from the checkout cart (or, for older orders, Razorpay's order notes), never from anything the
// browser sends, same reasoning as the DB inserts below. Returns a
// Buffer (pdfkit streams to memory here, never touches disk — this is a
// serverless function with no persistent filesystem to write to).
function generateBookingConfirmationPdf(stays, experiences, razorpayOrderId, chargeCurrency, couponDiscount = 0, confirmationCodes = null, opts = {}){
  return (async () => {
    // Where each place is and when to arrive, for the copy the guest keeps
    // (owner, 24 Nov 2026: the PDF carries the Aerva brand, like the
    // printed booking). The exact address goes in: the booking is confirmed.
    const info = {};
    const ids = [...stays, ...experiences].map(x => Number(x.listingId)).filter(Boolean);
    if (opts.sql && ids.length) {
      try {
        const rows = await opts.sql`SELECT id, formatted_address, city, to_jsonb(listings)->>'area' AS area, host_name,
                                           to_jsonb(listings)->>'check_in_time' AS check_in_time, to_jsonb(listings)->>'check_out_time' AS check_out_time,
                                           to_jsonb(listings)->>'experience_meeting_point_address' AS meet_address,
                                           to_jsonb(listings)->>'experience_start_time' AS start_time
                                    FROM listings WHERE id = ANY(${ids})`;
        rows.forEach(r => { info[Number(r.id)] = r; });
      } catch (e) { /* the PDF still goes, without these lines */ }
    }
    return await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: 'A4', bufferPages: true, info: { Title: 'Aerva booking confirmation', Author: 'Aerva' } });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const INK = '#1c1a17', GOLD = '#8a6c39', SOFT = '#6b5a3a', LINE = '#d9cfc2', CREAM = '#f4ede2';
    const fmt = (n) => `Rs. ${Number(n).toLocaleString('en-IN')}`;
    const fmtDate = (d) => new Date(d).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    const L = 50, R = 545, W = R - L;

    // ---- The brand: the mark, AERVA / STAY ELEGANT, aerva.in ----
    try { doc.image(require('./_brand-logo'), L, 44, { height: 46 }); } catch (e) { /* no mark: the words still say Aerva */ }
    doc.moveTo(L + 48, 48).lineTo(L + 48, 88).strokeColor(LINE).lineWidth(0.8).stroke();
    doc.font('Times-Roman').fontSize(22).fillColor(INK).text('AERVA', L + 60, 50, { characterSpacing: 6, lineBreak: false });
    doc.font('Helvetica').fontSize(7.5).fillColor(GOLD).text('STAY ELEGANT', L + 61, 76, { characterSpacing: 2.6, lineBreak: false });
    doc.font('Helvetica').fontSize(9).fillColor(SOFT).text('aerva.in', L, 52, { width: W, align: 'right' });
    doc.text(opts.cancelled ? 'Booking cancellation' : 'Booking confirmation', L, 66, { width: W, align: 'right' });
    doc.moveTo(L, 102).lineTo(R, 102).strokeColor(LINE).lineWidth(0.8).stroke();
    doc.y = 118; doc.x = L;

    if (opts.cancelled) {
      const on = opts.cancelled.on ? new Date(opts.cancelled.on).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' }) : null;
      doc.font('Helvetica').fontSize(11).fillColor(INK).text(`${opts.guestName ? 'Dear ' + opts.guestName + ', this' : 'This'} booking was cancelled${on ? ' on ' + on : ''}.`, L, doc.y, { width: W });
      doc.moveDown(0.8);
    } else if (opts.guestName) { doc.font('Helvetica').fontSize(11).fillColor(INK).text(`Dear ${opts.guestName}, your booking is confirmed.`, L, doc.y, { width: W }); doc.moveDown(0.8); }

    // ---- Confirmation code(s), in a cream box ----
    if (confirmationCodes && confirmationCodes.length) {
      const lines = confirmationCodes.length === 1 ? [`Confirmation code   ${confirmationCodes[0].code}`] : ['Confirmation codes', ...confirmationCodes.map(c => `${c.item}: ${c.code}`)];
      const h = 22 + lines.length * 16 + 14;
      const top = doc.y;
      doc.roundedRect(L, top, W * 0.62, h, 8).fillAndStroke(CREAM, '#e3d3b8');
      doc.fillColor(INK).font('Helvetica-Bold').fontSize(13);
      lines.forEach((t, k) => doc.text(t, L + 14, top + 12 + k * 16, { width: W * 0.62 - 28 }));
      doc.font('Helvetica').fontSize(8.5).fillColor(SOFT).text(opts.cancelled ? 'Quote this code if you contact Aerva about this booking' : 'Show this to your host at check-in', L + 14, top + h - 20);
      doc.y = top + h + 18;
    }
    const bids = (opts.bookingIds || []).filter(Boolean);
    doc.font('Helvetica').fontSize(8.5).fillColor('#888').text(`${bids.length ? `Booking ID: ${bids.join(', ')}   ·   ` : ''}Payment reference: ${razorpayOrderId}`, L, doc.y);
    doc.moveDown(1.4);

    let sumSubtotal = 0, sumGst = 0, sumFee = 0, sumFeeGst = 0, sumDeposit = 0, sumFreeCancel = 0;
    const kv = (k, v) => {
      const y = doc.y;
      doc.font('Helvetica').fontSize(10).fillColor(SOFT).text(k, L, y, { width: 105 });
      doc.font('Helvetica').fontSize(10).fillColor(INK).text(String(v).replace(/ · /g, ', '), L + 110, y, { width: W - 110 });
      doc.x = L; doc.moveDown(0.25);
    };
    const gstLine = (item) => {
      const g = Math.max(0, Math.round(Number(item.gst) || 0));
      if (g > 0) kv(`GST${item.gstRate ? ` (${item.gstRate}%)` : ''}`, fmt(g));
      return g;
    };
    const heading = (name, where) => {
      if (doc.y > 680) doc.addPage();
      doc.font('Times-Roman').fontSize(17).fillColor(INK).text(name, L, doc.y, { width: W });
      if (where) doc.font('Helvetica').fontSize(9.5).fillColor(SOFT).text(where, { width: W });
      doc.moveDown(0.5);
    };

    stays.forEach((s) => {
      const d = info[Number(s.listingId)] || {};
      const place = [d.area, d.city].filter(Boolean).filter((v, k, a) => a.findIndex(x => String(x).toLowerCase() === String(v).toLowerCase()) === k).join(', ');
      heading(s.suite, d.formatted_address || place || '');
      kv('Check-in', `${fmtDate(s.arrival)}${d.check_in_time ? ', from ' + d.check_in_time : ''}`);
      kv('Check-out', `${fmtDate(s.departure)}${d.check_out_time ? ', by ' + d.check_out_time : ''}`);
      kv('Stay', `${s.nights} night${s.nights === 1 ? '' : 's'} · ${s.guests} guest${s.guests === 1 ? '' : 's'}`);
      if (d.host_name) {
        // The host (the seller) in the same type size as Aerva's name at the top
        // (Consumer Protection (E-Commerce) Rules, Rule 4(14), from 1 Jan 2027).
        doc.font('Times-Roman').fontSize(22).fillColor(INK).text(`Provided by ${d.host_name}`, L, doc.y, { width: W });
        doc.moveDown(0.3);
        kv('Host', d.host_name);
      }
      if (!opts.noPrices) kv('Amount', fmt(s.subtotal));
      const fc = Math.max(0, Math.round(Number(s.freeCancelFee) || 0));
      if (fc > 0 && !opts.noPrices) {
        kv('Free cancellation' + (s.freeCancelOffer && s.freeCancelOffer.untilLabel ? ` (until ${s.freeCancelOffer.untilLabel}, property’s time)` : ''), fmt(fc));
        doc.fontSize(8.5).fillColor('#666').text('Cancel before then: the booking price, its GST and the deposit are refunded in full. The add-on and Aerva’s service fee are not refunded.', { width: W });
        sumFreeCancel += fc;
      }
      if (!opts.noPrices) sumGst += gstLine(Object.assign({}, s, { gst: (Number(s.gst) || 0) + (Number(s.freeCancelGst) || 0) }));
      doc.moveDown(1.2);
      sumSubtotal += Number(s.subtotal) || 0;
      sumFee += Number(s.guestServiceFee) || 0;
      sumFeeGst += Number(s.guestServiceFeeGst) || 0;
      sumDeposit += Number(s.depositAmount) || 0;
    });

    experiences.forEach((ex) => {
      const d = info[Number(ex.listingId)] || {};
      heading(ex.suite, d.meet_address ? 'Meeting point: ' + d.meet_address : (d.city || ''));
      const isMultiDay = ex.durationDays && ex.durationDays > 1 && ex.endDate;
      if (isMultiDay) {
        kv('Dates', `${fmtDate(ex.date)} to ${fmtDate(new Date(new Date(ex.endDate).getTime() - 86400000))}`);
        kv('Length', `${ex.durationDays} days · ${ex.guests} guest${ex.guests === 1 ? '' : 's'}`);
      } else {
        kv('Date', `${fmtDate(ex.date)}${d.start_time ? ', starts ' + d.start_time : ''}`);
        kv('Guests', String(ex.guests));
      }
      if (d.host_name) {
        // The host (the seller) in the same type size as Aerva's name at the top
        // (Consumer Protection (E-Commerce) Rules, Rule 4(14), from 1 Jan 2027).
        doc.font('Times-Roman').fontSize(22).fillColor(INK).text(`Provided by ${d.host_name}`, L, doc.y, { width: W });
        doc.moveDown(0.3);
        kv('Host', d.host_name);
      }
      if (!opts.noPrices) { kv('Amount', fmt(ex.subtotal)); sumGst += gstLine(ex); }
      doc.moveDown(1.2);
      sumSubtotal += Number(ex.subtotal) || 0;
      sumFee += Number(ex.guestServiceFee) || 0;
      sumFeeGst += Number(ex.guestServiceFeeGst) || 0;
    });

    // ---- What was paid ---- (not on a gift's copy: a gift never shows its price)
    if (!opts.noPrices) {
    if (doc.y > 640) doc.addPage();
    doc.moveTo(L, doc.y).lineTo(R, doc.y).strokeColor(LINE).lineWidth(0.8).stroke();
    doc.moveDown(0.8);
    const row = (label, amount, bold) => {
      const y = doc.y;
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 12.5 : 10.5).fillColor(INK);
      doc.text(label, L, y, { width: W * 0.6 });
      doc.text(amount, L, y, { width: W, align: 'right' });
      doc.moveDown(0.35);
    };
    const coupon = Math.max(0, Math.round(Number(couponDiscount) || 0));
    const beforeCoupon = sumSubtotal + sumFreeCancel + sumGst + sumFee + sumDeposit;
    const credit = [...stays, ...experiences].reduce((t, x) => t + Math.max(0, Math.round(Number(x.feeCreditUsed) || 0)), 0);
    const paid = Math.max(0, beforeCoupon - coupon - credit);
    row('Bookings', fmt(sumSubtotal));
    if (sumFreeCancel > 0) row('Free cancellation', fmt(sumFreeCancel));
    if (sumGst > 0) row('GST', fmt(sumGst));
    // The fee's own GST (18% from 18 Dec 2026) on a line of its own.
    if (sumFee > 0) row('Guest service fee', fmt(sumFee - sumFeeGst));
    if (sumFeeGst > 0) row('GST on the service fee', fmt(sumFeeGst));
    if (sumDeposit > 0) row('Refundable security deposit', fmt(sumDeposit));
    if (coupon > 0) row('Coupon', '- ' + fmt(coupon));
    if (credit > 0) row('Aerva credit', '- ' + fmt(credit));
    doc.moveDown(0.2);
    row((opts.group ? 'Total paid by the group' : 'Total paid') + (chargeCurrency && chargeCurrency !== 'INR' ? ' (charged in ' + chargeCurrency + ')' : ''), fmt(paid), true);
    if (opts.group && opts.group.paid != null) row(`Your share (${opts.group.places} of ${opts.group.total} place${opts.group.total === 1 ? '' : 's'})`, fmt(opts.group.paid));
    if (opts.cancelled && !opts.group) {
      doc.moveDown(0.2);
      row('Refunded', fmt(opts.cancelled.refunded));
      doc.font('Helvetica').fontSize(9).fillColor('#555').text('Refunds go back to the original payment method and usually arrive within 5 to 7 working days.', L, doc.y, { width: W });
      doc.moveDown(0.4);
    }
    if (process.env.AERVA_GSTIN) {
      doc.font('Helvetica').fontSize(9).fillColor('#555').text(`GSTIN: ${process.env.AERVA_GSTIN}`, L, doc.y, { width: W, align: 'right' });
    }
    }

    // ---- Footer on every page ----
    const range = doc.bufferedPageRange();
    for (let k = range.start; k < range.start + range.count; k++) {
      doc.switchToPage(k);
      doc.page.margins.bottom = 0;   // writing in the margin must not start a new page
      doc.moveTo(L, 780).lineTo(R, 780).strokeColor(LINE).lineWidth(0.8).stroke();
      doc.font('Helvetica').fontSize(8.5).fillColor(SOFT)
        .text('Aerva · aerva.in · For help with this booking, open Help & Support in your Aerva account (aerva.in/index.html?view=help).', L, 788, { width: W, align: 'center', lineBreak: false });
    }
    doc.end();
    });
  })();
}

// Same Resend pattern used everywhere else on the site (see guest-auth.js)
// — attachments are just base64-encoded content plus a filename, no
// special handling needed beyond what fetch/JSON already do.
// The host's side of a confirmed booking: what was booked, and what the
// host must do. One email per host per payment. Never throws.
// guest: { firstName, lastName, phone } — who arrives, as the host must know.
async function sendHostBookingEmails(sql, stays, experiences, agreementVersion, confirmationCodes = null, guest = null) {
  if (!process.env.RESEND_API_KEY) return;
  const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Plain calendar dates, written out ("Fri, 20 Nov 2026") — never the raw 2026-11-20.
  const dayText = (v) => { const d = new Date(String(v || '').slice(0, 10) + 'T00:00:00Z'); return isNaN(d) ? String(v || '') : d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); };
  // An experience ends the day before its stored end date (as in the PDF above).
  const expWhen = (e) => { const last = e.endDate ? new Date(new Date(String(e.endDate).slice(0, 10) + 'T00:00:00Z').getTime() - 86400000).toISOString().slice(0, 10) : null;
    return last && last > String(e.date).slice(0, 10) ? `${dayText(e.date)} → ${dayText(last)}` : dayText(e.date); };
  const items = [
    ...stays.map(s => ({ isStay: true, listingId: s.listingId, name: s.suite, when: `${dayText(s.arrival)} → ${dayText(s.departure)}`, guests: s.guests,
                         pets: (s.petTypes || []).length, service: (s.serviceAnimals || []).length,
                         freeCancel: Math.round(Number(s.freeCancelFee) || 0), freeCancelNet: Math.round(Number(s.freeCancelFee) || 0) - Math.round(Number(s.freeCancelCommission) || 0),
                         freeCancelUntil: (s.freeCancelOffer || {}).untilLabel || '',
                         // The host's money on this stay, with Aerva's commission as a percentage (owner, 16 Dec 2026).
                         stayPrice: Math.round(Number(s.subtotal) || 0),
                         commission: s.baseCommission != null && s.amenityCommission != null ? Math.round(Number(s.baseCommission) + Number(s.amenityCommission)) : null,
                         commissionPct: s.commissionRatePct != null ? Number(s.commissionRatePct) : null,
                         offerPct: s.specialOffer && s.specialOffer.percent ? Number(s.specialOffer.percent) : null })),
    ...experiences.map(e => ({ listingId: e.listingId, name: e.suite, when: expWhen(e), guests: e.guests, pets: 0, service: 0 }))
  ].filter(i => i.listingId);
  if (!items.length) return;
  let rows = [];
  try {
    rows = await sql`SELECT id, host_email FROM listings WHERE id = ANY(${items.map(i => Number(i.listingId))})`;
  } catch (err) { console.error('host booking email lookup failed:', err.message); return; }
  // Homes that are also on other sites (they have calendar links in Aerva):
  // those sites read Aerva's calendar on their own timetable, so the host is
  // asked to close the dates there now (owner, 7 Dec 2026: double bookings).
  const elsewhere = {};
  try {
    const f = await sql`SELECT listing_id, name FROM calendar_feeds WHERE listing_id = ANY(${items.map(i => Number(i.listingId))})`;
    f.forEach(x => { (elsewhere[x.listing_id] = elsewhere[x.listing_id] || []).push(String(x.name || 'another site')); });
  } catch (e) { /* no calendar links table: nothing to add */ }
  const byHost = {};
  items.forEach(i => {
    const r = rows.find(x => Number(x.id) === Number(i.listingId));
    if (r && r.host_email) (byHost[r.host_email] = byHost[r.host_email] || []).push(i);
  });
  for (const [to, list] of Object.entries(byHost)) {
    try {
      const html = `
        <div style="font-family:sans-serif; max-width:520px;">
          <h2 style="font-family:Georgia,serif;">New confirmed booking</h2>
          ${guest && (guest.firstName || guest.lastName || guest.phone) ? `<p style="margin:0 0 8px;"><strong>Guest:</strong> ${esc([guest.firstName, guest.lastName].filter(Boolean).join(' ') || 'Name not given')}${guest.phone ? ` · Mobile: ${esc(guest.phone)}` : ''}</p>` : ''}
          ${guest && guest.note ? `<p style="margin:0 0 8px; color:#6b5222;"><strong>${esc(guest.note)}</strong></p>` : ''}
          <ul>${list.map(i => {
            const code = (confirmationCodes || []).find(c => c.item === i.name);
            return `<li><strong>${esc(i.name)}</strong> — ${esc(i.when)} — ${Number(i.guests) || 0} ${Number(i.guests) === 1 ? 'guest' : 'guests'}${i.pets ? `, ${i.pets} ${Number(i.pets) === 1 ? 'pet' : 'pets'}` : ''}${i.service ? `, ${i.service} ${Number(i.service) === 1 ? 'service or support animal' : 'service or support animals'}` : ''}${code ? `<br><span style="font-size:13px; color:#6b5222;">Confirmation code: <strong>${esc(code.code)}</strong> — the guest shows this at check-in</span>` : ''}${i.isStay && i.commission != null && i.stayPrice > 0 ? `<br><span style="font-size:13px;">Stay price ${esc('₹' + i.stayPrice.toLocaleString('en-IN'))}${i.offerPct ? ` (after your ${i.offerPct}% special offer)` : ''} − Aerva’s commission${i.commissionPct ? ` of ${esc(String(i.commissionPct))}%` : ''} ${esc('₹' + i.commission.toLocaleString('en-IN'))} = <strong>your payout ${esc('₹' + (i.stayPrice - i.commission).toLocaleString('en-IN'))}</strong> (before any TDS)</span>` : ''}${i.freeCancel > 0 ? `<br><span style="font-size:13px; color:#6b5222;">The guest added free cancellation: they may cancel for a full refund until ${esc(i.freeCancelUntil)} (your property’s time). You receive the add-on, ₹${i.freeCancelNet.toLocaleString('en-IN')} after Aerva’s commission, even if they cancel.</span>` : ''}</li>`;
          }).join('')}</ul>
          ${list.filter(i => i.isStay && elsewhere[i.listingId]).map(i => `<div style="background:#fbecea; border-left:4px solid #a3402f; padding:10px 12px; margin:12px 0;"><strong>Close these dates on your other sites now:</strong> ${esc(i.name)}, ${esc(i.when)}, on ${esc([...new Set(elsewhere[i.listingId])].join(', '))}. Those sites read Aerva's calendar on their own timetable, which can take a few hours, so block the dates there yourself to stop a double booking.</div>`).join('')}
          <p><strong>Your responsibilities for this booking:</strong></p>
          <ul>
            <li>Provide the home or experience as listed, safe and clean.</li>
            <li>Check a government photo ID for every adult guest${guest && guest.gift ? ` — for this gift, the ID of ${esc([guest.firstName, guest.lastName].filter(Boolean).join(' '))}` : ''}.</li>
            ${list.some(i => i.isStay) ? '<li>Foreign guests: file Form III at indianfrro.gov.in within 24 hours of arrival and of departure.</li>' : ''}
            <li>Share check-in details in Aerva Messages before arrival.</li>
            <li>Keep all communication and payments on Aerva.</li>
          </ul>
          <p style="font-size:13px; opacity:0.8;">This booking is covered by the host agreement you accepted and the guest’s booking agreement${agreementVersion ? ` (version ${esc(agreementVersion)})` : ''}. Read Aerva’s Policies at <a href="https://aerva.in/index.html?view=policies&tab=host">aerva.in/policies</a>.</p>
        </div>`;
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to, subject: 'New confirmed booking on Aerva', html })
      });
    } catch (err) { console.error('host booking email failed:', err.message); }
  }
}

// extraHtml: a paragraph added for gift and group bookings (_gifts.js,
// _group-bookings.js) — the same email, never a second one.
async function sendBookingConfirmationEmail(email, stays, experiences, pdfBuffer, agreementVersion = null, confirmationCodes = null, extraHtml = '', agreementPdfBuffer = null){
  if (!process.env.RESEND_API_KEY) {
    console.error('RESEND_API_KEY not set — booking confirmation email not sent.');
    return { sent: false, error: 'RESEND_API_KEY not set' };
  }
  // ONE CARD PER PROPERTY (owner, 16 Dec 2026: "In the confirmation email,
  // booking summary for the same property should be shown along with
  // property page"): the property's name, each booking there with its
  // dates, nights, guests and confirmation code, and a button to the
  // property's page. Two bookings at the same home sit in the same card.
  const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const dayText = (v) => { const d = new Date(String(v || '').slice(0, 10) + 'T00:00:00Z'); return isNaN(d) ? String(v || '') : d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); };
  const plural = (n, w) => `${n} ${w}${Number(n) === 1 ? '' : 's'}`;
  const codesLeft = [...(confirmationCodes || [])];
  const takeCode = (name) => { const k = codesLeft.findIndex(c => c.item === name); return k >= 0 ? codesLeft.splice(k, 1)[0].code : null; };
  const bookings = [
    ...stays.map(s => {
      const nights = Number(s.nights) || Math.max(1, Math.round((new Date(String(s.departure).slice(0, 10)) - new Date(String(s.arrival).slice(0, 10))) / 864e5)) || null;
      return { key: 's' + (s.listingId || s.suite), name: s.suite, href: s.listingId ? `https://aerva.in/index.html?listing=${Number(s.listingId)}` : null,
        rows: [['Check-in', dayText(s.arrival)], ['Check-out', dayText(s.departure)], ['Stay', [nights ? plural(nights, 'night') : '', s.guests ? plural(s.guests, 'guest') : ''].filter(Boolean).join(' · ')]],
        code: takeCode(s.suite) };
    }),
    ...experiences.map(e => {
      const last = e.endDate ? new Date(new Date(String(e.endDate).slice(0, 10) + 'T00:00:00Z').getTime() - 864e5).toISOString().slice(0, 10) : null;
      const when = last && last > String(e.date).slice(0, 10) ? `${dayText(e.date)} → ${dayText(last)}` : dayText(e.date);
      return { key: 'e' + (e.listingId || e.suite), name: e.suite, href: e.listingId ? `https://aerva.in/index.html?experience=${Number(e.listingId)}` : null,
        rows: [['Date', when], ['Guests', e.guests ? plural(e.guests, 'guest') : '']], code: takeCode(e.suite) };
    })
  ];
  const groups = [];
  bookings.forEach(b => { const g = groups.find(x => x.key === b.key); if (g) g.list.push(b); else groups.push({ key: b.key, name: b.name, href: b.href, list: [b] }); });
  const cardsHtml = groups.map(g => `
      <div style="border:1px solid #e0cda8; border-radius:12px; padding:16px 18px; margin:14px 0; background:#fffdf9;">
        <p style="margin:0 0 10px; font-family:Georgia,serif; font-size:19px; color:#1c1b19;">${g.href ? `<a href="${g.href}" style="color:#1c1b19; text-decoration:none;">${esc(g.name)}</a>` : esc(g.name)}</p>
        ${g.list.map((b, i) => `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%; font-size:14px; ${i ? 'border-top:1px solid #efe5d3; margin-top:10px; padding-top:10px;' : ''}">
          ${b.rows.filter(r => r[1]).map(r => `<tr><td style="padding:3px 0; color:#6b5222; width:96px;">${r[0]}</td><td style="padding:3px 0; color:#1c1b19;">${esc(r[1])}</td></tr>`).join('')}
          ${b.code ? `<tr><td style="padding:6px 0 0; color:#6b5222;">Code</td><td style="padding:6px 0 0; font-size:18px; font-weight:600; letter-spacing:0.04em; color:#1c1b19;">${esc(b.code)}</td></tr>` : ''}
        </table>`).join('')}
        ${g.list.some(b => b.code) ? `<p style="margin:8px 0 0; font-size:12px; color:#6b5222;">Show the code at check-in.</p>` : ''}
        ${g.href ? `<p style="margin:14px 0 0;"><a href="${g.href}" style="display:inline-block; background:#1c1a17; color:#f4eadc; text-decoration:none; padding:10px 18px; border-radius:999px; font-size:13px;">View the property</a></p>` : ''}
      </div>`).join('');

  const html = `
    <div style="font-family:sans-serif; max-width:480px;">
      <h2 style="font-family:Georgia,serif;">Your booking is confirmed</h2>
      <p>Thank you for booking with Aerva.</p>
      ${cardsHtml}
      ${codesLeft.length ? `<div style="background:#f6efe3; border:1px solid #e0cda8; border-radius:10px; padding:14px 16px; margin:14px 0;">
        <p style="margin:0 0 6px; font-size:13px; color:#6b5222;">Your confirmation code${codesLeft.length > 1 ? 's' : ''} — show this at check-in:</p>
        ${codesLeft.map(c => `<p style="margin:2px 0; font-size:19px; font-weight:600; letter-spacing:0.04em; color:#1c1b19;">${esc(c.code)}${codesLeft.length > 1 ? ` <span style="font-size:13px; font-weight:400; color:#6b5222;">— ${esc(c.item)}</span>` : ''}</p>`).join('')}
      </div>` : ''}
      ${extraHtml || ''}
      ${stays.filter(s => Number(s.freeCancelFee) > 0).map(s => `<p style="background:#f6efe3; border-radius:10px; padding:10px 14px; font-size:14px;"><strong>Free cancellation${stays.length > 1 ? ' — ' + String(s.suite).replace(/[&<>"']/g, '') : ''}:</strong> cancel before <strong>${String((s.freeCancelOffer || {}).untilLabel || '').replace(/[&<>"']/g, '')}</strong> (the property’s time) for a full refund of the booking price, its GST and any deposit. The free cancellation add-on (₹${Math.round(Number(s.freeCancelFee)).toLocaleString('en-IN')} + GST) and Aerva’s service fee are not refunded. After that, the listing’s refund policy applies.</p>`).join('')}
      ${pdfBuffer ? `<p>Your full booking details — dates, amounts, and everything else — are attached as a PDF to this email.</p>`
        : `<p>You can see your full booking details any time under <a href="https://aerva.in/index.html?view=my-bookings">My Bookings</a> on aerva.in.</p>`}
      <p>Your GST tax invoice is ready under <a href="https://aerva.in/index.html?view=my-bookings">My Bookings</a> → Tax invoice, where you can print it or save it as a PDF, and add your business’s GSTIN if you need it for your accounts.</p>
      ${agreementVersion ? `<p style="font-size:13px; opacity:0.8;">You accepted Aerva’s booking agreement (version ${agreementVersion}) before paying${agreementPdfBuffer ? ', and a copy is attached to this email for your records' : ''}. Read it and Aerva’s Policies at <a href="https://aerva.in/index.html?view=policies">aerva.in/policies</a>.</p>` : ''}
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">${helpLine({}, 'Questions?')}</p>
    </div>
  `;

  const attachments = [];
  if (pdfBuffer) attachments.push({ filename: 'aerva-booking-confirmation.pdf', content: pdfBuffer.toString('base64') });
  if (agreementPdfBuffer) attachments.push({ filename: 'aerva-booking-agreement.pdf', content: agreementPdfBuffer.toString('base64') });

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: 'Aerva <hello@aerva.in>',
      to: email,
      subject: 'Your Aerva Booking Confirmation',
      html,
      // The booking details, and a copy of the agreement they accepted
      // (owner, 14 Nov 2026: "agreement copy should be sent in pdf as
      // attachment"). A link is not a copy — the page changes when the
      // agreement changes, so a year later it no longer shows what they
      // agreed to. Either attachment can be missing without stopping the
      // email going out.
      ...(attachments.length ? { attachments } : {})
    })
  });

  if (!res.ok) {
    let detail;
    try { detail = await res.json(); } catch { detail = { message: res.statusText }; }
    console.error('Booking confirmation email failed:', res.status, detail);
    return { sent: false, error: `Resend ${res.status}: ${(detail && (detail.message || detail.error)) || ''}`.slice(0, 300) };
  }
  let id = null; try { id = ((await res.json()) || {}).id || null; } catch (e) { /* sent */ }
  return { sent: true, id };
}


// ---------------------------------------------------------------------
// Idempotency: one row per Razorpay order in payment_confirmations.
async function claimPaymentConfirmation(sql, razorpayOrderId) {
  try {
    const rows = await sql`
      INSERT INTO payment_confirmations (razorpay_order_id) VALUES (${razorpayOrderId})
      ON CONFLICT (razorpay_order_id) DO NOTHING RETURNING razorpay_order_id
    `;
    return rows.length ? 'claimed' : 'duplicate';
  } catch (err) {
    console.error('payment_confirmations unavailable, falling back to an orders lookup:', err.message);
    try {
      const existing = await sql`SELECT 1 FROM orders WHERE razorpay_order_id = ${razorpayOrderId} LIMIT 1`;
      return existing.length ? 'duplicate' : 'unclaimed';
    } catch (lookupErr) {
      return 'unclaimed';
    }
  }
}
async function releasePaymentConfirmation(sql, razorpayOrderId) {
  try { await sql`DELETE FROM payment_confirmations WHERE razorpay_order_id = ${razorpayOrderId}`; }
  catch (err) { console.error('releasePaymentConfirmation failed:', err.message); }
}

// Asks Razorpay about the payment itself (not just the browser's
// signature): it must belong to this order and be captured. A payment
// left 'authorized' is captured here — Razorpay refunds uncaptured
// payments automatically after a few days, which would silently undo a
// confirmed booking. Returns { ok, retry, reason }.
// A payment only counts once Razorpay says it was captured (money taken).
// Orders are created for manual capture (create-order.js), so Aerva
// captures here — and does NOT capture one approved after its payment
// window ended: Razorpay then gives it back by itself, with no refund to
// make (owner, 6 Dec 2026).
async function checkPayment(razorpay, razorpayOrderId, paymentId, sql, beforeCapture) {
  let payment;
  try {
    payment = await razorpay.payments.fetch(paymentId);
  } catch (err) {
    return { ok: false, retry: true, reason: 'Could not reach Razorpay to check the payment: ' + (err.message || err) };
  }
  if (!payment || payment.order_id !== razorpayOrderId) return { ok: false, retry: false, reason: 'This payment does not belong to this order.' };
  if (payment.status === 'authorized' && sql) {
    let late = false;
    try { late = await require('./_booking-rules').paidAfterWindow(sql, razorpayOrderId, Number(payment.created_at) * 1000); }
    catch (err) { late = false; }
    if (late) return { ok: false, retry: false, notTaken: true, payment,
      reason: 'The payment was approved after the payment window had ended, so it was not taken.' };
    // Last look at the dates before the money is taken (owner, 7 Dec 2026:
    // double bookings with Airbnb / MakeMyTrip between syncs). If the home
    // was booked elsewhere meanwhile, the payment is simply not captured:
    // nothing to refund.
    if (typeof beforeCapture === 'function') {
      let stop = null;
      try { stop = await beforeCapture(); } catch (err) { stop = null; }
      if (stop) return { ok: false, retry: false, notTaken: true, datesTaken: true, payment, reason: stop };
    }
  }
  if (payment.status === 'authorized') {
    try { payment = await razorpay.payments.capture(paymentId, payment.amount, payment.currency); }
    catch (err) { return { ok: false, retry: true, reason: 'Capture failed: ' + ((err.error && err.error.description) || err.message || err) }; }
  }
  if (payment.status !== 'captured') {
    return { ok: false, retry: payment.status === 'authorized' || payment.status === 'created', reason: `Payment status is ${payment.status}.` };
  }
  return { ok: true, payment };
}

// Before capture: re-read the home's outside calendars (Airbnb, MakeMyTrip,
// Booking.com…) if they are over a minute old, then check the dates again.
// Returns a reason to stop, or null. Plain bookings only (a change or a
// group payment has its own path). Never stops a payment because a feed
// could not be read: the old dates stay and the usual checks apply.
async function datesStillFreeBeforeCapture(sql, razorpay, razorpayOrderId) {
  const order = await razorpay.orders.fetch(razorpayOrderId);
  const n = (order && order.notes) || {};
  if (n.type === 'booking_change' || n.type === 'group_share') return null;
  let stays = [];
  if (n.cartId) { const c = await loadCart(sql, String(n.cartId), razorpayOrderId); stays = c && Array.isArray(c.stays) ? c.stays : []; }
  else if (n.stays) { try { stays = JSON.parse(n.stays); } catch (e) { stays = []; } }
  const ids = [...new Set(stays.map(x => Number(x.listingId)).filter(Boolean))];
  if (!ids.length) return null;
  const { syncStaleFeeds } = require('./_calendar-sync');
  const { decryptField } = require('./_secure-fields');
  await syncStaleFeeds(sql, decryptField, { listingIds: ids, maxAgeMinutes: 1, deadlineMs: 4000 });
  const clashes = await findDateConflicts(sql, stays);
  return clashes.length ? 'The dates were booked elsewhere while the payment was being made.' : null;
}

// Is any stay's date range no longer free? Same rules as create-order.js:
// host-blocked or imported (Airbnb/Booking.com…) dates, or another PAID
// booking of the same room (Resort) or home. Returns a list of problems.
async function findDateConflicts(sql, stays) {
  const problems = [];
  for (const s of stays) {
    if (!s.listingId || !s.arrival || !s.departure) continue;
    const roomId = s.roomId || null;
    const blocked = await sql`
      SELECT 1 FROM listing_blocked_dates
      WHERE listing_id = ${s.listingId} AND (room_id IS NULL OR room_id = ${roomId})
        AND start_date < ${s.departure}::date AND end_date > ${s.arrival}::date
      LIMIT 1
    `;
    const booked = roomId
      ? await sql`SELECT 1 FROM orders WHERE room_id = ${roomId} AND status = 'paid' AND COALESCE(order_type, 'stay') = 'stay'
                    AND arrival < ${s.departure}::date AND departure > ${s.arrival}::date LIMIT 1`
      : await sql`SELECT 1 FROM orders WHERE listing_id = ${s.listingId} AND status = 'paid' AND COALESCE(order_type, 'stay') = 'stay'
                    AND arrival < ${s.departure}::date AND departure > ${s.arrival}::date LIMIT 1`;
    if (blocked.length || booked.length) problems.push({ listingId: s.listingId, roomId, suite: s.suite, arrival: s.arrival, departure: s.departure });
  }
  return problems;
}

// Every order row this payment will write, fully worked out, before any
// is written — so the whole payment is written as paid, or as cancelled,
// never half of each.
function planRows(ctx) {
  const { stays, experiences, couponId, couponDiscount } = ctx;
  const itemGst = (item) => Math.max(0, Math.round(Number(item && item.gst) || 0));
  const rows = [];
  let couponAttributed = false;
  const takeCoupon = () => {
    if (!couponId || couponAttributed) return { couponId: null, couponDiscount: 0 };
    couponAttributed = true;
    return { couponId, couponDiscount };
  };

  for (const stay of stays) {
    const guestServiceFee = Number(stay.guestServiceFee) || 0;
    const depositAmount = Number(stay.depositAmount) || 0;
    const gst = itemGst(stay);
    const subtotal = stay.subtotal;
    let commissionAmount, effectiveRate;
    if (stay.baseCommission != null && stay.amenityCommission != null) {
      commissionAmount = Number(stay.baseCommission) + Number(stay.amenityCommission);
      effectiveRate = subtotal > 0 ? Number(((commissionAmount / subtotal) * 100).toFixed(2)) : 0;
    } else {
      effectiveRate = stay.commissionRate != null ? Number(stay.commissionRate) : FALLBACK_COMMISSION_RATE;
      commissionAmount = Math.round(subtotal * (effectiveRate / 100));
    }
    // The free cancellation add-on (_pricing.js): paid to the host less
    // Aerva's commission, so it is part of commission_amount and
    // payout_amount; its own parts are kept in the free_cancel_* columns.
    const freeCancelFee = Math.max(0, Math.round(Number(stay.freeCancelFee) || 0));
    const freeCancelGst = freeCancelFee ? Math.max(0, Math.round(Number(stay.freeCancelGst) || 0)) : 0;
    const freeCancelCommission = freeCancelFee ? Math.max(0, Math.round(Number(stay.freeCancelCommission) || 0)) : 0;
    commissionAmount += freeCancelCommission;
    let depositReleaseAt = null;
    if (depositAmount > 0) {
      depositReleaseAt = require('./_booking-rules').depositReleaseDate(stay.departure);   // 24 hours after check-out
    }
    rows.push({
      type: 'stay', item: stay, suite: stay.suite, listingId: stay.listingId || null, roomId: stay.roomId || null,
      arrival: stay.arrival, departure: stay.departure, guests: stay.guests, nights: stay.nights,
      subtotal, discountAmount: stay.discountAmount || 0, gst, guestServiceFee,
      total: subtotal + gst + guestServiceFee + depositAmount + freeCancelFee + freeCancelGst,
      effectiveRate, commissionAmount, payoutAmount: subtotal + freeCancelFee - commissionAmount,
      freeCancelFee, freeCancelGst, freeCancelCommission,
      // the host's fixed amount it was sold with (re-clamped on added nights, _booking-changes.js)
      freeCancelFixed: stay.freeCancelFixed != null && (freeCancelFee ? Number(stay.freeCancelFixed) >= 0 : Number(stay.freeCancelFixed) === 0) ? Math.round(Number(stay.freeCancelFixed)) : null,
      depositAmount, depositReleaseAt, feeCreditUsed: Math.round(Number(stay.feeCreditUsed) || 0), ...takeCoupon()
    });
  }
  for (const ex of experiences) {
    const guestServiceFee = Number(ex.guestServiceFee) || 0;
    const gst = itemGst(ex);
    const commissionAmount = Number(ex.commissionAmount) || 0;
    rows.push({
      type: 'experience', item: ex, suite: ex.suite, listingId: ex.listingId || null, roomId: null,
      arrival: ex.date, departure: ex.endDate || ex.date, guests: ex.guests, nights: ex.durationDays || 1,
      subtotal: ex.subtotal, discountAmount: 0, gst, guestServiceFee,
      total: ex.subtotal + gst + guestServiceFee,
      effectiveRate: ex.commissionRate != null ? Number(ex.commissionRate) : FALLBACK_COMMISSION_RATE,
      commissionAmount, payoutAmount: ex.subtotal - commissionAmount,
      depositAmount: 0, depositReleaseAt: null, feeCreditUsed: Math.round(Number(ex.feeCreditUsed) || 0), ...takeCoupon()
    });
  }
  return rows;
}

async function insertRow(sql, ctx, row, cancelledReason) {
  const paid = !cancelledReason;
  const status = paid ? 'paid' : 'cancelled';
  const depositStatus = paid && row.depositAmount > 0 ? 'held' : 'none';
  const it = row.item;
  const inserted = await sql`
    INSERT INTO orders (
      suite_name, listing_id, room_id, guest_id, guest_email, arrival, departure, guests, nights,
      subtotal, discount_amount, gst, guest_service_fee, total,
      commission_rate, commission_amount, payout_amount,
      deposit_amount, deposit_status, deposit_release_at,
      charge_currency, charge_amount, coupon_id, coupon_discount,
      razorpay_order_id, razorpay_payment_id, status, order_type, pet_types,
      service_animal_types, young_litter_count,
      agreement_version, agreement_accepted_at, agreement_ip,
      cancellation_reason, cancelled_at
    ) VALUES (
      ${row.suite}, ${row.listingId}, ${row.roomId}, ${ctx.guestId}, ${ctx.email}, ${row.arrival}, ${row.departure}, ${row.guests}, ${row.nights},
      ${row.subtotal}, ${row.discountAmount}, ${row.gst}, ${row.guestServiceFee}, ${row.total},
      ${row.effectiveRate}, ${row.commissionAmount}, ${row.payoutAmount},
      ${row.depositAmount}, ${depositStatus}, ${paid ? row.depositReleaseAt : null},
      ${ctx.chargeCurrency}, ${ctx.chargeAmount}, ${row.couponId}, ${row.couponDiscount},
      ${ctx.razorpayOrderId}, ${ctx.razorpayPaymentId}, ${status}, ${row.type},
      ${row.type === 'stay' ? JSON.stringify(Array.isArray(it.petTypes) ? it.petTypes : []) : null},
      ${row.type === 'stay' ? JSON.stringify(Array.isArray(it.serviceAnimals) ? it.serviceAnimals : []) : null},
      ${row.type === 'stay' ? (Number(it.youngLitterCount) || 0) : null},
      ${ctx.agreement.version}, ${ctx.agreement.acceptedAt}, ${ctx.agreement.ip},
      ${cancelledReason || null}, ${paid ? null : new Date().toISOString()}
    )
    RETURNING id
  `;
  const id = inserted[0].id;
  // Who supplies it for GST (_host-gst.js): the host when they have a GSTIN
  // for the home's state, else Aerva. Recorded once, at payment.
  if (paid) await require('./_host-gst').stampOrder(sql, id);
  // GST on Aerva's fees (_rates.js): the rates this booking was priced with —
  // 18% on the guest service fee (inside guest_service_fee) and 18% on the
  // commission (deducted from the host's payout). 0 for a price worked out before.
  const feeGstRate = Number(it && it.feeGstRate) || 0, commissionGstRate = Number(it && it.commissionGstRate) || 0;
  if (feeGstRate || commissionGstRate) {
    try { await sql`UPDATE orders SET fee_gst_rate = ${feeGstRate}, commission_gst_rate = ${commissionGstRate} WHERE id = ${id}`; }
    catch (e) { console.error('GST rates on fees not recorded (apply the database update 2026-12-18-02):', id, e.message); }
  }
  // A smaller layout of the home (2026-12-07-02-layouts.sql): recorded so a
  // change of dates is priced for the same layout. Before the update: skipped.
  if (row.type === 'stay' && it && it.layoutKey) {
    try { await sql`UPDATE orders SET layout_key = ${String(it.layoutKey)} WHERE id = ${id}`; } catch (e) { /* not migrated */ }
  }
  // A host's special offer from Messages: used now (_special-offers.js).
  if (row.type === 'stay' && it && it.specialOfferId && paid) await require('./_special-offers').markUsed(sql, { offerId: Number(it.specialOfferId), orderId: id });
  // The free cancellation add-on (_pricing.js):
  // columns of migrations/2026-11-10-01-free-cancellation.sql. Only ever non-zero once
  // that update has run (_pricing.js offers nothing before), so this never
  // fails on an older database; when there is nothing, nothing is written.
  if (row.freeCancelFee > 0) {
    await sql`UPDATE orders SET free_cancel_fee = ${row.freeCancelFee}, free_cancel_gst = ${row.freeCancelGst}, free_cancel_commission = ${row.freeCancelCommission}
              WHERE id = ${id}`;
    // orders.free_cancel_fixed (2026-11-10-07-free-cancel-fee.sql): only ever
    // set once that update has run (a listing has no price before it, so
    // nothing is offered); a separate statement that never fails the booking.
  }
  // Also for a ₹0 price (free cancellation included at no charge): 0 here is
  // what marks the booking as having it.
  if (row.freeCancelFixed != null) {
    try { await sql`UPDATE orders SET free_cancel_fixed = ${row.freeCancelFixed} WHERE id = ${id}`; }
    catch (err) { console.error('free_cancel_fixed not saved on booking:', id, err.message); }
  }
  // The name of the guest staying, for the host. Written only once
  // migration_guest_details.sql has added the columns; never fails the booking.
  if ((ctx.firstName || ctx.lastName) && await hasGuestNameColumns(sql)) {
    try { await sql`UPDATE orders SET guest_first_name = ${ctx.firstName || null}, guest_last_name = ${ctx.lastName || null} WHERE id = ${id}`; }
    catch (err) { console.error('guest name not saved on booking:', id, err.message); }
  }
  return id;
}

// Do orders.guest_first_name / guest_last_name exist yet? Asked once per
// instance when they do; re-asked every 10 minutes while they do not.
let guestNameColumnsKnown = false;
let guestNameColumnsCheckedAt = 0;
async function hasGuestNameColumns(sql) {
  if (guestNameColumnsKnown) return true;
  if (Date.now() - guestNameColumnsCheckedAt < 10 * 60 * 1000) return false;
  guestNameColumnsCheckedAt = Date.now();
  try {
    const r = await sql`SELECT count(*)::int AS n FROM information_schema.columns
                        WHERE table_name = 'orders' AND column_name IN ('guest_first_name', 'guest_last_name')`;
    guestNameColumnsKnown = Number(r[0] && r[0].n) === 2;
  } catch (err) { guestNameColumnsKnown = false; }
  return guestNameColumnsKnown;
}

// What was paid for. New orders keep it in checkout_carts (create-order.js),
// with only the cart's id in the Razorpay notes; orders made before that
// change carried everything in the notes themselves. Returns the cart, or
// null when it cannot be found.
async function loadCart(sql, cartId, razorpayOrderId) {
  const rows = cartId
    ? await sql`SELECT payload FROM checkout_carts WHERE id = ${cartId}`
    : await sql`SELECT payload FROM checkout_carts WHERE razorpay_order_id = ${razorpayOrderId}`;
  if (!rows.length) return null;
  const p = rows[0].payload;
  return typeof p === 'string' ? JSON.parse(p) : p;
}

// Everything that follows a PAID row: co-host shares, amenities, audit,
// host message templates. Each step is its own failure domain.
async function afterPaidRow(sql, ctx, row, orderId) {
  await recordCohostShares(sql, orderId, row.listingId, row.payoutAmount);
  await logAudit(sql, {
    action: 'booking_confirmed', success: true, actorType: 'guest', actorIdentifier: ctx.email || null,
    targetType: 'order', targetId: orderId,
    metadata: { listingId: row.listingId, roomId: row.roomId, suiteName: row.suite, arrival: row.arrival, departure: row.departure,
      guests: row.guests, nights: row.nights, total: row.total, razorpayOrderId: ctx.razorpayOrderId,
      isExperience: row.type === 'experience', source: ctx.source }
  });
  if (row.type !== 'stay') return;
  for (const a of (Array.isArray(row.item.amenities) ? row.item.amenities : [])) {
    try {
      await sql`INSERT INTO order_amenities (order_id, listing_amenity_id, name, price_per_night, selected_dates, total_price)
                VALUES (${orderId}, ${a.id || null}, ${a.name}, ${a.pricePerNight}, ${JSON.stringify(a.dates)}, ${a.total})`;
    } catch (err) { console.error('order_amenities insert failed:', orderId, err.message); }
  }
  await sendBookingConfirmedTemplates(sql, { id: orderId, listing_id: row.listingId, guest_id: ctx.guestId, guest_email: ctx.email });
}

async function sendConflictEmail(ctx, reasonText, refundedInr, refundFailed) {
  if (!process.env.RESEND_API_KEY || !ctx.email) return;
  const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const items = [...ctx.stays.map(s => `${s.suite} (${require('./_booking-rules').niceDay(s.arrival)} → ${require('./_booking-rules').niceDay(s.departure)})`), ...ctx.experiences.map(e => `${e.suite} (${require('./_booking-rules').niceDay(e.date)})`)];
  const html = `
    <div style="font-family:sans-serif; max-width:480px;">
      <h2 style="font-family:Georgia,serif;">We could not complete your booking</h2>
      <p>${esc(reasonText)}</p>
      <ul>${items.map(i => `<li>${esc(i)}</li>`).join('')}</ul>
      <p>${refundFailed
        ? `We are refunding your payment of <strong>₹${Number(refundedInr).toLocaleString('en-IN')}</strong> in full. Our team is completing it and will confirm by email.`
        : `Your payment of <strong>₹${Number(refundedInr).toLocaleString('en-IN')}</strong> is being refunded in full to your original payment method. Refunds usually arrive in 5–7 working days.`}</p>
      <p>Reference: ${esc(ctx.razorpayOrderId)}</p>
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">We are sorry for the trouble. ${helpLine({ category: 'booking_payment' }, 'Questions?')}</p>
    </div>`;
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to: ctx.email, subject: 'Your Aerva booking could not be completed — full refund', html })
    });
  } catch (err) { console.error('conflict email failed:', err.message); }
}

// Refund the whole payment, in full, through _refunds.js — exactly what
// Razorpay still holds of it (amount captured minus anything already
// refunded), never an amount worked out again from the booking rows. When
// the rows add up to exactly that (the normal case, in INR), each row is
// refunded its own share, so every booking shows its own refund; otherwise
// (an amount mismatch, another currency) the whole amount is refunded once,
// against the first row.
async function refundWholePayment(sql, razorpay, ctx, orderIds) {
  const paid = allocatePaid(await paymentRows(sql, { ids: orderIds }));
  const ids = [...orderIds].sort((a, b) => Number(a) - Number(b));
  let left = null;
  try {
    const p = await razorpay.payments.fetch(ctx.razorpayPaymentId);
    left = Math.max(0, Number(p.amount) - Number(p.amount_refunded || 0));
  } catch (err) { console.error('could not read the payment before refunding:', ctx.razorpayPaymentId, err.message); }
  const rowInr = (id) => (paid[id] || {}).paid || 0;
  const rowsSubunit = ids.reduce((t, id) => t + Math.round(rowInr(id) * 100), 0);
  let totalInr = 0;
  let failed = false;
  if (left != null && !(ctx.chargeCurrency === 'INR' && rowsSubunit === left)) {
    totalInr = ctx.chargeCurrency === 'INR' ? Math.round(left / 100) : ids.reduce((t, id) => t + rowInr(id), 0);
    if (left > 0) {
      try {
        const refund = await safeRefund(sql, razorpay, { orderId: ids[0], paymentId: ctx.razorpayPaymentId, amountSubunit: left, kind: 'cancellation' });
        if (refund.id) await sql`UPDATE orders SET deposit_refund_id = ${refund.id} WHERE id = ${ids[0]}`;
      } catch (err) {
        failed = true;
        console.error('refund of the whole payment failed (Admin → Refunds can retry):', ids[0], err.message);
      }
    }
    return { totalInr, failed };
  }
  if (left == null && ctx.capturedOnly) return { totalInr: 0, failed: true };
  for (const id of ids) {
    const inr = rowInr(id);
    totalInr += inr;
    try {
      const amount = ctx.chargeCurrency === 'INR' ? Math.round(inr * 100) : await convertInrToForeignSubunit(sql, inr, ctx.chargeCurrency);
      if (!amount && inr > 0) throw new Error(`No cached ${ctx.chargeCurrency} rate to refund order ${id}.`);
      const refund = await safeRefund(sql, razorpay, { orderId: id, paymentId: ctx.razorpayPaymentId, amountSubunit: amount, kind: 'cancellation' });
      await sql`UPDATE orders SET deposit_refund_id = ${refund.id} WHERE id = ${id}`;
    } catch (err) {
      failed = true;
      console.error('conflict refund failed (Admin → Refunds can retry):', id, err.message);
    }
  }
  return { totalInr, failed };
}

// Amount mismatch: every row is written as cancelled (so it is on record),
// the dates are released, the guest is informed, and the WHOLE amount paid is
// refunded the next day by the scheduled_refunds job. One per payment.
async function cancelAndScheduleRefund(sql, razorpay, ctx, rows, reason) {
  const ids = [];
  for (const row of rows) ids.push(await insertRow(sql, ctx, row, 'Payment amount mismatch: ' + reason));
  // What the guest is informed and what is scheduled: the amount Razorpay
  // actually captured (less anything already refunded), in rupees — not the
  // booking rows, which by definition did not match the payment here.
  const paid = allocatePaid(await paymentRows(sql, { ids }));
  const amountInr = ctx.chargeCurrency === 'INR' && ctx.capturedSubunit != null
    ? Math.round(ctx.capturedSubunit / 100)
    : ids.reduce((t, id) => t + ((paid[id] || {}).paid || 0), 0);
  let scheduled = false;
  try {
    const r = await sql`INSERT INTO scheduled_refunds (razorpay_order_id, razorpay_payment_id, order_ids, charge_currency, amount_inr, reason, due_at)
                        VALUES (${ctx.razorpayOrderId}, ${ctx.razorpayPaymentId}, ${ids}, ${ctx.chargeCurrency}, ${amountInr}, ${reason}, now() + interval '1 day')
                        ON CONFLICT (razorpay_order_id) DO NOTHING RETURNING id`;
    scheduled = r.length > 0;
  } catch (err) {
    // Before migration_checkout_rules.sql: refund at once rather than never.
    await refundWholePayment(sql, razorpay, ctx, ids).catch(() => {});
  }
  await releaseHolds(sql, { razorpayOrderId: ctx.razorpayOrderId, reason: 'conflict' });
  await logAudit(sql, { action: 'booking_amount_mismatch', success: true, actorType: 'system', targetType: 'order', targetId: ids[0],
    metadata: { razorpayOrderId: ctx.razorpayOrderId, orderIds: ids, reason, amountInr, refundScheduled: scheduled, source: ctx.source } });
  if (process.env.RESEND_API_KEY && ctx.email) {
    const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    try {
      await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to: ctx.email, subject: 'Your Aerva booking was cancelled — full refund tomorrow',
          html: `<div style="font-family:sans-serif; max-width:480px;"><h2 style="font-family:Georgia,serif;">Your booking was cancelled</h2>
            <p>${esc(reason)}</p><p>Your payment of <strong>₹${amountInr.toLocaleString('en-IN')}</strong> will be refunded in full tomorrow, to your original payment method.</p>
            <p>Reference: ${esc(ctx.razorpayOrderId)}</p><p style="font-size:12px; opacity:0.6; margin-top:24px;">${helpLine({ category: 'booking_payment' }, 'Questions?')}</p></div>` }) });
    } catch (err) { console.error('mismatch email failed:', err.message); }
  }
  return { status: 'conflict', message: `${reason} Your booking has been cancelled and ₹${amountInr.toLocaleString('en-IN')} will be refunded in full tomorrow.` };
}

// scheduled_refunds job: refunds whose day has come. Each is claimed
// (scheduled → processing) so two runs never refund it twice, and the
// refund itself goes through _refunds.js (one per booking, checked with
// Razorpay first). A run that died mid-way leaves its row 'processing':
// after 15 minutes it is claimed again — safe, because _refunds.js finds
// a refund that did go through and never makes a second one.
const REFUND_RECLAIM_MINUTES = 15;
async function processScheduledRefunds(sql, razorpay, { deadlineMs = 4000 } = {}) {
  const started = Date.now();
  const out = { refunded: 0, failed: 0 };
  if (!razorpay) return { ...out, skipped: 'Razorpay keys not set' };
  let due = [];
  try {
    due = await sql`SELECT * FROM scheduled_refunds
                    WHERE (status = 'scheduled' AND due_at <= now())
                       OR (status = 'processing' AND (processed_at IS NULL OR processed_at < now() - make_interval(mins => ${REFUND_RECLAIM_MINUTES})))
                    ORDER BY due_at LIMIT 20`;
  }
  catch (err) { return { ...out, skipped: 'table not ready' }; }
  for (const r of due) {
    if (Date.now() - started > deadlineMs) break;
    // processed_at holds the claim time while processing; it is overwritten when done.
    const mine = await sql`UPDATE scheduled_refunds SET status = 'processing', processed_at = now()
                           WHERE id = ${r.id} AND (status = 'scheduled'
                             OR (status = 'processing' AND (processed_at IS NULL OR processed_at < now() - make_interval(mins => ${REFUND_RECLAIM_MINUTES}))))
                           RETURNING id`;
    if (!mine.length) continue;
    // A change payment is refunded on its own; a booking payment row by row.
    const res = r.refund_kind
      ? await safeRefund(sql, razorpay, { orderId: r.order_ids[0], paymentId: r.razorpay_payment_id, amountSubunit: r.amount_inr * 100, kind: r.refund_kind })
          .then(() => ({ failed: false })).catch(err => { console.error('scheduled change refund failed:', err.message); return { failed: true }; })
      : await refundWholePayment(sql, razorpay, { razorpayPaymentId: r.razorpay_payment_id, chargeCurrency: r.charge_currency, capturedOnly: true }, r.order_ids)
          .catch(err => { console.error('scheduled refund failed:', err.message); return { failed: true }; });
    await sql`UPDATE scheduled_refunds SET status = ${res.failed ? 'failed' : 'done'}, processed_at = now(), error = ${res.failed ? 'One or more refunds failed — retry in Admin → Refunds' : null} WHERE id = ${r.id}`;
    res.failed ? out.failed++ : out.refunded++;
  }
  return out;
}

// ---------------------------------------------------------------------
// The one entry point. Returns:
//   { status: 'confirmed', confirmationCodes } booking written as paid
//   { status: 'duplicate' }                  already handled earlier
//   { status: 'held', held }                 paid, waiting for the guest's details (_guest-verify.js)
//   { status: 'conflict', message }          written cancelled, refunded
//   { status: 'pending', message }           payment not settled yet; retried later
//   { status: 'error', message }             nothing written; retried later
// What the guest is informed when a payment came in after its window and was
// not taken (checkPayment).
const NOT_TAKEN_TEXT = 'Your payment was approved after the 5-minute payment window had ended, so Aerva did not take it and nothing was booked. '
  + 'The amount your bank set aside is released back to you automatically, usually within 5 working days. You can book again.';
const DATES_TAKEN_TEXT = 'Sorry, these dates were booked on another site while you were paying, so Aerva did not take your payment and nothing was booked. '
  + 'The amount your bank set aside is released back to you automatically, usually within 5 working days. Please pick other dates or another home.';
// Returns null for an ordinary booking; otherwise the answer for a request.
async function holdAsRequest(sql, razorpay, { razorpayOrderId, razorpayPaymentId, source }) {
  const order = await razorpay.orders.fetch(razorpayOrderId);
  const n = (order && order.notes) || {};
  if (n.request !== '1') return null;
  const R = require('./_booking-requests');
  const existing = (await sql`SELECT * FROM booking_requests WHERE razorpay_order_id = ${razorpayOrderId}`)[0];
  if (existing) {
    if (existing.status === 'pending' || existing.status === 'accepting') return { status: 'requested', request: { id: existing.id, expiresAt: existing.expires_at } };
    if (existing.status === 'accepted') return null;                  // booked: the normal answers apply
    return { status: 'not_taken', message: 'This request was closed, so the payment was not taken.' };
  }
  let payment;
  try { payment = await razorpay.payments.fetch(razorpayPaymentId); }
  catch (err) { return { status: 'pending', message: 'Could not reach Razorpay to check the payment.' }; }
  if (!payment || payment.order_id !== razorpayOrderId) return { status: 'error', message: 'This payment does not belong to this order.' };
  // Razorpay took it straight away (manual capture refused): the money is
  // already taken, so this books at once, as an instant booking would.
  if (payment.status === 'captured') {
    await logAudit(sql, { action: 'booking_request_captured_at_once', success: true, actorType: 'system', targetType: 'order', targetId: null, metadata: { razorpayOrderId, source } });
    return null;
  }
  if (payment.status !== 'authorized') return { status: 'pending', message: `Payment status is ${payment.status}.` };
  const BR = require('./_booking-rules');
  const paidAtMs = Number(payment.created_at) * 1000;
  let late = false;
  try { late = await BR.paidAfterWindow(sql, razorpayOrderId, paidAtMs); } catch (e) { late = false; }
  const cart = n.cartId ? await loadCart(sql, String(n.cartId), razorpayOrderId) : null;
  if (!cart) return { status: 'error', message: 'The booking details for this payment were not found.' };
  const hold = await BR.holdValidForConfirmation(sql, razorpayOrderId, { heldAtCheckout: !!cart.held, paidAtMs });
  let stop = null;
  if (!late && hold.ok) { try { stop = await datesStillFreeBeforeCapture(sql, razorpay, razorpayOrderId); } catch (e) { stop = null; } }
  if (late || !hold.ok || stop) {
    try { await releaseHolds(sql, { razorpayOrderId, reason: 'expired' }); } catch (e) {}
    await logAudit(sql, { action: 'booking_payment_not_taken', success: true, actorType: 'system', targetType: 'order', targetId: null,
      metadata: { razorpayOrderId, razorpayPaymentId, reason: late ? 'late' : (stop || hold.reason), source, request: true } });
    return { status: 'not_taken', message: stop ? DATES_TAKEN_TEXT : NOT_TAKEN_TEXT };
  }
  const row = await R.createFromPayment(sql, { razorpayOrderId, razorpayPaymentId, cart,
    amount: Number(payment.amount) / 100, currency: payment.currency || 'INR' });
  return { status: 'requested', request: { id: row.id, expiresAt: row.expires_at } };
}

async function confirmBooking(sql, razorpay, { razorpayOrderId, razorpayPaymentId, source = 'browser', acceptRequest = false }) {
  const claim = await claimPaymentConfirmation(sql, razorpayOrderId);
  if (claim === 'duplicate') return { status: 'duplicate' };
  const release = async () => { if (claim === 'claimed') await releasePaymentConfirmation(sql, razorpayOrderId); };

  // 0. A booking request (instant book off, _booking-requests.js): the
  // payment is checked exactly as below but NOT captured; the request waits
  // for the host. Only the host's accept (acceptRequest) goes on to book.
  if (!acceptRequest) {
    let out = null;
    try { out = await holdAsRequest(sql, razorpay, { razorpayOrderId, razorpayPaymentId, source }); }
    catch (err) { console.error('booking request check failed:', err.message); await release(); return { status: 'pending', message: 'We could not check your payment just now. It has not been taken.' }; }
    if (out) { await release(); return out; }
  }

  // 1. The payment itself, from Razorpay.
  const check = await checkPayment(razorpay, razorpayOrderId, razorpayPaymentId, sql,
    () => datesStillFreeBeforeCapture(sql, razorpay, razorpayOrderId));
  if (!check.ok && check.notTaken) {
    // Approved too late: not captured, nothing booked, nothing to refund.
    await release();
    try { await releaseHolds(sql, { razorpayOrderId, reason: 'expired' }); } catch (e) { /* already released */ }
    await logAudit(sql, { action: 'booking_payment_not_taken', success: true, actorType: 'system', targetType: 'order', targetId: null,
      metadata: { razorpayOrderId, razorpayPaymentId, reason: check.reason, source } });
    return { status: 'not_taken', message: check.datesTaken ? DATES_TAKEN_TEXT : NOT_TAKEN_TEXT };
  }
  if (!check.ok) {
    await release();
    await logAudit(sql, { action: 'booking_payment_not_settled', success: false, actorType: 'system', targetType: 'order', targetId: null,
      metadata: { razorpayOrderId, razorpayPaymentId, reason: check.reason, source } });
    return { status: check.retry ? 'pending' : 'error', message: check.reason };
  }

  // 2. What was bought, from Razorpay's own copy of the order.
  let ctx;
  try {
    const order = await razorpay.orders.fetch(razorpayOrderId);
    const n = order.notes || {};
    // A payment for a change to an existing booking (_booking-changes.js).
    if (n.type === 'booking_change') {
      return await confirmChangePayment(sql, razorpay, { order, payment: check.payment, razorpayOrderId, razorpayPaymentId });
    }
    // A payment for places in a group booking (_group-bookings.js). Counted
    // once (the claim above, then a guarded update on the claim).
    if (n.type === 'group_share') {
      const out = await require('./_group-bookings').confirmGroupPayment(sql, razorpay, { order, payment: check.payment, razorpayOrderId, razorpayPaymentId });
      if (out.status === 'error' || out.status === 'pending') await release();
      return out;
    }
    // The cart: from checkout_carts (notes.cartId), or — for orders made
    // before carts existed — from the notes themselves.
    let src;
    if (n.cartId) {
      src = await loadCart(sql, String(n.cartId), razorpayOrderId);
      if (!src) throw new Error('checkout cart ' + n.cartId + ' not found');
    } else {
      const parse = (v, fallback) => { if (!v) return fallback; try { return JSON.parse(v); } catch (e) { return fallback; } };
      src = {
        email: n.email, guestId: n.guestId, firstName: n.firstName, lastName: n.lastName,
        stays: n.stays ? JSON.parse(n.stays) : [], experiences: n.experiences ? JSON.parse(n.experiences) : [],
        chargeCurrency: n.chargeCurrency, chargeAmount: n.chargeAmount,
        couponId: n.couponId, couponDiscount: n.couponDiscount, couponForfeited: n.couponForfeited,
        agreement: n.agreement, held: n.held === '1', prices: parse(n.prices, null)
      };
    }
    // A gift ("This stay is for someone else"): created once the booking is paid (_gifts.js).
    var giftInput = src.gift && typeof src.gift === 'object' ? src.gift : null;
    const agreement = { version: null, acceptedAt: null, ip: null };
    if (src.agreement) {
      const [v, at, ip] = String(src.agreement).split('|');
      agreement.version = v || null;
      agreement.acceptedAt = at && !isNaN(Date.parse(at)) ? new Date(at).toISOString() : null;
      agreement.ip = ip || null;
    }
    ctx = {
      source, razorpayOrderId, razorpayPaymentId,
      email: src.email || null,
      guestId: src.guestId ? parseInt(src.guestId, 10) || null : null,
      firstName: src.firstName ? String(src.firstName).slice(0, 60) : null,
      lastName: src.lastName ? String(src.lastName).slice(0, 60) : null,
      stays: Array.isArray(src.stays) ? src.stays : [],
      experiences: Array.isArray(src.experiences) ? src.experiences : [],
      chargeCurrency: src.chargeCurrency || 'INR',
      chargeAmount: src.chargeAmount ? Number(src.chargeAmount) : null,
      couponId: src.couponId ? Number(src.couponId) : null,
      couponDiscount: src.couponDiscount ? Number(src.couponDiscount) : 0,
      couponForfeited: src.couponForfeited ? Number(src.couponForfeited) : 0,
      // Aerva credit taken off this payment (_fee-credits.js): [{ creditId, amount }].
      feeCredits: Array.isArray(src.feeCredits) ? src.feeCredits.map(a => ({ creditId: Number(a.creditId), amount: Math.round(Number(a.amount) || 0) })).filter(a => a.creditId && a.amount > 0) : [],
      agreement,
      orderAmount: Number(order.amount),
      orderCreatedAt: order.created_at ? Number(order.created_at) : null,
      // What Razorpay holds of this payment: refunds never exceed it.
      capturedSubunit: Math.max(0, Number(check.payment.amount) - Number(check.payment.amount_refunded || 0)),
      heldAtCheckout: src.held === true || src.held === '1',
      pricesAtCheckout: src.prices && typeof src.prices === 'object' ? src.prices : null,
      gift: giftInput
    };
  } catch (err) {
    await release();
    console.error('confirmBooking: could not read the order:', razorpayOrderId, err);
    return { status: 'error', message: 'Could not read this order from Razorpay.' };
  }
  if (!ctx.stays.length && !ctx.experiences.length) {
    // Not a booking order (e.g. a host's coupon purchase). Leave it alone.
    await release();
    return { status: 'error', message: 'This payment is not for a booking.' };
  }

  const rows = planRows(ctx);
  let conflictReason = null;

  // 2a. The amount paid must equal the booking amount — the amount on the
  // Razorpay order, the booking's own figures, and today's prices (a host
  // price change after the order was made means the amount no longer
  // matches). Otherwise: cancelled, and refunded in full the next day.
  try {
    const expected = ctx.stays.reduce((t, x) => t + Number(x.subtotal) + Number(x.gst || 0) + Number(x.guestServiceFee || 0) + Number(x.depositAmount || 0)
                                          + Number(x.freeCancelFee || 0) + Number(x.freeCancelGst || 0), 0)
                   + ctx.experiences.reduce((t, x) => t + Number(x.subtotal) + Number(x.gst || 0) + Number(x.guestServiceFee || 0), 0)
                   - Number(ctx.couponDiscount || 0)
                   - [...ctx.stays, ...ctx.experiences].reduce((t, x) => t + Math.max(0, Math.round(Number(x.feeCreditUsed) || 0)), 0);
    let mismatch = null;
    if (Number(check.payment.amount) !== ctx.orderAmount) mismatch = 'The amount paid did not match the amount of the order.';
    else if (ctx.chargeCurrency === 'INR' && ctx.orderAmount !== Math.round(expected * 100)) mismatch = 'The amount paid did not match the booking amount.';
    else if (ctx.pricesAtCheckout) {
      // Stamp to stamp: the price stamps checkout priced with, against the
      // listings' stamps now. Any difference = the price changed in between.
      const ids = Object.keys(ctx.pricesAtCheckout).map(Number).filter(Boolean);
      let now = [];
      try { now = await sql`SELECT id, price_changed_at FROM listings WHERE id = ANY(${ids})`; }
      catch (err) { require('./_not-migrated').skipIfMissing(err, 'checkout rules'); }
      const changed = now.filter(r => (r.price_changed_at ? new Date(r.price_changed_at).toISOString() : null) !== (ctx.pricesAtCheckout[String(r.id)] || null));
      if (changed.length) mismatch = 'The host changed the price while the payment was being made, so the amount paid no longer matches the booking amount.';
    }
    if (mismatch) return await cancelAndScheduleRefund(sql, razorpay, ctx, rows, mismatch);
  } catch (err) {
    await release();
    console.error('confirmBooking: amount check failed:', err);
    return { status: 'error', message: 'Could not check the payment amount right now.' };
  }

  // 2b. It must have completed inside its 5-minute payment window. A
  // payment for a window that was cancelled, closed or timed out is not a
  // booking: cancelled and refunded in full at once.
  if (ctx.heldAtCheckout) {
    const win = await holdValidForConfirmation(sql, razorpayOrderId, { heldAtCheckout: ctx.heldAtCheckout, paidAtMs: Number(check.payment.created_at) * 1000 || null });
    if (!win.ok) conflictReason = win.reason;
  }

  // 3. Dates still free?
  if (!conflictReason) try {
    const clashes = await findDateConflicts(sql, ctx.stays);
    if (clashes.length) {
      conflictReason = `The dates for ${clashes.map(c => c.suite).join(', ')} were booked by someone else while your payment was being completed.`;
    }
  } catch (err) {
    await release();
    console.error('confirmBooking: availability check failed:', err);
    return { status: 'error', message: 'Could not check availability right now.' };
  }

  // 4. Coupon still unused? Claimed atomically: of two payments using the
  // same coupon, only the first to be confirmed keeps it.
  let couponClaimed = false;
  if (!conflictReason && ctx.couponId) {
    const got = await sql`UPDATE coupons SET status = 'redeemed', redeemed_at = now()
                          WHERE id = ${ctx.couponId} AND status = 'active' RETURNING id`;
    if (got.length) couponClaimed = true;
    else conflictReason = 'The coupon on this booking had already been used on another booking.';
  }
  // 4b. Aerva credit still there? Claimed the same way, all or none.
  let creditClaimed = false;
  if (!conflictReason && ctx.feeCredits.length) {
    try {
      creditClaimed = await require('./_fee-credits').claim(sql, ctx.feeCredits);
      if (!creditClaimed) conflictReason = 'The Aerva credit on this booking had already been used or refunded.';
    } catch (err) { conflictReason = 'The Aerva credit on this booking could not be applied.'; }
  }
  // 4c. The guest's details are not submitted and verified yet (owner, 10 Nov
  // 2026; _guest-verify.js; only once its database update has run AND
  // GUEST_VERIFICATION_REQUIRED is on): the payment is kept, the dates stay
  // held for this guest and the coupon / credit stay claimed — but NO booking
  // row, code, host email or payout exists until the details are verified.
  // finishBooking below then writes it exactly as a normal booking; if the
  // deadline passes instead, everything is refunded and given back.
  if (!conflictReason) {
    let held = null;
    try { held = await require('./_guest-verify').holdIfUnverified(sql, razorpay, ctx, { couponClaimed, creditClaimed, payment: check.payment }); }
    catch (err) {
      console.error('confirmBooking: could not hold the booking for verification:', razorpayOrderId, err);
      await giveBackClaims(sql, ctx, { couponClaimed, creditClaimed });
      await release();
      return { status: 'error', message: 'Could not save the booking right now.' };
    }
    if (held && held.conflict) conflictReason = held.conflict;
    else if (held) return { status: 'held', held: held.view };
  }
  return finishBooking(sql, razorpay, ctx, rows, { conflictReason, couponClaimed, creditClaimed, release });
}

// The coupon and Aerva credit a payment claimed, given back (a conflict, or
// a held payment that was not verified in time). Never throws.
async function giveBackClaims(sql, ctx, { couponClaimed = false, creditClaimed = false } = {}) {
  if (creditClaimed && Array.isArray(ctx.feeCredits) && ctx.feeCredits.length) {
    try { await require('./_fee-credits').unclaim(sql, ctx.feeCredits); } catch (err) { console.error('could not return Aerva credit:', err.message); }
  }
  if (couponClaimed && ctx.couponId) {
    try { await sql`UPDATE coupons SET status = 'active', redeemed_at = NULL WHERE id = ${ctx.couponId} AND status = 'redeemed' AND redeemed_order_id IS NULL`; }
    catch (err) { console.error('could not return coupon:', ctx.couponId, err.message); }
  }
}

// Steps 5 onwards: write the rows and do everything a confirmed booking
// needs. Called at once for a verified guest, and later — from
// _guest-verify.js, with fromHold — for a payment that was held until the
// guest's details were verified (same rows, code, emails and steps).
//   release()  gives the payment's claim back so a retry can run (normal path)
//   fromHold   the hold keeps the coupon / credit claims when nothing could be written
async function finishBooking(sql, razorpay, ctx, rows, { conflictReason = null, couponClaimed = false, creditClaimed = false, release = async () => {}, fromHold = false } = {}) {
  const { razorpayOrderId, source } = ctx;
  const unclaimCredit = async () => {
    if (!creditClaimed) return;
    await require('./_fee-credits').unclaim(sql, ctx.feeCredits);
    creditClaimed = false;
  };
  const unclaimCoupon = async () => {
    if (!couponClaimed) return;
    try { await sql`UPDATE coupons SET status = 'active', redeemed_at = NULL WHERE id = ${ctx.couponId} AND status = 'redeemed' AND redeemed_order_id IS NULL`; }
    catch (err) { console.error('could not return coupon after conflict:', ctx.couponId, err.message); }
    couponClaimed = false;
  };

  // 5. Write the rows — all paid, or (on a conflict) all cancelled.
  const written = []; // { row, id }
  try {
    if (!conflictReason) {
      for (const row of rows) written.push({ row, id: await insertRow(sql, ctx, row, null) });
    }
  } catch (err) {
    if (err && err.code === '23P01') {
      // The database's own double-booking guard refused a row: another
      // payment for these dates was confirmed in the same instant.
      conflictReason = 'These dates were booked by someone else while your payment was being completed.';
      if (written.length) {
        await sql`UPDATE orders SET status = 'cancelled', cancellation_reason = ${'Payment conflict: ' + conflictReason}, cancelled_at = now(),
                    deposit_status = 'none', deposit_release_at = NULL
                  WHERE id = ANY(${written.map(w => w.id)})`;
      }
    } else {
      console.error('confirmBooking: could not write the booking:', razorpayOrderId, err);
      if (!written.length) {
        if (!fromHold) { await unclaimCoupon(); await unclaimCredit(); }
        await release();
        return { status: 'error', message: 'Could not save the booking right now.' };
      }
      // Some rows are in: keep the claim (a retry would duplicate them) and
      // surface it loudly for a person to finish.
      await logAudit(sql, { action: 'booking_partly_recorded', success: false, actorType: 'system', targetType: 'order', targetId: written[0].id,
        metadata: { razorpayOrderId, written: written.length, of: rows.length, error: String(err.message || err).slice(0, 300) } });
      return { status: 'error', partly: true, message: 'Booking partly saved.', userMessage: 'Your payment was received but the booking was only partly saved. Our team has been alerted and will confirm by email. Please do not pay again.' };
    }
  }

  // 6a. Conflict: record, refund in full, tell the guest.
  if (conflictReason) {
    await unclaimCoupon();
    await unclaimCredit();
    const already = new Set(written.map(w => w.row));
    for (const row of rows) {
      if (already.has(row)) continue;
      written.push({ row, id: await insertRow(sql, ctx, row, 'Payment conflict: ' + conflictReason) });
    }
    const ids = written.map(w => w.id);
    const refund = await refundWholePayment(sql, razorpay, ctx, ids);
    await logAudit(sql, { action: 'booking_conflict_refunded', success: !refund.failed, actorType: 'system', targetType: 'order', targetId: ids[0],
      metadata: { razorpayOrderId, orderIds: ids, reason: conflictReason, refundedInr: refund.totalInr, refundFailed: refund.failed, source } });
    await sendConflictEmail(ctx, conflictReason, refund.totalInr, refund.failed);
    await releaseHolds(sql, { razorpayOrderId, reason: 'conflict' });
    return { status: 'conflict', orderIds: ids, message: `${conflictReason} The booking was not made, and your payment is being refunded in full — we have emailed you the details.` };
  }

  // 6b. Confirmed. Every booking gets its confirmation code.
  try {
    for (const w of written) {
      const code = await issueConfirmationCode(sql, w.id);
      if (!code) continue;
      const set = await sql`UPDATE orders SET confirmation_code = ${code} WHERE id = ${w.id} AND confirmation_code IS NULL RETURNING confirmation_code`;
      // Already had one (a repeat confirmation): keep it, and the code just
      // claimed stays in the register, never to be issued again.
      w.confirmationCode = set.length ? code : (await sql`SELECT confirmation_code FROM orders WHERE id = ${w.id}`)[0].confirmation_code;
    }
    ctx.confirmationCodes = written.filter(w => w.confirmationCode).map(w => ({ item: w.row.suite, code: w.confirmationCode }));
  } catch (err) { console.error('confirmation code not set:', err.message); }

  // Each booking keeps the refund policy it was paid under,
  // so a host switching to Firm later never changes it (_cancellations.js).
  try {
    await sql`UPDATE orders o SET cancellation_policy = l.cancellation_policy FROM listings l
              WHERE o.id = ANY(${written.map(w => w.id)}) AND l.id = o.listing_id`;
  } catch (err) { require('./_not-migrated').skipIfMissing(err, 'cancellation policy (treated as Flexible)'); }
  if (creditClaimed) {
    try {
      for (const { row, id } of written) if (row.feeCreditUsed > 0) await sql`UPDATE orders SET fee_credit_used = ${row.feeCreditUsed} WHERE id = ${id}`;
      await require('./_fee-credits').recordUses(sql, ctx.feeCredits, written.map(w => ({ id: w.id, feeCreditUsed: w.row.feeCreditUsed })));
    } catch (err) { console.error('fee credit use not recorded:', err.message); }
  }
  for (const { row, id } of written) {
    try { await afterPaidRow(sql, ctx, row, id); }
    catch (err) { console.error('post-booking step failed (booking kept):', id, err.message); }
    if (row.couponId && couponClaimed) {
      try { await sql`UPDATE coupons SET redeemed_order_id = ${id} WHERE id = ${row.couponId}`; }
      catch (err) { console.error('coupon link failed:', err.message); }
      try { if (ctx.couponForfeited > 0) await sql`UPDATE coupons SET forfeited_amount = ${ctx.couponForfeited} WHERE id = ${row.couponId}`; }
      catch (e) { console.error('coupon forfeit not recorded:', e.message); }
    }
  }

  // A gift: the recipient becomes the guest staying (their name on the
  // booking for the host) and is emailed; the buyer keeps the booking.
  let gift = null;
  if (ctx.gift && written.length) {
    try {
      const G = require('./_gifts');
      const firstStay = written.find(w => w.row.type === 'stay') || written[0];
      gift = (await G.createGift(sql, { orderId: firstStay.id, buyerGuestId: ctx.guestId, buyerFirst: ctx.firstName,
        recipient: { first: ctx.gift.first, last: ctx.gift.last, email: ctx.gift.email, phone: ctx.gift.phone || null, message: ctx.gift.message || null } })).gift;
    } catch (err) {
      console.error('gift not created (booking kept, buyer can send it from My Bookings):', err.message);
      await logAudit(sql, { action: 'gift_create_failed', success: false, actorType: 'system', targetType: 'order', targetId: written[0].id, metadata: { error: String(err.message || err).slice(0, 200) } });
    }
  }

  // The guest's confirmation email. A PDF that cannot be built never stops
  // the email: it goes without the attachment. The outcome is written to
  // Admin → Audit log (booking_confirmation_email), so a missing email can
  // be seen and its reason read, not only in the server logs.
  {
    const out = { to: ctx.email || null, pdf: false, sent: false, error: null };
    if (!ctx.email) out.error = 'no email on this checkout';
    else {
      let pdf = null;
      try { pdf = await generateBookingConfirmationPdf(ctx.stays, ctx.experiences, razorpayOrderId, ctx.chargeCurrency, ctx.couponDiscount, ctx.confirmationCodes, { sql, guestName: ctx.firstName || null, bookingIds: written.map(w => w.id) }); out.pdf = true; }
      catch (err) { console.error('confirmation PDF failed (email goes without it):', err.message); out.pdfError = String(err.message || err).slice(0, 200); }
      // The agreement they accepted, as a copy they keep (owner, 14 Nov
      // 2026). Built with the version actually accepted, not today's.
      let agreePdf = null;
      try {
        agreePdf = await require('./_agreement-pdf').agreementPdf('guest', {
          version: ctx.agreement.version, acceptedAt: ctx.agreement.acceptedAt,
          name: [ctx.firstName, ctx.lastName].filter(Boolean).join(' '), reference: razorpayOrderId });
        out.agreementPdf = !!agreePdf;
      } catch (err) { console.error('agreement PDF failed (email goes without it):', err.message); }
      const giftHtml = gift ? `<p><strong>This stay is a gift for ${String(gift.recipient_first_name + ' ' + gift.recipient_last_name).replace(/[&<>"']/g, '')}.</strong> We have emailed them the stay details (never the price) and a link to accept it. You still manage the booking, and any refund goes to your payment.</p>` : '';
      try { Object.assign(out, await sendBookingConfirmationEmail(ctx.email, ctx.stays, ctx.experiences, pdf, ctx.agreement.version, ctx.confirmationCodes, giftHtml, agreePdf)); }
      catch (err) { console.error('Could not send booking confirmation email:', err); out.error = String(err.message || err).slice(0, 300); }
    }
    try {
      await logAudit(sql, { action: 'booking_confirmation_email', success: !!out.sent, actorType: 'system', targetType: 'order', targetId: written[0] && written[0].id,
        metadata: { razorpayOrderId, ...out } });
    } catch (e) { /* audit is best effort */ }
  }
  try {
    // The host is informed who arrives: the name given at checkout and the
    // account's mobile number.
    let phone = null;
    if (ctx.guestId) {
      try { phone = ((await sql`SELECT phone FROM guests WHERE id = ${ctx.guestId}`)[0] || {}).phone || null; }
      catch (err) { /* the email still goes, without the number */ }
    }
    await sendHostBookingEmails(sql, ctx.stays, ctx.experiences, ctx.agreement.version, ctx.confirmationCodes, gift
      ? { firstName: gift.recipient_first_name, lastName: gift.recipient_last_name, phone: null, gift: true,
          note: `Gift — booked by ${gift.buyer_first_name || 'another guest'} · Gift, not yet accepted (you get their phone number once they accept)` }
      : { firstName: ctx.firstName, lastName: ctx.lastName, phone });
  }
  catch (err) { console.error('host booking emails failed:', err.message); }

  // The booking now holds the dates itself; the temporary hold goes.
  await releaseHolds(sql, { razorpayOrderId, reason: 'paid' });
  // A group (split payment) still collecting money for these dates does not
  // hold them: it ends now, everyone in it refunded in full ("This place got
  // booked by someone else", _group-bookings.js). Never fails the booking.
  await require('./_group-bookings').onOutsideBooking(sql, razorpay, written.filter(w => w.row.type === 'stay')
    .map(w => ({ listingId: w.row.listingId, roomId: w.row.roomId, arrival: w.row.arrival, departure: w.row.departure })));
  // Paid without a valid ID on the account (removed or rejected while
  // paying): the guest gets a short deadline to add one (_guest-id.js).
  await markIdDeadlineIfMissing(sql, written.map(w => w.id), ctx.guestId);
  // GST tax invoices (_tax-invoice.js), one per booking row. Best effort:
  // a guest opening the invoice issues it then if this did not.
  try { for (const w of written) { await require('./_tax-invoice').issueForOrder(sql, w.id); await require('./_tax-invoice').feeInvoiceForOrder(sql, w.id); } }
  catch (err) { console.error('tax invoice at confirmation failed:', err.message); }
  return { status: 'confirmed', confirmationCodes: ctx.confirmationCodes || [], orderIds: written.map(w => w.id) };
}

// ---------------------------------------------------------------------
// payment_reconcile job: booking orders created 10 minutes to 6 hours ago
// with no confirmation yet. Razorpay is asked for each one's payments; a
// captured (or authorized) payment is confirmed exactly as the browser
// would have done it. Abandoned checkouts simply have no such payment.
async function reconcilePayments(sql, razorpay, { deadlineMs = 4000, limit = 25 } = {}) {
  const started = Date.now();
  const out = { checked: 0, confirmed: 0, conflicts: 0, pending: 0 };
  if (!razorpay) return { ...out, skipped: 'Razorpay keys not set' };
  const rows = await sql`
    SELECT DISTINCT a.metadata->>'razorpayOrderId' AS oid, max(a.created_at) AS at
    FROM audit_log a
    WHERE a.action IN ('booking_order_created', 'booking_change_order_created')
      AND a.created_at > now() - interval '6 hours' AND a.created_at < now() - interval '10 minutes'
      AND a.metadata->>'razorpayOrderId' IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM payment_confirmations p WHERE p.razorpay_order_id = a.metadata->>'razorpayOrderId')
    GROUP BY 1 ORDER BY 2 DESC LIMIT ${limit}
  `;
  for (const r of rows) {
    if (Date.now() - started > deadlineMs) break;
    out.checked++;
    try {
      const list = await razorpay.orders.fetchPayments(r.oid);
      const items = (list && list.items) || [];
      const pay = items.find(p => p.status === 'captured') || items.find(p => p.status === 'authorized');
      if (!pay) continue;
      const result = await confirmBooking(sql, razorpay, { razorpayOrderId: r.oid, razorpayPaymentId: pay.id, source: 'reconcile' });
      if (result.status === 'confirmed') out.confirmed++;
      else if (result.status === 'conflict') out.conflicts++;
      else if (result.status === 'pending') out.pending++;
    } catch (err) {
      console.error('reconcile failed for', r.oid, err.message);
    }
  }
  return out;
}

module.exports = { confirmBooking, reconcilePayments, processScheduledRefunds, findDateConflicts, planRows, checkPayment,
  loadCart, refundWholePayment, sendHostBookingEmails, issueConfirmationCode,
  // for group bookings (_group-bookings.js): the same row, emails and steps as any booking
  insertRow, afterPaidRow, sendBookingConfirmationEmail, generateBookingConfirmationPdf,
  // for payments held until the guest's details are verified (_guest-verify.js)
  finishBooking, giveBackClaims };
