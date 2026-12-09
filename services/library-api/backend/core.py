"""Shared low-level primitives used across backend services and scripts."""

from __future__ import annotations

import json
import math
import os
import sqlite3
import tempfile
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import asdict, is_dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, overload


_TRUE_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSE_VALUES = frozenset({"0", "false", "no", "off"})


def utc_now(timespec: str | None = None) -> str:
    """Return the current UTC timestamp in ISO-8601 format."""
    current = datetime.now(timezone.utc)
    return current.isoformat() if timespec is None else current.isoformat(timespec=timespec)


def parse_utc_timestamp(value: Any, *, strict: bool = False) -> datetime | None:
    """Parse an ISO-8601 timestamp or ``datetime`` into a UTC-aware ``datetime``."""
    if isinstance(value, datetime):
        parsed = value
    elif value is not None and str(value).strip():
        text = str(value).strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            parsed = datetime.fromisoformat(text)
        except ValueError:
            if strict:
                raise
            return None
    else:
        if strict:
            raise ValueError("timestamp value is required")
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def json_dumps(
    value: Any,
    *,
    indent: int | None = None,
    sort_keys: bool = True,
    default: Callable[[Any], Any] | None = None,
    separators: tuple[str, str] | None = None,
) -> str:
    """Serialize ``value`` as UTF-8-friendly JSON."""
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=sort_keys,
        indent=indent,
        default=default,
        separators=separators,
    )


def json_loads(value: Any, default: Any = None) -> Any:
    """Decode JSON text, returning ``default`` on ``None`` or decode failure."""
    if value is None:
        return default
    if not isinstance(value, (str, bytes, bytearray)):
        return value
    try:
        return json.loads(value)
    except (TypeError, json.JSONDecodeError):
        return default


@overload
def to_mapping(value: Any, *, allow_none: bool = False) -> dict[str, Any]:
    ...


@overload
def to_mapping(value: Any, *, allow_none: bool) -> dict[str, Any] | None:
    ...


def to_mapping(value: Any, *, allow_none: bool = False) -> dict[str, Any] | None:
    """Coerce a mapping, ``sqlite3.Row``, or ``to_dict()`` object to a ``dict``."""
    if isinstance(value, Mapping):
        return dict(value)
    if hasattr(value, "keys") and callable(value.keys):
        try:
            return {key: value[key] for key in value.keys()}
        except (KeyError, TypeError):
            pass
    converter = getattr(value, "to_dict", None)
    if callable(converter):
        converted = converter()
        if isinstance(converted, Mapping):
            return dict(converted)
    return None if allow_none else {}


