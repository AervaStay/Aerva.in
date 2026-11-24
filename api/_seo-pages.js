// More pages for search engines (owner, 24 Nov 2026: "more Google search
// optimization and more pages that reflects our pages on google").
// Server-rendered, plain HTML, built from the same public listing answer as
// _seo.js, so they only ever show what the site shows:
//
//   /getaways-from/            every city we have getaways from
//   /getaways-from/<city>      "Weekend getaways from Pune": our homes within
//                              about six hours' drive, by drive time, with
//                              answers to the questions people search for
//   /long-weekends             the long weekends of the next twelve months
//                              (aerva-occasions.js, with Admin's changes),
//                              which day to take off, and where to go
//   /did-you-know              "Strange, haunted & wonderful India": our own
//                              travel facts (_travel-facts.js)
//
// Every page has a title and description written for search, a canonical
// address, structured data (ItemList, BreadcrumbList, FAQPage) and links to
// the stay and city pages, so search engines can follow them.
const S = require('./_seo');
const { esc, inr, page, cardHtml, photosOf, slugify, cityPath, haversineKm, siteBase } = S;

// Cities people set off from. Only those with Aerva homes within reach get a page.
const ORIGINS = [
  { name: 'Mumbai', lat: 19.076, lng: 72.8777 }, { name: 'Pune', lat: 18.5204, lng: 73.8567 },
  { name: 'Bengaluru', lat: 12.9716, lng: 77.5946 }, { name: 'Hyderabad', lat: 17.385, lng: 78.4867 },
  { name: 'Delhi', lat: 28.6139, lng: 77.209 }, { name: 'Ahmedabad', lat: 23.0225, lng: 72.5714 },
  { name: 'Chennai', lat: 13.0827, lng: 80.2707 }, { name: 'Kolkata', lat: 22.5726, lng: 88.3639 },
  { name: 'Nashik', lat: 19.9975, lng: 73.7898 }, { name: 'Nagpur', lat: 21.1458, lng: 79.0882 },
  { name: 'Jaipur', lat: 26.9124, lng: 75.7873 }, { name: 'Indore', lat: 22.7196, lng: 75.8577 },
  { name: 'Surat', lat: 21.1702, lng: 72.8311 }, { name: 'Jabalpur', lat: 23.1815, lng: 79.9864 },
  { name: 'Lucknow', lat: 26.8467, lng: 80.9462 }, { name: 'Chandigarh', lat: 30.7333, lng: 76.7794 },
  { name: 'Kochi', lat: 9.9312, lng: 76.2673 }, { name: 'Goa', lat: 15.4909, lng: 73.8278 }
];
const ROAD = 1.4, KMH = 45, MAX_MIN = 6 * 60, CITY_KM = 25;
const minutes = (km) => Math.round(km * ROAD / KMH * 60);
const drive = (m) => m < 60 ? `about ${Math.max(15, Math.round(m / 15) * 15)} minutes` : `about ${Math.floor(m / 60)} h${m % 60 >= 15 ? ' ' + Math.round(m % 60 / 15) * 15 + ' min' : ''}`;
const getawaysPath = (city) => '/getaways-from/' + slugify(city);
const searchLink = (where, a, d) => '/index.html?' + [where ? 'where=' + encodeURIComponent(where) : '', a ? 'arrival=' + a : '', d ? 'departure=' + d : ''].filter(Boolean).join('&');

// Our places (cities) with their homes and a centre point.
function places(listings) {
  return S.citySummary(listings).map(c => {
    const pts = c.homes.filter(h => h.latitude && h.longitude);
    const lat = pts.length ? pts.reduce((a, h) => a + Number(h.latitude), 0) / pts.length : null;
    const lng = pts.length ? pts.reduce((a, h) => a + Number(h.longitude), 0) / pts.length : null;
    const prices = c.homes.map(h => Number(h.nightly_rate)).filter(n => n > 0);
    return { ...c, lat, lng, from: prices.length ? Math.min(...prices) : null, to: prices.length ? Math.max(...prices) : null };
  }).filter(p => p.lat != null);
}
// The getaways from one origin: places beyond the city, within six hours.
function getawaysFrom(origin, listings) {
  return places(listings).map(p => {
    const km = haversineKm(origin.lat, origin.lng, p.lat, p.lng);
    return { ...p, km, min: minutes(km) };
  }).filter(p => p.km > CITY_KM && p.min <= MAX_MIN && slugify(p.name) !== slugify(origin.name)).sort((a, b) => a.min - b.min);
}
function originsWithPages(listings) {
  return ORIGINS.map(o => ({ ...o, list: getawaysFrom(o, listings) })).filter(o => o.list.length);
}

const faqLd = (qa) => ({ '@context': 'https://schema.org', '@type': 'FAQPage',
  mainEntity: qa.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) });
