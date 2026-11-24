// /api/_nearby.js — "Nearby": things to do and getting around, for a
// listing. Not an endpoint (get-listings.js ?nearby=<listingId>).
//
// THE OWNER'S ASK (9 Nov 2026): what can be done in and around the
// property's city, and public transport (metro, trains, buses), taxis and
// airports — from a FREE source, each with a link to a third-party page.
// Aerva has no responsibility of any kind for third parties (fraud,
// violence or any other situation): before any third-party link opens,
// the guest is shown that and agrees, and the agreement is recorded
// (recordConsent; aerva.js aervaOpenThirdParty).
//
// SOURCE: OpenStreetMap, through the public Overpass API — free, no key,
// ODbL licence (credit shown: "© OpenStreetMap contributors"). One query
// per listing, kept for CACHE_DAYS (listing moved → asked again); a failed
// ask is not retried for RETRY_MINUTES, and the last good answer is kept.
// Links: the place's own website or Wikipedia page when OpenStreetMap has
// one, else its OpenStreetMap page; directions open Google Maps (no key).

// The public Overpass servers are busy and often answer 429 or 504 (owner,
// 24 Nov 2026: "Nearby places could not be loaded just now"). So the ask
// goes to the next server when one refuses or is slow; the first answer
// wins. OVERPASS_URL, when set, is tried first.
const OVERPASS_URLS = [process.env.OVERPASS_URL, 'https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.private.coffee/api/interpreter'].filter((u, i, a) => u && a.indexOf(u) === i);
const OVERPASS_URL = OVERPASS_URLS[0];
const CACHE_DAYS = 30;
// After a failure, asked again this soon (was 60 minutes: one busy moment
// left a listing with no Nearby for an hour).
const RETRY_MINUTES = 3;
const THINGS_RADIUS_M = 8000, TRANSPORT_RADIUS_M = 6000, LOCAL_RADIUS_M = 3000, AIRPORT_RADIUS_M = 80000;
// Owner, 24 Nov 2026: "Map should show nearby restaurants, Train, bus stop".
const FOOD_RADIUS_M = 1500, BUS_STOP_RADIUS_M = 800, MAX_FOOD = 10;
const MAX_THINGS = 14;
const ATTRIBUTION = 'Places: © OpenStreetMap contributors (ODbL)';
// The richer details (owner, 23 Nov 2026: "things to do around should
// capture some information from source free that will help user explore"):
// a short description, two lines and a photo from Wikipedia, and a short
// introduction to the city from Wikivoyage. Both free, no key, CC BY-SA.
const WIKI_ATTRIBUTION = 'Descriptions and photos: Wikipedia and Wikivoyage (CC BY-SA)';
// Bumped when the shape of a cached answer changes: an older one is asked
// again, so every listing gets the richer details within a day of use.
const DATA_VERSION = 5;   // 5: malls (24 Nov 2026)
// (was 4)   // 3: food, bus stops; 4: essentials — hospital, pharmacy, ATM, grocery (24 Nov 2026)
const WIKI_TIMEOUT_MS = 6000;

