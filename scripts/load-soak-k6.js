/**
 * Memory Server — k6 Load & Soak Test (D5.6 / D4.4 / SCL-01 / SCL-02)
 *
 * Validates sustained 200+ QPS search & write throughput across 1M / 10M memory
 * corpus sizes against GA KPI targets:
 *   - LAT-01: Write acknowledgment p95 <= 100 ms
 *   - LAT-05: Search p50 <= 100 ms (cached query embedding)
 *   - LAT-06: Search p95 <= 300 ms (cached) / LAT-07 <= 600 ms (hosted)
 *   - REL-05: 5xx error rate <= 0.1% (0.001)
 *   - SCL-02: Sustained search throughput >= 200 QPS
 *
 * Usage:
 *   k6 run -e BASE_URL=http://127.0.0.1:8788 -e API_KEY=mem_... scripts/load-soak-k6.js
 *   k6 run -e BASE_URL=https://memory.example.com -e API_KEY=mem_... \
 *     -e SCALE=10m -e TARGET_QPS=200 -e SOAK_DURATION=30m scripts/load-soak-k6.js
 */
import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

const BASE_URL = (__ENV.BASE_URL || "http://127.0.0.1:8788").replace(/\/+$/, "");
const API_KEY = __ENV.API_KEY || "";
const NOISY_API_KEY = __ENV.NOISY_API_KEY || API_KEY;
const NAMESPACE = __ENV.NAMESPACE || "load-test";
const SCALE = (__ENV.SCALE || "1m").toLowerCase(); // "1m" | "10m"
const TARGET_QPS = Number(__ENV.TARGET_QPS || 200);
const WRITE_QPS = Number(__ENV.WRITE_QPS || 40);
const SOAK_DURATION = __ENV.SOAK_DURATION || "10m";
const SEARCH_P95_MS = Number(__ENV.SEARCH_P95_MS || 300);

const writeDuration = new Trend("memory_write_duration_ms", true);
const searchDuration = new Trend("memory_search_duration_ms", true);
const contextDuration = new Trend("memory_context_duration_ms", true);
const server5xxRate = new Rate("memory_server_5xx_rate");
const abstainedTotal = new Counter("memory_search_abstained_total");

const QUERIES = [
  "What database engine and index configuration does the user prefer?",
  "Where did the user relocate last spring and what timezone are they in?",
  "Which deployment platform and observability stack are approved for production?",
  "What dietary restrictions and coffee preferences were recorded?",
  "What is the current recovery point objective and backup retention policy?",
  "Who is the lead contact for the security compliance audit?",
];

const FACTS = [
  "The production database uses PostgreSQL 17 with pgvector HNSW and halfvec quantization.",
  "Customer data residency is pinned to eu-central-1 with 30-day PITR backup retention.",
  "Observability exports Prometheus metrics on /metrics and enforces 99.9% SLO burn alerts.",
  "The team standardized on LangChain and Vercel AI SDK integrations with untrusted-data framing.",
  "Key rotation runs every 90 days with a 1-hour dual-key overlap window.",
];

export const options = {
  scenarios: {
    // Sustained 200+ QPS hybrid search & context assembly against 1M/10M corpus
    search_sustained: {
      executor: "constant-arrival-rate",
      rate: TARGET_QPS,
      timeUnit: "1s",
      duration: SOAK_DURATION,
      preAllocatedVUs: Math.max(50, Math.ceil(TARGET_QPS * 0.5)),
      maxVUs: Math.max(200, TARGET_QPS * 2),
      exec: "runSearch",
    },
    // Concurrent writes & conversation ingest (verifies LAT-01 <= 100ms under search load)
    write_sustained: {
      executor: "constant-arrival-rate",
      rate: WRITE_QPS,
      timeUnit: "1s",
      duration: SOAK_DURATION,
      preAllocatedVUs: Math.max(20, WRITE_QPS),
      maxVUs: Math.max(80, WRITE_QPS * 3),
      exec: "runWrite",
    },
    // Optional noisy-neighbour stress burst to validate fair queueing & isolation (D4.4)
    noisy_neighbour: {
      executor: "ramping-arrival-rate",
      startRate: 5,
      timeUnit: "1s",
      preAllocatedVUs: 20,
      maxVUs: 100,
      stages: [
        { target: 5, duration: "1m" },
        { target: 50, duration: "2m" },
        { target: 5, duration: "1m" },
      ],
      exec: "runNoisyNeighbour",
    },
  },
  thresholds: {
    // LAT-01: Write acknowledgment p95 <= 100 ms
    memory_write_duration_ms: ["p(95)<=100"],
    // LAT-05 / LAT-06: Search p50 <= 100 ms, p95 <= 300 ms (or SEARCH_P95_MS)
    memory_search_duration_ms: ["p(50)<=100", `p(95)<=${SEARCH_P95_MS}`],
    // REL-05: 5xx error rate <= 0.1%
    memory_server_5xx_rate: ["rate<=0.001"],
    http_req_failed: ["rate<0.01"],
  },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
};

