// fix-app-scope.js
// Fix: app is not defined in MeetingSession/ProxySession class methods
// Solution: Store app reference in module-level variable when routes are mounted
const fs = require('fs');

// Fix meeting-notes.js
const mnFile = '/Users/nivesh/capy-bridge/modules/meeting-notes.js';
let mn = fs.readFileSync(mnFile, 'utf8');
let mnFixes = 0;

// Add module-level app variable before class definition
if (!mn.includes('let _app = null;')) {
  mn = mn.replace('let activeMeeting = null;', 'let activeMeeting = null;\nlet _app = null;');
  mnFixes++;
  console.log('[MN 1] Added module-level _app variable');
}

// Store app in mountMeetingNotesRoutes
if (!mn.includes('_app = app;')) {
  mn = mn.replace('function mountMeetingNotesRoutes(app) {', 
    'function mountMeetingNotesRoutes(app) {\n  _app = app;');
  mnFixes++;
  console.log('[MN 2] Store app reference on mount');
}

// Replace app._voicePower with _app && _app._voicePower in class methods
mn = mn.replace(
  /if \(app\._voicePower\) app\._voicePower\.autoStopForMeeting/g,
  'if (_app && _app._voicePower) _app._voicePower.autoStopForMeeting'
);
mn = mn.replace(
  /if \(app\._voicePower\) app\._voicePower\.autoRestartAfterMeeting/g,
  'if (_app && _app._voicePower) _app._voicePower.autoRestartAfterMeeting'
);
mnFixes++;
console.log('[MN 3] Fixed app references to use _app');

fs.writeFileSync(mnFile, mn);
try {
  require('child_process').execSync('node -c "' + mnFile + '"', { stdio: 'pipe' });
  console.log('[MN] Syntax OK (' + mnFixes + ' fixes)');
} catch (e) {
  console.error('[MN] SYNTAX ERROR:', e.stderr ? e.stderr.toString().slice(0, 300) : e.message);
}

// Fix meeting-proxy.js
const mpFile = '/Users/nivesh/capy-bridge/modules/meeting-proxy.js';
let mp = fs.readFileSync(mpFile, 'utf8');
let mpFixes = 0;

// Check if proxy has same issue
if (mp.includes('app._voicePower') && !mp.includes('let _app')) {
  // Add module-level _app variable
  const proxyActiveLine = mp.match(/let activeProxy\s*=\s*null;/);
  if (proxyActiveLine) {
    mp = mp.replace(proxyActiveLine[0], proxyActiveLine[0] + '\nlet _app = null;');
    mpFixes++;
    console.log('[MP 1] Added module-level _app variable');
  }

  // Store app in mount function
  if (!mp.includes('_app = app;')) {
    mp = mp.replace('function mountMeetingProxyRoutes(app) {', 
      'function mountMeetingProxyRoutes(app) {\n  _app = app;');
    mpFixes++;
    console.log('[MP 2] Store app reference on mount');
  }

  // Replace app._voicePower references
  mp = mp.replace(
    /if \(app\._voicePower\) app\._voicePower\.autoStopForMeeting/g,
    'if (_app && _app._voicePower) _app._voicePower.autoStopForMeeting'
  );
  mp = mp.replace(
    /if \(app\._voicePower\) app\._voicePower\.autoRestartAfterMeeting/g,
    'if (_app && _app._voicePower) _app._voicePower.autoRestartAfterMeeting'
  );
  mpFixes++;
  console.log('[MP 3] Fixed app references to use _app');

  fs.writeFileSync(mpFile, mp);
  try {
    require('child_process').execSync('node -c "' + mpFile + '"', { stdio: 'pipe' });
    console.log('[MP] Syntax OK (' + mpFixes + ' fixes)');
  } catch (e) {
    console.error('[MP] SYNTAX ERROR:', e.stderr ? e.stderr.toString().slice(0, 300) : e.message);
  }
}

console.log('\n=== Done ===');