-- 2026-12-07-02-layouts.sql — one home, booked as a smaller layout (owner,
-- 7 Dec 2026: "if I have 3 bhk and I want to list it as 1 bhk, 2bhk and
-- 3bhk"). listings.layouts holds the host's smaller layouts, each with its
-- own price a night and guest limit; the whole home keeps the listing's own
-- price and limit. One calendar: any booking closes the home.
-- orders.layout_key records which layout a booking was made for, so a
-- change of dates is priced for the same layout. Safe to run more than once.
ALTER TABLE listings ADD COLUMN IF NOT EXISTS layouts JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS layout_key TEXT;
