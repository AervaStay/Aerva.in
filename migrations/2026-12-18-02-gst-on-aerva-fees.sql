-- GST on Aerva's own fees (owner, 18 Dec 2026: "lets go with 1300 model").
-- Read and written by api/_rates.js, _confirm-booking.js, _payouts.js,
-- _accounts-report.js and _fee-invoices.js. Run after 2026-12-18-01.
--
--   Guest service fee: 5%, with 18% GST added on top (paid by the guest).
--   orders.guest_service_fee stays what the guest paid for the fee, GST
--   included; fee_gst_rate (18) says how much of it is GST.
--   Host commission: 8%, with 18% GST on it deducted from the host's payout
--   (as MakeMyTrip does). commission_amount stays the commission itself;
--   commission_gst_rate (18) gives the GST, kept on each payout.
--   Bookings made before 18 Dec 2026 keep 0 (no GST on the fees).

ALTER TABLE orders ADD COLUMN IF NOT EXISTS fee_gst_rate NUMERIC(5,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS commission_gst_rate NUMERIC(5,2) NOT NULL DEFAULT 0;
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS commission_gst NUMERIC(12,2) NOT NULL DEFAULT 0;

-- A booking whose stay is supplied by a GST-registered host has two
-- invoices: the host's, for the stay, and Aerva's own, for its service fee.
ALTER TABLE tax_invoices DROP CONSTRAINT IF EXISTS tax_invoices_order_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS tax_invoices_order_supplier ON tax_invoices (order_id, supplier);

-- Aerva's monthly tax invoice to each host for its commission and the GST
-- on it (series AC/26-27/00001): one per host, per GSTIN (or per state for
-- a host without one), for the payouts sent in that month.
CREATE TABLE IF NOT EXISTS commission_invoices (
  id               BIGSERIAL PRIMARY KEY,
  host_id          INTEGER NOT NULL,
  month            TEXT NOT NULL,              -- 'YYYY-MM' (payouts sent in it)
  recipient_key    TEXT NOT NULL,              -- the host's GSTIN, or 'state:27'
  invoice_no       TEXT NOT NULL UNIQUE,
  fy               TEXT NOT NULL,
  seq              INTEGER NOT NULL,
  invoice_date     DATE NOT NULL,
  data             JSONB NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (host_id, month, recipient_key),
  UNIQUE (fy, seq)
);
CREATE INDEX IF NOT EXISTS commission_invoices_month_idx ON commission_invoices (month);
