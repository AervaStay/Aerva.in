// WHAT A GUEST CALLS A HOST
//
// Owner, 22 Nov 2026: "Ask host if they want to use Alias and doesn't want
// to display - Put a toggle switch that will switch from actual name to
// Alias. By Default, it should be Alias".
//
// A host's legal name belongs to Aerva — payouts, PAN, the bank account,
// the agreement — and to nobody else. What a stranger browsing a listing
// sees is a separate question, and the answer defaults to the quieter one:
// an alias if they have set one, otherwise their first name alone.
//
// Three rules hold everywhere this is used:
//
//   1. The real name is never overwritten. This module only decides what
//      is DISPLAYED; hosts.name stays exactly as it was.
//   2. The toggle defaults to ON (use_alias true, set by the migration),
//      so a host who never opens the setting is still not showing their
//      surname to strangers.
//   3. Aerva's own screens — Admin, Lookup, payouts, the audit log — never
//      call this. Staff deciding a refund need the real person, and a name
//      that changes depending on who is looking is how the wrong account
//      gets paid. Guest-facing code calls this; internal code does not.

// The first word of a name, which is what someone is called.
function firstWordOf(name) {
  const parts = String(name == null ? '' : name).trim().split(/\s+/).filter(Boolean);
  return parts.length ? parts[0] : '';
}

// What to show. `host` is any object carrying name / alias / use_alias,
// however they were selected (hosts.*, or a row that aliased them).
function hostDisplayName(host, fallback = 'Your host') {
  const h = host && typeof host === 'object' ? host : {};
  const real = String(h.name == null ? '' : h.name).trim();
  // Absent column (before the database update runs) reads as ON, which is
  // the safer way round: a missing setting shows less, not more.
  const useAlias = h.use_alias !== false;
  if (!useAlias) return real || fallback;
  const alias = String(h.alias == null ? '' : h.alias).trim();
  if (alias) return alias;
  return firstWordOf(real) || fallback;
}

// The same rule as a SQL expression, for the queries that read a host name
// as part of a bigger row. `h` and `nameCol` are identifiers the caller
// controls — never anything that came in over the wire.
//
// COALESCE(NULLIF(btrim(...), '')) is spelled out rather than hidden in a
// function so that a reader of the query can see which name wins.
function hostDisplaySql(h = 'h', nameCol = null) {
  const real = nameCol || `${h}.name`;
  return `CASE WHEN COALESCE(${h}.use_alias, true)
               THEN COALESCE(NULLIF(btrim(${h}.alias), ''), NULLIF(split_part(btrim(${real}), ' ', 1), ''), ${real})
               ELSE ${real} END`;
}

// Does this deployment have the columns yet? Guest-facing reads fall back
// to the real name only if they must, and say nothing about it.
async function aliasReady(sql) {
  try { await sql`SELECT alias, use_alias FROM hosts LIMIT 0`; return true; }
  catch (err) { return false; }
}

module.exports = { hostDisplayName, hostDisplaySql, firstWordOf, aliasReady };
