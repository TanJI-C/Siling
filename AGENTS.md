# AGENTS.md

## Project

This repository is a local personal research library and a continuously
evolving research assistant. The PDFs and hand-curated topic directories under
`papers/` are part of the corpus and must remain intact. The Python
backend manages paper metadata, document extraction, search, analysis,
recommendations, and preference/memory evolution. The static frontend talks to
the backend HTTP API.

## Start Here

Work from the repository root:

```bash
pwd
git status --short --branch
export PYTHONPATH=code
python3 -m backend.cli --help
```

Before a cross-module change, read:

- `README.md` for the current operational entry points;
- `docs/ARCHITECTURE.md` for data flow and ownership;
- `docs/INTERFACES.md` for backend/API contracts;
- `docs/DIRECTORY_STRUCTURE.md` for storage layout;
- `skills/research-library/SKILL.md` for local library responsibilities, safety
  boundaries, and doc/skill routing.

The worktree is intentionally in progress at handoff and contains existing
uncommitted user changes. Treat them as user-owned: inspect `git diff` before
editing overlapping files, and never reset, checkout, or broadly clean the
worktree.

## Single-Paper Reading

When a user sends a new paper PDF or link for explanation or import, follow
`docs/SINGLE_PAPER_WORKFLOW.md` and `docs/PAPER_READING_GUIDE.md` (via
`skills/paper-reading/`). Use Codex for reading and interpretation, existing
CLI interfaces for preparation, and independent local reading notes.

## Unified Markdown Note Format & Metadata

All Agent-summarized or Agent-generated Markdown notes across this repository
(paper reading notes, `具身学习日志/` topic/meeting/reference/daily notes,
research notes, and synthesis reports) must follow
`docs/NOTE_METADATA_SPEC.md`:
- Include valid `snake_case` Layer 0 YAML Frontmatter at line 1 using the
  shared retrieval fields (`type`, `title`, `topics`, `tags`,
  `research_problems`, `retrieval_summary`, `retrieval_keywords`,
  `retrieval_questions`, etc.) plus type-specific extensions.
- Keep a single authoritative document per concern and reference it rather than
  repeating rules:
  - 5-section deep paper reading: `docs/PAPER_READING_GUIDE.md` (used by
    `skills/paper-reading/`);
  - Full layered paper reading notes & cross-paper comparisons:
    `docs/PAPER_NOTE_GUIDE.md` + `docs/PAPER_NOTE_TEMPLATE.md` (used by
    `skills/paper-reading-note/`).
- Different topics and document types keep their own appropriate body
  structure while preserving evidence boundaries (`Source facts` /
  `Model inferences` / `Unverified questions`) and progressive retrieval.

## Personal Reading Queue

For requests to 加入待读 or 标记读完, use `papers/待读/待读清单.md`.
Keep related articles, original paper links, and PDFs together as described
in the checklist. Mark completion on the existing row when the user reports
finishing it, and preserve the row and its materials in place.

## Chat-first Research Notes

When the user asks to record, find, supplement, organize, archive, restore, or
export research notes through chat, read `skills/research-notes/SKILL.md` and use
the public `python3 -m backend.cli notes` commands. This is also the routing
fallback if a newly installed skill has not appeared in the current skill list.
User phrases such as “记一下” authorize saving; do not ask for confirmation again.
Ordinary discussion does not authorize automatic capture of all chat history.

The notes service owns its tables in the existing application database. Reading
Markdown under `data/user/notes/views/` is generated; do not edit it directly.
Notes are independent of paper cleanup and preference memory. Do not claim that
linking a paper protects its source files from retention cleanup.

## Frontend Layout & Standard Component Engineering

For any frontend UI, layout, stylesheet, or interactive component change in
`code/dsh-workspace/` or `code/frontend/`, follow
`skills/frontend-engineering/SKILL.md` and the authoritative
`docs/FRONTEND_ENGINEERING_GUIDE.md` (which defines lightweight vs. full tiers,
source benchmarking, completeness contracts, visual design, and acceptance gates):

- **Source First, not merely reuse first.** For full tasks (new pages, standard
  components, substantial redesigns, or local components with missing standard
  capabilities), inspect existing repo code and targeted real open-source
  implementations/reference code (local `node_modules/`, core OSS files, or
  application-level UI modules/workflows) before coding; do not substitute
  READMEs, star counts, or memory. Follow the guide's `source-check: blocked`
  fallback if external sources are inaccessible.
- **Complete the feature, not just the literal prompt.** Infer baseline
  `Core` / `Standard` capabilities from comparable implementations and user
  workflows; state an internal Spec-First contract before coding, make routine
  engineering/UX decisions autonomously, and never silently omit standard
  behaviors or hide unfixed gaps as Non-Goals.
- **Reuse & visual quality.** Reuse shared components and semantic tokens
  (`--dsw-*` / `body[data-ds-dark-theme]` or `code/frontend/styles.css`); never
  invent parallel Agent Chat windows or patch `code/deepseek-harness/`. Design
  for information hierarchy, usability, and constrained viewports.
- **Own the result end to end.** Run builds/tests, render and visually inspect
  real browser screenshots across viewports/themes/stress states, perform an
  independent review pass on full tasks, and report honest completion status
  with evidence. Small low-risk fixes follow the guide's lightweight path.

## Repository Map

