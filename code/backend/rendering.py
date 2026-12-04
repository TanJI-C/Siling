"""Append-safe JSON data files used by CodeX and the static UI."""

from __future__ import annotations

import json
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping


RENDER_SCHEMA = "research-library.render.v1"
_PAGE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$")


class RenderDataError(ValueError):
    pass


class RenderDataStore:
    def __init__(self, root: str | Path):
        self.root = Path(root).expanduser().resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def path_for(self, page: str) -> Path:
        page = str(page or "").strip()
        if not _PAGE_RE.fullmatch(page) or page in {".", ".."}:
            raise RenderDataError("page must be a safe JSON page name")
        return self.root / f"{page}.json"

    def load(self, page: str) -> dict[str, Any] | None:
        path = self.path_for(page)
        if not path.is_file():
            return None
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise RenderDataError(f"render data is unreadable: {page}") from exc
        if not isinstance(value, dict):
            raise RenderDataError("render data must be a JSON object")
        return value

    def save(
        self,
        page: str,
        data: Any,
        *,
        source: str = "codex",
        version: int = 1,
        metadata: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        path = self.path_for(page)
        if isinstance(data, Mapping) and {"schema", "version", "data"}.issubset(data):
            document = dict(data)
            document.setdefault("page", page)
            document.setdefault("source", source)
            document.setdefault("updated_at", self._now())
        else:
            document = {
                "schema": RENDER_SCHEMA,
                "version": max(1, int(version)),
                "page": page,
                "source": str(source or "codex"),
                "updated_at": self._now(),
                "metadata": dict(metadata or {}),
                "data": data,
            }
        document["schema"] = str(document.get("schema") or RENDER_SCHEMA)
        document["version"] = max(1, int(document.get("version", version)))
        document["page"] = page
        document["updated_at"] = self._now()
        document.setdefault("source", str(source or "codex"))
        document.setdefault("metadata", dict(metadata or {}))
        if "data" not in document:
            document["data"] = {}
        rendered = json.dumps(document, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
        temporary: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                prefix=f".{path.name}.",
                suffix=".part",
                dir=path.parent,
                delete=False,
            ) as stream:
                temporary = Path(stream.name)
                stream.write(rendered)
                stream.flush()
            temporary.replace(path)
            temporary = None
        finally:
            if temporary is not None:
                try:
                    temporary.unlink()
                except FileNotFoundError:
                    pass
        return document

    def list_pages(self) -> list[dict[str, Any]]:
        pages: list[dict[str, Any]] = []
        for path in sorted(self.root.glob("*.json")):
            try:
                value = self.load(path.stem)
            except RenderDataError:
                continue
            if value is not None:
                pages.append(value)
        return pages

    @staticmethod
    def _now() -> str:
        return datetime.now(timezone.utc).isoformat()


__all__ = ["RENDER_SCHEMA", "RenderDataError", "RenderDataStore"]
