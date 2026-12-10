const crypto = require('crypto');
const pool = require('../db');
const { hashToken } = require('../middleware/auth');

const PHONE_PATTERN = /^\+?[0-9][0-9\s\-()]{5,}$/;

// POST /api/v1/devices/register — issue a per-device token tied to a driver,
// vehicle, and (with consent) a conductor phone number for SMS alerts.
// This is demo provisioning: there is no owner/admin login yet.
const registerDevice = async (req, res) => {
  const { driverId, vehicleId, conductorPhone, smsConsent } = req.body || {};

  if (!driverId || !vehicleId) {
    return res.status(400).json({ error: 'driverId and vehicleId are required' });
  }

  const phone = typeof conductorPhone === 'string' ? conductorPhone.trim() : '';
  const consent = smsConsent === true;

  if (consent && !phone) {
    return res.status(400).json({ error: 'conductorPhone is required when smsConsent is true' });
  }
  if (phone && !PHONE_PATTERN.test(phone)) {
    return res.status(400).json({ error: 'conductorPhone is not a valid phone number' });
  }

  try {
    const driver = await pool.query('SELECT id FROM drivers WHERE id = $1', [driverId]);
    if (driver.rows.length === 0) {
      return res.status(404).json({ error: 'Driver not found' });
    }

    const vehicle = await pool.query(
      'SELECT plate_number FROM vehicles WHERE plate_number = $1 AND driver_id = $2',
      [String(vehicleId), driverId],
    );
    if (vehicle.rows.length === 0) {
      return res.status(404).json({ error: 'Vehicle not found for this driver' });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const deviceId = crypto.randomUUID();

    const result = await pool.query(
      `INSERT INTO devices
         (device_id, driver_id, vehicle_id, token_hash, conductor_phone, sms_consent, consent_recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, device_id, driver_id, vehicle_id, created_at`,
      [
        deviceId,
        driverId,
        vehicle.rows[0].plate_number,
        hashToken(token),
        consent ? phone : null,
        consent,
        consent ? new Date().toISOString() : null,
      ],
    );

    // The plain token is shown once and never stored.
    return res.status(201).json({
      deviceId: result.rows[0].device_id,
      driverId: result.rows[0].driver_id,
      vehicleId: result.rows[0].vehicle_id,
      token,
      createdAt: result.rows[0].created_at,
    });
  } catch (err) {
    console.error('Failed to register device:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

module.exports = { registerDevice };
