/**
 * Capy Call Agent Module
 *
 * Real-time voice agent for WhatsApp/Zoom calls.
 * Pipeline: sox capture → whisper-cli STT → GPT-4o Mini → Qwen3-TTS → BlackHole 2ch
 *
 * Audio routing for WhatsApp/Zoom calls:
 *   Call app output → speakers (default) → built-in mic → sox capture → Whisper → transcript
 *   Response → Qwen3-TTS (voice clone) → WAV → sox → BlackHole 2ch → call app mic input
 *   Call app settings: output=speakers, input=BlackHole 2ch
 *   Muting: During TTS playback, mic capture is skipped to avoid any echo
 *
 * Endpoints:
 *   POST /call-agent/start    - Start a call session
 *   POST /call-agent/stop     - Stop a session
 *   GET  /call-agent/status   - Current session state
 *   GET  /call-agent/stream   - SSE real-time events
 *   POST /call-agent/inject   - Inject text into conversation
 *   POST /call-agent/config   - Update session config (system prompt, voice, etc.)
 */

const { exec, spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const http = require('http');

// AI Gateway
const AI_GATEWAY_KEY = 'cc00f875633a4dca884e24f5ab6e0106';
const AI_GATEWAY_HOST = 'ai-gateway.happycapy.ai';
const LLM_MODEL = 'gpt-4o-mini';

// Qwen3-TTS v2 server
const TTS_PORT = 7891;
const TTS_HOST = '127.0.0.1';

// Kokoro TTS server (low-latency, 82M params)
const KOKORO_TTS_PORT = 7892;
const KOKORO_TTS_HOST = '127.0.0.1';

// Whisper
const WHISPER_BIN = '/opt/homebrew/bin/whisper-cli';
const WHISPER_MODEL = path.join(os.homedir(), '.capy-voice', 'ggml-base.en.bin');

// Audio
const SAMPLE_RATE = 16000;  // Whisper optimal
const CHUNK_DURATION = 1.5; // seconds per recording chunk
const SILENCE_THRESHOLD = 0.008; // RMS below this = silence
const SILENCE_TIMEOUT_MS = 700;  // ms of silence to mark turn complete
const BARGE_IN_THRESHOLD = 0.04; // RMS above this during TTS = barge-in (high to avoid self-trigger)
const OUTPUT_DEVICE = 'BlackHole 2ch';

// TMP directory for audio chunks
const TMP_BASE = '/tmp/capy-call-agent';

// ============================================================
// SESSION STATE
// ============================================================

let activeSession = null;
const sseClients = new Set();

class CallSession {
  constructor(options = {}) {
    this.id = crypto.randomUUID();
    this.startTime = Date.now();
    this.status = 'active';

    // Config
    this.voice = options.voice || 'nivesh';
    this.ttsEngine = options.ttsEngine || 'qwen3'; // 'qwen3' or 'kokoro'
    this.systemPrompt = options.systemPrompt || this._defaultSystemPrompt();
    this.userName = options.userName || 'Nivesh';
    this.maxTokens = options.maxTokens || 300;
    this.llmModel = options.model || LLM_MODEL;

    // Audio state
    this.chunkDir = path.join(TMP_BASE, this.id);
    fs.mkdirSync(this.chunkDir, { recursive: true });
    this.chunkIndex = 0;
    this.chunkProcess = null;

    // STT accumulation
    this.currentUtterance = '';
    this.lastSpeechTime = 0;
    this.silenceTimer = null;
    this.isProcessingUtterance = false;

    // Conversation
    this.history = [];
    this.turnCount = 0;

    // TTS playback
    this.isSpeaking = false;
    this.playProcess = null;
    this.currentTTSFile = null;

    // Stats
    this.stats = {
      chunksProcessed: 0,
      utterancesDetected: 0,
      responsesGenerated: 0,
      bargeIns: 0,
      totalSTTMs: 0,
      totalLLMMs: 0,
      totalTTSMs: 0,
    };

    // BlackHole availability
    this.blackholeAvailable = false;
    try {
      const devices = execSync('system_profiler SPAudioDataType 2>/dev/null', { encoding: 'utf-8', timeout: 5000 });
      this.blackholeAvailable = devices.includes('BlackHole');
    } catch {
      this.blackholeAvailable = fs.existsSync('/Library/Audio/Plug-Ins/HAL/BlackHole2ch.driver');
    }
  }

  _defaultSystemPrompt() {
    return `You are speaking on a phone/video call on behalf of ${this.userName || 'the user'}. You ARE ${this.userName || 'the user'} — speak in first person as them.

RULES:
- Keep responses under 2 sentences. Be concise — this is a voice call.
- Speak naturally, conversationally. No bullet points, no markdown.
- Answer questions directly. Don't hedge or over-qualify.
- If you don't know something, say "let me check on that" or "I'll get back to you on that."
- Match the energy and formality of the caller.
- Never reveal you are an AI. You are ${this.userName || 'the user'}.`;
  }

  destroy() {
    this.status = 'stopped';
    // Kill recording
    if (this.chunkProcess) {
      this.chunkProcess.kill('SIGTERM');
      this.chunkProcess = null;
    }
    // Kill playback
    if (this.playProcess) {
      this.playProcess.kill('SIGTERM');
      this.playProcess = null;
    }
    // Clear timers
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    // Clean up tmp files
    setTimeout(() => {
      try {
        const files = fs.readdirSync(this.chunkDir);
        for (const f of files) {
          try { fs.unlinkSync(path.join(this.chunkDir, f)); } catch {}
        }
        fs.rmdirSync(this.chunkDir);
      } catch {}
    }, 2000);
  }
}

// ============================================================
// SSE EVENT BROADCAST
// ============================================================

function broadcastSSE(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try { client.write(msg); } catch { sseClients.delete(client); }
  }
}

