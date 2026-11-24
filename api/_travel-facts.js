// /api/_travel-facts.js — "Did you know?" on the main page. Not an endpoint.
//
// Owner, 24 Nov 2026: "another small section for interesting facts about
// travel, places and weird things, haunted things". The facts live here so
// the section works before any database update; Admin → Travel facts can
// correct one, switch one off, or add new ones (table travel_fact_edits,
// migrations/2026-11-24-04-travel-facts.sql), merged over this list.
//
// Kept to things that are widely documented. Legends are told as legends
// ("local legend says…"), never as fact. `city` is where "Stays nearby"
// searches; leave it empty for places outside India.

const CATEGORIES = ['places', 'weird', 'haunted'];

const FACTS = [
  // ---- Haunted (told as legends) ----
  { id: 'bhangarh', category: 'haunted', region: 'Rajasthan', city: 'Alwar', title: 'The fort you may not enter after dark',
    body: 'At Bhangarh Fort, an official Archaeological Survey of India board forbids entry before sunrise and after sunset. Local legend blames a curse.' },
  { id: 'kuldhara', category: 'haunted', region: 'Rajasthan', city: 'Jaisalmer', title: 'The village that emptied overnight',
    body: 'Kuldhara, near Jaisalmer, has stood abandoned for about two centuries. Legend says its people left in a single night and cursed it. Today you can walk its empty lanes by day.' },
  { id: 'shaniwar-wada', category: 'haunted', region: 'Maharashtra', city: 'Pune', title: 'A cry on full-moon nights',
    body: 'Shaniwar Wada, the Peshwas’ palace in Pune, is said to echo with the young Peshwa Narayanrao’s cry for help on full-moon nights. It was where he was killed in 1773.' },
  { id: 'dow-hill', category: 'haunted', region: 'West Bengal', city: 'Kurseong', title: 'The woods of Dow Hill',
    body: 'The pine forest around Dow Hill in Kurseong is one of India’s best-known ghost-story spots. Locals tell of a headless boy walking the forest road.' },
  { id: 'dumas', category: 'haunted', region: 'Gujarat', city: 'Surat', title: 'The black-sand beach',
    body: 'Dumas Beach near Surat has unusual dark sand. Local stories call it haunted, and most visitors leave before nightfall.' },
  { id: 'brijraj-bhawan', category: 'haunted', region: 'Rajasthan', city: 'Kota', title: 'The major who still does his rounds',
    body: 'Brijraj Bhawan in Kota, once the British Residency and now a heritage hotel, is said to be visited by the ghost of Major Burton, killed there in 1857.' },
  { id: 'dhanushkodi', category: 'haunted', region: 'Tamil Nadu', city: 'Rameswaram', title: 'A town the sea took',
    body: 'Dhanushkodi, at the tip of Rameswaram island, was wrecked by a cyclone in 1964 and never rebuilt. Its ruined church and station still stand in the sand.' },
  { id: 'lambi-dehar', category: 'haunted', region: 'Uttarakhand', city: 'Mussoorie', title: 'The abandoned mines',
    body: 'The old Lambi Dehar mines near Mussoorie closed decades ago. They are now one of Uttarakhand’s best-known ghost-story spots.' },
  { id: 'catacombs', category: 'haunted', region: 'France', city: '', title: 'A city of bones under Paris',
    body: 'The Paris Catacombs hold the remains of around six million people, moved from overflowing cemeteries in the late 1700s.' },
  { id: 'dolls-island', category: 'haunted', region: 'Mexico', city: '', title: 'The island of dolls',
    body: 'On a small island in the canals of Xochimilco, Mexico City, hundreds of old dolls hang from the trees, left there by the island’s caretaker.' },

  // ---- Weird and wonderful ----
  { id: 'shani-shingnapur', category: 'weird', region: 'Maharashtra', city: 'Shirdi', title: 'A village without front doors',
    body: 'In Shani Shingnapur, houses traditionally have no front doors. Villagers trust the deity Shani to guard them.' },
  { id: 'karni-mata', category: 'weird', region: 'Rajasthan', city: 'Bikaner', title: 'The temple of rats',
    body: 'The Karni Mata temple at Deshnoke is home to thousands of rats, fed and protected by devotees. Spotting a white one is thought to be lucky.' },
  { id: 'magnetic-hill', category: 'weird', region: 'Ladakh', city: 'Leh', title: 'The road that rolls uphill',
    body: 'On Magnetic Hill near Leh, a car left in neutral seems to roll uphill. It is an optical illusion caused by the slope of the land around it.' },
  { id: 'kodinhi', category: 'weird', region: 'Kerala', city: 'Malappuram', title: 'The village of twins',
    body: 'Kodinhi in Kerala has an unusually high number of twins for its size, and scientists still have no settled explanation.' },
  { id: 'shetpal', category: 'weird', region: 'Maharashtra', city: 'Solapur', title: 'Snakes as house guests',
    body: 'In Shetpal village, cobras are part of everyday life. Many homes keep a resting place for them, and they move freely through the village.' },
  { id: 'roopkund', category: 'weird', region: 'Uttarakhand', city: 'Lohajung', title: 'The lake of skeletons',
    body: 'Roopkund, a glacial lake high in the Himalayas, holds hundreds of human skeletons. Some are more than a thousand years old.' },
  { id: 'lepakshi', category: 'weird', region: 'Andhra Pradesh', city: 'Lepakshi', title: 'The hanging pillar',
    body: 'At the Veerabhadra temple in Lepakshi, one stone pillar barely touches the floor. Visitors slide a cloth under it for luck.' },
  { id: 'kongthong', category: 'weird', region: 'Meghalaya', city: 'Shillong', title: 'The whistling village',
    body: 'In Kongthong, every child is given a tune by their mother, and villagers call each other by these melodies as well as by name.' },
  { id: 'jatinga', category: 'weird', region: 'Assam', city: 'Haflong', title: 'Birds drawn to the lights',
    body: 'On misty autumn nights in Jatinga, birds fly down towards the village lights, a pattern still studied by ornithologists.' },
  { id: 'mattur', category: 'weird', region: 'Karnataka', city: 'Shimoga', title: 'Where Sanskrit is spoken daily',
    body: 'In the village of Mattur in Karnataka, many families still use Sanskrit in everyday conversation.' },
  { id: 'navapur', category: 'weird', region: 'Maharashtra–Gujarat', city: 'Surat', title: 'A station in two states',
    body: 'Navapur railway station sits on the Maharashtra–Gujarat border, so half the platform is in each state.' },
  { id: 'hikkim', category: 'weird', region: 'Himachal Pradesh', city: 'Kaza', title: 'Post a card from the clouds',
    body: 'Hikkim in Spiti has one of the highest post offices in the world, at about 4,400 metres. Travellers send postcards home from it.' },
  { id: 'chail', category: 'weird', region: 'Himachal Pradesh', city: 'Shimla', title: 'Cricket at 2,400 metres',
    body: 'The cricket ground at Chail, near Shimla, is one of the highest in the world, at about 2,400 metres.' },
  { id: 'gol-gumbaz', category: 'weird', region: 'Karnataka', city: 'Vijayapura', title: 'The gallery that carries a whisper',
    body: 'In the whispering gallery of Gol Gumbaz, a whisper against the wall can be heard clearly on the far side of the dome.' },
  { id: 'vivek-express', category: 'weird', region: 'India', city: 'Kanyakumari', title: 'India’s longest train ride',
    body: 'The Vivek Express runs about 4,200 km from Dibrugarh in Assam to Kanyakumari, the longest train route in India.' },
  { id: 'xavier', category: 'weird', region: 'Goa', city: 'Goa', title: 'A saint shown about once a decade',
    body: 'The remains of St Francis Xavier rest in the Basilica of Bom Jesus in Old Goa and are shown to the public about once every ten years.' },
  { id: 'svalbard', category: 'weird', region: 'Norway', city: '', title: 'A town where burials stopped',
    body: 'In Longyearbyen, Svalbard, burials stopped in the 1950s because the permafrost keeps bodies from decomposing.' },
  { id: 'iceland-mosquito', category: 'weird', region: 'Iceland', city: '', title: 'No mosquitoes',
    body: 'Iceland has no native mosquitoes, even though neighbouring countries have plenty.' },
  { id: 'bhutan-happiness', category: 'weird', region: 'Bhutan', city: '', title: 'A country that measures happiness',
    body: 'Bhutan measures its progress by Gross National Happiness, not only by economic growth.' },

  // ---- Places ----
  { id: 'root-bridges', category: 'places', region: 'Meghalaya', city: 'Cherrapunji', title: 'Bridges that are grown, not built',
    body: 'The living root bridges of Meghalaya are grown from the roots of rubber fig trees, trained across streams over many years by Khasi and Jaintia communities.' },
  { id: 'mawsynram', category: 'places', region: 'Meghalaya', city: 'Shillong', title: 'One of the wettest places on Earth',
    body: 'Mawsynram in Meghalaya is often named the wettest inhabited place on Earth, with more than 11 metres of rain a year.' },
  { id: 'mawlynnong', category: 'places', region: 'Meghalaya', city: 'Shillong', title: 'Asia’s cleanest village',
    body: 'Mawlynnong was called the cleanest village in Asia by a travel magazine in 2003. Villagers keep up the title with bamboo dustbins and plastic bans.' },
  { id: 'lonar', category: 'places', region: 'Maharashtra', city: 'Lonar', title: 'A lake made by a meteorite',
    body: 'Lonar Lake in Maharashtra fills a crater made by a meteorite impact, one of very few such craters in basalt rock.' },
  { id: 'loktak', category: 'places', region: 'Manipur', city: 'Imphal', title: 'The floating national park',
    body: 'Loktak Lake is dotted with floating islands of vegetation called phumdis. Keibul Lamjao, on the largest of them, is the only floating national park in the world.' },
  { id: 'majuli', category: 'places', region: 'Assam', city: 'Jorhat', title: 'An island in a river',
    body: 'Majuli, in the Brahmaputra, is one of the largest river islands in the world and a centre of Assam’s monastic culture.' },
  { id: 'rann', category: 'places', region: 'Gujarat', city: 'Bhuj', title: 'A desert of white salt',
    body: 'The Great Rann of Kutch dries into a vast plain of white salt in winter. On full-moon nights it glows almost silver.' },
  { id: 'chand-baori', category: 'places', region: 'Rajasthan', city: 'Jaipur', title: 'A stepwell of 3,500 steps',
    body: 'Chand Baori in Abhaneri has about 3,500 steps over 13 storeys, among the deepest and largest stepwells in India.' },
  { id: 'kailasa', category: 'places', region: 'Maharashtra', city: 'Aurangabad', title: 'A temple carved from one rock',
    body: 'The Kailasa temple at Ellora was carved out of a single basalt cliff, from the top down, in the 8th century.' },
  { id: 'jantar-mantar', category: 'places', region: 'Rajasthan', city: 'Jaipur', title: 'A sundial the size of a building',
    body: 'The Samrat Yantra at Jaipur’s Jantar Mantar is one of the largest sundials in the world, and tells the local time to within a few seconds.' },
  { id: 'konark', category: 'places', region: 'Odisha', city: 'Puri', title: 'Wheels that tell the time',
    body: 'The carved stone wheels of the Konark Sun Temple work as sundials. The shadow of the spokes shows the time of day.' },
  { id: 'hampi-pillars', category: 'places', region: 'Karnataka', city: 'Hampi', title: 'Pillars that make music',
    body: 'At the Vittala temple in Hampi, some stone pillars give out musical notes when tapped.' },
  { id: 'hanle', category: 'places', region: 'Ladakh', city: 'Leh', title: 'India’s first dark sky reserve',
    body: 'Hanle in Ladakh is India’s first dark sky reserve, kept free of light pollution for stargazing and astronomy.' },
  { id: 'valley-flowers', category: 'places', region: 'Uttarakhand', city: 'Joshimath', title: 'A valley that blooms for the monsoon',
    body: 'The Valley of Flowers, a UNESCO World Heritage Site, is carpeted with alpine flowers from July to September.' },
  { id: 'sundarbans', category: 'places', region: 'West Bengal', city: 'Kolkata', title: 'Tigers that swim',
    body: 'The Sundarbans is the largest mangrove forest in the world. Its Bengal tigers swim between islands.' },
  { id: 'batasia', category: 'places', region: 'West Bengal', city: 'Darjeeling', title: 'The toy train’s loop',
    body: 'The Darjeeling Himalayan Railway, a UNESCO World Heritage Site, spirals round the Batasia Loop to climb the hill.' },
  { id: 'pichola', category: 'places', region: 'Rajasthan', city: 'Udaipur', title: 'A lake made by hand',
    body: 'Lake Pichola in Udaipur is an artificial lake, first built in the 14th century. The City Palace and Lake Palace rise from its banks and waters.' },
  { id: 'bhimbetka', category: 'places', region: 'Madhya Pradesh', city: 'Bhopal', title: 'Paintings from the Stone Age',
    body: 'The rock shelters of Bhimbetka hold paintings thousands of years old, some among the oldest known in India.' },
  { id: 'kanyakumari', category: 'places', region: 'Tamil Nadu', city: 'Kanyakumari', title: 'Where three seas meet',
    body: 'At Kanyakumari, the Arabian Sea, the Bay of Bengal and the Indian Ocean meet, and on clear days you can watch both sunrise and sunset over the sea.' },
  { id: 'cat-island', category: 'places', region: 'Japan', city: '', title: 'An island ruled by cats',
    body: 'Japan has several “cat islands”, such as Aoshima, where cats far outnumber the people who live there.' }
];

