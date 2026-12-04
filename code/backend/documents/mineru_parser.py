"""Standard-library HTTP adapter for a local MinerU parser service.

This module is intentionally independent from :mod:`documents.parser` and the
document service.  It can be wired into ``DocumentService(parser=...)`` once a
deployment has chosen its MinerU URL and credentials.

MinerU installations differ slightly between releases.  The adapter therefore
accepts both a completed ``file_parse`` response and a task response, and can
poll configurable ``tasks/{id}/status`` and ``tasks/{id}/result`` endpoints.
The conversion code prefers MinerU Markdown for rendering, while using
``content_list`` and ``middle_json`` for page-aware sections, chunks, and
resource metadata.
"""

from __future__ import annotations

import base64
import hashlib
from html import unescape
import json
import mimetypes
import os
import re
import time
import uuid
import zipfile
from dataclasses import dataclass, field, replace
from io import BytesIO
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Iterable, Mapping, Sequence
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit, urlunsplit
from urllib.request import Request, urlopen

from backend.contracts import DocumentChunk, DocumentSection

from .parser import ParseError, ParsedContent, extract_render_resources


JsonLike = Mapping[str, Any] | Sequence[Any]
Opener = Callable[..., Any]


@dataclass(frozen=True)
class MinerUConfig:
    """Connection and shaping options for a MinerU HTTP deployment.

    ``token`` and ``api_key`` are deliberately constructor/environment inputs;
    this module does not contain a credential.  ``mode=auto`` first tries the
    synchronous ``file_parse`` endpoint and switches to task polling when the
    response contains a task ID.  Set ``mode=async`` for deployments exposing
    only the task submission endpoint.
    """

    base_url: str = "http://127.0.0.1:8000"
    api_variant: str = "auto"
    token: str | None = None
    api_key: str | None = None
    token_header: str = "Authorization"
    token_scheme: str = "Bearer"
    api_key_header: str = "X-API-Key"

    mode: str = "auto"
    sync_endpoint: str = "/file_parse"
    task_endpoint: str = "/tasks"
    status_endpoint: str = "/tasks/{task_id}/status"
    result_endpoint: str = "/tasks/{task_id}/result"
    file_field: str = "files"
    cloud_batch_endpoint: str = "/api/v4/file-urls/batch"
    cloud_result_endpoint: str = "/api/v4/extract-results/batch/{batch_id}"
    cloud_model_version: str | None = None
    cloud_is_ocr: bool = False

    timeout: float = 120.0
    poll_interval: float = 2.0
    max_wait: float = 900.0
    user_agent: str = "research-library-mineru/1.0"

    backend: str = "pipeline"
    parse_method: str = "auto"
    language: str | None = None
    formula_enable: bool = True
    table_enable: bool = True
    extra_form_fields: Mapping[str, str] = field(default_factory=dict)

    chunk_size: int = 1800
    chunk_overlap: int = 180

    def __post_init__(self) -> None:
        parsed = urlsplit(self.base_url)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("base_url must be an absolute http(s) URL")
        if self.mode not in {"auto", "sync", "async"}:
            raise ValueError("mode must be auto, sync, or async")
        if self.api_variant not in {"auto", "local", "cloud_v4"}:
            raise ValueError("api_variant must be auto, local, or cloud_v4")
        if self.timeout <= 0:
            raise ValueError("timeout must be positive")
        if self.poll_interval < 0:
            raise ValueError("poll_interval must be non-negative")
        if self.max_wait <= 0:
            raise ValueError("max_wait must be positive")
        if self.chunk_size <= 0:
            raise ValueError("chunk_size must be positive")
        if self.chunk_overlap < 0 or self.chunk_overlap >= self.chunk_size:
            raise ValueError("chunk_overlap must be non-negative and smaller than chunk_size")
        if not self.file_field.strip():
            raise ValueError("file_field must not be empty")

    @classmethod
    def from_environment(
        cls,
        root: str | Path | None = None,
        environ: Mapping[str, str] | None = None,
        **overrides: Any,
    ) -> "MinerUConfig":
        """Build configuration without making credentials part of source code."""

        env_values = dict(environ if environ is not None else os.environ)
        env_file = _environment_file(root)
        if env_file is not None:
            for key, value in _read_env_file(env_file).items():
                env_values.setdefault(key, value)
        env: Mapping[str, str] = env_values
        values: dict[str, Any] = {}
        values["base_url"] = _first_env(
            env,
            "LIBRARY_MINERU_BASE_URL",
            "MINERU_BASE_URL",
            "MINERU_API_URL",
        )
        values["api_variant"] = _first_env(
            env, "LIBRARY_MINERU_API_VARIANT", "MINERU_API_VARIANT"
        )
        values["token"] = _first_env(
            env,
            "LIBRARY_MINERU_TOKEN",
            "MINERU_TOKEN",
            "MINERU_API_TOKEN",
        )
        values["api_key"] = _first_env(
            env,
            "LIBRARY_MINERU_API_KEY",
            "MINERU_API_KEY",
        )
        if values.get("token") is None and values.get("api_key"):
            # The project historically documented API_KEY as the secret alias;
            # treat it as a bearer token for the hosted MinerU API as well.
            values["token"] = values["api_key"]
            values["api_key"] = None
        values["mode"] = _first_env(env, "LIBRARY_MINERU_MODE", "MINERU_MODE")
        values["sync_endpoint"] = _first_env(
            env, "LIBRARY_MINERU_SYNC_ENDPOINT", "MINERU_SYNC_ENDPOINT"
        )
        values["task_endpoint"] = _first_env(
            env, "LIBRARY_MINERU_TASK_ENDPOINT", "MINERU_TASK_ENDPOINT"
        )
        values["status_endpoint"] = _first_env(
            env, "LIBRARY_MINERU_STATUS_ENDPOINT", "MINERU_STATUS_ENDPOINT"
        )
        values["result_endpoint"] = _first_env(
            env, "LIBRARY_MINERU_RESULT_ENDPOINT", "MINERU_RESULT_ENDPOINT"
        )
        values["file_field"] = _first_env(env, "LIBRARY_MINERU_FILE_FIELD", "MINERU_FILE_FIELD")
        values["cloud_batch_endpoint"] = _first_env(
            env, "LIBRARY_MINERU_CLOUD_BATCH_ENDPOINT", "MINERU_CLOUD_BATCH_ENDPOINT"
        )
        values["cloud_result_endpoint"] = _first_env(
            env, "LIBRARY_MINERU_CLOUD_RESULT_ENDPOINT", "MINERU_CLOUD_RESULT_ENDPOINT"
        )
        values["cloud_model_version"] = _first_env(
            env, "LIBRARY_MINERU_CLOUD_MODEL_VERSION", "MINERU_CLOUD_MODEL_VERSION"
        )
        values["backend"] = _first_env(env, "LIBRARY_MINERU_BACKEND", "MINERU_BACKEND")
        values["parse_method"] = _first_env(
            env, "LIBRARY_MINERU_PARSE_METHOD", "MINERU_PARSE_METHOD"
        )
        values["language"] = _first_env(env, "LIBRARY_MINERU_LANGUAGE", "MINERU_LANGUAGE")

        if values.get("base_url") is None and values.get("token"):
            values["base_url"] = "https://mineru.net"
        for name in ("base_url", "api_variant", "token", "api_key", "mode", "sync_endpoint",
                     "task_endpoint", "status_endpoint", "result_endpoint", "file_field",
                     "cloud_batch_endpoint", "cloud_result_endpoint", "cloud_model_version",
                     "backend", "parse_method", "language"):
            if values[name] is None:
                values.pop(name)

        for name, env_names in {
            "timeout": ("LIBRARY_MINERU_TIMEOUT", "MINERU_TIMEOUT"),
            "poll_interval": ("LIBRARY_MINERU_POLL_INTERVAL", "MINERU_POLL_INTERVAL"),
            "max_wait": ("LIBRARY_MINERU_MAX_WAIT", "MINERU_MAX_WAIT"),
            "chunk_size": ("LIBRARY_MINERU_CHUNK_SIZE", "MINERU_CHUNK_SIZE"),
            "chunk_overlap": ("LIBRARY_MINERU_CHUNK_OVERLAP", "MINERU_CHUNK_OVERLAP"),
        }.items():
            raw = _first_env(env, *env_names)
            if raw is None:
                continue
            try:
                values[name] = float(raw) if name in {"timeout", "poll_interval", "max_wait"} else int(raw)
            except ValueError as exc:
                raise ValueError(f"invalid {name} environment value") from exc

        for name, env_names in {
            "formula_enable": ("LIBRARY_MINERU_FORMULA_ENABLE", "MINERU_FORMULA_ENABLE"),
            "table_enable": ("LIBRARY_MINERU_TABLE_ENABLE", "MINERU_TABLE_ENABLE"),
            "cloud_is_ocr": ("LIBRARY_MINERU_CLOUD_IS_OCR", "MINERU_CLOUD_IS_OCR"),
        }.items():
            raw = _first_env(env, *env_names)
            if raw is not None:
                values[name] = _parse_bool(raw)
        values.update(overrides)
        return cls(**values)

    @classmethod
    def from_env(cls, environ: Mapping[str, str] | None = None) -> "MinerUConfig":
        """Backward-compatible alias for :meth:`from_environment`."""

        return cls.from_environment(environ=environ)


