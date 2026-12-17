// The Aerva mark on every email (api/_email-shell.js, owner 14 Nov 2026):
// requiring it brands everything this process sends.
require('./_email-shell');
// /api/_support.js — the Resolution Center's requests. Not an endpoint.
//
// A guest or host raises a request (a "ticket") from the Resolution Center
// (index.html?view=help). It gets a reference number (SR-12345678), an
// emailed acknowledgement straight away, and a page where they follow it
// and reply. Aerva's support team answers from Admin → Support, where they
// can also leave internal notes the person never sees.
//
// Who calls this:
//   guest-profile.js  — the person's own requests (signed in only)
//   get-pending-listings.js — the support team (admin session)
//   guest-auth.js     — the header bell: requests with a reply not yet seen
//   _accounts.js      — deleting an account erases what the person wrote
//   guest-auth.js     — "Can't sign in?": a request raised WITHOUT an account
//                       (createSignedOutRequest; channel 'signed_out'), and
//                       following it with its private link (signedOutView,
//                       signedOutReplyTo, signedOutNewLink)
//
// Tables: sql/migration_support.sql. Before it runs, raising a request
// answers 503 "not open yet"; nothing else on the site is affected.

const crypto = require('crypto');
const { normalizeToE164 } = require('./_phone-validation');
const { logAudit } = require('./_audit-log');
const { countRecentAttempts } = require('./_rate-limit');

const SITE = 'https://aerva.in';
const SUPPORT_INBOX = () => process.env.SUPPORT_EMAIL || process.env.ADMIN_ALERT_EMAIL || 'hello@aerva.in';
const MAX_NEW_PER_DAY = 5;           // requests per account per 24 hours
const MAX_REPLIES_PER_HOUR = 30;
const MAX_FILES = 5;
const SUBJECT_MIN = 4, SUBJECT_MAX = 120;
const BODY_MIN = 20, BODY_MAX = 4000;
const REPLY_MAX = 4000;
const FIRST_RESPONSE_HOURS = 48;     // acknowledged on creation; a person answers within this

// What a request can be about. Kept in step by hand with
// AERVA_POLICIES.support.categories in aerva-policies.js (the form's list).
// audience: who the form offers it to — 'guest', 'host' or 'both'.
// booking / listing: 'required' | 'optional' | 'none' — what the request
// must, may or may not be linked to. bookingAs: whose booking it may be —
// 'guest' (one of their trips), 'host' (a booking at their listing) or 'any'.
// A request is linked to a booking OR a listing, never both: a booking
// already names its listing. The form (aerva-help.js) applies the same rules.
const CATEGORIES = {
  booking_payment:       { label: 'Booking or payment', audience: 'guest', booking: 'optional', bookingAs: 'guest', listing: 'none' },
  cancellation_refund:   { label: 'Cancellation or refund', audience: 'guest', booking: 'required', bookingAs: 'any', listing: 'none' },
  change_booking:        { label: 'Changing a booking', audience: 'guest', booking: 'required', bookingAs: 'guest', listing: 'none' },
  stay_problem:          { label: 'Problem during a stay or experience', audience: 'guest', booking: 'required', bookingAs: 'guest', listing: 'none' },
  deposit_damage:        { label: 'Security deposit', audience: 'guest', booking: 'required', bookingAs: 'guest', listing: 'none' },
  coupon:                { label: 'Coupon', audience: 'guest', booking: 'optional', bookingAs: 'guest', listing: 'none' },
  host_conduct:          { label: 'A host’s behaviour', audience: 'guest', booking: 'optional', bookingAs: 'guest', listing: 'none' },
  payout_tds:            { label: 'Payouts and TDS', audience: 'host', booking: 'optional', bookingAs: 'host', listing: 'none' },
  listing_photos:        { label: 'Listing, photos or approval', audience: 'host', booking: 'none', bookingAs: 'any', listing: 'required' },
  calendar_availability: { label: 'Calendar and availability', audience: 'host', booking: 'none', bookingAs: 'any', listing: 'required' },
  damage_claim:          { label: 'Damage claim', audience: 'host', booking: 'required', bookingAs: 'host', listing: 'none' },
  guest_conduct:         { label: 'A guest’s behaviour', audience: 'host', booking: 'required', bookingAs: 'host', listing: 'none' },
  cohosting:             { label: 'Co-hosting', audience: 'host', booking: 'none', bookingAs: 'any', listing: 'optional' },
  verification:          { label: 'PAN, bank or Aadhaar verification', audience: 'host', booking: 'none', bookingAs: 'any', listing: 'none' },
  safety:                { label: 'Safety concern', audience: 'both', booking: 'optional', bookingAs: 'any', listing: 'optional' },
  off_platform:          { label: 'Asked to pay or talk outside Aerva', audience: 'both', booking: 'optional', bookingAs: 'any', listing: 'none' },
  account_signin:        { label: 'Account and sign-in', audience: 'both', booking: 'none', bookingAs: 'any', listing: 'none' },
  reviews_badges:        { label: 'Reviews and badges', audience: 'both', booking: 'optional', bookingAs: 'any', listing: 'optional' },
  report_content:        { label: 'Report a listing, review or message', audience: 'both', booking: 'optional', bookingAs: 'any', listing: 'none' },
  privacy_data:          { label: 'My personal data', audience: 'both', booking: 'none', bookingAs: 'any', listing: 'none' },
  grievance:             { label: 'Formal grievance (Grievance Officer)', audience: 'both', booking: 'optional', bookingAs: 'any', listing: 'optional' },
  other:                 { label: 'Something else', audience: 'both', booking: 'optional', bookingAs: 'any', listing: 'optional' },
  // "Can't sign in?" only (raised signed out; never offered on the signed-in form).
  account_access:        { label: 'Account access', audience: 'signed_out', booking: 'none', bookingAs: 'any', listing: 'none' }
};
const HOST_CATEGORIES = Object.keys(CATEGORIES).filter(k => CATEGORIES[k].audience === 'host');

// What the person sees for each status.
const STATUS_LABELS = {
  open: 'Received',
  in_progress: 'Being looked at',
  waiting_on_you: 'Waiting for your reply',
  resolved: 'Resolved',
  closed: 'Closed'
};
const STATUSES = Object.keys(STATUS_LABELS);

// What "open" and "closed" MEAN, in one place.
//
// Until 21 Nov 2026 there was no single definition: the admin list spelled
// out ['open', 'in_progress', 'waiting_on_you'] inline, the reopen rule
// used ('waiting_on_you', 'resolved'), and other paths each had their own
// idea. Several lists meant to agree, kept in step by hand. Everything
// reads from here now.
//
// Owner, 21 Nov 2026: "in progress is also open category".
const OPEN_STATUSES = ['open', 'in_progress', 'waiting_on_you'];
const CLOSED_STATUSES = ['resolved', 'closed'];
const isOpen = (s) => OPEN_STATUSES.includes(String(s || ''));

// Waiting on the GUEST. The auto-close clock runs in this state and no
// other: a request sitting with Aerva never closes itself, however long it
// waits, because Aerva's own backlog must never close a guest's request.
// Those surface as Idle instead.
const WAITING_ON_GUEST = 'waiting_on_you';
const AUTO_CLOSE_DAYS = 7;        // owner, 21 Nov 2026
const AUTO_CLOSE_WARN_DAYS = 5;   // the "two days left" email, so the close is never an ambush
// Open, but nobody has written for this long. Shown under Idle as well as
// Open — a request slipping through the cracks should get louder, not move
// somewhere nobody looks.
const IDLE_DAYS = 7;

// How someone behaved while the request was handled (the support team's record).
const CONDUCT = { cooperative: 'Cooperative', neutral: 'Neutral', difficult: 'Difficult', abusive: 'Abusive or threatening', not_involved: 'Not involved' };
const FEEDBACK_HOURS = 48;          // a resolved request closes by itself after this, with no feedback

const userError = (message, status = 400) => Object.assign(new Error(message), { isUserFacing: true, status });
const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const day = (v) => { if (!v) return ''; const d = new Date(String(v instanceof Date ? v.toISOString() : v).slice(0, 10) + 'T00:00:00Z');
  return isNaN(d) ? '' : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); };
const clean = (t, max) => (typeof t === 'string' ? t.replace(/\r/g, '').trim() : '').slice(0, max);
// Missing tables or columns (before migration_support.sql).
const notReady = (err) => !!err && (err.code === '42P01' || err.code === '42703');
const NOT_READY = () => userError('Raising a request online is not open yet. Please try again shortly.', 503);

