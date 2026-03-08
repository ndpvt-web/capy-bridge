const fs = require('fs');
let c = fs.readFileSync('/Users/nivesh/capy-bridge/run-forever.sh','utf8');
if (!c.includes('lsof -ti:7888')) {
  c = c.replace(
    '    node server.js',
    '    lsof -ti:7888 | xargs kill -9 2>/dev/null\n    sleep 0.5\n    node server.js'
  );
  fs.writeFileSync('/Users/nivesh/capy-bridge/run-forever.sh', c);
  console.log('FIX2_OK: port clearing added to run-forever.sh');
} else {
  console.log('FIX2_ALREADY: already has port clearing');
}