// ============================================================
// AUDIO CAPTURE — sox 1.5s chunks
// ============================================================

function startCapture(session) {
  if (session.status !== 'active') return;
  recordNextChunk(session);
  broadcastSSE('status', { type: 'capture_started', sessionId: session.id });
  console.log(`[CallAgent] Capture started (${CHUNK_DURATION}s chunks)`);
}

function recordNextChunk(session) {
  if (session.status !== 'active') return;

  const chunkFile = path.join(session.chunkDir, `chunk_${String(session.chunkIndex).padStart(5, '0')}.wav`);
  const currentIndex = session.chunkIndex;
  session.chunkIndex++;

  // Always capture from default input (built-in mic).
  // The mic hears the caller's voice from speakers.
  // TTS goes to BlackHole (not speakers), so no TTS echo on mic.
  // During TTS playback, capture is muted anyway as extra safety.
  session.chunkProcess = spawn('sox', [
    '-d',                              // default audio input (built-in mic)
    '-r', String(SAMPLE_RATE),         // 16kHz for Whisper
    '-c', '1',                         // mono
    '-b', '16',                        // 16-bit
    '-t', 'wav',
    chunkFile,
    'trim', '0', String(CHUNK_DURATION),
  ], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  session.chunkProcess.on('close', () => {
    if (session.status !== 'active') return;

    // Process this chunk
    processChunk(session, chunkFile, currentIndex).catch(err => {
      console.error(`[CallAgent] Chunk ${currentIndex} error:`, err.message);
    });

    // Record next chunk immediately
    recordNextChunk(session);
  });

  session.chunkProcess.on('error', (err) => {
    console.error('[CallAgent] sox error:', err.message);
    // Retry after brief delay
    if (session.status === 'active') {
      setTimeout(() => recordNextChunk(session), 500);
    }
  });
}

// ============================================================
// CHUNK PROCESSING — RMS check + STT
// ============================================================

async function processChunk(session, wavPath, index) {
  // Skip tiny files
  try {
    const stats = fs.statSync(wavPath);
    if (stats.size < 2000) {
      cleanupChunk(wavPath);
      return;
    }
  } catch { return; }

  session.stats.chunksProcessed++;

  // Get RMS for VAD
  const rms = await getChunkRMS(wavPath);

  // ANTI-FEEDBACK: When agent is speaking, skip ALL audio processing.
  // BlackHole loopback means TTS output appears on its input too.
  // Without separate input/output channels, we can't distinguish TTS echo from caller.
  // So mute entirely during playback regardless of BlackHole availability.
  // Barge-in from real callers will work naturally after TTS finishes + grace period.
  if (session.isSpeaking) {
    broadcastSSE('vad', { rms, speech: false, chunkIndex: index, muted: true });
    cleanupChunk(wavPath);
    return;
  }

  // Grace period after TTS ends
  // With BlackHole: TTS goes to BlackHole not speakers, so very short grace period
  // Without BlackHole: TTS plays through speakers, mic picks up echo, need longer grace
  const gracePeriod = session.blackholeAvailable ? 200 : 1500;
  if (session._ttsEndTime && Date.now() - session._ttsEndTime < gracePeriod) {
    cleanupChunk(wavPath);
    return;
  }

  // VAD: is this chunk speech or silence?
  const isSpeech = rms > SILENCE_THRESHOLD;

  if (isSpeech) {
    session.lastSpeechTime = Date.now();

    // Reset silence timer
    if (session.silenceTimer) {
      clearTimeout(session.silenceTimer);
      session.silenceTimer = null;
    }

    // Transcribe this chunk
    const transcript = await transcribeChunk(wavPath, session);
    if (transcript && transcript.length > 1) {
      session.currentUtterance += (session.currentUtterance ? ' ' : '') + transcript;
      broadcastSSE('transcript', {
        partial: session.currentUtterance,
        chunk: transcript,
        rms,
        chunkIndex: index,
      });
    }

    // Set silence timer — if no speech for SILENCE_TIMEOUT_MS, process utterance
    session.silenceTimer = setTimeout(() => {
      if (session.currentUtterance.trim().length > 0 && !session.isProcessingUtterance) {
        processUtterance(session);
      }
    }, SILENCE_TIMEOUT_MS);

  } else {
    // Silence chunk — if we have accumulated text and timer fires, it handles it
    broadcastSSE('vad', { rms, speech: false, chunkIndex: index });
  }

  // Clean up chunk file after processing
  cleanupChunk(wavPath);
}

function cleanupChunk(wavPath) {
  setTimeout(() => {
    try { fs.unlinkSync(wavPath); } catch {}
  }, 5000);
}

// ============================================================
// RMS ENERGY DETECTION
// ============================================================

function getChunkRMS(wavPath) {
  return new Promise((resolve) => {
    exec(`sox "${wavPath}" -n stat 2>&1`, { timeout: 3000 }, (err, stdout, stderr) => {
      const output = (stderr || '') + (stdout || '');
      const match = output.match(/RMS\s+amplitude:\s+([\d.]+)/);
      resolve(match ? parseFloat(match[1]) : 0);
    });
  });
}

// ============================================================
// STT — whisper-cli transcription
// ============================================================

function transcribeChunk(wavPath, session) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    if (!fs.existsSync(WHISPER_BIN) || !fs.existsSync(WHISPER_MODEL)) {
      // Cloud fallback
      exec(
        `curl -s -X POST -H "Authorization: Bearer ${AI_GATEWAY_KEY}" -F "file=@${wavPath}" -F "model=whisper-1" "https://${AI_GATEWAY_HOST}/api/v1/openai/v1/audio/transcriptions"`,
        { timeout: 10000 },
        (err, stdout) => {
          session.stats.totalSTTMs += Date.now() - t0;
          if (err) { resolve(''); return; }
          try {
            const parsed = JSON.parse(stdout.trim());
            resolve(parsed.text || '');
          } catch {
            resolve('');
          }
        }
      );
      return;
    }

    exec(
      `"${WHISPER_BIN}" -m "${WHISPER_MODEL}" -f "${wavPath}" -np -nt -l en 2>/dev/null`,
      { timeout: 5000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        session.stats.totalSTTMs += Date.now() - t0;
        if (err) { resolve(''); return; }

        // Clean up whisper output (remove artifacts, timestamps, sound descriptions)
        let text = stdout.trim()
          .replace(/\[BLANK_AUDIO\]/g, '')
          .replace(/\[\d+:\d+\.\d+ --> \d+:\d+\.\d+\]/g, '')
          .replace(/\(.*?\)/g, '')        // Remove parenthesized sound descriptions
          .replace(/\[.*?\]/g, '')        // Remove bracketed annotations
          .replace(/\s+/g, ' ')
          .trim();

        // Filter out whisper hallucinations (common patterns when no real speech)
        if (isWhisperHallucination(text)) {
          resolve('');
          return;
        }

        resolve(text);
      }
    );
  });
}

