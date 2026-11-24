-- 2026-11-24-03 — who sent a message, on bookings several guests share.
--
-- Owner, 24 Nov 2026: "Guest name should be shown who is sending the
-- message". A group booking's friends and a gift's recipient write on the
-- organiser's one conversation as the guest side, so every guest message
-- read "You · Guest" to all of them, with "tanish (group): " typed into the
-- text. Each guest message now records its sender: each person sees "You"
-- on their own messages and the sender's name on everyone else's, and the
-- host sees the name too. Code: api/guest-profile.js (whoSent).

ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_guest_id INTEGER;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_label TEXT;
