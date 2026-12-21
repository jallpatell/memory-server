import { createHmac, createPublicKey, createVerify, timingSafeEqual, type JsonWebKey, type KeyObject } from "node:crypto";
import type { Principal, Scope } from "./auth.js";
import { UnauthorizedError, ValidationError } from "./errors.js";

export interface ProtectedResourceMetadataOptions {
  resource: string;
  authorizationServers: string[];
  scopesSupported?: string[];
  bearerMethodsSupported?: Array<"header" | "body" | "query">;
  resourceDocumentation?: string;
  jwksUri?: string;
  resourceName?: string;
  tlsClientCertificateBoundAccessTokens?: boolean;
}

export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported: string[];
  bearer_methods_supported: Array<"header" | "body" | "query">;
  resource_documentation?: string;
  jwks_uri?: string;
  resource_name?: string;
  tls_client_certificate_bound_access_tokens?: boolean;
}

function assertValidUrl(value: string, field: string): string {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("unsupported protocol");
    }
    return value;
  } catch {
    throw new ValidationError(`${field} must be an http(s) URL`);
  }
}

/**
 * Build an RFC 9728 OAuth 2.0 Protected Resource Metadata document
 * served at `/.well-known/oauth-protected-resource`.
 */
export function buildProtectedResourceMetadata(opts: ProtectedResourceMetadataOptions): ProtectedResourceMetadata {
  const resource = assertValidUrl(opts.resource, "resource");
  if (!Array.isArray(opts.authorizationServers) || opts.authorizationServers.length === 0) {
    throw new ValidationError("authorizationServers must contain at least one URL");
  }
  const authorizationServers = opts.authorizationServers.map((s, i) =>
    assertValidUrl(s, `authorizationServers[${i}]`),
  );

  const meta: ProtectedResourceMetadata = {
    resource,
    authorization_servers: authorizationServers,
    scopes_supported: opts.scopesSupported ?? ["read", "write", "memories:read", "memories:write"],
    bearer_methods_supported: opts.bearerMethodsSupported ?? ["header"],
  };

  if (opts.resourceDocumentation) {
    meta.resource_documentation = assertValidUrl(opts.resourceDocumentation, "resourceDocumentation");
  }
  if (opts.jwksUri) {
    meta.jwks_uri = assertValidUrl(opts.jwksUri, "jwksUri");
  }
  if (opts.resourceName) {
    meta.resource_name = opts.resourceName;
  }
  if (opts.tlsClientCertificateBoundAccessTokens !== undefined) {
    meta.tls_client_certificate_bound_access_tokens = opts.tlsClientCertificateBoundAccessTokens;
  }

  return meta;
}

export interface JwkWithKid extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
  kty: string;
}

export interface JwksDocument {
  keys: JwkWithKid[];
}

export interface IntrospectionResponse {
  active: boolean;
  scope?: string;
  scp?: string[] | string;
  sub?: string;
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  jti?: string;
  tenant_id?: string;
  tenantId?: string;
  tid?: string;
  org_id?: string;
  project_id?: string;
  [claim: string]: unknown;
}

export interface OAuthPrincipal extends Principal {
  subject: string;
  oauthScopes: string[];
  issuer?: string;
}

export interface OAuthTokenVerifierOptions {
  issuer?: string | string[];
  audience?: string | string[];
  hs256Secret?: string | Buffer;
  rsaPublicKey?: string | Buffer | KeyObject;
  publicKeys?: Record<string, string | Buffer | KeyObject>;
  jwksUri?: string;
  jwksCacheTtlMs?: number;
  jwksFetcher?: (uri: string) => Promise<JwksDocument>;
  introspectionEndpoint?: string;
  introspectionClientId?: string;
  introspectionClientSecret?: string;
  introspect?: (token: string) => Promise<IntrospectionResponse>;
  alwaysIntrospect?: boolean;
  fetchFn?: typeof fetch;
  clockToleranceSeconds?: number;
  requireExp?: boolean;
  now?: () => number;
  defaultTenantId?: string;
  tenantClaim?: string;
}

interface JwtHeader {
  alg?: string;
  typ?: string;
  kid?: string;
}

interface JwtPayload {
  iss?: unknown;
  sub?: unknown;
  aud?: unknown;
  exp?: unknown;
  nbf?: unknown;
  iat?: unknown;
  jti?: unknown;
  scope?: unknown;
  scp?: unknown;
  [key: string]: unknown;
}

