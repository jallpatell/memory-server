-- Migration 003: True Okapi BM25 term index and per-namespace corpus statistics.
-- Maintains doc_len on memories, memory_terms (stemmed lexeme frequencies), and
-- bm25_namespace_stats (doc_count, total_doc_len) transactionally via triggers.

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS doc_len integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS bm25_namespace_stats (
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  namespace     text NOT NULL,
  doc_count     bigint NOT NULL DEFAULT 0 CHECK (doc_count >= 0),
  total_doc_len bigint NOT NULL DEFAULT 0 CHECK (total_doc_len >= 0),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, namespace)
);

CREATE TABLE IF NOT EXISTS memory_terms (
  memory_id uuid NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  namespace text NOT NULL,
  term      text NOT NULL,
  tf        integer NOT NULL CHECK (tf >= 1),
  PRIMARY KEY (memory_id, term)
);

CREATE INDEX IF NOT EXISTS memory_terms_lookup_idx
  ON memory_terms (tenant_id, namespace, term)
  INCLUDE (memory_id, tf);

-- Backfill existing rows before attaching triggers.
UPDATE memories m
   SET doc_len = COALESCE(
     (SELECT SUM(GREATEST(1, COALESCE(array_length(t.positions, 1), 1)))::integer
        FROM unnest(to_tsvector('english', m.text)) AS t),
     0
   );

INSERT INTO memory_terms (memory_id, tenant_id, namespace, term, tf)
SELECT m.id,
       m.tenant_id,
       m.namespace,
       t.lexeme,
       GREATEST(1, COALESCE(array_length(t.positions, 1), 1))::integer
  FROM memories m
  CROSS JOIN LATERAL unnest(to_tsvector('english', m.text)) AS t
ON CONFLICT (memory_id, term) DO UPDATE
  SET tf = EXCLUDED.tf,
      tenant_id = EXCLUDED.tenant_id,
      namespace = EXCLUDED.namespace;

INSERT INTO bm25_namespace_stats (tenant_id, namespace, doc_count, total_doc_len, updated_at)
SELECT tenant_id,
       namespace,
       COUNT(*)::bigint,
       COALESCE(SUM(doc_len), 0)::bigint,
       now()
  FROM memories
 GROUP BY tenant_id, namespace
ON CONFLICT (tenant_id, namespace) DO UPDATE
  SET doc_count = EXCLUDED.doc_count,
      total_doc_len = EXCLUDED.total_doc_len,
      updated_at = now();

-- Compute doc_len on INSERT or UPDATE OF text.
CREATE OR REPLACE FUNCTION memories_bm25_set_doc_len()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' OR (OLD.text IS DISTINCT FROM NEW.text) THEN
    SELECT COALESCE(SUM(GREATEST(1, COALESCE(array_length(t.positions, 1), 1))), 0)::integer
      INTO NEW.doc_len
      FROM unnest(to_tsvector('english', NEW.text)) AS t;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_memories_bm25_doc_len ON memories;
CREATE TRIGGER trg_memories_bm25_doc_len
  BEFORE INSERT OR UPDATE OF text ON memories
  FOR EACH ROW
  EXECUTE FUNCTION memories_bm25_set_doc_len();

-- Maintain memory_terms and bm25_namespace_stats on INSERT / UPDATE / DELETE.
CREATE OR REPLACE FUNCTION memories_bm25_sync_stats()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO memory_terms (memory_id, tenant_id, namespace, term, tf)
    SELECT NEW.id,
           NEW.tenant_id,
           NEW.namespace,
           t.lexeme,
           GREATEST(1, COALESCE(array_length(t.positions, 1), 1))::integer
      FROM unnest(to_tsvector('english', NEW.text)) AS t
    ON CONFLICT (memory_id, term) DO UPDATE
      SET tf = EXCLUDED.tf,
          tenant_id = EXCLUDED.tenant_id,
          namespace = EXCLUDED.namespace;

    INSERT INTO bm25_namespace_stats (tenant_id, namespace, doc_count, total_doc_len, updated_at)
    VALUES (NEW.tenant_id, NEW.namespace, 1, NEW.doc_len, now())
    ON CONFLICT (tenant_id, namespace) DO UPDATE
      SET doc_count = bm25_namespace_stats.doc_count + 1,
          total_doc_len = bm25_namespace_stats.total_doc_len + EXCLUDED.total_doc_len,
          updated_at = now();
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.text IS NOT DISTINCT FROM NEW.text
       AND OLD.namespace IS NOT DISTINCT FROM NEW.namespace
       AND OLD.tenant_id IS NOT DISTINCT FROM NEW.tenant_id THEN
      RETURN NULL;
    END IF;

    DELETE FROM memory_terms WHERE memory_id = OLD.id;

    INSERT INTO memory_terms (memory_id, tenant_id, namespace, term, tf)
    SELECT NEW.id,
           NEW.tenant_id,
           NEW.namespace,
           t.lexeme,
           GREATEST(1, COALESCE(array_length(t.positions, 1), 1))::integer
      FROM unnest(to_tsvector('english', NEW.text)) AS t
    ON CONFLICT (memory_id, term) DO UPDATE
      SET tf = EXCLUDED.tf,
          tenant_id = EXCLUDED.tenant_id,
          namespace = EXCLUDED.namespace;

    IF OLD.tenant_id = NEW.tenant_id AND OLD.namespace = NEW.namespace THEN
      INSERT INTO bm25_namespace_stats (tenant_id, namespace, doc_count, total_doc_len, updated_at)
      VALUES (NEW.tenant_id, NEW.namespace, 1, NEW.doc_len, now())
      ON CONFLICT (tenant_id, namespace) DO UPDATE
        SET total_doc_len = GREATEST(0, bm25_namespace_stats.total_doc_len - OLD.doc_len + NEW.doc_len),
            updated_at = now();
    ELSE
      UPDATE bm25_namespace_stats
         SET doc_count = GREATEST(0, doc_count - 1),
             total_doc_len = GREATEST(0, total_doc_len - OLD.doc_len),
             updated_at = now()
       WHERE tenant_id = OLD.tenant_id AND namespace = OLD.namespace;

      INSERT INTO bm25_namespace_stats (tenant_id, namespace, doc_count, total_doc_len, updated_at)
      VALUES (NEW.tenant_id, NEW.namespace, 1, NEW.doc_len, now())
      ON CONFLICT (tenant_id, namespace) DO UPDATE
        SET doc_count = bm25_namespace_stats.doc_count + 1,
            total_doc_len = bm25_namespace_stats.total_doc_len + EXCLUDED.total_doc_len,
            updated_at = now();
    END IF;
    RETURN NULL;
  END IF;

  IF TG_OP = 'DELETE' THEN
    DELETE FROM memory_terms WHERE memory_id = OLD.id;

    UPDATE bm25_namespace_stats
       SET doc_count = GREATEST(0, doc_count - 1),
           total_doc_len = GREATEST(0, total_doc_len - OLD.doc_len),
           updated_at = now()
     WHERE tenant_id = OLD.tenant_id AND namespace = OLD.namespace;
    RETURN NULL;
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_memories_bm25_sync ON memories;
CREATE TRIGGER trg_memories_bm25_sync
  AFTER INSERT OR UPDATE OF text, namespace, tenant_id OR DELETE ON memories
  FOR EACH ROW
  EXECUTE FUNCTION memories_bm25_sync_stats();

