/**
 * Patch script for voice-overlay.html
 * Adds Phase 3+4 UI: macro library panel, error recovery, recording enhancements
 *
 * Run on Mac: node deploy-overlay-patch.js
 */

const fs = require('fs');
const path = require('path');

const OVERLAY_FILE = path.join(__dirname, 'voice-overlay.html');

let html = fs.readFileSync(OVERLAY_FILE, 'utf-8');

// ---- CSS INJECTION (before </style>) ----
const libraryCss = `
    /* ============ MACRO LIBRARY PANEL ============ */
    .macro-panel {
      display: none;
      flex-direction: column;
      position: absolute;
      top: 0; left: 0; right: 0; bottom: 0;
      background: rgba(10,10,15,0.98);
      z-index: 100;
      overflow: hidden;
    }
    .macro-panel.active { display: flex; }
    .macro-panel-header {
      display: flex; align-items: center; gap: 8px;
      padding: 12px 16px;
      border-bottom: 1px solid var(--border-subtle);
    }
    .macro-panel-title { font-size: 14px; font-weight: 600; flex: 1; }
    .macro-panel-close {
      background: none; border: none; color: var(--label-secondary);
      cursor: pointer; font-size: 16px; padding: 4px 8px; border-radius: 6px;
    }
    .macro-panel-close:hover { background: var(--surface-card); }
    .macro-search {
      padding: 8px 16px;
    }
    .macro-search input {
      width: 100%; padding: 8px 12px 8px 32px;
      background: var(--surface-card); border: 1px solid var(--border-card);
      border-radius: 8px; color: var(--label-primary);
      font-size: 13px; font-family: inherit;
    }
    .macro-search input:focus {
      outline: none; border-color: var(--tint-blue);
      box-shadow: 0 0 0 2px rgba(10,132,255,0.15);
    }
    .macro-search input::placeholder { color: var(--label-tertiary); }
    .macro-search-wrap { position: relative; }
    .macro-search-icon {
      position: absolute; left: 10px; top: 50%; transform: translateY(-50%);
      color: var(--label-tertiary); font-size: 14px; pointer-events: none;
    }
    .macro-grid {
      flex: 1; overflow-y: auto; padding: 8px 16px;
      display: grid; grid-template-columns: 1fr 1fr; gap: 8px;
      align-content: start;
    }
    .macro-card {
      background: var(--surface-card); border: 1px solid var(--border-card);
      border-radius: 10px; padding: 10px; cursor: pointer;
      transition: all 0.2s ease; position: relative;
    }
    .macro-card:hover {
      border-color: var(--tint-blue);
      background: var(--surface-card-active);
      transform: translateY(-1px);
      box-shadow: 0 4px 12px rgba(10,132,255,0.12);
    }
    .macro-card-name {
      font-size: 12px; font-weight: 600; color: var(--label-primary);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      margin-bottom: 4px;
    }
    .macro-card-meta {
      display: flex; justify-content: space-between;
      font-size: 10px; color: var(--label-tertiary); margin-bottom: 6px;
    }
    .macro-card-app {
      font-size: 10px; color: var(--tint-blue); opacity: 0.8;
      margin-bottom: 6px;
    }
    .macro-card-btns { display: flex; gap: 4px; }
    .macro-card-btns button {
      flex: 1; padding: 4px 0; border: none; border-radius: 6px;
      font-size: 10px; font-weight: 600; cursor: pointer;
      font-family: inherit; transition: all 0.15s ease;
    }
    .mcbtn-run { background: var(--tint-blue); color: #fff; }
    .mcbtn-run:hover { background: #2d9aff; }
    .mcbtn-del { background: rgba(255,69,58,0.12); color: var(--tint-red); }
    .mcbtn-del:hover { background: rgba(255,69,58,0.25); }
    .macro-empty {
      grid-column: 1 / -1; text-align: center; padding: 40px 20px;
      color: var(--label-tertiary); font-size: 13px;
    }
    .macro-empty-icon { font-size: 32px; margin-bottom: 8px; opacity: 0.5; }
    .macro-count {
      padding: 4px 16px 8px; font-size: 10px; color: var(--label-tertiary);
    }

    /* Library button in header */
    .hbtn.lib { position: relative; }
    .hbtn.lib svg { width: 14px; height: 14px; fill: currentColor; }
    .hbtn.lib .lib-badge {
      position: absolute; top: -2px; right: -2px;
      background: var(--tint-blue); color: #fff;
      font-size: 8px; font-weight: 700; min-width: 14px; height: 14px;
      border-radius: 7px; display: flex; align-items: center; justify-content: center;
      padding: 0 3px;
    }
    .hbtn.lib .lib-badge:empty { display: none; }

    /* ============ ERROR RECOVERY OVERLAY ============ */
    .error-recovery {
      display: none; position: absolute; inset: 0;
      background: rgba(10,10,15,0.95); z-index: 200;
      flex-direction: column; align-items: center; justify-content: center;
      padding: 24px; text-align: center;
    }
    .error-recovery.active { display: flex; }
    .error-recovery-icon { font-size: 28px; margin-bottom: 12px; color: var(--tint-red); }
    .error-recovery-title {
      font-size: 14px; font-weight: 600; color: var(--label-primary); margin-bottom: 4px;
    }
    .error-recovery-detail {
      font-size: 12px; color: var(--label-secondary); margin-bottom: 16px;
      max-width: 240px; line-height: 1.4;
    }
    .error-recovery-btns {
      display: grid; grid-template-columns: 1fr 1fr; gap: 8px; width: 100%;
      max-width: 240px;
    }
    .err-btn {
      padding: 8px 12px; border: 1px solid var(--border-card); border-radius: 8px;
      background: var(--surface-card); color: var(--label-primary);
      font-size: 12px; font-weight: 500; cursor: pointer;
      font-family: inherit; transition: all 0.15s ease;
    }
    .err-btn:hover { background: var(--surface-card-active); border-color: var(--tint-blue); }
    .err-btn.skip { color: var(--label-secondary); }
    .err-btn.retry { color: var(--tint-blue); }
    .err-btn.manual { color: var(--tint-green); grid-column: 1 / -1; }
    .err-btn.abort { color: var(--tint-red); grid-column: 1 / -1; background: rgba(255,69,58,0.08); }

    /* ============ CONFIRM DIALOG ============ */
    .confirm-dialog {
      display: none; position: absolute; inset: 0;
      background: rgba(10,10,15,0.9); z-index: 300;
      flex-direction: column; align-items: center; justify-content: center;
      padding: 24px;
    }
    .confirm-dialog.active { display: flex; }
    .confirm-box {
      background: var(--surface-card); border: 1px solid var(--border-card);
      border-radius: 12px; padding: 20px; text-align: center;
      max-width: 240px; width: 100%;
    }
    .confirm-box p { font-size: 13px; color: var(--label-primary); margin-bottom: 16px; }
    .confirm-btns { display: flex; gap: 8px; }
    .confirm-btns button {
      flex: 1; padding: 8px; border: none; border-radius: 8px;
      font-size: 12px; font-weight: 600; cursor: pointer; font-family: inherit;
    }
    .confirm-cancel { background: var(--surface-card); color: var(--label-secondary); border: 1px solid var(--border-card) !important; }
    .confirm-ok { background: var(--tint-red); color: #fff; }

    /* Replay tier indicators */
    .replay-tier {
      display: inline-flex; align-items: center; gap: 3px;
      font-size: 9px; font-weight: 700; padding: 1px 5px;
      border-radius: 4px; letter-spacing: 0.5px;
    }
    .replay-tier.t1 { background: rgba(48,209,88,0.15); color: var(--tint-green); }
    .replay-tier.t2 { background: rgba(255,214,10,0.15); color: #FFD60A; }
    .replay-tier.t3 { background: rgba(191,90,242,0.15); color: var(--tint-purple); }
`;

