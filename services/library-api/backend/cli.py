from __future__ import annotations

import argparse
import json
import os
from contextlib import contextmanager
from dataclasses import replace
from datetime import date
from pathlib import Path
from typing import Any, Callable, TypeVar

from backend.config import LibraryConfig, resolve_siling_home
from backend.core import env_bool
from backend.evolution.engine import EvolutionEngine
from backend.evolution.memory import MemoryService
from backend.evolution.models import PaperRecord
from backend.evolution.store import SQLiteStore
from backend.sources.arxiv import ArxivConfig, ArxivSource, configured_sources
from backend.worker import _preference_context, run_once, serve_forever


ROOT = resolve_siling_home()
DEFAULT_DB = LibraryConfig.from_environment().db_path
_T = TypeVar("_T")


def _csv(value: str) -> tuple[str, ...]:
    return tuple(item.strip() for item in value.split(",") if item.strip())


def _emit_json(payload: Any) -> None:
    print(json.dumps(payload, ensure_ascii=False, default=str))


def _with_store(db_path: Path, fn: Callable[[SQLiteStore], _T]) -> _T:
    with SQLiteStore(db_path) as store:
        return fn(store)


def _add_limit(parser: argparse.ArgumentParser, default: int) -> None:
    parser.add_argument("--limit", type=int, default=default)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Local research library backend")
    parser.add_argument("--db", type=Path, default=None)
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
    feedback.add_argument("--note", default="", help="Preserve the user's reason in the feedback event")
    feedback.add_argument("--no-model", action="store_true", help="Record feedback without backend model extraction")

    recommend = sub.add_parser("recommend")
    _add_limit(recommend, 10)
    recommend.add_argument("--include-seen", action="store_true")

    search_papers = sub.add_parser("search")
    search_papers.add_argument("--query", required=True)
    search_papers.add_argument("--mode", choices=["keyword", "semantic", "hybrid"], default="hybrid")
    _add_limit(search_papers, 20)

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

    daily_report = sub.add_parser(
        "daily-report",
        help="Re-read a date's processed papers and archive a new synthesized daily report",
    )
    daily_report.add_argument("--date", default=date.today().isoformat())
    daily_report.add_argument(
        "--paper-id",
        action="append",
        default=[],
        help="Paper ID to include; repeat for multiple papers. Defaults to the archived date set.",
    )
    daily_report.add_argument(
        "--force",
        action="store_true",
        help="Force fresh per-paper reading records before synthesis",
    )
    daily_report.add_argument(
        "--reuse-cached",
        action="store_true",
        help="Reuse cached per-paper readings, including fallback records, and regenerate only the daily synthesis",
    )

    daily_input = sub.add_parser("daily-input", help="Export local evidence and preferences for Codex; no model calls")
    daily_input.add_argument("--date", default=date.today().isoformat())
    daily_input.add_argument("--output", type=Path, required=True)

    archive = sub.add_parser("archive-report", help="Archive a Codex-written Markdown report")
    archive.add_argument("--date", required=True)
    archive.add_argument("--file", type=Path, required=True)
    archive.add_argument("--paper-id", action="append", default=[])
    archive.add_argument("--status", choices=["completed", "partial"], default="completed")

    cleanup = sub.add_parser("cleanup")
    cleanup.add_argument("--retention-days", type=int)

    web = sub.add_parser("web")
    web.add_argument("--host")
    web.add_argument("--port", type=int)

    config = sub.add_parser(
        "config",
        help="Show effective non-secret runtime configuration",
    )
    config.add_argument(
        "section",
        nargs="?",
        choices=["mineru"],
        default="mineru",
    )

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
    worker.add_argument("--prepare-only", action="store_true", help="Prepare Codex input without backend analysis, memory acceptance, report synthesis, or cleanup")
    worker.add_argument("--retention-days", type=int)
    worker.add_argument("--document-parser", choices=["default", "mineru"])
    worker.add_argument("--mineru-api-url")
    worker.add_argument("--mineru-backend")
    worker.add_argument("--mineru-timeout", type=float)

    memory = sub.add_parser("memory")
    memory.add_argument("--profile-id", default="default")
    memory_sub = memory.add_subparsers(dest="memory_command", required=True)

    memory_list = memory_sub.add_parser("list")
    memory_list.add_argument(
        "--status",
        choices=["active", "conflict", "expired", "superseded", "all"],
        default="active",
    )
    _add_limit(memory_list, 100)

    _add_limit(memory_sub.add_parser("pending"), 100)

    accept = memory_sub.add_parser("accept")
    accept.add_argument("--proposal-id", required=True)

    reject = memory_sub.add_parser("reject")
    reject.add_argument("--proposal-id", required=True)
    reject.add_argument("--reason", default="")

    search = memory_sub.add_parser("search")
    search.add_argument("--query", required=True)
    _add_limit(search, 20)

    _add_limit(memory_sub.add_parser("consolidate"), 100)

    history = memory_sub.add_parser("history")
    history.add_argument("--memory-id", required=True)
    _add_limit(history, 50)
    propose = memory_sub.add_parser("propose", help="Import audited Codex proposals for later review; no model call")
    propose.add_argument("--file", type=Path, required=True)
    propose.add_argument("--model", help="Actual Codex model, when known")
    from backend.notes.cli import configure as configure_notes
    configure_notes(sub)
    return parser


