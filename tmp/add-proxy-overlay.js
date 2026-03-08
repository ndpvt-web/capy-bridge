// add-proxy-overlay.js
// Patch voice-overlay.html to add Meeting Proxy button, panel, CSS, and SSE handlers
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/voice-overlay.html';
let code = fs.readFileSync(file, 'utf8');
const backup = '/Users/nivesh/capy-bridge/backups/voice-overlay.html.pre-proxy';
fs.mkdirSync('/Users/nivesh/capy-bridge/backups', { recursive: true });
fs.writeFileSync(backup, code);
console.log('[Backup] Saved to', backup);

let fixes = 0;

// ============================================================
// PATCH 1: Add proxy CSS before the closing </style> tag
// ============================================================
const styleClose = '  </style>';
if (code.includes(styleClose) && !code.includes('.proxy-panel')) {
  const proxyCSS = `
    /* ============ MEETING PROXY ============ */
    .hbtn.proxy { position: relative; }
    .hbtn.proxy svg { width: 14px; height: 14px; fill: currentColor; }
    .hbtn.proxy.active { color: var(--tint-green); }
    .hbtn.proxy.active .proxy-dot {
      display: block;
    }
    .hbtn.proxy.muted { color: var(--tint-red); }
    .proxy-dot {
      display: none;
      position: absolute;
      top: 4px;
      right: 4px;
      width: 6px;
      height: 6px;
      background: var(--tint-green);
      border-radius: 50%;
      animation: proxy-pulse 2s ease-in-out infinite;
    }
    @keyframes proxy-pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.4; }
    }

    .proxy-panel {
      display: none;
      padding: 0 12px 8px;
    }
    .proxy-panel.vis { display: block; animation: card-in 0.15s ease-out; }

    .proxy-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 6px 0;
      gap: 6px;
    }
    .proxy-status {
      font-size: 11px;
      font-weight: 600;
      color: var(--tint-green);
      text-transform: uppercase;
      letter-spacing: 0.5px;
      flex: 1;
    }
    .proxy-status.generating { color: var(--tint-blue-light); }
    .proxy-status.muted { color: var(--tint-red); }

    .proxy-ctrl-btn {
      font-size: 10px;
      font-weight: 600;
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid var(--border-card);
      background: var(--surface-card);
      color: var(--label-secondary);
      cursor: pointer;
      text-transform: uppercase;
      letter-spacing: 0.3px;
      transition: all 0.15s ease;
    }
    .proxy-ctrl-btn:hover { background: var(--surface-card-active); }
    .proxy-ctrl-btn.active { background: var(--tint-green); color: #000; border-color: var(--tint-green); }
    .proxy-ctrl-btn.muted { background: var(--tint-red); color: #fff; border-color: var(--tint-red); }

    .proxy-context {
      max-height: 80px;
      overflow-y: auto;
      font-size: 10px;
      color: var(--label-tertiary);
      line-height: 1.4;
      padding: 4px 8px;
      background: var(--surface-card);
      border-radius: 8px;
      border: 1px solid var(--border-card);
      margin: 4px 0;
      font-family: 'SF Mono', 'Menlo', monospace;
    }
    .proxy-context:empty { display: none; }
    .proxy-context .ctx-line {
      padding: 1px 0;
      border-bottom: 1px solid var(--border-subtle);
    }
    .proxy-context .ctx-line:last-child { border-bottom: none; }

    .proxy-response-card {
      display: none;
      padding: 8px;
      background: rgba(48, 209, 88, 0.08);
      border-radius: 8px;
      border: 1px solid rgba(48, 209, 88, 0.25);
      margin: 4px 0;
    }
    .proxy-response-card.vis { display: block; animation: card-in 0.15s ease-out; }
    .proxy-response-card.sent {
      background: rgba(48, 209, 88, 0.04);
      border-color: rgba(48, 209, 88, 0.12);
    }

    .proxy-response-text {
      font-size: 12px;
      color: var(--label-primary);
      line-height: 1.5;
      padding: 2px 0 6px;
    }
    .proxy-response-label {
      font-size: 9px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      color: var(--tint-green);
      padding-bottom: 2px;
    }
    .proxy-response-label.auto { color: var(--tint-blue-light); }
    .proxy-response-label.sent { color: var(--label-tertiary); }

    .proxy-actions {
      display: flex;
      gap: 6px;
      padding-top: 4px;
    }
    .proxy-action-btn {
      font-size: 11px;
      font-weight: 600;
      padding: 4px 12px;
      border-radius: 6px;
      border: none;
      cursor: pointer;
      transition: all 0.15s ease;
    }
    .proxy-action-btn.send {
      background: var(--tint-green);
      color: #000;
    }
    .proxy-action-btn.send:hover { filter: brightness(1.1); }
    .proxy-action-btn.cancel {
      background: var(--surface-card);
      color: var(--label-secondary);
      border: 1px solid var(--border-card);
    }
    .proxy-action-btn.cancel:hover { background: rgba(255,255,255,0.12); }

    .proxy-generate-btn {
      display: block;
      width: 100%;
      font-size: 11px;
      font-weight: 600;
      padding: 6px 0;
      border-radius: 8px;
      border: 1px solid var(--border-card);
      background: var(--surface-card);
      color: var(--label-secondary);
      cursor: pointer;
      margin-top: 4px;
      transition: all 0.15s ease;
    }
    .proxy-generate-btn:hover { background: var(--surface-card-active); color: var(--label-primary); }
    .proxy-generate-btn:disabled { opacity: 0.4; cursor: default; }

  ${styleClose}`;

  code = code.replace(styleClose, proxyCSS);
  fixes++;
  console.log('[Patch 1] Added proxy CSS');
} else if (code.includes('.proxy-panel')) {
  console.log('[Patch 1] SKIP: Proxy CSS already exists');
} else {
  console.log('[Patch 1] FAIL: Could not find </style> marker');
}

