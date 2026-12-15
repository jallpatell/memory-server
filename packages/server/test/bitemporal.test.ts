import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  extractTemporalWindow,
  filterBitemporal,
  getSupersessionChain,
  isActiveAt,
  overlapsTimeRange,
  queryMemoriesBitemporal,
  resolveRelativeDate,
  supersedeMemory,
} from "../src/bitemporal.js";
import { makeEnv, newTenant, type TestEnv } from "./helpers.js";

let env: TestEnv;

beforeAll(() => {
  env = makeEnv();
});

afterAll(async () => {
  await env.close();
});

describe("A3 bitemporal model & relative date resolution", () => {
  it("resolves relative dates anchored on message timestamp in UTC", () => {
    // Anchor: Wednesday 2026-04-15T14:30:00Z
    const anchor = "2026-04-15T14:30:00.000Z";

    expect(resolveRelativeDate("yesterday", anchor)?.validFrom.toISOString()).toBe("2026-04-14T00:00:00.000Z");
    expect(resolveRelativeDate("tomorrow", anchor)?.validFrom.toISOString()).toBe("2026-04-16T00:00:00.000Z");
    expect(resolveRelativeDate("last Friday", anchor)?.validFrom.toISOString()).toBe("2026-04-10T00:00:00.000Z");
    expect(resolveRelativeDate("next Monday", anchor)?.validFrom.toISOString()).toBe("2026-04-20T00:00:00.000Z");
    expect(resolveRelativeDate("next month", anchor)?.validFrom.toISOString()).toBe("2026-05-01T00:00:00.000Z");
    expect(resolveRelativeDate("last month", anchor)?.validFrom.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(resolveRelativeDate("2 weeks ago", anchor)?.validFrom.toISOString()).toBe("2026-04-01T00:00:00.000Z");
    expect(resolveRelativeDate("in 3 days", anchor)?.validFrom.toISOString()).toBe("2026-04-18T00:00:00.000Z");

    const in2025 = resolveRelativeDate("in 2025", anchor);
    expect(in2025?.validFrom.toISOString()).toBe("2025-01-01T00:00:00.000Z");
    expect(in2025?.validTo?.toISOString()).toBe("2026-01-01T00:00:00.000Z");

    const march2025 = resolveRelativeDate("March 2025", anchor);
    expect(march2025?.validFrom.toISOString()).toBe("2025-03-01T00:00:00.000Z");
    expect(march2025?.validTo).toBeNull();

    const embedded = extractTemporalWindow("I moved to Seattle last Friday.", anchor);
    expect(embedded.validFrom.toISOString()).toBe("2026-04-10T00:00:00.000Z");
    expect(embedded.resolvedExpression).toBe("last Friday");
  });

  it("evaluates pure asOf, transactionAsOf, and timeRange predicates accurately", () => {
    const records = [
      {
        id: "1",
        validFrom: "2024-01-01T00:00:00Z",
        validTo: "2025-06-01T00:00:00Z",
        ingestedAt: "2024-01-02T00:00:00Z",
      },
      {
        id: "2",
        validFrom: "2025-06-01T00:00:00Z",
        validTo: null,
        ingestedAt: "2025-06-02T00:00:00Z",
      },
    ];

    expect(isActiveAt(records[0]!, "2025-03-01T00:00:00Z")).toBe(true);
    expect(isActiveAt(records[0]!, "2025-06-01T00:00:00Z")).toBe(false);
    expect(isActiveAt(records[1]!, "2025-06-01T00:00:00Z")).toBe(true);

    // Transaction-time check: at 2025-06-01T12:00Z, record 2 wasn't ingested until 2025-06-02
    expect(isActiveAt(records[1]!, "2025-06-01T12:00:00Z", "2025-06-01T12:00:00Z")).toBe(false);

    expect(overlapsTimeRange(records[0]!, { from: "2025-05-01T00:00:00Z", to: "2025-07-01T00:00:00Z" })).toBe(true);
    expect(overlapsTimeRange(records[0]!, { from: "2025-06-01T00:00:00Z", to: "2025-07-01T00:00:00Z" })).toBe(false);

    expect(filterBitemporal(records, { asOf: "2025-03-01T00:00:00Z" }).map((r) => r.id)).toEqual(["1"]);
    expect(filterBitemporal(records, { asOf: "2026-01-01T00:00:00Z" }).map((r) => r.id)).toEqual(["2"]);
    expect(filterBitemporal(records).map((r) => r.id)).toEqual(["2"]);
  });

  it("retains full history on supersession and answers 'Where does the user live now vs in 2025?'", async () => {
    const t = await newTenant(env.pool);

    const insertMem = async (params: {
      key: string;
      text: string;
      validFrom: string;
      ingestedAt: string;
    }): Promise<string> => {
      const { rows } = await env.pool.query<{ id: string }>(
        `INSERT INTO memories (tenant_id, namespace, key, text, source, revision, valid_from, ingested_at, category)
         VALUES ($1, 'geo', $2, $3, 'test', 1, $4::timestamptz, $5::timestamptz, 'location')
         RETURNING id`,
        [t.tenantId, params.key, params.text, params.validFrom, params.ingestedAt],
      );
      return rows[0]!.id;
    };

    const nycId = await insertMem({
      key: "loc-nyc",
      text: "User lives in New York City.",
      validFrom: "2023-01-01T00:00:00Z",
      ingestedAt: "2023-01-01T00:00:00Z",
    });
    const austinId = await insertMem({
      key: "loc-austin",
      text: "User moved to Austin.",
      validFrom: "2025-01-15T00:00:00Z",
      ingestedAt: "2025-01-15T00:00:00Z",
    });
    await supersedeMemory(env.pool, {
      tenantId: t.tenantId,
      oldMemoryId: nycId,
      newMemoryId: austinId,
      supersededAt: "2025-01-15T00:00:00Z",
    });

    const seattleId = await insertMem({
      key: "loc-seattle",
      text: "User moved to Seattle.",
      validFrom: "2026-03-01T00:00:00Z",
      ingestedAt: "2026-03-01T00:00:00Z",
    });
    await supersedeMemory(env.pool, {
      tenantId: t.tenantId,
      oldMemoryId: austinId,
      newMemoryId: seattleId,
      supersededAt: "2026-03-01T00:00:00Z",
    });

    // "Where does the user live now?" -> Seattle (default active query)
    const liveNow = await queryMemoriesBitemporal(env.pool, {
      tenantId: t.tenantId,
      namespace: "geo",
    });
    expect(liveNow.map((m) => m.key)).toEqual(["loc-seattle"]);

    // "Where did the user live in mid-2025?" -> Austin (asOf = 2025-06-01)
    const in2025 = await queryMemoriesBitemporal(env.pool, {
      tenantId: t.tenantId,
      namespace: "geo",
      asOf: "2025-06-01T00:00:00Z",
    });
    expect(in2025.map((m) => m.key)).toEqual(["loc-austin"]);

    // "Where did the user live in 2024?" -> New York City
    const in2024 = await queryMemoriesBitemporal(env.pool, {
      tenantId: t.tenantId,
      namespace: "geo",
      asOf: "2024-06-01T00:00:00Z",
    });
    expect(in2024.map((m) => m.key)).toEqual(["loc-nyc"]);

    // timeRange spanning 2025 returns Austin (and not NYC if starting 2025-02-01)
    const range2025 = await queryMemoriesBitemporal(env.pool, {
      tenantId: t.tenantId,
      namespace: "geo",
      timeRange: { from: "2025-02-01T00:00:00Z", to: "2025-12-31T23:59:59Z" },
    });
    expect(range2025.map((m) => m.key)).toEqual(["loc-austin"]);

    // Full 3-hop supersession chain preserved without overwriting history
    const chain = await getSupersessionChain(env.pool, t.tenantId, austinId);
    expect(chain.map((c) => c.key)).toEqual(["loc-nyc", "loc-austin", "loc-seattle"]);
    expect(chain[0]!.supersededById).toBe(austinId);
    expect(chain[1]!.supersedesId).toBe(nycId);
    expect(chain[1]!.supersededById).toBe(seattleId);
    expect(chain[2]!.supersedesId).toBe(austinId);
    expect(chain[2]!.validTo).toBeNull();
  });
});
