"""Small dependency-light HTTP API for the local research library.

The optional document, search, analysis, and document-memory packages are
loaded only when an endpoint needs them.  The API therefore remains useful
with the current SQLite metadata store while those packages are developed.
"""

from __future__ import annotations

import argparse
import importlib
import inspect
import json
import mimetypes
import os
import re
import socketserver
import threading
from dataclasses import asdict, dataclass, field, is_dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Sequence
from urllib.parse import parse_qs, unquote, urlsplit

from backend.contracts import SearchQuery


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB_PATH = ROOT / "data" / "runtime" / "library.db"
DEFAULT_FRONTEND_DIR = ROOT / "frontend"
MAX_BODY_BYTES = 2 * 1024 * 1024
MAX_PAGE_SIZE = 100

SUPPORTED_EVENTS = frozenset(
    {
        "liked",
        "saved",
        "starred",
        "opened",
        "viewed",
        "skipped",
        "disliked",
        "not_relevant",
    }
)
SEARCH_MODES = frozenset({"keyword", "semantic", "hybrid"})
__all__ = ["WebDependencies", "LibraryWebApp", "LibraryHTTPServer", "create_server", "serve"]
_UNSET = object()

SERVICE_SPECS: dict[str, tuple[str, str, str]] = {
    "document": ("backend.documents.service", "DocumentService", "document_service"),
    "search": ("backend.search.service", "LibrarySearchService", "search_service"),
    "analysis": ("backend.analysis.service", "PaperAnalysisService", "analysis_service"),
    "memory": (
        "backend.evolution.document_memory",
        "DocumentMemory",
        "document_memory",
    ),
}


class WebError(Exception):
    """An expected API error that can be returned without a traceback."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.details = details


@dataclass(frozen=True)
class WebResponse:
    status: int
    body: bytes
    content_type: str = "application/json; charset=utf-8"
    headers: Mapping[str, str] = field(default_factory=dict)


@dataclass
class WebDependencies:
    """Services used by the web layer.

    A service can be passed as an already-created object for tests or an
    embedding application.  Leaving it unspecified enables lazy import by
    the module/class names in ``SERVICE_SPECS``.  Passing ``None`` explicitly
    disables that service and is useful for a minimal deployment.
    """

    store: Any = None
    document_service: Any = _UNSET
    search_service: Any = _UNSET
    analysis_service: Any = _UNSET
    document_memory: Any = _UNSET
    evolution_engine: Any = _UNSET
    profile_id: str = "default"
    memory_path: str | Path | None = None
    _resolved: dict[str, tuple[Any, str | None]] = field(
        default_factory=dict, init=False, repr=False
    )
    _lazy_services: set[str] = field(default_factory=set, init=False, repr=False)

    def resolve_service(self, name: str) -> tuple[Any, str | None]:
        """Return ``(instance, error)`` without importing optional modules early."""
        if name in self._resolved:
            return self._resolved[name]
        if name not in SERVICE_SPECS:
            raise KeyError(f"unknown service: {name}")

        module_name, class_name, attribute = SERVICE_SPECS[name]
        configured = getattr(self, attribute)
        if configured is None:
            result = (None, "disabled by configuration")
            self._resolved[name] = result
            return result
        if configured is not _UNSET:
            result = (configured, None)
            self._resolved[name] = result
            return result

        try:
            module = importlib.import_module(module_name)
            factory = getattr(module, class_name)
            if name == "memory":
                instance = _construct_memory(factory, self)
            else:
                instance = _construct_service(factory, self)
        except Exception as exc:
            result = (None, f"{module_name}.{class_name}: {str(exc)[:300]}")
        else:
            result = (instance, None)
        self._lazy_services.add(name)
        self._resolved[name] = result
        return result

    def resolve_evolution_engine(self) -> tuple[Any, str | None]:
        if "evolution" in self._resolved:
            return self._resolved["evolution"]
        configured = self.evolution_engine
        if configured is None:
            result = (None, "disabled by configuration")
        elif configured is not _UNSET:
            result = (configured, None)
        else:
            try:
                module = importlib.import_module("backend.evolution.engine")
                factory = getattr(module, "EvolutionEngine")
                instance = _construct_service(factory, self)
            except Exception as exc:
                result = (None, f"backend.evolution.engine.EvolutionEngine: {str(exc)[:300]}")
            else:
                result = (instance, None)
            self._lazy_services.add("evolution")
        self._resolved["evolution"] = result
        return result

    def reset_lazy_services(self) -> None:
        """Drop instances that may hold a request-thread SQLite connection."""
        for name in self._lazy_services:
            self._resolved.pop(name, None)
        self._lazy_services.clear()


def _construct_service(factory: Callable[..., Any], dependencies: WebDependencies) -> Any:
    """Construct a service using the smallest compatible constructor shape."""
    try:
        signature = inspect.signature(factory)
    except (TypeError, ValueError):
        return factory()

    candidates = (
        ((dependencies.store,), {"profile_id": dependencies.profile_id}),
        ((dependencies.store,), {}),
        ((), {"store": dependencies.store, "profile_id": dependencies.profile_id}),
        ((), {"store": dependencies.store}),
        ((), {"profile_id": dependencies.profile_id}),
        ((), {}),
    )
    for args, kwargs in candidates:
        try:
            signature.bind(*args, **kwargs)
        except TypeError:
            continue
        return factory(*args, **kwargs)
    return factory()


def _construct_memory(factory: Callable[..., Any], dependencies: WebDependencies) -> Any:
    path = dependencies.memory_path or os.getenv(
        "LIBRARY_MEMORY_PATH", ROOT / "data" / "user" / "memory.md"
    )
    try:
        signature = inspect.signature(factory)
    except (TypeError, ValueError):
        return factory(path)
    for args, kwargs in (((path,), {}), ((), {"path": path}), ((), {})):
        try:
            signature.bind(*args, **kwargs)
        except TypeError:
            continue
        return factory(*args, **kwargs)
    return factory(path)


class _ThreadLocalSQLiteStore:
    """Open one SQLiteStore connection per HTTP worker thread."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self._local = threading.local()
        self._stores: dict[int, Any] = {}
        self._lock = threading.RLock()

    def _store(self) -> Any:
        store = getattr(self._local, "store", None)
        if store is None:
            from backend.evolution.store import SQLiteStore

            store = SQLiteStore(self.db_path)
            self._local.store = store
            with self._lock:
                self._stores[threading.get_ident()] = store
        return store

    def __getattr__(self, name: str) -> Any:
        return getattr(self._store(), name)

    def close(self) -> None:
        self.close_current()

    def close_current(self) -> None:
        store = getattr(self._local, "store", None)
        if store is None:
            return
        with self._lock:
            self._stores.pop(threading.get_ident(), None)
        self._local.store = None
        store.close()


