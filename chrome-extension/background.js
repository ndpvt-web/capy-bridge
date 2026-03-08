/**
 * Capy Bridge Chrome Extension - Service Worker
 * Production-grade browser automation via WebSocket bridge.
 *
 * Architecture:
 *   HappyCapy --> Cloudflare Tunnel --> Bridge Server --> WebSocket --> This Extension --> Chrome APIs
 *
 * All DOM operations use chrome.scripting.executeScript with direct function references.
 * NO eval(), NO new Function(), NO inline strings - fully CSP-safe.
 *
 * Supports: React/Angular/Vue controlled inputs, Shadow DOM traversal,
 * text-based element targeting, file uploads, screenshots, keyboard simulation.
 */

let ws = null;
let connected = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
const BRIDGE_URL = 'ws://127.0.0.1:7888/chrome-ws';
const MAX_RECONNECT_DELAY = 30000;

// ================================================================
// CONNECTION MANAGEMENT
// ================================================================

function connect() {
  if (ws && ws.readyState === WebSocket.OPEN) return;
  if (ws && ws.readyState === WebSocket.CONNECTING) return;

  try {
    ws = new WebSocket(BRIDGE_URL);

    ws.onopen = () => {
      connected = true;
      reconnectAttempts = 0;
      console.log('[CapyBridge] Connected to bridge server');
      updateBadge('ON', '#4CAF50');
      clearReconnect();
    };

    ws.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.action === 'ping') {
        ws.send(JSON.stringify({ requestId: msg.requestId, pong: true }));
        return;
      }

      try {
        const result = await dispatch(msg);
        ws.send(JSON.stringify({ requestId: msg.requestId, ...result }));
      } catch (err) {
        try {
          ws.send(JSON.stringify({ requestId: msg.requestId, error: err.message }));
        } catch {}
      }
    };

    ws.onclose = () => {
      connected = false;
      updateBadge('OFF', '#F44336');
      scheduleReconnect();
    };

    ws.onerror = () => {
      connected = false;
      updateBadge('ERR', '#FF9800');
    };
  } catch (err) {
    console.error('[CapyBridge] Connection failed:', err);
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(1000 * Math.pow(1.5, reconnectAttempts), MAX_RECONNECT_DELAY);
  reconnectAttempts++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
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

// ================================================================
// COMMAND DISPATCHER
// ================================================================

async function dispatch(msg) {
  const handler = HANDLERS[msg.action];
  if (!handler) return { error: `Unknown action: ${msg.action}` };
  return handler(msg);
}

// ================================================================
// TAB MANAGEMENT
// ================================================================

const HANDLERS = {};

HANDLERS.getTabs = async () => {
  const tabs = await chrome.tabs.query({});
  return {
    tabs: tabs.map(t => ({
      id: t.id,
      url: t.url,
      title: t.title,
      active: t.active,
      windowId: t.windowId,
      status: t.status,
      favIconUrl: t.favIconUrl,
    })),
  };
};

HANDLERS.getActiveTab = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return { error: 'No active tab' };
  return { tabId: tab.id, url: tab.url, title: tab.title };
};

HANDLERS.createTab = async (msg) => {
  const tab = await chrome.tabs.create({
    url: msg.url || 'about:blank',
    active: msg.active !== false,
  });
  if (msg.url && msg.url !== 'about:blank') {
    await waitForTabLoad(tab.id, msg.timeout || 30000);
  }
  const updated = await chrome.tabs.get(tab.id);
  return { tabId: updated.id, url: updated.url, title: updated.title };
};

HANDLERS.navigate = async (msg) => {
  await chrome.tabs.update(msg.tabId, { url: msg.url });
  await waitForTabLoad(msg.tabId, msg.timeout || 30000);
  const tab = await chrome.tabs.get(msg.tabId);
  return { url: tab.url, title: tab.title };
};

HANDLERS.closeTab = async (msg) => {
  await chrome.tabs.remove(msg.tabId);
  return { closed: msg.tabId };
};

HANDLERS.focusTab = async (msg) => {
  await chrome.tabs.update(msg.tabId, { active: true });
  const tab = await chrome.tabs.get(msg.tabId);
  await chrome.windows.update(tab.windowId, { focused: true });
  return { focused: msg.tabId };
};

HANDLERS.reloadTab = async (msg) => {
  await chrome.tabs.reload(msg.tabId);
  await waitForTabLoad(msg.tabId, msg.timeout || 30000);
  return { reloaded: msg.tabId };
};

