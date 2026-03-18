#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BUILD_DIR="$SCRIPT_DIR/build"
APP_NAME="CapyOverlay"
APP_BUNDLE="$BUILD_DIR/$APP_NAME.app"

echo "=== Building $APP_NAME v2 ==="
echo "Swift version: $(swiftc --version 2>&1 | head -1)"
echo ""

# Clean previous build
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR"

# Find all Swift files
SWIFT_FILES=$(find "$SCRIPT_DIR/Sources" -name "*.swift" -type f)
FILE_COUNT=$(echo "$SWIFT_FILES" | wc -l | tr -d ' ')
echo "Found $FILE_COUNT Swift files:"
echo "$SWIFT_FILES" | while read f; do echo "  $(basename "$f")"; done

# Compile
echo ""
echo "Compiling..."
swiftc \
    -o "$BUILD_DIR/$APP_NAME" \
    -target arm64-apple-macosx14.0 \
    -sdk "$(xcrun --show-sdk-path)" \
    -swift-version 5 \
    -framework SwiftUI \
    -framework AppKit \
    -framework Foundation \
    -framework ScreenCaptureKit \
    -framework ApplicationServices \
    -framework CoreAudio \
    -O \
    $SWIFT_FILES

echo "Binary size: $(du -h "$BUILD_DIR/$APP_NAME" | cut -f1)"

# Create .app bundle
echo ""
echo "Creating .app bundle..."
mkdir -p "$APP_BUNDLE/Contents/MacOS"
mkdir -p "$APP_BUNDLE/Contents/Resources"
cp "$BUILD_DIR/$APP_NAME" "$APP_BUNDLE/Contents/MacOS/"
cp "$SCRIPT_DIR/Resources/Info.plist" "$APP_BUNDLE/Contents/"

# Ad-hoc code sign
echo "Signing..."
codesign --force --sign - "$APP_BUNDLE"

echo ""
echo "=== Build complete ==="
echo "Bundle: $APP_BUNDLE"
echo "Launch: open $APP_BUNDLE --args --host localhost:7888 --token \$CAPY_BRIDGE_TOKEN"