class MinerUError(ParseError):
    """Base error for transport, task, and response-shaping failures."""


class MinerURequestError(MinerUError):
    """An HTTP request failed before a document could be converted."""

    def __init__(
        self,
        url: str,
        status: int | None,
        message: str,
        *,
        secrets: Iterable[str] = (),
    ):
        self.url = _safe_url(url)
        self.status = status
        self.reason = _redact_sensitive_text(message, secrets=secrets)
        status_label = f" HTTP {status}" if status is not None else ""
        super().__init__(f"MinerU request failed{status_label} at {self.url}: {self.reason}")


@dataclass(frozen=True)
class _HTTPPayload:
    payload: Any
    status: int
    headers: Mapping[str, str]


@dataclass
class _MinerUBlock:
    kind: str
    text: str = ""
    page: int | None = None
    level: int | None = None
    reference: str = ""
    alt_text: str = ""
    table_content: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)
    asset_value: str | bytes | None = None
    asset_mime: str | None = None


@dataclass(frozen=True)
class _Heading:
    offset: int
    end: int
    level: int
    title: str


class MinerUParser:
    """Implement the existing ``PDFParser.parse`` contract over MinerU HTTP."""

    def __init__(
        self,
        config: MinerUConfig | None = None,
        *,
        base_url: str | None = None,
        token: str | None = None,
        api_key: str | None = None,
        backend: str | None = None,
        timeout: float | None = None,
        api_variant: str | None = None,
        opener: Opener | None = None,
        sleeper: Callable[[float], None] | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        selected = config or MinerUConfig.from_environment()
        overrides = {
            key: value
            for key, value in {
                "base_url": base_url,
                "token": token,
                "api_key": api_key,
                "backend": backend,
                "timeout": timeout,
                "api_variant": api_variant,
            }.items()
            if value is not None
        }
        self.config = replace(selected, **overrides) if overrides else selected
        self._opener = opener or urlopen
        self._sleep = sleeper or time.sleep
        self._clock = clock or time.monotonic

    @classmethod
    def from_env(cls, **kwargs: Any) -> "MinerUParser":
        return cls(MinerUConfig.from_environment(), **kwargs)

    @classmethod
    def from_environment(
        cls,
        root: str | Path | None = None,
        **kwargs: Any,
    ) -> "MinerUParser":
        """Create a parser from process variables and an optional root ``.env``."""

        return cls(MinerUConfig.from_environment(root=root), **kwargs)

    def parse(
        self,
        pdf_path: Path,
        *,
        paper_id: str,
        title: str,
    ) -> ParsedContent:
        path = Path(pdf_path)
        if not path.is_file():
            raise MinerUError(f"PDF does not exist: {path}")

        if self._uses_cloud_v4():
            return self._parse_cloud_v4(path, paper_id=paper_id, title=title)

        mode = self.config.mode
        if mode == "async":
            response = self._submit(path, self.config.task_endpoint)
            submit_mode = "async"
        else:
            try:
                response = self._submit(path, self.config.sync_endpoint)
                submit_mode = "sync"
            except MinerURequestError as exc:
                if mode != "auto" or exc.status not in {404, 405}:
                    raise
                response = self._submit(path, self.config.task_endpoint)
                submit_mode = "async-fallback"

        document = _select_document_payload(response.payload, path.name)
        task_id = _extract_task_id(response.payload)
        if _has_document_content(document):
            return convert_mineru_result(
                document,
                pdf_path=path,
                paper_id=paper_id,
                title=title,
                config=self.config,
                result_name=path.name,
                execution_mode=submit_mode,
                task_id=task_id,
            )
        if not task_id:
            raise MinerUError("MinerU response contained neither a document nor a task ID")

        result_payload = self._wait_for_task(task_id, path.name)
        return convert_mineru_result(
            result_payload,
            pdf_path=path,
            paper_id=paper_id,
            title=title,
            config=self.config,
            result_name=path.name,
            execution_mode="async",
            task_id=task_id,
        )

    def _uses_cloud_v4(self) -> bool:
        if self.config.api_variant == "cloud_v4":
            return True
        if self.config.api_variant == "local":
            return False
        parsed = urlsplit(self.config.base_url)
        return parsed.netloc.lower().endswith("mineru.net") or "/api/v4" in parsed.path

    def _parse_cloud_v4(self, pdf_path: Path, *, paper_id: str, title: str) -> ParsedContent:
        request_payload: dict[str, Any] = {
            "files": [
                {
                    "name": pdf_path.name,
                    "is_ocr": self.config.cloud_is_ocr,
                    "data_id": paper_id,
                }
            ]
        }
        if self.config.cloud_model_version:
            request_payload["model_version"] = self.config.cloud_model_version
        response = self._request(
            "POST",
            self.config.cloud_batch_endpoint,
            body=json.dumps(request_payload, ensure_ascii=False).encode("utf-8"),
            content_type="application/json",
        )
        _raise_for_api_code(response.payload, secrets=self._secrets())
        batch_id = _cloud_batch_id(response.payload)
        upload_urls = _cloud_upload_urls(response.payload)
        if not batch_id or not upload_urls:
            raise MinerUError("MinerU v4 response did not contain batch_id and file_urls")

        self._request(
            "PUT",
            upload_urls[0],
            body=pdf_path.read_bytes(),
            # MinerU's OSS pre-signed URL signs an empty Content-Type. Sending
            # application/pdf changes the canonical string and invalidates it.
            content_type="",
            include_auth=False,
        )
        result_payload = self._wait_for_cloud_result(batch_id, pdf_path.name)
        return convert_mineru_result(
            result_payload,
            pdf_path=pdf_path,
            paper_id=paper_id,
            title=title,
            config=self.config,
            result_name=pdf_path.name,
            execution_mode="cloud-v4",
            task_id=batch_id,
        )

    def _wait_for_cloud_result(self, batch_id: str, filename: str) -> Any:
        deadline = self._clock() + self.config.max_wait
        while True:
            endpoint = _format_batch_endpoint(self.config.cloud_result_endpoint, batch_id)
            response = self._request("GET", endpoint)
            _raise_for_api_code(response.payload, secrets=self._secrets())
            entry = _cloud_file_result(response.payload, filename)
            if entry is None:
                entry = response.payload if isinstance(response.payload, Mapping) else None
            state = _status_value(entry or response.payload)
            if state in _FAILED_STATES:
                raise MinerUError(
                    f"MinerU v4 task {batch_id} failed: "
                    f"{_redact_sensitive_text(_error_text(entry), secrets=self._secrets())}"
                )
            if state in _SUCCESS_STATES:
                document = _select_document_payload(entry or response.payload, filename)
                if _has_document_content(document):
                    return document
                result_url = _cloud_result_url(entry or response.payload)
                if result_url:
                    return self._request("GET", result_url, include_auth=False).payload
                raise MinerUError(f"MinerU v4 task {batch_id} completed without a result URL")
            if self._clock() >= deadline:
                raise MinerUError(
                    f"MinerU v4 task {batch_id} did not complete within {self.config.max_wait:g}s"
                )
            if self.config.poll_interval:
                self._sleep(self.config.poll_interval)

    def _submit(self, pdf_path: Path, endpoint: str) -> _HTTPPayload:
        body, content_type = _multipart_body(
            pdf_path,
            field_name=self.config.file_field,
            fields=self._form_fields(),
        )
        return self._request("POST", endpoint, body=body, content_type=content_type)

    def _form_fields(self) -> dict[str, str]:
        fields = {
            "backend": self.config.backend,
            "parse_method": self.config.parse_method,
            "formula_enable": _bool_text(self.config.formula_enable),
            "table_enable": _bool_text(self.config.table_enable),
            "return_md": "true",
            "return_middle_json": "true",
            "return_model_output": "true",
            "return_content_list": "true",
            "return_images": "true",
            "response_format_zip": "true",
        }
        if self.config.language:
            fields["lang_list"] = self.config.language
        fields.update({str(key): str(value) for key, value in self.config.extra_form_fields.items()})
        return fields

    def _request(
        self,
        method: str,
        endpoint: str,
        *,
        body: bytes | None = None,
        content_type: str | None = None,
        include_auth: bool = True,
    ) -> _HTTPPayload:
        url = _endpoint_url(self.config.base_url, endpoint)
        headers = {
            "Accept": "application/json, application/zip, text/markdown, text/plain",
            "User-Agent": self.config.user_agent,
        }
        if content_type is not None:
            headers["Content-Type"] = content_type
        if include_auth and self.config.token:
            token = self.config.token.strip()
            scheme = self.config.token_scheme.strip()
            headers[self.config.token_header] = (
                token if not scheme or token.lower().startswith(f"{scheme.lower()} ")
                else f"{scheme} {token}"
            )
        if include_auth and self.config.api_key:
            headers[self.config.api_key_header] = self.config.api_key.strip()

        request = Request(url, data=body, headers=headers, method=method.upper())
        try:
            response = self._opener(request, timeout=self.config.timeout)
        except HTTPError as exc:
            detail = _response_error_text(exc, secrets=self._secrets())
            raise MinerURequestError(url, exc.code, detail, secrets=self._secrets()) from exc
        except (URLError, TimeoutError, OSError) as exc:
            raise MinerURequestError(url, None, str(exc), secrets=self._secrets()) from exc

        try:
            status_value = getattr(response, "status", None)
            if status_value is None:
                status_value = response.getcode()
            status = int(status_value)
            response_headers = _headers_dict(getattr(response, "headers", None))
            raw = response.read()
        finally:
            close = getattr(response, "close", None)
            if callable(close):
                close()
        if status >= 400:
            raise MinerURequestError(
                url,
                status,
                _body_error_text(raw, secrets=self._secrets()),
                secrets=self._secrets(),
            )
        return _HTTPPayload(_decode_http_payload(raw, response_headers), status, response_headers)

    def _secrets(self) -> tuple[str, ...]:
        return tuple(
            value.strip()
            for value in (self.config.token, self.config.api_key)
            if value and value.strip()
        )

    def _wait_for_task(self, task_id: str, filename: str) -> Any:
        deadline = self._clock() + self.config.max_wait
        last_payload: Any = None
        while True:
            status_response = self._task_request(task_id, "status")
            last_payload = status_response.payload
            document = _select_document_payload(last_payload, filename)
            if _has_document_content(document):
                return document

            status = _status_value(last_payload)
            if status in _FAILED_STATES:
                raise MinerUError(
                    f"MinerU task {task_id} failed: "
                    f"{_redact_sensitive_text(_error_text(last_payload), secrets=self._secrets())}"
                )
            if status in _SUCCESS_STATES:
                result_response = self._task_request(task_id, "result")
                result = _select_document_payload(result_response.payload, filename)
                if _has_document_content(result):
                    return result
                raise MinerUError(f"MinerU task {task_id} completed without a document result")
            if self._clock() >= deadline:
                raise MinerUError(
                    f"MinerU task {task_id} did not complete within {self.config.max_wait:g}s"
                )
            if self.config.poll_interval:
                self._sleep(self.config.poll_interval)

    def _task_request(self, task_id: str, kind: str) -> _HTTPPayload:
        encoded = quote(str(task_id), safe="")
        if kind == "status":
            configured = self.config.status_endpoint
            fallbacks = (
                f"/tasks/{encoded}/status",
                f"/tasks/{encoded}",
                f"/task/{encoded}/status",
                f"/task/{encoded}",
            )
        else:
            configured = self.config.result_endpoint
            fallbacks = (
                f"/tasks/{encoded}/result",
                f"/task/{encoded}/result",
            )
        endpoints = _unique(
            _format_task_endpoint(configured, encoded),
            *fallbacks,
        )
        last_error: MinerURequestError | None = None
        for endpoint in endpoints:
            try:
                return self._request("GET", endpoint)
            except MinerURequestError as exc:
                last_error = exc
                if exc.status not in {404, 405}:
                    raise
        assert last_error is not None
        raise last_error


def convert_mineru_result(
    payload: JsonLike,
    *,
    pdf_path: Path,
    paper_id: str,
    title: str,
    config: MinerUConfig | None = None,
    result_name: str | None = None,
    execution_mode: str = "sync",
    task_id: str | None = None,
) -> ParsedContent:
    """Convert a MinerU JSON/ZIP result into the project's ``ParsedContent``.

    This public conversion function is useful for a worker that already owns
    HTTP transport or for offline fixtures.  It never performs a network call.
    """

    settings = config or MinerUConfig()
    path = Path(pdf_path)
    candidate = _select_document_payload(payload, result_name or path.name)
    if not _has_document_content(candidate):
        candidate = payload

    markdown = _extract_markdown(candidate)
    content_list = _extract_content_list(candidate)
    middle_json = _extract_middle_json(candidate)
    blocks = _content_blocks(content_list)
    if not blocks and middle_json is not None:
        blocks = _middle_blocks(middle_json)

    replacements: dict[str, str] = {}
    archive_files = _find_named_value(candidate, {"archive_files"})
    if isinstance(archive_files, Mapping):
        replacements.update(_materialize_archive_files(archive_files, path))

    extra_resources = _resource_candidates(candidate)
    replacements.update(_materialize_embedded_assets(blocks, extra_resources, path))
    for block in blocks:
        if block.reference in replacements:
            block.reference = replacements[block.reference]
    for resource in extra_resources:
        reference = _item_reference(resource)
        if reference in replacements:
            resource["_mineru_reference"] = replacements[reference]
    markdown = _rewrite_references(markdown, replacements)

    if not markdown.strip():
        markdown = _blocks_to_markdown(blocks, title)
    markdown = _normalise_markdown(markdown, title)
    markdown = _append_missing_render_blocks(markdown, blocks)
    markdown = _normalise_markdown(markdown, title)
    markdown = _enrich_markdown_headings(markdown, blocks, title)
    if not markdown.strip():
        raise MinerUError("MinerU returned no Markdown or textual content")

    spans = _block_spans(markdown, blocks)
    sections = _markdown_sections(
        markdown,
        paper_id=paper_id,
        title=title,
        spans=spans,
    )
    if not sections:
        raise MinerUError("MinerU content could not be converted into a document section")
    chunks = _make_chunks(sections, paper_id=paper_id, config=settings)
    text = _markdown_to_text(markdown).strip()
    if not text:
        text = "\n\n".join(section.content for section in sections).strip()
    text = text + ("\n" if text else "")

    render_resources = _render_resources(
        markdown,
        blocks,
        extra_resources,
        sections,
        path,
    )
    page_count = _page_count(candidate, middle_json, blocks)
    metadata = {
        "provider": "mineru",
        "result_name": result_name or path.name,
        "execution_mode": execution_mode,
        "task_id": task_id,
        "content_list_present": bool(content_list),
        "middle_json_present": middle_json is not None,
        "section_source": "markdown+mineru-locations" if blocks else "markdown",
        "resource_counts": {
            "images": len(render_resources["images"]),
            "tables": len(render_resources["tables"]),
        },
        "render_resources": render_resources,
    }
    return ParsedContent(
        markdown=markdown,
        text=text,
        sections=tuple(sections),
        chunks=tuple(chunks),
        page_count=page_count,
        parser="mineru-http",
        content_sha256=hashlib.sha256(text.encode("utf-8")).hexdigest(),
        metadata=metadata,
    )


def _first_env(env: Mapping[str, str], *names: str) -> str | None:
    for name in names:
        value = env.get(name)
        if value is not None and value.strip():
            return value.strip()
    return None


def _environment_file(root: str | Path | None) -> Path | None:
    if root is None:
        return None
    path = Path(root).expanduser()
    if path.is_file():
        return path
    candidate = path / ".env"
    return candidate if candidate.is_file() else None


def _read_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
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
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {'"', "'"}:
            value = value[1:-1]
        values[key.strip()] = value
    return values


def _parse_bool(value: str) -> bool:
    normalized = value.strip().lower()
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off"}:
        return False
    raise ValueError("boolean environment value must be true/false")


def _bool_text(value: bool) -> str:
    return "true" if value else "false"


def _endpoint_url(base_url: str, endpoint: str) -> str:
    if endpoint.startswith(("http://", "https://")):
        return endpoint
    base = base_url.rstrip("/")
    relative = endpoint.lstrip("/")
    if base.endswith("/api/v4") and relative.startswith("api/v4/"):
        relative = relative[len("api/v4/") :]
    return f"{base}/{relative}"


def _format_task_endpoint(endpoint: str, task_id: str) -> str:
    return endpoint.replace("{task_id}", task_id).replace("{id}", task_id)


def _format_batch_endpoint(endpoint: str, batch_id: str) -> str:
    return endpoint.replace("{batch_id}", quote(batch_id, safe="")).replace(
        "{id}", quote(batch_id, safe="")
    )


def _unique(*values: str) -> tuple[str, ...]:
    seen: set[str] = set()
    output: list[str] = []
    for value in values:
        if value not in seen:
            seen.add(value)
            output.append(value)
    return tuple(output)


def _multipart_body(
    pdf_path: Path,
    *,
    field_name: str,
    fields: Mapping[str, str],
) -> tuple[bytes, str]:
    boundary = f"----research-library-mineru-{uuid.uuid4().hex}"
    chunks: list[bytes] = []
    for name, value in fields.items():
        chunks.extend(
            [
                f"--{boundary}\r\n".encode(),
                f'Content-Disposition: form-data; name="{_quote_form_value(name)}"\r\n\r\n'.encode(),
                str(value).encode("utf-8"),
                b"\r\n",
            ]
        )
    filename = pdf_path.name.replace('"', "_")
    chunks.extend(
        [
            f"--{boundary}\r\n".encode(),
            (
                f'Content-Disposition: form-data; name="{_quote_form_value(field_name)}"; '
                f'filename="{filename}"\r\n'
            ).encode(),
            b"Content-Type: application/pdf\r\n\r\n",
            pdf_path.read_bytes(),
            b"\r\n",
            f"--{boundary}--\r\n".encode(),
        ]
    )
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def _quote_form_value(value: str) -> str:
    return value.replace("\\", "_").replace('"', "_").replace("\r", "_").replace("\n", "_")


def _headers_dict(headers: Any) -> dict[str, str]:
    if headers is None:
        return {}
    if isinstance(headers, Mapping):
        return {str(key): str(value) for key, value in headers.items()}
    items = getattr(headers, "items", None)
    if callable(items):
        return {str(key): str(value) for key, value in items()}
    return {}


_SENSITIVE_QUERY_RE = re.compile(
    r"(?i)([?&](?:token|api[_-]?key|authorization|access[_-]?token|signature|sig|credential|secret)=)[^&#\s]+"
)
_BEARER_RE = re.compile(r"(?i)\b(bearer|token)\s+[^\s,;]+")
_JWT_RE = re.compile(
    r"\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"
)


def _redact_sensitive_text(value: Any, *, secrets: Iterable[str] = ()) -> str:
    """Remove credentials from provider errors before they reach logs or UI."""

    text = str(value)
    for secret in secrets:
        candidate = str(secret).strip()
        if candidate:
            text = text.replace(candidate, "[redacted]")
    text = _SENSITIVE_QUERY_RE.sub(r"\1[redacted]", text)
    text = _BEARER_RE.sub(lambda match: f"{match.group(1)} [redacted]", text)
    return _JWT_RE.sub("[redacted-token]", text)


def _safe_url(url: str) -> str:
    """Keep an error's endpoint useful without retaining signed URL queries."""

    raw = _redact_sensitive_text(url)
    try:
        parsed = urlsplit(raw)
    except ValueError:
        return raw
    if not parsed.scheme or not parsed.netloc:
        return raw
    netloc = parsed.netloc.rsplit("@", 1)[-1]
    return urlunsplit((parsed.scheme, netloc, parsed.path, "", ""))


def _response_error_text(error: HTTPError, *, secrets: Iterable[str] = ()) -> str:
    try:
        raw = error.read()
    except Exception:  # noqa: BLE001 - the HTTP error itself is enough
        return _redact_sensitive_text(str(error.reason or error), secrets=secrets)
    detail = _body_error_text(raw, secrets=secrets)
    if detail in {"empty response", "unknown error"} and error.reason:
        return _redact_sensitive_text(str(error.reason), secrets=secrets)
    return _redact_sensitive_text(detail or str(error.reason or error), secrets=secrets)


def _body_error_text(raw: bytes, *, secrets: Iterable[str] = ()) -> str:
    text = raw.decode("utf-8", errors="replace").strip()
    if not text:
        return "empty response"
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        value = text
    if isinstance(value, Mapping):
        message = _error_text(value)
        if message:
            return _redact_sensitive_text(message[:1000], secrets=secrets)
    return _redact_sensitive_text(str(value)[:1000], secrets=secrets)


def _decode_http_payload(raw: bytes, headers: Mapping[str, str]) -> Any:
    content_type = " ".join(
        value.lower() for key, value in headers.items() if key.lower() == "content-type"
    )
    if "zip" in content_type or raw[:2] == b"PK":
        return _decode_zip_payload(raw)
    if not raw:
        return {}
    text = raw.decode("utf-8-sig", errors="replace")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return {"md_content": text}


def _raise_for_api_code(payload: Any, *, secrets: Iterable[str] = ()) -> None:
    if not isinstance(payload, Mapping):
        return
    code = _find_named_value(payload, {"code", "error_code", "errorcode"})
    if code in (None, "", 0, "0", 200, "200", "success", "ok"):
        return
    message = _redact_sensitive_text(_error_text(payload), secrets=secrets)
    raise MinerUError(f"MinerU API returned code {code}: {message}")


def _cloud_batch_id(payload: Any) -> str | None:
    value = _find_named_value(payload, {"batch_id", "batchid"})
    if value is None or not str(value).strip():
        return None
    return str(value).strip()


def _cloud_upload_urls(payload: Any) -> list[str]:
    value = _find_named_value(payload, {"file_urls", "fileurls", "upload_urls", "uploadurls"})
    if isinstance(value, Mapping):
        value = list(value.values())
    if not isinstance(value, list):
        return []
    return [str(item).strip() for item in value if isinstance(item, str) and item.strip()]


def _cloud_file_result(payload: Any, filename: str) -> Mapping[str, Any] | None:
    values = _find_named_value(payload, {"extract_result", "extract_results", "extractresult"})
    if isinstance(values, Mapping):
        if filename in values and isinstance(values[filename], Mapping):
            return values[filename]
        values = list(values.values())
    if isinstance(values, list):
        fallback: Mapping[str, Any] | None = None
        for value in values:
            if not isinstance(value, Mapping):
                continue
            fallback = value
            name = value.get("file_name") or value.get("filename") or value.get("name")
            if name == filename:
                return value
        return fallback
    if isinstance(payload, Mapping):
        name = payload.get("file_name") or payload.get("filename") or payload.get("name")
        if name == filename:
            return payload
    return None


def _cloud_result_url(payload: Any) -> str | None:
    value = _find_named_value(
        payload,
        {"full_zip_url", "fullzipurl", "zip_url", "zipurl", "result_url", "resulturl", "url"},
    )
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _decode_zip_payload(raw: bytes) -> dict[str, Any]:
    archive: dict[str, bytes] = {}
    markdown = ""
    content_list: Any = None
    middle_json: Any = None
    with zipfile.ZipFile(BytesIO(raw)) as bundle:
        for info in bundle.infolist():
            if info.is_dir():
                continue
            name = info.filename.replace("\\", "/")
            data = bundle.read(info)
            archive[name] = data
            lower = name.lower()
            if lower.endswith((".md", ".markdown")) and not markdown:
                markdown = data.decode("utf-8", errors="replace")
            elif lower.endswith("content_list.json"):
                content_list = _json_bytes(data)
            elif lower.endswith("middle.json") or lower.endswith("middle_json.json"):
                middle_json = _json_bytes(data)
    result: dict[str, Any] = {"archive_files": archive}
    if markdown:
        result["md_content"] = markdown
    if content_list is not None:
        result["content_list"] = content_list
    if middle_json is not None:
        result["middle_json"] = middle_json
    return result


def _json_bytes(raw: bytes) -> Any:
    try:
        return json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None


_DOCUMENT_KEYS = {
    "md_content",
    "markdown",
    "markdown_content",
    "md",
    "mdcontent",
    "content_list",
    "contentlist",
    "middle_json",
    "middlejson",
    "model_json",
    "model_output",
}
_WRAPPER_KEYS = {
    "data",
    "result",
    "results",
    "output",
    "task_result",
    "taskresult",
    "file",
    "files",
}


def _select_document_payload(payload: Any, filename: str) -> Any:
    if isinstance(payload, list):
        return {"content_list": payload}
    visited: set[int] = set()

    def visit(value: Any, depth: int = 0) -> Any:
        if depth > 8 or id(value) in visited:
            return None
        if isinstance(value, list):
            if value and all(isinstance(item, Mapping) for item in value):
                for item in value:
                    if _has_document_content(item):
                        selected = visit(item, depth + 1)
                        if selected is not None:
                            return selected
                return {"content_list": value}
            return None
        if not isinstance(value, Mapping):
            return None
        visited.add(id(value))
        if _has_document_content(value):
            return value
        for key, nested in value.items():
            if str(key) == filename and _has_document_content(nested):
                return nested
        for key, nested in value.items():
            normalized = str(key).lower().replace("-", "_")
            if normalized in _WRAPPER_KEYS:
                if isinstance(nested, Mapping) and filename in nested:
                    selected = visit(nested[filename], depth + 1)
                    if selected is not None:
                        return selected
                selected = visit(nested, depth + 1)
                if selected is not None:
                    return selected
        for nested in value.values():
            if isinstance(nested, (Mapping, list)):
                selected = visit(nested, depth + 1)
                if selected is not None:
                    return selected
        return None

    selected = visit(payload)
    return selected if selected is not None else {}


def _has_document_content(value: Any) -> bool:
    if isinstance(value, list):
        return bool(value)
    if not isinstance(value, Mapping):
        return False
    for key, nested in value.items():
        normalized = str(key).lower().replace("-", "_")
        if normalized in _DOCUMENT_KEYS:
            if normalized in {"content_list", "contentlist"} and isinstance(nested, str):
                nested = _parse_json_string(nested)
            if nested not in (None, "", [], {}):
                return True
        if normalized == "content" and isinstance(nested, (str, list)) and nested:
            return True
    return False


def _find_named_value(value: Any, names: set[str], depth: int = 0) -> Any:
    if depth > 8 or not isinstance(value, (Mapping, list)):
        return None
    if isinstance(value, Mapping):
        for key, nested in value.items():
            if str(key).lower().replace("-", "_") in names:
                return nested
        for key, nested in value.items():
            normalized = str(key).lower().replace("-", "_")
            if normalized in _WRAPPER_KEYS or isinstance(nested, (Mapping, list)):
                found = _find_named_value(nested, names, depth + 1)
                if found is not None:
                    return found
    else:
        for nested in value:
            found = _find_named_value(nested, names, depth + 1)
            if found is not None:
                return found
    return None


def _find_named_values(value: Any, names: set[str], depth: int = 0) -> list[Any]:
    if depth > 8 or not isinstance(value, (Mapping, list)):
        return []
    output: list[Any] = []
    if isinstance(value, Mapping):
        for key, nested in value.items():
            normalized = str(key).lower().replace("-", "_")
            if normalized in names:
                output.append(nested)
            elif isinstance(nested, (Mapping, list)):
                output.extend(_find_named_values(nested, names, depth + 1))
    else:
        for nested in value:
            output.extend(_find_named_values(nested, names, depth + 1))
    return output


def _find_named_text(value: Any, names: set[str]) -> str:
    found = _find_named_value(value, names)
    if isinstance(found, str):
        return found.strip()
    return ""


def _extract_markdown(value: Any) -> str:
    found = _find_named_text(
        value,
        {"md_content", "markdown", "markdown_content", "md", "mdcontent"},
    )
    if found:
        return found
    if _find_named_value(value, {"content_list", "contentlist"}) is not None:
        return ""
    content = _find_named_value(value, {"content"})
    if isinstance(content, str):
        return content.strip()
    return ""


def _extract_content_list(value: Any) -> list[Any]:
    found = _find_named_value(value, {"content_list", "contentlist"})
    if found is None:
        found = _find_named_value(value, {"content"})
    if isinstance(found, str):
        found = _parse_json_string(found)
    if isinstance(found, list):
        return found
    return []


def _extract_middle_json(value: Any) -> Any:
    found = _find_named_value(value, {"middle_json", "middlejson", "model_json", "model_output"})
    if isinstance(found, str):
        return _parse_json_string(found)
    return found


def _parse_json_string(value: str) -> Any:
    try:
        return json.loads(value)
    except json.JSONDecodeError:
        return None


def _content_blocks(items: Sequence[Any]) -> list[_MinerUBlock]:
    blocks: list[_MinerUBlock] = []
    for item in items:
        if not isinstance(item, Mapping):
            continue
        kind = str(item.get("type") or item.get("kind") or "text").lower()
        page = _page_number(item)
        level = _int_value(item.get("text_level", item.get("level")))
        text = _item_text(item)
        reference = _item_reference(item)
        caption = _caption_text(item)
        if kind in {"image", "figure", "img", "picture"}:
            blocks.append(
                _MinerUBlock(
                    kind="image",
                    page=page,
                    reference=reference,
                    alt_text=caption or str(item.get("alt") or "Figure").strip(),
                    metadata=_small_metadata(item),
                    asset_value=_asset_value(item),
                    asset_mime=_asset_mime(item),
                )
            )
            continue
        if kind in {"table", "tabular"}:
            body = _table_body(item)
            blocks.append(
                _MinerUBlock(
                    kind="table",
                    text=caption,
                    page=page,
                    reference=reference,
                    alt_text=caption or "Table",
                    table_content=body,
                    metadata=_small_metadata(item),
                    asset_value=_asset_value(item),
                    asset_mime=_asset_mime(item),
                )
            )
            continue
        if kind in {"discarded", "discard", "page_header", "page_footer"} and not text:
            continue
        if not text:
            continue
        if kind in {"title", "heading", "section", "header"} and not level:
            level = 1
        blocks.append(
            _MinerUBlock(
                kind="text",
                text=text,
                page=page,
                level=level if level and level > 0 else None,
                metadata=_small_metadata(item),
            )
        )
    return blocks


def _middle_blocks(value: Any) -> list[_MinerUBlock]:
    if not isinstance(value, Mapping):
        return []
    pages = _find_named_value(value, {"pdf_info", "pages"})
    blocks: list[_MinerUBlock] = []
    if isinstance(pages, list):
        for index, page_value in enumerate(pages):
            if not isinstance(page_value, Mapping):
                continue
            page_items = (
                page_value.get("preproc_blocks")
                or page_value.get("para_blocks")
                or page_value.get("blocks")
                or page_value.get("content")
                or []
            )
            if not isinstance(page_items, list):
                continue
            normalized_items: list[dict[str, Any]] = []
            for item in page_items:
                if not isinstance(item, Mapping):
                    continue
                normalized = dict(item)
                normalized.setdefault("page_idx", index)
                if not normalized.get("text") and normalized.get("lines"):
                    normalized["text"] = _line_text(normalized.get("lines"))
                normalized_items.append(normalized)
            blocks.extend(_content_blocks(normalized_items))
        if blocks:
            return blocks
    return _middle_blocks_recursive(value)


def _middle_blocks_recursive(value: Any, depth: int = 0) -> list[_MinerUBlock]:
    if depth > 8:
        return []
    if isinstance(value, Mapping):
        for key in ("preproc_blocks", "para_blocks", "blocks"):
            items = value.get(key)
            if isinstance(items, list):
                normalized = []
                for item in items:
                    if isinstance(item, Mapping):
                        item_copy = dict(item)
                        if not item_copy.get("text") and item_copy.get("lines"):
                            item_copy["text"] = _line_text(item_copy["lines"])
                        normalized.append(item_copy)
                blocks = _content_blocks(normalized)
                if blocks:
                    return blocks
        for nested in value.values():
            if isinstance(nested, (Mapping, list)):
                blocks = _middle_blocks_recursive(nested, depth + 1)
                if blocks:
                    return blocks
    elif isinstance(value, list):
        for nested in value:
            blocks = _middle_blocks_recursive(nested, depth + 1)
            if blocks:
                return blocks
    return []


def _item_text(item: Mapping[str, Any]) -> str:
    value = item.get("text")
    if value is None:
        value = item.get("content")
    if value is None and item.get("lines"):
        value = _line_text(item.get("lines"))
    return _coerce_text(value)


def _line_text(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, Mapping):
        for key in ("content", "text", "value"):
            if key in value:
                return _coerce_text(value[key])
        return " ".join(_line_text(item) for item in value.values())
    if isinstance(value, list):
        return " ".join(_line_text(item) for item in value)
    return ""


def _coerce_text(value: Any) -> str:
    if isinstance(value, str):
        return _normalise_text(value)
    if isinstance(value, (list, tuple)):
        return _normalise_text(" ".join(_coerce_text(item) for item in value))
    if isinstance(value, Mapping):
        return _line_text(value)
    return "" if value is None else _normalise_text(str(value))


def _normalise_text(value: str) -> str:
    value = value.replace("\r\n", "\n").replace("\r", "\n").replace("\u00a0", " ")
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in value.split("\n")]
    while lines and not lines[0]:
        lines.pop(0)
    while lines and not lines[-1]:
        lines.pop()
    return "\n".join(lines)


