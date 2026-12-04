from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "offload_storage", Path(__file__).resolve().parents[1] / "scripts/offload_storage.py",
)
offload = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(offload)


class StorageOffloadTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve() / "local"
        self.archive = Path(self.temp.name).resolve() / "external"
        self.archive.mkdir()
        self.source = self.root / "data/tmp/example"
        self.source.mkdir(parents=True)
        (self.source / "file.txt").write_text("preserved evidence")
        (self.source / "empty").mkdir()
        self.journals = self.root / "data/runtime/storage-offload"

    def migrate(self):
        return offload.migrate(self.root, self.archive, "data/tmp/example", self.journals)

    def test_round_trip_paths_and_new_writes(self):
        result = self.migrate()
        self.assertEqual(result["status"], "complete")
        self.assertTrue(self.source.is_symlink())
        self.assertEqual((self.source / "file.txt").read_text(), "preserved evidence")
        (self.source / "new.txt").write_text("future writes")
        self.assertEqual((self.archive / "data/tmp/example/new.txt").read_text(), "future writes")
        self.assertTrue((self.source / "empty").is_dir())
        self.assertFalse(list(self.source.parent.glob(".offload-*")))

    def test_conflict_never_overwrites_either_copy(self):
        target = self.archive / "data/tmp/example"
        target.mkdir(parents=True)
        (target / "file.txt").write_text("other contents")
        with self.assertRaisesRegex(ValueError, "conflict"):
            self.migrate()
        self.assertFalse(self.source.is_symlink())
        self.assertEqual((target / "file.txt").read_text(), "other contents")

    def test_copy_failure_retains_source(self):
        with patch.object(offload, "copy_tree", side_effect=OSError("disk detached")):
            with self.assertRaises(OSError):
                self.migrate()
        self.assertEqual((self.source / "file.txt").read_text(), "preserved evidence")

    def test_exfat_metadata_allowed_but_other_extras_rejected(self):
        expected = offload.tree(self.source)[0]
        (self.source / "._file.txt").write_bytes(b"\x00\x05\x16\x07metadata")
        self.assertEqual(offload.archive_entries(self.source, expected), expected)
        (self.source / "unexpected.txt").write_text("unexpected")
        self.assertNotEqual(offload.archive_entries(self.source, expected), expected)

    def test_corrupted_copy_retains_source(self):
        real_copy = offload.copy_tree

        def corrupted(source, target, entries):
            real_copy(source, target, entries)
            (target / "file.txt").write_text("corrupted")

        with patch.object(offload, "copy_tree", side_effect=corrupted):
            with self.assertRaisesRegex(ValueError, "verification"):
                self.migrate()
        self.assertFalse(self.source.is_symlink())

    def test_scope_and_nested_links_rejected(self):
        with self.assertRaises(ValueError):
            offload.migrate(self.root, self.archive, "papers/example", self.journals)
        (self.source / "link").symlink_to(self.source / "file.txt")
        with self.assertRaisesRegex(ValueError, "Link or special"):
            self.migrate()

    def test_link_failure_restores_original(self):
        with patch.object(Path, "symlink_to", side_effect=OSError("link failure")):
            with self.assertRaises(OSError):
                self.migrate()
        self.assertFalse(self.source.is_symlink())
        self.assertEqual((self.source / "file.txt").read_text(), "preserved evidence")

    def test_recovery_before_link_restores_original(self):
        with patch.object(offload.Path, "symlink_to", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.migrate()
        journal = next(self.journals.glob("*.json"))
        record = json.loads(journal.read_text())
        self.assertFalse(self.source.exists())
        offload.release_backup(record, journal)
        self.assertEqual((self.source / "file.txt").read_text(), "preserved evidence")
        self.assertEqual(record["status"], "rolled_back")

    def test_recovery_after_link_keeps_changed_backup(self):
        with patch.object(offload, "release_backup", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.migrate()
        journal = next(self.journals.glob("*.json"))
        record = json.loads(journal.read_text())
        backup = Path(record["backup"])
        (backup / "file.txt").write_text("concurrent writer")
        with self.assertRaisesRegex(ValueError, "retained for review"):
            offload.release_backup(record, journal)
        self.assertEqual((backup / "file.txt").read_text(), "concurrent writer")

    def test_recovery_after_partial_release(self):
        with patch.object(offload, "release_backup", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.migrate()
        journal = next(self.journals.glob("*.json"))
        record = json.loads(journal.read_text())
        (Path(record["backup"]) / "file.txt").unlink()
        offload.release_backup(record, journal)
        self.assertEqual(record["status"], "complete")
        self.assertEqual((self.source / "file.txt").read_text(), "preserved evidence")

    def test_age_policy_uses_newest_descendant(self):
        now = time.time()
        payload = self.source / "large.bin"
        with payload.open("wb") as handle:
            handle.truncate(11 * 1024**2)
        for item in [*self.source.rglob("*"), self.source]:
            os.utime(item, (now - 15 * 86400, now - 15 * 86400))
        found, _ = offload.candidates(self.root, now)
        self.assertEqual(len(found), 1)
        os.utime(self.source / "file.txt", (now, now))
        self.assertEqual(offload.candidates(self.root, now)[0], [])

    def test_unmounted_volume_does_not_move(self):
        with patch.object(offload, "check_volume", side_effect=ValueError("not mounted")):
            result = offload.run(self.root, {}, apply=True)
        self.assertEqual(result["status"], "skipped")
        self.assertFalse(self.source.is_symlink())

    def test_dry_run_does_not_copy(self):
        with patch.object(offload, "check_volume", return_value=self.archive):
            result = offload.run(self.root, {}, apply=False)
        self.assertEqual(result["status"], "preview")
        self.assertEqual(list(self.archive.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
