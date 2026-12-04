"""Public chat-oriented notes CLI; no model calls and no Web server required."""
from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import sys
import uuid
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from backend.evolution.store import SQLiteStore
from .service import NoteError, NotesService, STATES, TYPES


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
    capture.add_argument("--type", choices=TYPES, default="discussion")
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
        lines = body.splitlines()
        title = args.title or next((x.lstrip("# ").strip() for x in lines if x.strip()), path.stem)[:100]
        fields = {"title": title, "body": body, "type": args.type, "state": "draft", "topics": args.topic,
                  "paper_ids": args.paper_id, "sources": [{"kind": "file", "path": str(path), "label": path.name}],
                  "authorship": "imported", "origin": {"channel": "file_import", "source_sha256": content_hash}}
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
