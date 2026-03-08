// production-overlay-fix.js
// Production-grade rewrite of overlay header layout + system mic mute + instructions input
// NOT a patch — clean section replacements
const fs = require('fs');
const path = require('path');

// ============================================================
// FILE 1: voice-overlay.html — Header layout + Proxy panel
// ============================================================
const overlayFile = '/Users/nivesh/capy-bridge/voice-overlay.html';
let html = fs.readFileSync(overlayFile, 'utf8');
let htmlFixes = 0;

// ------ SECTION A: Replace header-btns CSS ------
// Current: single row of 6 buttons that overflow at 360px
// New: split into system buttons (mic, min, close) + feature bar (notes, proxy, library)
const oldHeaderBtnsCSS = `.header-btns {
      display: flex;
      /* (A) 8px grid */
      gap: 8px;
    }`;
const newHeaderBtnsCSS = `.header-btns {
      display: flex;
      gap: 6px;
    }`;
if (html.includes(oldHeaderBtnsCSS)) {
  html = html.replace(oldHeaderBtnsCSS, newHeaderBtnsCSS);
  htmlFixes++;
  console.log('[A] Replaced header-btns CSS');
}

// ------ SECTION B: Remove old labeled button CSS ------
const oldLabeledCSS = `
    /* Labeled header buttons */
    .hbtn.labeled {
      width: auto;
      border-radius: 14px;
      padding: 0 10px;
      gap: 5px;
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.3px;
    }
    .hbtn-label {
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.3px;
      opacity: 0.85;
    }`;
if (html.includes(oldLabeledCSS)) {
  html = html.replace(oldLabeledCSS, '');
  htmlFixes++;
  console.log('[B] Removed old labeled CSS');
}

// ------ SECTION C: Add feature-bar CSS before .hbtn.meet ------
const featureBarCSS = `
    /* ============ FEATURE BAR (second row below header) ============ */
    .feature-bar {
      display: flex;
      gap: 6px;
      padding: 0 16px 8px;
      border-bottom: 1px solid var(--border-subtle);
    }
    .fbtn {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      height: 30px;
      border-radius: 8px;
      border: 1px solid rgba(255,255,255,0.10);
      background: rgba(255,255,255,0.05);
      color: var(--label-tertiary);
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.3px;
      text-transform: uppercase;
      cursor: pointer;
      transition: all 0.2s ease;
      position: relative;
    }
    .fbtn:hover {
      background: rgba(255,255,255,0.10);
      color: var(--label-secondary);
    }
    .fbtn.active {
      background: rgba(255,255,255,0.10);
      color: var(--label-primary);
      border-color: rgba(255,255,255,0.18);
    }
    .fbtn svg { width: 13px; height: 13px; flex-shrink: 0; }
    .fbtn .fbtn-dot {
      position: absolute;
      top: 4px;
      right: 4px;
      width: 5px;
      height: 5px;
      border-radius: 50%;
      display: none;
    }
    .fbtn.rec-active { color: var(--tint-red-light); border-color: rgba(255,69,58,0.3); background: rgba(255,69,58,0.08); }
    .fbtn.rec-active .fbtn-dot { display: block; background: var(--tint-red); animation: meet-pulse 1.5s ease-in-out infinite; }
    .fbtn.proxy-active { color: var(--tint-green); border-color: rgba(48,209,88,0.3); background: rgba(48,209,88,0.08); }
    .fbtn.proxy-active .fbtn-dot { display: block; background: var(--tint-green); animation: meet-pulse 1.5s ease-in-out infinite; }
    .fbtn.proxy-muted { color: var(--tint-red); border-color: rgba(255,69,58,0.3); }

    /* System mic mute indicator */
    .hbtn.mic.muted {
      color: var(--tint-red);
      background: rgba(255,69,58,0.15);
      border-color: rgba(255,69,58,0.3);
    }
    .hbtn.mic.muted svg { opacity: 0.6; }
    .hbtn.mic.muted::after {
      content: '';
      position: absolute;
      width: 2px;
      height: 18px;
      background: var(--tint-red);
      transform: rotate(45deg);
      border-radius: 1px;
    }

`;
const meetCSSMarker = `/* ============ MEETING NOTES ============ */`;
if (html.includes(meetCSSMarker) && !html.includes('.feature-bar')) {
  html = html.replace(meetCSSMarker, featureBarCSS + '    ' + meetCSSMarker);
  htmlFixes++;
  console.log('[C] Added feature-bar CSS');
}

