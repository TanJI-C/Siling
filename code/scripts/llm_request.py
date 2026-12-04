#!/usr/bin/env python3
"""Small, standalone OpenAI-compatible chat-completions example.

Only Python's standard library is used. Copy this file into another project
and set the environment variables before running it.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path


DEFAULT_BASE_URL = "https://api.openai.com/v1"
DEFAULT_SYSTEM_PROMPT = (
    "你是一个接口测试助手。只返回一个 JSON 对象，不要返回 Markdown。"
    "所有自然语言使用简体中文。"
)
DEFAULT_USER_PROMPT = (
    "请用一句简体中文确认模型请求成功。返回格式必须是："
    '{"ok": true, "answer": "模型调用正常。"}'
)


def load_env_file(path: Path) -> None:
    """Load simple KEY=value settings without overriding shell variables."""

    if not path.is_file():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        key, separator, value = line.partition("=")
        if not separator or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key.strip()):
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        os.environ.setdefault(key.strip(), value)


def environment(*names: str, default: str = "") -> str:
    for name in names:
        if os.getenv(name):
            return os.environ[name]
    return default


def endpoint(base_url: str) -> str:
    value = base_url.rstrip("/")
    return value if value.endswith("/chat/completions") else value + "/chat/completions"


def request_headers(api_key: str, *, stream: bool) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "text/event-stream" if stream else "application/json",
        "Connection": "close",
        "User-Agent": "standalone-llm-request-example/1.0",
    }


def content_from_response(body: dict) -> str:
    content = body["choices"][0]["message"]["content"]
    if isinstance(content, list):
        content = "".join(
            str(part.get("text", "")) for part in content if isinstance(part, dict)
        )
    if not isinstance(content, str):
        raise RuntimeError("response content is not text")
    return content


def parse_content(content: str):
    cleaned = re.sub(
        r"^```(?:json)?\s*|\s*```$", "", content.strip(), flags=re.IGNORECASE
    )
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        return content


def stream_content(response) -> str:
    chunks: list[str] = []
    event_lines: list[str] = []
    for raw_line in response:
        line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
        if line.startswith(":"):
            continue
        if line.startswith("data:"):
            data = line[5:].lstrip()
            if data == "[DONE]":
                break
            event_lines.append(data)
        if line or not event_lines:
            continue
        event = json.loads("\n".join(event_lines))
        event_lines.clear()
        choices = event.get("choices", [])
        choice = choices[0] if choices else {}
        delta = choice.get("delta", {}) if isinstance(choice, dict) else {}
        value = delta.get("content") if isinstance(delta, dict) else None
        if value is None and isinstance(choice, dict):
            message = choice.get("message", {})
            value = message.get("content") if isinstance(message, dict) else None
        if isinstance(value, list):
            value = "".join(
                str(part.get("text", "")) for part in value if isinstance(part, dict)
            )
        if isinstance(value, str):
            chunks.append(value)
        if isinstance(choice, dict) and choice.get("finish_reason"):
            break
    return "".join(chunks)


def call_model(
    *,
    base_url: str,
    api_key: str,
    model: str,
    system_prompt: str,
    user_prompt: str,
    timeout: float,
    effort: str,
    stream: bool,
    json_mode: bool,
):
    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
    }
    if stream:
        payload["stream"] = True
    if json_mode:
        payload["response_format"] = {"type": "json_object"}
    if effort:
        payload["reasoning_effort"] = effort
    else:
        payload["temperature"] = 0

    request = urllib.request.Request(
        endpoint(base_url),
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers=request_headers(api_key, stream=stream),
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        if stream:
            return parse_content(stream_content(response))
        body = json.loads(response.read().decode("utf-8"))
        return parse_content(content_from_response(body))


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Standalone OpenAI-compatible chat-completions example"
    )
    parser.add_argument("--env-file", type=Path, default=Path(".env"))
    parser.add_argument("--base-url")
    parser.add_argument("--api-key")
    parser.add_argument("--model")
    parser.add_argument("--system-prompt", default=DEFAULT_SYSTEM_PROMPT)
    parser.add_argument("--prompt", default=DEFAULT_USER_PROMPT)
    parser.add_argument("--effort")
    parser.add_argument("--timeout", type=float)
    parser.add_argument("--stream", action="store_true")
    parser.add_argument("--no-json-mode", action="store_true")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    load_env_file(args.env_file)
    api_key = args.api_key or environment("LIBRARY_LLM_API_KEY", "OPENAI_API_KEY")
    model = args.model or environment("LIBRARY_LLM_MODEL", "OPENAI_MODEL")
    base_url = args.base_url or environment(
        "LIBRARY_LLM_BASE_URL", "OPENAI_BASE_URL", default=DEFAULT_BASE_URL
    )
    effort = args.effort or environment(
        "LIBRARY_LLM_MODEL_EFFORT", "OPENAI_REASONING_EFFORT"
    )
    timeout = args.timeout or float(
        environment("LIBRARY_LLM_TIMEOUT", "OPENAI_TIMEOUT", default="60")
    )

    if not api_key or not model:
        print(
            "请设置 LIBRARY_LLM_API_KEY/OPENAI_API_KEY 和 "
            "LIBRARY_LLM_MODEL/OPENAI_MODEL。",
            file=sys.stderr,
        )
        return 2

    started = time.monotonic()
    try:
        response = call_model(
            base_url=base_url,
            api_key=api_key,
            model=model,
            system_prompt=args.system_prompt,
            user_prompt=args.prompt,
            timeout=max(1.0, timeout),
            effort=effort,
            stream=args.stream,
            json_mode=not args.no_json_mode,
        )
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:500]
        print(json.dumps({"ok": False, "error": f"HTTP {exc.code}: {detail}"}, ensure_ascii=False, indent=2))
        return 1
    except Exception as exc:  # noqa: BLE001 - diagnostic script boundary
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2))
        return 1

    print(
        json.dumps(
            {
                "ok": True,
                "base_url": base_url,
                "endpoint": endpoint(base_url),
                "model": model,
                "effort": effort or None,
                "stream": args.stream,
                "elapsed_seconds": round(time.monotonic() - started, 3),
                "response": response,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
