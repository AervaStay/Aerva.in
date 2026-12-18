// Arya follows up on what a host changed (owner, 25 Nov 2026: "Wherever
// Arya is suggesting to host to make updates to price, discount, updating
// missing details - add the analysis after 1 month and start giving inputs
// to the user. For now, I want to test it").
//
// Not an endpoint. The 5-minute job (get-listings.js JOBS 'arya_review'):
//   1. notices changes — each live listing's price, offers, photos and
//      details are compared with what was seen last time; a difference is
//      written down as a change (whatever page it was made on);
//   2. reviews them — once the review window has passed, bookings MADE in
//      the window after the change are compared with the same length of
//      time before it: bookings, nights and what the host earns.
// The window is Admin's (site_settings 'arya_review_minutes'). While the
// owner tests it is short; 43200 minutes is one month. Each change keeps
// the window it was noted with, so switching later never muddles one.
const DEFAULT_WINDOW_MINUTES = 10;            // testing (owner, 25 Nov 2026); one month = 43200
const MONTH = 43200;

async function windowMinutes(sql) {
  try {
    const r = (await sql`SELECT value FROM site_settings WHERE key = 'arya_review_minutes'`)[0];
    const v = r ? Number(typeof r.value === 'object' && r.value !== null ? r.value.minutes : r.value) : NaN;
    return Number.isFinite(v) && v >= 1 ? Math.round(v) : DEFAULT_WINDOW_MINUTES;
  } catch (e) { return DEFAULT_WINDOW_MINUTES; }
}
async function setWindowMinutes(sql, minutes) {
  const m = Math.max(1, Math.min(525600, Math.round(Number(minutes) || 0)));
  await sql`INSERT INTO site_settings (key, value, updated_at) VALUES ('arya_review_minutes', ${JSON.stringify({ minutes: m })}, now())
            ON CONFLICT (key) DO UPDATE SET value = ${JSON.stringify({ minutes: m })}, updated_at = now()`;
  return m;
}

const filled = (v) => String(v == null ? '' : v).trim().length > 0;
function stateOf(l, promos) {
  const photos = (Array.isArray(l.exterior_photo_urls) ? l.exterior_photo_urls.length : 0) + (Array.isArray(l.interior_photo_urls) ? l.interior_photo_urls.length : 0);
  const details = ['wifi_name', 'access_code', 'check_in_time', 'check_out_time', 'guest_guidance'].filter(k => filled(l[k]));
  return {
    price: Number(l.nightly_rate) || 0,
    discount: l.discount_type && Number(l.discount_value) > 0 ? `${l.discount_type}:${Number(l.discount_value)}` : '',
    offers: promos.filter(p => p.is_active !== false).map(p => `${p.name}|${p.discount_type}:${Number(p.discount_value)}|${String(p.start_date).slice(0, 10)}`).sort(),
    offerNames: Object.fromEntries(promos.map(p => [`${p.name}|${p.discount_type}:${Number(p.discount_value)}|${String(p.start_date).slice(0, 10)}`,
      `${p.name} (${p.discount_type === 'flat' ? '₹' + Number(p.discount_value) : Number(p.discount_value) + '%'} off)`])),
    cover: filled(l.cover_photo_url), photos,
    description: String(l.description || '').trim().length,
    details
  };
}
const inr = (n) => '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN');
// What changed, in the host's words.
function diff(a, b) {
  const kinds = [], bits = [];
  if (a.price !== b.price && b.price) { kinds.push('price'); bits.push(`changed the price from ${inr(a.price)} to ${inr(b.price)}`); }
  if (a.discount !== b.discount) { kinds.push('discount'); bits.push(b.discount ? 'changed the stay discount' : 'removed the stay discount'); }
  const added = b.offers.filter(o => !a.offers.includes(o)), gone = a.offers.filter(o => !b.offers.includes(o));
  if (added.length) { kinds.push('offer'); bits.push('added ' + added.map(o => b.offerNames[o] || 'an offer').join(', ')); }
  if (gone.length && !added.length) { kinds.push('offer'); bits.push(`ended ${gone.length} offer${gone.length === 1 ? '' : 's'}`); }
  if (!a.cover && b.cover) { kinds.push('photos'); bits.push('chose a cover photo'); }
  else if (a.cover && b.cover === false) { /* cover removed: not a suggestion of ours */ }
  if (b.photos > a.photos) { kinds.push('photos'); bits.push(`added photos (${a.photos} → ${b.photos})`); }
  const newDetails = b.details.filter(d => !a.details.includes(d));
  if (newDetails.length || b.description > a.description + 40) { kinds.push('details'); bits.push('filled in missing details'); }
  return { kinds: [...new Set(kinds)], summary: bits.join('; ') };
}