- `papers/`: all local PDFs, paper collections, and paper-related attachments.
- `code/backend/evolution/`: paper records, SQLite persistence, feedback-driven
  profile evolution, recommendations, memory proposals, and optional mirrors.
- `code/backend/documents/`: PDF download, parsing, page-aware sections/chunks,
  artifact persistence, and protected retention cleanup.
- `code/backend/search/`: keyword, semantic, and hybrid retrieval over processed
  chunks, with source locations for citations.
- `code/backend/analysis/`: source-bounded summaries, ideas, discussions, and paper
  questions; model output is validated and persisted as a versioned result.
- `code/backend/sources/`: source adapters, including the bounded arXiv crawler.
- `code/backend/web.py`: JSON API and static frontend serving; the UI must not read
  SQLite directly.
- `code/backend/worker.py`: one-shot or scheduled ingestion, processing, indexing,
  analysis, cleanup, evolution, and recommendation orchestration.
- `code/frontend/`: static library, search, reader, inbox, and memory views.
- `data/catalog/`: generated inventories and deduplication reports.
- `data/processed/`: downloaded PDFs and parsed Markdown/text/chunk artifacts.
- `data/runtime/`: local SQLite state and worker runtime files.
- `data/user/`: human-editable preferences and user-facing memory exports.
- `data/output/`: other generated output artifacts.
- `data/tmp/`: temporary local artifacts.
- `code/scripts/`: repeatable inventory and corpus-seeding utilities.
- `code/tests/`: standard-library `unittest` coverage for backend behavior and API.

## Data and Safety Boundaries

- SQLite is application-owned state. Do not open, edit, or query it directly
  with ad hoc SQL. Use `python3 -m backend.cli` or the Web API.
- Preserve source PDFs, parsed Markdown, extracted chunks, notes, metadata,
  and partial artifacts when parsing, indexing, API, or LLM work fails.
- Do not move or delete corpus files as part of normal development; preserve
  the existing paths under `papers/` unless an explicit organization task says
  otherwise.
- Before any cleanup, resolve each paper's marker/protection state through the
  API or CLI. `liked`, `saved`, and `starred` papers and their artifacts must
  be retained. Never use a broad `rm`.
- `data/user/memory.md` is a human-editable record. Accepted memories and
  pending proposals are separate; memory changes must go through the exposed
  proposal/review flow rather than direct database mutation.
- Optional Mem0, Graphiti, embedding, and LLM integrations are not local
  sources of truth. A failed optional integration must not erase or roll back
  local state.

## Common Commands

Initialize or inspect the local backend:

```bash
python3 -m backend.cli init-db
python3 code/scripts/inventory.py
python3 code/scripts/seed_local_corpus.py
```

Use the application interfaces for normal operations:

```bash
python3 -m backend.cli search --query "<query>" --mode hybrid --limit 20
python3 -m backend.cli process --paper-id <paper_id>
python3 -m backend.cli analyze --paper-id <paper_id> --kind summary
python3 -m backend.cli recommend --limit 20 --include-seen
python3 -m backend.cli profile --top 20
python3 -m backend.cli memory list
python3 -m backend.cli memory pending
python3 -m backend.cli worker --once --limit 10
python3 -m backend.cli web --host 127.0.0.1 --port 8787
```

The worker uses a seven-day overlapping arXiv `cs.DB` window by default. Use
`--no-arxiv` for local-only evolution, and use
`--arxiv-lookback-days 0` only for an explicit historical backfill. The
environment variable `LIBRARY_ARXIV_LOOKBACK_DAYS=all` also requests a full
history. Runtime behavior is otherwise configured by the `LIBRARY_*`
environment variables documented in `README.md` and `code/backend/config.py`.

Run the full test suite with:

```bash
python3 -m unittest discover -s code/tests -p 'test_*.py'
```

At this handoff on 2026-08-02, the suite passed with 51 tests.

## Evidence and Analysis Rules

- Keep `Source facts`, `Model inferences`, and `Unverified questions` separate
  in non-trivial paper answers.
- Cite claims with the stable `paper_id`, page range when available, and
  `chunk_id`. Never invent page-aware citations when extraction lacks them.
- Treat selected text and user prompts as user context, not paper evidence.
- A model may propose memory changes, but it must not silently mutate accepted
  profile state. Preserve proposal IDs, source events, model metadata, and
  errors for auditability.
- When an API, parser, index, or LLM is unavailable, use deterministic local
  files/CLI fallbacks, mark the result as incomplete or fallback, and report
  the failed step.

## Change Workflow

- Keep edits scoped to the owning module and update its tests and interface
  documentation when a contract changes.
- For API changes, update `code/backend/web.py`, relevant tests, and the static UI
  callers together. Do not add SQLite access to frontend code.
- For document or search changes, preserve page/section/chunk provenance so
  analysis can cite the original local material.
- Prefer the existing contracts and service boundaries over new abstractions.
- Verify with focused tests first, then the full `unittest` command above. Check
  `git diff` and `git status` after changes so generated artifacts and user
  work are not accidentally staged or removed.

## Handoff State

The repository is organized into `papers/`, `code/`, and `data/`; keep future
corpus, source, and generated/runtime additions inside those boundaries.
The current uncommitted work includes changes around paper analysis and
question answering, search behavior, the Web API, the frontend reading/search
workspace, documentation, and their tests. The next session should first run
`git status --short --branch`, inspect the existing diff, read the documents
listed in **Start Here**, and rerun the test suite before continuing.
