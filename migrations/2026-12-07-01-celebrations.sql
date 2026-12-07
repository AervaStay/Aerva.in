-- 2026-12-07-01-celebrations.sql — Arya's envelopes (owner, 7 Dec 2026:
-- "when a listing got promoted, I want some envelope card to be opened ...
-- congratulate the host and cohost"; then "if home rating, guest rating and
-- host rating all raised").
-- One row per person per rise in standing (api/_celebrations.js). Shown on
-- their next visit until opened; emailed once. Safe to run more than once.
CREATE TABLE IF NOT EXISTS celebrations (
  id          SERIAL PRIMARY KEY,
  guest_id    INTEGER NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('listing', 'host', 'guest')),
  subject_id  INTEGER NOT NULL,
  tier_key    TEXT NOT NULL,
  tier_label  TEXT,
  from_key    TEXT,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  emailed_at  TIMESTAMPTZ,
  opened_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS celebrations_waiting ON celebrations (guest_id) WHERE opened_at IS NULL;
CREATE INDEX IF NOT EXISTS celebrations_recent ON celebrations (guest_id, kind, subject_id, tier_key, created_at);
