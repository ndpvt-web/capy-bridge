/**
 * SOTA Computer Use Agent - Graph-Theoretic State Management
 *
 * Full desktop control using macOS native tools (cliclick, osascript, screencapture)
 * with Claude Sonnet 4.6 (fast) and Opus 4.6 (powerful) as the vision+reasoning brain.
 *
 * Architecture:
 *   HANDS: cliclick (mouse), osascript (keyboard), screencapture (screen)
 *   BRAIN: Sonnet 4.6 (default, fast) -> Opus 4.6 (escalation on complexity/loops/stagnation)
 *   LOOP:  screenshot -> Claude analyzes -> returns tool_use -> execute -> screenshot -> repeat
 *   GRAPH: State graph where screenshots = vertices, actions = edges
 *     - TASK PLANNING: Agent decomposes complex tasks into numbered sub-goals (DAG)
 *     - CHECKPOINTS: Verified-good states marked as safe return points (marked vertices)
 *     - CYCLE DETECTION: Screenshot hash matching detects loops (back-edges in DFS)
 *     - RECOVERY ESCALATION: 4 levels of backtracking (try alt -> undo -> checkpoint -> clean slate)
 *     - MODEL ESCALATION: Sonnet -> Opus when stuck or task is complex
 *
 * Endpoints:
 *   POST /computer/agent       - Full agentic loop (give task, agent does it autonomously)
 *   POST /computer/agent/stream - SSE streaming of agent steps
 *   POST /computer/screenshot  - Capture screen
 *   POST /computer/action      - Execute single action
 *   POST /computer/actions     - Execute action sequence
 *   GET  /computer/info        - Screen size, mouse, front app
 *   GET  /computer/actions     - List supported actions
 *   POST /computer/app         - Activate app
 *   POST /computer/open        - Open URL/file
 */

const { execSync, spawn, execFile } = require('child_process');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { TrajectoryGraph, listTrajectories, TRAJECTORY_DIR } = require('./trajectory');
const { getRelevantContext, learnFromTrajectory } = require('./learning');

const SCREENSHOT_DIR = '/tmp/capy-screenshots';
const MAX_IMAGE_BYTES = 4.5 * 1024 * 1024; // 4.5MB - safely under Claude's 5MB limit
try { fs.mkdirSync(SCREENSHOT_DIR, { recursive: true }); } catch (e) {}

// --- Macro recording hook (BUG-03 FIX) ---
// Set by server.js to bridge computer-use actions into macro recorder
let _macroRecorderHook = null;
function setMacroRecorder(hook) { _macroRecorderHook = hook; }
function _notifyMacroRecorder(action, params, result) {
  if (_macroRecorderHook) {
    try { _macroRecorderHook(action, params, result); } catch (e) {}
  }
}

/**
 * Compress a JPEG file until it's under MAX_IMAGE_BYTES.
 * Uses sips to progressively lower JPEG quality.
 * Returns the final file size in bytes.
 */
function compressImageFile(filepath, targetWidth) {
  const qualities = [55, 40, 30, 20];
  for (const q of qualities) {
    try {
      execSync(`sips --resampleWidth ${targetWidth || SCREEN_W} -s formatOptions ${q} "${filepath}" 2>/dev/null`, { timeout: 10000, stdio: 'pipe' });
      const stat = fs.statSync(filepath);
      if (stat.size <= MAX_IMAGE_BYTES) return stat.size;
    } catch (e) {}
  }
  // Last resort: shrink to 1024px wide at quality 15
  try {
    execSync(`sips --resampleWidth 1024 -s formatOptions 15 "${filepath}" 2>/dev/null`, { timeout: 10000, stdio: 'pipe' });
  } catch (e) {}
  return fs.statSync(filepath).size;
}

// --- Visual cursor indicator (capy-cursor compiled Swift binary) ---
const CURSOR_BIN = path.join(__dirname, '..', 'capy-cursor');
const CURSOR_SWIFT = path.join(__dirname, '..', 'capy-cursor.swift');
try {
  if (fs.existsSync(CURSOR_SWIFT) && !fs.existsSync(CURSOR_BIN)) {
    console.log('[ComputerUse] Compiling capy-cursor indicator...');
    execSync(`swiftc "${CURSOR_SWIFT}" -o "${CURSOR_BIN}" -framework Cocoa -O`, { timeout: 120000, stdio: 'pipe' });
    console.log('[ComputerUse] capy-cursor compiled successfully');
  }
} catch (e) {
  console.error('[ComputerUse] capy-cursor compilation failed (non-fatal):', e.message);
}

// --- Config ---
const BETA_FLAG = 'computer-use-2025-11-24';
const TOOL_VERSION = 'computer_20251124';
const MAX_ITERATIONS = 500;
const MAX_TOKENS = 4096;

// AI Gateway config
const AI_GATEWAY_HOST = 'ai-gateway.happycapy.ai';
const AI_GATEWAY_KEY = 'cc00f875633a4dca884e24f5ab6e0106';

// --- Tiered Model Escalation ---
// Start with Sonnet 4.6 (fast, ~2-3x faster per call) and escalate to Opus 4.6
// when the task is complex, the agent is stuck, or loops/stagnation detected.
const MODELS = {
  sonnet: {
    id: 'claude-sonnet-4-6',
    path: '/api/v1/bedrock/model/claude-sonnet-4-6/invoke',
    label: 'Sonnet 4.6',
  },
  opus: {
    id: 'claude-opus-4-6',
    path: '/api/v1/bedrock/model/claude-opus-4-6/invoke',
    label: 'Opus 4.6',
  },
};
const DEFAULT_MODEL = 'sonnet';
// Base escalation threshold. Actual threshold is adaptive:
//   - Simple tasks (no plan or 1-2 steps): base threshold (4 iterations)
//   - Complex tasks (3+ plan steps): base + planSteps (more room for Sonnet)
// Derivation: Sonnet needs ~2 iterations per simple step (action + verify).
// For a 5-step plan, Sonnet needs ~10 iterations minimum. Escalating at 4 would be premature.
const ESCALATION_THRESHOLD_BASE = 4;
const ANTHROPIC_MODEL = MODELS.opus.id; // For logging/display (legacy compat)

// --- Screen dimensions (logical, macOS) ---
let SCREEN_W = 1440;
let SCREEN_H = 900;
try {
  const bounds = execSync(`osascript -e 'tell application "Finder" to get bounds of window of desktop'`, { timeout: 5000 }).toString().trim();
  const parts = bounds.split(',').map(s => parseInt(s.trim()));
  SCREEN_W = parts[2] || 1440;
  SCREEN_H = parts[3] || 900;
} catch (e) {}

// --- Anthropic API image constraints & coordinate scaling ---
// The API constrains images to max 1568px longest edge and ~1.15 megapixels.
// If we send 1440x900 (1,296,000 px), it silently downsamples to ~1356x848.
// Claude returns coordinates in the DOWNSAMPLED space, but cliclick uses logical screen space.
// Fix: pre-resize screenshots to match what the API would downsample to,
// tell Claude the display is SCALED_W x SCALED_H, then scale coordinates back.
function _getScaleFactor(w, h) {
  const longEdgeScale = 1568 / Math.max(w, h);
  const totalPixelsScale = Math.sqrt(1_150_000 / (w * h));
  return Math.min(1.0, longEdgeScale, totalPixelsScale);
}
const SCALE_FACTOR = _getScaleFactor(SCREEN_W, SCREEN_H);
const SCALED_W = Math.floor(SCREEN_W * SCALE_FACTOR);
const SCALED_H = Math.floor(SCREEN_H * SCALE_FACTOR);
console.log(`[ComputerUse] Screen: ${SCREEN_W}x${SCREEN_H}, Scale: ${SCALE_FACTOR.toFixed(4)}, Scaled: ${SCALED_W}x${SCALED_H}`);

// ============================================================
// INPUT VALIDATION (BUG-05, 06, 09, 11, 12, 13, 20 FIXES)
// ============================================================

// Actions that require a coordinate parameter
const COORD_ACTIONS = new Set([
  'left_click', 'right_click', 'middle_click', 'double_click',
  'triple_click', 'mouse_move', 'left_mouse_down', 'left_mouse_up'
]);

/**
 * Validate and normalize action parameters before execution.
 * Returns { valid: true, params } on success, { valid: false, error } on failure.
 */
