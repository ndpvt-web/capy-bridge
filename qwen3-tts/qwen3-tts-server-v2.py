#!/usr/bin/env python3 -u
"""
Qwen3-TTS MLX Server v2 — ICL Prefix Caching + Streaming

Reduces voice cloning TTFB from ~6.5s to ~500ms by pre-computing
reference audio codec tokens and embeddings at enrollment time.

Endpoints:
  GET  /health         - Server health check
  POST /tts            - Generate speech (WAV or streaming PCM)
  POST /tts/clone      - Generate speech with voice cloning (legacy compat)
  POST /voice/enroll   - Enroll a new voice from audio file
  POST /voice/cache    - Re-cache a voice (after re-enrollment)
  GET  /voices         - List enrolled voices with cache status
"""

import os
import sys
import json
import time
import shutil
import gc
import wave
import struct
import io
import subprocess
import threading
import types
from http.server import HTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse
import warnings

os.environ["TOKENIZERS_PARALLELISM"] = "false"
os.environ["PYTHONUNBUFFERED"] = "1"
warnings.filterwarnings("ignore", category=UserWarning)
warnings.filterwarnings("ignore", category=FutureWarning)

# Force unbuffered output
import functools
print = functools.partial(print, flush=True)

# Paths
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MODELS_DIR = os.path.join(BASE_DIR, "models")
VOICES_DIR = os.path.join(BASE_DIR, "voices")
TMP_DIR = os.path.join(BASE_DIR, "tmp_tts")
os.makedirs(TMP_DIR, exist_ok=True)
os.makedirs(VOICES_DIR, exist_ok=True)

# Model config
MODEL_FOLDER = "Qwen3-TTS-12Hz-0.6B-Base-8bit"
SAMPLE_RATE = 24000
PORT = 7891

# Global state
model = None
model_loading = False
model_ready = False
load_time = 0
gen_count = 0
gen_lock = threading.Lock()

# === ICL Prefix Caching ===
voice_caches = {}           # name -> cached voice data dict
_active_voice_cache = None  # Set before model.generate(), read by patched method
_original_prepare_icl = None


def get_model_path():
    full_path = os.path.join(MODELS_DIR, MODEL_FOLDER)
    if not os.path.exists(full_path):
        return None
    snapshots_dir = os.path.join(full_path, "snapshots")
    if os.path.exists(snapshots_dir):
        subfolders = [f for f in os.listdir(snapshots_dir) if not f.startswith('.')]
        if subfolders:
            return os.path.join(snapshots_dir, subfolders[0])
    return full_path


# ──────────────────────────────────────────────
# Voice Cache: pre-compute reference embeddings
# ──────────────────────────────────────────────

