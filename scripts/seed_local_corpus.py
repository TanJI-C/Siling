from __future__ import annotations

import argparse
import hashlib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.evolution.models import PaperRecord
from backend.evolution.store import SQLiteStore


DEFAULT_DB = ROOT / "data" / "runtime" / "library.db"
SKIP_DIRS = {".git", "__pycache__", ".pytest_cache", "data", "backend", "docs", "scripts", "tests"}
TAG_RULES = {
    "query": "query optimization",
    "optimizer": "query optimization",
    "cardinality": "cardinality estimation",
    "selectivity": "cardinality estimation",
    "ann": "approximate nearest neighbor",
    "vector": "vector search",
    "text-to-sql": "text-to-sql",
    "sql": "text-to-sql",
    "agent": "data agent",
    "llm": "large language model",
}


def paper_id(path: Path) -> str:
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    return f"local:{digest[:20]}"


def inferred_tags(path: Path) -> tuple[str, ...]:
    text = str(path.relative_to(ROOT)).lower()
    tags = {tag for key, tag in TAG_RULES.items() if key in text}
    if len(path.relative_to(ROOT).parts) > 1:
        tags.add(f"collection:{path.relative_to(ROOT).parts[0].lower()}")
    return tuple(sorted(tags))


def iter_pdfs() -> list[Path]:
    paths = []
    for path in ROOT.rglob("*.pdf"):
        if any(part in SKIP_DIRS for part in path.parts):
            continue
        paths.append(path)
    return sorted(paths)


def main() -> None:
    parser = argparse.ArgumentParser(description="Register existing local PDFs")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()

    paths = iter_pdfs()
    if args.limit is not None:
        paths = paths[: max(0, args.limit)]
    with SQLiteStore(args.db) as store:
        for path in paths:
            relative = path.relative_to(ROOT)
            store.add_paper(PaperRecord(
                paper_id=paper_id(path),
                title=path.stem,
                tags=inferred_tags(path),
                source="local_file",
                path=str(relative),
            ))
    print({"registered": len(paths), "db": str(args.db)})


if __name__ == "__main__":
    main()
