-- Memory server schema. {{EMBEDDING_DIM}} is substituted by the migration runner.
-- Design rule: every invariant that must never be false is enforced HERE (constraints,
-- foreign keys, cascades), not only in application code.

CREATE EXTENSION IF NOT EXISTS vector;

-- Records the vector dimension this database was created with, so a config mistake
-- (different EMBEDDING_DIM) fails loudly at startup instead of corrupting writes.
CREATE TABLE meta (
  key   text PRIMARY KEY,
  value text NOT NULL
);
INSERT INTO meta (key, value) VALUES ('embedding_dim', '{{EMBEDDING_DIM}}');

CREATE TABLE tenants (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Only a SHA-256 of the API key is stored. Keys are 256-bit random, so a fast hash is
-- appropriate (unlike passwords, they cannot be brute-forced).
CREATE TABLE api_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name         text NOT NULL,
  key_prefix   text NOT NULL,
  key_hash     bytea NOT NULL UNIQUE,
  scopes       text[] NOT NULL DEFAULT ARRAY['read', 'write'],
  created_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz,
  last_used_at timestamptz,
  CHECK (scopes <@ ARRAY['read', 'write'])
);
CREATE INDEX api_keys_tenant_idx ON api_keys (tenant_id);

CREATE TABLE memories (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  namespace       text NOT NULL,
  key             text NOT NULL,
  text            text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 8000),
  source          text NOT NULL CHECK (char_length(source) BETWEEN 1 AND 512),
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  revision        integer NOT NULL CHECK (revision >= 1),
  -- Filled in by the background worker, NOT on the write path.
  embedding       vector({{EMBEDDING_DIM}}),
  embedding_model text,
  tsv             tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz,
  -- Same key in a different namespace (or tenant) is a different record.
  CONSTRAINT memories_identity UNIQUE (tenant_id, namespace, key),
  -- A vector is always tagged with the model that produced it.
  CONSTRAINT memories_embedding_tagged CHECK ((embedding IS NULL) = (embedding_model IS NULL))
);
CREATE INDEX memories_tsv_idx       ON memories USING gin (tsv);
CREATE INDEX memories_embedding_idx ON memories USING hnsw (embedding vector_cosine_ops);
CREATE INDEX memories_expiry_idx    ON memories (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX memories_stale_idx     ON memories (id) WHERE embedding IS NULL;

-- Every write is kept. Deleting a memory cascades here: deletion really deletes.
CREATE TABLE memory_revisions (
  memory_id  uuid NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  revision   integer NOT NULL,
  text       text NOT NULL,
  source     text NOT NULL,
  metadata   jsonb NOT NULL,
  actor      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (memory_id, revision)
);

-- Idempotency: the claim row is inserted in the SAME transaction as the write, so either
-- both exist or neither does. It stores only a pointer (no memory text), and cascades away
-- when the memory is deleted.
CREATE TABLE idempotency_keys (
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key          text NOT NULL,
  request_hash text NOT NULL,
  memory_id    uuid REFERENCES memories(id) ON DELETE CASCADE,
  revision     integer,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);
CREATE INDEX idempotency_created_idx ON idempotency_keys (created_at);

-- Background job queue (claimed with FOR UPDATE SKIP LOCKED; see src/queue.ts).
CREATE TABLE jobs (
  id           bigserial PRIMARY KEY,
  queue        text NOT NULL,
  payload      jsonb NOT NULL,
  dedupe_key   text,
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'dead')),
  attempts     integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 8,
  run_at       timestamptz NOT NULL DEFAULT now(),
  locked_by    text,
  locked_until timestamptz,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_claim_idx ON jobs (queue, run_at) WHERE status IN ('queued', 'running');
-- At most one *queued* job per dedupe key: ten rapid edits of one memory = one embed job.
CREATE UNIQUE INDEX jobs_dedupe_idx ON jobs (queue, dedupe_key)
  WHERE status = 'queued' AND dedupe_key IS NOT NULL;
