"""Runtime configuration kept small and environment-driven."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def _bool(name: str, default: bool) -> bool:
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().lower() not in {"0", "false", "no", "off"}


def _int(name: str, default: int, minimum: int = 0, maximum: int = 1_000_000) -> int:
    try:
        return max(minimum, min(maximum, int(os.getenv(name, str(default)))))
    except ValueError:
        return default


@dataclass(frozen=True)
class LibraryConfig:
    root: Path = ROOT
    db_path: Path = ROOT / "data" / "runtime" / "library.db"
    data_dir: Path = ROOT / "data"
    retention_days: int = 7
    auto_download: bool = True
    auto_analysis: bool = True
    analysis_kind: str = "summary"
    memory_path: Path = ROOT / "data" / "user" / "memory.md"
    web_host: str = "127.0.0.1"
    web_port: int = 8787

    @classmethod
    def from_environment(cls, root: Path | None = None) -> "LibraryConfig":
        project_root = root or ROOT
        data_dir = Path(os.getenv("LIBRARY_DATA_DIR", str(project_root / "data")))
        return cls(
            root=project_root,
            db_path=Path(os.getenv("LIBRARY_DB", str(data_dir / "runtime" / "library.db"))),
            data_dir=data_dir,
            retention_days=_int("LIBRARY_ARXIV_RETENTION_DAYS", 7, 1, 3650),
            auto_download=_bool("LIBRARY_AUTO_DOWNLOAD", True),
            auto_analysis=_bool("LIBRARY_AUTO_ANALYSIS", True),
            analysis_kind=os.getenv("LIBRARY_ANALYSIS_KIND", "summary").strip() or "summary",
            memory_path=Path(os.getenv("LIBRARY_MEMORY_PATH", str(data_dir / "user" / "memory.md"))),
            web_host=os.getenv("LIBRARY_WEB_HOST", "127.0.0.1"),
            web_port=_int("LIBRARY_WEB_PORT", 8787, 1, 65535),
        )

