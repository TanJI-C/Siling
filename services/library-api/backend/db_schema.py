"""Single-source-of-truth SQLite DDL constants and schema installer."""

from __future__ import annotations

import sqlite3


DOCUMENT_TABLES_SCHEMA = """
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
"""

DOCUMENT_INDEX_SCHEMA = """
CREATE INDEX IF NOT EXISTS idx_paper_artifacts_status
    ON paper_artifacts(status, retain_until);
CREATE INDEX IF NOT EXISTS idx_document_sections_paper
    ON document_sections(paper_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_document_chunks_paper
    ON document_chunks(paper_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_document_resources_paper
    ON document_resources(paper_id, resource_type, ordinal);
"""

DOCUMENT_SCHEMA = DOCUMENT_TABLES_SCHEMA + DOCUMENT_INDEX_SCHEMA

ANALYSIS_SCHEMA = """
CREATE TABLE IF NOT EXISTS paper_analyses (
    analysis_id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    content_json TEXT NOT NULL,
    model TEXT,
    prompt_version TEXT NOT NULL,
    source_chunk_ids_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_paper_analyses_lookup
    ON paper_analyses(paper_id, kind, updated_at);
"""

SEARCH_SCHEMA = """
CREATE TABLE IF NOT EXISTS document_embeddings (
    chunk_id TEXT PRIMARY KEY,
    vector_json TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    dimensions INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
"""

NOTES_SCHEMA = """
CREATE TABLE IF NOT EXISTS research_notes (
    note_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    source_key TEXT UNIQUE,
    payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS research_note_revisions (
    note_id TEXT NOT NULL REFERENCES research_notes(note_id),
    revision INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    reason TEXT NOT NULL,
    PRIMARY KEY (note_id, revision)
);
CREATE TABLE IF NOT EXISTS research_note_requests (
    request_id TEXT PRIMARY KEY,
    input_hash TEXT NOT NULL,
    note_id TEXT NOT NULL REFERENCES research_notes(note_id),
    revision INTEGER NOT NULL
);
"""


def ensure_schema(conn: sqlite3.Connection, *schemas: str, commit: bool = True) -> None:
    """Execute one or more idempotent DDL scripts on ``conn``."""
    for schema in schemas:
        if schema:
            conn.executescript(schema)
    if commit:
        conn.commit()


__all__ = [
    "ANALYSIS_SCHEMA",
    "DOCUMENT_INDEX_SCHEMA",
    "DOCUMENT_SCHEMA",
    "DOCUMENT_TABLES_SCHEMA",
    "NOTES_SCHEMA",
    "SEARCH_SCHEMA",
    "ensure_schema",
]
