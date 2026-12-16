-- Seller details shown on each home (Consumer Protection (E-Commerce)
-- (Amendment) Rules 2026, Rule 5(3)(a), in force 1 January 2027).
-- Optional: an individual host leaves both empty and is shown as an individual.
-- Run once in Neon (SQL editor). Safe to run again.
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS business_name TEXT;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS gstin TEXT CHECK (gstin IS NULL OR gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$');
