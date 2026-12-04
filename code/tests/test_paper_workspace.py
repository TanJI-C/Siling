from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from backend.analysis.service import AnalysisError, PaperAnalysisService
from backend.contracts import DocumentChunk, DocumentSection
from backend.documents.parser import ParsedContent, extract_render_resources
from backend.documents.service import DocumentService
from backend.evolution.models import FeedbackEvent, PaperRecord
from backend.evolution.store import SQLiteStore
from backend.web import LibraryWebApp, WebDependencies


class WorkspaceParser:
    def parse(self, _pdf_path: Path, *, paper_id: str, title: str) -> ParsedContent:
        section = DocumentSection(
            section_id=f"{paper_id}:section:0",
            paper_id=paper_id,
            title="Method",
            level=1,
            content=(
                "k_r-MST repairs a graph while preserving connected routes.\n\n"
                "The method uses bounded search."
            ),
            page_start=2,
            page_end=3,
            ordinal=0,
        )
        chunk = DocumentChunk(
            chunk_id=f"{paper_id}:chunk:0",
            paper_id=paper_id,
            section_id=section.section_id,
            content=section.content,
            page_start=2,
            page_end=3,
            ordinal=0,
            metadata={"source": "fixture"},
        )
        markdown = (
            f"# {title}\n\n## Method\n\n{section.content}\n\n"
            "![Missing figure](figures/missing.png)\n\n"
            "| method | result |\n| --- | --- |\n| repair | connected |\n"
        )
        return ParsedContent(
            markdown=markdown,
            text=section.content,
            sections=(section,),
            chunks=(chunk,),
            page_count=3,
            parser="workspace-fixture",
            content_sha256="fixture-sha",
            metadata={"render_resources": extract_render_resources(markdown, [section])},
        )


class PaperWorkspaceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tempdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tempdir.name)
        self.source = self.root / "source.pdf"
        self.source.write_bytes(b"fixture pdf")
        self.store = SQLiteStore(self.root / "library.db")
        self.paper = PaperRecord(
            paper_id="arxiv:workspace",
            title="Workspace Paper",
            source="arxiv",
            path=str(self.source),
        )
        self.document = DocumentService(
            self.store,
            root=self.root,
            parser=WorkspaceParser(),
            retention_days=1,
        )
        self.document.process(self.paper)
        self.analysis = PaperAnalysisService(self.store, llm_client=None)
        self.app = LibraryWebApp(
            WebDependencies(
                store=self.store,
                document_service=self.document,
                analysis_service=self.analysis,
                search_service=None,
                document_memory=None,
                evolution_engine=None,
            ),
            frontend_dir=self.root,
            owns_store=False,
        )

    def tearDown(self) -> None:
        self.store.close()
        self.tempdir.cleanup()

    def request(self, method: str, path: str, payload=None) -> tuple[int, dict]:
        body = b"" if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        response = self.app.handle(method, path, {"Content-Type": "application/json"}, body)
        return response.status, json.loads(response.body.decode("utf-8"))

    def test_document_envelope_contains_provenance_and_explicit_resources(self) -> None:
        status, payload = self.request("GET", "/api/papers/arxiv%3Aworkspace/document")
        self.assertEqual(status, 200)
        document = payload["data"]
        self.assertEqual(document["schema"], "research-library.paper-reading-workspace.v1")
        self.assertTrue(document["markdown_complete"])
        self.assertEqual(document["markdown_status"], "stored")
        self.assertIn("Missing figure", document["markdown"])
        self.assertEqual(document["sections"][0]["page_start"], 2)
        self.assertEqual(document["chunks"][0]["section_id"], "arxiv:workspace:section:0")
        self.assertEqual(document["chunks"][0]["page_end"], 3)
        self.assertEqual(document["resources"]["images"][0]["status"], "missing")
        self.assertEqual(document["resources"]["tables"][0]["status"], "available")
        self.assertTrue(document["resources"]["available"])
        self.document.process(self.paper, force=True)
        self.assertEqual(len(self.store.list_document_resources(self.paper.paper_id)), 2)

    def test_glossary_api_is_paper_scoped_idempotent_and_deletable(self) -> None:
        section_id = "arxiv:workspace:section:0"
        payload = {
            "selected_text": "k_r-MST",
            "section_id": section_id,
            "context": {"paragraph": "The method uses bounded search."},
            "explanation": "一种用于修复图连接的算法。",
            "source_locations": [{"chunk_id": "arxiv:workspace:chunk:0", "page_start": 2, "page_end": 3}],
        }
        status, created = self.request("POST", "/api/papers/arxiv%3Aworkspace/glossary", payload)
        self.assertEqual(status, 200)
        term = created["data"]["term"]
        self.assertEqual(term["section"]["title"], "Method")
        self.assertEqual(term["source_locations"][0]["paper_id"], "arxiv:workspace")

        status, updated = self.request(
            "POST",
            "/api/papers/arxiv%3Aworkspace/glossary",
            {**payload, "selected_text": "K_R-MST", "explanation": "更新后的解释。"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(updated["data"]["term"]["term_id"], term["term_id"])
        self.assertEqual(updated["data"]["term"]["explanation"], "更新后的解释。")
        term_id = term["term_id"]
        status, put_updated = self.request(
            "PUT",
            f"/api/papers/arxiv%3Aworkspace/glossary/{term_id}",
            {"explanation": "PUT 后的解释。"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(put_updated["data"]["term"]["explanation"], "PUT 后的解释。")

        status, listed = self.request("GET", "/api/papers/arxiv%3Aworkspace/glossary?term=k_r-mst")
        self.assertEqual(status, 200)
        self.assertEqual(listed["data"]["total"], 1)
        term_id = listed["data"]["items"][0]["term_id"]

        status, deleted = self.request(
            "DELETE", f"/api/papers/arxiv%3Aworkspace/glossary/{term_id}"
        )
        self.assertEqual(status, 200)
        self.assertEqual(deleted["data"]["deleted"], term_id)
        status, listed_after = self.request("GET", "/api/papers/arxiv%3Aworkspace/glossary")
        self.assertEqual(status, 200)
        self.assertEqual(listed_after["data"]["items"], [])

    def test_glossary_api_generates_and_caches_missing_explanation(self) -> None:
        status, generated = self.request(
            "POST",
            "/api/papers/arxiv%3Aworkspace/glossary",
            {
                "term": "k_r-MST",
                "selected_text": "k_r-MST",
                "section_id": "arxiv:workspace:section:0",
                "chunk_id": "arxiv:workspace:chunk:0",
            },
        )
        self.assertEqual(status, 200)
        term = generated["data"]["term"]
        self.assertIn("大白话解释", term["explanation"])
        self.assertEqual(term["source_locations"][0]["chunk_id"], "arxiv:workspace:chunk:0")
        self.assertEqual(term["status"], "fallback")

        status, cached = self.request(
            "GET",
            "/api/papers/arxiv%3Aworkspace/glossary?term=k_r-mst",
        )
        self.assertEqual(status, 200)
        self.assertEqual(cached["data"]["items"][0]["explanation"], term["explanation"])

    def test_paper_context_supports_full_section_and_keyword_boundaries(self) -> None:
        full = self.analysis.search_paper_context("arxiv:workspace", mode="full")
        self.assertEqual(full["text_source"], "sections")
        self.assertTrue(full["complete"])
        self.assertEqual(full["sections"][0]["section_id"], "arxiv:workspace:section:0")
        self.assertEqual(full["items"][0]["page_start"], 2)

        section = self.analysis.search_paper_context(
            "arxiv:workspace",
            mode="section",
            section_id="arxiv:workspace:section:0",
        )
        self.assertEqual(section["section"]["title"], "Method")
        self.assertEqual(section["items"][0]["chunk_id"], "arxiv:workspace:chunk:0")

        keyword = self.analysis.search_paper_context(
            "arxiv:workspace", mode="keyword", query="bounded search"
        )
        self.assertEqual(keyword["items"][0]["paper_id"], "arxiv:workspace")
        self.assertEqual(keyword["items"][0]["page_start"], 2)
        self.assertEqual(keyword["items"][0]["source_location"]["chunk_id"], "arxiv:workspace:chunk:0")

        with self.assertRaises(AnalysisError):
            self.analysis.search_paper_context("arxiv:workspace", mode="section")
        with self.assertRaises(AnalysisError):
            self.analysis.search_paper_context("arxiv:workspace", mode="keyword", query="")

        status, api_context = self.request(
            "GET", "/api/papers/arxiv%3Aworkspace/context?mode=keyword&q=bounded%20search"
        )
        self.assertEqual(status, 200)
        self.assertEqual(api_context["data"]["schema"], "research-library.paper-context.v1")

    def test_workspace_state_is_persisted_and_exposed_by_document_api(self) -> None:
        status, empty = self.request("GET", "/api/papers/arxiv%3Aworkspace/workspace")
        self.assertEqual(status, 200)
        self.assertFalse(empty["data"]["exists"])

        state = {
            "selectedSegments": [{"text": "bounded search", "section_id": "arxiv:workspace:section:0"}],
            "messages": [{"role": "user", "content": "用大白话解释"}],
            "retrievals": [],
            "glossary": {},
            "scrollTop": 120,
        }
        status, saved = self.request(
            "PUT", "/api/papers/arxiv%3Aworkspace/workspace", {"state": state}
        )
        self.assertEqual(status, 200)
        self.assertEqual(saved["data"]["state"]["scrollTop"], 120)
        status, loaded = self.request("GET", "/api/papers/arxiv%3Aworkspace/workspace")
        self.assertEqual(status, 200)
        self.assertEqual(loaded["data"]["state"]["messages"][0]["content"], "用大白话解释")

        status, document = self.request("GET", "/api/papers/arxiv%3Aworkspace/document")
        self.assertEqual(status, 200)
        self.assertEqual(document["data"]["workspace"]["state"]["scrollTop"], 120)

    def test_single_paper_analysis_stream_emits_complete_event(self) -> None:
        body = json.dumps(
            {
                "paper_id": self.paper.paper_id,
                "kind": "question",
                "prompt": "这篇论文的方法是什么？",
            },
            ensure_ascii=False,
        ).encode("utf-8")
        response = self.app.handle(
            "POST", "/api/analysis/stream", {"Content-Type": "application/json"}, body
        )
        self.assertEqual(response.status, 200)
        chunks: list[bytes] = []
        self.assertIsNotNone(response.stream)
        response.stream(chunks.append)
        streamed = b"".join(chunks).decode("utf-8")
        self.assertIn("event: start", streamed)
        self.assertIn("event: complete", streamed)
        self.assertNotIn("event: error", streamed)

    def test_cleanup_removes_unprotected_glossary_but_preserves_protected_paper(self) -> None:
        saved = self.store.save_glossary_term(
            "arxiv:workspace",
            selected_text="k_r-MST",
            explanation="一种算法。",
            section_id="arxiv:workspace:section:0",
        )
        self.store.connection.execute(
            "UPDATE paper_artifacts SET retain_until = ? WHERE paper_id = ?",
            ("2020-01-01T00:00:00+00:00", self.paper.paper_id),
        )
        self.store.connection.commit()
        result = self.document.cleanup_expired(now="2020-01-02T00:00:00+00:00")
        self.assertEqual(result["removed"], 1)
        self.assertEqual(self.store.list_glossary_terms(self.paper.paper_id), [])
        self.assertIsNone(self.store.get_paper_workspace_state(self.paper.paper_id))
        self.assertEqual(self.store.list_document_resources(self.paper.paper_id), [])
        self.assertIsNotNone(self.store.get_paper(self.paper.paper_id))

        self.document.process(self.paper)
        self.store.save_glossary_term(
            self.paper.paper_id,
            selected_text="k_r-MST",
            explanation="保留的解释。",
            section_id="arxiv:workspace:section:0",
        )
        self.store.save_paper_workspace_state(
            self.paper.paper_id,
            {"messages": [{"role": "assistant", "content": "保留"}]},
        )
        self.store.record_feedback(FeedbackEvent(self.paper.paper_id, "saved"))
        self.store.connection.execute(
            "UPDATE paper_artifacts SET retain_until = ? WHERE paper_id = ?",
            ("2020-01-01T00:00:00+00:00", self.paper.paper_id),
        )
        self.store.connection.commit()
        protected = self.document.cleanup_expired(now="2020-01-02T00:00:00+00:00")
        self.assertEqual(protected["protected"], 1)
        self.assertEqual(len(self.store.list_glossary_terms(self.paper.paper_id)), 1)
        self.assertIsNotNone(self.store.get_paper_workspace_state(self.paper.paper_id))
        self.assertEqual(len(self.store.list_document_resources(self.paper.paper_id)), 2)


if __name__ == "__main__":
    unittest.main()
