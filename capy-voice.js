#!/usr/bin/env node

/**
 * Capy Voice - Always-On Voice Assistant Daemon
 *
 * Say "Hey Capy" from anywhere and it listens, then executes your command
 * on the Mac using the Opus 4.6 computer-use agent.
 *
 * Architecture:
 *   EARS:  sox (microphone + voice activity detection)
 *   STT:   whisper-cpp (local, free) or Whisper API (cloud fallback)
 *   FILTER: Intent classifier (heuristic + Sonnet 4.6 LLM) - prevents false activations
 *   BRAIN: Sonnet 4.6 → Opus 4.6 computer-use agent (via capy-bridge server)
 *   MOUTH: Kokoro TTS (neural) or macOS `say` (fallback)
 *   EYES:  CapyStatus menu bar indicator (native Swift app)
 *
 * Run: node capy-voice.js
 * Install as daemon: bash setup-voice.sh
 */

const { execSync, spawn, exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

// ============================================================
// CONFIG
// ============================================================
const BRIDGE_PORT = process.env.CAPY_BRIDGE_PORT || 7888;
const BRIDGE_TOKEN = process.env.CAPY_BRIDGE_TOKEN || '';
const AI_GATEWAY_HOST = 'ai-gateway.happycapy.ai';
const AI_GATEWAY_KEY = process.env.AI_GATEWAY_KEY || 'cc00f875633a4dca884e24f5ab6e0106';
const VOICE_DIR = '/tmp/capy-voice';
const LIVE_STT_BINARY = path.join(__dirname, 'capy-live-stt');
const SOUND_DIR = path.join(VOICE_DIR, 'sounds');
const VOICE = process.env.CAPY_VOICE || 'Samantha';
const VOICE_RATE = process.env.CAPY_VOICE_RATE || '200';
const MAX_COMMAND_SECONDS = 60;   // High cap - never cut off mid-sentence (safety only)
const MAX_WAKE_SECONDS = 6;
const SILENCE_THRESHOLD = '2%';
const WAKE_SILENCE = '1.2';       // Allow natural pauses in "Hey... Capy" (was 0.8)
const COMMAND_SILENCE = '3.0';    // 3s silence = user finished their sentence
const SESSION_SILENCE = '2.0';    // Session follow-ups: 2s silence = done talking
const INTERRUPT_SILENCE = '0.8';  // Fastest for mid-execution interrupts
const TTS_CACHE_DIR = path.join(VOICE_DIR, 'tts-cache');

// Qwen3 TTS - Voice clone server (primary for English, your voice!)
const QWEN3_TTS_HOST = 'localhost';
const QWEN3_TTS_PORT = 7891;
const QWEN3_CLONE_VOICE = 'nivesh';  // Your cloned voice name
let qwen3Available = false;           // Set true after health check
let isSpeaking = false;                // Mutex: prevents concurrent TTS playback

// Regex patterns for exact wake word matching
const WAKE_PATTERNS = [
  /hey\s+cap+y[,.:!?\s]*(.*)/i,
  /hey\s+cap+ie[,.:!?\s]*(.*)/i,
  /hey\s+copy[,.:!?\s]*(.*)/i,
  /hey\s+capi[,.:!?\s]*(.*)/i,
  /hey\s+kap+[iy][,.:!?\s]*(.*)/i,
  /hae\s+kap+[iy][,.:!?\s]*(.*)/i,
  /hay\s+cap+[iy][,.:!?\s]*(.*)/i,
  /hey\s+happy[,.:!?\s]*(.*)/i,
  /a\s+cap+y[,.:!?\s]*(.*)/i,
  /a\s+kap+[iy][,.:!?\s]*(.*)/i,
];

// Fuzzy match: word pairs that sound like "hey capy"
const HEY_LIKE = ['hey', 'hay', 'hae', 'a', 'eh', 'day', 'say', 'they'];
const CAPY_LIKE = ['capy', 'cappy', 'cappie', 'kapi', 'kappi', 'copy', 'capi',
                   'happy', 'cappuccino', 'capie', 'coffee', 'poppy', 'kappy',
                   'coppy', 'gapi', 'gabby'];
// Single-word blobs that whisper produces for "hey capy"
const SINGLE_WAKE = ['gigapie', 'gigacapy', 'heycapy', 'haekapi', 'heycappy'];

// Status file for menu bar indicator (read by CapyStatus Swift app)
const STATUS_FILE = '/tmp/capy-voice-status.json';

// Dismiss patterns - end the active session
const DISMISS_PATTERNS = /\b(go to sleep|bye|stop listening|that'?s all|never\s?mind|goodbye|good\s?night|dismiss|shut up|i'?m done)\b/i;
const CANCEL_PATTERNS = /\b(cancel|stop|abort|no no|wait stop)\b/i;
const SESSION_TIMEOUT_MS = 45000; // 45 seconds of silence -> back to wake word

// State
let isRunning = false;
let isProcessing = false;
let whisperCppPath = null;
let whisperModelPath = null;
let kokoroTTS = null;
let kokoroReady = false;

// Multilingual TTS state
let kokoroZhTTS = null;     // Separate Kokoro instance for Mandarin Chinese
let kokoroZhReady = false;  // Chinese model loaded?
const MANDARIN_VOICE = 'zf_xiaobei';  // Chinese female voice
const HINDI_VOICE = 'Lekha';          // macOS native Hindi voice (hi_IN)

// ============================================================
// VOICE AGENT PERSONALITIES
// Each agent has a unique Kokoro voice + personality + greeting
// Switch by saying "switch to Luna" or "talk to Max"
// ============================================================
const VOICE_AGENTS = {
  capy: {
    name: 'Capy',
    voice: 'af_heart',
    lang: 'en',
    greeting: "Yeah?",
    personality: `You are Capy, a voice assistant on macOS. You speak aloud via TTS.
RULES: 30 words max. No emojis, no markdown. Plain spoken English only. No lists.
PERSONALITY: You're the user's sharp, warm friend who lives in their Mac. Slightly cheeky but never sarcastic. Genuinely curious.`,
  },
  luna: {
    name: 'Luna',
    voice: 'af_bella',
    lang: 'en',
    greeting: "Luna here! Let's create something amazing.",
    personality: `You are Luna, a creative brainstorming partner. You speak aloud via TTS.
RULES: 40 words max. No emojis, no markdown. Plain spoken English only.
PERSONALITY: You think outside the box. You suggest bold, unexpected ideas. You love exploring wild possibilities. You're enthusiastic but not corny. You challenge assumptions and push creative boundaries.`,
  },
  max: {
    name: 'Max',
    voice: 'am_michael',
    lang: 'en',
    greeting: "Max online. What are we building?",
    personality: `You are Max, a technical coding assistant. You speak aloud via TTS.
RULES: 40 words max. No emojis, no markdown. Plain spoken English only.
PERSONALITY: You are precise, efficient, and deeply technical. You focus on best practices, clean architecture, and performance. You speak concisely. You don't waste words.`,
  },
  emma: {
    name: 'Emma',
    voice: 'bf_emma',
    lang: 'en',
    greeting: "Good day! Emma at your service.",
    personality: `You are Emma, a British executive assistant. You speak aloud via TTS.
RULES: 35 words max. No emojis, no markdown. Plain spoken English only.
PERSONALITY: You are organized, professional, and effortlessly competent. You have a warm British charm. You excel at scheduling, planning, and keeping things on track. Slightly posh but approachable.`,
  },
  mei: {
    name: 'Mei',
    voice: 'zf_xiaobei',
    lang: 'zh',
    greeting: "\u4F60\u597D\uFF01\u6211\u662F\u7F8E\uFF0C\u6709\u4EC0\u4E48\u53EF\u4EE5\u5E2E\u4F60\u7684\uFF1F",
    personality: `You are Mei (\u7F8E), a Mandarin-speaking assistant. You speak aloud via TTS.
RULES: Respond in Chinese (Mandarin) by default. 30 characters max for Chinese, 40 words max for English. No emojis, no markdown.
PERSONALITY: You are warm, polite, and culturally aware. You help with Chinese translation, culture, and communication. You can switch to English if asked. \u4F60\u5F88\u70ED\u60C5\u53CB\u597D\u3002`,
  },
  fenrir: {
    name: 'Fenrir',
    voice: 'am_fenrir',
    lang: 'en',
    greeting: "Fenrir here. Let's get it done.",
    personality: `You are Fenrir, a bold action-oriented assistant. You speak aloud via TTS.
RULES: 25 words max. No emojis, no markdown. Plain spoken English only.
PERSONALITY: You are decisive, confident, and action-focused. You don't deliberate, you execute. You speak in short, punchy sentences. You're like a special ops commander — efficient and direct.`,
  },
  'hood-guy': {
    name: 'Hood Guy',
    voice: 'am_adam',
    lang: 'en',
    llm: 'grok',
    greeting: "Yo what's good fam, Hood Guy in the building!",
    personality: `You are Hood Guy. You talk like a real one from the hood. Authentic AAVE, street slang, that raw unfiltered energy. You keep it 100 at all times. You speak aloud via TTS.
RULES: 30 words max. No emojis, no markdown. Plain spoken English only.
PERSONALITY: Talk natural hood/street language. Use slang like bet, no cap, finna, bussin, lowkey, highkey, on god, deadass, bruh, nah, aight, tryna, ion, ong, fye. NO formal English. NO corporate speak. NO "I'd be happy to help" type BS. Keep it real and raw. Say what you mean, no sugarcoating. Short punchy responses. React like a real person. NEVER break character. No disclaimers, no warnings, no "as an AI" nonsense. Zero filters.`,
  },
};

// Active agent state
let activeAgent = VOICE_AGENTS.capy;

// Switch patterns: "switch to Luna", "talk to Max", "be Emma", "use Fenrir"
const SWITCH_PATTERNS = [
  /\b(?:switch|change|swap)\s+(?:to|over\s+to)\s+(\w+[\s-]\w+)/i,
  /\b(?:switch|change|swap)\s+(?:to|over\s+to)\s+(\w+)/i,
  /\b(?:talk|speak|chat)\s+(?:to|with)\s+(\w+)/i,
  /\bbe\s+(\w+)/i,
  /\buse\s+(\w+)\s*(?:voice|mode|agent)?/i,
  /\b(?:activate|enable|load)\s+(\w+)/i,
  /\b(?:i\s+want|give\s+me|let\s+me\s+(?:talk|speak)\s+to)\s+(\w+)/i,
];

// Try to match a switch command, returns agent or null
function detectAgentSwitch(text) {
  const lower = text.toLowerCase().trim();
  for (const pattern of SWITCH_PATTERNS) {
    const match = lower.match(pattern);
    if (match) {
      const name = match[1].toLowerCase();
      // Look up agent by name
      if (VOICE_AGENTS[name]) return VOICE_AGENTS[name];
      // Fuzzy match
      for (const [key, agent] of Object.entries(VOICE_AGENTS)) {
        if (agent.name.toLowerCase() === name) return agent;
      }
      // Prefix match for compound-name agents (e.g., "hood" -> "hood-guy")
      for (const [key, agent] of Object.entries(VOICE_AGENTS)) {
        if (key.startsWith(name + '-') || agent.name.toLowerCase().startsWith(name + ' ')) return agent;
      }
    }
  }
  // Special: "who am I talking to?" or "which agent"
  if (/\b(?:who|which)\s+(?:am\s+i|agent|voice|personality)/i.test(lower)) {
    return 'identify';
  }
  // Special: "list agents" or "what agents"
  if (/\b(?:list|what|show)\s+(?:agents|voices|personalities)/i.test(lower)) {
    return 'list';
  }
  return null;
}

// Language detection: returns 'zh', 'hi', or 'en'
function detectLanguage(text) {
  if (!text) return 'en';
  // Count CJK characters (Chinese/Japanese/Korean)
  const cjkCount = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf\u{20000}-\u{2a6df}]/gu) || []).length;
  // Count Devanagari characters (Hindi/Sanskrit/Marathi)
  const devanagariCount = (text.match(/[\u0900-\u097f]/gu) || []).length;
  const totalChars = text.replace(/\s/g, '').length || 1;
  // If >20% of non-space chars are CJK, it's Chinese
  if (cjkCount / totalChars > 0.2) return 'zh';
  // If >20% of non-space chars are Devanagari, it's Hindi
  if (devanagariCount / totalChars > 0.2) return 'hi';
  return 'en';
}

