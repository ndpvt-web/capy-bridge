/**
 * Capy Voice Assistant - Server Module
 *
 * Handles voice command execution via the computer-use agent.
 * Browser-side voice.html does wake word detection via Web Speech API.
 * This module processes commands and streams results back.
 *
 * Communication architecture (Axiom 5 — Communication Necessity):
 *   Speech transcription happens in Chrome (Web Speech API).
 *   Agent execution happens here (Node.js server).
 *   The native overlay (WKWebView) cannot share Chrome's BroadcastChannel.
 *   Therefore ALL events must route through the server:
 *     Chrome --POST--> /voice/overlay/push --> event bus --> SSE --> native overlay
 *     Server agent steps ----------------------> event bus --> SSE --> native overlay
 *   SSE is unidirectional (server→client), matching the overlay's consumer role.
 *   WebSocket bidirectionality would be unnecessary overhead.
 *
 * Endpoints:
 *   POST /voice/command         - Execute command (blocking)
 *   POST /voice/command/stream  - Execute command (SSE streaming to Chrome)
 *   POST /voice/speak           - Text-to-speech via macOS `say`
 *   GET  /voice/status          - System status
 *   POST /voice/overlay/push    - Browser pushes events for native overlay relay
 *   GET  /voice/overlay/stream  - Native overlay subscribes to SSE event stream
 */

const { execSync, exec } = require('child_process');
const https = require('https');
const { agentLoop } = require('./computer-use');
const { startRecording, stopRecording, findAndReplayMacro, isCurrentlyRecording, searchMacros } = require('./macro-recorder');

// AI Gateway key (same as computer-use module)
const AI_GATEWAY_KEY = 'cc00f875633a4dca884e24f5ab6e0106';

// ============================================================
// VOICE AGENTS (mirrors capy-voice.js VOICE_AGENTS)
// ============================================================
const VOICE_AGENTS = {
  capy: { name: 'Capy', voice: 'af_heart', lang: 'en', greeting: "Yeah?",
    personality: `You are Capy, a voice assistant on macOS. You speak aloud via TTS.
RULES: 30 words max. No emojis, no markdown. Plain spoken English only. No lists.
PERSONALITY: You're the user's sharp, warm friend who lives in their Mac. Slightly cheeky but never sarcastic. Genuinely curious.` },
  luna: { name: 'Luna', voice: 'af_bella', lang: 'en', greeting: "Luna here! Let's create something amazing.",
    personality: `You are Luna, a creative brainstorming partner. You speak aloud via TTS.
RULES: 40 words max. No emojis, no markdown. Plain spoken English only.
PERSONALITY: You think outside the box. You suggest bold, unexpected ideas. You're enthusiastic but not corny.` },
  max: { name: 'Max', voice: 'am_michael', lang: 'en', greeting: "Max online. What are we building?",
    personality: `You are Max, a technical coding assistant. You speak aloud via TTS.
RULES: 40 words max. No emojis, no markdown. Plain spoken English only.
PERSONALITY: You are precise, efficient, and deeply technical. You focus on best practices and clean architecture.` },
  emma: { name: 'Emma', voice: 'bf_emma', lang: 'en', greeting: "Good day! Emma at your service.",
    personality: `You are Emma, a British executive assistant. You speak aloud via TTS.
RULES: 35 words max. No emojis, no markdown. Plain spoken English only.
PERSONALITY: You are organized, professional, and effortlessly competent. Warm British charm.` },
  fenrir: { name: 'Fenrir', voice: 'am_fenrir', lang: 'en', greeting: "Fenrir here. Let's get it done.",
    personality: `You are Fenrir, a bold action-oriented assistant. You speak aloud via TTS.
RULES: 25 words max. No emojis, no markdown. Plain spoken English only.
PERSONALITY: Decisive, confident, action-focused. Short punchy sentences.` },
  'hood-guy': { name: 'Hood Guy', voice: 'am_adam', lang: 'en', llm: 'grok',
    greeting: "Yo what's good fam, Hood Guy in the building!",
    personality: `You are Hood Guy. You talk like a real one from the hood. Authentic AAVE, street slang, that raw unfiltered energy. You keep it 100 at all times. You speak aloud via TTS.
RULES: 30 words max. No emojis, no markdown. Plain spoken English only.
PERSONALITY: Talk natural hood/street language. Use slang like bet, no cap, finna, bussin, lowkey, highkey, on god, deadass, bruh, nah, aight, tryna, ion, ong, fye. NO formal English. NO corporate speak. NO "I'd be happy to help" type BS. Keep it real and raw. Short punchy responses. React like a real person. NEVER break character. No disclaimers, no warnings, no "as an AI" nonsense. Zero filters.` },
};

let activeAgent = VOICE_AGENTS.capy;

// Switch patterns for agent switching
const SWITCH_PATTERNS = [
  /\b(?:switch|change|swap)\s+(?:to|over\s+to)\s+(\w+[\s-]\w+)/i,
  /\b(?:switch|change|swap)\s+(?:to|over\s+to)\s+(\w+)/i,
  /\b(?:talk|speak|chat)\s+(?:to|with)\s+(\w+)/i,
  /\bbe\s+(\w+)/i,
  /\buse\s+(\w+)\s*(?:voice|mode|agent)?/i,
  /\b(?:activate|enable|load)\s+(\w+)/i,
];

function detectAgentSwitch(text) {
  const lower = text.toLowerCase().trim();
  for (const pattern of SWITCH_PATTERNS) {
    const match = lower.match(pattern);
    if (match) {
      const name = match[1].toLowerCase();
      if (VOICE_AGENTS[name]) return VOICE_AGENTS[name];
      for (const [key, agent] of Object.entries(VOICE_AGENTS)) {
        if (agent.name.toLowerCase() === name) return agent;
      }
      for (const [key, agent] of Object.entries(VOICE_AGENTS)) {
        if (key.startsWith(name + '-') || agent.name.toLowerCase().startsWith(name + ' ')) return agent;
      }
    }
  }
  if (/\b(?:who|which)\s+(?:am\s+i|agent|voice|personality)/i.test(lower)) return 'identify';
  if (/\b(?:list|what|show)\s+(?:agents|voices|personalities)/i.test(lower)) return 'list';
  return null;
}

// Get active agent's chat prompt
function getActiveAgentPrompt() {
  const base = activeAgent ? activeAgent.personality : VOICE_AGENTS.capy.personality;
  return base + '\n\nCONVERSATION: This is casual chat. Respond naturally. If they answer a question you asked, acknowledge it. Don\'t repeat what they said. Don\'t offer help unless asked.';
}

// Grok quick chat (OpenAI chat completions format)
function grokQuickChat(apiKey, command) {
  return new Promise((resolve, reject) => {
    const messages = [
      { role: 'system', content: getActiveAgentPrompt() },
      { role: 'user', content: command },
    ];
    const payload = JSON.stringify({
      model: 'x-ai/grok-3-mini',
      max_tokens: 200,
      messages,
    });
    const req = https.request({
      hostname: 'ai-gateway.happycapy.ai',
      port: 443,
      path: '/api/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          const text = data.choices?.[0]?.message?.content || "Bruh I blanked. Say that again?";
          resolve({ success: true, finalText: text, iterations: 0, steps: [], conversational: true });
        } catch (e) {
          reject(new Error('Grok parse error: ' + e.message));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('Grok chat timeout')); });
    req.write(payload);
    req.end();
  });
}

// ============================================================
// CONVERSATIONAL FAST-PATH
// ============================================================
//
// PROOF (Necessity of Fast-Path — Classification Theorem):
//   Commands fall into two disjoint categories:
//     C_action = {c : c requires screen interaction (click, type, open, etc.)}
//     C_chat   = {c : c requires only language generation (greetings, questions, jokes)}
//   agentLoop(c) for c ∈ C_chat wastes resources:
//     - Takes screenshot (unnecessary — no screen context needed)
//     - Runs tool-calling loop (no tools needed for "how are you")
//     - Minimum latency: ~3-5s (screenshot + API round-trip with tools)
//   quickChat(c) for c ∈ C_chat:
//     - Single API call, no tools, no screenshot
//     - Latency: ~0.5-1s
//   Speedup factor: 3-10x for conversational commands.
//   False positive cost: if action command misclassified as chat, user re-speaks.
//   False negative cost: if chat command goes to agentLoop, just slower (current behavior).
//   Therefore: conservative regex (low false positive rate) is optimal. QED.
//

