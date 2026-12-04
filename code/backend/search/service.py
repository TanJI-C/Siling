"""Search service over the document layer's persisted chunks."""

from __future__ import annotations

import json
import math
import re
import sqlite3
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Mapping

from backend.contracts import ParsedDocument, SearchHit, SearchQuery

from .embeddings import (
    EmbeddingError,
    EmbeddingProvider,
    build_default_embedding_provider,
    tokenize,
)


_PHRASE_TOKEN_RE = re.compile(r"[^\W_]+", re.UNICODE)
_MARKDOWN_HEADING_RE = re.compile(r"(?m)^\s{0,3}#{1,6}\s+(.+?)\s*#?\s*$")


@dataclass(frozen=True)
class _Chunk:
    chunk_id: str
    paper_id: str
    section_id: str | None
    content: str
    page_start: int | None
    page_end: int | None
    ordinal: int
    title: str
    source: str
    section_title: str = ""


def _row_value(row: Any, key: str, index: int) -> Any:
    try:
        return row[key]
    except (IndexError, KeyError, TypeError):
        return row[index]


def _object_value(value: Any, key: str, default: Any = None) -> Any:
    if isinstance(value, Mapping):
        return value.get(key, default)
    return getattr(value, key, default)


def _as_int(value: Any) -> int | None:
    if value is None or value == "":
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _prefer(value: Any, fallback: Any) -> Any:
    return fallback if value is None else value


def _clean_source(source: Any, path: Any) -> str:
    source_text = str(source or "").strip()
    return source_text or str(path or "").strip() or "document_chunks"