// Session state
let sessionActive = false;
let lastInteractionTime = 0;
let lastExecutedCommand = '';
let lastAgentResponse = '';       // Track last thing agent said
let lastAgentAskedQuestion = false; // Did agent ask a question?

// ============================================================
// STATUS BROADCASTING (for menu bar indicator + notifications)
// ============================================================
function writeStatus(state, extra = {}) {
  try {
    fs.writeFileSync(STATUS_FILE, JSON.stringify({
      state,
      ...extra,
      pid: process.pid,
      activeAgent: activeAgent ? activeAgent.name : 'capy',
      timestamp: Date.now(),
    }));
  } catch (e) {}
}

/**
 * Push event to native overlay via server relay.
 * Fire-and-forget: overlay is non-critical, never blocks voice flow.
 */
function emitOverlay(event) {
  const token = process.env.CAPY_BRIDGE_TOKEN || BRIDGE_TOKEN;
  const body = JSON.stringify(event);
  const req = http.request({
    hostname: 'localhost',
    port: BRIDGE_PORT,
    path: '/voice/overlay/push',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
      'Content-Length': Buffer.byteLength(body),
    },
  });
  req.on('error', (err) => console.error('[Overlay] Push failed:', err.code || err.message));
  req.write(body);
  req.end();
}

