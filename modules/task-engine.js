/**
 * CapyClaw Task Engine
 *
 * Priority-based job queue with rate limiting, scheduling, and
 * human-like execution patterns for Instagram automation.
 *
 * Features:
 * - Priority queue (urgent > high > normal > low)
 * - Per-account rate limiting
 * - Cron-like recurring schedules
 * - Human-like random delays
 * - Task history and analytics
 * - Pause/resume per account
 */

const { v4: uuid } = require('uuid');
const fs = require('fs');
const path = require('path');

// --- Rate Limits (per account per day) ---
const RATE_LIMITS = {
  like: { daily: 400, hourly: 60, minDelay: 2000, maxDelay: 8000 },
  follow: { daily: 150, hourly: 20, minDelay: 15000, maxDelay: 45000 },
  unfollow: { daily: 150, hourly: 20, minDelay: 15000, maxDelay: 45000 },
  comment: { daily: 50, hourly: 10, minDelay: 30000, maxDelay: 90000 },
  dm: { daily: 50, hourly: 10, minDelay: 30000, maxDelay: 90000 },
  post: { daily: 5, hourly: 2, minDelay: 60000, maxDelay: 120000 },
  story_view: { daily: 500, hourly: 100, minDelay: 1000, maxDelay: 3000 },
  reels_view: { daily: 200, hourly: 50, minDelay: 3000, maxDelay: 10000 },
};

// --- Task priorities ---
const PRIORITY = { urgent: 0, high: 1, normal: 2, low: 3 };

// --- Schedule presets (hours in 24h format) ---
const SCHEDULE_PRESETS = {
  morning_engagement: { startHour: 6, endHour: 9, actions: ['like', 'follow', 'story_view'] },
  midday_posting: { startHour: 11, endHour: 14, actions: ['post'] },
  evening_engagement: { startHour: 17, endHour: 21, actions: ['like', 'comment', 'dm'] },
  night_analytics: { startHour: 22, endHour: 23, actions: ['analytics'] },
};

class TaskEngine {
  constructor(dataDir) {
    this.dataDir = dataDir || path.join(process.env.HOME || '/tmp', '.capy-bridge', 'data');
    this.queue = []; // pending tasks
    this.running = new Map(); // taskId -> task
    this.history = []; // completed tasks (last 1000)
    this.rateCounts = new Map(); // accountId -> { actionType -> { daily, hourly, lastReset } }
    this.schedules = []; // recurring schedules
    this.paused = new Set(); // paused account IDs
    this.isProcessing = false;
    this.maxConcurrent = 1; // start conservative
    this.executors = new Map(); // actionType -> executor function

    // Ensure data dir exists
    try { fs.mkdirSync(this.dataDir, { recursive: true }); } catch (e) {}

    // Load persisted state
    this._loadState();

    // Start the scheduler loop
    this._schedulerInterval = setInterval(() => this._runScheduler(), 60000);

    // Reset rate limits at midnight
    this._resetInterval = setInterval(() => this._resetDailyLimits(), 60000);
  }

  // --- Register executor functions ---
  registerExecutor(actionType, fn) {
    this.executors.set(actionType, fn);
  }

  // --- Create a task ---
  createTask(opts) {
    const task = {
      id: uuid(),
      accountId: opts.accountId,
      action: opts.action, // like, follow, post, comment, etc.
      priority: PRIORITY[opts.priority] ?? PRIORITY.normal,
      params: opts.params || {},
      status: 'pending',
      createdAt: new Date().toISOString(),
      scheduledFor: opts.scheduledFor || null,
      retries: 0,
      maxRetries: opts.maxRetries || 2,
      result: null,
      error: null,
    };

    this.queue.push(task);
    this._sortQueue();
    this._saveState();

    // Try to process immediately
    this._processNext();

    return task;
  }

