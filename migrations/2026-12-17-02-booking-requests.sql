-- Instant book on/off, and booking requests (owner, 17 Dec 2026).
-- Instant book stays ON for every home that exists today, so nothing
-- changes until a host turns it off in Manage listing.
ALTER TABLE listings ADD COLUMN IF NOT EXISTS instant_book BOOLEAN NOT NULL DEFAULT true;

-- A guest's request for a home with instant book off. The payment is held
-- (authorized, not captured) and the dates are held; the host has 24 hours.
CREATE TABLE IF NOT EXISTS booking_requests (
  id                  SERIAL PRIMARY KEY,
  razorpay_order_id   TEXT NOT NULL UNIQUE,
  razorpay_payment_id TEXT NOT NULL,
  guest_id            INTEGER REFERENCES guests(id) ON DELETE SET NULL,
  listing_id          INTEGER NOT NULL REFERENCES listings(id),
  host_id             INTEGER NOT NULL,
  suite_name          TEXT,
  arrival             DATE NOT NULL,
  departure           DATE NOT NULL,
  guests              INTEGER NOT NULL DEFAULT 1,
  guest_first_name    TEXT,
  amount              NUMERIC(12,2),
  currency            TEXT NOT NULL DEFAULT 'INR',
  host_payout         NUMERIC(12,2),
  status              TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'accepting', 'accepted', 'declined', 'expired', 'withdrawn', 'failed')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at          TIMESTAMPTZ NOT NULL,
  decided_at          TIMESTAMPTZ,
  decided_by          TEXT,
  decline_note        TEXT,            -- for Aerva only; never shown to the guest
  booking_order_id    INTEGER,
  reminded_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS booking_requests_host_pending ON booking_requests (host_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS booking_requests_guest ON booking_requests (guest_id, created_at DESC);
CREATE INDEX IF NOT EXISTS booking_requests_due ON booking_requests (expires_at) WHERE status = 'pending';

-- Two live holds can never overlap (the rule _booking-rules.js relies on,
-- "booking_holds_no_overlap"). A waiting booking request keeps its hold
-- live, so this is what stops a second guest taking the same dates while
-- the host decides. Made only if the database does not have it yet.
CREATE EXTENSION IF NOT EXISTS btree_gist;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'booking_holds_no_overlap') THEN
    ALTER TABLE booking_holds ADD CONSTRAINT booking_holds_no_overlap
      EXCLUDE USING gist (listing_id WITH =, (COALESCE(room_id, 0)) WITH =, daterange(arrival, departure) WITH &&)
      WHERE (released = false);
  END IF;
END $$;
