# Cross-module Interfaces

This document specifies the implemented and proposed interfaces for **Siling's Library API backend** (`services/library-api/`) and its **Library / Notes / Survey / Prompts workspace bridges**. For Siling's primary multi-agent workspace base (`AgentHub` SSE/RPC, runtime plugins, `AgentChatWindow`, cross-runtime MCP/loopback bridges, unified settings, and quick-update), see [AGENT_BASE_WORKSPACE_SPEC.md](AGENT_BASE_WORKSPACE_SPEC.md) and [UNIFIED_AGENT_WORKSPACE_DESIGN.md](UNIFIED_AGENT_WORKSPACE_DESIGN.md); for Personal Manager contracts, see [PERSONAL_MANAGER_DESIGN.md](PERSONAL_MANAGER_DESIGN.md).

The Library subsystem keeps SQLite as its local source of truth. Modules communicate through
small Python contracts in `services/library-api/backend/contracts.py` and the HTTP API in
`services/library-api/backend/web.py`; UI code does not read SQLite directly.

## Contract status

This document distinguishes `implemented` from `proposed` explicitly. An
`implemented` item is backed by the code in the checked repository and may be
called after the route/service has been discovered. A `proposed` item is the
stable target contract for the persistent paper reader; it is deliberately not
an assertion that the current backend already exposes that route or storage.
Until a proposed route exists, callers must use the implemented inputs and
report the missing capability instead of writing SQLite or treating a render
file as authoritative state.

## Implemented: chat-first notes CLI

`python3 -m backend.cli notes --help` exposes note maintenance without HTTP or
model calls. This is independent of the paper-reader `notes` annotation routes.
The CLI returns `{ok, data, error}` and exits 2 on operational or validation
errors. The implementation is `services/library-api/backend/notes/` using the existing
application-managed SQLiteStore connection; clients must not issue SQL.

- `create --file <JSON|-> [--request-id ID] [--source-key KEY]` saves one note.
- `list|search --query TEXT` support type, state, topic, project, tag, paper_id,
  active/trash/all, limit (1–100), and offset. Multiple whitespace-separated
  terms must all match; this is literal Unicode substring search, not semantic
  retrieval or paper-source evidence search. Archived notes remain searchable.
- `read ID [ID ...] [--revision N] [--max-chars N]` returns an ordered
  `items` array with each note’s ID, revision, title, sources, body and
  `truncated` flag. This read-only path skips generating Markdown views.
- `show ID [--revision N]` returns the body, source issues, backlinks, and a
  real Markdown reading path; `history ID` lists retained versions.
- `update ID --revision CURRENT --file PATCH.json` replaces only supplied
  fields; arrays replace their entire previous value.
- `append ID --revision CURRENT --file BODY.md` preserves existing text.
- `delete ID --revision CURRENT` soft-deletes. `restore ID --revision CURRENT`
  undeletes; adding `--from-revision OLD` restores historical content into a
  new revision. No command permanently deletes note data.
- Mutation request IDs make retries idempotent; reusing an ID with different
  inputs fails. Revision conflicts fail before any content is replaced.
- `overview`, `doctor`, and `rebuild` expose taxonomy/counts, local consistency
  checks, and derived reading-view regeneration.
- `import-markdown --file PATH` previews by default; `--apply` captures it
  without moving it. It parses unified Layer 0 YAML Frontmatter (see
  `docs/NOTE_METADATA_SPEC.md`) to populate `title`, `type`, `summary` (from
  `retrieval_summary`/`summary`), `topics`, `tags`, and already-ingested
  `paper_id` while retaining the original Markdown source in `body`. Absolute
  source identity deduplicates repeat imports; changed originals require a
  reviewed ordinary update.
- `export [--output NEW_DIRECTORY]` creates a checksum-bearing JSON bundle
  with complete note revisions, source keys, request receipts, and Markdown
  current/historical reading copies. It excludes source PDFs, external source
  files, credentials, and unrelated library state.
- `import-bundle --file bundle.json [--apply]` validates checksum, identities,
  complete history, and conflicts. Identical records are skipped; conflicting
  apply requests are rejected atomically. Sources can remain unresolved after
  recovery and are reported rather than fabricated or discarded.

Editable fields are `title`, `summary`, `body` (Markdown), `type`, `state`,
`topics`, `projects`, `tags`, `paper_ids`, `sources`, `relations`, `idea_stage`,
`evidence_status`, `origin`, `authorship`, `favorite`, and `pinned`.
Identity fields (`note_id`, revision, timestamps, deletion state) are service
owned. Note types are idea/discussion/knowledge/paper/synthesis; organization
states are inbox/draft/organized/archived. Writing completion is separate from
idea validation progress and evidence status. Explicit note sources pin a
note_id and revision. New structured paper citations validate paper/chunk/page
and quotations against actual local extraction; old references survive cleanup
and can become visibly unavailable.

Successful mutations return `saved: true` after the canonical commit. A
projection failure is returned as `view_error` with no false reading path;
clients must not retry by creating another note. A replay returns the original
operation snapshot and `current_revision`, which may be newer. Note records
and personal text are not subject to paper retention; their paper references
do not themselves protect source artifacts. No notes HTTP API or note-to-paper
annotation migration is implemented by this addition.

## Ingestion and parsing

`DocumentProcessor.process(PaperRecord, force=False)` downloads a PDF when the
paper has a URL, parses it into Markdown and plain text, creates sections and
chunks, and persists the artifact status. A parser failure is recorded with an
error and must not delete the paper metadata.

`DocumentProcessor.cleanup_expired(now=None)` removes only unprotected arXiv
PDF, Markdown, text, section/chunk, embedding, document-resource, glossary, and
paper-workspace artifacts past the retention window. It retains the paper
metadata, abstract, feedback, and analysis history.
The current implementation treats active `liked`, `saved`, and `starred`
markers as protection; `unliked`, `unsaved`, and `unstarred` clear the matching
state. The complete `paper-reader.v1` envelope and persisted reader chat remain
proposed, but the current workspace projection and glossary rows participate in
this cleanup decision.

## Search

`SearchQuery` supports `keyword`, `semantic`, and `hybrid` modes. Keyword search
operates on parsed Markdown/chunks with BM25-style term weighting plus explicit
phrase, title/section, and query-coverage signals. Semantic search uses a
pluggable embedding provider and persists vectors locally. Hybrid search merges
and reranks both signals. Every `SearchHit` carries a paper ID and page/section
location when available so later LLM answers can cite source text.

## Persistence boundary

The document layer owns `paper_artifacts`, `document_sections`, and
`document_chunks`. The search layer may add/rebuild its own index tables but
must not change the meaning of those document tables. Analyses are versioned
records and never overwrite raw parsed text. Daily reports, paper insights,
annotations, and structured preferences are separate Store records; deleting
a preference or annotation retires it without erasing its audit history.

The implemented paper-scoped workspace and glossary projections own durable
modal state, cached terminology, selections, retrieval traces, and UI chat
messages. They reference the document layer by `paper_id`, `section_id`, and
`chunk_id` rather than becoming a second source of paper identity. The proposed
`paper-reader.v1` envelope would unify those projections with artifact
generation and retention metadata. It must never make a deleted, unprotected
PDF readable again through an orphaned render file.

## HTTP API

The web layer exposes JSON endpoints for papers, search, feedback, memory, and
LLM-assisted analysis/idea discussion. It is the only interface the static UI
uses. All mutating endpoints return the resulting object or an explicit error;
LLM failure falls back to deterministic behavior and is visible in the response.

The default production Web service also injects `WorkerScheduler`. Its
implemented scheduler contract is:

- `GET /api/scheduler/status` returns the configured local schedule, source
  names, `running`, `run_id`, timestamps, the last compact worker result, and
  any last error.
