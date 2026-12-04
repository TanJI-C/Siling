from __future__ import annotations

import io
import tempfile
import unittest
import urllib.error
from datetime import datetime, timezone
from pathlib import Path

from backend.evolution.store import SQLiteStore
from backend.sources.arxiv import (
    ArxivConfig,
    ArxivFetchError,
    ArxivSource,
    canonical_arxiv_id,
    parse_arxiv_feed,
)
from backend.sources.base import SourceCursor
from backend.worker import run_once


def entry(arxiv_id: str, title: str, version: int = 1) -> str:
    return f"""
    <entry>
      <id>http://arxiv.org/abs/{arxiv_id}v{version}</id>
      <title>{title}</title>
      <updated>2026-08-01T12:00:00Z</updated>
      <link rel="alternate" type="text/html" href="https://arxiv.org/abs/{arxiv_id}v{version}"/>
      <link title="pdf" rel="related" type="application/pdf" href="https://arxiv.org/pdf/{arxiv_id}v{version}"/>
      <summary>  An abstract with\n multiple spaces.  </summary>
      <category term="cs.DB" scheme="http://arxiv.org/schemas/atom"/>
      <category term="cs.LG" scheme="http://arxiv.org/schemas/atom"/>
      <arxiv:primary_category xmlns:arxiv="http://arxiv.org/schemas/atom" term="cs.DB"/>
      <arxiv:comment xmlns:arxiv="http://arxiv.org/schemas/atom">12 pages</arxiv:comment>
      <arxiv:doi xmlns:arxiv="http://arxiv.org/schemas/atom">10.1000/example</arxiv:doi>
      <author><name>First Author</name></author>
      <author><name>Second Author</name></author>
      <published>2026-08-01T12:00:00Z</published>
    </entry>
    """


def feed(entries: str, total: int) -> bytes:
    return f"""<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom"
          xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
          xmlns:arxiv="http://arxiv.org/schemas/atom">
      <opensearch:totalResults>{total}</opensearch:totalResults>
      {entries}
    </feed>""".encode()


class FakeResponse:
    def __init__(self, payload: bytes):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def read(self):
        return self.payload


class FakeOpener:
    def __init__(self, responses):
        self.responses = list(responses)
        self.urls: list[str] = []

    def __call__(self, request, timeout):
        self.urls.append(request.full_url)
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return FakeResponse(response)


class ArxivSourceTests(unittest.TestCase):
    def test_api_error_entry_is_not_treated_as_a_paper(self) -> None:
        payload = feed(
            """
            <entry>
              <id>https://arxiv.org/api/errors</id>
              <title>Error</title>
              <summary>temporary server error</summary>
            </entry>
            """,
            1,
        )
        with self.assertRaisesRegex(ArxivFetchError, "temporary server error"):
            parse_arxiv_feed(payload, ["cs.DB"])

    def test_parse_atom_and_normalize_version(self) -> None:
        records, total = parse_arxiv_feed(
            feed(entry("2607.12345", "A database paper", version=2), 1),
            ["cs.DB"],
        )
        self.assertEqual(total, 1)
        self.assertEqual(len(records), 1)
        paper = records[0]
        self.assertEqual(paper.paper_id, "arxiv:2607.12345")
        self.assertEqual(paper.external_id, "http://arxiv.org/abs/2607.12345v2")
        self.assertEqual(paper.tags, ("cs.DB", "cs.LG"))
        self.assertEqual(paper.authors, ("First Author", "Second Author"))
        self.assertEqual(paper.abstract, "An abstract with multiple spaces.")
        self.assertEqual(paper.comment, "12 pages")
        self.assertEqual(paper.doi, "10.1000/example")
        self.assertEqual(canonical_arxiv_id("https://arxiv.org/abs/2607.12345v9"), "2607.12345")

    def test_fetch_paginates_and_uses_since_filter(self) -> None:
        opener = FakeOpener([
            feed(entry("2607.12345", "First", version=1), 2),
            feed(entry("2607.12346", "Second", version=1), 2),
        ])
        source = ArxivSource(
            ArxivConfig(
                categories=("cs.DB",),
                lookback_days=None,
                page_size=1,
                max_pages=2,
                request_delay_seconds=0,
                max_retries=0,
            ),
            opener=opener,
            sleep=lambda _seconds: None,
        )
        records = list(source.fetch(SourceCursor(
            source_name="arxiv",
            since=datetime(2026, 7, 31, tzinfo=timezone.utc),
        )))
        self.assertEqual([paper.paper_id for paper in records], [
            "arxiv:2607.12345",
            "arxiv:2607.12346",
        ])
        self.assertEqual(len(opener.urls), 2)
        self.assertIn("start=0", opener.urls[0])
        self.assertIn("start=1", opener.urls[1])
        self.assertIn("submittedDate%3A%5B202607310000", opener.urls[0])

    def test_retry_and_worker_upsert_revision(self) -> None:
        retry_error = urllib.error.HTTPError(
            "https://export.arxiv.org/api/query",
            503,
            "temporary",
            {},
            io.BytesIO(),
        )
        opener = FakeOpener([
            retry_error,
            feed(entry("2607.12345", "Latest title", version=2), 1),
        ])
        source = ArxivSource(
            ArxivConfig(
                categories=("cs.DB",),
                lookback_days=None,
                page_size=1,
                max_pages=1,
                request_delay_seconds=0,
                max_retries=1,
            ),
            opener=opener,
            sleep=lambda _seconds: None,
        )
        with tempfile.TemporaryDirectory() as directory:
            with SQLiteStore(Path(directory) / "library.db") as store:
                first = run_once(store.db_path, sources=(source,), limit=1)
                self.assertEqual(first["ingested"], 1)
                self.assertEqual(first["source_errors"], [])
                paper = store.get_paper("arxiv:2607.12345")
                self.assertIsNotNone(paper)
                self.assertEqual(paper.title, "Latest title")
                self.assertEqual(paper.external_id.endswith("v2"), True)
                self.assertEqual(len(store.list_papers()), 1)


if __name__ == "__main__":
    unittest.main()
