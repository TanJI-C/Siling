from __future__ import annotations

import json
import hashlib
import sqlite3
import uuid
from datetime import date, datetime
from pathlib import Path
from typing import Any, Iterable, Mapping

from .models import (
    DailyReport,
    FeedbackEvent,
    MemoryItem,
    MemoryProposal,
    PaperAnnotation,
    PaperInsight,
    PaperRecord,
    Recommendation,
    StructuredPreference,
    utc_now,
)


SCHEMA = """
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS papers (
    paper_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    abstract TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    authors_json TEXT NOT NULL DEFAULT '[]',
    venue TEXT NOT NULL DEFAULT '',
    published_at TEXT,
    source TEXT NOT NULL DEFAULT 'local',
    external_id TEXT,
    doi TEXT,
    path TEXT,
    abstract_url TEXT,
    pdf_url TEXT,
    comment TEXT NOT NULL DEFAULT '',
    source_updated_at TEXT,
    ingested_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS feedback_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(paper_id)
);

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
    FOREIGN KEY (paper_id) REFERENCES papers(paper_id),
    FOREIGN KEY (section_id) REFERENCES document_sections(section_id)
);

CREATE TABLE IF NOT EXISTS profiles (
    profile_id TEXT PRIMARY KEY,
    state_json TEXT NOT NULL,
    version INTEGER NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS evolution_log (
    log_id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    old_state_json TEXT NOT NULL,
    new_state_json TEXT NOT NULL,
    changes_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recommendation_runs (
    run_id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id TEXT NOT NULL,
    candidate_count INTEGER NOT NULL,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recommendations (
    run_id INTEGER NOT NULL,
    position INTEGER NOT NULL,
    paper_id TEXT NOT NULL,
    score REAL NOT NULL,
    reasons_json TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (run_id, position),
    FOREIGN KEY (run_id) REFERENCES recommendation_runs(run_id),
    FOREIGN KEY (paper_id) REFERENCES papers(paper_id)
);

CREATE TABLE IF NOT EXISTS llm_runs (
    run_id TEXT PRIMARY KEY,
    purpose TEXT NOT NULL,
    model TEXT,
    prompt_version TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    output_json TEXT,
    status TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL,
    completed_at TEXT
);

CREATE TABLE IF NOT EXISTS memory_proposals (
    proposal_id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    source_event_id INTEGER,
    operation TEXT NOT NULL,
    memory_type TEXT NOT NULL,
    subject TEXT NOT NULL,
    predicate TEXT NOT NULL,
    value_json TEXT NOT NULL,
    scope TEXT NOT NULL,
    polarity REAL NOT NULL,
    confidence REAL NOT NULL,
    importance REAL NOT NULL,
    rationale TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '[]',
    supersedes_json TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    llm_run_id TEXT,
    merged_into TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (source_event_id) REFERENCES feedback_events(event_id),
    FOREIGN KEY (llm_run_id) REFERENCES llm_runs(run_id)
);

CREATE TABLE IF NOT EXISTS memory_items (
    memory_id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    memory_type TEXT NOT NULL,
    subject TEXT NOT NULL,
    predicate TEXT NOT NULL,
    value_json TEXT NOT NULL,
    scope TEXT NOT NULL,
    polarity REAL NOT NULL,
    confidence REAL NOT NULL,
    importance REAL NOT NULL,
    status TEXT NOT NULL,
    source_event_ids_json TEXT NOT NULL DEFAULT '[]',
    evidence_json TEXT NOT NULL DEFAULT '[]',
    valid_from TEXT,
    valid_until TEXT,
    proposal_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (proposal_id) REFERENCES memory_proposals(proposal_id)
);

CREATE TABLE IF NOT EXISTS memory_item_history (
    history_id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    change_type TEXT NOT NULL,
    state_json TEXT NOT NULL,
    proposal_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (memory_id, version),
    FOREIGN KEY (memory_id) REFERENCES memory_items(memory_id),
    FOREIGN KEY (proposal_id) REFERENCES memory_proposals(proposal_id)
);

CREATE TABLE IF NOT EXISTS daily_reports (
    report_id TEXT PRIMARY KEY,
    report_date TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'completed',
    window_days INTEGER NOT NULL DEFAULT 3,
    paper_ids_json TEXT NOT NULL DEFAULT '[]',
    report_json TEXT NOT NULL DEFAULT '{}',
    summary TEXT NOT NULL DEFAULT '',
    generated_at TEXT,
    errors_json TEXT NOT NULL DEFAULT '[]',
    error TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    run_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS prevent_daily_report_delete
BEFORE DELETE ON daily_reports
BEGIN
    SELECT RAISE(ABORT, 'daily reports cannot be deleted');
END;

CREATE TABLE IF NOT EXISTS paper_insights (
    paper_id TEXT PRIMARY KEY,
    keywords_json TEXT NOT NULL DEFAULT '[]',
    domains_json TEXT NOT NULL DEFAULT '[]',
    methods_json TEXT NOT NULL DEFAULT '[]',
    key_findings_json TEXT NOT NULL DEFAULT '[]',
    insights_json TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT 'analysis',
    model TEXT,
    source_metadata_json TEXT NOT NULL DEFAULT '{}',
    model_metadata_json TEXT NOT NULL DEFAULT '{}',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    analysis_kind TEXT NOT NULL DEFAULT 'summary',
    status TEXT NOT NULL DEFAULT 'completed',
    raw_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(paper_id)
);

CREATE TABLE IF NOT EXISTS paper_annotations (
    annotation_id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    annotation_type TEXT NOT NULL DEFAULT 'note',
    content TEXT NOT NULL DEFAULT '',
    selected_text TEXT NOT NULL DEFAULT '',
    chunk_id TEXT,
    page_start INTEGER,
    page_end INTEGER,
    label TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    FOREIGN KEY (paper_id) REFERENCES papers(paper_id)
);

CREATE TABLE IF NOT EXISTS structured_preferences (
    preference_id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'general',
    category TEXT NOT NULL DEFAULT 'general',
    preference_key TEXT NOT NULL,
    value_json TEXT NOT NULL DEFAULT 'null',
    source TEXT NOT NULL DEFAULT 'user',
    confidence REAL NOT NULL DEFAULT 1.0,
    status TEXT NOT NULL DEFAULT 'active',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (profile_id, scope, category, preference_key)
);

CREATE TABLE IF NOT EXISTS paper_glossary_terms (
    term_id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    term TEXT NOT NULL,
    normalized_term TEXT NOT NULL,
    selected_text TEXT NOT NULL DEFAULT '',
    section_id TEXT NOT NULL DEFAULT '',
    section_title TEXT NOT NULL DEFAULT '',
    context_json TEXT NOT NULL DEFAULT '{}',
    explanation_json TEXT NOT NULL DEFAULT '""',
    source_locations_json TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT 'user',
    model TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'completed',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    UNIQUE (paper_id, normalized_term, section_id),
    FOREIGN KEY (paper_id) REFERENCES papers(paper_id)
);

CREATE TABLE IF NOT EXISTS paper_workspace_states (
    paper_id TEXT PRIMARY KEY,
    state_json TEXT NOT NULL DEFAULT '{}',
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(paper_id)
);

"""


INDEX_SCHEMA = """
CREATE INDEX IF NOT EXISTS idx_paper_artifacts_status
    ON paper_artifacts(status, retain_until);
CREATE INDEX IF NOT EXISTS idx_document_sections_paper
    ON document_sections(paper_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_document_chunks_paper
    ON document_chunks(paper_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_document_resources_paper
    ON document_resources(paper_id, resource_type, ordinal);
CREATE INDEX IF NOT EXISTS idx_memory_proposals_status
    ON memory_proposals(profile_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_items_lookup
    ON memory_items(profile_id, status, memory_type, subject, predicate);
CREATE INDEX IF NOT EXISTS idx_daily_reports_date
    ON daily_reports(report_date DESC);
CREATE INDEX IF NOT EXISTS idx_daily_reports_status_date
    ON daily_reports(status, report_date DESC);
CREATE INDEX IF NOT EXISTS idx_paper_insights_status
    ON paper_insights(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_paper_annotations_lookup
    ON paper_annotations(paper_id, annotation_type, deleted_at, updated_at);
CREATE INDEX IF NOT EXISTS idx_structured_preferences_lookup
    ON structured_preferences(profile_id, scope, category, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_paper_glossary_lookup
    ON paper_glossary_terms(paper_id, normalized_term, deleted_at, updated_at);
CREATE INDEX IF NOT EXISTS idx_paper_workspace_updated
    ON paper_workspace_states(updated_at);
"""


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def _loads(value: str, default: Any) -> Any:
    try:
        return json.loads(value)
    except (TypeError, json.JSONDecodeError):
        return default


def _mapping(value: Any) -> dict[str, Any]:
    if isinstance(value, Mapping):
        return dict(value)
    if hasattr(value, "to_dict"):
        converted = value.to_dict()
        return dict(converted) if isinstance(converted, Mapping) else {}
    return {}


def _items(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, (str, bytes, Mapping)):
        return [value]
    try:
        return list(value)
    except TypeError:
        return [value]


def _strings(value: Any) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for item in _items(value):
        if item is None:
            continue
        text = str(item).strip()
        normalized = text.casefold()
        if text and normalized not in seen:
            result.append(text)
            seen.add(normalized)
    return result


def _date_string(value: str | date | datetime | None, field: str = "date") -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    text = str(value).strip()
    try:
        return date.fromisoformat(text[:10]).isoformat()
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{field} must be an ISO date") from exc


def _page_values(page: int, page_size: int) -> tuple[int, int, int]:
    normalized_page = max(1, int(page))
    normalized_size = min(100, max(1, int(page_size)))
    return normalized_page, normalized_size, (normalized_page - 1) * normalized_size


