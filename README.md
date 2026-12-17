# memory-server

A persistent memory service for AI agents. An agent writes facts ("the user is vegetarian"), and later asks for the few that matter ("what should I recommend for dinner?"), across sessions, tools and users.

**Stack:** TypeScript (Node 22) · PostgreSQL + pgvector · Fastify · official MCP SDK · zero-dependency TypeScript SDK

```
 Agent / Claude Code / Cursor / your app
     │  @memory/sdk (REST)        MCP client (JSON-RPC)
     ▼
 ┌────────────────────────────── api (Fastify) ───────────────────────────────┐
 │ auth (hashed API keys, scopes) · rate limit · body limit · validation (zod) │
 │ POST /v1/memories  GET /v1/memories/…  POST /v1/search  POST /mcp           │
 └───────────────┬─────────────────────────────────────────────────────────────┘
                 │ one MemoryStore (tenant-scoped SQL)           ┌─────────────────┐
                 ▼                                               │ embedding model │
 ┌─────────── PostgreSQL + pgvector ───────────┐    NOTIFY       │ (OpenAI-compat.)│
 │ memories · memory_revisions · jobs · keys   │ ──────────────► └────────▲────────┘
 │ HNSW (cosine) + GIN full-text + constraints │                          │ batched
 └──────────────────▲──────────────────────────┘                          │
                    │ claim FOR UPDATE SKIP LOCKED                        │
                    └───────────────────────── worker ────────────────────┘
                               embed · expire sweep · retries · dead-letter
```

## Quick start

### Docker (recommended)

```bash
cp .env.example .env          # set EMBEDDING_API_KEY (or switch to Ollama, see below) and POSTGRES_PASSWORD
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
npm run migrate
npm run create-key -- --tenant acme
npm run dev:api        # terminal 1
npm run dev:worker     # terminal 2
npm test               # needs a superuser Postgres at TEST_ADMIN_DATABASE_URL (default postgres@127.0.0.1)
```

## Using it

### TypeScript SDK

```ts
import { MemoryClient, MemoryConflictError } from "@memory/sdk";

const memory = new MemoryClient({ baseUrl: "http://localhost:8788", apiKey: process.env.MEMORY_KEY! });

// Save. Provenance (`source`) is mandatory: a memory is never a detached string.
const { memory: m } = await memory.put({
  namespace: "user-42", key: "diet",
  text: "The user is vegetarian", source: "chat:2026-12-11",
});

// Recall: hybrid semantic + keyword search, scoped to one namespace.
const { hits } = await memory.search({ namespace: "user-42", query: "restaurant recommendations?" });

// Update safely: you must say which revision you read.
try {
  await memory.put({ namespace: "user-42", key: "diet", text: "Now vegan", source: "chat:2026-12-20", expectedRevision: m.revision });
} catch (e) {
  if (e instanceof MemoryConflictError) console.log("someone changed it; now at revision", e.currentRevision);
}

await memory.deleteNamespace("user-42"); // "forget everything about this user" (history included)
```

The SDK retries network errors and 408/429/5xx with jittered backoff. Writes carry an `Idempotency-Key` that is reused across retries, so a retry after a lost response can never double-write (tested).

### REST API (`Authorization: Bearer <key>`)

| Method & path | Purpose |
|---|---|
| `POST /v1/memories` | Create (201) or update (200). Header `Idempotency-Key` optional. `expectedRevision` omitted/0 = create-only, `n` = update iff at revision n (409 otherwise). |
| `GET /v1/memories?namespace=&limit=&after=` | List, keyset pagination (`nextCursor`). |
| `GET /v1/memories/:ns/:key` · `/history` | Read one / all revisions. |
| `DELETE /v1/memories/:ns/:key` | Hard delete (history cascades). |
| `DELETE /v1/namespaces/:ns` | Delete everything in a namespace. |
| `POST /v1/search` | `{namespace, query, limit?, minSimilarity?}` → hits with `score`, `similarity`, `matched: ["vector","keyword"]`. |
| `GET /healthz` · `/readyz` | Liveness / readiness (DB check). |

Errors are always `{"error": {"code", "message", "details?"}}`. Every response carries `x-request-id`.

### MCP

`POST /mcp` speaks MCP over Streamable HTTP, **stateless** (no sessions, plain JSON responses). Tools: `memory_search`, `memory_put`, `memory_get`, `memory_list`, `memory_history`, `memory_delete`, each with a described schema and read-only/destructive annotations. Tool failures return `isError: true` with a machine-readable body (e.g. a conflict includes `currentRevision`) so the model can recover; unknown methods return JSON-RPC errors.

```bash
# Claude Code
claude mcp add --transport http memory http://localhost:8788/mcp --header "Authorization: Bearer mk_..."
# MCP Inspector
npx @modelcontextprotocol/inspector      # transport: Streamable HTTP, URL: http://localhost:8788/mcp, header Authorization
```
> The server side is verified in this repo's tests with the official MCP SDK client. The client-side config snippets above follow each client's documented syntax but were not run here, so check them against your client's current docs. Auth is a static bearer key; clients that *require* OAuth (for example hosted "custom connector" UIs) are not supported yet.

## Choosing the embedding model

Memory text is embedded by the **worker**, never on the write path, using any OpenAI-compatible `/embeddings` endpoint.

