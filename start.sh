#!/bin/bash
cd "$(dirname "$0")"
BRIDGE_DIR="$(pwd)"
PORT="${CAPY_BRIDGE_PORT:-7888}"

# Find node
if [[ -x "$BRIDGE_DIR/bin/node" ]]; then
  NODE="$BRIDGE_DIR/bin/node"
elif command -v node &>/dev/null; then
  NODE=$(command -v node)
else
  echo "[x] Node.js not found"; exit 1
fi

# Find cloudflared
if [[ -x "$BRIDGE_DIR/bin/cloudflared" ]]; then
  CF="$BRIDGE_DIR/bin/cloudflared"
elif command -v cloudflared &>/dev/null; then
  CF=$(command -v cloudflared)
else
  echo "[x] cloudflared not found"; exit 1
fi

# Kill existing processes
lsof -ti:$PORT 2>/dev/null | xargs kill -9 2>/dev/null || true
sleep 1

# Start server
echo "[*] Starting bridge server on port $PORT..."
CAPY_BRIDGE_PORT=$PORT "$NODE" "$BRIDGE_DIR/server.js" > "$BRIDGE_DIR/logs/server.log" 2>&1 &
SERVER_PID=$!
echo $SERVER_PID > "$BRIDGE_DIR/.server.pid"
sleep 2

# Verify server is running
if ! kill -0 $SERVER_PID 2>/dev/null; then
  echo "[x] Server failed to start. Check logs/server.log"
  exit 1
fi
echo "[+] Server running (PID: $SERVER_PID)"

# Start tunnel
echo "[*] Starting Cloudflare tunnel..."
TUNNEL_LOG="$BRIDGE_DIR/logs/tunnel.log"
"$CF" tunnel --url "http://localhost:$PORT" > "$TUNNEL_LOG" 2>&1 &
TUNNEL_PID=$!
echo $TUNNEL_PID > "$BRIDGE_DIR/.tunnel.pid"

# Wait for tunnel URL (up to 20 seconds)
echo "[*] Waiting for tunnel URL..."
TUNNEL_URL=""
for i in $(seq 1 40); do
  sleep 0.5
  TUNNEL_URL=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$TUNNEL_LOG" 2>/dev/null | head -1)
  if [[ -n "$TUNNEL_URL" ]]; then break; fi
done

if [[ -z "$TUNNEL_URL" ]]; then
  echo "[x] Tunnel failed to start. Check logs/tunnel.log"
  exit 1
fi

# Save tunnel URL
echo "$TUNNEL_URL" > "$BRIDGE_DIR/.tunnel-url"
TOKEN=$(cat "$BRIDGE_DIR/.token")

# Register URL with server
curl -s -X POST "http://localhost:$PORT/tunnel-url" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"url\": \"$TUNNEL_URL\"}" > /dev/null 2>&1 || true

echo ""
echo "  ========================================"
echo "  |     CAPY BRIDGE IS RUNNING           |"
echo "  ========================================"
echo ""
echo "  Tunnel URL : $TUNNEL_URL"
echo "  Token      : $TOKEN"
echo "  Server PID : $SERVER_PID"
echo "  Tunnel PID : $TUNNEL_PID"
echo ""
echo "  Test it:"
echo "    curl $TUNNEL_URL/health"
echo ""

# Notify bridge server about the new tunnel URL (triggers auto-callback if configured)
curl -s -X POST "http://localhost:$PORT/tunnel-url" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"url\": \"$TUNNEL_URL\"}" > /dev/null 2>&1 || true

