#!/usr/bin/env node
// capy-bridge server v1.1.0
// ZERO npm dependencies -- uses only Node.js built-in modules
// Modules: http, child_process, fs, path, crypto, os

const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { loadModules, matchParamRoute, getOverlayStreamHandler } = require('./module-loader');

// --- Configuration ---
const PORT = parseInt(process.env.CAPY_BRIDGE_PORT || '7888', 10);
const HOME = os.homedir();
const MAX_BODY = 50 * 1024 * 1024;
const MAX_TIMEOUT = 120000;
const VERSION = '1.1.0';
const BRIDGE_DIR = __dirname;

// --- Token Management ---
function loadToken() {
  if (process.env.CAPY_BRIDGE_TOKEN) return process.env.CAPY_BRIDGE_TOKEN;
  const tokenPath = path.join(__dirname, '.token');
  try {
    return fs.readFileSync(tokenPath, 'utf8').trim();
  } catch {
    const token = 'capy_' + crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(tokenPath, token, { mode: 0o600 });
    console.log('');
    console.log('  NEW TOKEN GENERATED (save this!)');
    console.log('  ' + token);
    console.log('');
    return token;
  }
}
const TOKEN = loadToken();

// --- Safety: Blocked Commands ---
const BLOCKED = [
  /rm\s+-rf\s+\/(?!\w)/, /mkfs\./, /dd\s+if=.*of=\/dev/,
  /:()\s*\{\s*:\|:&\s*\};:/, />\s*\/dev\/sda/,
];
function isBlocked(cmd) { return BLOCKED.some(p => p.test(cmd)); }

// --- Path Validation ---
function validatePath(p) {
  const resolved = path.resolve(p.replace(/^~/, HOME));
  if (!resolved.startsWith(HOME) && !resolved.startsWith('/tmp') && !resolved.startsWith('/var')) {
    throw new Error('Access denied: path must be within home or /tmp');
  }
  return resolved;
}

// --- HTTP Helpers ---
function parseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('Body too large')); req.destroy(); return; }
      data += chunk;
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function send(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  });
  res.end(body);
}

function authenticate(req) {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return false;
  const provided = h.slice(7);
  try {
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(TOKEN));
  } catch { return false; }
}

// --- Command Execution ---
function execCommand(command, opts = {}) {
  return new Promise((resolve, reject) => {
    if (isBlocked(command)) return reject(new Error('Command blocked for safety'));
    const cwd = opts.cwd || HOME;
    const timeout = Math.min(opts.timeout || 30000, MAX_TIMEOUT);
    let stdout = '', stderr = '', killed = false;
    const child = spawn('/bin/zsh', ['-l', '-c', command], {
      cwd, timeout, env: { ...process.env, HOME },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', code => {
      resolve({ success: code === 0, exitCode: code, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() });
    });
    child.on('error', err => {
      resolve({ success: false, exitCode: -1, stdout, stderr: err.message });
    });
    setTimeout(() => { if (!child.killed) { child.kill('SIGTERM'); killed = true; } }, timeout);
  });
}

// --- Route Handlers ---
const routes = {};

// Health (no auth required)
routes['GET /health'] = async (req, res) => {
  send(res, 200, {
    status: 'ok', version: VERSION, uptime: process.uptime(),
    platform: os.platform(), arch: os.arch(), hostname: os.hostname(),
    node: process.version, timestamp: new Date().toISOString(),
    memory: { total: os.totalmem(), free: os.freemem() },
    cpus: os.cpus().length,
  });
};

// System info
routes['GET /system/info'] = async (req, res) => {
  const info = {
    hostname: os.hostname(), platform: os.platform(), arch: os.arch(),
    release: os.release(), cpus: os.cpus().length,
    memory: { total: os.totalmem(), free: os.freemem(), used: os.totalmem() - os.freemem() },
    uptime: os.uptime(), user: os.userInfo().username, home: HOME,
    shell: process.env.SHELL || '/bin/zsh',
  };
  try { info.macosVersion = fs.readFileSync('/System/Library/CoreServices/SystemVersion.plist', 'utf8').match(/<string>(\d+\.\d+\.?\d*)<\/string>/)?.[1]; } catch {}
  try { const r = await execCommand('xcodebuild -version 2>/dev/null | head -1'); info.xcode = r.success ? r.stdout : null; } catch {}
  try { const r = await execCommand('sw_vers -productName'); info.productName = r.success ? r.stdout : null; } catch {}
  send(res, 200, info);
};