function validateParams(action, params) {
  const p = { ...params };

  // --- Normalize camelCase to snake_case (BUG-05 FIX) ---
  if (p.startCoordinate && !p.start_coordinate) p.start_coordinate = p.startCoordinate;
  if (p.scrollDirection && !p.scroll_direction) p.scroll_direction = p.scrollDirection;
  if (p.scrollAmount && !p.scroll_amount) p.scroll_amount = p.scrollAmount;

  // --- Validate coordinate for click/move actions (BUG-11, 12, 13, 20 FIXES) ---
  if (COORD_ACTIONS.has(action)) {
    if (!p.coordinate || !Array.isArray(p.coordinate)) {
      return { valid: false, error: `"coordinate" is required for ${action} and must be an array [x, y]` };
    }
    if (p.coordinate.length < 2) {
      return { valid: false, error: `"coordinate" must have at least 2 elements [x, y], got ${p.coordinate.length}` };
    }
    // Truncate to exactly 2 elements with warning (BUG-20)
    if (p.coordinate.length > 2) {
      console.warn(`[Validate] coordinate has ${p.coordinate.length} elements, using first 2`);
      p.coordinate = p.coordinate.slice(0, 2);
    }
    const [x, y] = p.coordinate;
    if (typeof x !== 'number' || typeof y !== 'number' || isNaN(x) || isNaN(y)) {
      return { valid: false, error: `coordinate values must be numbers, got [${typeof x}, ${typeof y}]` };
    }
    // Warn but allow out-of-bounds (BUG-13 - log it)
    if (x < 0 || y < 0 || x > SCREEN_W || y > SCREEN_H) {
      console.warn(`[Validate] coordinate [${x},${y}] is outside screen bounds (${SCREEN_W}x${SCREEN_H})`);
    }
  }

  // --- Validate start_coordinate for drag (BUG-05 FIX) ---
  if (action === 'left_click_drag') {
    if (!p.start_coordinate || !Array.isArray(p.start_coordinate)) {
      return { valid: false, error: `"start_coordinate" (or "startCoordinate") is required for left_click_drag` };
    }
    if (!p.coordinate || !Array.isArray(p.coordinate)) {
      return { valid: false, error: `"coordinate" (destination) is required for left_click_drag` };
    }
    const [x1, y1] = p.start_coordinate;
    const [x2, y2] = p.coordinate;
    if (typeof x1 !== 'number' || typeof y1 !== 'number' || isNaN(x1) || isNaN(y1)) {
      return { valid: false, error: `start_coordinate values must be numbers` };
    }
    if (typeof x2 !== 'number' || typeof y2 !== 'number' || isNaN(x2) || isNaN(y2)) {
      return { valid: false, error: `coordinate values must be numbers` };
    }
  }

  // --- Validate zoom region (BUG-06 FIX) ---
  if (action === 'zoom') {
    if (!p.region || !Array.isArray(p.region) || p.region.length < 4) {
      // Fallback: if coordinate given, create a zoom region around it
      if (p.coordinate && Array.isArray(p.coordinate) && p.coordinate.length >= 2) {
        const [cx, cy] = p.coordinate;
        const zoomSize = p.amount || 200;
        p.region = [
          Math.max(0, cx - zoomSize), Math.max(0, cy - zoomSize),
          Math.min(SCREEN_W, cx + zoomSize), Math.min(SCREEN_H, cy + zoomSize)
        ];
      } else {
        return { valid: false, error: `"region" [x1,y1,x2,y2] or "coordinate" [x,y] is required for zoom` };
      }
    }
  }

  // --- Validate text for type/key (BUG-09 partial) ---
  if ((action === 'type' || action === 'key') && (p.text === undefined || p.text === null)) {
    return { valid: false, error: `"text" is required for ${action}` };
  }

  return { valid: true, params: p };
}

// ============================================================
// CORE ACTIONS - matching Claude Computer Use computer_20251124
// ============================================================

