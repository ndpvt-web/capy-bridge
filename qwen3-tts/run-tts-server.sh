#!/bin/bash
# Launch Qwen3-TTS MLX Server
cd /Users/nivesh/capy-bridge/qwen3-tts
source .venv/bin/activate
exec python3 qwen3-tts-server.py
