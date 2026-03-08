// add-proxy-server.js
// Patch server.js to import and mount meeting proxy routes
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/server.js';
let code = fs.readFileSync(file, 'utf8');

let fixes = 0;

// PATCH 1: Add import
const meetingImport = "const { mountMeetingNotesRoutes } = require('./modules/meeting-notes');";
if (code.includes(meetingImport) && !code.includes('mountMeetingProxyRoutes')) {
  code = code.replace(meetingImport,
    meetingImport + "\nconst { mountMeetingProxyRoutes } = require('./modules/meeting-proxy');");
  fixes++;
  console.log('[Patch 1] Added meeting-proxy import');
} else if (code.includes('mountMeetingProxyRoutes')) {
  console.log('[Patch 1] SKIP: Already imported');
} else {
  console.log('[Patch 1] FAIL: Could not find meeting-notes import');
}

// PATCH 2: Add mount call
const meetingMount = 'mountMeetingNotesRoutes(app);';
if (code.includes(meetingMount) && !code.includes('mountMeetingProxyRoutes(app)')) {
  code = code.replace(meetingMount,
    meetingMount + '\n\n// Meeting proxy — AI speaks in Zoom/Meet on your behalf\nmountMeetingProxyRoutes(app);');
  fixes++;
  console.log('[Patch 2] Added meeting-proxy route mounting');
} else if (code.includes('mountMeetingProxyRoutes(app)')) {
  console.log('[Patch 2] SKIP: Already mounted');
}

if (fixes > 0) {
  fs.writeFileSync(file, code);
  try {
    require('child_process').execSync('node -c ' + file, { stdio: 'pipe' });
    console.log('[Done] ' + fixes + ' patches applied to server.js. Syntax OK.');
  } catch (e) {
    console.error('[SYNTAX ERROR]', e.stderr ? e.stderr.toString().slice(0, 200) : e.message);
  }
} else {
  console.log('[Done] No changes needed');
}
