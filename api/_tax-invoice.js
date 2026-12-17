// /api/_tax-invoice.js — GST tax invoices for guests. Not an endpoint.
//
// Owner, 17 Dec 2026: "Yes invoice should be shown" (after the GSTIN
// 27ACRFA2035N1Z1 was issued). Aerva collects and pays the GST on stays and
// experiences as the electronic commerce operator (section 9(5), CGST Act),
// so Aerva issues the invoice, in AERVA STUDIO LLP's name.
//
// What it shows (rule 46, CGST Rules): supplier name, address and GSTIN;
// a serial number unique in the financial year (16 characters at most);
// date; the guest's name (and a business name, GSTIN and address if the
// guest adds them); SAC; description; taxable value; rate and amount of
// tax, as CGST + SGST inside Maharashtra or IGST elsewhere; place of supply
// with its state; whether tax is payable on reverse charge (no); and a
// computer-generated notice in place of a signature.
//
// AERVA'S SERVICE FEE (owner, 18 Dec 2026, "1300 model"): 18% GST is
// charged on it for bookings made from 18 Dec 2026 (orders.fee_gst_rate), so
// it is a line of Aerva's own invoice — on the same invoice when Aerva
// supplies the stay; on a second, Aerva-only invoice (AS series) when a
// GST-registered host supplies the stay in their own name. Before that the
// fee carried no GST and is listed under "Other amounts on this booking".
//
// Not on the invoice, shown under "Other amounts on this booking": the
// refundable security deposit (held, not a supply), and a host coupon or
// Aerva credit (ways of paying, not price cuts — _gst.js).
//
// TO CONFIRM WITH AERVA'S CA (see claude/tax-invoice-2026-12-17.md):
//   - the SAC codes below;
//   - homes outside Maharashtra: IGST here; whether Aerva must register in
//     that state under 9(5);
//   - the date GST applies from (GST_FROM; the registration certificate's
//     effective date);
//   - credit notes for cancellations and booking changes (not built yet).

const { LEGAL } = require('./_legal');

const GST_FROM = String(process.env.AERVA_GST_FROM || '2026-12-16');   // bookings paid on/after this date
const PREFIX = 'AS';
const HOME_STATE_CODE = '27';   // Maharashtra — where AERVA STUDIO LLP is registered

const SAC = {
  stay: { code: '996311', name: 'Room or unit accommodation services' },
  experience: { code: '999692', name: 'Other amusement and recreational services' },
  freeCancel: { code: '996311', name: 'Free cancellation option on the stay' },
  serviceFee: { code: '998552', name: 'Reservation services for accommodation' }
};

// GST state codes.
const STATES = [
  ['01', 'Jammu and Kashmir'], ['02', 'Himachal Pradesh'], ['03', 'Punjab'], ['04', 'Chandigarh'], ['05', 'Uttarakhand'],
  ['06', 'Haryana'], ['07', 'Delhi'], ['08', 'Rajasthan'], ['09', 'Uttar Pradesh'], ['10', 'Bihar'], ['11', 'Sikkim'],
  ['12', 'Arunachal Pradesh'], ['13', 'Nagaland'], ['14', 'Manipur'], ['15', 'Mizoram'], ['16', 'Tripura'], ['17', 'Meghalaya'],
  ['18', 'Assam'], ['19', 'West Bengal'], ['20', 'Jharkhand'], ['21', 'Odisha'], ['22', 'Chhattisgarh'], ['23', 'Madhya Pradesh'],
  ['24', 'Gujarat'], ['26', 'Dadra and Nagar Haveli and Daman and Diu'], ['27', 'Maharashtra'], ['29', 'Karnataka'], ['30', 'Goa'],
  ['31', 'Lakshadweep'], ['32', 'Kerala'], ['33', 'Tamil Nadu'], ['34', 'Puducherry'], ['35', 'Andaman and Nicobar Islands'],
  ['36', 'Telangana'], ['37', 'Andhra Pradesh'], ['38', 'Ladakh']
];
const byName = (n) => STATES.find(s => s[1] === n);