// Terminal execution
routes['POST /terminal/exec'] = async (req, res) => {
  const { command, cwd, timeout } = await parseBody(req);
  if (!command) return send(res, 400, { error: 'Missing: command' });
  const result = await execCommand(command, { cwd, timeout });
  send(res, 200, result);
};

// File read
routes['POST /files/read'] = async (req, res) => {
  const { path: p, encoding = 'utf8' } = await parseBody(req);
  if (!p) return send(res, 400, { error: 'Missing: path' });
  try {
    const resolved = validatePath(p);
    const stat = fs.statSync(resolved);
    const content = fs.readFileSync(resolved, encoding === 'base64' ? null : encoding);
    send(res, 200, {
      success: true, path: resolved,
      content: encoding === 'base64' ? content.toString('base64') : content,
      size: stat.size, modified: stat.mtime.toISOString(),
    });
  } catch (e) { send(res, 404, { success: false, error: e.message }); }
};

// File write
routes['POST /files/write'] = async (req, res) => {
  const { path: p, content, encoding = 'utf8', mkdir: mkd = true } = await parseBody(req);
  if (!p || content === undefined) return send(res, 400, { error: 'Missing: path or content' });
  try {
    const resolved = validatePath(p);
    if (mkd) fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const buf = encoding === 'base64' ? Buffer.from(content, 'base64') : content;
    fs.writeFileSync(resolved, buf, encoding === 'base64' ? undefined : encoding);
    send(res, 200, { success: true, path: resolved, size: Buffer.byteLength(buf) });
  } catch (e) { send(res, 500, { success: false, error: e.message }); }
};

// File list
routes['POST /files/list'] = async (req, res) => {
  const { path: p = '~', details = false } = await parseBody(req);
  try {
    const resolved = validatePath(p);
    const entries = fs.readdirSync(resolved, { withFileTypes: true });
    const items = entries.map(e => {
      const item = { name: e.name, type: e.isDirectory() ? 'directory' : 'file', path: path.join(resolved, e.name) };
      if (details) {
        try { const s = fs.statSync(item.path); item.size = s.size; item.modified = s.mtime.toISOString(); } catch {}
      }
      return item;
    });
    send(res, 200, { success: true, items });
  } catch (e) { send(res, 500, { success: false, error: e.message }); }
};

// File delete
routes['POST /files/delete'] = async (req, res) => {
  const { path: p } = await parseBody(req);
  if (!p) return send(res, 400, { error: 'Missing: path' });
  try {
    const resolved = validatePath(p);
    fs.rmSync(resolved, { recursive: true });
    send(res, 200, { success: true, path: resolved });
  } catch (e) { send(res, 500, { success: false, error: e.message }); }
};

// Tunnel URL tracking + auto-reconnect callback
let tunnelUrl = null;
let callbackUrl = null;

// Load saved callback URL (persisted across restarts)
function loadCallbackUrl() {
  const cbPath = path.join(BRIDGE_DIR, '.callback-url');
  try { return fs.readFileSync(cbPath, 'utf8').trim(); } catch { return null; }
}
function saveCallbackUrl(url) {
  const cbPath = path.join(BRIDGE_DIR, '.callback-url');
  try { fs.writeFileSync(cbPath, url, { mode: 0o600 }); } catch {}
}
callbackUrl = loadCallbackUrl();

