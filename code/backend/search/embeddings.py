"""Small, replaceable embedding providers.

The default provider is deliberately local and deterministic.  It is useful for
tests and for a usable installation before an embedding API is configured; it
does not claim to provide model-level semantic understanding.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Sequence
from typing import Any, Protocol


class EmbeddingProvider(Protocol):
    """Minimal provider contract used by :class:`LibrarySearchService`."""

    provider: str
    model: str
    dimensions: int | None

    def embed(self, text: str) -> Sequence[float]:
        """Return one vector for ``text``."""


class EmbeddingError(RuntimeError):
    """Raised when an embedding cannot be produced or validated."""


_TOKEN_RE = re.compile(r"[^\W_]+", re.UNICODE)
_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")


def tokenize(text: str) -> tuple[str, ...]:
    """Tokenize English and common CJK text without third-party packages."""

    tokens: list[str] = []
    for match in _TOKEN_RE.finditer(text.casefold()):
        token = match.group(0)
        tokens.append(token)
        if _CJK_RE.search(token):
            # Character n-grams keep a query useful when the document has a
            # longer Chinese phrase around the same concept.
            for width in (2, 3):
                if len(token) >= width:
                    tokens.extend(
                        token[index : index + width]
                        for index in range(len(token) - width + 1)
                    )
    return tuple(tokens)


def _features(text: str) -> tuple[str, ...]:
    tokens = tokenize(text)
    features = list(tokens)
    features.extend(
        f"__pair__{left}::{right}"
        for left, right in zip(tokens, tokens[1:])
    )
    return tuple(features)


def _normalise(values: Sequence[float]) -> list[float]:
    vector = [float(value) for value in values]
    norm = math.sqrt(sum(value * value for value in vector))
    if norm == 0.0:
        return vector
    return [value / norm for value in vector]


class DeterministicEmbeddingProvider:
    """A dependency-free signed hashing embedding.

    Shared tokens produce shared vector components, so it is a useful stable
    lexical-semantic fallback while remaining fully deterministic across runs.
    """

    provider = "deterministic"

    def __init__(self, dimensions: int = 256, model: str = "hash-v1") -> None:
        if int(dimensions) <= 0:
            raise ValueError("dimensions must be positive")
        self.dimensions = int(dimensions)
        self.model = model

    def embed(self, text: str) -> list[float]:
        vector = [0.0] * self.dimensions
        for feature in _features(text):
            digest = hashlib.blake2b(
                feature.encode("utf-8"), digest_size=16
            ).digest()
            for offset, weight in ((0, 1.0), (4, 0.5), (8, 0.25)):
                bucket = int.from_bytes(digest[offset : offset + 4], "big")
                index = bucket % self.dimensions
                sign = 1.0 if digest[offset + 3] & 1 else -1.0
                vector[index] += sign * weight
        return _normalise(vector)


class OpenAICompatibleEmbeddingProvider:
    """Lazy OpenAI-compatible HTTP embedding client.

    Construction does not require an API key and does not make a network
    request.  Set ``LIBRARY_EMBEDDING_PROVIDER=openai`` to use the environment
    factory, or instantiate this class explicitly with a configured endpoint.
    """

    provider = "openai-compatible"

    def __init__(
        self,
        api_key: str | None = None,
        model: str | None = None,
        base_url: str | None = None,
        timeout_seconds: float = 30.0,
        max_retries: int = 2,
        opener: Callable[..., Any] | None = None,
        sleeper: Callable[[float], Any] | None = None,
    ) -> None:
        self.api_key = api_key
        self.model = model or os.getenv(
            "LIBRARY_EMBEDDING_MODEL", "text-embedding-3-small"
        )
        self.base_url = base_url or os.getenv(
            "LIBRARY_EMBEDDING_BASE_URL", "https://api.openai.com/v1"
        )
        self.timeout_seconds = max(1.0, float(timeout_seconds))
        self.max_retries = max(0, int(max_retries))
        self.dimensions: int | None = None
        self._opener = opener or urllib.request.urlopen
        self._sleep = sleeper or time.sleep

    @classmethod
    def from_environment(cls) -> "OpenAICompatibleEmbeddingProvider":
        """Build a client without validating credentials or contacting the API."""

        def env_float(name: str, default: float) -> float:
            try:
                return float(os.getenv(name, str(default)))
            except ValueError:
                return default

        def env_int(name: str, default: int) -> int:
            try:
                return int(os.getenv(name, str(default)))
            except ValueError:
                return default

        return cls(
            api_key=os.getenv("LIBRARY_EMBEDDING_API_KEY"),
            model=os.getenv("LIBRARY_EMBEDDING_MODEL"),
            base_url=os.getenv("LIBRARY_EMBEDDING_BASE_URL"),
            timeout_seconds=env_float("LIBRARY_EMBEDDING_TIMEOUT", 30.0),
            max_retries=env_int("LIBRARY_EMBEDDING_MAX_RETRIES", 2),
        )

    def _endpoint(self) -> str:
        base = self.base_url.rstrip("/")
        return base if base.endswith("/embeddings") else f"{base}/embeddings"

    def embed(self, text: str) -> list[float]:
        api_key = self.api_key or os.getenv("LIBRARY_EMBEDDING_API_KEY")
        if not api_key:
            raise EmbeddingError(
                "LIBRARY_EMBEDDING_API_KEY is required for the OpenAI-compatible provider"
            )
        if not text.strip():
            raise EmbeddingError("cannot embed empty text")

        payload = json.dumps(
            {"input": text, "model": self.model}, ensure_ascii=False
        ).encode("utf-8")
        request = urllib.request.Request(
            self._endpoint(),
            data=payload,
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
            method="POST",
        )

        for attempt in range(self.max_retries + 1):
            try:
                with self._opener(request, timeout=self.timeout_seconds) as response:
                    body = json.loads(response.read().decode("utf-8"))
                data = body.get("data")
                if not isinstance(data, list) or not data:
                    raise EmbeddingError("embedding response has no data")
                embedding = data[0].get("embedding")
                if not isinstance(embedding, list):
                    raise EmbeddingError("embedding response has no vector")
                vector = [float(value) for value in embedding]
                if not vector or not all(math.isfinite(value) for value in vector):
                    raise EmbeddingError("embedding response contains an invalid vector")
                self.dimensions = len(vector)
                return vector
            except EmbeddingError:
                raise
            except (AttributeError, TypeError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise EmbeddingError("embedding API returned invalid JSON") from exc
            except urllib.error.HTTPError as exc:
                retryable = exc.code == 429 or 500 <= exc.code < 600
                if not retryable or attempt >= self.max_retries:
                    raise EmbeddingError(f"embedding API HTTP {exc.code}") from exc
            except (TimeoutError, urllib.error.URLError, OSError) as exc:
                if attempt >= self.max_retries:
                    raise EmbeddingError(f"embedding API request failed: {exc}") from exc
            if attempt < self.max_retries:
                self._sleep(min(2.0**attempt, 8.0))

        raise EmbeddingError("embedding API request failed")


def build_default_embedding_provider() -> EmbeddingProvider:
    """Select a provider at runtime; deterministic is the safe default."""

    kind = os.getenv("LIBRARY_EMBEDDING_PROVIDER", "deterministic").strip().lower()
    if kind in {"openai", "openai-compatible", "openai_compatible"}:
        return OpenAICompatibleEmbeddingProvider.from_environment()
    return DeterministicEmbeddingProvider()