def build_voice_cache(mdl, ref_audio_path, ref_text, language="auto"):
    """Pre-compute all reference-audio-dependent data for ICL generation.

    This replicates the expensive parts of _prepare_icl_generation_inputs()
    that only depend on the reference audio/text. The result is cached and
    reused for every generation request with this voice.

    Typical time: ~6s (one-time) vs ~20ms per request after caching.
    """
    import mlx.core as mx
    import numpy as np
    import soundfile as sf

    t0 = time.time()

    # Load and prepare audio
    audio_data, sr = sf.read(ref_audio_path)
    if len(audio_data.shape) > 1:
        audio_data = audio_data.mean(axis=1)  # mono

    # Resample to 24kHz if needed
    if sr != SAMPLE_RATE:
        ratio = SAMPLE_RATE / sr
        n_samples = int(len(audio_data) * ratio)
        indices = np.arange(n_samples) / ratio
        indices = np.clip(indices, 0, len(audio_data) - 1).astype(int)
        audio_data = audio_data[indices]

    ref_audio = mx.array(audio_data, dtype=mx.float32)
    main_config = mdl.config
    config = mdl.config.talker_config

    # 1. Encode reference audio -> ref_codes [1, 16, ref_time]
    #    THIS IS THE MAIN BOTTLENECK (~5-6 seconds)
    audio_for_spk = ref_audio
    audio_3d = ref_audio[None, None, :]
    ref_codes = mdl.speech_tokenizer.encode(audio_3d)
    mx.eval(ref_codes)
    encode_time = time.time() - t0

    # 2. Tokenize reference text
    ref_chat = f"<|im_start|>assistant\n{ref_text}<|im_end|>\n"
    ref_ids = mx.array(mdl.tokenizer.encode(ref_chat))[None, :]
    ref_text_ids = ref_ids[:, 3:-2]

    # 3. TTS special token embeddings (on main config, not talker_config)
    tts_tokens = mx.array([
        [main_config.tts_bos_token_id, main_config.tts_eos_token_id, main_config.tts_pad_token_id]
    ])
    tts_embeds = mdl.talker.text_projection(
        mdl.talker.get_text_embeddings()(tts_tokens)
    )
    tts_bos_embed = tts_embeds[:, 0:1, :]
    tts_eos_embed = tts_embeds[:, 1:2, :]
    tts_pad_embed = tts_embeds[:, 2:3, :]

    # 4. Reference text embedding (projected)
    ref_text_embed = mdl.talker.text_projection(
        mdl.talker.get_text_embeddings()(ref_text_ids)
    )

    # 5. Codec embeddings from ref_codes (sum of all codebook embeddings)
    first_cb_codes = ref_codes[:, 0, :]
    ref_codec_embed = mdl.talker.get_input_embeddings()(first_cb_codes)
    for i in range(config.num_code_groups - 1):
        cb_codes = ref_codes[:, i + 1, :]
        ref_codec_embed = (
            ref_codec_embed
            + mdl.talker.code_predictor.codec_embedding[i](cb_codes)
        )

    codec_bos_embed = mdl.talker.get_input_embeddings()(
        mx.array([[config.codec_bos_id]])
    )
    codec_embed_icl = mx.concatenate([codec_bos_embed, ref_codec_embed], axis=1)
    codec_lens = codec_embed_icl.shape[1]

    # 6. Codec with text pad overlay
    codec_with_text_pad = codec_embed_icl + mx.broadcast_to(
        tts_pad_embed, (1, codec_lens, tts_pad_embed.shape[-1])
    )

    # 7. Codec pad embed
    codec_pad_embed = mdl.talker.get_input_embeddings()(
        mx.array([[config.codec_pad_id]])
    )

    # 8. Speaker embedding (ICL still uses x-vector)
    speaker_embed = None
    if mdl.speaker_encoder is not None:
        speaker_embed = mdl.extract_speaker_embedding(audio_for_spk)

    # 9. Codec prefix (think/nothink + speaker + pad + bos)
    language_id = None
    if language.lower() != "auto" and hasattr(config, 'codec_language_id') and config.codec_language_id:
        if language.lower() in config.codec_language_id:
            language_id = config.codec_language_id[language.lower()]

    if language_id is None:
        codec_prefill = [
            config.codec_nothink_id,
            config.codec_think_bos_id,
            config.codec_think_eos_id,
        ]
    else:
        codec_prefill = [
            config.codec_think_id,
            config.codec_think_bos_id,
            language_id,
            config.codec_think_eos_id,
        ]

    codec_prefix_embed = mdl.talker.get_input_embeddings()(
        mx.array([codec_prefill])
    )
    codec_prefix_suffix = mdl.talker.get_input_embeddings()(
        mx.array([[config.codec_pad_id, config.codec_bos_id]])
    )

    if speaker_embed is not None:
        codec_prefix_embed = mx.concatenate([
            codec_prefix_embed,
            speaker_embed.reshape(1, 1, -1),
            codec_prefix_suffix,
        ], axis=1)
    else:
        codec_prefix_embed = mx.concatenate(
            [codec_prefix_embed, codec_prefix_suffix], axis=1
        )

    # 10. Combined prefix
    pad_count = codec_prefix_embed.shape[1] - 2
    pad_embeds = mx.broadcast_to(
        tts_pad_embed, (1, pad_count, tts_pad_embed.shape[-1])
    )
    combined_prefix = mx.concatenate([pad_embeds, tts_bos_embed], axis=1)
    combined_prefix = combined_prefix + codec_prefix_embed[:, :-1, :]

    # Evaluate everything to ensure data is materialized
    mx.eval(
        ref_text_embed, tts_eos_embed, tts_pad_embed,
        codec_with_text_pad, codec_pad_embed, combined_prefix, ref_codes,
    )

    total_time = time.time() - t0
    print(f"[TTS] Voice cache built: encode={encode_time:.1f}s total={total_time:.1f}s "
          f"ref_codes={ref_codes.shape}")

    return {
        "ref_codes": ref_codes,
        "ref_text_embed": ref_text_embed,
        "tts_eos_embed": tts_eos_embed,
        "tts_pad_embed": tts_pad_embed,
        "codec_with_text_pad": codec_with_text_pad,
        "codec_pad_embed": codec_pad_embed,
        "combined_prefix": combined_prefix,
        "encode_time": encode_time,
        "total_time": total_time,
    }


