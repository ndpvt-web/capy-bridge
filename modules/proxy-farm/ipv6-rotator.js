/**
 * IPv6 Rotation Module
 *
 * If your ISP gives you an IPv6 /48 or /64 block (most do),
 * you have MILLIONS of unique IPs. Each Instagram account
 * can get its own IPv6 address - completely free, unlimited.
 *
 * How it works:
 * 1. Detect your IPv6 prefix from your ISP
 * 2. Generate unique IPv6 addresses within that prefix
 * 3. Bind each address to your network interface
 * 4. Run a SOCKS5 proxy bound to each address
 * 5. Playwright routes each account through its dedicated IP
 *
 * On macOS (M1), we use:
 * - ifconfig to add IPv6 aliases
 * - A lightweight SOCKS5 server (built-in Node.js) bound per-address
 */

const { execCommand } = require('../terminal');
const net = require('net');
const path = require('path');
const fs = require('fs/promises');
const crypto = require('crypto');

const IPV6_CONFIG = path.join(process.env.HOME, '.capy-bridge', 'ipv6-config.json');

class IPv6Rotator {
  constructor() {
    this.prefix = null;         // e.g., "2601:abc:def::"
    this.prefixLength = null;   // e.g., 64
    this.interface = null;      // e.g., "en0"
    this.addresses = new Map(); // accountId -> { address, port, server }
    this.socksServers = new Map();
  }

  // =============================
  // DETECTION
  // =============================

  /**
   * Detect IPv6 prefix from your ISP
   * Returns { prefix, prefixLength, interface, fullAddress }
   */
  async detect() {
    // Get network interfaces with IPv6
    const result = await execCommand('ifconfig | grep -A5 "^en" | grep "inet6" | grep -v "fe80" | grep -v "::1"');

    if (!result.stdout.trim()) {
      return {
        supported: false,
        reason: 'No global IPv6 address found. Your ISP may not provide IPv6.',
        help: [
          'Check with your ISP if IPv6 is available',
          'On your router, ensure IPv6 is enabled (often under WAN settings)',
          'Some ISPs require you to request IPv6 activation',
        ],
      };
    }

    // Parse IPv6 info
    const lines = result.stdout.trim().split('\n');
    let bestAddress = null;
    let bestPrefix = null;

    for (const line of lines) {
      const match = line.match(/inet6\s+([0-9a-f:]+)\s+prefixlen\s+(\d+)/i);
      if (match) {
        const addr = match[1];
        const prefix = parseInt(match[2]);

        // Skip link-local and loopback
        if (addr.startsWith('fe80') || addr === '::1') continue;

        // Prefer addresses with shorter prefix (more IPs available)
        if (!bestAddress || prefix < bestPrefix) {
          bestAddress = addr;
          bestPrefix = prefix;
        }
      }
    }

    if (!bestAddress) {
      return { supported: false, reason: 'No usable IPv6 address found' };
    }

    // Find the interface
    const ifResult = await execCommand(`ifconfig | grep -B10 "${bestAddress}" | grep "^[a-z]" | head -1`);
    const iface = ifResult.stdout.trim().replace(/:.*/, '');

    // Calculate prefix
    const prefixParts = bestAddress.split(':').slice(0, Math.ceil(bestPrefix / 16));
    const prefixStr = prefixParts.join(':');

    this.prefix = prefixStr;
    this.prefixLength = bestPrefix;
    this.interface = iface || 'en0';

    // Calculate available IPs
    const suffixBits = 128 - bestPrefix;
    const availableIPs = suffixBits > 48 ? 'virtually unlimited' : Math.pow(2, suffixBits).toLocaleString();

    const info = {
      supported: true,
      fullAddress: bestAddress,
      prefix: prefixStr,
      prefixLength: bestPrefix,
      interface: this.interface,
      availableIPs,
      suffixBits,
    };

    // Save config
    await fs.mkdir(path.dirname(IPV6_CONFIG), { recursive: true });
    await fs.writeFile(IPV6_CONFIG, JSON.stringify(info, null, 2));

    return info;
  }

  // =============================
  // ADDRESS GENERATION
  // =============================

  /**
   * Generate a unique IPv6 address for an account
   * Uses account ID as seed for deterministic but unique suffix
   */
  generateAddress(accountId) {
    if (!this.prefix) throw new Error('IPv6 prefix not detected. Run detect() first.');

    // Generate deterministic suffix from account ID
    const hash = crypto.createHash('sha256').update(accountId).digest('hex');

    // Build suffix based on prefix length
    const suffixGroups = Math.floor((128 - this.prefixLength) / 16);
    const suffixParts = [];

    for (let i = 0; i < suffixGroups; i++) {
      suffixParts.push(hash.slice(i * 4, i * 4 + 4));
    }

    // Combine prefix + suffix
    const prefixParts = this.prefix.split(':').filter(Boolean);
    const fullParts = [...prefixParts];

    while (fullParts.length + suffixParts.length < 8) {
      fullParts.push('0000');
    }

    const address = [...fullParts, ...suffixParts].slice(0, 8).join(':');
    return address;
  }

  // =============================
  // ADDRESS BINDING (macOS)
  // =============================

  /**
   * Bind an IPv6 address to the network interface
   * Requires: sudo privileges (one-time setup)
   */
  async bindAddress(address) {
    const iface = this.interface || 'en0';

    // Check if already bound
    const check = await execCommand(`ifconfig ${iface} | grep "${address}"`);
    if (check.stdout.includes(address)) {
      return { bound: true, address, already: true };
    }

    // Add IPv6 alias
    const result = await execCommand(
      `sudo ifconfig ${iface} inet6 ${address} prefixlen ${this.prefixLength} alias`
    );

    if (result.exitCode !== 0) {
      throw new Error(`Failed to bind ${address}: ${result.stderr}`);
    }

    return { bound: true, address };
  }