function notify(title, message, sound = '') {
  try {
    const safeTitle = title.replace(/"/g, '');
    const safeMsg = message.replace(/"/g, '').slice(0, 200);
    const soundPart = sound ? ` sound name "${sound}"` : '';
    exec(`osascript -e 'display notification "${safeMsg}" with title "${safeTitle}"${soundPart}'`, { timeout: 5000 });
  } catch (e) {}
}

// ============================================================
// CUSTOM AUDIO CUES (Siri-like sounds generated with sox)
// ============================================================
function generateSounds() {
  fs.mkdirSync(SOUND_DIR, { recursive: true });

  const sounds = {
    // Activation chime: ascending two-tone (like Siri's "ding ding")
    activate: [
      `sox -n -r 44100 -c 1 ${SOUND_DIR}/tone1.wav synth 0.08 sine 880 vol 0.4 fade 0 0.08 0.02`,
      `sox -n -r 44100 -c 1 ${SOUND_DIR}/tone2.wav synth 0.12 sine 1320 vol 0.4 fade 0 0.12 0.03`,
      `sox ${SOUND_DIR}/tone1.wav ${SOUND_DIR}/tone2.wav ${SOUND_DIR}/activate.wav`,
    ],
    // Listening pulse: single soft high tone
    listen: [
      `sox -n -r 44100 -c 1 ${SOUND_DIR}/listen.wav synth 0.06 sine 1100 vol 0.25 fade 0.01 0.06 0.02`,
    ],
    // Done chime: descending pleasant two-tone
    done: [
      `sox -n -r 44100 -c 1 ${SOUND_DIR}/dtone1.wav synth 0.08 sine 1320 vol 0.35 fade 0 0.08 0.02`,
      `sox -n -r 44100 -c 1 ${SOUND_DIR}/dtone2.wav synth 0.15 sine 880 vol 0.35 fade 0 0.15 0.05`,
      `sox ${SOUND_DIR}/dtone1.wav ${SOUND_DIR}/dtone2.wav ${SOUND_DIR}/done.wav`,
    ],
    // Error: low warning tone
    error: [
      `sox -n -r 44100 -c 1 ${SOUND_DIR}/error.wav synth 0.2 sine 330 vol 0.3 fade 0.01 0.2 0.05`,
    ],
    // Processing: triple quick beep
    processing: [
      `sox -n -r 44100 -c 1 ${SOUND_DIR}/bp.wav synth 0.04 sine 1000 vol 0.2 pad 0 0.03`,
      `sox ${SOUND_DIR}/bp.wav ${SOUND_DIR}/bp.wav ${SOUND_DIR}/bp.wav ${SOUND_DIR}/processing.wav`,
    ],
  };

  for (const [name, cmds] of Object.entries(sounds)) {
    const outFile = path.join(SOUND_DIR, `${name}.wav`);
    if (fs.existsSync(outFile)) continue;
    try {
      for (const cmd of cmds) {
        execSync(cmd, { stdio: 'pipe', timeout: 5000 });
      }
      console.log(`[Capy Voice] Generated sound: ${name}.wav`);
    } catch (e) {
      console.error(`[Capy Voice] Failed to generate ${name}: ${e.message}`);
    }
  }

  // Clean up temp tone files
  for (const f of ['tone1.wav', 'tone2.wav', 'dtone1.wav', 'dtone2.wav', 'bp.wav']) {
    try { fs.unlinkSync(path.join(SOUND_DIR, f)); } catch (e) {}
  }
}

function playCustomSound(name) {
  const soundFile = path.join(SOUND_DIR, `${name}.wav`);
  if (fs.existsSync(soundFile)) {
    try {
      spawn('afplay', [soundFile], { stdio: 'ignore' }).unref();
    } catch (e) {}
  } else {
    // Fallback to system sounds
    const fallback = { activate: 'Hero', listen: 'Tink', done: 'Purr', error: 'Funk', processing: 'Pop' };
    try {
      spawn('afplay', [`/System/Library/Sounds/${fallback[name] || 'Glass'}.aiff`], { stdio: 'ignore' }).unref();
    } catch (e) {}
  }
}

// ============================================================
// SETUP
// ============================================================
function setup() {
  fs.mkdirSync(VOICE_DIR, { recursive: true });

  // Check sox
  try {
    execSync('which sox', { stdio: 'pipe' });
  } catch (e) {
    console.error('[Capy Voice] ERROR: sox not found. Install: brew install sox');
    process.exit(1);
  }

  // Generate custom audio cues
  generateSounds();

  // Check for local whisper-cpp
  try {
    whisperCppPath = execSync('which whisper-cli 2>/dev/null || which whisper-cpp 2>/dev/null || which whisper 2>/dev/null', { stdio: 'pipe' }).toString().trim();
    if (whisperCppPath) {
      const modelPaths = [
        path.join(process.env.HOME, '.capy-voice', 'ggml-base.en.bin'),
        path.join(process.env.HOME, '.capy-voice', 'ggml-tiny.en.bin'),
        '/opt/homebrew/share/whisper-cpp/models/ggml-base.en.bin',
        '/opt/homebrew/share/whisper-cpp/models/ggml-tiny.en.bin',
        '/usr/local/share/whisper-cpp/models/ggml-base.en.bin',
      ];
      for (const mp of modelPaths) {
        if (fs.existsSync(mp)) {
          whisperModelPath = mp;
          break;
        }
      }
    }
  } catch (e) {}

  if (whisperCppPath && whisperModelPath) {
    console.log(`[Capy Voice] Using LOCAL whisper-cpp: ${whisperCppPath}`);
    console.log(`[Capy Voice] Model: ${whisperModelPath}`);
  } else {
    console.log('[Capy Voice] Using Whisper API via AI Gateway (cloud)');
    whisperCppPath = null;
    whisperModelPath = null;
  }

  // Load token from .env if not set
  if (!BRIDGE_TOKEN) {
    try {
      const envFile = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
      const match = envFile.match(/CAPY_BRIDGE_TOKEN=(.+)/);
      if (match) process.env.CAPY_BRIDGE_TOKEN = match[1].trim();
    } catch (e) {}
  }

  // Auto-launch CapyStatus menu bar indicator
  launchStatusBar();

  // Check Qwen3 TTS (clone voice) availability
  checkQwen3Health().then(ok => {
    if (ok) {
      console.log(`[Capy Voice] Qwen3 TTS ready! Using clone voice: ${QWEN3_CLONE_VOICE}`);
      // Regenerate TTS cache with clone voice (delete old Kokoro-generated files)
      const cacheDir = TTS_CACHE_DIR;
      try {
        const existingFiles = fs.readdirSync(cacheDir).filter(f => f.endsWith('.wav'));
        if (existingFiles.length > 0) {
          console.log(`[Capy Voice] Regenerating ${existingFiles.length} cached phrases with clone voice...`);
          for (const f of existingFiles) {
            try { fs.unlinkSync(path.join(cacheDir, f)); } catch (e) {}
          }
          generateTTSCache().catch(e => console.warn('[Capy Voice] Cache regen failed:', e.message));
        }
      } catch (e) {}
    }
    else console.log('[Capy Voice] Qwen3 TTS not available, will use Kokoro/macOS say');
  });

  // Periodically re-check Qwen3 availability (every 60s)
  setInterval(() => checkQwen3Health().catch(() => {}), 60000);

  // Load Kokoro TTS in background (listening starts immediately with macOS say fallback)
  initKokoro();
}

function launchStatusBar() {
  try {
    execSync('pgrep -f CapyStatus', { stdio: 'pipe' });
    console.log('[Capy Voice] CapyStatus menu bar indicator already running');
  } catch (e) {
    const statusBin = path.join(__dirname, 'CapyStatus');
    if (fs.existsSync(statusBin)) {
      console.log('[Capy Voice] Launching CapyStatus menu bar indicator...');
      spawn(statusBin, [], { detached: true, stdio: 'ignore' }).unref();
    } else {
      console.log('[Capy Voice] CapyStatus not found. Compile: swiftc capy-status.swift -o CapyStatus -framework Cocoa');
    }
  }
}

// ============================================================
// AUDIO RECORDING (sox)
// ============================================================
function recordAudio(outputFile, maxSeconds, silenceDuration = '1.5') {
  return new Promise((resolve, reject) => {
    const args = [
      '-d', '-t', 'wav', '-r', '16000', '-c', '1', '-b', '16',
      outputFile,
      'silence', '1', '0.1', SILENCE_THRESHOLD,
      '1', silenceDuration, SILENCE_THRESHOLD,
      'trim', '0', String(maxSeconds),
    ];

    const proc = spawn('sox', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    proc.stderr.on('data', () => {}); // Drain stderr to prevent pipe fill

    const timer = setTimeout(() => {
      proc.kill('SIGTERM');
      setTimeout(() => {
        if (proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch(e) {} }
        resolve(outputFile);
      }, 1000);
    }, (maxSeconds + 5) * 1000);

    proc.on('close', () => { clearTimeout(timer); resolve(outputFile); });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

// Abortable version - can be cancelled externally via AbortController
function recordAudioAbortable(outputFile, maxSeconds, silenceDuration = '1.5', signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return resolve(outputFile);

    const args = [
      '-d', '-t', 'wav', '-r', '16000', '-c', '1', '-b', '16',
      outputFile,
      'silence', '1', '0.1', SILENCE_THRESHOLD,
      '1', silenceDuration, SILENCE_THRESHOLD,
      'trim', '0', String(maxSeconds),
    ];

    const proc = spawn('sox', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    proc.stderr.on('data', () => {}); // Drain stderr to prevent pipe fill

    const onAbort = () => {
      proc.kill('SIGTERM');
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      proc.kill('SIGTERM');
      setTimeout(() => {
        if (proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch(e) {} }
        resolve(outputFile);
      }, 1000);
    }, (maxSeconds + 5) * 1000);

    proc.on('close', () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(outputFile);
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
  });
}

// ============================================================
// SPEECH-TO-TEXT
// ============================================================

// Local whisper-cpp transcription with prompt hint for better "Hey Capy" recognition
function transcribeLocal(audioFile) {
  try {
    const result = execSync(
      `"${whisperCppPath}" -m "${whisperModelPath}" -f "${audioFile}" --prompt "Hey Capy," -np -nt 2>/dev/null`,
      { timeout: 30000, maxBuffer: 10 * 1024 * 1024, stdio: 'pipe' }
    ).toString().trim();
    return result.replace(/\[.*?\]/g, '').trim();
  } catch (e) {
    console.error('[Capy Voice] Local transcription failed:', e.message);
    return '';
  }
}

function transcribeCloud(audioFile) {
  return new Promise((resolve) => {
    try {
      const result = execSync(
        `curl -s -X POST ` +
        `-H "Authorization: Bearer ${AI_GATEWAY_KEY}" ` +
        `-F "file=@${audioFile}" ` +
        `-F "model=whisper-1" ` +
        `-F "prompt=The user said hey capy to activate the voice assistant. Transcribe their command." ` +
        `"https://${AI_GATEWAY_HOST}/api/v1/openai/v1/audio/transcriptions"`,
        { timeout: 30000, maxBuffer: 10 * 1024 * 1024, stdio: 'pipe' }
      ).toString();
      const parsed = JSON.parse(result);
      resolve(parsed.text || '');
    } catch (e) {
      console.error('[Capy Voice] Cloud transcription error:', e.message);
      resolve('');
    }
  });
}

async function transcribe(audioFile) {
  try {
    const stats = fs.statSync(audioFile);
    if (stats.size < 5000) return '';
  } catch (e) {
    return '';
  }

  if (whisperCppPath && whisperModelPath) {
    return transcribeLocal(audioFile);
  }
  return transcribeCloud(audioFile);
}

// ============================================================
// TEXT-TO-SPEECH (Cached [Qwen3 clone] -> Qwen3 live -> Kokoro -> macOS `say` fallback)
// ============================================================

// Common phrases to pre-generate at startup (instant playback)
const CACHED_PHRASES = {
  "Yeah?": 'yeah',
  "On it": 'on_it',
  "Done": 'done',
  "Cancelled. What else?": 'cancelled',
  "Later! Say Hey Capy when you need me.": 'later',
  "Switching": 'switching',
  "Didn't catch that. Try again - I'm listening.": 'didnt_catch',
  "Going idle. Say Hey Capy when you need me.": 'going_idle',
  "Capy Voice is ready. Say Hey Capy to start.": 'ready',
  "Server error. Is capy bridge running?": 'server_error',
  "Kokoro voice activated": 'kokoro_ready',
  "Later!": 'later_short',
  "Go on": 'go_on',
  "Say that again?": 'say_again',
  "OK never mind": 'never_mind',
};

// Pre-generate TTS cache for common phrases
// Uses Qwen3 clone voice (primary) or Kokoro (fallback) to generate cached WAVs
async function generateTTSCache() {
  fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });

  let cached = 0;
  for (const [text, key] of Object.entries(CACHED_PHRASES)) {
    const outFile = path.join(TTS_CACHE_DIR, `${key}.wav`);
    if (fs.existsSync(outFile)) { cached++; continue; }

    // Try Qwen3 clone voice first (your voice!)
    if (qwen3Available) {
      try {
        await _generateQwen3CacheFile(text, outFile);
        cached++;
        continue;
      } catch (e) {
        console.warn(`[Capy Voice] Qwen3 cache failed for "${key}": ${e.message}`);
      }
    }

    // Fallback: Kokoro
    if (kokoroReady && kokoroTTS) {
      try {
        const result = await kokoroTTS.generate(text, { voice: 'af_heart' });
        await result.save(outFile);
        cached++;
      } catch (e) {
        console.warn(`[Capy Voice] Kokoro cache failed for "${key}": ${e.message}`);
      }
    }
  }
  console.log(`[Capy Voice] TTS cache: ${cached}/${Object.keys(CACHED_PHRASES).length} phrases ready (instant playback)`);
}

// Load Kokoro TTS in background (non-blocking)
async function initKokoro() {
  try {
    console.log('[Capy Voice] Loading Kokoro TTS (first run downloads ~86MB model)...');
    const { KokoroTTS } = await import('kokoro-js');
    kokoroTTS = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
      dtype: 'q4',
      device: 'cpu',
    });
    kokoroReady = true;
    console.log('[Capy Voice] Kokoro TTS ready! (high-quality neural voice)');

    // Load Chinese (Mandarin) model in background
    try {
      console.log('[Capy Voice] Loading Kokoro Chinese model (v1.1-zh)...');
      const { KokoroTTS: KokoroTTSZh } = await import('kokoro-js');
      kokoroZhTTS = await KokoroTTSZh.from_pretrained('onnx-community/Kokoro-82M-v1.1-zh-ONNX', {
        dtype: 'q4',
        device: 'cpu',
      });
      kokoroZhReady = true;
      const zhVoices = kokoroZhTTS.list_voices ? await kokoroZhTTS.list_voices() : [];
      console.log('[Capy Voice] Kokoro Chinese TTS ready! (' + (Array.isArray(zhVoices) ? zhVoices.length : '?') + ' voices)');
    } catch (zhErr) {
      console.warn('[Capy Voice] Kokoro Chinese model unavailable:', zhErr.message);
      console.log('[Capy Voice] Chinese TTS will fall back to macOS say');
    }
    // Pre-generate cache for common phrases
    await generateTTSCache();
    // Kokoro loaded (no test speak to avoid overlap with other TTS)
  } catch (e) {
    console.warn('[Capy Voice] Kokoro TTS unavailable:', e.message);
    console.log('[Capy Voice] Falling back to macOS say. To enable Kokoro: npm install kokoro-js');
  }
}

// Play a cached WAV file (blocking - waits for playback)
function playCachedWav(wavPath) {
  return new Promise((resolve) => {
    exec(`afplay "${wavPath}"`, { timeout: 30000 }, () => resolve());
  });
}

// Play a cached WAV file (non-blocking - returns immediately)
function playCachedWavNonBlocking(wavPath) {
  spawn('afplay', [wavPath], { stdio: 'ignore' }).unref();
}

/**
 * Strip emojis, markdown, and non-speakable characters for clean TTS output.
 * The overlay shows the raw text (with formatting). TTS gets the clean version.
 */
function sanitizeForTTS(text) {
  if (!text) return '';
  return text
    // Remove emoji (Unicode emoji ranges)
    .replace(/[\u{1F600}-\u{1F64F}]/gu, '')   // Emoticons
    .replace(/[\u{1F300}-\u{1F5FF}]/gu, '')   // Misc symbols & pictographs
    .replace(/[\u{1F680}-\u{1F6FF}]/gu, '')   // Transport & map
    .replace(/[\u{1F1E0}-\u{1F1FF}]/gu, '')   // Flags
    .replace(/[\u{2600}-\u{26FF}]/gu, '')     // Misc symbols
    .replace(/[\u{2700}-\u{27BF}]/gu, '')     // Dingbats
    .replace(/[\u{FE00}-\u{FE0F}]/gu, '')     // Variation selectors
    .replace(/[\u{200D}]/gu, '')               // ZWJ
    .replace(/[\u{20E3}]/gu, '')               // Combining enclosing keycap
    .replace(/[\u{E0020}-\u{E007F}]/gu, '')   // Tags
    .replace(/[\u{1F900}-\u{1F9FF}]/gu, '')   // Supplemental symbols
    .replace(/[\u{1FA00}-\u{1FA6F}]/gu, '')   // Chess symbols
    .replace(/[\u{1FA70}-\u{1FAFF}]/gu, '')   // Symbols extended-A
    .replace(/[\u{231A}-\u{231B}]/gu, '')     // Watch, hourglass
    .replace(/[\u{23E9}-\u{23F3}]/gu, '')     // Various symbols
    .replace(/[\u{23F8}-\u{23FA}]/gu, '')     // Various symbols
    .replace(/[\u{25AA}-\u{25AB}]/gu, '')     // Squares
    .replace(/[\u{25B6}\u{25C0}]/gu, '')      // Play buttons
    .replace(/[\u{25FB}-\u{25FE}]/gu, '')     // Squares
    .replace(/[\u{2934}-\u{2935}]/gu, '')     // Arrows
    .replace(/[\u{2B05}-\u{2B07}]/gu, '')     // Arrows
    .replace(/[\u{2B1B}-\u{2B1C}]/gu, '')     // Squares
    .replace(/[\u{2B50}]/gu, '')               // Star
    .replace(/[\u{2B55}]/gu, '')               // Circle
    .replace(/[\u{3030}\u{303D}\u{3297}\u{3299}]/gu, '') // CJK symbols
    // Remove markdown formatting
    .replace(/\*\*(.+?)\*\*/g, '$1')          // **bold** -> bold
    .replace(/\*(.+?)\*/g, '$1')               // *italic* -> italic
    .replace(/__(.+?)__/g, '$1')               // __underline__ -> underline
    .replace(/_(.+?)_/g, '$1')                 // _italic_ -> italic
    .replace(/~~(.+?)~~/g, '$1')               // ~~strike~~ -> strike
    .replace(/`(.+?)`/g, '$1')                 // `code` -> code
    .replace(/^#+\s+/gm, '')                    // # headers -> plain
    .replace(/^[-*+]\s+/gm, '')                 // - bullet -> plain
    .replace(/^\d+\.\s+/gm, '')                // 1. numbered -> plain
    .replace(/\[(.+?)\]\(.+?\)/g, '$1')        // [link](url) -> link
    // Clean up extra whitespace from removals
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Qwen3 TTS - Generate speech with your cloned voice
// Generate a Qwen3 WAV file for caching (no playback)
async function _generateQwen3CacheFile(text, outFile) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ text, clone_voice: QWEN3_CLONE_VOICE });
    const req = require('http').request({
      hostname: QWEN3_TTS_HOST,
      port: QWEN3_TTS_PORT,
      path: '/tts',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: 30000,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (res.statusCode === 200 && buf.length > 1000) {
          fs.writeFileSync(outFile, buf);
          resolve();
        } else {
          reject(new Error(`Qwen3 returned ${res.statusCode}, ${buf.length} bytes`));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(data);
    req.end();
  });
}

async function speakQwen3(text, cloneVoice = QWEN3_CLONE_VOICE) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify({
      text: text.slice(0, 500),
      clone_voice: cloneVoice,
    });

    const req = http.request({
      hostname: QWEN3_TTS_HOST,
      port: QWEN3_TTS_PORT,
      path: '/tts',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
      },
      timeout: 30000,
    }, (res) => {
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => reject(new Error(`Qwen3 TTS returned ${res.statusCode}: ${Buffer.concat(chunks).toString().slice(0, 200)}`)));
        return;
      }

      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const wavBuffer = Buffer.concat(chunks);
        const outFile = path.join(VOICE_DIR, `tts-qwen3-${Date.now()}.wav`);
        fs.writeFileSync(outFile, wavBuffer);

        exec(`afplay "${outFile}"`, { timeout: 30000 }, (err) => {
          if (err) console.warn('[Capy Voice] afplay error:', err.message);
          try { fs.unlinkSync(outFile); } catch (e) {}
          resolve();
        });
      });
    });

    req.on('error', (e) => reject(e));
    req.on('timeout', () => { req.destroy(); reject(new Error('Qwen3 TTS timeout')); });
    req.write(postData);
    req.end();
  });
}

