/**
 * Kokoro TTS Server - Low latency local TTS
 * Uses kokoro-js (82M params, runs on CPU/WASM)
 * API compatible with Qwen3-TTS server for drop-in replacement
 *
 * Port: 7892
 * Endpoints:
 *   GET  /health  - Server status
 *   GET  /voices  - List available voices
 *   POST /tts     - Generate speech (streaming PCM or WAV)
 */
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { KokoroTTS, TextSplitterStream } from 'kokoro-js';

const PORT = 7892;
const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const SAMPLE_RATE = 24000;
const DEFAULT_VOICE = 'af_heart';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let tts = null;
let modelReady = false;
let voiceList = [];

// Language map based on voice prefix
const LANG_MAP = {
  a: 'American English',
  b: 'British English',
  e: 'Spanish',
  f: 'French',
  h: 'Hindi',
  i: 'Italian',
  j: 'Japanese',
  p: 'Portuguese',
  z: 'Chinese',
};

function getVoiceInfo(name) {
  const lang = LANG_MAP[name[0]] || 'Unknown';
  const gender = name[1] === 'f' ? 'Female' : 'Male';
  return { name, language: lang, gender, type: 'preset' };
}

// Read voice names from the voices directory
// (tts.list_voices() prints table to console but returns undefined!)
function readVoicesFromDisk() {
  const voicesDir = path.join(__dirname, 'node_modules', 'kokoro-js', 'voices');
  try {
    const files = fs.readdirSync(voicesDir);
    return files
      .filter(f => f.endsWith('.bin'))
      .map(f => f.replace('.bin', ''))
      .sort();
  } catch (err) {
    console.error(`[Kokoro] Could not read voices dir: ${err.message}`);
    return [];
  }
}

// Load model on startup
async function loadModel() {
  console.log(`[Kokoro] Loading model: ${MODEL_ID}`);
  const t0 = Date.now();
  tts = await KokoroTTS.from_pretrained(MODEL_ID, {
    dtype: 'q4',
  });
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  voiceList = readVoicesFromDisk();
  modelReady = true;
  console.log(`[Kokoro] Model loaded in ${elapsed}s, ${voiceList.length} voices available`);

  // Warm up with a short generation
  try {
    console.log('[Kokoro] Warming up...');
    const wt0 = Date.now();
    await tts.generate('Hello.', { voice: DEFAULT_VOICE });
    console.log(`[Kokoro] Warm-up done in ${Date.now() - wt0}ms`);
  } catch (err) {
    console.error(`[Kokoro] Warm-up failed: ${err.message}`);
  }
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => data += chunk);
    req.on('end', () => {
      try { resolve(JSON.parse(data)); }
      catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

// Convert Float32Array audio to 16-bit PCM Buffer
function float32ToPCM16(float32Array) {
  const buf = Buffer.alloc(float32Array.length * 2);
  for (let i = 0; i < float32Array.length; i++) {
    let s = Math.max(-1, Math.min(1, float32Array[i]));
    s = s < 0 ? s * 0x8000 : s * 0x7FFF;
    buf.writeInt16LE(Math.round(s), i * 2);
  }
  return buf;
}

// Create WAV header for PCM data
function wavHeader(pcmLength) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmLength, 40);
  return header;
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }

  // GET /health
  if (req.url === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      model_ready: modelReady,
      model: MODEL_ID,
      engine: 'kokoro-js',
      voices: voiceList.length,
      sample_rate: SAMPLE_RATE,
    }));
    return;
  }

  // GET /voices
  if (req.url === '/voices' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const voices = voiceList.map(getVoiceInfo);
    res.end(JSON.stringify(voices));
    return;
  }

  // POST /tts
  if (req.url === '/tts' && req.method === 'POST') {
    if (!modelReady) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Model not loaded yet' }));
      return;
    }

    const body = await parseBody(req);
    const text = body.text || '';
    const voice = body.voice || body.clone_voice || DEFAULT_VOICE;
    const stream = body.stream === true;
    const speed = body.speed || 1.0;

    if (!text) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing text parameter' }));
      return;
    }

    // Validate voice - fall back to default if unknown
    const useVoice = voiceList.includes(voice) ? voice : DEFAULT_VOICE;
    if (useVoice !== voice) {
      console.warn(`[Kokoro] Unknown voice "${voice}", using ${DEFAULT_VOICE}`);
    }

    console.log(`[Kokoro] TTS: voice=${useVoice}, stream=${stream}, len=${text.length}`);
    const t0 = Date.now();

    try {
      if (stream) {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'X-Sample-Rate': String(SAMPLE_RATE),
          'X-Channels': '1',
          'X-Bit-Depth': '16',
          'Transfer-Encoding': 'chunked',
        });

        const splitter = new TextSplitterStream();
        const audioStream = tts.stream(splitter, { voice: useVoice, speed });

        splitter.push(text);
        splitter.close();

        let ttfb = 0;
        for await (const { audio } of audioStream) {
          if (!ttfb) {
            ttfb = Date.now() - t0;
            console.log(`[Kokoro] TTFB: ${ttfb}ms`);
          }
          const pcm = float32ToPCM16(audio.audio);
          res.write(pcm);
        }

        const totalMs = Date.now() - t0;
        console.log(`[Kokoro] Stream done: ${totalMs}ms total, ${ttfb}ms TTFB`);
        res.end();
      } else {
        const audio = await tts.generate(text, { voice: useVoice, speed });
        const ttfb = Date.now() - t0;
        const pcm = float32ToPCM16(audio.audio);
        const header = wavHeader(pcm.length);
        const totalMs = Date.now() - t0;
        console.log(`[Kokoro] Generated: ${ttfb}ms TTFB, ${totalMs}ms total, ${(pcm.length / SAMPLE_RATE / 2).toFixed(1)}s audio`);

        res.writeHead(200, {
          'Content-Type': 'audio/wav',
          'Content-Length': String(header.length + pcm.length),
          'X-TTFB-Ms': String(ttfb),
        });
        res.write(header);
        res.end(pcm);
      }
    } catch (err) {
      console.error(`[Kokoro] TTS error: ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
      }
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[Kokoro] TTS server listening on http://127.0.0.1:${PORT}`);
});

loadModel().catch(err => {
  console.error(`[Kokoro] Failed to load model: ${err.message}`);
  console.error(err.stack);
});
