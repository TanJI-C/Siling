import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workspace/personal"))
import storage_files as files
from storage import Storage, Stop, VERIFIED, REVIEW
from storage_scan import settings


class SimulatedMac(files.Mac):
    online = True
    uuid = "volume-one"
    connection = "plug1"
    readonly = False
    free = 10 * files.GIB
    local_free = 20 * files.GIB

    def volume(self, path):
        if not self.online:
            raise files.Disconnected("未连接，已暂停")
        return dict(device=path.stat().st_dev, uuid=self.uuid, readonly=self.readonly, connection=self.connection,
                    free=self.free, total=200 * files.GIB)

    def capacity(self, path):
        return dict(free=self.local_free, total=100 * files.GIB)

    def trash(self, path, expected):
        assert files.identity(path.stat()) == expected
        path.rename(self.home / "Trash" / path.name)


class PersonalStorage(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.home = self.base / "user"
        self.root = self.home / "Siling"
        self.downloads = self.home / "Downloads"
        self.archive = self.base / "PSSD/archive"
        for path in [self.downloads, self.root, self.archive, self.home / "Trash"]:
            path.mkdir(parents=True)
        self.mac = SimulatedMac(self.home)
        if not hasattr(self.home.stat(), "st_birthtime"):
            # Simulate macOS creation times on other test runners.
            clock = patch("storage_scan.age_days", side_effect=lambda c, m, now: files.age_days(m, m, now))
            clock.start()
            self.addCleanup(clock.stop)
        self.config = dict(days=0, mib=0, roots=[dict(kind="downloads", path=str(self.downloads))])
        self.call("settings", config=self.config)
        self.file = self.downloads / "film.mp4"
        self.file.write_bytes(b"A" * 123456)

    def call(self, op, **kw):
        worker = Storage(self.root, self.mac)
        try:
            return worker.dispatch(dict(op=op, **kw))
        finally:
            worker.close()

    def bind(self):
        return self.call("confirm", plan=self.call("prepare", action="bind", path=str(self.archive)))

    def key(self):
        return next(r["id"] for r in self.call("scan")["scan"]["rows"] if r["name"] == self.file.name)

    def copy(self):
        self.bind()
        key = self.key()
        plan = self.call("prepare", action="copy", ids=[key, key])
        self.assertEqual(len(plan["items"]), 1)
        return self.call("confirm", plan=plan)["index"][0]

    def test_metadata_protection_and_client_suggestions(self):
        self.assertEqual(files.age_days(10, 86410, 172810), 1)
        self.assertEqual(files.age_days(86410, 10, 172810), 1)
        self.assertIsNone(files.age_days(10, 20, 15))
        self.assertIsNone(files.age_days(None, 1, 100))
        self.assertEqual(settings({}, self.home, [])["days"], 90)
        self.assertEqual(settings({}, self.home, [])["mib"], 20)
        (self.downloads / "ignore.mp4").symlink_to(self.file)
        for name in ["x.sqlite", "p.mp4.crdownload", "a.docx", "x.unknown", "a.zip", "draft.py"]:
            (self.downloads / name).write_bytes(b"b")
        for name in ["a.app", "Library", ".private"]:
            (self.downloads / name).mkdir()
            (self.downloads / name / "bad.mp4").touch()
        wechat = self.home / "Library/Containers/com.tencent.xinWeChat/Data/Documents/msg/video"
        wechat.mkdir(parents=True)
        (wechat / "private.mp4").write_bytes(b"attachment")
        self.call("settings", config=dict(self.config, apps=True, overrides=[
            dict(field="extension", value="zip", mib=1)]))
        with patch("storage_files.digest", side_effect=AssertionError("read contents")):
            data = self.call("scan")
        rows = {r["name"]: r["status"] for r in data["scan"]["rows"]}
        self.assertEqual(rows, {"film.mp4": "copy", "a.docx": "protected", "x.unknown": "review",
                                "draft.py": "protected", "private.mp4": "app"})
        self.assertFalse(list(self.archive.iterdir()))
        self.assertFalse(data["index"])
        self.assertNotIn("private.mp4", json.dumps(self.call("summary")))
        self.call("mark", field="keep", path=str(self.downloads))
        self.assertFalse(any(i["status"] == "copy" for i in self.call("scan")["scan"]["rows"]))
        self.assertEqual(self.call("view")["drive"]["status"], "尚未绑定外盘")

    def test_offline_duplicate_queue_reconnection_and_renamed_target(self):
        self.bind()
        key = self.key()
        self.archive.rename(self.base / "offline")
        self.mac.online = False
        for _ in range(2):
            data = self.call("confirm", plan=self.call("prepare", action="copy", ids=[key]))
            self.assertEqual(data["pending"], 1)
            self.assertFalse(self.archive.exists())
        self.assertEqual(self.call("resume")["pending"], 1)
        (self.base / "offline").rename(self.archive)
        self.mac.online = True
        self.mac.uuid = "other"
        self.assertEqual(self.call("resume")["pending"], 1)
        self.assertFalse(list(self.archive.rglob("*.mp4")))
        self.mac.uuid = "volume-one"
        tag = self.archive / files.MARKER
        old = tag.read_bytes()
        tag.write_bytes(b"invalid")
        self.assertFalse(self.call("view")["drive"]["online"])
        tag.write_bytes(old)
        target = self.archive / self.call("view")["index"][0]["relative"]
        target.parent.mkdir(parents=True)
        target.write_bytes(b"existing")
        result = self.call("resume")
        self.assertEqual(result["index"][0]["status"], VERIFIED)
        self.assertEqual(result["pending"], 0)
        self.call("resume")
        self.assertTrue(result["index"][0]["canTrash"])
        self.assertEqual(target.read_bytes(), b"existing")
        self.assertEqual(len(list(self.archive.rglob("*.mp4"))), 2)
        self.assertTrue(self.file.exists())

    def test_disconnect_during_copy_cancel_and_resume(self):
        self.bind()
        self.file.write_bytes(b"b" * (2 * files.MIB))
        key = self.key()
        plan = self.call("prepare", action="copy", ids=[key])
        original = files.digest

        def unplug(*args):
            result = original(*args)
            self.mac.online = False
            raise OSError("unplugged")

        with patch("storage_files.digest", side_effect=unplug):
            data = self.call("confirm", plan=plan)
        self.assertEqual(data["pending"], 1)
        self.assertFalse(data["index"][0]["canTrash"])
        self.assertTrue(self.file.exists())
        self.mac.online = True
        self.call("resume")
        self.call("resume")
        self.assertEqual(len(list(self.archive.rglob("*.mp4"))), 1)
        self.assertTrue(self.call("view")["index"][0]["verifiedAt"])
        self.assertFalse(list(self.archive.rglob("*.writing")))

    def test_restore_collision_readonly_no_space_and_trip(self):
        row = self.copy()
        remote = self.archive / row["relative"]
        self.file.write_bytes(b"keep")
        self.call("mark", field="keep", path=str(self.downloads))
        self.assertEqual(self.call("summary")["trip"]["count"], 1)
        self.mac.readonly = True
        self.mac.local_free = 10
        with self.assertRaisesRegex(Stop, "还差"):
            self.call("prepare", action="restore", ids=[row["id"]])
        self.mac.local_free = files.GIB
        plan = self.call("prepare", action="restore", ids=[row["id"]])
        restored = self.call("confirm", plan=plan)["index"][0]
        self.assertEqual(self.file.read_bytes(), b"keep")
        self.assertEqual(Path(restored["restored"]).read_bytes(), remote.read_bytes())
        self.mac.online = False
        self.assertEqual(self.call("view")["index"][0]["local"], "本机可用")
        self.assertEqual(self.call("summary")["trip"]["count"], 0)

    def test_no_space_source_changed_and_symlink_escape(self):
        self.bind()
        key = self.key()
        self.mac.free = files.GIB
        with self.assertRaisesRegex(Stop, "还差"):
            self.call("prepare", action="copy", ids=[key])
        self.mac.free = 8 * files.GIB
        plan = self.call("prepare", action="copy", ids=[key])
        self.file.write_bytes(b"changed")
        self.assertEqual(self.call("confirm", plan=plan)["index"][0]["status"], REVIEW)
        (self.archive / "下载").symlink_to(self.home / "Trash")
        plan = self.call("prepare", action="copy", ids=[self.key()])
        self.call("confirm", plan=plan)
        self.assertFalse(list((self.home / "Trash").iterdir()))
        self.assertTrue(self.file.exists())

    def test_cancel_batch_retains_completed_and_originals(self):
        self.bind()
        for name in ["b.mp4", "c.mp4"]:
            (self.downloads / name).write_bytes(b"b")
        keys = [r["id"] for r in self.call("scan")["scan"]["rows"]]
        plan = self.call("prepare", action="copy", ids=keys)
        original = files.digest
        calls = 0

        def cancel(*args):
            nonlocal calls
            calls += 1
            if calls == 3:
                raise files.Cancelled("已取消")
            return original(*args)

        with patch("storage_files.digest", side_effect=cancel):
            data = self.call("confirm", plan=plan)
        self.assertEqual(data["pending"], 0)
        self.assertEqual(data["history"][-1]["done"], 1)
        self.assertEqual(data["history"][-1]["status"], "已取消")
        self.assertEqual(len(list(self.downloads.iterdir())), 3)
        self.assertEqual(len(list(self.archive.rglob("*.mp4"))), 1)

    def test_keep_invalidates_trash_and_bad_archive_never_removes_source(self):
        row = self.copy()
        plan = self.call("prepare", action="trash", ids=[row["id"]])
        self.call("mark", field="keep", path=str(self.downloads))
        with self.assertRaisesRegex(Stop, "变化"):
            self.call("confirm", plan=plan)
        self.call("mark", field="keep", path=str(self.downloads), remove=True)
        plan = self.call("prepare", action="trash", ids=[row["id"]])
        (self.archive / row["relative"]).write_bytes(b"x" * row["size"])
        self.assertEqual(self.call("confirm", plan=plan)["index"][0]["status"], REVIEW)
        self.assertTrue(self.file.exists())

    def test_inaccessible_root_default_and_overridden_rules(self):
        missing = self.home / "unavailable"
        scopes = self.config["roots"] + [dict(kind="work", path=str(missing))]
        self.call("settings", config=dict(roots=scopes))
        result = self.call("scan")
        self.assertEqual(result["scan"]["unavailable"], [str(missing)])
        self.assertFalse(result["scan"]["rows"])
        self.call("settings", config=dict(roots=scopes, overrides=[
            dict(field="source", value="downloads", days=30),
            dict(field="folder", value=str(self.downloads), days=0, mib=0),
            dict(field="extension", value="mp4", days=60),
        ]))
        self.assertEqual(self.call("scan")["scan"]["rows"][0]["status"], "copy")
        self.assertFalse(missing.exists())

    def test_reconnect_rechecks_without_auto_authority(self):
        self.call("settings", config=dict(self.config, reconnect=True))
        self.bind()
        key = self.key()
        self.mac.online = False
        self.call("confirm", plan=self.call("prepare", action="copy", ids=[key]))
        self.mac.online = True
        self.call("tick")
        self.assertEqual(self.call("view")["pending"], 1)
        self.assertFalse(list(self.archive.rglob("*.mp4")))
        self.mac.connection = "plug3"
        self.file.write_bytes(b"changed")
        self.call("tick")
        self.assertEqual(self.call("view")["index"][0]["status"], REVIEW)
        self.assertFalse(list(self.archive.rglob("*.mp4")))

    def test_auto_only_resumes_confirmed_queue_and_checks_connection(self):
        self.call("settings", config=dict(self.config, reconnect=True, auto=True))
        self.bind()
        key = self.key()
        self.mac.online = False
        self.call("confirm", plan=self.call("prepare", action="copy", ids=[key]))
        (self.downloads / "not-approved.zip").write_bytes(b"not approved")
        self.call("scan")
        self.mac.online = True
        self.call("tick")
        self.call("tick")
        self.assertEqual(self.call("view")["pending"], 0)
        self.assertFalse(list(self.archive.rglob("*.zip")))
        self.assertEqual(len(list(self.archive.rglob("*.mp4"))), 1)
        self.assertTrue(self.file.exists())

    def test_source_mutation_after_trash_preview_and_trip_scope(self):
        row = self.copy()
        self.call("mark", field="trip", path=str(self.downloads))
        plan = self.call("prepare", action="trash", ids=[row["id"]])
        self.file.write_bytes(b"replacement")
        self.assertEqual(self.call("confirm", plan=plan)["index"][0]["status"], REVIEW)
        self.assertEqual(self.file.read_bytes(), b"replacement")
        self.assertEqual(self.call("summary")["trip"]["count"], 1)
        self.assertFalse(list((self.home / "Trash").iterdir()))

    def test_separate_trash_confirm_then_restore(self):
        row = self.copy()
        self.assertTrue(self.file.exists())
        plan = self.call("prepare", action="trash", ids=[row["id"]])
        self.mac.connection = "plug2"
        with self.assertRaisesRegex(Stop, "连接已变化"):
            self.call("confirm", plan=plan)
        self.mac.readonly = True
        with self.assertRaises(Stop):
            self.call("confirm", plan=plan)
        self.mac.readonly = False
        plan = self.call("prepare", action="trash", ids=[row["id"]])
        self.call("confirm", plan=plan)
        self.assertFalse(self.file.exists())
        self.assertTrue((self.home / "Trash" / self.file.name).exists())
        self.assertTrue((self.archive / row["relative"]).exists())
        self.call("confirm", plan=self.call("prepare", action="restore", ids=[row["id"]]))
        self.assertEqual(self.file.read_bytes(), (self.archive / row["relative"]).read_bytes())


if __name__ == "__main__":
    unittest.main()
