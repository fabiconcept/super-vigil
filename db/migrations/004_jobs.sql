-- 004_jobs.sql — Postgres-backed job queue for the worker process
-- (FR-25 workers, Phase 3 scheduling; the runner ships in Phase 1 skeleton).

CREATE TABLE jobs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         TEXT NOT NULL, -- reminder | report | watcher | cleanup | budget_alert | digest | approval_expire | mcp_health
  name         TEXT,
  run_at       TIMESTAMPTZ NOT NULL,
  payload      JSONB NOT NULL DEFAULT '{}',
  status       TEXT NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled', 'paused')),
  attempts     INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 3,
  last_error   TEXT,
  owner_id     UUID REFERENCES users(id),
  budget_usd   NUMERIC(10, 4),
  cost_usd     NUMERIC(10, 4) NOT NULL DEFAULT 0,
  schedule     TEXT,               -- cron expression for recurring jobs
  recurring    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at   TIMESTAMPTZ,
  finished_at  TIMESTAMPTZ
);
CREATE INDEX jobs_due_idx ON jobs(status, run_at);

-- Recurring schedules the worker evaluates every tick (FR-25 templates).
CREATE TABLE schedules (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  cron        TEXT NOT NULL,
  timezone    TEXT NOT NULL DEFAULT 'UTC',
  payload     JSONB NOT NULL DEFAULT '{}',
  enabled     BOOLEAN NOT NULL DEFAULT TRUE,
  owner_id    UUID REFERENCES users(id),
  last_run_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