def _run_daily_report(store: SQLiteStore, args: argparse.Namespace) -> dict[str, Any]:
    from backend.analysis.service import PaperAnalysisService

    paper_ids = [paper_id for value in args.paper_id for paper_id in _csv(value)]
    if not paper_ids:
        archived = store.get_daily_report(args.date)
        if isinstance(archived, dict):
            paper_ids = [
                str(paper_id)
                for paper_id in archived.get("paper_ids", [])
                if str(paper_id).strip()
            ]
    if not paper_ids:
        daily_papers = store.get_daily_papers(args.date, page=1, page_size=5000)
        paper_ids = [
            str(item.get("paper_id"))
            for item in daily_papers.get("items", [])
            if isinstance(item, dict) and item.get("paper_id")
        ]
    if not paper_ids:
        raise SystemExit(f"no papers found for date: {args.date}")

    preferences, preference_errors = _preference_context(store, "default")
    result = PaperAnalysisService(store).daily_report(
        args.date,
        paper_ids,
        preferences=preferences,
        force=args.force,
        reuse_cached=args.reuse_cached,
    )
    payload = result.to_dict()
    content = payload.get("content", {})
    stored = store.save_daily_report(
        report_date=args.date,
        report=payload,
        paper_ids=payload.get("paper_ids", paper_ids),
        status=payload.get("status", "completed"),
        window_days=3,
        errors=preference_errors,
        metadata={
            "schema": payload.get("schema"),
            "model": payload.get("model"),
            "model_metadata": payload.get("model_metadata", {}),
            "prompt_version": payload.get("prompt_version"),
            "source_locations": payload.get("source_locations", []),
            "manual_regeneration": True,
        },
        report_id=payload.get("report_id"),
        summary=content.get("overview", "") if isinstance(content, dict) else "",
        generated_at=payload.get("generated_at"),
    )
    return {"analysis": payload, "report": stored}


def _run_memory(store: SQLiteStore, args: argparse.Namespace) -> Any:
    service = MemoryService.from_environment(store, profile_id=args.profile_id)
    cmd = args.memory_command
    if cmd == "propose":
        from backend.codex_workflow import propose_memory

        return propose_memory(store, args.file, args.profile_id, args.model)
    if cmd == "list":
        status = None if args.status == "all" else args.status
        return [
            item.to_dict()
            for item in store.list_memory_items(
                profile_id=args.profile_id,
                status=status,
                limit=args.limit,
            )
        ]
    if cmd == "pending":
        return [
            item.to_dict()
            for item in store.list_memory_proposals(
                profile_id=args.profile_id,
                status="pending",
                limit=args.limit,
            )
        ]
    if cmd == "accept":
        return service.accept(args.proposal_id)
    if cmd == "reject":
        return service.reject(args.proposal_id, args.reason)
    if cmd == "search":
        return [
            item.to_dict()
            for item in store.search_memory_items(
                args.query,
                profile_id=args.profile_id,
                limit=args.limit,
            )
        ]
    if cmd == "consolidate":
        return service.consolidate(args.limit)
    return store.memory_history(args.memory_id, args.limit)


