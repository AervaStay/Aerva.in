-- A host's one public reply to a guest's review (owner, 16 Dec 2026).
-- Run once in Neon (SQL editor). Safe to run again.
ALTER TABLE listing_reviews ADD COLUMN IF NOT EXISTS host_reply TEXT CHECK (host_reply IS NULL OR char_length(host_reply) <= 1000);
ALTER TABLE listing_reviews ADD COLUMN IF NOT EXISTS host_reply_at TIMESTAMPTZ;