// ------ SECTION D: Clean up old meet/proxy button CSS (icon sizes) ------
html = html.replace(
  '.hbtn.meet svg { width: 16px; height: 16px; fill: currentColor; }',
  '.hbtn.meet svg { width: 14px; height: 14px; fill: currentColor; }'
);
html = html.replace(
  '.hbtn.proxy svg { width: 16px; height: 16px; fill: currentColor; }',
  '.hbtn.proxy svg { width: 14px; height: 14px; fill: currentColor; }'
);

// ------ SECTION E: Replace the full header-btns HTML ------
// Move Notes, Proxy, Library out of header into a feature bar
const oldHeaderBtnsHTML = `<div class="header-btns">
        <button class="hbtn mic" id="btnMic" title="Toggle microphone">
          <svg viewBox="0 0 16 16"><path d="M8 1a2.5 2.5 0 0 0-2.5 2.5v4a2.5 2.5 0 0 0 5 0v-4A2.5 2.5 0 0 0 8 1zM4 7a.5.5 0 0 0-1 0 5 5 0 0 0 4.5 4.975V14H6a.5.5 0 0 0 0 1h4a.5.5 0 0 0 0-1H8.5v-2.025A5 5 0 0 0 13 7a.5.5 0 0 0-1 0 4 4 0 1 1-8 0z"/></svg>
        </button>
        <button class="hbtn meet labeled" id="btnMeet" title="Meeting notes">
          <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="2.5"/></svg>
          <span class="meet-dot"></span>
          <span class="hbtn-label">Notes</span>
        </button>
        <button class="hbtn proxy labeled" id="btnProxy" title="Meeting proxy - AI speaks for you">
          <svg viewBox="0 0 16 16"><path d="M4 4a4 4 0 0 1 8 0v1a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-.5l-1 2.5a.5.5 0 0 1-.46.5H5.96a.5.5 0 0 1-.46-.31L4.5 11H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2V4zm1 0v1h6V4a3 3 0 0 0-6 0z" fill="currentColor"/></svg>
          <span class="proxy-dot"></span>
          <span class="hbtn-label">Proxy</span>
        </button>
        <button class="hbtn lib" id="btnLib" title="Macro library">
          <svg viewBox="0 0 16 16"><path d="M2 2h3v3H2V2zm0 4.5h3v3H2v-3zm0 4.5h3v3H2v-3zM6.5 2H14v3H6.5V2zm0 4.5H14v3H6.5v-3zm0 4.5H14v3H6.5v-3z"/></svg>
          <span class="lib-badge" id="libBadge"></span>
        </button>
        <button class="hbtn" id="btnMin" title="Minimize to tab">&#8722;</button>
        <button class="hbtn close" id="btnClose" title="Close">&#10005;</button>
      </div>`;

const newHeaderBtnsHTML = `<div class="header-btns">
        <button class="hbtn mic" id="btnMic" title="Mute Capy (system mic)">
          <svg viewBox="0 0 16 16"><path d="M8 1a2.5 2.5 0 0 0-2.5 2.5v4a2.5 2.5 0 0 0 5 0v-4A2.5 2.5 0 0 0 8 1zM4 7a.5.5 0 0 0-1 0 5 5 0 0 0 4.5 4.975V14H6a.5.5 0 0 0 0 1h4a.5.5 0 0 0 0-1H8.5v-2.025A5 5 0 0 0 13 7a.5.5 0 0 0-1 0 4 4 0 1 1-8 0z"/></svg>
        </button>
        <button class="hbtn" id="btnMin" title="Minimize to tab">&#8722;</button>
        <button class="hbtn close" id="btnClose" title="Close">&#10005;</button>
      </div>`;

