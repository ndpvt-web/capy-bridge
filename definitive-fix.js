// definitive-fix.js - Fix zombie process bug
// The uncaughtException handler keeps crashed processes alive as zombies.
// Fix: exit on ANY error during startup, only recover once server is listening.
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/server.js';
let c = fs.readFileSync(file, 'utf8');
let fixes = 0;

// FIX 1: Replace uncaughtException handler
const re = /process\.on\('uncaughtException',\s*\(err\)\s*=>\s*\{[\s\S]*?UNCAUGHT[\s\S]*?\}\);/;
const m = c.match(re);
if (m) {
  const newHandler = [
    "process.on('uncaughtException', (err) => {",
    "  console.error('[Server] UNCAUGHT EXCEPTION:', err.message);",
    "  console.error(err.stack);",
    "  if (!global.CAPY_SERVER_READY || err.code === 'EADDRINUSE' || err.code === 'EACCES') {",
    "    console.error('[Server] Fatal - exiting for auto-restart...');",
    "    process.exit(1);",
    "  }",
    "});"
  ].join('\n');
  c = c.replace(m[0], newHandler);
  fixes++;
  console.log('[Fix 1] uncaughtException handler: now exits during startup');
} else {
  console.log('[Fix 1] SKIP: handler not found');
}

// FIX 2: Add CAPY_SERVER_READY flag in listen callback
if (!c.includes('CAPY_SERVER_READY')) {
  const listenRe = /server\.listen\(PORT,\s*'0\.0\.0\.0',\s*\(\)\s*=>\s*\{/;
  const lm = c.match(listenRe);
  if (lm) {
    c = c.replace(lm[0], lm[0] + '\n  global.CAPY_SERVER_READY = true;');
    fixes++;
    console.log('[Fix 2] CAPY_SERVER_READY flag added to listen callback');
  } else {
    console.log('[Fix 2] SKIP: listen callback not found');
  }
} else {
  console.log('[Fix 2] SKIP: already has CAPY_SERVER_READY');
}

if (fixes > 0) {
  fs.writeFileSync(file, c);
  try {
    require('child_process').execSync('node -c ' + file, { stdio: 'pipe' });
    console.log('[Done] ' + fixes + ' fixes applied. Syntax OK. ' + c.length + ' bytes');
  } catch (e) {
    console.error('[SYNTAX ERROR] Restoring backup...');
    fs.copyFileSync('/Users/nivesh/capy-bridge/backups/server.js.pre-immortal', file);
    console.log('[Restored]');
  }
} else {
  console.log('[Done] No changes needed');
}
