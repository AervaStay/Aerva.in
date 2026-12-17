// /api/_arya-find.js — Arya finds homes (owner, 17 Dec 2026: "Arya will also
// have AI capabilities to help user find the home. It can list properties
// and then guest on clicking goes to listing and its booking page directly";
// "No junk replies by Arya to any guest or host").
//
// Not an endpoint: get-listings GET ?aryaFind=<text> (anyone, rate-limited
// by IP), and the Arya chat in Messages (_support-chat.js) for a signed-in
// person who asks for a home there.
//
// How a reply is made, so it can never be junk:
// 1. What the person wants is read from their words: place, dates, guests,
//    bedrooms, budget, pets and amenities. With the AI on, the model only
//    turns the words into those fields (JSON), and every field is checked;
//    without it, or if its answer is not usable, a plain reader does it.
// 2. The homes come only from Aerva's own live listings, free on those
//    dates (no paid booking, no host block, no hold in progress).
// 3. Arya's words are built here from those facts, never free AI text.

const MAX_RESULTS = 4;
const PER_IP_HOUR = 40;

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
  january: 0, february: 1, march: 2, april: 3, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };
const AMENITY_WORDS = [
  [/\b(private )?pool|swimming\b/, 'Private Pool'], [/\bwi-?fi|internet\b/, 'WiFi'], [/\bparking\b/, 'Parking'],
  [/\bkitchen|cook\b/, 'Kitchen'], [/\bair ?con|\bac\b|air-conditioned/, 'Air Conditioning'], [/\bjacuzzi|hot tub\b/, 'Hot Tub / Jacuzzi'],
  [/\bgarden|lawn\b/, 'Garden'], [/\bbalcony|terrace\b/, 'Balcony / Terrace'], [/\bbbq|barbecue|grill\b/, 'BBQ / Grill'],
  [/\bbonfire\b/, 'Bonfire Area'], [/\bwork ?space|desk|work from\b/, 'Workspace / Desk'], [/\blift|elevator\b/, 'Elevator / Lift'],
  [/\bwheelchair|accessible\b/, 'Wheelchair Accessible'], [/\bcrib|baby\b/, 'Crib / Baby-Friendly'], [/\bgym\b/, 'Gym / Fitness Area'],
  [/\bpower backup|inverter\b/, 'Power Backup']
];
const AMENITY_NAMES = AMENITY_WORDS.map(a => a[1]);

