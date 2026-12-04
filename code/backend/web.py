"""Small dependency-light HTTP API for the local research library.

The optional document, search, analysis, and document-memory packages are
loaded only when an endpoint needs them.  The API therefore remains useful
with the current SQLite metadata store while those packages are developed.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib
import inspect
import json
import mimetypes
import os
import re
import socketserver
import tempfile
import threading
import uuid
from dataclasses import asdict, dataclass, field, is_dataclass
from datetime import datetime, timedelta, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Sequence
from urllib.parse import parse_qs, quote, unquote, urlsplit

from backend.contracts import SearchQuery


ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DB_PATH = ROOT / "data" / "runtime" / "library.db"
DEFAULT_FRONTEND_DIR = ROOT / "code" / "frontend"
MAX_BODY_BYTES = 2 * 1024 * 1024
MAX_PAGE_SIZE = 100
WEB_STATE_VERSION = 1
PAGE_DATA_SCHEMA = "research-library.page.v1"
DAILY_REPORT_SCHEMA = "research-library.daily-report.v2"
SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

FEEDBACK_CANCEL_TARGETS = {
    "unliked": "liked",
    "unsaved": "saved",
    "unstarred": "starred",
}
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
    | set(FEEDBACK_CANCEL_TARGETS)
)
SEARCH_MODES = frozenset({"keyword", "semantic", "hybrid"})
STATIC_FILES = frozenset(
    {
        "index.html",
        "search.html",
        "library.html",
        "reader.html",
        "memory.html",
        "app.js",
        "common.js",
        "inbox.js",
        "search.js",
        "library.js",
        "reader.js",
        "memory.js",
        "styles.css",
    }
)
PAPER_VIEWS = frozenset(
    {"daily", "saved", "starred", "liked", "downloaded", "processed", "unread", "all"}
)
PAPER_SORTS = frozenset({"recent", "published", "title", "domain", "relevance"})
PAPER_GROUPS = frozenset({"domain", "tag"})
EVENT_FLAG_TYPES = frozenset(
    {"liked", "saved", "starred", "opened", "viewed", "skipped", "disliked", "not_relevant"}
)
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
    stream: Callable[[Callable[[bytes], None]], None] | None = None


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
    daily_service: Any = _UNSET
    report_service: Any = _UNSET
    annotation_service: Any = _UNSET
    insight_service: Any = _UNSET
    notes_service: Any = _UNSET
    preference_service: Any = _UNSET
    render_service: Any = _UNSET
    page_data_service: Any = _UNSET
    data_service: Any = _UNSET
    scheduler: Any = _UNSET
    schedule_service: Any = _UNSET
    web_state_path: str | Path | None = None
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


def _atomic_json_write(path: Path, value: Any) -> None:
    """Persist derived web state without exposing a second database schema."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path: str | None = None
    try:
        descriptor, temporary_path = tempfile.mkstemp(
            prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent)
        )
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump(_jsonable(value), handle, ensure_ascii=False, indent=2, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_path, path)
        temporary_path = None
    except OSError as exc:
        raise WebError(503, "web_state_write_failed", str(exc)[:500]) from exc
    finally:
        if temporary_path is not None:
            try:
                os.unlink(temporary_path)
            except OSError:
                pass