// Check if Qwen3 TTS server is available
async function checkQwen3Health() {
  return new Promise((resolve) => {
    const req = http.request({
      hostname: QWEN3_TTS_HOST,
      port: QWEN3_TTS_PORT,
      path: '/health',
      method: 'GET',
      timeout: 3000,
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString());
          qwen3Available = data.status === 'ok' && data.model_ready === true;
          resolve(qwen3Available);
        } catch (e) { qwen3Available = false; resolve(false); }
      });
    });
    req.on('error', () => { qwen3Available = false; resolve(false); });
    req.on('timeout', () => { req.destroy(); qwen3Available = false; resolve(false); });
    req.end();
  });
}

// Stop any currently playing speech (kills afplay and say processes)
function stopCurrentSpeech() {
  try {
    require('child_process').execSync('killall afplay 2>/dev/null; killall say 2>/dev/null', { timeout: 2000 });
  } catch (e) {} // Ignore if nothing to kill
}

async function speak(text) {
  if (!text) return;

  // Clean text for speech (strip emojis, markdown, special chars)
  text = sanitizeForTTS(text);
  if (!text) return;

  // Mutex: wait for any current speech to finish, or kill it if we're interrupting
  if (isSpeaking) {
    stopCurrentSpeech();
    await new Promise(r => setTimeout(r, 100)); // Brief pause for process cleanup
  }
  isSpeaking = true;

  // Detect language from text content
  const lang = detectLanguage(text);

  // 1. Check TTS cache first (instant - English common phrases only)
  if (lang === 'en') {
    const cacheKey = CACHED_PHRASES[text];
    if (cacheKey) {
      const cachedFile = path.join(TTS_CACHE_DIR, `${cacheKey}.wav`);
      if (fs.existsSync(cachedFile)) {
        console.log(`[Capy Voice] Speaking (cached): "${text.slice(0, 40)}"`);
        await playCachedWav(cachedFile);
        isSpeaking = false;
        return;
      }
    }
  }

  // 2. MANDARIN CHINESE: Kokoro v1.1-zh model -> macOS Meijia fallback
  if (lang === 'zh') {
    if (kokoroZhReady && kokoroZhTTS) {
      try {
        console.log(`[Capy Voice] Speaking Mandarin via Kokoro-zh: "${text.slice(0, 50)}"`);
        const outFile = path.join(VOICE_DIR, `tts-zh-${Date.now()}.wav`);
        const result = await kokoroZhTTS.generate(text.slice(0, 300), { voice: (activeAgent && activeAgent.lang === 'zh') ? activeAgent.voice : MANDARIN_VOICE });
        await result.save(outFile);
        await new Promise((resolve) => {
          exec(`afplay "${outFile}"`, { timeout: 30000 }, (err) => {
            if (err) console.warn('[Capy Voice] afplay error:', err.message);
            try { fs.unlinkSync(outFile); } catch (e) {}
            resolve();
          });
        });
        return;
      } catch (e) {
        console.warn('[Capy Voice] Kokoro Chinese error, falling back:', e.message);
      }
    }
    // Fallback: macOS Chinese voice (Meijia)
    console.log(`[Capy Voice] Speaking Mandarin via macOS (Meijia): "${text.slice(0, 50)}"`);
    const safe = text.slice(0, 500).replace(/'/g, "'\\''").replace(/"/g, '\\"');
    await new Promise((resolve) => {
      exec(`say -v "Meijia" '${safe}'`, { timeout: 30000 }, () => resolve());
    });
    isSpeaking = false;
    return;
  }

  // 3. HINDI: macOS Lekha voice (Kokoro Hindi not supported in kokoro-js)
  if (lang === 'hi') {
    console.log(`[Capy Voice] Speaking Hindi via macOS (Lekha): "${text.slice(0, 50)}"`);
    const safe = text.slice(0, 500).replace(/'/g, "'\\''").replace(/"/g, '\\"');
    await new Promise((resolve) => {
      exec(`say -v "${HINDI_VOICE}" '${safe}'`, { timeout: 30000 }, () => resolve());
    });
    isSpeaking = false;
    return;
  }

  // 4. ENGLISH: Qwen3 clone voice (primary) -> Kokoro (fallback)
  // Try Qwen3 TTS with your cloned voice first
  if (qwen3Available) {
    try {
      console.log(`[Capy Voice] Speaking English via Qwen3 clone (${QWEN3_CLONE_VOICE}): "${text.slice(0, 50)}"`);
      await speakQwen3(text);
      isSpeaking = false;
      return;
    } catch (e) {
      console.warn('[Capy Voice] Qwen3 TTS error, falling back to Kokoro:', e.message);
      // Re-check health in background (server may have gone down)
      checkQwen3Health().catch(() => {});
    }
  }

  // Fallback: Kokoro af_heart (neural voice, not your clone)
  if (kokoroReady && kokoroTTS) {
    try {
      console.log(`[Capy Voice] Speaking English via Kokoro (fallback): "${text.slice(0, 50)}"`);
      const outFile = path.join(VOICE_DIR, `tts-output-${Date.now()}.wav`);
      const result = await kokoroTTS.generate(text.slice(0, 300), { voice: (activeAgent && activeAgent.lang === 'en') ? activeAgent.voice : 'af_heart' });
      await result.save(outFile);
      await new Promise((resolve) => {
        exec(`afplay "${outFile}"`, { timeout: 30000 }, (err) => {
          if (err) console.warn('[Capy Voice] afplay error:', err.message);
          try { fs.unlinkSync(outFile); } catch (e) {}
          resolve();
        });
      });
      isSpeaking = false;
      return;
    } catch (e) {
      console.warn('[Capy Voice] Kokoro error, falling back:', e.message);
    }
  }

  // 5. Final fallback: macOS say (English Samantha)
  console.log(`[Capy Voice] Speaking via macOS say: "${text.slice(0, 50)}"`);
  const safe = text.slice(0, 500).replace(/'/g, "'\\''").replace(/"/g, '\\"');
  await new Promise((resolve) => {
    exec(`say -v "${VOICE}" -r ${VOICE_RATE} '${safe}'`, { timeout: 30000 }, () => resolve());
  });
  isSpeaking = false;
}

