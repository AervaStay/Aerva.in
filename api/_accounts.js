// /api/_accounts.js — deleting an account. Not an endpoint.
//
// A guest or host deletes their account (guest-profile.js mode
// 'deleteAccount'). Refused while anything is still open: an upcoming or
// current stay (as guest), upcoming bookings on their listings, payouts
// not yet sent, or cancellation coupons owed. Otherwise their personal
// data is erased: name, email, phone, photo, ID proof, profile, sign-in, PAN, bank,
// GSTIN, co-host links and payout details, message text, review text (star
// ratings stay), reviews written about them, templates, calendar links, and
// their listings' photos, address, map position and check-in details; the
// listings are removed. Booking and payment amounts stay (tax and accounting
// records) without personal details. The admin audit log is kept.
// Only deletion erases data: deactivating a listing or hosting keeps it all. The account can never sign in or act again
// (isAccountDeleted, checked on every request that uses a session).

const DELETED_NAME = 'Deleted user';
// Shown in place of a review's text once its guest deleted their account (the stars stay).
const REVIEW_REMOVED_TEXT = 'This review was removed because the guest deleted their account.';

const { createToken } = require('./_approval-token');

// Postgres "undefined column": the only error that means "this migration
// has not run yet" rather than "the database is having a problem".
const isMissingColumn = (err) => !!err && (err.code === '42703' || /column .* does not exist/i.test(String(err.message || '')));

async function isAccountDeleted(sql, guestId) {
  if (!guestId) return false;
  try {
    const r = await sql`SELECT deleted_at FROM guests WHERE id = ${guestId}`;
    return !!(r[0] && r[0].deleted_at);
  } catch (err) {
    // Before migration_account_status.sql the column is missing: nothing
    // can have been deleted yet. Any other failure is treated as deleted
    // (fail closed) — a database error must never let a deleted account act.
    if (isMissingColumn(err)) return false;
    console.error('isAccountDeleted check failed (refusing):', err.message);
    return true;
  }
}

// ---- Signing out everywhere ----
// A guest session token is signed and stateless (see _approval-token.js),
// so on its own it cannot be taken back. Each token therefore carries the
// account's guests.session_version at the time it was issued ({ sv }), and
// every request compares it with the current number. Raising the number
// (bumpSessionVersion) ends every session the account has, on every
// device. Tokens without sv are version 0, so sessions issued before
// migration_session_version.sql keep working until the first bump.
//
// sessionStatus → 'ok' | 'revoked' (logged out, or no such account) |
//                 'deleted' | 'error' (the check itself could not run).
async function sessionStatus(sql, payload) {
  if (!payload || payload.action !== 'guest-session' || !payload.listingId) return 'revoked';
  try {
    const r = (await sql`SELECT to_jsonb(g)->>'deleted_at' AS deleted_at, to_jsonb(g)->>'session_version' AS sv,
                                to_jsonb(g)->>'account_status' AS account_status
                         FROM guests g WHERE g.id = ${payload.listingId}`)[0];
    if (!r) return 'revoked';
    if (r.deleted_at) return 'deleted';
    // Suspended by Aerva (Admin → Lookup): every session ends at once.
    if (r.account_status === 'suspended') return 'suspended';
    return (Number(payload.sv) || 0) === (Number(r.sv) || 0) ? 'ok' : 'revoked';
  } catch (err) {
    console.error('sessionStatus check failed:', err.message);
    return 'error';
  }
}

// Signing in to a suspended account is refused with this message.
// It points to "Can't sign in?" on the help page (_help-link.js): a request
// raised without an account, since this person cannot sign in (10 Nov 2026).
const SUSPENDED_MESSAGE = `This account has been suspended. To ask about it, go to ${require('./_help-link').SIGNIN_HELP_TEXT} — you do not need to sign in.`;
async function assertNotSuspended(sql, guestId) {
  let st = null;
  try { st = ((await sql`SELECT to_jsonb(g)->>'account_status' AS s FROM guests g WHERE g.id = ${guestId}`)[0] || {}).s; }
  catch (err) { return; }
  if (st === 'suspended') throw Object.assign(new Error(SUSPENDED_MESSAGE), { isUserFacing: true, status: 403, suspended: true });
}

