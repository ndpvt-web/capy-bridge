#!/bin/bash
# Quick helper to get the current tunnel URL
URL=$(cat "$HOME/.capy-bridge-tunnel-url" 2>/dev/null)
if [ -n "$URL" ]; then
  echo "$URL"
  # Copy to clipboard
  echo "$URL" | pbcopy 2>/dev/null && echo "(copied to clipboard)"
else
  echo "No tunnel URL found. Is the tunnel running?"
  echo "Check: launchctl list | grep capy.tunnel"
fi
