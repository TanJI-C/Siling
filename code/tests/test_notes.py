from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from backend.evolution.models import PaperRecord
from backend.evolution.store import SQLiteStore
from backend.notes import NoteError, NotesService
from backend.notes.service import _hash


ROOT = Path(__file__).resolve().parents[2]
HELPER = ROOT / "skills" / "research-notes" / "scripts" / "notes.py"


class NotesTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()
        self.db = self.root / "library.db"
        self.store = SQLiteStore(self.db)
        self.service = NotesService(self.store, self.root / "notes")

    def tearDown(self):
        self.store.close()
        self.temp.cleanup()

    def create(self, **fields):
        return self.service.create({"title": "基数估计与连接顺序", "body": "条件与反例仍待核验。", **fields})["note"]

    def assertCode(self, code, function, *args, **kwargs):
        with self.assertRaises(NoteError) as context:
            function(*args, **kwargs)
        self.assertEqual(context.exception.code, code)

    def test_readable_capture_persists_and_rebuilds_without_models(self):
        literal = "用户原话：`echo x` 与 $(touch sentinel)，只是文本。"
        result = self.service.create({"body": literal, "type": "knowledge", "topics": ["查询优化"]})
        note_id = result["note"]["note_id"]
        self.assertTrue(result["saved"])
        path = Path(result["path"])
        self.assertIn(literal, path.read_text())
        self.assertIn("查询优化", Path(result["index_path"]).read_text())
        with SQLiteStore(self.db) as reopened:
            service = NotesService(reopened, self.root / "notes")
            self.assertEqual(service.get(note_id)["body"], literal)
            path.unlink()
            self.assertFalse(service.doctor()["ok"])
            service.rebuild()
            self.assertTrue(path.is_file())
            self.assertTrue(service.doctor()["ok"])
            (service.views / "index.md").unlink()
            (service.views / "history" / note_id / "r1.md").unlink()
            self.assertEqual(len(service.doctor()["issues"]), 2)
            service.rebuild()
            self.assertTrue(service.doctor()["ok"])

    def test_stale_revision_does_not_overwrite_a_newer_edit(self):
        note = self.create()
        self.service.change(note["note_id"], 1, fields={"summary": "新的判断"})
        self.assertCode("revision_conflict", self.service.change, note["note_id"], 1, fields={"body": "旧窗口正文"})
        latest = self.service.get(note["note_id"])
        self.assertEqual(latest["summary"], "新的判断")
        self.assertEqual(latest["body"], note["body"])
        self.assertEqual(len(self.service.history(note["note_id"])), 2)

    def test_concurrent_editors_have_one_winner_and_complete_history(self):
        note = self.create()

        def edit(text):
            with SQLiteStore(self.db) as store:
                service = NotesService(store, self.root / "notes")
                try:
                    return service.change(note["note_id"], 1, append=text)["saved"]
                except NoteError as exc:
                    return exc.code

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(edit, ("补充 A", "补充 B")))
        self.assertCountEqual(outcomes, [True, "revision_conflict"])
        self.assertEqual(self.service.get(note["note_id"])["revision"], 2)
        self.assertTrue(self.service.doctor()["ok"])

    def test_request_retry_does_not_duplicate_capture_or_append(self):
        fields = {"title": "实验设想", "body": "先定义假设。", "type": "idea"}
        first = self.service.create(fields, request_id="capture-unique")
        again = self.service.create(fields, request_id="capture-unique")
        note_id = first["note"]["note_id"]
        self.assertEqual(again["note"]["note_id"], note_id)
        self.assertTrue(again["replayed"])
        self.service.change(note_id, 1, append="最小实验。", request_id="append-unique")
        again = self.service.change(note_id, 1, append="最小实验。", request_id="append-unique")
        self.assertTrue(again["replayed"])
        self.assertEqual(self.service.get(note_id)["body"].count("最小实验。"), 1)
        self.assertEqual(len(self.service.history(note_id)), 2)
        self.assertCode("request_conflict", self.service.change, note_id, 1, append="其他实验。", request_id="append-unique")

    def test_source_identity_prevents_repeat_import(self):
        fields = {"body": "已有 Markdown 的内容"}
        first = self.service.create(fields, source_key="file:/a.md")
        self.assertCode("duplicate_source", self.service.create, fields, source_key="file:/a.md")
        self.assertEqual(self.service.find_source("file:/a.md")["note_id"], first["note"]["note_id"])
        self.assertEqual(self.service.overview()["total"], 1)

    def test_trash_and_restore_do_not_destroy_history_or_related_notes(self):
        source = self.create()
        derived = self.create(title="提炼的知识", relations=[{"kind": "derived_from", "note_id": source["note_id"]}])
        self.service.change(source["note_id"], 1, delete=True)
        self.assertEqual(self.service.search()["total"], 1)
        self.assertEqual(self.service.search(deleted="trash")["total"], 1)
        self.assertEqual(self.service.backlinks(source["note_id"])[0]["note_id"], derived["note_id"])
        self.assertTrue(self.service.get(derived["note_id"])["body"])
        self.service.change(source["note_id"], 2, undelete=True)
        self.assertIsNone(self.service.get(source["note_id"])["deleted_at"])
        self.assertEqual(len(self.service.history(source["note_id"])), 3)

    def test_restoring_historical_content_creates_new_revision(self):
        note = self.create()
        self.service.change(note["note_id"], 1, fields={"body": "后来修改的内容"})
        result = self.service.change(note["note_id"], 2, restore_revision=1)
        self.assertEqual(result["note"]["body"], note["body"])
        self.assertEqual(result["note"]["revision"], 3)
        self.assertEqual(self.service.get(note["note_id"], 2)["body"], "后来修改的内容")
        historical = self.service.show(note["note_id"], 2)
        self.assertIn("后来修改的内容", Path(historical["path"]).read_text())
        self.assertIn(note["body"], Path(result["path"]).read_text())

    def test_search_chinese_terms_filters_and_pagination(self):
        self.create(type="knowledge", topics=["查询优化"], projects=["项目 A"], tags=["反例"], body="基数估计可能改变连接顺序。")
        self.create(title="其他讨论", body="没有涉及计划。")
        self.create(title="旧知识", type="knowledge", state="archived", body="基数估计与连接顺序。")
        found = self.service.search("基数估计 连接", type="knowledge", topic="查询优化", project="项目 A", tag="反例")
        self.assertEqual(found["total"], 1)
        self.assertIn("基数估计", found["items"][0]["snippet"])
        self.assertEqual(self.service.search("基数估计")["total"], 2)
        self.assertEqual(len(self.service.search(limit=1, offset=1)["items"]), 1)

    def test_bad_fields_fail_before_commit(self):
        for fields in ({"body": ""}, {"body": "a", "favorite": "yes"}, {"body": "a", "revision": 9},
                       {"body": "a", "idea_stage": "experiment"}, {"body": "a", "topics": "查询优化"}):
            with self.subTest(fields=fields):
                with self.assertRaises(NoteError):
                    self.service.create(fields)
        self.assertEqual(self.service.overview()["total"], 0)
        self.assertCode("invalid_id", self.service.get, "../../escape")

    def test_paper_identity_pages_and_quotations_are_validated(self):
        pdf = self.root / "original paper.pdf"
        pdf.write_bytes(b"PDF fixture")
        self.store.add_paper(PaperRecord(paper_id="paper-1", title="Paper", path=str(pdf)))
        self.store.connection.execute(
            "INSERT INTO document_chunks (chunk_id,paper_id,content,page_start,page_end,ordinal) VALUES (?,?,?,?,?,?)",
            ("chunk-1", "paper-1", "Actual source result.", 3, 4, 0),
        )
        self.store.connection.commit()
        source = {"kind": "paper", "paper_id": "paper-1", "chunk_id": "chunk-1", "page_start": 3, "quote": "Actual source result."}
        note = self.create(sources=[source], paper_ids=["paper-1"])
        self.assertEqual(note["sources"][0]["page_start"], 3)
        self.assertFalse(self.service.source_issues(note))
        self.assertIn(str(pdf), (self.service.views / f"{note['note_id']}.md").read_text())
        for changed in ({"page_start": 9}, {"chunk_id": "invented"}, {"quote": "Invented result."}, {"paper_id": "unknown"}):
            with self.subTest(changed=changed):
                with self.assertRaises(NoteError):
                    self.create(sources=[{**source, **changed}])
        self.assertEqual(self.service.overview()["total"], 1)

    def test_reference_loss_does_not_block_unrelated_note_edits(self):
        path = self.root / "source.md"
        path.write_text("原文")
        note = self.create(sources=[{"kind": "file", "path": str(path)}])
        path.unlink()
        self.service.change(note["note_id"], 1, fields={"summary": "原材料缺失，笔记保留。"})
        report = self.service.doctor()
        self.assertFalse(report["ok"])
        self.assertIn("Source file unavailable", report["issues"][0]["message"])
        self.assertEqual(self.service.get(note["note_id"])["revision"], 2)

    def test_projection_failure_keeps_durable_note_and_retry_is_safe(self):
        fields = {"body": "必须保留的内容"}
        with patch.object(self.service, "rebuild", side_effect=OSError("disk unavailable")):
            result = self.service.create(fields, request_id="capture-on-disk-failure")
        self.assertTrue(result["saved"])
        self.assertIsNone(result["path"])
        self.assertIn("disk unavailable", result["view_error"])
        again = self.service.create(fields, request_id="capture-on-disk-failure")
        self.assertTrue(again["replayed"])
        self.assertTrue(Path(again["path"]).is_file())
        self.assertEqual(self.service.overview()["total"], 1)

    def test_export_restore_roundtrip_includes_history_trash_and_dedup(self):
        a = self.service.create({"body": "原始讨论"}, source_key="file:/original.md", request_id="first")["note"]
        b = self.create(title="知识点", sources=[{"kind": "note", "note_id": a["note_id"], "revision": 1}])
        self.service.change(a["note_id"], 1, append="后来补充")
        self.service.change(b["note_id"], 1, delete=True)
        exported = self.service.export_bundle(self.root / "export")
        with SQLiteStore(self.root / "restore" / "library.db") as store:
            restored = NotesService(store, self.root / "restored-notes")
            preview = restored.import_bundle(Path(exported["bundle_path"]))
            self.assertEqual(preview["new_count"], 2)
            self.assertEqual(restored.overview()["total"], 0)
            restored.import_bundle(Path(exported["bundle_path"]), apply=True)
            self.assertEqual(restored.get(a["note_id"]), self.service.get(a["note_id"]))
            self.assertEqual(restored.get(a["note_id"], 1), a)
            self.assertEqual(restored.overview()["trash"], 1)
            self.assertEqual(restored.import_bundle(Path(exported["bundle_path"]), apply=True)["skipped_count"], 2)
            replay = restored.create({"body": "原始讨论"}, source_key="file:/original.md", request_id="first")
            self.assertTrue(replay["replayed"])
            self.assertEqual(replay["current_revision"], 2)
            self.assertIn(b["note_id"], Path(exported["index_path"]).read_text())

    def test_import_conflict_is_atomic_and_preserves_all_current_data(self):
        a = self.create()
        b = self.create(title="另一篇")
        exported = self.service.export_bundle(self.root / "export")
        self.service.change(a["note_id"], 1, append="新修改")
        before = self.service.get(a["note_id"])
        preview = self.service.import_bundle(Path(exported["bundle_path"]))
        self.assertEqual(preview["conflicts"], [a["note_id"]])
        self.assertCode("import_conflict", self.service.import_bundle, Path(exported["bundle_path"]), apply=True)
        self.assertEqual(self.service.get(a["note_id"]), before)
        self.assertEqual(self.service.get(b["note_id"]), b)

    def test_corrupt_or_unsafe_backups_are_rejected_before_writes(self):
        self.create()
        export = self.service.export_bundle(self.root / "export")
        path = Path(export["bundle_path"])
        original = json.loads(path.read_text())
        for mutation in ("checksum", "path", "time", "history"):
            with self.subTest(mutation=mutation):
                bundle = json.loads(json.dumps(original))
                if mutation == "checksum":
                    bundle["sha256"] = "bad"
                elif mutation == "path":
                    bundle["data"]["notes"][0]["note_id"] = "../../escape"
                elif mutation == "time":
                    bundle["data"]["notes"][0]["updated_at"] = "not-a-time"
                else:
                    bundle["data"]["histories"] = []
                if mutation != "checksum":
                    bundle["sha256"] = _hash(bundle["data"])
                path.write_text(json.dumps(bundle))
                self.assertCode("invalid_bundle", self.service.import_bundle, path, apply=True)
        self.assertEqual(self.service.overview()["total"], 1)

    def test_export_never_overwrites_an_existing_directory(self):
        directory = self.root / "existing"
        directory.mkdir()
        sentinel = directory / "important.md"
        sentinel.write_text("user content")
        with self.assertRaises(FileExistsError):
            self.service.export_bundle(directory)
        self.assertEqual(sentinel.read_text(), "user content")

    def test_paper_and_memory_state_are_unchanged_by_notes(self):
        self.store.add_paper(PaperRecord(paper_id="p", title="Original title"))
        before = self.store.get_paper("p").to_dict()
        self.create(paper_ids=["p"])
        self.assertEqual(self.store.get_paper("p").to_dict(), before)
        self.assertFalse(list(self.store.list_memory_items()))
        self.assertFalse(self.store.connection.execute("SELECT 1 FROM feedback_events").fetchone())

    def test_pinned_source_links_resolve_to_original_revision_and_backlinks(self):
        source = self.create(body="原始观点")
        derived = self.create(title="派生笔记", sources=[{"kind": "note", "note_id": source["note_id"], "revision": 1}],
                              relations=[{"kind": "derived_from", "note_id": source["note_id"], "revision": 1}])
        self.service.change(source["note_id"], 1, fields={"title": "改名后的来源", "body": "修改后的观点"})
        current = self.service.views / f"{source['note_id']}.md"
        self.assertIn("派生笔记", current.read_text())
        snapshot = self.service.views / "history" / source["note_id"] / "r1.md"
        self.assertIn("原始观点", snapshot.read_text())
        self.assertNotIn("修改后的观点", snapshot.read_text())
        self.assertIn(str(snapshot), (self.service.views / f"{derived['note_id']}.md").read_text())
        self.assertTrue(self.service.doctor()["ok"])

    def test_expired_paper_cleanup_preserves_independent_notes(self):
        from backend.documents import DocumentService
        from backend.documents.parser import DefaultPDFParser

        self.store.add_paper(PaperRecord(paper_id="arxiv:test", title="Expired paper", source="arxiv"))
        self.store.connection.execute(
            "INSERT INTO paper_artifacts (paper_id,status,retain_until,updated_at) VALUES (?,?,?,?)",
            ("arxiv:test", "processed", "2026-01-01T00:00:00+00:00", "2026-01-01T00:00:00+00:00"),
        )
        self.store.connection.commit()
        note = self.create(paper_ids=["arxiv:test"], sources=[{"kind": "paper", "paper_id": "arxiv:test"}])
        processor = DocumentService(self.store, self.root, parser=DefaultPDFParser())
        result = processor.cleanup_expired("2026-11-01T00:00:00+00:00")
        self.assertEqual(result["removed"], 1)
        self.assertEqual(self.service.get(note["note_id"]), note)
        self.assertTrue(self.service.history(note["note_id"]))
        self.assertTrue(self.service.show(note["note_id"])["source_issues"])


