#!/bin/sh

set -eu

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd)
PROJECT_ROOT=$(CDPATH= cd "$SCRIPT_DIR/../.." && pwd)

usage() {
    printf '%s\n' "用法: sh code/scripts/start_web.sh [host] [port]"
    printf '%s\n' "默认: 127.0.0.1 8787"
}

case "${1:-}" in
    -h|--help)
        usage
        exit 0
        ;;
esac

HOST=${1:-${LIBRARY_WEB_HOST:-127.0.0.1}}
PORT=${2:-${LIBRARY_WEB_PORT:-8787}}
PYTHON_BIN=${PYTHON_BIN:-python3}

case "$PORT" in
    ''|*[!0-9]*)
        printf '端口必须是数字: %s\n' "$PORT" >&2
        exit 2
        ;;
esac

if command -v curl >/dev/null 2>&1 \
    && curl -fsS --max-time 2 "http://$HOST:$PORT/api/health" >/dev/null 2>&1; then
    printf '服务已经运行: http://%s:%s\n' "$HOST" "$PORT"
    exit 0
fi

if [ -n "${PYTHONPATH:-}" ]; then
    export PYTHONPATH="$PROJECT_ROOT/code:$PYTHONPATH"
else
    export PYTHONPATH="$PROJECT_ROOT/code"
fi

cd "$PROJECT_ROOT"
printf '启动服务: http://%s:%s\n' "$HOST" "$PORT"
exec "$PYTHON_BIN" -u -m backend.cli web --host "$HOST" --port "$PORT"
