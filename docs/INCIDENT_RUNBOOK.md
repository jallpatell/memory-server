# Memory Server — On-Call, Status Page & Incident Runbook

This runbook defines incident response, public status-page communications, and remediation playbooks for alerts defined in `deploy/grafana/alerts.yml` (`X1.2` / `D3.4`).

---

## 1. Service Level Objectives & Severity Classification

| KPI | Target | Measurement |
|---|---|---|
| **Availability (`REL-02`)** | `>= 99.9%` monthly | External `/readyz` probes & 5xx error budget (`<= 43m 49s` downtime/30d) |
| **5xx Error Rate (`REL-05`)** | `<= 0.1%` | `memory_http_requests_total{status=~"5.."}` / total |
| **Write Ack p95 (`LAT-01`)** | `<= 100 ms` | `POST /v1/memories`, `POST /v1/conversations/messages` |
| **Search p95 (`LAT-06`/`LAT-07`)** | `<= 300 ms` cached / `<= 600 ms` hosted | `memory_search_duration_seconds_bucket` |
| **Queue Age (`REL-01`)** | `<= 30 s` | `memory_job_queue_age_seconds` |
| **Dead Jobs (`REL-06`)** | `0` older than 24 h | `memory_job_queue_depth{status="dead"}` |
| **RPO / RTO (`REL-03`, `REL-04`)** | `RPO <= 5 min`, `RTO <= 60 min` | Quarterly PITR drill (`scripts/backup-restore-drill.sh`) |

| Severity | Criteria | Initial Response | Update Cadence |
|---|---|---|---|
| **SEV-1 (Critical)** | Complete outage (`/readyz` failing), fast SLO burn (`MemoryServerSLOBurnRateFast`), data isolation/security incident | **5 min** (page Primary + Secondary + Incident Commander) | Every **15 min** on status page |
| **SEV-2 (High)** | Degraded search latency (`> 600ms` p95), slow SLO burn, worker backlog `> 5 min`, provider outage | **15 min** | Every **30 min** |
| **SEV-3 (Moderate)** | Non-zero dead jobs (`REL-06`), single-replica restart, non-blocking extraction delay | **Business hours / 2 h** | At resolution |

---

## 2. Public Status Page & Communication Protocol

Maintain a hosted status page (e.g., Statuspage / Better Stack / Instatus) tracking four components:
1. **Memory API (`POST /v1/memories`, `/v1/search`, `/v1/context`)**
2. **MCP Endpoint (`POST /mcp`)**
3. **Async Extraction & Embedding Workers**
4. **Review Dashboard (`/dashboard`)**

### Status Update Templates
- **Investigating (SEV-1/2 within 10 min):**
  > *We are investigating elevated error rates / latency on [Component]. Write durability and tenant isolation remain intact. Next update in 15 minutes.*
- **Identified:**
  > *We have identified the root cause as [brief non-sensitive summary, e.g., upstream embedding provider timeouts / database connection saturation] and are applying mitigation.*
- **Monitoring:**
  > *Mitigation has been applied and error rates have returned to normal levels. We are monitoring stability before resolving.*
- **Resolved:**
  > *This incident is resolved. A post-incident summary will be published within 48 hours for SEV-1/2 events.*

---

## 3. Alert Playbooks (`deploy/grafana/alerts.yml`)

### <a id="sev-1-5xx-error-budget-burn"></a>SEV-1: 5xx Error Budget Burn (`MemoryServerSLOBurnRateFast` / `Slow`)
1. **Triage:** Open Grafana `Memory Server — Production SLO & Operations` -> check *HTTP 4xx / 5xx Errors by Route & Status* to isolate whether 5xx comes from `/v1/memories`, `/v1/search`, `/v1/conversations/messages`, or `/mcp`.
2. **Inspect logs (no PII/memory text):**
   ```bash
   kubectl logs -n memory-server -l app.kubernetes.io/component=api --since=15m | grep '"level":50'
   ```
3. **Mitigate:**
   - If DB pool exhaustion (`DB_POOL_MAX`): scale API replicas carefully or check long-running queries in `pg_stat_activity`.
   - If recent deployment regression: roll back Helm release immediately:
     ```bash
     helm rollback memory-server -n memory-server
     ```
   - Verify recovery with `./scripts/install-smoke.sh`.