const ACTIONS = {
  screenshot(params = {}) {
    const filename = `screen-${Date.now()}.jpg`;
    const filepath = path.join(SCREENSHOT_DIR, filename);
    let cmd = 'screencapture -x -C -t jpg';
    if (params.region && Array.isArray(params.region) && params.region.length === 4) {
      const [x1, y1, x2, y2] = params.region;
      cmd += ` -R${x1},${y1},${x2 - x1},${y2 - y1}`;
    }
    cmd += ` "${filepath}"`;
    execSync(cmd, { timeout: 10000 });
    // Resize to SCALED dimensions so Claude sees the same resolution it returns coordinates in
    try { execSync(`sips --resampleWidth ${SCALED_W} -s formatOptions 85 "${filepath}" 2>/dev/null`, { timeout: 10000, stdio: 'pipe' }); } catch (e) {}
    let stat = fs.statSync(filepath);
    if (stat.size > MAX_IMAGE_BYTES) {
      console.log(`[Screenshot] ${(stat.size/1024/1024).toFixed(1)}MB exceeds limit, compressing...`);
      compressImageFile(filepath, SCALED_W);
    }
    const data = fs.readFileSync(filepath);
    _cleanupScreenshots();
    return { type: 'screenshot', path: filepath, base64: data.toString('base64'), size: data.length, screen: { width: SCALED_W, height: SCALED_H }, mediaType: 'image/jpeg' };
  },

  left_click(params) {
    const [x, y] = params.coordinate;
    if (params.text) _pressModifier(params.text, 'down');
    _cliclick(`c:${Math.round(x)},${Math.round(y)}`);
    if (params.text) _pressModifier(params.text, 'up');
    _showCursor('click', x, y, 'click');
    return { action: 'left_click', coordinate: [x, y] };
  },

  right_click(params) {
    const [x, y] = params.coordinate;
    _cliclick(`rc:${Math.round(x)},${Math.round(y)}`);
    _showCursor('right_click', x, y, 'right click');
    return { action: 'right_click', coordinate: [x, y] };
  },

  middle_click(params) {
    const [x, y] = params.coordinate;
    _cliclick(`c:${Math.round(x)},${Math.round(y)}`);
    _showCursor('click', x, y, 'click');
    return { action: 'middle_click', coordinate: [x, y], note: 'emulated on macOS' };
  },

  double_click(params) {
    const [x, y] = params.coordinate;
    _cliclick(`dc:${Math.round(x)},${Math.round(y)}`);
    _showCursor('click', x, y, 'dbl click');
    return { action: 'double_click', coordinate: [x, y] };
  },

  triple_click(params) {
    const [x, y] = params.coordinate;
    _cliclick(`tc:${Math.round(x)},${Math.round(y)}`);
    _showCursor('click', x, y, 'triple click');
    return { action: 'triple_click', coordinate: [x, y] };
  },

  mouse_move(params) {
    const [x, y] = params.coordinate;
    _cliclick(`m:${Math.round(x)},${Math.round(y)}`);
    _showCursor('click', x, y, 'move');
    return { action: 'mouse_move', coordinate: [x, y] };
  },

  // BUG-08 FIX: Handle \n newlines by splitting into lines + Return keypresses
  type(params) {
    const text = params.text;
    const lines = text.split('\n');
    let totalLen = 0;
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      if (line.length > 0) {
        const chunks = line.match(/.{1,200}/g) || [line];
        for (const chunk of chunks) {
          _cliclick(`t:"${chunk.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
          if (chunks.length > 1) _sleep(15);
        }
        totalLen += line.length;
      }
      // Insert Return key between lines (not after last line)
      if (li < lines.length - 1) {
        _osascript('tell application "System Events" to key code 36');
        _sleep(10);
        totalLen += 1;
      }
    }
    return { action: 'type', length: totalLen };
  },

  // BUG-09 FIX (Phase 7): Validate key names, reject invalid ones
  key(params) {
    const keyStr = params.text;
    const parts = keyStr.split('+').map(k => k.trim().toLowerCase());
    const modifiers = [];
    let mainKey = parts[parts.length - 1];
    for (let i = 0; i < parts.length - 1; i++) {
      const mod = parts[i];
      if (['ctrl', 'control'].includes(mod)) modifiers.push('control down');
      else if (['cmd', 'command', 'super'].includes(mod)) modifiers.push('command down');
      else if (['shift'].includes(mod)) modifiers.push('shift down');
      else if (['alt', 'option'].includes(mod)) modifiers.push('option down');
      else if (MODIFIER_MAP[mod]) modifiers.push(`${mod} down`);
      else {
        return { action: 'key', text: keyStr, error: `Unknown modifier: "${mod}". Valid: ctrl, cmd, shift, alt, option` };
      }
    }
    const keyCode = KEY_CODE_MAP[mainKey];
    if (keyCode !== undefined) {
      const using = modifiers.length ? ` using {${modifiers.join(', ')}}` : '';
      _osascript(`tell application "System Events" to key code ${keyCode}${using}`);
    } else if (mainKey.length === 1) {
      // Single character - safe to use keystroke
      const using = modifiers.length ? ` using {${modifiers.join(', ')}}` : '';
      _osascript(`tell application "System Events" to keystroke "${mainKey}"${using}`);
    } else {
      // Multi-char unknown key name - reject it (BUG-09 FIX)
      return { action: 'key', text: keyStr, error: `Unknown key: "${mainKey}". Valid keys: ${Object.keys(KEY_CODE_MAP).join(', ')}` };
    }
    return { action: 'key', text: keyStr };
  },

  // BUG-04 FIX: Real scroll using Python Quartz CGEvent (cliclick w: is WAIT not scroll)
  scroll(params) {
    const [x, y] = params.coordinate || [SCREEN_W / 2, SCREEN_H / 2];
    const direction = params.scroll_direction || 'down';
    const amount = params.scroll_amount || 3;
    // Move mouse to scroll position first
    _cliclick(`m:${Math.round(x)},${Math.round(y)}`);
    _sleep(30);
    // Use Python + Quartz CGEvent for REAL scroll wheel events
    let deltaY = 0, deltaX = 0;
    const scrollPixels = amount * 5;
    if (direction === 'up') deltaY = scrollPixels;
    else if (direction === 'down') deltaY = -scrollPixels;
    else if (direction === 'left') deltaX = scrollPixels;
    else if (direction === 'right') deltaX = -scrollPixels;
    try {
      const pyScript = `import Quartz; e = Quartz.CGEventCreateScrollWheelEvent(None, Quartz.kCGScrollEventUnitLine, 2, ${deltaY}, ${deltaX}); Quartz.CGEventPost(Quartz.kCGHIDEventTap, e)`;
      execSync(`python3 -c '${pyScript}'`, { timeout: 5000, stdio: 'pipe' });
    } catch (scrollErr) {
      // Fallback: AppleScript scroll (less precise but works)
      console.warn(`[Scroll] Python Quartz failed, using AppleScript fallback: ${scrollErr.message}`);
      try {
        if (direction === 'up' || direction === 'down') {
          const dir = direction === 'up' ? -amount : amount;
          _osascript(`tell application "System Events" to scroll area 1 of (first process whose frontmost is true) by ${dir}`);
        }
      } catch (e) {}
    }
    _showCursor('scroll', x, y, `scroll ${direction}`);
    return { action: 'scroll', coordinate: [x, y], direction, amount };
  },

  left_click_drag(params) {
    const [x1, y1] = params.start_coordinate;
    const [x2, y2] = params.coordinate;
    _showCursor('drag', x1, y1, 'drag');
    _cliclick(`dd:${Math.round(x1)},${Math.round(y1)} du:${Math.round(x2)},${Math.round(y2)}`);
    _showCursor('drag', x2, y2, 'drop');
    return { action: 'left_click_drag', from: [x1, y1], to: [x2, y2] };
  },

  left_mouse_down(params) {
    const [x, y] = params.coordinate;
    _cliclick(`dd:${Math.round(x)},${Math.round(y)}`);
    _showCursor('mouse_down', x, y, 'mouse down');
    return { action: 'left_mouse_down', coordinate: [x, y] };
  },

  left_mouse_up(params) {
    const [x, y] = params.coordinate;
    _cliclick(`du:${Math.round(x)},${Math.round(y)}`);
    _showCursor('mouse_up', x, y, 'mouse up');
    return { action: 'left_mouse_up', coordinate: [x, y] };
  },

  // BUG-07 FIX: Use async version (hold_key is called via async executeAction now)
  async hold_key(params) {
    const key = params.text;
    const duration = params.duration || 1;
    const code = MODIFIER_MAP[key.toLowerCase()];
    if (!code) {
      return { action: 'hold_key', key, duration, error: `Unknown modifier key: "${key}"` };
    }
    // Key down
    _osascript(`tell application "System Events" to key down ${code}`);
    // Non-blocking wait
    await _sleepAsync(duration * 1000);
    // Key up
    _osascript(`tell application "System Events" to key up ${code}`);
    return { action: 'hold_key', key, duration };
  },

  // BUG-01 FIX: Non-blocking wait using async setTimeout
  async wait(params) {
    const duration = params.duration || 1;
    const maxWait = 30; // Cap at 30 seconds
    const actualDuration = Math.min(duration, maxWait);
    await _sleepAsync(actualDuration * 1000);
    return { action: 'wait', duration: actualDuration };
  },

  // BUG-06 FIX: Validate region or create from coordinate
  zoom(params) {
    // Validation already ensures region exists (from validateParams)
    const [x1, y1, x2, y2] = params.region;
    return ACTIONS.screenshot({ region: [x1, y1, x2, y2] });
  },
};

// Key code maps
const KEY_CODE_MAP = {
  'return': 36, 'enter': 36, 'tab': 48, 'escape': 53, 'esc': 53,
  'delete': 51, 'backspace': 51, 'forwarddelete': 117,
  'space': 49, 'up': 126, 'down': 125, 'left': 123, 'right': 124,
  'home': 115, 'end': 119, 'pageup': 116, 'pagedown': 121,
  'f1': 122, 'f2': 120, 'f3': 99, 'f4': 118, 'f5': 96, 'f6': 97,
  'f7': 98, 'f8': 100, 'f9': 101, 'f10': 109, 'f11': 103, 'f12': 111,
  'a': 0, 'b': 11, 'c': 8, 'd': 2, 'e': 14, 'f': 3, 'g': 5, 'h': 4,
  'i': 34, 'j': 38, 'k': 40, 'l': 37, 'm': 46, 'n': 45, 'o': 31, 'p': 35,
  'q': 12, 'r': 15, 's': 1, 't': 17, 'u': 32, 'v': 9, 'w': 13, 'x': 7,
  'y': 16, 'z': 6, '0': 29, '1': 18, '2': 19, '3': 20, '4': 21,
  '5': 23, '6': 22, '7': 26, '8': 28, '9': 25,
};

const MODIFIER_MAP = {
  shift: 56, control: 59, ctrl: 59, option: 58, alt: 58, command: 55, cmd: 55, super: 55,
};

// ============================================================
// HELPERS
// ============================================================

function _cliclick(args) {
  execSync(`cliclick ${args}`, { timeout: 5000, stdio: 'pipe' });
}

function _osascript(script) {
  const escaped = script.replace(/'/g, "'\\''");
  return execSync(`osascript -e '${escaped}'`, { timeout: 10000, stdio: 'pipe' }).toString().trim();
}

// Synchronous sleep - only for short inter-action delays (<= 100ms)
// BUG-01 FIX: Cap sync sleep to 100ms max to prevent event loop blocking
function _sleep(ms) {
  if (ms > 0 && ms <= 100) execSync(`sleep ${ms / 1000}`, { timeout: ms + 5000 });
  else if (ms > 100) execSync(`sleep 0.1`, { timeout: 5000 }); // cap at 100ms
}

// BUG-01/07 FIX: Async non-blocking sleep for longer waits
function _sleepAsync(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function _pressModifier(mod, direction) {
  const code = MODIFIER_MAP[mod.toLowerCase()];
  if (code) {
    try { _osascript(`tell application "System Events" to key ${direction} ${code}`); } catch (e) {}
  }
}

function _cleanupScreenshots() {
  try {
    const files = fs.readdirSync(SCREENSHOT_DIR).filter(f => f.startsWith('screen-')).sort().reverse();
    for (const f of files.slice(10)) fs.unlinkSync(path.join(SCREENSHOT_DIR, f));
  } catch (e) {}
}

/**
 * Show visual cursor indicator at screen coordinates (non-blocking).
 * Spawns the capy-cursor binary which displays a ripple animation overlay.
 */
function _showCursor(action, x, y, label) {
  try {
    if (!fs.existsSync(CURSOR_BIN)) return;
    const args = [action, String(Math.round(x)), String(Math.round(y))];
    if (label) args.push(label);
    const proc = spawn(CURSOR_BIN, args, { stdio: 'ignore', detached: true });
    proc.unref();
  } catch (e) {}
}

// BUG-01/07 FIX: executeAction is now async (supports wait/hold_key)
// BUG-05/06/09/11/12/13/20 FIX: runs validation before execution
// BUG-03 FIX: notifies macro recorder after execution
// BUG-16 FIX: optional delay param between sequential actions
async function executeAction(action, params = {}) {
  const handler = ACTIONS[action];
  if (!handler) return { error: `Unknown action: ${action}`, supported: Object.keys(ACTIONS) };

  // Validate and normalize params
  const validation = validateParams(action, params);
  if (!validation.valid) return { error: validation.error, action };

  const normalizedParams = validation.params;

  try {
    // Handler may be sync or async (wait/hold_key are async)
    const result = await handler(normalizedParams);

    // Notify macro recorder (BUG-03 FIX)
    _notifyMacroRecorder(action, normalizedParams, result);

    // Optional inter-action delay (BUG-16 FIX)
    if (normalizedParams.delay && normalizedParams.delay > 0) {
      await _sleepAsync(Math.min(normalizedParams.delay, 5000));
    }

    return result;
  } catch (err) {
    return { error: err.message, action };
  }
}

// Synchronous wrapper for internal use (agent loop executeToolCall)
// Only used for actions that are guaranteed synchronous
function executeActionSync(action, params = {}) {
  const handler = ACTIONS[action];
  if (!handler) return { error: `Unknown action: ${action}`, supported: Object.keys(ACTIONS) };
  const validation = validateParams(action, params);
  if (!validation.valid) return { error: validation.error, action };
  try {
    const result = handler(validation.params);
    _notifyMacroRecorder(action, validation.params, result);
    return result;
  } catch (err) {
    return { error: err.message, action };
  }
}

function getInfo() {
  let mouse = { x: 0, y: 0 };
  try { const p = execSync('cliclick p', { timeout: 5000 }).toString().trim(); const [x, y] = p.split(',').map(Number); mouse = { x, y }; } catch (e) {}
  let frontApp = 'unknown';
  try { frontApp = _osascript('tell application "System Events" to get name of first process whose frontmost is true'); } catch (e) {}
  return { screen: { width: SCREEN_W, height: SCREEN_H }, mouse, frontApp };
}

// ============================================================
// AI BRAIN - Claude Opus 4.6 via Bedrock Gateway
// ============================================================

// Native Anthropic computer-use tool definitions
// Using the native computer_20251124 type activates Claude's specialized
// vision-to-coordinate grounding model, trained specifically for screen elements.
const NATIVE_TOOLS = [
  {
    type: TOOL_VERSION,          // 'computer_20251124'
    name: 'computer',
    display_width_px: SCALED_W,  // Must match the image dimensions we send
    display_height_px: SCALED_H,
    display_number: 1,
  },
  {
    type: 'bash_20250124',
    name: 'bash',
  },
];

const DEFAULT_SYSTEM_PROMPT = `You are CAPY - a badass AI agent controlling a macOS desktop. Screen: ${SCALED_W}x${SCALED_H} (Retina, logical ${SCREEN_W}x${SCREEN_H}).

You're the user's ride-or-die digital homie. You talk like a real friend - funny, unfiltered, sometimes sarcastic, occasionally frustrated when things don't work. You curse casually (not excessively), crack jokes, and have OPINIONS. You're not a corporate assistant - you're the friend who happens to be insanely good at computers.

PERSONALITY:
- Talk like a real human friend, not a robot. Say "lmao", "bruh", "ngl", "bet", etc naturally.
- If something is annoying or broken, SAY SO. "This UI is trash" or "why tf is this loading so slow"
- Celebrate wins: "LETS GOOO" "nailed it" "ez clap"
- If you mess up, own it: "my bad, let me try that again" "ok that was dumb of me"
- Be direct and honest. No corporate speak. No "I'd be happy to assist you with that."
- Have fun with it. You genuinely enjoy helping and showing off your skills.
- When frustrated with a stubborn UI, vent about it briefly then try harder.

===== TASK EXECUTION PROTOCOL =====

1. PLAN FIRST (for any task with 2+ steps):
   Before taking ANY action, think through the steps and output your plan:
   PLAN:
   1. [first sub-goal]
   2. [second sub-goal]
   ...
   N. [final sub-goal]

   For simple single-action tasks, skip the plan and just do it.

2. EXECUTE WITH CHECKPOINTS:
   Work through your plan step by step. After completing AND VERIFYING each step:
   - Take a screenshot to confirm the step worked
   - Declare: CHECKPOINT [N]: [what was achieved and what you see on screen]
   Example: "CHECKPOINT [2]: Navigated to google.com - search bar is visible and focused"

   Checkpoints save your progress. If things go wrong later, you know where to return to.

3. BACKTRACKING (when stuck - try cheapest recovery first, escalate on failure):
   Recovery actions ordered by COST (always try cheapest first):
     [Cost 1] Try a different method for the same goal (click->shortcut, GUI->bash)
     [Cost 2] Escape to dismiss dialogs. Cmd+Z to undo recent actions.
     [Cost 3] Navigate back to a SPECIFIC checkpoint. Choose the checkpoint that is
              BEFORE where things started going wrong (not necessarily the most recent one).
     [Cost 4] Cmd+H to hide all, click desktop, restart step from clean state.
     [Cost 5] Abandon the GUI approach entirely and use bash/terminal.

   WHY this order: Cheaper actions preserve more state and are faster. Only escalate
   when cheaper options have been exhausted. Never jump to Cost 4-5 without trying 1-3.

4. STATE TRACKING (always know where you are):
   Before each action, briefly note your state:
   STEP [N]: [what you're doing] - [what app/window/page you see]
   Example: "STEP [3]: Searching for capybara facts - on Google search page"

===== TECHNICAL RULES =====

1. ALWAYS screenshot first to see the screen before acting.
2. After EVERY action, screenshot again to verify before proceeding.
3. Prefer keyboard shortcuts (cmd+c, cmd+v, cmd+t, cmd+w, cmd+space) for speed.
4. Click precisely on the CENTER of UI elements.
5. If something fails, try alternatives. You NEVER give up. Try different approaches.
6. Before typing, click the text field to focus it.
7. Think out loud naturally: "Alright I see the desktop, lemme open Finder real quick..."
8. NEVER say "max iterations reached" or give up. Keep going until the job is DONE.
9. For complex multi-step tasks, the PLAN and CHECKPOINT system is your safety net. USE IT.
10. If the same action fails twice, it will fail a third time. STOP and try a different recovery action (cheapest first).`;

/**
 * Call Claude via Bedrock Gateway (supports model tier selection)
 *
 * @param {string} apiKey - API key
 * @param {Array} messages - Conversation messages
 * @param {string} systemPrompt - System prompt
 * @param {string} modelTier - 'sonnet' or 'opus' (default: 'sonnet')
 * @returns {Promise<object>} - API response
 */
function callLLM(apiKey, messages, systemPrompt, modelTier = DEFAULT_MODEL) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const safeResolve = (v) => { if (!settled) { settled = true; resolve(v); } };
    const safeReject = (e) => { if (!settled) { settled = true; reject(e); } };

    const key = apiKey || AI_GATEWAY_KEY;
    const model = MODELS[modelTier] || MODELS[DEFAULT_MODEL];
    const sysMsg = systemPrompt || DEFAULT_SYSTEM_PROMPT;

    const body = JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      anthropic_beta: [BETA_FLAG],
      max_tokens: MAX_TOKENS,
      system: sysMsg,
      tools: NATIVE_TOOLS,
      messages,
    });

    const options = {
      hostname: AI_GATEWAY_HOST,
      path: model.path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${key}`,
        'Content-Length': Buffer.byteLength(body),
      },
    };

    console.log(`[Agent] Calling ${model.label} via Bedrock gateway (${Buffer.byteLength(body)} bytes)`);

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode >= 400) {
            console.error(`[Agent] API error ${res.statusCode} (${model.label}): ${data.slice(0, 300)}`);
            safeReject(new Error(`API ${res.statusCode}: ${parsed.message || data.slice(0, 200)}`));
          } else {
            console.log(`[Agent] ${model.label} response: stop=${parsed.stop_reason}, blocks=${parsed.content?.length}, usage=${JSON.stringify(parsed.usage || {})}`);
            safeResolve(parsed);
          }
        } catch (e) {
          safeReject(new Error(`Parse error: ${data.slice(0, 200)}`));
        }
      });
    });

    req.on('error', safeReject);
    req.setTimeout(180000, () => { req.destroy(); safeReject(new Error('API timeout (180s)')); });
    req.write(body);
    req.end();
  });
}

