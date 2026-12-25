#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_NAME="Siling"
BUNDLE_ID="com.siling.app"
BUILD_ROOT="$SCRIPT_DIR/build"
OBJ_DIR="$BUILD_ROOT/obj"
BUNDLE_DIR="$BUILD_ROOT/${APP_NAME}.app"
CONTENTS_DIR="$BUNDLE_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"

INSTALL_CANONICAL=1
for arg in "$@"; do
  case "$arg" in
    --no-install) INSTALL_CANONICAL=0 ;;
  esac
done
if [[ "${SILING_CLIPPER_NO_INSTALL:-0}" == "1" ]]; then
  INSTALL_CANONICAL=0
fi

CHECKOUT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MAIN_REPO_ROOT="$CHECKOUT_ROOT"
if command -v git >/dev/null 2>&1; then
  GIT_COMMON="$(git -C "$CHECKOUT_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  if [[ -n "$GIT_COMMON" ]]; then
    CANDIDATE_ROOT="$(dirname "$GIT_COMMON")"
    if [[ -d "$CANDIDATE_ROOT/services/library-api/backend" || -d "$CANDIDATE_ROOT/code/backend" ]]; then
      MAIN_REPO_ROOT="$CANDIDATE_ROOT"
    fi
  fi
fi

SILING_ROOT="${SILING_HOME:-}"
if [[ -z "$SILING_ROOT" ]]; then
  if [[ -d "$MAIN_REPO_ROOT/Data/data" || -d "$MAIN_REPO_ROOT/Data/papers" ]]; then
    SILING_ROOT="$MAIN_REPO_ROOT/Data"
  elif [[ -d "$MAIN_REPO_ROOT/papers" || -f "$MAIN_REPO_ROOT/data/runtime/siling.db" ]]; then
    SILING_ROOT="$MAIN_REPO_ROOT"
  else
    SILING_ROOT="$MAIN_REPO_ROOT/Data"
  fi
fi

INSTALL_DIR="${SILING_CLIPPER_INSTALL_DIR:-/Applications}"
if [[ "$INSTALL_CANONICAL" == "1" && ! -w "$INSTALL_DIR" ]]; then
  INSTALL_DIR="$HOME/Applications"
fi
INSTALL_APP="$INSTALL_DIR/${APP_NAME}.app"

resolve_python() {
  local candidates=()
  if [[ -n "${SILING_PYTHON:-}" ]]; then
    candidates+=("$SILING_PYTHON")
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
    if PYTHONPATH="$SILING_ROOT/code" "$py" -c 'import backend.web, backend.documents.service' >/dev/null 2>&1; then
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

read_cdhash() {
  local target="$1"
  if [[ ! -d "$target" ]] || ! command -v codesign >/dev/null 2>&1; then
    return 0
  fi
  codesign -dvvv "$target" 2>&1 | awk -F= '/^CDHash=/{print $2; exit}' || true
}

compute_source_fingerprint() {
  local root="$1"
  local rel_list
  rel_list="$(
    cd "$root"
    {
      if [[ -f "build_app.sh" ]]; then
        printf '%s\n' "build_app.sh"
      fi
      if [[ -d "Sources" ]]; then
        find Sources -type f -name '*.swift' | sed 's|^\./||'
      fi
      if [[ -d "Resources" ]]; then
        find Resources -type f \( -name '*.json' -o -name '*.webp' -o -name '*.png' \) | sed 's|^\./||'
      fi
    } | LC_ALL=C sort
  )"
  if [[ -z "$rel_list" ]]; then
    return 0
  fi
  (
    cd "$root"
    printf '%s\n' "$rel_list" | while IFS= read -r rel; do
      [[ -n "$rel" ]] || continue
      local h
      h="$(shasum -a 256 "$rel" | awk '{print $1}')"
      printf '%s\t%s\n' "$rel" "$h"
    done | shasum -a 256 | awk '{print $1}'
  )
}

echo "==> Preparing Swift compiler flags..."
rm -rf "$OBJ_DIR" "$BUNDLE_DIR"
mkdir -p "$OBJ_DIR" "$MACOS_DIR"