async function bookingsBetween(sql, listingId, from, to) {
  const r = (await sql`SELECT count(*)::int AS n, COALESCE(sum(nights), 0)::int AS nights, COALESCE(sum(payout_amount - round(commission_amount * COALESCE((to_jsonb(orders)->>'commission_gst_rate')::numeric, 0) / 100, 2)), 0)::numeric AS pay
                       FROM orders WHERE listing_id = ${listingId} AND status IN ('paid', 'completed')
                         AND created_at >= ${from} AND created_at < ${to}`)[0] || {};
  return { bookings: Number(r.n) || 0, nights: Number(r.nights) || 0, earnings: Math.round(Number(r.pay) || 0) };
}

async function run(sql, { deadlineMs = 4000 } = {}) {
  const started = Date.now();
  const out = { noticed: 0, reviewed: 0 };
  let win;
  try { await sql`SELECT 1 FROM arya_changes LIMIT 0`; } catch (e) { return { ...out, notReady: true }; }
  win = await windowMinutes(sql);
  // 1. Notice changes.
  const ls = await sql`SELECT l.id, l.host_id, l.nightly_rate, l.discount_type, l.discount_value, l.cover_photo_url, l.exterior_photo_urls, l.interior_photo_urls,
                              l.description, l.wifi_name, l.access_code, l.check_in_time, l.check_out_time, l.guest_guidance, w.state AS seen
                       FROM listings l LEFT JOIN arya_watch w ON w.listing_id = l.id
                       WHERE l.status = 'approved' AND COALESCE(l.listing_type, 'stay') = 'stay' ORDER BY l.id LIMIT 1000`;
  const ids = ls.map(l => l.id);
  const promos = ids.length ? await sql`SELECT listing_id, name, discount_type, discount_value, start_date, is_active FROM listing_promotions WHERE listing_id = ANY(${ids}) AND end_date >= CURRENT_DATE - 1` : [];
  for (const l of ls) {
    if (Date.now() - started > deadlineMs) break;
    const now = stateOf(l, promos.filter(p => Number(p.listing_id) === Number(l.id)));
    if (!l.seen) { await sql`INSERT INTO arya_watch (listing_id, state) VALUES (${l.id}, ${JSON.stringify(now)}) ON CONFLICT (listing_id) DO NOTHING`; continue; }
    const d = diff(l.seen, now);
    if (JSON.stringify(l.seen) === JSON.stringify(now)) continue;
    await sql`UPDATE arya_watch SET state = ${JSON.stringify(now)}, seen_at = now() WHERE listing_id = ${l.id}`;
    if (!d.kinds.length) continue;                       // a change Arya has nothing to say about
    await sql`INSERT INTO arya_changes (listing_id, host_id, kinds, summary, before_state, after_state, window_minutes, review_due_at)
              VALUES (${l.id}, ${l.host_id}, ${d.kinds}, ${d.summary}, ${JSON.stringify(l.seen)}, ${JSON.stringify(now)}, ${win}, now() + make_interval(mins => ${win}))`;
    out.noticed++;
  }
  // 2. Review the ones whose window has passed.
  const due = await sql`SELECT id, listing_id, changed_at, window_minutes FROM arya_changes WHERE reviewed_at IS NULL AND review_due_at <= now() ORDER BY review_due_at LIMIT 50`;
  for (const c of due) {
    if (Date.now() - started > deadlineMs) break;
    const t = new Date(c.changed_at).getTime(), w = Number(c.window_minutes) * 60000;
    const before = await bookingsBetween(sql, c.listing_id, new Date(t - w).toISOString(), new Date(t).toISOString());
    const after = await bookingsBetween(sql, c.listing_id, new Date(t).toISOString(), new Date(t + w).toISOString());
    await sql`UPDATE arya_changes SET reviewed_at = now(), result = ${JSON.stringify({ before, after })} WHERE id = ${c.id} AND reviewed_at IS NULL`;
    out.reviewed++;
  }
  return out;
}

