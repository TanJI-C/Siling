from __future__ import annotations

import tempfile
import unittest
import os
from pathlib import Path
from unittest.mock import patch

from backend.evolution.engine import EvolutionEngine
from backend.evolution.llm import PreferenceExtractor
from backend.evolution.memory import MemoryService
from backend.evolution.models import FeedbackEvent, MemoryProposal, PaperRecord
from backend.evolution.store import SQLiteStore
from backend.worker import run_once


def paper(paper_id: str, title: str, tags: tuple[str, ...]) -> PaperRecord:
    return PaperRecord(paper_id=paper_id, title=title, tags=tags)


class StaticLLMClient:
    model = "test-model"

    def __init__(self, response=None, error: Exception | None = None):
        self.response = response
        self.error = error

    def complete_json(self, _system_prompt: str, _user_prompt: str):
        if self.error:
            raise self.error
        return self.response


def proposal_payload(value: str = "query optimization") -> dict:
    return {
        "proposals": [{
            "operation": "add",
            "memory_type": "preference",
            "subject": "research focus",
            "predicate": "interest",
            "value": value,
            "scope": "long_term",
            "polarity": 1.0,
            "confidence": 0.95,
            "importance": 0.8,
            "rationale": "Repeated explicit positive feedback supports this claim.",
            "evidence": [{"kind": "feedback"}],
            "supersedes": [],
        }],
    }


