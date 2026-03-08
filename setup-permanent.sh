#!/bin/bash
#
# Capy Bridge - Permanent Setup Script
#
# Fixes ALL the problems:
# 1. Server dies when terminal closes -> launchd auto-restart
# 2. Tunnel dies when server restarts -> separate launchd service
# 3. Mac sleeps and kills everything -> pmset prevents sleep
# 4. Quick tunnel URL changes -> auto-capture and log URL
#
# Run once: bash setup-permanent.sh
# Never worry about restarts again.
#

set -e

# --- Config ---
BRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"
USER_NAME="$(whoami)"
HOME_DIR="$HOME"
NODE_PATH="$(which node)"
CLOUDFLARED_PATH="$(which cloudflared 2>/dev/null || echo '/opt/homebrew/bin/cloudflared')"
PORT="${CAPY_BRIDGE_PORT:-7888}"
LOG_DIR="$HOME_DIR/Library/Logs"
PLIST_DIR="$HOME_DIR/Library/LaunchAgents"

echo ""
echo "  ============================================"
echo "  |  CAPY BRIDGE - PERMANENT SETUP           |"
echo "  ============================================"
echo ""
echo "  Bridge dir  : $BRIDGE_DIR"
echo "  Node        : $NODE_PATH"
echo "  Cloudflared : $CLOUDFLARED_PATH"
echo "  Port        : $PORT"
echo "  User        : $USER_NAME"
echo ""

# --- Verify dependencies ---
if [ ! -f "$NODE_PATH" ]; then
  echo "ERROR: Node.js not found. Install it first: brew install node"
  exit 1
fi

if [ ! -f "$CLOUDFLARED_PATH" ]; then
  echo "WARNING: cloudflared not found at $CLOUDFLARED_PATH"
  echo "Install it: brew install cloudflare/cloudflare/cloudflared"
  echo "Continuing without tunnel setup..."
  SKIP_TUNNEL=1
fi

# --- Create log directory ---
mkdir -p "$LOG_DIR"

# --- Step 1: Unload existing services (clean slate) ---
echo "[1/5] Cleaning up old services..."
for svc in com.capy.bridge com.capy.tunnel com.capy.chrome-watcher com.capy.auto-recovery com.capy.monitor; do
  if launchctl list 2>/dev/null | grep -q "$svc"; then
    echo "  Unloading $svc..."
    launchctl unload "$PLIST_DIR/$svc.plist" 2>/dev/null || true
  fi
done

# Kill any lingering processes
kill -9 $(lsof -ti:$PORT) 2>/dev/null || true
sleep 1

# --- Step 2: Create Node server launchd plist ---
echo "[2/5] Creating server launchd service..."

cat > "$PLIST_DIR/com.capy.bridge.plist" << PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.capy.bridge</string>

    <key>ProgramArguments</key>
    <array>
        <string>${NODE_PATH}</string>
        <string>${BRIDGE_DIR}/server.js</string>
    </array>

    <key>WorkingDirectory</key>
    <string>${BRIDGE_DIR}</string>

    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
        <key>HOME</key>
        <string>${HOME_DIR}</string>
        <key>NODE_ENV</key>
        <string>production</string>
    </dict>

    <key>RunAtLoad</key>
    <true/>

    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>

    <key>StandardOutPath</key>
    <string>${LOG_DIR}/capy-bridge.log</string>
    <key>StandardErrorPath</key>
    <string>${LOG_DIR}/capy-bridge.error.log</string>

    <key>ThrottleInterval</key>
    <integer>5</integer>

    <key>Nice</key>
    <integer>-5</integer>

    <key>ProcessType</key>
    <string>Interactive</string>
</dict>
</plist>
PLIST_EOF

echo "  Created $PLIST_DIR/com.capy.bridge.plist"

# --- Step 3: Create tunnel launchd plist (SEPARATE from server) ---
if [ -z "$SKIP_TUNNEL" ]; then
echo "[3/5] Creating tunnel launchd service..."

# Create a wrapper script that captures the tunnel URL
cat > "$BRIDGE_DIR/tunnel-wrapper.sh" << 'WRAPPER_EOF'
#!/bin/bash
#
# Tunnel wrapper - starts cloudflared and captures the URL
# Writes the URL to a file and registers it with the bridge server
#

PORT="${CAPY_BRIDGE_PORT:-7888}"
LOG_FILE="$HOME/Library/Logs/capy-tunnel.log"
URL_FILE="$HOME/.capy-bridge-tunnel-url"
BRIDGE_TOKEN_FILE="$(dirname "$0")/.env"

# Extract token from .env
TOKEN=""
if [ -f "$BRIDGE_TOKEN_FILE" ]; then
  TOKEN=$(grep "CAPY_BRIDGE_TOKEN=" "$BRIDGE_TOKEN_FILE" | tail -1 | cut -d= -f2)
fi

echo "[$(date)] Starting cloudflared tunnel for localhost:$PORT" >> "$LOG_FILE"

