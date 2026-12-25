from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Optional


@dataclass(frozen=True)
class Memory:
    namespace: str
    key: str
    text: str
    source: str
    metadata: dict[str, Any]
    revision: int
    created_at: str
    updated_at: str
    expires_at: Optional[str]
    embedded: bool
    valid_from: Optional[str] = None
    valid_to: Optional[str] = None
    ingested_at: Optional[str] = None
    supersedes_id: Optional[str] = None
    superseded_by_id: Optional[str] = None
    speaker: Optional[str] = None
    category: Optional[str] = None
    confidence: Optional[float] = None
    trust_level: Optional[str] = None
    quarantined_reason: Optional[str] = None
    user_id: Optional[str] = None
    session_id: Optional[str] = None
    agent_id: Optional[str] = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> Memory:
        return cls(
            namespace=d["namespace"],
            key=d["key"],
            text=d["text"],
            source=d["source"],
            metadata=d.get("metadata") or {},
            revision=int(d["revision"]),
            created_at=d["createdAt"],
            updated_at=d["updatedAt"],
            expires_at=d.get("expiresAt"),
            embedded=bool(d.get("embedded", False)),
            valid_from=d.get("validFrom"),
            valid_to=d.get("validTo"),
            ingested_at=d.get("ingestedAt"),
            supersedes_id=d.get("supersedesId"),
            superseded_by_id=d.get("supersededById"),
            speaker=d.get("speaker"),
            category=d.get("category"),
            confidence=d.get("confidence"),
            trust_level=d.get("trustLevel"),
            quarantined_reason=d.get("quarantinedReason"),
            user_id=d.get("userId"),
            session_id=d.get("sessionId"),
            agent_id=d.get("agentId"),
        )


@dataclass(frozen=True)
class PutResult:
    memory: Memory
    created: bool
    replayed: bool


@dataclass(frozen=True)
class SearchHit:
    memory: Memory
    score: float
    similarity: Optional[float]
    matched: list[str]
    signals: Optional[dict[str, float]] = None
    explain: Optional[dict[str, Any]] = None
    rerank_score: Optional[float] = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> SearchHit:
        rerank_raw = d.get("rerankScore")
        return cls(
            memory=Memory.from_dict(d["memory"]),
            score=float(d["score"]),
            similarity=float(d["similarity"]) if d.get("similarity") is not None else None,
            matched=list(d.get("matched") or []),
            signals=d.get("signals"),
            explain=d.get("explain"),
            rerank_score=float(rerank_raw) if rerank_raw is not None else None,
        )


@dataclass(frozen=True)
class SearchResult:
    hits: list[SearchHit]
    degraded: bool
    abstained: bool = False
    abstention_reason: Optional[str] = None
    context: Optional[dict[str, Any]] = None
    confidence: Optional[float] = None
    rewritten_query: Optional[str] = None
    reranked: Optional[bool] = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> SearchResult:
        conf_raw = d.get("confidence")
        return cls(
            hits=[SearchHit.from_dict(h) for h in d.get("hits") or []],
            degraded=bool(d.get("degraded", False)),
            abstained=bool(d.get("abstained", False)),
            abstention_reason=d.get("abstentionReason"),
            context=d.get("context"),
            confidence=float(conf_raw) if conf_raw is not None else None,
            rewritten_query=d.get("rewrittenQuery"),
            reranked=d.get("reranked"),
        )


@dataclass(frozen=True)
class Revision:
    revision: int
    text: str
    source: str
    metadata: dict[str, Any]
    actor: str
    created_at: str

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> Revision:
        return cls(
            revision=int(d["revision"]),
            text=d["text"],
            source=d["source"],
            metadata=d.get("metadata") or {},
            actor=d["actor"],
            created_at=d["createdAt"],
        )


@dataclass(frozen=True)
class ListPage:
    items: list[Memory]
    next_cursor: Optional[str]

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> ListPage:
        return cls(
            items=[Memory.from_dict(m) for m in d.get("items") or []],
            next_cursor=d.get("nextCursor"),
        )


@dataclass(frozen=True)
class IngestResult:
    batch_id: str
    accepted: int
    deduped: int
    status: str

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> IngestResult:
        return cls(
            batch_id=d["batchId"],
            accepted=int(d["accepted"]),
            deduped=int(d["deduped"]),
            status=d["status"],
        )


