// The Aerva mark on every email (api/_email-shell.js, owner 14 Nov 2026):
// requiring it brands everything this process sends.
require('./_email-shell');
// /api/_compliance.js
// Shared registry of compliance requirements — not an API endpoint
// itself (the leading underscore is what tells Vercel that, same
// convention as _audit-log.js, _rate-limit.js, etc.).
//
// Adding a FUTURE requirement (the whole point of building this as a
// registry instead of a one-off feature) means adding one new entry
// here — a message, a deadline, and a query for which listings don't
// meet it — not building a new bespoke flagging/blocking feature each
// time something is realized to be missing after listings already exist.
//
// Used by get-pending-listings.js (admin-triggered scan, and the cron-
// callable enforcement that blocks anything past its deadline) AND by
// update-listing-pricing.js (checks whether a host's save just resolved
// an outstanding flag on their own listing, restoring it if it was
// auto-blocked).

// 15 days from being flagged. Past that the listing is deactivated
// automatically by the daily job (see enforceComplianceDeadlines below),
// not by anybody remembering to press something.
const { helpLine } = require('./_help-link');
const COMPLIANCE_DEADLINE_DAYS = 15;

// MANDATORY DETAILS (owner, 16 Dec 2026): "if mandatory fields are missing
// or we introduce any new mandatory field - user first action should be to
// update it and highlight this to user when he logs in and send
// notification as well as send email", and the listing is hidden from
// guests at once until it is fixed. Bookings already made are untouched and
// stay on the rules they were made under.
//
// A check with hideAtOnce: true is flagged AND hidden the moment it is
// found (the daily scan, or the host opening their dashboard); fixing it
// brings the listing straight back. To make a new field mandatory, add one
// entry to MANDATORY below: { key, label, what, ok(listing) }.
const str = (v) => String(v == null ? '' : v).trim();
const photosOf = (v) => { let a = v; if (typeof a === 'string') { try { a = JSON.parse(a); } catch (e) { a = []; } } return Array.isArray(a) ? a.filter(x => x && (typeof x === 'string' ? x.trim() : (x.url || (Array.isArray(x.urls) && x.urls.length)))) : []; };
const MANDATORY = [
  { key: 'mandatory_name', label: 'Property name is missing', what: 'the property name', ok: (l) => str(l.property_name).length > 0 },
  { key: 'mandatory_description', label: 'Description is missing', what: 'a description of the home', ok: (l) => str(l.description).length > 0 },
  { key: 'mandatory_city_area', label: 'City or area is missing', what: 'the city and the area (the village, neighbourhood or locality)', ok: (l) => str(l.city).length > 0 && str(l.area).length > 0 },
  { key: 'mandatory_pincode', label: 'PIN code (postal code) is missing', what: 'the 6-digit PIN code (the postal code, not the map pin)', ok: (l) => /^\s*\d{6}\s*$/.test(str(l.pincode)) },
  { key: 'mandatory_location', label: 'Map location is missing', what: 'the location on the map (pick the address from the suggestions)', ok: (l) => Number(l.latitude) !== 0 && Number(l.longitude) !== 0 && isFinite(Number(l.latitude)) && isFinite(Number(l.longitude)) && l.latitude != null && l.longitude != null },
  { key: 'mandatory_price', label: 'Nightly price is missing', what: 'the price a night', ok: (l) => l.property_type === 'Resort' || Number(l.nightly_rate) > 0 },
  { key: 'mandatory_photo', label: 'Photos are missing', what: 'at least one photo of the home', ok: (l) => photosOf(l.exterior_photo_urls).length > 0 || photosOf(l.interior_photo_urls).length > 0 || str(l.cover_photo_url).length > 0 }
  // Only fields a host can fix in Manage listing belong here, or the
  // listing would stay hidden with no way back.
];
const maxGuestsOk = (listing) => {
  if (listing.property_type === 'Resort') return true;
  const raw = listing.max_guests;
  if (raw === null || raw === undefined) return false;
  const trimmed = String(raw).trim();
  return /^[0-9]+\+?$/.test(trimmed) && Number(trimmed.replace(/\+$/, '')) > 0;
};
// Every approved stay, as full rows (so a check can read any column, even
// one added after this was written).
async function liveStays(sql, hostId = null) {
  return hostId == null
    ? await sql`SELECT * FROM listings WHERE status = 'approved' AND listing_type = 'stay'`
    : await sql`SELECT * FROM listings WHERE status = 'approved' AND listing_type = 'stay' AND host_id = ${hostId}`;
}

