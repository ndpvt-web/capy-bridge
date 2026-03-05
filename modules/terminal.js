const { spawn } = require('child_process');
const path = require('path');

// Dangerous command patterns to block
const BLOCKED_PATTERNS = [
  /rm\s+-rf\s+\/(?!\w)/,       // rm -rf / (root)
  /mkfs\./,                     // format disk
  /dd\s+if=.*of=\/dev/,        // raw disk write
  /:(){ :\|:& };:/,            // fork bomb
  />\s*\/dev\/sda/,            // overwrite disk
];

function isBlocked(command) {
  return BLOCKED_PATTERNS.some(pattern => pattern.test(command));
}

// Execute a shell command and return output
function execCommand(command, options = {}) {
  return new Promise((resolve, reject) => {
    if (isBlocked(command)) {
      return reject(new Error('Command blocked for safety'));
    }

    const cwd = options.cwd || process.env.HOME;
    const timeout = options.timeout || 120000; // 2 min default

    const child = spawn('/bin/zsh', ['-l', '-c', command], {
      cwd,
      timeout,
      env: { ...process.env, ...options.env },
      maxBuffer: 10 * 1024 * 1024, // 10MB
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    child.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    child.on('close', (code) => {
      resolve({
        exitCode: code,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });

    child.on('error', (err) => {
      reject(err);
    });
  });
}

// Execute command with streaming (returns child process)
function execStreaming(command, options = {}) {
  if (isBlocked(command)) {
    throw new Error('Command blocked for safety');
  }

  const cwd = options.cwd || process.env.HOME;

  return spawn('/bin/zsh', ['-l', '-c', command], {
    cwd,
    env: { ...process.env, ...options.env },
  });
}

module.exports = { execCommand, execStreaming, isBlocked };
