-- Governance, Trust, Audit & Metering schema (C1, C2, C3, D1, D3).
-- Safe to run standalone on top of 001_init.sql or alongside 002/003.

-- C3 / B6: Trust, quarantine, and optional hierarchy scoping columns on memories.
ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS trust_level text NOT NULL DEFAULT 'trusted',
  ADD COLUMN IF NOT EXISTS quarantined_reason text,
  ADD COLUMN IF NOT EXISTS user_id text,
  ADD COLUMN IF NOT EXISTS session_id text,
  ADD COLUMN IF NOT EXISTS agent_id text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'memories_trust_level_check'
      AND conrelid = 'public.memories'::regclass
  ) THEN
    ALTER TABLE memories
      ADD CONSTRAINT memories_trust_level_check
      CHECK (trust_level IN ('trusted', 'untrusted', 'quarantined'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS memories_trust_idx
  ON memories (tenant_id, namespace, trust_level);

CREATE INDEX IF NOT EXISTS memories_user_scope_idx
  ON memories (tenant_id, namespace, user_id)
  WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS memories_session_scope_idx
  ON memories (tenant_id, session_id)
  WHERE session_id IS NOT NULL;

-- D1: Org / project hierarchy on tenants.
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS org_id text,
  ADD COLUMN IF NOT EXISTS project_id text;

CREATE INDEX IF NOT EXISTS tenants_org_project_idx
  ON tenants (org_id, project_id)
  WHERE org_id IS NOT NULL;

-- D1: Key versioning, expiry, and rotation lineage on api_keys.
ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS key_version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS rotated_from_id uuid REFERENCES api_keys(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'api_keys_key_version_check'
      AND conrelid = 'public.api_keys'::regclass
  ) THEN
    ALTER TABLE api_keys
      ADD CONSTRAINT api_keys_key_version_check
      CHECK (key_version >= 1);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS api_keys_expires_idx
  ON api_keys (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS api_keys_rotated_from_idx
  ON api_keys (rotated_from_id)
  WHERE rotated_from_id IS NOT NULL;

-- C1: Derived artifacts (summaries, entity links, etc.) cascade cleanly on memory delete.
CREATE TABLE IF NOT EXISTS derived_artifacts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  namespace  text NOT NULL,
  memory_id  uuid REFERENCES memories(id) ON DELETE CASCADE,
  kind       text NOT NULL,
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS derived_artifacts_tenant_ns_mem_idx
  ON derived_artifacts (tenant_id, namespace, memory_id);

CREATE INDEX IF NOT EXISTS derived_artifacts_memory_idx
  ON derived_artifacts (memory_id)
  WHERE memory_id IS NOT NULL;

-- C2: Immutable append-only audit log storing opaque identifiers only (no raw memory text or PII).
CREATE TABLE IF NOT EXISTS audit_logs (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL,
  key_id        uuid,
  actor         text NOT NULL,
  action        text NOT NULL,
  resource_type text NOT NULL,
  resource_ref  text NOT NULL,
  outcome       text NOT NULL,
  request_id    text,
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb
                  CHECK (jsonb_typeof(metadata) = 'object' AND octet_length(metadata::text) <= 2048),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_logs_tenant_created_idx
  ON audit_logs (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS audit_logs_tenant_action_idx
  ON audit_logs (tenant_id, action, created_at DESC);

CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is immutable and append-only; % is not permitted', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS audit_logs_immutable_trg ON audit_logs;
CREATE TRIGGER audit_logs_immutable_trg
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_log_mutation();

-- D3: Per-tenant usage & cost metering events.
CREATE TABLE IF NOT EXISTS tenant_usage_events (
  id              bigserial PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  operation       text NOT NULL,
  tokens_in       integer NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out      integer NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cost_usd_micros bigint NOT NULL DEFAULT 0 CHECK (cost_usd_micros >= 0),
  latency_ms      integer NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  status          text NOT NULL DEFAULT 'ok',
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tenant_usage_events_tenant_created_idx
  ON tenant_usage_events (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS tenant_usage_events_tenant_op_idx
  ON tenant_usage_events (tenant_id, operation, created_at DESC);
