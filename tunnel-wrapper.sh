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
