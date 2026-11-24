-- 2026-11-24-01 — "Refund a payment that did not count" (support action refund_payment).
--
-- Owner, 24 Nov 2026: "CR wants to propose a refund. There is no action that
-- reflects it." Every refund action hangs on a booking; a payment Aerva took
-- that never became part of one (a group payment that did not count, a
-- payment held for an ID check) could not be given back from a request.
-- The new kind is allowed here. Code: api/_support-actions.js.

ALTER TABLE support_actions DROP CONSTRAINT IF EXISTS support_actions_kind_check;
ALTER TABLE support_actions ADD CONSTRAINT support_actions_kind_check
  CHECK (kind IN ('cancel_refund', 'partial_refund', 'deposit_refund', 'release_payout', 'unblock_listing',
                  'unblock_guest_listing', 'ask_host', 'escalate_admin', 'hold_host_payouts', 'free_host_payouts',
                  'report_guest', 'report_host', 'block_guest_listing', 'decline', 'refund_payment'));
