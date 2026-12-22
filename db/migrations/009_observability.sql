-- 009_observability.sql — Phase 6 (FR-16..FR-21): raw log/error ingestion,
-- alert rules, feature flags (mitigation rung), deploy records for
-- post-deploy health checks and rollback, incident digest/alert columns.

-- Raw ingested events; grouping lives on incidents (one open per fingerprint).
CREATE TABLE error_logs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ts           TIMESTAMPTZ NOT NULL DEFAULT now(),
  level        TEXT NOT NULL DEFAULT 'error'
               CHECK (level IN ('debug', 'info', 'warn', 'error', 'fatal')),
  source       TEXT NOT NULL DEFAULT 'api'
               CHECK (source IN ('api', 'worker', 'healthcheck', 'sentry', 'app', 'manual')),
  message      TEXT NOT NULL,
  fingerprint  TEXT NOT NULL,
  error_name   TEXT,
  stack        TEXT,
  route        TEXT,
  request_id   TEXT,
  context      JSONB NOT NULL DEFAULT '{}',
  incident_id  UUID REFERENCES incidents(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX error_logs_fingerprint_idx ON error_logs(fingerprint, ts DESC);
CREATE INDEX error_logs_ts_idx ON error_logs(ts DESC);

-- FR-17: who gets alerted for which severities, how often (cooldown).
CREATE TABLE alert_rules (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name             TEXT NOT NULL,
  enabled          BOOLEAN NOT NULL DEFAULT TRUE,
  min_severity     TEXT NOT NULL DEFAULT 'major'
                   CHECK (min_severity IN ('info', 'minor', 'major', 'critical')),
  sources          TEXT[] NOT NULL DEFAULT '{}',   -- empty = any source
  in_app           BOOLEAN NOT NULL DEFAULT TRUE,
  email            BOOLEAN NOT NULL DEFAULT TRUE,
  cooldown_minutes INT NOT NULL DEFAULT 30,
  last_sent_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- FR-18 mitigation rung: switch a feature off without a deploy.
CREATE TABLE feature_flags (
  key         TEXT PRIMARY KEY,
  enabled     BOOLEAN NOT NULL DEFAULT TRUE,
  description TEXT NOT NULL DEFAULT '',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT
);

-- FR-19/FR-20: deploy history — one live deploy, health of the last
-- post-deploy check, rollback only to a known-good predecessor.
CREATE TABLE deploys (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sha            TEXT NOT NULL,
  ref            TEXT NOT NULL DEFAULT 'main',
  status         TEXT NOT NULL DEFAULT 'live'
                 CHECK (status IN ('live', 'superseded', 'rolled_back', 'failed')),
  health         TEXT NOT NULL DEFAULT 'unknown'
                 CHECK (health IN ('unknown', 'pass', 'fail')),
  notes          TEXT,
  incident_id    UUID REFERENCES incidents(id) ON DELETE SET NULL,
  started_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  checked_at     TIMESTAMPTZ,
  rolled_back_at TIMESTAMPTZ,
  created_by     TEXT
);
CREATE UNIQUE INDEX deploys_one_live ON deploys(status) WHERE status = 'live';
CREATE INDEX deploys_started_idx ON deploys(started_at DESC);

-- FR-17 digest marker + baseline alert bookkeeping (one immediate alert
-- per incident, re-sent when severity escalates).
ALTER TABLE incidents ADD COLUMN digested_at TIMESTAMPTZ;
ALTER TABLE incidents ADD COLUMN alerted_severity TEXT;

-- T6.4 fix-PR handoff: which code run is fixing this incident.
ALTER TABLE code_runs ADD COLUMN incident_id UUID REFERENCES incidents(id) ON DELETE SET NULL;
CREATE INDEX code_runs_incident_idx ON code_runs(incident_id) WHERE incident_id IS NOT NULL;
