'use strict';
// module-loader.js -- Express-like shim for capy-bridge server
// Bridges raw http.createServer (server.js) and Express-style modules
const path = require('path');
const MODULES_DIR = path.join(__dirname, 'modules');

// Param routes (routes with :id, :name, etc.)
const paramRoutes = [];

// SSE handler reference (set by voice-assistant)
let overlayStreamHandler = null;

function createApp(routes, parseBody) {
  function wrapHandler(handler) {
    return async (req, res) => {
      // Parse body for POST if not done
      if (req.method === 'POST' && !req._bodyParsed) {
        try { req.body = await parseBody(req); }
        catch { req.body = {}; }
        req._bodyParsed = true;
      }
      // Parse query string
      if (!req.query) {
        const qIdx = req.url.indexOf('?');
        req.query = {};
        if (qIdx !== -1) {
          const sp = new URLSearchParams(req.url.slice(qIdx + 1));
          for (const [k, v] of sp) req.query[k] = v;
        }
      }
      // Add res.json()
      if (!res.json) {
        res.json = (data) => {
          const body = JSON.stringify(data);
          if (!res.headersSent) {
            res.writeHead(res.statusCode || 200, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
              'Access-Control-Allow-Headers': 'Authorization, Content-Type',
            });
          }
          res.end(body);
        };
      }
      // Add res.status()
      if (!res.status) {
        res.status = (code) => { res.statusCode = code; return res; };
      }
      await handler(req, res);
    };
  }

  function registerRoute(method, routePath, handler) {
    if (routePath.includes(':')) {
      const paramNames = [];
      const regexStr = routePath.replace(/:(\w+)/g, (_, name) => {
        paramNames.push(name);
        return '([^/]+)';
      });
      paramRoutes.push({
        method,
        regex: new RegExp('^' + regexStr + '$'),
        paramNames,
        handler: wrapHandler(handler),
      });
    } else {
      routes[method + ' ' + routePath] = wrapHandler(handler);
    }
  }

  return {
    get: (p, h) => registerRoute('GET', p, h),
    post: (p, h) => registerRoute('POST', p, h),
  };
}

function matchParamRoute(method, urlPath) {
  for (const route of paramRoutes) {
    if (route.method !== method) continue;
    const match = urlPath.match(route.regex);
    if (match) {
      const params = {};
      route.paramNames.forEach((name, i) => {
        params[name] = decodeURIComponent(match[i + 1]);
      });
      return { handler: route.handler, params };
    }
  }
  return null;
}

async function loadModules(routes, parseBody) {
  const app = createApp(routes, parseBody);
  const loaded = [];
  const failed = [];

  function tryLoad(name, fn) {
    try { fn(); loaded.push(name); console.log('  [+] ' + name); }
    catch (err) { failed.push(name); console.error('  [!] ' + name + ': ' + err.message); }
  }
  async function tryLoadAsync(name, fn) {
    try { await fn(); loaded.push(name); console.log('  [+] ' + name); }
    catch (err) { failed.push(name); console.error('  [!] ' + name + ': ' + err.message); }
  }

  console.log('\n  Loading modules...\n');

  // Tier 1: Core (no deps)
  tryLoad('memory', () => {
    require(path.join(MODULES_DIR, 'memory.js')).mountMemoryRoutes(app);
  });
  tryLoad('computer-use', () => {
    require(path.join(MODULES_DIR, 'computer-use.js')).mountComputerUseRoutes(app);
  });
  tryLoad('voice-assistant', () => {
    const va = require(path.join(MODULES_DIR, 'voice-assistant.js'));
    va.mountVoiceAssistantRoutes(app);
    overlayStreamHandler = va.handleOverlayStream;
  });
  tryLoad('call-agent', () => {
    require(path.join(MODULES_DIR, 'call-agent.js')).mountCallAgentRoutes(app);
  });
  tryLoad('meeting-notes', () => {
    require(path.join(MODULES_DIR, 'meeting-notes.js')).mountMeetingNotesRoutes(app);
  });
  tryLoad('meeting-proxy', () => {
    require(path.join(MODULES_DIR, 'meeting-proxy.js')).mountMeetingProxyRoutes(app);
  });
  tryLoad('mac-bridge', () => {
    require(path.join(MODULES_DIR, 'brain-macos-bridge.js')).mountMacBridgeRoutes(app);
  });
  tryLoad('xcode', () => {
    require(path.join(MODULES_DIR, 'xcode-automation.js')).mountXcodeRoutes(app);
  });
  tryLoad('macro-recorder', () => {
    require(path.join(MODULES_DIR, 'macro-recorder.js')).mountMacroRecorderRoutes(app);
  });
  tryLoad('heartbeat', () => {
    require(path.join(MODULES_DIR, 'brain-heartbeat.js')).mountHeartbeatRoutes(app);
  });

  // Tier 2: Brain (async init)
  let orchestrator = null;
  await tryLoadAsync('brain', async () => {
    const { initializeBrain } = require(path.join(MODULES_DIR, 'brain.js'));
    orchestrator = await initializeBrain(app);
  });

  // Tier 3: Brain extensions (depend on orchestrator)
  if (orchestrator) {
    await tryLoadAsync('scheduler', async () => {
      const m = require(path.join(MODULES_DIR, 'brain-scheduler.js'));
      // TaskScheduler expects (db, options) -- db with async exec/all/get/run
      // Wrap better-sqlite3 (sync) to provide the async interface
      const Database = require('better-sqlite3');
      const sqliteDb = new Database('/tmp/capy-scheduler.db');
      sqliteDb.pragma('journal_mode = WAL');
      const db = {
        exec: (sql) => Promise.resolve(sqliteDb.exec(sql)),
        all: (sql, params) => Promise.resolve(sqliteDb.prepare(sql).all(...(Array.isArray(params) ? params : params ? [params] : []))),
        get: (sql, params) => Promise.resolve(sqliteDb.prepare(sql).get(...(Array.isArray(params) ? params : params ? [params] : []))),
        run: (sql, params) => Promise.resolve(sqliteDb.prepare(sql).run(...(Array.isArray(params) ? params : params ? [params] : []))),
      };
      const scheduler = new m.TaskScheduler(db);
      await scheduler.init();
      m.mountSchedulerRoutes(app, scheduler);
    });
    tryLoad('tool-forge', () => {
      const m = require(path.join(MODULES_DIR, 'brain-tool-forge.js'));
      m.mountToolForgeRoutes(app, new m.ToolForge());
    });
    tryLoad('proactive-memory', () => {
      const m = require(path.join(MODULES_DIR, 'brain-proactive-memory.js'));
      m.mountProactiveMemoryRoutes(app, new m.ProactiveMemoryEngine());
    });
    tryLoad('agents', () => {
      const m = require(path.join(MODULES_DIR, 'brain-agents.js'));
      m.mountAgentRoutes(app, orchestrator.toolExecutor, []);
    });
  }

  console.log('\n  Modules: ' + loaded.length + ' loaded, ' + failed.length + ' failed');
  if (failed.length > 0) console.log('  Failed: ' + failed.join(', '));
  console.log('');
  return { loaded, failed };
}

function getOverlayStreamHandler() { return overlayStreamHandler; }

module.exports = { loadModules, matchParamRoute, getOverlayStreamHandler };
