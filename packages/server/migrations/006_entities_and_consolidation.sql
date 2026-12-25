-- M2 A4/A5: Entity layer, memory-entity links, reversible merge history, and consolidation summaries.
-- {{EMBEDDING_DIM}} is substituted by the migration runner.

CREATE TABLE IF NOT EXISTS entities (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  namespace      text NOT NULL,
  type           text NOT NULL CHECK (char_length(type) BETWEEN 1 AND 64),
  canonical_name text NOT NULL CHECK (char_length(canonical_name) BETWEEN 1 AND 256),
  aliases        text[] NOT NULL DEFAULT '{}',
  profile        text,
  embedding      vector({{EMBEDDING_DIM}}),
  metadata       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS entities_canonical_unique_idx
  ON entities (tenant_id, namespace, type, lower(canonical_name));

CREATE INDEX IF NOT EXISTS entities_tenant_ns_idx
  ON entities (tenant_id, namespace, type, updated_at DESC);

CREATE INDEX IF NOT EXISTS entities_aliases_gin_idx
  ON entities USING gin (aliases);

CREATE INDEX IF NOT EXISTS entities_embedding_idx
  ON entities USING hnsw (embedding vector_cosine_ops);

CREATE TABLE IF NOT EXISTS memory_entities (
  memory_id  uuid NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  entity_id  uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  role       text NOT NULL DEFAULT 'mentioned' CHECK (char_length(role) BETWEEN 1 AND 64),
  confidence double precision NOT NULL DEFAULT 1.0 CHECK (confidence >= 0 AND confidence <= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (memory_id, entity_id)
);

CREATE INDEX IF NOT EXISTS memory_entities_entity_idx
  ON memory_entities (tenant_id, entity_id, memory_id);

CREATE TABLE IF NOT EXISTS entity_merges (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  namespace          text NOT NULL,
  target_entity_id   uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  source_entity_id   uuid NOT NULL,
  source_snapshot    jsonb NOT NULL,
  moved_memory_links jsonb NOT NULL DEFAULT '[]'::jsonb,
  reason             text,
  reverted_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS entity_merges_target_idx
  ON entity_merges (tenant_id, target_entity_id, created_at DESC);

CREATE TABLE IF NOT EXISTS summaries (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  namespace         text NOT NULL,
  scope             text NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('session', 'profile', 'entity')),
  target_id         text NOT NULL,
  text              text NOT NULL,
  source_memory_ids uuid[] NOT NULL DEFAULT '{}',
  version           integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  stale             boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS summaries_identity_idx
  ON summaries (tenant_id, namespace, kind, scope, target_id);

CREATE INDEX IF NOT EXISTS summaries_lookup_idx
  ON summaries (tenant_id, namespace, kind, stale, updated_at DESC);

CREATE INDEX IF NOT EXISTS summaries_source_memories_gin_idx
  ON summaries USING gin (source_memory_ids);

-- Automatically flag citing summaries as stale when underlying memories are edited or deleted.
CREATE OR REPLACE FUNCTION summaries_mark_stale_on_memory_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE summaries
       SET stale = true,
           updated_at = now()
     WHERE tenant_id = OLD.tenant_id
       AND source_memory_ids @> ARRAY[OLD.id]::uuid[];
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.text IS DISTINCT FROM NEW.text
       OR OLD.valid_to IS DISTINCT FROM NEW.valid_to
       OR OLD.expires_at IS DISTINCT FROM NEW.expires_at
       OR OLD.trust_level IS DISTINCT FROM NEW.trust_level THEN
      UPDATE summaries
         SET stale = true,
             updated_at = now()
       WHERE tenant_id = NEW.tenant_id
         AND source_memory_ids @> ARRAY[NEW.id]::uuid[];
    END IF;
    RETURN NULL;
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_memories_invalidate_summaries ON memories;
CREATE TRIGGER trg_memories_invalidate_summaries
  AFTER UPDATE OF text, valid_to, expires_at, trust_level OR DELETE ON memories
  FOR EACH ROW
  EXECUTE FUNCTION summaries_mark_stale_on_memory_change();

-- Enable & FORCE Row-Level Security (fail-closed when app.tenant_id is unset/empty).
ALTER TABLE entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE entities FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON entities;
CREATE POLICY tenant_isolation ON entities
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE memory_entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_entities FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON memory_entities;
CREATE POLICY tenant_isolation ON memory_entities
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE entity_merges ENABLE ROW LEVEL SECURITY;
ALTER TABLE entity_merges FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON entity_merges;
CREATE POLICY tenant_isolation ON entity_merges
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE summaries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON summaries;
CREATE POLICY tenant_isolation ON summaries
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Grant DML to runtime non-superuser role memory_app when present.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memory_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      entities,
      memory_entities,
      entity_merges,
      summaries
    TO memory_app;
  END IF;
END $$;
