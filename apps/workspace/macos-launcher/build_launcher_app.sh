#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WORKSPACE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CHECKOUT_ROOT="$(cd "$WORKSPACE_DIR/../.." && pwd)"

APP_NAME="Library Workspace"
EXEC_NAME="LibraryWorkspaceLauncher"
BUNDLE_ID="com.library.workspace.launcher"
DISPLAY_NAME="Library 工作台"

BUILD_ROOT="$SCRIPT_DIR/build"
OBJ_DIR="$BUILD_ROOT/obj"
BUNDLE_DIR="$BUILD_ROOT/${APP_NAME}.app"
CONTENTS_DIR="$BUNDLE_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

INSTALL_APP_FLAG=1
INSTALL_DIR="${LIBRARY_LAUNCHER_INSTALL_DIR:-/Applications}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-install)
      INSTALL_APP_FLAG=0
      shift
      ;;
    --install-dir)
      INSTALL_DIR="$2"
      shift 2
      ;;
    -h|--help)
      cat <<EOF
Usage: $(basename "$0") [--install-dir <dir>] [--no-install]

Builds "${APP_NAME}.app" and installs it into /Applications (or ~/Applications if /Applications is not writable).
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

LIBRARY_ROOT="$CHECKOUT_ROOT"
if command -v git >/dev/null 2>&1; then
  GIT_COMMON="$(git -C "$CHECKOUT_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  if [[ -n "$GIT_COMMON" ]]; then
    CANDIDATE_ROOT="$(dirname "$GIT_COMMON")"
    if [[ -d "$CANDIDATE_ROOT/code/backend" ]]; then
      LIBRARY_ROOT="$CANDIDATE_ROOT"
    fi
  fi
fi

WORKSPACE_PORT="3081"
if [[ "$CHECKOUT_ROOT" != "$LIBRARY_ROOT" ]]; then
  WORKSPACE_PORT="3082"
fi

# Pick a Python runtime that can actually import the backend (avoid Apple Python 3.9).
resolve_python() {
  local candidates=()
  if [[ -n "${LIBRARY_PYTHON:-}" ]]; then
    candidates+=("$LIBRARY_PYTHON")
  fi
  candidates+=(
    "$HOME/miniconda3/bin/python3"
    "$HOME/anaconda3/bin/python3"
    "$HOME/miniforge3/bin/python3"
    "$HOME/mambaforge/bin/python3"
    "/opt/homebrew/bin/python3"
    "/usr/local/bin/python3"
  )
  local which_py
  which_py="$(command -v python3 2>/dev/null || true)"
  if [[ -n "$which_py" ]]; then
    candidates+=("$which_py")
  fi

  local py
  for py in "${candidates[@]}"; do
    [[ -x "$py" ]] || continue
    if PYTHONPATH="$LIBRARY_ROOT/code" "$py" -c 'import backend.web, backend.documents.service' >/dev/null 2>&1; then
      printf '%s\n' "$py"
      return 0
    fi
  done
  for py in "${candidates[@]}"; do
    if [[ -x "$py" ]]; then
      printf '%s\n' "$py"
      return 0
    fi
  done
  printf '%s\n' "/usr/bin/python3"
}

PYTHON_BIN="$(resolve_python)"
echo "==> Target workspace: $CHECKOUT_ROOT (port $WORKSPACE_PORT)"
echo "==> Resolved Python:  $PYTHON_BIN"

rm -rf "$OBJ_DIR" "$BUNDLE_DIR"
mkdir -p "$OBJ_DIR" "$MACOS_DIR" "$RESOURCES_DIR"

SDK_PATH="$(xcrun --show-sdk-path)"
TARGET="arm64-apple-macosx14.2"
if [[ "$(uname -m)" == "x86_64" ]]; then
  TARGET="x86_64-apple-macosx14.2"
fi

VFS_FLAGS=()
CLT_SWIFT_INC="/Library/Developer/CommandLineTools/usr/include/swift"
if [[ -f "$CLT_SWIFT_INC/module.modulemap" && -f "$CLT_SWIFT_INC/bridging.modulemap" ]]; then
  EMPTY_MM="$OBJ_DIR/empty.modulemap"
  VFS_YAML="$OBJ_DIR/clt-vfs.yaml"
  : > "$EMPTY_MM"
  cat > "$VFS_YAML" <<EOF
{
  "version": 0,
  "case-sensitive": false,
  "fallthrough": true,
  "roots": [
    {
      "name": "$CLT_SWIFT_INC",
      "type": "directory",
      "contents": [
        { "name": "module.modulemap", "type": "file", "external-contents": "$EMPTY_MM" },
        { "name": "bridging.modulemap", "type": "file", "external-contents": "$CLT_SWIFT_INC/bridging.modulemap" },
        { "name": "bridging", "type": "file", "external-contents": "$CLT_SWIFT_INC/bridging" }
      ]
    }
  ]
}
EOF
  VFS_FLAGS=(-vfsoverlay "$VFS_YAML" -Xcc -ivfsoverlay -Xcc "$VFS_YAML")
