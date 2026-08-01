from __future__ import annotations

import json
import sqlite3
import uuid
from pathlib import Path
from typing import Any, Iterable

from .models import (
    FeedbackEvent,
    MemoryItem,
    MemoryProposal,
    PaperRecord,
    Recommendation,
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

CREATE INDEX IF NOT EXISTS idx_paper_artifacts_status
    ON paper_artifacts(status, retain_until);
CREATE INDEX IF NOT EXISTS idx_document_sections_paper
    ON document_sections(paper_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_document_chunks_paper
    ON document_chunks(paper_id, ordinal);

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

CREATE INDEX IF NOT EXISTS idx_memory_proposals_status
    ON memory_proposals(profile_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_items_lookup
    ON memory_items(profile_id, status, memory_type, subject, predicate);
"""


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def _loads(value: str, default: Any) -> Any:
    try:
        return json.loads(value)
    except (TypeError, json.JSONDecodeError):
        return default


class SQLiteStore:
    def __init__(self, db_path: str | Path):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.connection = sqlite3.connect(self.db_path)
        self.connection.row_factory = sqlite3.Row
        self.connection.executescript(SCHEMA)
        self._migrate_schema()

    def _migrate_schema(self) -> None:
        """Apply additive migrations without touching existing paper data."""
        migrations = {
            "papers": {
                "abstract_url": "TEXT",
                "pdf_url": "TEXT",
                "comment": "TEXT NOT NULL DEFAULT ''",
                "source_updated_at": "TEXT",
            },
            "memory_proposals": {"merged_into": "TEXT"},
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
