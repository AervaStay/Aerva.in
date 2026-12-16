// /api/_describe-home.js — Arya writes a first draft of a home's description
// for the host (owner, 17 Dec 2026: "Arya drafts the description from the
// details, the host just edits it"). Not an endpoint: submit-listing.js
// POST { describeHome: { ...form facts } }.
//
// Rules:
// - Only the facts the host typed or ticked are used. Nothing is invented:
//   no views, distances, awards or prices that were not given.
// - English, clear complete sentences, no contact details, no prices.
// - Nothing is saved. The draft goes into the form; the host edits it and
//   it is checked like any other description when the listing is sent.
// - 10 drafts a day per account. With no AI (no key, budget used up, or an
//   error), a plain draft is built from the same facts, so the button
//   always gives the host something to start from.

const LIMIT_PER_DAY = 10;

function clean(v, max) {
  return String(v == null ? '' : v).replace(/[<>{}\[\]`]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}
function list(v, max, each) {
  return (Array.isArray(v) ? v : []).map(x => clean(x, each)).filter(Boolean).slice(0, max);
}
function joinWords(a) {
  if (a.length <= 1) return a.join('');
  return a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
}
const article = (w) => /^[aeiou]/i.test(w) ? 'an' : 'a';
const lc = (s) => s.toLowerCase().replace(/^bbq \/ grill$/, 'barbecue grill').replace(/ \/ /g, ' or ').replace(/\bwifi\b/g, 'Wi-Fi').replace(/\btv\b/g, 'TV');

// "Apartment / Flat" → "apartment", "Entire Home / Villa" → "home".
function homeWord(type) {
  const t = String(type || '').toLowerCase();
  if (!t) return 'home';
  if (/villa|entire home/.test(t)) return 'home';
  if (/suite within/.test(t)) return 'suite';
  return t.split('/')[0].replace(/\(.*?\)/g, '').trim() || 'home';
}
const sentence = (s) => { const t = s.trim(); return t ? t[0].toUpperCase() + t.slice(1).replace(/([^.!?])$/, '$1.') : ''; };

function readFacts(b = {}) {
  const n = (v, lo, hi) => { const x = Math.round(Number(v)); return Number.isFinite(x) && x >= lo && x <= hi ? x : null; };
  return {
    name: clean(b.name, 80),
    type: clean(b.type, 40),
    city: clean(b.city, 60),
    area: clean(b.area, 60),
    bedrooms: n(b.bedrooms, 0, 50),
    guests: n(b.guests, 1, 100),
    amenities: list(b.amenities, 40, 50),
    services: list(b.services, 10, 50),
    pets: b.pets === 'yes' ? 'yes' : (b.pets === 'no' ? 'no' : ''),
    checkIn: clean(b.checkIn, 10),
    checkOut: clean(b.checkOut, 10),
    notes: clean(b.notes, 1200)
  };
}

// The plain draft: always available, always grammatical.
function plainDraft(f) {
  const kind = homeWord(f.type);
  const where = f.area && f.city ? `${f.area}, ${f.city}` : (f.area || f.city);
  const s = [];
  let first = `${f.name || 'This home'} is ${article(kind)} ${kind}`;
  if (where) first += ` in ${where}`;
  if (f.bedrooms) first += ` with ${f.bedrooms} bedroom${f.bedrooms === 1 ? '' : 's'}`;
  s.push(first + '.');
  if (f.guests) s.push(`It sleeps up to ${f.guests} guest${f.guests === 1 ? '' : 's'}, which makes it a good fit for ${f.guests <= 2 ? 'couples and solo travellers' : f.guests <= 6 ? 'families and small groups' : 'larger families and groups'}.`);
  // "a kitchen", "a private pool"; "Wi-Fi", "hot water" stay as they are.
  const countable = /^(kitchen|private pool|balcony|garden|fireplace|tv|washing machine|refrigerator|workspace|elevator|gym|hot tub|barbecue|bonfire area|smoke detector|first aid kit|crib)/;
  const top = f.amenities.slice(0, 8).map(lc).map(a => countable.test(a) ? article(a) + ' ' + a : a);
  if (top.length) s.push(`The home has ${joinWords(top)}.`);
  if (f.services.length) s.push(`On request, the host can arrange ${joinWords(f.services.map(lc).map(x => x.replace(/ (included|on request)$/, '').replace(/^in-house/, 'an in-house')))}.`);
  if (f.pets === 'yes') s.push('Pets are welcome.');
  if (f.checkIn && f.checkOut) s.push(`Check-in is from ${f.checkIn} and check-out is by ${f.checkOut}.`);
  if (f.notes) s.push(f.notes.split(/(?<=[.!?])\s+/).map(sentence).join(' '));
  return s.join(' ');
}

const SYSTEM = `You write the description of a holiday home for its host, for Aerva, a boutique stays platform in India.
Rules:
- Use ONLY the facts given. Never invent views, distances, landmarks, awards, history, ratings or anything not given.
- English only. Warm, calm and professional. Clear, complete sentences with correct grammar and punctuation. No emojis, no exclamation marks, no headings, no lists, no markdown.
- 90 to 160 words, in two short paragraphs: first the home and who it suits, then comfort and practical details.
- Never include prices, discounts, phone numbers, emails, links, social media handles or payment instructions.
- If the host's own notes are given, keep their meaning and any specific details, and improve the writing.
Reply with the description text only.`;

async function aiDraft(sql, f, accountId) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  const budget = require('./_ai-budget');
  try { await budget.check(sql, { kind: 'other', by: null }); } catch (e) { return null; }
  const model = process.env.DESCRIBE_HOME_MODEL || process.env.SUPPORT_CHAT_MODEL || 'claude-haiku-4-5-20251001';
  const facts = JSON.stringify({ ...f, notes: undefined });
  const user = `Facts about the home: ${facts}` + (f.notes ? `\nThe host's own notes: """${f.notes}"""` : '');
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 500, system: SYSTEM, messages: [{ role: 'user', content: user }] })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return null;
    await budget.record(sql, { kind: 'other', by: null, model: d.model || model, usage: d.usage || {} });
    const text = (d.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
    // Only real prose is used: long enough, sentences, no code or JSON.
    if (!text || text.length < 60 || /[{}<>\[\]]|```/.test(text) || !/[a-z]{3,}.*\./i.test(text)) return null;
    return text;
  } catch (e) { return null; } finally { clearTimeout(timer); }
}

// Last checks on any draft: plain text, no contact details, no prices.
function finish(text) {
  let t = String(text || '').replace(/[*#_`>]/g, '').replace(/[<>]/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  // Any sentence with contact details is dropped whole, so nothing like
  // "call me on" is left behind.
  const contact = /[\w.+-]+@[\w-]+\.[\w.-]+|\b(https?:\/\/|www\.)|(^|\s)@[\w.]{3,}|\+?\d[\d\s-]{7,}\d|\b(call|whatsapp|whats app|dm|instagram|telegram)\b|₹|\b(rs\.?|inr)\s?\d/i;
  t = t.split(/\n\n/).map(par => par.split(/(?<=[.!?])\s+/).filter(x => !contact.test(x)).join(' ')).filter(Boolean).join('\n\n');
  // (Prices are dropped the same way: they live in their own fields.)
  return t.slice(0, 1500).trim();
}

async function describeHome(sql, logAudit, accountId, body) {
  const f = readFacts(body);
  if (!f.type && !f.city && !f.amenities.length && !f.notes) {
    throw Object.assign(new Error('Fill in the property type, location and amenities first, then Arya can write a draft.'), { isUserFacing: true, status: 400 });
  }
  let used = 0;
  try {
    used = Number((await sql`SELECT count(*)::int AS n FROM audit_log WHERE action = 'listing_description_drafted'
                             AND actor_identifier = ${String(accountId)} AND created_at > now() - interval '1 day'`)[0].n) || 0;
  } catch (e) { used = 0; }
  if (used >= LIMIT_PER_DAY) {
    throw Object.assign(new Error('Arya has written 10 drafts for you today. Edit the last one, or try again tomorrow.'), { isUserFacing: true, status: 429 });
  }
  const ai = await aiDraft(sql, f, accountId);
  let text = ai ? finish(ai) : '';
  if (text.length < 60) text = finish(plainDraft(f));
  await logAudit(sql, { action: 'listing_description_drafted', success: true, actorType: 'guest', actorIdentifier: String(accountId),
    metadata: { by: ai && text === finish(ai) ? 'ai' : 'plain', length: text.length } });
  return { description: text, left: Math.max(0, LIMIT_PER_DAY - used - 1) };
}

module.exports = { describeHome, plainDraft, readFacts, finish, LIMIT_PER_DAY };
