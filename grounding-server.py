#!/usr/bin/env python3.11
"""
uitag Grounding Microservice for ATLAS Computer-Use Agent
Keeps Florence-2 model warm in memory for fast inference.
Port: 7892
"""
import json
import os
import sys
import time
import traceback
from http.server import HTTPServer, BaseHTTPRequestHandler

# Pre-import uitag to warm the model
print("[Grounding] Loading uitag pipeline...")
t0 = time.time()
from uitag import run_pipeline
print(f"[Grounding] uitag imported in {time.time()-t0:.1f}s")

# Warm the model with a dummy run on first real request
_model_warmed = False

class GroundingHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        # Suppress default request logging
        pass

    def _send_json(self, data, status=200):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', len(body))
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == '/health':
            self._send_json({"status": "ok", "model": "uitag-florence2-4bit", "warm": _model_warmed})
        else:
            self._send_json({"error": "not found"}, 404)

    def do_POST(self):
        global _model_warmed
        if self.path != '/ground':
            self._send_json({"error": "not found"}, 404)
            return

        try:
            length = int(self.headers.get('Content-Length', 0))
            body = json.loads(self.rfile.read(length)) if length > 0 else {}
            screenshot_path = body.get('path', '')

            if not screenshot_path or not os.path.exists(screenshot_path):
                self._send_json({"error": f"File not found: {screenshot_path}"}, 400)
                return

            t_start = time.time()
            print(f"[Grounding] Processing: {screenshot_path}")

            # Run uitag pipeline
            result, annotated_img, manifest_json = run_pipeline(
                screenshot_path,
                recognition_level='fast',  # --fast equivalent
                backend=None  # MLX default
            )

            t_elapsed = time.time() - t_start
            _model_warmed = True

            # Parse manifest
            manifest = json.loads(manifest_json)
            elements = manifest.get('elements', [])
            timing = manifest.get('timing_ms', {})

            # Build compact response
            compact_elements = []
            for el in elements:
                bbox = el.get('bbox', [0,0,0,0])
                compact_elements.append({
                    'id': el.get('som_id', 0),
                    'label': el.get('label', ''),
                    'x': bbox[0],
                    'y': bbox[1],
                    'w': bbox[2] - bbox[0],
                    'h': bbox[3] - bbox[1],
                    'cx': (bbox[0] + bbox[2]) // 2,
                    'cy': (bbox[1] + bbox[3]) // 2,
                    'conf': round(el.get('confidence', 0), 2),
                    'src': el.get('source', '')
                })

            print(f"[Grounding] Done: {len(compact_elements)} elements in {t_elapsed:.1f}s (florence: {timing.get('florence_total_ms', 0):.0f}ms)")

            self._send_json({
                'elements': compact_elements,
                'count': len(compact_elements),
                'time_ms': round(t_elapsed * 1000),
                'timing': timing
            })

        except Exception as e:
            traceback.print_exc()
            self._send_json({"error": str(e)}, 500)

if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 7892
    server = HTTPServer(('127.0.0.1', port), GroundingHandler)
    print(f"[Grounding] Server ready on http://127.0.0.1:{port}")
    print(f"[Grounding] Endpoints: GET /health, POST /ground")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[Grounding] Shutting down")
        server.server_close()