def build_inputs_from_cache(mdl, cache, text):
    """Build generation inputs from cached voice data.

    Only recomputes the text-dependent parts (~20ms vs ~6500ms original).
    Returns the same 4-tuple as _prepare_icl_generation_inputs().
    """
    import mlx.core as mx

    # 1. Tokenize target text
    target_chat = (
        f"<|im_start|>assistant\n{text}<|im_end|>\n<|im_start|>assistant\n"
    )
    target_ids = mx.array(mdl.tokenizer.encode(target_chat))[None, :]
    text_ids = target_ids[:, 3:-5]

    # 2. Target text embedding (the main per-request computation)
    target_text_embed = mdl.talker.text_projection(
        mdl.talker.get_text_embeddings()(text_ids)
    )

    # 3. Combined text: cached_ref_text_embed + target_text_embed + eos
    text_embed = mx.concatenate([
        cache["ref_text_embed"],
        target_text_embed,
        cache["tts_eos_embed"],
    ], axis=1)
    text_lens = text_embed.shape[1]

    # 4. Text with codec pad overlay
    text_with_codec_pad = text_embed + mx.broadcast_to(
        cache["codec_pad_embed"],
        (1, text_lens, cache["codec_pad_embed"].shape[-1]),
    )

    # 5. ICL input: text + cached codec
    icl_input_embed = mx.concatenate(
        [text_with_codec_pad, cache["codec_with_text_pad"]], axis=1
    )

    # 6. Role embed (always <|im_start|>assistant\n = first 3 tokens)
    role_embed = mdl.talker.text_projection(
        mdl.talker.get_text_embeddings()(target_ids[:, :3])
    )

    # 7. Full input_embeds: role + cached_prefix + icl_embed
    input_embeds = mx.concatenate(
        [role_embed, cache["combined_prefix"], icl_input_embed], axis=1
    )

    trailing_text_hidden = cache["tts_pad_embed"]

    return input_embeds, trailing_text_hidden, cache["tts_pad_embed"], cache["ref_codes"]


def patch_model_for_caching(mdl):
    """Monkey-patch _prepare_icl_generation_inputs to use cache when available."""
    global _original_prepare_icl

    _original_prepare_icl = mdl._prepare_icl_generation_inputs

    def patched_prepare(text, ref_audio, ref_text, language="auto"):
        global _active_voice_cache
        if _active_voice_cache is not None:
            t0 = time.time()
            result = build_inputs_from_cache(mdl, _active_voice_cache, text)
            elapsed_ms = (time.time() - t0) * 1000
            print(f"[TTS] CACHE HIT - input prep: {elapsed_ms:.0f}ms")
            return result
        print("[TTS] Cache miss - using original path")
        return _original_prepare_icl(text, ref_audio, ref_text, language)

    mdl._prepare_icl_generation_inputs = patched_prepare


