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
