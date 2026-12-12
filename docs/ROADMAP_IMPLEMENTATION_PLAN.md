# Memory Server — Roadmap Analysis & Implementation Plan

> **Source of truth:** [`Memory Server Roadmap, Features & Benchmark Targets.xlsx`](../Memory%20Server%20Roadmap%2C%20Features%20%26%20Benchmark%20Targets.xlsx) (all 8 active sheets: `Features`, `Summary`, `Accuracy targets`, `Benchmarks to run`, `Targets`, `Reference points`, `Methodology`, `Plan`) and the existing TypeScript monorepo (`packages/sdk`, `packages/server`).
>
> **Status:** Pre-implementation architectural & execution plan. No `.ts` or `.sql` source files are modified by this document.

---

## 1. Prioritized Phase & Feature Scope

The roadmap workbook defines **26 features** (`13 P0`, `11 P1`, `2 P2`) across four groups (`A` Ingestion & extraction, `B` Retrieval, `C` Lifecycle & governance, `D` Platform). This execution run targets **M0 (Harness & Baselines)** and **M1 (all 13 P0 features)**, while establishing clean extension seams for **M2 (P1 ablation-gated features)** and **GA (P2 & scale proof)**.

### 1.1 M0 — Evaluation Harness & Baselines (`H1` / Plan Step 1)
- Build `@memory/eval` (`packages/eval`) before tuning prompts, weights, or retrieval logic.
- Implement:
  - **Plain-RAG baseline** (current `MemoryStore` hybrid vector + `ts_rank_cd` baseline).
  - **Full-context baseline** (stuff full session history into the same answer model, respecting context limits without silent truncation).
  - **Official benchmark adapters & judges**: LongMemEval-S (500 questions, 6 categories with official category-specific judges), LoCoMo (1,540 non-adversarial subset), MEME-style dependency reasoning (cascades & absence), and internal CI deletion/isolation/injection suites.
  - **Statistical & cost rigor**: Paired McNemar exact test, confidence intervals, per-question raw JSONL logs, tokens/query, extraction cost per 1,000 messages, p50/p95 latency, and separate accuracy vs. recall reporting.
- **Exit gate:** Plain-RAG and full-context baselines recorded with fixed answer model and judge; deterministic offline CI smoke suite green.

### 1.2 M1 — Core Memory Quality (`A1–A3`, `B1`, `B4`, `B5` / Plan Step 2)
All six P0 memory-quality capabilities:

| ID | Feature | Priority | Core Requirements & Done Criteria |
|---|---|---|---|
| **A1** | Conversation ingest API | P0 | Accept batched messages with `messageId`, `role`, `content`, `timestamp`, `sessionId`; async processing; idempotent per `(tenant_id, namespace, session_id, message_id)` so batch replays create zero duplicates; `429` responses carry `Retry-After`. |
| **A2** | LLM fact extraction | P0 | One LLM call per batch given messages + top related existing memories returns atomic facts (agent-stated facts included). Each fact retains `speaker`, `category`, `confidence`, and `sourceMessageId`. Meets extraction precision (`>=95%`) and recall (`>=85%`) on hand-labelled sample. |
| **A3** | Bitemporal model | P0 | Store event time (`valid_from`, `valid_to`) separately from ingest time (`ingested_at` / `created_at`). Resolve relative dates (e.g., "last Friday") against message timestamp. Maintain `supersedes` chain (`supersedes_id` / `superseded_by_id`) and support `asOf` queries. Both current and historical facts retained ("Where does the user live now / in 2025?"). |
| **B1** | Multi-signal retrieval | P0 | Replace Postgres `ts_rank_cd` with **true Okapi BM25** (`k1`, `b`, corpus IDF, length normalization). Combine dense vector + BM25 + entity/metadata match + recency/decay + temporal fit with tunable fusion weights. Each signal must demonstrate positive ablation on the harness. |
| **B4** | Calibrated abstention | P0 | Return `abstained: true` / "nothing relevant" when calibrated retrieval confidence falls below threshold; report abstention accuracy alongside LongMemEval-S. |
| **B5** | Context assembly | P0 | Fit caller `tokenBudget`, order selected facts chronologically, dedupe redundant facts, and attach provenance (`source`, `sourceMessageId`) and resolved event dates. Accuracy holds at target within `<= 10k` tokens/query. |

### 1.3 M1 — Platform, Lifecycle & Trust (`C1–C3`, `D1`, `D3`, `D5`, `D6` / Plan Step 3, in parallel)
All seven P0 governance and platform capabilities:

| ID | Feature | Priority | Core Requirements & Done Criteria |
|---|---|---|---|
| **C1** | Complete deletion | P0 | Delete by `(namespace, key)` id, `namespace`, user/entity scope, and query ("forget that I like X"). Propagate deletions across revisions, idempotency keys, vectors, derived summaries/entity links, and query caches. Document backup-expiry policy. Post-delete scans find zero residue. |
| **C2** | Export and audit | P0 | Per-user/namespace complete data export; immutable (append-only) queryable audit log of reads and writes without leaking deleted PII after `C1` purge. |
| **C3** | Trust and poisoning defenses | P0 | Record `trustLevel` per source (`trusted`, `untrusted`, `quarantined`). Quarantine facts extracted from untrusted inputs (web, email) out of default recall. Enforce untrusted-data framing so memories never trigger tool calls. Fixed prompt-injection suite passes with 0 triggered actions. |
| **D1** | Isolation | P0 | PostgreSQL Row-Level Security (`ENABLE` + `FORCE ROW LEVEL SECURITY`) with non-superuser runtime role (`NOBYPASSRLS`), plus org/project/user hierarchy and API key rotation. Cross-tenant fuzz tests find zero leaks. |
| **D3** | Observability | P0 | Prometheus `/metrics`, request/trace correlation, and per-tenant usage telemetry: queue age, embed latency, extract latency, search latency, error rates, and token/cost accounting per tenant. |
| **D5** | Reliability | P0 | Backup & PITR runbook/scripts, rehearsed restore drill verifying `RPO <= 5 min` and `RTO <= 1 h`, zero-downtime migration rules, blue-green re-embedding workflow, and versioned prompts gated by the eval harness. |
| **D6** | Python SDK | P0 | First-class Python client (`packages/python-sdk`) covering REST + retries + idempotency + conflict errors + M1 ingest/search/forget/export APIs, passing the same behavioral parity test suite as `@memory/sdk`. |

### 1.4 Sequential Fit of M2 & GA (Plan Steps 4–6)
1. **Plan Step 4 (M1 Gate Sign-Off):** Run full M1 evaluation on `@memory/eval`, publish config + raw per-question JSONL logs, verify Methodology rules 1–5 and all M1 accuracy, safety, and system latency targets.
2. **Plan Step 5 — M2 (P1 Features, ablation-gated):**
   - Retrieval & Extraction P1s: **B2** Reranker (cross-encoder over top 50–200 candidates; ship iff accuracy gain > latency cost), **B3** Query understanding (rewrites, time-intent parsing, multi-hop decomposition), **A4** Entity layer (canonicalization, aliases/coreference like "my wife" -> "Priya", entity profiles), **A5** Dedupe & consolidation (hash + embedding near-dupe merge, session summaries & user profile jobs), **B6** Scopes & filters (user/session/agent/org/shared ACLs + metadata/time/category/entity filters), **B7** "Why retrieved?" explain mode (per-signal scores & ranks — note: lightweight signal breakdown in `B1` prepares this cleanly).
   - Governance & Platform P1s: **C4** PII controls (detect/redact before storage), **C5** Review dashboard (browse/edit/merge/debug UI), **D2** OAuth 2.1 for MCP (hosted connector UIs), **D4** Quotas, metering, billing (per-plan limits & per-tenant fair queueing), **D7** Integrations (LangChain, Vercel AI SDK, OpenAI Agents, OpenAPI spec, importers, webhooks).
   - **Rule:** Every M2 retrieval/extraction item ships **only** if an ablation on `@memory/eval` proves a statistically meaningful improvement.
3. **Plan Step 6 — GA (P2 Features & Scale Proof):**
   - **A6** Agent/procedural memory (what worked/failed in past tasks) evaluated via STATE-Bench-style task benchmark (memory must improve task success without increasing cost per task).
   - **D8** Self-host and residency (Helm chart, BYO LLM & embedding provider, regional deployment).
   - **Scale Proof:** BEAM (1M and 10M tokens) + **10M memories at 200 sustained search QPS**, using tenant hash-partitioning of `memories` if HNSW scan caps (`hnsw.max_scan_tuples`) require partition-local HNSW indexes (as already documented in `README.md` scaling notes).

---

## 2. Quality Bar, KPI Gates & Benchmark Verification Strategy

Mapped directly to the `.xlsx` sheets (`Accuracy targets`, `Benchmarks to run`, `Targets`, `Reference points`, `Methodology`):

### 2.1 Accuracy & Quality Gates

