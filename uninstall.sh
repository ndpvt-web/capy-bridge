#!/bin/bash
echo "[*] Uninstalling capy-bridge..."

# Stop services
launchctl unload ~/Library/LaunchAgents/com.capy.bridge.plist 2>/dev/null
launchctl unload ~/Library/LaunchAgents/com.capy.tunnel.plist 2>/dev/null
rm -f ~/Library/LaunchAgents/com.capy.bridge.plist
rm -f ~/Library/LaunchAgents/com.capy.tunnel.plist

# Stop processes
cd ~/capy-bridge 2>/dev/null && bash stop.sh 2>/dev/null

# Remove directory (includes .callback-url, .token, etc.)
rm -rf ~/capy-bridge

echo "[+] capy-bridge uninstalled. Your Mac is disconnected from HappyCapy."