// The state a home is in: its address first (names, longest first so
// "Arunachal Pradesh" wins over "Pradesh" look-alikes), then the PIN code.
function stateOf({ address, pincode, city }) {
  const text = ` ${String(address || '')} ${String(city || '')} `.toLowerCase();
  const names = STATES.map(s => s[1]).sort((a, b) => b.length - a.length);
  for (const n of names) if (text.includes(n.toLowerCase())) return byName(n);
  if (/\bgoa\b/.test(text)) return byName('Goa');
  const p = String(pincode || '').trim();
  if (!/^\d{6}$/.test(p)) return null;
  const p3 = Number(p.slice(0, 3)), p2 = Number(p.slice(0, 2));
  // Three-digit areas that sit inside another state's two-digit range.
  const three = [[403, 403, 'Goa'], [160, 160, 'Chandigarh'], [194, 194, 'Ladakh'], [246, 249, 'Uttarakhand'], [262, 263, 'Uttarakhand'],
    [396, 396, 'Gujarat'], [605, 605, 'Puducherry'], [682, 682, 'Kerala'], [737, 737, 'Sikkim'], [744, 744, 'Andaman and Nicobar Islands'],
    [790, 792, 'Arunachal Pradesh'], [793, 794, 'Meghalaya'], [795, 795, 'Manipur'], [796, 796, 'Mizoram'], [797, 798, 'Nagaland'],
    [799, 799, 'Tripura'], [814, 816, 'Jharkhand'], [822, 835, 'Jharkhand'], [490, 497, 'Chhattisgarh']];
  for (const [a, b, n] of three) if (p3 >= a && p3 <= b) return byName(n);
  const two = [[11, 11, 'Delhi'], [12, 13, 'Haryana'], [14, 16, 'Punjab'], [17, 17, 'Himachal Pradesh'], [18, 19, 'Jammu and Kashmir'],
    [20, 28, 'Uttar Pradesh'], [30, 34, 'Rajasthan'], [36, 39, 'Gujarat'], [40, 44, 'Maharashtra'], [45, 48, 'Madhya Pradesh'],
    [49, 49, 'Chhattisgarh'], [50, 50, 'Telangana'], [51, 53, 'Andhra Pradesh'], [56, 59, 'Karnataka'], [60, 64, 'Tamil Nadu'],
    [67, 69, 'Kerala'], [70, 74, 'West Bengal'], [75, 77, 'Odisha'], [78, 78, 'Assam'], [80, 85, 'Bihar']];
  for (const [a, b, n] of two) if (p2 >= a && p2 <= b) return byName(n);
  return null;
}

// GSTIN format and check digit (the same rule the GST portal uses).
function gstinValid(g) {
  g = String(g || '').trim().toUpperCase();
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g)) return false;
  const C = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) { const v = C.indexOf(g[i]) * (i % 2 ? 2 : 1); sum += Math.floor(v / 36) + (v % 36); }
  return C[(36 - (sum % 36)) % 36] === g[14];
}

// Financial year of a date, in IST: April to March.
function fyOf(dateIso) {
  const d = new Date(new Date(dateIso).getTime() + 5.5 * 3600e3);
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  const start = m >= 4 ? y : y - 1;
  return `${String(start).slice(2)}-${String(start + 1).slice(2)}`;
}
const istDate = (v) => new Date(new Date(v).getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);

