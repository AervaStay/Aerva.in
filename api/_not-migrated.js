// /api/_not-migrated.js
// Tells "that column is not there" apart from "the database just broke".
// Not an API endpoint — the leading underscore tells Vercel that.
//
// Why this exists (21 Nov 2026). Across the API there were ~19 places
// written like this:
//
//     try { await sql`UPDATE guests SET phone_verified = true …`; }
//     catch (e) { /* before migration_session_version.sql */ }
//
// The intent was kind: let new code run against a database where the
// update had not been applied yet. The effect was not. That catch swallows
// EVERY error, not just a missing column — a timeout, a dead connection, a
// constraint violation, a genuine bug. The line above is the sharpest
// example: if marking a phone as verified fails for any reason at all, the
// code carries on as though it had worked. The guest looks verified, is
// not, and nothing anywhere records it.
//
// Owner, 21 Nov 2026: "remove any falls backs". Rather than delete the
// try/catch — which would break a deploy whose migrations genuinely had
// not run — each one now swallows ONLY what it was written for and lets
// everything else through to be seen. Two sites already did this by hand
// (host-listings.js, _support.js); this makes it the one shared rule.
//
// 42P01 undefined_table · 42703 undefined_column — Postgres's own codes.

const MISSING = new Set(['42P01', '42703']);

function isMissing(err) {
  const code = String((err && (err.code || (err.cause && err.cause.code))) || '');
  if (MISSING.has(code)) return true;
  if (code) return false;           // a code we can read, and it is not a missing relation
  return /(relation|column)[^]*does not exist/i.test(String((err && err.message) || ''));
}

// Use in a catch: swallows a not-yet-migrated database, rethrows anything
// else so it reaches the logs and the caller.
//   catch (err) { skipIfMissing(err, 'marking a phone verified'); }
function skipIfMissing(err, what) {
  if (!isMissing(err)) throw err;
  if (what) console.warn(`skipped (database update not applied): ${what}`);
}

module.exports = { isMissing, skipIfMissing };
