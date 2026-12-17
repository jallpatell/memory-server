# Memory Server — Operations, Backup & PITR Runbook

This document defines production reliability procedures for `memory-server` (`D5` & `C1` backup-expiry policy).

## 1. Recovery Objectives (RPO / RTO)

| Objective | Target | Mechanism |
|---|---|---|
| **RPO** (Recovery Point Objective) | **`<= 5 min` (300 s)** | Continuous PostgreSQL WAL archiving with `archive_timeout = 60` (max 60 s unarchived WAL window) + daily `pg_basebackup`. |
| **RTO** (Recovery Time Objective) | **`<= 1 h` (3,600 s)** | Automated base-backup restore + WAL replay via `scripts/backup-restore-drill.sh` / `pgBackRest`, plus `hnsw` index preservation inside physical backups. |

> **Never disrupt the live server:** Production backups and drills must never connect to or drop the primary `memory` database or bind port `8788` during staging/CI verification.

---

## 2. Backup & PITR Architecture

### 2.1 PostgreSQL Configuration
Set the following in `postgresql.conf` on the primary cluster:
```ini
wal_level = replica
archive_mode = on
archive_command = 'test ! -f /var/lib/postgresql/wal_archive/%f && cp %p /var/lib/postgresql/wal_archive/%f'
archive_timeout = 60        # Forces WAL switch every 60s -> RPO <= 1 min (well under 5 min target)
max_wal_senders = 4
```

### 2.2 Base Backups
Run daily physical base backups (`pg_basebackup` or `pgBackRest`):
```bash
pg_basebackup -D /var/lib/postgresql/basebackups/$(date -u +%Y%m%dT%H%M%SZ) \
  -Ft -z -P -X stream -c fast
```
- Physical backups preserve `memories`, `memory_revisions`, `audit_logs`, `bm25_namespace_stats`, `memory_terms`, and `pgvector` HNSW indexes without needing index rebuilds on restore.
- Retain base backups and WAL segments for **30 days** (see Section 3 for erasure compliance).

### 2.3 Point-in-Time Recovery (PITR) Procedure
1. Stop traffic to the API & worker (`systemctl stop memory-api memory-worker` or scale deployment to 0).
2. Provision a fresh `PGDATA` directory from the latest base backup taken **before** the target timestamp.
3. Configure `postgresql.conf` / `postgresql.auto.conf`:
   ```ini
   restore_command = 'cp /var/lib/postgresql/wal_archive/%f %p'
   recovery_target_time = '2026-12-17 19:30:00 UTC'
   recovery_target_action = 'promote'
   ```
4. Create the recovery signal file:
   ```bash
   touch "$PGDATA/recovery.signal"
   ```
5. Start PostgreSQL and wait until `SELECT pg_is_in_recovery();` returns `false`.
6. Run `SELECT value FROM meta WHERE key = 'embedding_dim';` and verify row counts + `memory_app` RLS policies (`005_rls_policies.sql`).
7. Reconcile any post-target `memory.forget` erasures (Section 3) before reopening API traffic.

### 2.4 Rehearsed Drill
Run `scripts/backup-restore-drill.sh` in CI or staging to execute an end-to-end physical base backup + WAL PITR drill on an isolated ephemeral PostgreSQL cluster and assert `RPO <= 300s` and `RTO <= 3600s`:
```bash
./scripts/backup-restore-drill.sh
```

---

## 3. Backup-Expiry & Right-to-Erasure Policy (`C1`)

- **Live deletion (`POST /v1/forget`):** Immediately deletes matching rows from `memories`, `memory_revisions`, `derived_artifacts`, `idempotency_keys`, `conversation_messages`, `memory_terms`, queued `jobs`, and query caches. Zero live residue remains.
- **Immutable audit log (`audit_logs`):** Stores only opaque `sha256:...` resource references and aggregate counts — **never** raw memory text, keys, or PII.
- **Immutable backups & WAL retention window:** Physical backups and WAL archives are immutable and expire automatically after **30 days** (encrypted at rest; key-shredded / lifecycle-deleted at expiry).
- **Restore erasure reconciliation:** If a PITR restore rolls the database back to a point prior to a `C1` deletion that occurred within the last 30 days, operators **must** re-run the recorded erasure requests (tracked via external compliance ticket / opaque `audit_logs` `memory.forget` events) before re-enabling external traffic.

---

## 4. Zero-Downtime Migration Rules

All migrations in `packages/server/migrations/` are executed sequentially under advisory lock `727274` (`migrate()` in `src/db.ts`). Follow expand-and-contract rules:
1. **Additive only in live releases:** New columns must be nullable or have a constant/safe `DEFAULT` (`ADD COLUMN IF NOT EXISTS ...`).
2. **Never hold `ACCESS EXCLUSIVE` locks for long:** Add `CREATE INDEX CONCURRENTLY` outside multi-statement transactions for large existing tables, and set `lock_timeout = '2s'` in production maintenance scripts.
3. **Backwards-compatible readers first:** Deploy code that handles both old and new columns (`information_schema.columns` / `to_regclass` checks) before removing deprecated columns in a later contract migration.
4. **Least-privilege grants & RLS:** Every new tenant-scoped table must be granted to `memory_app` and protected with `ENABLE` + `FORCE ROW LEVEL SECURITY` (`tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid`).

---

## 5. Blue-Green Re-Embedding Workflow

`001_init.sql` enforces a single vector dimension in `meta.embedding_dim` and tags every embedding in `memories.embedding_model`. When changing embedding models or vector dimensions (`EMBEDDING_DIM`):
1. **Provision green database (or green shadow table):** Run migrations with the new `EMBEDDING_DIM` on the green database.
2. **Dual-write or snapshot-copy memories:** Copy `tenants`, `api_keys`, `memories` (with `embedding = NULL, embedding_model = NULL`), `memory_revisions`, `derived_artifacts`, and `audit_logs` to green.
3. **Backfill embeddings offline:** Run `memory-server` worker processes against the green database (`embedHandler`) until `SELECT count(*) FROM memories WHERE embedding IS NULL` reaches `0`.
4. **Verify quality gate:** Run `@memory/eval` offline/live suite against the green instance to confirm accuracy and latency targets hold.
5. **Atomic cutover:** Drain writes briefly (or replay delta `updated_at` rows since snapshot), swap `DATABASE_URL` to green, and keep blue warm as rollback target for 24 hours.

---

## 6. Versioned Prompts Gated by `@memory/eval`

1. Extraction and judge prompts must carry an explicit version constant (e.g., `EXTRACTION_PROMPT_VERSION`).
2. Every change to prompts, retrieval signal weights, or model IDs **must** pass the deterministic CI eval & safety gate (`scripts/eval-gate.sh`) before merging.
3. Publish the frozen run configuration, per-question JSONL outputs, McNemar p-values, and token/cost accounting alongside every M1/M2 benchmark sign-off.