const istToday = () => { const d = new Date(Date.now() + 5.5 * 3600e3); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); };
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400e3);
const fmtDay = (s) => new Date(s + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const inr = (n) => '₹' + Math.round(n).toLocaleString('en-IN');

// A date in the coming year: "20 Feb", "Feb 20", "20/02".
function dateFrom(day, month, today) {
  if (!(day >= 1 && day <= 31) || !(month >= 0 && month <= 11)) return null;
  let d = new Date(Date.UTC(today.getUTCFullYear(), month, day));
  if (d.getUTCMonth() !== month) return null;
  if (d < today) d = new Date(Date.UTC(today.getUTCFullYear() + 1, month, day));
  return d;
}

// The plain reader. Returns only fields it is sure of.
function readWords(text, places, today = istToday()) {
  const t = ' ' + String(text || '').toLowerCase().replace(/[’']/g, '').replace(/\s+/g, ' ') + ' ';
  const out = {};
  // Place: the longest known city or area named.
  const hit = places.filter(p => p.key.length >= 3 && new RegExp('[^a-z]' + p.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^a-z]').test(t))
    .sort((a, b) => b.key.length - a.key.length)[0];
  if (hit) { out.place = hit.name; out.placeKind = hit.kind; }
  // Guests.
  let m = /(\d{1,2})\s*(guests?|people|persons|pax|adults|of us|friends)/.exec(t) || /\bfor (\d{1,2})\b(?!\s*(nights?|days?|bed|bhk|k\b|000))/.exec(t) || /family of (\d{1,2})/.exec(t);
  if (m) out.guests = Number(m[1]);
  else if (/\bcouple\b|\bfor two\b|\bfor 2\b/.test(t)) out.guests = 2;
  // Bedrooms.
  m = /(\d{1,2})\s*(bed ?rooms?|bhk|bedroom|br\b|beds\b)/.exec(t);
  if (m) out.bedrooms = Number(m[1]);
  // Budget: "under 8000", "below 8k", "upto ₹10,000", "budget 9k", "max 7500".
  m = /(under|below|less than|upto|up to|within|max|maximum|budget( of)?|around)\s*(rs\.?|inr|₹)?\s*(\d[\d,]*(\.\d+)?)\s*(k\b)?/.exec(t);
  if (m) { let v = Number(m[4].replace(/,/g, '')); if (m[6]) v *= 1000; if (v >= 500 && v <= 500000) out.budget = Math.round(v); }
  // Pets.
  if (/\b(pet|pets|dog|dogs|cat|cats)\b/.test(t) && !/\bno pets?\b/.test(t)) out.pets = true;
  // Amenities.
  const am = AMENITY_WORDS.filter(([re]) => re.test(t)).map(a => a[1]);
  if (am.length) out.amenities = am;
  // Nights asked for.
  m = /(\d{1,2})\s*nights?/.exec(t); const nights = m ? Math.min(30, Math.max(1, Number(m[1]))) : null;
  // Dates.
  let from = null, to = null;
  m = /(\d{4})-(\d{2})-(\d{2})\D+(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) { from = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); to = new Date(Date.UTC(+m[4], +m[5] - 1, +m[6])); }
  if (!from) {   // "20-22 feb", "20 to 22 february", "20th - 22nd feb"
    m = /(\d{1,2})(st|nd|rd|th)?\s*(-|–|to|till|until)\s*(\d{1,2})(st|nd|rd|th)?\s*([a-z]{3,9})/.exec(t);
    if (m && MONTHS[m[6]] !== undefined) { from = dateFrom(+m[1], MONTHS[m[6]], today); to = from && dateFrom(+m[4], MONTHS[m[6]], today); if (from && to && to <= from) to = null; }
  }
  if (!from) {   // "20 feb to 2 mar", "feb 20 - mar 2"
    m = /(\d{1,2})(st|nd|rd|th)?\s*([a-z]{3,9})\s*(-|–|to|till|until)\s*(\d{1,2})(st|nd|rd|th)?\s*([a-z]{3,9})/.exec(t);
    if (m && MONTHS[m[3]] !== undefined && MONTHS[m[7]] !== undefined) { from = dateFrom(+m[1], MONTHS[m[3]], today); to = from && dateFrom(+m[5], MONTHS[m[7]], today); }
  }
  if (!from) {   // a single date: "on 20 feb", "from feb 20"
    for (const x of t.matchAll(/(\d{1,2})(st|nd|rd|th)?\s*([a-z]{3,9})\b/g)) { if (MONTHS[x[3]] !== undefined) { from = dateFrom(+x[1], MONTHS[x[3]], today); break; } }
    if (!from) for (const x of t.matchAll(/\b([a-z]{3,9})\s*(\d{1,2})(st|nd|rd|th)?\b/g)) { if (MONTHS[x[1]] !== undefined) { from = dateFrom(+x[2], MONTHS[x[1]], today); break; } }
  }
  if (!from) {
    const dow = today.getUTCDay();   // 0 Sunday
    if (/\btonight\b|\btoday\b/.test(t)) from = today;
    else if (/\btomorrow\b/.test(t)) from = addDays(today, 1);
    else if (/\bnext weekend\b/.test(t)) { from = addDays(today, ((5 - dow + 7) % 7 || 7) + 7); to = addDays(from, 2); }
    else if (/\bthis weekend\b|\bweekend\b/.test(t)) { from = addDays(today, dow === 6 ? 0 : (5 - dow + 7) % 7); if (dow === 6) to = addDays(from, 1); else to = addDays(from, 2); }
  }
  if (from && !to) to = addDays(from, nights || 1);
  if (from && to && to > from && from >= today && (to - from) / 86400e3 <= 90 && (from - today) / 86400e3 <= 365) { out.from = iso(from); out.to = iso(to); }
  return out;
}

// Is this message someone looking for a place to stay?
function looksLikeHomeSearch(text, read) {
  const t = String(text || '').toLowerCase();
  const stayWords = /\b(home|homes|stay|stays|villa|villas|apartment|flat|cottage|place to stay|room|rooms|property|properties|bnb|book|booking a|staycation|getaway|weekend|bhk|bedroom)\b/.test(t);
  const problem = /\b(refund|cancel|cancellation|complain|issue|problem|broken|dirty|charged|payment failed|not working|host is|my booking|request|sr-|cr-|policy|policies|rule|rules|tds|payout|commission)\b/.test(t);
  if (problem) return false;
  const facts = ['place', 'from', 'guests', 'bedrooms', 'budget', 'amenities'].filter(k => read[k] !== undefined).length;
  return (stayWords && facts >= 1) || facts >= 2;
}

// Known places, from live homes.
async function knownPlaces(sql) {
  const rows = await sql`SELECT DISTINCT city, area FROM listings WHERE status = 'approved' AND COALESCE(listing_type, 'stay') = 'stay'`;
  const out = [], seen = new Set();
  rows.forEach(r => {
    [['city', r.city], ['area', r.area]].forEach(([kind, v]) => {
      const name = String(v || '').trim(); const key = name.toLowerCase();
      if (name && !seen.has(kind + key)) { seen.add(kind + key); out.push({ kind, name, key }); }
    });
  });
  return out;
}

// The AI only reads the words into fields; every field is checked again.
async function readWithAi(sql, text, places) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  const budget = require('./_ai-budget');
  try { await budget.check(sql, { kind: 'other', by: null }); } catch (e) { return null; }
  const today = iso(istToday());
  const system = `You read a traveller's message for Aerva, a stays platform in India, and return search fields as JSON only.
Today is ${today} (India). Fields (leave out anything not stated): place (one of the known places, exactly as written), from and to (YYYY-MM-DD, check-in and check-out), guests (number), bedrooms (number), budget (most they will pay per night in rupees, a number), pets (true), amenities (from this list only: ${AMENITY_NAMES.join(', ')}).
Known places: ${places.map(p => p.name).slice(0, 300).join(', ')}.
Reply with one JSON object only.`;
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const model = process.env.ARYA_FIND_MODEL || process.env.SUPPORT_CHAT_MODEL || 'claude-haiku-4-5-20251001';
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 200, system, messages: [{ role: 'user', content: String(text).slice(0, 500) }] })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return null;
    await budget.record(sql, { kind: 'other', by: null, model: d.model || model, usage: d.usage || {} });
    const raw = (d.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    return checkFields(j, places);
  } catch (e) { return null; } finally { clearTimeout(timer); }
}

