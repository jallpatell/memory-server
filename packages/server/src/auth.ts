import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { ForbiddenError, UnauthorizedError } from "./errors.js";

export type Scope = "read" | "write";

export interface Principal {
  tenantId: string;
  keyId: string;
  keyName: string;
  scopes: Scope[];
  orgId?: string | null;
  projectId?: string | null;
  userId?: string | null;
}

export function requireScope(p: Principal, scope: Scope): void {
  if (!p.scopes.includes(scope)) throw new ForbiddenError(`this API key lacks the "${scope}" scope`);
}

export function hashKey(key: string): Buffer {
  return createHash("sha256").update(key).digest();
}

export function generateApiKey(): { key: string; prefix: string; hash: Buffer } {
  const key = `mk_${randomBytes(32).toString("base64url")}`;
  return { key, prefix: key.slice(0, 8), hash: hashKey(key) };
}

/** Creates the tenant if needed and mints a key. The plaintext key is returned ONCE and never stored. */
export async function createApiKey(
  pool: pg.Pool,
  opts: { tenant: string; name?: string; scopes?: Scope[] },
): Promise<{ key: string; keyId: string; tenantId: string }> {
  const tenant = await pool.query(
    `INSERT INTO tenants (name) VALUES ($1)
     ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [opts.tenant],
  );
  const tenantId = tenant.rows[0].id as string;
  const { key, prefix, hash } = generateApiKey();
  const row = await pool.query(
    "INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scopes) VALUES ($1, $2, $3, $4, $5) RETURNING id",
    [tenantId, opts.name ?? "default", prefix, hash, opts.scopes ?? ["read", "write"]],
  );
  return { key, keyId: row.rows[0].id as string, tenantId };
}

export async function revokeApiKey(pool: pg.Pool, keyId: string): Promise<boolean> {
  const r = await pool.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [keyId]);
  return (r.rowCount ?? 0) > 0;
}

interface Cached {
  principal: Principal;
  expires: number;
}

/**
 * Bearer-token authentication with a short in-process cache so hot paths do not hit the
 * database on every request. A revoked key stops working within `ttlMs`.
 */
export class Authenticator {
  private readonly cache = new Map<string, Cached>();
  private readonly lastTouched = new Map<string, number>();

  constructor(
    private readonly pool: pg.Pool,
    private readonly ttlMs = 10_000,
  ) {}

  async authenticate(header: string | undefined): Promise<Principal> {
    const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
    if (!m) throw new UnauthorizedError();
    const hash = hashKey(m[1]!);
    const id = hash.toString("hex");

    const hit = this.cache.get(id);
    if (hit && hit.expires > Date.now()) return hit.principal;

    const { rows } = await this.pool.query(
      `SELECT k.id, k.tenant_id, k.name, k.scopes, k.expires_at, t.org_id, t.project_id
         FROM api_keys k
         JOIN tenants t ON t.id = k.tenant_id
        WHERE k.key_hash = $1
          AND k.revoked_at IS NULL
          AND (k.expires_at IS NULL OR k.expires_at > now())`,
      [hash],
    );
    const row = rows[0];
    if (!row) {
      this.cache.delete(id);
      throw new UnauthorizedError("invalid or revoked API key");
    }
    const principal: Principal = {
      tenantId: row.tenant_id,
      keyId: row.id,
      keyName: row.name,
      scopes: row.scopes,
      orgId: (row.org_id as string | null) ?? null,
      projectId: (row.project_id as string | null) ?? null,
    };
    const now = Date.now();
    const keyExpMs = row.expires_at ? new Date(row.expires_at as string | Date).getTime() : Number.POSITIVE_INFINITY;
    this.cache.set(id, { principal, expires: Math.min(now + this.ttlMs, keyExpMs) });
    if (this.cache.size > 5_000) this.cache.delete(this.cache.keys().next().value as string);
    this.touch(principal.keyId);
    return principal;
  }

  /** Evict cached principals matching a rotated or revoked key id. */
  invalidateKey(keyId: string): void {
    for (const [id, entry] of this.cache) {
      if (entry.principal.keyId === keyId) {
        this.cache.delete(id);
      }
    }
  }

  clearCache(): void {
    this.cache.clear();
  }

  /** Record last_used_at at most once a minute per key, fire-and-forget. */
  private touch(keyId: string): void {
    const now = Date.now();
    if (now - (this.lastTouched.get(keyId) ?? 0) < 60_000) return;
    this.lastTouched.set(keyId, now);
    this.pool.query("UPDATE api_keys SET last_used_at = now() WHERE id = $1", [keyId]).catch(() => undefined);
  }
}
