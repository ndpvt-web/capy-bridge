/**
 * Proxy Management API Routes
 */

const express = require('express');
const proxyManager = require('../proxy-manager');
const ipv6Rotator = require('./ipv6-rotator');

function mountProxyRoutes(app) {
  const router = express.Router();

  // =============================
  // PROXY POOL MANAGEMENT
  // =============================

  router.get('/status', async (req, res) => {
    try {
      const status = await proxyManager.status();
      res.json(status);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Add an SSH proxy
  router.post('/add-ssh', async (req, res) => {
    try {
      const { label, host, user, key, port, provider } = req.body;
      if (!host) return res.status(400).json({ error: 'host required' });

      const proxy = await proxyManager.addProxy({
        type: 'ssh',
        label: label || host,
        provider: provider || 'custom',
        sshHost: host,
        sshUser: user || 'ubuntu',
        sshKey: key,
        localPort: port,
      });
      res.json(proxy);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Add a direct SOCKS5/HTTP proxy
  router.post('/add-direct', async (req, res) => {
    try {
      const { label, server, type, username, password } = req.body;
      if (!server) return res.status(400).json({ error: 'server required' });

      const proxy = await proxyManager.addProxy({
        type: type || 'socks5',
        label: label || server,
        server,
        proxyUser: username,
        proxyPass: password,
      });
      res.json(proxy);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Bulk add SSH proxies
  router.post('/bulk-add-ssh', async (req, res) => {
    try {
      const { servers } = req.body;
      if (!servers || !Array.isArray(servers)) {
        return res.status(400).json({ error: 'servers array required' });
      }
      const results = await proxyManager.bulkAddSSH(servers);
      res.json({ added: results.length, proxies: results });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Remove a proxy
  router.delete('/:id', async (req, res) => {
    try {
      const result = await proxyManager.removeProxy(req.params.id);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // =============================
  // TUNNEL MANAGEMENT
  // =============================

  router.post('/connect/:id', async (req, res) => {
    try {
      const result = await proxyManager.connectTunnel(req.params.id);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/disconnect/:id', async (req, res) => {
    try {
      await proxyManager.disconnectTunnel(req.params.id);
      res.json({ disconnected: req.params.id });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/connect-all', async (req, res) => {
    try {
      const results = await proxyManager.connectAll();
      res.json({ results });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/disconnect-all', async (req, res) => {
    try {
      await proxyManager.disconnectAll();
      res.json({ disconnected: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // =============================
  // ACCOUNT ASSIGNMENT
  // =============================

  router.post('/assign', async (req, res) => {
    try {
      const { accountId, proxyId } = req.body;
      const result = await proxyManager.assignProxy(accountId, proxyId);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/auto-assign', async (req, res) => {
    try {
      const { accountIds } = req.body;
      if (!accountIds || !Array.isArray(accountIds)) {
        return res.status(400).json({ error: 'accountIds array required' });
      }
      const result = await proxyManager.autoAssignAll(accountIds);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // =============================
  // IPv6 ROTATION
  // =============================

  router.get('/ipv6/detect', async (req, res) => {
    try {
      const result = await ipv6Rotator.detect();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/ipv6/status', (req, res) => {
    res.json(ipv6Rotator.status());
  });

  router.post('/ipv6/setup', async (req, res) => {
    try {
      const { accountIds } = req.body;
      if (!accountIds || !Array.isArray(accountIds)) {
        return res.status(400).json({ error: 'accountIds array required' });
      }

      // Detect first
      const detection = await ipv6Rotator.detect();
      if (!detection.supported) {
        return res.status(400).json({ error: 'IPv6 not available', details: detection });
      }

      // Setup proxies for all accounts
      const results = await ipv6Rotator.setupBatch(accountIds);
      res.json({ ipv6: detection, proxies: results });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/ipv6/start/:accountId', async (req, res) => {
    try {
      const { port } = req.body;
      const result = await ipv6Rotator.startProxy(req.params.accountId, port || 11800);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/ipv6/stop/:accountId', async (req, res) => {
    try {
      const result = await ipv6Rotator.stopProxy(req.params.accountId);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/ipv6/stop-all', async (req, res) => {
    try {
      await ipv6Rotator.stopAll();
      res.json({ stopped: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.use('/proxy', router);
  console.log('[Proxy] Routes mounted');
}

module.exports = { mountProxyRoutes };
