// /api/_celebrations.js — the envelope Arya opens when a standing goes UP.
// Not an endpoint (leading underscore).
//
// Owner, 7 Dec 2026: "when a listing got promoted, I want some envelope
// card to be opened ... congratulate the host and cohost of that property
// to keep them motivated. Kind of thinking to use Arya to open that
// envelope." Then: "If home rating, guest rating and host rating all
// raised."
//
// WHEN: the tier sweep (get-listings runTierSnapshot) calls onTierChange
// with what recordTierChange returned. Only a RISE makes an envelope:
//   - listing: the home's standing (Great Stay → … → Aerva Exceptional),
//              to the host and every active co-host of that home;
//   - host:    the host's own standing (Signature Host → … → Aerva Elite);
//   - guest:   the guest's standing (Valued Guest → … → Aerva Favorite).
// Never for a drop, never for the bottom rung (Rising Host, Guest: those
// come with a first booking, not an achievement), never on a subject's
// first sighting (the first sweep after deploy must not congratulate
// everybody for badges they already had), and never twice for the same
// level within 90 days (a badge that flickers at a cutoff).
//
// WHAT: one row per person in `celebrations` (migration 2026-12-07-01),
// shown by aerva.js on their next visit (session check → `envelopes`),
// plus one email with an "Open your envelope" link. Opening marks it.
//
// Never throws: a celebration failing must not break the sweep.

const { PROPERTY_TIERS, HOST_TIERS, GUEST_TIERS } = require('./_tiers');

const SITE = 'https://aerva.in';
const LADDERS = { listing: PROPERTY_TIERS, host: HOST_TIERS, guest: GUEST_TIERS };

function rung(ladder, key) {
  if (!key) return -1;
  const i = ladder.findIndex(t => t.key === key);
  return i < 0 ? -1 : ladder.length - 1 - i;      // 0 = lowest
}
function labelOf(ladder, key) { const t = ladder.find(x => x.key === key); return t ? t.label : key; }
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Is this change one to celebrate?
function isRise(subjectType, r) {
  const ladder = LADDERS[subjectType];
  if (!ladder || !r || !r.changed || r.firstSight || !r.to) return false;
  const to = rung(ladder, r.to), from = rung(ladder, r.from);
  return to > 0 && to > from;
}

async function firstName(sql, guestId) {
  const r = (await sql`SELECT to_jsonb(g)->>'first_name' AS f, to_jsonb(g)->>'name' AS n, email FROM guests g WHERE g.id = ${guestId}`)[0];
  if (!r) return null;
  const f = String(r.f || '').trim() || String(r.n || '').trim().split(/\s+/)[0] || '';
  return { name: f, email: r.email || null };
}

// Who gets an envelope, with the words that differ for each.
async function recipients(sql, subjectType, subjectId) {
  if (subjectType === 'guest') {
    const p = await firstName(sql, subjectId);
    return p ? [{ guestId: Number(subjectId), role: 'guest', ...p }] : [];
  }
  if (subjectType === 'host') {
    const g = (await sql`SELECT id FROM guests WHERE host_id = ${subjectId} ORDER BY id LIMIT 1`)[0];
    const p = g && await firstName(sql, g.id);
    return p ? [{ guestId: g.id, role: 'host', ...p }] : [];
  }
  // listing: the host's account and each active co-host of this home.
  const l = (await sql`SELECT id, host_id, property_name FROM listings WHERE id = ${subjectId}`)[0];
  if (!l) return [];
  const out = [];
  const owner = (await sql`SELECT id FROM guests WHERE host_id = ${l.host_id} ORDER BY id LIMIT 1`)[0];
  if (owner) { const p = await firstName(sql, owner.id); if (p) out.push({ guestId: owner.id, role: 'host', ...p }); }
  let co = [];
  try {
    co = await sql`SELECT DISTINCT c.cohost_guest_id AS id FROM cohosts c
                   WHERE c.host_id = ${l.host_id} AND c.status = 'active' AND c.cohost_guest_id IS NOT NULL
                     AND ${l.id} = ANY(c.listing_ids)`;
  } catch (e) { co = []; }
  for (const c of co) {
    if (out.some(o => o.guestId === Number(c.id))) continue;
    const p = await firstName(sql, c.id); if (p) out.push({ guestId: Number(c.id), role: 'cohost', ...p });
  }
  return out;
}

// The words on the card (and in the email). Facts only: the level, the
// score and the number of reviews behind it. No promised perks.
function cardFor(kind, p) {
  const score = p.score != null && Number.isFinite(Number(p.score)) ? Number(p.score).toFixed(1) : null;
  const n = Number(p.reviewCount) || 0;
  const basis = score && n ? `${score} across ${n} review${n === 1 ? '' : 's'}` : null;
  if (kind === 'listing') {
    const team = (p.team || []).filter(t => t !== p.name);
    return {
      lead: `${p.listingName} is now`,
      body: (basis ? `Guests rated their stays ${basis}. ` : '') + 'The badge shows on your home for every guest from today.',
      thanks: p.role === 'cohost' ? `Thank you for co-hosting ${p.listingName}.` : team.length ? `With thanks to your co-host${team.length === 1 ? '' : 's'}, ${team.join(' and ')}.` : '',
      cta: 'See my listing', href: `/index.html?listing=${p.listingId}`
    };
  }
  if (kind === 'host') return {
    lead: 'You are now',
    body: (basis ? `Your guests rated you ${basis} in the last 12 months. ` : '') + 'The badge shows beside your name on every home you host.',
    thanks: 'Thank you for looking after your guests so well.', cta: 'Open my dashboard', href: '/host-dashboard.html'
  };
  return {
    lead: 'You are now',
    body: (basis ? `Your hosts rated you ${basis}. ` : '') + 'The badge shows on your profile when you book with Aerva.',
    thanks: 'Thank you for being a wonderful guest.', cta: 'Find my next stay', href: '/index.html'
  };
}