function decodeBase64UrlJson<T>(segment: string, label: string): T {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new UnauthorizedError(`malformed JWT ${label}`);
  }
  try {
    const raw = Buffer.from(segment, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed as T;
  } catch {
    throw new UnauthorizedError(`invalid JWT ${label}`);
  }
}

function toKeyObject(key: string | Buffer | KeyObject): KeyObject {
  if (typeof key === "string" || Buffer.isBuffer(key)) {
    return createPublicKey(key);
  }
  return key;
}

function normalizeExpectedList(val: string | string[] | undefined): string[] | null {
  if (val === undefined) return null;
  return Array.isArray(val) ? val : [val];
}

function extractRawOAuthScopes(payload: Record<string, unknown>): string[] {
  const out = new Set<string>();
  if (typeof payload.scope === "string") {
    for (const part of payload.scope.split(/\s+/)) {
      if (part) out.add(part);
    }
  }
  if (typeof payload.scp === "string") {
    for (const part of payload.scp.split(/\s+/)) {
      if (part) out.add(part);
    }
  } else if (Array.isArray(payload.scp)) {
    for (const item of payload.scp) {
      if (typeof item === "string" && item.trim()) out.add(item.trim());
    }
  }
  return [...out];
}

export function mapOAuthScopesToPrincipalScopes(oauthScopes: readonly string[]): Scope[] {
  const scopes = new Set<Scope>();
  for (const s of oauthScopes) {
    const norm = s.toLowerCase();
    if (norm === "read" || norm === "memories:read" || norm === "memory:read" || norm === "mcp:read") {
      scopes.add("read");
    } else if (norm === "write" || norm === "memories:write" || norm === "memory:write" || norm === "mcp:write") {
      scopes.add("write");
    } else if (norm === "admin" || norm === "memories:*" || norm === "*") {
      scopes.add("read");
      scopes.add("write");
    }
  }
  return [...scopes];
}

export class OAuthTokenVerifier {
  private readonly expectedIssuers: string[] | null;
  private readonly expectedAudiences: string[] | null;
  private readonly hs256Secret?: Buffer;
  private readonly rsaPublicKey?: KeyObject;
  private readonly staticPublicKeys = new Map<string, KeyObject>();
  private readonly jwksUri?: string;
  private readonly jwksCacheTtlMs: number;
  private readonly jwksFetcher?: (uri: string) => Promise<JwksDocument>;
  private readonly introspectionEndpoint?: string;
  private readonly introspectionClientId?: string;
  private readonly introspectionClientSecret?: string;
  private readonly introspectFn?: (token: string) => Promise<IntrospectionResponse>;
  private readonly alwaysIntrospect: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly clockToleranceSeconds: number;
  private readonly requireExp: boolean;
  private readonly nowSeconds: () => number;
  private readonly defaultTenantId?: string;
  private readonly tenantClaim?: string;

  private jwksCache: { keys: Map<string, KeyObject>; defaultKey?: KeyObject; expiresAt: number } | null = null;

  constructor(opts: OAuthTokenVerifierOptions = {}) {
    this.expectedIssuers = normalizeExpectedList(opts.issuer);
    this.expectedAudiences = normalizeExpectedList(opts.audience);
    if (opts.hs256Secret !== undefined) {
      this.hs256Secret = typeof opts.hs256Secret === "string" ? Buffer.from(opts.hs256Secret, "utf8") : opts.hs256Secret;
    }
    if (opts.rsaPublicKey) {
      this.rsaPublicKey = toKeyObject(opts.rsaPublicKey);
    }
    if (opts.publicKeys) {
      for (const [kid, k] of Object.entries(opts.publicKeys)) {
        this.staticPublicKeys.set(kid, toKeyObject(k));
      }
    }
    this.jwksUri = opts.jwksUri;
    this.jwksCacheTtlMs = opts.jwksCacheTtlMs ?? 300_000;
    this.jwksFetcher = opts.jwksFetcher;
    this.introspectionEndpoint = opts.introspectionEndpoint;
    this.introspectionClientId = opts.introspectionClientId;
    this.introspectionClientSecret = opts.introspectionClientSecret;
    this.introspectFn = opts.introspect;
    this.alwaysIntrospect = opts.alwaysIntrospect ?? false;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.clockToleranceSeconds = opts.clockToleranceSeconds ?? 30;
    this.requireExp = opts.requireExp ?? true;
    this.nowSeconds = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.defaultTenantId = opts.defaultTenantId;
    this.tenantClaim = opts.tenantClaim;
  }