SDK_PATH="$(xcrun --show-sdk-path)"
TARGET="arm64-apple-macosx14.2"
if [[ "$(uname -m)" == "x86_64" ]]; then
  TARGET="x86_64-apple-macosx14.2"
fi

VFS_FLAGS=()
CLT_SWIFT_INC="/Library/Developer/CommandLineTools/usr/include/swift"
if [[ -f "$CLT_SWIFT_INC/module.modulemap" && -f "$CLT_SWIFT_INC/bridging.modulemap" ]]; then
  # Work around Apple CommandLineTools in-place upgrade leaving duplicate SwiftBridging module.modulemap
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

CORE_SOURCES=(
  "$SCRIPT_DIR/Sources/SilingCore/Config.swift"
  "$SCRIPT_DIR/Sources/SilingCore/HotKeyBindings.swift"
  "$SCRIPT_DIR/Sources/SilingCore/LoginItemManager.swift"
  "$SCRIPT_DIR/Sources/SilingCore/LocalStackManager.swift"
  "$SCRIPT_DIR/Sources/SilingCore/DoubleTapDetector.swift"
  "$SCRIPT_DIR/Sources/SilingCore/DockDragGestureTracker.swift"
  "$SCRIPT_DIR/Sources/SilingCore/DockDropParser.swift"
  "$SCRIPT_DIR/Sources/SilingCore/SourceDetector.swift"
  "$SCRIPT_DIR/Sources/SilingCore/ClipboardSnapshot.swift"
  "$SCRIPT_DIR/Sources/SilingCore/FuzzyMatcher.swift"
  "$SCRIPT_DIR/Sources/SilingCore/QuickCalculatorEngine.swift"
  "$SCRIPT_DIR/Sources/SilingCore/ClipboardHistoryStore.swift"
  "$SCRIPT_DIR/Sources/SilingCore/AppSearchIndex.swift"
  "$SCRIPT_DIR/Sources/SilingCore/FileSearchEngine.swift"
  "$SCRIPT_DIR/Sources/SilingCore/DshClient.swift"
  "$SCRIPT_DIR/Sources/SilingCore/ClipBucketPicker.swift"
  "$SCRIPT_DIR/Sources/SilingCore/MeetingRecorder.swift"
  "$SCRIPT_DIR/Sources/SilingCore/RecorderBridgeServer.swift"
  "$SCRIPT_DIR/Sources/SilingCore/PetSpriteEngine.swift"
  "$SCRIPT_DIR/Sources/SilingCore/ScreenCaptureMath.swift"
  "$SCRIPT_DIR/Sources/SilingCore/ScreenshotAnnotationEngine.swift"
)

APP_SOURCES=(
  "$SCRIPT_DIR/Sources/SilingApp/HotKeyManager.swift"
  "$SCRIPT_DIR/Sources/SilingApp/ToastHUD.swift"
  "$SCRIPT_DIR/Sources/SilingApp/WorkspaceWindowController.swift"
  "$SCRIPT_DIR/Sources/SilingApp/AppSettingsWindowController.swift"
  "$SCRIPT_DIR/Sources/SilingApp/FloatingPanel.swift"
  "$SCRIPT_DIR/Sources/SilingApp/QuickChatPanel.swift"
  "$SCRIPT_DIR/Sources/SilingApp/QuickNotePanel.swift"
  "$SCRIPT_DIR/Sources/SilingApp/QuickLauncherPanel.swift"
  "$SCRIPT_DIR/Sources/SilingApp/PinnedImageController.swift"
  "$SCRIPT_DIR/Sources/SilingApp/ScreenshotCaptureController.swift"
  "$SCRIPT_DIR/Sources/SilingApp/PetSpriteView.swift"
  "$SCRIPT_DIR/Sources/SilingApp/RestBreakPopupController.swift"
  "$SCRIPT_DIR/Sources/SilingApp/FloatingDockViews.swift"
  "$SCRIPT_DIR/Sources/SilingApp/FloatingDock.swift"
  "$SCRIPT_DIR/Sources/SilingApp/FloatingDock+PetAndRest.swift"
  "$SCRIPT_DIR/Sources/SilingApp/FloatingDock+Interactions.swift"
  "$SCRIPT_DIR/Sources/SilingApp/AppDelegate.swift"
  "$SCRIPT_DIR/Sources/SilingApp/AppDelegate+RecorderBridge.swift"
  "$SCRIPT_DIR/Sources/SilingApp/AppDelegate+Flows.swift"
  "$SCRIPT_DIR/Sources/SilingApp/AppDelegate+StatusMenu.swift"
  "$SCRIPT_DIR/Sources/SilingApp/main.swift"
)

