#!/bin/bash
# ============================================================
# CapyOverlay — Build & Install Script
#
# Compiles the native macOS voice overlay from Swift source and
# creates a proper .app bundle in ~/Applications.
#
# Prerequisites: Xcode Command Line Tools (xcode-select --install)
# Dependencies: 0 (Swift + Cocoa + WebKit are system-provided)
#
# PROOF OF APPROACH (Axiom 5 — Single Cause):
#   swiftc is pre-installed with Xcode CLI Tools on every Mac.
#   Compilation produces a single Mach-O binary (~200KB).
#   Combined with Info.plist → valid .app bundle.
#   No npm, no pip, no brew, no signing, no notarization needed
#   for local execution (Gatekeeper only checks quarantine xattr
#   on downloaded files; locally-compiled binaries are trusted).
# ============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_NAME="CapyOverlay"
APP_DIR="$HOME/Applications/$APP_NAME.app"
CONTENTS="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS/MacOS"
RESOURCES_DIR="$CONTENTS/Resources"
SWIFT_SRC="$SCRIPT_DIR/capy-overlay.swift"

echo "========================================"
echo "  CapyOverlay — Native macOS Overlay"
echo "========================================"
echo ""

# ---- Check prerequisites ----
if ! command -v swiftc &>/dev/null; then
    echo "[ERROR] swiftc not found. Install Xcode Command Line Tools:"
    echo "        xcode-select --install"
    exit 1
fi

if [ ! -f "$SWIFT_SRC" ]; then
    echo "[ERROR] Source not found: $SWIFT_SRC"
    exit 1
fi

# ---- Compile ----
echo "[1/4] Compiling Swift source..."
#
# PROOF (Architecture Portability):
#   Modern Macs use either arm64 (Apple Silicon, 2020+) or x86_64 (Intel).
#   Omitting -target lets swiftc compile for the host architecture.
#   This avoids cross-compilation failures on Intel Macs where
#   -target arm64-apple-macos12.0 would fail without Rosetta SDK.
#   The binary runs on the machine that compiled it. QED.
#
swiftc -O \
    -o "/tmp/$APP_NAME" \
    "$SWIFT_SRC" \
    -framework Cocoa \
    -framework WebKit \
    2>&1

echo "       Compiled: /tmp/$APP_NAME ($(du -h /tmp/$APP_NAME | cut -f1) bytes)"

# ---- Create .app bundle ----
echo "[2/4] Creating app bundle..."
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"
cp "/tmp/$APP_NAME" "$MACOS_DIR/$APP_NAME"
chmod +x "$MACOS_DIR/$APP_NAME"

# ---- Info.plist ----
#
# PROOF (LSUIElement — Axiom 2, Non-Interference):
#   LSUIElement=true prevents the app from showing in the Dock.
#   A Dock icon serves two purposes: (1) launch affordance, (2) running indicator.
#   CapyOverlay is launched via script/terminal, not Dock clicks.
#   A Dock icon would waste screen space and create false affordance
#   (clicking it does nothing useful — the panel is already visible).
#   Therefore LSUIElement=true is correct. QED.
#
# NSAllowsLocalNetworking:
#   WKWebView enforces App Transport Security (ATS) by default,
#   blocking plain HTTP. The capy-bridge server runs on localhost
#   (127.0.0.1:7888) without TLS. NSAllowsLocalNetworking permits
#   HTTP to localhost/127.0.0.1 only — no compromise on external security.
#
cat > "$CONTENTS/Info.plist" << 'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key>
    <string>CapyOverlay</string>
    <key>CFBundleDisplayName</key>
    <string>Capy Voice Overlay</string>
    <key>CFBundleIdentifier</key>
    <string>ai.happycapy.overlay</string>
    <key>CFBundleVersion</key>
    <string>1.0.0</string>
    <key>CFBundleShortVersionString</key>
    <string>1.0.0</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleExecutable</key>
    <string>CapyOverlay</string>
    <key>LSUIElement</key>
    <true/>
    <key>LSMinimumSystemVersion</key>
    <string>12.0</string>
    <key>NSAppTransportSecurity</key>
    <dict>
        <key>NSAllowsLocalNetworking</key>
        <true/>
    </dict>
