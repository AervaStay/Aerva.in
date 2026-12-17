// The Aerva mark on every email (api/_email-shell.js, owner 14 Nov 2026):
// requiring it brands everything this process sends.
require('./_email-shell');
// /api/submit-listing.js
// Saves a property submission into Neon, logs its starting price into
// price_history, and emails the admin a notification with one-click
// Approve / Reject links (see approve-listing.js and _approval-token.js).
//
// Photos still go to your inbox separately via Formspree (see aerva.html) —
// this only handles the structured/text fields.
//
// Login is unified: there's no separate "host account" signup anymore.
// Any logged-in guest (see guest-auth.js / guest-phone-auth.js) can submit
// a listing — the first time they do, this file automatically creates
// their linked `hosts` row and links it via guests.host_id / hosts.guest_id
// (see schema.sql). From then on, guests.account_type reads 'guest_host'
// for their account.
//
// Duplicate-listing detection: a new (non-draft-edit) submission is
// rejected with 409 if it matches an existing listing from the SAME host
// on all of: property name, bedroom config, AND at least one identical
// photo (by real file content hash — see the photo_hashes migration for
// why URLs alone can't catch a re-uploaded duplicate). All of these have
// to match together — a shared name alone, or a shared photo alone,
// isn't enough to block anything.

require('./_env'); // production vs UAT safety rails — must load first
const { neon } = require('@neondatabase/serverless');
const { createToken, verifyToken } = require('./_approval-token');
const { isSessionRevoked } = require('./_accounts');
const { logAudit } = require('./_audit-log');
const priceReview = require('./_price-review');
const { cleanCity } = require('./_city-names');
const { findNameClashInPincode, nameClashMessage, isAervaBlobUrl, aervaBlobUrlsOnly } = require('./_listing-rules');
const photoGuard = require('./_photo-guard');
const { recordPhotoLocations, tagListing } = require('./_photo-location');
const { timezoneForAddress } = require('./_timezones');
const { sanitizeBody } = require('./_plain-text');
const { redactContactInfo } = require('./_redact');
const { HOST_AGREEMENT_VERSION } = require('./_agreements');
const { requestContext } = require('./_audit-log');
const special = require('./_listing-special');
const { parseFreeCancelSetting } = require('./_pricing');

const sql = neon(process.env.DATABASE_URL);

// City/area need to end up stored in Latin script — search matching,
// admin review, and consistency across the site all depend on that. The
// frontend's Google Places Autocomplete is set to language=en, which
// handles the vast majority of cases, but a host can still type or paste
// something directly, so this is the actual enforcement point. Flags
// anything outside Basic Latin + Latin-1/Extended-A/B (which already
// covers accented spellings like "São Paulo" or "Zürich" fine) —
// Devanagari, CJK, Arabic, Cyrillic, etc. all get caught here.
function hasNonLatinScript(str) {
  return typeof str === 'string' && /[^\u0000-\u024F\s]/.test(str);
}

// Aerva's cut on bookings — set by the platform, not the host, same as
// Airbnb's host service fee. Applied to every new listing at submission time.
// Kept in sync by hand with create-order.js's BASE_COMMISSION_RATE,
// which is what actually determines commission on a real booking. This
// column is no longer read when pricing a booking (see create-order.js's
// comment) — it survives as the number shown in host-facing payout
// previews, so it has to match. It used to be 15, which meant a host's
// "what will I actually get" preview quoted a commission 5 points higher
// than the one they were really charged.
const DEFAULT_COMMISSION_RATE = 10;

const SITE_BASE = 'https://aerva.in';
// Distinct from SITE_BASE on purpose: SITE_BASE is the static frontend
// (GitHub Pages), which only serves .html files. Anything under /api/ is
// a real backend endpoint and only exists on Vercel — a link built with
// SITE_BASE + '/api/...' 404s, since GitHub Pages has no idea what that
// path is.
const API_BASE = 'https://aerva-in.vercel.app';
const ADMIN_EMAIL = process.env.ADMIN_ALERT_EMAIL || 'hello@aerva.in';

// Max guests as the form offers it: a whole number, or "12+" for the top
// option. Stored as text; readers use parseMaxGuests (_pricing.js), which
// reads "12+" as 12. null = not a valid answer.
function normalizeMaxGuests(raw) {
  const t = String(raw == null ? '' : raw).trim();
  // 1 to 100 guests (bad-input sweep, 17 Dec 2026: 999 was accepted).
  if (/^\d{1,3}\+$/.test(t) && Number(t.slice(0, -1)) >= 1 && Number(t.slice(0, -1)) <= 100) return String(Number(t.slice(0, -1))) + '+';
  const n = Number(t);
  if (t && Number.isFinite(n) && n >= 1 && n <= 100) return String(Math.floor(n));
  return null;
}

// Everything a host typed is escaped before it goes into the admin's email.
function escHtml(t) {
  return String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Resolves the hosts.id for a logged-in guest, creating and linking that
// row the first time they list a property. Returns { hostId } on success,
// or { error } if a host account genuinely can't be created yet (no email
// on file — see the file header for why that's required).
async function getOrCreateHostForGuest(guest) {
  if (guest.host_id) {
    return { hostId: guest.host_id };
  }

  if (!guest.email) {
    return { error: 'Please add an email to your account before listing a property — hosts need one to receive booking and approval notifications.' };
  }

  // A hosts row with this email might already exist from before accounts
  // were unified (or from a different signup path) — link to that one
  // rather than creating a duplicate.
  const existing = await sql`SELECT id FROM hosts WHERE email = ${guest.email}`;
  let hostId;
  if (existing[0]) {
    hostId = existing[0].id;
    await sql`UPDATE hosts SET guest_id = ${guest.id} WHERE id = ${hostId}`;
  } else {
    const inserted = await sql`
      INSERT INTO hosts (email, name, phone, guest_id)
      VALUES (${guest.email}, ${guest.name || null}, ${guest.phone || null}, ${guest.id})
      RETURNING id
    `;
    hostId = inserted[0].id;
  }

  await sql`UPDATE guests SET host_id = ${hostId} WHERE id = ${guest.id}`;
  await logAudit(sql, {
    action: 'host_account_created', success: true, actorType: 'guest', actorIdentifier: guest.email,
    targetType: 'host', targetId: hostId, metadata: { guestId: guest.id }
  });

  return { hostId };
}

// changeNote: set when a LIVE (approved) experience was edited — its
// photos or name changed and went live without review; the email says
// what changed instead of "new submission".
async function sendAdminNotification(listing, changeNote = null) {
  if (!process.env.RESEND_API_KEY) {
    console.warn('RESEND_API_KEY not set — skipping admin notification email.');
    return;
  }

  const approveLink = `${API_BASE}/api/approve-listing?token=${createToken(listing.id, 'approve')}`;
  const rejectLink = `${API_BASE}/api/approve-listing?token=${createToken(listing.id, 'reject')}`;

  const exteriorPhotos = Array.isArray(listing.exterior_photo_urls) ? listing.exterior_photo_urls : [];
  const interiorPhotos = Array.isArray(listing.interior_photo_urls) ? listing.interior_photo_urls : [];

  function thumbnailRow(label, urls){
    if (!urls.length) return '';
    return `
      <p style="font-size:12px; opacity:0.6; margin:12px 0 4px;">${label}</p>
      <div style="display:flex; gap:6px;">${urls.filter(isAervaBlobUrl).slice(0, 5).map(url =>
        `<img src="${escHtml(url)}" width="90" height="90" style="object-fit:cover; border-radius:4px;">`
      ).join('')}</div>
    `;
  }

  const photoThumbnails = (exteriorPhotos.length || interiorPhotos.length)
    ? thumbnailRow('Interior', interiorPhotos) + thumbnailRow('Exterior', exteriorPhotos)
    : '<p style="font-size:12px; opacity:0.6;">No photos attached to this submission.</p>';

  const isExperienceListing = listing.listing_type === 'experience';
  const typeLabel = changeNote ? 'Live experience changed — please check it' : isExperienceListing ? 'New experience submitted' : 'New listing submitted';
  const priceLabel = isExperienceListing
    ? `Price: ₹${listing.nightly_rate || 'not specified'}${listing.experience_price_unit === 'per_person' ? ' per person' : ' flat'}`
    : `Rate: ₹${listing.nightly_rate || 'not specified'}/night`;
  const hostingLine = isExperienceListing
    ? `<p>${listing.hosting_listing_id ? 'Hosted at: listing #' + escHtml(listing.hosting_listing_id) : 'No stay included'} · Category: ${escHtml(listing.experience_category || 'not set')}</p>`
    : '';

  const html = `
    <div style="font-family:sans-serif; max-width:480px;">
      <h2 style="font-family:Georgia,serif;">${typeLabel}</h2>
      ${changeNote ? `<p>${changeNote}</p>` : ''}
      <p><strong>${escHtml(listing.property_name)}</strong>${listing.area ? ' — ' + escHtml(listing.area) + ', ' + escHtml(listing.city) : listing.city ? ' — ' + escHtml(listing.city) : ''}</p>
      <p>Host: ${escHtml(listing.host_name)} (${escHtml(listing.host_email)}, ${escHtml(listing.host_phone)})</p>
      ${hostingLine}
      <p>${escHtml(priceLabel)}</p>
      ${photoThumbnails}
      <p style="white-space:pre-wrap;">${escHtml(listing.description)}</p>
      ${specialEmailHtml(listing)}
      <div style="margin-top:24px;">
        <a href="${approveLink}" style="background:#1c1a17; color:#f4eadc; padding:12px 24px; text-decoration:none; margin-right:12px;">Approve</a>
        <a href="${rejectLink}" style="border:1px solid #a3402f; color:#a3402f; padding:12px 24px; text-decoration:none;">Reject</a>
      </div>
      <p style="font-size:12px; opacity:0.6; margin-top:24px;">Or review this and all pending listings at ${SITE_BASE}/admin-e75a6e8cd0cf8f34bc57cf65.html</p>
    </div>
  `;

  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: 'Aerva <hello@aerva.in>', // requires aerva.in verified in Resend — see below
      to: ADMIN_EMAIL,
      subject: `${changeNote ? 'Listing changed' : 'New listing'}: ${listing.property_name}`,
      html
    })
  });
}

