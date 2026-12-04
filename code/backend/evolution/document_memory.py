from __future__ import annotations

import copy
import json
import os
import re
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping


SCHEMA_VERSION = 1
SECTION_MARKERS = {
    "accepted_memories": "ACCEPTED_MEMORIES",
    "pending_proposals": "PENDING_PROPOSALS",
    "correction_history": "CORRECTION_HISTORY",
}


class DocumentMemoryError(ValueError):
    """Raised when the memory document cannot be parsed or safely updated."""


class DocumentMemoryConflict(DocumentMemoryError):
    """Raised when the file changed while an atomic update was being prepared."""


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True)


def _default_document() -> dict[str, Any]:
    return {
        "version": SCHEMA_VERSION,
        "updated_at": None,
        "accepted_memories": [],
        "pending_proposals": [],
        "correction_history": [],
        "notes": "",
    }


class DocumentMemory:
    """Human-editable Markdown memory with conservative, atomic updates."""

    def __init__(self, path: str | Path):
        self.path = Path(path)

    def load(self) -> dict[str, Any]:
        document, _ = self._read_document()
        return copy.deepcopy(document)

    def snapshot(self, **_kwargs: Any) -> dict[str, Any]:
        """Web/API-friendly read alias that also exposes common item names."""
        document = self.load()
        document["items"] = copy.deepcopy(document.get("accepted_memories", []))
        document["pending"] = copy.deepcopy(document.get("pending_proposals", []))
        return document

    read = snapshot
    get = snapshot

    def update(self, payload: Mapping[str, Any], **_kwargs: Any) -> dict[str, Any]:
        """Update human-editable notes or records without dropping existing data."""
        value: Mapping[str, Any] = payload
        if isinstance(payload.get("state"), Mapping):
            value = payload["state"]
        return self.save(value)

    def correct(self, correction: str | Mapping[str, Any], **kwargs: Any) -> dict[str, Any]:
        """Record a correction through the same append-only path as the UI."""
        if isinstance(correction, Mapping):
            record = dict(correction)
            context = kwargs.get("context")
            if context is not None:
                record.setdefault("context", context)
            return self.append_correction(record)
        record = {"text": str(correction)}
        context = kwargs.get("context")
        if context is not None:
            record["context"] = context
        return self.append_correction(record)

    def save(self, document: Mapping[str, Any]) -> dict[str, Any]:
        if not isinstance(document, Mapping):
            raise DocumentMemoryError("document must be a mapping")
        current, original_text = self._read_document()
        incoming = self._normalize(document)
        merged = self._merge_documents(current, incoming)
        merged["version"] = SCHEMA_VERSION
        merged["updated_at"] = _utc_now()
        rendered = self._render(merged)
        self._atomic_write(rendered, original_text)
        return copy.deepcopy(merged)

    def append_correction(self, correction: Mapping[str, Any] | str) -> dict[str, Any]:
        if isinstance(correction, str):
            record: dict[str, Any] = {"text": correction}
        elif isinstance(correction, Mapping):
            record = copy.deepcopy(dict(correction))
        else:
            raise DocumentMemoryError("correction must be a mapping or string")
        record.setdefault("correction_id", uuid.uuid4().hex)
        record.setdefault("created_at", _utc_now())
        self.save({"correction_history": [record]})
        return record

    def _read_document(self) -> tuple[dict[str, Any], str | None]:
        if not self.path.exists():
            return _default_document(), None
        try:
            text = self.path.read_text(encoding="utf-8")
        except OSError as exc:
            raise DocumentMemoryError(f"cannot read memory document: {exc}") from exc
        if not text.strip():
            return _default_document(), text
        return self._parse(text), text

    @staticmethod
    def _normalize(document: Mapping[str, Any]) -> dict[str, Any]:
        aliases = {
            "accepted": "accepted_memories",
            "pending": "pending_proposals",
            "corrections": "correction_history",
        }
        normalized = _default_document()
        for key, value in document.items():
            canonical = aliases.get(key, key)
            if canonical in {"accepted_memories", "pending_proposals", "correction_history"}:
                if not isinstance(value, list):
                    raise DocumentMemoryError(f"{canonical} must be a list")
                normalized[canonical] = [
                    DocumentMemory._normalize_record(item, canonical) for item in value
                ]
            elif canonical == "notes":
                if not isinstance(value, str):
                    raise DocumentMemoryError("notes must be a string")
                normalized[canonical] = value
            elif canonical == "version":
                try:
                    normalized[canonical] = int(value)
                except (TypeError, ValueError) as exc:
                    raise DocumentMemoryError("version must be an integer") from exc
            elif canonical == "updated_at":
                normalized[canonical] = value
        return normalized

    @staticmethod
    def _normalize_record(value: Any, field: str) -> dict[str, Any]:
        if isinstance(value, Mapping):
            return copy.deepcopy(dict(value))
        if hasattr(value, "to_dict") and callable(value.to_dict):
            converted = value.to_dict()
            if isinstance(converted, Mapping):
                return copy.deepcopy(dict(converted))
        raise DocumentMemoryError(f"{field} entries must be mappings or to_dict objects")

    @classmethod
    def _parse(cls, text: str) -> dict[str, Any]:
        document = _default_document()
        version_match = re.search(r"<!--\s*schema_version:\s*(\d+)\s*-->", text)
        if version_match:
            document["version"] = int(version_match.group(1))
        updated_match = re.search(r"<!--\s*updated_at:\s*(.*?)\s*-->", text)
        if updated_match:
            document["updated_at"] = updated_match.group(1) or None
        for field, marker in SECTION_MARKERS.items():
            pattern = (
                rf"<!--\s*BEGIN {marker}\s*-->\s*~~~json\s*\n(.*?)\n~~~\s*"
                rf"<!--\s*END {marker}\s*-->"
            )
            match = re.search(pattern, text, flags=re.DOTALL)
            if match is None:
                raise DocumentMemoryError(f"missing memory section: {field}")
            try:
                value = json.loads(match.group(1))
            except json.JSONDecodeError as exc:
                raise DocumentMemoryError(f"invalid JSON in memory section: {field}") from exc
            if not isinstance(value, list):
                raise DocumentMemoryError(f"memory section must be a list: {field}")
            document[field] = value
        notes_match = re.search(r"## Notes\s*\n(.*?)(?=\n## |\Z)", text, flags=re.DOTALL)
        if notes_match:
            document["notes"] = notes_match.group(1).strip()
        return cls._normalize(document)

    @staticmethod
    def _merge_documents(current: Mapping[str, Any], incoming: Mapping[str, Any]) -> dict[str, Any]:
        merged = _default_document()
        merged["notes"] = incoming.get("notes") or current.get("notes") or ""
        for field in ("accepted_memories", "pending_proposals", "correction_history"):
            merged[field] = DocumentMemory._merge_records(
                current.get(field, []), incoming.get(field, []), field
            )
        return merged

    @staticmethod
    def _merge_records(existing: Any, incoming: Any, field: str) -> list[Any]:
        if not isinstance(existing, list) or not isinstance(incoming, list):
            raise DocumentMemoryError(f"{field} must be a list")
        result = copy.deepcopy(existing)
        key_by_field = {
            "accepted_memories": "memory_id",
            "pending_proposals": "proposal_id",
            "correction_history": "correction_id",
        }
        key = key_by_field[field]
        positions: dict[Any, int] = {}
        for index, item in enumerate(result):
            if isinstance(item, Mapping) and item.get(key) is not None:
                positions[item[key]] = index
        for item in incoming:
            candidate = copy.deepcopy(item)
            if isinstance(candidate, Mapping) and candidate.get(key) in positions:
                index = positions[candidate[key]]
                previous = result[index]
                if isinstance(previous, Mapping):
                    updated = dict(previous)
                    updated.update(candidate)
                    result[index] = updated
                else:
                    result[index] = candidate
            elif candidate not in result:
                if isinstance(candidate, Mapping) and candidate.get(key) is not None:
                    positions[candidate[key]] = len(result)
                result.append(candidate)
        return result

    @staticmethod
    def _render(document: Mapping[str, Any]) -> str:
        lines = [
            "# Research Assistant Memory",
            "",
            f"<!-- schema_version: {SCHEMA_VERSION} -->",
            f"<!-- updated_at: {document.get('updated_at') or ''} -->",
            "",
            "This file is the human-editable memory record. Accepted memories and pending proposals are kept separately; corrections are append-only.",
            "",
        ]
        titles = {
            "accepted_memories": "Accepted memories",
            "pending_proposals": "Pending proposals",
            "correction_history": "Correction history",
        }
        for field, marker in SECTION_MARKERS.items():
            lines.extend(
                [
                    f"## {titles[field]}",
                    "",
                    f"<!-- BEGIN {marker} -->",
                    "~~~json",
                    _json(document.get(field, [])),
                    "~~~",
                    f"<!-- END {marker} -->",
                    "",
                ]
            )
        lines.extend(["## Notes", "", str(document.get("notes") or ""), ""])
        return "\n".join(lines)

    def _atomic_write(self, rendered: str, expected_text: str | None) -> None:
        try:
            current_text = self.path.read_text(encoding="utf-8") if self.path.exists() else None
        except OSError as exc:
            raise DocumentMemoryError(f"cannot verify memory document before write: {exc}") from exc
        if current_text != expected_text:
            raise DocumentMemoryConflict("memory document changed while preparing the update")

        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary_path: str | None = None
        try:
            descriptor, temporary_path = tempfile.mkstemp(
                prefix=f".{self.path.name}.", suffix=".tmp", dir=str(self.path.parent)
            )
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(rendered)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary_path, self.path)
            temporary_path = None
        except OSError as exc:
            raise DocumentMemoryError(f"cannot atomically write memory document: {exc}") from exc
        finally:
            if temporary_path is not None:
                try:
                    os.unlink(temporary_path)
                except OSError:
                    pass
