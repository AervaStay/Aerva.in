// /api/_host-gst.js — GST-registered hosts supply their own stays. Not an endpoint.
//
// Owner, 18 Dec 2026: "keep same as MMT. If host has GST, he becomes
// supplier else aerva". Airbnb India does the same: "For bookings accepted
// after you add your GSTIN, we will send the GST to you for your remittance
// to the tax authorities", and the platform deposits TCS against that GSTIN.
//
//   Host with a GSTIN for the home's state  → the host is the supplier:
//     the GST charged to the guest is passed to the host in the payout,
//     Aerva keeps back TCS (TCS_RATE % of the taxable value kept) for its
//     monthly TCS return, and the guest's tax invoice is issued by Aerva on
//     the host's behalf, in the host's name and GSTIN, in the host's series.
//   Otherwise → AERVA STUDIO LLP is the supplier under section 9(5) and pays
//     the GST itself (as before).
//
// Prospective only: each booking records its supplier at payment
// (orders.gst_supplier); adding or removing a GSTIN never changes a booking
// already paid. Migration: 2026-12-18-01-host-gst-supplier.sql.
//
// TO CONFIRM WITH AERVA'S CA: a host registered voluntarily (below the
// turnover threshold) is treated as the supplier too, as MMT and Airbnb do;
// Aerva's own GST registration must allow it to collect TCS (GSTR-8).

const TCS_RATE = Number(process.env.AERVA_TCS_RATE || 0.5);   // per cent of the net taxable value (s.52)
const { gstinValid, stateOf } = require('./_tax-invoice');

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const clean = (v, max) => String(v == null ? '' : v).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

async function list(sql, hostId) {
  try {
    return (await sql`SELECT id, gstin, legal_name, address, state_code, added_at FROM host_gst_registrations
                      WHERE host_id = ${hostId} AND removed_at IS NULL ORDER BY added_at`).map(r => ({
      id: Number(r.id), gstin: r.gstin, legalName: r.legal_name, address: r.address, stateCode: r.state_code,
      state: stateName(r.state_code), addedAt: r.added_at
    }));
  } catch (e) { return []; }   // before the database update
}

function stateName(code) {
  const NAMES = { '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan',
    '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam',
    '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat', '26': 'Dadra and Nagar Haveli and Daman and Diu',
    '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry', '35': 'Andaman and Nicobar Islands',
    '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh' };
  return NAMES[String(code)] || null;
}

// Adds a GSTIN. The PAN inside it must be the host's own PAN (as on the
// payout details), one GSTIN per state, and a GSTIN can belong to one host.
async function add(sql, { hostId, gstin, legalName, address, hostPan }) {
  const g = String(gstin || '').replace(/\s+/g, '').toUpperCase();
  const name = clean(legalName, 150), addr = clean(address, 300);
  if (!gstinValid(g)) return { error: 'Please enter a valid 15-character GSTIN, like 27ABCDE1234F1Z5.', status: 400 };
  if (!hostPan) return { error: 'Please add your PAN in the payout details first. Your GSTIN must carry the same PAN.', status: 400 };
  if (g.slice(2, 12) !== String(hostPan).toUpperCase()) return { error: 'This GSTIN is registered under a different PAN from the one in your payout details. Please check it.', status: 400 };
  const code = g.slice(0, 2);
  if (!stateName(code)) return { error: 'The first two digits of this GSTIN are not an Indian state code. Please check it.', status: 400 };
  if (name.length < 2) return { error: 'Please enter the legal name exactly as on your GST registration certificate.', status: 400 };
  if (addr.length < 10) return { error: 'Please enter the principal place of business as on your GST registration certificate.', status: 400 };
  const taken = (await sql`SELECT host_id FROM host_gst_registrations WHERE gstin = ${g} AND removed_at IS NULL`)[0];
  if (taken && Number(taken.host_id) !== Number(hostId)) return { error: 'This GSTIN is already in use on another account. Please write to hello@aerva.in.', status: 409 };
  if (taken) return { error: 'This GSTIN is already added.', status: 409 };
  const same = (await sql`SELECT gstin FROM host_gst_registrations WHERE host_id = ${hostId} AND state_code = ${code} AND removed_at IS NULL`)[0];
  if (same) return { error: `You already have a GSTIN for ${stateName(code)} (${same.gstin}). Remove it first to add a different one.`, status: 409 };
  await sql`INSERT INTO host_gst_registrations (host_id, gstin, legal_name, address, state_code) VALUES (${hostId}, ${g}, ${name}, ${addr}, ${code})`;
  try { await sql`INSERT INTO audit_log (actor_type, actor_id, action, target_type, target_id, metadata) VALUES ('host', ${String(hostId)}, 'host_gstin_added', 'host', ${String(hostId)}, ${JSON.stringify({ gstin: g, state: code })}::jsonb)`; } catch (e) {}
  return { registrations: await list(sql, hostId) };
}

async function remove(sql, { hostId, id }) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return { error: 'This GSTIN was not found.', status: 404 };
  const row = (await sql`UPDATE host_gst_registrations SET removed_at = now() WHERE id = ${n} AND host_id = ${hostId} AND removed_at IS NULL RETURNING gstin, state_code`)[0];
  if (!row) return { error: 'This GSTIN was not found.', status: 404 };
  try { await sql`INSERT INTO audit_log (actor_type, actor_id, action, target_type, target_id, metadata) VALUES ('host', ${String(hostId)}, 'host_gstin_removed', 'host', ${String(hostId)}, ${JSON.stringify({ gstin: row.gstin, state: row.state_code })}::jsonb)`; } catch (e) {}
  return { registrations: await list(sql, hostId) };
}

