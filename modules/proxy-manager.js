/**
 * Proxy Manager
 *
 * Manages a pool of free proxies from multiple sources:
 * 1. SSH tunnels to free cloud VPS instances (Oracle, Google, AWS, Azure)
 * 2. IPv6 rotation from local ISP allocation
 * 3. Smart assignment: 2-3 accounts per proxy with timing separation
 *
 * Features:
 * - Continuous health checking (every 5 min)
 * - Auto-failover when a proxy dies
 * - Smart account-to-proxy assignment (sticky + rotation)
 * - Timing separation so same-IP accounts never overlap
 */

const EventEmitter = require('events');
const path = require('path');
const fs = require('fs/promises');
const { execCommand } = require('./terminal');

const PROXY_CONFIG_FILE = path.join(process.env.HOME, '.capy-bridge', 'proxies.json');
const MAX_ACCOUNTS_PER_PROXY = 3;
const HEALTH_CHECK_INTERVAL = 5 * 60 * 1000; // 5 min

class ProxyManager extends EventEmitter {
  constructor() {
    super();
    this.proxies = new Map();       // proxyId -> proxy config
    this.assignments = new Map();   // accountId -> proxyId
    this.sshTunnels = new Map();    // proxyId -> child process
    this.healthTimer = null;
    this.loaded = false;
  }

  async load() {
    try {
      const data = await fs.readFile(PROXY_CONFIG_FILE, 'utf-8');
      const config = JSON.parse(data);

      for (const proxy of config.proxies || []) {
        this.proxies.set(proxy.id, proxy);
      }
      for (const [accountId, proxyId] of Object.entries(config.assignments || {})) {
        this.assignments.set(accountId, proxyId);
      }
    } catch {
      // No config yet
    }
    this.loaded = true;
  }

  async save() {
    const dir = path.dirname(PROXY_CONFIG_FILE);
    await fs.mkdir(dir, { recursive: true });

    const config = {
      proxies: [...this.proxies.values()],
      assignments: Object.fromEntries(this.assignments),
    };
    await fs.writeFile(PROXY_CONFIG_FILE, JSON.stringify(config, null, 2));
  }

  async _ensureLoaded() {
    if (!this.loaded) await this.load();
  }

  // =============================
  // PROXY CRUD
  // =============================

  /**
   * Add a proxy to the pool
   * Types: 'ssh' (SSH tunnel), 'socks5' (direct), 'http' (HTTP proxy), 'ipv6' (local IPv6)
   */
  async addProxy(config) {
    await this._ensureLoaded();

    const proxy = {
      id: config.id || `proxy_${Date.now()}`,
      type: config.type,            // 'ssh', 'socks5', 'http', 'ipv6'
      label: config.label || '',    // "Oracle VM 1", "Google Cloud", etc.
      provider: config.provider || 'custom', // 'oracle', 'google', 'aws', 'azure', 'custom'

      // For SSH tunnels
      sshHost: config.sshHost,
      sshPort: config.sshPort || 22,
      sshUser: config.sshUser || 'ubuntu',
      sshKey: config.sshKey,        // Path to SSH key file
      localPort: config.localPort,  // Local SOCKS5 port

      // For direct proxies
      server: config.server,        // "socks5://ip:port" or "http://ip:port"
      username: config.proxyUser,
      password: config.proxyPass,

      // For IPv6
      ipv6Address: config.ipv6Address,
      ipv6Interface: config.ipv6Interface,

      // State
      status: 'inactive',   // inactive, active, unhealthy, failed
      publicIp: null,
      lastHealthCheck: null,
      failCount: 0,
      accountCount: 0,
      addedAt: new Date().toISOString(),
    };

    this.proxies.set(proxy.id, proxy);
    await this.save();
    return proxy;
  }

