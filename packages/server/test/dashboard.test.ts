import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dashboardRoutes } from "../src/routes/dashboard.js";

describe("C5 Review & Debug Dashboard (dashboardRoutes)", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(dashboardRoutes);
  });

  afterAll(async () => {
    await app.close();
  });

  it("serves 200 text/html with strict CSP nonce and security headers at GET /dashboard and GET /dashboard/", async () => {
    for (const url of ["/dashboard", "/dashboard/"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["cache-control"]).toContain("no-store");

      const csp = String(res.headers["content-security-policy"] ?? "");
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'none'");
      expect(csp).not.toContain("'unsafe-inline'");
      expect(csp).not.toContain("'unsafe-eval'");

      const nonceMatch = /script-src 'nonce-([^']+)'/.exec(csp);
      expect(nonceMatch).not.toBeNull();
      const nonce = nonceMatch![1]!;
      expect(csp).toContain(`style-src 'nonce-${nonce}'`);

      const html = res.body;
      expect(html).toContain(`<style nonce="${nonce}">`);
      expect(html).toContain(`<script nonce="${nonce}">`);
    }
  });

  it("generates a fresh CSP nonce on every request", async () => {
    const r1 = await app.inject({ method: "GET", url: "/dashboard" });
    const r2 = await app.inject({ method: "GET", url: "/dashboard" });
    expect(r1.headers["content-security-policy"]).not.toBe(r2.headers["content-security-policy"]);
  });

  it("includes all C5 UI sections, controls, and API endpoints", async () => {
    const res = await app.inject({ method: "GET", url: "/dashboard" });
    const html = res.body;

    // 1. API-key sign-in / tenant & namespace selector + /readyz health badge
    expect(html).toContain("api-key-input");
    expect(html).toContain("sessionStorage");
    expect(html).toContain("tenant-display");
    expect(html).toContain("namespace-select");
    expect(html).toContain("health-badge");
    expect(html).toContain("/readyz");

    // 2. Browse & search memories with filters
    expect(html).toContain("browse-query");
    expect(html).toContain("browse-category");
    expect(html).toContain("browse-trust");
    expect(html).toContain("browse-asof");
    expect(html).toContain("browse-include-quarantined");
    expect(html).toContain("/v1/memories");
    expect(html).toContain("/v1/search");

    // 3. Inspect detail, edit with expectedRevision, delete, revision history
    expect(html).toContain("edit-memory-form");
    expect(html).toContain("expectedRevision");
    expect(html).toContain("delete-memory-btn");
    expect(html).toContain("/history");

    // 4. Review Queue tab
    expect(html).toContain("tab-review");
    expect(html).toContain("review-confidence-threshold");
    expect(html).toContain("Approve (Trusted)");
    expect(html).toContain("Reject (Delete)");

    // 5. Search Debug View (B7)
    expect(html).toContain("tab-debug");
    expect(html).toContain("explain: true");
    expect(html).toContain("assembleContext: true");
    for (const signal of ["vector", "bm25", "entity", "recency", "temporal"]) {
      expect(html).toContain(`"${signal}"`);
    }
    expect(html).toContain("dbg-context-text");
    expect(html).toContain("/v1/search/why-not");

    // 6. Usage, Audit & Quotas tab
    expect(html).toContain("tab-governance");
    expect(html).toContain("/v1/audit");
    expect(html).toContain("/v1/export");
    expect(html).toContain("/v1/quotas");
  });

  it("enforces C3 XSS hygiene and embeds no inline unescaped secrets or localStorage key storage", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/dashboard?probe=%3Cscript%3Ealert(1)%3C%2Fscript%3E",
    });
    const html = res.body;

    // Must never reflect query parameters
    expect(html).not.toContain("alert(1)");

    // Safe DOM construction only
    expect(html).toContain("textContent");
    expect(html).toContain("createTextNode");
    expect(html).not.toMatch(/\binnerHTML\b/i);
    expect(html).not.toMatch(/\bouterHTML\b/i);
    expect(html).not.toMatch(/\binsertAdjacentHTML\b/i);
    expect(html).not.toMatch(/document\.write\s*\(/i);
    expect(html).not.toMatch(/\beval\s*\(/i);
    expect(html).not.toMatch(/new\s+Function\s*\(/);

    // Strict CSP compliance: no inline style= or inline on*= event attributes, and no .style.display overrides
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toMatch(/\son(?:click|submit|change|load|error)=/i);
    expect(html).not.toContain(".style.display");

    // No persistent localStorage secret storage or hardcoded credentials
    expect(html).not.toContain("localStorage");
    expect(html).not.toMatch(/mk_[A-Za-z0-9]{10,}/);
    expect(html).not.toMatch(/postgres(?:ql)?:\/\//i);
    expect(html).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{12,}/);
  });

  it("supports a custom basePath option", async () => {
    const customApp = Fastify();
    await customApp.register(dashboardRoutes, { basePath: "/console" });
    try {
      const r1 = await customApp.inject({ method: "GET", url: "/console" });
      const r2 = await customApp.inject({ method: "GET", url: "/console/" });
      expect(r1.statusCode).toBe(200);
      expect(r2.statusCode).toBe(200);
      expect(r1.headers["content-type"]).toBe("text/html; charset=utf-8");
    } finally {
      await customApp.close();
    }
  });
});