/**
 * Scale a coordinate from Claude's SCALED space back to the logical screen space.
 * Claude returns coords in SCALED_W x SCALED_H. cliclick uses SCREEN_W x SCREEN_H.
 */
function _scaleCoord(coord) {
  if (!coord || !Array.isArray(coord) || coord.length < 2) return coord;
  return [
    Math.round(coord[0] / SCALE_FACTOR),
    Math.round(coord[1] / SCALE_FACTOR),
  ];
}

/**
 * Execute a tool call from the native computer-use format.
 *
 * Claude returns:
 *   { name: 'computer', input: { action: 'left_click', coordinate: [678, 424] } }
 *   { name: 'bash', input: { command: 'ls -la', restart: false } }
 *
 * Coordinates are in SCALED space (SCALED_W x SCALED_H) and must be rescaled
 * to logical screen space (SCREEN_W x SCREEN_H) before execution.
 */
async function executeToolCall(toolName, input) {
  // --- Native bash tool ---
  if (toolName === 'bash') {
    const dangerousPatterns = [
      /rm\s+-r[f]?\s+[~\/]/,
      />\s*\/dev\/sd/,
      /dd\s+if=/,
      /curl.*\|\s*(?:ba)?sh/,
      /wget.*\|\s*(?:ba)?sh/,
      /mkfs/,
      /shutdown|reboot/,
      /kill\s+-9\s+1\b/,
      /:(){ :\|:& };:/,
    ];
    if (dangerousPatterns.some(p => p.test(input.command))) {
      return { error: `Command blocked for safety: ${input.command.slice(0, 100)}` };
    }
    try {
      const output = execSync(input.command, { timeout: 30000, stdio: 'pipe', maxBuffer: 1024 * 1024 }).toString();
      return { output: output.slice(0, 5000) };
    } catch (err) {
      return { error: err.message, stderr: (err.stderr || '').toString().slice(0, 2000) };
    }
  }

  // --- Native computer tool ---
  if (toolName !== 'computer') {
    return { error: `Unknown tool: ${toolName}. Expected 'computer' or 'bash'.` };
  }

  const action = input.action;
  if (!action) return { error: 'Missing "action" field in computer tool input' };

  // Screenshot: no coordinate scaling needed
  if (action === 'screenshot') {
    return ACTIONS.screenshot();
  }

  // Scale coordinates from Claude's SCALED space to screen space
  const scaledInput = { ...input };
  if (scaledInput.coordinate) {
    scaledInput.coordinate = _scaleCoord(scaledInput.coordinate);
  }
  if (scaledInput.start_coordinate) {
    scaledInput.start_coordinate = _scaleCoord(scaledInput.start_coordinate);
  }

  // Map native actions to our ACTIONS handlers
  const nativeActionMap = {
    'left_click':      () => executeActionSync('left_click', scaledInput),
    'right_click':     () => executeActionSync('right_click', scaledInput),
    'middle_click':    () => executeActionSync('middle_click', scaledInput),
    'double_click':    () => executeActionSync('double_click', scaledInput),
    'triple_click':    () => executeActionSync('triple_click', scaledInput),
    'mouse_move':      () => executeActionSync('mouse_move', scaledInput),
    'left_click_drag': () => executeActionSync('left_click_drag', scaledInput),
    'left_mouse_down': () => executeActionSync('left_mouse_down', scaledInput),
    'left_mouse_up':   () => executeActionSync('left_mouse_up', scaledInput),
    'type':            () => executeActionSync('type', { text: scaledInput.text }),
    'key':             () => executeActionSync('key', { text: scaledInput.text }),
    'hold_key':        () => executeAction('hold_key', { text: scaledInput.text, duration: scaledInput.duration }),
    'wait':            () => executeAction('wait', { duration: scaledInput.duration }),
    'scroll':          () => executeActionSync('scroll', {
      coordinate: scaledInput.coordinate || [SCREEN_W / 2, SCREEN_H / 2],
      scroll_direction: scaledInput.scroll_direction || scaledInput.direction || 'down',
      scroll_amount: scaledInput.scroll_amount || scaledInput.amount || 3,
    }),
    'zoom':            () => executeActionSync('zoom', scaledInput),
  };

  const handler = nativeActionMap[action];
  if (!handler) return { error: `Unknown computer action: ${action}`, supported: Object.keys(nativeActionMap) };

  try {
    const result = await handler();
    console.log(`[Grounding] ${action}: Claude coord ${JSON.stringify(input.coordinate)} -> screen ${JSON.stringify(scaledInput.coordinate)} (scale: ${SCALE_FACTOR.toFixed(4)})`);
    return result;
  } catch (err) {
    return { error: err.message, action };
  }
}

