from __future__ import annotations

import hashlib
import json
import os
import sys
from collections import defaultdict
from pathlib import Path


def _bootstrap_backend_path() -> Path:
    here = Path(__file__).resolve()
    for parent in here.parents:
        for candidate in (parent / "services" / "library-api", parent / "code"):
            if (candidate / "backend").is_dir():
                if str(candidate) not in sys.path:
                    sys.path.insert(0, str(candidate))
                return parent
    return here.parents[2]


REPO_ROOT = _bootstrap_backend_path()
from backend.config import resolve_siling_home  # noqa: E402

ROOT = resolve_siling_home(REPO_ROOT)
OUTPUT = ROOT / "data" / "catalog" / "library_manifest.json"
MATERIAL_EXTENSIONS = {".pdf", ".docx", ".pptx", ".png", ".zip", ".txt", ".bib"}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def classify(path: Path) -> str:
    relative = path.relative_to(ROOT)
    if len(relative.parts) == 1:
        return "root_unclassified"
    if relative.parts[0] in {"apps", "assets", "code", "data", "docs", "scripts", "services", "skills", "vendor"}:
        return "application_support"
    if relative.parts[0] == "papers":
        return "curated_or_imported_paper"
    if path.suffix.lower() in {".pdf", ".docx", ".pptx"}:
        return "curated_or_imported_paper"
    return "supporting_material"


def material_paths():
    for current, directories, filenames in os.walk(ROOT):
        folder = Path(current)
        directories[:] = [d for d in directories if d not in {".git", "__pycache__", ".pytest_cache", "runtime", "node_modules"}]
        if folder in {ROOT / "code", ROOT / "vendor"} and "deepseek-harness" in directories:
            directories.remove("deepseek-harness")
        for filename in filenames:
            path = folder / filename
            if path.suffix.lower() in MATERIAL_EXTENSIONS and path.is_file():
                yield path


def main() -> None:
    records = []
    by_hash: defaultdict[str, list[str]] = defaultdict(list)
    for path in sorted(material_paths()):
        digest = sha256(path)
        relative = str(path.relative_to(ROOT))
        by_hash[digest].append(relative)
        records.append({
            "path": relative,
            "kind": classify(path),
            "extension": path.suffix.lower(),
            "size_bytes": path.stat().st_size,
            "sha256": digest,
        })

    duplicate_groups = [paths for paths in by_hash.values() if len(paths) > 1]
    payload = {
        "generated_by": "code/scripts/inventory.py",
        "root": str(ROOT),
        "material_count": len(records),
        "duplicate_group_count": len(duplicate_groups),
        "duplicate_groups": duplicate_groups,
        "materials": records,
    }
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        "output": str(OUTPUT),
        "material_count": len(records),
        "duplicate_group_count": len(duplicate_groups),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