html = html.replace('  </style>', libraryCss + '\n  </style>');

// ---- HTML INJECTION: Library button (before minimize button) ----
const libButton = `<button class="hbtn lib" id="btnLib" title="Macro library">
          <svg viewBox="0 0 16 16"><path d="M2 2h3v3H2V2zm0 4.5h3v3H2v-3zm0 4.5h3v3H2v-3zM6.5 2H14v3H6.5V2zm0 4.5H14v3H6.5v-3zm0 4.5H14v3H6.5v-3z"/></svg>
          <span class="lib-badge" id="libBadge"></span>
        </button>
        `;

html = html.replace(
  '<button class="hbtn" id="btnMin"',
  libButton + '<button class="hbtn" id="btnMin"'
);

// ---- HTML INJECTION: Macro panel + error recovery + confirm dialog (before </div> of glass-shell, after body-area) ----
const panelHtml = `
    <!-- Macro Library Panel (Phase 3) -->
    <div class="macro-panel" id="macroPanel">
      <div class="macro-panel-header">
        <span class="macro-panel-title">Macros</span>
        <button class="macro-panel-close" id="macroPanelClose">&times;</button>
      </div>
      <div class="macro-search">
        <div class="macro-search-wrap">
          <span class="macro-search-icon">&#128269;</span>
          <input type="text" id="macroSearchInput" placeholder="Search macros...">
        </div>
      </div>
      <div class="macro-count" id="macroCount"></div>
      <div class="macro-grid" id="macroGrid"></div>
    </div>

    <!-- Error Recovery Overlay (Phase 4) -->
    <div class="error-recovery" id="errorRecovery">
      <div class="error-recovery-icon">&#9888;</div>
      <div class="error-recovery-title" id="errTitle">Step Failed</div>
      <div class="error-recovery-detail" id="errDetail">Could not find element</div>
      <div class="error-recovery-btns">
        <button class="err-btn skip" id="errSkip">Skip</button>
        <button class="err-btn retry" id="errRetry">Retry</button>
        <button class="err-btn manual" id="errManual">Click Manually</button>
        <button class="err-btn abort" id="errAbort">Abort Replay</button>
      </div>
    </div>

    <!-- Confirm Dialog -->
    <div class="confirm-dialog" id="confirmDialog">
      <div class="confirm-box">
        <p id="confirmMsg">Delete this macro?</p>
        <div class="confirm-btns">
          <button class="confirm-cancel" id="confirmCancel">Cancel</button>
          <button class="confirm-ok" id="confirmOk">Delete</button>
        </div>
      </div>
    </div>
`;

