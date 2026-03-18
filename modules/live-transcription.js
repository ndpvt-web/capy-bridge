/**
 * Live Transcription Module v2 - Production-grade streaming STT with speaker diarization
 *
 * Pipeline:
 *   sox (mic, 3s segments) -> silence gate -> whisper-cli (M1 optimized) -> hallucination filter -> speaker tracking -> SSE events
 *
 * Fixes from v1:
 *   - Silence gate: check RMS BEFORE sending to whisper (saves CPU, prevents hallucinations)
 *   - Whisper hallucination filter: blocklist of known artifacts ("you", "Thank you.", etc.)
 *   - identifySpeaker() always returns consistent {speaker, changed} or null
 *   - LLM name learning: fixed duplicate http/https code (uses only https)
 *   - Better noise threshold (0.01 RMS = speech, < 0.01 = silence)
 *   - Segment RMS logged for debugging
 *
 * Routes:
 *   POST /live/start  - Start live transcription
 *   POST /live/stop   - Stop and save transcript
 *   GET  /live/status - Current state
 *   GET  /live/transcript - Full transcript
 */

const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const crypto = require('crypto');

// Config
const WHISPER_BIN = '/opt/homebrew/bin/whisper-cli';
const WHISPER_MODEL = path.join(os.homedir(), '.capy-voice', 'ggml-base.en.bin');
const SEGMENT_DURATION = 3;       // seconds per segment
const MAX_CONCURRENT = 2;         // max parallel whisper processes
const MAX_QUEUE = 4;              // drop segments if queue exceeds this
const SAMPLE_RATE = 16000;        // 16kHz (optimal for whisper)
const SPEAKER_PROFILES_PATH = path.join(os.homedir(), 'capy-bridge', 'speaker-profiles.json');
const TRANSCRIPTS_DIR = path.join(os.tmpdir(), 'capy-live-transcripts');
const NAME_LEARN_INTERVAL = 10;   // learn names every N segments with actual speech

// Preferred audio input device for meeting capture (mic + system audio via BlackHole)
const PREFERRED_INPUT_DEVICE = 'Capy Aggregate Input';

// Detect best audio input device at startup
function detectAudioDevice() {
  try {
    const result = execSync('system_profiler SPAudioDataType 2>/dev/null', { timeout: 5000 }).toString();
    if (result.includes(PREFERRED_INPUT_DEVICE)) {
      console.log(`[LiveSTT] Audio device: "${PREFERRED_INPUT_DEVICE}" (mic + system audio)`);
      return PREFERRED_INPUT_DEVICE;
    }
    if (result.includes('BlackHole 2ch')) {
      console.log('[LiveSTT] Audio device: "BlackHole 2ch" (system audio only)');
      return 'BlackHole 2ch';
    }
  } catch {}
  console.log('[LiveSTT] Audio device: default (mic only)');
  return null; // use sox -d (default)
}

let detectedDevice = null; // lazy init on first use

// Silence gate - RMS below this = skip transcription entirely
const SILENCE_RMS_THRESHOLD = 0.008;

// Whisper hallucination blocklist - common artifacts on silence/noise
const WHISPER_HALLUCINATIONS = new Set([
  'you',
  'you.',
  'thank you',
  'thank you.',
  'thanks',
  'thanks.',
  'thanks for watching',
  'thanks for watching.',
  'thanks for watching!',
  'thank you for watching',
  'thank you for watching.',
  'bye',
  'bye.',
  'goodbye',
  'goodbye.',
  'okay',
  'okay.',
  'oh',
  'oh.',
  'uh',
  'um',
  'hmm',
  'huh',
  'so',
  'the',
  'i',
  'a',
  'is',
  'it',
  'to',
  'and',
  'the end',
  'the end.',
  'subtitles by',
  'subscribe',
  '...',
  '',
]);

// AI Gateway for LLM name learning
const AI_GATEWAY_KEY = 'cc00f875633a4dca884e24f5ab6e0106';
const AI_GATEWAY_HOST = 'ai-gateway.happycapy.ai';

// SSE broadcaster (set by mountRoutes)
let emitOverlayEvent = () => {};

