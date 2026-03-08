#!/usr/bin/env node

/**
 * Capy Bridge Server
 *
 * Local bridge running on your Mac that exposes:
 * - Terminal command execution
 * - File system operations
 * - Browser control (Playwright + Chrome Extension)
 * - macOS system features (clipboard, screenshots, notifications)
 * - Instagram multi-account management (30+ accounts)
 *
 * Secured with Bearer token auth. Exposed via Cloudflare Tunnel.
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const http = require('http');
const path = require('path');
const fs = require('fs');
const multer = require('multer');

const { authMiddleware, authWebSocket, generateToken } = require('./modules/auth');
const { execCommand, execStreaming } = require('./modules/terminal');
const { readFile, writeFile, listDir, deleteFile, searchFiles, grepFiles } = require('./modules/files');
const browser = require('./modules/browser-playwright');
const system = require('./modules/system');
const chromeBridge = require('./modules/chrome-bridge');
const { mountInstagramRoutes } = require('./modules/instagram/routes');
const { mountProxyRoutes } = require('./modules/proxy-farm/routes');
const { mountCapyClawRoutes } = require('./modules/capyclaw');
const { mountComputerUseRoutes, setMacroRecorder } = require('./modules/computer-use');
const { mountVoiceAssistantRoutes, handleOverlayStream, emitOverlayEvent } = require('./modules/voice-assistant');
const { mountLearningRoutes } = require('./modules/learning');
const { mountMacroRecorderRoutes, handleMacroStream, setOverlayEmitter, recordComputerAction } = require('./modules/macro-recorder');
const { mountMeetingNotesRoutes } = require('./modules/meeting-notes');
const { mountMeetingProxyRoutes } = require('./modules/meeting-proxy');

// --- Config ---
const PORT = process.env.CAPY_BRIDGE_PORT || 7888;
const VERBOSE = process.argv.includes('--verbose');

// Generate token if not set
if (!process.env.CAPY_BRIDGE_TOKEN) {
  const token = generateToken();
  process.env.CAPY_BRIDGE_TOKEN = token;

  // Save to .env file
  const envPath = path.join(__dirname, '.env');
  const envLine = `CAPY_BRIDGE_TOKEN=${token}\n`;
  if (fs.existsSync(envPath)) {
    fs.appendFileSync(envPath, envLine);
  } else {
    fs.writeFileSync(envPath, envLine);
  }
  console.log('\n=== CAPY BRIDGE TOKEN (save this!) ===');
  console.log(token);
  console.log('======================================\n');
  console.log('Token saved to .env file.\n');
}

// --- Express App ---
const app = express();
const server = http.createServer(app);

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true }));

// File upload support
const upload = multer({ dest: '/tmp/capy-bridge-uploads/' });

// Logging middleware
if (VERBOSE) {
  app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
    next();
  });
}

// --- Dashboards (no auth, token passed in query) ---
app.get('/dashboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard.html'));
});
app.get('/claw', (req, res) => {
  res.sendFile(path.join(__dirname, 'capyclaw-dashboard.html'));
});
app.get('/voice', (req, res) => {
  res.sendFile(path.join(__dirname, 'voice.html'));
});
app.get('/voice/overlay', (req, res) => {
  res.sendFile(path.join(__dirname, 'voice-overlay.html'));
});
// Native overlay SSE stream (before auth — EventSource API cannot send Authorization headers)
// PROOF (Pre-Auth Placement):
//   EventSource (SSE client) only supports URL and withCredentials options.
//   It does NOT support custom HTTP headers (W3C spec limitation).
//   The authMiddleware requires Authorization: Bearer <token> in headers.
//   Therefore: this endpoint must be placed before authMiddleware.
//   Token validation uses authWebSocket() which validates query params. QED.
app.get('/voice/overlay/stream', (req, res) => {
  if (!authWebSocket(req)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  handleOverlayStream(req, res);
});
// Macro recorder SSE stream (before auth - same EventSource limitation as voice overlay)
app.get('/macro/stream', (req, res) => {
  if (!authWebSocket(req)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  handleMacroStream(req, res);
});
app.get('/trajectories', (req, res, next) => {
  // If HTML requested (browser), redirect to dashboard; otherwise pass to API route
  if (req.accepts('html') && !req.accepts('json')) {
    return res.redirect('/trajectory-dashboard');
  }
  next();
});

// --- Health (no auth) ---
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    version: '1.0.0',
    uptime: process.uptime(),
    chromeExtension: chromeBridge.isConnected(),
  });
});

// --- All other routes require auth ---
app.use(authMiddleware);

// ================================
// TERMINAL
// ================================
app.post('/terminal/exec', async (req, res) => {
  try {
    const { command, cwd, timeout } = req.body;
    if (!command) return res.status(400).json({ error: 'command required' });

    const result = await execCommand(command, { cwd, timeout });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================
// FILE SYSTEM
// ================================
app.post('/files/read', async (req, res) => {
  try {
    const { path: filePath, binary } = req.body;
    if (!filePath) return res.status(400).json({ error: 'path required' });

    const result = await readFile(filePath, { binary });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/files/write', async (req, res) => {
  try {
    const { path: filePath, content, encoding } = req.body;
    if (!filePath || content === undefined) {
      return res.status(400).json({ error: 'path and content required' });
    }

    const result = await writeFile(filePath, content, { encoding });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/files/list', async (req, res) => {
  try {
    const { path: dirPath, details } = req.body;
    const result = await listDir(dirPath || process.env.HOME, { details });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/files/delete', async (req, res) => {
  try {
    const { path: filePath } = req.body;
    if (!filePath) return res.status(400).json({ error: 'path required' });

    const result = await deleteFile(filePath);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/files/search', async (req, res) => {
  try {
    const { directory, pattern } = req.body;
    const results = await searchFiles(directory || process.env.HOME, pattern || '*');
    res.json({ files: results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/files/grep', async (req, res) => {
  try {
    const { directory, pattern, glob } = req.body;
    if (!pattern) return res.status(400).json({ error: 'pattern required' });

    const results = await grepFiles(directory || process.env.HOME, pattern, glob);
    res.json({ files: results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/files/upload', upload.single('file'), async (req, res) => {
  try {
    const { destination } = req.body;
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    if (destination) {
      const dest = path.resolve(destination);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(req.file.path, dest);
      res.json({ path: dest, size: req.file.size });
    } else {
      res.json({ path: req.file.path, size: req.file.size });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================
// BROWSER (Playwright)
// ================================
app.post('/browser/launch', async (req, res) => {
  try {
    const result = await browser.launch(req.body);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/browser/navigate', async (req, res) => {
  try {
    const { url } = req.body;
    if (!url) return res.status(400).json({ error: 'url required' });

    const result = await browser.navigate(url);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/browser/screenshot', async (req, res) => {
  try {
    const filepath = await browser.takeScreenshot(req.body);
    // Return the screenshot as base64
    const data = fs.readFileSync(filepath);
    res.json({ path: filepath, base64: data.toString('base64') });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/browser/click', async (req, res) => {
  try {
    const result = await browser.click(req.body.selector);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/browser/type', async (req, res) => {
  try {
    const result = await browser.type(req.body.selector, req.body.text);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/browser/extract', async (req, res) => {
  try {
    const result = await browser.extractText(req.body.selector);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/browser/evaluate', async (req, res) => {
  try {
    const result = await browser.evaluate(req.body.code);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/browser/scroll', async (req, res) => {
  try {
    const result = await browser.scroll(req.body.direction, req.body.amount);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/browser/tabs', async (req, res) => {
  try {
    const result = await browser.getPages();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/browser/tab', async (req, res) => {
  try {
    const result = await browser.switchTab(req.body.index);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/browser/new-tab', async (req, res) => {
  try {
    const result = await browser.newTab(req.body.url);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/browser/close', async (req, res) => {
  try {
    const result = await browser.close();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================
// CHROME EXTENSION (your real Chrome)
// Generic relay: any action supported by the extension
// ================================
app.get('/chrome/status', (req, res) => {
  res.json({ connected: chromeBridge.isConnected() });
});

// Generic command relay - send any action to the extension
app.post('/chrome/cmd', async (req, res) => {
  try {
    const { action, ...params } = req.body;
    if (!action) return res.status(400).json({ error: 'action required' });
    const timeout = params.timeout || 30000;
    delete params.timeout;
    const result = await chromeBridge.sendToChrome(action, params, timeout);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Convenience routes for common operations
app.get('/chrome/tabs', async (req, res) => {
  try { res.json(await chromeBridge.getTabs()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/new-tab', async (req, res) => {
  try { res.json(await chromeBridge.createTab(req.body.url, req.body.active)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/navigate', async (req, res) => {
  try { res.json(await chromeBridge.navigateTab(req.body.tabId, req.body.url)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/close-tab', async (req, res) => {
  try { res.json(await chromeBridge.closeTab(req.body.tabId)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/screenshot', async (req, res) => {
  try { res.json(await chromeBridge.captureTab(req.body.tabId)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/content', async (req, res) => {
  try { res.json(await chromeBridge.getPageContent(req.body.tabId)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/find-elements', async (req, res) => {
  try { res.json(await chromeBridge.findElements(req.body.tabId, req.body.selector, req.body.limit)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/find-by-text', async (req, res) => {
  try { res.json(await chromeBridge.findByText(req.body.tabId, req.body.text, req.body.tagFilter, req.body.exact)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/click', async (req, res) => {
  try { res.json(await chromeBridge.click(req.body.tabId, req.body.selector, req.body.index)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/click-by-text', async (req, res) => {
  try { res.json(await chromeBridge.clickByText(req.body.tabId, req.body.text, req.body.tagFilter)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/fill', async (req, res) => {
  try { res.json(await chromeBridge.fill(req.body.tabId, req.body.selector, req.body.value, req.body.index)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/clear-and-fill', async (req, res) => {
  try { res.json(await chromeBridge.clearAndFill(req.body.tabId, req.body.selector, req.body.value, req.body.index)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/wait-for-element', async (req, res) => {
  try { res.json(await chromeBridge.waitForElement(req.body.tabId, req.body.selector, req.body)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/wait-for-text', async (req, res) => {
  try { res.json(await chromeBridge.waitForText(req.body.tabId, req.body.text, req.body)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/wait-for-navigation', async (req, res) => {
  try { res.json(await chromeBridge.waitForNavigation(req.body.tabId, req.body.originalUrl, req.body)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/set-file', async (req, res) => {
  try { res.json(await chromeBridge.setFileInput(req.body.tabId, req.body.base64Data, req.body.fileName, req.body.mimeType, req.body.selector)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/set-files-multiple', async (req, res) => {
  try { res.json(await chromeBridge.setFileInputMultiple(req.body.tabId, req.body.files, req.body.selector)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/execute', async (req, res) => {
  try { res.json(await chromeBridge.executeScript(req.body.tabId, req.body.code)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/press-key', async (req, res) => {
  try { res.json(await chromeBridge.pressKey(req.body.tabId, req.body.key, req.body.selector)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/scroll', async (req, res) => {
  try { res.json(await chromeBridge.scroll(req.body.tabId, req.body.direction, req.body.amount, req.body.selector)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chrome/insert-text', async (req, res) => {
  try { res.json(await chromeBridge.insertText(req.body.tabId, req.body.selector, req.body.text, req.body.clear)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ================================
// SYSTEM (macOS)
// ================================
app.get('/system/info', async (req, res) => {
  try {
    const result = await system.systemInfo();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/system/screenshot', async (req, res) => {
  try {
    const result = await system.screenshot(req.body);
    // Return as base64
    const data = fs.readFileSync(result.path);
    res.json({ path: result.path, base64: data.toString('base64') });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/system/clipboard', async (req, res) => {
  try {
    const result = await system.clipboardRead();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/system/clipboard', async (req, res) => {
  try {
    const result = await system.clipboardWrite(req.body.text);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/system/notify', async (req, res) => {
  try {
    const { title, message } = req.body;
    const result = await system.notify(title || 'Capy Bridge', message || '');
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/system/open', async (req, res) => {
  try {
    const result = await system.open(req.body.target);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/system/processes', async (req, res) => {
  try {
    const result = await system.processes();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/system/active-window', async (req, res) => {
  try {
    const result = await system.activeWindow();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================
// Proxy Farm (free cloud VPS + IPv6 rotation)
// ================================
mountProxyRoutes(app);

// ================================
// Instagram Multi-Account Management
// ================================
mountInstagramRoutes(app);

// ================================
// CapyClaw - 24/7 Instagram Manager
// ================================
mountCapyClawRoutes(app);

// ================================
// SOTA Computer Use Agent (Opus 4.6)
// ================================
mountComputerUseRoutes(app);

// ================================
// Hey Capy Voice Assistant
// ================================
mountVoiceAssistantRoutes(app);

// ================================
// Self-Improving Learning Engine
// ================================
mountLearningRoutes(app);

// ================================
// Capy Macro Recorder
// ================================
mountMacroRecorderRoutes(app);

// Meeting notes — continuous recording, transcription, AI-structured notes
mountMeetingNotesRoutes(app);

// Meeting proxy — AI speaks in Zoom/Meet on your behalf
mountMeetingProxyRoutes(app);

// Cross-bus: forward macro recording_step events to overlay SSE
setOverlayEmitter(emitOverlayEvent);

// BUG-03 FIX: Bridge computer-use actions into macro recording
setMacroRecorder(recordComputerAction);


// ================================
// HOT RELOAD (update code without restart)
// ================================
app.post('/reload', (req, res) => {
  const { module: modName } = req.body;
  try {
    const modPath = modName
      ? path.resolve(__dirname, 'modules', modName)
      : null;

    if (modPath) {
      // Clear specific module from require cache
      const resolved = require.resolve(modPath);
      delete require.cache[resolved];
      console.log(`[Reload] Cleared cache for: ${resolved}`);
      res.json({ reloaded: modName, path: resolved });
    } else {
      // Clear ALL modules from cache (nuclear option)
      const cleared = [];
      for (const key of Object.keys(require.cache)) {
        if (key.includes('/capy-bridge/modules/')) {
          delete require.cache[key];
          cleared.push(key.split('/').pop());
        }
      }
      console.log(`[Reload] Cleared ${cleared.length} modules from cache`);
      res.json({ reloaded: 'all', cleared });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Graceful restart (exit 0 -> run-forever.sh auto-restarts, tunnel stays alive)
app.post('/restart', (req, res) => {
  console.log('[Server] Restart requested (exit 0 -> daemon will restart)');
  res.json({ status: 'restarting' });
  setTimeout(() => process.exit(0), 500);
});

// Full shutdown (exit 42 -> run-forever.sh stops completely)
app.post('/shutdown', (req, res) => {
  console.log('[Server] Full shutdown requested (exit 42 -> daemon stops)');
  res.json({ status: 'shutting_down' });
  setTimeout(() => process.exit(42), 500);
});

// ================================
// TUNNEL URL TRACKER
// ================================
let currentTunnelUrl = null;

app.post('/tunnel-url', (req, res) => {
  const { url } = req.body;
  if (url) {
    currentTunnelUrl = url;
    console.log(`[Tunnel] URL registered: ${url}`);
  }
  res.json({ tunnelUrl: currentTunnelUrl });
});

app.get('/tunnel-url', (req, res) => {
  res.json({ tunnelUrl: currentTunnelUrl });
});

// ================================
// Setup Chrome Extension WebSocket
// ================================
chromeBridge.setupChromeWebSocket(server);

// ================================
// CRASH PROTECTION
// ================================
process.on('uncaughtException', (err) => {
  console.error('[Server] UNCAUGHT EXCEPTION:', err.message);
  console.error(err.stack);
  if (!global.CAPY_SERVER_READY || err.code === 'EADDRINUSE' || err.code === 'EACCES') {
    console.error('[Server] Fatal - exiting for auto-restart...');
    process.exit(1);
  }
});

process.on('unhandledRejection', (reason) => {
  console.error(`[Server] UNHANDLED REJECTION (recovered): ${reason}`);
  // Don't exit
});

// ================================
// Start
// ================================
// Handle EADDRINUSE gracefully for launchd restarts
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`[Server] Port ${PORT} in use, killing old process and retrying in 3s...`);
    try {
      require('child_process').execSync(`kill -9 $(lsof -ti:${PORT}) 2>/dev/null`, { stdio: 'pipe' });
    } catch (e) {}
    setTimeout(() => server.listen(PORT, '0.0.0.0'), 3000);
    return;
  }
  console.error('[Server] Fatal error:', err);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('  ===================================');
  console.log('  |       CAPY BRIDGE SERVER         |');
  console.log('  ===================================');
  console.log('');
  console.log(`  Running on     : http://0.0.0.0:${PORT}`);
  console.log(`  Token           : ${process.env.CAPY_BRIDGE_TOKEN.substring(0, 15)}...`);
  console.log(`  Chrome Extension: ${chromeBridge.isConnected() ? 'Connected' : 'Waiting...'}`);
  console.log('');
  console.log('  Endpoints:');
  console.log('    POST /terminal/exec     - Run shell commands');
  console.log('    POST /files/*           - File operations');
  console.log('    POST /browser/*         - Playwright browser');
  console.log('    POST /chrome/*          - Your Chrome (via extension)');
  console.log('    GET  /system/*          - macOS system info');
  console.log('    GET  /instagram/*       - Instagram multi-account manager');
  console.log('    POST /claw/*            - CapyClaw 24/7 Instagram engine');
  console.log('    POST /computer/*        - SOTA Computer Use Agent (Opus 4.6)');
  console.log('    POST /voice/*           - Hey Capy voice assistant');
  console.log('    GET  /learning/*        - Self-improving learning engine');
  console.log('    POST /macro/*           - Capy Macro recorder & replay');
  console.log('    GET  /trajectories      - Agent trajectory history (API)');
  console.log('    GET  /trajectory-dashboard - Visual trajectory viewer');
  console.log('    POST /reload            - Hot-reload modules (no restart!)');
  console.log('    POST /restart           - Graceful restart (tunnel stays alive)');
  console.log('    POST /shutdown          - Full shutdown (stops daemon)');
  console.log('    GET  /dashboard         - Live monitoring dashboard');
  console.log('    GET  /voice             - Hey Capy voice UI');
  console.log('');
});

