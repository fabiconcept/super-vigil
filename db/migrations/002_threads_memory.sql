-- 002_threads_memory.sql — threads, messages, versioned summaries, memory
-- layers and platform knowledge (PRD §7).

-- ---------------------------------------------------------------------------
-- Threads: one personal thread per user, plus shared ops/overseer threads.
-- ---------------------------------------------------------------------------
CREATE TABLE threads (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        TEXT NOT NULL CHECK (kind IN ('personal', 'ops', 'overseer')),
  user_id     UUID REFERENCES users(id) ON DELETE CASCADE, -- null for shared
  title       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived    BOOLEAN NOT NULL DEFAULT FALSE,
  -- Rolling summary + key facts (compaction output)
  summary     TEXT,
  summary_version INT NOT NULL DEFAULT 0,
  last_compacted_at TIMESTAMPTZ,
  context_tokens INT NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX threads_personal_one_per_user
  ON threads(user_id) WHERE kind = 'personal' AND user_id IS NOT NULL;
CREATE UNIQUE INDEX threads_shared_unique
  ON threads(kind) WHERE kind IN ('ops', 'overseer');
CREATE INDEX threads_user_idx ON threads(user_id, updated_at DESC);

-- ---------------------------------------------------------------------------
-- Messages: the working record. Content is scrubbed before storage.
-- search_tsv gives keyword search; embeddings (Phase 2) add meaning search.
-- ---------------------------------------------------------------------------
CREATE TABLE messages (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id   UUID NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  seq         BIGSERIAL,
  role        TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  content     TEXT NOT NULL DEFAULT '',
  tool_calls  JSONB,
  tool_name   TEXT,
  model       TEXT,
  tokens_in   INT NOT NULL DEFAULT 0,
  tokens_out  INT NOT NULL DEFAULT 0,
  cost_usd    NUMERIC(12, 6) NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  search_tsv  TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED
);
CREATE INDEX messages_thread_seq_idx ON messages(thread_id, seq);
CREATE INDEX messages_search_idx ON messages USING GIN (search_tsv);

-- Versioned summaries: a bad compaction can be rolled back (PRD §7).
CREATE TABLE thread_summaries (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id      UUID NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  version        INT NOT NULL,
  summary        TEXT NOT NULL,
  covers_up_to_seq BIGINT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by     TEXT NOT NULL DEFAULT 'librarian',
  UNIQUE (thread_id, version)
);

-- ---------------------------------------------------------------------------
-- User memory: editable, forgettable ("forget this" → forgotten_at).
-- ---------------------------------------------------------------------------
CREATE TABLE user_memory (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('preference', 'fact', 'recurring', 'onboarding', 'note')),
  content    TEXT NOT NULL,
  pinned     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  forgotten_at TIMESTAMPTZ
);
CREATE INDEX user_memory_user_idx ON user_memory(user_id) WHERE forgotten_at IS NULL;

-- ---------------------------------------------------------------------------
-- Platform knowledge: runbooks, past incidents, decisions, shared by all
-- agents. Hybrid retrieval = pgvector similarity + keyword (search_tsv).
-- ---------------------------------------------------------------------------
CREATE TABLE platform_knowledge (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       TEXT NOT NULL CHECK (kind IN ('runbook', 'incident', 'decision', 'doc', 'digest', 'map')),
  title      TEXT NOT NULL,
  content    TEXT NOT NULL,
  tags       TEXT[] NOT NULL DEFAULT '{}',
  source     TEXT,
  embedding  VECTOR(1536),
  search_tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', title || ' ' || content)) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX platform_knowledge_search_idx ON platform_knowledge USING GIN (search_tsv);
-- Vector index is created after embeddings exist (see db/seed or a later
-- migration): CREATE INDEX ... USING hnsw (embedding vector_cosine_ops);