// The simple form for endpoints: true = refuse this request as not signed
// in. Fails closed (a check that cannot run refuses).
async function isSessionRevoked(sql, payload) {
  return (await sessionStatus(sql, payload)) !== 'ok';
}

// A fresh 30-day (or lifetimeMs) session token under the account's
// current version. Version 0 gives exactly the old token format.
async function newSessionToken(sql, guestId, lifetimeMs) {
  let sv = 0;
  try {
    const r = (await sql`SELECT to_jsonb(g)->>'session_version' AS sv FROM guests g WHERE g.id = ${guestId}`)[0];
    sv = Number(r && r.sv) || 0;
  } catch (err) { console.error('session version read failed (issuing version 0):', err.message); }
  return createToken(guestId, 'guest-session', lifetimeMs, sv ? { sv } : null);
}

// Logs the account out everywhere. Returns the new version, or null when
// it could not be raised (before the migration: nothing to raise).
async function bumpSessionVersion(sql, guestId) {
  try {
    const r = await sql`UPDATE guests SET session_version = session_version + 1 WHERE id = ${guestId} RETURNING session_version`;
    return r[0] ? Number(r[0].session_version) : null;
  } catch (err) {
    if (!isMissingColumn(err)) console.error('bumpSessionVersion failed:', err.message);
    return null;
  }
}

