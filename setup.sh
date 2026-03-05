#!/bin/bash
set -e

echo ""
echo "  ====================================="
echo "  |     CAPY BRIDGE - SETUP           |"
echo "  ====================================="
echo ""

BRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"
CAPY_HOME="$HOME/.capy-bridge"
PLIST_NAME="com.capy.bridge"
PLIST_PATH="$HOME/Library/LaunchAgents/${PLIST_NAME}.plist"

# --- Step 1: Check Node.js ---
echo "[1/6] Checking Node.js..."
if ! command -v node &> /dev/null; then
  echo "  Node.js not found. Installing via Homebrew..."
  if ! command -v brew &> /dev/null; then
    echo "  Installing Homebrew first..."
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  fi
  brew install node
fi
NODE_VERSION=$(node -v)
echo "  Node.js $NODE_VERSION found."

# --- Step 2: Install npm dependencies ---
echo ""
echo "[2/6] Installing dependencies..."
cd "$BRIDGE_DIR"
npm install
echo "  Dependencies installed."

# --- Step 3: Install Playwright browser ---
echo ""
echo "[3/6] Installing Playwright Chromium..."
npx playwright install chromium
echo "  Playwright Chromium installed."

# --- Step 4: Install Cloudflare Tunnel ---
echo ""
echo "[4/6] Setting up Cloudflare Tunnel (cloudflared)..."
if ! command -v cloudflared &> /dev/null; then
  echo "  Installing cloudflared via Homebrew..."
  brew install cloudflared
fi
CLOUDFLARED_VERSION=$(cloudflared --version 2>&1 | head -1)
echo "  $CLOUDFLARED_VERSION"

# --- Step 5: Create directories ---
echo ""
echo "[5/6] Creating directories..."
mkdir -p "$CAPY_HOME/screenshots"
mkdir -p "$CAPY_HOME/logs"
mkdir -p "$HOME/Library/LaunchAgents"
echo "  Directories created."

# --- Step 6: Generate Chrome extension icons ---
echo ""
echo "[6/6] Setting up Chrome extension..."
cd "$BRIDGE_DIR/chrome-extension"

# Create simple PNG icons using Python (available on macOS)
python3 -c "
import struct, zlib

def create_png(size, filename):
    # Create a simple solid-color PNG
    def chunk(chunk_type, data):
        c = chunk_type + data
        return struct.pack('>I', len(data)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)

    # Purple color (#6C63FF)
    raw_data = b''
    for y in range(size):
        raw_data += b'\x00'  # filter byte
        for x in range(size):
            # Simple rounded rect effect
            dx = abs(x - size//2) / (size//2)
            dy = abs(y - size//2) / (size//2)
            if max(dx, dy) < 0.85:
                raw_data += bytes([108, 99, 255, 255])  # #6C63FF
            else:
                raw_data += bytes([0, 0, 0, 0])  # transparent

    signature = bytes([137, 80, 78, 71, 13, 10, 26, 10])
    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    png = signature
    png += chunk(b'IHDR', ihdr)
    png += chunk(b'IDAT', zlib.compress(raw_data))
    png += chunk(b'IEND', b'')

    with open(filename, 'wb') as f:
        f.write(png)

for s in [16, 48, 128]:
    create_png(s, f'icon{s}.png')
    print(f'  Created icon{s}.png')
" 2>/dev/null || echo "  Icons: please add icon16.png, icon48.png, icon128.png manually"

# --- Generate initial token ---
cd "$BRIDGE_DIR"
if [ ! -f .env ]; then
  echo ""
  echo "  Generating auth token..."
  node -e "
    const crypto = require('crypto');
    const token = 'capy_' + crypto.randomBytes(32).toString('hex');
    require('fs').writeFileSync('.env', 'CAPY_BRIDGE_TOKEN=' + token + '\n');
    console.log('');
    console.log('  =========================================');
    console.log('  YOUR BRIDGE TOKEN (save this!):');
    console.log('  ' + token);
    console.log('  =========================================');
    console.log('');
  "
fi

# --- Setup launchd for auto-start ---
echo ""
echo "  Setting up auto-start on boot..."

cat > "$PLIST_PATH" << PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_NAME}</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(which node)</string>
    <string>${BRIDGE_DIR}/server.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${BRIDGE_DIR}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${CAPY_HOME}/logs/bridge.log</string>
  <key>StandardErrorPath</key>
  <string>${CAPY_HOME}/logs/bridge-error.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
  </dict>
</dict>
</plist>
PLIST

launchctl unload "$PLIST_PATH" 2>/dev/null || true
launchctl load "$PLIST_PATH"
echo "  Auto-start configured. Bridge will start on boot."

echo ""
echo "  ====================================="
echo "  |          SETUP COMPLETE!          |"
echo "  ====================================="
echo ""
echo "  Next steps:"
echo ""
echo "  1. START THE BRIDGE (already running if launchd loaded):"
echo "     node server.js"
echo ""
echo "  2. START THE TUNNEL (run in a separate terminal):"
echo "     cloudflared tunnel --url http://localhost:7888"
echo ""
echo "     Copy the https://...trycloudflare.com URL it shows."
echo ""
echo "  3. LOAD THE CHROME EXTENSION:"
echo "     - Open Chrome -> chrome://extensions/"
echo "     - Enable 'Developer mode' (top right)"
echo "     - Click 'Load unpacked'"
echo "     - Select: $BRIDGE_DIR/chrome-extension/"
echo ""
echo "  4. GO TO HAPPYCAPY and tell me:"
echo "     - Your tunnel URL (https://...trycloudflare.com)"
echo "     - Your token (from .env file)"
echo ""
echo "  That's it! I can now control your Mac."
echo ""
