from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Iterable, Protocol

from backend.evolution.models import PaperRecord


@dataclass(frozen=True)
class SourceCursor:
    source_name: str
    since: datetime | None = None
    opaque_token: str | None = None


class PaperSource(Protocol):
    """Adapter contract for a website, RSS feed, API, or local importer."""

    name: str

    def fetch(self, cursor: SourceCursor | None = None) -> Iterable[PaperRecord]:
        ...