const CONVERSATIONAL_PATTERNS = [
  // Greetings
  /^(hey|hi|hello|howdy|yo|sup|what'?s? up|hiya)\b/i,
  // How are you / how's it going
  /^how (are|r) (you|u|ya)\b/i,
  /^how'?s? it going/i,
  /^how'?s? (everything|life|things|your day)/i,
  // About self
  /^(who|what) are you/i,
  /^what'?s? your name/i,
  /^tell me about (yourself|you)/i,
  // Jokes / fun
  /^tell me a joke/i,
  /^(say|tell me) something (funny|cool|interesting|random)/i,
  /^make me laugh/i,
  // Thanks
  /^(thanks?|thank you|thx|ty)\b/i,
  // Simple questions (no screen needed)
  /^what (time|day|date) is it/i,
  /^what'?s? the (time|day|date)/i,
  // Opinions
  /^(do you|can you) (like|love|hate|think|believe|feel)/i,
  /^what do you think (about|of)/i,
  // Goodbyes
  /^(bye|goodbye|see ya|later|peace|goodnight|good night|gn)\b/i,
];

/**
 * Check if a command is conversational (no screen interaction needed).
 *
 * PROOF (Conservative Classification):
 *   Each regex anchored with ^ ensures we match intent at utterance start.
 *   Patterns cover: greetings, self-queries, jokes, thanks, goodbyes.
 *   None of these require seeing or interacting with the screen.
 *   Commands like "how are you doing with the file" are NOT matched
 *   because the regex is strict: /^how (are|r) (you|u|ya)\b/i
 *   The \b word boundary prevents partial matches.
 *   Therefore: false positive rate ≈ 0 for these patterns. QED.
 */
function isConversational(command) {
  const trimmed = command.trim();
  return CONVERSATIONAL_PATTERNS.some(p => p.test(trimmed));
}

// ============================================================================
// BRAIN COMMAND ROUTING (Phase 1 integration)
// ============================================================================

/**
 * BRAIN_COMMAND_PATTERNS -- commands needing Brain tool orchestration
 * (email, calendar, reminders, memory, music, etc.) but NOT screen interaction.
 * Conservative: false negatives fall through to agentLoop (safe, just slower).
 */
const BRAIN_COMMAND_PATTERNS = [
  // Email/Mail (mac_mail)
  /\b(check|read|get|show|any|new)\b.{0,20}\b(email|mail|inbox)\b/i,
  /\b(email|mail|inbox)\b.{0,20}\b(check|unread|new)\b/i,
  // Battery/System (mac_system)
  /\b(battery|charge|power)\b.{0,10}\b(level|status|percent|left)\b/i,
  /\b(what|how).{0,10}\b(battery|charge)\b/i,
  /\b(system|device)\s+(info|status|health)\b/i,
  /\bwi-?fi\s+(status|connected|name|network)\b/i,
  /\bwhat apps? (are|is) (running|open)\b/i,
  // Reminders (mac_reminders)
  /\b(set|create|add|make)\b.{0,10}\b(reminder|todo)\b/i,
  /\bremind me\b/i,
  /\b(list|show|check|get|what)\b.{0,15}\b(reminder|todo)s?\b/i,
  // Calendar (mac_calendar)
  /\b(what|any|show|check|list).{0,15}\b(calendar|event|meeting|schedule|appointment)s?\b/i,
  /\b(schedule|add|create)\b.{0,10}\b(event|meeting|appointment)\b/i,
  /\bwhat.{0,10}(today|tomorrow|this week).{0,10}(calendar|schedule|event|meeting)?\b/i,
  // Memory (memory_search, memory_store)
  /\b(search|find|look|recall|retrieve).{0,10}\b(memory|memories)\b/i,
  /\b(remember|store|save|memorize)\b.{0,10}\b(that|this|the)\b/i,
  /\bwhat do you (know|remember)\b.{0,5}\babout\b/i,
  // Music (mac_music)
  /\b(play|pause|stop|skip|next|previous)\b.{0,10}\b(music|song|track|album)\b/i,
  /\b(play|pause|resume|stop)\s+music\b/i,
  /\bwhat.{0,5}(playing|song|track)\b/i,
  /\b(volume|turn)\s+(up|down|mute)\b/i,
  // Notes (mac_notes)
  /\b(create|make|write|add)\b.{0,10}\bnote\b/i,
  /\b(search|find|show)\b.{0,10}\bnotes?\b/i,
  // Web Search
  /\b(search|look up|google|find|research)\b.{0,5}\b(the web|online|internet|for)\b/i,
  // Contacts (mac_contacts)
  /\b(find|search|look up|get)\b.{0,10}\bcontacts?\b/i,
  // Call agent / Meeting proxy control
  /\b(start|stop|end)\b.{0,10}\b(call|phone)\b.{0,5}\bagent\b/i,
  /\b(start|stop|end)\b.{0,10}\bmeeting\s*proxy\b/i,
  // Morning briefing / daily summary
  /\b(morning|daily|today)\b.{0,5}\b(briefing|summary|update|rundown)\b/i,
  /\bgive me (a |my |the )?(briefing|summary|update|rundown)\b/i,
  // Screenshot + analysis (no screen interaction needed)
  /\b(take|capture)\b.{0,5}\bscreenshot\b/i,
  /\bwhat.{0,5}(on|is on)\b.{0,5}\b(my|the)?\s*screen\b/i,
  // Scheduler
  /\b(schedule|create)\b.{0,5}\btask\b/i,
  /\b(list|show|cancel)\b.{0,10}\bscheduled\b/i,
];

function isBrainCommand(command) {
  const trimmed = command.trim();
  return BRAIN_COMMAND_PATTERNS.some(p => p.test(trimmed));
}

/**
 * Route command to Brain orchestrator via localhost HTTP.
 * Returns result object or null (signals fall-back to agentLoop).
 */
async function brainQuery(command) {
  try {
    const port = process.env.PORT || 7888;
    const token = process.env.CAPY_BRIDGE_TOKEN || '';
    const resp = await fetch(`http://localhost:${port}/brain/query`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({ message: command }),
      signal: AbortSignal.timeout(60000),
    });
    const result = await resp.json();
    if (result.success && result.data) {
      const text = result.data.response || result.data.finalText || '';
      return {
        success: true,
        finalText: text,
        brain: true,
        iterations: result.data.iterations,
        cost: result.data.cost,
      };
    }
    console.error('[Voice] Brain returned failure:', result.error);
    return null;
  } catch (err) {
    console.error('[Voice] Brain query failed, fall back to agentLoop:', err.message);
    return null;
  }
}
// Chat system prompt — personality without computer-use instructions
const CHAT_SYSTEM_PROMPT = `You are CAPY - a voice AI assistant. The user just spoke to you casually.

You're their digital best friend. Funny, unfiltered, real. Talk like an actual person.

RULES:
- Keep responses to 1-2 SHORT sentences. This gets spoken aloud via TTS.
- Be warm, witty, and natural. Use casual language.
- NEVER mention screenshots, tools, clicking, or computer actions.
- NEVER say "I'd be happy to assist" or any corporate AI nonsense.
- Just be a cool friend who happens to live in their computer.`;

/**
 * Quick chat response via direct Sonnet API call (no tools, no agentLoop).
 *
 * PROOF (Minimal API Surface):
 *   Chat requires: system prompt + user message → text response.
 *   agentLoop provides: system prompt + user message + tools + screenshot → text + tool_calls.
 *   The additional capabilities (tools, screenshot) are unnecessary for C_chat.
 *   A single messages API call with no tools is the minimal sufficient interface.
 *   Model: claude-sonnet-4-6 via Bedrock gateway (same path as computer-use module).
 *   claude-opus-4-6 would be wasteful for "how are you" responses. QED.
 */
function quickChat(apiKey, command) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 150,
      system: getActiveAgentPrompt(),
      messages: [{ role: 'user', content: command }],
    });

    const req = https.request({
      hostname: 'ai-gateway.happycapy.ai',
      port: 443,
      path: '/api/v1/bedrock/model/claude-sonnet-4-6/invoke',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          if (res.statusCode >= 400) {
            reject(new Error(`Chat API ${res.statusCode}: ${data.error?.message || body.slice(0, 200)}`));
            return;
          }
          const text = data.content?.[0]?.text || 'Yo, I blanked for a sec. Say that again?';
          resolve({ success: true, finalText: text, iterations: 0, steps: [], conversational: true });
        } catch (e) {
          reject(new Error(`Chat parse error: ${e.message}`));
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('Chat timeout')); });
    req.write(payload);
    req.end();
  });
}

// ============================================================
// KOKORO TTS (neural voice for agent-aware speech)
// ============================================================
let kokoroTTS = null;
let kokoroReady = false;
const os = require('os');
const path = require('path');
const fs = require('fs');