- `POST /api/scheduler/trigger` accepts optional `limit` and
  `lookback_days` values and returns `202` immediately with a `run_id`. The
  background task delegates to `worker.run_once()`, so it performs ingestion,
  deduplication, download, parsing, indexing, analysis, report archival, and
  retention cleanup through the normal contracts. A concurrent request returns
  `409 scheduler_busy`.

The daily reading page's “立即抓取” button uses this API and refreshes its
calendar, daily papers, and archived report after the run completes. An
embedding application that supplies explicit `WebDependencies` may inject its
own scheduler; no scheduler is fabricated for such test/minimal deployments.

`GET /api/papers` accepts `view=daily|saved|starred|liked|downloaded|processed|unread|all`,
`sort=recent|published|title|domain`, `group_by=domain|tag`, and `days` in
addition to `q`, `mode`, and pagination. A paper item includes derived
`flags` and processing state; grouped responses also expose a `groups` list so
the UI does not need to inspect SQLite or reconstruct feedback state. Structured
filters include `tags`, `keywords`, `domain`, `methods`, `marks`, and
`insights` (with `ideas`, `findings`, and `key_findings` aliases); `marked=true`
and `notes=true` remain available for boolean reader-state filters.

`GET /api/papers/<paper_id>` includes the same derived `flags` object as list
responses. `liked`, `saved`, and `starred` are append-only state transitions;
matching `unliked`, `unsaved`, and `unstarred` events clear them without erasing
the audit history. The UI
uses the flags to restore active button state after navigation or refresh and
does not send an event until the paper ID has loaded.

`GET /api/papers/<paper_id>/pdf` serves only a processed local PDF below the
document service artifact root. External arXiv links remain available from the
paper metadata but are never used as a filesystem path.

`GET /api/papers/<paper_id>/resources/<resource_id>` serves a registered local
image/table asset below the same artifact root. The document response rewrites
available local Markdown image references to this route; callers must not use
`local_path` as a browser URL or serve arbitrary artifact paths.

`GET /api/papers/<paper_id>/document` returns the renderer-facing Markdown,
ordered sections, chunk anchors, image/table resource status, processing state,
annotations, insights, and the paper-scoped workspace projection. The Markdown
is the visual article input; chunks are only for selection, retrieval, and
citation.

`GET/PUT /api/papers/<paper_id>/workspace` persists the modal's selected
segments, retrieval trace, glossary cache, chat messages, and reading scroll
position. It is keyed by `paper_id` and is a durable UI/context projection, not a
replacement for parsed paper artifacts.

`GET/POST/PUT/DELETE /api/papers/<paper_id>/glossary` (with an optional term ID)
reads and upserts cached term explanations. A `POST` without an explanation
calls the paper question service, stores the generated Chinese explanation and
source locations, and a later `GET` is a cache hit.

`GET /api/papers/<paper_id>/context?mode=full|section|keyword` returns bounded,
paper-scoped context with authoritative chunk, section, and page locations.
`section` requires `section_id`; `keyword` requires `q`. The frontend uses this
endpoint for the modal's retrieval controls and passes only its locations into
paper Q&A; the analysis service re-reads source text locally.

`POST /api/analysis` accepts `paper_id`, `kind`, `prompt`, and optional
`selected_text`, `selected_context`, and `retrieval_context`. A single-paper
question is assembled from that paper's local chunks, prioritizing the
source locations supplied by the reader. It returns source facts, model
inferences, unverified questions, and page/chunk references. Selected text and
retrieval metadata are user context, not evidence; source text is reloaded by
the analysis service from local chunks.

`PaperAnalysisService.analyze()` returns a
`research-library.paper-reading.v1` envelope. Summary analysis includes a
`content.document_coverage` object; `complete: true` means every non-empty
parsed chunk was supplied to the model. Large documents use bounded ordered
reading batches followed by a smaller merge call; in that case
`document_coverage.reading_strategy` is `chunked_map_reduce` and
`batch_count` records the number of reading batches. The daily worker calls
`PaperAnalysisService.daily_report()` after those per-paper readings and
stores a `research-library.daily-report.v2` envelope. Its primary content
chapters are `today_key`, `recommended_reading`, `not_recommended_reading`,
`research_opportunities`, and `follow_up_questions`. Each recommendation item
has `paper_id`, `title`, a short ranking `reason`, and a substantive
`plain_language` introduction. That introduction normally uses four to six
Simplified Chinese sentences (about 180 to 300 Chinese characters) to explain
the problem, how the method works, the main evidence or result, practical
meaning, and one important limitation or unresolved point. Lower-priority
papers keep the same explanatory depth. The legacy `paper_summaries` list is
optional machine-compatibility data and is not the user-facing report body.
`source_locations` retain the local page/chunk metadata.
The CLI `daily-report --reuse-cached` option reuses existing per-paper reading
records, including marked fallback records, and regenerates only the
cross-paper synthesis; the default path still retries available fallbacks.
The daily-report prompt family (per-paper reading, batch/merge reading, final
synthesis, legacy worker fallback, and daily-report chat) is written in Chinese
and requires all user-visible report prose and labels to be Simplified Chinese;
paper titles, author names, identifiers, citations, and established technical
terms may remain in their original form. JSON field names, protocol values, and
source identifiers remain English for API compatibility. Changing these prompt
instructions increments their prompt versions so previously cached English
readings are regenerated.
`POST /api/analysis` also accepts `daily_date`, `prompt`, and optional
`messages` for a date-scoped daily-report chat. The optional `selected_context`
is a list of at most eight UI selections. Each selection keeps its text plus
`report_date`, `report_section`, `paper_id`, `paper_title`, and zero or more
`source_locations` (`paper_id`, `chunk_id`, `section_id`, `page_start`, and
`page_end`). The frontend fills report citation locations back into a selected
paper card when the card itself does not carry them. The backend treats the
selected passages as user context, uses their paper/chunk metadata to prioritize
local evidence, and cites only the retrieved local chunks. The legacy
`selected_text` field remains a flattened compatibility value. The backend
reads the archived report and paper context itself and returns a
`research-library.daily-report-chat.v1` result with `answer`, `source_facts`,
`model_inferences`, `unverified_questions`, and validated source locations.

### Paper reader modal

The current backend provides the document/workspace endpoints used by the
modal. A complete `paper-reader.v1` repository endpoint is still proposed:

| Status | Interface | Contract |
| --- | --- | --- |
| implemented | `GET /api/papers/<paper_id>` | Paper metadata, derived flags, processing status, links, annotations, and structured insights. |
| implemented | `GET /api/papers/<paper_id>/document` | `{paper_id, status, markdown, sections, chunks, resources, workspace}`. `markdown` is the primary render input; chunks and sections are source/retrieval anchors, not the visual layout. Resource status is explicit when an extractor cannot provide an image/table. |
| implemented | `GET/PUT /api/papers/<paper_id>/workspace` | Durable paper-scoped modal state: multi-selection, retrieval trace, glossary cache, chat messages, and scroll position. Cleanup removes it for an unprotected expired paper. |
| implemented | `GET/POST/PUT/DELETE /api/papers/<paper_id>/glossary` | Paper-scoped term cache. Missing POST explanations are generated through paper Q&A, with source locations and visible fallback status. |
| implemented | `GET /api/papers/<paper_id>/context?mode=full\|section\|keyword` | Bounded paper retrieval for full text, one section, or keyword snippets. Returned locations are authoritative and are used to prioritize paper Q&A. |
| implemented | `GET/POST/PUT/DELETE /api/papers/<paper_id>/notes|marks|highlights|insights` | Auditable reader context. Records may carry `selected_text`, `chunk_id`, `page_start`, `page_end`, and metadata. |
| implemented | `POST /api/analysis` and `POST /api/analysis/stream` | Single-paper questions consume multi-selection metadata and retrieval locations, re-read matching local chunks, and return validated citations. The stream emits `start`/`delta`/`complete`/`error`; only `complete` is persisted by the frontend. |
| implemented, optional | `GET/PUT /api/render-data/<page>` | Atomically persisted presentation override. It is not a paper-reader repository, does not establish cleanup protection, and must not be used as the authoritative store for unprotected full paper text. |
| proposed | `GET /api/papers/<paper_id>/reader` | Return a `research-library.paper-reader.v1` envelope, including metadata, Markdown document projection, section/chunk locations, glossary, annotations, and persisted chat. `404` means no durable reader envelope; callers may still use the implemented detail/document routes. |
| proposed | `PUT /api/papers/<paper_id>/reader` | Idempotently write a complete envelope or a named patch section with optimistic `revision` checking. The server recomputes protection from paper feedback and validates all locations against local document records. |
| proposed | `POST /api/papers/<paper_id>/reader/chat` | Append one user message, run the paper-scoped assistant, persist the assistant message and citations, and return the chat result. An SSE response may use the existing `start`/`delta`/`complete`/`error` event names. |

