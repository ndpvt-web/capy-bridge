/**
 * CapyClaw - 24/7 Instagram Manager
 *
 * Orchestration layer that connects:
 * - Task Engine (job queue, rate limiting, scheduling)
 * - Account Manager (multi-account, sessions)
 * - Chrome Bridge (browser automation via extension)
 * - Instagram actions (posting, engagement, analytics)
 *
 * This module provides:
 * 1. Instagram action executors (post, like, follow, comment, etc.)
 * 2. API route mounting for the CapyClaw endpoints
 * 3. The CapyClaw daemon (scheduler + processor)
 */

const { TaskEngine, RATE_LIMITS, SCHEDULE_PRESETS } = require('./task-engine');
const accountManager = require('./account-manager');
const chromeBridge = require('./chrome-bridge');
const path = require('path');
const fs = require('fs');

// --- CapyClaw Instance ---
let taskEngine = null;
let isInitialized = false;

function init() {
  if (isInitialized) return;

  const dataDir = path.join(process.env.HOME || '/tmp', '.capy-bridge', 'data');
  taskEngine = new TaskEngine(dataDir);

  // Register all Instagram action executors
  taskEngine.registerExecutor('post', executePost);
  taskEngine.registerExecutor('like', executeLike);
  taskEngine.registerExecutor('follow', executeFollow);
  taskEngine.registerExecutor('unfollow', executeUnfollow);
  taskEngine.registerExecutor('comment', executeComment);
  taskEngine.registerExecutor('story_view', executeStoryView);
  taskEngine.registerExecutor('dm', executeDM);
  taskEngine.registerExecutor('browse_feed', executeBrowseFeed);
  taskEngine.registerExecutor('analytics', executeAnalytics);

  isInitialized = true;
  console.log('[CapyClaw] Initialized - Task engine running');
}

// ==========================================
// Instagram Action Executors
// ==========================================

/**
 * Post content to Instagram
 * params: { imageBase64, caption, hashtags, tabId }
 */
async function executePost(task) {
  const { accountId, params } = task;
  const tabId = params.tabId || await _getInstagramTabId();
  if (!tabId) throw new Error('No Instagram tab found');

  // Navigate to Instagram
  await chromeBridge.navigateTab(tabId, 'https://www.instagram.com/');
  await _sleep(2000);

  // Click "New post" (create button)
  const createResult = await chromeBridge.sendToChrome('findElements', {
    tabId,
    selector: 'a[href="/create/"]',
    limit: 1,
  });

  if (!createResult || createResult.length === 0) {
    // Try clicking by aria-label
    await chromeBridge.sendToChrome('clickByText', { tabId, text: 'New post', tagFilter: null });
  } else {
    await chromeBridge.sendToChrome('click', { tabId, selector: 'a[href="/create/"]', index: 0 });
  }
  await _sleep(2000);

  // Upload image
  if (params.imageBase64) {
    await chromeBridge.setFileInput(
      tabId,
      params.imageBase64,
      params.fileName || 'post.png',
      params.mimeType || 'image/png',
      null
    );
    await _sleep(3000);
  }

  // Click through crop/filter steps
  await chromeBridge.sendToChrome('clickByText', { tabId, text: 'Next', tagFilter: "div[role='button']" });
  await _sleep(2000);
  await chromeBridge.sendToChrome('clickByText', { tabId, text: 'Next', tagFilter: "div[role='button']" });
  await _sleep(2000);

  // Add caption
  if (params.caption) {
    await chromeBridge.sendToChrome('insertText', {
      tabId,
      selector: "div[role='textbox'][aria-label*='caption' i]",
      text: params.caption + (params.hashtags ? '\n\n' + params.hashtags : ''),
      clear: false,
    });
    await _sleep(1000);
  }

  // Click Share
  await chromeBridge.sendToChrome('clickByText', { tabId, text: 'Share', tagFilter: "div[role='button']" });
  await _sleep(5000);

  // Track the action
  await accountManager.trackAction(accountId, 'post');

  return { posted: true, account: accountId, caption: params.caption?.substring(0, 50) };
}

/**
 * Like a post
 * params: { targetUrl, tabId }
 */
