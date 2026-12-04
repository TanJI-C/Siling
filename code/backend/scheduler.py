"""Background scheduling for the local research-library worker.

The scheduler owns no paper state.  Each run delegates to ``worker.run_once``
which opens the application store through the normal service boundary and
archives the resulting report.  Keeping the scheduler separate makes the
manual HTTP trigger and the 05:00 timer share exactly the same pipeline.
"""

from __future__ import annotations

import threading
import uuid
from dataclasses import asdict, is_dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping

from backend.config import LibraryConfig
from backend.sources.arxiv import configured_sources
from backend.worker import next_scheduled_run, run_once


DEFAULT_MANUAL_LIMIT = 20
MAX_MANUAL_LIMIT = 200


def _jsonable(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, Path):
        return str(value)
    if is_dataclass(value):
        return _jsonable(asdict(value))
    if isinstance(value, Mapping):
        return {str(key): _jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_jsonable(item) for item in value]
    converter = getattr(value, "to_dict", None)
    if callable(converter):
        return _jsonable(converter())
    return str(value)


def _timestamp(value: datetime | None = None) -> str:
    current = value or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.astimezone()
    return current.astimezone(timezone.utc).isoformat()


def _normalize_limit(value: Any, default: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        parsed = default
    return max(1, min(MAX_MANUAL_LIMIT, parsed))


def _normalize_lookback(value: Any, default: float | None) -> float | None:
    """Accept a number, or choose the broadest value from a UI option list."""
    if value is None:
        return default
    candidates = value if isinstance(value, (list, tuple, set, frozenset)) else (value,)
    parsed: list[float] = []
    for candidate in candidates:
        try:
            number = float(candidate)
        except (TypeError, ValueError):
            continue
        if number > 0:
            parsed.append(number)
        elif number == 0:
            return None
    if not parsed:
        return default
    return max(0.1, min(3650.0, max(parsed)))


class SchedulerBusyError(RuntimeError):
    """Raised when a second worker run is requested before the first ends."""

    status_code = 409

    def __init__(self, details: Mapping[str, Any]):
        super().__init__("a worker run is already in progress")
        self.details = dict(details)


class WorkerScheduler:
    """Run the complete worker once in the background or every local day."""

    def __init__(
        self,
        db_path: str | Path,
        *,
        project_root: str | Path | None = None,
        config: LibraryConfig | None = None,
        sources: Iterable[Any] | None = None,
        limit: int = DEFAULT_MANUAL_LIMIT,
        profile_id: str = "default",
        start: bool = True,
        now_fn: Callable[[], datetime] | None = None,
    ) -> None:
        self.db_path = Path(db_path).expanduser()
        self.project_root = Path(project_root or LibraryConfig.root).expanduser().resolve()
        self.config = config or LibraryConfig.from_environment(self.project_root)
        self.sources = tuple(configured_sources() if sources is None else sources)
        self.limit = _normalize_limit(limit, DEFAULT_MANUAL_LIMIT)
        self.profile_id = profile_id
        self._now_fn = now_fn or (lambda: datetime.now().astimezone())
        self._lock = threading.RLock()
        self._stop_event = threading.Event()
        self._running = False
        self._run_id = ""
        self._started_at: str | None = None
        self._finished_at: str | None = None
        self._last_result: dict[str, Any] | None = None
        self._last_error: str | None = None
        self._worker_thread: threading.Thread | None = None
        self._schedule_thread: threading.Thread | None = None
        if start and self.config.schedule_enabled:
            self._schedule_thread = threading.Thread(
                target=self._schedule_loop,
                name="research-library-scheduler",
                daemon=True,
            )
            self._schedule_thread.start()

    def status(self) -> dict[str, Any]:
        with self._lock:
            now = self._now_fn()
            next_run = None
            if self.config.schedule_enabled:
                next_run = next_scheduled_run(now, self.config.schedule_time).isoformat()
            return {
                "enabled": bool(self.config.schedule_enabled),
                "configured": True,
                "daily_at": self.config.schedule_time,
                "timezone": "local",
                "lookback_days": self.config.arxiv_lookback_days,
                "source_names": [str(getattr(source, "name", "source")) for source in self.sources],
                "trigger_available": True,
                "running": self._running,
                "run_id": self._run_id or None,
                "started_at": self._started_at,
                "finished_at": self._finished_at,
                "next_run_at": next_run,
                "last_result": self._last_result,
                "last_error": self._last_error,
                "source": "worker_scheduler",
            }

    def trigger(self, payload: Mapping[str, Any] | None = None) -> dict[str, Any]:
        options = dict(payload or {})
        with self._lock:
            if self._running:
                raise SchedulerBusyError(self.status())
            run_id = f"worker-{uuid.uuid4().hex}"
            started_at = _timestamp()
            self._running = True
            self._run_id = run_id
            self._started_at = started_at
            self._finished_at = None
            self._last_result = None
            self._last_error = None
            self._worker_thread = threading.Thread(
                target=self._execute,
                args=(run_id, options),
                name=f"research-library-worker-{run_id[-8:]}",
                daemon=True,
            )
            self._worker_thread.start()
            return {
                "run_id": run_id,
                "status": "accepted",
                "running": True,
                "started_at": started_at,
            }

    def close(self) -> None:
        """Stop future scheduled runs and give the timer thread time to exit."""
        self._stop_event.set()
        schedule_thread = self._schedule_thread
        if schedule_thread is not None and schedule_thread is not threading.current_thread():
            schedule_thread.join(timeout=1.0)
        worker_thread = self._worker_thread
        if worker_thread is not None and worker_thread is not threading.current_thread():
            worker_thread.join(timeout=1.0)

    def _schedule_loop(self) -> None:
        while not self._stop_event.is_set():
            current = self._now_fn()
            scheduled_at = next_scheduled_run(current, self.config.schedule_time)
            delay = max(0.0, (scheduled_at - current).total_seconds())
            if self._stop_event.wait(delay):
                return
            try:
                self.trigger({"source": "scheduled"})
            except SchedulerBusyError:
                # A manual or previous scheduled run owns the pipeline. The
                # next daily occurrence will provide another retry opportunity.
                continue

    def _execute(self, run_id: str, payload: Mapping[str, Any]) -> None:
        result: dict[str, Any] | None = None
        error: str | None = None
        try:
            lookback = _normalize_lookback(
                payload.get("lookback_days"),
                self.config.arxiv_lookback_days,
            )
            result = _jsonable(
                run_once(
                    self.db_path,
                    sources=self.sources,
                    limit=_normalize_limit(payload.get("limit"), self.limit),
                    profile_id=self.profile_id,
                    auto_download=self.config.auto_download,
                    auto_analysis=self.config.auto_analysis,
                    retention_days=self.config.retention_days,
                    project_root=self.project_root,
                    lookback_days=lookback,
                    analysis_kind=self.config.analysis_kind,
                    daily_report_dir=self.config.daily_report_dir,
                    config=self.config,
                )
            )
            if not isinstance(result, Mapping):
                result = {"value": result}
            result = self._result_summary(dict(result))
        except Exception as exc:  # noqa: BLE001 - status exposes failed runs to the UI
            error = str(exc)[:1000]
        with self._lock:
            if self._run_id != run_id:
                return
            self._running = False
            self._finished_at = _timestamp()
            self._last_result = result
            self._last_error = error

    @staticmethod
    def _result_summary(result: Mapping[str, Any]) -> dict[str, Any]:
        report = result.get("daily_report")
        report_status = report.get("status") if isinstance(report, Mapping) else None
        return {
            "status": report_status or ("completed" if not result.get("errors") else "partial"),
            "counts": result.get("daily_report", {}).get("counts", {})
            if isinstance(result.get("daily_report"), Mapping)
            else {
                key: result.get(key)
                for key in ("ingested", "unique_papers", "processed", "indexed", "analyzed")
            },
            "lookback_days": result.get("lookback_days"),
            "daily_report_archive": result.get("daily_report_archive"),
            "errors": [
                *list(result.get("source_errors", []) or []),
                *list(result.get("document_errors", []) or []),
                *list(result.get("analysis_errors", []) or []),
                *list(result.get("orchestration_errors", []) or []),
            ],
        }


Scheduler = WorkerScheduler


__all__ = ["Scheduler", "SchedulerBusyError", "WorkerScheduler"]
