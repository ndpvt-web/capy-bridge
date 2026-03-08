// voice-power-resize.js
// 1. Add POST /voice/power endpoint (stop/start capy-voice.js)
// 2. Auto-pause voice agent when meeting/proxy starts
// 3. Add power button + dynamic resize to overlay
const fs = require('fs');
const path = require('path');

// ============================================================
// PART 1: Add /voice/power endpoint to voice-assistant.js
// ============================================================
const vaFile = '/Users/nivesh/capy-bridge/modules/voice-assistant.js';
let va = fs.readFileSync(vaFile, 'utf8');
let vaFixes = 0;

// Find the mic toggle endpoint and add power endpoint after it
const micStatusEndpoint = `app.get('/voice/mic/status', (req, res) => {
    res.json({ muted: micMuted });
  });`;

if (va.includes(micStatusEndpoint) && !va.includes('/voice/power')) {
  const powerEndpoint = `app.get('/voice/mic/status', (req, res) => {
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
      // Kill all sox processes from voice agent first
      require('child_process').execSync('pkill -f "sox -d.*capy-voice"', { stdio: 'pipe', timeout: 3000 });
    } catch (e) {}
    try {
      require('child_process').execSync('pkill -TERM -f "node capy-voice.js"', { stdio: 'pipe', timeout: 3000 });
      voiceAgentStopped = true;
      console.log('[Voice Power] Agent STOPPED' + (reason ? ' (' + reason + ')' : ''));
      emitOverlayEvent({ type: 'voice_power', running: false, reason: reason || 'manual' });
      return true;
    } catch (e) {
      console.warn('[Voice Power] Stop failed:', e.message);
      return false;
    }
  }

  function startVoiceAgent(reason) {
    if (isVoiceAgentRunning()) {
      voiceAgentStopped = false;
      return true;
    }
    try {
      const proc = require('child_process').spawn('node', ['capy-voice.js'], {
        cwd: '/Users/nivesh/capy-bridge',
        detached: true,
        stdio: 'ignore',
      });
      proc.unref();
      voiceAgentStopped = false;
      voiceAutoStopped = false;
      console.log('[Voice Power] Agent STARTED' + (reason ? ' (' + reason + ')' : ''));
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
  app._voicePower = { autoStopForMeeting, autoRestartAfterMeeting, isVoiceAgentRunning };`;

  va = va.replace(micStatusEndpoint, powerEndpoint);
  vaFixes++;
  console.log('[VA] Added /voice/power endpoint + auto-pause helpers');
}

if (vaFixes > 0) {
  fs.writeFileSync(vaFile, va);
  try {
    require('child_process').execSync('node -c "' + vaFile + '"', { stdio: 'pipe' });
    console.log('[VA] Syntax OK');
  } catch (e) {
    console.error('[VA] SYNTAX ERROR:', e.stderr ? e.stderr.toString().slice(0, 300) : e.message);
  }
}

// ============================================================
// PART 2: Auto-pause in meeting-notes.js
// ============================================================
const mnFile = '/Users/nivesh/capy-bridge/modules/meeting-notes.js';
let mn = fs.readFileSync(mnFile, 'utf8');
let mnFixes = 0;

// Add auto-stop at start of recording
const meetingStartMarker = `this.status = 'recording';`;
if (mn.includes(meetingStartMarker) && !mn.includes('_voicePower')) {
  mn = mn.replace(meetingStartMarker, `this.status = 'recording';
      // Auto-pause voice agent to prevent interference
      if (app._voicePower) app._voicePower.autoStopForMeeting('meeting-notes');`);
  mnFixes++;
  console.log('[MN] Added auto-stop voice agent on meeting start');
}

// Add auto-restart at stop
const meetingStopMarker = `this.status = 'done';`;
if (mn.includes(meetingStopMarker) && !mn.includes('autoRestartAfterMeeting')) {
  mn = mn.replace(meetingStopMarker, `this.status = 'done';
      // Auto-restart voice agent
      if (app._voicePower) app._voicePower.autoRestartAfterMeeting('meeting-notes');`);
  mnFixes++;
  console.log('[MN] Added auto-restart voice agent on meeting stop');
}

if (mnFixes > 0) {
  fs.writeFileSync(mnFile, mn);
  try {
    require('child_process').execSync('node -c "' + mnFile + '"', { stdio: 'pipe' });
    console.log('[MN] Syntax OK');
  } catch (e) {
    console.error('[MN] SYNTAX ERROR:', e.stderr ? e.stderr.toString().slice(0, 300) : e.message);
  }
}