function checkFields(j, places) {
  if (!j || typeof j !== 'object') return null;
  const out = {};
  const place = places.find(p => p.key === String(j.place || '').trim().toLowerCase());
  if (place) { out.place = place.name; out.placeKind = place.kind; }
  const n = (v, lo, hi) => { const x = Math.round(Number(v)); return Number.isFinite(x) && x >= lo && x <= hi ? x : undefined; };
  if (n(j.guests, 1, 50)) out.guests = n(j.guests, 1, 50);
  if (n(j.bedrooms, 1, 20)) out.bedrooms = n(j.bedrooms, 1, 20);
  if (n(j.budget, 500, 500000)) out.budget = n(j.budget, 500, 500000);
  if (j.pets === true) out.pets = true;
  if (Array.isArray(j.amenities)) { const a = j.amenities.filter(x => AMENITY_NAMES.includes(x)); if (a.length) out.amenities = a; }
  const today = istToday();
  if (/^\d{4}-\d{2}-\d{2}$/.test(j.from || '') && /^\d{4}-\d{2}-\d{2}$/.test(j.to || '')) {
    const f = new Date(j.from + 'T00:00:00Z'), t = new Date(j.to + 'T00:00:00Z');
    if (t > f && f >= today && (t - f) / 86400e3 <= 90 && (f - today) / 86400e3 <= 365) { out.from = j.from; out.to = j.to; }
  }
  return out;
}