echo "==> Compiling SilingCore module..."
swiftc \
  -O \
  -target "$TARGET" \
  -sdk "$SDK_PATH" \
  "${VFS_FLAGS[@]}" \
  -parse-as-library \
  -module-name SilingCore \
  -emit-module \
  -emit-module-path "$OBJ_DIR/SilingCore.swiftmodule" \
  -emit-object \
  -o "$OBJ_DIR/SilingCore.o" \
  -whole-module-optimization \
  "${CORE_SOURCES[@]}"

echo "==> Compiling ${APP_NAME} app binary..."
swiftc \
  -O \
  -target "$TARGET" \
  -sdk "$SDK_PATH" \
  "${VFS_FLAGS[@]}" \
  -I "$OBJ_DIR" \
  "$OBJ_DIR/SilingCore.o" \
  "${APP_SOURCES[@]}" \
  -framework AppKit \
  -framework WebKit \
  -framework Carbon \
  -framework ApplicationServices \
  -framework AVFoundation \
  -framework CoreAudio \
  -framework AudioToolbox \
  -framework ImageIO \
  -framework CoreImage \
  -framework ScreenCaptureKit \
  -framework Vision \
  -o "$MACOS_DIR/${APP_NAME}"

chmod +x "$MACOS_DIR/${APP_NAME}"

if [[ -d "$SCRIPT_DIR/Resources" ]]; then
  echo "==> Bundling Resources (pets & assets)..."
  rm -rf "$CONTENTS_DIR/Resources"
  mkdir -p "$CONTENTS_DIR/Resources"
  ditto "$SCRIPT_DIR/Resources" "$CONTENTS_DIR/Resources"
else
  mkdir -p "$CONTENTS_DIR/Resources"
fi

ICON_GEN_SRC="$SCRIPT_DIR/Sources/IconGenerator/generate_icon.swift"
if [[ -f "$ICON_GEN_SRC" ]] && command -v iconutil >/dev/null 2>&1; then
  echo "==> Generating AppIcon.icns for native Mac window..."
  ICON_GEN_BIN="$OBJ_DIR/generate_icon"
  ICONSET_DIR="$OBJ_DIR/AppIcon.iconset"
  if swiftc -O -target "$TARGET" -sdk "$SDK_PATH" "${VFS_FLAGS[@]}" "$ICON_GEN_SRC" -framework AppKit -framework CoreGraphics -o "$ICON_GEN_BIN" && \
     "$ICON_GEN_BIN" "$ICONSET_DIR" && \
     iconutil -c icns "$ICONSET_DIR" -o "$CONTENTS_DIR/Resources/AppIcon.icns"; then
    true
  else
    echo "Warning: failed to generate AppIcon.icns; continuing without custom Dock icon." >&2
  fi
fi

echo "==> Writing Info.plist..."
cat > "$CONTENTS_DIR/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>Siling</string>
  <key>CFBundleExecutable</key>
  <string>Siling</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.siling.app</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Siling</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.productivity</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.2</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
  <key>NSDocumentsFolderUsageDescription</key>
  <string>Siling 需要访问本地研究目录以启动本地论文库 API、工作台后端与管理笔记资料。</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>Siling 需要读取浏览器当前标签页 URL，以便在收集的讨论片段中保留来源链接。</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>Siling 需要访问麦克风，用于录制您在会议讨论中的发言音轨。</string>
  <key>NSAudioCaptureUsageDescription</key>
  <string>Siling 需要系统音频录制权限，用于免虚拟声卡抓取线上会议对方的语音音轨。</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

