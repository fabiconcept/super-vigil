-- 005_incidents.sql — incident records (FR-16..FR-21 foundations; the
-- console's incident list reads this from day one).

CREATE TABLE incidents (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fingerprint   TEXT NOT NULL,           -- grouping key (error class + site)
  title         TEXT NOT NULL,
  severity      TEXT NOT NULL DEFAULT 'minor'
                CHECK (severity IN ('info', 'minor', 'major', 'critical')),
  status        TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open', 'mitigating', 'fixing', 'resolved', 'closed')),
  source        TEXT NOT NULL,           -- sentry | logs | healthcheck | manual
  detail        JSONB NOT NULL DEFAULT '{}',
  occurrences   INT NOT NULL DEFAULT 1,
  detected_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  mitigated_at  TIMESTAMPTZ,
  closed_at     TIMESTAMPTZ,
  fix_attempts  INT NOT NULL DEFAULT 0,  -- circuit breaker counts here (FR-19)
  pr_url        TEXT,
  timeline      JSONB NOT NULL DEFAULT '[]',
  lessons       TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- At most one open incident per fingerprint (FR-16 grouping).
CREATE UNIQUE INDEX incidents_open_fingerprint
  ON incidents(fingerprint) WHERE status IN ('open', 'mitigating', 'fixing');
CREATE INDEX incidents_status_idx ON incidents(status, detected_at DESC);
