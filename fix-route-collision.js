const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/modules/macro-recorder.js';
let code = fs.readFileSync(file, 'utf8');

// Fix: change the :query handler to use next() and skip if query is "enhanced"
const oldRoute = "app.get('/macro/search/:query', (req, res) => {\n    const results = searchMacros(req.params.query);";
const newRoute = "app.get('/macro/search/:query', (req, res, next) => {\n    if (req.params.query === 'enhanced') return next();\n    const results = searchMacros(req.params.query);";

if (code.includes(oldRoute)) {
  code = code.replace(oldRoute, newRoute);
  fs.writeFileSync(file, code);
  console.log('[Fix] Route collision fixed: :query handler now skips "enhanced"');
  console.log('[Fix] File size:', code.length, 'bytes');
} else {
  console.log('[Fix] Pattern not found - checking if already fixed');
  if (code.includes("if (req.params.query === 'enhanced') return next()")) {
    console.log('[Fix] Already fixed!');
  } else {
    console.log('[Fix] ERROR: Could not find route pattern to patch');
  }
}
