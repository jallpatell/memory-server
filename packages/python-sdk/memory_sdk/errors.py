from __future__ import annotations

from typing import Any, Optional


class MemoryApiError(Exception):
    """Error returned by the memory-server HTTP API."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        details: Optional[dict[str, Any]] = None,
        request_id: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.details = details
        self.request_id = request_id


class MemoryConflictError(MemoryApiError):
    """Raised on 409 revision_conflict when expectedRevision is stale."""

    def __init__(
        self,
        message: str,
        details: Optional[dict[str, Any]] = None,
        request_id: Optional[str] = None,
    ) -> None:
        super().__init__(409, "revision_conflict", message, details, request_id)
        rev = details.get("currentRevision") if isinstance(details, dict) else None
        self.current_revision: Optional[int] = rev if isinstance(rev, int) and not isinstance(rev, bool) else None