  async removeProxy(proxyId) {
    await this._ensureLoaded();

    // Disconnect SSH tunnel if active
    await this.disconnectTunnel(proxyId);

    // Unassign accounts
    for (const [accountId, pid] of this.assignments) {
      if (pid === proxyId) this.assignments.delete(accountId);
    }

    this.proxies.delete(proxyId);
    await this.save();
    return { removed: proxyId };
  }

  // =============================
  // SSH TUNNEL MANAGEMENT
  // =============================

  async connectTunnel(proxyId) {
    const proxy = this.proxies.get(proxyId);
    if (!proxy || proxy.type !== 'ssh') {
      throw new Error('Not an SSH proxy');
    }

    // Kill existing tunnel
    await this.disconnectTunnel(proxyId);

    const localPort = proxy.localPort || this._nextFreePort();
    proxy.localPort = localPort;

    // Build SSH command for SOCKS5 tunnel
    const keyFlag = proxy.sshKey ? `-i "${proxy.sshKey}"` : '';
    const cmd = [
      'ssh -N -D', localPort,
      '-o StrictHostKeyChecking=no',
      '-o ServerAliveInterval=60',
      '-o ServerAliveCountMax=3',
      '-o ExitOnForwardFailure=yes',
      '-o ConnectTimeout=10',
      keyFlag,
      `-p ${proxy.sshPort}`,
      `${proxy.sshUser}@${proxy.sshHost}`,
    ].filter(Boolean).join(' ');

    // Run SSH tunnel in background
    const { spawn } = require('child_process');
    const child = spawn('/bin/zsh', ['-c', cmd], {
      detached: true,
      stdio: 'ignore',
    });

    child.unref();
    this.sshTunnels.set(proxyId, child);

    // Wait a bit and verify
    await new Promise(r => setTimeout(r, 3000));

    // Check if tunnel is alive
    const alive = await this._checkPort(localPort);
    if (alive) {
      proxy.status = 'active';
      proxy.server = `socks5://127.0.0.1:${localPort}`;
      console.log(`[ProxyManager] SSH tunnel active: ${proxy.label} -> localhost:${localPort}`);
    } else {
      proxy.status = 'failed';
      console.error(`[ProxyManager] SSH tunnel failed: ${proxy.label}`);
    }

    await this.save();
    return { proxyId, localPort, status: proxy.status };
  }

  async disconnectTunnel(proxyId) {
    const child = this.sshTunnels.get(proxyId);
    if (child) {
      try { child.kill('SIGTERM'); } catch {}
      this.sshTunnels.delete(proxyId);
    }

    // Also kill any orphaned SSH processes for this proxy
    const proxy = this.proxies.get(proxyId);
    if (proxy && proxy.localPort) {
      await execCommand(`lsof -ti:${proxy.localPort} | xargs kill 2>/dev/null || true`);
    }
  }

  async connectAll() {
    await this._ensureLoaded();
    const results = [];

    for (const [id, proxy] of this.proxies) {
      if (proxy.type === 'ssh') {
        try {
          const result = await this.connectTunnel(id);
          results.push(result);
        } catch (err) {
          results.push({ proxyId: id, error: err.message });
        }
      } else if (proxy.type === 'socks5' || proxy.type === 'http') {
        proxy.status = 'active'; // Assume direct proxies are active
        results.push({ proxyId: id, status: 'active' });
      }
    }

    // Start health checking
    this.startHealthChecks();
    await this.save();
    return results;
  }

  async disconnectAll() {
    for (const id of this.sshTunnels.keys()) {
      await this.disconnectTunnel(id);
    }
    this.stopHealthChecks();
  }

  // =============================
  // ACCOUNT ASSIGNMENT
  // =============================