def cache_all_enrolled_voices(mdl):
    """Pre-cache all enrolled voices at startup."""
    for f in sorted(os.listdir(VOICES_DIR)):
        if not f.endswith(".wav"):
            continue
        name = f[:-4]
        wav_path = os.path.join(VOICES_DIR, f"{name}.wav")
        txt_path = os.path.join(VOICES_DIR, f"{name}.txt")
        ref_text = "."
        if os.path.exists(txt_path):
            with open(txt_path, 'r') as tf:
                ref_text = tf.read().strip()

        print(f"[TTS] Pre-caching voice '{name}'...")
        try:
            voice_caches[name] = build_voice_cache(mdl, wav_path, ref_text)
        except Exception as e:
            print(f"[TTS] WARN: Failed to cache '{name}': {e}")
            import traceback
            traceback.print_exc()


# ──────────────────────────────────────
# Audio helpers
# ──────────────────────────────────────

def convert_to_wav(input_path):
    """Convert any audio to 24kHz mono WAV using ffmpeg."""
    out_path = os.path.join(TMP_DIR, f"convert_{int(time.time()*1000)}.wav")
    cmd = [
        "ffmpeg", "-y", "-v", "error", "-i", input_path,
        "-ar", str(SAMPLE_RATE), "-ac", "1", "-c:a", "pcm_s16le", out_path,
    ]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    return out_path


def mx_audio_to_wav_bytes(audio_mx, sample_rate=SAMPLE_RATE):
    """Convert mlx audio array to WAV bytes in memory."""
    import numpy as np

    audio_np = np.array(audio_mx, dtype=np.float32)
    # Normalize to int16
    audio_np = np.clip(audio_np, -1.0, 1.0)
    audio_int16 = (audio_np * 32767).astype(np.int16)

    buf = io.BytesIO()
    with wave.open(buf, 'wb') as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(audio_int16.tobytes())
    return buf.getvalue()


def get_enrolled_voices():
    voices = []
    for f in sorted(os.listdir(VOICES_DIR)):
        if f.endswith(".wav"):
            name = f[:-4]
            txt_path = os.path.join(VOICES_DIR, f"{name}.txt")
            transcript = ""
            if os.path.exists(txt_path):
                with open(txt_path, 'r') as tf:
                    transcript = tf.read().strip()
            cached = name in voice_caches
            voices.append({
                "name": name,
                "transcript": transcript,
                "cached": cached,
                "cache_time": voice_caches[name]["total_time"] if cached else None,
            })
    return voices


# ──────────────────────────────────────
# Generation with streaming support
# ──────────────────────────────────────

