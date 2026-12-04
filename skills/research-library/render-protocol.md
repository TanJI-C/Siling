# Render Data Protocol

The library exposes page data as a stable JSON envelope so a Codex task can
generate or refresh a view without writing frontend-specific HTML.

This protocol distinguishes the implemented presentation and paper-context
routes from the proposed unified reader repository. The generic page envelope,
`GET/PUT /api/render-data/<page>`, the paper document/workspace/glossary/context
routes, and analysis SSE are implemented. The unified `paper-reader.v1`
envelope, model-facing paper retrieval tool, and canonical reader-chat
repository defined below remain proposed.

## Envelope

Every document uses:

```json
{
  "schema": "research-library.render.v1",
  "version": 1,
  "page": "daily",
  "source": "codex",
  "updated_at": "2026-08-03T05:00:00+00:00",
  "metadata": {},
  "data": {}
}
```

`data` is page-specific JSON. The page name is a safe identifier such as
`daily`, `library`, `report-2026-08-03`, or `ideas`. Files are stored under
`data/output/render/<page>.json` and are never used as the SQLite source of
truth.

## HTTP contract

- `GET /api/render-data/<page>` reads one envelope.
- `PUT /api/render-data/<page>` accepts either an envelope or a raw `data`
  value and writes it atomically.
- `GET /api/render-data` lists valid envelopes.

The static UI should use the shared `RL.renderData(page)` loader and treat a
missing file as an optional override. It must continue to render from normal
API data when no generated JSON exists.

Do not place an unprotected paper's authoritative full text only in a generic
render file. Render files are presentation overrides and are not consulted by
the document cleanup guard. Until the proposed reader repository exists, a
Codex-generated reader projection may be used for design work only and must
fall back to `GET /api/papers/<paper_id>`,
`GET /api/papers/<paper_id>/document`, and the implemented workspace/context
routes for live data.

## Page data shapes

The `daily` page accepts `items`, `papers`, `calendar_items`, or `groups` for
the calendar index, plus `reports` or `daily_reports` for date-keyed report
records. `total`, `page`, `page_size`, and `has_more` are optional metadata.
Selecting a date still uses `/api/daily-papers` when that endpoint is available,
so generated calendar data cannot bypass date-level pagination.

The `library` page accepts `items`, `papers`, or grouped `groups` entries with
the same paper shape returned by `GET /api/papers`. A generated library file is
used only for the unfiltered default view; active filters, sorting changes,
and pagination always query the backend.

Paper objects should retain a stable `paper_id`, title, dates, tags, domain,
keywords, methods, `flags`, and `processing` state. Report and insight claims
must keep their `paper_id` and page/chunk locations when available.

## Location and citation protocol

Sections and chunks are document identity, not presentation decoration:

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

`section_id`, `chunk_id`, and page fields come from the parser/store. Page
fields are authoritative when present and must be `null` or omitted when the
parser has no page boundary. `source_key` is the stable proposed citation key
`paper_id::chunk_id`; existing `paper-reading.v1` records may omit it, in which
case a consumer derives it without changing the original record. A citation
may add a short `quote` and `claim_role`, but a model may cite only a location
that exists in the supplied local context.

The current `/api/papers/<paper_id>/document` response exposes `markdown`,
`sections`, `chunks`, and explicit `resources`; chunk records include
`chunk_id`, optional `section_id`, page boundaries, and ordinal. Resource
records report image/table references and whether the parser produced an
available local asset. A reader renderer uses Markdown as the article body and
uses chunk/section attributes only for navigation, selection resolution, and
citation highlighting.

## Reading and daily-report envelopes

The backend emits two stable analysis shapes for renderer and Codex consumers:

```json
{
  "schema": "research-library.paper-reading.v1",
  "version": 1,
  "paper_id": "arxiv:...",
  "kind": "summary",
  "status": "succeeded",
  "content": {
    "core_question": "...",
    "method": "...",
    "contributions": [],
    "evidence": [],
    "limitations": [],
    "keywords": [],
    "domains": [],
    "methods": [],
    "key_findings": [],
    "insights": [],
    "source_facts": [],
    "model_inferences": [],
    "unverified_questions": [],
    "document_coverage": {
      "mode": "full_document",
      "complete": true,
      "total_chunks": 0,
      "included_chunks": 0,
      "total_chars": 0,
      "included_chars": 0
    }
  },
  "source": {
    "chunk_ids": [],
    "locations": []
  }
}
```