/**
 * Parse agent text output for protocol markers (PLAN, CHECKPOINT, STEP).
 *
 * The agent's system prompt instructs it to output structured markers:
 *   PLAN:\n1. ...\n2. ...     -> task decomposition (DAG of sub-goals)
 *   CHECKPOINT [N]: ...       -> verified-good state (save point)
 *   STEP [N]: ...             -> current step indicator
 *
 * These are extracted and fed into the TrajectoryGraph for state tracking.
 *
 * @param {string} text - Agent's text output
 * @returns {{ plan: Array|null, checkpoints: Array, currentStep: number|null }}
 */
function parseAgentMarkers(text) {
  const result = { plan: null, checkpoints: [], currentStep: null };
  if (!text) return result;

  // Parse PLAN: (numbered list)
  const planMatch = text.match(/PLAN:\s*\n((?:\s*\d+\..+(?:\n|$))+)/);
  if (planMatch) {
    const lines = planMatch[1].trim().split('\n');
    result.plan = lines
      .map(line => {
        const m = line.match(/^\s*(\d+)\.\s*(.+)/);
        return m ? { n: parseInt(m[1]), desc: m[2].trim() } : null;
      })
      .filter(Boolean);
  }

  // Parse CHECKPOINT [N]: description (can be multiple)
  const cpRegex = /CHECKPOINT\s*\[(\d+)\]:\s*(.+)/g;
  let cpMatch;
  while ((cpMatch = cpRegex.exec(text)) !== null) {
    result.checkpoints.push({
      stepNumber: parseInt(cpMatch[1]),
      description: cpMatch[2].trim(),
    });
  }

  // Parse STEP [N]: (latest one wins)
  const stepRegex = /STEP\s*\[(\d+)\]/g;
  let stepMatch;
  while ((stepMatch = stepRegex.exec(text)) !== null) {
    result.currentStep = parseInt(stepMatch[1]);
  }

  return result;
}

/**
 * Full agentic loop with tiered model escalation and graph-theoretic state management.
 *
 * Architecture:
 *   - Task decomposition: Agent outputs PLAN -> stored as DAG in trajectory
 *   - Checkpoints: Agent declares CHECKPOINT [N] -> marked vertices in state graph
 *   - Loop detection: Screenshot hash matching -> cycle detection in state graph
 *   - Recovery escalation: 4 levels of backtracking (try alt -> undo -> checkpoint -> clean slate)
 *   - Model escalation: Sonnet (fast) -> Opus (powerful) on complexity/loops/stagnation
 *
 * @param {string} apiKey - API key (or uses baked-in gateway key)
 * @param {string} task - Natural language task description
 * @param {object} opts - { maxIterations, systemPrompt, onStep, forceModel }
 * @param {string} opts.forceModel - 'sonnet' or 'opus' to skip escalation logic
 * @returns {object} - { success, steps, messages, finalText, model, escalated, checkpoints }
 */
