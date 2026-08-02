from __future__ import annotations

import argparse
import json
import os
from dataclasses import replace
from pathlib import Path

from backend.evolution.engine import EvolutionEngine
from backend.evolution.memory import MemoryService
from backend.evolution.models import PaperRecord
from backend.evolution.store import SQLiteStore
from backend.config import LibraryConfig
from backend.sources.arxiv import ArxivConfig, ArxivSource, configured_sources
from backend.worker import run_once, serve_forever


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "runtime" / "library.db"


def _csv(value: str) -> tuple[str, ...]:
    return tuple(item.strip() for item in value.split(",") if item.strip())


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Local research library backend")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("init-db")

    ingest = sub.add_parser("ingest")
    ingest.add_argument("--id", required=True, dest="paper_id")
    ingest.add_argument("--title", required=True)
    ingest.add_argument("--abstract", default="")
    ingest.add_argument("--tags", default="")
    ingest.add_argument("--authors", default="")
    ingest.add_argument("--venue", default="")
    ingest.add_argument("--published-at")
    ingest.add_argument("--source", default="local")
    ingest.add_argument("--external-id")
    ingest.add_argument("--doi")
    ingest.add_argument("--path")

    feedback = sub.add_parser("feedback")
    feedback.add_argument("--paper-id", required=True)
    feedback.add_argument("--event", required=True, choices=[
        "liked", "saved", "opened", "viewed", "skipped", "disliked", "not_relevant", "feedback"
    ])
    feedback.add_argument("--weight", type=float)
    feedback.add_argument("--duration-seconds", type=float)
    feedback.add_argument("--topics", default="")

    recommend = sub.add_parser("recommend")
    recommend.add_argument("--limit", type=int, default=10)
    recommend.add_argument("--include-seen", action="store_true")

    search_papers = sub.add_parser("search")
    search_papers.add_argument("--query", required=True)
    search_papers.add_argument("--mode", choices=["keyword", "semantic", "hybrid"], default="hybrid")
    search_papers.add_argument("--limit", type=int, default=20)

    process = sub.add_parser("process")
    process.add_argument("--paper-id", required=True)
    process.add_argument("--force", action="store_true")

    analyze = sub.add_parser("analyze")
    analyze.add_argument("--paper-id", required=True)
    analyze.add_argument(
        "--kind",
        choices=["summary", "deep_analysis", "idea", "insight", "discussion"],
        default="summary",
    )
    analyze.add_argument("--force", action="store_true")

    cleanup = sub.add_parser("cleanup")
    cleanup.add_argument("--retention-days", type=int)

    web = sub.add_parser("web")
    web.add_argument("--host")
    web.add_argument("--port", type=int)

    profile = sub.add_parser("profile")
    profile.add_argument("--top", type=int, default=20)

    evolve = sub.add_parser("evolve")
    evolve.add_argument("--once", action="store_true", help="Run one scheduled evolution cycle")

    worker = sub.add_parser("worker")
    worker.add_argument("--once", action="store_true")
    worker.add_argument("--interval", type=int, default=86400)
    worker.add_argument("--limit", type=int, default=10)
    worker.add_argument("--no-arxiv", action="store_true")
    worker.add_argument("--arxiv-categories")
    worker.add_argument("--arxiv-lookback-days", type=float)
    worker.add_argument("--arxiv-page-size", type=int)
    worker.add_argument("--arxiv-max-pages", type=int)
    worker.add_argument("--no-download", action="store_true")
    worker.add_argument("--no-analysis", action="store_true")
    worker.add_argument("--retention-days", type=int)

    memory = sub.add_parser("memory")
    memory.add_argument("--profile-id", default="default")
    memory_sub = memory.add_subparsers(dest="memory_command", required=True)

    memory_list = memory_sub.add_parser("list")
    memory_list.add_argument(
        "--status",
        choices=["active", "conflict", "expired", "superseded", "all"],
        default="active",
    )
    memory_list.add_argument("--limit", type=int, default=100)

    pending = memory_sub.add_parser("pending")
    pending.add_argument("--limit", type=int, default=100)

    accept = memory_sub.add_parser("accept")
    accept.add_argument("--proposal-id", required=True)

    reject = memory_sub.add_parser("reject")
    reject.add_argument("--proposal-id", required=True)
    reject.add_argument("--reason", default="")

    search = memory_sub.add_parser("search")
    search.add_argument("--query", required=True)
    search.add_argument("--limit", type=int, default=20)

    consolidate = memory_sub.add_parser("consolidate")
    consolidate.add_argument("--limit", type=int, default=100)

    history = memory_sub.add_parser("history")
    history.add_argument("--memory-id", required=True)
    history.add_argument("--limit", type=int, default=50)
    return parser


