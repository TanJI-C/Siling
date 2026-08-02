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
    *,
    auto_download: bool = False,
    auto_analysis: bool = False,
    retention_days: int = 7,
    project_root: str | Path | None = None,
) -> dict:
    """Ingest, optionally process documents, evolve the profile, and rank papers."""
    with SQLiteStore(db_path) as store:
        ingested = 0
        processed = 0
        analyzed = 0
        source_errors: list[dict[str, str]] = []
        document_errors: list[dict[str, str]] = []
        analysis_errors: list[dict[str, str]] = []
        processor = None
        indexer = None
        analyzer = None

        if auto_download:
            try:
                from backend.documents.service import DocumentService

                processor = DocumentService(
                    store,
                    root=Path(project_root) if project_root else Path(db_path).resolve().parents[2],
                    retention_days=retention_days,
                )
                try:
                    from backend.search.service import LibrarySearchService

                    indexer = LibrarySearchService(store)
                except Exception as exc:
                    document_errors.append({"stage": "initialize_index", "error": str(exc)[:500]})
            except Exception as exc:
                document_errors.append({"stage": "initialize", "error": str(exc)[:500]})

        if auto_analysis:
            try:
                from backend.analysis.service import PaperAnalysisService

                analyzer = PaperAnalysisService(store)
            except Exception as exc:
                analysis_errors.append({"stage": "initialize", "error": str(exc)[:500]})

        for source in sources:
            try:
                for paper in source.fetch(SourceCursor(source_name=source.name)):
                    if not isinstance(paper, PaperRecord):
                        raise TypeError(f"source {source.name} returned a non-PaperRecord")
                    store.add_paper(paper)
                    ingested += 1
                    if processor is not None and source.name == "arxiv":
                        try:
                            parsed = processor.process(paper)
                            if indexer is not None:
                                indexer.index_document(parsed)
                            processed += 1
                        except Exception as exc:
                            document_errors.append({
                                "paper_id": paper.paper_id,
                                "stage": "process",
                                "error": str(exc)[:500],
                            })
                    if analyzer is not None and processor is not None and source.name == "arxiv":
                        try:
                            analyzer.analyze(paper.paper_id, kind="summary")
                            analyzed += 1
                        except Exception as exc:
                            analysis_errors.append({
                                "paper_id": paper.paper_id,
                                "stage": "summary",
                                "error": str(exc)[:500],
                            })
            except Exception as exc:
                source_errors.append({
                    "source": source.name,
                    "error": str(exc)[:500],
                })

        cleanup = None
        if processor is not None:
            try:
                cleanup = processor.cleanup_expired()
            except Exception as exc:
                document_errors.append({"stage": "cleanup", "error": str(exc)[:500]})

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
            "processed": processed,
            "analyzed": analyzed,
            "source_errors": source_errors,
            "document_errors": document_errors,
            "analysis_errors": analysis_errors,
            "cleanup": cleanup,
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
    *,
    auto_download: bool = True,
    auto_analysis: bool = True,
    retention_days: int = 7,
    project_root: str | Path | None = None,
) -> None:
    sources = tuple(sources)
    while True:
        result = run_once(
            db_path,
            sources=sources,
            limit=limit,
            auto_download=auto_download,
            auto_analysis=auto_analysis,
            retention_days=retention_days,
            project_root=project_root,
        )
        print(result, flush=True)
        time.sleep(max(1, interval_seconds))