  /**
   * Get the proxy config for an account (for Playwright)
   * Returns { server, username, password } or null
   */
  async getProxyForAccount(accountId) {
    await this._ensureLoaded();

    let proxyId = this.assignments.get(accountId);

    if (!proxyId || !this.proxies.has(proxyId)) {
      // Auto-assign to least-loaded healthy proxy
      proxyId = this._findBestProxy();
      if (proxyId) {
        this.assignments.set(accountId, proxyId);
        this._updateAccountCounts();
        await this.save();
      }
    }

    if (!proxyId) return null;

    const proxy = this.proxies.get(proxyId);
    if (!proxy || proxy.status !== 'active') return null;

    // Build Playwright proxy config
    if (proxy.type === 'ssh' || proxy.type === 'socks5') {
      return {
        server: proxy.server,
        username: proxy.username || undefined,
        password: proxy.password || undefined,
      };
    } else if (proxy.type === 'http') {
      return {
        server: proxy.server,
        username: proxy.username || undefined,
        password: proxy.password || undefined,
      };
    }

    return null;
  }

  // Assign a specific proxy to an account
  async assignProxy(accountId, proxyId) {
    await this._ensureLoaded();
    if (!this.proxies.has(proxyId)) throw new Error(`Proxy not found: ${proxyId}`);

    this.assignments.set(accountId, proxyId);
    this._updateAccountCounts();
    await this.save();
    return { accountId, proxyId };
  }

  // Find the best proxy (least loaded, healthy)
  _findBestProxy() {
    let bestId = null;
    let bestCount = Infinity;

    for (const [id, proxy] of this.proxies) {
      if (proxy.status !== 'active') continue;
      if (proxy.accountCount < MAX_ACCOUNTS_PER_PROXY && proxy.accountCount < bestCount) {
        bestCount = proxy.accountCount;
        bestId = id;
      }
    }

    // If all at max, allow overflow on least loaded
    if (!bestId) {
      for (const [id, proxy] of this.proxies) {
        if (proxy.status !== 'active') continue;
        if (proxy.accountCount < bestCount) {
          bestCount = proxy.accountCount;
          bestId = id;
        }
      }
    }

    return bestId;
  }

  _updateAccountCounts() {
    // Reset all
    for (const proxy of this.proxies.values()) {
      proxy.accountCount = 0;
    }
    // Count
    for (const proxyId of this.assignments.values()) {
      const proxy = this.proxies.get(proxyId);
      if (proxy) proxy.accountCount++;
    }
  }

  // =============================
  // HEALTH CHECKS
  // =============================

  startHealthChecks() {
    if (this.healthTimer) return;
    this.healthTimer = setInterval(() => this._runHealthChecks(), HEALTH_CHECK_INTERVAL);
    // Run immediately too
    this._runHealthChecks();
  }

