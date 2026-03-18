#!/bin/bash

# Source .env for CAPY_BRIDGE_TOKEN (fix: launchd does not inherit shell env)
if [ -f "$HOME/capy-bridge/.env" ]; then
  set -a
  source "$HOME/capy-bridge/.env"
  set +a
fi

# ============================================================
# Capy Bridge Server - Forever Daemon
# Keeps the server running 24/7, auto-restarts on crash.
#
# Usage: ./run-forever.sh         (foreground, Ctrl+C to stop)
#        nohup ./run-forever.sh & (background daemon)
#
# Restart the server without killing the tunnel:
#   curl -X POST http://localhost:7888/restart -H "Authorization: Bearer $TOKEN"
#   (the server exits gracefully, this script auto-restarts it)
# ============================================================

cd "$(dirname "$0")"

echo ""
echo "  ======================================"
echo "  |  CAPY BRIDGE - Forever Daemon      |"
echo "  ======================================"
echo ""
echo "  Server will auto-restart on crash."
echo "  To restart: POST /restart endpoint"
echo "  To stop:    Ctrl+C or kill this PID ($$)"
echo ""

RESTART_COUNT=0

while true; do
    RESTART_COUNT=$((RESTART_COUNT + 1))
    echo "[$(date '+%H:%M:%S')] Starting server (run #${RESTART_COUNT})..."

    lsof -ti:7888 -sTCP:LISTEN | xargs kill -9 2>/dev/null
    sleep 0.5
    node server.js
    EXIT_CODE=$?

    echo "[$(date '+%H:%M:%S')] Server exited (code: ${EXIT_CODE})"

    # If exit code is 42, it's a signal to stop (not restart)
    if [ "$EXIT_CODE" -eq 42 ]; then
        echo "[$(date '+%H:%M:%S')] Clean shutdown requested. Stopping."
        break
    fi

    # Brief pause before restart (prevents tight crash loops)
    DELAY=2
    if [ "$EXIT_CODE" -ne 0 ] && [ "$RESTART_COUNT" -gt 5 ]; then
        DELAY=5
        echo "[$(date '+%H:%M:%S')] Multiple crashes detected, waiting ${DELAY}s..."
    fi

    sleep $DELAY
done
