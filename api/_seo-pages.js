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
    const prices = c.homes.map(h => S.guestNightly(h)).filter(n => n > 0);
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
  const prices = list.flatMap(p => p.homes.map(h => S.guestNightly(h)).filter(n => n > 0));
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


// ---- About Aerva Stays: how it works and how money is protected ----
// Owner, 25 Nov 2026: Google's AI summary said Aerva has no track record,
// confused it with other "Aerva"s, and said experience hosts set their own
// refund rules. They don't: Aerva sets the rules, hosts pick an option.
// Every statement here mirrors aerva-policies.js; change them together.
// The LLP's legal name and address go here once it is registered.
// reviews: [{ listing, reviews: [{ name, month, score, comment }] }]
// The support promise, in one place (owner, 25 Nov 2026: "our customer
// support who are looking continuously 24/7 to protect guests and hosts",
// then "Change support hours till 11 P.M"). A public promise: keep it true,
// and the same as AERVA_POLICIES.support.contacts.hours and orgLd() in _seo.js.
const pctTxt = (n) => (Math.round(Number(n) * 10) / 10).toString().replace(/\.0$/, '') + '%';
const SUPPORT_LINE = 'Aerva’s support team is on hand every day from 9 AM to 11 PM (India time) to protect guests and hosts.';
function aboutPage(listings, slugs, reviews, fees) {
  const base = siteBase(), canonical = base + '/about';
  const L = require('./_legal').LEGAL, GSTIN = require('./_legal').gstin();
  const rated = listings.filter(l => Number(l.review_count) > 0 && Number(l.rating) > 0);
  const totalReviews = rated.reduce((n, l) => n + Number(l.review_count), 0);
  const avg = totalReviews ? rated.reduce((n, l) => n + Number(l.rating) * Number(l.review_count), 0) / totalReviews : null;
  const cities = S.citySummary(listings);
  const quotes = [];
  (reviews || []).forEach(({ listing, reviews: rs }) => (rs || []).filter(r => r.comment && r.comment.trim().length >= 20).slice(0, 2).forEach(r => quotes.push({ l: listing, r })));
  const monthName = (m) => { if (!m) return ''; const d = new Date(m + '-01T00:00:00Z'); return isNaN(d) ? '' : d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }); };
  const qa = [
    ['Is Aerva safe to book with?', 'You pay Aerva, not the host, through Razorpay’s secure checkout. The host is paid only after your stay begins, and the first booking at every home is paid to the host only after that guest checks out. If the home is not as listed, report it by 10 AM the day after check-in and Aerva reviews it.'],
    ['How do I pay on Aerva?', 'UPI, credit and debit cards, net banking and wallets, all through Razorpay. Aerva never sees or stores your card number or UPI PIN.'],
    ['Who refunds me, Aerva or the host?', 'Aerva. Your payment is held by Aerva and every refund is made by Aerva, back to your original payment method, under Aerva’s published rules.'],
    ['Can I list several properties, or manage them for an owner?', 'Yes. Hosts run any number of properties from one dashboard, and can add co-hosts or a property management company, each paid their own share. Individual homes, boutique hotels and resorts are all welcome.'],
    ['How does Aerva help hosts grow?', 'Every home gets its own page on Google and appears on city, weekend-getaway and long-weekend pages. Each listing shows the next steps to get more bookings, Arya suggests prices and offers and checks what worked, and messages to guests can run automatically.'],
    ['Who decides the refund if I cancel?', 'Aerva sets the refund rules. Each home and experience uses one of Aerva’s two policies, Flexible or Firm, shown before you pay, and the host cannot change the brackets. Only in the last few days before check-in does the host choose the refund.'],
    ['What if the host cancels?', 'Everything you paid, including GST and Aerva’s service fee, is held for you as Aerva credit for up to 6 months, which you can use or have refunded at any time. If the host cancels within 48 hours of check-in you also get a coupon worth 10% of the booking, paid for by the host.'],
    ['Should I pay a host directly to get a better price?', 'No. Payments outside Aerva are not protected and are against Aerva’s rules; Aerva Messages blocks requests to pay directly. Ask the host for an offer inside Aerva instead.'],
    ['When is Aerva support available?', 'Every day from 9 AM to 11 PM, India time. You can raise a request in the Help centre at any hour; requests made overnight are answered first thing in the morning, with safety reports first.'],
    ['Is Aerva the same as aerva.com?', 'No. Aerva Stays (aerva.in) is a booking platform for holiday homes and villas, founded in Pune, India. It is not related to Aerva Inc. at aerva.com or to other companies with similar names.']
  ];
  const title = 'About Aerva Stays: luxury, heritage & modern stays, booked safely | Aerva';
  const description = 'Aerva Stays (aerva.in): hand-picked luxury villas, heritage and modern homes, hotels, resorts and experiences, founded in Pune. Every listing is checked, guests pay securely through Razorpay, hosts are paid after check-in, refunds follow Aerva’s rules, and support is on hand every day until 11 PM.';
  const body = `
<div class="crumbs"><a href="/">Aerva</a> › About</div>
<h1>About Aerva Stays</h1>
<p class="intro">Aerva Stays (aerva.in) is a booking platform for hand-picked stays and holidays: luxury villas, classic and heritage homes, vintage bungalows, modern apartments, boutique hotels and resorts, trending weekend stays and local experiences. We believe a stay should feel personal and be completely safe to book, wherever you travel. Founded in Pune, Aerva starts in India${cities.length ? `, with homes in ${esc(cities.slice(0, 6).map(c => c.name).join(', '))}` : ''}, and is growing city by city towards the world’s best places to stay. Aerva is not related to Aerva Inc. (aerva.com) or other companies with similar names.</p>
${totalReviews ? `<p class="sub"><span class="star">★</span> ${avg.toFixed(1)} average from ${totalReviews} guest review${totalReviews === 1 ? '' : 's'} of homes on Aerva. Only guests who booked and stayed can review.</p>` : ''}

<h2>Why Aerva is different</h2>
<p class="intro">Holiday rentals in India have long meant high fees, complicated rules, payments made on trust and nobody to call when it goes wrong. Aerva was built to fix those gaps in hospitality, for guests and hosts alike: simple policies, easy travel and a clean, simple way to book.</p>
<div class="band">
  <div class="dest"><b>Low commission, better service</b><span>${fees && fees.host != null ? `Hosts pay ${esc(pctTxt(fees.host))} commission. Guests see prices with Aerva's ${esc(pctTxt(fees.guest))} service fee already in them, so there are no surprise fees at checkout` : 'Low fees, shown before anyone commits'}. What we keep goes into checking homes, protecting payments and support, not into extra charges.</span></div>
  <div class="dest"><b>Arya, your travel companion</b><span>Arya suggests places worth discovering and stays picked for you, and helps hosts price, promote and improve their homes. Ollie the owl shares surprising travel facts and walks first-time visitors around the site.</span></div>
  <div class="dest"><b>AI-assisted support, real people behind it</b><span>Aerva Support in Messages answers straight away from Aerva’s policies and your own bookings. Need more? Speak to an agent in the same chat, every day from 9 AM to 11 PM.</span></div>
  <div class="dest"><b>Refunds are in Aerva’s hands</b><span>Your money is held by Aerva, not the host, and every refund is made by Aerva itself, under Aerva’s published rules, straight back to how you paid.</span></div>
  <div class="dest"><b>Simple policies, easy travel</b><span>Two refund policies for every home, written in plain words and shown before you pay. No fine print that differs from host to host.</span></div>
  <div class="dest"><b>Book together, pay separately</b><span>Planning with friends? One person books and everyone pays their own share, each with their own receipt and their own protection.</span></div>
  <div class="dest"><b>Gift a stay</b><span>Book a getaway for family or friends. They get everything they need for the stay; the price stays between you and Aerva.</span></div>
  <div class="dest"><b>Ratings that keep everyone honest</b><span>Every home has its own rating, every host a rating and badge, and hosts rate guests too. Each home also shows its host cancellation rate, so you can see how reliable a booking is before you pay.</span></div>
  <div class="dest"><b>Clear agreements, clear check-in</b><span>Every booking is covered by Aerva’s booking agreement, accepted by the guest, and the host agreement each host signs, so both sides know their duties. Check-in details, directions and the host’s contact reach you once your booking is confirmed.</span></div>
  <div class="dest"><b>Calendar sync</b><span>Hosts link their Aerva calendar with Airbnb, Booking.com, Agoda and Vrbo, so a date booked anywhere closes everywhere and double bookings don’t happen.</span></div>
  <div class="dest"><b>Verified on both sides</b><span>Sign in with Google or a one-time code. Hosts verify a government ID and their bank account before they are paid; guests may be asked for a photo ID before a stay is confirmed, checked automatically or through DigiLocker.</span></div>
  <div class="dest"><b>Built for every kind of host</b><span>Individual homeowners, boutique hotels and resorts, and property managers. Run many properties from one dashboard, add co-hosts or a property management company, and each is paid their own share.</span></div>
  <div class="dest"><b>Recommendations for you</b><span>Stays picked for your taste, trending places for the coming long weekend, and getaways within a few hours of your city.</span></div>
  <div class="dest"><b>Things to do around</b><span>Hosts recommend their favourite restaurants, walks and sights nearby, and Aerva suggests places and local experiences worth the trip.</span></div>
  <div class="dest"><b>Deliveries and home services</b><span>See before you book whether Blinkit, Zepto, Urban Company and others deliver to the home, to the door or the gate, and at what hours.</span></div>
  <div class="dest"><b>What makes each stay special</b><span>Every host can tell the story of their place and its highlights, so you know what makes it worth choosing, not just how many bedrooms it has.</span></div>