The daily report uses `research-library.daily-report.v2`. Its primary
`content` chapters are `title`, `overview`, `today_key`,
`recommended_reading`, `not_recommended_reading`, `research_opportunities`,
`follow_up_questions`, `keywords`, `domains`, `methods`, `source_facts`,
`model_inferences`, and `unverified_questions`. Each reading item retains
`paper_id`, `title`, a short ranking `reason`, and a substantive
`plain_language` introduction. The introduction normally uses four to six
Simplified Chinese sentences (about 180 to 300 Chinese characters) to cover
the problem, method, evidence or result, practical meaning, and one important
limitation or unresolved point; lower-priority papers are not shortened.
`paper_summaries` is optional machine compatibility data and is not required
for rendering the main report. Top-level
`source_locations` use the composite key `paper_id + chunk_id`; page fields are
copied from local parsed metadata and must not be invented by a model.
`status: "fallback"` or `content.generation_note` means local deterministic
output was used.
The current daily-report prompt requires user-visible report prose and labels
to be Simplified Chinese; paper titles, author names, identifiers, citations,
and established technical terms may remain in their original form.

Daily-report chat uses `research-library.daily-report-chat.v1` and returns
`content.answer`, the three evidence-layer lists, and validated
`source_locations`. The frontend may persist conversation messages locally,
but the archived report and paper store remain the source of truth.

## Persistent paper reader envelope (proposed)

The modal's durable projection is `research-library.paper-reader.v1`. It is
paper-scoped and must be keyed by the stable `paper_id`, never by a title or a
browser tab. The minimum envelope is:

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
  "reader_meta": {
    "plain_language_intro": "用大白话介绍这篇论文。",
    "key_findings": [],
    "research_opportunities": [],
    "keywords": [],
    "domains": [],
    "methods": [],
    "source_facts": [],
    "model_inferences": [],
    "unverified_questions": []
  },
  "document": {
    "format": "markdown",
    "markdown": "# Paper title\n\n...",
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
    "coverage": {}
  },
  "annotations": {
    "notes": [],
    "marks": [],
    "highlights": [],
    "insights": []
  },
  "glossary": {
    "schema": "research-library.paper-glossary.v1",
    "terms": []
  },
  "chat": {
    "conversation_id": "reader-arxiv-2607-29173",
    "messages": []
  },
  "persistence": {
    "storage": "paper_reader_artifact",
    "protected": false,
    "protected_by": [],
    "retain_until": "2026-08-10T05:00:00+00:00",
    "cleanup_status": "scheduled"
  }
}
```

`reader_meta` is the information shown above the original article. Its user
visible Chinese chapters are `大白话介绍`, `论文关键`, `研究启发`,
`关键词`, `所属领域`, `方法`, and `关键发现`; the machine fields may use
`plain_language_intro`, `key_findings`, `research_opportunities`, `keywords`,
`domains`, and `methods`. Analysis claims retain the three evidence-layer
lists. The Markdown body is rendered as one document; chunks must not be
stitched together as the UI's primary layout. `assets` is reserved for parsed
images, tables, formulas, and their safe local or data references. The current
parser/API does not yet provide a complete asset manifest, so an empty or
missing list means the renderer must show the available Markdown only.

The minimum section fields are `section_id`, `title`, `level`, `ordinal`, and
optional page bounds. The minimum chunk fields are `chunk_id`, `section_id`,
`ordinal`, optional page bounds, and `content`. A rendered resource has
`resource_id`, `resource_type`, `reference`, `location`, and `status`; resource
paths must be served or embedded safely, never arbitrary filesystem paths. The
implemented document route exposes section and resource status projections,
while a complete asset manifest and safe resource-serving route remain future
work. The intended modal is
a two-pane projection with `document` on the left and `chat` on the right.
Transient presentation values such as `layout="two_pane"` and
`dismiss="outside_click"` describe UI behavior and are not evidence or
protection state.

The proposed reader persistence operations are:

- `GET /api/papers/<paper_id>/reader`: load the durable envelope;
- `PUT /api/papers/<paper_id>/reader`: atomically replace or patch it, requiring
  the current `revision` for concurrent writers;
- `POST /api/papers/<paper_id>/reader/chat`: append a user message and persist
  the assistant result, with optional SSE `start`, `delta`, `complete`, and
  `error` events.

These routes are not implemented in the checked backend. The current
`/api/render-data/<page>` route can store an optional presentation envelope,
but it is not a substitute for these operations and cannot establish artifact
protection.

`chat.messages` is an append-only logical history. Each message has
`message_id`, `role=user|assistant`, `content`, `created_at`, optional
`selected_context`, `citations`, `retrieval_trace`, and `status`. Assistant
content must be in Simplified Chinese unless requested otherwise and must
separate `Source facts`, `Model inferences`, and `Unverified questions`.
Transient modal state (`open`, window size, split ratio, scroll offsets, and an
in-progress selection) may be stored separately as UI state; it is never a
paper fact and is not a completed message.

## Multi-selection context (proposed reader form)

The durable/context form is `research-library.multi-selection.v1`:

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
      "text": "用户选中的段落",
      "is_source": false,
      "section_id": "section-method",
      "section_title": "Method",
      "source_locations": []
    }
  ],
  "flattened_text": "用户选中的段落"
}
```

