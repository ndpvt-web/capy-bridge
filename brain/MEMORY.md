# User Memory

## Identity
- Developer and creator
- Works on AI projects and personal automation
- Instagram account: @mindbiashacks (cognitive biases, psychology, mindset)

## Preferences
- Prefers direct, no-fluff communication
- Values speed and reliability over feature count
- Uses Mac M1 Pro 8GB as primary machine
- Unlimited budget for AI tools and APIs

## Projects
- capy-bridge: Node.js server with 15+ automation modules
- CapyOverlay: SwiftUI native macOS assistant interface
- @mindbiashacks: Instagram content about cognitive biases

## Technical Stack
- Node.js (capy-bridge server on port 7888)
- SQLite with better-sqlite3 and FTS5
- Claude API (Opus 4.6 primary, Haiku 4.5 for gating)
- Kokoro TTS (port 7892), Qwen3 TTS (port 7891)
- ShowUI-2B for desktop automation
- Cloudflare tunnel for remote access

## Learned Lessons
- Instagram API returns 429 after exceeding safe rate limits
- ShowUI max image size: 1440x900 (auto-resizes, OOMs on 2880x1800)
- NEVER kill port 7888 directly (kills tunnel too)
- CapyOverlay uses CAPY_TOKEN env var (different from server CAPY_BRIDGE_TOKEN)