# Start cloudflared and capture the URL from stderr
cloudflared tunnel --url "http://localhost:$PORT" 2>&1 | while IFS= read -r line; do
  echo "$line" >> "$LOG_FILE"

  # Capture the tunnel URL
  if echo "$line" | grep -qo 'https://[a-z0-9-]*\.trycloudflare\.com'; then
    URL=$(echo "$line" | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com')
    echo "$URL" > "$URL_FILE"
    echo "[$(date)] TUNNEL URL: $URL" >> "$LOG_FILE"

    # Register URL with bridge server
    if [ -n "$TOKEN" ]; then
      sleep 2
      curl -s -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
        -d "{\"url\": \"$URL\"}" "http://localhost:$PORT/tunnel-url" >> "$LOG_FILE" 2>&1 || true
    fi

    # Also show via macOS notification
    osascript -e "display notification \"$URL\" with title \"Capy Bridge Tunnel\" sound name \"Glass\"" 2>/dev/null || true
  fi
done
WRAPPER_EOF

chmod +x "$BRIDGE_DIR/tunnel-wrapper.sh"

cat > "$PLIST_DIR/com.capy.tunnel.plist" << PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.capy.tunnel</string>

    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>${BRIDGE_DIR}/tunnel-wrapper.sh</string>
    </array>

    <key>WorkingDirectory</key>
    <string>${BRIDGE_DIR}</string>

    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
        <key>HOME</key>
        <string>${HOME_DIR}</string>
        <key>CAPY_BRIDGE_PORT</key>
        <string>${PORT}</string>
    </dict>

    <key>RunAtLoad</key>
    <true/>

    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>

    <key>StandardOutPath</key>
    <string>${LOG_DIR}/capy-tunnel-launchd.log</string>
    <key>StandardErrorPath</key>
    <string>${LOG_DIR}/capy-tunnel-launchd.error.log</string>

    <key>ThrottleInterval</key>
    <integer>10</integer>
</dict>
</plist>
PLIST_EOF

echo "  Created $PLIST_DIR/com.capy.tunnel.plist"
echo "  Created $BRIDGE_DIR/tunnel-wrapper.sh"
else
  echo "[3/5] Skipping tunnel setup (cloudflared not found)"
fi

# --- Step 4: Prevent macOS sleep ---
echo "[4/5] Configuring macOS power management..."

# Prevent system sleep on AC power
sudo pmset -c sleep 0 2>/dev/null && echo "  System sleep disabled (AC)" || echo "  WARNING: Could not set pmset (need sudo)"
sudo pmset -c disablesleep 1 2>/dev/null || true

# Allow display sleep (saves energy, doesn't affect processes)
sudo pmset -c displaysleep 15 2>/dev/null || true

# Prevent disk sleep
sudo pmset -c disksleep 0 2>/dev/null || true

# Wake for network access
sudo pmset -c womp 1 2>/dev/null || true

# Auto-restart after power failure
sudo pmset -c autorestart 1 2>/dev/null || true

echo "  Power management configured"

# --- Step 5: Load and start services ---
echo "[5/5] Loading services..."

launchctl load "$PLIST_DIR/com.capy.bridge.plist"
echo "  Loaded com.capy.bridge"

if [ -z "$SKIP_TUNNEL" ]; then
  sleep 3  # Wait for server to start first
  launchctl load "$PLIST_DIR/com.capy.tunnel.plist"
  echo "  Loaded com.capy.tunnel"
fi

# Wait for everything to start
sleep 5

# --- Verify ---
echo ""
echo "  ============================================"
echo "  |  VERIFICATION                            |"
echo "  ============================================"
echo ""

# Check server
if curl -s http://localhost:$PORT/health > /dev/null 2>&1; then
  echo "  [OK] Server running on port $PORT"
else
  echo "  [!!] Server NOT responding on port $PORT"
  echo "       Check: tail -f $LOG_DIR/capy-bridge.error.log"
fi

# Check tunnel URL
if [ -z "$SKIP_TUNNEL" ]; then
  sleep 5
  TUNNEL_URL=$(cat "$HOME/.capy-bridge-tunnel-url" 2>/dev/null || echo "")
  if [ -n "$TUNNEL_URL" ]; then
    echo "  [OK] Tunnel URL: $TUNNEL_URL"
  else
    echo "  [..] Tunnel URL not yet captured (wait 10-15 seconds)"
    echo "       Check: cat ~/.capy-bridge-tunnel-url"
  fi
fi

# Check services
echo ""
echo "  Service status:"
launchctl list 2>/dev/null | grep capy | while read -r line; do
  echo "    $line"
done

echo ""
echo "  ============================================"
echo "  |  DONE! Server & tunnel are now permanent |"
echo "  ============================================"
echo ""
echo "  Useful commands:"
echo "    cat ~/.capy-bridge-tunnel-url     # Get current tunnel URL"
echo "    tail -f ~/Library/Logs/capy-bridge.log  # Server logs"
echo "    tail -f ~/Library/Logs/capy-tunnel.log  # Tunnel logs"
echo "    launchctl list | grep capy        # Service status"
echo ""
echo "    launchctl stop com.capy.bridge    # Stop server (auto-restarts)"
echo "    launchctl stop com.capy.tunnel    # Stop tunnel (auto-restarts)"
echo ""
echo "    launchctl unload ~/Library/LaunchAgents/com.capy.bridge.plist  # Fully stop server"
echo "    launchctl unload ~/Library/LaunchAgents/com.capy.tunnel.plist  # Fully stop tunnel"
echo ""
echo "  The server auto-restarts on crash, reboot, and login."
echo "  The tunnel auto-restarts and captures its new URL."
echo "  macOS will NOT sleep while on AC power."
echo ""
