from __future__ import annotations

from dataclasses import dataclass, field, fields
from typing import Any
import uuid

from backend.core import utc_now


class _ToDictMixin:
    """Serialize dataclass fields to JSON-ready dicts (tuples as lists, dicts copied)."""

    def to_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for item in fields(self):  # type: ignore[arg-type]
            value = getattr(self, item.name)
            if isinstance(value, tuple):
                result[item.name] = list(value)
            elif isinstance(value, dict):
                result[item.name] = dict(value)
            else:
                result[item.name] = value
        return result


@dataclass(frozen=True)
class PaperRecord(_ToDictMixin):
    paper_id: str
    title: str
    abstract: str = ""
    tags: tuple[str, ...] = ()
    authors: tuple[str, ...] = ()
    venue: str = ""
    published_at: str | None = None
    source: str = "local"
    external_id: str | None = None
    doi: str | None = None
    path: str | None = None
    abstract_url: str | None = None
    pdf_url: str | None = None
    comment: str = ""
    source_updated_at: str | None = None


@dataclass(frozen=True)
class DailyReport(_ToDictMixin):
    """An archived report for one calendar date."""

    report_date: str
    status: str = "pending"
    summary: str = ""
    paper_ids: tuple[str, ...] = ()
    generated_at: str | None = None
    error: Any = None
    metadata: dict[str, Any] = field(default_factory=dict)
    run_id: str | None = None
    created_at: str = field(default_factory=utc_now)
    updated_at: str = field(default_factory=utc_now)


@dataclass(frozen=True)
class PaperInsight(_ToDictMixin):
    """The current structured, searchable insight record for a paper."""

    paper_id: str
    keywords: tuple[str, ...] = ()
    domains: tuple[str, ...] = ()
    methods: tuple[str, ...] = ()
    insights: tuple[Any, ...] = ()
    source: str = ""
    model: str | None = None
    source_metadata: dict[str, Any] = field(default_factory=dict)
    model_metadata: dict[str, Any] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)
    insight_id: str | None = None
    created_at: str = field(default_factory=utc_now)
    updated_at: str = field(default_factory=utc_now)


@dataclass(frozen=True)
class PaperAnnotation:
    """A user-authored note, marker, or highlight attached to a paper location."""

    paper_id: str
    annotation_type: str = "note"
    content: str = ""
    page_start: int | None = None
    page_end: int | None = None
    chunk_id: str | None = None
    selected_text: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)
    annotation_id: str | None = None
    created_at: str = field(default_factory=utc_now)
    updated_at: str = field(default_factory=utc_now)

    def to_dict(self) -> dict[str, Any]:
        return {
            "annotation_id": self.annotation_id,
            "paper_id": self.paper_id,
            "type": self.annotation_type,
            "annotation_type": self.annotation_type,
            "content": self.content,
            "page": self.page_start if self.page_start == self.page_end else None,
            "page_start": self.page_start,
            "page_end": self.page_end,
            "chunk_id": self.chunk_id,
            "selected_text": self.selected_text,
            "metadata": dict(self.metadata),
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


@dataclass(frozen=True)
class StructuredPreference(_ToDictMixin):
    """A user-managed preference kept separate from accepted memory items."""

    scope: str
    category: str
    value: Any = None
    key: str = "default"
    profile_id: str = "default"
    metadata: dict[str, Any] = field(default_factory=dict)
    preference_id: str | None = None
    created_at: str = field(default_factory=utc_now)
    updated_at: str = field(default_factory=utc_now)


@dataclass(frozen=True)
class FeedbackEvent:
    paper_id: str
    event_type: str
    payload: dict[str, Any] = field(default_factory=dict)
    created_at: str = field(default_factory=utc_now)


@dataclass(frozen=True)
class MemoryProposal(_ToDictMixin):
    """A proposed memory change; it is not authoritative until applied."""

    proposal_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    profile_id: str = "default"
    operation: str = "add"
    memory_type: str = "preference"
    subject: str = ""
    predicate: str = "interest"
    value: Any = ""
    scope: str = "long_term"
    polarity: float = 1.0
    confidence: float = 0.0
    importance: float = 0.5
    rationale: str = ""
    evidence: tuple[dict[str, Any], ...] = ()
    supersedes: tuple[str, ...] = ()
    source: str = "llm"
    status: str = "pending"
    source_event_id: int | None = None
    llm_run_id: str | None = None
    created_at: str = field(default_factory=utc_now)


@dataclass(frozen=True)
class MemoryItem(_ToDictMixin):
    """An accepted, versioned memory fact stored by the local source of truth."""

    memory_id: str
    profile_id: str
    memory_type: str
    subject: str
    predicate: str
    value: Any
    scope: str
    polarity: float
    confidence: float
    importance: float
    status: str
    source_event_ids: tuple[int, ...] = ()
    evidence: tuple[dict[str, Any], ...] = ()
    valid_from: str | None = None
    valid_until: str | None = None
    proposal_id: str | None = None
    created_at: str = field(default_factory=utc_now)
    updated_at: str = field(default_factory=utc_now)


@dataclass(frozen=True)
class Recommendation:
    paper_id: str
    score: float
    reasons: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "paper_id": self.paper_id,
            "score": round(self.score, 6),
            "reasons": list(self.reasons),
        }