// ============================================================
// Speaker Tracker - audio feature based clustering
// ============================================================

class SpeakerTracker {
  constructor() {
    this.speakers = [];       // { id, label, features: { avgRMS, avgZCR, spectralCentroid }, segmentCount }
    this.currentSpeaker = null;
    this.nextSpeakerId = 1;
    this.profiles = this.loadProfiles();
  }

  loadProfiles() {
    try {
      if (fs.existsSync(SPEAKER_PROFILES_PATH)) {
        const data = JSON.parse(fs.readFileSync(SPEAKER_PROFILES_PATH, 'utf8'));
        if (data && Array.isArray(data.speakers)) {
          // Restore nextSpeakerId from saved profiles
          const maxId = data.speakers.reduce((max, s) => {
            const num = parseInt(s.id?.replace('speaker_', '') || '0');
            return Math.max(max, num);
          }, 0);
          this.nextSpeakerId = maxId + 1;
          return data;
        }
      }
    } catch (err) {
      console.error('[LiveSTT] Failed to load speaker profiles:', err.message);
    }
    return { speakers: [], lastUpdated: null };
  }

  saveProfiles() {
    try {
      this.profiles.speakers = this.speakers.map(s => ({
        id: s.id,
        label: s.label,
        learnedName: s.learnedName || null,
        features: s.features,
        segmentCount: s.segmentCount,
      }));
      this.profiles.lastUpdated = new Date().toISOString();
      fs.writeFileSync(SPEAKER_PROFILES_PATH, JSON.stringify(this.profiles, null, 2));
    } catch (err) {
      console.error('[LiveSTT] Failed to save speaker profiles:', err.message);
    }
  }

  // Extract audio features from raw PCM (16-bit signed LE, mono, 16kHz)
  extractFeatures(pcmBuffer) {
    const samples = new Int16Array(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.length / 2);
    const len = samples.length;
    if (len < 100) return null;

    // RMS energy
    let sumSq = 0;
    for (let i = 0; i < len; i++) {
      const s = samples[i] / 32768;
      sumSq += s * s;
    }
    const avgRMS = Math.sqrt(sumSq / len);

    // Zero-crossing rate (correlates with pitch/frequency)
    let crossings = 0;
    for (let i = 1; i < len; i++) {
      if ((samples[i] >= 0 && samples[i - 1] < 0) || (samples[i] < 0 && samples[i - 1] >= 0)) {
        crossings++;
      }
    }
    const avgZCR = crossings / len;

    // Spectral centroid approximation via frame energy distribution
    const frameSize = 512;
    const numFrames = Math.floor(len / frameSize);
    let energySum = 0;
    let weightedSum = 0;
    for (let f = 0; f < numFrames; f++) {
      let frameEnergy = 0;
      const offset = f * frameSize;
      for (let i = 0; i < frameSize; i++) {
        const s = samples[offset + i] / 32768;
        frameEnergy += s * s;
      }
      energySum += frameEnergy;
      weightedSum += frameEnergy * f;
    }
    const spectralCentroid = energySum > 0 ? weightedSum / energySum : 0;

    return { avgRMS, avgZCR, spectralCentroid };
  }

