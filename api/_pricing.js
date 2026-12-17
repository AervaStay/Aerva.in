// /api/_pricing.js — how a stay is priced. Not an endpoint.
//
// The single source of truth for a stay's price: used by create-order.js
// for a new booking and by _booking-changes.js to price a change to an
// existing one, so both always charge by exactly the same rules. Everything
// is read fresh from the database — never trusted from the browser.
// Moved here unchanged from create-order.js (Sept 2026).

const { stayGst, experienceGst } = require('./_gst');
const { earliestArrival, checkInMomentMs } = require('./_booking-rules');
const { safeZone } = require('./_timezones');
const sameDayLabel = (h) => { const n = Number(h) || 24; return n >= 24 ? '12 AM' : `${n - 12} PM`; };

const EXTRA_GUEST_RATE = 1500;
const BASE_OCCUPANCY = 2;
// Starting rates only. The rates actually charged come from Admin →
// Commission settings, per property type and moment of booking
// (_rates.js): the host commission applies to the room, extra guests,
// paid amenities and pet fees; the guest service fee to the stay subtotal.
const BASE_COMMISSION_RATE = 5;
const AMENITY_COMMISSION_RATE = 5;
const GUEST_SERVICE_FEE_RATE = 5; // Aerva's guest service fee — not refunded; only an admin can make an exception, with a reason
const { ratesFor } = require('./_rates');
const MAX_STAYS = 5; // matches the frontend cap — reject anything absurd
const MAX_EXPERIENCES = 5; // same reasoning, for the experiences array
const MAX_AMENITIES_PER_STAY = 15;

// ---- Free cancellation add-on (owner, 9 Nov 2026) ----
// At checkout for a stay whose host offers it (listings.free_cancel_offered,
// off by default — 2026-11-10-06-free-cancel-optin.sql; not an experience,
// not a stay included with one, not a split/group payment) the guest may
// add "Free cancellation" for
// the host's price (below), kept within 5%–30% of the booking price: the stay subtotal after
// discount, with paid amenities and pet fees, before GST, service fee and
// deposit. With it, a cancellation up to FREE_CANCEL_HOURS before the
// check-in MOMENT (listing's check-in time, property's clock —
// _booking-rules.js checkInMomentMs) refunds the booking price, its GST and
// the deposit in full. The add-on itself is not refunded and is paid to the
// host, less Aerva's commission at the host's rate (folded into the order's
// commission_amount / payout_amount; its own part kept in
// free_cancel_commission). GST on it at the stay's rate (_gst.js stayGst —
// for Aerva's CA to confirm). Offered only while check-in is more than
// FREE_CANCEL_HOURS away. The window is never stored: it is always worked
// out from the booking's arrival, so it moves with a change of dates.
// Columns: migrations/2026-11-10-01-free-cancellation.sql (until it has run, the
// add-on is not offered and nothing is charged).
// The add-on's PRICE is the host's (owner, 10 Nov 2026 — replacing the flat
// 15%): a fixed ₹ amount per booking (listings.free_cancel_fee, whole
// rupees, ₹0 – ₹1,00,000; 2026-11-10-07-free-cancel-fee.sql), kept
// between FREE_CANCEL_MIN_PCT and FREE_CANCEL_MAX_PCT of each booking's
// stay subtotal (the booking price above), worked out per booking at quote
// time (freeCancelCharge). A listing switched on without an amount (switched
// on before hosts set the price) counts as NOT offering it. The fixed amount
// a booking was bought with is kept on the order (orders.free_cancel_fixed)
// so a change re-clamps it on the new subtotal (_booking-changes.js).
// FREE_CANCEL_PERCENT is the old flat rate: kept only for bookings made
// before the host-set price (orders.free_cancel_fixed empty), whose added
// nights still add 15% of their price, as they were sold.
const FREE_CANCEL_PERCENT = 15;
const FREE_CANCEL_MIN_PCT = 5;
const FREE_CANCEL_MAX_PCT = 30;
const FREE_CANCEL_FIXED_MIN = 0;   // owner, 11 Nov 2026 (was ₹100). ₹0 = free cancellation included in every booking at no charge; any other amount is kept between 5% and 30% of the stay price
const FREE_CANCEL_FIXED_MAX = 100000;
const FREE_CANCEL_HOURS = 48;
// What one booking pays for the add-on: the host's fixed amount, kept
// between 5% (rounded up) and 30% (rounded down) of the stay subtotal, in
// whole rupees. 0 when there is no valid fixed amount or no subtotal.
function freeCancelCharge(fixed, subtotal) {
  if (fixed == null || fixed === '') return 0;
  const f = Math.round(Number(fixed));
  const sub = Number(subtotal);
  if (!(f >= 0) || !(sub > 0)) return 0;
  if (f === 0) return 0;   // ₹0 = free cancellation included at no charge (owner, 11 Nov 2026); no 5% floor
  const lo = Math.ceil(sub * FREE_CANCEL_MIN_PCT / 100);
  const hi = Math.floor(sub * FREE_CANCEL_MAX_PCT / 100);
  if (hi < lo) return Math.max(0, hi);   // only for a stay of a few rupees
  return Math.min(hi, Math.max(lo, f));
}
// A listing's fixed amount as stored, or null when it has none / an invalid one.
function freeCancelFixedOf(listing) {
  const v = listing ? listing.free_cancel_fee : null;
  if (v == null || v === '') return null;
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= FREE_CANCEL_FIXED_MIN && n <= FREE_CANCEL_FIXED_MAX ? n : null;
}
// The host's form input: { offered, fee } to save, or { error } (the switch
// on without a valid amount is refused). Switched off, the amount is kept
// (null when none was sent) so switching back on remembers it.
function parseFreeCancelSetting(offered, rawFee) {
  const on = offered === true;
  const empty = rawFee == null || String(rawFee).trim() === '';
  let fee = null;
  if (!empty) {
    const n = Number(String(rawFee).replace(/[,\s₹]/g, ''));
    if (!Number.isFinite(n) || Math.round(n) !== n || n < FREE_CANCEL_FIXED_MIN || n > FREE_CANCEL_FIXED_MAX) {
      if (on) return { error: `Enter the free cancellation price as a whole amount between ₹${FREE_CANCEL_FIXED_MIN} and ₹${FREE_CANCEL_FIXED_MAX.toLocaleString('en-IN')}.`, reason: 'free_cancel_fee_invalid' };
    } else fee = n;
  }
  if (on && fee == null) return { error: 'Enter the price guests pay for free cancellation, or turn free cancellation off.', reason: 'free_cancel_fee_required' };
  return { offered: on, fee };
}
function freeCancelUntilMs(arrival, zone, checkInTime) {
  return checkInMomentMs(arrival, zone, checkInTime) - FREE_CANCEL_HOURS * 3600e3;
}
// "12 Dec 2026, 2:00 PM" on the property's clock.
function freeCancelLabel(ms, zone) {
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleString('en-IN', { timeZone: safeZone(zone), day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })
    .replace(/\b(am|pm)\b/, (m) => m.toUpperCase());
}
// A booking row's add-on, whole rupees (0 for rows made before the columns).
function addOnOf(row) {
  const n = (k) => Math.max(0, Math.round(Number(row && row[k]) || 0));
  const refunded = !!row && (row.free_cancel_refunded === true || row.free_cancel_refunded === 'true');
  // fixed: the host's amount it was sold with (null for bookings made before
  // the host-set price, or before 2026-11-10-07-free-cancel-fee.sql).
  const fx = row && row.free_cancel_fixed != null && row.free_cancel_fixed !== '' ? Math.round(Number(row.free_cancel_fixed)) : null;
  return { fee: n('free_cancel_fee'), gst: n('free_cancel_gst'), commission: n('free_cancel_commission'), refunded, fixed: fx != null && fx >= 0 ? fx : null,
    // Sold with a ₹0 price: free cancellation is part of the booking, nothing was charged for it.
    included: fx === 0 };
}
// Still inside the window (a transferred booking cannot be cancelled at all).
function freeCancelActive(row, zone, checkInTime, nowMs = Date.now()) {
  const fc = row ? addOnOf(row) : null;
  if (!row || !(fc.fee > 0 || fc.included) || row.transfer_change_id) return false;
  return nowMs < freeCancelUntilMs(row.arrival, zone, checkInTime);
}
// Has the database update that adds the order money columns
// (free_cancel_*) run? Asked once per instance while it
// has; re-asked on each call until then (cheap, and an update applied
// mid-session is picked up at once).
let orderMoneyColumnsKnown = false;
async function orderMoneyColumnsReady(sql) {
  if (orderMoneyColumnsKnown) return true;
  try { await sql`SELECT free_cancel_fee, free_cancel_gst, free_cancel_commission, free_cancel_refunded FROM orders LIMIT 0`; orderMoneyColumnsKnown = true; }
  catch (err) { orderMoneyColumnsKnown = false; }
  return orderMoneyColumnsKnown;
}

