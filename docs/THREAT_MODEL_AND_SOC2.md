# Memory Server — Threat Model & SOC 2 Readiness Checklist

Covers security architecture, STRIDE threat analysis (`X1.3`), and SOC 2 Type I/II control readiness & evidence mapping (`X1.4`).

---

## 1. System Architecture & Trust Boundaries

1. **Boundary A — External Clients / MCP Agents -> API (`packages/server/src/http.ts`)**
   - Terminates TLS (native TLS or reverse proxy/ALB), enforces request body limits (`256 KiB`), per-key/IP rate limiting, and authenticates Bearer API keys (`SHA-256` hashed in `api_keys`) or OAuth 2.1 JWTs (`oauth.ts`).
2. **Boundary B — API & Workers -> PostgreSQL (`packages/server/src/rls.ts`, `005_rls_policies.sql`)**
   - Runtime connections execute as non-superuser role `memory_app` (`NOSUPERUSER NOBYPASSRLS`) with `SET LOCAL app.tenant_id` inside `withTenantTx`. Every tenant-scoped table enforces `ENABLE` + `FORCE ROW LEVEL SECURITY` fail-closed.
3. **Boundary C — Workers & Retrieval -> External Model Providers (`embedding.ts`, `llm.ts`, `reranker.ts`)**
   - Bounded timeouts, spend caps (`llm_spend_cap_micros`), and circuit-breaking fallbacks (BM25 fallback on query embedding timeout; deterministic fallback on reranker failure).
4. **Boundary D — Stored Memories -> Downstream Agent Prompts**
   - Recalled memories are untrusted third-party/historical text; framed explicitly as data (`<memory_context trust="untrusted">`) and never granted tool-execution authority.

---

## 2. STRIDE Threat Model & Mitigations (`X1.3`)

| Category | Threat | Control / Mitigation | Verification Evidence |
|---|---|---|---|
| **Spoofing** | Forged API keys or OAuth JWTs; replay of rotated keys | 256-bit random API keys stored as SHA-256 digest (`api_keys.key_hash`); OAuth 2.1 signature/issuer/audience/scope verification (`oauth.ts`); `rotate-key` enforces grace expiry and cache invalidation. | `packages/server/test/oauth.test.ts`, `packages/server/test/http.test.ts` |
| **Tampering** | Mutation or deletion of audit history; stale concurrent memory overwrites | `audit_logs_immutable_trg` raises exception on `UPDATE`/`DELETE`; `memory_app` granted `SELECT, INSERT` only on `audit_logs`; optimistic concurrency (`expectedRevision`) on `memories`. | `004_governance_trust_audit.sql`, `005_rls_policies.sql`, `packages/server/test/governance.test.ts` |
| **Repudiation** | Unattributed writes, searches, deletions, or key rotations | `AuditRecorder` logs actor, action, opaque `sha256:` `resourceRef`, outcome, and `request_id` on every mutating and read/search operation. | `GET /v1/audit`, `packages/server/test/governance.test.ts` |
| **Info Disclosure (Cross-Tenant / PII)** | Cross-tenant SQL leak; PII leakage in logs, backups, or exports | Fail-closed `FORCE ROW LEVEL SECURITY` across all tenant tables + scope ACL grants (`scope_grants`); zero memory text or keys in logs (`C1.6`); configurable `pii_policy` (`allow`/`redact`/`tokenize`); KMS-encrypted RDS & S3 exports (`deploy/terraform/main.tf`). | `packages/server/test/rls-isolation.test.ts`, `packages/server/test/scopes-explain.test.ts`, `packages/server/test/pii.test.ts` (`SAF-01` = 0 leaks) |
| **Info Disclosure (Incomplete Erasure)** | Deleted user facts surviving in vectors, summaries, caches, or logs | `POST /v1/forget` cascades across `memories`, `memory_revisions`, `derived_artifacts`, `idempotency_keys`, `memory_terms`, `conversation_messages`, `jobs`, rerank caches, and marks `summaries` stale; 30-day backup expiry & restore-reconciliation policy. | `packages/server/test/governance.test.ts` (`SAF-02` = 0 residue), `docs/OPERATIONS_AND_BACKUP.md` |
| **Prompt Injection / Memory Poisoning** | Malicious instructions stored in memories hijacking agent tools | `TrustEvaluator` classifies untrusted/suspicious inputs as `quarantined` (excluded from default retrieval); control-sequence stripping & untrusted-data framing in SDK/MCP outputs (`C3.3`, `C3.5`). | `packages/server/test/trust-injection.test.ts` (`SAF-03` = 0 triggered actions) |
| **Denial of Service** | Flood writes, oversized payloads, or noisy-neighbour starvation | Fastify `BODY_LIMIT_BYTES`, `@fastify/rate-limit`, per-tenant `INGEST_RATE_LIMIT_PER_MIN` (`429 Retry-After`), `tenant_quotas` (`max_memories`, `max_qps`, `llm_spend_cap_micros`), and `FAIR_QUEUEING` weighted worker claiming. | `packages/server/test/quotas-fairqueue.test.ts`, `scripts/load-soak-k6.js` |