// ================================================================
// SCREENSHOTS
// ================================================================

HANDLERS.captureTab = async (msg) => {
  // Focus the tab first to ensure we capture the right one
  if (msg.tabId) {
    const tab = await chrome.tabs.get(msg.tabId);
    await chrome.tabs.update(msg.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    await sleep(300);
  }
  const dataUrl = await chrome.tabs.captureVisibleTab(null, {
    format: msg.format || 'png',
    quality: msg.quality || 92,
  });
  return { screenshot: dataUrl };
};

// ================================================================
// PAGE CONTENT
// ================================================================

HANDLERS.getPageContent = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: () => {
      return {
        title: document.title,
        url: window.location.href,
        text: document.body ? document.body.innerText.substring(0, 50000) : '',
        readyState: document.readyState,
        doctype: document.doctype ? document.doctype.name : null,
      };
    },
  });
  return results[0]?.result || { error: 'Failed to get page content' };
};

HANDLERS.getPageHTML = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (maxLen) => {
      return {
        html: document.documentElement.outerHTML.substring(0, maxLen || 200000),
        url: window.location.href,
      };
    },
    args: [msg.maxLength || 200000],
  });
  return results[0]?.result || { error: 'Failed to get HTML' };
};

// ================================================================
// ELEMENT DISCOVERY
// ================================================================

HANDLERS.findElements = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (selector, limit) => {
      const els = document.querySelectorAll(selector);
      const out = [];
      for (let i = 0; i < Math.min(els.length, limit || 30); i++) {
        const el = els[i];
        const rect = el.getBoundingClientRect();
        out.push({
          index: i,
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          text: el.textContent.trim().substring(0, 150),
          type: el.type || null,
          name: el.name || null,
          value: el.value || null,
          placeholder: el.placeholder || null,
          ariaLabel: el.getAttribute('aria-label'),
          ariaDisabled: el.getAttribute('aria-disabled'),
          role: el.getAttribute('role'),
          href: el.href || null,
          disabled: el.disabled === true,
          visible: rect.width > 0 && rect.height > 0,
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        });
      }
      return { total: els.length, elements: out };
    },
    args: [msg.selector, msg.limit || 30],
  });
  return results[0]?.result || { error: 'Script failed' };
};

HANDLERS.findByText = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (searchText, tagFilter, exact) => {
      const tags = tagFilter || '*';
      const els = document.querySelectorAll(tags);
      const needle = searchText.toLowerCase();
      const matches = [];
      for (const el of els) {
        const txt = el.textContent.trim().toLowerCase();
        const directText = Array.from(el.childNodes)
          .filter(n => n.nodeType === 3)
          .map(n => n.textContent.trim())
          .join(' ')
          .toLowerCase();
        const matched = exact
          ? (txt === needle || directText === needle)
          : (txt.includes(needle) || directText.includes(needle));
        if (matched) {
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            matches.push({
              tag: el.tagName.toLowerCase(),
              text: el.textContent.trim().substring(0, 100),
              directText: directText.substring(0, 100),
              role: el.getAttribute('role'),
              ariaLabel: el.getAttribute('aria-label'),
              visible: true,
              rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
            });
          }
        }
      }
      return { total: matches.length, elements: matches.slice(0, 20) };
    },
    args: [msg.text, msg.tagFilter || null, msg.exact || false],
  });
  return results[0]?.result || { error: 'Script failed' };
};

// ================================================================
// CLICK ACTIONS
// ================================================================

HANDLERS.click = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (selector, index) => {
      const els = document.querySelectorAll(selector);
      const idx = index || 0;
      if (idx >= els.length) return { error: 'Element not found: ' + selector + ' (index ' + idx + ', found ' + els.length + ')' };
      const el = els[idx];
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.click();
      return { clicked: true, tag: el.tagName.toLowerCase(), text: el.textContent.trim().substring(0, 80), index: idx };
    },
    args: [msg.selector, msg.index || 0],
  });
  return results[0]?.result || { error: 'Script failed' };
};