  // --- Schedule recurring task ---
  createSchedule(opts) {
    const schedule = {
      id: uuid(),
      accountId: opts.accountId,
      action: opts.action,
      params: opts.params || {},
      cron: opts.cron || null, // simple cron: { hours: [8,12,18], days: [1,2,3,4,5] }
      preset: opts.preset || null, // 'morning_engagement', etc.
      priority: opts.priority || 'normal',
      enabled: true,
      lastRun: null,
      nextRun: null,
      createdAt: new Date().toISOString(),
    };

    schedule.nextRun = this._calculateNextRun(schedule);
    this.schedules.push(schedule);
    this._saveState();

    return schedule;
  }

  // --- Get task status ---
  getTask(taskId) {
    let task = this.queue.find(t => t.id === taskId);
    if (task) return task;
    task = this.running.get(taskId);
    if (task) return task;
    task = this.history.find(t => t.id === taskId);
    return task || null;
  }

  // --- List tasks ---
  listTasks(filter = {}) {
    let tasks = [];

    if (!filter.status || filter.status === 'pending') {
      tasks = tasks.concat(this.queue.map(t => ({ ...t })));
    }
    if (!filter.status || filter.status === 'running') {
      tasks = tasks.concat([...this.running.values()]);
    }
    if (!filter.status || filter.status === 'completed' || filter.status === 'failed') {
      tasks = tasks.concat(this.history.filter(t =>
        !filter.status || t.status === filter.status
      ));
    }

    if (filter.accountId) {
      tasks = tasks.filter(t => t.accountId === filter.accountId);
    }
    if (filter.action) {
      tasks = tasks.filter(t => t.action === filter.action);
    }

    return tasks.slice(0, filter.limit || 100);
  }

  // --- Cancel task ---
  cancelTask(taskId) {
    const idx = this.queue.findIndex(t => t.id === taskId);
    if (idx >= 0) {
      const task = this.queue.splice(idx, 1)[0];
      task.status = 'cancelled';
      this.history.unshift(task);
      this._trimHistory();
      this._saveState();
      return { cancelled: true };
    }
    return { cancelled: false, error: 'Task not found in queue' };
  }

  // --- Pause/resume account ---
  pauseAccount(accountId) {
    this.paused.add(accountId);
    this._saveState();
    return { paused: true, accountId };
  }

  resumeAccount(accountId) {
    this.paused.delete(accountId);
    this._saveState();
    this._processNext();
    return { resumed: true, accountId };
  }

  // --- Rate limit check ---
  canExecute(accountId, action) {
    const limits = RATE_LIMITS[action];
    if (!limits) return { allowed: true };

    const key = `${accountId}:${action}`;
    let counts = this.rateCounts.get(key);
    if (!counts) {
      counts = { daily: 0, hourly: 0, dailyReset: Date.now(), hourlyReset: Date.now() };
      this.rateCounts.set(key, counts);
    }

    // Reset counters if expired
    const now = Date.now();
    if (now - counts.hourlyReset > 3600000) {
      counts.hourly = 0;
      counts.hourlyReset = now;
    }
    if (now - counts.dailyReset > 86400000) {
      counts.daily = 0;
      counts.dailyReset = now;
    }

    if (counts.daily >= limits.daily) {
      return { allowed: false, reason: `Daily limit reached (${limits.daily})`, retryAfter: counts.dailyReset + 86400000 - now };
    }
    if (counts.hourly >= limits.hourly) {
      return { allowed: false, reason: `Hourly limit reached (${limits.hourly})`, retryAfter: counts.hourlyReset + 3600000 - now };
    }

    return { allowed: true, remaining: { daily: limits.daily - counts.daily, hourly: limits.hourly - counts.hourly } };
  }

  // --- Get rate limit stats ---
  getRateLimits(accountId) {
    const stats = {};
    for (const action of Object.keys(RATE_LIMITS)) {
      stats[action] = this.canExecute(accountId, action);
    }
    return stats;
  }