// Files: Aerva's own storage only, at most MAX_FILES.
function cleanFiles(list) {
  return (Array.isArray(list) ? list : []).map(u => String(u || '').trim())
    .filter(u => /^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\/[^\s"'<>`\\]+$/i.test(u) && u.length <= 600)
    .slice(0, MAX_FILES);
}

// SR- and eight digits, never issued twice (unique column; a clash redraws).
function randomRef() {
  let out = '';
  while (out.length < 8) { const b = crypto.randomBytes(1)[0]; if (b < 250) out += String(b % 10); }
  return 'SR-' + out;
}

async function sendEmail(to, subject, html, replyTo = null) {
  if (!process.env.RESEND_API_KEY || !to) return false;
  try {
    const body = { from: 'Aerva Support <hello@aerva.in>', to, subject, html: `<div style="font-family:sans-serif; max-width:520px; color:#1c1a17;">${html}</div>` };
    if (replyTo) body.reply_to = replyTo;
    const r = await fetch('https://api.resend.com/emails', { method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) console.error('support email refused:', r.status);
    return r.ok;
  } catch (err) { console.error('support email failed:', err.message); return false; }
}
// One wording for the reference line, the closing step and the names of
// the three kinds of money (api/_say.js, owner 12 Nov 2026).
const SAY = require('./_say');
// A request about a booking carries that booking's code too, so nobody is
// asked for it twice. Never throws: no code, no line.
async function bookingCode(sql, orderId) {
  try {
    const r = (await sql`SELECT to_jsonb(orders)->>'confirmation_code' AS code FROM orders WHERE id = ${Number(orderId) || 0}`)[0];
    return (r && r.code) || null;
  } catch (e) { return null; }
}
const requestLink = (ref) => `${SITE}/index.html?view=help&request=${encodeURIComponent(ref)}`;
const button = (href, label) => `<p style="margin:20px 0;"><a href="${href}" style="background:#1c1a17; color:#f4eadc; padding:12px 22px; text-decoration:none; display:inline-block;">${esc(label)}</a></p>`;

// ---------------------------------------------------------------- the person's side

// What the form can link a request to: the person's own bookings, bookings
// on their listings (as host), and their listings.
async function requestOptions(sql, guestId) {
  const me = (await sql`SELECT id, host_id, phone, email FROM guests WHERE id = ${guestId}`)[0];
  if (!me) throw userError('Please log in again.', 401);
  // EVERY REQUEST CARRIES ITS BOOKING (owner, 22 Nov 2026, after an agent
  // had to ask a host "which booking is the held payout for — the
  // confirmation code or the dates?"). Aerva already knows. So the picker
  // is given enough to be recognised at a glance — the amount, who the
  // other person is, and which stay is holding money — and the answer
  // comes back as a real id rather than something to interpret.
  const asGuest = await sql`
    SELECT o.id, o.suite_name, o.arrival, o.departure, o.status, o.confirmation_code, o.total, o.listing_id
    FROM orders o
    -- Their own bookings, and group bookings they paid a place in (owner,
    -- 24 Nov 2026: a friend in a group had nothing to pick, so the request
    -- reached the team with no booking although they had typed its code).
    WHERE o.guest_id = ${guestId}
       OR o.id IN (SELECT g.order_id FROM group_claims c JOIN group_bookings g ON g.id = c.group_id
                    WHERE c.guest_id = ${guestId} AND c.status = 'paid' AND g.order_id IS NOT NULL)
    ORDER BY o.arrival DESC, o.id DESC LIMIT 25`;
  let asHost = [], listings = [], held = new Map();
  if (me.host_id) {
    asHost = await sql`
      SELECT o.id, o.suite_name, o.arrival, o.departure, o.status, o.confirmation_code, o.total, o.listing_id,
             COALESCE(NULLIF(btrim(o.guest_first_name || ' ' || COALESCE(o.guest_last_name, '')), ''), o.guest_email) AS other_name
      FROM orders o JOIN listings l ON l.id = o.listing_id
      WHERE l.host_id = ${me.host_id}
      ORDER BY o.arrival DESC, o.id DESC LIMIT 25`;
    listings = await sql`SELECT id, property_name, status FROM listings WHERE host_id = ${me.host_id} AND status <> 'removed' ORDER BY id DESC LIMIT 50`;
    // Which of those stays is holding the host's money, and why — read
    // from the same place the payout itself reads it, so the chat and the
    // Earnings page can never disagree.
    try {
      held = await require('./_checkin-promise').payoutHolds(sql, asHost.map(o => o.id));
    } catch (err) { held = new Map(); }
  }
  const b = (o) => ({ id: o.id, name: o.suite_name, arrival: o.arrival, departure: o.departure, status: o.status,
                      code: o.confirmation_code || null, listingId: o.listing_id || null,
                      total: o.total == null ? null : Math.round(Number(o.total)),
                      otherName: o.other_name || null,
                      payoutHeld: held.get(Number(o.id)) || null });
  return {
    isHost: !!me.host_id, hasPhone: !!(me.phone && String(me.phone).trim()), phone: me.phone ? String(me.phone).trim() : null, email: me.email || null,
    bookings: asGuest.map(b), hostBookings: asHost.map(b),
    listings: listings.map(l => ({ id: l.id, name: l.property_name, status: l.status }))
  };
}

// Is this booking the person's (as guest, or on their listing)? → 'guest' | 'host' | null
async function bookingRole(sql, me, orderId) {
  const o = (await sql`SELECT o.guest_id, l.host_id FROM orders o LEFT JOIN listings l ON l.id = o.listing_id WHERE o.id = ${orderId}`)[0];
  if (!o) return null;
  if (Number(o.guest_id) === Number(me.id)) return 'guest';
  if (me.host_id && Number(o.host_id) === Number(me.host_id)) return 'host';
  // A place they paid for in a group booking (the order is the organiser's).
  try {
    const inGroup = await sql`SELECT 1 FROM group_claims c JOIN group_bookings g ON g.id = c.group_id
                               WHERE g.order_id = ${orderId} AND c.guest_id = ${me.id} AND c.status = 'paid' LIMIT 1`;
    if (inGroup.length) return 'guest';
  } catch (e) { /* before group bookings */ }
  return null;
}

// The person's conversation with the assistant before a request was raised
// from it, as one transcript row (via 'chat-transcript', which the admin
// page already folds), with every file they sent. Null when there is none.
async function assistantConversation(sql, ticketId) {
  let rows = [];
  try {
    rows = await sql`SELECT id, role, body, meta, created_at FROM support_chat_messages
                      WHERE ticket_id = ${ticketId} AND role IN ('user', 'assistant') ORDER BY created_at, id`;
  } catch (e) { return null; }
  if (!rows.length) return null;
  const t = (d) => new Date(d).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
  const files = [];
  const body = rows.map(r => {
    const f = r.meta && Array.isArray(r.meta.files) ? r.meta.files : [];
    f.forEach(u => files.push(u));
    const text = String(r.body || '').replace(/\[\[HANDOFF:[^\]]*\]\]/gi, '').trim();
    return `[${t(r.created_at)}] ${r.role === 'user' ? 'Person' : 'Assistant'}: ${text || (f.length ? '' : '…')}${f.length ? `${text ? ' ' : ''}(sent ${f.length} file${f.length === 1 ? '' : 's'} — below)` : ''}`;
  }).join('\n');
  // The same conversation as lines, so the request page can put the
  // person's own words first and fold the assistant's replies away (owner,
  // 24 Nov 2026: "Hard to read … Customer words are more important").
  const lines = rows.map(r => ({ who: r.role === 'user' ? 'person' : 'assistant', at: r.created_at,
    text: String(r.body || '').replace(/\[\[HANDOFF:[^\]]*\]\]/gi, '').trim(),
    files: r.meta && Array.isArray(r.meta.files) ? r.meta.files : [] }));
  return { id: 'chat-' + rows[0].id, sender: 'user', internal: false, admin_email: null, body, attachments: files, lines,
           created_at: new Date(new Date(rows[0].created_at).getTime() - 1).toISOString(), via: 'chat-transcript' };
}

// raisedBy: { email, name } when Aerva's support team raises the request on
// the customer's behalf (Admin → Lookup), e.g. after a phone call. It is
// the customer's request in every way (their reference number, their
// emails), and says who raised it.
async function createRequest(sql, { guestId, category, subject, description, orderId, listingId, attachments, callback, callbackPhone: askedPhone, ip, raisedBy = null }) {
  if (!CATEGORIES[category]) throw userError('Choose what your request is about.');
  const subj = clean(subject, SUBJECT_MAX);
  const text = clean(description, BODY_MAX);
  if (subj.length < SUBJECT_MIN) throw userError('Please give your request a short title.');
  if (text.length < BODY_MIN) throw userError('Please describe what happened in a few sentences, so we can help the first time.');
  const me = (await sql`SELECT id, name, email, phone, host_id, deleted_at FROM guests WHERE id = ${guestId}`)[0];
  if (!me || me.deleted_at) throw userError('Please log in again.', 401);

  let role = HOST_CATEGORIES.includes(category) ? 'host' : 'guest';
  let oid = null, lid = null;
  const rule = CATEGORIES[category];
  if (orderId && rule.booking === 'none') orderId = null;           // not about a booking: ignored
  if (listingId && (rule.listing === 'none' || orderId)) listingId = null;   // a booking already names its listing
  if (rule.booking === 'required' && !orderId) throw userError('Choose the booking this is about.');
  if (rule.listing === 'required' && !listingId) throw userError('Choose the listing this is about.');
  if (orderId) {
    const r = await bookingRole(sql, me, Number(orderId));
    if (!r) throw userError('That booking could not be found on your account.', 404);
    if (rule.bookingAs === 'guest' && r !== 'guest') throw userError('Choose one of your own trips for this.');
    if (rule.bookingAs === 'host' && r !== 'host') throw userError('Choose a booking at one of your listings for this.');
    oid = Number(orderId); role = r;
  }
  if (listingId) {
    const l = (await sql`SELECT id, host_id FROM listings WHERE id = ${Number(listingId)}`)[0];
    // Only the person's own listings can be chosen (the form offers no others).
    if (!l || !me.host_id || Number(l.host_id) !== Number(me.host_id)) throw userError('That listing could not be found on your account.', 404);
    lid = l.id; role = 'host';
  }
  if (role === 'host' && !me.host_id) role = 'guest';
  const files = cleanFiles(attachments);
  // A call back: on the number the person gives here (checked, in +country
  // form), or the one on their account. Asking for one without any number is refused.
  let callbackPhone = null;
  if (callback === true) {
    const typed = typeof askedPhone === 'string' ? askedPhone.trim() : '';
    if (typed) {
      callbackPhone = normalizeToE164(typed);
      if (!callbackPhone) throw userError('Enter a valid phone number for the call back, with the country code if it is not an Indian number.');
    } else if (me.phone) callbackPhone = String(me.phone).trim();
    else throw userError('Enter the phone number we should call you on.');
  }

  const recent = raisedBy ? 0 : await countRecentAttempts(sql, { action: 'support_request_created', windowMinutes: 24 * 60, byActor: String(guestId) });
  if (recent >= MAX_NEW_PER_DAY) throw userError('You have raised several requests today. Please add to an open one under My requests.', 429);

  let ticket;
  try {
    for (let i = 0; i < 20 && !ticket; i++) {
      ticket = (await sql`
        INSERT INTO support_tickets (ref, guest_id, role, category, subject, order_id, listing_id, callback_phone, last_user_message_at)
        VALUES (${randomRef()}, ${guestId}, ${role}, ${category}, ${subj}, ${oid}, ${lid}, ${callbackPhone}, now())
        ON CONFLICT (ref) DO NOTHING RETURNING *`)[0];
    }
    if (!ticket) throw new Error('could not draw a free reference number');
    // The timeline starts with the request being raised.
    await sql`INSERT INTO support_messages (ticket_id, sender, body, created_at) VALUES (${ticket.id}, 'system',
                ${`Request raised${raisedBy ? ' by Aerva Support (' + (raisedBy.name || raisedBy.email) + ') on the customer’s behalf' : ''}: ${CATEGORIES[category].label}. Reference ${ticket.ref}.${callbackPhone ? ` Call back asked for on ${callbackPhone}.` : ''}`}, now() - interval '1 millisecond')`;
    await sql`INSERT INTO support_messages (ticket_id, sender, body, attachments) VALUES (${ticket.id}, 'user', ${text}, ${JSON.stringify(files)}::jsonb)`;
  } catch (err) {
    if (notReady(err)) throw NOT_READY();
    throw err;
  }
  await logAudit(sql, { action: 'support_request_created', success: true, actorType: raisedBy ? 'admin' : 'guest', actorIdentifier: raisedBy ? String(raisedBy.email) : String(guestId),
    targetType: 'support_ticket', targetId: ticket.id, metadata: { ref: ticket.ref, category, role, orderId: oid, listingId: lid, files: files.length, ip: ip || null, onBehalfOf: raisedBy ? Number(guestId) : undefined } });

  // The acknowledgement, with the reference number (what the E-Commerce
  // Rules ask for), and a heads-up to the support inbox.
  await sendEmail(me.email, `We have received your request ${ticket.ref}`,
    `<h2 style="font-family:Georgia,serif; margin:0 0 8px;">We have received your request</h2>
     ${SAY.refBlock({ code: oid ? await bookingCode(sql, oid) : null, ref: ticket.ref })}
     <p>Hi ${esc(String(me.name || '').split(' ')[0] || 'there')}, ${raisedBy ? 'as discussed with our support team, we have raised this request for you' : 'thank you for writing to Aerva'}. Your reference number is <strong>${esc(ticket.ref)}</strong>.</p>
     <p><strong>${esc(subj)}</strong><br><span style="color:#6e675d;">${esc(CATEGORIES[category].label)}</span></p>
     <p style="margin:0 0 4px;"><strong>Your request, as we recorded it:</strong></p>
     <blockquote style="margin:0 0 12px; padding:10px 12px; border-left:3px solid #c9a96a; background:#faf6ee; white-space:pre-wrap;">${esc(String(description || '').slice(0, 4000))}</blockquote>
     <p>We acknowledge every request within 48 hours and resolve it within one month at most.</p>
     <p>A member of our support team will ${callbackPhone ? `call you on <strong>${esc(callbackPhone)}</strong> and ` : ''}reply within ${FIRST_RESPONSE_HOURS} hours, usually much sooner. You can follow your request and add to it at any time:</p>
     ${button(requestLink(ticket.ref), 'View your request')}
     ${SAY.nextStep('You do not need to write again; we will reply here and by email.')}
     <p style="font-size:13px; color:#6e675d;">If anyone is in danger, call 112 first.</p>`);
  await sendEmail(SUPPORT_INBOX(), `New request ${ticket.ref}: ${CATEGORIES[category].label}`,
    `<p><strong>${esc(subj)}</strong> · ${esc(CATEGORIES[category].label)} · as ${esc(role)}</p>
     <p>${raisedBy ? 'Raised by ' + esc(raisedBy.name || raisedBy.email) + ' for ' : 'From '}${esc(me.name || '')} (${esc(me.email || 'no email')}${callbackPhone ? ', asks for a call back on ' + esc(callbackPhone) : ''})${oid ? ' · booking #' + oid : ''}${lid ? ' · listing #' + lid : ''}</p>
     <blockquote style="margin:12px 0; padding:10px 14px; background:#f6f1ea; border-left:3px solid #a9884f; white-space:pre-wrap;">${esc(text)}</blockquote>
     ${files.length ? `<p>${files.length} file${files.length === 1 ? '' : 's'} attached.</p>` : ''}
     <p>Answer it in Admin → Support.</p>`, me.email || null);
  return { ref: ticket.ref, status: ticket.status };
}

// A request raised from the Aerva Support chat in Messages, when the
// assistant hands the conversation to a person (_support-chat.js). The
// whole conversation so far comes with it (via 'chat-transcript'), so the
// team never asks the person to repeat themselves. A booking is linked only
// if it is the person's own (as guest, or at their listing as host).
async function createChatRequest(sql, { guestId, category, subject, transcript, orderId = null, listingId = null, callbackPhone = null, followsOn = null }) {
  if (!CATEGORIES[category]) category = 'other';
  const me = (await sql`SELECT id, name, email, host_id, deleted_at FROM guests WHERE id = ${guestId}`)[0];
  if (!me || me.deleted_at) throw userError('Please log in again.', 401);
  const recent = await countRecentAttempts(sql, { action: 'support_request_created', windowMinutes: 24 * 60, byActor: String(guestId) });
  if (recent >= MAX_NEW_PER_DAY) throw userError('You have raised several requests today. Please keep writing here on the open one.', 429);
  let oid = null, lid = null, role = HOST_CATEGORIES.includes(category) && me.host_id ? 'host' : 'guest';
  if (orderId) { const r = await bookingRole(sql, me, Number(orderId)); if (r) { oid = Number(orderId); role = r; } }
  // A host's request about a listing rather than one stay (the picker's
  // "It is about the listing, not one stay"). Checked against their own
  // listings, never taken on trust.
  if (listingId && me.host_id) {
    const mine = await sql`SELECT id FROM listings WHERE id = ${Number(listingId)} AND host_id = ${me.host_id}`;
    if (mine.length) { lid = Number(listingId); if (!oid) role = 'host'; }
  }
  let subj = clean(subject, 80);
  if (subj.length < SUBJECT_MIN) subj = CATEGORIES[category].label;
  const text = clean(transcript, BODY_MAX) || '(no messages)';
  let ticket;
  for (let i = 0; i < 20 && !ticket; i++) {
    ticket = (await sql`
      INSERT INTO support_tickets (ref, guest_id, role, category, subject, order_id, listing_id, callback_phone, last_user_message_at, channel)
      VALUES (${randomRef()}, ${me.id}, ${role}, ${category}, ${subj}, ${oid}, ${lid}, ${callbackPhone}, now(), 'chat')
      ON CONFLICT (ref) DO NOTHING RETURNING *`)[0];
  }
  if (!ticket) throw new Error('could not draw a free reference number');
  // FOLLOWS ON (spec §4, owner 21 Nov 2026): a request started from a closed
  // one — or, failing that, raised within 30 days of a closed request on the
  // same booking — names it, so the team sees a history, not a pile of
  // disconnected tickets. Only this person's own closed requests count.
  let prior = null;
  try {
    prior = followsOn
      ? (await sql`SELECT id, ref FROM support_tickets WHERE id = ${Number(followsOn) || 0} AND guest_id = ${me.id} AND status IN ('resolved', 'closed') AND id <> ${ticket.id}`)[0]
      : null;
    if (!prior && oid) prior = (await sql`SELECT id, ref FROM support_tickets WHERE guest_id = ${me.id} AND order_id = ${oid} AND status IN ('resolved', 'closed')
                                            AND id <> ${ticket.id} AND COALESCE(closed_at, updated_at) > now() - interval '30 days' ORDER BY id DESC LIMIT 1`)[0];
    if (prior) await sql`UPDATE support_tickets SET follows_on_id = ${prior.id} WHERE id = ${ticket.id}`;
  } catch (err) { if (!notReady(err)) throw err; prior = null; }
  await sql`INSERT INTO support_messages (ticket_id, sender, body, created_at, via) VALUES (${ticket.id}, 'system',
              ${`Request raised from the Aerva Support chat: ${CATEGORIES[category].label}. Reference ${ticket.ref}.${prior ? ` Follows on from ${prior.ref}.` : ''}${callbackPhone ? ` Call back asked for on ${callbackPhone}.` : ''}`}, now() - interval '1 millisecond', 'chat')`;
  // The transcript used to be pasted here as ONE support_messages row
  // tagged sender 'user'. That is why the Timeline showed a wall of grey
  // text — and worse, why the assistant's own words were recorded as the
  // guest's: on 14 Nov 2026 "You" was credited with "I can see you have
  // three listings as a host on Aerva", which the guest never said.
  //
  // It is no longer needed. handoff() in _support-chat.js now stamps the
  // chat messages themselves with this ticket's id, so the conversation IS
  // the record, every line with its real sender and its real time. The
  // flat text still goes to the team in the email below, which is the one
  // place a transcript genuinely helps.
  // Owner, 22 Nov 2026: "do separate chat for separate issues".
  await logAudit(sql, { action: 'support_request_created', success: true, actorType: 'guest', actorIdentifier: String(guestId),
    targetType: 'support_ticket', targetId: ticket.id, metadata: { ref: ticket.ref, category, role, orderId: oid, via: 'chat' } });
  await sendEmail(SUPPORT_INBOX(), `${callbackPhone ? 'CALL BACK — ' : ''}New chat request ${ticket.ref}: ${CATEGORIES[category].label}`,
    `<p><strong>${esc(subj)}</strong> · ${esc(CATEGORIES[category].label)} · from ${esc(me.name || '')} (${esc(me.email || 'no email')})${oid ? ' · booking #' + oid : ''}</p>
     ${callbackPhone ? `<p style="font-size:16px;"><strong>Call them back on ${esc(callbackPhone)}</strong></p>` : ''}
     <p>The assistant handed this conversation over:</p>
     <blockquote style="margin:12px 0; padding:10px 14px; background:#f6f1ea; border-left:3px solid #a9884f; white-space:pre-wrap;">${esc(text)}</blockquote>
     <p>Answer it in Admin → Support — your reply appears in their Aerva Support chat in Messages.</p>`);
  return ticket;
}

function ticketView(t) {
  return {
    ref: t.ref, category: t.category, categoryLabel: (CATEGORIES[t.category] || {}).label || 'Request',
    subject: t.subject, status: t.status, statusLabel: STATUS_LABELS[t.status] || t.status, role: t.role,
    orderId: t.order_id, listingId: t.listing_id, bookingName: t.suite_name || null, bookingCode: t.confirmation_code || null, listingName: t.property_name || null,
    createdAt: t.created_at, updatedAt: t.updated_at, callbackPhone: t.callback_phone || null,
    unread: !!(t.last_support_message_at && (!t.user_last_seen_at || new Date(t.last_support_message_at) > new Date(t.user_last_seen_at)))
  };
}

async function listRequests(sql, guestId) {
  try {
    const rows = await sql`
      SELECT t.*, o.suite_name, o.confirmation_code, l.property_name FROM support_tickets t
      LEFT JOIN orders o ON o.id = t.order_id LEFT JOIN listings l ON l.id = t.listing_id
      WHERE t.guest_id = ${guestId} AND COALESCE(to_jsonb(t)->>'channel', 'web') <> 'signed_out' ORDER BY t.updated_at DESC LIMIT 100`;
    return rows.map(ticketView);
  } catch (err) { if (notReady(err)) return []; throw err; }
}

async function ownTicket(sql, guestId, ref) {
  let t;
  try {
    t = (await sql`
      SELECT t.*, o.suite_name, o.confirmation_code, l.property_name FROM support_tickets t
      LEFT JOIN orders o ON o.id = t.order_id LEFT JOIN listings l ON l.id = t.listing_id
      WHERE t.ref = ${String(ref || '').trim().toUpperCase()} AND t.guest_id = ${guestId}
        AND COALESCE(to_jsonb(t)->>'channel', 'web') <> 'signed_out'`)[0];
  } catch (err) { if (notReady(err)) throw NOT_READY(); throw err; }
  if (!t) throw userError('That request could not be found on your account.', 404);
  return t;
}

// The request and its conversation (never the support team's internal notes).
// Opening it marks the replies as seen.
async function getRequest(sql, guestId, ref) {
  const t = await ownTicket(sql, guestId, ref);
  // via comes along so the page can tell an ordinary message from the
  // assistant transcript that older chat requests carry (see below).
  const msgs = await sql`SELECT id, sender, body, attachments, created_at, to_jsonb(m)->>'via' AS via FROM support_messages m
                         WHERE ticket_id = ${t.id} AND internal = false ORDER BY created_at, id`;
  await sql`UPDATE support_tickets SET user_last_seen_at = now() WHERE id = ${t.id}`;
  const hostCancel = await require('./_host-cancel-confirm').forTicket(sql, t.id, guestId);
  return {
    ...ticketView(t), unread: false, hostCancel,
    canReply: t.status !== 'closed', canClose: !['closed'].includes(t.status),
    // Resolved: the person is asked whether it is, and for a rating, before it closes.
    askFeedback: t.status === 'resolved',
    autoCloseAt: t.status === 'resolved' && t.resolved_at ? new Date(new Date(t.resolved_at).getTime() + FEEDBACK_HOURS * 3600e3).toISOString() : null,
    // When Aerva's first answer is promised by — the status strip says it,
    // so nobody has to count 48 hours themselves (owner, 12 Nov 2026).
    firstReplyBy: t.first_response_at ? null : new Date(new Date(t.created_at).getTime() + FIRST_RESPONSE_HOURS * 3600e3).toISOString(),
    feedback: t.feedback_at ? { rating: t.feedback_rating, comment: t.feedback_comment, resolved: t.feedback_resolved, at: t.feedback_at } : null,
    autoClosed: t.auto_closed === true,
    // THE ASSISTANT TRANSCRIPT IS NOT A MESSAGE (owner, 22 Nov 2026: "AI
    // conversation is confusing here").
    //
    // Requests raised from the chat before 22 Nov 2026 carry the whole
    // assistant conversation pasted into one row, tagged via
    // 'chat-transcript' and credited to whoever happened to be the sender
    // — so the page showed a wall of "[8:32 pm] Guest: …" lines inside a
    // single bubble, as if the person had said all of it in one breath.
    // New requests do not create that row at all: the chat messages
    // themselves are stamped with the ticket. The old ones still exist and
    // will for two years, so they are marked here and the page folds them
    // away behind a line saying what they are, rather than dropping them
    // and losing what the person actually described.
    messages: msgs.map(m => ({ id: m.id, from: m.sender === 'user' ? 'you' : m.sender === 'support' ? 'Aerva Support' : 'Aerva',
                               kind: m.via === 'chat-transcript' ? 'transcript' : 'message',
                               body: m.body, files: Array.isArray(m.attachments) ? m.attachments : [], at: m.created_at }))
  };
}

async function replyToRequest(sql, { guestId, ref, text, attachments }) {
  const t = await ownTicket(sql, guestId, ref);
  if (t.status === 'closed') throw userError('This request is closed. Please raise a new one and mention ' + t.ref + '.', 409);
  const body = clean(text, REPLY_MAX);
  const files = cleanFiles(attachments);
  if (!body && !files.length) throw userError('Write your reply first.');
  const recent = await countRecentAttempts(sql, { action: 'support_request_reply', windowMinutes: 60, byActor: String(guestId) });
  if (recent >= MAX_REPLIES_PER_HOUR) throw userError('Too many replies in a short time. Please wait a little and try again.', 429);
  await appendUserMessage(sql, t, { body, files, actor: String(guestId) });
  return getRequest(sql, guestId, t.ref);
}

// The person adds to their request (web, or the Support chat with via = 'chat').
//
// A CLOSED request takes no more messages. Owner, 21 Nov 2026: "once it is
// closed, guest has to open new request only and messages should be
// disabled on closed request", then "resolved is closed only. Same rules
// applies" — so a resolved request is refused here as well.
//
// Refused on the SERVER, not only by hiding the composer: a disabled
// textarea is a suggestion, and this rule decides whether a request can
// come back to life.
//
// A guest replying while the request is waiting on THEM is a different
// thing — that is them answering, not reopening — so it still moves back
// to the team below.
async function appendUserMessage(sql, t, { body, files = [], actor, via = null, notify = true, auditAction = 'support_request_reply', auditExtra = {} }) {
  if (CLOSED_STATUSES.includes(String(t.status || ''))) {
    throw userError(`This request (${t.ref}) is closed, so it cannot take new messages. Please start a new request — mention ${t.ref} in it and we will have the history.`, 409);
  }
  const row = via
    ? (await sql`INSERT INTO support_messages (ticket_id, sender, body, attachments, via) VALUES (${t.id}, 'user', ${body || '(files attached)'}, ${JSON.stringify(files)}::jsonb, ${via}) RETURNING id`)[0]
    : (await sql`INSERT INTO support_messages (ticket_id, sender, body, attachments) VALUES (${t.id}, 'user', ${body || '(files attached)'}, ${JSON.stringify(files)}::jsonb) RETURNING id`)[0];
  await sql`UPDATE support_tickets SET last_user_message_at = now(), updated_at = now(), user_last_seen_at = now(),
              -- Only "waiting on you" comes back to the team, and that is
              -- the guest answering a question, not reviving a finished
              -- request. 'resolved' used to be here too (the "is it
              -- sorted? / not yet" path); it is closed now, and the guard
              -- above means this never sees one.
              status = CASE WHEN status = ${WAITING_ON_GUEST} THEN 'open' ELSE status END
            WHERE id = ${t.id}`;
  await logAudit(sql, { action: auditAction, success: true, actorType: 'guest', actorIdentifier: String(actor || ''),
    targetType: 'support_ticket', targetId: t.id, metadata: { ref: t.ref, files: files.length, via: via || (t.channel === 'signed_out' ? 'private_link' : 'web'), ...auditExtra } });
  if (notify) await sendEmail(SUPPORT_INBOX(), `Reply on ${t.ref}: ${t.subject}`,
    `<p>The person replied${via === 'chat' ? ' in the Support chat' : ''} on <strong>${esc(t.ref)}</strong> (${esc(t.subject)}):</p>
     <blockquote style="margin:12px 0; padding:10px 14px; background:#f6f1ea; border-left:3px solid #a9884f; white-space:pre-wrap;">${esc(body)}</blockquote>
     ${files.length ? `<p>${files.length} file${files.length === 1 ? '' : 's'} attached.</p>` : ''}<p>Answer it in Admin → Support.</p>`);
  return row;
}

// The person's feedback, and with it the end of the request.
//   resolved true:  closes it, with their rating (1–5) and any comment —
//                   asked when Aerva marks it resolved, and whenever they
//                   close it themselves.
//   resolved false: it is not sorted: opens again, with their comment as a
//                   message to the support team.
async function submitFeedback(sql, { guestId, ref, resolved, rating, comment }) {
  const t = await ownTicket(sql, guestId, ref);
  await applyFeedback(sql, t, { resolved, rating, comment, actor: String(guestId) });
  return getRequest(sql, guestId, t.ref);
}

// The feedback itself, for a ticket row (web or the Support chat). via: how it came in.
async function applyFeedback(sql, t, { resolved, rating, comment, actor, via = null }) {
  if (t.status === 'closed') throw userError('This request is already closed.', 409);
  const note = clean(comment, 1000);
  // "Not yet — this is still not right."
  //
  // This used to set the request back to 'open'. It no longer does. Owner,
  // 21 Nov 2026: "once it is closed, guest has to open new request only",
  // and then "resolved is closed only. Same rules applies" — so a resolved
  // request cannot be talked back to life, not even here.
  //
  // What it still does, and must: record that the guest said it was not
  // fixed, put their words where the team will see them, and tell the team
  // loudly. Losing that signal would be far worse than the reopen it
  // replaces — "we marked it resolved and they said it wasn't" is the most
  // useful sentence in a support system.
  //
  // The guest is then pointed at a new request carrying this one's
  // reference, so nobody has to repeat themselves.
  if (resolved === false) {
    if (note.length < 5) throw userError('Tell us what is still not right, so we can look at it properly.');
    if (via) await sql`INSERT INTO support_messages (ticket_id, sender, body, via) VALUES (${t.id}, 'user', ${note}, ${via})`;
    else await sql`INSERT INTO support_messages (ticket_id, sender, body) VALUES (${t.id}, 'user', ${note})`;
    try {
      await sql`UPDATE support_tickets SET updated_at = now(), user_last_seen_at = now(),
                  feedback_resolved = false, feedback_rating = NULL, feedback_comment = ${note}, feedback_at = now()
                WHERE id = ${t.id}`;
    } catch (err) {
      if (!notReady(err)) throw err;      // before migration_support_cases.sql: no feedback columns to write
      await sql`UPDATE support_tickets SET updated_at = now(), user_last_seen_at = now() WHERE id = ${t.id}`;
    }
    await sql`INSERT INTO support_messages (ticket_id, sender, body) VALUES (${t.id}, 'system',
                ${`You let us know this was not resolved. This request stays closed — please start a new one and mention ${t.ref}, and we will have the history.`})`;
    await logAudit(sql, { action: 'support_feedback', success: true, actorType: 'guest', actorIdentifier: String(actor || ''),
      targetType: 'support_ticket', targetId: t.id, metadata: { ref: t.ref, resolved: false, via: via || 'web' } });
    await sendEmail(SUPPORT_INBOX(), `NOT RESOLVED — ${t.ref}`, `<p>The person says <strong>${esc(t.ref)}</strong> (${esc(t.subject)}) was <strong>not</strong> resolved:</p>
      <blockquote style="margin:12px 0; padding:10px 14px; background:#f6f1ea; border-left:3px solid #a3402f; white-space:pre-wrap;">${esc(note)}</blockquote>
      <p>The request stays closed and they have been asked to raise a new one referring to ${esc(t.ref)}. If this should not have been marked resolved, reach them from Admin → Support.</p>`);
    return { reopened: false, startNewRequest: true, ref: t.ref };
  }
  const stars = Math.round(Number(rating));
  if (!(stars >= 1 && stars <= 5)) throw userError('Choose a rating from 1 to 5 stars first.');
  try {
    await sql`UPDATE support_tickets SET status = 'closed', closed_at = now(), updated_at = now(),
                feedback_resolved = true, feedback_rating = ${stars}, feedback_comment = ${note || null}, feedback_at = now()
              WHERE id = ${t.id} AND status <> 'closed'`;
  } catch (err) {
    if (!notReady(err)) throw err;        // before migration_support_cases.sql: closed, rating kept in the message below
    await sql`UPDATE support_tickets SET status = 'closed', closed_at = now(), updated_at = now() WHERE id = ${t.id} AND status <> 'closed'`;
  }
  await sql`INSERT INTO support_messages (ticket_id, sender, body) VALUES (${t.id}, 'system', ${`You confirmed this is resolved and closed it. Your rating: ${stars} of 5.${note ? ' Comment: ' + note : ''}`})`;
  await logAudit(sql, { action: 'support_feedback', success: true, actorType: 'guest', actorIdentifier: String(actor || ''),
    targetType: 'support_ticket', targetId: t.id, metadata: { ref: t.ref, resolved: true, rating: stars, via: via || 'web' } });
  return { closed: true, rating: stars };
}
// CLOSING IT THEMSELVES, AT ANY TIME (owner, 24 Nov 2026: "Customer can
// close issue at any time. hence provide option to close issue as well
// here"). With a rating it is the old "resolved, and how did we do" close.
// Without one it is simply closed by the person — sorted, or no longer
// needed — with their reason and note recorded for the team. Either way it
// is closed for good: a new request carries the reference if they need us
// again.
const CLOSE_REASONS = { sorted: 'It is sorted', not_needed: 'I no longer need help with this', other: 'Something else' };
async function closeRequest(sql, { guestId, ref, rating, comment, reason }) {
  if (rating != null && rating !== '') return submitFeedback(sql, { guestId, ref, resolved: true, rating, comment });
  const t = await ownTicket(sql, guestId, ref);
  if (CLOSED_STATUSES.includes(t.status)) throw userError('This request is already closed.', 409);
  const why = CLOSE_REASONS[reason] ? reason : 'other';
  const note = clean(comment, 1000);
  try {
    await sql`UPDATE support_tickets SET status = 'closed', closed_at = now(), updated_at = now(), user_last_seen_at = now(),
                feedback_resolved = ${why === 'sorted'}, feedback_comment = ${note || null}, feedback_at = now()
              WHERE id = ${t.id} AND status <> 'closed'`;
  } catch (err) {
    if (!notReady(err)) throw err;
    await sql`UPDATE support_tickets SET status = 'closed', closed_at = now(), updated_at = now() WHERE id = ${t.id} AND status <> 'closed'`;
  }
  await sql`INSERT INTO support_messages (ticket_id, sender, body) VALUES (${t.id}, 'system',
              ${`You closed this request — “${CLOSE_REASONS[why]}”.${note ? ` Your note: “${note.replace(/[.\s]+$/, '')}”.` : ''} If you need us again, start a new request and mention ${t.ref}.`})`;
  await logAudit(sql, { action: 'support_closed_by_person', success: true, actorType: 'guest', actorIdentifier: String(guestId),
    targetType: 'support_ticket', targetId: t.id, metadata: { ref: t.ref, reason: why, note: note || null, was: t.status } });
  return getRequest(sql, guestId, t.ref);
}

// Resolved requests nobody answered: closed 48 hours after being resolved,
// with no feedback. Run by the scheduler.
async function autoCloseResolved(sql, { limit = 100 } = {}) {
  let rows;
  try {
    rows = await sql`UPDATE support_tickets SET status = 'closed', closed_at = now(), updated_at = now(), auto_closed = true
                     WHERE id IN (SELECT id FROM support_tickets WHERE status = 'resolved'
                                    AND resolved_at < now() - make_interval(hours => ${FEEDBACK_HOURS}) ORDER BY resolved_at LIMIT ${limit})
                       AND status = 'resolved'
                     RETURNING id, ref, subject, guest_id, to_jsonb(support_tickets)->>'channel' AS channel,
                               COALESCE(to_jsonb(support_tickets)->>'contact_email', to_jsonb(support_tickets)->>'account_email') AS contact_email`;
  } catch (err) { if (notReady(err)) return { closed: 0 }; throw err; }
  for (const t of rows) {
    await sql`INSERT INTO support_messages (ticket_id, sender, body) VALUES (${t.id}, 'system', ${`Closed automatically ${FEEDBACK_HOURS} hours after it was resolved, with no feedback.`})`;
    await logAudit(sql, { action: 'support_auto_closed', success: true, actorType: 'system', actorIdentifier: 'support',
      targetType: 'support_ticket', targetId: t.id, metadata: { ref: t.ref } });
    // Raised without signing in: only ever the address the person gave (never the account's).
    if (t.channel === 'signed_out') {
      await signedOutNotice(sql, t, { closed: true, auto: true });
      continue;
    }
    const g = t.guest_id ? (await sql`SELECT email FROM guests WHERE id = ${t.guest_id}`)[0] : null;
    if (g && g.email) await sendEmail(g.email, `Your request ${t.ref} is closed`,
      `<h2 style="font-family:Georgia,serif; margin:0 0 8px;">Your request is closed</h2>
       <p><strong>${esc(t.subject)}</strong> · ${esc(t.ref)}</p>
       <p>We marked it resolved ${FEEDBACK_HOURS} hours ago and did not hear back, so it is now closed. If you still need help, raise a new request and mention ${esc(t.ref)}.</p>
       ${button(requestLink(t.ref), 'View your request')}`);
  }
  return { closed: rows.length, refs: rows.map(r => r.ref) };
}

// WAITING ON THE GUEST FOR 7 DAYS → CLOSED (owner, 21 Nov 2026; spec
// "Auto-close after 7 days"). Until 23 Nov 2026 only the constants and the
// pinned "closes in N days" existed: nothing actually closed these, so the
// pin promised something that never happened.
//
// The clock runs ONLY while the request waits on the guest, from Aerva's
// last message (the same moment the pinned strip counts from,
// _support-chat.js closesAtOf). Open or in progress — Aerva owes the
// answer — never closes, however long it waits; those show under Idle.
// Day 5: "we'll close this in 2 days unless you reply". On close: one
// email saying it closed and that a new request can be started. Each
// email is sent once (audit log).
async function autoCloseWaiting(sql, { limit = 100 } = {}) {
  const out = { warned: 0, closed: 0, refs: [] };
  const from = `COALESCE(last_support_message_at, updated_at, created_at)`;
  let warn = [], close = [];
  // Text with $1… parameters. The 0.x driver Aerva runs takes sql(text,
  // params) and has no sql.query — that was the "sql.query is not a
  // function" failing this job every run (Admin → Scheduled jobs, 25 Nov
  // 2026). The 1.x driver wants sql.query.
  const tq = (text, params) => typeof sql.query === 'function' ? sql.query(text, params) : sql(text, params);
  try {
    warn = await tq(`SELECT id, ref, subject, guest_id, COALESCE(to_jsonb(t)->>'channel', 'web') AS channel,
                                   COALESCE(to_jsonb(t)->>'contact_email', to_jsonb(t)->>'account_email') AS contact_email, ${from} AS since
                              FROM support_tickets t WHERE status = $1 AND ${from} < now() - make_interval(days => $2)
                               AND ${from} >= now() - make_interval(days => $3)
                               AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'support_autoclose_warned' AND a.target_type = 'support_ticket'
                                                AND a.target_id = t.id AND a.created_at > ${from})
                             ORDER BY id LIMIT $4`, [WAITING_ON_GUEST, AUTO_CLOSE_WARN_DAYS, AUTO_CLOSE_DAYS, limit]);
    close = await tq(`UPDATE support_tickets SET status = 'closed', closed_at = now(), updated_at = now(), auto_closed = true
                              WHERE id IN (SELECT id FROM support_tickets WHERE status = $1 AND ${from} < now() - make_interval(days => $2) ORDER BY id LIMIT $3)
                                AND status = $1
                              RETURNING id, ref, subject, guest_id, COALESCE(to_jsonb(support_tickets)->>'channel', 'web') AS channel,
                                        COALESCE(to_jsonb(support_tickets)->>'contact_email', to_jsonb(support_tickets)->>'account_email') AS contact_email`,
                             [WAITING_ON_GUEST, AUTO_CLOSE_DAYS, limit]);
  } catch (err) { if (notReady(err)) return out; throw err; }
  const emailOf = async (t) => t.channel === 'signed_out' ? t.contact_email
    : (t.guest_id ? ((await sql`SELECT email FROM guests WHERE id = ${t.guest_id}`)[0] || {}).email : null);
  for (const t of warn) {
    const to = await emailOf(t);
    if (to) await sendEmail(to, `We'll close ${t.ref} in 2 days unless you reply`,
      `<h2 style="font-family:Georgia,serif; margin:0 0 8px;">Still need help?</h2>
       <p><strong>${esc(t.subject)}</strong> · ${esc(t.ref)}</p>
       <p>We are waiting for your reply on this request. If we don't hear from you in the next 2 days, it will close. Replying keeps it open.</p>
       ${t.channel === 'signed_out' ? '' : button(requestLink(t.ref), 'Reply to your request')}`);
    await logAudit(sql, { action: 'support_autoclose_warned', success: true, actorType: 'system', actorIdentifier: 'support', targetType: 'support_ticket', targetId: t.id, metadata: { ref: t.ref } });
    out.warned++;
  }
  for (const t of close) {
    await sql`INSERT INTO support_messages (ticket_id, sender, body) VALUES (${t.id}, 'system', ${`Closed automatically: no reply from the guest for ${AUTO_CLOSE_DAYS} days.`})`;
    await logAudit(sql, { action: 'support_auto_closed', success: true, actorType: 'system', actorIdentifier: 'support', targetType: 'support_ticket', targetId: t.id, metadata: { ref: t.ref, why: 'no reply from the guest' } });
    const to = await emailOf(t);
    if (to) await sendEmail(to, `Your request ${t.ref} is closed`,
      `<h2 style="font-family:Georgia,serif; margin:0 0 8px;">Your request is closed</h2>
       <p><strong>${esc(t.subject)}</strong> · ${esc(t.ref)}</p>
       <p>We didn't hear back for ${AUTO_CLOSE_DAYS} days, so this request is now closed. If you still need help, start a new request — it will link to this one, so nobody asks you to repeat yourself.</p>`);
    out.closed++; out.refs.push(t.ref);
  }
  return out;
}

// The header bell: requests with a reply the person has not opened yet.
async function bellNotifications(sql, guestId) {
  try {
    const rows = await sql`SELECT ref, subject, last_support_message_at FROM support_tickets t
                           WHERE guest_id = ${guestId} AND last_support_message_at IS NOT NULL
                             AND COALESCE(to_jsonb(t)->>'channel', 'web') <> 'signed_out'
                             AND (user_last_seen_at IS NULL OR last_support_message_at > user_last_seen_at)
                           ORDER BY last_support_message_at DESC LIMIT 5`;
    const out = rows.map(r => ({
      id: 'support:' + r.ref + ':' + new Date(r.last_support_message_at).getTime(), kind: 'support',
      title: `Aerva Support replied: ${r.ref}`, body: r.subject,
      href: `index.html?view=help&request=${encodeURIComponent(r.ref)}`
    }));
    // Resolved and waiting for the person's word (closes by itself after 48 hours).
    const res = await sql`SELECT ref, subject, resolved_at FROM support_tickets t WHERE guest_id = ${guestId} AND status = 'resolved'
                          AND COALESCE(to_jsonb(t)->>'channel', 'web') <> 'signed_out' ORDER BY resolved_at DESC LIMIT 5`;
    res.forEach(r => {
      if (out.some(o => o.href.endsWith(encodeURIComponent(r.ref)))) return;
      out.push({ id: 'support-feedback:' + r.ref + ':' + new Date(r.resolved_at).getTime(), kind: 'action',
        title: `Is ${r.ref} resolved? Tell us`, body: `${r.subject} — rate how we did. It closes by itself 48 hours after it was resolved.`,
        href: `index.html?view=help&request=${encodeURIComponent(r.ref)}` });
    });
    return out;
  } catch (err) { return []; }
}

// ---------------------------------------------------------------- the support team's side

// How many incidents a page holds. Counted in incidents, not requests, so
// a page never arrives with one side of a concern on it and the other side
// overleaf (owner, 15 Nov 2026).
const PER_PAGE = 25;

// How the search term is compared. "contains" is the default, so somebody
// who just types into the box gets what they always did.
const MATCH_MODES = {
  contains: 'Contains',
  equals: 'Equals',
  not_equals: 'Does not equal',
  blank: 'No booking attached'
};

async function adminList(sql, { status = 'active', q = '', page = 1, match = 'contains' } = {}) {
  // 'active' and 'open' are the same set (OPEN_STATUSES); 'closed' is the
  // other one; a single status name filters to just that one. Anything
  // unrecognised falls back to open rather than showing everything, so a
  // stray query string never buries the team in resolved requests.
  //
  // 'idle' is not a status anybody sets: it is an open request nobody has
  // written on for IDLE_DAYS. It belongs inside Open, never beside it —
  // a request slipping through the cracks should get louder, not move
  // somewhere nobody looks (owner, 21 Nov 2026: "Keep idle as well").
  const want = status === 'all' ? null
    : status === 'active' || status === 'open' || status === 'idle' ? OPEN_STATUSES
    : status === 'closed' ? CLOSED_STATUSES
    : STATUSES.includes(status) ? [status]
    : OPEN_STATUSES;
  const onlyIdle = status === 'idle';
  const term = String(q || '').trim().slice(0, 80);
  const mode = Object.prototype.hasOwnProperty.call(MATCH_MODES, String(match)) ? String(match) : 'contains';
  const pageNo = Math.max(1, Math.min(10000, Math.floor(Number(page) || 1)));
  const from = (pageNo - 1) * PER_PAGE;
  let rows, counts, idleCount = 0;
  try {
    rows = await sql`
      WITH base AS (
      SELECT t.id, t.ref, t.category, t.subject, t.status, t.role, t.order_id, t.listing_id, t.callback_phone,
             COALESCE(to_jsonb(t)->>'channel', 'web') AS channel, COALESCE((to_jsonb(t)->>'urgent')::boolean, false) AS urgent,
             (to_jsonb(t)->>'feedback_rating')::int AS feedback_rating, (to_jsonb(t)->>'auto_closed')::boolean AS auto_closed,
             t.created_at, t.updated_at, t.first_response_at, t.last_user_message_at, t.last_support_message_at,
             g.name AS person_name, COALESCE(g.email, to_jsonb(t)->>'contact_email') AS person_email,
             to_jsonb(t)->>'contact_email' AS contact_email, to_jsonb(t)->>'account_email' AS account_email,
             (COALESCE(to_jsonb(t)->>'channel', 'web') = 'signed_out') AS signed_out,
             (t.first_response_at IS NULL AND t.status NOT IN ('resolved', 'closed')
               AND t.created_at < now() - make_interval(hours => ${FIRST_RESPONSE_HOURS})) AS overdue,
             (t.status NOT IN ('resolved', 'closed') AND t.last_user_message_at IS NOT NULL AND (t.last_support_message_at IS NULL OR t.last_user_message_at > t.last_support_message_at)) AS awaiting_us
             ,
             -- The incident this request belongs to: one concern that
             -- opened a request for the guest AND one for the host
             -- (owner, 15 Nov 2026). Both already carry the same booking
             -- and category, so nothing extra is stored.
             CASE WHEN t.order_id IS NOT NULL THEN 'o' || t.order_id || ':' || t.category END AS incident_key,
             -- Counted over the whole table, not the filtered page, so a
             -- card can say "the host side is resolved" rather than
             -- silently looking like a lone request.
             (SELECT count(*)::int FROM support_tickets s
               WHERE t.order_id IS NOT NULL AND s.order_id = t.order_id AND s.category = t.category AND s.id <> t.id) AS incident_others,
             o.confirmation_code AS incident_code, l.property_name AS incident_property,
             -- Who holds it, so the card can say so without a second call.
             to_jsonb(t)->>'assigned_to_email' AS assigned_to_email,
             -- Requests with no booking are their own incident of one.
             COALESCE(CASE WHEN t.order_id IS NOT NULL THEN 'o' || t.order_id || ':' || t.category END, 'i' || t.id::text) AS gk,
             -- Whether THIS request matches what was typed. Nothing is
             -- filtered out here: the filtering happens per incident
             -- further down, so searching the guest's reference brings
             -- back the whole concern rather than half of one (owner,
             -- 15 Nov 2026 — "search the incident and only that incident
             -- shows up and other hides"). The booking code and the
             -- property are searchable too, since those are what an
             -- incident is actually about.
             -- How the term is compared is the person's choice (owner,
             -- 15 Nov 2026: "add contains, equal, not equal, blank filter
             -- along. by default, contains should be used"). All of them
             -- look across the same fields: reference, subject, who raised
             -- it, the booking code and the property.
             (CASE
                WHEN ${mode} = 'blank' THEN t.order_id IS NULL
                WHEN ${mode} = 'equals' THEN (${term} <> '' AND (
                     lower(t.ref) = lower(${term}) OR lower(t.subject) = lower(${term})
                  OR lower(g.email) = lower(${term}) OR lower(g.name) = lower(${term})
                  OR lower(to_jsonb(t)->>'contact_email') = lower(${term}) OR lower(to_jsonb(t)->>'account_email') = lower(${term})
                  OR lower(o.confirmation_code) = lower(${term}) OR lower(l.property_name) = lower(${term})))
                WHEN ${mode} = 'not_equals' THEN (${term} = '' OR NOT COALESCE(
                     lower(t.ref) = lower(${term}) OR lower(t.subject) = lower(${term})
                  OR lower(g.email) = lower(${term}) OR lower(g.name) = lower(${term})
                  OR lower(to_jsonb(t)->>'contact_email') = lower(${term}) OR lower(to_jsonb(t)->>'account_email') = lower(${term})
                  OR lower(o.confirmation_code) = lower(${term}) OR lower(l.property_name) = lower(${term}), false))
                ELSE (${term} = '' OR t.ref ILIKE ${'%' + term + '%'} OR t.subject ILIKE ${'%' + term + '%'}
                  OR g.email ILIKE ${'%' + term + '%'} OR g.name ILIKE ${'%' + term + '%'}
                  OR to_jsonb(t)->>'contact_email' ILIKE ${'%' + term + '%'} OR to_jsonb(t)->>'account_email' ILIKE ${'%' + term + '%'}
                  OR o.confirmation_code ILIKE ${'%' + term + '%'} OR l.property_name ILIKE ${'%' + term + '%'})
              END) AS matched
      FROM support_tickets t LEFT JOIN guests g ON g.id = t.guest_id
      LEFT JOIN orders o ON o.id = t.order_id
      LEFT JOIN listings l ON l.id = COALESCE(t.listing_id, o.listing_id)
      WHERE (${want}::text[] IS NULL OR t.status = ANY(${want}::text[]))
        AND (${onlyIdle} = false OR t.updated_at < now() - make_interval(days => ${IDLE_DAYS}))
      ),
      -- "Can't sign in?" first (the person has no other way to reach us), then other urgent requests, then safety.
      --
      -- Ranked over the INCIDENT rather than the single request, so the two
      -- sides of one concern stay together and the pair sits where its most
      -- pressing half would have sat. Sorting them separately is what put
      -- the owner's two rows in different places in the queue.
      ranked AS (
        SELECT *,
               bool_or(signed_out AND status NOT IN ('resolved', 'closed')) OVER w AS g_access,
               bool_or(urgent AND status NOT IN ('resolved', 'closed')) OVER w AS g_urgent,
               bool_or(category = 'safety' AND status NOT IN ('resolved', 'closed')) OVER w AS g_safety,
               bool_or(first_response_at IS NULL) OVER w AS g_new,
               max(updated_at) OVER w AS g_updated,
               -- One side matching brings the whole incident back.
               bool_or(matched) OVER w AS g_matched
          FROM base
        WINDOW w AS (PARTITION BY gk)
      ),
      -- Numbered by INCIDENT, so a page holds whole concerns. Paging by
      -- row would put the guest's side at the bottom of one page and the
      -- host's at the top of the next, which is the thing being fixed.
      paged AS (
        SELECT *, dense_rank() OVER (ORDER BY g_access DESC, g_urgent DESC, g_safety DESC,
                                              g_new DESC, g_updated DESC, gk) AS grp
          FROM ranked
         WHERE g_matched          -- the search, applied to whole incidents
      )
      SELECT paged.*, (SELECT max(grp) FROM paged) AS total_incidents
        FROM paged
       WHERE grp > ${from} AND grp <= ${from + PER_PAGE}
       ORDER BY grp, (role = 'host'), id`;
    counts = await sql`SELECT status, count(*)::int AS n FROM support_tickets GROUP BY status`;
    // Idle is counted separately because it cuts across the open statuses
    // rather than being one of them.
    idleCount = (await sql`SELECT count(*)::int AS n FROM support_tickets
                            WHERE status = ANY(${OPEN_STATUSES}::text[])
                              AND updated_at < now() - make_interval(days => ${IDLE_DAYS})`)[0].n;
  } catch (err) { if (notReady(err)) return { ready: false, tickets: [], counts: {} }; throw err; }
  const total = rows.length ? Number(rows[0].total_incidents) || 0 : 0;
  return {
    ready: true, categories: CATEGORIES, statuses: STATUS_LABELS, matchModes: MATCH_MODES,
    counts: { ...Object.fromEntries(counts.map(c => [c.status, c.n])), idle: idleCount },
    idleDays: IDLE_DAYS,
    page: pageNo, perPage: PER_PAGE, totalIncidents: total, match: mode,
    pages: Math.max(1, Math.ceil(total / PER_PAGE)),
    tickets: rows.map(r => ({ ...r, categoryLabel: (CATEGORIES[r.category] || {}).label || r.category }))
  };
}

async function adminGet(sql, id) {
  const t = (await sql`
    SELECT t.*, g.name AS person_name, g.email AS person_email, g.phone AS person_phone,
           o.suite_name, o.arrival, o.departure, o.status AS booking_status, o.confirmation_code, o.total, o.guest_id AS booking_guest_id,
           to_jsonb(o)->>'deposit_amount' AS deposit_amount, to_jsonb(o)->>'deposit_status' AS deposit_status, o.payout_amount, to_jsonb(o)->>'guest_service_fee' AS guest_service_fee,
           l.property_name, l.status AS listing_status,
           -- The states the new "propose an action" entries are offered
           -- on (owner, 22 Nov 2026). Read here so the page never offers
           -- an action the server would then refuse.
           (to_jsonb(o)->>'payout_rest_held_at') IS NOT NULL AS payout_rest_held,
           EXISTS (SELECT 1 FROM listing_guest_blocks bk WHERE bk.listing_id = COALESCE(t.listing_id, o.listing_id) AND bk.guest_id = o.guest_id) AS guest_blocked_here,
           (SELECT (to_jsonb(hh)->>'payouts_held_at') IS NOT NULL FROM hosts hh WHERE hh.id = l.host_id) AS host_payouts_held,
           -- A natural disaster / government order cancellation waiting for a
           -- decision on this booking (owner, 16 Dec 2026: CR first, then Approvals).
           (SELECT cr.id FROM cancellation_requests cr WHERE cr.order_id = t.order_id AND cr.status = 'pending' AND cr.decided_at IS NULL
              AND cr.reason_code IN ('environmental', 'travel_restriction') ORDER BY cr.id DESC LIMIT 1) AS disaster_request_id,
           -- "Follows on from SR-…" (23 Nov 2026), and any that follow on from this one.
           (SELECT p.ref FROM support_tickets p WHERE p.id = (to_jsonb(t)->>'follows_on_id')::int) AS follows_on_ref,
           (to_jsonb(t)->>'follows_on_id')::int AS follows_on_id,
           (SELECT string_agg(n.ref, ', ' ORDER BY n.id) FROM support_tickets n WHERE (to_jsonb(n)->>'follows_on_id')::int = t.id) AS followed_by_refs
    FROM support_tickets t LEFT JOIN guests g ON g.id = t.guest_id
    LEFT JOIN orders o ON o.id = t.order_id LEFT JOIN listings l ON l.id = COALESCE(t.listing_id, o.listing_id)
    WHERE t.id = ${Number(id) || 0}`)[0];
  if (!t) throw userError('Request not found.', 404);
  // WHAT CAME BACK, not just that it was cancelled (owner, 14 Nov 2026:
  // "Cancelled shows Rs 7, is it just cancelled or refunded as well?").
  // A cancelled booking says nothing about money on its own: the guest may
  // have had it all back, part of it, Aerva credit instead, or nothing yet
  // because a refund is still pending or failed. Read from the refunds
  // table rather than from the booking's status, which cannot know.
  if (t.order_id) {
    const money = (await sql`SELECT
          COALESCE(sum(amount) FILTER (WHERE status NOT IN ('failed')), 0)::bigint AS back,
          COALESCE(sum(amount) FILTER (WHERE status = 'pending'), 0)::bigint AS pending,
          COALESCE(sum(amount) FILTER (WHERE status = 'failed'), 0)::bigint AS failed,
          count(*) FILTER (WHERE status = 'failed')::int AS failures
        FROM refunds WHERE order_id = ${t.order_id}`.catch(() => [{}]))[0] || {};
    const paise = (v) => Math.round(Number(v || 0) / 100);
    t.refunded = paise(money.back);
    t.refundPending = paise(money.pending);
    t.refundFailed = paise(money.failed);
    t.refundFailures = Number(money.failures || 0);
    // Aerva credit given INSTEAD of money going back to the card — the
    // natural-disaster path does this, and a booking that got credit looks
    // identical to one that got nothing if you only read the refunds table.
    t.creditGiven = Math.round(Number(((await sql`SELECT COALESCE(sum(amount), 0)::int AS n FROM fee_credits
                                                  WHERE source_order_id = ${t.order_id}`.catch(() => [{ n: 0 }]))[0] || {}).n) || 0);
  }
  const msgs = await sql`SELECT m.id, m.sender, m.internal, m.admin_email, m.body, m.attachments, m.created_at, to_jsonb(m)->>'via' AS via
                         FROM support_messages m WHERE m.ticket_id = ${t.id} ORDER BY m.created_at, m.id`;
  // WHAT THEY TOLD THE ASSISTANT (owner, 24 Nov 2026: "when it reached CR,
  // there is nothing received"). Since 22 Nov the chat messages are stamped
  // with the request instead of being pasted into it — but this view only
  // read support_messages, so a request raised from the chat opened with
  // nothing in it: not what they said, not the confirmation code they
  // typed, not the screenshots they sent. It is shown here, as one folded
  // conversation ahead of everything else, with every file they attached.
  const assistantTalk = await assistantConversation(sql, t.id);
  if (assistantTalk) msgs.unshift(assistantTalk);
  // Payments owed back that no booking carries (refund_payment), so the
  // representative can see them and propose giving them back.
  try { t.owed_back = t.guest_id ? await require('./_support-actions').owedBack(sql, t.guest_id) : []; } catch (e) { t.owed_back = []; }
  // The timeline in numbers: how long until the first reply, and until resolved.
  const mins = (a, b) => (a && b ? Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000)) : null);
  t.timings = { firstResponseMinutes: mins(t.created_at, t.first_response_at), resolvedMinutes: mins(t.created_at, t.resolved_at || t.closed_at),
                firstResponseDueAt: new Date(new Date(t.created_at).getTime() + FIRST_RESPONSE_HOURS * 3600e3).toISOString() };
  let caseNotes = [];
  try { caseNotes = await sql`SELECT * FROM support_case_notes WHERE ticket_id = ${t.id} ORDER BY created_at DESC, id DESC`; } catch (err) { if (!notReady(err)) throw err; }
  // The person's bookings, so the team can investigate without leaving the
  // request (owner, 10 Nov 2026): as a guest, and — for a host — the
  // bookings at their listings. Running and upcoming first, then the latest
  // past ones. Never fails the request view.
  const bookings = { asGuest: [], asHost: [] };
  if (t.guest_id) {
    const cols = (rows) => rows.map(r => ({ id: r.id, code: r.confirmation_code || null, suite: r.suite_name, arrival: String(r.arrival_day), departure: String(r.departure_day),
      nights: Number(r.nights) || 0, guests: Number(r.guests) || 0, status: r.status, when: r.stay_when, total: r.total == null ? null : Math.round(Number(r.total)),
      deposit: Math.round(Number(r.deposit_amount) || 0), depositStatus: r.deposit_status || null, refundPercent: r.refund_percent == null ? null : Number(r.refund_percent),
      cancelledBy: r.cancelled_by || null, openChange: !!r.open_change, openCancel: !!r.open_cancel, guestName: r.guest_name || null, thisRequest: Number(r.id) === Number(t.order_id) }));
    // "Today" is the property's own day (India time unless the listing says otherwise), not the database's UTC day:
    // before 5:30 am a stay starting today read "Upcoming" and one that ended yesterday "Staying now".
    const pick = (who) => sql`
      SELECT o.id, to_jsonb(o)->>'confirmation_code' AS confirmation_code, o.suite_name, o.arrival::text AS arrival_day, o.departure::text AS departure_day, o.nights, o.guests, o.status, o.total,
             to_jsonb(o)->>'deposit_amount' AS deposit_amount, to_jsonb(o)->>'deposit_status' AS deposit_status, to_jsonb(o)->>'refund_percent' AS refund_percent, to_jsonb(o)->>'cancelled_by' AS cancelled_by,
             CASE WHEN o.status <> 'paid' THEN 'cancelled' WHEN o.departure < (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), 'Asia/Kolkata'))::date THEN 'past' WHEN o.arrival <= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), 'Asia/Kolkata'))::date THEN 'now' ELSE 'upcoming' END AS stay_when,
             EXISTS (SELECT 1 FROM booking_changes c WHERE c.order_id = o.id AND c.status IN ('pending', 'accepted')) AS open_change,
             EXISTS (SELECT 1 FROM cancellation_requests c WHERE c.order_id = o.id AND c.status = 'pending') AS open_cancel,
             gg.name AS guest_name
      FROM orders o JOIN listings l ON l.id = o.listing_id LEFT JOIN guests gg ON gg.id = o.guest_id
      WHERE o.status IN ('paid', 'cancelled') AND ${who === 'guest'} = (o.guest_id = ${t.guest_id})
        AND (${who === 'guest'} OR l.host_id = (SELECT host_id FROM guests WHERE id = ${t.guest_id}))
        AND (${who === 'guest'} OR o.guest_id IS DISTINCT FROM ${t.guest_id})
      ORDER BY (o.id = ${Number(t.order_id) || 0}) DESC,
               CASE WHEN o.status = 'paid' AND o.departure >= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), 'Asia/Kolkata'))::date THEN 0 ELSE 1 END,
               CASE WHEN o.status = 'paid' AND o.departure >= (now() AT TIME ZONE COALESCE(NULLIF(btrim(l.timezone), ''), 'Asia/Kolkata'))::date THEN o.arrival END ASC, o.arrival DESC
      LIMIT 10`;
    try { bookings.asGuest = cols(await pick('guest')); } catch (err) { console.error('support: person bookings', err && err.message); }
    try { bookings.asHost = cols(await pick('host')); } catch (err) { console.error('support: host bookings', err && err.message); }
  }
  // Every proposal on this request with its whole trail — who proposed it,
  // who changed it, who decided, who signed it off — so the timeline can
  // show one block per decision instead of three notes to piece together
  // (owner, 14 Nov 2026). Never fails the request view.
  let actions = [];
  try { actions = await require('./_support-actions').forTicket(sql, t.id); } catch (err) { console.error('support: actions', err && err.message); }
  // The first decision on the case: was the host needed, and what did they
  // say (owner, 14 Nov 2026). Shown to the representative, the reviewer and
  // the super admin alike.
  let host = null;
  try { host = await hostStep(sql, t.id); } catch (err) { console.error('support: host step', err && err.message); }
  // The host's own channel, brought in beside the request's (owner,
  // 14 Nov 2026: "cr will get both chat side by side"). Two separate
  // conversations — the guest never sees this one — shown together so the
  // representative can work from both and cannot confuse them.
  let hostThread = [];
  if (t.order_id) {
    try {
      hostThread = await sql`SELECT m.id, m.sender_type, m.display_text, m.created_at, m.audience, m.photo_urls
                             FROM messages m JOIN conversations c ON c.id = m.conversation_id
                             WHERE c.order_id = ${t.order_id} AND m.unsent_at IS NULL
                               AND COALESCE(m.audience, 'both') IN ('both', 'host')
                             ORDER BY m.created_at, m.id`;
    } catch (err) { console.error('support: host thread', err && err.message); }
  }
  return { ticket: { ...t, categoryLabel: (CATEGORIES[t.category] || {}).label || t.category }, messages: msgs, statuses: STATUS_LABELS,
           caseNotes, caseRecord: caseNotes[0] || null, conduct: CONDUCT, otherParty: !!(t.order_id || t.listing_id), bookings, actions, host,
           horizon: horizon(t, actions, host, caseNotes),
           // Why this is stuck and how to clear it, from the causes
           // actually recorded against the booking (_remedy.js).
           remedy: await require('./_remedy').remedyFor(sql, t, { actions, host }),
           hostThread: hostThread.map(m => ({ id: m.id, from: m.sender_type, text: m.display_text, at: m.created_at,
             audience: m.audience || 'both', photos: m.photo_urls || [] })) };
}

