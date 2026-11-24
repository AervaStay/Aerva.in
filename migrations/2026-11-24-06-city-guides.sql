-- Arya's city guides, kept in the database (owner, 24 Nov 2026: "save some
-- things to do around from the wiki and then save it in DB ... things will
-- be faster"). One row per city: a few lines from Wikipedia and 3–4 things
-- to do from Wikivoyage (_city-guide.js). Filled when a home in the city is
-- approved, only if the city has none saved yet (or only an old one, over
-- 30 days). Safe to apply more than once.
CREATE TABLE IF NOT EXISTS city_guides (
  city_key    TEXT PRIMARY KEY,           -- lower-case city name
  city        TEXT NOT NULL,
  data        JSONB NOT NULL,             -- { about, link, guideLink, things[], attribution }
  fetched_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