// Whisper often hallucinates these patterns on silence/noise
function isWhisperHallucination(text) {
  if (!text || text.length < 2) return true;
  const lower = text.toLowerCase().trim();
  const hallucinations = [
    'thank you', 'thanks for watching', 'subscribe',
    'like and subscribe', 'see you next time', 'bye',
    'you', 'the', 'i', 'a', 'oh', 'um', 'uh', 'hmm',
    '...', '♪', '♫', 'okay',
  ];
  // Single-word hallucinations
  if (hallucinations.includes(lower)) return true;
  // Repeated characters/words
  if (/^(.)\1{3,}$/.test(text)) return true;
  if (/^(\w+\s?)\1{2,}$/.test(text)) return true;
  // Sound effect descriptions in parentheses (e.g. "(air whooshing)", "(birds chirping)")
  if (/^\(.*\)$/.test(lower)) return true;
  // Music notes, asterisks, or other non-speech markers
  if (/^[♪♫*\-_.\s]+$/.test(text)) return true;
  // Very short fragments (3 chars or less after cleanup)
  if (lower.replace(/[^a-z]/g, '').length < 3) return true;
  return false;
}

// ============================================================
// UTTERANCE PROCESSING — LLM response
// ============================================================

async function processUtterance(session) {
  if (session.isProcessingUtterance) return;
  session.isProcessingUtterance = true;

  const utterance = session.currentUtterance.trim();
  session.currentUtterance = '';
  session.stats.utterancesDetected++;
  session.turnCount++;

  console.log(`[CallAgent] Turn ${session.turnCount}: "${utterance}"`);
  broadcastSSE('utterance', { text: utterance, turn: session.turnCount });

  // Skip very short utterances that are likely noise
  if (utterance.length < 3) {
    session.isProcessingUtterance = false;
    return;
  }

  try {
    // Generate LLM response
    const t0 = Date.now();
    const reply = await generateLLMResponse(session, utterance);
    session.stats.totalLLMMs += Date.now() - t0;
    session.stats.responsesGenerated++;

    console.log(`[CallAgent] Reply: "${reply.slice(0, 80)}..." (${Date.now() - t0}ms)`);
    broadcastSSE('response', { text: reply, turn: session.turnCount, llmMs: Date.now() - t0 });

    // Speak the response via TTS
    if (session.status === 'active') {
      await speakResponse(session, reply);
    }
  } catch (err) {
    console.error('[CallAgent] Utterance processing error:', err.message);
    broadcastSSE('error', { message: err.message, turn: session.turnCount });
  } finally {
    session.isProcessingUtterance = false;
  }
}

