import { describe, expect, it } from "vitest";
import { ValidationError } from "../src/errors.js";
import { applyPiiPolicy, detectPii, luhnCheck, tokenizePiiValue } from "../src/pii.js";

describe("C4: PII detection & redaction/tokenization", () => {
  it("detects email, phone, SSN, Luhn-valid credit cards, bearer/API keys, and IPv4 with typed spans", () => {
    const sample = [
      "Contact alice.smith@example.com or +1-415-555-0199.",
      "SSN is 123-45-6789 and card is 4111 1111 1111 1111.",
      "Auth: Bearer tok_abcdefghijklmnopqrstuvwxyz1234 and key sk-proj-abcdef1234567890abcdef.",
      "Server IP is 192.168.10.42.",
    ].join(" ");

    const res = detectPii(sample);
    expect(res.hasPii).toBe(true);
    expect(res.piiFlags).toEqual(
      expect.arrayContaining(["EMAIL", "PHONE", "SSN", "CREDIT_CARD", "API_KEY", "IPV4"]),
    );

    const byType = new Map<string, string[]>();
    for (const span of res.spans) {
      expect(sample.slice(span.start, span.end)).toBe(span.value);
      const list = byType.get(span.type) ?? [];
      list.push(span.value);
      byType.set(span.type, list);
    }

    expect(byType.get("EMAIL")).toEqual(["alice.smith@example.com"]);
    expect(byType.get("PHONE")).toEqual(["+1-415-555-0199"]);
    expect(byType.get("SSN")).toEqual(["123-45-6789"]);
    expect(byType.get("CREDIT_CARD")).toEqual(["4111 1111 1111 1111"]);
    expect(byType.get("API_KEY")).toEqual([
      "Bearer tok_abcdefghijklmnopqrstuvwxyz1234",
      "sk-proj-abcdef1234567890abcdef",
    ]);
    expect(byType.get("IPV4")).toEqual(["192.168.10.42"]);

    // Spans are strictly non-overlapping and sorted
    for (let i = 1; i < res.spans.length; i++) {
      expect(res.spans[i]!.start).toBeGreaterThanOrEqual(res.spans[i - 1]!.end);
    }
  });

  it("enforces Luhn check for credit cards and avoids false positives on dates/versions", () => {
    expect(luhnCheck("4111111111111111")).toBe(true);
    expect(luhnCheck("4111 1111 1111 1112")).toBe(false);
    expect(luhnCheck("0000000000000000")).toBe(false);

    const nonPii =
      "Release v1.2.3.4 shipped on 2025-03-15 with invalid card 4111-1111-1111-1112 and bad ip 999.10.10.10.";
    const res = detectPii(nonPii);
    expect(res.hasPii).toBe(false);
    expect(res.spans).toEqual([]);
    expect(res.piiFlags).toEqual([]);
  });

  it("supports allow, redact, and deterministic HMAC tokenize policies", () => {
    const text = "Email bob@acme.org, SSN 321-65-4321, key mk_test_secret_token_1234567890";

    const allowed = applyPiiPolicy(text, "allow");
    expect(allowed.text).toBe(text);
    expect(allowed.modified).toBe(false);
    expect(allowed.piiFlags).toEqual(["EMAIL", "SSN", "API_KEY"]);

    const redacted = applyPiiPolicy(text, "redact");
    expect(redacted.modified).toBe(true);
    expect(redacted.text).toBe("Email [REDACTED:EMAIL], SSN [REDACTED:SSN], key [REDACTED:API_KEY]");

    const tok1 = applyPiiPolicy(text, "tokenize", "secret-key-a");
    const tok2 = applyPiiPolicy(text, "tokenize", "secret-key-a");
    const tokDifferent = applyPiiPolicy(text, "tokenize", "secret-key-b");

    expect(tok1.modified).toBe(true);
    expect(tok1.text).toBe(tok2.text);
    expect(tok1.text).not.toBe(tokDifferent.text);
    expect(tok1.text).not.toContain("bob@acme.org");
    expect(tok1.text).not.toContain("321-65-4321");
    expect(tok1.text).toContain(tokenizePiiValue("EMAIL", "bob@acme.org", "secret-key-a"));
    expect(tok1.text).toMatch(/^Email \[PII:EMAIL:[0-9a-f]{16}\], SSN \[PII:SSN:[0-9a-f]{16}\], key \[PII:API_KEY:[0-9a-f]{16}\]$/);
  });

  it("rejects unknown PII policies", () => {
    expect(() => applyPiiPolicy("hello", "drop" as never)).toThrow(ValidationError);
  });
});