// listings.max_guests and listings.bedrooms are TEXT columns. Newer
// listings hold a bare number, but older ones hold what the old
// submission form allowed — "3–4", "9+", "Up to 8". The largest number
// in the value is the reading, matching what search has always done.
// Returns null when there is no number at all, which callers must treat
// as "unknown", never as zero.
//
// Lives here, and is exported, so there is ONE of it: get-listings.js had
// the only copy and everything that priced or booked a stay used a plain
// Number() instead, which is how capacity came to be enforced in search
// but not at checkout.
// A listing's extra-guest terms (owner, 11 Nov 2026): the host chooses how
// many guests the nightly rate covers and the fee per extra guest per night.
// A Resort sets them on each room. Not set: 2 guests and ₹1,500, as before.
function extraGuestTerms(listing) {
  const inc = listing ? parseInt(listing.included_guests, 10) : NaN;
  const fee = listing && listing.extra_guest_fee != null && listing.extra_guest_fee !== '' ? Number(listing.extra_guest_fee) : NaN;
  return { included: Number.isInteger(inc) && inc >= 1 ? inc : BASE_OCCUPANCY, fee: Number.isFinite(fee) && fee >= 0 ? Math.round(fee) : EXTRA_GUEST_RATE };
}
// The host's form input → { included, fee } to save (null = leave as the default), or { error }.
function parseExtraGuestSetting(rawIncluded, rawFee, maxGuests) {
  const blank = (v) => v == null || String(v).trim() === '';
  const out = { included: null, fee: null };
  if (!blank(rawIncluded)) {
    const n = Number(rawIncluded);
    const max = parseInt(maxGuests, 10);
    if (!Number.isInteger(n) || n < 1 || n > 100) return { error: 'Choose how many guests the nightly rate covers.', field: 'includedGuests' };
    if (Number.isInteger(max) && max >= 1 && n > max) return { error: `The guests included in the nightly rate (${n}) cannot be more than the maximum guests (${max}).`, field: 'includedGuests' };
    out.included = n;
  }
  if (!blank(rawFee)) {
    const f = Number(String(rawFee).replace(/[,\s₹]/g, ''));
    if (!Number.isFinite(f) || Math.round(f) !== f || f < 0 || f > 100000) return { error: 'Enter the fee per extra guest as a whole amount between ₹0 and ₹1,00,000.', field: 'extraGuestFee' };
    out.fee = f;
  }
  return out;
}
function parseMaxGuests(raw) {
  if (!raw) return null;
  const numbers = String(raw).match(/\d+/g);
  if (!numbers) return null;
  return Math.max(...numbers.map(Number));
}

function calculateNights(arrival, departure) {
  const arrivalDate = new Date(arrival);
  const departureDate = new Date(departure);
  return Math.round((departureDate - arrivalDate) / (1000 * 60 * 60 * 24));
}