async function guestFeePct(sql) {
  try { const v = Number(await require('./_rates').rateAt(sql, 'guest', '*')); return Number.isFinite(v) ? v : 5; } catch (e) { return 5; }
}

// Live homes that fit; free on the dates when dates are given.
async function search(sql, want, { relax = false } = {}) {
  // listings has no rating columns on the live database: the score is the
  // published reviews' average (listing_reviews), as the stay page shows it.
  // (Bug, 18 Dec 2026: rating/review_count were read from listings, which
  // failed on the live site, so Arya answered "I cannot search right now".)
  let rows;
  try {
    rows = await sql`
      SELECT l.id, l.property_name, l.city, l.area, l.property_type, l.bedrooms, l.max_guests, l.nightly_rate, l.cover_photo_url,
             rv.rating, COALESCE(rv.n, 0) AS review_count,
             l.amenities, l.pet_friendly, to_jsonb(l)->>'included_guests' AS included_guests
      FROM listings l
      LEFT JOIN LATERAL (
        SELECT COUNT(*) AS n,
               AVG((SELECT AVG(v) FROM unnest(ARRAY[r.hygiene, r.communication, r.services, r.value_rating, r.location]::numeric[]) AS v)) AS rating
        FROM listing_reviews r
        WHERE r.listing_id = l.id AND r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL
      ) rv ON true
      WHERE l.status = 'approved' AND COALESCE(l.listing_type, 'stay') = 'stay' AND l.nightly_rate > 0`;
  } catch (e) {
    // Without reviews (or a column that differs): homes still found, unrated.
    console.error('arya find: ratings left out:', e.message);
    rows = await sql`
      SELECT id, property_name, city, area, property_type, bedrooms, max_guests, nightly_rate, cover_photo_url, NULL::numeric AS rating, 0 AS review_count,
             amenities, to_jsonb(listings)->>'pet_friendly' AS pet_friendly, to_jsonb(listings)->>'included_guests' AS included_guests
      FROM listings
      WHERE status = 'approved' AND COALESCE(listing_type, 'stay') = 'stay' AND nightly_rate > 0`;
  }
  const fee = await guestFeePct(sql);
  let list = rows.map(r => {
    let am = r.amenities; if (typeof am === 'string') { try { am = JSON.parse(am); } catch (e) { am = []; } }
    return { ...r, amenities: Array.isArray(am) ? am : [], guestNightly: Math.round(Number(r.nightly_rate) * (1 + fee / 100)) };
  });
  const placeKey = String(want.place || '').toLowerCase();
  if (placeKey) list = list.filter(r => String(r.city || '').toLowerCase() === placeKey || String(r.area || '').toLowerCase() === placeKey);
  if (want.guests) list = list.filter(r => !r.max_guests || Number(r.max_guests) >= want.guests);
  if (want.bedrooms && !relax) list = list.filter(r => Number(r.bedrooms || 0) >= want.bedrooms);
  if (want.pets) list = list.filter(r => r.pet_friendly === true || r.pet_friendly === 'true');
  if (want.amenities && !relax) list = list.filter(r => want.amenities.every(a => r.amenities.includes(a)));
  if (want.budget && !relax) list = list.filter(r => r.guestNightly <= want.budget);
  if (want.from && want.to && list.length) {
    const ids = list.map(r => r.id);
    const busy = new Set();
    (await sql`SELECT DISTINCT listing_id FROM orders WHERE listing_id = ANY(${ids}) AND status = 'paid' AND room_id IS NULL AND arrival < ${want.to} AND departure > ${want.from}`).forEach(r => busy.add(Number(r.listing_id)));
    try { (await sql`SELECT DISTINCT listing_id FROM listing_blocked_dates WHERE listing_id = ANY(${ids}) AND room_id IS NULL AND start_date < ${want.to} AND end_date > ${want.from}`).forEach(r => busy.add(Number(r.listing_id))); } catch (e) {}
    try { (await sql`SELECT DISTINCT listing_id FROM booking_holds WHERE listing_id = ANY(${ids}) AND released IS NOT TRUE AND expires_at > now() AND arrival < ${want.to} AND departure > ${want.from}`).forEach(r => busy.add(Number(r.listing_id))); } catch (e) {}
    list = list.filter(r => !busy.has(Number(r.id)));
  }
  // Best first: rating (with enough reviews), then nearest the budget, then price.
  list.sort((a, b) => (Number(b.rating || 0) * Math.min(1, Number(b.review_count || 0) / 3)) - (Number(a.rating || 0) * Math.min(1, Number(a.review_count || 0) / 3))
    || (want.budget ? Math.abs(a.guestNightly - want.budget) - Math.abs(b.guestNightly - want.budget) : a.guestNightly - b.guestNightly));
  return list;
}