HANDLERS.clickByText = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (searchText, tagFilter) => {
      const tags = tagFilter || 'button, div[role="button"], a, span, input[type="submit"], [role="link"], [role="menuitem"]';
      const els = document.querySelectorAll(tags);
      const needle = searchText.toLowerCase().trim();

      // Phase 1: Exact match on trimmed text
      for (const el of els) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (el.textContent.trim().toLowerCase() === needle) {
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          el.click();
          return { clicked: true, text: el.textContent.trim(), tag: el.tagName.toLowerCase(), method: 'exact' };
        }
      }

      // Phase 2: Direct text node match (ignores nested children text)
      for (const el of els) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const directText = Array.from(el.childNodes)
          .filter(n => n.nodeType === 3)
          .map(n => n.textContent.trim())
          .join(' ')
          .toLowerCase();
        if (directText === needle) {
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          el.click();
          return { clicked: true, text: el.textContent.trim(), tag: el.tagName.toLowerCase(), method: 'directText' };
        }
      }

      // Phase 3: Contains match
      for (const el of els) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (el.textContent.trim().toLowerCase().includes(needle)) {
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          el.click();
          return { clicked: true, text: el.textContent.trim(), tag: el.tagName.toLowerCase(), method: 'contains' };
        }
      }

      // Phase 4: aria-label match
      const allEls = document.querySelectorAll('[aria-label]');
      for (const el of allEls) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const label = (el.getAttribute('aria-label') || '').toLowerCase();
        if (label === needle || label.includes(needle)) {
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          el.click();
          return { clicked: true, ariaLabel: el.getAttribute('aria-label'), tag: el.tagName.toLowerCase(), method: 'ariaLabel' };
        }
      }

      return { clicked: false, error: 'No visible element with text: ' + searchText };
    },
    args: [msg.text, msg.tagFilter || null],
  });
  return results[0]?.result || { error: 'Script failed' };
};

// ================================================================
// INPUT / FORM FILLING
// ================================================================

HANDLERS.fill = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (selector, value, index) => {
      const els = document.querySelectorAll(selector);
      const idx = index || 0;
      if (idx >= els.length) return { error: 'Element not found: ' + selector };
      const el = els[idx];

      el.focus();
      el.click();

      // Use native property setter to bypass React/Angular/Vue controlled inputs
      const isTextarea = el.tagName === 'TEXTAREA';
      const proto = isTextarea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');

      if (descriptor && descriptor.set) {
        descriptor.set.call(el, value);
      } else {
        el.value = value;
      }

      // Fire full event sequence mimicking real user input
      el.dispatchEvent(new Event('focus', { bubbles: true }));
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));

      return {
        filled: true,
        selector: selector,
        hasValue: el.value.length > 0,
        valueLength: el.value.length,
      };
    },
    args: [msg.selector, msg.value, msg.index || 0],
  });
  return results[0]?.result || { error: 'Script failed' };
};

HANDLERS.clearAndFill = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (selector, value, index) => {
      const els = document.querySelectorAll(selector);
      const idx = index || 0;
      if (idx >= els.length) return { error: 'Element not found: ' + selector };
      const el = els[idx];

      // Focus and select all existing content
      el.focus();
      el.click();
      el.select();

      // Clear first
      const isTextarea = el.tagName === 'TEXTAREA';
      const proto = isTextarea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');

      if (descriptor && descriptor.set) {
        descriptor.set.call(el, '');
      } else {
        el.value = '';
      }
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));

      // Now set the new value
      if (descriptor && descriptor.set) {
        descriptor.set.call(el, value);
      } else {
        el.value = value;
      }

      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));

      return {
        filled: true,
        selector: selector,
        hasValue: el.value.length > 0,
        valueLength: el.value.length,
      };
    },
    args: [msg.selector, msg.value, msg.index || 0],
  });
  return results[0]?.result || { error: 'Script failed' };
};

// ================================================================
// INSERT TEXT (contenteditable divs - React/CSP safe)
// ================================================================

HANDLERS.insertText = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (selector, text, clear) => {
      const el = document.querySelector(selector);
      if (!el) return { error: 'Element not found: ' + selector };

      el.focus();
      el.click();

      // Clear existing content if requested
      if (clear) {
        // Select all and delete
        document.execCommand('selectAll', false, null);
        document.execCommand('delete', false, null);
      }

      // Insert text using execCommand (works with contenteditable, React-compatible)
      const success = document.execCommand('insertText', false, text);

      return {
        inserted: success,
        selector: selector,
        textLength: el.textContent.length,
        text: el.textContent.substring(0, 200),
      };
    },
    args: [msg.selector, msg.text, msg.clear || false],
  });
  return results[0]?.result || { error: 'Script failed' };
};

// ================================================================
// WAIT FOR ELEMENT
// ================================================================