// 'YYYY-MM-DD' + N days -> 'YYYY-MM-DD', for computing a multi-day
// experience's end date from its start date and the host's set duration.
function addDaysToDateStr(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Every night of a stay as 'YYYY-MM-DD' strings: arrival up to (not
// including) departure — the same convention calculateNights already
// implies (departure is checkout day, not a night stayed).
function getNightsInRange(arrival, departure) {
  const nights = [];
  let d = new Date(arrival);
  const end = new Date(departure);
  while (d < end) {
    nights.push(d.toISOString().split('T')[0]);
    d.setDate(d.getDate() + 1);
  }
  return nights;
}

// Normalizes a DATE column value to 'YYYY-MM-DD' whether the driver
// returns it as a JS Date object or an already-formatted string — safer
// than assuming one or the other for something this payment-critical.
function toDateStr(val) {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString().split('T')[0];
  return String(val).slice(0, 10);
}

// Re-fetches and re-validates every selected paid amenity fresh from the
// database — never trusts price, name, or availability from the browser.
// Returns { amenityTotal, amenityDetails, error }. On any invalid
// selection (wrong listing, inactive, a date outside the amenity's
// availability window, or a date outside the stay itself), returns an
// error rather than silently dropping it — a payment total should never
// change quietly out from under what the guest actually selected.
async function validateAndPriceAmenities(sql, listingId, arrival, departure, requested) {
  if (!Array.isArray(requested) || requested.length === 0) {
    return { amenityTotal: 0, amenityDetails: [] };
  }
  if (requested.length > MAX_AMENITIES_PER_STAY) {
    return { error: 'Too many amenities selected for one stay.' };
  }

  const stayNights = new Set(getNightsInRange(arrival, departure));
  const amenityDetails = [];
  let amenityTotal = 0;

  for (const req of requested) {
    const amenityId = Number(req.amenityId);
    const dates = Array.isArray(req.dates) ? [...new Set(req.dates)] : [];
    if (!amenityId || dates.length === 0) continue;

    const rows = await sql`
      SELECT id, name, price, available_from, available_until, excluded_weekdays
      FROM listing_amenities
      WHERE id = ${amenityId} AND listing_id = ${listingId} AND is_active = TRUE
    `;
    const amenity = rows[0];
    if (!amenity) {
      return { error: `One of the selected amenities is no longer available. Please refresh and try again.` };
    }
    const excludedWeekdays = Array.isArray(amenity.excluded_weekdays) ? amenity.excluded_weekdays : [];

    for (const date of dates) {
      if (!stayNights.has(date)) {
        return { error: `${amenity.name}: selected date ${date} isn't part of this stay.` };
      }
      // getDay() on a 'YYYY-MM-DD' string parses as UTC midnight, which
      // matches how getNightsInRange built these same strings above — no
      // timezone drift between the two.
      const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
      if (excludedWeekdays.includes(weekday)) {
        return { error: `${amenity.name} isn't available on ${date} (unavailable on that day of the week).` };
      }
      if (amenity.available_from && date < toDateStr(amenity.available_from)) {
        return { error: `${amenity.name} isn't available on ${date}.` };
      }
      if (amenity.available_until && date > toDateStr(amenity.available_until)) {
        return { error: `${amenity.name} isn't available on ${date}.` };
      }
    }

    const price = Number(amenity.price);
    const total = price * dates.length;
    amenityTotal += total;
    amenityDetails.push({ id: amenity.id, name: amenity.name, pricePerNight: price, dates, total });
  }

  return { amenityTotal, amenityDetails };
}

// Computes the discount for one candidate — either the listing's
// standing discount fields, or one row from listing_promotions — given
// they've already passed their own eligibility checks (min nights, date
// range). Shared so both sources price identically.
function discountAmountFor(discountType, discountValue, subtotalBeforeDiscount) {
  // Never negative (a negative value saved on a listing must not raise the
  // price) and never more than the price itself.
  if (discountType === 'percentage') {
    return Math.max(0, Math.min(subtotalBeforeDiscount, Math.round(subtotalBeforeDiscount * (Number(discountValue) / 100)))) || 0;
  }
  if (discountType === 'flat') {
    return Math.max(0, Math.min(Number(discountValue), subtotalBeforeDiscount)) || 0;
  }
  return 0;
}

// A stay can be eligible for more than one discount at once: the
// listing's single "standing" discount (discount_type/discount_value on
// listings itself) and/or any number of date-scoped promotions
// (listing_promotions — see update-listing-pricing.js). Rather than
// stacking them, the guest simply gets whichever single one saves them
// the most. A promotion applies when the stay's arrival date falls
// within [start_date, end_date) and nights meets its own min_nights, if
// any — same inclusive-start/exclusive-end convention used everywhere
// else in this codebase.
function calculateDiscount(listing, nights, arrival, subtotalBeforeDiscount, promotions) {
  const candidates = [];

  if (listing.discount_type && listing.discount_value) {
    if (!listing.discount_min_nights || nights >= listing.discount_min_nights) {
      candidates.push(discountAmountFor(listing.discount_type, listing.discount_value, subtotalBeforeDiscount));
    }
  }

  for (const promo of promotions || []) {
    if (!promo.is_active) continue;
    if (promo.min_nights && nights < promo.min_nights) continue;
    const arrivalStr = arrival; // already 'YYYY-MM-DD'
    const startStr = toDateStr(promo.start_date);
    const endStr = toDateStr(promo.end_date);
    if (arrivalStr < startStr || arrivalStr >= endStr) continue;
    candidates.push(discountAmountFor(promo.discount_type, promo.discount_value, subtotalBeforeDiscount));
  }

  return candidates.length ? Math.max(...candidates) : 0;
}


// Prices one stay. s: { listingId, roomId, arrival, departure, guests, adults,
// pets, petTypes, serviceAnimals, youngLitterCount, selectedAmenities,
// includedWithExperienceId }. i: its position (for messages).
// excludeOrderId: when pricing a CHANGE to a booking, that booking's own
// nights do not count as taken. Returns { detail } or { error }.
// ---- One home, several layouts (owner, 7 Dec 2026) ----
// listings.layouts: the host's SMALLER layouts of the home, e.g. a 3-bedroom
// flat also offered as 1 bedroom and 2 bedrooms, each with its own price a
// night and guest limit. The whole home is the listing itself. A layout is
// asked for by key ('b1', 'b2', …), never trusted by price from the browser.
function layoutLabel(n) { return n === 1 ? '1 bedroom' : `${n} bedrooms`; }
function layoutsOf(listing) {
  let raw = listing && listing.layouts;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (e) { raw = null; } }
  if (!raw || raw.enabled === false) return [];
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw.items) ? raw.items : []);
  const whole = Number(listing.bedrooms) || 0;
  const cap = parseMaxGuests(listing.max_guests);
  const seen = new Set();
  return list.map(x => ({ bedrooms: Math.floor(Number(x && x.bedrooms)), maxGuests: Math.floor(Number(x && x.maxGuests)), rate: Math.round(Number(x && x.rate)) }))
    .filter(x => x.bedrooms >= 1 && (!whole || x.bedrooms < whole) && x.maxGuests >= 1 && (!cap || x.maxGuests <= cap) && x.rate >= 100 && !seen.has(x.bedrooms) && seen.add(x.bedrooms))
    .sort((a, b) => a.bedrooms - b.bedrooms)
    .map(x => ({ key: 'b' + x.bedrooms, label: layoutLabel(x.bedrooms), bedrooms: x.bedrooms, maxGuests: x.maxGuests, rate: x.rate }));
}
// What a host may save (update-listing-pricing.js): the same checks, with
// a plain reason when something is off. Returns { value } or { error }.
function cleanLayouts(input, listing) {
  if (!input || input.enabled === false) return { value: { enabled: false, items: [] } };
  const items = Array.isArray(input.items) ? input.items.slice(0, 6) : [];
  const whole = Number(listing.bedrooms) || 0;
  const cap = parseMaxGuests(listing.max_guests);
  const wholeRate = Number(listing.nightly_rate) || 0;
  const out = [];
  for (const x of items) {
    const b = Math.floor(Number(x && x.bedrooms)), g = Math.floor(Number(x && x.maxGuests)), r = Math.round(Number(x && x.rate));
    if (!b && !g && !r) continue;
    if (!(b >= 1)) return { error: 'Each layout needs a number of bedrooms.' };
    if (whole && b >= whole) return { error: `A smaller layout must have fewer bedrooms than the whole home (${whole}).` };
    if (!(g >= 1)) return { error: `${layoutLabel(b)}: enter how many guests it sleeps.` };
    if (cap && g > cap) return { error: `${layoutLabel(b)}: it cannot sleep more guests than the whole home (${cap}).` };
    if (!(r >= 100)) return { error: `${layoutLabel(b)}: enter a price a night.` };
    if (wholeRate && r >= wholeRate) return { error: `${layoutLabel(b)}: its price must be lower than the whole home's (₹${wholeRate.toLocaleString('en-IN')}).` };
    if (out.some(o => o.bedrooms === b)) return { error: `${layoutLabel(b)} is listed twice.` };
    out.push({ bedrooms: b, maxGuests: g, rate: r });
  }
  if (!whole) return out.length ? { error: 'Set the number of bedrooms for the whole home first.' } : { value: { enabled: false, items: [] } };
  return { value: { enabled: out.length > 0, items: out.sort((a, b) => a.bedrooms - b.bedrooms) } };
}