def generate_streaming(text, clone_voice=None, voice=None, speed=1.0,
                       stream=False, streaming_interval=0.32):
    """Generate speech, yielding audio chunks if streaming.

    When clone_voice is set and cached, uses the fast cached path.
    Yields (audio_bytes_wav, metadata_dict) tuples.
    For non-streaming, yields a single (wav_bytes, metadata) tuple.
    For streaming, yields multiple (pcm_chunk, chunk_meta) followed by (None, final_meta).
    """
    global _active_voice_cache, gen_count

    with gen_lock:
        gen_count += 1
        job_id = gen_count

    t0 = time.time()
    is_clone = False
    ref_audio_path = None
    ref_text = "."

    if clone_voice and clone_voice in voice_caches:
        # Fast path: use cached voice data
        is_clone = True
        _active_voice_cache = voice_caches[clone_voice]
        ref_audio_path = os.path.join(VOICES_DIR, f"{clone_voice}.wav")
        txt_path = os.path.join(VOICES_DIR, f"{clone_voice}.txt")
        if os.path.exists(txt_path):
            with open(txt_path, 'r') as f:
                ref_text = f.read().strip()
        print(f"[TTS] #{job_id} Cached clone '{clone_voice}': '{text[:60]}'")
    elif clone_voice:
        # Clone voice exists but not cached - use slow path
        ref_audio_path = os.path.join(VOICES_DIR, f"{clone_voice}.wav")
        if os.path.exists(ref_audio_path):
            is_clone = True
            txt_path = os.path.join(VOICES_DIR, f"{clone_voice}.txt")
            if os.path.exists(txt_path):
                with open(txt_path, 'r') as f:
                    ref_text = f.read().strip()
            print(f"[TTS] #{job_id} Uncached clone '{clone_voice}': '{text[:60]}'")
        else:
            raise FileNotFoundError(f"Voice '{clone_voice}' not found")

    try:
        if is_clone and stream:
            # Streaming clone generation
            chunks = []
            total_samples = 0
            first_chunk = True

            for result in model.generate(
                text=text,
                ref_audio=ref_audio_path,
                ref_text=ref_text,
                temperature=0.7,
                stream=True,
                streaming_interval=streaming_interval,
            ):
                if first_chunk:
                    ttfb = (time.time() - t0) * 1000
                    print(f"[TTS] #{job_id} TTFB: {ttfb:.0f}ms")
                    first_chunk = False

                if hasattr(result, 'audio') and result.audio is not None:
                    import mlx.core as mx
                    import numpy as np
                    audio_np = np.array(result.audio, dtype=np.float32)
                    audio_np = np.clip(audio_np, -1.0, 1.0)
                    pcm_bytes = (audio_np * 32767).astype(np.int16).tobytes()
                    total_samples += len(audio_np)

                    yield pcm_bytes, {
                        "type": "chunk",
                        "samples": len(audio_np),
                        "total_samples": total_samples,
                    }

            elapsed = time.time() - t0
            audio_dur = total_samples / SAMPLE_RATE if total_samples > 0 else 0
            print(f"[TTS] #{job_id} Done: {elapsed:.1f}s gen, {audio_dur:.1f}s audio, "
                  f"RTF={audio_dur/elapsed:.2f}x")

            yield None, {
                "type": "done",
                "total_samples": total_samples,
                "audio_duration": audio_dur,
                "generation_time": elapsed,
                "rtf": audio_dur / elapsed if elapsed > 0 else 0,
            }

        elif is_clone:
            # Non-streaming clone generation (returns complete WAV)
            audio_chunks = []
            for result in model.generate(
                text=text,
                ref_audio=ref_audio_path,
                ref_text=ref_text,
                temperature=0.7,
                stream=False,
            ):
                if hasattr(result, 'audio') and result.audio is not None:
                    audio_chunks.append(result.audio)

            if not audio_chunks:
                raise RuntimeError("No audio generated")

            import mlx.core as mx
            full_audio = mx.concatenate(audio_chunks) if len(audio_chunks) > 1 else audio_chunks[0]
            wav_bytes = mx_audio_to_wav_bytes(full_audio)

            elapsed = time.time() - t0
            samples = full_audio.shape[0]
            audio_dur = samples / SAMPLE_RATE
            print(f"[TTS] #{job_id} Done: {elapsed:.1f}s gen, {audio_dur:.1f}s audio")

            yield wav_bytes, {
                "type": "complete",
                "samples": samples,
                "audio_duration": audio_dur,
                "generation_time": elapsed,
            }

        else:
            # Preset voice (no cloning) — use streaming or batch
            use_voice = voice or "Vivian"

            if stream:
                total_samples = 0
                first_chunk = True
                for result in model.generate(
                    text=text,
                    voice=use_voice,
                    temperature=0.7,
                    stream=True,
                    streaming_interval=streaming_interval,
                ):
                    if first_chunk:
                        ttfb = (time.time() - t0) * 1000
                        print(f"[TTS] #{job_id} Preset TTFB: {ttfb:.0f}ms")
                        first_chunk = False

                    if hasattr(result, 'audio') and result.audio is not None:
                        import numpy as np
                        audio_np = np.array(result.audio, dtype=np.float32)
                        audio_np = np.clip(audio_np, -1.0, 1.0)
                        pcm_bytes = (audio_np * 32767).astype(np.int16).tobytes()
                        total_samples += len(audio_np)
                        yield pcm_bytes, {"type": "chunk", "samples": len(audio_np), "total_samples": total_samples}

                elapsed = time.time() - t0
                audio_dur = total_samples / SAMPLE_RATE if total_samples > 0 else 0
                yield None, {"type": "done", "total_samples": total_samples, "audio_duration": audio_dur, "generation_time": elapsed}

            else:
                audio_chunks = []
                for result in model.generate(text=text, voice=use_voice, temperature=0.7, stream=False):
                    if hasattr(result, 'audio') and result.audio is not None:
                        audio_chunks.append(result.audio)

                if not audio_chunks:
                    raise RuntimeError("No audio generated")

                import mlx.core as mx
                full_audio = mx.concatenate(audio_chunks) if len(audio_chunks) > 1 else audio_chunks[0]
                wav_bytes = mx_audio_to_wav_bytes(full_audio)
                elapsed = time.time() - t0
                samples = full_audio.shape[0]
                yield wav_bytes, {"type": "complete", "samples": samples, "audio_duration": samples / SAMPLE_RATE, "generation_time": elapsed}

    finally:
        _active_voice_cache = None


