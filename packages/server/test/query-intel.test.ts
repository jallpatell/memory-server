import { describe, expect, it } from "vitest";
import {
  executeMultiHop,
  parseTimeIntent,
  planMultiHopSubqueries,
  rewriteQuery,
} from "../src/query-intel.js";

describe("B3 Query Understanding (Rewriting, Time-Intent, Multi-Hop)", () => {
  describe("rewriteQuery", () => {
    it("resolves third-person pronouns from recent conversation turns", () => {
      const r1 = rewriteQuery("Where does she work now?", [
        { role: "user", content: "My wife Priya joined Acme Robotics last fall." },
      ]);
      expect(r1.changed).toBe(true);
      expect(r1.resolvedEntities).toContain("Priya");
      expect(r1.rewrittenQuery).toContain("Priya");
      expect(r1.rewrittenQuery).not.toMatch(/\bshe\b/i);

      const r2 = rewriteQuery("What is his favorite coffee and what did we do there?", [
        { role: "user", content: "Marcus Chen and I visited Kyoto in October." },
      ]);
      expect(r2.changed).toBe(true);
      expect(r2.rewrittenQuery).toContain("Marcus Chen's");
      expect(r2.rewrittenQuery).toContain("Kyoto");

      const r3 = rewriteQuery("What version of it are we using?", [
        { role: "user", content: "We migrated the memory store to PostgreSQL." },
      ]);
      expect(r3.changed).toBe(true);
      expect(r3.rewrittenQuery).toContain("PostgreSQL");
    });

    it("preserves dummy expletives and resolves elliptical follow-ups", () => {
      const expletive = rewriteQuery("Is there a backup policy for PostgreSQL?", [
        { role: "user", content: "We visited Tokyo." },
      ]);
      expect(expletive.rewrittenQuery).toBe("Is there a backup policy for PostgreSQL?");

      const ellipsisTime = rewriteQuery("What about in 2025?", [
        { role: "user", content: "Where did Alice Chen live in 2023?" },
      ]);
      expect(ellipsisTime.changed).toBe(true);
      expect(ellipsisTime.strategy).toBe("ellipsis");
      expect(ellipsisTime.rewrittenQuery).toContain("Alice Chen live");
      expect(ellipsisTime.rewrittenQuery).toContain("2025");

      const ellipsisFollow = rewriteQuery("And his sister?", [
        { role: "user", content: "Where does Marcus live?" },
      ]);
      expect(ellipsisFollow.changed).toBe(true);
      expect(ellipsisFollow.rewrittenQuery).toContain("Marcus");
      expect(ellipsisFollow.rewrittenQuery.toLowerCase()).toContain("sister");
    });
  });

  describe("parseTimeIntent", () => {
    const ref = new Date("2026-06-15T12:00:00.000Z");

    it("resolves 'last March' relative to referenceNow", () => {
      // In June 2026, 'last March' -> March 2026
      const juneRes = parseTimeIntent("What project did Alice start last March?", ref);
      expect(juneRes.timeRange).toEqual({
        from: "2026-03-01T00:00:00.000Z",
        to: "2026-03-31T23:59:59.999Z",
      });

      // In February 2026, 'last March' -> March 2025
      const febRes = parseTimeIntent(
        "What project did Alice start last March?",
        "2026-02-10T08:00:00.000Z",
      );
      expect(febRes.timeRange).toEqual({
        from: "2025-03-01T00:00:00.000Z",
        to: "2025-03-31T23:59:59.999Z",
      });
    });

    it("resolves 'last week', 'in 2025', 'yesterday', 'before <month/year>', and 'since <date>'", () => {
      const lw = parseTimeIntent("What bugs happened last week?", ref);
      expect(lw.timeRange).toEqual({
        from: "2026-06-08T00:00:00.000Z",
        to: "2026-06-15T12:00:00.000Z",
      });

      const y2025 = parseTimeIntent("Where did Bob live in 2025?", ref);
      expect(y2025.timeRange).toEqual({
        from: "2025-01-01T00:00:00.000Z",
        to: "2025-12-31T23:59:59.999Z",
      });

      const yest = parseTimeIntent("What did I deploy yesterday?", ref);
      expect(yest.timeRange).toEqual({
        from: "2026-06-14T00:00:00.000Z",
        to: "2026-06-14T23:59:59.999Z",
      });

      const beforeMonthYear = parseTimeIntent("What job did Priya hold before March 2025?", ref);
      expect(beforeMonthYear.timeRange).toEqual({
        to: "2025-02-28T23:59:59.999Z",
      });

      const sinceDate = parseTimeIntent("What decisions were made since 2025-04-10?", ref);
      expect(sinceDate.timeRange).toEqual({
        from: "2025-04-10T00:00:00.000Z",
      });

      const asOfQuery = parseTimeIntent("Where did Alice live as of 2025-05-01?", ref);
      expect(asOfQuery.asOf).toBe("2025-05-01T00:00:00.000Z");
    });
  });

  describe("planMultiHopSubqueries and executeMultiHop", () => {
    it("plans bridge, comparison, and conjunctive subqueries bounded by maxHops", () => {
      const bridge = planMultiHopSubqueries("What city does Alice's manager live in?", 3);
      expect(bridge.isMultiHop).toBe(true);
      expect(bridge.strategy).toBe("bridge");
      expect(bridge.hops.length).toBe(2);
      expect(bridge.hops[0]!.extractBridgeEntity).toBe(true);
      expect(bridge.hops[1]!.dependsOnHop).toBe(1);

      const cmp = planMultiHopSubqueries("Compare Alice's team and Bob's team?", 3);
      expect(cmp.isMultiHop).toBe(true);
      expect(cmp.strategy).toBe("comparison");
      expect(cmp.hops.length).toBe(2);

      const conj = planMultiHopSubqueries(
        "Where does Alice live; what database does Project Apollo use; and when was it launched?",
        2,
      );
      expect(conj.isMultiHop).toBe(true);
      expect(conj.hops.length).toBe(2); // capped by maxHops=2
    });

    it("resolves bridge entity across hops and deduplicates hits", async () => {
      const seenQueries: string[] = [];
      const res = await executeMultiHop(
        "What city does Alice's manager live in?",
        async (subquery) => {
          seenQueries.push(subquery);
          if (subquery.includes("manager")) {
            return [{ id: "m1", text: "Marcus Chen is Alice's engineering manager." }];
          }
          if (subquery.includes("Marcus Chen")) {
            return [
              { id: "m1", text: "Marcus Chen is Alice's engineering manager." },
              { id: "m2", text: "Marcus Chen lives in Portland." },
            ];
          }
          return [];
        },
        { maxHops: 3, perStageBudgetMs: 300, totalBudgetMs: 1_000 },
      );

      expect(res.budgetExceeded).toBe(false);
      expect(res.degraded).toBe(false);
      expect(seenQueries.length).toBe(2);
      expect(seenQueries[1]).toContain("Marcus Chen");
      expect(res.hits.map((h) => h.id)).toEqual(["m1", "m2"]);
      expect(res.stages[0]!.bridgeEntities).toContain("Marcus Chen");
    });

    it("enforces strict per-stage and total time-budget guardrails", async () => {
      const res = await executeMultiHop(
        "Compare Project Alpha and Project Beta and Project Gamma",
        async (subquery) => {
          if (subquery.includes("Alpha")) {
            return [{ id: "alpha-1", text: "Project Alpha status is green." }];
          }
          // Simulate a hung stage that ignores AbortSignal
          await new Promise((r) => setTimeout(r, 400));
          return [{ id: "never", text: "too late" }];
        },
        { maxHops: 3, perStageBudgetMs: 40, totalBudgetMs: 55 },
      );

      expect(res.budgetExceeded).toBe(true);
      expect(res.degraded).toBe(true);
      expect(res.totalLatencyMs).toBeLessThan(200);
      expect(res.hits.map((h) => h.id)).toEqual(["alpha-1"]);
      expect(res.stages[0]!.status).toBe("ok");
      expect(res.stages[1]!.status).toBe("timeout");
    });
  });
});