function clean(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max); }

// The file's facts with Admin's edits laid over them, plus Admin's own.
function merge(rows) {
  const edits = {};
  for (const r of rows || []) edits[r.id] = r;
  const out = FACTS.map(f => {
    const e = edits[f.id];
    if (!e) return { ...f, off: false, edited: false, builtIn: true };
    return { id: f.id, category: e.category || f.category, region: e.region != null ? e.region : f.region, city: e.city != null ? e.city : f.city,
      title: e.title || f.title, body: e.body || f.body, off: !!e.off, edited: true, builtIn: true };
  });
  for (const r of rows || []) {
    if (FACTS.some(f => f.id === r.id)) continue;
    out.push({ id: r.id, category: r.category, region: r.region || '', city: r.city || '', title: r.title, body: r.body, off: !!r.off, edited: true, builtIn: false, source: r.source || 'admin' });
  }
  return out;
}

async function readRows(sql) {
  try { return await sql`SELECT * FROM travel_fact_edits ORDER BY created_at`; }
  catch (e) { return []; }                 // table not there yet: the file's facts stand
}

// ---- One set a week, never repeated (owner, 24 Nov 2026: "Everyweek - I
// want these facts to be changed. no repetative fact") ----
// A week runs Monday to Sunday, India time. Its facts are picked the first
// time anyone asks that week, from facts never shown before, three of each
// kind where there are enough, and recorded in travel_fact_weeks. The pick
// is the same for everyone (it depends only on the week), so two first
// visitors at once choose the same set. Only when every fact has been shown
// would an old one come back — the weekly job writes new ones well before
// that (refill below).
const PER_WEEK = 9;
function weekOf(d = new Date()) {
  const ist = new Date(d.getTime() + 5.5 * 3600e3);
  const day = (ist.getUTCDay() + 6) % 7;                 // Monday = 0
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - day)).toISOString().slice(0, 10);
}
const hashOf = (str) => { let h = 2166136261; for (const ch of String(str)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } return h; };
const shape = (f) => ({ id: f.id, category: f.category, region: f.region, city: f.city, title: f.title, body: f.body });