def _item_reference(item: Mapping[str, Any]) -> str:
    for key in ("img_path", "image_path", "path", "uri", "url", "reference", "asset"):
        value = item.get(key)
        if isinstance(value, Mapping):
            value = value.get("path") or value.get("uri") or value.get("url")
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _caption_text(item: Mapping[str, Any]) -> str:
    for key in ("image_caption", "table_caption", "caption", "alt", "title"):
        value = item.get(key)
        text = _coerce_text(value)
        if text:
            return text.replace("\n", " ").strip()
    return ""


def _table_body(item: Mapping[str, Any]) -> str:
    for key in ("table_body", "table_html", "html", "markdown", "table_text", "body"):
        value = item.get(key)
        text = _coerce_text(value)
        if text:
            return text
    value = item.get("table")
    if isinstance(value, Mapping):
        return _coerce_text(value.get("html") or value.get("markdown") or value.get("body"))
    return _coerce_text(value)


def _small_metadata(item: Mapping[str, Any]) -> dict[str, Any]:
    metadata: dict[str, Any] = {}
    for key in ("page_idx", "page_number", "text_level", "level", "type", "bbox", "id"):
        value = item.get(key)
        if isinstance(value, (str, int, float, bool)) or value is None:
            if value is not None:
                metadata[key] = value
        elif key == "bbox" and isinstance(value, (list, tuple)):
            metadata[key] = list(value[:4])
    return metadata


