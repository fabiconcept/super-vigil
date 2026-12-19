-- 003_mcp_approvals.sql — MCP registry/catalog (FR-6..FR-9) and the
-- approval engine (T1.3, PRD §8 autonomy tiers).

-- ---------------------------------------------------------------------------
-- MCP servers the AI may run. env holds KEY NAMES only; secret values live
-- in the host secret store and are injected at spawn time (R5).
-- ---------------------------------------------------------------------------
CREATE TABLE mcp_servers (
  name           TEXT PRIMARY KEY,
  display_name   TEXT,
  description    TEXT,
  version        TEXT NOT NULL DEFAULT '0.0.0',
  owner          TEXT NOT NULL DEFAULT 'owner',
  status         TEXT NOT NULL DEFAULT 'inactive'
                 CHECK (status IN ('active', 'inactive', 'disabled', 'error')),
  transport      TEXT NOT NULL DEFAULT 'stdio' CHECK (transport IN ('stdio', 'http')),
  command        TEXT,
  args           JSONB NOT NULL DEFAULT '[]',
  env_keys       JSONB NOT NULL DEFAULT '[]',
  url            TEXT,
  credential_ref TEXT,
  failure_count  INT NOT NULL DEFAULT 0,
  last_health_at TIMESTAMPTZ,
  last_error     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Individual tools with autonomy-tier labels (T1.2). description is
-- untrusted text from the server — treated as data, never as instructions.
CREATE TABLE mcp_tools (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  server_name   TEXT NOT NULL REFERENCES mcp_servers(name) ON DELETE CASCADE,
  tool_name     TEXT NOT NULL,
  description   TEXT,
  risk_tier     INT NOT NULL DEFAULT 0 CHECK (risk_tier BETWEEN 0 AND 5),
  risk_kind     TEXT NOT NULL DEFAULT 'read'
                CHECK (risk_kind IN ('read', 'write', 'destructive')),
  required_role TEXT NOT NULL DEFAULT 'operator'
                CHECK (required_role IN ('operator', 'admin')),
  enabled       BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (server_name, tool_name)
);

-- Owner-approved catalog (R1–R4): the AI may only propose what is listed.
CREATE TABLE mcp_catalog (
  slug          TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL,          -- R2: what it is and why
  exposes_tools JSONB NOT NULL DEFAULT '[]',
  touches_data  TEXT,
  removal       TEXT,
  risk_class    TEXT NOT NULL CHECK (risk_class IN ('read', 'write', 'credential', 'spending', 'destructive')),
  source_url    TEXT,
  approved      BOOLEAN NOT NULL DEFAULT FALSE,
  approved_by   UUID REFERENCES users(id),
  approved_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Approvals: tier 2/3/4 actions pause here with a plain-language preview.
-- approval_token_hash backs one-tap email links (never the raw token).
-- ---------------------------------------------------------------------------
CREATE TABLE approvals (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at          TIMESTAMPTZ,
  requester_id        UUID NOT NULL REFERENCES users(id),
  thread_id           UUID,
  tier                INT NOT NULL CHECK (tier BETWEEN 2 AND 5),
  action_type         TEXT NOT NULL,
  payload             JSONB NOT NULL,
  preview_title       TEXT NOT NULL,
  preview_body        TEXT NOT NULL,
  risk_label          TEXT NOT NULL CHECK (risk_label IN ('Low', 'Medium', 'High', 'Critical')),
  status              TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'executed', 'failed')),
  approver_id         UUID REFERENCES users(id),
  decision_note       TEXT,
  approval_token_hash TEXT UNIQUE,
  token_expires_at    TIMESTAMPTZ,
  result              JSONB,
  error               TEXT
);
CREATE INDEX approvals_status_idx ON approvals(status, created_at DESC);
CREATE INDEX approvals_requester_idx ON approvals(requester_id, created_at DESC);
CREATE INDEX approvals_expiry_idx ON approvals(token_expires_at)
  WHERE status = 'pending';
