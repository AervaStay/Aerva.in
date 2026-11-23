// /aerva-occasions.js
// Aerva dresses for the day. Loaded by index.html (and readable by the API
// with require(), which is why it ends with the module.exports dance at the
// bottom — same trick as aerva-policies.js).
//
// Owner, 21 Nov 2026, four decisions:
//   1. WHICH — "All major faiths + national days". The widest welcome: a
//      travel brand in India that dressed for some communities and not
//      others would be saying something it does not mean to say.
//   2. HOW LOUD — "Subtle: accents and a soft wash". Accent colour and a
//      faint background tint, nothing behind the text. The brand's own
//      typography and colours are being reworked after cash-flow positive,
//      so a loud theme now would be decorating something about to change.
//   3. DATES — "Both": fixed dates in this file, an admin section to add,
//      move or switch any of them off.
//   4. WHO SEES IT — everyone, wherever they are. Onam shows in Mumbai.
//
// A NOTE ON THE DATES.
// The fixed occasions — New Year, Republic Day, Independence Day, Gandhi
// Jayanti, Christmas — are the same every year and need nothing.
//
// The rest move with the lunar and luni-solar calendars. Owner, 22 Nov
// 2026: "for Diwali and all keys next 3 years hardcoded". They were looked
// up, not guessed: a wrong date would hang the site with lamps the day
// after Diwali. Where sources disagreed, the Indian gazetted date is used
// and the window either side covers the alternative.
//
// How confident each one is, honestly:
//   Diwali, Pongal, Baisakhi, Onam — several independent calendars agree
//     exactly.
//   Holi — for 2027 most sources say 22 March (Holika Dahan on the 21st);
//     one says the 23rd. The one-day window covers both.
//   Ganesh Chaturthi, Navratri, Durga Puja — agreed across calendars.
//     Durga Puja is anchored on Shashthi and runs to Dashami.
//   BOTH EIDS — these depend on the moon actually being sighted, so no
//     published date is ever final and sources differ by a day. The
//     one-day window either side exists for exactly that reason. 2029 is
//     deliberately absent: no source worth trusting yet.
//   Guru Nanak Jayanti — 2029 absent for the same reason.
//
// An occasion with no date for the current year simply does not show.
// Nothing breaks, nothing is half-drawn. Admin → Occasions is how a date
// gets corrected without a deploy, and how 2030 gets added.

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AervaOccasions = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Each palette is two values and no more: the accent that replaces
  // Aerva's gold, and a wash laid behind the page at very low opacity.
  // Both are checked against the body text for contrast — the wash never
  // goes darker than #f0e8dc territory, so nothing becomes hard to read.
  const OCCASIONS = [
    // ---- Fixed dates. These are the same every year. ----
    { id: 'new-year', name: 'New Year', greeting: 'Happy New Year',
      month: 1, day: 1, before: 1, after: 1,
      accent: '#7c6030', wash: '#f7f1e6' },
    { id: 'republic-day', name: 'Republic Day', greeting: 'Happy Republic Day',
      month: 1, day: 26, before: 0, after: 0,
      accent: '#1a6b4a', wash: '#f3f6f1' },
    { id: 'independence-day', name: 'Independence Day', greeting: 'Happy Independence Day',
      month: 8, day: 15, before: 0, after: 0,
      accent: '#1a6b4a', wash: '#f3f6f1' },
    { id: 'gandhi-jayanti', name: 'Gandhi Jayanti', greeting: null,
      month: 10, day: 2, before: 0, after: 0,
      accent: '#5d6b53', wash: '#f4f5f0' },
    { id: 'christmas', name: 'Christmas', greeting: 'Merry Christmas',
      month: 12, day: 25, before: 2, after: 1,
      accent: '#7a2f2f', wash: '#f7f0ee' },

    // ---- Moving dates. Filled in from Admin → Occasions. ----
    // dates: { '2027': '2027-MM-DD', ... }. Empty means "do not show".
    { id: 'diwali', name: 'Diwali', greeting: 'Happy Diwali',
      dates: { '2027': '2027-10-29', '2028': '2028-10-17', '2029': '2029-11-05' }, before: 1, after: 2, accent: '#8a5a16', wash: '#f9f1e3' },
    { id: 'holi', name: 'Holi', greeting: 'Happy Holi',
      dates: { '2027': '2027-03-22', '2028': '2028-03-11', '2029': '2029-03-01' }, before: 1, after: 1, accent: '#a8457a', wash: '#f8f0f4' },
    { id: 'eid-al-fitr', name: 'Eid al-Fitr', greeting: 'Eid Mubarak',
      dates: { '2027': '2027-03-10', '2028': '2028-02-27' }, before: 1, after: 1, accent: '#1f6b63', wash: '#eff5f4' },
    { id: 'eid-al-adha', name: 'Eid al-Adha', greeting: 'Eid Mubarak',
      dates: { '2027': '2027-05-17', '2028': '2028-05-05' }, before: 1, after: 1, accent: '#1f6b63', wash: '#eff5f4' },
    { id: 'navratri', name: 'Navratri', greeting: 'Happy Navratri',
      dates: { '2027': '2027-09-30', '2028': '2028-09-19', '2029': '2029-10-08' }, before: 0, after: 8, accent: '#9a3f6b', wash: '#f8f0f5' },
    { id: 'durga-puja', name: 'Durga Puja', greeting: 'Shubho Bijoya',
      dates: { '2027': '2027-10-06', '2028': '2028-09-24', '2029': '2029-10-12' }, before: 1, after: 4, accent: '#a33f2f', wash: '#f9f0ed' },
    { id: 'ganesh-chaturthi', name: 'Ganesh Chaturthi', greeting: 'Ganpati Bappa Morya',
      dates: { '2027': '2027-09-04', '2028': '2028-08-23', '2029': '2029-09-11' }, before: 0, after: 2, accent: '#8a5a16', wash: '#f9f2e6' },
    { id: 'pongal', name: 'Pongal', greeting: 'Happy Pongal',
      dates: { '2027': '2027-01-15', '2028': '2028-01-15', '2029': '2029-01-14' }, before: 1, after: 2, accent: '#6f5410', wash: '#f9f4e4' },
    { id: 'onam', name: 'Onam', greeting: 'Happy Onam',
      dates: { '2027': '2027-09-12', '2028': '2028-09-01', '2029': '2029-08-22' }, before: 1, after: 2, accent: '#3f7a46', wash: '#f1f6f1' },
    { id: 'baisakhi', name: 'Baisakhi', greeting: 'Happy Baisakhi',
      dates: { '2027': '2027-04-14', '2028': '2028-04-13', '2029': '2029-04-14' }, before: 0, after: 1, accent: '#8a5a16', wash: '#f9f2e6' },
    { id: 'guru-nanak-jayanti', name: 'Guru Nanak Jayanti', greeting: null,
      dates: { '2027': '2027-11-14', '2028': '2028-11-02' }, before: 0, after: 0, accent: '#6f5410', wash: '#f9f4e4' }
  ];

  // Today in India, whatever the viewer's own clock says. A guest in London
  // sees Diwali on the Indian day, because that is the day it is.
  function todayIST(now) {
    const d = now ? new Date(now) : new Date();
    // Shift to IST, then read the date off the UTC fields — the usual way
    // to get "what day is it in India" without a timezone library.
    return new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  }

  const addDays = (iso, n) => {
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const pad = (n) => (n < 10 ? '0' : '') + n;

  // The one date this occasion falls on in a given year, or null.
  //
  // Anything that is not a real YYYY-MM-DD is treated as "no date set".
  // The dates for the moving festivals are typed by a person in Admin →
  // Occasions, and a typo there must leave the site in its own colours,
  // not throw while the page is painting. (Caught by occasions_test.js on
  // 21 Nov 2026: "2027-13-45" and "not-a-date" both reached Date.parse.)
  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  function realDate(iso) {
    if (!ISO.test(String(iso || ''))) return null;
    const d = new Date(iso + 'T00:00:00Z');
    // Round-tripping catches 2027-02-30, which Date happily rolls forward.
    return !isNaN(d) && d.toISOString().slice(0, 10) === iso ? iso : null;
  }

  function dateFor(occ, year) {
    if (occ.month && occ.day) return realDate(`${year}-${pad(occ.month)}-${pad(occ.day)}`);
    const from = occ.dates || {};
    return realDate(from[String(year)]);
  }

  // Which occasion is showing today. `overrides` is what the admin section
  // saves: { id: { dates: {...}, off: true, accent, wash } }, merged over
  // the table above so nothing here has to be edited to fix a date.
  function current(now, overrides) {
    const today = todayIST(now);
    const year = Number(today.slice(0, 4));
    const over = overrides || {};
    let best = null;
    for (const base of OCCASIONS) {
      const o = Object.assign({}, base, over[base.id] || {});
      if (o.off) continue;
      // A date can land in the next year's table when the window straddles
      // New Year, so both are worth asking.
      for (const y of [year, year - 1]) {
        const on = dateFor(o, y);
        if (!on) continue;
        const from = addDays(on, -Math.abs(o.before || 0));
        const to = addDays(on, Math.abs(o.after || 0));
        if (today < from || today > to) continue;
        // On the day itself beats a day either side, so two overlapping
        // occasions never fight over the page.
        const distance = Math.abs(Date.parse(today) - Date.parse(on));
        if (!best || distance < best.distance) best = { occasion: o, on, distance };
      }
    }
    return best ? describe(best.occasion, best.on) : null;
  }

  // THE PHOTO BAND EFFECT (owner, 23 Nov 2026). Each occasion has one by
  // default; Admin → Occasions can pick another, make it subtle, change the
  // greeting or hide it. aerva-occasion-fx.js draws them.
  const EFFECTS = [
    { id: 'newyear', name: 'Fireworks and gold confetti' },
    { id: 'tricolour', name: 'Tricolour light and petals' },
    { id: 'diwali', name: 'Hanging diyas and rising sparks' },
    { id: 'holi', name: 'Colour clouds and gulal' },
    { id: 'eid', name: 'Crescent moon, lanterns and stars' },
    { id: 'christmas', name: 'Snowfall and fairy lights' },
    { id: 'navratri', name: 'Marigold toran and mandala' },
    { id: 'ganesh', name: 'Marigold petal shower' },
    { id: 'harvest', name: 'Flower rangoli and petals' },
    { id: 'charkha', name: 'A quiet turning charkha' },
    { id: 'lamps', name: 'Lamps rising in warm light' },
    { id: 'none', name: 'No effect (colours only)' }
  ];
  const DEFAULT_EFFECT = {
    'new-year': 'newyear', 'republic-day': 'tricolour', 'independence-day': 'tricolour',
    'gandhi-jayanti': 'charkha', 'christmas': 'christmas', 'diwali': 'diwali', 'holi': 'holi',
    'eid-al-fitr': 'eid', 'eid-al-adha': 'eid', 'navratri': 'navratri', 'durga-puja': 'navratri',
    'ganesh-chaturthi': 'ganesh', 'pongal': 'harvest', 'onam': 'harvest', 'baisakhi': 'harvest',
    'guru-nanak-jayanti': 'lamps'
  };
  const effectOk = (e) => EFFECTS.some(x => x.id === e);
  // What the page needs to dress for one occasion, overrides already merged.
  function describe(o, on) {
    const effect = effectOk(o.effect) ? o.effect : (DEFAULT_EFFECT[o.id] || 'none');
    return { id: o.id, name: o.name, on: on || null, accent: o.accent, wash: o.wash,
             greeting: o.greetingOff ? null : (o.greeting || null),
             effect, strength: o.strength === 'subtle' ? 'subtle' : 'festive' };
  }

  // The two custom properties index.html already themes from. Returns ''
  // when there is nothing on, so the brand's own colours stand.
  function cssFor(occ) {
    if (!occ || !occ.accent) return '';
    return `:root{--occasion-accent:${occ.accent};--occasion-wash:${occ.wash || 'transparent'};}`;
  }

  return { OCCASIONS, EFFECTS, DEFAULT_EFFECT, current, describe, cssFor, dateFor, _todayIST: todayIST };
});
