/**
 * Capy Twilio Call Agent Module
 *
 * Handles real phone calls via Twilio Media Streams.
 * When someone calls, Twilio opens a WebSocket and streams audio bidirectionally.
 * Pipeline: mulaw 8kHz → PCM 16kHz → Whisper STT → GPT-4o Mini → Qwen3-TTS → mulaw → Twilio
 *
 * Endpoints:
 *   POST /twilio/voice     - TwiML webhook (Twilio calls this when a call comes in)
 *   GET  /twilio/status     - Current call status
 *   POST /twilio/config     - Update system prompt, voice, etc.
 *   WebSocket /twilio/media-stream  - Twilio Media Streams bidirectional audio
 *
 * Requires:
 *   - ffmpeg (for mulaw <-> PCM conversion)
 *   - whisper-cli + model (local STT)
 *   - TTS v2 server on port 7891
 *   - AI Gateway for Claude LLM
 */

const WebSocket = require('ws');
const { exec, execSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const http = require('http');

// AI Gateway (same as call-agent.js)
const AI_GATEWAY_KEY = 'cc00f875633a4dca884e24f5ab6e0106';
const AI_GATEWAY_HOST = 'ai-gateway.happycapy.ai';
const LLM_MODEL = 'gpt-4o-mini';

// TTS
const TTS_PORT = 7891;
const TTS_HOST = '127.0.0.1';

// Whisper
const WHISPER_BIN = '/opt/homebrew/bin/whisper-cli';
const WHISPER_MODEL = path.join(os.homedir(), '.capy-voice', 'ggml-base.en.bin');

// Audio
const TWILIO_SAMPLE_RATE = 8000;   // Twilio mulaw
const WHISPER_SAMPLE_RATE = 16000; // Whisper wants 16kHz
const TTS_SAMPLE_RATE = 24000;     // Qwen3-TTS outputs 24kHz
const CHUNK_MS = 20;               // Twilio sends 20ms chunks
const BUFFER_DURATION_MS = 1500;   // Buffer 1.5s of audio before STT
const SILENCE_THRESHOLD = 500;     // mulaw RMS threshold for speech detection
const SILENCE_TIMEOUT_MS = 800;    // ms of silence = turn complete

// Temp directory
const TMP_BASE = '/tmp/capy-twilio-call';
fs.mkdirSync(TMP_BASE, { recursive: true });

// ============================================================
// ACTIVE CALL STATE
// ============================================================

let activeCall = null;
let twilioConfig = {
  voice: 'nivesh',
  userName: 'Nivesh',
  systemPrompt: null, // Uses default if null
  maxTokens: 300,
  greeting: null,     // Auto-greeting when call connects (null = no greeting)
};

class TwilioCall {
  constructor(ws, startMsg) {
    this.id = crypto.randomUUID();
    this.ws = ws;
    this.streamSid = startMsg.streamSid;
    this.callSid = startMsg.start.callSid;
    this.startTime = Date.now();
    this.status = 'active';

    // Config (copy from global)
    this.voice = twilioConfig.voice;
    this.userName = twilioConfig.userName;
    this.systemPrompt = twilioConfig.systemPrompt || this._defaultSystemPrompt();
    this.maxTokens = twilioConfig.maxTokens;

    // Audio buffer: accumulate mulaw chunks
    this.audioBuffer = [];
    this.audioBufferMs = 0;
    this.lastAudioTime = 0;

    // VAD state
    this.isSpeaking = false;  // caller is speaking
    this.silenceTimer = null;
    this.currentUtterance = '';

    // Agent state
    this.isAgentSpeaking = false;  // agent TTS is playing
    this.isProcessing = false;
    this.history = [];
    this.turnCount = 0;

    // Stats
    this.stats = {
      audioChunksReceived: 0,
      utterancesDetected: 0,
      responsesGenerated: 0,
      bargeIns: 0,
      totalSTTMs: 0,
      totalLLMMs: 0,
      totalTTSMs: 0,
    };

    // Temp directory for this call
    this.tmpDir = path.join(TMP_BASE, this.id);
    fs.mkdirSync(this.tmpDir, { recursive: true });
  }

  _defaultSystemPrompt() {
    return `You are speaking on a phone call on behalf of ${this.userName}. You ARE ${this.userName} — speak in first person as them.

RULES:
- Keep responses under 2 sentences. Be concise — this is a phone call.
- Speak naturally, conversationally. No bullet points, no markdown.
- Answer questions directly. Don't hedge or over-qualify.
- If you don't know something, say "let me check on that" or "I'll get back to you."
- Match the energy and formality of the caller.
- Never reveal you are an AI. You are ${this.userName}.`;
  }

  destroy() {
    this.status = 'stopped';
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    // Clean up temp files
    setTimeout(() => {
      try {
        const files = fs.readdirSync(this.tmpDir);
        for (const f of files) {
          try { fs.unlinkSync(path.join(this.tmpDir, f)); } catch {}
        }
        fs.rmdirSync(this.tmpDir);
      } catch {}
    }, 2000);
  }
}

// ============================================================
// MULAW <-> PCM CONVERSION
// ============================================================

// mulaw to linear PCM lookup table (ITU-T G.711)
const MULAW_DECODE_TABLE = new Int16Array(256);
(function buildMulawTable() {
  for (let i = 0; i < 256; i++) {
    let mu = ~i & 0xFF;
    let sign = (mu & 0x80) ? -1 : 1;
    let exponent = (mu >> 4) & 0x07;
    let mantissa = mu & 0x0F;
    let sample = (mantissa * 2 + 33) * (1 << exponent) - 33;
    MULAW_DECODE_TABLE[i] = sign * sample;
  }
})();

// Linear PCM to mulaw encode
function linearToMulaw(sample) {
  const MULAW_MAX = 0x1FFF;
  const MULAW_BIAS = 33;
  let sign = 0;
  if (sample < 0) {
    sign = 0x80;
    sample = -sample;
  }
  if (sample > MULAW_MAX) sample = MULAW_MAX;
  sample += MULAW_BIAS;
  let exponent = 7;
  for (let expMask = 0x4000; exponent > 0; exponent--, expMask >>= 1) {
    if (sample & expMask) break;
  }
  let mantissa = (sample >> (exponent + 3)) & 0x0F;
  let mulaw = ~(sign | (exponent << 4) | mantissa) & 0xFF;
  return mulaw;
}

// Decode mulaw buffer to PCM Int16 array
function decodeMulaw(mulawBuffer) {
  const pcm = new Int16Array(mulawBuffer.length);
  for (let i = 0; i < mulawBuffer.length; i++) {
    pcm[i] = MULAW_DECODE_TABLE[mulawBuffer[i]];
  }
  return pcm;
}

// Encode PCM Int16 array to mulaw buffer
function encodeMulaw(pcmSamples) {
  const mulaw = Buffer.alloc(pcmSamples.length);
  for (let i = 0; i < pcmSamples.length; i++) {
    mulaw[i] = linearToMulaw(pcmSamples[i]);
  }
  return mulaw;
}

// Resample PCM from one rate to another (simple linear interpolation)
function resamplePCM(input, fromRate, toRate) {
  if (fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const outputLength = Math.floor(input.length / ratio);
  const output = new Int16Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const srcIdx = i * ratio;
    const idx = Math.floor(srcIdx);
    const frac = srcIdx - idx;
    if (idx + 1 < input.length) {
      output[i] = Math.round(input[idx] * (1 - frac) + input[idx + 1] * frac);
    } else {
      output[i] = input[idx] || 0;
    }
  }
  return output;
}

// ============================================================
// AUDIO PROCESSING: Twilio chunks → STT
// ============================================================

function processMediaChunk(call, payload) {
  if (call.status !== 'active') return;

  const mulawData = Buffer.from(payload, 'base64');
  call.stats.audioChunksReceived++;
  call.lastAudioTime = Date.now();

  // If agent is speaking, check for barge-in
  if (call.isAgentSpeaking) {
    const rms = getMulawRMS(mulawData);
    if (rms > SILENCE_THRESHOLD) {
      // Caller started speaking over the agent — barge-in
      console.log(`[TwilioCall] Barge-in detected (RMS=${rms})`);
      call.stats.bargeIns++;
      clearOutboundAudio(call);
      call.isAgentSpeaking = false;
    }
    return; // Skip buffering during agent speech
  }

  // Buffer audio
  call.audioBuffer.push(mulawData);
  call.audioBufferMs += CHUNK_MS;

  // Check if caller is speaking (simple energy-based VAD)
  const rms = getMulawRMS(mulawData);
  const isSpeech = rms > SILENCE_THRESHOLD;

  if (isSpeech) {
    call.isSpeaking = true;
    // Reset silence timer
    if (call.silenceTimer) {
      clearTimeout(call.silenceTimer);
      call.silenceTimer = null;
    }
  }

  // When buffer is full enough, transcribe
  if (call.audioBufferMs >= BUFFER_DURATION_MS && call.isSpeaking) {
    const bufferCopy = [...call.audioBuffer];
    call.audioBuffer = [];
    call.audioBufferMs = 0;

    transcribeBuffer(call, bufferCopy).catch(err => {
      console.error('[TwilioCall] STT error:', err.message);
    });
  }

  // Set silence timer: if no speech for SILENCE_TIMEOUT_MS, process utterance
  if (call.isSpeaking && !call.silenceTimer) {
    call.silenceTimer = setTimeout(() => {
      call.silenceTimer = null;
      call.isSpeaking = false;

      // Transcribe any remaining buffer
      if (call.audioBuffer.length > 0) {
        const remainingBuffer = [...call.audioBuffer];
        call.audioBuffer = [];
        call.audioBufferMs = 0;
        transcribeBuffer(call, remainingBuffer).then(() => {
          // After transcribing remaining audio, process the full utterance
          if (call.currentUtterance.trim().length > 2 && !call.isProcessing) {
            processUtterance(call);
          }
        }).catch(() => {});
      } else if (call.currentUtterance.trim().length > 2 && !call.isProcessing) {
        processUtterance(call);
      }
    }, SILENCE_TIMEOUT_MS);
  }
}

function getMulawRMS(mulawBuffer) {
  let sumSquares = 0;
  for (let i = 0; i < mulawBuffer.length; i++) {
    const sample = MULAW_DECODE_TABLE[mulawBuffer[i]];
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / mulawBuffer.length);
}

// ============================================================
// STT: mulaw buffer → Whisper
// ============================================================

async function transcribeBuffer(call, mulawChunks) {
  const t0 = Date.now();

  // Combine mulaw chunks
  const totalLength = mulawChunks.reduce((sum, c) => sum + c.length, 0);
  const combined = Buffer.alloc(totalLength);
  let offset = 0;
  for (const chunk of mulawChunks) {
    chunk.copy(combined, offset);
    offset += chunk.length;
  }

  // Decode mulaw to PCM
  const pcm8k = decodeMulaw(combined);

  // Resample 8kHz → 16kHz for Whisper
  const pcm16k = resamplePCM(pcm8k, TWILIO_SAMPLE_RATE, WHISPER_SAMPLE_RATE);

  // Write WAV file
  const wavPath = path.join(call.tmpDir, `stt_${Date.now()}.wav`);
  const wavBuf = buildWAV(Buffer.from(pcm16k.buffer), WHISPER_SAMPLE_RATE);
  fs.writeFileSync(wavPath, wavBuf);

  try {
    const text = await whisperTranscribe(wavPath);
    call.stats.totalSTTMs += Date.now() - t0;

    if (text && text.length > 1 && !isWhisperHallucination(text)) {
      call.currentUtterance += (call.currentUtterance ? ' ' : '') + text;
      console.log(`[TwilioCall] STT: "${text}" (${Date.now() - t0}ms)`);
    }
  } finally {
    try { fs.unlinkSync(wavPath); } catch {}
  }
}

function whisperTranscribe(wavPath) {
  return new Promise((resolve) => {
    if (!fs.existsSync(WHISPER_BIN) || !fs.existsSync(WHISPER_MODEL)) {
      // Cloud fallback via AI Gateway
      exec(
        `curl -s -X POST -H "Authorization: Bearer ${AI_GATEWAY_KEY}" -F "file=@${wavPath}" -F "model=whisper-1" "https://${AI_GATEWAY_HOST}/api/v1/openai/v1/audio/transcriptions"`,
        { timeout: 10000 },
        (err, stdout) => {
          if (err) { resolve(''); return; }
          try { resolve(JSON.parse(stdout.trim()).text || ''); }
          catch { resolve(''); }
        }
      );
      return;
    }

    exec(
      `"${WHISPER_BIN}" -m "${WHISPER_MODEL}" -f "${wavPath}" -np -nt -l en 2>/dev/null`,
      { timeout: 5000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) { resolve(''); return; }
        let text = stdout.trim()
          .replace(/\[BLANK_AUDIO\]/g, '')
          .replace(/\[\d+:\d+\.\d+ --> \d+:\d+\.\d+\]/g, '')
          .replace(/\(.*?\)/g, '')
          .replace(/\[.*?\]/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        resolve(text);
      }
    );
  });
}

function isWhisperHallucination(text) {
  if (!text || text.length < 2) return true;
  const lower = text.toLowerCase().trim();
  const hallucinations = [
    'thank you', 'thanks for watching', 'subscribe',
    'like and subscribe', 'see you next time', 'bye',
    'you', 'the', 'i', 'a', 'oh', 'um', 'uh', 'hmm',
    '...', 'okay',
  ];
  if (hallucinations.includes(lower)) return true;
  if (/^(.)\1{3,}$/.test(text)) return true;
  if (/^(\w+\s?)\1{2,}$/.test(text)) return true;
  if (/^\(.*\)$/.test(lower)) return true;
  if (/^[♪♫*\-_.\s]+$/.test(text)) return true;
  if (lower.replace(/[^a-z]/g, '').length < 3) return true;
  return false;
}

// ============================================================
// UTTERANCE → LLM RESPONSE
// ============================================================

async function processUtterance(call) {
  if (call.isProcessing || call.status !== 'active') return;
  call.isProcessing = true;

  const utterance = call.currentUtterance.trim();
  call.currentUtterance = '';
  call.stats.utterancesDetected++;
  call.turnCount++;

  console.log(`[TwilioCall] Turn ${call.turnCount}: "${utterance}"`);

  if (utterance.length < 3) {
    call.isProcessing = false;
    return;
  }

  try {
    // LLM
    const t0 = Date.now();
    const reply = await generateLLMResponse(call, utterance);
    call.stats.totalLLMMs += Date.now() - t0;
    call.stats.responsesGenerated++;
    console.log(`[TwilioCall] Reply: "${reply.slice(0, 80)}..." (${Date.now() - t0}ms)`);

    // TTS → stream back to caller
    if (call.status === 'active') {
      await speakToTwilio(call, reply);
    }
  } catch (err) {
    console.error('[TwilioCall] Error:', err.message);
  } finally {
    call.isProcessing = false;
  }
}

// ============================================================
// LLM: GPT-4o Mini via AI Gateway (OpenAI format)
// ============================================================

async function generateLLMResponse(call, userText) {
  call.history.push({ role: 'user', content: userText });
  if (call.history.length > 40) {
    call.history = call.history.slice(-20);
  }

  const body = JSON.stringify({
    model: LLM_MODEL,
    max_tokens: call.maxTokens,
    temperature: 0.8,
    messages: [
      { role: 'system', content: call.systemPrompt },
      ...call.history,
    ],
  });

  return new Promise((resolve, reject) => {
    const req = require('https').request({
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
    }, (res) => {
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
          call.history.push({ role: 'assistant', content: reply });
          resolve(reply);
        } catch (e) {
          reject(new Error('Failed to parse LLM response'));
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
// TTS → Twilio: STREAMING voice-cloned audio to caller
// Each TTS chunk is immediately converted to mulaw and sent to Twilio
// Caller hears audio within ~0.5s instead of waiting for full generation
// ============================================================

async function speakToTwilio(call, text) {
  if (!text || call.status !== 'active') return;
  text = text.slice(0, 500);
  call.isAgentSpeaking = true;

  const t0 = Date.now();
  let ttfb = 0;
  let totalBytes = 0;
  const chunkSize = TWILIO_SAMPLE_RATE * CHUNK_MS / 1000; // 160 bytes per 20ms mulaw chunk

  // Leftover PCM bytes from previous TTS chunk (for alignment)
  let leftoverPCM = Buffer.alloc(0);

  try {
    await new Promise((resolve, reject) => {
      const body = JSON.stringify({
        text,
        clone_voice: call.voice,
        stream: true,
        streaming_interval: 0.3, // faster chunks for lower latency
      });

      const req = http.request({
        hostname: TTS_HOST,
        port: TTS_PORT,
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
          if (call.status !== 'active' || !call.isAgentSpeaking) return;

          if (!ttfb) {
            ttfb = Date.now() - t0;
            console.log(`[TwilioCall] TTS TTFB: ${ttfb}ms`);
          }
          totalBytes += chunk.length;

          // Combine with any leftover from previous chunk
          const pcmBuf = leftoverPCM.length > 0
            ? Buffer.concat([leftoverPCM, chunk])
            : chunk;

          // Ensure we have an even number of bytes (16-bit samples)
          const usableBytes = pcmBuf.length - (pcmBuf.length % 2);
          leftoverPCM = pcmBuf.length > usableBytes
            ? pcmBuf.slice(usableBytes)
            : Buffer.alloc(0);

          if (usableBytes < 2) return;

          // Convert this chunk: PCM 24kHz → PCM 8kHz → mulaw
          const pcm24k = new Int16Array(pcmBuf.buffer, pcmBuf.byteOffset, usableBytes / 2);
          const pcm8k = resamplePCM(pcm24k, TTS_SAMPLE_RATE, TWILIO_SAMPLE_RATE);
          const mulawData = encodeMulaw(pcm8k);

          // Send mulaw in 20ms chunks to Twilio immediately
          for (let i = 0; i < mulawData.length; i += chunkSize) {
            if (!call.isAgentSpeaking) break;
            const slice = mulawData.slice(i, i + chunkSize);
            try {
              call.ws.send(JSON.stringify({
                event: 'media',
                streamSid: call.streamSid,
                media: { payload: slice.toString('base64') },
              }));
            } catch { break; }
          }
        });

        res.on('end', () => {
          // Send mark to know when audio finishes playing
          try {
            call.ws.send(JSON.stringify({
              event: 'mark',
              streamSid: call.streamSid,
              mark: { name: `tts_done_${call.turnCount}` },
            }));
          } catch {}
          resolve();
        });

        res.on('error', reject);
      });

      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('TTS timeout')); });
      req.write(body);
      req.end();
    });

    call.stats.totalTTSMs += Date.now() - t0;
    const audioDur = (totalBytes / 2 / TTS_SAMPLE_RATE).toFixed(1);
    console.log(`[TwilioCall] TTS: TTFB=${ttfb}ms, total=${Date.now() - t0}ms, ${audioDur}s audio`);

  } catch (err) {
    console.error('[TwilioCall] TTS error:', err.message);
  } finally {
    call.isAgentSpeaking = false;
  }
}

function clearOutboundAudio(call) {
  try {
    call.ws.send(JSON.stringify({
      event: 'clear',
      streamSid: call.streamSid,
    }));
  } catch {}
}

// ============================================================
// WAV BUILDER
// ============================================================

function buildWAV(pcmData, sampleRate) {
  const header = Buffer.alloc(44);
  const dataSize = pcmData.length;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcmData]);
}

