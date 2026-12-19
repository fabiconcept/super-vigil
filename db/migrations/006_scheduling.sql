-- 006_scheduling.sql — Phase 3: reminders, delivery tracking, workers
-- (FR-22..FR-27; T3.1–T3.5).

-- Per-user quiet hours: local hours 0–23, null = off. start > end means the
-- window crosses midnight (22 → 7). Reminders defer delivery until it ends.
ALTER TABLE users
  ADD COLUMN quiet_hours_start INT CHECK (quiet_hours_start BETWEEN 0 AND 23),
  ADD COLUMN quiet_hours_end   INT CHECK (quiet_hours_end   BETWEEN 0 AND 23),
  ADD COLUMN email_bounced_at  TIMESTAMPTZ;

-- FR-22/FR-23: plain-language reminders with timezone, snooze, re-nudges
-- and escalation to the owner.
CREATE TABLE reminders (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_id       UUID REFERENCES threads(id) ON DELETE SET NULL,
  text            TEXT NOT NULL,
  due_at          TIMESTAMPTZ NOT NULL,
  -- Display timezone captured at creation (the recipient's zone then).
  timezone        TEXT NOT NULL DEFAULT 'UTC',
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'snoozed', 'delivered',
                                    'acknowledged', 'cancelled', 'escalated')),
  snooze_until    TIMESTAMPTZ,
  nudge_count     INT NOT NULL DEFAULT 0,
  max_nudges      INT NOT NULL DEFAULT 2,
  delivered_at    TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  escalated_at    TIMESTAMPTZ,
  -- Who asked for it (may differ from the recipient in a later phase).
  created_by      UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX reminders_due_idx ON reminders(status, due_at);
CREATE INDEX reminders_user_idx ON reminders(user_id, status);

-- FR-27 delivery tracking: retry schedule + Resend provider reference so the
-- webhook can match bounces/opens back to the row.
ALTER TABLE deliveries
  ADD COLUMN provider_id   TEXT,
  ADD COLUMN next_retry_at TIMESTAMPTZ,
  ADD COLUMN email         TEXT;
CREATE INDEX deliveries_retry_idx ON deliveries(status, next_retry_at)
  WHERE status = 'failed';

-- FR-25 workers: schedule + instruction + allowed tools + budget + owner.
-- status mirrors the rules for additions (R1–R6): proposed → owner approval
-- → active (dry-run first), paused, or auto-disabled after repeated failures.
CREATE TABLE workers (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name          TEXT NOT NULL,
  template      TEXT NOT NULL CHECK (template IN ('reminder', 'report', 'watcher', 'cleanup')),
  instruction   TEXT NOT NULL,
  schedule_cron TEXT NOT NULL,
  timezone      TEXT NOT NULL DEFAULT 'UTC',
  allowed_tools TEXT[] NOT NULL DEFAULT '{}',
  budget_usd    NUMERIC(10, 4),
  owner_id      UUID REFERENCES users(id),
  risk          TEXT NOT NULL DEFAULT 'read' CHECK (risk IN ('read', 'write')),
  status        TEXT NOT NULL DEFAULT 'proposed'
                CHECK (status IN ('proposed', 'active', 'paused', 'disabled')),
  -- R4: new additions run dry-run until a clean trial widens them.
  dry_run       BOOLEAN NOT NULL DEFAULT TRUE,
  -- R6: auto-disable after repeated failures.
  failure_count INT NOT NULL DEFAULT 0,
  version       TEXT NOT NULL DEFAULT '1.0.0',
  schedule_id   UUID REFERENCES schedules(id) ON DELETE SET NULL,
  approval_id   UUID REFERENCES approvals(id),
  created_by    UUID REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
