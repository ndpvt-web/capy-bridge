#!/bin/bash
cd "$(dirname "$0")"
echo "[*] Stopping capy-bridge..."

if [[ -f .server.pid ]]; then
  kill $(cat .server.pid) 2>/dev/null && echo "[+] Server stopped" || echo "[!] Server not running"
  rm -f .server.pid
fi

if [[ -f .tunnel.pid ]]; then
  kill $(cat .tunnel.pid) 2>/dev/null && echo "[+] Tunnel stopped" || echo "[!] Tunnel not running"
  rm -f .tunnel.pid
fi

# Cleanup port
PORT="${CAPY_BRIDGE_PORT:-7888}"
lsof -ti:$PORT 2>/dev/null | xargs kill -9 2>/dev/null || true

echo "[+] All stopped."
