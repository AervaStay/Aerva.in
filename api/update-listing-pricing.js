// The Aerva mark on every email (api/_email-shell.js, owner 14 Nov 2026):
// requiring it brands everything this process sends.
require('./_email-shell');
// /api/update-listing-pricing.js
// Backs manage-listing.html — the long-lived link a host gets by email
// after their listing is approved (see approve-listing.js) and can reuse
// anytime from their dashboard (see host-listings.js) to manage their
// nightly rate, discount, photos, included amenities/services, paid
// add-ons, and pet policy, all without logging in again.
//
//   GET  ?token=...
//     Loads everything the form needs to pre-fill: pricing, discount,
//     photos, amenities/services, pet policy, and this listing's paid
//     amenities.
//
//   POST { token, nightlyRate, discountType, discountValue,
//          discountMinNights, discountDescription,
//          exteriorPhotoUrls, interiorPhotoUrls, coverPhotoUrl,
//          amenities, services, paidAmenities,
//          petFriendly, maxPetsAllowed, allowedPetTypes, petFee,
//          blockedDates }
//     Saves everything in one request. A rate change is also logged to
//     price_history. paidAmenities is a full-replace "sync" — whatever
//     array is sent becomes the complete set: existing rows matching an
//     id are updated, rows with no id are inserted as new, and any
//     existing row NOT present in the array is deleted. Pet policy is
//     also a full-replace set of its own four fields — see the inline
//     comment near where it's resolved for how "not sent at all" differs
//     from "explicitly set to No". blockedDates is the same full-replace
//     "sync" pattern as paidAmenities — dates a host takes off the
//     market themselves (maintenance, personal use, etc.), enforced
//     server-side in create-order.js so a guest genuinely can't book
//     over them, not just hidden from the calendar UI.

require('./_env'); // production vs UAT safety rails — must load first
const { neon } = require('@neondatabase/serverless');
const { verifyToken } = require('./_approval-token');
const { readCohostManageToken } = require('./_cohosts');
const { findNameClashInPincode, nameClashMessage, isAervaBlobUrl, aervaBlobUrlsOnly } = require('./_listing-rules');
const photoGuard = require('./_photo-guard');
const priceReview = require('./_price-review');
const { cleanCity } = require('./_city-names');
const { recordPhotoLocations } = require('./_photo-location');
const { timezoneForAddress, localTodayIn } = require('./_timezones');
const { logAudit } = require('./_audit-log');
const { resolveSatisfiedComplianceFlags } = require('./_compliance');
const { sanitizeBody } = require('./_plain-text');
const { assertSafeUrl, syncFeed, newToken } = require('./_calendar-sync');
const { encryptField, decryptField, encryptionReady } = require('./_secure-fields');
const special = require('./_listing-special');
const { parseFreeCancelSetting } = require('./_pricing');

const sql = neon(process.env.DATABASE_URL);

// City/area need to be enterable in ANY script when it's the actual
// place name (Google's Places Autocomplete is set to language=en on the
// frontend now, which handles the vast majority of cases), but the
// stored value itself must end up in Latin script — search matching,
// admin review, and consistency across the site all depend on that. This
// checks for characters outside Basic Latin + the Latin-1/Extended-A/B
// ranges (which already cover accented characters like "São Paulo" or
// "Zürich" fine) — anything beyond that (Devanagari, CJK, Arabic,
// Cyrillic, etc.) gets caught here as a last line of defense, since a
// host could still paste or type something directly regardless of what
// the autocomplete suggests.
function hasNonLatinScript(str) {
  return /[^\u0000-\u024F\s]/.test(str);
}

// Max guests as the listing form offers it: a whole number, or "12+" for
// the top option. Stored as text (the column is TEXT); every reader uses
// parseMaxGuests (_pricing.js), which reads "12+" as 12. null = not valid.
function normalizeMaxGuests(raw) {
  const t = String(raw == null ? '' : raw).trim();
  // 1 to 100 guests (bad-input sweep, 17 Dec 2026: 999 was accepted).
  if (/^\d{1,3}\+$/.test(t) && Number(t.slice(0, -1)) >= 1 && Number(t.slice(0, -1)) <= 100) return String(Number(t.slice(0, -1))) + '+';
  const n = Number(t);
  if (t && Number.isFinite(n) && n >= 1 && n <= 100) return String(Math.floor(n));
  return null;
}

// Photos and the name are what a guest judges a listing by, and they go
// live straight away on an approved listing. Until there is a proper
// re-review step, the admin is told every time they change, so a bad
// photo (a phone number, someone else's property) is seen within hours.
// extraLines: already-escaped HTML lines (What's special / recommendations,
// _listing-special.js describeChange) — emailed, not stored in the audit.
async function notifyAdminOfListingChange(listingId, listingName, hostEmail, changes, actorType, { email = true, extraLines = [] } = {}) {
  try {
    await logAudit(sql, { action: 'listing_photos_changed', success: true, actorType, actorIdentifier: hostEmail || null,
      targetType: 'listing', targetId: listingId, metadata: changes });
  } catch (err) { console.error('listing change audit failed:', err.message); }
  if (!email || !process.env.RESEND_API_KEY) return;
  const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const lines = [];
  if (changes.nameFrom !== undefined) lines.push(`Name: "${esc(changes.nameFrom)}" → "${esc(changes.nameTo)}"`);
  if (changes.photosAdded && changes.photosAdded.length) {
    lines.push(`New photos (${changes.photosAdded.length}):<br>` + changes.photosAdded.map(u => `<a href="${esc(u)}">${esc(u)}</a>`).join('<br>'));
  }
  if (changes.photosRemoved) lines.push(`Photos removed: ${Number(changes.photosRemoved)}`);
  if (changes.coverChanged) lines.push('Cover photo changed.');
  lines.push(...extraLines);
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Aerva <hello@aerva.in>', to: process.env.ADMIN_ALERT_EMAIL || 'hello@aerva.in',
        subject: `Listing changed: ${String(listingName || 'listing #' + listingId).slice(0, 80)}`,
        html: `<div style="font-family:sans-serif; max-width:560px;"><p>Listing #${Number(listingId)} (<strong>${esc(listingName)}</strong>) was changed by ${esc(actorType)} ${esc(hostEmail || '')}. It is live — please check it.</p><p>${lines.join('</p><p>')}</p></div>`
      })
    });
  } catch (err) { console.error('listing change email failed:', err.message); }
}

// Two kinds of Manage link: the host's own ('manage-pricing'), and a
// co-host's ('manage-cohost', see _cohosts.js), which is checked against
// the cohosts table on every use — so it stops working the moment the
// co-host is removed or loses that listing — and can never rename it.
async function resolveManageAccess(req) {
  const token = req.method === 'GET' ? req.query.token : (req.body || {}).token;
  const payload = token ? verifyToken(token) : null;
  if (!payload) return null;
  if (payload.action === 'manage-pricing') return manageAccountCheck({ listingId: payload.listingId, isCohost: false });
  if (payload.action === 'manage-cohost') {
    const c = await readCohostManageToken(sql, payload);
    return c ? manageAccountCheck({ listingId: c.listingId, isCohost: true, cohostId: c.cohostId }) : null;
  }
  return null;
}
// A Manage link lasts two years and is not a sign-in, so the account behind
// it is checked on every use: a host (or co-host) Aerva has suspended, or
// whose account was deleted, cannot keep managing the listing with a saved
// link. Fails open on a database error, like the link itself always has.
async function manageAccountCheck(access) {
  try {
    const rows = access.isCohost
      ? await sql`SELECT to_jsonb(g)->>'account_status' AS s, to_jsonb(g)->>'deleted_at' AS d FROM cohosts c JOIN guests g ON g.id = c.cohost_guest_id WHERE c.id = ${Number(access.cohostId) || 0}`
      : await sql`SELECT to_jsonb(g)->>'account_status' AS s, to_jsonb(g)->>'deleted_at' AS d FROM listings l JOIN guests g ON g.host_id = l.host_id WHERE l.id = ${Number(access.listingId) || 0} ORDER BY g.id LIMIT 1`;
    const a = rows[0];
    if (a && a.d) return null;
    if (a && a.s === 'suspended') return Object.assign(access, { suspended: true });
  } catch (err) { console.error('manage link: account check skipped:', err.message); }
  return access;
}

