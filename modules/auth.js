const crypto = require('crypto');

// Generate a secure API token
function generateToken() {
  return 'capy_' + crypto.randomBytes(32).toString('hex');
}

// Auth middleware - checks Bearer token
function authMiddleware(req, res, next) {
  const token = process.env.CAPY_BRIDGE_TOKEN;
  if (!token) {
    return res.status(500).json({ error: 'Server token not configured' });
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header' });
  }

  const provided = authHeader.slice(7);
  // Timing-safe comparison
  if (!crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(token))) {
    return res.status(403).json({ error: 'Invalid token' });
  }

  next();
}

// Auth for WebSocket connections (token in query param)
function authWebSocket(req) {
  const token = process.env.CAPY_BRIDGE_TOKEN;
  if (!token) return false;

  const url = new URL(req.url, `http://${req.headers.host}`);
  const provided = url.searchParams.get('token');
  if (!provided) return false;

  try {
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(token));
  } catch {
    return false;
  }
}

module.exports = { generateToken, authMiddleware, authWebSocket };
