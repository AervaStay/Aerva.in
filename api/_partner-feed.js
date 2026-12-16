// /api/_partner-feed.js — Aerva's homes, prices and free dates for partners. Not an endpoint.
//
// Owner, 16 Dec 2026: "how can I incorporate with CRED and other apps to give
// them discount coupons … marketed to every Indian", and "trip scanner and
// others to show Aerva when they book a flight or train". Travel apps,
// payment apps and Google need one thing from Aerva: a live list of homes
// with prices and free dates, and a link that brings the guest back to Aerva
// to book (the booking and the payment always happen on Aerva).
//
// GET /api/get-listings?partnerFeed=1&key=<partner key>[&days=180][&format=csv]
//
// Partners and their keys are set in Vercel → Environment Variables:
//   PARTNER_FEED_KEYS   = cred:longRandomKey1,ixigo:longRandomKey2
//   PARTNER_COUPONS     = cred:CRED10,ixigo:IXIGO5        (optional)
// The coupon itself is created in Admin → Coupons as usual; here it is only
// put into the partner's links so the guest lands with it filled in.
//
// WHAT IS SHARED (only what any guest already sees on aerva.in):
//   name, type, city and area, the map position rounded to about 1 km, size,
//   guests, the nightly price, rating, amenities, up to 6 photos, a short
//   description, refund policy, check-in/out times, and which dates are taken
//   (no reason, no guest, no host). Never the host's name or contact, the
//   exact address, or anything about bookings.

const crypto = require('crypto');
const DAY = 864e5;
const SITE = 'https://aerva.in';

function partners() {
  const out = {};
  String(process.env.PARTNER_FEED_KEYS || '').split(',').map(x => x.trim()).filter(Boolean).forEach(pair => {
    const i = pair.indexOf(':');
    if (i > 0) out[pair.slice(0, i).trim().toLowerCase()] = pair.slice(i + 1).trim();
  });
  return out;
}
function coupons() {
  const out = {};
  String(process.env.PARTNER_COUPONS || '').split(',').map(x => x.trim()).filter(Boolean).forEach(pair => {
    const i = pair.indexOf(':');
    if (i > 0) out[pair.slice(0, i).trim().toLowerCase()] = pair.slice(i + 1).trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  });
  return out;
}
// Which partner a key belongs to (compared in constant time), or null.
function partnerFor(key) {
  const k = String(key || '');
  if (k.length < 16) return null;
  for (const [name, secret] of Object.entries(partners())) {
    if (secret.length < 16) continue;
    const a = Buffer.from(k), b = Buffer.from(secret);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return name;
  }
  return null;
}

const day = (v) => { const d = v instanceof Date ? v : new Date(String(v || '').slice(0, 10) + 'T00:00:00Z'); return isNaN(d) ? null : d.toISOString().slice(0, 10); };
const arr = (v) => { try { const x = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(x) ? x : []; } catch (e) { return []; } };
const plain = (t, n) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : s; };

function linkFor(id, partner, coupon) {
  const q = new URLSearchParams({ listing: String(id), ref: partner, utm_source: partner, utm_medium: 'partner', utm_campaign: 'aerva-feed' });
  if (coupon) q.set('coupon', coupon);
  return `${SITE}/index.html?${q.toString()}`;
}

