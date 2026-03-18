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

# Check Kokoro TTS
kokoro_response=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 http://localhost:7892/health 2>/dev/null)
if [ "$kokoro_response" != "200" ]; then
  echo "[$(date)] Kokoro TTS down (HTTP $kokoro_response) - recovering..." >> "$LOG"
  recover_service "com.capy.kokoro-tts"
fi

# Check network
if ! ping -c 1 -W 5 1.1.1.1 > /dev/null 2>&1; then
  echo "[$(date)] Network appears down - waiting..." >> "$LOG"
fi

echo "[$(date)] Auto-recovery check complete" >> "$LOG"