// ============================================================
// PART 3: Auto-pause in meeting-proxy.js
// ============================================================
const mpFile = '/Users/nivesh/capy-bridge/modules/meeting-proxy.js';
let mp = fs.readFileSync(mpFile, 'utf8');
let mpFixes = 0;

// Add auto-stop at proxy start
const proxyStartMarker = `this.status = 'active';`;
if (mp.includes(proxyStartMarker) && !mp.includes('_voicePower')) {
  mp = mp.replace(proxyStartMarker, `this.status = 'active';
      // Auto-pause voice agent to prevent interference
      if (app._voicePower) app._voicePower.autoStopForMeeting('meeting-proxy');`);
  mpFixes++;
  console.log('[MP] Added auto-stop voice agent on proxy start');
}

// Add auto-restart at proxy stop
const proxyStopMarker = `this.status = 'stopped';`;
if (mp.includes(proxyStopMarker) && !mp.includes('autoRestartAfterMeeting')) {
  mp = mp.replace(proxyStopMarker, `this.status = 'stopped';
      // Auto-restart voice agent
      if (app._voicePower) app._voicePower.autoRestartAfterMeeting('meeting-proxy');`);
  mpFixes++;
  console.log('[MP] Added auto-restart voice agent on proxy stop');
}

if (mpFixes > 0) {
  fs.writeFileSync(mpFile, mp);
  try {
    require('child_process').execSync('node -c "' + mpFile + '"', { stdio: 'pipe' });
    console.log('[MP] Syntax OK');
  } catch (e) {
    console.error('[MP] SYNTAX ERROR:', e.stderr ? e.stderr.toString().slice(0, 300) : e.message);
  }
}

// ============================================================
// PART 4: Overlay — power button + dynamic resize
// ============================================================
const ovFile = '/Users/nivesh/capy-bridge/voice-overlay.html';
let ov = fs.readFileSync(ovFile, 'utf8');
let ovFixes = 0;

// 4A: Add power button CSS
const powerCSS = `
    /* Voice agent power button */
    .hbtn.power {
      position: relative;
    }
    .hbtn.power.off {
      color: var(--tint-red);
      background: rgba(255,69,58,0.15);
      border-color: rgba(255,69,58,0.3);
    }
    .hbtn.power svg { width: 14px; height: 14px; }
    .power-indicator {
      position: absolute;
      bottom: 2px;
      right: 2px;
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: var(--tint-green);
    }
    .hbtn.power.off .power-indicator {
      background: var(--tint-red);
    }
`;
const powerCSSMarker = `/* ============ FEATURE BAR`;
if (ov.includes(powerCSSMarker) && !ov.includes('.hbtn.power')) {
  ov = ov.replace(powerCSSMarker, powerCSS + '\n    ' + powerCSSMarker);
  ovFixes++;
  console.log('[OV] Added power button CSS');
}

// 4B: Add power button to header (before minimize)
const oldMinBtn = `<button class="hbtn" id="btnMin" title="Minimize to tab">&#8722;</button>`;
const newMinBtn = `<button class="hbtn power" id="btnPower" title="Stop/Start Capy Voice Agent">
          <svg viewBox="0 0 16 16"><path d="M8 1v6h1V1H8zM4.354 4.354a.5.5 0 0 0-.708 0 6.5 6.5 0 1 0 8.708 0 .5.5 0 0 0-.708.708 5.5 5.5 0 1 1-7.292 0 .5.5 0 0 0 0-.708z" fill="currentColor"/><path d="M7.5 1h1v6h-1z" fill="currentColor"/></svg>
          <span class="power-indicator"></span>
        </button>
        <button class="hbtn" id="btnMin" title="Minimize to tab">&#8722;</button>`;
if (ov.includes(oldMinBtn) && !ov.includes('btnPower')) {
  ov = ov.replace(oldMinBtn, newMinBtn);
  ovFixes++;
  console.log('[OV] Added power button to header');
}

