# Cross-module Interfaces

The project keeps SQLite as the local source of truth. Modules communicate through
small Python contracts in `backend/contracts.py` and the HTTP API in
`backend/web.py`; UI code does not read SQLite directly.

## Ingestion and parsing

`DocumentProcessor.process(PaperRecord, force=False)` downloads a PDF when the
paper has a URL, parses it into Markdown and plain text, creates sections and
chunks, and persists the artifact status. A parser failure is recorded with an
error and must not delete the paper metadata.

`DocumentProcessor.cleanup_expired(now=None)` removes only unmarked arXiv PDF,
Markdown, text, and embedding artifacts past the retention window. It retains
the paper metadata, abstract, feedback, and analysis history. A `saved` or
`starred` feedback event protects an artifact from cleanup.

## Search

`SearchQuery` supports `keyword`, `semantic`, and `hybrid` modes. Keyword search
operates on parsed Markdown/chunks. Semantic search uses a pluggable embedding
provider and persists vectors locally. Hybrid search merges and reranks both
signals. Every `SearchHit` carries a paper ID and page/section location when
available so later LLM answers can cite source text.

## Persistence boundary

The document layer owns `paper_artifacts`, `document_sections`, and
`document_chunks`. The search layer may add/rebuild its own index tables but
must not change the meaning of those document tables. Analyses are versioned
records and never overwrite raw parsed text.

## HTTP API

The web layer exposes JSON endpoints for papers, search, feedback, memory, and
LLM-assisted analysis/idea discussion. It is the only interface the static UI
uses. All mutating endpoints return the resulting object or an explicit error;
LLM failure falls back to deterministic behavior and is visible in the response.