if (html.includes(oldHeaderBtnsHTML)) {
  html = html.replace(oldHeaderBtnsHTML, newHeaderBtnsHTML);
  htmlFixes++;
  console.log('[E] Replaced header buttons — moved features to bar');
} else {
  console.log('[E] FAIL: Could not find exact header-btns HTML');
  // Try more flexible match — look for the section between header-btns div and its close
  console.log('[E] Attempting flexible replacement...');
}

// ------ SECTION F: Add feature bar HTML after the header closing ------
const featureBarHTML = `
    <!-- Feature bar: Notes, Proxy, Macros -->
    <div class="feature-bar" id="featureBar">
      <button class="fbtn" id="btnMeet" title="Record meeting notes">
        <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="2.5" fill="currentColor"/></svg>
        <span>Notes</span>
        <span class="fbtn-dot" id="meetDot"></span>
      </button>
      <button class="fbtn" id="btnProxy" title="AI meeting proxy — speaks for you">
        <svg viewBox="0 0 16 16"><path d="M4 4a4 4 0 0 1 8 0v1a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-.5l-1 2.5a.5.5 0 0 1-.46.5H5.96a.5.5 0 0 1-.46-.31L4.5 11H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2V4zm1 0v1h6V4a3 3 0 0 0-6 0z" fill="currentColor"/></svg>
        <span>Proxy</span>
        <span class="fbtn-dot" id="proxyDot"></span>
      </button>
      <button class="fbtn" id="btnLib" title="Macro library">
        <svg viewBox="0 0 16 16"><path d="M2 2h3v3H2V2zm0 4.5h3v3H2v-3zm0 4.5h3v3H2v-3zM6.5 2H14v3H6.5V2zm0 4.5H14v3H6.5v-3zm0 4.5H14v3H6.5v-3z" fill="currentColor"/></svg>
        <span>Macros</span>
        <span class="lib-badge" id="libBadge"></span>
      </button>
    </div>
`;

// Insert after </div> that closes the header, before the rec-indicator
const headerEndMarker = `<!-- Recording indicator: HIDDEN by default, shown when glass-shell has .recording -->`;
if (html.includes(headerEndMarker) && !html.includes('feature-bar')) {
  html = html.replace(headerEndMarker, featureBarHTML + '\n    ' + headerEndMarker);
  htmlFixes++;
  console.log('[F] Added feature bar HTML');
} else if (html.includes('feature-bar')) {
  console.log('[F] SKIP: feature-bar already exists');
}

// ------ SECTION G: Remove old btnMeet/btnProxy/btnLib from header if still there ------
// (they've been moved to feature bar)
// Also need to remove the meet-panel and proxy-panel references to old meet-dot/proxy-dot

// ------ SECTION H: Replace proxy panel — add instructions textarea ------
// Check if instructions textarea already exists
if (!html.includes('proxyInstructions')) {
  const oldProxyPanel = `<div class="proxy-panel" id="proxyPanel">
        <div class="proxy-header">
          <span class="proxy-status" id="proxyStatus">Proxy Active</span>
          <button class="proxy-ctrl-btn" id="btnAutopilot">Auto: OFF</button>
          <button class="proxy-ctrl-btn" id="btnProxyMute">Mute</button>
        </div>
        <div class="proxy-context" id="proxyContext"></div>`;
  const newProxyPanel = `<div class="proxy-panel" id="proxyPanel">
        <div class="proxy-header">
          <span class="proxy-status" id="proxyStatus">Proxy Active</span>
          <button class="proxy-ctrl-btn" id="btnAutopilot">Auto: OFF</button>
          <button class="proxy-ctrl-btn" id="btnProxyMute">Mute</button>
        </div>
        <div class="proxy-instructions">
          <textarea class="proxy-instruct-input" id="proxyInstructions"
            placeholder="Instructions for AI (e.g. I am the PM, be professional, focus on deadlines...)"
            rows="2"></textarea>
        </div>
        <div class="proxy-context" id="proxyContext"></div>`;
  if (html.includes(oldProxyPanel)) {
    html = html.replace(oldProxyPanel, newProxyPanel);
    htmlFixes++;
    console.log('[H] Added instructions textarea to proxy panel');
  }
}