async function executeLike(task) {
  const { accountId, params } = task;
  const tabId = params.tabId || await _getInstagramTabId();
  if (!tabId) throw new Error('No Instagram tab found');

  if (params.targetUrl) {
    await chromeBridge.navigateTab(tabId, params.targetUrl);
    await _sleep(2000 + Math.random() * 3000);
  }

  // Find and click the like button (heart icon)
  const result = await chromeBridge.sendToChrome('findElements', {
    tabId,
    selector: "svg[aria-label='Like']",
    limit: 1,
  });

  if (result && result.length > 0) {
    // Click the parent of the SVG (the actual button)
    await chromeBridge.sendToChrome('executeScriptIsolated', {
      tabId,
      code: `
        const svg = document.querySelector("svg[aria-label='Like']");
        if (svg) {
          const btn = svg.closest('[role="button"]') || svg.parentElement;
          if (btn) btn.click();
          'liked';
        } else {
          'already_liked_or_not_found';
        }
      `,
    });
    await _sleep(1000);
    await accountManager.trackAction(accountId, 'like');
    return { liked: true, account: accountId };
  }

  return { liked: false, reason: 'Like button not found (may already be liked)' };
}

/**
 * Follow a user
 * params: { targetUsername, tabId }
 */
async function executeFollow(task) {
  const { accountId, params } = task;
  const tabId = params.tabId || await _getInstagramTabId();
  if (!tabId) throw new Error('No Instagram tab found');

  // Navigate to user profile
  await chromeBridge.navigateTab(tabId, `https://www.instagram.com/${params.targetUsername}/`);
  await _sleep(2000 + Math.random() * 3000);

  // Click Follow button
  await chromeBridge.sendToChrome('clickByText', { tabId, text: 'Follow', tagFilter: 'button' });
  await _sleep(1500);

  await accountManager.trackAction(accountId, 'follow');
  return { followed: true, target: params.targetUsername, account: accountId };
}

/**
 * Unfollow a user
 * params: { targetUsername, tabId }
 */
async function executeUnfollow(task) {
  const { accountId, params } = task;
  const tabId = params.tabId || await _getInstagramTabId();
  if (!tabId) throw new Error('No Instagram tab found');

  await chromeBridge.navigateTab(tabId, `https://www.instagram.com/${params.targetUsername}/`);
  await _sleep(2000 + Math.random() * 3000);

  // Click Following button (to unfollow)
  await chromeBridge.sendToChrome('clickByText', { tabId, text: 'Following', tagFilter: 'button' });
  await _sleep(1000);

  // Confirm unfollow
  await chromeBridge.sendToChrome('clickByText', { tabId, text: 'Unfollow', tagFilter: 'button' });
  await _sleep(1500);

  await accountManager.trackAction(accountId, 'follow');
  return { unfollowed: true, target: params.targetUsername, account: accountId };
}

/**
 * Comment on a post
 * params: { targetUrl, comment, tabId }
 */
async function executeComment(task) {
  const { accountId, params } = task;
  const tabId = params.tabId || await _getInstagramTabId();
  if (!tabId) throw new Error('No Instagram tab found');

  if (params.targetUrl) {
    await chromeBridge.navigateTab(tabId, params.targetUrl);
    await _sleep(2000 + Math.random() * 3000);
  }

  // Click comment icon or textarea
  const commentArea = await chromeBridge.sendToChrome('findElements', {
    tabId,
    selector: "textarea[aria-label*='comment' i]",
    limit: 1,
  });

  if (commentArea && commentArea.length > 0) {
    // Click to focus
    await chromeBridge.sendToChrome('click', { tabId, selector: "textarea[aria-label*='comment' i]", index: 0 });
    await _sleep(500);

    // Type comment with human-like insert
    await chromeBridge.sendToChrome('insertText', {
      tabId,
      selector: "textarea[aria-label*='comment' i]",
      text: params.comment,
      clear: false,
    });
    await _sleep(1000);

    // Submit
    await chromeBridge.sendToChrome('clickByText', { tabId, text: 'Post', tagFilter: "div[role='button']" });
    await _sleep(2000);

    await accountManager.trackAction(accountId, 'comment');
    return { commented: true, account: accountId, comment: params.comment?.substring(0, 50) };
  }

  return { commented: false, reason: 'Comment area not found' };
}

/**
 * View stories
 * params: { tabId }
 */
async function executeStoryView(task) {
  const { accountId, params } = task;
  const tabId = params.tabId || await _getInstagramTabId();
  if (!tabId) throw new Error('No Instagram tab found');

  // Navigate to feed
  await chromeBridge.navigateTab(tabId, 'https://www.instagram.com/');
  await _sleep(2000);

  // Click first story in the stories bar
  const stories = await chromeBridge.sendToChrome('findElements', {
    tabId,
    selector: "div[role='button'] canvas, div[role='button'] img[alt*='story' i]",
    limit: 1,
  });

  if (stories && stories.length > 0) {
    await chromeBridge.sendToChrome('click', {
      tabId,
      selector: "div[role='button'] canvas",
      index: 0,
    });
    await _sleep(3000);

    // Watch a few stories by clicking through
    const storyCount = 3 + Math.floor(Math.random() * 5);
    for (let i = 0; i < storyCount; i++) {
      await _sleep(2000 + Math.random() * 5000);
      // Click right side to advance
      await chromeBridge.sendToChrome('pressKey', { tabId, key: 'ArrowRight', selector: null });
    }

    // Close stories
    await chromeBridge.sendToChrome('pressKey', { tabId, key: 'Escape', selector: null });
    await _sleep(1000);

    await accountManager.trackAction(accountId, 'story');
    return { viewed: true, stories: storyCount, account: accountId };
  }

  return { viewed: false, reason: 'No stories found' };
}

