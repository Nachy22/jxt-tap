const express = require('express');
const router = express.Router();
const { getSmsLog, applyReceipt } = require('../services/sms');
const { rateLimit } = require('../middleware/rateLimit');
const { demoMode } = require('../middleware/auth');

const getSmsLogHandler = async (req, res) => {
  try {
    const messages = await getSmsLog(req.query.limit);
    return res.json({ messages });
  } catch (err) {
    console.error('Failed to read SMS log:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

const webhookHandler = async (req, res) => {
  try {
    if (!demoMode()) {
      const secret = process.env.SMS_WEBHOOK_SECRET;
      if (!secret) return res.status(401).json({ error: 'SMS webhook secret is not configured' });
      if (req.get('x-webhook-secret') !== secret) return res.status(401).json({ error: 'Invalid webhook secret' });
    }

    const body = req.body || {};
    const providerMessageId = body.providerMessageId || body.messageId || body.message_id || body.sid || body.id;
    const status = body.status;
    const result = await applyReceipt({
      providerMessageId,
      status,
      timestamp: body.timestamp || body.occurredAt,
      error: body.error || body.errorMessage,
      receipt: body.receipt || body,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    const code = err.statusCode || 500;
    if (code === 500) console.error('SMS webhook failed:', err);
    return res.status(code).json({ error: err.message || 'Internal server error' });
  }
};

router.get('/sms/log', getSmsLogHandler);
router.post('/sms/webhook', rateLimit({ scope: 'sms-webhook', max: 240 }), webhookHandler);

module.exports = router;
