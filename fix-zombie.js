const fs = require('fs');
let c = fs.readFileSync('/Users/nivesh/capy-bridge/server.js','utf8');
const old = "process.on('uncaughtException', (err) => {\n  console.error('[Server] UNCAUGHT EXCEPTION (recovered):', err.message);\n  console.error(err.stack);\n});";
const fix = "process.on('uncaughtException', (err) => {\n  console.error('[Server] UNCAUGHT EXCEPTION:', err.message, err.stack);\n  if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {\n    console.error('[Server] Fatal port error - exiting for auto-restart...');\n    process.exit(1);\n  }\n});";
if (c.includes(old)) {
  c = c.replace(old, fix);
  fs.writeFileSync('/Users/nivesh/capy-bridge/server.js', c);
  console.log('FIX1_OK: uncaughtException now exits on EADDRINUSE');
} else if (c.includes('Fatal port error')) {
  console.log('FIX1_ALREADY: already patched');
} else {
  console.log('FIX1_NOTFOUND: pattern not found');
}
