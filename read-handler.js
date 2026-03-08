const fs = require('fs');
const c = fs.readFileSync('/Users/nivesh/capy-bridge/server.js','utf8');
const lines = c.split('\n');
for (let i = 669; i < 685 && i < lines.length; i++) {
  console.log((i+1) + ': ' + lines[i]);
}
