from __future__ import annotations

import base64
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from backend.documents.mineru_parser import (
    MinerUConfig,
    MinerUParser,
    MinerURequestError,
    convert_mineru_result,
)


class Response:
    def __init__(
        self,
        body: bytes,
        content_type: str = "application/json",
        *,
        status: int = 200,
        headers: dict[str, str] | None = None,
    ) -> None:
        self.body = body
        self.status = status
        self.headers = headers or {"Content-Type": content_type}
        self.closed = False

    def read(self) -> bytes:
        return self.body

    def close(self) -> None:
        self.closed = True


class FakeOpener:
    def __init__(self, outcomes) -> None:
        self.outcomes = list(outcomes)
        self.requests = []

    def __call__(self, request, timeout: float):
        self.requests.append((request, timeout))
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        if isinstance(outcome, Response):
            return outcome
        body, status, headers = outcome
        return Response(body, status=status, headers=headers)


def json_response(value, *, status: int = 200) -> Response:
    return Response(
        json.dumps(value, ensure_ascii=False).encode("utf-8"),
        status=status,
    )


def zip_response(files: dict[str, bytes]) -> Response:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as bundle:
        for name, content in files.items():
            bundle.writestr(name, content)
    return Response(buffer.getvalue(), "application/zip")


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

    def test_convert_markdown_content_list_and_embedded_resources(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pdf = root / "paper.pdf"
            pdf.write_bytes(b"pdf")
            image = base64.b64encode(b"fake-image").decode("ascii")
            parsed = convert_mineru_result(
                {
                    "md_content": (
                        "# Demo\n\n## Introduction\n\nA paragraph.\n\n"
                        "![Figure](images/figure.png)\n\n## Method\n\nA method.\n"
                    ),
                    "content_list": [
                        {
                            "type": "text",
                            "text": "Introduction",
                            "text_level": 1,
                            "page_idx": 0,
                        },
                        {"type": "text", "text": "A paragraph.", "page_idx": 0},
                        {
                            "type": "image",
                            "img_path": "images/figure.png",
                            "image_caption": ["Figure"],
                            "page_idx": 1,
                            "base64": image,
                            "mime_type": "image/png",
                        },
                        {
                            "type": "text",
                            "text": "Method",
                            "text_level": 1,
                            "page_idx": 2,
                        },
                        {"type": "text", "text": "A method.", "page_idx": 2},
                        {
                            "type": "table",
                            "table_body": "<table><tr><td>result</td></tr></table>",
                            "page_idx": 2,
                        },
                    ],
                },
                pdf_path=pdf,
                paper_id="arxiv:test",
                title="Demo",
            )

            self.assertEqual(parsed.parser, "mineru-http")
            self.assertEqual([section.title for section in parsed.sections], ["Introduction", "Method"])
            self.assertEqual(parsed.sections[0].page_start, 1)
            self.assertEqual(parsed.sections[0].page_end, 2)
            self.assertEqual(parsed.sections[1].page_start, 3)
            self.assertTrue((root / "mineru_assets").is_dir())
            self.assertIn("mineru_assets/figure-0.png", parsed.markdown)
            self.assertEqual(len(parsed.metadata["render_resources"]["images"]), 1)
            self.assertEqual(parsed.metadata["render_resources"]["images"][0]["status"], "available")
            self.assertEqual(parsed.metadata["render_resources"]["tables"][0]["status"], "available")

    def test_middle_json_can_supply_sections_when_markdown_is_absent(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            pdf = Path(directory) / "paper.pdf"
            pdf.write_bytes(b"pdf")
            parsed = convert_mineru_result(
                {
                    "middle_json": {
                        "pdf_info": [
                            {
                                "preproc_blocks": [
                                    {"type": "text", "text": "1 Introduction", "text_level": 1},
                                    {"type": "text", "text": "Body"},
                                ]
                            }
                        ]
                    }
                },
                pdf_path=pdf,
                paper_id="paper:middle",
                title="Middle paper",
            )
            self.assertEqual(parsed.sections[0].title, "1 Introduction")
            self.assertIn("Body", parsed.markdown)
            self.assertEqual(parsed.sections[0].page_start, 1)

    def test_local_async_task_and_zip_response(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            pdf = Path(directory) / "paper.pdf"
            pdf.write_bytes(b"pdf")
            archive = {
                "paper.md": b"# ZIP paper\n\n## Results\n\nParsed from ZIP.\n\n![Figure](images/fig.png)\n",
                "content_list.json": json.dumps(
                    [
                        {"type": "text", "text": "Results", "text_level": 1, "page_idx": 0},
                        {"type": "image", "img_path": "images/fig.png", "page_idx": 0},
                    ]
                ).encode("utf-8"),
                "images/fig.png": b"image",
            }
            opener = FakeOpener([
                json_response({"task_id": "task-1", "status": "queued"}),
                json_response({"task_id": "task-1", "status": "running"}),
                json_response({"task_id": "task-1", "status": "success"}),
                zip_response(archive),
            ])
            parser = MinerUParser(
                MinerUConfig(
                    base_url="http://mineru.test",
                    mode="sync",
                    poll_interval=0,
                ),
                opener=opener,
            )
            parsed = parser.parse(pdf, paper_id="paper:zip", title="ZIP paper")

            self.assertEqual(len(opener.requests), 4)
            self.assertEqual(opener.requests[0][0].full_url, "http://mineru.test/file_parse")
            self.assertEqual(opener.requests[1][0].full_url, "http://mineru.test/tasks/task-1/status")
            self.assertIn("mineru_assets/archive/images/fig.png", parsed.markdown)
            self.assertEqual(parsed.metadata["execution_mode"], "async")

    def test_cloud_v4_upload_poll_and_zip_download(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            pdf = Path(directory) / "paper.pdf"
            pdf.write_bytes(b"pdf")
            archive = {
                "paper.md": b"# Cloud paper\n\n## Abstract\n\nCloud result.\n",
                "content_list.json": json.dumps(
                    [
                        {"type": "text", "text": "Abstract", "text_level": 1, "page_idx": 0},
                        {"type": "text", "text": "Cloud result.", "page_idx": 0},
                    ]
                ).encode("utf-8"),
            }
            opener = FakeOpener([
                json_response({"code": 0, "data": {"batch_id": "batch-1", "file_urls": ["https://upload.test/signed"]}}),
                json_response({"ok": True}),
                json_response({"code": 0, "data": {"extract_result": [{"file_name": "paper.pdf", "state": "done", "full_zip_url": "https://download.test/result.zip"}]}}),
                zip_response(archive),
            ])
            parser = MinerUParser(
                base_url="https://api.mineru.net",
                token="runtime-token",
                api_variant="cloud_v4",
                timeout=7,
                opener=opener,
            )
            parsed = parser.parse(pdf, paper_id="paper:cloud", title="Cloud paper")

            self.assertEqual(parsed.metadata["execution_mode"], "cloud-v4")
            self.assertEqual(opener.requests[0][0].method, "POST")
            self.assertEqual(opener.requests[1][0].method, "PUT")
            self.assertNotIn("Authorization", opener.requests[1][0].headers)
            self.assertEqual(opener.requests[2][0].full_url, "https://api.mineru.net/api/v4/extract-results/batch/batch-1")
            self.assertEqual(opener.requests[3][0].full_url, "https://download.test/result.zip")
            self.assertEqual(parser.config.timeout, 7)

    def test_environment_root_and_explicit_constructor(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / ".env").write_text(
                "MINERU_BASE_URL=http://from-env.test\nMINERU_BACKEND=vlm\nMINERU_TIMEOUT=4\n",
                encoding="utf-8",
            )
            config = MinerUConfig.from_environment(root=root, environ={})
            self.assertEqual(config.base_url, "http://from-env.test")
            self.assertEqual(config.backend, "vlm")
            parser = MinerUParser.from_environment(
                root=root,
                base_url="http://explicit.test",
                token="runtime-token",
                timeout=3,
            )
            self.assertEqual(parser.config.base_url, "http://explicit.test")
            self.assertEqual(parser.config.timeout, 3)


if __name__ == "__main__":
    unittest.main()