function km(aLat, aLng, bLat, bLng) {
  const R = 6371, rad = (d) => d * Math.PI / 180;
  const dLat = rad(bLat - aLat), dLng = rad(bLng - aLng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(x)) * 10) / 10;
}
const httpUrl = (u) => { const s = String(u || '').trim(); return /^https?:\/\/[^\s"'<>]+$/i.test(s) ? s : null; };

// Two asks, not one (owner, 24 Nov 2026: "No restaurants shown"). The
// close-by one — food, bus stops, stations, taxis — is small and quick; the
// wide one — things to do within 8 km and airports within 80 km — is what
// times out on a busy public server. Asked separately, a slow wide ask no
// longer takes the restaurants and bus stops down with it.
function queryLocal(lat, lng) {
  const at = (r) => `(around:${r},${lat},${lng})`;
  return `[out:json][timeout:15];(
  nwr${at(FOOD_RADIUS_M)}["amenity"~"^(restaurant|cafe|fast_food)$"]["name"];
  node${at(BUS_STOP_RADIUS_M)}["highway"="bus_stop"];
  nwr${at(TRANSPORT_RADIUS_M)}["railway"~"^(station|halt)$"]["name"];
  nwr${at(TRANSPORT_RADIUS_M)}["station"~"^(subway|light_rail)$"]["name"];
  nwr${at(LOCAL_RADIUS_M)}["amenity"~"^(bus_station|taxi)$"];
  nwr${at(LOCAL_RADIUS_M)}["amenity"~"^(hospital|clinic|pharmacy|atm)$"];
  nwr${at(LOCAL_RADIUS_M)}["shop"~"^(supermarket|convenience)$"]["name"];
  nwr${at(TRANSPORT_RADIUS_M)}["shop"~"^(mall|department_store)$"]["name"];
);out center tags 300;`;
}
function queryWide(lat, lng) {
  const at = (r) => `(around:${r},${lat},${lng})`;
  return `[out:json][timeout:25];(
  nwr${at(THINGS_RADIUS_M)}["tourism"~"^(attraction|museum|viewpoint|zoo|theme_park|gallery|aquarium)$"]["name"];
  nwr${at(THINGS_RADIUS_M)}["historic"~"^(monument|fort|castle|ruins|memorial|archaeological_site|palace)$"]["name"];
  nwr${at(THINGS_RADIUS_M)}["leisure"~"^(park|nature_reserve|water_park|garden)$"]["name"];
  nwr${at(THINGS_RADIUS_M)}["natural"~"^(beach|peak|waterfall)$"]["name"];
  nwr${at(THINGS_RADIUS_M)}["amenity"="place_of_worship"]["wikipedia"]["name"];
  nw${at(AIRPORT_RADIUS_M)}["aeroway"="aerodrome"]["iata"]["name"];
);out center tags 300;`;
}
// Kept for anything that still asks for the one query.
function query(lat, lng) { return queryLocal(lat, lng); }

const THING_LABEL = {
  attraction: 'Attraction', museum: 'Museum', viewpoint: 'Viewpoint', zoo: 'Zoo', theme_park: 'Theme park', gallery: 'Art gallery', aquarium: 'Aquarium',
  monument: 'Monument', fort: 'Fort', castle: 'Castle', ruins: 'Ruins', memorial: 'Memorial', archaeological_site: 'Heritage site', palace: 'Palace',
  park: 'Park', nature_reserve: 'Nature reserve', water_park: 'Water park', garden: 'Garden', beach: 'Beach', peak: 'Hill or peak', waterfall: 'Waterfall',
  place_of_worship: 'Place of worship'
};

// Turns Overpass elements into the two lists, nearest first.
function build(lat, lng, elements) {
  const things = [], food = [], essentials = [], transport = { metro: [], train: [], bus: [], taxi: [], airport: [] };
  const seen = new Set();
  for (const e of elements || []) {
    const t = e.tags || {};
    const pLat = Number(e.lat != null ? e.lat : e.center && e.center.lat);
    const pLng = Number(e.lon != null ? e.lon : e.center && e.center.lon);
    if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) continue;
    const name = String(t['name:en'] || t.name || '').trim().slice(0, 120);
    const dist = km(lat, lng, pLat, pLng);
    const wiki = typeof t.wikipedia === 'string' && /^[a-z-]{2,10}:.+/.test(t.wikipedia)
      ? `https://${t.wikipedia.split(':')[0]}.wikipedia.org/wiki/${encodeURIComponent(t.wikipedia.split(':').slice(1).join(':').replace(/ /g, '_'))}` : null;
    const link = httpUrl(t.website) || httpUrl(t['contact:website']) || wiki || `https://www.openstreetmap.org/${e.type}/${e.id}`;
    const linkKind = httpUrl(t.website) || httpUrl(t['contact:website']) ? 'Official site' : wiki ? 'Wikipedia' : 'OpenStreetMap';
    const item = { name, km: dist, lat: pLat, lng: pLng, link, linkKind, source: 'osm' };
    // What OpenStreetMap already says that helps a visit: opening hours,
    // and whether entry is free. Kept only when it reads as plain text.
    const hours = typeof t.opening_hours === 'string' ? t.opening_hours.trim().slice(0, 80) : '';
    if (hours && !/[<>]/.test(hours)) item.hours = hours;
    if (t.fee === 'no') item.entry = 'Free entry';
    else if (t.fee === 'yes' || typeof t.charge === 'string') item.entry = 'Entry fee';
    // Where to look for the description (enrich, below).
    if (typeof t.wikipedia === 'string' && /^[a-z-]{2,10}:.+/.test(t.wikipedia)) item._wiki = { lang: t.wikipedia.split(':')[0], title: t.wikipedia.split(':').slice(1).join(':') };
    if (typeof t.wikidata === 'string' && /^Q\d+$/.test(t.wikidata)) item._wikidata = t.wikidata;
    if (t.aeroway === 'aerodrome') { transport.airport.push({ ...item, label: `Airport${t.iata ? ' (' + t.iata + ')' : ''}` }); continue; }
    if (t.station === 'subway' || t.station === 'light_rail' || t.subway === 'yes' || /metro/i.test(t.network || '') || /metro/i.test(t.operator || '')) {
      if (name) transport.metro.push({ ...item, label: 'Metro station' }); continue;
    }
    if (t.railway === 'station' || t.railway === 'halt') { if (name) transport.train.push({ ...item, label: 'Railway station' }); continue; }
    if (t.amenity === 'bus_station') { transport.bus.push({ ...item, name: name || 'Bus station', label: 'Bus station' }); continue; }
    if (t.highway === 'bus_stop') { transport.bus.push({ ...item, name: name || 'Bus stop', label: 'Bus stop' }); continue; }
    // Essentials (owner, 24 Nov 2026: "restaurants, landmarks and other
    // important things in the map"): a hospital, a chemist, cash, groceries.
    const ess = t.amenity === 'hospital' ? 'Hospital' : t.amenity === 'clinic' ? 'Clinic' : t.amenity === 'pharmacy' ? 'Pharmacy'
      : t.amenity === 'atm' ? 'ATM' : t.shop === 'mall' ? 'Mall' : t.shop === 'department_store' ? 'Mall'
      : t.shop === 'supermarket' ? 'Supermarket' : t.shop === 'convenience' ? 'Grocery' : '';
    if (ess) {
      if (!name && !/ATM|Pharmacy|Hospital/.test(ess)) continue;
      const brand = t.operator || t.brand || '';
      essentials.push({ ...item, name: name || (brand ? brand + ' ' + ess : ess), label: ess, kind: ess === 'Clinic' ? 'Hospital' : ess === 'Supermarket' ? 'Grocery' : ess });
      continue;
    }
    if (t.amenity === 'restaurant' || t.amenity === 'cafe' || t.amenity === 'fast_food') {
      if (!name) continue;
      const cuisine = typeof t.cuisine === 'string' ? t.cuisine.split(';')[0].replace(/_/g, ' ').trim() : '';
      const kindLabel = t.amenity === 'cafe' ? 'Café' : t.amenity === 'fast_food' ? 'Quick bite' : 'Restaurant';
      food.push({ ...item, label: cuisine ? `${kindLabel} · ${cuisine.charAt(0).toUpperCase() + cuisine.slice(1)}` : kindLabel });
      continue;
    }
    if (t.amenity === 'taxi') { transport.taxi.push({ ...item, name: name || 'Taxi stand', label: 'Taxi stand' }); continue; }
    if (!name) continue;
    const kind = t.tourism || t.historic || t.leisure || t.natural || t.amenity;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    // Places with their own page come first among those at a similar distance.
    things.push({ ...item, label: THING_LABEL[kind] || 'Place', rank: dist - (wiki || httpUrl(t.website) ? 1.5 : 0) });
  }
  things.sort((a, b) => a.rank - b.rank);
  const near = (list, n) => list.sort((a, b) => a.km - b.km).filter((x, i, arr) => arr.findIndex(y => y.name === x.name) === i).slice(0, n);
  return {
    v: DATA_VERSION,
    things: things.slice(0, MAX_THINGS).map(({ rank, ...x }) => x),
    food: near(food, MAX_FOOD).map(({ _wiki, _wikidata, ...x }) => x),
    // The nearest two of each kind, so one busy street of ATMs does not hide the hospital.
    essentials: ['Hospital', 'Pharmacy', 'ATM', 'Grocery', 'Mall'].flatMap(k => near(essentials.filter(x => x.kind === k), 2)).map(({ _wiki, _wikidata, kind, ...x }) => x),
    transport: { metro: near(transport.metro, 3), train: near(transport.train, 2), bus: near(transport.bus, 3), taxi: near(transport.taxi, 2), airport: near(transport.airport, 2) },
    // Ride-hailing apps: the guest's own app, picked up at the property.
    taxiApps: [
      { name: 'Uber', link: `https://m.uber.com/ul/?action=setPickup&pickup[latitude]=${lat}&pickup[longitude]=${lng}` },
      { name: 'Ola', link: 'https://www.olacabs.com/' },
      { name: 'Rapido', link: 'https://www.rapido.bike/' }
    ],
    attribution: ATTRIBUTION
  };
}

async function fetchOverpassFrom(url, body, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Aerva/1.0 (+https://aerva.in; hello@aerva.in)' }, body });
    if (!r.ok) throw new Error(`Overpass ${r.status} at ${new URL(url).hostname}`);
    const j = await r.json();
    if (!Array.isArray(j.elements)) throw new Error(`Overpass gave no places at ${new URL(url).hostname}`);
    return j.elements;
  } finally { clearTimeout(timer); }
}
// One ask, each server in turn, within the time given.
async function askServers(q, budgetMs, perServerMs) {
  const body = 'data=' + encodeURIComponent(q);
  const started = Date.now(), errors = [];
  for (const url of OVERPASS_URLS) {
    const left = budgetMs - (Date.now() - started);
    if (left < 2500) break;
    try { return await fetchOverpassFrom(url, body, Math.min(perServerMs, left)); }
    catch (err) { errors.push(err.name === 'AbortError' ? `timed out at ${new URL(url).hostname}` : err.message); }
  }
  throw Object.assign(new Error('No map server answered: ' + errors.join('; ')), { tried: errors });
}
// Both asks at once. Succeeds when either answers; says which did not.
async function fetchOverpass(lat, lng) {
  const [local, wide] = await Promise.allSettled([
    askServers(queryLocal(lat, lng), 24000, 9000),
    askServers(queryWide(lat, lng), 26000, 13000)
  ]);
  if (local.status === 'rejected' && wide.status === 'rejected') {
    throw Object.assign(new Error(local.reason.message), { tried: [].concat(local.reason.tried || [], wide.reason.tried || []) });
  }
  const elements = [].concat(local.status === 'fulfilled' ? local.value : [], wide.status === 'fulfilled' ? wide.value : []);
  elements._partial = local.status === 'rejected' ? 'local' : wide.status === 'rejected' ? 'wide' : null;
  return elements;
}

// ---- Richer details from Wikipedia and Wikivoyage (free, no key) ----
// Best effort: whatever fails or is slow is simply left out, and the list
// of places stands as it was. One or two calls per language, not one per
// place, and only when the listing's places are asked again (CACHE_DAYS).
async function getJson(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), WIKI_TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'Aerva/1.0 (+https://aerva.in; hello@aerva.in)', 'Accept': 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(timer); }
}
const plain = (t, max) => {
  let s = String(t || '').replace(/\s+/g, ' ').replace(/\s*\([^()]*\)/g, '').trim();   // "(Marathi: …)" asides out
  if (s.length > max) s = s.slice(0, max).replace(/\s+\S*$/, '') + '…';
  return /[<>]/.test(s) ? '' : s;
};
// Only Wikimedia's own image server: nothing else can reach a guest's page.
const wikiImage = (u) => (typeof u === 'string' && /^https:\/\/upload\.wikimedia\.org\/[^\s"'<>]+$/.test(u)) ? u : null;

// { lang: [titles] } → { 'lang:Title as asked': { about, blurb, photo, url } }
async function wikiSummaries(host, lang, titles) {
  const out = {};
  for (let i = 0; i < titles.length; i += 20) {
    const batch = titles.slice(i, i + 20);
    const url = `https://${lang}.${host}/w/api.php?action=query&format=json&formatversion=2&redirects=1` +
      `&prop=extracts%7Cpageimages%7Cdescription&exintro=1&explaintext=1&exsentences=2&exlimit=20&piprop=thumbnail&pithumbsize=480&pilimit=20` +
      `&titles=${encodeURIComponent(batch.join('|'))}`;
    let j;
    try { j = await getJson(url); } catch (e) { continue; }
    const q = (j && j.query) || {};
    // Follow the asked title through normalisation and redirects.
    const step = {};
    (q.normalized || []).forEach(n => { step[n.from] = n.to; });
    (q.redirects || []).forEach(n => { step[n.from] = n.to; });
    const byTitle = {};
    (q.pages || []).forEach(p => { if (!p.missing && p.title) byTitle[p.title] = p; });
    for (const asked of batch) {
      let t = asked, hops = 0;
      while (step[t] && hops++ < 4) t = step[t];
      const p = byTitle[t];
      if (!p) continue;
      const about = plain(p.extract, 280);
      if (/may refer to/i.test(about)) continue;                        // a disambiguation page
      out[lang + ':' + asked] = {
        about, blurb: plain(p.description, 90),
        photo: wikiImage(p.thumbnail && p.thumbnail.source),
        url: `https://${lang}.${host}/wiki/${encodeURIComponent(p.title.replace(/ /g, '_'))}`
      };
    }
  }
  return out;
}

// Adds about / blurb / photo to the things to do, and a short introduction
// to the city. Never throws.
async function enrich(data, city) {
  try {
    const things = data.things || [];
    // A place known to Wikidata but with no Wikipedia tag: its English page.
    const needIds = things.filter(x => !x._wiki && x._wikidata).map(x => x._wikidata).slice(0, 50);
    if (needIds.length) {
      try {
        const j = await getJson(`https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&props=sitelinks&sitefilter=enwiki&ids=${needIds.join('|')}`);
        things.forEach(x => {
          const e = !x._wiki && x._wikidata && j && j.entities && j.entities[x._wikidata];
          const title = e && e.sitelinks && e.sitelinks.enwiki && e.sitelinks.enwiki.title;
          if (title) x._wiki = { lang: 'en', title };
        });
      } catch (e) { /* left without */ }
    }
    const byLang = {};
    things.forEach(x => { if (x._wiki) (byLang[x._wiki.lang] = byLang[x._wiki.lang] || []).push(x._wiki.title); });
    for (const lang of Object.keys(byLang).slice(0, 4)) {
      if (!/^[a-z-]{2,10}$/.test(lang)) continue;
      const got = await wikiSummaries('wikipedia.org', lang, [...new Set(byLang[lang])]);
      things.forEach(x => {
        const g = x._wiki && x._wiki.lang === lang && got[lang + ':' + x._wiki.title];
        if (!g) return;
        if (g.about) x.about = g.about;
        if (g.blurb) x.blurb = g.blurb;
        if (g.photo) x.photo = g.photo;
        if (x.linkKind === 'OpenStreetMap') { x.link = g.url; x.linkKind = 'Wikipedia'; }
      });
    }
    // The city, from Wikivoyage (the free travel guide).
    const c = String(city || '').split(',')[0].trim();
    if (c && c.length <= 60) {
      const got = await wikiSummaries('wikivoyage.org', 'en', [c]);
      const g = got['en:' + c];
      if (g && g.about) data.cityIntro = { name: c, text: plain(g.about, 360), link: g.url };
    }
    if (things.some(x => x.about || x.photo) || data.cityIntro) data.attribution = ATTRIBUTION + ' · ' + WIKI_ATTRIBUTION;
  } catch (e) { /* the places stand as they are */ }
  (data.things || []).forEach(x => { delete x._wiki; delete x._wikidata; });
  return data;
}

// The listing's nearby places, from the cache or freshly asked.
async function nearbyFor(sql, listingId) {
  const l = (await sql`SELECT id, latitude, longitude, city FROM listings WHERE id = ${Number(listingId) || 0} AND status = 'approved'`)[0];
  if (!l) return { error: 'Listing not found.', status: 404 };
  const lat = Number(l.latitude), lng = Number(l.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (!lat && !lng)) return { listingId: l.id, city: l.city || null, things: [], transport: {}, taxiApps: [], attribution: ATTRIBUTION, noLocation: true };
  let cached = null;
  try { cached = (await sql`SELECT * FROM nearby_places WHERE listing_id = ${l.id}`)[0] || null; }
  catch (err) { if (err && err.code === '42P01') return { listingId: l.id, city: l.city || null, things: [], transport: {}, taxiApps: [], attribution: ATTRIBUTION, notReady: true }; throw err; }
  const sameSpot = cached && Math.abs(Number(cached.lat) - lat) < 1e-4 && Math.abs(Number(cached.lng) - lng) < 1e-4;
  const fresh = sameSpot && cached.data && cached.data.v === DATA_VERSION && cached.fetched_at && Date.now() - new Date(cached.fetched_at).getTime() < CACHE_DAYS * 86400e3;
  const waiting = cached && cached.failed_at && Date.now() - new Date(cached.failed_at).getTime() < RETRY_MINUTES * 60e3;
  let why = null;
  if (!fresh && !waiting) {
    try {
      const els = await fetchOverpass(lat, lng);
      const data = await enrich(build(lat, lng, els), l.city);
      // Half an answer is kept for a day only, so the other half is asked again soon.
      if (els._partial) data.partial = els._partial;
      const at = data.partial ? new Date(Date.now() - (CACHE_DAYS - 1) * 86400e3).toISOString() : new Date().toISOString();
      await sql`INSERT INTO nearby_places (listing_id, lat, lng, data, fetched_at, failed_at) VALUES (${l.id}, ${lat}, ${lng}, ${JSON.stringify(data)}::jsonb, ${at}, NULL)
                ON CONFLICT (listing_id) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, data = EXCLUDED.data, fetched_at = EXCLUDED.fetched_at, failed_at = NULL`;
      return { listingId: l.id, city: l.city || null, ...data };
    } catch (err) {
      console.error('nearby places not fetched:', l.id, err.message);
      why = String(err.message || err).slice(0, 400);
      try {
        await sql`INSERT INTO nearby_places (listing_id, lat, lng, failed_at) VALUES (${l.id}, ${lat}, ${lng}, now())
                  ON CONFLICT (listing_id) DO UPDATE SET failed_at = now()`;
      } catch (e) { /* none */ }
    }
  }
  if (cached && cached.data) return { listingId: l.id, city: l.city || null, ...cached.data, stale: !fresh };
  // What the map servers said, so a failure can be looked into (no secrets in it).
  return { listingId: l.id, city: l.city || null, things: [], transport: {}, taxiApps: build(lat, lng, []).taxiApps, attribution: ATTRIBUTION, unavailable: true,
           why: why || (waiting ? `The map servers did not answer at ${new Date(cached.failed_at).toISOString()}; asked again after ${RETRY_MINUTES} minutes.` : null) };
}

// The guest agreed to the third-party notice before a link opened. Never throws.
async function recordConsent(sql, { guestId = null, ip = null, listingId, item, link, kind }) {
  try {
    await require('./_audit-log').logAudit(sql, { action: 'third_party_link_consent', success: true, actorType: 'guest', actorIdentifier: guestId ? String(guestId) : ('anon:' + (ip || 'unknown')),
      targetType: 'listing', targetId: Number(listingId) || null,
      metadata: { item: String(item || '').slice(0, 160), link: String(link || '').slice(0, 500), kind: String(kind || '').slice(0, 40), ip: ip || null,
        notice: 'Third-party place or service: Aerva does not own, check or run it and is not responsible for anything that happens there, including fraud, violence, injury or loss.' } });
    return true;
  } catch (e) { return false; }
}

// SAVED WHEN A HOME GOES LIVE (owner, 24 Nov 2026: "As soon as listing is
// created then only it should check if data is already there, if not then
// only fetch"). Called once, when a listing is approved (approve-listing.js
// applyDecision): nearbyFor answers from the saved set when one exists for
// this spot, and only asks OpenStreetMap when there is none; the city's
// guide for Arya likewise (_city-guide.js reads city_guides first). Not on
// a schedule. Runs after the reply has been sent where the platform allows
// (Vercel's waitUntil), so approving is not slower; failures are only logged.
async function warmListing(sql, listingId) {
  const out = { listingId: Number(listingId) };
  try {
    const l = (await sql`SELECT id, city, latitude, longitude, COALESCE(listing_type, 'stay') AS listing_type FROM listings WHERE id = ${Number(listingId) || 0} AND status = 'approved'`)[0];
    if (!l || l.listing_type !== 'stay') return { ...out, skipped: true };
    const r = await nearbyFor(sql, l.id);
    out.places = r && !r.unavailable && !r.noLocation ? (r.stale ? 'saved before (refreshing next time)' : 'ready') : 'not fetched';
    if (l.city && String(l.city).trim()) {
      const g = await require('./_city-guide').cityGuide(String(l.city).trim(), sql, { fetch: true });
      out.cityGuide = g && (g.about || (g.things || []).length) ? 'ready' : 'nothing found';
    }
  } catch (e) { out.error = e.message; console.error('warmListing failed:', listingId, e.message); }
  return out;
}
function warmAfterResponse(sql, listingId) {
  const p = warmListing(sql, listingId);
  try {
    const ctx = globalThis[Symbol.for('@vercel/request-context')];
    const w = ctx && ctx.get && ctx.get();
    if (w && typeof w.waitUntil === 'function') { w.waitUntil(p); return null; }
  } catch (e) { /* not on Vercel: it simply runs */ }
  return p;
}

module.exports = { warmListing, warmAfterResponse, nearbyFor, recordConsent, build, query, queryLocal, queryWide, fetchOverpass, enrich, ATTRIBUTION, DATA_VERSION, OVERPASS_URLS, wikiSummaries, getJson, plain };
