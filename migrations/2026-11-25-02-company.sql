-- 2026-11-25-02-company.sql — Company portal: people (Admin → Company portal → People).
-- Safe to run more than once.

-- People at Aerva (owner, 25 Nov 2026: "Create HR tab … generate Emp ID and
-- assets they require, permissions"). Admin → Company → People. Employee
-- ids are AER-0001, AER-0002… from the row id, never reused.
CREATE TABLE IF NOT EXISTS hr_employees (
  id               SERIAL PRIMARY KEY,
  emp_id           TEXT UNIQUE,
  name             TEXT NOT NULL,
  email            TEXT,
  phone            TEXT,
  title            TEXT,
  department       TEXT,
  manager_id       INTEGER,
  employment_type  TEXT NOT NULL DEFAULT 'full_time',
  join_date        DATE,
  leave_date       DATE,
  monthly_ctc      NUMERIC(12,2),
  location         TEXT,
  status           TEXT NOT NULL DEFAULT 'active',
  assets           JSONB NOT NULL DEFAULT '[]'::jsonb,
  access           JSONB NOT NULL DEFAULT '{}'::jsonb,
  notes            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
