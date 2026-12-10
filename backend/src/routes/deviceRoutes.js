const express = require('express');
const router = express.Router();
const { registerDevice } = require('../controllers/deviceController');
const { rateLimit } = require('../middleware/rateLimit');

// Demo provisioning: issues a token once. Rate-limited to stop brute force.
router.post(
  '/devices/register',
  rateLimit({ scope: 'device-register', max: 10, windowMs: 60_000 }),
  registerDevice,
);

module.exports = router;