async function sendEmail(to, name, kind, payload, id) {
  if (!process.env.RESEND_API_KEY || !to) return false;
  const what = kind === 'listing' ? payload.listingName : 'you';
  const subject = kind === 'listing' ? `Something arrived for ${payload.listingName}` : 'Something arrived for you, from Aerva';
  const html = `<div style="font-family:Georgia,'Times New Roman',serif; max-width:520px; margin:0 auto; color:#1c1a17; text-align:center; line-height:1.6;">
    <div style="display:inline-block; width:120px; height:80px; background:#efe3cf; border:1px solid #b08d57; border-radius:6px; position:relative; margin:6px 0 18px;">
      <div style="width:26px; height:26px; border-radius:50%; background:#8a2b25; color:#f4e6c8; font-size:14px; line-height:26px; margin:27px auto 0;">&AElig;</div>
    </div>
    <p style="font-size:20px; margin:0 0 6px;">${esc(name ? name + ', a' : 'A')}n envelope is waiting for ${esc(what)}.</p>
    <p style="font-family:Helvetica,Arial,sans-serif; font-size:14px; color:#5c4a38; margin:0 0 22px;">Arya is holding it for you. Open it on Aerva to see what's inside.</p>
    <a href="${SITE}/index.html?envelope=${id}" style="display:inline-block; background:#1c1a17; color:#f4ebe3; text-decoration:none; font-family:Helvetica,Arial,sans-serif; font-size:14px; letter-spacing:0.06em; padding:12px 26px; border-radius:999px;">Open your envelope</a>
  </div>`;
  try {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to, subject, html }) });
    return r.ok;
  } catch (e) { return false; }
}

// Called by the tier sweep for every recordTierChange result.
async function onTierChange(sql, subjectType, subjectId, r, extra) {
  try {
    if (!isRise(subjectType, r)) return 0;
    const ladder = LADDERS[subjectType];
    const label = labelOf(ladder, r.to);
    const people = await recipients(sql, subjectType, subjectId);
    if (!people.length) return 0;
    let listingName = null;
    if (subjectType === 'listing') listingName = ((await sql`SELECT property_name FROM listings WHERE id = ${subjectId}`)[0] || {}).property_name || 'Your home';
    const team = people.filter(p => p.role === 'cohost').map(p => p.name).filter(Boolean);
    let made = 0;
    for (const p of people) {
      const dup = await sql`SELECT 1 FROM celebrations WHERE guest_id = ${p.guestId} AND kind = ${subjectType} AND subject_id = ${subjectId}
                            AND tier_key = ${r.to} AND created_at > now() - INTERVAL '90 days' LIMIT 1`;
      if (dup.length) continue;
      const payload = { name: p.name, role: p.role, label, listingName, listingId: subjectType === 'listing' ? Number(subjectId) : null,
                        score: extra && extra.score != null ? extra.score : null, reviewCount: extra && extra.reviewCount != null ? extra.reviewCount : null,
                        team: p.role === 'host' ? team : [] };
      const row = (await sql`INSERT INTO celebrations (guest_id, kind, subject_id, tier_key, tier_label, from_key, payload)
                             VALUES (${p.guestId}, ${subjectType}, ${subjectId}, ${r.to}, ${label}, ${r.from || null}, ${JSON.stringify(payload)}::jsonb)
                             RETURNING id`)[0];
      made++;
      if (await sendEmail(p.email, p.name, subjectType, payload, row.id)) {
        await sql`UPDATE celebrations SET emailed_at = now() WHERE id = ${row.id}`;
      }
    }
    return made;
  } catch (err) {
    console.error('celebration failed (non-fatal):', subjectType, subjectId, err && err.message);
    return 0;
  }
}

// The unopened envelopes for the session check, newest first, with the card words.
async function waitingFor(sql, guestId) {
  try {
    const rows = await sql`SELECT id, kind, tier_key, tier_label, payload, created_at FROM celebrations
                           WHERE guest_id = ${guestId} AND opened_at IS NULL ORDER BY created_at DESC LIMIT 5`;
    return rows.map(shape);
  } catch (e) { return []; }   // migration 2026-12-07-01 not run yet
}
function shape(r) {
  const p = r.payload || {};
  return { id: r.id, kind: r.kind, tierKey: r.tier_key, label: r.tier_label, name: p.name || '', date: r.created_at, ...cardFor(r.kind, p) };
}
// One envelope by id, for the email link (opened or not: the card can be read again).
async function one(sql, guestId, id) {
  try {
    const r = (await sql`SELECT id, kind, tier_key, tier_label, payload, created_at FROM celebrations WHERE id = ${id} AND guest_id = ${guestId}`)[0];
    return r ? shape(r) : null;
  } catch (e) { return null; }
}
async function markOpened(sql, guestId, id) {
  try { await sql`UPDATE celebrations SET opened_at = COALESCE(opened_at, now()) WHERE id = ${id} AND guest_id = ${guestId}`; } catch (e) { /* not migrated */ }
}

module.exports = { onTierChange, waitingFor, one, markOpened, isRise, cardFor };
