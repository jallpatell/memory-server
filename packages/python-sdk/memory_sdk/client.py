from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import json
import random
import time
from typing import Any, AsyncIterator, Awaitable, Callable, Iterator, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen
import uuid

from .errors import MemoryApiError, MemoryConflictError
from .models import (
    AuditPage,
    ForgetResult,
    IngestBatch,
    IngestResult,
    ListPage,
    Memory,
    PutResult,
    Revision,
    RotateKeyResult,
    SearchResult,
)

RETRYABLE_STATUS = frozenset({408, 429, 500, 502, 503, 504})
_UNSET: Any = object()


@dataclass(frozen=True)
class HttpRequest:
    method: str
    url: str
    headers: dict[str, str]
    body: Optional[bytes]
    timeout_s: float


@dataclass(frozen=True)
class HttpResponse:
    status: int
    headers: dict[str, str]
    body: bytes


SyncTransport = Callable[[HttpRequest], HttpResponse]
AsyncTransport = Callable[[HttpRequest], Awaitable[HttpResponse]]


def _default_sync_transport(req: HttpRequest) -> HttpResponse:
    urllib_req = Request(req.url, data=req.body, headers=req.headers, method=req.method)
    try:
        with urlopen(urllib_req, timeout=req.timeout_s) as resp:
            headers = {k.lower(): v for k, v in resp.headers.items()}
            return HttpResponse(status=int(resp.status), headers=headers, body=resp.read())
    except HTTPError as exc:
        headers = {k.lower(): v for k, v in exc.headers.items()} if exc.headers else {}
        data = exc.read() if exc.fp is not None else b""
        return HttpResponse(status=int(exc.code), headers=headers, body=data)


def _enc(value: str) -> str:
    return quote(value, safe="")


def _safe_json(raw: bytes) -> Any:
    if not raw:
        return None
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None


def _get_header(headers: dict[str, str], name: str) -> Optional[str]:
    target = name.lower()
    for k, v in headers.items():
        if k.lower() == target:
            return v
    return None


def _parse_retry_after(value: Optional[str]) -> Optional[float]:
    if not value:
        return None
    stripped = value.strip()
    try:
        secs = float(stripped)
        if secs >= 0:
            return min(secs, 30.0)
        return None
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(stripped)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        delta = (dt - datetime.now(timezone.utc)).total_seconds()
        return min(max(delta, 0.0), 30.0)
    except (TypeError, ValueError):
        return None


def _backoff(attempt: int, base_s: float) -> float:
    return random.uniform(0.0, min(5.0, base_s * (2**attempt)))


def _to_api_error(status: int, headers: dict[str, str], parsed: Any) -> MemoryApiError:
    err_obj = parsed.get("error") if isinstance(parsed, dict) else None
    if not isinstance(err_obj, dict):
        err_obj = {}
    request_id = _get_header(headers, "x-request-id")
    message = err_obj.get("message") if isinstance(err_obj.get("message"), str) else f"HTTP {status}"
    code = err_obj.get("code") if isinstance(err_obj.get("code"), str) else "http_error"
    details = err_obj.get("details") if isinstance(err_obj.get("details"), dict) else None
    if status == 409 and code == "revision_conflict":
        return MemoryConflictError(message, details, request_id)
    return MemoryApiError(status, code, message, details, request_id)


