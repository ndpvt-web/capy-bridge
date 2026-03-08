// fix-whisper-path.js — Fix Whisper API endpoint path
// Correct: /api/v1/openai/v1/audio/transcriptions (matching capy-voice.js)
// Wrong:   /api/v1/openai/audio/transcriptions (missing /v1/)
const fs = require('fs');

const files = [
  '/Users/nivesh/capy-bridge/modules/meeting-notes.js',
  '/Users/nivesh/capy-bridge/modules/meeting-proxy.js',
];

const wrong = '/api/v1/openai/audio/transcriptions';
const correct = '/api/v1/openai/v1/audio/transcriptions';

for (const file of files) {
  let code = fs.readFileSync(file, 'utf8');
  if (code.includes(wrong)) {
    code = code.replace(wrong, correct);
    fs.writeFileSync(file, code);
    console.log('[Fixed] ' + file.split('/').pop() + ': Whisper API path corrected');
  } else if (code.includes(correct)) {
    console.log('[OK] ' + file.split('/').pop() + ': path already correct');
  } else {
    console.log('[SKIP] ' + file.split('/').pop() + ': no Whisper path found');
  }
}

// Also check for any other wrong API paths (bedrock, etc.)
const meetingProxy = fs.readFileSync(files[1], 'utf8');
const bedrockMatch = meetingProxy.match(/path: '([^']*bedrock[^']*)'/);
if (bedrockMatch) {
  console.log('[Info] Bedrock path: ' + bedrockMatch[1]);
}

// Verify syntax
for (const file of files) {
  try {
    require('child_process').execSync('node -c "' + file + '"', { stdio: 'pipe' });
    console.log('[Syntax] ' + file.split('/').pop() + ': OK');
  } catch (e) {
    console.error('[Syntax] ' + file.split('/').pop() + ': ERROR');
  }
}
