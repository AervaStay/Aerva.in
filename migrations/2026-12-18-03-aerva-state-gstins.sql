-- Aerva's GST registration in each state (owner, 18 Dec 2026: "yes and build
-- it" — as Airbnb does, one GSTIN per state). Read and written by
-- api/_aerva-gstins.js. Run after 2026-12-18-02.
--
-- A stay supplied by a host NOT registered for GST is Aerva's supply under
-- section 9(5) in the home's state: its GST is paid there (CGST + SGST)
-- through Aerva's GSTIN for that state. Until Aerva has one, such homes in
-- that state cannot be booked (a host there who adds their own GSTIN can).
-- Aerva's own service fee and commission stay on the Maharashtra GSTIN.

CREATE TABLE IF NOT EXISTS aerva_gstins (
  id          BIGSERIAL PRIMARY KEY,
  state_code  TEXT NOT NULL,
  gstin       TEXT NOT NULL,
  address     TEXT NOT NULL,              -- place of business declared for that state
  added_by    TEXT,
  added_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at  TIMESTAMPTZ,
  removed_by  TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS aerva_gstins_one_per_state ON aerva_gstins (state_code) WHERE removed_at IS NULL;