def _build_put_body(
    namespace: str,
    text: str,
    source: str,
    *,
    key: Optional[str] = None,
    metadata: Optional[dict[str, Any]] = None,
    expected_revision: Optional[int] = None,
    ttl_seconds: Any = _UNSET,
    valid_from: Optional[str] = None,
    valid_to: Any = _UNSET,
    supersedes_key: Optional[str] = None,
    speaker: Optional[str] = None,
    category: Optional[str] = None,
    confidence: Optional[float] = None,
    trust_level: Optional[str] = None,
    user_id: Optional[str] = None,
    session_id: Optional[str] = None,
    agent_id: Optional[str] = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {"namespace": namespace, "text": text, "source": source}
    if key is not None:
        body["key"] = key
    if metadata is not None:
        body["metadata"] = metadata
    if expected_revision is not None:
        body["expectedRevision"] = expected_revision
    if ttl_seconds is not _UNSET:
        body["ttlSeconds"] = ttl_seconds
    if valid_from is not None:
        body["validFrom"] = valid_from
    if valid_to is not _UNSET:
        body["validTo"] = valid_to
    if supersedes_key is not None:
        body["supersedesKey"] = supersedes_key
    if speaker is not None:
        body["speaker"] = speaker
    if category is not None:
        body["category"] = category
    if confidence is not None:
        body["confidence"] = confidence
    if trust_level is not None:
        body["trustLevel"] = trust_level
    if user_id is not None:
        body["userId"] = user_id
    if session_id is not None:
        body["sessionId"] = session_id
    if agent_id is not None:
        body["agentId"] = agent_id
    return body


def _build_search_body(
    namespace: str,
    query: str,
    *,
    limit: Optional[int] = None,
    min_similarity: Optional[float] = None,
    as_of: Optional[str] = None,
    time_range: Optional[dict[str, str]] = None,
    weights: Optional[dict[str, float]] = None,
    token_budget: Optional[int] = None,
    assemble_context: Optional[bool] = None,
    abstention_threshold: Optional[float] = None,
    include_quarantined: Optional[bool] = None,
    explain: Optional[bool] = None,
    filters: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {"namespace": namespace, "query": query}
    if limit is not None:
        body["limit"] = limit
    if min_similarity is not None:
        body["minSimilarity"] = min_similarity
    if as_of is not None:
        body["asOf"] = as_of
    if time_range is not None:
        body["timeRange"] = time_range
    if weights is not None:
        body["weights"] = weights
    if token_budget is not None:
        body["tokenBudget"] = token_budget
    if assemble_context is not None:
        body["assembleContext"] = assemble_context
    if abstention_threshold is not None:
        body["abstentionThreshold"] = abstention_threshold
    if include_quarantined is not None:
        body["includeQuarantined"] = include_quarantined
    if explain is not None:
        body["explain"] = explain
    if filters is not None:
        body["filters"] = filters
    return body


class _BaseClient:
    def __init__(
        self,
        base_url: str,
        api_key: str,
        *,
        timeout_s: float = 10.0,
        max_retries: int = 3,
        retry_base_s: float = 0.2,
    ) -> None:
        if not api_key:
            raise ValueError("api_key is required")
        self._base_url = base_url.rstrip("/")
        self._api_key = api_key
        self._timeout_s = timeout_s
        self._max_retries = max_retries
        self._retry_base_s = retry_base_s

    @property
    def mcp_url(self) -> str:
        return f"{self._base_url}/mcp"

    def _prepare_request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[dict[str, Any]] = None,
        body: Any = None,
        headers: Optional[dict[str, str]] = None,
    ) -> HttpRequest:
        url = f"{self._base_url}{path}"
        if query:
            filtered = {k: str(v) for k, v in query.items() if v is not None}
            if filtered:
                url = f"{url}?{urlencode(filtered)}"

        req_headers = {
            "authorization": f"Bearer {self._api_key}",
            "accept": "application/json",
            "user-agent": "memory-sdk-py/0.1",
        }
        if headers:
            req_headers.update(headers)

        payload: Optional[bytes] = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            req_headers["content-type"] = "application/json"

        return HttpRequest(
            method=method,
            url=url,
            headers=req_headers,
            body=payload,
            timeout_s=self._timeout_s,
        )


class MemoryClient(_BaseClient):
    """Synchronous client for memory-server."""

    def __init__(
        self,
        base_url: str,
        api_key: str,
        *,
        timeout_s: float = 10.0,
        max_retries: int = 3,
        retry_base_s: float = 0.2,
        transport: Optional[SyncTransport] = None,
        sleep_fn: Optional[Callable[[float], None]] = None,
    ) -> None:
        super().__init__(
            base_url,
            api_key,
            timeout_s=timeout_s,
            max_retries=max_retries,
            retry_base_s=retry_base_s,
        )
        self._transport = transport or _default_sync_transport
        self._sleep = sleep_fn or time.sleep

    def close(self) -> None:
        return None

    def __enter__(self) -> MemoryClient:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def _request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[dict[str, Any]] = None,
        body: Any = None,
        headers: Optional[dict[str, str]] = None,
    ) -> tuple[int, dict[str, str], Any]:
        req = self._prepare_request(method, path, query=query, body=body, headers=headers)
        last_error: Optional[BaseException] = None

        for attempt in range(self._max_retries + 1):
            retry_after_s: Optional[float] = None
            try:
                res = self._transport(req)
                parsed = _safe_json(res.body)
                if 200 <= res.status < 300:
                    return res.status, res.headers, parsed
                err = _to_api_error(res.status, res.headers, parsed)
                if res.status not in RETRYABLE_STATUS:
                    raise err
                last_error = err
                retry_after_s = _parse_retry_after(_get_header(res.headers, "retry-after"))
            except MemoryApiError as err:
                if err.status not in RETRYABLE_STATUS:
                    raise
                last_error = err
            except (URLError, TimeoutError, OSError) as err:
                last_error = err

            if attempt == self._max_retries:
                break
            delay = retry_after_s if retry_after_s is not None else _backoff(attempt, self._retry_base_s)
            self._sleep(delay)

        assert last_error is not None
        raise last_error

    def put(
        self,
        namespace: str,
        text: str,
        source: str,
        *,
        key: Optional[str] = None,
        metadata: Optional[dict[str, Any]] = None,
        expected_revision: Optional[int] = None,
        ttl_seconds: Any = _UNSET,
        idempotency_key: Optional[str] = None,
        valid_from: Optional[str] = None,
        valid_to: Any = _UNSET,
        supersedes_key: Optional[str] = None,
        speaker: Optional[str] = None,
        category: Optional[str] = None,
        confidence: Optional[float] = None,
        trust_level: Optional[str] = None,
        user_id: Optional[str] = None,
        session_id: Optional[str] = None,
        agent_id: Optional[str] = None,
    ) -> PutResult:
        body = _build_put_body(
            namespace,
            text,
            source,
            key=key,
            metadata=metadata,
            expected_revision=expected_revision,
            ttl_seconds=ttl_seconds,
            valid_from=valid_from,
            valid_to=valid_to,
            supersedes_key=supersedes_key,
            speaker=speaker,
            category=category,
            confidence=confidence,
            trust_level=trust_level,
            user_id=user_id,
            session_id=session_id,
            agent_id=agent_id,
        )
        idem = idempotency_key or str(uuid.uuid4())
        status, headers, data = self._request(
            "POST",
            "/v1/memories",
            body=body,
            headers={"idempotency-key": idem},
        )
        return PutResult(
            memory=Memory.from_dict(data["memory"]),
            created=(status == 201),
            replayed=(_get_header(headers, "idempotent-replay") == "true"),
        )

    def get(self, namespace: str, key: str) -> Optional[Memory]:
        try:
            _, _, data = self._request("GET", f"/v1/memories/{_enc(namespace)}/{_enc(key)}")
            return Memory.from_dict(data["memory"])
        except MemoryApiError as err:
            if err.status == 404:
                return None
            raise

    def list(self, namespace: str, *, limit: Optional[int] = None, after: Optional[str] = None) -> ListPage:
        _, _, data = self._request("GET", "/v1/memories", query={"namespace": namespace, "limit": limit, "after": after})
        return ListPage.from_dict(data)

    def iterate(self, namespace: str, *, page_size: Optional[int] = None) -> Iterator[Memory]:
        after: Optional[str] = None
        while True:
            page = self.list(namespace, limit=page_size, after=after)
            yield from page.items
            if not page.next_cursor:
                return
            after = page.next_cursor

    def history(self, namespace: str, key: str) -> list[Revision]:
        _, _, data = self._request("GET", f"/v1/memories/{_enc(namespace)}/{_enc(key)}/history")
        return [Revision.from_dict(r) for r in data.get("revisions") or []]

    def delete(self, namespace: str, key: str) -> bool:
        try:
            self._request("DELETE", f"/v1/memories/{_enc(namespace)}/{_enc(key)}")
            return True
        except MemoryApiError as err:
            if err.status == 404:
                return False
            raise

    def delete_namespace(self, namespace: str) -> int:
        _, _, data = self._request("DELETE", f"/v1/namespaces/{_enc(namespace)}")
        return int(data["deleted"])

    def search(
        self,
        namespace: str,
        query: str,
        *,
        limit: Optional[int] = None,
        min_similarity: Optional[float] = None,
        as_of: Optional[str] = None,
        time_range: Optional[dict[str, str]] = None,
        weights: Optional[dict[str, float]] = None,
        token_budget: Optional[int] = None,
        assemble_context: Optional[bool] = None,
        abstention_threshold: Optional[float] = None,
        include_quarantined: Optional[bool] = None,
        explain: Optional[bool] = None,
        filters: Optional[dict[str, Any]] = None,
    ) -> SearchResult:
        body = _build_search_body(
            namespace,
            query,
            limit=limit,
            min_similarity=min_similarity,
            as_of=as_of,
            time_range=time_range,
            weights=weights,
            token_budget=token_budget,
            assemble_context=assemble_context,
            abstention_threshold=abstention_threshold,
            include_quarantined=include_quarantined,
            explain=explain,
            filters=filters,
        )
        _, _, data = self._request("POST", "/v1/search", body=body)
        return SearchResult.from_dict(data)

    def ingest_messages(
        self,
        namespace: str,
        session_id: str,
        messages: list[dict[str, Any]],
        *,
        extract: Optional[bool] = None,
        idempotency_key: Optional[str] = None,
    ) -> IngestResult:
        body: dict[str, Any] = {
            "namespace": namespace,
            "sessionId": session_id,
            "messages": messages,
        }
        if extract is not None:
            body["extract"] = extract
        idem = idempotency_key or str(uuid.uuid4())
        _, _, data = self._request(
            "POST",
            "/v1/conversations/messages",
            body=body,
            headers={"idempotency-key": idem},
        )
        return IngestResult.from_dict(data)

    def get_ingest_batch(self, batch_id: str) -> IngestBatch:
        _, _, data = self._request("GET", f"/v1/ingest/batches/{_enc(batch_id)}")
        return IngestBatch.from_dict(data["batch"])

    def forget(
        self,
        namespace: Optional[str] = None,
        *,
        key: Optional[str] = None,
        user_id: Optional[str] = None,
        query: Optional[str] = None,
        dry_run: Optional[bool] = None,
    ) -> ForgetResult:
        body: dict[str, Any] = {}
        if namespace is not None:
            body["namespace"] = namespace
        if key is not None:
            body["key"] = key
        if user_id is not None:
            body["userId"] = user_id
        if query is not None:
            body["query"] = query
        if dry_run is not None:
            body["dryRun"] = dry_run
        _, _, data = self._request("POST", "/v1/forget", body=body)
        return ForgetResult.from_dict(data)

    def export_data(
        self,
        *,
        namespace: Optional[str] = None,
        user_id: Optional[str] = None,
        include_audit: Optional[bool] = None,
    ) -> dict[str, Any]:
        query: dict[str, Any] = {"namespace": namespace, "userId": user_id}
        if include_audit is not None:
            query["includeAudit"] = "true" if include_audit else "false"
        _, _, data = self._request("GET", "/v1/export", query=query)
        return dict(data)

    def query_audit(
        self,
        *,
        action: Optional[str] = None,
        from_ts: Optional[str] = None,
        to_ts: Optional[str] = None,
        limit: Optional[int] = None,
        after: Optional[str] = None,
    ) -> AuditPage:
        _, _, data = self._request(
            "GET",
            "/v1/audit",
            query={"action": action, "from": from_ts, "to": to_ts, "limit": limit, "after": after},
        )
        return AuditPage.from_dict(data)

    def rotate_key(
        self,
        *,
        key_id: Optional[str] = None,
        name: Optional[str] = None,
        expires_previous_in_seconds: Optional[int] = None,
        new_key_expires_in_seconds: Optional[int] = None,
    ) -> RotateKeyResult:
        body: dict[str, Any] = {}
        if key_id is not None:
            body["keyId"] = key_id
        if name is not None:
            body["name"] = name
        if expires_previous_in_seconds is not None:
            body["expiresPreviousInSeconds"] = expires_previous_in_seconds
        if new_key_expires_in_seconds is not None:
            body["newKeyExpiresInSeconds"] = new_key_expires_in_seconds
        _, _, data = self._request("POST", "/v1/keys/rotate", body=body)
        return RotateKeyResult.from_dict(data)