class SQLiteStore:
    def __init__(self, db_path: str | Path):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.connection = sqlite3.connect(self.db_path)
        self.connection.row_factory = sqlite3.Row
        self.connection.executescript(SCHEMA)
        self._migrate_schema()
        self.connection.executescript(INDEX_SCHEMA)

    def _migrate_schema(self) -> None:
        """Apply additive migrations without touching existing paper data."""
        migrations = {
            "paper_artifacts": {
                "source_url": "TEXT NOT NULL DEFAULT ''",
                "pdf_path": "TEXT",
                "markdown_path": "TEXT",
                "text_path": "TEXT",
                "sha256": "TEXT",
                "size_bytes": "INTEGER",
                "status": "TEXT NOT NULL DEFAULT 'unknown'",
                "parser": "TEXT",
                "downloaded_at": "TEXT",
                "processed_at": "TEXT",
                "retain_until": "TEXT",
                "error": "TEXT",
                "updated_at": "TEXT NOT NULL DEFAULT ''",
            },
            "memory_proposals": {
                "status": "TEXT NOT NULL DEFAULT 'pending'",
                "created_at": "TEXT NOT NULL DEFAULT ''",
            },
            "memory_items": {
                "status": "TEXT NOT NULL DEFAULT 'active'",
                "memory_type": "TEXT NOT NULL DEFAULT 'preference'",
                "subject": "TEXT NOT NULL DEFAULT ''",
                "predicate": "TEXT NOT NULL DEFAULT ''",
                "created_at": "TEXT NOT NULL DEFAULT ''",
            },
            "papers": {
                "abstract_url": "TEXT",
                "pdf_url": "TEXT",
                "comment": "TEXT NOT NULL DEFAULT ''",
                "source_updated_at": "TEXT",
            },
            "memory_proposals": {"merged_into": "TEXT"},
            "daily_reports": {
                "report_id": "TEXT NOT NULL DEFAULT ''",
                "status": "TEXT NOT NULL DEFAULT 'completed'",
                "report_date": "TEXT NOT NULL DEFAULT ''",
                "window_days": "INTEGER NOT NULL DEFAULT 3",
                "paper_ids_json": "TEXT NOT NULL DEFAULT '[]'",
                "report_json": "TEXT NOT NULL DEFAULT '{}'",
                "summary": "TEXT NOT NULL DEFAULT ''",
                "generated_at": "TEXT",
                "errors_json": "TEXT NOT NULL DEFAULT '[]'",
                "error": "TEXT",
                "metadata_json": "TEXT NOT NULL DEFAULT '{}'",
                "run_id": "TEXT",
                "created_at": "TEXT NOT NULL DEFAULT ''",
                "updated_at": "TEXT NOT NULL DEFAULT ''",
            },
            "paper_insights": {
                "status": "TEXT NOT NULL DEFAULT 'completed'",
                "updated_at": "TEXT NOT NULL DEFAULT ''",
                "source_metadata_json": "TEXT NOT NULL DEFAULT '{}'",
                "model_metadata_json": "TEXT NOT NULL DEFAULT '{}'",
                "metadata_json": "TEXT NOT NULL DEFAULT '{}'",
            },
            "paper_annotations": {
                "annotation_type": "TEXT NOT NULL DEFAULT 'note'",
                "deleted_at": "TEXT",
                "updated_at": "TEXT NOT NULL DEFAULT ''",
            },
            "structured_preferences": {
                "status": "TEXT NOT NULL DEFAULT 'active'",
                "updated_at": "TEXT NOT NULL DEFAULT ''",
                "metadata_json": "TEXT NOT NULL DEFAULT '{}'",
            },
        }
        changed = False
        for table, definitions in migrations.items():
            columns = {
                row["name"]
                for row in self.connection.execute(f"PRAGMA table_info({table})")
            }
            for column, definition in definitions.items():
                if column not in columns:
                    self.connection.execute(
                        f"ALTER TABLE {table} ADD COLUMN {column} {definition}"
                    )
                    changed = True
        if changed:
            self.connection.commit()
        self._migrate_daily_reports()

    def _migrate_daily_reports(self) -> None:
        """Backfill the current daily-report columns in older local databases."""
        columns = {
            row["name"]
            for row in self.connection.execute("PRAGMA table_info(daily_reports)")
        }
        legacy_mappings = {
            "report_date": ("date", "day"),
            "report_json": ("report", "data", "content"),
            "paper_ids_json": ("paper_ids", "papers_json"),
            "errors_json": ("errors",),
            "metadata_json": ("metadata",),
        }
        for target, candidates in legacy_mappings.items():
            if target not in columns:
                continue
            for candidate in candidates:
                if candidate not in columns:
                    continue
                self.connection.execute(
                    f"UPDATE daily_reports SET {target} = {candidate} "
                    f"WHERE ({target} IS NULL OR {target} IN ('', '{{}}', '[]')) "
                    f"AND {candidate} IS NOT NULL"
                )
                break

        report_rows = self.connection.execute(
            "SELECT rowid, report_json FROM daily_reports"
        ).fetchall()
        for row in report_rows:
            raw_report = row["report_json"]
            if not isinstance(raw_report, str):
                continue
            try:
                json.loads(raw_report)
            except json.JSONDecodeError:
                self.connection.execute(
                    "UPDATE daily_reports SET report_json = ? WHERE rowid = ?",
                    (_json(raw_report), row["rowid"]),
                )

        now = utc_now()
        rows = self.connection.execute(
            "SELECT rowid, report_id, generated_at, created_at, updated_at "
            "FROM daily_reports"
        ).fetchall()
        for row in rows:
            report_id = str(row["report_id"] or "").strip() or uuid.uuid4().hex
            created_at = str(row["created_at"] or row["generated_at"] or now)
            updated_at = str(row["updated_at"] or created_at)
            self.connection.execute(
                "UPDATE daily_reports SET report_id = ?, created_at = ?, updated_at = ? "
                "WHERE rowid = ?",
                (report_id, created_at, updated_at, row["rowid"]),
            )
        if rows:
            self.connection.commit()

    def close(self) -> None:
        self.connection.close()

    def __enter__(self) -> "SQLiteStore":
        return self

    def __exit__(self, _exc_type: Any, _exc: Any, _traceback: Any) -> None:
        self.close()

    def add_paper(self, paper: PaperRecord) -> None:
        now = utc_now()
        self.connection.execute(
            """
            INSERT INTO papers (
                paper_id, title, abstract, tags_json, authors_json, venue,
                published_at, source, external_id, doi, path,
                abstract_url, pdf_url, comment, source_updated_at,
                ingested_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(paper_id) DO UPDATE SET
                title=excluded.title,
                abstract=excluded.abstract,
                tags_json=excluded.tags_json,
                authors_json=excluded.authors_json,
                venue=excluded.venue,
                published_at=excluded.published_at,
                source=excluded.source,
                external_id=excluded.external_id,
                doi=excluded.doi,
                path=excluded.path,
                abstract_url=excluded.abstract_url,
                pdf_url=excluded.pdf_url,
                comment=excluded.comment,
                source_updated_at=excluded.source_updated_at,
                updated_at=excluded.updated_at
            """,
            (
                paper.paper_id,
                paper.title,
                paper.abstract,
                _json(paper.tags),
                _json(paper.authors),
                paper.venue,
                paper.published_at,
                paper.source,
                paper.external_id,
                paper.doi,
                paper.path,
                paper.abstract_url,
                paper.pdf_url,
                paper.comment,
                paper.source_updated_at,
                now,
                now,
            ),
        )
        self.connection.commit()

    def get_paper(self, paper_id: str) -> PaperRecord | None:
        row = self.connection.execute(
            "SELECT * FROM papers WHERE paper_id = ?", (paper_id,)
        ).fetchone()
        if row is None:
            return None
        return PaperRecord(
            paper_id=row["paper_id"],
            title=row["title"],
            abstract=row["abstract"],
            tags=tuple(_loads(row["tags_json"], [])),
            authors=tuple(_loads(row["authors_json"], [])),
            venue=row["venue"],
            published_at=row["published_at"],
            source=row["source"],
            external_id=row["external_id"],
            doi=row["doi"],
            path=row["path"],
            abstract_url=row["abstract_url"],
            pdf_url=row["pdf_url"],
            comment=row["comment"],
            source_updated_at=row["source_updated_at"],
        )

    def list_papers(self) -> list[PaperRecord]:
        rows = self.connection.execute(
            "SELECT paper_id FROM papers ORDER BY updated_at DESC"
        ).fetchall()
        return [paper for row in rows if (paper := self.get_paper(row["paper_id"]))]

    @staticmethod
    def _paper_date_expression(date_field: str) -> str:
        expressions = {
            "published": "substr(COALESCE(published_at, ingested_at), 1, 10)",
            "published_at": "substr(COALESCE(published_at, ingested_at), 1, 10)",
            "ingested": "substr(ingested_at, 1, 10)",
            "ingested_at": "substr(ingested_at, 1, 10)",
            "updated": "substr(updated_at, 1, 10)",
            "updated_at": "substr(updated_at, 1, 10)",
        }
        try:
            return expressions[str(date_field).lower()]
        except KeyError as exc:
            raise ValueError("date_field must be published, ingested, or updated") from exc

    def paginate_papers(
        self,
        page: int = 1,
        page_size: int = 20,
        *,
        query: str = "",
        paper_ids: Iterable[str] | None = None,
        date_from: str | date | datetime | None = None,
        date_to: str | date | datetime | None = None,
        date_field: str = "published",
        source: str | None = None,
        sort: str = "recent",
    ) -> dict[str, Any]:
        normalized_page, normalized_size, offset = _page_values(page, page_size)
        clauses = ["1 = 1"]
        params: list[Any] = []
        text = str(query or "").strip().casefold()
        if text:
            pattern = f"%{text}%"
            clauses.append(
                "(lower(title) LIKE ? OR lower(abstract) LIKE ? "
                "OR lower(tags_json) LIKE ? OR lower(authors_json) LIKE ?)"
            )
            params.extend([pattern, pattern, pattern, pattern])
        ids = _strings(paper_ids)
        if ids:
            clauses.append("paper_id IN (" + ",".join("?" for _ in ids) + ")")
            params.extend(ids)
        if source:
            clauses.append("source = ?")
            params.append(str(source))
        expression = self._paper_date_expression(date_field)
        start = _date_string(date_from, "date_from")
        end = _date_string(date_to, "date_to")
        if start is not None:
            clauses.append(f"{expression} >= ?")
            params.append(start)
        if end is not None:
            clauses.append(f"{expression} <= ?")
            params.append(end)

        sort_sql = {
            "recent": "updated_at DESC",
            "updated": "updated_at DESC",
            "published": "CASE WHEN published_at IS NULL THEN 1 ELSE 0 END, published_at DESC",
            "title": "lower(title) ASC",
            "domain": "lower(tags_json) ASC",
        }.get(str(sort).lower())
        if sort_sql is None:
            raise ValueError("sort must be recent, published, title, or domain")
        where = " AND ".join(clauses)
        total = int(
            self.connection.execute(
                f"SELECT COUNT(*) AS count FROM papers WHERE {where}", params
            ).fetchone()["count"]
        )
        rows = self.connection.execute(
            f"SELECT paper_id FROM papers WHERE {where} "
            f"ORDER BY {sort_sql}, paper_id ASC LIMIT ? OFFSET ?",
            [*params, normalized_size, offset],
        ).fetchall()
        items = [
            paper.to_dict()
            for row in rows
            if (paper := self.get_paper(row["paper_id"])) is not None
        ]
        return {
            "items": items,
            "page": normalized_page,
            "page_size": normalized_size,
            "total": total,
            "total_pages": (total + normalized_size - 1) // normalized_size,
            "has_previous": normalized_page > 1,
            "has_next": normalized_page * normalized_size < total,
        }

    def list_papers_page(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
        return self.paginate_papers(*args, **kwargs)

    def paginate_papers_by_date(
        self,
        report_date: str | date | datetime,
        page: int = 1,
        page_size: int = 20,
        *,
        date_field: str = "published",
    ) -> dict[str, Any]:
        normalized = _date_string(report_date, "report_date")
        if normalized is None:
            raise ValueError("report_date is required")
        return self.paginate_papers(
            page,
            page_size,
            date_from=normalized,
            date_to=normalized,
            date_field=date_field,
        )

    def list_papers_by_date(
        self,
        report_date: str | date | datetime,
        *,
        date_field: str = "published",
        limit: int = 1000,
    ) -> list[dict[str, Any]]:
        return self.paginate_papers_by_date(
            report_date,
            page=1,
            page_size=max(1, int(limit)),
            date_field=date_field,
        )["items"]

    def aggregate_papers_by_date(
        self,
        start_date: str | date | datetime | None = None,
        end_date: str | date | datetime | None = None,
        *,
        date_field: str = "published",
    ) -> list[dict[str, Any]]:
        expression = self._paper_date_expression(date_field)
        start = _date_string(start_date, "start_date")
        end = _date_string(end_date, "end_date")
        clauses = [f"{expression} IS NOT NULL", f"{expression} != ''"]
        params: list[Any] = []
        if start is not None:
            clauses.append(f"{expression} >= ?")
            params.append(start)
        if end is not None:
            clauses.append(f"{expression} <= ?")
            params.append(end)
        rows = self.connection.execute(
            f"SELECT paper_id, {expression} AS paper_date FROM papers "
            f"WHERE {' AND '.join(clauses)} ORDER BY paper_date DESC, paper_id ASC",
            params,
        ).fetchall()
        groups: dict[str, dict[str, Any]] = {}
        for row in rows:
            group = groups.setdefault(
                row["paper_date"],
                {"date": row["paper_date"], "count": 0, "paper_ids": []},
            )
            group["count"] += 1
            group["paper_ids"].append(row["paper_id"])
        return list(groups.values())

    def list_document_chunks(
        self,
        paper_id: str,
        *,
        page: int | None = None,
        page_size: int | None = None,
        limit: int = 10_000,
    ) -> list[dict[str, Any]]:
        """Read source-positioned chunks through the Store boundary."""
        clauses = ["paper_id = ?"]
        params: list[Any] = [str(paper_id)]
        if page is not None:
            clauses.append("page_start <= ? AND (page_end IS NULL OR page_end >= ?)")
            params.extend([int(page), int(page)])
        query = (
            "SELECT chunk_id, paper_id, section_id, content, page_start, page_end, "
            "ordinal, metadata_json FROM document_chunks WHERE "
            + " AND ".join(clauses)
            + " ORDER BY ordinal ASC, chunk_id ASC"
        )
        if page_size is None:
            params.append(max(1, min(100_000, int(limit))))
            query += " LIMIT ?"
        else:
            _page, normalized_size, offset = _page_values(page or 1, page_size)
            params.extend([normalized_size, offset])
            query += " LIMIT ? OFFSET ?"
        rows = self.connection.execute(query, params).fetchall()
        return [
            {
                "chunk_id": row["chunk_id"],
                "paper_id": row["paper_id"],
                "section_id": row["section_id"],
                "content": row["content"],
                "page_start": row["page_start"],
                "page_end": row["page_end"],
                "ordinal": row["ordinal"],
                "metadata": _loads(row["metadata_json"], {}),
            }
            for row in rows
        ]

    def get_document_chunks(self, paper_id: str, **kwargs: Any) -> list[dict[str, Any]]:
        return self.list_document_chunks(paper_id, **kwargs)

    def list_document_sections(
        self,
        paper_id: str,
        *,
        section_id: str | None = None,
        page: int | None = None,
        limit: int = 10_000,
    ) -> list[dict[str, Any]]:
        """Read the complete parsed section records through the Store boundary."""
        clauses = ["paper_id = ?"]
        params: list[Any] = [str(paper_id)]
        if section_id:
            clauses.append("section_id = ?")
            params.append(str(section_id))
        if page is not None:
            clauses.append("page_start <= ? AND (page_end IS NULL OR page_end >= ?)")
            params.extend([int(page), int(page)])
        params.append(max(1, min(100_000, int(limit))))
        rows = self.connection.execute(
            "SELECT section_id, paper_id, title, level, content, page_start, page_end, ordinal "
            "FROM document_sections WHERE "
            + " AND ".join(clauses)
            + " ORDER BY ordinal ASC, section_id ASC LIMIT ?",
            params,
        ).fetchall()
        return [
            {
                "section_id": row["section_id"],
                "paper_id": row["paper_id"],
                "title": row["title"],
                "level": row["level"],
                "content": row["content"],
                "page_start": row["page_start"],
                "page_end": row["page_end"],
                "ordinal": row["ordinal"],
            }
            for row in rows
        ]

    def get_document_sections(self, paper_id: str, **kwargs: Any) -> list[dict[str, Any]]:
        return self.list_document_sections(paper_id, **kwargs)

    def get_document_artifact(self, paper_id: str) -> dict[str, Any] | None:
        """Return artifact paths/status without exposing the SQLite row itself."""
        row = self.connection.execute(
            "SELECT * FROM paper_artifacts WHERE paper_id = ?", (str(paper_id),)
        ).fetchone()
        if row is None:
            return None
        return {key: row[key] for key in row.keys()}

    @staticmethod
    def _document_resource_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "resource_id": row["resource_id"],
            "paper_id": row["paper_id"],
            "resource_type": row["resource_type"],
            "reference": row["reference"],
            "alt_text": row["alt_text"],
            "local_path": row["local_path"],
            "section_id": row["section_id"] or None,
            "page_start": row["page_start"],
            "page_end": row["page_end"],
            "ordinal": row["ordinal"],
            "status": row["status"],
            "metadata": _loads(row["metadata_json"], {}),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def replace_document_resources(
        self,
        paper_id: str,
        resources: Iterable[Mapping[str, Any]] = (),
        *,
        commit: bool = True,
    ) -> list[dict[str, Any]]:
        """Replace parser-produced render references while keeping their provenance."""
        paper_id = str(paper_id).strip()
        if not paper_id:
            raise ValueError("paper_id is required")
        if self.get_paper(paper_id) is None:
            raise ValueError(f"unknown paper_id: {paper_id}")

        now = utc_now()
        normalized: list[dict[str, Any]] = []
        for ordinal, raw in enumerate(resources):
            item = _mapping(raw)
            resource_type = str(
                item.get("resource_type", item.get("type", ""))
            ).strip().lower()
            if resource_type not in {"image", "table"}:
                continue
            reference = str(
                item.get("reference", item.get("src", item.get("content", "")))
                or ""
            ).strip()
            if not reference:
                continue
            resource_ordinal = int(item.get("ordinal", ordinal) or ordinal)
            resource_id = str(item.get("resource_id", "")).strip()
            if not resource_id:
                digest = hashlib.sha256(
                    _json([paper_id, resource_type, reference, resource_ordinal]).encode("utf-8")
                ).hexdigest()[:24]
                resource_id = f"{paper_id}:resource:{digest}"
            section_id = str(item.get("section_id", "") or "").strip() or None
            normalized.append(
                {
                    "resource_id": resource_id,
                    "paper_id": paper_id,
                    "resource_type": resource_type,
                    "reference": reference,
                    "alt_text": str(item.get("alt_text", item.get("alt", "")) or ""),
                    "local_path": str(item.get("local_path", "") or "").strip() or None,
                    "section_id": section_id,
                    "page_start": item.get("page_start"),
                    "page_end": item.get("page_end"),
                    "ordinal": resource_ordinal,
                    "status": str(item.get("status", "missing") or "missing"),
                    "metadata": _mapping(item.get("metadata")),
                }
            )

        self.connection.execute(
            "DELETE FROM document_resources WHERE paper_id = ?", (paper_id,)
        )
        self.connection.executemany(
            """
            INSERT INTO document_resources (
                resource_id, paper_id, resource_type, reference, alt_text,
                local_path, section_id, page_start, page_end, ordinal, status,
                metadata_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    item["resource_id"],
                    item["paper_id"],
                    item["resource_type"],
                    item["reference"],
                    item["alt_text"],
                    item["local_path"],
                    item["section_id"],
                    item["page_start"],
                    item["page_end"],
                    item["ordinal"],
                    item["status"],
                    _json(item["metadata"]),
                    now,
                    now,
                )
                for item in normalized
            ],
        )
        if commit:
            self.connection.commit()
        return self.list_document_resources(paper_id)

    def list_document_resources(
        self,
        paper_id: str,
        *,
        resource_type: str | None = None,
        include_missing: bool = True,
        limit: int = 10_000,
    ) -> list[dict[str, Any]]:
        clauses = ["paper_id = ?"]
        params: list[Any] = [str(paper_id)]
        if resource_type:
            clauses.append("resource_type = ?")
            params.append(str(resource_type).strip().lower())
        if not include_missing:
            clauses.append("status = 'available'")
        params.append(max(1, min(100_000, int(limit))))
        rows = self.connection.execute(
            "SELECT * FROM document_resources WHERE "
            + " AND ".join(clauses)
            + " ORDER BY ordinal ASC, resource_id ASC LIMIT ?",
            params,
        ).fetchall()
        return [self._document_resource_dict(row) for row in rows]

    def get_document_resources(self, paper_id: str, **kwargs: Any) -> list[dict[str, Any]]:
        return self.list_document_resources(paper_id, **kwargs)

    def delete_document_resources(self, paper_id: str, *, commit: bool = True) -> int:
        cursor = self.connection.execute(
            "DELETE FROM document_resources WHERE paper_id = ?", (str(paper_id),)
        )
        if commit:
            self.connection.commit()
        return int(cursor.rowcount)

    def _glossary_dict(self, row: sqlite3.Row) -> dict[str, Any]:
        section_id = row["section_id"] or None
        section = None
        if section_id or row["section_title"]:
            section = {
                "section_id": section_id,
                "title": row["section_title"] or "",
            }
        result = {
            "term_id": row["term_id"],
            "paper_id": row["paper_id"],
            "term": row["term"],
            "normalized_term": row["normalized_term"],
            "selected_text": row["selected_text"],
            "section_id": section_id,
            "section_title": row["section_title"],
            "section": section,
            "context": _loads(row["context_json"], {}),
            "explanation": _loads(row["explanation_json"], ""),
            "definition": _loads(row["explanation_json"], ""),
            "source_locations": _loads(row["source_locations_json"], []),
            "source": row["source"],
            "model": row["model"],
            "metadata": _loads(row["metadata_json"], {}),
            "status": row["status"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "deleted_at": row["deleted_at"],
        }
        return result

    @staticmethod
    def _normalize_glossary_term(value: Any) -> str:
        return " ".join(str(value or "").split()).casefold()

    def save_glossary_term(
        self,
        paper_id: str | Mapping[str, Any],
        term: str = "",
        explanation: Any = "",
        *,
        selected_text: str | None = None,
        section_id: str | None = None,
        section_title: str = "",
        section: Any = None,
        context: Any = None,
        source_locations: Any = None,
        source: str = "user",
        model: str | None = None,
        metadata: Any = None,
        status: str = "completed",
        term_id: str | None = None,
    ) -> dict[str, Any]:
        incoming = _mapping(paper_id)
        if incoming:
            paper_id = str(incoming.get("paper_id", ""))
            term = str(incoming.get("term", incoming.get("selected_text", term)) or "")
            explanation = incoming.get(
                "explanation", incoming.get("definition", incoming.get("result", explanation))
            )
            selected_text = incoming.get("selected_text", selected_text)
            section = incoming.get("section", section)
            section_id = incoming.get("section_id", section_id)
            section_title = incoming.get("section_title", section_title)
            context = incoming.get("context", context)
            source_locations = incoming.get(
                "source_locations", incoming.get("locations", source_locations)
            )
            source = incoming.get("source", source)
            model = incoming.get("model", model)
            metadata = incoming.get("metadata", metadata)
            status = incoming.get("status", status)
            term_id = incoming.get("term_id", term_id)

        paper_id = str(paper_id).strip()
        if not paper_id:
            raise ValueError("paper_id is required")
        if self.get_paper(paper_id) is None:
            raise ValueError(f"unknown paper_id: {paper_id}")
        if not str(term or "").strip() and str(selected_text or "").strip():
            term = str(selected_text)
        term = " ".join(str(term or "").split()).strip()
        if not term:
            raise ValueError("term or selected_text is required")
        selected_text = str(selected_text if selected_text is not None else term).strip()
        if isinstance(section, Mapping):
            section_id = section.get("section_id", section_id)
            section_title = section.get("title", section.get("section_title", section_title))
        elif section is not None and not section_id:
            section_title = str(section)
        section_id = str(section_id or "").strip()
        section_title = str(section_title or "").strip()
        if section_id and not section_title:
            section_row = self.connection.execute(
                "SELECT title FROM document_sections WHERE section_id = ? AND paper_id = ?",
                (section_id, paper_id),
            ).fetchone()
            if section_row is not None:
                section_title = str(section_row["title"] or "")
        normalized_term = self._normalize_glossary_term(term)
        context = {} if context is None else context
        metadata = _mapping(metadata)
        locations: list[dict[str, Any]] = []
        for raw_location in _items(source_locations):
            location = _mapping(raw_location)
            if not location:
                continue
            location.setdefault("paper_id", paper_id)
            locations.append(location)
        if not locations:
            location = {"paper_id": paper_id}
            for key, value in (
                ("chunk_id", metadata.get("chunk_id")),
                ("page_start", metadata.get("page_start")),
                ("page_end", metadata.get("page_end")),
            ):
                if value is not None:
                    location[key] = value
            if len(location) > 1:
                locations.append(location)

        term_id = str(term_id or "").strip()
        if not term_id:
            digest = hashlib.sha256(
                _json([paper_id, normalized_term, section_id]).encode("utf-8")
            ).hexdigest()[:24]
            term_id = f"{paper_id}:term:{digest}"
        now = utc_now()
        self.connection.execute(
            """
            INSERT INTO paper_glossary_terms (
                term_id, paper_id, term, normalized_term, selected_text,
                section_id, section_title, context_json, explanation_json,
                source_locations_json, source, model, metadata_json, status,
                created_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
            ON CONFLICT(paper_id, normalized_term, section_id) DO UPDATE SET
                term_id=excluded.term_id,
                term=excluded.term,
                selected_text=excluded.selected_text,
                section_title=excluded.section_title,
                context_json=excluded.context_json,
                explanation_json=excluded.explanation_json,
                source_locations_json=excluded.source_locations_json,
                source=excluded.source,
                model=excluded.model,
                metadata_json=excluded.metadata_json,
                status=excluded.status,
                updated_at=excluded.updated_at,
                deleted_at=NULL
            """,
            (
                term_id,
                paper_id,
                term,
                normalized_term,
                selected_text,
                section_id,
                section_title,
                _json(context),
                _json(explanation),
                _json(locations),
                str(source or "user"),
                str(model).strip() if model else None,
                _json(metadata),
                str(status or "completed"),
                now,
                now,
            ),
        )
        self.connection.commit()
        row = self.connection.execute(
            "SELECT * FROM paper_glossary_terms WHERE paper_id = ? "
            "AND normalized_term = ? AND section_id = ?",
            (paper_id, normalized_term, section_id),
        ).fetchone()
        return self._glossary_dict(row) if row is not None else {}

    def upsert_glossary_term(self, paper_id: str | Mapping[str, Any], **fields: Any) -> dict[str, Any]:
        return self.save_glossary_term(paper_id, **fields)

    def get_glossary_term(
        self, term_id: str, *, paper_id: str | None = None, include_deleted: bool = False
    ) -> dict[str, Any] | None:
        clauses = ["term_id = ?"]
        params: list[Any] = [str(term_id)]
        if paper_id is not None:
            clauses.append("paper_id = ?")
            params.append(str(paper_id))
        if not include_deleted:
            clauses.append("deleted_at IS NULL")
        row = self.connection.execute(
            "SELECT * FROM paper_glossary_terms WHERE " + " AND ".join(clauses), params
        ).fetchone()
        return self._glossary_dict(row) if row is not None else None

    def list_glossary_terms(
        self,
        paper_id: str,
        *,
        query: str = "",
        section_id: str | None = None,
        include_deleted: bool = False,
        limit: int = 500,
        page: int | None = None,
        page_size: int | None = None,
    ) -> list[dict[str, Any]]:
        clauses = ["paper_id = ?"]
        params: list[Any] = [str(paper_id)]
        if not include_deleted:
            clauses.append("deleted_at IS NULL")
        if section_id:
            clauses.append("section_id = ?")
            params.append(str(section_id))
        query_text = " ".join(str(query or "").split()).casefold()
        if query_text:
            pattern = f"%{query_text}%"
            clauses.append("(normalized_term LIKE ? OR lower(term) LIKE ? OR lower(selected_text) LIKE ?)")
            params.extend([pattern, pattern, pattern])
        if page_size is None:
            params.append(max(1, min(5000, int(limit))))
            suffix = " LIMIT ?"
        else:
            _page, normalized_size, offset = _page_values(page or 1, page_size)
            params.extend([normalized_size, offset])
            suffix = " LIMIT ? OFFSET ?"
        rows = self.connection.execute(
            "SELECT * FROM paper_glossary_terms WHERE "
            + " AND ".join(clauses)
            + " ORDER BY updated_at DESC, term_id ASC"
            + suffix,
            params,
        ).fetchall()
        return [self._glossary_dict(row) for row in rows]

    def get_paper_glossary(self, paper_id: str, **kwargs: Any) -> list[dict[str, Any]]:
        return self.list_glossary_terms(paper_id, **kwargs)

    def delete_glossary_term(
        self, term_id: str, *, paper_id: str | None = None, purge: bool = False
    ) -> dict[str, Any] | None:
        current = self.get_glossary_term(term_id, paper_id=paper_id, include_deleted=True)
        if current is None:
            return None
        if purge:
            self.connection.execute(
                "DELETE FROM paper_glossary_terms WHERE term_id = ?", (str(term_id),)
            )
        else:
            now = utc_now()
            self.connection.execute(
                "UPDATE paper_glossary_terms SET status = 'deleted', deleted_at = ?, updated_at = ? "
                "WHERE term_id = ?",
                (now, now, str(term_id)),
            )
        self.connection.commit()
        return current if purge else self.get_glossary_term(term_id, include_deleted=True)

    def delete_paper_glossary(self, paper_id: str, *, commit: bool = True) -> int:
        cursor = self.connection.execute(
            "DELETE FROM paper_glossary_terms WHERE paper_id = ?", (str(paper_id),)
        )
        if commit:
            self.connection.commit()
        return int(cursor.rowcount)

    @staticmethod
    def _workspace_state_dict(row: sqlite3.Row) -> dict[str, Any]:
        value = _loads(row["state_json"], {})
        return {
            "paper_id": row["paper_id"],
            "state": value if isinstance(value, dict) else {},
            "version": int(row["version"] or 1),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def get_paper_workspace_state(self, paper_id: str) -> dict[str, Any] | None:
        row = self.connection.execute(
            "SELECT * FROM paper_workspace_states WHERE paper_id = ?",
            (str(paper_id),),
        ).fetchone()
        return self._workspace_state_dict(row) if row is not None else None

    def get_workspace_state(self, paper_id: str) -> dict[str, Any] | None:
        return self.get_paper_workspace_state(paper_id)

    def save_paper_workspace_state(
        self,
        paper_id: str | Mapping[str, Any],
        state: Mapping[str, Any] | None = None,
        *,
        version: int | None = None,
    ) -> dict[str, Any]:
        incoming = _mapping(paper_id)
        if incoming:
            paper_id = str(incoming.get("paper_id", ""))
            state = incoming.get("state", incoming.get("workspace", state))
            version = incoming.get("version", version)
        paper_id = str(paper_id).strip()
        if not paper_id:
            raise ValueError("paper_id is required")
        if self.get_paper(paper_id) is None:
            raise ValueError(f"unknown paper_id: {paper_id}")
        if not isinstance(state, Mapping):
            raise ValueError("workspace state must be an object")
        normalized = dict(state)
        serialized = _json(normalized)
        if len(serialized.encode("utf-8")) > 2_000_000:
            raise ValueError("workspace state is too large")
        current = self.get_paper_workspace_state(paper_id)
        now = utc_now()
        next_version = max(1, int(version)) if version is not None else (
            int(current["version"]) + 1 if current else 1
        )
        self.connection.execute(
            """
            INSERT INTO paper_workspace_states (
                paper_id, state_json, version, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(paper_id) DO UPDATE SET
                state_json=excluded.state_json,
                version=excluded.version,
                updated_at=excluded.updated_at
            """,
            (
                paper_id,
                serialized,
                next_version,
                current["created_at"] if current else now,
                now,
            ),
        )
        self.connection.commit()
        return self.get_paper_workspace_state(paper_id) or {
            "paper_id": paper_id,
            "state": normalized,
            "version": next_version,
            "created_at": now,
            "updated_at": now,
        }

    def save_workspace_state(
        self,
        paper_id: str | Mapping[str, Any],
        state: Mapping[str, Any] | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        return self.save_paper_workspace_state(paper_id, state, **kwargs)

    def delete_paper_workspace_state(self, paper_id: str, *, commit: bool = True) -> int:
        cursor = self.connection.execute(
            "DELETE FROM paper_workspace_states WHERE paper_id = ?", (str(paper_id),)
        )
        if commit:
            self.connection.commit()
        return int(cursor.rowcount)

    # The following methods are the application boundary for daily reading
    # state.  UI and worker code should use them instead of depending on the
    # shape of the additive tables above.
    @staticmethod
    def _string_list(value: Any) -> list[str]:
        if value is None:
            return []
        if isinstance(value, str):
            values = [value]
        elif isinstance(value, (list, tuple, set, frozenset)):
            values = list(value)
        else:
            values = [value]
        result: list[str] = []
        seen: set[str] = set()
        for item in values:
            text = str(item).strip()
            if text and text.casefold() not in seen:
                seen.add(text.casefold())
                result.append(text)
        return result

    @staticmethod
    def _row_json(row: sqlite3.Row, column: str, default: Any) -> Any:
        return _loads(row[column], default)

    def upsert_paper_insights(
        self,
        paper_id: str | PaperInsight | Mapping[str, Any],
        *,
        keywords: Any = (),
        domains: Any = (),
        methods: Any = (),
        key_findings: Any = (),
        insights: Any = (),
        source: str = "analysis",
        model: str | None = None,
        source_metadata: Any = None,
        model_metadata: Any = None,
        metadata: Any = None,
        analysis_kind: str = "summary",
        status: str = "completed",
        raw: Any = None,
    ) -> dict[str, Any]:
        incoming = _mapping(paper_id)
        if incoming:
            paper_id = incoming.get("paper_id", "")
            keywords = incoming.get("keywords", keywords)
            domains = incoming.get("domains", domains)
            methods = incoming.get("methods", methods)
            key_findings = incoming.get("key_findings", key_findings)
            insights = incoming.get("insights", insights)
            source = incoming.get("source", source)
            model = incoming.get("model", model)
            source_metadata = incoming.get("source_metadata", source_metadata)
            model_metadata = incoming.get("model_metadata", model_metadata)
            metadata = incoming.get("metadata", metadata)
            analysis_kind = incoming.get("analysis_kind", analysis_kind)
            status = incoming.get("status", status)
            raw = incoming.get("raw", raw)
        paper_id = str(paper_id).strip()
        if not paper_id:
            raise ValueError("paper_id is required")
        if self.get_paper(paper_id) is None:
            raise ValueError(f"unknown paper_id: {paper_id}")
        now = utc_now()
        payload = {
            "paper_id": paper_id,
            "keywords": self._string_list(keywords),
            "domains": self._string_list(domains),
            "methods": self._string_list(methods),
            "key_findings": self._string_list(key_findings),
            "insights": _items(insights),
            "source": str(source or "analysis"),
            "model": str(model).strip() if model else None,
            "source_metadata": _mapping(source_metadata),
            "model_metadata": _mapping(model_metadata),
            "metadata": _mapping(metadata),
            "analysis_kind": str(analysis_kind or "summary"),
            "status": str(status or "completed"),
            "raw": raw if isinstance(raw, (dict, list, str, int, float, bool)) else {},
        }
        self.connection.execute(
            """
            INSERT INTO paper_insights (
                paper_id, keywords_json, domains_json, methods_json,
                key_findings_json, insights_json, source, model,
                source_metadata_json, model_metadata_json, metadata_json,
                analysis_kind,
                status, raw_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(paper_id) DO UPDATE SET
                keywords_json=excluded.keywords_json,
                domains_json=excluded.domains_json,
                methods_json=excluded.methods_json,
                key_findings_json=excluded.key_findings_json,
                insights_json=excluded.insights_json,
                source=excluded.source,
                model=excluded.model,
                analysis_kind=excluded.analysis_kind,
                source_metadata_json=excluded.source_metadata_json,
                model_metadata_json=excluded.model_metadata_json,
                metadata_json=excluded.metadata_json,
                status=excluded.status,
                raw_json=excluded.raw_json,
                updated_at=excluded.updated_at
            """,
            (
                paper_id,
                _json(payload["keywords"]),
                _json(payload["domains"]),
                _json(payload["methods"]),
                _json(payload["key_findings"]),
                _json(payload["insights"]),
                payload["source"],
                payload["model"],
                _json(payload["source_metadata"]),
                _json(payload["model_metadata"]),
                _json(payload["metadata"]),
                payload["analysis_kind"],
                payload["status"],
                _json(payload["raw"]),
                now,
                now,
            ),
        )
        self.connection.commit()
        return self.get_paper_insights(paper_id) or payload

    def upsert_paper_insight(
        self,
        paper_id: str | PaperInsight | Mapping[str, Any],
        **fields: Any,
    ) -> dict[str, Any]:
        return self.upsert_paper_insights(paper_id, **fields)

    def get_paper_insights(self, paper_id: str) -> dict[str, Any] | None:
        row = self.connection.execute(
            "SELECT * FROM paper_insights WHERE paper_id = ?", (paper_id,)
        ).fetchone()
        if row is None:
            return None
        return {
            "paper_id": row["paper_id"],
            "keywords": _loads(row["keywords_json"], []),
            "domains": _loads(row["domains_json"], []),
            "methods": _loads(row["methods_json"], []),
            "key_findings": _loads(row["key_findings_json"], []),
            "insights": _loads(row["insights_json"], []),
            "source": row["source"],
            "model": row["model"],
            "source_metadata": _loads(row["source_metadata_json"], {}),
            "model_metadata": _loads(row["model_metadata_json"], {}),
            "metadata": _loads(row["metadata_json"], {}),
            "analysis_kind": row["analysis_kind"],
            "status": row["status"],
            "raw": _loads(row["raw_json"], {}),
            "insight_id": row["paper_id"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def list_paper_insights(
        self,
        *,
        paper_ids: Iterable[str] | None = None,
        keyword: str = "",
        domain: str = "",
        method: str = "",
        keywords: Iterable[str] | None = None,
        domains: Iterable[str] | None = None,
        methods: Iterable[str] | None = None,
        tags: Iterable[str] | None = None,
        match: str = "any",
        status: str | None = None,
        page: int = 1,
        page_size: int | None = None,
        limit: int = 1000,
    ) -> list[dict[str, Any]]:
        ids = _strings(paper_ids)
        params: list[Any] = []
        clauses = ["1 = 1"]
        if status is None:
            clauses.append("status != 'failed'")
        elif status != "all":
            clauses.append("status = ?")
            params.append(status)
        if ids:
            clauses.append("paper_id IN (" + ",".join("?" for _ in ids) + ")")
            params.extend(ids)
        rows = self.connection.execute(
            "SELECT * FROM paper_insights WHERE " + " AND ".join(clauses)
            + " ORDER BY updated_at DESC, paper_id ASC",
            params,
        ).fetchall()
        requested = {
            "keywords": _strings([*(_items(keywords) if keywords is not None else []), keyword]),
            "domains": _strings([*(_items(domains) if domains is not None else []), domain]),
            "methods": _strings([*(_items(methods) if methods is not None else []), method]),
        }
        if tags is not None and not requested["keywords"]:
            requested["keywords"] = _strings(tags)
        normalized_match = str(match or "any").lower()
        if normalized_match not in {"any", "all"}:
            raise ValueError("match must be any or all")

        def matches(values: Any, wanted: list[str]) -> bool:
            if not wanted:
                return True
            available = [str(value).casefold() for value in _items(values)]
            checks = [
                any(query.casefold() in value for value in available)
                for query in wanted
            ]
            return all(checks) if normalized_match == "all" else any(checks)

        result: list[dict[str, Any]] = []
        for row in rows:
            item = self.get_paper_insights(row["paper_id"])
            if item is None:
                continue
            if not matches(item["keywords"], requested["keywords"]):
                continue
            if not matches(item["domains"], requested["domains"]):
                continue
            if not matches(item["methods"], requested["methods"]):
                continue
            result.append(item)
        if page_size is None:
            return result[: max(1, min(10000, int(limit)))]
        normalized_page, normalized_size, offset = _page_values(page, page_size)
        return result[offset : offset + normalized_size]

    def paginate_paper_insights(
        self,
        page: int = 1,
        page_size: int = 20,
        **filters: Any,
    ) -> dict[str, Any]:
        filters.pop("page", None)
        filters.pop("page_size", None)
        filters.pop("limit", None)
        all_items = self.list_paper_insights(**filters, limit=10_000)
        normalized_page, normalized_size, offset = _page_values(page, page_size)
        items = all_items[offset : offset + normalized_size]
        total = len(all_items)
        return {
            "items": items,
            "page": normalized_page,
            "page_size": normalized_size,
            "total": total,
            "total_pages": (total + normalized_size - 1) // normalized_size,
            "has_previous": normalized_page > 1,
            "has_next": normalized_page * normalized_size < total,
        }

    def search_paper_insights(
        self,
        query: str,
        **filters: Any,
    ) -> list[dict[str, Any]]:
        terms = _strings(str(query or "").split())
        if not terms:
            return self.list_paper_insights(**filters)
        items = self.list_paper_insights(**filters, limit=10_000)
        result = []
        for item in items:
            haystack = " ".join(
                [
                    *item["keywords"],
                    *item["domains"],
                    *item["methods"],
                    *[str(value) for value in item["insights"]],
                    *[str(value) for value in item["key_findings"]],
                ]
            ).casefold()
            if all(term.casefold() in haystack for term in terms):
                result.append(item)
        return result

    def filter_paper_insights(self, **filters: Any) -> list[dict[str, Any]]:
        return self.list_paper_insights(**filters)

    def save_annotation(
        self,
        paper_id: str | PaperAnnotation | Mapping[str, Any],
        annotation_type: str = "note",
        content: str = "",
        *,
        annotation_id: str | None = None,
        selected_text: str | None = "",
        chunk_id: str | None = None,
        page_start: int | None = None,
        page_end: int | None = None,
        page: int | None = None,
        label: str = "",
        color: str = "",
        metadata: Any = None,
        **fields: Any,
    ) -> dict[str, Any]:
        incoming = _mapping(paper_id)
        if incoming:
            paper_id = incoming.get("paper_id", "")
            annotation_type = incoming.get(
                "annotation_type", incoming.get("type", annotation_type)
            )
            content = incoming.get("content", content)
            annotation_id = incoming.get("annotation_id", annotation_id)
            selected_text = incoming.get("selected_text", selected_text)
            chunk_id = incoming.get("chunk_id", chunk_id)
            page_start = incoming.get("page_start", page_start)
            page_end = incoming.get("page_end", page_end)
            page = incoming.get("page", page)
            label = incoming.get("label", label)
            color = incoming.get("color", color)
            metadata = incoming.get("metadata", metadata)
        annotation_type = fields.get("type", annotation_type)
        paper_id = str(paper_id).strip()
        if not paper_id:
            raise ValueError("paper_id is required")
        if self.get_paper(paper_id) is None:
            raise ValueError(f"unknown paper_id: {paper_id}")
        annotation_id = str(annotation_id or uuid.uuid4().hex)
        kind = str(annotation_type or "note").strip().lower()
        if kind not in {"note", "mark", "marker", "highlight", "insight"}:
            raise ValueError("annotation_type must be note, mark, marker, highlight, or insight")
        if kind == "note" and isinstance(metadata, Mapping):
            metadata_text = metadata.get("text")
            if metadata_text is not None and (
                not content or metadata.get("content") == content
            ):
                content = metadata_text
        if page is not None:
            if page_start is None:
                page_start = int(page)
            if page_end is None:
                page_end = int(page)
        now = utc_now()
        current = self.get_annotation(annotation_id)
        created_at = current.get("created_at") if current else now
        self.connection.execute(
            """
            INSERT INTO paper_annotations (
                annotation_id, paper_id, annotation_type, content, selected_text,
                chunk_id, page_start, page_end, label, color, metadata_json,
                created_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
            ON CONFLICT(annotation_id) DO UPDATE SET
                paper_id=excluded.paper_id,
                annotation_type=excluded.annotation_type,
                content=excluded.content,
                selected_text=excluded.selected_text,
                chunk_id=excluded.chunk_id,
                page_start=excluded.page_start,
                page_end=excluded.page_end,
                label=excluded.label,
                color=excluded.color,
                metadata_json=excluded.metadata_json,
                updated_at=excluded.updated_at,
                deleted_at=NULL
            """,
            (
                annotation_id,
                paper_id,
                kind,
                str(content or ""),
                str(selected_text or ""),
                str(chunk_id).strip() if chunk_id else None,
                page_start,
                page_end,
                str(label or ""),
                str(color or ""),
                _json(_mapping(metadata)),
                created_at,
                now,
            ),
        )
        self.connection.commit()
        return self.get_annotation(annotation_id) or {}

    def get_annotation(self, annotation_id: str) -> dict[str, Any] | None:
        row = self.connection.execute(
            "SELECT * FROM paper_annotations WHERE annotation_id = ?",
            (annotation_id,),
        ).fetchone()
        return self._annotation_dict(row) if row is not None else None

    def list_annotations(
        self,
        paper_id: str,
        *,
        annotation_type: str | None = None,
        page: int | None = None,
        page_start: int | None = None,
        page_end: int | None = None,
        chunk_id: str | None = None,
        include_deleted: bool = False,
        page_number: int | None = None,
        page_size: int | None = None,
        pagination_page: int = 1,
        limit: int = 500,
    ) -> list[dict[str, Any]]:
        clauses = ["paper_id = ?"]
        params: list[Any] = [paper_id]
        if annotation_type:
            clauses.append("annotation_type = ?")
            params.append(str(annotation_type).lower())
        selected_page = page if page is not None else page_number
        if selected_page is not None:
            clauses.append("page_start <= ? AND (page_end IS NULL OR page_end >= ?)")
            params.extend([int(selected_page), int(selected_page)])
        if page_start is not None:
            clauses.append("page_start >= ?")
            params.append(int(page_start))
        if page_end is not None:
            clauses.append("page_end <= ?")
            params.append(int(page_end))
        if chunk_id:
            clauses.append("chunk_id = ?")
            params.append(str(chunk_id))
        if not include_deleted:
            clauses.append("deleted_at IS NULL")
        if page_size is None:
            params.append(max(1, min(5000, int(limit))))
            query = (
                "SELECT * FROM paper_annotations WHERE "
                + " AND ".join(clauses)
                + " ORDER BY updated_at DESC, annotation_id ASC LIMIT ?"
            )
        else:
            _page, _size, offset = _page_values(pagination_page, page_size)
            params.extend([_size, offset])
            query = (
                "SELECT * FROM paper_annotations WHERE "
                + " AND ".join(clauses)
                + " ORDER BY updated_at DESC, annotation_id ASC LIMIT ? OFFSET ?"
            )
        rows = self.connection.execute(query, params).fetchall()
        return [self._annotation_dict(row) for row in rows]

    def list_paper_annotations(self, *args: Any, **kwargs: Any) -> list[dict[str, Any]]:
        return self.list_annotations(*args, **kwargs)

    def save_paper_annotation(
        self,
        paper_id: str | PaperAnnotation | Mapping[str, Any],
        **fields: Any,
    ) -> dict[str, Any]:
        return self.save_annotation(paper_id, **fields)

    def get_annotation_context(
        self,
        paper_id: str,
        *,
        limit: int = 500,
    ) -> list[dict[str, Any]]:
        return self.list_annotations(paper_id, limit=limit)

    @staticmethod
    def _annotation_dict(row: sqlite3.Row) -> dict[str, Any]:
        metadata = _loads(row["metadata_json"], {})
        result = {
            "annotation_id": row["annotation_id"],
            "paper_id": row["paper_id"],
            "type": row["annotation_type"],
            "annotation_type": row["annotation_type"],
            "content": row["content"],
            "selected_text": row["selected_text"],
            "chunk_id": row["chunk_id"],
            "page_start": row["page_start"],
            "page_end": row["page_end"],
            "page": row["page_start"] if row["page_start"] == row["page_end"] else None,
            "label": row["label"],
            "color": row["color"],
            "metadata": metadata,
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "deleted_at": row["deleted_at"],
        }
        if isinstance(metadata, Mapping):
            for key in (
                "keywords",
                "domains",
                "methods",
                "key_findings",
                "insights",
                "source",
                "model",
                "analysis_kind",
                "status",
            ):
                if key in metadata:
                    result[key] = metadata[key]
        return result

    def delete_annotation(self, annotation_id: str) -> dict[str, Any] | None:
        now = utc_now()
        self.connection.execute(
            "UPDATE paper_annotations SET deleted_at = ?, updated_at = ? WHERE annotation_id = ?",
            (now, now, annotation_id),
        )
        self.connection.commit()
        return self.get_annotation(annotation_id)

    def save_daily_report(
        self,
        report_date: str | date | datetime | DailyReport | Mapping[str, Any],
        report: Any = None,
        *,
        paper_ids: Iterable[str] = (),
        status: str = "completed",
        window_days: int = 3,
        errors: Any = (),
        metadata: Any = None,
        report_id: str | None = None,
        summary: str | None = None,
        generated_at: str | None = None,
        error: Any = None,
        run_id: str | None = None,
    ) -> dict[str, Any]:
        incoming = _mapping(report_date)
        if incoming:
            report_date = incoming.get("report_date")
            report = incoming.get("report", incoming.get("summary", report))
            paper_ids = incoming.get("paper_ids", paper_ids)
            status = incoming.get("status", status)
            window_days = incoming.get("window_days", window_days)
            errors = incoming.get("errors", errors)
            metadata = incoming.get("metadata", metadata)
            report_id = incoming.get("report_id", report_id)
            summary = incoming.get("summary", summary)
            generated_at = incoming.get("generated_at", generated_at)
            error = incoming.get("error", error)
            run_id = incoming.get("run_id", run_id)
        date_text = _date_string(report_date, "report_date")
        if date_text is None:
            raise ValueError("report_date is required")
        existing = self.get_daily_report(date_text)
        report_id = str(report_id or (existing or {}).get("report_id") or uuid.uuid4().hex)
        now = utc_now()
        ids = _strings(paper_ids)
        error_list = _items(errors) if errors not in (None, (), []) else []
        if error is not None:
            error_list = _items(error)
        meta = _mapping(metadata)
        report_value = report if isinstance(report, (dict, list, str, int, float, bool)) else {}
        if summary is None:
            if isinstance(report, str):
                summary = report
            elif isinstance(report, Mapping):
                summary = str(report.get("summary", "") or "")
            else:
                summary = (existing or {}).get("summary", "")
        generated_value = str(
            generated_at or (existing or {}).get("generated_at") or now
        )
        run_value = str(run_id or (existing or {}).get("run_id") or uuid.uuid4().hex)
        error_value = None
        if error is not None:
            error_value = error if isinstance(error, str) else _json(error)
        values = (
            report_id,
            date_text,
            str(status or "completed"),
            max(1, int(window_days)),
            _json(ids),
            _json(report_value),
            str(summary or ""),
            generated_value,
            _json(error_list),
            error_value,
            _json(meta),
            run_value,
            (existing or {}).get("created_at", now),
            now,
        )
        if existing is None:
            self.connection.execute(
                """
                INSERT INTO daily_reports (
                    report_id, report_date, status, window_days, paper_ids_json,
                    report_json, summary, generated_at, errors_json, error,
                    metadata_json, run_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                values,
            )
        else:
            self.connection.execute(
                """
                UPDATE daily_reports SET
                    report_id = ?, status = ?, window_days = ?, paper_ids_json = ?,
                    report_json = ?, summary = ?, generated_at = ?, errors_json = ?,
                    error = ?, metadata_json = ?, run_id = ?, created_at = ?, updated_at = ?
                WHERE report_date = ?
                """,
                (
                    report_id,
                    str(status or "completed"),
                    max(1, int(window_days)),
                    _json(ids),
                    _json(report_value),
                    str(summary or ""),
                    generated_value,
                    _json(error_list),
                    error_value,
                    _json(meta),
                    run_value,
                    (existing or {}).get("created_at", now),
                    now,
                    date_text,
                ),
            )
        self.connection.commit()
        return self.get_daily_report(date_text) or {}

    def save_daily_run(
        self,
        report_date: str | date | datetime | DailyReport | Mapping[str, Any],
        report: Any = None,
        **fields: Any,
    ) -> dict[str, Any]:
        return self.save_daily_report(report_date, report, **fields)

    def archive_daily_report(
        self,
        report_date: str | date | datetime | DailyReport | Mapping[str, Any],
        report: Any = None,
        **fields: Any,
    ) -> dict[str, Any]:
        return self.save_daily_report(report_date, report, **fields)

    def persist_daily_report(
        self,
        report_date: str | date | datetime | DailyReport | Mapping[str, Any],
        report: Any = None,
        **fields: Any,
    ) -> dict[str, Any]:
        return self.save_daily_report(report_date, report, **fields)

    def get_daily_report(
        self,
        report_date: str | date | datetime,
    ) -> dict[str, Any] | None:
        date_text = _date_string(report_date, "report_date")
        if date_text is None:
            raise ValueError("report_date is required")
        row = self.connection.execute(
            "SELECT * FROM daily_reports WHERE report_date = ?", (date_text,)
        ).fetchone()
        return self._daily_report_dict(row) if row is not None else None

    def get_daily_run(
        self,
        report_date: str | date | datetime,
    ) -> dict[str, Any] | None:
        return self.get_daily_report(report_date)

    def list_daily_reports(
        self,
        *,
        page: int = 1,
        page_size: int = 20,
        limit: int | None = None,
        start_date: str | date | datetime | None = None,
        end_date: str | date | datetime | None = None,
        status: str | None = None,
        from_date: str | date | datetime | None = None,
        to_date: str | date | datetime | None = None,
    ) -> dict[str, Any]:
        if limit is not None:
            page_size = max(1, min(5000, int(limit)))
        page = max(1, int(page))
        page_size = max(1, min(5000, int(page_size)))
        start_date = start_date if start_date is not None else from_date
        end_date = end_date if end_date is not None else to_date
        start = _date_string(start_date, "start_date")
        end = _date_string(end_date, "end_date")
        clauses = ["1 = 1"]
        params: list[Any] = []
        if start is not None:
            clauses.append("report_date >= ?")
            params.append(start)
        if end is not None:
            clauses.append("report_date <= ?")
            params.append(end)
        if status is not None:
            clauses.append("status = ?")
            params.append(status)
        where = " AND ".join(clauses)
        total = int(
            self.connection.execute(
                f"SELECT COUNT(*) FROM daily_reports WHERE {where}", params
            ).fetchone()[0]
        )
        rows = self.connection.execute(
            f"SELECT * FROM daily_reports WHERE {where} "
            "ORDER BY report_date DESC LIMIT ? OFFSET ?",
            [*params, page_size, (page - 1) * page_size],
        ).fetchall()
        return {
            "items": [self._daily_report_dict(row) for row in rows],
            "page": page,
            "page_size": page_size,
            "total": total,
            "total_pages": (total + page_size - 1) // page_size,
            "has_previous": page > 1,
            "has_more": page * page_size < total,
            "has_next": page * page_size < total,
        }

    @staticmethod
    def _daily_report_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "report_id": row["report_id"],
            "report_date": row["report_date"],
            "status": row["status"],
            "window_days": row["window_days"],
            "paper_ids": _loads(row["paper_ids_json"], []),
            "report": _loads(row["report_json"], {}),
            "summary": row["summary"],
            "generated_at": row["generated_at"],
            "errors": _loads(row["errors_json"], []),
            "error": _loads(row["error"], row["error"]) if row["error"] is not None else None,
            "metadata": _loads(row["metadata_json"], {}),
            "run_id": row["run_id"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def aggregate_daily_reports(
        self,
        start_date: str | date | datetime | None = None,
        end_date: str | date | datetime | None = None,
        status: str | None = None,
    ) -> list[dict[str, Any]]:
        result = self.list_daily_reports(
            page=1,
            page_size=5000,
            start_date=start_date,
            end_date=end_date,
            status=status,
        )
        items = result["items"]
        return [
            {
                "date": item["report_date"],
                "report_date": item["report_date"],
                "status": item["status"],
                "paper_count": len(item["paper_ids"]),
                "paper_ids": list(item["paper_ids"]),
                "summary": item["summary"],
                "generated_at": item["generated_at"],
                "error": item["error"],
            }
            for item in items
        ]

    def list_daily_report_dates(
        self,
        start_date: str | date | datetime | None = None,
        end_date: str | date | datetime | None = None,
    ) -> list[dict[str, Any]]:
        return self.aggregate_daily_reports(start_date, end_date)

    def paginate_daily_reports(self, **filters: Any) -> dict[str, Any]:
        return self.list_daily_reports(**filters)

    def get_daily_papers(
        self,
        report_date: str,
        *,
        page: int = 1,
        page_size: int = 20,
    ) -> dict[str, Any]:
        report = self.get_daily_report(report_date)
        if report is None:
            return {"report": None, "items": [], "page": page, "page_size": page_size, "total": 0, "has_more": False}
        all_papers = [self.get_paper(paper_id) for paper_id in report["paper_ids"]]
        items = [paper.to_dict() for paper in all_papers if paper is not None]
        offset = max(0, int(page) - 1) * max(1, int(page_size))
        page_items = items[offset : offset + max(1, int(page_size))]
        return {
            "report": report,
            "items": page_items,
            "page": max(1, int(page)),
            "page_size": max(1, int(page_size)),
            "total": len(items),
            "has_more": offset + len(page_items) < len(items),
        }

    def upsert_preference(
        self,
        *,
        profile_id: str = "default",
        scope: str = "general",
        category: str = "general",
        key: str,
        value: Any,
        source: str = "user",
        confidence: float = 1.0,
        status: str = "active",
        preference_id: str | None = None,
        metadata: Any = None,
    ) -> dict[str, Any]:
        profile_id = str(profile_id or "default")
        scope = str(scope or "general").strip()
        category = str(category or "general").strip()
        key = str(key).strip()
        if not scope or not category:
            raise ValueError("preference scope and category are required")
        if not key:
            raise ValueError("preference key is required")
        existing = self.connection.execute(
            """
            SELECT * FROM structured_preferences
            WHERE profile_id = ? AND scope = ? AND category = ? AND preference_key = ?
            """,
            (profile_id, scope, category, key),
        ).fetchone()
        identifier = str(preference_id or (existing["preference_id"] if existing else uuid.uuid4().hex))
        now = utc_now()
        self.connection.execute(
            """
            INSERT INTO structured_preferences (
                preference_id, profile_id, scope, category, preference_key,
                value_json, source, confidence, status, metadata_json,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(profile_id, scope, category, preference_key) DO UPDATE SET
                value_json=excluded.value_json,
                source=excluded.source,
                confidence=excluded.confidence,
                status=excluded.status,
                metadata_json=excluded.metadata_json,
                updated_at=excluded.updated_at
            """,
            (
                identifier,
                profile_id,
                scope,
                category,
                key,
                _json(value),
                str(source or "user"),
                max(0.0, min(1.0, float(confidence))),
                str(status or "active"),
                _json(_mapping(metadata)),
                existing["created_at"] if existing else now,
                now,
            ),
        )
        self.connection.commit()
        return self.get_preference(identifier) or {}

    def save_preference(
        self,
        scope: str | StructuredPreference | Mapping[str, Any],
        category: str | None = None,
        value: Any = None,
        *,
        key: str = "default",
        profile_id: str = "default",
        source: str = "user",
        confidence: float = 1.0,
        status: str = "active",
        preference_id: str | None = None,
        metadata: Any = None,
    ) -> dict[str, Any]:
        """Store one preference without touching accepted memory proposals."""
        incoming = _mapping(scope)
        if incoming:
            category = incoming.get("category", category)
            value = incoming.get("value", value)
            key = incoming.get("key", incoming.get("preference_key", key))
            profile_id = incoming.get("profile_id", profile_id)
            source = incoming.get("source", source)
            confidence = incoming.get("confidence", confidence)
            status = incoming.get("status", status)
            preference_id = incoming.get("preference_id", preference_id)
            metadata = incoming.get("metadata", metadata)
            scope = incoming.get("scope", "")
        if category is None:
            raise ValueError("preference category is required")
        return self.upsert_preference(
            profile_id=profile_id,
            scope=str(scope),
            category=str(category),
            key=str(key),
            value=value,
            source=source,
            confidence=confidence,
            status=status,
            preference_id=preference_id,
            metadata=metadata,
        )

    def set_preference(
        self,
        preference: StructuredPreference | Mapping[str, Any] | str,
        category: str | None = None,
        value: Any = None,
        **fields: Any,
    ) -> dict[str, Any]:
        return self.save_preference(preference, category, value, **fields)

    def get_preference(self, preference_id: str) -> dict[str, Any] | None:
        row = self.connection.execute(
            "SELECT * FROM structured_preferences WHERE preference_id = ?",
            (preference_id,),
        ).fetchone()
        return self._preference_dict(row) if row is not None else None

    def get_preference_by_key(
        self,
        scope: str,
        category: str,
        key: str = "default",
        *,
        profile_id: str = "default",
    ) -> dict[str, Any] | None:
        row = self.connection.execute(
            """
            SELECT * FROM structured_preferences
            WHERE profile_id = ? AND scope = ? AND category = ? AND preference_key = ?
            """,
            (profile_id, scope, category, key),
        ).fetchone()
        return self._preference_dict(row) if row is not None else None

    def list_preferences(
        self,
        profile_id: str = "default",
        *,
        scope: str | None = None,
        category: str | None = None,
        status: str = "active",
        limit: int = 500,
        page: int = 1,
        page_size: int | None = None,
    ) -> list[dict[str, Any]]:
        clauses = ["profile_id = ?"]
        params: list[Any] = [profile_id]
        if scope:
            clauses.append("scope = ?")
            params.append(scope)
        if category:
            clauses.append("category = ?")
            params.append(category)
        if status and status != "all":
            clauses.append("status = ?")
            params.append(status)
        if page_size is None:
            params.append(max(1, min(5000, int(limit))))
            suffix = " LIMIT ?"
        else:
            normalized_page, normalized_size, offset = _page_values(page, page_size)
            params.extend([normalized_size, offset])
            suffix = " LIMIT ? OFFSET ?"
        rows = self.connection.execute(
            "SELECT * FROM structured_preferences WHERE " + " AND ".join(clauses)
            + " ORDER BY scope, category, preference_key"
            + suffix,
            params,
        ).fetchall()
        return [self._preference_dict(row) for row in rows]

    def get_preferences(self, *args: Any, **kwargs: Any) -> list[dict[str, Any]]:
        return self.list_preferences(*args, **kwargs)

    def delete_preference(
        self,
        preference_id: str | None = None,
        *,
        profile_id: str = "default",
        scope: str | None = None,
        category: str | None = None,
    ) -> dict[str, Any]:
        """Retire structured preferences without deleting their audit row."""
        clauses = ["profile_id = ?", "status != 'deleted'"]
        params: list[Any] = [str(profile_id or "default")]
        if preference_id:
            clauses.append("preference_id = ?")
            params.append(str(preference_id))
        else:
            if scope:
                clauses.append("scope = ?")
                params.append(str(scope))
            if category:
                clauses.append("category = ?")
                params.append(str(category))
        rows = self.connection.execute(
            "SELECT preference_id FROM structured_preferences WHERE " + " AND ".join(clauses),
            params,
        ).fetchall()
        identifiers = [str(row["preference_id"]) for row in rows]
        if identifiers:
            now = utc_now()
            self.connection.executemany(
                "UPDATE structured_preferences SET status = 'deleted', updated_at = ? "
                "WHERE preference_id = ?",
                [(now, identifier) for identifier in identifiers],
            )
            self.connection.commit()
        return {"profile_id": str(profile_id or "default"), "removed": identifiers}

    @staticmethod
    def _preference_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "preference_id": row["preference_id"],
            "profile_id": row["profile_id"],
            "scope": row["scope"],
            "category": row["category"],
            "key": row["preference_key"],
            "value": _loads(row["value_json"], None),
            "source": row["source"],
            "confidence": row["confidence"],
            "status": row["status"],
            "metadata": _loads(row["metadata_json"], {}),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def record_feedback(self, event: FeedbackEvent) -> int:
        if self.get_paper(event.paper_id) is None:
            raise ValueError(f"unknown paper_id: {event.paper_id}")
        cursor = self.connection.execute(
            """
            INSERT INTO feedback_events (paper_id, event_type, payload_json, created_at)
            VALUES (?, ?, ?, ?)
            """,
            (event.paper_id, event.event_type, _json(event.payload), event.created_at),
        )
        self.connection.commit()
        return int(cursor.lastrowid)

    def list_feedback_events(self, limit: int = 100) -> list[dict[str, Any]]:
        rows = self.connection.execute(
            """
            SELECT event_id, paper_id, event_type, payload_json, created_at
            FROM feedback_events
            ORDER BY event_id DESC
            LIMIT ?
            """,
            (max(0, limit),),
        ).fetchall()
        return [
            {
                "event_id": row["event_id"],
                "paper_id": row["paper_id"],
                "event_type": row["event_type"],
                "payload": _loads(row["payload_json"], {}),
                "created_at": row["created_at"],
            }
            for row in rows
        ]

    def seen_paper_ids(self, profile_id: str = "default") -> set[str]:
        rows = self.connection.execute(
            "SELECT DISTINCT paper_id FROM feedback_events"
        ).fetchall()
        return {row["paper_id"] for row in rows}

    def load_profile(self, profile_id: str = "default") -> tuple[dict[str, Any], int]:
        row = self.connection.execute(
            "SELECT state_json, version FROM profiles WHERE profile_id = ?",
            (profile_id,),
        ).fetchone()
        if row is None:
            return {"profile_id": profile_id, "features": {}, "stats": {}}, 0
        return _loads(row["state_json"], {"profile_id": profile_id}), row["version"]

    def save_profile(self, profile_id: str, state: dict[str, Any], version: int) -> None:
        self.connection.execute(
            """
            INSERT INTO profiles (profile_id, state_json, version, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(profile_id) DO UPDATE SET
                state_json=excluded.state_json,
                version=excluded.version,
                updated_at=excluded.updated_at
            """,
            (profile_id, _json(state), version, utc_now()),
        )
        self.connection.commit()

    def log_evolution(
        self,
        profile_id: str,
        event_type: str,
        old_state: dict[str, Any],
        new_state: dict[str, Any],
        changes: dict[str, Any],
    ) -> None:
        self.connection.execute(
            """
            INSERT INTO evolution_log
              (profile_id, event_type, old_state_json, new_state_json, changes_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                profile_id,
                event_type,
                _json(old_state),
                _json(new_state),
                _json(changes),
                utc_now(),
            ),
        )
        self.connection.commit()

    def save_recommendations(
        self,
        recommendations: Iterable[Recommendation],
        profile_id: str = "default",
        config: dict[str, Any] | None = None,
    ) -> int:
        recommendations = list(recommendations)
        cursor = self.connection.execute(
            """
            INSERT INTO recommendation_runs
              (profile_id, candidate_count, config_json, created_at)
            VALUES (?, ?, ?, ?)
            """,
            (profile_id, len(recommendations), _json(config or {}), utc_now()),
        )
        run_id = int(cursor.lastrowid)
        self.connection.executemany(
            """
            INSERT INTO recommendations (run_id, position, paper_id, score, reasons_json)
            VALUES (?, ?, ?, ?, ?)
            """,
            [
                (run_id, position, item.paper_id, item.score, _json(item.reasons))
                for position, item in enumerate(recommendations, start=1)
            ],
        )
        self.connection.commit()
        return run_id

    def start_llm_run(
        self,
        purpose: str,
        model: str | None,
        prompt_version: str,
        input_hash: str,
    ) -> str:
        run_id = uuid.uuid4().hex
        self.connection.execute(
            """
            INSERT INTO llm_runs
              (run_id, purpose, model, prompt_version, input_hash, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (run_id, purpose, model, prompt_version, input_hash, "running", utc_now()),
        )
        self.connection.commit()
        return run_id

    def finish_llm_run(
        self,
        run_id: str,
        status: str,
        output: Any = None,
        error: str | None = None,
    ) -> None:
        self.connection.execute(
            """
            UPDATE llm_runs
            SET status = ?, output_json = ?, error = ?, completed_at = ?
            WHERE run_id = ?
            """,
            (status, _json(output) if output is not None else None, error, utc_now(), run_id),
        )
        self.connection.commit()

    def get_llm_run(self, run_id: str) -> dict[str, Any] | None:
        row = self.connection.execute(
            "SELECT * FROM llm_runs WHERE run_id = ?", (run_id,)
        ).fetchone()
        if row is None:
            return None
        return {
            "run_id": row["run_id"],
            "purpose": row["purpose"],
            "model": row["model"],
            "prompt_version": row["prompt_version"],
            "input_hash": row["input_hash"],
            "output": _loads(row["output_json"], None),
            "status": row["status"],
            "error": row["error"],
            "created_at": row["created_at"],
            "completed_at": row["completed_at"],
        }

    def save_memory_proposal(self, proposal: MemoryProposal) -> str:
        self.connection.execute(
            """
            INSERT INTO memory_proposals (
                proposal_id, profile_id, source_event_id, operation, memory_type,
                subject, predicate, value_json, scope, polarity, confidence,
                importance, rationale, evidence_json, supersedes_json, source,
                status, llm_run_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(proposal_id) DO NOTHING
            """,
            (
                proposal.proposal_id,
                proposal.profile_id,
                proposal.source_event_id,
                proposal.operation,
                proposal.memory_type,
                proposal.subject,
                proposal.predicate,
                _json(proposal.value),
                proposal.scope,
                proposal.polarity,
                proposal.confidence,
                proposal.importance,
                proposal.rationale,
                _json(proposal.evidence),
                _json(proposal.supersedes),
                proposal.source,
                proposal.status,
                proposal.llm_run_id,
                proposal.created_at,
                utc_now(),
            ),
        )
        self.connection.commit()
        return proposal.proposal_id

    @staticmethod
    def _row_to_proposal(row: sqlite3.Row) -> MemoryProposal:
        return MemoryProposal(
            proposal_id=row["proposal_id"],
            profile_id=row["profile_id"],
            operation=row["operation"],
            memory_type=row["memory_type"],
            subject=row["subject"],
            predicate=row["predicate"],
            value=_loads(row["value_json"], None),
            scope=row["scope"],
            polarity=float(row["polarity"]),
            confidence=float(row["confidence"]),
            importance=float(row["importance"]),
            rationale=row["rationale"],
            evidence=tuple(_loads(row["evidence_json"], [])),
            supersedes=tuple(_loads(row["supersedes_json"], [])),
            source=row["source"],
            status=row["status"],
            source_event_id=row["source_event_id"],
            llm_run_id=row["llm_run_id"],
            created_at=row["created_at"],
        )

    def get_memory_proposal(self, proposal_id: str) -> MemoryProposal | None:
        row = self.connection.execute(
            "SELECT * FROM memory_proposals WHERE proposal_id = ?", (proposal_id,)
        ).fetchone()
        return self._row_to_proposal(row) if row else None

    def list_memory_proposals(
        self,
        profile_id: str = "default",
        status: str | None = None,
        limit: int = 100,
    ) -> list[MemoryProposal]:
        if status is None:
            rows = self.connection.execute(
                """
                SELECT * FROM memory_proposals
                WHERE profile_id = ?
                ORDER BY created_at DESC
                LIMIT ?
                """,
                (profile_id, max(0, limit)),
            ).fetchall()
        else:
            rows = self.connection.execute(
                """
                SELECT * FROM memory_proposals
                WHERE profile_id = ? AND status = ?
                ORDER BY created_at DESC
                LIMIT ?
                """,
                (profile_id, status, max(0, limit)),
            ).fetchall()
        return [self._row_to_proposal(row) for row in rows]

    def count_supporting_proposals(self, proposal: MemoryProposal) -> int:
        row = self.connection.execute(
            """
            SELECT COUNT(*) AS count
            FROM memory_proposals
            WHERE profile_id = ?
              AND operation IN ('add', 'update', 'supersede')
              AND memory_type = ?
              AND subject = ?
              AND predicate = ?
              AND scope = ?
              AND value_json = ?
              AND status IN ('pending', 'applied')
              AND proposal_id != ?
            """,
            (
                proposal.profile_id,
                proposal.memory_type,
                proposal.subject,
                proposal.predicate,
                proposal.scope,
                _json(proposal.value),
                proposal.proposal_id,
            ),
        ).fetchone()
        return int(row["count"])

    def list_supporting_proposals(
        self,
        proposal: MemoryProposal,
        limit: int = 100,
    ) -> list[MemoryProposal]:
        """Return pending/applied proposals with the same normalized claim."""
        rows = self.connection.execute(
            """
            SELECT * FROM memory_proposals
            WHERE profile_id = ?
              AND operation IN ('add', 'update', 'supersede')
              AND memory_type = ?
              AND subject = ?
              AND predicate = ?
              AND scope = ?
              AND value_json = ?
              AND status IN ('pending', 'applied')
              AND proposal_id != ?
            ORDER BY created_at ASC
            LIMIT ?
            """,
            (
                proposal.profile_id,
                proposal.memory_type,
                proposal.subject,
                proposal.predicate,
                proposal.scope,
                _json(proposal.value),
                proposal.proposal_id,
                max(0, limit),
            ),
        ).fetchall()
        return [self._row_to_proposal(row) for row in rows]

    @staticmethod
    def _row_to_memory(row: sqlite3.Row) -> MemoryItem:
        return MemoryItem(
            memory_id=row["memory_id"],
            profile_id=row["profile_id"],
            memory_type=row["memory_type"],
            subject=row["subject"],
            predicate=row["predicate"],
            value=_loads(row["value_json"], None),
            scope=row["scope"],
            polarity=float(row["polarity"]),
            confidence=float(row["confidence"]),
            importance=float(row["importance"]),
            status=row["status"],
            source_event_ids=tuple(_loads(row["source_event_ids_json"], [])),
            evidence=tuple(_loads(row["evidence_json"], [])),
            valid_from=row["valid_from"],
            valid_until=row["valid_until"],
            proposal_id=row["proposal_id"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    def list_memory_items(
        self,
        profile_id: str = "default",
        status: str | None = "active",
        limit: int = 100,
    ) -> list[MemoryItem]:
        if status is None:
            rows = self.connection.execute(
                """
                SELECT * FROM memory_items
                WHERE profile_id = ?
                ORDER BY confidence * importance DESC, updated_at DESC
                LIMIT ?
                """,
                (profile_id, max(0, limit)),
            ).fetchall()
        else:
            rows = self.connection.execute(
                """
                SELECT * FROM memory_items
                WHERE profile_id = ? AND status = ?
                ORDER BY confidence * importance DESC, updated_at DESC
                LIMIT ?
                """,
                (profile_id, status, max(0, limit)),
            ).fetchall()
        return [self._row_to_memory(row) for row in rows]

    def search_memory_items(
        self,
        query: str,
        profile_id: str = "default",
        limit: int = 10,
    ) -> list[MemoryItem]:
        terms = [term.strip().lower() for term in query.split() if term.strip()]
        if not terms:
            return self.list_memory_items(profile_id=profile_id, limit=limit)
        clauses = []
        params: list[Any] = [profile_id]
        for term in terms:
            pattern = f"%{term}%"
            clauses.append(
                "(lower(subject) LIKE ? OR lower(predicate) LIKE ? OR lower(value_json) LIKE ? OR lower(evidence_json) LIKE ?)"
            )
            params.extend([pattern, pattern, pattern, pattern])
        params.append(max(0, limit))
        rows = self.connection.execute(
            f"""
            SELECT * FROM memory_items
            WHERE profile_id = ? AND status IN ('active', 'conflict')
              AND {' AND '.join(clauses)}
            ORDER BY confidence * importance DESC, updated_at DESC
            LIMIT ?
            """,
            params,
        ).fetchall()
        return [self._row_to_memory(row) for row in rows]

    def _append_memory_history(
        self,
        memory: MemoryItem,
        change_type: str,
        proposal_id: str | None,
    ) -> None:
        row = self.connection.execute(
            "SELECT COALESCE(MAX(version), 0) AS version FROM memory_item_history WHERE memory_id = ?",
            (memory.memory_id,),
        ).fetchone()
        version = int(row["version"]) + 1
        self.connection.execute(
            """
            INSERT INTO memory_item_history
              (memory_id, version, change_type, state_json, proposal_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (memory.memory_id, version, change_type, _json(memory.to_dict()), proposal_id, utc_now()),
        )

    def apply_memory_proposal(
        self,
        proposal_id: str,
        supporting_proposals: Iterable[MemoryProposal] = (),
    ) -> MemoryItem | None:
        """Apply a pending proposal atomically while preserving conflicting history."""
        proposal = self.get_memory_proposal(proposal_id)
        if proposal is None:
            raise ValueError(f"unknown proposal_id: {proposal_id}")
        if proposal.status != "pending":
            raise ValueError(f"proposal is not pending: {proposal.status}")
        if proposal.operation not in {"add", "update", "supersede", "forget"}:
            raise ValueError(f"unsupported proposal operation: {proposal.operation}")

        supporting = list(supporting_proposals)
        all_proposals = [proposal, *supporting]
        source_event_ids = tuple(dict.fromkeys(
            event_id
            for item in all_proposals
            for event_id in ([item.source_event_id] if item.source_event_id is not None else [])
        ))
        evidence = tuple(
            evidence_item
            for item in all_proposals
            for evidence_item in item.evidence
        )[-50:]
        confidence = max(item.confidence for item in all_proposals)
        importance = max(item.importance for item in all_proposals)
        now = utc_now()
        with self.connection:
            targets = list(proposal.supersedes)
            if proposal.operation == "forget" and not targets:
                rows = self.connection.execute(
                    """
                    SELECT memory_id FROM memory_items
                    WHERE profile_id = ? AND status IN ('active', 'conflict')
                      AND memory_type = ? AND subject = ? AND predicate = ? AND scope = ?
                    """,
                    (proposal.profile_id, proposal.memory_type, proposal.subject, proposal.predicate, proposal.scope),
                ).fetchall()
                targets = [row["memory_id"] for row in rows]

            for target_id in targets:
                row = self.connection.execute(
                    "SELECT * FROM memory_items WHERE memory_id = ?", (target_id,)
                ).fetchone()
                if row is None:
                    continue
                target = self._row_to_memory(row)
                new_target = MemoryItem(
                    **{**target.to_dict(), "status": "expired" if proposal.operation == "forget" else "superseded", "updated_at": now}
                )
                self.connection.execute(
                    "UPDATE memory_items SET status = ?, updated_at = ? WHERE memory_id = ?",
                    (new_target.status, now, target_id),
                )
                self._append_memory_history(new_target, new_target.status, proposal.proposal_id)

            if proposal.operation == "forget":
                self.connection.execute(
                    "UPDATE memory_proposals SET status = 'applied', updated_at = ? WHERE proposal_id = ?",
                    (now, proposal.proposal_id),
                )
                return None

            existing_row = self.connection.execute(
                """
                SELECT * FROM memory_items
                WHERE profile_id = ? AND status = 'active'
                  AND memory_type = ? AND subject = ? AND predicate = ? AND scope = ?
                ORDER BY updated_at DESC
                LIMIT 1
                """,
                (proposal.profile_id, proposal.memory_type, proposal.subject, proposal.predicate, proposal.scope),
            ).fetchone()

            if existing_row and _loads(existing_row["value_json"], None) == proposal.value:
                existing = self._row_to_memory(existing_row)
                source_event_ids = tuple(dict.fromkeys((*existing.source_event_ids, *source_event_ids)))
                evidence = tuple((list(existing.evidence) + list(evidence))[-50:])
                updated_memory = MemoryItem(
                    **{
                        **existing.to_dict(),
                        "confidence": max(existing.confidence, confidence),
                        "importance": max(existing.importance, importance),
                        "source_event_ids": list(source_event_ids),
                        "evidence": list(evidence),
                        "updated_at": now,
                    }
                )
                self.connection.execute(
                    """
                    UPDATE memory_items
                    SET confidence = ?, importance = ?, source_event_ids_json = ?, evidence_json = ?, updated_at = ?
                    WHERE memory_id = ?
                    """,
                    (
                        updated_memory.confidence,
                        updated_memory.importance,
                        _json(updated_memory.source_event_ids),
                        _json(updated_memory.evidence),
                        now,
                        existing.memory_id,
                    ),
                )
                self._append_memory_history(updated_memory, "reinforced", proposal.proposal_id)
                result = updated_memory
            else:
                if existing_row:
                    existing = self._row_to_memory(existing_row)
                    conflict_memory = MemoryItem(
                        **{**existing.to_dict(), "status": "conflict", "updated_at": now}
                    )
                    self.connection.execute(
                        "UPDATE memory_items SET status = 'conflict', updated_at = ? WHERE memory_id = ?",
                        (now, existing.memory_id),
                    )
                    self._append_memory_history(conflict_memory, "conflict", proposal.proposal_id)

                memory_id = uuid.uuid4().hex
                result = MemoryItem(
                    memory_id=memory_id,
                    profile_id=proposal.profile_id,
                    memory_type=proposal.memory_type,
                    subject=proposal.subject,
                    predicate=proposal.predicate,
                    value=proposal.value,
                    scope=proposal.scope,
                    polarity=proposal.polarity,
                    confidence=proposal.confidence,
                    importance=proposal.importance,
                    status="active",
                    source_event_ids=source_event_ids,
                    evidence=evidence,
                    valid_from=now,
                    proposal_id=proposal.proposal_id,
                    created_at=now,
                    updated_at=now,
                )
                self.connection.execute(
                    """
                    INSERT INTO memory_items (
                        memory_id, profile_id, memory_type, subject, predicate, value_json,
                        scope, polarity, confidence, importance, status, source_event_ids_json,
                        evidence_json, valid_from, valid_until, proposal_id, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        result.memory_id,
                        result.profile_id,
                        result.memory_type,
                        result.subject,
                        result.predicate,
                        _json(result.value),
                        result.scope,
                        result.polarity,
                    result.confidence,
                    result.importance,
                        result.status,
                        _json(result.source_event_ids),
                        _json(result.evidence),
                        result.valid_from,
                        result.valid_until,
                        result.proposal_id,
                        result.created_at,
                        result.updated_at,
                    ),
                )
                self._append_memory_history(result, "created", proposal.proposal_id)

            self.connection.execute(
                "UPDATE memory_proposals SET status = 'applied', updated_at = ? WHERE proposal_id = ?",
                (now, proposal.proposal_id),
            )
            return result

    def reject_memory_proposal(self, proposal_id: str, reason: str = "") -> None:
        self.connection.execute(
            """
            UPDATE memory_proposals
            SET status = 'rejected', rationale = CASE WHEN ? = '' THEN rationale ELSE ? END, updated_at = ?
            WHERE proposal_id = ? AND status = 'pending'
            """,
            (reason, reason, utc_now(), proposal_id),
        )
        self.connection.commit()

    def merge_memory_proposal(
        self,
        proposal_id: str,
        merged_into: str,
        reason: str = "",
    ) -> bool:
        """Close a duplicate pending proposal while retaining its audit trail."""
        now = utc_now()
        cursor = self.connection.execute(
            """
            UPDATE memory_proposals
            SET status = 'merged', merged_into = ?,
                rationale = CASE WHEN ? = '' THEN rationale ELSE ? END,
                updated_at = ?
            WHERE proposal_id = ? AND status = 'pending'
            """,
            (merged_into, reason, reason, now, proposal_id),
        )
        self.connection.commit()
        return cursor.rowcount == 1

    def memory_history(self, memory_id: str, limit: int = 50) -> list[dict[str, Any]]:
        rows = self.connection.execute(
            """
            SELECT version, change_type, state_json, proposal_id, created_at
            FROM memory_item_history
            WHERE memory_id = ?
            ORDER BY version DESC
            LIMIT ?
            """,
            (memory_id, max(0, limit)),
        ).fetchall()
        return [
            {
                "version": row["version"],
                "change_type": row["change_type"],
                "state": _loads(row["state_json"], {}),
                "proposal_id": row["proposal_id"],
                "created_at": row["created_at"],
            }
            for row in rows
        ]
