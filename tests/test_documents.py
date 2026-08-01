from __future__ import annotations

import hashlib
import tempfile
import unittest
from pathlib import Path
from urllib.error import HTTPError, URLError

from backend.contracts import DocumentChunk, DocumentSection
from backend.documents import (
    DownloadConfig,
    Downloader,
    DocumentProcessingError,
    DocumentService,
    ParsedContent,
    safe_filename,
)
from backend.evolution.models import FeedbackEvent, PaperRecord
from backend.evolution.store import SQLiteStore


class FakeResponse:
    status = 200

    def __init__(self, content: bytes):
        self.content = content
        self.offset = 0
        self.closed = False

    def read(self, size: int = -1) -> bytes:
        if size is None or size < 0:
            size = len(self.content) - self.offset
        block = self.content[self.offset:self.offset + size]
        self.offset += len(block)
        return block

    def close(self) -> None:
        self.closed = True


class FakeOpener:
    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls = []

    def __call__(self, request, timeout: float):
        self.calls.append((request.full_url, timeout))
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return FakeResponse(outcome)


class FakeParser:
    def __init__(self):
        self.calls = []

    def parse(self, pdf_path: Path, *, paper_id: str, title: str) -> ParsedContent:
        self.calls.append((pdf_path, paper_id, title))
        section = DocumentSection(
            section_id=f"{paper_id}:section:0",
            paper_id=paper_id,
            title="Introduction",
            level=1,
            content=f"Full text for {title}.",
            page_start=1,
            page_end=1,
            ordinal=0,
        )
        chunk = DocumentChunk(
            chunk_id=f"{paper_id}:chunk:0",
            paper_id=paper_id,
            section_id=section.section_id,
            content=section.content,
            page_start=1,
            page_end=1,
            ordinal=0,
            metadata={"source": "fake"},
        )
        text = section.content + "\n"
        return ParsedContent(
            markdown=f"# {title}\n\n## Introduction\n\n{section.content}\n",
            text=text,
            sections=(section,),
            chunks=(chunk,),
            page_count=1,
            parser="fake",
            content_sha256=hashlib.sha256(section.content.encode()).hexdigest(),
            metadata={"fake": True},
        )


def make_paper(paper_id: str, *, source: str = "arxiv") -> PaperRecord:
    return PaperRecord(
        paper_id=paper_id,
        title=f"Paper {paper_id}",
        abstract="abstract",
        source=source,
        pdf_url=f"https://example.test/{paper_id}.pdf",
    )