// The support team's record of a request: the issue as understood, the
// outcome, and how the person who raised it (and the other party) behaved.
// Every save is a new row, so the whole history stays with the reference.
async function adminSaveCase(sql, { id, summary, outcome, requesterConduct, otherConduct, conductNote, adminEmail = 'admin', audit = {} }) {
  const t = (await sql`SELECT id, ref FROM support_tickets WHERE id = ${Number(id) || 0}`)[0];
  if (!t) throw userError('Request not found.', 404);
  const sum = clean(summary, 4000), out = clean(outcome, 4000), note = clean(conductNote, 1000);
  if (requesterConduct && !CONDUCT[requesterConduct]) throw userError('Choose how the person behaved.');
  if (otherConduct && !CONDUCT[otherConduct]) throw userError('Choose how the other party behaved.');
  if (!sum && !out && !requesterConduct && !otherConduct && !note) throw userError('Write the summary, the outcome or the behaviour first.');
  try {
    await sql`INSERT INTO support_case_notes (ticket_id, summary, outcome, requester_conduct, other_party_conduct, conduct_note, admin_email)
              VALUES (${t.id}, ${sum || null}, ${out || null}, ${requesterConduct || null}, ${otherConduct || null}, ${note || null}, ${adminEmail})`;
  } catch (err) { if (notReady(err)) throw userError('Run migration_support_cases.sql in Neon first.', 503); throw err; }
  await logAudit(sql, { action: 'support_case_recorded', success: true, actorType: 'admin', ...audit, targetType: 'support_ticket', targetId: t.id,
    metadata: { ref: t.ref, requesterConduct: requesterConduct || null, otherConduct: otherConduct || null } });
  return adminGet(sql, t.id);
}

