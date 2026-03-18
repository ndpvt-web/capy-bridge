/**
 * Capy Meeting Proxy Module
 *
 * AI speaks in Zoom/Google Meet on the user's behalf.
 * Listens to meeting audio via sox, transcribes with Whisper,
 * generates responses with Haiku 4-5, speaks via Kokoro TTS
 * routed through BlackHole 2ch into the meeting microphone.
 *
 * TTS: Kokoro neural TTS (am_michael male voice) — always.
 * Audio routing: sox CoreAudio backend → BlackHole 2ch → meeting mic.
 * Context: Integrates previous meeting notes from ~/Documents/Capy Meetings/
 *
 * Two modes:
 *   Manual: User presses button, reviews response, approves sending
 *   Auto-pilot: Capy detects questions and responds autonomously
 *
 * Audio routing:
 *   Meeting audio → sox (7s chunks) → Whisper → context
 *   Response text → Kokoro TTS (am_michael) → WAV file
 *   WAV → sox -t coreaudio "BlackHole 2ch" → meeting mic
 *   Fallback: afplay WAV → speakers (when BlackHole not active)
 *
 * Endpoints:
 *   POST /mproxy/start     - Start proxy session
 *   POST /mproxy/stop      - Stop session
 *   GET  /mproxy/status    - Current state
 *   POST /mproxy/respond   - Generate response (manual trigger)
 *   POST /mproxy/send      - Approve + speak pending response
 *   POST /mproxy/cancel    - Cancel pending response
 *   POST /mproxy/autopilot - Toggle auto-pilot
 *   POST /mproxy/instruct  - Update user instructions
 *   POST /mproxy/mute      - Emergency mute
 */

const { execSync, exec, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const crypto = require('crypto');
const { emitOverlayEvent } = require('./voice-assistant');

// AI Gateway
const AI_GATEWAY_KEY = 'cc00f875633a4dca884e24f5ab6e0106';
const AI_GATEWAY_HOST = 'ai-gateway.happycapy.ai';

const TMP_DIR = '/tmp/capy-proxy';
const CONTEXT_WINDOW_SECONDS = 300; // 5 minutes of rolling context

// Streaming pipeline state machine
const STATE = { IDLE: 'idle', LISTENING: 'listening', PROCESSING: 'processing', SPEAKING: 'speaking' };
const SENTENCE_END = /[.!?](?:\s|$)/;

// Meeting notes integration — load previous notes for context
const MEETINGS_DIR = path.join(os.homedir(), 'Documents', 'Capy Meetings');
const MEETINGS_INDEX = path.join(MEETINGS_DIR, 'index.json');

// ============================================================
// KOKORO TTS — Neural voice engine (loaded lazily on first use)
// ============================================================

let kokoroTTS = null;
let kokoroReady = false;
let kokoroLoadPromise = null;

// Default male voice for meetings
const KOKORO_VOICE = 'am_michael';  // Michael — best male American voice
// Qwen3-TTS voice cloning server (runs on port 7891)
const QWEN3_TTS_URL = 'http://localhost:7891';
let qwen3Available = false;

// Check Qwen3 TTS availability on startup
async function checkQwen3() {
  try {
    const res = await fetch(QWEN3_TTS_URL + '/health', { signal: AbortSignal.timeout(3000) });
    const d = await res.json();
    qwen3Available = d.model_ready === true;
    console.log('[Proxy] Qwen3-TTS:', qwen3Available ? 'available' : 'not ready');
  } catch { qwen3Available = false; }
}


async function initKokoro() {
  if (kokoroReady) return;
  if (kokoroLoadPromise) return kokoroLoadPromise;

  kokoroLoadPromise = (async () => {
    try {
      console.log('[Proxy] Loading Kokoro TTS (am_michael male voice)...');
      const { KokoroTTS } = await import('kokoro-js');
      kokoroTTS = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
        dtype: 'q4',
        device: 'cpu',
      });
      kokoroReady = true;
      console.log('[Proxy] Kokoro TTS ready (voice: am_michael)');
    } catch (e) {
      console.error('[Proxy] Kokoro TTS failed to load:', e.message);
    } finally {
      kokoroLoadPromise = null;
    }
  })();

  return kokoroLoadPromise;
}

// ============================================================
// MEETING NOTES CONTEXT — load recent notes for smarter responses
// ============================================================

function loadMeetingNotesContext(contextMeetingIds) {
  try {
    // Only load meeting notes when specific IDs are explicitly provided.
    // Never auto-load stale old meetings — the caller decides what context matters.
    if (!contextMeetingIds || contextMeetingIds.length === 0) return '';
    if (!fs.existsSync(MEETINGS_INDEX)) return '';

    const index = JSON.parse(fs.readFileSync(MEETINGS_INDEX, 'utf8'));
    const meetings = index.meetings || [];

    const idSet = new Set(contextMeetingIds);
    const selected = meetings.filter(m => idSet.has(m.id) && m.hasSummary);

    if (selected.length === 0) return '';

    // Load summaries
    const summaries = [];
    for (const m of selected) {
      try {
        const summaryPath = path.join(m.localPath, 'summary.md');
        if (fs.existsSync(summaryPath)) {
          const summary = fs.readFileSync(summaryPath, 'utf8');
          summaries.push(`[Meeting: ${m.title} (${m.date})]:\n${summary.slice(0, 500)}`);
        }
      } catch (e) {}
    }

    if (summaries.length === 0) return '';
    return '\n\nPrevious meeting notes (for context):\n' + summaries.join('\n---\n');
  } catch (e) {
    return '';
  }
}

// ============================================================
// PROXY SESSION
// ============================================================

let activeProxy = null;
let _app = null;

class ProxySession {
  constructor(options = {}) {
    this.id = crypto.randomUUID();
    this.startTime = Date.now();
    this.status = 'active';
      // Auto-pause voice agent to prevent interference
      if (_app && _app._voicePower) _app._voicePower.autoStopForMeeting('meeting-proxy'); // active | paused | stopped
    this.autoPilot = options.autoPilot || false;
    this.userInstructions = options.instructions || '';
    this.userName = options.userName || 'Nivesh';
    this.kokoroVoice = options.voice || KOKORO_VOICE;
    this.ttsEngine = options.ttsEngine || 'qwen3';  // 'qwen3' (default) or 'kokoro'
    this.cloneVoice = options.cloneVoice || 'nivesh'; // Nivesh's enrolled voice for Qwen3 cloning
    this.whisperLang = options.language || 'auto'; // STT language: 'auto', 'en', 'hi', etc.

    // Mode: 'meeting' (default) or 'call' (WhatsApp/phone call)
    this.mode = options.mode || 'meeting';
    // Custom context from voice command (e.g. "tell them about the project deadline")
    this.customContext = options.customContext || '';
    // Contact name for call mode
    this.contactName = options.contactName || '';

    this.contextWindow = [];      // { text, timestamp, chunkIndex }
    this.meetingContext = '';      // loaded from previous meeting notes or custom context
    this.pendingResponse = null;  // { text, context, generatedAt }
    this.responses = [];          // log of all sent responses
    this.muted = false;

    this.chunkProcess = null;
    this.chunkIndex = 0;
    this.stopped = false;
    this.generating = false;
    this.speaking = false;        // currently outputting TTS
    this.playProcess = null;      // current playback process

    // Host mode — full autonomous meeting participation
    this.hasIntroduced = false;
    this.introducing = false;
    this.lastTranscriptTime = 0;
    this.lastResponseTime = 0;
    this.silenceTimer = null;
    this.transcriptCount = 0;

    // Streaming pipeline (auto-detected)
    this.state = STATE.IDLE;
    this.streamingEnabled = false;
    this.sttProcess = null;
    this.sttBuffer = '';
    this.llmRequest = null;
    this.llmBuffer = '';
    this.llmSentenceQueue = [];
    this.interruptionPending = false;

    this.tmpDir = path.join(TMP_DIR, this.id);
    fs.mkdirSync(this.tmpDir, { recursive: true });

    // Detect BlackHole availability (check actual audio device, not just driver file)
    this.blackholeAvailable = false;
    try {
      const devices = execSync('system_profiler SPAudioDataType 2>/dev/null', { timeout: 5000 }).toString();
      this.blackholeAvailable = devices.includes('BlackHole');
    } catch (e) {}
    // Also check the driver file directly as fallback
    if (!this.blackholeAvailable) {
      this.blackholeAvailable = fs.existsSync('/Library/Audio/Plug-Ins/HAL/BlackHole2ch.driver');
    }

    // Build context: custom context takes priority over meeting notes
    if (this.customContext) {
      this.meetingContext = '\n\nContext for this conversation:\n' + this.customContext;
    } else {
      this.meetingContext = loadMeetingNotesContext(options.contextMeetingIds);
    }
  }