### Open Residual Risks & External Review Scope
- **Shared rate-limit store:** Single-instance `@fastify/rate-limit` is in-memory; multi-replica production fleets should configure Redis/Valkey or ingress-level rate limiting alongside `tenant_quotas`.
- **Backup erasure window:** Physical PITR backups retain deleted rows up to 30 days until automatic expiry; operators must replay `memory.forget` erasures after any PITR restore (`docs/OPERATIONS_AND_BACKUP.md` §3).
- **External pentest scope:** Focus external security review on OAuth 2.1 token validation edge cases, `scope_grants` ACL combinations, webhook SSRF protections, and `/dashboard` XSS/CSRF defenses.

---

## 3. SOC 2 Readiness Checklist (`X1.4`)

| TSC Domain | Control ID | Requirement & Implementation | Evidence Artifact | Status |
|---|---|---|---|---|
| **Security (CC6)** | `CC6.1` | Logical access control & least privilege: `memory_app` non-superuser DB role, `FORCE RLS`, scoped API keys (`read`/`write`), OAuth 2.1, Kubernetes `runAsNonRoot` + `drop: [ALL]`. | `005_rls_policies.sql`, `deploy/helm/memory-server/values.yaml`, `rls-isolation.test.ts` | Implemented |
| **Security (CC6)** | `CC6.2` | Credential lifecycle: `create-key`, `revoke-key`, `rotate-key` with grace periods and audit trail. | `cli.ts`, `POST /v1/keys/rotate`, `audit_logs` | Implemented |
| **Security (CC6)** | `CC6.6` | Encryption in transit & at rest: TLS (`TLS_CERT_FILE` / Caddy / ALB), RDS KMS encryption, S3 KMS encryption with public-access block. | `deploy/terraform/main.tf`, `Caddyfile` | Implemented |
| **Security (CC7)** | `CC7.1` | Vulnerability, quality & regression gates in CI before release. | `scripts/eval-gate.sh`, Vitest security suites (`rls-isolation`, `trust-injection`, `pii`) | Implemented |
| **Security (CC7)** | `CC7.2` | Continuous monitoring & anomaly alerting: Prometheus `/metrics`, Grafana SLO dashboard, Alertmanager rules. | `deploy/grafana/memory-server-dashboard.json`, `deploy/grafana/alerts.yml` | Implemented |
| **Security (CC7)** | `CC7.3` | Incident management & on-call process with SEV-1..3 SLAs and status updates. | `docs/INCIDENT_RUNBOOK.md` | Implemented |
| **Change Mgmt (CC8)** | `CC8.1` | Zero-downtime expand/contract migrations under advisory lock + PR review & CI gates. | `docs/OPERATIONS_AND_BACKUP.md` §4, `packages/server/migrations/` | Implemented |
| **Availability (A1)** | `A1.2` | Continuous WAL PITR (`RPO <= 5m`, `RTO <= 60m`) + automated quarterly restore drills. | `scripts/backup-restore-drill.sh`, `deploy/terraform/main.tf` | Implemented |
| **Availability (A1)** | `A1.3` | Capacity & soak verification at 1M/10M scale and 200+ QPS. | `scripts/load-soak-k6.js`, `deploy/postgres/partitioning.sql` | Implemented |
| **Confidentiality & Privacy (C1/P1)** | `C1.1 / P4` | PII detection/redaction/tokenization (`C4`), complete deletion (`POST /v1/forget`), JSONL export (`GET /v1/export`), log scrubbing (`C1.6`). | `packages/server/src/pii.ts`, `governance.ts`, `pii.test.ts` | Implemented |
| **Governance (CC1/CC2)** | `CC1 / CC2` | Organizational policies, employee security training, vendor DPAs, and external auditor engagement. | HR/Compliance repository (external to code repo) | Process / Pre-Audit |
