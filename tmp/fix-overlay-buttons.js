// fix-overlay-buttons.js
// Fix overlay: bigger buttons with labels, add instructions textarea to proxy panel
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/voice-overlay.html';
let code = fs.readFileSync(file, 'utf8');
let fixes = 0;

// ========== PATCH 1: Make meet button icon bigger + add label ==========
const oldMeetBtn = `<button class="hbtn meet" id="btnMeet" title="Meeting notes">
          <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="2.5"/></svg>
          <span class="meet-dot"></span>
        </button>`;
const newMeetBtn = `<button class="hbtn meet labeled" id="btnMeet" title="Meeting notes">
          <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="2.5"/></svg>
          <span class="meet-dot"></span>
          <span class="hbtn-label">Notes</span>
        </button>`;
if (code.includes(oldMeetBtn)) {
  code = code.replace(oldMeetBtn, newMeetBtn);
  fixes++;
  console.log('[Patch 1] Added label to meeting notes button');
} else if (code.includes('hbtn-label">Notes</span>')) {
  console.log('[Patch 1] SKIP: Already has label');
} else {
  console.log('[Patch 1] FAIL: Could not find meet button');
}

// ========== PATCH 2: Make proxy button icon bigger + add label ==========
const oldProxyBtn = `<button class="hbtn proxy" id="btnProxy" title="Meeting proxy">
          <svg viewBox="0 0 16 16"><path d="M4 4a4 4 0 0 1 8 0v1a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-.5l-1 2.5a.5.5 0 0 1-.46.5H5.96a.5.5 0 0 1-.46-.31L4.5 11H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2V4zm1 0v1h6V4a3 3 0 0 0-6 0z" fill="currentColor"/></svg>
          <span class="proxy-dot"></span>
        </button>`;
const newProxyBtn = `<button class="hbtn proxy labeled" id="btnProxy" title="Meeting proxy - AI speaks for you">
          <svg viewBox="0 0 16 16"><path d="M4 4a4 4 0 0 1 8 0v1a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-.5l-1 2.5a.5.5 0 0 1-.46.5H5.96a.5.5 0 0 1-.46-.31L4.5 11H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2V4zm1 0v1h6V4a3 3 0 0 0-6 0z" fill="currentColor"/></svg>
          <span class="proxy-dot"></span>
          <span class="hbtn-label">Proxy</span>
        </button>`;
if (code.includes(oldProxyBtn)) {
  code = code.replace(oldProxyBtn, newProxyBtn);
  fixes++;
  console.log('[Patch 2] Added label to proxy button');
} else if (code.includes('hbtn-label">Proxy</span>')) {
  console.log('[Patch 2] SKIP: Already has label');
} else {
  console.log('[Patch 2] FAIL: Could not find proxy button');
}

// ========== PATCH 3: CSS for labeled buttons + bigger icons ==========
const meetCssMarker = `.hbtn.meet { position: relative; }
    .hbtn.meet svg { width: 14px; height: 14px; fill: currentColor; }`;
const meetCssNew = `.hbtn.meet { position: relative; }
    .hbtn.meet svg { width: 16px; height: 16px; fill: currentColor; }`;
if (code.includes(meetCssMarker)) {
  code = code.replace(meetCssMarker, meetCssNew);
  fixes++;
  console.log('[Patch 3] Increased meet icon size to 16px');
} else {
  console.log('[Patch 3] SKIP: Meet CSS already updated or not found');
}

const proxyCssMarker = `.hbtn.proxy { position: relative; }
    .hbtn.proxy svg { width: 14px; height: 14px; fill: currentColor; }`;
const proxyCssNew = `.hbtn.proxy { position: relative; }
    .hbtn.proxy svg { width: 16px; height: 16px; fill: currentColor; }`;
if (code.includes(proxyCssMarker)) {
  code = code.replace(proxyCssMarker, proxyCssNew);
  fixes++;
  console.log('[Patch 3b] Increased proxy icon size to 16px');
} else {
  console.log('[Patch 3b] SKIP: Proxy CSS already updated or not found');
}

