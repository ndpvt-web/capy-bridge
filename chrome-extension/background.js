// Capy Bridge Chrome Extension - Service Worker
// Connects to local bridge server via WebSocket and executes commands

let ws = null;
let connected = false;
let reconnectTimer = null;
const BRIDGE_URL = 'ws://127.0.0.1:7888/chrome-ws';

// Connect to the local bridge server
function connect() {
  if (ws && ws.readyState === WebSocket.OPEN) return;

  try {
    ws = new WebSocket(BRIDGE_URL);

    ws.onopen = () => {
      connected = true;
      console.log('[Capy Bridge] Connected to bridge server');
      updateBadge('ON', '#4CAF50');
      clearReconnect();
    };

    ws.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data);
        const result = await handleCommand(msg);
        ws.send(JSON.stringify({ requestId: msg.requestId, ...result }));
      } catch (err) {
        console.error('[Capy Bridge] Command error:', err);
        if (event.data) {
          try {
            const msg = JSON.parse(event.data);
            ws.send(JSON.stringify({
              requestId: msg.requestId,
              error: err.message,
            }));
          } catch {}
        }
      }
    };

    ws.onclose = () => {
      connected = false;
      updateBadge('OFF', '#F44336');
      scheduleReconnect();
    };

    ws.onerror = () => {
      connected = false;
      updateBadge('OFF', '#F44336');
    };
  } catch (err) {
    console.error('[Capy Bridge] Connection failed:', err);
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, 5000);
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function updateBadge(text, color) {
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
}

// Handle commands from bridge server
async function handleCommand(msg) {
  const { action } = msg;

  switch (action) {
    case 'getTabs': {
      const tabs = await chrome.tabs.query({});
      return {
        tabs: tabs.map(t => ({
          id: t.id,
          url: t.url,
          title: t.title,
          active: t.active,
          windowId: t.windowId,
        })),
      };
    }

    case 'navigate': {
      await chrome.tabs.update(msg.tabId, { url: msg.url });
      // Wait for load
      await waitForTabLoad(msg.tabId);
      const tab = await chrome.tabs.get(msg.tabId);
      return { url: tab.url, title: tab.title };
    }

    case 'createTab': {
      const tab = await chrome.tabs.create({ url: msg.url || 'about:blank' });
      if (msg.url) await waitForTabLoad(tab.id);
      return { tabId: tab.id, url: tab.url };
    }

    case 'closeTab': {
      await chrome.tabs.remove(msg.tabId);
      return { closed: msg.tabId };
    }

    case 'executeScript': {
      const results = await chrome.scripting.executeScript({
        target: { tabId: msg.tabId },
        func: (code) => {
          try {
            return eval(code);
          } catch (e) {
            return { error: e.message };
          }
        },
        args: [msg.code],
      });
      return { result: results[0]?.result };
    }

    case 'getPageContent': {
      const results = await chrome.scripting.executeScript({
        target: { tabId: msg.tabId },
        func: () => ({
          title: document.title,
          url: window.location.href,
          text: document.body.innerText.substring(0, 50000),
          html: document.documentElement.outerHTML.substring(0, 100000),
        }),
      });
      return results[0]?.result || { error: 'Failed to get content' };
    }

    case 'click': {
      const results = await chrome.scripting.executeScript({
        target: { tabId: msg.tabId },
        func: (selector) => {
          const el = document.querySelector(selector);
          if (!el) return { error: 'Element not found: ' + selector };
          el.click();
          return { clicked: selector };
        },
        args: [msg.selector],
      });
      return results[0]?.result || { error: 'Script failed' };
    }

    case 'fill': {
      const results = await chrome.scripting.executeScript({
        target: { tabId: msg.tabId },
        func: (selector, value) => {
          const el = document.querySelector(selector);
          if (!el) return { error: 'Element not found: ' + selector };
          el.focus();
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { filled: selector, value };
        },
        args: [msg.selector, msg.value],
      });
      return results[0]?.result || { error: 'Script failed' };
    }

    case 'captureTab': {
      const dataUrl = await chrome.tabs.captureVisibleTab(null, {
        format: 'png',
        quality: 90,
      });
      return { screenshot: dataUrl };
    }

    default:
      return { error: `Unknown action: ${action}` };
  }
}

// Wait for a tab to finish loading
function waitForTabLoad(tabId, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(); // Resolve anyway after timeout
    }, timeout);

    function listener(updatedTabId, info) {
      if (updatedTabId === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(listener);
  });
}

// Auto-connect on startup
connect();

// Reconnect when extension wakes up
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);

// Keep alive - ping every 25 seconds
setInterval(() => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ action: 'ping' }));
  } else {
    connect();
  }
}, 25000);
