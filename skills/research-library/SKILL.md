---
name: research-library
description: "Use when the user sends a new paper PDF or link for import and explanation, or for reading and discussing papers in the local research library: search through its API or CLI, open Markdown or original PDFs, cite page-aware chunks, record reading feedback, inspect or correct user memory, and produce grounded summaries, ideas, insights, or research discussions."
---

# Research Library

Use this skill when the task concerns papers stored by the local research-library
project. Prefer the project's API or CLI and the files it points to. Keep the
workflow usable when the API, parser, index, or LLM is unavailable.

The current backend contract and the proposed persistent-reader contract are
both documented here. `implemented` means the checked repository exposes and
validates the interface. `proposed` means a target shape for future code; never
call it, describe it as completed, or work around its absence with ad-hoc
SQLite access.

## User Sends a New Paper

For a new PDF, arXiv/DOI link, or paper webpage sent for reading or import,
read `/Users/tanji/Documents/Document/Work/Research/Library/docs/SINGLE_PAPER_WORKFLOW.md`
and follow that workflow in the Library repository. It covers identity/version
checks, CLI import and processing, direct Codex reading, independent local notes,
and feedback. If the repository has moved, resolve its root and read
`docs/SINGLE_PAPER_WORKFLOW.md` there. Respect temporary-reading-only requests.
Do not invoke backend analysis models or the daily worker for this flow.
For existing-paper discussion too, explain technical terms and paper-defined
abbreviations at first use, verify expansions against the source, and retain
both the original-paper and actual local Markdown links when available.

## Operating Contract

- Resolve the repository root before acting. Inspect the current command and file
  contracts; do not assume an endpoint or command that is not present.
- Treat SQLite as application-owned state. Do not open, edit, or mutate the
  SQLite database directly. Use an exposed API or `python3 -m backend.cli`.
- Preserve raw PDFs, Markdown, extracted chunks, notes, and partial local work
  when an API or LLM call fails. Report the failed step and continue with local
  evidence where possible.
- Never present a model interpretation as a paper statement. Separate every
  answer into `Source facts`, `Model inferences`, and `Unverified questions` when
  more than a trivial answer is requested.
- Cite claims with `paper_id`, page number, and `chunk_id` whenever available.
  If page-aware chunks do not exist, say so and do not invent page citations.
- Before cleanup or deletion, check the marker/protection status for every
  candidate. If that status cannot be obtained through the API or CLI, skip the
  deletion.

## Discover the Library

For Codex-generated page JSON, read `render-protocol.md` in this skill package
before writing or refreshing a render envelope. The protocol is presentation
data only; paper evidence and user state still come from the API/Store
contracts below.

Run CLI examples from the repository root after exporting `PYTHONPATH=code`
for the current shell.

Run these read-only checks from the project root when the interface is unclear:

```bash
export PYTHONPATH=code
python3 -m backend.cli --help
rg --files data/processed data/catalog data/user 2>/dev/null
```

The current CLI provides paper search, PDF processing, analysis, cleanup,
feedback, recommendations, profile inspection, worker execution, and memory
review:

```bash
python3 -m backend.cli search --query "<query>" --mode hybrid --limit 20
python3 -m backend.cli process --paper-id <paper_id>
python3 -m backend.cli analyze --paper-id <paper_id> --kind summary
python3 -m backend.cli analyze --paper-id <paper_id> --kind idea
python3 -m backend.cli recommend --limit 20 --include-seen
python3 -m backend.cli profile --top 20
python3 -m backend.cli feedback --paper-id <paper_id> --event viewed
python3 -m backend.cli feedback --paper-id <paper_id> --event liked
python3 -m backend.cli feedback --paper-id <paper_id> --event saved
python3 -m backend.cli memory list
python3 -m backend.cli memory pending
python3 -m backend.cli memory search --query "<query>"
```

The local Web API is served with `python3 -m backend.cli web` (default
`http://127.0.0.1:8787`). Its JSON envelope is `{ok, data, error}`. Use these
routes when the UI/API is the preferred interface:

- `GET /api/health`
- `GET /api/papers?q=<query>&mode=keyword|semantic|hybrid&page=1&page_size=20`
- `GET /api/papers?view=daily|saved|starred|liked|downloaded|processed|unread|all&sort=recent|published|title|domain&group_by=domain|tag&days=7`
- `GET /api/papers/<paper_id>` for metadata, processing status, links, and events
- `GET /api/papers/<paper_id>/pdf` for a path-confined local PDF when it has been processed
- `GET /api/papers/<paper_id>/document` for parsed Markdown and page-aware chunks
- `GET/PUT /api/papers/<paper_id>/workspace` for durable modal selections,
  retrieval traces, glossary cache, chat messages, and scroll state
