// Add debug logging to resize function temporarily
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/voice-overlay.html';
let code = fs.readFileSync(file, 'utf8');

// Add debug log to requestResize
const old1 = `if (clamped === _lastResizeHeight) return;
      _lastResizeHeight = clamped;`;
const new1 = `if (clamped === _lastResizeHeight) return;
      _lastResizeHeight = clamped;
      console.log('[Resize] height=' + clamped + ' (raw=' + Math.ceil(height) + ')');`;
if (code.includes(old1)) {
  code = code.replace(old1, new1);
  console.log('[1] Added debug log to requestResize');
}

// Add debug log to getContentHeight
const old2 = `// Add shell border + small padding
      return h + 4;`;
const new2 = `// Add shell border + small padding
      console.log('[ContentHeight] total=' + (h+4) + ' breakdown:', 
        Array.from(shell.children).filter(c => getComputedStyle(c).display !== 'none')
          .map(c => c.id + ':' + c.offsetHeight).join(', '));
      return h + 4;`;
if (code.includes(old2)) {
  code = code.replace(old2, new2);
  console.log('[2] Added debug log to getContentHeight');
}

fs.writeFileSync(file, code);
console.log('[Done] Debug logs added');