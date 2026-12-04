from __future__ import annotations

import hashlib
import tempfile
import unittest
from pathlib import Path
from urllib.error import URLError

from backend.contracts import DocumentChunk, DocumentSection
from backend.documents import (
    DownloadConfig,
    Downloader,
    DocumentProcessingError,
    DocumentService,
    ParsedContent,
)
from backend.evolution.models import FeedbackEvent, PaperRecord
from backend.evolution.store import SQLiteStore


class Response:
    status = 200

    def __init__(self, content: bytes):
        self.content = content
        self.offset = 0

    def read(self, size: int = -1) -> bytes:
        if size < 0:
            size = len(self.content) - self.offset
        block = self.content[self.offset : self.offset + size]
        self.offset += len(block)
        return block

    def close(self) -> None:
        pass


class Opener:
    def __init__(self, outcomes):
        self.outcomes = list(outcomes)

    def __call__(self, request, timeout: float):
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return Response(outcome)


class Parser:
    def __init__(self, *, error: Exception | None = None, label: str = "parsed"):
        self.error = error
        self.label = label

    def parse(self, pdf_path: Path, *, paper_id: str, title: str) -> ParsedContent:
        if self.error is not None:
            raise self.error
        section = DocumentSection(
            section_id=f"{paper_id}:section:0",
            paper_id=paper_id,
            title="Introduction",
            level=1,
            content=f"{self.label} content",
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
            metadata={},
        )
        return ParsedContent(
            markdown=f"# {title}\n\n{section.content}\n",
            text=section.content + "\n",
            sections=(section,),
            chunks=(chunk,),
            page_count=1,
            parser=self.label,
            content_sha256=hashlib.sha256(section.content.encode()).hexdigest(),
            metadata={},
        )


def paper(paper_id: str) -> PaperRecord:
    return PaperRecord(
        paper_id=paper_id,
        title=f"Paper {paper_id}",
        abstract="abstract",
        source="arxiv",
        pdf_url=f"https://example.test/{paper_id}.pdf",
    )


