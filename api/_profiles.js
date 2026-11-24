// /api/_profiles.js
// One profile per account. A host is a guest account with a hosts row
// (guests.host_id), so there is no separate "host profile" to keep in
// step with a "guest profile" — the same person, seen from either side.
// Not an API endpoint itself; the leading underscore tells Vercel that.
//
// Three parts, in the order they are shown:
//   1. Get to know them — work, hobbies, and the answers below.
//   2. Where they have been with Aerva — cities they have stayed in, or
//      hosted in.
//   3. What others have said about them — published reviews only.
//
// WHO CAN SEE IT
// Their own profile: always, and editable.
// Someone else's: only once the two are on a confirmed booking together,
// in either direction — a guest may read their host's profile, and a host
// their guest's. Before that there is no relationship, and a profile is
// not a public page.

const { GUEST_FACTORS, REVIEW_FACTORS, reviewScore } = require('./_tiers');
const { DEFAULT_TIMEZONE } = require('./_timezones');

// Asked of everyone, host or guest. Kept short deliberately: a long form
// gets abandoned, and four answers is already more than most people write.
// Answers are stored by id in guests.profile_about, so re-wording a
// question here never orphans what somebody wrote.
const PROFILE_QUESTIONS = [
  { id: 'travel_style',   label: 'How I like to travel',        placeholder: 'Slow mornings, long drives, one bag…' },
  { id: 'favourite_place',label: 'A place that stayed with me',  placeholder: 'Somewhere you still think about.' },
  { id: 'ideal_weekend',  label: 'My ideal weekend',             placeholder: 'What a good Saturday looks like.' },
  { id: 'surprising',     label: 'Something people are surprised to learn about me', placeholder: 'One line is plenty.' },
  { id: 'about_me',       label: 'About me',                     placeholder: 'A few lines: who you are and what you enjoy.' }  // required for co-hosts (_cohosts.js)
];

const FIELD_MAX = 400;

// ---- My taste (owner, 24 Nov 2026) ----
// Hobbies to pick (and their own to add), something weird about them, what
// they fear the most and what motivates them. Kept in profile_about.taste,
// so no new column. Who sees it is the person's choice (share):
//   'private' (default) — only them; Aerva still uses it for suggestions.
//   'booked'  — the hosts they book with, and the guests who book with them.
//   'public'  — anyone who can open their profile (a host's public profile).
// Their fear is shown only when they also tick shareFear.
const HOBBIES = [
  ['trekking', '🥾', 'Trekking'], ['photography', '📷', 'Photography'], ['food', '🍛', 'Food & cooking'],
  ['history', '🏰', 'History & forts'], ['ghosts', '👻', 'Ghost stories'], ['wildlife', '🐅', 'Wildlife'],
  ['beaches', '🏖', 'Beaches'], ['mountains', '⛰', 'Mountains'], ['yoga', '🧘', 'Yoga & wellness'],
  ['music', '🎵', 'Music'], ['art', '🎨', 'Art'], ['reading', '📚', 'Reading'], ['stargazing', '✨', 'Stargazing'],
  ['cricket', '🏏', 'Cricket'], ['roadtrips', '🚗', 'Road trips'], ['festivals', '🪔', 'Festivals'],
  ['adventure', '🪂', 'Adventure sports'], ['spirituality', '🕉', 'Spirituality'], ['birdwatching', '🐦', 'Birdwatching'],
  ['cycling', '🚲', 'Cycling']
].map(([id, icon, label]) => ({ id, icon, label }));
const FEARS = ['Heights', 'Deep water', 'Snakes', 'The dark', 'Ghosts', 'Spiders', 'Flying', 'Crowds'];
const TASTE_SHARE = ['private', 'booked', 'public'];
const TASTE_MAX_HOBBIES = 24, OWN_HOBBY_MAX = 40, TASTE_TEXT_MAX = 200;

