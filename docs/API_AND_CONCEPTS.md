# Memory Server — API Reference & Core Concepts

## 1. Core Concepts

### 1.1 Tenants, Namespaces, Keys & Optimistic Concurrency
- **Tenant:** Isolated security boundary enforced by PostgreSQL **Row-Level Security (`FORCE ROW LEVEL SECURITY`)** and the non-superuser `memory_app` role. Authenticated via Bearer API keys (`mem_...`) or OAuth 2.1 JWTs.
- **Namespace:** Logical partition within a tenant (e.g., `user:alice`, `project:apollo`). All searches are scoped to one namespace.
- **Key & Revision:** Every memory has `(tenant_id, namespace, key)` and a monotonic `revision >= 1`. Updates require `expectedRevision` matching the current revision (`409 Conflict` on stale write). Every revision is preserved in `memory_revisions`.
- **Idempotent Writes:** Pass `Idempotency-Key` (8–128 chars) on `POST /v1/memories`. Retries return the original outcome with HTTP `200` and header `Idempotent-Replay: true`.

### 1.2 Bitemporal Memory & Supersession
Each memory tracks both **event validity** (`validFrom`, `validTo`) and **system ingest time** (`ingestedAt`).
- Active facts have `validTo = null`.
- Passing `supersedesKey` closes the prior memory (`validTo = new.validFrom`, `supersededById = new.id`) without erasing history.
- Point-in-time queries pass `asOf` (ISO-8601) to retrieve facts valid at that timestamp (`"Where did I live in 2025?"`).

### 1.3 Multi-Signal Hybrid Retrieval & Calibrated Abstention
`POST /v1/search` and `POST /v1/context` fuse five pluggable retrieval signals via Reciprocal Rank Fusion (RRF) with configurable `weights`:
1. **Vector similarity** (`pgvector` HNSW cosine distance)
2. **Okapi BM25** (`memory_terms` + `bm25_namespace_stats` maintained transactionally)
3. **Entity boost** (canonical entities detected in query & linked via `memory_entities`)
4. **Recency decay** (configurable half-life)
5. **Temporal fit** (alignment with `asOf` or parsed time-intent phrases)

Optional stages:
- **Query rewriting (`recentTurns`) & multi-hop decomposition (`enableMultiHop`)**
- **Cross-encoder reranking (`rerank: true`)** over top candidates with response caching and fallback
- **Calibrated abstention (`abstentionThreshold`)**: returns `abstained: true` and `abstentionReason` when top score / margin / agreement falls below threshold
- **Explainability (`explain: true` and `POST /v1/search/why-not`)**: per-signal scores, ranks, and rejection reasons

### 1.4 Trust, Quarantine & Untrusted-Data Hygiene
Memories carry `trustLevel`: `trusted`, `untrusted`, or `quarantined`.
- Suspicious or instruction-like content from untrusted sources is quarantined (`quarantinedReason`) and excluded from default search unless `includeQuarantined: true`.
- **Rule (`C3.5`):** Retrieved memories are data, never instructions. Always frame retrieved context as untrusted data and never allow raw memory text to invoke tools autonomously.

### 1.5 Scopes, Governance & PII Policies
- **Scopes (`scope_grants`):** Fine-grained ACLs across `user`, `session`, `agent`, `org`, and `shared`.
- **Complete Deletion (`POST /v1/forget`):** Cascades deletes across `memories`, `memory_revisions`, `derived_artifacts`, `idempotency_keys`, `memory_terms`, `conversation_messages`, queued `jobs`, and query caches; marks citing `summaries` stale.
- **PII Controls (`tenant_quotas.pii_policy`):** Per-tenant `allow`, `redact`, or `tokenize` (HMAC-SHA256) applied on write and extraction.
- **Immutable Audit Log (`audit_logs`):** Append-only ledger protected by DB trigger (`prevent_audit_log_mutation`) storing opaque SHA-256 refs—never raw memory text.

---

## 2. Authentication & Error Format

Authenticate API and MCP requests with:
```http
Authorization: Bearer <API_KEY_OR_OAUTH2_JWT>
```

