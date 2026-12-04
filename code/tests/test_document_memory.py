from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend.evolution.document_memory import DocumentMemory, DocumentMemoryError


class DocumentMemoryTests(unittest.TestCase):
    def test_round_trip_preserves_accepted_pending_and_corrections(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "memory.md"
            memory = DocumentMemory(path)
            saved = memory.save(
                {
                    "accepted_memories": [{"memory_id": "m1", "value": "database systems"}],
                    "pending_proposals": [{"proposal_id": "p1", "value": "retrieval"}],
                    "correction_history": [],
                }
            )
            correction = memory.append_correction(
                {"target": "m1", "before": "database", "after": "database systems"}
            )
            loaded = memory.load()

            self.assertEqual(saved["accepted_memories"][0]["memory_id"], "m1")
            self.assertEqual(loaded["accepted_memories"], saved["accepted_memories"])
            self.assertEqual(loaded["pending_proposals"], saved["pending_proposals"])
            self.assertEqual(loaded["correction_history"][0]["correction_id"], correction["correction_id"])
            text = path.read_text(encoding="utf-8")
            self.assertIn("## Accepted memories", text)
            self.assertIn("## Pending proposals", text)
            self.assertIn("## Correction history", text)

    def test_save_merges_records_instead_of_silently_dropping_existing_memory(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            memory = DocumentMemory(Path(directory) / "memory.md")
            memory.save(
                {
                    "accepted_memories": [{"memory_id": "m1", "value": "first"}],
                    "pending_proposals": [{"proposal_id": "p1", "value": "pending"}],
                }
            )
            memory.save({"accepted_memories": [{"memory_id": "m2", "value": "second"}]})
            loaded = memory.load()
            self.assertEqual(
                {item["memory_id"] for item in loaded["accepted_memories"]},
                {"m1", "m2"},
            )
            self.assertEqual(loaded["pending_proposals"][0]["proposal_id"], "p1")

    def test_atomic_write_failure_keeps_original_file(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "memory.md"
            memory = DocumentMemory(path)
            memory.save({"accepted_memories": [{"memory_id": "m1", "value": "original"}]})
            original = path.read_text(encoding="utf-8")
            with patch("backend.evolution.document_memory.os.replace", side_effect=OSError("disk full")):
                with self.assertRaises(DocumentMemoryError):
                    memory.save({"accepted_memories": [{"memory_id": "m2", "value": "new"}]})
            self.assertEqual(path.read_text(encoding="utf-8"), original)
            self.assertEqual(memory.load()["accepted_memories"][0]["memory_id"], "m1")


if __name__ == "__main__":
    unittest.main()
