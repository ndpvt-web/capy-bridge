// fix-resize-css.js
// Fix panels that are visible by default but should be hidden (causing inflated height)
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/voice-overlay.html';
let code = fs.readFileSync(file, 'utf8');
let fixes = 0;

// Fix 1: Make .gcard hidden by default (it shows with .gcard.vis)
const oldGcard = `.gcard {
      /* (A) Apple 4pt grid: 8px top margin, 12px side margins */
      margin: 8px 12px 0;`;
const newGcard = `.gcard {
      display: none;
      /* (A) Apple 4pt grid: 8px top margin, 12px side margins */
      margin: 8px 12px 0;`;
if (code.includes(oldGcard)) {
  code = code.replace(oldGcard, newGcard);
  fixes++;
  console.log('[1] Added display:none to .gcard default');
}

// Fix 2: Make .steps-wrap hidden by default (it shows with .steps-wrap.vis)
const oldSteps = `.steps-wrap {
      flex: 1;
      flex-direction: column;`;
const newSteps = `.steps-wrap {
      display: none;
      flex: 1;
      flex-direction: column;`;
if (code.includes(oldSteps)) {
  code = code.replace(oldSteps, newSteps);
  fixes++;
  console.log('[2] Added display:none to .steps-wrap default');
}

// Fix 3: body-area should allow scrolling when content exceeds window
const oldBody = `.body-area {
      flex: 1;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      min-height: 0;
    }`;
const newBody = `.body-area {
      flex: 1;
      display: flex;
      flex-direction: column;
      overflow-y: auto;
      overflow-x: hidden;
      min-height: 0;
    }`;
if (code.includes(oldBody)) {
  code = code.replace(oldBody, newBody);
  fixes++;
  console.log('[3] Changed body-area overflow to auto (enables scrolling)');
}

if (fixes > 0) {
  fs.writeFileSync(file, code);
  console.log('[Done] ' + fixes + ' CSS fixes applied');
} else {
  console.log('[Done] No CSS changes needed');
}