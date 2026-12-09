from __future__ import annotations

import math
import json
from typing import Any

from .models import MemoryProposal


ALLOWED_OPERATIONS = {"add", "update", "supersede", "forget"}
ALLOWED_MEMORY_TYPES = {"preference", "project", "constraint", "experience", "observation"}
ALLOWED_SCOPES = {"long_term", "short_term", "current_project", "episodic"}
MAX_PROPOSALS_PER_RUN = 20
MAX_TEXT_LENGTH = 500
MAX_VALUE_LENGTH = 2000
MAX_EVIDENCE_LENGTH = 5000


class ProposalValidationError(ValueError):
    pass


def _bounded_number(value: Any, name: str, lower: float, upper: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ProposalValidationError(f"{name} must be a number")
    value = float(value)
    if not math.isfinite(value) or not lower <= value <= upper:
        raise ProposalValidationError(f"{name} must be between {lower} and {upper}")
    return value


def _text(value: Any, name: str, required: bool = True) -> str:
    if not isinstance(value, str):
        raise ProposalValidationError(f"{name} must be a string")
    value = " ".join(value.split())
    if required and not value:
        raise ProposalValidationError(f"{name} must not be empty")
    if len(value) > MAX_TEXT_LENGTH:
        raise ProposalValidationError(f"{name} is too long")
    return value


def _json_value(value: Any, name: str, maximum: int) -> Any:
    try:
        serialized = json.dumps(
            value,
            ensure_ascii=False,
            sort_keys=True,
            allow_nan=False,
        )
    except (TypeError, ValueError) as exc:
        raise ProposalValidationError(f"{name} must be JSON-compatible") from exc
    if len(serialized) > maximum:
        raise ProposalValidationError(f"{name} is too large")
    return value


def parse_proposals(
    raw: Any,
    *,
    profile_id: str,
    source_event_id: int | None,
    llm_run_id: str | None,
) -> tuple[MemoryProposal, ...]:
    """Validate untrusted model output before it can reach the database."""
    if isinstance(raw, dict):
        if "proposals" not in raw:
            raise ProposalValidationError("model object must contain proposals")
        raw = raw.get("proposals", [])
    if not isinstance(raw, list):
        raise ProposalValidationError("model output must be a list or an object with proposals")
    if len(raw) > MAX_PROPOSALS_PER_RUN:
        raise ProposalValidationError("too many proposals in one model run")

    proposals: list[MemoryProposal] = []
    for index, item in enumerate(raw):
        if not isinstance(item, dict):
            raise ProposalValidationError(f"proposal {index} must be an object")
        operation = item.get("operation", "add")
        memory_type = item.get("memory_type", "preference")
        scope = item.get("scope", "long_term")
        if operation not in ALLOWED_OPERATIONS:
            raise ProposalValidationError(f"proposal {index}: unsupported operation")
        if memory_type not in ALLOWED_MEMORY_TYPES:
            raise ProposalValidationError(f"proposal {index}: unsupported memory_type")
        if scope not in ALLOWED_SCOPES:
            raise ProposalValidationError(f"proposal {index}: unsupported scope")

        evidence = item.get("evidence", [])
        if not isinstance(evidence, list) or not all(isinstance(entry, dict) for entry in evidence):
            raise ProposalValidationError(f"proposal {index}: evidence must be a list of objects")
        _json_value(evidence[:20], f"proposal {index}: evidence", MAX_EVIDENCE_LENGTH)
        supersedes = item.get("supersedes", [])
        if not isinstance(supersedes, list) or not all(isinstance(value, str) for value in supersedes):
            raise ProposalValidationError(f"proposal {index}: supersedes must be a list of strings")
        normalized_supersedes = tuple(
            _text(value, f"proposal {index}: supersedes value")
            for value in supersedes[:20]
        )

        proposals.append(MemoryProposal(
            profile_id=profile_id,
            operation=operation,
            memory_type=memory_type,
            subject=_text(item.get("subject", ""), "subject"),
            predicate=_text(item.get("predicate", "interest"), "predicate"),
            value=_json_value(item.get("value"), f"proposal {index}: value", MAX_VALUE_LENGTH),
            scope=scope,
            polarity=_bounded_number(item.get("polarity", 1.0), "polarity", -1.0, 1.0),
            confidence=_bounded_number(item.get("confidence", 0.0), "confidence", 0.0, 1.0),
            importance=_bounded_number(item.get("importance", 0.5), "importance", 0.0, 1.0),
            rationale=_text(item.get("rationale", ""), "rationale", required=False),
            evidence=tuple(evidence[:20]),
            supersedes=normalized_supersedes,
            source="llm",
            status="pending",
            source_event_id=source_event_id,
            llm_run_id=llm_run_id,
        ))
    return tuple(proposals)