// 4C: Add JS — power button handler + dynamic resize
const jsInsertMarker = `// Fetch initial mic state on load`;
if (ov.includes(jsInsertMarker) && !ov.includes('btnPower')) {
  const powerJS = `// ============================================================
    // VOICE AGENT POWER CONTROL
    // ============================================================
    const $btnPower = $('btnPower');
    let voiceAgentRunning = true;

    function setVoicePowerUI(running) {
      voiceAgentRunning = running;
      if ($btnPower) {
        $btnPower.classList.toggle('off', !running);
        $btnPower.title = running ? 'Stop Capy Voice Agent' : 'Start Capy Voice Agent';
      }
    }

    if ($btnPower) {
      $btnPower.onclick = async () => {
        const action = voiceAgentRunning ? 'stop' : 'start';
        setVoicePowerUI(!voiceAgentRunning); // Optimistic
        try {
          const res = await fetch(API_BASE + '/voice/power', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
            body: JSON.stringify({ action }),
          });
          if (res.ok) {
            const data = await res.json();
            setVoicePowerUI(data.running);
          }
        } catch (e) {
          setVoicePowerUI(!voiceAgentRunning); // Revert
        }
      };
    }

    // Fetch initial voice agent state
    fetch(API_BASE + '/voice/power', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).then(r => r.json()).then(d => setVoicePowerUI(d.running)).catch(() => {});

    // ============================================================
    // DYNAMIC OVERLAY RESIZE
    // ============================================================
    const HEADER_HEIGHT = 52;    // header row
    const FEATURE_BAR_HEIGHT = 38; // feature bar row
    const BASE_HEIGHT = HEADER_HEIGHT + FEATURE_BAR_HEIGHT + 8; // minimum
    const MAX_HEIGHT = 520;

    function requestResize(height) {
      const clamped = Math.max(BASE_HEIGHT, Math.min(height, MAX_HEIGHT));
      if (IS_NATIVE && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.overlay) {
        window.webkit.messageHandlers.overlay.postMessage({ action: 'resize', height: clamped });
      }
    }

    // Observe body-area for content changes
    let _resizeDebounce = null;
    function updateOverlaySize() {
      clearTimeout(_resizeDebounce);
      _resizeDebounce = setTimeout(() => {
        const shell = $('shell');
        if (!shell) return;
        // Measure actual content height
        const contentHeight = shell.scrollHeight;
        requestResize(contentHeight);
      }, 100);
    }

    // MutationObserver for DOM changes
    const bodyArea = $('bodyArea');
    if (bodyArea && IS_NATIVE) {
      const resizeObserver = new MutationObserver(updateOverlaySize);
      resizeObserver.observe(bodyArea, { childList: true, subtree: true, attributes: true, characterData: true });
      // Also watch for panel visibility changes
      const panels = bodyArea.querySelectorAll('.meet-panel, .proxy-panel, .gcard, .steps-wrap, .result-wrap');
      panels.forEach(p => resizeObserver.observe(p, { attributes: true, attributeFilter: ['class', 'style'] }));
    }

    // Trigger resize on panel open/close
    const origAddVis = Element.prototype.classList.add;
    const origRemVis = Element.prototype.classList.remove;
    // Simpler approach: trigger resize after known panel toggles
    function afterPanelToggle() {
      if (IS_NATIVE) setTimeout(updateOverlaySize, 50);
    }

    ` + jsInsertMarker;
  ov = ov.replace(jsInsertMarker, powerJS);
  ovFixes++;
  console.log('[OV] Added power button JS + dynamic resize');
}

// 4D: Hook resize calls into existing panel toggles
// After meetingPanel.classList.add('vis') → trigger resize
ov = ov.replace(
  /\$meetingPanel\.classList\.add\('vis'\)/g,
  "$meetingPanel.classList.add('vis'); afterPanelToggle()"
);
ov = ov.replace(
  /\$meetingPanel\.classList\.remove\('vis'\)/g,
  "$meetingPanel.classList.remove('vis'); afterPanelToggle()"
);
ov = ov.replace(
  /\$proxyPanel\.classList\.add\('vis'\)/g,
  "$proxyPanel.classList.add('vis'); afterPanelToggle()"
);
ov = ov.replace(
  /\$proxyPanel\.classList\.remove\('vis'\)/g,
  "$proxyPanel.classList.remove('vis'); afterPanelToggle()"
);
ovFixes++;
console.log('[OV] Hooked resize into panel toggles');

// 4E: Handle voice_power SSE events
const sseMarker = `// proxyPanel reset`;
if (ov.includes(sseMarker) && !ov.includes('voice_power')) {
  ov = ov.replace(sseMarker, `// Voice power state
        if (msg.type === 'voice_power') {
          setVoicePowerUI(msg.running);
        }
        // proxyPanel reset`);
  ovFixes++;
  console.log('[OV] Added voice_power SSE handler');
}

// 4F: Auto-update power button when meeting/proxy starts
// When toggleMeeting or toggleProxy activates, the voice agent auto-stops via server
// The SSE event will update the UI

if (ovFixes > 0) {
  fs.writeFileSync(ovFile, ov);
  console.log('[OV] ' + ovFixes + ' sections updated');
}

console.log('\n=== SUMMARY ===');
console.log('VA:', vaFixes, 'fixes');
console.log('MN:', mnFixes, 'fixes');
console.log('MP:', mpFixes, 'fixes');
console.log('OV:', ovFixes, 'fixes');
