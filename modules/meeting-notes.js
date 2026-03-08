/**
 * Capy Meeting Notes Module
 *
 * Notion-style meeting notes: toggle recording from overlay,
 * continuous audio -> Whisper transcription -> AI-structured notes -> final summary.
 *
 * Pipeline:
 *   sox (30s WAV chunks) -> Whisper API (transcription) -> Sonnet 4.6 (extraction every 90s)
 *   On stop: Opus 4.6 generates comprehensive summary from full transcript.
 *
 * Storage:
 *   Temp chunks: /tmp/capy-meetings/<id>/chunks/  (deleted after meeting)
 *   Permanent:   ~/Documents/Capy Meetings/YYYY-MM-DD/<title>/
 *     - summary.md        (AI summary — human-readable)
 *     - transcript.md      (timestamped full transcript)
 *     - notes.json         (structured: topics, actions, decisions, key points)
 *     - metadata.json      (id, title, date, duration, stats)
 *   Index:        ~/Documents/Capy Meetings/index.json  (master list for fast lookup)
 *
 * Endpoints:
 *   POST /meeting/start   - Begin recording
 *   POST /meeting/stop    - Stop recording, generate summary, persist locally
 *   GET  /meeting/status  - Current meeting state
 *   GET  /meeting/list    - List all saved meetings (from index)
 *   GET  /meeting/:id     - Get completed meeting details
 *   POST /meeting/title   - Update meeting title
 */

