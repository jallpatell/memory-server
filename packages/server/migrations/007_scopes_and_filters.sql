-- M2 B6: Scopes, ACL grants, and filter indexes on memories.
-- Safe to run standalone on top of 001..005 or alongside 006/008.

CREATE TABLE IF NOT EXISTS scope_grants (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subject_type text NOT NULL CHECK (char_length(subject_type) BETWEEN 1 AND 64),
  subject_id   text NOT NULL CHECK (char_length(subject_id) BETWEEN 1 AND 256),
  scope_type   text NOT NULL CHECK (scope_type IN ('user', 'session', 'agent', 'org', 'shared')),
  scope_id     text NOT NULL CHECK (char_length(scope_id) BETWEEN 1 AND 256),
  permission   text NOT NULL CHECK (permission IN ('read', 'write', 'admin')),
  granted_by   text NOT NULL CHECK (char_length(granted_by) BETWEEN 1 AND 256),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scope_grants_unique UNIQUE (tenant_id, subject_type, subject_id, scope_type, scope_id)
);

CREATE INDEX IF NOT EXISTS scope_grants_subject_idx
  ON scope_grants (tenant_id, subject_type, subject_id);

CREATE INDEX IF NOT EXISTS scope_grants_target_idx
  ON scope_grants (tenant_id, scope_type, scope_id);

-- Filter indexes on memories (guarded for column existence and idempotency).
DO $$
BEGIN
  IF to_regclass('public.memories') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'memories' AND column_name = 'category'
    ) THEN
      CREATE INDEX IF NOT EXISTS memories_filter_category_idx
        ON public.memories (tenant_id, namespace, category);
    END IF;

    IF EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'memories' AND column_name = 'user_id'
    ) THEN
      CREATE INDEX IF NOT EXISTS memories_filter_user_idx
        ON public.memories (tenant_id, namespace, user_id);
    END IF;

    IF EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'memories' AND column_name = 'session_id'
    ) THEN
      CREATE INDEX IF NOT EXISTS memories_filter_session_idx
        ON public.memories (tenant_id, namespace, session_id);
    END IF;

    IF EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'memories' AND column_name = 'agent_id'
    ) THEN
      CREATE INDEX IF NOT EXISTS memories_filter_agent_idx
        ON public.memories (tenant_id, namespace, agent_id);
    END IF;
  END IF;
END $$;

-- Fail-closed Row-Level Security on scope_grants + DML grants to memory_app role.
ALTER TABLE scope_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE scope_grants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON scope_grants;
CREATE POLICY tenant_isolation ON scope_grants
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memory_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.scope_grants TO memory_app;
  END IF;
END $$;
