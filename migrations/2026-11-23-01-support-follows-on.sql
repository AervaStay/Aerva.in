-- A new support request names the closed one it follows on from
-- (support rework spec §4, owner 21 Nov 2026): "Follows on from SR-…",
-- shown to the team. Empty for every request raised before this.
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS follows_on_id integer REFERENCES support_tickets(id) ON DELETE SET NULL;
