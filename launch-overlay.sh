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
