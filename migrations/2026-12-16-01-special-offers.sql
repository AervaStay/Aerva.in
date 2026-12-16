-- Special offers sent by a host in Messages (owner, 16 Dec 2026).
-- Up to 20% off the stay price, for fixed dates and guests, open for 24 hours.
-- Run once in Neon (SQL editor). Safe to run again.

CREATE TABLE IF NOT EXISTS special_offers (
  id              SERIAL PRIMARY KEY,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  listing_id      INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  host_id         INTEGER NOT NULL,
  guest_id        INTEGER NOT NULL,
  arrival         DATE NOT NULL,
  departure       DATE NOT NULL,
  adults          INTEGER NOT NULL DEFAULT 1,
  children        INTEGER NOT NULL DEFAULT 0,
  infants         INTEGER NOT NULL DEFAULT 0,
  percent         INTEGER NOT NULL CHECK (percent BETWEEN 1 AND 20),
  usual_price     NUMERIC NOT NULL DEFAULT 0,
  offer_price     NUMERIC NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'used', 'withdrawn', 'expired', 'replaced')),
  expires_at      TIMESTAMPTZ NOT NULL,
  used_order_id   INTEGER,
  used_at         TIMESTAMPTZ,
  CHECK (departure > arrival)
);
CREATE INDEX IF NOT EXISTS idx_special_offers_conversation ON special_offers (conversation_id);
CREATE INDEX IF NOT EXISTS idx_special_offers_guest_open ON special_offers (guest_id) WHERE status = 'open';

ALTER TABLE messages ADD COLUMN IF NOT EXISTS offer_id INTEGER;
ALTER TABLE orders   ADD COLUMN IF NOT EXISTS special_offer_id INTEGER;