class NotesCLITests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()
        self.db = self.root / "custom.db"

    def tearDown(self):
        self.temp.cleanup()

    def run_cli(self, *args, input=None, ok=True):
        result = subprocess.run([sys.executable, str(HELPER), "--db", str(self.db), *args],
                                cwd="/", input=input, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0 if ok else 2, result.stdout + result.stderr)
        value = json.loads(result.stdout)
        self.assertEqual(value["ok"], ok)
        return value["data"] if ok else value["error"]

    def test_content_reads_batch_and_pin_revisions_without_rebuilding_views(self):
        ids = [self.run_cli("create", "--file", "-", input=json.dumps(
            {"title": title, "body": title + "正文", "type": "paper"}
        ))["note"]["note_id"] for title in ("甲", "乙")]
        self.run_cli("append", ids[0], "--revision", "1", "--file", "-", input="更新")
        path = Path(self.run_cli("show", ids[0])["path"])
        path.unlink()
        items = self.run_cli("read", *ids, "--max-chars", "1")["items"]
        self.assertEqual([(n["note_id"], n["body"], n["truncated"]) for n in items],
                         [(ids[0], "甲", True), (ids[1], "乙", True)])
        old = self.run_cli("read", ids[0], "--revision", "1")["items"][0]
        self.assertEqual((old["body"], old["revision"], old["truncated"]), ("甲正文", 1, False))
        self.assertFalse(path.exists())

    def test_chat_capture_find_append_undo_export_and_custom_db_isolation(self):
        result = self.run_cli("create", "--file", "-", "--request-id", "capture",
                              input=json.dumps({"title": "聊天里的知识点", "body": "原始解释", "type": "knowledge"}))
        self.assertTrue(result["saved"])
        self.assertTrue(Path(result["path"]).is_relative_to(self.root))
        note_id = result["note"]["note_id"]
        self.assertEqual(self.run_cli("search", "--query", "知识点")["total"], 1)
        self.run_cli("append", note_id, "--revision", "1", "--file", "-", input="## 补充\n一个反例。")
        self.run_cli("restore", note_id, "--revision", "2", "--from-revision", "1")
        self.assertEqual(self.run_cli("show", note_id)["note"]["body"], "原始解释")
        self.assertEqual(len(self.run_cli("history", note_id)["items"]), 3)
        exported = self.run_cli("export")
        self.assertTrue(Path(exported["bundle_path"]).is_file())
        self.assertTrue(self.run_cli("doctor")["ok"])

    def test_invalid_json_returns_error_and_no_success_receipt(self):
        error = self.run_cli("create", "--file", "-", input="broken json", ok=False)
        self.assertTrue(error["message"])
        self.assertEqual(self.run_cli("overview")["total"], 0)

    def test_markdown_import_preview_dedup_and_changed_source_review(self):
        source = self.root / "已有 笔记.md"
        source.write_text("# 一个知识点\n\n现有内容。")
        self.assertFalse(self.run_cli("import-markdown", "--file", str(source))["applied"])
        self.assertEqual(self.run_cli("overview")["total"], 0)
        first = self.run_cli("import-markdown", "--file", str(source), "--apply")
        self.assertTrue(first["applied"])
        self.assertEqual(self.run_cli("import-markdown", "--file", str(source), "--apply")["status"], "already_imported")
        source.write_text("新的原始内容")
        changed = self.run_cli("import-markdown", "--file", str(source), "--apply")
        self.assertEqual(changed["status"], "source_changed_review_required")
        self.assertEqual(self.run_cli("overview")["total"], 1)
        self.assertIn("现有内容", self.run_cli("show", first["note"]["note_id"])["note"]["body"])

    def test_markdown_import_extracts_unified_frontmatter_metadata(self):
        source = self.root / "ContactHarness.md"
        source.write_text(
            "---\n"
            "type: paper\n"
            "title: \"Contact Harness: Enabling VLM Agents\"\n"
            "paper_id: \"arxiv:2611.29377\"\n"
            "topics:\n"
            "  - \"具身智能体与机器人操作\"\n"
            "tags: [embodied_ai, contact_control]\n"
            "retrieval_summary: >-\n"
            "  用文本 Skill 与笛卡尔阻抗控制支撑冻结 VLM 完成接触密集操作。\n"
            "  核心边界在于消融口径与观测预算差异。\n"
            "---\n\n"
            "## 1. First Impression\n\n**Problem**\n接触操作。\n",
            encoding="utf-8",
        )
        preview = self.run_cli("import-markdown", "--file", str(source))
        self.assertFalse(preview["applied"])
        fields = preview["fields"]
        self.assertEqual(fields["title"], "Contact Harness: Enabling VLM Agents")
        self.assertEqual(fields["type"], "paper")
        self.assertEqual(fields["topics"], ["具身智能体与机器人操作"])
        self.assertEqual(fields["tags"], ["embodied_ai", "contact_control"])
        self.assertIn("笛卡尔阻抗控制", fields["summary"])
        self.assertEqual(fields["paper_ids"], [])
        applied = self.run_cli("import-markdown", "--file", str(source), "--topic", "额外主题", "--apply")
        self.assertTrue(applied["applied"])
        note = applied["note"]
        self.assertEqual(note["type"], "paper")
        self.assertEqual(note["topics"], ["额外主题", "具身智能体与机器人操作"])
        self.assertEqual(note["tags"], ["embodied_ai", "contact_control"])
        self.assertIn("笛卡尔阻抗控制", note["summary"])
        self.assertTrue(note["body"].startswith("---\n"))


if __name__ == "__main__":
    unittest.main()
