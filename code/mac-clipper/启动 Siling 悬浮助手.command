#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
APP="/Applications/Siling.app"
if [[ ! -d "$APP" ]]; then
  APP="$HOME/Applications/Siling.app"
fi
if [[ ! -d "$APP" ]]; then
  "$DIR/build_app.sh"
  APP="/Applications/Siling.app"
  [[ -d "$APP" ]] || APP="$HOME/Applications/Siling.app"
fi
open "$APP"
