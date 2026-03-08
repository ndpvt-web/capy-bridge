#!/bin/bash
#
# CapyClaw Setup Script
# Sets up 24/7 Instagram manager on macOS with:
# - launchd services (auto-start, auto-restart)
# - Chrome watcher (keeps Chrome alive)
# - Health monitoring + auto-recovery
# - Sleep prevention
# - Log rotation
#
# Usage: bash setup-capyclaw.sh
#

set -e

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

echo ""
echo -e "${BLUE}╔══════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║         CapyClaw Setup Script            ║${NC}"
echo -e "${BLUE}║    24/7 Instagram Manager for macOS      ║${NC}"
echo -e "${BLUE}╚══════════════════════════════════════════╝${NC}"
echo ""

# --- Detect paths ---
BRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"
NODE_PATH=$(which node 2>/dev/null || echo "/usr/local/bin/node")
USERNAME=$(whoami)
USER_ID=$(id -u)
LAUNCH_AGENTS="$HOME/Library/LaunchAgents"
LOGS_DIR="$HOME/Library/Logs"
SCRIPTS_DIR="$BRIDGE_DIR/scripts"
DATA_DIR="$HOME/.capy-bridge/data"

echo -e "${YELLOW}Detected configuration:${NC}"
echo "  Bridge directory : $BRIDGE_DIR"
echo "  Node.js path     : $NODE_PATH"
echo "  Username         : $USERNAME"
echo "  LaunchAgents dir : $LAUNCH_AGENTS"
echo ""

# --- Verify prerequisites ---
echo -e "${BLUE}[1/7] Checking prerequisites...${NC}"

if [ ! -f "$NODE_PATH" ]; then
  echo -e "${RED}Node.js not found at $NODE_PATH${NC}"
  echo "Install with: brew install node"
  exit 1
fi
echo -e "  ${GREEN}Node.js found at $NODE_PATH${NC}"

if [ ! -f "$BRIDGE_DIR/server.js" ]; then
  echo -e "${RED}server.js not found in $BRIDGE_DIR${NC}"
  exit 1
fi
echo -e "  ${GREEN}server.js found${NC}"

if [ ! -f "$BRIDGE_DIR/package.json" ]; then
  echo -e "${RED}package.json not found${NC}"
  exit 1
fi
echo -e "  ${GREEN}package.json found${NC}"

# Check if npm deps installed
if [ ! -d "$BRIDGE_DIR/node_modules" ]; then
  echo -e "  ${YELLOW}Installing npm dependencies...${NC}"
  cd "$BRIDGE_DIR" && npm install
fi
echo -e "  ${GREEN}Dependencies installed${NC}"

# --- Create directories ---
echo ""
echo -e "${BLUE}[2/7] Creating directories...${NC}"

mkdir -p "$LAUNCH_AGENTS"
mkdir -p "$LOGS_DIR"
mkdir -p "$SCRIPTS_DIR"
mkdir -p "$DATA_DIR"
mkdir -p "$HOME/.capy-bridge/profiles"

echo -e "  ${GREEN}All directories created${NC}"

# --- Create monitoring scripts ---
echo ""
echo -e "${BLUE}[3/7] Creating monitoring scripts...${NC}"

# Health monitor script
cat > "$SCRIPTS_DIR/monitor.sh" << 'MONITOR_EOF'
#!/bin/bash
# Health monitor - checks bridge server every run
LOG="$HOME/Library/Logs/capy-monitor.log"

check_bridge() {
  response=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 http://localhost:7888/health 2>/dev/null)
  if [ "$response" != "200" ]; then
    echo "[$(date)] Bridge unhealthy (HTTP $response) - restarting..." >> "$LOG"
    launchctl kickstart -k gui/$(id -u)/com.capy.bridge 2>/dev/null
    return 1
  fi
  return 0
}

check_chrome() {
  if ! pgrep -x "Google Chrome" > /dev/null 2>&1; then
    echo "[$(date)] Chrome not running - starting..." >> "$LOG"
    open -a "Google Chrome" --args --restore-last-session
    return 1
  fi
  return 0
}