- `GET/POST/PUT/DELETE /api/papers/<paper_id>/glossary` for cached term
  explanations; a POST without an explanation asks the paper analysis service
- `GET /api/papers/<paper_id>/context?mode=full|section|keyword` for bounded,
  paper-scoped retrieval with authoritative source locations
- `GET /api/daily-reports?from=<date>&to=<date>&page=1&page_size=20` and
  `GET /api/daily-papers?date=<date>&page=1&page_size=20` for archived daily
  reading data
- `GET /api/papers/<paper_id>/notes|marks|highlights|insights` and matching
  `POST`/`DELETE` routes for auditable reader context
- `GET`, `PUT`, and `DELETE /api/preferences` for scoped structured preferences
- `GET /api/render-data/<page>`, `PUT /api/render-data/<page>`, and
  `GET /api/render-data` for Codex-generated page envelopes
- `POST /api/papers/<paper_id>/process` with `{"force": false}`
- `POST /api/papers/<paper_id>/events` with `{"event_type": "liked", "payload": {}}`;
  use `unliked`, `unsaved`, or `unstarred` to cancel the corresponding marker
  while retaining its audit event
- `GET /api/memory?status=active&q=<query>&limit=100`
- `PUT /api/memory` or `POST /api/memory/correction`
- `POST /api/analysis` with `{"paper_id": "...", "kind": "summary|deep_analysis|idea|insight|discussion"}`
- `POST /api/analysis` with `{"paper_id": "...", "kind": "discussion", "prompt": "...", "selected_text": "..."}` for a grounded paper question
- `POST /api/analysis` with `{"paper_ids": ["..."], "query": "...", "kind": "idea|insight|discussion"}` for cross-paper discussion

The following complete reader-repository interfaces are **proposed, not
currently exposed**:

- `GET/PUT /api/papers/<paper_id>/reader` for a durable
  `research-library.paper-reader.v1` envelope;
- `POST /api/papers/<paper_id>/reader/chat` for paper-scoped persisted chat;
- the model-facing `research_library.paper_retrieve.v1` tool with
  `full_text`, `section`, and `keyword` modes.

The implemented workspace, glossary, and `/context` routes are the current
modal contracts. `POST /api/analysis` and `/api/analysis/stream` consume their
selection and retrieval locations. They are durable projections and analysis
inputs, but do not yet provide the single optimistic-concurrency reader
repository described by `paper-reader.v1`.

The implemented `/api/render-data/<page>` route can store a presentation JSON
override, but it is not the reader repository and cannot establish cleanup
protection for full paper text.

If a route or command is absent in the checked version, do not fabricate it.
Fall back to indexed Markdown/manifest files with `rg`, or report the missing
capability. Use the database path or project configuration supplied by the
API/CLI; do not add ad-hoc SQLite queries to compensate for a missing
interface.

## Open a Paper Reader Modal

When a user asks to open a paper in the persistent reader, use this order:

1. Resolve `paper_id`, then call the implemented paper detail and document
   routes. The detail response supplies flags, annotations, processing state,
   and structured insights; the document response supplies the Markdown body
   and chunk anchors.
2. Render the Markdown body as the left-pane article. Do not concatenate or
   paginate chunks as the visual article. Use chunks only to attach DOM anchors,
   resolve a selected passage, retrieve local context, and cite claims. If the
   document is not processed, report that the full reader is unavailable and
   preserve the external PDF link when present.
3. Put the paper metadata above the body in these Chinese chapters when data is
   available: `大白话介绍`, `论文关键`, `研究启发`, `关键词`, `所属领域`,
   `方法`, and `关键发现`. Keep `Source facts`, `Model inferences`, and
   `Unverified questions` separate for model-generated content.
4. Track each selection as a `research-library.multi-selection.v1` context.
   Preserve non-contiguous segments, `paper_id`, section identity, and all
   resolved `source_locations`. Set `is_source=false`: selected text is user
   context, never evidence. The current daily-chat normalizer accepts at most
   eight segments of 6,000 characters each; reuse those limits for a proposed
   paper modal unless the protocol version changes.
5. Before answering a paper question, use the implemented
   `/api/papers/<paper_id>/context` endpoint for full-text, section, or
   keyword retrieval and pass only its validated locations to paper analysis.
   Use the proposed model-facing retrieval tool only if the runtime advertises
   it. The current analysis endpoint supports multi-selection and section-aware
   context through these HTTP routes.
