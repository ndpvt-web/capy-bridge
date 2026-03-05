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

const { authMiddleware, generateToken } = require('./modules/auth');
const { execCommand, execStreaming } = require('./modules/terminal');
const { readFile, writeFile, listDir, deleteFile, searchFiles, grepFiles } = require('./modules/files');
const browser = require('./modules/browser-playwright');
const system = require('./modules/system');
const chromeBridge = require('./modules/chrome-bridge');
const { mountInstagramRoutes } = require('./modules/instagram/routes');
const { mountProxyRoutes } = require('./modules/proxy-farm/routes');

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

// --- Dashboard (no auth, token passed in query) ---
app.get('/dashboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard.html'));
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
// ================================
app.get('/chrome/status', (req, res) => {
  res.json({ connected: chromeBridge.isConnected() });
});

app.get('/chrome/tabs', async (req, res) => {
  try {
    const result = await chromeBridge.getTabs();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/chrome/navigate', async (req, res) => {
  try {
    const { tabId, url } = req.body;
    const result = await chromeBridge.navigateTab(tabId, url);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/chrome/execute', async (req, res) => {
  try {
    const { tabId, code } = req.body;
    const result = await chromeBridge.executeScript(tabId, code);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/chrome/content', async (req, res) => {
  try {
    const { tabId } = req.body;
    const result = await chromeBridge.getPageContent(tabId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/chrome/click', async (req, res) => {
  try {
    const { tabId, selector } = req.body;
    const result = await chromeBridge.clickElement(tabId, selector);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/chrome/fill', async (req, res) => {
  try {
    const { tabId, selector, value } = req.body;
    const result = await chromeBridge.fillInput(tabId, selector, value);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/chrome/screenshot', async (req, res) => {
  try {
    const { tabId } = req.body;
    const result = await chromeBridge.captureTab(tabId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/chrome/new-tab', async (req, res) => {
  try {
    const result = await chromeBridge.createTab(req.body.url);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/chrome/close-tab', async (req, res) => {
  try {
    const result = await chromeBridge.closeTab(req.body.tabId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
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
// Setup Chrome Extension WebSocket
// ================================
chromeBridge.setupChromeWebSocket(server);

// ================================
// Start
// ================================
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
  console.log('    GET  /dashboard         - Live monitoring dashboard');
  console.log('');
  console.log('  Next steps:');
  console.log('    1. Load Chrome extension from ./chrome-extension/');
  console.log('    2. Run: cloudflared tunnel --url http://localhost:' + PORT);
  console.log('    3. Share the tunnel URL in HappyCapy');
  console.log('');
});