// How long a window reads to a person.
function windowText(m) {
  m = Number(m) || 0;
  if (m >= MONTH - 1440 && m <= MONTH + 1440) return 'a month';
  if (m % 1440 === 0) return `${m / 1440} day${m === 1440 ? '' : 's'}`;
  if (m % 60 === 0) return `${m / 60} hour${m === 60 ? '' : 's'}`;
  return `${m} minute${m === 1 ? '' : 's'}`;
}
// Arya's words for one reviewed change.
function verdict(c) {
  const r = c.result || {}, b = r.before || {}, a = r.after || {};
  const span = windowText(c.window_minutes);
  const nb = (n) => `${n} booking${n === 1 ? '' : 's'}`;
  let text, tone;
  if (a.bookings > b.bookings) { tone = 'up'; text = `${nb(a.bookings)} in the ${span} after, up from ${b.bookings} in the ${span} before.${a.earnings > b.earnings ? ` ${inr(a.earnings - b.earnings)} more for you.` : ''} Worth keeping.`; }
  else if (a.bookings === b.bookings && a.bookings > 0) { tone = 'same'; text = `${nb(a.bookings)} in the ${span} after, the same as before. Give it longer, or try a slightly bigger change.`; }
  else if (a.bookings === 0 && b.bookings === 0) { tone = 'none'; text = `No bookings yet in the ${span} before or after. ${(c.kinds || []).includes('offer') || (c.kinds || []).includes('price') ? 'Try a deeper offer on your next empty dates, or a long weekend.' : 'Next: a cover photo and an offer on empty dates usually help most.'}`; }
  else { tone = 'down'; text = `${nb(a.bookings)} in the ${span} after, down from ${b.bookings} before. Bookings move with the season too; if dates stay empty, try an offer.`; }
  return { tone, text };
}
async function forHost(sql, hostId, { listingIds = null, limit = 20 } = {}) {
  try {
    // One query either way: no nested fragments (the 0.x driver has none).
    const only = Array.isArray(listingIds) ? listingIds.map(Number) : null;
    const rows = await sql`SELECT c.id, c.listing_id, l.property_name, c.kinds, c.summary, c.changed_at, c.window_minutes, c.review_due_at, c.reviewed_at, c.result
                           FROM arya_changes c JOIN listings l ON l.id = c.listing_id
                           WHERE l.host_id = ${hostId} AND (${only === null} OR c.listing_id = ANY(${only || []}))
                           ORDER BY c.changed_at DESC LIMIT ${limit}`;
    return rows.map(c => Object.assign({ id: c.id, listingId: c.listing_id, listing: c.property_name, kinds: c.kinds, summary: c.summary,
      changedAt: c.changed_at, dueAt: c.review_due_at, window: windowText(c.window_minutes) },
      c.reviewed_at ? { reviewed: true, before: (c.result || {}).before, after: (c.result || {}).after, ...verdict(c) } : { reviewed: false }));
  } catch (e) { return []; }
}

module.exports = { run, forHost, windowMinutes, setWindowMinutes, windowText, verdict, diff, stateOf, DEFAULT_WINDOW_MINUTES, MONTH };
