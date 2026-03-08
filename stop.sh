#!/bin/bash
# ============================================================
# Capy Bridge - Stop Everything
# Stops both server and tunnel daemons.
# ============================================================

echo "Stopping Capy Bridge..."

# Kill server daemon
if [ -f /tmp/capy-server.pid ]; then
    SERVER_PID=$(cat /tmp/capy-server.pid)
    if kill -0 "$SERVER_PID" 2>/dev/null; then
        kill "$SERVER_PID"
        echo "  Server daemon stopped (PID: $SERVER_PID)"
    fi
    rm -f /tmp/capy-server.pid
fi

# Kill tunnel daemon
if [ -f /tmp/capy-tunnel.pid ]; then
    TUNNEL_PID=$(cat /tmp/capy-tunnel.pid)
    if kill -0 "$TUNNEL_PID" 2>/dev/null; then
        kill "$TUNNEL_PID"
        echo "  Tunnel daemon stopped (PID: $TUNNEL_PID)"
    fi
    rm -f /tmp/capy-tunnel.pid
fi

# Kill voice daemon
if [ -f /tmp/capy-voice.pid ]; then
    VOICE_PID=$(cat /tmp/capy-voice.pid)
    if kill -0 "$VOICE_PID" 2>/dev/null; then
        kill "$VOICE_PID"
        echo "  Voice daemon stopped (PID: $VOICE_PID)"
    fi
    rm -f /tmp/capy-voice.pid
fi

# Kill any remaining processes
pkill -f "node server.js" 2>/dev/null && echo "  Killed node server.js"
pkill -f "node capy-voice.js" 2>/dev/null && echo "  Killed capy-voice.js"
pkill -f "cloudflared tunnel" 2>/dev/null && echo "  Killed cloudflared"

# Clean up
rm -f /tmp/capy-tunnel-url.txt

echo "Done."