6. Persist an assistant message only after its JSON envelope and citations have
   been validated. A streamed `delta` is display text, not a completed answer;
   only `complete` may be committed to chat history.

The reader envelope is keyed by `paper_id` and includes an
`artifact_generation`. A reparse can invalidate section/chunk locations; mark
the reader `stale` or rebuild it rather than silently reusing old citations.
The generic render protocol is optional presentation data and must not be used
to make an unprotected deleted artifact readable.

## Glossary Workflow

The glossary route is implemented. A term click or the 词汇检查 action follows
this contract:

1. Normalize the selected term but retain its displayed spelling and aliases.
2. Resolve the term to one or more local chunk/section locations. If it came
   from a user selection, preserve that selection as context and retrieve the
   surrounding local text before asking the model.
3. Return or persist a `research-library.paper-glossary.v1` entry with
   `status`, `origin`, `locations`, `model_metadata`, and an explanation that
   includes `plain_language`, `technical_definition`, and `why_it_matters`.
4. Put every supported claim in `source_facts` with citations; put explanatory
   extensions in `model_inferences`; put ambiguity or missing evidence in
   `unverified_questions`. Explanations are Simplified Chinese by default.
5. On a cache hit, return the stored explanation without another model call.
   Proactively suggested terms may be `pending` until explained; a failed
   explanation must remain visibly `failed` or `fallback`, never look complete.

If the glossary interface is temporarily unavailable, preserve the selected
term and source location for retry. Do not present a failed or fallback
explanation as a successful model result.

## Paper Retrieval Tool

Use only the proposed `research_library.paper_retrieve.v1` tool when the
runtime advertises it. Its request is paper-scoped and has exactly three modes:

```json
{
  "paper_id": "arxiv:...",
  "mode": "full_text|section|keyword",
  "query": "optional term or phrase",
  "section_id": "optional exact section",
  "limit": 8,
  "cursor": null
}
```

`full_text` returns ordered, bounded pages/chunks; `section` resolves one
section and its chunks; `keyword` returns ranked snippets for a required term
or phrase within the current paper. Each result must carry `paper_id`,
`chunk_id`, optional `section_id`, authoritative page bounds, and a
`source_key`. Use `next_cursor` when `has_more=true`; do not ask the model to
guess the rest of a truncated result. The implemented paper-scoped
`/api/papers/<paper_id>/context` endpoint is the HTTP retrieval adapter used by
the current reader. Existing global keyword/semantic/hybrid search is a
fallback for discovery, not proof that the model-facing tool exists.

## Find and Open a Paper

1. Resolve a stable `paper_id` from API search, CLI search output, a manifest,
   or Markdown metadata. For arXiv, retain the normalized ID and the
   external/versioned ID when both are available.
2. Use `GET /api/papers/<paper_id>` or the processing result to locate the
   parsed Markdown and original PDF. Prefer Markdown and page-aware chunks for
   analysis. Open the PDF when the user asks for visual layout, figures,
   tables, formulas, or a check against extraction.
3. Record the exact local path and extraction status in working notes. Do not
   guess a path from a title or silently substitute a different paper.
4. Search Markdown with literal paper IDs and focused terms when no search API
   exists. Keep a result's `paper_id`, `page_start/page_end`, and `chunk_id`
   attached to its text while reading.

If a parser produced plain text without page boundaries, label the result as
non-page-aware. If extraction is incomplete or garbled, distinguish extracted
text from the PDF view and lower confidence rather than repairing quotations
silently.

## Summarize and Discuss

Explain papers for a curious reader who may not know the paper's subfield.
Use natural Chinese by default and give enough context for the explanation to
stand on its own. Keep the setup proportional to the question: a short answer
still needs a brief orientation, not a long literature review.

Normally orient the reader before presenting the main conclusion: explain what
problem the paper addresses and why it matters, what makes it difficult or
what prior work leaves open, then describe the paper's approach in plain
language before relying on its formal names. Connect the method, evidence, and
conclusion so the reader can follow how one leads to the next. Do not open with
an unexplained result or a string of technical labels. If the user explicitly
asks for an answer-first format, give the direct answer and add the minimum
context immediately after it.