// What still stops this account being deleted (empty = none).
async function deletionBlockers(sql, guestId) {
  const me = (await sql`SELECT id, host_id FROM guests WHERE id = ${guestId}`)[0];
  if (!me) return ['Account not found.'];
  const blockers = [];
  const asGuest = await sql`
    SELECT count(*)::int AS n FROM orders o JOIN listings l ON l.id = o.listing_id
    WHERE o.guest_id = ${guestId} AND o.status = 'paid'
      AND o.departure >= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), 'Asia/Kolkata'))::date`;
  if (asGuest[0].n) blockers.push(`You have ${asGuest[0].n} upcoming or current stay${asGuest[0].n === 1 ? '' : 's'}.`);
  if (me.host_id) {
    const asHost = await sql`
      SELECT count(*)::int AS n FROM orders o JOIN listings l ON l.id = o.listing_id
      WHERE l.host_id = ${me.host_id} AND o.status = 'paid'
        AND o.departure >= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), 'Asia/Kolkata'))::date`;
    if (asHost[0].n) blockers.push(`Your listings have ${asHost[0].n} upcoming booking${asHost[0].n === 1 ? '' : 's'}.`);
  }
  const optional = async (q) => { try { return (await q)[0].n; } catch (e) { return 0; } };
  const payouts = await optional(sql`SELECT count(*)::int AS n FROM payouts WHERE status IN ('due', 'processing', 'failed')
                                     AND ((payee_type = 'host' AND host_id = ${me.host_id || 0}) OR (payee_type = 'cohost' AND payee_guest_id = ${guestId}))`);
  if (payouts) blockers.push('You have payouts that have not been sent yet.');
  const owed = await optional(sql`SELECT count(*)::int AS n FROM host_penalties WHERE status = 'owed'
                                  AND ((host_id = ${me.host_id || 0} AND payer_guest_id IS NULL) OR payer_guest_id = ${guestId})`);
  if (owed) blockers.push('You owe cancellation coupons.');
  // The newer ways of having something open (each skipped before its database update):
  // a gifted stay this account accepted, a group booking it organises or paid into,
  // a payment waiting for its details to be verified, and Aerva credit not yet used or refunded.
  const giftStays = await optional(sql`
    SELECT count(DISTINCT g.id)::int AS n FROM booking_gifts g JOIN orders a ON a.id = g.order_id
    JOIN orders o ON o.razorpay_order_id = a.razorpay_order_id JOIN listings l ON l.id = o.listing_id
    WHERE g.status = 'accepted' AND g.accepted_guest_id = ${guestId} AND o.status = 'paid'
      AND o.departure >= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), 'Asia/Kolkata'))::date`);
  if (giftStays) blockers.push(`You have ${giftStays} upcoming or current stay${giftStays === 1 ? '' : 's'} gifted to you.`);
  const liveGroups = await optional(sql`
    SELECT count(*)::int AS n FROM group_bookings g
    WHERE g.status IN ('starting', 'open', 'awaiting_confirm', 'awaiting_gap', 'confirming')
      AND (g.organiser_guest_id = ${guestId} OR EXISTS (SELECT 1 FROM group_claims c WHERE c.group_id = g.id AND c.guest_id = ${guestId} AND c.status IN ('open', 'paid')))`);
  if (liveGroups) blockers.push(`You are part of ${liveGroups} group booking${liveGroups === 1 ? '' : 's'} still collecting payments.`);
  const groupStays = await optional(sql`
    SELECT count(DISTINCT o.id)::int AS n FROM group_claims c JOIN orders o ON o.group_booking_id = c.group_id JOIN listings l ON l.id = o.listing_id
    WHERE c.guest_id = ${guestId} AND c.status = 'paid' AND o.guest_id <> ${guestId} AND o.status = 'paid'
      AND o.departure >= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), 'Asia/Kolkata'))::date`);
  if (groupStays) blockers.push(`You have ${groupStays} upcoming or current group stay${groupStays === 1 ? '' : 's'} you paid a place in.`);
  const heldPayments = await optional(sql`SELECT count(*)::int AS n FROM verification_holds WHERE guest_id = ${guestId} AND status IN ('waiting', 'confirming', 'refunding', 'attention')`);
  if (heldPayments) blockers.push('You have a payment waiting for your details to be verified.');
  const credit = await optional(sql`SELECT COALESCE(sum(remaining), 0)::int AS n FROM fee_credits WHERE guest_id = ${guestId} AND status = 'active' AND remaining > 0 AND cash_refundable IS NOT FALSE`);
  if (credit) blockers.push(`You have ₹${Number(credit).toLocaleString('en-IN')} of Aerva credit. Use it, or have it refunded to your payment method from My Bookings, first.`);
  return blockers;
}

async function blobUrlsOf(sql, guestId, hostId) {
  const urls = new Set();
  const scan = (v) => { (JSON.stringify(v || '').match(/https:\/\/[^"\s\\]+\.blob\.vercel-storage\.com\/[^"\s\\]+/g) || []).forEach(u => urls.add(u)); };
  scan((await sql`SELECT profile_photo_url FROM guests WHERE id = ${guestId}`)[0]);
  // Photos they added to their reviews (migration 2026-11-09-08).
  try { scan(await sql`SELECT to_jsonb(r)->'photos' AS photos FROM listing_reviews r WHERE guest_id = ${guestId}`); } catch (e) { /* best effort */ }
  if (hostId) {
    // Every photo anywhere in the host's listings and rooms (whatever the field).
    scan(await sql`SELECT * FROM listings WHERE host_id = ${hostId}`);
    try { scan(await sql`SELECT r.* FROM listing_rooms r JOIN listings l ON l.id = r.listing_id WHERE l.host_id = ${hostId}`); } catch (e) { /* no rooms table */ }
  }
  return [...urls];
}

