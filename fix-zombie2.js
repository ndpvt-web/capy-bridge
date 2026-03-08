const fs = require('fs');
let c = fs.readFileSync('/Users/nivesh/capy-bridge/server.js','utf8');

// Match the exact existing handler
const old = `process.on('uncaughtException', (err) => {
  console.error(\`[Server] UNCAUGHT EXCEPTION (recovered): \${err.message}\`);
  console.error(err.stack);
  // Don't exit - let capy-forever.sh handle restarts
});`;

const fix = `process.on('uncaughtException', (err) => {
  console.error(\`[Server] UNCAUGHT EXCEPTION: \${err.message}\`);
  console.error(err.stack);
  // Exit on fatal port errors so run-forever.sh can restart cleanly
  if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
    console.error('[Server] Fatal port error - exiting for auto-restart...');
    process.exit(1);
  }
  // Other errors: stay alive, let the specific handler deal with it
});`;

if (c.includes(old)) {
  c = c.replace(old, fix);
  fs.writeFileSync('/Users/nivesh/capy-bridge/server.js', c);
  console.log('FIX_OK: uncaughtException now exits on EADDRINUSE');
} else {
  console.log('FIX_NOTFOUND');
  // Show what we have vs what we expect
  const idx = c.indexOf("uncaughtException");
  if (idx > -1) console.log('Found at:', idx, c.substring(idx, idx+200));
}
