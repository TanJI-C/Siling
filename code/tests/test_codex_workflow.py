from __future__ import annotations

import json
import io
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch
from contextlib import redirect_stdout

from backend.codex_workflow import archive_report, export_daily_input, propose_memory, save_preparation
from backend.config import LibraryConfig
from backend.evolution.models import PaperRecord
from backend.evolution.store import SQLiteStore
from backend.worker import run_once
from test_worker import FakeProcessor, FakeIndexer, FakeSource


class CodexWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db = self.root / "library.db"
        self.config = LibraryConfig(root=self.root, data_dir=self.root / "data", memory_path=self.root / "memory.md")
        self.store = SQLiteStore(self.db)
        self.addCleanup(self.store.close)
        self.store.add_paper(PaperRecord("p1", "Query optimization"))

    def test_prepare_does_not_call_model_accept_memory_clean_or_overwrite_report(self):
        FakeProcessor.calls = []
        self.store.save_daily_report("2026-09-09", "Codex report", paper_ids=["p1"])
        with patch("backend.documents.service.DocumentService", FakeProcessor), patch(
            "backend.search.service.LibrarySearchService", FakeIndexer
        ), patch("backend.analysis.service.PaperAnalysisService", side_effect=AssertionError("model")), patch(
            "backend.worker.MemoryService.from_environment", side_effect=AssertionError("external memory")
        ), patch("backend.worker.MemoryService.consolidate", side_effect=AssertionError("accept")):
            result = run_once(
                self.db, [FakeSource([PaperRecord("p1", "Query optimization")])],
                project_root=self.root, config=self.config, auto_download=True, auto_analysis=True,
                prepare_only=True, now=datetime(2026, 9, 9, 8, tzinfo=timezone.utc),
            )
        self.assertEqual(result["counts"]["processed"], 1)
        self.assertTrue(Path(result["preparation_path"]).exists())
        self.assertFalse(any(call[0] == "cleanup" for call in FakeProcessor.calls))
        self.assertEqual(self.store.get_daily_report("2026-09-09")["report"], "Codex report")

    def test_failed_retry_preserves_input_and_marks_metadata_only(self):
        for papers, errors in [([{"paper_id": "p1"}], []), ([], [{"error": "source unavailable"}])]:
            save_preparation(self.config.data_dir, {
                "date": "2026-09-09", "generated_at": str(len(errors)), "papers": papers, "errors": errors,
            })
        output = self.root / "input.json"
        result = export_daily_input(self.store, self.config, "2026-09-09", output)
        data = json.loads(output.read_text())
        self.assertEqual(result["paper_count"], 1)
        self.assertEqual(data["papers"][0]["evidence_status"], "metadata_only")
        self.assertEqual(data["preparation_runs"][-1]["errors"][0]["error"], "source unavailable")
        self.assertTrue(Path(data["papers"][0]["evidence_file"]).exists())

    def test_archive_validates_ids_and_persists_markdown(self):
        path = self.root / "report.md"
        path.write_text("# 日报\n已阅读论文。", encoding="utf-8")
        with self.assertRaises(ValueError):
            archive_report(self.store, "2026-09-09", path, ["missing"], "completed")
        self.assertIsNone(self.store.get_daily_report("2026-09-09"))
        archive_report(self.store, "2026-09-09", path, ["p1"], "partial")
        self.assertEqual(self.store.get_daily_report("2026-09-09")["report"], path.read_text())

    def test_codex_memory_proposal_is_pending_and_audited(self):
        path = self.root / "proposal.json"
        path.write_text(json.dumps({"proposals": [{
            "subject": "user", "predicate": "interest", "value": "query optimization",
            "confidence": 0.9, "evidence": [{"text": "我关注查询优化", "conversation": "test"}],
        }]}))
        result = propose_memory(self.store, path, "default", None)
        proposal = self.store.get_memory_proposal(result["proposal_ids"][0])
        self.assertEqual(proposal.status, "pending")
        self.assertEqual(proposal.llm_run_id, result["llm_run_id"])
        self.assertEqual(self.store.list_memory_items(), [])
        self.assertEqual(self.store.get_llm_run(result["llm_run_id"])["status"], "succeeded")

    def test_missing_preparation_does_not_claim_successful_collection(self):
        output = self.root / "input.json"
        result = export_daily_input(self.store, self.config, "2026-09-09", output)
        self.assertEqual(result["selection"], "no_preparation")
        self.assertEqual(result["paper_count"], 0)

    def test_cli_feedback_without_model_records_user_reason(self):
        from backend.cli import main

        output = io.StringIO()
        with patch("sys.argv", ["cli", "--db", str(self.db), "feedback", "--paper-id", "p1",
                                "--event", "liked", "--no-model", "--note", "关注查询优化"]), patch(
            "backend.evolution.memory.MemoryService.from_environment", side_effect=AssertionError("model")
        ), redirect_stdout(output):
            main()
        result = json.loads(output.getvalue())
        self.assertIn("event_id", result)

    def test_export_preserves_real_chunk_provenance(self):
        save_preparation(self.config.data_dir, {
            "date": "2026-09-09", "generated_at": "now", "papers": [{"paper_id": "p1"}], "errors": [],
        })
        chunks = [{"paper_id": "p1", "chunk_id": "p1-chunk-7", "page_start": 3, "page_end": 4,
                   "content": "Evidence", "ordinal": 7}]
        output = self.root / "input.json"
        with patch.object(self.store, "list_document_chunks", return_value=chunks):
            export_daily_input(self.store, self.config, "2026-09-09", output)
        path = json.loads(output.read_text())["papers"][0]["evidence_file"]
        self.assertEqual(json.loads(Path(path).read_text())["chunks"], chunks)


if __name__ == "__main__":
    unittest.main()
