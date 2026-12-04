from __future__ import annotations

import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from backend.config import LibraryConfig
from backend.scheduler import SchedulerBusyError, WorkerScheduler


class SchedulerTests(unittest.TestCase):
    def scheduler(self, root: Path, **kwargs) -> WorkerScheduler:
        config = LibraryConfig.from_environment(root)
        config = LibraryConfig(
            **{
                **config.__dict__,
                "root": root,
                "db_path": root / "library.db",
                "schedule_enabled": False,
            }
        )
        return WorkerScheduler(
            root / "library.db",
            project_root=root,
            config=config,
            sources=(),
            start=False,
            **kwargs,
        )

    def test_trigger_runs_worker_in_background_and_publishes_summary(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            started = threading.Event()
            finished = threading.Event()

            def fake_run_once(*_args, **kwargs):
                started.set()
                finished.set()
                return {
                    "lookback_days": kwargs["lookback_days"],
                    "daily_report": {
                        "status": "completed",
                        "counts": {"unique_papers": 2, "processed": 2},
                    },
                    "daily_report_archive": {"backend": "store"},
                    "source_errors": [],
                    "document_errors": [],
                    "analysis_errors": [],
                    "orchestration_errors": [],
                }

            scheduler = self.scheduler(root)
            try:
                with patch("backend.scheduler.run_once", side_effect=fake_run_once):
                    accepted = scheduler.trigger({"limit": 20})
                    self.assertEqual(accepted["status"], "accepted")
                    self.assertTrue(started.wait(2))
                    self.assertTrue(finished.wait(2))
                    for _ in range(20):
                        if not scheduler.status()["running"]:
                            break
                        time.sleep(0.01)

                status = scheduler.status()
                self.assertFalse(status["running"])
                self.assertEqual(status["last_result"]["status"], "completed")
                self.assertEqual(status["last_result"]["counts"]["processed"], 2)
            finally:
                scheduler.close()

    def test_second_trigger_is_rejected_while_worker_is_running(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            started = threading.Event()
            release = threading.Event()

            def fake_run_once(*_args, **_kwargs):
                started.set()
                release.wait(2)
                return {"daily_report": {"status": "completed", "counts": {}}}

            scheduler = self.scheduler(root)
            try:
                with patch("backend.scheduler.run_once", side_effect=fake_run_once):
                    scheduler.trigger()
                    self.assertTrue(started.wait(2))
                    with self.assertRaises(SchedulerBusyError) as raised:
                        scheduler.trigger()
                    self.assertEqual(raised.exception.status_code, 409)
                    self.assertTrue(raised.exception.details["running"])
                    release.set()
            finally:
                release.set()
                scheduler.close()


if __name__ == "__main__":
    unittest.main()