@dataclass(frozen=True)
class IngestBatch:
    id: str
    status: str
    message_count: int
    deduped_count: int
    extracted_count: int
    error: Optional[str]
    created_at: str
    completed_at: Optional[str]

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> IngestBatch:
        return cls(
            id=d["id"],
            status=d["status"],
            message_count=int(d["messageCount"]),
            deduped_count=int(d["dedupedCount"]),
            extracted_count=int(d.get("extractedCount", 0)),
            error=d.get("error"),
            created_at=d["createdAt"],
            completed_at=d.get("completedAt"),
        )


@dataclass(frozen=True)
class ForgetResult:
    deleted_count: int
    keys: list[str]
    derived_cleaned: int
    dry_run: bool = False
    breakdown: Optional[dict[str, int]] = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> ForgetResult:
        return cls(
            deleted_count=int(d["deletedCount"]),
            keys=list(d.get("keys") or []),
            derived_cleaned=int(d.get("derivedCleaned", 0)),
            dry_run=bool(d.get("dryRun", False)),
            breakdown=d.get("breakdown"),
        )


@dataclass(frozen=True)
class AuditEntry:
    id: str
    tenant_id: str
    key_id: Optional[str]
    actor: str
    action: str
    resource_type: str
    resource_ref: str
    outcome: str
    request_id: Optional[str]
    metadata: dict[str, Any]
    created_at: str

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> AuditEntry:
        return cls(
            id=str(d["id"]),
            tenant_id=d["tenantId"],
            key_id=d.get("keyId"),
            actor=d["actor"],
            action=d["action"],
            resource_type=d["resourceType"],
            resource_ref=d["resourceRef"],
            outcome=d["outcome"],
            request_id=d.get("requestId"),
            metadata=d.get("metadata") or {},
            created_at=d["createdAt"],
        )


@dataclass(frozen=True)
class AuditPage:
    items: list[AuditEntry]
    next_cursor: Optional[str]

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> AuditPage:
        return cls(
            items=[AuditEntry.from_dict(i) for i in d.get("items") or []],
            next_cursor=d.get("nextCursor"),
        )


@dataclass(frozen=True)
class RotateKeyResult:
    key: str
    key_id: str
    key_prefix: str
    key_version: int
    rotated_from_id: str
    previous_key_expires_at: str
    scopes: list[str]
    created_at: str

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> RotateKeyResult:
        return cls(
            key=d["key"],
            key_id=d["keyId"],
            key_prefix=d["keyPrefix"],
            key_version=int(d["keyVersion"]),
            rotated_from_id=d["rotatedFromId"],
            previous_key_expires_at=d["previousKeyExpiresAt"],
            scopes=list(d.get("scopes") or []),
            created_at=d["createdAt"],
        )


@dataclass(frozen=True)
class Entity:
    id: str
    namespace: str
    type: str
    canonical_name: str
    aliases: list[str]
    created_at: str
    updated_at: str
    tenant_id: Optional[str] = None
    profile: Optional[str] = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> Entity:
        return cls(
            id=str(d["id"]),
            namespace=d.get("namespace", ""),
            type=d["type"],
            canonical_name=d["canonicalName"],
            aliases=list(d.get("aliases") or []),
            created_at=d.get("createdAt", ""),
            updated_at=d.get("updatedAt", ""),
            tenant_id=d.get("tenantId"),
            profile=d.get("profile"),
        )


@dataclass(frozen=True)
class EntityListPage:
    items: list[Entity]
    next_cursor: Optional[str]

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> EntityListPage:
        raw_items = d.get("items") if d.get("items") is not None else d.get("entities")
        return cls(
            items=[Entity.from_dict(e) for e in (raw_items or [])],
            next_cursor=d.get("nextCursor"),
        )


@dataclass(frozen=True)
class EntityDetail:
    entity: Entity
    memories: list[Memory]
    profile: Optional[str] = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> EntityDetail:
        entity_raw = d.get("entity") if isinstance(d.get("entity"), dict) else d
        entity = Entity.from_dict(entity_raw)
        profile = d.get("profile")
        if profile is None:
            profile = d.get("rollingProfile")
        if profile is None:
            profile = entity.profile
        return cls(
            entity=entity,
            memories=[Memory.from_dict(m) for m in d.get("memories") or []],
            profile=profile,
        )


@dataclass(frozen=True)
class MergeEntitiesResult:
    entity: Entity
    merged_ids: list[str]
    memories_reassigned: int

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> MergeEntitiesResult:
        entity_raw = d.get("entity") if isinstance(d.get("entity"), dict) else d["target"]
        merged_raw = d.get("mergedIds") if d.get("mergedIds") is not None else d.get("mergedSourceIds")
        reassigned_raw = d.get("memoriesReassigned") if d.get("memoriesReassigned") is not None else d.get("movedLinksCount", 0)
        return cls(
            entity=Entity.from_dict(entity_raw),
            merged_ids=list(merged_raw or []),
            memories_reassigned=int(reassigned_raw),
        )


