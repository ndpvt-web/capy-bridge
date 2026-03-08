#!/bin/bash
# ============================================================
# capy-forever.sh — Immortal Capy Bridge Process Manager
# ============================================================
# Manages both the Node server and Cloudflare tunnel as
# independent processes with auto-restart on crash.
#
# Usage:
#   ./capy-forever.sh              # Start server + tunnel
#   ./capy-forever.sh --no-tunnel  # Server only (you manage tunnel)
#   ./capy-forever.sh stop         # Stop everything
#   ./capy-forever.sh status       # Show status
#   ./capy-forever.sh logs         # Tail server logs
# ============================================================

CAPY_DIR="/Users/nivesh/capy-bridge"
PIDFILE="/tmp/capy-forever.pid"
SERVER_PIDFILE="/tmp/capy-server.pid"
TUNNEL_PIDFILE="/tmp/capy-tunnel.pid"
SERVER_LOG="/tmp/capy-server.log"
TUNNEL_LOG="/tmp/capy-tunnel.log"
TUNNEL_URL_FILE="/tmp/capy-tunnel-url.txt"
MAX_LOG_SIZE=5242880  # 5MB before rotation
PORT=7888

# --- Colors ---
RED='\033[0;31m'
GRN='\033[0;32m'
YLW='\033[1;33m'
CYN='\033[0;36m'
NC='\033[0m'

log() { echo -e "${CYN}[Capy $(date +%H:%M:%S)]${NC} $1"; }
log_server() { echo -e "${GRN}[Server $(date +%H:%M:%S)]${NC} $1"; }
log_tunnel() { echo -e "${YLW}[Tunnel $(date +%H:%M:%S)]${NC} $1"; }
log_error() { echo -e "${RED}[ERROR $(date +%H:%M:%S)]${NC} $1"; }

# --- Log rotation ---
rotate_log() {
  local logfile="$1"
  if [ -f "$logfile" ] && [ "$(stat -f%z "$logfile" 2>/dev/null || echo 0)" -gt "$MAX_LOG_SIZE" ]; then
    mv "$logfile" "${logfile}.old"
    log "Rotated $logfile"
  fi
}

# --- Stop command ---
if [ "$1" = "stop" ]; then
  if [ -f "$PIDFILE" ]; then
    MAIN_PID=$(cat "$PIDFILE")
    log "Stopping capy-forever (PID $MAIN_PID)..."
    # Kill the main process group
    kill -- -"$MAIN_PID" 2>/dev/null || kill "$MAIN_PID" 2>/dev/null
    # Also kill tracked children
    [ -f "$SERVER_PIDFILE" ] && kill "$(cat $SERVER_PIDFILE)" 2>/dev/null
    [ -f "$TUNNEL_PIDFILE" ] && kill "$(cat $TUNNEL_PIDFILE)" 2>/dev/null
    # Kill any remaining on port
    lsof -ti:$PORT | xargs kill -9 2>/dev/null
    # Cleanup PID files
    rm -f "$PIDFILE" "$SERVER_PIDFILE" "$TUNNEL_PIDFILE"
    log "Stopped."
  else
    log "Not running."
    # Still clean up orphans
    lsof -ti:$PORT | xargs kill -9 2>/dev/null
  fi
  exit 0
fi

# --- Status command ---
if [ "$1" = "status" ]; then
  echo ""
  if [ -f "$PIDFILE" ] && kill -0 "$(cat $PIDFILE)" 2>/dev/null; then
    log "Manager: ${GRN}RUNNING${NC} (PID $(cat $PIDFILE))"
  else
    log "Manager: ${RED}STOPPED${NC}"
  fi
  if [ -f "$SERVER_PIDFILE" ] && kill -0 "$(cat $SERVER_PIDFILE)" 2>/dev/null; then
    log_server "${GRN}RUNNING${NC} (PID $(cat $SERVER_PIDFILE))"
  else
    log_server "${RED}STOPPED${NC}"
  fi
  if [ -f "$TUNNEL_PIDFILE" ] && kill -0 "$(cat $TUNNEL_PIDFILE)" 2>/dev/null; then
    log_tunnel "${GRN}RUNNING${NC} (PID $(cat $TUNNEL_PIDFILE))"
    if [ -f "$TUNNEL_URL_FILE" ]; then
      log_tunnel "URL: $(cat $TUNNEL_URL_FILE)"
    fi
  else
    log_tunnel "${RED}STOPPED${NC}"
  fi
  echo ""
  exit 0
fi

# --- Logs command ---
if [ "$1" = "logs" ]; then
  tail -f "$SERVER_LOG" "$TUNNEL_LOG" 2>/dev/null
  exit 0
fi

# --- Single instance check ---
if [ -f "$PIDFILE" ] && kill -0 "$(cat $PIDFILE)" 2>/dev/null; then
  log_error "Already running (PID $(cat $PIDFILE)). Run './capy-forever.sh stop' first."
  exit 1
