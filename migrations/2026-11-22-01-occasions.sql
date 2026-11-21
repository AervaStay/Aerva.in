-- Admin → Occasions.
--
-- aerva-occasions.js carries the dates in code (owner, 22 Nov 2026: "for
-- Diwali and all keys next 3 years hardcoded"). This table is the other
-- half of that decision: a place to correct a date, switch an occasion
-- off, change its colours, or add a year — without a deploy.
--
-- Deliberately a thin override, not a copy of the table in code. A row
-- here says only what DIFFERS from the file, so an occasion nobody has
-- touched has no row at all and simply follows the code. That means the
-- file stays the source of truth, and the admin screen cannot silently
-- freeze a stale copy of every festival.
--
-- Both Eids depend on the moon being sighted, so their dates are the ones
-- most likely to need correcting here — which is exactly why this exists.

CREATE TABLE IF NOT EXISTS occasion_overrides (
  id          text PRIMARY KEY,                 -- matches an id in aerva-occasions.js
  dates       jsonb NOT NULL DEFAULT '{}'::jsonb,   -- { "2027": "2027-10-29", ... }
  off         boolean NOT NULL DEFAULT false,
  accent      text,
  wash        text,
  before_days integer,
  after_days  integer,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text
);

COMMENT ON TABLE occasion_overrides IS
  'Per-occasion overrides for aerva-occasions.js. A missing row means "use the dates in code".';