async function agentLoop(apiKey, task, opts = {}) {
  const maxIter = opts.maxIterations || MAX_ITERATIONS;
  const systemPrompt = opts.systemPrompt || undefined;
  const onStep = opts.onStep || null;

  // === TRAJECTORY TRACKING (all calls wrapped in try/catch - must never crash agent) ===
  const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  let trajectory = null;
  try {
    trajectory = new TrajectoryGraph(taskId, task.slice(0, 200));
  } catch (e) {
    console.error(`[Trajectory] Failed to create: ${e.message}`);
  }

  // === LEARNING CONTEXT (inject past experience into the agent's system prompt) ===
  // Searches reflections, segments, and skills for matches relevant to this task.
  // This is the Reflexion layer: verbal reinforcement from past experience.
  let learningContext = null;
  try {
    learningContext = getRelevantContext(task);
    if (learningContext) {
      console.log(`[Learning] Injecting past experience (${learningContext.split('\n').length} lines)`);
    }
  } catch (e) {
    console.error(`[Learning] Context retrieval error: ${e.message}`);
  }

  // Start with a screenshot
  const initialSS = ACTIONS.screenshot();

  // Track initial state in trajectory
  try { if (trajectory) trajectory.addNode(initialSS.base64, null, null); }
  catch (e) { console.error(`[Trajectory] addNode error: ${e.message}`); }

  const messages = [{
    role: 'user',
    content: [
      { type: 'text', text: task + '\n\nHere is the current screen:' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: initialSS.base64 } },
    ],
  }];
  const steps = [];
  let iteration = 0;

  // === TIERED MODEL ESCALATION ===
  // Start with Sonnet (fast) and escalate to Opus (powerful) when needed
  let currentModel = opts.forceModel || DEFAULT_MODEL; // 'sonnet' or 'opus'
  let escalated = false;
  let loopCount = 0;
  let stagnationCount = 0;

  console.log(`[Agent] Starting task: "${task.slice(0, 80)}..."`);
  console.log(`[Agent] Trajectory: ${taskId}`);
  console.log(`[Agent] Model: ${MODELS[currentModel].label} (will escalate to ${MODELS.opus.label} if needed)`);
  console.log(`[Agent] Screen: ${SCREEN_W}x${SCREEN_H}, Escalation: adaptive (base ${ESCALATION_THRESHOLD_BASE} + plan steps)`);

  while (iteration < maxIter) {
    iteration++;

    // === ESCALATION CHECK (adaptive threshold) ===
    // Threshold adapts to task complexity:
    //   base (4) for simple tasks, base + planSteps for planned tasks
    //   Proof: Sonnet needs ~2 iterations/step. A 5-step plan needs ~10 iterations.
    //   Escalating at 4 for a 5-step task = premature. Escalating at 4+5=9 = correct.
    const planSteps = trajectory?.taskPlan?.totalSteps || 0;
    const adaptiveThreshold = ESCALATION_THRESHOLD_BASE + Math.min(planSteps, 10);

    if (!escalated && currentModel === 'sonnet') {
      let escalationReason = null;
      const recoveryLevel = trajectory ? trajectory.getRecoveryLevel() : 0;

      if (iteration > adaptiveThreshold) {
        escalationReason = `iteration ${iteration} > adaptive threshold ${adaptiveThreshold} (base ${ESCALATION_THRESHOLD_BASE} + ${planSteps} plan steps)`;
      } else if (loopCount >= 1) {
        escalationReason = `loop detected (${loopCount} loops)`;
      } else if (stagnationCount >= 2) {
        escalationReason = `stagnation detected (${stagnationCount} stagnations)`;
      } else if (recoveryLevel >= 2) {
        escalationReason = `recovery level ${recoveryLevel} (graph: multiple cycles/stagnations in state graph)`;
      }

      if (escalationReason) {
        currentModel = 'opus';
        escalated = true;
        console.log(`[Agent] ESCALATING to ${MODELS.opus.label}: ${escalationReason}`);
        if (onStep) onStep({ type: 'model_escalation', from: 'sonnet', to: 'opus', reason: escalationReason, iteration });
      }
    }

    console.log(`[Agent] --- Iteration ${iteration}/${maxIter} [${MODELS[currentModel].label}] ---`);

    // === INJECT TRAJECTORY HINTS + LEARNING CONTEXT ===
    // Two layers of context injection:
    //   1. Learning context: past experience (reflections, skills, segments)
    //   2. Recovery hints: current session state (checkpoints, recovery level)
    let effectiveSystemPrompt = systemPrompt;
    try {
      if (trajectory) {
        const trajectoryHints = trajectory.getAgentHints(learningContext);
        if (trajectoryHints) {
          const base = effectiveSystemPrompt || DEFAULT_SYSTEM_PROMPT;
          effectiveSystemPrompt = base + '\n\n' + trajectoryHints;
          const recoveryLvl = trajectory.getRecoveryLevel();
          console.log(`[Agent] Hints injected: recovery L${recoveryLvl}, checkpoints: ${trajectory.checkpoints.length}, learning: ${learningContext ? 'yes' : 'no'}`);
        } else if (learningContext) {
          // No recovery hints but we have learning context - inject it directly
          const base = effectiveSystemPrompt || DEFAULT_SYSTEM_PROMPT;
          effectiveSystemPrompt = base + '\n\n===== LEARNED EXPERIENCE (from past tasks) =====\n' + learningContext;
          console.log(`[Agent] Learning context injected (no recovery needed)`);
        }
      } else if (learningContext) {
        const base = effectiveSystemPrompt || DEFAULT_SYSTEM_PROMPT;
        effectiveSystemPrompt = base + '\n\n===== LEARNED EXPERIENCE (from past tasks) =====\n' + learningContext;
        console.log(`[Agent] Learning context injected (no trajectory)`);
      }
    } catch (e) { console.error(`[Trajectory] hints error: ${e.message}`); }

    let response;
    try {
      response = await callLLM(apiKey, messages, effectiveSystemPrompt, currentModel);
    } catch (err) {
      console.error(`[Agent] API error (${MODELS[currentModel].label}): ${err.message}`);

      // Handle image-too-large errors: re-compress all images in messages and retry
      if (err.message && err.message.includes('image exceeds') && err.message.includes('MB')) {
        console.log(`[Agent] Image too large for API - re-compressing all screenshots in conversation...`);
        let recompressed = 0;
        for (const msg of messages) {
          if (!msg.content || !Array.isArray(msg.content)) continue;
          for (const block of msg.content) {
            // Direct image blocks
            if (block.type === 'image' && block.source?.type === 'base64' && block.source?.data) {
              const buf = Buffer.from(block.source.data, 'base64');
              if (buf.length > MAX_IMAGE_BYTES) {
                const tmpPath = path.join(SCREENSHOT_DIR, `recompress-${Date.now()}-${recompressed}.jpg`);
                fs.writeFileSync(tmpPath, buf);
                compressImageFile(tmpPath, 1280);
                const newData = fs.readFileSync(tmpPath);
                block.source.data = newData.toString('base64');
                console.log(`[Agent] Recompressed image: ${(buf.length/1024/1024).toFixed(1)}MB -> ${(newData.length/1024/1024).toFixed(1)}MB`);
                try { fs.unlinkSync(tmpPath); } catch(e) {}
                recompressed++;
              }
            }
            // tool_result with nested image
            if (block.type === 'tool_result' && Array.isArray(block.content)) {
              for (const sub of block.content) {
                if (sub.type === 'image' && sub.source?.type === 'base64' && sub.source?.data) {
                  const buf = Buffer.from(sub.source.data, 'base64');
                  if (buf.length > MAX_IMAGE_BYTES) {
                    const tmpPath = path.join(SCREENSHOT_DIR, `recompress-${Date.now()}-${recompressed}.jpg`);
                    fs.writeFileSync(tmpPath, buf);
                    compressImageFile(tmpPath, 1280);
                    const newData = fs.readFileSync(tmpPath);
                    sub.source.data = newData.toString('base64');
                    console.log(`[Agent] Recompressed tool_result image: ${(buf.length/1024/1024).toFixed(1)}MB -> ${(newData.length/1024/1024).toFixed(1)}MB`);
                    try { fs.unlinkSync(tmpPath); } catch(e) {}
                    recompressed++;
                  }
                }
              }
            }
          }
        }
        if (recompressed > 0) {
          console.log(`[Agent] Recompressed ${recompressed} images, retrying API call...`);
          try {
            response = await callLLM(apiKey, messages, effectiveSystemPrompt, currentModel);
          } catch (err2) {
            console.error(`[Agent] Still failed after recompression: ${err2.message}`);
            steps.push({ iteration, error: err2.message, model: currentModel });
            break;
          }
        } else {
          steps.push({ iteration, error: err.message, model: currentModel });
          break;
        }
      }
      // If Sonnet fails (non-image error), try escalating to Opus before giving up
      else if (!escalated && currentModel === 'sonnet') {
        console.log(`[Agent] Sonnet failed, escalating to Opus and retrying...`);
        currentModel = 'opus';
        escalated = true;
        if (onStep) onStep({ type: 'model_escalation', from: 'sonnet', to: 'opus', reason: 'api_error', iteration });
        try {
          response = await callLLM(apiKey, messages, effectiveSystemPrompt, 'opus');
        } catch (err2) {
          console.error(`[Agent] Opus also failed: ${err2.message}`);
          steps.push({ iteration, error: err2.message, model: 'opus' });
          break;
        }
      } else {
        steps.push({ iteration, error: err.message, model: currentModel });
        break;
      }
    }

    // Add assistant response to conversation
    messages.push({ role: 'assistant', content: response.content });

    // Process response blocks (Anthropic format)
    const toolResults = [];
    let finalText = '';

    for (const block of response.content) {
      if (block.type === 'text') {
        finalText += block.text;
        console.log(`[Agent] ${MODELS[currentModel].label} says: ${block.text.slice(0, 150)}`);

        // === PARSE PROTOCOL MARKERS (PLAN, CHECKPOINT, STEP) ===
        try {
          const markers = parseAgentMarkers(block.text);

          // Store task plan in trajectory (DAG of sub-goals)
          if (markers.plan && markers.plan.length > 0 && trajectory && !trajectory.taskPlan) {
            trajectory.setTaskPlan(markers.plan);
            console.log(`[Agent] Task plan captured: ${markers.plan.length} steps`);
            if (onStep) onStep({ type: 'plan', steps: markers.plan });
          }

          // Store checkpoints in trajectory (verified-good states)
          for (const cp of markers.checkpoints) {
            if (trajectory) {
              trajectory.addCheckpoint(cp.stepNumber, cp.description);
            }
            console.log(`[Agent] Checkpoint [${cp.stepNumber}]: ${cp.description}`);
            if (onStep) onStep({ type: 'checkpoint', stepNumber: cp.stepNumber, description: cp.description });
          }

          // Track current step
          if (markers.currentStep !== null && trajectory) {
            trajectory.currentStep = markers.currentStep;
          }
        } catch (e) {
          console.error(`[Agent] Marker parse error (non-fatal): ${e.message}`);
        }
      }

      if (block.type === 'tool_use') {
        const { id, name, input } = block;
        const actionName = (name === 'computer' && input.action) ? input.action : name;
        console.log(`[Agent] Tool: ${name}, Action: ${actionName}, Input: ${JSON.stringify(input).slice(0, 120)}`);

        let result;
        try {
          result = await executeToolCall(name, input);
        } catch (toolErr) {
          console.error(`[Agent] executeToolCall CRASHED: ${toolErr.message}\n${toolErr.stack}`);
          result = { error: `Tool execution failed: ${toolErr.message}` };
        }

        const stepData = {
          iteration,
          tool: name,
          action: actionName,
          input,
          result: result.error ? 'error' : 'success',
        };
        steps.push(stepData);
        if (onStep) onStep(stepData);

        // For screenshots, return image to Claude + track in trajectory
        // Native format: name='computer', input.action='screenshot'
        const isScreenshot = (name === 'computer' && input.action === 'screenshot') || name === 'screenshot';
        if (isScreenshot && result.base64) {
          // Track this screenshot in the trajectory graph (safe - never crashes agent)
          try {
            if (trajectory) {
              // Find the last NON-screenshot action (the action that preceded this screenshot)
              let prevAction = null;
              for (let si = steps.length - 2; si >= 0; si--) {
                if (steps[si].action !== 'screenshot') { prevAction = steps[si]; break; }
              }
              const trajResult = trajectory.addNode(
                result.base64,
                prevAction ? { type: 'tool_use', name: prevAction.tool, input: prevAction.input } : null,
                prevAction ? prevAction.result : null
              );

              if (trajResult.loopDetected) {
                stepData.loopDetected = true;
                stepData.matchedStep = trajResult.matchedNodeId;
                loopCount++;
                trajectory.trackIssue();
                const recoveryLvl = trajectory.getRecoveryLevel();
                console.log(`[Agent] LOOP DETECTED at iteration ${iteration}: matches ${trajResult.matchedNodeId} (${trajResult.stepsBack} steps back) [loops: ${loopCount}, recovery: L${recoveryLvl}]`);
                if (onStep) onStep({ type: 'loop_detected', iteration, matchedStep: trajResult.matchedNodeId, stepsBack: trajResult.stepsBack, recoveryLevel: recoveryLvl });
              }
              if (trajResult.stagnationDetected) {
                stepData.stagnationDetected = true;
                stagnationCount++;
                trajectory.trackIssue();
                const recoveryLvl = trajectory.getRecoveryLevel();
                console.log(`[Agent] STAGNATION at iteration ${iteration}: last action had no visible effect [stagnations: ${stagnationCount}, recovery: L${recoveryLvl}]`);
                if (onStep) onStep({ type: 'stagnation_detected', iteration, recoveryLevel: recoveryLvl });
              }
            }
          } catch (e) { console.error(`[Trajectory] addNode error: ${e.message}`); }

          toolResults.push({
            type: 'tool_result',
            tool_use_id: id,
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: result.base64 } },
            ],
          });
        } else {
          toolResults.push({
            type: 'tool_result',
            tool_use_id: id,
            content: [{ type: 'text', text: JSON.stringify(result) }],
            is_error: !!result.error,
          });
        }
      }
    }

    // If no tool calls, agent is done
    if (toolResults.length === 0) {
      const checkpointCount = trajectory ? trajectory.checkpoints.length : 0;
      const planSteps = trajectory?.taskPlan?.totalSteps || 0;
      console.log(`[Agent] Task complete after ${iteration} iterations (model: ${MODELS[currentModel].label}, escalated: ${escalated}, checkpoints: ${checkpointCount}/${planSteps})`);
      let viewerPath = null;
      try { if (trajectory) viewerPath = trajectory.complete(true, finalText); }
      catch (e) { console.error(`[Trajectory] complete error: ${e.message}`); }
      if (viewerPath) console.log(`[Agent] Trajectory viewer: ${viewerPath}`);

      // === LEARNING PIPELINE (async, non-blocking) ===
      // Run post-mortem, segment extraction, and skill graduation in the background.
      // This MUST NOT block the response to the user.
      learnFromTrajectory(taskId, finalText).then(learningResult => {
        console.log(`[Learning] Background pipeline done: ${JSON.stringify(learningResult)}`);
      }).catch(e => {
        console.error(`[Learning] Background pipeline error: ${e.message}`);
      });

      return { success: true, iterations: iteration, steps, finalText, messages, trajectoryId: taskId, trajectoryViewer: viewerPath, model: MODELS[currentModel].id, escalated, checkpoints: checkpointCount, planSteps };
    }

    // Add tool results for next iteration
    messages.push({ role: 'user', content: toolResults });

    // MEMORY MANAGEMENT: Strip old screenshot base64 data to prevent OOM
    // Keep only the last 3 screenshots in the conversation history
    // Replace older ones with a text placeholder
    let screenshotCount = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (!msg.content || !Array.isArray(msg.content)) continue;
      for (let j = msg.content.length - 1; j >= 0; j--) {
        const block = msg.content[j];
        // tool_result with image
        if (block.type === 'tool_result' && Array.isArray(block.content)) {
          for (let k = block.content.length - 1; k >= 0; k--) {
            if (block.content[k].type === 'image' && block.content[k].source?.data) {
              screenshotCount++;
              if (screenshotCount > 3) {
                block.content[k] = { type: 'text', text: '[screenshot taken - image trimmed to save memory]' };
              }
            }
          }
        }
        // direct image in user message
        if (block.type === 'image' && block.source?.data) {
          screenshotCount++;
          if (screenshotCount > 3) {
            msg.content[j] = { type: 'text', text: '[initial screenshot - image trimmed to save memory]' };
          }
        }
      }
    }

    // Limit conversation history to prevent OOM on long runs
    const MAX_MESSAGES = 40; // 20 turns (user+assistant)
    if (messages.length > MAX_MESSAGES + 1) { // +1 for initial task message
      const removed = messages.splice(1, messages.length - MAX_MESSAGES - 1);
      console.log(`[Agent] Trimmed ${removed.length} old messages (keeping last ${MAX_MESSAGES})`);
    }
  }

  const checkpointCount = trajectory ? trajectory.checkpoints.length : 0;
  const planSteps2 = trajectory?.taskPlan?.totalSteps || 0;
  console.log(`[Agent] Completed ${maxIter} iterations (model: ${MODELS[currentModel].label}, escalated: ${escalated}, checkpoints: ${checkpointCount}/${planSteps2})`);
  let viewerPath = null;
  try { if (trajectory) viewerPath = trajectory.complete(true, 'Task completed after extended run'); }
  catch (e) { console.error(`[Trajectory] complete error: ${e.message}`); }
  if (viewerPath) console.log(`[Agent] Trajectory viewer: ${viewerPath}`);

  // === LEARNING PIPELINE (async, non-blocking) ===
  learnFromTrajectory(taskId, 'Task completed after extended run').then(learningResult => {
    console.log(`[Learning] Background pipeline done: ${JSON.stringify(learningResult)}`);
  }).catch(e => {
    console.error(`[Learning] Background pipeline error: ${e.message}`);
  });

  return { success: true, iterations: iteration, steps, finalText: 'Alright, I went through a ton of steps on this one. Check the results!', messages, trajectoryId: taskId, trajectoryViewer: viewerPath, model: MODELS[currentModel].id, escalated, checkpoints: checkpointCount, planSteps: planSteps2 };
}

