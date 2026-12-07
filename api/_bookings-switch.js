// /api/_bookings-switch.js — Bookings on or off, for the whole site. Not an
// endpoint (leading underscore).
//
// Owner, 8 Dec 2026: "Instead of GST switch. I want Booking switch to be
// turned off for now" — until the LLP, its GSTIN and the LLP's Razorpay
// account are ready. While off, guests browse, search, see prices (quotes)
// and save homes, but no new booking can be paid for: create-order refuses
// it (this is the guarantee, not the page), and the site says so.
// Bookings already made, their changes and refunds are not affected.
//
// Stored in site_settings 'bookings_switch' { open, message, by, at }.
// Not set = open, so nothing changes until a super admin turns it off.

const KEY = 'bookings_switch';
const DEFAULT_MESSAGE = 'You can explore homes, check prices and save your favourites in the meantime.';

let cache = { at: 0, value: null };
async function get(sql, { fresh = false } = {}) {
  if (!fresh && cache.value && Date.now() - cache.at < 15000) return cache.value;
  let v = null;
  try { v = ((await sql`SELECT value FROM site_settings WHERE key = ${KEY}`)[0] || {}).value || null; } catch (e) { v = null; }
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { v = null; } }
  const out = { open: !(v && v.open === false), message: (v && String(v.message || '').trim()) || DEFAULT_MESSAGE, by: v && v.by || null, at: v && v.at || null };
  cache = { at: Date.now(), value: out };
  return out;
}
async function set(sql, { open, message, by }) {
  const value = { open: !!open, message: String(message || '').trim().slice(0, 300) || DEFAULT_MESSAGE, by: by || null, at: new Date().toISOString() };
  await sql`INSERT INTO site_settings (key, value, updated_at) VALUES (${KEY}, ${JSON.stringify(value)}::jsonb, now())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  cache = { at: 0, value: null };
  return get(sql, { fresh: true });
}
module.exports = { get, set, DEFAULT_MESSAGE };