// A reply (emailed to the person) or an internal note (never shown), and/or
// a new status. status: one of STATUSES, or null to leave it.
async function adminReply(sql, { id, text, status = null, internal = false, adminEmail = 'admin', audit = {} }) {
  const t = (await sql`SELECT t.*, g.email AS person_email, g.name AS person_name FROM support_tickets t LEFT JOIN guests g ON g.id = t.guest_id WHERE t.id = ${Number(id) || 0}`)[0];
  if (!t) throw userError('Request not found.', 404);
  // Raised without signing in ("Can't sign in?"): the person follows it on
  // their private request page (signedOutView). A reply or a new status sends
  // a short notice with a link to it — never the reply itself — to the
  // address they gave, never to the email on the account.
  const signedOut = t.channel === 'signed_out';
  if (signedOut) t.person_email = t.contact_email || t.account_email || null;
  const body = clean(text, REPLY_MAX);
  if (status !== null && !STATUSES.includes(status)) throw userError('Unknown status.');
  if (!body && status === null) throw userError('Write a reply, or choose a new status.');
  if (t.status === 'closed' && body && !internal) throw userError('This request is closed. Reopen it first (set a status) to reply.', 409);
  // Resolved or closed only with a complete case record: the issue as
  // understood, the outcome, and the behaviour (of the other party too, when
  // a booking or listing is involved).
  if ((status === 'resolved' || status === 'closed') && status !== t.status) {
    let c = null;
    try { c = (await sql`SELECT * FROM support_case_notes WHERE ticket_id = ${t.id} ORDER BY created_at DESC, id DESC LIMIT 1`)[0] || null; }
    catch (err) { if (!notReady(err)) throw err; c = undefined; }
    if (c !== undefined) {
      const missing = [];
      if (!c || !c.summary) missing.push('the summary of the issue');
      if (!c || !c.outcome) missing.push('the outcome');
      if (!c || !c.requester_conduct) missing.push('how the person behaved');
      if ((t.order_id || t.listing_id) && (!c || !c.other_party_conduct)) missing.push('how the other party behaved');
      if (missing.length) throw userError(`Record ${missing.join(', ')} in the case record first.`, 409);
    }
  }
  if (body) {
    await sql`INSERT INTO support_messages (ticket_id, sender, internal, admin_email, body) VALUES (${t.id}, 'support', ${!!internal}, ${adminEmail}, ${body})`;
  }
  const replied = !!body && !internal;
  const next = status || (replied && ['open', 'in_progress'].includes(t.status) ? 'waiting_on_you' : t.status);
  await sql`UPDATE support_tickets SET
              status = ${next}, updated_at = now(),
              first_response_at = CASE WHEN ${replied} THEN COALESCE(first_response_at, now()) ELSE first_response_at END,
              last_support_message_at = CASE WHEN ${replied} THEN now() ELSE last_support_message_at END,
              resolved_at = CASE WHEN ${next} = 'resolved' THEN COALESCE(resolved_at, now()) WHEN ${next} IN ('open', 'in_progress', 'waiting_on_you') THEN NULL ELSE resolved_at END,
              closed_at = CASE WHEN ${next} = 'closed' THEN COALESCE(closed_at, now()) ELSE NULL END
            WHERE id = ${t.id}`;
  if (next !== t.status) {
    await sql`INSERT INTO support_messages (ticket_id, sender, body) VALUES (${t.id}, 'system', ${'Status: ' + STATUS_LABELS[next]})`;
    // Resolved (again): a fresh question to the person.
    if (next === 'resolved') {
      try { await sql`UPDATE support_tickets SET feedback_rating = NULL, feedback_comment = NULL, feedback_resolved = NULL, feedback_at = NULL WHERE id = ${t.id}`; }
      catch (err) { if (!notReady(err)) throw err; }
    }
  }
  await logAudit(sql, { action: internal ? 'support_internal_note' : replied ? 'support_replied' : 'support_status_changed', success: true,
    actorType: 'admin', ...audit, targetType: 'support_ticket', targetId: t.id, metadata: { ref: t.ref, from: t.status, to: next } });
  // The person hears about a reply, or the request being resolved or closed.
  if (signedOut && t.person_email && (replied || next !== t.status)) {
    const sent = await signedOutNotice(sql, { ...t, contact_email: t.person_email, status: next }, { replied, closed: next === 'closed' });
    if (sent) await sql`INSERT INTO support_messages (ticket_id, sender, internal, body) VALUES (${t.id}, 'system', true,
                ${'Notice emailed to ' + t.person_email + ' (' + (replied ? 'a reply' : 'status ' + STATUS_LABELS[next]) + '; without the reply text, with a private link to the request).'})`;
  } else if (!signedOut && t.person_email && (replied || (next !== t.status && ['resolved', 'closed', 'waiting_on_you'].includes(next)))) {
    const what = replied ? 'Aerva Support has replied' : `Your request is now: ${STATUS_LABELS[next]}`;
    await sendEmail(t.person_email, `${what} — ${t.ref}`,
      `<h2 style="font-family:Georgia,serif; margin:0 0 8px;">${esc(what)}</h2>
       ${SAY.refBlock({ code: t.order_id ? await bookingCode(sql, t.order_id) : null, ref: t.ref })}
       <p><strong>${esc(t.subject)}</strong> · ${esc(t.ref)}</p>
       ${replied ? `<blockquote style="margin:12px 0; padding:10px 14px; background:#f6f1ea; border-left:3px solid #a9884f; white-space:pre-wrap;">${esc(body)}</blockquote>` : ''}
       ${next === 'resolved' ? `<p><strong>How did we do?</strong> Rate this request on the link below — it takes a moment and we read every one. If something is still not right, start a new request and mention ${esc(t.ref)}; we will have the whole history in front of us.</p>` : ''}
       ${button(requestLink(t.ref), next === 'closed' ? 'View your request' : next === 'resolved' ? 'Tell us how we did' : 'View and reply')}
       ${SAY.nextStep(next === 'resolved'
          ? `Your turn: confirm it is sorted, or say what is still wrong. If we do not hear from you it closes by itself in ${FEEDBACK_HOURS} hours.`
          : next === 'closed' ? 'Nothing for you to do. If it comes back, raise a new request and mention this number.'
          : replied ? 'Your turn: reply on the request page whenever you are ready — nothing closes while you are answering.'
          : 'Nothing for you to do — Aerva comes back to you on the request page.')}
       <p style="font-size:13px; color:#6e675d;">Please reply on the request page rather than to this email, so everything stays in one place.</p>`);
  }
  const out = await adminGet(sql, t.id);
  return out;
}