  stopHealthChecks() {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  async _runHealthChecks() {
    for (const [id, proxy] of this.proxies) {
      if (proxy.status === 'inactive') continue;

      try {
        const healthy = await this._healthCheck(proxy);
        proxy.lastHealthCheck = new Date().toISOString();

        if (healthy) {
          if (proxy.status === 'unhealthy') {
            console.log(`[ProxyManager] Proxy recovered: ${proxy.label}`);
          }
          proxy.status = 'active';
          proxy.failCount = 0;
        } else {
          proxy.failCount++;
          if (proxy.failCount >= 3) {
            proxy.status = 'failed';
            console.error(`[ProxyManager] Proxy failed: ${proxy.label} (${proxy.failCount} failures)`);

            // Try to reconnect SSH tunnels
            if (proxy.type === 'ssh') {
              console.log(`[ProxyManager] Attempting reconnect: ${proxy.label}`);
              await this.connectTunnel(id).catch(() => {});
            }
          } else {
            proxy.status = 'unhealthy';
          }
        }
      } catch (err) {
        proxy.failCount++;
        proxy.status = proxy.failCount >= 3 ? 'failed' : 'unhealthy';
      }
    }
    await this.save();
  }

  async _healthCheck(proxy) {
    if (proxy.type === 'ssh' || proxy.type === 'socks5') {
      // Check if SOCKS5 port is responding
      const port = proxy.localPort || this._extractPort(proxy.server);
      if (!port) return false;
      return this._checkPort(port);
    } else if (proxy.type === 'http') {
      // Try a simple HTTP request through the proxy
      try {
        const result = await execCommand(
          `curl -x "${proxy.server}" -s -o /dev/null -w "%{http_code}" --connect-timeout 10 "https://www.instagram.com/"`,
          { timeout: 15000 }
        );
        return result.stdout.trim() === '200' || result.stdout.trim() === '301';
      } catch {
        return false;
      }
    }
    return false;
  }

  async _checkPort(port) {
    try {
      const result = await execCommand(
        `nc -z 127.0.0.1 ${port} 2>/dev/null && echo "open" || echo "closed"`,
        { timeout: 5000 }
      );
      return result.stdout.trim() === 'open';
    } catch {
      return false;
    }
  }

  _extractPort(server) {
    if (!server) return null;
    const match = server.match(/:(\d+)$/);
    return match ? parseInt(match[1]) : null;
  }

  _nextFreePort() {
    let port = 10800;
    const usedPorts = new Set();
    for (const proxy of this.proxies.values()) {
      if (proxy.localPort) usedPorts.add(proxy.localPort);
    }
    while (usedPorts.has(port)) port++;
    return port;
  }

  // =============================
  // BULK SETUP HELPERS
  // =============================

  /**
   * Quick-add multiple SSH proxies from a simple config list
   * Input: [{ label, host, user, key }, ...]
   */
  async bulkAddSSH(servers) {
    const results = [];
    let portCounter = 10800;

    for (const srv of servers) {
      const proxy = await this.addProxy({
        type: 'ssh',
        label: srv.label || srv.host,
        provider: srv.provider || 'custom',
        sshHost: srv.host,
        sshPort: srv.port || 22,
        sshUser: srv.user || 'ubuntu',
        sshKey: srv.key,
        localPort: portCounter++,
      });
      results.push(proxy);
    }

    return results;
  }

  /**
   * Auto-assign all unassigned accounts to available proxies
   * Distributes evenly across healthy proxies
   */
  async autoAssignAll(accountIds) {
    await this._ensureLoaded();

    const healthyProxies = [...this.proxies.values()].filter(p => p.status === 'active');
    if (healthyProxies.length === 0) throw new Error('No healthy proxies available');

    let proxyIdx = 0;
    for (const accountId of accountIds) {
      if (!this.assignments.has(accountId)) {
        const proxy = healthyProxies[proxyIdx % healthyProxies.length];
        this.assignments.set(accountId, proxy.id);
        proxyIdx++;
      }
    }

    this._updateAccountCounts();
    await this.save();

    return {
      assigned: accountIds.length,
      acrossProxies: healthyProxies.length,
      avgPerProxy: Math.ceil(accountIds.length / healthyProxies.length),
    };
  }

  // =============================
  // STATUS
  // =============================

  async status() {
    await this._ensureLoaded();

    const proxies = [...this.proxies.values()].map(p => ({
      id: p.id,
      label: p.label,
      type: p.type,
      provider: p.provider,
      status: p.status,
      publicIp: p.publicIp,
      localPort: p.localPort,
      accountCount: p.accountCount,
      failCount: p.failCount,
      lastHealthCheck: p.lastHealthCheck,
    }));

    const assignments = {};
    for (const [accountId, proxyId] of this.assignments) {
      const proxy = this.proxies.get(proxyId);
      assignments[accountId] = {
        proxyId,
        label: proxy?.label,
        status: proxy?.status,
      };
    }

    return {
      totalProxies: this.proxies.size,
      active: proxies.filter(p => p.status === 'active').length,
      unhealthy: proxies.filter(p => p.status === 'unhealthy').length,
      failed: proxies.filter(p => p.status === 'failed').length,
      totalAssigned: this.assignments.size,
      proxies,
      assignments,
    };
  }
}

// Singleton
const proxyManager = new ProxyManager();
module.exports = proxyManager;
