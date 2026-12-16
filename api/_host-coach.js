// /api/_host-coach.js — Arya's plan when bookings are not coming. Not an endpoint.
//
// Owner, 16 Dec 2026: "host can be given more hand on to understand what they
// should do more in case bookings are not coming if in their control." Design
// Option A: Arya's action list, biggest gain first.
//
// Only things the host controls: price, open dates, photos, description,
// amenities, replies, special offers and the free cancellation add-on. Each
// action comes with the host's own figure and, where it helps, an anonymous
// comparison with similar homes on Aerva (_price-check.js rules: at least 5
// similar homes, medians only, nobody named).

const DAY = 864e5;
async function safe(q, fallback) { try { return await q; } catch (e) { return fallback; } }
const arr = (v) => { try { const x = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(x) ? x : []; } catch (e) { return []; } };
const inr = (n) => '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN');
const median = (xs) => { const a = xs.filter(Number.isFinite).sort((x, y) => x - y); if (!a.length) return null; const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
const IMPACT = { high: 3, medium: 2, quick: 1 };

async function plan(sql, { hostId, listingId, manageLink = '' }) {
  const l = (await safe(sql`SELECT * FROM listings WHERE id = ${listingId} AND host_id = ${hostId}`, []))[0];
  if (!l) return { error: 'Listing not found.', status: 404 };
  const PC = require('./_price-check');
  const report = await PC.hostReport(sql, { hostId, listingId });
  const actions = [];
  const add = (impact, key, title, why, button) => actions.push({ impact, key, title, why, button: button || null });

  const bookings30 = Number(((await safe(sql`SELECT count(*)::int AS n FROM orders WHERE listing_id = ${listingId} AND status = 'paid' AND created_at > now() - interval '30 days'`, [{}]))[0] || {}).n) || 0;
  const views30 = Number(((await safe(sql`SELECT count(*)::int AS n FROM site_events WHERE kind = 'view' AND listing_id = ${listingId} AND at > now() - interval '30 days'`, [{}]))[0] || {}).n) || 0;
  const checkouts30 = Number(((await safe(sql`SELECT count(*)::int AS n FROM site_events WHERE kind = 'checkout' AND listing_id = ${listingId} AND at > now() - interval '30 days'`, [{}]))[0] || {}).n) || 0;

  // 1. Price, against similar homes nearby.
  if (report.enough && report.typical && Number(l.nightly_rate) > report.typical * 1.1) {
    const over = Math.round((Number(l.nightly_rate) - report.typical) / report.typical * 100);
    const fits = report.demand && report.demand.enough && report.demand.yourPriceFits != null ? ` Your price fits ${report.demand.yourPriceFits}% of the budgets guests searched ${report.city} with.` : '';
    add('high', 'price', `Bring your nightly price nearer ${inr(report.suggestion ? report.suggestion.price : report.typical)}`,
      `You are ${over}% above similar homes nearby (typical ${inr(report.typical)} a night).${fits}`, { label: 'Change price', href: manageLink });
  }
  // 2. Open dates.
  const blocked = await safe(sql`SELECT start_date, end_date FROM listing_blocked_dates WHERE listing_id = ${listingId} AND end_date > now()::date AND start_date < (now() + interval '30 days')::date`, []);
  let blockedNights = 0;
  const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z').getTime();
  blocked.forEach(b => {
    const a = Math.max(today, new Date(String(b.start_date instanceof Date ? b.start_date.toISOString() : b.start_date).slice(0, 10) + 'T00:00:00Z').getTime());
    const e = Math.min(today + 30 * DAY, new Date(String(b.end_date instanceof Date ? b.end_date.toISOString() : b.end_date).slice(0, 10) + 'T00:00:00Z').getTime());
    if (e > a) blockedNights += Math.round((e - a) / DAY);
  });
  if (blockedNights >= 7) add('high', 'dates', 'Open more dates', `${blockedNights} of the next 30 nights are blocked, so guests searching for those dates cannot find your home.`, { label: 'Open dates', href: manageLink });
  // 3. Photos.
  const photos = [l.cover_photo_url, ...arr(l.exterior_photo_urls), ...arr(l.interior_photo_urls)].filter(Boolean);
  const nPhotos = new Set(photos).size;
  if (nPhotos < 10) add(nPhotos < 5 ? 'high' : 'medium', 'photos', `Add ${10 - nPhotos} more photos, in daylight`, `You have ${nPhotos}. Show the living room, every bedroom, the bathroom, the kitchen and the view: photos are what guests look at first.`, { label: 'Add photos', href: manageLink ? manageLink + '#photos' : '' });
  // 4. Description.
  const desc = String(l.description || '').trim();
  if (desc.length < 300) add('medium', 'description', 'Write a fuller description', `Yours is ${desc.length} characters. Say what makes the home special, who it suits, what is nearby and the house rules, in clear sentences.`, { label: 'Edit description', href: manageLink });
  // 5. Amenities, against similar homes.
  if (report.enough) {
    const sim = await safe(sql`SELECT amenities FROM listings WHERE status = 'approved' AND id <> ${listingId} AND lower(split_part(COALESCE(city, ''), ',', 1)) = ${String(l.city || '').split(',')[0].trim().toLowerCase()}`, []);
    const typicalAmen = median(sim.map(r => arr(r.amenities).length));
    const mine = arr(l.amenities).length;
    if (typicalAmen != null && mine < typicalAmen) add('medium', 'amenities', 'List every amenity you offer', `You list ${mine}; similar homes nearby list ${Math.round(typicalAmen)}. Guests filter by WiFi, parking, kitchen and air conditioning.`, { label: 'Add amenities', href: manageLink });
  }
  // 6. Replies to enquiries.
  const waiting = await safe(sql`
    SELECT c.id FROM conversations c
    WHERE c.listing_id = ${listingId} AND c.order_id IS NULL
      AND (SELECT m.sender_type FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) = 'guest'
      AND (SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = c.id) > now() - interval '14 days'`, []);
  if (waiting.length) add('high', 'replies', `Reply to ${waiting.length} waiting ${waiting.length === 1 ? 'enquiry' : 'enquiries'}`, 'Guests who hear back within an hour book far more often. You can send a special offer in the same chat.', { label: 'Open Messages', href: 'index.html?view=messages' });
  const recentEnq = await safe(sql`SELECT count(*)::int AS n FROM conversations c WHERE c.listing_id = ${listingId} AND c.order_id IS NULL AND c.created_at > now() - interval '14 days'`, [{ n: 0 }]);
  const enq = Number((recentEnq[0] || {}).n) || 0;
  if (enq && !waiting.length) add('quick', 'offers', `Send a special offer to ${enq === 1 ? 'the guest who asked' : `the ${enq} guests who asked`} in the last two weeks`, 'Up to 20% off for their dates, from Messages. They have 24 hours to book it.', { label: 'Open Messages', href: 'index.html?view=messages' });
  // 7. Free cancellation add-on.
  if (l.free_cancel_offered !== true && l.property_type !== 'Resort') add('quick', 'free_cancel', 'Offer free cancellation', 'Guests booking weeks ahead prefer homes they can cancel. You set the add-on price, so you are paid for the flexibility.', { label: 'Set it up', href: manageLink });
  // 8. Seen but not opened / opened but not booked.
  if (views30 >= 20 && bookings30 === 0 && !actions.some(a => a.key === 'price')) add('medium', 'conversion', 'Guests open your home but do not book', `${views30} visits and ${checkouts30} started bookings in 30 days, with none finished. Check the price for your busiest dates, the photos and the house rules.`, null);

  actions.sort((a, b) => IMPACT[b.impact] - IMPACT[a.impact]);
  const headline = bookings30 === 0
    ? `${l.property_name} had no bookings in the last 30 days. ${actions.length ? 'Here is what you can change, starting with what helps most.' : 'Everything in your control looks good: keep your calendar open and reply quickly.'}`
    : `${l.property_name} had ${bookings30} ${bookings30 === 1 ? 'booking' : 'bookings'} in the last 30 days. ${actions.length ? 'A few changes could bring more.' : 'Everything in your control looks good.'}`;
  return { listingId, name: l.property_name, bookings30, views30, checkouts30, headline, actions: actions.slice(0, 8) };
}

module.exports = { plan };