  /**
   * Remove an IPv6 address from the interface
   */
  async unbindAddress(address) {
    const iface = this.interface || 'en0';
    await execCommand(`sudo ifconfig ${iface} inet6 ${address} -alias 2>/dev/null || true`);
    return { unbound: true, address };
  }

  // =============================
  // SOCKS5 PROXY PER ADDRESS
  // =============================

  /**
   * Start a minimal SOCKS5 proxy bound to a specific IPv6 address.
   * Each account gets its own proxy port, bound to its unique IPv6.
   *
   * This is a simple SOCKS5 implementation that binds outgoing
   * connections to the specified local IPv6 address.
   */
  async startProxy(accountId, localPort) {
    if (!this.prefix) {
      // Try to load saved config
      try {
        const config = JSON.parse(await fs.readFile(IPV6_CONFIG, 'utf-8'));
        this.prefix = config.prefix;
        this.prefixLength = config.prefixLength;
        this.interface = config.interface;
      } catch {
        throw new Error('IPv6 not configured. Run detect() first.');
      }
    }

    const address = this.generateAddress(accountId);

    // Bind the address
    await this.bindAddress(address);

    // Start SOCKS5 proxy using ssh to self with bind address
    // This is simpler and more reliable than a custom SOCKS5 implementation
    const { spawn } = require('child_process');

    // Use a tiny Node.js SOCKS5 server
    const proxyScript = `
      const net = require('net');
      const BIND_ADDR = '${address}';
      const PORT = ${localPort};

      const server = net.createServer((client) => {
        let stage = 0;

        client.once('data', (data) => {
          // SOCKS5 greeting
          if (data[0] !== 0x05) { client.destroy(); return; }
          client.write(Buffer.from([0x05, 0x00])); // No auth
          stage = 1;

          client.once('data', (data) => {
            if (data[0] !== 0x05 || data[1] !== 0x01) { client.destroy(); return; }

            const addrType = data[3];
            let host, port;

            if (addrType === 0x01) { // IPv4
              host = data.slice(4, 8).join('.');
              port = data.readUInt16BE(8);
            } else if (addrType === 0x03) { // Domain
              const len = data[4];
              host = data.slice(5, 5 + len).toString();
              port = data.readUInt16BE(5 + len);
            } else if (addrType === 0x04) { // IPv6
              const parts = [];
              for (let i = 4; i < 20; i += 2) parts.push(data.readUInt16BE(i).toString(16));
              host = parts.join(':');
              port = data.readUInt16BE(20);
            } else {
              client.destroy(); return;
            }

            // Connect to target, binding to our IPv6 address
            const remote = net.createConnection({
              host,
              port,
              localAddress: BIND_ADDR,
              family: 6,
            });

            remote.on('connect', () => {
              const resp = Buffer.alloc(10);
              resp[0] = 0x05; resp[1] = 0x00; resp[2] = 0x00; resp[3] = 0x01;
              client.write(resp);
              client.pipe(remote);
              remote.pipe(client);
            });

            remote.on('error', () => {
              const resp = Buffer.alloc(10);
              resp[0] = 0x05; resp[1] = 0x05; resp[2] = 0x00; resp[3] = 0x01;
              try { client.write(resp); } catch {}
              client.destroy();
            });
          });
        });

        client.on('error', () => {});
      });

      server.listen(PORT, '127.0.0.1', () => {
        console.log('SOCKS5 proxy on :' + PORT + ' -> ' + BIND_ADDR);
      });
    `;

    const child = spawn('node', ['-e', proxyScript], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    // Save reference
    this.socksServers.set(accountId, { child, port: localPort, address });
    this.addresses.set(accountId, {
      address,
      port: localPort,
      server: `socks5://127.0.0.1:${localPort}`,
    });

    // Wait for server to start
    await new Promise(r => setTimeout(r, 500));

    return {
      accountId,
      ipv6Address: address,
      localPort,
      proxyServer: `socks5://127.0.0.1:${localPort}`,
    };
  }

  /**
   * Stop a proxy for an account
   */
  async stopProxy(accountId) {
    const entry = this.socksServers.get(accountId);
    if (entry) {
      try { entry.child.kill('SIGTERM'); } catch {}
      this.socksServers.delete(accountId);
    }

    const addrEntry = this.addresses.get(accountId);
    if (addrEntry) {
      await this.unbindAddress(addrEntry.address);
      this.addresses.delete(accountId);
    }

    return { stopped: true, accountId };
  }

  /**
   * Set up IPv6 proxies for multiple accounts at once
   */
  async setupBatch(accountIds) {
    const results = [];
    let port = 11800; // Different range from SSH tunnels

    for (const accountId of accountIds) {
      try {
        const result = await this.startProxy(accountId, port);
        results.push(result);
        port++;
      } catch (err) {
        results.push({ accountId, error: err.message });
      }
    }

    return results;
  }

  /**
   * Stop all proxies
   */
  async stopAll() {
    for (const accountId of this.socksServers.keys()) {
      await this.stopProxy(accountId);
    }
  }

  /**
   * Get status
   */
  status() {
    const proxies = [];
    for (const [accountId, info] of this.addresses) {
      const server = this.socksServers.get(accountId);
      proxies.push({
        accountId,
        ipv6Address: info.address,
        localPort: info.port,
        running: !!server,
      });
    }

    return {
      prefix: this.prefix,
      prefixLength: this.prefixLength,
      interface: this.interface,
      activeProxies: proxies.length,
      proxies,
    };
  }
}

// Singleton
const ipv6Rotator = new IPv6Rotator();
module.exports = ipv6Rotator;
