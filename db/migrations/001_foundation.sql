-- 001_foundation.sql — identity, settings, kill switch, audit log, usage/budget.
-- The AI service has its own database, separate from the main platform's.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- Identity: local mirror of main-platform users (verified via the platform's
-- bearer-token session endpoint). The AI never stores platform credentials.
-- ---------------------------------------------------------------------------
CREATE TABLE users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  platform_user_id TEXT UNIQUE,
  name            TEXT NOT NULL,
  email           TEXT,
  platform_role   TEXT NOT NULL DEFAULT 'operator' CHECK (platform_role IN ('admin', 'operator')),
  is_owner        BOOLEAN NOT NULL DEFAULT FALSE,
  -- Platform experience level. Direction is configurable in settings
  -- (level_direction: 1-is-highest | 5-is-highest) — the platform currently
  -- mixes both conventions (PRD T0.5). Null until synced.
  level           INT,
  timezone        TEXT NOT NULL DEFAULT 'UTC',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at    TIMESTAMPTZ
);

CREATE TABLE sessions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

-- ---------------------------------------------------------------------------
-- Settings: JSON documents keyed by name (models, budget, approvals, …).
-- Defaults live in code; the table overrides them.
-- ---------------------------------------------------------------------------
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID REFERENCES users(id)
);

-- ---------------------------------------------------------------------------
-- Kill switch (PRD §8, FR-33): one row, one toggle, AI cannot change it.
-- ---------------------------------------------------------------------------
CREATE TABLE kill_switch (
  id         BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  enabled    BOOLEAN NOT NULL DEFAULT FALSE,
  reason     TEXT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  changed_by UUID REFERENCES users(id)
);
INSERT INTO kill_switch (id, enabled) VALUES (TRUE, FALSE);

-- ---------------------------------------------------------------------------
-- Audit log (T0.9, PRD §8 "Always on"): every action, scrubbed inputs,
-- before-values where possible. Append-only by convention.
-- ---------------------------------------------------------------------------
CREATE TABLE audit_log (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_id     UUID REFERENCES users(id),
  actor_name   TEXT,
  -- "AI Assistant, on behalf of <person>"
  on_behalf_of TEXT,
  action       TEXT NOT NULL,
  target_type  TEXT,
  target_id    TEXT,
  inputs       JSONB,
  before_values JSONB,
  result       TEXT NOT NULL DEFAULT 'ok' CHECK (result IN ('ok', 'error', 'blocked', 'pending')),
  detail       TEXT,
  thread_id    UUID,
  request_id   TEXT
);
CREATE INDEX audit_log_at_idx ON audit_log(at DESC);
CREATE INDEX audit_log_actor_idx ON audit_log(actor_id, at DESC);
CREATE INDEX audit_log_action_idx ON audit_log(action, at DESC);

-- ---------------------------------------------------------------------------
-- In-app notifications (approvals, alerts, reminders land here first).
-- ---------------------------------------------------------------------------
CREATE TABLE notifications (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at    TIMESTAMPTZ,
  kind       TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT,
  severity   TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warn', 'error', 'critical')),
  ref_type   TEXT,
  ref_id     TEXT
);
CREATE INDEX notifications_user_idx ON notifications(user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Model usage + budget (T1.7). Every model call records role, provider,
-- tokens and cost in USD; the budget engine reads this table.
-- ---------------------------------------------------------------------------
CREATE TABLE usage (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  role         TEXT NOT NULL CHECK (role IN ('strong', 'mid', 'cheap')),
  provider     TEXT NOT NULL,
  model        TEXT NOT NULL,
  category     TEXT NOT NULL DEFAULT 'chat' CHECK (category IN ('chat', 'code', 'background', 'incident')),
  user_id      UUID REFERENCES users(id),
  thread_id    UUID,
  input_tokens  INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  cost_usd     NUMERIC(12, 6) NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'blocked'))
);
CREATE INDEX usage_at_idx ON usage(at DESC);
-- Month rollups query `at >= date_trunc('month', now())`; usage_at_idx serves
-- that range (date_trunc on timestamptz is STABLE, so it cannot be indexed).

CREATE TABLE budget_alerts (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  percent     INT NOT NULL,
  month       DATE NOT NULL DEFAULT date_trunc('month', now())::date,
  notified    JSONB NOT NULL DEFAULT '[]',
  acknowledged_at TIMESTAMPTZ,
  acknowledged_by UUID REFERENCES users(id)
);
CREATE UNIQUE INDEX budget_alerts_month_percent ON budget_alerts(month, percent);

-- ---------------------------------------------------------------------------
-- Delivery log (email/in-app), used by approvals now and reminders/reports
-- in Phase 3 (FR-27).
-- ---------------------------------------------------------------------------
CREATE TABLE deliveries (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at    TIMESTAMPTZ,
  opened_at  TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  channel    TEXT NOT NULL CHECK (channel IN ('inapp', 'email')),
  kind       TEXT NOT NULL,
  user_id    UUID REFERENCES users(id),
  subject    TEXT,
  body       TEXT,
  status     TEXT NOT NULL DEFAULT 'pending'
             CHECK (status IN ('pending', 'sent', 'failed', 'bounced', 'opened', 'acknowledged')),
  attempts   INT NOT NULL DEFAULT 0,
  last_error TEXT,
  ref_type   TEXT,
  ref_id     TEXT
);
CREATE INDEX deliveries_user_idx ON deliveries(user_id, created_at DESC);
CREATE INDEX deliveries_status_idx ON deliveries(status, created_at);
