// add-macro-panel.js — Add missing macro panel HTML
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/voice-overlay.html';
let code = fs.readFileSync(file, 'utf8');

// Insert macro panel, error recovery, and confirm dialog before </div></div><script>
const marker = `    </div>
  </div>

  <script>`;

const replacement = `    </div>

    <!-- Macro library panel (slides over body-area) -->
    <div class="macro-panel" id="macroPanel">
      <div class="macro-panel-header">
        <span class="macro-panel-title">Macros</span>
        <input type="text" class="macro-search" id="macroSearchInput" placeholder="Search...">
        <span class="macro-count" id="macroCount"></span>
        <button class="macro-panel-close" id="macroPanelClose">&times;</button>
      </div>
      <div class="macro-grid" id="macroGrid"></div>
    </div>

    <!-- Error recovery dialog -->
    <div class="error-recovery" id="errorRecovery" style="display:none">
      <div class="err-title" id="errTitle">Error</div>
      <div class="err-detail" id="errDetail"></div>
      <div class="err-actions">
        <button id="errSkip">Skip</button>
        <button id="errRetry">Retry</button>
        <button id="errManual">Manual</button>
        <button id="errAbort">Abort</button>
      </div>
    </div>

    <!-- Confirm dialog -->
    <div class="confirm-dialog" id="confirmDialog" style="display:none">
      <div class="confirm-msg" id="confirmMsg"></div>
      <div class="confirm-actions">
        <button id="confirmCancel">Cancel</button>
        <button id="confirmOk">OK</button>
      </div>
    </div>

  </div>

  <script>`;

if (code.includes(marker) && !code.includes('id="macroPanel"')) {
  code = code.replace(marker, replacement);
  fs.writeFileSync(file, code);
  console.log('[Done] Added macro panel + error recovery + confirm dialog HTML');
} else if (code.includes('id="macroPanel"')) {
  console.log('[Done] Already has macro panel');
} else {
  console.log('[FAIL] Could not find insertion marker');
  // Debug: show what's around the end
  const idx = code.lastIndexOf('</div>\n  </div>');
  if (idx >= 0) {
    console.log('Found at index', idx);
    console.log(code.slice(idx, idx + 60).replace(/\n/g, '\\n'));
  }
}