const MAX_NIGHTS = Math.max(1, Number(process.env.AERVA_MAX_NIGHTS) || 90);
const MAX_DAYS_AHEAD = Math.max(30, Number(process.env.AERVA_MAX_DAYS_AHEAD) || 365);
async function priceStay(sql, s, i, { excludeOrderId = null, at = null } = {}) {
  if (!s.listingId || !s.arrival || !s.departure || !s.guests) {
    return { error: `Stay ${i + 1}: please choose a home, your dates and the number of guests.` };
  }

      // The listing is looked up fresh from the database — this is the
      // "validate against what the owner actually shared" step. A listing
      // that's been rejected, deleted, or never approved can't be booked,
      // no matter what the browser sends.
      const rows = await sql`
        SELECT id, property_name, nightly_rate, discount_type, discount_value,
               discount_min_nights, commission_rate, security_deposit,
               pet_friendly, max_pets_allowed, pet_fee, allowed_pet_types,
               max_guests, property_type, listing_type, timezone, to_jsonb(listings)->>'same_day_until' AS same_day_until,
               -- the host's extra-guest terms (2026-11-11-04-extra-guest-terms.sql); missing = 2 guests, ₹1,500
               to_jsonb(listings)->>'included_guests' AS included_guests, to_jsonb(listings)->>'extra_guest_fee' AS extra_guest_fee,
               to_jsonb(listings)->>'check_in_time' AS check_in_time,
               -- the host's choice (2026-11-10-06-free-cancel-optin.sql); missing = off
               COALESCE((to_jsonb(listings)->>'free_cancel_offered')::boolean, false) AS free_cancel_offered,
               -- the host's fixed price for it (2026-11-10-07-free-cancel-fee.sql); missing = not offered
               to_jsonb(listings)->>'free_cancel_fee' AS free_cancel_fee,
               -- smaller layouts of the home (2026-12-07-02-layouts.sql); missing = none
               bedrooms, to_jsonb(listings)->'layouts' AS layouts
        FROM listings
        WHERE id = ${s.listingId} AND status = 'approved'
      `;
      const listing = rows[0];
      // An experience is never booked as a stay (its price is per person or
      // per group, with its own GST): only a tampered request asks for that.
      if (!listing || listing.listing_type === 'experience') {
        return { error: `Stay ${i + 1}: this home is no longer available to book.` };
      }

      // A Resort's real price and capacity live on the SPECIFIC ROOM
      // being booked, never on the listing itself — the listing's own
      // nightly_rate for a Resort is just the cheapest active room's
      // price (used for card display/sorting), not what any particular
      // room actually costs. Using it directly here would have meant a
      // guest booking an expensive room could be charged the cheapest
      // room's rate instead. room stays null for a non-Resort stay,
      // where the listing's own fields are correctly authoritative.
      let room = null;
      if (listing.property_type === 'Resort') {
        if (!s.roomId) {
          return { error: `Stay ${i + 1}: please select a specific room for this resort.` };
        }
        const roomRows = await sql`
          SELECT id, room_name, max_occupancy, nightly_rate, is_active,
                 -- the room's own extra-guest terms (2026-11-11-05); missing = 2 guests, ₹1,500
                 to_jsonb(listing_rooms)->>'included_guests' AS included_guests, to_jsonb(listing_rooms)->>'extra_guest_fee' AS extra_guest_fee
          FROM listing_rooms WHERE id = ${s.roomId} AND listing_id = ${listing.id}
        `;
        room = roomRows[0];
        if (!room || !room.is_active) {
          return { error: `Stay ${i + 1}: this room is no longer available to book.` };
        }
        if (!room.nightly_rate) {
          return { error: `Stay ${i + 1}: this room doesn't have a rate set yet.` };
        }
      } else if (!listing.nightly_rate) {
        return { error: `Stay ${i + 1}: ${listing.property_name} doesn't have a rate set yet.` };
      }
      // A smaller layout of the home (not for a Resort's rooms): its own
      // price a night and guest limit; the calendar is the home's.
      let layout = null;
      if (!room && s.layoutKey && s.layoutKey !== 'whole') {
        layout = layoutsOf(listing).find(l => l.key === String(s.layoutKey)) || null;
        if (!layout) return { error: `Stay ${i + 1}: ${listing.property_name} is no longer offered as that layout. Please choose again.` };
      }

      // A real calendar day first: 2027-02-31 must not roll over to March
      // and then be refused for the wrong reason.
      const realDay = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v)); if (!m) return false; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]; };
      if (!realDay(s.arrival) || !realDay(s.departure)) {
        return { error: `Stay ${i + 1}: please choose valid dates.` };
      }
      const nights = calculateNights(s.arrival, s.departure);
      // Whole people only: 2.5 guests would slip under the extra-guest
      // charge and the capacity check alike.
      const guests = Number(s.guests);
      if (!nights || nights <= 0) {
        return { error: `Stay ${i + 1}: please choose a check-out date after the check-in date.` };
      }
      if (!Number.isInteger(guests) || guests < 1) {
        return { error: `Stay ${i + 1}: please choose the number of guests.` };
      }
      // Dates must be real calendar dates, and not in the past on the
      // property's clock; tonight only until the host's same-day cut-off
      // (listings.same_day_until, _booking-rules.js).
      // A change to a booking already under way keeps its original arrival.
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s.arrival)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(s.departure))) {
        return { error: `Stay ${i + 1}: please choose valid dates.` };
      }
      // Limits every booking keeps (16 Dec 2026 audit): at most MAX_NIGHTS
      // nights in one booking (a longer stay is a rental, with its own law
      // and paperwork), and check-in at most MAX_DAYS_AHEAD days away (hosts'
      // calendars and prices are not set further out).
      if (nights > MAX_NIGHTS) return { error: `Stay ${i + 1}: a booking can be for at most ${MAX_NIGHTS} nights. For a longer stay, please contact Aerva Support.`, reason: 'too_long' };
      if (!s.keepArrival && String(s.arrival) > new Date(Date.now() + MAX_DAYS_AHEAD * 864e5).toISOString().slice(0, 10)) {
        return { error: `Stay ${i + 1}: bookings open up to ${Math.round(MAX_DAYS_AHEAD / 30)} months ahead. Please choose an earlier check-in date.`, reason: 'too_far' };
      }
      const earliest = earliestArrival(listing.timezone, Date.now(), Number(listing.same_day_until) || 24);
      if (!s.keepArrival && String(s.arrival) < earliest) {
        return { error: String(s.arrival) >= earliestArrival(listing.timezone)
          ? `Stay ${i + 1}: this home takes bookings for tonight only until ${sameDayLabel(listing.same_day_until)}. Please choose tomorrow or a later date.`
          : `Stay ${i + 1}: check-in cannot be in the past. Please choose today or a later date.` };
      }

      // A stay must include at least one adult (18 or over) — children and
      // infants can't be the sole guest(s) on a booking. Enforced here,
      // not just via the guest-count stepper's floor on the frontend
      // (index.html's lgCounts), since that's a UI convenience a direct
      // API call could bypass — this is the actual guarantee. Note this
      // can't verify anyone's real age; like every booking platform, it
      // relies on the guest accurately representing their party.
      const adults = Number(s.adults);
      if (!Number.isInteger(adults) || adults < 1 || adults > guests) {
        return { error: `Stay ${i + 1}: at least one adult (18 or over) is required — children can't book a stay on their own.` };
      }

      // A stay is a single physical unit (a villa, a studio, a room) —
      // priced flat per night regardless of how many people are in it,
      // but still genuinely limited by how many people can actually fit.
      // For a Resort this checks the SPECIFIC room's own capacity, not
      // any listing-level number (which isn't meaningful for a Resort).
      // parseMaxGuests, not Number(). listings.max_guests is a TEXT
      // column and older listings hold values like "3–4", "9+" or
      // "Up to 8" rather than a bare number. Number("3–4") is NaN,
      // NaN > 0 is false, and the whole check below was therefore
      // SKIPPED for those listings — a four-person villa would accept a
      // booking for fifty. Search never had the bug (get-listings.js has
      // always parsed the same values properly), so such a listing turned
      // up correctly in results and then went unchecked at checkout.
      // listing_rooms.max_occupancy is a real integer, so it needs none
      // of this.
      const capacityLimit = room ? Number(room.max_occupancy) : layout ? layout.maxGuests : parseMaxGuests(listing.max_guests);
      if (capacityLimit > 0 && guests > capacityLimit) {
        return {
          error: room
            ? `Stay ${i + 1}: ${room.room_name || 'This room'} sleeps up to ${capacityLimit} guests, but ${guests} were requested. Please choose a larger room or book an additional room for the rest of your group.`
            : `Stay ${i + 1}: ${listing.property_name}${layout ? ` (${layout.label})` : ''} sleeps up to ${capacityLimit} guests, but ${guests} were requested. Please ${layout ? 'choose a larger layout or ' : ''}reduce the guest count or book an additional stay for the rest of your group.`
        };
      }

      // ---- Availability, checked here for real (not just in the search
      // results the guest happened to click through from) ----
      // 1. Host-blocked dates (maintenance, personal use, etc. — see
      //    update-listing-pricing.js / listing_blocked_dates).
      // 2. Any other already-PAID booking on this same listing that
      //    overlaps. get-listings.js's search already excludes listings
      //    with an overlap for the dates a guest searched, but that's a
      //    point-in-time filter — nothing stopped two guests racing to
      //    pay for the same dates, or a guest paying from a stale page.
      //    This is the actual guarantee against a double-booked stay.
      // A NULL room_id on listing_blocked_dates blocks the WHOLE listing
      // (e.g. the resort's grounds are shut for a day) — always checked.
      // A room_id-specific block only applies to that one room, so for a
      // non-Resort stay (room is null) this condition is simply skipped,
      // matching the old listing-wide-only behavior exactly.
      const blockedRows = await sql`
        SELECT 1 FROM listing_blocked_dates
        WHERE listing_id = ${listing.id}
          AND (room_id IS NULL OR room_id = ${room ? room.id : null})
          AND start_date < ${s.departure}::date
          AND end_date > ${s.arrival}::date
        LIMIT 1
      `;
      if (blockedRows[0]) {
        return { error: `Stay ${i + 1}: ${room ? (room.room_name || 'This room') : listing.property_name} isn't available for those dates.` };
      }
      // For a Resort, only an existing PAID booking of the SAME room
      // counts as an overlap — a different room at the same resort being
      // booked for the same dates is completely fine and expected. This
      // was previously checked at the whole-listing level, which meant
      // one room's booking could incorrectly block every other room at
      // the same resort from ever being booked for those dates.
      const overlapRows = room
        ? await sql`
            SELECT 1 FROM orders
            WHERE room_id = ${room.id} AND status = 'paid'
              AND arrival < ${s.departure}::date AND departure > ${s.arrival}::date
              AND (${excludeOrderId}::int IS NULL OR id <> ${excludeOrderId}::int)
            LIMIT 1
          `
        : await sql`
            SELECT 1 FROM orders
            WHERE listing_id = ${listing.id} AND status = 'paid'
              AND arrival < ${s.departure}::date AND departure > ${s.arrival}::date
              AND (${excludeOrderId}::int IS NULL OR id <> ${excludeOrderId}::int)
            LIMIT 1
          `;
      if (overlapRows[0]) {
        return { error: `Stay ${i + 1}: ${room ? (room.room_name || 'This room') : listing.property_name} was just booked for those dates. Please choose different dates.` };
      }
      // Dates held for a guest who has paid and whose details are being
      // verified (_guest-verify.js): not available to anyone else, nor to a
      // change of another booking.
      if (await require('./_guest-verify').datesHeld(sql, { listingId: listing.id, roomId: room ? room.id : null, arrival: s.arrival, departure: s.departure })) {
        return { error: `Stay ${i + 1}: ${room ? (room.room_name || 'This room') : listing.property_name} isn't available for those dates.` };
      }

      // Rounded, because Aerva deals in whole rupees: every money column
      // on orders (subtotal, gst, total, commission_amount, payout_amount)
      // is an integer. listing_rooms.nightly_rate is numeric and could
      // hold 4999.50, which gave a subtotal of 14998.5 on a three-night
      // stay — quoted to the guest with the paise, then SILENTLY ROUNDED
      // to 14999 by Postgres on the way into orders.subtotal, so the
      // record and the charge disagreed. listings.nightly_rate is already
      // an integer column and never had the problem.
      const rate = room ? Math.round(Number(room.nightly_rate)) : layout ? layout.rate : Number(listing.nightly_rate);
      const roomTotal = rate * nights;
      // How many guests the nightly rate covers and what each extra one
      // pays per night: the host's own — the room's for a Resort, the
      // listing's otherwise (2 guests / ₹1,500 where none is set).
      const egTerms = extraGuestTerms(room || listing);
      const extraGuests = Math.max(guests - egTerms.included, 0);
      const extraTotal = extraGuests * egTerms.fee * nights;
      const beforeDiscount = roomTotal + extraTotal;
      // A promotion set on one resort room applies to that room only; one
      // with no room (room_id NULL) applies to the whole listing.
      const promoRows = await activePromotions(sql, listing.id, room ? room.id : null);
      let discountAmount = calculateDiscount(listing, nights, s.arrival, beforeDiscount, promoRows);
      // A host's special offer from Messages (_special-offers.js), already
      // checked for this guest by create-order.js. It holds only for its own
      // home, dates and guests; the bigger discount wins, never both.
      let specialOfferId = null;
      if (s.specialOffer && s.specialOffer.id) {
        const so = s.specialOffer;
        const sameGuests = Number(so.adults) === Number(s.adults || guests) && Number(so.children || 0) === Number(s.children || 0) && Number(so.infants || 0) === Number(s.infants || 0);
        if (Number(so.listingId) !== Number(listing.id) || so.arrival !== s.arrival || so.departure !== s.departure || !sameGuests || room) {
          const nd = (x) => new Date(x + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
          return { error: `Stay ${i + 1}: the special offer is for ${nd(so.arrival)} – ${nd(so.departure)} with ${so.adults} ${Number(so.adults) === 1 ? 'adult' : 'adults'}${so.children ? `, ${so.children} ${Number(so.children) === 1 ? 'child' : 'children'}` : ''}${so.infants ? `, ${so.infants} ${Number(so.infants) === 1 ? 'infant' : 'infants'}` : ''}. Please keep those dates and guests to use it, or book without the offer.`, reason: 'offer_mismatch' };
        }
        const pct = Math.max(0, Math.min(20, Math.round(Number(so.percent) || 0)));
        discountAmount = Math.max(discountAmount, Math.round(beforeDiscount * pct / 100));
        specialOfferId = Number(so.id);
      }

      // Amenities are priced fresh from the database and are never
      // discounted — the discount applies to the room rate only, not to
      // optional add-ons chosen on top of it.
      const { amenityTotal, amenityDetails, error: amenityError } = await validateAndPriceAmenities(
        sql, listing.id, s.arrival, s.departure, s.selectedAmenities
      );
      if (amenityError) {
        return { error: `Stay ${i + 1}: ${amenityError}` };
      }

      // Pets — charged PER PET, per stay (not a single flat fee no
      // matter how many), validated against the listing's own policy the
      // same way amenities are: never trusted from the browser alone.
      const requestedPets = Number(s.pets) || 0;
      // Whole pets only (1.5 pets used to be charged 1.5 fees and written as "1 pet").
      if (requestedPets < 0 || !Number.isInteger(requestedPets)) {
        return { error: `Stay ${i + 1}: please choose a whole number of pets.` };
      }
      if (requestedPets > 0 && !listing.pet_friendly) {
        return { error: `Stay ${i + 1}: ${listing.property_name} doesn't allow pets.` };
      }
      if (listing.max_pets_allowed != null && requestedPets > Number(listing.max_pets_allowed)) {
        return { error: `Stay ${i + 1}: ${listing.property_name} allows at most ${listing.max_pets_allowed} pet(s).` };
      }
      // What kind of pet, not just how many — a host who only allows
      // Dogs shouldn't discover a turtle showed up because "pets" was
      // just a headcount with no species attached. Every listed type
      // has to be one the listing actually allows.
      const requestedPetTypes = Array.isArray(s.petTypes) ? s.petTypes.filter(t => typeof t === 'string') : [];
      if (requestedPets > 0) {
        // A pet-friendly listing saved with no types ticked is shown to guests
        // as "Dogs & Cats welcome" (aerva.js) and offers those two to pick:
        // the same here, or every pet booking on it would be refused.
        const listedTypes = Array.isArray(listing.allowed_pet_types) ? listing.allowed_pet_types : [];
        const allowedTypes = listedTypes.length ? listedTypes : ['Dog', 'Cat'];
        if (!requestedPetTypes.length) {
          return { error: `Stay ${i + 1}: please specify what kind of pet(s) you're bringing.` };
        }
        // Never more kinds than pets: the fee and the home's pet limit are
        // counted on the number, the host is informed the kinds.
        if (requestedPetTypes.length > requestedPets) {
          return { error: `Stay ${i + 1}: ${requestedPetTypes.length} kinds of pet were chosen for ${requestedPets} pet${requestedPets === 1 ? '' : 's'}. Please choose one kind for each pet.` };
        }
        const disallowed = requestedPetTypes.filter(t => !allowedTypes.includes(t));
        if (disallowed.length) {
          return { error: `Stay ${i + 1}: ${listing.property_name} doesn't allow ${disallowed.join(', ')}.` };
        }
      }
      const petFeeAmount = requestedPets > 0 ? Math.round(Number(listing.pet_fee || 0) * requestedPets) : 0;

      // Service / support animals and young litter: never counted or
      // charged, but the host needs to know before the guest arrives, so
      // they travel with the booking (see verify-payment.js). Each service
      // animal is its type as chosen on the booking page; young litter is
      // a count, and only means something alongside a pet.
      const requestedServiceAnimals = (Array.isArray(s.serviceAnimals) ? s.serviceAnimals : [])
        .map(a => (a && typeof a === 'object') ? a.type : a)
        .filter(t => typeof t === 'string' && t.trim())
        .map(t => t.trim().slice(0, 30))
        .slice(0, 5);
      const requestedYoungLitter = requestedPets > 0
        ? Math.max(0, Math.min(10, Math.floor(Number(s.youngLitterCount)) || 0))
        : 0;
      // One service / support animal per booking is free. Each one after
      // the first is charged at the listing's pet fee, the same way a pet
      // is — it is not counted toward the pet limit, only charged.
      const chargeableServiceAnimals = Math.max(0, requestedServiceAnimals.length - 1);
      const serviceAnimalFee = Math.round(Number(listing.pet_fee || 0) * chargeableServiceAnimals);
      const animalFees = petFeeAmount + serviceAnimalFee;

      const roomPortion = beforeDiscount - discountAmount; // room + extra guests, after discount, never includes amenities
      const staySubtotal = roomPortion + amenityTotal + animalFees;
      // Rates for this listing's property type, at the moment of booking
      // (or, for a change to a booking, the moment it was first made).
      const rates = await ratesFor(sql, listing, at || new Date());
      const baseCommission = Math.round(roomPortion * (rates.host / 100));
      // Pet fee is commissioned at the same rate as paid amenities — both
      // are optional, host-set extras layered on top of the room rate,
      // not the base booking itself. Folded into amenityCommission
      // (rather than a new field) so verify-payment.js's existing
      // commissionAmount = baseCommission + amenityCommission logic picks
      // it up automatically, with no changes needed there.
      const amenityCommission = Math.round((amenityTotal + animalFees) * (rates.host / 100));
      // Flat rate on the whole stay subtotal — added on top of what the
      // guest pays, never subtracted from what the host receives.
      // GST on the fee (18% from 18 Dec 2026, _rates.js), added on top:
      // guestServiceFee is what the guest pays for the fee, GST included.
      const guestServiceFeeBase = Math.round(staySubtotal * (rates.guest / 100));
      const guestServiceFeeGst = Math.round(guestServiceFeeBase * (rates.feeGst || 0) / 100);
      const guestServiceFee = guestServiceFeeBase + guestServiceFeeGst;

      // Refundable security deposit — the host's own per-listing amount,
      // charged in full on top of everything else. Never discounted,
      // never commissioned, never counted as Aerva revenue: it's held,
      // not earned, and normally goes straight back to the guest (see
      // verify-payment.js for how the 7-day hold and release works).
      const depositAmount = listing.security_deposit ? Number(listing.security_deposit) : 0;

      // GST for this stay: rate from the per-night value of the room
      // itself, applied to the room plus its amenities and pet fees.
      const stayTax = stayGst({ roomPortion, nights, extras: amenityTotal + animalFees });

      // Free cancellation add-on: always worked out (the page offers it with
      // its price), charged only when asked for (s.freeCancel === true) and
      // offered. Offered only where the host has chosen to offer it
      // (listings.free_cancel_offered, off by default; owner, 10 Nov 2026).
      // Never for a stay that comes with an experience, nor when the caller
      // rules it out (s.noFreeCancel: group payments, changes). Asking for it
      // on a listing whose host does not offer it is refused, never quietly
      // dropped, so a page can't charge a total the guest didn't expect.
      // A Resort's rooms book without it (the host form doesn't offer the choice).
      // The host's fixed price is required: switched on without one (before
      // hosts set the price) counts as not offered (owner, 10 Nov 2026).
      const fcFixed = freeCancelFixedOf(listing);
      const hostOffers = listing.free_cancel_offered === true && listing.property_type !== 'Resort' && fcFixed != null;
      if (s.freeCancel === true && !hostOffers && !s.includedWithExperienceId && !s.noFreeCancel) {
        return { error: `Stay ${i + 1}: ${listing.property_name} doesn't offer free cancellation. Please untick it to continue.`, reason: 'free_cancel_not_offered' };
      }
      const fcUntil = freeCancelUntilMs(s.arrival, listing.timezone, listing.check_in_time);
      const fcOffered = hostOffers && !s.includedWithExperienceId && !s.noFreeCancel && Number.isFinite(fcUntil) && Date.now() < fcUntil
        && await orderMoneyColumnsReady(sql);
      // The host's fixed amount, kept between 5% and 30% of this stay's subtotal.
      const fcFee = hostOffers ? freeCancelCharge(fcFixed, staySubtotal) : 0;
      const fcGst = Math.round(fcFee * stayTax.rate / 100);
      const fcCommission = Math.round(fcFee * (rates.host / 100));
      // A ₹0 price: every booking has it, with nothing to tick and nothing charged.
      const fcFree = hostOffers && fcFixed === 0;
      const fcTaken = fcOffered && (fcFree || (fcFee > 0 && s.freeCancel === true));

      return { detail: {
        listingId: listing.id,
        roomId: room ? room.id : null,
        suite: room ? `${listing.property_name} — ${room.room_name || 'Room'}` : layout ? `${listing.property_name} · ${layout.label}` : listing.property_name,
        layoutKey: layout ? layout.key : null, layoutLabel: layout ? layout.label : null,
        arrival: s.arrival,
        departure: s.departure,
        guests,
        nights,
        subtotal: staySubtotal,
        discountAmount,
        specialOfferId,
        extraGuestCharge: extraTotal, // broken out for the guest-facing summary
        includedGuests: egTerms.included, extraGuestFee: egTerms.fee, extraGuests,
        petFeeAmount, // broken out for the guest-facing summary
        serviceAnimalFee,
        petTypes: requestedPetTypes, // trusted server-side validated list, not re-trusted from the browser at verify time
        serviceAnimals: requestedServiceAnimals,
        youngLitterCount: requestedYoungLitter,
        roomPortion,
        baseCommission,
        amenityCommission,
        guestServiceFee, guestServiceFeeBase, guestServiceFeeGst,
        commissionRatePct: rates.host,
        guestFeeRatePct: rates.guest,
        feeGstRate: rates.feeGst || 0, commissionGstRate: rates.commissionGst || 0,
        depositAmount,
        gst: stayTax.gst,
        gstRate: stayTax.rate,
        // Set when these nights came with a with_stay experience.
        withExperienceId: s.includedWithExperienceId || null,
        amenities: amenityDetails,
        // What the add-on would cost (shown at checkout), and what is charged.
        freeCancelOffer: { offered: fcOffered && (fcFee > 0 || fcFree), included: fcOffered && fcFree, fixed: hostOffers ? fcFixed : null, clamped: hostOffers && !fcFree && fcFee !== fcFixed ? (fcFee > fcFixed ? 'min' : 'max') : null,
                           minPercent: FREE_CANCEL_MIN_PCT, maxPercent: FREE_CANCEL_MAX_PCT, fee: fcFee, gst: fcGst,
                           until: Number.isFinite(fcUntil) ? new Date(fcUntil).toISOString() : null, untilLabel: freeCancelLabel(fcUntil, listing.timezone) },
        freeCancelFee: fcTaken ? fcFee : 0,
        freeCancelGst: fcTaken ? fcGst : 0,
        freeCancelCommission: fcTaken ? fcCommission : 0,
        freeCancelUntil: fcTaken ? new Date(fcUntil).toISOString() : null,
        // The host's fixed amount this booking was sold with (orders.free_cancel_fixed).
        freeCancelFixed: fcTaken ? fcFixed : null,
      } };
}

