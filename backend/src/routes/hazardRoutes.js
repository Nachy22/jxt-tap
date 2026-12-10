const express = require('express');
const router = express.Router();
const hazards = require('../services/hazards');
const vehicles = require('../services/vehicles');
const { authenticateDevice } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');

router.get('/vehicles/:id/route-segment', (req, res) => {
  const vehicle = vehicles.getVehicle(req.params.id);
  return res.json({
    route_segment_id: vehicle?.currentSegmentId || null,
    route_id: vehicle?.routeId || null,
  });
});

router.post(
  '/hazards',
  authenticateDevice,
  rateLimit({ scope: 'hazards', max: 60 }),
  async (req, res) => {
    try {
      const result = await hazards.createHazard(req.body || {});
      return res.status(result.duplicate ? 200 : 201).json(result.hazard);
    } catch (err) {
      const code = err.statusCode || 500;
      if (code === 500) console.error('Failed to create hazard:', err);
      return res.status(code).json({ error: err.message || 'Internal server error' });
    }
  },
);

router.post(
  '/hazards/:id/confirm',
  authenticateDevice,
  rateLimit({ scope: 'hazard-confirms', max: 60 }),
  async (req, res) => {
    try {
      const result = await hazards.confirmHazard(req.params.id, req.body || {});
      return res.json(result.hazard);
    } catch (err) {
      const code = err.statusCode || 500;
      if (code === 500) console.error('Failed to confirm hazard:', err);
      return res.status(code).json({ error: err.message || 'Internal server error' });
    }
  },
);

router.get('/hazards', async (req, res) => {
  try {
    const includeCleared = req.query.includeCleared !== 'false' && req.query.include_cleared !== 'false';
    const routeId = req.query.routeId || req.query.route_id || null;
    return res.json({ hazards: await hazards.listHazards({ includeCleared, routeId }) });
  } catch (err) {
    console.error('Failed to list hazards:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.post(
  '/telemetry/roughness',
  authenticateDevice,
  rateLimit({ scope: 'roughness', max: 60 }),
  async (req, res) => {
    try {
      const body = req.body || {};
      const events = body.events || body.roughness || body.spikes || (Array.isArray(body) ? body : []);
      if (events.length === 0) return res.status(400).json({ error: 'events must be a non-empty array' });
      if (events.length > 500) return res.status(413).json({ error: 'at most 500 roughness events per batch' });
      return res.status(202).json(await hazards.ingestRoughness(events));
    } catch (err) {
      const code = err.statusCode || 500;
      if (code === 500) console.error('Failed to ingest roughness:', err);
      return res.status(code).json({ error: err.message || 'Internal server error' });
    }
  },
);

module.exports = router;