  // --- Get schedules ---
  listSchedules(accountId) {
    if (accountId) return this.schedules.filter(s => s.accountId === accountId);
    return this.schedules;
  }

  // --- Delete schedule ---
  deleteSchedule(scheduleId) {
    const idx = this.schedules.findIndex(s => s.id === scheduleId);
    if (idx >= 0) {
      this.schedules.splice(idx, 1);
      this._saveState();
      return { deleted: true };
    }
    return { deleted: false };
  }

  // --- Toggle schedule ---
  toggleSchedule(scheduleId, enabled) {
    const schedule = this.schedules.find(s => s.id === scheduleId);
    if (schedule) {
      schedule.enabled = enabled;
      this._saveState();
      return { toggled: true, enabled };
    }
    return { toggled: false };
  }

  // --- Engine stats ---
  getStats() {
    return {
      queue: this.queue.length,
      running: this.running.size,
      completed: this.history.filter(t => t.status === 'completed').length,
      failed: this.history.filter(t => t.status === 'failed').length,
      schedules: this.schedules.length,
      pausedAccounts: [...this.paused],
      maxConcurrent: this.maxConcurrent,
      isProcessing: this.isProcessing,
    };
  }

  // --- Internal: Process next task ---
  async _processNext() {
    if (this.running.size >= this.maxConcurrent) return;
    if (this.queue.length === 0) return;

    // Find next eligible task
    const now = new Date();
    const taskIdx = this.queue.findIndex(t => {
      // Skip paused accounts
      if (this.paused.has(t.accountId)) return false;
      // Skip scheduled future tasks
      if (t.scheduledFor && new Date(t.scheduledFor) > now) return false;
      // Check rate limits
      const check = this.canExecute(t.accountId, t.action);
      return check.allowed;
    });

    if (taskIdx < 0) return;

    const task = this.queue.splice(taskIdx, 1)[0];
    task.status = 'running';
    task.startedAt = now.toISOString();
    this.running.set(task.id, task);

    // Execute with human-like delay
    try {
      const limits = RATE_LIMITS[task.action];
      if (limits) {
        const delay = this._humanDelay(limits.minDelay, limits.maxDelay);
        await this._sleep(delay);
      }

      const executor = this.executors.get(task.action);
      if (!executor) throw new Error(`No executor registered for action: ${task.action}`);

      task.result = await executor(task);
      task.status = 'completed';
      task.completedAt = new Date().toISOString();

      // Increment rate counters
      this._incrementRate(task.accountId, task.action);
    } catch (err) {
      task.error = err.message;
      if (task.retries < task.maxRetries) {
        task.retries++;
        task.status = 'pending';
        this.queue.push(task);
        this._sortQueue();
      } else {
        task.status = 'failed';
        task.completedAt = new Date().toISOString();
      }
    }

    this.running.delete(task.id);
    if (task.status === 'completed' || task.status === 'failed') {
      this.history.unshift(task);
      this._trimHistory();
    }

    this._saveState();

    // Continue processing
    setImmediate(() => this._processNext());
  }

  // --- Internal: Scheduler loop ---
  _runScheduler() {
    const now = new Date();

    for (const schedule of this.schedules) {
      if (!schedule.enabled) continue;
      if (!schedule.nextRun) continue;
      if (new Date(schedule.nextRun) > now) continue;

      // Time to create a task from this schedule
      this.createTask({
        accountId: schedule.accountId,
        action: schedule.action,
        params: schedule.params,
        priority: schedule.priority,
      });

      schedule.lastRun = now.toISOString();
      schedule.nextRun = this._calculateNextRun(schedule);
    }

    this._saveState();
  }

  // --- Internal: Calculate next run time ---
  _calculateNextRun(schedule) {
    const now = new Date();

    if (schedule.cron) {
      const { hours, days } = schedule.cron;
      // Find next matching hour today or tomorrow
      for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
        const candidate = new Date(now);
        candidate.setDate(candidate.getDate() + dayOffset);

        if (days && !days.includes(candidate.getDay())) continue;

        for (const hour of (hours || []).sort((a, b) => a - b)) {
          candidate.setHours(hour, Math.floor(Math.random() * 30), 0, 0);
          if (candidate > now) return candidate.toISOString();
        }
      }
    }