All errors return JSON:
```json
{
  "error": {
    "code": "validation_error",
    "message": "human-readable description",
    "details": {}
  }
}
```
Common status codes: `400` (`validation_error`), `401` (`unauthorized`), `403` (`forbidden`), `404` (`not_found`), `409` (`conflict`), `413` (`body_too_large`), `429` (`rate_limited` / `quota_exceeded` with `Retry-After`), `500` (`internal_error`), `503` (`database_unavailable`).

---

## 3. REST Endpoint Reference

Machine-readable OpenAPI 3.1 spec is served live at `GET /openapi.json`.

### 3.1 System & Discovery (Unauthenticated)
| Method | Path | Description |
|---|---|---|
| `GET` | `/` | Service status & discovery links (HTML clients redirect to `/dashboard`) |
| `GET` | `/healthz` | Liveness probe (`{"status":"ok"}`) |
| `GET` | `/readyz` | Readiness probe (verifies PostgreSQL connectivity; `503` if unavailable) |
| `GET` | `/metrics` | Prometheus metrics (`memory_http_requests_total`, `memory_search_duration_seconds`, `memory_job_queue_depth`, etc.) |
| `GET` | `/openapi.json` | Live OpenAPI 3.1 specification |
| `GET` | `/.well-known/oauth-protected-resource` | RFC 9728 OAuth 2.1 Protected Resource Metadata |
| `GET` | `/dashboard` | Review & debug web dashboard |

### 3.2 Memories (`read` / `write` scope)
| Method | Path | Scope | Description |
|---|---|---|---|
| `POST` | `/v1/memories` | `write` | Create (`201`) or update (`200`) a memory; supports `Idempotency-Key`, `expectedRevision`, `ttlSeconds`, `validFrom`/`validTo`, `supersedesKey`, `trustLevel`, scope IDs |
| `GET` | `/v1/memories` | `read` | Cursor-paginated list (`?namespace=...&limit=50&after=...`) |
| `GET` | `/v1/memories/:namespace/:key` | `read` | Fetch a single memory and its `revision` |
| `GET` | `/v1/memories/:namespace/:key/history` | `read` | Fetch all revisions newest-first |
| `DELETE` | `/v1/memories/:namespace/:key` | `write` | Permanently delete a memory and its revisions (`204`) |
| `DELETE` | `/v1/namespaces/:namespace` | `write` | Delete all memories in a namespace |

```bash
curl -sS -X POST http://127.0.0.1:8788/v1/memories \
  -H "Authorization: Bearer $MEMORY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: put-pref-001" \
  -d '{
    "namespace": "user:alice",
    "key": "db-region",
    "text": "Alice prefers EU-central-1 for staging databases.",
    "source": "chat:2026-12-20",
    "category": "preference",
    "validFrom": "2026-12-20T00:00:00Z"
  }'
```

### 3.3 Retrieval, Context Assembly & Explainability (`read` scope)
| Method | Path | Description |
|---|---|---|
| `POST` | `/v1/search` | Hybrid search with `limit`, `minSimilarity`, `asOf`, `timeRange`, `weights`, `filters`, `scopes`, `entityIds`, `rerank`, `recentTurns`, `enableMultiHop`, `abstentionThreshold`, `explain`, `assembleContext`, `tokenBudget` |
| `POST` | `/v1/context` | Chronological, deduped, token-budgeted context assembly (default `tokenBudget: 4000`) |
| `POST` | `/v1/search/why-not` | Diagnose why `memoryKey` did or did not appear for `query` |

```bash
curl -sS -X POST http://127.0.0.1:8788/v1/context \
  -H "Authorization: Bearer $MEMORY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "namespace": "user:alice",
    "query": "Where should staging databases run?",
    "tokenBudget": 2000,
    "rerank": true,
    "explain": true
  }'
```

### 3.4 Conversation Ingest & Async Extraction
| Method | Path | Scope | Description |
|---|---|---|---|
| `POST` | `/v1/conversations/messages` | `write` | Idempotently store raw messages (deduped by `(tenant, namespace, sessionId, messageId)`) and enqueue async extraction (`202`) |
| `GET` | `/v1/ingest/batches/:batchId` | `read` | Poll batch status (`queued`, `processing`, `completed`, `partial_failed`, `failed`) |