// Insert before the closing </div> of glass-shell (after body-area)
html = html.replace(
  '    </div>\n\n  <script>',
  '    </div>\n' + panelHtml + '\n  </div>\n\n  <script>'
);

// Fix: the above added an extra </div>, we need to be more precise
// Actually let me adjust - the glass-shell closing </div> is at the end before <script>
// The existing structure is: </div> (body-area) </div> (glass-shell) <script>
// So insert BEFORE the second </div>

// Actually the replace above might have issues. Let me do it more carefully.
// The pattern in the file is:
//     </div>  <- closes body-area
//   </div>    <- closes glass-shell
//   <script>

// Let me undo and redo
html = html.replace(panelHtml + '\n  </div>', panelHtml);

// ---- JS INJECTION: Macro library JavaScript (before the closing </script>) ----
const libraryJs = `

    // ============================================================
    // MACRO LIBRARY PANEL (Phase 3+4)
    // ============================================================
    const $macroPanel = $('macroPanel');
    const $macroGrid = $('macroGrid');
    const $macroSearchInput = $('macroSearchInput');
    const $macroCount = $('macroCount');
    const $btnLib = $('btnLib');
    const $libBadge = $('libBadge');
    const $macroPanelClose = $('macroPanelClose');
    const $errorRecovery = $('errorRecovery');
    const $confirmDialog = $('confirmDialog');

    let macroLibraryOpen = false;
    let macroList = [];
    let macroSearchDebounce = null;

    // Toggle library panel
    $btnLib.onclick = () => {
      macroLibraryOpen = !macroLibraryOpen;
      if (macroLibraryOpen) {
        $macroPanel.classList.add('active');
        loadMacros();
        $macroSearchInput.focus();
      } else {
        $macroPanel.classList.remove('active');
      }
    };
    $macroPanelClose.onclick = () => {
      macroLibraryOpen = false;
      $macroPanel.classList.remove('active');
    };

    // Search with debounce
    $macroSearchInput.oninput = () => {
      clearTimeout(macroSearchDebounce);
      macroSearchDebounce = setTimeout(() => loadMacros($macroSearchInput.value), 200);
    };

    async function loadMacros(query) {
      try {
        const url = query
          ? API_BASE + '/macro/list?q=' + encodeURIComponent(query)
          : API_BASE + '/macro/list';
        const res = await fetch(url, {
          headers: { 'Authorization': 'Bearer ' + TOKEN }
        });
        if (!res.ok) return;
        const data = await res.json();
        macroList = data.macros || [];
        renderMacroGrid(macroList);
        $macroCount.textContent = macroList.length + ' macro' + (macroList.length !== 1 ? 's' : '');
        $libBadge.textContent = macroList.length > 0 ? macroList.length : '';
      } catch(e) {
        console.warn('[Library] Load error:', e);
      }
    }

    function renderMacroGrid(macros) {
      if (macros.length === 0) {
        $macroGrid.innerHTML = '<div class="macro-empty"><div class="macro-empty-icon">&#9881;</div>No macros yet<br><small>Say "Hey Capy, watch me" to record</small></div>';
        return;
      }
      $macroGrid.innerHTML = macros.map(m => {
        const ago = timeAgo(m.lastUsed || m.createdAt);
        const appIcon = getAppEmoji(m.appContext || '');
        return '<div class="macro-card" data-id="' + esc(m.id) + '">' +
          '<div class="macro-card-name">' + esc(m.name || m.id) + '</div>' +
          '<div class="macro-card-app">' + appIcon + ' ' + esc(m.appContext || 'Desktop') + '</div>' +
          '<div class="macro-card-meta">' +
            '<span>' + (m.stepCount || 0) + ' steps</span>' +
            '<span>' + ago + '</span>' +
          '</div>' +
          '<div class="macro-card-btns">' +
            '<button class="mcbtn-run" onclick="runMacro(\\'' + esc(m.id) + '\\')">Run</button>' +
            '<button class="mcbtn-del" onclick="deleteMacroConfirm(\\'' + esc(m.id) + '\\',\\'' + esc(m.name||'') + '\\')">Del</button>' +
          '</div>' +
        '</div>';
      }).join('');
    }

    function getAppEmoji(app) {
      const a = (app || '').toLowerCase();
      if (a.includes('finder')) return '&#128193;';
      if (a.includes('safari') || a.includes('chrome') || a.includes('firefox')) return '&#127760;';
      if (a.includes('terminal') || a.includes('iterm')) return '&#128187;';
      if (a.includes('code') || a.includes('xcode')) return '&#128221;';
      if (a.includes('mail')) return '&#9993;';
      if (a.includes('calendar')) return '&#128197;';
      if (a.includes('notes')) return '&#128196;';
      if (a.includes('slack') || a.includes('discord') || a.includes('messages')) return '&#128172;';
      return '&#9881;';
    }

    function timeAgo(ts) {
      if (!ts) return 'Never';
      const d = typeof ts === 'string' ? new Date(ts) : new Date(ts);
      const s = Math.floor((Date.now() - d.getTime()) / 1000);
      if (s < 60) return 'Just now';
      if (s < 3600) return Math.floor(s/60) + 'm ago';
      if (s < 86400) return Math.floor(s/3600) + 'h ago';
      if (s < 604800) return Math.floor(s/86400) + 'd ago';
      return d.toLocaleDateString();
    }

    async function runMacro(id) {
      macroLibraryOpen = false;
      $macroPanel.classList.remove('active');
      try {
        const res = await fetch(API_BASE + '/macro/replay/' + id, {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        });
        const data = await res.json();
        if (!data.success) console.warn('[Library] Replay result:', data);
      } catch(e) {
        console.error('[Library] Replay error:', e);
      }
    }

    let pendingDeleteId = null;
    function deleteMacroConfirm(id, name) {
      pendingDeleteId = id;
      $('confirmMsg').textContent = 'Delete "' + (name || id) + '"?';
      $confirmDialog.classList.add('active');
    }
    $('confirmCancel').onclick = () => {
      pendingDeleteId = null;
      $confirmDialog.classList.remove('active');
    };
    $('confirmOk').onclick = async () => {
      $confirmDialog.classList.remove('active');
      if (!pendingDeleteId) return;
      try {
        await fetch(API_BASE + '/macro/' + pendingDeleteId, {
          method: 'DELETE',
          headers: { 'Authorization': 'Bearer ' + TOKEN }
        });
        loadMacros($macroSearchInput.value);
      } catch(e) {}
      pendingDeleteId = null;
    };

    // Error Recovery UI
    let errorRecoveryResolve = null;
    function showErrorRecovery(stepNum, detail) {
      $('errTitle').textContent = 'Step ' + stepNum + ' Failed';
      $('errDetail').textContent = detail || 'Could not find the target element';
      $errorRecovery.classList.add('active');
      return new Promise(resolve => { errorRecoveryResolve = resolve; });
    }
    $('errSkip').onclick = () => { $errorRecovery.classList.remove('active'); if (errorRecoveryResolve) errorRecoveryResolve('skip'); };
    $('errRetry').onclick = () => { $errorRecovery.classList.remove('active'); if (errorRecoveryResolve) errorRecoveryResolve('retry'); };
    $('errManual').onclick = () => { $errorRecovery.classList.remove('active'); if (errorRecoveryResolve) errorRecoveryResolve('manual'); };
    $('errAbort').onclick = () => { $errorRecovery.classList.remove('active'); if (errorRecoveryResolve) errorRecoveryResolve('abort'); };

    // Add replay tier indicator to replay progress handler
    const origHandleReplayProgress = function(msg) {
      // Already handled in main handleMessage - this enhances with tier info
      const tierEl = document.querySelector('.replay-tier');
      if (tierEl && msg.tier) {
        tierEl.className = 'replay-tier t' + msg.tier;
        tierEl.textContent = 'T' + msg.tier;
      }
    };

    // Handle show_macro_library event from voice commands
    // (Integrated in handleMessage switch)

    // Load macro count on startup (for badge)
    setTimeout(() => loadMacros(), 2000);
`;