def _page_number(item: Mapping[str, Any], default: int | None = None) -> int | None:
    if "page_idx" in item:
        value = _int_value(item.get("page_idx"))
        return value + 1 if value is not None and value >= 0 else default
    for key in ("page_number", "page", "page_num"):
        value = _int_value(item.get(key))
        if value is not None and value > 0:
            return value
    return default


def _int_value(value: Any) -> int | None:
    try:
        if value is None or value == "":
            return None
        return int(value)
    except (TypeError, ValueError):
        return None


def _asset_value(item: Mapping[str, Any]) -> str | bytes | None:
    for key in ("image_base64", "base64", "data_base64", "image_data", "file_data", "bytes"):
        value = item.get(key)
        if isinstance(value, (str, bytes)):
            return value
    value = item.get("data")
    if isinstance(value, str) and value.startswith("data:"):
        return value
    if isinstance(value, str) and str(item.get("encoding", "")).lower() == "base64":
        return value
    return None


def _asset_mime(item: Mapping[str, Any]) -> str | None:
    for key in ("mime_type", "mime", "content_type", "media_type"):
        value = item.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip().lower()
    return None


def _resource_candidates(value: Any) -> list[dict[str, Any]]:
    candidates: list[dict[str, Any]] = []
    seen: set[int] = set()
    image_ids = {id(raw) for raw in _find_named_values(value, {"images"})}
    for raw in _find_named_values(value, {"images", "tables", "resources", "assets"}):
        if id(raw) in seen:
            continue
        seen.add(id(raw))
        kind_hint = "image" if id(raw) in image_ids else "table"
        candidates.extend(_flatten_resource_value(raw, kind_hint))
    return candidates


