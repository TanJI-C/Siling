#!/usr/bin/env bash
set -euo pipefail

# Out-of-session physical migration script:
#   /Users/tanji/Documents/Document/Work/Research/Library -> /Users/tanji/Documents/Document/Work/Research/Siling
#
# Default mode is DRY-RUN (prints every planned action without mutating anything).
# Run from OUTSIDE the repository directory (e.g., `cd ~`) with `--apply`:
#   bash /Users/tanji/Documents/Document/Work/Research/Library/code/scripts/migrate_to_siling.sh --apply

OLD_DIR="/Users/tanji/Documents/Document/Work/Research/Library"
NEW_DIR="/Users/tanji/Documents/Document/Work/Research/Siling"
NEW_REMOTE="https://github.com/TanJI-C/Siling.git"

APPLY=0
UPDATE_REMOTE=0
MIGRATE_PSSD=0
STOP_RUNNING=0

usage() {
  cat <<'EOF'
Usage: migrate_to_siling.sh [options]

Options:
  --apply          Actually perform the migration (default: dry-run preview)
  --stop-running   Gracefully stop running Siling.app / DSH / Siling API processes before moving
  --update-remote  Also run `git remote set-url origin https://github.com/TanJI-C/Siling.git`
  --migrate-pssd   Also rename `/Volumes/PSSD/.../Library` -> `.../Siling` and update offload symlinks (if mounted)
  --old-dir PATH   Override source repo path (default: /Users/tanji/Documents/Document/Work/Research/Library)
  --new-dir PATH   Override target repo path (default: /Users/tanji/Documents/Document/Work/Research/Siling)
  -h, --help       Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --stop-running) STOP_RUNNING=1 ;;
    --update-remote) UPDATE_REMOTE=1 ;;
    --migrate-pssd) MIGRATE_PSSD=1 ;;
    --old-dir) OLD_DIR="$2"; shift ;;
    --new-dir) NEW_DIR="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

run() {
  if [[ "$APPLY" == "1" ]]; then
    echo "+ $*"
    "$@"
  else
    echo "[dry-run] $*"
  fi
}

echo "=== Siling Physical Directory & Runtime Migration ==="
echo "Mode:    $( [[ "$APPLY" == "1" ]] && echo "APPLY" || echo "DRY-RUN (pass --apply to execute)" )"
echo "Old dir: $OLD_DIR"
echo "New dir: $NEW_DIR"
echo

# 1. Safety guard: refuse to mv directory we are currently standing inside
CUR_PWD="$(pwd -P)"
if [[ "$APPLY" == "1" && ( "$CUR_PWD" == "$OLD_DIR" || "$CUR_PWD" == "$OLD_DIR/"* ) ]]; then
  echo "ERROR: Your current shell directory is inside $OLD_DIR." >&2
  echo "Please run 'cd ~' first and then re-run this script with --apply." >&2
  exit 1
fi

# 2. Check for active meeting recording before touching processes
BRIDGE_FILE="$OLD_DIR/data/runtime/meetings/recorder-bridge.json"
[[ -f "$BRIDGE_FILE" ]] || BRIDGE_FILE="$NEW_DIR/data/runtime/meetings/recorder-bridge.json"
if [[ -f "$BRIDGE_FILE" ]]; then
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
if pgrep -f "/Applications/Siling.app/Contents/MacOS/Siling|$OLD_DIR/code/dsh-workspace|$OLD_DIR/code/backend" >/dev/null 2>&1; then
  if [[ "$STOP_RUNNING" == "1" ]]; then
    run osascript -e 'tell application "Siling" to quit' || true
    run sleep 1
    run pkill -TERM -f "$OLD_DIR/code/dsh-workspace" || true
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

# 4. Migrate runtime DB & DSH state inside the repo if not already migrated
ACTIVE_REPO="$OLD_DIR"
if [[ ! -d "$OLD_DIR" && -d "$NEW_DIR" ]]; then
  ACTIVE_REPO="$NEW_DIR"
fi

if [[ -f "$ACTIVE_REPO/data/runtime/library.db" && ! -f "$ACTIVE_REPO/data/runtime/siling.db" ]]; then
  run mv "$ACTIVE_REPO/data/runtime/library.db" "$ACTIVE_REPO/data/runtime/siling.db"
  for suffix in -wal -shm; do
    if [[ -f "$ACTIVE_REPO/data/runtime/library.db${suffix}" ]]; then
      run mv "$ACTIVE_REPO/data/runtime/library.db${suffix}" "$ACTIVE_REPO/data/runtime/siling.db${suffix}"
    fi
  done
fi

if [[ -d "$ACTIVE_REPO/data/runtime/dsh-library" && ! -d "$ACTIVE_REPO/data/runtime/dsh-siling" ]]; then
  run mv "$ACTIVE_REPO/data/runtime/dsh-library" "$ACTIVE_REPO/data/runtime/dsh-siling"
fi

