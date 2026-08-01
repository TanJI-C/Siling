from __future__ import annotations

import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Iterable

from backend.evolution.models import PaperRecord

from .base import PaperSource, SourceCursor


ATOM_NS = "http://www.w3.org/2005/Atom"
ARXIV_NS = "http://arxiv.org/schemas/atom"
OPENSEARCH_NS = "http://a9.com/-/spec/opensearch/1.1/"


class ArxivFetchError(RuntimeError):
    pass


def canonical_arxiv_id(value: str) -> str:
    """Normalize an arXiv URL or versioned ID to one stable paper identity."""
    value = value.strip().rstrip("/").rsplit("/", 1)[-1]
    return re.sub(r"v\d+$", "", value)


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


def _clean_text(value: str | None) -> str:
    return " ".join((value or "").split())


def _iso_datetime(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _submitted_query_time(value: datetime) -> str:
    value = value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)
    return value.strftime("%Y%m%d%H%M")


def _child_text(element: ET.Element, namespace: str, name: str) -> str:
    child = element.find(f"{{{namespace}}}{name}")
    return _clean_text(child.text if child is not None else None)


def _link(element: ET.Element, *, rel: str | None = None, title: str | None = None) -> str | None:
    for link in element.findall(f"{{{ATOM_NS}}}link"):
        if rel is not None and link.attrib.get("rel") != rel:
            continue
        if title is not None and link.attrib.get("title") != title:
            continue
        href = link.attrib.get("href")
        if href:
            return href
    return None


def parse_arxiv_feed(
    payload: bytes,
    target_categories: Iterable[str] = (),
) -> tuple[list[PaperRecord], int | None]:
    """Parse an arXiv Atom response into normalized paper records."""
    try:
        root = ET.fromstring(payload)
    except ET.ParseError as exc:
        raise ArxivFetchError(f"invalid arXiv Atom response: {exc}") from exc

    target = {category.strip() for category in target_categories if category.strip()}
    total_element = root.find(f"{{{OPENSEARCH_NS}}}totalResults")
    try:
        total = int(total_element.text) if total_element is not None and total_element.text else None
    except ValueError:
        total = None

    records: list[PaperRecord] = []
    for entry in root.findall(f"{{{ATOM_NS}}}entry"):
        raw_id = _child_text(entry, ATOM_NS, "id")
        if raw_id.endswith("/api/errors") or _child_text(entry, ATOM_NS, "title").lower() == "error":
            message = _child_text(entry, ATOM_NS, "summary") or "arXiv API returned an error entry"
            raise ArxivFetchError(message)
        canonical_id = canonical_arxiv_id(raw_id)
        if not canonical_id:
            continue

        categories = tuple(dict.fromkeys(
            category.attrib.get("term", "").strip()
            for category in entry.findall(f"{{{ATOM_NS}}}category")
            if category.attrib.get("term", "").strip()
        ))
        if target and not target.intersection(categories):
            continue

        abstract_url = _link(entry, rel="alternate")
        pdf_url = _link(entry, title="pdf") or _link(entry, rel="related")
        if not abstract_url:
            abstract_url = f"https://arxiv.org/abs/{canonical_id}"
        if not pdf_url:
            pdf_url = f"https://arxiv.org/pdf/{canonical_id}"

        authors = tuple(
            _clean_text(author.findtext(f"{{{ATOM_NS}}}name"))
            for author in entry.findall(f"{{{ATOM_NS}}}author")
            if _clean_text(author.findtext(f"{{{ATOM_NS}}}name"))
        )
        published = _child_text(entry, ATOM_NS, "published") or None
        updated = _child_text(entry, ATOM_NS, "updated") or None
        journal_ref = _child_text(entry, ARXIV_NS, "journal_ref")
        doi = _child_text(entry, ARXIV_NS, "doi") or None
        records.append(PaperRecord(
            paper_id=f"arxiv:{canonical_id}",
            title=_child_text(entry, ATOM_NS, "title"),
            abstract=_child_text(entry, ATOM_NS, "summary"),
            tags=categories,
            authors=authors,
            venue=journal_ref,
            published_at=published,
            source="arxiv",
            external_id=raw_id,
            doi=doi,
            abstract_url=abstract_url,
            pdf_url=pdf_url,
            comment=_child_text(entry, ARXIV_NS, "comment"),
            source_updated_at=updated,
        ))
    return records, total


