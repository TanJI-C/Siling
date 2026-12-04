from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from backend.contracts import DocumentChunk, ParsedDocument, SearchQuery
from backend.evolution.models import PaperRecord
from backend.evolution.store import SQLiteStore
from backend.search import (
    DeterministicEmbeddingProvider,
    LibrarySearchService,
)


class CountingProvider:
    provider = "test"
    model = "test-v1"
    dimensions = 4

    def __init__(self) -> None:
        self.calls: list[str] = []

    def embed(self, text: str) -> list[float]:
        self.calls.append(text)
        lowered = text.casefold()
        return [
            float("database" in lowered),
            float("vector" in lowered or "index" in lowered),
            float("join" in lowered or "optimizer" in lowered),
            float("storage" in lowered),
        ]


class FailingProvider:
    provider = "failing"
    model = "test-v1"

    def embed(self, _text: str) -> list[float]:
        raise RuntimeError("temporary embedding failure")


def parsed_document(paper_id: str, chunks: list[DocumentChunk]) -> ParsedDocument:
    return ParsedDocument(
        paper_id=paper_id,
        title="Database Indexing Paper",
        pdf_path=Path("paper.pdf"),
        markdown_path=Path("paper.md"),
        text_path=Path("paper.txt"),
        sections=(),
        chunks=tuple(chunks),
        page_count=12,
        parser="test",
        content_sha256="test-sha",
    )


class SearchTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.store = SQLiteStore(Path(self.directory.name) / "library.db")
        self.store.add_paper(
            PaperRecord(
                paper_id="arxiv:1",
                title="Vector Indexing for Databases",
                abstract="The abstract intentionally omits the important implementation phrase.",
                source="arxiv",
                path="data/paper.pdf",
            )
        )
        self.store.add_paper(
            PaperRecord(
                paper_id="arxiv:2",
                title="Join Optimization",
                abstract="A second abstract.",
                source="arxiv",
            )
        )
        # SQLiteStore owns the shared schema; clear the table before inserting
        # fixture chunks so this test stays compatible with schema migrations.
        self.store.connection.execute("DELETE FROM document_chunks")
        self.store.connection.execute("DELETE FROM document_sections")
        self.store.connection.executemany(
            """
            INSERT INTO document_sections
                (section_id, paper_id, title, level, content, page_start, page_end, ordinal)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                ("arxiv:1-sec-method", "arxiv:1", "Method", 2, "", 4, 5, 1),
                ("arxiv:1-sec-eval", "arxiv:1", "Evaluation", 2, "", 9, 10, 2),
                ("arxiv:2-sec-method", "arxiv:2", "Method", 2, "", 3, 3, 1),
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
                    "chunk-1",
                    "arxiv:1",
                    "arxiv:1-sec-method",
                    "## Method\nThe paper introduces a disk-aware vector index layout for database storage.",
                    4,
                    5,
                    1,
                    json.dumps({"format": "markdown"}),
                ),
                (
                    "chunk-2",
                    "arxiv:1",
                    "arxiv:1-sec-eval",
                    "## Evaluation\nThe vector index improves retrieval latency on large collections.",
                    9,
                    10,
                    2,
                    json.dumps({"format": "markdown"}),
                ),
                (
                    "chunk-3",
                    "arxiv:2",
                    "arxiv:2-sec-method",
                    "## Optimizer\nJoin ordering and query optimizer decisions are evaluated.",
                    3,
                    3,
                    1,
                    json.dumps({"format": "markdown"}),
                ),
            ],
        )
        self.store.connection.commit()

    def tearDown(self) -> None:
        self.store.close()
        self.directory.cleanup()

    def test_keyword_search_uses_markdown_chunks_and_returns_citations(self) -> None:
        service = LibrarySearchService(self.store)
        hits = service.search(SearchQuery("disk-aware vector index layout", mode="keyword"))

        self.assertEqual(hits[0].chunk_id, "chunk-1")
        self.assertEqual(hits[0].paper_id, "arxiv:1")
        self.assertEqual((hits[0].page_start, hits[0].page_end), (4, 5))
        self.assertEqual(hits[0].source, "arxiv")
        self.assertIn("vector index layout", hits[0].snippet)
        self.assertNotEqual(hits[0].snippet, self.store.get_paper("arxiv:1").abstract)

    def test_keyword_ranking_uses_phrase_and_query_coverage(self) -> None:
        self.store.connection.execute(
            """
            INSERT INTO document_chunks
                (chunk_id, paper_id, section_id, content, page_start, page_end, ordinal, metadata_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "chunk-repeated-vector",
                "arxiv:2",
                "arxiv:2-sec-method",
                ("vector " * 80) + "representation only.",
                11,
                11,
                4,
                json.dumps({"format": "markdown"}),
            ),
        )
        self.store.connection.commit()

        service = LibrarySearchService(self.store)
        hits = service.search(SearchQuery("vector index layout", mode="keyword", limit=10))

        self.assertEqual(hits[0].chunk_id, "chunk-1")
        self.assertIn("phrase", hits[0].signals)
        self.assertIn("coverage:3/3", hits[0].signals)
        self.assertIn("tf-saturated", hits[0].signals)
        self.assertIn("length-normalized", hits[0].signals)
        repeated = next(hit for hit in hits if hit.chunk_id == "chunk-repeated-vector")
        self.assertIn("coverage:1/3", repeated.signals)
        self.assertLess(repeated.score, hits[0].score)

    def test_keyword_ranking_weights_paper_and_section_titles(self) -> None:
        self.store.connection.execute(
            """
            INSERT INTO document_sections
                (section_id, paper_id, title, level, content, page_start, page_end, ordinal)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "arxiv:1-sec-architecture",
                "arxiv:1",
                "Index Architecture",
                2,
                "",
                12,
                12,
                3,
            ),
        )
        self.store.connection.execute(
            """
            INSERT INTO document_chunks
                (chunk_id, paper_id, section_id, content, page_start, page_end, ordinal, metadata_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "chunk-section-title",
                "arxiv:1",
                "arxiv:1-sec-architecture",
                "The implementation stores records efficiently.",
                12,
                12,
                3,
                json.dumps({"format": "markdown"}),
            ),
        )
        self.store.connection.commit()

        service = LibrarySearchService(self.store)
        title_hits = service.search(SearchQuery("join optimization", mode="keyword"))
        section_hits = service.search(SearchQuery("index architecture", mode="keyword"))

        self.assertEqual(title_hits[0].chunk_id, "chunk-3")
        self.assertIn("title", title_hits[0].signals)
        self.assertIn("phrase", title_hits[0].signals)
        self.assertEqual(section_hits[0].chunk_id, "chunk-section-title")
        self.assertIn("section", section_hits[0].signals)
        self.assertIn("coverage:2/2", section_hits[0].signals)

    def test_keyword_search_supports_chinese_token_coverage(self) -> None:
        self.store.connection.executemany(
            """
            INSERT INTO document_chunks
                (chunk_id, paper_id, section_id, content, page_start, page_end, ordinal, metadata_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    "chunk-chinese-full",
                    "arxiv:1",
                    "arxiv:1-sec-method",
                    "数据库索引支持快速查询。",
                    13,
                    13,
                    4,
                    json.dumps({"format": "markdown"}),
                ),
                (
                    "chunk-chinese-partial",
                    "arxiv:1",
                    "arxiv:1-sec-method",
                    "数据库系统保存查询结果。",
                    14,
                    14,
                    5,
                    json.dumps({"format": "markdown"}),
                ),
            ],
        )
        self.store.connection.commit()

        service = LibrarySearchService(self.store)
        hits = service.search(SearchQuery("数据库 索引", mode="keyword"))

        self.assertEqual(hits[0].chunk_id, "chunk-chinese-full")
        self.assertIn("coverage:2/2", hits[0].signals)
        self.assertIn("content", hits[0].signals)

    def test_semantic_search_persists_and_reuses_deterministic_vectors(self) -> None:
        provider = DeterministicEmbeddingProvider(dimensions=32)
        service = LibrarySearchService(self.store, provider)

        hits = service.search(SearchQuery("vector index storage", mode="semantic", limit=2))
        self.assertTrue(hits)
        self.assertEqual(hits[0].chunk_id, "chunk-1")
        row = self.store.connection.execute(
            "SELECT provider, model, dimensions, vector_json FROM document_embeddings WHERE chunk_id = ?",
            ("chunk-1",),
        ).fetchone()
        self.assertIsNotNone(row)
        self.assertEqual((row["provider"], row["model"], row["dimensions"]), ("deterministic", "hash-v1", 32))
        self.assertEqual(len(json.loads(row["vector_json"])), 32)
        vector_count = self.store.connection.execute(
            "SELECT COUNT(*) FROM document_embeddings"
        ).fetchone()[0]
        self.assertEqual(vector_count, 3)

        second = service.search(SearchQuery("vector index storage", mode="semantic", limit=2))
        self.assertEqual([hit.chunk_id for hit in second], [hit.chunk_id for hit in hits])
        self.assertEqual(
            self.store.connection.execute("SELECT COUNT(*) FROM document_embeddings").fetchone()[0],
            3,
        )

    def test_hybrid_deduplicates_chunk_and_keeps_both_signals(self) -> None:
        service = LibrarySearchService(
            self.store, DeterministicEmbeddingProvider(dimensions=32)
        )
        hits = service.search(SearchQuery("vector index", mode="hybrid", limit=10))

        keys = [(hit.paper_id, hit.chunk_id) for hit in hits]
        self.assertEqual(len(keys), len(set(keys)))
        chunk_one = next(hit for hit in hits if hit.chunk_id == "chunk-1")
        self.assertEqual(chunk_one.signals, ("keyword", "semantic"))
        self.assertGreater(chunk_one.score, 0.0)

    def test_index_document_is_idempotent_and_rebuilds_explicitly(self) -> None:
        provider = CountingProvider()
        service = LibrarySearchService(self.store, provider)
        chunks = [
            DocumentChunk(
                chunk_id="chunk-1",
                paper_id="arxiv:1",
                content="The paper introduces a vector index for database storage.",
                page_start=4,
                page_end=5,
                ordinal=1,
            ),
            DocumentChunk(
                chunk_id="chunk-2",
                paper_id="arxiv:1",
                content="The vector index improves retrieval latency.",
                page_start=9,
                page_end=10,
                ordinal=2,
            ),
        ]
        document = parsed_document("arxiv:1", chunks)

        first = service.index_document(document)
        second = service.index_document(document)
        self.assertEqual(first["indexed"], 2)
        self.assertEqual(second["reused"], 2)
        self.assertEqual(len(provider.calls), 2)
        self.assertEqual(
            self.store.connection.execute("SELECT COUNT(*) FROM document_embeddings").fetchone()[0],
            2,
        )

        rebuilt = service.rebuild()
        self.assertEqual(rebuilt["indexed"], 3)
        self.assertEqual(len(provider.calls), 5)

    def test_empty_content_and_embedding_errors_are_stable(self) -> None:
        service = LibrarySearchService(self.store, FailingProvider())
        self.assertEqual(service.search(SearchQuery("", mode="keyword")), [])
        self.assertEqual(service.search(SearchQuery("vector", mode="semantic")), [])
        hybrid = service.search(SearchQuery("vector", mode="hybrid"))
        self.assertTrue(hybrid)
        self.assertEqual(hybrid[0].signals, ("keyword",))

    def test_empty_document_library_returns_empty_results(self) -> None:
        self.store.connection.execute("DELETE FROM document_chunks")
        self.store.connection.commit()
        service = LibrarySearchService(self.store)
        self.assertEqual(service.search(SearchQuery("anything", mode="keyword")), [])
        self.assertEqual(service.search(SearchQuery("anything", mode="semantic")), [])
        self.assertEqual(service.rebuild()["indexed"], 0)


if __name__ == "__main__":
    unittest.main()