function pickForWeek(active, shownIds, week) {
  const fresh = active.filter(f => !shownIds.has(f.id));
  const order = (list) => list.slice().sort((a, b) => hashOf(week + a.id) - hashOf(week + b.id));
  const out = [];
  // Three of each kind first, then whatever is left, so a week is a mix.
  CATEGORIES.forEach(c => order(fresh.filter(f => f.category === c)).slice(0, PER_WEEK / 3).forEach(f => out.push(f)));
  order(fresh.filter(f => !out.includes(f))).forEach(f => { if (out.length < PER_WEEK) out.push(f); });
  return out;
}

async function weekList(sql, week = weekOf()) {
  const active = merge(await readRows(sql)).filter(f => !f.off && CATEGORIES.includes(f.category));
  let rows;
  try { rows = await sql`SELECT week, fact_id, shown_at FROM travel_fact_weeks`; }
  catch (e) {
    // Before the database update: still a new set each week, in turn.
    const n = Math.max(1, Math.ceil(active.length / PER_WEEK));
    const idx = Math.floor(new Date(week + 'T00:00:00Z').getTime() / (7 * 864e5)) % n;
    const ordered = active.slice().sort((a, b) => hashOf('aerva' + a.id) - hashOf('aerva' + b.id));
    return { week, facts: ordered.slice(idx * PER_WEEK, idx * PER_WEEK + PER_WEEK).map(shape), recorded: false };
  }
  let mine = rows.filter(r => r.week === week).map(r => r.fact_id);
  if (!mine.length) {
    const shown = new Set(rows.map(r => r.fact_id));
    let pick = pickForWeek(active, shown, week);
    if (pick.length < PER_WEEK) {
      // Nothing new left: the facts shown longest ago come back first.
      const last = {}; rows.forEach(r => { if (!last[r.fact_id] || r.week > last[r.fact_id]) last[r.fact_id] = r.week; });
      const oldest = active.filter(f => !pick.includes(f)).sort((a, b) => String(last[a.id] || '').localeCompare(String(last[b.id] || '')) || hashOf(week + a.id) - hashOf(week + b.id));
      pick = pick.concat(oldest.slice(0, PER_WEEK - pick.length));
    }
    for (const f of pick) {
      try { await sql`INSERT INTO travel_fact_weeks (week, fact_id) VALUES (${week}, ${f.id}) ON CONFLICT DO NOTHING`; } catch (e) {}
    }
    try { mine = (await sql`SELECT fact_id FROM travel_fact_weeks WHERE week = ${week}`).map(r => r.fact_id); }
    catch (e) { mine = pick.map(f => f.id); }
  }
  const byId = Object.fromEntries(active.map(f => [f.id, f]));
  let facts = mine.map(id => byId[id]).filter(Boolean);
  // Facts switched off or removed after the week was picked would leave
  // Ollie with nothing to say (owner, 25 Nov 2026: "Ollie is not showing"):
  // the week is topped up from the rest, in a fixed order for the week.
  if (facts.length < PER_WEEK && active.length) {
    const have = new Set(facts.map(f => f.id));
    facts = facts.concat(active.filter(f => !have.has(f.id)).sort((a, b) => hashOf(week + a.id) - hashOf(week + b.id)).slice(0, PER_WEEK - facts.length));
  }
  return { week, facts: facts.map(shape), recorded: true };
}

