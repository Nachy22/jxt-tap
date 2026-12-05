const pool = require('../db');

const EVENT_TYPES = ['tap', 'cash_fare', 'full', 'seats_available', 'incident'];
const INCIDENT_SUBTYPES = ['accident', 'jam', 'roadblock', 'police_check'];
const isNum = v => typeof v === 'number' && !Number.isNaN(v);

// POST /api/v1/pings — batch of GPS points from driver app or simulator
const recordPings = async (req, res) => {
  const { pings } = req.body;
  if (!Array.isArray(pings) || pings.length === 0) {
    return res.status(400).json({ error: 'pings must be a non-empty array' });
  }
  const bad = pings.find(p => !p.vehicleId || !p.routeId || !isNum(p.lat) || !isNum(p.lng) || !p.timestamp);
  if (bad) {
    return res.status(400).json({ error: 'each ping needs vehicleId, routeId, lat, lng and timestamp' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const p of pings) {
      await client.query(
        `INSERT INTO location_pings (vehicle_id, route_id, geom, speed_kmh, recorded_at, source)
         VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5, $6, $7)`,
        [p.vehicleId, p.routeId, p.lng, p.lat, isNum(p.speedKmh) ? p.speedKmh : null,
         p.timestamp, p.source === 'sim' ? 'sim' : 'device'],
      );
    }
    await client.query('COMMIT');
    return res.status(202).json({ accepted: pings.length });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Failed to record pings:', err);
    return res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
};

// POST /api/v1/events — taps, cash fares, full/seats, incident reports
const recordEvents = async (req, res) => {
  const { events } = req.body;
  if (!Array.isArray(events) || events.length === 0) {
    return res.status(400).json({ error: 'events must be a non-empty array' });
  }
  for (const e of events) {
    if (!e.vehicleId || !e.routeId || !e.timestamp || !EVENT_TYPES.includes(e.type)) {
      return res.status(400).json({ error: 'each event needs vehicleId, routeId, timestamp and a valid type' });
    }
    if (e.type === 'incident' && !INCIDENT_SUBTYPES.includes(e.subtype)) {
      return res.status(400).json({ error: 'incident events need a subtype: accident, jam, roadblock or police_check' });
    }
    if ((e.type === 'tap' || e.type === 'cash_fare') && !e.stopId) {
      return res.status(400).json({ error: 'tap and cash_fare events need a stopId' });
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const e of events) {
      const hasPoint = isNum(e.lat) && isNum(e.lng);
      await client.query(
        `INSERT INTO trip_events (vehicle_id, route_id, type, subtype, stop_id, geom, recorded_at, source)
         VALUES ($1, $2, $3, $4, $5,
                 CASE WHEN $6::boolean THEN ST_SetSRID(ST_MakePoint($7::float8, $8::float8), 4326)::geography END,
                 $9, $10)`,
        [e.vehicleId, e.routeId, e.type, e.type === 'incident' ? e.subtype : null, e.stopId || null,
         hasPoint, hasPoint ? e.lng : null, hasPoint ? e.lat : null,
         e.timestamp, e.source === 'sim' ? 'sim' : 'device'],
      );
    }
    await client.query('COMMIT');
    return res.status(202).json({ accepted: events.length });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Failed to record events:', err);
    return res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
};

module.exports = { recordPings, recordEvents };