| Option | Config |
|---|---|
| **OpenAI** (default; strong, cheap, hosted) | `EMBEDDING_MODEL=text-embedding-3-small`, `EMBEDDING_DIM=1536`. To shrink storage: `EMBEDDING_DIM=1024 EMBEDDING_SEND_DIMENSIONS=true`. |
| **Local / private** (Ollama, vLLM, TEI) | e.g. `nomic-embed-text`: `EMBEDDING_BASE_URL=http://localhost:11434/v1 EMBEDDING_DIM=768 EMBEDDING_QUERY_PREFIX="search_query: " EMBEDDING_DOCUMENT_PREFIX="search_document: "` |

Rules of thumb: pick the model **before** you have data, because `EMBEDDING_DIM` is baked into the column (the server refuses to start on a mismatch); evaluate candidates on *your* queries; every vector is tagged with its model, and search ignores vectors from any other model. To switch models with the same dimension: change `EMBEDDING_MODEL`, restart the worker; it re-queues stale memories automatically (`reembed` CLI does the same on demand). A different dimension needs a new migration and a full re-embed.

## Design decisions (and the principle behind each)

- **Invariants live in the database.** Unique `(tenant, namespace, key)`, `CHECK`s on sizes, a vector can't exist without its model tag, deletes cascade to history. Application bugs can't violate them.
- **No silent overwrites.** Updates are a compare-and-swap on `revision` inside one SQL statement; two racing writers cannot both win (tested with 8 concurrent writers).
- **Writes never wait on the embedding API.** The write transaction saves the memory, its history row and a job together (transactional outbox). A memory is keyword-searchable instantly and semantically searchable once the worker catches up. If the embedding provider is down, writes still succeed and search degrades to keyword-only (`degraded: true`).
- **Job queue on Postgres** (`FOR UPDATE SKIP LOCKED`): no extra infrastructure, jobs commit atomically with data, leases recover from crashed workers, retries use exponential backoff + jitter, bad jobs go `dead`. `NOTIFY` wakes idle workers instantly; polling is only a fallback. Rapid edits of one memory collapse into one job, and a vector computed for a stale revision is discarded.
- **Hybrid search with Reciprocal Rank Fusion.** Keyword and vector scores are on unrelated scales, so we fuse *ranks*. Tenant/namespace filters are applied inside both candidate queries, before ranking.
- **Steady connections.** Keep-alive (65s) outlives typical load-balancer idle timeouts; header/request timeouts; idle sockets closed and in-flight requests drained on SIGTERM; DB pool with fail-fast acquire, statement timeout and an `error` handler so a database restart can't crash the process (tested by restarting Postgres under a live API + worker); worker's LISTEN connection reconnects with backoff; MCP is stateless so any replica can serve any request.
- **Security basics.** API keys stored as SHA-256 only; scopes (`read`/`write`); body limit with `413` + `Connection: close`; strict schemas reject unknown fields; per-key rate limiting; secrets redacted from logs; internal errors never leak. Stored memories are **untrusted text**: tool output tells the model not to follow instructions found inside them (prompt-injection hygiene).

## Scaling notes (measured, not guessed)

HNSW finds the nearest *global* neighbours first and applies the tenant filter afterwards. I reproduced the failure on 40k vectors from tenant A plus 20k from tenant B, all of A's closer to the query: for B, `LIMIT 40` returned **0** rows without iterative scan and **17** with `hnsw.iterative_scan = relaxed_order` (pgvector 0.8.1). The planner avoids the problem for *small* tenants (it uses the tenant index instead), and the iterative scan helps mid-size ones. It is still capped by `hnsw.max_scan_tuples` (default 20,000). The keyword leg of the hybrid search is a backstop, but if you host many large tenants, partition `memories` by tenant (or hash of tenant) with one HNSW index per partition. Search enables iterative scan automatically on pgvector ≥ 0.8.

## Verification status

Run in this repo's development environment: **77 tests passing** (store, races, idempotency, queue/worker, HTTP, a real MCP client, SDK retries, embedder vs a fake provider) on PostgreSQL 16 + pgvector 0.8.1 (the first 69 also passed on pgvector 0.6.0); strict `tsc`; `npm audit` clean; compiled API + worker run as separate processes and survive a Postgres restart; both exit 0 on SIGTERM.

**Not verified here:** the Dockerfile/compose/Caddy files were never built or run (no Docker in the sandbox); no call to the real OpenAI API was made (the embedder is tested against a fake OpenAI-compatible server); no load/latency benchmarking; nothing above ~60k vectors.

## Known limitations / next steps

1. **Row-level security** as defense in depth for tenant isolation (today every query is tenant-scoped in code and tested).
2. **OAuth 2.1** for the MCP endpoint (needed by some hosted clients), plus per-key rate limits stored in Redis/Postgres for multi-instance fleets.
3. **Metrics & tracing** (Prometheus/OpenTelemetry): queue depth and age, embed latency, search latency, 4xx/5xx rates. Logs already include request ids and a periodic queue summary.
4. **Fact extraction**: an LLM job that turns raw conversation into atomic memories and merges duplicates/contradictions (`memory.extract` queue).
5. **Reranker** stage on the top-k, and an evaluation harness (50-200 labelled queries, recall@k in CI) before changing models, weights or chunking.
6. Non-English full-text search (`to_tsvector('english', …)` is hard-coded; vectors handle multilingual text if your model does).
7. Heartbeat/lease extension for very long jobs (current jobs are seconds long; the lease is 60s).
