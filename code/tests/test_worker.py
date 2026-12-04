from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from backend.config import LibraryConfig, load_local_env, normalize_schedule_time
from backend.evolution.models import PaperRecord
from backend.evolution.store import SQLiteStore
from backend.worker import next_scheduled_run, run_once, serve_forever


def paper(paper_id: str) -> PaperRecord:
    return PaperRecord(
        paper_id=paper_id,
        title=f"Paper {paper_id}",
        abstract="A paper about database systems.",
        source="arxiv",
        pdf_url=f"https://example.test/{paper_id}.pdf",
    )


class FakeSource:
    name = "arxiv"

    def __init__(self, records):
        self.records = list(records)
        self.config = SimpleNamespace(lookback_days=7.0)
        self.cursors = []

    def fetch(self, cursor):
        self.cursors.append(cursor)
        return iter(self.records)


class FakeProcessor:
    calls = []
    statuses = {}

    def __init__(self, store, root, retention_days):
        self.store = store
        self.root = root
        self.retention_days = retention_days

    def process(self, paper_value):
        self.calls.append(("process", paper_value.paper_id))
        self.statuses[paper_value.paper_id] = {"paper_id": paper_value.paper_id, "status": "processed"}
        return SimpleNamespace(paper_id=paper_value.paper_id)

    def status(self, paper_id):
        return self.statuses.get(paper_id, {"paper_id": paper_id, "status": "failed"})

    def cleanup_expired(self, now=None):
        self.calls.append(("cleanup", now))
        return {"removed": 0, "protected": 0, "errors": []}


class FakeIndexer:
    def __init__(self, store):
        self.store = store

    def index_document(self, parsed):
        FakeProcessor.calls.append(("index", parsed.paper_id))
        return {"indexed": 1, "paper_id": parsed.paper_id}


class FakeAnalysis:
    def __init__(self, label):
        self.label = label

    def to_dict(self):
        return {"status": "succeeded", "label": self.label}


class FakeAnalyzer:
    calls = []

    def __init__(self, store):
        self.store = store

    def analyze(self, paper_id, kind="summary"):
        self.calls.append(("analyze", paper_id, kind))
        return FakeAnalysis(paper_id)

    def discuss(self, query, paper_ids, kind="insight"):
        self.calls.append(("discuss", query, tuple(paper_ids), kind))
        return FakeAnalysis("daily")


class FailingProcessor(FakeProcessor):
    def process(self, paper_value):
        self.calls.append(("process", paper_value.paper_id))
        self.statuses[paper_value.paper_id] = {
            "paper_id": paper_value.paper_id,
            "status": "failed",
            "error": "parser unavailable",
        }
        raise RuntimeError("parser unavailable")


class ConfigTests(unittest.TestCase):
    def test_local_env_file_loads_without_overwriting_process_environment(self):
        with tempfile.TemporaryDirectory() as directory:
            env_path = Path(directory) / ".env"
            env_path.write_text(
                'LIBRARY_LLM_API_KEY="from-file"\n'
                "LIBRARY_LLM_BASE_URL=https://example.test/v1 # local endpoint\n"
                "export LIBRARY_LLM_MODEL=file-model\n",
                encoding="utf-8",
            )
            with patch.dict(
                "os.environ",
                {"LIBRARY_LLM_API_KEY": "from-process"},
                clear=True,
            ):
                loaded = load_local_env(env_path)
                self.assertEqual(loaded, env_path)
                self.assertEqual(os.environ["LIBRARY_LLM_API_KEY"], "from-process")
                self.assertEqual(os.environ["LIBRARY_LLM_BASE_URL"], "https://example.test/v1")
                self.assertEqual(os.environ["LIBRARY_LLM_MODEL"], "file-model")

    def test_defaults_to_three_days_and_five_local_time(self):
        with patch.dict("os.environ", {}, clear=True):
            with tempfile.TemporaryDirectory() as directory:
                config = LibraryConfig.from_environment(Path(directory))

        self.assertEqual(config.arxiv_lookback_days, 3.0)
        self.assertEqual(config.schedule_time, "05:00")
        self.assertEqual(config.worker_interval_seconds, 86400)
        self.assertEqual(config.daily_report_dir.name, "daily_reports")

    def test_environment_can_select_ten_days_and_report_location(self):
        with patch.dict(
            "os.environ",
            {
                "LIBRARY_ARXIV_LOOKBACK_DAYS": "10",
                "LIBRARY_WORKER_SCHEDULE_TIME": "5:07",
                "LIBRARY_DAILY_REPORT_DIR": "reports",
                "LIBRARY_LLM_MODEL_EFFORT": "max",
            },
            clear=True,
        ):
            config = LibraryConfig.from_environment(Path("/tmp/library-test"))

        self.assertEqual(config.arxiv_lookback_days, 10.0)
        self.assertEqual(config.schedule_time, "05:07")
        self.assertEqual(config.daily_report_dir, Path("reports"))
        self.assertEqual(config.llm_model_effort, "max")

    def test_invalid_schedule_falls_back(self):
        self.assertEqual(normalize_schedule_time("25:61"), "05:00")
        with patch.dict("os.environ", {"LIBRARY_ARXIV_LOOKBACK_DAYS": "0"}, clear=True):
            self.assertIsNone(LibraryConfig.from_environment(Path("/tmp/library-test")).arxiv_lookback_days)