  /** Extract bearer token from an Authorization header and verify it into a Principal. */
  async authenticate(header: string | undefined): Promise<OAuthPrincipal> {
    const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
    if (!m) {
      throw new UnauthorizedError("missing or invalid Bearer token");
    }
    return this.verifyToken(m[1]!);
  }

  /** Verify a raw OAuth 2.1 access token (JWT or opaque via introspection) into a Principal. */
  async verifyToken(token: string): Promise<OAuthPrincipal> {
    const trimmed = token.trim();
    if (!trimmed) {
      throw new UnauthorizedError("empty access token");
    }

    const parts = trimmed.split(".");
    const isJwt = parts.length === 3;

    if (!isJwt) {
      if (this.hasIntrospection()) {
        const introspected = await this.runIntrospection(trimmed);
        return this.claimsToPrincipal(introspected);
      }
      throw new UnauthorizedError("malformed JWT");
    }

    const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
    const header = decodeBase64UrlJson<JwtHeader>(headerB64, "header");
    const payload = decodeBase64UrlJson<JwtPayload>(payloadB64, "payload");
    const signingInput = `${headerB64}.${payloadB64}`;

    if (header.alg === "HS256") {
      this.verifyHs256(signingInput, signatureB64);
    } else if (header.alg === "RS256") {
      await this.verifyRs256(signingInput, signatureB64, header.kid);
    } else {
      throw new UnauthorizedError(`unsupported JWT algorithm: ${String(header.alg ?? "none")}`);
    }

    this.validateClaims(payload);

    if (this.alwaysIntrospect && this.hasIntrospection()) {
      const introspected = await this.runIntrospection(trimmed);
      return this.claimsToPrincipal({ ...payload, ...introspected });
    }

    return this.claimsToPrincipal(payload);
  }

  clearJwksCache(): void {
    this.jwksCache = null;
  }

  private hasIntrospection(): boolean {
    return Boolean(this.introspectFn || this.introspectionEndpoint);
  }

