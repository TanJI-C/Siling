# Directory Structure

The existing paper files are preserved because their current locations encode manual curation. New application state follows this structure:

```text
Library/
├── backend/                 # Source-independent application code
│   ├── evolution/           # Preference learning, scoring, and persistence
│   └── sources/             # Normalized source adapter contract and arXiv adapter
├── data/
│   ├── catalog/             # Inventories and deduplication reports
│   ├── processed/           # Downloaded PDFs and parsed Markdown/chunks
│   ├── runtime/             # SQLite state and worker runtime files
│   └── user/                # Explicit preferences, projects, and feedback exports
├── docs/                    # Architecture and operational notes
├── scripts/                 # Repeatable maintenance commands
├── tests/                   # Backend tests
├── topic directories/       # Existing hand-curated paper collections
└── root-level papers/       # Existing unclassified papers, retained for now
```

The initial inventory is generated with:

```bash
python3 scripts/inventory.py
```

The inventory records relative path, material type, size, SHA-256, and duplicate groups. It does not move or delete source files.
