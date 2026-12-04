# Directory Structure

The repository separates the paper corpus, application code, and runtime data.
Paper subdirectories retain their existing names and manual curation.

```text
Library/
├── papers/                  # PDFs, paper collections, and paper attachments
│   ├── DataAgent/            # Hand-curated paper collection
│   ├── NL2SQL/               # Hand-curated paper collection
│   └── ...
├── code/                    # Application code and development utilities
│   ├── backend/              # Source-independent application code
│   │   ├── evolution/        # Preference learning, scoring, and persistence
│   │   └── sources/           # Source adapters, including arXiv
│   ├── frontend/             # Static reading/search UI
│   ├── scripts/              # Repeatable maintenance commands
│   └── tests/                # Backend tests
├── data/
│   ├── catalog/             # Inventories and deduplication reports
│   ├── processed/           # Downloaded PDFs and parsed Markdown/chunks
│   ├── runtime/             # SQLite state and worker runtime files
│   ├── user/                # Explicit preferences and feedback exports
│   ├── output/              # Archived reports, render JSON, and other outputs
│   └── tmp/                 # Temporary local artifacts
├── docs/                    # Architecture and operational notes
├── skills/                  # Repository-local Codex skill package
├── README.md                # Project entry points
└── AGENTS.md                # Agent operating instructions
```

Codex daily preparation manifests live in `data/output/preparations/<date>/`.
Codex input JSON, evidence exports and Markdown reports live in
`data/output/codex/<date>/`. These are generated handoff/archive files; paper and
preference state remains managed by the backend CLI and Store.

The inventory is generated with:

```bash
PYTHONPATH=code python3 code/scripts/inventory.py
```

The inventory records relative path, material type, size, SHA-256, and
duplicate groups. It does not move or delete source files.

Chat-first note code lives in `code/backend/notes/`; its discoverable skill is
maintained in `skills/research-notes/`. The existing application database owns
note records and revisions. `data/user/notes/views/` contains generated current
Markdown, `index.md`, and `history/<note_id>/r<N>.md` snapshots for reading.
`data/user/notes/exports/<unique-run>/` contains explicitly requested notes-only
backup bundles and Markdown copies. These local personal data remain ignored
by Git; linked source files are not moved or copied automatically.