const COMPLIANCE_CHECKS = {
  max_guests_required: {
    label: 'Max Guests is missing',
    notDone: (f) => `The host has not set "Max Guests" on ${f.property_name || 'this listing'}: guests cannot see how many people it sleeps, and group bookings cannot be checked against it.`,
    message: 'Please set a valid "Max Guests" value for this listing from Manage listing — this is now required for every non-Resort stay.',
    deadlineDays: COMPLIANCE_DEADLINE_DAYS,
    hideAtOnce: true,
    // Finds every listing across the platform currently failing this
    // requirement — used by the admin-triggered scan.
    findAffectedListingIds: async (sql) => {
      const rows = await sql`
        SELECT id FROM listings
        WHERE status = 'approved' AND listing_type = 'stay' AND property_type != 'Resort'
          -- A CASE, so the ::int cast only ever sees digits ("12+" counts as 12).
          AND (CASE WHEN trim(COALESCE(max_guests::text, '')) ~ '^[0-9]{1,6}[+]?$'
                    THEN rtrim(trim(max_guests::text), '+')::int <= 0
                    ELSE true END)
      `;
      return rows.map(r => r.id);
    },
    // Checks whether ONE specific listing (already known, with its
    // current field values in hand) now satisfies the requirement — used
    // right after a host saves, to decide whether to auto-resolve their
    // own flag without a second database round-trip.
    isSatisfied: maxGuestsOk     // "12+" is the form's top option and counts as valid
  }
};
for (const m of MANDATORY) {
  COMPLIANCE_CHECKS[m.key] = {
    label: m.label,
    what: m.what,
    notDone: (f) => `${f.property_name || 'This listing'}: immediate attention required — the host has not submitted ${m.what}.`,
    message: `Immediate attention required: please submit ${m.what} in Manage listing. Bookings already made are not affected.`,
    deadlineDays: 0,
    hideAtOnce: true,
    findAffectedListingIds: async (sql) => (await liveStays(sql)).filter(l => !m.ok(l)).map(l => l.id),
    isSatisfied: m.ok
  };
}

// Called after a host's save succeeds — resolves any open flags on THIS
// listing whose requirement is now actually met, and restores the
// listing to its pre-block status if every flag that had caused an auto-
// block is now cleared. Never throws: a failure here shouldn't fail the
// save itself, since the save already genuinely succeeded.
async function resolveSatisfiedComplianceFlags(sql, listingId, updatedListingFields) {
  try {
    const openFlags = await sql`
      SELECT id, requirement_key FROM compliance_flags
      WHERE listing_id = ${listingId} AND resolved_at IS NULL
    `;
    if (!openFlags.length) return;

    // The listing as it is now, with whatever the caller just saved on top
    // (a caller may pass only the fields it changed).
    const row = Object.assign({}, (await sql`SELECT * FROM listings WHERE id = ${listingId}`)[0] || {}, updatedListingFields || {});
    let anyResolved = false;
    for (const flag of openFlags) {
      const check = COMPLIANCE_CHECKS[flag.requirement_key];
      if (check && check.isSatisfied(row)) {
        await sql`UPDATE compliance_flags SET resolved_at = now() WHERE id = ${flag.id}`;
        anyResolved = true;
      }
    }
    if (!anyResolved) return;

    // Only restores if EVERY open flag is now clear — a listing with two
    // separate outstanding requirements shouldn't come back live just
    // because one of them was fixed.
    const stillOpen = await sql`SELECT id FROM compliance_flags WHERE listing_id = ${listingId} AND resolved_at IS NULL`;
    if (stillOpen.length > 0) return;

    const rows = await sql`SELECT status, status_before_compliance_block FROM listings WHERE id = ${listingId}`;
    const listing = rows[0];
    if (listing && listing.status === 'blocked' && listing.status_before_compliance_block) {
      await sql`
        UPDATE listings SET status = ${listing.status_before_compliance_block}, status_before_compliance_block = NULL, admin_status_reason = NULL
        WHERE id = ${listingId}
      `;
    }
  } catch (err) {
    console.error('resolveSatisfiedComplianceFlags failed (non-fatal):', err);
  }
}