### <a id="high-write-or-search-latency"></a>High Write or Search Latency (`MemoryServerWriteLatencyHigh` / `MemoryServerSearchLatencyHigh`)
1. **Check upstream vs DB split:** Compare `memory_search_duration_seconds` against `memory_embed_duration_seconds` and DB statement durations.
2. **If embedding API is slow:** Confirm query-time timeout fallback (`EMBEDDING_QUERY_TIMEOUT_MS=3000`) is degrading cleanly to keyword BM25 search without failing requests.
3. **If pgvector/Postgres is slow:**
   - Check `EXPLAIN ANALYZE` for HNSW index usage and partition pruning (if using `deploy/postgres/partitioning.sql`).
   - Tune session `hnsw.ef_search` or enable `hnsw.iterative_scan = relaxed_order` for heavy metadata-filtered queries.
   - Check `pg_stat_user_tables` for bloat and run `VACUUM ANALYZE memories;` if dead tuples exceed 10%.

### <a id="worker-queue-lag-and-dead-jobs"></a>Worker Queue Lag & Dead Jobs (`MemoryServerQueueLagHigh` / `MemoryServerDeadJobsPresent`)
1. **Inspect queue state in Postgres:**
   ```sql
   SELECT queue, status, count(*), min(created_at) AS oldest
   FROM jobs
   GROUP BY queue, status
   ORDER BY queue, status;
   ```
2. **Check noisy-neighbour / fair queueing:** Ensure `FAIR_QUEUEING=true` is enabled on worker deployments; scale worker replicas if legitimate backlog exceeds capacity:
   ```bash
   kubectl scale deployment memory-server-worker -n memory-server --replicas=6
   ```
3. **Inspect and replay dead jobs:**
   ```sql
   SELECT id, queue, attempts, last_error, created_at
   FROM jobs
   WHERE status = 'dead'
   ORDER BY id DESC
   LIMIT 25;
   ```
   After fixing the root cause (e.g., transient provider key or payload fix), requeue safely:
   ```sql
   UPDATE jobs
   SET status = 'queued', attempts = 0, run_at = now(), last_error = NULL
   WHERE status = 'dead' AND queue = 'embed';
   ```
   Or for missing embeddings, run `node packages/server/dist/cli.js reembed`.

### <a id="upstream-provider-outage"></a>Upstream Provider Outage (`MemoryServerEmbedLatencyHigh` / `MemoryServerExtractLatencyHigh`)
- **Writes (`POST /v1/memories`, `/v1/conversations/messages`) remain available** because embedding and extraction execute asynchronously in workers.
- Search degrades automatically to Okapi BM25 when `EMBEDDING_QUERY_TIMEOUT_MS` is exceeded.
- If an external provider is down for >15 minutes, switch `EMBEDDING_BASE_URL` / `LLM_BASE_URL` to a secondary provider or pause extraction workers while keeping `api` pods online.

### <a id="database-or-instance-unavailable"></a>Database or Instance Unavailable (`MemoryServerInstanceDown`)
1. Check pod status & `/readyz`:
   ```bash
   kubectl get pods -n memory-server
   kubectl describe pod -n memory-server -l app.kubernetes.io/component=api
   ```
2. If primary PostgreSQL failed or suffered accidental DDL/data loss:
   - Halt API & worker writes (`kubectl scale deployment --replicas=0`).
   - Execute PITR restore per `docs/OPERATIONS_AND_BACKUP.md` Section 2.3 and reconcile any post-target `memory.forget` erasures before restoring traffic.

---

## 4. Incident Drill & Post-Mortem Cadence

- **Quarterly PITR drill:** Execute `./scripts/backup-restore-drill.sh` and record measured RPO/RTO.
- **Quarterly chaos & incident drill:** Simulate worker crash, dead-letter spike, and rollback in staging; confirm `MemoryServerQueueLagHigh` and `MemoryServerDeadJobsPresent` fire within SLA and on-call recovers within RTO.
- **Post-mortems:** Required within 48 hours for every SEV-1/SEV-2 incident (timeline, root cause, action items with owners & due dates).