def _run_worker(args: argparse.Namespace) -> None:
    sources = () if args.no_arxiv else _arxiv_sources(args)
    config = _worker_config_overrides(LibraryConfig.from_environment(), args)
    common_kwargs = {
        "sources": sources,
        "auto_download": config.auto_download and not args.no_download,
        "auto_analysis": config.auto_analysis and not args.no_analysis,
        "retention_days": args.retention_days or config.retention_days,
        "project_root": config.root,
        "config": config,
        "prepare_only": args.prepare_only,
    }
    with _temporary_worker_environment(args):
        if args.once:
            _emit_json(run_once(args.db, limit=args.limit, **common_kwargs))
        else:
            serve_forever(args.db, args.interval, args.limit, **common_kwargs)


def main() -> None:
    args = build_parser().parse_args()
    runtime_config = LibraryConfig.from_environment()
    if args.db is None:
        args.db = runtime_config.db_path
    cmd = args.command
    if cmd == "notes":
        from backend.notes.cli import run as run_notes

        run_notes(args, runtime_config.root, runtime_config.db_path)
        return
    if cmd == "web":
        from backend.web import serve

        serve(
            host=args.host or runtime_config.web_host,
            port=args.port or runtime_config.web_port,
            db_path=args.db,
            root=runtime_config.root,
        )
        return
    if cmd == "worker":
        _run_worker(args)
        return
    if cmd == "config":
        _emit_json({"mineru": runtime_config.mineru_public_dict()})
        return
    if cmd == "init-db":
        _with_store(args.db, lambda _store: None)
        _emit_json({"db": str(args.db), "initialized": True})
        return
    if cmd in {"daily-input", "archive-report"}:
        from backend.codex_workflow import archive_report, export_daily_input

        result = _with_store(
            args.db,
            lambda store: (
                export_daily_input(store, runtime_config, args.date, args.output)
                if cmd == "daily-input"
                else archive_report(store, args.date, args.file, args.paper_id, args.status)
            ),
        )
        _emit_json(result)
        return
    if cmd == "ingest":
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
        _with_store(args.db, lambda store: store.add_paper(paper))
        _emit_json({"ingested": paper.to_dict()})
        return
    if cmd == "feedback":
        payload: dict[str, Any] = {}
        if args.weight is not None:
            payload["weight"] = args.weight
        if args.duration_seconds is not None:
            payload["duration_seconds"] = args.duration_seconds
        if args.topics:
            payload["topics"] = list(_csv(args.topics))
        if args.note:
            payload["note"] = args.note
        result = _with_store(
            args.db,
            lambda store: EvolutionEngine(
                store,
                memory_service=MemoryService(store) if args.no_model else None,
            ).apply_feedback(args.paper_id, args.event, payload),
        )
        _emit_json(result)
        return
    if cmd == "recommend":
        run_id, recommendations = _with_store(
            args.db,
            lambda store: EvolutionEngine(store).recommend_and_save(args.limit, args.include_seen),
        )
        _emit_json({"run_id": run_id, "recommendations": [item.to_dict() for item in recommendations]})
        return
    if cmd == "search":
        from backend.contracts import SearchQuery
        from backend.search.service import LibrarySearchService

        hits = _with_store(
            args.db,
            lambda store: LibrarySearchService(store).search(
                SearchQuery(text=args.query, mode=args.mode, limit=max(1, args.limit))
            ),
        )
        _emit_json([hit.__dict__ for hit in hits])
        return
    if cmd in {"process", "cleanup"}:
        from backend.documents.service import DocumentService

        retention_days = (args.retention_days or runtime_config.retention_days) if cmd == "cleanup" else runtime_config.retention_days

        def run_document(store: SQLiteStore) -> Any:
            service = DocumentService(store, root=runtime_config.root, retention_days=retention_days)
            if cmd == "cleanup":
                return service.cleanup_expired()
            paper = store.get_paper(args.paper_id)
            if paper is None:
                raise SystemExit(f"unknown paper_id: {args.paper_id}")
            return service.process(paper, force=args.force)

        _emit_json(_with_store(args.db, run_document))
        return
    if cmd == "analyze":
        from backend.analysis.service import PaperAnalysisService

        result = _with_store(
            args.db,
            lambda store: PaperAnalysisService(store).analyze(
                args.paper_id,
                kind=args.kind,
                force=args.force,
            ),
        )
        _emit_json(result)
        return
    if cmd == "daily-report":
        _emit_json(_with_store(args.db, lambda store: _run_daily_report(store, args)))
        return
    if cmd == "profile":
        state, version = _with_store(args.db, lambda store: store.load_profile())
        features = state.get("features", {})
        ranked = sorted(
            ({"feature": feature, **item} for feature, item in features.items()),
            key=lambda item: (-abs(float(item.get("weight", 0.0))), item["feature"]),
        )
        _emit_json({
            "version": version,
            "stats": state.get("stats", {}),
            "top_features": ranked[: max(0, args.top)],
        })
        return
    if cmd == "evolve":
        _emit_json(_with_store(args.db, lambda store: EvolutionEngine(store).evolve()))
        return
    if cmd == "memory":
        _emit_json(_with_store(args.db, lambda store: _run_memory(store, args)))