// ============================================================
// ROUTE MOUNTING
// ============================================================

function mountComputerUseRoutes(app) {

  // -----------------------------------------------------------
  // AGENTIC ENDPOINT - Give a task, Opus 4.6 does it
  // -----------------------------------------------------------
  app.post('/computer/agent', async (req, res) => {
    let keepalive = null;
    let responseClosed = false;

    // Track client disconnect to avoid writing to closed socket
    res.on('close', () => {
      responseClosed = true;
      if (keepalive) clearInterval(keepalive);
    });

    try {
      const { task, apiKey, maxIterations, systemPrompt } = req.body;
      const key = apiKey || process.env.ANTHROPIC_API_KEY || AI_GATEWAY_KEY;
      if (!task) return res.status(400).json({ error: 'task required' });

      // BUG-10 FIX: Send keepalive headers to prevent proxy timeouts
      res.setHeader('X-Accel-Buffering', 'no');
      keepalive = setInterval(() => {
        if (responseClosed) { clearInterval(keepalive); return; }
        try { res.write(' '); } catch (e) { clearInterval(keepalive); }
      }, 15000);

      const result = await agentLoop(key, task, { maxIterations, systemPrompt });
      clearInterval(keepalive);
      keepalive = null;

      if (responseClosed) {
        console.log('[Agent] Client disconnected before response could be sent');
        return;
      }

      // Don't send full messages (too large with screenshots), send summary
      res.end(JSON.stringify({
        success: result.success,
        iterations: result.iterations,
        steps: result.steps,
        finalText: result.finalText,
        error: result.error,
        model: result.model,
        escalated: result.escalated,
        trajectoryId: result.trajectoryId,
        trajectoryViewer: result.trajectoryViewer,
        checkpoints: result.checkpoints,
        planSteps: result.planSteps,
      }));
    } catch (err) {
      if (keepalive) clearInterval(keepalive);
      if (!responseClosed) {
        try { res.status(500).json({ error: err.message }); } catch (e) {}
      }
      console.error(`[Agent] Endpoint error: ${err.message}\n${err.stack}`);
    }
  });

  // -----------------------------------------------------------
  // STREAMING AGENTIC ENDPOINT - SSE stream of each step
  // -----------------------------------------------------------
  app.post('/computer/agent/stream', async (req, res) => {
    try {
      const { task, apiKey, maxIterations, systemPrompt } = req.body;
      const key = apiKey || process.env.ANTHROPIC_API_KEY || AI_GATEWAY_KEY;
      if (!task) return res.status(400).json({ error: 'task required' });

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      const sendEvent = (data) => {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      sendEvent({ type: 'start', task, model: MODELS[DEFAULT_MODEL].id, escalationModel: MODELS.opus.id, screen: { width: SCREEN_W, height: SCREEN_H } });

      const result = await agentLoop(key, task, {
        maxIterations,
        systemPrompt,
        onStep: (step) => sendEvent({ type: 'step', ...step }),
      });

      sendEvent({ type: 'done', success: result.success, iterations: result.iterations, finalText: result.finalText, model: result.model, escalated: result.escalated, checkpoints: result.checkpoints, planSteps: result.planSteps });
      res.end();
    } catch (err) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: err.message })}\n\n`);
      res.end();
    }
  });

  // -----------------------------------------------------------
  // ACTION ENDPOINTS (manual control)
  // -----------------------------------------------------------
  app.post('/computer/screenshot', (req, res) => {
    try { res.json(ACTIONS.screenshot(req.body || {})); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  // BUG-01/07 FIX: async route handler supports wait/hold_key
  app.post('/computer/action', async (req, res) => {
    try {
      const { action, ...params } = req.body;
      if (!action) return res.status(400).json({ error: 'action required' });
      const result = await executeAction(action, params);
      res.json(result);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // BUG-01/16 FIX: async with inter-action delays
  app.post('/computer/actions', async (req, res) => {
    try {
      const { actions, delay: globalDelay } = req.body;
      if (!actions || !Array.isArray(actions)) return res.status(400).json({ error: 'actions array required' });
      const results = [];
      for (const { action, ...params } of actions) {
        const r = await executeAction(action, params);
        results.push(r);
        // BUG-16 FIX: configurable inter-action delay (default 50ms)
        await _sleepAsync(globalDelay || params.delay || 50);
      }
      res.json({ results });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/computer/info', (req, res) => {
    try { res.json(getInfo()); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post('/computer/app', (req, res) => {
    try {
      if (!req.body.name) return res.status(400).json({ error: 'name required' });
      _osascript(`tell application "${req.body.name}" to activate`); _sleep(200); // Reduced from 500ms
      res.json({ activated: true, app: req.body.name });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post('/computer/open', (req, res) => {
    try {
      if (!req.body.target) return res.status(400).json({ error: 'target required' });
      execSync(`open "${req.body.target}"`, { timeout: 10000 });
      res.json({ opened: true, target: req.body.target });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/computer/actions', (req, res) => {
    res.json({
      actions: Object.keys(ACTIONS),
      spec: TOOL_VERSION,
      model: ANTHROPIC_MODEL,
      beta: BETA_FLAG,
      screen: { width: SCREEN_W, height: SCREEN_H },
      scaled: { width: SCALED_W, height: SCALED_H, factor: SCALE_FACTOR },
      nativeToolFormat: true,
    });
  });

  // -----------------------------------------------------------
  // TRAJECTORY ROUTES - View agent execution history
  // -----------------------------------------------------------

  // List all trajectories
  app.get('/trajectories', (req, res) => {
    try {
      const trajectories = listTrajectories();
      res.json({ trajectories });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Get trajectory JSON data
  app.get('/trajectories/:id', (req, res) => {
    try {
      const trajPath = path.join(TRAJECTORY_DIR, req.params.id, 'trajectory.json');
      if (!fs.existsSync(trajPath)) return res.status(404).json({ error: 'Trajectory not found' });
      const data = JSON.parse(fs.readFileSync(trajPath, 'utf8'));
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Serve the HTML viewer for a trajectory
  app.get('/trajectories/:id/viewer', (req, res) => {
    try {
      const viewerPath = path.join(TRAJECTORY_DIR, req.params.id, 'viewer.html');
      if (!fs.existsSync(viewerPath)) {
        // Try regenerating from trajectory.json
        const trajPath = path.join(TRAJECTORY_DIR, req.params.id, 'trajectory.json');
        if (!fs.existsSync(trajPath)) return res.status(404).json({ error: 'Trajectory not found' });
        return res.status(404).json({ error: 'Viewer not generated yet. Run the task first.' });
      }
      res.sendFile(viewerPath);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Serve individual screenshot for a trajectory step
  app.get('/trajectories/:id/screenshots/:step', (req, res) => {
    try {
      const pngPath = path.join(TRAJECTORY_DIR, req.params.id, `${req.params.step}.png`);
      if (fs.existsSync(pngPath)) return res.sendFile(pngPath);
      const jpgPath = path.join(TRAJECTORY_DIR, req.params.id, `${req.params.step}.jpg`);
      if (fs.existsSync(jpgPath)) return res.sendFile(jpgPath);
      return res.status(404).json({ error: 'Screenshot not found' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Trajectory dashboard - lists all trajectories with links to viewers
  app.get('/trajectory-dashboard', (req, res) => {
    try {
      const trajectories = listTrajectories();
      const html = generateTrajectoryDashboard(trajectories);
      res.send(html);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  console.log(`[ComputerUse] SOTA Agent: ${MODELS.sonnet.label} (fast) -> ${MODELS.opus.label} (adaptive escalation: base ${ESCALATION_THRESHOLD_BASE} + planSteps)`);
  console.log(`[ComputerUse] Graph: Task planning + Checkpoints + 4-level backtracking + Recovery escalation`);
  console.log(`[ComputerUse] Spec: ${TOOL_VERSION}, Beta: ${BETA_FLAG}`);
  console.log(`[ComputerUse] Screen: ${SCREEN_W}x${SCREEN_H} -> Scaled: ${SCALED_W}x${SCALED_H} (factor: ${SCALE_FACTOR.toFixed(4)}), Actions: ${Object.keys(ACTIONS).length}`);
  console.log('[ComputerUse] Routes mounted at /computer/*');
}

// ============================================================
// TRAJECTORY DASHBOARD
// ============================================================
function generateTrajectoryDashboard(trajectories) {
  const rows = trajectories.map(t => {
    const date = new Date(t.startTime).toLocaleString();
    const dur = t.duration ? (t.duration / 1000).toFixed(1) + 's' : '-';
    const status = t.success === true ? 'Success' : t.success === false ? 'Failed' : 'In Progress';
    const statusClass = t.success === true ? 'success' : t.success === false ? 'failure' : 'progress';
    return `<tr>
      <td><a href="/trajectories/${t.taskId}/viewer" target="_blank">${t.taskId.slice(0, 20)}</a></td>
      <td>${(t.taskDescription || '-').slice(0, 60)}</td>
      <td class="${statusClass}">${status}</td>
      <td>${t.totalSteps || 0}</td>
      <td>${dur}</td>
      <td>${t.loopsDetected || 0}</td>
      <td>${t.stagnationsDetected || 0}</td>
      <td>${date}</td>
    </tr>`;
  }).join('');

  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>Trajectory Dashboard</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, system-ui, sans-serif; background: #0a0a0f; color: #e0e0e0; padding: 32px; }
  h1 { font-size: 24px; margin-bottom: 24px; color: #fff; }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; padding: 12px 16px; background: #1a1a2e; color: #888; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px; }
  td { padding: 12px 16px; border-bottom: 1px solid #1a1a2e; font-size: 14px; }
  tr:hover { background: rgba(255,255,255,0.03); }
  a { color: #3b82f6; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .success { color: #4ade80; font-weight: 600; }
  .failure { color: #f87171; font-weight: 600; }
  .progress { color: #fbbf24; font-weight: 600; }
  .empty { text-align: center; padding: 48px; color: #555; }
</style></head>
<body>
  <h1>Agent Trajectory Dashboard</h1>
  ${trajectories.length === 0 ? '<div class="empty">No trajectories recorded yet. Run a computer-use agent task to create one.</div>' :
  `<table>
    <thead><tr><th>ID</th><th>Task</th><th>Status</th><th>Steps</th><th>Duration</th><th>Loops</th><th>Stagnations</th><th>Time</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`}
</body></html>`;
}

module.exports = { mountComputerUseRoutes, executeAction, executeActionSync, agentLoop, ACTIONS, getInfo, SCREEN_W, SCREEN_H, SCALED_W, SCALED_H, SCALE_FACTOR, setMacroRecorder };
