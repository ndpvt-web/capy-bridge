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