// Is this listing already carrying an unresolved flag for this
// requirement? Checked in code rather than relying on ON CONFLICT DO
// NOTHING, which quietly does nothing at all unless a matching unique
// index exists — and where it does not, re-running a scan flags the same
// listing again and again.
async function hasOpenFlag(sql, listingId, requirementKey) {
  const rows = await sql`
    SELECT id FROM compliance_flags
    WHERE listing_id = ${listingId} AND requirement_key = ${requirementKey} AND resolved_at IS NULL
    LIMIT 1
  `;
  return rows.length > 0;
}

// Every unresolved flag on a host's own listings, for the dashboard
// notice and the warning on their earnings page. Never throws: a notice
// failing to load must not take a page down with it.
async function openFlagsForHost(sql, hostId, makeManageLink) {
  try {
    const rows = await sql`
      SELECT cf.id, cf.listing_id, cf.requirement_key, cf.message, cf.deadline, cf.auto_blocked,
             l.property_name, l.status AS listing_status
      FROM compliance_flags cf
      JOIN listings l ON l.id = cf.listing_id
      WHERE l.host_id = ${hostId} AND cf.resolved_at IS NULL
      ORDER BY cf.deadline ASC
    `;
    return rows.map(r => ({
      id: r.id,
      listingId: r.listing_id,
      // manage-listing.html authenticates with a signed token, not a
      // listing id — a link built from the id opens a page that cannot do
      // anything, which is exactly what "Fix this now" did.
      manageLink: typeof makeManageLink === 'function' ? makeManageLink(r.listing_id) : null,
      propertyName: r.property_name,
      listingStatus: r.listing_status,
      requirementKey: r.requirement_key,
      label: (COMPLIANCE_CHECKS[r.requirement_key] || {}).label || 'Action needed',
      message: r.message,
      deadline: r.deadline,
      autoBlocked: !!r.auto_blocked,
      mustFixFirst: !!(COMPLIANCE_CHECKS[r.requirement_key] || {}).hideAtOnce,
      daysLeft: Math.ceil((new Date(r.deadline).getTime() - Date.now()) / 86400000)
    }));
  } catch (err) {
    console.error('openFlagsForHost failed (non-fatal):', err);
    return [];
  }
}

