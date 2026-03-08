#!/bin/bash
echo "$(date) Transitioning to launchd..."

# Kill all manual server/tunnel processes
lsof -ti:7888 | xargs kill -9 2>/dev/null
pkill -f "cloudflared tunnel" 2>/dev/null
pkill -f "run-forever.sh" 2>/dev/null
pkill -f "run-tunnel.sh" 2>/dev/null
sleep 2

# Clear old tunnel URL
rm -f /tmp/capy-tunnel-url.txt

# Load launchd agent
launchctl unload ~/Library/LaunchAgents/com.capy.bridge.plist 2>/dev/null
launchctl load ~/Library/LaunchAgents/com.capy.bridge.plist

echo "$(date) Launchd agent loaded. Waiting for server..."

# Wait for server
for i in $(seq 1 30); do
    sleep 1
    if curl -s http://localhost:7888/health > /dev/null 2>&1; then
        echo "$(date) Server is UP!"
        break
    fi
done

# Wait for tunnel URL
for i in $(seq 1 20); do
    sleep 1
    if [ -f /tmp/capy-tunnel-url.txt ]; then
        URL=$(cat /tmp/capy-tunnel-url.txt)
        if [ -n "$URL" ]; then
            echo "$(date) Tunnel URL: $URL"
            # Register with server
            curl -s -X POST http://localhost:7888/tunnel-url \
                -H "Authorization: Bearer $CAPY_BRIDGE_TOKEN" \
                -H "Content-Type: application/json" \
                -d "{\"url\":\"$URL\"}" > /dev/null 2>&1
            break
        fi
    fi
done

echo "$(date) Transition complete."
