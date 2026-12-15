import type { Queryable } from "./db.js";

export interface Bm25Config {
  /** Term-frequency saturation parameter (typical range 1.2..2.0). */
  k1: number;
  /** Document-length normalization parameter (0 = none, 1 = full). */
  b: number;
}

export const DEFAULT_BM25_CONFIG: Bm25Config = {
  k1: 1.2,
  b: 0.75,
};

export interface Bm25QueryOptions {
  tenantId: string;
  namespace: string;
  query: string;
  limit: number;
  k1?: number;
  b?: number;
  /** Extra SQL predicates referencing memories alias `m` (must start with `AND ...`). */
  extraWhereSql?: string;
  /** Positional parameters starting at `$7` corresponding to `extraWhereSql`. */
  extraParams?: unknown[];
}

export interface Bm25Hit {
  memoryId: string;
  score: number;
  matchedTerms: number;
  docLen: number;
}

export interface Bm25QueryResult {
  hits: Bm25Hit[];
  queryTermCount: number;
  sumQueryIdf: number;
}

export interface Bm25Backend {
  search(client: Queryable, opts: Bm25QueryOptions): Promise<Bm25QueryResult>;
}

/** Robertson-Sparck Jones BM25+ style non-negative IDF: ln(1 + (N - df + 0.5) / (df + 0.5)). */
export function okapiIdf(docCount: number, df: number): number {
  const n = Math.max(1, docCount, df);
  const numerator = Math.max(0, n - df + 0.5);
  return Math.log(1 + numerator / (df + 0.5));
}

/** Single-term Okapi BM25 contribution with TF saturation (k1) and length normalization (b). */
export function okapiTermScore(args: {
  tf: number;
  idf: number;
  docLen: number;
  avgdl: number;
  k1?: number;
  b?: number;
}): number {
  const k1 = args.k1 ?? DEFAULT_BM25_CONFIG.k1;
  const b = args.b ?? DEFAULT_BM25_CONFIG.b;
  if (args.tf <= 0 || args.idf <= 0) return 0;
  const safeAvgdl = Math.max(1, args.avgdl);
  const safeDocLen = Math.max(1, args.docLen);
  const norm = 1 - b + b * (safeDocLen / safeAvgdl);
  return args.idf * ((args.tf * (k1 + 1)) / (args.tf + k1 * norm));
}

/**
 * Transactional pure-PostgreSQL Okapi BM25 backend backed by `bm25_namespace_stats`
 * and `memory_terms` (maintained via trigger in migration 003).
 */
export class PostgresBm25Backend implements Bm25Backend {
  private readonly defaults: Bm25Config;

  constructor(config: Partial<Bm25Config> = {}) {
    this.defaults = {
      k1: config.k1 ?? DEFAULT_BM25_CONFIG.k1,
      b: config.b ?? DEFAULT_BM25_CONFIG.b,
    };
  }

  async search(client: Queryable, opts: Bm25QueryOptions): Promise<Bm25QueryResult> {
    const k1 = opts.k1 ?? this.defaults.k1;
    const b = opts.b ?? this.defaults.b;
    const extraWhere = opts.extraWhereSql ?? "";
    const extraParams = opts.extraParams ?? [];

    const sql = `
      WITH q_terms AS (
        SELECT DISTINCT lexeme AS term
          FROM unnest(to_tsvector('english', $3))
      ),
      ns_stats AS (
        SELECT GREATEST(doc_count, 1)::double precision AS n,
               GREATEST(total_doc_len::double precision / GREATEST(doc_count, 1), 1.0) AS avgdl
          FROM bm25_namespace_stats
         WHERE tenant_id = $1 AND namespace = $2
      ),
      df_counts AS (
        SELECT qt.term,
               COUNT(mt.memory_id)::double precision AS df
          FROM q_terms qt
          LEFT JOIN memory_terms mt
            ON mt.tenant_id = $1 AND mt.namespace = $2 AND mt.term = qt.term
         GROUP BY qt.term
      ),
      term_weights AS (
        SELECT dfc.term,
               ln(1.0 + GREATEST(0.0, (GREATEST(ns.n, dfc.df) - dfc.df + 0.5) / (dfc.df + 0.5))) AS idf
          FROM df_counts dfc
          CROSS JOIN ns_stats ns
      ),
      q_meta AS (
        SELECT COUNT(*)::int AS query_term_count,
               COALESCE(SUM(idf), 0.0)::double precision AS sum_query_idf
          FROM term_weights
      )
      SELECT mt.memory_id,
             SUM(
               tw.idf * (
                 (mt.tf::double precision * ($4::double precision + 1.0))
                 / (mt.tf::double precision + $4::double precision * (1.0 - $5::double precision + $5::double precision * (GREATEST(m.doc_len, 1)::double precision / ns.avgdl)))
               )
             ) AS bm25_score,
             COUNT(*)::int AS matched_terms,
             m.doc_len,
             qm.query_term_count,
             qm.sum_query_idf
        FROM memory_terms mt
        JOIN term_weights tw ON tw.term = mt.term
        CROSS JOIN ns_stats ns
        CROSS JOIN q_meta qm
        JOIN memories m ON m.id = mt.memory_id
       WHERE mt.tenant_id = $1
         AND mt.namespace = $2
         AND (m.expires_at IS NULL OR m.expires_at > now())
         ${extraWhere}
       GROUP BY mt.memory_id, m.doc_len, qm.query_term_count, qm.sum_query_idf
       ORDER BY bm25_score DESC, mt.memory_id ASC
       LIMIT $6
    `;

    const params: unknown[] = [opts.tenantId, opts.namespace, opts.query, k1, b, opts.limit, ...extraParams];
    const { rows } = await client.query(sql, params);
    if (rows.length === 0) {
      return { hits: [], queryTermCount: 0, sumQueryIdf: 0 };
    }

    const first = rows[0] as { query_term_count?: number; sum_query_idf?: number };
    return {
      queryTermCount: Number(first.query_term_count ?? 0),
      sumQueryIdf: Number(first.sum_query_idf ?? 0),
      hits: rows.map((r: Record<string, unknown>) => ({
        memoryId: String(r.memory_id),
        score: Number(r.bm25_score),
        matchedTerms: Number(r.matched_terms),
        docLen: Number(r.doc_len),
      })),
    };
  }
}