// Send tunnel URL to HappyCapy callback
function sendCallback(url) {
  if (!callbackUrl) return;
  const payload = JSON.stringify({
    tunnel_url: url,
    token: TOKEN,
    hostname: os.hostname(),
    arch: os.arch(),
    timestamp: new Date().toISOString(),
    event: 'tunnel_url_changed',
  });
  const parsedUrl = new URL(callbackUrl);
  const options = {
    hostname: parsedUrl.hostname,
    port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
    path: parsedUrl.pathname,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    timeout: 15000,
  };
  const mod = parsedUrl.protocol === 'https:' ? require('https') : http;
  const req = mod.request(options, (res) => {
    let body = '';
    res.on('data', c => { body += c; });
    res.on('end', () => {
      if (res.statusCode === 200) {
        console.log('[callback] Auto-reconnect sent to HappyCapy');
      } else {
        console.log('[callback] Response: ' + res.statusCode + ' ' + body);
      }
    });
  });
  req.on('error', (e) => { console.log('[callback] Failed: ' + e.message); });
  req.on('timeout', () => { req.destroy(); console.log('[callback] Timeout'); });
  req.write(payload);
  req.end();
}

// Update tunnel URL and notify
function updateTunnelUrl(url) {
  if (url === tunnelUrl) return;
  const oldUrl = tunnelUrl;
  tunnelUrl = url;
  // Save to file
  try { fs.writeFileSync(path.join(BRIDGE_DIR, '.tunnel-url'), url); } catch {}
  // Update CONNECTION_INFO.txt
  try {
    const info = 'CAPY BRIDGE CONNECTION INFO' +
      '\n============================' +
      '\nTunnel URL: ' + url +
      '\nToken: ' + TOKEN +
      '\nPort: ' + PORT +
      '\nUpdated: ' + new Date().toISOString() +
      '\n';
    fs.writeFileSync(path.join(BRIDGE_DIR, 'CONNECTION_INFO.txt'), info);
  } catch {}
  console.log('[tunnel] URL changed: ' + url);
  if (oldUrl) { console.log('[tunnel] (was: ' + oldUrl + ')'); }
  // Auto-send callback to HappyCapy
  sendCallback(url);
}

routes['POST /tunnel-url'] = async (req, res) => {
  const { url } = await parseBody(req);
  if (url) { updateTunnelUrl(url); }
  send(res, 200, { tunnelUrl });
};
routes['GET /tunnel-url'] = async (req, res) => { send(res, 200, { tunnelUrl }); };

// Callback URL management
routes['POST /callback-url'] = async (req, res) => {
  const { url } = await parseBody(req);
  if (url) { callbackUrl = url; saveCallbackUrl(url); console.log('[callback] URL set: ' + url); }
  send(res, 200, { callbackUrl: callbackUrl ? callbackUrl.substring(0, 40) + '...' : null });
};
routes['GET /callback-url'] = async (req, res) => {
  send(res, 200, { callbackUrl: callbackUrl ? 'configured' : null });
};

// Server restart
routes['POST /restart'] = async (req, res) => {
  send(res, 200, { success: true, message: 'Restarting in 1s...' });
  setTimeout(() => process.exit(0), 1000);
};

// --- Tunnel Log Watcher ---
// Watches the cloudflared log file for new tunnel URLs.
// When cloudflared restarts (via launchd), it writes a new URL to the log.
// This watcher detects it and auto-updates + auto-sends callback.
function startTunnelWatcher() {
  const logFiles = [
    path.join(BRIDGE_DIR, 'logs', 'tunnel-launchd.error.log'),
    path.join(BRIDGE_DIR, 'logs', 'tunnel-launchd.log'),
    path.join(BRIDGE_DIR, 'logs', 'tunnel-direct.log'),
    path.join(BRIDGE_DIR, 'logs', 'tunnel.log'),
  ];
  const urlPattern = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/g;
  const watchedFiles = new Map();

  function scanLog(filePath) {
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const matches = content.match(urlPattern);
      if (matches && matches.length > 0) {
        const latest = matches[matches.length - 1];
        if (latest !== tunnelUrl) {
          updateTunnelUrl(latest);
        }
      }
    } catch {}
  }

  function watchFile(filePath) {
    if (watchedFiles.has(filePath)) return;
    try {
      if (!fs.existsSync(filePath)) return;
      const watcher = fs.watch(filePath, { persistent: false }, (eventType) => {
        if (eventType === 'change') { scanLog(filePath); }
      });
      watcher.on('error', () => {});
      watchedFiles.set(filePath, watcher);
      // Do initial scan
      scanLog(filePath);
    } catch {}
  }

  // Watch existing log files
  logFiles.forEach(watchFile);

  // Periodically check for new log files and re-scan (every 15 seconds)
  setInterval(() => { logFiles.forEach(watchFile); }, 15000);

  console.log('[watcher] Tunnel log watcher started');
}