  get duration() {
    return Math.round((Date.now() - this.startTime) / 1000);
  }

  // Get recent context (last 5 minutes)
  getRecentContext() {
    const cutoff = Date.now() - (CONTEXT_WINDOW_SECONDS * 1000);
    this.contextWindow = this.contextWindow.filter(c => c.timestamp > cutoff);
    return this.contextWindow.map(c => c.text).join('\n');
  }

  // Detect if capy-live-stt streaming binary is available
  detectStreamingCapability() {
    if (process.env.DISABLE_STREAMING === 'true') {
      console.log('[Proxy] Streaming disabled via DISABLE_STREAMING env');
      return false;
    }
    const bin = path.join(path.dirname(__dirname), 'capy-live-stt');
    try {
      this.streamingEnabled = fs.existsSync(bin) && !!(fs.statSync(bin).mode & 0o111);
    } catch (e) {
      this.streamingEnabled = false;
    }
    console.log(`[Proxy] Streaming STT: ${this.streamingEnabled ? 'ENABLED (capy-live-stt)' : 'disabled (batch whisper)'}`);
    return this.streamingEnabled;
  }

  startListening() {
    console.log(`[Proxy] Started: ${this.id} (autopilot: ${this.autoPilot}, voice: ${this.kokoroVoice})`);
    console.log(`[Proxy] Kokoro TTS: ${kokoroReady ? 'ready' : 'loading...'}`);
    console.log(`[Proxy] BlackHole: ${this.blackholeAvailable ? 'detected' : 'not active (fallback to speakers)'}`);
    if (this.meetingContext) console.log(`[Proxy] Meeting notes context loaded (${this.meetingContext.length} chars)`);

    this.detectStreamingCapability();

    emitOverlayEvent({ type: 'proxy_start', sessionId: this.id, autoPilot: this.autoPilot, streaming: this.streamingEnabled });

    // Start silence detection for proactive host behavior
    if (this.autoPilot) this.startSilenceDetection();

    if (this.streamingEnabled) {
      this.startStreamingSTT();
    } else {
      this.recordNextChunk(); // existing batch path
    }
  }

