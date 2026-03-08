#!/bin/bash
# ============================================================
# Capy Voice - Forever Daemon
# Keeps the voice assistant running 24/7, auto-restarts on crash.
#
# Usage: ./run-voice.sh         (foreground)
#        nohup ./run-voice.sh & (background daemon)
#
# The voice assistant listens for "Hey Capy" and executes
# commands using the Opus 4.6 computer-use agent.
# No browser needed - works like Siri.
# ============================================================

cd "$(dirname "$0")"

# Load env
if [ -f .env ]; then
    export $(grep -v '^#' .env | xargs)
fi

echo ""
echo "  ======================================"
echo "  |  CAPY VOICE - Forever Daemon       |"
echo "  ======================================"
echo ""
echo "  Voice assistant will auto-restart on crash."
echo "  Say 'Hey Capy' to activate."
echo "  To stop: Ctrl+C or kill this PID ($$)"
echo ""

# Check dependencies
if ! command -v sox &>/dev/null; then
    echo "[ERROR] sox not found. Install: brew install sox"
    exit 1
fi

RESTART_COUNT=0

while true; do
    RESTART_COUNT=$((RESTART_COUNT + 1))
    echo "[$(date '+%H:%M:%S')] Starting voice assistant (run #${RESTART_COUNT})..."

    node capy-voice.js
    EXIT_CODE=$?

    echo "[$(date '+%H:%M:%S')] Voice assistant exited (code: ${EXIT_CODE})"

    if [ "$EXIT_CODE" -eq 42 ]; then
        echo "[$(date '+%H:%M:%S')] Clean shutdown. Stopping."
        break
    fi

    DELAY=3
    if [ "$EXIT_CODE" -ne 0 ] && [ "$RESTART_COUNT" -gt 5 ]; then
        DELAY=10
        echo "[$(date '+%H:%M:%S')] Multiple crashes, waiting ${DELAY}s..."
    fi

    sleep $DELAY
done
