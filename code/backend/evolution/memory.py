from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Iterable, Protocol

from .adapters import MemoryMirror, build_mirrors_from_env
from .llm import JsonLLMClient, OpenAICompatibleClient, PreferenceExtractor
from .models import FeedbackEvent, MemoryProposal, PaperRecord
from .store import SQLiteStore


class ProposalExtractor(Protocol):
    def extract(
        self,
        event: FeedbackEvent,
        event_id: int,
        paper: PaperRecord,
        memories: list[Any],
        profile_id: str = "default",
    ) -> tuple[list[MemoryProposal], str | None]:
        ...


def _env_float(name: str, default: float, lower: float, upper: float) -> float:
    try:
        value = float(os.getenv(name, str(default)))
    except ValueError:
        return default
    return max(lower, min(upper, value))


def _env_int(name: str, default: int, lower: int, upper: int) -> int:
    try:
        value = int(os.getenv(name, str(default)))
    except ValueError:
        return default
    return max(lower, min(upper, value))


class MemoryService:
    """Orchestrate LLM proposals while keeping SQLite as the local authority."""

    def __init__(
        self,
        store: SQLiteStore,
        profile_id: str = "default",
        extractor: ProposalExtractor | None = None,
        mirrors: Iterable[MemoryMirror] = (),
        auto_accept_confidence: float = 0.85,
        min_support: int = 2,
        warnings: Iterable[str] = (),
    ):
        self.store = store
        self.profile_id = profile_id
        self.extractor = extractor
        self.mirrors = tuple(mirrors)
        self.auto_accept_confidence = max(0.0, min(1.0, auto_accept_confidence))
        self.min_support = max(2, int(min_support))
        self.warnings = tuple(warnings)

    @classmethod
    def from_environment(
        cls,
        store: SQLiteStore,
        profile_id: str = "default",
    ) -> "MemoryService":
        client: JsonLLMClient | None = OpenAICompatibleClient.from_env()
        extractor = PreferenceExtractor(client, store) if client else None
        warnings: list[str] = []
        try:
            mirrors = build_mirrors_from_env()
        except Exception as exc:
            mirrors = ()
            warnings.append(f"optional memory mirror disabled: {str(exc)[:500]}")
        return cls(
            store,
            profile_id=profile_id,
            extractor=extractor,
            mirrors=mirrors,
            auto_accept_confidence=_env_float(
                "LIBRARY_MEMORY_AUTO_ACCEPT_CONFIDENCE", 0.85, 0.0, 1.0
            ),
            min_support=_env_int("LIBRARY_MEMORY_MIN_SUPPORT", 2, 2, 20),
            warnings=warnings,
        )

    def observe_feedback(
        self,
        event_id: int,
        event: FeedbackEvent,
        paper: PaperRecord,
    ) -> dict[str, Any]:
        """Extract proposals for one event and immediately run safe consolidation."""
        if self.extractor is None:
            return {
                "status": "llm_disabled",
                "event_id": event_id,
                "proposal_ids": [],
                "accepted": [],
                "pending": [],
                "warnings": list(self.warnings),
            }
        if event.event_type in {"opened", "viewed", "skipped"}:
            duration = float(event.payload.get("duration_seconds", 0.0))
            if duration < 30.0:
                return {
                    "status": "weak_event_skipped",
                    "event_id": event_id,
                    "proposal_ids": [],
                    "accepted": [],
                    "pending": [],
                    "warnings": list(self.warnings),
                }

        memories = self.store.search_memory_items(
            "", profile_id=self.profile_id, limit=20
        )
        proposals, llm_run_id = self.extractor.extract(
            event,
            event_id,
            paper,
            memories,
            profile_id=self.profile_id,
        )
        proposal_ids = [self.store.save_memory_proposal(proposal) for proposal in proposals]
        consolidation = self.consolidate(limit=max(100, len(proposals) * 2))
        llm_run = self.store.get_llm_run(llm_run_id) if llm_run_id else None
        status = "completed"
        if llm_run and llm_run["status"] != "succeeded":
            status = "llm_failed"
        accepted_ids = {item["proposal_id"] for item in consolidation["accepted"]}
        pending_ids = [proposal_id for proposal_id in proposal_ids if proposal_id not in accepted_ids]
        return {
            "status": status,
            "event_id": event_id,
            "llm_run_id": llm_run_id,
            "proposal_ids": proposal_ids,
            "accepted": consolidation["accepted"],
            "pending": pending_ids,
            "merged": consolidation["merged"],
            "errors": consolidation["errors"],
            "error": llm_run["error"] if llm_run else None,
            "warnings": list(self.warnings),
        }

    def consolidate(self, limit: int = 100) -> dict[str, Any]:
        """Auto-accept only repeated, high-confidence claims.

        Claims are grouped by their normalized subject/predicate/value. Two outputs
        from one feedback event count as one piece of evidence, which prevents a
        single model response from satisfying the repetition threshold.
        """
        pending = self.store.list_memory_proposals(
            profile_id=self.profile_id,
            status="pending",
            limit=max(0, limit),
        )
        groups: dict[tuple[Any, ...], list[MemoryProposal]] = {}
        for proposal in pending:
            groups.setdefault(self._claim_key(proposal), []).append(proposal)

        accepted: list[dict[str, Any]] = []
        merged: list[str] = []
        errors: list[dict[str, str]] = []
        for proposals in groups.values():
            candidate = max(
                proposals,
                key=lambda item: (item.confidence, item.importance, item.created_at),
            )
            support_count = self._support_count(candidate)
            if not self._eligible_for_auto_accept(candidate, support_count):
                continue
            try:
                supporting = [
                    item
                    for item in proposals
                    if item.proposal_id != candidate.proposal_id
                ]
                memory = self.store.apply_memory_proposal(
                    candidate.proposal_id,
                    supporting_proposals=supporting,
                )
                mirror_errors = self._mirror(memory)
                accepted.append({
                    "proposal_id": candidate.proposal_id,
                    "memory": memory.to_dict() if memory else None,
                    "support_count": support_count,
                    "mirror_errors": mirror_errors,
                })
                for duplicate in proposals:
                    if duplicate.proposal_id == candidate.proposal_id:
                        continue
                    if self.store.merge_memory_proposal(
                        duplicate.proposal_id,
                        candidate.proposal_id,
                        reason=f"merged into automatically accepted proposal {candidate.proposal_id}",
                    ):
                        merged.append(duplicate.proposal_id)
            except Exception as exc:
                errors.append({
                    "proposal_id": candidate.proposal_id,
                    "error": str(exc)[:500],
                })

        document_error = self._sync_document_memory()
        return {
            "accepted": accepted,
            "merged": merged,
            "errors": errors,
            "document_memory_error": document_error,
            "warnings": list(self.warnings),
        }

    def accept(self, proposal_id: str) -> dict[str, Any]:
        proposal = self.store.get_memory_proposal(proposal_id)
        if proposal is None:
            raise ValueError(f"unknown proposal_id: {proposal_id}")
        memory = self.store.apply_memory_proposal(proposal_id)
        mirror_errors = self._mirror(memory)
        document_error = self._sync_document_memory()
        return {
            "proposal_id": proposal_id,
            "memory": memory.to_dict() if memory else None,
            "manual": True,
            "mirror_errors": mirror_errors,
            "document_memory_error": document_error,
        }

    def reject(self, proposal_id: str, reason: str = "") -> dict[str, Any]:
        proposal = self.store.get_memory_proposal(proposal_id)
        if proposal is None:
            raise ValueError(f"unknown proposal_id: {proposal_id}")
        if proposal.status != "pending":
            raise ValueError(f"proposal is not pending: {proposal.status}")
        self.store.reject_memory_proposal(proposal_id, reason)
        return {
            "proposal_id": proposal_id,
            "status": "rejected",
            "reason": reason,
            "document_memory_error": self._sync_document_memory(),
        }

    def _sync_document_memory(self) -> str | None:
        """Mirror auditable SQLite state into a human-editable Markdown file."""
        try:
            from .document_memory import DocumentMemory

            path = Path(
                os.getenv(
                    "LIBRARY_MEMORY_PATH",
                    str(Path(__file__).resolve().parents[3] / "data" / "user" / "memory.md"),
                )
            )
            accepted = [
                item.to_dict()
                for item in self.store.list_memory_items(
                    profile_id=self.profile_id,
                    status=None,
                    limit=1000,
                )
            ]
            proposals = [
                item.to_dict()
                for item in self.store.list_memory_proposals(
                    profile_id=self.profile_id,
                    status=None,
                    limit=1000,
                )
            ]
            DocumentMemory(path).save({
                "accepted_memories": accepted,
                "pending_proposals": proposals,
            })
            return None
        except Exception as exc:
            # The Markdown mirror is derived state and must never roll back SQLite.
            return str(exc)[:500]

    def _support_count(self, proposal: MemoryProposal) -> int:
        candidates = [proposal, *self.store.list_supporting_proposals(proposal)]
        seen: set[tuple[str, Any]] = set()
        for item in candidates:
            if item.source_event_id is None:
                key = ("proposal", item.proposal_id)
            else:
                key = ("event", item.source_event_id)
            seen.add(key)
        return len(seen)

    def _eligible_for_auto_accept(
        self,
        proposal: MemoryProposal,
        support_count: int,
    ) -> bool:
        if proposal.operation == "forget":
            return False
        if proposal.operation not in {"add", "update", "supersede"}:
            return False
        return (
            proposal.confidence >= self.auto_accept_confidence
            and support_count >= self.min_support
        )

    @staticmethod
    def _claim_key(proposal: MemoryProposal) -> tuple[Any, ...]:
        import json

        return (
            proposal.profile_id,
            "forget" if proposal.operation == "forget" else "claim",
            proposal.memory_type,
            proposal.subject.casefold(),
            proposal.predicate.casefold(),
            proposal.scope,
            json.dumps(proposal.value, ensure_ascii=False, sort_keys=True),
        )

    def _mirror(self, memory: Any) -> list[str]:
        if memory is None:
            return []
        errors: list[str] = []
        for mirror in self.mirrors:
            try:
                mirror.sync(memory)
            except Exception as exc:
                # External mirrors are derived indexes; local SQLite remains authoritative.
                errors.append(f"{mirror.name}: {str(exc)[:300]}")
        return errors
