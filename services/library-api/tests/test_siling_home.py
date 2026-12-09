from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from backend.config import (
    LibraryConfig,
    find_code_root,
    load_local_env,
    resolve_siling_home,
)
from backend.documents.service import DocumentService
from backend.evolution.store import SQLiteStore
from backend.notes.service import NotesService


class SilingHomeResolutionTests(unittest.TestCase):
    def test_find_code_root_supports_both_plan_b_and_legacy_layouts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            monorepo = base / "siling-mono"
            (monorepo / "services" / "library-api" / "backend").mkdir(parents=True)
            legacy = base / "siling-legacy"
            (legacy / "code" / "backend").mkdir(parents=True)

            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("SILING_CODE_ROOT", None)
                self.assertEqual(
                    find_code_root(monorepo / "services" / "library-api" / "backend"),
                    monorepo,
                )
                self.assertEqual(
                    find_code_root(legacy / "code" / "backend"),
                    legacy,
                )

    def test_resolve_siling_home_prefers_env_then_data_then_legacy_without_apfs_false_positive(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            repo = base / "Siling"
            repo.mkdir()

            # 1. Fresh empty repo defaults to <repo>/Data
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("SILING_HOME", None)
                os.environ.pop("SILING_LIBRARY_ROOT", None)
                self.assertEqual(resolve_siling_home(repo), repo / "Data")

            # 2. Legacy layout with lowercase data/runtime/siling.db must NOT mis-detect <repo>/Data on APFS
            (repo / "data" / "runtime").mkdir(parents=True)
            (repo / "data" / "runtime" / "siling.db").write_bytes(b"")
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("SILING_HOME", None)
                os.environ.pop("SILING_LIBRARY_ROOT", None)
                self.assertEqual(resolve_siling_home(repo), repo)

            # 3. Migrated Plan B layout (<repo>/Data/data + <repo>/Data/papers)
            repo_v2 = base / "SilingV2"
            (repo_v2 / "Data" / "data" / "runtime").mkdir(parents=True)
            (repo_v2 / "Data" / "papers").mkdir(parents=True)
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("SILING_HOME", None)
                os.environ.pop("SILING_LIBRARY_ROOT", None)
                self.assertEqual(resolve_siling_home(repo_v2), repo_v2 / "Data")

            # 4. Explicit SILING_HOME overrides everything
            external = base / "ExternalVault"
            external.mkdir()
            with mock.patch.dict(os.environ, {"SILING_HOME": str(external)}, clear=False):
                self.assertEqual(resolve_siling_home(repo_v2), external)

    def test_config_and_services_operate_under_separated_siling_home(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            code_repo = base / "Siling"
            data_home = code_repo / "Data"
            (code_repo / "services" / "library-api" / "backend").mkdir(parents=True)
            (data_home / "data" / "runtime").mkdir(parents=True)
            (data_home / "papers").mkdir(parents=True)
            (code_repo / ".env").write_text("SILING_WEB_PORT=8899\nSILING_TEST_SHARED=from_code\n", encoding="utf-8")
            (data_home / ".env").write_text("SILING_TEST_SHARED=from_home\n", encoding="utf-8")

            env_override = {
                "SILING_CODE_ROOT": str(code_repo),
                "SILING_HOME": str(data_home),
            }
            with mock.patch.dict(os.environ, env_override, clear=False):
                for key in ("SILING_DB", "SILING_DATA_DIR", "SILING_WEB_PORT", "SILING_TEST_SHARED"):
                    os.environ.pop(key, None)
                load_local_env()
                self.assertEqual(os.environ.get("SILING_TEST_SHARED"), "from_home")
                self.assertEqual(os.environ.get("SILING_WEB_PORT"), "8899")

                cfg = LibraryConfig.from_environment()
                self.assertEqual(cfg.code_root, code_repo)
                self.assertEqual(cfg.root, data_home)
                self.assertEqual(cfg.data_dir, data_home / "data")
                self.assertEqual(cfg.db_path, data_home / "data" / "runtime" / "siling.db")
                self.assertEqual(cfg.web_port, 8899)

                with SQLiteStore(cfg.db_path) as store:
                    doc_svc = DocumentService(store)
                    self.assertEqual(doc_svc.root, data_home)
                    self.assertEqual(doc_svc.artifact_root, data_home / "data" / "processed" / "documents")

                    notes_svc = NotesService(store, cfg.data_dir / "user" / "notes")
                    self.assertEqual(notes_svc.library_root, data_home)


if __name__ == "__main__":
    unittest.main()