At first use, explain each necessary technical term in ordinary language and
state what role it plays in this paper. Expand abbreviations only when the
paper confirms the full form; otherwise say it is not specified. Use a small
example only when it accurately clarifies the paper's setup, and preserve the
paper's evidence and caveats rather than replacing them with an analogy.
Before sending, check that a reader unfamiliar with the subfield can identify
the problem, what the method does, and what the evidence supports. Add only the
context needed to make that chain clear.

For a summary, first retrieve the relevant chunks, then cover only what the
evidence supports: problem, claimed contribution, method, data/experiments,
results, limitations, and open questions. Attach citations to claims, not only
to a final bibliography. For the modal's left pane, the article itself is
Markdown; retrieval chunks are citation/navigation data rather than the
display layout.

For ideas, insights, or discussion:

- Cite the paper's premise before extending it.
- Mark extensions as model-generated hypotheses, not author claims.
- State assumptions, likely failure modes, and a concrete validation or
  experiment for each proposed direction.
- Compare multiple papers only after preserving each paper's identity and
  citations; do not merge similarly named methods.

Use this compact response shape unless the user asks for another format. Start
with a short context-setting paragraph; use these labels to distinguish
evidence from interpretation, not as a substitute for explaining the reasoning:

```text
Source facts
- ... (paper_id=..., p. ..., chunk=...)

Model inferences
- ... (based on paper_id=..., p. ..., chunk=...)

Unverified questions
- ...
```

When the LLM is unavailable, return a source-grounded extract or a clearly
marked incomplete result. Do not discard local notes or claim that semantic
analysis succeeded.

## Record Reading Feedback

Record an explicit user action immediately through the API or CLI, preserving
the `paper_id`:

- `viewed` for a reading/view event;
- `opened` only when the paper was actually opened;
- `liked` or `saved` only when the user explicitly requests it;
- `unliked`, `unsaved`, or `unstarred` when the user explicitly cancels a marker;
- `disliked`, `skipped`, or `not_relevant` only for the corresponding action;
- include explicit topics with `--topics` or the API's equivalent.

The current Web API supports `liked`, `saved`, `starred`, `unliked`, `unsaved`,
`unstarred`, `opened`, `viewed`, `skipped`, `disliked`, and `not_relevant`; the
current CLI does not expose `starred` or cancellation events, so use the API
for those events. Do not silently map `starred` to `saved`. Treat a failed
feedback call as a recoverable local-work failure and surface it for retry.

## Inspect and Correct Memory

Read `data/user/memory.md` before describing or changing the preference profile.
Keep stable preferences, active research interests, constraints, and tentative
hypotheses visibly distinct. Show the proposed text change before applying a
user-requested correction, and preserve the user's wording where possible.

The current backend also exposes auditable memory proposals:

```bash
python3 -m backend.cli memory list
python3 -m backend.cli memory pending
python3 -m backend.cli memory accept --proposal-id <proposal_id>
python3 -m backend.cli memory reject --proposal-id <proposal_id> --reason "<reason>"
python3 -m backend.cli memory consolidate
python3 -m backend.cli memory history --memory-id <memory_id>
```

Use proposal/review operations when the backend supports them. Never update
accepted memory by editing SQLite. If `memory.md` and backend memory disagree,
show both states, identify the conflict, and do not silently overwrite either
one.

## Cleanup Guard

For a requested age-based cleanup, first produce the candidate list with
`paper_id`, age, local paths, and source. Obtain marker/protection status from
`GET /api/papers/<paper_id>` or an equivalent read-only API/CLI and retain every
paper marked `liked`, `saved`, `starred`, or otherwise protected. Retain its
Markdown, notes, metadata, and source links unless the user explicitly requests
otherwise. Invoke `python3 -m backend.cli cleanup` only after this check and
only when the current cleanup implementation enforces the same protection
rules; otherwise use a narrow project-provided operation or skip deletion.
Never run a broad `rm`. Verify the result and report skipped candidates and any
cleanup failure.

The current cleanup extends the same protection decision to document resources,
glossary entries, and workspace state. An unprotected expired paper loses
those derived records with its PDF, Markdown, sections/chunks, and indexes;
the paper record, feedback audit, and archived daily reports remain. The
complete reader envelope and canonical persisted chat repository are still
proposed. If a render JSON still contains a copy of a deleted paper, treat it
as stale presentation data rather than bypassing the cleanup guard.

## Failure Discipline

Use local files and deterministic CLI behavior as the fallback for API/LLM
outages. Keep incomplete artifacts marked as incomplete, preserve source
locations, and retry only idempotent operations. Do not turn a timeout,
missing chunk, parser failure, or unsupported event into a fabricated success.