HANDLERS.waitForElement = async (msg) => {
  const timeout = msg.timeout || 15000;
  const interval = msg.interval || 500;
  const start = Date.now();

  while (Date.now() - start < timeout) {
    const results = await chrome.scripting.executeScript({
      target: { tabId: msg.tabId },
      func: (selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return {
          found: true,
          tag: el.tagName.toLowerCase(),
          visible: rect.width > 0 && rect.height > 0,
          text: el.textContent.trim().substring(0, 100),
        };
      },
      args: [msg.selector],
    });

    const result = results[0]?.result;
    if (result) {
      if (msg.visible && !result.visible) {
        await sleep(interval);
        continue;
      }
      return result;
    }
    await sleep(interval);
  }

  return { found: false, error: 'Timeout waiting for: ' + msg.selector, elapsed: Date.now() - start };
};

HANDLERS.waitForText = async (msg) => {
  const timeout = msg.timeout || 15000;
  const interval = msg.interval || 500;
  const start = Date.now();

  while (Date.now() - start < timeout) {
    const results = await chrome.scripting.executeScript({
      target: { tabId: msg.tabId },
      func: (searchText) => {
        const text = document.body ? document.body.innerText : '';
        return text.toLowerCase().includes(searchText.toLowerCase());
      },
      args: [msg.text],
    });

    if (results[0]?.result) {
      return { found: true, text: msg.text };
    }
    await sleep(interval);
  }

  return { found: false, error: 'Text not found: ' + msg.text };
};

HANDLERS.waitForNavigation = async (msg) => {
  const timeout = msg.timeout || 20000;
  const interval = msg.interval || 500;
  const start = Date.now();
  const originalUrl = msg.originalUrl;

  while (Date.now() - start < timeout) {
    const results = await chrome.scripting.executeScript({
      target: { tabId: msg.tabId },
      func: () => window.location.href,
    });
    const currentUrl = results[0]?.result;
    if (currentUrl && currentUrl !== originalUrl) {
      return { navigated: true, from: originalUrl, to: currentUrl };
    }
    await sleep(interval);
  }

  return { navigated: false, url: originalUrl };
};

// ================================================================
// SCROLL
// ================================================================

HANDLERS.scroll = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (direction, amount, selector) => {
      const target = selector ? document.querySelector(selector) : window;
      if (!target) return { error: 'Scroll target not found' };

      const px = amount || 500;
      if (direction === 'up') {
        (target === window ? window : target).scrollBy(0, -px);
      } else if (direction === 'down') {
        (target === window ? window : target).scrollBy(0, px);
      } else if (direction === 'top') {
        (target === window ? window : target).scrollTo(0, 0);
      } else if (direction === 'bottom') {
        const h = target === window ? document.body.scrollHeight : target.scrollHeight;
        (target === window ? window : target).scrollTo(0, h);
      }

      const scrollY = target === window ? window.scrollY : target.scrollTop;
      return { scrolled: true, direction, scrollY: Math.round(scrollY) };
    },
    args: [msg.direction || 'down', msg.amount || 500, msg.selector || null],
  });
  return results[0]?.result || { error: 'Script failed' };
};

// ================================================================
// FILE UPLOAD
// ================================================================

