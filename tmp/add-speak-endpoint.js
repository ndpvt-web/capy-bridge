// add-speak-endpoint.js
// Add /meeting/speak Kokoro TTS readback endpoint to meeting-notes.js
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/modules/meeting-notes.js';
let code = fs.readFileSync(file, 'utf8');

const marker = `  // -----------------------------------------------------------
  // UPDATE MEETING TITLE
  // -----------------------------------------------------------`;

if (code.includes(marker) && !code.includes('/meeting/speak')) {
  const speakEndpoint = `  // -----------------------------------------------------------
  // SPEAK MEETING SUMMARY (Kokoro TTS)
  // -----------------------------------------------------------
  app.post('/meeting/speak', async (req, res) => {
    const { meetingId, text } = req.body;
    if (!text && !meetingId) {
      return res.status(400).json({ error: 'text or meetingId required' });
    }

    let speakText = text;
    if (!speakText && meetingId) {
      const index = loadIndex();
      const meeting = index.meetings.find(m => m.id === meetingId);
      if (!meeting || !meeting.localPath) {
        return res.status(404).json({ error: 'Meeting not found' });
      }
      const summaryPath = path.join(meeting.localPath, 'summary.md');
      try {
        speakText = fs.readFileSync(summaryPath, 'utf8').slice(0, 500);
      } catch (e) {
        return res.status(404).json({ error: 'No summary found' });
      }
    }

    try {
      let engine = 'say';
      let voice = 'Alex';
      try {
        const { KokoroTTS } = await import('kokoro-js');
        const tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
          dtype: 'q4', device: 'cpu',
        });
        const outFile = '/tmp/capy-meeting-speak-' + Date.now() + '.wav';
        const result = await tts.generate(speakText.slice(0, 300), { voice: 'am_michael', speed: 1.0 });
        await result.save(outFile);
        const { exec } = require('child_process');
        exec('afplay "' + outFile + '"', { timeout: 30000 }, () => {
          try { fs.unlinkSync(outFile); } catch (e) {}
        });
        engine = 'kokoro';
        voice = 'am_michael';
      } catch (kokoroErr) {
        const safe = speakText.slice(0, 300).replace(/'/g, "'\\\\''" );
        const { exec } = require('child_process');
        exec("say -v 'Alex' -r 180 '" + safe + "'", { timeout: 30000 });
      }
      res.json({ speaking: true, engine, voice });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  ${marker}`;
  code = code.replace(marker, speakEndpoint);
  fs.writeFileSync(file, code);
  try {
    require('child_process').execSync('node -c ' + file, { stdio: 'pipe' });
    console.log('[Done] Added /meeting/speak endpoint. Syntax OK.');
  } catch (e) {
    console.error('[SYNTAX ERROR]', e.stderr ? e.stderr.toString().slice(0, 300) : e.message);
  }
} else if (code.includes('/meeting/speak')) {
  console.log('[Done] /meeting/speak already exists');
} else {
  console.log('[FAIL] Could not find insertion marker');
}