// Deleting an account: what the person wrote goes; the record that a
// request existed stays (without their words), like booking records.
async function eraseForAccount(sql, guestId) {
  try {
    await sql`UPDATE support_messages m SET body = '[deleted]', attachments = '[]'::jsonb
              FROM support_tickets t WHERE m.ticket_id = t.id AND t.guest_id = ${guestId} AND m.sender = 'user'`;
    await sql`UPDATE support_tickets SET subject = '[deleted]', callback_phone = NULL WHERE guest_id = ${guestId}`;
    try { await sql`UPDATE support_tickets SET feedback_comment = NULL WHERE guest_id = ${guestId}`; }
    catch (e) { require('./_not-migrated').skipIfMissing(e, 'clearing support feedback'); }
    try { await sql`DELETE FROM support_chat_messages WHERE guest_id = ${guestId}`; } catch (e) { /* before the support chat migration */ }
  } catch (err) { if (!notReady(err)) throw err; }
}

// ---------------------------------------------------------------- requests Aerva opens itself
// A request Aerva opens for a person about a booking (e.g. an emergency
// cancellation the host has not answered, _cancellations.js): it shows in
// their Support → My requests and in the bell as a message from Aerva
// Support, and in Admin → Support (urgent first). Returns the ticket, or
// null before the support tables exist. Never sends the generic
// acknowledgement — the caller emails what matters.
async function openSystemRequest(sql, { guestId, role = 'guest', category = 'cancellation_refund', subject, body, orderId = null, urgent = false, status = 'in_progress' }) {
  try {
    let ticket;
    for (let i = 0; i < 20 && !ticket; i++) {
      ticket = (await sql`
        INSERT INTO support_tickets (ref, guest_id, role, category, subject, order_id, status, last_support_message_at, first_response_at)
        VALUES (${randomRef()}, ${guestId}, ${role}, ${category}, ${clean(subject, SUBJECT_MAX)}, ${orderId}, ${['open', 'in_progress'].includes(status) ? status : 'in_progress'}, now(), now())
        ON CONFLICT (ref) DO NOTHING RETURNING *`)[0];
    }
    if (!ticket) return null;
    if (urgent) { try { await sql`UPDATE support_tickets SET urgent = true WHERE id = ${ticket.id}`; } catch (e) { /* column not there yet */ } }
    await sql`INSERT INTO support_messages (ticket_id, sender, body, created_at) VALUES (${ticket.id}, 'system', ${`Request opened by Aerva. Reference ${ticket.ref}.`}, now() - interval '1 millisecond')`;
    await sql`INSERT INTO support_messages (ticket_id, sender, body) VALUES (${ticket.id}, 'support', ${String(body || '').slice(0, BODY_MAX)})`;
    await logAudit(sql, { action: 'support_request_created', success: true, actorType: 'system', actorIdentifier: 'aerva',
      targetType: 'support_ticket', targetId: ticket.id, metadata: { ref: ticket.ref, category, role, orderId, opened: 'by_aerva' } });
    return ticket;
  } catch (err) { if (notReady(err)) return null; throw err; }
}
// Adds an update from Aerva to such a request (shows as unread for the person).
// resolve: true closes it as resolved. Never throws.
async function systemUpdate(sql, ticketId, body, { resolve = false } = {}) {
  if (!ticketId) return;
  try {
    await sql`INSERT INTO support_messages (ticket_id, sender, body) VALUES (${ticketId}, 'support', ${String(body || '').slice(0, BODY_MAX)})`;
    if (resolve) {
      await sql`UPDATE support_tickets SET last_support_message_at = now(), updated_at = now(), status = 'resolved', resolved_at = now() WHERE id = ${ticketId} AND status NOT IN ('resolved', 'closed')`;
      try { await sql`UPDATE support_tickets SET urgent = false WHERE id = ${ticketId}`; } catch (e) { /* column not there yet */ }
    } else {
      await sql`UPDATE support_tickets SET last_support_message_at = now(), updated_at = now() WHERE id = ${ticketId}`;
    }
  } catch (err) { console.error('support update not written:', ticketId, err.message); }
}

