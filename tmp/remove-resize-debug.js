const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/voice-overlay.html';
let code = fs.readFileSync(file, 'utf8');

// Remove debug logs
code = code.replace(
  `      console.log('[Resize] height=' + clamped + ' (raw=' + Math.ceil(height) + ')');\n`,
  ''
);
code = code.replace(
  /      console\.log\('\[ContentHeight\].*?\n/,
  ''
);

// Also remove the second console.log line that might be multi-line
code = code.replace(
  /      console\.log\('\[ContentHeight\] total='.*?\.join\(', '\)\);\n/s,
  ''
);

fs.writeFileSync(file, code);
console.log('[Done] Debug logs removed');
console.log('Has resize debug:', code.includes('[Resize]'));
console.log('Has content debug:', code.includes('[ContentHeight]'));