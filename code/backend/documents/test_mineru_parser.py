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
    convert_mineru_result,
)


class FakeResponse:
    def __init__(self, body: bytes, *, status: int = 200, headers: dict[str, str] | None = None):
        self.body = body
        self.status = status
        self.headers = headers or {"Content-Type": "application/json"}
        self.closed = False

    def read(self) -> bytes:
        return self.body

    def close(self) -> None:
        self.closed = True


class FakeOpener:
    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.requests = []

    def __call__(self, request, timeout: float):
        self.requests.append((request, timeout))
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        if isinstance(outcome, FakeResponse):
            return outcome
        body, status, headers = outcome
        return FakeResponse(body, status=status, headers=headers)


def json_response(value, *, status: int = 200) -> FakeResponse:
    return FakeResponse(
        json.dumps(value, ensure_ascii=False).encode("utf-8"),
        status=status,
    )


def zip_response(files: dict[str, bytes]) -> FakeResponse:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as bundle:
        for name, content in files.items():
            bundle.writestr(name, content)
    return FakeResponse(buffer.getvalue(), headers={"Content-Type": "application/zip"})


class MinerUParserTests(unittest.TestCase):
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
                                    {"type": "text", "text": "Body", "type": "text"},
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
                    [{"type": "text", "text": "Results", "text_level": 1, "page_idx": 0},
                     {"type": "image", "img_path": "images/fig.png", "page_idx": 0}]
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
                    [{"type": "text", "text": "Abstract", "text_level": 1, "page_idx": 0},
                     {"type": "text", "text": "Cloud result.", "page_idx": 0}]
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
