#!/usr/bin/env bash
set -euo pipefail

# Out-of-session Plan B physical migration script:
#   1. Moves repo:   /path/to/Library -> /path/to/Siling
#   2. Moves data:   papers/, 具身学习日志/, 普通笔记/, data/ -> Siling/Data/{papers,具身学习日志,普通笔记,data}
#      (APFS case-insensitive safe 2-step rename for data/ -> Data/data/)
#   3. Updates parent symlink ../deepseek-harness -> Siling/vendor/deepseek-harness
#   4. Repairs Git linked worktrees and updates ~/.siling.json (workspaceCheckout=Siling, libraryRoot=Siling/Data)
#   5. Optionally moves loose root PDFs/HTML into Data/papers/inbox/ (--tidy-root)
#   6. Optionally migrates external drive offload dir & symlinks (--migrate-pssd, reads `destination` key)
#   7. Optionally updates Git remote origin (--update-remote --new-remote <url>)
#   8. Rebuilds & reinstalls /Applications/Siling.app from apps/desktop-macos/build_app.sh
#
# Default mode is DRY-RUN (prints every planned action without mutating anything).
# Run from OUTSIDE the repository directory (e.g., `cd ~`) with `--apply`:
#   cd ~ && bash /path/to/Library/scripts/migrate_to_siling.sh --stop-running --apply

SCRIPT_REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
OLD_DIR="$SCRIPT_REPO_DIR"
NEW_DIR=""
NEW_REMOTE=""

APPLY=0
UPDATE_REMOTE=0
MIGRATE_PSSD=0
STOP_RUNNING=0
TIDY_ROOT=0

usage() {
  cat <<'EOF'
Usage: migrate_to_siling.sh [options]

Options:
  --apply            Actually perform the migration (default: dry-run preview)
  --stop-running     Gracefully stop running Siling.app / DSH / Siling API processes before moving
  --tidy-root        Move loose root PDFs/HTML into Data/papers/inbox/ and remove stray {{pkgetc}}/
  --update-remote    Also run `git remote set-url origin <url>` (requires --new-remote)
  --new-remote URL   Target Git remote URL used with --update-remote
  --migrate-pssd     Also rename external offload `.../Library` -> `.../Siling` and relink symlinks (if mounted)
  --old-dir PATH     Override source repo path (default: directory containing this script's repo)
  --new-dir PATH     Override target repo path (default: <parent-of-old-dir>/Siling)
  -h, --help         Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --stop-running) STOP_RUNNING=1 ;;
    --tidy-root) TIDY_ROOT=1 ;;
    --update-remote) UPDATE_REMOTE=1 ;;
    --new-remote) NEW_REMOTE="$2"; shift ;;
    --migrate-pssd) MIGRATE_PSSD=1 ;;
    --old-dir) OLD_DIR="$2"; shift ;;
    --new-dir) NEW_DIR="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if [[ -z "$NEW_DIR" ]]; then
  NEW_DIR="$(dirname "$OLD_DIR")/Siling"
fi

run() {
  if [[ "$APPLY" == "1" ]]; then
    echo "+ $*"
    "$@"
  else
    echo "[dry-run] $*"
  fi
}

has_exact_entry() {
  python3 - "$1" "$2" <<'PY'
import os, sys
parent, name = sys.argv[1], sys.argv[2]
try:
    sys.exit(0 if name in os.listdir(parent) else 1)
except OSError:
    sys.exit(1)
PY
}

echo "=== Siling Plan B Physical Directory & Data/ Migration ==="
echo "Mode:       $( [[ "$APPLY" == "1" ]] && echo "APPLY" || echo "DRY-RUN (pass --apply to execute)" )"
echo "Old dir:    $OLD_DIR"
echo "New dir:    $NEW_DIR"
echo "SILING_HOME: $NEW_DIR/Data"
echo

# 1. Safety guard: refuse to mv directory we are currently standing inside
CUR_PWD="$(pwd -P)"
if [[ "$APPLY" == "1" && ( "$CUR_PWD" == "$OLD_DIR" || "$CUR_PWD" == "$OLD_DIR/"* ) ]]; then
  echo "ERROR: Your current shell directory is inside $OLD_DIR." >&2
  echo "Please run 'cd ~' first and then re-run this script with --apply." >&2
  exit 1
fi

