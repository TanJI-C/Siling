#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="$SCRIPT_DIR/build/tests"
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

SDK_PATH="$(xcrun --show-sdk-path)"
TARGET="arm64-apple-macosx14.2"
if [[ "$(uname -m)" == "x86_64" ]]; then
  TARGET="x86_64-apple-macosx14.2"
fi

VFS_FLAGS=()
CLT_SWIFT_INC="/Library/Developer/CommandLineTools/usr/include/swift"
if [[ -f "$CLT_SWIFT_INC/module.modulemap" && -f "$CLT_SWIFT_INC/bridging.modulemap" ]]; then
  EMPTY_MM="$OUT_DIR/empty.modulemap"
  VFS_YAML="$OUT_DIR/clt-vfs.yaml"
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
  "$SCRIPT_DIR/Sources/QuickClipCore/LoginItemManager.swift"
  "$SCRIPT_DIR/Sources/QuickClipCore/LocalStackManager.swift"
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

swiftc \
  -target "$TARGET" \
  -sdk "$SDK_PATH" \
  "${VFS_FLAGS[@]}" \
  -parse-as-library \
  -module-name QuickClipCore \
  -emit-module \
  -emit-module-path "$OUT_DIR/QuickClipCore.swiftmodule" \
  -emit-object \
  -o "$OUT_DIR/QuickClipCore.o" \
  -whole-module-optimization \
  "${CORE_SOURCES[@]}"

swiftc \
  -target "$TARGET" \
  -sdk "$SDK_PATH" \
  "${VFS_FLAGS[@]}" \
  -I "$OUT_DIR" \
  "$OUT_DIR/QuickClipCore.o" \
  "$SCRIPT_DIR/Tests/QuickClipCoreTests/QuickClipCoreTests.swift" \
  -framework AppKit \
  -framework ApplicationServices \
  -framework AVFoundation \
  -framework CoreAudio \
  -framework AudioToolbox \
  -framework ImageIO \
  -o "$OUT_DIR/QuickClipCoreTests"

"$OUT_DIR/QuickClipCoreTests"