// ========== PATCH 4: Add labeled button CSS ==========
const labelCss = `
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
const labelInsertMarker = `.hbtn.meet { position: relative; }`;
if (code.includes(labelInsertMarker) && !code.includes('.hbtn.labeled')) {
  code = code.replace(labelInsertMarker, labelCss + '\n    ' + labelInsertMarker);
  fixes++;
  console.log('[Patch 4] Added labeled button CSS');
} else if (code.includes('.hbtn.labeled')) {
  console.log('[Patch 4] SKIP: Already has labeled CSS');
} else {
  console.log('[Patch 4] FAIL: Could not find insert marker');
}

// ========== PATCH 5: Add instructions textarea to proxy panel ==========
const proxyPanelStart = `<div class="proxy-panel" id="proxyPanel">
        <div class="proxy-header">
          <span class="proxy-status" id="proxyStatus">Proxy Active</span>
          <button class="proxy-ctrl-btn" id="btnAutopilot">Auto: OFF</button>
          <button class="proxy-ctrl-btn" id="btnProxyMute">Mute</button>
        </div>
        <div class="proxy-context" id="proxyContext"></div>`;
const proxyPanelNew = `<div class="proxy-panel" id="proxyPanel">
        <div class="proxy-header">
          <span class="proxy-status" id="proxyStatus">Proxy Active</span>
          <button class="proxy-ctrl-btn" id="btnAutopilot">Auto: OFF</button>
          <button class="proxy-ctrl-btn" id="btnProxyMute">Mute</button>
        </div>
        <div class="proxy-instructions">
          <textarea class="proxy-instruct-input" id="proxyInstructions"
            placeholder="Instructions for AI (e.g. I'm the PM, be professional, focus on deadlines...)"
            rows="2"></textarea>
        </div>
        <div class="proxy-context" id="proxyContext"></div>`;
if (code.includes(proxyPanelStart) && !code.includes('proxyInstructions')) {
  code = code.replace(proxyPanelStart, proxyPanelNew);
  fixes++;
  console.log('[Patch 5] Added instructions textarea to proxy panel');
} else if (code.includes('proxyInstructions')) {
  console.log('[Patch 5] SKIP: Already has instructions input');
} else {
  console.log('[Patch 5] FAIL: Could not find proxy panel start');
}

// ========== PATCH 6: CSS for instructions textarea ==========
const instructCss = `
    /* Proxy instructions input */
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
    }`;
const instructCssMarker = `.proxy-panel {`;
if (code.includes(instructCssMarker) && !code.includes('.proxy-instruct-input')) {
  code = code.replace(instructCssMarker, instructCss + '\n    ' + instructCssMarker);
  fixes++;
  console.log('[Patch 6] Added instructions textarea CSS');
} else if (code.includes('.proxy-instruct-input')) {
  console.log('[Patch 6] SKIP: Already has instructions CSS');
} else {
  console.log('[Patch 6] FAIL: Could not find proxy-panel CSS');
}

// ========== PATCH 7: JS for instructions textarea - DOM ref ==========
const proxyDomRefMarker = `const $btnProxyMute = $('btnProxyMute');`;
const proxyDomRefNew = `const $btnProxyMute = $('btnProxyMute');
    const $proxyInstructions = $('proxyInstructions');`;
if (code.includes(proxyDomRefMarker) && !code.includes('$proxyInstructions')) {
  code = code.replace(proxyDomRefMarker, proxyDomRefNew);
  fixes++;
  console.log('[Patch 7] Added $proxyInstructions DOM ref');
} else if (code.includes('$proxyInstructions')) {
  console.log('[Patch 7] SKIP: Already has DOM ref');
} else {
  console.log('[Patch 7] FAIL: Could not find proxy DOM refs');
}

// ========== PATCH 8: JS - send instructions on blur/change ==========
const instructHandlerMarker = `$btnProxy.onclick = toggleProxy;`;
const instructHandlerNew = `$btnProxy.onclick = toggleProxy;

    // Send instructions to server when changed
    let _instructDebounce = null;
    if ($proxyInstructions) {
      $proxyInstructions.addEventListener('input', () => {
        clearTimeout(_instructDebounce);
        _instructDebounce = setTimeout(async () => {
          try {
            await fetch(BASE + '/mproxy/instruct', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
              body: JSON.stringify({ instructions: $proxyInstructions.value }),
            });
          } catch (e) { console.warn('[Proxy] instruct error', e); }
        }, 800);
      });
    }`;
if (code.includes(instructHandlerMarker) && !code.includes('_instructDebounce')) {
  code = code.replace(instructHandlerMarker, instructHandlerNew);
  fixes++;
  console.log('[Patch 8] Added instructions debounced input handler');
} else if (code.includes('_instructDebounce')) {
  console.log('[Patch 8] SKIP: Already has instruct handler');
} else {
  console.log('[Patch 8] FAIL: Could not find proxy onclick marker');
}

// ========== PATCH 9: Include instructions when starting proxy ==========
// Find the toggleProxy function's start call and add instructions
const startCallMarker = `const r = await fetch(BASE + '/mproxy/start', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
              body: JSON.stringify({}),`;
const startCallNew = `const instruct = $proxyInstructions ? $proxyInstructions.value.trim() : '';
            const r = await fetch(BASE + '/mproxy/start', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
              body: JSON.stringify({ instructions: instruct || undefined }),`;
if (code.includes(startCallMarker)) {
  code = code.replace(startCallMarker, startCallNew);
  fixes++;
  console.log('[Patch 9] Added instructions to proxy start call');
} else {
  console.log('[Patch 9] SKIP/FAIL: Could not find proxy start call');
}

// ========== PATCH 10: Load current instructions when proxy status shows active ==========
const statusCheckMarker = `$proxyPanel.classList.add('vis');
        proxyActive = true;`;
// Only apply to the first occurrence (in the SSE proxy_start handler area)
if (code.includes(statusCheckMarker) && !code.includes('$proxyInstructions.value =')) {
  // We'll add instruction loading to the toggleProxy success path
  // Find the specific place after proxy starts
  const loadInstructMarker = `$btnProxyGenerate.disabled = false;
            $btnProxyMute.textContent = 'Mute';
            $btnProxyMute.classList.remove('muted');`;
  const loadInstructNew = `$btnProxyGenerate.disabled = false;
            $btnProxyMute.textContent = 'Mute';
            $btnProxyMute.classList.remove('muted');
            // Load instructions from start body into textarea
            if ($proxyInstructions && instruct) $proxyInstructions.value = instruct;`;
  if (code.includes(loadInstructMarker)) {
    code = code.replace(loadInstructMarker, loadInstructNew);
    fixes++;
    console.log('[Patch 10] Load instructions into textarea on proxy start');
  }
} else {
  console.log('[Patch 10] SKIP: Already has instruction loading');
}

// ========== WRITE ==========
if (fixes > 0) {
  fs.writeFileSync(file, code);
  try {
    require('child_process').execSync('node -c ' + file, { stdio: 'pipe' });
    console.log('[Done] ' + fixes + ' patches applied. Syntax OK.');
  } catch (e) {
    console.error('[SYNTAX ERROR]', e.stderr ? e.stderr.toString().slice(0, 400) : e.message);
  }
} else {
  console.log('[Done] No changes needed');
}