# 2. Check for active meeting recording before touching processes
BRIDGE_FILE=""
for candidate in \
  "$OLD_DIR/Data/data/runtime/meetings/recorder-bridge.json" \
  "$OLD_DIR/data/runtime/meetings/recorder-bridge.json" \
  "$NEW_DIR/Data/data/runtime/meetings/recorder-bridge.json" \
  "$NEW_DIR/data/runtime/meetings/recorder-bridge.json"; do
  if [[ -f "$candidate" ]]; then
    BRIDGE_FILE="$candidate"
    break
  fi
done
if [[ -n "$BRIDGE_FILE" ]]; then
  REC_STATE="$(python3 - "$BRIDGE_FILE" <<'PY' || true
import json, sys, urllib.request
try:
    info = json.load(open(sys.argv[1]))
    req = urllib.request.Request(
        f"http://127.0.0.1:{info['port']}/assistant/status",
        headers={"X-Recorder-Token": str(info["token"])},
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=1.5) as resp:
        data = json.loads(resp.read().decode())
        print(data.get("recordingState", "idle"))
except Exception:
    print("idle")
PY
)"
  if [[ -n "$REC_STATE" && "$REC_STATE" != "idle" ]]; then
    echo "ERROR: Active meeting recording detected ($REC_STATE). Stop recording first." >&2
    exit 1
  fi
fi

# 3. Stop running services if requested (or warn if still running in apply mode)
if pgrep -f "/Applications/Siling.app/Contents/MacOS/Siling|$OLD_DIR/apps/workspace|$OLD_DIR/code/dsh-workspace|$OLD_DIR/services/library-api|$OLD_DIR/code/backend|backend\.cli web" >/dev/null 2>&1; then
  if [[ "$STOP_RUNNING" == "1" ]]; then
    run osascript -e 'tell application "Siling" to quit' || true
    run sleep 1
    run pkill -TERM -f "$OLD_DIR/apps/workspace|$OLD_DIR/code/dsh-workspace|deepseek-harness/apps/cli" || true
    run pkill -TERM -f "backend.cli web" || true
    run sleep 1
  elif [[ "$APPLY" == "1" ]]; then
    echo "ERROR: Siling / DSH / backend API processes are still running." >&2
    echo "Quit Siling (⌘Q) first, or re-run with --stop-running --apply." >&2
    exit 1
  else
    echo "[dry-run] Note: Siling / backend processes are currently running; quit Siling or pass --stop-running with --apply."
  fi
fi

# 4. Move physical repo directory (Library -> Siling)
if [[ -d "$OLD_DIR" ]]; then
  if [[ -e "$NEW_DIR" ]]; then
    echo "ERROR: Target path already exists: $NEW_DIR" >&2
    exit 1
  fi
  run mv "$OLD_DIR" "$NEW_DIR"
elif [[ -d "$NEW_DIR" ]]; then
  echo "Repo directory already at $NEW_DIR (skipping mv)."
else
  echo "ERROR: Neither $OLD_DIR nor $NEW_DIR exists." >&2
  exit 1
fi

INSPECT_DIR="$NEW_DIR"
[[ "$APPLY" == "0" && -d "$OLD_DIR" ]] && INSPECT_DIR="$OLD_DIR"
TARGET_HOME="$NEW_DIR/Data"

# 5. Consolidate personal data & runtime state into <NEW_DIR>/Data/ (APFS case-insensitive safe)
if has_exact_entry "$INSPECT_DIR" "data" && [[ ! -d "$INSPECT_DIR/Data/data" ]]; then
  # Migrate legacy db/dsh-library filenames if still present before wrapping into Data/data
  if [[ -f "$INSPECT_DIR/data/runtime/library.db" && ! -f "$INSPECT_DIR/data/runtime/siling.db" ]]; then
    run mv "$NEW_DIR/data/runtime/library.db" "$NEW_DIR/data/runtime/siling.db"
    for suffix in -wal -shm; do
      if [[ -f "$INSPECT_DIR/data/runtime/library.db${suffix}" ]]; then
        run mv "$NEW_DIR/data/runtime/library.db${suffix}" "$NEW_DIR/data/runtime/siling.db${suffix}"
      fi
    done
  fi
  if [[ -d "$INSPECT_DIR/data/runtime/dsh-library" && ! -d "$INSPECT_DIR/data/runtime/dsh-siling" ]]; then
    run mv "$NEW_DIR/data/runtime/dsh-library" "$NEW_DIR/data/runtime/dsh-siling"
  fi
  TMP_DATA="$NEW_DIR/_siling_data_migrating"
  run mv "$NEW_DIR/data" "$TMP_DATA"
  run mkdir -p "$TARGET_HOME"
  run mv "$TMP_DATA" "$TARGET_HOME/data"
