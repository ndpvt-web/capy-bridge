/**
 * Browser Pool Manager
 *
 * Manages a pool of isolated Playwright browser contexts.
 * Each context has its own cookies, localStorage, and session state.
 * State is persisted to disk so accounts survive restarts.
 *
 * Designed for M1 Mac 8GB RAM:
 * - Max 8 concurrent contexts (configurable)
 * - Inactive contexts are saved to disk and evicted
 * - LRU eviction when pool is full
 */

const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs/promises');
const proxyManager = require('./proxy-manager');

const PROFILES_DIR = path.join(process.env.HOME, '.capy-bridge', 'profiles');
const MAX_CONCURRENT = parseInt(process.env.POOL_MAX_CONCURRENT) || 6;
const IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 min idle before eviction

class BrowserPool {
  constructor() {
    this.browser = null;
    this.contexts = new Map();  // accountId -> { context, page, lastUsed, proxy }
    this.idleTimers = new Map();
    this.launching = false;
  }

  async ensureBrowser() {
    if (this.browser && this.browser.isConnected()) return;

    if (this.launching) {
      // Wait for existing launch
      while (this.launching) {
        await new Promise(r => setTimeout(r, 100));
      }
      return;
    }

    this.launching = true;
    try {
      this.browser = await chromium.launch({
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--disable-extensions',
          '--disable-background-timer-throttling',
        ],
      });
      console.log('[BrowserPool] Browser launched');
    } finally {
      this.launching = false;
    }
  }

  // Get or create an isolated context for an account
  async acquire(accountId, options = {}) {
    await this.ensureBrowser();

    // Already active? Refresh idle timer and return
    if (this.contexts.has(accountId)) {
      const entry = this.contexts.get(accountId);
      entry.lastUsed = Date.now();
      this._resetIdleTimer(accountId);
      return entry;
    }

    // Pool full? Evict least recently used
    if (this.contexts.size >= MAX_CONCURRENT) {
      await this._evictLRU();
    }

    // Load saved state if exists
    const statePath = path.join(PROFILES_DIR, accountId, 'state.json');
    let storageState = undefined;
    try {
      const data = await fs.readFile(statePath, 'utf-8');
      storageState = JSON.parse(data);
    } catch {
      // No saved state, fresh context
    }

    // Context options
    const contextOptions = {
      viewport: { width: 430, height: 932 }, // iPhone 14 Pro Max
      userAgent: options.userAgent || this._randomMobileUA(),
      locale: options.locale || 'en-US',
      timezoneId: options.timezone || 'America/New_York',
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    };

    // Proxy support (critical for multi-account)
    // Auto-fetch from proxy manager if not explicitly provided
    let proxyConfig = options.proxy;
    if (!proxyConfig) {
      try {
        proxyConfig = await proxyManager.getProxyForAccount(accountId);
      } catch {}
    }

    if (proxyConfig) {
      contextOptions.proxy = {
        server: proxyConfig.server,
        username: proxyConfig.username,
        password: proxyConfig.password,
      };
    }

    // Apply saved state
    if (storageState) {
      contextOptions.storageState = storageState;
    }

    const context = await this.browser.newContext(contextOptions);
    const page = await context.newPage();

    // Block heavy resources to save RAM
    await page.route('**/*.{mp4,webm,avi}', route => route.abort());
    await page.route('**/analytics**', route => route.abort());
    await page.route('**/tracking**', route => route.abort());

    const entry = {
      context,
      page,
      accountId,
      lastUsed: Date.now(),
      proxy: options.proxy || null,
    };

    this.contexts.set(accountId, entry);
    this._resetIdleTimer(accountId);

    console.log(`[BrowserPool] Context acquired: ${accountId} (${this.contexts.size}/${MAX_CONCURRENT} active)`);
    return entry;
  }

  // Save state and release context back to pool
  async release(accountId) {
    const entry = this.contexts.get(accountId);
    if (!entry) return;

    await this._saveState(accountId, entry);
    this._resetIdleTimer(accountId);
  }

  // Force-close a context (evict from pool)
  async evict(accountId) {
    const entry = this.contexts.get(accountId);
    if (!entry) return;

    // Save state before closing
    await this._saveState(accountId, entry);

    // Close context
    try {
      await entry.context.close();
    } catch {}

    this.contexts.delete(accountId);
    this._clearIdleTimer(accountId);

    console.log(`[BrowserPool] Context evicted: ${accountId} (${this.contexts.size}/${MAX_CONCURRENT} active)`);
  }

  // Save browser state (cookies, localStorage) to disk
  async _saveState(accountId, entry) {
    try {
      const profileDir = path.join(PROFILES_DIR, accountId);
      await fs.mkdir(profileDir, { recursive: true });

      const state = await entry.context.storageState();
      await fs.writeFile(
        path.join(profileDir, 'state.json'),
        JSON.stringify(state, null, 2)
      );
    } catch (err) {
      console.error(`[BrowserPool] Failed to save state for ${accountId}:`, err.message);
    }
  }

  // Evict the least recently used context
  async _evictLRU() {
    let oldest = null;
    let oldestTime = Infinity;

    for (const [id, entry] of this.contexts) {
      if (entry.lastUsed < oldestTime) {
        oldestTime = entry.lastUsed;
        oldest = id;
      }
    }

    if (oldest) {
      console.log(`[BrowserPool] Evicting LRU context: ${oldest}`);
      await this.evict(oldest);
    }
  }

  _resetIdleTimer(accountId) {
    this._clearIdleTimer(accountId);
    const timer = setTimeout(() => {
      console.log(`[BrowserPool] Idle timeout: ${accountId}`);
      this.evict(accountId);
    }, IDLE_TIMEOUT_MS);
    this.idleTimers.set(accountId, timer);
  }

  _clearIdleTimer(accountId) {
    const timer = this.idleTimers.get(accountId);
    if (timer) {
      clearTimeout(timer);
      this.idleTimers.delete(accountId);
    }
  }

  _randomMobileUA() {
    const agents = [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.43 Mobile Safari/537.36',
      'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.43 Mobile Safari/537.36',
    ];
    return agents[Math.floor(Math.random() * agents.length)];
  }

  // Get pool status
  status() {
    const active = [];
    for (const [id, entry] of this.contexts) {
      active.push({
        accountId: id,
        lastUsed: new Date(entry.lastUsed).toISOString(),
        idleMs: Date.now() - entry.lastUsed,
        hasProxy: !!entry.proxy,
      });
    }
    return {
      browserConnected: this.browser?.isConnected() || false,
      activeContexts: this.contexts.size,
      maxConcurrent: MAX_CONCURRENT,
      contexts: active,
    };
  }

  // Shutdown everything
  async shutdown() {
    // Save all states
    for (const [id, entry] of this.contexts) {
      await this._saveState(id, entry);
    }

    // Close all contexts
    for (const [id] of this.contexts) {
      await this.evict(id);
    }

    // Close browser
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }

    console.log('[BrowserPool] Shutdown complete');
  }
}

// Singleton
const pool = new BrowserPool();
module.exports = pool;
