"""Runtime configuration kept small and environment-driven."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path

from backend.core import env_bool, env_float, env_int


ROOT = Path(__file__).resolve().parents[2]
_ENV_KEY = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
DEFAULT_DOCUMENT_PARSER = "default"
DEFAULT_MINERU_BACKEND = "pipeline"
DEFAULT_MINERU_TIMEOUT = 120.0
DEFAULT_MINERU_API_URL = "https://mineru.net"


def _read_env_entries(env_path: Path) -> dict[str, str] | None:
    if not env_path.is_file():
        return None
    try:
        lines = env_path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return None
    values: dict[str, str] = {}
    for raw_line in lines:
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        key, separator, value = line.partition("=")
        key = key.strip()
        if not separator or not _ENV_KEY.fullmatch(key):
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        elif " #" in value:
            value = value.split(" #", 1)[0].rstrip()
        values[key] = value
    return values


def parse_env_file(path: str | Path) -> dict[str, str]:
    """Parse simple KEY=VALUE entries from an env file without mutating os.environ."""
    return _read_env_entries(Path(path)) or {}


def load_local_env(path: str | Path | None = None) -> Path | None:
    """Load simple KEY=VALUE settings from the project-local .env file.

    Existing process environment values win, so deployment-specific settings
    can still be supplied by the shell or process manager.
    """
    env_path = Path(path) if path is not None else ROOT / ".env"
    entries = _read_env_entries(env_path)
    if entries is None:
        return None
    for key, value in entries.items():
        os.environ.setdefault(key, value)
    return env_path


load_local_env()


_bool = env_bool


def _int(name: str, default: int, minimum: int = 0, maximum: int = 1_000_000) -> int:
    return env_int(name, default, minimum, maximum)


def _float(
    name: str,
    default: float,
    minimum: float = 0.0,
    maximum: float = 1_000_000.0,
) -> float:
    return env_float(name, default, minimum, maximum)


def _optional_text(name: str) -> str | None:
    value = os.getenv(name)
    if value is None:
        return None
    return value.strip() or None


def normalize_document_parser(value: str | None) -> str:
    """Return the supported parser selector without enabling unknown parsers."""
    parser = str(value or "").strip().lower()
    return "mineru" if parser in {"mineru", "mineru-api", "mineru_api"} else DEFAULT_DOCUMENT_PARSER


def _lookback_days(name: str = "SILING_ARXIV_LOOKBACK_DAYS") -> float | None:
    """Read a bounded crawl window while retaining the source's full-history escape hatch."""
    raw = os.getenv(name, "3").strip().lower()
    if raw in {"all", "none", "0"}:
        return None
    try:
        return max(0.1, min(3650.0, float(raw)))
    except ValueError:
        return 3.0


def normalize_schedule_time(value: str | None, default: str = "05:00") -> str:
    """Return a stable local ``HH:MM`` schedule value or the supplied default."""
    raw = str(value or "").strip()
    try:
        hour_text, minute_text = raw.split(":", 1)
        hour = int(hour_text)
        minute = int(minute_text)
        if not (0 <= hour <= 23 and 0 <= minute <= 59):
            raise ValueError
    except (AttributeError, TypeError, ValueError):
        if raw != default:
            return normalize_schedule_time(default, "05:00")
        return "05:00"
    return f"{hour:02d}:{minute:02d}"


