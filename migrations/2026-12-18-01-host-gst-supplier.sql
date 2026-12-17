-- GST-registered hosts supply their own stays (owner, 18 Dec 2026: "keep
-- same as MMT. If host has GST, he becomes supplier else aerva"; Airbnb India
-- works the same way). Read and written by api/_host-gst.js.
--
-- A host adds a GSTIN for each state they have homes in. Bookings paid after
-- it is added (never earlier ones) are then the host's supply: the GST goes
-- to the host in the payout, Aerva deducts TCS (0.5%) and issues the guest's
-- invoice in the host's name. Homes in a state with no GSTIN stay with Aerva.

CREATE TABLE IF NOT EXISTS host_gst_registrations (
  id           BIGSERIAL PRIMARY KEY,
  host_id      INTEGER NOT NULL,
  gstin        TEXT NOT NULL,
  legal_name   TEXT NOT NULL,
  address      TEXT NOT NULL,
  state_code   TEXT NOT NULL,
  added_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at   TIMESTAMPTZ
);
-- One GSTIN in use per state per host, and a GSTIN in use by one host only.
CREATE UNIQUE INDEX IF NOT EXISTS host_gst_one_per_state ON host_gst_registrations (host_id, state_code) WHERE removed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS host_gst_gstin_once ON host_gst_registrations (gstin) WHERE removed_at IS NULL;

-- Each booking keeps who supplied it, as at payment.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS gst_supplier TEXT;          -- 'aerva' | 'host' (empty = aerva)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS supplier_gstin TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS supplier_legal_name TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS supplier_address TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS gst_to_host NUMERIC(12,2) NOT NULL DEFAULT 0;   -- GST collected for the host (stay + free cancellation)

-- In each payout: the GST passed to the host and the TCS kept back.
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS gst_passed NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS tcs NUMERIC(12,2) NOT NULL DEFAULT 0;

-- Tax invoices: a series per supplier (in case 2026-12-17-03 ran before these columns were in it).
ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS supplier TEXT NOT NULL DEFAULT 'aerva';
ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS series TEXT NOT NULL DEFAULT 'AS';
ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS supplier_gstin TEXT;
ALTER TABLE tax_invoices DROP CONSTRAINT IF EXISTS tax_invoices_fy_seq_key;
CREATE UNIQUE INDEX IF NOT EXISTS tax_invoices_series_fy_seq ON tax_invoices (series, fy, seq);