/**
 * Send DM
 * params: { targetUsername, message, tabId }
 */
async function executeDM(task) {
  const { accountId, params } = task;
  const tabId = params.tabId || await _getInstagramTabId();
  if (!tabId) throw new Error('No Instagram tab found');

  // Navigate to DM with user
  await chromeBridge.navigateTab(tabId, `https://www.instagram.com/direct/t/${params.targetUsername}/`);
  await _sleep(3000);

  // Type message
  const msgArea = await chromeBridge.sendToChrome('findElements', {
    tabId,
    selector: "div[role='textbox'][aria-label*='Message' i]",
    limit: 1,
  });

  if (msgArea && msgArea.length > 0) {
    await chromeBridge.sendToChrome('insertText', {
      tabId,
      selector: "div[role='textbox'][aria-label*='Message' i]",
      text: params.message,
      clear: false,
    });
    await _sleep(1000);

    // Send
    await chromeBridge.sendToChrome('pressKey', { tabId, key: 'Enter', selector: null });
    await _sleep(2000);

    await accountManager.trackAction(accountId, 'dm');
    return { sent: true, target: params.targetUsername, account: accountId };
  }

  return { sent: false, reason: 'Message input not found' };
}

/**
 * Browse feed (human-like activity)
 * params: { duration (seconds), tabId }
 */
async function executeBrowseFeed(task) {
  const { accountId, params } = task;
  const tabId = params.tabId || await _getInstagramTabId();
  if (!tabId) throw new Error('No Instagram tab found');

  await chromeBridge.navigateTab(tabId, 'https://www.instagram.com/');
  await _sleep(2000);

  const duration = (params.duration || 60) * 1000;
  const startTime = Date.now();
  let scrolls = 0;

  while (Date.now() - startTime < duration) {
    // Scroll down
    await chromeBridge.sendToChrome('scroll', {
      tabId,
      direction: 'down',
      amount: 300 + Math.floor(Math.random() * 500),
      selector: null,
    });
    scrolls++;
    await _sleep(3000 + Math.random() * 7000);

    // Randomly like a post (~20% chance)
    if (Math.random() < 0.2) {
      const canLike = await accountManager.canPerformAction(accountId, 'like');
      if (canLike) {
        try {
          await executeLike({ accountId, params: { tabId } });
        } catch (e) {
          // Ignore like failures during browsing
        }
      }
    }
  }

  return { browsed: true, duration: Math.round((Date.now() - startTime) / 1000), scrolls, account: accountId };
}

/**
 * Fetch analytics
 * params: { tabId }
 */
async function executeAnalytics(task) {
  const { accountId } = task;
  const tabId = await _getInstagramTabId();
  if (!tabId) throw new Error('No Instagram tab found');

  // Navigate to profile
  const account = await accountManager.get(accountId);
  const username = account?.username || accountId;

  await chromeBridge.navigateTab(tabId, `https://www.instagram.com/${username}/`);
  await _sleep(3000);

  // Extract stats from profile page
  const content = await chromeBridge.getPageContent(tabId);
  const text = typeof content === 'string' ? content : (content?.text || content?.title || '');

  // Parse followers/following/posts from the page
  const stats = {};
  const postsMatch = text.match(/(\d[\d,]*)\s*posts?/i);
  const followersMatch = text.match(/(\d[\d,.]*[KkMm]?)\s*followers?/i);
  const followingMatch = text.match(/(\d[\d,.]*[KkMm]?)\s*following/i);

  if (postsMatch) stats.posts = _parseCount(postsMatch[1]);
  if (followersMatch) stats.followers = _parseCount(followersMatch[1]);
  if (followingMatch) stats.following = _parseCount(followingMatch[1]);

  // Update account stats
  if (Object.keys(stats).length > 0) {
    await accountManager.update(accountId, { stats });
  }

  return { analytics: stats, account: accountId };
}

// ==========================================
// Helper functions
// ==========================================