// One line for the record of a withdrawal: the account, the time in IST,
// and the address and device it came from. Never throws.
async function withdrawalRecord(sql, guestId, ctx = {}, what = 'request') {
  let who = 'account #' + guestId;
  try { const g = (await sql`SELECT name, email FROM guests WHERE id = ${guestId}`)[0]; if (g) who = `${g.name || 'Guest'} (${g.email || 'no email'}, account #${guestId})`; } catch (e) { /* the id is enough */ }
  const when = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
  return `Withdrawal record: the ${what} was withdrawn by ${who} on ${when} IST, signed in, from IP ${ctx.ip || 'unknown'}${ctx.userAgent ? ' using ' + String(ctx.userAgent).slice(0, 160) : ''}.`;
}

// The person withdrew what this request was about (a cancellation or a
// change), so the request closes by itself (owner, 16 Dec 2026: "it should be
// automatically closed with the email and notification that request has been
// withdrawn"). The note goes on the request, its bell shows it, and the owner
// of the request is emailed. Never throws.
async function closeWithdrawn(sql, ticketId, { note, by = 'guest', record = null } = {}) {
  if (!ticketId) return false;
  try {
    const t = (await sql`SELECT t.id, t.ref, t.subject, t.status, g.email, g.name FROM support_tickets t LEFT JOIN guests g ON g.id = t.guest_id WHERE t.id = ${ticketId}`)[0];
    if (!t || t.status === 'closed') return false;
    const body = note || (by === 'guest'
      ? 'The guest has withdrawn this request, so it is now closed. No further action is needed.'
      : 'This request has been withdrawn, so it is now closed. No further action is needed.');
    await sql`INSERT INTO support_messages (ticket_id, sender, body) VALUES (${t.id}, 'support', ${body.slice(0, BODY_MAX)})`;
    // For the customer representative only: who withdrew it, when, and from
    // where, so a later "I did not withdraw this" can be decided on the
    // record (owner, 16 Dec 2026). Also in the audit log.
    if (record) { try { await sql`INSERT INTO support_messages (ticket_id, sender, internal, body) VALUES (${t.id}, 'system', true, ${String(record).slice(0, BODY_MAX)})`; } catch (e) { /* internal notes not there yet */ } }
    await sql`UPDATE support_tickets SET status = 'closed', closed_at = now(), updated_at = now(), last_support_message_at = now() WHERE id = ${t.id} AND status <> 'closed'`;
    try { await sql`UPDATE support_tickets SET urgent = false WHERE id = ${t.id}`; } catch (e) { /* column not there yet */ }
    if (t.email) {
      const first = String(t.name || '').trim().split(/\s+/)[0];
      await sendEmail(t.email, `Request ${t.ref} has been withdrawn and closed`,
        `<p>${first ? 'Dear ' + esc(first) + ',' : 'Hello,'}</p>
         <p><strong>Request ${esc(t.ref)}</strong> · ${esc(t.subject || '')}</p>
         <p>${esc(body)}</p>
         <p><a href="https://aerva.in/index.html?view=help&amp;request=${encodeURIComponent(t.ref)}" style="color:#8a6a2f;">View the request</a></p>
         <p style="color:#6e675d; font-size:13px;">Aerva Support</p>`);
    }
    return true;
  } catch (err) { console.error('withdrawn request not closed:', ticketId, err.message); return false; }
}

// ---------------------------------------------------------------- "Can't sign in?"
// A request raised WITHOUT an account (owner, 10 Nov 2026), from Help →
// "Can't sign in?" (index.html?view=help&signin=1), for three people who
// otherwise could not reach Aerva: a suspended account, someone locked out
// after their email was changed without their permission, and someone who
// does not receive sign-in codes. Called by guest-auth.js (mode
// 'support-signed-out'); needs 2026-11-10-05-signed-out-support.sql.
//
// It is a support ticket with channel 'signed_out', category
// 'account_access', urgent, first in Admin → Support. If the email matches
// an account (now, or one it had before an email change) the ticket is
// linked to it for the team — the person is never told whether it did. The
// answer is the same either way. The ticket never shows in that account's
// own Support pages or bell (whoever holds the account now may not be the
// person writing), and every email about it goes to the address the person
// gave, never to the account's.
const SIGNIN_PROBLEMS = {
  suspended:     'My account is suspended',
  email_changed: 'Someone changed my email / I’m locked out',
  no_codes:      'I don’t receive sign-in codes',
  other:         'Other sign-in problem'
};
const SIGNED_OUT_PER_IP_HOUR = 3;       // requests from one address per hour
const SIGNED_OUT_PER_EMAIL_DAY = 3;     // requests for one account email per 24 hours
const SIGNED_OUT_BODY_MIN = 20, SIGNED_OUT_BODY_MAX = 2000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const signedOutAnswer = (ref) => `Thanks — reference ${ref}; Aerva will contact you by phone or at the email you gave.`;

// The account an email belongs to now, or belonged to before an email
// change (guest-profile.js logs 'guest_email_changed' with the new address
// and, from 10 Nov 2026, the old one as 'from'). null when none.
async function accountForEmail(sql, email) {
  const now = (await sql`SELECT id, name, host_id FROM guests WHERE lower(email) = ${email} AND deleted_at IS NULL ORDER BY id LIMIT 1`)[0];
  if (now) return { ...now, how: 'the email on the account' };
  try {
    const a = (await sql`SELECT target_id FROM audit_log WHERE action = 'guest_email_changed' AND target_id IS NOT NULL
                           AND (lower(metadata->>'from') = ${email} OR lower(metadata->>'email') = ${email})
                         ORDER BY created_at DESC LIMIT 1`)[0];
    if (a) {
      const g = (await sql`SELECT id, name, host_id FROM guests WHERE id = ${Number(a.target_id)} AND deleted_at IS NULL`)[0];
      if (g) return { ...g, how: 'an earlier email of the account (since changed)' };
    }
  } catch (err) { console.error('signed-out request: earlier email lookup skipped:', err.message); }
  return null;
}

async function createSignedOutRequest(sql, { problem, accountEmail, phone, contactEmail, description, honeypot, ip }) {
  const acct = String(accountEmail || '').trim().toLowerCase().slice(0, 254);
  // A filled hidden field: a bot. The same answer, nothing stored or sent.
  if (honeypot != null && String(honeypot).trim()) {
    await logAudit(sql, { action: 'support_signed_out_request', success: false, actorType: 'guest', actorIdentifier: acct || null,
      metadata: { reason: 'honeypot', ip: ip || null } });
    const ref = randomRef();
    return { ref, key: crypto.randomBytes(32).toString('base64url'), message: signedOutAnswer(ref), ignored: true };
  }
  if (!SIGNIN_PROBLEMS[problem]) throw userError('Choose what the problem is.');
  if (!EMAIL_RE.test(acct)) throw userError('Enter the email address on your Aerva account.');
  const e164 = normalizeToE164(String(phone || '').trim());
  if (!e164) throw userError('Enter a valid phone number we can call you on, with the country code if it is not an Indian number.');
  let reach = String(contactEmail || '').trim().toLowerCase().slice(0, 254);
  if (reach && !EMAIL_RE.test(reach)) throw userError('Enter a valid email address we can reach you at, or leave it empty.');
  if (reach === acct) reach = '';
  // Contact details are NOT removed here: the person has to give them.
  const text = clean(description, SIGNED_OUT_BODY_MAX + 1);
  if (text.length < SIGNED_OUT_BODY_MIN) throw userError('Please describe the problem in a few sentences (at least 20 characters).');
  if (text.length > SIGNED_OUT_BODY_MAX) throw userError(`Please keep the description under ${SIGNED_OUT_BODY_MAX} characters.`);

  const byIp = ip ? await countRecentAttempts(sql, { action: 'support_signed_out_request', windowMinutes: 60, byIp: ip }) : 0;
  const byEmail = await countRecentAttempts(sql, { action: 'support_signed_out_request', windowMinutes: 24 * 60, byActor: acct });
  if (byIp >= SIGNED_OUT_PER_IP_HOUR || byEmail >= SIGNED_OUT_PER_EMAIL_DAY) {
    await logAudit(sql, { action: 'support_signed_out_limited', success: false, actorType: 'guest', actorIdentifier: acct,
      metadata: { reason: byIp >= SIGNED_OUT_PER_IP_HOUR ? 'ip_hour' : 'email_day', ip: ip || null } });
    throw userError(byIp >= SIGNED_OUT_PER_IP_HOUR
      ? 'Several requests have been sent from here in the last hour. Please try again later.'
      : 'Several requests have already been sent for this email today. Aerva will contact you about them.', 429);
  }

  const match = await accountForEmail(sql, acct);
  const sendTo = reach || acct;
  const label = SIGNIN_PROBLEMS[problem];
  let ticket;
  try {
    for (let i = 0; i < 20 && !ticket; i++) {
      ticket = (await sql`
        INSERT INTO support_tickets (ref, guest_id, role, category, subject, callback_phone, last_user_message_at, channel, urgent, account_email, contact_email)
        VALUES (${randomRef()}, ${match ? match.id : null}, ${match && match.host_id ? 'host' : 'guest'}, 'account_access', ${label}, ${e164}, now(),
                'signed_out', true, ${acct}, ${sendTo})
        ON CONFLICT (ref) DO NOTHING RETURNING *`)[0];
    }
    if (!ticket) throw new Error('could not draw a free reference number');
    // What the person sees on their request page: no contact details (anyone
    // holding the link would see them). The details are for the team only.
    await sql`INSERT INTO support_messages (ticket_id, sender, body, created_at) VALUES (${ticket.id}, 'system',
                ${`Request raised without signing in (Can’t sign in?): ${label}. Reference ${ticket.ref}.`}, now() - interval '3 milliseconds')`;
    await sql`INSERT INTO support_messages (ticket_id, sender, internal, body, created_at) VALUES (${ticket.id}, 'system', true,
                ${`Account email given: ${acct}. Phone: ${e164}.${reach ? ' Reach them at: ' + reach + '.' : ''} Notices (no reply text, a private link to the request) go to ${sendTo}.`}, now() - interval '2 milliseconds')`;
    await sql`INSERT INTO support_messages (ticket_id, sender, internal, body, created_at) VALUES (${ticket.id}, 'system', true,
                ${match ? `Matches account #${match.id}${match.name ? ' (' + match.name + ')' : ''} by ${match.how}. The person was not informed. Confirm who they are (phone call) before acting on the account.`
                        : 'No Aerva account has this email (now or before an email change). The person was not informed.'}, now() - interval '1 millisecond')`;
    await sql`INSERT INTO support_messages (ticket_id, sender, body) VALUES (${ticket.id}, 'user', ${text})`;
  } catch (err) {
    if (notReady(err)) throw NOT_READY();
    throw err;
  }
  // The private link: only its hash is stored; the key is never logged.
  const key = await issueKey(sql, ticket.id, 'created');
  await logAudit(sql, { action: 'support_signed_out_request', success: true, actorType: 'guest', actorIdentifier: acct,
    targetType: 'support_ticket', targetId: ticket.id,
    metadata: { ref: ticket.ref, problem, linked: !!match, guestId: match ? match.id : undefined, ip: ip || null } });

  // To Aerva's support inbox, like every new request.
  await sendEmail(SUPPORT_INBOX(), `ACCOUNT ACCESS — New request ${ticket.ref}: ${label}`,
    `<p><strong>Can’t sign in</strong> · ${esc(label)} · urgent, first in Admin → Support</p>
     <p>Account email given: <strong>${esc(acct)}</strong> — ${match ? `matches account #${match.id}${match.name ? ' (' + esc(match.name) + ')' : ''} by ${esc(match.how)}` : 'no account has this email'}<br>
        Phone: <strong>${esc(e164)}</strong>${reach ? `<br>Reach them at: <strong>${esc(reach)}</strong>` : ''}</p>
     <blockquote style="margin:12px 0; padding:10px 14px; background:#f6f1ea; border-left:3px solid #a9884f; white-space:pre-wrap;">${esc(text)}</blockquote>
     <p>Confirm who they are before changing anything on an account. Answer in Admin → Support: the person reads your replies and answers on their private request page; ${esc(sendTo)} gets a short notice (without your reply) each time you reply or change the status.</p>`);
  // The acknowledgement: the same words whether or not an account exists,
  // and nothing the person typed (so it cannot carry someone else's message).
  await sendEmail(sendTo, `We have received your request ${ticket.ref}`,
    `<h2 style="font-family:Georgia,serif; margin:0 0 8px;">We have received your request</h2>
     <p>Thank you for contacting Aerva. Your reference number is <strong>${esc(ticket.ref)}</strong>.</p>
     <p><strong>${esc(label)}</strong></p>
     ${key ? `<p>Follow your request and talk to Aerva Support on its private page. You do not need to sign in.</p>
     ${button(privateLink(ticket.ref, key), 'Open your request')}
     <p style="font-size:13px; color:#6e675d; word-break:break-all;">Save this link — it’s how you follow your request: ${esc(privateLink(ticket.ref, key))}<br>Do not share it: anyone with the link can read and reply to this request.</p>`
     : '<p>Aerva will contact you by phone or at this email address. You do not need to sign in.</p>'}
     <p style="font-size:13px; color:#6e675d;">If you did not ask Aerva for help signing in, you can ignore this email. Aerva will never ask for your password or a sign-in code.</p>`);
  return { ref: ticket.ref, key, message: signedOutAnswer(ticket.ref) };
}

// ---------------------------------------------------------------- the private link
// A signed-out request is followed on index.html?view=help&request=SR-…&key=…
// The key (32 random bytes, url-safe) is the only proof: it opens that one
// request (never the account, never another request), only while it is open
// or for KEY_DAYS after it is resolved or closed. Only its SHA-256 is stored
// (support_ticket_keys); it is compared timing-safe and never logged — audit
// rows carry the reference only. Every guest-auth.js mode below is POST, so
// the key is never in a URL the server logs.
const KEY_DAYS = 30;
const SO_REPLY_MAX = 2000;
const SO_REPLIES_PER_HOUR = 20;          // per request, and per IP
const SO_REFUSED_PER_IP_HOUR = 30;       // wrong keys from one address
const SO_NEW_LINK_PER_IP_HOUR = 3;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const REF_RE = /^SR-\d{8}$/;
const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');
const privateLink = (ref, key) => `${SITE}/index.html?view=help&request=${encodeURIComponent(ref)}&key=${encodeURIComponent(key)}`;
const LINK_INVALID = () => userError('This link does not open a request. Check that you copied all of it, or get a new link below.', 404);
const LINK_EXPIRED = () => userError('This request is closed. Raise a new one if you still need help.', 410);
const NEW_LINK_ANSWER = 'If the details match, we’ve emailed a new link.';

// A new key for a ticket; returns the key (to show or email once) or null
// before support_ticket_keys exists.
async function issueKey(sql, ticketId, purpose) {
  const key = crypto.randomBytes(32).toString('base64url');
  try {
    await sql`INSERT INTO support_ticket_keys (ticket_id, key_hash, issued_for) VALUES (${ticketId}, ${hashKey(key)}, ${purpose})`;
    return key;
  } catch (err) { if (notReady(err)) return null; throw err; }
}

// The day a closed or resolved request's links stop working (null: open).
function linkEndsAt(t) {
  const end = t.status === 'closed' ? (t.closed_at || t.resolved_at) : t.status === 'resolved' ? t.resolved_at : null;
  return end ? new Date(new Date(end).getTime() + KEY_DAYS * 86400e3) : null;
}

// The ticket this ref + key opens, or a refusal. Wrong keys are logged
// (reference and IP only) and limited per IP.
async function keyTicket(sql, { ref, key, ip }) {
  const r = String(ref || '').trim().toUpperCase().slice(0, 20);
  const k = String(key || '');
  if (ip && await countRecentAttempts(sql, { action: 'support_signed_out_key_refused', windowMinutes: 60, byIp: ip }) >= SO_REFUSED_PER_IP_HOUR)
    throw userError('Too many attempts from here. Please try again later.', 429);
  let t = null, keys = [];
  if (REF_RE.test(r) && KEY_RE.test(k)) {
    try {
      t = (await sql`SELECT * FROM support_tickets t WHERE ref = ${r} AND COALESCE(to_jsonb(t)->>'channel', 'web') = 'signed_out'`)[0] || null;
      if (t) keys = await sql`SELECT id, key_hash FROM support_ticket_keys WHERE ticket_id = ${t.id} AND revoked_at IS NULL`;
    } catch (err) { if (notReady(err)) throw NOT_READY(); throw err; }
  }
  // Every live key of the request is compared, timing-safe, with no early exit.
  const want = Buffer.from(hashKey(k), 'hex');
  let hit = null;
  for (const row of keys) {
    const have = Buffer.from(String(row.key_hash), 'hex');
    if (have.length === want.length && crypto.timingSafeEqual(have, want) && !hit) hit = row;
  }
  if (!t || !hit) {
    await logAudit(sql, { action: 'support_signed_out_key_refused', success: false, actorType: 'guest', actorIdentifier: null,
      metadata: { ref: REF_RE.test(r) ? r : null, ip: ip || null } });
    throw LINK_INVALID();
  }
  const ends = linkEndsAt(t);
  if (ends && ends < new Date()) throw LINK_EXPIRED();
  await sql`UPDATE support_ticket_keys SET last_used_at = now() WHERE id = ${hit.id}`;
  return t;
}

// The request as its private page shows it (never internal notes).
// Opening it marks Aerva's replies as read.
async function signedOutView(sql, { ref, key, ip }, t = null) {
  t = t || await keyTicket(sql, { ref, key, ip });
  const msgs = await sql`SELECT id, sender, body, created_at FROM support_messages
                         WHERE ticket_id = ${t.id} AND internal = false ORDER BY created_at, id`;
  await sql`UPDATE support_tickets SET user_last_seen_at = now() WHERE id = ${t.id}`;
  const phone = String(t.callback_phone || '');
  const ends = linkEndsAt(t);
  return {
    ref: t.ref, categoryLabel: (CATEGORIES[t.category] || {}).label || 'Request', subject: t.subject,
    status: t.status, statusLabel: STATUS_LABELS[t.status] || t.status, createdAt: t.created_at, updatedAt: t.updated_at,
    phoneEnding: phone.length >= 4 ? phone.slice(-4) : null,
    signedOut: true, canReply: t.status !== 'closed', replyMax: SO_REPLY_MAX,
    firstReplyBy: t.first_response_at ? null : new Date(new Date(t.created_at).getTime() + FIRST_RESPONSE_HOURS * 3600e3).toISOString(),
    autoCloseAt: t.status === 'resolved' && t.resolved_at ? new Date(new Date(t.resolved_at).getTime() + FEEDBACK_HOURS * 3600e3).toISOString() : null,
    linkEndsAt: ends ? ends.toISOString() : null,
    messages: msgs.map(m => ({ id: m.id, from: m.sender === 'user' ? 'you' : m.sender === 'support' ? 'Aerva Support' : 'Aerva',
                               body: m.body, files: [], at: m.created_at }))
  };
}

// The person replies on the private page: up to 2000 characters, contact
// details allowed (as on the form), no files. 20 an hour per request and per IP.
async function signedOutReplyTo(sql, { ref, key, text, ip }) {
  const t = await keyTicket(sql, { ref, key, ip });
  if (t.status === 'closed') throw userError('This request is closed. Raise a new one if you still need help.', 409);
  const body = clean(text, SO_REPLY_MAX + 1);
  if (!body) throw userError('Write your reply first.');
  if (body.length > SO_REPLY_MAX) throw userError(`Please keep your reply under ${SO_REPLY_MAX} characters.`);
  const byReq = await countRecentAttempts(sql, { action: 'support_signed_out_reply', windowMinutes: 60, byActor: t.ref });
  const byIp = ip ? await countRecentAttempts(sql, { action: 'support_signed_out_reply', windowMinutes: 60, byIp: ip }) : 0;
  if (byReq >= SO_REPLIES_PER_HOUR || byIp >= SO_REPLIES_PER_HOUR) {
    await logAudit(sql, { action: 'support_signed_out_limited', success: false, actorType: 'guest', actorIdentifier: t.ref,
      targetType: 'support_ticket', targetId: t.id, metadata: { ref: t.ref, reason: byReq >= SO_REPLIES_PER_HOUR ? 'reply_request_hour' : 'reply_ip_hour', ip: ip || null } });
    throw userError('Too many replies in a short time. Please wait a little and try again.', 429);
  }
  await appendUserMessage(sql, t, { body, actor: t.ref, auditAction: 'support_signed_out_reply', auditExtra: { ip: ip || null } });
  return signedOutView(sql, { ref, key, ip }, (await sql`SELECT * FROM support_tickets WHERE id = ${t.id}`)[0]);
}

// "Get a new link": the reference and the contact email the person gave.
// If both match (and the request can still be opened), every earlier link
// stops working and a new one is emailed to that address. The answer is
// always the same. 3 an hour per IP.
async function signedOutNewLink(sql, { ref, contactEmail, ip }) {
  const r = String(ref || '').trim().toUpperCase().slice(0, 20);
  const email = String(contactEmail || '').trim().toLowerCase().slice(0, 254);
  const n = ip ? await countRecentAttempts(sql, { action: 'support_signed_out_new_link', windowMinutes: 60, byIp: ip }) : 0;
  const audit = (sent, reason) => logAudit(sql, { action: 'support_signed_out_new_link', success: sent, actorType: 'guest', actorIdentifier: null,
    targetType: t ? 'support_ticket' : null, targetId: t ? t.id : null, metadata: { ref: REF_RE.test(r) ? r : null, ip: ip || null, reason } });
  let t = null;
  if (n >= SO_NEW_LINK_PER_IP_HOUR) { await audit(false, 'ip_hour'); return { message: NEW_LINK_ANSWER }; }
  if (REF_RE.test(r) && EMAIL_RE.test(email)) {
    try { t = (await sql`SELECT * FROM support_tickets t WHERE ref = ${r} AND COALESCE(to_jsonb(t)->>'channel', 'web') = 'signed_out'`)[0] || null; }
    catch (err) { if (notReady(err)) throw NOT_READY(); throw err; }
  }
  const given = t ? String(t.contact_email || t.account_email || '').toLowerCase() : '';
  const a = Buffer.from(hashKey(given)), b = Buffer.from(hashKey(email));
  const match = !!t && given.length > 0 && crypto.timingSafeEqual(a, b);
  const ends = t ? linkEndsAt(t) : null;
  if (!match || (ends && ends < new Date())) { await audit(false, !match ? 'no_match' : 'closed'); return { message: NEW_LINK_ANSWER }; }
  try { await sql`UPDATE support_ticket_keys SET revoked_at = now() WHERE ticket_id = ${t.id} AND revoked_at IS NULL`; }
  catch (err) { if (notReady(err)) throw NOT_READY(); throw err; }
  const key = await issueKey(sql, t.id, 'new_link');
  await sql`INSERT INTO support_messages (ticket_id, sender, internal, body) VALUES (${t.id}, 'system', true, ${'New private link emailed to ' + given + ' (asked for on the request page); earlier links no longer work.'})`;
  await audit(true, 'sent');
  await sendEmail(given, `A new link to your request ${t.ref}`,
    `<h2 style="font-family:Georgia,serif; margin:0 0 8px;">A new link to your request</h2>
     <p><strong>${esc(t.subject)}</strong> · reference <strong>${esc(t.ref)}</strong></p>
     <p>Here is a new private link to your request. Earlier links to it no longer work.</p>
     ${button(privateLink(t.ref, key), 'Open your request')}
     <p style="font-size:13px; color:#6e675d; word-break:break-all;">Save this link — it’s how you follow your request: ${esc(privateLink(t.ref, key))}<br>Do not share it: anyone with the link can read and reply to this request.</p>
     <p style="font-size:13px; color:#6e675d;">If you did not ask for a new link, someone may have your reference number and email address. Your request is safe: only this email has the new link. Aerva will never ask for your password or a sign-in code.</p>`);
  return { message: NEW_LINK_ANSWER };
}

// The notice to the person (reply, status change, auto-close): a short
// email with a fresh private link — never the reply itself. Returns true
// when an email went out.
async function signedOutNotice(sql, t, { replied = false, closed = false, auto = false } = {}) {
  const to = t.contact_email || t.account_email;
  if (!to) return false;
  const key = await issueKey(sql, t.id, 'notice');
  const link = key ? privateLink(t.ref, key) : null;
  const headline = replied ? `Aerva Support replied to your request ${t.ref}` : closed ? `Your request ${t.ref} is now closed` : `Your request ${t.ref} is now: ${STATUS_LABELS[t.status] || t.status}`;
  return sendEmail(to, replied ? headline : closed ? `Your request ${t.ref} is closed` : headline,
    `<h2 style="font-family:Georgia,serif; margin:0 0 8px;">${esc(replied ? 'Aerva Support replied' : closed ? 'Your request is closed' : 'Your request has an update')}</h2>
     <p>${esc(headline)}${link ? ' — open your request:' : '.'}</p>
     ${link ? button(link, 'Open your request') + `<p style="font-size:13px; color:#6e675d; word-break:break-all;">${esc(link)}</p>` : ''}
     ${auto ? `<p>We marked it resolved ${FEEDBACK_HOURS} hours ago and did not hear back, so it is now closed.</p>` : ''}
     ${closed ? `<p>You can still read it for ${KEY_DAYS} days. If you still need help, raise a new request from Help → Can’t sign in? and mention ${esc(t.ref)}.</p>` : ''}
     <p style="font-size:13px; color:#6e675d;">Do not share this link: anyone with it can read and reply to your request. Aerva will never ask for your password or a sign-in code.</p>`);
}

// The request types, for Admin → Lookup "Raise a request for this customer".
function categoryList() {
  return Object.keys(CATEGORIES).map(k => ({ key: k, label: CATEGORIES[k].label, audience: CATEGORIES[k].audience, booking: CATEGORIES[k].booking, bookingAs: CATEGORIES[k].bookingAs, listing: CATEGORIES[k].listing }));
}


// ---------------------------------------------------------------- the host step
//
// Owner, 14 Nov 2026, step 3 of the support flow: the FIRST thing a
// customer representative decides on a request is whether the host is
// needed. Before this, a refund could be proposed without anyone having
// asked the host what happened, and a reviewer had no way of knowing.
//
// Not needed → they say why, and move on.
// Needed     → the host is asked here, their words are kept here, and the
//              reviewer and the super admin both see them beside the money.
// No answer  → recorded as no answer, and the representative carries on. A
//              host who says nothing cannot leave a guest waiting for ever.
const HOST_STEP_HOURS = 24;

async function hostStepReady(sql) {
  try { const r = await sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'support_tickets' AND column_name = 'host_needed' LIMIT 1`; return r.length > 0; }
  catch (err) { return false; }
}

