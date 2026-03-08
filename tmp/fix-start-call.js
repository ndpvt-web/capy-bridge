// fix-start-call.js - Fix the proxy start call to include instructions
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/voice-overlay.html';
let code = fs.readFileSync(file, 'utf8');

const broken = `body: JSON.stringify({ autoPilot: proxyAutoPilot, instructions: ( && .value.trim()) || undefined }),`;
const fixed = `body: JSON.stringify({ autoPilot: proxyAutoPilot, instructions: ($proxyInstructions && $proxyInstructions.value.trim()) || undefined }),`;

if (code.includes(broken)) {
  code = code.replace(broken, fixed);
  fs.writeFileSync(file, code);
  console.log('[Done] Fixed proxy start call with $proxyInstructions');
} else if (code.includes('$proxyInstructions && $proxyInstructions.value.trim()')) {
  console.log('[Done] Already correct');
} else {
  // Try fixing from original
  const original = `body: JSON.stringify({ autoPilot: proxyAutoPilot }),`;
  if (code.includes(original)) {
    code = code.replace(original, fixed);
    fs.writeFileSync(file, code);
    console.log('[Done] Fixed from original');
  } else {
    console.log('[FAIL] Could not find start call body');
  }
}
