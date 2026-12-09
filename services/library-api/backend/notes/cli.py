"""Public chat-oriented notes CLI; no model calls and no Web server required."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sqlite3
import sys
import uuid
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from backend.evolution.store import SQLiteStore
from .service import NoteError, NotesService, STATES, TYPES

FRONTMATTER_RE = re.compile(r"^\ufeff?---[ \t]*\r?\n(?:(.*?)\r?\n)?---[ \t]*(?:\r?\n|$)", re.DOTALL)
DOC_TYPE_TO_NOTE_TYPE = {
    "paper": "paper",
    "idea": "idea",
    "discussion": "discussion",
    "knowledge": "knowledge",
    "synthesis": "synthesis",
    "topic": "synthesis",
    "meeting": "discussion",
    "daily_log": "discussion",
    "reference": "discussion",
}


def _unquote_scalar(raw: str) -> str | None:
    value = raw.strip()
    if not value or value.lower() in {"null", "~"}:
        return None
    if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
        try:
            decoded = json.loads(value)
            return decoded if isinstance(decoded, str) else str(decoded)
        except json.JSONDecodeError:
            return value[1:-1]
    if len(value) >= 2 and value[0] == "'" and value[-1] == "'":
        return value[1:-1].replace("''", "'")
    return value


def _parse_flow_list(raw: str) -> list[str]:
    inner = raw.strip()[1:-1].strip()
    if not inner:
        return []
    items: list[str] = []
    buf: list[str] = []
    quote: str | None = None
    escaped = False
    for ch in inner:
        if escaped:
            buf.append(ch)
            escaped = False
            continue
        if quote == '"' and ch == "\\":
            buf.append(ch)
            escaped = True
            continue
        if quote:
            buf.append(ch)
            if ch == quote:
                quote = None
            continue
        if ch in ('"', "'"):
            quote = ch
            buf.append(ch)
        elif ch == ",":
            parsed = _unquote_scalar("".join(buf))
            if parsed:
                items.append(parsed)
            buf = []
        else:
            buf.append(ch)
    parsed = _unquote_scalar("".join(buf))
    if parsed:
        items.append(parsed)
    return items


def _parse_frontmatter(text: str) -> tuple[dict[str, object], str]:
    match = FRONTMATTER_RE.match(text)
    if not match:
        return {}, text
    block = match.group(1) or ""
    body_without_fm = text[match.end():]
    data: dict[str, object] = {}
    lines = block.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i]
        key_match = re.match(r"^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:[ \t]*(.*)$", line)
        if not key_match:
            i += 1
            continue
        key, rest = key_match.group(1), key_match.group(2).strip()
        i += 1
        if rest in {">", ">-", ">+", "|", "|-", "|+"}:
            folded = rest.startswith(">")
            chunks: list[str] = []
            while i < len(lines) and (not lines[i].strip() or lines[i][0] in (" ", "\t")):
                chunks.append(lines[i].strip())
                i += 1
            joined = (" ".join(c for c in chunks if c) if folded else "\n".join(chunks)).strip()
            data[key] = joined or None
        elif rest.startswith("[") and rest.endswith("]"):
            data[key] = _parse_flow_list(rest)
        elif rest == "":
            items: list[str] = []
            while i < len(lines):
                sub = lines[i]
                if not sub.strip():
                    i += 1
                    continue
                item_match = re.match(r"^[ \t]+-[ \t]+(.*)$", sub)
                if item_match:
                    parsed = _unquote_scalar(item_match.group(1))
                    if parsed:
                        items.append(parsed)
                    i += 1
                    continue
                if sub[0] in (" ", "\t"):
                    i += 1
                    continue
                break
            data[key] = items if items else None
        else:
            data[key] = _unquote_scalar(rest)
    return data, body_without_fm


def _meta_list(meta: dict[str, object], key: str) -> list[str]:
    value = meta.get(key)
    if isinstance(value, list):
        return [str(x).strip() for x in value if isinstance(x, str) and x.strip()]
    if isinstance(value, str) and value.strip():
        return [value.strip()]
    return []


def configure(subparsers) -> None:
    parser = subparsers.add_parser("notes", help="Maintain research notes through Codex chat; no model calls")
    parser.add_argument("--notes-dir", type=Path, help="Reading views and export directory")
    sub = parser.add_subparsers(dest="notes_command", required=True)
    for command in ("list", "search"):
        item = sub.add_parser(command)
        item.add_argument("--query", default="")
        item.add_argument("--type", choices=TYPES)
        item.add_argument("--state", choices=STATES)
        item.add_argument("--topic")
        item.add_argument("--project")
        item.add_argument("--tag")
        item.add_argument("--paper-id")
        item.add_argument("--deleted", choices=("active", "trash", "all"), default="active")
        item.add_argument("--limit", type=int, default=20)
        item.add_argument("--offset", type=int, default=0)
    for command in ("create", "update", "append", "delete", "restore"):
        item = sub.add_parser(command)
        if command != "create":
            item.add_argument("note_id")
            item.add_argument("--revision", type=int, required=True, help="Expected CURRENT revision")
        if command in {"create", "update", "append"}:
            item.add_argument("--file", required=True, help="JSON fields for create/update; plain Markdown for append; '-' reads stdin")
        if command == "create":
            item.add_argument("--source-key", help="Unique source identity for imports")
        if command == "restore":
            item.add_argument("--from-revision", type=int, help="Restore historical content; omission restores from trash")
        item.add_argument("--request-id", help="Stable operation ID; reuse it for retries")
        item.add_argument("--reason", default=f"{command} requested through Codex")
    show = sub.add_parser("show")
    show.add_argument("note_id")
    show.add_argument("--revision", type=int)
    read = sub.add_parser("read", help="Read note content for an application without regenerating Markdown views")
    read.add_argument("note_ids", nargs="+")
    read.add_argument("--revision", type=int)
    read.add_argument("--max-chars", type=int, help="Return at most this many body characters per note")
    history = sub.add_parser("history")
    history.add_argument("note_id")
    sub.add_parser("overview")
    sub.add_parser("doctor")
    sub.add_parser("rebuild")
    export = sub.add_parser("export", help="Notes-only backup with all revisions and Markdown reading copy")
    export.add_argument("--output", type=Path, help="New directory; existing directories are never overwritten")
    restore = sub.add_parser("import-bundle", help="Preview by default; --apply restores nonconflicting notes")
    restore.add_argument("--file", type=Path, required=True)
    restore.add_argument("--apply", action="store_true")
    capture = sub.add_parser("import-markdown", help="Preview/capture a source Markdown file without moving it")
    capture.add_argument("--file", type=Path, required=True)
    capture.add_argument("--title")
    capture.add_argument("--type", choices=TYPES, default=None)
    capture.add_argument("--topic", action="append", default=[])
    capture.add_argument("--paper-id", action="append", default=[])
    capture.add_argument("--apply", action="store_true")
    capture.add_argument("--request-id")


def _read_file(value: str) -> str:
    return sys.stdin.read() if value == "-" else Path(value).expanduser().read_text(encoding="utf-8")


def execute(args, service: NotesService) -> dict:
    command = args.notes_command
    if command in {"list", "search"}:
        return service.search(args.query, **{key: getattr(args, key) for key in (
            "type", "state", "topic", "project", "tag", "paper_id", "deleted", "limit", "offset"
        )})
    if command == "read":
        if args.max_chars is not None and args.max_chars < 0:
            raise NoteError("invalid_input", "max-chars must be non-negative")
        items = []
        for note_id in args.note_ids:
            note = service.get(note_id, args.revision)
            body = note["body"]
            excerpt = body[:args.max_chars]
            items.append({key: note[key] for key in ("note_id", "revision", "title", "sources")} |
                         {"body": excerpt, "truncated": len(excerpt) < len(body)})
        return {"items": items}
    if command == "show":
        return service.show(args.note_id, args.revision)
    if command == "history":
        return {"items": service.history(args.note_id)}
    if command in {"overview", "doctor", "rebuild"}:
        return getattr(service, command)()
    if command == "create":
        return service.create(json.loads(_read_file(args.file)), request_id=args.request_id,
                              source_key=args.source_key, reason=args.reason)
    if command in {"update", "append", "delete", "restore"}:
        kwargs = {"request_id": args.request_id, "reason": args.reason}
        if command == "update":
            kwargs["fields"] = json.loads(_read_file(args.file))
        elif command == "append":
            kwargs["append"] = _read_file(args.file)
        elif command == "delete":
            kwargs["delete"] = True
        elif args.from_revision is not None:
            kwargs["restore_revision"] = args.from_revision
        else:
            kwargs["undelete"] = True
        return service.change(args.note_id, args.revision, **kwargs)
    if command == "export":
        stamp = datetime.now(ZoneInfo("Asia/Shanghai")).strftime("%Y%m%d-%H%M%S-%f")
        output = args.output or service.notes_dir / "exports" / f"{stamp}-{uuid.uuid4().hex[:8]}"
        return service.export_bundle(output)
    if command == "import-bundle":
        return service.import_bundle(args.file, apply=args.apply)
    if command == "import-markdown":
        path = args.file.expanduser().resolve()
        body = path.read_text(encoding="utf-8")
        content_hash = hashlib.sha256(body.encode("utf-8")).hexdigest()
        source_key = "file:" + str(path)
        current = service.find_source(source_key)
        if current:
            same = current["origin"].get("source_sha256") == content_hash
            return {"applied": False, "status": "already_imported" if same else "source_changed_review_required",
                    "note_id": current["note_id"], "revision": current["revision"],
                    "path": str(service.views / f"{current['note_id']}.md"), "source_path": str(path)}
        meta, content_body = _parse_frontmatter(body)
        lines = content_body.splitlines()
        meta_title = " ".join(meta.get("title").split()) if isinstance(meta.get("title"), str) else ""
        title = (
            args.title
            or meta_title
            or next((x.lstrip("# ").strip() for x in lines if x.strip()), path.stem)
        )[:100]
        raw_type = meta.get("type") if isinstance(meta.get("type"), str) else ""
        note_type = args.type or DOC_TYPE_TO_NOTE_TYPE.get(raw_type.strip().lower(), "discussion")
        meta_summary = meta.get("retrieval_summary") or meta.get("summary")
        summary = meta_summary.strip() if isinstance(meta_summary, str) else ""
        topics = list(dict.fromkeys([*args.topic, *_meta_list(meta, "topics")]))
        tags = list(dict.fromkeys(_meta_list(meta, "tags")))
        paper_ids = list(dict.fromkeys(args.paper_id))
        yaml_paper_id = meta.get("paper_id") if isinstance(meta.get("paper_id"), str) else ""
        if yaml_paper_id and yaml_paper_id not in paper_ids and service.store.get_paper(yaml_paper_id) is not None:
            paper_ids.append(yaml_paper_id)
        fields = {
            "title": title,
            "summary": summary,
            "body": body,
            "type": note_type,
            "state": "draft",
            "topics": topics,
            "tags": tags,
            "paper_ids": paper_ids,
            "sources": [{"kind": "file", "path": str(path), "label": path.name}],
            "authorship": "imported",
            "origin": {"channel": "file_import", "source_sha256": content_hash},
        }
        if not args.apply:
            return {"applied": False, "status": "preview", "source_key": source_key, "fields": fields}
        return {"applied": True, **service.create(fields, request_id=args.request_id, source_key=source_key,
                                                  reason=f"Imported from {path}")}
    raise NoteError("invalid_command", command)


def run(args, root: Path, default_db: Path) -> None:
    # A custom test/restore database must never overwrite the main reading views.
    notes_dir = args.notes_dir or (
        root / "data" / "user" / "notes" if args.db.resolve() == default_db.resolve()
        else args.db.expanduser().resolve().parent / "notes"
    )
    try:
        with SQLiteStore(args.db) as store:
            result = execute(args, NotesService(store, notes_dir))
        print(json.dumps({"ok": True, "data": result, "error": None}, ensure_ascii=False))
    except (ValueError, OSError, sqlite3.Error) as exc:
        print(json.dumps({"ok": False, "data": None,
                          "error": {"code": getattr(exc, "code", "notes_error"), "message": str(exc)}}, ensure_ascii=False))
        raise SystemExit(2)
