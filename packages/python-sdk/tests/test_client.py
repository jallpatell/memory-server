from __future__ import annotations

import asyncio
from email.utils import format_datetime
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import sys
import threading
import unittest
from email.message import Message
from io import BytesIO
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError, URLError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from memory_sdk import (  # noqa: E402
    AsyncMemoryClient,
    HttpRequest,
    HttpResponse,
    MemoryApiError,
    MemoryClient,
    MemoryConflictError,
)


def _sample_memory(key: str = "k1", rev: int = 1) -> dict:
    return {
        "namespace": "ns",
        "key": key,
        "text": "User prefers dark mode.",
        "source": "chat:1",
        "metadata": {"tag": "ui"},
        "revision": rev,
        "createdAt": "2026-12-17T00:00:00.000Z",
        "updatedAt": "2026-12-17T00:00:00.000Z",
        "expiresAt": None,
        "embedded": True,
        "trustLevel": "trusted",
    }


def _json_response(status: int, payload: object, headers: dict[str, str] | None = None) -> HttpResponse:
    hdrs = {"content-type": "application/json", "x-request-id": "req-123"}
    if headers:
        hdrs.update(headers)
    body = json.dumps(payload).encode("utf-8") if payload is not None else b""
    return HttpResponse(status=status, headers=hdrs, body=body)