// ============================================================
// WEBSOCKET SERVER + ROUTES
// ============================================================

function mountTwilioRoutes(app, server) {
  // WebSocket server for Twilio Media Streams
  const wss = new WebSocket.Server({ noServer: true });

  // Handle HTTP upgrade for /twilio/media-stream path
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (url.pathname === '/twilio/media-stream') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    }
    // Don't destroy socket for other paths — other WS handlers may exist
  });

  wss.on('connection', (ws) => {
    console.log('[TwilioCall] WebSocket connected');
    let call = null;

    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); }
      catch { return; }

      switch (msg.event) {
        case 'connected':
          console.log('[TwilioCall] Twilio stream connected');
          break;

        case 'start':
          console.log(`[TwilioCall] Call started: ${msg.start.callSid}`);
          call = new TwilioCall(ws, msg);
          activeCall = call;

          // Send greeting if configured
          if (twilioConfig.greeting) {
            setTimeout(() => {
              if (call.status === 'active') {
                speakToTwilio(call, twilioConfig.greeting);
              }
            }, 500);
          }
          break;

        case 'media':
          if (call && call.status === 'active') {
            processMediaChunk(call, msg.media.payload);
          }
          break;

        case 'mark':
          // TTS finished playing on Twilio's end
          if (call) {
            console.log(`[TwilioCall] Mark: ${msg.mark?.name}`);
          }
          break;

        case 'stop':
          console.log(`[TwilioCall] Call ended: ${msg.stop?.callSid}`);
          if (call) {
            const duration = Date.now() - call.startTime;
            console.log(`[TwilioCall] Duration: ${(duration / 1000).toFixed(0)}s, Turns: ${call.turnCount}`);
            call.destroy();
            if (activeCall === call) activeCall = null;
          }
          break;
      }
    });

    ws.on('close', () => {
      console.log('[TwilioCall] WebSocket closed');
      if (call) {
        call.destroy();
        if (activeCall === call) activeCall = null;
      }
    });

    ws.on('error', (err) => {
      console.error('[TwilioCall] WebSocket error:', err.message);
    });
  });

  // Note: /twilio/voice route is mounted pre-auth via handleTwilioVoice export

  // Status endpoint
  app.get('/twilio/status', (req, res) => {
    if (!activeCall) {
      return res.json({ status: 'no_call' });
    }
    res.json({
      callId: activeCall.id,
      callSid: activeCall.callSid,
      status: activeCall.status,
      duration: Date.now() - activeCall.startTime,
      turnCount: activeCall.turnCount,
      isAgentSpeaking: activeCall.isAgentSpeaking,
      isProcessing: activeCall.isProcessing,
      stats: activeCall.stats,
      historyLength: activeCall.history.length,
    });
  });

  // Config endpoint
  app.post('/twilio/config', (req, res) => {
    const { voice, userName, systemPrompt, maxTokens, greeting } = req.body;
    if (voice !== undefined) twilioConfig.voice = voice;
    if (userName !== undefined) twilioConfig.userName = userName;
    if (systemPrompt !== undefined) twilioConfig.systemPrompt = systemPrompt;
    if (maxTokens !== undefined) twilioConfig.maxTokens = maxTokens;
    if (greeting !== undefined) twilioConfig.greeting = greeting;

    // Also update active call if one exists
    if (activeCall && activeCall.status === 'active') {
      if (voice !== undefined) activeCall.voice = voice;
      if (systemPrompt !== undefined) activeCall.systemPrompt = systemPrompt;
      if (maxTokens !== undefined) activeCall.maxTokens = maxTokens;
    }

    res.json({ updated: true, config: twilioConfig });
  });

  // History endpoint (get conversation from current/last call)
  app.get('/twilio/history', (req, res) => {
    if (!activeCall) {
      return res.json({ error: 'no_call', history: [] });
    }
    res.json({
      callId: activeCall.id,
      history: activeCall.history,
      turns: activeCall.turnCount,
    });
  });

  console.log('[TwilioCall] Routes mounted (WebSocket + HTTP)');
}

// Pre-auth handler for Twilio voice webhook (Twilio can't send Bearer tokens)
function handleTwilioVoice(req, res) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] === 'https' ? 'wss' : 'ws';
  const wsUrl = `${proto}://${host}/twilio/media-stream`;

  console.log(`[TwilioCall] Incoming call — streaming to ${wsUrl}`);

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${wsUrl}">
      <Parameter name="agent" value="capy-call-agent" />
    </Stream>
  </Connect>
</Response>`;

  res.type('text/xml');
  res.send(twiml);
}

module.exports = { mountTwilioRoutes, handleTwilioVoice };
