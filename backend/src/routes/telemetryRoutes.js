const express = require('express');
const router = express.Router();
const { recordPings, recordEvents } = require('../controllers/telemetryController');
const { acknowledgeAlert } = require('../controllers/alertController');
const {
  getRoutes,
  getSegmentsStatus,
  getVehicles,
  getAlerts,
  getBusyStops,
  getPeakHours,
} = require('../controllers/mobilityController');
const { authenticateDevice } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');

// Data coming in (driver app + simulator). Token required unless DEMO_MODE.
router.post('/pings', authenticateDevice, rateLimit({ scope: 'pings', max: 60 }), recordPings);
router.post('/events', authenticateDevice, rateLimit({ scope: 'events', max: 60 }), recordEvents);

// Alert acknowledgements (driver app). Token required unless DEMO_MODE.
router.post(
  '/alerts/:alertId/ack',
  authenticateDevice,
  rateLimit({ scope: 'acks', max: 30 }),
  acknowledgeAlert,
);

// Data coming in (driver app + simulator)
router.post('/pings', recordPings);
router.post('/events', recordEvents);

// Data going out (dashboard)
router.get('/routes', getRoutes);
router.get('/segments/status', getSegmentsStatus);
router.get('/vehicles', getVehicles);
router.get('/alerts', getAlerts);
router.get('/stats/busy-stops', getBusyStops);
router.get('/stats/peak-hours', getPeakHours);

module.exports = router;
