-- A host's name, as guests see it.
--
-- Owner, 22 Nov 2026: "Ask host if they want to use Alias and doesn't want
-- to display - Put a toggle switch that will switch from actual name to
-- Alias. By Default, it should be Alias".
--
-- So a host's legal name is not what a stranger browsing a listing sees
-- unless the host says it may be. use_alias is true by default, which means
-- an existing host's full surname stops being public the moment this runs,
-- without anyone having to go and set anything.
--
-- alias may stay empty: with nothing set, the display falls back to the
-- host's first name, which is a reasonable thing to be called and needs no
-- decision from them. The real name is never overwritten — it is still what
-- Aerva, payouts, PAN and bank checks use. This column only decides what is
-- shown.

ALTER TABLE hosts ADD COLUMN IF NOT EXISTS alias text;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS use_alias boolean NOT NULL DEFAULT true;