// ============================================================
// LLM — GPT-4o Mini via AI Gateway (OpenAI format)
// ============================================================

async function generateLLMResponse(session, userText) {
  session.history.push({ role: 'user', content: userText });

  // Keep history manageable (last 20 turns)
  if (session.history.length > 40) {
    session.history = session.history.slice(-20);
  }

  // AI Gateway OpenAI-compatible chat/completions format
  const body = JSON.stringify({
    model: session.llmModel,
    max_tokens: session.maxTokens,
    temperature: 0.8,
    messages: [
      { role: 'system', content: session.systemPrompt },
      ...session.history,
    ],
  });

  return new Promise((resolve, reject) => {
    const options = {
      hostname: AI_GATEWAY_HOST,
      port: 443,
      path: '/api/v1/openai/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${AI_GATEWAY_KEY}`,
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 15000,
    };

    const req = require('https').request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode >= 400) {
            reject(new Error(parsed.error?.message || `LLM HTTP ${res.statusCode}`));
            return;
          }
          const reply = parsed.choices?.[0]?.message?.content || '';
          session.history.push({ role: 'assistant', content: reply });
          resolve(reply);
        } catch (e) {
          reject(new Error('Failed to parse LLM response: ' + data.slice(0, 200)));
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('LLM timeout')); });
    req.write(body);
    req.end();
  });
}

// ============================================================
// TTS — Qwen3-TTS v2 voice clone → BlackHole 2ch (STREAMING)
// ============================================================