The modal's outside-click close, fixed-size/resizable layout, scroll positions,
and split ratio are UI behavior. Durable content belongs in the envelope;
transient `open` state and an in-progress selection must not be mistaken for
paper evidence or a completed chat message. The left pane renders
`document.markdown` plus `document.resources` when available. It must not rebuild
the article by concatenating chunks; chunks exist to resolve selections,
citations, and retrieval results.

### Paper reader envelope

The stable proposed schema is `research-library.paper-reader.v1`. Required
identity and lifecycle fields are:

```json
{
  "schema": "research-library.paper-reader.v1",
  "version": 1,
  "paper_id": "arxiv:2607.29173",
  "revision": 3,
  "status": "ready",
  "artifact_generation": "sha256:...",
  "updated_at": "2026-08-03T06:10:00+00:00",
  "paper": {},
  "reader_meta": {},
  "document": {},
  "annotations": {},
  "glossary": {},
  "chat": {},
  "persistence": {}
}
```

`paper` is the normalized paper metadata, not a replacement paper record.
`reader_meta` is the compact information shown before the original text and
must support these Chinese reader chapters: `大白话介绍`, `论文关键`,
`研究启发`, `关键词`, `所属领域`, `方法`, and `关键发现`. Model-generated
chapters must also carry `source_facts`, `model_inferences`, and
`unverified_questions`; a plain-language explanation is an interpretation and
must not be rendered as an author claim. `document` has this minimum shape:

```json
{
  "format": "markdown",
  "markdown": "# Paper title\n\n...",
  "page_count": 12,
  "sections": [
    {
      "section_id": "section-method",
      "title": "Method",
      "level": 1,
      "ordinal": 3,
      "page_start": 4,
      "page_end": 7
    }
  ],
  "chunks": [
    {
      "chunk_id": "chunk-0007",
      "section_id": "section-method",
      "ordinal": 7,
      "page_start": 4,
      "page_end": 5,
      "content": "...",
      "metadata": {}
    }
  ],
  "assets": [
    {
      "asset_id": "asset-figure-1",
      "kind": "image",
      "uri": "...",
      "alt": "Figure 1",
      "location": {},
      "status": "available"
    }
  ],
  "coverage": {
    "complete": true,
    "total_chunks": 0,
    "included_chunks": 0
  }
}
```

The Markdown string is the visual source. A section is ordered document
structure; a chunk is a bounded, searchable/citable span. A reader renderer may
attach `data-section-id` and `data-chunk-id` anchors to the Markdown DOM, but it
must not use chunk boundaries as visible article sections.

The minimum object fields are `section_id`, `title`, `level`, `ordinal`, and
optional page bounds for a section; `chunk_id`, `section_id`, `ordinal`,
optional page bounds, and `content` for a chunk; and `asset_id`, `kind`, `uri`,
`location`, and `status` for an asset. `uri` must be a safe backend-served or
embedded reference, never an arbitrary filesystem path. The current document
route only guarantees Markdown and chunk records, so `sections` and `assets`
remain empty/absent until a parser projection supplies them.

The intended modal presentation is a two-pane projection: `document` on the
left and `chat` on the right. A renderer may express this as transient
`presentation.layout="two_pane"` and `presentation.dismiss="outside_click"`;
these values describe UI behavior, not paper evidence or storage protection.

### Locations and citations

`section_id` and `chunk_id` are parser/store identifiers. `page_start` and
`page_end` are authoritative parser metadata and may be `null`; models and UI
clients must never invent them. The canonical proposed location object is:

```json
{
  "source_key": "arxiv:2607.29173::chunk-0007",
  "paper_id": "arxiv:2607.29173",
  "section_id": "section-method",
  "chunk_id": "chunk-0007",
  "page_start": 4,
  "page_end": 5,
  "char_start": null,
  "char_end": null
}
```

`source_key` is required in reader citations and is the composite
`paper_id::chunk_id`. `char_start`/`char_end` are optional parser offsets and
must be omitted or `null` when unavailable. A citation is a location plus an
optional short `quote` and `claim_role`; it is valid only if the referenced
paper/chunk exists in the local retrieval result. For the currently implemented
paper-reading and analysis envelopes, `source_locations` may omit
`source_key`; consumers should derive it from `paper_id` and `chunk_id` while
preserving the original fields.

### Multi-selection context

The proposed reusable wire shape is `research-library.multi-selection.v1`:

```json
{
  "schema": "research-library.multi-selection.v1",
  "version": 1,
  "selection_id": "sel-...",
  "paper_id": "arxiv:2607.29173",
  "paper_title": "...",
  "resolution": "resolved",
  "segments": [
    {
      "segment_id": "seg-1",
      "ordinal": 1,
      "text": "用户选中的第一段",
      "is_source": false,
      "section_id": "section-method",
      "section_title": "Method",
      "source_locations": []
    }
  ],
  "flattened_text": "用户选中的第一段"
}
```

`segments` preserves separate non-contiguous selections and their document
section. A segment may carry multiple locations when it crosses chunk
boundaries. `resolution` is `resolved`, `partial`, or `unresolved`; unresolved
text remains user context and cannot be cited. The current daily-chat
implementation accepts a list of up to eight normalized selections, caps each
segment at 6,000 characters, and retains the legacy flattened `selected_text`
field. The proposed paper-modal contract reuses those limits unless a later
version changes them explicitly.

### Glossary and term explanations

The current backend implements a paper-scoped glossary table and HTTP
projection. Its stable shape is `research-library.paper-glossary.v1`; the
unified reader envelope that would embed the same terms remains proposed:

```json
{
  "schema": "research-library.paper-glossary.v1",
  "version": 1,
  "paper_id": "arxiv:2607.29173",
  "terms": [
    {
      "term_id": "term-...",
      "term": "k_r-MST",
      "normalized_term": "k_r-mst",
      "aliases": [],
      "status": "ready",
      "origin": "user_requested",
      "locations": [],
      "explanation": {
        "plain_language": "用大白话解释这个术语。",
        "technical_definition": "",
        "why_it_matters": "",
        "source_facts": [],
        "model_inferences": [],
        "unverified_questions": []
      },
      "model_metadata": {},
      "created_at": "2026-08-03T06:10:00+00:00",
      "updated_at": "2026-08-03T06:10:00+00:00"
    }
  ]
}
```

`origin` is `proactive`, `user_requested`, or `user_edited`. A new-paper
analysis may create `status=pending` candidates; clicking a candidate resolves
it and persists the explanation. Explanations must be in Simplified Chinese
unless the user asks otherwise. `plain_language` is model interpretation;
source-backed claims inside it still require locations and the three evidence
layers. The implemented operations are `GET/POST/PUT/DELETE
/api/papers/<paper_id>/glossary` (with an optional term ID). A POST without an
explanation invokes paper Q&A and stores the generated explanation, source
locations, model metadata, and visible fallback status.