# 5. Move physical repo directory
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

# 6. Repair Git linked worktrees after directory rename
if [[ -d "$NEW_DIR/.worktrees" || "$APPLY" == "0" ]]; then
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
    run git -C "$NEW_DIR" worktree list
  else
    echo "[dry-run] git -C \"$NEW_DIR\" worktree repair \"$NEW_DIR\"/.worktrees/*"
  fi
fi

# 7. Migrate ~/.siling.json & ~/.siling-pets and rewrite repo paths inside ~/.siling.json
OLD_CFG="$HOME/.library-quick-clip.json"
NEW_CFG="$HOME/.siling.json"
if [[ -f "$OLD_CFG" && ! -f "$NEW_CFG" ]]; then
  run cp "$OLD_CFG" "$NEW_CFG"
fi

if [[ "$APPLY" == "1" ]]; then
  if [[ -f "$NEW_CFG" ]]; then
    python3 - "$NEW_CFG" "$OLD_DIR" "$NEW_DIR" <<'PY'
import json, sys
from pathlib import Path

cfg_path, old_dir, new_dir = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
data = json.loads(cfg_path.read_text(encoding="utf-8"))
changed = False
for key in ("workspaceCheckout", "libraryRoot"):
    val = data.get(key)
    if isinstance(val, str) and (val == old_dir or val.startswith(old_dir + "/")):
        data[key] = new_dir + val[len(old_dir):]
        changed = True
if changed:
    cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Updated repo paths in {cfg_path}")
PY
  fi
else
  echo "[dry-run] Update workspaceCheckout/libraryRoot in $NEW_CFG: $OLD_DIR -> $NEW_DIR"
fi

if [[ -d "$HOME/.library-pets" && ! -d "$HOME/.siling-pets" ]]; then
  run mv "$HOME/.library-pets" "$HOME/.siling-pets"
fi

# 8. Optional Git remote update (run after renaming repo on GitHub)
if [[ "$UPDATE_REMOTE" == "1" ]]; then
  run git -C "$NEW_DIR" remote set-url origin "$NEW_REMOTE"
else
  echo "Note: After renaming the GitHub repo to Siling, run:"
  echo "  git -C \"$NEW_DIR\" remote set-url origin \"$NEW_REMOTE\""
fi

# 9. Optional PSSD offload folder & symlink migration
if [[ "$MIGRATE_PSSD" == "1" ]]; then
  OFFLOAD_CFG="$NEW_DIR/data/runtime/storage-offload.json"
  if [[ -f "$OFFLOAD_CFG" ]]; then
    if [[ "$APPLY" == "1" ]]; then
      python3 - "$OFFLOAD_CFG" "$NEW_DIR" <<'PY'
import json, os, shutil, sys
from pathlib import Path

cfg_path, new_repo = Path(sys.argv[1]), Path(sys.argv[2])
cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
old_target = Path(cfg.get("target_root", ""))
if not old_target or old_target.name != "Library":
    print(f"Skipping PSSD target rename (target_root={old_target})")
    sys.exit(0)
new_target = old_target.parent / "Siling"
if not old_target.parent.exists():
    print(f"PSSD mount not available at {old_target.parent}; skipping PSSD migration.")
    sys.exit(0)
if old_target.exists() and not new_target.exists():
    shutil.move(str(old_target), str(new_target))
    print(f"Moved PSSD offload dir: {old_target} -> {new_target}")
cfg["target_root"] = str(new_target)
cfg_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
relinked = 0
old_prefix = str(old_target)
new_prefix = str(new_target)
for sub in ("data/output", "data/tmp"):
    base = new_repo / sub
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
print(f"Updated {cfg_path} and relinked {relinked} PSSD symlinks.")
PY
    else
      echo "[dry-run] Rename PSSD offload target .../Library -> .../Siling, update $OFFLOAD_CFG, and relink symlinks under data/output & data/tmp"
    fi
  fi
fi

# 10. Rebuild & reinstall /Applications/Siling.app against NEW_DIR
run bash "$NEW_DIR/code/mac-clipper/build_app.sh"

# 11. Remove stale LaunchAgent plist if present
OLD_PLIST="$HOME/Library/LaunchAgents/com.library.quickclip.plist"
if [[ -f "$OLD_PLIST" ]]; then
  run launchctl bootout "gui/$(id -u)" "$OLD_PLIST" || true
  run rm -f "$OLD_PLIST"
fi

echo
echo "=== Done ==="
echo "Post-migration reminders:"
echo "  1. Launch Siling from /Applications/Siling.app (or Spotlight)."
echo "  2. Mail Keychain service is now 'siling-mail-workspace' (legacy 'library-mail-workspace' entries automatically fall back and migrate on read)."
echo "  3. If you enabled Launch at Login before moving, toggle it off/on once in Siling 设置 so LaunchAgent stays synced."
echo "  4. Update any external Codex automations or IDE bookmarks that still point to $OLD_DIR."
