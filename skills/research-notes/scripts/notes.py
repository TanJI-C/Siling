#!/usr/bin/env python3
"""Locate the library once and forward to its public notes CLI from any cwd."""
from __future__ import annotations

import argparse
import os
import runpy
import sys
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--library-root", type=Path)
    parser.add_argument("--db", type=Path)
    parser.add_argument("--notes-dir", type=Path)
    options, remaining = parser.parse_known_args()
    checkout = Path(__file__).resolve().parents[3]
    root = options.library_root or Path(
        os.environ.get("SILING_CODE_ROOT")
        or os.environ.get("RESEARCH_LIBRARY_ROOT")
        or str(checkout)
    )
    root = root.expanduser().resolve()
    backend_parent = None
    for candidate in (root / "services" / "library-api", root / "code"):
        if (candidate / "backend" / "notes" / "cli.py").is_file():
            backend_parent = candidate
            break
    if backend_parent is None:
        parser.error("Siling backend not found; set SILING_CODE_ROOT or --library-root")
    sys.path.insert(0, str(backend_parent))
    sys.argv = [str(backend_parent / "backend" / "cli.py")]
    if options.db:
        sys.argv += ["--db", str(options.db.expanduser().resolve())]
    sys.argv += ["notes"]
    if options.notes_dir:
        sys.argv += ["--notes-dir", str(options.notes_dir.expanduser().resolve())]
    sys.argv += remaining
    runpy.run_module("backend.cli", run_name="__main__")


if __name__ == "__main__":
    main()