### Paper retrieval tool

The model-facing canonical proposed tool is
`research_library.paper_retrieve.v1`. It is paper-scoped and returns bounded,
location-bearing results:

```json
{
  "paper_id": "arxiv:2607.29173",
  "mode": "keyword",
  "query": "版本化边",
  "section_id": null,
  "limit": 8,
  "cursor": null
}
```

Allowed modes are:

- `full_text`: return ordered Markdown-backed chunks for the whole paper, using
  `limit` and `cursor`; no relevance ranking is implied.
- `section`: return one section by exact `section_id` (or an explicitly
  resolved section title) and its ordered chunks. The response must identify
  the resolved section.
- `keyword`: require a non-empty term/phrase, search only this paper, and
  return ranked snippets plus their chunk/section/page locations.

Every result has `text` or `snippet`, a canonical `location`, and a stable
`source_key`; `full_text` and `section` may include the complete chunk content,
but must remain bounded and paginated. A retrieval response has
`status=succeeded|partial|unavailable`, `items`, `has_more`, `next_cursor`, and
`coverage`. A model may cite only locations returned by this tool or by the
validated analysis context. The tool must treat selection text, notes, marks,
and glossary explanations as user context, never as paper evidence. No
model-facing tool exists in the current backend. The implemented
`GET /api/papers/<paper_id>/context?mode=full|section|keyword` endpoint is the
paper-scoped HTTP adapter used by the reader; existing global
keyword/semantic/hybrid search is not a substitute for this model-tool
contract.

### Persistence and cleanup

The proposed `persistence` object is server-derived and read-only to the UI:

```json
{
  "storage": "paper_reader_artifact",
  "protected": false,
  "protected_by": [],
  "retain_until": "2026-08-10T05:00:00+00:00",
  "cleanup_status": "scheduled",
  "source_of_truth": "proposed_reader_repository"
}
```

An active `liked`, `saved`, or `starred` marker currently protects processed
paper artifacts. Cleanup resolves the same marker state from the paper/feedback
store; it must not trust a client-supplied `protected=true`. On expiry, an
unprotected paper's document resources, glossary entries, and workspace state
are deleted together with the PDF and parsed document artifacts. The paper
record, archived daily reports, feedback audit events, and current annotation
contract are retained as currently specified. The proposed reader repository
would extend this decision to its envelope, extracted assets, and canonical
persisted chat. Cancelling protection affects the next eligible cleanup and
does not erase the audit history.

The reader envelope must record `artifact_generation` (normally the parsed
content hash or an equivalent backend generation). A reparse invalidates stale
section/chunk locations and glossary citations; the repository must mark the
envelope `stale` or rebuild it before the UI presents it as current.

`POST /api/analysis/stream` accepts the same date-scoped daily-chat payload as
`POST /api/analysis` and returns an HTTP/1.1 chunked SSE response. The event
contract is:

```text
event: start
data: {"daily_date":"2026-08-03"}

event: delta
data: {"text":"逐步生成的答案片段"}

event: complete
data: {"paper_id":null,"daily_date":"2026-08-03","analysis":{...}}

event: error
data: {"code":"...","message":"..."}
```

The upstream model still produces one strict JSON object. The service extracts
only `content.answer` for `delta` events, then validates the complete object and
its local citations before sending `complete`. If streaming is unavailable or
rejected by a compatible provider, the analysis service retries through the
synchronous JSON path; partial text is never treated as a completed report.
When `SILING_LLM_MODEL_EFFORT=max` is configured, long-context calls use the
provider-compatible `medium` effort override to avoid the endpoint's fixed
long-request timeout; `model_metadata` records both `configured_effort` and
the actual `effort` used.

The daily reading contract is:

- `GET /api/daily-reports?from=YYYY-MM-DD&to=YYYY-MM-DD&page=1&page_size=20`
  lists archived reports without deleting older dates.
- `GET /api/daily-reports/YYYY-MM-DD` returns the report and, by default, its
  date-scoped papers; `GET /api/daily-papers?date=YYYY-MM-DD&page=1&page_size=20`
  returns the same paper list with pagination.
- `POST` or `PUT` to `/api/papers/<paper_id>/notes|marks|highlights|insights`
  stores reader context. `GET /api/papers/<paper_id>` returns it alongside
  paper insights, and analysis services treat it as user context rather than
  paper evidence.
- `GET`, `PUT`, and `DELETE` on `/api/preferences` manage records with
  `scope`, `category`, `key`, `value`, `source`, and status metadata. Typical
  scopes are `daily_report`, `idea_mining`, `retrieval`, `reading`, and
  `general`.

The daily reading UI stores explicit report feedback in the existing structured
preference record `scope=daily_report`, `category=interaction`,
`key=report_section_focus`. Its `value` is an aggregate of user actions:

```json
{
  "version": 2,
  "sections": {
    "key_findings": {
      "important": 2,
      "deprioritized": 0,
      "last_action": "important",
      "last_date": "2026-08-03"
    }
  },
  "papers": {
    "arxiv:2607.29173": {
      "important": 0,
      "deprioritized": 2,
      "last_action": "deprioritized",
      "last_date": "2026-08-03",
      "deprioritized_reason_counts": {
        "low_quality": 1,
        "duplicate_content": 1
      },
      "last_deprioritized_reason_codes": ["low_quality"],
      "last_deprioritized_reason_labels": ["质量过低"],
      "last_deprioritized_reason_text": "实验基线不足"
    }
  },
  "topics": {
    "keywords": {},
    "domains": {},
    "methods": {},
    "insights": {}
  }
}
```

The frontend writes this record only after an explicit `重点` or `少看`
action. A paper-level `少看` action requires at least one preset reason or a
free-text reason. Preset codes are `domain_not_interested`, `low_quality`,
`current_work_not_relevant`, `duplicate_content`, `already_familiar`, and
`method_not_applicable`; the Chinese labels are persisted with the codes so
model consumers do not have to infer their meaning. Domain/keyword
`deprioritized` counters are incremented only for `domain_not_interested`, and
method counters only for `method_not_applicable`; quality, duplication,
familiarity, and current-work relevance must not be promoted into a durable
domain dislike. Daily-report generation treats counters and reasons as soft
priorities for organization, never as evidence about a paper.

Page data generated by Codex uses the optional `research-library.render.v1`
envelope (`{schema, version, page, source, updated_at, metadata, data}` stored
under `data/output/render/<page>.json`, never as the SQLite source of truth or
cleanup protection): `GET /api/render-data/<page>` loads an optional JSON
envelope, `PUT` writes it atomically (accepting either an envelope or raw
`data`), `GET /api/render-data` lists valid envelopes, and the static UI falls
back to normal API data when the page file is absent. The `daily` and
`library` page loaders accept paper arrays, groups, report records, and
pagination metadata without allowing a generated default view to override
active user filters.
# Codex daily CLI handoff

The Codex-first workflow is documented in `CODEX_WORKFLOW.md`.

- `worker --prepare-only [--once]`: no backend analysis, cleanup, memory
  acceptance or synthesized report writes. Writes immutable per-run
  `research-library.preparation.v1` JSON under `data/output/preparations/<date>/`.
- `daily-input --date YYYY-MM-DD --output PATH`: writes a
  `research-library.codex-input.v1` envelope and per-paper evidence JSON files.
  Merges same-day preparation paper IDs; falls back to the date's archived report
  if no preparation exists. Exposes selection mode, run errors, artifact state,
  all stored chunks (maximum 100,000 with explicit coverage marker), confirmed
  preferences, separate pending proposals, and prior 14-day reported IDs.
