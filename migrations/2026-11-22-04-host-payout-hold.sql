-- Holding a host's payouts after a finding against them.
--
-- Owner, 22 Nov 2026: "if the payout was blocked and found nothing wrong,
-- then yes money should be moved to host. If there was something, then we
-- will take the decision to hold that next payout or all payout" and
-- "along with current payout as well".
--
-- Nothing-found-wrong already works: clearing a report lifts the hold on
-- that booking and it pays on the next run. What did not exist was the
-- other half — a deliberate decision, after a finding, to stop paying a
-- host. This is that decision, recorded on the host.
--
-- scope:
--   'next' — the payout being held now and the one after it, then payouts
--            resume on their own. remaining counts them down.
--   'all'  — every payout of that host, on every listing, until an admin
--            lifts it (owner's choice, 22 Nov 2026). remaining is null.
--
-- Holding too much money is recoverable by lifting it; paying out too
-- early is not. So the columns default to no hold, and a hold only ever
-- exists because somebody set one and said why.

ALTER TABLE hosts ADD COLUMN IF NOT EXISTS payouts_held_at timestamptz;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS payouts_held_scope text;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS payouts_held_reason text;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS payouts_held_by text;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS payouts_held_remaining integer;

-- Only the two scopes above, so a typo can never become a third kind of
-- hold that nothing knows how to lift.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'hosts_payouts_held_scope_chk') THEN
    ALTER TABLE hosts ADD CONSTRAINT hosts_payouts_held_scope_chk
      CHECK (payouts_held_scope IS NULL OR payouts_held_scope IN ('next', 'all'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS hosts_payouts_held_idx ON hosts (id) WHERE payouts_held_at IS NOT NULL;
