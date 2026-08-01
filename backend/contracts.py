"""Small cross-module contracts shared by ingestion, search, API, and UI code."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Protocol, Sequence

from backend.evolution.models import PaperRecord


SearchMode = Literal["keyword", "semantic", "hybrid"]


@dataclass(frozen=True)
class DownloadResult:
    paper_id: str
    path: Path
    sha256: str
    size_bytes: int
    downloaded_at: str
    reused: bool = False


@dataclass(frozen=True)
class DocumentSection:
    section_id: str
    paper_id: str
    title: str
    level: int
    content: str
    page_start: int | None = None
    page_end: int | None = None
    ordinal: int = 0


@dataclass(frozen=True)
class DocumentChunk:
    chunk_id: str
    paper_id: str
    content: str
    section_id: str | None = None
    page_start: int | None = None
    page_end: int | None = None
    ordinal: int = 0
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ParsedDocument:
    paper_id: str
    title: str
    pdf_path: Path
    markdown_path: Path
    text_path: Path
    sections: tuple[DocumentSection, ...]
    chunks: tuple[DocumentChunk, ...]
    page_count: int | None
    parser: str
    content_sha256: str
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class SearchQuery:
    text: str
    mode: SearchMode = "hybrid"
    limit: int = 20
    paper_id: str | None = None


@dataclass(frozen=True)
class SearchHit:
    paper_id: str
    chunk_id: str | None
    score: float
    title: str
    snippet: str
    page_start: int | None = None
    page_end: int | None = None
    source: str = ""
    signals: tuple[str, ...] = ()


class DocumentProcessor(Protocol):
    def process(self, paper: PaperRecord, *, force: bool = False) -> ParsedDocument:
        """Download, parse, persist, and index one paper."""

    def cleanup_expired(self, *, now: str | None = None) -> dict[str, Any]:
        """Remove expired unmarked artifacts while retaining paper metadata."""


class SearchService(Protocol):
    def search(self, query: SearchQuery) -> Sequence[SearchHit]:
        """Search parsed paper content with the requested retrieval mode."""
