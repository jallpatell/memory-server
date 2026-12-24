-- GA & Post-GA schema: procedural memory, distributed tracing/feedback,
-- blue-green re-embedding, prompt canaries, and data-residency pinning.
-- Safe to run on top of 001..008.

-- A6: Agent / procedural memory (task, action, outcome, lesson, embedding).
CREATE TABLE IF NOT EXISTS procedures (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  namespace       text NOT NULL,
  task            text NOT NULL,
  action          text NOT NULL,
  outcome         text NOT NULL CHECK (outcome IN ('success', 'failure', 'partial')),
  lesson          text NOT NULL,
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  embedding       vector({{EMBEDDING_DIM}}),
  embedding_model text,
  idempotency_key text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS procedures_tenant_ns_created_idx
  ON procedures (tenant_id, namespace, created_at DESC);

CREATE INDEX IF NOT EXISTS procedures_tsv_idx
  ON procedures USING gin (to_tsvector('english', task || ' ' || action || ' ' || lesson));

CREATE INDEX IF NOT EXISTS procedures_embedding_idx
  ON procedures USING hnsw (embedding vector_cosine_ops);

CREATE UNIQUE INDEX IF NOT EXISTS procedures_idempotency_idx
  ON procedures (tenant_id, namespace, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- D3.5: Production feedback loop (thumbs up/down + PII-scrubbed query).
CREATE TABLE IF NOT EXISTS feedback (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  retrieval_id   text NOT NULL,
  memory_id      uuid REFERENCES memories(id) ON DELETE SET NULL,
  rating         integer NOT NULL CHECK (rating IN (-1, 1)),
  comment        text,
  scrubbed_query text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS feedback_tenant_created_idx
  ON feedback (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS feedback_tenant_retrieval_idx
  ON feedback (tenant_id, retrieval_id);

-- D5.4: Blue-green re-embedding dual-model storage.
CREATE TABLE IF NOT EXISTS memory_embeddings (
  memory_id  uuid NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  tenant_id  uuid NOT NULL,
  model      text NOT NULL,
  dim        integer NOT NULL,
  embedding  vector({{EMBEDDING_DIM}}) NOT NULL,
  active     boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (memory_id, model)
);

CREATE INDEX IF NOT EXISTS memory_embeddings_tenant_model_active_idx
  ON memory_embeddings (tenant_id, model, active);

CREATE INDEX IF NOT EXISTS memory_embeddings_embedding_idx
  ON memory_embeddings USING hnsw (embedding vector_cosine_ops);

-- D5.5: Prompt & model canary configuration and auto-rollback tracking.
CREATE TABLE IF NOT EXISTS prompt_canaries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL,
  baseline_version text NOT NULL,
  canary_version   text NOT NULL,
  traffic_percent  integer NOT NULL CHECK (traffic_percent BETWEEN 0 AND 100),
  status           text NOT NULL CHECK (status IN ('active', 'promoted', 'rolled_back')),
  last_eval_score  double precision,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS prompt_canaries_name_uidx
  ON prompt_canaries (name);

-- D8.3: Regional deployment & data-residency pinning.
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS data_region text NOT NULL DEFAULT 'global';

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS data_region text NOT NULL DEFAULT 'global';

CREATE INDEX IF NOT EXISTS memories_tenant_region_idx
  ON memories (tenant_id, data_region);

-- D1: Enable & FORCE Row-Level Security on new tenant-scoped tables (fail-closed).
ALTER TABLE procedures ENABLE ROW LEVEL SECURITY;
ALTER TABLE procedures FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON procedures;
CREATE POLICY tenant_isolation ON procedures
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE feedback FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON feedback;
CREATE POLICY tenant_isolation ON feedback
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE memory_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_embeddings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON memory_embeddings;
CREATE POLICY tenant_isolation ON memory_embeddings
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Grant DML to non-superuser runtime role when present.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memory_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE procedures, feedback, memory_embeddings, prompt_canaries TO memory_app;
  END IF;
END $$;