check_extension() {
  ext_status=$(curl -s --max-time 5 http://localhost:7888/chrome/status 2>/dev/null | grep -o '"connected":true')
  if [ -z "$ext_status" ]; then
    echo "[$(date)] Chrome extension not connected" >> "$LOG"
    return 1
  fi
  return 0
}

# Run checks
echo "[$(date)] Health check running..." >> "$LOG"
check_bridge
check_chrome
check_extension
echo "[$(date)] Health check complete" >> "$LOG"
MONITOR_EOF
chmod +x "$SCRIPTS_DIR/monitor.sh"
echo -e "  ${GREEN}monitor.sh created${NC}"

# Chrome watcher script
cat > "$SCRIPTS_DIR/watch-chrome.sh" << 'CHROME_EOF'
#!/bin/bash
# Chrome watcher - keeps Chrome running
LOG="$HOME/Library/Logs/chrome-watcher.log"

while true; do
  if ! pgrep -x "Google Chrome" > /dev/null 2>&1; then
    echo "[$(date)] Chrome is not running. Starting..." >> "$LOG"
    open -a "Google Chrome" --args --restore-last-session
    sleep 10
  fi
  sleep 60
done
CHROME_EOF
chmod +x "$SCRIPTS_DIR/watch-chrome.sh"
echo -e "  ${GREEN}watch-chrome.sh created${NC}"

# Auto-recovery script
cat > "$SCRIPTS_DIR/auto-recovery.sh" << 'RECOVERY_EOF'
#!/bin/bash
# Auto-recovery - deep health check with retry logic
LOG="$HOME/Library/Logs/capy-recovery.log"
MAX_RETRIES=3

recover_service() {
  local service=$1
  local retries=0

  while [ $retries -lt $MAX_RETRIES ]; do
    launchctl kickstart -k gui/$(id -u)/$service 2>/dev/null
    sleep 5

    # Check if service is running
    if launchctl list | grep -q "$service"; then
      echo "[$(date)] $service recovered (attempt $((retries+1)))" >> "$LOG"
      return 0
    fi

    retries=$((retries + 1))
    sleep 5
  done

  echo "[$(date)] CRITICAL: $service failed to recover after $MAX_RETRIES attempts" >> "$LOG"
  osascript -e "display notification \"$service failed to recover\" with title \"CapyClaw Alert\"" 2>/dev/null
  return 1
}

# Deep health check
echo "[$(date)] Auto-recovery check..." >> "$LOG"

# Check bridge
response=$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 http://localhost:7888/health 2>/dev/null)
if [ "$response" != "200" ]; then
  echo "[$(date)] Bridge down (HTTP $response) - recovering..." >> "$LOG"
  recover_service "com.capy.bridge"
fi

# Check network
if ! ping -c 1 -W 5 1.1.1.1 > /dev/null 2>&1; then
  echo "[$(date)] Network appears down - waiting..." >> "$LOG"
fi

echo "[$(date)] Auto-recovery check complete" >> "$LOG"
RECOVERY_EOF
chmod +x "$SCRIPTS_DIR/auto-recovery.sh"
echo -e "  ${GREEN}auto-recovery.sh created${NC}"

# --- Create launchd services ---
echo ""
echo -e "${BLUE}[4/7] Creating launchd services...${NC}"

# 1. Bridge server
cat > "$LAUNCH_AGENTS/com.capy.bridge.plist" << EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.capy.bridge</string>
    <key>ProgramArguments</key>
    <array>
        <string>$NODE_PATH</string>
        <string>$BRIDGE_DIR/server.js</string>
    </array>
    <key>WorkingDirectory</key>
    <string>$BRIDGE_DIR</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>NODE_ENV</key>
        <string>production</string>
        <key>PATH</key>
        <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
        <key>NetworkState</key>
        <true/>
    </dict>
    <key>StandardOutPath</key>
    <string>$LOGS_DIR/capy-bridge.log</string>
    <key>StandardErrorPath</key>
    <string>$LOGS_DIR/capy-bridge.error.log</string>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>Nice</key>
    <integer>-5</integer>
    <key>SoftResourceLimits</key>
    <dict>
        <key>NumberOfFiles</key>
        <integer>4096</integer>
    </dict>
</dict>
</plist>
EOF
echo -e "  ${GREEN}com.capy.bridge.plist created${NC}"

# 2. Health monitor (every 2 minutes)
cat > "$LAUNCH_AGENTS/com.capy.monitor.plist" << EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.capy.monitor</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>$SCRIPTS_DIR/monitor.sh</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>StartInterval</key>
    <integer>120</integer>
    <key>StandardOutPath</key>
    <string>$LOGS_DIR/capy-monitor.log</string>
    <key>StandardErrorPath</key>
    <string>$LOGS_DIR/capy-monitor.error.log</string>
</dict>
</plist>
EOF
echo -e "  ${GREEN}com.capy.monitor.plist created${NC}"

# 3. Chrome watcher (continuous)
cat > "$LAUNCH_AGENTS/com.capy.chrome-watcher.plist" << EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.capy.chrome-watcher</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>$SCRIPTS_DIR/watch-chrome.sh</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>$LOGS_DIR/chrome-watcher.log</string>
    <key>StandardErrorPath</key>
    <string>$LOGS_DIR/chrome-watcher.error.log</string>
</dict>
</plist>
EOF
echo -e "  ${GREEN}com.capy.chrome-watcher.plist created${NC}"

# 4. Auto-recovery (every 5 minutes)
cat > "$LAUNCH_AGENTS/com.capy.auto-recovery.plist" << EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.capy.auto-recovery</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>$SCRIPTS_DIR/auto-recovery.sh</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>StartInterval</key>
    <integer>300</integer>
    <key>StandardOutPath</key>
    <string>$LOGS_DIR/capy-recovery.log</string>
    <key>StandardErrorPath</key>
    <string>$LOGS_DIR/capy-recovery.error.log</string>
</dict>
</plist>
EOF
echo -e "  ${GREEN}com.capy.auto-recovery.plist created${NC}"

# --- Configure macOS sleep prevention ---
echo ""
echo -e "${BLUE}[5/7] Configuring macOS sleep prevention...${NC}"

echo -e "  ${YELLOW}The following commands require sudo to prevent Mac from sleeping:${NC}"
echo "    sudo pmset -c sleep 0"
echo "    sudo pmset -c disablesleep 1"
echo "    sudo pmset -c displaysleep 10"
echo "    sudo pmset -c disksleep 0"
echo "    sudo pmset -c womp 1"
echo "    sudo pmset -c autorestart 1"
echo ""
read -p "  Apply sleep prevention settings? (y/n) " -n 1 -r
echo ""
if [[ $REPLY =~ ^[Yy]$ ]]; then
  sudo pmset -c sleep 0
  sudo pmset -c disablesleep 1
  sudo pmset -c displaysleep 10
  sudo pmset -c disksleep 0
  sudo pmset -c womp 1
  sudo pmset -c autorestart 1
  echo -e "  ${GREEN}Sleep prevention configured${NC}"
else
  echo -e "  ${YELLOW}Skipped (run manually later if needed)${NC}"
fi

# --- Load services ---
echo ""
echo -e "${BLUE}[6/7] Loading launchd services...${NC}"

# Unload existing services first (ignore errors)
for svc in com.capy.bridge com.capy.monitor com.capy.chrome-watcher com.capy.auto-recovery; do
  launchctl unload "$LAUNCH_AGENTS/$svc.plist" 2>/dev/null || true
done

# Load all services
for svc in com.capy.bridge com.capy.monitor com.capy.chrome-watcher com.capy.auto-recovery; do
  launchctl load "$LAUNCH_AGENTS/$svc.plist"
  echo -e "  ${GREEN}Loaded $svc${NC}"
done

# --- Verify ---
echo ""
echo -e "${BLUE}[7/7] Verifying installation...${NC}"
sleep 3

# Check bridge
bridge_status=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 http://localhost:7888/health 2>/dev/null)
if [ "$bridge_status" = "200" ]; then
  echo -e "  ${GREEN}Bridge server: Running (HTTP 200)${NC}"
else
  echo -e "  ${YELLOW}Bridge server: Starting... (HTTP $bridge_status)${NC}"
  echo "  (May take a few seconds to fully start)"
fi

# Check Chrome
if pgrep -x "Google Chrome" > /dev/null 2>&1; then
  echo -e "  ${GREEN}Chrome: Running${NC}"
else
  echo -e "  ${YELLOW}Chrome: Not running (will be started by watcher)${NC}"
fi

# Check launchd services
echo ""
echo "  Loaded services:"
launchctl list | grep -E "capy" | while read line; do
  echo -e "    ${GREEN}$line${NC}"
done

# --- Done ---
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║    CapyClaw Setup Complete!              ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════╝${NC}"
echo ""
echo "Services installed:"
echo "  - com.capy.bridge         (main server)"
echo "  - com.capy.monitor        (health checks every 2min)"
echo "  - com.capy.chrome-watcher (keeps Chrome alive)"
echo "  - com.capy.auto-recovery  (recovery every 5min)"
echo ""
echo "Management commands:"
echo "  Status:   launchctl list | grep capy"
echo "  Logs:     tail -f ~/Library/Logs/capy-bridge.log"
echo "  Restart:  launchctl kickstart -k gui/$USER_ID/com.capy.bridge"
echo "  Stop:     launchctl stop com.capy.bridge"
echo ""
echo "API endpoints:"
echo "  Health:     http://localhost:7888/health"
echo "  Tasks:      http://localhost:7888/claw/tasks/list"
echo "  Accounts:   http://localhost:7888/claw/accounts/list"
echo "  Stats:      http://localhost:7888/claw/stats"
echo "  Dashboard:  http://localhost:7888/dashboard"
echo ""
echo "Next steps:"
echo "  1. Ensure Chrome extension is loaded"
echo "  2. Set up persistent Cloudflare tunnel (see docs)"
echo "  3. Add accounts via /claw/accounts/add"
echo "  4. Create schedules via /claw/schedules/create"
echo ""