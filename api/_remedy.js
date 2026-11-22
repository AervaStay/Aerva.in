// WHY A REQUEST IS STUCK, AND HOW TO CLEAR IT
//
// Owner, 22 Nov 2026: "Take a understanding that person sitting should be
// able to fix these issues in a min just by reading it" and then "Fix it in
// a min, How to fix it should also be there".
//
// Knowing WHY a payout is held is half a minute's work. The other half is
// knowing what to do about it without opening three other screens to find
// out. So this module answers both, in one shape, for the request page to
// draw at the top:
//
//   { why, steps: [{ text, action, state }], cannotTell }
//
// THE RULE THAT KEEPS IT HONEST: every step comes from a fixed remedy for a
// cause that is actually recorded against the booking. Nothing here is
// written freehand, inferred from a hunch, or generated. A hold has a
// cause; a cause has a known way out; that pairing is the whole of this
// file. Where a request does not match any of them, it says so — plainly,
// and names where to look — rather than inventing a step. A wrong
// instruction is worse than no instruction: it sends somebody to do the
// wrong thing with confidence (owner, 22 Nov 2026, agreeing to exactly
// this).
//
// `state` says what the reader should do with a step:
//   'do'   — somebody has to act; the page draws its button
//   'auto' — it clears itself once the step above is done; nothing to press
//   'done' — already handled, and listed only so nobody goes looking for it

const MONEY_KINDS = ['cancel_refund', 'partial_refund', 'deposit_refund'];
const inr = (n) => '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN');

const step = (text, action = null, state = 'do') => ({ text, action, state });

