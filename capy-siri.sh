#!/bin/bash
#
# capy-siri.sh - Bridge between Siri Shortcuts and Capy Voice Agent
#
# This script is called by a Siri Shortcut to execute voice commands
# via the Opus 4.6 computer-use agent.
#
# Usage (from Siri Shortcut's "Run Shell Script" action):
#   bash ~/capy-bridge/capy-siri.sh "open Safari"
#
# Usage (interactive - records your voice):
#   bash ~/capy-bridge/capy-siri.sh
#
# To set up the Siri Shortcut:
#   bash ~/capy-bridge/setup-siri-shortcut.sh
#

BRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"
BRIDGE_PORT="${CAPY_BRIDGE_PORT:-7888}"

# Load token
TOKEN=""
if [ -f "$BRIDGE_DIR/.env" ]; then
  TOKEN=$(grep "CAPY_BRIDGE_TOKEN=" "$BRIDGE_DIR/.env" | tail -1 | cut -d= -f2)
fi

if [ -z "$TOKEN" ]; then
  echo "Error: No CAPY_BRIDGE_TOKEN found"
  exit 1
fi

COMMAND="$*"

# If no command provided, record voice
if [ -z "$COMMAND" ]; then
  say -v Samantha -r 220 "What should I do?"

  # Record with sox
  AUDIO_FILE="/tmp/capy-siri-cmd.wav"
  sox -d -t wav -r 16000 -c 1 -b 16 "$AUDIO_FILE" \
    silence 1 0.1 2% 1 2.0 2% trim 0 15 2>/dev/null

  # Transcribe
  WHISPER=$(which whisper-cli 2>/dev/null || which whisper-cpp 2>/dev/null)
  MODEL="$HOME/.capy-voice/ggml-base.en.bin"

  if [ -n "$WHISPER" ] && [ -f "$MODEL" ]; then
    COMMAND=$("$WHISPER" -m "$MODEL" -f "$AUDIO_FILE" --prompt "Hey Capy," -np -nt 2>/dev/null | sed 's/\[.*\]//g' | xargs)
  else
    # Cloud fallback
    COMMAND=$(curl -s -X POST \
      -H "Authorization: Bearer cc00f875633a4dca884e24f5ab6e0106" \
      -F "file=@$AUDIO_FILE" \
      -F "model=whisper-1" \
      -F "prompt=Hey Capy," \
      "https://ai-gateway.happycapy.ai/api/v1/openai/v1/audio/transcriptions" \
      | python3 -c "import json,sys; print(json.load(sys.stdin).get('text',''))" 2>/dev/null)
  fi

  rm -f "$AUDIO_FILE"

  if [ -z "$COMMAND" ]; then
    say -v Samantha "I didn't catch that."
    echo "No command detected"
    exit 1
  fi
fi

echo "Command: $COMMAND"
say -v Samantha -r 220 "On it"

# Send to capy-bridge agent
RESULT=$(curl -s -X POST "http://localhost:$BRIDGE_PORT/voice/command" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"command\": \"$(echo "$COMMAND" | sed 's/"/\\"/g')\", \"maxIterations\": 20}" \
  --max-time 300)

# Parse result
SUCCESS=$(echo "$RESULT" | python3 -c "import json,sys; r=json.load(sys.stdin); print('yes' if r.get('success') else 'no')" 2>/dev/null)
FINAL_TEXT=$(echo "$RESULT" | python3 -c "import json,sys; r=json.load(sys.stdin); print(r.get('finalText','') or r.get('error','Task complete'))" 2>/dev/null)

if [ "$SUCCESS" = "yes" ]; then
  if [ -n "$FINAL_TEXT" ]; then
    echo "$FINAL_TEXT"
    say -v Samantha -r 200 "$(echo "$FINAL_TEXT" | head -c 200)"
  else
    echo "Done"
    say -v Samantha "Done"
  fi
else
  ERROR=$(echo "$RESULT" | python3 -c "import json,sys; print(json.load(sys.stdin).get('error','Something went wrong'))" 2>/dev/null)
  echo "Error: $ERROR"
  say -v Samantha "Problem: $(echo "$ERROR" | head -c 100)"
fi