// Who supplies a booking of this listing, now: the host when they have a
// GSTIN for the home's state, else Aerva.
async function supplierFor(sql, listingId) {
  try {
    const l = (await sql`SELECT id, host_id, pincode, city, formatted_address, experience_meeting_point_address FROM listings WHERE id = ${Number(listingId) || 0}`)[0];
    if (!l || !l.host_id) return { supplier: 'aerva' };
    const st = stateOf({ address: l.formatted_address || l.experience_meeting_point_address, pincode: l.pincode, city: l.city });
    if (!st) return { supplier: 'aerva' };
    const reg = (await sql`SELECT gstin, legal_name, address FROM host_gst_registrations WHERE host_id = ${l.host_id} AND state_code = ${st[0]} AND removed_at IS NULL`)[0];
    return reg ? { supplier: 'host', gstin: reg.gstin, legalName: reg.legal_name, address: reg.address, stateCode: st[0] } : { supplier: 'aerva' };
  } catch (e) { return { supplier: 'aerva' }; }   // before the database update
}

// Records the supplier on a booking just paid.
async function stampOrder(sql, orderId) {
  try {
    const o = (await sql`SELECT id, listing_id, gst, COALESCE((to_jsonb(orders)->>'free_cancel_gst')::numeric, 0) AS fcg FROM orders WHERE id = ${orderId}`)[0];
    if (!o) return null;
    const s = await supplierFor(sql, o.listing_id);
    if (s.supplier !== 'host') {
      // Aerva supplies it (section 9(5)): through its GSTIN for the home's
      // state (_aerva-gstins.js) — CGST + SGST paid in that state.
      const AG = require('./_aerva-gstins');
      const l = (await sql`SELECT pincode, city, formatted_address, experience_meeting_point_address FROM listings WHERE id = ${o.listing_id}`)[0];
      const reg = await AG.forState(sql, (l && AG.stateCodeOf(l)) || AG.HOME);
      await sql`UPDATE orders SET gst_supplier = 'aerva', supplier_gstin = ${reg ? reg.gstin : null}, supplier_address = ${reg ? reg.address : null}
                WHERE id = ${orderId} AND gst_supplier IS NULL`;
      return Object.assign({}, s, { gstin: reg ? reg.gstin : null });
    }
    await sql`UPDATE orders SET gst_supplier = 'host', supplier_gstin = ${s.gstin}, supplier_legal_name = ${s.legalName}, supplier_address = ${s.address},
                                gst_to_host = ${r2(Number(o.gst) + Number(o.fcg))}
              WHERE id = ${orderId} AND gst_supplier IS NULL`;
    return s;
  } catch (e) { console.error('GST supplier not recorded for booking', orderId, e.message); return null; }
}

// A booking moved to another home (transfer, check-in promise): who
// supplies it is decided again for the home it is now at.
async function restampOrders(sql, ids) {
  for (const id of (ids || []).map(Number).filter(Boolean)) {
    try {
      await sql`UPDATE orders SET gst_supplier = NULL, supplier_gstin = NULL, supplier_legal_name = NULL, supplier_address = NULL, gst_to_host = 0 WHERE id = ${id} AND status = 'paid'`;
      await stampOrder(sql, id);
    } catch (e) { console.error('GST supplier not re-recorded for booking', id, e.message); }
  }
}

// The GST to pass and the TCS to keep back for a host payout. keptBase is
// the taxable value the host keeps (commission + host's part, i.e. the stay
// less anything refunded); share is the part of the booking this payout is
// for (1, or one night while the rest is held).
// The GST is read from the booking as it is now (a change of nights updates
// it), not from gst_to_host, which is only the figure at payment.
function gstAndTcs(o, { keptBase, share = 1 }) {
  if (!o || o.gst_supplier !== 'host') return { gstPassed: 0, tcs: 0 };
  const fcRefunded = o.free_cancel_refunded === true || o.free_cancel_refunded === 'true';
  const fullBase = Number(o.subtotal || 0) + (fcRefunded ? 0 : Number(o.free_cancel_fee || 0));
  const fullGst = Number(o.gst || 0) + (fcRefunded ? 0 : Number(o.free_cancel_gst || 0));
  const ratio = fullBase > 0 ? Math.max(0, Math.min(1, Number(keptBase) / fullBase)) : 0;
  return {
    gstPassed: r2(fullGst * ratio * share),
    tcs: r2(Number(keptBase) * share * TCS_RATE / 100)
  };
}

// For the CA: TCS of a month, per host GSTIN (GSTR-8 working), from the
// host-supplied invoices issued that month.
async function tcsCsv(sql, month) {
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return null;
  const rows = await sql`
    SELECT t.supplier_gstin AS gstin, min(o.supplier_legal_name) AS name, count(*) AS invoices,
           sum((t.data->'totals'->>'taxable')::numeric) AS taxable
    FROM tax_invoices t JOIN orders o ON o.id = t.order_id
    WHERE t.supplier = 'host' AND to_char(t.invoice_date, 'YYYY-MM') = ${month}
    GROUP BY t.supplier_gstin ORDER BY 1`;
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const out = [['Host GSTIN', 'Legal name', 'Invoices', 'Taxable value (gross)', `TCS @ ${TCS_RATE}%`, 'Note']];
  for (const r of rows) out.push([r.gstin, r.name, r.invoices, r2(r.taxable), r2(Number(r.taxable) * TCS_RATE / 100), 'Before cancellations; adjust for supplies returned in the month']);
  return out.map(r => r.map(esc).join(',')).join('\n') + '\n';
}

module.exports = { TCS_RATE, list, add, remove, supplierFor, stampOrder, restampOrders, gstAndTcs, tcsCsv, stateName };