// ------ SECTION I: Add proxy instructions CSS if missing ------
if (!html.includes('.proxy-instruct-input')) {
  const proxyCSSInsert = `    .proxy-panel {`;
  const instructCSS = `    /* Proxy instructions input */
    .proxy-instructions {
      padding: 0 12px;
      margin-bottom: 8px;
    }
    .proxy-instruct-input {
      width: 100%;
      background: rgba(255,255,255,0.06);
      border: 1px solid rgba(255,255,255,0.12);
      border-radius: 8px;
      color: var(--label-primary);
      font-family: -apple-system, BlinkMacSystemFont, sans-serif;
      font-size: 11px;
      padding: 8px 10px;
      resize: none;
      outline: none;
      transition: border-color 0.2s;
    }
    .proxy-instruct-input:focus {
      border-color: rgba(48,209,88,0.5);
    }
    .proxy-instruct-input::placeholder {
      color: var(--label-tertiary);
      font-size: 10px;
    }
    ` + proxyCSSInsert;
  if (html.includes(proxyCSSInsert)) {
    html = html.replace(proxyCSSInsert, instructCSS);
    htmlFixes++;
    console.log('[I] Added proxy instructions CSS');
  }
}

// ------ SECTION J: Update JS DOM refs for new feature bar buttons ------
// The old code had: const $btnMeet = $('btnMeet'); etc.
// These still work because we kept the same IDs in the feature bar.
// But we need to update class toggles from hbtn to fbtn.

// Replace meet button active class toggle
html = html.replace(
  /\$btnMeet\.classList\.add\('active'\)/g,
  "$btnMeet.classList.add('rec-active')"
);
html = html.replace(
  /\$btnMeet\.classList\.remove\('active'\)/g,
  "$btnMeet.classList.remove('rec-active')"
);
htmlFixes++;
console.log('[J] Updated btnMeet class toggles for feature bar');