- `archive-report --date YYYY-MM-DD --file MARKDOWN [--paper-id ID ...]
  [--status completed|partial]`: validates date, nonempty Markdown and known IDs;
  archives a Codex-authored report using the existing date-keyed store contract.
  Does not perform automatic citation validation or call an LLM.
- `feedback ... --note TEXT --no-model`: preserves a user's reason in the feedback
  payload and skips backend model extraction for the Codex workflow.
- `memory propose --file JSON [--model ACTUAL_MODEL]`: uses the existing proposal
  validator and audit log; requires evidence, stores pending proposals, and does
  not call a model or accept them. Existing accept/reject commands remain the
  review boundary.


## DSH paper research workspace

The DSH owner Web profile serves `POST /api/siling.research` for paper-scoped
catalog, reading, PDF binding/indexing, comparison and review operations. Paper
`detail` includes `latestRevision` when the selected note has a managed
revision, `src` (`pdf`, `pdfPath`, `pdfAbsPath`, `pdfSource`, `markdown`,
`parsedPath`, `parsedKind`, optional `numPages`, `url`, `downloadUrl`), and live
resolved `chatPrompts` (`read`, `explain`, `verify`). `detail` only peeks for
an already-exported parsed file without spawning PyMuPDF; agent `op: "context"`
materializes `data/tmp/pdf-bbox-cache/<cacheKey>.blocks.md` (with `[pX-bY]`
markers) on demand when MinerU `paper.md` is absent and reuses the existing bbox
cache JSON. `PaperCatalog` resolves local PDFs in priority order: manual
`pdfBinding` stored in `data/user/research-workspace/<id>.json`,
archive/queue/note paths, `data/processed/documents/`, and automatic arXiv ID /
title matching across `papers/**` without moving corpus files.
`op: "pdfCandidates"`, `op: "pdfBind"`, `op: "pdfDownload"` (with SHA-256
deduplication against existing local PDFs under `papers/inbox`,
`data/user/paper-pdfs`, and `papers`), and `POST /api/siling.paper-pdf-upload`
manage manual PDF binding, upload (saved under `data/user/paper-pdfs/`), and
arXiv/PDF downloads.
`op: "pdfIndex"` returns cached PyMuPDF (`fitz`) page blocks and normalized
bounding boxes (`[x0, y0, x1, y1]`); PDF `source` reads return `absPath` and
`[pX-bY]` block-indexed page text when PyMuPDF is available (falling back to
`pdftotext`) and reject ambiguous `0 < offset < 200` requests that omit both
`section` and `query` (`offset` is a single-page character offset, not a page
number) so Agent Chat citations (`[第 X 页](https://pdf.local/cite?p=X)` with
optional `&q=`/`&b=Y`) intercept locally in the workspace to scroll and
highlight exact bounding boxes and TextLayer spans. External
`POST /companion/workspaces/context` (`uaw_workspace_context`) adapts DSH tool
names via `formatExternalWorkspaceContext`, parses JSON `summaryText` into
`summary` (no double escaping), and omits redundant `availableActions`. `op: "context"` also accepts PDF `page`, `selectionPage`,
`selectionBlock`, monotonic `contextVersion`, and up to 24 pinned `excerpts`
(4,000 chars each, 16,000 total). Registered local PDF/image assets are served
by `GET`/`HEAD /api/siling.paper-asset` (with `Content-Length`, `ETag`/`304`,
and `Accept-Ranges: bytes` / `206` byte-range support), and local `pdfjs-dist`
legacy worker and CMap/font/WASM assets are served via
`GET /api/siling.pdfjs-asset`. The DSH tool
`siling_research` uses the same Research service for paper sessions. Published
Agent results are structured proposals. The review endpoint writes approved notes
through the public notes CLI and marks the associated Markdown queue rows after a
successful paper-note save. See the [workspace interface and acceptance report](../apps/workspace/RESEARCH-WORKSPACE.md).

For journal chat, `POST /api/siling.journal` with `op: "context"` accepts the
workspace binding in `session`, journal session in `chat`, current Markdown
document in `id`, one transient `selection` from that document, and an ordered
`excerpts` array of manually pinned `{id, text}` pairs. Manual mode sends an
empty transient selection. Pinning the current selection avoids duplicating it.
The browser supplies a monotonically increasing integer `version` to protect
against late snapshots. The plugin validates the entire snapshot before replacing
the session context. Up to 24 excerpts, 4,000 UTF-16 code units each and 16,000
in total are accepted. An empty array clears pinned quotes. The transient
selection retains its own 4,000-unit limit and may be sent by itself.

The journal UI calls `POST /api/siling.journal` with `op: "delete"`, the
workspace binding, journal chat, indexed document `id` and saved `revision`.
The Host checks the revision under the editor's directory lock and moves the
Markdown into a unique folder under `具身学习日志/.trash/`. Success returns
`{id, trashPath}` with a path relative to the journal root. A missing document
or stale revision returns HTTP 400.

Journal documents strip any leading `# <title>` H1 that duplicates the filename
title (including date-prefixed filenames) from the edited body so the header
title is the single title surface. `POST /api/siling.journal` also supports:

- `op: "create"` with `group`, `title`, and optional `body`: atomically creates a new `.md` document under one of the configured groups (`每日日志` / `专题笔记` / `外部资料`) with duplicate and path-character validation.
- `op: "rename"` with `id`, `revision` (or `bodyRevision`), and `title`:
  validates the filename, renames the `.md` file atomically inside the same
  group folder, cleans any old duplicate leading H1, rewrites matching Obsidian
  wikilinks and relative Markdown links across other journal files (skipping
  code blocks and inline code), and updates active journal chat contexts.
- `op: "saveMeta"` with `id` and `metadata`: persists unified Layer 0 YAML
  frontmatter fields (`type`, `title`, `retrieval_summary`, `retrieval_keywords`,
  `tags`, `topics`, `research_problems`, `entities`, and `retrieval_questions`,
  matching `docs/NOTE_METADATA_SPEC.md` and `research-library`; legacy aliases
  `summary`/`keywords`/`questions` remain accepted on read and migrate to the
  canonical keys on write, while unrelated frontmatter keys are preserved and the
  body editor stays free of raw YAML) with `meta_generator: "manual"` and
  `meta_source_hash`.
- `op: "generateMeta"` with `id` and optional `force`: manually generates
  structured retrieval metadata from the current note body via DSH `ctx.llm`
  (falling back to project `.env` `SILING_LLM_*` and, on manual requests without
  existing LLM metadata, deterministic local extraction marked
  `local-fallback`). Saving, creating, or renaming a note body does not
  automatically schedule LLM metadata generation; metadata updates are triggered
  strictly on explicit `generateMeta`, `batchMeta`, or `saveMeta` requests.
- `op: "cancelMeta"` with `id`: aborts any in-flight or queued metadata
  generation for that document without falling back or writing partial results,
  returning `{id, canceled, metaJob}`.
- `op: "batchMeta"` with `mode: "missing-or-stale" | "missing" | "all" | "cancel"`:
  runs or cancels background metadata generation across journal notes; `view`
  reports `metaJob`, `metaBatch`, and `metaStats`, and journal search indexes
  both metadata fields and body text.
- `op: "reveal"` with optional `id`: validates that the Markdown note path stays
  confined within the space root (rejecting traversal, non-group paths, and
  symlink escapes), then opens its enclosing local directory in the OS file
  manager (macOS Finder `/usr/bin/open -R <file>` for existing notes to select
  the file inside its folder, or `/usr/bin/open <dir>` falling back to the
  existing group or space root directory for unsaved notes; Linux `xdg-open`).

