// add-feature-bar.js — Add the feature bar HTML after header
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/voice-overlay.html';
let code = fs.readFileSync(file, 'utf8');

const marker = `    </div>

    <!-- Recording indicator: HIDDEN by default, shown when glass-shell has .recording -->`;

const featureBar = `    </div>

    <!-- Feature bar: Notes, Proxy, Macros -->
    <div class="feature-bar" id="featureBar">
      <button class="fbtn" id="btnMeet" title="Record meeting notes">
        <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="2.5" fill="currentColor"/></svg>
        <span>Notes</span>
        <span class="fbtn-dot" id="meetDot"></span>
      </button>
      <button class="fbtn" id="btnProxy" title="AI meeting proxy">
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

    <!-- Recording indicator: HIDDEN by default, shown when glass-shell has .recording -->`;

if (code.includes(marker) && !code.includes('id="featureBar"')) {
  code = code.replace(marker, featureBar);
  fs.writeFileSync(file, code);
  console.log('[Done] Added feature bar HTML');
} else if (code.includes('id="featureBar"')) {
  console.log('[Done] Feature bar already exists');
} else {
  console.log('[FAIL] Could not find insertion marker');
}
