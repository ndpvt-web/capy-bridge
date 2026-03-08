#!/bin/bash
# Chrome watcher - keeps Chrome running
LOG="$HOME/Library/Logs/chrome-watcher.log"

while true; do
  if ! pgrep -x "Google Chrome" > /dev/null 2>&1; then
    echo "[$(date)] Chrome is not running. Starting..." >> "$LOG"
    open -a "Google Chrome" --args --restore-last-session
    sleep 10
  fi
  sleep 60
done
