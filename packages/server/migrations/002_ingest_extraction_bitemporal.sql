-- M1 A1/A2/A3: Conversation ingest batches, raw messages, and bitemporal/provenance memory columns.
-- Zero-downtime compatible: all added columns on `memories` are nullable or defaulted.

CREATE TABLE IF NOT EXISTS ingest_batches (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  namespace       text NOT NULL,
  session_id      text NOT NULL,
  status          text NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'processing', 'completed', 'partial_failed', 'failed')),
  message_count   integer NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  deduped_count   integer NOT NULL DEFAULT 0 CHECK (deduped_count >= 0),
  extracted_count integer NOT NULL DEFAULT 0 CHECK (extracted_count >= 0),
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz
);

CREATE INDEX IF NOT EXISTS ingest_batches_tenant_ns_idx
  ON ingest_batches (tenant_id, namespace, created_at DESC);

CREATE INDEX IF NOT EXISTS ingest_batches_status_idx
  ON ingest_batches (tenant_id, status);

CREATE TABLE IF NOT EXISTS conversation_messages (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  namespace         text NOT NULL,
  session_id        text NOT NULL,
  message_id        text NOT NULL,
  batch_id          uuid NOT NULL REFERENCES ingest_batches(id) ON DELETE CASCADE,
  role              text NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  content           text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 32000),
  message_ts        timestamptz NOT NULL,
  source            text NOT NULL DEFAULT 'conversation' CHECK (char_length(source) BETWEEN 1 AND 512),
  trust_level       text NOT NULL DEFAULT 'trusted' CHECK (trust_level IN ('trusted', 'untrusted', 'quarantined')),
  metadata          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  extraction_status text NOT NULL DEFAULT 'pending'
                      CHECK (extraction_status IN ('pending', 'extracted', 'skipped', 'failed')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversation_messages_identity UNIQUE (tenant_id, namespace, session_id, message_id)
);

CREATE INDEX IF NOT EXISTS conversation_messages_batch_idx
  ON conversation_messages (batch_id);

CREATE INDEX IF NOT EXISTS conversation_messages_session_ts_idx
  ON conversation_messages (tenant_id, namespace, session_id, message_ts ASC);

CREATE INDEX IF NOT EXISTS conversation_messages_pending_idx
  ON conversation_messages (tenant_id, extraction_status, created_at ASC);

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS valid_from timestamptz,
  ADD COLUMN IF NOT EXISTS valid_to timestamptz,
  ADD COLUMN IF NOT EXISTS ingested_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS supersedes_id uuid REFERENCES memories(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS superseded_by_id uuid REFERENCES memories(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS speaker text,
  ADD COLUMN IF NOT EXISTS category text,
  ADD COLUMN IF NOT EXISTS confidence double precision CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  ADD COLUMN IF NOT EXISTS source_message_id uuid REFERENCES conversation_messages(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS content_hash text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'memories_valid_window' AND conrelid = 'memories'::regclass
  ) THEN
    ALTER TABLE memories
      ADD CONSTRAINT memories_valid_window
      CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS memories_bitemporal_idx
  ON memories (tenant_id, namespace, valid_from, valid_to);

CREATE INDEX IF NOT EXISTS memories_supersedes_idx
  ON memories (supersedes_id) WHERE supersedes_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS memories_superseded_by_idx
  ON memories (superseded_by_id) WHERE superseded_by_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS memories_content_hash_idx
  ON memories (tenant_id, namespace, content_hash) WHERE content_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS memories_active_idx
  ON memories (tenant_id, namespace, updated_at DESC) WHERE valid_to IS NULL;

CREATE INDEX IF NOT EXISTS memories_source_msg_idx
  ON memories (source_message_id) WHERE source_message_id IS NOT NULL;