async function _getInstagramTabId() {
  try {
    const tabs = await chromeBridge.getTabs();
    if (Array.isArray(tabs)) {
      const igTab = tabs.find(t => t.url && t.url.includes('instagram.com'));
      return igTab?.id || null;
    }
    return null;
  } catch {
    return null;
  }
}

function _parseCount(str) {
  str = str.replace(/,/g, '');
  if (str.match(/[Kk]$/)) return parseFloat(str) * 1000;
  if (str.match(/[Mm]$/)) return parseFloat(str) * 1000000;
  return parseInt(str, 10) || 0;
}

function _sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ==========================================
// API Routes
// ==========================================

function mountCapyClawRoutes(app) {
  init();

  // --- Task endpoints ---
  app.post('/claw/tasks/create', async (req, res) => {
    try {
      const task = taskEngine.createTask(req.body);
      res.json(task);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/claw/tasks/list', (req, res) => {
    try {
      const tasks = taskEngine.listTasks(req.query);
      res.json({ tasks });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/claw/tasks/:id', (req, res) => {
    const task = taskEngine.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    res.json(task);
  });

  app.delete('/claw/tasks/:id', (req, res) => {
    try {
      res.json(taskEngine.cancelTask(req.params.id));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Schedule endpoints ---
  app.post('/claw/schedules/create', (req, res) => {
    try {
      const schedule = taskEngine.createSchedule(req.body);
      res.json(schedule);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/claw/schedules/list', (req, res) => {
    try {
      const schedules = taskEngine.listSchedules(req.query.accountId);
      res.json({ schedules });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/claw/schedules/:id', (req, res) => {
    try {
      res.json(taskEngine.deleteSchedule(req.params.id));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/claw/schedules/:id/toggle', (req, res) => {
    try {
      res.json(taskEngine.toggleSchedule(req.params.id, req.body.enabled));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Account endpoints ---
  app.post('/claw/accounts/add', async (req, res) => {
    try {
      const result = await accountManager.add(req.body);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/claw/accounts/list', async (req, res) => {
    try {
      const accounts = await accountManager.list();
      res.json({ accounts });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/claw/accounts/:id', async (req, res) => {
    try {
      const account = accountManager.getPublic(req.params.id);
      if (!account) return res.status(404).json({ error: 'Account not found' });
      res.json(account);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/claw/accounts/:id', async (req, res) => {
    try {
      const result = await accountManager.update(req.params.id, req.body);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/claw/accounts/:id', async (req, res) => {
    try {
      const result = await accountManager.remove(req.params.id);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/claw/accounts/:id/pause', (req, res) => {
    try {
      res.json(taskEngine.pauseAccount(req.params.id));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/claw/accounts/:id/resume', (req, res) => {
    try {
      res.json(taskEngine.resumeAccount(req.params.id));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Rate limits ---
  app.get('/claw/rate-limits/:accountId', (req, res) => {
    try {
      res.json(taskEngine.getRateLimits(req.params.accountId));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Quick actions (immediate execution) ---
  app.post('/claw/quick/post', async (req, res) => {
    try {
      const task = taskEngine.createTask({
        accountId: req.body.accountId,
        action: 'post',
        priority: 'high',
        params: req.body,
      });
      res.json({ taskId: task.id, status: 'queued' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/claw/quick/like', async (req, res) => {
    try {
      const task = taskEngine.createTask({
        accountId: req.body.accountId,
        action: 'like',
        priority: 'normal',
        params: req.body,
      });
      res.json({ taskId: task.id, status: 'queued' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/claw/quick/follow', async (req, res) => {
    try {
      const task = taskEngine.createTask({
        accountId: req.body.accountId,
        action: 'follow',
        priority: 'normal',
        params: req.body,
      });
      res.json({ taskId: task.id, status: 'queued' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/claw/quick/comment', async (req, res) => {
    try {
      const task = taskEngine.createTask({
        accountId: req.body.accountId,
        action: 'comment',
        priority: 'normal',
        params: req.body,
      });
      res.json({ taskId: task.id, status: 'queued' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/claw/quick/browse', async (req, res) => {
    try {
      const task = taskEngine.createTask({
        accountId: req.body.accountId,
        action: 'browse_feed',
        priority: 'low',
        params: req.body,
      });
      res.json({ taskId: task.id, status: 'queued' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Engine stats ---
  app.get('/claw/stats', (req, res) => {
    try {
      const stats = taskEngine.getStats();
      res.json(stats);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Presets info ---
  app.get('/claw/presets', (req, res) => {
    res.json({
      schedulePresets: SCHEDULE_PRESETS,
      rateLimits: RATE_LIMITS,
    });
  });

  console.log('[CapyClaw] Routes mounted at /claw/*');
}

module.exports = { mountCapyClawRoutes, init };