@dataclass(frozen=True)
class LibraryConfig:
    root: Path = ROOT
    db_path: Path = ROOT / "data" / "runtime" / "siling.db"
    data_dir: Path = ROOT / "data"
    retention_days: int = 7
    arxiv_lookback_days: float | None = 3.0
    auto_download: bool = True
    auto_analysis: bool = True
    analysis_kind: str = "summary"
    llm_model_effort: str | None = None
    document_parser: str = DEFAULT_DOCUMENT_PARSER
    mineru_api_url: str | None = None
    mineru_api_token: str | None = field(default=None, repr=False, compare=False)
    mineru_backend: str = DEFAULT_MINERU_BACKEND
    mineru_timeout: float = DEFAULT_MINERU_TIMEOUT
    daily_window_days: int = 3
    daily_run_hour: int = 5
    daily_run_minute: int = 0
    scheduler_poll_seconds: int = 60
    schedule_time: str = "05:00"
    schedule_enabled: bool = True
    worker_interval_seconds: int = 86400
    daily_report_dir: Path = ROOT / "data" / "output" / "daily_reports"
    memory_path: Path = ROOT / "data" / "user" / "memory.md"
    web_host: str = "127.0.0.1"
    web_port: int = 8787

    @property
    def mineru_selected(self) -> bool:
        """Whether the future document adapter has been selected by config."""
        return self.document_parser == "mineru"

    @property
    def mineru_configured(self) -> bool:
        """Whether the selected MinerU adapter has an API URL to connect to."""
        if not self.mineru_selected or not self.mineru_api_url:
            return False
        # Local MinerU servers do not need a bearer token. The hosted API does.
        hosted = "mineru.net" in self.mineru_api_url.lower()
        return bool(self.mineru_api_token) or not hosted

    def mineru_public_dict(self) -> dict[str, object]:
        """Return diagnostic MinerU settings without exposing the secret token."""
        return {
            "selected": self.mineru_selected,
            "configured": self.mineru_configured,
            "api_url": self.mineru_api_url,
            "backend": self.mineru_backend,
            "timeout": self.mineru_timeout,
            "token_configured": bool(self.mineru_api_token),
        }

    @classmethod
    def from_environment(cls, root: Path | None = None) -> "LibraryConfig":
        project_root = root or ROOT
        load_local_env(project_root / ".env")
        data_dir = Path(os.getenv("SILING_DATA_DIR", str(project_root / "data")))
        daily_window_days = _int("SILING_DAILY_WINDOW_DAYS", 3, 1, 30)
        daily_run_hour = _int("SILING_DAILY_RUN_HOUR", 5, 0, 23)
        daily_run_minute = _int("SILING_DAILY_RUN_MINUTE", 0, 0, 59)
        configured_schedule = os.getenv(
            "SILING_WORKER_SCHEDULE_TIME",
            os.getenv(
                "SILING_SCHEDULE_TIME",
                f"{daily_run_hour:02d}:{daily_run_minute:02d}",
            ),
        )
        arxiv_lookback = (
            _lookback_days()
            if "SILING_ARXIV_LOOKBACK_DAYS" in os.environ
            else float(daily_window_days)
        )
        mineru_token = (
            _optional_text("MINERU_API_TOKEN")
            or _optional_text("MINERU_API_KEY")
        )
        mineru_url = _optional_text("MINERU_API_URL")
        if mineru_url is None and mineru_token:
            mineru_url = DEFAULT_MINERU_API_URL
        return cls(
            root=project_root,
            db_path=Path(os.getenv("SILING_DB", str(data_dir / "runtime" / "siling.db"))),
            data_dir=data_dir,
            retention_days=_int("SILING_ARXIV_RETENTION_DAYS", 7, 1, 3650),
            arxiv_lookback_days=arxiv_lookback,
            auto_download=_bool("SILING_AUTO_DOWNLOAD", True),
            auto_analysis=_bool("SILING_AUTO_ANALYSIS", True),
            analysis_kind=os.getenv("SILING_ANALYSIS_KIND", "summary").strip() or "summary",
            llm_model_effort=(
                os.getenv(
                    "SILING_LLM_MODEL_EFFORT",
                    os.getenv("SILING_LLM_REASONING_EFFORT", ""),
                ).strip()
                or None
            ),
            document_parser=normalize_document_parser(
                os.getenv("SILING_DOCUMENT_PARSER", DEFAULT_DOCUMENT_PARSER)
            ),
            mineru_api_url=mineru_url,
            mineru_api_token=mineru_token,
            mineru_backend=(
                os.getenv("MINERU_BACKEND", DEFAULT_MINERU_BACKEND).strip()
                or DEFAULT_MINERU_BACKEND
            ),
            mineru_timeout=_float("MINERU_TIMEOUT", DEFAULT_MINERU_TIMEOUT, 1.0, 3600.0),
            daily_window_days=daily_window_days,
            daily_run_hour=daily_run_hour,
            daily_run_minute=daily_run_minute,
            scheduler_poll_seconds=_int("SILING_SCHEDULER_POLL_SECONDS", 60, 5, 3600),
            schedule_time=normalize_schedule_time(configured_schedule),
            schedule_enabled=_bool("SILING_WORKER_SCHEDULE_ENABLED", True),
            worker_interval_seconds=_int(
                "SILING_WORKER_INTERVAL_SECONDS",
                86400,
                1,
                31 * 86400,
            ),
            daily_report_dir=Path(
                os.getenv("SILING_DAILY_REPORT_DIR", str(data_dir / "output" / "daily_reports"))
            ),
            memory_path=Path(os.getenv("SILING_MEMORY_PATH", str(data_dir / "user" / "memory.md"))),
            web_host=os.getenv("SILING_WEB_HOST", "127.0.0.1"),
            web_port=_int("SILING_WEB_PORT", 8787, 1, 65535),
        )
