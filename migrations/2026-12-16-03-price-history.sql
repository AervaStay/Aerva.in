-- Price history for the "prior price" rule (Consumer Protection (E-Commerce)
-- (Amendment) Rules 2026, Rule 4(13), in force 1 January 2027): a reduced
-- price is compared with the lowest price of the last 30 days. Every change
-- of a home's nightly price is kept here by a trigger, whatever changes it.
-- Run once in Neon (SQL editor). Safe to run again.
CREATE TABLE IF NOT EXISTS listing_price_history (
  id          BIGSERIAL PRIMARY KEY,
  listing_id  INTEGER NOT NULL,
  nightly_rate NUMERIC NOT NULL,
  changed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_listing_price_history ON listing_price_history (listing_id, changed_at);

CREATE OR REPLACE FUNCTION aerva_keep_price_history() RETURNS trigger AS $$
BEGIN
  IF NEW.nightly_rate IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.nightly_rate IS DISTINCT FROM OLD.nightly_rate) THEN
    INSERT INTO listing_price_history (listing_id, nightly_rate) VALUES (NEW.id, NEW.nightly_rate);
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_listing_price_history ON listings;
CREATE TRIGGER trg_listing_price_history AFTER INSERT OR UPDATE OF nightly_rate ON listings
  FOR EACH ROW EXECUTE FUNCTION aerva_keep_price_history();

-- Today's prices, so the history starts complete.
INSERT INTO listing_price_history (listing_id, nightly_rate)
  SELECT id, nightly_rate FROM listings l WHERE nightly_rate IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM listing_price_history h WHERE h.listing_id = l.id);
