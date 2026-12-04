from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any
import uuid


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass(frozen=True)
class PaperRecord:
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

    def to_dict(self) -> dict[str, Any]:
        return {
            "paper_id": self.paper_id,
            "title": self.title,
            "abstract": self.abstract,
            "tags": list(self.tags),
            "authors": list(self.authors),
            "venue": self.venue,
            "published_at": self.published_at,
            "source": self.source,
            "external_id": self.external_id,
            "doi": self.doi,
            "path": self.path,
            "abstract_url": self.abstract_url,
            "pdf_url": self.pdf_url,
            "comment": self.comment,
            "source_updated_at": self.source_updated_at,
        }


@dataclass(frozen=True)
class DailyReport:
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

    def to_dict(self) -> dict[str, Any]:
        return {
            "report_date": self.report_date,
            "run_id": self.run_id,
            "status": self.status,
            "summary": self.summary,
            "paper_ids": list(self.paper_ids),
            "generated_at": self.generated_at,
            "error": self.error,
            "metadata": dict(self.metadata),
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


@dataclass(frozen=True)
class PaperInsight:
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

    def to_dict(self) -> dict[str, Any]:
        return {
            "insight_id": self.insight_id,
            "paper_id": self.paper_id,
            "keywords": list(self.keywords),
            "domains": list(self.domains),
            "methods": list(self.methods),
            "insights": list(self.insights),
            "source": self.source,
            "model": self.model,
            "source_metadata": dict(self.source_metadata),
            "model_metadata": dict(self.model_metadata),
            "metadata": dict(self.metadata),
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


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
class StructuredPreference:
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

    def to_dict(self) -> dict[str, Any]:
        return {
            "preference_id": self.preference_id,
            "profile_id": self.profile_id,
            "scope": self.scope,
            "category": self.category,
            "key": self.key,
            "value": self.value,
            "metadata": dict(self.metadata),
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


@dataclass(frozen=True)
class FeedbackEvent:
    paper_id: str
    event_type: str
    payload: dict[str, Any] = field(default_factory=dict)
    created_at: str = field(default_factory=utc_now)


@dataclass(frozen=True)
class MemoryProposal:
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

    def to_dict(self) -> dict[str, Any]:
        return {
            "proposal_id": self.proposal_id,
            "profile_id": self.profile_id,
            "operation": self.operation,
            "memory_type": self.memory_type,
            "subject": self.subject,
            "predicate": self.predicate,
            "value": self.value,
            "scope": self.scope,
            "polarity": self.polarity,
            "confidence": self.confidence,
            "importance": self.importance,
            "rationale": self.rationale,
            "evidence": list(self.evidence),
            "supersedes": list(self.supersedes),
            "source": self.source,
            "status": self.status,
            "source_event_id": self.source_event_id,
            "llm_run_id": self.llm_run_id,
            "created_at": self.created_at,
        }


@dataclass(frozen=True)
class MemoryItem:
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

    def to_dict(self) -> dict[str, Any]:
        return {
            "memory_id": self.memory_id,
            "profile_id": self.profile_id,
            "memory_type": self.memory_type,
            "subject": self.subject,
            "predicate": self.predicate,
            "value": self.value,
            "scope": self.scope,
            "polarity": self.polarity,
            "confidence": self.confidence,
            "importance": self.importance,
            "status": self.status,
            "source_event_ids": list(self.source_event_ids),
            "evidence": list(self.evidence),
            "valid_from": self.valid_from,
            "valid_until": self.valid_until,
            "proposal_id": self.proposal_id,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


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
