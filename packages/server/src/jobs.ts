import type pg from "pg";
import { isPermanent, toVectorLiteral, type Embedder } from "./embedding.js";
import type { Logger } from "./log.js";
import type { Job, QueueHandler } from "./queue.js";
import { queueStats } from "./queue.js";

export const EMBED_QUEUE = "embed";

interface EmbedPayload {
  memoryId: string;
}

interface Pending {
  id: string;
  revision: number;
  text: string;
}

/**
 * Embeds memories in batches.
 *
 *  - The job only carries the memory id; the handler reads the CURRENT text, so ten quick
 *    edits cost one embedding of the latest text.
 *  - The write is guarded by `revision`: if the memory changed while we were calling the
 *    embedding API, the stale vector is discarded and the newer job embeds the new text.
 *  - Poison isolation: if a batch fails permanently (e.g. one input the API rejects), the
 *    handler retries items one by one so a single bad memory cannot block the others.
 */
export function embedHandler(deps: { pool: pg.Pool; embedder: Embedder; batchSize: number; log: Logger }): QueueHandler {
  const { pool, embedder, log } = deps;

  async function load(ids: string[]): Promise<Pending[]> {
    const { rows } = await pool.query(`SELECT id, revision, text FROM memories WHERE id = ANY($1::uuid[])`, [ids]);
    return rows as Pending[];
  }

  async function store(items: Array<Pending & { vector: number[] }>): Promise<void> {
    if (items.length === 0) return;
    await pool.query(
      `UPDATE memories m
          SET embedding = v.emb::vector, embedding_model = $4
         FROM unnest($1::uuid[], $2::int[], $3::text[]) AS v(id, rev, emb)
        WHERE m.id = v.id AND m.revision = v.rev`,
      [items.map((i) => i.id), items.map((i) => i.revision), items.map((i) => toVectorLiteral(i.vector)), embedder.model],
    );
  }

  return {
    queue: EMBED_QUEUE,
    batchSize: deps.batchSize,
    async handle(jobs: Job[]) {
      const jobsByMemory = new Map<string, Job[]>();
      for (const j of jobs) {
        const id = (j.payload as EmbedPayload).memoryId;
        jobsByMemory.set(id, [...(jobsByMemory.get(id) ?? []), j]);
      }
      const pending = await load([...jobsByMemory.keys()]); // deleted memories simply vanish here
      if (pending.length === 0) return;

      const failures = new Map<string, unknown>();
      const embedded: Array<Pending & { vector: number[] }> = [];
      try {
        const vectors = await embedder.embed(pending.map((p) => p.text), { kind: "document" });
        pending.forEach((p, i) => embedded.push({ ...p, vector: vectors[i]! }));
      } catch (err) {
        if (!isPermanent(err)) throw err; // transient: the whole batch is retried later with backoff
        if (pending.length === 1) {
          for (const j of jobsByMemory.get(pending[0]!.id) ?? []) failures.set(j.id, err);
          return failures;
        }
        log.warn({ size: pending.length }, "permanent batch failure; isolating the bad input");
        for (const p of pending) {
          try {
            const [vector] = await embedder.embed([p.text], { kind: "document" });
            embedded.push({ ...p, vector: vector! });
          } catch (e) {
            for (const j of jobsByMemory.get(p.id) ?? []) failures.set(j.id, e);
          }
        }
      }
      await store(embedded);
      return failures;
    },
  };
}

// ---- maintenance sweeps (safe to run from many workers at once) ----------------------------

/** Delete expired memories in chunks. SKIP LOCKED keeps concurrent sweepers out of each other's way. */
export async function sweepExpired(pool: pg.Pool, chunk = 1000): Promise<number> {
  let total = 0;
  for (;;) {
    const { rowCount } = await pool.query(
      `DELETE FROM memories WHERE id IN (
         SELECT id FROM memories WHERE expires_at <= now() ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED)`,
      [chunk],
    );
    total += rowCount ?? 0;
    if ((rowCount ?? 0) < chunk) return total;
  }
}

export async function purgeIdempotencyKeys(pool: pg.Pool, olderThanHours = 24): Promise<number> {
  const { rowCount } = await pool.query(
    "DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(hours => $1::int)",
    [olderThanHours],
  );
  return rowCount ?? 0;
}

/** Queue embed jobs for memories that have no vector from the CURRENT model (new model, lost jobs, dead jobs). */
export async function enqueueStaleEmbeddings(pool: pg.Pool, model: string): Promise<number> {
  const { rowCount } = await pool.query(
    `INSERT INTO jobs (queue, payload, dedupe_key)
     SELECT $1, jsonb_build_object('memoryId', id), id::text FROM memories
      WHERE embedding IS NULL OR embedding_model IS DISTINCT FROM $2
     ON CONFLICT (queue, dedupe_key) WHERE status = 'queued' AND dedupe_key IS NOT NULL DO NOTHING`,
    [EMBED_QUEUE, model],
  );
  if (rowCount) await pool.query("SELECT pg_notify('jobs', $1)", [EMBED_QUEUE]);
  return rowCount ?? 0;
}

export async function runMaintenance(pool: pg.Pool, log: Logger): Promise<void> {
  const expired = await sweepExpired(pool);
  const purged = await purgeIdempotencyKeys(pool);
  const stats = await queueStats(pool);
  const dead = Object.values(stats).reduce((n, q) => n + (q["dead"] ?? 0), 0);
  log[dead > 0 ? "warn" : "info"]({ expired, purgedIdempotencyKeys: purged, queues: stats }, "maintenance");
}
