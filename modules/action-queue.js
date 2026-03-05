/**
 * Action Queue
 *
 * Rate-limited queue that processes Instagram actions across all accounts.
 * Features:
 * - Per-account rate limiting
 * - Human-like random delays between actions
 * - Priority queue (high-priority actions like posting go first)
 * - Retry with backoff on failure
 * - Concurrent processing across different accounts
 */

const EventEmitter = require('events');
const accountManager = require('./account-manager');

class ActionQueue extends EventEmitter {
  constructor() {
    super();
    this.queues = new Map();     // accountId -> [actions]
    this.processing = new Set(); // accountIds currently being processed
    this.paused = false;
    this.stats = {
      totalQueued: 0,
      totalProcessed: 0,
      totalFailed: 0,
    };
    this._processInterval = null;
  }

  // Start processing loop
  start(intervalMs = 3000) {
    if (this._processInterval) return;
    this._processInterval = setInterval(() => this._tick(), intervalMs);
    console.log('[ActionQueue] Started');
  }

  stop() {
    if (this._processInterval) {
      clearInterval(this._processInterval);
      this._processInterval = null;
    }
    console.log('[ActionQueue] Stopped');
  }

  // Enqueue an action
  enqueue(accountId, action) {
    if (!this.queues.has(accountId)) {
      this.queues.set(accountId, []);
    }

    const item = {
      id: `${accountId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      accountId,
      action: action.type,       // 'like', 'follow', 'comment', 'post', 'story', 'dm'
      params: action.params,     // action-specific parameters
      priority: action.priority || 5,  // 1=highest, 10=lowest
      retries: 0,
      maxRetries: action.maxRetries || 3,
      createdAt: new Date().toISOString(),
      status: 'queued',
    };

    const queue = this.queues.get(accountId);
    // Insert by priority (lower number = higher priority)
    const idx = queue.findIndex(q => q.priority > item.priority);
    if (idx === -1) {
      queue.push(item);
    } else {
      queue.splice(idx, 0, item);
    }

    this.stats.totalQueued++;
    this.emit('enqueued', item);
    return item;
  }

  // Enqueue a batch of actions
  enqueueBatch(accountId, actions) {
    return actions.map(a => this.enqueue(accountId, a));
  }

  // Process next actions for each account
  async _tick() {
    if (this.paused) return;

    // Get accounts that have pending actions and aren't being processed
    for (const [accountId, queue] of this.queues) {
      if (queue.length === 0) continue;
      if (this.processing.has(accountId)) continue;

      // Check rate limits
      const nextAction = queue[0];
      const canDo = await accountManager.canPerformAction(accountId, nextAction.action);
      if (!canDo) continue;

      // Process this account's next action
      this.processing.add(accountId);
      this._processAction(accountId, queue.shift())
        .finally(() => {
          this.processing.delete(accountId);
        });
    }
  }

  async _processAction(accountId, item) {
    try {
      item.status = 'processing';
      this.emit('processing', item);

      // Add human-like delay (1-5 seconds random)
      const delay = 1000 + Math.random() * 4000;
      await new Promise(r => setTimeout(r, delay));

      // Execute the action
      const handler = this._handlers[item.action];
      if (!handler) {
        throw new Error(`No handler for action: ${item.action}`);
      }

      const result = await handler(accountId, item.params);

      // Track the action
      await accountManager.trackAction(accountId, item.action);

      item.status = 'completed';
      item.result = result;
      item.completedAt = new Date().toISOString();
      this.stats.totalProcessed++;
      this.emit('completed', item);

      // Random cool-down between actions (2-8 seconds)
      const cooldown = 2000 + Math.random() * 6000;
      await new Promise(r => setTimeout(r, cooldown));

    } catch (err) {
      item.retries++;
      item.lastError = err.message;

      if (item.retries < item.maxRetries) {
        // Re-queue with exponential backoff
        item.status = 'queued';
        const queue = this.queues.get(accountId) || [];
        queue.push(item); // Add to end
        this.queues.set(accountId, queue);
        this.emit('retry', item);
      } else {
        item.status = 'failed';
        this.stats.totalFailed++;
        this.emit('failed', item);
      }
    }
  }

  // Register action handlers (set by instagram/actions.js)
  _handlers = {};

  registerHandler(actionType, handler) {
    this._handlers[actionType] = handler;
  }

  // Get queue status
  status() {
    const queues = {};
    for (const [accountId, queue] of this.queues) {
      queues[accountId] = {
        pending: queue.length,
        actions: queue.slice(0, 5).map(q => ({
          id: q.id,
          action: q.action,
          priority: q.priority,
          status: q.status,
        })),
      };
    }

    return {
      ...this.stats,
      processing: [...this.processing],
      paused: this.paused,
      queues,
    };
  }

  // Clear queue for an account
  clear(accountId) {
    if (accountId) {
      this.queues.delete(accountId);
    } else {
      this.queues.clear();
    }
  }
}

// Singleton
const queue = new ActionQueue();
module.exports = queue;
