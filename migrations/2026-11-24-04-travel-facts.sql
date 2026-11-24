-- 2026-11-24-04 — "Did you know?" travel facts, edited from Admin.
--
-- Owner, 24 Nov 2026: a small section on the main page for interesting
-- facts about travel, places, weird and haunted things. The facts ship in
-- api/_travel-facts.js; this table holds Admin's changes to them (a
-- correction, switching one off) and the facts Admin adds. Without it the
-- section still shows the built-in facts.

CREATE TABLE IF NOT EXISTS travel_fact_edits (
  id          TEXT PRIMARY KEY,
  category    TEXT NOT NULL CHECK (category IN ('places', 'weird', 'haunted')),
  region      TEXT,
  city        TEXT,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  off         BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT
);