    if (schedule.preset) {
      const preset = SCHEDULE_PRESETS[schedule.preset];
      if (preset) {
        const candidate = new Date(now);
        const randHour = preset.startHour + Math.random() * (preset.endHour - preset.startHour);
        candidate.setHours(Math.floor(randHour), Math.floor(Math.random() * 60), 0, 0);
        if (candidate <= now) candidate.setDate(candidate.getDate() + 1);
        return candidate.toISOString();
      }
    }

    // Default: next hour with random offset
    const next = new Date(now.getTime() + 3600000 + Math.random() * 1800000);
    return next.toISOString();
  }

  // --- Internal: Human-like delay ---
  _humanDelay(min, max) {
    // Gaussian-ish distribution centered between min and max
    const u1 = Math.random();
    const u2 = Math.random();
    const normal = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const mean = (min + max) / 2;
    const std = (max - min) / 4;
    return Math.max(min, Math.min(max, Math.round(mean + normal * std)));
  }

  _sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // --- Internal: Rate counter management ---
  _incrementRate(accountId, action) {
    const key = `${accountId}:${action}`;
    let counts = this.rateCounts.get(key);
    if (!counts) {
      counts = { daily: 0, hourly: 0, dailyReset: Date.now(), hourlyReset: Date.now() };
      this.rateCounts.set(key, counts);
    }
    counts.daily++;
    counts.hourly++;
  }

  _resetDailyLimits() {
    const now = Date.now();
    for (const [key, counts] of this.rateCounts) {
      if (now - counts.dailyReset > 86400000) {
        counts.daily = 0;
        counts.dailyReset = now;
      }
      if (now - counts.hourlyReset > 3600000) {
        counts.hourly = 0;
        counts.hourlyReset = now;
      }
    }
  }

  // --- Internal: Queue sorting ---
  _sortQueue() {
    this.queue.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.scheduledFor && b.scheduledFor) return new Date(a.scheduledFor) - new Date(b.scheduledFor);
      return new Date(a.createdAt) - new Date(b.createdAt);
    });
  }

  _trimHistory() {
    if (this.history.length > 1000) {
      this.history = this.history.slice(0, 1000);
    }
  }

  // --- Persistence ---
  _saveState() {
    try {
      const state = {
        queue: this.queue,
        history: this.history.slice(0, 200),
        schedules: this.schedules,
        paused: [...this.paused],
        rateCounts: Object.fromEntries(this.rateCounts),
      };
      fs.writeFileSync(
        path.join(this.dataDir, 'task-engine-state.json'),
        JSON.stringify(state, null, 2)
      );
    } catch (e) {
      console.error('[TaskEngine] Failed to save state:', e.message);
    }
  }

  _loadState() {
    try {
      const filepath = path.join(this.dataDir, 'task-engine-state.json');
      if (!fs.existsSync(filepath)) return;

      const state = JSON.parse(fs.readFileSync(filepath, 'utf8'));
      this.queue = state.queue || [];
      this.history = state.history || [];
      this.schedules = state.schedules || [];
      this.paused = new Set(state.paused || []);
      this.rateCounts = new Map(Object.entries(state.rateCounts || {}));

      console.log(`[TaskEngine] Loaded state: ${this.queue.length} queued, ${this.schedules.length} schedules`);
    } catch (e) {
      console.error('[TaskEngine] Failed to load state:', e.message);
    }
  }

  // --- Cleanup ---
  destroy() {
    clearInterval(this._schedulerInterval);
    clearInterval(this._resetInterval);
    this._saveState();
  }
}

module.exports = { TaskEngine, RATE_LIMITS, PRIORITY, SCHEDULE_PRESETS };