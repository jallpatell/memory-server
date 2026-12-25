-- =============================================================================
-- Memory Server — Storage Scaling Template: Tenant Hash Partitioning & halfvec
-- Backlog reference: D5.9 (1M–10M+ memories, per-partition HNSW, halfvec)
-- =============================================================================
--
-- Purpose:
--   At 1M–10M+ rows, a single monolithic HNSW index on `memories(embedding)`
--   can exceed shared_buffers / RAM and suffer lock contention during vacuum
--   and index maintenance. Hash-partitioning `memories` by `tenant_id` gives
--   each partition a smaller, cache-resident per-partition HNSW index, while
--   `halfvec` (pgvector >= 0.7) halves vector storage and memory footprint.
--
-- Usage:
--   Review {{EMBEDDING_DIM}} (default 1536) and partition count (default 16)
--   before applying in a staging/green database or shadow-table cutover.
--   Requires PostgreSQL 16/17+ and pgvector >= 0.7.0 (for `halfvec`).
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS vector;

-- -----------------------------------------------------------------------------
-- 1. Partitioned `memories_partitioned` table (16 hash partitions by tenant_id)
--    using `halfvec(1536)` to reduce vector RAM & disk usage by ~50%.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memories_partitioned (
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  namespace          text NOT NULL,
  key                text NOT NULL,
  text               text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 8000),
  source             text NOT NULL CHECK (char_length(source) BETWEEN 1 AND 512),
  metadata           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  revision           integer NOT NULL CHECK (revision >= 1),
  -- halfvec(1536): 2 bytes/dim instead of 4 bytes/dim (supports up to 4000 dims in HNSW)
  embedding          halfvec(1536),
  embedding_model    text,
  tsv                tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
  doc_len            integer NOT NULL DEFAULT 0,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz,
  valid_from         timestamptz,
  valid_to           timestamptz,
  ingested_at        timestamptz NOT NULL DEFAULT now(),
  supersedes_id      uuid,
  superseded_by_id   uuid,
  speaker            text,
  category           text,
  confidence         double precision CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  source_message_id  uuid,
  content_hash       text,
  trust_level        text NOT NULL DEFAULT 'trusted' CHECK (trust_level IN ('trusted', 'untrusted', 'quarantined')),
  quarantined_reason text,
  user_id            text,
  session_id         text,
  agent_id           text,
  -- Partition key (tenant_id) MUST be part of PRIMARY KEY and all UNIQUE constraints.
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT memories_part_identity UNIQUE (tenant_id, namespace, key),
  CONSTRAINT memories_part_embedding_tagged CHECK ((embedding IS NULL) = (embedding_model IS NULL)),
  CONSTRAINT memories_part_valid_window CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from)
) PARTITION BY HASH (tenant_id);

-- Create 16 hash partitions; PostgreSQL automatically propagates partitioned
-- indexes (including per-partition HNSW and GIN) to every child partition.
DO $$
DECLARE
  i integer;
  part_name text;
BEGIN
  FOR i IN 0..15 LOOP
    part_name := format('memories_p%02s', i);
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF memories_partitioned FOR VALUES WITH (MODULUS 16, REMAINDER %s)',
      part_name,
      i
    );
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 2. Per-partition indexes (automatically created per child partition)
-- -----------------------------------------------------------------------------
-- Per-partition HNSW using halfvec_cosine_ops (m=16, ef_construction=128)
CREATE INDEX IF NOT EXISTS memories_part_embedding_hnsw_idx
  ON memories_partitioned USING hnsw (embedding halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 128);

-- Full-text & bitemporal/scope filter indexes
CREATE INDEX IF NOT EXISTS memories_part_tsv_idx
  ON memories_partitioned USING gin (tsv);

CREATE INDEX IF NOT EXISTS memories_part_bitemporal_idx
  ON memories_partitioned (tenant_id, namespace, valid_from, valid_to);

CREATE INDEX IF NOT EXISTS memories_part_active_idx
  ON memories_partitioned (tenant_id, namespace, updated_at DESC)
  WHERE valid_to IS NULL;

CREATE INDEX IF NOT EXISTS memories_part_expiry_idx
  ON memories_partitioned (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS memories_part_stale_idx
  ON memories_partitioned (tenant_id, id)
  WHERE embedding IS NULL;

CREATE INDEX IF NOT EXISTS memories_part_filter_category_idx
  ON memories_partitioned (tenant_id, namespace, category)
  WHERE category IS NOT NULL;

CREATE INDEX IF NOT EXISTS memories_part_filter_user_idx
  ON memories_partitioned (tenant_id, namespace, user_id)
  WHERE user_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 3. Fail-closed Row-Level Security & least-privilege runtime grants
-- -----------------------------------------------------------------------------
ALTER TABLE memories_partitioned ENABLE ROW LEVEL SECURITY;
ALTER TABLE memories_partitioned FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON memories_partitioned;
CREATE POLICY tenant_isolation ON memories_partitioned
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memory_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE memories_partitioned TO memory_app;
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 4. Alternative: In-place `halfvec` expression index on existing `memories`
--    (Zero table rewrite; useful to evaluate halfvec recall & RAM before
--    cutting over to tenant-hash partitioning.)
-- -----------------------------------------------------------------------------
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS memories_embedding_halfvec_idx
--   ON memories USING hnsw ((embedding::halfvec(1536)) halfvec_cosine_ops)
--   WITH (m = 16, ef_construction = 128);
--
-- Recommended session settings for filtered HNSW search at scale (B6.3):
--   SET LOCAL hnsw.ef_search = 100;
--   SET LOCAL hnsw.iterative_scan = relaxed_order;
--   SET LOCAL hnsw.max_scan_tuples = 20000;
