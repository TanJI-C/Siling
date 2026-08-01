from __future__ import annotations

import time
from pathlib import Path
from typing import Iterable

from backend.evolution.engine import EvolutionEngine
from backend.evolution.memory import MemoryService
from backend.evolution.models import PaperRecord
from backend.evolution.store import SQLiteStore
from backend.sources.base import PaperSource, SourceCursor


def run_once(
    db_path: str | Path,
    sources: Iterable[PaperSource] = (),
    limit: int = 10,
    profile_id: str = "default",
) -> dict:
    """Ingest available source records, evolve the profile, and rank papers."""
    with SQLiteStore(db_path) as store:
        ingested = 0
        source_errors: list[dict[str, str]] = []
        for source in sources:
            try:
                for paper in source.fetch(SourceCursor(source_name=source.name)):
                    if not isinstance(paper, PaperRecord):
                        raise TypeError(f"source {source.name} returned a non-PaperRecord")
                    store.add_paper(paper)
                    ingested += 1
            except Exception as exc:
                source_errors.append({
                    "source": source.name,
                    "error": str(exc)[:500],
                })
        memory_service = MemoryService.from_environment(store, profile_id=profile_id)
        engine = EvolutionEngine(
            store,
            profile_id=profile_id,
            memory_service=memory_service,
        )
        evolution = engine.evolve()
        memory = memory_service.consolidate()
        run_id, recommendations = engine.recommend_and_save(limit=limit)
        return {
            "ingested": ingested,
            "source_errors": source_errors,
            "evolution": evolution,
            "memory": memory,
            "recommendation_run_id": run_id,
            "recommendations": [item.to_dict() for item in recommendations],
        }


def serve_forever(
    db_path: str | Path,
    interval_seconds: int,
    limit: int = 10,
    sources: Iterable[PaperSource] = (),
) -> None:
    sources = tuple(sources)
    while True:
        result = run_once(db_path, sources=sources, limit=limit)
        print(result, flush=True)
        time.sleep(max(1, interval_seconds))
