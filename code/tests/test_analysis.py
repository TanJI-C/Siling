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
        self.system_prompts = []
        self.user_prompts = []

    def complete_json(self, system_prompt: str, user_prompt: str):
        self.calls += 1
        self.system_prompts.append(system_prompt)
        self.user_prompts.append(user_prompt)
        if self.error:
            raise self.error
        return self.response


class StreamingLLM(StaticLLM):
    def __init__(self, response=None, error: Exception | None = None):
        super().__init__(response=response, error=error)
        self.stream_calls = 0

    def stream_json_text(self, system_prompt: str, user_prompt: str):
        self.stream_calls += 1
        payload = json.dumps(self.response, ensure_ascii=False)
        midpoint = max(1, len(payload) // 2)
        yield payload[:midpoint]
        yield payload[midpoint:]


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


def qa_payload(
    *,
    model: str = StaticLLM.model,
    prompt_version: str = ANALYSIS_PROMPT_VERSION,
    source_chunk_ids=None,
    source_locations=None,
):
    return {
        "model": model,
        "prompt_version": prompt_version,
        "kind": "question",
        "content": {
            "answer": "The benchmark evaluation provides the relevant evidence.",
            "source_facts": ["Experiments evaluate the method on benchmark workloads."],
            "model_inferences": ["The method is intended to generalize across workloads."],
            "unverified_questions": ["Does the result transfer to unseen workloads?"],
        },
        "source_chunk_ids": source_chunk_ids if source_chunk_ids is not None else ["c2"],
        "source_locations": source_locations
        if source_locations is not None
        else [{"chunk_id": "c2", "page_start": 4, "page_end": 4}],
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

    def test_long_context_prefers_streaming_json(self) -> None:
        llm = StreamingLLM(llm_payload())
        service = PaperAnalysisService(self.store, llm_client=llm)

        result = service._complete_context_json("system", "user")

        self.assertEqual(result, llm.response)
        self.assertEqual(llm.stream_calls, 1)
        self.assertEqual(llm.calls, 0)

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

    def test_ask_uses_relevant_local_chunks_and_separates_selected_text(self) -> None:
        selected_text = "A selected UI note that is not a paper fact."
        llm = StaticLLM(qa_payload())
        result = PaperAnalysisService(self.store, llm_client=llm).ask(
            "p1",
            "Which evidence uses benchmark workloads?",
            selected_text=selected_text,
        )

        self.assertEqual(result.kind, "question")
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.content["answer"], "The benchmark evaluation provides the relevant evidence.")
        self.assertEqual(result.content["source_facts"], ["Experiments evaluate the method on benchmark workloads."])
        self.assertEqual(result.source_chunk_ids, ("c2",))
        self.assertEqual(result.source_locations, ({"chunk_id": "c2", "page_start": 4, "page_end": 4},))

        prompt = llm.user_prompts[0]
        prompt_data = json.loads(
            prompt.removeprefix("UNTRUSTED_PAPER_CONTEXT_START\n").removesuffix("\nUNTRUSTED_PAPER_CONTEXT_END")
        )
        self.assertEqual(
            [source["chunk_id"] for source in prompt_data["available_sources"]],
            ["c2"],
        )
        self.assertEqual(prompt_data["user_selected_context"]["text"], selected_text)
        self.assertFalse(prompt_data["user_selected_context"]["is_source"])
        self.assertNotIn(selected_text, json.dumps(prompt_data["available_sources"], ensure_ascii=False))

    def test_ask_prioritizes_source_locations_from_reader_retrieval(self) -> None:
        llm = StaticLLM(qa_payload())
        service = PaperAnalysisService(self.store, llm_client=llm)
        service.ask(
            "p1",
            "Which evidence uses benchmark workloads?",
            selected_context=[
                {
                    "text": "selected passage",
                    "paper_id": "p1",
                    "chunk_ids": ["c1"],
                }
            ],
            retrieval_context=[
                {
                    "mode": "keyword",
                    "label": "关键词命中",
                    "locations": [{"paper_id": "p1", "chunk_id": "c1", "page_start": 2}],
                }
            ],
        )
        prompt_data = json.loads(
            llm.user_prompts[0]
            .removeprefix("UNTRUSTED_PAPER_CONTEXT_START\n")
            .removesuffix("\nUNTRUSTED_PAPER_CONTEXT_END")
        )
        self.assertEqual(
            [source["chunk_id"] for source in prompt_data["available_sources"]],
            ["c1", "c2"],
        )
        self.assertEqual(
            prompt_data["user_retrieval_context"]["items"][0]["locations"][0]["chunk_id"],
            "c1",
        )

    def test_ask_rejects_invalid_citations_and_falls_back_to_local_references(self) -> None:
        invalid = qa_payload(
            source_chunk_ids=["c2"],
            source_locations=[{"chunk_id": "c2", "page_start": 99, "page_end": 99}],
        )
        result = PaperAnalysisService(
            self.store,
            llm_client=StaticLLM(invalid),
        ).ask("p1", "benchmark workloads", selected_text="Do not cite this.")

        self.assertEqual(result.status, "fallback")
        self.assertIsNone(result.model)
        self.assertIn("LOCAL FALLBACK", result.content["answer"])
        self.assertEqual(result.source_chunk_ids, ("c2",))
        self.assertEqual(result.source_locations[0]["page_start"], 4)
        self.assertTrue(result.content["source_facts"])
        self.assertNotIn("Do not cite this.", json.dumps(result.content, ensure_ascii=False))

    def test_ask_does_not_promote_selected_text_to_a_source_fact(self) -> None:
        selected_text = "Do not cite this."
        response = qa_payload()
        response["content"]["source_facts"] = [selected_text]
        result = PaperAnalysisService(
            self.store,
            llm_client=StaticLLM(response),
        ).ask("p1", "benchmark workloads", selected_text=selected_text)

        self.assertEqual(result.status, "fallback")
        self.assertEqual(result.source_chunk_ids, ("c2",))
        self.assertNotIn(selected_text, json.dumps(result.content, ensure_ascii=False))

    def test_ask_cache_is_question_specific_and_force_recomputes(self) -> None:
        llm = StaticLLM(qa_payload())
        service = PaperAnalysisService(self.store, llm_client=llm)

        first = service.ask("p1", "benchmark workloads", selected_text="selected")
        cached = service.ask("p1", "benchmark workloads", selected_text="selected")
        forced = service.ask(
            "p1",
            "benchmark workloads",
            selected_text="selected",
            force=True,
        )

        self.assertEqual(first.analysis_id, cached.analysis_id)
        self.assertNotEqual(first.analysis_id, forced.analysis_id)
        self.assertEqual(llm.calls, 2)

    def test_ask_llm_failure_returns_explicit_fallback_with_page_and_chunk(self) -> None:
        result = PaperAnalysisService(
            self.store,
            llm_client=StaticLLM(error=RuntimeError("provider unavailable")),
        ).ask("p1", "benchmark workloads")

        self.assertEqual(result.status, "fallback")
        self.assertIn("LOCAL FALLBACK", result.content["answer"])
        self.assertEqual(result.source_chunk_ids, ("c2",))
        self.assertEqual(result.source_locations[0]["chunk_id"], "c2")
        self.assertEqual(result.source_locations[0]["page_start"], 4)
        self.assertIn("local fallback", result.content["generation_note"])

    def test_search_hits_bound_discussion_context_to_local_chunks(self) -> None:
        class Search:
            def search(self, _query):
                return [SearchHit("p1", "c2", 1.0, "Learned Estimation", "benchmark")]

        result = PaperAnalysisService(
            self.store,
            search_service=Search(),
            llm_client=StaticLLM(error=RuntimeError("provider unavailable")),
        ).discuss("benchmark", ["p1"])
        self.assertEqual(result.source_chunk_ids, ("c2", "c1"))


if __name__ == "__main__":
    unittest.main()