fi

echo "==> Generating AppIcon.icns..."
ICON_GEN_BIN="$OBJ_DIR/generate_icon"
ICONSET_DIR="$OBJ_DIR/AppIcon.iconset"
swiftc \
  -O \
  -target "$TARGET" \
  -sdk "$SDK_PATH" \
  "${VFS_FLAGS[@]}" \
  "$SCRIPT_DIR/Sources/generate_icon.swift" \
  -framework AppKit \
  -framework CoreGraphics \
  -o "$ICON_GEN_BIN"
"$ICON_GEN_BIN" "$ICONSET_DIR"
iconutil -c icns "$ICONSET_DIR" -o "$RESOURCES_DIR/AppIcon.icns"

echo "==> Compiling ${EXEC_NAME}..."
swiftc \
  -O \
  -target "$TARGET" \
  -sdk "$SDK_PATH" \
  "${VFS_FLAGS[@]}" \
  "$SCRIPT_DIR/Sources/main.swift" \
  -framework AppKit \
  -o "$MACOS_DIR/$EXEC_NAME"
chmod +x "$MACOS_DIR/$EXEC_NAME"

echo "==> Writing Info.plist..."
cat > "$CONTENTS_DIR/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>${DISPLAY_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${EXEC_NAME}</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.2</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
  <key>NSDocumentsFolderUsageDescription</key>
  <string>Library Workspace 需要访问项目目录以启动本地论文库 API、DSH 工作台与桌面悬浮助手。</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

if command -v plutil >/dev/null 2>&1; then
  plutil -replace LibraryWorkspaceRoot -string "$CHECKOUT_ROOT" "$CONTENTS_DIR/Info.plist"
  plutil -replace LibraryPythonExecutable -string "$PYTHON_BIN" "$CONTENTS_DIR/Info.plist"
  plutil -replace LibraryWorkspacePort -integer "$WORKSPACE_PORT" "$CONTENTS_DIR/Info.plist"
  plutil -replace LibraryApiPort -integer 8787 "$CONTENTS_DIR/Info.plist"
fi

SIGN_IDENTITY="${LIBRARY_CODESIGN_IDENTITY:-}"
if [[ -z "$SIGN_IDENTITY" ]] && command -v security >/dev/null 2>&1; then
  for candidate in "LibraryWorkspace Local" "LibraryQuickClip Local" "LibraryQuickClip"; do
    if security find-identity -v -p codesigning 2>/dev/null | grep -Fq "\"$candidate\""; then
      SIGN_IDENTITY="$candidate"
      break
    fi
  done
fi
if [[ -z "$SIGN_IDENTITY" ]]; then
  SIGN_IDENTITY="-"
fi

if command -v codesign >/dev/null 2>&1; then
  echo "==> Signing ${APP_NAME}.app (identity: ${SIGN_IDENTITY})..."
  codesign --force --deep --sign "$SIGN_IDENTITY" "$BUNDLE_DIR"
  codesign --verify --deep --strict "$BUNDLE_DIR"
fi

LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

if [[ "$INSTALL_APP_FLAG" == "1" ]]; then
  if [[ ! -w "$INSTALL_DIR" ]]; then
    echo "Warning: $INSTALL_DIR is not writable; falling back to $HOME/Applications." >&2
    INSTALL_DIR="$HOME/Applications"
    mkdir -p "$INSTALL_DIR"
  fi
  INSTALL_APP="$INSTALL_DIR/${APP_NAME}.app"
  rm -rf "$INSTALL_APP"
  ditto "$BUNDLE_DIR" "$INSTALL_APP"
  if command -v codesign >/dev/null 2>&1; then
    codesign --verify --deep --strict "$INSTALL_APP"
  fi
  if [[ -x "$LSREGISTER" ]]; then
    "$LSREGISTER" -u "$BUNDLE_DIR" >/dev/null 2>&1 || true
    "$LSREGISTER" -f "$INSTALL_APP" >/dev/null 2>&1 || true
  fi
  echo "==> Built:     ${BUNDLE_DIR}"
  echo "==> Installed: ${INSTALL_APP}"
else
  echo "==> Built:     ${BUNDLE_DIR}"
fi