// What the case shows about this step, for the CR, the reviewer and the
// super admin alike.
async function hostStep(sql, ticketId) {
  if (!(await hostStepReady(sql))) return null;
  const t = (await sql`SELECT to_jsonb(s)->>'host_needed' AS needed, to_jsonb(s)->>'host_no_reason' AS no_reason,
                              to_jsonb(s)->>'host_ask' AS ask, to_jsonb(s)->>'host_asked_at' AS asked_at,
                              to_jsonb(s)->>'host_asked_by' AS asked_by, to_jsonb(s)->>'host_reply' AS reply,
                              to_jsonb(s)->>'host_replied_at' AS replied_at, to_jsonb(s)->>'host_no_answer' AS no_answer,
                              s.order_id, s.role
                         FROM support_tickets s WHERE s.id = ${Number(ticketId) || 0}`)[0];
  if (!t) return null;
  const needed = t.needed == null ? null : t.needed === 'true';
  const overdue = needed === true && !t.reply && t.asked_at && (Date.now() - new Date(t.asked_at).getTime()) > HOST_STEP_HOURS * 3600e3;
  // WHOSE SIDE ARE WE MISSING?
  //
  // This step exists so nothing is proposed before the other side has been
  // heard. Until 22 Nov 2026 it assumed that side was always the host —
  // which is nonsense on a request the HOST raised: the panel asked "do we
  // need the host on this?" about the person already complaining, and
  // blocked the whole Propose panel until somebody answered it. "Ask the
  // host" would have posted the question to the complainant themselves.
  // Owner, 22 Nov 2026: "If the request is about host, then?"
  //
  // The side to hear from is simply the one who did NOT raise it.
  const raisedBy = String(t.role || 'guest') === 'host' ? 'host' : 'guest';
  const other = raisedBy === 'host' ? 'guest' : 'host';
  return {
    answered: needed !== null, needed, hasBooking: !!t.order_id,
    raisedBy, otherSide: other,
    otherSideLabel: other === 'host' ? 'the host' : 'the guest',
    whyNot: t.no_reason || null, ask: t.ask || null, askedAt: t.asked_at || null, askedBy: t.asked_by || null,
    reply: t.reply || null, repliedAt: t.replied_at || null, noAnswer: t.no_answer === 'true',
    overdue: !!overdue, waitHours: HOST_STEP_HOURS,
    state: needed === null ? 'Not decided yet'
      : needed === false ? `The ${other} was not needed`
      : t.reply ? `The ${other} answered`
      : t.no_answer === 'true' ? `The ${other} did not answer`
      : overdue ? `Asked, no answer after ${HOST_STEP_HOURS} hours` : `Asked, waiting for the ${other}`
  };
}

// The representative answers the step. Asking the host posts in the
// booking's thread, for the host's eyes only.
async function setHostStep(sql, { id, needed, why, ask, adminEmail = 'admin', audit = {} }) {
  if (!(await hostStepReady(sql))) throw userError('Run the database update for the host step first (Admin → Database updates).', 503);
  const t = (await sql`SELECT id, order_id, ref, role FROM support_tickets WHERE id = ${Number(id) || 0}`)[0];
  if (!t) throw userError('Support request not found.', 404);
  // Ask the side that did NOT raise the request. On a host-raised request
  // that is the guest, and the message goes to the guest's side of the
  // booking thread rather than the host's (owner, 22 Nov 2026).
  const other = String(t.role || 'guest') === 'host' ? 'guest' : 'host';
  if (needed === false) {
    const reason = String(why || '').trim().slice(0, 600);
    if (reason.length < 5) throw userError(`Say why the ${other} is not needed — the reviewer sees it.`);
    await sql`UPDATE support_tickets SET host_needed = false, host_no_reason = ${reason}, host_asked_by = ${adminEmail} WHERE id = ${t.id}`;
    await logAudit(sql, { action: 'support_host_step_skipped', success: true, actorType: 'admin', ...audit, targetType: 'support_ticket', targetId: t.id, metadata: { why: reason } });
    return await hostStep(sql, t.id);
  }
  const question = String(ask || '').trim().slice(0, 1500);
  if (question.length < 10) throw userError(`Write what you are asking the ${other}.`);
  if (!t.order_id) throw userError(`There is no booking on this request, so there is no ${other} to ask.`);
  await sql`UPDATE support_tickets SET host_needed = true, host_ask = ${question}, host_asked_at = now(), host_asked_by = ${adminEmail}, host_no_answer = false WHERE id = ${t.id}`;
  try {
    await require('./_cancellations').postThreadMessage(sql, t.order_id, 'system',
      `Aerva is looking into something on this booking and would like your side of it: ${question}`, { audience: other });
  } catch (err) { console.error('host step: thread message failed:', err.message); }
  await logAudit(sql, { action: 'support_host_asked', success: true, actorType: 'admin', ...audit, targetType: 'support_ticket', targetId: t.id, metadata: { orderId: t.order_id } });
  return await hostStep(sql, t.id);
}

// What the host said — typed in by the representative, or marked as no
// answer once the window has passed.
async function recordHostReply(sql, { id, reply, noAnswer, adminEmail = 'admin', audit = {} }) {
  if (!(await hostStepReady(sql))) throw userError('Run the database update for the host step first.', 503);
  const t = (await sql`SELECT to_jsonb(s)->>'host_needed' AS needed, s.id FROM support_tickets s WHERE s.id = ${Number(id) || 0}`)[0];
  if (!t) throw userError('Support request not found.', 404);
  if (t.needed !== 'true') throw userError('That side has not been asked on this request.');
  if (noAnswer === true) {
    await sql`UPDATE support_tickets SET host_no_answer = true WHERE id = ${t.id}`;
    await logAudit(sql, { action: 'support_host_no_answer', success: true, actorType: 'admin', ...audit, targetType: 'support_ticket', targetId: t.id });
    return await hostStep(sql, t.id);
  }
  const said = String(reply || '').trim().slice(0, 3000);
  if (said.length < 5) throw userError('Write what they said.');
  await sql`UPDATE support_tickets SET host_reply = ${said}, host_replied_at = now(), host_no_answer = false WHERE id = ${t.id}`;
  await logAudit(sql, { action: 'support_host_replied', success: true, actorType: 'admin', ...audit, targetType: 'support_ticket', targetId: t.id });
  return await hostStep(sql, t.id);
}


// ---------------------------------------------------------------- the horizon
//
// Owner, 14 Nov 2026: "I want to know horizon timeline that tells me where
// we are with the issue". One line of stages across the top of a request,
// each either done, where we are now, still to come, or skipped because
// this request never needed it.
//
// Every stage is READ from something that already happened — the request's
// status, the host step, the proposals and their sign-off. Nothing here is
// a second source of truth that could drift from the first.
// Each stage has two names. `label` is what it is called once it is behind
// you — "Paid", "Answered" — and `waiting` is what it is called while the
// request is sitting at it. Without the second, the line read "Where this
// is: Answered" about a request nobody had answered (owner, 14 Nov 2026:
// "This is not clear to me").
const STAGES = [
  { key: 'raised',    label: 'Raised',                 waiting: 'Just raised' },
  // The waiting wording has to say that somebody HAS it and has not done
  // their part. "Waiting to be picked up" is only true before anyone is
  // assigned, and that case carries a label of its own below.
  { key: 'assigned',  label: 'With a representative',  waiting: 'With a representative — nothing done yet' },
  { key: 'host',      label: 'Host asked',             waiting: 'Waiting on the host step' },
  { key: 'reviewer',  label: 'With a reviewer',        waiting: 'Waiting for a reviewer' },
  { key: 'admin',     label: 'With a super admin',     waiting: 'Waiting for a super admin' },
  { key: 'money',     label: 'Paid',                   waiting: 'Waiting to be paid' },
  { key: 'resolved',  label: 'Answered',               waiting: 'Waiting to be answered' },
  { key: 'closed',    label: 'Closed',                 waiting: 'Waiting to be closed' }
];
const MONEY = ['cancel_refund', 'partial_refund', 'deposit_refund', 'refund_payment'];