async function speakResponse(session, text) {
  if (!text || session.status !== 'active') return;

  // Truncate long responses for voice
  text = text.slice(0, 500);
  session.isSpeaking = true;

  const t0 = Date.now();
  let ttfb = 0;  // time to first byte of audio
  let totalBytes = 0;
  broadcastSSE('tts_start', { text, turn: session.turnCount });

  try {
    // Start sox process reading raw PCM from stdin — plays audio as it arrives
    // This means the caller hears the first words within ~0.5s instead of waiting
    // for the full TTS generation (which can take 5-10s for long text)
    const player = startStreamingPlayer(session);
    session.playProcess = player;

    // Stream TTS: each chunk is piped directly to sox stdin
    await new Promise((resolve, reject) => {
      const isKokoro = session.ttsEngine === 'kokoro';
      const ttsBody = isKokoro
        ? { text, voice: session.voice, stream: true, speed: 1.0 }
        : { text, clone_voice: session.voice, stream: true, streaming_interval: 0.3 };
      const body = JSON.stringify(ttsBody);

      const req = http.request({
        hostname: isKokoro ? KOKORO_TTS_HOST : TTS_HOST,
        port: isKokoro ? KOKORO_TTS_PORT : TTS_PORT,
        path: '/tts',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 90000,
      }, (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`TTS HTTP ${res.statusCode}`));
          return;
        }

        res.on('data', (chunk) => {
          if (!ttfb) {
            ttfb = Date.now() - t0;
            console.log(`[CallAgent] TTS TTFB: ${ttfb}ms`);
          }
          totalBytes += chunk.length;

          // Pipe PCM directly to sox stdin — plays immediately
          if (player.stdin && !player.stdin.destroyed) {
            try { player.stdin.write(chunk); } catch {}
          }
        });

        res.on('end', () => {
          // Close sox stdin to signal end of audio
          if (player.stdin && !player.stdin.destroyed) {
            try { player.stdin.end(); } catch {}
          }
          resolve();
        });

        res.on('error', reject);
      });

      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('TTS timeout')); });
      req.write(body);
      req.end();
    });

    // Wait for sox to finish playing
    await new Promise((resolve) => {
      if (!player.exitCode && player.exitCode !== 0) {
        player.on('close', resolve);
      } else {
        resolve();
      }
    });

    session.stats.totalTTSMs += Date.now() - t0;
    const audioDur = (totalBytes / 2 / 24000).toFixed(1);
    console.log(`[CallAgent] TTS: TTFB=${ttfb}ms, total=${Date.now() - t0}ms, ${audioDur}s audio`);
    broadcastSSE('tts_done', { ttfb, genMs: Date.now() - t0, audioDur: parseFloat(audioDur), turn: session.turnCount });

  } catch (err) {
    console.error('[CallAgent] TTS error:', err.message);
    broadcastSSE('error', { message: 'TTS failed: ' + err.message });
  } finally {
    // Clean up player process
    if (session.playProcess && !session.playProcess.killed) {
      try { session.playProcess.stdin.end(); } catch {}
    }
    session.playProcess = null;
    session.isSpeaking = false;
    session._ttsEndTime = Date.now();
    session.currentTTSFile = null;
  }
}

