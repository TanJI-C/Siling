from __future__ import annotations

import json
import time
import unittest
import urllib.error
from unittest.mock import patch

from backend.evolution.llm import LLMError, OpenAICompatibleClient


class Response:
    def __init__(self, payload):
        self.payload = json.dumps(payload).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self):
        return self.payload


class StreamResponse:
    def __init__(self, lines):
        self.lines = [line.encode("utf-8") if isinstance(line, str) else line for line in lines]

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def __iter__(self):
        return iter(self.lines)


class StopAfterDoneStreamResponse(StreamResponse):
    def __iter__(self):
        seen_done = False
        done_event_closed = False
        for line in self.lines:
            if done_event_closed:
                raise AssertionError("stream reader continued after [DONE]")
            yield line
            if line.strip() == b"data: [DONE]" or b"finish_reason" in line:
                seen_done = True
            elif seen_done and line.strip() == b"":
                done_event_closed = True


class LLMClientTests(unittest.TestCase):
    def test_model_effort_is_sent_as_reasoning_effort(self) -> None:
        requests = []
        response = Response({"choices": [{"message": {"content": '{"ok": true}'}}]})

        def opener(request, timeout):
            requests.append((json.loads(request.data.decode("utf-8")), timeout))
            return response

        client = OpenAICompatibleClient(
            base_url="https://example.test/v1",
            api_key="test-key",
            model="test-model",
            model_effort="max",
        )
        with patch("urllib.request.urlopen", opener):
            self.assertEqual(client.complete_json("system", "user"), {"ok": True})

        payload, timeout = requests[0]
        self.assertEqual(payload["reasoning_effort"], "max")
        self.assertNotIn("temperature", payload)
        self.assertEqual(timeout, client.timeout_seconds)

    def test_long_context_can_override_configured_effort(self) -> None:
        requests = []
        response = Response({"choices": [{"message": {"content": '{"ok": true}'}}]})

        def opener(request, timeout):
            requests.append(json.loads(request.data.decode("utf-8")))
            return response

        client = OpenAICompatibleClient(
            base_url="https://example.test/v1",
            api_key="test-key",
            model="test-model",
            model_effort="max",
        )
        with patch("urllib.request.urlopen", opener):
            self.assertEqual(
                client.complete_json_with_effort("system", "user", effort="high"),
                {"ok": True},
            )

        self.assertEqual(requests[0]["reasoning_effort"], "high")
        self.assertEqual(client.model_effort, "max")
        self.assertEqual(client.last_effort, "high")

    def test_retries_without_optional_fields_for_compatible_endpoint(self) -> None:
        requests = []
        response = Response({"choices": [{"message": {"content": '{"ok": true}'}}]})
        failure = urllib.error.HTTPError(
            "https://example.test/v1/chat/completions",
            400,
            "unsupported response_format",
            {},
            None,
        )
        failure.read = lambda: b"unsupported response_format"  # type: ignore[method-assign]

        def opener(request, timeout):
            requests.append(json.loads(request.data.decode("utf-8")))
            if len(requests) == 1:
                raise failure
            return response

        client = OpenAICompatibleClient(
            base_url="https://example.test/v1",
            api_key="test-key",
            model="test-model",
            model_effort="max",
        )
        with patch("urllib.request.urlopen", opener):
            self.assertEqual(client.complete_json("system", "user"), {"ok": True})

        self.assertIn("response_format", requests[0])
        self.assertNotIn("response_format", requests[1])
        self.assertEqual(requests[1]["reasoning_effort"], "max")

    def test_request_has_a_wall_clock_deadline(self) -> None:
        response = Response({"choices": [{"message": {"content": '{"ok": true}'}}]})

        def opener(_request, timeout):
            self.assertEqual(timeout, client.timeout_seconds)
            time.sleep(0.05)
            return response

        client = OpenAICompatibleClient(
            base_url="https://example.test/v1",
            api_key="test-key",
            model="test-model",
            timeout_seconds=0.01,
        )
        with patch("urllib.request.urlopen", opener):
            with self.assertRaisesRegex(LLMError, "LLM request failed"):
                client.complete_json("system", "user")

    def test_timeout_retries_without_optional_response_format(self) -> None:
        requests = []
        response = Response({"choices": [{"message": {"content": '{"ok": true}'}}]})

        def opener(request, timeout):
            requests.append((json.loads(request.data.decode("utf-8")), timeout))
            if len(requests) == 1:
                raise TimeoutError("timed out")
            return response

        client = OpenAICompatibleClient(
            base_url="https://example.test/v1",
            api_key="test-key",
            model="test-model",
            model_effort="medium",
        )
        with patch("urllib.request.urlopen", opener):
            self.assertEqual(client.complete_json("system", "user"), {"ok": True})

        self.assertIn("response_format", requests[0][0])
        self.assertNotIn("response_format", requests[1][0])
        self.assertEqual(requests[1][0]["reasoning_effort"], "medium")

    def test_transient_ssl_eof_is_retried(self) -> None:
        requests = []
        response = Response({"choices": [{"message": {"content": '{"ok": true}'}}]})

        def opener(request, timeout):
            requests.append(json.loads(request.data.decode("utf-8")))
            if len(requests) == 1:
                raise urllib.error.URLError("[SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred")
            return response

        client = OpenAICompatibleClient(
            base_url="https://example.test/v1",
            api_key="test-key",
            model="test-model",
            retry_attempts=1,
            retry_backoff_seconds=0,
        )
        with patch("urllib.request.urlopen", opener):
            self.assertEqual(client.complete_json("system", "user"), {"ok": True})

        self.assertEqual(len(requests), 2)

    def test_stream_json_text_sends_stream_and_yields_multiple_sse_deltas(self) -> None:
        requests = []
        response = StreamResponse(
            [
                'data: {"choices":[{"delta":{"role":"assistant"}}]}\n',
                "\n",
                'data: {"choices":[{"delta":{"content":"{\\\"answer\\\":\\\"第一段"}}]}\n',
                "\n",
                'data: {"choices":[{"delta":{"content":"，第二段\\\"}"}}]}\n',
                "\n",
                "data: [DONE]\n",
                "\n",
                ": after-done\n",
            ]
        )

        def opener(request, timeout):
            requests.append((json.loads(request.data.decode("utf-8")), timeout))
            return response

        client = OpenAICompatibleClient(
            base_url="https://example.test/v1",
            api_key="test-key",
            model="test-model",
            retry_attempts=0,
        )
        with patch("urllib.request.urlopen", opener):
            self.assertEqual(
                list(client.stream_json_text("system", "user")),
                ['{\"answer\":\"第一段', '，第二段\"}'],
            )

        payload, timeout = requests[0]
        self.assertTrue(payload["stream"])
        self.assertIn("response_format", payload)
        self.assertEqual(timeout, client.timeout_seconds)

    def test_stream_json_text_stops_reading_after_done(self) -> None:
        response = StopAfterDoneStreamResponse(
            [
                'data: {"choices":[{"delta":{"content":"{\\"ok\\":true}"}}]}\n',
                "\n",
                "data: [DONE]\n",
                "\n",
            ]
        )

        client = OpenAICompatibleClient(
            base_url="https://example.test/v1",
            api_key="test-key",
            model="test-model",
            retry_attempts=0,
        )
        with patch("urllib.request.urlopen", return_value=response):
            self.assertEqual(
                list(client.stream_json_text("system", "user")),
                ['{"ok":true}'],
            )

    def test_stream_json_text_stops_reading_after_finish_reason(self) -> None:
        response = StopAfterDoneStreamResponse(
            [
                'data: {"choices":[{"delta":{"content":"{\\"ok\\":true}"}}]}\n',
                "\n",
                'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n',
                "\n",
                ": after-finish\n",
            ]
        )

        client = OpenAICompatibleClient(
            base_url="https://example.test/v1",
            api_key="test-key",
            model="test-model",
            retry_attempts=0,
        )
        with patch("urllib.request.urlopen", return_value=response):
            self.assertEqual(
                list(client.stream_json_text("system", "user")),
                ['{"ok":true}'],
            )


if __name__ == "__main__":
    unittest.main()
