// /api/_price-check.js — prices compared with similar homes on Aerva. Not an endpoint.
//
// Owner, 16 Dec 2026:
//  • Hosts: "more tools to see price comparison" (design Option B: weekdays,
//    weekends and a week strip, with Arya's suggestion), "what is the current
//    demand of the guest based on min price and max price … what prices to
//    keep so to catch the guest", and "when any promotion is applied, host can
//    see views on that and also how many booked it".
//  • Guests: "one competitive method for guest to provide more insight if the
//    price is on higher side … or its genuine and match the value", told by
//    Arya.
//
// THE RULES THAT KEEP IT FAIR (owner: "without … sharing any unauthorised
// information or maintain the equilibrium of the portal"):
//  • Only homes on Aerva, only as ranges and medians; no other home, host,
//    guest or booking is ever named, linked or counted on its own.
//  • Nothing is shown unless at least MIN_SIMILAR similar homes exist (and
//    MIN_SEARCHES searches for demand), so no single home can be worked out.
//  • A suggestion is only a suggestion: prices change only when the host
//    changes them in Manage listing, where the usual price checks apply.

const MIN_SIMILAR = 5;
const MIN_SEARCHES = 10;
const DAY = 864e5;
const median = (xs) => { const a = xs.filter(Number.isFinite).sort((x, y) => x - y); if (!a.length) return null; const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2); };
const quant = (xs, q) => { const a = xs.filter(Number.isFinite).sort((x, y) => x - y); if (!a.length) return null; return a[Math.min(a.length - 1, Math.max(0, Math.round(q * (a.length - 1))))]; };
const round50 = (n) => n == null ? null : Math.round(n / 50) * 50;
const cityKey = (c) => String(c || '').split(',')[0].trim().toLowerCase();
async function safe(q, fallback) { try { return await q; } catch (e) { return fallback; } }

// Similar homes: same city, live stays, not this host's own, similar size.
async function similarTo(sql, l) {
  const rows = await safe(sql`
    SELECT id, nightly_rate, bedrooms, max_guests, area, amenities, rating, review_count
    FROM listings
    WHERE status = 'approved' AND COALESCE(listing_type, 'stay') = 'stay' AND id <> ${l.id}
      AND host_id IS DISTINCT FROM ${l.host_id}
      AND lower(split_part(COALESCE(city, ''), ',', 1)) = ${cityKey(l.city)}
      AND COALESCE(nightly_rate, 0) > 0`, []);
  const beds = Number(l.bedrooms) || null, cap = parseInt(String(l.max_guests || ''), 10) || null;
  return rows.filter(r => {
    const b = Number(r.bedrooms) || null, c = parseInt(String(r.max_guests || ''), 10) || null;
    if (beds && b && Math.abs(b - beds) > 1) return false;
    if (cap && c && Math.abs(c - cap) > 2) return false;
    return true;
  });
}

const amenityCount = (a) => { try { const x = typeof a === 'string' ? JSON.parse(a) : a; return Array.isArray(x) ? x.length : 0; } catch (e) { return 0; } };

