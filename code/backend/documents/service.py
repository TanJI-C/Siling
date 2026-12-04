"""Document ingestion service: download, parse, persist, and expire artifacts."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from backend.contracts import DownloadResult, DocumentChunk, DocumentSection, ParsedDocument
from backend.evolution.models import PaperRecord, utc_now
from backend.evolution.store import SQLiteStore

from .downloader import Downloader, _sha256_file, safe_filename
from .parser import DefaultPDFParser, PDFParser, ParsedContent


def _configured_parser(root: Path) -> PDFParser:
    """Build the explicitly selected parser without changing the default path."""
    parser_name = os.getenv(
        "LIBRARY_DOCUMENT_PARSER",
        os.getenv("LIBRARY_PARSER", "default"),
    ).strip().lower()
    if parser_name in {"mineru", "mineru-api", "mineru_api"}:
        from .mineru_parser import MinerUParser

        return MinerUParser.from_environment(root=root)
    return DefaultPDFParser()


DOCUMENT_SCHEMA = """
CREATE TABLE IF NOT EXISTS paper_artifacts (
    paper_id TEXT PRIMARY KEY,
    source_url TEXT NOT NULL DEFAULT '',
    pdf_path TEXT,
    markdown_path TEXT,
    text_path TEXT,
    sha256 TEXT,
    size_bytes INTEGER,
    status TEXT NOT NULL,
    parser TEXT,
    downloaded_at TEXT,
    processed_at TEXT,
    retain_until TEXT,
    error TEXT,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(paper_id)
);
CREATE TABLE IF NOT EXISTS document_sections (
    section_id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    title TEXT NOT NULL,
    level INTEGER NOT NULL,
    content TEXT NOT NULL,
    page_start INTEGER,
    page_end INTEGER,
    ordinal INTEGER NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(paper_id)
);
CREATE TABLE IF NOT EXISTS document_chunks (
    chunk_id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    section_id TEXT,
    content TEXT NOT NULL,
    page_start INTEGER,
    page_end INTEGER,
    ordinal INTEGER NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    FOREIGN KEY (paper_id) REFERENCES papers(paper_id),
    FOREIGN KEY (section_id) REFERENCES document_sections(section_id)
);
CREATE TABLE IF NOT EXISTS document_resources (
    resource_id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    reference TEXT NOT NULL DEFAULT '',
    alt_text TEXT NOT NULL DEFAULT '',
    local_path TEXT,
    section_id TEXT,
    page_start INTEGER,
    page_end INTEGER,
    ordinal INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'missing',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(paper_id)
);
CREATE INDEX IF NOT EXISTS idx_paper_artifacts_status
    ON paper_artifacts(status, retain_until);
