# memory-server

A persistent memory service for AI agents. An agent writes facts ("the user is vegetarian") or ingests conversation turns, and later recalls what matters ("what should I recommend for dinner?") across sessions, tools, and users with bitemporal history, calibrated abstention, and tenant-isolated governance.

**Stack:** TypeScript (Node 22) · PostgreSQL + pgvector · Fastify · official MCP SDK · TypeScript & Python SDKs · `@memory/eval`

```
 Agent / Claude Code / Cursor / your app
     │  @memory/sdk · memory_sdk (Python)       MCP client (Streamable HTTP)
     ▼
 ┌────────────────────────────── api (Fastify) ────────────────────────────────┐
 │ auth (hashed/expiring keys, scopes) · trust quarantine · rate limit · zod   │
 │ /v1/memories · /v1/conversations/messages · /v1/search · /v1/context · /mcp │
 │ /v1/forget · /v1/export · /v1/audit · /v1/keys/rotate · /metrics            │
 └───────────────┬─────────────────────────────────────────────────────────────┘
                 │ RLS-scoped SQL (memory_app / app.tenant_id)   ┌───────────────────┐
                 ▼                                               │ embedding & LLM   │
 ┌─────────── PostgreSQL + pgvector ───────────┐    NOTIFY       │ (OpenAI-compat.   │
 │ memories (bitemporal) · memory_terms (BM25) │ ──────────────► │  or offline fake) │
 │ conversation_messages · audit_logs (opaque) │                 └────────▲──────────┘
 └──────────────────▲──────────────────────────┘                          │ batched
                    │ claim FOR UPDATE SKIP LOCKED                        │
                    └───────────────────────── worker ────────────────────┘
                          embed · extract · expire/retention sweep · dead-letter
```

## Quick start

### Docker (recommended)

```bash
cp .env.example .env          # set EMBEDDING_API_KEY / LLM_API_KEY (or use Ollama / local) and POSTGRES_PASSWORD
docker compose up -d --build  # db + migrations + api + worker
docker compose run --rm cli create-key --tenant acme   # prints an API key ONCE
curl localhost:8788/readyz
```

### Local development

```bash
# needs a Postgres with the pgvector extension, e.g.:
docker run -d --name pg -p 5432:5432 -e POSTGRES_PASSWORD=postgres pgvector/pgvector:pg17
createdb -h localhost -U postgres memory

npm install
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/memory
export EMBEDDING_PROVIDER=hash EMBEDDING_DIM=64        # offline stand-in; use a real model for real use
export LLM_PROVIDER=fake                               # offline deterministic extractor; set LLM_API_KEY for OpenAI-compatible
npm run migrate
npm run create-key -- --tenant acme
npm run dev:api        # terminal 1
npm run dev:worker     # terminal 2
npm test               # needs a superuser Postgres at TEST_ADMIN_DATABASE_URL (default postgres@127.0.0.1)
```

## Using it

### TypeScript SDK (`@memory/sdk`)

```ts
import { MemoryClient, MemoryConflictError } from "@memory/sdk";

const memory = new MemoryClient({ baseUrl: "http://localhost:8788", apiKey: process.env.MEMORY_KEY! });

// Save directly with provenance (`source`) and optional bitemporal bounds.
const { memory: m } = await memory.put({
  namespace: "user-42", key: "diet",
  text: "The user is vegetarian", source: "chat:2026-12-11",
});

// Ingest raw conversation messages for async LLM fact extraction + bitemporal supersession.
const batch = await memory.ingestMessages({
  namespace: "user-42",
  sessionId: "sess-1",
  messages: [{ messageId: "m1", role: "user", content: "I moved to Seattle last Friday.", timestamp: "2026-12-11T10:00:00Z" }],
});

// Multi-signal search + calibrated abstention + token-budgeted chronological context assembly.
const res = await memory.assembleContext({
  namespace: "user-42",
  query: "restaurant recommendations?",
  tokenBudget: 2000,
  asOf: "2026-12-12T00:00:00Z",
});

// Update safely with optimistic concurrency control.
try {
  await memory.put({ namespace: "user-42", key: "diet", text: "Now vegan", source: "chat:2026-12-20", expectedRevision: m.revision });
} catch (e) {
  if (e instanceof MemoryConflictError) console.log("someone changed it; now at revision", e.currentRevision);
}

// Governance: forget with zero residue, export, audit, and key rotation.
await memory.forget({ namespace: "user-42", query: "moved to Seattle" });
```

### Python SDK (`packages/python-sdk`)

