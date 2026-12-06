-- 2026-12-06-01-tour-seen.sql — Ollie's first-visit tour, remembered on the
-- account (owner, 6 Dec 2026: "if the user skips the tour - it shouldn't
-- appear again unless user promptly click and ask to show"). The browser
-- remembers it too; this makes it follow a signed-in person to every
-- device and private window. Safe to run more than once.
ALTER TABLE guests ADD COLUMN IF NOT EXISTS tour_seen_at TIMESTAMPTZ;
