#!/usr/bin/env python3
"""
Qwen3-TTS MLX Server for Capy Meeting Proxy
Runs on port 7891, serves voice-cloned TTS over HTTP.

Endpoints:
  GET  /health         - Server health check
  POST /tts            - Generate speech (returns WAV file)
  POST /tts/clone      - Generate speech with voice cloning
  POST /voice/enroll   - Enroll a new voice from audio file
  GET  /voices         - List enrolled voices
"""

import os
import sys
import json
import time
import shutil
import gc
import wave
import subprocess
import threading
from http.server import HTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse
import warnings

os.environ["TOKENIZERS_PARALLELISM"] = "false"
warnings.filterwarnings("ignore", category=UserWarning)
warnings.filterwarnings("ignore", category=FutureWarning)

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

# Global model state
model = None
model_loading = False
model_ready = False
load_time = 0
gen_count = 0
gen_lock = threading.Lock()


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
        model_ready = True
        model_loading = False
        print(f"[TTS] Model ready in {load_time:.1f}s")
    except Exception as e:
        print(f"[TTS] Model load FAILED: {e}")
        model_loading = False


def generate_wav(text, ref_audio=None, ref_text=None, voice=None, speed=1.0):
    """Generate a WAV file. Returns (wav_path, elapsed_seconds) or raises."""
    global gen_count
    from mlx_audio.tts.generate import generate_audio

    with gen_lock:
        gen_count += 1
        job_id = gen_count

    temp_dir = os.path.join(TMP_DIR, f"gen_{job_id}_{int(time.time())}")
    os.makedirs(temp_dir, exist_ok=True)

    t0 = time.time()
    try:
        kwargs = {"model": model, "text": text, "output_path": temp_dir, "speed": speed}

        if ref_audio and os.path.exists(ref_audio):
            # Voice cloning mode
            kwargs["ref_audio"] = ref_audio
            kwargs["ref_text"] = ref_text or "."
            print(f"[TTS] #{job_id} Cloning: '{text[:60]}' ref={os.path.basename(ref_audio)}")
        elif voice:
            # Preset voice mode
            kwargs["voice"] = voice
            print(f"[TTS] #{job_id} Preset: '{text[:60]}' voice={voice}")
        else:
            # Default
            kwargs["voice"] = "Vivian"
            print(f"[TTS] #{job_id} Default: '{text[:60]}'")

        generate_audio(**kwargs)

        wav_path = os.path.join(temp_dir, "audio_000.wav")
        if not os.path.exists(wav_path):
            raise FileNotFoundError("No WAV output generated")

        elapsed = time.time() - t0
        print(f"[TTS] #{job_id} Done in {elapsed:.1f}s")

        # Move to stable path
        stable_path = os.path.join(TMP_DIR, f"tts_{job_id}.wav")
        shutil.move(wav_path, stable_path)
        shutil.rmtree(temp_dir, ignore_errors=True)

        return stable_path, elapsed

    except Exception as e:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise


def convert_to_wav(input_path):
    """Convert any audio to 24kHz mono WAV using ffmpeg."""
    out_path = os.path.join(TMP_DIR, f"convert_{int(time.time())}.wav")
    cmd = ["ffmpeg", "-y", "-v", "error", "-i", input_path,
           "-ar", str(SAMPLE_RATE), "-ac", "1", "-c:a", "pcm_s16le", out_path]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    return out_path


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
            voices.append({"name": name, "transcript": transcript})
    return voices


class TTSHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        # Suppress default access logs
        pass

    def send_json(self, code, data):
        body = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", len(body))
        self.end_headers()
        self.wfile.write(body)

    def send_wav(self, wav_path, extra_headers=None):
        with open(wav_path, 'rb') as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", len(data))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, str(v))
        self.end_headers()
        self.wfile.write(data)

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
                "model": MODEL_FOLDER,
                "model_ready": model_ready,
                "model_loading": model_loading,
                "load_time": round(load_time, 1),
                "gen_count": gen_count,
                "port": PORT,
            })
            return

        if path == "/voices":
            self.send_json(200, {"voices": get_enrolled_voices()})
            return

        self.send_json(404, {"error": "not found"})

    def do_POST(self):
        path = urlparse(self.path).path

        if not model_ready:
            self.send_json(503, {
                "error": "Model not ready",
                "loading": model_loading,
            })
            return

        # --- /tts --- Generate with preset voice or default
        if path == "/tts":
            try:
                body = self.read_body()
                text = body.get("text", "")
                if not text:
                    self.send_json(400, {"error": "text required"})
                    return

                voice = body.get("voice", "Vivian")
                speed = float(body.get("speed", 1.0))

                # Check if a cloned voice name is specified
                clone_voice = body.get("clone_voice")
                if clone_voice:
                    wav_file = os.path.join(VOICES_DIR, f"{clone_voice}.wav")
                    txt_file = os.path.join(VOICES_DIR, f"{clone_voice}.txt")
                    if not os.path.exists(wav_file):
                        self.send_json(404, {"error": f"Voice '{clone_voice}' not found"})
                        return
                    ref_text = ""
                    if os.path.exists(txt_file):
                        with open(txt_file, 'r') as f:
                            ref_text = f.read().strip()

                    wav_path, elapsed = generate_wav(text, ref_audio=wav_file, ref_text=ref_text, speed=speed)
                else:
                    wav_path, elapsed = generate_wav(text, voice=voice, speed=speed)

                self.send_wav(wav_path, {"X-TTS-Elapsed": round(elapsed, 2)})

                # Cleanup after sending
                try:
                    os.remove(wav_path)
                except:
                    pass

            except Exception as e:
                self.send_json(500, {"error": str(e)})
            return

        # --- /tts/clone --- Generate with inline ref audio path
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

                speed = float(body.get("speed", 1.0))
                wav_path, elapsed = generate_wav(text, ref_audio=ref_audio, ref_text=ref_text, speed=speed)
                self.send_wav(wav_path, {"X-TTS-Elapsed": round(elapsed, 2)})

                try:
                    os.remove(wav_path)
                except:
                    pass

            except Exception as e:
                self.send_json(500, {"error": str(e)})
            return

        # --- /voice/enroll --- Save a reference voice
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

                # Convert to proper WAV format
                wav_path = convert_to_wav(audio_path)
                target_wav = os.path.join(VOICES_DIR, f"{name}.wav")
                target_txt = os.path.join(VOICES_DIR, f"{name}.txt")

                shutil.move(wav_path, target_wav)
                with open(target_txt, "w") as f:
                    f.write(transcript)

                self.send_json(200, {"enrolled": True, "name": name})

            except Exception as e:
                self.send_json(500, {"error": str(e)})
            return

        self.send_json(404, {"error": "not found"})


def main():
    print(f"[TTS] Qwen3-TTS MLX Server starting on port {PORT}")
    print(f"[TTS] Model: {MODEL_FOLDER}")
    print(f"[TTS] Voices dir: {VOICES_DIR}")

    # Start model loading in background
    t = threading.Thread(target=load_model_bg, daemon=True)
    t.start()

    server = HTTPServer(("0.0.0.0", PORT), TTSHandler)
    print(f"[TTS] Listening on http://0.0.0.0:{PORT}")
    print(f"[TTS] Endpoints: GET /health, POST /tts, POST /tts/clone, POST /voice/enroll, GET /voices")

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[TTS] Shutting down...")
        server.shutdown()


if __name__ == "__main__":
    main()