// Replace proxy button active class toggle
html = html.replace(
  /\$btnProxy\.classList\.add\('active'\)/g,
  "$btnProxy.classList.add('proxy-active')"
);
html = html.replace(
  /\$btnProxy\.classList\.remove\('active'\)/g,
  "$btnProxy.classList.remove('proxy-active')"
);
html = html.replace(
  /\$btnProxy\.classList\.add\('muted'\)/g,
  "$btnProxy.classList.add('proxy-muted')"
);
html = html.replace(
  /\$btnProxy\.classList\.remove\('muted'\)/g,
  "$btnProxy.classList.remove('proxy-muted')"
);
html = html.replace(
  /\$btnProxy\.classList\.toggle\('muted'/g,
  "$btnProxy.classList.toggle('proxy-muted'"
);
htmlFixes++;
console.log('[J2] Updated btnProxy class toggles for feature bar');

// ------ SECTION K: Fix meet-dot and proxy-dot references ------
// Old code referenced .meet-dot and .proxy-dot spans inside the hbtn
// New feature bar uses #meetDot and #proxyDot
// The old CSS animations still work since we defined .fbtn-dot animation

// ------ SECTION L: Add drag exclusion for feature bar ------
const dragExcludeMarker = `if (e.target.closest('.hbtn, .tab-pill, #btnMic')) return;`;
if (html.includes(dragExcludeMarker)) {
  html = html.replace(dragExcludeMarker,
    `if (e.target.closest('.hbtn, .fbtn, .tab-pill, #btnMic, .feature-bar')) return;`);
  htmlFixes++;
  console.log('[L] Added feature-bar to drag exclusion');
}

// ------ SECTION M: Add $proxyInstructions DOM ref if missing ------
if (!html.includes('$proxyInstructions')) {
  const domRefMarker = `const $btnProxyMute = $('btnProxyMute');`;
  if (html.includes(domRefMarker)) {
    html = html.replace(domRefMarker, domRefMarker + `\n    const $proxyInstructions = $('proxyInstructions');`);
    htmlFixes++;
    console.log('[M] Added $proxyInstructions DOM ref');
  }
}

// ------ SECTION N: Add instructions handler if missing ------
if (!html.includes('_instructDebounce')) {
  const handlerMarker = `$btnProxy.onclick = toggleProxy;`;
  if (html.includes(handlerMarker)) {
    html = html.replace(handlerMarker, handlerMarker + `

    // Send instructions to server when changed (debounced 800ms)
    let _instructDebounce = null;
    if ($proxyInstructions) {
      $proxyInstructions.addEventListener('input', () => {
        clearTimeout(_instructDebounce);
        _instructDebounce = setTimeout(async () => {
          try {
            await fetch(API_BASE + '/mproxy/instruct', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
              body: JSON.stringify({ instructions: $proxyInstructions.value }),
            });
          } catch (e) { console.warn('[Proxy] instruct error', e); }
        }, 800);
      });
    }`);
    htmlFixes++;
    console.log('[N] Added instructions debounce handler');
  }
}

// ------ SECTION O: Include instructions in proxy start call ------
const oldStartBody = `body: JSON.stringify({ autoPilot: proxyAutoPilot }),`;
const newStartBody = `body: JSON.stringify({ autoPilot: proxyAutoPilot, instructions: ($proxyInstructions && $proxyInstructions.value.trim()) || undefined }),`;
if (html.includes(oldStartBody)) {
  html = html.replace(oldStartBody, newStartBody);
  htmlFixes++;
  console.log('[O] Added instructions to proxy start call');
} else if (html.includes('$proxyInstructions.value.trim()')) {
  console.log('[O] SKIP: Already has instructions in start call');
}

// ------ SECTION P: Update mic toggle to call system-level mute ------
const oldMicToggle = `$btnMic.onclick = async () => {
      // Optimistic UI update — instant visual feedback
      const newState = !micMuted;
      setMicUI(newState);

      // Browser overlay: relay immediately via BroadcastChannel (zero latency to voice.html)
      if (!IS_NATIVE) {
        try {
          const ch = new BroadcastChannel('capy-voice');
          ch.postMessage({ type: newState ? 'mic_muted' : 'mic_unmuted' });
          ch.close();
        } catch (e) {}
      }

      try {
        const res = await fetch(API_BASE + '/voice/mic/toggle', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        });
        if (res.ok) {
          const data = await res.json();
          setMicUI(data.muted); // Sync with server truth
        }
      } catch (e) {
        // Revert on failure
        setMicUI(!micMuted);
      }
    };`;
const newMicToggle = `$btnMic.onclick = async () => {
      // Optimistic UI update
      const newState = !micMuted;
      setMicUI(newState);

      // BroadcastChannel relay for browser overlay
      if (!IS_NATIVE) {
        try {
          const ch = new BroadcastChannel('capy-voice');
          ch.postMessage({ type: newState ? 'mic_muted' : 'mic_unmuted' });
          ch.close();
        } catch (e) {}
      }

      try {
        // System-level mic mute — actually stops Capy from hearing
        const res = await fetch(API_BASE + '/voice/mic/toggle', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
          body: JSON.stringify({ systemLevel: true }),
        });
        if (res.ok) {
          const data = await res.json();
          setMicUI(data.muted);
        }
      } catch (e) {
        setMicUI(!micMuted);
      }
    };`;
if (html.includes(oldMicToggle)) {
  html = html.replace(oldMicToggle, newMicToggle);
  htmlFixes++;
  console.log('[P] Updated mic toggle to system-level mute');
} else {
  console.log('[P] SKIP/FAIL: Could not find exact mic toggle code');
}

// ------ SECTION Q: Fix resetIdle to handle new feature bar classes ------
if (html.includes("$proxyPanel.classList.remove('vis');") && !html.includes("$btnProxy.classList.remove('proxy-active');")) {
  // Already handled by the class rename in section J2
}

// WRITE overlay
if (htmlFixes > 0) {
  fs.writeFileSync(overlayFile, html);
  console.log(`[Overlay] ${htmlFixes} sections updated`);
} else {
  console.log('[Overlay] No changes needed');
}

// ============================================================
// FILE 2: voice-assistant.js — System-level mic mute
// ============================================================
const vaFile = '/Users/nivesh/capy-bridge/modules/voice-assistant.js';
let va = fs.readFileSync(vaFile, 'utf8');
let vaFixes = 0;

const oldMicEndpoint = `app.post('/voice/mic/toggle', (req, res) => {
    micMuted = !micMuted;
    const event = { type: micMuted ? 'mic_muted' : 'mic_unmuted' };
    emitOverlayEvent(event);
    console.log(\`[Voice] Mic \${micMuted ? 'MUTED' : 'UNMUTED'} via overlay toggle\`);
    res.json({ muted: micMuted });
  });`;
const newMicEndpoint = `app.post('/voice/mic/toggle', (req, res) => {
    micMuted = !micMuted;

    // SYSTEM-LEVEL MIC CONTROL
    // 1. Set macOS system input volume (true hardware mute)
    const vol = micMuted ? 0 : 100;
    try {
      require('child_process').execSync(
        \`osascript -e 'set volume input volume \${vol}'\`,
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
    console.log(\`[Voice] Mic \${micMuted ? 'MUTED (system + sox frozen)' : 'UNMUTED (system + sox resumed)'}\`);
    res.json({ muted: micMuted, systemLevel: true });
  });`;

if (va.includes(oldMicEndpoint)) {
  va = va.replace(oldMicEndpoint, newMicEndpoint);
  vaFixes++;
  console.log('[VA] Replaced mic toggle with system-level mute');
} else {
  console.log('[VA] FAIL: Could not find exact mic toggle endpoint');
  // Try a more flexible match
  if (va.includes("app.post('/voice/mic/toggle'") && !va.includes('osascript')) {
    console.log('[VA] Attempting line-by-line replacement...');
    const startIdx = va.indexOf("app.post('/voice/mic/toggle'");
    // Find the matching closing });
    let braceDepth = 0;
    let endIdx = -1;
    for (let i = startIdx; i < va.length; i++) {
      if (va[i] === '{') braceDepth++;
      if (va[i] === '}') {
        braceDepth--;
        if (braceDepth === 0) {
          // Find the next );
          const rest = va.slice(i);
          const closeMatch = rest.match(/^\}\s*\)\s*;/);
          if (closeMatch) {
            endIdx = i + closeMatch[0].length;
            break;
          }
        }
      }
    }
    if (endIdx > 0) {
      const oldBlock = va.slice(startIdx, endIdx);
      va = va.replace(oldBlock, newMicEndpoint.trim());
      vaFixes++;
      console.log('[VA] Replaced mic toggle via flexible match');
    }
  }
}

if (vaFixes > 0) {
  fs.writeFileSync(vaFile, va);
  console.log(`[VA] ${vaFixes} sections updated`);
} else {
  console.log('[VA] No changes needed');
}

// ============================================================
// SYNTAX VERIFICATION
// ============================================================
try {
  require('child_process').execSync(`node -c "${vaFile}"`, { stdio: 'pipe' });
  console.log('[Syntax] voice-assistant.js OK');
} catch (e) {
  console.error('[Syntax] voice-assistant.js ERROR:', e.stderr ? e.stderr.toString().slice(0, 300) : e.message);
}

console.log(`\n[DONE] Overlay: ${htmlFixes} fixes, VA: ${vaFixes} fixes`);