function sanitizeTaste(t) {
  const x = t && typeof t === 'object' ? t : {};
  const line = (v, max) => String(v == null ? '' : v).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
  const seen = new Set(); const hobbies = [];
  (Array.isArray(x.hobbies) ? x.hobbies : []).forEach(h => {
    const v = line(h, OWN_HOBBY_MAX); const k = v.toLowerCase();
    if (v && !seen.has(k) && hobbies.length < TASTE_MAX_HOBBIES) { seen.add(k); hobbies.push(v); }
  });
  const out = {
    hobbies,
    weird: line(x.weird, TASTE_TEXT_MAX) || null,
    motivation: line(x.motivation, TASTE_TEXT_MAX) || null,
    fear: line(x.fear, 60) || null,
    share: TASTE_SHARE.includes(x.share) ? x.share : 'private',
    shareFear: x.shareFear === true
  };
  return out;
}
// A hobby is stored by its label (so their own words read back as typed);
// a preset one also carries its id, for matching.
function hobbyId(label) {
  const h = HOBBIES.find(o => o.label.toLowerCase() === String(label).toLowerCase() || o.id === String(label).toLowerCase());
  return h ? h.id : null;
}
// What a viewer may see. viewer: 'own' | 'booked' | 'public'.
function visibleTaste(profileAbout, viewer) {
  const raw = profileAbout && typeof profileAbout === 'object' ? profileAbout.taste : null;
  if (!raw) return null;
  const t = sanitizeTaste(raw);
  if (viewer === 'own') return t;
  const ok = viewer === 'booked' ? (t.share === 'booked' || t.share === 'public') : t.share === 'public';
  if (!ok) return null;
  const out = { hobbies: t.hobbies.map(l => { const h = HOBBIES.find(o => o.id === hobbyId(l)); return { label: l, icon: h ? h.icon : '•', id: h ? h.id : null }; }),
    weird: t.weird, motivation: t.motivation, fear: t.shareFear ? t.fear : null };
  return (out.hobbies.length || out.weird || out.motivation || out.fear) ? out : null;
}
// Hobbies two people share, by preset id or the same words.
function hobbiesInCommon(aboutA, aboutB) {
  const a = sanitizeTaste(aboutA && aboutA.taste).hobbies, b = sanitizeTaste(aboutB && aboutB.taste).hobbies;
  const key = (l) => hobbyId(l) || String(l).toLowerCase();
  const bk = new Set(b.map(key));
  return a.filter(l => bk.has(key(l))).map(l => { const h = HOBBIES.find(o => o.id === hobbyId(l)); return { label: h ? h.label : l, icon: h ? h.icon : '•' }; });
}

// ---- Privacy (Account Settings → Privacy) ----
// Each is ON unless its owner switched it off; stored as the switched-off
// ones in guests.privacy_settings, so a profile nobody has touched looks
// exactly as it always has.
//   'browse' — the host profile anyone signed in can open from "Hosted by"
//              on a listing, before any booking (get-listings ?hostProfile).
//   'booked' — the profile the other side sees once you share a booking.
// A guest who has booked with a host still sees the host's full profile:
// they are about to stay in that person's home.
const PRIVACY_OPTIONS = [
  { id: 'show_photo',          scope: 'browse', hostOnly: true,  label: 'Your photo',                         hint: 'Off: your initial is shown instead.' },
  { id: 'show_about',          scope: 'browse', hostOnly: true,  label: 'Your "Get to know me" answers',      hint: 'Your work, hobbies and answers.' },
  { id: 'show_member_since',   scope: 'browse', hostOnly: true,  label: 'The year you joined Aerva',          hint: '' },
  { id: 'show_hosting_cities', scope: 'browse', hostOnly: true,  label: 'The cities you host in',             hint: '' },
  { id: 'show_other_listings', scope: 'browse', hostOnly: true,  label: 'Your other homes and experiences',   hint: 'Off: only the home a guest came from is listed. Reviews of all your homes still show.' },
  { id: 'show_travels',        scope: 'booked', hostOnly: false, label: "Places you've travelled with Aerva", hint: 'Cities only, never dates. Shown to the people you book with or host.' },
  { id: 'offers_email',        scope: 'email',  hostOnly: false, label: 'Offers from Aerva by email',         hint: 'About once a quarter. Emails about your bookings always come.' }
];

