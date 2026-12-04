"""File/CLI handoff between deterministic collection and Codex reading."""
from __future__ import annotations

import json
import hashlib
import os
import tempfile
import uuid
from datetime import date, timedelta
from pathlib import Path

from backend.config import LibraryConfig
from backend.evolution.models import utc_now
from backend.evolution.store import SQLiteStore


def _write_json(path: Path, value: dict) -> Path:
    path = path.expanduser().resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        json.dump(value, stream, ensure_ascii=False, indent=2, default=str)
        stream.write("\n")
    os.replace(temporary, path)
    return path


def save_preparation(data_dir: Path, preparation: dict) -> Path:
    day = date.fromisoformat(preparation["date"]).isoformat()
    # Separate run files preserve earlier collected papers on a failed retry.
    return _write_json(
        data_dir / "output" / "preparations" / day / f"{uuid.uuid4().hex}.json",
        preparation,
    )


def export_daily_input(store: SQLiteStore, config: LibraryConfig, day: str, output: Path) -> dict:
    from backend.worker import _preference_context

    day = date.fromisoformat(day).isoformat()
    runs = []
    for path in sorted((config.data_dir / "output" / "preparations" / day).glob("*.json")):
        runs.append(json.loads(path.read_text(encoding="utf-8")))
    runs.sort(key=lambda item: item["generated_at"])
    paper_ids = list(dict.fromkeys(item["paper_id"] for run in runs for item in run["papers"]))
    archived = store.get_daily_report(day)
    selection = "preparation_runs"
    if not runs:
        paper_ids = (archived or {}).get("paper_ids", [])
        selection = "archived_report" if archived else "no_preparation"
    preferences, errors = _preference_context(store, "default")
    papers = []
    evidence_dir = output.expanduser().resolve().parent / f"{output.stem}-evidence"
    for paper_id in paper_ids:
        paper = store.get_paper(paper_id)
        if paper is None:
            errors.append({"paper_id": paper_id, "error": "paper metadata unavailable"})
            continue
        chunks = store.list_document_chunks(paper_id, limit=100_000)
        artifact = store.get_document_artifact(paper_id)
        # Generated filenames avoid interpreting source IDs as filesystem paths.
        key = hashlib.sha256(paper_id.encode()).hexdigest()[:24]
        evidence = _write_json(evidence_dir / f"{key}.json", {
            "paper_id": paper_id, "chunks": chunks,
            "coverage": "export_limit_reached" if len(chunks) == 100_000 else "all_stored_chunks",
        })
        papers.append({
            **paper.to_dict(), "artifact": artifact,
            "evidence_file": str(evidence), "chunk_count": len(chunks),
            "evidence_status": "local_chunks" if chunks else "metadata_only",
        })
    recent = store.list_daily_reports(
        start_date=(date.fromisoformat(day) - timedelta(days=14)).isoformat(),
        end_date=(date.fromisoformat(day) - timedelta(days=1)).isoformat(),
        page_size=20,
    )["items"]
    value = {
        "schema": "research-library.codex-input.v1", "date": day,
        "generated_at": utc_now(), "selection": selection,
        "preparation_runs": runs, "papers": papers, "preferences": preferences,
        "pending_memory_proposals": [item.to_dict() for item in store.list_memory_proposals(status="pending", limit=100)],
        "human_memory": config.memory_path.read_text(encoding="utf-8") if config.memory_path.exists() else None,
        "recent_reports": [{"date": item["report_date"], "paper_ids": item["paper_ids"]} for item in recent],
        "existing_report": archived,
        "errors": errors,
    }
    path = _write_json(output, value)
    return {"input_path": str(path), "paper_count": len(papers), "selection": selection, "errors": errors}


def archive_report(store: SQLiteStore, day: str, path: Path, paper_ids: list[str], status: str) -> dict:
    day = date.fromisoformat(day).isoformat()
    content = path.read_text(encoding="utf-8")
    if not content.strip():
        raise ValueError("report must not be empty")
    for paper_id in paper_ids:
        if store.get_paper(paper_id) is None:
            raise ValueError(f"unknown paper_id: {paper_id}")
    stored = store.save_daily_report(
        day, content, paper_ids=paper_ids, status=status, generated_at=utc_now(),
        metadata={"author": "codex", "format": "markdown", "source_file": str(path.resolve())},
    )
    return {"report_id": stored["report_id"], "date": day, "status": status, "paper_ids": stored["paper_ids"]}


def propose_memory(store: SQLiteStore, path: Path, profile_id: str, model: str | None) -> dict:
    from backend.evolution.proposals import parse_proposals

    raw_text = path.read_text(encoding="utf-8")
    run_id = store.start_llm_run(
        "codex_preference_proposal", model, "codex-memory.v1",
        hashlib.sha256(raw_text.encode()).hexdigest(),
    )
    try:
        raw = json.loads(raw_text)
        proposals = parse_proposals(raw, profile_id=profile_id, source_event_id=None, llm_run_id=run_id)
        if any(not proposal.evidence for proposal in proposals):
            raise ValueError("Codex proposals require evidence containing the user's words and conversation reference")
        ids = [store.save_memory_proposal(item) for item in proposals]
        store.finish_llm_run(run_id, "succeeded", output=raw)
    except Exception as exc:
        store.finish_llm_run(run_id, "failed", error=str(exc))
        raise
    return {"proposal_ids": ids, "llm_run_id": run_id, "status": "pending"}
