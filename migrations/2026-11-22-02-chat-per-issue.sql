-- One support chat per issue (owner, 22 Nov 2026: "do separate chat for
-- separate issues").
--
-- support_chat_messages has always had a ticket_id, but only the single
-- "handed over" marker row ever carried one. Everything else sat with
-- ticket_id NULL in one endless stream per person, which is why Messages
-- showed one "Aerva Support" entry holding every issue they had ever
-- raised.
--
-- From now on handoff() stamps the messages as it creates the request.
-- This backfills the history the same way: each run of messages belongs to
-- the FIRST request raised after it, because that is the request those
-- messages turned into.
--
-- Anything after the last request stays NULL on purpose — that is the
-- draft conversation, not yet an issue, and it is where the next handoff
-- will look.

-- An index for the per-chat read. Without it, opening one conversation
-- scans every message the person has ever sent.
CREATE INDEX IF NOT EXISTS support_chat_messages_chat_idx
  ON support_chat_messages (guest_id, ticket_id, created_at);

-- The marker rows (role = 'system' with a ticket) are the dividers: each
-- one closes the run of messages before it. For every un-stamped row, find
-- the earliest marker that comes after it for the same guest, and claim it
-- for that ticket.
UPDATE support_chat_messages m
   SET ticket_id = claim.ticket_id
  FROM (
    SELECT u.id AS msg_id,
           (SELECT s.ticket_id
              FROM support_chat_messages s
             WHERE s.guest_id = u.guest_id
               AND s.ticket_id IS NOT NULL
               AND s.role = 'system'
               AND (s.created_at, s.id) > (u.created_at, u.id)
             ORDER BY s.created_at, s.id
             LIMIT 1) AS ticket_id
      FROM support_chat_messages u
     WHERE u.ticket_id IS NULL
  ) AS claim
 WHERE m.id = claim.msg_id
   AND claim.ticket_id IS NOT NULL;

-- The transcript blob is no longer written (api/_support.js), and the old
-- ones are now duplicates of messages that carry their own sender. They
-- are left in place rather than deleted: they are somebody's words, the
-- Timeline already filters them out by via = 'chat-transcript', and
-- deleting history to tidy a display is not a trade worth making.