// One email per newly flagged listing, telling the host what to fix and
// by when. Never throws: the flag is already recorded, and an email
// failure must not undo it or fail the scan.
async function emailHostAboutFlag(listing, check, deadline) {
  try {
    if (!process.env.RESEND_API_KEY) {
      console.error('RESEND_API_KEY not set — host will not be told about this compliance flag.');
      return false;
    }
    if (!listing.host_email) return false;
    const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const due = new Date(deadline).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
    const html = `
      <div style="font-family:sans-serif; max-width:520px;">
        <h2 style="font-family:Georgia,serif;">Action needed on ${esc(listing.property_name)}</h2>
        <p>${esc(check.message)}</p>
        ${Array.isArray(check.list) && check.list.length ? `<ul style="padding-left:18px;">${check.list.map(t => `<li style="margin:4px 0;">${esc(t)}</li>`).join('')}</ul>` : ''}
        ${check.hideAtOnce
          ? `<p><strong>Immediate attention required: please submit the missing details for ${esc(listing.property_name)}.</strong> Bookings already made are not affected and stay on the terms they were made under.</p>`
          : `<p><strong>Please do this by ${esc(due)}.</strong> If it is still outstanding after that, Aerva may pause the listing until it is fixed. Bookings already confirmed are not affected.</p>`}
        <p><a href="https://aerva.in/host-dashboard.html" style="color:#8a6c39;">Open your dashboard</a></p>
        <p style="font-size:12px; opacity:0.6; margin-top:24px;">${helpLine({ category: 'listing_photos', listing: listing.id }, 'Questions?')}</p>
      </div>`;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Aerva <hello@aerva.in>', to: listing.host_email,
        subject: check.hideAtOnce ? `Immediate attention required: submit details for ${listing.property_name}` : `Action needed on ${listing.property_name} by ${due}`, html
      })
    });
    if (!res.ok) { console.error('compliance email failed:', res.status); return false; }
    return true;
  } catch (err) {
    console.error('compliance email failed (non-fatal):', err);
    return false;
  }
}

// Scans one requirement across every live listing and flags whatever
// fails it, emailing each host once. Shared by the daily job and the
// admin's own button, so a scan behaves identically however it starts.
// Returns { affected, flagged, emailed }.
async function runComplianceScan(sql, key) {
  const check = COMPLIANCE_CHECKS[key];
  if (!check) throw new Error(`Unknown compliance requirement: ${key}`);
  const result = { key, affected: 0, flagged: 0, emailed: 0 };
  const affectedIds = await check.findAffectedListingIds(sql);
  result.affected = affectedIds.length;
  for (const listingId of affectedIds) {
    // Already flagged and unresolved: leave it alone. This is what stops
    // a daily scan raising the same flag, and mailing the same host,
    // every morning until they fix it.
    if (await flagListing(sql, listingId, key)) result.flagged++, result.emailed++;
  }
  return result;
}

// Flags one listing for one requirement (once), hides it at once when the
// requirement says so, and emails the host. Returns true when newly flagged.
// While a batch is open, the emails wait and each listing gets ONE email
// naming everything missing (E2E test, 16 Dec 2026: three missing details
// sent the host three identical emails at once).
let emailBatch = null;
async function flushEmailBatch() {
  const batch = emailBatch; emailBatch = null;
  if (!batch) return;
  for (const { listing, items } of batch.values()) {
    if (items.length === 1) { await emailHostAboutFlag(listing, items[0].check, items[0].deadline); continue; }
    const hideAtOnce = items.some(x => x.check.hideAtOnce);
    const first = items.reduce((a, x) => (!a || new Date(x.deadline) < new Date(a) ? x.deadline : a), null);
    await emailHostAboutFlag(listing, { hideAtOnce, message: 'Please submit the following details in Manage listing:', list: items.map(x => x.check.what ? x.check.what.charAt(0).toUpperCase() + x.check.what.slice(1) : x.check.message) }, first);
  }
}
async function flagListing(sql, listingId, key) {
  const check = COMPLIANCE_CHECKS[key];
  if (!check) return false;
  if (await hasOpenFlag(sql, listingId, key)) {
    // Flagged before this rule hid at once (Max Guests had 15 days): hide it now.
    if (check.hideAtOnce) await hideListing(sql, listingId, check, key);
    return false;
  }
  const inserted = await sql`
    INSERT INTO compliance_flags (listing_id, requirement_key, message, deadline, auto_blocked)
    VALUES (${listingId}, ${key}, ${check.message}, now() + (${check.deadlineDays || 0}::int || ' days')::interval, ${!!check.hideAtOnce})
    RETURNING id, deadline
  `;
  if (!inserted[0]) return false;
  if (check.hideAtOnce) await hideListing(sql, listingId, check, key);
  const lr = await sql`SELECT id, property_name, host_email FROM listings WHERE id = ${listingId}`;
  if (lr[0]) {
    if (emailBatch) {
      const e = emailBatch.get(lr[0].id) || { listing: lr[0], items: [] };
      e.items.push({ check, deadline: inserted[0].deadline }); emailBatch.set(lr[0].id, e);
    } else await emailHostAboutFlag(lr[0], check, inserted[0].deadline);
  }
  return true;
}

