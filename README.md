# Personal Research Library

This directory contains the local paper corpus and the backend for a continuously evolving research assistant.

## Current status

- Existing PDFs and hand-curated topic directories are preserved in place.
- `backend/` contains source-independent evolution logic.
- `data/catalog/` contains generated inventories of local materials.
- `data/runtime/` stores the local SQLite state database and is intentionally ignored by Git.
- `docs/` describes the directory and backend contracts.

## Quick start

Initialize the local state database:

```bash
python3 -m backend.cli init-db
```

Add a paper record:

```bash
python3 -m backend.cli ingest \
  --id demo-paper \
  --title "Learned Query Optimization" \
  --abstract "A paper about query optimization and robust cost models." \
  --tags "query optimization, learned cost model"
```

Seed the backend with the existing local PDF corpus:

```bash
python3 scripts/seed_local_corpus.py
```

Record feedback and generate recommendations:

```bash
python3 -m backend.cli feedback --paper-id demo-paper --event liked
python3 -m backend.cli recommend --limit 10
```

If `LIBRARY_LLM_API_KEY` and `LIBRARY_LLM_MODEL` are configured, explicit
feedback also produces auditable memory proposals. The model never writes a
profile directly: proposals are validated, stored, and either reviewed or
auto-accepted after repeated support.

Inspect and review memory:

```bash
python3 -m backend.cli memory pending
python3 -m backend.cli memory list
python3 -m backend.cli memory search --query "query optimization"
python3 -m backend.cli memory accept --proposal-id <proposal-id>
python3 -m backend.cli memory reject --proposal-id <proposal-id> --reason "not stable"
python3 -m backend.cli memory consolidate
python3 -m backend.cli memory history --memory-id <memory-id>
```

The optional OpenAI-compatible client uses these variables:

```text
LIBRARY_LLM_API_KEY
LIBRARY_LLM_MODEL
LIBRARY_LLM_BASE_URL       # defaults to https://api.openai.com/v1
LIBRARY_LLM_TIMEOUT        # seconds, defaults to 60
LIBRARY_MEMORY_MIN_SUPPORT # defaults to 2 independent feedback events
LIBRARY_MEMORY_AUTO_ACCEPT_CONFIDENCE # defaults to 0.85
```

Mem0 and Graphiti are optional mirrors, never the local source of truth. They
are enabled explicitly with `LIBRARY_MEM0_ENABLED=true` or
`LIBRARY_GRAPHITI_ENABLED=true` and require their respective packages and
credentials.

Inspect the learned profile and its versioned statistics:

```bash
python3 -m backend.cli profile --top 20
```

Run one background evolution cycle:

```bash
python3 -m backend.cli worker --once --limit 10
```

The worker now crawls arXiv `cs.DB` by default before evolving the profile.
For arXiv records it downloads PDFs, extracts full-text Markdown/chunks,
updates keyword and local semantic indexes, and optionally writes a grounded
summary. The default seven-day overlap protects against missed daily runs,
and SQLite upserts by a version-independent arXiv ID. Unmarked arXiv artifacts
are removed after the retention window; `liked`, `saved`, and `starred` papers
are retained.

Useful crawl controls:

```bash
python3 -m backend.cli worker --once --arxiv-lookback-days 7
python3 -m backend.cli worker --once --arxiv-categories cs.DB --arxiv-page-size 100
python3 -m backend.cli worker --once --no-arxiv
```

Environment variables for the source:

```text
LIBRARY_ARXIV_ENABLED=true
LIBRARY_ARXIV_CATEGORIES=cs.DB
LIBRARY_ARXIV_LOOKBACK_DAYS=7       # use all for full history
LIBRARY_ARXIV_PAGE_SIZE=100
LIBRARY_ARXIV_MAX_PAGES=20
LIBRARY_ARXIV_REQUEST_DELAY=3       # seconds between API pages
LIBRARY_ARXIV_TIMEOUT=30
LIBRARY_ARXIV_MAX_RETRIES=3
LIBRARY_ARXIV_USER_AGENT=...        # identify the client responsibly
LIBRARY_AUTO_DOWNLOAD=true
LIBRARY_AUTO_ANALYSIS=true
LIBRARY_ARXIV_RETENTION_DAYS=7
```

The worker reports source failures in `source_errors` and still runs local
profile evolution and recommendation persistence. This keeps a temporary
arXiv/API outage from blocking the rest of the local system.

Run the local reading/search UI:

```bash
python3 -m backend.cli web --host 127.0.0.1 --port 8787
```

The UI supports keyword, semantic, and hybrid full-text search; PDF processing
and Markdown/chunk reading; likes, saves, and important-paper markers; per-paper
analysis; cross-paper idea/insight discussion; and editable preference memory.
The CodeX skill is in `skills/research-library/` and uses the same API/CLI
contracts for grounded paper conversations.