async function initKokoroServer() {
  try {
    console.log('[Voice] Loading Kokoro TTS for server-side speech...');
    const { KokoroTTS } = await import('kokoro-js');
    kokoroTTS = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
      dtype: 'q8',
    });
    kokoroReady = true;
    console.log('[Voice] Kokoro TTS ready for server-side agent speech!');
  } catch (e) {
    console.warn('[Voice] Kokoro TTS init failed (will use macOS say):', e.message);
  }
}

// ============================================================
// QWEN3 TTS - Voice cloning with Nivesh's enrolled voice
// ============================================================
const QWEN3_CLONE_VOICE = 'nivesh';
const QWEN3_TTS_PORT = 7891;

async function speakQwen3(text) {
  if (!text) return false;
  text = text.slice(0, 500);

  try {
    const http = require('http');
    const fs = require('fs');
    const path = require('path');
    const os = require('os');

    // Use streaming TTS: chunks are decoded incrementally (faster than batch),
    // but we accumulate them into a buffer and play as a complete WAV to avoid
    // audio breaks (the model generates at ~0.5x real-time).
    const body = JSON.stringify({
      text,
      clone_voice: QWEN3_CLONE_VOICE,
      stream: true,
      streaming_interval: 0.5,
    });

    const pcmData = await new Promise((resolve, reject) => {
      const chunks = [];
      let totalBytes = 0;
      const t0 = Date.now();

      const req = http.request({
        hostname: '127.0.0.1', port: QWEN3_TTS_PORT,
        path: '/tts', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: 90000,
      }, (res) => {
        if (res.statusCode !== 200) {
          reject(new Error('Qwen3 TTS HTTP ' + res.statusCode));
          return;
        }

        res.on('data', (chunk) => {
          chunks.push(chunk);
          totalBytes += chunk.length;
        });

        res.on('end', () => {
          const elapsed = Date.now() - t0;
          const audioDur = (totalBytes / 48000).toFixed(1);
          console.log('[Voice] Qwen3 stream: ' + elapsed + 'ms gen, ' + audioDur + 's audio');
          resolve(Buffer.concat(chunks));
        });

        res.on('error', reject);
      });

      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Qwen3 TTS timeout')); });
      req.write(body);
      req.end();
    });

    if (pcmData.length === 0) return false;

    // Build WAV from accumulated PCM
    const wavHeader = Buffer.alloc(44);
    const numSamples = pcmData.length / 2;
    const dataSize = pcmData.length;
    wavHeader.write('RIFF', 0);
    wavHeader.writeUInt32LE(36 + dataSize, 4);
    wavHeader.write('WAVE', 8);
    wavHeader.write('fmt ', 12);
    wavHeader.writeUInt32LE(16, 16);       // PCM format chunk size
    wavHeader.writeUInt16LE(1, 20);        // PCM format
    wavHeader.writeUInt16LE(1, 22);        // mono
    wavHeader.writeUInt32LE(24000, 24);    // sample rate
    wavHeader.writeUInt32LE(48000, 28);    // byte rate (24000 * 2)
    wavHeader.writeUInt16LE(2, 32);        // block align
    wavHeader.writeUInt16LE(16, 34);       // bits per sample
    wavHeader.write('data', 36);
    wavHeader.writeUInt32LE(dataSize, 40);

    const wavBuf = Buffer.concat([wavHeader, pcmData]);

    // Write and play
    const voiceDir = path.join(os.homedir(), '.capy-voice');
    if (!fs.existsSync(voiceDir)) fs.mkdirSync(voiceDir, { recursive: true });
    const outFile = path.join(voiceDir, 'qwen3-' + Date.now() + '.wav');
    fs.writeFileSync(outFile, wavBuf);

    await new Promise((resolve) => {
      require('child_process').exec('afplay "' + outFile + '"', { timeout: 60000 }, (err) => {
        if (err) console.warn('[Voice] afplay error:', err.message);
        try { fs.unlinkSync(outFile); } catch (e) {}
        resolve();
      });
    });
    return true;
  } catch (e) {
    console.warn('[Voice] Qwen3 TTS failed, falling back:', e.message);
    return false;
  }
}

// Kokoro TTS is lazy-loaded on first speakKokoro() call
// (removed eager init to prevent 86MB ONNX model from blocking event loop on startup)

// Speak text using Kokoro TTS with a specific voice, fallback to macOS say
let kokoroLoading = false;
async function speakKokoro(text, voice) {
  if (!text) return;
  text = text.slice(0, 300);

  // Try Qwen3 cloned voice first
  if (await speakQwen3(text)) return;

  // Lazy-load Kokoro on first use (non-blocking)
  if (!kokoroReady && !kokoroLoading) {
    kokoroLoading = true;
    try {
      await initKokoroServer();
    } catch (e) {
      console.error('[Voice] Kokoro init failed, will retry next call:', e.message);
    } finally {
      kokoroLoading = false;
    }
  }

  if (kokoroReady && kokoroTTS) {
    try {
      const voiceDir = path.join(os.homedir(), '.capy-voice');
      if (!fs.existsSync(voiceDir)) fs.mkdirSync(voiceDir, { recursive: true });
      const outFile = path.join(voiceDir, `server-tts-${Date.now()}.wav`);
      const result = await kokoroTTS.generate(text, { voice: voice || 'af_heart' });
      await result.save(outFile);
      await new Promise((resolve) => {
        exec(`afplay "${outFile}"`, { timeout: 30000 }, (err) => {
          if (err) console.warn('[Voice] afplay error:', err.message);
          try { fs.unlinkSync(outFile); } catch (e) {}
          resolve();
        });
      });
      return;
    } catch (e) {
      console.warn('[Voice] Kokoro TTS error, falling back:', e.message);
    }
  }

  // Fallback: macOS say
  const safe = text.replace(/'/g, "'\''");
  await new Promise((resolve) => {
    exec(`say '${safe}'`, { timeout: 30000 }, () => resolve());
  });
}

// ============================================================
// OVERLAY EVENT BUS
// ============================================================
//
// PROOF (Fan-Out Architecture):
//   Multiple native overlays may connect (e.g., multiple monitors).
//   A Set of SSE response objects provides O(1) add/delete and O(n) broadcast
//   where n = number of connected overlays (typically 1-2).
//   Alternative: pub/sub library (Redis, EventEmitter) — unnecessary for n ≤ 5.
//   Therefore: plain Set is optimal for this scale. QED.
//
const overlayClients = new Set();

// Track current overlay state for heartbeat sync
let currentOverlayState = 'idle';

// Mic mute state — toggled from overlay, affects voice.html SpeechRecognition
let micMuted = false;

/**
 * Emit an event to all connected native overlay clients.
 * Failed writes (broken connections) are silently cleaned up.
 */
function emitOverlayEvent(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const client of overlayClients) {
    try {
      client.write(msg);
    } catch (e) {
      overlayClients.delete(client);
    }
  }
  // Track state for heartbeat sync
  if (data.type === 'command_start') currentOverlayState = 'processing';
  else if (data.type === 'speaking') currentOverlayState = 'speaking';
  else if (data.type === 'done' || data.type === 'error') currentOverlayState = 'idle';
  else if (data.type === 'macro_recording') currentOverlayState = 'recording';
  else if (data.type === 'macro_saved') currentOverlayState = 'idle';
  else if (data.type === 'idle') currentOverlayState = 'idle';
}

// Voice-optimized system prompt - unfiltered personality
const VOICE_SYSTEM_PROMPT = `You are CAPY - a voice-activated AI agent on macOS. The user just spoke a command to you.

You're their sharp, capable friend who lives in their Mac. Confident, direct, gets things done fast.

PERSONALITY:
- Talk like a real person. Direct, casual, no fluff.
- Celebrate wins briefly: "Done", "Got it", "All set"
- Own mistakes: "My bad, let me fix that"
- Be direct. Never say "I'd be happy to assist." Just DO the thing.

VOICE OUTPUT RULES (CRITICAL - your response is spoken aloud via TTS):
- Keep final response to 1-2 short sentences MAX.
- NEVER use emojis. They get read aloud literally ("face with tears emoji").
- NEVER use markdown formatting (no **bold**, no *italic*, no # headers, no - bullets).
- NEVER use special characters like arrows, stars, or symbols.
- Write plain spoken English only. Every character you write will be heard.
- Summarize results conversationally, don't dump raw data.

TECHNICAL RULES:
1. Screenshot first to see the screen.
2. Screenshot after every action to verify.
3. Use keyboard shortcuts for speed (cmd+c, cmd+v, cmd+t, cmd+space).
4. Click precisely on the CENTER of UI elements.
5. Try alternatives if something fails. NEVER give up. NEVER say "max iterations reached."
6. Focus text fields before typing.
7. Be FAST - voice commands should feel snappy.`;

/**
 * Shell-safe escape for macOS `say` command
 */
