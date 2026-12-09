from __future__ import annotations

import argparse
import hashlib
import sys
from pathlib import Path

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

from backend.config import LibraryConfig, resolve_siling_home  # noqa: E402
from backend.evolution.models import PaperRecord  # noqa: E402
from backend.evolution.store import SQLiteStore  # noqa: E402


ROOT = resolve_siling_home(REPO_ROOT)
DEFAULT_DB = LibraryConfig.from_environment(root=ROOT, code_root=REPO_ROOT).db_path
SKIP_DIRS = {".git", "__pycache__", ".pytest_cache", "apps", "assets", "data", "code", "docs", "scripts", "services", "skills", "vendor", "node_modules"}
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
    relative = path.relative_to(ROOT)
    text = str(relative).lower()
    tags = {tag for key, tag in TAG_RULES.items() if key in text}
    if len(relative.parts) > 1:
        collection_index = 1 if relative.parts[0].lower() == "papers" and len(relative.parts) > 2 else 0
        tags.add(f"collection:{relative.parts[collection_index].lower()}")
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