# ──────────────────────────────────────
# HTTP Handler
# ──────────────────────────────────────

class TTSHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass  # Suppress default access logs

    def send_json(self, code, data):
        body = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", len(body))
        self.end_headers()
        self.wfile.write(body)

    def send_wav_bytes(self, wav_data, extra_headers=None):
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", len(wav_data))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, str(v))
        self.end_headers()
        self.wfile.write(wav_data)

    def read_body(self):
        length = int(self.headers.get("Content-Length", 0))
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw)

    def do_GET(self):
        path = urlparse(self.path).path

        if path == "/health":
            self.send_json(200, {
                "status": "ok",
                "version": "v2-cached",
                "model": MODEL_FOLDER,
                "model_ready": model_ready,
                "model_loading": model_loading,
                "load_time": round(load_time, 1),
                "gen_count": gen_count,
                "cached_voices": list(voice_caches.keys()),
                "port": PORT,
            })
            return

        if path == "/voices":
            self.send_json(200, {"voices": get_enrolled_voices()})
            return

        if path == "/fillers":
            fillers_dir = os.path.join(BASE_DIR, "fillers")
            fillers = []
            if os.path.exists(fillers_dir):
                for f in sorted(os.listdir(fillers_dir)):
                    if f.endswith(".wav"):
                        fillers.append(f[:-4])
            self.send_json(200, {"fillers": fillers})
            return

        # GET /filler/<name> - serve a pre-generated filler WAV
        if path.startswith("/filler/"):
            name = path[len("/filler/"):]
            filler_path = os.path.join(BASE_DIR, "fillers", f"{name}.wav")
            if os.path.exists(filler_path):
                with open(filler_path, 'rb') as f:
                    wav_data = f.read()
                self.send_wav_bytes(wav_data)
            else:
                self.send_json(404, {"error": f"Filler '{name}' not found"})
            return

        self.send_json(404, {"error": "not found"})

    def do_POST(self):
        path = urlparse(self.path).path

        if not model_ready:
            self.send_json(503, {"error": "Model not ready", "loading": model_loading})
            return

        # --- /tts --- Main endpoint (supports both cloned and preset voices)
        if path == "/tts":
            try:
                body = self.read_body()
                text = body.get("text", "")
                if not text:
                    self.send_json(400, {"error": "text required"})
                    return

                clone_voice = body.get("clone_voice")
                voice = body.get("voice", "Vivian")
                speed = float(body.get("speed", 1.0))
                do_stream = body.get("stream", False)
                streaming_interval = float(body.get("streaming_interval", 0.32))

                if do_stream:
                    # Streaming: chunked transfer of raw PCM
                    self.send_response(200)
                    self.send_header("Content-Type", "audio/pcm")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("X-Sample-Rate", str(SAMPLE_RATE))
                    self.send_header("X-Channels", "1")
                    self.send_header("X-Bit-Depth", "16")
                    self.end_headers()

                    for pcm_data, meta in generate_streaming(
                        text=text,
                        clone_voice=clone_voice,
                        voice=voice,
                        stream=True,
                        streaming_interval=streaming_interval,
                    ):
                        if pcm_data is not None:
                            # Send chunk in HTTP chunked encoding
                            chunk_header = f"{len(pcm_data):X}\r\n".encode()
                            self.wfile.write(chunk_header)
                            self.wfile.write(pcm_data)
                            self.wfile.write(b"\r\n")
                            self.wfile.flush()

                    # Final chunk
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()

                else:
                    # Non-streaming: return complete WAV
                    for wav_data, meta in generate_streaming(
                        text=text,
                        clone_voice=clone_voice,
                        voice=voice,
                        stream=False,
                    ):
                        self.send_wav_bytes(wav_data, {
                            "X-TTS-Elapsed": round(meta["generation_time"], 2),
                            "X-Audio-Duration": round(meta["audio_duration"], 2),
                        })
                        break

            except FileNotFoundError as e:
                self.send_json(404, {"error": str(e)})
            except Exception as e:
                print(f"[TTS] Error: {e}")
                import traceback
                traceback.print_exc()
                self.send_json(500, {"error": str(e)})
            return

        # --- /tts/clone --- Legacy compat (inline ref audio path)
        if path == "/tts/clone":
            try:
                body = self.read_body()
                text = body.get("text", "")
                ref_audio = body.get("ref_audio", "")
                ref_text = body.get("ref_text", ".")

                if not text:
                    self.send_json(400, {"error": "text required"})
                    return
                if not ref_audio or not os.path.exists(ref_audio):
                    self.send_json(400, {"error": "ref_audio path required and must exist"})
                    return

                # Use old-style generation via generate_audio
                from mlx_audio.tts.generate import generate_audio
                temp_dir = os.path.join(TMP_DIR, f"clone_{int(time.time()*1000)}")
                os.makedirs(temp_dir, exist_ok=True)

                t0 = time.time()
                generate_audio(
                    model=model, text=text, output_path=temp_dir,
                    ref_audio=ref_audio, ref_text=ref_text,
                )
                wav_path = os.path.join(temp_dir, "audio_000.wav")
                if not os.path.exists(wav_path):
                    raise FileNotFoundError("No WAV output")

                with open(wav_path, 'rb') as f:
                    wav_data = f.read()
                shutil.rmtree(temp_dir, ignore_errors=True)

                elapsed = time.time() - t0
                self.send_wav_bytes(wav_data, {"X-TTS-Elapsed": round(elapsed, 2)})

            except Exception as e:
                self.send_json(500, {"error": str(e)})
            return

        # --- /voice/enroll --- Save a reference voice and cache it
        if path == "/voice/enroll":
            try:
                body = self.read_body()
                name = body.get("name", "")
                audio_path = body.get("audio_path", "")
                transcript = body.get("transcript", ".")

                if not name:
                    self.send_json(400, {"error": "name required"})
                    return
                if not audio_path or not os.path.exists(audio_path):
                    self.send_json(400, {"error": "audio_path required and must exist"})
                    return

                # Convert to proper WAV
                wav_path = convert_to_wav(audio_path)
                target_wav = os.path.join(VOICES_DIR, f"{name}.wav")
                target_txt = os.path.join(VOICES_DIR, f"{name}.txt")

                shutil.move(wav_path, target_wav)
                with open(target_txt, "w") as f:
                    f.write(transcript)

                # Auto-cache the newly enrolled voice
                print(f"[TTS] Auto-caching enrolled voice '{name}'...")
                voice_caches[name] = build_voice_cache(model, target_wav, transcript)

                self.send_json(200, {
                    "enrolled": True,
                    "name": name,
                    "cached": True,
                    "cache_time": voice_caches[name]["total_time"],
                })

            except Exception as e:
                self.send_json(500, {"error": str(e)})
            return

        # --- /voice/cache --- Manually re-cache a voice
        if path == "/voice/cache":
            try:
                body = self.read_body()
                name = body.get("name", "")
                if not name:
                    self.send_json(400, {"error": "name required"})
                    return

                wav_path = os.path.join(VOICES_DIR, f"{name}.wav")
                txt_path = os.path.join(VOICES_DIR, f"{name}.txt")
                if not os.path.exists(wav_path):
                    self.send_json(404, {"error": f"Voice '{name}' not found"})
                    return

                ref_text = "."
                if os.path.exists(txt_path):
                    with open(txt_path, 'r') as f:
                        ref_text = f.read().strip()

                voice_caches[name] = build_voice_cache(model, wav_path, ref_text)
                self.send_json(200, {
                    "cached": True,
                    "name": name,
                    "cache_time": voice_caches[name]["total_time"],
                })

            except Exception as e:
                self.send_json(500, {"error": str(e)})
            return

        self.send_json(404, {"error": "not found"})


