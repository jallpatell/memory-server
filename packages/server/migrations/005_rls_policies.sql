-- Row-Level Security policies and non-superuser runtime role (D1).
-- Designed to succeed both standalone (001 + 004 + 005) and after full merge (001..005).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memory_app') THEN
    CREATE ROLE memory_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSE
    ALTER ROLE memory_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO memory_app;

-- Non-tenant metadata / auth lookup / queue tables
GRANT SELECT ON TABLE meta, schema_migrations TO memory_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tenants, api_keys, jobs TO memory_app;

-- Tenant-scoped tables from 001 + 004
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  memories,
  memory_revisions,
  idempotency_keys,
  derived_artifacts,
  tenant_usage_events
TO memory_app;

-- audit_logs is append-only: memory_app only receives SELECT + INSERT (trigger also blocks UPDATE/DELETE)
GRANT SELECT, INSERT ON TABLE audit_logs TO memory_app;

-- Sequences (for bigserial tables like jobs, audit_logs, tenant_usage_events)
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO memory_app;

-- Enable & FORCE Row-Level Security on core tenant-scoped tables (fail-closed when app.tenant_id is unset/empty)
ALTER TABLE memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE memories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON memories;
CREATE POLICY tenant_isolation ON memories
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE memory_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_revisions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON memory_revisions;
CREATE POLICY tenant_isolation ON memory_revisions
  FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM memories m
      WHERE m.id = memory_revisions.memory_id
        AND m.tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM memories m
      WHERE m.id = memory_revisions.memory_id
        AND m.tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    )
  );

ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON idempotency_keys;
CREATE POLICY tenant_isolation ON idempotency_keys
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE derived_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE derived_artifacts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON derived_artifacts;
CREATE POLICY tenant_isolation ON derived_artifacts
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON audit_logs;
CREATE POLICY tenant_isolation ON audit_logs
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE tenant_usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_usage_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tenant_usage_events;
CREATE POLICY tenant_isolation ON tenant_usage_events
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Optional 002 / 003 tables: guard with to_regclass so 005 succeeds both standalone and after full merge.
DO $$
DECLARE
  tbl text;
  optional_tables text[] := ARRAY[
    'ingest_batches',
    'conversation_messages',
    'bm25_namespace_stats',
    'memory_terms'
  ];
BEGIN
  FOREACH tbl IN ARRAY optional_tables LOOP
    IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO memory_app', tbl);
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', tbl);
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON public.%I FOR ALL ' ||
        'USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) ' ||
        'WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
        tbl
      );
    END IF;
  END LOOP;
END $$;