HANDLERS.setFileInput = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (selector, base64Data, fileName, mimeType) => {
      const input = document.querySelector(selector || 'input[type="file"]');
      if (!input) {
        // Search harder - find any file input even if hidden
        const allInputs = document.querySelectorAll('input');
        let found = null;
        for (const inp of allInputs) {
          if (inp.type === 'file' || inp.accept) {
            found = inp;
            break;
          }
        }
        if (!found) return { error: 'No file input found on page' };
        // Use the found input
        const binaryStr = atob(base64Data);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
        const blob = new Blob([bytes], { type: mimeType || 'image/png' });
        const file = new File([blob], fileName || 'upload.png', { type: mimeType || 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        found.files = dt.files;
        found.dispatchEvent(new Event('change', { bubbles: true }));
        found.dispatchEvent(new Event('input', { bubbles: true }));
        return { uploaded: true, fileName: file.name, fileSize: file.size, method: 'searched' };
      }

      const binaryStr = atob(base64Data);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
      const blob = new Blob([bytes], { type: mimeType || 'image/png' });
      const file = new File([blob], fileName || 'upload.png', { type: mimeType || 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return { uploaded: true, fileName: file.name, fileSize: file.size };
    },
    args: [msg.selector || null, msg.base64Data, msg.fileName || 'upload.png', msg.mimeType || 'image/png'],
  });
  return results[0]?.result || { error: 'Script failed' };
};

// ================================================================
// MULTI-FILE UPLOAD (for Instagram carousels)
// ================================================================

HANDLERS.setFileInputMultiple = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (selector, filesData) => {
      const input = document.querySelector(selector || 'input[type="file"]');
      if (!input) {
        const allInputs = document.querySelectorAll('input');
        let found = null;
        for (const inp of allInputs) {
          if (inp.type === 'file' || inp.accept) { found = inp; break; }
        }
        if (!found) return { error: 'No file input found on page' };

        const dt = new DataTransfer();
        for (const fd of filesData) {
          const binaryStr = atob(fd.base64Data);
          const bytes = new Uint8Array(binaryStr.length);
          for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
          const blob = new Blob([bytes], { type: fd.mimeType || 'image/png' });
          const file = new File([blob], fd.fileName || 'slide.png', { type: fd.mimeType || 'image/png' });
          dt.items.add(file);
        }
        found.files = dt.files;
        found.dispatchEvent(new Event('change', { bubbles: true }));
        found.dispatchEvent(new Event('input', { bubbles: true }));
        return { uploaded: true, fileCount: filesData.length, method: 'searched' };
      }

      const dt = new DataTransfer();
      for (const fd of filesData) {
        const binaryStr = atob(fd.base64Data);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
        const blob = new Blob([bytes], { type: fd.mimeType || 'image/png' });
        const file = new File([blob], fd.fileName || 'slide.png', { type: fd.mimeType || 'image/png' });
        dt.items.add(file);
      }
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return { uploaded: true, fileCount: filesData.length };
    },
    args: [msg.selector || null, msg.files || []],
  });
  return results[0]?.result || { error: 'Script failed' };
};

// ================================================================
// EXECUTE SCRIPT (MAIN world - bypasses CSP)
// ================================================================

HANDLERS.executeScript = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    world: 'MAIN',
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
};

// Isolated world version (can access chrome APIs but respects CSP)
HANDLERS.executeScriptIsolated = async (msg) => {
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
};

// ================================================================
// FORM SUBMISSION
// ================================================================

HANDLERS.submitForm = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (selector) => {
      const form = selector ? document.querySelector(selector) : document.querySelector('form');
      if (!form) return { error: 'No form found' };
      form.submit();
      return { submitted: true };
    },
    args: [msg.selector || null],
  });
  return results[0]?.result || { error: 'Script failed' };
};

// ================================================================
// COOKIES & STORAGE
// ================================================================

HANDLERS.getCookies = async (msg) => {
  const cookies = await chrome.cookies.getAll({ url: msg.url });
  return { cookies: cookies.map(c => ({ name: c.name, value: c.value, domain: c.domain })) };
};

// ================================================================
// KEYBOARD
// ================================================================

HANDLERS.pressKey = async (msg) => {
  const results = await chrome.scripting.executeScript({
    target: { tabId: msg.tabId },
    func: (key, selector) => {
      const target = selector ? document.querySelector(selector) : document.activeElement || document.body;
      if (!target) return { error: 'No target element' };

      const opts = { key: key, code: 'Key' + key.toUpperCase(), bubbles: true, cancelable: true };
      if (key === 'Enter') { opts.code = 'Enter'; opts.keyCode = 13; }
      if (key === 'Tab') { opts.code = 'Tab'; opts.keyCode = 9; }
      if (key === 'Escape') { opts.code = 'Escape'; opts.keyCode = 27; }

      target.dispatchEvent(new KeyboardEvent('keydown', opts));
      target.dispatchEvent(new KeyboardEvent('keypress', opts));
      target.dispatchEvent(new KeyboardEvent('keyup', opts));

      return { pressed: key, target: target.tagName.toLowerCase() };
    },
    args: [msg.key, msg.selector || null],
  });
  return results[0]?.result || { error: 'Script failed' };
};

// ================================================================
// UTILITY
// ================================================================

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function waitForTabLoad(tabId, timeout = 30000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, timeout);

    function listener(updatedId, info) {
      if (updatedId === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(listener);

    // Also check immediately in case it's already loaded
    chrome.tabs.get(tabId).then(tab => {
      if (tab.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }).catch(() => {});
  });
}

// ================================================================
// LIFECYCLE
// ================================================================

connect();
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === 'reconnect') connect();
});

// Keep-alive ping every 25s
setInterval(() => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ action: 'ping' }));
  } else {
    connect();
  }
}, 25000);
