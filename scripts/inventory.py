from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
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
    if relative.parts[0] in {"backend", "data", "docs", "scripts", "tests"}:
        return "application_support"
    if path.suffix.lower() in {".pdf", ".docx", ".pptx"}:
        return "curated_or_imported_paper"
    return "supporting_material"


def main() -> None:
    records = []
    by_hash: defaultdict[str, list[str]] = defaultdict(list)
    for path in sorted(ROOT.rglob("*")):
        if not path.is_file() or path.name == ".DS_Store":
            continue
        if any(part in {".git", "__pycache__", ".pytest_cache", "runtime"} for part in path.parts):
            continue
        if path.suffix.lower() not in MATERIAL_EXTENSIONS:
            continue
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
        "generated_by": "scripts/inventory.py",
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
