#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_NAME="LibraryQuickClip"
BUILD_ROOT="$SCRIPT_DIR/build"
OBJ_DIR="$BUILD_ROOT/obj"
BUNDLE_DIR="$BUILD_ROOT/${APP_NAME}.app"
CONTENTS_DIR="$BUNDLE_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"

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
  "$SCRIPT_DIR/Sources/QuickClipCore/SourceDetector.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/ClipboardSnapshot.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/DshClient.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/MeetingRecorder.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/RecorderBridgeServer.swift"
)

APP_SOURCES=(
  "$SCRIPT_DIR/Sources/QuickClipApp/HotKeyManager.swift"
  "$SCRIPT_DIR/Sources/QuickClipApp/ToastHUD.swift"
  "$SCRIPT_DIR/Sources/QuickClipApp/FloatingPanel.swift"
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
  -o "$MACOS_DIR/${APP_NAME}"

chmod +x "$MACOS_DIR/${APP_NAME}"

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

if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$BUNDLE_DIR" >/dev/null 2>&1 || true
fi

echo "==> Built: ${BUNDLE_DIR}"
echo "Launch with: open \"${BUNDLE_DIR}\""
