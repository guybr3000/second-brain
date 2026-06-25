-- Second Brain schema. Applied automatically by Docker on first init,
-- and idempotently by `npm run db:migrate`.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS memories (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  content      text        NOT NULL,
  embedding    vector(768) NOT NULL,                 -- matches nomic-embed-text
  type         text        NOT NULL DEFAULT 'note',  -- user|feedback|project|reference|note
  tags         text[]      NOT NULL DEFAULT '{}',
  source       text,                                 -- project / session id / file
  importance   smallint    NOT NULL DEFAULT 3,       -- 1..5, used in ranking
  metadata     jsonb       NOT NULL DEFAULT '{}',
  content_hash text,                                 -- sha256 of normalized content (dedup)
  content_tsv  tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  accessed_at  timestamptz,
  access_count integer     NOT NULL DEFAULT 0,
  deleted_at   timestamptz
);

CREATE INDEX IF NOT EXISTS memories_embedding_idx ON memories USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS memories_tsv_idx       ON memories USING gin  (content_tsv);
CREATE INDEX IF NOT EXISTS memories_tags_idx      ON memories USING gin  (tags);
CREATE INDEX IF NOT EXISTS memories_type_idx      ON memories (type);
CREATE INDEX IF NOT EXISTS memories_created_idx   ON memories (created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS memories_hash_idx ON memories (content_hash) WHERE deleted_at IS NULL;

-- Typed edges between memories (the "graph"). Directed; symmetric relations
-- (related, duplicate_of) are stored canonically with source_id < target_id.
CREATE TABLE IF NOT EXISTS memory_links (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id  uuid NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  target_id  uuid NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  relation   text NOT NULL DEFAULT 'related',   -- related | supersedes | refines | derived_from | duplicate_of
  weight     real NOT NULL DEFAULT 1.0,         -- e.g. cosine similarity for auto links
  auto       boolean NOT NULL DEFAULT false,    -- created by dreaming vs. manual/Claude
  metadata   jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source_id <> target_id),
  UNIQUE (source_id, target_id, relation)
);
CREATE INDEX IF NOT EXISTS memory_links_source_idx ON memory_links(source_id);
CREATE INDEX IF NOT EXISTS memory_links_target_idx ON memory_links(target_id);

-- Key/value app settings (dream + freeze schedules/thresholds), one row per key.
CREATE TABLE IF NOT EXISTS app_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Audit log of each dreaming run (shown in the UI).
CREATE TABLE IF NOT EXISTS dream_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  status       text NOT NULL DEFAULT 'running',  -- running | ok | error
  report       jsonb NOT NULL DEFAULT '{}',      -- {merged, deleted, refined, linksCreated, clusters:[...]}
  error        text
);
CREATE INDEX IF NOT EXISTS dream_runs_started_idx ON dream_runs (started_at DESC);

-- Snapshot manifest (the .dump.gz files live on disk under snapshots/).
CREATE TABLE IF NOT EXISTS snapshots (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  filename   text NOT NULL UNIQUE,
  size_bytes bigint NOT NULL,
  reason     text NOT NULL DEFAULT 'manual',     -- manual | scheduled | pre-dream | recovered
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS snapshots_created_idx ON snapshots (created_at DESC);
-- Separate unique index so existing tables (where CREATE TABLE IF NOT EXISTS is a no-op) also
-- get the filename constraint that reconcileSnapshots()'s ON CONFLICT relies on.
CREATE UNIQUE INDEX IF NOT EXISTS snapshots_filename_idx ON snapshots (filename);

-- Condensed capture of agent sessions (opt-in). The nightly reflect job consumes unprocessed
-- rows and proposes candidate memories. Content is secret-redacted at capture time.
CREATE TABLE IF NOT EXISTS session_log (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent        text NOT NULL DEFAULT 'claude',  -- claude | codex | manual
  project      text,                            -- cwd basename, for project scoping
  content      text NOT NULL,                   -- condensed prompts + optional summary
  metadata     jsonb NOT NULL DEFAULT '{}',
  processed_at timestamptz,                     -- set once the reflect job has consumed it
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS session_log_unprocessed_idx ON session_log (created_at) WHERE processed_at IS NULL;

-- Review queue: candidate memories proposed by the reflect job, awaiting approve/reject.
CREATE TABLE IF NOT EXISTS candidate_memories (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  content              text NOT NULL,
  suggested_type       text NOT NULL DEFAULT 'note',
  suggested_tags       text[] NOT NULL DEFAULT '{}',
  suggested_importance smallint NOT NULL DEFAULT 3,
  provenance           jsonb NOT NULL DEFAULT '{}',     -- {sessionIds:[...], project, snippet}
  novelty              real,                            -- 1 - max similarity to an existing memory
  status               text NOT NULL DEFAULT 'pending', -- pending | approved | rejected
  memory_id            uuid REFERENCES memories(id) ON DELETE SET NULL, -- set when approved
  created_at           timestamptz NOT NULL DEFAULT now(),
  decided_at           timestamptz
);
CREATE INDEX IF NOT EXISTS candidate_pending_idx ON candidate_memories (created_at DESC) WHERE status = 'pending';

-- Soft "forget": archived memories are excluded from recall but kept in the DB (reversible).
-- Idempotent ALTER so existing installs (where CREATE TABLE above is a no-op) gain the column.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS archived_at timestamptz;
CREATE INDEX IF NOT EXISTS memories_archived_idx ON memories (archived_at) WHERE archived_at IS NOT NULL;
