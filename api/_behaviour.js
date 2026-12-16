// Admin → Guest behaviour (owner, 25 Nov 2026): "where we are lagging and
// what guests like the most and what they hate the most … their behaviour
// of selection and what price range generally they look for based on user
// and based on location … what couples, single, group of people are
// selecting … how many times user has to click to get into the final
// booking, what they search on each listing … provide me decisions".
//
// Not an endpoint (get-pending-listings.js ?behaviour=1). Built from:
//   site_events — what the site sees guests do (searches, homes opened,
//     compare, wishlist, map, checkout, paid; clicks so far);
//   orders — what was actually booked (party size, price a night, city,
//     lead time, cancellations);
//   listing_reviews, cancellation_requests, support_tickets, checkin_reports
//     — what guests liked and disliked.
// Everything is counted here; nothing about a person leaves this file but
// counts. Decisions at the end are rules over these numbers, each with the
// figure that triggered it.

const BANDS = [[0, 2000, 'Under ₹2k'], [2000, 5000, '₹2k–5k'], [5000, 10000, '₹5k–10k'], [10000, 20000, '₹10k–20k'], [20000, Infinity, '₹20k+']];
const band = (p) => (BANDS.find(([a, b]) => p >= a && p < b) || BANDS[BANDS.length - 1])[2];
const pct = (a, b) => b ? Math.round((a / b) * 1000) / 10 : 0;
const median = (xs) => { const a = xs.filter(Number.isFinite).sort((x, y) => x - y); if (!a.length) return null; const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2); };
const avg = (xs) => { const a = xs.filter(Number.isFinite); return a.length ? Math.round(a.reduce((t, x) => t + x, 0) / a.length) : null; };
const segOf = (guests, children) => children > 0 ? 'Families' : guests <= 1 ? 'Solo' : guests === 2 ? 'Couples / pairs' : guests <= 4 ? 'Small groups (3–4)' : 'Large groups (5+)';
const SEGS = ['Solo', 'Couples / pairs', 'Families', 'Small groups (3–4)', 'Large groups (5+)'];
const cityKey = (c) => String(c || '').split(',')[0].trim();
const STOP = new Set('the a an and or but to of in on at for with was were is are it this that we our my i you they very so as be had have has not no from by just too also there their them all one stay place home host'.split(' '));
function topWords(texts, n = 8) {
  const c = {};
  texts.forEach(t => String(t || '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(w => w.length > 3 && !STOP.has(w)).forEach(w => { c[w] = (c[w] || 0) + 1; }));
  return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, n).map(([w, k]) => ({ word: w, count: k }));
}

async function safe(q, fallback = []) { try { return await q; } catch (e) { return fallback; } }

async function report(sql, { days = 30 } = {}) {
  days = Math.max(1, Math.min(365, Number(days) || 30));
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const ev = await safe(sql`SELECT sid, guest_id, kind, listing_id, city, data, at FROM site_events WHERE at >= ${since} ORDER BY at LIMIT 200000`, null);
  const tracking = ev !== null;
  const events = ev || [];
  const orders = await safe(sql`SELECT o.id, o.listing_id, o.guest_id, o.guests, o.nights, o.subtotal, o.status, o.created_at, o.arrival, o.cancelled_at,
                                       l.city, l.property_type, COALESCE(l.listing_type, 'stay') AS listing_type, l.property_name
                                FROM orders o LEFT JOIN listings l ON l.id = o.listing_id
                                WHERE o.created_at >= ${since} AND COALESCE(o.order_type, 'stay') = 'stay'`);
  const paid = orders.filter(o => ['paid', 'completed'].includes(o.status));
  const cancelled = orders.filter(o => o.status === 'cancelled' || o.status === 'refunded');

  // ---- Funnel: visits → search → home opened → checkout → paid ----
  const sids = (k) => new Set(events.filter(e => e.kind === k).map(e => e.sid));
  const all = new Set(events.map(e => e.sid));
  const sSearch = sids('search'), sView = sids('view'), sCheck = sids('checkout'), sPaid = sids('paid');
  const funnel = [
    { step: 'Visits', n: all.size },
    { step: 'Searched', n: sSearch.size },
    { step: 'Opened a home', n: sView.size },
    { step: 'Started checkout', n: sCheck.size },
    { step: 'Paid', n: sPaid.size }
  ].map((s, i, a) => Object.assign(s, { ofPrev: i ? pct(s.n, a[i - 1].n) : 100, ofAll: pct(s.n, a[0].n) }));

  // ---- Effort: clicks and minutes to a booking ----
  const paidEv = events.filter(e => e.kind === 'paid');
  const clicksToBook = median(paidEv.map(e => Number((e.data || {}).clicks)));
  const minsToBook = median(paidEv.map(e => Math.round(Number((e.data || {}).secs) / 60)));
  const viewsBefore = median([...sPaid].map(s => events.filter(e => e.sid === s && e.kind === 'view').length));
  const checkoutEv = events.filter(e => e.kind === 'checkout');
  const clicksToCheckout = median(checkoutEv.map(e => Number((e.data || {}).clicks)));

  // ---- Device ----
  const mob = (k) => events.filter(e => e.kind === k && (e.data || {}).mobile).length;
  const device = { mobileVisits: pct(mob('visit'), events.filter(e => e.kind === 'visit').length), mobilePaid: pct(mob('paid'), paidEv.length) };

  // ---- Searches: where, when, who, what price ----
  const searches = events.filter(e => e.kind === 'search');
  const byCity = {};
  searches.forEach(e => { const c = cityKey(e.city) || '(anywhere)'; const d = e.data || {}; const r = byCity[c] || (byCity[c] = { city: c, searches: 0, empty: 0, views: 0, paid: 0, maxPrice: [], minPrice: [] });
    r.searches++; if (Number(d.found) === 0) r.empty++; if (d.max) r.maxPrice.push(Number(d.max)); if (d.min) r.minPrice.push(Number(d.min)); });
  events.filter(e => e.kind === 'view').forEach(e => { const c = cityKey(e.city); if (c && byCity[c]) byCity[c].views++; });
  paid.forEach(o => { const c = cityKey(o.city); if (c && byCity[c]) byCity[c].paid++; });
  const cities = Object.values(byCity).map(r => ({ city: r.city, searches: r.searches, emptyResults: r.empty, emptyPct: pct(r.empty, r.searches), views: r.views, paid: r.paid,
    budgetMedian: median(r.maxPrice) })).sort((a, b) => b.searches - a.searches).slice(0, 15);
  const searchSeg = {};
  searches.forEach(e => { const d = e.data || {}; const g = Number(d.adults || 0) + Number(d.children || 0); if (!g) return; const s = segOf(g, Number(d.children || 0)); searchSeg[s] = (searchSeg[s] || 0) + 1; });
  const leadDays = median(searches.map(e => Number((e.data || {}).lead)).filter(x => x >= 0));
  const nightsSearched = median(searches.map(e => Number((e.data || {}).nights)).filter(x => x > 0));
  const datesShare = pct(searches.filter(e => (e.data || {}).arrival).length, searches.length);

  // ---- Bookings by who is coming ----
  const famSids = new Set(checkoutEv.filter(e => Number((e.data || {}).children) > 0).map(e => `${e.guest_id}:${e.listing_id}`));
  const seg = {};
  paid.forEach(o => {
    const s = famSids.has(`${o.guest_id}:${o.listing_id}`) ? 'Families' : segOf(Number(o.guests) || 1, 0);
    const r = seg[s] || (seg[s] = { segment: s, bookings: 0, nightly: [], nights: [], lead: [], cities: {}, types: {} });
    const nightly = Number(o.nights) ? Number(o.subtotal) / Number(o.nights) : null;
    r.bookings++; if (nightly) r.nightly.push(Math.round(nightly)); r.nights.push(Number(o.nights) || 0);
    if (o.arrival) r.lead.push(Math.round((new Date(o.arrival) - new Date(o.created_at)) / 864e5));
    const c = cityKey(o.city); if (c) r.cities[c] = (r.cities[c] || 0) + 1;
    const t = o.property_type || 'Home'; r.types[t] = (r.types[t] || 0) + 1;
  });
  const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k);
  const segments = SEGS.map(s => seg[s] ? { segment: s, bookings: seg[s].bookings, share: pct(seg[s].bookings, paid.length), nightlyMedian: median(seg[s].nightly),
    priceBand: seg[s].nightly.length ? band(median(seg[s].nightly)) : null, nightsMedian: median(seg[s].nights), leadDaysMedian: median(seg[s].lead),
    topCities: top(seg[s].cities), topTypes: top(seg[s].types), searches: searchSeg[s] || 0 } : { segment: s, bookings: 0, share: 0, searches: searchSeg[s] || 0 });

  // ---- Price: what is booked, by city ----
  const priceBands = BANDS.map(([, , label]) => ({ band: label, booked: paid.filter(o => Number(o.nights) && band(Number(o.subtotal) / Number(o.nights)) === label).length }));
  const cityPrice = {};
  paid.forEach(o => { const c = cityKey(o.city) || 'Unknown'; if (!Number(o.nights)) return; (cityPrice[c] = cityPrice[c] || []).push(Number(o.subtotal) / Number(o.nights)); });
  const priceByCity = Object.entries(cityPrice).map(([city, xs]) => ({ city, bookings: xs.length, nightlyMedian: median(xs.map(Math.round)), band: band(median(xs)) })).sort((a, b) => b.bookings - a.bookings).slice(0, 12);
  // By account: guests who booked more than once, what they spend.
  const perGuest = {};
  paid.forEach(o => { if (!o.guest_id || !Number(o.nights)) return; (perGuest[o.guest_id] = perGuest[o.guest_id] || []).push(Number(o.subtotal) / Number(o.nights)); });
  const repeat = Object.values(perGuest).filter(x => x.length > 1);
  const guests = { bookers: Object.keys(perGuest).length, repeatBookers: repeat.length, repeatNightlyMedian: median(repeat.flat().map(Math.round)) };

  // ---- Homes: looked at a lot, booked little ----
  const per = {};
  events.forEach(e => { if (!e.listing_id) return; const r = per[e.listing_id] || (per[e.listing_id] = { id: e.listing_id, views: 0, compares: 0, wishlists: 0, checkouts: 0 });
    if (e.kind === 'view') r.views++; if (e.kind === 'compare') r.compares++; if (e.kind === 'wishlist') r.wishlists++; if (e.kind === 'checkout') r.checkouts++; });
  paid.forEach(o => { const r = per[o.listing_id] || (per[o.listing_id] = { id: o.listing_id, views: 0, compares: 0, wishlists: 0, checkouts: 0 }); r.paid = (r.paid || 0) + 1; r.name = o.property_name; });
  const ids = Object.keys(per).map(Number).filter(Boolean);
  const names = ids.length ? await safe(sql`SELECT id, property_name, city, nightly_rate FROM listings WHERE id = ANY(${ids})`) : [];
  names.forEach(n => { if (per[n.id]) Object.assign(per[n.id], { name: n.property_name, city: n.city, price: Number(n.nightly_rate) || null }); });
  const homes = Object.values(per).map(r => Object.assign(r, { paid: r.paid || 0, conversion: pct(r.paid || 0, r.views) }));
  const mostViewed = homes.slice().sort((a, b) => b.views - a.views).slice(0, 10);
  const lagging = homes.filter(h => h.views >= 5 && !h.paid).sort((a, b) => b.views - a.views).slice(0, 8);
  const mostWanted = homes.slice().sort((a, b) => (b.wishlists + b.compares) - (a.wishlists + a.compares)).filter(h => h.wishlists + h.compares > 0).slice(0, 8);

  // ---- What guests like and dislike ----
  const reviews = await safe(sql`SELECT hygiene, communication, services, value_rating, location, comment FROM listing_reviews
                                 WHERE created_at >= ${since} AND admin_reverted_at IS NULL`);
  const F = [['hygiene', 'Cleanliness'], ['communication', 'Host communication'], ['services', 'Amenities & services'], ['value_rating', 'Value for money'], ['location', 'Location']];
  const factors = F.map(([k, label]) => ({ factor: label, avg: (() => { const xs = reviews.map(r => Number(r[k])).filter(x => x > 0); return xs.length ? Math.round(xs.reduce((t, x) => t + x, 0) / xs.length * 100) / 100 : null; })(), n: reviews.filter(r => Number(r[k]) > 0).length }))
    .filter(f => f.avg !== null).sort((a, b) => b.avg - a.avg);
  const overall = (r) => { const xs = F.map(([k]) => Number(r[k])).filter(x => x > 0); return xs.length ? xs.reduce((t, x) => t + x, 0) / xs.length : null; };
  const loved = topWords(reviews.filter(r => overall(r) >= 4.5).map(r => r.comment));
  const disliked = topWords(reviews.filter(r => overall(r) !== null && overall(r) <= 3).map(r => r.comment));
  const cancelReasons = await safe(sql`SELECT reason_code AS reason, count(*)::int AS n FROM cancellation_requests WHERE created_at >= ${since} GROUP BY 1 ORDER BY 2 DESC LIMIT 8`);
  const supportTopics = await safe(sql`SELECT COALESCE(category, 'other') AS topic, count(*)::int AS n FROM support_tickets WHERE created_at >= ${since} GROUP BY 1 ORDER BY 2 DESC LIMIT 8`);
  const arrivalProblems = await safe(sql`SELECT COALESCE(reason, 'other') AS reason, count(*)::int AS n FROM checkin_reports WHERE created_at >= ${since} GROUP BY 1 ORDER BY 2 DESC LIMIT 6`);

  const summary = { days, tracking, events: events.length, sessions: all.size, bookings: paid.length, cancelled: cancelled.length, cancelRate: pct(cancelled.length, orders.length),
    conversion: pct(sPaid.size, all.size), clicksToBook, clicksToCheckout, minsToBook, viewsBeforeBooking: viewsBefore, leadDays, nightsSearched, datesShare };

  // ---- Decisions: rules over the numbers, each with its evidence ----
  const D = [];
  const add = (priority, area, decision, evidence) => D.push({ priority, area, decision, evidence });
  if (!tracking || events.length < 50) add('high', 'Data', 'Let behaviour data build up before acting on the guest-behaviour figures.', `Only ${events.length} page events in ${days} days. The booking, review and cancellation figures below are already real.`);
  const f = funnel;
  if (f[1].n && f[2].ofPrev < 50) add('high', 'Search', 'Make search results more tempting: bigger photos, price with taxes, and a clear "free cancellation" tag on the card.', `Only ${f[2].ofPrev}% of people who search open a home.`);
  if (f[2].n && f[3].ofPrev < 15) add('high', 'Listing page', 'Shorten the step from a home to checkout: show the total for their dates on the card, one Reserve button always visible, and fewer questions before payment.', `Only ${f[3].ofPrev}% of people who open a home start checkout.`);
  if (f[3].n && f[4].ofPrev < 60) add('high', 'Checkout', 'Find where checkout loses people: test UPI first, fewer fields, and a saved-details checkout for signed-in guests.', `${f[3].n} sessions started checkout, ${f[4].n} paid (${f[4].ofPrev}%).`);
  if (clicksToBook && clicksToBook > 25) add('medium', 'Effort', 'Cut clicks to book: deep links from destination cards straight to dates-filled homes, and remember the last search.', `A booking takes a median of ${clicksToBook} clicks${minsToBook != null ? ` and ${minsToBook} minutes` : ''}.`);
  cities.filter(c => c.searches >= 5 && c.emptyPct >= 40).slice(0, 3).forEach(c => add('high', 'Supply', `Recruit hosts in ${c.city}: guests search for it and find nothing.`, `${c.emptyResults} of ${c.searches} searches for ${c.city} found no homes (${c.emptyPct}%).`));
  cities.filter(c => c.searches >= 10 && c.views > 0 && c.paid === 0).slice(0, 2).forEach(c => add('medium', 'City', `Look at ${c.city}'s homes: viewed but never booked. Price and photos first.`, `${c.searches} searches, ${c.views} home views, 0 bookings.`));
  lagging.slice(0, 3).forEach(h => add('medium', 'Listing', `Help the host of ${h.name || 'home #' + h.id} convert: offer, cover photo, or price check.`, `${h.views} views, ${h.compares} compares, ${h.wishlists} wishlists, 0 bookings.`));
  const topSeg = segments.slice().sort((a, b) => b.bookings - a.bookings)[0];
  if (topSeg && topSeg.bookings) add('medium', 'Audience', `Market to ${topSeg.segment.toLowerCase()}: they make ${topSeg.share}% of bookings, mostly ${topSeg.priceBand || 'mid-range'} a night${topSeg.topCities && topSeg.topCities.length ? ' in ' + topSeg.topCities.join(', ') : ''}.`, `${topSeg.bookings} bookings, median ₹${(topSeg.nightlyMedian || 0).toLocaleString('en-IN')} a night, ${topSeg.nightsMedian} night(s), booked ${topSeg.leadDaysMedian} day(s) ahead.`);
  const lowSeg = segments.find(s => s.searches >= 5 && s.bookings === 0);
  if (lowSeg) add('medium', 'Audience', `${lowSeg.segment} search but do not book: add filters and homes that fit them.`, `${lowSeg.searches} searches, 0 bookings.`);
  if (factors.length && factors[factors.length - 1].avg < 4.3) add('high', 'Quality', `Raise ${factors[factors.length - 1].factor.toLowerCase()}: it is guests' lowest-rated part of the stay. Share a checklist with hosts.`, `Average ${factors[factors.length - 1].avg} of 5 over ${factors[factors.length - 1].n} reviews.`);
  if (summary.cancelRate >= 10) add('high', 'Cancellations', 'Bring cancellations down: clearer house rules and check-in details before payment, and remind guests of the refund policy at checkout.', `${summary.cancelRate}% of bookings cancelled${cancelReasons[0] ? `; top reason: ${cancelReasons[0].reason}` : ''}.`);
  if (device.mobileVisits >= 60 && device.mobilePaid < device.mobileVisits - 15) add('high', 'Mobile', 'Fix the phone booking path: most visits are on phones but fewer bookings finish there.', `${device.mobileVisits}% of visits are on phones, ${device.mobilePaid}% of payments.`);
  if (leadDays != null && leadDays <= 7) add('medium', 'Pricing', 'Guests book close to the date: encourage hosts to run last-minute offers (Arya suggests them in Offers).', `Median search is ${leadDays} day(s) before arrival.`);
  if (guests.bookers >= 10 && pct(guests.repeatBookers, guests.bookers) < 10) add('low', 'Loyalty', 'Bring guests back: a thank-you offer after check-out and long-weekend emails to past guests.', `${guests.repeatBookers} of ${guests.bookers} guests booked again.`);
  const order = { high: 0, medium: 1, low: 2 };
  D.sort((a, b) => order[a.priority] - order[b.priority]);

  // Partners (owner, 16 Dec 2026): visits, checkouts and paid bookings that came
  // through a partner's link (?ref=…, _partner-feed.js). Visitors counted once.
  const partnersMap = {};
  events.forEach(e => {
    const r = e.data && e.data.ref; if (!r) return;
    const p = partnersMap[r] || (partnersMap[r] = { partner: r, visitors: new Set(), checkouts: new Set(), paid: new Set() });
    p.visitors.add(e.sid);
    if (e.kind === 'checkout') p.checkouts.add(e.sid);
    if (e.kind === 'paid') p.paid.add(e.sid);
  });
  const partners = Object.values(partnersMap).map(p => ({ partner: p.partner, visitors: p.visitors.size, checkouts: p.checkouts.size, paid: p.paid.size, conversion: pct(p.paid.size, p.visitors.size) }))
    .sort((a, b) => b.visitors - a.visitors);

  return { summary, funnel, device, cities, segments, priceBands, priceByCity, guests, mostViewed, lagging, mostWanted, partners,
    likes: { factors, loved, disliked }, cancelReasons, supportTopics, arrivalProblems, decisions: D };
}

module.exports = { report, band, segOf, topWords };
