#!/bin/bash
# ============================================================
# Capy Bridge Tunnel - Forever Daemon
# Keeps cloudflared running 24/7, auto-restarts on crash.
# The tunnel URL stays STABLE as long as this script runs.
#
# Usage: ./run-tunnel.sh         (foreground)
#        nohup ./run-tunnel.sh & (background daemon)
#
# How it works:
#   1. Starts cloudflared quick tunnel pointing to localhost:7888
#   2. Captures the *.trycloudflare.com URL from stderr
#   3. Registers URL with server (POST /tunnel-url)
#   4. If cloudflared crashes, restarts it (new URL generated)
#   5. Server restarts do NOT affect the tunnel
#
# Requirements: cloudflared must be installed
#   brew install cloudflare/cloudflare/cloudflared
# ============================================================

cd "$(dirname "$0")"

# Load token from .env
if [ -f .env ]; then
    export $(grep -v '^#' .env | xargs)
fi

PORT=${CAPY_BRIDGE_PORT:-7888}
TOKEN="${CAPY_BRIDGE_TOKEN}"

echo ""
echo "  ======================================"
echo "  |  CAPY BRIDGE - Tunnel Daemon       |"
echo "  ======================================"
echo ""
echo "  Tunnel will auto-restart on crash."
echo "  Server restarts will NOT affect tunnel."
echo "  To stop: Ctrl+C or kill this PID ($$)"
echo ""

# Check cloudflared is installed
if ! command -v cloudflared &>/dev/null; then
    echo "[ERROR] cloudflared not found. Install with:"
    echo "  brew install cloudflare/cloudflare/cloudflared"
    exit 1
fi

RESTART_COUNT=0

while true; do
    RESTART_COUNT=$((RESTART_COUNT + 1))
    echo "[$(date '+%H:%M:%S')] Starting tunnel (run #${RESTART_COUNT})..."

    # Run cloudflared and capture its output to extract the URL
    # cloudflared prints the tunnel URL to stderr
    TUNNEL_LOG="/tmp/capy-tunnel-${$}.log"

    cloudflared tunnel --url "http://localhost:${PORT}" 2>&1 | tee "$TUNNEL_LOG" &
    CF_PID=$!

    # Wait for the URL to appear in logs (up to 15 seconds)
    TUNNEL_URL=""
    for i in $(seq 1 30); do
        sleep 0.5
        if [ -f "$TUNNEL_LOG" ]; then
            TUNNEL_URL=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$TUNNEL_LOG" | head -1)
            if [ -n "$TUNNEL_URL" ]; then
                break
            fi
        fi
    done

    if [ -n "$TUNNEL_URL" ]; then
        echo ""
        echo "  ============================================"
        echo "  TUNNEL URL: $TUNNEL_URL"
        echo "  ============================================"
        echo ""

        # Register URL with server
        if [ -n "$TOKEN" ]; then
            curl -s -X POST "http://localhost:${PORT}/tunnel-url" \
                -H "Authorization: Bearer ${TOKEN}" \
                -H "Content-Type: application/json" \
                -d "{\"url\": \"${TUNNEL_URL}\"}" > /dev/null 2>&1
            echo "[$(date '+%H:%M:%S')] URL registered with server."
        fi

        # Save URL to file for easy access
        echo "$TUNNEL_URL" > /tmp/capy-tunnel-url.txt
        echo "[$(date '+%H:%M:%S')] URL saved to /tmp/capy-tunnel-url.txt"
    else
        echo "[$(date '+%H:%M:%S')] WARNING: Could not detect tunnel URL"
    fi

    # Wait for cloudflared to exit
    wait $CF_PID
    EXIT_CODE=$?

    echo "[$(date '+%H:%M:%S')] Tunnel exited (code: ${EXIT_CODE})"

    # Clean up log
    rm -f "$TUNNEL_LOG"

    # Brief pause before restart
    DELAY=3
    if [ "$RESTART_COUNT" -gt 5 ]; then
        DELAY=10
        echo "[$(date '+%H:%M:%S')] Multiple restarts detected, waiting ${DELAY}s..."
    fi

    echo "[$(date '+%H:%M:%S')] Restarting tunnel in ${DELAY}s..."
    sleep $DELAY
done
