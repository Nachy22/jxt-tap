const express = require('express');
const router = express.Router();
const visibility = require('../services/visibility');
const occupancy = require('../services/occupancy');
const { rateLimit } = require('../middleware/rateLimit');

const PUBLIC_CACHE_TTL_MS = Number(process.env.PUBLIC_CACHE_TTL_MS || 10_000);
const PUBLIC_RATE_LIMIT_MAX = Number(process.env.PUBLIC_RATE_LIMIT_MAX || 120);
const PUBLIC_RATE_LIMIT_WINDOW_MS = Number(process.env.PUBLIC_RATE_LIMIT_WINDOW_MS || 60_000);
const publicCache = new Map();

function cacheGet(key) {
  const entry = publicCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    publicCache.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(key, value) {
  publicCache.set(key, { value, expiresAt: Date.now() + PUBLIC_CACHE_TTL_MS });
}

router.get(
  '/public/routes/:id/vehicles',
  rateLimit({ scope: 'public-route-vehicles', max: PUBLIC_RATE_LIMIT_MAX, windowMs: PUBLIC_RATE_LIMIT_WINDOW_MS }),
  async (req, res) => {
    try {
      const routeId = req.params.id;
      const stopSeq = req.query.stop_seq ?? req.query.stopSeq ?? null;
      const direction = req.query.direction === 'reverse' ? 'reverse' : 'forward';
      const key = `${routeId}|${stopSeq ?? ''}|${direction}`;
      const cached = cacheGet(key);
      res.set('Cache-Control', `public, max-age=${Math.floor(PUBLIC_CACHE_TTL_MS / 1000)}`);
      if (cached) {
        res.set('X-Cache', 'HIT');
        return res.json(cached);
      }

      const occupancyRows = await occupancy.getAllOccupancy();
      const payload = visibility.publicVehiclesForRoute(routeId, { stopSeq, direction }, occupancyRows);
      cacheSet(key, payload);
      res.set('X-Cache', 'MISS');
      return res.json(payload);
    } catch (err) {
      console.error('Failed to read public vehicles:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  },
);

router.get('/vehicles/:id/neighbors', async (req, res) => {
  try {
    const vehicleId = req.params.id;
    const occupancyRows = await occupancy.getAllOccupancy();
    const payload = await visibility.enrichNeighbors(vehicleId, visibility.neighborsForVehicle(vehicleId), occupancyRows);
    return res.json(payload);
  } catch (err) {
    console.error('Failed to read vehicle neighbors:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
module.exports.publicCache = publicCache;
module.exports.PUBLIC_CACHE_TTL_MS = PUBLIC_CACHE_TTL_MS;