</div>

<h2>Grow with Aerva: for hosts and business owners</h2>
<p class="intro">Aerva is built to help owners earn more from every property, not just to list it.</p>
<div class="band">
  <div class="dest"><b>Your homes, highlighted</b><span>Every home gets its own page on Google, and appears on city pages, “getaways from” pages for 18 cities and long-weekend pages. Your story, highlights and chosen cover photo lead, and Arya features homes to guests who are likely to love them.</span></div>
  <div class="dest"><b>Steps to get more bookings</b><span>Each listing shows exactly what to improve next: photos, details, prices or availability. One tap takes you there.</span></div>
  <div class="dest"><b>Arya, your growth advisor</b><span>Arya suggests prices, offers for long weekends and promotions, and then checks how your bookings changed after each change, so you know what worked.</span></div>
  <div class="dest"><b>Less work, happier guests</b><span>Automatic check-in and check-out messages, scheduled messages, ready-made templates and calendar sync with other sites keep things running while you sleep.</span></div>
  <div class="dest"><b>Clear earnings</b><span>See what each booking pays, when it is paid and why, with commission, co-host shares and tax shown line by line.</span></div>
</div>

<h2>Guest feedback shapes Aerva</h2>
<p class="intro">After every stay, guests and hosts review each other, and those reviews are published honestly. Beyond reviews, Aerva studies what guests search for, choose and skip, which prices and places they look for, and how many steps it takes them to book. Those findings turn into improvements: simpler booking, better recommendations, and clear advice to hosts on what guests want most.</p>

