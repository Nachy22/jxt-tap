const express = require('express');
const router = express.Router();
const { recordPings, recordEvents } = require('../controllers/telemetryController');
const {
  getRoutes,
  getSegmentsStatus,
  getVehicles,
  getAlerts,
  getBusyStops,
  getPeakHours,
} = require('../controllers/mobilityController');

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