// ============================================================
// PATCH 2: Add proxy button between meeting and lib buttons
// ============================================================
const libBtnMarker = `<button class="hbtn lib" id="btnLib" title="Macro library">`;
if (code.includes(libBtnMarker) && !code.includes('btnProxy')) {
  const proxyButton = `<button class="hbtn proxy" id="btnProxy" title="Meeting proxy">
          <svg viewBox="0 0 16 16"><path d="M4 4a4 4 0 0 1 8 0v1a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-.5l-1 2.5a.5.5 0 0 1-.46.5H5.96a.5.5 0 0 1-.46-.31L4.5 11H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2V4zm1 0v1h6V4a3 3 0 0 0-6 0z" fill="currentColor"/></svg>
          <span class="proxy-dot"></span>
        </button>
        ${libBtnMarker}`;

  code = code.replace(libBtnMarker, proxyButton);
  fixes++;
  console.log('[Patch 2] Added proxy button to header');
} else if (code.includes('btnProxy')) {
  console.log('[Patch 2] SKIP: Proxy button already exists');
} else {
  console.log('[Patch 2] FAIL: Could not find lib button marker');
}

// ============================================================
// PATCH 3: Add proxy panel after meeting panel in body area
// ============================================================
const meetPanelEnd = `<div class="meet-summary" id="meetSummary"></div>
      </div>`;
if (code.includes(meetPanelEnd) && !code.includes('proxyPanel')) {
  const proxyPanel = `<div class="meet-summary" id="meetSummary"></div>
      </div>

      <!-- Meeting proxy panel: AI speaks in meetings -->
      <div class="proxy-panel" id="proxyPanel">
        <div class="proxy-header">
          <span class="proxy-status" id="proxyStatus">Proxy Active</span>
          <button class="proxy-ctrl-btn" id="btnAutopilot">Auto: OFF</button>
          <button class="proxy-ctrl-btn" id="btnProxyMute">Mute</button>
        </div>
        <div class="proxy-context" id="proxyContext"></div>
        <div class="proxy-response-card" id="proxyResponseCard">
          <div class="proxy-response-label" id="proxyResponseLabel">Response</div>
          <div class="proxy-response-text" id="proxyResponseText"></div>
          <div class="proxy-actions" id="proxyActions">
            <button class="proxy-action-btn send" id="btnProxySend">Send</button>
            <button class="proxy-action-btn cancel" id="btnProxyCancel">Skip</button>
          </div>
        </div>
        <button class="proxy-generate-btn" id="btnProxyGenerate">Generate Response</button>
      </div>`;

  code = code.replace(meetPanelEnd, proxyPanel);
  fixes++;
  console.log('[Patch 3] Added proxy panel to body area');
} else if (code.includes('proxyPanel')) {
  console.log('[Patch 3] SKIP: Proxy panel already exists');
} else {
  console.log('[Patch 3] FAIL: Could not find meeting panel end marker');
}

