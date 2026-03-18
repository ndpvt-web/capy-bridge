#!/bin/bash
cd "$(dirname "$0")"
echo "[*] Restarting tunnel for new URL..."
bash stop.sh 2>/dev/null
sleep 1
bash start.sh
