from __future__ import annotations

import json
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from backend.contracts import SearchHit, SearchQuery
from backend.evolution.models import PaperRecord
from backend.evolution.store import SQLiteStore
from backend.web import DEFAULT_FRONTEND_DIR, DEFAULT_DB_PATH, WebDependencies, create_server, serve


class FakeDocumentService:
    def status(self, paper: PaperRecord) -> dict:
        return {"status": "processed", "downloaded": True, "parsed": True}

    def process(self, paper: PaperRecord, *, force: bool = False) -> dict:
        return {
            "paper_id": paper.paper_id,
            "status": "processed",
            "parsed": True,
            "force": force,
            "markdown_path": f"data/processed/{paper.paper_id}.md",
        }


class FakeSearchService:
    def search(self, query: SearchQuery):
        self.last_query = query
        return [
            SearchHit(
                paper_id="p1",
                chunk_id="p1-chunk-1",
                score=0.92,
                title="Query Optimization",
                snippet="A full-text query optimization result.",
                page_start=2,
                source="fake-index",
                signals=("keyword", "semantic"),
            ),
            SearchHit(
                paper_id="p2",
                chunk_id="p2-chunk-1",
                score=0.51,
                title="Database Indexing",
                snippet="An indexing result.",
                page_start=1,
                source="fake-index",
            ),
        ]


class FakeAnalysisService:
    def analyze(self, paper: PaperRecord, prompt: str = "", mode: str = "summary") -> dict:
        return {"title": paper.title, "mode": mode, "prompt": prompt, "answer": "test analysis"}

    def discuss(self, query: str, paper_ids: list[str], kind: str = "idea") -> dict:
        return {"query": query, "paper_ids": paper_ids, "mode": kind, "answer": "test discussion"}


class FakeDocumentMemory:
    def __init__(self):
        self.notes = "关注查询优化"

    def snapshot(self, **_kwargs):
        return {
            "version": 3,
            "notes": self.notes,
            "items": [
                {
                    "memory_id": "m1",
                    "subject": "研究重点",
                    "predicate": "interest",
                    "value": "查询优化",
                    "status": "active",
                }
            ],
        }

    def update(self, payload: dict, profile_id: str = "default"):
        self.notes = payload.get("state", payload).get("notes", self.notes)
        return {"profile_id": profile_id, "version": 4, "notes": self.notes}

    def correct(self, correction: str, profile_id: str = "default", context=None):
        return {"profile_id": profile_id, "correction": correction, "context": context or {}}


class FakeEvolution:
    def apply_feedback(self, paper_id: str, event_type: str, payload: dict):
        return {"event_id": 7, "paper_id": paper_id, "event_type": event_type, "payload": payload}


class WebApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tempdir = tempfile.TemporaryDirectory()
        self.store = SQLiteStore(Path(self.tempdir.name) / "library.db")
        self.store.add_paper(
            PaperRecord(
                paper_id="p1",
                title="Query Optimization",
                abstract="A paper about robust query optimization.",
                tags=("query optimization", "database"),
                authors=("A. Author",),
                source="arxiv",
                pdf_url="https://arxiv.org/pdf/p1",
                abstract_url="https://arxiv.org/abs/p1",
                path="data/papers/p1.pdf",
            )
        )
        self.store.add_paper(
            PaperRecord(
                paper_id="p2",
                title="Database Indexing",
                abstract="A paper about indexes.",
                tags=("indexing",),
            )
        )
        dependencies = WebDependencies(
            store=self.store,
            document_service=FakeDocumentService(),
            search_service=FakeSearchService(),
            analysis_service=FakeAnalysisService(),
            document_memory=FakeDocumentMemory(),
            evolution_engine=FakeEvolution(),
        )
        self.server = create_server("127.0.0.1", 0, dependencies=dependencies)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.store.close()
        self.tempdir.cleanup()

    def request(self, path: str, method: str = "GET", value=None):
        data = None if value is None else json.dumps(value).encode("utf-8")
        request = Request(
            self.base_url + path,
            data=data,
            method=method,
            headers={"Content-Type": "application/json"} if data is not None else {},
        )
        try:
            with urlopen(request, timeout=3) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except HTTPError as error:
            try:
                return error.code, json.loads(error.read().decode("utf-8"))
            finally:
                error.close()

    def test_health_search_detail_events_process_memory_and_analysis(self) -> None:
        status, health = self.request("/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(health["ok"])
        self.assertTrue(health["data"]["services"]["search"]["available"])

        status, search = self.request("/api/papers?q=query&mode=keyword&page=1&page_size=1")
        self.assertEqual(status, 200)
        self.assertEqual(search["data"]["items"][0]["paper_id"], "p1")
        self.assertTrue(search["data"]["has_more"])

        status, detail = self.request("/api/papers/p1")
        self.assertEqual(status, 200)
        self.assertEqual(detail["data"]["paper"]["title"], "Query Optimization")
        self.assertEqual(detail["data"]["processing"]["status"], "processed")
        self.assertEqual(detail["data"]["links"]["pdf"], "https://arxiv.org/pdf/p1")

        status, event = self.request(
            "/api/papers/p1/events",
            "POST",
            {"event_type": "liked", "payload": {"topics": ["query optimization"]}},
        )
        self.assertEqual(status, 200)
        self.assertEqual(event["data"]["result"]["event_type"], "liked")

        status, starred = self.request(
            "/api/papers/p1/events", "POST", {"event_type": "starred"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(starred["data"]["event_type"], "starred")

        status, processed = self.request("/api/papers/p1/process", "POST", {"force": True})
        self.assertEqual(status, 200)
        self.assertTrue(processed["data"]["document"]["parsed"])

        status, memory = self.request("/api/memory")
        self.assertEqual(status, 200)
        self.assertEqual(memory["data"]["memory"]["items"][0]["value"], "查询优化")

        status, updated = self.request(
            "/api/memory", "PUT", {"state": {"notes": "改为关注数据库系统"}}
        )
        self.assertEqual(status, 200)
        self.assertEqual(updated["data"]["memory"]["notes"], "改为关注数据库系统")

        status, correction = self.request(
            "/api/memory/correction", "POST", {"correction": "不再优先推荐纯综述"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(correction["data"]["result"]["correction"], "不再优先推荐纯综述")

        status, analysis = self.request(
            "/api/analysis", "POST", {"paper_id": "p1", "kind": "idea", "prompt": "找一个延伸方向"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(analysis["data"]["analysis"]["mode"], "idea")

    def test_missing_optional_service_is_explicit(self) -> None:
        dependencies = WebDependencies(
            store=self.store,
            document_service=None,
            search_service=None,
            analysis_service=None,
            document_memory=None,
            evolution_engine=None,
        )
        server = create_server("127.0.0.1", 0, dependencies=dependencies)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{server.server_port}"
        try:
            with urlopen(base_url + "/api/health", timeout=3) as response:
                health = json.loads(response.read().decode("utf-8"))
            self.assertEqual(health["data"]["status"], "degraded")
            self.assertFalse(health["data"]["services"]["document"]["available"])

            request = Request(base_url + "/api/papers/p1/process", data=b"{}", method="POST")
            with self.assertRaises(HTTPError) as raised:
                urlopen(request, timeout=3)
            self.assertEqual(raised.exception.code, 503)
            try:
                error = json.loads(raised.exception.read().decode("utf-8"))
            finally:
                raised.exception.close()
            self.assertEqual(error["error"]["code"], "service_unavailable")
        finally:
            server.shutdown()
            server.server_close()

    def test_static_resources_exist(self) -> None:
        for path, marker in (("/", "Research Library"), ("/app.js", "fetch"), ("/styles.css", "--accent")):
            request = Request(self.base_url + path)
            with urlopen(request, timeout=3) as response:
                content = response.read().decode("utf-8")
                self.assertEqual(response.status, 200)
                self.assertIn(marker, content)

    def test_invalid_event_and_missing_paper_are_json_errors(self) -> None:
        status, payload = self.request("/api/papers/p1/events", "POST", {"event_type": "unknown"})
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "invalid_event")

        status, payload = self.request("/api/papers/missing")
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"]["code"], "paper_not_found")

    def test_document_endpoint_returns_markdown_chunks(self) -> None:
        self.store.connection.execute(
            """
            INSERT INTO document_chunks
                (chunk_id, paper_id, section_id, content, page_start, page_end, ordinal, metadata_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            ("p1-chunk-1", "p1", None, "## Method\nA source-positioned chunk.", 2, 3, 1, "{}"),
        )
        self.store.connection.commit()

        status, payload = self.request("/api/papers/p1/document")
        self.assertEqual(status, 200)
        document = payload["data"]
        self.assertIn("A source-positioned chunk", document["markdown"])
        self.assertEqual(document["chunks"][0]["page_start"], 2)

    def test_cross_paper_discussion_uses_discuss_contract(self) -> None:
        status, payload = self.request(
            "/api/analysis",
            "POST",
            {
                "paper_ids": ["p1", "p2"],
                "query": "compare the optimization ideas",
                "kind": "insight",
            },
        )
        self.assertEqual(status, 200)
        self.assertIsNone(payload["data"]["paper_id"])
        self.assertEqual(payload["data"]["analysis"]["mode"], "insight")
        self.assertEqual(payload["data"]["analysis"]["paper_ids"], ["p1", "p2"])

    def test_stable_serve_entrypoint_has_expected_defaults(self) -> None:
        self.assertEqual(serve.__defaults__, ("127.0.0.1", 8787, DEFAULT_DB_PATH, DEFAULT_FRONTEND_DIR))


if __name__ == "__main__":
    unittest.main()