Zero-dependency sync (`MemoryClient`) and async (`AsyncMemoryClient`) clients with `Retry-After` + jittered retries, automatic `Idempotency-Key`, and full M1 endpoint coverage (`put`, `get`, `list`, `iterate`, `history`, `delete`, `delete_namespace`, `search`, `ingest_messages`, `get_ingest_batch`, `forget`, `export_data`, `query_audit`, `rotate_key`):

```python
from memory_sdk import MemoryClient

with MemoryClient(base_url="http://localhost:8788", api_key="mk_...") as client:
    client.ingest_messages(
        namespace="user-42",
        session_id="sess-1",
        messages=[{"messageId": "m1", "role": "user", "content": "I prefer tea.", "timestamp": "2026-12-11T10:00:00Z"}],
    )
    hits = client.search(namespace="user-42", query="drink preference")
```

Run Python SDK tests: `python3 -m unittest discover -s packages/python-sdk/tests -v`.

### REST API (`Authorization: Bearer <key>`)

| Method & path | Purpose |
|---|---|
| `POST /v1/memories` | Create (201) or update (200) with optional `Idempotency-Key`, `validFrom`, `validTo`, `supersedesKey`, `trustLevel`, scopes. |
| `GET /v1/memories?namespace=&limit=&after=` | List memories with keyset pagination (`nextCursor`). |
| `GET /v1/memories/:ns/:key` · `/history` | Read one memory or all revisions. |
| `DELETE /v1/memories/:ns/:key` · `DELETE /v1/namespaces/:ns` | Hard delete one memory or an entire namespace (history cascades). |
| `POST /v1/conversations/messages` | Batch-ingest messages (`202 Accepted` `{ batchId, accepted, deduped, status }`); idempotent per `(tenant, namespace, sessionId, messageId)`; enforces `429` + `Retry-After`. |
| `GET /v1/ingest/batches/:batchId` | Inspect async extraction batch progress and counts. |
| `POST /v1/search` | Multi-signal search (pgvector + Okapi BM25 + entity + recency + temporal) with `asOf`, `timeRange`, `weights`, `filters`, `abstentionThreshold`, `explain`, `includeQuarantined`. |
| `POST /v1/context` | Token-budgeted, chronologically ordered context assembly with provenance & `[valid: ...]` annotations. |
| `POST /v1/forget` | Delete by `key`, `query`, `userId`, or `namespace` (with `dryRun` preview), cascading across revisions, derived artifacts, idempotency keys, jobs, and raw messages. |
| `GET /v1/export` | Export tenant/namespace/user memories, revisions, conversation messages, derived artifacts, and audit summary. |
| `GET /v1/audit` | Query immutable, opaque-reference (PII-free) audit log with cursor pagination. |
| `POST /v1/keys/rotate` | Rotate an active API key with configurable grace window (`expiresPreviousInSeconds`). |
| `GET /v1/entities` · `GET /v1/entities/:id` | List canonical entities or inspect entity profile, aliases, and linked memories. |
| `POST /v1/entities/:id/merge` · `/split` | Merge duplicate entities or revert/split an entity with full link restoration. |
| `POST /v1/summaries/consolidate` · `GET /v1/summaries` | Consolidate or list session, user profile, and entity summaries (auto-invalidated on memory edit/delete). |
| `POST /v1/search/why-not` | Diagnose why a memory was or was not retrieved (`included`, `quarantined`, `superseded`, `scope_denied`, etc.). |
| `GET / POST /v1/scopes/grants` · `DELETE /v1/scopes/grants/:id` | Manage fine-grained `user`/`session`/`agent`/`org`/`shared` ACL scope grants. |
| `GET / PUT /v1/quotas` | View or configure tenant plan, memory/token/QPS/spend limits, and PII policy (`allow`, `redact`, `tokenize`). |
| `POST / GET /v1/webhooks` · `DELETE /v1/webhooks/:id` | Manage HMAC-SHA256 signed event webhooks (`X-Memory-Signature`). |
| `POST /v1/import` | Import memories from JSONL, Mem0, or Zep payloads. |
| `GET /dashboard` · `/openapi.json` · `/.well-known/oauth-protected-resource` | Unauthenticated CSP-nonce review/debug UI, OpenAPI 3.1 spec, and RFC 9728 OAuth 2.1 Protected Resource Metadata. |
| `GET /healthz` · `/readyz` · `/metrics` | Unauthenticated liveness, DB readiness, and Prometheus `0.0.4` metrics (RED, queue depth/age, stage histograms). |

Errors are always `{"error": {"code", "message", "details?"}}`. Every response carries `x-request-id`.

### MCP (`POST /mcp`)