// Hidden the same way an overdue listing used to be, so fixing it restores
// it (resolveSatisfiedComplianceFlags). Only ever a live listing.
async function hideListing(sql, listingId, check, key) {
  await sql`UPDATE listings SET status = 'blocked', admin_status_reason = ${check.label + (check.what ? '. Add ' + check.what + ' and save.' : '. Fix it and save.')},
              status_before_compliance_block = 'approved'
            WHERE id = ${listingId} AND status = 'approved'`;
  await sql`UPDATE compliance_flags SET auto_blocked = TRUE WHERE listing_id = ${listingId} AND resolved_at IS NULL AND requirement_key = ${key}`;
}

// One host's live stays, checked against every hideAtOnce requirement, and
// their open flags checked for ones that are now fixed. Run when the host
// opens their dashboard, so a new mandatory field reaches them on their
// next visit, and a fix done anywhere brings the listing back.
// A missing PIN code that the home's own address already shows is filled
// in from it (owner, 17 Dec 2026: the host set the map pin, Google gave no
// postal code, and the home stayed hidden for "PIN code is missing").
// Indian PIN codes are 6 digits and never start with 0.
async function healPincodeFromAddress(sql, hostId = null) {
  try {
    await sql`UPDATE listings
              SET pincode = substring(formatted_address from '\\m([1-9][0-9]{5})\\M')
              WHERE (pincode IS NULL OR pincode !~ '^\\s*[0-9]{6}\\s*$')
                AND formatted_address ~ '\\m[1-9][0-9]{5}\\M'
                AND (${hostId}::int IS NULL OR host_id = ${hostId})`;
  } catch (err) { console.error('PIN code from address failed (non-fatal):', err.message); }
}

async function checkHostListings(sql, hostId) {
  const ownBatch = !emailBatch; if (ownBatch) emailBatch = new Map();
  await healPincodeFromAddress(sql, hostId);
  try {
    const rows = await liveStays(sql, hostId);
    for (const l of rows) {
      for (const [key, check] of Object.entries(COMPLIANCE_CHECKS)) {
        if (check.hideAtOnce && !check.isSatisfied(l)) await flagListing(sql, l.id, key);
      }
    }
    const open = await sql`SELECT DISTINCT cf.listing_id FROM compliance_flags cf JOIN listings l ON l.id = cf.listing_id
                           WHERE l.host_id = ${hostId} AND cf.resolved_at IS NULL`;
    for (const r of open) await resolveSatisfiedComplianceFlags(sql, r.listing_id, {});
  } catch (err) {
    console.error('checkHostListings failed (non-fatal):', err.message);
  }
  if (ownBatch) await flushEmailBatch();
}

// Every requirement, scanned in turn. What the daily job runs.
async function runAllComplianceScans(sql) {
  const out = [];
  // Flags fixed some other way (an admin edit, a save that did not check)
  // are cleared first, bringing those listings back.
  await healPincodeFromAddress(sql, null);
  try {
    const open = await sql`SELECT DISTINCT listing_id FROM compliance_flags WHERE resolved_at IS NULL`;
    for (const r of open) await resolveSatisfiedComplianceFlags(sql, r.listing_id, {});
  } catch (err) { console.error('compliance heal failed:', err.message); }
  const ownBatch = !emailBatch; if (ownBatch) emailBatch = new Map();
  for (const key of Object.keys(COMPLIANCE_CHECKS)) {
    try {
      out.push(await runComplianceScan(sql, key));
    } catch (err) {
      console.error('compliance scan failed for', key, err);
      out.push({ key, error: true });
    }
  }
  if (ownBatch) await flushEmailBatch();
  return out;
}