const { execSync, exec, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const os = require('os');
const { emitOverlayEvent } = require('./voice-assistant');

// AI Gateway (same as computer-use / voice-assistant modules)
const AI_GATEWAY_KEY = 'cc00f875633a4dca884e24f5ab6e0106';
const AI_GATEWAY_HOST = 'ai-gateway.happycapy.ai';

// Storage paths
const TMP_DIR = '/tmp/capy-meetings';                                        // temp chunks (ephemeral)
const PERSIST_DIR = path.join(os.homedir(), 'Documents', 'Capy Meetings');   // permanent storage
const INDEX_PATH = path.join(PERSIST_DIR, 'index.json');

// Ensure permanent storage dir exists
fs.mkdirSync(PERSIST_DIR, { recursive: true });

// ============================================================
// INDEX — master meeting list for fast lookups
// ============================================================

function loadIndex() {
  try {
    if (fs.existsSync(INDEX_PATH)) {
      return JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8'));
    }
  } catch (e) {
    console.error('[Meeting] Index parse error, rebuilding:', e.message);
  }
  return { meetings: [], version: 1 };
}

function saveIndex(index) {
  fs.writeFileSync(INDEX_PATH, JSON.stringify(index, null, 2));
}

function addToIndex(meeting) {
  const index = loadIndex();
  // Remove existing entry with same id (in case of re-save)
  index.meetings = index.meetings.filter(m => m.id !== meeting.id);
  index.meetings.unshift({
    id: meeting.id,
    title: meeting.title,
    date: new Date(meeting.startTime).toISOString().split('T')[0],
    startTime: meeting.startTime,
    endTime: meeting.endTime,
    duration: meeting.duration,
    chunkCount: meeting.chunks.length,
    status: meeting.status,
    localPath: meeting.persistDir,
    hasTranscript: !!meeting.fullTranscript.trim(),
    hasSummary: !!meeting.summary.trim(),
    topicCount: meeting.notes.topics.length,
    actionCount: meeting.notes.actionItems.length,
  });
  // Keep sorted by date (newest first)
  index.meetings.sort((a, b) => b.startTime - a.startTime);
  saveIndex(index);
}

// ============================================================
// MEETING SESSION
// ============================================================

let activeMeeting = null;
let _app = null;

class MeetingSession {
  constructor() {
    this.id = crypto.randomUUID();
    this.title = 'Meeting ' + new Date().toLocaleString('en-US', {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
    this.startTime = Date.now();
    this.endTime = null;
    this.status = 'recording';
      // Auto-pause voice agent to prevent interference
      if (_app && _app._voicePower) _app._voicePower.autoStopForMeeting('meeting-notes'); // recording | processing | done | error
    this.tmpDir = path.join(TMP_DIR, this.id);
    this.chunksDir = path.join(this.tmpDir, 'chunks');
    this.persistDir = null;     // set on finalize
    this.chunks = [];           // { index, wavPath, transcript, startOffset }
    this.fullTranscript = '';
    this.notes = { topics: [], actionItems: [], decisions: [], keyPoints: [] };
    this.summary = '';
    this.chunkProcess = null;   // current sox child process
    this.chunkIndex = 0;
    this.stopped = false;
    this.extractionPending = false;
    this.whisperLang = 'auto';

    // Create temp directories for chunks
    fs.mkdirSync(this.chunksDir, { recursive: true });
  }

  get duration() {
    const end = this.endTime || Date.now();
    return Math.round((end - this.startTime) / 1000);
  }

  // Start the chunk recording loop
  startRecording() {
    console.log(`[Meeting] Started: ${this.id} (${this.title})`);
    emitOverlayEvent({ type: 'meeting_start', meetingId: this.id, timestamp: this.startTime });
    this.recordNextChunk();
  }

  recordNextChunk() {
    if (this.stopped) return;

    const chunkFile = path.join(this.chunksDir, `chunk_${String(this.chunkIndex).padStart(3, '0')}.wav`);
    const startOffset = this.duration;

    // sox -d = default input (microphone)
    // -r 16000 -c 1 -b 16 = 16kHz mono 16-bit (Whisper optimal)
    // trim 0 30 = record 30 seconds
    this.chunkProcess = spawn('sox', [
      '-d',                 // default audio input
      '-r', '16000',        // 16kHz sample rate
      '-c', '1',            // mono
      '-b', '16',           // 16-bit
      '-t', 'wav',          // WAV format
      chunkFile,
      'trim', '0', '30',   // 30-second chunks
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const currentIndex = this.chunkIndex;
    this.chunkIndex++;

    this.chunkProcess.on('close', (code) => {
      if (this.stopped && code !== 0) {
        // Expected - we killed the process on stop
      }

      // Check if chunk file was created and has content
      try {
        const stats = fs.statSync(chunkFile);
        if (stats.size > 1000) { // At least 1KB (ignore empty/tiny files)
          const chunk = { index: currentIndex, wavPath: chunkFile, transcript: '', startOffset };
          this.chunks.push(chunk);

          emitOverlayEvent({
            type: 'meeting_chunk',
            meetingId: this.id,
            chunkIndex: currentIndex,
            duration: 30,
          });

          // Transcribe asynchronously
          this.transcribeChunk(chunk).catch(err => {
            console.error(`[Meeting] Transcription error chunk ${currentIndex}:`, err.message);
            chunk.transcript = '[transcription failed]';
          });
        }
      } catch (e) {
        // File doesn't exist or too small - skip
      }

      // Record next chunk if still active
      if (!this.stopped) {
        this.recordNextChunk();
      }
    });

    this.chunkProcess.on('error', (err) => {
      console.error('[Meeting] sox error:', err.message);
      if (!this.stopped) {
        emitOverlayEvent({
          type: 'meeting_error',
          meetingId: this.id,
          error: 'Audio recording error: ' + err.message,
        });
      }
    });
  }

  // Transcribe a chunk via Whisper API
  async transcribeChunk(chunk) {
    // File size check - skip tiny/silent chunks
    try {
      const stats = fs.statSync(chunk.wavPath);
      if (stats.size < 5000) {
        chunk.transcript = '';
        return;
      }
    } catch (e) {
      chunk.transcript = '[file error]';
      return;
    }

    let transcript = '';
    try {
      transcript = await new Promise((resolve, reject) => {
        // Use async exec to avoid blocking the event loop
        const whisperBin = '/opt/homebrew/bin/whisper-cli';
        const modelPath = path.join(os.homedir(), '.capy-voice', 'ggml-base.bin');

        if (fs.existsSync(whisperBin) && fs.existsSync(modelPath)) {
          exec(
            `"${whisperBin}" -m "${modelPath}" -f "${chunk.wavPath}" -np -nt -l ${this.whisperLang} 2>/dev/null`,
            { timeout: 35000, maxBuffer: 10 * 1024 * 1024 },
            (err, stdout, stderr) => {
              if (err) {
                // Fallback: try cloud API
                exec(
                  `curl -s -X POST -H "Authorization: Bearer ${AI_GATEWAY_KEY}" -F "file=@${chunk.wavPath}" -F "model=whisper-1" "https://${AI_GATEWAY_HOST}/api/v1/openai/v1/audio/transcriptions"`,
                  { timeout: 35000 },
                  (err2, stdout2) => {
                    if (err2) { reject(err2); return; }
                    try {
                      const parsed = JSON.parse(stdout2.trim());
                      resolve(parsed.text || '');
                    } catch (e) {
                      resolve(stdout2.trim());
                    }
                  }
                );
                return;
              }
              resolve(stdout.trim());
            }
          );
        } else {
          // No local whisper - cloud fallback
          exec(
            `curl -s -X POST -H "Authorization: Bearer ${AI_GATEWAY_KEY}" -F "file=@${chunk.wavPath}" -F "model=whisper-1" "https://${AI_GATEWAY_HOST}/api/v1/openai/v1/audio/transcriptions"`,
            { timeout: 35000 },
            (err, stdout) => {
              if (err) { reject(err); return; }
              try {
                const parsed = JSON.parse(stdout.trim());
                resolve(parsed.text || '');
              } catch (e) {
                resolve(stdout.trim());
              }
            }
          );
        }
      });
    } catch (e) {
      console.error(`[Meeting] Transcription error chunk ${chunk.index}:`, e.message ? e.message.slice(0, 100) : e);
      chunk.transcript = '[transcription failed]';
      return;
    }

    chunk.transcript = transcript;
    this.fullTranscript += (this.fullTranscript ? '\n' : '') + transcript;

    console.log(`[Meeting] Chunk ${chunk.index} transcribed: ${transcript.slice(0, 80)}...`);

    emitOverlayEvent({
      type: 'meeting_transcript',
      meetingId: this.id,
      chunkIndex: chunk.index,
      text: transcript,
    });

    // Extract notes every 3 chunks (90 seconds)
    if (this.chunks.length > 0 && this.chunks.length % 3 === 0 && !this.extractionPending) {
      this.extractionPending = true;
      this.extractNotes().catch(err => {
        console.error('[Meeting] Extraction error:', err.message);
      }).finally(() => {
        this.extractionPending = false;
      });
    }

    return transcript;
  }

  // Extract structured notes via Sonnet 4.6
  async extractNotes() {
    const recentChunks = this.chunks.slice(-3);
    const recentText = recentChunks.map(c => c.transcript).filter(Boolean).join('\n');

    if (!recentText.trim()) return;

    const payload = JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 1000,
      system: `You are a meeting notes assistant. Extract structured notes from the transcript segment.
Return ONLY valid JSON with this exact structure:
{"topics":["topic1"],"actionItems":["action1"],"decisions":["decision1"],"keyPoints":["point1"]}
Each array can be empty if nothing relevant was found. Keep items concise (1 sentence max).
Do not include items already covered in the existing notes context.`,
      messages: [{
        role: 'user',
        content: `Existing notes context:\n${JSON.stringify(this.notes)}\n\nNew transcript segment:\n${recentText}\n\nExtract new structured notes from this segment:`,
      }],
    });

    const result = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: AI_GATEWAY_HOST,
        port: 443,
        path: '/api/v1/bedrock/model/claude-sonnet-4-6/invoke',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${AI_GATEWAY_KEY}`,
          'Content-Length': Buffer.byteLength(payload),
        },
      }, (res) => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
          if (res.statusCode >= 400) {
            reject(new Error(`Sonnet API ${res.statusCode}: ${body.slice(0, 200)}`));
            return;
          }
          try {
            const data = JSON.parse(body);
            const text = data.content?.[0]?.text || '{}';
            const jsonMatch = text.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
              resolve(JSON.parse(jsonMatch[0]));
            } else {
              resolve({});
            }
          } catch (e) {
            reject(new Error('Parse error: ' + e.message));
          }
        });
      });

      req.on('error', reject);
      req.setTimeout(30000, () => { req.destroy(); reject(new Error('Extraction timeout')); });
      req.write(payload);
      req.end();
    });

    // Merge new notes with existing
    if (result.topics) this.notes.topics.push(...result.topics);
    if (result.actionItems) this.notes.actionItems.push(...result.actionItems);
    if (result.decisions) this.notes.decisions.push(...result.decisions);
    if (result.keyPoints) this.notes.keyPoints.push(...result.keyPoints);

    console.log(`[Meeting] Notes extracted: ${result.topics?.length || 0} topics, ${result.actionItems?.length || 0} actions`);

    emitOverlayEvent({
      type: 'meeting_notes',
      meetingId: this.id,
      notes: this.notes,
    });

    return this.notes;
  }

  // Generate final summary via Opus 4.6
  async generateSummary() {
    if (!this.fullTranscript.trim()) {
      this.summary = 'No transcript content was captured.';
      return this.summary;
    }

    // Truncate transcript if extremely long (>50k chars ~ 12k tokens)
    const transcript = this.fullTranscript.length > 50000
      ? this.fullTranscript.slice(0, 25000) + '\n\n[...middle section omitted for length...]\n\n' + this.fullTranscript.slice(-25000)
      : this.fullTranscript;

    const payload = JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 2000,
      system: `You are a professional meeting notes assistant. Generate a comprehensive but concise meeting summary.

Format the summary in clean markdown:
# Meeting Summary
## Key Points
## Action Items
## Decisions Made
## Discussion Topics
## Next Steps

Be concise — each bullet point should be 1-2 sentences max. Focus on what matters.`,
      messages: [{
        role: 'user',
        content: `Meeting: "${this.title}"
Duration: ${Math.round(this.duration / 60)} minutes
Date: ${new Date(this.startTime).toLocaleDateString()}

Structured notes extracted during meeting:
${JSON.stringify(this.notes, null, 2)}

Full transcript:
${transcript}

Generate a comprehensive meeting summary:`,
      }],
    });

    const summary = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: AI_GATEWAY_HOST,
        port: 443,
        path: '/api/v1/bedrock/model/claude-opus-4-6/invoke',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${AI_GATEWAY_KEY}`,
          'Content-Length': Buffer.byteLength(payload),
        },
      }, (res) => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
          if (res.statusCode >= 400) {
            reject(new Error(`Opus API ${res.statusCode}: ${body.slice(0, 200)}`));
            return;
          }
          try {
            const data = JSON.parse(body);
            resolve(data.content?.[0]?.text || 'Summary generation failed.');
          } catch (e) {
            reject(new Error('Parse error: ' + e.message));
          }
        });
      });

      req.on('error', reject);
      req.setTimeout(60000, () => { req.destroy(); reject(new Error('Summary timeout')); });
      req.write(payload);
      req.end();
    });

    this.summary = summary;
    console.log(`[Meeting] Summary generated (${summary.length} chars)`);
    return summary;
  }

  // ============================================================
  // PERSIST — save final meeting to ~/Documents/Capy Meetings/
  // ============================================================
  persistLocally() {
    const date = new Date(this.startTime);
    const dateStr = date.toISOString().split('T')[0]; // YYYY-MM-DD

    // Sanitize title for filesystem: remove special chars, limit length
    const safeTitle = this.title
      .replace(/[<>:"/\\|?*]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'Untitled';

    // ~/Documents/Capy Meetings/2026-03-07/Meeting Mar 7, 2:30 PM/
    const meetingDir = path.join(PERSIST_DIR, dateStr, safeTitle);
    fs.mkdirSync(meetingDir, { recursive: true });
    this.persistDir = meetingDir;

    // 1. summary.md — the main human-readable file
    const durationMin = Math.round(this.duration / 60);
    const summaryMd = [
      `# ${this.title}`,
      ``,
      `**Date:** ${date.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}`,
      `**Time:** ${date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`,
      `**Duration:** ${durationMin} minute${durationMin !== 1 ? 's' : ''}`,
      ``,
      `---`,
      ``,
      this.summary || '_No summary generated._',
    ].join('\n');
    fs.writeFileSync(path.join(meetingDir, 'summary.md'), summaryMd);

    // 2. transcript.md — timestamped full transcript
    const transcriptLines = [];
    transcriptLines.push(`# Transcript: ${this.title}`);
    transcriptLines.push(`_${date.toLocaleDateString()} | ${durationMin} min | ${this.chunks.length} segments_\n`);
    for (const chunk of this.chunks) {
      const mins = Math.floor(chunk.startOffset / 60);
      const secs = chunk.startOffset % 60;
      const ts = `[${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}]`;
      if (chunk.transcript && chunk.transcript !== '[transcription failed]') {
        transcriptLines.push(`${ts} ${chunk.transcript}`);
      } else {
        transcriptLines.push(`${ts} _[inaudible]_`);
      }
    }
    fs.writeFileSync(path.join(meetingDir, 'transcript.md'), transcriptLines.join('\n'));

    // 3. notes.json — structured data for programmatic access
    fs.writeFileSync(path.join(meetingDir, 'notes.json'), JSON.stringify(this.notes, null, 2));

    // 4. metadata.json — meeting metadata
    const metadata = {
      id: this.id,
      title: this.title,
      date: dateStr,
      startTime: this.startTime,
      endTime: this.endTime,
      duration: this.duration,
      durationMinutes: durationMin,
      chunkCount: this.chunks.length,
      status: this.status,
      localPath: meetingDir,
      wordCount: this.fullTranscript.split(/\s+/).filter(Boolean).length,
      stats: {
        topics: this.notes.topics.length,
        actionItems: this.notes.actionItems.length,
        decisions: this.notes.decisions.length,
        keyPoints: this.notes.keyPoints.length,
      },
    };
    fs.writeFileSync(path.join(meetingDir, 'metadata.json'), JSON.stringify(metadata, null, 2));

    // 5. Update master index
    addToIndex(this);

    console.log(`[Meeting] Persisted to ${meetingDir}`);
    return meetingDir;
  }

  // Clean up temp chunk files
  cleanupTemp() {
    try {
      fs.rmSync(this.tmpDir, { recursive: true, force: true });
      console.log(`[Meeting] Temp files cleaned: ${this.tmpDir}`);
    } catch (e) {
      console.error('[Meeting] Cleanup error:', e.message);
    }
  }

  // Stop recording and finalize
  async stop() {
    this.stopped = true;

    // Kill current sox process
    if (this.chunkProcess) {
      try { this.chunkProcess.kill('SIGTERM'); } catch (e) {}
      this.chunkProcess = null;
    }

    // Wait a moment for the last chunk to finalize
    await new Promise(r => setTimeout(r, 1000));

    // Process any remaining untranscribed chunks
    for (const chunk of this.chunks) {
      if (!chunk.transcript) {
        try {
          await this.transcribeChunk(chunk);
        } catch (e) {
          chunk.transcript = '[transcription failed]';
        }
      }
    }

    // Extract final notes if we have new content
    if (this.chunks.length % 3 !== 0 && this.chunks.length > 0) {
      try { await this.extractNotes(); } catch (e) {}
    }

    // Generate summary
    this.status = 'processing';

    emitOverlayEvent({
      type: 'meeting_processing',
      meetingId: this.id,
      message: 'Generating summary...',
    });

    try {
      await this.generateSummary();
      this.status = 'done';
      // Auto-restart voice agent
      if (_app && _app._voicePower) _app._voicePower.autoRestartAfterMeeting('meeting-notes');
    } catch (err) {
      console.error('[Meeting] Summary generation failed:', err.message);
      this.summary = 'Summary generation failed: ' + err.message;
      this.status = 'error';
    }

    this.endTime = Date.now();

    // Persist to permanent local storage
    let localPath = null;
    try {
      localPath = this.persistLocally();
    } catch (err) {
      console.error('[Meeting] Persist error:', err.message);
    }

    // Clean up temp chunk WAVs (large files, no longer needed)
    this.cleanupTemp();

    emitOverlayEvent({
      type: 'meeting_summary',
      meetingId: this.id,
      summary: this.summary,
      notes: this.notes,
    });

    emitOverlayEvent({
      type: 'meeting_stop',
      meetingId: this.id,
      duration: this.duration,
      chunkCount: this.chunks.length,
      localPath,
    });

    console.log(`[Meeting] Stopped: ${this.id} (${this.duration}s, ${this.chunks.length} chunks)`);
    return { summary: this.summary, notes: this.notes, duration: this.duration, localPath };
  }
}

// ============================================================
// ROUTES
// ============================================================

function mountMeetingNotesRoutes(app) {
  _app = app;

  // Check sox availability on startup
  let soxAvailable = false;
  try {
    execSync('which sox', { stdio: 'pipe' });
    soxAvailable = true;
    console.log('[MeetingNotes] sox found - meeting recording available');
  } catch (e) {
    console.warn('[MeetingNotes] sox not found - meeting recording will not work');
  }

  // Log storage location
  console.log(`[MeetingNotes] Storage: ${PERSIST_DIR}`);
  const index = loadIndex();
  if (index.meetings.length > 0) {
    console.log(`[MeetingNotes] ${index.meetings.length} past meeting(s) indexed`);
  }

  // -----------------------------------------------------------
  // START MEETING
  // -----------------------------------------------------------
  app.post('/meeting/start', (req, res) => {
    if (!soxAvailable) {
      return res.status(500).json({ error: 'sox not installed. Run: brew install sox' });
    }
    if (activeMeeting && activeMeeting.status === 'recording') {
      return res.status(409).json({
        error: 'Meeting already in progress',
        meetingId: activeMeeting.id,
        duration: activeMeeting.duration,
      });
    }

    activeMeeting = new MeetingSession();
    if (req.body.title) activeMeeting.title = req.body.title;
    if (req.body.language) activeMeeting.whisperLang = req.body.language;
    activeMeeting.startRecording();

    res.json({
      meetingId: activeMeeting.id,
      title: activeMeeting.title,
      status: 'recording',
    });
  });

  // -----------------------------------------------------------
  // STOP MEETING
  // -----------------------------------------------------------
  app.post('/meeting/stop', async (req, res) => {
    if (!activeMeeting || activeMeeting.status !== 'recording') {
      return res.status(400).json({ error: 'No meeting in progress' });
    }

    const meeting = activeMeeting;
    activeMeeting = null;

    try {
      const result = await meeting.stop();
      res.json({
        meetingId: meeting.id,
        title: meeting.title,
        duration: meeting.duration,
        chunkCount: meeting.chunks.length,
        status: meeting.status,
        summary: result.summary,
        notes: result.notes,
        localPath: result.localPath,
      });
    } catch (err) {
      res.status(500).json({ error: 'Stop failed: ' + err.message });
    }
  });

  // -----------------------------------------------------------
  // MEETING STATUS
  // -----------------------------------------------------------
  app.get('/meeting/status', (req, res) => {
    if (!activeMeeting) {
      return res.json({ recording: false });
    }
    res.json({
      recording: activeMeeting.status === 'recording',
      meetingId: activeMeeting.id,
      title: activeMeeting.title,
      status: activeMeeting.status,
      duration: activeMeeting.duration,
      chunkCount: activeMeeting.chunks.length,
      transcribedChunks: activeMeeting.chunks.filter(c => c.transcript).length,
      notes: activeMeeting.notes,
      transcript: activeMeeting.fullTranscript,
    });
  });

  // -----------------------------------------------------------
  // LIST MEETINGS — reads from persistent index
  // -----------------------------------------------------------
  app.get('/meeting/list', (req, res) => {
    try {
      const index = loadIndex();
      res.json({ meetings: index.meetings, storageDir: PERSIST_DIR });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // -----------------------------------------------------------
  // SEARCH MEETINGS (title + content)
  // -----------------------------------------------------------
  app.get('/meeting/search', (req, res) => {
    const q = (req.query.q || '').trim().toLowerCase();
    if (!q) return res.json({ results: [] });

    const index = loadIndex();
    const results = [];

    for (const m of index.meetings) {
      if (!m.hasSummary || !m.localPath) continue;

      const titleMatch = m.title.toLowerCase().includes(q);
      let contentMatch = false;
      let snippet = '';

      if (!titleMatch) {
        try {
          const summaryPath = path.join(m.localPath, 'summary.md');
          if (fs.existsSync(summaryPath)) {
            const content = fs.readFileSync(summaryPath, 'utf8');
            const lc = content.toLowerCase();
            const idx = lc.indexOf(q);
            if (idx >= 0) {
              contentMatch = true;
              const start = Math.max(0, idx - 40);
              const end = Math.min(content.length, idx + q.length + 40);
              snippet = (start > 0 ? '...' : '') + content.slice(start, end).replace(/\n/g, ' ') + (end < content.length ? '...' : '');
            }
          }
        } catch (e) {}

        if (!contentMatch) {
          try {
            const transcriptPath = path.join(m.localPath, 'transcript.md');
            if (fs.existsSync(transcriptPath)) {
              const content = fs.readFileSync(transcriptPath, 'utf8');
              const lc = content.toLowerCase();
              const idx = lc.indexOf(q);
              if (idx >= 0) {
                contentMatch = true;
                const start = Math.max(0, idx - 40);
                const end = Math.min(content.length, idx + q.length + 40);
                snippet = (start > 0 ? '...' : '') + content.slice(start, end).replace(/\n/g, ' ') + (end < content.length ? '...' : '');
              }
            }
          } catch (e) {}
        }
      }

      if (titleMatch || contentMatch) {
        results.push({
          id: m.id,
          title: m.title,
          date: m.date,
          startTime: m.startTime,
          duration: m.duration,
          topicCount: m.topicCount,
          actionCount: m.actionCount,
          hasSummary: m.hasSummary,
          matchType: titleMatch ? 'title' : 'content',
          snippet: snippet || '',
        });
      }
    }

    res.json({ results, query: q });
  });

  // -----------------------------------------------------------
  // GET MEETING BY ID — reads from persistent storage
  // -----------------------------------------------------------
  app.get('/meeting/:id', (req, res) => {
    const index = loadIndex();
    const entry = index.meetings.find(m => m.id === req.params.id);

    if (!entry || !entry.localPath) {
      return res.status(404).json({ error: 'Meeting not found' });
    }

    const meetingDir = entry.localPath;
    if (!fs.existsSync(meetingDir)) {
      return res.status(404).json({ error: 'Meeting files not found at ' + meetingDir });
    }

    try {
      const metadata = fs.existsSync(path.join(meetingDir, 'metadata.json'))
        ? JSON.parse(fs.readFileSync(path.join(meetingDir, 'metadata.json'), 'utf8'))
        : entry;
      const transcript = fs.existsSync(path.join(meetingDir, 'transcript.md'))
        ? fs.readFileSync(path.join(meetingDir, 'transcript.md'), 'utf8')
        : '';
      const notes = fs.existsSync(path.join(meetingDir, 'notes.json'))
        ? JSON.parse(fs.readFileSync(path.join(meetingDir, 'notes.json'), 'utf8'))
        : {};
      const summary = fs.existsSync(path.join(meetingDir, 'summary.md'))
        ? fs.readFileSync(path.join(meetingDir, 'summary.md'), 'utf8')
        : '';

      res.json({ ...metadata, transcript, notes, summary, localPath: meetingDir });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // -----------------------------------------------------------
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
        const safe = speakText.slice(0, 300).replace(/'/g, "'\\''" );
        const { exec } = require('child_process');
        exec("say -v 'Alex' -r 180 '" + safe + "'", { timeout: 30000 });
      }
      res.json({ speaking: true, engine, voice });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

    // -----------------------------------------------------------
  // UPDATE MEETING TITLE (active meeting)
  // -----------------------------------------------------------
  app.post('/meeting/title', (req, res) => {
    if (!activeMeeting) {
      return res.status(400).json({ error: 'No active meeting' });
    }
    const { title } = req.body;
    if (!title) {
      return res.status(400).json({ error: 'title required' });
    }
    activeMeeting.title = title;
    res.json({ meetingId: activeMeeting.id, title });
  });

  // -----------------------------------------------------------
  // UPDATE LANGUAGE (live)
  // -----------------------------------------------------------
  app.post('/meeting/language', (req, res) => {
    const lang = req.body.language || 'auto';
    if (activeMeeting && activeMeeting.status === 'recording') {
      activeMeeting.whisperLang = lang;
      console.log(`[Meeting] Language changed to: ${lang}`);
      return res.json({ language: lang });
    }
    res.json({ language: lang, note: 'No active meeting, will apply on next start' });
  });

  // -----------------------------------------------------------
  // RENAME SAVED MEETING
  // -----------------------------------------------------------
  app.post('/meeting/:id/rename', (req, res) => {
    const { title } = req.body;
    if (!title) return res.status(400).json({ error: 'title required' });

    const index = loadIndex();
    const entry = index.meetings.find(m => m.id === req.params.id);
    if (!entry) return res.status(404).json({ error: 'Meeting not found' });

    entry.title = title;
    // Update metadata.json on disk too
    if (entry.localPath) {
      const metaPath = path.join(entry.localPath, 'metadata.json');
      if (fs.existsSync(metaPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
          meta.title = title;
          fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
        } catch (e) {}
      }
    }
    fs.writeFileSync(INDEX_PATH, JSON.stringify(index, null, 2));
    res.json({ id: req.params.id, title });
  });

  // -----------------------------------------------------------
  // DELETE SAVED MEETING
  // -----------------------------------------------------------
  app.delete('/meeting/:id', (req, res) => {
    const index = loadIndex();
    const idx = index.meetings.findIndex(m => m.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Meeting not found' });

    const entry = index.meetings[idx];
    // Remove files from disk
    if (entry.localPath && fs.existsSync(entry.localPath)) {
      try { fs.rmSync(entry.localPath, { recursive: true, force: true }); } catch (e) {}
    }
    // Remove from index
    index.meetings.splice(idx, 1);
    fs.writeFileSync(INDEX_PATH, JSON.stringify(index, null, 2));
    console.log(`[Meeting] Deleted: ${entry.id} (${entry.title})`);
    res.json({ deleted: true, id: req.params.id });
  });
}

module.exports = { mountMeetingNotesRoutes, loadIndex };
