# Development Guide

Repository development rules moved out of root `AGENTS.md` so corpus-only research sessions (`cwd = Data/`) do not load build, test, and publish instructions by default.

## Performance and memory

This is a hardware-resource-sensitive project: prioritize user experience (speed/responsiveness and UI quality) first, and within that constraint keep memory usage as low as possible. Avoid unnecessary resident processes, unbounded caches or buffers, duplicate state, and eager loading of heavy views/assets, without trading away speed or UI polish.

## Editing workflow

Before editing, inspect `git status --short --branch` and relevant `git diff`. For cross-module changes read `README.md`, `docs/ARCHITECTURE.md`, `docs/INTERFACES.md`, `docs/DIRECTORY_STRUCTURE.md` and the relevant workspace specification. Prefer existing boundaries; update code, tests and interface docs together. Frontends must not access SQLite directly; preserve page/section/chunk provenance. Do not edit the upstream submodule `vendor/deepseek-harness/`.

## Commands and verification

From the root, set `PYTHONPATH=services/library-api`; discover commands with `python3 -m backend.cli --help`. Test changes with focused tests and the relevant full suite:

- **Backend**: `python3 -m unittest discover -s services/library-api/tests -p 'test_*.py'`
- **Workspace**: `cd apps/workspace && npm run build && npm run check:arch && npm test`, plus `npm run test:parity` / `npm run test:browser` via `tests/helpers/siling-browser-harness.mjs` and visual screenshot inspection for UI/chat UX verification
- **Desktop**: `cd apps/desktop-macos && bash test_core.sh && bash build_app.sh --no-install`

For workspace UI changes always read `docs/FRONTEND_ENGINEERING_GUIDE.md` and `docs/AGENT_BASE_WORKSPACE_SPEC.md`, list key states/edge cases before coding, keep chat behavior unified in `workspace/agents/use-uaw-chat-session.mjs`, `uaw-chat-session-core.mjs`, and `use-uaw-find.mjs` rather than duplicating across main, floating, and quick-chat surfaces, and import pure shared helpers from `workspace/shared/`. Review final diff/status.

## Workspace quick-update publish

After fully completing and verifying a user's code request (once edits, tests, and final diff/status review are done), proactively publish an update following `skills/workspace-update/SKILL.md` whenever the changes are within its `apps/workspace/` scope—without waiting for a separate publish prompt. Run this as the final step (not during intermediate edits or routine builds) and do not modify `apps/workspace/` or run a plain `npm run build` afterward; continue to follow the skill's safe-restart and scope rules (for changes outside `apps/workspace/`, such as `services/library-api/` or `apps/desktop-macos/`, report the required restart/rebuild instead).
