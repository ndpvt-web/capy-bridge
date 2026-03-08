#!/bin/bash
# Wait for current request to complete
sleep 2
# Kill all processes on port 7888
lsof -ti:7888 | xargs kill -9 2>/dev/null
sleep 1
# Start fresh server
cd /Users/nivesh/capy-bridge
nohup node server.js >> /tmp/capy-server.log 2>&1 &
echo "Server restarted with PID $!"