html = html.replace('  </script>', libraryJs + '\n  </script>');

// ---- PATCH: Add show_macro_library case to handleMessage switch ----
html = html.replace(
  "case 'idle':",
  `case 'show_macro_library':
          macroLibraryOpen = true;
          $macroPanel.classList.add('active');
          loadMacros();
          break;

        case 'replay_progress': {
          // Add tier indicator to existing replay UI
          if (msg.tier) {
            const tierHtml = '<span class="replay-tier t' + msg.tier + '">T' + msg.tier + '</span>';
            const labelEl = $('replayLabel');
            if (labelEl && !labelEl.querySelector('.replay-tier')) {
              labelEl.innerHTML = 'Replaying ' + tierHtml;
            } else if (labelEl) {
              const existing = labelEl.querySelector('.replay-tier');
              if (existing) { existing.className = 'replay-tier t' + msg.tier; existing.textContent = 'T' + msg.tier; }
            }
          }
          // Fall through to existing handler
        }

        case 'idle':`
);

// ---- PATCH: Prevent drag on library UI elements ----
html = html.replace(
  "if (el.closest('.hbtn')) return false;",
  "if (el.closest('.hbtn, .macro-panel, .error-recovery, .confirm-dialog')) return false;"
);

// Write patched file
fs.writeFileSync(OVERLAY_FILE, html, 'utf-8');
console.log('[Patch] voice-overlay.html patched (' + html.length + ' bytes)');