def to_jsonable(value: Any) -> Any:
    """Convert dataclasses, paths, mappings, and service objects to JSON-safe values."""
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, Path):
        return str(value)
    if is_dataclass(value) and not isinstance(value, type):
        return to_jsonable(asdict(value))
    converter = getattr(value, "to_dict", None)
    if callable(converter):
        return to_jsonable(converter())
    if isinstance(value, Mapping):
        return {str(key): to_jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [to_jsonable(item) for item in value]
    return str(value)


def unique_strings(value: Any) -> list[str]:
    """Extract non-empty stripped strings, deduplicated case-insensitively."""
    if value is None:
        items: Iterable[Any] = ()
    elif isinstance(value, (str, bytes, Mapping)):
        items = (value,)
    elif isinstance(value, Iterable):
        items = value
    else:
        items = (value,)

    result: list[str] = []
    seen: set[str] = set()
    for item in items:
        if item is None:
            continue
        text = str(item).strip()
        normalized = text.casefold()
        if text and normalized not in seen:
            seen.add(normalized)
            result.append(text)
    return result


def env_bool(name: str, default: bool = False) -> bool:
    """Read a boolean environment variable with tolerant true/false parsing."""
    raw = os.getenv(name)
    if raw is None:
        return default
    normalized = raw.strip().lower()
    if normalized in _TRUE_VALUES:
        return True
    if normalized in _FALSE_VALUES:
        return False
    return default


def env_int(
    name: str,
    default: int,
    minimum: int | None = None,
    maximum: int | None = None,
) -> int:
    """Read and optionally clamp an integer environment variable."""
    raw = os.getenv(name)
    if raw is None:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    if minimum is not None:
        value = max(minimum, value)
    if maximum is not None:
        value = min(maximum, value)
    return value


def env_float(
    name: str,
    default: float,
    minimum: float | None = None,
    maximum: float | None = None,
) -> float:
    """Read and optionally clamp a finite float environment variable."""
    raw = os.getenv(name)
    if raw is None:
        return default
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(value):
        return default
    if minimum is not None:
        value = max(minimum, value)
    if maximum is not None:
        value = min(maximum, value)
    return value


def atomic_write_bytes(path: str | Path, data: bytes, *, suffix: str = ".part") -> Path:
    """Atomically write bytes to ``path`` using a same-directory temp file + fsync."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            prefix=f".{target.name}.",
            suffix=suffix,
            dir=target.parent,
            delete=False,
        ) as stream:
            temporary = Path(stream.name)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
        temporary = None
        return target
    finally:
        if temporary is not None:
            try:
                temporary.unlink()
            except OSError:
                pass


def atomic_write_text(
    path: str | Path,
    content: str,
    *,
    encoding: str = "utf-8",
    suffix: str = ".part",
) -> Path:
    """Atomically write UTF-8 text to ``path``."""
    return atomic_write_bytes(path, content.encode(encoding), suffix=suffix)


def atomic_write_json(
    path: str | Path,
    value: Any,
    *,
    indent: int | None = 2,
    sort_keys: bool = True,
    default: Callable[[Any], Any] | None = None,
    trailing_newline: bool = True,
    suffix: str = ".part",
) -> Path:
    """Atomically write JSON text to ``path``."""
    rendered = json_dumps(value, indent=indent, sort_keys=sort_keys, default=default)
    if trailing_newline:
        rendered += "\n"
    return atomic_write_text(path, rendered, suffix=suffix)


def event_order(entry: tuple[int, Mapping[str, Any]]) -> tuple[int, int, int]:
    """Sort key ordering enumerated events by integer ``event_id``, then index."""
    index, event = entry
    try:
        return (0, int(event.get("event_id")), index)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return (1, 0, index)


def make_snippet(
    text: str,
    query: str | Sequence[str] = "",
    max_chars: int = 240,
) -> str:
    """Return a whitespace-normalized excerpt centered near the earliest query match."""
    clean = " ".join(str(text or "").split())
    if len(clean) <= max_chars:
        return clean
    if isinstance(query, str):
        terms = [term for term in query.casefold().split() if term]
    else:
        terms = [str(term).casefold() for term in query if str(term).strip()]
    lowered = clean.casefold()
    positions = [pos for term in terms if (pos := lowered.find(term)) >= 0]
    anchor = min(positions) if positions else 0
    start = max(0, anchor - max_chars // 3)
    end = min(len(clean), start + max_chars)
    if end - start < max_chars:
        start = max(0, end - max_chars)
    prefix = "..." if start > 0 else ""
    suffix = "..." if end < len(clean) else ""
    return f"{prefix}{clean[start:end].strip()}{suffix}"


def resolve_connection(store_or_conn: Any) -> sqlite3.Connection:
    """Extract a ``sqlite3.Connection`` from either a store or raw connection."""
    connection = store_or_conn if isinstance(store_or_conn, sqlite3.Connection) else getattr(store_or_conn, "connection", None)
    if not isinstance(connection, sqlite3.Connection):
        raise TypeError("store must expose a sqlite3.Connection as .connection")
    return connection


def has_table(conn: sqlite3.Connection, name: str) -> bool:
    """Return whether ``name`` exists as a table in ``conn``."""
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            (name,),
        ).fetchone()
        is not None
    )


def table_columns(conn: sqlite3.Connection, name: str) -> set[str]:
    """Return the set of column names for ``name``, or an empty set if absent."""
    if not has_table(conn, name):
        return set()
    rows = conn.execute(f"PRAGMA table_info({name})").fetchall()
    return {str(row[1]) for row in rows}


def has_column(conn: sqlite3.Connection, table: str, col: str) -> bool:
    """Return whether ``table`` exists and has column ``col``."""
    return col in table_columns(conn, table)


__all__ = [
    "atomic_write_bytes",
    "atomic_write_json",
    "atomic_write_text",
    "env_bool",
    "env_float",
    "env_int",
    "event_order",
    "has_column",
    "has_table",
    "json_dumps",
    "json_loads",
    "make_snippet",
    "parse_utc_timestamp",
    "resolve_connection",
    "table_columns",
    "to_jsonable",
    "to_mapping",
    "unique_strings",
    "utc_now",
]