// Every option as true/false, from the stored object (or nothing).
function privacyOf(stored) {
  const s = stored && typeof stored === 'object' ? stored : {};
  const out = {};
  PRIVACY_OPTIONS.forEach(o => { out[o.id] = s[o.id] !== false; });
  return out;
}

// Only known options, only booleans: exactly what should be stored.
function sanitizePrivacy(body) {
  const incoming = body && typeof body === 'object' ? body : {};
  const out = {};
  PRIVACY_OPTIONS.forEach(o => { if (incoming[o.id] === false) out[o.id] = false; });
  return out;
}

// One account's settings. Before the database update adds the column,
// everything reads as ON — today's behaviour — rather than failing.
async function readPrivacy(sql, guestId) {
  if (!guestId) return privacyOf(null);
  try {
    const rows = await sql`SELECT privacy_settings FROM guests WHERE id = ${guestId}`;
    return privacyOf(rows[0] && rows[0].privacy_settings);
  } catch (err) {
    return privacyOf(null);
  }
}

// Trims, caps length, and keeps only answers to questions that still
// exist. Returns exactly what should be written — never the raw input.
function sanitizeProfileInput(body) {
  const text = (v) => {
    const t = String(v == null ? '' : v).trim();
    return t ? t.slice(0, FIELD_MAX) : null;
  };
  const about = {};
  const incoming = (body && body.about && typeof body.about === 'object') ? body.about : {};
  PROFILE_QUESTIONS.forEach(q => {
    const answer = text(incoming[q.id]);
    if (answer) about[q.id] = answer;
  });
  if (body && body.taste && typeof body.taste === 'object') about.taste = sanitizeTaste(body.taste);
  return {
    work: text(body && body.work),
    hobbies: text(body && body.hobbies),
    about
  };
}

// The answered questions, in the order they are asked, with their current
// wording. An unanswered question is simply absent.
function answeredQuestions(profileAbout) {
  const about = profileAbout && typeof profileAbout === 'object' ? profileAbout : {};
  return PROFILE_QUESTIONS
    .filter(q => about[q.id])
    .map(q => ({ id: q.id, label: q.label, answer: String(about[q.id]) }));
}

// Where this person has been with Aerva. For a guest, the places they
// have stayed; for a host, the places they host in. Cities only — never
// an address, and never which dates.
async function placesWithAerva(sql, { guestId, hostId }) {
  const out = { stayed: [], hosting: [] };
  try {
    // Only trips actually booked and paid for on Aerva: a real Razorpay
    // payment ("pay_…", so seed and test rows never count), already done
    // on the property's own calendar (checked out, or the experience day
    // has passed). Stays and experiences are counted separately per city;
    // a booking counts once however many rooms or rows it has.
    const stayed = await sql`
      SELECT l.city,
             COUNT(DISTINCT (o.razorpay_order_id, o.listing_id, o.arrival))
               FILTER (WHERE COALESCE(o.order_type, 'stay') = 'stay') AS stays,
             COUNT(DISTINCT (o.razorpay_order_id, o.listing_id, o.arrival))
               FILTER (WHERE o.order_type = 'experience') AS experiences,
             MAX(COALESCE(o.departure, o.arrival)) AS last_visit
      FROM orders o JOIN listings l ON l.id = o.listing_id
      WHERE o.guest_id = ${guestId} AND o.status = 'paid'
        AND COALESCE(o.order_type, 'stay') IN ('stay', 'experience')
        AND o.razorpay_payment_id LIKE 'pay!_%' ESCAPE '!'
        AND COALESCE(o.departure, o.arrival) <= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), ${DEFAULT_TIMEZONE}))::date
        AND l.city IS NOT NULL AND btrim(l.city) <> ''
      GROUP BY l.city ORDER BY MAX(COALESCE(o.departure, o.arrival)) DESC
      LIMIT 12
    `;
    out.stayed = stayed
      .map(r => ({ city: r.city, visits: Number(r.stays) || 0, experiences: Number(r.experiences) || 0 }))
      .sort((x, y) => (y.visits + y.experiences) - (x.visits + x.experiences));
  } catch (err) {
    console.error('placesWithAerva (stayed) failed:', err);
  }
  if (hostId) {
    try {
      const hosting = await sql`
        SELECT city, COUNT(*) AS n FROM listings
        WHERE host_id = ${hostId} AND status = 'approved'
          AND city IS NOT NULL AND btrim(city) <> ''
        GROUP BY city ORDER BY COUNT(*) DESC LIMIT 12
      `;
      out.hosting = hosting.map(r => ({ city: r.city, listings: Number(r.n) }));
    } catch (err) {
      console.error('placesWithAerva (hosting) failed:', err);
    }
  }
  return out;
}

