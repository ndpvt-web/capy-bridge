// fix-dynamic-resize.js
// Fix: shell.scrollHeight always returns window height because .glass-shell is position:fixed inset:0
// Solution: Calculate content height by summing visible children, not measuring the container
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/voice-overlay.html';
let code = fs.readFileSync(file, 'utf8');
let fixes = 0;

// Replace the entire resize block
const oldResize = `// ============================================================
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
    if (IS_NATIVE) setTimeout(updateOverlaySize, 500);`;

const newResize = `// ============================================================
    // DYNAMIC OVERLAY RESIZE
    // ============================================================
    const MIN_OVERLAY_HEIGHT = 98;
    const MAX_OVERLAY_HEIGHT = 520;
    let _lastResizeHeight = 0;

    function requestResize(height) {
      const clamped = Math.max(MIN_OVERLAY_HEIGHT, Math.min(Math.ceil(height), MAX_OVERLAY_HEIGHT));
      // Only send if height actually changed (avoid unnecessary reflows)
      if (clamped === _lastResizeHeight) return;
      _lastResizeHeight = clamped;
      if (IS_NATIVE && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.overlay) {
        window.webkit.messageHandlers.overlay.postMessage({ action: 'resize', height: clamped });
      }
    }

    function getContentHeight() {
      const shell = $('shell');
      if (!shell) return MAX_OVERLAY_HEIGHT;
      let h = 0;
      // Sum heights of direct children of .glass-shell
      // (.glass-shell is position:fixed so scrollHeight = window height, not content)
      for (const child of shell.children) {
        const cs = getComputedStyle(child);
        if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed') continue;
        if (child.id === 'bodyArea') {
          // body-area uses flex:1, so its offsetHeight = remaining space, not content.
          // Instead, sum its visible children's actual heights.
          for (const sub of child.children) {
            const ss = getComputedStyle(sub);
            if (ss.display === 'none' || ss.position === 'absolute') continue;
            // Use scrollHeight for panels that may have scrollable content
            h += sub.scrollHeight || sub.offsetHeight;
            h += parseFloat(ss.marginTop) || 0;
            h += parseFloat(ss.marginBottom) || 0;
          }
        } else {
          h += child.offsetHeight;
          h += parseFloat(cs.marginTop) || 0;
          h += parseFloat(cs.marginBottom) || 0;
        }
      }
      // Add shell border + small padding
      return h + 4;
    }

    let _resizeDebounce = null;
    function updateOverlaySize() {
      clearTimeout(_resizeDebounce);
      _resizeDebounce = setTimeout(() => {
        requestResize(getContentHeight());
      }, 100);
    }

    function afterPanelToggle() {
      if (IS_NATIVE) {
        // Double-trigger: once immediately for fast feedback, once after transitions
        setTimeout(updateOverlaySize, 50);
        setTimeout(updateOverlaySize, 350);
      }
    }

    // MutationObserver for DOM changes in body-area
    const _bodyArea = $('bodyArea');
    if (_bodyArea && IS_NATIVE) {
      const _mo = new MutationObserver(updateOverlaySize);
      _mo.observe(_bodyArea, { childList: true, subtree: true, attributes: true, characterData: true });
    }

    // Also observe class changes on shell (collapsed state, recording state)
    const _shell = $('shell');
    if (_shell && IS_NATIVE) {
      const _shellMo = new MutationObserver(updateOverlaySize);
      _shellMo.observe(_shell, { attributes: true, attributeFilter: ['class'] });
    }

    // Initial size adjustment on load
    if (IS_NATIVE) {
      setTimeout(updateOverlaySize, 300);
      setTimeout(updateOverlaySize, 1000);
    }`;

if (code.includes(oldResize)) {
  code = code.replace(oldResize, newResize);
  fixes++;
  console.log('[1] Replaced resize logic with content-based height calculation');
} else {
  console.log('[1] SKIP - resize block not found, trying alternative');
  // Try finding just the updateOverlaySize function
  const altOld = `function updateOverlaySize() {
      clearTimeout(_resizeDebounce);
      _resizeDebounce = setTimeout(() => {
        const shell = $('shell');
        if (!shell) return;
        requestResize(shell.scrollHeight);
      }, 80);
    }`;
  if (code.includes(altOld)) {
    console.log('[1b] Found updateOverlaySize, will replace full block line by line');
  }
}

if (fixes > 0) {
  fs.writeFileSync(file, code);
  console.log('[Done] ' + fixes + ' fix applied');
  // Verify the new code is present
  if (code.includes('getContentHeight')) {
    console.log('[Verify] getContentHeight function present');
  }
  if (code.includes('_lastResizeHeight')) {
    console.log('[Verify] Height dedup check present');
  }
} else {
  console.log('[FAIL] Could not find the resize block to replace');
  // Show what's around line 1793
  const lines = code.split('\n');
  console.log('Lines 1793-1800:');
  for (let i = 1792; i < 1800 && i < lines.length; i++) {
    console.log((i+1) + ': ' + lines[i]);
  }
}