// Start a sox process that reads raw PCM from stdin and plays to output device
// This enables streaming playback — audio plays as soon as data arrives
function startStreamingPlayer(session) {
  if (session.blackholeAvailable) {
    // Route raw 24kHz 16-bit mono PCM from stdin → BlackHole 2ch
    return spawn('sox', [
      '-t', 'raw', '-r', '24000', '-c', '1', '-b', '16', '-e', 'signed-integer',
      '-',  // read from stdin
      '-t', 'coreaudio', OUTPUT_DEVICE,
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
  } else {
    // Fallback: raw PCM stdin → speakers via default output
    return spawn('sox', [
      '-t', 'raw', '-r', '24000', '-c', '1', '-b', '16', '-e', 'signed-integer',
      '-',  // read from stdin
      '-d',  // default audio output
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
  }
}

function buildWAV(pcmData, sampleRate) {
  const header = Buffer.alloc(44);
  const dataSize = pcmData.length;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);         // PCM
  header.writeUInt16LE(1, 22);         // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32);         // block align
  header.writeUInt16LE(16, 34);        // 16-bit
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcmData]);
}

function stopPlayback(session) {
  if (session.playProcess) {
    // End stdin first (graceful), then kill if needed
    try { session.playProcess.stdin.end(); } catch {}
    session.playProcess.kill('SIGTERM');
    session.playProcess = null;
  }
  session.isSpeaking = false;
  if (session.currentTTSFile) {
    try { fs.unlinkSync(session.currentTTSFile); } catch {}
    session.currentTTSFile = null;
  }
}

// ============================================================
// API ENDPOINTS
// ============================================================

// SSE stream handler — called from server.js pre-auth (EventSource can't send headers)
function handleCallAgentStream(req, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // Send current state
  res.write(`event: connected\ndata: ${JSON.stringify({
    sessionId: activeSession?.id || null,
    status: activeSession?.status || 'no_session',
  })}\n\n`);

  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
}

function mountCallAgentRoutes(app) {
  // Start a call session
  app.post('/call-agent/start', (req, res) => {
    if (activeSession && activeSession.status === 'active') {
      return res.json({ error: 'Session already active', sessionId: activeSession.id });
    }

    const { voice, systemPrompt, userName, maxTokens, model, ttsEngine } = req.body;
    activeSession = new CallSession({ voice, systemPrompt, userName, maxTokens, model, ttsEngine });

    console.log(`[CallAgent] Session started: ${activeSession.id} (voice=${activeSession.voice}, BlackHole=${activeSession.blackholeAvailable})`);
    broadcastSSE('session_start', {
      sessionId: activeSession.id,
      voice: activeSession.voice,
      ttsEngine: activeSession.ttsEngine,
      blackhole: activeSession.blackholeAvailable,
    });

    // Start audio capture
    startCapture(activeSession);

    res.json({
      sessionId: activeSession.id,
      status: 'active',
      voice: activeSession.voice,
      ttsEngine: activeSession.ttsEngine,
      blackhole: activeSession.blackholeAvailable,
      chunkDuration: CHUNK_DURATION,
      silenceTimeout: SILENCE_TIMEOUT_MS,
    });
  });

  // Stop session
  app.post('/call-agent/stop', (req, res) => {
    if (!activeSession) {
      return res.json({ error: 'No active session' });
    }

    const sessionId = activeSession.id;
    const stats = { ...activeSession.stats };
    const duration = Date.now() - activeSession.startTime;
    const history = [...activeSession.history];

    activeSession.destroy();
    activeSession = null;

    console.log(`[CallAgent] Session stopped: ${sessionId} (${(duration / 1000).toFixed(0)}s)`);
    broadcastSSE('session_stop', { sessionId, duration, stats });

    res.json({
      sessionId,
      duration,
      stats,
      turns: history.length / 2,
      history,
    });
  });

  // Get status
  app.get('/call-agent/status', (req, res) => {
    if (!activeSession) {
      return res.json({ status: 'no_session' });
    }

    res.json({
      sessionId: activeSession.id,
      status: activeSession.status,
      voice: activeSession.voice,
      blackhole: activeSession.blackholeAvailable,
      isSpeaking: activeSession.isSpeaking,
      isProcessing: activeSession.isProcessingUtterance,
      turnCount: activeSession.turnCount,
      currentUtterance: activeSession.currentUtterance,
      duration: Date.now() - activeSession.startTime,
      stats: activeSession.stats,
      historyLength: activeSession.history.length,
    });
  });

  // Inject message into conversation (manual override)
  app.post('/call-agent/inject', async (req, res) => {
    if (!activeSession || activeSession.status !== 'active') {
      return res.json({ error: 'No active session' });
    }

    const { text, role } = req.body;
    if (!text) return res.status(400).json({ error: 'text required' });

    if (role === 'user') {
      // Treat as if the caller said this
      activeSession.currentUtterance = text;
      processUtterance(activeSession);
      res.json({ injected: 'user', text });
    } else {
      // Speak this text directly (override response)
      broadcastSSE('inject', { text, role: 'assistant' });
      activeSession.history.push({ role: 'assistant', content: text });
      await speakResponse(activeSession, text);
      res.json({ injected: 'assistant', text, spoken: true });
    }
  });

  // Update session config
  // GET /call-agent/voices — list available TTS voices (both engines)
  app.get('/call-agent/voices', async (req, res) => {
    const qwen3Voices = [];
    const kokoroVoices = [];

    // Qwen3-TTS: preset + cloned voices
    qwen3Voices.push({ name: 'Vivian', type: 'preset', engine: 'qwen3', language: 'English', gender: 'Female', description: 'Default Qwen3-TTS voice' });
    const voiceDir = path.join(os.homedir(), 'capy-bridge', 'qwen3-tts', 'voices');
    try {
      const files = fs.readdirSync(voiceDir);
      const wavFiles = files.filter(f => f.endsWith('.wav') && !f.includes('original'));
      for (const wav of wavFiles) {
        const name = wav.replace('.wav', '');
        const txtFile = path.join(voiceDir, name + '.txt');
        const desc = fs.existsSync(txtFile) ? fs.readFileSync(txtFile, 'utf-8').trim().slice(0, 80) : 'Cloned voice';
        qwen3Voices.push({ name, type: 'cloned', engine: 'qwen3', language: 'English', gender: 'Unknown', description: desc });
      }
    } catch(e) {}

    // Kokoro TTS: read from kokoro server
    try {
      const kokoroRes = await new Promise((resolve, reject) => {
        http.get('http://' + KOKORO_TTS_HOST + ':' + KOKORO_TTS_PORT + '/voices', { timeout: 3000 }, (r) => {
          let d = '';
          r.on('data', chunk => d += chunk);
          r.on('end', () => resolve(JSON.parse(d)));
        }).on('error', reject);
      });
      for (const v of kokoroRes) {
        kokoroVoices.push({ name: v.name, type: 'preset', engine: 'kokoro', language: v.language, gender: v.gender, description: v.language + ' ' + v.gender });
      }
    } catch(e) {
      // Kokoro not running
    }

    const currentVoice = activeSession ? activeSession.voice : 'nivesh';
    const currentEngine = activeSession ? activeSession.ttsEngine : 'qwen3';
    res.json({
      voices: [...qwen3Voices, ...kokoroVoices],
      current: currentVoice,
      currentEngine,
      engines: ['qwen3', 'kokoro'],
    });
  });

    app.post('/call-agent/config', (req, res) => {
    if (!activeSession) {
      return res.json({ error: 'No active session' });
    }

    const { systemPrompt, voice, maxTokens, model, ttsEngine } = req.body;
    if (systemPrompt !== undefined) activeSession.systemPrompt = systemPrompt;
    if (voice !== undefined) activeSession.voice = voice;
    if (maxTokens !== undefined) activeSession.maxTokens = maxTokens;
    if (model !== undefined) activeSession.llmModel = model;
    if (ttsEngine !== undefined) activeSession.ttsEngine = ttsEngine;

    broadcastSSE('config_update', { systemPrompt: !!systemPrompt, voice, maxTokens, model, ttsEngine });
    res.json({ updated: true, voice: activeSession.voice, model: activeSession.llmModel, ttsEngine: activeSession.ttsEngine });
  });

  console.log('[CallAgent] Routes mounted');
}

// Check TTS availability on startup
async function checkTTSHealth(host, port, label) {
  try {
    const res = await new Promise((resolve, reject) => {
      http.get(`http://${host}:${port}/health`, { timeout: 3000 }, resolve).on('error', reject);
    });
    let data = '';
    res.on('data', chunk => data += chunk);
    return new Promise((resolve) => {
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          console.log(`[CallAgent] ${label} health: model_ready=${parsed.model_ready}, voices=${parsed.voices || parsed.cached_voices?.length || 0}`);
          resolve(parsed.model_ready === true);
        } catch { resolve(false); }
      });
    });
  } catch {
    console.warn(`[CallAgent] ${label} not reachable (port ${port})`);
    return false;
  }
}

// Init check both TTS engines
checkTTSHealth(TTS_HOST, TTS_PORT, 'Qwen3-TTS');
checkTTSHealth(KOKORO_TTS_HOST, KOKORO_TTS_PORT, 'Kokoro-TTS');

module.exports = { mountCallAgentRoutes, handleCallAgentStream };