  // Identify speaker from audio features
  // ALWAYS returns { speaker, changed, prev } or null (for silence)
  identifySpeaker(features) {
    if (!features || features.avgRMS < SILENCE_RMS_THRESHOLD) {
      // Silence - return null (caller should skip this segment)
      return null;
    }

    // Compare to existing speakers
    let bestMatch = null;
    let bestDist = Infinity;

    for (const speaker of this.speakers) {
      const dist = this.featureDistance(features, speaker.features);
      if (dist < bestDist) {
        bestDist = dist;
        bestMatch = speaker;
      }
    }

    // Threshold for "same speaker" - tuned for 2-6 speakers
    // 0.15 was too tight (each segment got different speaker with TTS)
    // 0.35 allows more variance within same speaker's 3s segments
    const SAME_SPEAKER_THRESHOLD = 0.35;

    if (bestMatch && bestDist < SAME_SPEAKER_THRESHOLD) {
      // Update running average of features
      const n = bestMatch.segmentCount;
      bestMatch.features.avgRMS = (bestMatch.features.avgRMS * n + features.avgRMS) / (n + 1);
      bestMatch.features.avgZCR = (bestMatch.features.avgZCR * n + features.avgZCR) / (n + 1);
      bestMatch.features.spectralCentroid = (bestMatch.features.spectralCentroid * n + features.spectralCentroid) / (n + 1);
      bestMatch.segmentCount++;

      const changed = this.currentSpeaker !== bestMatch;
      const prev = this.currentSpeaker;
      this.currentSpeaker = bestMatch;
      return { speaker: bestMatch, changed, prev };
    }

    // New speaker detected
    const newSpeaker = {
      id: `speaker_${this.nextSpeakerId}`,
      label: `Speaker ${this.nextSpeakerId}`,
      learnedName: null,
      features: { ...features },
      segmentCount: 1,
    };

    // Try to match with saved profiles
    if (this.profiles.speakers.length > 0) {
      for (const saved of this.profiles.speakers) {
        if (saved.features) {
          const dist = this.featureDistance(features, saved.features);
          if (dist < SAME_SPEAKER_THRESHOLD) {
            newSpeaker.label = saved.learnedName || saved.label;
            newSpeaker.learnedName = saved.learnedName;
            newSpeaker.id = saved.id || newSpeaker.id;
            break;
          }
        }
      }
    }

    this.nextSpeakerId++;
    this.speakers.push(newSpeaker);
    const prev = this.currentSpeaker;
    this.currentSpeaker = newSpeaker;
    return { speaker: newSpeaker, changed: true, prev };
  }

  featureDistance(a, b) {
    // Weighted Euclidean distance
    // Reduced ZCR weight (50->20) to avoid over-splitting same speaker
    // Increased spectral centroid weight for better speaker separation
    const dRMS = (a.avgRMS - b.avgRMS) * 3;     // energy weight
    const dZCR = (a.avgZCR - b.avgZCR) * 20;    // frequency weight (was 50, too aggressive)
    const dSC = (a.spectralCentroid - b.spectralCentroid) * 0.2;
    return Math.sqrt(dRMS * dRMS + dZCR * dZCR + dSC * dSC);
  }

  updateName(speakerId, name) {
    const speaker = this.speakers.find(s => s.id === speakerId);
    if (speaker) {
      speaker.learnedName = name;
      speaker.label = name;
      this.saveProfiles();
    }
  }

  getSpeakers() {
    return this.speakers.map(s => ({
      id: s.id,
      label: s.learnedName || s.label,
      segmentCount: s.segmentCount,
    }));
  }
}

// ============================================================
// Live Transcription Session
// ============================================================

class LiveTranscriptionSession {
  constructor(options = {}) {
    this.id = crypto.randomUUID();
    this.startTime = Date.now();
    this.status = 'active';

    // Audio device - allow override via options, else auto-detect
    if (!detectedDevice) {
      detectedDevice = detectAudioDevice();
    }
    this.audioDevice = options.device || detectedDevice;

    // Audio capture
    this.segmentDir = path.join(TRANSCRIPTS_DIR, this.id);
    fs.mkdirSync(this.segmentDir, { recursive: true });
    this.segmentIndex = 0;
    this.captureProcess = null;

    // Transcription queue
    this.queue = [];
    this.activeTranscriptions = 0;

    // Speaker tracking
    this.speakerTracker = new SpeakerTracker();

    // Transcript
    this.entries = [];     // { index, text, speaker, speakerLabel, timestamp, transcriptionMs }
    this.fullText = '';

    // Name learning
    this.segmentsSinceLearn = 0;
    this.isLearning = false;

    // Stats
    this.stats = {
      segmentsRecorded: 0,
      segmentsTranscribed: 0,
      segmentsDropped: 0,
      segmentsSilent: 0,
      segmentsFiltered: 0,
      avgTranscriptionMs: 0,
      speakersDetected: 0,
    };
  }

  start() {
    console.log(`[LiveSTT] Session ${this.id} starting...`);
    this.recordNextSegment();
  }