The same journal engine is registered a second time for general notes stored
under `普通笔记/` (`每日日志/`, `专题笔记/`, `外部资料/`, `attachments/`,
`.trash/`) via `POST /api/siling.notes`, `GET /api/siling.notes-asset`,
session prefix `siling-notes-*`, context `siling:notes` (`notes.chat` prompt
slot, sharing `journal.metadata`), and Agent tool `siling_notes`. Paper
backlinks (`PaperJournalLinks`) aggregate matching paper URL references from
both `具身学习日志/` and `普通笔记/`.

The DSH daily news panel uses `POST /api/siling.news` with a Library session
binding. `list` combines paginated public `GET /api/daily-reports` summaries with
local Codex report editions, reading marks, source health and the matching
project automation's schedule. `read` takes an ISO date, version (default
`archive`), news chat ID and increasing sequence, and binds a successful read
to that chat. `mark` sets an explicit boolean `read` or `starred` field for the
date. Successful list and edition reads may be reused for up to 30 seconds.
An explicit `force: true` bypasses that cache. A successful mark invalidates the
catalog. The session-scoped Agent tool `siling_daily_news` can list dates or read
an excerpt with an offset. Schedule changes use the Codex local task editor.

The DSH paper catalog cards include bounded note highlights, typed observations,
and `formatMissing` for the indexed note. The `organize` tool receipt and
single-paper review `save` receipt return the missing retrieval fields for the
submitted body. These diagnostics allow partial and historical notes to be saved.

`POST /api/siling.catalog-search` accepts `start` with the workspace session,
a Library search chat ID, stage, query, and optional `strategy`
(`auto` | `hierarchical` | `compact`). Explicit field filters bound the
candidate snapshot; free text is the semantic question. When `ctx.llm` resolves
a direct route, the Host runs structured retrieval directly (1-pass deduplicated
compact digest when ≤80 candidates and ≤28k chars under `auto`, or two-stage
hierarchical L1 index coarse screening → selective L2 detail fine ranking for
larger scopes or explicit `hierarchical`), avoiding full coding-agent session
overhead and reporting live phase/token/latency `stats`. Clicking
"查看检索对话" lazily creates/connects the DSH chat session with the ranked
search context injected via `siling:catalog-search`. The chat-scoped tool
`siling_catalog_search` exposes `index` (compact L1 rows, up to 80/page),
`details` (batch deduplicated L2 notes by short or full IDs), `candidates`
(deduplicated fallback), and `rank` (accepting short or full IDs with Chinese
reasons). The originating workspace polls `status` for pending, ready
(including empty matches), canceled, or failed results, and may send `cancel`
to abort an in-flight direct LLM stream or agent turn and fence late rankings.
Search snapshots are kept in Host memory; native conversation history is
retained by DSH when opened.

`POST /api/siling.prompts` serves the Library Prompt & Skill management page
(`apps/workspace/workspace/library/prompts.mjs`, `prompt-visuals.jsx`,
`prompt-inspector.jsx`, and `prompts-view.jsx`) with the Library workspace
session scope. `op: "list"` returns the 20 live editable workspace prompt
slots (including `paper.deep` shared with Chat 论文导读, `paper.chatExplain`,
`notes.chat` shared across 具身学习日志 and 普通笔记, `clip.chat`,
`meeting.minutes`, `survey.report`, `survey.chat`, and `personal.chat`, with
`visual` screen/pipeline/navigation metadata, plus read-only legacy alias
resolution for `journal.chat` and `paper.chatRead`) and 8 interactive
workspace `screens`, the complete feature-to-injection mapping (`injections`),
discovered repo Skills (`skills/`, deduplicated against `~/.codex/skills`
symlinks with reverse references, while filtering out unrelated external global
skills by default — five single-responsibility Skills: `paper-reading`,
`research-library`, `research-notes`, `source-to-markdown`, and
`personal-manager`), and core single-source spec documents (`specs`,
including `docs/PAPER_READING_GUIDE.md`, `docs/PAPER_NOTE_GUIDE.md`,
`docs/PAPER_NOTE_TEMPLATE.md`, `docs/NOTE_METADATA_SPEC.md`,
`docs/RESEARCH_SURVEY_GUIDE.md`, `docs/SINGLE_PAPER_WORKFLOW.md`,
`docs/PERSONAL_MANAGER_DESIGN.md`, `docs/AGENT_BASE_WORKSPACE_SPEC.md`, and
`AGENTS.md`). `op: "save"` and `op: "reset"` atomically persist or clear user
overrides in `data/user/prompts/overrides.json` and take effect immediately
across runtime `systemPrompt.context`, research action `begin`, survey `begin`,
and `journal-metadata` LLM calls. `op: "readFile"` serves path-confined
previews of discovered Skill files and registered spec documents.
`siling_research` `op: "skill"` routes each action to its Skill
(`paper-reading` for `deep`/`note`/`comparisonNote`/`impression`/`insight`/`delta`,
and `research-library` for `verify`) and progressively loads only the
task-relevant authoritative `docs/` guides and templates (`PAPER_READING_GUIDE.md`
for `deep`/`verify`, Layer 1-only excerpt of `PAPER_NOTE_GUIDE.md` + Layer 1
template excerpt with empty `body` for `impression`, `PAPER_NOTE_GUIDE.md` for
`insight`/`delta`, and full guide + template + `NOTE_METADATA_SPEC.md` plus
`requiredChecks` for `note`, returning `SYNTHESIS_NOTE_TEMPLATE` for
`comparisonNote`). `op: "begin"` appends per-`kind` minimal input hints without
hardcoding DSH tool names.

`POST /api/siling.survey` serves the Research Landscape & Open Problems Survey
workspace (`apps/workspace/workspace/library/survey.mjs`, `survey_paper.py`, and
`survey-view.jsx`), centered on the unified **`调研对话`** chat window
(`AgentConversation` / `AgentHub`, docked open by default). Survey reports
persist under `data/user/surveys/<id>/` (`meta.json` + `report.md`, soft-deleted
into `data/user/surveys/.trash/`) with per-survey persistent DSH sessions
(`siling-survey-<id>`) and external runtime session scoping (`codex`,
`antigravity`). Runtime, model, reasoning effort, permissions, streaming,
interrupt, and retry are managed solely inside the unified chat window (the
standalone toolbar `<select>` model override and direct DSH-bypass run path
have been removed). `op: "begin"` accepts `via: "chat"` (plus `force` on
explicit retry) and stores the active `survey.report` run instruction for both
DSH context `siling:survey` (which also covers `library-survey-new-*` draft
sessions) and AgentHub's `getBridgeContext` so external runtimes receive the
exact active run contract. Agent tool `siling_survey` and `library-bridge.mjs`
`survey.*` actions support `create` (allowing direct chat-initiated surveys),
`context`, `skill`, `catalog`, `readPaper`/`read_paper`,
`listSurveys`/`list`, `readSurvey`/`read`, `publish`, `addPapers`/`add_papers`,
`updateMeta`/`update_meta`, and `exportNote`/`export_note`. Survey
`detail` merges structured Agent citations and Markdown-extracted paper links
(arXiv, alphaXiv, Hugging Face Papers, OpenReview, ACL Anthology, DOI, and
direct PDFs) and enriches them live against `PaperCatalog`. Linkage endpoints
support one-click PDF download/ingest/parse (`downloadPaper` via
`survey_paper.py` -> `papers/inbox/<sha256>.pdf` -> public `backend.cli ingest`
& `process` -> `queueCommand add`), link-only queue add (`queuePaper`), catalog
preparation (`ensurePaper`, enabling direct one-click paper note / First
Impression generation via `/api/siling.research` and multi-paper comparison
matrices), Library synthesis note archival (`exportNote` via `notes` CLI), and
topic note export (`exportJournal` into `具身学习日志/专题笔记/` or
`普通笔记/专题笔记/`). The authoritative framework lives in
`docs/RESEARCH_SURVEY_GUIDE.md`.