const faqHtml = (qa) => `<h2>Questions people ask</h2><div class="faq">${qa.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('')}</div>`;
const crumbsLd = (items) => ({ '@context': 'https://schema.org', '@type': 'BreadcrumbList',
  itemListElement: items.map(([name, url], i) => ({ '@type': 'ListItem', position: i + 1, name, item: url })) });

// ---- /getaways-from/<city> ----
function getawaysPage(originSlug, listings, slugs) {
  const base = siteBase();
  const origin = ORIGINS.find(o => slugify(o.name) === originSlug);
  if (!origin) return null;
  const list = getawaysFrom(origin, listings);
  if (!list.length) return null;
  const canonical = base + getawaysPath(origin.name);
  const homesN = list.reduce((a, p) => a + p.homes.length, 0);
  const prices = list.flatMap(p => p.homes.map(h => Number(h.nightly_rate)).filter(n => n > 0));
  const from = prices.length ? Math.min(...prices) : null;
  const bands = [['Under 2 hours away', 0, 120], ['2 to 4 hours away', 121, 240], ['4 to 6 hours away', 241, MAX_MIN]]
    .map(([t, a, b]) => [t, list.filter(p => p.min >= a && p.min <= b)]).filter(([, l]) => l.length);
  const nearest = list[0];
  const title = `Weekend getaways from ${origin.name}: ${list.length} place${list.length === 1 ? '' : 's'}, ${homesN} hand-picked home${homesN === 1 ? '' : 's'} | Aerva`;
  const description = `Weekend getaways from ${origin.name} within a few hours' drive: ${list.slice(0, 4).map(p => p.name).join(', ')}${list.length > 4 ? ' and more' : ''}. ${homesN} personally reviewed villas and homes${from ? `, from ${inr(from)} a night` : ''}.`;
  const pathOf = (l) => '/stays/' + slugs.byId.get(l.id);
  const qa = [
    [`What are the best weekend getaways from ${origin.name}?`, `On Aerva: ${list.slice(0, 5).map(p => `${p.name} (${drive(p.min)} by road)`).join(', ')}. Every home there is reviewed personally before it is listed.`],
    [`What is the nearest getaway from ${origin.name}?`, `${nearest.name}, ${drive(nearest.min)} by road, with ${nearest.homes.length} Aerva home${nearest.homes.length === 1 ? '' : 's'}${nearest.from ? ` from ${inr(nearest.from)} a night` : ''}.`],
    [`How much does a weekend stay near ${origin.name} cost?`, from ? `Aerva homes within six hours of ${origin.name} start at ${inr(from)} a night, before taxes. Prices for your dates are shown before you pay.` : `Prices for your dates are shown before you pay.`],
    [`When are the next long weekends?`, `See our list of long weekends in India for the next twelve months, with the day to take off to make four days: ${base}/long-weekends`]
  ];
  const list_ld = { '@context': 'https://schema.org', '@type': 'ItemList', name: `Weekend getaways from ${origin.name}`,
    itemListElement: list.map((p, i) => ({ '@type': 'ListItem', position: i + 1, url: base + cityPath(p.name), name: `${p.name}, ${drive(p.min)} from ${origin.name}` })) };
  const body = `
<div class="crumbs"><a href="/">Aerva</a> › <a href="/getaways-from/">Weekend getaways</a> › From ${esc(origin.name)}</div>
<h1>Weekend getaways from ${esc(origin.name)}</h1>
<p class="intro">${list.length} place${list.length === 1 ? '' : 's'} within about six hours' drive of ${esc(origin.name)}, with ${homesN} hand-picked home${homesN === 1 ? '' : 's'}${from ? ` from ${inr(from)} a night` : ''}. The nearest is ${esc(nearest.name)}, ${esc(drive(nearest.min))} by road. Drive times are estimates; every home on Aerva is reviewed personally before it is listed.</p>
${bands.map(([t, l]) => `<h2>${esc(t)}</h2>
<div class="band">${l.map(p => `<a class="dest" href="${esc(cityPath(p.name))}"><b>${esc(p.name)}</b><span>${esc(drive(p.min))} · ${p.homes.length} home${p.homes.length === 1 ? '' : 's'}${p.from ? ` · from ${inr(p.from)} a night` : ''}</span></a>`).join('')}</div>
<div class="grid">${l.flatMap(p => [...p.homes].sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0)).slice(0, 3)).slice(0, 6).map(h => cardHtml(h, pathOf(h))).join('')}</div>`).join('')}
${faqHtml(qa)}
<h2>Getaways from other cities</h2><div class="places">${originsWithPages(listings).filter(o => o.name !== origin.name).map(o => `<a href="${esc(getawaysPath(o.name))}">From ${esc(o.name)}</a>`).join('')}</div>
<p style="margin-top:34px"><a class="btn" style="display:inline-block" href="${esc(searchLink(nearest.name))}">See homes in ${esc(nearest.name)}</a></p>`;
  return page({ title, description, canonical, image: photosOf(nearest.homes[0] || {})[0], jsonLd: [list_ld, faqLd(qa), crumbsLd([['Aerva', base + '/'], ['Weekend getaways', base + '/getaways-from/'], [`From ${origin.name}`, canonical]])], body });
}