  private verifyHs256(signingInput: string, signatureB64: string): void {
    if (!this.hs256Secret || this.hs256Secret.length === 0) {
      throw new UnauthorizedError("HS256 verification key not configured");
    }
    if (!/^[A-Za-z0-9_-]+$/.test(signatureB64)) {
      throw new UnauthorizedError("malformed JWT signature");
    }
    const actual = Buffer.from(signatureB64, "base64url");
    const expected = createHmac("sha256", this.hs256Secret).update(signingInput).digest();
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new UnauthorizedError("invalid JWT signature");
    }
  }

  private async verifyRs256(signingInput: string, signatureB64: string, kid?: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]+$/.test(signatureB64)) {
      throw new UnauthorizedError("malformed JWT signature");
    }
    const key = await this.resolveRsaKey(kid);
    const verifier = createVerify("RSA-SHA256");
    verifier.update(signingInput);
    verifier.end();
    const ok = verifier.verify(key, Buffer.from(signatureB64, "base64url"));
    if (!ok) {
      throw new UnauthorizedError("invalid JWT signature");
    }
  }

  private async resolveRsaKey(kid?: string): Promise<KeyObject> {
    if (kid && this.staticPublicKeys.has(kid)) {
      return this.staticPublicKeys.get(kid)!;
    }
    if (this.jwksUri || this.jwksFetcher) {
      const fromJwks = await this.lookupJwksKey(kid);
      if (fromJwks) return fromJwks;
    }
    if (!kid && this.rsaPublicKey) {
      return this.rsaPublicKey;
    }
    if (kid && this.rsaPublicKey && this.staticPublicKeys.size === 0 && !this.jwksUri && !this.jwksFetcher) {
      return this.rsaPublicKey;
    }
    throw new UnauthorizedError(kid ? `unknown signing key kid "${kid}"` : "RS256 public key not configured");
  }

  private async lookupJwksKey(kid?: string): Promise<KeyObject | undefined> {
    const nowMs = Date.now();
    if (!this.jwksCache || this.jwksCache.expiresAt <= nowMs) {
      await this.refreshJwksCache();
    }
    if (kid) {
      const hit = this.jwksCache?.keys.get(kid);
      if (hit) return hit;
      // Key rotation: refresh once if kid wasn't found in cached JWKS
      await this.refreshJwksCache();
      return this.jwksCache?.keys.get(kid);
    }
    return this.jwksCache?.defaultKey;
  }

  private async refreshJwksCache(): Promise<void> {
    const uri = this.jwksUri ?? "jwks://custom";
    let doc: JwksDocument;
    if (this.jwksFetcher) {
      doc = await this.jwksFetcher(uri);
    } else if (this.jwksUri) {
      const res = await this.fetchFn(this.jwksUri, { headers: { accept: "application/json" } });
      if (!res.ok) {
        throw new UnauthorizedError(`failed to fetch JWKS (${res.status})`);
      }
      doc = (await res.json()) as JwksDocument;
    } else {
      return;
    }

    const keys = new Map<string, KeyObject>();
    let defaultKey: KeyObject | undefined;
    for (const jwk of doc.keys ?? []) {
      if (jwk.kty !== "RSA") continue;
      if (jwk.use && jwk.use !== "sig") continue;
      const keyObj = createPublicKey({ key: jwk, format: "jwk" });
      if (jwk.kid) {
        keys.set(jwk.kid, keyObj);
      }
      if (!defaultKey) {
        defaultKey = keyObj;
      }
    }
    this.jwksCache = {
      keys,
      defaultKey,
      expiresAt: Date.now() + this.jwksCacheTtlMs,
    };
  }

  private validateClaims(payload: Record<string, unknown>): void {
    const now = this.nowSeconds();

    if (payload.exp !== undefined) {
      if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
        throw new UnauthorizedError("invalid exp claim");
      }
      if (now - this.clockToleranceSeconds >= payload.exp) {
        throw new UnauthorizedError("access token expired");
      }
    } else if (this.requireExp) {
      throw new UnauthorizedError("access token missing exp claim");
    }

    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf)) {
        throw new UnauthorizedError("invalid nbf claim");
      }
      if (now + this.clockToleranceSeconds < payload.nbf) {
        throw new UnauthorizedError("access token not yet valid");
      }
    }

    if (this.expectedIssuers) {
      if (typeof payload.iss !== "string" || !this.expectedIssuers.includes(payload.iss)) {
        throw new UnauthorizedError("invalid token issuer");
      }
    }

    if (this.expectedAudiences) {
      const tokenAud = Array.isArray(payload.aud)
        ? payload.aud.filter((a): a is string => typeof a === "string")
        : typeof payload.aud === "string"
          ? [payload.aud]
          : [];
      const matches = tokenAud.some((a) => this.expectedAudiences!.includes(a));
      if (!matches) {
        throw new UnauthorizedError("invalid token audience");
      }
    }
  }

  private async runIntrospection(token: string): Promise<IntrospectionResponse> {
    let result: IntrospectionResponse;
    if (this.introspectFn) {
      result = await this.introspectFn(token);
    } else if (this.introspectionEndpoint) {
      const headers: Record<string, string> = {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      };
      if (this.introspectionClientId && this.introspectionClientSecret !== undefined) {
        const creds = Buffer.from(`${this.introspectionClientId}:${this.introspectionClientSecret}`).toString("base64");
        headers.authorization = `Basic ${creds}`;
      }
      const res = await this.fetchFn(this.introspectionEndpoint, {
        method: "POST",
        headers,
        body: new URLSearchParams({ token }).toString(),
      });
      if (!res.ok) {
        throw new UnauthorizedError(`token introspection failed (${res.status})`);
      }
      result = (await res.json()) as IntrospectionResponse;
    } else {
      throw new UnauthorizedError("token introspection not configured");
    }

    if (!result || result.active !== true) {
      throw new UnauthorizedError("inactive or revoked access token");
    }
    this.validateClaims(result);
    return result;
  }

  private claimsToPrincipal(payload: Record<string, unknown>): OAuthPrincipal {
    const customTenant = this.tenantClaim ? payload[this.tenantClaim] : undefined;
    const rawTenant =
      customTenant ?? payload.tenant_id ?? payload.tenantId ?? payload.tid ?? this.defaultTenantId;
    if (typeof rawTenant !== "string" || !rawTenant.trim()) {
      throw new UnauthorizedError("access token missing tenant claim");
    }

    const oauthScopes = extractRawOAuthScopes(payload);
    const scopes = mapOAuthScopesToPrincipalScopes(oauthScopes);
    const subject = typeof payload.sub === "string" && payload.sub.trim() ? payload.sub : "oauth-client";
    const keyId = typeof payload.jti === "string" && payload.jti.trim() ? payload.jti : subject;

    return {
      tenantId: rawTenant,
      keyId,
      keyName: `oauth:${subject}`,
      scopes,
      oauthScopes,
      subject,
      issuer: typeof payload.iss === "string" ? payload.iss : undefined,
      orgId: typeof payload.org_id === "string" ? payload.org_id : null,
      projectId: typeof payload.project_id === "string" ? payload.project_id : null,
      userId: typeof payload.user_id === "string" ? payload.user_id : subject,
    };
  }
}
