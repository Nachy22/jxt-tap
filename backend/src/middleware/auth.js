const crypto = require('crypto');
const pool = require('../db');

// DEMO_MODE keeps the simulator, dashboard and local demos working without
// tokens. Set DEMO_MODE=false in production to require a device token.
function demoMode() {
  const value = process.env.DEMO_MODE;
  return value === undefined ? true : String(value).toLowerCase() !== 'false';
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function bearerToken(req) {
  const header = req.get('authorization') || '';
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
}

// Attaches req.device when a valid token is sent. Outside demo mode a missing
// or invalid token is rejected with 401.
const authenticateDevice = async (req, res, next) => {
  const token = bearerToken(req);
  const demo = demoMode();

  if (!token) {
    if (demo) return next();
    return res.status(401).json({ error: 'Device token required' });
  }

  try {
    const result = await pool.query(
      `SELECT id, device_id, driver_id, vehicle_id
       FROM devices WHERE token_hash = $1`,
      [hashToken(token)],
    );

    if (result.rows.length === 0) {
      if (demo) return next();
      return res.status(401).json({ error: 'Invalid device token' });
    }

    req.device = result.rows[0];
    pool
      .query('UPDATE devices SET last_seen_at = now() WHERE id = $1', [req.device.id])
      .catch(() => {});
    return next();
  } catch (err) {
    console.error('Device authentication failed:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Same lookup, but always requires a token (used for device self-service,
// where we need to know which device is asking).
const requireDevice = async (req, res, next) => {
  const token = bearerToken(req);
  if (!token) return res.status(401).json({ error: 'Device token required' });

  try {
    const result = await pool.query(
      `SELECT id, device_id, driver_id, vehicle_id
       FROM devices WHERE token_hash = $1`,
      [hashToken(token)],
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid device token' });
    }
    req.device = result.rows[0];
    return next();
  } catch (err) {
    console.error('Device authentication failed:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

module.exports = { authenticateDevice, requireDevice, demoMode, hashToken };