class SyncClientContractTests(unittest.TestCase):
    def test_put_ttl_unset_vs_none_and_idempotency_replay(self) -> None:
        captured: list[HttpRequest] = []

        def transport(req: HttpRequest) -> HttpResponse:
            captured.append(req)
            if len(captured) == 1:
                return _json_response(201, {"memory": _sample_memory()})
            return _json_response(200, {"memory": _sample_memory(rev=2)}, {"idempotent-replay": "true"})

        with MemoryClient("http://127.0.0.1:9999/", "mk_test", transport=transport) as client:
            self.assertEqual(client.mcp_url, "http://127.0.0.1:9999/mcp")

            r1 = client.put("ns", "fact", "chat:1")
            self.assertTrue(r1.created)
            self.assertFalse(r1.replayed)
            b1 = json.loads(captured[0].body.decode("utf-8"))
            self.assertNotIn("ttlSeconds", b1)
            self.assertIn("idempotency-key", captured[0].headers)

            r2 = client.put("ns", "fact", "chat:1", key="k1", expected_revision=1, ttl_seconds=None, idempotency_key="idem-fixed-123")
            self.assertFalse(r2.created)
            self.assertTrue(r2.replayed)
            b2 = json.loads(captured[1].body.decode("utf-8"))
            self.assertIn("ttlSeconds", b2)
            self.assertIsNone(b2["ttlSeconds"])
            self.assertEqual(captured[1].headers["idempotency-key"], "idem-fixed-123")

    def test_retries_with_retry_after_and_stable_idempotency_key(self) -> None:
        attempts: list[HttpRequest] = []
        sleeps: list[float] = []

        def transport(req: HttpRequest) -> HttpResponse:
            attempts.append(req)
            if len(attempts) == 1:
                return _json_response(429, {"error": {"code": "rate_limited", "message": "slow down"}}, {"retry-after": "2"})
            if len(attempts) == 2:
                raise URLError("transient reset")
            if len(attempts) == 3:
                future = format_datetime(datetime.now(timezone.utc) + timedelta(seconds=60))
                return _json_response(503, {"error": {"code": "unavailable", "message": "busy"}}, {"retry-after": future})
            return _json_response(201, {"memory": _sample_memory()})

        client = MemoryClient(
            "http://127.0.0.1:9999",
            "mk_test",
            max_retries=4,
            retry_base_s=0.1,
            transport=transport,
            sleep_fn=sleeps.append,
        )
        res = client.put("ns", "fact", "chat:1")
        self.assertTrue(res.created)
        self.assertEqual(len(attempts), 4)
        # All retries must share the exact same Idempotency-Key.
        idem_keys = {req.headers["idempotency-key"] for req in attempts}
        self.assertEqual(len(idem_keys), 1)
        # Sleeps: 2.0s from Retry-After, jittered backoff <= 0.2s, capped 30.0s from future HTTP-date.
        self.assertEqual(sleeps[0], 2.0)
        self.assertGreaterEqual(sleeps[1], 0.0)
        self.assertLessEqual(sleeps[1], 0.2)
        self.assertLessEqual(sleeps[2], 30.0)
        self.assertGreater(sleeps[2], 25.0)

    def test_error_types_and_non_retryable_4xx(self) -> None:
        calls = 0

        def conflict_transport(_req: HttpRequest) -> HttpResponse:
            nonlocal calls
            calls += 1
            return _json_response(
                409,
                {"error": {"code": "revision_conflict", "message": "stale revision", "details": {"currentRevision": 7}}},
            )

        client = MemoryClient("http://127.0.0.1:9999", "mk_test", max_retries=3, transport=conflict_transport)
        with self.assertRaises(MemoryConflictError) as ctx:
            client.put("ns", "fact", "chat:1", key="k1", expected_revision=2)
        self.assertEqual(calls, 1)
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.current_revision, 7)
        self.assertEqual(ctx.exception.request_id, "req-123")

        def not_found_transport(_req: HttpRequest) -> HttpResponse:
            return _json_response(404, {"error": {"code": "not_found", "message": "missing"}})

        c404 = MemoryClient("http://127.0.0.1:9999", "mk_test", transport=not_found_transport)
        self.assertIsNone(c404.get("ns", "missing"))
        self.assertFalse(c404.delete("ns", "missing"))

        def bad_req_transport(_req: HttpRequest) -> HttpResponse:
            return _json_response(400, {"error": {"code": "invalid_request", "message": "bad input"}})

        c400 = MemoryClient("http://127.0.0.1:9999", "mk_test", transport=bad_req_transport)
        with self.assertRaises(MemoryApiError) as err400:
            c400.search("ns", "")
        self.assertEqual(err400.exception.status, 400)
        self.assertEqual(err400.exception.code, "invalid_request")

    def test_all_crud_search_ingest_and_governance_methods(self) -> None:
        seen: list[tuple[str, str]] = []

        def transport(req: HttpRequest) -> HttpResponse:
            path_q = req.url.removeprefix("http://127.0.0.1:9999")
            seen.append((req.method, path_q))
            if req.method == "GET" and path_q.startswith("/v1/memories?"):
                if "after=k1" in path_q:
                    return _json_response(200, {"items": [_sample_memory("k2")], "nextCursor": None})
                return _json_response(200, {"items": [_sample_memory("k1")], "nextCursor": "k1"})
            if req.method == "GET" and path_q == "/v1/memories/ns/k1":
                return _json_response(200, {"memory": _sample_memory("k1")})
            if req.method == "GET" and path_q == "/v1/memories/ns/k1/history":
                return _json_response(
                    200,
                    {"revisions": [{"revision": 1, "text": "v1", "source": "chat:1", "metadata": {}, "actor": "k", "createdAt": "2026-12-17T00:00:00Z"}]},
                )
            if req.method == "DELETE" and path_q == "/v1/memories/ns/k1":
                return HttpResponse(status=204, headers={}, body=b"")
            if req.method == "DELETE" and path_q == "/v1/namespaces/ns":
                return _json_response(200, {"deleted": 3})
            if req.method == "POST" and path_q == "/v1/search":
                return _json_response(
                    200,
                    {
                        "hits": [{"memory": _sample_memory("k1"), "score": 0.91, "similarity": 0.88, "matched": ["vector", "keyword"]}],
                        "degraded": False,
                        "abstained": False,
                    },
                )
            if req.method == "POST" and path_q == "/v1/conversations/messages":
                return _json_response(202, {"batchId": "b-1", "accepted": 2, "deduped": 0, "status": "queued"})
            if req.method == "GET" and path_q == "/v1/ingest/batches/b-1":
                return _json_response(
                    200,
                    {"batch": {"id": "b-1", "status": "completed", "messageCount": 2, "dedupedCount": 0, "extractedCount": 1, "error": None, "createdAt": "2026-12-17T00:00:00Z", "completedAt": "2026-12-17T00:00:01Z"}},
                )
            if req.method == "POST" and path_q == "/v1/forget":
                return _json_response(200, {"deletedCount": 1, "keys": ["k1"], "derivedCleaned": 2, "dryRun": True})
            if req.method == "GET" and path_q.startswith("/v1/export"):
                return _json_response(200, {"tenantId": "t-1", "memories": [_sample_memory("k1")]})
            if req.method == "GET" and path_q.startswith("/v1/audit"):
                return _json_response(
                    200,
                    {
                        "items": [
                            {
                                "id": "10",
                                "tenantId": "t-1",
                                "keyId": "k-1",
                                "actor": "key:k-1",
                                "action": "memory.forget",
                                "resourceType": "memory",
                                "resourceRef": "sha256:abc",
                                "outcome": "success",
                                "requestId": "req-1",
                                "metadata": {},
                                "createdAt": "2026-12-17T00:00:00Z",
                            }
                        ],
                        "nextCursor": None,
                    },
                )
            if req.method == "POST" and path_q == "/v1/keys/rotate":
                return _json_response(
                    200,
                    {
                        "key": "mk_new_secret",
                        "keyId": "k-2",
                        "keyPrefix": "mk_new_s",
                        "keyVersion": 2,
                        "rotatedFromId": "k-1",
                        "previousKeyExpiresAt": "2026-12-18T00:00:00Z",
                        "scopes": ["read", "write"],
                        "createdAt": "2026-12-17T00:00:00Z",
                    },
                )
            raise AssertionError(f"unexpected request: {req.method} {path_q}")

        c = MemoryClient("http://127.0.0.1:9999", "mk_test", transport=transport)
        self.assertEqual(c.get("ns", "k1").key, "k1")
        self.assertEqual([m.key for m in c.iterate("ns", page_size=1)], ["k1", "k2"])
        self.assertEqual(len(c.history("ns", "k1")), 1)
        self.assertTrue(c.delete("ns", "k1"))
        self.assertEqual(c.delete_namespace("ns"), 3)
        search_res = c.search("ns", "dark mode", assemble_context=True, token_budget=500)
        self.assertEqual(len(search_res.hits), 1)
        ing = c.ingest_messages("ns", "sess-1", [{"messageId": "m1", "role": "user", "content": "hi", "timestamp": "2026-12-17T00:00:00Z"}])
        self.assertEqual(ing.batch_id, "b-1")
        self.assertEqual(c.get_ingest_batch("b-1").status, "completed")
        f_res = c.forget("ns", key="k1", dry_run=True)
        self.assertTrue(f_res.dry_run)
        self.assertEqual(f_res.deleted_count, 1)
        exp = c.export_data(namespace="ns")
        self.assertEqual(exp["tenantId"], "t-1")
        aud = c.query_audit(action="memory.forget", limit=10)
        self.assertEqual(aud.items[0].action, "memory.forget")
        rot = c.rotate_key(expires_previous_in_seconds=60)
        self.assertEqual(rot.key_version, 2)

    def test_default_sync_transport_handles_http_and_http_error(self) -> None:
        class FakeUrlopenResp:
            def __init__(self, status: int, payload: bytes, headers: dict[str, str]) -> None:
                self.status = status
                self._payload = payload
                self.headers = Message()
                for k, v in headers.items():
                    self.headers[k] = v

            def read(self) -> bytes:
                return self._payload

            def __enter__(self) -> FakeUrlopenResp:
                return self

            def __exit__(self, *_exc: object) -> None:
                return None

        err_headers = Message()
        err_headers["content-type"] = "application/json"
        err_headers["x-request-id"] = "req-http-err"
        http_err = HTTPError(
            "http://127.0.0.1:9999/v1/memories/ns/k1",
            404,
            "Not Found",
            err_headers,
            BytesIO(json.dumps({"error": {"code": "not_found", "message": "missing"}}).encode("utf-8")),
        )
        ok_resp = FakeUrlopenResp(
            201,
            json.dumps({"memory": _sample_memory("u1")}).encode("utf-8"),
            {"content-type": "application/json", "x-request-id": "req-ok"},
        )

        with patch("memory_sdk.client.urlopen", side_effect=[ok_resp, http_err]):
            client = MemoryClient("http://127.0.0.1:9999", "mk_test")
            res = client.put("ns", "hello", "chat:1")
            self.assertTrue(res.created)
            self.assertEqual(res.memory.key, "u1")
            self.assertIsNone(client.get("ns", "k1"))