SOURCE_FINGERPRINT="$(compute_source_fingerprint "$SCRIPT_DIR")"
BUILD_VERSION="$(date +%Y%m%d%H%M)"
if command -v plutil >/dev/null 2>&1; then
  plutil -replace CFBundleVersion -string "$BUILD_VERSION" "$CONTENTS_DIR/Info.plist"
  plutil -replace SilingDefaultCheckout -string "$CHECKOUT_ROOT" "$CONTENTS_DIR/Info.plist"
  plutil -replace SilingDefaultRoot -string "$SILING_ROOT" "$CONTENTS_DIR/Info.plist"
  plutil -replace SilingPythonExecutable -string "$PYTHON_BIN" "$CONTENTS_DIR/Info.plist"
  if [[ -n "$SOURCE_FINGERPRINT" ]]; then
    plutil -replace SilingSourceFingerprint -string "$SOURCE_FINGERPRINT" "$CONTENTS_DIR/Info.plist"
  fi
fi

SIGN_IDENTITY="${SILING_CODESIGN_IDENTITY:-}"
if [[ -z "$SIGN_IDENTITY" ]] && command -v security >/dev/null 2>&1; then
  for candidate in "Siling Local" "Siling"; do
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

NEW_CDHASH="$(read_cdhash "$BUNDLE_DIR")"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

if [[ "$INSTALL_CANONICAL" == "1" ]]; then
  OLD_CDHASH="$(read_cdhash "$INSTALL_APP")"
  mkdir -p "$INSTALL_DIR"
  rm -rf "$INSTALL_APP"
  ditto "$BUNDLE_DIR" "$INSTALL_APP"
  touch "$INSTALL_APP" "$INSTALL_APP/Contents" "$INSTALL_APP/Contents/Info.plist"
  if [[ -f "$INSTALL_APP/Contents/Resources/AppIcon.icns" ]]; then
    touch "$INSTALL_APP/Contents/Resources/AppIcon.icns"
  fi
  if command -v codesign >/dev/null 2>&1; then
    codesign --verify --deep --strict "$INSTALL_APP"
  fi

  if [[ -x "$LSREGISTER" ]]; then
    "$LSREGISTER" -u "$BUNDLE_DIR" >/dev/null 2>&1 || true
    if command -v git >/dev/null 2>&1; then
      while IFS= read -r wt_line; do
        case "$wt_line" in
          "worktree "*)
            wt_path="${wt_line#worktree }"
            for wt_rel in "apps/desktop-macos/build/${APP_NAME}.app" "code/mac-clipper/build/${APP_NAME}.app"; do
              wt_app="$wt_path/$wt_rel"
              if [[ "$wt_app" != "$INSTALL_APP" ]]; then
                "$LSREGISTER" -u "$wt_app" >/dev/null 2>&1 || true
              fi
            done
            ;;
        esac
      done < <(git -C "$CHECKOUT_ROOT" worktree list --porcelain 2>/dev/null || true)
    fi
    "$LSREGISTER" -f "$INSTALL_APP" >/dev/null 2>&1 || true
  fi

  if [[ "$SIGN_IDENTITY" == "-" && "${SILING_CLIPPER_NO_TCC_RESET:-0}" != "1" && -n "$NEW_CDHASH" && "$OLD_CDHASH" != "$NEW_CDHASH" ]]; then
    if command -v tccutil >/dev/null 2>&1; then
      echo "==> Resetting stale Accessibility entry for ${BUNDLE_ID} (ad-hoc CDHash changed)..."
      tccutil reset Accessibility "$BUNDLE_ID" >/dev/null 2>&1 || true
    fi
  fi

  echo "==> Built: ${BUNDLE_DIR}"
  echo "==> Installed canonical app: ${INSTALL_APP} (CDHash: ${NEW_CDHASH:-unknown})"
  echo "Launch with: open \"${INSTALL_APP}\""
else
  echo "==> Built: ${BUNDLE_DIR} (CDHash: ${NEW_CDHASH:-unknown})"
  echo "Launch with: open \"${BUNDLE_DIR}\""
fi
