export interface BuildOpenApiOptions {
  title?: string;
  version?: string;
  description?: string;
  serverUrl?: string;
}

const jsonResponse = (schemaRef: string, description = "OK") => ({
  description,
  content: {
    "application/json": {
      schema: { $ref: `#/components/schemas/${schemaRef}` },
    },
  },
});

const errorResponses = {
  "400": jsonResponse("ErrorResponse", "Validation error"),
  "401": jsonResponse("ErrorResponse", "Unauthorized"),
  "403": jsonResponse("ErrorResponse", "Forbidden"),
  "429": jsonResponse("ErrorResponse", "Rate limit or quota exceeded"),
};

/**
 * Build a complete OpenAPI 3.1.0 specification covering all v1, M1, and M2 endpoints.
 */
export function buildOpenApiSpec(opts: BuildOpenApiOptions = {}): Record<string, unknown> {
  const title = opts.title ?? "Memory Server API";
  const version = opts.version ?? "1.0.0";
  const description =
    opts.description ??
    "Bitemporal hybrid-retrieval memory server with MCP, governance, PII policies, OAuth 2.1, quotas, and signed webhooks.";
  const serverUrl = opts.serverUrl ?? "http://127.0.0.1:8788";

  return {
    openapi: "3.1.0",
    jsonSchemaDialect: "https://spec.openapis.org/oas/3.1/dialect/base",
    info: {
      title,
      version,
      description,
    },
    servers: [{ url: serverUrl }],
    security: [{ bearerAuth: [] }, { oauth2: ["read", "write"] }],
    tags: [
      { name: "System", description: "Health probes, metrics, and discovery metadata" },
      { name: "Memories", description: "v1 CRUD and revision history for memories" },
      { name: "Retrieval", description: "M1/M2 multi-signal search, abstention, explainability, and context assembly" },
      { name: "Entities", description: "M2 entity canonicalization, merge/split, and consolidation summaries" },
      { name: "Scopes", description: "M2 fine-grained user/session/agent/org ACL scope grants" },
      { name: "Ingest", description: "M1 asynchronous conversation ingestion and extraction batches" },
      { name: "Governance", description: "M1 complete deletion, export, immutable audit log, and key rotation" },
      { name: "Platform", description: "M2 quotas, PII policies, signed webhooks, dashboard, and data importers" },
      { name: "MCP", description: "Model Context Protocol Streamable HTTP transport" },
    ],
    paths: {
      "/healthz": {
        get: {
          tags: ["System"],
          summary: "Liveness probe",
          security: [],
          responses: {
            "200": {
              description: "Service is alive",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { status: { type: "string", enum: ["ok"] } },
                    required: ["status"],
                  },
                },
              },
            },
          },
        },
      },
      "/readyz": {
        get: {
          tags: ["System"],
          summary: "Readiness probe",
          security: [],
          responses: {
            "200": {
              description: "Database connected and ready",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      status: { type: "string" },
                      embeddingModel: { type: "string" },
                    },
                    required: ["status"],
                  },
                },
              },
            },
            "503": jsonResponse("ErrorResponse", "Database unavailable"),
          },
        },
      },
      "/metrics": {
        get: {
          tags: ["System"],
          summary: "Prometheus metrics exposition",
          security: [],
          responses: {
            "200": {
              description: "Prometheus text exposition format",
              content: {
                "text/plain": { schema: { type: "string" } },
              },
            },
          },
        },
      },
      "/openapi.json": {
        get: {
          tags: ["System"],
          summary: "OpenAPI 3.1 specification document",
          security: [],
          responses: {
            "200": {
              description: "OpenAPI 3.1 JSON document",
              content: {
                "application/json": { schema: { type: "object" } },
              },
            },
          },
        },
      },
      "/.well-known/oauth-protected-resource": {
        get: {
          tags: ["System"],
          summary: "RFC 9728 OAuth 2.1 Protected Resource Metadata",
          security: [],
          responses: {
            "200": jsonResponse("ProtectedResourceMetadata", "OAuth 2.1 protected resource metadata"),
          },
        },
      },
      "/v1/memories": {
        post: {
          tags: ["Memories"],
          summary: "Create or update a memory",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          parameters: [
            {
              name: "Idempotency-Key",
              in: "header",
              required: false,
              schema: { type: "string" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/PutMemoryRequest" } },
            },
          },
          responses: {
            "200": jsonResponse("PutMemoryResponse", "Memory updated or idempotent replay"),
            "201": jsonResponse("PutMemoryResponse", "Memory created"),
            "409": jsonResponse("ErrorResponse", "Revision conflict"),
            "422": jsonResponse("ErrorResponse", "Idempotency key reused with different payload"),
            ...errorResponses,
          },
        },
        get: {
          tags: ["Memories"],
          summary: "List memories in a namespace",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          parameters: [
            { name: "namespace", in: "query", required: true, schema: { type: "string" } },
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200 } },
            { name: "after", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": jsonResponse("ListMemoriesResponse"),
            ...errorResponses,
          },
        },
      },
      "/v1/memories/{namespace}/{key}": {
        get: {
          tags: ["Memories"],
          summary: "Get a memory by namespace and key",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          parameters: [
            { name: "namespace", in: "path", required: true, schema: { type: "string" } },
            { name: "key", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": jsonResponse("PutMemoryResponse"),
            "404": jsonResponse("ErrorResponse", "Memory not found"),
            ...errorResponses,
          },
        },
        delete: {
          tags: ["Memories"],
          summary: "Delete a memory by namespace and key",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          parameters: [
            { name: "namespace", in: "path", required: true, schema: { type: "string" } },
            { name: "key", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "204": { description: "Deleted" },
            "404": jsonResponse("ErrorResponse", "Memory not found"),
            ...errorResponses,
          },
        },
      },
      "/v1/memories/{namespace}/{key}/history": {
        get: {
          tags: ["Memories"],
          summary: "List revision history for a memory",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          parameters: [
            { name: "namespace", in: "path", required: true, schema: { type: "string" } },
            { name: "key", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": jsonResponse("RevisionHistoryResponse"),
            "404": jsonResponse("ErrorResponse", "Memory not found"),
            ...errorResponses,
          },
        },
      },
      "/v1/namespaces/{namespace}": {
        delete: {
          tags: ["Memories"],
          summary: "Delete all memories in a namespace",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          parameters: [{ name: "namespace", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Namespace deleted",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { deleted: { type: "integer" } },
                    required: ["deleted"],
                  },
                },
              },
            },
            ...errorResponses,
          },
        },
      },
      "/v1/search": {
        post: {
          tags: ["Retrieval"],
          summary: "Multi-signal memory search (vector + BM25 + entity + recency + temporal)",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/SearchRequest" } },
            },
          },
          responses: {
            "200": jsonResponse("SearchResponse"),
            ...errorResponses,
          },
        },
      },
      "/v1/context": {
        post: {
          tags: ["Retrieval"],
          summary: "Search and assemble token-budgeted chronological context",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/SearchRequest" } },
            },
          },
          responses: {
            "200": jsonResponse("SearchResponse"),
            ...errorResponses,
          },
        },
      },
      "/v1/search/why-not": {
        post: {
          tags: ["Retrieval"],
          summary: "Explain why a specific memory key was included or excluded for a search query",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    namespace: { type: "string" },
                    query: { type: "string" },
                    memoryKey: { type: "string" },
                    key: { type: "string" },
                    limit: { type: "integer" },
                    asOf: { type: "string", format: "date-time" },
                  },
                  required: ["namespace", "query"],
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Inclusion/exclusion explanation",
              content: { "application/json": { schema: { type: "object" } } },
            },
            ...errorResponses,
          },
        },
      },
      "/v1/entities": {
        get: {
          tags: ["Entities"],
          summary: "List canonical entities in a namespace",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          parameters: [
            { name: "namespace", in: "query", required: false, schema: { type: "string" } },
            { name: "type", in: "query", required: false, schema: { type: "string" } },
            { name: "q", in: "query", required: false, schema: { type: "string" } },
            { name: "limit", in: "query", required: false, schema: { type: "integer" } },
          ],
          responses: {
            "200": {
              description: "List of canonical entities",
              content: { "application/json": { schema: { type: "object" } } },
            },
            ...errorResponses,
          },
        },
      },
      "/v1/entities/{id}": {
        get: {
          tags: ["Entities"],
          summary: "Get a canonical entity with linked memories and profile",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: {
            "200": {
              description: "Entity details",
              content: { "application/json": { schema: { type: "object" } } },
            },
            "404": jsonResponse("ErrorResponse", "Entity not found"),
            ...errorResponses,
          },
        },
      },
      "/v1/entities/{id}/merge": {
        post: {
          tags: ["Entities"],
          summary: "Merge another entity into this target entity (reversible)",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object" } } },
          },
          responses: {
            "200": {
              description: "Merged entity",
              content: { "application/json": { schema: { type: "object" } } },
            },
            ...errorResponses,
          },
        },
      },
      "/v1/entities/{id}/split": {
        post: {
          tags: ["Entities"],
          summary: "Split a merged entity or extract aliases/memories into a new entity",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object" } } },
          },
          responses: {
            "200": {
              description: "Split result",
              content: { "application/json": { schema: { type: "object" } } },
            },
            ...errorResponses,
          },
        },
      },
      "/v1/summaries/consolidate": {
        post: {
          tags: ["Entities"],
          summary: "Build or rebuild session, profile, entity, or stale consolidation summaries",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object" } } },
          },
          responses: {
            "200": {
              description: "Consolidated summaries",
              content: { "application/json": { schema: { type: "object" } } },
            },
            ...errorResponses,
          },
        },
      },
      "/v1/summaries": {
        get: {
          tags: ["Entities"],
          summary: "List consolidation summaries in a namespace",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          parameters: [
            { name: "namespace", in: "query", required: false, schema: { type: "string" } },
            { name: "kind", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "List of summaries",
              content: { "application/json": { schema: { type: "object" } } },
            },
            ...errorResponses,
          },
        },
      },
      "/v1/scopes/grants": {
        get: {
          tags: ["Scopes"],
          summary: "List fine-grained ACL scope grants",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          responses: {
            "200": {
              description: "List of scope grants",
              content: { "application/json": { schema: { type: "object" } } },
            },
            ...errorResponses,
          },
        },
        post: {
          tags: ["Scopes"],
          summary: "Create or update an ACL scope grant",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object" } } },
          },
          responses: {
            "201": {
              description: "Scope grant created",
              content: { "application/json": { schema: { type: "object" } } },
            },
            ...errorResponses,
          },
        },
      },
      "/v1/scopes/grants/{id}": {
        delete: {
          tags: ["Scopes"],
          summary: "Revoke an ACL scope grant",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: {
            "200": {
              description: "Scope grant revoked",
              content: { "application/json": { schema: { type: "object" } } },
            },
            "404": jsonResponse("ErrorResponse", "Scope grant not found"),
            ...errorResponses,
          },
        },
      },
      "/dashboard": {
        get: {
          tags: ["Platform"],
          summary: "Memory review & debug web dashboard",
          security: [],
          responses: {
            "200": {
              description: "HTML review dashboard",
              content: { "text/html": { schema: { type: "string" } } },
            },
          },
        },
      },
      "/v1/conversations/messages": {
        post: {
          tags: ["Ingest"],
          summary: "Ingest a batch of conversation messages for async extraction",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/IngestBatchRequest" } },
            },
          },
          responses: {
            "202": jsonResponse("IngestBatchResponse", "Batch accepted"),
            ...errorResponses,
          },
        },
      },
      "/v1/ingest/batches/{batchId}": {
        get: {
          tags: ["Ingest"],
          summary: "Get status of an ingestion batch",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          parameters: [{ name: "batchId", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: {
            "200": {
              description: "Ingest batch status",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { batch: { $ref: "#/components/schemas/IngestBatchRecord" } },
                    required: ["batch"],
                  },
                },
              },
            },
            "404": jsonResponse("ErrorResponse", "Batch not found"),
            ...errorResponses,
          },
        },
      },
      "/v1/forget": {
        post: {
          tags: ["Governance"],
          summary: "Delete memories by key, namespace, userId, or natural-language query",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ForgetRequest" } },
            },
          },
          responses: {
            "200": jsonResponse("ForgetResponse"),
            ...errorResponses,
          },
        },
      },
      "/v1/export": {
        get: {
          tags: ["Governance"],
          summary: "Export complete tenant/user/namespace data",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          parameters: [
            { name: "namespace", in: "query", required: false, schema: { type: "string" } },
            { name: "userId", in: "query", required: false, schema: { type: "string" } },
            { name: "includeAudit", in: "query", required: false, schema: { type: "boolean" } },
          ],
          responses: {
            "200": {
              description: "Complete data export",
              content: { "application/json": { schema: { type: "object" } } },
            },
            ...errorResponses,
          },
        },
      },
      "/v1/audit": {
        get: {
          tags: ["Governance"],
          summary: "Query immutable non-PII audit log",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          parameters: [
            { name: "action", in: "query", required: false, schema: { type: "string" } },
            { name: "from", in: "query", required: false, schema: { type: "string", format: "date-time" } },
            { name: "to", in: "query", required: false, schema: { type: "string", format: "date-time" } },
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200 } },
            { name: "after", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "Audit log page",
              content: { "application/json": { schema: { type: "object" } } },
            },
            ...errorResponses,
          },
        },
      },
      "/v1/keys/rotate": {
        post: {
          tags: ["Governance"],
          summary: "Rotate an API key",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          requestBody: {
            required: false,
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/RotateKeyRequest" } },
            },
          },
          responses: {
            "200": {
              description: "Rotated key details",
              content: { "application/json": { schema: { type: "object" } } },
            },
            ...errorResponses,
          },
        },
      },
      "/v1/quotas": {
        get: {
          tags: ["Platform"],
          summary: "Get tenant plan, quotas, spend cap, and PII policy",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          responses: {
            "200": jsonResponse("QuotaResponse"),
            ...errorResponses,
          },
        },
        put: {
          tags: ["Platform"],
          summary: "Update tenant plan, quotas, spend cap, or PII policy",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/SetQuotaRequest" } },
            },
          },
          responses: {
            "200": jsonResponse("QuotaResponse"),
            ...errorResponses,
          },
        },
      },
      "/v1/webhooks": {
        post: {
          tags: ["Platform"],
          summary: "Register a signed webhook",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/RegisterWebhookRequest" } },
            },
          },
          responses: {
            "201": jsonResponse("RegisterWebhookResponse", "Webhook registered"),
            ...errorResponses,
          },
        },
        get: {
          tags: ["Platform"],
          summary: "List registered webhooks for the tenant",
          security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
          responses: {
            "200": jsonResponse("ListWebhooksResponse"),
            ...errorResponses,
          },
        },
      },
      "/v1/webhooks/{id}": {
        delete: {
          tags: ["Platform"],
          summary: "Delete a registered webhook",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          ],
          responses: {
            "204": { description: "Webhook deleted" },
            "404": jsonResponse("ErrorResponse", "Webhook not found"),
            ...errorResponses,
          },
        },
      },
      "/v1/import": {
        post: {
          tags: ["Platform"],
          summary: "Import memories from JSONL, Mem0, or Zep formats",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ImportRequest" } },
              "application/x-ndjson": { schema: { type: "string" } },
              "text/plain": { schema: { type: "string" } },
            },
          },
          responses: {
            "200": jsonResponse("ImportResponse"),
            ...errorResponses,
          },
        },
      },
      "/mcp": {
        post: {
          tags: ["MCP"],
          summary: "Stateless MCP Streamable HTTP endpoint",
          security: [{ bearerAuth: [] }, { oauth2: ["read", "write"] }],
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { type: "object" } },
            },
          },
          responses: {
            "200": {
              description: "JSON-RPC 2.0 MCP response",
              content: { "application/json": { schema: { type: "object" } } },
            },
            ...errorResponses,
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "API key or OAuth 2.1 access token in Authorization: Bearer <token>",
        },
        oauth2: {
          type: "oauth2",
          description: "OAuth 2.1 bearer access token for MCP & REST clients",
          flows: {
            authorizationCode: {
              authorizationUrl: `${serverUrl}/oauth/authorize`,
              tokenUrl: `${serverUrl}/oauth/token`,
              scopes: {
                read: "Read memories, exports, audit logs, and quotas",
                write: "Create, update, delete, ingest, import, and configure platform resources",
              },
            },
          },
        },
      },
      schemas: {
        ErrorResponse: {
          type: "object",
          properties: {
            error: {
              type: "object",
              properties: {
                code: { type: "string" },
                message: { type: "string" },
                details: { type: "object" },
              },
              required: ["code", "message"],
            },
          },
          required: ["error"],
        },
        ProtectedResourceMetadata: {
          type: "object",
          properties: {
            resource: { type: "string", format: "uri" },
            authorization_servers: { type: "array", items: { type: "string", format: "uri" } },
            scopes_supported: { type: "array", items: { type: "string" } },
            bearer_methods_supported: { type: "array", items: { type: "string" } },
            resource_documentation: { type: "string", format: "uri" },
            jwks_uri: { type: "string", format: "uri" },
          },
          required: ["resource", "authorization_servers", "bearer_methods_supported"],
        },
        Memory: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            namespace: { type: "string" },
            key: { type: "string" },
            text: { type: "string" },
            source: { type: "string" },
            metadata: { type: "object" },
            revision: { type: "integer" },
            createdAt: { type: "string", format: "date-time" },
            updatedAt: { type: "string", format: "date-time" },
            expiresAt: { type: ["string", "null"], format: "date-time" },
            embedded: { type: "boolean" },
            validFrom: { type: ["string", "null"], format: "date-time" },
            validTo: { type: ["string", "null"], format: "date-time" },
            speaker: { type: ["string", "null"] },
            category: { type: ["string", "null"] },
            confidence: { type: ["number", "null"] },
            trustLevel: { type: "string", enum: ["trusted", "untrusted", "quarantined"] },
          },
          required: ["namespace", "key", "text", "source", "metadata", "revision", "createdAt", "updatedAt", "embedded"],
        },
        PutMemoryRequest: {
          type: "object",
          properties: {
            namespace: { type: "string" },
            key: { type: "string" },
            text: { type: "string", maxLength: 8000 },
            source: { type: "string", maxLength: 512 },
            metadata: { type: "object" },
            expectedRevision: { type: "integer", minimum: 0 },
            ttlSeconds: { type: ["integer", "null"] },
            validFrom: { type: "string", format: "date-time" },
            validTo: { type: ["string", "null"], format: "date-time" },
            supersedesKey: { type: "string" },
            speaker: { type: "string" },
            category: { type: "string" },
            confidence: { type: "number", minimum: 0, maximum: 1 },
            trustLevel: { type: "string", enum: ["trusted", "untrusted", "quarantined"] },
            userId: { type: "string" },
            sessionId: { type: "string" },
            agentId: { type: "string" },
          },
          required: ["namespace", "text", "source"],
        },
        PutMemoryResponse: {
          type: "object",
          properties: { memory: { $ref: "#/components/schemas/Memory" } },
          required: ["memory"],
        },
        ListMemoriesResponse: {
          type: "object",
          properties: {
            items: { type: "array", items: { $ref: "#/components/schemas/Memory" } },
            nextCursor: { type: ["string", "null"] },
          },
          required: ["items", "nextCursor"],
        },
        RevisionHistoryResponse: {
          type: "object",
          properties: {
            revisions: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  revision: { type: "integer" },
                  text: { type: "string" },
                  source: { type: "string" },
                  metadata: { type: "object" },
                  actor: { type: "string" },
                  createdAt: { type: "string", format: "date-time" },
                },
                required: ["revision", "text", "source", "metadata", "actor", "createdAt"],
              },
            },
          },
          required: ["revisions"],
        },
        SearchRequest: {
          type: "object",
          properties: {
            namespace: { type: "string" },
            query: { type: "string", maxLength: 1000 },
            limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
            minSimilarity: { type: "number", minimum: 0, maximum: 1 },
            asOf: { type: "string", format: "date-time" },
            timeRange: {
              type: "object",
              properties: {
                from: { type: "string", format: "date-time" },
                to: { type: "string", format: "date-time" },
              },
            },
            weights: {
              type: "object",
              properties: {
                vector: { type: "number" },
                bm25: { type: "number" },
                entity: { type: "number" },
                recency: { type: "number" },
                temporal: { type: "number" },
              },
            },
            tokenBudget: { type: "integer", minimum: 1, maximum: 128000 },
            assembleContext: { type: "boolean" },
            abstentionThreshold: { type: "number", minimum: 0, maximum: 1 },
            includeQuarantined: { type: "boolean" },
            explain: { type: "boolean" },
            filters: { type: "object" },
          },
          required: ["namespace", "query"],
        },
        SearchResponse: {
          type: "object",
          properties: {
            hits: { type: "array", items: { type: "object" } },
            degraded: { type: "boolean" },
            confidence: { type: "number" },
            abstained: { type: "boolean" },
            abstentionReason: { type: "string" },
            context: { type: "object" },
          },
          required: ["hits", "degraded", "confidence", "abstained"],
        },
        IngestBatchRequest: {
          type: "object",
          properties: {
            namespace: { type: "string" },
            sessionId: { type: "string" },
            extract: { type: "boolean", default: true },
            messages: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  messageId: { type: "string" },
                  role: { type: "string", enum: ["user", "assistant", "system", "tool"] },
                  content: { type: "string" },
                  timestamp: { type: "string", format: "date-time" },
                  source: { type: "string" },
                  trustLevel: { type: "string", enum: ["trusted", "untrusted", "quarantined"] },
                  metadata: { type: "object" },
                },
                required: ["messageId", "role", "content", "timestamp"],
              },
            },
          },
          required: ["namespace", "sessionId", "messages"],
        },
        IngestBatchResponse: {
          type: "object",
          properties: {
            batchId: { type: "string", format: "uuid" },
            accepted: { type: "integer" },
            deduped: { type: "integer" },
            status: { type: "string" },
          },
          required: ["batchId", "accepted", "deduped", "status"],
        },
        IngestBatchRecord: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            namespace: { type: "string" },
            sessionId: { type: "string" },
            status: { type: "string" },
            messageCount: { type: "integer" },
            dedupedCount: { type: "integer" },
            extractedCount: { type: "integer" },
            error: { type: ["string", "null"] },
            createdAt: { type: "string", format: "date-time" },
            completedAt: { type: ["string", "null"], format: "date-time" },
          },
          required: ["id", "namespace", "sessionId", "status", "messageCount"],
        },
        ForgetRequest: {
          type: "object",
          properties: {
            namespace: { type: "string" },
            key: { type: "string" },
            userId: { type: "string" },
            query: { type: "string" },
            dryRun: { type: "boolean" },
          },
        },
        ForgetResponse: {
          type: "object",
          properties: {
            deletedCount: { type: "integer" },
            keys: { type: "array", items: { type: "string" } },
            derivedCleaned: { type: "integer" },
          },
          required: ["deletedCount", "keys"],
        },
        RotateKeyRequest: {
          type: "object",
          properties: {
            keyId: { type: "string", format: "uuid" },
            name: { type: "string" },
            expiresPreviousInSeconds: { type: "integer" },
            newKeyExpiresInSeconds: { type: "integer" },
          },
        },
        TenantQuota: {
          type: "object",
          properties: {
            tenantId: { type: "string", format: "uuid" },
            planName: { type: "string" },
            maxMemories: { type: "integer" },
            maxMonthlyTokens: { type: "integer" },
            maxQps: { type: "integer" },
            llmSpendCapMicros: { type: "integer" },
            piiPolicy: { type: "string", enum: ["allow", "redact", "tokenize"] },
            updatedAt: { type: "string", format: "date-time" },
          },
          required: [
            "tenantId",
            "planName",
            "maxMemories",
            "maxMonthlyTokens",
            "maxQps",
            "llmSpendCapMicros",
            "piiPolicy",
            "updatedAt",
          ],
        },
        QuotaResponse: {
          type: "object",
          properties: { quota: { $ref: "#/components/schemas/TenantQuota" } },
          required: ["quota"],
        },
        SetQuotaRequest: {
          type: "object",
          properties: {
            planName: { type: "string" },
            maxMemories: { type: "integer", minimum: 0 },
            maxMonthlyTokens: { type: "integer", minimum: 0 },
            maxQps: { type: "integer", minimum: 0 },
            llmSpendCapMicros: { type: "integer", minimum: 0 },
            piiPolicy: { type: "string", enum: ["allow", "redact", "tokenize"] },
          },
        },
        Webhook: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            tenantId: { type: "string", format: "uuid" },
            url: { type: "string", format: "uri" },
            events: { type: "array", items: { type: "string" } },
            enabled: { type: "boolean" },
            createdAt: { type: "string", format: "date-time" },
          },
          required: ["id", "tenantId", "url", "events", "enabled", "createdAt"],
        },
        RegisterWebhookRequest: {
          type: "object",
          properties: {
            url: { type: "string", format: "uri" },
            events: { type: "array", items: { type: "string" }, minItems: 1 },
            secret: { type: "string", minLength: 16 },
            enabled: { type: "boolean", default: true },
          },
          required: ["url", "events"],
        },
        RegisterWebhookResponse: {
          type: "object",
          properties: {
            webhook: { $ref: "#/components/schemas/Webhook" },
            secret: { type: "string" },
          },
          required: ["webhook", "secret"],
        },
        ListWebhooksResponse: {
          type: "object",
          properties: {
            webhooks: { type: "array", items: { $ref: "#/components/schemas/Webhook" } },
          },
          required: ["webhooks"],
        },
        ImportRequest: {
          type: "object",
          properties: {
            format: { type: "string", enum: ["auto", "jsonl", "mem0", "zep"], default: "auto" },
            namespace: { type: "string" },
            jsonl: { type: "string" },
            records: { type: "array", items: { type: "object" } },
            memories: { type: "array", items: { type: "object" } },
            facts: { type: "array", items: { type: "object" } },
            episodes: { type: "array", items: { type: "object" } },
            dryRun: { type: "boolean", default: false },
            continueOnError: { type: "boolean", default: true },
          },
        },
        ImportResponse: {
          type: "object",
          properties: {
            format: { type: "string", enum: ["jsonl", "mem0", "zep"] },
            total: { type: "integer" },
            imported: { type: "integer" },
            created: { type: "integer" },
            updated: { type: "integer" },
            failed: { type: "integer" },
            keys: { type: "array", items: { type: "string" } },
            errors: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  index: { type: "integer" },
                  message: { type: "string" },
                },
                required: ["index", "message"],
              },
            },
          },
          required: ["format", "total", "imported", "created", "updated", "failed", "keys", "errors"],
        },
      },
    },
  };
}