// "What's special", the host's recommendations and suggested experiences
// (_listing-special.js), for the admin's review email.
function specialEmailHtml(listing) {
  const lines = special.describeChange({}, {
    special_highlights: Array.isArray(listing.special_highlights) ? listing.special_highlights : [],
    special_story: listing.special_story || null,
    host_recommendations: Array.isArray(listing.host_recommendations) ? listing.host_recommendations : [],
    suggested_experience_ids: Array.isArray(listing.suggested_experience_ids) ? listing.suggested_experience_ids : []
  }, escHtml);
  return lines.length ? `<p style="font-size:13px;">${lines.join('</p><p style="font-size:13px;">')}</p>` : '';
}

module.exports = async (req, res) => {
  // Typed text can never become markup — see _plain-text.js.
  sanitizeBody(req);

  const allowedOrigin = 'https://aerva.in';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // Single login: a listing must be tied to a logged-in guest account —
  // there's no separate host login anymore. This is what makes "your
  // listings" on the profile/dashboard meaningful.
  const authHeader = req.headers['authorization'] || '';
  const sessionToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const sessionPayload = sessionToken ? verifyToken(sessionToken) : null;
  if (!sessionPayload || sessionPayload.action !== 'guest-session') {
    return res.status(401).json({ error: 'Please log in to list a property.' });
  }
  // Logged out everywhere, or the account deleted (fails closed).
  if (await isSessionRevoked(sql, sessionPayload)) return res.status(401).json({ error: 'Please log in again.' });
  const guestId = sessionPayload.listingId; // generically-named token field — see host-auth.js note

  // POST { sortPhotos: { photos: [{ id, data }] } } — small copies of the
  // host's photos, sorted into the form's sections (_photo-sort.js).
  // Nothing is saved; the form places them and the host can move them.
  // POST { describeHome: { name, type, city, area, bedrooms, guests,
  // amenities, services, pets, checkIn, checkOut, notes } } — Arya's first
  // draft of the description (_describe-home.js). Nothing is saved.
  if (req.body && req.body.describeHome && typeof req.body.describeHome === 'object') {
    try { return res.status(200).json(await require('./_describe-home').describeHome(sql, logAudit, guestId, req.body.describeHome)); }
    catch (err) {
      if (!err.isUserFacing) console.error('describeHome failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Arya cannot write a draft right now. Please write a few lines yourself.' });
    }
  }
  if (req.body && req.body.sortPhotos) {
    try { return res.status(200).json(await require('./_photo-sort').sortPhotos(sql, logAudit, guestId, req.body.sortPhotos)); }
    catch (err) {
      if (!err.isUserFacing) console.error('sortPhotos failed:', err);
      return res.status(err.isUserFacing ? err.status : 500).json({ error: err.isUserFacing ? err.message : 'Sorting is not available right now. Add the photos to each section yourself.', reason: err.reason || (err.isUserFacing ? undefined : 'server_error') });
    }
  }

  try {
    const {
      listingId, isDraft, listingType,
      propertyName, city, area, propertyType, bedrooms, maxGuests, nightlyRate,
      description: descriptionIn, amenities, services, hostName: hostNameSent, hostPhone: hostPhoneSent,
      discountType, discountValue, discountMinNights, discountDescription,
      exteriorPhotoUrls, interiorPhotoUrls, roomPhotos, photoHashes, coverPhotoUrl,
      petFriendly, maxPetsAllowed, allowedPetTypes, petFee,
      securityDeposit, checkInTime, checkOutTime, includedGuests, extraGuestFee,
      hostingListingId, experienceCategory, experiencePriceUnit, experienceDurationHours, experienceDurationDays, experienceType,
      latitude, longitude, formattedAddress, pincode,
      experienceArrangesTravel, experienceTravelDetails,
      experienceMeetingPointType, experienceMeetingPointDetails,
      experienceStartTime, experienceRefundPolicy,
      experienceAvailableFrom, experienceAvailableUntil,
      experienceMeetingPointLat, experienceMeetingPointLng, experienceMeetingPointAddress,
      experienceInstructions, experienceSpecialInstructions
    } = req.body;
    // The description is public: phone numbers, emails, social handles and
    // links come out, as in messages and "What's special" (_redact.js) —
    // drafts and edits too. Left exactly as typed when there is nothing to remove.
    // Without the messages' "10+ digits anywhere" rule (spread: false): a
    // description's own figures (bedrooms, sq ft, km, minutes) would all go;
    // any 7+ digit number still does, and Aerva reviews every listing.
    let description = descriptionIn, descriptionRedacted = false;
    if (typeof description === 'string' && description.trim()) {
      const r = redactContactInfo(description, { spread: false });
      if (r.wasRedacted) { description = String(r.displayText).trim(); descriptionRedacted = true; }
    }
    // Defaults to 'stay' for every existing caller — only the new
    // Experience submission path sends 'experience' explicitly.
    const safeListingType = listingType === 'experience' ? 'experience' : 'stay';
    const isExperience = safeListingType === 'experience';
    // Free cancellation price (owner, 10 Nov 2026): switched on, the host
    // must set a fixed ₹ amount per booking (₹100 – ₹1,00,000) — refused
    // otherwise, drafts included, before anything is saved.
    let freeCancelSetting = null;
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'freeCancelOffered')) {
      const fcWanted = !isExperience && propertyType !== 'Resort' && req.body.freeCancelOffered === true;
      freeCancelSetting = parseFreeCancelSetting(fcWanted, req.body.freeCancelFee);
      if (freeCancelSetting.error) return res.status(400).json({ error: freeCancelSetting.error, reason: freeCancelSetting.reason, field: 'freeCancelFee' });
    }

    // The guest's own account info is never trusted from the request body
    // — always looked up fresh from their session, same reasoning as the
    // old host-email lookup this replaces.
    const guestRows = await sql`SELECT id, email, name, phone, host_id, to_jsonb(guests)->>'first_name' AS first_name, to_jsonb(guests)->>'last_name' AS last_name
                                FROM guests WHERE id = ${guestId}`;
    const guest = guestRows[0];
    if (!guest) {
      return res.status(401).json({ error: 'Your account could not be found. Please log in again.' });
    }
    // The host's contact details come from their PROFILE (owner, 10 Nov
    // 2026): the form no longer asks for them. Name: first and last name, or
    // the account's full name; phone: the account's; email: the account's
    // (below). Anything a cached old page still sends never overrides the
    // account; only where the account has none is it used for that request,
    // so an old page does not break. A draft may be saved without them;
    // submitting for review needs both (needs: ['name'] / ['phone'] — the
    // page opens "Complete your profile").
    const accountName = [guest.first_name, guest.last_name].map(x => String(x || '').trim()).filter(Boolean).join(' ') || String(guest.name || '').trim();
    const accountPhone = String(guest.phone || '').trim();
    const hostName = accountName || String(typeof hostNameSent === 'string' ? hostNameSent : '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const hostPhone = accountPhone || String(typeof hostPhoneSent === 'string' ? hostPhoneSent : '').trim().slice(0, 40);
    if (!isDraft && (!hostName || !hostPhone)) {
      const needs = [!hostName ? 'name' : null, !hostPhone ? 'phone' : null].filter(Boolean);
      return res.status(400).json({ needs, error: needs.length === 2 ? 'Please add your name and mobile number to your profile first: guests and Aerva reach you on these details.'
        : needs[0] === 'phone' ? 'Please add your mobile number to your profile first: guests and Aerva reach you on it.'
        : 'Please add your first and last name to your profile first.' });
    }

    const { hostId, error: hostError } = await getOrCreateHostForGuest(guest);
    if (hostError) {
      return res.status(400).json({ error: hostError });
    }
    const authenticatedHostEmail = guest.email;

    // Host agreement: accepted for EVERY listing submitted for review (not
    // to save a draft), in its current wording. Recorded once the listing is
    // saved — on the listing and the host, with a copy emailed to the host
    // (_host-agreement.js).
    let acceptAgreement = false;
    if (!isDraft) {
      let already = false;
      if (listingId) {
        try {
          const l = await sql`SELECT host_agreement_version FROM listings WHERE id = ${listingId} AND host_id = ${hostId}`;
          already = !!(l[0] && l[0].host_agreement_version === HOST_AGREEMENT_VERSION);
        } catch (err) { /* database update not applied yet */ }
      }
      if (!already) {
        if (req.body.hostAgreementVersion !== HOST_AGREEMENT_VERSION) {
          return res.status(400).json({ error: 'Please read and accept the Aerva Host Agreement to submit your listing.', agreementVersion: HOST_AGREEMENT_VERSION });
        }
        acceptAgreement = true;
      }
    }

    // Resuming an existing draft to either update it or finally submit it —
    // verify it's really this host's own draft before touching it.
    let existingDraft = null;
    if (listingId) {
      const rows = await sql`SELECT id, host_id, status, listing_type, property_name, exterior_photo_urls, interior_photo_urls, cover_photo_url,
                                    nightly_rate, experience_price_unit, discount_type, discount_value, discount_min_nights, discount_description
                             FROM listings WHERE id = ${listingId}`;
      existingDraft = rows[0];
      if (!existingDraft || existingDraft.host_id !== hostId) {
        return res.status(403).json({ error: 'You do not have permission to edit this listing.' });
      }
      // Drafts can be edited freely. A rejected listing can also be
      // edited and resubmitted — see the newStatus/UPDATE logic below,
      // which clears rejection_reason and puts it back into the normal
      // 'pending' review queue, same as any other submission. Nothing
      // else (approved, pending, blocked, removed) goes through this
      // self-service path for a STAY listing — those go through the
      // review team or admin moderation instead, via a separate
      // dedicated endpoint (update-listing-pricing.js) built specifically
      // for editing an already-approved stay without re-review.
      //
      // Experiences are the deliberate exception: unlike stays, there's
      // no separate "edit an approved experience" endpoint — building one
      // would mean a 13th serverless function, over Vercel's Hobby-plan
      // cap (see the 12-function constraint noted throughout this
      // codebase). So an experience's OWNER can edit it here regardless
      // of its current status, approved included — see newStatus below
      // for how an approved experience's status is deliberately left
      // untouched by this (edits go live immediately, same "no
      // re-review needed for an edit" spirit stays get from their own
      // separate endpoint).
      const isExistingExperience = existingDraft.listing_type === 'experience';
      if (!isExistingExperience && existingDraft.status !== 'draft' && existingDraft.status !== 'rejected') {
        return res.status(400).json({ error: 'Only drafts and rejected listings can be edited this way — approved or pending listings go through the review team.' });
      }
    }

    // Extra guests (owner, 11 Nov 2026): how many guests the nightly rate
    // covers, and the fee per extra guest per night. Empty = the default
    // (2 guests, ₹1,500). Stays only; a Resort's rooms keep the default.
    let extraGuestSetting = null;
    if (listingType !== 'experience' && propertyType !== 'Resort' && (includedGuests !== undefined || extraGuestFee !== undefined)) {
      extraGuestSetting = require('./_pricing').parseExtraGuestSetting(includedGuests, extraGuestFee, maxGuests);
      if (extraGuestSetting.error) return res.status(400).json({ error: extraGuestSetting.error, field: extraGuestSetting.field });
    }

    // A Resort: the same two numbers on each room (owner, 11 Nov 2026).
    if (listingType !== 'experience' && propertyType === 'Resort' && Array.isArray(roomPhotos)) {
      for (const r of roomPhotos) {
        if (!r || !r.isBedroom || (r.includedGuests === undefined && r.extraGuestFee === undefined)) continue;
        const t = require('./_pricing').parseExtraGuestSetting(r.includedGuests, r.extraGuestFee, r.maxOccupancy);
        if (t.error) return res.status(400).json({ error: `${typeof r.roomName === 'string' && r.roomName.trim() ? r.roomName.trim() : 'A room'}: ${t.error.replace('the maximum guests', 'the room’s max guests')}`, field: t.field });
      }
    }

    // Check-in / check-out times from the form: 24-hour HH:MM. A page that
    // sends them (the current form) must set both to submit for review; a
    // draft may leave them empty. An older cached page does not send them.
    const hhmm = (v) => { const m = String(v == null ? '' : v).trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/); return m ? m[1].padStart(2, '0') + ':' + m[2] : null; };
    const checkTimes = { sent: Object.prototype.hasOwnProperty.call(req.body || {}, 'checkInTime') || Object.prototype.hasOwnProperty.call(req.body || {}, 'checkOutTime'),
      inTime: hhmm(checkInTime), outTime: hhmm(checkOutTime) };
    if (checkTimes.sent && listingType !== 'experience') {
      if (String(checkInTime || '').trim() && !checkTimes.inTime) return res.status(400).json({ error: 'Please enter the check-in time as a time of day.', field: 'checkInTime' });
      if (String(checkOutTime || '').trim() && !checkTimes.outTime) return res.status(400).json({ error: 'Please enter the check-out time as a time of day.', field: 'checkOutTime' });
      if (!isDraft && (!checkTimes.inTime || !checkTimes.outTime)) return res.status(400).json({ error: `Please set the ${!checkTimes.inTime ? 'check-in' : 'check-out'} time.`, field: !checkTimes.inTime ? 'checkInTime' : 'checkOutTime' });
    }

    // A draft only needs a name to be worth saving — everything else can
    // come later. A real submission still needs the full set, though what
    // counts as "full" differs between a stay and an experience.
    if (!propertyName) {
      return res.status(400).json({ error: isExperience ? 'Please give your experience a name before saving.' : 'Please give your property a name before saving.' });
    }

    // ---- What's special / Recommended by your host / suggested experiences ----
    // Optional, drafts included (_listing-special.js): limits checked, text
    // tidied and cleared of contact details. Saved after the listing itself,
    // in its own step, so a database without the columns never fails this.
    const specialIn = await special.cleanSpecial(req.body, sql, { selfId: existingDraft ? existingDraft.id : null });
    if (specialIn.error) return res.status(400).json({ error: specialIn.error, field: 'special' });
    const specialBefore = existingDraft && existingDraft.status === 'approved' ? await special.readSpecial(sql, existingDraft.id) : null;

    // ---- Duplicate-listing detection ----
    // Only checked when actually creating a NEW listing (not editing an
    // existing draft) — resubmitting the same draft goes through the
    // UPDATE path below, which isn't creating a second, duplicate row.
    // All four signals have to match before anything is blocked: same
    // host, same name, same bedroom config, AND at least one identical
    // photo (by actual file content, not URL — see the note on
    // photo_hashes in the migration for why URLs alone can't catch
    // this). Requiring all four avoids falsely blocking two genuinely
    // different listings that just happen to share a property name.
    if (!existingDraft && !isExperience) {
      const safePhotoHashes = Array.isArray(photoHashes) ? photoHashes.filter(h => typeof h === 'string' && h) : [];
      if (safePhotoHashes.length > 0) {
        const dupeRows = await sql`
          SELECT id, property_name, status FROM listings
          WHERE host_id = ${hostId}
            AND listing_type = 'stay'
            AND lower(trim(property_name)) = lower(trim(${propertyName}))
            AND bedrooms = ${bedrooms || null}
            AND photo_hashes && ${safePhotoHashes}
          LIMIT 1
        `;
        const dupe = dupeRows[0];
        if (dupe) {
          console.warn(`submit-listing rejected: likely duplicate of listing #${dupe.id} (${dupe.status})`);
          return res.status(409).json({
            error: `This looks like a duplicate of your existing listing "${dupe.property_name}" (${dupe.status}) — same name, same configuration, and at least one identical photo. If this is meant to be a different listing (e.g. a different room configuration of the same property), please use a distinct name and at least one different photo. If you meant to edit the existing listing instead, use "Manage listing" from your dashboard.`
          });
        }
      }
    }

    // An experience always has to point at one of this host's own stay
    // listings — that's the "hosting property" a guest sees when booking
    // it. Checked here (not just trusted from the request) regardless of
    // draft/real, since a bad reference shouldn't even save as a draft.
    let hostingListing = null;
    if (isExperience && hostingListingId) {
      const hostingRows = await sql`SELECT id, host_id, property_name, city, latitude, longitude, formatted_address, pincode FROM listings WHERE id = ${hostingListingId} AND listing_type = 'stay'`;
      hostingListing = hostingRows[0];
      if (!hostingListing || hostingListing.host_id !== hostId) {
        return res.status(400).json({ error: 'That hosting property could not be found among your own listings.' });
      }
    }

    if (!isDraft) {
      if (isExperience) {
        if (!description || !hostName || !hostPhone) {
          console.warn('submit-listing rejected: missing required experience text fields');
          return res.status(400).json({ error: 'Please fill in all the required fields.' });
        }
        if (experienceType !== 'with_stay' && experienceType !== 'without_stay') {
          return res.status(400).json({ error: 'Please choose whether this experience includes a stay.' });
        }
        // A hosting property is only required when the experience
        // actually bundles a stay — that's where the stay itself comes
        // from. A without-stay experience needs no property at all, so
        // a host can list one before ever listing a property.
        if (experienceType === 'with_stay' && !hostingListing) {
          return res.status(400).json({ error: 'Please choose which of your properties hosts the included stay.' });
        }
        // A with-stay experience gets its location from the hosting
        // property automatically — but a without-stay one has no
        // property to borrow a location from, so it needs its own full
        // address, same requirement a new stay listing has: location,
        // city, area, and PIN/postal code are all mandatory, not just
        // lat/lng.
        if (experienceType === 'without_stay') {
          if (!latitude || !longitude) {
            return res.status(400).json({ error: 'Please select this experience\'s location from the address suggestions.' });
          }
          if (!city || !String(city).trim()) {
            return res.status(400).json({ error: 'Please enter the city for this experience.' });
          }
          if (!area || !String(area).trim()) {
            return res.status(400).json({ error: 'Please enter the area for this experience.' });
          }
          if (!pincode || !String(pincode).trim()) {
            return res.status(400).json({ error: 'Please enter the PIN/postal code for this experience.' });
          }
          if (!/^\d{6}$/.test(String(pincode).trim())) {
            return res.status(400).json({ error: 'Please enter the 6-digit PIN code (the postal code) for this experience.' });
          }
          if (hasNonLatinScript(city) || hasNonLatinScript(area)) {
            return res.status(400).json({ error: 'Please enter the city and area in English (Latin script) — e.g. "Pune", not a local-script spelling.' });
          }
        }
        if (!experienceCategory || !String(experienceCategory).trim()) {
          return res.status(400).json({ error: 'Please choose a category for this experience.' });
        }
        if (experiencePriceUnit !== 'per_person' && experiencePriceUnit !== 'flat') {
          return res.status(400).json({ error: 'Please choose how this experience is priced.' });
        }
        if (!nightlyRate || Number(nightlyRate) <= 0) {
          return res.status(400).json({ error: 'Please set a price for this experience.' });
        }
        if (Number(nightlyRate) > 1000000) {
          return res.status(400).json({ error: 'The price can be at most ₹10,00,000.' });
        }
        // Logistics — all host-defined, all mandatory. A guest booking
        // sight-unseen needs to know whether they'll be picked up, where
        // to actually go, when to be there, and what happens if they
        // aren't — none of this is optional information for a real
        // booking, even though none of it is enforced by Aerva itself.
        if (typeof experienceArrangesTravel !== 'boolean') {
          return res.status(400).json({ error: 'Please say whether you arrange travel/transport for guests.' });
        }
        if (experienceArrangesTravel && (!experienceTravelDetails || !String(experienceTravelDetails).trim())) {
          return res.status(400).json({ error: 'Please describe the travel/transport arrangement.' });
        }
        if (experienceMeetingPointType !== 'hotel' && experienceMeetingPointType !== 'common_point') {
          return res.status(400).json({ error: 'Please choose a meeting point option.' });
        }
        if (experienceMeetingPointType === 'common_point' && (!experienceMeetingPointDetails || !String(experienceMeetingPointDetails).trim())) {
          return res.status(400).json({ error: 'Please describe the meeting point.' });
        }
        // A common meeting point needs an actual pinned location a guest
        // can navigate to, not just a text description — "at the
        // property/hotel" already has an implicit location (the property
        // itself), which is why this only applies to the 'common_point' case.
        if (experienceMeetingPointType === 'common_point' && (!experienceMeetingPointLat || !experienceMeetingPointLng)) {
          return res.status(400).json({ error: 'Please select the meeting point location from the address suggestions.' });
        }
        if (!experienceStartTime || !String(experienceStartTime).trim()) {
          return res.status(400).json({ error: 'Please set a start time for this experience.' });
        }
        if (!experienceRefundPolicy || !String(experienceRefundPolicy).trim()) {
          return res.status(400).json({ error: 'Please describe your refund policy if a guest doesn\'t reach the meeting point.' });
        }
        if (!experienceInstructions || !String(experienceInstructions).trim()) {
          return res.status(400).json({ error: 'Please add instructions for this experience.' });
        }
        if (experienceAvailableFrom && experienceAvailableUntil && experienceAvailableUntil < experienceAvailableFrom) {
          return res.status(400).json({ error: 'The "available until" date must be after the "available from" date.' });
        }
        if (!Array.isArray(exteriorPhotoUrls) || exteriorPhotoUrls.length === 0) {
          console.warn('submit-listing rejected: no experience photos');
          return res.status(400).json({ error: 'Please add at least one photo of your home.' });
        }
      } else {
        if (!city || !description || !hostName || !hostPhone) {
          console.warn('submit-listing rejected: missing required text fields');
          return res.status(400).json({ error: 'Please fill in all the required fields.' });
        }
        // A real description, not a placeholder (owner, 16 Dec 2026: "Keep the description mandatory").
        if (String(description).replace(/\s+/g, ' ').trim().length < 30) {
          return res.status(400).json({ error: 'Please describe the property in at least one full sentence (30 characters or more).' });
        }
        // A Resort's real capacity lives in its rooms (see listing_rooms
        // and manage-listing.html's Rooms tab) — max_guests on the
        // listing itself isn't meaningful there, and rooms aren't even
        // created until after this initial submission is approved, so
        // requiring it here would make it impossible to submit a Resort
        // at all. Every other property type needs a real, positive
        // number — this used to be silently optional (stored as NULL if
        // left blank), which meant a listing could go live with no
        // stated capacity at all, undermining exactly the kind of
        // guest-count search filtering get-listings.js relies on.
        if (propertyType !== 'Resort') {
          // "12+" is the form's top option — a valid answer, not an error.
          if (!normalizeMaxGuests(maxGuests)) {
            return res.status(400).json({ error: 'Please select the maximum number of guests this property can accommodate.' });
          }
        }
        if (!area || !String(area).trim()) {
          return res.status(400).json({ error: 'Please enter the area.' });
        }
        if (!pincode || !String(pincode).trim()) {
          return res.status(400).json({ error: 'Please enter the PIN/postal code.' });
        }
        if (!/^\d{6}$/.test(String(pincode).trim())) {
          return res.status(400).json({ error: 'Please enter the 6-digit PIN code (the postal code).' });
        }
        if (!latitude || !longitude) {
          return res.status(400).json({ error: 'Please select your property\'s location from the address suggestions.' });
        }
        if (hasNonLatinScript(city) || (area && hasNonLatinScript(area))) {
          console.warn('submit-listing rejected: city/area not in Latin script');
          return res.status(400).json({ error: 'Please enter the city and area in English (Latin script) — e.g. "Pune", not a local-script spelling.' });
        }
        // Exterior photos are optional (owner, 17 Dec 2026). Every bedroom
        // and required space below still needs a photo, so a home is never
        // sent without photos.
        // Named, per-space validation — replacing the old flat "at least
        // N interior photos total" count. A villa/home has one shared
        // Kitchen/Washroom/Living Room worth documenting once; a Resort
        // has NO shared common spaces to document here at all — its one
        // common space is the exterior, already covered above. Bedroom/
        // Room photos must match the declared count exactly either way —
        // a bedroom just needs at least one photo in its gallery, no
        // specific washroom/balcony label required within it. This is
        // the authoritative check — index.html enforces the same rule
        // client-side, but that's convenience, not the real guarantee.
        const declaredRooms = Math.max(1, Number(bedrooms) || 0);
        const safeRoomPhotosForValidation = Array.isArray(roomPhotos)
          ? roomPhotos.filter(r => {
              if (!r || typeof r.roomName !== 'string' || !r.roomName.trim()) return false;
              // Every space may carry a gallery ("urls"); an older form
              // sends a shared space's single photo as "url".
              if (Array.isArray(r.urls)) return r.urls.some(isAervaBlobUrl);
              return !r.isBedroom && isAervaBlobUrl(r.url);
            })
          : [];
        // Kinds of stay that often have no kitchen or living room of their own
        // (owner, 8 Dec 2026): only the washroom is required (aerva.js WASHROOM_ONLY_TYPES).
        const WASHROOM_ONLY_TYPES = ['Private Room in a Home', 'Homestay', 'Guest House', 'Treehouse', 'Glamping / Tent', 'Houseboat', 'Camp / Eco Stay', 'Boutique Hotel (one unit)'];
        const MANDATORY_FIXED_SPACES = propertyType === 'Resort' ? [] : WASHROOM_ONLY_TYPES.includes(propertyType) ? ['Washroom'] : ['Kitchen', 'Washroom', 'Living Room'];
        const providedSpaceNames = safeRoomPhotosForValidation.filter(r => !r.isBedroom).map(r => r.roomName);
        const missingFixedSpaces = MANDATORY_FIXED_SPACES.filter(name => !providedSpaceNames.includes(name));
        const bedroomPhotoCount = safeRoomPhotosForValidation.filter(r => r.isBedroom).length;
        if (missingFixedSpaces.length || bedroomPhotoCount < declaredRooms) {
          const missingParts = [...missingFixedSpaces];
          if (bedroomPhotoCount < declaredRooms) missingParts.push(`${declaredRooms - bedroomPhotoCount} more ${propertyType === 'Resort' ? 'room' : 'bedroom'} photo(s)`);
          console.warn(`submit-listing rejected: missing room photos — ${missingParts.join(', ')}`);
          return res.status(400).json({ error: `Please add a photo for: ${missingParts.join(', ')}.` });
        }
        // For a Resort, each room is also a real, independently priced
        // room from the start — checked here authoritatively (index.html
        // enforces the same rule client-side, but that's convenience,
        // not the guarantee).
        if (propertyType === 'Resort') {
          const incompleteRooms = safeRoomPhotosForValidation.filter(r =>
            r.isBedroom && (!(Number(r.maxOccupancy) > 0) || !(Number(r.price) > 0))
          );
          if (incompleteRooms.length) {
            console.warn(`submit-listing rejected: ${incompleteRooms.length} room(s) missing price/occupancy`);
            return res.status(400).json({
              error: `Please set a max guests and price for: ${incompleteRooms.map(r => r.roomName).join(', ')}.`
            });
          }
        }
        if (petFriendly !== true && petFriendly !== false) {
          console.warn('submit-listing rejected: pet policy not specified');
          return res.status(400).json({ error: 'Please tell us whether pets are allowed at this property.' });
        }
      }
    }

    // A Resort's listing-level rate isn't something the host types
    // anymore — it's computed as the lowest room price submitted, since
    // that's the genuine "from ₹X/night" a guest would actually see,
    // rather than a separate, redundant number that could drift out of
    // sync with the real room prices. Every other property type still
    // uses whatever the host entered directly.
    let rate;
    if (propertyType === 'Resort') {
      const bedroomPrices = Array.isArray(roomPhotos)
        ? roomPhotos.filter(r => r && r.isBedroom && Number(r.price) > 0).map(r => Number(r.price))
        : [];
      rate = bedroomPrices.length ? Math.min(...bedroomPrices) : null;
    } else {
      rate = nightlyRate ? Number(nightlyRate) : null;
    }
    if (rate != null && (!Number.isFinite(rate) || rate > 1000000)) {
      return res.status(400).json({ error: 'The nightly rate can be at most ₹10,00,000.' });
    }
    // Only accept strings that look like real Blob URLs — defensive against
    // a tampered request trying to inject arbitrary content here. Capped
    // at 20 per category, matching MAX_LISTING_PHOTOS in aerva.html — this
    // is the real, enforced limit; the frontend cap is just UX, so this
    // one has to match it or extra photos would silently vanish on save.
    // Aerva's own Blob store only (_listing-rules.js): any other address,
    // "javascript:" above all, is dropped.
    function sanitizePhotoUrls(urls){
      return aervaBlobUrlsOnly(urls, 20) || [];
    }
    const safeExteriorUrls = sanitizePhotoUrls(exteriorPhotoUrls);
    const safeInteriorUrls = sanitizePhotoUrls(interiorPhotoUrls);
    // A sensible default cover photo, set only on a brand-new submission
    // (the UPDATE path below never touches this column) — interior-first,
    // matching the site's own display convention elsewhere. Previously
    // this was left NULL until a host manually chose one later in
    // "Manage listing," which meant most listings had no cover
    // photo at all for a long stretch after going live — breaking
    // anything that specifically wanted cover photos only (e.g. the
    // homepage hero slideshow). A host can still explicitly choose one
    // (the List Experience form's photo grid now has a clickable cover
    // star, same as the property form) — that choice wins whenever it's
    // actually one of the photos being saved; only falls back to this
    // auto-default when no explicit choice was made at all.
    // With no exterior or shared-space photo, the first room photo is the cover.
    const firstRoomUrl = (Array.isArray(roomPhotos) ? roomPhotos : []).map(r => r && (Array.isArray(r.urls) ? r.urls.find(isAervaBlobUrl) : (isAervaBlobUrl(r.url) ? r.url : null))).find(Boolean) || null;
    const defaultCoverPhotoUrl = safeInteriorUrls[0] || safeExteriorUrls[0] || firstRoomUrl || null;
    const allSubmittedPhotoUrls = [...safeExteriorUrls, ...safeInteriorUrls, ...(firstRoomUrl ? [firstRoomUrl] : [])];
    const safeCoverPhotoUrl = (coverPhotoUrl && allSubmittedPhotoUrls.includes(coverPhotoUrl))
      ? coverPhotoUrl
      : defaultCoverPhotoUrl;
    // Editing an already-approved experience (the only status besides
    // draft/rejected that reaches this point — see the permission check
    // above) shouldn't demote it back to pending and off the live site
    // for routine edits; only a real new submission, or resubmitting a
    // draft/rejected one, should go through review as 'pending'.
    const newStatus = isDraft
      ? 'draft'
      : (existingDraft && existingDraft.status === 'approved' ? 'approved' : 'pending');

    // Pet policy — deliberately kept separate from the free amenities
    // list. Only "Dog" and "Cat" are ever accepted regardless of what the
    // request sends, and the detail fields (count, types, fee) are only
    // stored at all when the property is actually marked pet-friendly —
    // a "No" answer clears any stray values rather than storing them.
    const ALLOWED_PET_TYPES = ['Dog', 'Cat', 'Bird', 'Rabbit', 'Fish', 'Hamster', 'Turtle', 'Other'];
    const safePetFriendly = petFriendly === true ? true : (petFriendly === false ? false : null);
    const safePetTypes = safePetFriendly === true && Array.isArray(allowedPetTypes)
      ? allowedPetTypes.filter(t => ALLOWED_PET_TYPES.includes(t))
      : [];
    const safeMaxPets = safePetFriendly === true && maxPetsAllowed ? Number(maxPetsAllowed) : null;
    const safePetFee = safePetFriendly === true && petFee ? Number(petFee) : null;
    // (A negative pet fee would lower the guest's total per pet.)
    if (safeMaxPets != null && !(Number.isInteger(safeMaxPets) && safeMaxPets >= 1 && safeMaxPets <= 10)) return res.status(400).json({ error: 'Maximum pets must be a whole number from 1 to 10.' });
    if (safePetFee != null && !(Number.isFinite(safePetFee) && safePetFee >= 0)) return res.status(400).json({ error: 'The pet fee cannot be negative.' });

    // Security deposit — entirely optional, like the pet fee. A host who
    // doesn't want one just leaves it blank; guests only ever see and pay
    // it when a listing actually has one set.
    const safeSecurityDeposit = securityDeposit && Number(securityDeposit) > 0 ? Number(securityDeposit) : null;

    // Experience-specific fields — only ever kept for listing_type =
    // 'experience' rows. A 'stay' submission stores none of these, even
    // if a tampered request included them.
    const safeHostingListingId = isExperience && hostingListing ? hostingListing.id : null;
    const safeExperienceCategory = isExperience && experienceCategory ? String(experienceCategory).trim().slice(0, 60) : null;
    const safeExperiencePriceUnit = isExperience && (experiencePriceUnit === 'per_person' || experiencePriceUnit === 'flat') ? experiencePriceUnit : null;
    const safeExperienceDuration = isExperience && experienceDurationHours ? Number(experienceDurationHours) : null;
    // Defaults to 1 (single-day) whenever not explicitly set — every
    // existing experience predating this field behaves exactly as before.
    const safeExperienceDurationDays = isExperience && experienceDurationDays && Number(experienceDurationDays) >= 1
      ? Math.round(Number(experienceDurationDays))
      : (isExperience ? 1 : null);
    const safeExperienceType = isExperience && (experienceType === 'with_stay' || experienceType === 'without_stay') ? experienceType : null;
    // An experience has no separate address of its own — it's hosted
    // "at" a property. When there IS a hosting listing, its city carries
    // over (so search/filtering still works for the experience the same
    // way it does for stays); a without-stay experience with no hosting
    // property genuinely has no city, which is fine now that the column
    // allows null (see schema.sql).
    // One clean name per place (_city-names.js): "Pune Division" → "Pune".
    const safeCity = isExperience ? (hostingListing ? hostingListing.city : (cleanCity(city, latitude, longitude) || null)) : (cleanCity(city, latitude, longitude) || null);
    // Same idea for the actual map location — a with-stay experience
    // borrows the hosting property's coordinates (required there
    // already, see validation above); a without-stay one submits its
    // own, required by the same validation, so this never ends up empty
    // for a real (non-draft) without-stay experience.
    const isValidLat = (v) => v != null && !isNaN(Number(v)) && Math.abs(Number(v)) <= 90;
    const isValidLng = (v) => v != null && !isNaN(Number(v)) && Math.abs(Number(v)) <= 180;
    let safeLatitude = null, safeLongitude = null, safeFormattedAddress = null;
    if (isExperience) {
      if (hostingListing) {
        safeLatitude = hostingListing.latitude;
        safeLongitude = hostingListing.longitude;
        safeFormattedAddress = hostingListing.formatted_address;
      } else if (isValidLat(latitude) && isValidLng(longitude)) {
        safeLatitude = Number(latitude);
        safeLongitude = Number(longitude);
        safeFormattedAddress = formattedAddress || null;
      }
    } else if (isValidLat(latitude) && isValidLng(longitude)) {
      safeLatitude = Number(latitude);
      safeLongitude = Number(longitude);
      safeFormattedAddress = formattedAddress || null;
    }
    // Pincode follows the exact same borrow-from-hosting-property logic
    // as city — a with-stay experience has no PIN code field of its own
    // to fill in, so it inherits the hosting property's.
    const safePincode = isExperience
      ? (hostingListing ? hostingListing.pincode : (pincode ? String(pincode).trim().slice(0, 20) : null))
      : (pincode ? String(pincode).trim().slice(0, 20) : null);

    // ---- One property name per pincode ----
    // Checked here, before anything is written, so a clash is refused
    // rather than left for an admin to notice at approval. Stays only;
    // see _listing-rules.js. A draft being resubmitted is excluded from
    // the search, so its own name never blocks it.
    if (!isExperience) {
      const clash = await findNameClashInPincode(sql, {
        propertyName, pincode: safePincode, propertyType,
        excludeListingId: existingDraft ? existingDraft.id : null
      });
      if (clash) {
        return res.status(409).json({ error: nameClashMessage(propertyName, safePincode) });
      }
    }

    // ---- Homes outside Maharashtra need a GSTIN for their state ----
    // Owner, 18 Dec 2026: "For now, any homes outside Maharashtra - Make it
    // mandatory to fill GSTIN else, they can't list." Aerva is registered for
    // GST in Maharashtra only; a home in another state is listed only when its
    // host is registered for GST there (the host then supplies the stay), or
    // once Aerva itself is registered in that state (_aerva-gstins.js).
    // Drafts can still be saved.
    if (!isExperience && !isDraft) {
      try {
        const chk = await require('./_aerva-gstins').canBook(sql, { listing_type: 'stay', host_id: hostId, pincode: safePincode, formatted_address: safeFormattedAddress, city: safeCity });
        if (!chk.ok) {
          return res.status(400).json({ error: `Homes in ${chk.state || 'this state'} can be listed only by a host registered for GST there. Please add your GSTIN for ${chk.state || 'that state'} in Payout details → GST registration, then submit again.`, field: 'gstin', reason: 'gstin_required' });
        }
      } catch (err) { console.error('GST state check skipped:', err.message); }
    }

    // ---- Where new stay photos were taken (_photo-location.js) ----
    // Recorded for the admin's review; nothing is refused for location.
    let stayPhotoUrls = [];
    if (!isExperience) {
      const roomUrls = [];
      (Array.isArray(roomPhotos) ? roomPhotos : []).forEach(r => {
        if (!r) return;
        (Array.isArray(r.urls) ? r.urls : [r.url]).forEach(u => { if (isAervaBlobUrl(u)) roomUrls.push(String(u).trim()); });
      });
      stayPhotoUrls = [...safeExteriorUrls, ...safeInteriorUrls, ...roomUrls, ...(safeCoverPhotoUrl ? [safeCoverPhotoUrl] : [])];
      await recordPhotoLocations(sql, {
        listingId: existingDraft ? existingDraft.id : null,
        urls: stayPhotoUrls,
        locations: req.body && req.body.photoLocations
      });
    }

    // Logistics fields — experience-only, same "only ever kept for
    // listing_type = 'experience' rows" rule as the other experience
    // fields above.
    const safeArrangesTravel = isExperience ? (typeof experienceArrangesTravel === 'boolean' ? experienceArrangesTravel : null) : null;
    const safeTravelDetails = isExperience && safeArrangesTravel && experienceTravelDetails ? String(experienceTravelDetails).trim().slice(0, 1000) : null;
    const safeMeetingPointType = isExperience && (experienceMeetingPointType === 'hotel' || experienceMeetingPointType === 'common_point') ? experienceMeetingPointType : null;
    const safeMeetingPointDetails = isExperience && safeMeetingPointType === 'common_point' && experienceMeetingPointDetails ? String(experienceMeetingPointDetails).trim().slice(0, 500) : null;
    const safeStartTime = isExperience && experienceStartTime ? String(experienceStartTime).trim().slice(0, 20) : null;
    const safeRefundPolicy = isExperience && experienceRefundPolicy ? String(experienceRefundPolicy).trim().slice(0, 1000) : null;
    // Only meaningful (and only ever collected) for a 'common_point'
    // meeting point — "at the property/hotel" already has an implicit
    // location, nothing separate to pin.
    const isValidMeetingLat = (v) => v != null && !isNaN(Number(v)) && Math.abs(Number(v)) <= 90;
    const isValidMeetingLng = (v) => v != null && !isNaN(Number(v)) && Math.abs(Number(v)) <= 180;
    const safeMeetingPointLat = isExperience && safeMeetingPointType === 'common_point' && isValidMeetingLat(experienceMeetingPointLat) ? Number(experienceMeetingPointLat) : null;
    const safeMeetingPointLng = isExperience && safeMeetingPointType === 'common_point' && isValidMeetingLng(experienceMeetingPointLng) ? Number(experienceMeetingPointLng) : null;
    const safeMeetingPointAddress = isExperience && safeMeetingPointType === 'common_point' && experienceMeetingPointAddress ? String(experienceMeetingPointAddress).trim().slice(0, 500) : null;
    const safeInstructions = isExperience && experienceInstructions ? String(experienceInstructions).trim().slice(0, 2000) : null;
    const safeSpecialInstructions = isExperience && experienceSpecialInstructions ? String(experienceSpecialInstructions).trim().slice(0, 2000) : null;
    // Optional season/date-range the experience actually runs in — a
    // guest's booking date picker is constrained to this range when set
    // (see index.html), but an experience with neither set is simply
    // bookable any time, same as before this existed.
    const isValidDateStr = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
    const safeAvailableFrom = isExperience && isValidDateStr(experienceAvailableFrom) ? experienceAvailableFrom : null;
    const safeAvailableUntil = isExperience && isValidDateStr(experienceAvailableUntil) ? experienceAvailableUntil : null;

    const safePhotoHashesToStore = Array.isArray(photoHashes) ? photoHashes.filter(h => typeof h === 'string' && h) : [];

    let listing;
    // A live experience edited here: an unusual price or discount change
    // waits for approval (_price-review.js) — the current one stays live.
    const priceNotes = [];
    let liveDiscount = { type: discountType || null, value: discountValue ? Number(discountValue) : null,
                         minNights: discountMinNights ? Number(discountMinNights) : null, description: discountDescription || null };
    if (existingDraft && existingDraft.status === 'approved' && !isDraft) {
      const isExp = existingDraft.listing_type === 'experience';
      const why = propertyType === 'Resort' ? null : priceReview.rateReason({ oldRate: existingDraft.nightly_rate, newRate: rate, isExperience: isExp });
      if (why) {
        const newValue = { rate, isExperience: isExp, unit: isExp ? safeExperiencePriceUnit : null };
        const held = await priceReview.hold(sql, { listingId: existingDraft.id, listingName: existingDraft.property_name, kind: 'rate',
          oldValue: { rate: Number(existingDraft.nightly_rate), isExperience: isExp, unit: isExp ? existingDraft.experience_price_unit : null },
          newValue, reason: why, requestedBy: authenticatedHostEmail, actorType: 'host' });
        if (held) { rate = Number(existingDraft.nightly_rate); priceNotes.push(priceReview.heldMessage('rate', newValue, why)); }
      }
      const discChanged = (liveDiscount.type || null) !== (existingDraft.discount_type || null) || Number(liveDiscount.value || 0) !== Number(existingDraft.discount_value || 0);
      const dWhy = discChanged ? priceReview.discountReason({ type: liveDiscount.type, value: liveDiscount.value, baseRate: rate }) : null;
      if (dWhy) {
        const held = await priceReview.hold(sql, { listingId: existingDraft.id, listingName: existingDraft.property_name, kind: 'discount',
          oldValue: { type: existingDraft.discount_type, value: existingDraft.discount_value, minNights: existingDraft.discount_min_nights, description: existingDraft.discount_description },
          newValue: liveDiscount, reason: dWhy, requestedBy: authenticatedHostEmail, actorType: 'host' });
        if (held) {
          priceNotes.push(priceReview.heldMessage('discount', liveDiscount, dWhy));
          liveDiscount = { type: existingDraft.discount_type, value: existingDraft.discount_value, minNights: existingDraft.discount_min_nights, description: existingDraft.discount_description };
        }
      }
    }

    if (existingDraft) {
      // Resubmitting a rejected listing clears the old rejection_reason —
      // it no longer applies once the host has made changes and put it
      // back up for review. A fresh reason gets set the normal way if
      // it's rejected again.
      const clearRejectionReason = existingDraft.status === 'rejected' && newStatus === 'pending';
      const updated = await sql`
        UPDATE listings SET
          property_name = ${propertyName}, city = ${safeCity}, area = ${area || null}, property_type = ${propertyType || null},
          bedrooms = ${bedrooms || null}, max_guests = ${normalizeMaxGuests(maxGuests)}, nightly_rate = ${rate},
          description = ${description || ''}, amenities = ${JSON.stringify(amenities || [])}, services = ${JSON.stringify(services || [])},
          host_name = ${hostName || ''}, host_phone = ${hostPhone || ''},
          discount_type = ${liveDiscount.type || null}, discount_value = ${liveDiscount.value ? Number(liveDiscount.value) : null},
          discount_min_nights = ${liveDiscount.minNights ? Number(liveDiscount.minNights) : null}, discount_description = ${liveDiscount.description || null},
          exterior_photo_urls = ${JSON.stringify(safeExteriorUrls)}, interior_photo_urls = ${JSON.stringify(safeInteriorUrls)},
          pet_friendly = ${safePetFriendly}, max_pets_allowed = ${safeMaxPets},
          allowed_pet_types = ${JSON.stringify(safePetTypes)}, pet_fee = ${safePetFee},
          security_deposit = ${safeSecurityDeposit},
          listing_type = ${safeListingType}, hosting_listing_id = ${safeHostingListingId},
          experience_category = ${safeExperienceCategory}, experience_price_unit = ${safeExperiencePriceUnit},
          experience_duration_hours = ${safeExperienceDuration}, experience_duration_days = ${safeExperienceDurationDays}, experience_type = ${safeExperienceType},
          latitude = ${safeLatitude}, longitude = ${safeLongitude}, formatted_address = ${safeFormattedAddress},
          timezone = ${timezoneForAddress(safeFormattedAddress)},
          pincode = ${safePincode},
          experience_arranges_travel = ${safeArrangesTravel}, experience_travel_details = ${safeTravelDetails},
          experience_meeting_point_type = ${safeMeetingPointType}, experience_meeting_point_details = ${safeMeetingPointDetails},
          experience_start_time = ${safeStartTime}, experience_refund_policy = ${safeRefundPolicy},
          experience_meeting_point_lat = ${safeMeetingPointLat}, experience_meeting_point_lng = ${safeMeetingPointLng},
          experience_meeting_point_address = ${safeMeetingPointAddress},
          experience_instructions = ${safeInstructions}, experience_special_instructions = ${safeSpecialInstructions},
          experience_available_from = ${safeAvailableFrom}, experience_available_until = ${safeAvailableUntil},
          cover_photo_url = ${safeCoverPhotoUrl},
          photo_hashes = ${safePhotoHashesToStore},
          status = ${newStatus},
          rejection_reason = CASE WHEN ${clearRejectionReason} THEN NULL ELSE rejection_reason END
        WHERE id = ${listingId}
        RETURNING *
      `;
      listing = updated[0];
    } else {
      // One draft per host (owner, 11 Nov 2026): a NEW draft is refused while
      // another draft of a stay exists. The page then asks: replace the
      // existing draft with this one (it saves again with that draft's id, so
      // the same row is overwritten), or discard this one.
      if (isDraft && !listingId && listingType !== 'experience') {
        const other = (await sql`SELECT id, property_name, created_at FROM listings
                                 WHERE host_id = ${hostId} AND status = 'draft' AND COALESCE(listing_type, 'stay') <> 'experience'
                                 ORDER BY created_at DESC, id DESC LIMIT 1`)[0];
        if (other) {
          return res.status(409).json({ reason: 'draft_exists', draft: { id: other.id, name: other.property_name || 'Untitled draft' },
            error: `You already have a draft: “${other.property_name || 'Untitled draft'}”. You can keep one draft at a time — replace it with this one, or discard this one and open the existing draft.` });
        }
      }
      // description, host_name and host_phone are NOT NULL (schema.sql); a
      // draft may leave them blank, so blank is stored as '' rather than NULL.
      const inserted = await sql`
        INSERT INTO listings (
          property_name, city, area, property_type, bedrooms, max_guests, nightly_rate,
          description, amenities, services, host_name, host_email, host_phone, host_id,
          discount_type, discount_value, discount_min_nights, discount_description,
          commission_rate, exterior_photo_urls, interior_photo_urls,
          pet_friendly, max_pets_allowed, allowed_pet_types, pet_fee, security_deposit,
          listing_type, hosting_listing_id, experience_category, experience_price_unit,
          experience_duration_hours, experience_duration_days, experience_type, latitude, longitude, formatted_address, pincode,
          experience_arranges_travel, experience_travel_details, experience_meeting_point_type,
          experience_meeting_point_details, experience_start_time, experience_refund_policy,
          experience_meeting_point_lat, experience_meeting_point_lng, experience_meeting_point_address,
          experience_instructions, experience_special_instructions,
          experience_available_from, experience_available_until,
          cover_photo_url,
          timezone,
          status, photo_hashes
        ) VALUES (
          ${propertyName}, ${safeCity}, ${area || null}, ${propertyType || null}, ${bedrooms || null},
          ${normalizeMaxGuests(maxGuests)}, ${rate},
          ${description || ''}, ${JSON.stringify(amenities || [])}, ${JSON.stringify(services || [])},
          ${hostName || ''}, ${authenticatedHostEmail}, ${hostPhone || ''}, ${hostId},
          ${discountType || null}, ${discountValue ? Number(discountValue) : null},
          ${discountMinNights ? Number(discountMinNights) : null}, ${discountDescription || null},
          ${DEFAULT_COMMISSION_RATE}, ${JSON.stringify(safeExteriorUrls)}, ${JSON.stringify(safeInteriorUrls)},
          ${safePetFriendly}, ${safeMaxPets}, ${JSON.stringify(safePetTypes)}, ${safePetFee}, ${safeSecurityDeposit},
          ${safeListingType}, ${safeHostingListingId}, ${safeExperienceCategory}, ${safeExperiencePriceUnit},
          ${safeExperienceDuration}, ${safeExperienceDurationDays}, ${safeExperienceType}, ${safeLatitude}, ${safeLongitude}, ${safeFormattedAddress}, ${safePincode},
          ${safeArrangesTravel}, ${safeTravelDetails}, ${safeMeetingPointType},
          ${safeMeetingPointDetails}, ${safeStartTime}, ${safeRefundPolicy},
          ${safeMeetingPointLat}, ${safeMeetingPointLng}, ${safeMeetingPointAddress},
          ${safeInstructions}, ${safeSpecialInstructions},
          ${safeAvailableFrom}, ${safeAvailableUntil},
          ${safeCoverPhotoUrl},
          ${timezoneForAddress(safeFormattedAddress)},
          ${newStatus}, ${safePhotoHashesToStore}
        )
        RETURNING *
      `;
      listing = inserted[0];
    }

    const specialSaved = await special.saveSpecial(sql, listing.id, specialIn.values);
    if (specialSaved.saved) Object.assign(listing, specialIn.values);

    // The refund policy when a guest cancels, chosen on the listing form
    // (owner, 12 Nov 2026 — before this it could only be set weeks later in
    // Manage listing, so every new listing was Flexible without being asked).
    // Only 'flexible' or 'firm' (api/_cancellations.js POLICIES); a request
    // that doesn't carry it leaves the listing as it is. Its own statement,
    // so a database without migration_cancellation_policy.sql still saves
    // the listing — everything is then read as Flexible.
    {
      const want = req.body && req.body.cancellationPolicy;
      if (want === 'flexible' || want === 'firm') {
        try {
          await sql`UPDATE listings SET cancellation_policy = ${want} WHERE id = ${listing.id}`;
          listing.cancellation_policy = want;
        } catch (err) {
          if (err.code !== '42703') throw err;
          console.error('cancellation_policy not saved (apply migration_cancellation_policy.sql):', err.message);
        }
      }
    }

    // "Offer free cancellation to guests" (owner, 10 Nov 2026) — the host's
    // own choice for a stay, drafts included, no Aerva review. Off unless
    // ticked; left as it is when the request doesn't carry it at all (an
    // older page). A separate statement so the save above works before
    // 2026-11-10-06-free-cancel-optin.sql has run (then it is simply not
    // saved, and nobody is offered the add-on). Applies to new bookings only.
    let freeCancelChange = null, freeCancelPriceChange = null;
    if (freeCancelSetting) {
      // Not for an experience, nor a Resort (its rooms book without the add-on).
      const want = freeCancelSetting.offered;
      try {
        const before = (await sql`SELECT COALESCE((to_jsonb(l)->>'free_cancel_offered')::boolean, false) AS on, to_jsonb(l)->>'free_cancel_fee' AS fee FROM listings l WHERE id = ${listing.id}`)[0];
        await sql`UPDATE listings SET free_cancel_offered = ${want} WHERE id = ${listing.id}`;
        listing.free_cancel_offered = want;
        if (before && before.on !== want) freeCancelChange = want;
        // Its price (2026-11-10-07-free-cancel-fee.sql). Switched off with no
        // amount sent, the amount is kept for when it is switched back on.
        if (freeCancelSetting.fee != null || want) {
          try {
            await sql`UPDATE listings SET free_cancel_fee = ${freeCancelSetting.fee} WHERE id = ${listing.id}`;
            listing.free_cancel_fee = freeCancelSetting.fee;
            if (before && want && before.fee != null && Number(before.fee) !== freeCancelSetting.fee) freeCancelPriceChange = { from: Number(before.fee), to: freeCancelSetting.fee };
          } catch (err) {
            if (err.code !== '42703') throw err;
            console.error('free_cancel_fee not saved (apply 2026-11-10-07-free-cancel-fee.sql):', err.message);
          }
        }
      } catch (err) {
        if (err.code !== '42703') throw err;
        console.error('free_cancel_offered not saved (apply 2026-11-10-06-free-cancel-optin.sql):', err.message);
      }
    }

    // For non-Resort stays, mirror each named room photo as its own
    // listing_rooms record — NOT independently priced or bookable (the
    // whole property still books as ONE unit, at this listing's own
    // nightly_rate and max_guests). This is what makes "villa with 4
    // rooms" describe its rooms consistently at the data level.
    //
    // Deliberately EXCLUDED for Resort, and not just at initial
    // submission — a Resort's real rooms are independently priced/
    // bookable, defined separately post-approval in manage-listing.html,
    // and if this submission endpoint is ever reached again for an
    // already-approved Resort (an edit, not just a draft/rejected
    // resubmission), blindly deleting and recreating listing_rooms here
    // would destroy a host's real room setup — pricing, occupancy,
    // booking history and all. The Kitchen/Washroom/Living Room/bedroom-
    // count photo requirement above still applies to a Resort submission
    // (describing the overall property's common spaces), but those
    // photos are simply left in interior_photo_urls for a Resort,
    // never written into listing_rooms here.
    if (!isExperience && propertyType !== 'Resort' && !isDraft) {
      // A bedroom entry carries its whole gallery as "urls" (no forced
      // washroom/balcony split); a fixed space (Kitchen, Garden, etc.)
      // still carries just one "url". Normalized to the same shape here
      // — first photo as cover_photo_url, the rest (if any) into
      // photo_urls — so both kinds create a valid listing_rooms record
      // the same way.
      const safeRoomPhotos = Array.isArray(roomPhotos)
        ? roomPhotos
          .map(r => {
            if (!r || typeof r.roomName !== 'string' || !r.roomName.trim()) return null;
            const urls = (Array.isArray(r.urls)
              ? r.urls.filter(isAervaBlobUrl)
              : (!r.isBedroom && isAervaBlobUrl(r.url) ? [r.url] : [])).slice(0, 30);
            if (!urls.length) return null;
            return { roomName: r.roomName.trim().slice(0, 100), urls };
          })
          .filter(Boolean)
        : [];
      // Replaced wholesale on every (re)submission — simplest way to
      // keep these in sync with whatever the current room photo set
      // actually is, rather than diffing against a previous version.
      // Safe to delete freely here for a non-Resort: nothing ever
      // references one of these via orders.room_id, since only a real
      // Resort room booking sets it.
      await sql`DELETE FROM listing_rooms WHERE listing_id = ${listing.id}`;
      for (let i = 0; i < safeRoomPhotos.length; i++) {
        const [coverUrl, ...restUrls] = safeRoomPhotos[i].urls;
        await sql`
          INSERT INTO listing_rooms (listing_id, room_name, cover_photo_url, photo_urls, sort_order, is_active)
          VALUES (${listing.id}, ${safeRoomPhotos[i].roomName}, ${coverUrl}, ${JSON.stringify(restUrls.map(url => ({ url })))}, ${i}, TRUE)
        `;
      }
    } else if (!isExperience && propertyType === 'Resort') {
      // The named room photos aren't written into listing_rooms directly
      // (see the comment above — that risks a Resort's real, already-
      // priced rooms on any future resubmission), but they shouldn't
      // just be thrown away either — a host who already named,
      // photographed, and priced every room at submission shouldn't have
      // to redo that work from scratch after approval. Staged here
      // instead; approve-listing.js consumes this exactly once, the
      // first time this listing is approved, to pre-populate
      // listing_rooms as fully complete, active rooms — first photo as
      // cover_photo_url, the rest of that room's gallery into photo_urls.
      //
      // This now runs for a DRAFT save too, not just a real submission —
      // it used to be skipped entirely for drafts, which meant a host
      // who'd already filled in every room's photos, price, and
      // occupancy and then clicked "Save as Draft" would come back to
      // find every room completely empty again, since nothing about
      // Resort rooms was ever persisted for a draft. index.html restores
      // this same data back into the form when a draft is reopened.
      //
      // Only room (bedroom) entries are staged here — there are no
      // fixed common-area categories for a Resort at all (see the
      // validation above); Kitchen/Washroom/Living Room/Garden only
      // exist for non-Resort types, and never become listing_rooms
      // records regardless (they're still part of interior_photo_urls
      // above, just not this).
      const safeRoomPhotos = Array.isArray(roomPhotos)
        ? roomPhotos.filter(r => r && r.isBedroom && typeof r.roomName === 'string' && r.roomName.trim() && Array.isArray(r.urls) && r.urls.some(isAervaBlobUrl))
          .map(r => ({
            roomName: r.roomName.trim().slice(0, 100),
            urls: r.urls.filter(isAervaBlobUrl),
            maxOccupancy: Number(r.maxOccupancy) > 0 ? Number(r.maxOccupancy) : null,
            price: Number(r.price) > 0 ? Number(r.price) : null,
            // The room's own extra-guest terms (validated above); null = 2 guests, ₹1,500.
            includedGuests: Number.isInteger(Number(r.includedGuests)) && Number(r.includedGuests) >= 1 ? Number(r.includedGuests) : null,
            extraGuestFee: r.extraGuestFee != null && r.extraGuestFee !== '' && Number.isInteger(Number(r.extraGuestFee)) && Number(r.extraGuestFee) >= 0 ? Number(r.extraGuestFee) : null
          }))
        : [];
      await sql`UPDATE listings SET pending_room_photos = ${JSON.stringify(safeRoomPhotos)} WHERE id = ${listing.id}`;
    }

    // Check-in and check-out times, asked on the form (owner, 11 Nov 2026):
    // saved when sent; edited later in Manage listing → Guest Check-In Info.
    if (!isExperience && checkTimes.sent) {
      try {
        await sql`UPDATE listings SET check_in_time = COALESCE(${checkTimes.inTime}, check_in_time), check_out_time = COALESCE(${checkTimes.outTime}, check_out_time) WHERE id = ${listing.id}`;
      } catch (err) { console.error('check-in times not saved:', err.message); }
    }

    if (extraGuestSetting && (extraGuestSetting.included != null || extraGuestSetting.fee != null)) {
      try { await sql`UPDATE listings SET included_guests = COALESCE(${extraGuestSetting.included}, included_guests), extra_guest_fee = COALESCE(${extraGuestSetting.fee}, extra_guest_fee) WHERE id = ${listing.id}`; }
      catch (err) { console.error('extra guest terms not saved (apply 2026-11-11-04-extra-guest-terms.sql):', err.message); }
    }

    // Every room's and space's photos as the form had them (owner, 11 Nov
    // 2026): opening a draft or a rejected listing again puts each one back
    // in its section — only exterior photos used to come back. Only for the
    // form; nothing else reads it. Column: 2026-11-11-03-draft-room-photos.sql
    // (before it has run this is skipped and nothing else changes).
    if (!isExperience) {
      try {
        const formRooms = (Array.isArray(roomPhotos) ? roomPhotos : []).map(r => {
          if (!r || typeof r.roomName !== 'string' || !r.roomName.trim()) return null;
          const urls = (Array.isArray(r.urls) ? r.urls : (r.url ? [r.url] : [])).filter(isAervaBlobUrl).slice(0, 30);
          if (!urls.length) return null;
          const bedIndex = Number.isInteger(r.bedIndex) && r.bedIndex >= 0 && r.bedIndex < 200 ? r.bedIndex : null;
          return { roomName: r.roomName.trim().slice(0, 100), isBedroom: r.isBedroom === true, bedIndex, urls };
        }).filter(Boolean).slice(0, 220);
        await sql`UPDATE listings SET draft_room_photos = ${JSON.stringify(formRooms)}::jsonb WHERE id = ${listing.id}`;
      } catch (err) { if (!/draft_room_photos/.test(String(err && err.message))) console.error('draft room photos not saved:', err.message); }
    }

    // Photos already found to show contact details are taken out now,
    // silently (_photo-guard.js), and left out of the admin email below.
    if (stayPhotoUrls.length) await tagListing(sql, stayPhotoUrls, listing.id);
    const photosRemoved = await photoGuard.sweepListing(sql, listing.id);
    if (photosRemoved.length) {
      const keep = (arr) => (Array.isArray(arr) ? arr : []).filter(e => !photosRemoved.includes(typeof e === 'string' ? e.trim() : (e && e.url)));
      listing.exterior_photo_urls = keep(listing.exterior_photo_urls);
      listing.interior_photo_urls = keep(listing.interior_photo_urls);
      safeExteriorUrls.splice(0, safeExteriorUrls.length, ...keep(safeExteriorUrls));
      safeInteriorUrls.splice(0, safeInteriorUrls.length, ...keep(safeInteriorUrls));
    }

    // Drafts don't need admin review yet, and don't count as a "real" price
    // the way a submitted listing's starting price does.
    if (!isDraft) {
      if (rate) {
        await sql`INSERT INTO price_history (listing_id, nightly_rate) VALUES (${listing.id}, ${rate})`;
      }
      await logAudit(sql, {
        action: 'listing_submitted', success: true, actorType: 'host', actorIdentifier: authenticatedHostEmail,
        targetType: 'listing', targetId: listing.id
      });
      // A live (approved) experience edited here goes live at once. When
      // its photos or name changed, the admin is told exactly that (and it
      // is logged), so it gets looked at — see update-listing-pricing.js
      // for the same rule on stays.
      let changeNote = null;
      if (existingDraft && existingDraft.status === 'approved') {
        const oldPhotos = [...(existingDraft.exterior_photo_urls || []), ...(existingDraft.interior_photo_urls || [])];
        const newPhotos = [...safeExteriorUrls, ...safeInteriorUrls];
        const added = newPhotos.filter(u => !oldPhotos.includes(u));
        const removed = oldPhotos.filter(u => !newPhotos.includes(u)).length;
        const renamed = String(propertyName || '').trim() !== String(existingDraft.property_name || '').trim();
        const coverChanged = (safeCoverPhotoUrl || null) !== (existingDraft.cover_photo_url || null);
        const bits = [];
        if (renamed) bits.push(`Name changed from "${escHtml(existingDraft.property_name)}" to "${escHtml(propertyName)}".`);
        if (added.length) bits.push(`${added.length} new photo${added.length === 1 ? '' : 's'} added.`);
        if (removed) bits.push(`${removed} photo${removed === 1 ? '' : 's'} removed.`);
        if (coverChanged) bits.push('Cover photo changed.');
        if (Number(existingDraft.nightly_rate) !== Number(rate)) bits.push(`Price changed from ₹${escHtml(existingDraft.nightly_rate)} to ₹${escHtml(rate)}.`);
        if (priceNotes.length) bits.push('An unusual price or discount change is waiting in Admin → Approvals.');
        if (specialSaved.saved && specialBefore) bits.push(...special.describeChange(specialBefore, specialIn.values, escHtml));
        if (freeCancelChange !== null) bits.push(`Free cancellation add-on ${freeCancelChange ? `now offered to guests at ₹${escHtml(Number(listing.free_cancel_fee || 0).toLocaleString('en-IN'))} per booking` : 'no longer offered to guests'} (new bookings only).`);
        else if (freeCancelPriceChange) bits.push(`Free cancellation price changed from ₹${escHtml(freeCancelPriceChange.from.toLocaleString('en-IN'))} to ₹${escHtml(freeCancelPriceChange.to.toLocaleString('en-IN'))} per booking (new bookings only).`);
        changeNote = bits.length ? bits.join(' ') : 'Details edited (no photo, name or price change).';
        if (added.length || removed || renamed || coverChanged) {
          await logAudit(sql, {
            action: 'listing_photos_changed', success: true, actorType: 'host', actorIdentifier: authenticatedHostEmail,
            targetType: 'listing', targetId: listing.id,
            metadata: { photosAdded: added, photosRemoved: removed, coverChanged, ...(renamed ? { nameFrom: existingDraft.property_name, nameTo: propertyName } : {}) }
          });
        }
      }
      // Best-effort — a failed notification email shouldn't fail the whole submission.
      try {
        await sendAdminNotification(listing, changeNote);
      } catch (emailErr) {
        console.error('Admin notification email failed:', emailErr);
      }
    }

    if (acceptAgreement) {
      try {
        const ctx = requestContext(req);
        const r = await require('./_host-agreement').recordAcceptance(sql, { hostId, guestId: guest.id, email: guest.email, name: guest.name || '',
          listings: [{ id: listing.id, name: listing.property_name || propertyName || '' }], ip: ctx.ip, via: 'listing_submission' });
        await logAudit(sql, { action: 'host_agreement_accepted', success: true, actorType: 'host', actorIdentifier: String(hostId),
          targetType: 'listing', targetId: listing.id, metadata: { version: HOST_AGREEMENT_VERSION, ip: ctx.ip, via: 'listing_submission', emailed: r.emailed } });
      } catch (err) { console.error('host agreement acceptance not recorded:', err.message); }
    }
    const specialNotes = [];
    if (descriptionRedacted) specialNotes.push('We took a phone number, email or link out of your description \u2014 guests book and talk through Aerva.');
    if (specialSaved.note) specialNotes.push(specialSaved.note);
    else if (specialIn.redacted) specialNotes.push('We took a phone number, email or link out of \u201cWhat\u2019s special\u201d or your recommendations \u2014 guests book and talk through Aerva.');
    if (specialSaved.saved && specialIn.dropped) specialNotes.push(`${specialIn.dropped === 1 ? 'One suggested experience is' : specialIn.dropped + ' suggested experiences are'} no longer live on Aerva and ${specialIn.dropped === 1 ? 'was' : 'were'} left out.`);
    return res.status(200).json({ success: true, id: listing.id, isDraft: !!isDraft, status: listing.status,
      warning: priceNotes.length ? priceNotes.join(' ') : undefined, priceHeld: priceNotes.length ? priceNotes : undefined,
      note: specialNotes.length ? specialNotes.join(' ') : undefined, specialSkipped: specialSaved.skipped || undefined });
  } catch (err) {
    console.error('submit-listing error:', err);
    return res.status(500).json({ error: 'Could not save your listing right now. Please try again.' });
  }
};
