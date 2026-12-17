// /api/_aerva-gstins.js — Aerva's GSTIN in each state. Not an endpoint.
//
// Owner, 18 Dec 2026 (after "what about airbnb? how it takes" → "yes and
// build it"): like Airbnb Payments India, which holds an e-commerce operator
// registration in each state it operates in, Aerva pays the GST on a stay it
// supplies under section 9(5) (a host not registered for GST) in the home's
// own state, as CGST + SGST, through its GSTIN for that state.
//
//   - Maharashtra (27) is AERVA STUDIO LLP's own registration (_legal.js);
//     it never needs adding here.
//   - Admin → Accounts → Aerva's GSTINs adds the GSTIN for another state
//     once it is issued (same PAN, a valid check digit).
//   - Until Aerva has a GSTIN for a state, homes there whose host has no
//     GSTIN for that state cannot be booked (canBook): they are left out of
//     search and refused at checkout, and the host is shown why. A host
//     there who adds their own GSTIN supplies the stay and can be booked.
//   - Aerva's own service fee and commission stay on the Maharashtra GSTIN
//     (IGST outside Maharashtra), as before.

const { LEGAL, gstin: homeGstin } = require('./_legal');
const HOME = '27';
const TI = () => require('./_tax-invoice');
const stateName = (c) => require('./_host-gst').stateName(c);

let cache = { at: 0, rows: null };
async function rows(sql, { fresh = false } = {}) {
  if (!fresh && cache.rows && Date.now() - cache.at < 30000) return cache.rows;
  let r = [];
  try { r = await sql`SELECT id, state_code, gstin, address, added_at, added_by FROM aerva_gstins WHERE removed_at IS NULL ORDER BY state_code`; }
  catch (e) { r = []; }   // before the database update: Maharashtra only
  cache = { at: Date.now(), rows: r };
  return r;
}
const clear = () => { cache = { at: 0, rows: null }; };

// Every state Aerva is registered in: [{ stateCode, state, gstin, address, home }].
async function list(sql) {
  const out = [{ stateCode: HOME, state: 'Maharashtra', gstin: homeGstin() || null, address: LEGAL.officeShown, home: true }];
  for (const r of await rows(sql)) if (r.state_code !== HOME) out.push({ id: Number(r.id), stateCode: r.state_code, state: stateName(r.state_code), gstin: r.gstin, address: r.address, addedAt: r.added_at, home: false });
  return out;
}

// Aerva's GSTIN for a state, or null.
async function forState(sql, code) {
  const c = String(code || HOME);
  if (c === HOME) return homeGstin() ? { stateCode: HOME, gstin: homeGstin(), address: LEGAL.officeShown } : null;
  const r = (await rows(sql)).find(x => x.state_code === c);
  return r ? { stateCode: c, gstin: r.gstin, address: r.address } : null;
}

// The state a listing's home is in (its code), or null when it cannot be told.
function stateCodeOf(l) {
  const st = l ? TI().stateOf({ address: l.formatted_address || l.experience_meeting_point_address, pincode: l.pincode || l.gst_pincode, city: l.city }) : null;
  return st ? st[0] : null;
}

// May a stay at this listing be booked now? { ok, stateCode, reason }.
// Experiences are not section 9(5) supplies, so they are not held back.
async function canBook(sql, l) {
  if (!l || String(l.listing_type || 'stay') === 'experience') return { ok: true };
  const code = stateCodeOf(l);
  if (!code || code === HOME) return { ok: true, stateCode: code || HOME };
  if (await forState(sql, code)) return { ok: true, stateCode: code };
  // A host with their own GSTIN for that state supplies the stay.
  try {
    const reg = (await sql`SELECT 1 FROM host_gst_registrations WHERE host_id = ${l.host_id} AND state_code = ${code} AND removed_at IS NULL LIMIT 1`)[0];
    if (reg) return { ok: true, stateCode: code, hostSupplies: true };
  } catch (e) { /* before the database update */ }
  return { ok: false, stateCode: code, state: stateName(code) };
}

// For a list of listings at once (search): the ids that cannot be booked.
async function blockedIds(sql, listings) {
  const out = new Set();
  const regs = await rows(sql);
  const away = (listings || []).filter(l => l && String(l.listing_type || 'stay') !== 'experience').map(l => ({ l, code: stateCodeOf(l) }))
    .filter(x => x.code && x.code !== HOME && !regs.some(r => r.state_code === x.code));
  if (!away.length) return out;
  let hostRegs = [];
  try { hostRegs = await sql`SELECT host_id, state_code FROM host_gst_registrations WHERE removed_at IS NULL AND host_id = ANY(${[...new Set(away.map(x => Number(x.l.host_id)).filter(Boolean))]})`; } catch (e) { hostRegs = []; }
  away.forEach(x => { if (!hostRegs.some(h => Number(h.host_id) === Number(x.l.host_id) && h.state_code === x.code)) out.add(Number(x.l.id)); });
  return out;
}

const userError = (message, status = 400) => ({ error: message, status });
async function add(sql, { gstin, address, by }) {
  const g = String(gstin || '').trim().toUpperCase();
  const a = String(address || '').replace(/[<>]/g, '').trim().slice(0, 300);
  if (!TI().gstinValid(g)) return userError('Please enter a valid 15-character GSTIN.');
  if (g.slice(2, 12) !== String(LEGAL.pan || '').toUpperCase()) return userError(`This GSTIN is not under Aerva’s PAN (${LEGAL.pan}). Please check it.`);
  const code = g.slice(0, 2);
  if (!stateName(code)) return userError('The first two digits of this GSTIN are not an Indian state code.');
  if (code === HOME) return userError('Maharashtra is Aerva’s main registration and is already in use.');
  if (a.length < 10) return userError('Please enter the place of business shown on the registration certificate for that state.');
  if ((await rows(sql, { fresh: true })).some(r => r.state_code === code)) return userError(`Aerva already has a GSTIN for ${stateName(code)}. Remove it first to add a different one.`, 409);
  await sql`INSERT INTO aerva_gstins (state_code, gstin, address, added_by) VALUES (${code}, ${g}, ${a}, ${String(by || 'admin').slice(0, 120)})`;
  clear();
  return { gstins: await list(sql) };
}
async function remove(sql, { id, by }) {
  const n = Number(id);
  const r = Number.isInteger(n) && n > 0 ? (await sql`UPDATE aerva_gstins SET removed_at = now(), removed_by = ${String(by || 'admin').slice(0, 120)} WHERE id = ${n} AND removed_at IS NULL RETURNING id`)[0] : null;
  if (!r) return userError('This GSTIN was not found.', 404);
  clear();
  return { gstins: await list(sql) };
}

module.exports = { HOME, list, forState, stateCodeOf, canBook, blockedIds, add, remove, clear };
