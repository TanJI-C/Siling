from __future__ import annotations

import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from backend.documents.mineru_parser import MinerUConfig, MinerUParser, MinerURequestError


class Response:
    def __init__(self, body: bytes, content_type: str = "application/json") -> None:
        self.body = body
        self.status = 200
        self.headers = {"Content-Type": content_type}
        self.closed = False

    def read(self) -> bytes:
        return self.body

    def close(self) -> None:
        self.closed = True


def zip_result(markdown: str) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("auto/paper.md", markdown)
        archive.writestr("auto/images/figure-1.png", b"image-bytes")
    return buffer.getvalue()


class MinerUParserTests(unittest.TestCase):
    def test_environment_uses_project_variable_names_and_cloud_default(self) -> None:
        config = MinerUConfig.from_environment(
            environ={"MINERU_API_TOKEN": "fixture-token"},
        )
        self.assertEqual(config.base_url, "https://mineru.net")
        self.assertEqual(config.token, "fixture-token")
        self.assertTrue(MinerUParser(config)._uses_cloud_v4())

    def test_local_json_response_creates_sections_and_markdown_resources(self) -> None:
        calls = []

        def opener(request, timeout):
            calls.append(request)
            payload = {
                "results": [{
                    "md_content": (
                        "# Fixture Paper\n\n## Introduction\n\n"
                        "MinerU extracted this paragraph.\n\n"
                        "| A | B |\n| --- | --- |\n| 1 | 2 |\n"
                    ),
                    "content_list": [
                        {"type": "text", "text": "MinerU extracted this paragraph.", "page_idx": 0}
                    ],
                }],
            }
            return Response(json.dumps(payload).encode())

        with tempfile.TemporaryDirectory() as directory:
            pdf = Path(directory) / "paper.pdf"
            pdf.write_bytes(b"pdf")
            parser = MinerUParser(
                MinerUConfig(base_url="http://127.0.0.1:8000", mode="sync"),
                opener=opener,
            )
            result = parser.parse(pdf, paper_id="fixture", title="Fixture Paper")

        self.assertEqual(result.parser, "mineru-http")
        self.assertEqual(result.sections[0].title, "Introduction")
        self.assertIn("| A | B |", result.markdown)
        self.assertEqual(result.sections[0].page_start, 1)
        self.assertEqual(calls[0].full_url, "http://127.0.0.1:8000/file_parse")
        self.assertIn(b"response_format_zip", calls[0].data)

    def test_zip_assets_are_materialized_with_safe_relative_references(self) -> None:
        def opener(request, timeout):
            return Response(
                zip_result(
                    "# Fixture Paper\n\n## Method\n\n"
                    "![Figure](images/figure-1.png)\n"
                ),
                "application/zip",
            )

        with tempfile.TemporaryDirectory() as directory:
            pdf = Path(directory) / "paper.pdf"
            pdf.write_bytes(b"pdf")
            parser = MinerUParser(
                MinerUConfig(base_url="http://127.0.0.1:8000", mode="sync"),
                opener=opener,
            )
            result = parser.parse(pdf, paper_id="fixture", title="Fixture Paper")
            asset = pdf.parent / "mineru_assets" / "archive" / "auto" / "images" / "figure-1.png"

            self.assertTrue(asset.is_file())
            self.assertIn("mineru_assets/archive/auto/images/figure-1.png", result.markdown)
            self.assertEqual(result.metadata["resource_counts"]["images"], 1)

    def test_cloud_v4_upload_does_not_forward_bearer_to_signed_url(self) -> None:
        calls = []
        result_zip = zip_result("# Fixture Paper\n\n## Results\n\nDone.\n")

        def opener(request, timeout):
            calls.append(request)
            if request.method == "POST":
                return Response(json.dumps({
                    "code": 0,
                    "data": {"batch_id": "batch-1", "file_urls": ["https://upload.test/file"]},
                }).encode())
            if request.method == "PUT":
                return Response(b"", "text/plain")
            if request.full_url == "https://mineru.net/api/v4/extract-results/batch/batch-1":
                return Response(json.dumps({
                    "code": 0,
                    "data": {"extract_result": [{
                        "file_name": "paper.pdf",
                        "state": "done",
                        "full_zip_url": "https://result.test/result.zip",
                    }]},
                }).encode())
            return Response(result_zip, "application/zip")

        with tempfile.TemporaryDirectory() as directory:
            pdf = Path(directory) / "paper.pdf"
            pdf.write_bytes(b"pdf")
            parser = MinerUParser(
                MinerUConfig(
                    base_url="https://mineru.net/api/v4",
                    api_variant="cloud_v4",
                    token="fixture-token",
                    poll_interval=0,
                    max_wait=2,
                ),
                opener=opener,
            )
            result = parser.parse(pdf, paper_id="fixture", title="Fixture Paper")

        self.assertEqual(result.metadata["execution_mode"], "cloud-v4")
        upload_request = next(request for request in calls if request.method == "PUT")
        self.assertNotIn("Authorization", upload_request.headers)
        self.assertEqual(upload_request.get_header("Content-type"), "")
        poll_request = next(request for request in calls if "extract-results" in request.full_url)
        self.assertEqual(poll_request.headers.get("Authorization"), "Bearer fixture-token")

    def test_request_errors_redact_credentials_and_signed_url_queries(self) -> None:
        error = MinerURequestError(
            "https://mineru.test/result?signature=fixture-signature",
            401,
            "provider returned Bearer fixture-token",
            secrets=("fixture-token", "fixture-signature"),
        )

        self.assertNotIn("fixture-token", str(error))
        self.assertNotIn("fixture-signature", str(error))
        self.assertIn("https://mineru.test/result", str(error))
        self.assertIn("[redacted]", str(error))


if __name__ == "__main__":
    unittest.main()
