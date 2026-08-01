"""Reliable, dependency-free PDF downloading primitives."""

from __future__ import annotations

import hashlib
import os
import re
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Protocol
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from backend.contracts import DownloadResult


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def safe_filename(value: str, *, suffix: str = "") -> str:
    """Return a stable filename component that cannot escape its directory."""
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", value).strip("._")
    cleaned = cleaned or "paper"
    if cleaned in {".", ".."}:
        cleaned = "paper"
    if len(cleaned) > 160:
        cleaned = cleaned[:160].rstrip("._") or "paper"
    return f"{cleaned}{suffix}"


@dataclass(frozen=True)
class DownloadConfig:
    timeout: float = 30.0
    max_retries: int = 3
    retry_backoff: float = 1.0
    user_agent: str = "local-research-library/1.0"
    chunk_size: int = 64 * 1024

    def __post_init__(self) -> None:
        if self.timeout <= 0:
            raise ValueError("timeout must be positive")
        if self.max_retries < 0:
            raise ValueError("max_retries must be non-negative")
        if self.retry_backoff < 0:
            raise ValueError("retry_backoff must be non-negative")
        if self.chunk_size <= 0:
            raise ValueError("chunk_size must be positive")


class Opener(Protocol):
    def __call__(self, request: Request, timeout: float = ...) -> Any:
        ...


class DownloadError(RuntimeError):
    def __init__(self, url: str, message: str, attempts: int):
        super().__init__(f"failed to download {url} after {attempts} attempt(s): {message}")
        self.url = url
        self.attempts = attempts
        self.reason = message


class _HTTPStatusError(OSError):
    def __init__(self, status: int, reason: str = ""):
        self.status = status
        self.reason = reason or f"HTTP {status}"
        super().__init__(self.reason)


def _response_status(response: Any) -> int | None:
    status = getattr(response, "status", None)
    if status is None:
        getcode = getattr(response, "getcode", None)
        if callable(getcode):
            status = getcode()
    try:
        return int(status) if status is not None else None
    except (TypeError, ValueError):
        return None


class Downloader:
    """Stream a URL to a stable path using retries and an atomic rename."""

    def __init__(
        self,
        *,
        opener: Opener | None = None,
        config: DownloadConfig | None = None,
        sleeper: Callable[[float], None] | None = None,
    ) -> None:
        self.opener = opener or urlopen
        self.config = config or DownloadConfig()
        self.sleeper = sleeper or time.sleep

    def download(
        self,
        url: str,
        destination: str | Path,
        *,
        paper_id: str | None = None,
        force: bool = False,
    ) -> DownloadResult:
        target = Path(destination)
        target.parent.mkdir(parents=True, exist_ok=True)
        result_paper_id = paper_id or target.stem

        if target.is_file() and not force:
            digest, size = _sha256_file(target)
            return DownloadResult(
                paper_id=result_paper_id,
                path=target,
                sha256=digest,
                size_bytes=size,
                downloaded_at=_utc_now(),
                reused=True,
            )

        last_error: Exception | None = None
        attempts_made = 0
        attempts = self.config.max_retries + 1
        for attempt in range(1, attempts + 1):
            attempts_made = attempt
            temporary: Path | None = None
            response: Any = None
            try:
                request = Request(
                    url,
                    headers={
                        "Accept": "application/pdf,application/octet-stream;q=0.9,*/*;q=0.1",
                        "User-Agent": self.config.user_agent,
                    },
                )
                response = self.opener(request, timeout=self.config.timeout)
                status = _response_status(response)
                if status is not None and status >= 400:
                    raise _HTTPStatusError(status)

                with tempfile.NamedTemporaryFile(
                    mode="wb",
                    prefix=f".{target.name}.",
                    suffix=".part",
                    dir=target.parent,
                    delete=False,
                ) as stream:
                    temporary = Path(stream.name)
                    digest = hashlib.sha256()
                    size = 0
                    while True:
                        block = response.read(self.config.chunk_size)
                        if not block:
                            break
                        stream.write(block)
                        digest.update(block)
                        size += len(block)
                    stream.flush()
                    os.fsync(stream.fileno())

                if size == 0:
                    raise OSError("downloaded response was empty")
                os.replace(temporary, target)
                temporary = None
                return DownloadResult(
                    paper_id=result_paper_id,
                    path=target,
                    sha256=digest.hexdigest(),
                    size_bytes=size,
                    downloaded_at=_utc_now(),
                    reused=False,
                )
            except Exception as exc:  # noqa: BLE001 - downloader must record all I/O failures
                last_error = exc
                if temporary is not None:
                    _unlink_quietly(temporary)
                if attempt >= attempts or not _retryable(exc):
                    break
                delay = self.config.retry_backoff * (2 ** (attempt - 1))
                if delay:
                    self.sleeper(delay)
            finally:
                close = getattr(response, "close", None)
                if callable(close):
                    close()

        message = str(last_error) if last_error is not None else "unknown error"
        raise DownloadError(url, message, attempts_made) from last_error


def _retryable(exc: Exception) -> bool:
    if isinstance(exc, _HTTPStatusError):
        return exc.status in {408, 425, 429} or 500 <= exc.status <= 599
    if isinstance(exc, HTTPError):
        return exc.code in {408, 425, 429} or 500 <= exc.code <= 599
    return isinstance(exc, (URLError, TimeoutError, OSError, ConnectionError))


def _sha256_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as stream:
        while block := stream.read(64 * 1024):
            digest.update(block)
            size += len(block)
    return digest.hexdigest(), size


def _unlink_quietly(path: Path) -> None:
    try:
        path.unlink()
    except FileNotFoundError:
        pass
    except OSError:
        # A failed cleanup must not hide the original download exception.
        pass


__all__ = [
    "DownloadConfig",
    "DownloadError",
    "Downloader",
    "Opener",
    "safe_filename",
]
