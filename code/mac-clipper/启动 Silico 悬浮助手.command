#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
APP="/Applications/Silico.app"
if [[ ! -d "$APP" ]]; then
  APP="$HOME/Applications/Silico.app"
fi
if [[ ! -d "$APP" ]]; then
  "$DIR/build_app.sh"
  APP="/Applications/Silico.app"
  [[ -d "$APP" ]] || APP="$HOME/Applications/Silico.app"
fi
open "$APP"