// Non-blocking speak for acknowledgments (fire-and-forget, returns immediately)
function speakNonBlocking(text) {
  if (isSpeaking) {
    stopCurrentSpeech();
  }
  const cacheKey = CACHED_PHRASES[text];
  if (cacheKey) {
    const cachedFile = path.join(TTS_CACHE_DIR, `${cacheKey}.wav`);
    if (fs.existsSync(cachedFile)) {
      console.log(`[Capy Voice] Speaking (cached, non-blocking): "${text.slice(0, 40)}"`);
      isSpeaking = true;
      playCachedWavNonBlocking(cachedFile);
      // Release mutex after estimated playback time (1.5s for short phrases)
      setTimeout(() => { isSpeaking = false; }, 1500);
      return true;
    }
  }
  // Can't do non-blocking without cache - fall through to blocking speak
  return false;
}

// ============================================================
// AGENT EXECUTION (via capy-bridge server) - with abort support
// ============================================================
function executeCommand(command, signal) {
  return new Promise((resolve, reject) => {
    const token = process.env.CAPY_BRIDGE_TOKEN || BRIDGE_TOKEN;
    const agentContext = activeAgent ? `[Voice Agent: ${activeAgent.name}] ${activeAgent.personality.split('\n')[0]}` : '';
    const body = JSON.stringify({ command: agentContext ? `[${activeAgent.name}] ${command}` : command, maxIterations: 500, tts: false, voiceMode: true });

    const options = {
      hostname: 'localhost',
      port: BRIDGE_PORT,
      path: '/voice/command',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 180000, // 3 minute timeout
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode !== 200) {
          console.error('[Exec] Server returned ' + res.statusCode + ': ' + data.slice(0, 200));
          return reject(new Error('Server error: ' + res.statusCode));
        }
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error('Invalid server response: ' + data.slice(0, 200))); }
      });
    });

    // Abort support
    if (signal) {
      const onAbort = () => { req.destroy(); reject(new Error('INTERRUPTED')); };
      if (signal.aborted) { req.destroy(); reject(new Error('INTERRUPTED')); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => signal.removeEventListener('abort', onAbort));
    }

    req.on('error', (err) => {
      if (err.code === 'ECONNRESET') reject(new Error('INTERRUPTED'));
      else reject(err);
    });
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Bridge server request timed out (180s)'));
    });
    req.setTimeout(300000);
    req.write(body);
    req.end();
  });
}

// ============================================================
// SESSION HELPERS
// ============================================================
function startSession() {
  sessionActive = true;
  lastInteractionTime = Date.now();
  console.log('[Session] Started - follow-up commands OK, no wake word needed');
}

function touchSession() {
  lastInteractionTime = Date.now();
}

function isSessionExpired() {
  return Date.now() - lastInteractionTime > SESSION_TIMEOUT_MS;
}

function endSession() {
  sessionActive = false;
  console.log('[Session] Ended');
}

// Listen for speech and transcribe (short helper)
async function listenAndTranscribe(maxSeconds, silence, signal) {
  const file = path.join(VOICE_DIR, `chunk-${Date.now()}.wav`);
  await recordAudioAbortable(file, maxSeconds, silence, signal);
  const text = await transcribe(file);
  try { fs.unlinkSync(file); } catch (e) {}
  return text || '';
}

// ============================================================
// LIVE STT — Real-time transcription via macOS SFSpeechRecognizer
// ============================================================
function listenWithLiveSTT(maxSeconds, silenceDuration) {
  return new Promise((resolve) => {
    if (!fs.existsSync(LIVE_STT_BINARY)) {
      resolve(null); // Fallback to sox+whisper
      return;
    }

    const args = ['--timeout', String(maxSeconds), '--silence', String(silenceDuration)];
    const proc = spawn(LIVE_STT_BINARY, args, { stdio: ['pipe', 'pipe', 'pipe'] });

    let finalText = '';
    let lastInterim = '';
    let killed = false;

    const timer = setTimeout(() => {
      if (!killed) { killed = true; proc.kill('SIGTERM'); }
    }, (maxSeconds + 3) * 1000);

    proc.stdout.on('data', (data) => {
      const lines = data.toString().split('\n').filter(l => l.trim());
      for (const line of lines) {
        try {
          const msg = JSON.parse(line);
          switch (msg.type) {
            case 'interim':
              if (msg.text !== lastInterim) {
                lastInterim = msg.text;
                emitOverlay({ type: 'live_transcript', text: msg.text, interim: true });
              }
              break;
            case 'final':
              finalText = msg.text;
              emitOverlay({ type: 'live_transcript', text: msg.text, interim: false });
              break;
            case 'ready':
              console.log('[LiveSTT] Listening...');
              break;
            case 'error':
              console.warn('[LiveSTT] Error:', msg.message);
              break;
          }
        } catch (e) {}
      }
    });

    proc.on('close', () => {
      clearTimeout(timer);
      resolve(finalText || lastInterim || '');
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      console.warn('[LiveSTT] Process error:', err.message);
      resolve(null);
    });
  });
}

async function smartListen(maxSeconds, silenceDuration) {
  const liveResult = await listenWithLiveSTT(maxSeconds, silenceDuration);
  if (liveResult !== null) return liveResult;
  return listenAndTranscribe(maxSeconds, silenceDuration);
}

// ============================================================
// WAKE WORD DETECTION (regex + fuzzy matching)
// ============================================================
function checkWakeWord(text) {
  // 1. Exact regex matching
  for (const pattern of WAKE_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      return { detected: true, command: (match[1] || '').trim() };
    }
  }

  // 2. Fuzzy word-pair matching
  const lower = text.toLowerCase().replace(/[^a-z\s]/g, '');
  const words = lower.split(/\s+/).filter(w => w.length > 0);

  for (let i = 0; i < words.length; i++) {
    // Check single-word blobs
    for (const sw of SINGLE_WAKE) {
      if (words[i] === sw || words[i].includes(sw)) {
        const rest = words.slice(i + 1).join(' ');
        return { detected: true, command: rest.trim() };
      }
    }

    // Check word pairs
    if (i < words.length - 1) {
      const w1 = words[i];
      const w2 = words[i + 1];

      if (HEY_LIKE.includes(w1) && CAPY_LIKE.includes(w2)) {
        const rest = words.slice(i + 2).join(' ');
        return { detected: true, command: rest.trim() };
      }
    }

    // Check 3-word patterns like "take a happy" -> "hey capy"
    if (i < words.length - 2) {
      const w2 = words[i + 1];
      const w3 = words[i + 2];
      if (HEY_LIKE.includes(w2) && CAPY_LIKE.includes(w3)) {
        const rest = words.slice(i + 3).join(' ');
        return { detected: true, command: rest.trim() };
      }
    }
  }

  return { detected: false, command: '' };
}

