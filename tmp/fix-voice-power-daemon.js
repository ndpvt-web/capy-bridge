// fix-voice-power-daemon.js
// Fix voice power to properly handle run-voice.sh daemon
const fs = require('fs');
const file = '/Users/nivesh/capy-bridge/modules/voice-assistant.js';
let code = fs.readFileSync(file, 'utf8');
let fixes = 0;

// Fix 1: Replace stopVoiceAgent
const oldStop = `function stopVoiceAgent(reason) {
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
  }`;

const newStop = `function stopVoiceAgent(reason) {
    try {
      // 1. Kill the run-voice.sh daemon (prevents auto-restart loop)
      require('child_process').execSync('pkill -TERM -f "bash.*run-voice.sh"', { stdio: 'pipe', timeout: 3000 });
    } catch (e) {}
    try {
      // 2. Kill sox processes from voice agent
      require('child_process').execSync('pkill -f "sox.*capy-voice"', { stdio: 'pipe', timeout: 3000 });
    } catch (e) {}
    try {
      // 3. Kill capy-voice.js process
      require('child_process').execSync('pkill -TERM -f "node capy-voice.js"', { stdio: 'pipe', timeout: 3000 });
    } catch (e) {}
    // 4. Write sentinel so stale daemons know not to restart
    try { require('fs').writeFileSync('/tmp/capy-voice-stopped', Date.now().toString()); } catch(e) {}
    voiceAgentStopped = true;
    console.log('[Voice Power] Agent + daemon STOPPED' + (reason ? ' (' + reason + ')' : ''));
    emitOverlayEvent({ type: 'voice_power', running: false, reason: reason || 'manual' });
    return true;
  }`;

if (code.includes(oldStop)) {
  code = code.replace(oldStop, newStop);
  fixes++;
  console.log('[1] Fixed stopVoiceAgent to kill daemon + sentinel');
}

// Fix 2: Replace startVoiceAgent  
const oldStart = `function startVoiceAgent(reason) {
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
  }`;

const newStart = `function startVoiceAgent(reason) {
    // Remove sentinel file
    try { require('fs').unlinkSync('/tmp/capy-voice-stopped'); } catch(e) {}
    if (isVoiceAgentRunning()) {
      voiceAgentStopped = false;
      voiceAutoStopped = false;
      return true;
    }
    try {
      // Spawn run-voice.sh daemon (has restart loop + env loading)
      const _fs = require('fs');
      const logFd = _fs.openSync('/Users/nivesh/capy-bridge/logs/voice.log', 'a');
      const proc = require('child_process').spawn('bash', ['run-voice.sh'], {
        cwd: '/Users/nivesh/capy-bridge',
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      proc.unref();
      voiceAgentStopped = false;
      voiceAutoStopped = false;
      console.log('[Voice Power] Daemon + agent STARTED' + (reason ? ' (' + reason + ')' : ''));
      emitOverlayEvent({ type: 'voice_power', running: true, reason: reason || 'manual' });
      return true;
    } catch (e) {
      console.error('[Voice Power] Start failed:', e.message);
      return false;
    }
  }`;

if (code.includes(oldStart)) {
  code = code.replace(oldStart, newStart);
  fixes++;
  console.log('[2] Fixed startVoiceAgent to spawn daemon');
}

if (fixes > 0) {
  fs.writeFileSync(file, code);
  console.log('[Done] ' + fixes + ' fixes applied');
  try {
    require('child_process').execSync('node -c "' + file + '"', { stdio: 'pipe' });
    console.log('[Syntax] OK');
  } catch (e) {
    console.error('[Syntax] ERROR:', e.stderr ? e.stderr.toString().slice(0, 500) : e.message);
  }
} else {
  console.log('[FAIL] Could not find patterns to replace');
}