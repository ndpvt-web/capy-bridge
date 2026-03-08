/**
 * Chrome Bridge - Server-side WebSocket relay to Chrome Extension
 *
 * Provides a clean async API for sending commands to the Chrome extension.
 * The extension handles all DOM operations via chrome.scripting.executeScript.
 *
 * All methods are thin wrappers around sendToChrome() which handles
 * request/response matching, timeouts, and connection management.
 */

const WebSocket = require('ws');
const { authWebSocket } = require('./auth');

const chromeClients = new Map();
let requestId = 0;
const pendingRequests = new Map();

// ================================================================
// WEBSOCKET SERVER
// ================================================================

function setupChromeWebSocket(server) {
  const wss = new WebSocket.Server({ server, path: '/chrome-ws' });

  wss.on('connection', (ws, req) => {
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

// ================================================================
// CORE TRANSPORT
// ================================================================

function getActiveClient() {
  for (const [, ws] of chromeClients) {
    if (ws.readyState === WebSocket.OPEN) return ws;
  }
  return null;
}

function isConnected() {
  return getActiveClient() !== null;
}

function sendToChrome(action, params = {}, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const client = getActiveClient();
    if (!client) {
      return reject(new Error('No Chrome extension connected'));
    }

    const id = ++requestId;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`Chrome request timed out (${timeout}ms): ${action}`));
    }, timeout);

    pendingRequests.set(id, {
      resolve: (result) => {
        clearTimeout(timer);
        resolve(result);
      },
    });

    client.send(JSON.stringify({ requestId: id, action, ...params }));
  });
}

// ================================================================
// TAB MANAGEMENT
// ================================================================

const getTabs = () => sendToChrome('getTabs');
const getActiveTab = () => sendToChrome('getActiveTab');
const createTab = (url, active) => sendToChrome('createTab', { url, active }, 45000);
const navigateTab = (tabId, url) => sendToChrome('navigate', { tabId, url }, 45000);
const closeTab = (tabId) => sendToChrome('closeTab', { tabId });
const focusTab = (tabId) => sendToChrome('focusTab', { tabId });
const reloadTab = (tabId) => sendToChrome('reloadTab', { tabId }, 45000);

// ================================================================
// SCREENSHOTS
// ================================================================

const captureTab = (tabId, format, quality) =>
  sendToChrome('captureTab', { tabId, format, quality });

// ================================================================
// PAGE CONTENT
// ================================================================

const getPageContent = (tabId) => sendToChrome('getPageContent', { tabId });
const getPageHTML = (tabId, maxLength) => sendToChrome('getPageHTML', { tabId, maxLength });

// ================================================================
// ELEMENT DISCOVERY
// ================================================================

const findElements = (tabId, selector, limit) =>
  sendToChrome('findElements', { tabId, selector, limit });

const findByText = (tabId, text, tagFilter, exact) =>
  sendToChrome('findByText', { tabId, text, tagFilter, exact });

// ================================================================
// CLICK
// ================================================================

const click = (tabId, selector, index) =>
  sendToChrome('click', { tabId, selector, index });

const clickByText = (tabId, text, tagFilter) =>
  sendToChrome('clickByText', { tabId, text, tagFilter });

// ================================================================
// FILL
// ================================================================

const fill = (tabId, selector, value, index) =>
  sendToChrome('fill', { tabId, selector, value, index });

const clearAndFill = (tabId, selector, value, index) =>
  sendToChrome('clearAndFill', { tabId, selector, value, index });

// ================================================================
// WAIT
// ================================================================

const waitForElement = (tabId, selector, opts = {}) =>
  sendToChrome('waitForElement', { tabId, selector, ...opts }, (opts.timeout || 15000) + 5000);

const waitForText = (tabId, text, opts = {}) =>
  sendToChrome('waitForText', { tabId, text, ...opts }, (opts.timeout || 15000) + 5000);

const waitForNavigation = (tabId, originalUrl, opts = {}) =>
  sendToChrome('waitForNavigation', { tabId, originalUrl, ...opts }, (opts.timeout || 20000) + 5000);

// ================================================================
// FILE UPLOAD
// ================================================================

const setFileInput = (tabId, base64Data, fileName, mimeType, selector) =>
  sendToChrome('setFileInput', { tabId, base64Data, fileName, mimeType, selector }, 60000);

const setFileInputMultiple = (tabId, files, selector) =>
  sendToChrome('setFileInputMultiple', { tabId, files, selector }, 120000);

// ================================================================
// SCRIPT EXECUTION
// ================================================================

const executeScript = (tabId, code) =>
  sendToChrome('executeScript', { tabId, code });

const executeScriptIsolated = (tabId, code) =>
  sendToChrome('executeScriptIsolated', { tabId, code });

// ================================================================
// FORM & KEYBOARD
// ================================================================

const submitForm = (tabId, selector) =>
  sendToChrome('submitForm', { tabId, selector });

const pressKey = (tabId, key, selector) =>
  sendToChrome('pressKey', { tabId, key, selector });

// ================================================================
// INSERT TEXT (contenteditable)
// ================================================================

const insertText = (tabId, selector, text, clear) =>
  sendToChrome('insertText', { tabId, selector, text, clear });

// ================================================================
// SCROLL
// ================================================================

const scroll = (tabId, direction, amount, selector) =>
  sendToChrome('scroll', { tabId, direction, amount, selector });

// ================================================================
// COOKIES
// ================================================================

const getCookies = (url) => sendToChrome('getCookies', { url });

// ================================================================
// EXPORTS
// ================================================================

module.exports = {
  // Infrastructure
  setupChromeWebSocket,
  sendToChrome,
  isConnected,

  // Tabs
  getTabs,
  getActiveTab,
  createTab,
  navigateTab,
  closeTab,
  focusTab,
  reloadTab,

  // Screenshots
  captureTab,

  // Page content
  getPageContent,
  getPageHTML,

  // Element discovery
  findElements,
  findByText,

  // Click
  click,
  clickByText,

  // Fill
  fill,
  clearAndFill,

  // Wait
  waitForElement,
  waitForText,
  waitForNavigation,

  // File upload
  setFileInput,
  setFileInputMultiple,

  // Script execution
  executeScript,
  executeScriptIsolated,

  // Form & keyboard
  submitForm,
  pressKey,

  // Insert text (contenteditable)
  insertText,

  // Scroll
  scroll,

  // Cookies
  getCookies,
};
