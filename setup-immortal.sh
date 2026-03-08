#!/bin/bash
# ============================================================
# setup-immortal.sh - Set up Capy Bridge as an immortal service
# ============================================================
# This script:
# 1. Installs the launchd plist (auto-start on login, KeepAlive)
# 2. Creates the logs directory
# 3. Stops any manually-started server/tunnel processes
# 4. Starts Capy Bridge via the proper start.sh wrapper
# ============================================================

cd "$(dirname "$0")"

RED='\033[0;31m'
GRN='\033[0;32m'
YLW='\033[1;33m'
CYN='\033[0;36m'
NC='\033[0m'

echo ""
echo "  ============================================="
echo "  |  CAPY BRIDGE - Immortal Service Setup     |"
echo "  ============================================="
echo ""

# Step 1: Create logs directory
mkdir -p "$HOME/capy-bridge/logs" 2>/dev/null
mkdir -p logs 2>/dev/null
echo -e "  ${GRN}[1/5]${NC} Logs directory ready"

# Step 2: Kill any manually-started orphan processes
echo -e "  ${YLW}[2/5]${NC} Cleaning up orphan processes..."
# Kill server processes
lsof -ti:7888 | xargs kill -9 2>/dev/null
# Kill any stale run-forever / start.sh
pkill -f "run-forever.sh" 2>/dev/null
pkill -f "run-tunnel.sh" 2>/dev/null
pkill -f "run-voice.sh" 2>/dev/null
sleep 1
echo -e "  ${GRN}[2/5]${NC} Orphan processes cleaned"

# Step 3: Unload old launchd service (if any)
echo -e "  ${YLW}[3/5]${NC} Setting up launchd service..."
PLIST_SRC="./com.capy.bridge.plist"
PLIST_DST="$HOME/Library/LaunchAgents/com.capy.bridge.plist"

if [ -f "$PLIST_DST" ]; then
    launchctl unload "$PLIST_DST" 2>/dev/null
fi

# Step 4: Install plist
cp "$PLIST_SRC" "$PLIST_DST"
echo -e "  ${GRN}[3/5]${NC} Plist installed at $PLIST_DST"

# Step 5: Load the service
launchctl load "$PLIST_DST"
echo -e "  ${GRN}[4/5]${NC} Service loaded into launchd"

# Step 6: Wait for server to come up
echo -e "  ${YLW}[5/5]${NC} Waiting for server to start..."
for i in $(seq 1 30); do
    sleep 1
    if curl -s http://localhost:7888/health > /dev/null 2>&1; then
        echo -e "  ${GRN}[5/5]${NC} Server is running!"
        break
    fi
    if [ "$i" -eq 30 ]; then
        echo -e "  ${RED}[5/5]${NC} Timeout. Check logs: tail -f logs/launchd-stdout.log"
    fi
done

# Show status
echo ""
echo "  ============================================="
echo "  |  SETUP COMPLETE                           |"
echo "  ============================================="
echo ""

# Check if server is running
if curl -s http://localhost:7888/health > /dev/null 2>&1; then
    echo -e "  Server:  ${GRN}RUNNING${NC}"
    HEALTH=$(curl -s http://localhost:7888/health)
    echo "  Health:  $HEALTH"
else
    echo -e "  Server:  ${RED}NOT RUNNING${NC}"
    echo "  Check: tail -50 logs/launchd-stderr.log"
fi

# Check for tunnel URL
sleep 3
if [ -f /tmp/capy-tunnel-url.txt ]; then
    TUNNEL_URL=$(cat /tmp/capy-tunnel-url.txt)
    if [ -n "$TUNNEL_URL" ]; then
        echo -e "  Tunnel:  ${GRN}$TUNNEL_URL${NC}"
    fi
else
    echo -e "  Tunnel:  ${YLW}Starting...${NC} (check: cat /tmp/capy-tunnel-url.txt)"
fi

echo ""
echo "  Commands:"
echo "    Restart server  :  curl -X POST http://localhost:7888/restart -H 'Authorization: Bearer \$TOKEN'"
echo "    Hot-reload code :  curl -X POST http://localhost:7888/reload -H 'Authorization: Bearer \$TOKEN'"
echo "    Full shutdown   :  curl -X POST http://localhost:7888/shutdown -H 'Authorization: Bearer \$TOKEN'"
echo "    Stop service    :  launchctl unload ~/Library/LaunchAgents/com.capy.bridge.plist"
echo "    View logs       :  tail -f ~/capy-bridge/logs/server.log"
echo "    Tunnel URL      :  cat /tmp/capy-tunnel-url.txt"
echo ""
echo "  The server will now:"
echo "    - Auto-restart on crash (run-forever.sh)"
echo "    - Auto-start on login (launchd KeepAlive)"
echo "    - Keep tunnel alive during server restarts"
echo "    - Never die unless you POST /shutdown"
echo ""