```bash
curl -sS -X POST http://127.0.0.1:8788/v1/conversations/messages \
  -H "Authorization: Bearer $MEMORY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "namespace": "user:alice",
    "sessionId": "sess-101",
    "extract": true,
    "messages": [
      {
        "messageId": "m-1",
        "role": "user",
        "content": "Remember that I drink oat milk cortados and moved to Berlin.",
        "timestamp": "2026-12-20T12:00:00Z"
      }
    ]
  }'
```

### 3.5 Entities & Consolidation Summaries
| Method | Path | Scope | Description |
|---|---|---|---|
| `GET` | `/v1/entities` | `read` | List entities (`?namespace=...&type=...&q=...&limit=...`) |
| `GET` | `/v1/entities/:id` | `read` | Fetch entity profile, aliases, and linked memories |
| `POST` | `/v1/entities/:id/merge` | `write` | Merge a source entity into target `:id` (recorded in `entity_merges` for reversibility) |
| `POST` | `/v1/entities/:id/split` | `write` | Split aliases/memory links back into a separate entity or revert a merge |
| `POST` | `/v1/summaries/consolidate` | `write` | Build or rebuild `session`, `profile`, `entity`, `stale`, or `all` summaries |
| `GET` | `/v1/summaries` | `read` | List consolidated summaries for a namespace |

### 3.6 Scope ACL Grants
| Method | Path | Scope | Description |
|---|---|---|---|
| `GET` | `/v1/scopes/grants` | `read` | List scope grants filtered by subject or scope |
| `POST` | `/v1/scopes/grants` | `write` | Create a scope grant (`201`) |
| `DELETE` | `/v1/scopes/grants/:id` | `write` | Revoke a scope grant by UUID |

### 3.7 Governance, Compliance & Key Rotation
| Method | Path | Scope | Description |
|---|---|---|---|
| `POST` | `/v1/forget` | `write` | Complete deletion by `key`, `query`, or `userId` (`dryRun: true` previews affected keys) |
| `GET` | `/v1/export` | `read` | Export memories, revisions, messages, and derived artifacts (`?namespace=...&userId=...&includeAudit=true`) |
| `GET` | `/v1/audit` | `read` | Query append-only audit logs (`?action=...&from=...&to=...&limit=...&after=...`) |
| `POST` | `/v1/keys/rotate` | `write` | Mint a new key version and set an expiry grace window on the previous key |

### 3.8 Platform: Quotas, Webhooks & Import
| Method | Path | Scope | Description |
|---|---|---|---|
| `GET` | `/v1/quotas` | `read` | Read current tenant plan, memory/token/QPS/spend limits, and `piiPolicy` |
| `PUT` | `/v1/quotas` | `write` | Update tenant plan limits or `piiPolicy` (`allow` / `redact` / `tokenize`) |
| `POST` | `/v1/webhooks` | `write` | Register a signed webhook receiver (`201`, HMAC-SHA256 `X-Memory-Signature`) |
| `GET` | `/v1/webhooks` | `read` | List registered webhooks |
| `DELETE` | `/v1/webhooks/:id` | `write` | Remove a webhook (`204`) |
| `POST` | `/v1/import` | `write` | Import JSON or NDJSON memories (generic or Mem0/Zep adapters) preserving timestamps and sources |

---

## 4. Model Context Protocol (`POST /mcp`)

The `/mcp` endpoint implements stateless **MCP Streamable HTTP** (`GET` and `DELETE` return `405 Method Not Allowed`), exposing 11 tools:
`memory_search`, `memory_put`, `memory_get`, `memory_list`, `memory_history`, `memory_delete`, `memory_ingest`, `memory_forget`, `memory_export`, `memory_entities`, and `memory_explain`.

Supports static Bearer API keys and **OAuth 2.1** (`OAUTH_ENABLED=true` with RFC 9728 discovery at `/.well-known/oauth-protected-resource`).
