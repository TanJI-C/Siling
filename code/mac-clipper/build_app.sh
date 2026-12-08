#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_NAME="LibraryQuickClip"
BUNDLE_ID="com.library.quickclip"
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
if [[ "${LIBRARY_CLIPPER_NO_INSTALL:-0}" == "1" ]]; then
  INSTALL_CANONICAL=0
fi

CHECKOUT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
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

INSTALL_DIR="${LIBRARY_CLIPPER_INSTALL_DIR:-$HOME/Applications}"
INSTALL_APP="$INSTALL_DIR/${APP_NAME}.app"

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
rm -rf "$OBJ_DIR"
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
  "$SCRIPT_DIR/Sources/QuickClipCore/Config.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/DoubleTapDetector.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/DockDragGestureTracker.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/DockDropParser.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/SourceDetector.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/ClipboardSnapshot.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/DshClient.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/MeetingRecorder.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/RecorderBridgeServer.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/PetSpriteEngine.swift"
)

APP_SOURCES=(
  "$SCRIPT_DIR/Sources/QuickClipApp/HotKeyManager.swift"
  "$SCRIPT_DIR/Sources/QuickClipApp/ToastHUD.swift"
  "$SCRIPT_DIR/Sources/QuickClipApp/FloatingPanel.swift"
  "$SCRIPT_DIR/Sources/QuickClipApp/QuickChatPanel.swift"
  "$SCRIPT_DIR/Sources/QuickClipApp/PetSpriteView.swift"
  "$SCRIPT_DIR/Sources/QuickClipApp/FloatingDock.swift"
  "$SCRIPT_DIR/Sources/QuickClipApp/AppDelegate.swift"
  "$SCRIPT_DIR/Sources/QuickClipApp/main.swift"
)

echo "==> Compiling QuickClipCore module..."
swiftc \
  -O \
  -target "$TARGET" \
  -sdk "$SDK_PATH" \
  "${VFS_FLAGS[@]}" \
  -parse-as-library \
  -module-name QuickClipCore \
  -emit-module \
  -emit-module-path "$OBJ_DIR/QuickClipCore.swiftmodule" \
  -emit-object \
  -o "$OBJ_DIR/QuickClipCore.o" \
  -whole-module-optimization \
  "${CORE_SOURCES[@]}"

echo "==> Compiling ${APP_NAME} app binary..."
swiftc \
  -O \
  -target "$TARGET" \
  -sdk "$SDK_PATH" \
  "${VFS_FLAGS[@]}" \
  -I "$OBJ_DIR" \
  "$OBJ_DIR/QuickClipCore.o" \
  "${APP_SOURCES[@]}" \
  -framework AppKit \
  -framework WebKit \
  -framework Carbon \
  -framework ApplicationServices \
  -framework AVFoundation \
  -framework CoreAudio \
  -framework AudioToolbox \
  -framework ImageIO \
  -o "$MACOS_DIR/${APP_NAME}"

chmod +x "$MACOS_DIR/${APP_NAME}"

if [[ -d "$SCRIPT_DIR/Resources" ]]; then
  echo "==> Bundling Resources (pets & assets)..."
  rm -rf "$CONTENTS_DIR/Resources"
  mkdir -p "$CONTENTS_DIR/Resources"
  ditto "$SCRIPT_DIR/Resources" "$CONTENTS_DIR/Resources"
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
  <string>Library 悬浮助手</string>
  <key>CFBundleExecutable</key>
  <string>LibraryQuickClip</string>
  <key>CFBundleIdentifier</key>
  <string>com.library.quickclip</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>LibraryQuickClip</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.2</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
  <key>NSAppleEventsUsageDescription</key>
  <string>Library 悬浮助手需要读取浏览器当前标签页 URL，以便在收集的讨论片段中保留来源链接。</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>Library 悬浮助手需要访问麦克风，用于录制您在会议讨论中的发言音轨。</string>
  <key>NSAudioCaptureUsageDescription</key>
  <string>Library 悬浮助手需要系统音频录制权限，用于免虚拟声卡抓取线上会议对方的语音音轨。</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

SOURCE_FINGERPRINT="$(compute_source_fingerprint "$SCRIPT_DIR")"
if command -v plutil >/dev/null 2>&1; then
  plutil -replace LibraryDefaultCheckout -string "$CHECKOUT_ROOT" "$CONTENTS_DIR/Info.plist"
  plutil -replace LibraryDefaultRoot -string "$LIBRARY_ROOT" "$CONTENTS_DIR/Info.plist"
  if [[ -n "$SOURCE_FINGERPRINT" ]]; then
    plutil -replace LibrarySourceFingerprint -string "$SOURCE_FINGERPRINT" "$CONTENTS_DIR/Info.plist"
  fi
fi

SIGN_IDENTITY="${LIBRARY_CODESIGN_IDENTITY:-}"
if [[ -z "$SIGN_IDENTITY" ]] && command -v security >/dev/null 2>&1; then
  for candidate in "LibraryQuickClip Local" "LibraryQuickClip"; do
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
            wt_app="$wt_path/code/mac-clipper/build/${APP_NAME}.app"
            if [[ "$wt_app" != "$INSTALL_APP" ]]; then
              "$LSREGISTER" -u "$wt_app" >/dev/null 2>&1 || true
            fi
            ;;
        esac
      done < <(git -C "$CHECKOUT_ROOT" worktree list --porcelain 2>/dev/null || true)
    fi
    "$LSREGISTER" -f "$INSTALL_APP" >/dev/null 2>&1 || true
  fi

  if [[ "$SIGN_IDENTITY" == "-" && "${LIBRARY_CLIPPER_NO_TCC_RESET:-0}" != "1" && -n "$NEW_CDHASH" && "$OLD_CDHASH" != "$NEW_CDHASH" ]]; then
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
