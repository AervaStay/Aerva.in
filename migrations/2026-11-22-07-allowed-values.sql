-- Values the code writes that the database refused (found 22 Nov 2026 by
-- running every money and support test against the UAT database's real
-- structure). Each list below is the old list plus what was missing; no
-- existing value is removed, so nothing already stored can break.
--
-- support_actions.kind — seven of the fourteen actions on a support request
--   could never be sent: release_payout, unblock_listing,
--   unblock_guest_listing, ask_host, escalate_admin ("Send this to a super
--   admin"), hold_host_payouts, free_host_payouts. The person saw "Could not
--   do this right now." Code: api/_support-actions.js KINDS.
-- cancellation_requests.status 'withdrawn' — an instant free cancellation
--   that could not be completed is withdrawn; refused, the request stayed
--   pending. Code: api/_cancellations.js.
-- host_penalties.status 'cancelled' — a deduction withdrawn when a booking
--   changed again; refused, the payout adjustment stopped with an error.
--   Code: api/_payouts.js.
-- payouts.status 'cancelled' — a payout not yet sent, cancelled with its
--   booking; refused, it stayed 'due'. Code: api/host-listings.js, _payouts.js.

ALTER TABLE support_actions DROP CONSTRAINT IF EXISTS support_actions_kind_check;
ALTER TABLE support_actions ADD CONSTRAINT support_actions_kind_check
  CHECK (kind IN ('cancel_refund', 'partial_refund', 'deposit_refund', 'release_payout', 'unblock_listing',
                  'unblock_guest_listing', 'ask_host', 'escalate_admin', 'hold_host_payouts', 'free_host_payouts',
                  'report_guest', 'report_host', 'block_guest_listing', 'decline'));

ALTER TABLE cancellation_requests DROP CONSTRAINT IF EXISTS cancellation_requests_status_check;
ALTER TABLE cancellation_requests ADD CONSTRAINT cancellation_requests_status_check
  CHECK (status IN ('pending', 'accepted', 'declined', 'withdrawn'));

ALTER TABLE host_penalties DROP CONSTRAINT IF EXISTS host_penalties_status_check;
ALTER TABLE host_penalties ADD CONSTRAINT host_penalties_status_check
  CHECK (status IN ('owed', 'recovered', 'paid', 'written_off', 'cancelled'));

ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_status_check;
ALTER TABLE payouts ADD CONSTRAINT payouts_status_check
  CHECK (status IN ('due', 'processing', 'sent', 'failed', 'cancelled'));
