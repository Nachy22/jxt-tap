const express = require('express');
const router = express.Router();
const occupancy = require('../services/occupancy');
const vehicles = require('../services/vehicles');
const pool = require('../db');
const { authenticateDevice } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');

function stopCode(routeCode, seq) {
  return `${routeCode}-S${String(seq || '').padStart(2, '0')}`;
}

router.get('/vehicles/:id/occupancy', async (req, res) => {
  try {
    return res.json(await occupancy.getOccupancy(req.params.id));
  } catch (err) {
    console.error('Failed to read occupancy:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.post(
  '/vehicles/:id/occupancy/override',
  authenticateDevice,
  rateLimit({ scope: 'occupancy-override', max: 60 }),
  async (req, res) => {
    try {
      const { state } = req.body || {};
      return res.json(await occupancy.applyManualOverride(req.params.id, state));
    } catch (err) {
      const code = err.statusCode || 500;
      if (code === 500) console.error('Failed to apply occupancy override:', err);
      return res.status(code).json({ error: err.message || 'Internal server error' });
    }
  },
);

router.post(
  '/vehicles/:id/shift',
  authenticateDevice,
  rateLimit({ scope: 'shift-toggle', max: 30 }),
  (req, res) => {
    const active = req.body?.active === true;
    vehicles.setShift(req.params.id, active);
    return res.json({ success: true, vehicleId: req.params.id, active });
  },
);

router.post(
  '/occupancy/cash',
  authenticateDevice,
  rateLimit({ scope: 'occupancy-cash', max: 120 }),
  async (req, res) => {
    try {
      const {
        vehicleId,
        routeId,
        fromStopId,
        toStopId,
      } = req.body || {};

      if (!vehicleId || !routeId || !fromStopId || !toStopId) {
        return res.status(400).json({ error: 'vehicleId, routeId, fromStopId and toStopId are required' });
      }

      const routeCode = `R${Number(routeId)}`;
      const stopResult = await pool.query(
        `SELECT id, sequence_order FROM stops WHERE id = ANY($1::int[])`,
        [[Number(fromStopId), Number(toStopId)]],
      );
      const from = stopResult.rows.find(row => Number(row.id) === Number(fromStopId));
      const to = stopResult.rows.find(row => Number(row.id) === Number(toStopId));
      if (!from || !to) return res.status(404).json({ error: 'Stop not found' });

      const boardStopId = stopCode(routeCode, from.sequence_order);
      const alightStopId = stopCode(routeCode, to.sequence_order);

      await pool.query(
        `INSERT INTO trip_events (vehicle_id, route_id, type, stop_id, recorded_at, source)
         VALUES ($1, $2, 'cash_fare', $3, NOW(), 'device')`,
        [vehicleId, routeCode, boardStopId],
      );

      const result = await occupancy.addCashFare({
        vehicleId,
        routeId: routeCode,
        boardStopId,
        alightStopId,
      });
      return res.status(202).json(result || { success: true });
    } catch (err) {
      console.error('Failed to record cash fare occupancy:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  },
);

router.post(
  '/vehicles/:id/occupancy/reset',
  authenticateDevice,
  rateLimit({ scope: 'occupancy-reset', max: 60 }),
  async (req, res) => {
    try {
      return res.json(await occupancy.reset(req.params.id));
    } catch (err) {
      console.error('Failed to reset occupancy:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  },
);

module.exports = router;
