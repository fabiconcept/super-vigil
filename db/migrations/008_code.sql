-- 008_code.sql — Phase 5: code runs (T5.1/T5.2; reused by T5.4 revert and
-- T5.6 dependency PRs). One row per Code-agent run: task, lifecycle,
-- plain-language PR summary fields (FR-11), diff/test evidence.

CREATE TABLE code_runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            TEXT NOT NULL DEFAULT 'task'
                  CHECK (kind IN ('task', 'revert', 'deps')),
  task            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'running', 'failed', 'pushed',
                                    'pr_open', 'merged', 'reverted', 'skipped')),
  requester_id    UUID REFERENCES users(id) ON DELETE SET NULL,
  -- Origin the run cloned from (local merge path needs it later).
  repo_url        TEXT,
  branch          TEXT,
  commit_sha      TEXT,
  pr_number       INT,
  pr_url          TEXT,
  -- FR-11 plain-language summary (from PR_SUMMARY.md in the sandbox).
  summary_what    TEXT,
  summary_why     TEXT,
  summary_undo    TEXT,
  risk            TEXT,
  diff_files      INT NOT NULL DEFAULT 0,
  diff_added      INT NOT NULL DEFAULT 0,
  diff_deleted    INT NOT NULL DEFAULT 0,
  -- Changed paths (evidence for auto-merge / protected-path review, T5.3).
  diff_paths      JSONB NOT NULL DEFAULT '[]',
  protected_paths BOOLEAN NOT NULL DEFAULT FALSE,
  tests_passed    BOOLEAN,
  tests_output    TEXT,
  error           TEXT,
  started_at      TIMESTAMPTZ,
  finished_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX code_runs_status_idx ON code_runs(status, created_at DESC);
CREATE INDEX code_runs_created_idx ON code_runs(created_at DESC);
CREATE INDEX code_runs_requester_idx ON code_runs(requester_id);
