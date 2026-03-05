const WebSocket = require('ws');
const { authWebSocket } = require('./auth');

// Store for connected Chrome extension clients
const chromeClients = new Map();
let requestId = 0;
const pendingRequests = new Map();

function setupChromeWebSocket(server) {
  const wss = new WebSocket.Server({
    server,
    path: '/chrome-ws',
  });

  wss.on('connection', (ws, req) => {
    // Auth check for external connections (extension connects locally without auth)
    const isLocal = req.socket.remoteAddress === '127.0.0.1' ||
                    req.socket.remoteAddress === '::1' ||
                    req.socket.remoteAddress === '::ffff:127.0.0.1';

    if (!isLocal && !authWebSocket(req)) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    const clientId = `chrome_${Date.now()}`;
    chromeClients.set(clientId, ws);
    console.log(`[Chrome Extension] Connected: ${clientId}`);

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data);

        // Response to a pending request
        if (msg.requestId && pendingRequests.has(msg.requestId)) {
          const { resolve } = pendingRequests.get(msg.requestId);
          pendingRequests.delete(msg.requestId);
          resolve(msg);
        }
      } catch (e) {
        console.error('[Chrome Extension] Bad message:', e.message);
      }
    });

    ws.on('close', () => {
      chromeClients.delete(clientId);
      console.log(`[Chrome Extension] Disconnected: ${clientId}`);
    });
  });

  return wss;
}

// Send command to Chrome extension and wait for response
function sendToChrome(action, params = {}, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const client = getActiveClient();
    if (!client) {
      return reject(new Error('No Chrome extension connected. Install and enable the extension.'));
    }

    const id = ++requestId;
    const msg = JSON.stringify({ requestId: id, action, ...params });

    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`Chrome extension request timed out after ${timeout}ms`));
    }, timeout);

    pendingRequests.set(id, {
      resolve: (result) => {
        clearTimeout(timer);
        resolve(result);
      },
    });

    client.send(msg);
  });
}

function getActiveClient() {
  for (const [, ws] of chromeClients) {
    if (ws.readyState === WebSocket.OPEN) return ws;
  }
  return null;
}

function isConnected() {
  return getActiveClient() !== null;
}

// High-level Chrome extension commands
async function getTabs() {
  return sendToChrome('getTabs');
}

async function navigateTab(tabId, url) {
  return sendToChrome('navigate', { tabId, url });
}

async function executeScript(tabId, code) {
  return sendToChrome('executeScript', { tabId, code });
}

async function getPageContent(tabId) {
  return sendToChrome('getPageContent', { tabId });
}

async function clickElement(tabId, selector) {
  return sendToChrome('click', { tabId, selector });
}

async function fillInput(tabId, selector, value) {
  return sendToChrome('fill', { tabId, selector, value });
}

async function captureTab(tabId) {
  return sendToChrome('captureTab', { tabId });
}

async function createTab(url) {
  return sendToChrome('createTab', { url });
}

async function closeTab(tabId) {
  return sendToChrome('closeTab', { tabId });
}

module.exports = {
  setupChromeWebSocket,
  sendToChrome,
  isConnected,
  getTabs,
  navigateTab,
  executeScript,
  getPageContent,
  clickElement,
  fillInput,
  captureTab,
  createTab,
  closeTab,
};