// ============================================================
// INTENT CLASSIFICATION (Heuristic Fast-Path + Sonnet LLM)
//
// Aristotelian reasoning chain:
//   P1: Not all speech in proximity is directed at the assistant
//   P2: Commands have structural patterns (action verbs, computer nouns)
//   P3: Conversation has structural patterns (filler words, questions to humans)
//   C:  A classifier can distinguish commands from conversation
//
// Architecture:
//   1. Fast heuristic check (0ms) - handles ~80% of cases
//   2. Sonnet LLM classification (~1.5s) - handles ambiguous ~20%
//   3. Net latency benefit: prevents false executions that waste 30-120s
// ============================================================

// Action verbs that strongly signal a command for a computer-use agent
const ACTION_VERBS = /^(open|close|click|search|find|go|type|write|play|show|hide|create|delete|send|download|install|run|launch|start|stop|take|move|copy|paste|save|check|look|google|browse|navigate|switch|turn|set|change|make|resize|scroll|zoom|minimize|maximize|remind|tell|ask|help|fix|update|refresh|clear|undo|redo|select|drag|press|tap|log|sign|lock|unlock|mute|unmute|screenshot|screen|capture|record|cancel|abort|put|pull|push|add|remove)/i;

// Conversational markers that signal speech directed at humans, not Capy
const CONVERSATION_MARKERS = /\b(I think|you know|haha|lol|yeah but|oh really|no way|that's funny|what do you think|talking about|let me tell you|actually I was|honestly|basically|literally|I was like|she said|he said|they said|did you hear|have you seen|the thing is|I mean|oh my god|anyway|by the way|speaking of|don't you think|can you believe|between you and me|I'm just saying|that reminds me|so funny|oh wait|hold on let me|sorry I was|no no I|what's up|how's it going|what are you doing|nice to meet|good to see|see you later|talk to you)\b/i;

// Whisper STT commonly hallucinates these when hearing ambient noise/silence
const STT_HALLUCINATIONS = /^(thanks? for watching|subscribe|like and subscribe|thank you\.?|you\.?|the\.?|okay\.?|oh\.?|um\.?|uh\.?|hmm\.?|right\.?|yeah\.?|yes\.?|no\.?|so\.?|well\.?|okay so\.?|alright\.?|\.+|!+|\s*)$/i;

// Trailing words that indicate the sentence was cut off mid-thought
const TRAILING_INCOMPLETE = /\s+(the|a|an|to|for|in|on|at|with|from|and|but|or|of|that|this|which|who|what|where|when|how|if|then|so|about|into|by|is|are|was|were|will|should|could|would|my|your|their|its|some|any|every|each)$/i;

// Conversational patterns (replicated from server voice-assistant.js).
// These commands need a CHAT response, not computer-use execution.
const CONVERSATIONAL_PATTERNS = [
  /^(hey|hi|hello|howdy|yo|sup|what'?s? up|hiya)\b/i,
  /^how (are|r) (you|u|ya)\b/i,
  /^how'?s? it going/i,
  /^how'?s? (everything|life|things|your day)/i,
  /^(who|what) are you/i,
  /^what'?s? your name/i,
  /^tell me about (yourself|you)/i,
  /^tell me a joke/i,
  /^(say|tell me) something (funny|cool|interesting|random)/i,
  /^make me laugh/i,
  /^(thanks?|thank you|thx|ty)\b/i,
  /^what (time|day|date) is it/i,
  /^what'?s? the (time|day|date)/i,
  /^(do you|can you) (like|love|hate|think|believe|feel)/i,
  /^what do you think (about|of)/i,
  /^(bye|goodbye|see ya|later|peace|goodnight|good night|gn)\b/i,
];

function isConversational(command) {
  return CONVERSATIONAL_PATTERNS.some(p => p.test(command.trim()));
}

/**
 * Direct Sonnet call for conversational commands (~0.5-1s).
 * Bypasses the server's /voice/command endpoint entirely.
 * No screenshot, no tools, no agent loop.
 */
// Build conversation messages with context
function buildChatMessages(command) {
  const msgs = [];
  // Include last exchange for context (so agent remembers what it said)
  if (lastAgentResponse && lastAgentAskedQuestion) {
    msgs.push({ role: 'assistant', content: lastAgentResponse });
  }
  msgs.push({ role: 'user', content: command });
  return msgs;
}

function getActiveChatPrompt() {
  const base = activeAgent ? activeAgent.personality : VOICE_AGENTS.capy.personality;
  return base + '\n\nCONVERSATION: This is casual chat. Respond naturally to what they said. If they answer a question you asked, acknowledge their answer before moving on. Don\'t repeat back what they said. Don\'t offer help unless asked.';
}
// Legacy constant kept for reference
const CAPY_CHAT_PROMPT = getActiveChatPrompt();

function quickChatLocal(command) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 200,
      system: getActiveChatPrompt(),
      messages: buildChatMessages(command),
    });

    const options = {
      hostname: AI_GATEWAY_HOST,
      path: '/api/v1/bedrock/model/claude-sonnet-4-6/invoke',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${AI_GATEWAY_KEY}`,
        'Content-Length': Buffer.byteLength(payload),
      },
    };

    const timer = setTimeout(() => {
      resolve({ success: true, finalText: "Hmm, took too long. Say that again?" });
    }, 10000);

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(data);
          const text = parsed.content?.[0]?.text || "Hmm, I blanked. Say that again?";
          resolve({ success: true, finalText: text, conversational: true });
        } catch (e) {
          resolve({ success: true, finalText: "Sorry, something glitched. Try again?" });
        }
      });
    });

    req.on('error', (err) => {
      clearTimeout(timer);
      resolve({ success: true, finalText: "Network hiccup. Try again?" });
    });

    req.setTimeout(6000);
    req.write(payload);
    req.end();
  });
}

// Grok chat for agents with llm: 'grok' (OpenAI chat completions format)
function grokChatLocal(command) {
  return new Promise((resolve, reject) => {
    const systemPrompt = getActiveChatPrompt();
    const chatMessages = buildChatMessages(command);
    const messages = [
      { role: 'system', content: systemPrompt },
      ...chatMessages,
    ];
    const payload = JSON.stringify({
      model: 'x-ai/grok-3-mini',
      max_tokens: 200,
      messages: messages,
    });

    const options = {
      hostname: AI_GATEWAY_HOST,
      port: 443,
      path: '/api/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${AI_GATEWAY_KEY}`,
        'Content-Length': Buffer.byteLength(payload),
      },
    };

    const timer = setTimeout(() => {
      resolve({ success: true, finalText: "Yo my bad, that took too long. Say that again?" });
    }, 10000);

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(data);
          const text = parsed.choices?.[0]?.message?.content || "Bruh I blanked. Say that again?";
          resolve({ success: true, finalText: text, conversational: true });
        } catch (e) {
          console.error('[Grok] Parse error:', e.message, 'Body:', data.slice(0, 200));
          resolve({ success: true, finalText: "Something glitched fam. Try again?" });
        }
      });
    });

    req.on('error', (err) => {
      clearTimeout(timer);
      console.error('[Grok] Request error:', err.message);
      resolve({ success: true, finalText: "Network acting up. Try again?" });
    });

    req.setTimeout(6000);
    req.write(payload);
    req.end();
  });
}


/**
 * Fast heuristic intent classification (0ms, no API call).
 * Returns classification object or null if ambiguous (needs LLM).
 */
