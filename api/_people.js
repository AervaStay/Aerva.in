// /api/_people.js — "My people": the people a guest books for (owner, 17 Dec
// 2026: "add those members in the profile section and user can use a drop
// down or enter details manually … and also guest can remove those people
// from account anytime"). Option B: saved only when the guest ticks the box
// or adds someone in Profile — another person's details are kept only with
// the guest's clear say-so (DPDP), never by a pre-ticked box.
// Not an endpoint: guest-profile.js GET ?mode=people, POST savePerson /
// removePerson. Only the guest themselves; never a co-host or company acting
// for them, and never shown to a host.

const MAX_PEOPLE = 20;
const clean = (v, max) => String(v == null ? '' : v).replace(/[<>{}\[\]`"\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

function readPerson(b = {}) {
  const firstName = clean(b.firstName, 60), lastName = clean(b.lastName, 60);
  const email = clean(b.email, 254).toLowerCase();
  const phoneRaw = clean(b.phone, 20).replace(/[^\d+]/g, '');
  if (!firstName || !/^[\p{L}][\p{L} .'-]*$/u.test(firstName) || (lastName && !/^[\p{L}][\p{L} .'-]*$/u.test(lastName))) {
    throw Object.assign(new Error('Please enter their name as on their government ID, in letters.'), { isUserFacing: true, status: 400 });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    throw Object.assign(new Error('Please enter a valid email address for them.'), { isUserFacing: true, status: 400 });
  }
  const phone = phoneRaw ? phoneRaw : null;
  if (phone && !/^\+?\d{10,15}$/.test(phone)) {
    throw Object.assign(new Error('Please enter a valid mobile number for them, or leave it empty.'), { isUserFacing: true, status: 400 });
  }
  return { firstName, lastName, email, phone };
}

async function list(sql, guestId) {
  const rows = await sql`SELECT id, first_name, last_name, email, phone FROM guest_people WHERE guest_id = ${guestId}
                         ORDER BY last_used_at DESC NULLS LAST, created_at DESC LIMIT ${MAX_PEOPLE}`;
  return rows.map(r => ({ id: r.id, firstName: r.first_name, lastName: r.last_name || '', email: r.email, phone: r.phone || '' }));
}

async function save(sql, logAudit, guestId, body) {
  const p = readPerson(body);
  const own = (await sql`SELECT email FROM guests WHERE id = ${guestId}`)[0];
  if (own && String(own.email || '').toLowerCase() === p.email) {
    throw Object.assign(new Error('That is your own email. My people is for others you book for.'), { isUserFacing: true, status: 400 });
  }
  const n = Number((await sql`SELECT count(*)::int AS n FROM guest_people WHERE guest_id = ${guestId}`)[0].n) || 0;
  const exists = (await sql`SELECT id FROM guest_people WHERE guest_id = ${guestId} AND lower(email) = ${p.email}`)[0];
  if (!exists && n >= MAX_PEOPLE) {
    throw Object.assign(new Error(`You can keep up to ${MAX_PEOPLE} people. Remove someone first.`), { isUserFacing: true, status: 400 });
  }
  if (exists) {
    await sql`UPDATE guest_people SET first_name = ${p.firstName}, last_name = ${p.lastName}, phone = ${p.phone}, last_used_at = now() WHERE id = ${exists.id}`;
  } else {
    await sql`INSERT INTO guest_people (guest_id, first_name, last_name, email, phone, last_used_at) VALUES (${guestId}, ${p.firstName}, ${p.lastName}, ${p.email}, ${p.phone}, now())`;
  }
  try { await logAudit(sql, { action: exists ? 'person_updated' : 'person_saved', success: true, actorType: 'guest', actorIdentifier: String(guestId), metadata: {} }); } catch (e) {}
  return list(sql, guestId);
}

async function remove(sql, logAudit, guestId, id) {
  await sql`DELETE FROM guest_people WHERE id = ${Number(id) || 0} AND guest_id = ${guestId}`;
  try { await logAudit(sql, { action: 'person_removed', success: true, actorType: 'guest', actorIdentifier: String(guestId), metadata: {} }); } catch (e) {}
  return list(sql, guestId);
}

module.exports = { list, save, remove, readPerson, MAX_PEOPLE };