class _WebJsonRepository:
    """Small file-backed adapter for data not represented by the current store.

    The adapter is deliberately replaceable: deployed applications can inject
    domain services through ``WebDependencies`` while the HTTP contract stays
    usable during the store migration.
    """

    DEFAULT_STATE = {
        "version": WEB_STATE_VERSION,
        "annotations": {},
        "preferences": [],
        "daily_reports": {},
        "render_data": {},
        "scheduler": {},
    }

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path).expanduser().resolve()
        self._lock = threading.RLock()

    def load(self) -> dict[str, Any]:
        with self._lock:
            if not self.path.exists():
                return json.loads(json.dumps(self.DEFAULT_STATE))
            try:
                value = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise WebError(502, "web_state_read_failed", str(exc)[:500]) from exc
            if not isinstance(value, Mapping):
                raise WebError(502, "web_state_invalid", "web state must be a JSON object")
            state = json.loads(json.dumps(self.DEFAULT_STATE))
            state.update(dict(value))
            return state

    def save(self, state: Mapping[str, Any]) -> dict[str, Any]:
        with self._lock:
            value = dict(state)
            value["version"] = WEB_STATE_VERSION
            _atomic_json_write(self.path, value)
            return value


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
        self._web_repository = _WebJsonRepository(self._resolve_web_state_path())

    def _resolve_web_state_path(self) -> Path:
        configured = self.dependencies.web_state_path
        if configured is not None:
            path = Path(configured).expanduser()
            return path if path.suffix.lower() == ".json" else path / "web_state.json"

        store_path = getattr(self.dependencies.store, "db_path", None)
        if store_path is not None:
            path = Path(store_path).expanduser()
            if path.parent.name == "runtime":
                return path.parent.parent / "output" / "web_state.json"
            return path.parent / "web_state.json"
        return ROOT / "data" / "output" / "web_state.json"

    def _web_state(self) -> dict[str, Any]:
        return self._web_repository.load()

    def _save_web_state(self, state: Mapping[str, Any]) -> dict[str, Any]:
        return self._web_repository.save(state)

    def _configured_service(self, names: Sequence[str]) -> Any | None:
        for name in names:
            value = getattr(self.dependencies, name, _UNSET)
            if value is _UNSET:
                continue
            return value
        value = getattr(self.dependencies, "data_service", _UNSET)
        return None if value is _UNSET else value

    def close(self) -> None:
        scheduler = None
        for name in ("scheduler", "schedule_service"):
            value = getattr(self.dependencies, name, _UNSET)
            if value is not _UNSET:
                scheduler = value
                break
        close_scheduler = getattr(scheduler, "close", None)
        if callable(close_scheduler):
            close_scheduler()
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
            if len(parts) == 3 and parts[2] == "pdf" and method == "GET":
                return self._paper_pdf(parts[1])
            if len(parts) == 4 and parts[2] in {"resource", "resources", "asset", "assets"} and method == "GET":
                return self._paper_resource(parts[1], unquote(parts[3]))
            if len(parts) == 3 and parts[2] == "events" and method == "POST":
                return self._json(200, self._success(self._record_event(parts[1], body)))
            if len(parts) == 3 and parts[2] == "process" and method == "POST":
                return self._json(200, self._success(self._process_paper(parts[1], body)))
            if len(parts) == 3 and parts[2] == "document" and method == "GET":
                return self._json(200, self._success(self._paper_document(parts[1])))
            if len(parts) == 3 and parts[2] in {"workspace", "reader-workspace"}:
                return self._json(
                    200,
                    self._success(self._paper_workspace_route(method, parts[1], body)),
                )
            if len(parts) in {3, 4} and parts[2] == "context":
                if len(parts) == 3 and method == "GET":
                    return self._json(200, self._success(self._paper_context(parts[1], query)))
                if len(parts) == 4 and parts[3] == "search" and method in {"GET", "POST"}:
                    return self._json(200, self._success(self._paper_context(parts[1], query, body)))
            if len(parts) in {3, 4} and parts[2] in {
                "glossary",
                "terms",
                "vocabulary",
            }:
                return self._json(
                    200,
                    self._success(
                        self._glossary_route(
                            method,
                            parts[1],
                            parts[3] if len(parts) == 4 else None,
                            query,
                            body,
                        )
                    ),
                )
            if len(parts) in {3, 4} and parts[2] in {
                "note",
                "notes",
                "mark",
                "marks",
                "insight",
                "insights",
                "highlight",
                "highlights",
            }:
                annotation_kind = {
                    "note": "notes",
                    "notes": "notes",
                    "mark": "marks",
                    "marks": "marks",
                    "insight": "insights",
                    "insights": "insights",
                    "highlight": "highlights",
                    "highlights": "highlights",
                }[parts[2]]
                return self._json(
                    200,
                    self._success(
                        self._annotation_route(
                            method,
                            parts[1],
                            annotation_kind,
                            parts[3] if len(parts) == 4 else None,
                            body,
                        )
                    ),
                )
            if len(parts) == 3 and parts[2] == "annotations" and method == "GET":
                return self._json(200, self._success(self._paper_annotations(parts[1])))
            if len(parts) == 3 and parts[2] == "annotations" and method in {"PUT", "POST"}:
                return self._json(200, self._success(self._replace_annotations(parts[1], body)))
        if parts and parts[0] in {"daily-reports", "daily-report"}:
            return self._daily_route(method, parts[1:], query, body)
        if parts and parts[0] == "reports" and len(parts) >= 2 and parts[1] == "daily":
            return self._daily_route(method, parts[2:], query, body)
        if parts and parts[0] == "daily":
            return self._daily_route(method, parts[1:], query, body)
        if parts and parts[0] == "daily-papers" and method == "GET":
            if len(parts) == 1:
                return self._json(200, self._success(self._daily_papers_response(query)))
            if len(parts) == 2:
                return self._json(
                    200,
                    self._success(self._daily_papers_response(query, date_text=self._date_query_value(parts[1]))),
                )
        if parts and parts[0] in {
            "insight", "insights", "note", "notes", "mark", "marks",
            "highlight", "highlights",
        }:
            annotation_kind = {
                "note": "notes",
                "notes": "notes",
                "mark": "marks",
                "marks": "marks",
                "insight": "insights",
                "insights": "insights",
                "highlight": "highlights",
                "highlights": "highlights",
            }[parts[0]]
            if method == "GET":
                return self._json(200, self._success(self._annotation_collection_route(annotation_kind, query)))
            if method == "POST":
                payload = self._read_json_object(body)
                paper_id = str(payload.get("paper_id", "")).strip()
                if not paper_id:
                    raise WebError(400, "invalid_parameter", "paper_id is required")
                return self._json(
                    200,
                    self._success(self._annotation_route("POST", paper_id, annotation_kind, None, body)),
                )
        if parts and parts[0] in {"glossary", "terms", "vocabulary"}:
            if method == "GET":
                paper_id = str(query.get("paper_id", [""])[0]).strip()
                if not paper_id:
                    raise WebError(400, "invalid_parameter", "paper_id is required")
                return self._json(200, self._success(self._glossary_route("GET", paper_id, None, query, body)))
            if method == "POST":
                payload = self._read_json_object(body)
                paper_id = str(payload.get("paper_id", "")).strip()
                if not paper_id:
                    raise WebError(400, "invalid_parameter", "paper_id is required")
                return self._json(200, self._success(self._glossary_route("POST", paper_id, None, query, body)))
        if parts in (["preferences"], ["memory", "preferences"]):
            if method == "GET":
                return self._json(200, self._success(self._get_preferences(query)))
            if method in {"PUT", "POST"}:
                return self._json(200, self._success(self._write_preference(body)))
            if method == "DELETE":
                return self._json(200, self._success(self._delete_preference(query, body)))
        if parts and parts[0] in {"pages", "page-data", "render-data"}:
            if parts == ["render-data"] and method == "GET":
                return self._json(200, self._success(self._list_render_data()))
            page_name = parts[1] if len(parts) > 1 else query.get("page", [""])[0]
            if method == "GET":
                return self._json(200, self._success(self._get_page_data(page_name, query)))
            if method in {"PUT", "POST"}:
                return self._json(200, self._success(self._save_page_data(page_name, body, query)))
        if parts and parts[0] == "render" and len(parts) == 2:
            if method == "GET":
                return self._json(200, self._success(self._get_page_data(parts[1], query)))
            if method in {"PUT", "POST"}:
                return self._json(200, self._success(self._save_page_data(parts[1], body, query)))
        if parts in (["render"], ["page"]):
            if method == "GET":
                return self._json(200, self._success(self._get_page_data(query.get("page", [""])[0], query)))
            if method in {"PUT", "POST"}:
                return self._json(200, self._success(self._save_page_data(None, body, query)))
        if parts and parts[0] in {"scheduler", "schedule", "worker"}:
            if len(parts) == 1 and method == "GET":
                return self._json(200, self._success(self._scheduler_status()))
            if len(parts) == 2 and parts[1] in {"status", "health"} and method == "GET":
                return self._json(200, self._success(self._scheduler_status()))
            if len(parts) == 2 and parts[1] in {"trigger", "run", "manual"} and method in {"POST", "PUT"}:
                return self._json(202, self._success(self._trigger_scheduler(body)))
        if parts == ["memory"]:
            if method == "GET":
                return self._json(200, self._success(self._get_memory(query)))
            if method == "PUT":
                return self._json(200, self._success(self._update_memory(body)))
        if parts == ["memory", "correction"] and method == "POST":
            return self._json(200, self._success(self._correct_memory(body)))
        if parts == ["analysis"] and method == "POST":
            return self._json(200, self._success(self._analyze(body)))
        if parts == ["analysis", "stream"] and method == "POST":
            return self._analysis_stream(body)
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
            health_method = _method(self.dependencies.store, ("health", "ping", "check_health"))
            if health_method is not None:
                try:
                    health_result = _jsonable(_invoke(health_method, [((), {})]))
                    if isinstance(health_result, Mapping):
                        storage.update(dict(health_result))
                        storage["available"] = bool(health_result.get("available", True))
                    elif health_result is not None:
                        storage["available"] = bool(health_result)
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
        view = query.get("view", ["all"])[0].strip().lower() or "all"
        if view not in PAPER_VIEWS:
            raise WebError(
                400,
                "invalid_parameter",
                "view must be daily, saved, starred, liked, downloaded, processed, unread, or all",
            )
        raw_sort = query.get("sort", [None])[0]
        sort_requested = raw_sort not in (None, "")
        sort = (raw_sort or "recent").strip().lower()
        if sort not in PAPER_SORTS:
            raise WebError(
                400,
                "invalid_parameter",
                "sort must be recent, published, title, domain, or relevance",
            )
        # Search services already return relevance order. ``relevance`` is an
        # explicit UI value, but it must not trigger a second metadata sort.
        if text and sort == "relevance":
            sort_requested = False
        raw_group = query.get("group_by", [None])[0]
        group_by = (raw_group or "").strip().lower() or None
        if group_by is not None and group_by not in PAPER_GROUPS:
            raise WebError(400, "invalid_parameter", "group_by must be domain or tag")
        raw_days = query.get("days", [None])[0]
        days = (
            None
            if raw_days in (None, "", "all")
            else _parse_int(raw_days, 1, minimum=1, maximum=3650)
        )
        if view == "daily" and days is None:
            days = 1
        date_text = self._date_query_value(query.get("date", [None])[0])
        filters = self._paper_filters(query)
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
                return self._service_search(
                    service,
                    text,
                    mode,
                    page,
                    page_size,
                    offset,
                    view=view,
                    sort=sort,
                    sort_requested=sort_requested,
                    group_by=group_by,
                    days=days,
                    date_text=date_text,
                    filters=filters,
                )
            if mode != "keyword":
                raise WebError(
                    503,
                    "search_unavailable",
                    "semantic or hybrid search requires LibrarySearchService",
                    {"service": "LibrarySearchService", "error": service_error},
                )
            items = self._keyword_fallback(text)
            retrieval = "metadata_fallback"
            items = self._decorate_items(items)
            if view != "all" or days is not None or date_text is not None or filters:
                items = self._filter_paper_items(
                    items, view=view, days=days, date_text=date_text, filters=filters
                )
            if sort_requested or view == "daily":
                items = self._sort_paper_items(items, sort)
        else:
            items = [self._paper_list_item(paper) for paper in self._list_store_papers()]
            retrieval = "metadata"
            items = self._decorate_items(items)
            items = self._filter_paper_items(
                items, view=view, days=days, date_text=date_text, filters=filters
            )
            items = self._sort_paper_items(items, sort)
        return self._paper_list_response(
            items,
            page=page,
            page_size=page_size,
            offset=offset,
            query=text,
            mode=mode,
            retrieval=retrieval,
            view=view,
            sort=sort,
            group_by=group_by,
            days=days,
            date_text=date_text,
            filters=filters,
        )

    def _paper_list_response(
        self,
        items: Sequence[Mapping[str, Any]],
        *,
        page: int,
        page_size: int,
        offset: int,
        query: str,
        mode: str,
        retrieval: str,
        view: str,
        sort: str,
        group_by: str | None,
        days: int | None,
        date_text: str | None = None,
        filters: Mapping[str, Any] | None = None,
        total: int | None = None,
        has_more: bool | None = None,
        already_paged: bool = False,
    ) -> dict[str, Any]:
        if already_paged:
            page_items = [dict(item) for item in items]
            resolved_total = len(page_items) if total is None else total
            resolved_has_more = bool(has_more)
        else:
            resolved_total = len(items) if total is None else total
            page_items = [dict(item) for item in items[offset : offset + page_size]]
            resolved_has_more = offset + len(page_items) < resolved_total
        return {
            "items": page_items,
            "page": page,
            "page_size": page_size,
            "total": resolved_total,
            "has_more": resolved_has_more,
            "query": query,
            "mode": mode,
            "retrieval": retrieval,
            "view": view,
            "sort": sort,
            "group_by": group_by,
            "days": days,
            "date": date_text,
            "filters": dict(filters or {}),
            "total_pages": (resolved_total + page_size - 1) // page_size if resolved_total else 0,
            "groups": self._group_paper_items(page_items, group_by),
        }

    def _decorate_items(self, items: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
        """Attach stable UI state without making the store schema a UI contract."""
        feedback = self._feedback_flags()
        metadata = self._paper_storage_metadata()
        papers: dict[str, Any] = {}
        processing: dict[str, dict[str, Any]] = {}
        decorated: list[dict[str, Any]] = []
        for raw_item in items:
            item = dict(raw_item)
            paper_id = str(item.get("paper_id", ""))
            if paper_id and paper_id not in papers:
                try:
                    papers[paper_id] = self._get_store_paper(paper_id)
                except WebError:
                    papers[paper_id] = None
            paper = papers.get(paper_id)
            if paper_id not in processing:
                if paper is not None:
                    processing[paper_id] = self._processing_status(paper)
                else:
                    processing[paper_id] = {
                        "status": "not_downloaded",
                        "downloaded": False,
                        "parsed": False,
                    }
            item_metadata = metadata.get(paper_id, {})
            for key, value in item_metadata.items():
                if item.get(key) in (None, ""):
                    item[key] = value

            annotations = self._paper_annotations(paper_id, check_paper=False)
            for key in ("notes", "marks", "insights"):
                item[key] = annotations.get(key, item.get(key, []))
            paper_insights = self._paper_insights(paper_id)
            if paper_insights:
                item["paper_insights"] = paper_insights
                for field in ("keywords", "domains", "methods", "key_findings"):
                    values = self._value_list(paper_insights.get(field))
                    if values:
                        item[field] = list(dict.fromkeys(self._value_list(item.get(field)) + values))
            generated_keywords = self._annotation_values(annotations, "keywords")
            generated_methods = self._annotation_values(annotations, "methods")
            if generated_keywords:
                item["keywords"] = list(
                    dict.fromkeys(self._value_list(item.get("keywords")) + generated_keywords)
                )
            if generated_methods:
                item["methods"] = list(
                    dict.fromkeys(self._value_list(item.get("methods")) + generated_methods)
                )

            state = dict(feedback.get(paper_id, self._empty_feedback_flags()))
            status = processing[paper_id]
            status_name = str(status.get("status", "")).lower()
            downloaded = bool(status.get("downloaded"))
            if "downloaded" not in status:
                downloaded = status_name in {"downloaded", "processed"}
            processed = bool(status.get("parsed")) or status_name == "processed"
            read = bool(state.get("opened") or state.get("viewed"))
            state.update(
                {
                    "unread": not read,
                    "downloaded": downloaded,
                    "processed": processed,
                }
            )
            state["marked"] = bool(
                item.get("marked")
                or item.get("marks")
                or state.get("starred")
                or state.get("saved")
            )
            item["flags"] = state
            item["processing"] = dict(status)
            item["domain"] = str(
                item.get("domain")
                or (self._value_list(paper_insights.get("domains")) if paper_insights else [])[0]
                if (paper_insights and self._value_list(paper_insights.get("domains")))
                else item.get("domain") or self._paper_domain(item)
            )
            item["marked"] = bool(state.get("marked"))
            decorated.append(item)
        return decorated

    def _paper_insights(self, paper_id: str) -> dict[str, Any] | None:
        providers: list[Any] = []
        configured = getattr(self.dependencies, "insight_service", _UNSET)
        if configured is not _UNSET and configured is not None:
            providers.append(configured)
        if self.dependencies.store is not None:
            providers.append(self.dependencies.store)
        for provider in providers:
            method = _method(
                provider,
                ("get_paper_insights", "get_paper_insight", "get_insights", "paper_insights"),
            )
            if method is None:
                continue
            try:
                value = _invoke(
                    method,
                    [((paper_id,), {}), ((), {"paper_id": paper_id})],
                )
            except Exception as exc:
                raise WebError(502, "insight_read_failed", str(exc)[:500]) from exc
            normalized = _jsonable(value)
            if isinstance(normalized, Mapping):
                result = dict(normalized)
                if str(result.get("status", "")).lower() == "deleted":
                    return None
                return result
            return None
        return None

    def _delete_paper_insights(self, paper_id: str) -> bool:
        providers: list[Any] = []
        configured = getattr(self.dependencies, "insight_service", _UNSET)
        if configured is not _UNSET and configured is not None:
            providers.append(configured)
        if self.dependencies.store is not None:
            providers.append(self.dependencies.store)
        current = self._paper_insights(paper_id)
        for provider in providers:
            method = _method(
                provider,
                ("delete_paper_insights", "delete_paper_insight", "remove_paper_insights"),
            )
            if method is not None:
                try:
                    _invoke(
                        method,
                        [((paper_id,), {}), ((), {"paper_id": paper_id})],
                    )
                except Exception as exc:
                    raise WebError(502, "insight_write_failed", str(exc)[:500]) from exc
                return True

        if current is None:
            return False
        updated = dict(current)
        updated["paper_id"] = paper_id
        updated["status"] = "deleted"
        updated["source"] = "web"
        self._upsert_paper_insights(paper_id, updated)
        return True

    def _upsert_paper_insights(
        self, paper_id: str, payload: Mapping[str, Any]
    ) -> dict[str, Any] | None:
        """Persist structured model/user labels through the service boundary."""
        providers: list[Any] = []
        configured = getattr(self.dependencies, "insight_service", _UNSET)
        if configured is not _UNSET and configured is not None:
            providers.append(configured)
        if self.dependencies.store is not None:
            providers.append(self.dependencies.store)
        if not providers:
            return None

        fields = {
            "keywords": payload.get("keywords", payload.get("tags", [])),
            "domains": payload.get("domains", payload.get("domain", [])),
            "methods": payload.get("methods", payload.get("method", [])),
            "key_findings": payload.get(
                "key_findings", payload.get("findings", payload.get("evidence", []))
            ),
            "insights": payload.get(
                "insights", payload.get("content", payload.get("text", []))
            ),
            "source": payload.get("source", "user"),
            "model": payload.get("model"),
            "source_metadata": payload.get("source_metadata", {}),
            "model_metadata": payload.get("model_metadata", {}),
            "metadata": payload.get("metadata", {}),
            "analysis_kind": payload.get("analysis_kind", payload.get("kind", "insight")),
            "status": payload.get("status", "completed"),
            "raw": payload.get("raw", payload.get("content", payload.get("text", {}))),
        }
        record = dict(payload)
        record["paper_id"] = paper_id
        for provider in providers:
            method = _method(
                provider,
                (
                    "upsert_paper_insights",
                    "upsert_paper_insight",
                    "save_paper_insights",
                    "save_insights",
                ),
            )
            if method is None:
                continue
            try:
                value = _invoke(
                    method,
                    [
                        ((paper_id,), fields),
                        ((record,), {}),
                        ((paper_id, record), {}),
                        ((), {"paper_id": paper_id, **fields}),
                    ],
                )
            except Exception as exc:
                raise WebError(502, "insight_write_failed", str(exc)[:500]) from exc
            normalized = _jsonable(value)
            if isinstance(normalized, Mapping):
                return dict(normalized)
            return None
        return None

    @staticmethod
    def _empty_feedback_flags() -> dict[str, bool]:
        return {event_type: False for event_type in EVENT_FLAG_TYPES} | {
            "unread": True,
            "downloaded": False,
            "processed": False,
        }

    def _feedback_flags(self) -> dict[str, dict[str, bool]]:
        store = self.dependencies.store
        method = getattr(store, "list_feedback_events", None) if store is not None else None
        if not callable(method):
            return {}
        try:
            events = _invoke(method, [((10000,), {}), ((), {})])
        except Exception:
            return {}
        result: dict[str, dict[str, bool]] = {}
        ordered_events = [
            (index, raw_event)
            for index, raw_event in enumerate(_jsonable(events or []))
            if isinstance(raw_event, Mapping)
        ]

        def event_order(entry: tuple[int, Mapping[str, Any]]) -> tuple[int, int, int]:
            index, raw_event = entry
            try:
                return (0, int(raw_event.get("event_id")), index)
            except (TypeError, ValueError):
                return (1, 0, index)

        ordered_events.sort(key=event_order)
        for _index, raw_event in ordered_events:
            paper_id = str(raw_event.get("paper_id", ""))
            event_type = str(raw_event.get("event_type", "")).lower()
            if not paper_id:
                continue
            state = result.setdefault(paper_id, self._empty_feedback_flags())
            if event_type in EVENT_FLAG_TYPES:
                state[event_type] = True
            else:
                target = FEEDBACK_CANCEL_TARGETS.get(event_type)
                if target:
                    state[target] = False
        return result

    def _paper_storage_metadata(self) -> dict[str, dict[str, Any]]:
        store = self.dependencies.store
        method = _method(
            store,
            (
                "list_paper_metadata",
                "paper_metadata",
                "get_paper_metadata",
                "list_paper_states",
            ),
        )
        if method is None:
            return {}
        try:
            raw = _invoke(method, [((), {}), ((10000,), {})])
        except Exception:
            return {}
        if isinstance(raw, Mapping):
            if "items" in raw or "papers" in raw:
                raw = raw.get("items", raw.get("papers", []))
            else:
                return {
                    str(key): dict(value)
                    for key, value in raw.items()
                    if isinstance(value, Mapping)
                }
        result: dict[str, dict[str, Any]] = {}
        for item in _jsonable(raw or []):
            if not isinstance(item, Mapping):
                continue
            paper_id = str(item.get("paper_id", "")).strip()
            if paper_id:
                result[paper_id] = dict(item)
        return result

    def _filter_paper_items(
        self,
        items: Sequence[Mapping[str, Any]],
        *,
        view: str,
        days: int | None,
        date_text: str | None = None,
        filters: Mapping[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        filtered: list[dict[str, Any]] = []
        cutoff = None
        if days is not None:
            cutoff = datetime.now(timezone.utc) - timedelta(days=days)
        for raw_item in items:
            item = dict(raw_item)
            flags = item.get("flags", {})
            if view in {"saved", "starred", "liked", "downloaded", "processed", "unread"}:
                if not bool(flags.get(view)):
                    continue
            if view == "daily" or cutoff is not None:
                timestamp = self._item_timestamp(item, window=True)
                if timestamp is None or cutoff is None or timestamp < cutoff:
                    continue
            if date_text is not None and not self._paper_matches_date(item, date_text):
                continue
            if filters and not self._paper_matches_filters(item, filters):
                continue
            filtered.append(item)
        return filtered

    @staticmethod
    def _query_values(values: Sequence[str] | None) -> list[str]:
        result: list[str] = []
        for raw in values or ():
            for value in str(raw).replace(";", ",").split(","):
                value = value.strip().casefold()
                if value and value not in result:
                    result.append(value)
        return result

    @staticmethod
    def _value_list(value: Any) -> list[str]:
        if value is None:
            return []
        if isinstance(value, str):
            values = value.replace(";", ",").split(",")
        elif isinstance(value, Sequence) and not isinstance(value, (bytes, bytearray)):
            values = [str(item) for item in value]
        else:
            values = [str(value)]
        return [item.strip() for item in values if item and item.strip()]

    def _date_query_value(self, value: str | None) -> str | None:
        if value in (None, ""):
            return None
        text = str(value).strip()
        try:
            return datetime.strptime(text, "%Y-%m-%d").date().isoformat()
        except ValueError as exc:
            raise WebError(400, "invalid_parameter", "date must use YYYY-MM-DD") from exc

    def _paper_filters(self, query: Mapping[str, list[str]]) -> dict[str, Any]:
        filters: dict[str, Any] = {}
        aliases = {
            "tags": "tag",
            "keywords": "keyword",
            "methods": "method",
            "marks": "mark",
            "insights": "insight",
        }
        for field_name in ("tags", "keywords", "methods", "marks", "insights"):
            values = self._query_values(query.get(field_name, query.get(aliases[field_name])))
            if values:
                filters[field_name] = values
        for alias in ("ideas", "findings", "key_findings", "takeaways"):
            values = self._query_values(query.get(alias))
            if values:
                filters["insights"] = values
                break
        domains = self._query_values(query.get("domain"))
        if domains:
            filters["domain"] = domains

        marked_values = self._query_values(query.get("marked"))
        if marked_values:
            if marked_values[0] in {"true", "1", "yes", "on"}:
                filters["marked"] = True
            elif marked_values[0] in {"false", "0", "no", "off"}:
                filters["marked"] = False
            else:
                filters["marked"] = marked_values

        note_values = self._query_values(query.get("notes"))
        if note_values:
            if note_values[0] in {"true", "1", "yes", "on"}:
                filters["notes"] = True
            elif note_values[0] in {"false", "0", "no", "off"}:
                filters["notes"] = False
            else:
                filters["notes"] = note_values
        return filters

    def _paper_matches_date(self, item: Mapping[str, Any], date_text: str) -> bool:
        for field_name in (
            "published_at",
            "source_updated_at",
            "ingested_at",
            "updated_at",
        ):
            raw = item.get(field_name)
            if raw is None:
                continue
            parsed = self._parse_timestamp(raw)
            if parsed is not None and parsed.date().isoformat() == date_text:
                return True
            if str(raw).strip()[:10] == date_text:
                return True
        return False

    def _paper_matches_filters(self, item: Mapping[str, Any], filters: Mapping[str, Any]) -> bool:
        tags = [value.casefold() for value in self._value_list(item.get("tags"))]
        structured = item.get("paper_insights", {})
        structured = structured if isinstance(structured, Mapping) else {}
        keywords = [
            value.casefold()
            for value in self._value_list(item.get("keywords"))
            + self._value_list(structured.get("keywords"))
        ]
        methods = [
            value.casefold()
            for value in self._value_list(item.get("methods"))
            + self._value_list(structured.get("methods"))
        ]
        insights = [
            value.casefold()
            for value in (
                self._value_list(item.get("insights"))
                + self._value_list(item.get("key_findings"))
                + self._value_list(structured.get("insights"))
                + self._value_list(structured.get("key_findings"))
            )
        ]
        domains = [
            value.casefold()
            for value in (
                self._value_list(item.get("domain"))
                + self._value_list(item.get("domains"))
                + self._value_list(structured.get("domains"))
            )
            if value.strip()
        ] or [self._paper_domain(item).casefold()]
        notes = self._annotation_text_values(item.get("notes"), ("text", "content", "note"))
        marks = self._annotation_text_values(
            item.get("marks"), ("label", "mark", "tag", "name", "text", "content")
        )
        marked = bool(item.get("marked") or marks or item.get("flags", {}).get("marked"))

        def contains_any(values: Sequence[str], wanted: Any) -> bool:
            wanted_values = wanted if isinstance(wanted, list) else [wanted]
            return any(
                candidate == value or candidate in value or value in candidate
                for candidate in values
                for value in wanted_values
            )

        for field_name, values in filters.items():
            if field_name == "tags" and not contains_any(tags, values):
                return False
            if field_name == "keywords" and not contains_any(keywords or tags, values):
                return False
            if field_name == "methods" and not contains_any(methods, values):
                return False
            if field_name == "marks" and not contains_any(marks, values):
                return False
            if field_name == "insights" and not contains_any(insights, values):
                return False
            if field_name == "domain" and not contains_any(domains, values):
                return False
            if field_name == "marked":
                if isinstance(values, bool) and marked != values:
                    return False
                if isinstance(values, list) and not contains_any(marks, values):
                    return False
            if field_name == "notes":
                if isinstance(values, bool) and bool(notes) != values:
                    return False
                if isinstance(values, list) and not contains_any([item.casefold() for item in notes], values):
                    return False
        return True

    def _annotation_text_values(self, value: Any, fields: Sequence[str]) -> list[str]:
        values: list[str] = []
        if isinstance(value, Mapping):
            raw_values = [value]
        elif isinstance(value, list):
            raw_values = value
        else:
            raw_values = self._value_list(value)
        for raw in raw_values:
            if isinstance(raw, Mapping):
                candidates: list[Any] = [raw.get(field) for field in fields]
                metadata = raw.get("metadata")
                if isinstance(metadata, Mapping):
                    candidates.extend(metadata.get(field) for field in fields)
                candidates = [candidate for candidate in candidates if candidate not in (None, "")]
            else:
                candidates = [raw]
            for candidate in candidates:
                for text in self._value_list(candidate):
                    normalized = text.casefold()
                    if normalized not in {entry.casefold() for entry in values}:
                        values.append(text)
        return [value.casefold() for value in values]

    def _paper_annotations(self, paper_id: str, *, check_paper: bool = True) -> dict[str, Any]:
        if check_paper:
            paper = self._get_store_paper(paper_id)
            if paper is None:
                raise WebError(404, "paper_not_found", f"paper not found: {paper_id}")
        state = self._web_state()
        annotations = state.get("annotations", {})
        stored = annotations.get(paper_id, {}) if isinstance(annotations, Mapping) else {}
        result = {
            "paper_id": paper_id,
            "notes": self._annotation_collection(paper_id, "notes", stored),
            "marks": self._annotation_collection(paper_id, "marks", stored),
            "insights": self._annotation_collection(paper_id, "insights", stored),
            "highlights": self._annotation_collection(paper_id, "highlights", stored),
        }
        for kind in ("notes", "marks", "insights", "highlights"):
            store_values = self._store_annotation_collection(paper_id, kind)
            if store_values:
                result[kind] = store_values
        generic_service = self._configured_service(("annotation_service",))
        if generic_service is not None:
            generic = _method(generic_service, ("get_annotations", "list_annotations", "annotations"))
            if generic is not None:
                try:
                    raw = _invoke(
                        generic,
                        [
                            ((paper_id,), {}),
                            ((), {"paper_id": paper_id}),
                            ((), {}),
                        ],
                    )
                    if isinstance(raw, Mapping):
                        for kind in ("notes", "marks", "insights", "highlights"):
                            if kind in raw:
                                result[kind] = self._normalize_annotation_records(raw[kind], kind)
                except Exception as exc:
                    raise WebError(502, "annotation_read_failed", str(exc)[:500]) from exc
        for kind in ("notes", "marks", "insights", "highlights"):
            service = self._annotation_service_for(kind)
            if service is not None:
                service_values = self._service_annotation_collection(service, paper_id, kind)
                if service_values is not None:
                    result[kind] = service_values
        return result

    def _store_annotation_collection(
        self, paper_id: str, kind: str
    ) -> list[dict[str, Any]] | None:
        store = self.dependencies.store
        method = getattr(store, "list_annotations", None) if store is not None else None
        if not callable(method):
            return None
        try:
            raw = _invoke(
                method,
                [
                    ((paper_id,), {"include_deleted": False, "limit": 5000}),
                    ((paper_id,), {"limit": 5000}),
                    ((paper_id,), {}),
                ],
            )
        except Exception as exc:
            raise WebError(502, "annotation_read_failed", str(exc)[:500]) from exc
        wanted = {
            "notes": {"note"},
            "marks": {"mark", "marker"},
            "insights": {"insight"},
            "highlights": {"highlight"},
        }[kind]
        values = [
            value
            for value in (raw or [])
            if isinstance(value, Mapping)
            and str(value.get("annotation_type", value.get("type", ""))).lower() in wanted
        ]
        return self._normalize_annotation_records(values, kind)

    def _annotation_service_for(self, kind: str) -> Any | None:
        names = {
            "notes": ("annotation_service", "notes_service"),
            "marks": ("annotation_service",),
            "insights": ("annotation_service", "insight_service"),
            "highlights": ("annotation_service", "notes_service"),
        }[kind]
        return self._configured_service(names)

    def _annotation_collection(
        self, paper_id: str, kind: str, stored: Mapping[str, Any] | Any
    ) -> list[dict[str, Any]]:
        if isinstance(stored, Mapping):
            return self._normalize_annotation_records(stored.get(kind, []), kind)
        return []

    def _service_annotation_collection(
        self, service: Any, paper_id: str, kind: str
    ) -> list[dict[str, Any]] | None:
        names = {
            "notes": ("list_notes", "get_notes", "notes"),
            "marks": ("list_marks", "get_marks", "marks"),
            "insights": ("list_insights", "get_insights", "insights"),
            "highlights": ("list_highlights", "get_highlights", "highlights"),
        }[kind]
        method = _method(service, (*names, "list_annotations"))
        if method is None:
            return None
        try:
            raw = _invoke(
                method,
                [
                    ((paper_id,), {}),
                    ((), {"paper_id": paper_id, "kind": kind}),
                    ((), {"paper_id": paper_id}),
                    ((), {}),
                ],
            )
        except TypeError:
            return None
        except Exception as exc:
            raise WebError(502, "annotation_read_failed", str(exc)[:500]) from exc
        if isinstance(raw, Mapping):
            raw = raw.get(kind, raw.get("items", raw.get("annotations", [])))
        return self._normalize_annotation_records(raw, kind)

    def _normalize_annotation_records(self, raw: Any, kind: str) -> list[dict[str, Any]]:
        values = raw if isinstance(raw, Sequence) and not isinstance(raw, (str, bytes)) else [raw]
        result: list[dict[str, Any]] = []
        key = {
            "notes": "note_id",
            "marks": "mark_id",
            "insights": "insight_id",
            "highlights": "highlight_id",
        }[kind]
        for value in values:
            if isinstance(value, Mapping):
                item = dict(_jsonable(value))
            elif value in (None, ""):
                continue
            else:
                item = {"text": str(value)}
            metadata = item.get("metadata")
            if isinstance(metadata, Mapping):
                for field_name in ("keywords", "domains", "domain", "methods", "key_findings"):
                    if field_name in metadata and field_name not in item:
                        item[field_name] = metadata[field_name]
            item.setdefault(key, item.get("annotation_id") or uuid.uuid4().hex)
            item.setdefault("annotation_id", item[key])
            if kind == "notes":
                item.setdefault("text", item.get("content", ""))
            elif kind == "marks":
                item.setdefault("label", item.get("mark", item.get("tag", item.get("name", ""))))
            elif kind == "highlights":
                item.setdefault("selected_text", item.get("text", item.get("content", "")))
            else:
                item.setdefault("content", item.get("text", item.get("answer", "")))
            result.append(item)
        return result

    def _annotation_values(self, annotations: Mapping[str, Any], field_name: str) -> list[str]:
        values: list[str] = []
        for kind in ("insights", "marks"):
            for item in annotations.get(kind, []) if isinstance(annotations.get(kind), list) else []:
                if not isinstance(item, Mapping):
                    continue
                candidate = item.get(field_name)
                if candidate is None and isinstance(item.get("content"), Mapping):
                    candidate = item["content"].get(field_name)
                for value in self._value_list(candidate):
                    if value.casefold() not in {entry.casefold() for entry in values}:
                        values.append(value)
        return values

    def _annotation_route(
        self,
        method: str,
        paper_id: str,
        kind: str,
        item_id: str | None,
        body: bytes,
    ) -> dict[str, Any]:
        self._paper_annotations(paper_id)
        if method == "GET":
            annotations = self._paper_annotations(paper_id)
            if item_id is None:
                result = {"paper_id": paper_id, kind: annotations[kind]}
                if kind == "insights":
                    structured = self._paper_insights(paper_id)
                    if structured is not None:
                        result["paper_insights"] = structured
                return result
            item = next((item for item in annotations[kind] if self._annotation_id(item, kind) == item_id), None)
            if item is None:
                if kind == "insights":
                    structured = self._paper_insights(paper_id)
                    structured_id = str(structured.get("insight_id", "")) if structured else ""
                    if structured is not None and item_id in {structured_id, paper_id}:
                        return {"paper_id": paper_id, "insight": structured, "paper_insights": structured}
                raise WebError(404, "annotation_not_found", f"{kind[:-1]} not found: {item_id}")
            return {"paper_id": paper_id, kind[:-1]: item}

        if method == "POST":
            payload = self._read_json_object(body)
            structured = None
            if kind == "insights" and not any(payload.get(key) for key in ("content", "text", "answer")):
                analysis_payload = dict(payload)
                analysis_payload.update({"paper_id": paper_id, "kind": "insight"})
                generated = self._analyze(
                    json.dumps(analysis_payload, ensure_ascii=False).encode("utf-8")
                )
                payload["content"] = generated.get("analysis")
                payload["source"] = "analysis_service"
            if kind == "insights":
                structured = self._upsert_paper_insights(paper_id, payload)
            item = self._new_annotation(kind, payload)
            result = self._service_annotation_mutation("create", paper_id, kind, None, item)
            if result is not None:
                item = self._normalize_annotation_records([result], kind)[0]
            else:
                self._write_annotation_collection(paper_id, kind, self._paper_annotations(paper_id)[kind] + [item])
            response = {"paper_id": paper_id, kind[:-1]: item}
            if structured is not None:
                response["paper_insights"] = structured
            return response

        if method == "PUT":
            payload = self._read_json_object(body)
            if item_id is None:
                if kind == "insights" and self._is_structured_insight_payload(payload):
                    structured = self._upsert_paper_insights(
                        paper_id,
                        {**(self._paper_insights(paper_id) or {}), **payload},
                    )
                    return {
                        "paper_id": paper_id,
                        "insights": self._paper_annotations(paper_id)[kind],
                        "paper_insights": structured,
                    }
                values = payload.get(kind, payload.get("items", payload.get("annotations", [])))
                if not isinstance(values, list):
                    raise WebError(400, "invalid_json", f"{kind} must be a JSON array")
                records = self._normalize_annotation_records(values, kind)
                self._write_annotation_collection(paper_id, kind, records)
                return {"paper_id": paper_id, kind: records}
            current = self._paper_annotations(paper_id)[kind]
            existing = next((item for item in current if self._annotation_id(item, kind) == item_id), None)
            if existing is None:
                if kind == "insights":
                    structured = self._paper_insights(paper_id)
                    structured_id = str(structured.get("insight_id", "")) if structured else ""
                    if structured is not None and item_id in {structured_id, paper_id}:
                        updated_structured = self._upsert_paper_insights(
                            paper_id, {**structured, **payload}
                        )
                        return {
                            "paper_id": paper_id,
                            "insight": updated_structured,
                            "paper_insights": updated_structured,
                        }
                raise WebError(404, "annotation_not_found", f"{kind[:-1]} not found: {item_id}")
            updated = dict(existing)
            updated.update(payload)
            if kind == "notes" and "text" not in payload and "content" in payload:
                updated["text"] = payload["content"]
            elif kind == "marks" and "label" not in payload and "content" in payload:
                updated["label"] = payload["content"]
            elif kind == "highlights" and "selected_text" not in payload and "content" in payload:
                updated["selected_text"] = payload["content"]
            updated[self._annotation_key(kind)] = item_id
            result = self._service_annotation_mutation("update", paper_id, kind, item_id, updated)
            if result is not None:
                updated = self._normalize_annotation_records([result], kind)[0]
            else:
                records = [updated if self._annotation_id(item, kind) == item_id else item for item in current]
                self._write_annotation_collection(paper_id, kind, records)
            return {"paper_id": paper_id, kind[:-1]: updated}

        if method == "DELETE":
            current = self._paper_annotations(paper_id)[kind]
            if item_id is None:
                result = self._service_annotation_mutation("delete", paper_id, kind, None, None)
                if result is None:
                    self._write_annotation_collection(paper_id, kind, [])
                response = {"paper_id": paper_id, kind: []}
                if kind == "insights" and self._delete_paper_insights(paper_id):
                    response["paper_insights"] = None
                return response
            if not any(self._annotation_id(item, kind) == item_id for item in current):
                if kind == "insights":
                    structured = self._paper_insights(paper_id)
                    structured_id = str(structured.get("insight_id", "")) if structured else ""
                    if structured is not None and item_id in {structured_id, paper_id}:
                        self._delete_paper_insights(paper_id)
                        return {
                            "paper_id": paper_id,
                            "deleted": item_id,
                            "kind": "insight",
                            "paper_insights": None,
                        }
                raise WebError(404, "annotation_not_found", f"{kind[:-1]} not found: {item_id}")
            result = self._service_annotation_mutation("delete", paper_id, kind, item_id, None)
            if result is None:
                self._write_annotation_collection(
                    paper_id,
                    kind,
                    [item for item in current if self._annotation_id(item, kind) != item_id],
                )
            return {"paper_id": paper_id, "deleted": item_id, "kind": kind[:-1]}

        raise WebError(405, "method_not_allowed", f"{method} is not supported for annotations")

    @staticmethod
    def _annotation_key(kind: str) -> str:
        return {
            "notes": "note_id",
            "marks": "mark_id",
            "insights": "insight_id",
            "highlights": "highlight_id",
        }[kind]

    def _annotation_id(self, item: Mapping[str, Any], kind: str) -> str:
        return str(item.get(self._annotation_key(kind), ""))

    @staticmethod
    def _is_structured_insight_payload(payload: Mapping[str, Any]) -> bool:
        if any(
            key in payload
            for key in (
                "keywords",
                "tags",
                "domains",
                "domain",
                "methods",
                "method",
                "key_findings",
                "findings",
                "evidence",
                "content",
                "text",
                "source",
                "model",
                "analysis_kind",
            )
        ):
            return True
        values = payload.get("insights")
        if not isinstance(values, list):
            return False
        return not any(
            isinstance(value, Mapping)
            and any(
                key in value
                for key in (
                    "annotation_id",
                    "insight_id",
                    "content",
                    "text",
                    "answer",
                    "created_at",
                )
            )
            for value in values
        )

    def _new_annotation(self, kind: str, payload: Mapping[str, Any]) -> dict[str, Any]:
        item = dict(payload)
        item.pop("paper_id", None)
        key = self._annotation_key(kind)
        item[key] = str(item.get(key) or uuid.uuid4().hex)
        now = _utc_now()
        item.setdefault("created_at", now)
        item["updated_at"] = now
        normalized = self._normalize_annotation_records([item], kind)
        if kind == "notes" and not str(normalized[0].get("text", "")).strip():
            raise WebError(400, "invalid_note", "note text is required")
        if kind == "marks" and not str(normalized[0].get("label", "")).strip():
            raise WebError(400, "invalid_mark", "mark label is required")
        if kind == "highlights" and not str(
            normalized[0].get("selected_text", normalized[0].get("content", ""))
        ).strip():
            raise WebError(400, "invalid_highlight", "highlight text is required")
        return normalized[0]

    def _write_annotation_collection(
        self, paper_id: str, kind: str, records: Sequence[Mapping[str, Any]]
    ) -> None:
        store = self.dependencies.store
        save = getattr(store, "save_annotation", None) if store is not None else None
        list_method = getattr(store, "list_annotations", None) if store is not None else None
        delete = getattr(store, "delete_annotation", None) if store is not None else None
        if callable(save) and callable(list_method) and callable(delete):
            existing = self._store_annotation_collection(paper_id, kind) or []
            desired = self._normalize_annotation_records(list(records), kind)
            desired_ids = {self._annotation_id(value, kind) for value in desired}
            for current in existing:
                identifier = self._annotation_id(current, kind)
                if identifier and identifier not in desired_ids:
                    self._store_annotation_mutation("delete", paper_id, kind, identifier, None)
            for value in desired:
                self._store_annotation_mutation("create", paper_id, kind, None, value)
            return
        state = self._web_state()
        annotations = dict(state.get("annotations", {}))
        paper_annotations = dict(annotations.get(paper_id, {}))
        paper_annotations[kind] = self._normalize_annotation_records(list(records), kind)
        annotations[paper_id] = paper_annotations
        state["annotations"] = annotations
        self._save_web_state(state)

    def _service_annotation_mutation(
        self,
        operation: str,
        paper_id: str,
        kind: str,
        item_id: str | None,
        item: Mapping[str, Any] | None,
    ) -> Any | None:
        service = self._annotation_service_for(kind)
        if service is None:
            return self._store_annotation_mutation(operation, paper_id, kind, item_id, item)
        name_groups = {
            "notes": {
                "create": ("create_note", "add_note"),
                "update": ("update_note",),
                "delete": ("delete_note",),
            },
            "marks": {
                "create": ("create_mark", "add_mark"),
                "update": ("update_mark",),
                "delete": ("delete_mark",),
            },
            "insights": {
                "create": ("create_insight", "add_insight"),
                "update": ("update_insight",),
                "delete": ("delete_insight",),
            },
        }
        method = _method(service, (*name_groups[kind][operation], f"{operation}_annotation"))
        if method is None:
            return None
        try:
            if operation == "create":
                return _invoke(
                    method,
                    [
                        ((paper_id, dict(item or {})), {}),
                        ((dict(item or {}),), {"paper_id": paper_id}),
                        ((dict(item or {}),), {}),
                    ],
                )
            if operation == "update":
                return _invoke(
                    method,
                    [
                        ((paper_id, str(item_id), dict(item or {})), {}),
                        ((str(item_id), dict(item or {})), {"paper_id": paper_id}),
                        ((dict(item or {}),), {"paper_id": paper_id, "annotation_id": item_id}),
                    ],
                )
            if item_id is None:
                candidates = [
                    ((paper_id,), {}),
                    ((), {"paper_id": paper_id, "kind": kind}),
                    ((), {"paper_id": paper_id}),
                ]
            else:
                candidates = [
                    ((paper_id, str(item_id)), {}),
                    ((str(item_id),), {"paper_id": paper_id}),
                    ((), {"paper_id": paper_id, "annotation_id": item_id}),
                ]
            return _invoke(method, candidates)
        except Exception as exc:
            raise WebError(502, "annotation_write_failed", str(exc)[:500]) from exc

    def _store_annotation_mutation(
        self,
        operation: str,
        paper_id: str,
        kind: str,
        item_id: str | None,
        item: Mapping[str, Any] | None,
    ) -> Any | None:
        store = self.dependencies.store
        save = getattr(store, "save_annotation", None) if store is not None else None
        delete = getattr(store, "delete_annotation", None) if store is not None else None
        if operation in {"create", "update"} and not callable(save):
            return None
        if operation == "delete" and not callable(delete):
            return None
        storage_kind = {
            "notes": "note",
            "marks": "mark",
            "insights": "insight",
            "highlights": "highlight",
        }[kind]
        try:
            if operation in {"create", "update"}:
                value = dict(item or {})
                if kind == "notes" and "text" in value:
                    content = value.get("text", "")
                elif kind == "marks" and "label" in value and "content" not in value:
                    content = value.get("label", "")
                else:
                    content = value.get("content", value.get("text", value.get("answer", "")))
                if isinstance(content, (dict, list)):
                    content = json.dumps(content, ensure_ascii=False, sort_keys=True)
                return save(
                    paper_id,
                    storage_kind,
                    str(content or ""),
                    annotation_id=self._annotation_id(value, kind) or item_id,
                    selected_text=value.get("selected_text", value.get("selection", "")),
                    chunk_id=value.get("chunk_id"),
                    page_start=value.get("page_start"),
                    page_end=value.get("page_end"),
                    page=value.get("page"),
                    label=value.get("label", ""),
                    color=value.get("color", ""),
                    metadata=value.get("metadata", value),
                )
            if item_id is None:
                current = self._store_annotation_collection(paper_id, kind) or []
                for value in current:
                    identifier = self._annotation_id(value, kind)
                    if identifier:
                        delete(identifier)
                return {"paper_id": paper_id, "kind": kind, "deleted": True}
            return delete(str(item_id))
        except Exception as exc:
            raise WebError(502, "annotation_write_failed", str(exc)[:500]) from exc

    def _replace_annotations(self, paper_id: str, body: bytes) -> dict[str, Any]:
        self._paper_annotations(paper_id)
        payload = self._read_json_object(body)
        result: dict[str, Any] = {"paper_id": paper_id}
        for kind in ("notes", "marks", "insights", "highlights"):
            if kind in payload:
                values = payload[kind]
                if not isinstance(values, list):
                    raise WebError(400, "invalid_json", f"{kind} must be a JSON array")
                records = self._normalize_annotation_records(values, kind)
                self._write_annotation_collection(paper_id, kind, records)
                result[kind] = records
        return result

    def _annotation_collection_route(self, kind: str, query: Mapping[str, list[str]]) -> dict[str, Any]:
        paper_id = str(query.get("paper_id", [""])[0]).strip()
        if not paper_id:
            raise WebError(400, "invalid_parameter", "paper_id is required")
        return self._annotation_route("GET", paper_id, kind, None, b"")

    def _daily_route(
        self,
        method: str,
        parts: list[str],
        query: Mapping[str, list[str]],
        body: bytes,
    ) -> WebResponse:
        if not parts:
            if method == "GET":
                return self._json(200, self._success(self._list_daily_reports(query)))
            if method in {"POST", "PUT"}:
                return self._json(200, self._success(self._save_daily_report(None, body)))
            raise WebError(405, "method_not_allowed", "daily report collection does not support this method")
        date_text = self._date_query_value(parts[0])
        if len(parts) == 1:
            if method == "GET":
                return self._json(200, self._success(self._daily_report_detail(date_text, query)))
            if method in {"POST", "PUT"}:
                return self._json(200, self._success(self._save_daily_report(date_text, body)))
        if len(parts) == 2 and parts[1] in {"papers", "paper"} and method == "GET":
            return self._json(200, self._success(self._daily_papers_response(query, date_text=date_text)))
        if len(parts) == 2 and parts[1] == "report" and method == "GET":
            return self._json(200, self._success(self._daily_report_detail(date_text, query)))
        raise WebError(404, "not_found", "daily report route not found")

    def _daily_report_dir(self) -> Path:
        return self._web_repository.path.parent / "daily_reports"

    def _daily_report_path(self, date_text: str) -> Path:
        return self._daily_report_dir() / f"{date_text}.json"

    def _normalize_daily_report(self, date_text: str, raw: Any) -> dict[str, Any]:
        if isinstance(raw, Mapping):
            record = dict(_jsonable(raw))
        else:
            record = {"report": _jsonable(raw)}
        record["date"] = date_text
        record.setdefault("report_date", date_text)
        if "generated_at" not in record and record.get("created_at"):
            record["generated_at"] = record["created_at"]
        record.setdefault("version", 1)
        record.setdefault("schema", DAILY_REPORT_SCHEMA)
        if "report" not in record:
            record["report"] = record.get("data", {})
        metadata = record.get("metadata")
        if isinstance(metadata, Mapping):
            for field_name in ("title", "summary", "window_days", "status", "run_id"):
                if field_name not in record and field_name in metadata:
                    record[field_name] = metadata[field_name]
        if not isinstance(record.get("paper_ids", []), list):
            record["paper_ids"] = self._value_list(record.get("paper_ids"))
        record.setdefault("updated_at", _utc_now())
        return record

    def _read_daily_report_file(self, date_text: str) -> dict[str, Any] | None:
        path = self._daily_report_path(date_text)
        if not path.exists():
            return None
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise WebError(502, "daily_report_read_failed", str(exc)[:500]) from exc
        return self._normalize_daily_report(date_text, raw)

    def _daily_service(self) -> Any | None:
        configured = self._configured_service(("daily_service", "report_service"))
        if configured is not None:
            return configured
        store = self.dependencies.store
        if store is not None and any(
            callable(getattr(store, name, None))
            for name in ("get_daily_report", "list_daily_reports", "save_daily_report", "get_daily_papers")
        ):
            return store
        return None

    def _get_daily_report(self, date_text: str) -> dict[str, Any] | None:
        service = self._daily_service()
        if service is not None:
            method = _method(service, ("get_daily_report", "get_report", "read_report", "report", "get"))
            if method is not None:
                try:
                    raw = _invoke(
                        method,
                        [
                            ((date_text,), {}),
                            ((), {"date": date_text}),
                            ((), {"date_text": date_text}),
                        ],
                    )
                except Exception as exc:
                    raise WebError(502, "daily_report_read_failed", str(exc)[:500]) from exc
                if raw is not None:
                    return self._normalize_daily_report(date_text, raw)
        file_record = self._read_daily_report_file(date_text)
        if file_record is not None:
            return file_record
        state = self._web_state()
        stored = state.get("daily_reports", {})
        if isinstance(stored, Mapping) and date_text in stored:
            return self._normalize_daily_report(date_text, stored[date_text])
        return None

    def _list_daily_reports(self, query: Mapping[str, list[str]]) -> dict[str, Any]:
        start_text = self._date_query_value(
            query.get("from", query.get("start_date", query.get("date_from", [None])))[0]
        )
        end_text = self._date_query_value(
            query.get("to", query.get("end_date", query.get("date_to", [None])))[0]
        )
        page = _parse_int(query.get("page", [None])[0], 1, minimum=1)
        page_size = _parse_int(
            query.get("page_size", query.get("limit", [None]))[0],
            20,
            minimum=1,
            maximum=MAX_PAGE_SIZE,
        )
        records: list[dict[str, Any]] = []
        service_page: Mapping[str, Any] | None = None
        service = self._daily_service()
        if service is not None:
            method = _method(service, ("list_daily_reports", "list_reports", "reports", "list"))
            if method is not None:
                try:
                    raw = _invoke(
                        method,
                        [
                            ((), {
                                "page": page,
                                "page_size": page_size,
                                "start_date": start_text,
                                "end_date": end_text,
                                "status": query.get("status", [None])[0],
                            }),
                            ((), {"from_date": start_text, "to_date": end_text}),
                            ((), {"start_date": start_text, "end_date": end_text}),
                            ((), {}),
                        ],
                    )
                except Exception as exc:
                    raise WebError(502, "daily_report_read_failed", str(exc)[:500]) from exc
                if isinstance(raw, Mapping):
                    service_page = raw
                    raw = raw.get("reports", raw.get("items", []))
                for item in _jsonable(raw or []):
                    if not isinstance(item, Mapping):
                        continue
                    candidate_date = self._date_query_value(
                        str(item.get("date", item.get("report_date", "")))
                    )
                    if candidate_date:
                        records.append(self._normalize_daily_report(candidate_date, item))

        if not records and service_page is None:
            state = self._web_state()
            stored = state.get("daily_reports", {})
            if isinstance(stored, Mapping):
                for candidate_date, value in stored.items():
                    try:
                        normalized_date = self._date_query_value(str(candidate_date))
                    except WebError:
                        continue
                    if normalized_date:
                        records.append(self._normalize_daily_report(normalized_date, value))
            report_dir = self._daily_report_dir()
            if report_dir.exists():
                for path in report_dir.glob("*.json"):
                    try:
                        normalized_date = self._date_query_value(path.stem)
                    except WebError:
                        continue
                    if normalized_date and not any(item["date"] == normalized_date for item in records):
                        record = self._read_daily_report_file(normalized_date)
                        if record is not None:
                            records.append(record)

        records = [
            item
            for item in records
            if (start_text is None or item["date"] >= start_text)
            and (end_text is None or item["date"] <= end_text)
        ]
        unique = {item["date"]: item for item in records}
        ordered = [unique[key] for key in sorted(unique, reverse=True)]
        offset = (page - 1) * page_size
        page_items = ordered[offset : offset + page_size]
        summaries = [self._daily_report_summary(item) for item in page_items]
        total = len(ordered)
        service_page_number = service_page.get("page") if service_page else None
        service_page_size = service_page.get("page_size") if service_page else None
        service_already_paged = (
            service_page is not None
            and isinstance(service_page_number, (int, float))
            and isinstance(service_page_size, (int, float))
            and int(service_page_number) == page
            and int(service_page_size) == page_size
        )
        if service_already_paged:
            total = int(service_page.get("total", len(ordered)))
            summaries = [self._daily_report_summary(item) for item in records]
            return {
                "items": summaries,
                "reports": summaries,
                "page": page,
                "page_size": page_size,
                "total": total,
                "total_pages": int(service_page.get("total_pages", (total + page_size - 1) // page_size)),
                "has_more": bool(service_page.get("has_more", service_page.get("has_next", False))),
                "from": start_text,
                "to": end_text,
            }
        return {
            "items": summaries,
            "reports": summaries,
            "page": page,
            "page_size": page_size,
            "total": total,
            "total_pages": (total + page_size - 1) // page_size if total else 0,
            "has_more": offset + len(page_items) < total,
            "from": start_text,
            "to": end_text,
        }

    def _daily_report_summary(self, record: Mapping[str, Any]) -> dict[str, Any]:
        report = record.get("report", {})
        title = record.get("title")
        if not title and isinstance(report, Mapping):
            title = report.get("title", report.get("headline", ""))
        paper_ids = record.get("paper_ids", [])
        return {
            "date": record.get("date"),
            "version": record.get("version", 1),
            "schema": record.get("schema", DAILY_REPORT_SCHEMA),
            "title": title or "",
            "paper_count": len(paper_ids) if isinstance(paper_ids, list) else 0,
            "paper_ids": paper_ids if isinstance(paper_ids, list) else [],
            "status": record.get("status", "archived"),
            "updated_at": record.get("updated_at"),
        }

    def _daily_report_detail(self, date_text: str, query: Mapping[str, list[str]]) -> dict[str, Any]:
        record = self._get_daily_report(date_text)
        if record is None:
            raise WebError(404, "daily_report_not_found", f"daily report not found: {date_text}")
        result = dict(record)
        result["report"] = record.get("report", {})
        if query.get("include_papers", ["true"])[0].lower() not in {"0", "false", "no"}:
            result["papers"] = self._daily_papers_response(query, date_text=date_text)
        return result

    def _save_daily_report(self, date_text: str | None, body: bytes) -> dict[str, Any]:
        payload = self._read_json_object(body)
        resolved_date = self._date_query_value(str(payload.get("date", date_text or "")))
        if resolved_date is None:
            raise WebError(400, "invalid_parameter", "date is required")
        record = self._normalize_daily_report(resolved_date, payload)
        previous = self._get_daily_report(resolved_date)
        if previous is not None:
            history = list(previous.get("history", [])) if isinstance(previous.get("history"), list) else []
            snapshot = dict(previous)
            snapshot.pop("history", None)
            history.append(snapshot)
            record["history"] = history[-100:]
            record["revision"] = int(previous.get("revision", 1)) + 1
        else:
            record.setdefault("revision", 1)
        record["updated_at"] = _utc_now()
        service = self._daily_service()
        if service is not None:
            method = _method(service, ("save_daily_report", "save_report", "upsert_report", "write_report"))
            if method is not None:
                try:
                    if service is self.dependencies.store and method.__name__ == "save_daily_report":
                        result = method(
                            report_date=resolved_date,
                            report=record.get("report", record.get("data", {})),
                            paper_ids=record.get("paper_ids", []),
                            status=record.get("status", "completed"),
                            window_days=record.get("window_days", 3),
                            errors=record.get("errors", []),
                            metadata=record.get("metadata", record),
                            report_id=record.get("report_id"),
                            summary=record.get("summary"),
                            generated_at=record.get("generated_at"),
                            error=record.get("error"),
                            run_id=record.get("run_id"),
                        )
                    else:
                        result = _invoke(
                            method,
                            [
                                ((resolved_date, record), {}),
                                ((record,), {"date": resolved_date}),
                                ((record,), {}),
                            ],
                        )
                    if result is not None:
                        record = self._normalize_daily_report(resolved_date, result)
                except Exception as exc:
                    raise WebError(502, "daily_report_write_failed", str(exc)[:500]) from exc
        _atomic_json_write(self._daily_report_path(resolved_date), record)
        state = self._web_state()
        reports = dict(state.get("daily_reports", {}))
        reports[resolved_date] = record
        state["daily_reports"] = reports
        self._save_web_state(state)
        return record

    def _daily_papers_response(
        self,
        query: Mapping[str, list[str]],
        *,
        date_text: str | None = None,
    ) -> dict[str, Any]:
        resolved_date = date_text or self._date_query_value(query.get("date", [None])[0])
        if resolved_date is None:
            raise WebError(400, "invalid_parameter", "date is required")
        page = _parse_int(query.get("page", [None])[0], 1, minimum=1)
        page_size = _parse_int(
            query.get("page_size", query.get("limit", [None]))[0],
            20,
            minimum=1,
            maximum=MAX_PAGE_SIZE,
        )
        filters = self._paper_filters(query)
        items: list[dict[str, Any]] = []
        service_page: Mapping[str, Any] | None = None
        service_already_paged = False
        source = "metadata"
        service = self._daily_service()
        if service is not None:
            method = _method(
                service,
                (
                    "get_daily_papers",
                    "papers_for_date",
                    "get_papers_for_date",
                    "aggregate_papers",
                    "list_daily_papers",
                ),
            )
            if method is not None:
                try:
                    raw = _invoke(
                        method,
                        [
                            (
                                (),
                                {
                                    "report_date": resolved_date,
                                    "page": page,
                                    "page_size": page_size,
                                },
                            ),
                            ((resolved_date,), {"page": page, "page_size": page_size}),
                            ((resolved_date,), {}),
                            ((), {"date": resolved_date}),
                            ((), {"date_text": resolved_date}),
                        ],
                    )
                except Exception as exc:
                    raise WebError(502, "daily_papers_read_failed", str(exc)[:500]) from exc
                if isinstance(raw, Mapping):
                    service_page = raw
                    service_already_paged = (
                        isinstance(raw.get("page"), (int, float))
                        and isinstance(raw.get("page_size"), (int, float))
                        and int(raw.get("page")) == page
                        and int(raw.get("page_size")) == page_size
                    )
                    raw = raw.get("items", raw.get("papers", []))
                items = [self._paper_list_item(item) for item in (raw or [])]
                source = "daily_service"

        report = self._get_daily_report(resolved_date)
        report_ids = report.get("paper_ids", []) if report else []
        # SQLiteStore returns an empty, already-paged result when a date has no
        # archived report. In that case the paper date index is still a valid
        # fallback, so let the local metadata path rebuild the page.
        if not report_ids and service_already_paged and not items:
            service_already_paged = False
        # A paged service response cannot be filtered correctly after the fact.
        # Rebuild from the archived paper IDs when local filters are requested.
        if filters and service_already_paged:
            items = []
            service_already_paged = False
        if not items and not service_already_paged:
            all_papers = self._list_store_papers()
            if report_ids:
                by_id = {str(_paper_dict(item).get("paper_id", "")): item for item in all_papers}
                items = [
                    self._paper_list_item(by_id[paper_id])
                    for paper_id in report_ids
                    if paper_id in by_id
                ]
            else:
                items = [self._paper_list_item(item) for item in all_papers]
                items = [item for item in items if self._paper_matches_date(item, resolved_date)]
        items = self._decorate_items(items)
        if not report_ids:
            items = [item for item in items if self._paper_matches_date(item, resolved_date)]
        if filters:
            items = [item for item in items if self._paper_matches_filters(item, filters)]
        items = self._sort_paper_items(items, "published")
        offset = (page - 1) * page_size
        if service_already_paged and not filters:
            page_items = items
            total = int(service_page.get("total", len(items))) if service_page else len(items)
        else:
            page_items = items[offset : offset + page_size]
            total = len(items)
        if service_already_paged and service_page is not None and isinstance(service_page.get("total"), (int, float)):
            total = int(service_page["total"])
        return {
            "date": resolved_date,
            "items": page_items,
            "papers": page_items,
            "page": page,
            "page_size": page_size,
            "total": total,
            "total_pages": (total + page_size - 1) // page_size if total else 0,
            "has_more": bool(
                service_page.get("has_more", service_page.get("has_next", offset + len(page_items) < total))
                if service_page is not None and service_already_paged
                else offset + len(page_items) < total
            ),
            "source": source,
            "report": self._daily_report_summary(report) if report else None,
            "filters": filters,
        }

    def _page_name(self, value: str | None) -> str:
        page = str(value or "").strip()
        if not page or not SAFE_NAME_RE.fullmatch(page):
            raise WebError(400, "invalid_parameter", "page must be a safe non-empty name")
        return page

    @staticmethod
    def _query_object(query: Mapping[str, list[str]]) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for key, values in query.items():
            if key == "page":
                continue
            result[key] = values[0] if len(values) == 1 else list(values)
        return result

    @staticmethod
    def _query_key(value: Mapping[str, Any]) -> str:
        return hashlib.sha256(
            json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()[:24]

    def _page_dir(self) -> Path:
        return self._web_repository.path.parent / "pages"

    def _render_data_store(self) -> Any:
        configured = self._configured_service(("render_service", "page_data_service"))
        if configured is not None:
            return configured
        from backend.rendering import RenderDataStore

        store_path = getattr(self.dependencies.store, "db_path", None)
        if store_path is not None:
            path = Path(store_path).expanduser()
            if path.parent.name == "runtime":
                root = path.parent.parent / "output" / "render"
            else:
                root = path.parent / "render"
        else:
            root = ROOT / "data" / "output" / "render"
        return RenderDataStore(root)

    def _list_render_data(self) -> dict[str, Any]:
        service = self._render_data_store()
        method = _method(service, ("list_pages", "list_page_data", "pages", "list"))
        if method is None:
            return {"items": [], "pages": [], "total": 0}
        try:
            raw = _invoke(method, [((), {}), ((self._page_dir(),), {})])
        except Exception as exc:
            raise WebError(502, "page_data_read_failed", str(exc)[:500]) from exc
        values = [dict(_jsonable(item)) for item in (raw or []) if isinstance(_jsonable(item), Mapping)]
        return {"items": values, "pages": values, "total": len(values)}

    def _page_path(self, page_name: str, query_value: Mapping[str, Any] | None = None) -> Path:
        suffix = "" if not query_value else f".{self._query_key(query_value)}"
        return self._page_dir() / f"{page_name}{suffix}.json"

    def _normalize_page_record(
        self,
        page_name: str,
        query_value: Mapping[str, Any],
        raw: Any,
    ) -> dict[str, Any]:
        if isinstance(raw, Mapping) and "data" in raw:
            record = dict(_jsonable(raw))
        else:
            record = {"data": _jsonable(raw)}
        record["page"] = page_name
        record.setdefault("query", dict(query_value))
        record.setdefault("version", 1)
        record.setdefault("schema", PAGE_DATA_SCHEMA)
        record.setdefault("updated_at", _utc_now())
        return record

    def _get_page_data(self, page_value: str | None, query: Mapping[str, list[str]]) -> dict[str, Any]:
        page_name = self._page_name(page_value)
        query_value = self._query_object(query)
        service = self._render_data_store()
        if service is not None:
            method = _method(service, ("load", "get_page_data", "read_page_data", "render", "read", "get"))
            if method is not None:
                try:
                    raw = _invoke(
                        method,
                        [
                            ((page_name, query_value), {}),
                            ((page_name,), {"query": query_value}),
                            ((), {"page": page_name, "query": query_value}),
                            ((page_name,), {}),
                        ],
                    )
                except Exception as exc:
                    raise WebError(502, "page_data_read_failed", str(exc)[:500]) from exc
                if raw is not None:
                    return self._normalize_page_record(page_name, query_value, raw) | {
                        "source": "render_store"
                    }

        for path in (self._page_path(page_name, query_value), self._page_path(page_name)):
            if not path.exists():
                continue
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise WebError(502, "page_data_read_failed", str(exc)[:500]) from exc
            record = self._normalize_page_record(page_name, query_value, raw)
            return record | {"source": "file"}

        state = self._web_state()
        render_data = state.get("render_data", {})
        if isinstance(render_data, Mapping) and page_name in render_data:
            return self._normalize_page_record(page_name, query_value, render_data[page_name]) | {
                "source": "web_state"
            }
        raise WebError(404, "page_data_not_found", f"render data not found for page: {page_name}")

    def _save_page_data(
        self,
        page_value: str | None,
        body: bytes,
        query: Mapping[str, list[str]],
    ) -> dict[str, Any]:
        payload = self._read_json_object(body)
        page_name = self._page_name(page_value or payload.get("page"))
        query_value = payload.get("query", self._query_object(query))
        if not isinstance(query_value, Mapping):
            raise WebError(400, "invalid_json", "query must be a JSON object")
        if "data" not in payload:
            raise WebError(400, "invalid_json", "data is required")
        record = self._normalize_page_record(page_name, dict(query_value), payload)
        record["updated_at"] = _utc_now()
        service = self._render_data_store()
        if service is not None:
            method = _method(service, ("save", "save_page_data", "write_page_data", "write", "put"))
            if method is not None:
                try:
                    result = _invoke(
                        method,
                        [
                            ((page_name, record), {}),
                            ((page_name,), {"data": record.get("data"), "source": record.get("source", "codex"), "version": record.get("version", 1), "metadata": record.get("metadata", {})}),
                            ((record,), {"page": page_name}),
                            ((record,), {}),
                        ],
                    )
                    if result is not None:
                        record = self._normalize_page_record(page_name, dict(query_value), result)
                except Exception as exc:
                    raise WebError(502, "page_data_write_failed", str(exc)[:500]) from exc
        _atomic_json_write(self._page_path(page_name, query_value), record)
        _atomic_json_write(self._page_path(page_name), record)
        state = self._web_state()
        render_data = dict(state.get("render_data", {}))
        render_data[page_name] = record
        state["render_data"] = render_data
        self._save_web_state(state)
        return record | {"source": "render_store"}

    def _preference_items_from_service(self, query: Mapping[str, list[str]]) -> list[dict[str, Any]] | None:
        service = self._configured_service(("preference_service",))
        if service is None and callable(getattr(self.dependencies.store, "list_preferences", None)):
            service = self.dependencies.store
        if service is None:
            return None
        method = _method(service, ("list_preferences", "get_preferences", "preferences", "list"))
        if method is None:
            return None
        scope = query.get("scope", [None])[0]
        category = query.get("category", [None])[0]
        status = query.get("status", [None])[0]
        try:
            raw = _invoke(
                method,
                [
                    ((), {"profile_id": self.dependencies.profile_id, "scope": scope, "category": category, "status": status or "active"}),
                    ((self.dependencies.profile_id,), {"scope": scope, "category": category, "status": status or "active"}),
                    ((), {"profile_id": self.dependencies.profile_id, "scope": scope, "category": category}),
                    ((self.dependencies.profile_id,), {"scope": scope, "category": category}),
                    ((), {}),
                ],
            )
        except Exception as exc:
            raise WebError(502, "preference_read_failed", str(exc)[:500]) from exc
        if isinstance(raw, Mapping):
            raw = raw.get("items", raw.get("preferences", []))
        items = [dict(item) for item in _jsonable(raw or []) if isinstance(item, Mapping)]
        if status and status != "all":
            items = [item for item in items if str(item.get("status", "active")) == status]
        return items

    def _get_preferences(self, query: Mapping[str, list[str]]) -> dict[str, Any]:
        items = self._preference_items_from_service(query)
        source = "preference_service" if items is not None else "web_state"
        if items is None:
            state = self._web_state()
            items = [dict(item) for item in state.get("preferences", []) if isinstance(item, Mapping)]
        scope = query.get("scope", [None])[0]
        category = query.get("category", [None])[0]
        if scope:
            items = [item for item in items if str(item.get("scope", "")) == scope]
        if category:
            items = [item for item in items if str(item.get("category", "")) == category]
        status = query.get("status", [None])[0]
        if status and status != "all":
            items = [item for item in items if str(item.get("status", "active")) == status]
        return {
            "profile_id": self.dependencies.profile_id,
            "scope": scope,
            "category": category,
            "items": items,
            "preferences": items,
            "version": WEB_STATE_VERSION,
            "source": source,
        }

    def _write_preference(self, body: bytes) -> dict[str, Any]:
        payload = self._read_json_object(body)
        if isinstance(payload.get("preferences"), list):
            return {
                "profile_id": self.dependencies.profile_id,
                "items": [self._write_preference_item(item) for item in payload["preferences"]],
            }
        return self._write_preference_item(payload)

    def _write_preference_item(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        scope = str(payload.get("scope", "")).strip()
        category = str(payload.get("category", "")).strip()
        if not scope or not category:
            raise WebError(400, "invalid_preference", "scope and category are required")
        item = dict(_jsonable(payload))
        item["profile_id"] = str(payload.get("profile_id", self.dependencies.profile_id))
        item["scope"] = scope
        item["category"] = category
        item["key"] = str(payload.get("key", payload.get("preference_key", "default"))).strip() or "default"
        item.setdefault("preference_id", uuid.uuid4().hex)
        item["updated_at"] = _utc_now()
        service = self._configured_service(("preference_service",))
        if service is None and callable(getattr(self.dependencies.store, "save_preference", None)):
            service = self.dependencies.store
        if service is not None:
            method = _method(service, ("set_preference", "save_preference", "upsert_preference", "create_preference"))
            if method is not None:
                try:
                    result = _invoke(
                        method,
                        [
                            ((item,), {}),
                            ((scope, category, item.get("value")), {"profile_id": item["profile_id"], "key": item.get("key", "default")}),
                            ((item,), {"profile_id": item["profile_id"]}),
                        ],
                    )
                    if result is not None:
                        return dict(_jsonable(result))
                except Exception as exc:
                    raise WebError(502, "preference_write_failed", str(exc)[:500]) from exc
        state = self._web_state()
        preferences = [dict(value) for value in state.get("preferences", []) if isinstance(value, Mapping)]
        positions = {
            str(value.get("preference_id")): index
            for index, value in enumerate(preferences)
            if value.get("preference_id") is not None
        }
        position = positions.get(str(item["preference_id"]))
        if position is None:
            for index, value in enumerate(preferences):
                if (
                    str(value.get("profile_id", self.dependencies.profile_id)) == item["profile_id"]
                    and str(value.get("scope")) == scope
                    and str(value.get("category")) == category
                ):
                    position = index
                    break
        if position is None:
            preferences.append(item)
        else:
            merged = dict(preferences[position])
            merged.update(item)
            preferences[position] = merged
            item = merged
        state["preferences"] = preferences
        self._save_web_state(state)
        return item

    def _delete_preference(self, query: Mapping[str, list[str]], body: bytes) -> dict[str, Any]:
        payload = self._read_json_object(body) if body else {}
        preference_id = str(payload.get("preference_id", query.get("preference_id", [""])[0])).strip()
        scope = str(payload.get("scope", query.get("scope", [""])[0])).strip()
        category = str(payload.get("category", query.get("category", [""])[0])).strip()
        service = self._configured_service(("preference_service",))
        if service is None and callable(getattr(self.dependencies.store, "delete_preference", None)):
            service = self.dependencies.store
        if service is not None:
            method = _method(service, ("delete_preference", "remove_preference"))
            if method is not None:
                try:
                    result = _invoke(
                        method,
                        [
                            ((preference_id,), {"profile_id": self.dependencies.profile_id, "scope": scope, "category": category}),
                            ((), {"preference_id": preference_id, "profile_id": self.dependencies.profile_id, "scope": scope, "category": category}),
                        ],
                    )
                    value = _jsonable(result)
                    if isinstance(value, Mapping) and "removed" in value:
                        return dict(value)
                    return {"profile_id": self.dependencies.profile_id, "deleted": value}
                except Exception as exc:
                    raise WebError(502, "preference_write_failed", str(exc)[:500]) from exc
        state = self._web_state()
        preferences = [dict(value) for value in state.get("preferences", []) if isinstance(value, Mapping)]
        kept: list[dict[str, Any]] = []
        removed: list[str] = []
        for item in preferences:
            matches = (
                (preference_id and str(item.get("preference_id")) == preference_id)
                or (not preference_id and scope and category and str(item.get("scope")) == scope and str(item.get("category")) == category)
            )
            if matches:
                removed.append(str(item.get("preference_id", "")))
            else:
                kept.append(item)
        state["preferences"] = kept
        self._save_web_state(state)
        return {"profile_id": self.dependencies.profile_id, "removed": removed}

    def _scheduler_status(self) -> dict[str, Any]:
        service = self._configured_service(("scheduler", "schedule_service"))
        if service is not None:
            method = _method(service, ("status", "get_status", "inspect"))
            if method is not None:
                try:
                    result = _jsonable(_invoke(method, [((), {}), ((self.dependencies.profile_id,), {})]))
                except Exception as exc:
                    raise WebError(502, "scheduler_status_failed", str(exc)[:500]) from exc
                if isinstance(result, Mapping):
                    status = dict(result)
                    status.setdefault(
                        "trigger_available",
                        _method(service, ("trigger", "run", "manual_trigger", "run_once")) is not None,
                    )
                    return status | {"source": "scheduler_service"}
        state = self._web_state()
        stored = state.get("scheduler", {})
        result = {
            "enabled": False,
            "configured": False,
            "daily_at": "05:00",
            "timezone": "local",
            "lookback_days": [3, 10],
            "trigger_available": False,
            "source": "web_state",
        }
        if isinstance(stored, Mapping):
            result.update(dict(stored))
        return result

    def _trigger_scheduler(self, body: bytes) -> dict[str, Any]:
        payload = self._read_json_object(body)
        service = self._configured_service(("scheduler", "schedule_service"))
        if service is None:
            raise WebError(
                503,
                "scheduler_unavailable",
                "no scheduler service is configured for manual triggering",
                {"daily_at": "05:00", "lookback_days": [3, 10]},
            )
        method = _method(service, ("trigger", "run", "manual_trigger", "run_once"))
        if method is None:
            raise WebError(503, "scheduler_unavailable", "scheduler has no trigger method")
        try:
            result = _invoke(
                method,
                [
                    ((payload,), {}),
                    ((), payload),
                    ((), {}),
                ],
            )
        except Exception as exc:
            if getattr(exc, "status_code", None) == 409:
                raise WebError(
                    409,
                    "scheduler_busy",
                    str(exc),
                    getattr(exc, "details", None),
                ) from exc
            raise WebError(502, "scheduler_trigger_failed", str(exc)[:500]) from exc
        state = self._web_state()
        scheduler_state = dict(state.get("scheduler", {}))
        scheduler_state.update({"last_trigger_requested_at": _utc_now(), "last_trigger": _jsonable(result)})
        state["scheduler"] = scheduler_state
        self._save_web_state(state)
        return {"accepted": True, "result": _jsonable(result), "requested_at": scheduler_state["last_trigger_requested_at"]}

    def _sort_paper_items(
        self, items: Sequence[Mapping[str, Any]], sort: str
    ) -> list[dict[str, Any]]:
        values = [dict(item) for item in items]
        if sort == "title":
            return sorted(
                values,
                key=lambda item: (
                    str(item.get("title", "")).casefold(),
                    str(item.get("paper_id", "")),
                ),
            )
        if sort == "domain":
            return sorted(
                values,
                key=lambda item: (
                    str(item.get("domain", "uncategorized")).casefold(),
                    str(item.get("title", "")).casefold(),
                    str(item.get("paper_id", "")),
                ),
            )
        published_only = sort == "published"
        dated = [
            (item, self._item_timestamp(item, published_only=published_only))
            for item in values
        ]
        return [
            item
            for item, _timestamp in sorted(
                dated,
                key=lambda entry: (
                    entry[1] is None,
                    -(entry[1].timestamp() if entry[1] is not None else 0.0),
                    str(entry[0].get("paper_id", "")),
                ),
            )
        ]

    def _group_paper_items(
        self, items: Sequence[Mapping[str, Any]], group_by: str | None
    ) -> list[dict[str, Any]]:
        if group_by is None:
            return []
        groups: dict[str, list[dict[str, Any]]] = {}
        for raw_item in items:
            item = dict(raw_item)
            if group_by == "domain":
                values = [str(item.get("domain", "")).strip()]
            else:
                raw_tags = item.get("tags", [])
                if isinstance(raw_tags, str):
                    values = [raw_tags]
                else:
                    values = [str(tag).strip() for tag in (raw_tags or [])]
            values = [value for value in values if value]
            if not values:
                values = ["uncategorized"]
            for value in dict.fromkeys(values):
                groups.setdefault(value, []).append(item)
        return [
            {
                "key": key,
                "label": "Uncategorized" if key == "uncategorized" else key,
                "count": len(group_items),
                "items": group_items,
            }
            for key, group_items in sorted(groups.items(), key=lambda entry: entry[0].casefold())
        ]

    @staticmethod
    def _paper_domain(item: Mapping[str, Any]) -> str:
        tags = item.get("tags", [])
        if isinstance(tags, str):
            tags = [tags]
        for tag in tags or []:
            value = str(tag).strip()
            if value:
                return value
        for key in ("venue", "source"):
            value = str(item.get(key, "")).strip()
            if value:
                return value
        return "uncategorized"

    @classmethod
    def _item_timestamp(
        cls,
        item: Mapping[str, Any],
        *,
        published_only: bool = False,
        window: bool = False,
    ) -> datetime | None:
        if published_only:
            fields = ("published_at",)
        elif window:
            fields = ("published_at", "source_updated_at", "ingested_at", "updated_at")
        else:
            fields = (
                "published_at",
                "source_updated_at",
                "updated_at",
                "ingested_at",
            )
        if window or published_only:
            for field_name in fields:
                parsed = cls._parse_timestamp(item.get(field_name))
                if parsed is not None:
                    return parsed
            return None
        timestamps = [
            parsed
            for field_name in fields
            if (parsed := cls._parse_timestamp(item.get(field_name))) is not None
        ]
        return max(timestamps) if timestamps else None

    @staticmethod
    def _parse_timestamp(value: Any) -> datetime | None:
        if isinstance(value, datetime):
            parsed = value
        elif value:
            text = str(value).strip()
            if text.endswith("Z"):
                text = text[:-1] + "+00:00"
            try:
                parsed = datetime.fromisoformat(text)
            except ValueError:
                return None
        else:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)

    def _service_search(
        self,
        service: Any,
        text: str,
        mode: str,
        page: int,
        page_size: int,
        offset: int,
        *,
        view: str = "all",
        sort: str = "recent",
        sort_requested: bool = False,
        group_by: str | None = None,
        days: int | None = None,
        date_text: str | None = None,
        filters: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        search = _method(service, ("search",))
        if search is None:
            raise WebError(500, "service_contract_error", "LibrarySearchService has no search method")
        post_filter = (
            view != "all"
            or days is not None
            or date_text is not None
            or bool(filters)
            or sort_requested
            or group_by is not None
        )
        search_limit = min(1000, max(offset + page_size, 1000 if post_filter else offset + page_size))
        request = SearchQuery(text=text, mode=mode, limit=search_limit)
        try:
            result = _invoke(search, [((request,), {})])
        except Exception as exc:
            raise WebError(502, "search_failed", str(exc)[:500]) from exc
        hits, reported_total = _extract_hits(result)
        raw_items = [self._search_item(hit) for hit in hits]
        items = self._collapse_search_items(raw_items)
        items = self._decorate_items(items)
        if post_filter:
            items = self._filter_paper_items(
                items, view=view, days=days, date_text=date_text, filters=filters
            )
            if sort_requested or view == "daily":
                items = self._sort_paper_items(items, sort)
            return self._paper_list_response(
                items,
                page=page,
                page_size=page_size,
                offset=offset,
                query=text,
                mode=mode,
                retrieval="service",
                view=view,
                sort=sort,
                group_by=group_by,
                days=days,
                date_text=date_text,
                filters=filters,
                total=(
                    int(reported_total)
                    if reported_total is not None
                    and view == "all"
                    and days is None
                    and date_text is None
                    and not filters
                    else None
                ),
            )

        # A plain text search keeps the search service's relevance ordering and
        # its original offset/limit contract.
        total = int(reported_total) if reported_total is not None else len(items)
        page_items = items[offset : offset + page_size]
        has_more = offset + len(page_items) < total
        if reported_total is None and len(raw_items) == offset + page_size:
            has_more = True
        return self._paper_list_response(
            page_items,
            page=page,
            page_size=page_size,
            offset=0,
            query=text,
            mode=mode,
            retrieval="service",
            view=view,
            sort=sort,
            group_by=group_by,
            days=days,
            date_text=date_text,
            filters=filters,
            total=total,
            has_more=has_more,
            already_paged=True,
        )

    @staticmethod
    def _collapse_search_items(items: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
        """Present one paper per result while retaining a few chunk citations."""
        collapsed: dict[str, dict[str, Any]] = {}
        for raw in items:
            item = dict(raw)
            paper_id = str(item.get("paper_id", "")).strip()
            if not paper_id:
                continue
            current = collapsed.get(paper_id)
            if current is None:
                current = dict(item)
                current["match_count"] = 1
                current["matched_chunks"] = [
                    {
                        key: item.get(key)
                        for key in ("chunk_id", "page_start", "page_end", "snippet")
                        if item.get(key) is not None
                    }
                ]
                collapsed[paper_id] = current
                continue

            current["match_count"] = int(current.get("match_count", 1)) + 1
            chunks = current.setdefault("matched_chunks", [])
            citation = {
                key: item.get(key)
                for key in ("chunk_id", "page_start", "page_end", "snippet")
                if item.get(key) is not None
            }
            if citation and citation not in chunks and len(chunks) < 5:
                chunks.append(citation)
            signals = list(current.get("signals") or [])
            for signal in item.get("signals") or []:
                if signal not in signals:
                    signals.append(signal)
            current["signals"] = signals
            current_score = current.get("score")
            item_score = item.get("score")
            try:
                is_better = float(item_score) > float(current_score)
            except (TypeError, ValueError):
                is_better = False
            if is_better:
                replacement = dict(item)
                replacement["match_count"] = current["match_count"]
                replacement["matched_chunks"] = chunks
                replacement["signals"] = signals
                collapsed[paper_id] = replacement
        return list(collapsed.values())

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
        flags = dict(self._feedback_flags().get(paper_id, self._empty_feedback_flags()))
        flags.update(
            {
                "unread": not bool(flags.get("opened") or flags.get("viewed")),
                "downloaded": bool(status.get("downloaded")),
                "processed": bool(status.get("parsed")),
            }
        )
        flags["marked"] = bool(flags.get("starred") or flags.get("saved"))
        paper_data["flags"] = flags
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
            "flags": flags,
            "events": events,
            "annotations": self._paper_annotations(paper_id),
            "insights": self._paper_insights(paper_id),
            "links": {
                "pdf": paper_data.get("pdf_url"),
                "abstract": paper_data.get("abstract_url"),
                "external": paper_data.get("external_id"),
                "doi": paper_data.get("doi"),
            },
        }

    def _paper_pdf(self, paper_id: str) -> WebResponse:
        """Serve only the processed PDF selected by DocumentService."""
        paper = self._get_store_paper(paper_id)
        if paper is None:
            raise WebError(404, "paper_not_found", f"paper not found: {paper_id}")
        service, service_error = self.dependencies.resolve_service("document")
        if service is None:
            raise WebError(
                503,
                "service_unavailable",
                "local PDF serving requires DocumentService",
                {"service": "DocumentService", "error": service_error},
            )
        artifact_root = getattr(service, "artifact_root", None)
        status_method = _method(service, ("status", "get_status", "inspect"))
        if artifact_root is None or status_method is None:
            raise WebError(
                500,
                "service_contract_error",
                "DocumentService must expose artifact_root and status",
            )
        try:
            status = _jsonable(
                _invoke(
                    status_method,
                    [((paper,), {}), ((paper_id,), {})],
                )
            )
        except Exception as exc:
            raise WebError(502, "pdf_status_failed", str(exc)[:500]) from exc
        if not isinstance(status, Mapping):
            raise WebError(502, "invalid_processing_status", "DocumentService status must be an object")
        raw_path = status.get("pdf_path")
        if not raw_path:
            raise WebError(
                404,
                "pdf_not_found",
                f"local PDF is not available for paper: {paper_id}",
            )

        try:
            root = Path(artifact_root).expanduser().resolve()
            candidate = Path(str(raw_path)).expanduser()
            if not candidate.is_absolute():
                candidate = root / candidate
            resolved = candidate.resolve()
            resolved.relative_to(root)
        except (OSError, RuntimeError) as exc:
            raise WebError(403, "pdf_forbidden", "local PDF path cannot be resolved safely") from exc
        except ValueError as exc:
            raise WebError(
                403,
                "pdf_forbidden",
                "local PDF path is outside DocumentService.artifact_root",
            ) from exc
        if resolved.suffix.lower() != ".pdf":
            raise WebError(403, "pdf_forbidden", "only .pdf artifacts may be served")
        if not resolved.is_file():
            raise WebError(
                404,
                "pdf_not_found",
                f"local PDF is not available for paper: {paper_id}",
            )
        try:
            content = resolved.read_bytes()
        except OSError as exc:
            raise WebError(500, "pdf_read_failed", str(exc)[:500]) from exc

        filename = re.sub(r"[^A-Za-z0-9._-]+", "_", str(paper_id)).strip("._") or "paper"
        if not filename.lower().endswith(".pdf"):
            filename += ".pdf"
        return WebResponse(
            200,
            content,
            "application/pdf",
            {
                "Content-Disposition": f'inline; filename="{filename}"',
                "Cache-Control": "no-cache",
                "Accept-Ranges": "bytes",
            },
        )

    def _paper_resource(self, paper_id: str, resource_id: str) -> WebResponse:
        """Serve one parser-produced image asset under the artifact root."""
        paper = self._get_store_paper(paper_id)
        if paper is None:
            raise WebError(404, "paper_not_found", f"paper not found: {paper_id}")
        service, _service_error = self.dependencies.resolve_service("document")
        artifact_root = getattr(service, "artifact_root", None)
        if artifact_root is None:
            raise WebError(503, "service_unavailable", "document resources require DocumentService")
        resources = self._list_document_resources(paper_id, paper)
        item = next(
            (value for value in resources if str(value.get("resource_id", "")) == resource_id),
            None,
        )
        if item is None or item.get("status") != "available" or not item.get("local_path"):
            raise WebError(404, "resource_not_found", f"resource not found: {resource_id}")
        try:
            root = Path(artifact_root).expanduser().resolve()
            candidate = Path(str(item["local_path"])).expanduser()
            if not candidate.is_absolute():
                candidate = root / candidate
            resolved = candidate.resolve()
            resolved.relative_to(root)
        except (OSError, RuntimeError, ValueError) as exc:
            raise WebError(403, "resource_forbidden", "resource path cannot be resolved safely") from exc
        if not resolved.is_file():
            raise WebError(404, "resource_not_found", "resource is no longer available")
        try:
            content = resolved.read_bytes()
        except OSError as exc:
            raise WebError(500, "resource_read_failed", str(exc)[:500]) from exc
        content_type = mimetypes.guess_type(resolved.name)[0] or "application/octet-stream"
        return WebResponse(
            200,
            content,
            content_type,
            {"Cache-Control": "no-cache", "Content-Disposition": "inline"},
        )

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
            if engine is not None and event_type not in {"starred", *FEEDBACK_CANCEL_TARGETS}:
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

    def _paper_workspace_state(self, paper_id: str) -> dict[str, Any] | None:
        store = self.dependencies.store
        getter = _method(store, ("get_paper_workspace_state", "get_workspace_state"))
        if getter is None:
            return None
        try:
            result = _invoke(getter, [((paper_id,), {}), ((), {"paper_id": paper_id})])
        except Exception as exc:
            raise WebError(502, "workspace_state_read_failed", str(exc)[:500]) from exc
        value = _jsonable(result)
        return dict(value) if isinstance(value, Mapping) else None

    def _paper_workspace_route(self, method: str, paper_id: str, body: bytes) -> dict[str, Any]:
        if self._get_store_paper(paper_id) is None:
            raise WebError(404, "paper_not_found", f"paper not found: {paper_id}")
        store = self.dependencies.store
        if store is None:
            raise WebError(503, "storage_unavailable", "paper workspace storage is not configured")
        getter = _method(store, ("get_paper_workspace_state", "get_workspace_state"))
        saver = _method(store, ("save_paper_workspace_state", "save_workspace_state"))
        if method == "GET":
            if getter is None:
                raise WebError(500, "storage_contract_error", "store has no workspace state read method")
            result = _invoke(getter, [((paper_id,), {}), ((), {"paper_id": paper_id})])
            state = _jsonable(result)
            return {
                "schema": "research-library.paper-workspace-state.v1",
                "version": 1,
                "paper_id": paper_id,
                "exists": isinstance(state, Mapping),
                "state": state.get("state", {}) if isinstance(state, Mapping) else None,
                "state_version": state.get("version") if isinstance(state, Mapping) else None,
                "updated_at": state.get("updated_at") if isinstance(state, Mapping) else None,
            }
        if method in {"POST", "PUT"}:
            if saver is None:
                raise WebError(500, "storage_contract_error", "store has no workspace state write method")
            payload = self._read_json_object(body)
            incoming = payload.get("state", payload.get("workspace", payload))
            if not isinstance(incoming, Mapping):
                raise WebError(400, "invalid_workspace_state", "state must be an object")
            state_version = payload.get("state_version", payload.get("version"))
            candidates = [
                ((paper_id, incoming), {"version": state_version} if state_version is not None else {}),
                ((paper_id,), {"state": incoming, "version": state_version} if state_version is not None else {"state": incoming}),
                (({"paper_id": paper_id, "state": incoming, "version": state_version},), {}),
            ]
            try:
                result = _invoke(saver, candidates)
            except ValueError as exc:
                raise WebError(400, "invalid_workspace_state", str(exc)) from exc
            normalized = _jsonable(result)
            if not isinstance(normalized, Mapping):
                raise WebError(502, "invalid_workspace_response", "workspace state write must return an object")
            return {
                "schema": "research-library.paper-workspace-state.v1",
                "version": 1,
                "paper_id": paper_id,
                "exists": True,
                "state": normalized.get("state", dict(incoming)),
                "state_version": normalized.get("version"),
                "updated_at": normalized.get("updated_at"),
            }
        raise WebError(405, "method_not_allowed", f"{method} is not supported for workspace state")

    def _paper_document(self, paper_id: str) -> dict[str, Any]:
        """Return the renderer-facing, source-positioned paper workspace."""
        paper = self._get_store_paper(paper_id)
        if paper is None:
            raise WebError(404, "paper_not_found", f"paper not found: {paper_id}")
        service, _service_error = self.dependencies.resolve_service("document")
        status = self._processing_status(paper)
        markdown = ""
        markdown_status = "missing"
        markdown_complete = False
        markdown_path = status.get("markdown_path") if isinstance(status, Mapping) else None
        if markdown_path:
            try:
                markdown_file = Path(markdown_path).resolve()
                root = Path(getattr(service, "artifact_root", markdown_file.parent)).resolve()
                markdown_file.relative_to(root)
                markdown = markdown_file.read_text(encoding="utf-8")
                markdown_status = "stored"
                markdown_complete = True
            except (OSError, UnicodeDecodeError, ValueError):
                markdown = ""
        sections = self._list_document_sections(paper_id, paper)
        chunks = self._list_document_chunks(paper_id, paper)
        if not markdown and sections:
            markdown = "\n\n".join(
                str(item.get("content", "")).strip()
                for item in sections
                if str(item.get("content", "")).strip()
            )
            if markdown:
                markdown_status = "section_fallback"
        if not markdown and chunks:
            markdown = "\n\n".join(item["content"] for item in chunks)
            if markdown:
                markdown_status = "chunk_fallback"
        resources = self._list_document_resources(paper_id, paper)
        resource_payload = self._resource_payload(resources)
        for resource in resources:
            resource_id = str(resource.get("resource_id", "")).strip()
            reference = str(resource.get("reference", "")).strip()
            if (
                resource_id
                and reference
                and resource.get("status") == "available"
                and resource.get("local_path")
            ):
                replacement = f"/api/papers/{quote(paper_id, safe='')}/resources/{quote(resource_id, safe='')}"
                markdown = markdown.replace(reference, replacement)
        paper_data = _paper_dict(paper)
        flags = dict(self._feedback_flags().get(paper_id, self._empty_feedback_flags()))
        flags.update(
            {
                "unread": not bool(flags.get("opened") or flags.get("viewed")),
                "downloaded": bool(status.get("downloaded")),
                "processed": bool(status.get("parsed")),
            }
        )
        flags["marked"] = bool(flags.get("starred") or flags.get("saved"))
        return {
            "schema": "research-library.paper-reading-workspace.v1",
            "version": 1,
            "paper_id": paper_id,
            "paper": paper_data,
            "status": status,
            "processing": status,
            "flags": flags,
            "annotations": self._paper_annotations(paper_id),
            "insights": self._paper_insights(paper_id),
            "markdown": markdown,
            "markdown_status": markdown_status,
            "markdown_complete": markdown_complete,
            "sections": sections,
            "chunks": chunks,
            "resources": resource_payload,
            "workspace": self._paper_workspace_state(paper_id),
        }

    def _list_document_sections(self, paper_id: str, paper: Any) -> list[dict[str, Any]]:
        providers = [
            self.dependencies.resolve_service("document")[0],
            self.dependencies.store,
        ]
        for provider in providers:
            method = _method(
                provider,
                ("list_document_sections", "get_document_sections", "list_sections", "get_sections"),
            )
            if method is None:
                continue
            try:
                result = _invoke(
                    method,
                    [
                        ((paper_id,), {}),
                        ((paper,), {}),
                        ((), {"paper_id": paper_id}),
                        ((), {}),
                    ],
                )
            except Exception:
                continue
            if isinstance(result, Mapping):
                result = result.get("sections", result.get("items", []))
            normalized: list[dict[str, Any]] = []
            for raw in _jsonable(result or []):
                if not isinstance(raw, Mapping):
                    continue
                if str(raw.get("paper_id", paper_id)) != paper_id:
                    continue
                section_id = str(raw.get("section_id", "")).strip()
                if not section_id:
                    continue
                normalized.append(
                    {
                        "section_id": section_id,
                        "paper_id": paper_id,
                        "title": str(raw.get("title", "")),
                        "level": raw.get("level", 1),
                        "content": str(raw.get("content", "")),
                        "page_start": raw.get("page_start"),
                        "page_end": raw.get("page_end"),
                        "ordinal": raw.get("ordinal", 0),
                    }
                )
            if normalized:
                return sorted(normalized, key=lambda item: (item.get("ordinal", 0), item["section_id"]))
        return []

    def _list_document_resources(self, paper_id: str, paper: Any) -> list[dict[str, Any]]:
        providers = [
            self.dependencies.resolve_service("document")[0],
            self.dependencies.store,
        ]
        for provider in providers:
            method = _method(
                provider,
                ("list_document_resources", "get_document_resources", "list_resources", "get_resources"),
            )
            if method is None:
                continue
            try:
                result = _invoke(
                    method,
                    [
                        ((paper_id,), {}),
                        ((paper,), {}),
                        ((), {"paper_id": paper_id}),
                        ((), {}),
                    ],
                )
            except Exception:
                continue
            if isinstance(result, Mapping):
                result = result.get("resources", result.get("items", []))
            normalized: list[dict[str, Any]] = []
            for raw in _jsonable(result or []):
                if not isinstance(raw, Mapping):
                    continue
                if str(raw.get("paper_id", paper_id)) != paper_id:
                    continue
                resource_type = str(raw.get("resource_type", raw.get("type", ""))).lower()
                reference = str(raw.get("reference", raw.get("src", ""))).strip()
                if resource_type not in {"image", "table"} or not reference:
                    continue
                normalized.append(
                    {
                        "resource_id": str(raw.get("resource_id", "")),
                        "paper_id": paper_id,
                        "resource_type": resource_type,
                        "reference": reference,
                        "alt_text": str(raw.get("alt_text", raw.get("alt", "")) or ""),
                        "local_path": raw.get("local_path"),
                        "section_id": raw.get("section_id"),
                        "page_start": raw.get("page_start"),
                        "page_end": raw.get("page_end"),
                        "ordinal": raw.get("ordinal", 0),
                        "status": str(raw.get("status", "missing") or "missing"),
                        "metadata": raw.get("metadata", {}),
                    }
                )
            if normalized:
                return sorted(normalized, key=lambda item: (item.get("ordinal", 0), item["resource_id"]))
        return []

    @staticmethod
    def _resource_payload(resources: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
        images = [dict(item) for item in resources if item.get("resource_type") == "image"]
        tables = [dict(item) for item in resources if item.get("resource_type") == "table"]
        available_count = sum(1 for item in resources if item.get("status") == "available")
        if not resources:
            status = "missing"
            reason = "parser_did_not_produce_renderable_image_or_table_references"
        elif available_count == len(resources):
            status = "available"
            reason = None
        else:
            status = "partial"
            reason = "some_references_are_missing_or_external"
        return {
            "status": status,
            "available": bool(available_count),
            "reason": reason,
            "images": images,
            "tables": tables,
            "items": [dict(item) for item in resources],
        }

    def _paper_context(
        self,
        paper_id: str,
        query: Mapping[str, list[str]],
        body: bytes = b"",
    ) -> dict[str, Any]:
        paper = self._get_store_paper(paper_id)
        if paper is None:
            raise WebError(404, "paper_not_found", f"paper not found: {paper_id}")
        payload: dict[str, Any] = {}
        if body:
            payload = self._read_json_object(body)
        mode = str(payload.get("mode", query.get("mode", ["keyword"])[0]) or "keyword")
        text = str(
            payload.get("query", payload.get("q", query.get("q", query.get("query", [""]))[0]))
            or ""
        )
        section_id = str(
            payload.get("section_id", query.get("section_id", [""])[0]) or ""
        ).strip() or None
        page_value = payload.get("page", query.get("page", [None])[0])
        page = None if page_value in (None, "") else _parse_int(str(page_value), 1, minimum=1)
        limit = _parse_int(
            str(payload.get("limit", query.get("limit", [20])[0])),
            20,
            minimum=1,
            maximum=100,
        )
        service, service_error = self.dependencies.resolve_service("analysis")
        method = _method(service, ("search_paper_context", "retrieve_paper_context", "paper_context"))
        try:
            if method is not None:
                result = _invoke(
                    method,
                    [
                        (
                            (paper_id,),
                            {
                                "mode": mode,
                                "query": text,
                                "section_id": section_id,
                                "page": page,
                                "limit": limit,
                            },
                        ),
                        ((paper_id,), {"mode": mode, "query": text, "section_id": section_id, "limit": limit}),
                        ((paper_id,), {"mode": mode, "query": text}),
                    ],
                )
            else:
                result = self._local_paper_context(paper_id, paper, mode, text, section_id, page, limit)
        except ValueError as exc:
            raise WebError(400, "invalid_context_request", str(exc)) from exc
        except Exception as exc:
            raise WebError(
                502,
                "paper_context_failed",
                str(exc)[:500],
                {"service": "PaperAnalysisService", "error": service_error},
            ) from exc
        normalized = _jsonable(result)
        if not isinstance(normalized, Mapping):
            raise WebError(502, "invalid_context_response", "paper context must be an object")
        return dict(normalized)

    def _local_paper_context(
        self,
        paper_id: str,
        paper: Any,
        mode: str,
        query: str,
        section_id: str | None,
        page: int | None,
        limit: int,
    ) -> dict[str, Any]:
        sections = self._list_document_sections(paper_id, paper)
        chunks = self._list_document_chunks(paper_id, paper)
        if page is not None:
            chunks = [
                item
                for item in chunks
                if item.get("page_start") is not None
                and item["page_start"] <= page
                and (item.get("page_end") is None or item["page_end"] >= page)
            ]
        mode = {"text": "full", "全文": "full", "章节": "section", "关键词": "keyword"}.get(
            mode.lower(), mode.lower()
        )
        section_map = {item["section_id"]: item for item in sections}

        def item(raw: Mapping[str, Any]) -> dict[str, Any]:
            section = section_map.get(str(raw.get("section_id", ""))) or {}
            return {
                "paper_id": paper_id,
                "chunk_id": raw.get("chunk_id"),
                "section_id": raw.get("section_id"),
                "section_title": section.get("title", ""),
                "content": raw.get("content", ""),
                "page_start": raw.get("page_start"),
                "page_end": raw.get("page_end"),
                "ordinal": raw.get("ordinal", 0),
                "metadata": raw.get("metadata", {}),
                "source_location": {
                    "paper_id": paper_id,
                    "chunk_id": raw.get("chunk_id"),
                    "section_id": raw.get("section_id"),
                    "page_start": raw.get("page_start"),
                    "page_end": raw.get("page_end"),
                },
            }

        if mode == "full":
            full_text = "\n\n".join(str(section.get("content", "")) for section in sections).strip()
            return {
                "schema": "research-library.paper-context.v1",
                "version": 1,
                "paper_id": paper_id,
                "mode": "full",
                "query": query,
                "full_text": full_text or "\n\n".join(str(raw.get("content", "")) for raw in chunks),
                "text_source": "sections" if full_text else ("chunks" if chunks else "missing"),
                "complete": bool(full_text),
                "sections": sections,
                "items": [item(raw) for raw in chunks[:limit]],
                "total": len(chunks),
                "returned": min(len(chunks), limit),
            }
        if mode == "section":
            if not section_id:
                raise ValueError("section_id is required for section mode")
            selected = section_map.get(section_id)
            if selected is None:
                raise ValueError(f"unknown section_id: {section_id}")
            selected_chunks = [raw for raw in chunks if raw.get("section_id") == section_id]
            return {
                "schema": "research-library.paper-context.v1",
                "version": 1,
                "paper_id": paper_id,
                "mode": "section",
                "query": query,
                "section_id": section_id,
                "section": selected,
                "full_text": selected.get("content", ""),
                "text_source": "section",
                "complete": True,
                "items": [item(raw) for raw in selected_chunks[:limit]],
                "total": len(selected_chunks),
                "returned": min(len(selected_chunks), limit),
            }
        if mode != "keyword" or not query.strip():
            raise ValueError("query is required for keyword mode")
        terms = _tokens(query)
        matches: list[dict[str, Any]] = []
        for raw in chunks:
            for paragraph in re.split(r"\n{2,}", str(raw.get("content", ""))):
                paragraph = paragraph.strip()
                score = sum(paragraph.lower().count(term) for term in terms)
                if paragraph and score:
                    current = item(raw)
                    current.update({"content": paragraph, "snippet": paragraph, "match_score": score})
                    matches.append(current)
        matches.sort(key=lambda current: (-current["match_score"], current["ordinal"], current["chunk_id"]))
        return {
            "schema": "research-library.paper-context.v1",
            "version": 1,
            "paper_id": paper_id,
            "mode": "keyword",
            "query": query,
            "items": matches[:limit],
            "total": len(matches),
            "returned": min(len(matches), limit),
            "complete": True,
        }

    def _glossary_route(
        self,
        method: str,
        paper_id: str,
        item_id: str | None,
        query: Mapping[str, list[str]],
        body: bytes,
    ) -> dict[str, Any]:
        if self._get_store_paper(paper_id) is None:
            raise WebError(404, "paper_not_found", f"paper not found: {paper_id}")
        store = self.dependencies.store
        if store is None:
            raise WebError(503, "storage_unavailable", "paper glossary storage is not configured")
        list_terms = _method(store, ("list_glossary_terms", "get_paper_glossary"))
        get_term = _method(store, ("get_glossary_term", "get_paper_glossary_term"))
        save_term = _method(store, ("save_glossary_term", "upsert_glossary_term"))
        delete_term = _method(store, ("delete_glossary_term",))
        if method == "GET":
            if item_id:
                if get_term is None:
                    raise WebError(500, "storage_contract_error", "store has no glossary read method")
                record = _invoke(
                    get_term,
                    [
                        ((item_id,), {"paper_id": paper_id}),
                        ((item_id,), {}),
                    ],
                )
                if not isinstance(record, Mapping) or record.get("paper_id") != paper_id:
                    raise WebError(404, "glossary_term_not_found", f"glossary term not found: {item_id}")
                return {"schema": "research-library.paper-glossary.v1", "version": 1, "paper_id": paper_id, "term": _jsonable(record)}
            if list_terms is None:
                raise WebError(500, "storage_contract_error", "store has no glossary list method")
            text = str(query.get("q", query.get("term", [""]))[0] or "")
            section_id = str(query.get("section_id", [""])[0] or "").strip() or None
            limit = _parse_int(query.get("limit", ["500"])[0], 500, minimum=1, maximum=5000)
            records = _invoke(
                list_terms,
                [
                    ((paper_id,), {"query": text, "section_id": section_id, "limit": limit}),
                    ((paper_id,), {"query": text, "limit": limit}),
                    ((paper_id,), {}),
                ],
            )
            items = [dict(item) for item in _jsonable(records or []) if isinstance(item, Mapping)]
            return {
                "schema": "research-library.paper-glossary.v1",
                "version": 1,
                "paper_id": paper_id,
                "query": text,
                "items": items,
                "total": len(items),
            }

        if method in {"POST", "PUT"}:
            if save_term is None:
                raise WebError(500, "storage_contract_error", "store has no glossary write method")
            payload = self._read_json_object(body)
            if method == "PUT" and item_id and get_term is not None:
                current = _invoke(
                    get_term,
                    [
                        ((item_id,), {"paper_id": paper_id}),
                        ((item_id,), {}),
                    ],
                )
                if not isinstance(current, Mapping) or current.get("paper_id") != paper_id:
                    raise WebError(404, "glossary_term_not_found", f"glossary term not found: {item_id}")
                payload = {**dict(current), **payload}
                payload["term_id"] = item_id
            payload["paper_id"] = paper_id
            if method == "POST" and not str(
                payload.get("explanation", payload.get("definition", "")) or ""
            ).strip():
                analysis_service, analysis_error = self.dependencies.resolve_service("analysis")
                ask = _method(analysis_service, ("ask",))
                if ask is None:
                    raise WebError(
                        503,
                        "glossary_analysis_unavailable",
                        "词汇解释需要 PaperAnalysisService.ask",
                        {"service": "PaperAnalysisService", "error": analysis_error},
                    )
                term = str(payload.get("term", payload.get("selected_text", "")) or "").strip()
                selected_text = str(payload.get("selected_text", term) or term).strip()
                if not term:
                    raise WebError(400, "invalid_glossary_term", "term or selected_text is required")
                locations = payload.get("source_locations", payload.get("locations", []))
                if isinstance(locations, Mapping):
                    locations = [locations]
                if not isinstance(locations, list):
                    locations = []
                if not locations and payload.get("chunk_id"):
                    locations = [
                        {
                            "paper_id": paper_id,
                            "chunk_id": payload.get("chunk_id"),
                            "section_id": payload.get("section_id"),
                            "page_start": payload.get("page_start"),
                            "page_end": payload.get("page_end"),
                        }
                    ]
                selected_context = [
                    {
                        "paper_id": paper_id,
                        "text": selected_text,
                        "source_locations": locations,
                    }
                ]
                question = str(payload.get("prompt", "") or "").strip() or (
                    f"请用简体中文的大白话解释论文术语“{term}”，说明它在当前论文中具体指什么、"
                    "为什么重要；如果原文证据不足，请明确说明。"
                )
                try:
                    result = _invoke(
                        ask,
                        [
                            (
                                (paper_id,),
                                {
                                    "question": question,
                                    "selected_text": selected_text,
                                    "selected_context": selected_context,
                                    "force": False,
                                },
                            ),
                            ((paper_id,), {"question": question, "selected_text": selected_text}),
                            ((paper_id,), {"question": question}),
                        ],
                    )
                except Exception as exc:
                    raise WebError(502, "glossary_analysis_failed", str(exc)[:500]) from exc
                analysis = _jsonable(result)
                content = analysis.get("content", analysis) if isinstance(analysis, Mapping) else {}
                if not isinstance(content, Mapping):
                    content = {}
                answer = str(content.get("answer", content.get("summary", "")) or "").strip()
                if not answer:
                    raise WebError(502, "glossary_analysis_empty", "模型没有返回可用的词汇解释")
                facts = content.get("source_facts", [])
                inferences = content.get("model_inferences", [])
                uncertainties = content.get("unverified_questions", [])

                def lines(value: Any) -> list[str]:
                    if isinstance(value, str):
                        return [value.strip()] if value.strip() else []
                    if not isinstance(value, (list, tuple)):
                        return []
                    return [str(item).strip() for item in value if str(item).strip()]

                explanation_parts = [f"### 大白话解释\n\n{answer}"]
                fact_lines = lines(facts)
                inference_lines = lines(inferences)
                uncertainty_lines = lines(uncertainties)
                if fact_lines:
                    explanation_parts.append("### 对应原文\n\n" + "\n".join(f"- {item}" for item in fact_lines))
                if inference_lines:
                    explanation_parts.append("### 补充理解\n\n" + "\n".join(f"- {item}" for item in inference_lines))
                if uncertainty_lines:
                    explanation_parts.append("### 还需注意\n\n" + "\n".join(f"- {item}" for item in uncertainty_lines))
                payload["explanation"] = "\n\n".join(explanation_parts)
                payload["source"] = "llm" if analysis.get("model") else "fallback"
                payload["model"] = analysis.get("model")
                payload["status"] = analysis.get("status", "completed")
                payload["source_locations"] = analysis.get("source_locations", locations)
                payload["metadata"] = {
                    **(payload.get("metadata") if isinstance(payload.get("metadata"), Mapping) else {}),
                    "plain_language": answer,
                    "technical_definition": "",
                    "why_it_matters": inference_lines,
                    "analysis_id": analysis.get("analysis_id"),
                }
            try:
                record = _invoke(
                    save_term,
                    [
                        ((paper_id,), {key: value for key, value in payload.items() if key != "paper_id"}),
                        ((payload,), {}),
                    ],
                )
            except ValueError as exc:
                raise WebError(400, "invalid_glossary_term", str(exc)) from exc
            normalized = _jsonable(record)
            if not isinstance(normalized, Mapping):
                raise WebError(502, "invalid_glossary_response", "glossary write must return an object")
            return {
                "schema": "research-library.paper-glossary.v1",
                "version": 1,
                "paper_id": paper_id,
                "term": dict(normalized),
                "item": dict(normalized),
            }

        if method == "DELETE":
            target = item_id
            payload = self._read_json_object(body) if body else {}
            target = target or str(
                query.get("term_id", [""])[0] or payload.get("term_id", "")
            ).strip()
            if not target and (query.get("term") or payload.get("term")) and list_terms is not None:
                text = str(query.get("term", [""])[0] or payload.get("term", ""))
                records = _invoke(list_terms, [((paper_id,), {"query": text, "limit": 10_000}), ((paper_id,), {})])
                candidates = [item for item in records or () if str(item.get("term", "")).casefold() == text.casefold()]
                target = str(candidates[0].get("term_id", "")) if candidates else ""
            if not target:
                raise WebError(400, "invalid_parameter", "term_id is required")
            if delete_term is None:
                raise WebError(500, "storage_contract_error", "store has no glossary delete method")
            record = _invoke(
                delete_term,
                [
                    ((target,), {"paper_id": paper_id}),
                    ((target,), {}),
                ],
            )
            if not isinstance(record, Mapping) or record.get("paper_id") != paper_id:
                raise WebError(404, "glossary_term_not_found", f"glossary term not found: {target}")
            return {
                "schema": "research-library.paper-glossary.v1",
                "version": 1,
                "paper_id": paper_id,
                "deleted": target,
                "term": _jsonable(record),
            }
        raise WebError(405, "method_not_allowed", f"{method} is not supported for glossary")

    def _list_document_chunks(self, paper_id: str, paper: Any) -> list[dict[str, Any]]:
        providers = [
            self.dependencies.resolve_service("document")[0],
            self.dependencies.store,
            self.dependencies.resolve_service("analysis")[0],
        ]
        method_names = (
            "list_document_chunks",
            "get_document_chunks",
            "list_chunks",
            "get_chunks",
            "document_chunks",
            "_list_chunks",
            "document",
        )
        for provider in providers:
            method = _method(provider, method_names)
            if method is None:
                continue
            try:
                result = _invoke(
                    method,
                    [
                        ((paper_id,), {}),
                        ((paper,), {}),
                        ((), {"paper_id": paper_id}),
                        ((), {}),
                    ],
                )
            except Exception:
                continue
            if isinstance(result, Mapping):
                result = result.get("chunks", result.get("items", result.get("document", [])))
            normalized: list[dict[str, Any]] = []
            for raw in _jsonable(result or []):
                if not isinstance(raw, Mapping):
                    continue
                if str(raw.get("paper_id", paper_id)) != paper_id:
                    continue
                content = str(raw.get("content", ""))
                chunk_id = str(raw.get("chunk_id", "")).strip()
                if not chunk_id or not content:
                    continue
                normalized.append(
                    {
                        "chunk_id": chunk_id,
                        "section_id": raw.get("section_id"),
                        "content": content,
                        "page_start": raw.get("page_start"),
                        "page_end": raw.get("page_end"),
                        "ordinal": raw.get("ordinal", 0),
                        "metadata": raw.get("metadata", raw.get("metadata_json", {})),
                    }
                )
            if normalized:
                return sorted(normalized, key=lambda item: (item.get("ordinal", 0), item["chunk_id"]))
        return []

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

    @staticmethod
    def _sse_event(event: str, data: Any) -> bytes:
        payload = json.dumps(_jsonable(data), ensure_ascii=False, separators=(",", ":"))
        return f"event: {event}\ndata: {payload}\n\n".encode("utf-8")

    def _analysis_stream(self, body: bytes) -> WebResponse:
        payload = self._read_json_object(body)
        paper_id = str(payload.get("paper_id", "")).strip()
        daily_date = str(
            payload.get("daily_date", payload.get("report_date", payload.get("date", "")))
        ).strip()
        query = str(payload.get("prompt", payload.get("question", ""))).strip()
        if (not daily_date and not paper_id) or not query:
            raise WebError(
                400,
                "invalid_parameter",
                "paper_id or daily_date, and prompt are required for streaming",
            )

        def stream(write: Callable[[bytes], None]) -> None:
            def send(event: str, data: Any) -> None:
                write(self._sse_event(event, data))

            send("start", {"paper_id": paper_id or None, "daily_date": daily_date or None})
            try:
                result = self._analyze(
                    body,
                    on_delta=lambda text: send("delta", {"text": str(text)}),
                )
                send("complete", result)
            except WebError as exc:
                error: dict[str, Any] = {"code": exc.code, "message": exc.message}
                if exc.details is not None:
                    error["details"] = _jsonable(exc.details)
                send("error", error)
            except Exception as exc:
                send("error", {"code": "internal_error", "message": str(exc)[:500]})

        return WebResponse(
            200,
            b"",
            "text/event-stream; charset=utf-8",
            {
                "Cache-Control": "no-cache, no-store, must-revalidate",
                "X-Accel-Buffering": "no",
            },
            stream=stream,
        )

    def _analyze(
        self,
        body: bytes,
        *,
        on_delta: Callable[[str], None] | None = None,
    ) -> dict[str, Any]:
        payload = self._read_json_object(body)
        paper_id = str(payload.get("paper_id", "")).strip()
        paper_ids = [str(item).strip() for item in payload.get("paper_ids", []) if str(item).strip()]
        query_text = str(
            payload.get("query", payload.get("question", payload.get("prompt", "")))
        ).strip()
        daily_date = str(
            payload.get("daily_date", payload.get("report_date", payload.get("date", "")))
        ).strip()
        if not paper_id and not (paper_ids and query_text) and not (daily_date and query_text):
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
        daily_chat = _method(service, ("daily_chat", "discuss_daily"))
        if daily_date and daily_chat is None:
            raise WebError(
                500,
                "service_contract_error",
                "PaperAnalysisService has no daily_chat method",
            )
        if not daily_date and analyze is None and _method(service, ("analyze_with_context", "analyze_request")) is None:
            raise WebError(500, "service_contract_error", "PaperAnalysisService has no analysis method")
        kind = str(payload.get("kind", payload.get("mode", "summary")))
        prompt = str(payload.get("prompt", payload.get("question", "")))
        selected_text = str(payload.get("selected_text", "") or "").strip()
        selected_context = payload.get(
            "selected_context",
            payload.get("selection_context", []),
        )
        retrieval_context = payload.get("retrieval_context", [])
        annotation_context: dict[str, Any] = {}
        context_ids = [paper_id] if paper_id else paper_ids
        for context_id in context_ids:
            context = self._paper_annotations(context_id)
            structured = self._paper_insights(context_id)
            if structured is not None:
                context["paper_insights"] = structured
            annotation_context[context_id] = context
        preference_context = self._get_preferences({"profile_id": [self.dependencies.profile_id]})
        request = dict(payload)
        request.update(
            {
                "paper_id": paper_id,
                "daily_date": daily_date,
                "kind": kind,
                "prompt": prompt,
                "user_context": {
                    "annotations": annotation_context,
                    "preferences": preference_context.get("items", []),
                },
            }
        )
        try:
            if daily_date and daily_chat is not None:
                result = _invoke(
                    daily_chat,
                    [
                        (
                            (daily_date, query_text),
                            {
                                "messages": payload.get("messages", []),
                                "user_context": request["user_context"],
                                "selected_text": selected_text,
                                "selected_context": selected_context,
                                "on_delta": on_delta,
                            },
                        ),
                        (
                            (daily_date, query_text),
                            {
                                "messages": payload.get("messages", []),
                                "selected_text": selected_text,
                                "selected_context": selected_context,
                            },
                        ),
                        (
                            (daily_date, query_text),
                            {
                                "messages": payload.get("messages", []),
                                "selected_text": selected_text,
                            },
                        ),
                        ((daily_date, query_text), {"selected_text": selected_text}),
                        ((daily_date, query_text), {}),
                    ],
                )
                return {
                    "paper_id": None,
                    "paper_ids": paper_ids,
                    "daily_date": daily_date,
                    "query": query_text,
                    "kind": kind or "daily_chat",
                    "prompt": prompt,
                    "selected_text": selected_text,
                    "selected_context": _jsonable(selected_context),
                    "user_context": request["user_context"],
                    "analysis": _jsonable(result),
                }
            contextual_analyze = _method(service, ("analyze_with_context", "analyze_request"))
            if contextual_analyze is not None:
                result = _invoke(
                    contextual_analyze,
                    [
                        ((request,), {}),
                        ((paper_id, request), {}),
                        ((), {"request": request}),
                    ],
                )
                return {
                    "paper_id": paper_id or None,
                    "paper_ids": paper_ids,
                    "query": query_text,
                    "kind": kind,
                    "prompt": prompt,
                    "selected_text": selected_text,
                    "selected_context": _jsonable(selected_context),
                    "user_context": request["user_context"],
                    "analysis": _jsonable(result),
                }
            if paper_ids and query_text and hasattr(service, "discuss"):
                result = _invoke(
                    service.discuss,
                    [
                        ((query_text, paper_ids), {"kind": kind, "context": request["user_context"]}),
                        ((query_text, paper_ids), {"kind": kind}),
                        ((query_text, paper_ids), {}),
                    ],
                )
            elif (
                paper_id
                and prompt.strip()
                and kind in {"discussion", "question", "qa"}
                and (ask := _method(service, ("ask",))) is not None
            ):
                result = _invoke(
                    ask,
                    [
                        (
                            (paper_id,),
                            {
                                "question": prompt,
                                "selected_text": selected_text,
                                "selected_context": selected_context,
                                "retrieval_context": retrieval_context,
                                "force": bool(payload.get("force", False)),
                                "context": request["user_context"],
                                "on_delta": on_delta,
                            },
                        ),
                        (
                            (paper_id,),
                            {
                                "question": prompt,
                                "selected_text": selected_text,
                                "selected_context": selected_context,
                                "retrieval_context": retrieval_context,
                                "force": bool(payload.get("force", False)),
                                "on_delta": on_delta,
                            },
                        ),
                        ((paper_id,), {"question": prompt, "selected_text": selected_text, "force": bool(payload.get("force", False))}),
                        ((paper_id,), {"question": prompt, "selected_text": selected_text}),
                        ((paper_id,), {"question": prompt}),
                    ],
                )
            else:
                result = _invoke(
                    analyze,
                    [
                        (
                            (paper_id,),
                            {
                                "kind": kind,
                                "force": bool(payload.get("force", False)),
                                "context": request["user_context"],
                            },
                        ),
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
            "selected_text": selected_text,
            "selected_context": _jsonable(selected_context),
            "retrieval_context": _jsonable(retrieval_context),
            "user_context": request["user_context"],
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
        if relative not in STATIC_FILES:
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

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.send_header("Allow", "GET, POST, PUT, DELETE, OPTIONS")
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
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, value in response.headers.items():
            self.send_header(key, value)
        if response.stream is not None:
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Connection", "close")
            self.close_connection = True
            self.end_headers()

            def write_chunk(payload: bytes) -> None:
                if not payload:
                    return
                if isinstance(payload, str):
                    payload = payload.encode("utf-8")
                self.wfile.write(f"{len(payload):X}\r\n".encode("ascii"))
                self.wfile.write(payload)
                self.wfile.write(b"\r\n")
                self.wfile.flush()

            try:
                response.stream(write_chunk)
            except (BrokenPipeError, ConnectionResetError):
                return
            write_chunk(b"")
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
            return

        self.send_header("Content-Length", str(len(response.body)))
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
        actual_db_path = db_path or os.getenv("LIBRARY_DB", DEFAULT_DB_PATH)
        store = _ThreadLocalSQLiteStore(actual_db_path)
        from backend.config import LibraryConfig
        from backend.scheduler import WorkerScheduler

        runtime_config = LibraryConfig.from_environment(ROOT)
        scheduler = WorkerScheduler(
            actual_db_path,
            project_root=ROOT,
            config=runtime_config,
        )
        dependencies = WebDependencies(store=store, scheduler=scheduler)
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
