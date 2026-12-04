"""Application-owned note persistence and rebuildable Markdown reading views.

The existing SQLiteStore owns the connection. Only this module owns the new
note tables; no paper, feedback, memory, or document rows are mutated here.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from backend.evolution.store import SQLiteStore


SCHEMA = """
CREATE TABLE IF NOT EXISTS research_notes (
    note_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    source_key TEXT UNIQUE,
    payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS research_note_revisions (
    note_id TEXT NOT NULL REFERENCES research_notes(note_id),
    revision INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    reason TEXT NOT NULL,
    PRIMARY KEY (note_id, revision)
);
CREATE TABLE IF NOT EXISTS research_note_requests (
    request_id TEXT PRIMARY KEY,
    input_hash TEXT NOT NULL,
    note_id TEXT NOT NULL REFERENCES research_notes(note_id),
    revision INTEGER NOT NULL
);
"""

TYPES = ("idea", "discussion", "knowledge", "paper", "synthesis")
STATES = ("inbox", "draft", "organized", "archived")
IDEA_STAGES = ("", "evaluate", "validate", "experiment", "supported", "paused", "refuted")
EVIDENCE = ("unreviewed", "supported", "disputed", "refuted")
RELATIONS = ("related", "derived_from", "explains", "supports", "questions", "applies_to")
TYPE_LABELS = dict(zip(TYPES, ("研究想法", "讨论记录", "知识点", "论文笔记", "主题综述")))
STATE_LABELS = dict(zip(STATES, ("收件箱", "草稿", "已整理", "归档")))
ID_PATTERN = re.compile(r"note-[0-9a-f]{32}\Z")
EDITABLE = {
    "title", "summary", "body", "type", "state", "topics", "projects", "tags",
    "paper_ids", "sources", "relations", "idea_stage", "evidence_status",
    "origin", "authorship", "favorite", "pinned",
}


class NoteError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def _hash(value: Any) -> str:
    return hashlib.sha256(_json(value).encode("utf-8")).hexdigest()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _id(value: str) -> str:
    if not isinstance(value, str) or not ID_PATTERN.fullmatch(value):
        raise NoteError("invalid_id", "Use the complete note_id returned by search/show")
    return value


def _positive(value: Any) -> bool:
    return type(value) is int and value > 0


def _strings(value: Any, field: str) -> list[str]:
    if not isinstance(value, list) or any(not isinstance(x, str) or not x.strip() for x in value):
        raise NoteError("invalid_input", f"{field} must be a list of nonempty strings")
    return list(dict.fromkeys(x.strip() for x in value))


def _atomic_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if temporary and temporary.exists():
            temporary.unlink()


def _label(text: str) -> str:
    return str(text).replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]").replace("\n", " ")


def _link(label: str, target: str | Path) -> str:
    # Angle brackets preserve spaces; encoded delimiters cannot terminate links.
    href = str(target).replace("<", "%3C").replace(">", "%3E").replace("\n", "%0A")
    return f"[{_label(label)}](<{href}>)"


class NotesService:
    def __init__(self, store: SQLiteStore, notes_dir: str | Path):
        self.store = store
        self.connection = store.connection
        self.library_root = Path(__file__).resolve().parents[3]
        self.notes_dir = Path(notes_dir).expanduser().resolve()
        self.views = self.notes_dir / "views"
        self.connection.executescript(SCHEMA)

    @contextmanager
    def _transaction(self):
        self.connection.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.connection.commit()
        except BaseException:
            self.connection.rollback()
            raise

    def _all(self) -> list[dict]:
        return [json.loads(row[0]) for row in self.connection.execute(
            "SELECT payload_json FROM research_notes ORDER BY note_id"
        )]

    def get(self, note_id: str, revision: int | None = None) -> dict:
        note_id = _id(note_id)
        if revision is None:
            row = self.connection.execute(
                "SELECT payload_json FROM research_notes WHERE note_id = ?", (note_id,)
            ).fetchone()
        else:
            if not _positive(revision):
                raise NoteError("invalid_revision", "revision must be a positive integer")
            row = self.connection.execute(
                "SELECT payload_json FROM research_note_revisions WHERE note_id = ? AND revision = ?",
                (note_id, revision),
            ).fetchone()
        if row is None:
            raise NoteError("not_found", f"Note or revision not found: {note_id}")
        return json.loads(row[0])

    def show(self, note_id: str, revision: int | None = None) -> dict:
        note = self.get(note_id, revision)
        result = {"note": note, "backlinks": self.backlinks(note_id), "source_issues": self.source_issues(note)}
        try:
            if revision is None:
                self.rebuild()
                path = self.views / f"{note_id}.md"
            else:
                path = self.views / "history" / note_id / f"r{revision}.md"
                _atomic_text(path, self.render_note(note))
            result["path"] = str(path)
        except OSError as exc:
            result.update(path=None, view_error=str(exc))
        return result

    def find_source(self, source_key: str) -> dict | None:
        row = self.connection.execute("SELECT note_id FROM research_notes WHERE source_key = ?", (source_key,)).fetchone()
        return self.get(row[0]) if row else None

    def _validate(self, note: dict, *, check_targets: bool = True) -> dict:
        for field in ("title", "summary", "body", "authorship"):
            if not isinstance(note.get(field), str):
                raise NoteError("invalid_input", f"{field} must be text")
        if not note["title"].strip() or "\n" in note["title"] or "\r" in note["title"]:
            raise NoteError("invalid_input", "title must be a nonempty single line")
        if not note["body"].strip():
            raise NoteError("invalid_input", "body must not be empty")
        for field, choices in (("type", TYPES), ("state", STATES), ("idea_stage", IDEA_STAGES),
                               ("evidence_status", EVIDENCE)):
            if note.get(field) not in choices:
                raise NoteError("invalid_input", f"{field} must be one of {choices}")
        if note["type"] != "idea" and note["idea_stage"]:
            raise NoteError("invalid_input", "idea_stage is only for research ideas")
        for field in ("topics", "projects", "tags", "paper_ids"):
            note[field] = _strings(note.get(field), field)
        if any(type(note.get(key)) is not bool for key in ("favorite", "pinned")):
            raise NoteError("invalid_input", "favorite and pinned must be booleans")
        if not isinstance(note.get("origin"), dict):
            raise NoteError("invalid_input", "origin must be an object")
        if not isinstance(note.get("relations"), list) or not isinstance(note.get("sources"), list):
            raise NoteError("invalid_input", "sources and relations must be lists")
        for ref in note["relations"]:
            if not isinstance(ref, dict) or ref.get("kind") not in RELATIONS:
                raise NoteError("invalid_relation", f"relation kind must be one of {RELATIONS}")
            target = _id(ref.get("note_id"))
            if target == note.get("note_id"):
                raise NoteError("invalid_relation", "A note cannot link to itself")
            if "revision" in ref and not _positive(ref["revision"]):
                raise NoteError("invalid_revision", "relation revision must be positive")
            if check_targets:
                self.get(target, ref.get("revision"))
        for ref in note["sources"]:
            if not isinstance(ref, dict) or ref.get("kind") not in {
                "paper", "chat", "file", "url", "experience", "note"
            }:
                raise NoteError("invalid_source", "Source kind is paper/chat/file/url/experience/note")
            if ref["kind"] == "note":
                _id(ref.get("note_id"))
                if ref["note_id"] == note.get("note_id"):
                    raise NoteError("invalid_source", "A note cannot cite itself")
                if not _positive(ref.get("revision")):
                    raise NoteError("invalid_source", "Note sources require a pinned revision")
                if check_targets:
                    self.get(ref["note_id"], ref["revision"])
            if ref["kind"] == "paper":
                if not isinstance(ref.get("paper_id"), str) or not ref["paper_id"]:
                    raise NoteError("invalid_source", "Paper sources require paper_id")
                if check_targets:
                    self._validate_paper_source(ref)
            if ref["kind"] == "url" and not re.match(r"^https?://[^\s<>]+$", str(ref.get("url", ""))):
                raise NoteError("invalid_source", "Web sources require an http(s) URL")
            if ref["kind"] == "file" and not Path(str(ref.get("path", ""))).is_absolute():
                raise NoteError("invalid_source", "File sources require an absolute path")
        if check_targets:
            for paper_id in note["paper_ids"]:
                if self.store.get_paper(paper_id) is None:
                    raise NoteError("unknown_paper", f"Unknown paper_id: {paper_id}")
        return note

    def _validate_snapshot(self, note: dict) -> None:
        if not isinstance(note, dict):
            raise ValueError("Snapshot must be an object")
        _id(note.get("note_id"))
        if not _positive(note.get("revision")):
            raise ValueError("Invalid revision")
        if set(note) != EDITABLE | {"note_id", "revision", "created_at", "updated_at", "deleted_at"}:
            raise ValueError("Unexpected snapshot fields")
        for field in ("created_at", "updated_at", "deleted_at"):
            if field == "deleted_at" and note[field] is None:
                continue
            timestamp = datetime.fromisoformat(note[field])
            if timestamp.tzinfo is None:
                raise ValueError("Snapshot times must contain timezone information")
        self._validate(note, check_targets=False)

    def _validate_paper_source(self, ref: dict) -> None:
        if self.store.get_paper(ref["paper_id"]) is None:
            raise NoteError("unknown_paper", f"Unknown paper_id: {ref['paper_id']}")
        pages = [ref.get("page_start"), ref.get("page_end")]
        if any(x is not None and not _positive(x) for x in pages):
            raise NoteError("invalid_source", "Page numbers must be positive integers")
        if pages[1] is not None and (pages[0] is None or pages[1] < pages[0]):
            raise NoteError("invalid_source", "Invalid page range")
        if ref.get("chunk_id") or any(pages) or ref.get("quote"):
            chunks = self.store.list_document_chunks(ref["paper_id"], limit=100_000)
            matches = [x for x in chunks if not ref.get("chunk_id") or x["chunk_id"] == ref["chunk_id"]]
            if ref.get("chunk_id") and not matches:
                raise NoteError("invalid_source", "chunk_id does not belong to this paper")
            if any(pages) and not any(
                x.get("page_start") is not None and x["page_start"] <= pages[0]
                and (x.get("page_end") or x["page_start"]) >= (pages[1] or pages[0])
                for x in matches
            ):
                raise NoteError("invalid_source", "Page range is not backed by local extraction")
            if ref.get("quote"):
                quote = " ".join(str(ref["quote"]).split())
                if not any(quote in " ".join(x["content"].split()) for x in matches):
                    raise NoteError("invalid_source", "Paper quotation does not match the local source")
        if ref.get("artifact_sha256"):
            artifact = self.store.get_document_artifact(ref["paper_id"]) or {}
            if artifact.get("sha256") != ref["artifact_sha256"]:
                raise NoteError("stale_source", "Paper artifact changed; review the citation")

    def _replay(self, request_id: str | None, fingerprint: str) -> dict | None:
        if request_id is None:
            return None
        if not isinstance(request_id, str) or not request_id.strip():
            raise NoteError("invalid_input", "request_id must be nonempty text")
        row = self.connection.execute(
            "SELECT * FROM research_note_requests WHERE request_id = ?", (request_id,)
        ).fetchone()
        if row is None:
            return None
        if row["input_hash"] != fingerprint:
            raise NoteError("request_conflict", "request_id was already used for a different operation")
        return self.get(row["note_id"], row["revision"])

    def _record(self, note: dict, reason: str, request_id: str | None, fingerprint: str,
                *, source_key: str | None = None, new: bool = False) -> None:
        payload = _json(note)
        if new:
            self.connection.execute(
                "INSERT INTO research_notes VALUES (?, ?, ?, ?)",
                (note["note_id"], note["revision"], source_key, payload),
            )
        else:
            changed = self.connection.execute(
                "UPDATE research_notes SET revision = ?, payload_json = ? WHERE note_id = ? AND revision = ?",
                (note["revision"], payload, note["note_id"], note["revision"] - 1),
            ).rowcount
            if changed != 1:
                raise NoteError("revision_conflict", "Note changed; read it again before editing")
        self.connection.execute(
            "INSERT INTO research_note_revisions VALUES (?, ?, ?, ?)",
            (note["note_id"], note["revision"], payload, reason),
        )
        if request_id:
            self.connection.execute(
                "INSERT INTO research_note_requests VALUES (?, ?, ?, ?)",
                (request_id, fingerprint, note["note_id"], note["revision"]),
            )

    def _receipt(self, note: dict, *, replayed: bool = False) -> dict:
        result = {"note": note, "saved": True, "replayed": replayed,
                  "current_revision": self.get(note["note_id"])["revision"]}
        try:
            result.update(self.rebuild())
            result["path"] = str(self.views / f"{note['note_id']}.md")
        except OSError as exc:
            # The canonical commit is already durable. Never report a false rollback.
            result["view_error"] = str(exc)
            result["path"] = None
        return result

    def create(self, fields: dict, *, request_id: str | None = None,
               source_key: str | None = None, reason: str = "created from chat") -> dict:
        if not isinstance(fields, dict) or set(fields) - EDITABLE:
            raise NoteError("invalid_input", f"Editable fields: {sorted(EDITABLE)}")
        if source_key is not None and (not isinstance(source_key, str) or not source_key.strip()):
            raise NoteError("invalid_input", "source_key must be nonempty text")
        fingerprint = _hash(["create", fields, source_key])
        replayed = False
        with self._transaction():
            note = self._replay(request_id, fingerprint)
            if note is not None:
                replayed = True
            else:
                if source_key and self.connection.execute(
                    "SELECT 1 FROM research_notes WHERE source_key = ?", (source_key,)
                ).fetchone():
                    raise NoteError("duplicate_source", "Source already imported; find and update that note")
                now = _now()
                note = {
                    "note_id": "note-" + uuid.uuid4().hex, "revision": 1,
                    "created_at": now, "updated_at": now, "deleted_at": None,
                    "title": "", "summary": "", "body": "", "type": "discussion", "state": "inbox",
                    "topics": [], "projects": [], "tags": [], "paper_ids": [], "sources": [],
                    "relations": [], "idea_stage": "", "evidence_status": "unreviewed",
                    "origin": {"channel": "codex", "capture": "visible_context_summary"},
                    "authorship": "codex_assisted", "favorite": False, "pinned": False,
                    **fields,
                }
                if not note["title"] and isinstance(note["body"], str):
                    note["title"] = next((line.lstrip("# ")[:80] for line in note["body"].splitlines() if line.strip()), "")
                self._validate(note)
                self._record(note, reason, request_id, fingerprint, source_key=source_key, new=True)
        return self._receipt(note, replayed=replayed)

    def change(self, note_id: str, expected_revision: int, *, fields: dict | None = None,
               append: str | None = None, delete: bool = False, restore_revision: int | None = None,
               undelete: bool = False, request_id: str | None = None, reason: str = "updated from chat") -> dict:
        _id(note_id)
        if not _positive(expected_revision):
            raise NoteError("invalid_revision", "expected_revision is required")
        fields = fields if fields is not None else {}
        if not isinstance(fields, dict) or set(fields) - EDITABLE:
            raise NoteError("invalid_input", f"Editable fields: {sorted(EDITABLE)}")
        if sum((bool(fields), append is not None, delete, restore_revision is not None, undelete)) != 1:
            raise NoteError("invalid_input", "Choose one change operation")
        fingerprint = _hash(["change", note_id, expected_revision, fields, append, delete, restore_revision, undelete])
        replayed = False
        with self._transaction():
            note = self._replay(request_id, fingerprint)
            if note is not None:
                replayed = True
            else:
                current = self.get(note_id)
                if current["revision"] != expected_revision:
                    raise NoteError("revision_conflict", f"Expected r{expected_revision}; current r{current['revision']}")
                if current["deleted_at"] and not (undelete or restore_revision is not None):
                    raise NoteError("deleted", "Restore this note before editing")
                note = {**current, **fields}
                if append is not None:
                    if not isinstance(append, str) or not append.strip():
                        raise NoteError("invalid_input", "Appended content must not be empty")
                    note["body"] = current["body"].rstrip() + "\n\n" + append.strip() + "\n"
                if restore_revision is not None:
                    old = self.get(note_id, restore_revision)
                    note.update({key: old[key] for key in EDITABLE})
                    note["deleted_at"] = None
                if undelete:
                    note["deleted_at"] = None
                if delete:
                    note["deleted_at"] = _now()
                # Unchanged old citations can survive source cleanup. Only new/changed
                # reference fields must resolve against the current corpus.
                self._validate(note, check_targets=False)
                if any(key in fields for key in ("sources", "relations", "paper_ids")):
                    self._validate(note)
                note["updated_at"] = _now()
                note["revision"] = current["revision"] + 1
                self._record(note, reason, request_id, fingerprint)
        return self._receipt(note, replayed=replayed)

    def history(self, note_id: str) -> list[dict]:
        self.get(note_id)
        return [{"revision": row["revision"], "reason": row["reason"],
                 "updated_at": json.loads(row["payload_json"])["updated_at"]}
                for row in self.connection.execute(
                    "SELECT * FROM research_note_revisions WHERE note_id = ? ORDER BY revision DESC", (note_id,)
                )]

    def backlinks(self, note_id: str) -> list[dict]:
        self.get(note_id)
        return self._incoming(self._all()).get(note_id, [])

    @staticmethod
    def _incoming(notes: list[dict]) -> dict[str, list[dict]]:
        result: dict[str, list[dict]] = {}
        for note in notes:
            targets = {ref["note_id"] for ref in note["relations"] + note["sources"] if ref.get("note_id")}
            for target in targets:
                result.setdefault(target, []).append({"note_id": note["note_id"], "title": note["title"],
                                                      "deleted": bool(note["deleted_at"])})
        return result

    def search(self, query: str = "", *, type: str | None = None, state: str | None = None,
               topic: str | None = None, project: str | None = None, tag: str | None = None,
               paper_id: str | None = None, deleted: str = "active", limit: int = 20,
               offset: int = 0) -> dict:
        if deleted not in {"active", "trash", "all"}:
            raise NoteError("invalid_input", "deleted must be active/trash/all")
        if type is not None and type not in TYPES or state is not None and state not in STATES:
            raise NoteError("invalid_input", "Unknown type or state")
        terms = query.casefold().split()
        results = []
        for note in self._all():
            if deleted != "all" and bool(note["deleted_at"]) != (deleted == "trash"):
                continue
            if type and note["type"] != type or state and note["state"] != state:
                continue
            if any(value and value not in note[field] for field, value in (
                ("topics", topic), ("projects", project), ("tags", tag), ("paper_ids", paper_id)
            )):
                continue
            weighted = [(note["title"], 6), (note["summary"], 3), (note["body"], 1),
                        (" ".join(note["topics"] + note["projects"] + note["tags"]), 4)]
            if not all(any(term in value.casefold() for value, _ in weighted) for term in terms):
                continue
            score = sum(weight for term in terms for value, weight in weighted if term in value.casefold())
            text = note["body"]
            positions = [text.casefold().find(term) for term in terms if term in text.casefold()]
            start = max(0, min(positions, default=0) - 45)
            item = {key: note[key] for key in (
                "note_id", "revision", "title", "summary", "type", "state", "topics", "projects", "tags",
                "paper_ids", "idea_stage", "updated_at", "deleted_at", "favorite", "pinned"
            )}
            item.update(score=score, snippet=text[start:start + 200], path=str(self.views / f"{note['note_id']}.md"))
            results.append(item)
        results.sort(key=lambda x: (x["score"], x["pinned"], x["updated_at"]), reverse=True)
        offset = max(0, offset)
        limit = max(1, min(100, limit))
        return {"items": results[offset:offset + limit], "total": len(results), "offset": offset, "limit": limit,
                "search_mode": "literal_terms_all", "index_path": str(self.views / "index.md")}

    def overview(self) -> dict:
        notes = self._all()
        active = [x for x in notes if not x["deleted_at"]]
        return {"total": len(active), "trash": len(notes) - len(active),
                "types": {kind: sum(x["type"] == kind for x in active) for kind in TYPES},
                "states": {state: sum(x["state"] == state for x in active) for state in STATES},
                **{field: sorted({value for x in active for value in x[field]}) for field in ("topics", "projects", "tags")},
                "index_path": str(self.views / "index.md")}

    def source_issues(self, note: dict) -> list[str]:
        issues = []
        for ref in note["sources"]:
            if ref["kind"] == "file" and not Path(ref["path"]).is_file():
                issues.append(f"Source file unavailable: {ref['path']}")
            if ref["kind"] == "paper":
                try:
                    self._validate_paper_source(ref)
                except NoteError as exc:
                    issues.append(str(exc))
                paths = self._paper_paths(ref["paper_id"])
                if not paths.get("pdf_path"):
                    issues.append(f"Local paper PDF unavailable: {ref['paper_id']}")
            if ref["kind"] == "note":
                try:
                    self.get(ref["note_id"], ref["revision"])
                except NoteError as exc:
                    issues.append(str(exc))
        for ref in note["relations"]:
            try:
                target = self.get(ref["note_id"], ref.get("revision"))
                if target["deleted_at"]:
                    issues.append(f"Related note is in trash: {ref['note_id']}")
            except NoteError as exc:
                issues.append(str(exc))
        return list(dict.fromkeys(issues))

    def _paper_paths(self, paper_id: str) -> dict[str, Path]:
        artifact = self.store.get_document_artifact(paper_id) or {}
        paper = self.store.get_paper(paper_id)
        paths = {}
        for field, value in (("pdf_path", artifact.get("pdf_path") or (paper.path if paper else None)),
                             ("markdown_path", artifact.get("markdown_path"))):
            if value:
                path = Path(value).expanduser()
                if not path.is_absolute():
                    path = self.library_root / path
                if path.is_file():
                    paths[field] = path.resolve()
        return paths

    def render_note(self, note: dict, root: Path | None = None, *, incoming: list[dict] | None = None) -> str:
        root = root or self.views
        timestamp = datetime.fromisoformat(note["updated_at"]).astimezone(ZoneInfo("Asia/Shanghai")).strftime("%Y-%m-%d %H:%M")
        meta = f"{TYPE_LABELS[note['type']]} · {STATE_LABELS[note['state']]} · 更新于 {timestamp}（北京时间） · r{note['revision']}"
        lines = ["<!-- Generated reading view; edit through the research-notes skill/CLI. -->", f"# {note['title']}", "", meta, ""]
        if note["deleted_at"]:
            lines += ["> 已移入回收站。正文与历史版本仍保留。", ""]
        if note["summary"]:
            lines += ["> " + note["summary"].replace("\n", "\n> "), ""]
        for label, field in (("主题", "topics"), ("项目", "projects"), ("标签", "tags")):
            if note[field]:
                lines += [f"{label}：{' / '.join(note[field])}", ""]
        lines += [note["body"].strip(), ""]
        if note["relations"]:
            lines += ["## 关联笔记", ""]
            for ref in note["relations"]:
                try:
                    target = self.get(ref["note_id"], ref.get("revision"))
                    title = target["title"] + ("（回收站）" if target["deleted_at"] else "")
                except NoteError:
                    title = "关联笔记暂不可用"
                suffix = f"（引用 r{ref['revision']}）" if ref.get("revision") else ""
                path = (root / "history" / ref["note_id"] / f"r{ref['revision']}.md"
                        if ref.get("revision") else root / (ref["note_id"] + ".md"))
                lines.append(f"- {_link(title, path)} · {ref['kind']}{suffix}")
            lines.append("")
        if note["paper_ids"] or note["sources"]:
            lines += ["## 来源与关联材料", ""]
            for paper_id in note["paper_ids"]:
                paper = self.store.get_paper(paper_id)
                lines.append(f"- 关联论文：{_label(paper.title if paper else paper_id)}（paper_id={_label(paper_id)}）")
            for number, ref in enumerate(note["sources"], 1):
                text = _label(ref.get("label") or ref["kind"])
                if ref["kind"] == "url":
                    text = _link(ref.get("label", ref["url"]), ref["url"])
                elif ref["kind"] == "file":
                    text = _link(ref.get("label", Path(ref["path"]).name), ref["path"])
                elif ref["kind"] == "note":
                    text = _link(ref.get("label", "笔记来源"), root / "history" / ref["note_id"] / f"r{ref['revision']}.md") + f" · r{ref['revision']}"
                elif ref["kind"] == "paper":
                    paper_id = ref["paper_id"]
                    paths = self._paper_paths(paper_id)
                    text += f" · paper_id={_label(paper_id)}"
                    if ref.get("chunk_id"):
                        text += f" · chunk_id={_label(ref['chunk_id'])}"
                    if ref.get("page_start"):
                        text += f" · p.{ref['page_start']}" + (f"–{ref['page_end']}" if ref.get("page_end") else "")
                    else:
                        text += " · 未提供页码定位"
                    if paths.get("markdown_path"):
                        text += " · " + _link("本地正文", paths["markdown_path"])
                    if paths.get("pdf_path"):
                        text += " · " + _link("PDF", paths["pdf_path"])
                lines.append(f"- [S{number}] {text}")
                if ref.get("quote"):
                    lines.append("  > " + str(ref["quote"]).replace("\n", "\n  > "))
            lines.append("")
        issues = self.source_issues(note)
        if issues:
            lines += ["## 材料状态", "", *[f"- {_label(x)}" for x in issues], ""]
        if incoming:
            lines += ["## 引用这篇笔记的记录", ""]
            for ref in incoming:
                label = ref["title"] + ("（回收站）" if ref["deleted"] else "")
                lines.append("- " + _link(label, root / f"{ref['note_id']}.md"))
            lines.append("")
        lines += ["---", "", _link("返回笔记目录", root / "index.md"), "",
                  f"<!-- note_id={note['note_id']} revision={note['revision']} -->", ""]
        return "\n".join(lines)

    def _render_index(self, notes: list[dict], root: Path) -> str:
        active = [x for x in notes if not x["deleted_at"]]
        active.sort(key=lambda x: (x["pinned"], x["updated_at"]), reverse=True)
        lines = ["# 研究笔记", "", "通过 Codex 聊天记录、查找和整理；本目录是可重建的阅读视图。", "",
                 f"共 {len(active)} 篇笔记，另有 {len(notes) - len(active)} 篇在回收站。", ""]
        groups = [("收件箱", [x for x in active if x["state"] == "inbox"])]
        groups += [(TYPE_LABELS[kind], [x for x in active if x["type"] == kind and x["state"] != "inbox"]) for kind in TYPES]
        groups += [("回收站", [x for x in notes if x["deleted_at"]])]
        for title, members in groups:
            lines += [f"## {title}", ""]
            for note in members:
                topics = " / ".join(note["topics"])
                lines.append(f"- {_link(note['title'], root / (note['note_id'] + '.md'))} · {STATE_LABELS[note['state']]}" + (f" · {_label(topics)}" if topics else ""))
                if note["summary"]:
                    lines.append("  " + _label(note["summary"]))
            if not members:
                lines.append("暂无笔记。")
            lines.append("")
        return "\n".join(lines)

    def rebuild(self) -> dict:
        # Serialize projection generation with writers so an older process cannot
        # overwrite a more recent note projection after its own commit.
        with self._transaction():
            notes = self._all()
            incoming = self._incoming(notes)
            for note in notes:
                _atomic_text(self.views / f"{note['note_id']}.md", self.render_note(note, incoming=incoming.get(note["note_id"])))
            for row in self.connection.execute("SELECT payload_json FROM research_note_revisions"):
                snapshot = json.loads(row[0])
                path = self.views / "history" / snapshot["note_id"] / f"r{snapshot['revision']}.md"
                _atomic_text(path, self.render_note(snapshot))
            _atomic_text(self.views / "index.md", self._render_index(notes, self.views))
        return {"index_path": str(self.views / "index.md"), "view_count": len(notes)}

    def doctor(self) -> dict:
        issues = []
        notes = self._all()
        incoming = self._incoming(notes)
        for note in notes:
            for message in self.source_issues(note):
                issues.append({"note_id": note["note_id"], "message": message})
            path = self.views / f"{note['note_id']}.md"
            if not path.is_file() or path.read_text(encoding="utf-8") != self.render_note(note, incoming=incoming.get(note["note_id"])):
                issues.append({"note_id": note["note_id"], "message": "Reading view missing or outdated; run rebuild"})
            if len(self.history(note["note_id"])) != note["revision"]:
                issues.append({"note_id": note["note_id"], "message": "Revision history incomplete"})
            for rev in range(1, note["revision"] + 1):
                if not (self.views / "history" / note["note_id"] / f"r{rev}.md").is_file():
                    issues.append({"note_id": note["note_id"], "message": f"Reading snapshot r{rev} missing; run rebuild"})
        index = self.views / "index.md"
        if not index.is_file() or index.read_text(encoding="utf-8") != self._render_index(notes, self.views):
            issues.append({"message": "Reading index missing or outdated; run rebuild"})
        return {"ok": not issues, "issues": issues, **self.overview()}

    def export_bundle(self, output: Path) -> dict:
        output = output.expanduser().resolve()
        output.mkdir(parents=True, exist_ok=False)
        with self._transaction():
            notes = self._all()
            incoming = self._incoming(notes)
            histories = [dict(row) for row in self.connection.execute(
                "SELECT note_id, revision, payload_json, reason FROM research_note_revisions ORDER BY note_id, revision"
            )]
            source_keys = {row[0]: row[1] for row in self.connection.execute(
                "SELECT note_id, source_key FROM research_notes WHERE source_key IS NOT NULL"
            )}
            requests = [dict(row) for row in self.connection.execute("SELECT * FROM research_note_requests ORDER BY request_id")]
            data = {"notes": notes, "histories": histories, "source_keys": source_keys, "requests": requests}
            bundle = {"schema": "research-library.notes-backup.v1", "created_at": _now(), "sha256": _hash(data), "data": data}
            _atomic_text(output / "bundle.json", json.dumps(bundle, ensure_ascii=False, indent=2) + "\n")
            for note in notes:
                _atomic_text(output / f"{note['note_id']}.md", self.render_note(note, output, incoming=incoming.get(note["note_id"])))
            for item in histories:
                snapshot = json.loads(item["payload_json"])
                path = output / "history" / snapshot["note_id"] / f"r{snapshot['revision']}.md"
                _atomic_text(path, self.render_note(snapshot, output))
            _atomic_text(output / "index.md", self._render_index(notes, output))
        return {"directory": str(output), "bundle_path": str(output / "bundle.json"),
                "index_path": str(output / "index.md"), "note_count": len(notes), "revision_count": len(histories),
                "scope": "notes_and_revisions_only; linked paper/source files are not copied"}

    def import_bundle(self, path: Path, *, apply: bool = False) -> dict:
        bundle = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(bundle, dict) or bundle.get("schema") != "research-library.notes-backup.v1":
            raise NoteError("invalid_bundle", "Not a notes backup")
        data = bundle.get("data")
        if not isinstance(data, dict) or _hash(data) != bundle.get("sha256"):
            raise NoteError("invalid_bundle", "Backup checksum mismatch")
        try:
            notes = data["notes"]
            histories = data["histories"]
            requests = data["requests"]
            source_keys = data["source_keys"]
            ids = [_id(x["note_id"]) for x in notes]
            if len(set(ids)) != len(ids):
                raise ValueError("Duplicate note IDs")
            history_map = {}
            for item in histories:
                snapshot = json.loads(item["payload_json"])
                if snapshot["note_id"] != item["note_id"] or snapshot["revision"] != item["revision"]:
                    raise ValueError("Invalid revision identity")
                self._validate_snapshot(snapshot)
                if not isinstance(item["reason"], str):
                    raise ValueError("Revision reason must be text")
                key = (item["note_id"], item["revision"])
                if key in history_map or item["note_id"] not in ids:
                    raise ValueError("Duplicate or orphan revision")
                history_map[key] = snapshot
            for note in notes:
                self._validate_snapshot(note)
                if any((note["note_id"], rev) not in history_map for rev in range(1, note["revision"] + 1)):
                    raise ValueError("Incomplete revision history")
                if history_map[(note["note_id"], note["revision"])] != note:
                    raise ValueError("Latest revision differs from note")
                if sum(key[0] == note["note_id"] for key in history_map) != note["revision"]:
                    raise ValueError("Unexpected extra revisions")
            if set(source_keys) - set(ids) or len(set(source_keys.values())) != len(source_keys):
                raise ValueError("Invalid source key mapping")
            if len({x["request_id"] for x in requests}) != len(requests):
                raise ValueError("Duplicate request IDs")
            for item in requests:
                if (item["note_id"], item["revision"]) not in history_map:
                    raise ValueError("Request references absent revision")
                if not isinstance(item["request_id"], str) or not item["request_id"].strip():
                    raise ValueError("Invalid request ID")
                if not re.fullmatch(r"[0-9a-f]{64}", item["input_hash"]):
                    raise ValueError("Invalid request hash")
        except (KeyError, TypeError, ValueError) as exc:
            raise NoteError("invalid_bundle", str(exc)) from exc
        with self._transaction():
            conflicts, new, skipped = [], [], []
            for note in notes:
                row = self.connection.execute("SELECT * FROM research_notes WHERE note_id = ?", (note["note_id"],)).fetchone()
                if row:
                    same_history = self.history(note["note_id"])
                    if (json.loads(row["payload_json"]) != note or len(same_history) != note["revision"]
                            or row["source_key"] != source_keys.get(note["note_id"])):
                        conflicts.append(note["note_id"])
                    elif any(self.get(note["note_id"], rev) != history_map[(note["note_id"], rev)] for rev in range(1, note["revision"] + 1)):
                        conflicts.append(note["note_id"])
                    else:
                        skipped.append(note["note_id"])
                else:
                    new.append(note)
                source_key = source_keys.get(note["note_id"])
                if source_key:
                    owner = self.connection.execute("SELECT note_id FROM research_notes WHERE source_key = ?", (source_key,)).fetchone()
                    if owner and owner[0] != note["note_id"]:
                        conflicts.append(note["note_id"])
            for request in requests:
                old = self.connection.execute("SELECT * FROM research_note_requests WHERE request_id = ?", (request["request_id"],)).fetchone()
                if old and dict(old) != request:
                    conflicts.append(request["note_id"])
            result = {"applied": False, "new_count": len(new), "skipped_count": len(skipped),
                      "conflicts": sorted(set(conflicts)), "scope": "notes only; source files not restored"}
            if conflicts and apply:
                raise NoteError("import_conflict", "Import contains conflicts; existing notes were preserved")
            if apply:
                for note in new:
                    self.connection.execute("INSERT INTO research_notes VALUES (?, ?, ?, ?)",
                                            (note["note_id"], note["revision"], source_keys.get(note["note_id"]), _json(note)))
                new_ids = {x["note_id"] for x in new}
                for item in histories:
                    if item["note_id"] in new_ids:
                        self.connection.execute("INSERT INTO research_note_revisions VALUES (?, ?, ?, ?)",
                                                (item["note_id"], item["revision"], item["payload_json"], item["reason"]))
                for item in requests:
                    self.connection.execute("INSERT OR IGNORE INTO research_note_requests VALUES (?, ?, ?, ?)",
                                            (item["request_id"], item["input_hash"], item["note_id"], item["revision"]))
                result["applied"] = True
        if apply:
            try:
                result.update(self.rebuild())
            except OSError as exc:
                result["view_error"] = str(exc)
        return result