  recordNextSegment() {
    if (this.status !== 'active') return;

    const segFile = path.join(this.segmentDir, `seg_${String(this.segmentIndex).padStart(4, '0')}.wav`);
    const currentIndex = this.segmentIndex;
    this.segmentIndex++;
    this.stats.segmentsRecorded++;

    // Build sox args based on device
    const soxArgs = [];
    const device = this.audioDevice;
    if (device) {
      // Use specific coreaudio device
      soxArgs.push('-t', 'coreaudio', device);
    } else {
      soxArgs.push('-d');   // default audio input
    }
    soxArgs.push(
      '-r', String(SAMPLE_RATE),
      '-c', '1',              // mono (sox auto-mixes multi-channel)
      '-b', '16',             // 16-bit
      '-t', 'wav',
      segFile,
      'trim', '0', String(SEGMENT_DURATION),
    );

    // sox captures SEGMENT_DURATION seconds of audio
    this.captureProcess = spawn('sox', soxArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.captureProcess.on('close', (code) => {
      if (this.status !== 'active') return;

      // Check file exists and has content
      try {
        const stats = fs.statSync(segFile);
        if (stats.size > 500) {
          // *** SILENCE GATE: Check RMS before queueing to whisper ***
          this.checkAndEnqueue(currentIndex, segFile);
        } else {
          try { fs.unlinkSync(segFile); } catch {}
        }
      } catch {
        try { fs.unlinkSync(segFile); } catch {}
      }

      // Start next segment immediately (no gap)
      this.recordNextSegment();
    });

    this.captureProcess.on('error', (err) => {
      console.error('[LiveSTT] sox error:', err.message);
      if (this.status === 'active') {
        setTimeout(() => this.recordNextSegment(), 500);
      }
    });
  }

  // Check audio RMS before sending to whisper (silence gate)
  checkAndEnqueue(index, wavPath) {
    try {
      const rawBuf = execSync(
        `sox "${wavPath}" -t raw -r ${SAMPLE_RATE} -c 1 -b 16 -e signed-integer -`,
        { maxBuffer: SAMPLE_RATE * 2 * SEGMENT_DURATION + 1000, timeout: 5000 }
      );

      const features = this.speakerTracker.extractFeatures(rawBuf);
      if (!features || features.avgRMS < SILENCE_RMS_THRESHOLD) {
        // Silence - skip transcription entirely
        this.stats.segmentsSilent++;
        try { fs.unlinkSync(wavPath); } catch {}
        return;
      }

      // Audio has speech - queue for transcription with pre-computed features
      this.enqueueTranscription(index, wavPath, features);
    } catch (err) {
      console.error(`[LiveSTT] RMS check failed for segment ${index}:`, err.message);
      // If RMS check fails, still try to transcribe (fail open)
      this.enqueueTranscription(index, wavPath, null);
    }
  }

  enqueueTranscription(index, wavPath, features) {
    // Drop if queue is too long (prevents backlog)
    if (this.queue.length >= MAX_QUEUE) {
      this.stats.segmentsDropped++;
      try { fs.unlinkSync(wavPath); } catch {}
      return;
    }

    this.queue.push({ index, wavPath, features });
    this.processQueue();
  }

  processQueue() {
    while (this.activeTranscriptions < MAX_CONCURRENT && this.queue.length > 0) {
      const item = this.queue.shift();
      this.activeTranscriptions++;
      this.transcribeSegment(item.index, item.wavPath, item.features).finally(() => {
        this.activeTranscriptions--;
        this.processQueue();
      });
    }
  }

  async transcribeSegment(index, wavPath, precomputedFeatures) {
    const t0 = Date.now();

    try {
      // Use pre-computed features from silence gate, or extract fresh
      let features = precomputedFeatures;
      if (!features) {
        try {
          const rawBuf = execSync(
            `sox "${wavPath}" -t raw -r ${SAMPLE_RATE} -c 1 -b 16 -e signed-integer -`,
            { maxBuffer: SAMPLE_RATE * 2 * SEGMENT_DURATION + 1000, timeout: 5000 }
          );
          features = this.speakerTracker.extractFeatures(rawBuf);
        } catch {}
      }

      // Identify speaker (returns {speaker, changed, prev} or null for silence)
      const speakerResult = this.speakerTracker.identifySpeaker(features);

      // Transcribe via whisper-cli
      const transcript = await new Promise((resolve, reject) => {
        const args = [
          '-m', WHISPER_MODEL,
          '-f', wavPath,
          '-np',                // no prints (progress)
          '-nt',                // no timestamps in output
          '-l', 'en',           // English
          '--no-speech-thold', '0.6',  // higher threshold to reject non-speech
          '-t', '4',            // 4 threads
        ];

        const proc = spawn(WHISPER_BIN, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 8000,
        });

        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', d => stdout += d);
        proc.stderr.on('data', d => stderr += d);

        const timer = setTimeout(() => {
          proc.kill('SIGKILL');
          reject(new Error('whisper timeout'));
        }, 8000);

        proc.on('close', (code) => {
          clearTimeout(timer);
          if (code !== 0) {
            reject(new Error(`whisper exit ${code}: ${stderr.slice(0, 100)}`));
            return;
          }
          // Clean up output
          let text = stdout.trim()
            .replace(/^\[.*?\]\s*/gm, '')   // remove timestamps
            .replace(/\n+/g, ' ')
            .trim();
          resolve(text);
        });

        proc.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      const transcriptionMs = Date.now() - t0;

      // Skip empty segments
      if (!transcript || transcript.length < 2) {
        try { fs.unlinkSync(wavPath); } catch {}
        return;
      }

      // *** HALLUCINATION FILTER: Check against blocklist ***
      const normalizedTranscript = transcript.toLowerCase()
        .replace(/[.,!?;:'"()\[\]{}]/g, '')
        .trim();

      if (WHISPER_HALLUCINATIONS.has(normalizedTranscript)) {
        this.stats.segmentsFiltered++;
        console.log(`[LiveSTT] Filtered hallucination: "${transcript}" (RMS: ${features?.avgRMS?.toFixed(4) || '?'})`);
        try { fs.unlinkSync(wavPath); } catch {}
        return;
      }

      // Also filter if transcript is very short and RMS is low (likely noise artifact)
      if (normalizedTranscript.length <= 3 && features && features.avgRMS < 0.02) {
        this.stats.segmentsFiltered++;
        console.log(`[LiveSTT] Filtered short noise: "${transcript}" (RMS: ${features.avgRMS.toFixed(4)})`);
        try { fs.unlinkSync(wavPath); } catch {}
        return;
      }

      // Also filter bracket-wrapped whisper artifacts like [BLANK_AUDIO], (silence), [Music]
      if (/^\[.*\]$/.test(transcript) || /^\(.*\)$/.test(transcript)) {
        this.stats.segmentsFiltered++;
        try { fs.unlinkSync(wavPath); } catch {}
        return;
      }

      // Update stats
      this.stats.segmentsTranscribed++;
      this.stats.avgTranscriptionMs = Math.round(
        (this.stats.avgTranscriptionMs * (this.stats.segmentsTranscribed - 1) + transcriptionMs)
        / this.stats.segmentsTranscribed
      );
      this.stats.speakersDetected = this.speakerTracker.speakers.length;

      // Build entry - use speaker from identifySpeaker result or fallback
      const speaker = speakerResult?.speaker || this.speakerTracker.currentSpeaker;
      const speakerLabel = speaker?.learnedName || speaker?.label || 'Unknown';
      const speakerChanged = speakerResult?.changed || false;

      const entry = {
        index,
        text: transcript,
        speaker: speaker?.id || 'unknown',
        speakerLabel,
        timestamp: index * SEGMENT_DURATION * 1000,
        transcriptionMs,
      };

      this.entries.push(entry);
      this.fullText += (this.fullText ? ' ' : '') + transcript;

      // Emit speaker change event
      if (speakerChanged && speakerResult?.prev) {
        emitOverlayEvent({
          type: 'live_speaker_change',
          sessionId: this.id,
          from: speakerResult.prev?.label || 'Unknown',
          to: speakerLabel,
          timestamp: entry.timestamp,
        });
      }

      // Emit transcript event
      emitOverlayEvent({
        type: 'live_transcript',
        sessionId: this.id,
        segmentIndex: index,
        text: transcript,
        speaker: speaker?.id || 'unknown',
        speakerLabel,
        speakerChanged,
        timestamp: entry.timestamp,
        transcriptionMs,
      });

      console.log(`[LiveSTT] [${speakerLabel}] "${transcript}" (${transcriptionMs}ms, RMS:${features?.avgRMS?.toFixed(4) || '?'})`);

      // Periodic name learning (only count segments with actual transcription)
      this.segmentsSinceLearn++;
      if (this.segmentsSinceLearn >= NAME_LEARN_INTERVAL && !this.isLearning && this.entries.length >= 5) {
        this.learnNames().catch(err => {
          console.error('[LiveSTT] Name learning error:', err.message);
        });
      }

    } catch (err) {
      console.error(`[LiveSTT] Segment ${index} error:`, err.message);
    } finally {
      // Clean up WAV file
      try { fs.unlinkSync(wavPath); } catch {}
    }
  }

  // Learn speaker names from transcript context using LLM (HTTPS only)
  async learnNames() {
    if (this.isLearning || this.entries.length < 5) return;
    this.isLearning = true;
    this.segmentsSinceLearn = 0;

    try {
      // Get recent transcript with speaker labels
      const recentEntries = this.entries.slice(-20);
      const transcriptText = recentEntries.map(e =>
        `[${e.speakerLabel}]: ${e.text}`
      ).join('\n');

      const currentSpeakers = this.speakerTracker.getSpeakers();
      const speakerList = currentSpeakers.map(s =>
        `${s.id}: currently labeled "${s.label}" (${s.segmentCount} segments)`
      ).join('\n');

      const prompt = `Analyze this conversation transcript and identify the real names of speakers.

Current speakers:
${speakerList}

Recent transcript:
${transcriptText}

Instructions:
- Look for introductions ("I'm...", "My name is...", "This is...")
- Look for people addressing each other by name
- Look for contextual clues about who is speaking
- Only return names you are confident about
- Return JSON array: [{"speakerId": "speaker_1", "name": "FirstName"}]
- If no names can be determined, return empty array: []
- ONLY return the JSON, nothing else`;

      const body = JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 200,
        temperature: 0,
      });

      const result = await new Promise((resolve, reject) => {
        const req = https.request({
          hostname: AI_GATEWAY_HOST,
          path: '/api/v1/openai/v1/chat/completions',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${AI_GATEWAY_KEY}`,
            'Content-Length': Buffer.byteLength(body),
          },
          timeout: 10000,
        }, (res) => {
          let data = '';
          res.on('data', chunk => data += chunk);
          res.on('end', () => {
            try {
              const parsed = JSON.parse(data);
              resolve(parsed.choices?.[0]?.message?.content || '[]');
            } catch {
              resolve('[]');
            }
          });
        });

        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('LLM timeout')); });
        req.write(body);
        req.end();
      });

      // Parse names
      try {
        const cleanJson = result.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
        const names = JSON.parse(cleanJson);
        if (Array.isArray(names)) {
          for (const { speakerId, name } of names) {
            if (speakerId && name && name.length > 1) {
              this.speakerTracker.updateName(speakerId, name);
              console.log(`[LiveSTT] Learned name: ${speakerId} -> ${name}`);

              emitOverlayEvent({
                type: 'live_name_learned',
                sessionId: this.id,
                speakerId,
                name,
              });
            }
          }
        }
      } catch {}

    } catch (err) {
      console.error('[LiveSTT] Name learning failed:', err.message);
    } finally {
      this.isLearning = false;
    }
  }

  stop() {
    this.status = 'stopped';

    // Kill capture process
    if (this.captureProcess && !this.captureProcess.killed) {
      this.captureProcess.kill('SIGTERM');
    }

    // Save speaker profiles
    this.speakerTracker.saveProfiles();

    // Save full transcript
    const transcriptFile = path.join(TRANSCRIPTS_DIR, `transcript_${this.id}.json`);
    try {
      fs.writeFileSync(transcriptFile, JSON.stringify({
        id: this.id,
        startTime: new Date(this.startTime).toISOString(),
        duration: Date.now() - this.startTime,
        speakers: this.speakerTracker.getSpeakers(),
        entries: this.entries,
        fullText: this.fullText,
        stats: this.stats,
      }, null, 2));
      console.log(`[LiveSTT] Transcript saved: ${transcriptFile}`);
    } catch (err) {
      console.error('[LiveSTT] Failed to save transcript:', err.message);
    }

    // Clean up segment directory
    try { fs.rmSync(this.segmentDir, { recursive: true, force: true }); } catch {}

    console.log(`[LiveSTT] Session ${this.id} stopped. ${this.stats.segmentsTranscribed} transcribed, ${this.stats.segmentsSilent} silent, ${this.stats.segmentsFiltered} filtered, ${this.speakerTracker.speakers.length} speakers`);

    return {
      entries: this.entries,
      speakers: this.speakerTracker.getSpeakers(),
      stats: this.stats,
      fullText: this.fullText,
    };
  }
}

// ============================================================
// Active session
// ============================================================

let activeSession = null;

// ============================================================
// Express routes
// ============================================================

function mountLiveTranscriptionRoutes(app, emitFn) {
  emitOverlayEvent = emitFn;

  // Ensure directories exist
  fs.mkdirSync(TRANSCRIPTS_DIR, { recursive: true });

  // POST /live/start
  app.post('/live/start', (req, res) => {
    if (activeSession && activeSession.status === 'active') {
      return res.json({ error: 'Live transcription already active', sessionId: activeSession.id });
    }

    // Check whisper availability
    if (!fs.existsSync(WHISPER_BIN) || !fs.existsSync(WHISPER_MODEL)) {
      return res.status(500).json({ error: 'whisper-cli or model not found' });
    }

    activeSession = new LiveTranscriptionSession(req.body || {});
    activeSession.start();

    emitOverlayEvent({
      type: 'live_start',
      sessionId: activeSession.id,
    });

    console.log(`[LiveSTT] Session started: ${activeSession.id} (device: ${activeSession.audioDevice || 'default'})`);
    res.json({
      sessionId: activeSession.id,
      status: 'active',
      segmentDuration: SEGMENT_DURATION,
      audioDevice: activeSession.audioDevice || 'default',
    });
  });

  // POST /live/stop
  app.post('/live/stop', (req, res) => {
    if (!activeSession || activeSession.status !== 'active') {
      return res.json({ error: 'No active live transcription' });
    }

    const result = activeSession.stop();

    emitOverlayEvent({
      type: 'live_stop',
      sessionId: activeSession.id,
      speakers: result.speakers,
      entryCount: result.entries.length,
      fullText: result.fullText.slice(0, 500),
    });

    const sessionId = activeSession.id;
    activeSession = null;

    res.json({
      sessionId,
      status: 'stopped',
      ...result,
    });
  });

  // GET /live/status
  app.get('/live/status', (req, res) => {
    if (!activeSession) {
      return res.json({ active: false });
    }

    res.json({
      active: activeSession.status === 'active',
      sessionId: activeSession.id,
      duration: Date.now() - activeSession.startTime,
      entryCount: activeSession.entries.length,
      speakers: activeSession.speakerTracker.getSpeakers(),
      stats: activeSession.stats,
      recentEntries: activeSession.entries.slice(-5),
    });
  });

  // GET /live/transcript
  app.get('/live/transcript', (req, res) => {
    if (!activeSession) {
      return res.json({ entries: [], fullText: '' });
    }

    res.json({
      sessionId: activeSession.id,
      entries: activeSession.entries,
      fullText: activeSession.fullText,
      speakers: activeSession.speakerTracker.getSpeakers(),
    });
  });

  console.log('[LiveSTT] Routes mounted (v2 - silence gate + hallucination filter)');
}

module.exports = { mountLiveTranscriptionRoutes };