class DocumentServiceTests(unittest.TestCase):
    def test_download_and_process_persists_outputs_and_positions(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            opener = FakeOpener([b"fake-pdf-content"])
            parser = FakeParser()
            with SQLiteStore(root / "library.db") as store:
                service = DocumentService(
                    store,
                    root=root,
                    retention_days=7,
                    downloader=Downloader(
                        opener=opener,
                        config=DownloadConfig(max_retries=0, retry_backoff=0),
                    ),
                    parser=parser,
                )
                document = service.process(make_paper("arxiv:success"))

                self.assertTrue(document.pdf_path.is_file())
                self.assertTrue(document.markdown_path.is_file())
                self.assertTrue(document.text_path.is_file())
                self.assertEqual(document.parser, "fake")
                self.assertEqual(len(document.sections), 1)
                self.assertEqual(document.sections[0].page_start, 1)
                self.assertEqual(document.chunks[0].section_id, document.sections[0].section_id)
                self.assertEqual(opener.calls[0][0], "https://example.test/arxiv:success.pdf")

                artifact = store.connection.execute(
                    "SELECT * FROM paper_artifacts WHERE paper_id = ?",
                    ("arxiv:success",),
                ).fetchone()
                self.assertEqual(artifact["status"], "processed")
                self.assertEqual(artifact["size_bytes"], len(b"fake-pdf-content"))
                self.assertIsNotNone(artifact["retain_until"])
                self.assertEqual(
                    store.connection.execute("SELECT COUNT(*) FROM document_sections").fetchone()[0],
                    1,
                )
                self.assertEqual(
                    store.connection.execute("SELECT COUNT(*) FROM document_chunks").fetchone()[0],
                    1,
                )

    def test_retry_then_success(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            opener = FakeOpener([URLError("temporary"), b"retry-success"])
            downloader = Downloader(
                opener=opener,
                config=DownloadConfig(max_retries=2, retry_backoff=0),
            )
            result = downloader.download(
                "https://example.test/retry.pdf",
                Path(directory) / "retry.pdf",
                paper_id="arxiv:retry",
            )
            self.assertFalse(result.reused)
            self.assertEqual(len(opener.calls), 2)
            self.assertEqual(result.path.read_bytes(), b"retry-success")

    def test_process_is_idempotent_and_reuses_complete_artifact(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            opener = FakeOpener([b"same-pdf"])
            parser = FakeParser()
            with SQLiteStore(root / "library.db") as store:
                service = DocumentService(
                    store,
                    root=root,
                    downloader=Downloader(
                        opener=opener,
                        config=DownloadConfig(max_retries=0, retry_backoff=0),
                    ),
                    parser=parser,
                )
                first = service.process(make_paper("arxiv:idempotent"))
                second = service.process(make_paper("arxiv:idempotent"))
                self.assertEqual(len(opener.calls), 1)
                self.assertEqual(len(parser.calls), 1)
                self.assertTrue(second.metadata["reused"])
                self.assertEqual(first.pdf_path, second.pdf_path)

    def test_failure_is_recorded_and_partial_file_is_removed(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            error = HTTPError(
                "https://example.test/fail.pdf",
                503,
                "unavailable",
                hdrs=None,
                fp=None,
            )
            opener = FakeOpener([error, error])
            with SQLiteStore(root / "library.db") as store:
                service = DocumentService(
                    store,
                    root=root,
                    downloader=Downloader(
                        opener=opener,
                        config=DownloadConfig(max_retries=1, retry_backoff=0),
                    ),
                    parser=FakeParser(),
                )
                with self.assertRaises(DocumentProcessingError):
                    service.process(make_paper("arxiv:failed"))
                artifact = store.connection.execute(
                    "SELECT * FROM paper_artifacts WHERE paper_id = ?",
                    ("arxiv:failed",),
                ).fetchone()
                self.assertEqual(artifact["status"], "failed")
                self.assertIn("503", artifact["error"])
                self.assertEqual(list(root.rglob("*.part")), [])

    def test_cleanup_removes_expired_unmarked_arxiv_only(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            opener = FakeOpener([b"unmarked", b"saved", b"local"])
            parser = FakeParser()
            with SQLiteStore(root / "library.db") as store:
                service = DocumentService(
                    store,
                    root=root,
                    downloader=Downloader(
                        opener=opener,
                        config=DownloadConfig(max_retries=0, retry_backoff=0),
                    ),
                    parser=parser,
                )
                unmarked = make_paper("arxiv:unmarked")
                saved = make_paper("arxiv:saved")
                local = make_paper("local:paper", source="local")
                unmarked_doc = service.process(unmarked)
                saved_doc = service.process(saved)
                local_doc = service.process(local)
                store.record_feedback(FeedbackEvent(saved.paper_id, "saved"))
                old = "2020-01-01T00:00:00+00:00"
                store.connection.execute(
                    "UPDATE paper_artifacts SET retain_until = ?",
                    (old,),
                )
                store.connection.commit()

                result = service.cleanup_expired(now="2020-01-02T00:00:00+00:00")

                self.assertEqual(result["removed"], 1)
                self.assertEqual(result["protected"], 1)
                self.assertFalse(unmarked_doc.pdf_path.exists())
                self.assertTrue(saved_doc.pdf_path.exists())
                self.assertTrue(local_doc.pdf_path.exists())
                self.assertIsNotNone(store.get_paper(unmarked.paper_id))
                self.assertIsNotNone(store.get_paper(saved.paper_id))
                self.assertIsNotNone(store.get_paper(local.paper_id))
                self.assertIsNone(
                    store.connection.execute(
                        "SELECT 1 FROM paper_artifacts WHERE paper_id = ?",
                        (unmarked.paper_id,),
                    ).fetchone()
                )
                self.assertEqual(
                    store.connection.execute(
                        "SELECT COUNT(*) FROM document_sections WHERE paper_id = ?",
                        (unmarked.paper_id,),
                    ).fetchone()[0],
                    0,
                )

    def test_safe_filename_rejects_path_components(self) -> None:
        value = safe_filename("../../arxiv:123/4")
        self.assertNotIn("/", value)
        self.assertNotIn("..", value)


if __name__ == "__main__":
    unittest.main()
