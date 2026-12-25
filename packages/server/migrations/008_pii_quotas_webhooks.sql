-- M2 Platform P1 schema: PII policy, tenant quotas, fair job queueing, and webhooks (C4, D4, D7).
-- Safe to run on top of 001..005 or 001..007.

-- D4 & C4: Per-tenant plan, quotas, spend caps, and PII storage policy.
CREATE TABLE IF NOT EXISTS tenant_quotas (
  tenant_id            uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  plan_name            text NOT NULL DEFAULT 'free',
  max_memories         integer NOT NULL DEFAULT 100000 CHECK (max_memories >= 0),
  max_monthly_tokens   bigint NOT NULL DEFAULT 5000000 CHECK (max_monthly_tokens >= 0),
  max_qps              integer NOT NULL DEFAULT 20 CHECK (max_qps >= 0),
  llm_spend_cap_micros bigint NOT NULL DEFAULT 50000000 CHECK (llm_spend_cap_micros >= 0),
  pii_policy           text NOT NULL DEFAULT 'allow' CHECK (pii_policy IN ('allow', 'redact', 'tokenize')),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

-- D7: Tenant-registered signed webhooks.
CREATE TABLE IF NOT EXISTS webhooks (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  url        text NOT NULL,
  secret     text NOT NULL,
  events     text[] NOT NULL,
  enabled    boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS webhooks_tenant_enabled_idx
  ON webhooks (tenant_id, enabled);

-- D7: Webhook delivery log & retry tracking.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id           bigserial PRIMARY KEY,
  webhook_id   uuid NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  tenant_id    uuid NOT NULL,
  event        text NOT NULL,
  payload      jsonb NOT NULL,
  status       text NOT NULL,
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);

CREATE INDEX IF NOT EXISTS webhook_deliveries_tenant_created_idx
  ON webhook_deliveries (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook_created_idx
  ON webhook_deliveries (webhook_id, created_at DESC, id DESC);

-- D4: Extend jobs for per-tenant fair queueing & priority scheduling.
ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS tenant_id uuid,
  ADD COLUMN IF NOT EXISTS priority integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS jobs_fair_claim_idx
  ON jobs (queue, status, tenant_id, run_at);

-- D1: Enable & FORCE Row-Level Security on new tenant-scoped tables (fail-closed).
ALTER TABLE tenant_quotas ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_quotas FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tenant_quotas;
CREATE POLICY tenant_isolation ON tenant_quotas
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE webhooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhooks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON webhooks;
CREATE POLICY tenant_isolation ON webhooks
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_deliveries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON webhook_deliveries;
CREATE POLICY tenant_isolation ON webhook_deliveries
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Grant DML to non-superuser runtime role when present.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memory_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tenant_quotas, webhooks, webhook_deliveries TO memory_app;
    GRANT USAGE, SELECT ON SEQUENCE webhook_deliveries_id_seq TO memory_app;
  END IF;
END $$;