// What others have said about this person. Published and non-reverted
// only — the same rule the listing pages follow, so nothing held can be
// read early from here either.
//
// asGuest: what hosts wrote about them after a stay.
// asHost:  what guests wrote about their properties. About the property
//          rather than the person, which is why it is labelled that way.
async function reviewsAboutPerson(sql, { guestId, hostId, limit = 20 }) {
  const out = { asGuest: [], asHost: [], summaryAsGuest: null };
  const n = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : 0; };
  const month = (d) => { const x = new Date(d); return isNaN(x) ? null : x.toISOString().slice(0, 7); };
  try {
    const rows = await sql`
      SELECT published_at, comment, rating, cleanliness, communication, respectful, rules
      FROM guest_reviews
      WHERE guest_id = ${guestId} AND published_at IS NOT NULL AND admin_reverted_at IS NULL
      ORDER BY published_at DESC LIMIT ${limit}
    `;
    out.asGuest = rows.map(r => {
      const f = { cleanliness: n(r.cleanliness), communication: n(r.communication), respectful: n(r.respectful), rules: n(r.rules) };
      const rated = GUEST_FACTORS.some(x => f[x.key] > 0);
      return {
        month: month(r.published_at),
        score: rated ? reviewScore(f, GUEST_FACTORS) : (n(r.rating) || null),
        comment: String(r.comment || '')
      };
    });
    const rated = rows.filter(r => r.cleanliness != null);
    if (rated.length) {
      const avg = (k) => rated.reduce((a, r) => a + n(r[k]), 0) / rated.length;
      out.summaryAsGuest = {
        count: rows.length,
        score: reviewScore({ cleanliness: avg('cleanliness'), communication: avg('communication'), respectful: avg('respectful'), rules: avg('rules') }, GUEST_FACTORS)
      };
    }
  } catch (err) {
    console.error('reviewsAboutPerson (guest) failed:', err);
  }
  if (hostId) {
    try {
      const rows = await sql`
        SELECT r.published_at, r.comment, r.hygiene, r.communication, r.services, r.value_rating, r.location,
               l.property_name
        FROM listing_reviews r JOIN listings l ON l.id = r.listing_id
        WHERE l.host_id = ${hostId} AND r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL
          AND r.hygiene IS NOT NULL
        ORDER BY r.published_at DESC LIMIT ${limit}
      `;
      out.asHost = rows.map(r => ({
        month: month(r.published_at),
        property: r.property_name,
        score: reviewScore({ hygiene: n(r.hygiene), communication: n(r.communication), services: n(r.services), value: n(r.value_rating), location: n(r.location) }, REVIEW_FACTORS),
        comment: String(r.comment || '')
      }));
    } catch (err) {
      console.error('reviewsAboutPerson (host) failed:', err);
    }
  }
  return out;
}

