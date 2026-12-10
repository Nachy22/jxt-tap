const express = require('express');
const router = express.Router();
const { processTransaction } = require('../controllers/transactionController');
const { authenticateDevice } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');

// POST /transactions — process a fare payment. Token required unless DEMO_MODE.
router.post('/', authenticateDevice, rateLimit({ scope: 'transactions', max: 120 }), processTransaction);

module.exports = router;