### Desktop Assistant Bridge (`/api/siling.clipper` <-> `RecorderBridgeServer`)

`apps/workspace/workspace/shell/clipper-control.mjs` syncs `~/.siling.json` and live
state with the native macOS `Siling.app` loopback bridge (`RecorderBridgeServer`,
authenticated via `X-Recorder-Token` written to `data/runtime/meetings/recorder-bridge.json`):

- Status (`GET /assistant/status`) exposes native runtime state including `dockVisible`,
  `panelVisible`, `launcherVisible`, `clipboardHistoryCount`, `indexedAppCount`,
  `screenshotHotkeysEnabled`, `screenshotAutoDetectElements`, `pinnedImagesCount`,
  `screenRecordingTrusted`, `petRestReminderRemainingSeconds`, `petRestBreakActive`,
  `petRestBreakRemainingSeconds`, `recordingState`,
  `agentState`, `accessibilityTrusted`, `hotkeyBindings`, `hotkeyStatuses`, `apiRunning`, `apiPort`, `dshRunning`, `dshPort`,
  `loginItemTarget`, `launcherLogPath`, and active config.
- Live config patch (`POST /assistant/config`) accepts sanitized toggles for dock/pet
  (including `petRestReminderEnabled`, `petRestReminderIntervalMinutes` clamped `1..240`
  default `45`, `petRestReminderStyle` in `gentle|tsundere|random` default `random`,
  `petRestReminderMode` in `bubble|aggressive` default `bubble`,
  `petRestBreakDurationMinutes` clamped `1..60` default `5`, and `petRestAggressiveAction`
  default `"auto"` or any pet action ID),
  workspace port (`port` in `3081|3082`), lifecycle, clip hotkeys (`hotkeysEnabled`),
  visual screenshot/pin settings (`screenshotHotkeysEnabled`,
  `screenshotAutoDetectElements`), customizable global shortcut overrides (`hotkeyBindings`,
  a full-map replacement keyed by `HotKeyActionID` where missing keys use defaults,
  `{ disabled: true }` or `null` explicitly unbinds a shortcut, and bare non-function keys
  or reserved `⌘`-only combos are rejected; `⌘X × 2` double-tap has been removed), and
  native Quick Launcher / Clipboard History settings
  (`launcherEnabled`, `launcherAnchorMode` in `auto|center|dock`,
  `clipboardHistoryEnabled`, `clipboardHistoryMaxItems` clamped `20..1000`,
  `clipboardHistoryRetentionDays` clamped `1..365`, `clipboardAutoPaste`).
- Live actions (`POST /assistant/action`) support workspace/panel/unified-settings control
  (`openNativeSettings` now routes into unified 「Siling 设置」 inside the main workspace
  window), pet reactions (including `rest-reminder`, `rest-reminder-tsundere`,
  `rest-reminder-preview`, `rest-reminder-aggressive-preview`, `rest-reminder-dismiss`,
  `rest-reminder-drawer`, `rest-reminder-reset`, and
  `rest-reminder-snooze`), service/permission/diagnostics lifecycle (`restartServices`,
  `stopServices`, `openLog`, `resetAccessibility`, `revealApp`), visual screenshot/pin
  triggers (`startScreenshot`, `pinClipboard`, `closeAllPins`,
  `openScreenRecordingSettings`), rich Quick Chat invocation (`openQuickChat` carrying
  optional `attach`, `contextKind`, `html`, `text`, `pageUrl`, `windowTitle`,
  `sourceApp`, `imageDataBase64`, `imageName`, `imageMimeType`), and Quick Launcher
  triggers (`openLauncher`, `openClipboardHistory`, `clearClipboardHistory`). Clipboard
  history persists locally under `Data/data/runtime/clipboard/` (`0o600`), skips
  concealed/transient pasteboard markers, and uses `ClipboardTransientGuard` to stay
  deduplicated from `SelectionCapturer`. Temporary screenshots staged for Quick Clip live
  under `Data/data/runtime/screenshots/` (`0o600`, auto-pruned).
- Quick Clip interactive bucket routing (`/api/siling.clip`): `op: "add"` accepts optional
  `basketId` + `fallbackToActive` and returns `item`, `basketId`, `basketTitle`,
  `activeBasketId`, and `baskets[]` summaries; `op: "moveItem"` accepts optional `itemIds[]`
  and `activateTarget: true` (moving newly clipped items to an existing or `createNew` named
  basket and persisting it as the new `activeBasketId` / last-used bucket for subsequent
  `⌥C` / `⌥V` clips when the user takes no action on the toast); `op: "selectBasket"` also
  emits `clip.selectBasket` workspace update notifications.
- Quick Clip automated bucketing, model/source config & bucket tools (`/api/siling.clip`, `clip-bucketing.mjs`, `clip-bucket-tools.jsx`):
  - Config (`config.autoBucket`, persisted `0o600` in `data/runtime/clips/config.json`; `openai.apiKey` is redacted from all API snapshots/responses and only cleared via `openai.clearApiKey: true`): `enabled`, `autoOnIngest`, `mode` (`"rules-first" | "llm" | "rules-only"`), `source` (`"dsh" | "openai-compat" | "agent-hub"`), `dshModel`, `hubProviderId`, `hubModel`, `openai` (`baseUrl`, `model`, `apiKey`), `allowCreateBucket`, `maxActiveBuckets` (`2..28`), `minConfidence` (`0.2..0.98`), `timeoutMs` (`4000..60000`), and ordered `rules[]` (`apps`, `domains`, `exts`, `keywords`, `matchMode`, `targetBasketId` / `newBasketTitle`).
  - Auto-on-ingest: when enabled and no explicit `basketId` (or `skipAutoBucket: true`) is provided on `add` / `addFiles` / `uploadFiles`, local rules apply synchronously inside the HTTP response (safe for macOS `DshClient.swift` timeouts), while unmatched items run LLM classification asynchronously in the background (or inline when `awaitAutoBucket: true`), guarding origin basket membership before moving and emitting `clip.autoBucket`.
  - New HTTP ops: `listModels`, `testAutoBucketSource`, `previewAutoBucket`, `applyBucketPlan`, `classifyItem`, `undoMove` (bounded 8-entry in-memory undo stack restoring `bucketMeta` and cleaning emptied auto-created buckets), `updateBasket` (`title`, `description`, `keywords`, `status`, `target`, `group`), `mergeBaskets`, `deleteBasket` (refuses deleting sole basket; supports `moveItemsToBasketId`), `pruneEmptyBaskets`, and `removeItems`.
  - Agent tool (`siling_clip`) & WorkspaceBridge (`clip.*`): extends `manage_basket` with `description` / `keywords` / `status` and adds `auto_bucket` (defaults to `dryRun: true`), `move_items`, and `merge_baskets`.

### Web Upstream Companion Bridge (`CompanionServer` `/companion/web/*` & `/api/siling.quick-chat-stage`)

`apps/workspace/agent-hub/companion-server.mjs` (`127.0.0.1:3084`, strict Bearer Token auth,
loopback + `chrome-extension://*` CORS) delegates full-web upstream endpoints to
`apps/workspace/workspace/capture/web-upstream.mjs` registered lazily on `AgentHub`:

- `POST /companion/web/lookup`: Read-only local lookup across `PaperCatalog`, Library API
  paper markers (best-effort short timeout), `普通笔记`, `具身学习日志`, and `深度调研`
  matching canonical URLs, arXiv IDs, DOIs, or GitHub `owner/repo` slugs. Returns
  `summaryBadge`, `matches[]` (each with `#workspace=library&...` deep-link `openHash`),
  `canIngestPaper`, and `alreadyInLibrary`.
- `POST /companion/web/clip`: Appends extracted webpage HTML/text/URL/title directly into
  `随手剪藏` (`store.add` with `force: true`) and optionally focuses Siling's clip view.