module.exports = async (req, res) => {
  // Typed text can never become markup — see _plain-text.js.
  sanitizeBody(req);

  const allowedOrigin = 'https://aerva.in';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const access = await resolveManageAccess(req);
  if (access && access.suspended) return res.status(403).json({ error: require('./_accounts').SUSPENDED_MESSAGE, suspended: true });
  const listingId = access ? access.listingId : null;
  if (!listingId) {
    return res.status(400).json({ error: 'This link is no longer valid. Open Manage from My Collection in your host dashboard to get a new one.' });
  }

  // ---- Calendar sync (Manage page → Calendar sync) ----
  // GET  ?token&calendarSync=1                 → export links + linked calendars
  // POST { token, calendarSync: { action } }  → add | remove | syncNow | newLink
  // Hosts and co-hosts (their Manage link) alike. See _calendar-sync.js.
  const calMode = (req.method === 'GET' && req.query.calendarSync === '1') || (req.method === 'POST' && req.body && req.body.calendarSync);
  if (calMode) {
    const actor = access.isCohost ? { actorType: 'cohost', actorIdentifier: `cohost #${access.cohostId}` } : { actorType: 'host', actorIdentifier: `listing #${listingId}` };
    try {
      const listingRow = (await sql`SELECT id, property_name, property_type FROM listings WHERE id = ${listingId}`)[0];
      if (!listingRow) return res.status(404).json({ error: 'Listing not found.' });
      // Only a Resort's rooms are booked on their own. Other stays keep
      // listing_rooms just to describe their spaces (Kitchen, Washroom…,
      // submit-listing.js) — they book as one unit, so one calendar.
      const rooms = listingRow.property_type === 'Resort'
        ? await sql`SELECT id, room_name FROM listing_rooms WHERE listing_id = ${listingId} AND is_active = true ORDER BY sort_order, id`
        : [];
      // The link must point at the site that holds this listing's token: on
      // UAT that is the UAT site (it pointed at production before 22 Nov 2026).
      const exportBase = (require('./_env').IS_UAT && process.env.UAT_SITE_URL
        ? String(process.env.UAT_SITE_URL).replace(/\/$/, '') : 'https://aerva-in.vercel.app') + '/api/get-listings?ical=';
      const loadState = async () => {
        await sql`UPDATE listings SET ical_token = ${newToken()} WHERE id = ${listingId} AND ical_token IS NULL`;
        for (const r of rooms) await sql`UPDATE listing_rooms SET ical_token = ${newToken()} WHERE id = ${r.id} AND ical_token IS NULL`;
        const lt = (await sql`SELECT ical_token FROM listings WHERE id = ${listingId}`)[0].ical_token;
        const rt = rooms.length ? await sql`SELECT id, ical_token FROM listing_rooms WHERE id = ANY(${rooms.map(r => r.id)})` : [];
        const feeds = await sql`SELECT f.id, f.name, f.room_id, f.url_host, f.last_synced_at, f.last_status, f.last_error, f.event_count, r.room_name
                                FROM calendar_feeds f LEFT JOIN listing_rooms r ON r.id = f.room_id WHERE f.listing_id = ${listingId} ORDER BY f.id`;
        return {
          exportLinks: [{ roomId: null, label: rooms.length ? 'Whole property' : listingRow.property_name, url: exportBase + lt }]
            .concat(rooms.map(r => ({ roomId: r.id, label: r.room_name, url: exportBase + (rt.find(x => x.id === r.id) || {}).ical_token }))),
          rooms: rooms.map(r => ({ id: r.id, name: r.room_name })),
          feeds: feeds.map(f => ({ id: f.id, name: f.name, room: f.room_name || null, site: f.url_host, lastSyncedAt: f.last_synced_at,
                                   status: f.last_status || 'pending', error: /^EMPTY_SINCE:/.test(String(f.last_error || '')) ? null : (f.last_error || null), dates: f.event_count }))
        };
      };
      if (req.method === 'GET') return res.status(200).json(await loadState());

      const c = req.body.calendarSync || {};
      if (c.action === 'add') {
        if (!encryptionReady()) return res.status(503).json({ error: 'Calendar links cannot be saved right now. Please try again later.' });
        const name = String(c.name || '').trim().slice(0, 40);
        if (!name) return res.status(400).json({ error: 'Name the calendar, e.g. Airbnb.' });
        let u;
        try { u = await assertSafeUrl(c.url); } catch (e) { return res.status(400).json({ error: e.message }); }
        const roomId = c.roomId ? Number(c.roomId) : null;
        if (roomId && !rooms.some(r => r.id === roomId)) return res.status(400).json({ error: 'Choose one of this property’s rooms.' });
        const count = (await sql`SELECT count(*)::int AS n FROM calendar_feeds WHERE listing_id = ${listingId}`)[0].n;
        if (count >= 10) return res.status(400).json({ error: 'Up to 10 linked calendars per listing.' });
        const feed = (await sql`INSERT INTO calendar_feeds (listing_id, room_id, name, url_enc, url_host)
                                VALUES (${listingId}, ${roomId}, ${name}, ${encryptField(u.toString())}, ${u.hostname}) RETURNING *`)[0];
        const result = await syncFeed(sql, feed, decryptField);
        await logAudit(sql, { action: 'calendar_feed_added', success: true, ...actor, targetType: 'listing', targetId: listingId, metadata: { feedId: feed.id, site: u.hostname, firstSync: result.ok ? 'ok' : 'error' } });
        return res.status(200).json({ ...(await loadState()), result });
      }
      if (c.action === 'remove') {
        const del = await sql`DELETE FROM calendar_feeds WHERE id = ${Number(c.feedId) || 0} AND listing_id = ${listingId} RETURNING id`;
        if (!del.length) return res.status(404).json({ error: 'Calendar not found.' });
        await logAudit(sql, { action: 'calendar_feed_removed', success: true, ...actor, targetType: 'listing', targetId: listingId, metadata: { feedId: del[0].id } });
        return res.status(200).json(await loadState());
      }
      if (c.action === 'syncNow') {
        // At most once a minute per calendar: "Sync now" pressed again and
        // again must not make Aerva's server fetch a link over and over.
        const feeds = await sql`SELECT * FROM calendar_feeds WHERE listing_id = ${listingId} AND (last_synced_at IS NULL OR last_synced_at < now() - interval '1 minute')`;
        const results = await Promise.race([
          Promise.all(feeds.map(f => syncFeed(sql, f, decryptField))),
          new Promise(r => setTimeout(() => r(null), 8000))
        ]);
        return res.status(200).json({ ...(await loadState()), synced: results ? results.filter(x => x.ok).length : null, total: feeds.length });
      }
      if (c.action === 'newLink') {
        const roomId = c.roomId ? Number(c.roomId) : null;
        if (roomId) {
          if (!rooms.some(r => r.id === roomId)) return res.status(400).json({ error: 'Choose one of this property’s rooms.' });
          await sql`UPDATE listing_rooms SET ical_token = ${newToken()} WHERE id = ${roomId}`;
        } else {
          await sql`UPDATE listings SET ical_token = ${newToken()} WHERE id = ${listingId}`;
        }
        await logAudit(sql, { action: 'calendar_export_link_replaced', success: true, ...actor, targetType: 'listing', targetId: listingId, metadata: { roomId } });
        return res.status(200).json(await loadState());
      }
      return res.status(400).json({ error: 'Something went wrong. Please refresh the page and try again.' });
    } catch (err) {
      console.error('calendar sync mode failed:', err);
      return res.status(500).json({ error: 'Calendar sync is unavailable right now. Please try again.' });
    }
  }

  // ---- Load current pricing for the form ----
  // ---- Room-level availability for the next 30 days, for the Resort
  // calendar view (manage-listing.html's Calendar tab). Kept as its own
  // lightweight mode rather than folded into the main GET below — the
  // main GET already returns the full listing plus every room's own
  // details, but not per-room booked/blocked date RANGES, which this
  // specifically needs and the calendar UI polls independently of the
  // rest of the page.
  if (req.method === 'GET' && req.query.roomCalendar === '1') {
    try {
      const listingRows = await sql`SELECT id, property_name, property_type, timezone FROM listings WHERE id = ${listingId}`;
      const listing = listingRows[0];
      if (!listing) return res.status(404).json({ error: 'This listing could not be found.' });
      if (listing.property_type !== 'Resort') {
        return res.status(200).json({ propertyName: listing.property_name, rooms: [], startDate: null, days: 0 });
      }

      const rooms = await sql`
        SELECT id, room_name FROM listing_rooms
        WHERE listing_id = ${listingId} AND is_active = TRUE
        ORDER BY sort_order ASC, created_at ASC
      `;

      const DAYS = 30;
      // Starts on the property's own today, not the server's (UTC).
      const startDate = new Date(localTodayIn(listing.timezone) + 'T00:00:00Z');
      const endDate = new Date(startDate);
      endDate.setUTCDate(endDate.getUTCDate() + DAYS);
      const startStr = startDate.toISOString().slice(0, 10);
      const endStr = endDate.toISOString().slice(0, 10);

      const roomsWithRanges = [];
      for (const room of rooms) {
        const bookedRows = await sql`
          SELECT id, arrival AS start_date, departure AS end_date, guest_email, guests, nights, total
          FROM orders
          WHERE room_id = ${room.id} AND status = 'paid'
            AND arrival < ${endStr}::date AND departure > ${startStr}::date
          ORDER BY arrival ASC
        `;
        const blockedRows = await sql`
          SELECT start_date, end_date, reason
          FROM listing_blocked_dates
          WHERE listing_id = ${listingId} AND (room_id = ${room.id} OR room_id IS NULL)
            AND start_date < ${endStr}::date AND end_date > ${startStr}::date
          ORDER BY start_date ASC
        `;
        roomsWithRanges.push({
          id: room.id,
          roomName: room.room_name,
          ranges: [
            ...bookedRows.map(r => ({
              start: r.start_date, end: r.end_date, type: 'booked', label: 'Booked',
              orderId: r.id, guestEmail: null, guests: r.guests, nights: r.nights, total: r.total
            })),
            ...blockedRows.map(r => ({ start: r.start_date, end: r.end_date, type: 'blocked', label: r.reason || 'Blocked' })),
          ]
        });
      }

      return res.status(200).json({ propertyName: listing.property_name, rooms: roomsWithRanges, startDate: startStr, days: DAYS });
    } catch (err) {
      console.error('update-listing-pricing (roomCalendar) error:', err);
      return res.status(500).json({ error: 'Could not load the room calendar right now.' });
    }
  }

  if (req.method === 'GET') {
    try {
      const rows = await sql`
        SELECT id, property_name, property_type, listing_type, bedrooms, max_guests, city, area, nightly_rate, discount_type, discount_value, discount_min_nights, discount_description,
               exterior_photo_urls, interior_photo_urls, cover_photo_url, amenities, services,
               latitude, longitude, formatted_address, pincode,
               pet_friendly, max_pets_allowed, allowed_pet_types, pet_fee, security_deposit,
               experience_price_unit, commission_rate,
               check_in_time, check_out_time, wifi_name, wifi_password, access_code,
               COALESCE((to_jsonb(listings)->>'included_guests')::int, 2) AS included_guests, COALESCE((to_jsonb(listings)->>'extra_guest_fee')::int, 1500) AS extra_guest_fee,
               to_jsonb(listings)->'delivery_info' AS delivery_info,
               COALESCE((to_jsonb(listings)->>'instant_book')::boolean, true) AS instant_book,
               auto_send_checkin_instructions, checkin_photos, status, rooms_pending_review, status_before_compliance_block, admin_status_reason, timezone,
               COALESCE(to_jsonb(listings)->>'cancellation_policy', 'flexible') AS cancellation_policy,
               -- the host's choice (2026-11-10-06-free-cancel-optin.sql); missing = off
               COALESCE((to_jsonb(listings)->>'free_cancel_offered')::boolean, false) AS free_cancel_offered,
               -- its fixed ₹ price per booking (2026-11-10-07-free-cancel-fee.sql); missing = none set
               (to_jsonb(listings)->>'free_cancel_fee')::int AS free_cancel_fee,
               COALESCE((to_jsonb(listings)->>'same_day_until')::int, 24) AS same_day_until,
               to_jsonb(listings)->'layouts' AS layouts,
               COALESCE(to_jsonb(listings)->'walkthrough', '[]'::jsonb) AS walkthrough,
               to_jsonb(listings)->>'checkin_send_trigger' AS checkin_send_trigger,
               (to_jsonb(listings)->>'checkin_send_offset_minutes')::int AS checkin_send_offset_minutes,
               COALESCE((to_jsonb(listings)->>'checkin_send_also_on_confirm')::boolean, false) AS checkin_send_also_on_confirm,
               to_jsonb(listings)->>'checkin_send_at_time' AS checkin_send_at_time,
               -- _listing-special.js; read this way so the page loads before the migration
               COALESCE(to_jsonb(listings)->'special_highlights', '[]'::jsonb) AS special_highlights,
               to_jsonb(listings)->>'special_story' AS special_story,
               COALESCE(to_jsonb(listings)->'host_recommendations', '[]'::jsonb) AS host_recommendations,
               COALESCE(to_jsonb(listings)->'suggested_experience_ids', '[]'::jsonb) AS suggested_experience_ids
        FROM listings WHERE id = ${listingId}
      `;
      const listing = rows[0];
      if (!listing) return res.status(404).json({ error: 'This listing could not be found.' });

      const paidAmenities = await sql`
        SELECT id, name, description, price, available_from, available_until, excluded_weekdays, is_active
        FROM listing_amenities WHERE listing_id = ${listingId} ORDER BY created_at ASC
      `;

      // Listing-level rows only (room_id IS NULL). Per-room blocks are
      // created and managed on the Status page; loading them here made
      // the dashboard treat a "Room 2 is blocked" row as if the whole
      // listing were blocked, and its full-replace save could then
      // delete or flatten them.
      // Rows imported by calendar sync carry imported_from (the linked
      // calendar's name): the pages show them read-only ("Booked on …")
      // and the save below never touches them.
      const blockedDates = await sql`
        SELECT b.id, b.start_date, b.end_date, b.reason,
               CASE WHEN b.source_feed_id IS NULL THEN NULL ELSE COALESCE(f.name, 'another site') END AS imported_from
        FROM listing_blocked_dates b
        LEFT JOIN calendar_feeds f ON f.id = b.source_feed_id
        WHERE b.listing_id = ${listingId} AND b.room_id IS NULL
        ORDER BY b.start_date ASC
      `;

      // room_id is returned so a room's promotion keeps its room when the
      // page saves it back.
      const promotions = await sql`
        SELECT id, room_id, name, discount_type, discount_value, min_nights, start_date, end_date, is_active
        FROM listing_promotions WHERE listing_id = ${listingId} ORDER BY start_date ASC
      `;

      const customFields = await sql`
        SELECT id, field_label, field_value FROM listing_custom_fields
        WHERE listing_id = ${listingId} ORDER BY sort_order ASC, created_at ASC
      `;

      // Only meaningful for property_type = 'Resort' — a regular
      // single-unit listing has no rooms at all, this just comes back
      // empty for those.
      const rooms = await sql`
        SELECT id, room_name, max_occupancy, nightly_rate, description, cover_photo_url, photo_urls, is_active, pending_review, pending_changes, last_rejection_reason, last_rejected_at,
               COALESCE((to_jsonb(listing_rooms)->>'included_guests')::int, 2) AS included_guests, COALESCE((to_jsonb(listing_rooms)->>'extra_guest_fee')::int, 1500) AS extra_guest_fee
        FROM listing_rooms WHERE listing_id = ${listingId} ORDER BY sort_order ASC, created_at ASC
      `;

      // Booked nights (and nights being paid for right now), dates only,
      // for shading the owner's calendars. get-listings ?availabilityFor
      // only answers for approved listings, and a paused or blocked
      // listing still has its bookings.
      const toDay = (v) => v instanceof Date ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10);
      const bookedRanges = (await sql`
        SELECT arrival, departure FROM orders
        WHERE listing_id = ${listingId} AND status = 'paid' AND departure >= CURRENT_DATE - 400
        ORDER BY arrival ASC
      `).map(r => ({ arrival: toDay(r.arrival), departure: toDay(r.departure) }));
      try {
        (await sql`SELECT arrival, departure FROM booking_holds WHERE listing_id = ${listingId} AND room_id IS NULL AND released = false AND expires_at > now()`)
          .forEach(r => bookedRanges.push({ arrival: toDay(r.arrival), departure: toDay(r.departure) }));
      } catch (err) { /* holds table not created yet */ }

      // The property's own today, for the page's calendars.
      const pendingPriceChanges = await priceReview.pendingFor(sql, listingId);
      // Commission in force now for this listing's property type, for the
      // "what you receive" preview (Admin → Commission settings, _rates.js).
      try { listing.host_commission_rate = await require('./_rates').rateAt(sql, 'host', require('./_rates').rateType(listing)); } catch (e) { /* preview falls back */ }
      // The guest fee in force for this home, so the page can show the price
      // guests see (all-in prices, owner, 8 Dec 2026). Never fails the load.
      let guestFeeRate = null;
      try { guestFeeRate = (await require('./_rates').ratesFor(sql, listing)).guest; } catch (e) { guestFeeRate = null; }
      // What is still to fix on this home (owner, 16 Dec 2026: "once the pin
      // is done, it should say all set"): the page checks these as the host
      // types, and they go away the moment the fix is saved.
      let openIssues = [];
      try {
        const C = require('./_compliance');
        openIssues = (await sql`SELECT requirement_key FROM compliance_flags WHERE listing_id = ${listing.id} AND resolved_at IS NULL`)
          .map(f => ({ key: f.requirement_key, label: (C.COMPLIANCE_CHECKS[f.requirement_key] || {}).label || 'A required detail is missing' }));
      } catch (e) { openIssues = []; }
      return res.status(200).json({ listing, openIssues, paidAmenities, blockedDates, promotions, customFields, rooms, bookedRanges, pendingPriceChanges, guestFeeRate, today: localTodayIn(listing.timezone) });
    } catch (err) {
      console.error('update-listing-pricing (GET) error:', err);
      return res.status(500).json({ error: 'Could not load your listing right now. Please try again.' });
    }
  }

  // ---- Property walkthrough (Manage page → Walkthrough) ----
  // POST { token, walkthrough: [{ url, label }] } — the host's ordered
  // photos from the entrance to the end of the property, stepped through
  // by guests on the listing page. Saved on its own, whole. Every photo is
  // checked for contact details before it is accepted (_photo-guard.js
  // screenForWalkthrough): one that shows a number, email, handle or QR
  // code is refused, named to the host as "can't be used", and the admin
  // is told. Photos must be Aerva's own uploads. Up to 40 stops.
  if (req.method === 'POST' && req.body && Array.isArray(req.body.walkthrough)) {
    try {
      const l = (await sql`SELECT id, property_name, host_name, host_email, status FROM listings WHERE id = ${listingId}`)[0];
      if (!l) return res.status(404).json({ error: 'Listing not found.' });
      const seen = new Set();
      const stops = [];
      for (const e of req.body.walkthrough.slice(0, 60)) {
        const url = typeof e === 'string' ? e.trim() : (e && typeof e.url === 'string' ? e.url.trim() : '');
        if (!isAervaBlobUrl(url) || seen.has(url)) continue;
        seen.add(url);
        const label = e && typeof e.label === 'string' ? e.label.replace(/\s+/g, ' ').trim().slice(0, 40) : '';
        stops.push({ url, label });
      }
      if (stops.length > 40) return res.status(400).json({ error: 'A walkthrough can have up to 40 photos. Keep the ones that show the way through the property.' });
      const screen = await photoGuard.screenForWalkthrough(sql, stops.map(s => s.url), { listing: { id: l.id, name: l.property_name, hostName: l.host_name, hostEmail: l.host_email } });
      if (screen.blocked.length) {
        const which = screen.blocked.map(b => { const i = stops.findIndex(s => s.url === b.url); const st = stops[i]; return `photo ${i + 1}${st && st.label ? ' (' + st.label + ')' : ''}`; });
        return res.status(400).json({
          error: `${which.length === 1 ? 'One photo' : which.length + ' photos'} can't be used: ${which.join(', ')} ${which.length === 1 ? 'shows' : 'show'} contact details (a phone number, email, website, social handle or QR code). Remove ${which.length === 1 ? 'it' : 'them'} and save again.`,
          blockedUrls: screen.blocked.map(b => b.url)
        });
      }
      try {
        await sql`UPDATE listings SET walkthrough = ${JSON.stringify(stops)}::jsonb WHERE id = ${listingId}`;
      } catch (err) {
        if (err && err.code === '42703') return res.status(503).json({ error: 'The walkthrough cannot be saved yet. Please try again later.' });
        throw err;
      }
      await logAudit(sql, { action: 'listing_walkthrough_saved', success: true, actorType: access.isCohost ? 'cohost' : 'host', actorIdentifier: l.host_email,
        targetType: 'listing', targetId: listingId, metadata: { stops: stops.length, unchecked: screen.unchecked.length } });
      return res.status(200).json({ success: true, walkthrough: stops, unchecked: screen.unchecked.length });
    } catch (err) {
      console.error('update-listing-pricing (walkthrough) error:', err);
      return res.status(500).json({ error: 'Could not save the walkthrough right now. Please try again.' });
    }
  }

  // ---- Save changes ----
  if (req.method === 'POST') {
    try {
      // A host can withdraw a pending change on ONE specific room at any
      // time — scoped to that room only now, not the whole listing's
      // rooms, matching the same per-room granularity the staging logic
      // itself uses. A brand-new room that was never live gets removed
      // entirely (nothing to "restore" it to); an edit to a previously-
      // live room instead reverts it back to active, undoing the
      // temporary deactivation, since withdrawing the edit means it
      // should keep operating exactly as it did before the edit attempt.
      if (req.body && req.body.cancelPendingRoomChangeForRoomId) {
        const roomRows = await sql`
          SELECT id, pending_changes, listing_id FROM listing_rooms
          WHERE id = ${Number(req.body.cancelPendingRoomChangeForRoomId)} AND listing_id = ${listingId} AND pending_review = TRUE
        `;
        const room = roomRows[0];
        if (!room) return res.status(404).json({ error: 'No pending change was found for that room.' });
        const hostRows = await sql`SELECT host_email FROM listings WHERE id = ${listingId}`;
        // A brand-new room's pending_changes holds only its
        // newRoomIntendedActive marker (see the insert above) — nothing
        // to "restore" it to, since it never had a prior live state, so
        // withdrawing it means deleting it outright. An edit to a
        // previously-live room instead reverts to active, since
        // withdrawing the edit means the room keeps operating exactly as
        // it did before the edit attempt.
        const isNewRoomProposal = room.pending_changes && Object.prototype.hasOwnProperty.call(room.pending_changes, 'newRoomIntendedActive');
        if (isNewRoomProposal) {
          await sql`DELETE FROM listing_rooms WHERE id = ${room.id}`;
        } else {
          // Back to how it was before the edit (wasActive); older staged
          // edits without it go back on, as before.
          const wasActive = typeof (room.pending_changes || {}).wasActive === 'boolean' ? room.pending_changes.wasActive : true;
          await sql`UPDATE listing_rooms SET pending_changes = NULL, pending_review = FALSE, pending_since = NULL, is_active = ${wasActive} WHERE id = ${room.id}`;
        }
        await logAudit(sql, {
          action: 'room_change_cancelled', success: true, actorType: 'host', actorIdentifier: hostRows[0] ? hostRows[0].host_email : null,
          targetType: 'listing_room', targetId: room.id, metadata: { listingId }
        });
        return res.status(200).json({ success: true });
      }

      const { propertyName, nightlyRate, discountType, discountValue, discountMinNights, discountDescription,
              exteriorPhotoUrls, interiorPhotoUrls, coverPhotoUrl, amenities, services, paidAmenities, blockedDates, blockedDatesLoadedIds, promotions,
              latitude, longitude, formattedAddress, city, area, pincode, maxGuests,
              petFriendly, maxPetsAllowed, allowedPetTypes, petFee, securityDeposit, experiencePriceUnit,
              checkInTime, checkOutTime, wifiName, wifiPassword, accessCode,
              customFields, autoSendCheckinInstructions, checkinSendTrigger, checkinSendOffsetMinutes, checkinSendAlsoOnConfirm, checkinSendAtTime, checkinPhotos, rooms, bedrooms, cancellationPolicy, sameDayUntil, promotionsLoadedIds, layouts } = req.body || {};
      // "Sent" means the key is in the request at all. A page that saves
      // only part of the form (the dashboard's calendar sidebar, the
      // experience calendar) must never wipe what it didn't send.
      const sent = (k) => Object.prototype.hasOwnProperty.call(req.body || {}, k) && req.body[k] !== undefined;

      const rate = nightlyRate ? Number(nightlyRate) : null;
      if (!rate || rate <= 0) {
        return res.status(400).json({ error: 'Please enter a valid nightly rate.' });
      }
      // Sensible limits (bad-input sweep, 17 Dec 2026): a ₹100-crore rate
      // was accepted and then broke every later save of the listing.
      const MAX_RUPEES = 1000000;
      if (rate > MAX_RUPEES) return res.status(400).json({ error: 'The nightly rate can be at most ₹10,00,000.' });
      if (sent('securityDeposit') && securityDeposit !== '' && securityDeposit != null) {
        const dep = Number(securityDeposit);
        if (!Number.isFinite(dep) || dep < 0) return res.status(400).json({ error: 'The security deposit cannot be negative. Enter 0 for no deposit.' });
        if (dep > MAX_RUPEES) return res.status(400).json({ error: 'The security deposit can be at most ₹10,00,000.' });
      }
      if (typeof pincode === 'string' && pincode.trim() && !/^\d{6}$/.test(pincode.trim())) {
        return res.status(400).json({ error: 'Please enter the 6-digit PIN code (the postal code).' });
      }
      const TIME_OK = /^((0?[1-9]|1[0-2]):[0-5]\d\s?(AM|PM)|([01]?\d|2[0-3]):[0-5]\d)$/i;
      for (const [label, v] of [['check-in', checkInTime], ['check-out', checkOutTime]]) {
        if (typeof v === 'string' && v.trim() && !TIME_OK.test(v.trim())) return res.status(400).json({ error: `Please choose the ${label} time from the list, like 1:00 PM.` });
      }
      // One clean name per place (_city-names.js): "Pune Division" → "Pune".
      const safeCity = typeof city === 'string' ? String(cleanCity(city.trim(), latitude, longitude) || '').slice(0, 100) : '';
      if (!safeCity) {
        return res.status(400).json({ error: 'Please enter a city.' });
      }
      if (hasNonLatinScript(safeCity)) {
        return res.status(400).json({ error: 'Please enter the city in English (Latin script) — e.g. "Pune", not a local-script spelling.' });
      }
      const safeArea = typeof area === 'string' && area.trim() ? area.trim().slice(0, 100) : null;
      if (safeArea && hasNonLatinScript(safeArea)) {
        return res.status(400).json({ error: 'Please enter the area in English (Latin script) — e.g. "Koregaon Park", not a local-script spelling.' });
      }

      // ---- Name, and one property name per pincode ----
      // A host may rename their listing here, and may change its pincode.
      // Either can collide with another property, so both are checked
      // against the name that will actually be stored — the same rule and
      // the same message as submission (see _listing-rules.js).
      const meRows = await sql`SELECT property_name, pincode, listing_type, property_type FROM listings WHERE id = ${listingId}`;
      const me = meRows[0];
      // Only the host renames a listing. A co-host's save keeps the
      // current name whatever the form sent.
      const safeName = !access.isCohost && typeof propertyName === 'string' && propertyName.trim()
        ? propertyName.trim().slice(0, 120)
        : null;
      if (!access.isCohost && propertyName !== undefined && !safeName) {
        return res.status(400).json({ error: 'Please give this listing a name guests will recognise.' });
      }
      const newPincode = typeof pincode === 'string' && pincode.trim() ? pincode.trim().slice(0, 20) : null;
      if (me && (me.listing_type || 'stay') === 'stay') {
        const finalName = safeName || me.property_name;
        const finalPincode = newPincode || String(me.pincode || '').trim();
        const nameChanged = safeName && safeName.toLowerCase() !== String(me.property_name || '').trim().toLowerCase();
        const pincodeChanged = newPincode && newPincode !== String(me.pincode || '').trim();
        if (nameChanged || pincodeChanged) {
          const clash = await findNameClashInPincode(sql, {
            propertyName: finalName, pincode: finalPincode, propertyType: me.property_type,
            excludeListingId: listingId
          });
          if (clash) {
            return res.status(409).json({ error: nameClashMessage(finalName, finalPincode) });
          }
        }
      }

      const before = await sql`
        SELECT nightly_rate, exterior_photo_urls, interior_photo_urls, cover_photo_url, property_name, max_guests,
               pet_friendly, max_pets_allowed, allowed_pet_types, pet_fee, security_deposit,
               property_type, bedrooms, status, rooms_pending_review, status_before_compliance_block,
               listing_type, experience_price_unit, discount_type, discount_value, discount_min_nights, discount_description, host_email
        FROM listings WHERE id = ${listingId}
      `;
      if (!before[0]) return res.status(404).json({ error: 'This listing could not be found.' });
      // A listing auto-blocked by the compliance system (see
      // _compliance.js) is a deliberate exception to "must be approved
      // to manage" below — the whole point of that block is to give the
      // host a way to fix the specific issue and get automatically
      // restored, so locking them out of the one page that lets them fix
      // it would defeat the entire mechanism. A listing an admin blocked
      // manually for an unrelated reason (status_before_compliance_block
      // is NULL in that case) still correctly stays locked.
      const isComplianceBlocked = before[0].status === 'blocked' && before[0].status_before_compliance_block;
      if (before[0].status !== 'approved' && !isComplianceBlocked) {
        return res.status(403).json({
          error: before[0].status === 'rejected'
            ? 'This listing was not approved and needs to be resubmitted before it can be managed here. If you have questions about the rejection, raise a request in the Resolution Center (Help → Raise a request).'
            : 'Your listing is still awaiting review — you\'ll be able to manage your rooms and pricing here once it\'s approved.'
        });
      }
      // ---- What's special / Recommended by your host / suggested experiences ----
      // Treated like the listing's other guest-facing text (its name): on a
      // live listing the change goes live at once, cleared of contact
      // details (_listing-special.js), and the admin is emailed exactly what
      // it now says. Checked here, before anything is saved; not sent = left
      // as it is.
      const specialIn = await special.cleanSpecial(req.body, sql, { selfId: listingId });
      if (specialIn.error) return res.status(400).json({ error: specialIn.error, field: 'special' });
      const specialBefore = Object.keys(specialIn.values).length ? await special.readSpecial(sql, listingId) : null;
      // Free cancellation price (owner, 10 Nov 2026): switched on, a fixed ₹
      // amount per booking (₹100 – ₹1,00,000) is required — refused before
      // anything is saved. Not sent = left as it is.
      // Extra guests (owner, 11 Nov 2026): how many guests the nightly rate
      // covers and the fee per extra guest per night. Not sent = left as it is.
      let extraGuestNote = null;
      let extraGuestSetting = null;
      if ((sent('includedGuests') || sent('extraGuestFee')) && before[0].listing_type !== 'experience' && before[0].property_type !== 'Resort') {
        extraGuestSetting = require('./_pricing').parseExtraGuestSetting(req.body.includedGuests, req.body.extraGuestFee, sent('maxGuests') && String(req.body.maxGuests || '').trim() ? req.body.maxGuests : before[0].max_guests);
        if (extraGuestSetting.error) return res.status(400).json({ error: extraGuestSetting.error, field: extraGuestSetting.field });
      }
      // The same per ROOM for a Resort: each room's own two numbers, checked
      // before anything is saved and written once its rooms are (below).
      const roomGuestTerms = [];
      if (Array.isArray(rooms) && before[0].property_type === 'Resort') {
        for (const r of rooms) {
          if (!r || (r.includedGuests === undefined && r.extraGuestFee === undefined)) continue;
          const t = require('./_pricing').parseExtraGuestSetting(r.includedGuests, r.extraGuestFee, r.maxOccupancy);
          const label = typeof r.roomName === 'string' && r.roomName.trim() ? r.roomName.trim() : 'a room';
          if (t.error) return res.status(400).json({ error: `${label}: ${t.error.replace('the maximum guests', 'the room’s max guests')}`, field: t.field });
          if (t.included != null || t.fee != null) roomGuestTerms.push({ id: Number(r.id) || null, name: typeof r.roomName === 'string' ? r.roomName.trim().slice(0, 100) : '', included: t.included, fee: t.fee });
        }
      }
      let freeCancelSetting = null;
      if (sent('freeCancelOffered') && before[0].listing_type !== 'experience') {
        freeCancelSetting = parseFreeCancelSetting(req.body.freeCancelOffered === true && before[0].property_type !== 'Resort', req.body.freeCancelFee);
        if (freeCancelSetting.error) return res.status(400).json({ error: freeCancelSetting.error, reason: freeCancelSetting.reason, field: 'freeCancelFee' });
      }

      // ---- Unusual price changes wait for approval (_price-review.js) ----
      // On a live listing, a sharp drop, a price below the minimum or a
      // very large discount is held: the current one stays live and the
      // new one waits in Admin → Approvals. Resort rooms are reviewed
      // through their own pending_changes, so a resort's rate is not.
      const isLive = before[0].status === 'approved';
      const isExperience = before[0].listing_type === 'experience';
      const requester = access.isCohost ? `co-host #${access.cohostId}` : (before[0].host_email || null);
      const actorKind = access.isCohost ? 'cohost' : 'host';
      const priceNotes = [];
      let liveRate = rate;
      if (isLive && before[0].property_type !== 'Resort') {
        const why = priceReview.rateReason({ oldRate: before[0].nightly_rate, newRate: rate, isExperience });
        if (why) {
          const unit = (experiencePriceUnit === 'per_person' || experiencePriceUnit === 'flat') ? experiencePriceUnit : before[0].experience_price_unit;
          const newValue = { rate, isExperience, unit: isExperience ? unit : null };
          const held = await priceReview.hold(sql, { listingId, listingName: before[0].property_name, kind: 'rate',
            oldValue: { rate: Number(before[0].nightly_rate), isExperience, unit: isExperience ? before[0].experience_price_unit : null },
            newValue, reason: why, requestedBy: requester, actorType: actorKind });
          if (held) { liveRate = Number(before[0].nightly_rate); priceNotes.push(priceReview.heldMessage('rate', newValue, why)); }
        }
      }
      const rateChanged = Number(before[0].nightly_rate) !== liveRate;

      // Only Aerva's own Blob URLs are accepted (_listing-rules.js) — any
      // other address, "javascript:" above all, is dropped. undefined (not
      // []) means "not sent this time, leave as-is" — a price-only save
      // from this same page shouldn't silently wipe out the photo arrays.
      const safeExteriorUrls = aervaBlobUrlsOnly(exteriorPhotoUrls, 20);
      const safeInteriorUrls = aervaBlobUrlsOnly(interiorPhotoUrls, 20);

      // Validate the cover choice against whatever the photo arrays will
      // actually be after this save — freshly updated ones if provided,
      // otherwise whatever's already in the database. This is what
      // prevents a price-only save (no photo fields sent at all) from
      // resetting an existing cover choice just because this request
      // didn't happen to repeat it.
      const effectiveExterior = safeExteriorUrls !== undefined ? safeExteriorUrls : (before[0].exterior_photo_urls || []);
      const effectiveInterior = safeInteriorUrls !== undefined ? safeInteriorUrls : (before[0].interior_photo_urls || []);
      // Cover not sent: the current cover stays, as long as it is still
      // one of the listing's photos after this save.
      const effectiveAll = [...effectiveExterior, ...effectiveInterior];
      const coverCandidate = sent('coverPhotoUrl') ? coverPhotoUrl : before[0].cover_photo_url;
      const safeCoverUrl = (typeof coverCandidate === 'string' && isAervaBlobUrl(coverCandidate) && effectiveAll.includes(coverCandidate))
        ? coverCandidate
        : null;

      // Same bounds-check pattern as submit-listing.js. undefined (not
      // null) means "not sent this time, leave the existing value alone"
      // — a photo-only or price-only save shouldn't wipe out a location
      // that was already set.
      const safeLat = (latitude && !isNaN(Number(latitude)) && Math.abs(Number(latitude)) <= 90) ? Number(latitude) : undefined;
      const safeLng = (longitude && !isNaN(Number(longitude)) && Math.abs(Number(longitude)) <= 180) ? Number(longitude) : undefined;

      // ---- Where new stay photos were taken (_photo-location.js) ----
      // Recorded for the admin's review; nothing is refused for location.
      if (!me || (me.listing_type || 'stay') === 'stay') {
        const roomUrls = [];
        if (Array.isArray(rooms)) rooms.forEach(r => (r && Array.isArray(r.photos) ? r.photos : []).forEach(p => { if (p && isAervaBlobUrl(p.url)) roomUrls.push(p.url.trim()); }));
        const sentUrls = [...(safeExteriorUrls || []), ...(safeInteriorUrls || []), ...roomUrls, ...(safeCoverUrl ? [safeCoverUrl] : [])];
        if (sentUrls.length) await recordPhotoLocations(sql, { listingId, urls: sentUrls, locations: req.body && req.body.photoLocations });
      }

      // Pet policy — same "Dog"/"Cat" whitelist as submit-listing.js. A
      // save that doesn't send petFriendly at all (e.g. a price-only
      // update from elsewhere) leaves the existing pet policy untouched;
      // one that does replaces all four fields together, since they only
      // make sense as a set — switching to "No" clears the detail fields
      // rather than leaving a stale count/fee behind.
      const ALLOWED_PET_TYPES = ['Dog', 'Cat', 'Bird', 'Rabbit', 'Fish', 'Hamster', 'Turtle', 'Other'];
      const petFriendlyProvided = petFriendly === true || petFriendly === false;
      const finalPetFriendly = petFriendlyProvided ? petFriendly : before[0].pet_friendly;
      const finalMaxPets = petFriendlyProvided
        ? (petFriendly === true && maxPetsAllowed ? Number(maxPetsAllowed) : null)
        : before[0].max_pets_allowed;
      const finalPetTypes = petFriendlyProvided
        ? (petFriendly === true && Array.isArray(allowedPetTypes) ? allowedPetTypes.filter(t => ALLOWED_PET_TYPES.includes(t)) : [])
        : (() => {
            // Always a clean list of known types: a stored value that comes
            // back as text must never be re-encoded on every save (it grew
            // without limit in testing, 17 Dec 2026).
            let v = before[0].allowed_pet_types;
            for (let i = 0; i < 3 && typeof v === 'string'; i++) { try { v = JSON.parse(v); } catch (e) { v = []; } }
            return Array.isArray(v) ? v.filter(t => ALLOWED_PET_TYPES.includes(t)) : [];
          })();
      const finalPetFee = petFriendlyProvided
        ? (petFriendly === true && petFee ? Number(petFee) : null)
        : before[0].pet_fee;
      // A negative pet fee was saved as it came and LOWERED the guest's
      // total (and the payout) per pet; a negative pet limit was kept too.
      if (petFriendlyProvided && petFriendly === true) {
        if (finalMaxPets != null && !(Number.isInteger(finalMaxPets) && finalMaxPets >= 1 && finalMaxPets <= 10)) return res.status(400).json({ error: 'Maximum pets must be a whole number from 1 to 10.' });
        if (finalPetFee != null && !(Number.isFinite(finalPetFee) && finalPetFee >= 0)) return res.status(400).json({ error: 'The pet fee cannot be negative.' });
      }

      // Security deposit and the listing-wide discount: changed only when
      // the save sends them. Sent empty/0/null clears them (the Manage
      // page's own way of removing a deposit or discount).
      const finalSecurityDeposit = sent('securityDeposit')
        ? (securityDeposit && Number(securityDeposit) > 0 ? Number(securityDeposit) : null)
        : before[0].security_deposit;
      let discountSent = sent('discountType') || sent('discountValue') || sent('discountMinNights') || sent('discountDescription');
      // A standing discount must be a real discount: a negative amount was
      // saved as it came and ADDED to the guest's price at checkout
      // (_pricing.js discountAmountFor), and a percentage could exceed 100.
      if (discountSent && discountType && discountValue !== undefined && discountValue !== null && String(discountValue).trim() !== '') {
        const dv = Number(discountValue);
        if (discountType !== 'flat' && discountType !== 'percentage') return res.status(400).json({ error: 'Please choose a discount type.' });
        if (!Number.isFinite(dv) || dv <= 0) return res.status(400).json({ error: 'Please enter a discount amount greater than 0.' });
        if (discountType === 'percentage' && dv > 100) return res.status(400).json({ error: "A percentage discount can't be more than 100." });
        if (discountMinNights !== undefined && discountMinNights !== null && String(discountMinNights).trim() !== '' && !(Number(discountMinNights) >= 1)) return res.status(400).json({ error: 'Minimum nights must be 1 or more.' });
      }
      if (discountSent && isLive) {
        const newDisc = { type: discountType || null, value: discountValue ? Number(discountValue) : null, minNights: discountMinNights ? Number(discountMinNights) : null, description: discountDescription || null };
        const changed = (newDisc.type || null) !== (before[0].discount_type || null) || Number(newDisc.value || 0) !== Number(before[0].discount_value || 0);
        const why = changed ? priceReview.discountReason({ type: newDisc.type, value: newDisc.value, baseRate: liveRate }) : null;
        if (why) {
          const held = await priceReview.hold(sql, { listingId, listingName: before[0].property_name, kind: 'discount',
            oldValue: { type: before[0].discount_type, value: before[0].discount_value, minNights: before[0].discount_min_nights, description: before[0].discount_description },
            newValue: newDisc, reason: why, requestedBy: requester, actorType: actorKind });
          if (held) { discountSent = false; priceNotes.push(priceReview.heldMessage('discount', newDisc, why)); }
        }
      }

      // Guest-info fields — used to fill in @checkin/@checkout/@wifiname/
      // @wifipassword/@accesscode when a host inserts a quick-reply
      // template (see guest-profile.js's myConversations / index.html's
      // template-placeholder resolver). Same "undefined = not sent this
      // time, leave alone" pattern as location above — an unrelated
      // price-only save shouldn't blank these out. An explicit empty
      // string, though, does clear the field (a host removing a value
      // they'd set before).
      const safeCheckInTime = typeof checkInTime === 'string' ? checkInTime.trim().slice(0, 50) : undefined;
      const safeCheckOutTime = typeof checkOutTime === 'string' ? checkOutTime.trim().slice(0, 50) : undefined;
      const safeWifiName = typeof wifiName === 'string' ? wifiName.trim().slice(0, 100) : undefined;
      const safeWifiPassword = typeof wifiPassword === 'string' ? wifiPassword.trim().slice(0, 100) : undefined;
      const safeAccessCode = typeof accessCode === 'string' ? accessCode.trim().slice(0, 100) : undefined;

      // Capped at 3 regardless of what's submitted — enforced here, not
      // just in the UI, since the UI cap is trivially bypassable by
      // anyone calling this endpoint directly. Always a full overwrite
      // (like paid amenities/custom fields above), not a COALESCE — the
      // manage-listing.html form always submits its complete current
      // state for this field, so an empty array here genuinely means
      // "no check-in photos," not "wasn't touched this time."
      // Not sent at all (a calendar-only save): left exactly as it is.
      const safeCheckinPhotos = Array.isArray(checkinPhotos)
        ? checkinPhotos
            .filter(p => p && typeof p.url === 'string' && isAervaBlobUrl(p.url.trim()))
            .slice(0, 3)
            .map(p => ({ caption: typeof p.caption === 'string' ? p.caption.trim().slice(0, 80) : '', url: p.url.trim() }))
        : undefined;
      const autoSendSent = autoSendCheckinInstructions === true || autoSendCheckinInstructions === false;
      const safeMaxGuests = (maxGuests !== undefined && maxGuests !== null && String(maxGuests).trim()) ? normalizeMaxGuests(maxGuests) : null;
      if (maxGuests !== undefined && maxGuests !== null && String(maxGuests).trim() && !safeMaxGuests) {
        return res.status(400).json({ error: 'Maximum guests must be a whole number from 1 to 100.' });
      }

      // Declared room count — same "Bedrooms" field submitted at listing
      // creation, relabeled "Number of Rooms" for a Resort (see
      // index.html's listType change handler). Same "not sent this time,
      // leave alone" convention as the guest-info fields above. No
      // longer validated against the actual room count — manage-
      // listing.html now sends this as simply however many active rooms
      // exist when saving, computed automatically rather than a number
      // the host has to separately declare and keep in sync by hand.
      const finalBedrooms = (bedrooms !== undefined && bedrooms !== null && bedrooms !== '')
        ? Number(bedrooms) : before[0].bedrooms;

      const updated = await sql`
        UPDATE listings SET
          nightly_rate = ${liveRate},
          property_name = COALESCE(${safeName}, property_name),
          -- Re-derived whenever the address changes: a listing that moves
          -- country must move clock with it.
          timezone = COALESCE(${typeof formattedAddress === 'string' && formattedAddress.trim() ? timezoneForAddress(formattedAddress) : null}, timezone),
          city = ${safeCity}, area = ${safeArea},
          bedrooms = ${finalBedrooms},
          discount_type = CASE WHEN ${discountSent} THEN ${discountType || null} ELSE discount_type END,
          discount_value = CASE WHEN ${discountSent} THEN ${discountValue ? Number(discountValue) : null}::numeric ELSE discount_value END,
          discount_min_nights = CASE WHEN ${discountSent} THEN ${discountMinNights ? Number(discountMinNights) : null}::int ELSE discount_min_nights END,
          discount_description = CASE WHEN ${discountSent} THEN ${discountDescription || null} ELSE discount_description END,
          exterior_photo_urls = COALESCE(${safeExteriorUrls ? JSON.stringify(safeExteriorUrls) : null}, exterior_photo_urls),
          interior_photo_urls = COALESCE(${safeInteriorUrls ? JSON.stringify(safeInteriorUrls) : null}, interior_photo_urls),
          cover_photo_url = ${safeCoverUrl},
          amenities = COALESCE(${Array.isArray(amenities) ? JSON.stringify(amenities) : null}, amenities),
          services = COALESCE(${Array.isArray(services) ? JSON.stringify(services) : null}, services),
          latitude = COALESCE(${safeLat ?? null}, latitude),
          longitude = COALESCE(${safeLng ?? null}, longitude),
          formatted_address = COALESCE(${formattedAddress || null}, formatted_address),
          pincode = COALESCE(${typeof pincode === 'string' && pincode.trim() ? pincode.trim().slice(0, 20) : null}, pincode),
          max_guests = COALESCE(${safeMaxGuests}, max_guests),
          pet_friendly = ${finalPetFriendly}, max_pets_allowed = ${finalMaxPets},
          allowed_pet_types = ${JSON.stringify(finalPetTypes)}, pet_fee = ${finalPetFee},
          security_deposit = ${finalSecurityDeposit},
          experience_price_unit = COALESCE(${(experiencePriceUnit === 'per_person' || experiencePriceUnit === 'flat') ? experiencePriceUnit : null}, experience_price_unit),
          check_in_time = COALESCE(${safeCheckInTime ?? null}, check_in_time),
          check_out_time = COALESCE(${safeCheckOutTime ?? null}, check_out_time),
          wifi_name = COALESCE(${safeWifiName ?? null}, wifi_name),
          wifi_password = COALESCE(${safeWifiPassword ?? null}, wifi_password),
          access_code = COALESCE(${safeAccessCode ?? null}, access_code),
          auto_send_checkin_instructions = CASE WHEN ${autoSendSent} THEN ${autoSendCheckinInstructions === true} ELSE auto_send_checkin_instructions END,
          checkin_photos = COALESCE(${safeCheckinPhotos !== undefined ? JSON.stringify(safeCheckinPhotos) : null}::jsonb, checkin_photos)
        WHERE id = ${listingId}
        RETURNING id, property_name, host_email, max_guests
      `;
      const listing = updated[0];
      // Deliveries and home services (2026-11-25-01): kept apart so a save
      // still works before the database update adds the column.
      if (req.body && req.body.deliveryInfo && typeof req.body.deliveryInfo === 'object') {
        const d = req.body.deliveryInfo;
        const APPS = ['blinkit', 'zepto', 'instamart', 'bigbasket', 'swiggy', 'zomato', 'urban_company', 'amazon_now'];
        const clean = {
          apps: Array.isArray(d.apps) ? [...new Set(d.apps.filter(a => APPS.includes(a)))] : [],
          doorstep: ['door', 'gate', 'ask'].includes(d.doorstep) ? d.doorstep : null,
          hours: typeof d.hours === 'string' ? d.hours.trim().slice(0, 60) : '',
          note: typeof d.note === 'string' ? require('./_redact').redactContactInfo(d.note.trim().slice(0, 300)).displayText : ''
        };
        try { await sql`UPDATE listings SET delivery_info = ${JSON.stringify(clean)}::jsonb WHERE id = ${listingId}`; }
        catch (e) { if (e.code !== '42703') throw e; }
      }
      const specialSaved = await special.saveSpecial(sql, listingId, specialIn.values);
      if (extraGuestSetting) {
        try {
          await sql`UPDATE listings SET included_guests = COALESCE(${extraGuestSetting.included}, included_guests), extra_guest_fee = COALESCE(${extraGuestSetting.fee}, extra_guest_fee) WHERE id = ${listingId}`;
          await logAudit(sql, { action: 'listing_extra_guest_terms_changed', success: true, actorType: actorKind, actorIdentifier: requester, targetType: 'listing', targetId: listingId, metadata: extraGuestSetting });
        } catch (err) {
          console.error('extra guest terms not saved (apply 2026-11-11-04-extra-guest-terms.sql):', err.message);
          // Never "saved" when it was not: the host is informed, and why.
          extraGuestNote = 'Your extra guest settings were NOT saved: Aerva has a database update to apply first (2026-11-11-04-extra-guest-terms). Everything else was saved. Please try again once it is applied.';
        }
      }

      // When the check-in instructions go out (Manage → Guest Check-In Info
      // → Scheduling; _template-scheduling.js). Saved apart, so a save
      // still works before the database update adds these columns.
      if (checkinSendTrigger !== undefined) {
        const TRIG = ['booking_confirmed', 'before_checkin', 'checkin_day'];
        const trig = TRIG.includes(checkinSendTrigger) ? checkinSendTrigger : null;
        const rawOff = Math.floor(Number(checkinSendOffsetMinutes) || 0);
        // On confirmation: 0 (straight away) to 72 hours later. Before
        // check-in: 1 minute to 30 days. The check-in day uses its time only.
        const off = trig === 'booking_confirmed' ? Math.max(0, Math.min(72 * 60, rawOff))
          : trig === 'before_checkin' ? Math.max(1, Math.min(30 * 1440, rawOff || 1440)) : null;
        const atOk = typeof checkinSendAtTime === 'string' && /^([01]?\d|2[0-3]):[0-5]\d$/.test(checkinSendAtTime.trim());
        const at = atOk && (trig === 'checkin_day' || (trig === 'before_checkin' && off % 1440 === 0)) ? checkinSendAtTime.trim().padStart(5, '0') : null;
        const also = trig && trig !== 'booking_confirmed' && checkinSendAlsoOnConfirm === true;
        try {
          await sql`UPDATE listings SET checkin_send_trigger = ${trig}, checkin_send_offset_minutes = ${off}, checkin_send_also_on_confirm = ${!!also},
                                        auto_send_checkin_instructions = ${!!trig}
                    WHERE id = ${listingId}`;
          try { await sql`UPDATE listings SET checkin_send_at_time = ${at} WHERE id = ${listingId}`; } catch (e2) { if (e2.code !== '42703') throw e2; }
        } catch (e) {
          if (e.code !== '42703') throw e;
          // Before the database update: only "on confirmation" exists.
          await sql`UPDATE listings SET auto_send_checkin_instructions = ${trig === 'booking_confirmed'} WHERE id = ${listingId}`;
        }
      }

      // Refund policy (Flexible / Firm). Applies to NEW bookings only: each
      // paid booking keeps the policy it was bought under (_cancellations.js).
      // Separate from the save above so the save still works before
      // migration_cancellation_policy.sql has run.
      // Smaller layouts of the home (owner, 7 Dec 2026): price and guest
      // limit for each, checked against the whole home as just saved. Like
      // the nightly rate, they apply at once, to new bookings.
      if (layouts !== undefined) {
        const cur = (await sql`SELECT bedrooms, max_guests, nightly_rate, property_type FROM listings WHERE id = ${listingId}`)[0] || {};
        if (cur.property_type !== 'Resort') {
          const c = require('./_pricing').cleanLayouts(layouts, cur);
          if (c.error) return res.status(400).json({ error: c.error });
          try { await sql`UPDATE listings SET layouts = ${JSON.stringify(c.value)}::jsonb WHERE id = ${listingId}`; }
          catch (err) { if (err.code === '42703') return res.status(400).json({ error: 'Layouts are not available yet. Please try again later.' }); throw err; }
        }
      }
      // Until what time tonight can be booked (6 PM … 12 AM; _booking-rules.js).
      if ([18, 19, 20, 21, 22, 23, 24].includes(Number(sameDayUntil))) {
        try { await sql`UPDATE listings SET same_day_until = ${Number(sameDayUntil)} WHERE id = ${listingId}`; }
        catch (err) { console.error('same_day_until not saved (apply 2026-10-28-01-same-day-cutoff.sql):', err.message); }
      }
      if (cancellationPolicy === 'flexible' || cancellationPolicy === 'firm') {
        try { await sql`UPDATE listings SET cancellation_policy = ${cancellationPolicy} WHERE id = ${listingId}`; }
        catch (err) { console.error('cancellation_policy not saved (run migration_cancellation_policy.sql):', err.message); }
      }
      // "Offer free cancellation to guests" (owner, 10 Nov 2026): the host's
      // own choice for a stay, changeable any time, no Aerva review. Applies
      // to NEW bookings only — a booking keeps the add-on it was bought with
      // (orders.free_cancel_*). Not sent = left as it is. Before
      // 2026-11-10-06-free-cancel-optin.sql it is not saved (every listing
      // is then off) and the host is informed.
      // Instant book on/off (owner, 17 Dec 2026): the host's own choice for a
      // stay, any time, no review. Off: new bookings arrive as requests the
      // host accepts or declines within 24 hours (_booking-requests.js).
      // Requests already sent stay as they are.
      if (sent('instantBook') && before[0].listing_type !== 'experience') {
        const want = req.body.instantBook !== false;
        try {
          const was = (await sql`SELECT COALESCE((to_jsonb(l)->>'instant_book')::boolean, true) AS ib FROM listings l WHERE id = ${listingId}`)[0];
          if (was && was.ib !== want) {
            await sql`UPDATE listings SET instant_book = ${want} WHERE id = ${listingId}`;
            await logAudit(sql, { action: want ? 'listing_instant_book_on' : 'listing_instant_book_off', success: true, actorType: actorKind,
              actorIdentifier: requester, targetType: 'listing', targetId: listingId, metadata: {} });
          }
        } catch (err) { console.error('instant book not saved (migration 2026-12-17-02 not run?):', err.message); }
      }
      let freeCancelNote = null;
      if (freeCancelSetting) {
        const want = freeCancelSetting.offered;
        try {
          const was = (await sql`SELECT free_cancel_offered FROM listings WHERE id = ${listingId}`)[0];
          if (was && was.free_cancel_offered !== want) {
            await sql`UPDATE listings SET free_cancel_offered = ${want} WHERE id = ${listingId}`;
            await logAudit(sql, { action: want ? 'listing_free_cancel_on' : 'listing_free_cancel_off', success: true, actorType: actorKind,
              actorIdentifier: requester, targetType: 'listing', targetId: listingId, metadata: { freeCancelOffered: want, freeCancelFee: freeCancelSetting.fee } });
          }
          // Its price (2026-11-10-07-free-cancel-fee.sql). Switched off with no
          // amount sent, the amount is kept for when it is switched back on.
          if (freeCancelSetting.fee != null || want) {
            try {
              const old = (await sql`SELECT to_jsonb(l)->>'free_cancel_fee' AS fee FROM listings l WHERE id = ${listingId}`)[0];
              const oldFee = old && old.fee != null ? Number(old.fee) : null;
              if (oldFee !== freeCancelSetting.fee) {
                await sql`UPDATE listings SET free_cancel_fee = ${freeCancelSetting.fee} WHERE id = ${listingId}`;
                await logAudit(sql, { action: 'listing_free_cancel_price', success: true, actorType: actorKind,
                  actorIdentifier: requester, targetType: 'listing', targetId: listingId, metadata: { from: oldFee, to: freeCancelSetting.fee } });
              }
            } catch (err) {
              if (err.code !== '42703') throw err;
              console.error('free_cancel_fee not saved (apply 2026-11-10-07-free-cancel-fee.sql):', err.message);
              if (want) freeCancelNote = 'Free cancellation can\u2019t be offered yet \u2014 it will be available soon. Everything else was saved.';
            }
          }
        } catch (err) {
          if (err.code !== '42703') throw err;
          console.error('free_cancel_offered not saved (apply 2026-11-10-06-free-cancel-optin.sql):', err.message);
          if (want) freeCancelNote = 'Free cancellation can\u2019t be offered yet \u2014 it will be available soon. Everything else was saved.';
        }
      }

      if (rateChanged) {
        await sql`INSERT INTO price_history (listing_id, nightly_rate) VALUES (${listingId}, ${liveRate})`;
      }

      // Checked right after the save that actually changed max_guests
      // (among possibly other fields) — resolves any open compliance
      // flag on THIS listing now satisfied, restoring it from an auto-
      // block if every flag that caused it is now clear. Never blocks or
      // fails the save itself either way (see _compliance.js).
      await resolveSatisfiedComplianceFlags(sql, listingId, { max_guests: listing.max_guests });

      // ---- Sync dynamic custom check-in fields: same "submitted array
      // is the full set" pattern as paid amenities below — matched rows
      // update, unmatched-id rows are new, anything no longer present
      // gets deleted. Order preserved via each row's position in the array.
      if (Array.isArray(customFields)) {
        try {
          const existingFieldRows = await sql`SELECT id FROM listing_custom_fields WHERE listing_id = ${listingId}`;
          const existingFieldIds = new Set(existingFieldRows.map(r => r.id));
          const submittedFieldIds = new Set();

          for (let i = 0; i < customFields.length; i++) {
            const f = customFields[i];
            const label = typeof f.label === 'string' ? f.label.trim().slice(0, 80) : '';
            if (!label) continue; // a field with no label isn't meaningful — skip rather than fail the whole save
            const value = typeof f.value === 'string' ? f.value.trim().slice(0, 300) : '';

            if (f.id && existingFieldIds.has(Number(f.id))) {
              await sql`
                UPDATE listing_custom_fields SET field_label = ${label}, field_value = ${value}, sort_order = ${i}
                WHERE id = ${Number(f.id)} AND listing_id = ${listingId}
              `;
              submittedFieldIds.add(Number(f.id));
            } else {
              await sql`
                INSERT INTO listing_custom_fields (listing_id, field_label, field_value, sort_order)
                VALUES (${listingId}, ${label}, ${value}, ${i})
              `;
            }
          }
          const fieldIdsToDelete = [...existingFieldIds].filter(id => !submittedFieldIds.has(id));
          if (fieldIdsToDelete.length) {
            await sql`DELETE FROM listing_custom_fields WHERE id = ANY(${fieldIdsToDelete}) AND listing_id = ${listingId}`;
          }
        } catch (fieldErr) {
          console.error('Custom check-in fields sync failed:', fieldErr);
          // Doesn't fail the whole save — the rest of the listing's
          // changes (price, photos, etc.) already succeeded above.
        }
      }

      // ---- Sync resort rooms — was previously "harmless no-op for
      // anything else, since the array would just be empty," but that
      // assumption broke the moment recomputing nightly_rate (below)
      // was added: manage-listing.html always sends rooms:[] for every
      // non-Resort save too (roomRows is simply never populated for
      // those), and an unconditional recompute would have overwritten
      // every regular listing's real price with NULL on its very next
      // save. Explicitly gated on property_type now, not just array
      // presence. Same "submitted array is the full set" pattern as
      // custom fields above. Each room carries its own price and
      // occupancy limit — that's what makes a resort's rooms
      // independently bookable and independently priced, rather than
      // one blended rate for the whole property.
      let roomsWarning = null;
      if (Array.isArray(rooms) && before[0].property_type === 'Resort') {
        try {
          const existingActiveRoomCount = await sql`SELECT COUNT(*)::int AS count FROM listing_rooms WHERE listing_id = ${listingId} AND is_active = TRUE`;
          // First-time setup (completing what approval's pre-population
          // may have missed, or a resort that had none staged at
          // submission) applies directly — there's nothing live yet for
          // a change to override. Once real, active rooms exist, any
          // further change is staged for admin review instead — see the
          // else branch below. Rooms already awaiting review can't be
          // edited again until that review finishes, so the admin isn't
          // reviewing a moving target.
          if (existingActiveRoomCount[0].count === 0) {

          const existingRoomRows = await sql`SELECT id FROM listing_rooms WHERE listing_id = ${listingId}`;
          const existingRoomIds = new Set(existingRoomRows.map(r => r.id));
          const submittedRoomIds = new Set();
          // Tracked so the host gets told explicitly which rooms didn't
          // save, rather than a room with real photos/pricing silently
          // never making it into the database with no error at all —
          // that used to be the only outcome here.
          const skippedRoomLabels = [];

          for (let i = 0; i < rooms.length; i++) {
            const r = rooms[i];
            const roomName = typeof r.roomName === 'string' ? r.roomName.trim().slice(0, 100) : '';
            const maxOccupancy = Number(r.maxOccupancy);
            // Whole rupees: the column is numeric, but everything
            // downstream (orders.subtotal and the rest) is an integer,
            // so a fractional rate only ever became a rounding
            // discrepancy between the quote and the stored booking.
            const roomRate = Math.round(Number(r.nightlyRate));
            // A room missing a name, a real occupancy limit, or a real
            // price isn't meaningful to save — skipped rather than
            // failing the whole listing save over one incomplete row
            // (a host might genuinely still be mid-way through setting
            // up a different room and just wants to save progress on
            // the rest).
            if (!roomName || !maxOccupancy || maxOccupancy < 1 || !roomRate || roomRate <= 0) {
              const hasAnyPhotos = Array.isArray(r.photos) && r.photos.some(p => p && typeof p.url === 'string' && p.url.trim());
              if (hasAnyPhotos || maxOccupancy > 0 || roomRate > 0) {
                skippedRoomLabels.push(roomName || `Room ${i + 1}`);
              }
              continue;
            }
            const description = typeof r.description === 'string' ? r.description.trim().slice(0, 500) : '';
            // A room's whole gallery — no forced washroom/balcony
            // labeling, just however many photos the host added. First
            // photo becomes cover_photo_url (what shows on cards/search
            // results); the rest live in photo_urls for that room's own
            // detail view.
            // Aerva Blob URLs only (_listing-rules.js) — the admin page shows
            // these as links, so anything else must never be stored.
            const safeUrls = Array.isArray(r.photos)
              ? r.photos.filter(p => p && isAervaBlobUrl(p.url)).map(p => p.url.trim())
              : [];
            const coverPhotoUrl = safeUrls[0] || null;
            const photoUrls = safeUrls.slice(1).map(url => ({ url }));
            // A room without at least one photo is saved (so the host
            // doesn't lose their other entered data), but forced
            // inactive regardless of what was requested — not bookable
            // by guests until a photo is actually added. Defense-in-
            // depth alongside the declared-room-count check above, which
            // normally catches this first when a real count is set.
            const isActive = r.isActive !== false && !!coverPhotoUrl;

            if (r.id && existingRoomIds.has(Number(r.id))) {
              await sql`
                UPDATE listing_rooms SET room_name = ${roomName}, max_occupancy = ${maxOccupancy},
                  nightly_rate = ${roomRate}, description = ${description}, is_active = ${isActive}, sort_order = ${i},
                  cover_photo_url = COALESCE(${coverPhotoUrl}, cover_photo_url),
                  photo_urls = ${JSON.stringify(photoUrls)}
                WHERE id = ${Number(r.id)} AND listing_id = ${listingId}
              `;
              submittedRoomIds.add(Number(r.id));
            } else {
              await sql`
                INSERT INTO listing_rooms (listing_id, room_name, max_occupancy, nightly_rate, description, is_active, sort_order, cover_photo_url, photo_urls)
                VALUES (${listingId}, ${roomName}, ${maxOccupancy}, ${roomRate}, ${description}, ${isActive}, ${i}, ${coverPhotoUrl}, ${JSON.stringify(photoUrls)})
              `;
            }
          }
          // Deliberately NOT deleted, even if removed from the submitted
          // array — a room with past or future paid bookings against it
          // (orders.room_id) shouldn't disappear and orphan that
          // history, same reasoning listings themselves are never hard-
          // deleted elsewhere in this codebase. Marking is_active=false
          // (by simply omitting it from the form) is the intended way
          // to retire a room instead.
          const roomIdsNoLongerSubmitted = [...existingRoomIds].filter(id => !submittedRoomIds.has(id));
          if (roomIdsNoLongerSubmitted.length) {
            await sql`UPDATE listing_rooms SET is_active = false WHERE id = ANY(${roomIdsNoLongerSubmitted}) AND listing_id = ${listingId}`;
          }
          // The listing's own nightly_rate — what actually drives the
          // "From ₹X/night" card display, price filtering, and sorting
          // everywhere on the site — is the lowest ACTIVE room price,
          // recomputed fresh here. A host editing one room's price later
          // (the very reason this Rooms tab exists) would otherwise
          // leave the card showing a stale number from whatever it was
          // at initial approval, or from a room that's since gone
          // inactive.
          const cheapestActiveRoom = await sql`
            SELECT MIN(nightly_rate) AS min_rate FROM listing_rooms
            WHERE listing_id = ${listingId} AND is_active = TRUE AND nightly_rate IS NOT NULL
          `;
          await sql`UPDATE listings SET nightly_rate = ${cheapestActiveRoom[0].min_rate} WHERE id = ${listingId}`;
          if (skippedRoomLabels.length) {
            roomsWarning = `${skippedRoomLabels.join(', ')} ${skippedRoomLabels.length === 1 ? 'has' : 'have'} photos or pricing but weren't saved — each room needs a name, max guests, and price to be saved.`;
          }

          } else {
            // Real, active rooms already exist — this resort is live and
            // bookable. Per-room now, not per-listing: removing a room
            // needs no review at all (just deactivated immediately,
            // below); a genuinely new room is staged inactive on its
            // own, never touching any other room's availability; and
            // editing an existing room stages just THAT room's proposed
            // changes and deactivates only it, leaving every other room
            // — including ones the host hasn't touched at all — fully
            // bookable throughout. The whole-listing freeze this used to
            // do meant one room edit could block bookings on rooms
            // nobody was even changing.
            const currentRoomsForCompare = await sql`
              SELECT id, room_name, max_occupancy, nightly_rate, description, is_active, cover_photo_url, photo_urls, pending_review
              FROM listing_rooms WHERE listing_id = ${listingId}
            `;
            const currentById = new Map(currentRoomsForCompare.map(r => [r.id, r]));
            function submittedRoomPhotoUrls(r){
              // Aerva Blob URLs only — see the first-time branch above.
              return Array.isArray(r.photos)
                ? r.photos.filter(p => p && isAervaBlobUrl(p.url)).map(p => p.url.trim())
                : [];
            }
            function currentRoomPhotoUrls(r){
              const rest = Array.isArray(r.photo_urls) ? r.photo_urls.map(p => p && p.url).filter(Boolean) : [];
              return r.cover_photo_url ? [r.cover_photo_url, ...rest] : rest;
            }

            const submittedIds = new Set();
            const roomsStagedForReview = [];
            const roomsSkippedAlreadyPending = [];
            const roomsPhotosLive = [];

            for (let i = 0; i < rooms.length; i++) {
              const r = rooms[i];
              const roomName = typeof r.roomName === 'string' ? r.roomName.trim().slice(0, 100) : '';
              const maxOccupancy = Number(r.maxOccupancy) || null;
              const roomRate = Math.round(Number(r.nightlyRate)) || null;
              const description = typeof r.description === 'string' ? r.description.trim().slice(0, 500) : '';
              const isActive = r.isActive !== false;
              const photos = submittedRoomPhotoUrls(r);
              const coverPhotoUrl = photos[0] || null;
              const photoUrls = photos.slice(1).map(url => ({ url }));

              if (r.id && currentById.has(Number(r.id))) {
                submittedIds.add(Number(r.id));
                const cur = currentById.get(Number(r.id));
                // A room already awaiting review on its own is left
                // completely alone here — same reasoning the old
                // listing-wide guard had, just scoped down to this one
                // room instead of freezing every room over it.
                if (cur.pending_review) {
                  roomsSkippedAlreadyPending.push(cur.room_name || roomName || `Room ${i + 1}`);
                  continue;
                }
                const curPhotos = currentRoomPhotoUrls(cur);
                const samePhotos = photos.length === curPhotos.length && photos.every((url, idx) => url === curPhotos[idx]);
                const hasChange = (
                  roomName !== (cur.room_name || '') ||
                  maxOccupancy !== (cur.max_occupancy == null ? null : Number(cur.max_occupancy)) ||
                  roomRate !== (cur.nightly_rate == null ? null : Number(cur.nightly_rate)) ||
                  description !== (cur.description || '') ||
                  isActive !== cur.is_active ||
                  !samePhotos
                );
                if (!hasChange) continue; // genuinely unchanged — left completely untouched
                // Photos (added, removed, re-ordered) and switching the room
                // on or off need no review: they go live at once. Every
                // photo is still checked by _photo-guard.js — on upload, and
                // again by the sweep at the end of this save — and one
                // showing a phone number, email, address or other contact
                // detail is taken down and listed in Admin → Removed photos.
                // Only a change to the room's name, guests, price or
                // description waits for review.
                const detailsChanged = (
                  roomName !== (cur.room_name || '') ||
                  maxOccupancy !== (cur.max_occupancy == null ? null : Number(cur.max_occupancy)) ||
                  roomRate !== (cur.nightly_rate == null ? null : Number(cur.nightly_rate)) ||
                  description !== (cur.description || '')
                );
                if (!detailsChanged) {
                  await sql`
                    UPDATE listing_rooms SET cover_photo_url = ${coverPhotoUrl}, photo_urls = ${JSON.stringify(photoUrls)}, is_active = ${isActive}
                    WHERE id = ${Number(r.id)} AND listing_id = ${listingId} AND pending_review IS NOT TRUE
                  `;
                  if (!samePhotos) roomsPhotosLive.push(roomName || cur.room_name || `Room ${i + 1}`);
                  continue;
                }
                // Staged onto this one room only: its OWN current fields
                // (room_name, price, etc.) stay exactly as they are —
                // that's what "still live" means for this room's
                // existing bookings and search visibility — while the
                // proposal sits in pending_changes. Deactivated per the
                // requirement that an edited room shouldn't stay
                // bookable with details that no longer reflect what it
                // actually looks like right now.
                await sql`
                  UPDATE listing_rooms SET
                    pending_changes = ${JSON.stringify({ roomName, maxOccupancy, nightlyRate: roomRate, description, isActive, coverPhotoUrl, photoUrls,
                      // how the room was before review switched it off — a rejection restores it (approve-listing.js)
                      wasActive: cur.is_active === true || cur.is_active === 't' })},
                    pending_review = TRUE, pending_since = now(), is_active = FALSE,
                    last_rejection_reason = NULL, last_rejected_at = NULL
                  WHERE id = ${Number(r.id)} AND listing_id = ${listingId}
                `;
                roomsStagedForReview.push(roomName || cur.room_name || `Room ${i + 1}`);
              } else {
                // A genuinely new room — nothing existing to compare
                // against or deactivate. Inserted directly as inactive
                // and pending; it simply doesn't exist yet as far as
                // guests or other rooms are concerned, so there's no
                // "other rooms unaffected" consideration needed here —
                // there's nothing for it to affect.
                if (!roomName || !maxOccupancy || maxOccupancy < 1 || !roomRate || roomRate <= 0) continue; // incomplete — not worth staging yet
                // pending_changes here holds just the host's intended
                // active/inactive preference — everything else about a
                // brand-new room already lives directly in its own
                // fields, but is_active itself is forced false while
                // pending (see below), so this is the only value that
                // would otherwise be lost by approval time.
                await sql`
                  INSERT INTO listing_rooms (listing_id, room_name, max_occupancy, nightly_rate, description, is_active, sort_order, cover_photo_url, photo_urls, pending_review, pending_since, pending_changes)
                  VALUES (${listingId}, ${roomName}, ${maxOccupancy}, ${roomRate}, ${description}, FALSE, ${i}, ${coverPhotoUrl}, ${JSON.stringify(photoUrls)}, TRUE, now(), ${JSON.stringify({ newRoomIntendedActive: isActive })})
                `;
                roomsStagedForReview.push(roomName);
              }
            }
            // Removing a room needs no review — deactivated immediately.
            // A host taking a room out of service isn't introducing
            // anything new that needs vetting, and holding this back
            // pending admin approval would mean a room the host actively
            // wants OFF the market stays bookable in the meantime, the
            // opposite of what they asked for.
            const roomIdsRemoved = [...currentById.keys()].filter(id => !submittedIds.has(id) && !currentById.get(id).pending_review);
            if (roomIdsRemoved.length) {
              await sql`UPDATE listing_rooms SET is_active = FALSE WHERE id = ANY(${roomIdsRemoved}) AND listing_id = ${listingId}`;
            }

            const cheapestActiveRoom = await sql`
              SELECT MIN(nightly_rate) AS min_rate FROM listing_rooms
              WHERE listing_id = ${listingId} AND is_active = TRUE AND nightly_rate IS NOT NULL
            `;
            await sql`UPDATE listings SET nightly_rate = ${cheapestActiveRoom[0].min_rate} WHERE id = ${listingId}`;

            const warningParts = [];
            if (roomsStagedForReview.length) {
              warningParts.push(`${roomsStagedForReview.join(', ')} ${roomsStagedForReview.length === 1 ? 'is' : 'are'} awaiting admin review and temporarily unavailable to guests until approved — every other room is unaffected and stays bookable.`);
              await logAudit(sql, {
                action: 'room_changes_submitted', success: true, actorType: 'host', actorIdentifier: listing.host_email,
                targetType: 'listing', targetId: listingId, metadata: { rooms: roomsStagedForReview }
              });
            }
            if (roomsSkippedAlreadyPending.length) {
              warningParts.push(`${roomsSkippedAlreadyPending.join(', ')} already ${roomsSkippedAlreadyPending.length === 1 ? 'has' : 'have'} a change awaiting review — that submission was left as-is rather than being overwritten.`);
            }
            if (warningParts.length) roomsWarning = warningParts.join(' ');
          }
        } catch (roomErr) {
          console.error('Resort rooms sync failed:', roomErr);
          // Doesn't fail the whole save — same as custom fields above.
        }
      }

      // ---- Sync paid amenities: the submitted array becomes the full
      // set. Anything with a matching id gets updated, anything with no
      // id is new, and any existing row not present anymore gets deleted.
      let paidAmenitiesError = null;
      if (Array.isArray(paidAmenities)) {
        try {
          const existingRows = await sql`SELECT id FROM listing_amenities WHERE listing_id = ${listingId}`;
          const existingIds = new Set(existingRows.map(r => r.id));
          const submittedIds = new Set();

          for (const a of paidAmenities) {
            const name = typeof a.name === 'string' ? a.name.trim().slice(0, 100) : '';
            const price = Number(a.price);
            if (!name || !price || price <= 0) continue; // skip incomplete rows rather than failing the whole save
            const description = typeof a.description === 'string' ? a.description.slice(0, 500) : null;
            const availableFrom = a.availableFrom || null;
            const availableUntil = a.availableUntil || null;
            // Only real weekday numbers (0=Sunday..6=Saturday), deduplicated —
            // defensive against anything malformed making it into the DB.
            const excludedWeekdays = Array.isArray(a.excludedWeekdays)
              ? [...new Set(a.excludedWeekdays.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))]
              : [];
            const isActive = a.isActive !== false;

            if (a.id && existingIds.has(Number(a.id))) {
              await sql`
                UPDATE listing_amenities SET
                  name = ${name}, description = ${description}, price = ${price},
                  available_from = ${availableFrom}, available_until = ${availableUntil},
                  excluded_weekdays = ${JSON.stringify(excludedWeekdays)}, is_active = ${isActive}
                WHERE id = ${Number(a.id)} AND listing_id = ${listingId}
              `;
              submittedIds.add(Number(a.id));
            } else {
              const inserted = await sql`
                INSERT INTO listing_amenities (listing_id, name, description, price, available_from, available_until, excluded_weekdays, is_active)
                VALUES (${listingId}, ${name}, ${description}, ${price}, ${availableFrom}, ${availableUntil}, ${JSON.stringify(excludedWeekdays)}, ${isActive})
                RETURNING id
              `;
              submittedIds.add(inserted[0].id);
            }
          }

          const idsToDelete = [...existingIds].filter(id => !submittedIds.has(id));
          if (idsToDelete.length) {
            await sql`DELETE FROM listing_amenities WHERE id = ANY(${idsToDelete}) AND listing_id = ${listingId}`;
          }
        } catch (amenityErr) {
          // Don't fail the whole save over the amenities sync — price and
          // photos are more important and already committed above. Log it
          // and let the user know this one part needs another try.
          console.error('Paid amenities sync failed:', amenityErr);
          paidAmenitiesError = 'Your other changes saved, but paid amenities could not be updated. Please try again.';
        }
      }

      // ---- Sync blocked dates: same full-replace pattern as paid
      // amenities above. Ranges are host-defined (maintenance, personal
      // use, etc.) and are what create-order.js actually checks against
      // before letting a guest pay — this isn't just a calendar display.
      let blockedDatesError = null;
      if (Array.isArray(blockedDates)) {
        try {
          // Only listing-level rows are in scope — a per-room block made
          // on the Status page is never touched by this save.
          // Imported rows (calendar sync, source_feed_id set) are the other
          // site's bookings: never updated, deleted or re-inserted here.
          const existingRows = await sql`SELECT id FROM listing_blocked_dates WHERE listing_id = ${listingId} AND room_id IS NULL AND source_feed_id IS NULL`;
          const existingIds = new Set(existingRows.map(r => r.id));
          const submittedIds = new Set();

          // The stale-overwrite guard. The dashboard holds a copy of the
          // blocks from when the page loaded; if the host blocks dates on
          // the Status page in the meantime, those rows exist in the
          // database but not in the dashboard's copy. Deleting "anything
          // not resubmitted" (the old behaviour) silently wiped them.
          // Now the client says which ids it loaded, and only THOSE can be
          // deleted — rows created since load survive untouched. If an
          // older client doesn't send the list, fall back to the previous
          // behaviour, but still scoped to listing-level rows.
          const loadedIds = Array.isArray(blockedDatesLoadedIds)
            ? new Set(blockedDatesLoadedIds.map(Number).filter(Number.isFinite))
            : null;

          for (const b of blockedDates) {
            const startDate = typeof b.startDate === 'string' ? b.startDate : null;
            const endDate = typeof b.endDate === 'string' ? b.endDate : null;
            // Skip incomplete or backwards ranges rather than failing the
            // whole save — same tolerance as paid amenities' skip-if-incomplete rule.
            if (!startDate || !endDate || endDate <= startDate) continue;
            const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 200) || null : null;

            if (b.importedFrom) continue; // shown read-only; never saved
            if (b.id && existingIds.has(Number(b.id))) {
              await sql`
                UPDATE listing_blocked_dates SET start_date = ${startDate}, end_date = ${endDate}, reason = ${reason}
                WHERE id = ${Number(b.id)} AND listing_id = ${listingId} AND room_id IS NULL AND source_feed_id IS NULL
              `;
              submittedIds.add(Number(b.id));
            } else if (b.id) {
              // An id that isn't one of this listing's own manual blocks: an
              // imported row, or one removed elsewhere since the page
              // loaded. Re-inserting it would turn it into a manual block.
              continue;
            } else {
              const inserted = await sql`
                INSERT INTO listing_blocked_dates (listing_id, start_date, end_date, reason)
                VALUES (${listingId}, ${startDate}, ${endDate}, ${reason})
                RETURNING id
              `;
              submittedIds.add(inserted[0].id);
            }
          }

          const idsToDelete = [...existingIds].filter(id =>
            !submittedIds.has(id) && (loadedIds === null || loadedIds.has(id))
          );
          if (idsToDelete.length) {
            await sql`DELETE FROM listing_blocked_dates WHERE id = ANY(${idsToDelete}) AND listing_id = ${listingId} AND source_feed_id IS NULL`;
          }
        } catch (blockedErr) {
          console.error('Blocked dates sync failed:', blockedErr);
          blockedDatesError = 'Your other changes saved, but blocked dates could not be updated. Please try again.';
        }
      }

      // ---- Sync promotions: same full-replace pattern again. Each
      // promotion needs a name, a valid discount type/value, and a real
      // date range — rows missing any of that are skipped rather than
      // failing the whole save.
      let promotionsError = null;
      if (Array.isArray(promotions)) {
        try {
          const existingRows = await sql`SELECT id, discount_type, discount_value, start_date, end_date FROM listing_promotions WHERE listing_id = ${listingId}`;
          const existingById = new Map(existingRows.map(r => [r.id, r]));
          const existingIds = new Set(existingRows.map(r => r.id));
          const submittedIds = new Set();
          // Same stale-overwrite guard as blocked dates: only promotions
          // this page loaded may be deleted — one added on the Status page
          // since then survives. (Older pages don't send the list.)
          const promoLoadedIds = Array.isArray(promotionsLoadedIds)
            ? new Set(promotionsLoadedIds.map(Number).filter(Number.isFinite))
            : null;
          // A room promotion keeps its room: roomId must be one of this
          // listing's rooms; anything else means the whole listing.
          const roomIdRows = await sql`SELECT id FROM listing_rooms WHERE listing_id = ${listingId}`;
          const validRoomIds = new Set(roomIdRows.map(r => Number(r.id)));
          const roomOf = (p) => (p.roomId != null && validRoomIds.has(Number(p.roomId))) ? Number(p.roomId) : null;

          for (const p of promotions) {
            const name = typeof p.name === 'string' ? p.name.trim().slice(0, 100) : '';
            const discType = p.discountType === 'flat' ? 'flat' : (p.discountType === 'percentage' ? 'percentage' : null);
            const discValue = Number(p.discountValue);
            const startDate = typeof p.startDate === 'string' ? p.startDate : null;
            const endDate = typeof p.endDate === 'string' ? p.endDate : null;
            if (!name || !discType || !discValue || discValue <= 0 || (discType === 'percentage' && discValue > 100) || !startDate || !endDate || endDate <= startDate) continue;
            const minNights = p.minNights ? Number(p.minNights) : null;
            const isActive = p.isActive !== false;

            // room_id changes only when the page sends roomId (older pages
            // don't, and must not flatten a room promotion to the listing).
            const roomIdSent = Object.prototype.hasOwnProperty.call(p, 'roomId');
            // A very large promotion on a live listing waits for approval
            // (_price-review.js); an existing one keeps its current terms.
            if (isLive) {
              const cur = p.id ? existingById.get(Number(p.id)) : null;
              const changed = !cur || cur.discount_type !== discType || Number(cur.discount_value) !== discValue;
              const why = changed ? priceReview.discountReason({ type: discType, value: discValue, baseRate: liveRate }) : null;
              if (why) {
                const newValue = { promotionId: cur ? Number(p.id) : null, roomId: roomOf(p), name, discountType: discType, discountValue: discValue, minNights, startDate, endDate, isActive };
                const held = await priceReview.hold(sql, { listingId, listingName: before[0].property_name, kind: 'promotion',
                  oldValue: cur ? { name, discountType: cur.discount_type, discountValue: Number(cur.discount_value), startDate: String(cur.start_date).slice(0, 10), endDate: String(cur.end_date).slice(0, 10) } : null,
                  newValue, reason: why, requestedBy: requester, actorType: actorKind, promotionId: cur ? Number(p.id) : null });
                if (held) {
                  priceNotes.push(priceReview.heldMessage('promotion', newValue, why));
                  if (cur) submittedIds.add(Number(p.id));
                  continue;
                }
              }
            }
            if (p.id && existingIds.has(Number(p.id))) {
              await sql`
                UPDATE listing_promotions SET
                  name = ${name}, discount_type = ${discType}, discount_value = ${discValue},
                  min_nights = ${minNights}, start_date = ${startDate}, end_date = ${endDate}, is_active = ${isActive},
                  room_id = CASE WHEN ${roomIdSent} THEN ${roomOf(p)}::int ELSE room_id END
                WHERE id = ${Number(p.id)} AND listing_id = ${listingId}
              `;
              submittedIds.add(Number(p.id));
            } else if (p.id) {
              // Removed elsewhere since this page loaded — not brought back.
              continue;
            } else {
              const inserted = await sql`
                INSERT INTO listing_promotions (listing_id, room_id, name, discount_type, discount_value, min_nights, start_date, end_date, is_active)
                VALUES (${listingId}, ${roomOf(p)}, ${name}, ${discType}, ${discValue}, ${minNights}, ${startDate}, ${endDate}, ${isActive})
                RETURNING id
              `;
              submittedIds.add(inserted[0].id);
            }
          }

          const idsToDelete = [...existingIds].filter(id =>
            !submittedIds.has(id) && (promoLoadedIds === null || promoLoadedIds.has(id))
          );
          if (idsToDelete.length) {
            await sql`DELETE FROM listing_promotions WHERE id = ANY(${idsToDelete}) AND listing_id = ${listingId}`;
          }
        } catch (promoErr) {
          console.error('Promotions sync failed:', promoErr);
          promotionsError = 'Your other changes saved, but promotions could not be updated. Please try again.';
        }
      }

      // Photos already found to show contact details are taken out now,
      // silently (_photo-guard.js). Never fails the save.
      const photosRemoved = await photoGuard.sweepListing(sql, listingId);
      const stillShown = (arr) => (arr || []).filter(u => !photosRemoved.includes(typeof u === 'string' ? u.trim() : (u && u.url)));

      // Photos or name changed on a live (approved) listing: tell the admin
      // (see notifyAdminOfListingChange). Never fails the save.
      if (before[0].status === 'approved') {
        const oldPhotos = [...(before[0].exterior_photo_urls || []), ...(before[0].interior_photo_urls || [])];
        const newPhotos = [...stillShown(effectiveExterior), ...stillShown(effectiveInterior)];
        const added = newPhotos.filter(u => !oldPhotos.includes(u));
        const removed = oldPhotos.filter(u => !newPhotos.includes(u)).length;
        const coverChanged = (safeCoverUrl || null) !== (before[0].cover_photo_url || null) && !!safeCoverUrl;
        const renamed = safeName && safeName !== String(before[0].property_name || '').trim();
        // Photos alone no longer email the admin: every photo is checked
        // by _photo-guard.js, and only one showing a contact detail or an
        // address reaches the admin (Admin → Removed photos, plus an
        // email). A new name still does. Both stay in the audit log.
        const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        const specialLines = specialSaved.saved && specialBefore ? special.describeChange(specialBefore, specialIn.values, esc) : [];
        if (added.length || removed || coverChanged || renamed || specialLines.length) {
          const changes = { photosAdded: added, photosRemoved: removed, coverChanged };
          if (renamed) { changes.nameFrom = before[0].property_name; changes.nameTo = safeName; }
          if (specialLines.length) changes.specialChanged = true;
          await notifyAdminOfListingChange(listingId, listing.property_name, listing.host_email, changes, access.isCohost ? 'cohost' : 'host', { email: !!renamed || specialLines.length > 0, extraLines: specialLines });
        }
      }

      await logAudit(sql, {
        action: 'listing_pricing_updated', success: true, actorType: 'host', actorIdentifier: listing.host_email,
        targetType: 'listing', targetId: listingId,
        metadata: { newRate: liveRate, askedRate: rate, rateChanged, priceHeld: priceNotes.length, discountType: discountType || null, paidAmenitiesError: !!paidAmenitiesError, blockedDatesError: !!blockedDatesError, promotionsError: !!promotionsError }
      });

      const specialNotes = [];
      if (specialSaved.note) specialNotes.push(specialSaved.note);
      else if (specialIn.redacted) specialNotes.push('We took a phone number, email or link out of \u201cWhat\u2019s special\u201d or your recommendations \u2014 guests book and talk through Aerva.');
      if (specialSaved.saved && specialIn.dropped) specialNotes.push(`${specialIn.dropped === 1 ? 'One suggested experience is' : specialIn.dropped + ' suggested experiences are'} no longer live on Aerva and ${specialIn.dropped === 1 ? 'was' : 'were'} left out.`);
      // Each room's extra-guest terms (validated above), written once the
      // rooms themselves are saved: by id, or by name for a room added in
      // this same save. They take effect at once, like the listing's own.
      if (roomGuestTerms.length) {
        try {
          for (const t of roomGuestTerms) {
            if (t.id) await sql`UPDATE listing_rooms SET included_guests = COALESCE(${t.included}, included_guests), extra_guest_fee = COALESCE(${t.fee}, extra_guest_fee) WHERE id = ${t.id} AND listing_id = ${listingId}`;
            else if (t.name) await sql`UPDATE listing_rooms SET included_guests = COALESCE(${t.included}, included_guests), extra_guest_fee = COALESCE(${t.fee}, extra_guest_fee) WHERE listing_id = ${listingId} AND room_name = ${t.name}`;
          }
          await logAudit(sql, { action: 'room_extra_guest_terms_changed', success: true, actorType: actorKind, actorIdentifier: requester, targetType: 'listing', targetId: listingId, metadata: { rooms: roomGuestTerms } });
        } catch (err) {
          console.error('room extra guest terms not saved (apply 2026-11-11-05-room-extra-guest-terms.sql):', err.message);
          extraGuestNote = 'The extra guest settings on your rooms were NOT saved: Aerva has a database update to apply first (2026-11-11-05-room-extra-guest-terms). Everything else was saved. Please try again once it is applied.';
        }
      }
      const warning = [...priceNotes, paidAmenitiesError, blockedDatesError, promotionsError, roomsWarning, freeCancelNote, extraGuestNote].filter(Boolean).join(' ') || undefined;
      return res.status(200).json({ success: true, warning, priceHeld: priceNotes.length ? priceNotes : undefined,
        note: specialNotes.length ? specialNotes.join(' ') : undefined, specialSkipped: specialSaved.skipped || undefined });
    } catch (err) {
      console.error('update-listing-pricing (POST) error:', err);
      await logAudit(sql, {
        action: 'listing_pricing_updated', success: false, actorType: 'host', actorIdentifier: null,
        targetType: 'listing', targetId: listingId, metadata: { reason: 'server_error' }
      });
      return res.status(500).json({ error: 'Could not save your changes right now. Please try again.' });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