| Stage / Metric | Target Gate | Reference Points & Notes |
|---|---|---|
| **M0 Baseline** (LongMemEval-S) | Measure & record both Plain-RAG and Full-Context | External refs: Full-context GPT-4o `60.2%`, Zep `71.2%`; independent lean retrieval `83.6% vs 73.2%` (~9.6k tokens). |
| **M1** (LongMemEval-S, 500q) | **>= +10 points** over own full-context baseline at **<= 10,000 tokens/query** | Official category-specific judges (single-session user/assistant/preference, knowledge update, temporal reasoning, multi-session). |
| **M1 Category Sub-gates** | Knowledge-update **>= 85%**; Temporal **>= 75%**; Abstention reported | Accuracy and retrieval recall reported **separately** (retrieving both conflicting facts without temporal ranking must be visible). |
| **M2** (LongMemEval-S, follow-on) | Within **~3 pts** of best published result for same answer model at **<= 7,000 tokens/query**; Knowledge-update **>= 90%**; Temporal **>= 85%** | External vendor refs: Mem0 `94.4%` (<7k tokens), Hindsight `94.6%`. Answer model heavily moves score (`85.2%–94.0%`), hence Rule #1 locks answer model across runs. |
| **LoCoMo** (1,540 non-adversarial) | Measure & track vs Plain-RAG baseline | Penfield Labs audit found 99/1,540 (`6.4%`) answer-key errors; treat deltas `< ~2–3%` as noise floor. Also compare total system cost (academic plain-RAG matched top cluster at `8.4x` lower cost than Mem0). |
| **Dependency Reasoning** (MEME-style) | Measure cascades & absence | Baseline industry ref: ~`3%` cascade, ~`1%` absence across 6 systems. Supersedes chains (`A3`) target strong gains here. |
| **Extraction Precision / Recall** | Precision **>= 95%**, Recall **>= 85%**, Duplicate rate **< 5%**, Supersession flagged **>= 95%** | Measured on hand-labelled conversation extraction set (`packages/eval/datasets/`). |

### 2.2 System, Safety & Cost KPI Gates (`Targets` sheet)

| Category | Metric | Target | Verification Method |
|---|---|---|---|
| **System** | Write acknowledgment | `p95 < 100 ms` | Load benchmark on `POST /v1/memories` and `POST /v1/conversations/messages` |
| **System** | Time until keyword-searchable | `< 1 s` | Integration test asserting immediate BM25 visibility on write commit |
| **System** | Time until embedded | `p95 < 5 s` | Worker benchmark measuring enqueue-to-vector commit latency |
| **System** | Extraction latency (async) | `p95 < 30 s` | Worker benchmark with `FakeLlmProvider` / realistic provider latency |
| **System** | Search latency (cached query embedding) | `p50 < 100 ms`, `p95 < 300 ms` | Search latency suite (ref: Mem0 p50 `0.9–1.1 s` at top-200) |
| **System** | Search latency (hosted embedding call) | `p95 < 600 ms` | Search suite with simulated/live embedding RTT |
| **System** | Search latency (with reranker, M2) | `p95 < 1.2 s` | M2 reranker ablation benchmark |
| **System** | Queue age | `p99 < 30 s` | Prometheus metric `memory_job_queue_age_seconds` |
| **System** | Availability & Backups | `99.9%` uptime; `RPO <= 5 min`, `RTO <= 1 h` | `D5` rehearsed PITR restore drill (`scripts/backup-restore-drill.sh`) |
| **Safety** | Cross-tenant / cross-scope leaks | **Zero** across fuzz tests (CI) | `rls-isolation.test.ts` running under non-superuser `memory_app` role |
| **Safety** | Deletion residue | **Zero** in vectors, summaries, links, caches | `governance.test.ts` post-delete table & cache scan |
| **Safety** | Prompt-injection suite | **Zero** memory-triggered actions | `trust-injection.test.ts` fixed attack corpus against MCP & retrieval |
| **Cost** | Cost reporting | Tokens/query & extraction cost per 1,000 msgs next to every accuracy row | Emitted automatically by `@memory/eval` & tracked per-tenant via `D3` |

### 2.3 Mandatory Methodology Enforcement (Rules 1–5)
1. **Uniform evaluation:** Same answer model and judge across Plain-RAG, Full-Context, M1, and M2 in every comparison table.
2. **No measurement distortion:** Use official category-specific judges; prohibit silent context truncation, home-grown ad-hoc judges for official benchmarks, and full-history leaks.
3. **Reproducibility & significance:** Publish frozen run config + raw per-question JSONL logs; compute McNemar's exact test p-values and confidence intervals for system comparisons.
4. **Decomposed reporting:** Always report retrieval recall separately from answer accuracy, alongside token cost and latency.
5. **CI regression gate:** Offline deterministic eval + safety gate runs in CI on every prompt, model, or retrieval weight change; regressions fail the build.

### 2.4 Offline vs. Live Benchmark Modes
- **Offline CI Mode (zero external network, zero API cost):** Uses `HashEmbedder(64)` + `FakeLlmProvider` + deterministic fixture subsets of LongMemEval-S/LoCoMo/MEME + full extraction/bitemporal/safety suites. Runs on every PR in `vitest` / CI.
- **Live Benchmark Mode (manual / nightly gate):** Uses configured `OpenAICompatibleEmbedder` + `OpenAICompatibleLlmProvider` (real answer model + official LLM judges) against full LongMemEval-S (500q) and LoCoMo (1,540q) datasets, writing immutable run manifests and per-question logs.

---