CREATE INDEX IF NOT EXISTS idx_document_sections_paper
    ON document_sections(paper_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_document_chunks_paper
    ON document_chunks(paper_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_document_resources_paper
    ON document_resources(paper_id, resource_type, ordinal);
"""


class DocumentProcessingError(RuntimeError):
    def __init__(self, paper_id: str, message: str):
        super().__init__(f"failed to process {paper_id}: {message}")
        self.paper_id = paper_id
        self.reason = message


class DocumentService:
    """The stable entry point for future worker/search integrations."""

    def __init__(
        self,
        store: SQLiteStore,
        root: str | Path = Path.cwd(),
        retention_days: int | float = 7,
        *,
        downloader: Downloader | None = None,
        parser: PDFParser | None = None,
    ) -> None:
        if retention_days < 0:
            raise ValueError("retention_days must be non-negative")
        self.store = store
        self.root = Path(root).expanduser().resolve()
        # A zero-day setting would make a freshly downloaded PDF eligible for
        # deletion in the same run. Keep one day as the minimum safety window.
        self.retention_days = max(float(retention_days), 1.0)
        self.downloader = downloader or Downloader()
        self.parser = parser or _configured_parser(self.root)
        self.artifact_root = self.root / "data" / "processed" / "documents"
        self.artifact_root.mkdir(parents=True, exist_ok=True)
        self.store.connection.executescript(DOCUMENT_SCHEMA)
        self.store.connection.commit()

    def process(self, paper: PaperRecord, force: bool = False) -> ParsedDocument:
        """Download and parse one paper, reusing a complete artifact when possible."""
        self.store.add_paper(paper)
        existing = self._artifact(paper.paper_id)
        requested_url = paper.pdf_url or ""
        existing_url = (existing["source_url"] if existing else "") or ""
        source_changed = bool(requested_url and requested_url != existing_url)
        if not force and not source_changed and existing and existing["status"] == "processed" and self._outputs_exist(existing):
            return self._load_parsed_document(paper, existing)

        output_dir = self.artifact_root / safe_filename(paper.paper_id)
        output_dir.mkdir(parents=True, exist_ok=True)
        pdf_path = self._path_from_row(existing, "pdf_path") or output_dir / "paper.pdf"
        markdown_path = self._path_from_row(existing, "markdown_path") or output_dir / "paper.md"
        text_path = self._path_from_row(existing, "text_path") or output_dir / "paper.txt"
        source_url = paper.pdf_url or (existing["source_url"] if existing else "") or ""
        downloaded_at = existing["downloaded_at"] if existing and not source_changed and not force else None
        retain_until = existing["retain_until"] if existing and not source_changed and not force else None
        pdf_sha256 = existing["sha256"] if existing else None
        pdf_size = existing["size_bytes"] if existing else None
        parser_name = existing["parser"] if existing else None
        previous_markdown = self._read_file_bytes(markdown_path)
        previous_text = self._read_file_bytes(text_path)

        try:
            download = self._obtain_pdf(
                paper,
                source_url=source_url,
                destination=pdf_path,
                force=force or source_changed,
            )
            pdf_sha256 = download.sha256
            pdf_size = download.size_bytes
            if downloaded_at is None:
                downloaded_at = download.downloaded_at
            if retain_until is None:
                retain_until = _plus_days(downloaded_at, self.retention_days)
            self._upsert_artifact(
                paper_id=paper.paper_id,
                source_url=source_url,
                pdf_path=pdf_path,
                markdown_path=markdown_path,
                text_path=text_path,
                sha256=pdf_sha256,
                size_bytes=pdf_size,
                status="downloaded",
                parser=parser_name,
                downloaded_at=downloaded_at,
                processed_at=existing["processed_at"] if existing else None,
                retain_until=retain_until,
                error=None,
            )

            parsed = self.parser.parse(
                pdf_path,
                paper_id=paper.paper_id,
                title=paper.title,
            )
            self._write_text(markdown_path, parsed.markdown)
            self._write_text(text_path, parsed.text)
            self._persist_parsed(
                paper=paper,
                source_url=source_url,
                pdf_path=pdf_path,
                markdown_path=markdown_path,
                text_path=text_path,
                pdf_sha256=pdf_sha256,
                pdf_size=pdf_size,
                downloaded_at=downloaded_at,
                retain_until=retain_until,
                parsed=parsed,
            )
            return ParsedDocument(
                paper_id=paper.paper_id,
                title=paper.title,
                pdf_path=pdf_path,
                markdown_path=markdown_path,
                text_path=text_path,
                sections=parsed.sections,
                chunks=parsed.chunks,
                page_count=parsed.page_count,
                parser=parsed.parser,
                content_sha256=parsed.content_sha256,
                metadata={
                    **parsed.metadata,
                    "download_reused": download.reused,
                    "pdf_sha256": pdf_sha256,
                    "pdf_size_bytes": pdf_size,
                },
            )
        except Exception as exc:  # noqa: BLE001 - status must survive every pipeline failure
            self._restore_existing_text(markdown_path, previous_markdown)
            self._restore_existing_text(text_path, previous_text)
            self._upsert_artifact(
                paper_id=paper.paper_id,
                source_url=source_url,
                pdf_path=(
                    pdf_path
                    if pdf_path.exists()
                    else self._path_from_row(existing, "pdf_path")
                ),
                markdown_path=(
                    markdown_path
                    if markdown_path.exists()
                    else self._path_from_row(existing, "markdown_path")
                ),
                text_path=(
                    text_path
                    if text_path.exists()
                    else self._path_from_row(existing, "text_path")
                ),
                sha256=pdf_sha256,
                size_bytes=pdf_size,
                status="failed",
                parser=parser_name,
                downloaded_at=downloaded_at,
                processed_at=existing["processed_at"] if existing else None,
                retain_until=retain_until,
                error=str(exc)[:2000],
            )
            if isinstance(exc, DocumentProcessingError):
                raise
            raise DocumentProcessingError(paper.paper_id, str(exc)) from exc

    def status(self, paper: PaperRecord | str) -> dict[str, Any]:
        """Return a small API-safe view of the latest processing state."""
        paper_id = paper.paper_id if isinstance(paper, PaperRecord) else str(paper)
        row = self._artifact(paper_id)
        if row is None:
            return {
                "paper_id": paper_id,
                "status": "not_downloaded",
                "downloaded": False,
                "parsed": False,
            }
        paths = {
            column: str(self._path_from_row(row, column))
            if self._path_from_row(row, column) is not None
            else None
            for column in ("pdf_path", "markdown_path", "text_path")
        }
        return {
            "paper_id": paper_id,
            "status": row["status"],
            "downloaded": bool(paths["pdf_path"] and Path(paths["pdf_path"]).is_file()),
            "parsed": row["status"] == "processed" and bool(
                paths["markdown_path"] and Path(paths["markdown_path"]).is_file()
            ),
            **paths,
            "parser": row["parser"],
            "downloaded_at": row["downloaded_at"],
            "processed_at": row["processed_at"],
            "retain_until": row["retain_until"],
            "error": row["error"],
        }

    def cleanup_expired(self, now: str | None = None) -> dict[str, Any]:
        """Remove expired arXiv files and derived rows while keeping paper metadata."""
        cutoff = _parse_time(now or utc_now())
        rows = self.store.connection.execute(
            """
            SELECT a.*, p.source
            FROM paper_artifacts AS a
            JOIN papers AS p ON p.paper_id = a.paper_id
            WHERE LOWER(COALESCE(p.source, '')) = 'arxiv'
              AND a.retain_until IS NOT NULL
            ORDER BY a.retain_until, a.paper_id
            """
        ).fetchall()
        result: dict[str, Any] = {
            "removed": 0,
            "protected": 0,
            "not_expired": 0,
            "errors": [],
            "paper_ids": [],
        }
        for row in rows:
            retain_until = _parse_time(row["retain_until"])
            if retain_until > cutoff:
                result["not_expired"] += 1
                continue
            if self._is_protected(row["paper_id"]):
                result["protected"] += 1
                continue

            errors = []
            for column in ("pdf_path", "markdown_path", "text_path"):
                path = self._path_from_row(row, column)
                if path is None:
                    continue
                try:
                    self._remove_artifact_file(path)
                except OSError as exc:
                    errors.append(f"{column}: {exc}")
            try:
                self._remove_artifact_directory(row)
            except OSError as exc:
                errors.append(f"auxiliary_artifacts: {exc}")
            if errors:
                message = "; ".join(errors)
                self._upsert_artifact(
                    paper_id=row["paper_id"],
                    source_url=row["source_url"],
                    pdf_path=self._path_from_row(row, "pdf_path"),
                    markdown_path=self._path_from_row(row, "markdown_path"),
                    text_path=self._path_from_row(row, "text_path"),
                    sha256=row["sha256"],
                    size_bytes=row["size_bytes"],
                    status="cleanup_failed",
                    parser=row["parser"],
                    downloaded_at=row["downloaded_at"],
                    processed_at=row["processed_at"],
                    retain_until=row["retain_until"],
                    error=message,
                )
                result["errors"].append({"paper_id": row["paper_id"], "error": message})
                continue

            with self.store.connection:
                delete_resources = getattr(self.store, "delete_document_resources", None)
                if callable(delete_resources):
                    delete_resources(row["paper_id"], commit=False)
                delete_glossary = getattr(self.store, "delete_paper_glossary", None)
                if callable(delete_glossary):
                    delete_glossary(row["paper_id"], commit=False)
                delete_workspace = getattr(self.store, "delete_paper_workspace_state", None)
                if callable(delete_workspace):
                    delete_workspace(row["paper_id"], commit=False)
                self.store.connection.execute(
                    "DELETE FROM document_chunks WHERE paper_id = ?", (row["paper_id"],)
                )
                self.store.connection.execute(
                    "DELETE FROM document_sections WHERE paper_id = ?", (row["paper_id"],)
                )
                if self._has_table("document_embeddings"):
                    self.store.connection.execute(
                        "DELETE FROM document_embeddings WHERE chunk_id NOT IN "
                        "(SELECT chunk_id FROM document_chunks)",
                    )
                self.store.connection.execute(
                    "DELETE FROM paper_artifacts WHERE paper_id = ?", (row["paper_id"],)
                )
            self._remove_empty_parent(self._path_from_row(row, "pdf_path"))
            result["removed"] += 1
            result["paper_ids"].append(row["paper_id"])
        return result

    def _obtain_pdf(
        self,
        paper: PaperRecord,
        *,
        source_url: str,
        destination: Path,
        force: bool = False,
    ) -> DownloadResult:
        if source_url:
            return self.downloader.download(
                source_url,
                destination,
                paper_id=paper.paper_id,
                force=force,
            )
        if not paper.path:
            raise ValueError("paper has neither pdf_url nor local path")
        source_path = Path(paper.path).expanduser()
        source = (self.root / source_path).resolve() if not source_path.is_absolute() else source_path.resolve()
        if not source.is_file():
            raise FileNotFoundError(source)
        if source == destination.resolve():
            digest, size = _sha256_file(source)
            return DownloadResult(
                paper_id=paper.paper_id,
                path=destination,
                sha256=digest,
                size_bytes=size,
                downloaded_at=utc_now(),
                reused=True,
            )
        return _copy_local_pdf(source, destination, paper.paper_id)

    def _persist_parsed(
        self,
        *,
        paper: PaperRecord,
        source_url: str,
        pdf_path: Path,
        markdown_path: Path,
        text_path: Path,
        pdf_sha256: str | None,
        pdf_size: int | None,
        downloaded_at: str | None,
        retain_until: str | None,
        parsed: ParsedContent,
    ) -> None:
        now = utc_now()
        with self.store.connection:
            delete_resources = getattr(self.store, "delete_document_resources", None)
            if callable(delete_resources):
                delete_resources(paper.paper_id, commit=False)
            if self._has_table("document_embeddings"):
                self.store.connection.execute(
                    "DELETE FROM document_embeddings WHERE chunk_id IN "
                    "(SELECT chunk_id FROM document_chunks WHERE paper_id = ?)",
                    (paper.paper_id,),
                )
            self.store.connection.execute(
                "DELETE FROM document_chunks WHERE paper_id = ?", (paper.paper_id,)
            )
            self.store.connection.execute(
                "DELETE FROM document_sections WHERE paper_id = ?", (paper.paper_id,)
            )
            self.store.connection.executemany(
                """
                INSERT INTO document_sections
                  (section_id, paper_id, title, level, content, page_start, page_end, ordinal)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        section.section_id,
                        section.paper_id,
                        section.title,
                        section.level,
                        section.content,
                        section.page_start,
                        section.page_end,
                        section.ordinal,
                    )
                    for section in parsed.sections
                ],
            )
            self.store.connection.executemany(
                """
                INSERT INTO document_chunks
                  (chunk_id, paper_id, section_id, content, page_start, page_end, ordinal, metadata_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        chunk.chunk_id,
                        chunk.paper_id,
                        chunk.section_id,
                        chunk.content,
                        chunk.page_start,
                        chunk.page_end,
                        chunk.ordinal,
                        json.dumps(chunk.metadata, ensure_ascii=False, sort_keys=True),
                    )
                    for chunk in parsed.chunks
                ],
            )
            replace_resources = getattr(self.store, "replace_document_resources", None)
            if callable(replace_resources):
                resources = self._render_resources(
                    parsed.metadata.get("render_resources", {}),
                    markdown_path=markdown_path,
                )
                replace_resources(paper.paper_id, resources, commit=False)
            self.store.connection.execute(
                """
                INSERT INTO paper_artifacts (
                    paper_id, source_url, pdf_path, markdown_path, text_path, sha256,
                    size_bytes, status, parser, downloaded_at, processed_at,
                    retain_until, error, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(paper_id) DO UPDATE SET
                    source_url=excluded.source_url,
                    pdf_path=excluded.pdf_path,
                    markdown_path=excluded.markdown_path,
                    text_path=excluded.text_path,
                    sha256=excluded.sha256,
                    size_bytes=excluded.size_bytes,
                    status=excluded.status,
                    parser=excluded.parser,
                    downloaded_at=excluded.downloaded_at,
                    processed_at=excluded.processed_at,
                    retain_until=excluded.retain_until,
                    error=excluded.error,
                    updated_at=excluded.updated_at
                """,
                (
                    paper.paper_id,
                    source_url,
                    str(pdf_path),
                    str(markdown_path),
                    str(text_path),
                    pdf_sha256,
                    pdf_size,
                    "processed",
                    parsed.parser,
                    downloaded_at,
                    now,
                    retain_until,
                    None,
                    now,
                ),
            )

    def _upsert_artifact(
        self,
        *,
        paper_id: str,
        source_url: str,
        pdf_path: Path | None,
        markdown_path: Path | None,
        text_path: Path | None,
        sha256: str | None,
        size_bytes: int | None,
        status: str,
        parser: str | None,
        downloaded_at: str | None,
        processed_at: str | None,
        retain_until: str | None,
        error: str | None,
    ) -> None:
        now = utc_now()
        self.store.connection.execute(
            """
            INSERT INTO paper_artifacts (
                paper_id, source_url, pdf_path, markdown_path, text_path, sha256,
                size_bytes, status, parser, downloaded_at, processed_at,
                retain_until, error, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(paper_id) DO UPDATE SET
                source_url=excluded.source_url,
                pdf_path=excluded.pdf_path,
                markdown_path=excluded.markdown_path,
                text_path=excluded.text_path,
                sha256=excluded.sha256,
                size_bytes=excluded.size_bytes,
                status=excluded.status,
                parser=excluded.parser,
                downloaded_at=excluded.downloaded_at,
                processed_at=excluded.processed_at,
                retain_until=excluded.retain_until,
                error=excluded.error,
                updated_at=excluded.updated_at
            """,
            (
                paper_id,
                source_url,
                str(pdf_path) if pdf_path else None,
                str(markdown_path) if markdown_path else None,
                str(text_path) if text_path else None,
                sha256,
                size_bytes,
                status,
                parser,
                downloaded_at,
                processed_at,
                retain_until,
                error,
                now,
            ),
        )
        self.store.connection.commit()

    def _artifact(self, paper_id: str) -> Any:
        return self.store.connection.execute(
            "SELECT * FROM paper_artifacts WHERE paper_id = ?", (paper_id,)
        ).fetchone()

    def _outputs_exist(self, row: Any) -> bool:
        return all(
            (path := self._path_from_row(row, column)) is not None and path.is_file()
            for column in ("pdf_path", "markdown_path", "text_path")
        )

    def _load_parsed_document(self, paper: PaperRecord, row: Any) -> ParsedDocument:
        pdf_path = self._path_from_row(row, "pdf_path")
        markdown_path = self._path_from_row(row, "markdown_path")
        text_path = self._path_from_row(row, "text_path")
        if pdf_path is None or markdown_path is None or text_path is None:
            raise DocumentProcessingError(paper.paper_id, "processed artifact has missing paths")
        sections = tuple(
            DocumentSection(
                section_id=item["section_id"],
                paper_id=item["paper_id"],
                title=item["title"],
                level=int(item["level"]),
                content=item["content"],
                page_start=item["page_start"],
                page_end=item["page_end"],
                ordinal=int(item["ordinal"]),
            )
            for item in self.store.connection.execute(
                "SELECT * FROM document_sections WHERE paper_id = ? ORDER BY ordinal",
                (paper.paper_id,),
            ).fetchall()
        )
        chunks = tuple(
            DocumentChunk(
                chunk_id=item["chunk_id"],
                paper_id=item["paper_id"],
                section_id=item["section_id"],
                content=item["content"],
                page_start=item["page_start"],
                page_end=item["page_end"],
                ordinal=int(item["ordinal"]),
                metadata=_loads_json(item["metadata_json"], {}),
            )
            for item in self.store.connection.execute(
                "SELECT * FROM document_chunks WHERE paper_id = ? ORDER BY ordinal",
                (paper.paper_id,),
            ).fetchall()
        )
        text = text_path.read_text(encoding="utf-8")
        return ParsedDocument(
            paper_id=paper.paper_id,
            title=paper.title,
            pdf_path=pdf_path,
            markdown_path=markdown_path,
            text_path=text_path,
            sections=sections,
            chunks=chunks,
            page_count=max((item.page_end or 0 for item in chunks), default=None),
            parser=row["parser"] or "stored",
            content_sha256=hashlib.sha256(text.encode("utf-8")).hexdigest(),
            metadata={"reused": True, "pdf_sha256": row["sha256"]},
        )

    def list_document_sections(
        self,
        paper_id: str,
        *,
        section_id: str | None = None,
        page: int | None = None,
        limit: int = 10_000,
    ) -> list[dict[str, Any]]:
        provider = getattr(self.store, "list_document_sections", None)
        if not callable(provider):
            return []
        try:
            return list(
                provider(
                    paper_id,
                    section_id=section_id,
                    page=page,
                    limit=limit,
                )
            )
        except TypeError:
            return list(provider(paper_id))

    def get_document_sections(self, paper_id: str, **kwargs: Any) -> list[dict[str, Any]]:
        return self.list_document_sections(paper_id, **kwargs)

    def list_document_resources(
        self,
        paper_id: str,
        *,
        resource_type: str | None = None,
        include_missing: bool = True,
        limit: int = 10_000,
    ) -> list[dict[str, Any]]:
        provider = getattr(self.store, "list_document_resources", None)
        if not callable(provider):
            return []
        try:
            return list(
                provider(
                    paper_id,
                    resource_type=resource_type,
                    include_missing=include_missing,
                    limit=limit,
                )
            )
        except TypeError:
            return list(provider(paper_id))

    def get_document_resources(self, paper_id: str, **kwargs: Any) -> list[dict[str, Any]]:
        return self.list_document_resources(paper_id, **kwargs)

    def _render_resources(self, raw: Any, *, markdown_path: Path) -> list[dict[str, Any]]:
        """Resolve parser references to local files without inventing assets."""
        payload = raw if isinstance(raw, dict) else {}
        resources: list[dict[str, Any]] = []
        for resource_type in ("images", "tables"):
            values = payload.get(resource_type, [])
            if not isinstance(values, (list, tuple)):
                continue
            for value in values:
                if not isinstance(value, dict):
                    continue
                item = dict(value)
                item["resource_type"] = resource_type[:-1]
                reference = str(item.get("reference", "")).strip()
                if resource_type == "images" and reference and not reference.startswith(
                    ("http://", "https://", "data:", "//")
                ):
                    candidate = (markdown_path.parent / reference).resolve()
                    try:
                        candidate.relative_to(self.artifact_root.resolve())
                    except ValueError:
                        item["status"] = "missing"
                    else:
                        item["local_path"] = str(candidate)
                        item["status"] = "available" if candidate.is_file() else "missing"
                elif resource_type == "tables":
                    item["status"] = "available" if item.get("metadata", {}).get("content") else "missing"
                resources.append(item)
        return resources

    def _path_from_row(self, row: Any, column: str) -> Path | None:
        if row is None or not row[column]:
            return None
        value = Path(row[column])
        return value if value.is_absolute() else self.root / value

    def _is_protected(self, paper_id: str) -> bool:
        protected_event_types = {
            "liked",
            "saved",
            "starred",
            "protected",
        }
        cancellation_targets = {
            "unliked": "liked",
            "unsaved": "saved",
            "unstarred": "starred",
        }
        provider = getattr(self.store, "list_feedback_events", None)
        events: list[Any] = []
        if callable(provider):
            try:
                events = provider(limit=10_000) or []
            except TypeError:
                try:
                    events = provider() or []
                except Exception:
                    events = []
            except Exception:
                events = []

        scoped = []
        for event in events:
            data = _mapping(event)
            if data is not None and str(data.get("paper_id", "")) == paper_id:
                scoped.append(data)
        if not scoped and self._has_table("feedback_events"):
            scoped = [
                _mapping(row) or {}
                for row in self.store.connection.execute(
                    """
                    SELECT event_id, event_type, payload_json
                    FROM feedback_events
                    WHERE paper_id = ?
                    """,
                    (paper_id,),
                ).fetchall()
            ]

        ordered_events = list(enumerate(scoped))

        def event_order(entry: tuple[int, dict[str, Any]]) -> tuple[int, int, int]:
            index, event = entry
            try:
                return (0, int(event.get("event_id")), index)
            except (TypeError, ValueError):
                return (1, 0, index)

        ordered_events.sort(key=event_order)
        marker_state: dict[str, bool] = {}
        protected_by_payload = False
        for _index, event in ordered_events:
            event_type = str(event.get("event_type", "")).strip().lower()
            if event_type in protected_event_types:
                if event_type == "protected":
                    protected_by_payload = True
                else:
                    marker_state[event_type] = True
            elif event_type in cancellation_targets:
                marker_state[cancellation_targets[event_type]] = False
            payload = _loads_json(event.get("payload", event.get("payload_json")), {})
            if _contains_protection_marker(payload):
                protected_by_payload = True

        if protected_by_payload or any(
            marker_state.get(event_type, False)
            for event_type in ("liked", "saved", "starred")
        ):
            return True

        for table in ("papers", "paper_artifacts"):
            if not self._has_column(table, "protected"):
                continue
            row = self.store.connection.execute(
                f"SELECT protected FROM {table} WHERE paper_id = ? LIMIT 1",
                (paper_id,),
            ).fetchone()
            if row is not None and _is_truthy(row["protected"] if hasattr(row, "keys") else row[0]):
                return True
        return False

    def _has_table(self, table: str) -> bool:
        return self.store.connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            (table,),
        ).fetchone() is not None

    def _has_column(self, table: str, column: str) -> bool:
        if not self._has_table(table):
            return False
        return any(
            row[1] == column
            for row in self.store.connection.execute(f"PRAGMA table_info({table})").fetchall()
        )

    def _remove_artifact_file(self, path: Path) -> None:
        resolved = path.resolve()
        artifact_root = self.artifact_root.resolve()
        try:
            resolved.relative_to(artifact_root)
        except ValueError as exc:
            raise OSError(f"refusing to remove path outside artifact root: {path}") from exc
        try:
            resolved.unlink()
        except FileNotFoundError:
            pass

    def _remove_artifact_directory(self, row: Any) -> None:
        """Remove parser sidecars after the three canonical files are gone."""
        paths = [self._path_from_row(row, column) for column in ("pdf_path", "markdown_path", "text_path")]
        parents = {path.parent.resolve() for path in paths if path is not None}
        if len(parents) != 1:
            return
        candidate = next(iter(parents))
        artifact_root = self.artifact_root.resolve()
        try:
            candidate.relative_to(artifact_root)
        except ValueError as exc:
            raise OSError(f"refusing to remove auxiliary path outside artifact root: {candidate}") from exc
        if candidate == artifact_root or candidate.name != safe_filename(str(row["paper_id"])):
            return
        if candidate.exists():
            shutil.rmtree(candidate)

    @staticmethod
    def _remove_empty_parent(path: Path | None) -> None:
        if path is None:
            return
        try:
            path.parent.rmdir()
        except (FileNotFoundError, OSError):
            pass

    @staticmethod
    def _write_text(path: Path, content: str) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                prefix=f".{path.name}.",
                suffix=".part",
                dir=path.parent,
                delete=False,
            ) as stream:
                temporary = Path(stream.name)
                stream.write(content)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
            temporary = None
        finally:
            if temporary is not None:
                try:
                    temporary.unlink()
                except FileNotFoundError:
                    pass

    @staticmethod
    def _read_file_bytes(path: Path) -> bytes | None:
        try:
            return path.read_bytes() if path.is_file() else None
        except OSError:
            return None

    @staticmethod
    def _restore_existing_text(path: Path, content: bytes | None) -> None:
        if content is None:
            return
        temporary: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb",
                prefix=f".{path.name}.",
                suffix=".part",
                dir=path.parent,
                delete=False,
            ) as stream:
                temporary = Path(stream.name)
                stream.write(content)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
            temporary = None
        finally:
            if temporary is not None:
                try:
                    temporary.unlink()
                except FileNotFoundError:
                    pass


def _copy_local_pdf(source: Path, destination: Path, paper_id: str) -> DownloadResult:
    destination.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    size = 0
    temporary: Path | None = None
    try:
        with source.open("rb") as source_stream, tempfile.NamedTemporaryFile(
            mode="wb",
            prefix=f".{destination.name}.",
            suffix=".part",
            dir=destination.parent,
            delete=False,
        ) as target_stream:
            temporary = Path(target_stream.name)
            while block := source_stream.read(64 * 1024):
                target_stream.write(block)
                digest.update(block)
                size += len(block)
            target_stream.flush()
            os.fsync(target_stream.fileno())
        if size == 0:
            raise OSError("local PDF is empty")
        os.replace(temporary, destination)
        temporary = None
        return DownloadResult(
            paper_id=paper_id,
            path=destination,
            sha256=digest.hexdigest(),
            size_bytes=size,
            downloaded_at=utc_now(),
            reused=False,
        )
    finally:
        if temporary is not None:
            try:
                temporary.unlink()
            except FileNotFoundError:
                pass


def _plus_days(value: str, days: int | float) -> str:
    return (_parse_time(value) + timedelta(days=days)).isoformat()


def _parse_time(value: str) -> datetime:
    normalized = value.strip()
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    parsed = datetime.fromisoformat(normalized)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _loads_json(value: str | None, default: Any) -> Any:
    if value is None:
        return default
    if not isinstance(value, str):
        return value
    try:
        return json.loads(value)
    except (TypeError, json.JSONDecodeError):
        return default


def _mapping(value: Any) -> dict[str, Any] | None:
    if isinstance(value, dict):
        return value
    if hasattr(value, "keys"):
        try:
            return {key: value[key] for key in value.keys()}
        except (KeyError, TypeError):
            return None
    return None


def _is_truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on", "protected", "retain"}
    return bool(value)


def _contains_protection_marker(value: Any) -> bool:
    if isinstance(value, dict):
        for key, item in value.items():
            normalized = str(key).strip().lower().replace("-", "_")
            if normalized in {"protected", "is_protected", "retain", "retain_artifacts"}:
                if _is_truthy(item):
                    return True
            if normalized in {"marker", "markers", "mark", "marks", "label", "labels", "value"}:
                if isinstance(item, str) and item.strip().lower() in {
                    "protected",
                    "retain",
                    "keep",
                }:
                    return True
            if _contains_protection_marker(item):
                return True
    elif isinstance(value, (list, tuple)):
        return any(_contains_protection_marker(item) for item in value)
    return False


__all__ = ["DOCUMENT_SCHEMA", "DocumentProcessingError", "DocumentService"]