<h2>Every home is checked first</h2>
<p class="intro">A home or experience is visible to guests only after Aerva’s team has reviewed it: the photos, the address on the map, the description, prices and house rules. Hosts verify their identity and bank account before they are paid. Reviews come only from guests who booked through Aerva, and neither the host nor the guest sees the other’s review until both are in, so reviews stay honest.</p>

<h2>How you pay</h2>
<p class="intro">You pay the full amount when you book, on Aerva, through <b>Razorpay</b>: UPI (Google Pay, PhonePe, Paytm and others), credit and debit cards, net banking and wallets. Razorpay is authorised by the Reserve Bank of India as a payment aggregator and is PCI DSS Level 1 certified. Your card number, CVV and UPI PIN are entered in Razorpay’s secure window: Aerva never sees or stores them. Your booking is confirmed only after the payment is confirmed, and the confirmation, with your booking code and a PDF, is emailed to you.</p>

<h2>How your money is protected</h2>
<div class="faq">
<details open><summary>You pay Aerva, not the host</summary><p>The money is held by Aerva until your stay begins. Hosts are paid the day after check-in (for an experience, the day after its date), to their verified bank account. The first booking at every home is paid to its host only after that first guest has checked out.</p></details>
<details open><summary>Check-in promise</summary><p>If, when you arrive, the home does not exist, is not as listed or is not available, report it from My Bookings with a photo, by 10 AM the day after check-in. While your report is open, the host is not paid. If Aerva upholds it, you are refunded and the host is not paid for that booking.</p></details>
<details><summary>If the host cancels</summary><p>Everything you paid, GST and Aerva’s service fee included, is held for you as Aerva credit for up to 6 months: use it for another stay, or have it refunded to your original payment method at any time. Whatever is left at the end is refunded automatically. Within 48 hours of check-in you also get a coupon worth 10% of the booking, paid for by the host.</p></details>
<details><summary>Security deposits</summary><p>A deposit, where a home asks for one, is always refunded to your original payment method, never kept as credit, once 24 hours have passed after check-out with no damage reported. A host who reports damage must do it through Aerva with photos, and Aerva decides.</p></details>
<details><summary>Natural disasters and government orders</summary><p>If a flood, landslide, lockdown or road closure stops you reaching the stay, cancel with proof at any time before check-in. Aerva decides on the proof, and the host cannot decline it.</p></details>
<details><summary>Never pay outside Aerva</summary><p>A payment made directly to a host, by UPI or cash, is not covered by any of this. Aerva Messages blocks requests to pay or book outside Aerva. If a host asks you to, tell Aerva.</p></details>
</div>

<h2>Refunds are in Aerva’s hands</h2>
<p class="intro">Aerva holds your payment and makes every refund itself; hosts never handle your money and do not write their own refund rules. Every home and every experience uses one of Aerva’s two policies, chosen by the host and shown before you pay:</p>
<div class="band">
  <div class="dest"><b>Flexible</b><span>30+ days before check-in: full refund · 10–29 days: 80% · 5–9 days: 50% · 2–4 days: 30% · under 2 days: the host decides.</span></div>
  <div class="dest"><b>Firm</b><span>30+ days before check-in: full refund · 5–29 days: 50% · under 5 days: the host decides.</span></div>