// ============================================================
// PATCH 4: Add proxy state variables
// ============================================================
const meetVarsEnd = `let meetingStartTime = 0;`;
if (code.includes(meetVarsEnd) && !code.includes('proxyActive')) {
  const proxyVars = `let meetingStartTime = 0;
    let proxyActive = false;
    let proxyMuted = false;
    let proxyAutoPilot = false;
    let proxyHasPending = false;`;
  code = code.replace(meetVarsEnd, proxyVars);
  fixes++;
  console.log('[Patch 4] Added proxy state variables');
} else if (code.includes('proxyActive')) {
  console.log('[Patch 4] SKIP: Proxy variables already exist');
}

// ============================================================
// PATCH 5: Add proxy DOM references
// ============================================================
const meetSummaryRef = `const $meetSummary = $('meetSummary');`;
if (code.includes(meetSummaryRef) && !code.includes('$btnProxy')) {
  const proxyRefs = `const $meetSummary = $('meetSummary');
    const $btnProxy = $('btnProxy');
    const $proxyPanel = $('proxyPanel');
    const $proxyStatus = $('proxyStatus');
    const $proxyContext = $('proxyContext');
    const $proxyResponseCard = $('proxyResponseCard');
    const $proxyResponseLabel = $('proxyResponseLabel');
    const $proxyResponseText = $('proxyResponseText');
    const $proxyActions = $('proxyActions');
    const $btnAutopilot = $('btnAutopilot');
    const $btnProxyMute = $('btnProxyMute');
    const $btnProxySend = $('btnProxySend');
    const $btnProxyCancel = $('btnProxyCancel');
    const $btnProxyGenerate = $('btnProxyGenerate');`;
  code = code.replace(meetSummaryRef, proxyRefs);
  fixes++;
  console.log('[Patch 5] Added proxy DOM references');
} else if (code.includes('$btnProxy')) {
  console.log('[Patch 5] SKIP: Proxy DOM refs already exist');
}

