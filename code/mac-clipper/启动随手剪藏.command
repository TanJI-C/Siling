#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
APP="$HOME/Applications/LibraryQuickClip.app"
if [[ ! -d "$APP" ]]; then
  "$DIR/build_app.sh"
fi
open -n "$APP"
