// A city in a few lines, and 3–4 things to do there (owner, 24 Nov 2026:
// "When Arya shows a place - she must tell few things about that place and
// also things to do in that city ... historic, scientific, activities ...
// It should be source free").
//
// Sources, both free with no key, both CC BY-SA (credited on the card):
//   * Wikipedia: a two-sentence summary of the city.
//   * Wikivoyage: the city's "See" and "Do" lists, written by travellers.
//     Each entry is a {{see|name=…|content=…}} or {{do|…}} template (or
//     {{listing|type=see|…}}), so names and one-line descriptions can be
//     read straight from the page's text.
// Saved in city_guides (2026-11-24-06): fetched when a home in the city is
// approved (_nearby.js warmListing) or from Admin → Live Listings for the
// cities already live, and refreshed when a home there is approved after
// 30 days. Guests only ever read the saved copy.
const { wikiSummaries, getJson, plain } = require('./_nearby');

const ATTRIBUTION = 'From Wikipedia and Wikivoyage (CC BY-SA)';

// What kind of thing each entry is, from its name and words.
const KINDS = [
  ['science', /\b(science|planetarium|observatory|space|museum of natural|aquarium|zoo|botanical|research|institute of|jantar mantar|technology)\b/i],
  ['historic', /\b(fort|qila|palace|mahal|temple|mandir|ghat|mosque|masjid|church|cathedral|basilica|gurudwara|monument|memorial|tomb|maqbara|cave|caves|ruins|stupa|heritage|historic|ancient|gate|darwaza|haveli|wada|museum|minar|step ?well|baoli|vav|excavation|archaeolog)/i],
  ['nature', /\b(lake|park|garden|beach|falls|waterfall|hill|peak|valley|wildlife|sanctuary|national park|reserve|river|dam|forest|point|viewpoint|sunset|sunrise)\b/i],
  ['activity', /\b(boat|ride|trek|trekking|hike|walk|tour|cycling|rafting|paragliding|camping|yoga|class|course|cooking|safari|kayak|surf|dive|snorkel|zip|shopping|market|bazaar|festival|show|aarti|cruise|massage|spa)\b/i]
];
const KIND_WORD = { historic: 'Historic', science: 'Science', nature: 'Outdoors', activity: 'Activity', culture: 'Culture' };