else
  run mkdir -p "$TARGET_HOME"
fi

for item in "papers" "具身学习日志" "普通笔记"; do
  if has_exact_entry "$INSPECT_DIR" "$item"; then
    if [[ -e "$INSPECT_DIR/Data/$item" && -d "$INSPECT_DIR/Data/data" ]]; then
      echo "Note: $TARGET_HOME/$item already exists; skipping root $item."
    else
      run mv "$NEW_DIR/$item" "$TARGET_HOME/$item"
    fi
  fi
done

# 6. Optional root cleanup (--tidy-root): move loose root PDFs/HTML into Data/papers/inbox/
if [[ "$TIDY_ROOT" == "1" ]]; then
  INBOX_DIR="$TARGET_HOME/papers/inbox"
  run mkdir -p "$INBOX_DIR"
  shopt -s nullglob
  for loose in "$INSPECT_DIR"/*.pdf "$INSPECT_DIR"/*.html; do
    base="$(basename "$loose")"
    dest="$INBOX_DIR/$base"
    if [[ ! -e "$dest" ]]; then
      run mv "$NEW_DIR/$base" "$dest"
    else
      echo "Note: $dest already exists; leaving $base in place."
    fi
  done
  shopt -u nullglob
  if has_exact_entry "$INSPECT_DIR" "{{pkgetc}}"; then
    run rm -rf "$NEW_DIR/{{pkgetc}}"
  fi
fi

# 7. Update parent sibling symlink ../deepseek-harness if present
PARENT_DIR="$(dirname "$NEW_DIR")"
DSH_SYMLINK="$PARENT_DIR/deepseek-harness"
if [[ -L "$DSH_SYMLINK" ]]; then
  CUR_LINK="$(readlink "$DSH_SYMLINK")"
  NEW_LINK="$(basename "$NEW_DIR")/vendor/deepseek-harness"
  if [[ "$CUR_LINK" != "$NEW_LINK" ]]; then
    run ln -sfn "$NEW_LINK" "$DSH_SYMLINK"
  fi
fi

# 8. Repair Git linked worktrees & sync submodule metadata
if [[ -d "$INSPECT_DIR/.worktrees" || "$APPLY" == "0" ]]; then
  if [[ "$APPLY" == "1" ]]; then
    WORKTREE_PATHS=()
    for wt in "$NEW_DIR"/.worktrees/*; do
      [[ -d "$wt" ]] && WORKTREE_PATHS+=("$wt")
    done
    if [[ ${#WORKTREE_PATHS[@]} -gt 0 ]]; then
      run git -C "$NEW_DIR" worktree repair "${WORKTREE_PATHS[@]}"
    else
      run git -C "$NEW_DIR" worktree repair
    fi
    run git -C "$NEW_DIR" submodule sync --recursive
    run git -C "$NEW_DIR" worktree list
  else
    echo "[dry-run] git -C \"$NEW_DIR\" worktree repair \"$NEW_DIR\"/.worktrees/*"
    echo "[dry-run] git -C \"$NEW_DIR\" submodule sync --recursive"
  fi
fi

# 9. Update ~/.siling.json (workspaceCheckout=Siling, libraryRoot=Siling/Data) & ~/.siling-pets
OLD_CFG="$HOME/.library-quick-clip.json"
NEW_CFG="$HOME/.siling.json"
if [[ -f "$OLD_CFG" && ! -f "$NEW_CFG" ]]; then
  run cp "$OLD_CFG" "$NEW_CFG"
fi

if [[ "$APPLY" == "1" ]]; then
  if [[ -f "$NEW_CFG" ]]; then
    python3 - "$NEW_CFG" "$NEW_DIR" "$TARGET_HOME" <<'PY'
import json, sys
from pathlib import Path

cfg_path, new_dir, target_home = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
data = json.loads(cfg_path.read_text(encoding="utf-8"))
data["workspaceCheckout"] = new_dir
data["libraryRoot"] = target_home
cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(f"Updated {cfg_path}: workspaceCheckout={new_dir}, libraryRoot={target_home}")
PY
  fi
else
  echo "[dry-run] Update $NEW_CFG: workspaceCheckout=$NEW_DIR, libraryRoot=$TARGET_HOME"
fi

if [[ -d "$HOME/.library-pets" && ! -d "$HOME/.siling-pets" ]]; then
  run mv "$HOME/.library-pets" "$HOME/.siling-pets"
fi

# 10. Optional Git remote update (run after renaming repo on GitHub)
if [[ "$UPDATE_REMOTE" == "1" ]]; then
  if [[ -z "$NEW_REMOTE" ]]; then
    echo "ERROR: --update-remote requires --new-remote <url>." >&2
    exit 2
  fi
  run git -C "$NEW_DIR" remote set-url origin "$NEW_REMOTE"
elif [[ -n "$NEW_REMOTE" ]]; then
  echo "Note: After renaming the GitHub repo, run:"
  echo "  git -C \"$NEW_DIR\" remote set-url origin \"$NEW_REMOTE\""
fi

# 11. Optional PSSD offload folder & symlink migration (supports `destination` & legacy `target_root`)
if [[ "$MIGRATE_PSSD" == "1" ]]; then
  OFFLOAD_CFG="$TARGET_HOME/data/runtime/storage-offload.json"
  [[ -f "$OFFLOAD_CFG" ]] || OFFLOAD_CFG="$INSPECT_DIR/data/runtime/storage-offload.json"
  if [[ -f "$OFFLOAD_CFG" ]]; then
    if [[ "$APPLY" == "1" ]]; then
      python3 - "$TARGET_HOME/data/runtime/storage-offload.json" "$TARGET_HOME" <<'PY'
import json, os, shutil, sys
from pathlib import Path

cfg_path, siling_home = Path(sys.argv[1]), Path(sys.argv[2])
cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
key = "destination" if "destination" in cfg else "target_root"
old_target = Path(str(cfg.get(key, "")).strip())
if not str(old_target) or old_target.name != "Library":
    print(f"Skipping PSSD target rename ({key}={old_target})")
    sys.exit(0)
new_target = old_target.parent / "Siling"
if not old_target.parent.exists():
    print(f"PSSD mount not available at {old_target.parent}; skipping PSSD migration.")
    sys.exit(0)
if old_target.exists() and not new_target.exists():
    shutil.move(str(old_target), str(new_target))
    print(f"Moved PSSD offload dir: {old_target} -> {new_target}")
cfg[key] = str(new_target)
cfg_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
relinked = 0
old_prefix = str(old_target)
new_prefix = str(new_target)
for sub in ("data/output", "data/tmp"):
    base = siling_home / sub
    if not base.exists():
        continue
    for p in base.rglob("*"):
        if p.is_symlink():
            dest = os.readlink(p)
            if dest == old_prefix or dest.startswith(old_prefix + "/"):
                updated = new_prefix + dest[len(old_prefix):]
                p.unlink()
                p.symlink_to(updated)
                relinked += 1
print(f"Updated {cfg_path} ({key}={new_target}) and relinked {relinked} PSSD symlinks.")
PY
    else
      echo "[dry-run] Rename PSSD offload target .../Library -> .../Siling (key=destination), update $TARGET_HOME/data/runtime/storage-offload.json, and relink symlinks under Data/data/output & Data/data/tmp"
    fi
  fi
fi

# 12. Rebuild & reinstall /Applications/Siling.app against NEW_DIR
BUILD_APP="$NEW_DIR/apps/desktop-macos/build_app.sh"
run bash "$BUILD_APP"

# 13. Remove stale LaunchAgent plist if present
OLD_PLIST="$HOME/Library/LaunchAgents/com.library.quickclip.plist"
if [[ -f "$OLD_PLIST" ]]; then
  run launchctl bootout "gui/$(id -u)" "$OLD_PLIST" || true
  run rm -f "$OLD_PLIST"
fi

echo
echo "=== Done ==="
echo "Post-migration reminders:"
echo "  1. Launch Siling from /Applications/Siling.app (or Spotlight)."
echo "  2. Personal corpus & runtime data now live under: $TARGET_HOME (gitignored as /Data/)."
echo "  3. If you enabled Launch at Login before moving, toggle it off/on once in Siling 设置 so LaunchAgent stays synced."
echo "  4. Update any external Codex automations, Obsidian vault bookmarks, or IDE workspaces that still point to $OLD_DIR."