function card(r, want) {
  const nights = want.from && want.to ? Math.round((new Date(want.to) - new Date(want.from)) / 86400e3) : null;
  return {
    id: Number(r.id), name: String(r.property_name || ''), where: [r.area, r.city].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', '),
    type: r.property_type || '', bedrooms: Number(r.bedrooms) || null, sleeps: Number(r.max_guests) || null,
    nightly: r.guestNightly, total: null, priced: false, nights, included: Number(r.included_guests) || 2,
    rating: Number(r.review_count) > 0 && Number(r.rating) > 0 ? Math.round(Number(r.rating) * 10) / 10 : null, reviews: Number(r.review_count) || 0,
    photo: /^https:\/\//.test(String(r.cover_photo_url || '')) ? r.cover_photo_url : null,
    // The page opens this home with the dates and guests, at the booking box.
    open: { listing: Number(r.id), arrival: want.from || null, departure: want.to || null, guests: want.guests || null }
  };
}

// What Arya says: built from the facts, in full sentences.
function sentenceFor(want, count, relaxed) {
  const bits = [];
  if (want.bedrooms) bits.push(`${want.bedrooms === 1 ? 'one bedroom' : want.bedrooms + ' bedrooms'}`);
  const count_ = (a) => /^(private pool|kitchen|garden|balcony|hot tub|gym|bonfire area|workspace|crib|elevator|bbq)/i.test(a) ? 'a ' : '';
  (want.amenities || []).forEach(a => { const w = a.split(' / ')[0].toLowerCase().replace('wifi', 'Wi-Fi').replace('bbq', 'barbecue'); bits.push(count_(a) + w); });
  const pets = want.pets ? ' that welcome pets' : '';
  const where = want.place ? ` in ${want.place}` : '';
  const when = want.from ? ` free from ${fmtDay(want.from)} to ${fmtDay(want.to)}` : '';
  const who = want.guests ? ` for ${want.guests} guest${want.guests === 1 ? '' : 's'}` : '';
  const budget = want.budget ? `, up to ${inr(want.budget)} a night` : '';
  const what = (bits.length ? ' with ' + (bits.length > 1 ? bits.slice(0, -1).join(', ') + ' and ' + bits[bits.length - 1] : bits[0]) : '') + pets;
  if (relaxed) return `No home${where} matches everything you asked for. These are the closest${when}${who}; some may cost more or miss something on your list.`;
  return `I found ${count === 1 ? 'one home' : count + ' homes'}${what}${where}${when}${who}${budget}.`;
}

const HELP_LINE = 'For a booking problem, a refund or a question about Aerva’s policies, open Messages and ask me there. I can explain the rules and raise a request for you, with a request number.';