function authHeaders(key, extra = {}) {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${key}`,
    ...extra,
  };
}

export function setup() {
  if (!API_KEY) {
    throw new Error("API_KEY environment variable is required (e.g. -e API_KEY=mem_...)");
  }

  const ready = http.get(`${BASE_URL}/readyz`);
  if (ready.status !== 200) {
    throw new Error(`/readyz check failed with status ${ready.status}: ${ready.body}`);
  }

  // Seed baseline facts across namespaces so search hits remain realistic even on an empty DB
  const seedCount = SCALE === "10m" ? 50 : 25;
  for (let i = 0; i < seedCount; i += 1) {
    const key = `seed-${SCALE}-${i}`;
    http.post(
      `${BASE_URL}/v1/memories`,
      JSON.stringify({
        namespace: NAMESPACE,
        key,
        text: `${FACTS[i % FACTS.length]} (corpus=${SCALE}, item=${i})`,
        source: "k6:setup",
        category: i % 2 === 0 ? "infrastructure" : "policy",
      }),
      { headers: authHeaders(API_KEY, { "Idempotency-Key": `k6-setup-${SCALE}-${i}` }) },
    );
  }

  return { scale: SCALE, targetQps: TARGET_QPS };
}

export function runSearch() {
  const q = QUERIES[(__VU + __ITER) % QUERIES.length];
  const useContext = __ITER % 5 === 0;
  const endpoint = useContext ? "/v1/context" : "/v1/search";
  const payload = JSON.stringify({
    namespace: NAMESPACE,
    query: q,
    limit: 10,
    ...(useContext ? { tokenBudget: 2000, assembleContext: true } : {}),
  });

  const res = http.post(`${BASE_URL}${endpoint}`, payload, {
    headers: authHeaders(API_KEY),
    tags: { endpoint },
  });

  server5xxRate.add(res.status >= 500);
  if (useContext) {
    contextDuration.add(res.timings.duration);
  } else {
    searchDuration.add(res.timings.duration);
  }

  const ok = check(res, {
    "search status 200": (r) => r.status === 200,
    "search returns hits array": (r) => {
      try {
        const body = r.json();
        if (body && body.abstained) abstainedTotal.add(1);
        return Array.isArray(body && body.hits);
      } catch {
        return false;
      }
    },
  });
  if (!ok && res.status === 429) {
    sleep(0.05);
  }
}

export function runWrite() {
  const id = `k6-${__VU}-${__ITER}`;
  const isIngest = __ITER % 4 === 0;

  if (isIngest) {
    const res = http.post(
      `${BASE_URL}/v1/conversations/messages`,
      JSON.stringify({
        namespace: NAMESPACE,
        sessionId: `k6-sess-${__VU}`,
        extract: false,
        messages: [
          {
            messageId: id,
            role: "user",
            content: `${FACTS[__ITER % FACTS.length]} (ingest=${id})`,
            timestamp: new Date().toISOString(),
            source: "k6:soak-ingest",
          },
        ],
      }),
      { headers: authHeaders(API_KEY), tags: { endpoint: "/v1/conversations/messages" } },
    );
    server5xxRate.add(res.status >= 500);
    writeDuration.add(res.timings.duration);
    check(res, { "ingest accepted (202)": (r) => r.status === 202 });
    return;
  }

  const res = http.post(
    `${BASE_URL}/v1/memories`,
    JSON.stringify({
      namespace: NAMESPACE,
      key: `soak-${__VU % 100}-${__ITER % 500}`,
      text: `${FACTS[__ITER % FACTS.length]} (iter=${__ITER})`,
      source: "k6:soak-put",
      ttlSeconds: 3600,
    }),
    {
      headers: authHeaders(API_KEY, { "Idempotency-Key": `k6-put-${__VU}-${__ITER}` }),
      tags: { endpoint: "/v1/memories" },
    },
  );
  server5xxRate.add(res.status >= 500);
  writeDuration.add(res.timings.duration);
  check(res, { "put status 200/201/409": (r) => r.status === 200 || r.status === 201 || r.status === 409 });
}

export function runNoisyNeighbour() {
  const res = http.post(
    `${BASE_URL}/v1/conversations/messages`,
    JSON.stringify({
      namespace: "noisy-neighbour",
      sessionId: `noisy-${__VU}`,
      extract: true,
      messages: [
        {
          messageId: `noisy-${__VU}-${__ITER}`,
          role: "user",
          content: "Noisy neighbour burst message for fair-queueing isolation verification.",
          timestamp: new Date().toISOString(),
          source: "k6:noisy-neighbour",
        },
      ],
    }),
    { headers: authHeaders(NOISY_API_KEY), tags: { endpoint: "noisy-neighbour" } },
  );
  server5xxRate.add(res.status >= 500);
  check(res, { "noisy neighbour handled (202 or 429)": (r) => r.status === 202 || r.status === 429 });
}

export function handleSummary(data) {
  const summary = {
    scale: SCALE,
    targetQps: TARGET_QPS,
    metrics: {
      requestsTotal: data.metrics.http_reqs?.values?.count ?? 0,
      achievedRps: data.metrics.http_reqs?.values?.rate ?? 0,
      writeP95Ms: data.metrics.memory_write_duration_ms?.values?.["p(95)"] ?? null,
      searchP50Ms: data.metrics.memory_search_duration_ms?.values?.med ?? null,
      searchP95Ms: data.metrics.memory_search_duration_ms?.values?.["p(95)"] ?? null,
      contextP95Ms: data.metrics.memory_context_duration_ms?.values?.["p(95)"] ?? null,
      server5xxRate: data.metrics.memory_server_5xx_rate?.values?.rate ?? 0,
    },
  };
  return {
    stdout: `\n=== Memory Server k6 Capacity Summary ===\n${JSON.stringify(summary, null, 2)}\n`,
  };
}