// The listing's active promotions that can apply to this room (or, with
// roomId null, to the listing as a whole). Before listing_promotions had a
// room_id column every promotion was listing-wide, as the fallback reads.
async function activePromotions(sql, listingId, roomId, { onlyCurrent = false } = {}) {
  try {
    return await sql`
      SELECT discount_type, discount_value, min_nights, start_date, end_date, is_active, room_id
      FROM listing_promotions
      WHERE listing_id = ${listingId} AND is_active = TRUE
        AND (room_id IS NULL OR room_id = ${roomId}::int)
        AND (${onlyCurrent} = false OR end_date > CURRENT_DATE)
    `;
  } catch (err) {
    return await sql`
      SELECT discount_type, discount_value, min_nights, start_date, end_date, is_active
      FROM listing_promotions
      WHERE listing_id = ${listingId} AND is_active = TRUE
        AND (${onlyCurrent} = false OR end_date > CURRENT_DATE)
    `;
  }
}

// Experiences with no stated group size are capped at this many guests.
const MAX_EXPERIENCE_GUESTS = 50;

// Prices one experience. ex: { listingId, date, guests }. i: its position.
// Moved from create-order.js; the season check now compares real dates
// (the database returns DATE columns as Date objects, which a text
// comparison never matched — so the season was never enforced).
// Returns { detail } or { error }.
async function priceExperience(sql, ex, i, { at = null } = {}) {
  if (!ex.listingId || !ex.date) return { error: `Experience ${i + 1}: please choose an experience and a date.` };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ex.date))) return { error: `Experience ${i + 1}: please choose a valid date.` };
  const rows = await sql`
    SELECT id, property_name, nightly_rate, experience_price_unit, commission_rate, timezone,
           experience_available_from, experience_available_until, experience_duration_days,
           discount_type, discount_value, discount_min_nights, max_guests, experience_start_time
    FROM listings
    WHERE id = ${ex.listingId} AND status = 'approved' AND listing_type = 'experience'
  `;
  const experience = rows[0];
  if (!experience) return { error: `Experience ${i + 1}: this experience is no longer available to book.` };
  if (!experience.nightly_rate) return { error: `Experience ${i + 1}: ${experience.property_name} doesn't have a price set yet.` };
  if (!ex.keepDate && String(ex.date) < earliestArrival(experience.timezone)) {
    return { error: `Experience ${i + 1}: the date cannot be in the past.` };
  }
  // Today, after its start time: it has already begun (it used to be sold all day).
  if (!ex.keepDate && String(ex.date) === earliestArrival(experience.timezone)) {
    const st = /^(\d{1,2}):(\d{2})/.exec(String(experience.experience_start_time || ''));
    if (st) {
      const now = {};
      new Intl.DateTimeFormat('en-US', { timeZone: safeZone(experience.timezone), hourCycle: 'h23', hour: '2-digit', minute: '2-digit' })
        .formatToParts(new Date()).forEach(p => { now[p.type] = p.value; });
      if (Number(now.hour) * 60 + Number(now.minute) >= Number(st[1]) * 60 + Number(st[2])) {
        return { error: `Experience ${i + 1}: ${experience.property_name} has already started today. Please choose another day.` };
      }
    }
  }
  const durationDays = experience.experience_duration_days && experience.experience_duration_days >= 1 ? experience.experience_duration_days : 1;
  const endDateExclusive = addDaysToDateStr(ex.date, durationDays);
  const from = toDateStr(experience.experience_available_from);
  const until = toDateStr(experience.experience_available_until);
  if (from && ex.date < from) return { error: `Experience ${i + 1}: ${experience.property_name} isn't available until ${from}.` };
  if (until && addDaysToDateStr(ex.date, durationDays - 1) > until) return { error: `Experience ${i + 1}: ${experience.property_name} isn't available after ${until}.` };
  const blocked = await sql`
    SELECT 1 FROM listing_blocked_dates
    WHERE listing_id = ${ex.listingId} AND start_date < ${endDateExclusive}::date AND end_date > ${ex.date}::date
    LIMIT 1
  `;
  if (blocked[0]) return { error: `Experience ${i + 1}: ${experience.property_name} isn't available for those dates.` };
  // Whole people, at least one, and no more than the experience takes
  // (its max_guests if the host set one, otherwise MAX_EXPERIENCE_GUESTS).
  const guests = (ex.guests == null || ex.guests === '') ? 1 : Number(ex.guests);
  if (!Number.isInteger(guests) || guests < 1) return { error: `Experience ${i + 1}: please choose the number of guests.` };
  const guestCap = parseMaxGuests(experience.max_guests) || MAX_EXPERIENCE_GUESTS;
  if (guests > guestCap) return { error: `Experience ${i + 1}: ${experience.property_name} takes up to ${guestCap} guests.` };
  const price = Number(experience.nightly_rate);
  const subtotalBeforeDiscount = experience.experience_price_unit === 'per_person' ? price * guests : price;
  const promos = await activePromotions(sql, ex.listingId, null, { onlyCurrent: true });
  const discountAmount = calculateDiscount(experience, durationDays, ex.date, subtotalBeforeDiscount, promos);
  const subtotal = subtotalBeforeDiscount - discountAmount;
  const rates = await ratesFor(sql, { listing_type: 'experience' }, at || new Date());
  const commissionRate = rates.host;
  const commissionAmount = Math.round(subtotal * (commissionRate / 100));
  const guestServiceFeeBase = Math.round(subtotal * (rates.guest / 100));
  const guestServiceFeeGst = Math.round(guestServiceFeeBase * (rates.feeGst || 0) / 100);
  const guestServiceFee = guestServiceFeeBase + guestServiceFeeGst;
  const expTax = experienceGst(subtotal);
  return { detail: {
    listingId: experience.id, suite: experience.property_name, date: ex.date, endDate: endDateExclusive, durationDays, guests,
    subtotal, commissionRate, commissionAmount, guestServiceFee, guestServiceFeeBase, guestServiceFeeGst, feeGstRate: rates.feeGst || 0, commissionGstRate: rates.commissionGst || 0, guestFeeRatePct: rates.guest, gst: expTax.gst, gstRate: expTax.rate,
    // broken out for the guest-facing summary
    priceUnit: experience.experience_price_unit === 'per_person' ? 'per_person' : 'group', unitPrice: price,
    subtotalBeforeDiscount, discountAmount
  } };
}

module.exports = {
  layoutsOf, cleanLayouts, layoutLabel,
  EXTRA_GUEST_RATE, BASE_OCCUPANCY, BASE_COMMISSION_RATE, AMENITY_COMMISSION_RATE, GUEST_SERVICE_FEE_RATE,
  MAX_STAYS, MAX_EXPERIENCES, MAX_AMENITIES_PER_STAY,
  calculateNights, addDaysToDateStr, getNightsInRange, toDateStr, validateAndPriceAmenities,
  discountAmountFor, calculateDiscount, priceStay, priceExperience, parseMaxGuests,
  activePromotions, MAX_EXPERIENCE_GUESTS,
  FREE_CANCEL_PERCENT, FREE_CANCEL_HOURS, FREE_CANCEL_MIN_PCT, FREE_CANCEL_MAX_PCT, FREE_CANCEL_FIXED_MIN, FREE_CANCEL_FIXED_MAX,
  extraGuestTerms, parseExtraGuestSetting,
  freeCancelCharge, freeCancelFixedOf, parseFreeCancelSetting, freeCancelUntilMs, freeCancelLabel, addOnOf, freeCancelActive, orderMoneyColumnsReady
};