@dataclass(frozen=True)
class SplitEntityResult:
    source_entity: Entity
    new_entity: Entity
    memories_moved: int

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> SplitEntityResult:
        src_raw = d.get("sourceEntity") if isinstance(d.get("sourceEntity"), dict) else d["target"]
        new_raw = d.get("newEntity") if isinstance(d.get("newEntity"), dict) else d["splitEntity"]
        moved_raw = d.get("memoriesMoved") if d.get("memoriesMoved") is not None else d.get("movedLinksCount", 0)
        return cls(
            source_entity=Entity.from_dict(src_raw),
            new_entity=Entity.from_dict(new_raw),
            memories_moved=int(moved_raw),
        )


@dataclass(frozen=True)
class WhyNotResult:
    found: bool
    retrieved: bool
    reason: str
    rank: Optional[int] = None
    score: Optional[float] = None
    signals: Optional[dict[str, float]] = None
    details: Optional[Any] = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> WhyNotResult:
        score_raw = d.get("score")
        rank_raw = d.get("rank")
        retrieved = d.get("retrieved") if d.get("retrieved") is not None else d.get("included", False)
        return cls(
            found=bool(d.get("found", False)),
            retrieved=bool(retrieved),
            reason=str(d.get("reason", "")),
            rank=int(rank_raw) if rank_raw is not None else None,
            score=float(score_raw) if score_raw is not None else None,
            signals=d.get("signals"),
            details=d.get("details"),
        )


@dataclass(frozen=True)
class ScopeGrant:
    id: str
    subject_type: str
    subject_id: str
    scope_type: str
    scope_id: str
    permission: str
    created_at: str
    tenant_id: Optional[str] = None
    granted_by: Optional[str] = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> ScopeGrant:
        return cls(
            id=str(d["id"]),
            subject_type=d["subjectType"],
            subject_id=d["subjectId"],
            scope_type=d["scopeType"],
            scope_id=d["scopeId"],
            permission=d["permission"],
            created_at=d.get("createdAt", ""),
            tenant_id=d.get("tenantId"),
            granted_by=d.get("grantedBy"),
        )


@dataclass(frozen=True)
class TenantQuota:
    plan_name: str
    max_memories: int
    max_monthly_tokens: int
    max_qps: int
    llm_spend_cap_micros: int
    pii_policy: str
    tenant_id: Optional[str] = None
    updated_at: Optional[str] = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> TenantQuota:
        q = d.get("quota") if isinstance(d.get("quota"), dict) else d
        return cls(
            plan_name=str(q.get("planName", "free")),
            max_memories=int(q.get("maxMemories", 0)),
            max_monthly_tokens=int(q.get("maxMonthlyTokens", 0)),
            max_qps=int(q.get("maxQps", 0)),
            llm_spend_cap_micros=int(q.get("llmSpendCapMicros", 0)),
            pii_policy=str(q.get("piiPolicy", "allow")),
            tenant_id=q.get("tenantId"),
            updated_at=q.get("updatedAt"),
        )


@dataclass(frozen=True)
class Webhook:
    id: str
    url: str
    events: list[str]
    enabled: bool
    created_at: str
    tenant_id: Optional[str] = None
    secret: Optional[str] = None
    secret_prefix: Optional[str] = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> Webhook:
        w = d.get("webhook") if isinstance(d.get("webhook"), dict) else d
        secret = d.get("secret") if isinstance(d.get("secret"), str) else w.get("secret")
        return cls(
            id=str(w["id"]),
            url=w["url"],
            events=list(w.get("events") or []),
            enabled=bool(w.get("enabled", True)),
            created_at=w.get("createdAt", ""),
            tenant_id=w.get("tenantId"),
            secret=secret,
            secret_prefix=w.get("secretPrefix"),
        )


@dataclass(frozen=True)
class ImportResult:
    imported: int
    deduped: int
    skipped: int = 0
    failed: int = 0
    created: int = 0
    updated: int = 0
    errors: Optional[list[dict[str, Any]]] = None
    keys: Optional[list[str]] = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> ImportResult:
        updated = int(d.get("updated", 0))
        deduped = int(d["deduped"]) if d.get("deduped") is not None else updated
        return cls(
            imported=int(d.get("imported", 0)),
            deduped=deduped,
            skipped=int(d.get("skipped", 0)),
            failed=int(d.get("failed", 0)),
            created=int(d.get("created", 0)),
            updated=updated,
            errors=d.get("errors"),
            keys=d.get("keys"),
        )
