// add-missing-html.js — Add missing macro panel + error/confirm dialog HTML
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/voice-overlay.html';
let code = fs.readFileSync(file, 'utf8');
let fixes = 0;

// 1. Add macro panel HTML before the closing </div> of glass-shell
// Find the body-area closing and add macro panel after it
const bodyAreaEnd = `</div>
    </div>
  </div>
</div>

<script>`;
if (!code.includes('id="macroPanel"') && code.includes(bodyAreaEnd)) {
  const macroHTML = `</div>
    </div>

    <!-- Macro library panel -->
    <div class="macro-panel" id="macroPanel">
      <div class="macro-panel-header">
        <span class="macro-panel-title">Macros</span>
        <input type="text" class="macro-search" id="macroSearchInput" placeholder="Search macros...">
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
</div>

<script>`;
  code = code.replace(bodyAreaEnd, macroHTML);
  fixes++;
  console.log('[1] Added macro panel + error recovery + confirm dialog HTML');
}

// 2. Also add null-safety to critical macro panel operations
// Wrap $macroPanel usage with null checks
const unsafeMacroToggle = `if (macroLibraryOpen) {
        $macroPanel.classList.add('active');
        loadMacros();
        $macroSearchInput.focus();
      } else {
        $macroPanel.classList.remove('active');
      }`;
const safeMacroToggle = `if (macroLibraryOpen) {
        if ($macroPanel) $macroPanel.classList.add('active');
        loadMacros();
        if ($macroSearchInput) $macroSearchInput.focus();
      } else {
        if ($macroPanel) $macroPanel.classList.remove('active');
      }`;
if (code.includes(unsafeMacroToggle)) {
  code = code.replace(unsafeMacroToggle, safeMacroToggle);
  fixes++;
  console.log('[2] Added null-safety to macro panel toggle');
}

// 3. Null-safety for macroPanelClose
const unsafeClose = `$macroPanelClose.onclick = () => {
      macroLibraryOpen = false;
      $macroPanel.classList.remove('active');
    };`;
const safeClose = `if ($macroPanelClose) $macroPanelClose.onclick = () => {
      macroLibraryOpen = false;
      if ($macroPanel) $macroPanel.classList.remove('active');
    };`;
if (code.includes(unsafeClose)) {
  code = code.replace(unsafeClose, safeClose);
  fixes++;
  console.log('[3] Added null-safety to macro close handler');
}

// 4. Null-safety for macroGrid
code = code.replace(
  /\$macroGrid\.innerHTML\s*=/g,
  'if ($macroGrid) $macroGrid.innerHTML ='
);
fixes++;
console.log('[4] Added null-safety to macroGrid innerHTML');

// 5. Null-safety for confirmDialog/errorRecovery
code = code.replace(
  /\$confirmDialog\.style/g,
  '($confirmDialog && $confirmDialog).style'
);
code = code.replace(
  /\$errorRecovery\.style/g,
  '($errorRecovery && $errorRecovery).style'
);

if (fixes > 0) {
  fs.writeFileSync(file, code);
  console.log('[Done] ' + fixes + ' fixes applied');
} else {
  console.log('[Done] No changes needed');
}