// ============================================================
// PATCH 6: Add proxy button handlers and helper functions
// Insert before toggleMeeting
// ============================================================
const toggleMeetingMarker = `    async function toggleMeeting() {`;
if (code.includes(toggleMeetingMarker) && !code.includes('toggleProxy')) {
  const proxyJS = `    // ============================================================
    // MEETING PROXY — AI speaks in meetings
    // ============================================================
    async function toggleProxy() {
      if (proxyActive) {
        // Stop proxy
        $btnProxy.classList.remove('active');
        $proxyStatus.textContent = 'Stopping...';

        try {
          const res = await fetch(API_BASE + '/proxy/stop', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
          });
          if (res.ok) {
            const data = await res.json();
            proxyActive = false;
            proxyHasPending = false;
            $proxyStatus.textContent = data.responseCount + ' responses sent';
            $proxyStatus.className = 'proxy-status';
            $proxyResponseCard.classList.remove('vis');
            $btnProxyGenerate.disabled = true;
            setTimeout(() => {
              $proxyPanel.classList.remove('vis');
              updateNativeSize();
            }, 3000);
            updateNativeSize();
          }
        } catch (e) {
          $proxyStatus.textContent = 'Error stopping';
          console.error('Proxy stop error:', e);
        }
      } else {
        // Start proxy
        try {
          const res = await fetch(API_BASE + '/proxy/start', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
            body: JSON.stringify({ autoPilot: proxyAutoPilot }),
          });
          if (res.ok) {
            const data = await res.json();
            proxyActive = true;
            proxyMuted = false;
            proxyHasPending = false;
            $btnProxy.classList.add('active');
            $btnProxy.classList.remove('muted');
            $proxyPanel.classList.add('vis');
            $proxyStatus.textContent = data.blackhole ? 'Proxy Active (BlackHole)' : 'Proxy Active (Speakers)';
            $proxyStatus.className = 'proxy-status';
            $proxyContext.innerHTML = '';
            $proxyResponseCard.classList.remove('vis');
            $btnProxyGenerate.disabled = false;
            $btnProxyMute.textContent = 'Mute';
            $btnProxyMute.classList.remove('muted');
            updateNativeSize();
          } else {
            const err = await res.json();
            console.error('Proxy start error:', err);
          }
        } catch (e) {
          console.error('Proxy start error:', e);
        }
      }
    }

    $btnProxy.onclick = toggleProxy;

    // Toggle auto-pilot
    $btnAutopilot.onclick = async () => {
      proxyAutoPilot = !proxyAutoPilot;
      $btnAutopilot.textContent = 'Auto: ' + (proxyAutoPilot ? 'ON' : 'OFF');
      $btnAutopilot.classList.toggle('active', proxyAutoPilot);
      if (proxyActive) {
        await fetch(API_BASE + '/proxy/autopilot', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
          body: JSON.stringify({ enable: proxyAutoPilot }),
        });
      }
    };

    // Mute/unmute
    $btnProxyMute.onclick = async () => {
      if (!proxyActive) return;
      const res = await fetch(API_BASE + '/proxy/mute', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      });
      if (res.ok) {
        const data = await res.json();
        proxyMuted = data.muted;
        $btnProxyMute.textContent = proxyMuted ? 'Unmute' : 'Mute';
        $btnProxyMute.classList.toggle('muted', proxyMuted);
        $btnProxy.classList.toggle('muted', proxyMuted);
        $proxyStatus.textContent = proxyMuted ? 'Muted' : 'Proxy Active';
        $proxyStatus.className = proxyMuted ? 'proxy-status muted' : 'proxy-status';
      }
    };

    // Generate response (manual)
    $btnProxyGenerate.onclick = async () => {
      if (!proxyActive || proxyMuted) return;
      $btnProxyGenerate.disabled = true;
      $proxyStatus.textContent = 'Generating...';
      $proxyStatus.className = 'proxy-status generating';

      try {
        const res = await fetch(API_BASE + '/proxy/respond', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        });
        if (res.ok) {
          const data = await res.json();
          proxyHasPending = true;
          $proxyResponseLabel.textContent = 'Pending Response';
          $proxyResponseLabel.className = 'proxy-response-label';
          $proxyResponseText.textContent = data.text;
          $proxyResponseCard.classList.add('vis');
          $proxyActions.style.display = 'flex';
          $proxyStatus.textContent = 'Review Response';
          $proxyStatus.className = 'proxy-status';
          $btnProxyGenerate.disabled = false;
          updateNativeSize();
        }
      } catch (e) {
        console.error('Proxy generate error:', e);
        $proxyStatus.textContent = 'Error generating';
        $btnProxyGenerate.disabled = false;
      }
    };

    // Send approved response
    $btnProxySend.onclick = async () => {
      if (!proxyActive || !proxyHasPending) return;
      $proxyStatus.textContent = 'Speaking...';
      $proxyStatus.className = 'proxy-status generating';
      $proxyActions.style.display = 'none';

      try {
        const res = await fetch(API_BASE + '/proxy/send', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        });
        if (res.ok) {
          proxyHasPending = false;
          $proxyResponseLabel.textContent = 'Sent';
          $proxyResponseLabel.className = 'proxy-response-label sent';
          $proxyResponseCard.classList.add('sent');
          $proxyStatus.textContent = 'Proxy Active';
          $proxyStatus.className = 'proxy-status';
          setTimeout(() => {
            $proxyResponseCard.classList.remove('vis', 'sent');
            updateNativeSize();
          }, 3000);
        }
      } catch (e) {
        console.error('Proxy send error:', e);
        $proxyStatus.textContent = 'Send failed';
      }
    };

    // Cancel pending response
    $btnProxyCancel.onclick = async () => {
      if (!proxyActive) return;
      proxyHasPending = false;
      $proxyResponseCard.classList.remove('vis');
      $proxyStatus.textContent = 'Proxy Active';
      $proxyStatus.className = 'proxy-status';
      updateNativeSize();

      await fetch(API_BASE + '/proxy/cancel', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      });
    };

    // Check proxy status on load
    fetch(API_BASE + '/proxy/status', {
      headers: { 'Authorization': 'Bearer ' + TOKEN },
    }).then(r => r.json()).then(d => {
      if (d.active) {
        proxyActive = true;
        proxyMuted = d.muted || false;
        proxyAutoPilot = d.autoPilot || false;
        $btnProxy.classList.add('active');
        $proxyPanel.classList.add('vis');
        $proxyStatus.textContent = proxyMuted ? 'Muted' : 'Proxy Active';
        $proxyStatus.className = proxyMuted ? 'proxy-status muted' : 'proxy-status';
        $btnProxyMute.textContent = proxyMuted ? 'Unmute' : 'Mute';
        $btnProxyMute.classList.toggle('muted', proxyMuted);
        $btnAutopilot.textContent = 'Auto: ' + (proxyAutoPilot ? 'ON' : 'OFF');
        $btnAutopilot.classList.toggle('active', proxyAutoPilot);
        $btnProxyGenerate.disabled = false;
        if (d.pendingResponse) {
          proxyHasPending = true;
          $proxyResponseLabel.textContent = 'Pending Response';
          $proxyResponseText.textContent = d.pendingResponse;
          $proxyResponseCard.classList.add('vis');
          $proxyActions.style.display = 'flex';
        }
        updateNativeSize();
      }
    }).catch(() => {});

    ${toggleMeetingMarker}`;
  code = code.replace(toggleMeetingMarker, proxyJS);
  fixes++;
  console.log('[Patch 6] Added proxy button handlers and helper functions');
} else if (code.includes('toggleProxy')) {
  console.log('[Patch 6] SKIP: Proxy handler already exists');
}