Stateless Streamable HTTP MCP endpoint exposing 11 tools with read-only/destructive annotations and untrusted-data framing:
`memory_search` (supports `rerank`, `recentTurns`, `scopes`, `entityIds`), `memory_put`, `memory_get`, `memory_list`, `memory_history`, `memory_delete`, `memory_ingest`, `memory_forget`, `memory_export`, `memory_entities`, `memory_explain`.

```bash
claude mcp add --transport http memory http://localhost:8788/mcp --header "Authorization: Bearer mk_..."
```

### M2 Platform & Intelligence Features

- **Entity Resolution & Consolidation:** Automatic entity extraction/linking (`entities.ts`), reversible merge/split, near-duplicate write deduplication (`DedupeService`), and stale-aware session/profile/entity summaries (`ConsolidationService`).
- **Search Intelligence & Explainability:** Optional cross-encoder reranking (`RERANKER_PROVIDER=none|deterministic|http`, `RERANKER_BASE_URL`, `RERANKER_API_KEY`, `RERANKER_MODEL`, `RERANKER_TIMEOUT_MS`), conversational query rewriting (`rewriteQuery`), natural-language time-intent parsing (`parseTimeIntent`), bounded multi-hop execution (`enableMultiHop`), `why-not` diagnostics, and fine-grained ACL scopes (`ScopeAuthorizer`).
- **Security, Quotas & Platform:** Per-tenant PII policy (`PII_DEFAULT_POLICY`, `PII_HMAC_SECRET`), OAuth 2.1 JWT/JWKS bearer fallback (`OAUTH_ENABLED`, `OAUTH_ISSUER`, `OAUTH_AUDIENCE`, `OAUTH_JWKS_URL`, `OAUTH_HS256_SECRET`, `OAUTH_AUTHORIZATION_SERVER`), quota/spend enforcement (`QUOTAS_ENFORCED`), fair per-tenant worker queueing (`FAIR_QUEUEING`), signed webhooks, importers, and TypeScript/Python framework adapters (`langchain`, `vercel-ai`, `openai-agents`).

## Choosing embedding & LLM models

Memory text is embedded and extracted asynchronously by the **worker**, using OpenAI-compatible `/embeddings` and `/chat/completions` endpoints (or offline `EMBEDDING_PROVIDER=hash` / `LLM_PROVIDER=fake` in dev/CI):

- **Embeddings:** `EMBEDDING_PROVIDER=openai|hash`, `EMBEDDING_BASE_URL`, `EMBEDDING_API_KEY`, `EMBEDDING_MODEL` (default `text-embedding-3-small`), `EMBEDDING_DIM` (default `1536`).
- **Extraction LLM:** `LLM_PROVIDER=openai|fake` (defaults to `openai` when `LLM_API_KEY` is set, otherwise `fake`), `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` (default `gpt-4o-mini`), `LLM_TIMEOUT_MS`, `EXTRACT_BATCH_SIZE`, `EXTRACT_CONCURRENCY`, `INGEST_RATE_LIMIT_PER_MIN`, `INGEST_RAW_RETENTION_DAYS`.

Admin CLI (`npm run cli -w @memory/server -- <command>`):
`migrate`, `create-key`, `revoke-key`, `rotate-key`, `reembed`, `purge-messages`, `consolidate`, `set-quota`, `grant-scope`.

## Evaluation harness (`@memory/eval`)

`@memory/eval` (`packages/eval`) implements benchmark adapters (LongMemEval-S 6-category, LoCoMo non-adversarial, MEME dependency cascades/absence, calibrated abstention, labelled extraction), `no-memory` / `plain-rag` / `full-context` (forbidding silent truncation) / `memory-server` runners, official category-specific judges, SHA-256 response caching, paired McNemar exact tests + 95% Wilson CIs, and Methodology Rules 1–5 CI gates.

```bash
npm run test:eval                   # unit & methodology tests
bash scripts/eval-gate.sh           # deterministic offline CI regression gate
```

## Operations, backup & security

- **Row-Level Security (`D1`):** Migration `005_rls_policies.sql` provisions non-superuser `memory_app` (`NOBYPASSRLS`) and `FORCE ROW LEVEL SECURITY` on all tenant-scoped tables (`app.tenant_id` transaction-local context).
- **Trust & injection defense (`C3`):** Untrusted sources (`web:`, `email:`, etc.) and prompt-injection payloads are quarantined out of default recall and neutralized inside `<memory_data data_only="true">` envelopes.
- **Backup & PITR runbook (`D5`):** See [docs/OPERATIONS_AND_BACKUP.md](docs/OPERATIONS_AND_BACKUP.md) and `scripts/backup-restore-drill.sh` (`RPO <= 5 min`, `RTO <= 1 h`, 30-day backup expiry aligned with `C1`).