def main() -> None:
    args = build_parser().parse_args()
    if args.command == "init-db":
        with SQLiteStore(args.db):
            pass
        print(json.dumps({"db": str(args.db), "initialized": True}, ensure_ascii=False))
        return

    if args.command == "ingest":
        paper = PaperRecord(
            paper_id=args.paper_id,
            title=args.title,
            abstract=args.abstract,
            tags=_csv(args.tags),
            authors=_csv(args.authors),
            venue=args.venue,
            published_at=args.published_at,
            source=args.source,
            external_id=args.external_id,
            doi=args.doi,
            path=args.path,
        )
        with SQLiteStore(args.db) as store:
            store.add_paper(paper)
        print(json.dumps({"ingested": paper.to_dict()}, ensure_ascii=False))
        return

    if args.command == "feedback":
        payload = {}
        if args.weight is not None:
            payload["weight"] = args.weight
        if args.duration_seconds is not None:
            payload["duration_seconds"] = args.duration_seconds
        if args.topics:
            payload["topics"] = list(_csv(args.topics))
        with SQLiteStore(args.db) as store:
            result = EvolutionEngine(store).apply_feedback(args.paper_id, args.event, payload)
        print(json.dumps(result, ensure_ascii=False))
        return

    if args.command == "recommend":
        with SQLiteStore(args.db) as store:
            engine = EvolutionEngine(store)
            run_id, recommendations = engine.recommend_and_save(args.limit, args.include_seen)
        print(json.dumps({"run_id": run_id, "recommendations": [item.to_dict() for item in recommendations]}, ensure_ascii=False))
        return

    if args.command == "search":
        from backend.contracts import SearchQuery
        from backend.search.service import LibrarySearchService

        with SQLiteStore(args.db) as store:
            hits = LibrarySearchService(store).search(SearchQuery(
                text=args.query,
                mode=args.mode,
                limit=max(1, args.limit),
            ))
        print(json.dumps([hit.__dict__ for hit in hits], ensure_ascii=False, default=str))
        return

    if args.command == "process":
        from backend.documents.service import DocumentService

        config = LibraryConfig.from_environment(ROOT)
        with SQLiteStore(args.db) as store:
            paper = store.get_paper(args.paper_id)
            if paper is None:
                raise SystemExit(f"unknown paper_id: {args.paper_id}")
            result = DocumentService(
                store,
                root=config.root,
                retention_days=config.retention_days,
            ).process(paper, force=args.force)
        print(json.dumps(result, ensure_ascii=False, default=str))
        return

    if args.command == "analyze":
        from backend.analysis.service import PaperAnalysisService

        with SQLiteStore(args.db) as store:
            result = PaperAnalysisService(store).analyze(
                args.paper_id,
                kind=args.kind,
                force=args.force,
            )
        print(json.dumps(result, ensure_ascii=False, default=str))
        return

    if args.command == "cleanup":
        from backend.documents.service import DocumentService

        config = LibraryConfig.from_environment(ROOT)
        retention_days = args.retention_days or config.retention_days
        with SQLiteStore(args.db) as store:
            result = DocumentService(
                store,
                root=config.root,
                retention_days=retention_days,
            ).cleanup_expired()
        print(json.dumps(result, ensure_ascii=False, default=str))
        return

    if args.command == "web":
        from backend.web import serve

        config = LibraryConfig.from_environment(ROOT)
        serve(
            host=args.host or config.web_host,
            port=args.port or config.web_port,
            db_path=args.db,
            root=config.root / "frontend",
        )
        return

    if args.command == "profile":
        with SQLiteStore(args.db) as store:
            state, version = store.load_profile()
        features = state.get("features", {})
        ranked = sorted(
            (
                {"feature": feature, **item}
                for feature, item in features.items()
            ),
            key=lambda item: (-abs(float(item.get("weight", 0.0))), item["feature"]),
        )
        print(json.dumps({
            "version": version,
            "stats": state.get("stats", {}),
            "top_features": ranked[: max(0, args.top)],
        }, ensure_ascii=False))
        return

    if args.command == "evolve":
        with SQLiteStore(args.db) as store:
            result = EvolutionEngine(store).evolve()
        print(json.dumps(result, ensure_ascii=False))
        return

    if args.command == "worker":
        sources = () if args.no_arxiv else _arxiv_sources(args)
        config = LibraryConfig.from_environment(ROOT)
        auto_download = config.auto_download and not args.no_download
        auto_analysis = config.auto_analysis and not args.no_analysis
        retention_days = args.retention_days or config.retention_days
        if args.once:
            print(json.dumps(
                run_once(
                    args.db,
                    sources=sources,
                    limit=args.limit,
                    auto_download=auto_download,
                    auto_analysis=auto_analysis,
                    retention_days=retention_days,
                    project_root=config.root,
                ),
                ensure_ascii=False,
            ))
        else:
            serve_forever(
                args.db,
                args.interval,
                args.limit,
                sources=sources,
                auto_download=auto_download,
                auto_analysis=auto_analysis,
                retention_days=retention_days,
                project_root=config.root,
            )
        return

    if args.command == "memory":
        with SQLiteStore(args.db) as store:
            service = MemoryService.from_environment(store, profile_id=args.profile_id)
            if args.memory_command == "list":
                status = None if args.status == "all" else args.status
                result = [
                    item.to_dict()
                    for item in store.list_memory_items(
                        profile_id=args.profile_id,
                        status=status,
                        limit=args.limit,
                    )
                ]
            elif args.memory_command == "pending":
                result = [
                    item.to_dict()
                    for item in store.list_memory_proposals(
                        profile_id=args.profile_id,
                        status="pending",
                        limit=args.limit,
                    )
                ]
            elif args.memory_command == "accept":
                result = service.accept(args.proposal_id)
            elif args.memory_command == "reject":
                result = service.reject(args.proposal_id, args.reason)
            elif args.memory_command == "search":
                result = [
                    item.to_dict()
                    for item in store.search_memory_items(
                        args.query,
                        profile_id=args.profile_id,
                        limit=args.limit,
                    )
                ]
            elif args.memory_command == "consolidate":
                result = service.consolidate(args.limit)
            else:
                result = store.memory_history(args.memory_id, args.limit)
        print(json.dumps(result, ensure_ascii=False))


def _arxiv_sources(args: argparse.Namespace):
    enabled = os.getenv("LIBRARY_ARXIV_ENABLED", "true").lower()
    if enabled in {"0", "false", "no", "off"}:
        return ()
    has_override = any(
        value is not None
        for value in (
            args.arxiv_categories,
            args.arxiv_lookback_days,
            args.arxiv_page_size,
            args.arxiv_max_pages,
        )
    )
    if not has_override:
        return configured_sources()
    config = ArxivConfig.from_environment()
    if args.arxiv_categories:
        categories = tuple(
            item.strip()
            for item in args.arxiv_categories.split(",")
            if item.strip()
        )
        if categories:
            config = replace(config, categories=categories)
    if args.arxiv_lookback_days is not None:
        lookback = args.arxiv_lookback_days
        config = replace(config, lookback_days=None if lookback <= 0 else lookback)
    if args.arxiv_page_size is not None:
        config = replace(config, page_size=max(1, min(2000, args.arxiv_page_size)))
    if args.arxiv_max_pages is not None:
        config = replace(config, max_pages=max(1, args.arxiv_max_pages))
    return (ArxivSource(config),)


if __name__ == "__main__":
    main()