  recordNextChunk() {
    if (this.stopped) return;

    const chunkFile = path.join(this.tmpDir, `chunk_${String(this.chunkIndex).padStart(4, '0')}.wav`);
    const currentIndex = this.chunkIndex;
    this.chunkIndex++;

    // 4-second chunks for minimal latency (was 7s)
    this.chunkProcess = spawn('sox', [
      '-d',               // default audio input
      '-r', '16000',      // 16kHz (Whisper optimal)
      '-c', '1',          // mono
      '-b', '16',         // 16-bit
      '-t', 'wav',
      chunkFile,
      'trim', '0', '4',  // 4-second chunks (latency optimized)
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.chunkProcess.on('close', () => {
      // Check if chunk has content
      try {
        const stats = fs.statSync(chunkFile);
        if (stats.size > 500) {
          this.transcribeChunk(chunkFile, currentIndex).catch(err => {
            console.error(`[Proxy] Transcription error chunk ${currentIndex}:`, err.message);
          });
        }
      } catch (e) {}

      // Clean up chunk file after a delay (transcription reads it)
      setTimeout(() => {
        try { fs.unlinkSync(chunkFile); } catch (e) {}
      }, 15000);

      // Record next chunk
      if (!this.stopped) {
        this.recordNextChunk();
      }
    });

    this.chunkProcess.on('error', (err) => {
      console.error('[Proxy] sox error:', err.message);
    });
  }

  // Transcribe chunk via local whisper-cpp (async to avoid blocking event loop)
  async transcribeChunk(wavPath, index) {
    // File size check - skip tiny/silent chunks
    try {
      const stats = fs.statSync(wavPath);
      if (stats.size < 5000) return;
    } catch (e) { return; }

    let transcript = '';
    try {
      transcript = await new Promise((resolve, reject) => {
        // Use async exec to avoid blocking the event loop
        const whisperBin = '/opt/homebrew/bin/whisper-cli';
        const modelPath = path.join(os.homedir(), '.capy-voice', 'ggml-base.bin');

        if (fs.existsSync(whisperBin) && fs.existsSync(modelPath)) {
          exec(
            `"${whisperBin}" -m "${modelPath}" -f "${wavPath}" -np -nt -l ${this.whisperLang} 2>/dev/null`,
            { timeout: 10000, maxBuffer: 10 * 1024 * 1024 },
            (err, stdout, stderr) => {
              if (err) {
                // Fallback: try cloud API
                exec(
                  `curl -s -X POST -H "Authorization: Bearer ${AI_GATEWAY_KEY}" -F "file=@${wavPath}" -F "model=whisper-1" "https://${AI_GATEWAY_HOST}/api/v1/openai/v1/audio/transcriptions"`,
                  { timeout: 20000 },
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
          // No local whisper — cloud fallback
          exec(
            `curl -s -X POST -H "Authorization: Bearer ${AI_GATEWAY_KEY}" -F "file=@${wavPath}" -F "model=whisper-1" "https://${AI_GATEWAY_HOST}/api/v1/openai/v1/audio/transcriptions"`,
            { timeout: 20000 },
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
      console.error(`[Proxy] Transcription error chunk ${index}:`, e.message ? e.message.slice(0, 100) : e);
      return;
    }

    // Skip empty/noise transcripts
    if (!transcript || transcript.length < 3) return;

    // Add to context window
    this.contextWindow.push({
      text: transcript,
      timestamp: Date.now(),
      chunkIndex: index,
    });

    // Proactive cleanup: keep max 100 entries
    if (this.contextWindow.length > 100) {
      this.contextWindow = this.contextWindow.slice(-60);
    }

    this.lastTranscriptTime = Date.now();
    this.transcriptCount++;

    console.log(`[Proxy] Chunk ${index}: ${transcript.slice(0, 60)}...`);

    emitOverlayEvent({
      type: 'proxy_transcript',
      text: transcript,
      timestamp: Date.now(),
    });

    // Auto-pilot host mode: introduce after hearing a few chunks of conversation
    if (this.autoPilot && !this.hasIntroduced && this.transcriptCount >= 2) {
      this.hasIntroduced = true;
      this.introducing = true;
      this.autoIntroduce().finally(() => { this.introducing = false; });
      return; // Don't double-respond during intro
    }

    // Add check for introducing
    if (this.introducing) return;

    // Auto-pilot: decide whether to speak
    if (this.autoPilot && !this.muted && !this.generating && !this.speaking) {
      // Direct address or question → always respond
      const questionResponse = this.shouldRespondToQuestion(transcript);
      if (questionResponse === true) {
        this.autoRespond(transcript);
      } else if (questionResponse === 'maybe') {
        this.checkIfShouldRespond(transcript);
      } else {
        // Not a clear question — but as the host, check if we should engage
        this.checkIfShouldEngage(transcript);
      }
    }
  }

  // Detect if the transcript contains a question directed at us
  shouldRespondToQuestion(text) {
    const lower = text.toLowerCase().trim();

    // Direct name mention — always respond
    if (new RegExp(`\\b${this.userName.toLowerCase()}\\b`).test(lower)) return true;

    // Direct address patterns — always respond
    if (/\b(what do you think|your thoughts|your opinion|your take|do you agree)\b/i.test(lower)) return true;
    if (/\b(what about you|how about you|you think so|would you say)\b/i.test(lower)) return true;

    // Question with explicit ? mark
    if (/\?\s*$/.test(text.trim())) return 'maybe';

    // Question detection WITHOUT relying on ? (Whisper often drops punctuation)
    // WH-questions: what, how, where, when, why, which, who
    if (/\b(what is|what are|what was|what does|what do|what can|what should|what would)\b/i.test(lower)) return 'maybe';
    if (/\b(how do|how does|how is|how are|how can|how much|how many|how long|how about)\b/i.test(lower)) return 'maybe';
    if (/\b(where is|where are|where do|where can)\b/i.test(lower)) return 'maybe';
    if (/\b(when is|when do|when does|when can|when will)\b/i.test(lower)) return 'maybe';
    if (/\b(why is|why do|why does|why are|why should)\b/i.test(lower)) return 'maybe';
    if (/\b(which is|which are|which one)\b/i.test(lower)) return 'maybe';
    if (/\b(who is|who are|who does|who can)\b/i.test(lower)) return 'maybe';

    // Yes/No question starters (inverted subject-verb)
    if (/\b(is there|are there|can you|can we|could you|do you|does it|should we|will you|would you|is it|is this)\b/i.test(lower)) return 'maybe';

    // Request patterns
    if (/\b(tell us|tell me|can you tell|could you explain|please explain|let us know)\b/i.test(lower)) return 'maybe';

    return false;
  }

  // Use Haiku to decide if a question warrants a response
  async checkIfShouldRespond(text) {
    try {
      const recentContext = this.getRecentContext();
      const payload = JSON.stringify({
        anthropic_version: 'bedrock-2023-05-31',
        max_tokens: 10,
        system: `You are deciding whether ${this.userName} should respond to something said in a meeting.
${this.userName}'s role: ${this.userInstructions || 'Meeting host and presenter'}
Recent meeting context: ${recentContext ? recentContext.slice(-500) : '[none yet]'}
${this.userName} is the HOST. If the statement is a question, request, introduction, concern, or any discussion point where ${this.userName} could meaningfully contribute, say "yes".
Lean strongly toward "yes" — as the host, staying silent is worse than over-engaging.
Reply ONLY "yes" or "no".`,
        messages: [{ role: 'user', content: `Should ${this.userName} respond to: "${text}"` }],
      });

      const answer = await this.callHaiku(payload);
      if (answer.toLowerCase().includes('yes')) {
        this.autoRespond(text);
      }
    } catch (e) {
      // Silently skip — better to miss than to respond inappropriately
    }
  }

  // Check if the host should engage with a non-question statement
  async checkIfShouldEngage(text) {
    // Debounce — don't respond too frequently (8s minimum gap)
    if (Date.now() - this.lastResponseTime < 8000) return;
    // Need some conversation context first
    if (this.contextWindow.length < 3) return;

    try {
      const recentContext = this.getRecentContext();
      const payload = JSON.stringify({
        anthropic_version: 'bedrock-2023-05-31',
        max_tokens: 10,
        system: `You are deciding whether ${this.userName} should speak up in this meeting.
${this.userName}'s role: ${this.userInstructions || 'Meeting host and presenter'}
Recent context: ${recentContext.slice(-600)}

${this.userName} is the HOST of this meeting. They should speak when:
- Someone says something that needs acknowledgment, confirmation, or follow-up
- A topic transition would be natural
- Someone shares information that ${this.userName} can build on or respond to
- A new person introduces themselves or joins
- Someone makes a statement about ${this.userName}'s area of expertise

They should NOT speak when:
- Someone is in the middle of making a long point (let them finish)
- ${this.userName} JUST spoke in the last 2-3 exchanges
- The statement is clearly between other participants and does not involve ${this.userName}

Reply ONLY "yes" or "no".`,
        messages: [{ role: 'user', content: `Should ${this.userName} speak up after hearing: "${text}"` }],
      });

      const answer = await this.callHaiku(payload);
      if (answer.toLowerCase().includes('yes')) {
        this.autoRespond(text);
      }
    } catch (e) {}
  }

  // Deliver opening introduction when auto-pilot starts
  async autoIntroduce() {
    if (this.generating || this.speaking || this.muted) {
      this.hasIntroduced = false; // retry on next chunk
      return;
    }

    const context = this.getRecentContext();
    this.generating = true;
    emitOverlayEvent({ type: 'proxy_generating' });

    try {
      const payload = JSON.stringify({
        anthropic_version: 'bedrock-2023-05-31',
        max_tokens: 200,
        system: `You are ${this.userName} joining a meeting. You need to introduce yourself and set the stage.
${this.userInstructions ? this.userInstructions : ''}

Give a natural, warm opening. Greet everyone, introduce yourself briefly, and set expectations.
2-3 sentences max. This is spoken aloud via TTS. Natural conversational tone.
No special characters like em-dashes, ellipses, or fancy quotes.`,
        messages: [{ role: 'user', content: `The meeting just started. Here is what others have said:\n${context || '[Joining...]'}\n\nGive your opening introduction.` }],
      });

      const response = await this.callHaiku(payload);
      this.generating = false;

      if (response && !this.muted && !this.stopped) {
        this.lastResponseTime = Date.now();
        emitOverlayEvent({ type: 'proxy_response', text: response, auto: true });
        await this.speakIntoMeeting(response);
        console.log(`[Proxy] Introduced: "${response.slice(0, 60)}..."`);
      }
    } catch (e) {
      this.generating = false;
      console.error('[Proxy] Intro error:', e.message);
    }
  }

  // Silence detection — proactively speak when conversation stalls
  startSilenceDetection() {
    this.silenceTimer = setInterval(() => {
      if (this.stopped || !this.autoPilot || this.muted || this.generating || this.speaking) return;

      const now = Date.now();
      const silenceDuration = now - this.lastTranscriptTime;
      const timeSinceResponse = now - this.lastResponseTime;

      // If 12+ seconds of silence after conversation has been going, and we haven't responded recently
      if (this.lastTranscriptTime > 0 && silenceDuration > 12000 && timeSinceResponse > 15000 && this.contextWindow.length >= 3) {
        console.log(`[Proxy] Silence detected (${Math.round(silenceDuration / 1000)}s) — generating proactive response`);
        this.proactiveResponse();
      }
    }, 5000);
  }

  // Generate a proactive response during silence (transition, follow-up, or closing)
  async proactiveResponse() {
    if (this.generating || this.speaking || this.muted) return;

    const context = this.getRecentContext();
    if (!context || context.length < 30) return;

    this.generating = true;
    emitOverlayEvent({ type: 'proxy_generating' });

    try {
      const recentResponses = this.responses.slice(-3).map(r => r.text).join('\n');
      const payload = JSON.stringify({
        anthropic_version: 'bedrock-2023-05-31',
        max_tokens: 200,
        system: `You are ${this.userName}, the HOST of this meeting. There has been a pause in the conversation.
${this.userInstructions ? this.userInstructions : ''}

Based on the conversation so far, naturally fill the silence. Choose the most appropriate action:
- If there are topics still to discuss, transition to the next one
- If someone asked something that was not fully addressed, follow up on it
- If the main topics seem covered, ask if anyone has more questions
- If it feels like a natural end, begin wrapping up

Your recent responses (avoid repeating yourself): ${recentResponses ? recentResponses.slice(-300) : '[none yet]'}

1-2 sentences max. Natural, confident, like a real host. No special characters.`,
        messages: [{ role: 'user', content: `Meeting context:\n${context.slice(-800)}\n\nThe conversation has paused. What do you say next?` }],
      });

      const response = await this.callHaiku(payload);
      this.generating = false;

      if (response && !this.muted && !this.stopped) {
        this.lastResponseTime = Date.now();
        emitOverlayEvent({ type: 'proxy_response', text: response, auto: true });
        await this.speakIntoMeeting(response);
        console.log(`[Proxy] Proactive: "${response.slice(0, 60)}..."`);
      }
    } catch (e) {
      this.generating = false;
      console.error('[Proxy] Proactive response error:', e.message);
    }
  }

  // Auto-respond in autopilot mode
  async autoRespond(triggerText) {
    // Debounce — don't respond too frequently (6s minimum)
    if (Date.now() - this.lastResponseTime < 6000) return;

    try {
      const response = await this.generateResponse(triggerText);
      if (response && !this.muted) {
        this.lastResponseTime = Date.now();
        emitOverlayEvent({
          type: 'proxy_response',
          text: response,
          auto: true,
        });
        await this.speakIntoMeeting(response);
      }
    } catch (e) {
      console.error('[Proxy] Auto-respond error:', e.message);
    }
  }

  // Generate response via Haiku 4-5
  async generateResponse(triggerText) {
    if (this.generating) return null;
    this.generating = true;

    emitOverlayEvent({ type: 'proxy_generating' });

    try {
      const context = this.getRecentContext();

      const recentResponses = this.responses.slice(-3).map(r => r.text).join(' | ');

      // Build role-agnostic system prompt based on mode
      let roleIntro, roleRules;
      if (this.mode === 'call') {
        const who = this.contactName ? ` with ${this.contactName}` : '';
        roleIntro = `You are ${this.userName}, on a phone/WhatsApp call${who}. You are speaking live.`;
        roleRules = `- This is a 1-on-1 call. Be natural and conversational, like talking to a friend or colleague.
- Listen carefully to what they say and respond naturally.
- Stay on topic with the purpose of the call.
- If they ask something you are unsure about, say you will get back to them.`;
      } else {
        roleIntro = `You are ${this.userName}, the HOST and PRESENTER of this meeting. You are speaking live.`;
        roleRules = `- YOU ARE THE HOST. Drive the conversation forward, do not just answer passively.
- After answering a question, naturally transition to the next point or ask a follow-up.
- If someone raises a concern, address it directly then pivot to strengths.
- Reference previous meeting notes if they are relevant.`;
      }

      const systemPrompt = `${roleIntro}
${this.userInstructions ? this.userInstructions : ''}
${this.meetingContext ? this.meetingContext : ''}

RULES:
- 1-3 sentences max. This is spoken aloud via TTS, be concise.
${roleRules}
- Acknowledge what others say before responding. Be warm and engaging.
- Be confident but not pushy. Let facts and results speak for themselves.
- Never say "on behalf of" or "the user" — YOU are ${this.userName}.
- No filler words. No special characters like em-dashes, ellipses, or fancy quotes. TTS cannot handle them.
- Be human, be real, not robotic.
${recentResponses ? '- Your recent responses (DO NOT repeat yourself): ' + recentResponses.slice(-300) : ''}`;

      const payload = JSON.stringify({
        anthropic_version: 'bedrock-2023-05-31',
        max_tokens: 200,
        system: systemPrompt,
        messages: [{
          role: 'user',
          content: `Meeting context (last 5 minutes):\n${context || '[No context yet]'}\n\n${triggerText ? 'Respond to: ' + triggerText : 'Generate a response based on the meeting context.'}`,
        }],
      });

      const response = await this.callHaiku(payload);
      this.generating = false;
      return response;
    } catch (err) {
      this.generating = false;
      throw err;
    }
  }

  // Call Haiku 4-5 API
  callHaiku(payload) {
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: AI_GATEWAY_HOST,
        port: 443,
        path: '/api/v1/bedrock/model/claude-haiku-4-5/invoke',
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
            reject(new Error(`Haiku API ${res.statusCode}: ${body.slice(0, 200)}`));
            return;
          }
          try {
            const data = JSON.parse(body);
            const text = data.content?.[0]?.text || '';
            resolve(text.trim());
          } catch (e) {
            reject(new Error('Parse error: ' + e.message));
          }
        });
      });

      req.on('error', reject);
      req.setTimeout(10000, () => { req.destroy(); reject(new Error('Haiku timeout')); });
      req.write(payload);
      req.end();
    });
  }

  // ============================================================

  // Qwen3-TTS: Generate WAV via local HTTP server (voice cloning)
  async generateQwen3WAV(text, wavFile) {
    const body = { text, speed: 1.0 };
    if (this.cloneVoice) {
      body.clone_voice = this.cloneVoice;
    } else {
      body.voice = 'Vivian'; // default preset
    }
    const res = await fetch(QWEN3_TTS_URL + '/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90000), // 90s timeout for cloning
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error('Qwen3 TTS failed: ' + (err.error || res.status));
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(wavFile, buffer);
    const elapsed = res.headers.get('X-TTS-Elapsed') || '?';
    console.log('[Proxy] Qwen3 TTS generated: ' + wavFile + ' (' + elapsed + 's, clone=' + (this.cloneVoice || 'none') + ')');
  }

  // TTS: Kokoro neural voice → WAV → BlackHole/speakers
  // ============================================================

  async speakIntoMeeting(text) {
    if (this.muted || this.speaking) return;
    this.speaking = true;

    // Sanitize text for TTS
    const clean = text
      .replace(/[""]/g, '"').replace(/['']/g, "'")
      .replace(/[—–]/g, ', ')
      .replace(/\.\.\./g, '. ')
      .replace(/[^\w\s.,!?;:'"()-]/g, '')
      .slice(0, 300);

    let device = 'speakers';
    const wavFile = path.join(this.tmpDir, `tts-${Date.now()}.wav`);

    try {
      // Generate WAV — choose engine based on config
      if (this.ttsEngine === 'qwen3' && qwen3Available) {
        await this.generateQwen3WAV(clean, wavFile);
      } else if (kokoroReady && kokoroTTS) {
        const result = await kokoroTTS.generate(clean, {
          voice: this.kokoroVoice,
          speed: 1.0,
        });
        await result.save(wavFile);
        console.log(`[Proxy] Kokoro TTS generated: ${wavFile} (voice: ${this.kokoroVoice})`);
      } else {
        // Kokoro not ready — generate WAV with macOS say as fallback
        console.log('[Proxy] Kokoro not ready, using macOS say fallback');
        const safe = clean.replace(/'/g, "'\\''");
        await new Promise((resolve, reject) => {
          exec(`say -v "Alex" -r 180 -o "${wavFile}" --data-format=LEI16@24000 '${safe}'`,
            { timeout: 15000 },
            (err) => { if (err) reject(err); else resolve(); }
          );
        });
      }

      // Play WAV through appropriate device
      if (this.blackholeAvailable) {
        try {
          // Route to BlackHole via sox CoreAudio backend → meeting microphone
          await this.playToDevice(wavFile, 'BlackHole 2ch');
          device = `BlackHole (${this.ttsEngine === 'qwen3' ? 'Qwen3' : 'Kokoro'})`;
        } catch (bhErr) {
          // BlackHole installed but not active (needs reboot) — fall back to speakers
          console.log('[Proxy] BlackHole playback failed, falling back to speakers:', bhErr.message);
          await this.playToSpeakers(wavFile);
          device = `speakers (${this.ttsEngine === 'qwen3' ? 'Qwen3' : 'Kokoro'}, BlackHole fallback)`;
        }
      } else {
        await this.playToSpeakers(wavFile);
        device = `speakers (${this.ttsEngine === 'qwen3' ? 'Qwen3' : 'Kokoro'})`;
      }
    } catch (err) {
      console.error('[Proxy] TTS error:', err.message);
      device = 'error';
    }

    // Cleanup WAV file
    setTimeout(() => {
      try { fs.unlinkSync(wavFile); } catch (e) {}
    }, 1000);

    // Always log the response
    this.responses.push({
      text,
      timestamp: Date.now(),
      auto: this.autoPilot,
      device,
    });

    emitOverlayEvent({
      type: 'proxy_sent',
      text,
      auto: this.autoPilot,
    });

    console.log(`[Proxy] Sent: "${text.slice(0, 60)}..." (${device})`);
    this.speaking = false;
  }

  // Play WAV file to a specific CoreAudio device via sox
  playToDevice(wavFile, deviceName) {
    return new Promise((resolve, reject) => {
      // sox input.wav -t coreaudio "DeviceName"
      this.playProcess = spawn('sox', [wavFile, '-t', 'coreaudio', deviceName], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stderr = '';
      this.playProcess.stderr.on('data', d => stderr += d);
      this.playProcess.on('close', (code) => {
        this.playProcess = null;
        if (code !== 0) reject(new Error(`sox exit ${code}: ${stderr.slice(0, 200)}`));
        else resolve();
      });
      this.playProcess.on('error', (err) => {
        this.playProcess = null;
        reject(err);
      });
    });
  }

  // Play WAV file through default speakers via afplay
  playToSpeakers(wavFile) {
    return new Promise((resolve, reject) => {
      this.playProcess = exec(`afplay "${wavFile}"`, { timeout: 30000 }, (err) => {
        this.playProcess = null;
        if (err) reject(err); else resolve();
      });
    });
  }

  // ============================================================
  // STREAMING PIPELINE — capy-live-stt → gpt-4o-mini streaming → sentence TTS
  // ============================================================

  startStreamingSTT() {
    this.state = STATE.LISTENING;
    const bin = path.join(path.dirname(__dirname), 'capy-live-stt');

    this.sttProcess = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });

    let lineBuffer = '';
    this.sttProcess.stdout.on('data', (data) => {
      lineBuffer += data.toString();
      const lines = lineBuffer.split('\n');
      lineBuffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          this.handleSTTEvent(JSON.parse(line));
        } catch (e) {}
      }
    });

    this.sttProcess.stderr.on('data', (d) => {
      const msg = d.toString().trim();
      if (msg) console.log('[Proxy STT]', msg);
    });

    this.sttProcess.on('close', (code) => {
      this.sttProcess = null;
      if (!this.stopped && this.streamingEnabled) {
        console.log(`[Proxy STT] Exited (${code}), restarting...`);
        setTimeout(() => { if (!this.stopped) this.startStreamingSTT(); }, 1000);
      }
    });

    this.sttProcess.on('error', (err) => {
      console.error('[Proxy STT] Error:', err.message, '— falling back to batch');
      this.streamingEnabled = false;
      this.sttProcess = null;
      this.recordNextChunk();
    });

    console.log('[Proxy STT] Started capy-live-stt (streaming mode)');
  }

  handleSTTEvent(event) {
    if (event.type === 'interim') {
      this.sttBuffer = event.text || '';
      this.lastTranscriptTime = Date.now();

      // Interruption: user speaking while we talk or generate
      if ((this.state === STATE.SPEAKING || this.state === STATE.PROCESSING) && this.sttBuffer.length > 5) {
        this.handleInterruption(this.sttBuffer);
      }
    } else if (event.type === 'final') {
      const text = (event.text || '').trim();
      this.sttBuffer = '';
      if (!text || text.length < 3) return;

      this.contextWindow.push({ text, timestamp: Date.now(), chunkIndex: this.contextWindow.length });

      // Proactive cleanup: keep max 100 entries
      if (this.contextWindow.length > 100) {
        this.contextWindow = this.contextWindow.slice(-60);
      }

      this.lastTranscriptTime = Date.now();
      this.transcriptCount++;

      console.log(`[Proxy STT] Final: ${text.slice(0, 60)}...`);
      emitOverlayEvent({ type: 'proxy_transcript', text, timestamp: Date.now() });

      // Auto-pilot: introduce after 2 chunks
      if (this.autoPilot && !this.hasIntroduced && this.transcriptCount >= 2) {
        this.hasIntroduced = true;
        this.autoIntroduce();
        return;
      }

      // Auto-pilot: decide if should respond (reuse existing logic)
      if (this.autoPilot && !this.muted && this.state === STATE.LISTENING) {
        const q = this.shouldRespondToQuestion(text);
        if (q === true) {
          this.streamingAutoRespond(text);
        } else if (q === 'maybe') {
          this.checkIfShouldRespond(text).then(should => {
            if (should && this.state === STATE.LISTENING) this.streamingAutoRespond(text);
          }).catch(() => {});
        } else {
          this.checkIfShouldEngage(text).then(should => {
            if (should && this.state === STATE.LISTENING) this.streamingAutoRespond(text);
          }).catch(() => {});
        }
      }
    }
  }

  // --- Streaming LLM response ---

  async streamingAutoRespond(triggerText) {
    if (this.state !== STATE.LISTENING) return;
    if (Date.now() - this.lastResponseTime < 4000) return; // debounce 4s (faster than batch 6s)

    this.state = STATE.PROCESSING;
    this.interruptionPending = false;
    emitOverlayEvent({ type: 'proxy_generating', streaming: true });

    try {
      await this.generateStreamingResponse(triggerText);
    } catch (err) {
      console.error('[Proxy Stream] Response error:', err.message);
    }
    // State is managed by the pipeline (SPEAKING → LISTENING or interrupted)
    if (this.state === STATE.PROCESSING) this.state = STATE.LISTENING;
  }

  generateStreamingResponse(triggerText) {
    const context = this.getRecentContext();
    const recentResponses = this.responses.slice(-3).map(r => r.text).join(' | ');
    const systemPrompt = `You are ${this.userName}, the HOST and PRESENTER of this meeting. You are speaking live.
${this.userInstructions ? this.userInstructions : ''}
${this.meetingContext ? this.meetingContext : ''}

RULES:
- 1-3 sentences max. This is spoken aloud via TTS, be concise.
- YOU ARE THE HOST. Drive the conversation forward.
- Be warm, engaging, and natural. Sound human, not robotic.
- Never say "on behalf of" or "the user" — YOU are ${this.userName}.
- No filler words. No special characters like em-dashes, ellipses, or fancy quotes.
- End each sentence with proper punctuation (. ! ?) for clear speech.
${recentResponses ? '- Your recent responses (DO NOT repeat): ' + recentResponses.slice(-300) : ''}`;

    const payload = JSON.stringify({
      model: 'gpt-4o-mini',
      max_tokens: 200,
      temperature: 0.8,
      stream: true,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Meeting context (last 5 min):\n${context || '[No context yet]'}\n\n${triggerText ? 'Respond to: ' + triggerText : 'Continue the conversation naturally.'}` },
      ],
    });

    return new Promise((resolve, reject) => {
      this.llmBuffer = '';
      this.llmSentenceQueue = [];

      const req = https.request({
        hostname: AI_GATEWAY_HOST,
        port: 443,
        path: '/api/v1/openai/v1/chat/completions',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${AI_GATEWAY_KEY}`,
          'Content-Length': Buffer.byteLength(payload),
        },
      }, (res) => {
        if (res.statusCode >= 400) {
          let body = '';
          res.on('data', c => body += c);
          res.on('end', () => reject(new Error(`LLM API ${res.statusCode}: ${body.slice(0, 200)}`)));
          return;
        }
        this.handleLLMStream(res, resolve, reject);
      });

      this.llmRequest = req;
      req.on('error', (e) => { this.llmRequest = null; reject(e); });
      req.setTimeout(30000, () => { req.destroy(); this.llmRequest = null; reject(new Error('LLM timeout')); });
      req.write(payload);
      req.end();
    });
  }

  handleLLMStream(stream, resolve, reject) {
    let buffer = '';
    let firstSentenceQueued = false;

    stream.on('data', (chunk) => {
      if (this.interruptionPending) { stream.destroy(); return; }

      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        if (!line.trim() || line === 'data: [DONE]') continue;
        if (!line.startsWith('data: ')) continue;
        try {
          const data = JSON.parse(line.slice(6));
          const delta = data.choices?.[0]?.delta?.content;
          if (!delta) continue;

          this.llmBuffer += delta;

          // Check for sentence boundaries
          const sentences = this.extractCompleteSentences();
          for (const s of sentences) {
            this.enqueueSentenceForTTS(s);
            if (!firstSentenceQueued) {
              firstSentenceQueued = true;
              this.startTTSPlaybackPipeline();
            }
          }
        } catch (e) {}
      }
    });

    stream.on('end', () => {
      this.llmRequest = null;
      // Flush remaining text
      const remaining = this.llmBuffer.trim();
      if (remaining && remaining.length > 2) {
        this.enqueueSentenceForTTS(remaining);
        this.llmBuffer = '';
        if (!firstSentenceQueued) this.startTTSPlaybackPipeline();
      }
      resolve();
    });

    stream.on('error', (e) => { this.llmRequest = null; reject(e); });
  }