// Deactivates every listing whose deadline has passed with the
// requirement still unmet. Shared by the daily job in get-listings.js and
// the admin's own button, so a deadline is enforced the same way however
// it is triggered. Only ever touches a listing that is still live, and
// records what it was so it can be restored when the host fixes it (see
// resolveSatisfiedComplianceFlags above).
async function enforceComplianceDeadlines(sql, logAudit) {
  const result = { checked: 0, blocked: 0 };
  const overdue = await sql`
    SELECT cf.id AS flag_id, cf.listing_id, cf.message, l.status AS current_status, l.property_name, l.host_email
    FROM compliance_flags cf
    JOIN listings l ON l.id = cf.listing_id
    WHERE cf.resolved_at IS NULL AND cf.deadline < now() AND cf.auto_blocked = FALSE
  `;
  result.checked = overdue.length;
  for (const row of overdue) {
    if (row.current_status === 'approved') {
      await sql`
        UPDATE listings SET status = 'blocked', admin_status_reason = ${row.message}, status_before_compliance_block = ${row.current_status}
        WHERE id = ${row.listing_id}
      `;
      result.blocked++;
    }
    await sql`UPDATE compliance_flags SET auto_blocked = TRUE WHERE id = ${row.flag_id}`;
    if (logAudit) {
      await logAudit(sql, {
        action: 'compliance_deadline_enforced', success: true, actorType: 'system', actorIdentifier: null,
        targetType: 'listing', targetId: row.listing_id,
        metadata: { flagId: row.flag_id, wasBlocked: row.current_status === 'approved' }
      });
    }
  }
  return result;
}

// FLAG ONLY (owner, 25 Nov 2026: "Flag them only and then super admin can
// take action but provide an issue"). Nothing is taken down on its own any
// more: the daily job only lists what is overdue, and a super admin
// decides each one (block, give more time, or dismiss) in Admin →
// Compliance, with the issue written out. enforceComplianceDeadlines stays
// for the old button and is no longer called by the job.
async function overdueComplianceFlags(sql) {
  const rows = await sql`
    SELECT cf.id, cf.listing_id, cf.requirement_key, cf.deadline, l.property_name
    FROM compliance_flags cf JOIN listings l ON l.id = cf.listing_id
    WHERE cf.resolved_at IS NULL AND cf.deadline < now() AND cf.auto_blocked = FALSE`;
  return { overdue: rows.length, listings: rows.slice(0, 20).map(r => r.property_name) };
}
// The issue in plain words, and what is not done yet, for one flag.
function issueOf(flag) {
  const check = COMPLIANCE_CHECKS[flag.requirement_key] || {};
  const days = Math.ceil((new Date(flag.deadline).getTime() - Date.now()) / 864e5);
  return {
    issue: check.label || flag.requirement_key,
    notDone: check.notDone ? check.notDone(flag) : (flag.message || ''),
    due: days >= 0 ? `${days} day${days === 1 ? '' : 's'} left to fix` : `${-days} day${days === -1 ? '' : 's'} overdue`,
    overdue: days < 0
  };
}

module.exports = {
  overdueComplianceFlags, issueOf,
  COMPLIANCE_CHECKS, COMPLIANCE_DEADLINE_DAYS, resolveSatisfiedComplianceFlags,
  hasOpenFlag, openFlagsForHost, emailHostAboutFlag, enforceComplianceDeadlines,
  checkHostListings, flagListing, MANDATORY,
  runComplianceScan, runAllComplianceScans
};