class WorkerTests(unittest.TestCase):
    def setUp(self):
        FakeProcessor.calls = []
        FakeProcessor.statuses = {}
        FakeAnalyzer.calls = []

    def test_run_once_uses_three_day_cursor_deduplicates_processing_and_archives_report(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            db = root / "library.db"
            reports = root / "reports"
            source = FakeSource([paper("p1"), paper("p1"), paper("p2")])
            run_at = datetime(2026, 8, 3, 1, 0, tzinfo=timezone.utc)

            with patch("backend.documents.service.DocumentService", FakeProcessor), patch(
                "backend.search.service.LibrarySearchService", FakeIndexer
            ), patch("backend.analysis.service.PaperAnalysisService", FakeAnalyzer):
                result = run_once(
                    db,
                    sources=(source,),
                    auto_download=True,
                    auto_analysis=True,
                    project_root=root,
                    daily_report_dir=reports,
                    now=run_at,
                )

            self.assertEqual(result["ingested"], 3)
            self.assertEqual(result["unique_papers"], 2)
            self.assertEqual(result["processed"], 2)
            self.assertEqual(result["indexed"], 2)
            self.assertEqual(result["analyzed"], 2)
            self.assertEqual(
                source.cursors[0].since,
                datetime(2026, 7, 31, 1, 0, tzinfo=timezone.utc),
            )
            self.assertEqual(
                [call for call in FakeProcessor.calls if call[0] == "process"],
                [("process", "p1"), ("process", "p2")],
            )
            self.assertEqual(
                [call[0] for call in FakeProcessor.calls],
                ["process", "index", "process", "index", "cleanup"],
            )
            self.assertEqual(FakeAnalyzer.calls[0][0], "analyze")
            self.assertEqual(FakeAnalyzer.calls[-1][0], "discuss")
            self.assertIn("所有面向用户的字段都必须使用简体中文", FakeAnalyzer.calls[-1][1])
            self.assertNotIn("Prepare an evidence-bound", FakeAnalyzer.calls[-1][1])

            self.assertEqual(result["daily_report_archive"]["backend"], "store")
            self.assertIsNone(result["daily_report_path"])
            archived = result["daily_report"]
            self.assertEqual(archived["counts"]["unique_papers"], 2)
            self.assertEqual(archived["daily_analysis"]["label"], "daily")
            with SQLiteStore(db) as store:
                self.assertEqual(len(store.list_papers()), 2)
                stored_report = store.get_daily_report(archived["date"])
                self.assertIsNotNone(stored_report)
                self.assertEqual(stored_report["report"]["counts"]["unique_papers"], 2)

    def test_processing_failure_is_retained_in_result_and_report(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = FakeSource([paper("broken")])
            with patch("backend.documents.service.DocumentService", FailingProcessor), patch(
                "backend.search.service.LibrarySearchService", FakeIndexer
            ), patch("backend.analysis.service.PaperAnalysisService", FakeAnalyzer):
                result = run_once(
                    root / "library.db",
                    sources=(source,),
                    auto_download=True,
                    auto_analysis=True,
                    project_root=root,
                    daily_report_dir=root / "reports",
                )

            self.assertEqual(result["processed"], 0)
            self.assertEqual(result["analyzed"], 0)
            self.assertEqual(result["document_errors"][0]["stage"], "process")
            paper_result = result["daily_report"]["papers"][0]
            self.assertEqual(paper_result["processing"]["status"], "failed")
            self.assertTrue(any(error["stage"] == "process" for error in result["daily_report"]["errors"]))

    def test_same_day_reports_are_not_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            report_dir = root / "reports"
            run_at = datetime(2026, 8, 3, 1, 0, tzinfo=timezone.utc)
            with patch.object(SQLiteStore, "save_daily_report", None):
                first = run_once(root / "library.db", project_root=root, daily_report_dir=report_dir, now=run_at)
                second = run_once(root / "library.db", project_root=root, daily_report_dir=report_dir, now=run_at)

            self.assertNotEqual(first["daily_report_path"], second["daily_report_path"])
            self.assertEqual(len(list(report_dir.glob("2026-08-03*.json"))), 2)

    def test_schedule_defaults_to_local_five_and_interval_mode_remains_available(self):
        current = datetime.now().astimezone().replace(hour=4, minute=30, second=0, microsecond=0)
        sleeps = []
        with patch("backend.worker.run_once", return_value={"ok": True}) as runner, redirect_stdout(io.StringIO()):
            serve_forever(
                "/tmp/library-test.db",
                interval_seconds=86400,
                schedule_time="05:00",
                now_fn=lambda: current,
                sleep_fn=sleeps.append,
                max_runs=1,
            )

        self.assertEqual(sleeps, [1800.0])
        self.assertEqual(runner.call_count, 1)
        self.assertEqual(runner.call_args.kwargs["now"].hour, 5)

        sleeps.clear()
        with patch("backend.worker.run_once", return_value={"ok": True}) as runner, redirect_stdout(io.StringIO()):
            serve_forever(
                "/tmp/library-test.db",
                interval_seconds=7,
                schedule=False,
                sleep_fn=sleeps.append,
                max_runs=1,
            )
        self.assertEqual(runner.call_count, 1)
        self.assertEqual(sleeps, [])

    def test_next_schedule_rolls_to_next_day_after_trigger(self):
        current = datetime.now().astimezone().replace(hour=5, minute=1, second=0, microsecond=0)
        next_run = next_scheduled_run(current, "05:00")
        self.assertEqual(next_run.date(), (current + timedelta(days=1)).date())
        self.assertEqual(next_run.hour, 5)


if __name__ == "__main__":
    unittest.main()