</div>
<p class="intro" style="margin-top:12px">Refunds cover the booking price and its GST at those percentages; Aerva’s service fee is not refunded when a guest changes their plans. Some homes also offer a free-cancellation add-on at checkout: full refund until 48 hours before check-in. Refunds go back to your original payment method; banks usually take a few working days to show them. The full rules are on the <a href="/index.html?view=policies">Policies page</a>.</p>

<h2>Support every day, until 11 PM</h2>
<p class="intro">${esc(SUPPORT_LINE)} Aerva’s automatic checks run around the clock on every booking, payment, cancellation and report, so problems are caught early, and both sides are treated fairly: guests are protected from homes that are not as promised, and hosts are protected from damage, no-shows and unfair claims. Safety reports go to the top of the queue.</p>
<p class="intro" style="margin-top:8px">Message your host in Aerva Messages, or raise a request in the <a href="/index.html?view=help">Help centre</a> at any hour; every request gets a reference number, and overnight requests are answered from 9 AM. You can also write to <a href="mailto:hello@aerva.in">hello@aerva.in</a>.</p>

${quotes.length ? `<h2>What guests say</h2>${quotes.slice(0, 8).map(({ l, r }) => `<div class="rev"><b>${esc(r.name || 'Guest')}</b>${r.score ? ` · <span class="star">★</span> ${Number(r.score).toFixed(1)}` : ''} · stayed at <a href="${esc('/stays/' + slugs.byId.get(l.id))}">${esc(l.property_name)}</a>${l.city ? ', ' + esc(l.city) : ''}${monthName(r.month) ? ' · ' + esc(monthName(r.month)) : ''}<p>${esc(String(r.comment).slice(0, 400))}</p></div>`).join('')}` : ''}

${faqHtml(qa)}
<h2>Who runs Aerva</h2>
<p class="intro">Aerva Stays is operated by <b>${esc(L.name)}</b>, a limited liability partnership registered in India under the Limited Liability Partnership Act, 2008.</p>
<div class="faq"><details open><summary>Company details</summary><p>
LLP identification number (LLPIN): ${esc(L.llpin)}<br>
Incorporated: 14 December 2026, Ministry of Corporate Affairs<br>
PAN: ${esc(L.pan)}<br>
${GSTIN ? `GSTIN: ${esc(GSTIN)}<br>` : 'GSTIN: applied for<br>'}
Registered office: ${esc(L.officeShown)}<br>
Email: <a href="mailto:${esc(L.email)}">${esc(L.email)}</a></p></details></div>

<p style="margin-top:28px"><a class="btn" style="display:inline-block" href="/index.html">Find a stay</a></p>`;
  const about = { '@context': 'https://schema.org', '@type': 'AboutPage', '@id': canonical, url: canonical, name: 'About Aerva Stays', description, about: { '@id': base + '/#org' } };
  // Each home carries its own rating, as on its own page; no rating is
  // claimed for Aerva itself (Google does not show self-reviews).
  const homes = rated.length ? { '@context': 'https://schema.org', '@type': 'ItemList', name: 'Rated homes on Aerva', itemListElement: rated.slice(0, 20).map((l, i) => ({
    '@type': 'ListItem', position: i + 1, item: { '@type': 'LodgingBusiness', name: l.property_name, url: base + '/stays/' + slugs.byId.get(l.id),
      address: { '@type': 'PostalAddress', addressLocality: l.city || undefined, addressCountry: 'IN' },
      aggregateRating: { '@type': 'AggregateRating', ratingValue: Number(Number(l.rating).toFixed(1)), reviewCount: Number(l.review_count), bestRating: 5, worstRating: 1 } } })) } : null;
  return page({ title, description, canonical, jsonLd: [S.orgLd(), about, homes, faqLd(qa), crumbsLd([['Aerva', base + '/'], ['About', canonical]])], body });
}

// Extra sitemap entries.
function sitemapUrls(listings) {
  const base = siteBase();
  return [{ loc: base + '/getaways-from/', priority: '0.8' }, ...originsWithPages(listings).map(o => ({ loc: base + getawaysPath(o.name), priority: '0.8' })),
    { loc: base + '/long-weekends', priority: '0.7' }, { loc: base + '/about', priority: '0.6' }, { loc: base + '/index.html?view=policies', priority: '0.4' }, { loc: base + '/index.html?view=help', priority: '0.4' }, { loc: base + '/did-you-know', priority: '0.5' }];
}

module.exports = { aboutPage, ORIGINS, getawaysPage, getawaysIndex, longWeekendsPage, longWeekends, factsPage, sitemapUrls, originsWithPages, getawaysFrom };
