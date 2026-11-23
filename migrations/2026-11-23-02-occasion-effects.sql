-- Admin → Occasions: the effect shown in the home page photo band (owner,
-- 23 Nov 2026: "Think of it like whatsapp theme or insta theme ... effects
-- only where the wallpaper board is", then "give me options as well").
--
-- Same rule as the rest of this table: empty means "follow the code".
--   effect        which animation: newyear, tricolour, diwali, holi, eid,
--                 christmas, navratri, ganesh, harvest, charkha, lamps, none
--   strength      'subtle' or 'festive'
--   greeting      the words on the greeting chip, in place of the code's
--   greeting_off  true = no greeting chip at all
ALTER TABLE occasion_overrides ADD COLUMN IF NOT EXISTS effect text;
ALTER TABLE occasion_overrides ADD COLUMN IF NOT EXISTS strength text;
ALTER TABLE occasion_overrides ADD COLUMN IF NOT EXISTS greeting text;
ALTER TABLE occasion_overrides ADD COLUMN IF NOT EXISTS greeting_off boolean NOT NULL DEFAULT false;
