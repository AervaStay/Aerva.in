-- 2026-11-24-02 — refunds made by hand in the Razorpay Dashboard, on record.
--
-- Owner, 24 Nov 2026: "if manually refund issues, collect that transaction
-- id and no further issue can be allowed to refund. this will avoid double
-- refund" and "Aerva should check with Razorpay and collect refund
-- information".
--
-- One row per refund Aerva did not make itself, found by asking Razorpay
-- (before any refund, and every 15 minutes for payments still owed back)
-- or recorded from a support request. A payment with a row here is never
-- refunded again by Aerva. Code: api/_refund-guard.js.

CREATE TABLE IF NOT EXISTS manual_refunds (
  id                  SERIAL PRIMARY KEY,
  razorpay_payment_id TEXT NOT NULL,
  razorpay_refund_id  TEXT NOT NULL UNIQUE,
  amount_paise        BIGINT NOT NULL DEFAULT 0 CHECK (amount_paise >= 0),
  status              TEXT,                       -- Razorpay's: processed, pending
  refunded_at         TIMESTAMPTZ,                -- when Razorpay says it was made
  source              TEXT,                       -- group_claim, verification_hold, refund, …
  source_id           INTEGER,
  recorded_by         TEXT,
  action_id           INTEGER,
  -- A refund made by hand on a booking that is still booked (the stay was
  -- given its money back but not cancelled): super admins and reviewers are
  -- told at once (owner, 24 Nov 2026: "FLAG THEM IMMEDIATELY TO SUPER ADMIN
  -- AND REVIEWER"), and it stays on Admin → Transactions until cleared.
  flagged_at          TIMESTAMPTZ,
  flag_order_ids      INTEGER[],
  cleared_at          TIMESTAMPTZ,
  cleared_by          TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE manual_refunds ADD COLUMN IF NOT EXISTS flagged_at TIMESTAMPTZ;
ALTER TABLE manual_refunds ADD COLUMN IF NOT EXISTS flag_order_ids INTEGER[];
ALTER TABLE manual_refunds ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMPTZ;
ALTER TABLE manual_refunds ADD COLUMN IF NOT EXISTS cleared_by TEXT;
CREATE INDEX IF NOT EXISTS manual_refunds_payment_idx ON manual_refunds (razorpay_payment_id);

-- When each paid booking's payment was last checked with Razorpay for a
-- refund made by hand (refund_sync takes them in turn, oldest check first).
CREATE TABLE IF NOT EXISTS refund_checks (
  razorpay_payment_id TEXT PRIMARY KEY,
  checked_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
