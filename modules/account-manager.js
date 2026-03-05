/**
 * Account Manager
 *
 * Manages Instagram account configurations:
 * - Credentials (encrypted at rest)
 * - Proxy assignment per account
 * - Account metadata (niche, followers, status)
 * - Rate limit settings per account
 */

const path = require('path');
const fs = require('fs/promises');
const crypto = require('crypto');

const ACCOUNTS_DIR = path.join(process.env.HOME, '.capy-bridge', 'accounts');
const ACCOUNTS_FILE = path.join(ACCOUNTS_DIR, 'accounts.json');

// Simple encryption for stored credentials
const CIPHER_ALGO = 'aes-256-gcm';

function getEncryptionKey() {
  // Derive from bridge token
  const token = process.env.CAPY_BRIDGE_TOKEN || 'default-key';
  return crypto.createHash('sha256').update(token).digest();
}

function encrypt(text) {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(CIPHER_ALGO, key, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${tag}:${encrypted}`;
}

function decrypt(encrypted) {
  const key = getEncryptionKey();
  const [ivHex, tagHex, data] = encrypted.split(':');
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const decipher = crypto.createDecipheriv(CIPHER_ALGO, key, iv);
  decipher.setAuthTag(tag);
  let decrypted = decipher.update(data, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

class AccountManager {
  constructor() {
    this.accounts = {};
    this.loaded = false;
  }

  async _ensureDir() {
    await fs.mkdir(ACCOUNTS_DIR, { recursive: true });
  }

  async load() {
    await this._ensureDir();
    try {
      const data = await fs.readFile(ACCOUNTS_FILE, 'utf-8');
      this.accounts = JSON.parse(data);
    } catch {
      this.accounts = {};
    }
    this.loaded = true;
  }

  async save() {
    await this._ensureDir();
    await fs.writeFile(ACCOUNTS_FILE, JSON.stringify(this.accounts, null, 2));
  }

  async _ensureLoaded() {
    if (!this.loaded) await this.load();
  }

  // Add a new Instagram account
  async add(config) {
    await this._ensureLoaded();

    const {
      username,
      password,
      proxy,        // { server, username, password }
      niche,        // e.g., "fitness", "travel", "tech"
      notes,
      rateLimits,   // { likesPerHour, followsPerHour, commentsPerHour, postsPerDay }
    } = config;

    if (!username) throw new Error('username required');

    const id = username.toLowerCase().replace(/[^a-z0-9_]/g, '_');

    this.accounts[id] = {
      id,
      username,
      password: password ? encrypt(password) : null,
      proxy: proxy || null,
      niche: niche || '',
      notes: notes || '',
      status: 'active',         // active, paused, banned, needs_verification
      loggedIn: false,
      rateLimits: {
        likesPerHour: 30,
        followsPerHour: 15,
        commentsPerHour: 10,
        postsPerDay: 5,
        storiesPerDay: 10,
        dmsPerHour: 10,
        ...rateLimits,
      },
      stats: {
        followers: 0,
        following: 0,
        posts: 0,
        lastUpdated: null,
      },
      activity: {
        likesToday: 0,
        followsToday: 0,
        commentsToday: 0,
        postsToday: 0,
        storiesToday: 0,
        dmsToday: 0,
        lastAction: null,
        lastReset: new Date().toISOString().split('T')[0],
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await this.save();
    return this.getPublic(id);
  }

  // Update account config
  async update(id, updates) {
    await this._ensureLoaded();
    if (!this.accounts[id]) throw new Error(`Account not found: ${id}`);

    const account = this.accounts[id];

    if (updates.password) {
      account.password = encrypt(updates.password);
    }
    if (updates.proxy !== undefined) account.proxy = updates.proxy;
    if (updates.niche !== undefined) account.niche = updates.niche;
    if (updates.notes !== undefined) account.notes = updates.notes;
    if (updates.status !== undefined) account.status = updates.status;
    if (updates.loggedIn !== undefined) account.loggedIn = updates.loggedIn;
    if (updates.rateLimits) {
      account.rateLimits = { ...account.rateLimits, ...updates.rateLimits };
    }
    if (updates.stats) {
      account.stats = { ...account.stats, ...updates.stats, lastUpdated: new Date().toISOString() };
    }

    account.updatedAt = new Date().toISOString();
    await this.save();
    return this.getPublic(id);
  }

  // Remove account
  async remove(id) {
    await this._ensureLoaded();
    if (!this.accounts[id]) throw new Error(`Account not found: ${id}`);

    delete this.accounts[id];
    await this.save();

    // Also remove browser profile
    const profileDir = path.join(process.env.HOME, '.capy-bridge', 'profiles', id);
    try {
      await fs.rm(profileDir, { recursive: true });
    } catch {}

    return { removed: id };
  }

  // Get account (with decrypted password)
  async get(id) {
    await this._ensureLoaded();
    const account = this.accounts[id];
    if (!account) return null;

    return {
      ...account,
      password: account.password ? decrypt(account.password) : null,
    };
  }

  // Get account without sensitive data
  getPublic(id) {
    const account = this.accounts[id];
    if (!account) return null;

    return {
      ...account,
      password: account.password ? '***' : null,
      proxy: account.proxy ? {
        server: account.proxy.server,
        username: account.proxy.username ? '***' : null,
        password: '***',
      } : null,
    };
  }

  // List all accounts (public view)
  async list() {
    await this._ensureLoaded();
    return Object.keys(this.accounts).map(id => this.getPublic(id));
  }

  // Get accounts by status
  async getByStatus(status) {
    await this._ensureLoaded();
    return Object.values(this.accounts)
      .filter(a => a.status === status)
      .map(a => this.getPublic(a.id));
  }

  // Track an action (for rate limiting)
  async trackAction(id, actionType) {
    await this._ensureLoaded();
    const account = this.accounts[id];
    if (!account) return;

    // Reset daily counters if new day
    const today = new Date().toISOString().split('T')[0];
    if (account.activity.lastReset !== today) {
      account.activity.likesToday = 0;
      account.activity.followsToday = 0;
      account.activity.commentsToday = 0;
      account.activity.postsToday = 0;
      account.activity.storiesToday = 0;
      account.activity.dmsToday = 0;
      account.activity.lastReset = today;
    }

    const counterMap = {
      like: 'likesToday',
      follow: 'followsToday',
      comment: 'commentsToday',
      post: 'postsToday',
      story: 'storiesToday',
      dm: 'dmsToday',
    };

    const counter = counterMap[actionType];
    if (counter) {
      account.activity[counter]++;
    }
    account.activity.lastAction = new Date().toISOString();

    await this.save();
  }

  // Check if action is within rate limits
  async canPerformAction(id, actionType) {
    await this._ensureLoaded();
    const account = this.accounts[id];
    if (!account) return false;
    if (account.status !== 'active') return false;

    // Reset if new day
    const today = new Date().toISOString().split('T')[0];
    if (account.activity.lastReset !== today) return true;

    const limitMap = {
      like: { counter: 'likesToday', limit: account.rateLimits.likesPerHour * 16 }, // ~16 active hours
      follow: { counter: 'followsToday', limit: account.rateLimits.followsPerHour * 16 },
      comment: { counter: 'commentsToday', limit: account.rateLimits.commentsPerHour * 16 },
      post: { counter: 'postsToday', limit: account.rateLimits.postsPerDay },
      story: { counter: 'storiesToday', limit: account.rateLimits.storiesPerDay },
      dm: { counter: 'dmsToday', limit: account.rateLimits.dmsPerHour * 16 },
    };

    const check = limitMap[actionType];
    if (!check) return true;

    return account.activity[check.counter] < check.limit;
  }
}

// Singleton
const manager = new AccountManager();
module.exports = manager;
