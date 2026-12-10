const pool = require('../db');
const realtime = require('../realtime');

// Accepts "A-0012" (API contract) or plain "12".
function alertIdNumber(raw) {
  const digits = String(raw).replace(/[^0-9]/g, '');
  return digits ? Number(digits) : null;
}

function formatAlertId(id) {
  return `A-${String(id).padStart(4, '0')}`;
}

// POST /api/v1/alerts/:alertId/ack — acknowledge an alert from a device
const acknowledgeAlert = async (req, res) => {
  const alertId = alertIdNumber(req.params.alertId);
  if (!alertId) {
    return res.status(400).json({ error: 'Invalid alert id' });
  }

  const deviceId = req.device ? req.device.id : null;

  try {
    const exists = await pool.query('SELECT id FROM alerts WHERE id = $1', [alertId]);
    if (exists.rows.length === 0) {
      return res.status(404).json({ error: 'Alert not found' });
    }

    const result = await pool.query(
      `INSERT INTO alert_acks (alert_id, device_id)
       VALUES ($1, $2)
       ON CONFLICT (alert_id, device_id) DO NOTHING
       RETURNING id, alert_id, device_id, acked_at`,
      [alertId, deviceId],
    );

    // Insert returns nothing when this device already acknowledged it.
    const ack = result.rows[0] || null;
    if (ack) {
      realtime.toDashboards('alert:ack', {
        alertId: formatAlertId(alertId),
        deviceId: ack.device_id,
        timestamp: ack.acked_at,
      });
    }

    return res.json({
      success: true,
      alreadyAcknowledged: !ack,
      alertId: formatAlertId(alertId),
      acknowledgedAt: ack ? ack.acked_at : null,
    });
  } catch (err) {
    console.error('Failed to acknowledge alert:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

module.exports = { acknowledgeAlert };
