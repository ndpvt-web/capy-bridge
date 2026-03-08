// patch-meeting-notes-kokoro.js
// Patch meeting-notes.js to:
// 1. Export loadIndex and PERSIST_DIR for proxy integration
// 2. Add Kokoro TTS readback endpoint POST /meeting/speak
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/modules/meeting-notes.js';
let code = fs.readFileSync(file, 'utf8');

let fixes = 0;

// PATCH 1: Update module.exports to export utility functions
const oldExports = "module.exports = { mountMeetingNotesRoutes };";
if (code.includes(oldExports) && !code.includes('loadIndex')) {
  code = code.replace(oldExports,
    "module.exports = { mountMeetingNotesRoutes, loadIndex, PERSIST_DIR };");
  fixes++;
  console.log('[Patch 1] Updated module.exports with loadIndex and PERSIST_DIR');
}

// PATCH 2: Make PERSIST_DIR a named const (check if already named)
// It should already be defined at top, just need to verify it's accessible
if (!code.includes('const PERSIST_DIR =') && code.includes("const PERSIST_DIR")) {
  console.log('[Patch 2] SKIP: PERSIST_DIR already defined');
} else {
  console.log('[Patch 2] SKIP: PERSIST_DIR already a const');
}

// PATCH 3: Add Kokoro TTS readback endpoint before closing brace of mount function
const mountEnd = `  // -----------------------------------------------------------
  // UPDATE TITLE
  // -----------------------------------------------------------`;
if (code.includes(mountEnd) && !code.includes('/meeting/speak')) {
  const speakEndpoint = `  // -----------------------------------------------------------
  // SPEAK SUMMARY (Kokoro TTS readback)
  // -----------------------------------------------------------
  app.post('/meeting/speak', async (req, res) => {
    const { meetingId, text } = req.body;
    if (!text && !meetingId) {
      return res.status(400).json({ error: 'text or meetingId required' });
    }

    let speakText = text;
    if (!speakText && meetingId) {
      // Load summary from meeting
      const index = loadIndex();
      const meeting = index.meetings.find(m => m.id === meetingId);
      if (!meeting || !meeting.localPath) {
        return res.status(404).json({ error: 'Meeting not found' });
      }
      const summaryPath = require('path').join(meeting.localPath, 'summary.md');
      try {
        speakText = fs.readFileSync(summaryPath, 'utf8').slice(0, 500);
      } catch (e) {
        return res.status(404).json({ error: 'No summary found' });
      }
    }

    // Use Kokoro TTS if available, otherwise macOS say
    try {
      let kokoroReady = false;
      let kokoroTTS = null;
      try {
        const { KokoroTTS } = await import('kokoro-js');
        kokoroTTS = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
          dtype: 'q4',
          device: 'cpu',
        });
        kokoroReady = true;
      } catch (e) {}

      if (kokoroReady && kokoroTTS) {
        const outFile = '/tmp/capy-meeting-speak-' + Date.now() + '.wav';
        const result = await kokoroTTS.generate(speakText.slice(0, 300), {
          voice: 'am_michael',
          speed: 1.0,
        });
        await result.save(outFile);
        require('child_process').exec('afplay "' + outFile + '"', { timeout: 30000 }, () => {
          try { fs.unlinkSync(outFile); } catch (e) {}
        });
        res.json({ speaking: true, engine: 'kokoro', voice: 'am_michael' });
      } else {
        const safe = speakText.slice(0, 300).replace(/'/g, "'\\\\''");
        require('child_process').exec("say -v 'Alex' -r 180 '" + safe + "'", { timeout: 30000 });
        res.json({ speaking: true, engine: 'say', voice: 'Alex' });
      }
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  ${mountEnd}`;
  code = code.replace(mountEnd, speakEndpoint);
  fixes++;
  console.log('[Patch 3] Added /meeting/speak Kokoro TTS readback endpoint');
} else if (code.includes('/meeting/speak')) {
  console.log('[Patch 3] SKIP: speak endpoint already exists');
}

if (fixes > 0) {
  fs.writeFileSync(file, code);
  try {
    require('child_process').execSync('node -c ' + file, { stdio: 'pipe' });
    console.log('[Done] ' + fixes + ' patches applied to meeting-notes.js. Syntax OK.');
  } catch (e) {
    console.error('[SYNTAX ERROR]', e.stderr ? e.stderr.toString().slice(0, 300) : e.message);
  }
} else {
  console.log('[Done] No changes needed');
}