// ============================================================
// PATCH 7: Add proxy SSE event handlers
// Insert before the 'meeting_start' case
// ============================================================
const meetingStartCase = `        // ---- Meeting Notes Events ----
        case 'meeting_start':`;
if (code.includes(meetingStartCase) && !code.includes("case 'proxy_start':")) {
  const proxyEvents = `        // ---- Meeting Proxy Events ----
        case 'proxy_start':
          proxyActive = true;
          $btnProxy.classList.add('active');
          $proxyPanel.classList.add('vis');
          $proxyStatus.textContent = 'Proxy Active';
          $proxyStatus.className = 'proxy-status';
          $proxyContext.innerHTML = '';
          $proxyResponseCard.classList.remove('vis');
          $btnProxyGenerate.disabled = false;
          updateNativeSize();
          break;

        case 'proxy_transcript': {
          const line = document.createElement('div');
          line.className = 'ctx-line';
          line.textContent = msg.text;
          $proxyContext.appendChild(line);
          // Keep only last 8 lines visible
          while ($proxyContext.children.length > 8) {
            $proxyContext.removeChild($proxyContext.firstChild);
          }
          $proxyContext.scrollTop = $proxyContext.scrollHeight;
          updateNativeSize();
          break;
        }

        case 'proxy_generating':
          $proxyStatus.textContent = 'Generating...';
          $proxyStatus.className = 'proxy-status generating';
          $btnProxyGenerate.disabled = true;
          break;

        case 'proxy_response':
          proxyHasPending = !msg.auto;
          $proxyResponseLabel.textContent = msg.auto ? 'Auto Response' : 'Pending Response';
          $proxyResponseLabel.className = msg.auto ? 'proxy-response-label auto' : 'proxy-response-label';
          $proxyResponseText.textContent = msg.text;
          $proxyResponseCard.classList.add('vis');
          $proxyResponseCard.classList.remove('sent');
          $proxyActions.style.display = msg.auto ? 'none' : 'flex';
          $proxyStatus.textContent = msg.auto ? 'Auto-sending...' : 'Review Response';
          $proxyStatus.className = 'proxy-status';
          $btnProxyGenerate.disabled = false;
          updateNativeSize();
          break;

        case 'proxy_sent':
          proxyHasPending = false;
          $proxyResponseLabel.textContent = 'Sent';
          $proxyResponseLabel.className = 'proxy-response-label sent';
          $proxyResponseCard.classList.add('sent');
          $proxyActions.style.display = 'none';
          $proxyStatus.textContent = 'Proxy Active';
          $proxyStatus.className = 'proxy-status';
          setTimeout(() => {
            $proxyResponseCard.classList.remove('vis', 'sent');
            updateNativeSize();
          }, 4000);
          updateNativeSize();
          break;

        case 'proxy_cancelled':
          proxyHasPending = false;
          $proxyResponseCard.classList.remove('vis');
          $proxyStatus.textContent = 'Proxy Active';
          $proxyStatus.className = 'proxy-status';
          updateNativeSize();
          break;

        case 'proxy_muted':
          proxyMuted = msg.muted;
          $btnProxyMute.textContent = proxyMuted ? 'Unmute' : 'Mute';
          $btnProxyMute.classList.toggle('muted', proxyMuted);
          $btnProxy.classList.toggle('muted', proxyMuted);
          $proxyStatus.textContent = proxyMuted ? 'Muted' : 'Proxy Active';
          $proxyStatus.className = proxyMuted ? 'proxy-status muted' : 'proxy-status';
          break;

        case 'proxy_autopilot':
          proxyAutoPilot = msg.enabled;
          $btnAutopilot.textContent = 'Auto: ' + (proxyAutoPilot ? 'ON' : 'OFF');
          $btnAutopilot.classList.toggle('active', proxyAutoPilot);
          break;

        case 'proxy_stop':
          proxyActive = false;
          proxyHasPending = false;
          $btnProxy.classList.remove('active', 'muted');
          $proxyStatus.textContent = (msg.responseCount || 0) + ' responses sent';
          $proxyResponseCard.classList.remove('vis');
          $btnProxyGenerate.disabled = true;
          setTimeout(() => {
            $proxyPanel.classList.remove('vis');
            updateNativeSize();
          }, 3000);
          updateNativeSize();
          break;

        ${meetingStartCase}`;
  code = code.replace(meetingStartCase, proxyEvents);
  fixes++;
  console.log('[Patch 7] Added proxy SSE event handlers');
} else if (code.includes("case 'proxy_start':")) {
  console.log('[Patch 7] SKIP: Proxy events already exist');
}