// ---- /getaways-from/ ----
function getawaysIndex(listings) {
  const base = siteBase();
  const canonical = base + '/getaways-from/';
  const origins = originsWithPages(listings);
  const title = 'Weekend getaways from Indian cities: hand-picked homes within a short drive | Aerva';
  const description = `Weekend getaways from ${origins.slice(0, 6).map(o => o.name).join(', ')}${origins.length > 6 ? ' and more' : ''}: personally reviewed homes within a few hours' drive, with drive times and prices.`;
  const body = `
<div class="crumbs"><a href="/">Aerva</a> › Weekend getaways</div>
<h1>Weekend getaways</h1>
<p class="intro">Where you can drive to for a weekend from ${origins.length} cit${origins.length === 1 ? 'y' : 'ies'}, with hand-picked homes at the other end.</p>
<div class="band">${origins.map(o => `<a class="dest" href="${esc(getawaysPath(o.name))}"><b>From ${esc(o.name)}</b><span>${o.list.length} place${o.list.length === 1 ? '' : 's'} · nearest ${esc(o.list[0].name)}, ${esc(drive(o.list[0].min))}</span></a>`).join('')}</div>
${origins.length ? '' : '<p class="intro">New homes are being added — check back soon.</p>'}`;
  return page({ title, description, canonical, jsonLd: [{ '@context': 'https://schema.org', '@type': 'ItemList', name: 'Weekend getaways',
    itemListElement: origins.map((o, i) => ({ '@type': 'ListItem', position: i + 1, url: base + getawaysPath(o.name), name: `Weekend getaways from ${o.name}` })) }], body });
}

// ---- /long-weekends ----
// Same rule as the main page (aerva.js longWeekendsAhead): a holiday on a
// Friday or Monday makes three days; on a Thursday or Tuesday, four with one
// day off.
function longWeekends(overrides, now) {
  const OCC = require('../aerva-occasions.js');
  const today = new Date((now || new Date()).toISOString().slice(0, 10) + 'T00:00:00Z');
  const add = (d, n) => new Date(d.getTime() + n * 864e5);
  const iso = (d) => d.toISOString().slice(0, 10);
  const out = [], seen = new Set();
  for (const base of OCC.OCCASIONS) {
    const o = Object.assign({}, base, (overrides || {})[base.id] || {});
    if (o.off) continue;
    for (const y of [today.getUTCFullYear(), today.getUTCFullYear() + 1]) {
      const on = OCC.dateFor(o, y); if (!on) continue;
      const d = new Date(on + 'T00:00:00Z');
      const days = Math.round((d - today) / 864e5);
      if (days < 0 || days > 370) continue;
      const dow = d.getUTCDay();
      let from, to, note = '';
      if (dow === 5) { from = d; to = add(d, 2); }
      else if (dow === 1) { from = add(d, -2); to = d; }
      else if (dow === 4) { from = d; to = add(d, 3); note = 'Take Friday off for four days'; }
      else if (dow === 2) { from = add(d, -3); to = d; note = 'Take Monday off for four days'; }
      else if (dow === 6) { from = add(d, -1); to = add(d, 1); note = 'Falls on a Saturday'; }
      else if (dow === 0) { from = add(d, -1); to = add(d, 1); note = 'Falls on a Sunday'; }
      else continue;
      const key = iso(from) + '_' + iso(to); if (seen.has(key)) continue; seen.add(key);
      out.push({ name: o.name, on, from: iso(from), to: iso(to), nights: Math.round((to - from) / 864e5), note });
    }
  }
  return out.sort((a, b) => a.from.localeCompare(b.from));
}
function longWeekendsPage(overrides, listings) {
  const base = siteBase();
  const canonical = base + '/long-weekends';
  const list = longWeekends(overrides);
  const nice = (s, opts) => new Date(s + 'T00:00:00Z').toLocaleDateString('en-IN', Object.assign({ timeZone: 'UTC' }, opts));
  const range = (w) => `${nice(w.from, { weekday: 'short', day: 'numeric', month: 'short' })} – ${nice(w.to, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}`;
  const origins = originsWithPages(listings).slice(0, 6);
  const years = [...new Set(list.map(w => w.from.slice(0, 4)))].join(' and ');
  const title = `Long weekends in India ${years}: dates, the day to take off, and where to go | Aerva`;
  const description = `${list.length} long weekends in the next twelve months${list[0] ? `, starting with ${list[0].name} (${range(list[0])})` : ''}. Which day to take off for four days, and hand-picked homes for a short break.`;
  const qa = [
    ['How many long weekends are there in the next twelve months?', `${list.length}, counting holidays that fall on a Friday or Monday (three days) and on a Thursday or Tuesday (four days, with one day off).`],
    ['Which long weekend is next?', list[0] ? `${list[0].name}: ${range(list[0])}.${list[0].note ? ' ' + list[0].note + '.' : ''}` : 'Check back soon.'],
    ['Are these dates official?', 'They follow the usual national and festival dates; some festivals move with the moon and by state, so check your own holiday list before you book.']
  ];
  const body = `
<div class="crumbs"><a href="/">Aerva</a> › Long weekends</div>
<h1>Long weekends in India</h1>
<p class="intro">Every long weekend in the next twelve months, with the day to take off where one turns it into four days. Book early: the best homes go first.</p>
${list.map(w => `<div class="lw"><span class="when">${esc(range(w))} · ${w.nights + 1} days</span><h3>${esc(w.name)}</h3>${w.note ? `<p>${esc(w.note)}.</p>` : ''}
<p>${origins.length ? 'Where to go: ' + origins.map(o => `<a href="${esc(getawaysPath(o.name))}">from ${esc(o.name)}</a>`).join(' · ') + ' · ' : ''}<a href="${esc(searchLink('', w.from, w.to))}">See homes free on these dates</a></p></div>`).join('')}
${list.length ? '' : '<p class="intro">Check back soon.</p>'}
${faqHtml(qa)}`;
  const items = { '@context': 'https://schema.org', '@type': 'ItemList', name: 'Long weekends in India',
    itemListElement: list.map((w, i) => ({ '@type': 'ListItem', position: i + 1, name: `${w.name}: ${range(w)}` })) };
  return page({ title, description, canonical, jsonLd: [items, faqLd(qa), crumbsLd([['Aerva', base + '/'], ['Long weekends', canonical]])], body });
}