// The one thing holding this up, and the way out of it. Ordered: the first
// cause that matches is the one reported, because a request stuck on two
// things is still only actionable on the first.
async function remedyFor(sql, t, { actions = [], host = null } = {}) {
  const out = { why: null, steps: [], cannotTell: false };
  if (!t) return out;
  const live = (Array.isArray(actions) ? actions : []).filter(a => !['withdrawn', 'rejected'].includes(a.status));

  try {
    // ---- 1. A money action already proposed and waiting on somebody ----
    // This outranks everything about the booking: the work has been done
    // and is sitting in a queue, so the way out is a decision, not a fix.
    const awaitingAdmin = live.find(a => a.status === 'awaiting_admin');
    if (awaitingAdmin) {
      out.why = `${awaitingAdmin.what || 'An action'} is approved and waiting for a super admin. Nothing has been paid yet.`;
      out.steps = [step('A super admin signs this off. Until they do, no money moves.', 'super_admin')];
      return out;
    }
    const pending = live.find(a => a.status === 'pending');
    if (pending) {
      out.why = `${pending.what || 'An action'} has been proposed and is waiting for a reviewer.`;
      out.steps = [
        step('A reviewer approves or sends it back.', 'review_action'),
        ...(MONEY_KINDS.includes(pending.kind) ? [step('If it moves money, a super admin signs it off after that.', null, 'auto')] : [])
      ];
      return out;
    }
    const returned = live.find(a => a.status === 'returned');
    if (returned) {
      out.why = 'A reviewer sent the proposed action back to the representative.';
      out.steps = [step('Read what the reviewer wrote, then propose it again or propose something else.', 'propose')];
      return out;
    }

    // ---- 2. A refund that Razorpay refused ----
    if (Number(t.refundFailures) > 0 && Number(t.refundFailed) > 0) {
      out.why = `A refund of ${inr(t.refundFailed)} did not go through. No money left Aerva.`;
      out.steps = [
        step('Open Admin → Payouts → Refunds and read Razorpay’s reason on that row. "Insufficient balance" clears by adding funds in the Razorpay dashboard; a refusal like "already refunded" never will.', 'open_refunds'),
        step('Retry it there once the reason is cleared. A retry checks Razorpay first, so a refund that did go through is never paid twice.', 'retry_refund')
      ];
      return out;
    }

    // ---- 3. The booking itself ----
    if (t.order_id) {
      // The listing is blocked under the check-in promise. This holds the
      // payout on EVERY booking at that listing, not just this one, which
      // is why it is said before the payout itself.
      if (t.listing_status === 'blocked' || t.listingBlocked) {
        out.why = `${t.property_name || 'The listing'} is blocked, so every payout at it is held. Only Aerva can unblock it — the host cannot.`;
        out.steps = [
          step(`Satisfied the place is real? Unblock ${t.property_name || 'the listing'} from Approvals → Check-in promise → "Listings blocked by Aerva".`, 'unblock_listing'),
          step('Payouts at this listing then release on the next run. Nothing to press.', 'release_payout', 'auto'),
          step('The reported booking itself stays unpaid — a confirmed report means the host is not paid for it, and anything already paid out is on their balance owed to Aerva.', null, 'done')
        ];
        return out;
      }

      // Everything else holding this booking's payout, read from the same
      // place the payout itself reads it, so the two can never disagree.
      let hold = null;
      try { hold = await require('./_checkin-promise').holdFor(sql, t.order_id); } catch (err) { hold = null; }
      if (hold) {
        out.why = `The payout on this booking is held: ${String(hold).replace(/\.$/, '')}.`;
        if (/report/i.test(String(hold))) {
          out.steps = [
            step('Decide the report in Approvals → Check-in promise. Confirmed: the guest is moved or refunded and the host is not paid. Not upheld: the booking stands and any hidden listing goes back live.', 'decide_report'),
            step('The payout follows that decision by itself.', null, 'auto')
          ];
        } else if (/first stay/i.test(String(hold))) {
          out.steps = [step('Nothing to do. A listing’s first payout is sent after that guest checks out; later bookings are paid as usual.', null, 'auto')];
        } else {
          out.steps = [step('Clear the reason above, and the payout goes out on the next run.', 'release_payout')];
        }
        return out;
      }
    }

    // ---- 4. Waiting on the host ----
    if (host && host.hasBooking && host.answered && host.needed && !host.reply && !host.noAnswer) {
      out.why = 'The host was asked for their side and has not replied.';
      out.steps = [
        step('Wait for them, or decide it without them once the window closes.', null, 'auto'),
        step('Chase them in the booking conversation if it is urgent.', 'ask_host')
      ];
      return out;
    }
    if (host && host.hasBooking && !host.answered) {
      out.why = 'Nobody has decided whether the host needs to be asked about this.';
      out.steps = [step('Ask the host for their side, or mark that no host is needed — either one moves this on.', 'ask_host')];
      return out;
    }

    // ---- 5. Waiting on the person who raised it ----
    if (t.status === 'waiting_on_you') {
      out.why = 'Aerva has asked the person a question and is waiting on their answer.';
      out.steps = [
        step('Nothing to do but wait. If they do not reply, this closes itself and they are emailed first.', null, 'auto'),
        step('If the question can be answered from the booking instead, answer it yourself and carry on.', 'reply')
      ];
      return out;
    }

    // ---- 6. Nobody has touched it ----
    if (['open', 'in_progress'].includes(t.status) && !live.length) {
      out.why = 'Nothing has been proposed on this request yet.';
      out.steps = [
        step('Read what they said, check the booking above, then propose what should be done.', 'propose'),
        step('If it is not about a booking, or you need more, ask them in the chat.', 'reply')
      ];
      return out;
    }

    // ---- Closed ----
    if (['resolved', 'closed'].includes(t.status)) {
      out.why = null;
      out.steps = [step('Nothing is outstanding on this request.', null, 'done')];
      return out;
    }
  } catch (err) {
    // A page that fails to load is worse than one without this band.
    console.error('remedy failed:', err && err.message);
  }

  // ---- No recorded cause matches ----
  // Said plainly, with where to look. Never a guessed step.
  out.cannotTell = true;
  out.why = null;
  out.steps = [step('I cannot work this one out from what is recorded. Read what they said above, open the booking in Lookup, and check Approvals for anything waiting on it.', 'open_lookup')];
  return out;
}

module.exports = { remedyFor };
