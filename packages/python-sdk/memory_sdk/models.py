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

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> SearchHit:
        return cls(
            memory=Memory.from_dict(d["memory"]),
            score=float(d["score"]),
            similarity=float(d["similarity"]) if d.get("similarity") is not None else None,
            matched=list(d.get("matched") or []),
            signals=d.get("signals"),
        )


@dataclass(frozen=True)
class SearchResult:
    hits: list[SearchHit]
    degraded: bool
    abstained: bool = False
    abstention_reason: Optional[str] = None
    context: Optional[dict[str, Any]] = None

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> SearchResult:
        return cls(
            hits=[SearchHit.from_dict(h) for h in d.get("hits") or []],
            degraded=bool(d.get("degraded", False)),
            abstained=bool(d.get("abstained", False)),
            abstention_reason=d.get("abstentionReason"),
            context=d.get("context"),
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