# ──────────────────────────────────────
# Model loading and warmup
# ──────────────────────────────────────

def load_model_bg():
    global model, model_loading, model_ready, load_time
    model_loading = True
    t0 = time.time()
    try:
        from mlx_audio.tts.utils import load_model as _load
        model_path = get_model_path()
        if not model_path:
            print(f"[TTS] ERROR: Model not found at {MODELS_DIR}/{MODEL_FOLDER}")
            model_loading = False
            return

        print(f"[TTS] Loading model from {model_path}...")
        model = _load(model_path)
        load_time = time.time() - t0
        print(f"[TTS] Model loaded in {load_time:.1f}s")

        # Patch model for caching
        patch_model_for_caching(model)
        print("[TTS] Model patched for ICL prefix caching")

        # Pre-cache all enrolled voices
        cache_all_enrolled_voices(model)

        # Warmup generation (JIT compile)
        print("[TTS] Running warmup generation...")
        t_warm = time.time()
        for _ in model.generate(text="Hello.", voice="Vivian", stream=False):
            pass
        print(f"[TTS] Warmup done in {time.time()-t_warm:.1f}s")

        model_ready = True
        model_loading = False
        total = time.time() - t0
        print(f"[TTS] Server fully ready in {total:.1f}s "
              f"(cached voices: {list(voice_caches.keys())})")

    except Exception as e:
        print(f"[TTS] Model load FAILED: {e}")
        import traceback
        traceback.print_exc()
        model_loading = False


def main():
    print(f"[TTS] Qwen3-TTS MLX Server v2 (ICL Prefix Caching)")
    print(f"[TTS] Model: {MODEL_FOLDER}")
    print(f"[TTS] Voices: {VOICES_DIR}")
    print(f"[TTS] Port: {PORT}")

    # Start model loading in background
    t = threading.Thread(target=load_model_bg, daemon=True)
    t.start()

    server = HTTPServer(("0.0.0.0", PORT), TTSHandler)
    print(f"[TTS] Listening on http://0.0.0.0:{PORT}")
    print(f"[TTS] Endpoints: GET /health, POST /tts, POST /tts/clone, "
          f"POST /voice/enroll, POST /voice/cache, GET /voices")

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[TTS] Shutting down...")
        server.shutdown()


if __name__ == "__main__":
    main()