// Erase. Returns { ok, blockers? }.
async function deleteAccount(sql, guestId) {
  const blockers = await deletionBlockers(sql, guestId);
  if (blockers.length) return { ok: false, blockers };
  const me = (await sql`SELECT id, host_id FROM guests WHERE id = ${guestId}`)[0];
  const hostId = me.host_id || null;
  const placeholderEmail = `deleted-${guestId}@deleted.aerva.in`;
  const tryRun = async (label, q) => { try { await q; } catch (e) { console.error('deleteAccount step skipped:', label, e.message); } };

  // Photos in storage (profile and listings), and the guest's ID proof
  // (stored encrypted, so it is read back to find the file): best effort.
  const urls = await blobUrlsOf(sql, guestId, hostId);
  try {
    const idRow = (await sql`SELECT id_document_url FROM guests WHERE id = ${guestId}`)[0];
    const idUrl = idRow && idRow.id_document_url ? require('./_secure-fields').decryptField(idRow.id_document_url) : null;
    if (idUrl) urls.push(idUrl);
  } catch (e) { require('./_not-migrated').skipIfMissing(e, 'trust rules'); }
  // An ID photo sent to Aerva to check and still in storage (_guest-verify.js).
  try { (await sql`SELECT document_url FROM guest_id_reviews WHERE guest_id = ${guestId} AND document_url IS NOT NULL`).forEach(r => urls.push(r.document_url)); } catch (e) { /* before 2026-11-10-09 */ }
  if (urls.length && process.env.BLOB_READ_WRITE_TOKEN) {
    try { await require('@vercel/blob').del(urls); } catch (e) { console.error('photo deletion failed:', e.message); }
  }

  // Messages they wrote, templates, co-host links and payout details.
  await tryRun('guest messages', sql`UPDATE messages m SET original_text = '[deleted]', display_text = '[deleted]'
    FROM conversations c WHERE m.conversation_id = c.id AND c.guest_id = ${guestId} AND m.sender_type = 'guest'`);
  if (hostId) await tryRun('host messages', sql`UPDATE messages m SET original_text = '[deleted]', display_text = '[deleted]'
    FROM conversations c WHERE m.conversation_id = c.id AND c.host_id = ${hostId} AND m.sender_type = 'host'`);
  await tryRun('templates', sql`DELETE FROM message_templates WHERE host_id = ${guestId}`);
  await tryRun('co-host links', sql`UPDATE cohosts SET status = 'removed', removed_at = now(), invited_email = ${placeholderEmail}
    WHERE (cohost_guest_id = ${guestId} OR host_id = ${hostId || 0}) AND status <> 'removed'`);
  await tryRun('co-host payout details', sql`DELETE FROM cohost_payout_profiles WHERE guest_id = ${guestId}`);
  // People they saved to book for (My people): other people's details, gone.
  await tryRun('my people', sql`DELETE FROM guest_people WHERE guest_id = ${guestId}`);
  await tryRun('cancellation request details', sql`UPDATE cancellation_requests SET details = NULL WHERE guest_id = ${guestId}`);

  // Bookings they made: amounts stay (tax records), personal details go.
  await sql`UPDATE orders SET guest_email = ${placeholderEmail} WHERE guest_id = ${guestId}`;
  await tryRun('conversation emails', sql`UPDATE conversations SET guest_email = ${placeholderEmail} WHERE guest_id = ${guestId}`);
  // Reviews: the text they wrote goes; star ratings stay (listing standing).
  // Reviews written ABOUT them (by hosts) are removed.
  // comment is NOT NULL with a 10-character minimum, so the text is replaced
  // with a neutral line rather than emptied (NULL would fail every time).
  // A failure here leaves the guest's words online: it is logged loudly.
  try {
    await sql`UPDATE listing_reviews SET comment = ${REVIEW_REMOVED_TEXT} WHERE guest_id = ${guestId}`;
  } catch (e) {
    console.error('deleteAccount: REVIEW TEXT NOT ERASED for guest', guestId, '-', e.message);
    try {
      await require('./_audit-log').logAudit(sql, { action: 'account_delete_review_text_failed', success: false, actorType: 'system',
        targetType: 'guest', targetId: guestId, metadata: { error: String(e.message || e).slice(0, 300) } });
    } catch (e2) { console.error('deleteAccount: audit of the review-text failure not written:', e2.message); }
  }
  await tryRun('review photos', sql`UPDATE listing_reviews SET photos = '[]'::jsonb WHERE guest_id = ${guestId}`);
  await tryRun('reviews about them', sql`DELETE FROM guest_reviews WHERE guest_id = ${guestId}`);
  // Payout records keep the amounts; the payee's name and account go.
  await tryRun('payout names', sql`UPDATE payouts SET bank_label = NULL WHERE payee_guest_id = ${guestId} OR (payee_type = 'host' AND host_id = ${hostId || 0})`);

  if (hostId) {
    await tryRun('calendar links', sql`DELETE FROM calendar_feeds WHERE listing_id IN (SELECT id FROM listings WHERE host_id = ${hostId})`);
    await tryRun('check-in details', sql`DELETE FROM listing_custom_fields WHERE listing_id IN (SELECT id FROM listings WHERE host_id = ${hostId})`);
    await tryRun('room photos', sql`UPDATE listing_rooms SET cover_photo_url = NULL, photo_urls = NULL, pending_changes = NULL
      WHERE listing_id IN (SELECT id FROM listings WHERE host_id = ${hostId})`);
    // Where the property is and every other photo field (separate, in case a column is missing).
    await tryRun('listing location', sql`UPDATE listings SET formatted_address = NULL, latitude = NULL, longitude = NULL, area = NULL WHERE host_id = ${hostId}`);
    await tryRun('experience meeting point', sql`UPDATE listings SET experience_meeting_point_address = NULL, experience_meeting_point_lat = NULL, experience_meeting_point_lng = NULL WHERE host_id = ${hostId}`);
    await tryRun('other photos', sql`UPDATE listings SET photos = NULL, photo_hashes = NULL, pending_room_photos = NULL WHERE host_id = ${hostId}`);
    await sql`UPDATE listings SET status = 'removed', host_name = 'Deleted host', host_email = ${placeholderEmail}, host_phone = '',
                cover_photo_url = NULL, photo_urls = NULL, exterior_photo_urls = NULL, interior_photo_urls = NULL, checkin_photos = '[]'::jsonb,
                wifi_name = NULL, wifi_password = NULL, access_code = NULL
              WHERE host_id = ${hostId}`;
    await sql`UPDATE hosts SET name = 'Deleted host', email = ${placeholderEmail}, phone = NULL, phone_country_code = NULL, phone_otp_hash = NULL,
                aadhaar_document_url = NULL, pan_document_url = NULL, pan_number = NULL, bank_account_number = NULL, bank_ifsc = NULL,
                bank_account_holder_name = NULL, aadhaar_rejection_reason = NULL, bank_rejection_reason = NULL, pan_rejection_reason = NULL
              WHERE id = ${hostId}`;
    await tryRun('hosting status', sql`UPDATE hosts SET hosting_status = 'deleted', razorpayx_fund_account_id = NULL WHERE id = ${hostId}`);
  }
  await sql`UPDATE guests SET name = ${DELETED_NAME}, email = ${placeholderEmail}, phone = NULL, password_hash = NULL, google_id = NULL,
              profile_photo_url = NULL, profile_work = NULL, profile_hobbies = NULL, profile_about = NULL, email_verified = false
            WHERE id = ${guestId}`;
  await tryRun('ID proof', sql`UPDATE guests SET id_document_url = NULL, id_document_type = NULL, id_status = NULL, id_rejection_reason = NULL WHERE id = ${guestId}`);
  // The name as on their ID, and the verification kept with it (ID type, last 4
  // characters, the confirmed phone): the policy says name and verification are erased.
  await tryRun('first and last name', sql`UPDATE guests SET first_name = NULL, last_name = NULL WHERE id = ${guestId}`);
  await tryRun('guest verification', sql`UPDATE guests SET guest_id_type = NULL, guest_id_last4 = NULL, guest_id_name_match = NULL, guest_id_verified_at = NULL, guest_id_method = NULL,
    phone_verified_at = NULL, phone_verified_number = NULL WHERE id = ${guestId}`);
  await tryRun('ID sent for review', sql`UPDATE guest_id_reviews SET document_url = NULL, erased_at = COALESCE(erased_at, now()), status = CASE WHEN status = 'pending' THEN 'withdrawn' ELSE status END WHERE guest_id = ${guestId}`);
  // Names and contact details kept beside bookings, gifts, group payments, credits and held payments.
  await tryRun('names on bookings', sql`UPDATE orders SET guest_first_name = NULL, guest_last_name = NULL WHERE guest_id = ${guestId}`);
  await tryRun('gifts accepted', sql`UPDATE booking_gifts SET accepted_first_name = NULL, accepted_last_name = NULL, accepted_phone = NULL WHERE accepted_guest_id = ${guestId}`);
  await tryRun('gifts sent', sql`UPDATE booking_gifts SET buyer_first_name = NULL, message = NULL WHERE buyer_guest_id = ${guestId}`);
  await tryRun('group payments', sql`UPDATE group_claims SET first_name = NULL, last_name = NULL, phone = NULL, email = ${placeholderEmail} WHERE guest_id = ${guestId}`);
  await tryRun('groups organised', sql`UPDATE group_bookings SET organiser_first_name = NULL, organiser_last_name = NULL, organiser_email = ${placeholderEmail} WHERE organiser_guest_id = ${guestId}`);
  await tryRun('credit emails', sql`UPDATE fee_credits SET guest_email = ${placeholderEmail} WHERE guest_id = ${guestId}`);
  await tryRun('held payments', sql`UPDATE verification_holds SET guest_email = ${placeholderEmail} WHERE guest_id = ${guestId}`);
  await tryRun('stay dispute text', sql`UPDATE stay_disputes SET details = NULL, evidence = '[]'::jsonb WHERE guest_id = ${guestId}`);
  await tryRun('support requests', require('./_support').eraseForAccount(sql, guestId));
  await tryRun('mark deleted', sql`UPDATE guests SET deleted_at = now() WHERE id = ${guestId}`);
  await bumpSessionVersion(sql, guestId);   // every open session ends now
  return { ok: true };
}