class AsyncMemoryClient(_BaseClient):
    """Asynchronous client for memory-server."""

    def __init__(
        self,
        base_url: str,
        api_key: str,
        *,
        timeout_s: float = 10.0,
        max_retries: int = 3,
        retry_base_s: float = 0.2,
        transport: Optional[AsyncTransport] = None,
        sleep_fn: Optional[Callable[[float], Awaitable[None]]] = None,
    ) -> None:
        super().__init__(
            base_url,
            api_key,
            timeout_s=timeout_s,
            max_retries=max_retries,
            retry_base_s=retry_base_s,
        )
        self._transport = transport
        self._sleep = sleep_fn or asyncio.sleep

    async def aclose(self) -> None:
        return None

    async def __aenter__(self) -> AsyncMemoryClient:
        return self

    async def __aexit__(self, *_exc: object) -> None:
        await self.aclose()

    async def _send(self, req: HttpRequest) -> HttpResponse:
        if self._transport is not None:
            return await self._transport(req)
        return await asyncio.to_thread(_default_sync_transport, req)

    async def _request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[dict[str, Any]] = None,
        body: Any = None,
        headers: Optional[dict[str, str]] = None,
    ) -> tuple[int, dict[str, str], Any]:
        req = self._prepare_request(method, path, query=query, body=body, headers=headers)
        last_error: Optional[BaseException] = None

        for attempt in range(self._max_retries + 1):
            retry_after_s: Optional[float] = None
            try:
                res = await self._send(req)
                parsed = _safe_json(res.body)
                if 200 <= res.status < 300:
                    return res.status, res.headers, parsed
                err = _to_api_error(res.status, res.headers, parsed)
                if res.status not in RETRYABLE_STATUS:
                    raise err
                last_error = err
                retry_after_s = _parse_retry_after(_get_header(res.headers, "retry-after"))
            except MemoryApiError as err:
                if err.status not in RETRYABLE_STATUS:
                    raise
                last_error = err
            except (URLError, TimeoutError, OSError) as err:
                last_error = err

            if attempt == self._max_retries:
                break
            delay = retry_after_s if retry_after_s is not None else _backoff(attempt, self._retry_base_s)
            await self._sleep(delay)

        assert last_error is not None
        raise last_error

    async def put(
        self,
        namespace: str,
        text: str,
        source: str,
        *,
        key: Optional[str] = None,
        metadata: Optional[dict[str, Any]] = None,
        expected_revision: Optional[int] = None,
        ttl_seconds: Any = _UNSET,
        idempotency_key: Optional[str] = None,
        valid_from: Optional[str] = None,
        valid_to: Any = _UNSET,
        supersedes_key: Optional[str] = None,
        speaker: Optional[str] = None,
        category: Optional[str] = None,
        confidence: Optional[float] = None,
        trust_level: Optional[str] = None,
        user_id: Optional[str] = None,
        session_id: Optional[str] = None,
        agent_id: Optional[str] = None,
    ) -> PutResult:
        body = _build_put_body(
            namespace,
            text,
            source,
            key=key,
            metadata=metadata,
            expected_revision=expected_revision,
            ttl_seconds=ttl_seconds,
            valid_from=valid_from,
            valid_to=valid_to,
            supersedes_key=supersedes_key,
            speaker=speaker,
            category=category,
            confidence=confidence,
            trust_level=trust_level,
            user_id=user_id,
            session_id=session_id,
            agent_id=agent_id,
        )
        idem = idempotency_key or str(uuid.uuid4())
        status, headers, data = await self._request(
            "POST",
            "/v1/memories",
            body=body,
            headers={"idempotency-key": idem},
        )
        return PutResult(
            memory=Memory.from_dict(data["memory"]),
            created=(status == 201),
            replayed=(_get_header(headers, "idempotent-replay") == "true"),
        )

    async def get(self, namespace: str, key: str) -> Optional[Memory]:
        try:
            _, _, data = await self._request("GET", f"/v1/memories/{_enc(namespace)}/{_enc(key)}")
            return Memory.from_dict(data["memory"])
        except MemoryApiError as err:
            if err.status == 404:
                return None
            raise

    async def list(self, namespace: str, *, limit: Optional[int] = None, after: Optional[str] = None) -> ListPage:
        _, _, data = await self._request("GET", "/v1/memories", query={"namespace": namespace, "limit": limit, "after": after})
        return ListPage.from_dict(data)

    async def iterate(self, namespace: str, *, page_size: Optional[int] = None) -> AsyncIterator[Memory]:
        after: Optional[str] = None
        while True:
            page = await self.list(namespace, limit=page_size, after=after)
            for item in page.items:
                yield item
            if not page.next_cursor:
                return
            after = page.next_cursor

    async def history(self, namespace: str, key: str) -> list[Revision]:
        _, _, data = await self._request("GET", f"/v1/memories/{_enc(namespace)}/{_enc(key)}/history")
        return [Revision.from_dict(r) for r in data.get("revisions") or []]

    async def delete(self, namespace: str, key: str) -> bool:
        try:
            await self._request("DELETE", f"/v1/memories/{_enc(namespace)}/{_enc(key)}")
            return True
        except MemoryApiError as err:
            if err.status == 404:
                return False
            raise

    async def delete_namespace(self, namespace: str) -> int:
        _, _, data = await self._request("DELETE", f"/v1/namespaces/{_enc(namespace)}")
        return int(data["deleted"])

    async def search(
        self,
        namespace: str,
        query: str,
        *,
        limit: Optional[int] = None,
        min_similarity: Optional[float] = None,
        as_of: Optional[str] = None,
        time_range: Optional[dict[str, str]] = None,
        weights: Optional[dict[str, float]] = None,
        token_budget: Optional[int] = None,
        assemble_context: Optional[bool] = None,
        abstention_threshold: Optional[float] = None,
        include_quarantined: Optional[bool] = None,
        explain: Optional[bool] = None,
        filters: Optional[dict[str, Any]] = None,
    ) -> SearchResult:
        body = _build_search_body(
            namespace,
            query,
            limit=limit,
            min_similarity=min_similarity,
            as_of=as_of,
            time_range=time_range,
            weights=weights,
            token_budget=token_budget,
            assemble_context=assemble_context,
            abstention_threshold=abstention_threshold,
            include_quarantined=include_quarantined,
            explain=explain,
            filters=filters,
        )
        _, _, data = await self._request("POST", "/v1/search", body=body)
        return SearchResult.from_dict(data)

    async def ingest_messages(
        self,
        namespace: str,
        session_id: str,
        messages: list[dict[str, Any]],
        *,
        extract: Optional[bool] = None,
        idempotency_key: Optional[str] = None,
    ) -> IngestResult:
        body: dict[str, Any] = {
            "namespace": namespace,
            "sessionId": session_id,
            "messages": messages,
        }
        if extract is not None:
            body["extract"] = extract
        idem = idempotency_key or str(uuid.uuid4())
        _, _, data = await self._request(
            "POST",
            "/v1/conversations/messages",
            body=body,
            headers={"idempotency-key": idem},
        )
        return IngestResult.from_dict(data)

    async def get_ingest_batch(self, batch_id: str) -> IngestBatch:
        _, _, data = await self._request("GET", f"/v1/ingest/batches/{_enc(batch_id)}")
        return IngestBatch.from_dict(data["batch"])

    async def forget(
        self,
        namespace: Optional[str] = None,
        *,
        key: Optional[str] = None,
        user_id: Optional[str] = None,
        query: Optional[str] = None,
        dry_run: Optional[bool] = None,
    ) -> ForgetResult:
        body: dict[str, Any] = {}
        if namespace is not None:
            body["namespace"] = namespace
        if key is not None:
            body["key"] = key
        if user_id is not None:
            body["userId"] = user_id
        if query is not None:
            body["query"] = query
        if dry_run is not None:
            body["dryRun"] = dry_run
        _, _, data = await self._request("POST", "/v1/forget", body=body)
        return ForgetResult.from_dict(data)

    async def export_data(
        self,
        *,
        namespace: Optional[str] = None,
        user_id: Optional[str] = None,
        include_audit: Optional[bool] = None,
    ) -> dict[str, Any]:
        query: dict[str, Any] = {"namespace": namespace, "userId": user_id}
        if include_audit is not None:
            query["includeAudit"] = "true" if include_audit else "false"
        _, _, data = await self._request("GET", "/v1/export", query=query)
        return dict(data)

    async def query_audit(
        self,
        *,
        action: Optional[str] = None,
        from_ts: Optional[str] = None,
        to_ts: Optional[str] = None,
        limit: Optional[int] = None,
        after: Optional[str] = None,
    ) -> AuditPage:
        _, _, data = await self._request(
            "GET",
            "/v1/audit",
            query={"action": action, "from": from_ts, "to": to_ts, "limit": limit, "after": after},
        )
        return AuditPage.from_dict(data)

    async def rotate_key(
        self,
        *,
        key_id: Optional[str] = None,
        name: Optional[str] = None,
        expires_previous_in_seconds: Optional[int] = None,
        new_key_expires_in_seconds: Optional[int] = None,
    ) -> RotateKeyResult:
        body: dict[str, Any] = {}
        if key_id is not None:
            body["keyId"] = key_id
        if name is not None:
            body["name"] = name
        if expires_previous_in_seconds is not None:
            body["expiresPreviousInSeconds"] = expires_previous_in_seconds
        if new_key_expires_in_seconds is not None:
            body["newKeyExpiresInSeconds"] = new_key_expires_in_seconds
        _, _, data = await self._request("POST", "/v1/keys/rotate", body=body)
        return RotateKeyResult.from_dict(data)
