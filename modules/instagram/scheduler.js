/**
 * Instagram Scheduler
 *
 * Cron-like scheduler for automated Instagram actions.
 * Supports:
 * - Recurring tasks (like feed every 2 hours)
 * - Scheduled posts at specific times
 * - Warm-up patterns for new accounts
 * - Random jitter to avoid detection
 */

const EventEmitter = require('events');
const accountManager = require('../account-manager');
const actionQueue = require('../action-queue');

class Scheduler extends EventEmitter {
  constructor() {
    super();
    this.schedules = new Map(); // id -> schedule config
    this.timers = new Map();    // id -> timer reference
    this.running = false;
  }

  // Add a scheduled task
  add(config) {
    const {
      id,
      accountId,        // which account
      action,           // action type
      params,           // action params
      interval,         // milliseconds between runs (for recurring)
      cronTime,         // specific time "HH:MM" (daily)
      jitterMs,         // random delay +/- this value (default: 10min)
      enabled,          // start enabled?
      description,
    } = config;

    const scheduleId = id || `${accountId}_${action}_${Date.now()}`;
    const jitter = jitterMs || 10 * 60 * 1000; // 10 min default

    const schedule = {
      id: scheduleId,
      accountId,
      action,
      params: params || {},
      interval,
      cronTime,
      jitterMs: jitter,
      enabled: enabled !== false,
      description: description || `${action} for ${accountId}`,
      lastRun: null,
      nextRun: null,
      runCount: 0,
      createdAt: new Date().toISOString(),
    };

    this.schedules.set(scheduleId, schedule);

    if (schedule.enabled && this.running) {
      this._startSchedule(scheduleId);
    }

    return schedule;
  }

  // Remove a scheduled task
  remove(scheduleId) {
    this._stopSchedule(scheduleId);
    this.schedules.delete(scheduleId);
  }

  // Enable/disable a schedule
  toggle(scheduleId, enabled) {
    const schedule = this.schedules.get(scheduleId);
    if (!schedule) return null;

    schedule.enabled = enabled;
    if (enabled && this.running) {
      this._startSchedule(scheduleId);
    } else {
      this._stopSchedule(scheduleId);
    }
    return schedule;
  }

  // Start all enabled schedules
  start() {
    this.running = true;
    for (const [id, schedule] of this.schedules) {
      if (schedule.enabled) {
        this._startSchedule(id);
      }
    }
    console.log(`[Scheduler] Started with ${this.schedules.size} schedules`);
  }

  // Stop all schedules
  stop() {
    this.running = false;
    for (const id of this.timers.keys()) {
      this._stopSchedule(id);
    }
    console.log('[Scheduler] Stopped');
  }

  _startSchedule(scheduleId) {
    const schedule = this.schedules.get(scheduleId);
    if (!schedule) return;

    this._stopSchedule(scheduleId); // Clear existing timer

    if (schedule.interval) {
      // Recurring interval with jitter
      const runWithJitter = () => {
        const jitter = (Math.random() - 0.5) * 2 * schedule.jitterMs;
        const actualInterval = Math.max(schedule.interval + jitter, 30000); // Min 30s

        const timer = setTimeout(async () => {
          await this._execute(scheduleId);
          if (schedule.enabled && this.running) {
            runWithJitter();
          }
        }, actualInterval);

        this.timers.set(scheduleId, timer);
        schedule.nextRun = new Date(Date.now() + actualInterval).toISOString();
      };

      runWithJitter();

    } else if (schedule.cronTime) {
      // Daily at specific time
      this._scheduleDailyCron(scheduleId);
    }
  }

  _scheduleDailyCron(scheduleId) {
    const schedule = this.schedules.get(scheduleId);
    if (!schedule) return;

    const [hours, minutes] = schedule.cronTime.split(':').map(Number);
    const now = new Date();
    let next = new Date();
    next.setHours(hours, minutes, 0, 0);

    // If time has passed today, schedule for tomorrow
    if (next <= now) {
      next.setDate(next.getDate() + 1);
    }

    // Add jitter
    const jitter = (Math.random() - 0.5) * 2 * schedule.jitterMs;
    const delay = (next.getTime() - now.getTime()) + jitter;

    schedule.nextRun = new Date(now.getTime() + delay).toISOString();

    const timer = setTimeout(async () => {
      await this._execute(scheduleId);
      // Reschedule for tomorrow
      if (schedule.enabled && this.running) {
        this._scheduleDailyCron(scheduleId);
      }
    }, Math.max(delay, 1000));

    this.timers.set(scheduleId, timer);
  }

  _stopSchedule(scheduleId) {
    const timer = this.timers.get(scheduleId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(scheduleId);
    }
  }

  async _execute(scheduleId) {
    const schedule = this.schedules.get(scheduleId);
    if (!schedule) return;

    // Check if account is still active
    const canDo = await accountManager.canPerformAction(schedule.accountId, schedule.action);
    if (!canDo) {
      console.log(`[Scheduler] Rate limit hit for ${schedule.accountId}, skipping ${schedule.action}`);
      return;
    }

    // Enqueue the action
    actionQueue.enqueue(schedule.accountId, {
      type: schedule.action,
      params: schedule.params,
      priority: 5,
    });

    schedule.lastRun = new Date().toISOString();
    schedule.runCount++;
    this.emit('executed', schedule);
  }

  // Pre-built schedule templates
  static templates = {
    // Warm-up pattern for new accounts (gentle, slow)
    warmup: (accountId) => ([
      {
        accountId,
        action: 'browseFeed',
        params: { maxLikes: 3 },
        interval: 4 * 60 * 60 * 1000,  // every 4 hours
        jitterMs: 30 * 60 * 1000,       // +/- 30 min
        description: 'Warm-up: browse feed',
      },
      {
        accountId,
        action: 'exploreHashtag',
        params: { hashtag: 'photography', maxLikes: 2 },
        interval: 6 * 60 * 60 * 1000,
        jitterMs: 60 * 60 * 1000,
        description: 'Warm-up: explore hashtag',
      },
    ]),

    // Active engagement (moderate)
    activeEngagement: (accountId, hashtags = ['instagood']) => {
      const schedules = [
        {
          accountId,
          action: 'browseFeed',
          params: { maxLikes: 8 },
          interval: 2 * 60 * 60 * 1000,  // every 2 hours
          jitterMs: 20 * 60 * 1000,
          description: 'Active: browse & like feed',
        },
      ];

      // Rotate through hashtags
      hashtags.forEach((tag, i) => {
        schedules.push({
          accountId,
          action: 'exploreHashtag',
          params: { hashtag: tag, maxLikes: 5 },
          interval: 3 * 60 * 60 * 1000,
          jitterMs: 30 * 60 * 1000,
          description: `Active: explore #${tag}`,
        });
      });

      return schedules;
    },

    // Stats check (daily)
    dailyStats: (accountId) => ([
      {
        accountId,
        action: 'getProfileStats',
        params: {},
        cronTime: '09:00',
        jitterMs: 30 * 60 * 1000,
        description: 'Daily stats check',
      },
    ]),
  };

  // Apply a template
  applyTemplate(templateName, accountId, ...args) {
    const template = Scheduler.templates[templateName];
    if (!template) throw new Error(`Unknown template: ${templateName}`);

    const configs = template(accountId, ...args);
    return configs.map(config => this.add(config));
  }

  // Get all schedules
  list() {
    return [...this.schedules.values()];
  }

  // Get schedules for a specific account
  listForAccount(accountId) {
    return [...this.schedules.values()].filter(s => s.accountId === accountId);
  }
}

// Singleton
const scheduler = new Scheduler();
module.exports = scheduler;
