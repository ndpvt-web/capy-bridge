// server-immortal-patch.js
// Patches server.js with:
// 1. PID file for single-instance protection
// 2. Graceful shutdown handler (SIGTERM/SIGINT)
// 3. /server/restart endpoint (process.exit → wrapper restarts)
// 4. /server/status endpoint (uptime, PID, memory)

const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/server.js';
let code = fs.readFileSync(file, 'utf8');
let patches = 0;

// === PATCH 1: Add PID file + graceful shutdown near top ===
// Find the first 'const' or 'require' line and prepend our block
const pidBlock = `
// --- Immortal Mode: PID file + graceful shutdown ---
const PIDFILE = '/tmp/capy-server.pid';
const SERVER_START = Date.now();
(function writePid() {
  // Check for existing process
  try {
    const oldPid = parseInt(require('fs').readFileSync(PIDFILE, 'utf8').trim());
    if (oldPid && oldPid !== process.pid) {
      try { process.kill(oldPid, 0); /* check alive */
        console.log('[Server] Killing old instance PID ' + oldPid);
        process.kill(oldPid, 'SIGTERM');
        // Wait a bit for it to die
        const start = Date.now();
        while (Date.now() - start < 3000) {
          try { process.kill(oldPid, 0); } catch(e) { break; }
          require('child_process').execSync('sleep 0.1');
        }
      } catch(e) { /* already dead */ }
    }
  } catch(e) { /* no pid file */ }
  require('fs').writeFileSync(PIDFILE, String(process.pid));
  console.log('[Server] PID ' + process.pid + ' written to ' + PIDFILE);
})();

// Graceful shutdown
function gracefulShutdown(signal) {
  console.log('[Server] Received ' + signal + '. Shutting down gracefully...');
  try { require('fs').unlinkSync(PIDFILE); } catch(e) {}
  // Give in-flight requests 2 seconds to complete
  setTimeout(() => process.exit(0), 2000);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  console.error('[Server] Uncaught exception:', err.message);
  console.error(err.stack);
  // Don't crash — let the request fail but keep server alive
  // Only truly fatal errors should kill the process
});
process.on('unhandledRejection', (reason) => {
  console.error('[Server] Unhandled rejection:', reason);
  // Don't crash
});
// --- End Immortal Mode ---

`;

// Insert after the first 'use strict' or at very top after shebang/comments
if (code.includes("'use strict'")) {
  code = code.replace("'use strict'", "'use strict'\n" + pidBlock);
  patches++;
  console.log('[Patch 1] PID file + graceful shutdown added after use strict');
} else {
  // Find first require() or const line
  const firstCodeMatch = code.match(/^(const |let |var |require)/m);
  if (firstCodeMatch) {
    const idx = code.indexOf(firstCodeMatch[0]);
    code = code.slice(0, idx) + pidBlock + code.slice(idx);
    patches++;
    console.log('[Patch 1] PID file + graceful shutdown added before first const/require');
  } else {
    code = pidBlock + code;
    patches++;
    console.log('[Patch 1] PID file + graceful shutdown added at top');
  }
}

// === PATCH 2: Add /server/restart and /server/status endpoints ===
// Find app.listen or the last route registration to insert before
const restartEndpoints = `
  // --- Immortal Mode: Server management endpoints ---
  app.post('/server/restart', (req, res) => {
    console.log('[Server] Restart requested via API');
    res.json({ status: 'restarting', message: 'Server will restart in 1 second', pid: process.pid });
    setTimeout(() => {
      try { require('fs').unlinkSync(PIDFILE); } catch(e) {}
      process.exit(0); // capy-forever.sh will restart us
    }, 1000);
  });

  app.get('/server/status', (req, res) => {
    const mem = process.memoryUsage();
    res.json({
      status: 'running',
      pid: process.pid,
      uptime: Math.round((Date.now() - SERVER_START) / 1000),
      uptimeHuman: formatUptime(Date.now() - SERVER_START),
      memory: {
        rss: Math.round(mem.rss / 1048576) + 'MB',
        heap: Math.round(mem.heapUsed / 1048576) + '/' + Math.round(mem.heapTotal / 1048576) + 'MB',
      },
      nodeVersion: process.version,
      immortalMode: require('fs').existsSync('/tmp/capy-forever.pid'),
    });
  });

  function formatUptime(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + 'm ' + (s % 60) + 's';
    return s + 's';
  }
  // --- End Immortal Mode endpoints ---

`;

// Find a good insertion point — before app.listen
if (code.includes('app.listen(')) {
  code = code.replace('app.listen(', restartEndpoints + 'app.listen(');
  patches++;
  console.log('[Patch 2] /server/restart + /server/status added before app.listen');
} else {
  // Fallback: append before last closing block
  console.log('[Patch 2] WARNING: Could not find app.listen. Skipping endpoint injection.');
}

// === PATCH 3: SO_REUSEADDR for port reuse ===
// Ensure the server can rebind quickly after restart
if (code.includes('.listen(') && !code.includes('SO_REUSEADDR') && !code.includes('exclusivePort')) {
  // Nothing to do — Node.js sets SO_REUSEADDR by default
  console.log('[Patch 3] SO_REUSEADDR: Node.js default is already enabled, no change needed');
}

// === Write result ===
if (patches > 0) {
  fs.writeFileSync(file, code);
  console.log(`[Done] ${patches} patches applied. File size: ${code.length} bytes`);
} else {
  console.log('[Done] No patches applied — already patched or structure unexpected');
}
