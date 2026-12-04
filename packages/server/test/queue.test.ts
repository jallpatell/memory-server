import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EmbeddingError } from "../src/embedding.js";
import { withTx } from "../src/db.js";
import { backoffSeconds, claim, complete, enqueue, fail, Worker, type Job } from "../src/queue.js";
import { clearJobs, makeEnv, silent, type TestEnv } from "./helpers.js";

let env: TestEnv;
beforeAll(() => {
  env = makeEnv();
});
afterAll(() => env.close());
beforeEach(() => clearJobs(env.pool));

const statusOf = async (id: string) => (await env.pool.query("SELECT status, attempts, run_at > now() AS delayed, last_error FROM jobs WHERE id = $1", [id])).rows[0];

describe("queue primitives", () => {
  it("dedupes queued jobs by key but allows a new one once the first is running", async () => {
    await enqueue(env.pool, "t", { n: 1 }, { dedupeKey: "same" });
    await enqueue(env.pool, "t", { n: 2 }, { dedupeKey: "same" });
    expect((await env.pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n).toBe(1);
    await claim(env.pool, "t", "w1", 10, 30);
    await enqueue(env.pool, "t", { n: 3 }, { dedupeKey: "same" });
    expect((await env.pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n).toBe(2);
  });

  it("concurrent claimers never receive the same job (SKIP LOCKED)", async () => {
    for (let i = 0; i < 60; i++) await enqueue(env.pool, "t", { i });
    const batches = await Promise.all([1, 2, 3, 4].map((w) => claim(env.pool, "t", `w${w}`, 25, 30)));
    const ids = batches.flat().map((j) => j.id);
    expect(ids).toHaveLength(60);
    expect(new Set(ids).size).toBe(60);
  });

  it("does not claim jobs scheduled in the future", async () => {
    await enqueue(env.pool, "t", {}, { runAt: new Date(Date.now() + 60_000) });
    expect(await claim(env.pool, "t", "w", 10, 30)).toHaveLength(0);
  });

  it("failed jobs are retried later with backoff, then become dead after max attempts", async () => {
    await enqueue(env.pool, "t", {}, { maxAttempts: 2 });
    let [job] = await claim(env.pool, "t", "w", 1, 30);
    expect(await fail(env.pool, job!, "w", new Error("boom"))).toBe("retry");
    expect(await statusOf(job!.id)).toMatchObject({ status: "queued", attempts: 1, delayed: true, last_error: "boom" });
    expect(await claim(env.pool, "t", "w", 1, 30)).toHaveLength(0); // not yet due

    await env.pool.query("UPDATE jobs SET run_at = now()");
    [job] = await claim(env.pool, "t", "w", 1, 30);
    expect(await fail(env.pool, job!, "w", new Error("boom again"))).toBe("dead");
    expect(await statusOf(job!.id)).toMatchObject({ status: "dead", attempts: 2 });
  });

  it("permanent failures skip the retries", async () => {
    await enqueue(env.pool, "t", {});
    const [job] = await claim(env.pool, "t", "w", 1, 30);
    expect(await fail(env.pool, job!, "w", new Error("bad input"), { permanent: true })).toBe("dead");
  });

  it("a crashed worker's job is reclaimed after its lease expires, and the old owner can no longer complete it", async () => {
    await enqueue(env.pool, "t", {});
    const [first] = await claim(env.pool, "t", "crashed-worker", 1, 30);
    expect(await claim(env.pool, "t", "other", 1, 30)).toHaveLength(0); // lease still valid
    await env.pool.query("UPDATE jobs SET locked_until = now() - interval '1 second'");
    const [second] = await claim(env.pool, "t", "other", 1, 30);
    expect(second!.id).toBe(first!.id);
    expect(second!.attempts).toBe(2);

    await complete(env.pool, [first!.id], "crashed-worker"); // zombie finishes late: must be a no-op
    expect(await statusOf(first!.id)).toMatchObject({ status: "running" });
    await complete(env.pool, [second!.id], "other");
    expect((await env.pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n).toBe(0);
  });

  it("a retry that collides with a newer queued job for the same key is superseded, not duplicated", async () => {
    await enqueue(env.pool, "t", { v: 1 }, { dedupeKey: "m1" });
    const [running] = await claim(env.pool, "t", "w", 1, 30);
    await enqueue(env.pool, "t", { v: 2 }, { dedupeKey: "m1" }); // newer edit arrives while the first runs
    expect(await fail(env.pool, running!, "w", new Error("transient"))).toBe("retry");
    const rows = (await env.pool.query("SELECT status, payload->>'v' AS v FROM jobs")).rows;
    expect(rows).toEqual([{ status: "queued", v: "2" }]);
  });

  it("enqueue is transactional: a rolled-back write leaves no job behind", async () => {
    await withTx(env.pool, async (c) => {
      await enqueue(c, "t", {});
      throw new Error("rollback");
    }).catch(() => undefined);
    expect((await env.pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n).toBe(0);
  });

  it("backoff grows exponentially, is capped, and is jittered", () => {
    expect(backoffSeconds(1)).toBeLessThanOrEqual(5);
    expect(backoffSeconds(3)).toBeGreaterThanOrEqual(10);
    expect(backoffSeconds(30)).toBeLessThanOrEqual(900);
  });
});

describe("Worker", () => {
  const make = (handle: (jobs: Job[]) => Promise<Map<string, unknown> | void>, over: Partial<ConstructorParameters<typeof Worker>[0]> = {}) =>
    new Worker({
      pool: env.pool,
      connectionString: env.config.DATABASE_URL,
      log: silent,
      handlers: [{ queue: "t", batchSize: 10, handle }],
      concurrency: 1,
      pollMs: 60_000, // polling effectively off: only NOTIFY can wake the worker in time
      leaseSeconds: 30,
      ...over,
    });

  const until = async (cond: () => boolean | Promise<boolean>, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("condition not met in time");
  };

  it("is woken by NOTIFY immediately (no polling delay) and completes jobs", async () => {
    const seen: unknown[] = [];
    const w = make(async (jobs) => void seen.push(...jobs.map((j) => j.payload)));
    await w.start();
    await new Promise((r) => setTimeout(r, 100)); // let it go idle
    const t0 = Date.now();
    await enqueue(env.pool, "t", { hello: "world" });
    await until(() => seen.length === 1);
    expect(Date.now() - t0).toBeLessThan(1500);
    await until(async () => (await env.pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n === 0);
    await w.stop();
  });

  it("processes a backlog in batches", async () => {
    const sizes: number[] = [];
    const w = make(async (jobs) => void sizes.push(jobs.length));
    for (let i = 0; i < 25; i++) await enqueue(env.pool, "t", { i });
    await w.start();
    await until(() => sizes.reduce((a, b) => a + b, 0) === 25);
    expect(Math.max(...sizes)).toBe(10);
    await w.stop();
  });

  it("handler errors fail only the affected jobs; permanent errors go straight to dead", async () => {
    await enqueue(env.pool, "t", { name: "good" });
    await enqueue(env.pool, "t", { name: "transient" });
    await enqueue(env.pool, "t", { name: "permanent" });
    const w = make(async (jobs) => {
      const failures = new Map<string, unknown>();
      for (const j of jobs) {
        const n = (j.payload as { name: string }).name;
        if (n === "transient") failures.set(j.id, new EmbeddingError("503", true));
        if (n === "permanent") failures.set(j.id, new EmbeddingError("400", false));
      }
      return failures;
    });
    await w.start();
    await until(async () => (await env.pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n === 2);
    await w.stop();
    const rows = (await env.pool.query("SELECT payload->>'name' AS name, status FROM jobs ORDER BY 1")).rows;
    expect(rows).toEqual([{ name: "permanent", status: "dead" }, { name: "transient", status: "queued" }]);
  });

  it("stop() waits for the in-flight batch to finish", async () => {
    let finished = false;
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const w = make(async () => {
      started();
      await new Promise((r) => setTimeout(r, 300));
      finished = true;
    });
    await enqueue(env.pool, "t", {});
    await w.start();
    await startedP;
    await w.stop();
    expect(finished).toBe(true);
    expect((await env.pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n).toBe(0);
  });
});
