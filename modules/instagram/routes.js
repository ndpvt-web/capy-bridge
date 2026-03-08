/**
 * Instagram API Routes
 *
 * Mounts all Instagram management endpoints onto the Express app.
 */

const express = require('express');
const accountManager = require('../account-manager');
const pool = require('../browser-pool');
const actionQueue = require('../action-queue');
const scheduler = require('./scheduler');
const actions = require('./actions');
const chromeActions = require('./chrome-actions');

function mountInstagramRoutes(app) {
  const router = express.Router();

  // ================================
  // ACCOUNTS
  // ================================
  router.get('/accounts', async (req, res) => {
    try {
      const accounts = await accountManager.list();
      res.json({ accounts, total: accounts.length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/accounts', async (req, res) => {
    try {
      const account = await accountManager.add(req.body);
      res.json(account);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.put('/accounts/:id', async (req, res) => {
    try {
      const account = await accountManager.update(req.params.id, req.body);
      res.json(account);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/accounts/:id', async (req, res) => {
    try {
      const result = await accountManager.remove(req.params.id);
      // Also evict from pool and clear queue
      await pool.evict(req.params.id);
      actionQueue.clear(req.params.id);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ================================
  // ACTIONS (immediate)
  // ================================
  router.post('/actions/login', async (req, res) => {
    try {
      const { accountId } = req.body;
      await actions.ensureLoggedIn(accountId);
      res.json({ loggedIn: true, accountId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/actions/like', async (req, res) => {
    try {
      const { accountId, url } = req.body;
      const result = await actions.likePost(accountId, { url });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/actions/follow', async (req, res) => {
    try {
      const { accountId, username, url } = req.body;
      const result = await actions.followUser(accountId, { username, url });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/actions/unfollow', async (req, res) => {
    try {
      const { accountId, username } = req.body;
      const result = await actions.unfollowUser(accountId, { username });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/actions/comment', async (req, res) => {
    try {
      const { accountId, url, comment } = req.body;
      const result = await actions.commentPost(accountId, { url, comment });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/actions/dm', async (req, res) => {
    try {
      const { accountId, username, message } = req.body;
      const result = await actions.sendDM(accountId, { username, message });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/actions/stats', async (req, res) => {
    try {
      const { accountId, username } = req.body;
      const result = await actions.getProfileStats(accountId, { username });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/actions/browse-feed', async (req, res) => {
    try {
      const { accountId, maxLikes } = req.body;
      const result = await actions.browseFeed(accountId, { maxLikes });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/actions/explore-hashtag', async (req, res) => {
    try {
      const { accountId, hashtag, maxLikes } = req.body;
      const result = await actions.exploreHashtag(accountId, { hashtag, maxLikes });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/actions/screenshot', async (req, res) => {
    try {
      const { accountId } = req.body;
      const result = await actions.screenshot(accountId);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ================================
  // QUEUE (batch actions)
  // ================================
  router.post('/queue/add', (req, res) => {
    try {
      const { accountId, action, params, priority } = req.body;
      const item = actionQueue.enqueue(accountId, { type: action, params, priority });
      res.json(item);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/queue/batch', (req, res) => {
    try {
      const { accountId, actions: actionList } = req.body;
      const items = actionQueue.enqueueBatch(accountId, actionList);
      res.json({ queued: items.length, items });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/queue/status', (req, res) => {
    res.json(actionQueue.status());
  });

  router.post('/queue/clear', (req, res) => {
    const { accountId } = req.body;
    actionQueue.clear(accountId);
    res.json({ cleared: true });
  });

  router.post('/queue/pause', (req, res) => {
    actionQueue.paused = true;
    res.json({ paused: true });
  });

  router.post('/queue/resume', (req, res) => {
    actionQueue.paused = false;
    res.json({ paused: false });
  });

  // ================================
  // SCHEDULER
  // ================================
  router.get('/schedules', (req, res) => {
    res.json({ schedules: scheduler.list() });
  });

  router.post('/schedules', (req, res) => {
    try {
      const schedule = scheduler.add(req.body);
      res.json(schedule);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/schedules/:id', (req, res) => {
    scheduler.remove(req.params.id);
    res.json({ removed: req.params.id });
  });

  router.post('/schedules/:id/toggle', (req, res) => {
    const { enabled } = req.body;
    const schedule = scheduler.toggle(req.params.id, enabled);
    res.json(schedule || { error: 'Not found' });
  });

  router.post('/schedules/template', (req, res) => {
    try {
      const { template, accountId, args } = req.body;
      const schedules = scheduler.applyTemplate(template, accountId, ...(args || []));
      res.json({ applied: template, schedules });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ================================
  // POOL STATUS
  // ================================
  router.get('/pool', (req, res) => {
    res.json(pool.status());
  });

  // ================================
  // OVERVIEW (everything at a glance)
  // ================================
  router.get('/overview', async (req, res) => {
    try {
      const accounts = await accountManager.list();
      const poolStatus = pool.status();
      const queueStatus = actionQueue.status();
      const schedules = scheduler.list();

      res.json({
        accounts: {
          total: accounts.length,
          active: accounts.filter(a => a.status === 'active').length,
          paused: accounts.filter(a => a.status === 'paused').length,
          items: accounts,
        },
        pool: poolStatus,
        queue: queueStatus,
        schedules: {
          total: schedules.length,
          enabled: schedules.filter(s => s.enabled).length,
          items: schedules,
        },
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ================================
  // CHROME-BASED ACTIONS (Real Browser)
  // Uses your actual Chrome instead of headless Playwright.
  // No bot detection, real fingerprints, real sessions.
  // ================================
  router.post('/chrome/login', async (req, res) => {
    try {
      const { username, password } = req.body;
      if (!username || !password) {
        return res.status(400).json({ error: 'username and password required' });
      }
      const result = await chromeActions.login(username, password);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/chrome/post', async (req, res) => {
    try {
      const { tabId, imagePath, caption } = req.body;
      if (!tabId || !imagePath) {
        return res.status(400).json({ error: 'tabId and imagePath required' });
      }
      const result = await chromeActions.createPost(tabId, imagePath, caption);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/chrome/like', async (req, res) => {
    try {
      const { tabId, postUrl } = req.body;
      if (!tabId) return res.status(400).json({ error: 'tabId required' });
      const result = await chromeActions.likePost(tabId, postUrl);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/chrome/follow', async (req, res) => {
    try {
      const { tabId, profileUrl } = req.body;
      if (!tabId) return res.status(400).json({ error: 'tabId required' });
      const result = await chromeActions.followUser(tabId, profileUrl);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/chrome/comment', async (req, res) => {
    try {
      const { tabId, postUrl, comment } = req.body;
      if (!tabId || !comment) return res.status(400).json({ error: 'tabId and comment required' });
      const result = await chromeActions.commentOnPost(tabId, postUrl, comment);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/chrome/screenshot', async (req, res) => {
    try {
      const result = await chromeActions.screenshot();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/chrome/page-info', async (req, res) => {
    try {
      const { tabId } = req.body;
      if (!tabId) return res.status(400).json({ error: 'tabId required' });
      const result = await chromeActions.getPageInfo(tabId);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Mount all routes under /instagram
  app.use('/instagram', router);

  // Register action handlers with the queue
  actionQueue.registerHandler('like', actions.likePost);
  actionQueue.registerHandler('follow', actions.followUser);
  actionQueue.registerHandler('unfollow', actions.unfollowUser);
  actionQueue.registerHandler('comment', actions.commentPost);
  actionQueue.registerHandler('dm', actions.sendDM);
  actionQueue.registerHandler('browseFeed', actions.browseFeed);
  actionQueue.registerHandler('exploreHashtag', actions.exploreHashtag);
  actionQueue.registerHandler('getProfileStats', actions.getProfileStats);

  // Start the queue processor and scheduler
  actionQueue.start();
  scheduler.start();

  console.log('[Instagram] Routes mounted, queue and scheduler started');
}

module.exports = { mountInstagramRoutes };