def _jsonable(value: Any) -> Any:
    """Convert dataclasses, paths, and service results to JSON-safe values."""
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, Path):
        return str(value)
    if is_dataclass(value):
        return _jsonable(asdict(value))
    if hasattr(value, "to_dict") and callable(value.to_dict):
        return _jsonable(value.to_dict())
    if isinstance(value, Mapping):
        return {str(key): _jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_jsonable(item) for item in value]
    return str(value)


def _paper_dict(paper: Any) -> dict[str, Any]:
    value = _jsonable(paper)
    if not isinstance(value, dict):
        raise WebError(500, "invalid_paper", "paper service returned a non-object")
    return value


def _method(service: Any, names: Iterable[str]) -> Callable[..., Any] | None:
    for name in names:
        candidate = getattr(service, name, None)
        if callable(candidate):
            return candidate
    return None


def _invoke(method: Callable[..., Any], candidates: Sequence[tuple[tuple[Any, ...], dict[str, Any]]]) -> Any:
    """Select a compatible call shape without swallowing method runtime errors."""
    try:
        signature = inspect.signature(method)
    except (TypeError, ValueError):
        args, kwargs = candidates[0]
        return method(*args, **kwargs)
    for args, kwargs in candidates:
        try:
            signature.bind(*args, **kwargs)
        except TypeError:
            continue
        return method(*args, **kwargs)
    raise TypeError(f"no compatible call signature for {method!r}")


def _parse_int(value: str | None, default: int, *, minimum: int, maximum: int | None = None) -> int:
    if value is None or value == "":
        return default
    try:
        parsed = int(value)
    except ValueError as exc:
        raise WebError(400, "invalid_parameter", f"expected integer, got {value!r}") from exc
    if parsed < minimum or (maximum is not None and parsed > maximum):
        bound = f"between {minimum} and {maximum}" if maximum is not None else f">= {minimum}"
        raise WebError(400, "invalid_parameter", f"value must be {bound}")
    return parsed


def _tokens(text: str) -> list[str]:
    return [token for token in re.findall(r"[a-z0-9_+#-]{2,}|[\u4e00-\u9fff]", text.lower())]