@dataclass(frozen=True)
class ArxivConfig:
    categories: tuple[str, ...] = ("cs.DB",)
    endpoint: str = "https://export.arxiv.org/api/query"
    lookback_days: float | None = 7.0
    page_size: int = 100
    max_pages: int = 20
    timeout_seconds: float = 30.0
    max_retries: int = 3
    request_delay_seconds: float = 3.0
    user_agent: str = "personal-research-library/0.1 (arXiv source)"

    @classmethod
    def from_environment(cls) -> "ArxivConfig":
        raw_categories = os.getenv("LIBRARY_ARXIV_CATEGORIES", "cs.DB")
        categories = tuple(dict.fromkeys(
            category.strip()
            for category in raw_categories.split(",")
            if category.strip()
        )) or ("cs.DB",)
        raw_lookback = os.getenv("LIBRARY_ARXIV_LOOKBACK_DAYS", "7")
        if raw_lookback.strip().lower() in {"all", "none", "0"}:
            lookback_days = None
        else:
            try:
                lookback_days = max(0.0, min(3650.0, float(raw_lookback)))
            except ValueError:
                lookback_days = 7.0
        return cls(
            categories=categories,
            endpoint=os.getenv("LIBRARY_ARXIV_API_URL", cls.endpoint),
            lookback_days=lookback_days,
            page_size=_env_int("LIBRARY_ARXIV_PAGE_SIZE", 100, 1, 2000),
            max_pages=_env_int("LIBRARY_ARXIV_MAX_PAGES", 20, 1, 1000),
            timeout_seconds=_env_float("LIBRARY_ARXIV_TIMEOUT", 30.0, 1.0, 600.0),
            max_retries=_env_int("LIBRARY_ARXIV_MAX_RETRIES", 3, 0, 10),
            request_delay_seconds=_env_float("LIBRARY_ARXIV_REQUEST_DELAY", 3.0, 0.0, 60.0),
            user_agent=os.getenv(
                "LIBRARY_ARXIV_USER_AGENT",
                "personal-research-library/0.1 (arXiv source)",
            ),
        )


class ArxivSource:
    """Polite, paginated arXiv Atom source compatible with ``PaperSource``."""

    name = "arxiv"

    def __init__(
        self,
        config: ArxivConfig | None = None,
        *,
        opener: Callable[..., Any] = urllib.request.urlopen,
        sleep: Callable[[float], None] = time.sleep,
    ):
        self.config = config or ArxivConfig.from_environment()
        self._opener = opener
        self._sleep = sleep

    @classmethod
    def from_environment(cls) -> "ArxivSource":
        return cls(ArxivConfig.from_environment())

    def fetch(self, cursor: SourceCursor | None = None) -> Iterable[PaperRecord]:
        since = cursor.since if cursor and cursor.since else None
        if since is None and self.config.lookback_days is not None:
            since = datetime.now(timezone.utc) - timedelta(days=self.config.lookback_days)

        start = 0
        for page in range(self.config.max_pages):
            if page:
                self._sleep(self.config.request_delay_seconds)
            url = self._build_url(start, since)
            payload = self._request(url)
            records, total = parse_arxiv_feed(payload, self.config.categories)
            if not records and total not in (None, 0):
                # The API can return an empty page for a transiently inconsistent
                # result set; stop rather than looping forever.
                break
            for record in records:
                yield record

            returned = self._entry_count(payload)
            if returned == 0 or (total is not None and start + returned >= total):
                break
            if returned < self.config.page_size:
                break
            start += returned
        else:
            raise ArxivFetchError(
                f"arXiv result exceeds configured page limit ({self.config.max_pages})"
            )

    def _build_url(self, start: int, since: datetime | None) -> str:
        category_terms = [f"cat:{category}" for category in self.config.categories]
        query = category_terms[0] if len(category_terms) == 1 else f"({' OR '.join(category_terms)})"
        if since is not None:
            query += (
                f" AND submittedDate:[{_submitted_query_time(since)}"
                f" TO {_submitted_query_time(datetime.now(timezone.utc))}]"
            )
        params = {
            "search_query": query,
            "start": start,
            "max_results": self.config.page_size,
            "sortBy": "submittedDate",
            "sortOrder": "descending",
        }
        return f"{self.config.endpoint}?{urllib.parse.urlencode(params)}"

    def _request(self, url: str) -> bytes:
        request = urllib.request.Request(
            url,
            headers={
                "Accept": "application/atom+xml",
                "User-Agent": self.config.user_agent,
            },
            method="GET",
        )
        for attempt in range(self.config.max_retries + 1):
            try:
                response = self._opener(request, timeout=self.config.timeout_seconds)
                if hasattr(response, "__enter__"):
                    with response as managed:
                        return managed.read()
                return response.read() if hasattr(response, "read") else bytes(response)
            except urllib.error.HTTPError as exc:
                retryable = exc.code == 429 or 500 <= exc.code < 600
                if hasattr(exc, "close"):
                    exc.close()
                if not retryable or attempt >= self.config.max_retries:
                    raise ArxivFetchError(f"arXiv request failed with HTTP {exc.code}") from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                if attempt >= self.config.max_retries:
                    raise ArxivFetchError(f"arXiv request failed: {exc}") from exc
            self._sleep(min(60.0, max(1.0, self.config.request_delay_seconds) * (2 ** attempt)))
        raise ArxivFetchError("arXiv request failed without a response")

    @staticmethod
    def _entry_count(payload: bytes) -> int:
        try:
            root = ET.fromstring(payload)
        except ET.ParseError as exc:
            raise ArxivFetchError(f"invalid arXiv Atom response: {exc}") from exc
        return len(root.findall(f"{{{ATOM_NS}}}entry"))


def configured_sources() -> tuple[PaperSource, ...]:
    """Return the default source set for the background worker."""
    enabled = os.getenv("LIBRARY_ARXIV_ENABLED", "true").lower()
    if enabled in {"0", "false", "no", "off"}:
        return ()
    return (ArxivSource.from_environment(),)


__all__ = [
    "ArxivConfig",
    "ArxivFetchError",
    "ArxivSource",
    "canonical_arxiv_id",
    "configured_sources",
    "parse_arxiv_feed",
]
