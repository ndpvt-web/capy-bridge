#!/bin/bash
cd /Users/nivesh/capy-bridge
pkill -9 -f capy-voice.js 2>/dev/null
pkill -9 -f run-voice.sh 2>/dev/null
sleep 1
mkdir -p ~/capy-bridge/logs
nohup bash run-voice.sh >> ~/capy-bridge/logs/voice.log 2>&1 &
PID=$!
echo $PID > /tmp/capy-voice.pid
echo "Voice daemon started (PID: $PID)"