- `POST /companion/web/quick-chat`: Dispatches webpage context directly to native
  `Siling.app` via `POST /assistant/action` (`action: "openQuickChat"`). When the desktop
  app is offline, stages a one-time short-lived context token retrieved by browser Quick
  Chat via `GET /api/siling.quick-chat-stage?id=<token>`.
- `POST /companion/web/ingest-paper`: Downloads verified `%PDF-` via `survey_paper.py`
  (`papers/inbox/<sha256>.pdf`), invokes `backend.cli ingest` & `process`, adds/updates
  `papers/待读/待读清单.md` via `queue.py`, and invalidates `PaperCatalog`. Falls back
  gracefully to queuing the link with a warning when direct PDF download is unavailable.
- `POST /companion/web/open`: Routes a Library/workspace deep-link `#workspace=...` to
  native `Siling.app` (`openWorkspace`) or returns `mode: "web"` for browser tab opening.

### Library Scratchpad / 「随手记」 (`POST /api/siling.scratchpad` & `?view=scratchpad`)

`apps/workspace/workspace/notes/scratchpad.mjs` + `scratchpad-view.jsx` provide a VS Code-style
multi-tab temporary editor (`Untitled-1`, `Untitled-2`, ...) with local Hot Exit persistence under
`Data/data/runtime/scratchpad/` (`state.json` + atomic `pages/<id>.txt`).

- Operations: `view`, `get`, `create`, `save`, `activate`, `rename`, `close` (non-empty tabs move
  into the bounded `closed` recently-closed trash; closing the last open tab spawns a fresh empty
  tab), `restore` (reopens a specific or most-recently-closed tab, `⌘⇧T`), `purgeClosed`, `reorder`,
  and `promote` (creates a durable Markdown note in `普通笔记` or `具身学习日志` via `Journal.create`,
  wrapping non-Markdown code tabs in fenced code blocks and optionally closing the scratch tab).
- Dual-entry live sync: renders inside the Library workspace (`#section=scratchpad` /
  `#workspace=library&section=scratchpad`) and as a standalone always-on-top macOS floating panel
  (`/?view=scratchpad`, `QuickNotePanel.swift`), triggered globally via `⌥N`, the floating dock,
  Quick Launcher (`quick-note`), menu bar, or `POST /assistant/action` (`action: "openQuickNote"`).
  Mutations emit `workspace.updated` (`workspace: "library", module: "scratchpad"`) with `clientId`
  deduplication for real-time cross-window synchronization.

### Built-in Remote Relay & Mobile PWA (`remoteRelay.*`, `/api/uaw.remote-relay.ca`, `/api/siling.pwa/*`)

`apps/workspace/agent-hub/remote-relay.mjs`, `apps/workspace/workspace/shell/remote-relay-panel.jsx`,
`apps/workspace/workspace/shell/pwa-host.mjs`, and `apps/workspace/workspace/shell/mobile.css` enable
mobile browser / PWA access to Siling without external container runtimes (Docker / OrbStack).

- **Local TLS Gateway + Managed `frpc` (`remote-relay.mjs`)**:
  - Persists configuration (`0600`) and local CA + 730-day SAN server certificates under
    `Data/data/runtime/dsh-siling/remote-relay/` (gitignored).
  - Runs an in-process Node `https` reverse proxy on `127.0.0.1:<tlsPort>` (default `3089`) targeting
    `127.0.0.1:<dshPort>` (`3081`), preserving browser-visible `Host`/`Origin` headers for DSH's
    `--trusted-host` gate, appending `; Secure` to `Set-Cookie`, streaming SSE without buffering, and
    forwarding WebSocket `Upgrade` sockets bidirectionally. `Library API (8787)` remains loopback-only.
  - Manages the `frpc` child process within the Siling lifecycle (cleanly disposed on Siling exit).
  - `apps/workspace/launch.py` reads `remote-relay/config.json` and passes `--trusted-host <host>`
    to DSH so public browser access and device pairing approval pass DSH's authority boundary.
- **UAW RPC (`POST /api/uaw.rpc`)**: `remoteRelay.status`, `remoteRelay.probe`, `remoteRelay.logs`,
  `remoteRelay.saveConfig`, `remoteRelay.start`, `remoteRelay.stop`, and `remoteRelay.restartHost`
  (delegates only to the launcher-provided `SILING_WORKSPACE_RESTART_ARGS`).
- **CA Profile Download**: Authenticated `GET /api/uaw.remote-relay.ca?format=mobileconfig|crt` (and
  gateway public CA-only path `/__siling_ca__/siling-local-ca.mobileconfig` / `.crt`) serves the
  public local Root CA (never private keys or tokens) for one-time mobile trust installation.
- **PWA Assets (`pwa-host.mjs`)**: `GET /api/siling.pwa/manifest.webmanifest`, `/api/siling.pwa/icon.png`,
  `/api/siling.pwa/icon.svg`, and `/api/siling.pwa/sw.js` (minimal pass-through Service Worker with
  `Service-Worker-Allowed: /`, no sensitive API caching). Paired with `<= 768px` responsive mobile
  bottom-tab navigation, slide-over sidebar/inspector drawers, and full-screen mobile settings sheet.

### Personal Manager storage (macOS)

The local DSH owner UI calls `POST /api/siling.personal` with JSON
`{session, op: "storage", command: {op, ...}}`. Storage checks the workspace session
and loopback Host/Origin. The agent action `storage` (DSH `personal_manager` and the
Personal workspace adapter) exposes only a read-only aggregate summary. It does
not accept GUI commands, return paths, or grant transfer or cleanup permission.

| command.op | Inputs and effects |
| --- | --- |
| `view` | Local capacity, drive identity status, previous scan, local archive index, pending and review counts, task history. No implicit scan. |
| `choose` | Opens the macOS folder picker. A selection alone does not grant transfer permission. |
| `settings` | `config` with `roots: [{path,kind}]` (downloads, exports, work), `apps`, `days`, `mib`, `warning`, `reserve`, `overrides: [{field,value,days,mib}]`, `daily`, `reconnect`, `auto`. Changing scan rules invalidates the scan and pending copies. |
| `scan` | Reads directory entries and file attributes in the configured scope. Returns inaccessible paths separately. Never transfers a file. |
| `mark` | `field` is keep, exclude or trip. Supply `path` and optional `remove: true`. Invalidates outstanding plans. |
| `prepare` | `action: "bind"` plus an existing external `path`, or `copy`, `restore`, `trash` plus 1–500 scan/index `ids` and optional restore `destination`. Returns a preview and a session-bound two-minute token. |
| `confirm` | Consumes the matching `token`, `action`, `approved: true`. The host uses its own revision-bound plan. Trash authorizations never enter a durable queue. |
| `resume`, `cancel`, `cancelPending` | Resume confirmed transfers, interrupt the current operation, or withdraw queued transfer requests. Completed records remain queryable. |
| `warning` | Returns a local low-space notice at most once per local calendar day. |

`workspace/personal/storage.py` runs in an isolated Python 3 process. Its local state is
`$SILING_HOME/data/user/personal-manager/storage/index.json` (atomic replacement, mode 0600,
exclusive writer lock). The workspace timer checks opt-in daily scans and reconnections
while the host is running. Automatic continuation only applies to previously confirmed
items. No newly discovered file is auto-authorized.

The archive must be an existing subdirectory of a mounted external volume with a
stable VolumeUUID and matching `.siling-archive-id`. Reads and writes reject symlink
ancestors. Copies and restores use private partial files, SHA-256 read-back and
exclusive naming. Cleanup verifies both files and the current connection before
using macOS Trash. Application storage is advisory only. Coverage is limited to the
known application paths in `storage_scan.py` and the locally indexed archives.
