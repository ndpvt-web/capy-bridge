#!/bin/bash
cd "$(dirname "$0")"
PORT="${CAPY_BRIDGE_PORT:-7888}"

echo ""
echo "  CAPY BRIDGE STATUS"
echo "  ==================="

# Server
if [[ -f .server.pid ]] && kill -0 $(cat .server.pid) 2>/dev/null; then
  echo "  Server    : RUNNING (PID $(cat .server.pid))"
else
  echo "  Server    : STOPPED"
fi

# Tunnel
if [[ -f .tunnel.pid ]] && kill -0 $(cat .tunnel.pid) 2>/dev/null; then
  echo "  Tunnel    : RUNNING (PID $(cat .tunnel.pid))"
else
  echo "  Tunnel    : STOPPED"
fi

# Tunnel URL
if [[ -f .tunnel-url ]]; then
  echo "  URL       : $(cat .tunnel-url)"
fi

# Token
if [[ -f .token ]]; then
  TOKEN=$(cat .token)
  echo "  Token     : ${TOKEN:0:20}..."
fi

# Health check
if [[ -f .tunnel-url ]]; then
  URL=$(cat .tunnel-url)
  HEALTH=$(curl -s -m 5 "$URL/health" 2>/dev/null || echo "UNREACHABLE")
  echo "  Health    : $HEALTH"
fi

echo ""