async function find(sql, text, { useAi = true } = {}) {
  const words = String(text || '').replace(/[<>]/g, '').trim().slice(0, 500);
  const places = await knownPlaces(sql);
  const cities = [...new Set(places.filter(p => p.kind === 'city').map(p => p.name))].slice(0, 6);
  const askMore = `Tell me where you would like to stay, your dates and how many of you are travelling. Aerva has homes in ${cities.join(', ') || 'a few cities'}.`;
  if (words.length < 2) return { reply: askMore, homes: [], want: {}, kind: 'ask' };
  const plain = readWords(words, places);
  // Not a search for a home: say where that is answered, list nothing.
  if (!looksLikeHomeSearch(words, plain) && /\b(refund|cancel|complain|issue|problem|charged|payment|policy|policies|rule|rules|payout|tds|commission|my booking|request)\b/i.test(words)) {
    return { reply: HELP_LINE, homes: [], want: {}, kind: 'help' };
  }
  const ai = useAi ? await readWithAi(sql, words, places) : null;
  // The plain reader's sure fields win; the AI fills only what it missed.
  const want = Object.assign({}, ai || {}, plain);
  const known = ['place', 'from', 'guests', 'bedrooms', 'budget', 'amenities', 'pets'].filter(k => want[k] !== undefined).length;
  // Nothing understood (a place Aerva does not have yet, or other words): ask, never guess.
  if (!known) return { reply: `I could not match that to a home on Aerva yet. ${askMore}`, homes: [], want: {}, kind: 'ask' };
  let list = await search(sql, want), relaxed = false;
  if (!list.length && (want.budget || want.amenities || want.bedrooms)) { list = await search(sql, want, { relax: true }); relaxed = list.length > 0; }
  // With dates, each home is priced exactly as the booking page prices it
  // (_pricing.js priceStay: extra guests, discounts, service fee and GST), and
  // a home the booking rules would refuse for those dates is left out.
  const homes = [];
  for (const r of list) {
    if (homes.length >= MAX_RESULTS) break;
    const c = card(r, want);
    if (want.from && want.to) {
      try {
        const P = require('./_pricing');
        const g = Math.max(1, Math.min(Number(r.max_guests) || 50, want.guests || 2));
        const q = await P.priceStay(sql, { listingId: Number(r.id), arrival: want.from, departure: want.to, guests: g, adults: g }, 0);
        if (!q || q.error || !q.detail) continue;
        const d = q.detail;
        c.total = Math.round(Number(d.subtotal || 0) + Number(d.guestServiceFee || 0) + Number(d.gst || 0));
        c.priced = true;
      } catch (e) { continue; }
    }
    homes.push(c);
  }
  let reply;
  if (homes.length) {
    reply = sentenceFor(want, homes.length, relaxed);
    if (!want.from) reply += ' Tell me your dates and I will check they are free.';
    reply += ' Tap a home to open it with your details, ready to book.';
  } else {
    const others = cities.filter(c => c !== want.place).slice(0, 3);
    reply = want.place
      ? `I could not find a home in ${want.place}${want.from ? ` free from ${fmtDay(want.from)} to ${fmtDay(want.to)}` : ''}${want.guests ? ` for ${want.guests} guest${want.guests === 1 ? '' : 's'}` : ''}. ${want.from ? 'Try other dates' : (want.guests ? 'Try fewer guests, or book two homes side by side' : 'Try changing what you asked for')}${others.length ? `, or ask me about ${others.join(', ')}` : ''}.`
      : `I could not find a home for that. ${askMore}`;
  }
  return { reply, homes, kind: 'homes', want: { place: want.place || null, from: want.from || null, to: want.to || null, guests: want.guests || null, bedrooms: want.bedrooms || null, budget: want.budget || null, pets: !!want.pets, amenities: want.amenities || [] } };
}

module.exports = { find, readWords, looksLikeHomeSearch, knownPlaces, checkFields, PER_IP_HOUR };