function stripWiki(t) {
  return String(t || '')
    .replace(/<ref[^>]*\/>/gi, '').replace(/<ref[\s\S]*?<\/ref>/gi, '').replace(/<[^>]+>/g, '')
    .replace(/\{\{[^{}]*\}\}/g, '')
    .replace(/\[\[(?:[^|\]]*\|)?([^\]]+)\]\]/g, '$1')
    .replace(/\[https?:[^\s\]]+\s*([^\]]*)\]/g, '$1')
    .replace(/'{2,}/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}
// Splits "a | b=c | d={{x|y}}" at top-level pipes only.
function splitParams(body) {
  const out = []; let depth = 0, cur = '';
  for (let i = 0; i < body.length; i++) {
    const two = body.slice(i, i + 2);
    if (two === '{{' || two === '[[') { depth++; cur += two; i++; continue; }
    if ((two === '}}' || two === ']]') && depth > 0) { depth--; cur += two; i++; continue; }
    if (body[i] === '|' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += body[i];
  }
  out.push(cur);
  return out;
}
// Every listing template in a stretch of text: [{ type, name, content }].
function listings(text) {
  const out = [];
  const re = /\{\{\s*(see|do|listing)\s*\|/gi;
  let m;
  while ((m = re.exec(text))) {
    let i = re.lastIndex, depth = 1;
    while (i < text.length && depth > 0) {
      if (text.startsWith('{{', i)) { depth++; i += 2; continue; }
      if (text.startsWith('}}', i)) { depth--; i += 2; continue; }
      i++;
    }
    const params = {};
    splitParams(text.slice(re.lastIndex, i - 2)).forEach(p => { const k = p.indexOf('='); if (k > 0) params[p.slice(0, k).trim().toLowerCase()] = p.slice(k + 1).trim(); });
    const type = m[1].toLowerCase() === 'listing' ? String(params.type || '').toLowerCase() : m[1].toLowerCase();
    if ((type === 'see' || type === 'do') && params.name) out.push({ type, name: stripWiki(params.name), alt: stripWiki(params.alt || ''), content: stripWiki(params.content || params.description || '') });
    re.lastIndex = i;
  }
  return out;
}
// The text of a level-2 section ("See", "Do"), with its subsections.
function section(wikitext, title) {
  const re = new RegExp(`^==\\s*${title}\\s*==\\s*$`, 'mi');
  const m = re.exec(wikitext); if (!m) return '';
  const rest = wikitext.slice(m.index + m[0].length);
  const end = rest.search(/^==[^=].*==\s*$/m);
  return end < 0 ? rest : rest.slice(0, end);
}
function firstSentence(t, max) {
  const s = plain(t, 400);
  const m = s.match(/^(.{30,}?[.!?])(\s|$)/);
  return plain(m ? m[1] : s, max);
}
function kindOf(x) {
  const text = x.name + ' ' + x.alt + ' ' + x.content;
  for (const [k, re] of KINDS) if (re.test(x.name + ' ' + x.alt)) return k;   // the name says it best
  for (const [k, re] of KINDS) if (re.test(text)) return k;
  return x.type === 'do' ? 'activity' : 'culture';
}
// 3–4 things, a mix: historic, science, an activity, then outdoors or culture.
function pick(all) {
  const seen = new Set(), list = all.filter(x => x.name && x.name.length <= 70 && !seen.has(x.name.toLowerCase()) && seen.add(x.name.toLowerCase()));
  const byKind = {}; list.forEach(x => { (byKind[x.kind] = byKind[x.kind] || []).push(x); });
  const out = [];
  for (const k of ['historic', 'science', 'activity', 'nature', 'culture']) if (byKind[k] && byKind[k].length && out.length < 4) out.push(byKind[k].shift());
  for (const x of list) { if (out.length >= 4) break; if (!out.includes(x)) out.push(x); }
  return out.slice(0, 4);
}

function parseGuide(wikitext) {
  const items = listings(section(wikitext, 'See')).concat(listings(section(wikitext, 'Do')))
    .map(x => ({ ...x, kind: kindOf(x) }));
  return pick(items).map(x => ({ name: x.name, kind: x.kind, kindWord: KIND_WORD[x.kind], about: x.content ? firstSentence(x.content, 150) : '' }));
}

async function wikivoyageText(city) {
  const url = 'https://en.wikivoyage.org/w/api.php?action=parse&format=json&formatversion=2&prop=wikitext&redirects=1&page=' + encodeURIComponent(city);
  const j = await getJson(url);
  return { text: (j && j.parse && j.parse.wikitext) || '', title: (j && j.parse && j.parse.title) || city };
}

const cleanCity = (c) => String(c || '').replace(/[^\p{L}\p{M} .'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60);

const DB_DAYS = 30;
// From the database first (saved when a home in the city went live);
// then memory; then Wikipedia and Wikivoyage, saving what came back.
// opts.fetch: may ask Wikipedia and Wikivoyage when nothing (or only an
// old copy) is saved — only when a home in the city is approved (owner,
// 24 Nov 2026: "when listing is approved - take information for that city
// using wiki and then save it in DB. not when person actually visit first
// time"). A visit only ever reads what is saved: it never asks out.
async function cityGuide(cityRaw, sql, opts = {}) {
  const city = cleanCity(cityRaw);
  if (city.length < 2) return { city, about: '', things: [] };
  const key = city.toLowerCase();
  let saved = null;
  if (sql) {
    try {
      const row = (await sql`SELECT data, fetched_at FROM city_guides WHERE city_key = ${key}`)[0];
      if (row && row.data) saved = { v: { city, ...row.data }, fresh: Date.now() - new Date(row.fetched_at).getTime() < DB_DAYS * 86400e3 };
    } catch (e) { /* before the database update 2026-11-24-06 */ }
  }
  if (!opts.fetch) return saved ? saved.v : { city, about: '', things: [], notSaved: true };
  if (saved && saved.fresh && !opts.refresh) return saved.v;
  const [wp, wv] = await Promise.allSettled([
    wikiSummaries('wikipedia.org', 'en', [city]),
    wikivoyageText(city)
  ]);
  const s = wp.status === 'fulfilled' ? wp.value['en:' + city] : null;
  let things = [];
  let guideLink = '';
  if (wv.status === 'fulfilled' && wv.value.text) {
    try { things = parseGuide(wv.value.text); } catch (e) { things = []; }
    guideLink = 'https://en.wikivoyage.org/wiki/' + encodeURIComponent(wv.value.title.replace(/ /g, '_'));
  }
  const v = { city, about: s ? s.about : '', link: s ? s.url : '', guideLink, things, attribution: ATTRIBUTION };
  if (sql && (v.about || things.length)) {
    const { city: _c, ...data } = v;
    try {
      await sql`INSERT INTO city_guides (city_key, city, data, fetched_at) VALUES (${key}, ${city}, ${JSON.stringify(data)}::jsonb, now())
                ON CONFLICT (city_key) DO UPDATE SET city = EXCLUDED.city, data = EXCLUDED.data, fetched_at = now()`;
    } catch (e) { /* before the database update */ }
  }
  return v;
}

// Admin → Live Listings → "Save city information": every city with a live
// home and no saved guide (homes approved before this existed), while time
// is left. Returns what was done and how many are still to do.
async function fillMissing(sql, { deadlineMs = 45000 } = {}) {
  const started = Date.now(), done = [], empty = [];
  let todo = [];
  try {
    todo = (await sql`
      SELECT DISTINCT btrim(l.city) AS city FROM listings l
      LEFT JOIN city_guides g ON g.city_key = lower(btrim(l.city))
      WHERE l.status = 'approved' AND COALESCE(btrim(l.city), '') <> '' AND g.city_key IS NULL
      ORDER BY 1`).map(r => r.city);
  } catch (e) { return { error: 'Apply the database update 2026-11-24-06-city-guides first.' }; }
  for (const c of todo) {
    if (Date.now() - started > deadlineMs - 8000) break;
    const g = await cityGuide(c, sql, { fetch: true });
    (g.about || (g.things || []).length ? done : empty).push(c);
  }
  return { saved: done, nothingFound: empty, left: todo.length - done.length - empty.length };
}

module.exports = { fillMissing, cityGuide, parseGuide, listings, section, kindOf, ATTRIBUTION };
