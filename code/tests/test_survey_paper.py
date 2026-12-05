from __future__ import annotations

import hashlib
import importlib.util
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

MODULE_PATH = (
    Path(__file__).resolve().parents[1] / "dsh-workspace" / "workspace" / "survey_paper.py"
)
SPEC = importlib.util.spec_from_file_location("survey_paper", MODULE_PATH)
assert SPEC and SPEC.loader
survey_paper = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(survey_paper)


class _FakeResponse:
    def __init__(self, body: bytes, *, url: str, content_type: str = "application/pdf"):
        self._stream = io.BytesIO(body)
        self._url = url
        self.headers = {"Content-Type": content_type}

    def read(self, size: int = -1) -> bytes:
        return self._stream.read(size)

    def geturl(self) -> str:
        return self._url

    def __enter__(self) -> _FakeResponse:
        return self

    def __exit__(self, *args) -> None:
        self._stream.close()


class SurveyPaperTests(unittest.TestCase):
    def test_resolve_pdf_urls(self) -> None:
        canonical, pdf_url, arxiv_id = survey_paper.resolve_pdf_url(
            url="https://arxiv.org/abs/2501.12345v2"
        )
        self.assertEqual(canonical, "https://arxiv.org/abs/2501.12345v2")
        self.assertEqual(pdf_url, "https://arxiv.org/pdf/2501.12345v2.pdf")
        self.assertEqual(arxiv_id, "2501.12345v2")

        _, hf_pdf, hf_arxiv = survey_paper.resolve_pdf_url(
            url="https://huggingface.co/papers/2406.09246"
        )
        self.assertEqual(hf_arxiv, "2406.09246")
        self.assertEqual(hf_pdf, "https://arxiv.org/pdf/2406.09246.pdf")

        _, or_pdf, or_arxiv = survey_paper.resolve_pdf_url(
            url="https://openreview.net/forum?id=abc123"
        )
        self.assertEqual(or_arxiv, "")
        self.assertEqual(or_pdf, "https://openreview.net/pdf?id=abc123")

    def test_download_discovers_citation_pdf_url_deduplicates_and_ingests(self) -> None:
        pdf_bytes = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n"
        expected_sha = hashlib.sha256(pdf_bytes).hexdigest()
        html_bytes = (
            b'<html><head><meta name="citation_pdf_url" content="/files/paper.pdf"></head></html>'
        )
        requested_urls: list[str] = []

        def fake_urlopen(req, timeout=45.0):
            url = req.full_url
            requested_urls.append(url)
            if url.endswith("/landing"):
                return _FakeResponse(html_bytes, url=url, content_type="text/html")
            if url.endswith("/files/paper.pdf"):
                return _FakeResponse(pdf_bytes, url=url, content_type="application/pdf")
            raise AssertionError(f"unexpected url: {url}")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Point code/ to the real repo code/ so backend.cli ingest works cleanly.
            repo_root = Path(__file__).resolve().parents[2]
            os.symlink(repo_root / "code", root / "code")
            db_path = root / "data" / "runtime" / "library.db"

            with mock.patch.object(survey_paper.urllib.request, "urlopen", side_effect=fake_urlopen):
                first = survey_paper.download_paper(
                    root,
                    {
                        "title": "Citation Discovery Paper",
                        "url": "https://papers.example.org/landing",
                        "process": False,
                        "db": str(db_path),
                    },
                )
                second = survey_paper.download_paper(
                    root,
                    {
                        "title": "Citation Discovery Paper",
                        "url": "https://papers.example.org/landing",
                        "process": False,
                        "db": str(db_path),
                    },
                )

            self.assertEqual(
                requested_urls[:2],
                ["https://papers.example.org/landing", "https://papers.example.org/files/paper.pdf"],
            )
            self.assertEqual(first["sha256"], expected_sha)
            self.assertEqual(first["paperId"], f"local:{expected_sha[:20]}")
            self.assertEqual(first["reused"], False)
            self.assertEqual(first["ingested"], True)
            self.assertTrue(Path(first["pdfPath"]).is_file())
            self.assertEqual(second["reused"], True)

    def test_download_rejects_html_without_pdf(self) -> None:
        def fake_urlopen(req, timeout=45.0):
            return _FakeResponse(b"<html><body>Login required</body></html>", url=req.full_url, content_type="text/html")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with mock.patch.object(survey_paper.urllib.request, "urlopen", side_effect=fake_urlopen):
                with self.assertRaisesRegex(ValueError, "网页而非可直接下载的 PDF"):
                    survey_paper.download_paper(
                        root,
                        {
                            "title": "Paywalled Paper",
                            "url": "https://publisher.example.org/paper/123",
                            "process": False,
                        },
                    )
            inbox = root / "papers" / "inbox"
            self.assertEqual(list(inbox.glob("*.pdf")), [])


if __name__ == "__main__":
    unittest.main()
