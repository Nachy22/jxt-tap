const pool = require('../db');
const network = require('../services/network');
const vehicles = require('../services/vehicles');
const occupancy = require('../services/occupancy');
const { createAlert } = require('../services/alerts');

const EVENT_TYPES = ['tap', 'cash_fare', 'full', 'seats_available', 'incident'];
const INCIDENT_SUBTYPES = ['accident', 'jam', 'roadblock', 'police_check'];
const INCIDENT_LABELS = {
  accident: 'Accident',
  jam: 'Traffic jam',
  roadblock: 'Roadblock',
  police_check: 'Police check',
};
const FULL_ALERT_COOLDOWN_MS = 10 * 60 * 1000; // at most one "full" alert per stop every 10 min
const lastFullAlertAt = new Map(); // stopId -> time

const MAX_PINGS_PER_BATCH = 500;
const MAX_EVENTS_PER_BATCH = 200;

const isNum = v => typeof v === 'number' && !Number.isNaN(v);
const sourceOf = item => (item.source === 'sim' ? 'sim' : 'device');

function nextStopId(routeId, stopId) {
  const stops = network.getRoute(routeId)?.stops || [];
  const idx = stops.findIndex(stop => stop.stopId === stopId);
  if (idx < 0) return stops[0]?.stopId || null;
  return stops[Math.min(idx + 1, stops.length - 1)]?.stopId || null;
}

// A device token is tied to one vehicle; it may not report for another one.
const deviceOwnsAll = (req, items) =>
  !req.device ||
  items.every(item => (item.vehicleId || item.vehicle_id) === req.device.vehicle_id);

