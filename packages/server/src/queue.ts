/**
 * A durable job queue on Postgres.
 *
 *  enqueue  : INSERT inside the SAME transaction as the business write ("transactional
 *             outbox"). A job exists if and only if the write committed.
 *  claim    : UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED). Many workers can
 *             claim concurrently without blocking each other or taking the same job.
 *  lease    : a claimed job holds a lease (locked_until). If a worker dies mid-job the lease
 *             expires and another worker reclaims it: at-least-once delivery.
 *  retry    : exponential backoff with jitter, then 'dead' after max_attempts.
 *  wake-up  : NOTIFY on enqueue wakes idle workers instantly; polling is only the fallback.
 *
 * Handlers must therefore be idempotent (running twice is harmless).
 */
import pg from "pg";
import { isPermanent } from "./embedding.js";
import type { Queryable } from "./db.js";
import type { Logger } from "./log.js";
import { claimFair } from "./quotas.js";

export interface Job<P = unknown> {
  id: string;
  queue: string;
  payload: P;
  attempts: number;
  maxAttempts: number;
}

export interface EnqueueOptions {
  dedupeKey?: string;
  runAt?: Date;
  maxAttempts?: number;
}

export const NOTIFY_CHANNEL = "jobs";

export async function enqueue(db: Queryable, queue: string, payload: unknown, opts: EnqueueOptions = {}): Promise<void> {
  await db.query(
    `INSERT INTO jobs (queue, payload, dedupe_key, run_at, max_attempts)
     VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()), $5)
     ON CONFLICT (queue, dedupe_key) WHERE status = 'queued' AND dedupe_key IS NOT NULL DO NOTHING`,
    [queue, JSON.stringify(payload), opts.dedupeKey ?? null, opts.runAt ?? null, opts.maxAttempts ?? 8],
  );
  // Delivered to listeners only when the surrounding transaction commits.
  await db.query("SELECT pg_notify($1, $2)", [NOTIFY_CHANNEL, queue]);
}

interface JobRow {
  id: string;
  queue: string;
  payload: unknown;
  attempts: number;
  max_attempts: number;
}

export async function claim(pool: pg.Pool, queue: string, workerId: string, limit: number, leaseSeconds: number): Promise<Job[]> {
  const { rows } = await pool.query<JobRow>(
    `WITH picked AS (
       SELECT id FROM jobs
       WHERE queue = $1
         AND ((status = 'queued' AND run_at <= now())
           OR (status = 'running' AND locked_until < now()))
       ORDER BY run_at, id
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     UPDATE jobs j
        SET status = 'running',
            attempts = j.attempts + 1,
            locked_by = $3,
            locked_until = now() + make_interval(secs => $4::double precision)
       FROM picked
      WHERE j.id = picked.id
      RETURNING j.id, j.queue, j.payload, j.attempts, j.max_attempts`,
    [queue, limit, workerId, leaseSeconds],
  );
  return rows.map((r) => ({ id: r.id, queue: r.queue, payload: r.payload, attempts: r.attempts, maxAttempts: r.max_attempts }));
}

/** Only the current lease holder may complete a job (a reclaimed job is no longer ours). */
export async function complete(pool: pg.Pool, ids: string[], workerId: string): Promise<void> {
  if (ids.length === 0) return;
  await pool.query("DELETE FROM jobs WHERE id = ANY($1::bigint[]) AND locked_by = $2", [ids, workerId]);
}

export function backoffSeconds(attempt: number): number {
  const base = Math.min(5 * 2 ** (attempt - 1), 15 * 60);
  return base * (0.5 + Math.random() * 0.5); // jitter avoids thundering herds
}

export async function fail(pool: pg.Pool, job: Job, workerId: string, err: unknown, opts: { permanent?: boolean } = {}): Promise<"retry" | "dead"> {
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 1000);
  if (opts.permanent || job.attempts >= job.maxAttempts) {
    await pool.query(
      "UPDATE jobs SET status = 'dead', last_error = $3, locked_by = NULL, locked_until = NULL WHERE id = $1 AND locked_by = $2",
      [job.id, workerId, message],
    );
    return "dead";
  }
  try {
    await pool.query(
      `UPDATE jobs SET status = 'queued', last_error = $3, locked_by = NULL, locked_until = NULL,
              run_at = now() + make_interval(secs => $4::double precision)
        WHERE id = $1 AND locked_by = $2`,
      [job.id, workerId, message, backoffSeconds(job.attempts)],
    );
  } catch (e) {
    // Unique violation: a newer queued job with the same dedupe key already supersedes this one.
    if ((e as { code?: string }).code !== "23505") throw e;
    await pool.query("DELETE FROM jobs WHERE id = $1 AND locked_by = $2", [job.id, workerId]);
  }
  return "retry";
}

export async function queueStats(pool: pg.Pool): Promise<Record<string, Record<string, number>>> {
  const { rows } = await pool.query("SELECT queue, status, count(*)::int AS n FROM jobs GROUP BY 1, 2");
  const out: Record<string, Record<string, number>> = {};
  for (const r of rows) (out[r.queue as string] ??= {})[r.status as string] = r.n as number;
  return out;
}

// ---------------------------------------------------------------------------------------