// ============================================================
// PATCH 8: Update resetIdle to keep proxy panel visible
// ============================================================
const meetPanelReset = `      // meetingPanel reset — keep visible if meeting is active
      if (!meetingActive) {
        $meetingPanel.classList.remove('vis');
        $meetSummary.classList.remove('vis');
      }`;
if (code.includes(meetPanelReset) && !code.includes('proxyPanel reset')) {
  const proxyReset = `      // meetingPanel reset — keep visible if meeting is active
      if (!meetingActive) {
        $meetingPanel.classList.remove('vis');
        $meetSummary.classList.remove('vis');
      }

      // proxyPanel reset — keep visible if proxy is active
      if (!proxyActive) {
        $proxyPanel.classList.remove('vis');
        $proxyResponseCard.classList.remove('vis');
      }`;
  code = code.replace(meetPanelReset, proxyReset);
  fixes++;
  console.log('[Patch 8] Updated resetIdle for proxy panel');
}

// ============================================================
// PATCH 9: Add proxy panel to drag zone exclusion
// ============================================================
const dragExclude = `if (el.closest('.hbtn, .macro-panel, .meet-panel, .error-recovery, .confirm-dialog')) return false;`;
if (code.includes(dragExclude) && !code.includes('.proxy-panel')) {
  code = code.replace(dragExclude,
    `if (el.closest('.hbtn, .macro-panel, .meet-panel, .proxy-panel, .error-recovery, .confirm-dialog')) return false;`);
  fixes++;
  console.log('[Patch 9] Added proxy panel to drag exclusion');
} else if (code.includes('.proxy-panel')) {
  console.log('[Patch 9] SKIP: Proxy already in drag exclusion');
}

// ============================================================
// SAVE AND VERIFY
// ============================================================
if (fixes > 0) {
  fs.writeFileSync(file, code);
  console.log('[Done] ' + fixes + ' patches applied to voice-overlay.html (' + code.length + ' bytes)');
  console.log('');
  console.log('[Meeting Proxy UI]');
  console.log('  Button: Headset icon in header (between meeting notes and macro library)');
  console.log('  Panel: Live context, response preview with Send/Skip, auto-pilot toggle, mute');
  console.log('  Events: proxy_start, proxy_transcript, proxy_generating, proxy_response, proxy_sent, proxy_stop');
} else {
  console.log('[Done] No changes needed');
}
