from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from backend.analysis import ANALYSIS_PROMPT_VERSION, PaperAnalysisService
from backend.contracts import SearchHit
from backend.evolution.models import PaperRecord
from backend.evolution.store import SQLiteStore


class StaticLLM:
    model = "test-analysis-model"

    def __init__(self, response=None, error: Exception | None = None):
        self.response = response
        self.error = error
        self.calls = 0

    def complete_json(self, _system_prompt: str, _user_prompt: str):
        self.calls += 1
        if self.error:
            raise self.error
        return self.response


def llm_payload(*, model: str = StaticLLM.model, prompt_version: str = ANALYSIS_PROMPT_VERSION):
    return {
        "model": model,
        "prompt_version": prompt_version,
        "kind": "summary",
        "content": {
            "core_question": "How can the system reduce estimation error?",
            "method": "The paper proposes a learned estimator.",
            "contributions": ["A learned estimator."],
            "evidence": ["Evaluation on benchmark workloads."],
            "limitations": ["The evaluation uses a limited workload set."],
            "follow_up_questions": ["How does it transfer to unseen workloads?"],
            "research_directions": ["Study robustness under distribution shift."],
        },
        "source_chunk_ids": ["c1"],
        "source_locations": [{"chunk_id": "c1", "page_start": 2, "page_end": 3}],
    }


class PaperAnalysisTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.db_path = Path(self.directory.name) / "library.db"
        self.store = SQLiteStore(self.db_path)
        self.store.add_paper(
            PaperRecord(
                paper_id="p1",
                title="Learned Estimation",
                abstract="The paper studies cardinality estimation.",
            )
        )
        self.store.connection.execute(
            """
            CREATE TABLE IF NOT EXISTS document_chunks (
                chunk_id TEXT PRIMARY KEY,
                paper_id TEXT NOT NULL,
                content TEXT NOT NULL,
                section_id TEXT,
                page_start INTEGER,
                page_end INTEGER,
                ordinal INTEGER NOT NULL,
                metadata_json TEXT NOT NULL DEFAULT '{}'
            )
            """
        )
        self.store.connection.executemany(
            """
            INSERT INTO document_chunks
              (chunk_id, paper_id, content, section_id, page_start, page_end, ordinal)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            [
                ("c1", "p1", "The problem is cardinality estimation. The method proposes a learned estimator.", None, 2, 3, 0),
                ("c2", "p1", "Experiments evaluate the method on benchmark workloads.", None, 4, 4, 1),
            ],
        )
        self.store.connection.commit()

    def tearDown(self) -> None:
        self.store.close()
        self.directory.cleanup()

    def test_model_success_persists_strict_result_and_citations(self) -> None:
        llm = StaticLLM(llm_payload())
        service = PaperAnalysisService(self.store, llm_client=llm)
        result = service.analyze("p1")

        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.model, StaticLLM.model)
        self.assertEqual(result.source_chunk_ids, ("c1",))
        self.assertEqual(result.source_locations[0]["page_start"], 2)
        payload = result.to_dict()
        self.assertEqual(payload["content"]["core_question"], "How can the system reduce estimation error?")
        row = self.store.connection.execute(
            "SELECT content_json, model, prompt_version, source_chunk_ids_json FROM paper_analyses"
        ).fetchone()
        self.assertEqual(row["model"], StaticLLM.model)
        self.assertEqual(row["prompt_version"], ANALYSIS_PROMPT_VERSION)
        self.assertEqual(json.loads(row["source_chunk_ids_json"]), ["c1"])
        self.assertEqual(json.loads(row["content_json"])["source_locations"][0]["chunk_id"], "c1")

    def test_invalid_json_falls_back_and_cached_result_is_reused(self) -> None:
        llm = StaticLLM("not-json")
        service = PaperAnalysisService(self.store, llm_client=llm)
        first = service.analyze("p1")
        second = service.analyze("p1")

        self.assertEqual(first.status, "fallback")
        self.assertEqual(first.source_chunk_ids, ("c1", "c2"))
        self.assertEqual(first.source_locations[1]["page_start"], 4)
        self.assertEqual(first.analysis_id, second.analysis_id)
        self.assertEqual(llm.calls, 1)

    def test_model_failure_falls_back_without_blocking_discussion(self) -> None:
        service = PaperAnalysisService(
            self.store,
            llm_client=StaticLLM(error=RuntimeError("provider unavailable")),
        )
        result = service.discuss("benchmark evidence", ["p1"], kind="insight")

        self.assertEqual(result.status, "fallback")
        self.assertEqual(result.content["query"], "benchmark evidence")
        self.assertEqual(result.content["paper_ids"], ["p1"])
        self.assertTrue(result.source_chunk_ids)
        self.assertIn("follow_up_questions", result.to_dict()["content"])

    def test_wrong_model_or_reference_is_rejected_to_fallback(self) -> None:
        wrong_model = StaticLLM(llm_payload(model="other-model"))
        result = PaperAnalysisService(self.store, llm_client=wrong_model).analyze("p1", force=True)
        self.assertEqual(result.status, "fallback")

        bad_reference = llm_payload()
        bad_reference["source_chunk_ids"] = ["missing"]
        bad_reference["source_locations"] = [{"chunk_id": "missing", "page_start": 1}]
        result = PaperAnalysisService(
            self.store,
            llm_client=StaticLLM(bad_reference),
        ).analyze("p1", force=True)
        self.assertEqual(result.status, "fallback")

    def test_search_hits_bound_discussion_context_to_local_chunks(self) -> None:
        class Search:
            def search(self, _query):
                return [SearchHit("p1", "c2", 1.0, "Learned Estimation", "benchmark")]

        result = PaperAnalysisService(
            self.store,
            search_service=Search(),
        ).discuss("benchmark", ["p1"])
        self.assertEqual(result.source_chunk_ids, ("c2", "c1"))


if __name__ == "__main__":
    unittest.main()