</dict>
</plist>
PLIST

echo "       Bundle: $APP_DIR"

# ---- Launcher script ----
echo "[3/4] Creating launcher scripts..."

# Main launcher (reads token from server config)
cat > "$SCRIPT_DIR/launch-overlay.sh" << 'LAUNCHER'
#!/bin/bash
# ============================================================
# Launch CapyOverlay with auto-detected connection details
# ============================================================
CAPY_DIR="$(cd "$(dirname "$0")" && pwd)"

# Auto-detect token from .env
if [ -z "${CAPY_TOKEN:-}" ] && [ -f "$CAPY_DIR/.env" ]; then
    CAPY_TOKEN=$(grep '^CAPY_BRIDGE_TOKEN=' "$CAPY_DIR/.env" | cut -d'=' -f2)
fi

if [ -z "${CAPY_TOKEN:-}" ]; then
    echo "[CapyOverlay] Error: No token found."
    echo "  Set CAPY_TOKEN env var or ensure .env has CAPY_BRIDGE_TOKEN"
    exit 1
fi

HOST="${CAPY_HOST:-localhost:7888}"

echo "[CapyOverlay] Connecting to $HOST"
echo "[CapyOverlay] Press Ctrl+C to quit"
echo ""

# Run binary directly (not 'open') so env vars are inherited
# and stdout/stderr are visible for debugging
"$HOME/Applications/CapyOverlay.app/Contents/MacOS/CapyOverlay" \
    --host "$HOST" \
    --token "$CAPY_TOKEN"
LAUNCHER
chmod +x "$SCRIPT_DIR/launch-overlay.sh"

# Background launcher (detaches from terminal)
cat > "$SCRIPT_DIR/launch-overlay-bg.sh" << 'BG_LAUNCHER'
#!/bin/bash
# Launch CapyOverlay in background (detached from terminal)
CAPY_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ -z "${CAPY_TOKEN:-}" ] && [ -f "$CAPY_DIR/.env" ]; then
    CAPY_TOKEN=$(grep '^CAPY_BRIDGE_TOKEN=' "$CAPY_DIR/.env" | cut -d'=' -f2)
fi

if [ -z "${CAPY_TOKEN:-}" ]; then
    echo "[CapyOverlay] Error: No token. Set CAPY_TOKEN or check .env"
    exit 1
fi

HOST="${CAPY_HOST:-localhost:7888}"

nohup "$HOME/Applications/CapyOverlay.app/Contents/MacOS/CapyOverlay" \
    --host "$HOST" \
    --token "$CAPY_TOKEN" \
    > /tmp/capy-overlay.log 2>&1 &

echo "[CapyOverlay] Launched in background (PID: $!)"
echo "[CapyOverlay] Logs: /tmp/capy-overlay.log"
echo "[CapyOverlay] Stop: kill $!"
BG_LAUNCHER
chmod +x "$SCRIPT_DIR/launch-overlay-bg.sh"

# ---- Done ----
echo "[4/4] Installation complete!"
echo ""
echo "========================================"
echo "  How to launch:"
echo "========================================"
echo ""
echo "  # Foreground (see logs):"
echo "  cd $SCRIPT_DIR && ./launch-overlay.sh"
echo ""
echo "  # Background (detached):"
echo "  cd $SCRIPT_DIR && ./launch-overlay-bg.sh"
echo ""
echo "  # With custom host:"
echo "  CAPY_HOST=myhost:7888 ./launch-overlay.sh"
echo ""
echo "  # Stop background overlay:"
echo "  pkill -f CapyOverlay"
echo ""