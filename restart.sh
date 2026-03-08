#!/bin/bash
sleep 1
kill -9 52946 2>/dev/null
sleep 2
cd /Users/nivesh/capy-bridge && nohup node server.js > /tmp/capy-server.log 2>&1 &
echo "Server restarted with PID $!"