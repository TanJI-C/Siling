from __future__ import annotations

import json
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from backend.contracts import SearchHit, SearchQuery
from backend.evolution.models import FeedbackEvent, PaperRecord
from backend.evolution.store import SQLiteStore
from backend.web import DEFAULT_FRONTEND_DIR, DEFAULT_DB_PATH, WebDependencies, create_server, serve


class FakeDocumentService:
    def __init__(self, artifact_root: Path | None = None):
        self.artifact_root = artifact_root
        self.statuses: dict[str, dict] = {}
        self.chunks: dict[str, list[dict]] = {}
        self.resources: dict[str, list[dict]] = {}

    def status(self, paper: PaperRecord) -> dict:
        return self.statuses.get(
            paper.paper_id,
            {"status": "processed", "downloaded": True, "parsed": True},
        )

    def process(self, paper: PaperRecord, *, force: bool = False) -> dict:
        return {
            "paper_id": paper.paper_id,
            "status": "processed",
            "parsed": True,
            "force": force,
            "markdown_path": f"data/processed/{paper.paper_id}.md",
        }

    def list_document_chunks(self, paper_id: str) -> list[dict]:
        return self.chunks.get(paper_id, [])

    def list_document_resources(self, paper_id: str) -> list[dict]:
        return self.resources.get(paper_id, [])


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
            SearchHit(
                paper_id="p1",
                chunk_id="p1-chunk-2",
                score=0.42,
                title="Query Optimization",
                snippet="A second full-text match.",
                page_start=6,
                source="fake-index",
                signals=("keyword",),
            ),
        ]


class FakeAnalysisService:
    def analyze(self, paper: PaperRecord, prompt: str = "", mode: str = "summary") -> dict:
        return {"title": paper.title, "mode": mode, "prompt": prompt, "answer": "test analysis"}

    def discuss(self, query: str, paper_ids: list[str], kind: str = "idea") -> dict:
        return {"query": query, "paper_ids": paper_ids, "mode": kind, "answer": "test discussion"}

    def ask(self, paper_id: str, question: str, selected_text: str = "", force: bool = False) -> dict:
        return {
            "paper_id": paper_id,
            "mode": "discussion",
            "question": question,
            "selected_text": selected_text,
            "force": force,
            "answer": "test answer",
        }

    def daily_chat(
        self,
        report_date: str,
        query: str,
        messages=None,
        user_context=None,
        selected_text: str = "",
        selected_context=None,
        on_delta=None,
    ) -> dict:
        if callable(on_delta):
            on_delta("test daily ")
            on_delta("chat answer")
        return {
            "schema": "research-library.daily-report-chat.v1",
            "report_date": report_date,
            "query": query,
            "content": {
                "answer": "test daily chat answer",
                "source_facts": [],
                "model_inferences": [],
                "unverified_questions": [],
            },
            "messages_seen": list(messages or []),
            "selected_text": selected_text,
            "selected_context": list(selected_context or []),
        }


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
    def __init__(self, store=None):
        self.store = store

    def apply_feedback(self, paper_id: str, event_type: str, payload: dict):
        event_id = 7
        if self.store is not None:
            event_id = self.store.record_feedback(FeedbackEvent(paper_id, event_type, payload))
        return {"event_id": event_id, "paper_id": paper_id, "event_type": event_type, "payload": payload}


class FakeScheduler:
    def __init__(self):
        self.triggered: list[dict] = []

    def status(self):
        return {"enabled": True, "daily_at": "05:00", "lookback_days": [3, 10]}

    def trigger(self, payload):
        self.triggered.append(dict(payload))
        return {"run_id": "manual-1", "status": "accepted"}


class WebApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tempdir = tempfile.TemporaryDirectory()
        self.store = SQLiteStore(Path(self.tempdir.name) / "library.db")
        self.artifact_root = Path(self.tempdir.name) / "artifacts"
        self.artifact_root.mkdir()
        self.document_service = FakeDocumentService(self.artifact_root)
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
        fake_evolution = FakeEvolution(self.store)
        dependencies = WebDependencies(
            store=self.store,
            document_service=self.document_service,
            search_service=FakeSearchService(),
            analysis_service=FakeAnalysisService(),
            document_memory=FakeDocumentMemory(),
            evolution_engine=fake_evolution,
        )
        self.server = create_server("127.0.0.1", 0, dependencies=dependencies)
        # create_server wraps SQLite stores for HTTP worker threads; keep the
        # fake evolution service on the same request-safe adapter.
        fake_evolution.store = self.server.app.dependencies.store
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

    def stream_request(self, path: str, value=None):
        data = json.dumps(value).encode("utf-8")
        request = Request(
            self.base_url + path,
            data=data,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
            },
        )
        with urlopen(request, timeout=3) as response:
            return response.status, response.headers, response.read().decode("utf-8")

    def test_health_search_detail_events_process_memory_and_analysis(self) -> None:
        status, health = self.request("/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(health["ok"])
        self.assertTrue(health["data"]["services"]["search"]["available"])

        status, search = self.request("/api/papers?q=query&mode=keyword&page=1&page_size=1")
        self.assertEqual(status, 200)
        self.assertEqual(search["data"]["items"][0]["paper_id"], "p1")
        self.assertEqual(search["data"]["items"][0]["match_count"], 2)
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

        status, saved = self.request(
            "/api/papers/p1/events",
            "POST",
            {"event_type": "saved"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(saved["data"]["result"]["event_type"], "saved")

        status, starred = self.request(
            "/api/papers/p1/events", "POST", {"event_type": "starred"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(starred["data"]["event_type"], "starred")

        status, detail_after_events = self.request("/api/papers/p1")
        self.assertEqual(status, 200)
        self.assertTrue(detail_after_events["data"]["flags"]["liked"])
        self.assertTrue(detail_after_events["data"]["flags"]["saved"])
        self.assertTrue(detail_after_events["data"]["flags"]["starred"])
        self.assertTrue(detail_after_events["data"]["flags"]["marked"])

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

        status, question = self.request(
            "/api/analysis",
            "POST",
            {
                "paper_id": "p1",
                "kind": "discussion",
                "prompt": "这篇论文的核心假设是什么？",
                "selected_text": "selected local context",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(question["data"]["analysis"]["mode"], "discussion")
        self.assertEqual(question["data"]["selected_text"], "selected local context")

        status, daily_chat = self.request(
            "/api/analysis",
            "POST",
            {
                "daily_date": "2026-08-02",
                "kind": "daily_chat",
                "prompt": "今天推荐先读什么？",
                "messages": [{"role": "user", "content": "先看整体"}],
                "selected_text": "日报中选中的上下文",
                "selected_context": [{"text": "日报中选中的上下文", "paper_id": "p1"}],
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(daily_chat["data"]["daily_date"], "2026-08-02")
        self.assertEqual(daily_chat["data"]["analysis"]["content"]["answer"], "test daily chat answer")
        self.assertEqual(
            daily_chat["data"]["analysis"]["messages_seen"][0]["content"],
            "先看整体",
        )
        self.assertEqual(daily_chat["data"]["selected_text"], "日报中选中的上下文")
        self.assertEqual(
            daily_chat["data"]["analysis"]["selected_text"],
            "日报中选中的上下文",
        )
        self.assertEqual(
            daily_chat["data"]["analysis"]["selected_context"][0]["paper_id"],
            "p1",
        )

    def test_feedback_markers_can_be_toggled_off_and_on(self) -> None:
        for event_type in ("liked", "saved", "starred"):
            status, payload = self.request(
                "/api/papers/p1/events",
                "POST",
                {"event_type": event_type},
            )
            self.assertEqual(status, 200)
            self.assertEqual(payload["data"]["event_type"], event_type)

        status, detail = self.request("/api/papers/p1")
        self.assertEqual(status, 200)
        self.assertTrue(detail["data"]["flags"]["liked"])
        self.assertTrue(detail["data"]["flags"]["saved"])
        self.assertTrue(detail["data"]["flags"]["starred"])

        for event_type in ("unliked", "unsaved", "unstarred"):
            status, payload = self.request(
                "/api/papers/p1/events",
                "POST",
                {"event_type": event_type},
            )
            self.assertEqual(status, 200)
            self.assertEqual(payload["data"]["event_type"], event_type)

        status, detail = self.request("/api/papers/p1")
        self.assertEqual(status, 200)
        self.assertFalse(detail["data"]["flags"]["liked"])
        self.assertFalse(detail["data"]["flags"]["saved"])
        self.assertFalse(detail["data"]["flags"]["starred"])
        self.assertFalse(detail["data"]["flags"]["marked"])

        status, saved_view = self.request("/api/papers?view=saved&page=1&page_size=20")
        self.assertEqual(status, 200)
        self.assertEqual(saved_view["data"]["items"], [])

        status, payload = self.request(
            "/api/papers/p1/events",
            "POST",
            {"event_type": "liked"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["data"]["event_type"], "liked")
        status, detail = self.request("/api/papers/p1")
        self.assertEqual(status, 200)
        self.assertTrue(detail["data"]["flags"]["liked"])

    def test_streaming_daily_analysis_returns_sse_deltas_and_complete_result(self) -> None:
        status, headers, body = self.stream_request(
            "/api/analysis/stream",
            {
                "daily_date": "2026-08-02",
                "kind": "daily_chat",
                "prompt": "今天推荐先读什么？",
                "messages": [{"role": "user", "content": "先看整体"}],
            },
        )

        self.assertEqual(status, 200)
        self.assertEqual(headers.get_content_type(), "text/event-stream")
        self.assertEqual(headers.get("Transfer-Encoding"), "chunked")
        self.assertIn("event: start\n", body)
        self.assertIn('event: delta\ndata: {"text":"test daily "}\n', body)
        self.assertIn('event: delta\ndata: {"text":"chat answer"}\n', body)
        self.assertIn("event: complete\n", body)
        self.assertNotIn("event: error\n", body)

    def test_paper_views_decorate_filter_sort_and_group_items(self) -> None:
        now = datetime.now(timezone.utc)
        recent_p1 = (now - timedelta(hours=1)).isoformat()
        recent_p3 = (now - timedelta(hours=2)).isoformat()
        old_p2 = (now - timedelta(days=10)).isoformat()
        self.store.connection.execute(
            "UPDATE papers SET published_at = ?, ingested_at = ?, updated_at = ? WHERE paper_id = ?",
            (recent_p1, recent_p1, recent_p1, "p1"),
        )
        self.store.connection.execute(
            "UPDATE papers SET published_at = ?, ingested_at = ?, updated_at = ? WHERE paper_id = ?",
            (old_p2, old_p2, old_p2, "p2"),
        )
        self.store.add_paper(
            PaperRecord(
                paper_id="p3",
                title="Approximate Joins",
                abstract="A paper about approximate joins.",
                tags=("query optimization", "joins"),
                published_at=recent_p3,
            )
        )
        self.store.connection.commit()
        self.document_service.statuses.update(
            {
                "p1": {"status": "processed", "downloaded": True, "parsed": True},
                "p2": {"status": "downloaded", "downloaded": True, "parsed": False},
                "p3": {"status": "not_downloaded", "downloaded": False, "parsed": False},
            }
        )
        for paper_id, event_types in {
            "p1": ("liked", "saved", "starred", "opened"),
            "p2": ("opened",),
        }.items():
            for event_type in event_types:
                self.store.record_feedback(FeedbackEvent(paper_id, event_type))

        def list_ids(path: str) -> list[str]:
            status, payload = self.request(path)
            self.assertEqual(status, 200)
            return [item["paper_id"] for item in payload["data"]["items"]]

        self.assertEqual(list_ids("/api/papers?view=saved"), ["p1"])
        self.assertEqual(list_ids("/api/papers?view=starred"), ["p1"])
        self.assertEqual(list_ids("/api/papers?view=liked"), ["p1"])
        self.assertEqual(list_ids("/api/papers?view=downloaded&sort=title"), ["p2", "p1"])
        self.assertEqual(list_ids("/api/papers?view=processed"), ["p1"])
        self.assertEqual(list_ids("/api/papers?view=unread&sort=title"), ["p3"])
        self.assertEqual(
            list_ids("/api/papers?view=daily&days=2&sort=published"),
            ["p1", "p3"],
        )
        status, daily_papers = self.request(
            f"/api/daily-papers?date={recent_p1[:10]}&page=1&page_size=10"
        )
        self.assertEqual(status, 200)
        self.assertIsNone(daily_papers["data"]["report"])
        self.assertEqual(
            [item["paper_id"] for item in daily_papers["data"]["items"]],
            ["p1", "p3"],
        )

        status, payload = self.request(
            "/api/papers?view=all&sort=title&group_by=tag&page=1&page_size=3"
        )
        self.assertEqual(status, 200)
        items = payload["data"]["items"]
        self.assertEqual([item["paper_id"] for item in items], ["p3", "p2", "p1"])
        self.assertEqual(items[0]["flags"]["unread"], True)
        self.assertEqual(items[2]["flags"]["liked"], True)
        self.assertEqual(items[2]["processing"]["status"], "processed")
        self.assertEqual(
            {group["key"] for group in payload["data"]["groups"]},
            {"database", "indexing", "joins", "query optimization"},
        )

        status, payload = self.request("/api/papers?view=all&sort=domain&group_by=domain")
        self.assertEqual(status, 200)
        self.assertEqual(
            [group["key"] for group in payload["data"]["groups"]],
            ["indexing", "query optimization"],
        )
        self.assertEqual(payload["data"]["total"], 3)
        self.assertTrue(payload["data"]["has_more"] is False)

    def test_paper_view_parameters_and_search_pagination_are_validated(self) -> None:
        for parameter in ("view=unknown", "sort=score", "group_by=venue"):
            status, payload = self.request(f"/api/papers?{parameter}")
            self.assertEqual(status, 400)
            self.assertEqual(payload["error"]["code"], "invalid_parameter")

        status, payload = self.request(
            "/api/papers?q=query&mode=keyword&page=2&page_size=1&view=all"
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["data"]["page"], 2)
        self.assertEqual(payload["data"]["page_size"], 1)
        self.assertEqual(payload["data"]["items"][0]["paper_id"], "p2")

        status, all_history = self.request("/api/papers?days=all&page_size=1")
        self.assertEqual(status, 200)
        self.assertEqual(all_history["data"]["total"], 2)

    def test_local_pdf_route_uses_artifact_root_and_pdf_headers(self) -> None:
        pdf_path = self.artifact_root / "p1" / "paper.pdf"
        pdf_path.parent.mkdir()
        pdf_content = b"%PDF-1.7\nlocal test pdf\n"
        pdf_path.write_bytes(pdf_content)
        self.document_service.statuses["p1"] = {
            "status": "processed",
            "downloaded": True,
            "parsed": True,
            "pdf_path": str(pdf_path),
        }

        with urlopen(self.base_url + "/api/papers/p1/pdf", timeout=3) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers.get_content_type(), "application/pdf")
            self.assertEqual(response.headers["Content-Length"], str(len(pdf_content)))
            self.assertEqual(response.headers["Content-Disposition"], 'inline; filename="p1.pdf"')
            self.assertEqual(response.read(), pdf_content)

        status, payload = self.request("/api/papers/p2/pdf")
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"]["code"], "pdf_not_found")

        outside = Path(self.tempdir.name) / "outside.pdf"
        outside.write_bytes(pdf_content)
        self.document_service.statuses["p1"]["pdf_path"] = str(
            self.artifact_root / ".." / "outside.pdf"
        )
        status, payload = self.request("/api/papers/p1/pdf")
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"]["code"], "pdf_forbidden")

    def test_parser_resource_route_serves_only_registered_assets(self) -> None:
        resource_path = self.artifact_root / "p1" / "mineru_assets" / "figure.png"
        resource_path.parent.mkdir(parents=True)
        resource_path.write_bytes(b"png-bytes")
        resource_id = "p1:resource:figure"
        self.document_service.resources["p1"] = [{
            "resource_id": resource_id,
            "paper_id": "p1",
            "resource_type": "image",
            "reference": "mineru_assets/figure.png",
            "local_path": str(resource_path),
            "status": "available",
            "ordinal": 0,
        }]

        with urlopen(self.base_url + "/api/papers/p1/resources/p1%3Aresource%3Afigure", timeout=3) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers.get_content_type(), "image/png")
            self.assertEqual(response.read(), b"png-bytes")

        outside = Path(self.tempdir.name) / "outside.png"
        outside.write_bytes(b"outside")
        self.document_service.resources["p1"][0]["local_path"] = str(outside)
        status, payload = self.request("/api/papers/p1/resources/p1%3Aresource%3Afigure")
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"]["code"], "resource_forbidden")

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
        resources = (
            ("/", "Research Library"),
            ("/", "立即抓取"),
            ("/", "常见原因（可多选）"),
            ("/app.js", "fetch"),
            ("/inbox.js", "last_deprioritized_reason_codes"),
            ("/styles.css", "--accent"),
            ("/search.html", "检索整篇论文"),
            ("/library.html", "我的文献库"),
            ("/reader.html", "阅读论文"),
            ("/memory.html", "偏好与记忆"),
            ("/common.js", "window.RL"),
            ("/reader.js", "selectedText"),
        )
        for path, marker in resources:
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
        self.document_service.chunks["p1"] = [
            {
                "chunk_id": "p1-chunk-1",
                "paper_id": "p1",
                "section_id": None,
                "content": "## Method\nA source-positioned chunk.",
                "page_start": 2,
                "page_end": 3,
                "ordinal": 1,
            }
        ]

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

    def test_extended_annotations_filters_daily_reports_and_preferences(self) -> None:
        status, note = self.request(
            "/api/papers/p1/notes",
            "POST",
            {"text": "验证查询优化方法的失败模式"},
        )
        self.assertEqual(status, 200)
        note_id = note["data"]["note"]["note_id"]

        status, updated_note = self.request(
            f"/api/papers/p1/notes/{note_id}",
            "PUT",
            {"text": "验证查询优化方法的失败模式与数据集"},
        )
        self.assertEqual(status, 200)
        self.assertIn("数据集", updated_note["data"]["note"]["text"])
        status, content_note = self.request(
            f"/api/papers/p1/notes/{note_id}",
            "PUT",
            {"content": "验证查询优化方法的失败模式通过 content 字段更新"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            content_note["data"]["note"]["text"],
            "验证查询优化方法的失败模式通过 content 字段更新",
        )
        status, mark = self.request(
            "/api/papers/p1/marks",
            "POST",
            {"label": "important"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(mark["data"]["mark"]["label"], "important")

        status, insight = self.request(
            "/api/papers/p1/insights",
            "POST",
            {
                "content": "可将该方法扩展到更大规模的连接查询。",
                "keywords": ["query optimization"],
                "methods": ["ablation"],
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(insight["data"]["insight"]["methods"], ["ablation"])
        self.assertEqual(insight["data"]["paper_insights"]["methods"], ["ablation"])

        for query in (
            "tags=query%20optimization",
            "keywords=query%20optimization",
            "domain=query%20optimization",
            "methods=ablation",
            "marks=important",
            "insights=%E6%89%A9%E5%B1%95",
            "marked=true",
            "marked=important",
            "notes=true",
            "notes=%E5%A4%B1%E8%B4%A5%E6%A8%A1%E5%BC%8F",
        ):
            status, payload = self.request(f"/api/papers?{query}&page=1&page_size=1")
            self.assertEqual(status, 200, query)
            self.assertEqual([item["paper_id"] for item in payload["data"]["items"]], ["p1"])
            self.assertEqual(payload["data"]["total_pages"], 1)

        status, detail = self.request("/api/papers/p1")
        self.assertEqual(status, 200)
        self.assertEqual(len(detail["data"]["annotations"]["notes"]), 1)
        self.assertEqual(len(detail["data"]["annotations"]["insights"]), 1)
        self.assertEqual(detail["data"]["insights"]["keywords"], ["query optimization"])

        status, insight_update = self.request(
            "/api/papers/p1/insights",
            "PUT",
            {"keywords": ["query optimization", "joins"], "key_findings": ["scale"]},
        )
        self.assertEqual(status, 200)
        self.assertEqual(insight_update["data"]["paper_insights"]["keywords"], ["query optimization", "joins"])
        structured_id = insight_update["data"]["paper_insights"]["insight_id"]
        status, deleted_structured = self.request(
            f"/api/papers/p1/insights/{structured_id}", "DELETE"
        )
        self.assertEqual(status, 200)
        self.assertEqual(deleted_structured["data"]["deleted"], structured_id)
        status, insight_after_delete = self.request("/api/papers/p1/insights")
        self.assertEqual(status, 200)
        self.assertNotIn("paper_insights", insight_after_delete["data"])

        status, deleted_note = self.request(
            f"/api/papers/p1/notes/{note_id}",
            "DELETE",
        )
        self.assertEqual(status, 200)
        self.assertEqual(deleted_note["data"]["deleted"], note_id)
        status, note_after_delete = self.request("/api/papers/p1/notes")
        self.assertEqual(status, 200)
        self.assertEqual(note_after_delete["data"]["notes"], [])

        status, report = self.request(
            "/api/daily-reports/2026-08-02",
            "PUT",
            {
                "title": "数据库日报",
                "paper_ids": ["p1", "p2"],
                "report": {"source_facts": ["两篇本地论文"]},
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(report["data"]["date"], "2026-08-02")

        status, reports = self.request("/api/daily-reports?from=2026-08-01&to=2026-08-03")
        self.assertEqual(status, 200)
        self.assertEqual(reports["data"]["total"], 1)
        self.assertEqual(reports["data"]["items"][0]["paper_count"], 2)

        status, daily = self.request("/api/daily-reports/2026-08-02")
        self.assertEqual(status, 200)
        self.assertEqual(daily["data"]["report"]["source_facts"], ["两篇本地论文"])
        self.assertEqual(
            [item["paper_id"] for item in daily["data"]["papers"]["items"]],
            ["p1", "p2"],
        )
        status, daily_alias = self.request("/api/daily-papers?date=2026-08-02&page_size=1")
        self.assertEqual(status, 200)
        self.assertEqual(daily_alias["data"]["total"], 2)
        self.assertEqual(daily_alias["data"]["total_pages"], 2)

        status, preference = self.request(
            "/api/preferences",
            "PUT",
            {
                "scope": "daily_report",
                "category": "evidence",
                "key": "preferred_sources",
                "value": {"prefer": "source facts"},
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(preference["data"]["scope"], "daily_report")
        self.assertEqual(preference["data"]["key"], "preferred_sources")
        status, preferences = self.request("/api/preferences?scope=daily_report&category=evidence")
        self.assertEqual(status, 200)
        self.assertEqual(preferences["data"]["items"][0]["value"]["prefer"], "source facts")
        preference_id = preferences["data"]["items"][0]["preference_id"]
        status, deleted_preference = self.request(
            f"/api/preferences?preference_id={preference_id}", "DELETE"
        )
        self.assertEqual(status, 200)
        self.assertIn(preference_id, deleted_preference["data"]["removed"])

        status, page = self.request(
            "/api/pages/library",
            "PUT",
            {
                "query": {"date": "2026-08-02"},
                "version": 2,
                "schema": "library.v2",
                "data": {"sections": ["report", "papers"]},
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(page["data"]["version"], 2)
        status, page_read = self.request("/api/pages/library")
        self.assertEqual(status, 200)
        self.assertEqual(page_read["data"]["data"]["sections"], ["report", "papers"])
        self.assertEqual(page_read["data"]["schema"], "library.v2")

        status, render_page = self.request(
            "/api/render-data/daily",
            "PUT",
            {
                "source": "codex",
                "data": {"items": [{"paper_id": "p1"}], "reports": []},
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(render_page["data"]["page"], "daily")
        status, render_read = self.request("/api/render-data/daily")
        self.assertEqual(status, 200)
        self.assertEqual(render_read["data"]["data"]["items"][0]["paper_id"], "p1")
        status, render_pages = self.request("/api/render-data")
        self.assertEqual(status, 200)
        self.assertTrue(any(item["page"] == "daily" for item in render_pages["data"]["items"]))

        status, scheduler = self.request("/api/scheduler/status")
        self.assertEqual(status, 200)
        self.assertEqual(scheduler["data"]["daily_at"], "05:00")
        status, scheduler_error = self.request("/api/scheduler/trigger", "POST", {})
        self.assertEqual(status, 503)
        self.assertEqual(scheduler_error["error"]["code"], "scheduler_unavailable")

    def test_store_backed_daily_pagination_does_not_double_slice(self) -> None:
        self.store.save_daily_report("2026-08-01", {"title": "旧日报"}, paper_ids=["p1"])
        self.store.save_daily_report("2026-08-02", {"title": "中日报"}, paper_ids=["p2"])
        self.store.save_daily_report(
            "2026-08-03", {"title": "新日报"}, paper_ids=["p1", "p2"]
        )

        status, reports = self.request("/api/daily-reports?page=2&page_size=1")
        self.assertEqual(status, 200)
        self.assertEqual(reports["data"]["page"], 2)
        self.assertEqual(reports["data"]["total"], 3)
        self.assertEqual(reports["data"]["total_pages"], 3)
        self.assertEqual(reports["data"]["items"][0]["date"], "2026-08-02")

        status, papers = self.request("/api/daily-papers?date=2026-08-03&page=2&page_size=1")
        self.assertEqual(status, 200)
        self.assertEqual(papers["data"]["total"], 2)
        self.assertEqual(papers["data"]["total_pages"], 2)
        self.assertEqual([item["paper_id"] for item in papers["data"]["items"]], ["p2"])
        status, path_papers = self.request("/api/daily-papers/2026-08-03?page_size=1")
        self.assertEqual(status, 200)
        self.assertEqual(path_papers["data"]["date"], "2026-08-03")

    def test_render_data_reads_external_json_and_scheduler_service(self) -> None:
        render_root = Path(self.tempdir.name) / "render"
        render_root.mkdir()
        (render_root / "codex-page.json").write_text(
            json.dumps(
                {
                    "version": 4,
                    "schema": "codex.page.v4",
                    "data": {"generated": True, "items": ["p1"]},
                }
            ),
            encoding="utf-8",
        )
        status, page = self.request("/api/pages/codex-page?date=2026-08-03")
        self.assertEqual(status, 200)
        self.assertEqual(page["data"]["version"], 4)
        self.assertEqual(page["data"]["schema"], "codex.page.v4")
        self.assertEqual(page["data"]["data"]["items"], ["p1"])

        scheduler = FakeScheduler()
        self.server.app.dependencies.scheduler = scheduler
        status, scheduler_status = self.request("/api/scheduler/status")
        self.assertEqual(status, 200)
        self.assertTrue(scheduler_status["data"]["enabled"])
        self.assertTrue(scheduler_status["data"]["trigger_available"])
        status, triggered = self.request(
            "/api/scheduler/trigger", "POST", {"lookback_days": [3, 10]}
        )
        self.assertEqual(status, 202)
        self.assertTrue(triggered["data"]["accepted"])
        self.assertEqual(scheduler.triggered, [{"lookback_days": [3, 10]}])

    def test_default_server_injects_production_scheduler(self) -> None:
        from unittest.mock import patch

        scheduler = FakeScheduler()
        with patch("backend.scheduler.WorkerScheduler", return_value=scheduler):
            server = create_server(
                "127.0.0.1",
                0,
                db_path=Path(self.tempdir.name) / "production.db",
            )
        try:
            self.assertIs(server.app.dependencies.scheduler, scheduler)
        finally:
            server.server_close()

    def test_analysis_receives_annotation_and_preference_context(self) -> None:
        self.request("/api/papers/p1/notes", "POST", {"text": "保留这条阅读笔记"})
        self.request(
            "/api/papers/p1/insights",
            "POST",
            {"keywords": ["context keyword"], "methods": ["context method"], "content": "保留这条洞察"},
        )
        self.request(
            "/api/preferences",
            "PUT",
            {"scope": "idea", "category": "format", "value": "实验假设"},
        )
        status, payload = self.request(
            "/api/analysis",
            "POST",
            {"paper_id": "p1", "kind": "insight", "prompt": "找可验证的启发"},
        )
        self.assertEqual(status, 200)
        context = payload["data"]["user_context"]
        self.assertEqual(context["annotations"]["p1"]["notes"][0]["text"], "保留这条阅读笔记")
        self.assertEqual(context["annotations"]["p1"]["paper_insights"]["keywords"], ["context keyword"])
        self.assertEqual(context["preferences"][0]["scope"], "idea")

    def test_stable_serve_entrypoint_has_expected_defaults(self) -> None:
        self.assertEqual(serve.__defaults__, ("127.0.0.1", 8787, DEFAULT_DB_PATH, DEFAULT_FRONTEND_DIR))


if __name__ == "__main__":
    unittest.main()
