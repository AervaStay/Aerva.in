// /api/_badge-facts.js — "how was this badge earned?" Not an endpoint.
//
// Owner, 16 Dec 2026: "click on any logo by a guest should show them how host
// has achieved it. Host on the other hand can also see how guest has achieved
// it." Design Option A (a quick popover).
//
// Only facts that are safe to show the other side: stays, ratings, reviews,
// cancellations, how long on Aerva, ID verified. Never money (a guest tier is
// partly about spend, a host tier about payouts: those are never shown), and
// never anything about another person.

async function safe(q, fallback) { try { return await q; } catch (e) { return fallback; } }
const r1 = (x) => x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 100) / 100;

async function hostFacts(sql, listingId) {
  const l = (await safe(sql`SELECT id, host_id, property_name FROM listings WHERE id = ${listingId} AND status = 'approved'`, []))[0];
  if (!l || !l.host_id) return null;
  const rv = (await safe(sql`
      SELECT count(*)::int AS n, avg(s.score) AS score, avg(s.hygiene) AS hygiene, avg(s.communication) AS communication
      FROM (SELECT r.hygiene, r.communication,
                   (SELECT avg(v) FROM unnest(ARRAY[r.hygiene, r.communication, r.services, r.value_rating, r.location]::numeric[]) v WHERE v IS NOT NULL) AS score
            FROM listing_reviews r JOIN listings x ON x.id = r.listing_id
            WHERE x.host_id = ${l.host_id} AND r.published_at IS NOT NULL AND r.admin_reverted_at IS NULL AND r.created_at > now() - interval '365 days') s`, [{}]))[0] || {};
  const cancels = (await safe(sql`SELECT count(*)::int AS n FROM orders o JOIN listings x ON x.id = o.listing_id
                                   WHERE x.host_id = ${l.host_id} AND to_jsonb(o)->>'cancelled_by_host_at' IS NOT NULL AND o.created_at > now() - interval '365 days'`, [{ n: 0 }]))[0] || {};
  const stays = (await safe(sql`SELECT count(*)::int AS n FROM orders o JOIN listings x ON x.id = o.listing_id
                                 WHERE x.host_id = ${l.host_id} AND o.status = 'paid' AND o.departure < now()::date AND o.departure > (now() - interval '365 days')::date`, [{ n: 0 }]))[0] || {};
  const since = (await safe(sql`SELECT min(created_at) AS at FROM listings WHERE host_id = ${l.host_id}`, [{}]))[0] || {};
  return {
    kind: 'host',
    rows: [
      { label: 'Guest rating, last 12 months', value: rv.score != null ? r1(rv.score) + ' ★' : 'No reviews yet' },
      { label: 'Reviews from guests', value: String(Number(rv.n) || 0) },
      { label: 'Stays hosted, last 12 months', value: String(Number(stays.n) || 0) },
      { label: 'Cancellations by the host', value: String(Number(cancels.n) || 0), good: (Number(cancels.n) || 0) === 0 },
      { label: 'Hygiene · Communication', value: rv.hygiene != null ? `${r1(rv.hygiene)} · ${r1(rv.communication)}` : '—' },
      { label: 'Hosting on Aerva since', value: since.at ? String(new Date(since.at).getUTCFullYear()) : '—' }
    ],
    note: 'Host badges are reviewed every quarter from the last 12 months, so they can move up or down. They are earned, never bought.'
  };
}

async function propertyFacts(sql, listingId) {
  const l = (await safe(sql`SELECT id, created_at FROM listings WHERE id = ${listingId} AND status = 'approved'`, []))[0];
  if (!l) return null;
  const parts = (await safe(sql`
    SELECT count(*)::int AS n, avg(hygiene) AS hygiene, avg(location) AS location, avg(value_rating) AS value,
           avg((SELECT avg(v) FROM unnest(ARRAY[hygiene, communication, services, value_rating, location]::numeric[]) v WHERE v IS NOT NULL)) AS score
    FROM listing_reviews WHERE listing_id = ${listingId} AND published_at IS NOT NULL AND admin_reverted_at IS NULL`, [{}]))[0] || {};
  return {
    kind: 'property',
    rows: [
      { label: 'Checked and approved by Aerva', value: 'Yes', good: true },
      { label: 'Guest rating', value: Number(parts.n) > 0 && parts.score != null ? r1(parts.score) + ' ★' : 'No reviews yet' },
      { label: 'Reviews from verified stays', value: String(Number(parts.n) || 0) },
      { label: 'Hygiene · Location · Value', value: parts.hygiene != null ? `${r1(parts.hygiene)} · ${r1(parts.location) ?? '—'} · ${r1(parts.value) ?? '—'}` : '—' }
    ],
    note: 'A home’s label comes from its guests’ reviews compared with other homes on Aerva, reviewed every quarter.'
  };
}

// For a host looking at a guest they have a conversation or booking with.
async function guestFacts(sql, guestId) {
  const g = (await safe(sql`SELECT id, to_jsonb(guests)->>'id_verified' AS idv, created_at FROM guests WHERE id = ${guestId}`, []))[0];
  if (!g) return null;
  const stays = (await safe(sql`SELECT count(*)::int AS n FROM orders WHERE guest_id = ${guestId} AND status = 'paid' AND departure < now()::date`, [{ n: 0 }]))[0] || {};
  const left = (await safe(sql`SELECT count(*)::int AS n FROM listing_reviews r JOIN orders o ON o.id = r.order_id WHERE r.guest_id = ${guestId} AND r.admin_reverted_at IS NULL AND o.departure < now()::date`, [{ n: 0 }]))[0] || {};
  const byHosts = (await safe(sql`SELECT count(*)::int AS n, avg(rating) AS avg FROM guest_reviews WHERE guest_id = ${guestId} AND admin_reverted_at IS NULL`, [{}]))[0] || {};
  return {
    kind: 'guest',
    rows: [
      { label: 'Stays completed on Aerva', value: String(Number(stays.n) || 0) },
      { label: 'Hosts’ rating of this guest', value: Number(byHosts.n) > 0 ? r1(byHosts.avg) + ' ★' : 'Not rated yet' },
      { label: 'Reviews left for hosts', value: `${Number(left.n) || 0} of ${Number(stays.n) || 0}` },
      { label: 'Government ID verified', value: g.idv === 'true' ? 'Yes' : 'Not yet', good: g.idv === 'true' },
      { label: 'On Aerva since', value: g.created_at ? String(new Date(g.created_at).getUTCFullYear()) : '—' }
    ],
    note: 'Guest badges come from stays, how hosts rated the guest, and reviews left for hosts, reviewed every quarter.'
  };
}

module.exports = { hostFacts, propertyFacts, guestFacts };