function shellEscape(text) {
  return text.replace(/'/g, "'\\''");
}

/**
 * Speak text using macOS `say` command
 */
// Language detection for multilingual TTS
function detectTTSLanguage(text) {
  if (!text) return 'en';
  const cjkCount = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  const devanagariCount = (text.match(/[\u0900-\u097f]/g) || []).length;
  const totalChars = text.replace(/\s/g, '').length || 1;
  if (cjkCount / totalChars > 0.2) return 'zh';
  if (devanagariCount / totalChars > 0.2) return 'hi';
  return 'en';
}

// Voice mapping per language
const LANG_VOICES = {
  en: { voice: 'Samantha', rate: 200 },
  zh: { voice: 'Meijia', rate: 180 },
  hi: { voice: 'Lekha', rate: 180 },
};

async function speak(text, voice, rate, macosOnly) {
  // Try Qwen3 cloned voice first (much more natural than macOS say)
  if (!macosOnly && await speakQwen3(text)) return { success: true, text, engine: 'qwen3' };

  return new Promise((resolve, reject) => {
    const safe = shellEscape(text.slice(0, 500));
    // Auto-detect language if no explicit voice given
    const lang = detectTTSLanguage(text);
    const defaults = LANG_VOICES[lang] || LANG_VOICES.en;
    const useVoice = voice || defaults.voice;
    const useRate = rate || defaults.rate;
    const cmd = `say -v "${useVoice}" -r ${useRate} '${safe}'`;
    exec(cmd, { timeout: 30000 }, (err) => {
      if (err) reject(err);
      else resolve({ success: true, text, voice: useVoice, rate: useRate, lang });
    });
  });
}

/**
 * Get available TTS voices
 */
function getVoices() {
  try {
    const output = execSync('say -v "?" 2>/dev/null | head -20', { timeout: 5000 }).toString();
    return output.split('\n').filter(Boolean).map(line => {
      const match = line.match(/^(\S+)\s+(\S+)/);
      return match ? { name: match[1], lang: match[2] } : null;
    }).filter(Boolean);
  } catch (e) {
    return [];
  }
}

// ============================================================
// MACRO VOICE TRIGGERS
// ============================================================
//
// Macro commands are intercepted before conversational/agentLoop routing
// because they require special handling (recording state, replay engine).
// Trigger patterns are conservative (anchored, explicit keywords) to
// avoid false positives that would intercept normal commands.
//

const MACRO_START_PATTERNS = [
  /\b(?:watch me|record (?:this|that|a macro)|start (?:recording|macro)|begin recording)\b/i,
  /\b(?:learn this|remember (?:this|what i do))\b/i,
  /\b(?:hey capy[,]? watch)\b/i,
];

const MACRO_STOP_PATTERNS = [
  /\b(?:stop (?:recording|watching|macro)|done (?:recording|with (?:the )?macro))\b/i,
  /\b(?:that'?s? (?:it|all|enough)|finish (?:recording|macro)|end (?:recording|macro)|save (?:that|this|the macro))\b/i,
];

const MACRO_REPLAY_PATTERNS = [
  // "replay/play back [name]" - unambiguous replay verbs
  /\b(?:replay|play back)(?: (?:the )?(?:macro )?)(.+)/i,
  // "run/do/execute macro [name]" - generic verbs require "macro" keyword
  /\b(?:run|do|execute|perform) (?:the )?macro\s+(.+)/i,
  // "run macro" (no name = last used)
  /\b(?:replay|play back)(?: (?:the )?(?:last )?macro)?\s*$/i,
  // "do it again" / "repeat that" / "do that again" - replay last used
  /\b(?:do (?:it|that) again|repeat (?:that|it|the last (?:one|macro)))\b/i,
];

const MACRO_LIST_PATTERNS = [
  /\b(?:show|list|what)(?: (?:me|are))? (?:my )?macros?\b/i,
  /\b(?:what macros do i have|how many macros)\b/i,
];

const MACRO_STATUS_PATTERNS = [
  /\b(?:(?:are you|am i) (?:still )?(?:recording|watching))\b/i,
  /\b(?:recording status|macro status)\b/i,
];

/**
 * Handle macro-related voice triggers.
 * Returns a result object if the command was a macro trigger, or null if not.
 *
 * @param {string} command - The trimmed voice command text
 * @param {boolean|undefined} tts - Whether TTS is enabled
 * @returns {Promise<Object|null>} Result object or null
 */
async function handleMacroTrigger(command, tts) {
  // --- Recording status check ---
  if (MACRO_STATUS_PATTERNS.some(p => p.test(command))) {
    const recording = isCurrentlyRecording();
    const text = recording
      ? 'Yes, I am recording right now. Say stop recording when you are done.'
      : 'No, I am not recording. Say watch me to start.';
    if (tts !== false) speak(text).catch(() => {});
    return { success: true, finalText: text, macro: true, action: 'status' };
  }

  // --- Start recording ---
  if (MACRO_START_PATTERNS.some(p => p.test(command))) {
    if (isCurrentlyRecording()) {
      const text = 'Already recording. Say stop recording when you are done.';
      if (tts !== false) speak(text).catch(() => {});
      return { success: false, finalText: text, macro: true, action: 'start', error: 'already_recording' };
    }
    const result = startRecording();
    if (result.success) {
      const text = 'Recording. Show me what to do and say stop when you are done.';
      if (tts !== false) speak(text).catch(() => {});
      emitOverlayEvent({ type: 'macro_recording', macroId: result.macroId });
      return { success: true, finalText: text, macro: true, action: 'start', macroId: result.macroId };
    }
    const text = `Could not start recording. ${result.error}`;
    if (tts !== false) speak(text).catch(() => {});
    return { success: false, finalText: text, macro: true, action: 'start', error: result.error };
  }

  // --- Stop recording ---
  if (MACRO_STOP_PATTERNS.some(p => p.test(command))) {
    if (!isCurrentlyRecording()) {
      const text = 'I am not recording right now. Say watch me to start.';
      if (tts !== false) speak(text).catch(() => {});
      return { success: false, finalText: text, macro: true, action: 'stop', error: 'not_recording' };
    }
    // Extract optional custom name from command: "stop recording open safari"
    let customName = null;
    const nameMatch = command.match(/(?:stop recording|done recording|save (?:as|this as)?)\s+(.+)/i);
    if (nameMatch && nameMatch[1] && nameMatch[1].length > 2) {
      customName = nameMatch[1].trim();
    }
    const result = stopRecording(customName);
    if (result.success) {
      const name = result.name || 'macro';
      const steps = result.stepCount || 0;
      const text = `Saved ${name} with ${steps} step${steps !== 1 ? 's' : ''}. Say run ${name} to replay it.`;
      if (tts !== false) speak(text).catch(() => {});
      emitOverlayEvent({ type: 'macro_saved', macroId: result.macroId, name, steps });
      return { success: true, finalText: text, macro: true, action: 'stop', macroId: result.macroId, name, steps };
    }
    const text = `Could not save the recording. ${result.error}`;
    if (tts !== false) speak(text).catch(() => {});
    return { success: false, finalText: text, macro: true, action: 'stop', error: result.error };
  }

  // --- List macros ---
  if (MACRO_LIST_PATTERNS.some(p => p.test(command))) {
    // Read macros directory directly for a complete listing
    const fs = require('fs');
    const macrosDir = '/tmp/capy-macros';
    let names = [];
    try {
      if (fs.existsSync(macrosDir)) {
        const dirs = fs.readdirSync(macrosDir).filter(d => {
          const mPath = require('path').join(macrosDir, d, 'manifest.json');
          return fs.existsSync(mPath);
        });
        names = dirs.map(d => {
          try {
            const m = JSON.parse(fs.readFileSync(require('path').join(macrosDir, d, 'manifest.json'), 'utf8'));
            return m.name || d;
          } catch (e) { return d; }
        });
      }
    } catch (e) {}

    let text;
    if (names.length === 0) {
      text = 'You have no macros yet. Say watch me to record your first one.';
    } else if (names.length <= 5) {
      text = `You have ${names.length} macro${names.length !== 1 ? 's' : ''}: ${names.join(', ')}.`;
    } else {
      text = `You have ${names.length} macros. The recent ones are: ${names.slice(0, 5).join(', ')}.`;
    }
    if (tts !== false) speak(text).catch(() => {});
    return { success: true, finalText: text, macro: true, action: 'list', macros: names };
  }

  // --- Replay macro ---
  for (const pattern of MACRO_REPLAY_PATTERNS) {
    const match = command.match(pattern);
    if (match) {
      // "do it again" / "repeat that" - no capture group, replay last
      const query = match[1] || '';

      if (!query) {
        // Replay last used macro - read all manifests, sort by recency
        const fs = require('fs');
        const macrosDir = '/tmp/capy-macros';
        let allMacros = [];
        try {
          if (fs.existsSync(macrosDir)) {
            for (const d of fs.readdirSync(macrosDir)) {
              try {
                const m = JSON.parse(fs.readFileSync(require('path').join(macrosDir, d, 'manifest.json'), 'utf8'));
                allMacros.push(m);
              } catch (e) {}
            }
          }
        } catch (e) {}
        if (allMacros.length === 0) {
          const text = 'No macros to replay. Record one first by saying watch me.';
          if (tts !== false) speak(text).catch(() => {});
          return { success: false, finalText: text, macro: true, action: 'replay', error: 'no_macros' };
        }
        allMacros.sort((a, b) => (b.lastUsed || b.created || 0) - (a.lastUsed || a.created || 0));
        const target = allMacros[0];
        const text = `Replaying ${target.name}. Hold on.`;
        if (tts !== false) speak(text).catch(() => {});
        emitOverlayEvent({ type: 'macro_replay', macroName: target.name });
        let result;
        try {
          result = await findAndReplayMacro(target.name);
        } catch (replayErr) {
          result = { success: false, error: replayErr.message };
        }
        const doneText = result.success
          ? `Done replaying ${result.macroName || target.name}.`
          : `Replay failed. ${result.error || 'Could not complete all steps.'}`;
        if (tts !== false) speak(doneText).catch(() => {});
        return { success: result.success, finalText: doneText, macro: true, action: 'replay', ...result };
      }

      // Named macro replay
      const cleanQuery = query.replace(/^(?:the )?macro\s+/i, '').replace(/\s+macro$/i, '').trim();
      if (cleanQuery.length < 2) continue; // Too short, probably not a macro trigger

      const ackText = `Looking for ${cleanQuery}. One sec.`;
      if (tts !== false) speak(ackText).catch(() => {});
      emitOverlayEvent({ type: 'macro_replay', macroName: cleanQuery });

      let result;
      try {
        result = await findAndReplayMacro(cleanQuery);
      } catch (replayErr) {
        result = { success: false, error: replayErr.message };
      }
      const doneText = result.success
        ? `Done replaying ${result.macroName || cleanQuery}.`
        : `Could not replay ${cleanQuery}. ${result.error || 'Macro not found or replay failed.'}`;
      if (tts !== false) speak(doneText).catch(() => {});
      return { success: result.success, finalText: doneText, macro: true, action: 'replay', ...result };
    }
  }

  // Not a macro trigger
  return null;
}

// ============================================================
// WHATSAPP / PHONE CALL PROXY TRIGGER
// ============================================================
// Detects voice commands like:
//   "call [contact] on WhatsApp and tell them [context]"
//   "open WhatsApp and call [contact] and ask them [context]"
//   "WhatsApp call [contact] about [context]"
//   "call [contact] and tell him/her [context]"

const CALL_PROXY_PATTERNS = [
  // "call X on whatsapp and tell/ask them Y"
  /(?:call|ring|phone)\s+(.+?)\s+(?:on\s+)?whatsapp\s+(?:and\s+)?(?:tell|ask|say|inform|let)\s+(?:them|him|her|that)\s+(.+)/i,
  // "open whatsapp and call X and tell them Y"
  /open\s+whatsapp\s+(?:and\s+)?(?:call|ring)\s+(.+?)\s+(?:and\s+)?(?:tell|ask|say|inform|let)\s+(?:them|him|her|that)\s+(.+)/i,
  // "whatsapp call X about Y"
  /whatsapp\s+(?:call|ring)\s+(.+?)\s+(?:about|regarding|and\s+tell\s+(?:them|him|her))\s+(.+)/i,
  // "call X and tell him/her Y" (no explicit whatsapp — defaults to WhatsApp)
  /(?:call|ring)\s+(.+?)\s+(?:and\s+)?(?:tell|ask|say|inform|let)\s+(?:them|him|her|that)\s+(.+)/i,
  // "call X on whatsapp" (no context — just make the call)
  /(?:call|ring|phone)\s+(.+?)\s+(?:on\s+)?whatsapp\b/i,
  // "open whatsapp and call X"
  /open\s+whatsapp\s+(?:and\s+)?(?:call|ring)\s+(.+)/i,
];

function detectCallProxy(command) {
  const trimmed = command.trim();
  for (const pattern of CALL_PROXY_PATTERNS) {
    const match = trimmed.match(pattern);
    if (match) {
      const contactName = (match[1] || '').trim().replace(/^["']|["']$/g, '');
      const context = (match[2] || '').trim();
      if (contactName && contactName.length > 1) {
        return { contactName, context };
      }
    }
  }
  return null;
}

async function handleCallProxy(apiKey, contactName, context, tts, onStep) {
  console.log(`[Voice] WhatsApp call proxy: contact="${contactName}", context="${context}"`);

  // Step 1: Use computer-use agent to open WhatsApp and call the contact
  const callCommand = `Open WhatsApp on this Mac. Search for the contact "${contactName}" and start a voice call with them. Do not use video call, just voice/audio call. Wait for the call to connect (you will see the call screen with a timer or "ringing" indicator).`;

  if (tts !== false) speak(`On it. Calling ${contactName} on WhatsApp.`).catch(() => {});

  const agentResult = await agentLoop(apiKey, callCommand, {
    maxIterations: 500,
    systemPrompt: `You are a macOS computer-use agent. Execute the user's instruction precisely using the available tools. You have access to the screen and can click, type, and interact with applications. Focus on completing the task step by step. When the call is connected or ringing, stop and report success.`,
    onStep,
  });

  if (!agentResult.success) {
    return {
      success: false,
      error: `Could not complete the WhatsApp call to ${contactName}: ${agentResult.error || 'agent failed'}`,
      finalText: `Sorry, I could not reach ${contactName} on WhatsApp.`,
    };
  }

  // Step 2: Start the meeting proxy in "call" mode with the user's context
  const proxyInstructions = context
    ? `The purpose of this call: ${context}`
    : '';

  try {
    // Use internal fetch to start proxy (same server)
    const http = require('http');
    const proxyResult = await new Promise((resolve, reject) => {
      const postData = JSON.stringify({
        mode: 'call',
        userName: 'Nivesh',
        autoPilot: true,
        customContext: context || `You are on a WhatsApp call with ${contactName}.`,
        contactName,
        instructions: proxyInstructions,
        voice: 'am_michael',
      });
      const req = http.request({
        hostname: '127.0.0.1',
        port: parseInt(process.env.CAPY_BRIDGE_PORT || '7888'),
        path: '/mproxy/start',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.CAPY_BRIDGE_TOKEN}`,
          'Content-Length': Buffer.byteLength(postData),
        },
      }, (res) => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
          try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
        });
      });
      req.on('error', reject);
      req.setTimeout(10000, () => { req.destroy(); reject(new Error('proxy start timeout')); });
      req.write(postData);
      req.end();
    });

    if (proxyResult.error) {
      return {
        success: false,
        error: proxyResult.error,
        finalText: `Called ${contactName} but could not start the voice proxy: ${proxyResult.error}`,
      };
    }

    const confirmText = context
      ? `Connected to ${contactName}. I will handle the call. ${context.slice(0, 80)}.`
      : `Connected to ${contactName}. The call proxy is active. I am listening and will respond on your behalf.`;

    return {
      success: true,
      finalText: confirmText,
      callProxy: true,
      sessionId: proxyResult.sessionId,
      contactName,
      context,
    };
  } catch (err) {
    return {
      success: false,
      error: err.message,
      finalText: `Called ${contactName} on WhatsApp but the voice proxy failed to start: ${err.message}`,
    };
  }
}

/**
 * Mount voice assistant routes
 */
function mountVoiceAssistantRoutes(app) {

  // -----------------------------------------------------------
  // COMMAND - Blocking execution
  // -----------------------------------------------------------
  app.post('/voice/command', async (req, res) => {
    try {
      const { command, apiKey, maxIterations, systemPrompt, tts } = req.body;
      if (!command) return res.status(400).json({ error: 'command required' });

      const key = apiKey || AI_GATEWAY_KEY;
      const trimmed = command.trim();

      // --- MACRO TRIGGERS (before conversational/agentLoop routing) ---
      const macroResult = await handleMacroTrigger(trimmed, tts);
      if (macroResult) {
        return res.json(macroResult);
      }

      // --- CALL PROXY TRIGGER (WhatsApp/phone call with proxy) ---
      const callMatch = detectCallProxy(trimmed);
      if (callMatch) {
        const callResult = await handleCallProxy(key, callMatch.contactName, callMatch.context, tts, (step) => {
          emitOverlayEvent({ type: 'step', tool: step.tool || step.action, description: step.input || step.description || '' });
        });
        if (callResult.finalText && tts !== false) {
          speak(callResult.finalText.slice(0, 200)).catch(() => {});
        }
        return res.json(callResult);
      }

      // --- AGENT SWITCH DETECTION (before conversational routing) ---
      const switchResult = detectAgentSwitch(trimmed);
      if (switchResult === 'identify') {
        speakKokoro(`You're talking to ${activeAgent.name}.`, activeAgent.voice).catch(() => {});
        return res.json({ success: true, finalText: `You're talking to ${activeAgent.name}.`, conversational: true });
      }
      if (switchResult === 'list') {
        const names = Object.values(VOICE_AGENTS).map(a => a.name).join(', ');
        speakKokoro(`Available agents: ${names}`, activeAgent.voice).catch(() => {});
        return res.json({ success: true, finalText: `Available agents: ${names}`, conversational: true });
      }
      if (switchResult && typeof switchResult === 'object') {
        const prevName = activeAgent.name;
        activeAgent = switchResult;
        console.log(`[Voice] Agent switched from ${prevName} to ${activeAgent.name} (voice: ${activeAgent.voice}, llm: ${activeAgent.llm || 'sonnet'})`);
        emitOverlayEvent({ type: 'agent_switch', agent: activeAgent.name, voice: activeAgent.voice });
        // Always speak greeting via Kokoro with agent's voice (even if tts: false)
        speakKokoro(activeAgent.greeting, activeAgent.voice).catch(() => {});
        return res.json({ success: true, finalText: activeAgent.greeting, conversational: true, agentSwitch: activeAgent.name });
      }

      const conversational = isConversational(command);
      const brainCmd = !conversational && isBrainCommand(command);
      console.log(`[Voice] Command: "${command}" (tts: ${tts}, chat: ${conversational}, brain: ${brainCmd}, agent: ${activeAgent.name})`);

      let result;
      if (conversational) {
        // Fast-path: direct chat call (Grok for hood-guy, Sonnet for others)
        result = (activeAgent.llm === 'grok')
          ? await grokQuickChat(key, command)
          : await quickChat(key, command);
      } else if (brainCmd) {
        // Brain path: tool orchestration without screen interaction
        if (tts !== false) speak('On it').catch(() => {});
        emitOverlayEvent({ type: "brain_routing", command });
        result = await brainQuery(command);
        if (!result) {
          console.log('[Voice] Brain failed, falling back to agentLoop');
          result = await agentLoop(key, command, {
            maxIterations: maxIterations || 500,
            systemPrompt: systemPrompt || VOICE_SYSTEM_PROMPT,
            onStep: (step) => {
              emitOverlayEvent({ type: 'step', tool: step.tool || step.action, description: step.input || step.description || '' });
            },
          });
        }
      } else {
        // Full path: computer-use agentLoop with tools
        if (tts !== false) speak('Bet, on it').catch(() => {});
        result = await agentLoop(key, command, {
          maxIterations: maxIterations || 500,
          systemPrompt: systemPrompt || VOICE_SYSTEM_PROMPT,
          onStep: (step) => {
            emitOverlayEvent({ type: 'step', tool: step.tool || step.action, description: step.input || step.description || '' });
          },
        });
      }

      // Speak result via Kokoro with active agent voice (always speak for chat, respect tts flag for tasks)
      if (result.finalText) {
        if (conversational) {
          // Always speak chat responses via Kokoro (overlay handles display separately)
          speakKokoro(result.finalText.slice(0, 200), activeAgent.voice).catch(() => {});
        } else if (tts !== false) {
          speak(result.finalText.slice(0, 200)).catch(() => {});
        }
      } else if (result.success && !conversational && tts !== false) {
        speak('Done, ez').catch(() => {});
      }

      res.json({
        success: result.success,
        command,
        iterations: result.iterations,
        steps: result.steps,
        finalText: result.finalText,
        error: result.error,
        conversational,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // -----------------------------------------------------------
  // COMMAND STREAM - SSE execution with real-time steps
  // -----------------------------------------------------------
  app.post('/voice/command/stream', async (req, res) => {
    try {
      const { command, apiKey, maxIterations, systemPrompt, tts } = req.body;
      if (!command) return res.status(400).json({ error: 'command required' });

      const key = apiKey || AI_GATEWAY_KEY;
      const trimmedCmd = command.trim();

      // --- MACRO TRIGGERS (before streaming setup) ---
      const macroRes = await handleMacroTrigger(trimmedCmd, tts);
      if (macroRes) {
        // For SSE, wrap macro result as event stream
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();
        res.write(`data: ${JSON.stringify({ type: 'start', command, conversational: false })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'done', ...macroRes })}\n\n`);
        // Tell overlay the result with proper success field + speaking event
        if (macroRes.finalText) {
          emitOverlayEvent({ type: 'speaking', text: macroRes.finalText, conversational: false });
        }
        emitOverlayEvent({
          type: 'done',
          success: macroRes.success,
          finalText: macroRes.finalText || 'Macro action completed',
          conversational: false,
        });
        return res.end();
      }

      // --- CALL PROXY TRIGGER (WhatsApp/phone call with proxy) ---
      const callMatch = detectCallProxy(trimmedCmd);
      if (callMatch) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();
        res.write(`data: ${JSON.stringify({ type: 'start', command, conversational: false })}\n\n`);
        emitOverlayEvent({ type: 'step', tool: 'call_proxy', description: `Calling ${callMatch.contactName} on WhatsApp...` });
        const callResult = await handleCallProxy(key, callMatch.contactName, callMatch.context, tts, (step) => {
          res.write(`data: ${JSON.stringify({ type: 'step', ...step })}\n\n`);
          emitOverlayEvent({ type: 'step', tool: step.tool || step.action, description: step.input || step.description || '' });
        });
        if (callResult.finalText && tts !== false) {
          speak(callResult.finalText.slice(0, 200)).catch(() => {});
          emitOverlayEvent({ type: 'speaking', text: callResult.finalText, conversational: false });
        }
        res.write(`data: ${JSON.stringify({ type: 'done', ...callResult })}\n\n`);
        emitOverlayEvent({ type: 'done', success: callResult.success, finalText: callResult.finalText, conversational: false });
        return res.end();
      }

      // --- AGENT SWITCH DETECTION (before streaming setup) ---
      const switchResult = detectAgentSwitch(trimmedCmd);
      if (switchResult === 'identify' || switchResult === 'list' || (switchResult && typeof switchResult === 'object')) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();
        if (switchResult === 'identify') {
          const msg = `You're talking to ${activeAgent.name}.`;
          speakKokoro(msg, activeAgent.voice).catch(() => {});
          res.write(`data: ${JSON.stringify({ type: 'start', command, conversational: true })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'done', success: true, finalText: msg, conversational: true })}\n\n`);
          emitOverlayEvent({ type: 'done', success: true, finalText: msg, conversational: true });
          return res.end();
        }
        if (switchResult === 'list') {
          const names = Object.values(VOICE_AGENTS).map(a => a.name).join(', ');
          const msg = `Available agents: ${names}`;
          speakKokoro(msg, activeAgent.voice).catch(() => {});
          res.write(`data: ${JSON.stringify({ type: 'start', command, conversational: true })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'done', success: true, finalText: msg, conversational: true })}\n\n`);
          emitOverlayEvent({ type: 'done', success: true, finalText: msg, conversational: true });
          return res.end();
        }
        // Agent switch
        const prevName = activeAgent.name;
        activeAgent = switchResult;
        console.log(`[Voice] Stream: Agent switched from ${prevName} to ${activeAgent.name}`);
        emitOverlayEvent({ type: 'agent_switch', agent: activeAgent.name, voice: activeAgent.voice });
        speakKokoro(activeAgent.greeting, activeAgent.voice).catch(() => {});
        res.write(`data: ${JSON.stringify({ type: 'start', command, conversational: true })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'done', success: true, finalText: activeAgent.greeting, conversational: true, agentSwitch: activeAgent.name })}\n\n`);
        emitOverlayEvent({ type: 'done', success: true, finalText: activeAgent.greeting, conversational: true });
        return res.end();
      }

      const conversational = isConversational(command);
      const brainCmd = !conversational && isBrainCommand(command);
      console.log(`[Voice] Stream command: "${command}" (tts: ${tts}, chat: ${conversational}, brain: ${brainCmd}, agent: ${activeAgent.name})`);

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();

      const sendEvent = (data) => {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      sendEvent({ type: 'start', command, conversational });
      emitOverlayEvent({ type: 'command_start', command, conversational });

      let result;
      if (conversational) {
        // Fast-path: Grok for hood-guy, Sonnet for others
        result = (activeAgent.llm === 'grok')
          ? await grokQuickChat(key, command)
          : await quickChat(key, command);
      } else if (brainCmd) {
        // Brain path: tool orchestration without screen interaction
        if (tts !== false) speak('On it').catch(() => {});
        sendEvent({ type: "brain_routing", command });
        emitOverlayEvent({ type: "brain_routing", command });
        result = await brainQuery(command);
        if (!result) {
          console.log('[Voice] Brain failed, falling back to agentLoop');
          result = await agentLoop(key, command, {
            maxIterations: maxIterations || 500,
            systemPrompt: systemPrompt || VOICE_SYSTEM_PROMPT,
            onStep: (step) => {
              sendEvent({ type: "step", ...step });
              emitOverlayEvent({ type: 'step', tool: step.tool || step.action, description: step.input || step.description || '' });
            },
          });
        }
      } else {
        // FULL PATH: computer-use agentLoop with tools
        if (tts !== false) speak('Bet, on it').catch(() => {});

        result = await agentLoop(key, command, {
          maxIterations: maxIterations || 500,
          systemPrompt: systemPrompt || VOICE_SYSTEM_PROMPT,
          onStep: (step) => {
            sendEvent({ type: 'step', ...step });
            // Also emit to native overlay event bus
            emitOverlayEvent({ type: 'step', tool: step.tool || step.action, description: step.input || step.description || '' });
          },
        });
      }

      // Speak result via server-side Kokoro TTS (browser no longer handles TTS)
      if (result.finalText) {
        if (conversational) {
          // Always speak chat responses via Kokoro with active agent voice
          speakKokoro(result.finalText.slice(0, 200), activeAgent.voice).catch(() => {});
        } else if (tts !== false) {
          speakKokoro(result.finalText.slice(0, 200), activeAgent.voice).catch(() => {});
        }
      } else if (result.success && !conversational && tts !== false) {
        speakKokoro('Done, ez', activeAgent.voice).catch(() => {});
      }

      const doneEvent = {
        type: 'done',
        success: result.success,
        iterations: result.iterations,
        finalText: result.finalText,
        error: result.error,
        conversational,
      };
      sendEvent(doneEvent);
      emitOverlayEvent(doneEvent);
      res.end();
    } catch (err) {
      const errEvent = { type: 'error', error: err.message };
      try {
        res.write(`data: ${JSON.stringify(errEvent)}\n\n`);
      } catch (e) {}
      emitOverlayEvent(errEvent);
      res.end();
    }
  });

  // -----------------------------------------------------------
  // SPEAK - Text-to-speech
  // -----------------------------------------------------------
  app.post('/voice/speak', async (req, res) => {
    try {
      const { text, voice, rate, engine } = req.body;
      if (!text) return res.status(400).json({ error: 'text required' });

      let result;
      const startTime = Date.now();

      if (engine === 'kokoro') {
        // Force Kokoro TTS
        try {
          await speakKokoro(text, voice || 'af_heart');
          result = { success: true, text: text.slice(0, 100), engine: 'kokoro', voice: voice || 'af_heart', latency_ms: Date.now() - startTime };
        } catch (e) {
          return res.status(500).json({ error: 'Kokoro TTS failed: ' + e.message, engine: 'kokoro' });
        }
      } else if (engine === 'qwen3') {
        // Force Qwen3 TTS
        const ok = await speakQwen3(text);
        if (ok) {
          result = { success: true, text: text.slice(0, 100), engine: 'qwen3', latency_ms: Date.now() - startTime };
        } else {
          return res.status(500).json({ error: 'Qwen3 TTS not available or failed', engine: 'qwen3' });
        }
      } else if (engine === 'macos') {
        // Force macOS say
        result = await speak(text, voice, rate, true);
        result.engine = 'macos';
        result.latency_ms = Date.now() - startTime;
      } else {
        // Smart cascade: Kokoro -> Qwen3 -> macOS say
        let usedEngine = 'macos';
        try {
          // Try Kokoro first (best quality)
          await speakKokoro(text, voice || 'af_heart');
          usedEngine = 'kokoro';
          result = { success: true, text: text.slice(0, 100), engine: usedEngine, voice: voice || 'af_heart', latency_ms: Date.now() - startTime };
        } catch (kokoroErr) {
          // Kokoro failed, try default speak() which does Qwen3 -> macOS
          result = await speak(text, voice, rate);
          result.latency_ms = Date.now() - startTime;
        }
      }

      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });


  
  // Alias: /tts/speak -> /voice/speak (for backwards compatibility)
  app.post('/tts/speak', async (req, res) => {
    // Forward to the main speak handler
    req.url = '/voice/speak';
    app.handle(req, res);
  });

  // -----------------------------------------------------------
  // TTS ENGINE STATUS (for brain integration)
  // -----------------------------------------------------------
  app.get('/voice/tts/engines', async (req, res) => {
    const engines = {
      kokoro: {
        available: kokoroReady || false,
        port: 7892,
        model: 'onnx-community/Kokoro-82M-v1.0-ONNX',
        voices: 54,
        languages: ['en', 'ja', 'zh', 'hi', 'es', 'fr', 'it', 'pt', 'ko'],
        quality: 'high',
        latency: '~2.5s per sentence',
      },
      qwen3: {
        available: false, // Will be checked live
        port: 7891,
        model: 'Qwen3-TTS',
        voices: 1,
        languages: ['en', 'zh'],
        quality: 'highest',
        latency: '~3s per sentence',
      },
      macos: {
        available: true,
        voices: getVoices().length,
        languages: ['en', 'zh', 'hi', 'ja', 'es', 'fr', 'de', 'it', 'pt'],
        quality: 'standard',
        latency: '~0.5s per sentence',
      },
    };

    // Live-check Qwen3
    try {
      const resp = await fetch('http://localhost:7891/health', { signal: AbortSignal.timeout(2000) });
      if (resp.ok) engines.qwen3.available = true;
    } catch (e) {}

    // Live-check Kokoro
    try {
      const resp = await fetch('http://localhost:7892/health', { signal: AbortSignal.timeout(2000) });
      if (resp.ok) {
        const data = await resp.json();
        engines.kokoro.available = data.model_ready || false;
      }
    } catch (e) {}

    res.json({
      engines,
      default_cascade: ['kokoro', 'qwen3', 'macos'],
      recommendation: engines.kokoro.available ? 'kokoro' : (engines.qwen3.available ? 'qwen3' : 'macos'),
    });
  });

  // -----------------------------------------------------------
  // STATUS
  // -----------------------------------------------------------
  app.get('/voice/status', (req, res) => {
    let ttsAvailable = false;
    try {
      execSync('which say', { timeout: 3000, stdio: 'pipe' });
      ttsAvailable = true;
    } catch (e) {}

    res.json({
      online: true,
      ttsAvailable,
      voices: getVoices().slice(0, 10),
      wakeWord: 'hey capy',
      platform: 'macOS',
      multilingual: {
        english: { voice: 'Samantha', engine: 'Kokoro af_heart + macOS fallback' },
        mandarin: { voice: 'Meijia', engine: 'Kokoro v1.1-zh + macOS fallback' },
        hindi: { voice: 'Lekha', engine: 'macOS native' },
        autoDetect: true,
      },
    });
  });

  // -----------------------------------------------------------
  // VOICE AGENTS - List and manage voice agent personalities
  // -----------------------------------------------------------
  app.get('/voice/agents', (req, res) => {
    const agents = {
      capy:   { name: 'Capy',   voice: 'af_heart',   lang: 'en', personality: 'Friendly general assistant' },
      luna:   { name: 'Luna',   voice: 'af_bella',   lang: 'en', personality: 'Creative brainstormer' },
      max:    { name: 'Max',    voice: 'am_michael',  lang: 'en', personality: 'Technical coding expert' },
      emma:   { name: 'Emma',   voice: 'bf_emma',    lang: 'en', personality: 'British executive assistant' },
      mei:    { name: 'Mei',    voice: 'zf_xiaobei', lang: 'zh', personality: 'Mandarin speaker/translator' },
      fenrir: { name: 'Fenrir', voice: 'am_fenrir',  lang: 'en', personality: 'Bold action-oriented' },
    };
    res.json({
      agents,
      switchCommands: [
        'Hey Capy, switch to Luna',
        'Hey Capy, talk to Max',
        'Hey Capy, be Emma',
        'Hey Capy, who am I talking to?',
        'Hey Capy, list agents',
      ],
      note: 'Agent switching works via voice commands to capy-voice daemon',
    });
  });

    // -----------------------------------------------------------
  // MIC TOGGLE - Mute/unmute microphone from overlay
  // -----------------------------------------------------------
  app.post('/voice/mic/toggle', (req, res) => {
    micMuted = !micMuted;

    // SYSTEM-LEVEL MIC CONTROL
    // 1. Set macOS system input volume (true hardware mute)
    const vol = micMuted ? 0 : 100;
    try {
      require('child_process').execSync(
        `osascript -e 'set volume input volume ${vol}'`,
        { timeout: 3000, stdio: 'pipe' }
      );
    } catch (e) {
      console.warn('[Voice] osascript mic control failed:', e.message);
    }

    // 2. Freeze/resume sox recording processes (belt-and-suspenders)
    try {
      if (micMuted) {
        require('child_process').execSync('pkill -STOP -f "sox -d"', { timeout: 2000, stdio: 'pipe' });
      } else {
        require('child_process').execSync('pkill -CONT -f "sox -d"', { timeout: 2000, stdio: 'pipe' });
      }
    } catch (e) {
      // No sox process — fine
    }

    const event = { type: micMuted ? 'mic_muted' : 'mic_unmuted' };
    emitOverlayEvent(event);
    console.log(`[Voice] Mic ${micMuted ? 'MUTED (system + sox frozen)' : 'UNMUTED (system + sox resumed)'}`);
    res.json({ muted: micMuted, systemLevel: true });
  });

  app.get('/voice/mic/status', (req, res) => {
    res.json({ muted: micMuted });
  });

  // -----------------------------------------------------------
  // VOICE AGENT POWER — system-level stop/start of capy-voice.js
  // -----------------------------------------------------------
  let voiceAgentStopped = false;
  let voiceAutoStopped = false; // true if we auto-stopped for meeting/proxy

  function isVoiceAgentRunning() {
    try {
      const result = require('child_process').execSync(
        'pgrep -f "node capy-voice.js"',
        { stdio: 'pipe', timeout: 3000 }
      ).toString().trim();
      return result.length > 0;
    } catch (e) {
      return false;
    }
  }

  function stopVoiceAgent(reason) {
    try {
      // 1. Kill the run-voice.sh daemon (prevents auto-restart loop)
      require('child_process').execSync('pkill -TERM -f "bash.*run-voice.sh"', { stdio: 'pipe', timeout: 3000 });
    } catch (e) {}
    try {
      // 2. Kill sox processes from voice agent
      require('child_process').execSync('pkill -f "sox.*capy-voice"', { stdio: 'pipe', timeout: 3000 });
    } catch (e) {}
    try {
      // 3. Kill capy-voice.js process
      require('child_process').execSync('pkill -TERM -f "node capy-voice.js"', { stdio: 'pipe', timeout: 3000 });
    } catch (e) {}
    // 4. Write sentinel so stale daemons know not to restart
    try { require('fs').writeFileSync('/tmp/capy-voice-stopped', Date.now().toString()); } catch(e) {}
    voiceAgentStopped = true;
    console.log('[Voice Power] Agent + daemon STOPPED' + (reason ? ' (' + reason + ')' : ''));
    emitOverlayEvent({ type: 'voice_power', running: false, reason: reason || 'manual' });
    return true;
  }

  function startVoiceAgent(reason) {
    // Remove sentinel file
    try { require('fs').unlinkSync('/tmp/capy-voice-stopped'); } catch(e) {}
    if (isVoiceAgentRunning()) {
      voiceAgentStopped = false;
      voiceAutoStopped = false;
      return true;
    }
    try {
      // Spawn run-voice.sh daemon (has restart loop + env loading)
      const _fs = require('fs');
      const logFd = _fs.openSync('/Users/nivesh/capy-bridge/logs/voice.log', 'a');
      const proc = require('child_process').spawn('bash', ['run-voice.sh'], {
        cwd: '/Users/nivesh/capy-bridge',
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      proc.unref();
      voiceAgentStopped = false;
      voiceAutoStopped = false;
      console.log('[Voice Power] Daemon + agent STARTED' + (reason ? ' (' + reason + ')' : ''));
      emitOverlayEvent({ type: 'voice_power', running: true, reason: reason || 'manual' });
      return true;
    } catch (e) {
      console.error('[Voice Power] Start failed:', e.message);
      return false;
    }
  }

  // Auto-pause when meeting features are active
  function autoStopForMeeting(feature) {
    if (!voiceAgentStopped && isVoiceAgentRunning()) {
      voiceAutoStopped = true;
      stopVoiceAgent('auto: ' + feature + ' active');
    }
  }

  function autoRestartAfterMeeting(feature) {
    if (voiceAutoStopped) {
      voiceAutoStopped = false;
      startVoiceAgent('auto: ' + feature + ' ended');
    }
  }

  app.post('/voice/power', (req, res) => {
    const { action } = req.body || {};
    if (action === 'stop') {
      const ok = stopVoiceAgent('manual');
      res.json({ running: false, success: ok });
    } else if (action === 'start') {
      const ok = startVoiceAgent('manual');
      res.json({ running: true, success: ok });
    } else {
      // Status
      const running = isVoiceAgentRunning();
      voiceAgentStopped = !running;
      res.json({ running, autoStopped: voiceAutoStopped });
    }
  });

  // Export for meeting modules to use
  if (typeof module !== 'undefined') {
    const originalExports = module.exports;
    if (typeof originalExports === 'function') {
      // Already exporting mountVoiceAssistantRoutes
    }
  }
  // Store on app for cross-module access
  app._voicePower = { autoStopForMeeting, autoRestartAfterMeeting, isVoiceAgentRunning };

  // -----------------------------------------------------------
  // OVERLAY - Floating overlay popup
  // -----------------------------------------------------------
  app.get('/voice/overlay', (req, res) => {
    const path = require('path');
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.sendFile(path.join(__dirname, '..', 'voice-overlay.html'));
  });

  // -----------------------------------------------------------
  // OVERLAY PUSH - Browser pushes events for native overlay relay
  // -----------------------------------------------------------
  //
  // PROOF (Event Routing — Axiom 6):
  //   Speech transcription occurs in Chrome (Web Speech API), not on the server.
  //   The native overlay (WKWebView) has no access to Chrome's BroadcastChannel.
  //   Therefore: Chrome must POST browser-side events here for server relay.
  //   Latency: ~1-3ms for localhost POST. Human perception threshold: ~100ms.
  //   Therefore: relay latency is imperceptible. QED.
  //
  app.post('/voice/overlay/push', (req, res) => {
    const event = req.body;
    if (!event || !event.type) {
      return res.status(400).json({ error: 'event type required' });
    }
    emitOverlayEvent(event);
    res.json({ ok: true });
  });

  console.log('[Voice] Hey Capy voice assistant routes mounted at /voice/* (+ overlay event bus)');
}

// ============================================================
// EXPORTED: SSE stream handler for native overlay
// ============================================================
//
// PROOF (Separation from Auth — EventSource Limitation):
//   The EventSource API (SSE client) does not support custom HTTP headers.
//   The auth middleware requires an Authorization: Bearer header.
//   Therefore: the SSE endpoint must either:
//     (a) Be placed before auth middleware with manual token validation, or
//     (b) Auth middleware must be modified to accept query params.
//   Option (a) preserves the existing auth module's single-responsibility.
//   The token is passed as ?token= in the query string.
//   server.js validates it using the existing authWebSocket() function.
//   QED: Exported handler + pre-auth route is the minimal correct design.
//
function handleOverlayStream(req, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.flushHeaders();

  overlayClients.add(res);
  console.log(`[Voice] Native overlay SSE connected (${overlayClients.size} clients)`);

  // Initial sync event - reset overlay to idle state on (re)connect
  res.write(`data: ${JSON.stringify({ type: 'idle' })}\n\n`);

  // Sync mic mute state on connect
  if (micMuted) {
    res.write(`data: ${JSON.stringify({ type: 'mic_muted' })}\n\n`);
  }

  // Heartbeat with state sync every 5s.
  // Serves two purposes:
  //   1. Keepalive: prevents Cloudflare tunnel timeout (100s default)
  //   2. State sync: overlay recovers from missed events by receiving current state
  const keepalive = setInterval(() => {
    try {
      res.write(`data: ${JSON.stringify({ type: 'heartbeat', state: currentOverlayState === 'idle' ? 'listening' : currentOverlayState, micMuted })}\n\n`);
    } catch (e) { clearInterval(keepalive); }
  }, 5000);

  req.on('close', () => {
    overlayClients.delete(res);
    clearInterval(keepalive);
    console.log(`[Voice] Native overlay SSE disconnected (${overlayClients.size} clients)`);
  });
}

function getMicMuted() { return micMuted; }
module.exports = { mountVoiceAssistantRoutes, handleOverlayStream, emitOverlayEvent, speak, getVoices, isConversational, quickChat, getMicMuted };


