from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path

from backend.evolution.models import PaperAnnotation, PaperInsight, PaperRecord, StructuredPreference
from backend.evolution.store import SQLiteStore


class StorePersistenceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tempdir = tempfile.TemporaryDirectory()
        self.store = SQLiteStore(Path(self.tempdir.name) / "library.db")

    def tearDown(self) -> None:
        self.store.close()
        self.tempdir.cleanup()

    def add_paper(self, paper_id: str, published_at: str) -> None:
        self.store.add_paper(
            PaperRecord(
                paper_id=paper_id,
                title=f"Paper {paper_id}",
                abstract=f"Abstract for {paper_id}",
                tags=("database", "retrieval") if paper_id != "p3" else ("vision",),
                published_at=published_at,
            )
        )

    def test_daily_reports_are_date_unique_and_not_deletable(self) -> None:
        self.add_paper("p1", "2026-08-01T01:00:00+00:00")
        self.add_paper("p2", "2026-08-02T01:00:00+00:00")

        first = self.store.save_daily_report(
            "2026-08-02",
            {"sections": ["summary"]},
            paper_ids=["p1", "p1", "p2"],
            status="completed",
            summary="Daily summary",
            generated_at="2026-08-02T05:00:00+00:00",
            errors=[{"stage": "source", "error": "retry"}],
            metadata={"lookback_days": 3},
        )
        second = self.store.save_daily_report(
            "2026-08-02",
            {"sections": ["updated"]},
            paper_ids=["p2"],
            status="partial",
            summary="Updated summary",
            error="analysis unavailable",
            metadata={"lookback_days": 10},
        )

        self.assertEqual(first["report_date"], "2026-08-02")
        self.assertEqual(first["paper_ids"], ["p1", "p2"])
        self.assertEqual(second["status"], "partial")
        self.assertEqual(second["summary"], "Updated summary")
        self.assertEqual(second["error"], "analysis unavailable")
        self.assertEqual(second["metadata"]["lookback_days"], 10)
        self.assertEqual(second["report_id"], first["report_id"])

        self.store.save_daily_report("2026-08-01", "Older report", paper_ids=["p1"])
        page = self.store.list_daily_reports(page=1, page_size=1)
        self.assertEqual(page["total"], 2)
        self.assertEqual(page["items"][0]["report_date"], "2026-08-02")
        self.assertEqual(
            self.store.aggregate_daily_reports()[0]["paper_count"],
            1,
        )

        with self.assertRaises(sqlite3.IntegrityError):
            self.store.connection.execute(
                "DELETE FROM daily_reports WHERE report_date = ?", ("2026-08-02",)
            )

    def test_legacy_daily_report_table_is_migrated_before_writing(self) -> None:
        path = Path(self.tempdir.name) / "legacy.db"
        self.store.close()
        connection = sqlite3.connect(path)
        connection.execute(
            "CREATE TABLE daily_reports (date TEXT PRIMARY KEY, report TEXT)"
        )
        connection.execute(
            "INSERT INTO daily_reports (date, report) VALUES (?, ?)",
            ("2026-08-01", "legacy report"),
        )
        connection.commit()
        connection.close()

        self.store = SQLiteStore(path)
        legacy = self.store.get_daily_report("2026-08-01")
        self.assertIsNotNone(legacy)
        self.assertTrue(legacy["report_id"])
        self.assertEqual(legacy["report"], "legacy report")

        current = self.store.save_daily_report("2026-08-03", {"overview": "new report"})
        self.assertEqual(current["report_date"], "2026-08-03")
        self.assertEqual(current["report"], {"overview": "new report"})

    def test_insights_keep_metadata_and_support_label_filters_and_pagination(self) -> None:
        self.add_paper("p1", "2026-08-01")
        self.add_paper("p2", "2026-08-02")
        self.add_paper("p3", "2026-08-03")
        self.store.upsert_paper_insights(
            "p1",
            keywords=["vector search", "retrieval"],
            domains=["databases"],
            methods=["contrastive learning"],
            key_findings=["improves recall"],
            insights=[{"idea": "reuse the index"}],
            source="llm",
            model="test-model",
            source_metadata={"chunk_ids": ["c1"]},
            model_metadata={"prompt_version": "v1"},
            metadata={"confidence": 0.9},
        )
        self.store.upsert_paper_insights(
            "p2",
            keywords=["retrieval"],
            domains=["databases"],
            methods=["ablation"],
        )
        self.store.upsert_paper_insight(
            PaperInsight(
                paper_id="p3",
                keywords=("segmentation",),
                domains=("vision",),
                methods=("contrastive learning",),
            )
        )

        saved = self.store.get_paper_insights("p1")
        self.assertIsNotNone(saved)
        self.assertEqual(saved["insights"], [{"idea": "reuse the index"}])
        self.assertEqual(saved["source_metadata"]["chunk_ids"], ["c1"])
        self.assertEqual(saved["model_metadata"]["prompt_version"], "v1")
        self.assertEqual(saved["metadata"]["confidence"], 0.9)

        matches = self.store.list_paper_insights(
            keywords=["retrieval"],
            domains=["database"],
            methods=["contrastive"],
        )
        self.assertEqual([item["paper_id"] for item in matches], ["p1"])
        self.assertEqual(
            {item["paper_id"] for item in self.store.list_paper_insights(tags=["retrieval"])},
            {"p1", "p2"},
        )
        page = self.store.paginate_paper_insights(page=2, page_size=1)
        self.assertEqual(page["total"], 3)
        self.assertEqual(len(page["items"]), 1)
        self.assertTrue(self.store.search_paper_insights("reuse index"))

    def test_annotations_are_location_aware_and_available_as_analysis_context(self) -> None:
        self.add_paper("p1", "2026-08-01")
        annotation = self.store.save_annotation(
            "p1",
            "highlight",
            "Follow up on this result",
            page=4,
            chunk_id="chunk-4",
            selected_text="The selected result",
            label="idea",
            metadata={"author": "user"},
        )
        marker = self.store.save_paper_annotation(
            PaperAnnotation(
                paper_id="p1",
                annotation_type="marker",
                content="important",
                page_start=7,
                page_end=8,
            )
        )

        self.assertEqual(annotation["type"], "highlight")
        self.assertEqual(annotation["page"], 4)
        self.assertEqual(annotation["selected_text"], "The selected result")
        self.assertEqual(marker["annotation_type"], "marker")
        self.assertEqual(
            self.store.list_annotations("p1", page=4, chunk_id="chunk-4")[0]["annotation_id"],
            annotation["annotation_id"],
        )
        self.assertEqual(len(self.store.get_annotation_context("p1")), 2)

        deleted = self.store.delete_annotation(annotation["annotation_id"])
        self.assertIsNotNone(deleted)
        self.assertEqual(len(self.store.list_annotations("p1")), 1)
        self.assertEqual(len(self.store.list_annotations("p1", include_deleted=True)), 2)

    def test_preferences_are_structured_and_separate_from_memory(self) -> None:
        first = self.store.save_preference(
            "daily_report",
            "topics",
            {"include": ["retrieval"]},
            key="include_topics",
            metadata={"source": "user"},
        )
        updated = self.store.save_preference(
            StructuredPreference(
                scope="daily_report",
                category="topics",
                key="include_topics",
                value={"include": ["retrieval", "databases"]},
                metadata={"source": "user"},
            )
        )
        idea = self.store.save_preference(
            {
                "profile_id": "default",
                "scope": "idea_mining",
                "category": "constraints",
                "key": "avoid",
                "value": ["duplicate benchmarks"],
            }
        )

        self.assertEqual(updated["preference_id"], first["preference_id"])
        self.assertEqual(updated["value"]["include"][-1], "databases")
        self.assertEqual(updated["metadata"]["source"], "user")
        self.assertEqual(
            len(self.store.list_preferences(scope="daily_report", category="topics")),
            1,
        )
        self.assertEqual(idea["scope"], "idea_mining")
        self.assertEqual(len(self.store.list_memory_items()), 0)

    def test_paper_pagination_and_date_aggregation_are_stable(self) -> None:
        self.add_paper("p1", "2026-08-01T01:00:00+00:00")
        self.add_paper("p2", "2026-08-01T02:00:00+00:00")
        self.add_paper("p3", "2026-08-02T01:00:00+00:00")

        page = self.store.paginate_papers(page=1, page_size=2, sort="published")
        self.assertEqual(page["total"], 3)
        self.assertEqual([item["paper_id"] for item in page["items"]], ["p3", "p2"])
        self.assertEqual(
            [item["paper_id"] for item in self.store.list_papers_by_date("2026-08-01")],
            ["p2", "p1"],
        )
        groups = self.store.aggregate_papers_by_date()
        self.assertEqual(groups[0], {"date": "2026-08-02", "count": 1, "paper_ids": ["p3"]})
        self.assertEqual(groups[1]["count"], 2)


if __name__ == "__main__":
    unittest.main()