// Rupees in words, Indian system: 12,34,567.50 → "Twelve lakh thirty-four
// thousand five hundred sixty-seven rupees and fifty paise only".
function inWords(amount) {
  const ones = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
  const tens = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
  const two = (n) => n < 20 ? ones[n] : tens[Math.floor(n / 10)] + (n % 10 ? '-' + ones[n % 10] : '');
  const three = (n) => (n >= 100 ? ones[Math.floor(n / 100)] + ' hundred' + (n % 100 ? ' ' : '') : '') + (n % 100 ? two(n % 100) : '');
  const words = (n) => {
    if (n === 0) return 'zero';
    const parts = [];
    const cr = Math.floor(n / 1e7); n %= 1e7;
    const lk = Math.floor(n / 1e5); n %= 1e5;
    const th = Math.floor(n / 1e3); n %= 1e3;
    if (cr) parts.push(words(cr) + ' crore');
    if (lk) parts.push(two(lk) + ' lakh');
    if (th) parts.push(two(th) + ' thousand');
    if (n) parts.push(three(n));
    return parts.join(' ');
  };
  const r = Math.floor(Math.round(amount * 100) / 100), p = Math.round(amount * 100) % 100;
  const s = words(r) + ' rupees' + (p ? ' and ' + two(p) + ' paise' : '') + ' only';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const money = (n) => Math.round(Number(n || 0) * 100) / 100;

// Splits tax into CGST + SGST (inside Maharashtra) or IGST, keeping the
// paise exact: SGST takes the odd paisa.
function taxLine({ taxable, tax, intra }) {
  const rate = taxable > 0 ? Math.round((tax / taxable) * 1000) / 10 : 0;
  const rateClean = [0, 5, 12, 18, 28].reduce((a, b) => Math.abs(b - rate) < Math.abs(a - rate) ? b : a, 0);
  if (intra) {
    const c = Math.floor(tax * 100 / 2) / 100;
    return { rate: rateClean, cgstRate: rateClean / 2, sgstRate: rateClean / 2, cgst: money(c), sgst: money(tax - c), igst: 0 };
  }
  return { rate: rateClean, igstRate: rateClean, cgst: 0, sgst: 0, igst: money(tax) };
}

// Builds the invoice content from a booking. Pure: no numbering, no writes.
// part: 'all' (the booking's supplier: stay, add-on, and Aerva's fee when
// Aerva is the supplier) or 'fee' (Aerva's own invoice for its service fee
// on a stay a GST-registered host supplied).
function buildInvoiceData(o, listing, guest, part = 'all') {
  const type = o.order_type === 'experience' ? 'experience' : 'stay';
  const st = stateOf({ address: listing && (listing.formatted_address || listing.experience_meeting_point_address), pincode: listing && listing.pincode, city: listing && listing.city });
  const pos = st ? { code: st[0], name: st[1] } : { code: HOME_STATE_CODE, name: 'Maharashtra' };
  // Who supplies it (_host-gst.js, recorded at payment): a GST-registered
  // host, in their own name, or AERVA STUDIO LLP under section 9(5).
  const byHost = part !== 'fee' && o.gst_supplier === 'host' && !!o.supplier_gstin;
  const hostSupplied = o.gst_supplier === 'host' && !!o.supplier_gstin;
  // Aerva supplying a stay in another state (_aerva-gstins.js): through its
  // GSTIN for that state. Its own service fee is always on the Maharashtra one.
  const aervaState = !hostSupplied && o.supplier_gstin && /^\d{2}/.test(String(o.supplier_gstin)) ? String(o.supplier_gstin).slice(0, 2) : HOME_STATE_CODE;
  const awayAerva = aervaState !== HOME_STATE_CODE;
  const supplierState = byHost ? String(o.supplier_gstin).slice(0, 2) : part === 'fee' ? HOME_STATE_CODE : aervaState;
  const intra = pos.code === supplierState;
  const nights = Number(o.nights) || 0;
  const fmtD = (v) => v ? new Date(String(v).slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';
  const where = [listing && listing.area, listing && listing.city].filter(Boolean).join(', ');
  const lines = [];
  const subtotal = money(o.subtotal), gst = money(o.gst);
  if (part !== 'fee' && (subtotal > 0 || gst > 0)) {
    const desc = type === 'experience'
      ? `${o.suite_name}${where ? ', ' + where : ''}, on ${fmtD(o.arrival)}, ${o.guests} guest${Number(o.guests) === 1 ? '' : 's'}`
      : `Stay at ${o.suite_name}${where ? ', ' + where : ''}: ${fmtD(o.arrival)} to ${fmtD(o.departure)}, ${nights} night${nights === 1 ? '' : 's'}, ${o.guests} guest${Number(o.guests) === 1 ? '' : 's'}`
        + (Number(o.discount_amount) > 0 ? ` (after a discount of ₹${money(o.discount_amount).toLocaleString('en-IN')})` : '');
    lines.push(Object.assign({ sac: SAC[type].code, sacName: SAC[type].name, description: desc, taxable: subtotal, tax: gst }, taxLine({ taxable: subtotal, tax: gst, intra })));
  }
  const fc = money(o.free_cancel_fee), fcg = money(o.free_cancel_gst);
  if (part !== 'fee' && fc > 0) lines.push(Object.assign({ sac: SAC.freeCancel.code, sacName: SAC.freeCancel.name, description: 'Free cancellation option for this stay', taxable: fc, tax: fcg }, taxLine({ taxable: fc, tax: fcg, intra })));
  // Aerva's service fee with its GST, on Aerva's own invoice.
  const feeRate = Number(o.fee_gst_rate) || 0;
  const feeParts = require('./_rates').splitFee(money(o.guest_service_fee), feeRate);
  const feeOnThis = feeRate > 0 && feeParts.base > 0 && !byHost && (part === 'fee' || (!hostSupplied && !awayAerva));
  if (feeOnThis) lines.push(Object.assign({ sac: SAC.serviceFee.code, sacName: SAC.serviceFee.name, description: `Aerva service fee for booking ${o.confirmation_code || '#' + o.id}`, taxable: feeParts.base, tax: feeParts.gst },
    taxLine({ taxable: feeParts.base, tax: feeParts.gst, intra: pos.code === HOME_STATE_CODE })));
  const sum = (k) => money(lines.reduce((a, l) => a + Number(l[k] || 0), 0));
  const totals = { taxable: sum('taxable'), cgst: sum('cgst'), sgst: sum('sgst'), igst: sum('igst'), tax: sum('tax') };
  totals.invoiceTotal = money(totals.taxable + totals.tax);
  const others = [];
  if (part !== 'fee' && Number(o.guest_service_fee) > 0 && !feeOnThis) others.push({ label: feeRate > 0 ? 'Aerva service fee with GST (on Aerva’s own invoice)' : 'Aerva service fee (not part of this tax invoice)', amount: money(o.guest_service_fee) });
  if (part !== 'fee' && Number(o.deposit_amount) > 0) others.push({ label: 'Refundable security deposit (held, not a supply)', amount: money(o.deposit_amount) });
  if (part !== 'fee' && Number(o.coupon_discount) > 0) others.push({ label: 'Paid with a host coupon', amount: -money(o.coupon_discount) });
  if (part !== 'fee' && Number(o.fee_credit_used) > 0) others.push({ label: 'Paid with Aerva credit', amount: -money(o.fee_credit_used) });
  const guestName = [o.guest_first_name, o.guest_last_name].filter(Boolean).join(' ').trim() || (guest && guest.name) || 'Guest';
  return {
    type, part,
    supplier: byHost
      ? { kind: 'host', name: o.supplier_legal_name, brand: null, gstin: String(o.supplier_gstin), pan: String(o.supplier_gstin).slice(2, 12), llpin: null, address: o.supplier_address,
          state: (STATES.find(x => x[0] === supplierState) || [])[1] || null, stateCode: supplierState, email: null }
      : { kind: 'aerva', name: LEGAL.name, brand: LEGAL.brand, gstin: supplierState !== HOME_STATE_CODE ? String(o.supplier_gstin) : require('./_legal').gstin(), pan: LEGAL.pan, llpin: LEGAL.llpin,
          address: supplierState !== HOME_STATE_CODE ? (o.supplier_address || LEGAL.officeShown) : LEGAL.officeShown, state: (STATES.find(x => x[0] === supplierState) || [])[1] || 'Maharashtra', stateCode: supplierState, email: LEGAL.email },
    platform: { name: LEGAL.name, brand: LEGAL.brand, gstin: require('./_legal').gstin(), email: LEGAL.email },
    recipient: { name: guestName, email: o.guest_email || (guest && guest.email) || '' },
    placeOfSupply: pos, placeGuessed: !st, intra,
    booking: { orderId: o.id, code: o.confirmation_code || null, suite: o.suite_name, arrival: String(o.arrival).slice(0, 10), departure: o.departure ? String(o.departure).slice(0, 10) : null, nights, guests: Number(o.guests) || null, paidAt: o.created_at, paymentId: o.razorpay_payment_id || null },
    lines, totals, inWords: inWords(totals.invoiceTotal),
    others, bookingTotal: part === 'fee' ? null : money(o.total) - money(o.coupon_discount) - money(o.fee_credit_used),
    reverseCharge: 'No',
    note: part === 'fee'
      ? (hostSupplied ? 'Aerva’s own service on this booking. The stay itself is invoiced separately by its supplier, a GST-registered host.'
                      : 'Aerva’s own service on this booking, from its Maharashtra registration. The stay itself is invoiced separately, from Aerva’s registration in the home’s state.')
      : byHost
      ? `Issued by Aerva Stays (AERVA STUDIO LLP, GSTIN ${require('./_legal').gstin()}) on behalf of the supplier named above, who is registered for GST and pays the tax on this supply. Aerva collected this payment as the electronic commerce operator and collects tax at source under section 52 of the CGST Act, 2017.`
      : 'Tax on this supply is paid by AERVA STUDIO LLP as the electronic commerce operator under section 9(5) of the CGST Act, 2017.' + (feeOnThis ? ' The service fee is Aerva’s own service.' : '')
  };
}

// Issues the invoice for a paid booking, or returns the one already issued.
// Returns null when the booking does not get one (not paid, before GST
// registration, or nothing taxable). Safe to call again and again.
// part 'fee': Aerva's own invoice for its service fee on a stay a
// GST-registered host supplied (feeInvoiceForOrder).
async function issueForOrder(sql, orderId, part = 'all') {
  const id = Number(orderId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const o = (await sql`SELECT * FROM orders WHERE id = ${id}`)[0];
  if (!o || !['paid', 'cancelled', 'refunded'].includes(o.status)) return null;
  const hostSupplied = o.gst_supplier === 'host' && !!o.supplier_gstin;
  const awayAerva = !hostSupplied && !!o.supplier_gstin && String(o.supplier_gstin).slice(0, 2) !== HOME_STATE_CODE;
  // Aerva's own invoice for its fee: when the stay's invoice is not Aerva's Maharashtra one.
  if (part === 'fee' && !((hostSupplied || awayAerva) && Number(o.fee_gst_rate) > 0 && Number(o.guest_service_fee) > 0)) return null;
  const supplierKind = part === 'fee' ? 'aerva_fee' : (hostSupplied ? 'host' : 'aerva');
  const existing = (await sql`SELECT * FROM tax_invoices WHERE order_id = ${id} AND COALESCE(supplier, 'aerva') = ${supplierKind} ORDER BY id LIMIT 1`)[0];
  if (existing) return existing;
  if (istDate(o.created_at) < GST_FROM) return null;
  const feeTaxable = !hostSupplied && !awayAerva && Number(o.fee_gst_rate) > 0 && Number(o.guest_service_fee) > 0;
  if (part !== 'fee' && !(Number(o.subtotal) > 0 || Number(o.gst) > 0 || Number(o.free_cancel_fee) > 0 || feeTaxable)) return null;
  const listing = o.listing_id ? (await sql`SELECT * FROM listings WHERE id = ${o.listing_id}`)[0] : null;
  const guest = o.guest_id ? (await sql`SELECT id, name, email FROM guests WHERE id = ${o.guest_id}`)[0] : null;
  const data = buildInvoiceData(o, listing, guest, part);
  if (!data.supplier.gstin || !data.lines.length) return null;
  const fy = fyOf(o.created_at), date = istDate(o.created_at);
  // Aerva's own series AS/26-27/00001 (Maharashtra); in another state's
  // registration AS<state code>/26-27/00001; a host's series
  // H<host id>/26-27/0001 (16 characters at most, as the rules allow).
  const byHost = data.supplier.kind === 'host';
  const series = byHost && listing && listing.host_id ? 'H' + Number(listing.host_id)
    : data.supplier.stateCode && data.supplier.stateCode !== HOME_STATE_CODE ? PREFIX + data.supplier.stateCode : PREFIX;
  const pad = byHost ? 4 : 5;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const row = (await sql`
        INSERT INTO tax_invoices (order_id, invoice_no, fy, seq, invoice_date, guest_id, data, supplier, series, supplier_gstin)
        SELECT ${id}, ${series} || '/' || ${fy} || '/' || LPAD((COALESCE(MAX(seq), 0) + 1)::text, ${pad}, '0'), ${fy}, COALESCE(MAX(seq), 0) + 1, ${date}, ${o.guest_id || null}, ${JSON.stringify(data)}::jsonb,
               ${supplierKind}, ${series}, ${data.supplier.gstin}
        FROM tax_invoices WHERE fy = ${fy} AND series = ${series}
        ON CONFLICT DO NOTHING
        RETURNING *`)[0];
      if (row) {
        try { await sql`INSERT INTO audit_log (actor_type, action, target_type, target_id, metadata) VALUES ('system', 'tax_invoice_issued', 'order', ${String(id)}, ${JSON.stringify({ invoiceNo: row.invoice_no, part })}::jsonb)`; } catch (e) {}
        return row;
      }
      const again = (await sql`SELECT * FROM tax_invoices WHERE order_id = ${id} AND COALESCE(supplier, 'aerva') = ${supplierKind} ORDER BY id LIMIT 1`)[0];
      if (again) return again;
      // The number was taken by another booking at the same moment: try again.
    } catch (err) {
      if (!/duplicate key|unique/i.test(String(err && err.message))) throw err;   // two at once took the same number: try again
    }
  }
  return null;
}
// Aerva's own invoice for its service fee when a host supplied the stay.
const feeInvoiceForOrder = (sql, orderId) => issueForOrder(sql, orderId, 'fee');

// What the guest's page receives.
function view(row) {
  if (!row) return null;
  const d = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
  return Object.assign({}, d, {
    invoiceNo: row.invoice_no, invoiceDate: String(row.invoice_date instanceof Date ? row.invoice_date.toISOString() : row.invoice_date).slice(0, 10),
    billTo: row.billing_name || row.billing_gstin ? { name: row.billing_name || null, gstin: row.billing_gstin || null, address: row.billing_address || null } : null,
    billingLocked: !!row.billing_set_at
  });
}

// For the guest: their invoice for a booking of theirs (issued on first
// view if confirmation did not issue it).
async function forGuest(sql, { guestId, orderId }) {
  const id = Number(orderId);
  if (!Number.isInteger(id) || id <= 0) return { error: 'This booking was not found.', status: 404 };
  const o = (await sql`SELECT id, guest_id, status, created_at FROM orders WHERE id = ${id}`)[0];
  if (!o || Number(o.guest_id) !== Number(guestId)) return { error: 'This booking was not found.', status: 404 };
  if (!['paid', 'cancelled', 'refunded'].includes(o.status)) return { error: 'The invoice is ready once the booking is paid.', status: 409 };
  if (istDate(o.created_at) < GST_FROM) return { error: 'This booking was paid before Aerva’s GST registration, so it has no tax invoice. Your booking confirmation email is your receipt.', status: 409 };
  const row = await issueForOrder(sql, id);
  if (!row) return { error: 'This booking has no taxable amount, so there is no tax invoice for it.', status: 409 };
  const fee = await feeInvoiceForOrder(sql, id).catch(() => null);
  return { invoice: view(row), feeInvoice: fee ? view(fee) : null };
}

// A guest may add a business to bill to (for input tax credit), once, in
// the month the invoice was issued (before it is reported to the GST
// portal). The business GSTIN must be valid.
async function setBilling(sql, { guestId, orderId, name, gstin, address }) {
  const id = Number(orderId);
  const row = Number.isInteger(id) && id > 0 ? (await sql`SELECT t.*, o.guest_id AS og FROM tax_invoices t JOIN orders o ON o.id = t.order_id WHERE t.order_id = ${id} ORDER BY (t.supplier = 'aerva_fee'), t.id LIMIT 1`)[0] : null;
  if (!row || Number(row.og) !== Number(guestId)) return { error: 'This invoice was not found.', status: 404 };
  if (row.billing_set_at) return { error: 'Business details have already been added to this invoice and cannot be changed. Please write to hello@aerva.in if they are wrong.', status: 409 };
  const issued = istDate(row.created_at).slice(0, 7), now = istDate(new Date()).slice(0, 7);
  if (issued !== now) return { error: 'Business details can be added only in the month the invoice was issued. Please write to hello@aerva.in.', status: 409 };
  const n = String(name || '').replace(/[<>]/g, '').trim().slice(0, 120);
  const g = String(gstin || '').trim().toUpperCase();
  const a = String(address || '').replace(/[<>]/g, '').trim().slice(0, 300);
  if (n.length < 2) return { error: 'Please enter the business name as registered for GST.', status: 400 };
  if (!gstinValid(g)) return { error: 'Please enter a valid 15-character GSTIN, like 27ABCDE1234F1Z5.', status: 400 };
  if (a.length < 10) return { error: 'Please enter the business address as registered for GST.', status: 400 };
  // Every invoice of the booking (the host's and Aerva's own) is billed to the business.
  const all = await sql`UPDATE tax_invoices SET billing_name = ${n}, billing_gstin = ${g}, billing_address = ${a}, billing_set_at = now()
                         WHERE order_id = ${id} AND billing_set_at IS NULL RETURNING *`;
  const upd = all.find(r => r.supplier !== 'aerva_fee') || all[0];
  if (!upd) return { error: 'Business details have already been added to this invoice.', status: 409 };
  const feeRow = all.find(r => r !== upd) || null;
  try { await sql`INSERT INTO audit_log (actor_type, actor_id, action, target_type, target_id, metadata) VALUES ('guest', ${String(guestId)}, 'tax_invoice_billing_added', 'order', ${String(id)}, ${JSON.stringify({ invoiceNo: upd.invoice_no, gstin: g })}::jsonb)`; } catch (e) {}
  return { invoice: view(upd), feeInvoice: feeRow ? view(feeRow) : null };
}

// For the CA: every invoice of a month, as CSV rows (GSTR-1 working).
async function monthCsv(sql, month) {
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return null;
  const rows = await sql`SELECT * FROM tax_invoices WHERE to_char(invoice_date, 'YYYY-MM') = ${month} ORDER BY (supplier = 'host'), series, fy, seq`;
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const out = [['Supplier', 'Supplier GSTIN', 'Invoice number', 'Invoice date', 'Booking', 'Guest', 'Bill to business', 'Business GSTIN', 'Place of supply', 'State code', 'SAC', 'Description', 'Taxable value', 'GST rate %', 'CGST', 'SGST', 'IGST', 'Invoice total']];
  for (const r of rows) {
    const d = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
    for (const l of d.lines || []) {
      out.push([(r.supplier || 'aerva') === 'host' ? 'Host (GST-registered; not in Aerva’s GSTR-1)' : `AERVA STUDIO LLP (${(STATES.find(x => x[0] === String(r.supplier_gstin || '').slice(0, 2)) || [])[1] || 'Maharashtra'} GSTR-1)`, r.supplier_gstin || (d.supplier && d.supplier.gstin), r.invoice_no, String(r.invoice_date instanceof Date ? r.invoice_date.toISOString() : r.invoice_date).slice(0, 10), d.booking && d.booking.code || r.order_id, d.recipient && d.recipient.name, r.billing_name, r.billing_gstin,
        d.placeOfSupply && d.placeOfSupply.name, d.placeOfSupply && d.placeOfSupply.code, l.sac, l.description, l.taxable, l.rate, l.cgst, l.sgst, l.igst, d.totals && d.totals.invoiceTotal]);
    }
  }
  return out.map(r => r.map(esc).join(',')).join('\n') + '\n';
}

module.exports = { feeInvoiceForOrder, issueForOrder, forGuest, setBilling, monthCsv, buildInvoiceData, stateOf, gstinValid, fyOf, inWords, GST_FROM };