// POST /api/v1/pings — batch of GPS points from driver app or simulator
const recordPings = async (req, res) => {
  const { pings } = req.body;
  if (!Array.isArray(pings) || pings.length === 0) {
    return res.status(400).json({ error: 'pings must be a non-empty array' });
  }
  if (pings.length > MAX_PINGS_PER_BATCH) {
    return res.status(413).json({ error: `at most ${MAX_PINGS_PER_BATCH} pings per batch` });
  }
  const bad = pings.find(
    p => !(p.vehicleId || p.vehicle_id) || !(p.routeId || p.route_id) || !isNum(p.lat) || !isNum(p.lng) || !p.timestamp,
  );
  if (bad) {
    return res.status(400).json({ error: 'each ping needs vehicleId, routeId, lat, lng and timestamp' });
  }
  if (!deviceOwnsAll(req, pings)) {
    return res.status(403).json({ error: 'Device is not allowed to report for this vehicle' });
  }

  try {
    // One query for the whole batch (much faster than one query per ping).
    // ping_id makes offline re-sends idempotent: duplicates are ignored.
    await pool.query(
      `INSERT INTO location_pings
         (ping_id, vehicle_id, route_id, geom, speed_kmh, heading, accuracy, recorded_at, source)
       SELECT pid, v, r, ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography, s, h, a, t, src
       FROM UNNEST($1::text[], $2::text[], $3::text[], $4::float8[], $5::float8[],
                   $6::real[], $7::real[], $8::real[], $9::timestamptz[], $10::text[])
            AS x(pid, v, r, lng, lat, s, h, a, t, src)
       ON CONFLICT (ping_id) DO NOTHING`,
      [
        pings.map(p => (p.ping_id ? String(p.ping_id) : p.pingId ? String(p.pingId) : p.clientId ? String(p.clientId) : null)),
        pings.map(p => p.vehicleId || p.vehicle_id),
        pings.map(p => p.routeId || p.route_id),
        pings.map(p => p.lng),
        pings.map(p => p.lat),
        pings.map(p => (isNum(p.speedKmh) ? p.speedKmh : isNum(p.speed) ? p.speed : null)),
        pings.map(p => (isNum(p.heading) ? p.heading : null)),
        pings.map(p => (isNum(p.accuracy) ? p.accuracy : null)),
        pings.map(p => p.timestamp),
        pings.map(sourceOf),
      ],
    );
  } catch (err) {
    console.error('Failed to record pings:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }

  // Live update: latest position of each bus in this batch
  const latestByVehicle = new Map();
  for (const p of pings) {
    const vehicleId = p.vehicleId || p.vehicle_id;
    const routeId = p.routeId || p.route_id;
    const prev = latestByVehicle.get(vehicleId);
    if (!prev || Date.parse(p.timestamp) >= Date.parse(prev.timestamp)) {
      latestByVehicle.set(vehicleId, {
        ...p,
        vehicleId,
        routeId,
        speedKmh: isNum(p.speedKmh) ? p.speedKmh : isNum(p.speed) ? p.speed : p.speedKmh,
      });
    }
  }
  for (const p of latestByVehicle.values()) vehicles.updatePosition(p);

  const orderedPings = [...pings].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  for (const p of orderedPings) {
    try {
      await occupancy.processPing(p);
    } catch (err) {
      console.error('Failed to update occupancy:', err);
    }
  }

  return res.status(202).json({ accepted: pings.length });
};

// POST /api/v1/events — taps, cash fares, full/seats, incident reports
const recordEvents = async (req, res) => {
  const { events } = req.body;
  if (!Array.isArray(events) || events.length === 0) {
    return res.status(400).json({ error: 'events must be a non-empty array' });
  }
  if (events.length > MAX_EVENTS_PER_BATCH) {
    return res.status(413).json({ error: `at most ${MAX_EVENTS_PER_BATCH} events per batch` });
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
  if (!deviceOwnsAll(req, events)) {
    return res.status(403).json({ error: 'Device is not allowed to report for this vehicle' });
  }

  try {
    // One query for the whole batch
    await pool.query(
      `INSERT INTO trip_events (vehicle_id, route_id, type, subtype, stop_id, geom, recorded_at, source)
       SELECT v, r, ty, st, stop,
              CASE WHEN lng IS NOT NULL AND lat IS NOT NULL
                   THEN ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography END,
              t, src
       FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
                   $6::float8[], $7::float8[], $8::timestamptz[], $9::text[])
            AS x(v, r, ty, st, stop, lng, lat, t, src)`,
      [
        events.map(e => e.vehicleId),
        events.map(e => e.routeId),
        events.map(e => e.type),
        events.map(e => (e.type === 'incident' ? e.subtype : null)),
        events.map(e => e.stopId || null),
        events.map(e => (isNum(e.lat) && isNum(e.lng) ? e.lng : null)),
        events.map(e => (isNum(e.lat) && isNum(e.lng) ? e.lat : null)),
        events.map(e => e.timestamp),
        events.map(sourceOf),
      ],
    );
  } catch (err) {
    console.error('Failed to record events:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }

  // Live updates and alerts (saving already succeeded, so failures here are only logged)
  for (const e of events) {
    try {
      if (e.type === 'full' || e.type === 'seats_available') {
        vehicles.updateStatus(e.vehicleId || e.vehicle_id, e.type);
      }

      const vehicleId = e.vehicleId || e.vehicle_id;
      const routeId = e.routeId || e.route_id;
      if (e.stopId) vehicles.updateLastStop(vehicleId, routeId, e.stopId);
      if (e.type === 'full' && sourceOf(e) === 'sim') {
        await occupancy.applyManualOverride(vehicleId, 'full');
      }
      if (e.type === 'seats_available' && sourceOf(e) === 'sim') {
        await occupancy.applyManualOverride(vehicleId, 'seats');
      }

      if (e.type === 'cash_fare' || (e.type === 'tap' && sourceOf(e) === 'sim')) {
        const boardStopId = e.stopId;
        const alightStopId =
          e.alightStopId || e.alight_stop_id || e.toStopId || e.to_stop_id ||
          nextStopId(routeId, boardStopId);
        await occupancy.addLeg({
          vehicleId,
          routeId,
          boardStopId,
          alightStopId,
          kind: e.type === 'cash_fare' ? 'cash' : 'sim',
        });
      }

      if (e.type === 'incident') {
        const hasPoint = isNum(e.lat) && isNum(e.lng);
        const segment = hasPoint ? network.locateSegment(e.routeId, e.lat, e.lng) : null;
        const where = segment
          ? `between ${segment.fromStop.name} and ${segment.toStop.name}`
          : `on ${network.getRoute(e.routeId)?.name || e.routeId}`;
        await createAlert({
          kind: 'incident',
          subtype: e.subtype,
          routeId: e.routeId,
          segmentId: segment?.segmentId || null,
          lat: hasPoint ? e.lat : null,
          lng: hasPoint ? e.lng : null,
          message: `${INCIDENT_LABELS[e.subtype]} reported ${where}`,
        });
      }

      if (e.type === 'full' && e.stopId) {
        const last = lastFullAlertAt.get(e.stopId) || 0;
        if (Date.now() - last > FULL_ALERT_COOLDOWN_MS) {
          lastFullAlertAt.set(e.stopId, Date.now());
          const stop = network.getStop(e.stopId);
          await createAlert({
            kind: 'full',
            routeId: e.routeId,
            lat: stop?.lat ?? (isNum(e.lat) ? e.lat : null),
            lng: stop?.lng ?? (isNum(e.lng) ? e.lng : null),
            message: `Bus ${e.vehicleId} full at ${stop?.name || e.stopId}: passengers may be left waiting`,
          });
        }
      }
    } catch (err) {
      console.error('Failed to process live update for event:', err);
    }
  }

  return res.status(202).json({ accepted: events.length });
};

module.exports = { recordPings, recordEvents };