async function buildFeed(sql, { partner, days = 180 }) {
  days = Math.max(7, Math.min(365, Math.round(Number(days) || 180)));
  const coupon = coupons()[partner] || null;
  const homes = await sql`
    SELECT id, property_name, property_type, city, area, latitude, longitude, bedrooms, bathrooms, max_guests, nightly_rate,
           description, amenities, cover_photo_url, exterior_photo_urls, interior_photo_urls, rating, review_count,
           cancellation_policy, check_in_time, check_out_time, security_deposit, pincode
    FROM listings
    WHERE status = 'approved' AND COALESCE(listing_type, 'stay') = 'stay' AND COALESCE(nightly_rate, 0) > 0
    ORDER BY id`;
  const ids = homes.map(h => h.id);
  const until = new Date(Date.now() + days * DAY).toISOString().slice(0, 10);
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  let taken = [];
  try {
    taken = await sql`SELECT listing_id, arrival AS a, departure AS d FROM orders WHERE listing_id = ANY(${ids}) AND status = 'paid' AND departure > ${today} AND arrival < ${until}`;
  } catch (e) { taken = []; }
  let blocks = [];
  try { blocks = await sql`SELECT listing_id, start_date AS a, end_date AS d FROM listing_blocked_dates WHERE listing_id = ANY(${ids}) AND room_id IS NULL AND end_date > ${today} AND start_date < ${until}`; }
  catch (e) { try { blocks = await sql`SELECT listing_id, start_date AS a, end_date AS d FROM listing_blocked_dates WHERE listing_id = ANY(${ids}) AND end_date > ${today} AND start_date < ${until}`; } catch (e2) { blocks = []; } }
  const byHome = {};
  [...taken, ...blocks].forEach(r => {
    const a = day(r.a), d = day(r.d);
    if (a && d && d > a) (byHome[r.listing_id] = byHome[r.listing_id] || []).push({ from: a < today ? today : a, to: d > until ? until : d });
  });
  // Joined into the fewest ranges: [from, to) = nights not bookable.
  const merge = (xs) => xs.sort((x, y) => x.from.localeCompare(y.from)).reduce((out, r) => {
    const last = out[out.length - 1];
    if (last && r.from <= last.to) { if (r.to > last.to) last.to = r.to; } else out.push({ from: r.from, to: r.to });
    return out;
  }, []);
  const items = homes.map(h => {
    const photos = [h.cover_photo_url, ...arr(h.exterior_photo_urls), ...arr(h.interior_photo_urls)].filter(u => typeof u === 'string' && /^https:\/\//.test(u));
    return {
      id: h.id,
      name: h.property_name,
      type: h.property_type || 'Home',
      city: String(h.city || '').split(',')[0].trim(),
      area: String(h.area || '').trim() || null,
      approxLocation: Number(h.latitude) && Number(h.longitude) ? { lat: Math.round(Number(h.latitude) * 100) / 100, lng: Math.round(Number(h.longitude) * 100) / 100 } : null,
      bedrooms: Number(h.bedrooms) || null,
      bathrooms: Number(h.bathrooms) || null,
      maxGuests: parseInt(String(h.max_guests || ''), 10) || null,
      price: { currency: 'INR', nightlyFrom: Math.round(Number(h.nightly_rate)), note: 'Per night before GST and Aerva’s guest service fee; the exact total is shown on Aerva before payment.' },
      securityDeposit: Number(h.security_deposit) > 0 ? Math.round(Number(h.security_deposit)) : 0,
      rating: Number(h.review_count) > 0 && Number(h.rating) > 0 ? { score: Math.round(Number(h.rating) * 100) / 100, reviews: Number(h.review_count) } : null,
      amenities: arr(h.amenities).map(a => typeof a === 'string' ? a : (a && (a.name || a.label)) || '').filter(Boolean).slice(0, 30),
      photos: [...new Set(photos)].slice(0, 6),
      description: plain(h.description, 300),
      refundPolicy: String(h.cancellation_policy || 'flexible').toLowerCase(),
      checkIn: h.check_in_time || null,
      checkOut: h.check_out_time || null,
      unavailable: merge(byHome[h.id] || []),
      bookUrl: linkFor(h.id, partner, coupon)
    };
  });
  return { partner, generatedAt: new Date().toISOString(), currency: 'INR', days, coupon: coupon || null, count: items.length, homes: items,
    terms: 'Bookings and payments are made on aerva.in. Show prices as "from" prices; availability can change at any time.' };
}

function toCsv(feed) {
  const q = (v) => { const t = v == null ? '' : String(v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const head = ['id', 'name', 'type', 'city', 'area', 'lat', 'lng', 'bedrooms', 'max_guests', 'nightly_from_inr', 'rating', 'reviews', 'photo', 'refund_policy', 'unavailable_ranges', 'book_url'];
  const rows = feed.homes.map(h => [h.id, h.name, h.type, h.city, h.area, h.approxLocation && h.approxLocation.lat, h.approxLocation && h.approxLocation.lng, h.bedrooms, h.maxGuests,
    h.price.nightlyFrom, h.rating && h.rating.score, h.rating && h.rating.reviews, h.photos[0] || '', h.refundPolicy, h.unavailable.map(u => u.from + '..' + u.to).join(' '), h.bookUrl].map(q).join(','));
  return '﻿' + [head.join(','), ...rows].join('\r\n');
}

module.exports = { partnerFor, partners, coupons, buildFeed, toCsv, linkFor };