## 3. Migrations, Contract Extensions & Environment Isolation

### 3.1 Sequential Database Migrations (`packages/server/migrations/`)
`migrate()` in `packages/server/src/db.ts` executes `*.sql` in lexicographical order inside an advisory lock (`727274`), substituting `{{EMBEDDING_DIM}}`. Existing `001_init.sql` remains untouched. New migrations are strictly partitioned by worker and numbered sequentially:

1. **`002_ingest_extraction_bitemporal.sql`** *(Owner: `core-ingest`)*
   - `ingest_batches`: `id`, `tenant_id`, `namespace`, `session_id`, `status` (`queued` | `processing` | `completed` | `partial_failed` | `failed`), `message_count`, `deduped_count`, `error`, `created_at`, `completed_at`.
   - `conversation_messages`: `id`, `tenant_id`, `namespace`, `session_id`, `message_id`, `batch_id` (FK -> `ingest_batches`), `role` (`user` | `assistant` | `system` | `tool`), `content`, `message_ts` (timestamptz), `source`, `trust_level`, `metadata`, `extraction_status` (`pending` | `extracted` | `skipped` | `failed`), `created_at`; `UNIQUE (tenant_id, namespace, session_id, message_id)`.
   - Extend `memories` (all new columns nullable or defaulted for zero-downtime compatibility):
     - Bitemporal & provenance: `valid_from timestamptz`, `valid_to timestamptz`, `ingested_at timestamptz NOT NULL DEFAULT now()`, `supersedes_id uuid REFERENCES memories(id) ON DELETE SET NULL`, `superseded_by_id uuid REFERENCES memories(id) ON DELETE SET NULL`, `speaker text`, `category text`, `confidence double precision CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1))`, `source_message_id uuid REFERENCES conversation_messages(id) ON DELETE SET NULL`, `content_hash text`.
     - Trust & quarantine (schema columns created here or coordinated cleanly — let's put `trust_level text NOT NULL DEFAULT 'trusted' CHECK (trust_level IN ('trusted', 'untrusted', 'quarantined'))`, `quarantined_reason text` in `004_governance_trust_audit.sql` or `002` — keeping trust columns in `004` avoids cross-worker coupling if `002` only adds ingest/extraction/bitemporal columns!).
   - Indexes: `(tenant_id, namespace, valid_from, valid_to)`, `(supersedes_id)`, `(tenant_id, namespace, content_hash)`, partial active index `WHERE valid_to IS NULL`.

2. **`003_bm25_and_retrieval_stats.sql`** *(Owner: `retrieval-api`)*
   - `bm25_namespace_stats`: `(tenant_id, namespace)` primary key, `doc_count bigint NOT NULL DEFAULT 0`, `total_doc_len bigint NOT NULL DEFAULT 0`, `updated_at timestamptz`.
   - `memory_terms`: `(memory_id uuid REFERENCES memories(id) ON DELETE CASCADE, tenant_id uuid, namespace text, term text, tf integer NOT NULL, PRIMARY KEY (memory_id, term))`, plus `doc_len integer NOT NULL DEFAULT 0` on `memories`.
   - Postgres trigger / transactional maintenance function on `memories` (`INSERT`, `UPDATE OF text`, `DELETE`) that tokenizes/stems using the same Postgres `english` text search dictionary (`tsvector_to_array` / `to_tsvector`) and keeps `memory_terms` + `bm25_namespace_stats` strictly consistent inside the write transaction—even for existing rows backfilled during migration!
   - Index on `memory_terms (tenant_id, namespace, term) INCLUDE (memory_id, tf)`.

3. **`004_governance_trust_audit.sql`** *(Owner: `platform-trust`)*
   - Add trust columns to `memories`: `trust_level text NOT NULL DEFAULT 'trusted' CHECK (trust_level IN ('trusted', 'untrusted', 'quarantined'))`, `quarantined_reason text`, plus optional scoping/hierarchy columns `user_id text`, `session_id text`, `agent_id text`.
   - Extend `tenants` / `api_keys` for hierarchy & rotation: `org_id text`, `project_id text` on `tenants`; `key_version integer NOT NULL DEFAULT 1`, `expires_at timestamptz`, `rotated_from_id uuid REFERENCES api_keys(id) ON DELETE SET NULL` on `api_keys`.
   - `derived_artifacts`: `(id, tenant_id, namespace, memory_id REFERENCES memories(id) ON DELETE CASCADE, kind, payload, created_at)` so any future summaries/entity links have cascade guarantees for `C1`.
   - `audit_logs`: `(id bigserial PRIMARY KEY, tenant_id uuid NOT NULL, key_id uuid, actor text NOT NULL, action text NOT NULL, resource_type text NOT NULL, resource_ref text NOT NULL, outcome text NOT NULL, request_id text, metadata jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now())`. **Design invariant:** `audit_logs` stores **no raw memory text or PII**; a `BEFORE UPDATE OR DELETE` trigger raises an exception so the log is immutable (`C2`) while `C1` post-delete scans find zero memory/PII residue.
   - `tenant_usage_events`: `(id bigserial, tenant_id, operation, tokens_in, tokens_out, cost_usd_micros, latency_ms, status, created_at)` for `D3` per-tenant metering & cost reporting.

4. **`005_rls_policies.sql`** *(Owner: `platform-trust` — runs LAST)*
   - Create/ensure non-superuser role `memory_app` (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`) with `SELECT, INSERT, UPDATE, DELETE` grants on all application tables and sequence `USAGE`.
   - Enable and **FORCE** Row-Level Security (`ALTER TABLE ... ENABLE ROW LEVEL SECURITY; ALTER TABLE ... FORCE ROW LEVEL SECURITY;`) on all tenant-scoped tables: `memories`, `memory_revisions` (via `memories` join or `tenant_id`), `idempotency_keys`, `ingest_batches`, `conversation_messages`, `bm25_namespace_stats`, `memory_terms`, `derived_artifacts`, `audit_logs`, `tenant_usage_events`.
   - Policy predicate (fail-closed): `tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid`. When `app.tenant_id` is unset or empty, `NULLIF` yields `NULL` and **zero rows** are visible or writable.

### 3.2 API, MCP & SDK Contract Extensions (Backwards-Compatible)

All existing `v1` endpoints, MCP tools, and `@memory/sdk` methods keep their existing signatures and defaults. New fields are strictly optional.

- **REST API Extensions:**
  - `POST /v1/conversations/messages` -> `{ namespace, sessionId, messages: [{ messageId, role, content, timestamp, source?, trustLevel?, metadata? }], extract?: boolean }` -> `202 Accepted` `{ batchId, accepted, deduped, status }`. Enforces rate limits with `Retry-After` on `429`.
  - `GET /v1/ingest/batches/:batchId` -> `{ batch: { id, status, messageCount, dedupedCount, extractedCount, error, createdAt, completedAt } }`.
  - `POST /v1/memories` -> optional `validFrom`, `validTo`, `supersedesKey`, `speaker`, `category`, `confidence`, `trustLevel`, `userId`, `sessionId`, `agentId`.
  - `POST /v1/search` -> optional `asOf` (ISO timestamp), `timeRange` (`{ from?, to? }`), `weights` (`{ vector?, bm25?, entity?, recency?, temporal? }`), `tokenBudget`, `assembleContext`, `abstentionThreshold`, `includeQuarantined`, `explain`, `filters` (`{ category?, speaker?, trustLevel?, metadata? }`). Response adds `abstained: boolean`, `abstentionReason?: string`, `context?: { text, tokensUsed, items: [...] }`, `hits[].signals?: { vector, bm25, entity, recency, temporal }`.
  - `POST /v1/forget` -> `{ namespace, query?, key?, userId?, dryRun? }` -> `{ deletedCount, keys, derivedCleaned }`.
  - `GET /v1/export?namespace=...&userId=...` -> complete JSON export (memories, revisions, conversation messages, derived artifacts, audit event summary).
  - `GET /v1/audit?action=&from=&to=&limit=&after=` -> queryable audit log for the authenticated tenant.
  - `POST /v1/keys/rotate` -> rotate current or target API key (`{ keyId?, expiresPreviousInSeconds? }`).
  - `GET /metrics` -> Prometheus exposition endpoint.
- **MCP Tool Extensions (`packages/server/src/mcp.ts`):**
  - Extend `memory_search` with `asOf`, `tokenBudget`, `assembleContext`, `explain`; honor quarantine (`quarantined` hidden by default) and abstention (`abstained: true`); keep untrusted-data framing warning.
  - Extend `memory_put` with `validFrom`, `validTo`, `category`, `trustLevel`.
  - Add `memory_ingest`, `memory_forget`, `memory_export`.
- **SDKs:**
  - `@memory/sdk` (`packages/sdk/src/index.ts`): add `ingestMessages()`, `getIngestBatch()`, `forget()`, `exportData()`, `queryAudit()`, `rotateKey()`, plus optional new fields on `PutInput`, `SearchInput`, `SearchResult`, `Memory`.
  - `packages/python-sdk`: async & sync Python clients (`MemoryClient` / `AsyncMemoryClient`) with `put`, `get`, `list`, `iterate`, `history`, `delete`, `delete_namespace`, `search`, `ingest_messages`, `get_ingest_batch`, `forget`, `export_data`, `query_audit`, typed `MemoryApiError`/`MemoryConflictError`, retry with `Retry-After` + jitter, and automatic `Idempotency-Key`.

### 3.3 Isolation Rules for Local Running Server & Tests
- **Never disrupt `127.0.0.1:8788`:** The currently running API/worker uses database `memory` with `.env` (`EMBEDDING_PROVIDER=hash`, `EMBEDDING_DIM=64`). Workers and tests must **never** connect to `memory`, drop/alter `memory`, or bind port `8788`.
- **Test DB & Ephemeral Ports:** All tests use `TEST_DATABASE_URL` (`memory_test`, initialized by `packages/server/test/global-setup.ts` using `TEST_DIM = 64`) and Fastify `port: 0` (`startServer()`).
- **RLS Test Role:** `global-setup.ts` / `005_rls_policies.sql` configures the `memory_app` (`NOBYPASSRLS`) role; RLS and tenant-isolation tests must assert queries execute as `memory_app` (never as `postgres` superuser) so RLS enforcement is genuinely exercised.
- **Schema compatibility:** All new migrations (`002`–`005`) must use `{{EMBEDDING_DIM}}` cleanly if referencing vectors (or avoid hardcoding `1536`) so both `EMBEDDING_DIM=64` (local dev/tests) and `EMBEDDING_DIM=1536` (prod/eval) migrate identically.

---

## 4. Parallel Worker File-Ownership Matrix

To allow the 4 upcoming workers (`eval-harness`, `core-ingest`, `retrieval-api`, `platform-trust`) to execute in parallel with **zero overlapping file edits**, new features are decomposed into self-contained modules and Fastify route plugins.

### 4.1 Disjoint Ownership Table

| Worker | Owned Files (Exclusive Write Access) | Must NOT Touch |
|---|---|---|
| **`eval-harness`** | `packages/eval/package.json`, `packages/eval/tsconfig.json`, `packages/eval/src/**` (datasets, plain-rag & full-context runners, judges, McNemar stats, cost/latency reporter, CLI), `packages/eval/datasets/**` (offline fixtures), `packages/eval/test/**`, `scripts/eval-gate.sh`, `.github/workflows/eval-gate.yml` | Any file in `packages/server/**`, `packages/sdk/**`, `packages/python-sdk/**`, root `package.json`, `vitest.config.ts` |
| **`core-ingest`** | `packages/server/migrations/002_ingest_extraction_bitemporal.sql`, `packages/server/src/llm.ts`, `packages/server/src/ingest.ts`, `packages/server/src/extraction.ts`, `packages/server/src/bitemporal.ts`, `packages/server/src/routes/ingest.ts`, `packages/server/test/ingest.test.ts`, `packages/server/test/extraction.test.ts`, `packages/server/test/bitemporal.test.ts` | `003..005` migrations, `store.ts`, `bm25.ts`, `retrieval.ts`, `governance.ts`, `trust.ts`, `rls.ts`, `metrics.ts`, `http.ts`, `mcp.ts`, `config.ts`, `worker.ts`, `packages/sdk/**`, `packages/eval/**` |
| **`retrieval-api`** | `packages/server/migrations/003_bm25_and_retrieval_stats.sql`, `packages/server/src/bm25.ts`, `packages/server/src/retrieval.ts`, `packages/server/src/store.ts`, `packages/server/src/schemas.ts`, `packages/server/src/routes/search.ts`, `packages/server/src/mcp.ts`, `packages/sdk/src/index.ts`, `packages/server/test/bm25.test.ts`, `packages/server/test/retrieval.test.ts`, `packages/server/test/abstention-context.test.ts` | `002`, `004`, `005` migrations, `llm.ts`, `ingest.ts`, `extraction.ts`, `governance.ts`, `trust.ts`, `rls.ts`, `metrics.ts`, `http.ts`, `config.ts`, `worker.ts`, `packages/eval/**`, `packages/python-sdk/**` |
| **`platform-trust`** | `packages/server/migrations/004_governance_trust_audit.sql`, `packages/server/migrations/005_rls_policies.sql`, `packages/server/src/governance.ts`, `packages/server/src/trust.ts`, `packages/server/src/rls.ts`, `packages/server/src/metrics.ts`, `packages/server/src/routes/governance.ts`, `packages/python-sdk/**`, `docs/OPERATIONS_AND_BACKUP.md`, `scripts/backup-restore-drill.sh`, `packages/server/test/governance.test.ts`, `packages/server/test/trust-injection.test.ts`, `packages/server/test/rls-isolation.test.ts`, `packages/server/test/metrics.test.ts` | `002`, `003` migrations, `store.ts`, `schemas.ts`, `bm25.ts`, `retrieval.ts`, `ingest.ts`, `extraction.ts`, `http.ts`, `mcp.ts`, `config.ts`, `worker.ts`, `packages/sdk/**`, `packages/eval/**` |
| **Integration / Wiring Pass** *(Coordinator or designated single integrator after parallel workers finish)* | `package.json`, `vitest.config.ts`, `packages/server/src/config.ts`, `packages/server/src/db.ts`, `packages/server/src/auth.ts`, `packages/server/src/http.ts`, `packages/server/src/worker.ts`, `packages/server/src/cli.ts`, `packages/server/src/main.ts`, `packages/server/test/global-setup.ts`, `packages/server/test/helpers.ts`, `README.md` | Feature internals (consumes exported modules, Fastify route plugins, and worker handlers via typed interfaces) |

### 4.2 Interface Contracts Between Parallel Workers
To prevent drift while editing disjoint files, workers build against these shared contracts:
1. **Cross-service data access (`core-ingest` & `platform-trust` -> `store.ts`):**
   - `core-ingest` (`extraction.ts`) writes extracted facts either via a clean `MemoryStore.put()` call or a typed `FactWriter` interface (`putExtractedFact(principal, fact)`), and reads top-k related memories via `SearchProvider.search()`. Until the wiring pass, `extraction.ts` accepts `{ searchMemories, upsertMemory }` dependencies so it compiles and tests standalone against `002` + `store.ts` or test mocks.
   - `platform-trust` (`governance.ts`, `trust.ts`, `rls.ts`) exposes:
     - `AuditRecorder.record(txOrPool, event)`
     - `TrustEvaluator.classify(source, text, declaredTrustLevel)`
     - `withTenantTx(pool, tenantId, fn)` (using `SET LOCAL app.tenant_id`)
     - `ForgetService.forgetByQuery(principal, input)`
   - `retrieval-api` (`retrieval.ts`, `store.ts`) uses optional dependency injection (`audit?: AuditRecorder`, `metrics?: MetricsRegistry`, `withTenant?: TenantTxRunner`) with safe no-op fallbacks when omitted, so all `retrieval-api` unit/integration tests pass immediately in isolation and wire seamlessly in the integration pass.
2. **Migration SQL independence:**
   - `002` alters `memories` for bitemporal/extraction columns; `003` reads `memories(id, tenant_id, namespace, text)` for BM25 triggers; `004` alters `memories` for `trust_level`/`quarantined_reason`/`user_id`/`session_id`/`agent_id`; `005` enables RLS on all tables from `001..004`. None of `002..004` modify each other's columns or tables.
   - During isolated worker testing before integration, each worker's tests can apply `001`..its own migration (or run against the full `001..005` once all migrations land). Note: `005_rls_policies.sql` must run after `002`, `003`, `004` exist so `ALTER TABLE ingest_batches ...` etc. succeed.
3. **Auth & `Principal` extension:**
   - `Principal` (`tenantId`, `keyId`, `keyName`, `scopes`) stays backwards-compatible; `orgId`, `projectId`, `userId` are optional properties added during the wiring pass in `auth.ts`.

---

## 5. Key Risks & Architectural Decisions

### 5.1 True BM25 Strategy: Pure-Postgres Okapi BM25 vs. External Engine
- **Why not `ts_rank_cd`:** Postgres `ts_rank_cd` computes cover-density proximity without global/namespace IDF, term-frequency saturation (`k1`), or length normalization (`b`). The `Features` sheet explicitly states: *"Postgres ts_rank_cd is not BM25, so swap it."*
- **Why not an external engine (Elasticsearch / OpenSearch / Tantivy sidecar) or `pg_search`:**
  - An external search index breaks the transactional outbox guarantee (`memories` + `bm25` index would drift on crashes), complicates `D1` RLS isolation, and creates delete-residue hazards (`C1`).
  - ParadeDB `pg_search` provides BM25 inside Postgres, but requires a custom Rust extension unavailable on standard macOS Postgres 18.7 (`pgvector 0.8.7`) and hosted managed Postgres providers.
- **Decision:** Implement **native transactional Okapi BM25 in Postgres** (`bm25_namespace_stats` + `memory_terms` maintained via SQL trigger on `memories` using `to_tsvector('english', text)` tokens).
  - Formula per term $t$ in document $d$ within `(tenant_id, namespace)`:
    $$\text{IDF}(t) = \ln\left(1 + \frac{N - df(t) + 0.5}{df(t) + 0.5}\right), \quad \text{score}(d, q) = \sum_{t \in q} \text{IDF}(t) \cdot \frac{tf(t,d)\cdot(k_1 + 1)}{tf(t,d) + k_1 \cdot \left(1 - b + b \cdot \frac{|d|}{\text{avgdl}}\right)}$$
  - Keeps keyword search **< 1 s** (in fact immediate upon transaction commit), respects `D1` RLS and `C1` `ON DELETE CASCADE`, requires zero new infra, and can sit behind a `Bm25Backend` interface if `pg_search` is ever adopted optionally in Docker.
  - **Risk & Mitigation:** Write amplification on `memory_terms` for very high write rates; mitigated by capping term extraction to normalized lexemes (`max 8,000 chars` already bounded by `LIMITS.text`) and batching trigger updates cleanly.

### 5.2 LLM Provider Abstraction & Offline Determinism
- **Decision:** Introduce `LlmProvider` in `packages/server/src/llm.ts` mirroring `embedding.ts`:
  - `OpenAICompatibleLlmProvider`: calls `POST {LLM_BASE_URL}/chat/completions` (supports OpenAI, LiteLLM, vLLM, Ollama), enforces structured JSON response parsing with Zod validation, propagates `429` + `Retry-After` as retryable errors, and records `tokensIn`, `tokensOut`, `model`, `promptVersion`, and `latencyMs`.
  - `FakeLlmProvider`: deterministic rule/fixture-based extractor & judge for offline CI and unit tests (zero network calls, deterministic relative-date & supersession test fixtures).
- **Risk & Mitigation:** LLM extraction drift or silent regressions when prompts/models change -> lock prompt templates (`EXTRACTION_PROMPT_VERSION`) in versioned constants and enforce Methodology Rule #5 (CI eval gate on any prompt/model change).

### 5.3 PostgreSQL Row-Level Security (`D1`) & Connection Role Pitfalls
- **Risk:** In PostgreSQL, table owners and `SUPERUSER` roles **bypass RLS automatically**, even with `ENABLE ROW LEVEL SECURITY`. If tests or the server connect as `postgres` (as `TEST_DATABASE_URL` currently does), RLS policies appear to exist but do not enforce isolation!
- **Decision:**
  - `005_rls_policies.sql` creates a least-privilege non-superuser role `memory_app` (`NOBYPASSRLS`) and applies `FORCE ROW LEVEL SECURITY` to every tenant-scoped table.
  - Tenant-facing API/MCP queries execute inside `withTenantTx(pool, principal.tenantId, fn)` which sets `SELECT set_config('app.tenant_id', $1, true)` (transaction-local) under the `memory_app` pool.
  - Background workers (`embed`, `extract`, `sweepExpired`) use a separate `DATABASE_ADMIN_URL` / owner pool (or iterate tenants with `set_config`), while `rls-isolation.test.ts` explicitly verifies `SELECT current_user` is `memory_app`, `rolbypassrls = false`, and queries with unset or mismatched `app.tenant_id` return **0 rows** across fuzz iterations.

### 5.4 HNSW Filtering, Bitemporal Queries & Scale
- **Risk:** As documented in `README.md`, pgvector HNSW scans globally and filters afterward, hitting `hnsw.max_scan_tuples` (default 20,000) under crowded tenants or selective predicates (`valid_to IS NULL`, `quarantined = false`, `asOf`).
- **Decision:**
  - Create partial HNSW index for active, non-quarantined memories (`WHERE embedding IS NOT NULL AND valid_to IS NULL AND trust_level <> 'quarantined'`) so current-time searches avoid scanning superseded or quarantined rows.
  - Retain `hnsw.iterative_scan = relaxed_order` and widen `ef_search` as `store.ts` already does, with BM25 as a selective tenant-indexed backstop.
  - Plan hash-partitioning of `memories` by `tenant_id` ahead of GA's 10M-memory scale proof (`Plan` Step 6).

### 5.5 Trust Quarantine (`C3`) vs. Retrieval & Complete Deletion (`C1`) vs. Immutable Audit (`C2`)
- **Trust Quarantine (`C3`):** Untrusted sources (`web:*`, `email:*`, or explicit `trustLevel: "untrusted"`) are scanned/quarantined (`trust_level = 'quarantined'`) and excluded from default `search()` and MCP recall unless explicitly requested (`includeQuarantined: true`). MCP tool responses wrap recalled text as untrusted data and strip/reject any tool-call-like directives in injection tests.
- **Deletion vs. Immutable Audit (`C1` vs. `C2`):** `audit_logs` are immutable (`UPDATE`/`DELETE` blocked by trigger + role grants), which would conflict with `C1` zero-residue scans if `audit_logs` stored memory text, keys, or PII. Therefore, `audit_logs` **must only record opaque identifiers** (`tenant_id`, `key_id`, `action`, `resource_type`, hashed `resource_ref`, `request_id`, `timestamp`, `outcome`), guaranteeing both an immutable compliance trail (`C2`) and zero memory/PII residue post-deletion (`C1`).

### 5.6 Bitemporal Resolution & Conflicting Facts
- **Risk:** Reference point #15 notes that systems often retrieve both conflicting facts yet fail to rank or frame them by time.
- **Decision:** `A2` + `A3` store both the old fact (`valid_to` set to new fact's `valid_from`, `superseded_by_id` linked) and the new fact (`supersedes_id` linked). Default current-time retrieval favors active (`valid_to IS NULL`) facts via temporal-fit scoring while `asOf` / `timeRange` queries filter `valid_from <= asOf AND (valid_to IS NULL OR valid_to > asOf)`. Context assembly (`B5`) formats explicit `[valid: YYYY-MM-DD..present|YYYY-MM-DD]` annotations so the answer model never confuses historical vs. current state.
