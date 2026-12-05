#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
APP="$DIR/build/LibraryQuickClip.app"
if [[ ! -d "$APP" ]]; then
  "$DIR/build_app.sh"
fi
open "$APP"
