#!/bin/bash
#
# Capy Voice - Setup Script
#
# Installs everything needed for the "Hey Capy" voice assistant:
# 1. sox (audio recording with voice activity detection)
# 2. whisper-cpp + model (optional: local free transcription)
# 3. launchd service (always-on background daemon)
#
# Run once: bash setup-voice.sh
#

set -e

BRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"
HOME_DIR="$HOME"
NODE_PATH="$(which node)"
PLIST_DIR="$HOME_DIR/Library/LaunchAgents"
LOG_DIR="$HOME_DIR/Library/Logs"
MODEL_DIR="$HOME_DIR/.capy-voice"

echo ""
echo "  =========================================="
echo "  |   CAPY VOICE - SETUP                   |"
echo "  =========================================="
echo ""

# --- Step 1: Install sox ---
echo "[1/4] Checking sox..."
if which sox > /dev/null 2>&1; then
  echo "  sox already installed: $(which sox)"
else
  echo "  Installing sox..."
  brew install sox
  echo "  sox installed"
fi

# --- Step 2: Install whisper-cpp (optional but recommended) ---
echo ""
echo "[2/4] Setting up local whisper-cpp (free, no API costs)..."
if which whisper-cpp > /dev/null 2>&1 || which whisper > /dev/null 2>&1; then
  echo "  whisper-cpp already installed"
else
  echo "  Installing whisper-cpp..."
  brew install whisper-cpp 2>/dev/null || {
    echo "  WARNING: Could not install whisper-cpp via brew"
    echo "  Will use Whisper API (cloud) as fallback"
  }
fi

# Download model
mkdir -p "$MODEL_DIR"
if ls "$MODEL_DIR"/ggml-*.bin 1>/dev/null 2>&1; then
  echo "  Model already exists in $MODEL_DIR"
elif ls /opt/homebrew/share/whisper-cpp/models/ggml-*.bin 1>/dev/null 2>&1; then
  echo "  Using model from homebrew: /opt/homebrew/share/whisper-cpp/models/"
else
  echo "  Downloading whisper base.en model (~142MB)..."
  MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin"
  curl -L --progress-bar -o "$MODEL_DIR/ggml-base.en.bin" "$MODEL_URL" 2>&1 || {
    echo "  WARNING: Model download failed. Will use Whisper API instead."
  }
  if [ -f "$MODEL_DIR/ggml-base.en.bin" ]; then
    echo "  Model saved to $MODEL_DIR/ggml-base.en.bin"
  fi
fi

# --- Step 3: Load token from .env ---
echo ""
echo "[3/4] Loading configuration..."
TOKEN=""
if [ -f "$BRIDGE_DIR/.env" ]; then
  TOKEN=$(grep "CAPY_BRIDGE_TOKEN=" "$BRIDGE_DIR/.env" | tail -1 | cut -d= -f2)
fi

if [ -z "$TOKEN" ]; then
  echo "  WARNING: No CAPY_BRIDGE_TOKEN found in .env"
  echo "  The voice daemon needs this to talk to capy-bridge server"
fi

echo "  Bridge dir : $BRIDGE_DIR"
echo "  Token      : ${TOKEN:0:20}..."

# --- Step 4: Create launchd service ---
echo ""
echo "[4/4] Creating launchd service..."

# Unload existing
if launchctl list 2>/dev/null | grep -q "com.capy.voice"; then
  echo "  Unloading existing service..."
  launchctl unload "$PLIST_DIR/com.capy.voice.plist" 2>/dev/null || true
fi

mkdir -p "$PLIST_DIR"
mkdir -p "$LOG_DIR"

cat > "$PLIST_DIR/com.capy.voice.plist" << PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.capy.voice</string>

    <key>ProgramArguments</key>
    <array>
        <string>${NODE_PATH}</string>
        <string>${BRIDGE_DIR}/capy-voice.js</string>
    </array>

    <key>WorkingDirectory</key>
    <string>${BRIDGE_DIR}</string>

    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
        <key>HOME</key>
        <string>${HOME_DIR}</string>
        <key>CAPY_BRIDGE_TOKEN</key>
        <string>${TOKEN}</string>
        <key>AI_GATEWAY_KEY</key>
        <string>cc00f875633a4dca884e24f5ab6e0106</string>
    </dict>

    <key>RunAtLoad</key>
    <true/>

    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>

    <key>StandardOutPath</key>
    <string>${LOG_DIR}/capy-voice.log</string>
    <key>StandardErrorPath</key>
    <string>${LOG_DIR}/capy-voice.error.log</string>

    <key>ThrottleInterval</key>
    <integer>5</integer>
</dict>
</plist>
PLIST_EOF

echo "  Created $PLIST_DIR/com.capy.voice.plist"

# --- IMPORTANT: Microphone permission ---
echo ""
echo "  =========================================="
echo "  |   IMPORTANT: MICROPHONE PERMISSION     |"
echo "  =========================================="
echo ""
echo "  Before starting, grant microphone access to Terminal:"
echo ""
echo "  System Settings > Privacy & Security > Microphone"
echo "  -> Enable Terminal.app (or iTerm2)"
echo ""
echo "  Without this, sox cannot record audio."
echo ""

read -p "  Have you granted microphone permission? (y/N) " -n 1 -r
echo ""

if [[ $REPLY =~ ^[Yy]$ ]]; then
  echo ""
  echo "  Starting Capy Voice daemon..."
  launchctl load "$PLIST_DIR/com.capy.voice.plist"
  sleep 2

  if launchctl list 2>/dev/null | grep -q "com.capy.voice"; then
    echo "  Service loaded successfully!"
  fi
else
  echo ""
  echo "  Skipping service start. When ready, run:"
  echo "    launchctl load $PLIST_DIR/com.capy.voice.plist"
fi

echo ""
echo "  =========================================="
echo "  |   SETUP COMPLETE                       |"
echo "  =========================================="
echo ""
echo "  Capy Voice is now installed!"
echo ""
echo "  Quick start (manual):"
echo "    cd $BRIDGE_DIR && node capy-voice.js"
echo ""
echo "  As daemon (auto-start on login):"
echo "    launchctl load ~/Library/LaunchAgents/com.capy.voice.plist"
echo ""
echo "  Commands:"
echo "    tail -f ~/Library/Logs/capy-voice.log     # Watch logs"
echo "    launchctl stop com.capy.voice              # Stop (auto-restarts)"
echo "    launchctl unload ~/Library/LaunchAgents/com.capy.voice.plist  # Fully stop"
echo ""
echo "  Say 'Hey Capy' and tell it what to do!"
echo ""