async function publicList(sql) {
  return (await weekList(sql)).facts;
}

// How many facts have never been shown (Admin, and the refill job).
async function freshCount(sql) {
  const active = merge(await readRows(sql)).filter(f => !f.off && CATEGORIES.includes(f.category));
  let shown = new Set();
  try { shown = new Set((await sql`SELECT DISTINCT fact_id FROM travel_fact_weeks`).map(r => r.fact_id)); } catch (e) {}
  return { fresh: active.filter(f => !shown.has(f.id)).length, total: active.length, shown };
}

// ---- The weekly refill: new facts written by the AI ----
// When fewer than two weeks' worth of unseen facts are left, the model is
// asked for new ones, told every title already used so none repeats, and
// held to the same rules as the built-in list: widely documented facts
// only, legends told as legends, nothing about people's private lives.
// They go live marked "Written by AI" in Admin → Travel facts, where they
// can be edited or switched off. Off with TRAVEL_FACTS_AI=0.
const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
async function refill(sql, { want = 18, deadlineMs = 20000 } = {}) {
  if (process.env.TRAVEL_FACTS_AI === '0') return { skipped: 'switched off (TRAVEL_FACTS_AI=0)' };
  const { fresh, shown } = await freshCount(sql);
  if (fresh >= PER_WEEK * 2) return { skipped: `enough unseen facts (${fresh})` };
  try { await sql`SELECT source FROM travel_fact_edits LIMIT 1`; }
  catch (e) { return { skipped: 'apply the database updates 2026-11-24-04 and -05 first' }; }
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { skipped: 'ANTHROPIC_API_KEY not set' };
  const all = merge(await readRows(sql));
  const used = all.map(f => f.title);
  // Ask for more of whichever kind is running out, so every week stays a mix.
  const unseenBy = {}; CATEGORIES.forEach(c => { unseenBy[c] = all.filter(f => !f.off && f.category === c && !shown.has(f.id)).length; });
  const short = CATEGORIES.slice().sort((a, b) => unseenBy[a] - unseenBy[b]);
  const budget = require('./_ai-budget');
  await budget.check(sql, { kind: 'other', by: null });
  const model = process.env.TRAVEL_FACTS_MODEL || process.env.SUPPORT_CHAT_MODEL || 'claude-haiku-4-5-20251001';
  const system = `You write short travel facts for "Did you know?" on Aerva, a site for booking stays in India.
Rules:
- Only facts that are widely documented and you are certain of. If unsure, leave it out.
- Legends and ghost stories are told as legends ("Local legend says…"), never as fact.
- Mostly India (about 4 in 5), a few from elsewhere. No politics, religion-bashing, crime, death of named people, or anything about private individuals.
- Each fact: a short title (under 60 characters) and one or two plain sentences (under 260 characters). English only.
- category is exactly one of: places, weird, haunted. Fewest unseen now: ${short[0]} (${unseenBy[short[0]]}), then ${short[1]} (${unseenBy[short[1]]}), then ${short[2]} (${unseenBy[short[2]]}) — write more of the ones running out, at least ${Math.ceil(want / 4)} of each.
- city: the nearest Indian town or city a traveller would stay in, or "" for places outside India.
- region: the Indian state, or the country.
- Never repeat or closely rework any of these existing titles: ${used.join(' | ')}
Reply with JSON only: {"facts":[{"category":"","region":"","city":"","title":"","body":""}]}`;
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), deadlineMs);
  let text = '';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 3000, system, messages: [{ role: 'user', content: `Write ${want} new facts.` }] })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((d.error && d.error.message) || `Anthropic API ${r.status}`);
    await budget.record(sql, { kind: 'other', by: null, model: d.model || model, usage: d.usage || {} });
    text = (d.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  } finally { clearTimeout(timer); }
  let list = [];
  try { list = (JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)).facts) || []; } catch (e) { return { added: 0, error: 'the reply was not readable' }; }
  const seen = new Set(all.map(f => norm(f.title)));
  let added = 0;
  for (const f of list) {
    const category = String(f.category || '').toLowerCase();
    const title = clean(f.title, 80), body = clean(f.body, 320), region = clean(f.region, 40), city = clean(f.city, 40);
    if (!CATEGORIES.includes(category) || title.length < 3 || body.length < 20 || /[<>]/.test(title + body + region + city)) continue;
    if (seen.has(norm(title))) continue;
    seen.add(norm(title));
    const id = ('ai-' + norm(title).replace(/ /g, '-')).slice(0, 40).replace(/-+$/, '');
    try {
      const ins = await sql`INSERT INTO travel_fact_edits (id, category, region, city, title, body, off, source, updated_by)
                            VALUES (${id}, ${category}, ${region}, ${city}, ${title}, ${body}, false, 'ai', 'weekly job')
                            ON CONFLICT (id) DO NOTHING RETURNING id`;
      if (ins.length) added++;
    } catch (e) { /* one bad row does not stop the rest */ }
  }
  return { added, asked: want, before: fresh };
}

module.exports = { FACTS, CATEGORIES, PER_WEEK, merge, readRows, publicList, weekList, weekOf, freshCount, refill, clean };
