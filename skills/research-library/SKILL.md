---
name: research-library
description: "Use for reading and discussing papers in the local research library: search through its API or CLI, open Markdown or original PDFs, cite page-aware chunks, record reading feedback, inspect or correct user memory, and produce grounded summaries, ideas, insights, or research discussions."
---

# Research Library

Use this skill when the task concerns papers stored by the local research-library
project. Prefer the project's API or CLI and the files it points to. Keep the
workflow usable when the API, parser, index, or LLM is unavailable.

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

Run these read-only checks from the project root when the interface is unclear:

```bash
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
- `GET /api/papers/<paper_id>` for metadata, processing status, links, and events
- `GET /api/papers/<paper_id>/document` for parsed Markdown and page-aware chunks
- `POST /api/papers/<paper_id>/process` with `{"force": false}`
- `POST /api/papers/<paper_id>/events` with `{"event_type": "liked", "payload": {}}`
- `GET /api/memory?status=active&q=<query>&limit=100`
- `PUT /api/memory` or `POST /api/memory/correction`
- `POST /api/analysis` with `{"paper_id": "...", "kind": "summary|deep_analysis|idea|insight|discussion"}`
- `POST /api/analysis` with `{"paper_ids": ["..."], "query": "...", "kind": "idea|insight|discussion"}` for cross-paper discussion

If a route or command is absent in the checked version, do not fabricate it.
Fall back to indexed Markdown/manifest files with `rg`, or report the missing
capability. Use the database path or project configuration supplied by the
API/CLI; do not add ad-hoc SQLite queries to compensate for a missing
interface.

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

For a summary, first retrieve the relevant chunks, then cover only what the
evidence supports: problem, claimed contribution, method, data/experiments,
results, limitations, and open questions. Attach citations to claims, not only
to a final bibliography.

For ideas, insights, or discussion:

- Cite the paper's premise before extending it.
- Mark extensions as model-generated hypotheses, not author claims.
- State assumptions, likely failure modes, and a concrete validation or
  experiment for each proposed direction.
- Compare multiple papers only after preserving each paper's identity and
  citations; do not merge similarly named methods.

Use this compact response shape unless the user asks for another format:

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
- `disliked`, `skipped`, or `not_relevant` only for the corresponding action;
- include explicit topics with `--topics` or the API's equivalent.

The current Web API supports `liked`, `saved`, `starred`, `opened`, `viewed`,
`skipped`, `disliked`, and `not_relevant`; the current CLI does not expose
`starred`, so use the API for that event. Do not silently map `starred` to
`saved`. Treat a failed feedback call as a recoverable local-work failure and
surface it for retry.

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

## Failure Discipline

Use local files and deterministic CLI behavior as the fallback for API/LLM
outages. Keep incomplete artifacts marked as incomplete, preserve source
locations, and retry only idempotent operations. Do not turn a timeout,
missing chunk, parser failure, or unsupported event into a fabricated success.
