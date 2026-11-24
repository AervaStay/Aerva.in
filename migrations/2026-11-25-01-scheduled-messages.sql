-- Messages a host writes now and Aerva sends later (owner, 25 Nov 2026:
-- "Provide option to host to send schedule message"). Sent by the
-- 5-minute job (_template-scheduling.js sendScheduledHostMessages), through
-- the same contact check as a typed message. Safe to run more than once.
CREATE TABLE IF NOT EXISTS scheduled_messages (
  id              SERIAL PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  created_by      INTEGER,                         -- the account that scheduled it (host or co-host)
  body            TEXT NOT NULL,
  photo_urls      JSONB,
  send_at         TIMESTAMPTZ NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'sending', 'sent', 'cancelled', 'failed')),
  fail_reason     TEXT,
  message_id      INTEGER,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  picked_at       TIMESTAMPTZ,
  sent_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS scheduled_messages_due ON scheduled_messages (status, send_at);
CREATE INDEX IF NOT EXISTS scheduled_messages_conv ON scheduled_messages (conversation_id, status);

-- Automatic messages for a booking made late (owner, 25 Nov 2026: "if the
-- booking is made late, provide option to send message as soon as booking
-- confirmed"): a "before check-in" or "check-in day" message whose time had
-- already passed when the booking was made goes out straight away, until
-- check-out. On unless the host turns it off for that message.
ALTER TABLE message_templates ADD COLUMN IF NOT EXISTS send_if_late BOOLEAN NOT NULL DEFAULT true;

-- Arya follows up on a host's changes (owner, 25 Nov 2026: "add the
-- analysis after 1 month and start giving inputs"). _arya-review.js keeps
-- each live listing's last-seen state, notes what a host changed (price,
-- offers, photos, details), and after the review window compares bookings
-- made in the same length of time before and after the change.
CREATE TABLE IF NOT EXISTS arya_watch (
  listing_id  INTEGER PRIMARY KEY,
  state       JSONB NOT NULL,
  seen_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS arya_changes (
  id             SERIAL PRIMARY KEY,
  listing_id     INTEGER NOT NULL,
  host_id        INTEGER,
  kinds          TEXT[] NOT NULL,
  summary        TEXT NOT NULL,
  before_state   JSONB,
  after_state    JSONB,
  changed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  window_minutes INTEGER NOT NULL,
  review_due_at  TIMESTAMPTZ NOT NULL,
  reviewed_at    TIMESTAMPTZ,
  result         JSONB
);
CREATE INDEX IF NOT EXISTS arya_changes_due ON arya_changes (reviewed_at, review_due_at);
CREATE INDEX IF NOT EXISTS arya_changes_listing ON arya_changes (listing_id, changed_at DESC);

-- What guests do on the site, for Admin → Guest behaviour (owner, 25 Nov
-- 2026: "what guests like … their behaviour of selection … what price
-- range … how many times user has to click to get into the final
-- booking, what they search on each listing"). First-party only: a random
-- id per browser tab session, the account id when signed in, the listing
-- and city, and small facts about the step (dates, party, price). No IP,
-- no device fingerprint. Rows older than 400 days are deleted by the job.
CREATE TABLE IF NOT EXISTS site_events (
  id         BIGSERIAL PRIMARY KEY,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  sid        TEXT NOT NULL,
  guest_id   INTEGER,
  kind       TEXT NOT NULL,
  listing_id INTEGER,
  city       TEXT,
  data       JSONB
);
CREATE INDEX IF NOT EXISTS site_events_kind_at ON site_events (kind, at);
CREATE INDEX IF NOT EXISTS site_events_sid ON site_events (sid, at);
CREATE INDEX IF NOT EXISTS site_events_listing ON site_events (listing_id, kind) WHERE listing_id IS NOT NULL;

-- Deliveries and home services at a home (owner, 25 Nov 2026: "whether
-- blinkit, zepto, urban clap are available on that booking? Host can add
-- these … and whether it will be preapproved and can be delivered at door
-- step or some timings are required"). Set by the host in Manage listing:
-- { apps: ['blinkit', 'zepto', …], doorstep: 'door'|'gate'|'ask', hours, note }.
ALTER TABLE listings ADD COLUMN IF NOT EXISTS delivery_info JSONB;
