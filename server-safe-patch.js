// server-safe-patch.js
// Adds ONLY safe error handlers to server.js:
// - uncaughtException: prevents crash on unexpected errors
// - unhandledRejection: prevents crash on unhandled promises
// Does NOT add PID files or anything that conflicts with start.sh/run-forever.sh

const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/server.js';
let code = fs.readFileSync(file, 'utf8');

const safeBlock = `
// --- Error safety net (prevents crashes, lets run-forever.sh handle true failures) ---
process.on('uncaughtException', (err) => {
  console.error('[Server] UNCAUGHT EXCEPTION (recovered):', err.message);
  console.error(err.stack);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Server] UNHANDLED REJECTION (recovered):', reason);
});
// --- End error safety net ---

`;

// Check if already patched
if (code.includes('UNCAUGHT EXCEPTION (recovered)')) {
  console.log('[Patch] Already patched - skipping');
  process.exit(0);
}

// Find the first require or const line and insert before it
const match = code.match(/^(const |let |var |require\()/m);
if (match) {
  const idx = code.indexOf(match[0]);
  code = code.slice(0, idx) + safeBlock + code.slice(idx);
  fs.writeFileSync(file, code);
  console.log('[Patch] Error safety net added. File size:', code.length, 'bytes');
  // Verify syntax
  try {
    require('child_process').execSync('node -c ' + file, { stdio: 'pipe' });
    console.log('[Patch] Syntax check: OK');
  } catch(e) {
    console.error('[Patch] SYNTAX ERROR! Restoring backup...');
    fs.copyFileSync('/Users/nivesh/capy-bridge/backups/server.js.pre-immortal', file);
    console.log('[Patch] Backup restored.');
  }
} else {
  console.log('[Patch] Could not find insertion point');
}