_WORKER_PARSER_ENV_MAP: tuple[tuple[str, str], ...] = (
    ("document_parser", "SILING_DOCUMENT_PARSER"),
    ("mineru_api_url", "MINERU_API_URL"),
    ("mineru_backend", "MINERU_BACKEND"),
    ("mineru_timeout", "MINERU_TIMEOUT"),
)


def _worker_parser_overrides(args: argparse.Namespace) -> dict[str, Any]:
    overrides: dict[str, Any] = {}
    for arg_name, _env_name in _WORKER_PARSER_ENV_MAP:
        value = getattr(args, arg_name, None)
        if value is None:
            continue
        if arg_name == "mineru_timeout":
            if not 0 < value <= 3600:
                raise SystemExit("--mineru-timeout must be between 1 and 3600 seconds")
            overrides[arg_name] = value
        elif isinstance(value, str):
            overrides[arg_name] = value.strip()
        else:
            overrides[arg_name] = value
    return overrides


def _worker_config_overrides(config: LibraryConfig, args: argparse.Namespace) -> LibraryConfig:
    """Apply non-secret one-run overrides without accepting a token on argv."""
    raw = _worker_parser_overrides(args)
    if not raw:
        return config
    overrides = dict(raw)
    if "mineru_api_url" in overrides:
        overrides["mineru_api_url"] = overrides["mineru_api_url"] or None
    if "mineru_backend" in overrides:
        overrides["mineru_backend"] = overrides["mineru_backend"] or config.mineru_backend
    return replace(config, **overrides)


@contextmanager
def _temporary_worker_environment(args: argparse.Namespace):
    """Make one-run parser flags visible to the env-driven document factory."""
    overrides = _worker_parser_overrides(args)
    values = {
        env_name: str(overrides[arg_name])
        for arg_name, env_name in _WORKER_PARSER_ENV_MAP
        if arg_name in overrides
    }
    previous = {name: os.environ.get(name) for name in values}
    try:
        for name, value in values.items():
            os.environ[name] = value
        yield
    finally:
        for name, value in previous.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value


def _arxiv_sources(args: argparse.Namespace):
    if not env_bool("SILING_ARXIV_ENABLED", True):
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
        categories = _csv(args.arxiv_categories)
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
