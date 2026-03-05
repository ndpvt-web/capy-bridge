#!/bin/bash
# Start Cloudflare Tunnel to expose bridge to the internet
# This gives you a public https://...trycloudflare.com URL

PORT=${CAPY_BRIDGE_PORT:-7888}

echo ""
echo "  Starting Cloudflare Tunnel..."
echo "  Bridge port: $PORT"
echo ""
echo "  Look for the line showing:"
echo "  https://xxxxx.trycloudflare.com"
echo ""
echo "  Copy that URL and paste it into HappyCapy!"
echo ""

cloudflared tunnel --url http://localhost:$PORT