class AsyncAndLiveHttpTests(unittest.TestCase):
    def test_async_client_iterate_and_retries(self) -> None:
        calls = 0

        async def async_transport(req: HttpRequest) -> HttpResponse:
            nonlocal calls
            calls += 1
            if req.method == "POST" and req.url.endswith("/v1/memories") and calls == 1:
                return _json_response(500, {"error": {"code": "internal", "message": "oops"}})
            if req.method == "POST" and req.url.endswith("/v1/memories"):
                return _json_response(201, {"memory": _sample_memory("async-1")})
            if "after=async-1" in req.url:
                return _json_response(200, {"items": [_sample_memory("async-2")], "nextCursor": None})
            return _json_response(200, {"items": [_sample_memory("async-1")], "nextCursor": "async-1"})

        async def sleep_noop(_secs: float) -> None:
            return None

        async def run() -> None:
            async with AsyncMemoryClient(
                "http://127.0.0.1:9999",
                "mk_test",
                transport=async_transport,
                sleep_fn=sleep_noop,
            ) as client:
                put_res = await client.put("ns", "hello", "chat:1")
                self.assertTrue(put_res.created)
                keys = [m.key async for m in client.iterate("ns", page_size=1)]
                self.assertEqual(keys, ["async-1", "async-2"])

        asyncio.run(run())

    def test_live_http_server_roundtrip_sync_and_async(self) -> None:
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("content-length", "0"))
                _ = self.rfile.read(length)
                if self.path == "/v1/memories":
                    payload = json.dumps({"memory": _sample_memory("live-1")}).encode("utf-8")
                    self.send_response(201)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                self.send_response(404)
                self.end_headers()

            def do_GET(self) -> None:
                if self.path == "/v1/memories/ns/live-1":
                    payload = json.dumps({"memory": _sample_memory("live-1")}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                self.send_response(404)
                self.end_headers()

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{port}"
            sync_c = MemoryClient(base, "mk_live")
            res = sync_c.put("ns", "hello", "chat:live")
            self.assertEqual(res.memory.key, "live-1")
            self.assertEqual(sync_c.get("ns", "live-1").key, "live-1")

            async def run_async() -> None:
                async with AsyncMemoryClient(base, "mk_live") as async_c:
                    mem = await async_c.get("ns", "live-1")
                    self.assertIsNotNone(mem)
                    assert mem is not None
                    self.assertEqual(mem.key, "live-1")

            asyncio.run(run_async())
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