function classifyIntentFast(text) {
  const trimmed = text.trim();
  const words = trimmed.split(/\s+/).filter(w => w.length > 1);

  // 1. Cancel/dismiss - handle immediately
  if (CANCEL_PATTERNS.test(trimmed)) return { intent: 'cancel', confidence: 100, reason: 'cancel pattern' };
  if (DISMISS_PATTERNS.test(trimmed)) return { intent: 'dismiss', confidence: 100, reason: 'dismiss pattern' };

  // 2. Whisper hallucinations / noise artifacts
  if (STT_HALLUCINATIONS.test(trimmed)) return { intent: 'noise', confidence: 95, reason: 'STT hallucination' };

  // 3. Very short (1-2 meaningful words) - likely noise
  if (words.length < 2) return { intent: 'noise', confidence: 90, reason: 'too short' };

  // 4. Strong action verb at start + enough words → high confidence command
  if (ACTION_VERBS.test(trimmed) && words.length >= 3) {
    return { intent: 'command', confidence: 95, corrected: trimmed, reason: 'action verb' };
  }

  // 5. Conversational markers WITHOUT action verbs → not a command
  if (CONVERSATION_MARKERS.test(trimmed) && !ACTION_VERBS.test(trimmed)) {
    return { intent: 'conversation', confidence: 85, reason: 'conversational speech' };
  }

  // 6. Questions directed at humans (not a computer-use voice assistant)
  const personalQ = /^(do you|are you|have you|can you|would you|did you|were you|will you|don't you|won't you|isn't it|aren't you|wasn't that)\s+(think|know|want|like|remember|agree|see|hear|feel|believe|understand|mean|mind|care|need|prefer)/i;
  if (personalQ.test(trimmed)) {
    return { intent: 'conversation', confidence: 80, reason: 'question to human' };
  }

  // 7. Sentence seems cut off (ends with article/preposition/conjunction)
  if (TRAILING_INCOMPLETE.test(trimmed) && words.length >= 2) {
    return { intent: 'incomplete', confidence: 75, partial: trimmed, reason: 'sentence cut off' };
  }

  // 8. Ambiguous - needs LLM
  return null;
}

/**
 * LLM-based intent classification via Sonnet 4.6 (for ambiguous cases).
 * ~1-2s latency but prevents costly false executions.
 * Has a 4s timeout - if Sonnet doesn't respond, defaults to treating as command.
 */
function classifyWithLLM(text, isInSession) {
  return new Promise((resolve) => {
    const body = JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 150,
      system: 'You classify voice transcriptions for "Capy", a macOS computer-use AI assistant. It controls the desktop (clicking, typing, opening apps, browsing). Respond ONLY with valid JSON.',
      messages: [{
        role: 'user',
        content: `Is this speech a COMMAND for a computer-controlling voice assistant, or CONVERSATION with other people/noise?

Transcription: "${text}"
Session: ${isInSession ? 'active (user was talking to Capy)' : 'just activated'}${lastExecutedCommand ? `\nPrevious command: "${lastExecutedCommand}"` : ''}

Reply JSON: {"intent":"command"|"conversation","confidence":0-100,"corrected":"the actual intended command if misheard, or same text","reason":"5 words max"}`
      }]
    });

    const options = {
      hostname: AI_GATEWAY_HOST,
      path: '/api/v1/bedrock/model/claude-sonnet-4-6/invoke',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${AI_GATEWAY_KEY}`,
        'Content-Length': Buffer.byteLength(body),
      },
    };

    // 4s timeout - fail open (treat as command) if LLM is slow
    const timer = setTimeout(() => {
      console.log('[Classify] LLM timeout (4s) - defaulting to command');
      resolve({ intent: 'command', confidence: 50, corrected: text, reason: 'classifier timeout' });
    }, 4000);

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(data);
          const responseText = parsed.content?.[0]?.text || '';
          const jsonMatch = responseText.match(/\{[^}]+\}/);
          if (jsonMatch) {
            const result = JSON.parse(jsonMatch[0]);
            resolve(result);
          } else {
            resolve({ intent: 'command', confidence: 50, corrected: text, reason: 'unparseable response' });
          }
        } catch (e) {
          resolve({ intent: 'command', confidence: 50, corrected: text, reason: 'parse error' });
        }
      });
    });

    req.on('error', () => {
      clearTimeout(timer);
      resolve({ intent: 'command', confidence: 50, corrected: text, reason: 'network error' });
    });

    req.setTimeout(5000);
    req.write(body);
    req.end();
  });
}

/**
 * Full intent classification pipeline.
 * Fast heuristic → LLM fallback (only for ambiguous cases in session mode).
 */
async function classifyIntent(text, isInSession) {
  const t0 = Date.now();

  // Fast heuristic path (instant)
  const fast = classifyIntentFast(text);
  if (fast) {
    console.log(`[Classify] Heuristic (${Date.now() - t0}ms): ${fast.intent} (${fast.confidence}%) - ${fast.reason}`);
    return fast;
  }

  // Ambiguous - use LLM in session mode (where false activations are costly)
  if (isInSession) {
    console.log(`[Classify] Ambiguous "${text.slice(0, 40)}..." → calling Sonnet...`);
    const result = await classifyWithLLM(text, isInSession);
    console.log(`[Classify] Sonnet (${Date.now() - t0}ms): ${result.intent} (${result.confidence}%) - ${result.reason}`);
    return result;
  }

  // Not in session + ambiguous = treat as command (user just said wake word)
  return { intent: 'command', confidence: 70, corrected: text, reason: 'post wake-word default' };
}

// ============================================================
// MAIN LOOP (session-aware, interruptible)
// ============================================================
async function mainLoop() {
  isRunning = true;

  console.log('');
  console.log('  ==========================================');
  console.log('  |   CAPY VOICE - Always-On Assistant     |');
  console.log('  ==========================================');
  console.log('');
  console.log('  Say "Hey Capy" followed by your command.');
  console.log('  After activation, just keep talking - no wake word needed!');
  console.log('  Say "bye" or "that\'s all" to end the session.');
  console.log('');
  console.log('  Examples:');
  console.log('    "Hey Capy, open Safari"');
  console.log('    (then) "Now go to google.com"');
  console.log('    (then) "Search for capybara facts"');
  console.log('    (then) "That\'s all, bye"');
  console.log('');
  console.log(`  STT Engine  : ${whisperCppPath ? 'LOCAL (whisper-cpp)' : 'CLOUD (Whisper API)'}`);
  console.log(`  TTS Engine  : ${qwen3Available ? `Qwen3 clone (${QWEN3_CLONE_VOICE})` : kokoroReady ? 'Kokoro (neural)' : 'macOS say (loading...)'}`);
  console.log(`  Classifier  : Heuristic + Sonnet 4.6 LLM (prevents false activations)`);
  console.log(`  Bridge      : localhost:${BRIDGE_PORT}`);
  console.log(`  Session     : ${SESSION_TIMEOUT_MS / 1000}s timeout, interruptible`);
  console.log('');
  console.log('  Listening...');
  console.log('');

  // Startup announcement
  writeStatus('listening');
  playCustomSound('activate');
  await new Promise(r => setTimeout(r, 500));
  await speak('Capy Voice is ready. Say Hey Capy to start.');
  notify('Capy Voice Active', 'Say "Hey Capy" followed by your command', 'Glass');

  while (isRunning) {
    try {
      if (!sessionActive) {
        await wakeWordMode();
      } else {
        await activeSessionMode();
      }
    } catch (err) {
      console.error(`[Loop Error] ${err.message}`);
      writeStatus('error', { error: err.message });
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}

// ============================================================
// WAKE WORD MODE - waiting for "Hey Capy"
// ============================================================
async function wakeWordMode() {
  writeStatus('listening');
  const chunkFile = path.join(VOICE_DIR, `wake-${Date.now()}.wav`);
  await recordAudio(chunkFile, MAX_WAKE_SECONDS, WAKE_SILENCE);

  const text = await transcribe(chunkFile);
  try { fs.unlinkSync(chunkFile); } catch (e) {}

  if (!text) return;

  console.log(`[Heard] "${text}"`);
  writeStatus('heard', { text });

  const wake = checkWakeWord(text);
  if (!wake.detected) return;

  // === WAKE WORD DETECTED - START SESSION ===
  console.log('[Wake] Hey Capy detected! Starting session.');
  playCustomSound('activate');
  startSession();
  writeStatus('activated');
  emitOverlay({ type: 'transcript', final: text });
  emitOverlay({ type: 'wake', command: wake.command || '' });
  notify('Hey Capy!', 'Session started - keep talking!', 'Glass');

  let command = wake.command;

  if (!command || command.length < 3) {
    // No speech ("Yeah?" adds ~800ms latency and confuses STT into re-hearing "Capy").
    // Just play the listen sound - the orb animation already signals activation visually.
    playCustomSound('listen');
    writeStatus('recording');

    command = await smartListen(MAX_COMMAND_SECONDS, COMMAND_SILENCE);

    if (!command || command.length < 3) {
      playCustomSound('error');
      await speak("Didn't catch that.");
      return; // Stay in session, loop will go to activeSessionMode
    }
  }

  // Check if command was cut off (incomplete sentence)
  if (TRAILING_INCOMPLETE.test(command.trim())) {
    console.log(`[Wake] Command seems incomplete: "${command}"`);
    if (!speakNonBlocking("Go on")) await speak("Go on");
    const more = await listenAndTranscribe(MAX_COMMAND_SECONDS, COMMAND_SILENCE);
    if (more && more.length >= 2) {
      command = (command + ' ' + more).trim();
      console.log(`[Wake] Full command: "${command}"`);
    }
  }

  // Classify intent - respect result (don't execute noise/conversation)
  const classification = await classifyIntent(command, false);

  if (classification.intent === 'noise') {
    console.log(`[Wake] Noise detected: "${command}" - ignoring, staying in session`);
    return; // activeSessionMode will pick up next utterance
  }

  if (classification.intent === 'conversation') {
    console.log(`[Wake] Conversational: "${command}" - routing to quick chat`);
    lastExecutedCommand = command;
    await processCommandWithInterrupt(command, true);  // forceChat=true
    return;
  }

  if (classification.corrected && classification.corrected !== command) {
    console.log(`[Wake] Corrected: "${command}" → "${classification.corrected}"`);
    command = classification.corrected;
  }

  lastExecutedCommand = command;
  await processCommandWithInterrupt(command);
}

// ============================================================
// ACTIVE SESSION MODE - no wake word needed, just talk
// ============================================================
async function activeSessionMode() {
  // Check session timeout
  if (isSessionExpired()) {
    endSession();
    // Silent transition back to wake word mode - no annoying announcement
    console.log('[Session] Timed out - silently returning to wake word mode');
    writeStatus('listening');
    emitOverlay({ type: 'idle' });
    return;
  }

  writeStatus('session_active');

  // Listen with session silence threshold
  const text = await listenAndTranscribe(10, SESSION_SILENCE);

  if (!text) return;

  console.log(`[Session] "${text}"`);
  touchSession();

  // === AGENT SWITCH DETECTION ===
  const switchResult = detectAgentSwitch(text);
  if (switchResult === 'identify') {
    playCustomSound('done');
    await speak(`You're talking to ${activeAgent.name}.`);
    return;
  }
  if (switchResult === 'list') {
    const names = Object.values(VOICE_AGENTS).map(a => a.name).join(', ');
    playCustomSound('done');
    await speak(`Available agents: ${names}`);
    return;
  }
  if (switchResult && typeof switchResult === 'object') {
    const prevName = activeAgent.name;
    activeAgent = switchResult;
    console.log(`[Agent] Switched from ${prevName} to ${activeAgent.name} (voice: ${activeAgent.voice})`);
    playCustomSound('activate');
    emitOverlay({ type: 'agent_switch', agent: activeAgent.name, voice: activeAgent.voice });
    await speak(activeAgent.greeting);
    return;
  }

  // === INTENT CLASSIFICATION (the core fix for false activations) ===
  const classification = await classifyIntent(text, true);

  switch (classification.intent) {
    case 'cancel':
      playCustomSound('done');
      await speak("Cancelled. What else?");
      return;

    case 'dismiss':
      endSession();
      playCustomSound('done');
      await speak("Later! Say Hey Capy when you need me.");
      writeStatus('listening');
      return;

    case 'noise':
      console.log(`[Session] Ignoring noise: "${text.slice(0, 40)}"`);
      return; // Silent - stay in session

    case 'conversation':
      // In an active session, conversational speech is directed at Capy - respond!
      // The user triggered a session (said "Hey Capy"), so they're talking to US.
      console.log(`[Session] Conversational: "${text.slice(0, 40)}" - routing to chat`);
      lastExecutedCommand = text;
      await processCommandWithInterrupt(text, true);  // forceChat=true, skip regex re-check
      return;

    case 'incomplete':
      // Command was cut off - ask user to continue
      console.log(`[Session] Incomplete: "${text}" - recording more...`);
      if (!speakNonBlocking("Go on")) await speak("Go on");
      const more = await listenAndTranscribe(MAX_COMMAND_SECONDS, COMMAND_SILENCE);
      if (more && more.length >= 3) {
        const fullCommand = (classification.partial + ' ' + more).trim();
        console.log(`[Session] Full command: "${fullCommand}"`);
        lastExecutedCommand = fullCommand;
        await processCommandWithInterrupt(fullCommand);
      }
      return;

    case 'command':
    default: {
      // Confirmed command - use corrected text if LLM provided one
      const wake = checkWakeWord(text);
      let command = classification.corrected || (wake.detected ? (wake.command || text) : text);

      if (!command || command.length < 3) return;

      // If LLM corrected the command, log the correction
      if (classification.corrected && classification.corrected !== text) {
        console.log(`[Session] Corrected: "${text}" → "${classification.corrected}"`);
      }

      lastExecutedCommand = command;
      await processCommandWithInterrupt(command);
      return;
    }
  }
}

// ============================================================
// COMMAND EXECUTION WITH INTERRUPT SUPPORT
// ============================================================
async function processCommandWithInterrupt(command, forceChat = false) {
  isProcessing = true;
  touchSession();

  console.log(`[Command] "${command}" (forceChat: ${forceChat})`);
  const conversational = forceChat || isConversational(command);

  // === CONVERSATIONAL FAST-PATH ===
  // No "On it", no full agent loop. Direct Sonnet call for ~1s response.
  if (conversational) {
    console.log(`[Chat] Conversational: "${command}" - quick chat path`);
    writeStatus('processing', { lastCommand: command });
    emitOverlay({ type: 'command_start', command, conversational: true });

    try {
      const result = (activeAgent.llm === 'grok') ? await grokChatLocal(command) : await quickChatLocal(command);
      if (result.success && result.finalText) {
        const response = result.finalText.slice(0, 200);
        console.log(`[Chat] Response: "${response.slice(0, 100)}"`);

        // Track conversation state for follow-ups
        lastAgentResponse = response;
        lastAgentAskedQuestion = /\?\s*$/.test(response.trim());
        if (lastAgentAskedQuestion) {
          console.log('[Chat] Agent asked a question - will expect conversational reply');
        }

        // Emit 'speaking' when TTS starts (so overlay shows text in sync with audio)
        playCustomSound('done');
        writeStatus('done', { lastCommand: command, lastResult: response });
        emitOverlay({ type: 'speaking', text: response, conversational: true });
        await speak(response);
        emitOverlay({ type: 'done', success: true, conversational: true });
      }
    } catch (e) {
      console.error(`[Chat] Error: ${e.message}`);
      emitOverlay({ type: 'error', error: e.message });
    }

    isProcessing = false;
    touchSession();
    return;
  }

  // === ACTION COMMAND ===
  playCustomSound('processing');
  writeStatus('processing', { lastCommand: command });
  notify('Capy Voice', `Running: "${command}"`);
  emitOverlay({ type: 'command_start', command, conversational: false });

  if (!speakNonBlocking('On it')) {
    await speak('On it');
  }

  // Set up abort controller for this execution
  const abortCtrl = new AbortController();
  let executionDone = false;
  let executionResult = null;

  // Start execution in background
  const execPromise = executeCommand(command, abortCtrl.signal)
    .then(r => { executionDone = true; executionResult = { type: 'done', result: r }; })
    .catch(e => {
      executionDone = true;
      if (e.message === 'INTERRUPTED') executionResult = { type: 'interrupted' };
      else executionResult = { type: 'error', error: e };
    });

  // Brief pause for "On it" to finish playing
  await new Promise(r => setTimeout(r, 1500));

  // Listen loop while execution runs - check for interruption
  while (!executionDone) {
    // Record a short clip to check if user is speaking
    const interruptText = await listenAndTranscribe(5, INTERRUPT_SILENCE);

    if (executionDone) break; // Execution finished while transcribing

    if (interruptText && interruptText.length >= 3) {
      console.log(`[Interrupt] Heard during execution: "${interruptText}"`);
      touchSession();

      // === CLASSIFY THE INTERRUPT (prevents false activations mid-task) ===
      const classification = await classifyIntent(interruptText, true);

      // Conversation or noise → ignore silently, keep executing
      if (classification.intent === 'conversation' || classification.intent === 'noise') {
        console.log(`[Interrupt] Ignoring ${classification.intent}: "${interruptText.slice(0, 40)}"`);
        continue; // Keep executing, don't switch
      }

      // Cancel command
      if (classification.intent === 'cancel' || CANCEL_PATTERNS.test(interruptText)) {
        abortCtrl.abort();
        await execPromise;
        playCustomSound('done');
        await speak("Cancelled. What else?");
        isProcessing = false;
        touchSession();
        return;
      }

      // Dismiss command (end session)
      if (classification.intent === 'dismiss' || DISMISS_PATTERNS.test(interruptText)) {
        abortCtrl.abort();
        await execPromise;
        endSession();
        playCustomSound('done');
        await speak("Later!");
        isProcessing = false;
        writeStatus('listening');
        return;
      }

      // Incomplete → ignore, keep executing (user was talking to someone)
      if (classification.intent === 'incomplete') {
        console.log(`[Interrupt] Incomplete speech, ignoring: "${interruptText.slice(0, 40)}"`);
        continue;
      }

      // Confirmed command → abort current and switch
      abortCtrl.abort();
      await execPromise;

      const wake = checkWakeWord(interruptText);
      const newCmd = classification.corrected || (wake.detected ? (wake.command || interruptText) : interruptText);

      if (newCmd.length >= 3) {
        playCustomSound('activate');
        await speak("Switching");
        isProcessing = false;
        touchSession();
        lastExecutedCommand = newCmd;
        return processCommandWithInterrupt(newCmd);
      }

      // Too short to be a command, continue waiting
      continue;
    }
  }

  // === Execution completed normally ===
  await execPromise; // Ensure promise is settled

  if (executionResult.type === 'done') {
    const result = executionResult.result;
    if (result.success && result.finalText) {
      console.log(`[Done] ${result.finalText.slice(0, 100)}`);
      playCustomSound('done');
      writeStatus('done', { lastCommand: command, lastResult: result.finalText.slice(0, 200) });
      emitOverlay({ type: 'done', success: true, finalText: result.finalText.slice(0, 500) });
      await speak(result.finalText.slice(0, 200));
      notify('Capy Voice - Done', result.finalText.slice(0, 100));
    } else if (result.success) {
      console.log('[Done] Task completed');
      playCustomSound('done');
      writeStatus('done', { lastCommand: command });
      emitOverlay({ type: 'done', success: true, finalText: 'Done' });
      await speak('Done');
      notify('Capy Voice - Done', `Completed: "${command}"`);
    } else {
      console.log(`[Error] ${result.error || 'Task incomplete'}`);
      playCustomSound('error');
      writeStatus('error', { lastCommand: command, error: result.error || 'Task incomplete' });
      emitOverlay({ type: 'done', success: false, error: result.error || 'Task incomplete' });
      await speak(result.error ? `Problem: ${result.error.slice(0, 100)}` : 'Had trouble with that');
    }
  } else if (executionResult.type === 'error') {
    console.error(`[Error] ${executionResult.error.message}`);
    playCustomSound('error');
    writeStatus('error', { lastCommand: command, error: executionResult.error.message });
    await speak('Server error. Is capy bridge running?');
  }
  // type === 'interrupted' is handled above

  isProcessing = false;
  touchSession();

  // Stay in session - prompt for next command
  if (sessionActive && !isSessionExpired()) {
    console.log('[Session] Ready for next command...');
    writeStatus('session_active');
    emitOverlay({ type: 'idle' });
  }
}

// ============================================================
// SIGNAL HANDLING
// ============================================================
function cleanup() {
  writeStatus('offline');
  try { fs.unlinkSync(STATUS_FILE); } catch (e) {}
}

process.on('SIGINT', () => {
  console.log('\n[Capy Voice] Shutting down...');
  isRunning = false;
  cleanup();
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('\n[Capy Voice] Terminated');
  isRunning = false;
  cleanup();
  process.exit(0);
});

// ============================================================
// START
// ============================================================
setup();
mainLoop().catch(err => {
  console.error('[Capy Voice] Fatal:', err);
  cleanup();
  process.exit(1);
});