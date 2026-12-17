-- GST tax invoices for guests (owner, 17 Dec 2026: "Yes invoice should be
-- shown"). One invoice per paid booking (each stay or experience is its own
-- row in orders, so its own invoice), numbered in one series per financial
-- year: AS/26-27/00001. The invoice is a saved copy: later changes to the
-- listing or the booking never rewrite an invoice already issued.
-- Read and written by api/_tax-invoice.js.

CREATE TABLE IF NOT EXISTS tax_invoices (
  id               BIGSERIAL PRIMARY KEY,
  order_id         INTEGER NOT NULL UNIQUE,
  invoice_no       TEXT NOT NULL UNIQUE,
  fy               TEXT NOT NULL,            -- '26-27'
  seq              INTEGER NOT NULL,
  invoice_date     DATE NOT NULL,
  guest_id         INTEGER,
  data             JSONB NOT NULL,           -- the invoice as issued
  billing_name     TEXT,                     -- a business the guest bills to (optional)
  billing_gstin    TEXT,
  billing_address  TEXT,
  billing_set_at   TIMESTAMPTZ,
  -- Who supplies the stay (owner, 18 Dec 2026, "same as MMT"): 'aerva'
  -- (AERVA STUDIO LLP under s.9(5)) or 'host' (a GST-registered host; Aerva
  -- issues the invoice on the host's behalf, in the host's own series).
  supplier         TEXT NOT NULL DEFAULT 'aerva',
  series           TEXT NOT NULL DEFAULT 'AS',
  supplier_gstin   TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (series, fy, seq)
);
CREATE INDEX IF NOT EXISTS tax_invoices_guest_idx ON tax_invoices (guest_id);
CREATE INDEX IF NOT EXISTS tax_invoices_date_idx ON tax_invoices (invoice_date);