// ---- /did-you-know ----
function factsPage(facts, listings) {
  const base = siteBase();
  const canonical = base + '/did-you-know';
  const CAT = { places: 'Places', weird: 'Weird', haunted: 'Haunted' };
  const cities = new Set(S.citySummary(listings).map(c => c.slug));
  const list = (facts || []).filter(f => !f.off);
  const title = 'Strange, haunted & wonderful India: travel facts | Aerva';
  const description = `${list.length} surprising travel facts about India: haunted forts, whispering galleries, places that defy belief. Collected by Aerva.`;
  const groups = ['haunted', 'weird', 'places'].map(k => [k, list.filter(f => f.category === k)]).filter(([, l]) => l.length);
  const body = `
<div class="crumbs"><a href="/">Aerva</a> › Strange &amp; wonderful India</div>
<h1>Strange, haunted &amp; wonderful India</h1>
<p class="intro">Travel facts we love: the places, the legends and the oddities that make a trip in India unforgettable. Where we have homes nearby, we say so.</p>
${groups.map(([k, l]) => `<h2>${esc(CAT[k] || k)}</h2>${l.map(f => {
    const cs = slugify(f.city);
    return `<div class="fact"><span class="k">${esc([CAT[f.category], f.region].filter(Boolean).join(' · '))}</span><h3>${esc(f.title)}</h3><p>${esc(f.body)}</p>${cs && cities.has(cs) ? `<p><a href="${esc(cityPath(f.city))}">Stays in ${esc(f.city)} ›</a></p>` : ''}</div>`;
  }).join('')}`).join('')}`;
  const items = { '@context': 'https://schema.org', '@type': 'ItemList', name: 'Strange, haunted & wonderful India',
    itemListElement: list.map((f, i) => ({ '@type': 'ListItem', position: i + 1, name: f.title })) };
  return page({ title, description, canonical, jsonLd: [items, crumbsLd([['Aerva', base + '/'], ['Strange & wonderful India', canonical]])], body });
}

// Extra sitemap entries.
function sitemapUrls(listings) {
  const base = siteBase();
  return [{ loc: base + '/getaways-from/', priority: '0.8' }, ...originsWithPages(listings).map(o => ({ loc: base + getawaysPath(o.name), priority: '0.8' })),
    { loc: base + '/long-weekends', priority: '0.7' }, { loc: base + '/did-you-know', priority: '0.5' }];
}

module.exports = { ORIGINS, getawaysPage, getawaysIndex, longWeekendsPage, longWeekends, factsPage, sitemapUrls, originsWithPages, getawaysFrom };