class DocumentRetentionTests(unittest.TestCase):
    def test_parse_failure_keeps_downloaded_pdf_and_existing_parsed_outputs(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with SQLiteStore(root / "library.db") as store:
                service = DocumentService(
                    store,
                    root=root,
                    downloader=Downloader(
                        opener=Opener([b"original-pdf"]),
                        config=DownloadConfig(max_retries=0, retry_backoff=0),
                    ),
                    parser=Parser(label="original"),
                )
                first = service.process(paper("arxiv:keep"))
                old_markdown = first.markdown_path.read_text(encoding="utf-8")
                old_text = first.text_path.read_text(encoding="utf-8")

                failing = DocumentService(
                    store,
                    root=root,
                    downloader=Downloader(
                        opener=Opener([b"replacement-pdf"]),
                        config=DownloadConfig(max_retries=0, retry_backoff=0),
                    ),
                    parser=Parser(error=RuntimeError("parser unavailable")),
                )
                with self.assertRaises(DocumentProcessingError):
                    failing.process(paper("arxiv:keep"), force=True)

                artifact = store.connection.execute(
                    "SELECT * FROM paper_artifacts WHERE paper_id = ?",
                    ("arxiv:keep",),
                ).fetchone()
                self.assertEqual(artifact["status"], "failed")
                self.assertIn("parser unavailable", artifact["error"])
                self.assertTrue(first.pdf_path.is_file())
                self.assertTrue(first.markdown_path.is_file())
                self.assertTrue(first.text_path.is_file())
                self.assertEqual(first.markdown_path.read_text(encoding="utf-8"), old_markdown)
                self.assertEqual(first.text_path.read_text(encoding="utf-8"), old_text)
                self.assertEqual(
                    store.connection.execute(
                        "SELECT COUNT(*) FROM document_chunks WHERE paper_id = ?",
                        ("arxiv:keep",),
                    ).fetchone()[0],
                    1,
                )

    def test_download_failure_does_not_drop_previous_pdf(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with SQLiteStore(root / "library.db") as store:
                service = DocumentService(
                    store,
                    root=root,
                    downloader=Downloader(
                        opener=Opener([b"stable-pdf"]),
                        config=DownloadConfig(max_retries=0, retry_backoff=0),
                    ),
                    parser=Parser(),
                )
                first = service.process(paper("arxiv:download"))
                original = first.pdf_path.read_bytes()

                failing = DocumentService(
                    store,
                    root=root,
                    downloader=Downloader(
                        opener=Opener([URLError("network down")]),
                        config=DownloadConfig(max_retries=0, retry_backoff=0),
                    ),
                    parser=Parser(),
                )
                with self.assertRaises(DocumentProcessingError):
                    failing.process(paper("arxiv:download"), force=True)

                self.assertEqual(first.pdf_path.read_bytes(), original)
                artifact = store.connection.execute(
                    "SELECT pdf_path, status FROM paper_artifacts WHERE paper_id = ?",
                    ("arxiv:download",),
                ).fetchone()
                self.assertEqual(Path(artifact["pdf_path"]), first.pdf_path)
                self.assertEqual(artifact["status"], "failed")

    def test_protected_event_and_protected_payload_skip_expired_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with SQLiteStore(root / "library.db") as store:
                service = DocumentService(
                    store,
                    root=root,
                    downloader=Downloader(
                        opener=Opener([b"protected-one", b"protected-two", b"remove-me"]),
                        config=DownloadConfig(max_retries=0, retry_backoff=0),
                    ),
                    parser=Parser(),
                )
                protected_event = service.process(paper("arxiv:event"))
                protected_payload = service.process(paper("arxiv:payload"))
                removable = service.process(paper("arxiv:remove"))
                store.record_feedback(FeedbackEvent("arxiv:event", "protected"))
                store.record_feedback(
                    FeedbackEvent("arxiv:payload", "annotation", {"marker": "protected"})
                )
                store.connection.execute(
                    "UPDATE paper_artifacts SET retain_until = ?",
                    ("2020-01-01T00:00:00+00:00",),
                )
                store.connection.commit()

                result = service.cleanup_expired(now="2020-01-02T00:00:00+00:00")

                self.assertEqual(result["removed"], 1)
                self.assertEqual(result["protected"], 2)
                self.assertTrue(protected_event.pdf_path.exists())
                self.assertTrue(protected_payload.pdf_path.exists())
                self.assertFalse(removable.pdf_path.exists())

    def test_zero_day_setting_still_has_a_minimum_retention_window(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with SQLiteStore(root / "library.db") as store:
                service = DocumentService(
                    store,
                    root=root,
                    retention_days=0,
                    downloader=Downloader(
                        opener=Opener([b"fresh-pdf"]),
                        config=DownloadConfig(max_retries=0, retry_backoff=0),
                    ),
                    parser=Parser(),
                )
                document = service.process(paper("arxiv:fresh"))
                artifact = store.connection.execute(
                    "SELECT downloaded_at, retain_until FROM paper_artifacts WHERE paper_id = ?",
                    ("arxiv:fresh",),
                ).fetchone()
                result = service.cleanup_expired(now=artifact["downloaded_at"])

                self.assertEqual(service.retention_days, 1.0)
                self.assertEqual(result["removed"], 0)
                self.assertEqual(result["not_expired"], 1)
                self.assertTrue(document.pdf_path.exists())

    def test_cancelled_saved_marker_no_longer_protects_expired_artifact(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with SQLiteStore(root / "library.db") as store:
                service = DocumentService(
                    store,
                    root=root,
                    downloader=Downloader(
                        opener=Opener([b"toggle-pdf"]),
                        config=DownloadConfig(max_retries=0, retry_backoff=0),
                    ),
                    parser=Parser(),
                )
                document = service.process(paper("arxiv:toggle"))
                store.record_feedback(FeedbackEvent("arxiv:toggle", "saved"))
                store.record_feedback(FeedbackEvent("arxiv:toggle", "unsaved"))
                store.connection.execute(
                    "UPDATE paper_artifacts SET retain_until = ?",
                    ("2020-01-01T00:00:00+00:00",),
                )
                store.connection.commit()

                result = service.cleanup_expired(now="2020-01-02T00:00:00+00:00")

                self.assertEqual(result["removed"], 1)
                self.assertEqual(result["protected"], 0)
                self.assertFalse(document.pdf_path.exists())


if __name__ == "__main__":
    unittest.main()