// Logging in un-pauses an account that was paused (guest-profile.js,
// mode 'deactivateAccount'): the person is back, so their account and the
// listings hidden with it come back too. Only listings hidden BY the pause
// are restored — one deactivated on its own stays that way. Never throws:
// a login must not fail because this could not run.
async function reactivateIfPaused(sql, guestId) {
  try {
    const back = await sql`UPDATE guests SET account_status = NULL, deactivated_at = NULL
                           WHERE id = ${guestId} AND account_status = 'deactivated' RETURNING host_id`;
    if (!back.length) return { reactivated: false };
    const hostId = back[0].host_id;
    let restored = [];
    if (hostId) {
      restored = await sql`UPDATE listings SET status = 'approved', deactivated_by = NULL, deactivated_at = NULL
                           WHERE host_id = ${hostId} AND status = 'deactivated' AND deactivated_by = 'hosting' RETURNING id`;
      try { await sql`UPDATE hosts SET hosting_status = 'active' WHERE id = ${hostId}`; } catch (e) { /* column not added yet */ }
    }
    return { reactivated: true, listingsRestored: restored.length };
  } catch (err) {
    console.error('reactivateIfPaused failed (non-fatal):', err.message);
    return { reactivated: false };
  }
}

module.exports = { assertNotSuspended, SUSPENDED_MESSAGE, isAccountDeleted, deletionBlockers, deleteAccount, reactivateIfPaused, DELETED_NAME, REVIEW_REMOVED_TEXT,
                   sessionStatus, isSessionRevoked, newSessionToken, bumpSessionVersion };
