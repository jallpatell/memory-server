import { createHmac, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { UnauthorizedError, ValidationError } from "../src/errors.js";
import {
  OAuthTokenVerifier,
  buildProtectedResourceMetadata,
  type JwksDocument,
} from "../src/oauth.js";
import { createPlatformRoutes } from "../src/routes/platform.js";

function b64urlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

function signHs256Jwt(header: Record<string, unknown>, payload: Record<string, unknown>, secret: string): string {
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const sig = createHmac("sha256", secret).update(input).digest("base64url");
  return `${input}.${sig}`;
}

function signRs256Jwt(header: Record<string, unknown>, payload: Record<string, unknown>, privateKey: KeyObject): string {
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const signer = createSign("RSA-SHA256");
  signer.update(input);
  signer.end();
  const sig = signer.sign(privateKey).toString("base64url");
  return `${input}.${sig}`;
}

describe("D2: OAuth 2.1 for MCP & RFC 9728 metadata", () => {
  it("builds RFC 9728 protected resource metadata", () => {
    const meta = buildProtectedResourceMetadata({
      resource: "https://memory.example.com",
      authorizationServers: ["https://auth.example.com"],
      scopesSupported: ["read", "write", "memories:read", "memories:write"],
      jwksUri: "https://auth.example.com/.well-known/jwks.json",
      resourceDocumentation: "https://memory.example.com/openapi.json",
    });

    expect(meta).toEqual({
      resource: "https://memory.example.com",
      authorization_servers: ["https://auth.example.com"],
      scopes_supported: ["read", "write", "memories:read", "memories:write"],
      bearer_methods_supported: ["header"],
      jwks_uri: "https://auth.example.com/.well-known/jwks.json",
      resource_documentation: "https://memory.example.com/openapi.json",
    });

    expect(() =>
      buildProtectedResourceMetadata({
        resource: "not-a-url",
        authorizationServers: ["https://auth.example.com"],
      }),
    ).toThrow(ValidationError);
  });

  it("verifies HS256 JWTs, enforces exp/nbf/iss/aud, and maps scope/scp to Principal", async () => {
    const secret = "super-secret-oauth-hmac-key-256bit";
    let nowSec = 1_750_000_000;
    const verifier = new OAuthTokenVerifier({
      hs256Secret: secret,
      issuer: "https://auth.example.com",
      audience: "https://memory.example.com",
      clockToleranceSeconds: 10,
      now: () => nowSec,
    });

    const tenantId = "11111111-1111-4111-8111-111111111111";
    const validToken = signHs256Jwt(
      { alg: "HS256", typ: "JWT" },
      {
        iss: "https://auth.example.com",
        aud: ["https://other.example.com", "https://memory.example.com"],
        sub: "user-42",
        jti: "jti-123",
        tenant_id: tenantId,
        scope: "memories:read memories:write",
        exp: nowSec + 300,
        nbf: nowSec - 5,
      },
      secret,
    );

    const principal = await verifier.authenticate(`Bearer ${validToken}`);
    expect(principal.tenantId).toBe(tenantId);
    expect(principal.keyId).toBe("jti-123");
    expect(principal.subject).toBe("user-42");
    expect(principal.scopes).toEqual(["read", "write"]);
    expect(principal.oauthScopes).toEqual(["memories:read", "memories:write"]);

    // Supports scp array claim
    const scpToken = signHs256Jwt(
      { alg: "HS256", typ: "JWT" },
      {
        iss: "https://auth.example.com",
        aud: "https://memory.example.com",
        sub: "user-99",
        tid: tenantId,
        scp: ["read"],
        exp: nowSec + 60,
      },
      secret,
    );
    const scpPrincipal = await verifier.verifyToken(scpToken);
    expect(scpPrincipal.scopes).toEqual(["read"]);

    // Expired token rejected after clock tolerance
    nowSec += 400;
    await expect(verifier.verifyToken(validToken)).rejects.toThrow(UnauthorizedError);
    nowSec = 1_750_000_000;

    // Future nbf beyond tolerance rejected
    const futureNbf = signHs256Jwt(
      { alg: "HS256", typ: "JWT" },
      {
        iss: "https://auth.example.com",
        aud: "https://memory.example.com",
        sub: "user-42",
        tenant_id: tenantId,
        scope: "read",
        nbf: nowSec + 60,
        exp: nowSec + 600,
      },
      secret,
    );
    await expect(verifier.verifyToken(futureNbf)).rejects.toThrow(UnauthorizedError);

    // Wrong issuer rejected
    const wrongIss = signHs256Jwt(
      { alg: "HS256", typ: "JWT" },
      {
        iss: "https://evil.example.com",
        aud: "https://memory.example.com",
        sub: "user-42",
        tenant_id: tenantId,
        scope: "read",
        exp: nowSec + 600,
      },
      secret,
    );
    await expect(verifier.verifyToken(wrongIss)).rejects.toThrow(UnauthorizedError);

    // Wrong audience rejected
    const wrongAud = signHs256Jwt(
      { alg: "HS256", typ: "JWT" },
      {
        iss: "https://auth.example.com",
        aud: "https://wrong.example.com",
        sub: "user-42",
        tenant_id: tenantId,
        scope: "read",
        exp: nowSec + 600,
      },
      secret,
    );
    await expect(verifier.verifyToken(wrongAud)).rejects.toThrow(UnauthorizedError);

    // Tampered signature rejected
    const tampered = `${validToken.slice(0, -4)}XXXX`;
    await expect(verifier.verifyToken(tampered)).rejects.toThrow(UnauthorizedError);

    // alg: none rejected
    const algNone = `${b64urlJson({ alg: "none", typ: "JWT" })}.${b64urlJson({
      iss: "https://auth.example.com",
      aud: "https://memory.example.com",
      tenant_id: tenantId,
      exp: nowSec + 600,
    })}.`;
    await expect(verifier.verifyToken(algNone)).rejects.toThrow(UnauthorizedError);
  });

  it("verifies RS256 JWTs with JWKS caching and automatic kid rotation refresh", async () => {
    const key1 = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key2 = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk1 = key1.publicKey.export({ format: "jwk" });
    const jwk2 = key2.publicKey.export({ format: "jwk" });

    let jwksFetches = 0;
    let activeKeys: JwksDocument = {
      keys: [{ ...jwk1, kty: "RSA", kid: "key-1", use: "sig", alg: "RS256" }],
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const verifier = new OAuthTokenVerifier({
      issuer: "https://auth.example.com",
      audience: "https://memory.example.com",
      jwksUri: "https://auth.example.com/.well-known/jwks.json",
      jwksCacheTtlMs: 60_000,
      jwksFetcher: async () => {
        jwksFetches++;
        return activeKeys;
      },
    });

    const tenantId = "22222222-2222-4222-8222-222222222222";
    const tok1 = signRs256Jwt(
      { alg: "RS256", typ: "JWT", kid: "key-1" },
      {
        iss: "https://auth.example.com",
        aud: "https://memory.example.com",
        sub: "mcp-client",
        tenant_id: tenantId,
        scope: "read",
        exp: nowSec + 300,
      },
      key1.privateKey,
    );

    const p1 = await verifier.verifyToken(tok1);
    const p1Cached = await verifier.verifyToken(tok1);
    expect(p1.tenantId).toBe(tenantId);
    expect(p1Cached.scopes).toEqual(["read"]);
    expect(jwksFetches).toBe(1);

    // Rotate JWKS to include key-2 -> unknown kid triggers cache refresh
    activeKeys = {
      keys: [
        { ...jwk1, kty: "RSA", kid: "key-1", use: "sig", alg: "RS256" },
        { ...jwk2, kty: "RSA", kid: "key-2", use: "sig", alg: "RS256" },
      ],
    };
    const tok2 = signRs256Jwt(
      { alg: "RS256", typ: "JWT", kid: "key-2" },
      {
        iss: "https://auth.example.com",
        aud: "https://memory.example.com",
        sub: "mcp-client",
        tenant_id: tenantId,
        scope: "write",
        exp: nowSec + 300,
      },
      key2.privateKey,
    );

    const p2 = await verifier.verifyToken(tok2);
    expect(p2.scopes).toEqual(["write"]);
    expect(jwksFetches).toBe(2);
  });

  it("supports token introspection for opaque tokens and rejects inactive tokens", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const tenantId = "33333333-3333-4333-8333-333333333333";

    const verifier = new OAuthTokenVerifier({
      issuer: "https://auth.example.com",
      audience: "https://memory.example.com",
      introspect: async (token) => {
        if (token === "opaque-valid-token") {
          return {
            active: true,
            iss: "https://auth.example.com",
            aud: "https://memory.example.com",
            sub: "svc-account",
            tenant_id: tenantId,
            scope: "memories:read",
            exp: nowSec + 120,
          };
        }
        return { active: false };
      },
    });

    const p = await verifier.authenticate("Bearer opaque-valid-token");
    expect(p.tenantId).toBe(tenantId);
    expect(p.scopes).toEqual(["read"]);

    await expect(verifier.authenticate("Bearer opaque-revoked-token")).rejects.toThrow(UnauthorizedError);
  });

  it("serves /.well-known/oauth-protected-resource via Fastify platform routes", async () => {
    const app = Fastify();
    await app.register(
      createPlatformRoutes({
        pool: {} as never,
        oauthResourceOptions: {
          resource: "https://memory.example.com",
          authorizationServers: ["https://auth.example.com"],
        },
      }),
    );

    const res = await app.inject({ method: "GET", url: "/.well-known/oauth-protected-resource" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.resource).toBe("https://memory.example.com");
    expect(body.authorization_servers).toEqual(["https://auth.example.com"]);
    expect(body.bearer_methods_supported).toEqual(["header"]);
    await app.close();
  });
});