class LibrarySearchService:
    """Keyword, semantic, and hybrid retrieval over parsed Markdown chunks.

    ``store`` may be the project's ``SQLiteStore`` or a compatible object with
    a public ``connection`` attribute.  A raw ``sqlite3.Connection`` is also
    accepted, which keeps the service easy to use from tests and small APIs.
    """

    _EMBEDDING_SCHEMA = """
        CREATE TABLE IF NOT EXISTS document_embeddings (
            chunk_id TEXT PRIMARY KEY,
            vector_json TEXT NOT NULL,
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            dimensions INTEGER NOT NULL,
            created_at TEXT NOT NULL
        )
    """

    def __init__(
        self,
        store: Any,
        embedding_provider: EmbeddingProvider | None = None,
    ) -> None:
        if isinstance(store, sqlite3.Connection):
            self.connection = store
        else:
            self.connection = getattr(store, "connection", None)
        if self.connection is None:
            raise TypeError("store must expose a sqlite3 connection")
        self.embedding_provider = embedding_provider or build_default_embedding_provider()

    def search(self, query: SearchQuery) -> list[SearchHit]:
        """Search parsed chunks and return deterministic, citation-ready hits."""

        text = str(_object_value(query, "text", "") or "").strip()
        if not text:
            return []

        mode = _object_value(query, "mode", "hybrid")
        if mode not in {"keyword", "semantic", "hybrid"}:
            raise ValueError(f"unsupported search mode: {mode!r}")

        try:
            limit = max(0, min(1000, int(_object_value(query, "limit", 20))))
        except (TypeError, ValueError):
            limit = 20
        if limit == 0:
            return []
        paper_id = _object_value(query, "paper_id", None) or None

        if mode == "keyword":
            return self._keyword_search(text, limit, paper_id)
        if mode == "semantic":
            return self._semantic_search(text, limit, paper_id)
        return self._hybrid_search(text, limit, paper_id)

    def index_document(self, parsed_document: ParsedDocument) -> dict[str, Any]:
        """Index one parsed document without creating a second document table.

        The document layer remains authoritative for chunk content.  When a
        caller supplies ``ParsedDocument.chunks`` before its persistence step,
        those chunks can still be embedded; retrieval starts once the document
        layer has written the corresponding ``document_chunks`` rows.
        """

        paper_id = str(_object_value(parsed_document, "paper_id", "") or "")
        chunks = self._contract_chunks(parsed_document)
        report = self._index_chunks(chunks, force=False)
        report["paper_id"] = paper_id
        return report

    def rebuild(self) -> dict[str, Any]:
        """Re-embed every persisted chunk with the current provider."""

        chunks = self._fetch_chunks()
        return self._index_chunks(chunks, force=True)

    def _has_table(self, table: str) -> bool:
        row = self.connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            (table,),
        ).fetchone()
        return row is not None

    def _table_columns(self, table: str) -> set[str]:
        if not self._has_table(table):
            return set()
        rows = self.connection.execute(f"PRAGMA table_info({table})").fetchall()
        return {str(_row_value(row, "name", 1)) for row in rows}

    def _fetch_chunks(self, paper_id: str | None = None) -> list[_Chunk]:
        if not self._has_table("document_chunks"):
            return []

        chunk_columns = self._table_columns("document_chunks")
        required = {"chunk_id", "paper_id", "content"}
        if not required.issubset(chunk_columns):
            return []
        def column_or_null(name: str, alias: str) -> str:
            return f"c.{name} AS {alias}" if name in chunk_columns else f"NULL AS {alias}"

        papers_columns = self._table_columns("papers")
        if papers_columns:
            title_expr = "COALESCE(p.title, c.paper_id)" if "title" in papers_columns else "c.paper_id"
            source_expr = "p.source" if "source" in papers_columns else "''"
            path_expr = "p.path" if "path" in papers_columns else "''"
            join = "LEFT JOIN papers p ON p.paper_id = c.paper_id"
        else:
            title_expr, source_expr, path_expr, join = "c.paper_id", "''", "''", ""

        section_columns = self._table_columns("document_sections")
        if "section_id" in chunk_columns and {"section_id", "title"}.issubset(section_columns):
            section_title_expr = "COALESCE(s.title, '')"
            section_join = "LEFT JOIN document_sections s ON s.section_id = c.section_id"
        else:
            section_title_expr, section_join = "''", ""

        sql = f"""
            SELECT c.chunk_id, c.paper_id, {column_or_null('section_id', 'section_id')},
                   c.content, {column_or_null('page_start', 'page_start')},
                   {column_or_null('page_end', 'page_end')},
                   {column_or_null('ordinal', 'ordinal')},
                   {title_expr} AS title, {source_expr} AS paper_source,
                   {path_expr} AS paper_path, {section_title_expr} AS section_title
            FROM document_chunks c
            {join}
            {section_join}
            WHERE TRIM(COALESCE(c.content, '')) <> ''
        """
        parameters: list[Any] = []
        if paper_id:
            sql += " AND c.paper_id = ?"
            parameters.append(paper_id)
        sql += " ORDER BY COALESCE(c.ordinal, 0), c.chunk_id"

        rows = self.connection.execute(sql, parameters).fetchall()
        return [
            _Chunk(
                chunk_id=str(_row_value(row, "chunk_id", 0)),
                paper_id=str(_row_value(row, "paper_id", 1)),
                section_id=_row_value(row, "section_id", 2),
                content=str(_row_value(row, "content", 3) or ""),
                page_start=_as_int(_row_value(row, "page_start", 4)),
                page_end=_as_int(_row_value(row, "page_end", 5)),
                ordinal=_as_int(_row_value(row, "ordinal", 6)) or 0,
                title=str(_row_value(row, "title", 7) or _row_value(row, "paper_id", 1)),
                source=_clean_source(
                    _row_value(row, "paper_source", 8),
                    _row_value(row, "paper_path", 9),
                ),
                section_title=str(_row_value(row, "section_title", 10) or ""),
            )
            for row in rows
        ]

    def _contract_chunks(self, parsed_document: ParsedDocument) -> list[_Chunk]:
        paper_id = str(_object_value(parsed_document, "paper_id", "") or "")
        persisted = {chunk.chunk_id: chunk for chunk in self._fetch_chunks(paper_id)}
        raw_chunks = _object_value(parsed_document, "chunks", ()) or ()
        if not raw_chunks:
            return list(persisted.values())

        document_title = str(_object_value(parsed_document, "title", "") or paper_id)
        section_titles = {
            str(_object_value(section, "section_id", "") or ""): str(
                _object_value(section, "title", "") or ""
            )
            for section in (_object_value(parsed_document, "sections", ()) or ())
        }
        chunks: list[_Chunk] = []
        for raw in raw_chunks:
            chunk_id = str(_object_value(raw, "chunk_id", "") or "")
            if not chunk_id:
                continue
            stored = persisted.get(chunk_id)
            raw_content = str(_object_value(raw, "content", "") or "")
            content = raw_content or (stored.content if stored else "")
            raw_section_id = _object_value(raw, "section_id", None)
            section_id = (
                raw_section_id
                if stored is None
                else _prefer(raw_section_id, stored.section_id)
            )
            chunks.append(
                _Chunk(
                    chunk_id=chunk_id,
                    paper_id=str(_object_value(raw, "paper_id", paper_id) or paper_id),
                    section_id=section_id,
                    content=content,
                    page_start=_as_int(_object_value(raw, "page_start", None))
                    if stored is None
                    else _prefer(_as_int(_object_value(raw, "page_start", None)), stored.page_start),
                    page_end=_as_int(_object_value(raw, "page_end", None))
                    if stored is None
                    else _prefer(_as_int(_object_value(raw, "page_end", None)), stored.page_end),
                    ordinal=_as_int(_object_value(raw, "ordinal", 0))
                    if stored is None
                    else _prefer(_as_int(_object_value(raw, "ordinal", 0)), stored.ordinal),
                    title=stored.title if stored else document_title,
                    source=stored.source if stored else "document_chunks",
                    section_title=(
                        stored.section_title
                        if stored
                        else section_titles.get(str(section_id or ""), "")
                    ),
                )
            )
        return chunks

    def _ensure_embedding_table(self) -> None:
        self.connection.execute(self._EMBEDDING_SCHEMA)
        self.connection.commit()

    def _provider_identity(self) -> tuple[str, str]:
        provider = getattr(self.embedding_provider, "provider", None)
        if not provider:
            provider = getattr(self.embedding_provider, "name", None)
        provider = str(provider or self.embedding_provider.__class__.__name__)
        model = str(getattr(self.embedding_provider, "model", "") or "")
        return provider, model

    def _embedding_rows(self) -> dict[str, Any]:
        if not self._has_table("document_embeddings"):
            return {}
        rows = self.connection.execute(
            """
            SELECT chunk_id, vector_json, provider, model, dimensions
            FROM document_embeddings
            """
        ).fetchall()
        return {str(_row_value(row, "chunk_id", 0)): row for row in rows}

    def _decode_vector(self, row: Any) -> list[float] | None:
        try:
            raw = json.loads(_row_value(row, "vector_json", 1))
            vector = [float(value) for value in raw]
            dimensions = int(_row_value(row, "dimensions", 4))
        except (TypeError, ValueError, KeyError, IndexError, json.JSONDecodeError):
            return None
        if dimensions <= 0 or len(vector) != dimensions:
            return None
        if not all(math.isfinite(value) for value in vector):
            return None
        return vector

    def _row_matches_provider(
        self,
        row: Any,
        provider: str,
        model: str,
        expected_dimensions: int | None,
    ) -> bool:
        if row is None:
            return False
        if str(_row_value(row, "provider", 2)) != provider:
            return False
        if str(_row_value(row, "model", 3)) != model:
            return False
        vector = self._decode_vector(row)
        if vector is None:
            return False
        return expected_dimensions is None or len(vector) == expected_dimensions

    def _embed(self, text: str, expected_dimensions: int | None = None) -> list[float]:
        embed = getattr(self.embedding_provider, "embed", None)
        if embed is None and callable(self.embedding_provider):
            embed = self.embedding_provider
        if embed is None:
            raise EmbeddingError("embedding provider must expose embed(text)")
        try:
            vector = [float(value) for value in embed(text)]
        except (TypeError, ValueError) as exc:
            raise EmbeddingError("embedding provider returned an invalid vector") from exc
        if not vector or not all(math.isfinite(value) for value in vector):
            raise EmbeddingError("embedding provider returned an invalid vector")
        if expected_dimensions is not None and len(vector) != expected_dimensions:
            raise EmbeddingError("embedding dimensions changed during indexing")
        norm = math.sqrt(sum(value * value for value in vector))
        if norm:
            vector = [value / norm for value in vector]
        return vector

    def _index_chunks(
        self,
        chunks: list[_Chunk],
        *,
        force: bool,
        expected_dimensions: int | None = None,
    ) -> dict[str, int]:
        self._ensure_embedding_table()
        provider, model = self._provider_identity()
        existing = self._embedding_rows()
        report = {"indexed": 0, "reused": 0, "skipped": 0, "errors": 0}

        for chunk in chunks:
            if not chunk.content.strip():
                report["skipped"] += 1
                continue
            if not force and self._row_matches_provider(
                existing.get(chunk.chunk_id), provider, model, expected_dimensions
            ):
                report["reused"] += 1
                continue
            try:
                vector = self._embed(chunk.content, expected_dimensions)
            except Exception:
                # A single malformed chunk or transient API error must not
                # prevent the rest of the document from being indexed.
                report["errors"] += 1
                continue
            dimensions = len(vector)
            self.connection.execute(
                """
                INSERT INTO document_embeddings
                    (chunk_id, vector_json, provider, model, dimensions, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(chunk_id) DO UPDATE SET
                    vector_json=excluded.vector_json,
                    provider=excluded.provider,
                    model=excluded.model,
                    dimensions=excluded.dimensions,
                    created_at=excluded.created_at
                """,
                (
                    chunk.chunk_id,
                    json.dumps(vector, ensure_ascii=False, separators=(",", ":")),
                    provider,
                    model,
                    dimensions,
                    datetime.now(timezone.utc).isoformat(),
                ),
            )
            report["indexed"] += 1
        self.connection.commit()
        return report

    def _make_hit(
        self,
        chunk: _Chunk,
        score: float,
        signal: str | tuple[str, ...],
        query: str,
    ) -> SearchHit:
        signals = (signal,) if isinstance(signal, str) else signal
        return SearchHit(
            paper_id=chunk.paper_id,
            chunk_id=chunk.chunk_id,
            score=float(score),
            title=chunk.title,
            snippet=self._snippet(chunk.content, query),
            page_start=chunk.page_start,
            page_end=chunk.page_end,
            source=chunk.source,
            signals=signals,
        )

    @staticmethod
    def _snippet(content: str, query: str, max_chars: int = 320) -> str:
        text = re.sub(r"\s+", " ", content).strip()
        if len(text) <= max_chars:
            return text
        query_tokens = tokenize(query)
        lowered = text.casefold()
        positions = [lowered.find(token) for token in query_tokens if lowered.find(token) >= 0]
        anchor = min(positions) if positions else 0
        start = max(0, anchor - max_chars // 3)
        end = min(len(text), start + max_chars)
        if end - start < max_chars:
            start = max(0, end - max_chars)
        prefix = "..." if start > 0 else ""
        suffix = "..." if end < len(text) else ""
        return f"{prefix}{text[start:end].strip()}{suffix}"

    _BM25_K1 = 1.2
    _BM25_B = 0.75
    _KEYWORD_FIELD_WEIGHTS = {"title": 3.0, "section": 2.0, "content": 1.0}
    _COVERAGE_BOOST = 0.75
    _PHRASE_BOOST = 1.25

    @staticmethod
    def _phrase_tokens(text: str) -> tuple[str, ...]:
        """Return lexical tokens for exact phrase matching.

        ``tokenize`` also emits CJK n-grams for tolerant matching. Phrase
        matching needs the original lexical sequence so derived n-grams cannot
        create a false phrase match.
        """

        return tuple(
            match.group(0)
            for match in _PHRASE_TOKEN_RE.finditer(str(text).casefold())
        )

    @staticmethod
    def _section_text(chunk: _Chunk) -> str:
        section_title = chunk.section_title.strip()
        if section_title:
            return section_title
        heading = _MARKDOWN_HEADING_RE.search(chunk.content)
        return heading.group(1).strip() if heading else ""

    @staticmethod
    def _phrase_occurrences(
        tokens: tuple[str, ...], phrase: tuple[str, ...]
    ) -> int:
        if not phrase or len(phrase) > len(tokens):
            return 0
        width = len(phrase)
        return sum(
            tokens[index : index + width] == phrase
            for index in range(len(tokens) - width + 1)
        )

    @classmethod
    def _bm25_term_score(
        cls, frequency: int, document_length: int, average_length: float
    ) -> float:
        if frequency <= 0:
            return 0.0
        length_ratio = document_length / average_length if average_length else 1.0
        normalisation = (1.0 - cls._BM25_B) + cls._BM25_B * length_ratio
        return (frequency * (cls._BM25_K1 + 1.0)) / (
            frequency + cls._BM25_K1 * normalisation
        )

    def _keyword_search(
        self, query: str, limit: int, paper_id: str | None
    ) -> list[SearchHit]:
        chunks = self._fetch_chunks(paper_id)
        if not chunks:
            return []

        query_counts = Counter(tokenize(query))
        if not query_counts:
            return []
        phrase = self._phrase_tokens(query)
        coverage_terms = tuple(dict.fromkeys(phrase)) or tuple(query_counts)

        field_documents: list[
            tuple[_Chunk, dict[str, Counter[str]], dict[str, tuple[str, ...]]]
        ] = []
        for chunk in chunks:
            section_text = self._section_text(chunk)
            field_text = {
                "title": chunk.title,
                "section": section_text,
                "content": chunk.content,
            }
            field_documents.append(
                (
                    chunk,
                    {name: Counter(tokenize(text)) for name, text in field_text.items()},
                    {
                        name: self._phrase_tokens(text)
                        for name, text in field_text.items()
                    },
                )
            )

        document_count = len(field_documents)
        average_lengths = {
            field: sum(
                sum(fields[field].values()) for _, fields, _ in field_documents
            )
            / document_count
            for field in self._KEYWORD_FIELD_WEIGHTS
        }
        document_frequency: Counter[str] = Counter()
        for _, fields, _ in field_documents:
            document_terms: set[str] = set()
            for counts in fields.values():
                document_terms.update(counts)
            document_frequency.update(document_terms)

        idf = {
            token: math.log1p(
                (document_count - frequency + 0.5) / (frequency + 0.5)
            )
            for token, frequency in document_frequency.items()
            if token in query_counts
        }

        scored: list[tuple[float, _Chunk, tuple[str, ...]]] = []
        for chunk, fields, phrase_fields in field_documents:
            matched_terms = {
                token
                for token in query_counts
                if token in idf and any(token in counts for counts in fields.values())
            }
            if not matched_terms:
                continue

            matched_fields: set[str] = set()
            raw_score = 0.0
            for token, query_frequency in query_counts.items():
                token_idf = idf.get(token)
                if token_idf is None:
                    continue
                query_weight = 1.0 + math.log(query_frequency)
                for field, counts in fields.items():
                    frequency = counts.get(token, 0)
                    if frequency <= 0:
                        continue
                    matched_fields.add(field)
                    raw_score += (
                        token_idf
                        * self._KEYWORD_FIELD_WEIGHTS[field]
                        * query_weight
                        * self._bm25_term_score(
                            frequency,
                            sum(counts.values()),
                            average_lengths[field],
                        )
                    )

            coverage_matched_terms = {
                term
                for term in coverage_terms
                if any(
                    feature in counts
                    for feature in tokenize(term)
                    for counts in fields.values()
                )
            }
            coverage_total = len(coverage_terms)
            coverage = len(coverage_matched_terms) / coverage_total
            raw_score += self._COVERAGE_BOOST * coverage

            phrase_weight = 0.0
            phrase_match = False
            if len(phrase) > 1:
                for field, tokens in phrase_fields.items():
                    occurrences = self._phrase_occurrences(tokens, phrase)
                    if occurrences:
                        phrase_match = True
                        phrase_weight += min(occurrences, 2) * self._KEYWORD_FIELD_WEIGHTS[field]
                raw_score += self._PHRASE_BOOST * phrase_weight

            signals = ["keyword", "bm25"]
            signals.extend(
                field
                for field in ("title", "section", "content")
                if field in matched_fields
            )
            if phrase_match:
                signals.append("phrase")
            signals.append(
                f"coverage:{len(coverage_matched_terms)}/{coverage_total}"
            )
            signals.extend(("tf-saturated", "length-normalized"))
            scored.append((raw_score, chunk, tuple(signals)))

        if not scored:
            return []
        scored.sort(
            key=lambda item: (
                -item[0],
                item[1].paper_id,
                item[1].ordinal,
                item[1].chunk_id,
            )
        )
        max_score = scored[0][0]
        return [
            self._make_hit(chunk, score / max_score, signals, query)
            for score, chunk, signals in scored[:limit]
        ]

    def _semantic_search(
        self, query: str, limit: int, paper_id: str | None
    ) -> list[SearchHit]:
        chunks = self._fetch_chunks(paper_id)
        if not chunks:
            return []
        try:
            query_vector = self._embed(query)
        except Exception:
            return []
        self._index_chunks(
            chunks,
            force=False,
            expected_dimensions=len(query_vector),
        )
        provider, model = self._provider_identity()
        vectors: dict[str, list[float]] = {}
        for chunk_id, row in self._embedding_rows().items():
            if str(_row_value(row, "provider", 2)) != provider:
                continue
            if str(_row_value(row, "model", 3)) != model:
                continue
            vector = self._decode_vector(row)
            if vector is not None and len(vector) == len(query_vector):
                vectors[chunk_id] = vector

        scored: list[tuple[float, _Chunk]] = []
        for chunk in chunks:
            vector = vectors.get(chunk.chunk_id)
            if vector is None:
                continue
            score = sum(left * right for left, right in zip(query_vector, vector))
            score = max(-1.0, min(1.0, score))
            if score > 0.0:
                scored.append((score, chunk))
        scored.sort(key=lambda item: (-item[0], item[1].paper_id, item[1].ordinal, item[1].chunk_id))
        return [self._make_hit(chunk, score, "semantic", query) for score, chunk in scored[:limit]]

    def _hybrid_search(
        self, query: str, limit: int, paper_id: str | None
    ) -> list[SearchHit]:
        candidate_limit = max(limit * 3, 50)
        keyword_hits = self._keyword_search(query, candidate_limit, paper_id)
        semantic_hits = self._semantic_search(query, candidate_limit, paper_id)
        combined: dict[tuple[str, str | None], dict[str, SearchHit]] = {}
        for hit in keyword_hits:
            combined.setdefault((hit.paper_id, hit.chunk_id), {})["keyword"] = hit
        for hit in semantic_hits:
            combined.setdefault((hit.paper_id, hit.chunk_id), {})["semantic"] = hit

        results: list[SearchHit] = []
        for signals in combined.values():
            keyword_hit = signals.get("keyword")
            semantic_hit = signals.get("semantic")
            if keyword_hit and semantic_hit:
                score = (keyword_hit.score + semantic_hit.score) / 2.0
                base = keyword_hit if keyword_hit.score >= semantic_hit.score else semantic_hit
                signal_names = ("keyword", "semantic")
            else:
                base = keyword_hit or semantic_hit
                score = base.score
                # Keep the legacy fallback shape for callers that use the
                # signal tuple to distinguish the hybrid source.
                signal_names = ("keyword",) if keyword_hit else base.signals
            results.append(
                SearchHit(
                    paper_id=base.paper_id,
                    chunk_id=base.chunk_id,
                    score=score,
                    title=base.title,
                    snippet=base.snippet,
                    page_start=base.page_start,
                    page_end=base.page_end,
                    source=base.source,
                    signals=signal_names,
                )
            )
        results.sort(key=lambda hit: (-hit.score, hit.paper_id, hit.chunk_id or ""))
        return results[:limit]