export interface QueueHandler {
  queue: string;
  /** Jobs are claimed and handled in batches so one API call can embed many memories. */
  batchSize: number;
  /**
   * Return a map of jobId -> error for jobs that failed individually, or throw to fail the
   * whole batch. Jobs not mentioned are marked complete.
   */
  handle(jobs: Job[]): Promise<Map<string, unknown> | void>;
}

export interface WorkerOptions {
  pool: pg.Pool;
  connectionString: string;
  log: Logger;
  handlers: QueueHandler[];
  concurrency: number;
  pollMs: number;
  leaseSeconds: number;
  workerId?: string;
  fairQueueing?: boolean;
  claimFn?: (pool: pg.Pool, queue: string, workerId: string, limit: number, leaseSeconds: number) => Promise<Job[]>;
}

export class Worker {
  private readonly workerId: string;
  private stopping = false;
  private wakeSeq = 0;
  private waiters = new Set<() => void>();
  private listener: pg.Client | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelay = 1_000;
  private loops: Promise<void>[] = [];

  constructor(private readonly o: WorkerOptions) {
    this.workerId = o.workerId ?? `worker-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  }

  async start(): Promise<void> {
    await this.connectListener();
    for (let i = 0; i < this.o.concurrency; i++) this.loops.push(this.loop());
    this.o.log.info({ workerId: this.workerId, concurrency: this.o.concurrency }, "worker started");
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.wake();
    await Promise.all(this.loops); // let in-flight batches finish
    await this.listener?.end().catch(() => undefined);
    this.o.log.info("worker stopped");
  }

  /** Wake idle loops now (called on NOTIFY, and after listener reconnects). */
  wake(): void {
    this.wakeSeq++;
    for (const w of this.waiters) w();
    this.waiters.clear();
  }

  private waitForWake(seenSeq: number, ms: number): Promise<void> {
    if (this.wakeSeq !== seenSeq) return Promise.resolve(); // a NOTIFY arrived while we were busy
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      const seq = this.wakeSeq;
      let worked = false;
      try {
        for (const handler of this.o.handlers) worked = (await this.runBatch(handler)) || worked;
      } catch (err) {
        // Most likely the database is unreachable. Back off and keep the loop alive.
        this.o.log.error({ err }, "worker loop error");
        await this.waitForWake(this.wakeSeq, 2_000);
        continue;
      }
      if (!worked) await this.waitForWake(seq, this.o.pollMs);
    }
  }

  private async runBatch(handler: QueueHandler): Promise<boolean> {
    const claimJobs = this.o.claimFn ?? (this.o.fairQueueing ? claimFair : claim);
    const claimed = await claimJobs(this.o.pool, handler.queue, this.workerId, handler.batchSize, this.o.leaseSeconds);
    if (claimed.length === 0) return false;

    // A job whose lease expired too many times (worker crashed on it repeatedly) is poison.
    const exhausted = claimed.filter((j) => j.attempts > j.maxAttempts);
    for (const j of exhausted) await fail(this.o.pool, j, this.workerId, new Error("exceeded max attempts (worker crashed or timed out)"), { permanent: true });
    const jobs = claimed.filter((j) => j.attempts <= j.maxAttempts);

    let failures = new Map<string, unknown>();
    const started = Date.now();
    try {
      failures = (await handler.handle(jobs)) ?? failures;
    } catch (err) {
      for (const j of jobs) failures.set(j.id, err);
    }

    await complete(this.o.pool, jobs.filter((j) => !failures.has(j.id)).map((j) => j.id), this.workerId);
    for (const j of jobs) {
      if (!failures.has(j.id)) continue;
      const err = failures.get(j.id);
      const outcome = await fail(this.o.pool, j, this.workerId, err, { permanent: isPermanent(err) });
      this.o.log.warn({ jobId: j.id, queue: j.queue, attempt: j.attempts, outcome, err: (err as Error)?.message }, "job failed");
    }
    this.o.log.debug({ queue: handler.queue, jobs: jobs.length, failed: failures.size, ms: Date.now() - started }, "batch done");
    return true;
  }

  private async connectListener(): Promise<void> {
    if (this.stopping) return;
    const client = new pg.Client({ connectionString: this.o.connectionString, keepAlive: true, application_name: "memory-worker-listener" });
    const lost = (why: string, err?: Error) => {
      if (this.listener !== client && this.listener !== null) return;
      this.o.log.warn({ err: err?.message }, `listener ${why}; falling back to polling and reconnecting`);
      this.listener = null;
      client.removeAllListeners();
      client.on("error", () => undefined); // swallow late errors from the dying socket
      client.end().catch(() => undefined);
      this.scheduleReconnect();
    };
    client.on("notification", () => this.wake());
    client.on("error", (err) => lost("errored", err));
    client.on("end", () => lost("closed"));
    try {
      await client.connect();
      await client.query(`LISTEN ${NOTIFY_CHANNEL}`);
      this.listener = client;
      this.reconnectDelay = 1_000;
      this.wake(); // anything enqueued while we were deaf is picked up now
    } catch (err) {
      this.listener = client;
      lost("failed to connect", err as Error);
    }
  }

  private scheduleReconnect(): void {
    if (this.stopping || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectListener();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30_000);
  }
}
