const express = require('express');
const router = express.Router();
const { recordPings, recordEvents } = require('../controllers/telemetryController');

router.post('/pings', recordPings);
router.post('/events', recordEvents);

module.exports = router;