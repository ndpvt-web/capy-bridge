const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/voice-overlay.html';
let code = fs.readFileSync(file, 'utf8');

// Remove the dangling debug expression
const broken = `      // Add shell border + small padding
        Array.from(shell.children).filter(c => getComputedStyle(c).display !== 'none')
          .map(c => c.id + ':' + c.offsetHeight).join(', '));
      return h + 4;`;
const fixed = `      // Add shell border + small padding
      return h + 4;`;

if (code.includes(broken)) {
  code = code.replace(broken, fixed);
  fs.writeFileSync(file, code);
  console.log('[Done] Removed dangling debug expression');
} else {
  console.log('[SKIP] Pattern not found, checking for variations');
  // Show what's around "return h + 4"
  const idx = code.indexOf('return h + 4;');
  if (idx >= 0) {
    console.log('Context:', code.slice(Math.max(0, idx - 200), idx + 50));
  }
}