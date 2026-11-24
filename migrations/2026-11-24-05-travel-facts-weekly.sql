-- 2026-11-24-05 — "Did you know?" changes every week, and never repeats.
--
-- Owner, 24 Nov 2026: "Everyweek - I want these facts to be changed. no
-- repetative fact". Each IST week (Monday to Sunday) gets its own set of
-- facts, chosen from those never shown before; the record is kept here.
-- When fewer than two weeks' worth are left, the weekly job writes new ones
-- with the AI (source 'ai'), which Admin → Travel facts can check, edit or
-- switch off. Code: api/_travel-facts.js.

CREATE TABLE IF NOT EXISTS travel_fact_weeks (
  week      TEXT NOT NULL,          -- the Monday it starts, YYYY-MM-DD (India time)
  fact_id   TEXT NOT NULL,
  shown_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (week, fact_id)
);
CREATE INDEX IF NOT EXISTS travel_fact_weeks_fact ON travel_fact_weeks (fact_id);

ALTER TABLE travel_fact_edits ADD COLUMN IF NOT EXISTS source TEXT;
