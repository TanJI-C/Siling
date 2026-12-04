from __future__ import annotations

import json
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping

from backend.analysis import DAILY_REPORT_SCHEMA
from backend.config import LibraryConfig, normalize_schedule_time
from backend.evolution.engine import EvolutionEngine
from backend.evolution.memory import MemoryService
from backend.evolution.models import PaperRecord
from backend.evolution.store import SQLiteStore
from backend.sources.base import PaperSource, SourceCursor


DEFAULT_LOOKBACK_DAYS = 3.0
DEFAULT_SCHEDULE_TIME = "05:00"
DEFAULT_INTERVAL_SECONDS = 86400
REPORT_STORE_METHODS = (
    "archive_daily_report",
    "save_daily_report",
    "persist_daily_report",
)
_MISSING = object()


def _as_aware(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.astimezone()
    return value


def _run_time(value: datetime | None = None) -> datetime:
    """Return the run timestamp in UTC so source windows are deterministic."""
    return _as_aware(value or datetime.now(timezone.utc)).astimezone(timezone.utc)


def _local_now() -> datetime:
    return datetime.now().astimezone()


def next_scheduled_run(
    now: datetime,
    schedule_time: str = DEFAULT_SCHEDULE_TIME,
) -> datetime:
    """Return the next local-time occurrence of a daily worker schedule."""
    current = _as_aware(now).astimezone()
    normalized = normalize_schedule_time(schedule_time)
    hour, minute = (int(part) for part in normalized.split(":", 1))
    candidate = current.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if candidate < current:
        candidate += timedelta(days=1)
    return candidate


def next_run_at(now: datetime, schedule_time: str = DEFAULT_SCHEDULE_TIME) -> datetime:
    """Compatibility alias for callers that use the shorter scheduler name."""
    return next_scheduled_run(now, schedule_time)


def _project_root(db_path: str | Path, project_root: str | Path | None) -> Path:
    if project_root is not None:
        return Path(project_root).expanduser().resolve()
    path = Path(db_path).expanduser().resolve()
    if path.parent.name == "runtime" and path.parent.parent.name == "data":
        return path.parent.parent.parent
    return path.parent


def _configured_lookback(
    sources: tuple[PaperSource, ...],
    requested: float | None,
    config: LibraryConfig,
) -> float | None:
    if requested is not None:
        return None if requested <= 0 else max(0.1, min(3650.0, float(requested)))

    # The existing CLI constructs ArxivSource before calling this module. Its
    # historical default is seven days, while the scheduled worker default is
    # three. Preserve an explicit source override (including ``None`` for all
    # history) and replace only that historical default.
    for source in sources:
        if getattr(source, "name", "") != "arxiv":
            continue
        source_config = getattr(source, "config", None)
        source_value = getattr(source_config, "lookback_days", _MISSING)
        if source_value is _MISSING:
            continue
        if source_value is None:
            return None
        try:
            source_days = float(source_value)
        except (TypeError, ValueError):
            continue
        if source_days <= 0:
            return None
        if source_days != 7.0:
            return max(0.1, min(3650.0, source_days))
        break
    return config.arxiv_lookback_days


def _source_cursor(
    source: PaperSource,
    run_started_at: datetime,
    lookback_days: float | None,
) -> SourceCursor:
    since = None
    if lookback_days is not None:
        since = run_started_at - timedelta(days=lookback_days)
    return SourceCursor(source_name=source.name, since=since)


def _mapping(value: Any) -> dict[str, Any] | Any:
    if isinstance(value, Mapping):
        return dict(value)
    converter = getattr(value, "to_dict", None)
    if callable(converter):
        converted = converter()
        if isinstance(converted, Mapping):
            return dict(converted)
    return value


def _safe_status(processor: Any, paper_id: str) -> dict[str, Any] | None:
    status = getattr(processor, "status", None)
    if not callable(status):
        return None
    try:
        value = status(paper_id)
    except Exception as exc:  # noqa: BLE001 - status is diagnostic only
        return {"status_error": str(exc)[:500]}
    converted = _mapping(value)
    return converted if isinstance(converted, dict) else {"status": str(converted)}


def _preference_context(store: Any, profile_id: str) -> tuple[dict[str, Any], list[dict[str, str]]]:
    """Read accepted preferences through store interfaces when available."""
    context: dict[str, Any] = {
        "profile_id": profile_id,
        "profile_version": 0,
        "features": {},
        "active_memories": [],
        "structured_preferences": [],
    }
    errors: list[dict[str, str]] = []

    load_profile = getattr(store, "load_profile", None)
    if callable(load_profile):
        try:
            state, version = load_profile(profile_id)
            if isinstance(state, Mapping):
                context["features"] = state.get("features", {})
            context["profile_version"] = version
        except Exception as exc:  # noqa: BLE001 - a report can use empty preferences
            errors.append({"stage": "load_preferences", "error": str(exc)[:500]})

    list_memories = getattr(store, "list_memory_items", None)
    if callable(list_memories):
        try:
            values = list_memories(profile_id=profile_id, status="active", limit=100)
            context["active_memories"] = [_mapping(value) for value in values]
        except TypeError:
            try:
                values = list_memories(profile_id, "active", 100)
                context["active_memories"] = [_mapping(value) for value in values]
            except Exception as exc:  # noqa: BLE001 - preferences are optional context
                errors.append({"stage": "load_memories", "error": str(exc)[:500]})
        except Exception as exc:  # noqa: BLE001 - preferences are optional context
            errors.append({"stage": "load_memories", "error": str(exc)[:500]})
    list_preferences = getattr(store, "list_preferences", None)
    if callable(list_preferences):
        try:
            context["structured_preferences"] = [
                _mapping(value)
                for value in (
                    list_preferences(profile_id=profile_id, status="active", limit=200) or []
                )
            ]
        except TypeError:
            try:
                context["structured_preferences"] = [
                    _mapping(value) for value in (list_preferences(profile_id) or [])
                ]
            except Exception as exc:  # noqa: BLE001 - preferences are optional context
                errors.append({"stage": "load_structured_preferences", "error": str(exc)[:500]})
        except Exception as exc:  # noqa: BLE001 - preferences are optional context
            errors.append({"stage": "load_structured_preferences", "error": str(exc)[:500]})
    return context, errors


def _daily_report_query(report_date: str, preferences: Mapping[str, Any]) -> str:
    preference_text = json.dumps(_json_safe(preferences), ensure_ascii=False, sort_keys=True)
    return (
        f"请为 {report_date} 准备一份严格绑定证据的每日研究汇报。"
        "汇报中所有面向用户的字段都必须使用简体中文；论文标题、作者姓名、ID、引用和必要的技术术语，"
        "在保留原文更清楚时可以使用原文。请比较收集到的论文，提炼有用发现和有潜力的研究想法，并遵循"
        "下面的已接受阅读偏好。优先使用 daily_report 作用域，并根据 report_section_focus 交互权重决定哪些"
        "章节和主题应当展开或压缩。所有论断都必须以已提供的论文来源为依据。已接受的偏好如下："
        f"{preference_text}"
    )


def _json_safe(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, Mapping):
        return {str(key): _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [_json_safe(item) for item in value]
    return str(value)


def _report_directory(value: str | Path | None, project_root: Path, config: LibraryConfig) -> Path:
    directory = Path(value) if value is not None else Path(config.daily_report_dir)
    if not directory.is_absolute():
        directory = project_root / directory
    return directory


def _next_report_path(directory: Path, report_date: str, run_started_at: datetime) -> Path:
    primary = directory / f"{report_date}.json"
    if not primary.exists():
        return primary
    stamp = run_started_at.astimezone(timezone.utc).strftime("%H%M%S%fZ")
    candidate = directory / f"{report_date}-{stamp}.json"
    suffix = 2
    while candidate.exists():
        candidate = directory / f"{report_date}-{stamp}-{suffix}.json"
        suffix += 1
    return candidate


def _call_report_store(store: Any, report_date: str, report: Mapping[str, Any]) -> dict[str, Any] | None:
    """Use the future store contract when available.

    Expected interface: ``archive_daily_report(report_date, report)`` (or the
    equivalent ``save_daily_report``/``persist_daily_report`` method) returns a
    store-specific report identifier or mapping. Older SQLiteStore versions do
    not expose it, so the caller falls back to an append-only JSON archive.
    """
    for method_name in REPORT_STORE_METHODS:
        method = getattr(store, method_name, None)
        if not callable(method):
            continue
        try:
            try:
                paper_ids = [
                    str(item.get("paper_id"))
                    for item in report.get("papers", [])
                    if isinstance(item, Mapping) and item.get("paper_id")
                ]
                result = method(
                    report_date=report_date,
                    report=report,
                    paper_ids=paper_ids,
                    status="partial" if report.get("errors") else "completed",
                    window_days=max(1, int(report.get("lookback_days") or 3)),
                    errors=report.get("errors", []),
                    metadata={"report_id": report.get("report_id")},
                )
            except TypeError:
                try:
                    result = method(report_date, report)
                except TypeError:
                    result = method(report)
        except Exception as exc:  # noqa: BLE001 - JSON fallback keeps the report durable
            return {
                "backend": "json_file",
                "store_method": method_name,
                "store_error": str(exc)[:500],
            }
        return {
            "backend": "store",
            "method": method_name,
            "result": _json_safe(result),
        }
    return None


def _archive_daily_report(
    store: Any,
    report: dict[str, Any],
    *,
    report_date: str,
    report_directory: Path,
    run_started_at: datetime,
) -> dict[str, Any]:
    store_result = _call_report_store(store, report_date, report)
    if store_result is not None and store_result.get("backend") == "store":
        report["archive"] = store_result
        return store_result

    try:
        report_directory.mkdir(parents=True, exist_ok=True)
        path = _next_report_path(report_directory, report_date, run_started_at)
    except Exception as exc:  # noqa: BLE001 - return an auditable task result
        archive = {"backend": "unavailable", "error": str(exc)[:500]}
        if store_result is not None:
            archive.update({key: value for key, value in store_result.items() if key != "backend"})
        report["archive"] = archive
        return archive

    archive = {
        "backend": "json_file",
        "path": str(path),
    }
    if store_result is not None:
        archive.update({key: value for key, value in store_result.items() if key != "backend"})
    report["archive"] = archive
    try:
        path.write_text(
            json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
    except Exception as exc:  # noqa: BLE001 - caller receives an explicit archive failure
        archive["error"] = str(exc)[:500]
    return archive


def _error_list(
    source_errors: list[dict[str, Any]],
    document_errors: list[dict[str, Any]],
    analysis_errors: list[dict[str, Any]],
    orchestration_errors: list[dict[str, Any]],
    cleanup: Any,
) -> list[dict[str, Any]]:
    errors = [*source_errors, *document_errors, *analysis_errors, *orchestration_errors]
    if isinstance(cleanup, Mapping):
        for item in cleanup.get("errors", []) or []:
            if isinstance(item, Mapping):
                errors.append({"stage": "cleanup", **dict(item)})
            else:
                errors.append({"stage": "cleanup", "error": str(item)[:500]})
    return errors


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
    lookback_days: float | None = None,
    analysis_kind: str | None = None,
    daily_report_dir: str | Path | None = None,
    config: LibraryConfig | None = None,
    now: datetime | None = None,
    prepare_only: bool = False,
) -> dict[str, Any]:
    """Run one idempotent ingestion, processing, analysis, and evolution cycle."""
    sources = tuple(sources)
    run_started_at = _run_time(now)
    root = _project_root(db_path, project_root)
    runtime_config = config or LibraryConfig.from_environment(root)
    effective_lookback = _configured_lookback(sources, lookback_days, runtime_config)
    effective_analysis_kind = analysis_kind or runtime_config.analysis_kind
    report_date = run_started_at.astimezone().date().isoformat()

    with SQLiteStore(db_path) as store:
        ingested = 0
        processed = 0
        indexed = 0
        analyzed = 0
        source_errors: list[dict[str, Any]] = []
        document_errors: list[dict[str, Any]] = []
        analysis_errors: list[dict[str, Any]] = []
        orchestration_errors: list[dict[str, Any]] = []
        cleanup: Any = None
        pending: dict[str, tuple[PaperRecord, str]] = {}
        paper_results: list[dict[str, Any]] = []
        processor = None
        indexer = None
        analyzer = None

        if auto_download:
            try:
                from backend.documents.service import DocumentService

                processor = DocumentService(
                    store,
                    root=root,
                    retention_days=retention_days,
                )
                try:
                    from backend.search.service import LibrarySearchService

                    indexer = LibrarySearchService(store)
                except Exception as exc:  # noqa: BLE001 - document processing remains usable
                    document_errors.append({"stage": "initialize_index", "error": str(exc)[:500]})
            except Exception as exc:  # noqa: BLE001 - report and continue with metadata ingestion
                document_errors.append({"stage": "initialize", "error": str(exc)[:500]})

        if auto_analysis and not prepare_only:
            try:
                from backend.analysis.service import PaperAnalysisService

                analyzer = PaperAnalysisService(store)
            except Exception as exc:  # noqa: BLE001 - deterministic report still gets archived
                analysis_errors.append({"stage": "initialize", "error": str(exc)[:500]})

        for source in sources:
            cursor = _source_cursor(source, run_started_at, effective_lookback)
            try:
                records = source.fetch(cursor)
                for paper in records:
                    if not isinstance(paper, PaperRecord):
                        source_errors.append({
                            "source": source.name,
                            "stage": "validate",
                            "error": f"source returned {type(paper).__name__}, expected PaperRecord",
                        })
                        continue
                    try:
                        # add_paper is the existing version-independent upsert;
                        # repeated IDs are intentionally not deduplicated in SQL here.
                        store.add_paper(paper)
                        ingested += 1
                        pending[paper.paper_id] = (paper, source.name)
                    except Exception as exc:  # noqa: BLE001 - one bad record must not abort the source
                        source_errors.append({
                            "source": source.name,
                            "paper_id": paper.paper_id,
                            "stage": "upsert",
                            "error": str(exc)[:500],
                        })
            except Exception as exc:  # noqa: BLE001 - later sources still get a chance to run
                source_errors.append({
                    "source": source.name,
                    "stage": "fetch",
                    "error": str(exc)[:500],
                })

        for paper, source_name in pending.values():
            item: dict[str, Any] = {
                "paper_id": paper.paper_id,
                "title": paper.title,
                "source": source_name,
                "processing": {"status": "not_requested"},
                "indexing": {"status": "not_requested"},
                "analysis": {"status": "not_requested"},
            }
            parsed = None
            if processor is not None:
                try:
                    parsed = processor.process(paper)
                    processed += 1
                    item["processing"] = {"status": "processed"}
                except Exception as exc:  # noqa: BLE001 - DocumentService persists failed status
                    status = _safe_status(processor, paper.paper_id)
                    item["processing"] = {
                        "status": (status or {}).get("status", "failed"),
                        "error": str(exc)[:500],
                    }
                    if status:
                        item["processing"]["details"] = status
                    document_errors.append({
                        "paper_id": paper.paper_id,
                        "stage": "process",
                        "error": str(exc)[:500],
                    })

            if parsed is not None and indexer is not None:
                try:
                    index_report = indexer.index_document(parsed)
                    indexed += 1
                    item["indexing"] = {"status": "indexed", "result": _json_safe(index_report)}
                except Exception as exc:  # noqa: BLE001 - analysis can still use persisted chunks
                    item["indexing"] = {"status": "failed", "error": str(exc)[:500]}
                    document_errors.append({
                        "paper_id": paper.paper_id,
                        "stage": "index",
                        "error": str(exc)[:500],
                    })
            elif parsed is not None:
                item["indexing"] = {"status": "skipped", "reason": "indexer_unavailable"}
            elif processor is None:
                item["processing"] = {"status": "skipped", "reason": "auto_download_disabled"}

            if parsed is not None and analyzer is not None:
                try:
                    analysis = analyzer.analyze(paper.paper_id, kind=effective_analysis_kind)
                    analyzed += 1
                    analysis_result = _json_safe(_mapping(analysis))
                    analysis_status = (
                        analysis_result.get("status", "completed")
                        if isinstance(analysis_result, Mapping)
                        else "completed"
                    )
                    item["analysis"] = {
                        "status": analysis_status,
                        "result": analysis_result,
                    }
                    if analysis_status in {"failed", "fallback", "error"}:
                        analysis_errors.append({
                            "paper_id": paper.paper_id,
                            "stage": effective_analysis_kind,
                            "status": analysis_status,
                            "error": (
                                analysis_result.get("error")
                                or analysis_result.get("generation_note")
                                or "analysis completed with fallback status"
                            )
                            if isinstance(analysis_result, Mapping)
                            else "analysis completed with fallback status",
                        })
                except Exception as exc:  # noqa: BLE001 - report error and continue
                    item["analysis"] = {"status": "failed", "error": str(exc)[:500]}
                    analysis_errors.append({
                        "paper_id": paper.paper_id,
                        "stage": effective_analysis_kind,
                        "error": str(exc)[:500],
                    })
            elif parsed is not None and analyzer is None:
                item["analysis"] = {"status": "skipped", "reason": "analyzer_unavailable"}
            paper_results.append(item)

        if processor is not None and not prepare_only:
            try:
                try:
                    cleanup = processor.cleanup_expired(now=run_started_at.isoformat())
                except TypeError:
                    cleanup = processor.cleanup_expired()
            except Exception as exc:  # noqa: BLE001 - retention failure is visible in the report
                cleanup = {"status": "failed", "errors": [{"error": str(exc)[:500]}]}
                document_errors.append({"stage": "cleanup", "error": str(exc)[:500]})

        memory_service = None
        engine = None
        evolution: Any = None
        memory: Any = None
        recommendation_run_id: Any = None
        recommendations: list[Any] = []
        try:
            memory_service = (
                MemoryService(store, profile_id=profile_id)
                if prepare_only else MemoryService.from_environment(store, profile_id=profile_id)
            )
            engine = EvolutionEngine(
                store,
                profile_id=profile_id,
                memory_service=memory_service,
            )
        except Exception as exc:  # noqa: BLE001 - ingestion/reporting remain durable
            orchestration_errors.append({"stage": "initialize_evolution", "error": str(exc)[:500]})

        if engine is not None:
            try:
                evolution = engine.evolve()
            except Exception as exc:  # noqa: BLE001 - recommendation can still be attempted
                orchestration_errors.append({"stage": "evolution", "error": str(exc)[:500]})
            try:
                recommendation_run_id, recommendation_values = engine.recommend_and_save(limit=limit)
                recommendations = list(recommendation_values)
            except Exception as exc:  # noqa: BLE001 - report remains available
                orchestration_errors.append({"stage": "recommendation", "error": str(exc)[:500]})
        if memory_service is not None and not prepare_only:
            try:
                memory = memory_service.consolidate()
            except Exception as exc:  # noqa: BLE001 - accepted memory is never mutated here directly
                orchestration_errors.append({"stage": "memory", "error": str(exc)[:500]})

        preferences, preference_errors = _preference_context(store, profile_id)
        orchestration_errors.extend(preference_errors)

        processed_ids = [
            item["paper_id"]
            for item in paper_results
            if item.get("processing", {}).get("status") == "processed"
        ]
        if prepare_only:
            # Collection is durable independently of Codex's final report. Never
            # overwrite a synthesized report or expire its unread source material.
            from backend.codex_workflow import save_preparation

            preparation = {
                "schema": "research-library.preparation.v1",
                "date": report_date,
                "generated_at": run_started_at.isoformat(),
                "lookback_days": effective_lookback,
                "papers": paper_results,
                "errors": source_errors + document_errors + orchestration_errors,
                "counts": {"ingested": ingested, "processed": processed, "indexed": indexed},
            }
            path = save_preparation(runtime_config.data_dir, preparation)
            return {"mode": "prepare_only", "preparation_path": str(path), **preparation}
        daily_analysis: Any = None
        daily_analysis_error_recorded = False
        if analyzer is not None and processed_ids:
            daily_report = getattr(analyzer, "daily_report", None)
            discuss = getattr(analyzer, "discuss", None)
            if callable(daily_report):
                try:
                    daily_analysis = daily_report(
                        report_date,
                        processed_ids,
                        preferences=preferences,
                    )
                except Exception as exc:  # noqa: BLE001 - file report still records per-paper results
                    analysis_errors.append({"stage": "daily_report", "error": str(exc)[:500]})
                    daily_analysis = {"status": "failed", "error": str(exc)[:500]}
                    daily_analysis_error_recorded = True
            elif callable(discuss):
                try:
                    daily_analysis = discuss(
                        _daily_report_query(report_date, preferences),
                        processed_ids,
                        kind="insight",
                    )
                except Exception as exc:  # noqa: BLE001 - file report still records per-paper results
                    analysis_errors.append({"stage": "daily_report", "error": str(exc)[:500]})
                    daily_analysis = {"status": "failed", "error": str(exc)[:500]}
                    daily_analysis_error_recorded = True
            else:
                daily_analysis = {
                    "status": "unavailable",
                    "reason": "analyzer does not expose discuss()",
                }
                analysis_errors.append({
                    "stage": "daily_report",
                    "error": "analyzer does not expose discuss()",
                })
        elif analyzer is None:
            daily_analysis = {"status": "skipped", "reason": "analyzer_unavailable"}
        else:
            daily_analysis = {"status": "skipped", "reason": "no_processed_papers"}

        daily_analysis_payload = _json_safe(_mapping(daily_analysis))
        if (
            not daily_analysis_error_recorded
            and isinstance(daily_analysis_payload, Mapping)
            and daily_analysis_payload.get("status") in {
                "failed",
                "fallback",
                "error",
            }
        ):
            analysis_errors.append({
                "stage": "daily_report",
                "status": daily_analysis_payload.get("status"),
                "error": (
                    daily_analysis_payload.get("error")
                    or daily_analysis_payload.get("generation_note")
                    or "daily report analysis completed with fallback status"
                ),
            })

        errors = _error_list(
            source_errors,
            document_errors,
            analysis_errors,
            orchestration_errors,
            cleanup,
        )
        daily_analysis_summary = ""
        if isinstance(daily_analysis_payload, Mapping):
            daily_content = daily_analysis_payload.get("content", daily_analysis_payload)
            if isinstance(daily_content, Mapping):
                daily_analysis_summary = str(
                    daily_content.get("overview", daily_content.get("summary", "")) or ""
                )
        report: dict[str, Any] = {
            "schema": DAILY_REPORT_SCHEMA,
            "version": 2,
            "report_id": uuid.uuid4().hex,
            "date": report_date,
            "report_date": report_date,
            "generated_at": run_started_at.isoformat(),
            "status": "partial" if errors else "completed",
            "lookback_days": effective_lookback,
            "analysis_kind": effective_analysis_kind,
            "summary": daily_analysis_summary,
            "preferences": _json_safe(preferences),
            "counts": {
                "ingested": ingested,
                "unique_papers": len(pending),
                "processed": processed,
                "indexed": indexed,
                "analyzed": analyzed,
            },
            "papers": _json_safe(paper_results),
            "daily_analysis": daily_analysis_payload,
            "cleanup": _json_safe(cleanup),
            "evolution": _json_safe(evolution),
            "memory": _json_safe(memory),
            "recommendations": _json_safe([
                _mapping(item) for item in recommendations
            ]),
            "errors": _json_safe(errors),
        }
        archive = _archive_daily_report(
            store,
            report,
            report_date=report_date,
            report_directory=_report_directory(daily_report_dir, root, runtime_config),
            run_started_at=run_started_at,
        )
        return {
            "ingested": ingested,
            "unique_papers": len(pending),
            "processed": processed,
            "indexed": indexed,
            "analyzed": analyzed,
            "lookback_days": effective_lookback,
            "source_errors": source_errors,
            "document_errors": document_errors,
            "analysis_errors": analysis_errors,
            "orchestration_errors": orchestration_errors,
            "cleanup": cleanup,
            "daily_report": report,
            "daily_report_archive": archive,
            "daily_report_path": archive.get("path"),
            "evolution": evolution,
            "memory": memory,
            "recommendation_run_id": recommendation_run_id,
            "recommendations": [_json_safe(_mapping(item)) for item in recommendations],
        }


def serve_forever(
    db_path: str | Path,
    interval_seconds: int | None = None,
    limit: int = 10,
    sources: Iterable[PaperSource] = (),
    *,
    auto_download: bool = True,
    auto_analysis: bool = True,
    retention_days: int = 7,
    project_root: str | Path | None = None,
    lookback_days: float | None = None,
    analysis_kind: str | None = None,
    daily_report_dir: str | Path | None = None,
    schedule: bool | None = None,
    schedule_time: str | None = None,
    config: LibraryConfig | None = None,
    now_fn: Callable[[], datetime] | None = None,
    sleep_fn: Callable[[float], None] | None = None,
    max_runs: int | None = None,
    prepare_only: bool = False,
) -> None:
    """Keep the worker alive with a local 05:00 schedule or legacy intervals.

    The existing CLI passes 86400 by default. That value therefore selects the
    new local-time schedule; any other explicit interval retains the old
    immediate-run/periodic-sleep behavior. ``max_runs``, ``now_fn`` and
    ``sleep_fn`` are intentionally injectable for deterministic tests.
    """
    sources = tuple(sources)
    root = _project_root(db_path, project_root)
    runtime_config = config or LibraryConfig.from_environment(root)
    interval = max(
        1,
        int(
            runtime_config.worker_interval_seconds
            if interval_seconds is None
            else interval_seconds
        ),
    )
    if schedule is None:
        schedule = runtime_config.schedule_enabled and (
            interval_seconds is None or interval_seconds == DEFAULT_INTERVAL_SECONDS
        )
    configured_schedule_time = normalize_schedule_time(
        schedule_time or runtime_config.schedule_time
    )
    clock = now_fn or _local_now
    sleeper = sleep_fn or time.sleep
    run_count = 0
    if max_runs is not None and max_runs <= 0:
        return

    while True:
        if schedule:
            current = _as_aware(clock())
            scheduled_at = next_scheduled_run(current, configured_schedule_time)
            delay = max(0.0, (scheduled_at - current).total_seconds())
            sleeper(delay)
            result = run_once(
                db_path,
                sources=sources,
                limit=limit,
                auto_download=auto_download,
                auto_analysis=auto_analysis,
                retention_days=retention_days,
                project_root=root,
                lookback_days=lookback_days,
                analysis_kind=analysis_kind,
                daily_report_dir=daily_report_dir,
                config=runtime_config,
                now=scheduled_at,
                prepare_only=prepare_only,
            )
        else:
            result = run_once(
                db_path,
                sources=sources,
                limit=limit,
                auto_download=auto_download,
                auto_analysis=auto_analysis,
                retention_days=retention_days,
                project_root=root,
                lookback_days=lookback_days,
                analysis_kind=analysis_kind,
                daily_report_dir=daily_report_dir,
                config=runtime_config,
                prepare_only=prepare_only,
            )
        print(result, flush=True)
        run_count += 1
        if max_runs is not None and run_count >= max_runs:
            return
        if not schedule:
            sleeper(interval)


__all__ = [
    "DEFAULT_INTERVAL_SECONDS",
    "DEFAULT_LOOKBACK_DAYS",
    "DEFAULT_SCHEDULE_TIME",
    "next_run_at",
    "next_scheduled_run",
    "run_once",
    "serve_forever",
]
