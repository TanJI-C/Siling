# Backend Architecture

The backend deliberately separates these concerns:

1. `PaperRecord` is the normalized input contract. It can be produced by a local importer, an API connector, or a web crawler.
2. `SQLiteStore` persists papers, feedback events, profile snapshots, recommendation runs, and evolution logs.
3. `EvolutionEngine` converts behavior into decayed feature weights and scores candidate papers with explanations.
4. `MemoryService` turns feedback into validated LLM proposals, aggregates independent evidence, applies a conservative acceptance policy, and records conflicts/history.
5. `DocumentService` downloads PDFs, parses full text into Markdown, sections,
   and page-aware chunks, and removes expired unprotected artifacts.
6. `LibrarySearchService` indexes persisted Markdown chunks with TF-IDF keyword
   search and a pluggable embedding provider, then exposes keyword, semantic,
   and hybrid retrieval with citations.
7. `PaperAnalysisService` bounds LLM prompts to local chunks, validates JSON,
   persists source references, and falls back deterministically when the model
   is unavailable.
8. `ArxivSource` fetches a bounded incremental window from the arXiv Atom API,
   parses metadata, and normalizes versioned IDs before SQLite upsert.
9. `worker` runs source ingestion, document processing, indexing, analysis,
   cleanup, evolution, memory-consolidation, and recommendation persistence.
   Other source adapters remain extension points.

The profile is not silently overwritten. Every feedback event creates an evolution log containing the old state, new state, and changed features. Feature weights use a 90-day half-life by default, so recent research behavior matters more than stale behavior.

This is a ranking, retrieval, and memory layer, not a claim that the system
understands a paper correctly. Parsed content and model-generated analyses keep
source locations, model metadata, and status separately from profile state.

## Memory evolution path

```text
arXiv Atom API (cat:cs.DB, submitted-date window)
    -> ArxivSource (pagination, retry, XML validation, version normalization)
    -> PaperRecord -> SQLiteStore upsert
    -> PDF download -> full-text Markdown/sections/chunks
    -> keyword index + embedding index -> search/analysis citations
    -> retention cleanup (protected papers are retained)

feedback event
    -> immutable feedback_events row
    -> deterministic feature-profile update
    -> optional LLM proposal extraction
    -> strict schema validation
    -> pending memory_proposals
    -> repeated-evidence consolidation or manual review
    -> memory_items + memory_item_history
    -> recommendation/query consumers
```

SQLite remains the authoritative local store. `llm_runs` records model input
hashes, prompt versions, outcomes, and errors. A model only proposes changes;
it cannot directly mutate `profiles` or accepted memories. Auto-accept requires
at least two distinct feedback event IDs and a confidence threshold of `0.85`
by default. `forget` proposals always require manual acceptance. Conflicting
accepted claims keep the previous item with `conflict` status and create a new
active item, so the system never silently erases the disagreement.

Mem0 and Graphiti adapters are opt-in write-through mirrors. A mirror failure
does not roll back SQLite, and both adapters are imported lazily so the base
installation remains dependency-free.

The default arXiv window is seven days rather than exactly one calendar day.
This intentional overlap makes a missed worker run recoverable while the
version-independent `paper_id` keeps repeated ingestion idempotent. Set
`LIBRARY_ARXIV_LOOKBACK_DAYS=all` and raise `LIBRARY_ARXIV_MAX_PAGES` only for
an explicit historical backfill.
