# Capy Bridge

AI-controlled local bridge server for macOS. Lets you control your Mac (terminal, files, Chrome browser, macOS system) remotely from HappyCapy or any Claude session via a secure tunnel.

Includes a full **Instagram multi-account manager** (30+ accounts) with isolated browser profiles, rate-limited action queue, automated scheduler, and a **free proxy farm** using Oracle Cloud free tier + IPv6 rotation.

## Quick Start

```bash
git clone https://github.com/YOUR_USERNAME/capy-bridge.git
cd capy-bridge
bash setup.sh
bash start-tunnel.sh
```

## Features

- **Terminal**: Run any shell command remotely
- **File System**: Read, write, search files
- **Chrome Extension**: Control your real Chrome browser with logged-in sessions
- **Playwright**: Headless browser automation
- **macOS System**: Screenshots, clipboard, notifications, open apps
- **Instagram Manager**: 30+ accounts, isolated profiles, rate limiting, scheduling
- **Free Proxy Farm**: Oracle Cloud (6 free VPS), Google/AWS/Azure, IPv6 rotation
- **Live Dashboard**: Monitor all accounts and proxies in real-time
- **24/7 Auto-Start**: launchd config for boot persistence

## Architecture

```
HappyCapy (browser) --> Cloudflare Tunnel --> Capy Bridge (your Mac)
                                                |-- Terminal
                                                |-- File System
                                                |-- Chrome Extension
                                                |-- Playwright Browser Pool
                                                |-- Instagram Manager (30+ accounts)
                                                |-- Proxy Farm (free cloud + IPv6)
                                                |-- macOS System
                                                |-- Live Dashboard
```

## Requirements

- macOS with Apple Silicon (M1/M2/M3)
- Node.js 18+
- Homebrew

## Security

- Bearer token authentication on all endpoints
- AES-256-GCM encrypted credentials
- Dangerous commands blocked
- File access scoped to home directory
- HTTPS via Cloudflare Tunnel

---

## Keywords

> *For the search engines and the curious humans who find things by typing random words*

Mac remote control, AI bridge server, macOS remote access, Cloudflare tunnel server, remote terminal, AI agent bridge, HappyCapy bridge, secure remote access, Mac automation server, local bridge server, AI desktop control, remote coding, developer remote tools, SSH alternative

