"""Archive old bulky auxiliary directories, retaining their original paths.

No database access, corpus relocation, retention cleanup, or network calls.
Preview is the default; local configuration binds writes to a volume UUID.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import stat
import subprocess
import sys
import time
import uuid

def _bootstrap_backend_path() -> Path:
    here = Path(__file__).resolve()
    for parent in here.parents:
        for candidate in (parent / "services" / "library-api", parent / "code"):
            if (candidate / "backend").is_dir():
                if str(candidate) not in sys.path:
                    sys.path.insert(0, str(candidate))
                return parent
    fallback = here.parents[1]
    if str(fallback) not in sys.path:
        sys.path.insert(0, str(fallback))
    return here.parents[2]


REPO_ROOT = _bootstrap_backend_path()

from backend.config import resolve_siling_home
from backend.core import atomic_write_json

ROOT = resolve_siling_home(REPO_ROOT)
SCOPES = ("data/tmp", "data/output/codex")


def save_json(path: Path, value: dict) -> None:
    atomic_write_json(path, value, indent=2, sort_keys=False, suffix=".writing")


def digest(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def copy_tree(source: Path, target: Path, entries: dict) -> None:
    """Copy bytes without copying source xattrs; the OS may add sidecars."""
    target.mkdir()
    for name in sorted(entries, key=lambda value: len(Path(value).parts)):
        if entries[name]["kind"] == "directory":
            (target / name).mkdir()
        else:
            with (source / name).open("rb") as reader, (target / name).open("xb") as writer:
                shutil.copyfileobj(reader, writer, length=1024 * 1024)
                writer.flush()
                os.fsync(writer.fileno())


def tree(path: Path, hashes: bool = True) -> tuple[dict, int, float]:
    """Reject links/special files; include empty directories in verification."""
    entries = {}
    size = 0
    newest = path.lstat().st_mtime
    for current, directories, files in os.walk(path, followlinks=False):
        for name in sorted(directories + files):
            item = Path(current) / name
            info = item.lstat()
            newest = max(newest, info.st_mtime)
            relative = str(item.relative_to(path))
            if stat.S_ISDIR(info.st_mode):
                entries[relative] = {"kind": "directory"}
            elif stat.S_ISREG(info.st_mode):
                entries[relative] = {"kind": "file", "size": info.st_size}
                if hashes:
                    entries[relative]["sha256"] = digest(item)
                size += info.st_size
            else:
                raise ValueError(f"Link or special file: {item}")
    return entries, size, newest


def archive_entries(path: Path, expected: dict) -> dict:
    """macOS can attach AppleDouble metadata even to ordinary byte writes."""
    actual = tree(path)[0]
    for name in list(actual.keys() - expected.keys()):
        relative = Path(name)
        counterpart = str(relative.with_name(relative.name[2:])) if relative.name.startswith("._") else ""
        if counterpart in expected and actual[name]["kind"] == "file":
            with (path / name).open("rb") as handle:
                if handle.read(4) == b"\x00\x05\x16\x07":
                    del actual[name]
    return actual


def check_volume(config: dict) -> Path:
    mount = Path(config["mount"])
    if not mount.is_mount():
        raise ValueError("External volume is not mounted")
    info = plistlib.loads(subprocess.check_output(
        ["/usr/sbin/diskutil", "info", "-plist", str(mount)], timeout=15,
    ))
    if info.get("VolumeUUID") != config["volume_uuid"]:
        raise ValueError("Mounted volume UUID does not match configuration")
    destination = Path(config["destination"])
    destination.resolve().relative_to(mount.resolve())
    if not destination.is_dir():
        raise ValueError("Archive destination is unavailable")
    return destination


def candidates(root: Path, now: float | None = None) -> tuple[list, list]:
    now = time.time() if now is None else now
    found, skipped = [], []
    for scope in SCOPES:
        base = root / scope
        if not base.is_dir() or base.is_symlink():
            continue
        if base.resolve() != base.absolute():
            raise ValueError(f"Scope has a symlinked parent: {base}")
        for source in sorted(base.iterdir()):
            if source.is_symlink() or not source.is_dir() or source.name.startswith("."):
                continue
            try:
                _, size, newest = tree(source, hashes=False)
            except (OSError, ValueError) as error:
                skipped.append({"path": str(source), "reason": str(error)})
                continue
            age = (now - newest) / 86400
            if (age >= 14 and size >= 10 * 1024**2) or (age >= 3 and size >= 100 * 1024**2):
                found.append({"path": str(source.relative_to(root)), "bytes": size,
                              "idle_days": round(age, 1)})
    return found, skipped


def release_backup(record: dict, journal: Path) -> None:
    """Resume safely after interruption, including partially released backups."""
    source, backup, target = (Path(record[key]) for key in ("source", "backup", "target"))
    expected = record["entries"]
    if archive_entries(target, expected) != expected:
        raise ValueError(f"Archive verification failed; local backup retained: {backup}")
    if not backup.exists() and source.is_dir() and not source.is_symlink():
        if tree(source)[0] != expected:
            raise ValueError(f"Original directory changed; retained: {source}")
        record["status"] = "rolled_back"
        save_json(journal, record)
        return
    if backup.exists():
        if not source.is_symlink() or source.readlink() != target:
            if not os.path.lexists(source):
                backup.rename(source)
                record["status"] = "rolled_back"
                save_json(journal, record)
                return
            raise ValueError(f"Original path changed; backup retained: {backup}")
        remaining = tree(backup)[0]
        if any(expected.get(name) != value for name, value in remaining.items()):
            raise ValueError(f"Local backup changed; retained for review: {backup}")
        # Delete only the individually verified local duplicate files.
        for name, value in remaining.items():
            if value["kind"] == "file":
                item = backup / name
                if item.is_symlink() or digest(item) != value["sha256"]:
                    raise ValueError(f"Local duplicate changed: {item}")
                item.unlink()
        for name in sorted(remaining, key=lambda value: len(Path(value).parts), reverse=True):
            if remaining[name]["kind"] == "directory":
                (backup / name).rmdir()
        backup.rmdir()
    if not source.is_symlink() or source.readlink() != target:
        raise ValueError(f"Original link missing: {source}")
    record["status"] = "complete"
    save_json(journal, record)


def migrate(root: Path, destination: Path, relative: str, journals: Path) -> dict:
    source = root / relative
    if source.parent.relative_to(root).as_posix() not in SCOPES or source.is_symlink():
        raise ValueError("Source must be a direct directory in an allowed scope")
    if not source.is_dir() or source.resolve() != source.absolute():
        raise ValueError("Source must be a local directory without symlinked parents")
    entries, size, _ = tree(source)
    target = destination / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.is_symlink() or target.resolve() != target.absolute():
        raise ValueError("Archive path contains symlinks")
    if target.exists():
        if archive_entries(target, entries) != entries:
            raise ValueError(f"Archive conflict; nothing overwritten: {target}")
    else:
        if shutil.disk_usage(destination).free < size + 64 * 1024**2:
            raise ValueError("Not enough archive space")
        staging = target.with_name(target.name + ".partial-" + uuid.uuid4().hex)
        copy_tree(source, staging, entries)
        if archive_entries(staging, entries) != entries:
            raise ValueError(f"Copy verification failed; source retained: {source}")
        # Preserve age information; ExFAT permissions/xattrs are intentionally not copied.
        for name in entries:
            original = (source / name).stat()
            os.utime(staging / name, ns=(original.st_atime_ns, original.st_mtime_ns))
        original = source.stat()
        os.utime(staging, ns=(original.st_atime_ns, original.st_mtime_ns))
        staging.rename(target)
    if tree(source)[0] != entries:
        raise ValueError(f"Source changed during copy; retained: {source}")
    transfer_id = uuid.uuid4().hex
    backup = source.with_name(".offload-" + transfer_id)
    record = {"source": str(source), "backup": str(backup), "target": str(target),
              "entries": entries, "bytes": size, "status": "switching",
              "created_at": time.time()}
    journal = journals / (transfer_id + ".json")
    save_json(journal, record)
    source.rename(backup)
    try:
        source.symlink_to(target, target_is_directory=True)
    except OSError:
        backup.rename(source)
        record["status"] = "rolled_back"
        save_json(journal, record)
        raise
    release_backup(record, journal)
    return {key: record[key] for key in ("source", "target", "bytes", "status")}


def run(root: Path, config: dict, apply: bool = False) -> dict:
    try:
        destination = check_volume(config)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        return {"status": "skipped", "reason": str(error), "moved": []}
    if destination.resolve().is_relative_to(root.resolve()):
        raise ValueError("Archive must be outside the Library")
    state = root / "data/runtime/storage-offload"
    state.mkdir(parents=True, exist_ok=True)
    with (state / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"status": "skipped", "reason": "Another offload is running", "moved": []}
        if apply:
            for journal in sorted(state.glob("*.json")):
                record = json.loads(journal.read_text())
                if record["status"] == "switching":
                    release_backup(record, journal)
        found, skipped = candidates(root)
        moved, errors = [], []
        if apply:
            for item in found:
                try:
                    check_volume(config)
                    moved.append(migrate(root, destination, item["path"], state))
                except (OSError, ValueError, subprocess.SubprocessError) as error:
                    errors.append({"path": item["path"], "error": str(error)})
                    break  # Stop after the first failure; retain all unfinished copies.
        result = {"status": "error" if errors else "complete" if apply else "preview",
                  "candidates": found, "candidate_bytes": sum(x["bytes"] for x in found),
                  "moved": moved, "moved_bytes": sum(x["bytes"] for x in moved),
                  "skipped": skipped, "errors": errors}
        if apply:
            save_json(state / "latest-run.report", result)
        return result


def main() -> int:
    siling_home = resolve_siling_home(REPO_ROOT)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=siling_home)
    parser.add_argument("--config", type=Path, default=None)
    parser.add_argument("--apply", action="store_true", help="Copy, verify, link, then release local duplicates")
    args = parser.parse_args()
    root = args.root.expanduser().resolve()
    config_path = args.config or (root / "data/runtime/storage-offload.json")
    try:
        result = run(root, json.loads(config_path.read_text()), args.apply)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        result = {"status": "error", "error": str(error)}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 1 if result["status"] == "error" else 0


if __name__ == "__main__":
    raise SystemExit(main())