// Everything this person runs as a host that guests can book now: live
// stays and experiences, stays first, newest first, as small cards need
// them. Same rule as the public host profile in get-listings.js.
async function liveListingsForHost(sql, hostId) {
  if (!hostId) return [];
  try {
    const rows = await sql`
      SELECT id, property_name, city, area, COALESCE(listing_type, 'stay') AS listing_type, property_type,
             nightly_rate, experience_price_unit,
             COALESCE(
               NULLIF(btrim(cover_photo_url), ''),
               CASE WHEN jsonb_typeof(exterior_photo_urls->0) = 'string'
                    THEN exterior_photo_urls->>0 ELSE exterior_photo_urls->0->>'url' END,
               CASE WHEN jsonb_typeof(interior_photo_urls->0) = 'string'
                    THEN interior_photo_urls->>0 ELSE interior_photo_urls->0->>'url' END
             ) AS photo_url
      FROM listings
      WHERE host_id = ${hostId} AND status = 'approved'
      ORDER BY (COALESCE(listing_type, 'stay') = 'stay') DESC, created_at DESC NULLS LAST, id DESC
      LIMIT 24
    `;
    return rows.map(l => ({
      id: l.id,
      name: l.property_name,
      place: [l.area, l.city].filter((v, i, arr) => v && !(i === 0 && arr[1] && String(v).trim().toLowerCase() === String(arr[1]).trim().toLowerCase())).join(', '),
      type: l.listing_type === 'experience' ? 'experience' : 'stay',
      propertyType: l.property_type || null,
      price: Number(l.nightly_rate) || null,
      priceUnit: l.experience_price_unit || null,
      photoUrl: l.photo_url || null
    }));
  } catch (err) {
    console.error('liveListingsForHost failed:', err);
    return [];
  }
}

// Assembles one profile. `own` is true when the person is looking at
// their own — that version carries the raw fields for the edit form and
// the unanswered questions, so they can see what else they could add.
async function buildProfile(sql, account, { own = false, viewerAbout = null } = {}) {
  const [places, reviews, listings, idVerified] = await Promise.all([
    placesWithAerva(sql, { guestId: account.id, hostId: account.host_id }),
    reviewsAboutPerson(sql, { guestId: account.id, hostId: account.host_id }),
    liveListingsForHost(sql, account.host_id),
    // "ID verified" (and with which kind of ID) — never the ID itself (_id-verify.js).
    require('./_id-verify').badgeFor(sql, account.id).catch(() => null)
  ]);
  const profile = {
    name: String(account.name || '').trim() || 'Guest',
    photoUrl: account.profile_photo_url || null,
    isHost: !!account.host_id,
    memberSince: account.created_at ? String(new Date(account.created_at).getFullYear()) : null,
    work: account.profile_work || null,
    hobbies: account.profile_hobbies || null,
    answers: answeredQuestions(account.profile_about),
    taste: visibleTaste(account.profile_about, own ? 'own' : 'booked'),
    places,
    listings,
    reviews,
    idVerified
  };
  if (!own && viewerAbout && profile.taste && profile.taste.hobbies.length) {
    // Only what they chose to show can be "in common".
    const shown = { taste: { hobbies: profile.taste.hobbies.map(h => h.label) } };
    profile.inCommon = hobbiesInCommon(shown, viewerAbout);
  }
  if (!own) {
    const privacy = await readPrivacy(sql, account.id);
    if (!privacy.show_travels) profile.places = Object.assign({}, places, { stayed: [] });
  }
  if (own) {
    // The form needs every question, answered or not, and the answers in
    // raw form to fill the fields.
    profile.questions = PROFILE_QUESTIONS;
    profile.tasteOptions = { hobbies: HOBBIES, fears: FEARS };
    profile.about = account.profile_about && typeof account.profile_about === 'object' ? account.profile_about : {};
    profile.updatedAt = account.profile_updated_at || null;
  }
  return profile;
}

// Are these two people on a confirmed booking together? This is what
// opens each other's profile, in either direction. A cancelled booking
// still counts: the stay was real enough to have been paid for, and the
// two may still be discussing it.
async function shareABooking(sql, { guestId, hostId }) {
  if (!guestId || !hostId) return false;
  const rows = await sql`
    SELECT 1 FROM orders o JOIN listings l ON l.id = o.listing_id
    WHERE o.guest_id = ${guestId} AND l.host_id = ${hostId}
      AND o.status IN ('paid', 'cancelled')
    LIMIT 1
  `;
  return rows.length > 0;
}

module.exports = {
  PROFILE_QUESTIONS, FIELD_MAX, PRIVACY_OPTIONS, privacyOf, sanitizePrivacy, readPrivacy,
  sanitizeProfileInput, answeredQuestions, placesWithAerva, reviewsAboutPerson,
  buildProfile, shareABooking, liveListingsForHost,
  HOBBIES, FEARS, sanitizeTaste, visibleTaste, hobbiesInCommon, hobbyId
};
