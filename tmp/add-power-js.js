// add-power-js.js — Add voice power + dynamic resize JS to overlay
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/voice-overlay.html';
let code = fs.readFileSync(file, 'utf8');

const marker = `// Fetch initial mic state on load`;
if (code.includes(marker) && !code.includes('VOICE AGENT POWER CONTROL')) {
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
        setVoicePowerUI(!voiceAgentRunning);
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
          setVoicePowerUI(!voiceAgentRunning);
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
    function requestResize(height) {
      const clamped = Math.max(98, Math.min(height, 520));
      if (IS_NATIVE && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.overlay) {
        window.webkit.messageHandlers.overlay.postMessage({ action: 'resize', height: clamped });
      }
    }

    let _resizeDebounce = null;
    function updateOverlaySize() {
      clearTimeout(_resizeDebounce);
      _resizeDebounce = setTimeout(() => {
        const shell = $('shell');
        if (!shell) return;
        requestResize(shell.scrollHeight);
      }, 80);
    }

    function afterPanelToggle() {
      if (IS_NATIVE) setTimeout(updateOverlaySize, 50);
    }

    // MutationObserver for dynamic content changes
    const _bodyArea = $('bodyArea');
    if (_bodyArea && IS_NATIVE) {
      const _mo = new MutationObserver(updateOverlaySize);
      _mo.observe(_bodyArea, { childList: true, subtree: true, attributes: true, characterData: true });
    }

    // Initial size adjustment on load
    if (IS_NATIVE) setTimeout(updateOverlaySize, 500);

    ` + marker;
  code = code.replace(marker, powerJS);
  fs.writeFileSync(file, code);
  console.log('[Done] Added voice power JS + dynamic resize JS');
} else if (code.includes('VOICE AGENT POWER CONTROL')) {
  console.log('[Done] Already has power JS');
} else {
  console.log('[FAIL] Could not find marker');
}