// --- HTTP Server ---
const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    });
    return res.end();
  }

  const urlParts = req.url.split('?');
  const urlPath = urlParts[0];
  const key = `${req.method} ${urlPath}`;

  // SSE overlay stream -- pre-auth (EventSource cannot send headers)
  if (urlPath === '/voice/overlay/stream' && req.method === 'GET') {
    const qs = new URLSearchParams(urlParts[1] || '');
    const qToken = qs.get('token');
    if (qToken) {
      try {
        const valid = crypto.timingSafeEqual(Buffer.from(qToken), Buffer.from(TOKEN));
        if (valid) {
          const handler = getOverlayStreamHandler();
          if (handler) return handler(req, res);
        }
      } catch {}
    }
    // Also allow Bearer auth for SSE
    if (authenticate(req)) {
      const handler = getOverlayStreamHandler();
      if (handler) return handler(req, res);
    }
    return send(res, 401, { error: 'Unauthorized' });
  }

  // Health is public, everything else requires auth
  if (key !== 'GET /health' && !authenticate(req)) {
    return send(res, 401, { error: 'Unauthorized. Provide: Authorization: Bearer <token>' });
  }

  // 1. Try static route match
  const handler = routes[key];
  if (handler) {
    try { await handler(req, res); }
    catch (e) { send(res, 500, { error: e.message }); }
    return;
  }

  // 2. Try param route match (e.g., /macro/:id, /trajectories/:id)
  const paramMatch = matchParamRoute(req.method, urlPath);
  if (paramMatch) {
    req.params = paramMatch.params;
    try { await paramMatch.handler(req, res); }
    catch (e) { send(res, 500, { error: e.message }); }
    return;
  }

  // 3. 404
  send(res, 404, { error: `Unknown route: ${key}`, routes: Object.keys(routes).slice(0, 30) });
});

// --- Port conflict resolution ---
server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.log(`[!] Port ${PORT} in use. Attempting to free it...`);
    try { require('child_process').execSync(`lsof -ti:${PORT} | xargs kill -9 2>/dev/null`, { stdio: 'pipe' }); } catch {}
    setTimeout(() => server.listen(PORT, '0.0.0.0'), 2000);
    return;
  }
  console.error('[FATAL]', err);
  process.exit(1);
});

// --- Crash protection ---
process.on('uncaughtException', err => { console.error('[uncaught]', err.message); });
process.on('unhandledRejection', reason => { console.error('[unhandled]', reason); });
process.on('SIGTERM', () => { server.close(); process.exit(0); });
process.on('SIGINT', () => { server.close(); process.exit(0); });

// --- Start ---
// --- Async startup: load modules then listen ---
async function startServer() {
  // Load all modules before accepting connections
  await loadModules(routes, parseBody);

  server.listen(PORT, '0.0.0.0', () => {
    console.log('');
    console.log('  ========================================');
    console.log('  |     CAPY BRIDGE v' + VERSION + ' [INTEGRATED]  |');
    console.log('  ========================================');
    console.log('');
    console.log('  Port     : ' + PORT);
    console.log('  Token    : ' + TOKEN.substring(0, 15) + '...');
    console.log('  Home     : ' + HOME);
    console.log('  Node     : ' + process.version);
    console.log('  PID      : ' + process.pid);
    console.log('  Routes   : ' + Object.keys(routes).length + ' static');
    console.log('');
    console.log('  Endpoints:');
    Object.keys(routes).forEach(r => console.log('    ' + r));
    console.log('');
    console.log('  Waiting for connections...');
    console.log('');
    startTunnelWatcher();
  });
}
startServer().catch(err => {
  console.error('[FATAL] Module loading failed:', err.message);
  process.exit(1);
})