class EvolutionTests(unittest.TestCase):
    def setUp(self) -> None:
        self._llm_env = patch.dict(
            os.environ,
            {
                "LIBRARY_LLM_API_KEY": "",
                "LIBRARY_LLM_MODEL": "",
                "OPENAI_API_KEY": "",
            },
            clear=False,
        )
        self._llm_env.start()

    def tearDown(self) -> None:
        self._llm_env.stop()

    def test_feedback_updates_profile_and_is_explainable(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with SQLiteStore(Path(directory) / "library.db") as store:
                store.add_paper(paper("p1", "Robust Query Optimization", ("query optimization",)))
                result = EvolutionEngine(store).apply_feedback(
                    "p1", "liked", {"topics": ["robust optimization"]}
                )
                state, version = store.load_profile()
                self.assertEqual(version, 1)
                self.assertEqual(result["polarity"], 1.0)
                self.assertGreater(state["features"]["tag:query_optimization"]["weight"], 0)
                self.assertGreater(state["features"]["topic:robust optimization"]["weight"], 0)

    def test_negative_feedback_changes_ranking(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with SQLiteStore(Path(directory) / "library.db") as store:
                store.add_paper(paper("liked", "Learned Query Optimization", ("query optimization",)))
                store.add_paper(paper("other", "Database Indexing", ("indexing",)))
                engine = EvolutionEngine(store)
                engine.apply_feedback("liked", "liked")
                recommendations = engine.recommend(include_seen=True)
                self.assertEqual(recommendations[0].paper_id, "liked")
                engine.apply_feedback("liked", "disliked")
                state, _ = store.load_profile()
                self.assertLess(state["features"]["tag:query_optimization"]["weight"], 1.0)

    def test_worker_runs_without_sources_and_persists_run(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            db = Path(directory) / "library.db"
            with SQLiteStore(db) as store:
                store.add_paper(paper("p1", "Cardinality Estimation", ("cardinality estimation",)))
                store.add_paper(paper("p2", "Approximate Nearest Neighbor", ("ann",)))
            result = run_once(db, limit=2)
            self.assertEqual(result["ingested"], 0)
            self.assertGreaterEqual(result["recommendation_run_id"], 1)
            self.assertEqual(len(result["recommendations"]), 2)

    def test_unknown_paper_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with SQLiteStore(Path(directory) / "library.db") as store:
                with self.assertRaisesRegex(ValueError, "unknown paper_id"):
                    EvolutionEngine(store).apply_feedback("missing", "liked")

    def test_invalid_llm_output_does_not_create_memory(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with SQLiteStore(Path(directory) / "library.db") as store:
                store.add_paper(paper("p1", "Query Optimization", ("query",)))
                client = StaticLLMClient({"proposals": [{"confidence": 3}]})
                service = MemoryService(
                    store,
                    extractor=PreferenceExtractor(client, store),
                )
                result = EvolutionEngine(store, memory_service=service).apply_feedback(
                    "p1", "liked"
                )
                self.assertEqual(result["version"], 1)
                self.assertEqual(store.list_memory_proposals(), [])
                status = store.connection.execute(
                    "SELECT status FROM llm_runs"
                ).fetchone()["status"]
                self.assertEqual(status, "failed")

    def test_llm_failure_keeps_deterministic_learning(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with SQLiteStore(Path(directory) / "library.db") as store:
                store.add_paper(paper("p1", "Query Optimization", ("query",)))
                client = StaticLLMClient(error=RuntimeError("provider unavailable"))
                service = MemoryService(
                    store,
                    extractor=PreferenceExtractor(client, store),
                )
                result = EvolutionEngine(store, memory_service=service).apply_feedback(
                    "p1", "liked"
                )
                state, version = store.load_profile()
                self.assertEqual(version, 1)
                self.assertEqual(result["memory"]["status"], "llm_failed")
                self.assertEqual(result["memory"]["proposal_ids"], [])
                self.assertGreater(state["features"]["tag:query"]["weight"], 0)
                status = store.connection.execute(
                    "SELECT status FROM llm_runs"
                ).fetchone()["status"]
                self.assertEqual(status, "failed")

    def test_repeated_support_is_auto_accepted_and_audited(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with SQLiteStore(Path(directory) / "library.db") as store:
                store.add_paper(paper("p1", "Query Optimization", ("query",)))
                client = StaticLLMClient(proposal_payload())
                service = MemoryService(
                    store,
                    extractor=PreferenceExtractor(client, store),
                    auto_accept_confidence=0.9,
                    min_support=2,
                )
                engine = EvolutionEngine(store, memory_service=service)
                first = engine.apply_feedback("p1", "liked")
                second = engine.apply_feedback("p1", "liked")

                self.assertEqual(first["memory"]["accepted"], [])
                self.assertEqual(len(second["memory"]["accepted"]), 1)
                items = store.list_memory_items(status=None)
                self.assertEqual(len(items), 1)
                self.assertEqual(items[0].status, "active")
                self.assertEqual(set(items[0].source_event_ids), {1, 2})
                history = store.memory_history(items[0].memory_id)
                self.assertEqual(history[0]["change_type"], "created")
                statuses = {
                    proposal.status
                    for proposal in store.list_memory_proposals(status=None)
                }
                self.assertEqual(statuses, {"applied", "merged"})

    def test_conflicting_memory_keeps_old_fact_and_history(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with SQLiteStore(Path(directory) / "library.db") as store:
                store.add_paper(paper("p1", "Query Optimization", ("query",)))
                first_event = store.record_feedback(FeedbackEvent("p1", "liked"))
                first = MemoryProposal(
                    profile_id="default",
                    memory_type="preference",
                    subject="research focus",
                    predicate="interest",
                    value="query optimization",
                    scope="long_term",
                    confidence=0.95,
                    importance=0.8,
                    source_event_id=first_event,
                )
                store.save_memory_proposal(first)
                service = MemoryService(store)
                accepted_first = service.accept(first.proposal_id)

                second_event = store.record_feedback(FeedbackEvent("p1", "disliked"))
                second = MemoryProposal(
                    profile_id="default",
                    memory_type="preference",
                    subject="research focus",
                    predicate="interest",
                    value="text-to-sql",
                    scope="long_term",
                    confidence=0.9,
                    importance=0.7,
                    source_event_id=second_event,
                )
                store.save_memory_proposal(second)
                accepted_second = service.accept(second.proposal_id)

                self.assertEqual(accepted_first["memory"]["status"], "active")
                self.assertEqual(accepted_second["memory"]["status"], "active")
                all_items = store.list_memory_items(status=None)
                self.assertEqual(
                    {item.value: item.status for item in all_items},
                    {"query optimization": "conflict", "text-to-sql": "active"},
                )
                old_memory_id = accepted_first["memory"]["memory_id"]
                changes = [item["change_type"] for item in store.memory_history(old_memory_id)]
                self.assertIn("conflict", changes)

    def test_active_memory_influences_recommendations(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with SQLiteStore(Path(directory) / "library.db") as store:
                store.add_paper(paper("query", "A paper", ("query optimization",)))
                store.add_paper(paper("other", "A paper", ("text-to-sql",)))
                proposal = MemoryProposal(
                    profile_id="default",
                    memory_type="preference",
                    subject="research focus",
                    predicate="interest",
                    value="query optimization",
                    scope="long_term",
                    confidence=0.95,
                    importance=0.9,
                )
                store.save_memory_proposal(proposal)
                MemoryService(store).accept(proposal.proposal_id)
                recommendations = EvolutionEngine(store).recommend(include_seen=True)
                self.assertEqual(recommendations[0].paper_id, "query")
                self.assertTrue(any("记忆" in reason for reason in recommendations[0].reasons))


if __name__ == "__main__":
    unittest.main()