def _flatten_resource_value(value: Any, kind_hint: str) -> list[dict[str, Any]]:
    if isinstance(value, list):
        return [dict(item) for item in value if isinstance(item, Mapping)]
    if isinstance(value, Mapping):
        if any(key in value for key in ("path", "img_path", "reference", "url", "base64", "data")):
            item = dict(value)
            item.setdefault("type", kind_hint)
            return [item]
        output: list[dict[str, Any]] = []
        for name, nested in value.items():
            if isinstance(nested, Mapping):
                item = dict(nested)
                item.setdefault("reference", str(name))
                item.setdefault("type", kind_hint)
                output.append(item)
            elif isinstance(nested, (str, bytes)):
                output.append({"reference": str(name), "data": nested, "type": kind_hint})
        return output
    return []


def _materialize_archive_files(value: Mapping[Any, Any], pdf_path: Path) -> dict[str, str]:
    replacements: dict[str, str] = {}
    root = pdf_path.parent / "mineru_assets" / "archive"
    for raw_name, raw_data in value.items():
        if not isinstance(raw_name, str) or not isinstance(raw_data, (bytes, bytearray)):
            continue
        parts = _safe_relative_parts(raw_name)
        if not parts or not _is_render_asset(raw_name):
            continue
        target = root.joinpath(*parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(bytes(raw_data))
        reference = "/".join(("mineru_assets", "archive", *parts))
        replacements[raw_name] = reference
        replacements[raw_name.lstrip("./")] = reference
        for index, part in enumerate(parts):
            if part.lower() in {"images", "image", "figures", "figure", "assets"}:
                suffix = "/".join(parts[index:])
                replacements[suffix] = reference
                replacements[f"./{suffix}"] = reference
    return replacements


def _materialize_embedded_assets(
    blocks: list[_MinerUBlock],
    resources: list[dict[str, Any]],
    pdf_path: Path,
) -> dict[str, str]:
    replacements: dict[str, str] = {}
    counter = 0
    for block in blocks:
        if block.asset_value is None:
            continue
        old_reference = block.reference
        new_reference = _write_asset(
            block.asset_value,
            block.asset_mime,
            old_reference,
            pdf_path,
            kind=block.kind,
            ordinal=counter,
        )
        counter += 1
        if new_reference:
            block.reference = new_reference
            if old_reference:
                replacements[old_reference] = new_reference
            if isinstance(block.asset_value, str) and block.asset_value.startswith("data:"):
                replacements[block.asset_value] = new_reference
    for item in resources:
        value = _asset_value(item)
        if value is None:
            continue
        old_reference = _item_reference(item)
        kind = _resource_kind(item)
        new_reference = _write_asset(
            value,
            _asset_mime(item),
            old_reference,
            pdf_path,
            kind=kind,
            ordinal=counter,
        )
        counter += 1
        if new_reference:
            item["_mineru_reference"] = new_reference
            if old_reference:
                replacements[old_reference] = new_reference
            if isinstance(value, str) and value.startswith("data:"):
                replacements[value] = new_reference
    return replacements


def _write_asset(
    value: str | bytes,
    mime: str | None,
    reference: str,
    pdf_path: Path,
    *,
    kind: str,
    ordinal: int,
) -> str | None:
    decoded = _decode_asset(value)
    if decoded is None:
        return None
    data, data_mime = decoded
    extension = _asset_extension(reference, mime or data_mime, kind)
    filename = f"{_safe_stem(reference) or kind}-{ordinal}{extension}"
    directory = pdf_path.parent / "mineru_assets"
    directory.mkdir(parents=True, exist_ok=True)
    (directory / filename).write_bytes(data)
    return f"mineru_assets/{filename}"


def _decode_asset(value: str | bytes) -> tuple[bytes, str | None] | None:
    if isinstance(value, bytes):
        return value, None
    text = value.strip()
    mime: str | None = None
    if text.startswith("data:"):
        header, separator, encoded = text.partition(",")
        if not separator or ";base64" not in header.lower():
            return None
        mime = header[5:].split(";", 1)[0] or None
        text = encoded
    try:
        decoded = base64.b64decode(re.sub(r"\s+", "", text), validate=True)
    except (ValueError, base64.binascii.Error):
        return None
    return decoded, mime


def _asset_extension(reference: str, mime: str | None, kind: str) -> str:
    suffix = Path(reference.split("?", 1)[0]).suffix.lower()
    if suffix in {".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".bmp", ".tif", ".tiff"}:
        return suffix
    guessed = mimetypes.guess_extension(mime or "") if mime else None
    if guessed:
        return guessed
    return ".png" if kind == "image" else ".bin"


def _safe_stem(reference: str) -> str:
    value = Path(reference.split("?", 1)[0]).stem
    value = re.sub(r"[^A-Za-z0-9_-]+", "_", value).strip("._")
    return value[:80]


def _safe_relative_parts(value: str) -> tuple[str, ...] | None:
    path = PurePosixPath(value.replace("\\", "/"))
    if path.is_absolute() or any(part in {"", ".", ".."} for part in path.parts):
        return None
    return tuple(path.parts)


def _is_render_asset(value: str) -> bool:
    return Path(value).suffix.lower() in {
        ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".bmp", ".tif", ".tiff",
    }


def _rewrite_references(markdown: str, replacements: Mapping[str, str]) -> str:
    output = markdown
    for old, new in sorted(replacements.items(), key=lambda item: len(item[0]), reverse=True):
        if old:
            output = output.replace(old, new)
    return output


def _blocks_to_markdown(blocks: Sequence[_MinerUBlock], title: str) -> str:
    output = [f"# {_clean_title(title)}", ""]
    for block in blocks:
        rendered = _block_markdown(block)
        if not rendered:
            continue
        if block.kind == "text" and block.level:
            output.extend([f"{'#' * min(6, max(2, block.level + 1))} {rendered}", ""])
        else:
            output.extend([rendered, ""])
    return "\n".join(output).strip() + "\n"


def _block_markdown(block: _MinerUBlock) -> str:
    if block.kind == "image":
        if not block.reference:
            return f"[{block.alt_text or 'Image unavailable'}]"
        return f"![{block.alt_text or 'Figure'}]({block.reference})"
    if block.kind == "table":
        if block.table_content:
            return block.table_content
        if block.reference:
            return f"![{block.alt_text or 'Table'}]({block.reference})"
        return ""
    return block.text.strip()


def _normalise_markdown(markdown: str, title: str) -> str:
    value = markdown.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not value:
        return ""
    value = _normalise_html_assets(value)
    value = _normalise_html_tables(value)
    if not re.match(r"^\s*#{1,6}\s+\S", value):
        value = f"# {_clean_title(title)}\n\n{value}"
    return value.rstrip() + "\n"


def _enrich_markdown_headings(
    markdown: str,
    blocks: Sequence[_MinerUBlock],
    title: str,
) -> str:
    """Use MinerU's structural levels when its Markdown omitted section headings."""
    headings = _markdown_headings(markdown)
    if any(heading.level > 1 for heading in headings):
        return markdown
    candidates = [
        block
        for block in blocks
        if block.kind == "text"
        and block.level
        and block.text.strip()
        and _normalise_heading_title(block.text) != _normalise_heading_title(title)
    ]
    if not candidates:
        return markdown
    replacements: list[tuple[int, int, str]] = []
    cursor = 0
    for block in candidates:
        anchor = block.text.strip()
        position = markdown.find(anchor, cursor)
        if position < 0:
            continue
        line_start = markdown.rfind("\n", 0, position) + 1
        if markdown[line_start:position].lstrip().startswith("#"):
            cursor = position + len(anchor)
            continue
        level = "#" * min(6, max(2, int(block.level) + 1))
        replacements.append((position, position + len(anchor), f"{level} {anchor}"))
        cursor = position + len(anchor)
    for start, end, replacement in reversed(replacements):
        markdown = markdown[:start] + replacement + markdown[end:]
    return markdown


def _append_missing_render_blocks(markdown: str, blocks: Sequence[_MinerUBlock]) -> str:
    """Keep content-list figures/tables visible when a server omits them from Markdown."""
    missing: list[str] = []
    for block in blocks:
        if block.kind not in {"image", "table"}:
            continue
        rendered = _block_markdown(block).strip()
        if not rendered:
            continue
        anchor = block.reference.strip() if block.kind == "image" else rendered
        if anchor and anchor not in markdown:
            missing.append(rendered)
    return markdown.rstrip() + ("\n\n" + "\n\n".join(missing) if missing else "") + "\n"


def _normalise_html_assets(value: str) -> str:
    """Convert MinerU's occasional raw image tags to renderer-safe Markdown."""
    pattern = re.compile(
        r"<img\b[^>]*?\bsrc\s*=\s*(?:(['\"])(.*?)\1|([^\s>]+))[^>]*>",
        re.IGNORECASE,
    )

    def replace(match: re.Match[str]) -> str:
        reference = (match.group(2) or match.group(3) or "").strip()
        if not reference:
            return ""
        attributes = match.group(0)
        alt_match = re.search(
            r"\balt\s*=\s*(?:(['\"])(.*?)\1|([^\s>]+))",
            attributes,
            re.IGNORECASE,
        )
        alt = (alt_match.group(2) or alt_match.group(3) or "图") if alt_match else "图"
        return f"![{unescape(alt).strip()}]({reference})"

    return pattern.sub(replace, value)


def _normalise_html_tables(value: str) -> str:
    """Flatten simple HTML tables into Markdown so the static renderer can display them."""
    pattern = re.compile(r"<table\b[^>]*>.*?</table>", re.IGNORECASE | re.DOTALL)

    def replace(match: re.Match[str]) -> str:
        rows: list[list[str]] = []
        for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", match.group(0), re.IGNORECASE | re.DOTALL):
            cells: list[str] = []
            for cell in re.findall(
                r"<(?:th|td)\b[^>]*>(.*?)</(?:th|td)>",
                row,
                re.IGNORECASE | re.DOTALL,
            ):
                text = re.sub(r"<[^>]+>", " ", cell)
                text = re.sub(r"\s+", " ", unescape(text)).strip().replace("|", "\\|")
                cells.append(text)
            if cells:
                rows.append(cells)
        if not rows:
            return ""
        width = max(len(row) for row in rows)
        rows = [row + [""] * (width - len(row)) for row in rows]
        output = ["| " + " | ".join(rows[0]) + " |", "| " + " | ".join("---" for _ in range(width)) + " |"]
        output.extend("| " + " | ".join(row) + " |" for row in rows[1:])
        return "\n" + "\n".join(output) + "\n"

    return pattern.sub(replace, value)


def _clean_title(title: str) -> str:
    return re.sub(r"\s+", " ", title.replace("\n", " ")).strip() or "Untitled"


def _block_spans(markdown: str, blocks: Sequence[_MinerUBlock]) -> list[tuple[int, int, int]]:
    spans: list[tuple[int, int, int]] = []
    cursor = 0
    for block in blocks:
        anchor = block.text.strip() if block.kind == "text" else block.reference.strip()
        if not anchor:
            continue
        position = markdown.find(anchor, cursor)
        if position < 0:
            position = markdown.find(anchor)
        if position < 0:
            continue
        end = position + len(anchor)
        if block.page is not None:
            spans.append((position, end, block.page))
        cursor = end
    return spans


def _markdown_headings(markdown: str) -> list[_Heading]:
    headings: list[_Heading] = []
    offset = 0
    fenced = False
    lines = markdown.splitlines(keepends=True)
    for index, raw_line in enumerate(lines):
        line = raw_line.rstrip("\r\n")
        if re.match(r"^\s{0,3}(```|~~~)", line):
            fenced = not fenced
            offset += len(raw_line)
            continue
        if not fenced:
            match = re.match(r"^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$", line)
            if match:
                title = match.group(2).strip()
                headings.append(
                    _Heading(offset, offset + len(raw_line), len(match.group(1)), title)
                )
            elif index + 1 < len(lines) and line.strip() and re.match(
                r"^\s*(=+|-+)\s*$", lines[index + 1].rstrip("\r\n")
            ):
                level = 1 if "=" in lines[index + 1] else 2
                headings.append(_Heading(offset, offset + len(raw_line), level, line.strip()))
        offset += len(raw_line)
    return headings


def _markdown_sections(
    markdown: str,
    *,
    paper_id: str,
    title: str,
    spans: Sequence[tuple[int, int, int]],
) -> list[DocumentSection]:
    headings = _markdown_headings(markdown)
    root_heading: _Heading | None = None
    target_title = _normalise_heading_title(title)
    for heading in headings:
        if heading.level == 1 and _normalise_heading_title(heading.title) == target_title:
            root_heading = heading
            break
    content_start = root_heading.end if root_heading else 0
    section_headings = [heading for heading in headings if heading is not root_heading]
    sections: list[DocumentSection] = []

    first_heading_offset = section_headings[0].offset if section_headings else len(markdown)
    preamble = _clean_section_content(markdown[content_start:first_heading_offset])
    if preamble:
        sections.append(
            _section(
                paper_id,
                title=_clean_title(title),
                level=1,
                content=preamble,
                ordinal=len(sections),
                pages=_pages_for_range(content_start, first_heading_offset, markdown, spans),
            )
        )

    for index, heading in enumerate(section_headings):
        end = section_headings[index + 1].offset if index + 1 < len(section_headings) else len(markdown)
        content = _clean_section_content(markdown[heading.end:end])
        if not content:
            continue
        sections.append(
            _section(
                paper_id,
                title=heading.title,
                level=max(1, heading.level - 1) if heading.level > 1 else 1,
                content=content,
                ordinal=len(sections),
                pages=_pages_for_range(heading.offset, end, markdown, spans),
            )
        )
    if sections:
        return sections

    fallback = _clean_section_content(markdown[content_start:]) or _clean_section_content(markdown)
    if not fallback:
        return []
    return [
        _section(
            paper_id,
            title=_clean_title(title),
            level=1,
            content=fallback,
            ordinal=0,
            pages=_pages_for_range(content_start, len(markdown), markdown, spans),
        )
    ]


def _normalise_heading_title(value: str) -> str:
    return re.sub(r"[^a-z0-9\u4e00-\u9fff]+", "", value.lower())


def _clean_section_content(value: str) -> str:
    value = re.sub(r"<!--\s*pages?\s*:\s*[^>]+-->\s*", "", value, flags=re.IGNORECASE)
    return value.strip()


def _pages_for_range(
    start: int,
    end: int,
    markdown: str,
    spans: Sequence[tuple[int, int, int]],
) -> tuple[int | None, int | None]:
    pages = [page for span_start, span_end, page in spans if span_start < end and span_end > start]
    comment_pattern = re.compile(r"<!--\s*pages?\s*:\s*(\d+)(?:\s*[-:]\s*(\d+))?\s*-->", re.IGNORECASE)
    for match in comment_pattern.finditer(markdown, start, end):
        pages.append(int(match.group(1)))
        if match.group(2):
            pages.append(int(match.group(2)))
    return (min(pages), max(pages)) if pages else (None, None)


def _section(
    paper_id: str,
    *,
    title: str,
    level: int,
    content: str,
    ordinal: int,
    pages: tuple[int | None, int | None],
) -> DocumentSection:
    return DocumentSection(
        section_id=f"{paper_id}:section:{ordinal}",
        paper_id=paper_id,
        title=title.strip() or "Untitled",
        level=level,
        content=content,
        page_start=pages[0],
        page_end=pages[1],
        ordinal=ordinal,
    )


def _make_chunks(
    sections: Sequence[DocumentSection],
    *,
    paper_id: str,
    config: MinerUConfig,
) -> list[DocumentChunk]:
    chunks: list[DocumentChunk] = []
    for section in sections:
        units = [unit.strip() for unit in re.split(r"\n\s*\n", section.content) if unit.strip()]
        if not units:
            units = [section.content.strip()] if section.content.strip() else []
        current = ""
        for unit in units:
            for piece in _split_text(unit, config.chunk_size):
                if len(piece) >= config.chunk_size:
                    if current:
                        chunks.append(_chunk(chunks, paper_id, section, current))
                        current = ""
                    chunks.append(_chunk(chunks, paper_id, section, piece))
                    continue
                candidate = f"{current}\n\n{piece}".strip() if current else piece
                if current and len(candidate) > config.chunk_size:
                    chunks.append(_chunk(chunks, paper_id, section, current))
                    overlap = current[-config.chunk_overlap :].strip() if config.chunk_overlap else ""
                    combined = f"{overlap}\n\n{piece}".strip() if overlap else piece
                    current = combined if len(combined) <= config.chunk_size else piece
                else:
                    current = candidate
        if current:
            chunks.append(_chunk(chunks, paper_id, section, current))
    return chunks


def _split_text(value: str, size: int) -> list[str]:
    if len(value) <= size:
        return [value]
    pieces: list[str] = []
    remaining = value.strip()
    while len(remaining) > size:
        cut = max(remaining.rfind("\n", 0, size), remaining.rfind(" ", 0, size))
        if cut < max(1, size // 2):
            cut = size
        pieces.append(remaining[:cut].strip())
        remaining = remaining[cut:].strip()
    if remaining:
        pieces.append(remaining)
    return pieces


def _chunk(
    existing: Sequence[DocumentChunk],
    paper_id: str,
    section: DocumentSection,
    content: str,
) -> DocumentChunk:
    ordinal = len(existing)
    return DocumentChunk(
        chunk_id=f"{paper_id}:chunk:{ordinal}",
        paper_id=paper_id,
        section_id=section.section_id,
        content=content,
        page_start=section.page_start,
        page_end=section.page_end,
        ordinal=ordinal,
        metadata={
            "source": "mineru",
            "section_ordinal": section.ordinal,
            "char_count": len(content),
        },
    )


def _markdown_to_text(markdown: str) -> str:
    value = re.sub(r"<!--.*?-->", "", markdown, flags=re.DOTALL)
    value = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", value)
    value = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", value)
    value = re.sub(r"^\s{0,3}#{1,6}\s+", "", value, flags=re.MULTILINE)
    value = re.sub(r"<[^>]+>", " ", value)
    value = value.replace("|", " ")
    lines: list[str] = []
    for line in value.splitlines():
        if re.fullmatch(r"\s*:?-{3,}:?(?:\s+\|\s*:?-{3,}:?)*\s*", line):
            continue
        line = re.sub(r"[ \t]+", " ", line).strip()
        if line:
            lines.append(line)
    return "\n\n".join(lines)


def _page_count(value: Any, middle_json: Any, blocks: Sequence[_MinerUBlock]) -> int | None:
    for key in ("page_count", "page_num", "total_pages", "pages"):
        found = _find_named_value(value, {key})
        number = _int_value(found)
        if number and number > 0:
            return number
    if isinstance(middle_json, Mapping):
        pages = _find_named_value(middle_json, {"pdf_info", "pages"})
        if isinstance(pages, list) and pages:
            return len(pages)
    page_numbers = [block.page for block in blocks if block.page]
    return max(page_numbers) if page_numbers else None


def _resource_kind(item: Mapping[str, Any]) -> str:
    kind = str(item.get("resource_type") or item.get("kind") or item.get("type") or "image").lower()
    return "table" if kind in {"table", "tabular"} else "image"


def _resource_reference(item: Mapping[str, Any]) -> str:
    return str(item.get("_mineru_reference") or _item_reference(item) or "").strip()


def _render_resources(
    markdown: str,
    blocks: Sequence[_MinerUBlock],
    extra_resources: Sequence[Mapping[str, Any]],
    sections: Sequence[DocumentSection],
    pdf_path: Path,
) -> dict[str, Any]:
    images: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()

    def add(kind: str, item: dict[str, Any]) -> None:
        reference = str(item.get("reference") or "")
        key = (kind, reference)
        if key in seen:
            return
        seen.add(key)
        (images if kind == "image" else tables).append(item)

    for index, block in enumerate(blocks):
        if block.kind not in {"image", "table"}:
            continue
        kind = block.kind
        reference = block.reference
        content = block.table_content
        metadata = {
            key: value
            for key, value in block.metadata.items()
            if key not in {"asset_value", "asset_data"}
        }
        metadata["source"] = "mineru_content_list"
        if content:
            metadata["content"] = content
        entry = {
            "resource_type": kind,
            "reference": reference,
            "alt_text": block.alt_text,
            "ordinal": index,
            "status": _resource_status(reference, pdf_path, kind, content),
            "metadata": metadata,
        }
        if block.page:
            entry["page_start"] = block.page
            entry["page_end"] = block.page
            section = _section_for_page(sections, block.page)
            if section:
                entry["section_id"] = section.section_id
        add(kind, entry)

    for index, raw in enumerate(extra_resources):
        kind = _resource_kind(raw)
        reference = _resource_reference(raw)
        content = _table_body(raw) if kind == "table" else ""
        metadata = _small_metadata(raw)
        metadata["source"] = "mineru_resource"
        if content:
            metadata["content"] = content
        entry = {
            "resource_type": kind,
            "reference": reference,
            "alt_text": _caption_text(raw) or ("Table" if kind == "table" else "Figure"),
            "ordinal": len(blocks) + index,
            "status": _resource_status(reference, pdf_path, kind, content),
            "metadata": metadata,
        }
        page = _page_number(raw)
        if page:
            entry["page_start"] = page
            entry["page_end"] = page
            section = _section_for_page(sections, page)
            if section:
                entry["section_id"] = section.section_id
        add(kind, entry)

    generic = extract_render_resources(markdown, sections)
    for kind, values in (("image", generic.get("images", [])), ("table", generic.get("tables", []))):
        for raw in values if isinstance(values, list) else []:
            if not isinstance(raw, Mapping):
                continue
            entry = dict(raw)
            entry["resource_type"] = kind
            if kind == "image" and entry.get("reference"):
                entry["status"] = _resource_status(str(entry["reference"]), pdf_path, kind, "")
            add(kind, entry)

    resources = [*images, *tables]
    return {
        "status": "available" if resources else "missing",
        "available": bool(resources),
        "reason": None if resources else "mineru_returned_no_render_resources",
        "source": "mineru",
        "images": images,
        "tables": tables,
    }


def _resource_status(reference: str, pdf_path: Path, kind: str, content: str) -> str:
    if kind == "table" and content.strip():
        return "available"
    if not reference:
        return "missing"
    lowered = reference.lower()
    if lowered.startswith(("http://", "https://", "data:", "//")):
        return "external"
    candidate = (pdf_path.parent / reference).resolve()
    try:
        candidate.relative_to(pdf_path.parent.resolve())
    except ValueError:
        return "missing"
    return "available" if candidate.is_file() else "missing"


def _section_for_page(
    sections: Sequence[DocumentSection],
    page: int,
) -> DocumentSection | None:
    for section in sections:
        if section.page_start is not None and section.page_end is not None:
            if section.page_start <= page <= section.page_end:
                return section
    return None


def _extract_task_id(value: Any, depth: int = 0) -> str | None:
    if depth > 8:
        return None
    if isinstance(value, Mapping):
        for key in ("task_id", "taskId", "job_id", "jobId"):
            found = value.get(key)
            if found is not None and str(found).strip():
                return str(found).strip()
        for nested in value.values():
            task_id = _extract_task_id(nested, depth + 1)
            if task_id:
                return task_id
    elif isinstance(value, list):
        for nested in value:
            task_id = _extract_task_id(nested, depth + 1)
            if task_id:
                return task_id
    return None


_SUCCESS_STATES = {
    "success", "succeeded", "completed", "complete", "done", "finished", "ready", "成功",
}
_FAILED_STATES = {"failed", "failure", "error", "cancelled", "canceled", "aborted", "失败"}


def _status_value(value: Any, depth: int = 0) -> str:
    if depth > 8:
        return ""
    if isinstance(value, Mapping):
        for key in ("status", "state", "stage"):
            found = value.get(key)
            if isinstance(found, str) and found.strip():
                return found.strip().lower()
        for nested in value.values():
            status = _status_value(nested, depth + 1)
            if status:
                return status
    elif isinstance(value, list):
        for nested in value:
            status = _status_value(nested, depth + 1)
            if status:
                return status
    return ""


def _error_text(value: Any, depth: int = 0) -> str:
    if depth > 8:
        return "unknown error"
    if isinstance(value, Mapping):
        for key in ("error", "error_message", "error_msg", "message", "msg", "detail", "reason"):
            found = value.get(key)
            if isinstance(found, str) and found.strip():
                return found.strip()
        for nested in value.values():
            message = _error_text(nested, depth + 1)
            if message != "unknown error":
                return message
    elif isinstance(value, list):
        for nested in value:
            message = _error_text(nested, depth + 1)
            if message != "unknown error":
                return message
    return "unknown error"


__all__ = [
    "MinerUConfig",
    "MinerUError",
    "MinerUParser",
    "MinerURequestError",
    "convert_mineru_result",
]
