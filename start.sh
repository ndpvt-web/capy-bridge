#!/bin/bash
# ============================================================
# Capy Bridge - Start Everything
# Launches server, tunnel, and voice assistant daemons.
#
# Usage: ./start.sh              (foreground, logs interleaved)
#        ./start.sh --background (background, logs to files)
#
# Stopping:
#   ./stop.sh   OR   kill $(cat /tmp/capy-server.pid) $(cat /tmp/capy-tunnel.pid)
#
# Key benefit: Server restarts do NOT kill the tunnel.
#   POST /restart -> server restarts, tunnel stays alive, URL unchanged.
# ============================================================

cd "$(dirname "$0")"

# Make scripts executable
chmod +x run-forever.sh run-tunnel.sh run-voice.sh 2>/dev/null

echo ""
echo "  ======================================"
echo "  |  CAPY BRIDGE - Full Start          |"
echo "  ======================================"
echo ""

if [ "$1" = "--background" ] || [ "$1" = "-b" ]; then
    # Background mode: logs to files
    LOG_DIR="$HOME/capy-bridge/logs"
    mkdir -p "$LOG_DIR"

    echo "  Starting in background mode..."
    echo "  Server log: $LOG_DIR/server.log"
    echo "  Tunnel log: $LOG_DIR/tunnel.log"
    echo "  Voice  log: $LOG_DIR/voice.log"
    echo ""

    # Start server daemon
    nohup ./run-forever.sh >> "$LOG_DIR/server.log" 2>&1 &
    SERVER_PID=$!
    echo $SERVER_PID > /tmp/capy-server.pid
    echo "  Server daemon PID: $SERVER_PID"

    # Wait for server to be ready
    echo "  Waiting for server..."
    for i in $(seq 1 20); do
        sleep 0.5
        if curl -s http://localhost:7888/health > /dev/null 2>&1; then
            echo "  Server is ready."
            break
        fi
    done

    # Start tunnel daemon
    nohup ./run-tunnel.sh >> "$LOG_DIR/tunnel.log" 2>&1 &
    TUNNEL_PID=$!
    echo $TUNNEL_PID > /tmp/capy-tunnel.pid
    echo "  Tunnel daemon PID: $TUNNEL_PID"

    # Start voice assistant daemon
    nohup ./run-voice.sh >> "$LOG_DIR/voice.log" 2>&1 &
    VOICE_PID=$!
    echo $VOICE_PID > /tmp/capy-voice.pid
    echo "  Voice daemon PID:  $VOICE_PID"

    # Start native overlay (if installed)
    if [ -f "$HOME/Applications/CapyOverlay.app/Contents/MacOS/CapyOverlay" ]; then
        pkill -f CapyOverlay 2>/dev/null
        sleep 0.5
        ./launch-overlay-bg.sh 2>/dev/null
        echo "  Overlay launched in background"
    fi

    # Wait for tunnel URL
    echo "  Waiting for tunnel URL..."
    for i in $(seq 1 20); do
        sleep 1
        if [ -f /tmp/capy-tunnel-url.txt ]; then
            TUNNEL_URL=$(cat /tmp/capy-tunnel-url.txt)
            if [ -n "$TUNNEL_URL" ]; then
                echo ""
                echo "  ============================================"
                echo "  TUNNEL URL: $TUNNEL_URL"
                echo "  ============================================"
                echo ""
                break
            fi
        fi
    done

    echo "  To stop: ./stop.sh"
    echo "  To view logs: tail -f $LOG_DIR/server.log $LOG_DIR/tunnel.log $LOG_DIR/voice.log"
    echo ""
else
    # Foreground mode: interleaved output
    echo "  Starting in foreground mode..."
    echo "  Press Ctrl+C to stop everything."
    echo ""

    # Start server daemon in background
    ./run-forever.sh &
    SERVER_PID=$!
    echo $SERVER_PID > /tmp/capy-server.pid

    # Wait for server
    sleep 3

    # Start tunnel daemon in background
    ./run-tunnel.sh &
    TUNNEL_PID=$!
    echo $TUNNEL_PID > /tmp/capy-tunnel.pid

    # Start voice assistant daemon in background
    ./run-voice.sh &
    VOICE_PID=$!
    echo $VOICE_PID > /tmp/capy-voice.pid

    # Start native overlay (if installed)
    if [ -f "$HOME/Applications/CapyOverlay.app/Contents/MacOS/CapyOverlay" ]; then
        pkill -f CapyOverlay 2>/dev/null
        sleep 0.5
        ./launch-overlay-bg.sh 2>/dev/null
        OVERLAY_PID=$!
    fi

    # Handle Ctrl+C - kill all three
    trap "echo ''; echo 'Stopping...'; kill $SERVER_PID $TUNNEL_PID $VOICE_PID 2>/dev/null; pkill -f CapyOverlay 2>/dev/null; wait; echo 'Done.'; exit 0" INT TERM

    # Wait for any to exit
    wait
fi