Separate non-contiguous selections remain separate `segments` and each segment
records the resolved section. Text selected by a user is context, not evidence;
only its `source_locations` may guide retrieval of the corresponding local
chunks. The current daily-chat implementation accepts up to eight selection
items (6,000 characters per item) and a legacy flattened `selected_text` field.
The proposed paper-reader chat reuses that wire shape and limit until a new
protocol version is published. `resolution=partial|unresolved` must be shown
as such and must never receive an invented citation.

## Paper glossary (implemented projection; unified embedding proposed)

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
        "plain_language": "用大白话解释该术语。",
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

`origin` is `proactive`, `user_requested`, or `user_edited`. New-paper
processing may persist `status=pending` candidates so the UI can mark a term
before the first explanation. The user selection that triggered an explanation
may be retained as context, but it is not a source fact. The implemented
operations are `GET/POST/PUT/DELETE /api/papers/<paper_id>/glossary` (with an
optional term ID). A POST without an explanation invokes paper Q&A and stores
the generated explanation, source locations, model metadata, and visible
fallback status. A cache hit must return the persisted explanation without
another model call. Explanations and their locations are deleted with
unprotected artifacts at cleanup; protected papers retain them.

## Paper retrieval tool (proposed)

The canonical model-facing tool is `research_library.paper_retrieve.v1`:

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

It is deliberately paper-scoped and has exactly these modes:

- `full_text`: ordered, paginated Markdown-backed chunks for the whole paper;
- `section`: one exact/resolved section and its ordered chunks;
- `keyword`: ranked snippets for a required term or phrase within this paper.

Every response is `research-library.paper-retrieval.v1` with `paper_id`,
`mode`, `items`, `locations`, `has_more`, `next_cursor`, `coverage`, and
`status=succeeded|partial|unavailable`. Each item includes `text` or
`snippet`, a score when ranking applies, and a canonical location with
`source_key`. `full_text` must still be bounded and paginated. The tool must
return parser/store page and section fields, not model-generated locations.
There is no current model-facing tool for these modes. The implemented
`GET /api/papers/<paper_id>/context?mode=full|section|keyword` endpoint is the
paper-scoped HTTP adapter used by the reader; the existing global search
service and `/api/papers?q=...` endpoint do not satisfy the model-tool contract.

## Reader cleanup and protection (proposed extension)

`persistence` is server-derived. On every cleanup run, resolve active
`liked`/`saved`/`starred` state from the authoritative feedback store. The
current implementation deletes unprotected expired PDFs, parsed document
artifacts, resources, glossary entries, and workspace state; protected papers
retain them. Always retain the paper metadata, feedback audit, and archived
daily reports. The proposed reader repository would extend the same decision
to its canonical envelope, extracted assets, and persisted chat. Daily reports
must mark citations whose chunks were removed as unavailable instead of
deleting the report.

## Paper context

Paper analysis consumes `GET /api/papers/<paper_id>` plus its document chunks,
paper insights, and annotations. User notes, marks, highlights, multi-selection
segments, and glossary explanations are context for the model, not source
facts. Preference records have a `scope` and `category` so daily reports, idea
mining, retrieval, and general reading rules can be managed separately. A
future reader repository must preserve this distinction when it persists chat
messages or generated Markdown projections.