  extractCompleteSentences() {
    const sentences = [];
    let idx;
    while ((idx = this.llmBuffer.search(SENTENCE_END)) !== -1) {
      const endPos = idx + 1; // include the punctuation
      const sentence = this.llmBuffer.slice(0, endPos).trim();
      this.llmBuffer = this.llmBuffer.slice(endPos).trimStart();
      if (sentence.length > 3) sentences.push(sentence);
    }
    return sentences;
  }

  // --- Sentence-pipelined TTS ---

  enqueueSentenceForTTS(sentence) {
    const item = { text: sentence, wavFile: null, generated: false };
    this.llmSentenceQueue.push(item);
    // Fire TTS generation immediately (non-blocking)
    this.generateTTSForSentence(item).catch(e => {
      console.error('[Proxy TTS] Gen error:', e.message);
    });
  }

  async generateTTSForSentence(item) {
    if (this.interruptionPending || this.muted) return;

    const clean = item.text
      .replace(/[""]/g, '"').replace(/['']/g, "'")
      .replace(/[—–]/g, ', ').replace(/\.\.\./g, '. ')
      .replace(/[^\w\s.,!?;:'"()-]/g, '').slice(0, 300);

    const wavFile = path.join(this.tmpDir, `tts-s-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.wav`);

    try {
      if (kokoroReady && kokoroTTS) {
        const result = await kokoroTTS.generate(clean, { voice: this.kokoroVoice, speed: 1.0 });
        await result.save(wavFile);
      } else {
        const safe = clean.replace(/'/g, "'\\''");
        await new Promise((ok, fail) => {
          exec(`say -v "Alex" -r 180 -o "${wavFile}" --data-format=LEI16@24000 '${safe}'`, { timeout: 15000 }, (e) => e ? fail(e) : ok());
        });
      }
      item.wavFile = wavFile;
      item.generated = true;
    } catch (e) {
      console.error('[Proxy TTS] Failed:', e.message);
      item.generated = true; // mark done so pipeline doesn't hang
    }
  }

  async startTTSPlaybackPipeline() {
    if (this.state !== STATE.PROCESSING && this.state !== STATE.SPEAKING) return;
    this.state = STATE.SPEAKING;

    const fullText = [];

    while (true) {
      // Wait for items in queue
      if (this.llmSentenceQueue.length === 0) {
        // If LLM still streaming, wait a bit
        if (this.llmRequest) {
          await new Promise(r => setTimeout(r, 50));
          continue;
        }
        break; // LLM done, queue empty
      }

      if (this.interruptionPending) break;

      const item = this.llmSentenceQueue[0];

      // Wait for TTS generation
      let waited = 0;
      while (!item.generated && waited < 10000) {
        if (this.interruptionPending) break;
        await new Promise(r => setTimeout(r, 50));
        waited += 50;
      }

      if (this.interruptionPending || !item.wavFile) {
        this.llmSentenceQueue.shift();
        continue;
      }

      // Play the sentence
      try {
        if (this.blackholeAvailable) {
          try {
            await this.playToDevice(item.wavFile, 'BlackHole 2ch');
          } catch (e) {
            await this.playToSpeakers(item.wavFile);
          }
        } else {
          await this.playToSpeakers(item.wavFile);
        }
        fullText.push(item.text);
      } catch (e) {
        console.error('[Proxy TTS] Play error:', e.message);
      }

      // Cleanup
      this.llmSentenceQueue.shift();
      setTimeout(() => { try { fs.unlinkSync(item.wavFile); } catch (e) {} }, 500);
    }

    // Log the full response
    if (fullText.length > 0) {
      const text = fullText.join(' ');
      this.responses.push({ text, timestamp: Date.now(), auto: true, streaming: true, device: this.blackholeAvailable ? 'BlackHole (stream)' : 'speakers (stream)' });
      this.lastResponseTime = Date.now();
      emitOverlayEvent({ type: 'proxy_sent', text, auto: true, streaming: true });
      console.log(`[Proxy Stream] Sent: "${text.slice(0, 60)}..." (${fullText.length} sentences)`);
    }

    this.cleanupTTSQueue();
    if (this.state === STATE.SPEAKING) this.state = STATE.LISTENING;
  }

  // --- Interruption handling ---

  handleInterruption(interimText) {
    if (this.interruptionPending) return; // already handling
    console.log(`[Proxy] INTERRUPTED by: "${(interimText || '').slice(0, 40)}..."`);
    this.interruptionPending = true;

    // Kill LLM stream
    if (this.llmRequest) {
      try { this.llmRequest.destroy(); } catch (e) {}
      this.llmRequest = null;
    }

    // Kill audio playback
    if (this.playProcess) {
      try { this.playProcess.kill('SIGTERM'); } catch (e) {}
      this.playProcess = null;
    }

    this.cleanupTTSQueue();
    this.llmBuffer = '';
    this.state = STATE.LISTENING;
    this.generating = false;
    this.speaking = false;
    emitOverlayEvent({ type: 'proxy_interrupted', text: (interimText || '').slice(0, 50) });
  }

  cleanupTTSQueue() {
    for (const item of this.llmSentenceQueue) {
      if (item.wavFile) { try { fs.unlinkSync(item.wavFile); } catch (e) {} }
    }
    this.llmSentenceQueue = [];
  }

  // Emergency mute
  mute() {
    this.muted = true;
    // Cancel streaming pipeline if active
    if (this.streamingEnabled && this.state !== STATE.LISTENING && this.state !== STATE.IDLE) {
      this.handleInterruption('mute');
    }
    if (this.playProcess) {
      try { this.playProcess.kill(); } catch (e) {}
      this.playProcess = null;
    }
    this.speaking = false;
    this.pendingResponse = null;
    emitOverlayEvent({ type: 'proxy_muted', muted: true });
    console.log('[Proxy] MUTED');
  }

  unmute() {
    this.muted = false;
    emitOverlayEvent({ type: 'proxy_muted', muted: false });
    console.log('[Proxy] Unmuted');
  }

  // Stop proxy session
  stop() {
    this.stopped = true;
    this.state = STATE.IDLE;
    this.mute();

    if (this.silenceTimer) {
      clearInterval(this.silenceTimer);
      this.silenceTimer = null;
    }

    // Kill streaming STT process
    if (this.sttProcess) {
      try { this.sttProcess.kill('SIGTERM'); } catch (e) {}
      this.sttProcess = null;
    }

    // Kill streaming LLM
    if (this.llmRequest) {
      try { this.llmRequest.destroy(); } catch (e) {}
      this.llmRequest = null;
    }

    // Cleanup TTS queue
    this.cleanupTTSQueue();

    if (this.chunkProcess) {
      try { this.chunkProcess.kill('SIGTERM'); } catch (e) {}
      this.chunkProcess = null;
    }

    this.status = 'stopped';
      // Auto-restart voice agent
      if (_app && _app._voicePower) _app._voicePower.autoRestartAfterMeeting('meeting-proxy');

    // Clean up temp files
    setTimeout(() => {
      try { fs.rmSync(this.tmpDir, { recursive: true, force: true }); } catch (e) {}
    }, 2000);

    emitOverlayEvent({
      type: 'proxy_stop',
      sessionId: this.id,
      responseCount: this.responses.length,
      duration: this.duration,
      streaming: this.streamingEnabled,
    });

    console.log(`[Proxy] Stopped: ${this.id} (${this.duration}s, ${this.responses.length} responses, streaming: ${this.streamingEnabled})`);
    return {
      duration: this.duration,
      responses: this.responses,
      responseCount: this.responses.length,
      streaming: this.streamingEnabled,
    };
  }
}

// ============================================================
// ROUTES
// ============================================================

function mountMeetingProxyRoutes(app) {
  _app = app;

  // Check sox availability
  let soxAvailable = false;
  try {
    execSync('which sox', { stdio: 'pipe' });
    soxAvailable = true;
  } catch (e) {}

  const bhDriver = fs.existsSync('/Library/Audio/Plug-Ins/HAL/BlackHole2ch.driver');
  console.log(`[MeetingProxy] sox: ${soxAvailable ? 'yes' : 'no'}, BlackHole driver: ${bhDriver ? 'installed' : 'not found'}, Kokoro: loading...`);

  // Start loading Kokoro TTS in background (don't block server startup)
  initKokoro();
  checkQwen3();

  // -----------------------------------------------------------
  // START PROXY
  // -----------------------------------------------------------

  // Qwen3 TTS health check
  app.get("/mproxy/tts-health", async (req, res) => {
    await checkQwen3();
    res.json({ kokoro: kokoroReady, qwen3: qwen3Available, qwen3Url: QWEN3_TTS_URL });
  });

  app.post('/mproxy/start', async (req, res) => {
    if (!soxAvailable) {
      return res.status(500).json({ error: 'sox not installed' });
    }
    if (activeProxy && activeProxy.status === 'active') {
      return res.status(409).json({
        error: 'Proxy already active',
        sessionId: activeProxy.id,
        duration: activeProxy.duration,
      });
    }

    // Ensure Kokoro is loaded before starting
    if (!kokoroReady && !kokoroLoading) {
      await initKokoro();
    }

    activeProxy = new ProxySession({
      instructions: req.body.instructions || '',
      userName: req.body.userName || 'Nivesh',
      voice: req.body.voice || KOKORO_VOICE,
      ttsEngine: req.body.ttsEngine || 'kokoro',
      cloneVoice: req.body.cloneVoice || '',
      autoPilot: req.body.autoPilot || false,
      language: req.body.language || 'auto',
      contextMeetingIds: req.body.contextMeetingIds || null,
      // New: call mode + custom context support
      mode: req.body.mode || 'meeting',
      customContext: req.body.customContext || '',
      contactName: req.body.contactName || '',
    });
    activeProxy.startListening();

    res.json({
      sessionId: activeProxy.id,
      status: 'active',
      mode: activeProxy.mode,
      autoPilot: activeProxy.autoPilot,
      blackhole: activeProxy.blackholeAvailable,
      kokoro: kokoroReady,
      qwen3: qwen3Available,
      ttsEngine: activeProxy.ttsEngine,
      cloneVoice: activeProxy.cloneVoice || null,
      voice: activeProxy.kokoroVoice,
      meetingContext: !!activeProxy.meetingContext,
      contactName: activeProxy.contactName || undefined,
    });
  });

  // -----------------------------------------------------------
  // STOP PROXY
  // -----------------------------------------------------------
  app.post('/mproxy/stop', (req, res) => {
    if (!activeProxy || activeProxy.status === 'stopped') {
      return res.status(400).json({ error: 'No active proxy' });
    }

    const result = activeProxy.stop();
    activeProxy = null;
    res.json(result);
  });

  // -----------------------------------------------------------
  // PROXY STATUS
  // -----------------------------------------------------------
  app.get('/mproxy/status', (req, res) => {
    if (!activeProxy) {
      return res.json({ active: false, kokoro: kokoroReady, streamingAvailable: fs.existsSync(path.join(__dirname, '..', 'capy-live-stt')) });
    }
    res.json({
      active: activeProxy.status === 'active',
      sessionId: activeProxy.id,
      duration: activeProxy.duration,
      autoPilot: activeProxy.autoPilot,
      muted: activeProxy.muted,
      contextLines: activeProxy.contextWindow.length,
      responseCount: activeProxy.responses.length,
      pendingResponse: activeProxy.pendingResponse ? activeProxy.pendingResponse.text : null,
      blackhole: activeProxy.blackholeAvailable,
      kokoro: kokoroReady,
      qwen3: qwen3Available,
      ttsEngine: activeProxy.ttsEngine,
      cloneVoice: activeProxy.cloneVoice || null,
      voice: activeProxy.kokoroVoice,
      recentContext: activeProxy.getRecentContext().slice(-500),
      // Streaming pipeline status
      streaming: activeProxy.streamingEnabled,
      state: activeProxy.state,
      ttsQueueLength: activeProxy.llmSentenceQueue.length,
    });
  });

  // -----------------------------------------------------------
  // GENERATE RESPONSE (manual trigger)
  // -----------------------------------------------------------
  app.post('/mproxy/respond', async (req, res) => {
    if (!activeProxy || activeProxy.status !== 'active') {
      return res.status(400).json({ error: 'No active proxy' });
    }
    if (activeProxy.muted) {
      return res.status(400).json({ error: 'Proxy is muted' });
    }

    try {
      const triggerText = req.body.trigger || '';
      const response = await activeProxy.generateResponse(triggerText);

      if (!response) {
        return res.status(500).json({ error: 'No response generated' });
      }

      activeProxy.pendingResponse = {
        text: response,
        context: activeProxy.getRecentContext().slice(-500),
        generatedAt: Date.now(),
      };

      emitOverlayEvent({
        type: 'proxy_response',
        text: response,
        auto: false,
      });

      res.json({ text: response, pending: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // -----------------------------------------------------------
  // SEND (approve pending response)
  // -----------------------------------------------------------
  app.post('/mproxy/send', async (req, res) => {
    if (!activeProxy || activeProxy.status !== 'active') {
      return res.status(400).json({ error: 'No active proxy' });
    }

    const text = (req.body && req.body.text) || (activeProxy.pendingResponse && activeProxy.pendingResponse.text);
    if (!text) {
      return res.status(400).json({ error: 'No response to send. Generate one first or provide text.' });
    }

    activeProxy.pendingResponse = null;

    try {
      await activeProxy.speakIntoMeeting(text);
      res.json({ sent: true, text });
    } catch (err) {
      res.status(500).json({ error: 'TTS failed: ' + err.message });
    }
  });

  // -----------------------------------------------------------
  // CANCEL pending response
  // -----------------------------------------------------------
  app.post('/mproxy/cancel', (req, res) => {
    if (!activeProxy) {
      return res.status(400).json({ error: 'No active proxy' });
    }
    activeProxy.pendingResponse = null;
    emitOverlayEvent({ type: 'proxy_cancelled' });
    res.json({ cancelled: true });
  });

  // -----------------------------------------------------------
  // TOGGLE AUTO-PILOT
  // -----------------------------------------------------------
  app.post('/mproxy/autopilot', (req, res) => {
    if (!activeProxy) {
      return res.status(400).json({ error: 'No active proxy' });
    }
    const enable = req.body.enable !== undefined ? req.body.enable : !activeProxy.autoPilot;
    activeProxy.autoPilot = enable;

    // Start/stop silence detection with auto-pilot
    if (enable && !activeProxy.silenceTimer) {
      activeProxy.startSilenceDetection();
    } else if (!enable && activeProxy.silenceTimer) {
      clearInterval(activeProxy.silenceTimer);
      activeProxy.silenceTimer = null;
    }

    emitOverlayEvent({ type: 'proxy_autopilot', enabled: enable });
    console.log(`[Proxy] Auto-pilot: ${enable ? 'ON (host mode)' : 'OFF'}`);
    res.json({ autoPilot: enable });
  });

  // -----------------------------------------------------------
  // UPDATE INSTRUCTIONS
  // -----------------------------------------------------------
  app.post('/mproxy/instruct', (req, res) => {
    if (!activeProxy) {
      return res.status(400).json({ error: 'No active proxy' });
    }
    const { instructions } = req.body;
    if (instructions === undefined || (typeof instructions === 'string' && !instructions.trim())) {
      return res.status(400).json({ error: 'instructions required' });
    }
    activeProxy.userInstructions = instructions;
    res.json({ instructions });
  });

  // -----------------------------------------------------------
  // MUTE / UNMUTE
  // -----------------------------------------------------------
  app.post('/mproxy/mute', (req, res) => {
    if (!activeProxy) {
      return res.status(400).json({ error: 'No active proxy' });
    }
    if (activeProxy.muted) {
      activeProxy.unmute();
    } else {
      activeProxy.mute();
    }
    res.json({ muted: activeProxy.muted });
  });

  // -----------------------------------------------------------
  // UPDATE LANGUAGE (live — changes Whisper -l flag for next chunk)
  // -----------------------------------------------------------
  app.post('/mproxy/language', (req, res) => {
    if (!activeProxy) {
      return res.status(400).json({ error: 'No active proxy' });
    }
    const { language } = req.body;
    if (!language) {
      return res.status(400).json({ error: 'language required' });
    }
    activeProxy.whisperLang = language;
    console.log(`[Proxy] Language changed to: ${language}`);
    res.json({ language });
  });

  // Test-only: inject transcript into active proxy context window
  app.post('/mproxy/inject-transcript', (req, res) => {
    if (!activeProxy) return res.status(400).json({ error: 'no active proxy' });
    const { speaker, text, chunkIndex } = req.body;
    if (!text) return res.status(400).json({ error: 'text required' });
    activeProxy.contextWindow.push({
      text: (speaker || 'Unknown') + ': ' + text,
      timestamp: Date.now(),
      chunkIndex: chunkIndex || activeProxy.contextWindow.length
    });
    activeProxy.lastTranscriptTime = Date.now();
    activeProxy.transcriptCount = (activeProxy.transcriptCount || 0) + 1;
    // Proactive context window cleanup (same as in transcribeChunk)
    if (activeProxy.contextWindow.length > 100) {
      activeProxy.contextWindow = activeProxy.contextWindow.slice(-60);
    }
    res.json({ injected: true, contextLines: activeProxy.contextWindow.length });
  });

}

module.exports = { mountMeetingProxyRoutes, getActiveProxy: () => activeProxy };