class LibraryWebApp:
    def __init__(
        self,
        dependencies: WebDependencies,
        *,
        frontend_dir: str | Path = DEFAULT_FRONTEND_DIR,
        owns_store: bool = False,
    ) -> None:
        self.dependencies = dependencies
        self.frontend_dir = Path(frontend_dir).resolve()
        self.owns_store = owns_store
        self.request_lock = threading.RLock()

    def close(self) -> None:
        self.dependencies.reset_lazy_services()
        if self.dependencies.store is not None and (
            self.owns_store or isinstance(self.dependencies.store, _ThreadLocalSQLiteStore)
        ):
            close = getattr(self.dependencies.store, "close", None)
            if callable(close):
                close()

    def handle(self, method: str, path: str, headers: Mapping[str, str], body: bytes) -> WebResponse:
        split = urlsplit(path)
        parts = [unquote(part) for part in split.path.strip("/").split("/") if part]
        query = parse_qs(split.query, keep_blank_values=True)
        if parts and parts[0] == "api":
            return self._handle_api(method, parts[1:], query, headers, body)
        if method == "GET":
            return self._static(split.path)
        raise WebError(405, "method_not_allowed", f"{method} is not supported for this path")

    def _handle_api(
        self,
        method: str,
        parts: list[str],
        query: Mapping[str, list[str]],
        headers: Mapping[str, str],
        body: bytes,
    ) -> WebResponse:
        if parts == ["health"] and method == "GET":
            return self._json(200, self._success(self._health()))
        if parts and parts[0] == "papers":
            if len(parts) == 1 and method == "GET":
                return self._json(200, self._success(self._list_papers(query)))
            if len(parts) == 2 and method == "GET":
                return self._json(200, self._success(self._paper_detail(parts[1])))
            if len(parts) == 3 and parts[2] == "events" and method == "POST":
                return self._json(200, self._success(self._record_event(parts[1], body)))
            if len(parts) == 3 and parts[2] == "process" and method == "POST":
                return self._json(200, self._success(self._process_paper(parts[1], body)))
            if len(parts) == 3 and parts[2] == "document" and method == "GET":
                return self._json(200, self._success(self._paper_document(parts[1])))
        if parts == ["memory"]:
            if method == "GET":
                return self._json(200, self._success(self._get_memory(query)))
            if method == "PUT":
                return self._json(200, self._success(self._update_memory(body)))
        if parts == ["memory", "correction"] and method == "POST":
            return self._json(200, self._success(self._correct_memory(body)))
        if parts == ["analysis"] and method == "POST":
            return self._json(200, self._success(self._analyze(body)))
        raise WebError(404, "not_found", "API route not found")

    def _health(self) -> dict[str, Any]:
        services: dict[str, Any] = {}
        for name in SERVICE_SPECS:
            service, error = self.dependencies.resolve_service(name)
            services[name] = {
                "available": service is not None,
                "error": error,
                "module": SERVICE_SPECS[name][0],
                "class": SERVICE_SPECS[name][1],
            }
        engine, engine_error = self.dependencies.resolve_evolution_engine()
        services["evolution"] = {"available": engine is not None, "error": engine_error}

        storage: dict[str, Any] = {"available": self.dependencies.store is not None}
        if self.dependencies.store is None:
            storage["error"] = "SQLite store was not configured"
        else:
            connection = getattr(self.dependencies.store, "connection", None)
            if connection is not None and callable(getattr(connection, "execute", None)):
                try:
                    connection.execute("SELECT 1").fetchone()
                except Exception as exc:
                    storage["available"] = False
                    storage["error"] = str(exc)[:300]
            path = getattr(self.dependencies.store, "db_path", None)
            if path is not None:
                storage["path"] = str(path)
        degraded = not storage["available"] or any(
            not item["available"] for item in services.values()
        )
        return {
            "status": "degraded" if degraded else "ok",
            "service": "research-library-web",
            "profile_id": self.dependencies.profile_id,
            "storage": storage,
            "services": services,
        }

    def _list_papers(self, query: Mapping[str, list[str]]) -> dict[str, Any]:
        text = query.get("q", [""])[0].strip()
        mode = query.get("mode", ["hybrid"])[0].lower()
        if mode not in SEARCH_MODES:
            raise WebError(400, "invalid_parameter", "mode must be keyword, semantic, or hybrid")
        page = _parse_int(query.get("page", [None])[0], 1, minimum=1)
        page_size = _parse_int(
            query.get("page_size", query.get("limit", [None]))[0],
            20,
            minimum=1,
            maximum=MAX_PAGE_SIZE,
        )
        offset = (page - 1) * page_size
        if text:
            service, service_error = self.dependencies.resolve_service("search")
            if service is not None:
                return self._service_search(service, text, mode, page, page_size, offset)
            if mode != "keyword":
                raise WebError(
                    503,
                    "search_unavailable",
                    "semantic or hybrid search requires LibrarySearchService",
                    {"service": "LibrarySearchService", "error": service_error},
                )
            items = self._keyword_fallback(text)
            retrieval = "metadata_fallback"
        else:
            items = [self._paper_list_item(paper) for paper in self._list_store_papers()]
            retrieval = "metadata"
        total = len(items)
        page_items = items[offset : offset + page_size]
        return {
            "items": page_items,
            "page": page,
            "page_size": page_size,
            "total": total,
            "has_more": offset + len(page_items) < total,
            "query": text,
            "mode": mode,
            "retrieval": retrieval,
        }

    def _service_search(
        self,
        service: Any,
        text: str,
        mode: str,
        page: int,
        page_size: int,
        offset: int,
    ) -> dict[str, Any]:
        search = _method(service, ("search",))
        if search is None:
            raise WebError(500, "service_contract_error", "LibrarySearchService has no search method")
        request = SearchQuery(text=text, mode=mode, limit=offset + page_size)
        try:
            result = _invoke(search, [((request,), {})])
        except Exception as exc:
            raise WebError(502, "search_failed", str(exc)[:500]) from exc
        hits, reported_total = _extract_hits(result)
        raw_items = [self._search_item(hit) for hit in hits]
        page_items = raw_items[offset : offset + page_size]
        total = reported_total if reported_total is not None else len(raw_items)
        has_more = offset + len(page_items) < total
        if reported_total is None and len(raw_items) == offset + page_size:
            has_more = True
        return {
            "items": page_items,
            "page": page,
            "page_size": page_size,
            "total": total,
            "has_more": has_more,
            "query": text,
            "mode": mode,
            "retrieval": "service",
        }

    def _search_item(self, hit: Any) -> dict[str, Any]:
        hit_data = _jsonable(hit)
        if not isinstance(hit_data, dict):
            raise WebError(502, "invalid_search_result", "search result must be an object")
        paper_id = str(hit_data.get("paper_id", ""))
        paper: dict[str, Any] | None = None
        if paper_id:
            raw_paper = self._get_store_paper(paper_id)
            paper = _paper_dict(raw_paper) if raw_paper is not None else None
        item = dict(paper or {})
        item.update(
            {
                "paper_id": paper_id or item.get("paper_id"),
                "score": hit_data.get("score"),
                "snippet": hit_data.get("snippet", ""),
                "chunk_id": hit_data.get("chunk_id"),
                "page_start": hit_data.get("page_start"),
                "page_end": hit_data.get("page_end"),
                "search_source": hit_data.get("source", ""),
                "signals": hit_data.get("signals", []),
            }
        )
        return item

    def _keyword_fallback(self, text: str) -> list[dict[str, Any]]:
        terms = _tokens(text)
        scored: list[tuple[float, dict[str, Any]]] = []
        for paper in self._list_store_papers():
            item = self._paper_list_item(paper)
            haystack = " ".join(
                str(item.get(key, ""))
                for key in ("title", "abstract", "venue", "comment")
            )
            haystack += " " + " ".join(item.get("tags", []))
            normalized = haystack.lower()
            score = 0.0
            for term in terms:
                occurrences = normalized.count(term)
                if occurrences:
                    score += min(5.0, float(occurrences))
                    if term in str(item.get("title", "")).lower():
                        score += 4.0
            if text.lower() in normalized:
                score += 3.0
            if score:
                item["score"] = round(score, 6)
                item["snippet"] = _snippet(
                    str(item.get("abstract") or item.get("title") or ""), terms
                )
                item["search_source"] = "metadata"
                scored.append((score, item))
        scored.sort(key=lambda entry: (-entry[0], str(entry[1].get("paper_id", ""))))
        return [item for _score, item in scored]

    def _paper_detail(self, paper_id: str) -> dict[str, Any]:
        paper = self._get_store_paper(paper_id)
        if paper is None:
            raise WebError(404, "paper_not_found", f"paper not found: {paper_id}")
        paper_data = _paper_dict(paper)
        status = self._processing_status(paper)
        events = []
        if self.dependencies.store is not None:
            list_events = getattr(self.dependencies.store, "list_feedback_events", None)
            if callable(list_events):
                try:
                    events = [
                        item
                        for item in _jsonable(list_events(200))
                        if item.get("paper_id") == paper_id
                    ]
                except Exception:
                    events = []
        return {
            "paper": paper_data,
            "processing": status,
            "events": events,
            "links": {
                "pdf": paper_data.get("pdf_url"),
                "abstract": paper_data.get("abstract_url"),
                "external": paper_data.get("external_id"),
                "doi": paper_data.get("doi"),
            },
        }

    def _processing_status(self, paper: Any) -> dict[str, Any]:
        service, service_error = self.dependencies.resolve_service("document")
        status_method = _method(service, ("status", "get_status", "inspect")) if service else None
        if status_method is not None:
            try:
                result = _invoke(status_method, [((paper,), {}), ((getattr(paper, "paper_id", None),), {})])
            except Exception as exc:
                return {"status": "error", "error": str(exc)[:300]}
            value = _jsonable(result)
            return value if isinstance(value, dict) else {"status": str(value)}
        data = _paper_dict(paper)
        path = data.get("path")
        if path:
            return {
                "status": "downloaded",
                "downloaded": True,
                "parsed": False,
                "path": path,
                "service_available": service is not None,
                "service_error": service_error,
            }
        return {
            "status": "not_downloaded",
            "downloaded": False,
            "parsed": False,
            "service_available": service is not None,
            "service_error": service_error,
        }

    def _record_event(self, paper_id: str, body: bytes) -> dict[str, Any]:
        payload = self._read_json_object(body)
        event_type = str(payload.pop("event_type", payload.pop("event", ""))).strip()
        if event_type not in SUPPORTED_EVENTS:
            raise WebError(
                400,
                "invalid_event",
                "event_type must be one of the supported reading events",
                {"allowed": sorted(SUPPORTED_EVENTS)},
            )
        nested = payload.pop("payload", None)
        event_payload = dict(nested) if isinstance(nested, Mapping) else payload
        engine, engine_error = self.dependencies.resolve_evolution_engine()
        try:
            if engine is not None and event_type != "starred":
                result = _invoke(
                    engine.apply_feedback,
                    [((paper_id, event_type, event_payload), {}), ((paper_id, event_type), {})],
                )
            else:
                result = self._store_feedback(paper_id, event_type, event_payload)
                if engine is not None and event_type == "starred":
                    engine_error = "stored as feedback; EvolutionEngine has no starred polarity"
        except ValueError as exc:
            if "unknown paper_id" in str(exc):
                raise WebError(404, "paper_not_found", str(exc)) from exc
            raise WebError(400, "invalid_event", str(exc)) from exc
        except Exception as exc:
            raise WebError(502, "event_failed", str(exc)[:500]) from exc
        return {
            "paper_id": paper_id,
            "event_type": event_type,
            "result": _jsonable(result),
            "evolution_available": engine is not None,
            "evolution_error": engine_error,
        }

    def _store_feedback(self, paper_id: str, event_type: str, payload: dict[str, Any]) -> Any:
        store = self.dependencies.store
        if store is None:
            raise WebError(503, "storage_unavailable", "feedback storage is not configured")
        method = getattr(store, "record_feedback", None)
        if not callable(method):
            raise WebError(500, "storage_contract_error", "store has no record_feedback method")
        from backend.evolution.models import FeedbackEvent

        return {"event_id": method(FeedbackEvent(paper_id, event_type, payload))}

    def _process_paper(self, paper_id: str, body: bytes) -> dict[str, Any]:
        paper = self._get_store_paper(paper_id)
        if paper is None:
            raise WebError(404, "paper_not_found", f"paper not found: {paper_id}")
        service, service_error = self.dependencies.resolve_service("document")
        if service is None:
            raise WebError(
                503,
                "service_unavailable",
                "PDF processing requires DocumentService",
                {"service": "DocumentService", "error": service_error},
            )
        process = _method(service, ("process",))
        if process is None:
            raise WebError(500, "service_contract_error", "DocumentService has no process method")
        options = self._read_json_object(body)
        force = bool(options.get("force", False))
        try:
            result = _invoke(process, [((paper,), {"force": force}), ((paper,), {})])
        except Exception as exc:
            raise WebError(502, "processing_failed", str(exc)[:500]) from exc
        return {"paper_id": paper_id, "force": force, "document": _jsonable(result)}

    def _paper_document(self, paper_id: str) -> dict[str, Any]:
        """Return parsed Markdown and source-positioned chunks for local reading."""
        paper = self._get_store_paper(paper_id)
        if paper is None:
            raise WebError(404, "paper_not_found", f"paper not found: {paper_id}")
        service, _service_error = self.dependencies.resolve_service("document")
        status = self._processing_status(paper)
        markdown = ""
        markdown_path = status.get("markdown_path") if isinstance(status, Mapping) else None
        if markdown_path:
            try:
                markdown_file = Path(markdown_path).resolve()
                root = Path(getattr(service, "artifact_root", markdown_file.parent)).resolve()
                markdown_file.relative_to(root)
                markdown = markdown_file.read_text(encoding="utf-8")
            except (OSError, ValueError):
                markdown = ""
        chunks: list[dict[str, Any]] = []
        connection = getattr(self.dependencies.store, "connection", None)
        if connection is not None:
            table = connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='document_chunks'"
            ).fetchone()
            if table is not None:
                rows = connection.execute(
                    "SELECT chunk_id, section_id, content, page_start, page_end, ordinal "
                    "FROM document_chunks WHERE paper_id = ? ORDER BY ordinal",
                    (paper_id,),
                ).fetchall()
                chunks = [
                    {
                        "chunk_id": row["chunk_id"],
                        "section_id": row["section_id"],
                        "content": row["content"],
                        "page_start": row["page_start"],
                        "page_end": row["page_end"],
                        "ordinal": row["ordinal"],
                    }
                    for row in rows
                ]
        if not markdown and chunks:
            markdown = "\n\n".join(item["content"] for item in chunks)
        return {
            "paper_id": paper_id,
            "status": status,
            "markdown": markdown,
            "chunks": chunks,
        }

    def _get_memory(self, query: Mapping[str, list[str]]) -> dict[str, Any]:
        profile_id = query.get("profile_id", [self.dependencies.profile_id])[0]
        limit = _parse_int(query.get("limit", [None])[0], 100, minimum=1, maximum=500)
        status = query.get("status", ["active"])[0]
        text = query.get("q", [""])[0].strip()
        service, service_error = self.dependencies.resolve_service("memory")
        if service is not None:
            method = _method(service, ("snapshot", "read", "load", "list", "get"))
            if method is not None:
                request = {"profile_id": profile_id, "status": status, "query": text, "limit": limit}
                try:
                    result = _invoke(
                        method,
                        [
                            ((), request),
                            ((profile_id,), {"status": status, "query": text, "limit": limit}),
                            ((profile_id,), {}),
                            ((), {}),
                        ],
                    )
                except Exception as exc:
                    raise WebError(502, "memory_read_failed", str(exc)[:500]) from exc
                memory = _jsonable(result)
                if isinstance(memory, dict):
                    memory.setdefault("items", memory.get("accepted_memories", []))
                    memory.setdefault("pending", memory.get("pending_proposals", []))
                return {
                    "profile_id": profile_id,
                    "version": memory.get("version") if isinstance(memory, dict) else None,
                    "source": "document_memory",
                    "memory": memory,
                }
            service_error = "DocumentMemory has no snapshot/read/load/list/get method"

        state, version = self._load_profile(profile_id)
        items = self._list_memory_items(profile_id, status, limit, text)
        pending = self._list_memory_proposals(profile_id, limit)
        return {
            "profile_id": profile_id,
            "version": version,
            "state": state,
            "items": items,
            "pending": pending,
            "source": "sqlite_profile",
            "memory_service": {"available": service is not None, "error": service_error},
        }

    def _update_memory(self, body: bytes) -> dict[str, Any]:
        payload = self._read_json_object(body)
        profile_id = str(payload.get("profile_id", self.dependencies.profile_id))
        service, service_error = self.dependencies.resolve_service("memory")
        if service is not None:
            method = _method(service, ("update", "replace", "save", "put"))
            if method is not None:
                document = payload.get("state", payload.get("memory", payload))
                if not isinstance(document, Mapping):
                    document = payload
                document = {
                    key: value
                    for key, value in document.items()
                    if key not in {"profile_id", "version"}
                }
                try:
                    result = _invoke(
                        method,
                        [
                            ((document,), {"profile_id": profile_id}),
                            ((document,), {}),
                            ((), {"profile_id": profile_id, "memory": document}),
                        ],
                    )
                except Exception as exc:
                    raise WebError(502, "memory_update_failed", str(exc)[:500]) from exc
                memory = _jsonable(result)
                if isinstance(memory, dict):
                    memory.setdefault("items", memory.get("accepted_memories", []))
                    memory.setdefault("pending", memory.get("pending_proposals", []))
                return {
                    "profile_id": profile_id,
                    "version": memory.get("version") if isinstance(memory, dict) else None,
                    "source": "document_memory",
                    "memory": memory,
                }
            service_error = "DocumentMemory has no update/replace/save/put method"

        current, version = self._load_profile(profile_id)
        expected = payload.get("version")
        if expected is not None and int(expected) != version:
            raise WebError(
                409,
                "memory_version_conflict",
                "memory changed since it was read",
                {"expected_version": expected, "current_version": version},
            )
        if isinstance(payload.get("state"), Mapping):
            state = dict(payload["state"])
        elif isinstance(payload.get("memory"), Mapping):
            state = dict(payload["memory"])
        else:
            state = {
                key: value
                for key, value in payload.items()
                if key not in {"profile_id", "version"}
            }
        state["profile_id"] = profile_id
        self._save_profile(profile_id, state, version + 1)
        return {
            "profile_id": profile_id,
            "version": version + 1,
            "state": state,
            "source": "sqlite_profile",
            "memory_service": {"available": service is not None, "error": service_error},
        }

    def _correct_memory(self, body: bytes) -> dict[str, Any]:
        payload = self._read_json_object(body)
        correction = payload.get("correction", payload.get("text", ""))
        if not str(correction).strip():
            raise WebError(400, "invalid_memory_correction", "correction text is required")
        profile_id = str(payload.get("profile_id", self.dependencies.profile_id))
        service, service_error = self.dependencies.resolve_service("memory")
        if service is not None:
            method = _method(
                service,
                ("correct", "apply_correction", "record_correction", "append_correction"),
            )
            if method is not None:
                try:
                    result = _invoke(
                        method,
                        [
                            ((str(correction),), {"profile_id": profile_id, "context": payload}),
                            ((str(correction),), {"profile_id": profile_id}),
                            ((str(correction),), {}),
                            ((payload,), {}),
                        ],
                    )
                except Exception as exc:
                    raise WebError(502, "memory_correction_failed", str(exc)[:500]) from exc
                return {
                    "profile_id": profile_id,
                    "source": "document_memory",
                    "correction": str(correction),
                    "result": _jsonable(result),
                }
            service_error = "DocumentMemory has no correction method"

        state, version = self._load_profile(profile_id)
        corrections = list(state.get("corrections", [])) if isinstance(state, Mapping) else []
        corrections.append(
            {
                "text": str(correction).strip(),
                "created_at": _utc_now(),
                "memory_id": payload.get("memory_id"),
            }
        )
        state = dict(state)
        state["profile_id"] = profile_id
        state["corrections"] = corrections[-100:]
        self._save_profile(profile_id, state, version + 1)
        return {
            "profile_id": profile_id,
            "version": version + 1,
            "source": "sqlite_profile_correction",
            "correction": str(correction).strip(),
            "state": state,
            "memory_service": {"available": service is not None, "error": service_error},
        }

    def _analyze(self, body: bytes) -> dict[str, Any]:
        payload = self._read_json_object(body)
        paper_id = str(payload.get("paper_id", "")).strip()
        paper_ids = [str(item).strip() for item in payload.get("paper_ids", []) if str(item).strip()]
        query_text = str(payload.get("query", payload.get("question", ""))).strip()
        if not paper_id and not (paper_ids and query_text):
            raise WebError(400, "invalid_parameter", "paper_id or (paper_ids and query) is required")
        paper = self._get_store_paper(paper_id) if paper_id else None
        if paper_id and paper is None:
            raise WebError(404, "paper_not_found", f"paper not found: {paper_id}")
        service, service_error = self.dependencies.resolve_service("analysis")
        if service is None:
            raise WebError(
                503,
                "service_unavailable",
                "LLM paper analysis requires PaperAnalysisService",
                {"service": "PaperAnalysisService", "error": service_error},
            )
        analyze = _method(service, ("analyze", "run", "summarize", "discuss"))
        if analyze is None:
            raise WebError(500, "service_contract_error", "PaperAnalysisService has no analysis method")
        kind = str(payload.get("kind", payload.get("mode", "summary")))
        prompt = str(payload.get("prompt", payload.get("question", "")))
        request = dict(payload)
        request.update({"paper_id": paper_id, "kind": kind, "prompt": prompt})
        try:
            if paper_ids and query_text and hasattr(service, "discuss"):
                result = _invoke(
                    service.discuss,
                    [
                        ((query_text, paper_ids), {"kind": kind}),
                        ((query_text, paper_ids), {}),
                    ],
                )
            else:
                result = _invoke(
                    analyze,
                    [
                        ((paper_id,), {"kind": kind, "force": bool(payload.get("force", False))}),
                        ((paper_id,), {"kind": kind}),
                        ((paper,), {"prompt": prompt, "mode": kind, "request": request}),
                        ((paper,), {"prompt": prompt, "mode": kind}),
                        ((paper,), {"prompt": prompt, "kind": kind}),
                        ((paper_id,), {}),
                        ((paper,), {}),
                        ((request,), {}),
                    ],
                )
        except Exception as exc:
            raise WebError(502, "analysis_failed", str(exc)[:500]) from exc
        return {
            "paper_id": paper_id or None,
            "paper_ids": paper_ids,
            "query": query_text,
            "kind": kind,
            "prompt": prompt,
            "analysis": _jsonable(result),
        }

    def _list_store_papers(self) -> list[Any]:
        store = self.dependencies.store
        method = getattr(store, "list_papers", None) if store is not None else None
        if not callable(method):
            return []
        try:
            result = method()
        except Exception as exc:
            raise WebError(503, "storage_unavailable", str(exc)[:500]) from exc
        return list(result or [])

    def _get_store_paper(self, paper_id: str) -> Any | None:
        store = self.dependencies.store
        method = getattr(store, "get_paper", None) if store is not None else None
        if not callable(method):
            raise WebError(503, "storage_unavailable", "paper storage is not configured")
        try:
            return method(paper_id)
        except Exception as exc:
            raise WebError(503, "storage_unavailable", str(exc)[:500]) from exc

    def _paper_list_item(self, paper: Any) -> dict[str, Any]:
        item = _paper_dict(paper)
        item.setdefault("snippet", item.get("abstract", ""))
        item.setdefault("score", None)
        item.setdefault("search_source", "")
        return item

    def _load_profile(self, profile_id: str) -> tuple[dict[str, Any], int]:
        store = self.dependencies.store
        method = getattr(store, "load_profile", None) if store is not None else None
        if not callable(method):
            raise WebError(503, "storage_unavailable", "profile storage is not configured")
        try:
            state, version = method(profile_id)
        except Exception as exc:
            raise WebError(503, "storage_unavailable", str(exc)[:500]) from exc
        return dict(state or {}), int(version)

    def _save_profile(self, profile_id: str, state: dict[str, Any], version: int) -> None:
        store = self.dependencies.store
        method = getattr(store, "save_profile", None) if store is not None else None
        if not callable(method):
            raise WebError(503, "storage_unavailable", "profile storage is not configured")
        try:
            method(profile_id, state, version)
        except Exception as exc:
            raise WebError(503, "storage_unavailable", str(exc)[:500]) from exc

    def _list_memory_items(
        self, profile_id: str, status: str, limit: int, text: str
    ) -> list[Any]:
        store = self.dependencies.store
        if store is None:
            return []
        if text and callable(getattr(store, "search_memory_items", None)):
            try:
                return [_jsonable(item) for item in store.search_memory_items(text, profile_id=profile_id, limit=limit)]
            except Exception as exc:
                raise WebError(503, "memory_read_failed", str(exc)[:500]) from exc
        method = getattr(store, "list_memory_items", None)
        if not callable(method):
            return []
        try:
            return [
                _jsonable(item)
                for item in method(
                    profile_id=profile_id,
                    status=None if status in {"", "all"} else status,
                    limit=limit,
                )
            ]
        except Exception as exc:
            raise WebError(503, "memory_read_failed", str(exc)[:500]) from exc

    def _list_memory_proposals(self, profile_id: str, limit: int) -> list[Any]:
        store = self.dependencies.store
        method = getattr(store, "list_memory_proposals", None) if store is not None else None
        if not callable(method):
            return []
        try:
            return [
                _jsonable(item)
                for item in method(profile_id=profile_id, status="pending", limit=limit)
            ]
        except Exception as exc:
            raise WebError(503, "memory_read_failed", str(exc)[:500]) from exc

    def _read_json_object(self, body: bytes) -> dict[str, Any]:
        if len(body) > MAX_BODY_BYTES:
            raise WebError(413, "body_too_large", "request body is too large")
        if not body.strip():
            return {}
        try:
            value = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise WebError(400, "invalid_json", "request body must be valid UTF-8 JSON") from exc
        if not isinstance(value, dict):
            raise WebError(400, "invalid_json", "request body must be a JSON object")
        return dict(value)

    def _static(self, path: str) -> WebResponse:
        relative = "index.html" if path in {"", "/"} else path.lstrip("/")
        if relative not in {"index.html", "app.js", "styles.css"}:
            raise WebError(404, "not_found", "static resource not found")
        target = (self.frontend_dir / relative).resolve()
        if self.frontend_dir not in target.parents and target != self.frontend_dir:
            raise WebError(404, "not_found", "static resource not found")
        try:
            content = target.read_bytes()
        except FileNotFoundError as exc:
            raise WebError(404, "not_found", "frontend resource is missing") from exc
        content_type = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if content_type.startswith("text/") or target.suffix in {".js", ".css"}:
            content_type += "; charset=utf-8"
        return WebResponse(200, content, content_type, {"Cache-Control": "no-cache"})

    @staticmethod
    def _success(data: Any) -> dict[str, Any]:
        return {"ok": True, "data": _jsonable(data), "error": None}

    @staticmethod
    def _json(status: int, data: Any) -> WebResponse:
        payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return WebResponse(status, payload)


class LibraryHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int], app: LibraryWebApp):
        self.app = app
        super().__init__(address, LibraryRequestHandler)

    def server_bind(self) -> None:
        # HTTPServer.server_bind calls socket.getfqdn(), which can block on a
        # machine with slow local DNS even though this service is loopback-only.
        socketserver.TCPServer.server_bind(self)
        self.server_name = self.server_address[0]
        self.server_port = self.server_address[1]

    def server_close(self) -> None:
        try:
            self.app.close()
        finally:
            super().server_close()


class LibraryRequestHandler(BaseHTTPRequestHandler):
    server: LibraryHTTPServer
    protocol_version = "HTTP/1.1"
    server_version = "ResearchLibrary/0.1"

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PUT(self) -> None:
        self._dispatch("PUT")

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.send_header("Allow", "GET, POST, PUT, OPTIONS")
        self.end_headers()

    def _dispatch(self, method: str) -> None:
        try:
            content_length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            content_length = -1
        if content_length < 0:
            self._write(LibraryWebApp._json(400, {"ok": False, "data": None, "error": {"code": "invalid_content_length", "message": "invalid Content-Length"}}))
            return
        body = self.rfile.read(min(content_length, MAX_BODY_BYTES + 1)) if content_length else b""
        with self.server.app.request_lock:
            try:
                try:
                    response = self.server.app.handle(method, self.path, self.headers, body)
                except WebError as exc:
                    error = {"code": exc.code, "message": exc.message}
                    if exc.details is not None:
                        error["details"] = _jsonable(exc.details)
                    response = LibraryWebApp._json(
                        exc.status,
                        {"ok": False, "data": None, "error": error},
                    )
                except Exception as exc:
                    response = LibraryWebApp._json(
                        500,
                        {
                            "ok": False,
                            "data": None,
                            "error": {"code": "internal_error", "message": str(exc)[:500]},
                        },
                    )
                self._write(response)
            finally:
                self.server.app.dependencies.reset_lazy_services()
                store = self.server.app.dependencies.store
                close_current = getattr(store, "close_current", None)
                if callable(close_current):
                    close_current()

    def _write(self, response: WebResponse) -> None:
        self.send_response(response.status)
        self.send_header("Content-Type", response.content_type)
        self.send_header("Content-Length", str(len(response.body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, value in response.headers.items():
            self.send_header(key, value)
        if response.status >= 400:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if response.body:
            self.wfile.write(response.body)

    def log_message(self, _format: str, *_args: Any) -> None:
        # Keep the local API quiet; callers can add their own request logging.
        return


def _extract_hits(result: Any) -> tuple[list[Any], int | None]:
    if isinstance(result, Mapping):
        raw = result.get("hits", result.get("items", []))
        total = result.get("total")
    else:
        raw = result or []
        total = None
    if isinstance(raw, (str, bytes)) or not isinstance(raw, Sequence):
        raise WebError(502, "invalid_search_result", "search result hits must be a sequence")
    return list(raw), int(total) if total is not None else None


def _snippet(text: str, terms: Sequence[str], width: int = 280) -> str:
    clean = " ".join(text.split())
    if len(clean) <= width:
        return clean
    start = 0
    lowered = clean.lower()
    for term in terms:
        position = lowered.find(term.lower())
        if position >= 0:
            start = max(0, position - 80)
            break
    excerpt = clean[start : start + width]
    return ("..." if start else "") + excerpt + ("..." if start + width < len(clean) else "")


def _utc_now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat()


def create_server(
    host: str = "127.0.0.1",
    port: int = 8000,
    *,
    db_path: str | Path | None = None,
    dependencies: WebDependencies | None = None,
    frontend_dir: str | Path = DEFAULT_FRONTEND_DIR,
) -> LibraryHTTPServer:
    """Create a server suitable for embedding or ``python -m backend.web``."""
    owns_store = False
    if dependencies is None:
        store = _ThreadLocalSQLiteStore(db_path or os.getenv("LIBRARY_DB", DEFAULT_DB_PATH))
        dependencies = WebDependencies(store=store)
        owns_store = store is not None
    elif dependencies.store is not None and not isinstance(
        dependencies.store, _ThreadLocalSQLiteStore
    ):
        store_path = getattr(dependencies.store, "db_path", None)
        if store_path is not None:
            dependencies.store = _ThreadLocalSQLiteStore(store_path)
    app = LibraryWebApp(dependencies, frontend_dir=frontend_dir, owns_store=owns_store)
    return LibraryHTTPServer((host, port), app)


def serve(
    host: str = "127.0.0.1",
    port: int = 8787,
    db_path: str | Path | None = DEFAULT_DB_PATH,
    root: str | Path | None = DEFAULT_FRONTEND_DIR,
) -> None:
    """Start the local API and static frontend until interrupted.

    ``root`` is the directory containing ``index.html``, ``app.js`` and
    ``styles.css``.  The function intentionally owns the server lifecycle so
    a future CLI can call this stable entry point directly.
    """
    server = create_server(
        host,
        port,
        db_path=db_path,
        frontend_dir=root or DEFAULT_FRONTEND_DIR,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Research library web API")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--db", type=Path, default=None)
    args = parser.parse_args(argv)
    server = create_server(args.host, args.port, db_path=args.db)
    print(f"Research library web server: http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
