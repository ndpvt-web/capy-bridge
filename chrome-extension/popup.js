// Check connection status
async function checkStatus() {
  const statusEl = document.getElementById('status');
  const dotEl = document.getElementById('dot');
  const textEl = document.getElementById('statusText');

  try {
    // Try to connect to local bridge to check if it's running
    const response = await fetch('http://127.0.0.1:7888/health');
    const data = await response.json();

    if (data.status === 'ok') {
      statusEl.className = 'status connected';
      dotEl.className = 'dot green';
      textEl.textContent = `Connected - Bridge v${data.version || '1.0'}`;
    } else {
      throw new Error('Not ok');
    }
  } catch {
    statusEl.className = 'status disconnected';
    dotEl.className = 'dot red';
    textEl.textContent = 'Disconnected - Is bridge server running?';
  }
}

document.getElementById('reconnect').addEventListener('click', () => {
  // Send message to background to reconnect
  chrome.runtime.sendMessage({ action: 'reconnect' });
  setTimeout(checkStatus, 1000);
});

checkStatus();