// ---------------------------------------------------------------- hosts
async function hostReport(sql, { hostId, listingId, min = null, max = null }) {
  const l = (await safe(sql`SELECT * FROM listings WHERE id = ${listingId} AND host_id = ${hostId}`, []))[0];
  if (!l) return { error: 'Listing not found.', status: 404 };
  const own = Math.round(Number(l.nightly_rate) || 0);
  const out = { listingId: l.id, name: l.property_name, city: String(l.city || '').split(',')[0], yourPrice: own, minSimilar: MIN_SIMILAR };

  // ---- Compared with similar homes (Option B) ----
  const sim = await similarTo(sql, l);
  out.similarCount = sim.length >= MIN_SIMILAR ? sim.length : null;
  out.enough = sim.length >= MIN_SIMILAR;
  if (out.enough) {
    const listed = sim.map(r => Number(r.nightly_rate));
    out.typical = round50(median(listed)); out.low = round50(quant(listed, 0.25)); out.high = round50(quant(listed, 0.75));
    const ids = sim.map(r => r.id);
    // What guests actually paid a night at similar homes, by the night of the week.
    const paid = await safe(sql`
      SELECT o.arrival, o.departure, o.nights, o.subtotal FROM orders o
      WHERE o.listing_id = ANY(${ids}) AND o.status = 'paid' AND o.nights > 0
        AND o.arrival >= (now() - interval '365 days')::date`, []);
    const byDow = [[], [], [], [], [], [], []];
    paid.forEach(o => {
      const perNight = Number(o.subtotal) / Number(o.nights);
      const a = new Date(String(o.arrival instanceof Date ? o.arrival.toISOString() : o.arrival).slice(0, 10) + 'T00:00:00Z');
      for (let i = 0; i < Number(o.nights) && i < 31; i++) byDow[new Date(a.getTime() + i * DAY).getUTCDay()].push(perNight);
    });
    const enoughPaid = paid.length >= MIN_SIMILAR;
    const dowTypical = byDow.map(xs => enoughPaid && xs.length >= 3 ? round50(median(xs)) : out.typical);
    out.week = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d, i) => ({ day: d, typical: dowTypical[i] }));
    const weekdayNights = [0, 1, 2, 3, 4].flatMap(i => byDow[i]), weekendNights = [5, 6].flatMap(i => byDow[i]);   // Fri and Sat nights
    out.weekday = { typical: enoughPaid && weekdayNights.length >= 3 ? round50(median(weekdayNights)) : out.typical };
    out.weekend = { typical: enoughPaid && weekendNights.length >= 3 ? round50(median(weekendNights)) : out.typical };
    out.fromBookings = enoughPaid;
    // How full similar homes are in the next 30 days (and this home).
    const booked = await safe(sql`
      SELECT o.listing_id, d::date AS night FROM orders o, generate_series(o.arrival, o.departure - 1, interval '1 day') d
      WHERE (o.listing_id = ANY(${ids}) OR o.listing_id = ${l.id}) AND o.status = 'paid'
        AND o.departure > now()::date AND o.arrival < (now() + interval '30 days')::date
        AND d >= now()::date AND d < (now() + interval '30 days')::date`, []);
    const nightsAhead = [];
    for (let i = 0; i < 30; i++) nightsAhead.push(new Date(Date.now() + i * DAY));
    const isWkend = (d) => d.getUTCDay() === 5 || d.getUTCDay() === 6;
    const wkN = nightsAhead.filter(d => !isWkend(d)).length, weN = nightsAhead.filter(isWkend).length;
    const cnt = (pred, mine) => booked.filter(b => (mine ? Number(b.listing_id) === Number(l.id) : Number(b.listing_id) !== Number(l.id)) && pred(new Date(String(b.night instanceof Date ? b.night.toISOString() : b.night).slice(0, 10) + 'T00:00:00Z'))).length;
    const pct = (a, b) => b ? Math.round(a / b * 100) : 0;
    out.weekday.booked = pct(cnt(d => !isWkend(d), false), wkN * sim.length);
    out.weekend.booked = pct(cnt(isWkend, false), weN * sim.length);
    out.yourBooked = { weekday: pct(cnt(d => !isWkend(d), true), wkN), weekend: pct(cnt(isWkend, true), weN) };
    // Arya's suggestion: one nightly price, never more than 15% from today's.
    const target = out.weekday.booked < 50 ? Math.round((out.weekday.typical * 5 + out.weekend.typical * 2) / 7) : Math.round((out.weekday.typical * 4 + out.weekend.typical * 3) / 7);
    const suggest = round50(Math.max(own * 0.85, Math.min(own * 1.15, target)));
    const diff = own ? Math.round((own - out.typical) / out.typical * 100) : 0;
    out.suggestion = {
      price: suggest,
      text: Math.abs(suggest - own) < 100
        ? `Your price is in line with similar homes nearby (typical ₹${out.typical.toLocaleString('en-IN')} a night). Keep it, and use special offers in Messages for slow weekdays.`
        : suggest < own
          ? `You are ${diff}% above similar homes nearby, and weekdays are ${out.weekday.booked}% booked around you. A nightly price near ₹${suggest.toLocaleString('en-IN')} could fill more nights.`
          : `Similar homes nearby are ${out.weekend.booked}% booked on weekends at around ₹${out.weekend.typical.toLocaleString('en-IN')}. You could ask about ₹${suggest.toLocaleString('en-IN')} a night without losing guests.`
    };
  }

  // ---- What guests are looking for (searches in this city, 30 days) ----
  const since = new Date(Date.now() - 30 * DAY).toISOString();
  const ev = await safe(sql`SELECT kind, listing_id, data FROM site_events WHERE at >= ${since} AND kind IN ('search', 'view') AND lower(split_part(COALESCE(city, ''), ',', 1)) = ${cityKey(l.city)} LIMIT 50000`, []);
  const searches = ev.filter(e => e.kind === 'search');
  const withBudget = searches.map(e => e.data || {}).filter(d => Number(d.min) > 0 || Number(d.max) > 0);
  const demand = { searches: searches.length, enough: searches.length >= MIN_SEARCHES };
  if (demand.enough) {
    demand.withBudget = withBudget.length;
    const maxes = withBudget.map(d => Number(d.max)).filter(x => x > 0), mins = withBudget.map(d => Number(d.min)).filter(x => x > 0);
    demand.medianMax = round50(median(maxes)); demand.medianMin = round50(median(mins));
    const fits = (p) => withBudget.filter(d => (!(Number(d.min) > 0) || p >= Number(d.min)) && (!(Number(d.max) > 0) || p <= Number(d.max))).length;
    demand.yourPriceFits = withBudget.length ? Math.round(fits(own) / withBudget.length * 100) : null;
    const BANDS = [[0, 3000], [3000, 5000], [5000, 7500], [7500, 10000], [10000, 15000], [15000, Infinity]];
    demand.bands = BANDS.map(([a, b]) => ({ from: a, to: b === Infinity ? null : b, searches: withBudget.filter(d => Number(d.max) > 0 ? Number(d.max) > a && Number(d.max) <= b : false).length }));
    // The host's own range: how many budgets it meets, and how often homes in it were opened.
    const lo = Number(min) > 0 ? Number(min) : null, hi = Number(max) > 0 ? Number(max) : null;
    if (lo || hi) {
      const inRange = withBudget.filter(d => { const dMin = Number(d.min) > 0 ? Number(d.min) : 0, dMax = Number(d.max) > 0 ? Number(d.max) : Infinity; return dMax >= (lo || 0) && dMin <= (hi || Infinity); }).length;
      const prices = await safe(sql`SELECT id, nightly_rate FROM listings WHERE status = 'approved' AND lower(split_part(COALESCE(city, ''), ',', 1)) = ${cityKey(l.city)}`, []);
      const priceOf = new Map(prices.map(r => [Number(r.id), Number(r.nightly_rate)]));
      const views = ev.filter(e => e.kind === 'view');
      const viewsIn = views.filter(e => { const p = priceOf.get(Number(e.listing_id)); return p && p >= (lo || 0) && p <= (hi || Infinity); }).length;
      demand.range = { min: lo, max: hi, budgetsMet: withBudget.length ? Math.round(inRange / withBudget.length * 100) : null, homesOpened: views.length ? Math.round(viewsIn / views.length * 100) : null };
    }
  }
  out.demand = demand;

  // ---- Offers and promotions: how they did (views and bookings) ----
  const promos = await safe(sql`SELECT id, name, discount_type, discount_value, start_date, end_date, is_active, created_at FROM listing_promotions WHERE listing_id = ${l.id} ORDER BY created_at DESC LIMIT 10`, []);
  const perf = [];
  for (const p of promos) {
    const from = p.created_at || null;
    const views = Number(((await safe(sql`SELECT count(*)::int AS n FROM site_events WHERE kind = 'view' AND listing_id = ${l.id} AND at >= ${from}`, [{ n: 0 }]))[0] || {}).n) || 0;
    const bookings = Number(((await safe(sql`SELECT count(*)::int AS n FROM orders WHERE listing_id = ${l.id} AND status IN ('paid', 'cancelled') AND COALESCE(discount_amount, 0) > 0
                                             AND created_at >= ${from} AND arrival >= ${p.start_date} AND arrival < ${p.end_date}`, [{ n: 0 }]))[0] || {}).n) || 0;
    perf.push({ kind: 'promotion', label: p.name || (p.discount_type === 'percentage' ? `${Number(p.discount_value)}% off` : `₹${Number(p.discount_value).toLocaleString('en-IN')} off`),
      dates: [String(p.start_date instanceof Date ? p.start_date.toISOString() : p.start_date).slice(0, 10), String(p.end_date instanceof Date ? p.end_date.toISOString() : p.end_date).slice(0, 10)],
      active: p.is_active !== false, views, bookings });
  }
  const so = await safe(sql`SELECT status, count(*)::int AS n FROM special_offers WHERE listing_id = ${l.id} AND created_at >= now() - interval '90 days' GROUP BY status`, []);
  const soN = (st) => so.filter(r => st.includes(r.status)).reduce((t, r) => t + Number(r.n), 0);
  out.offers = { sent: soN(['open', 'used', 'withdrawn', 'expired', 'replaced']), booked: soN(['used']), open: soN(['open']), promotions: perf };
  return out;
}

