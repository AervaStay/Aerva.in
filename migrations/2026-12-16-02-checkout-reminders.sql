-- One reminder for a booking that was started and not paid (owner, 16 Dec 2026).
-- Run once in Neon (SQL editor). Safe to run again.
ALTER TABLE checkout_carts ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ;
ALTER TABLE checkout_carts ADD COLUMN IF NOT EXISTS reminded_note JSONB;
CREATE INDEX IF NOT EXISTS idx_checkout_carts_remind ON checkout_carts (created_at) WHERE reminded_at IS NULL AND guest_id IS NOT NULL;
