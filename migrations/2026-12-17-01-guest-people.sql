-- People a guest books for (owner, 17 Dec 2026): saved only when the guest
-- ticks "Save … to my people for next time", or adds someone in Profile.
-- The guest can remove anyone at any time; removing deletes the row.
-- Used only to fill in "Who is staying?" on the guest's own bookings.
CREATE TABLE IF NOT EXISTS guest_people (
  id           SERIAL PRIMARY KEY,
  guest_id     INTEGER NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
  first_name   TEXT NOT NULL CHECK (length(first_name) BETWEEN 1 AND 60),
  last_name    TEXT NOT NULL DEFAULT '' CHECK (length(last_name) <= 60),
  email        TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  phone        TEXT CHECK (phone IS NULL OR length(phone) <= 20),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS guest_people_one_email ON guest_people (guest_id, lower(email));
CREATE INDEX IF NOT EXISTS guest_people_by_guest ON guest_people (guest_id);