// ---------------------------------------------------------------- guests
// Arya's word on a home's price, for its page. null when there is not enough
// to say anything fair.
async function fairPrice(sql, listingId) {
  const l = (await safe(sql`SELECT * FROM listings WHERE id = ${listingId} AND status = 'approved'`, []))[0];
  if (!l || String(l.listing_type || 'stay') !== 'stay' || !(Number(l.nightly_rate) > 0)) return null;
  const sim = await similarTo(sql, l);
  if (sim.length < MIN_SIMILAR) return null;
  const own = Number(l.nightly_rate);
  const typical = median(sim.map(r => Number(r.nightly_rate)));
  const diff = Math.round((own - typical) / typical * 100);
  const myAmen = amenityCount(l.amenities), theirAmen = median(sim.map(r => amenityCount(r.amenities)));
  const myRating = Number(l.rating) || null, theirRating = median(sim.map(r => Number(r.rating)).filter(x => x > 0));
  const plus = [];
  if (myAmen && theirAmen != null && myAmen > theirAmen) plus.push(`more amenities than most (${myAmen} against a typical ${theirAmen})`);
  if (myRating && theirRating && myRating >= theirRating + 0.1 && Number(l.review_count) >= 3) plus.push(`a higher guest rating (${myRating.toFixed(2).replace(/0$/, '')} against a typical ${theirRating.toFixed(1)})`);
  const where = String(l.city || l.area || '').split(',')[0];   // compared across the city, so named by the city
  const size = Number(l.bedrooms) ? `${Number(l.bedrooms)}-bedroom homes` : 'homes';
  const t = '₹' + round50(typical).toLocaleString('en-IN');
  let level, text;
  if (diff <= -8) { level = 'good'; text = `Good value: this is about ${-diff}% below similar ${size} in ${where} on Aerva (typical ${t} a night).`; }
  else if (diff < 10) { level = 'fair'; text = `A fair price: in line with similar ${size} in ${where} on Aerva (typical ${t} a night).`; }
  else if (plus.length) { level = 'premium'; text = `On the higher side, by about ${diff}%, compared with similar ${size} in ${where} (typical ${t} a night), and it offers ${plus.join(' and ')}.`; }
  else { level = 'high'; text = `On the higher side: about ${diff}% above similar ${size} in ${where} on Aerva (typical ${t} a night). You can ask the host in Messages for a special offer.`; }
  return { level, text, compared: sim.length };
}

module.exports = { MIN_SIMILAR, MIN_SEARCHES, hostReport, fairPrice };