fi

# --- Kill any orphan processes on port ---
ORPHANS=$(lsof -ti:$PORT 2>/dev/null)
if [ -n "$ORPHANS" ]; then
  log "Killing orphan processes on port $PORT: $ORPHANS"
  echo "$ORPHANS" | xargs kill -9 2>/dev/null
  sleep 1
fi

# --- Write PID file ---
echo $$ > "$PIDFILE"

# --- Cleanup on exit ---
cleanup() {
  log "Shutting down gracefully..."
  # Kill server
  if [ -f "$SERVER_PIDFILE" ]; then
    kill "$(cat $SERVER_PIDFILE)" 2>/dev/null
    rm -f "$SERVER_PIDFILE"
  fi
  # Kill tunnel
  if [ -f "$TUNNEL_PIDFILE" ]; then
    kill "$(cat $TUNNEL_PIDFILE)" 2>/dev/null
    rm -f "$TUNNEL_PIDFILE"
  fi
  # Kill any remaining children
  jobs -p | xargs kill 2>/dev/null
  lsof -ti:$PORT | xargs kill -9 2>/dev/null
  rm -f "$PIDFILE"
  log "Goodbye."
  exit 0
}
trap cleanup SIGINT SIGTERM EXIT

# ============================================================
# SERVER LOOP — Auto-restarts node server on crash
# ============================================================
server_loop() {
  local CRASH_COUNT=0
  local LAST_CRASH=0

  while true; do
    rotate_log "$SERVER_LOG"

    # Clear port before starting
    lsof -ti:$PORT | xargs kill -9 2>/dev/null
    sleep 0.5

    log_server "Starting node server.js..."
    cd "$CAPY_DIR"
    node server.js >> "$SERVER_LOG" 2>&1 &
    local SPID=$!
    echo "$SPID" > "$SERVER_PIDFILE"
    log_server "Started (PID $SPID)"

    # Wait for server to exit
    wait $SPID
    local EXIT_CODE=$?

    NOW=$(date +%s)
    # Track rapid crashes (within 10 seconds)
    if [ $((NOW - LAST_CRASH)) -lt 10 ]; then
      CRASH_COUNT=$((CRASH_COUNT + 1))
    else
      CRASH_COUNT=1
    fi
    LAST_CRASH=$NOW

    if [ $EXIT_CODE -eq 0 ]; then
      log_server "Exited cleanly (code 0). Restarting in 1s..."
      CRASH_COUNT=0
      sleep 1
    elif [ $CRASH_COUNT -ge 5 ]; then
      log_error "Server crashed $CRASH_COUNT times rapidly. Backing off 30s..."
      sleep 30
      CRASH_COUNT=0
    else
      log_server "Crashed (code $EXIT_CODE). Restart #$CRASH_COUNT in 2s..."
      sleep 2
    fi
  done
}

# ============================================================
# TUNNEL LOOP — Auto-restarts cloudflared on crash
# ============================================================
tunnel_loop() {
  # Wait for server to be accepting connections
  log_tunnel "Waiting for server to be ready on port $PORT..."
  for i in $(seq 1 30); do
    if curl -s -o /dev/null http://localhost:$PORT/health 2>/dev/null; then
      log_tunnel "Server is ready."
      break
    fi
    sleep 1
  done

  while true; do
    rotate_log "$TUNNEL_LOG"
    log_tunnel "Starting cloudflared tunnel..."

    # Start cloudflared, tee to log, and capture PID
    cloudflared tunnel --url http://localhost:$PORT >> "$TUNNEL_LOG" 2>&1 &
    local TPID=$!
    echo "$TPID" > "$TUNNEL_PIDFILE"
    log_tunnel "Started (PID $TPID)"

    # Wait a few seconds then extract the URL
    sleep 5
    local URL=$(grep -o 'https://[^ ]*\.trycloudflare\.com' "$TUNNEL_LOG" | tail -1)
    if [ -n "$URL" ]; then
      echo "$URL" > "$TUNNEL_URL_FILE"
      log_tunnel "URL: $URL"
    fi

    # Wait for tunnel to exit
    wait $TPID
    log_tunnel "Died. Restarting in 3s..."
    sleep 3
  done
}

# ============================================================
# MAIN — Launch both loops
# ============================================================
echo ""
echo "========================================="
echo "  CAPY FOREVER — Immortal Process Manager"
echo "========================================="
echo ""

# Start server loop in background
server_loop &
SERVER_LOOP_PID=$!

# Start tunnel loop (unless --no-tunnel)
if [ "$1" != "--no-tunnel" ]; then
  tunnel_loop &
  TUNNEL_LOOP_PID=$!
  log "Started server + tunnel managers. Ctrl+C to stop."
else
  log "Started server manager (no tunnel). Ctrl+C to stop."
fi

# Wait forever (cleanup trap handles exit)
wait