function horizon(t, acts, host, notes) {
  const a = Array.isArray(acts) ? acts : [];
  const live = a.filter(x => !['withdrawn', 'rejected'].includes(x.status));
  const money = live.filter(x => MONEY.includes(x.kind));
  const at = (v) => (v ? new Date(v).toISOString() : null);
  const anyIn = (set) => live.some(x => set.includes(x.status));
  const out = [];
  const put = (key, state, note, when) => { const st = STAGES.find(s => s.key === key); out.push({ key, label: st.label, state, note: note || null, at: when || null }); };

  put('raised', 'done', null, at(t.created_at));

  // Who has it. Assignment may not have been run yet, in which case the
  // stage says so plainly rather than inventing a name.
  const who = t.assigned_to_email || null;
  // BEING ASSIGNED IS NOT THE SAME AS HAVING DONE IT (owner, 22 Nov 2026:
  // "CR is yet to take action - however it says it is done").
  //
  // This stage used to go green the moment a name was attached. So a
  // request nobody had looked at read "With a representative · DONE", and
  // because nothing was left marked as current, the line below it moved on
  // to "Waiting for a reviewer · DO THIS NEXT" — pointing at a reviewer
  // who had nothing to review, while the work actually sat with the
  // representative. A representative's part is done when they have written
  // the case record or put an action up for review; until then this is
  // where the request is.
  // What counts as having acted: written the case record, put an action up
  // for review, or settled the host question — asking the host, or ruling
  // that no host is needed, is the representative's work too.
  const wrote = Array.isArray(notes) && notes.length > 0;
  const proposed = live.length > 0;
  const settledHost = !!(host && host.answered);
  const acted = wrote || proposed || settledHost;
  // The label itself changes, because "waiting to be assigned" and "with
  // Priya" are different answers to "where is this?" (owner, 14 Nov 2026).
  out.push({ key: 'assigned', label: who ? 'With a representative' : 'Waiting to be assigned',
             state: who && acted ? 'done' : 'now',
             note: !who ? 'Nobody has picked this up yet'
                 : acted ? who
                 : `${who} has it — no case record written and nothing proposed yet`,
             at: at(t.assigned_at) });

  // The host step only exists on a request about a booking. Its LABEL moves
  // with its state as well: "Host asked · Not decided yet" is a plain
  // contradiction, and it read as one on screen.
  if (!host || !host.hasBooking) put('host', 'skipped', 'No booking on this request, so there is no host to ask');
  else if (!host.answered) out.push({ key: 'host', label: 'Do we need the host?', state: who ? 'now' : 'later', note: 'Nobody has decided yet', at: null });
  else if (host.needed === false) put('host', 'skipped', host.whyNot || 'The host was not needed on this');
  else if (host.reply) put('host', 'done', 'The host answered', at(host.askedAt));
  else if (host.noAnswer) put('host', 'done', 'The host did not answer in time', at(host.askedAt));
  else out.push({ key: 'host', label: 'Waiting for the host', state: 'now', note: 'Asked, no reply yet', at: at(host.askedAt) });

  // A reviewer has it from the moment something is proposed.
  if (!live.length) put('reviewer', 'later', 'Nothing proposed yet');
  else if (anyIn(['pending'])) put('reviewer', 'now', 'Waiting for a reviewer');
  else if (anyIn(['returned'])) put('reviewer', 'now', 'Sent back to the representative');
  else put('reviewer', 'done', live.map(x => x.stateLabel || x.status).join(' · '));

  // The super admin stage exists only when money is involved.
  if (!money.length) put('admin', 'skipped', 'Nothing on this request moves money');
  else if (money.some(x => x.status === 'awaiting_admin')) put('admin', 'now', 'Waiting for a super admin — nothing paid yet');
  else if (money.some(x => ['done', 'failed'].includes(x.status))) put('admin', 'done', money.map(x => x.signoffBy ? 'Decided by ' + x.signoffBy : 'Decided').join(' · '));
  else put('admin', 'later', 'It will come here once a reviewer approves');

  // Paid or not, said plainly — the owner asked for exactly this, and then
  // for WHAT was paid (14 Nov 2026: "What is paid, not shown"). The word
  // "Paid" on its own left the reader to go and find the amount. Each
  // action already describes itself, so the stage says which ones went
  // through rather than that something did.
  const what = (list) => list.map(x => x.what).filter(Boolean).join(' · ') || null;
  const didPay = money.filter(x => x.status === 'done');
  const didNot = money.filter(x => x.status === 'failed');
  if (!money.length) put('money', 'skipped', 'No money on this request');
  else if (didPay.length) put('money', 'done', what(didPay) || 'Paid');
  else if (didNot.length) put('money', 'now', 'Tried and did not go through: ' + (what(didNot) || 'the payment failed'));
  else put('money', 'later', what(money) ? 'Not paid yet — ' + what(money) : 'Not paid');

  put('resolved', ['resolved', 'closed'].includes(t.status) ? 'done' : 'later',
      ['resolved', 'closed'].includes(t.status) ? null : 'The person has not been given an answer yet', at(t.resolved_at));
  put('closed', t.status === 'closed' ? 'done' : 'later', t.status === 'closed' ? (t.auto_closed ? 'Closed by itself' : null) : null, at(t.closed_at));

  // ------------------------------------------------------------------
  // MAKE IT READ AS A TIMELINE (owner, 14 Nov 2026: "This is not clear
  // to me").
  //
  // Up to here every stage judged itself from whichever action it cared
  // about. A request carrying two actions — one paid, one still waiting —
  // then produced a line that said "Paid ✓" AFTER "With a reviewer ●",
  // with two stages marked current at once. Read left to right that is
  // nonsense: nothing is paid before a reviewer has seen it.
  //
  // A timeline only reads if it goes forward, so the front edge is the
  // furthest stage actually reached: everything before it is done, that
  // one is where this is, everything after is still to come. A stage that
  // does not apply stays skipped wherever it sits.
  //
  // Work still open behind that edge is not thrown away — it is listed in
  // `alsoWaiting` and shown as its own line, so "this went through, and
  // something else on it is still open" is said in words rather than by
  // two dots that contradict each other.
  const applies = (s) => s.state !== 'skipped';
  const nameWhileWaiting = (s) => {
    const st = STAGES.find(x => x.key === s.key);
    // A stage whose label was already rewritten for its state (the host
    // step does this) keeps the name it was given.
    return st && s.label === st.label && st.waiting ? st.waiting : s.label;
  };

  // Everything still open, earliest first. The FIRST of these is what
  // actually needs doing next, and that is what "Where this is" should
  // say — not the furthest point reached, which may be a payment that
  // went through while the host step behind it was never settled.
  // "Open" means actively waiting on somebody now — state 'now' before any
  // of this runs. A stage still marked 'later' has not been reached yet and
  // is nobody's job, so listing it as outstanding is noise.
  const asOpen = (s) => {
    const name = nameWhileWaiting(s);
    // Drop a note that just repeats the name back.
    return { key: s.key, name, note: s.note && s.note.toLowerCase() !== name.toLowerCase() ? s.note : null };
  };
  let open = out.filter(s => applies(s) && s.state === 'now').map(asOpen);
  // Nothing actively waiting, but the request is not finished either: the
  // next thing to do is simply the next stage. Without this, a request that
  // had been paid showed every stage done or "not yet" and nothing at all
  // saying "now answer the person", which is exactly what is owed next.
  if (!open.length) {
    const next = out.find(s => applies(s) && s.state === 'later');
    if (next) open = [asOpen(next)];
  }

  // These eight are a CHECKLIST, not a pipeline. A request can carry two
  // actions at once — one paid, one still waiting — so more than one thing
  // can be open, and forcing them into a single front-to-back line is what
  // produced "Paid ✓" sitting after "With a reviewer ●", which is what the
  // owner could not read.
  //
  // So nothing is rewritten to pretend otherwise. Each stage keeps its true
  // state; the FIRST thing still open is marked as what needs doing next
  // and named in the headline, and anything else open is marked plainly as
  // also open rather than as a second current stage.
  const firstOpenKey = open.length ? open[0].key : null;
  out.forEach((s) => {
    if (!applies(s) || s.state === 'done') return;
    if (s.key === firstOpenKey) { s.state = 'now'; s.label = nameWhileWaiting(s); }
    else if (s.state === 'now') { s.state = 'open'; s.label = nameWhileWaiting(s); }
  });

  // A note that only repeats its own label is noise on the row.
  out.forEach(s => { if (s.note && s.note.toLowerCase() === String(s.label).toLowerCase()) s.note = null; });

  const nowAt = out.findIndex(x => x.state === 'now');
  const finished = !open.length;
  return { stages: out, atStage: nowAt === -1 ? out.length - 1 : nowAt,
           where: finished ? (t.status === 'closed' ? 'Closed' : 'Answered') : open[0].name,
           alsoWaiting: open.slice(1).filter(o => o.key !== firstOpenKey).map(o => (o.note ? `${o.name} — ${o.note}` : o.name)) };
}

// ---- One concern, two requests: the incident ----
// Owner, 15 Nov 2026, looking at a guest's arrival report sitting in the
// list as two separate rows: "Both these are for 1 concern raised by the
// guest, can this be designed so, as a person working on it, i can get
// both under 1 common umbrella or something".
//
// A guest reporting a problem opens a request for the guest AND one for
// the host (_checkin-promise.js); an emergency escalation does the same
// (_emergency-escalation.js). They are one piece of work — the same facts,
// one decision — but they arrived as two unrelated rows, and the owner's
// own screenshot had one of them "Being looked at" and the other "Waiting
// for the person": two representatives on two halves of one job.
//
// Nothing new is stored. Both sides already carry the same booking and the
// same category, and that pair IS the incident.
function incidentKey(t) {
  return t && t.order_id != null && t.category ? `o${Number(t.order_id)}:${t.category}` : null;
}

// The incident's other requests. Comes back empty on a database that has
// not had the horizon update yet, so none of this can break assigning.
async function incidentSiblings(sql, t) {
  if (!t || t.order_id == null || !t.category) return [];
  try {
    return await sql`SELECT id, ref, role, status, assigned_to, assigned_to_email
                       FROM support_tickets
                      WHERE order_id = ${t.order_id} AND category = ${t.category} AND id <> ${t.id}
                        AND status NOT IN ('resolved', 'closed')`;
  } catch (err) { return []; }
}

// Picking up a request. By hand for now; the queue will call this too.
async function assignRequest(sql, { id, adminId, adminEmail, byEmail = 'admin', audit = {}, actor = null }) {
  const t = (await sql`SELECT id, order_id, category, assigned_to, assigned_to_email FROM support_tickets WHERE id = ${Number(id) || 0}`)[0]
         || (await sql`SELECT id, order_id, category, NULL::int AS assigned_to, NULL::text AS assigned_to_email FROM support_tickets WHERE id = ${Number(id) || 0}`)[0];
  if (!t) throw userError('Support request not found.', 404);
  // Picking up one side picks up the whole incident (owner, 15 Nov 2026).
  // Done by moving the assignment itself rather than by adding a second
  // rule, so everything that already asks "who holds this request" keeps
  // working untouched — both sides simply carry the same holder from here.
  const siblings = await incidentSiblings(sql, t);
  // RULE C (owner, 14 Nov 2026): "Super Admin can reassign then only they
  // can." Picking up a request nobody holds is not reassigning — that is
  // the queue working, and without it no representative could ever start.
  // Taking one off somebody, or handing it to a third person, is a super
  // admin's alone.
  if (actor) {
    const mayAssign = require('./_ownership').mayAssign;
    // Every side of the incident has to be free, or already this person's.
    // Otherwise picking up the guest side would quietly take the host side
    // off whoever was working it — the reassignment rule C exists to stop.
    for (const row of [t, ...siblings]) {
      const r = mayAssign({ current: row.assigned_to, to: adminId, actor });
      if (!r.ok) {
        // Written down: an attempt to move a request off somebody is worth a
        // super admin seeing, whether or not it got anywhere.
        await logAudit(sql, { action: 'reassign_refused', success: false, actorType: 'admin', ...audit,
          targetType: 'support_ticket', targetId: t.id,
          metadata: { heldBy: row.assigned_to_email || null, blockedBy: row.id === t.id ? 'this request' : row.ref,
                      wanted: adminId == null ? 'nobody' : Number(adminId), by: byEmail } }).catch(() => {});
        // Name who has it, and which side — otherwise the message points
        // at a request that looks free on screen, or at nobody at all.
        const side = row.id === t.id ? 'this request'
          : `the ${row.role === 'host' ? 'host' : 'guest'} side of this (${row.ref})`;
        throw userError(row.assigned_to_email
          ? `${row.assigned_to_email} is working on ${side}, and both sides of one concern move together. Ask a super admin to move it to you.`
          : r.why, 403);
      }
    }
  }
  // Both sides move together, so neither can be picked up on its own later.
  const ids = [t.id, ...siblings.map(s => s.id)];
  try {
    if (adminId == null) {
      await sql`UPDATE support_tickets SET assigned_to = NULL, assigned_to_email = NULL, assigned_at = NULL WHERE id = ANY(${ids})`;
    } else {
      const who = (await sql`SELECT id, email FROM admins a WHERE a.id = ${Number(adminId) || 0} AND to_jsonb(a)->>'removed_at' IS NULL`)[0];
      if (!who) throw userError('That team member is not on the team.', 404);
      await sql`UPDATE support_tickets SET assigned_to = ${who.id}, assigned_to_email = ${who.email}, assigned_at = now() WHERE id = ANY(${ids})`;
    }
  } catch (err) {
    if (err.isUserFacing) throw err;
    throw userError('Run the database update for the request horizon first (Admin → Database updates).', 503);
  }
  await logAudit(sql, { action: adminId == null ? 'support_unassigned' : 'support_assigned', success: true, actorType: 'admin', ...audit,
    targetType: 'support_ticket', targetId: t.id,
    metadata: { to: adminEmail || null, by: byEmail, alsoMoved: siblings.map(s => s.ref) } });
  return { assignedTo: adminEmail || null, alsoMoved: siblings.map(s => s.ref) };
}


// A message to the host on the booking's own thread, from the case screen
// (owner, 14 Nov 2026). The guest never sees it: it carries audience
// 'host', the same split the booking thread already uses everywhere else.
// Deliberately a separate call from replying to the requester, so writing
// to the wrong party takes a different button and not a slip of the eye.
async function messageHost(sql, { id, text, adminEmail = 'admin', audit = {} }) {
  const t = (await sql`SELECT id, order_id FROM support_tickets WHERE id = ${Number(id) || 0}`)[0];
  if (!t) throw userError('Support request not found.', 404);
  if (!t.order_id) throw userError('There is no booking on this request, so there is no host to write to.');
  const body = String(text || '').trim().slice(0, 4000);
  if (body.length < 5) throw userError('Write the message.');
  await require('./_cancellations').postThreadMessage(sql, t.order_id, 'system', body, { audience: 'host' });
  await sql`INSERT INTO support_messages (ticket_id, sender, internal, admin_email, body)
            VALUES (${t.id}, 'support', true, ${adminEmail}, ${'To the host (the guest does not see this): ' + body.slice(0, 500)})`;
  await logAudit(sql, { action: 'support_host_message', success: true, actorType: 'admin', ...audit, targetType: 'support_ticket', targetId: t.id, metadata: { orderId: t.order_id } });
  return { ok: true };
}

module.exports = {
  categoryList,
  CATEGORIES, STATUS_LABELS, STATUSES, OPEN_STATUSES, CLOSED_STATUSES, isOpen,
  AUTO_CLOSE_DAYS, AUTO_CLOSE_WARN_DAYS, IDLE_DAYS, WAITING_ON_GUEST, autoCloseWaiting,
  FIRST_RESPONSE_HOURS, MAX_NEW_PER_DAY,
  CONDUCT, FEEDBACK_HOURS,
  requestOptions, assistantConversation, createRequest, listRequests, getRequest, replyToRequest, closeRequest, submitFeedback, autoCloseResolved, bellNotifications,
  createChatRequest, appendUserMessage, applyFeedback, ticketView, bookingRole,
  adminList, adminGet, adminReply, adminSaveCase, eraseForAccount, cleanFiles, openSystemRequest, systemUpdate, closeWithdrawn, withdrawalRecord,
  hostStep, setHostStep, recordHostReply, HOST_STEP_HOURS, horizon, assignRequest, STAGES, messageHost,
  createSignedOutRequest, signedOutView, signedOutReplyTo, signedOutNewLink, KEY_DAYS, SO_REPLY_MAX, SO_REPLIES_PER_HOUR, SO_NEW_LINK_PER_IP_HOUR, NEW_LINK_ANSWER, SIGNIN_PROBLEMS, SIGNED_OUT_PER_IP_HOUR, SIGNED_OUT_PER_EMAIL_DAY, SIGNED_OUT_BODY_MIN, SIGNED_OUT_BODY_MAX
};
