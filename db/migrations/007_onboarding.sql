-- 007_onboarding.sql — Phase 4: invites, onboarding checklists, MCP guides
-- (FR-28..FR-30, FR-9; T4.1–T4.3).

-- One-time sign-in invites (FR-28). The raw token exists only in the email;
-- the model never sees it — only this hash lives here.
CREATE TABLE invites (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('admin', 'operator')),
  level           INT,
  email           TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'invited', 'accepted', 'revoked', 'expired')),
  token_hash      TEXT UNIQUE,
  expires_at      TIMESTAMPTZ,
  accepted_at     TIMESTAMPTZ,
  -- Platform account id once created in the main platform's admin system.
  platform_user_id TEXT,
  user_id         UUID REFERENCES users(id) ON DELETE SET NULL,
  approval_id     UUID REFERENCES approvals(id),
  created_by      UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX invites_status_idx ON invites(status, created_at DESC);
CREATE INDEX invites_user_idx ON invites(user_id);

-- Role-based starter checklist (FR-29/FR-30). Seeded when an invited member
-- accepts; auto-completed by real actions or marked done in the console.
CREATE TABLE onboarding_tasks (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key          TEXT NOT NULL,
  title        TEXT NOT NULL,
  detail       TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'done')),
  completed_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, key)
);
CREATE INDEX onboarding_user_idx ON onboarding_tasks(user_id, status);

-- Plain-language per-MCP usage guides for the team (FR-9 / T4.3).
ALTER TABLE mcp_servers
  ADD COLUMN usage_guide TEXT,
  ADD COLUMN guide_generated_at TIMESTAMPTZ;
