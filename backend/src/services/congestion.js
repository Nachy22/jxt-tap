// JxtTap 2.0: congestion detection (API_CONTRACT.md section 4)
//
// Every few seconds: take recent GPS pings, work out which segment each is on,
// average the speed per segment, and compare it with the route's normal speed.
//   free       >= 70% of normal
//   slow       40-70% of normal
//   congested  < 40% of normal
//   unknown    fewer than MIN_VEHICLES different buses on the segment
// When a segment's status changes it is pushed to dashboards, and a newly
// congested segment also creates an alert.
const pool = require('../db');
const network = require('./network');
const realtime = require('../realtime');
const { createAlert } = require('./alerts');

const WINDOW_MINUTES = Number(process.env.CONGESTION_WINDOW_MINUTES || 2);
const RECOMPUTE_EVERY_MS = Number(process.env.CONGESTION_RECOMPUTE_MS || 15000);
const MIN_VEHICLES = 2;
const FREE_RATIO = 0.7;
const SLOW_RATIO = 0.4;
const ALERT_COOLDOWN_MS = 10 * 60 * 1000; // at most one congestion alert per segment every 10 min

let latest = new Map(); // segmentId -> segment status object
let updatedAt = null;
const lastAlertAt = new Map(); // segmentId -> time of last congestion alert
let timer = null;

function classify(avgSpeedKmh, normalSpeedKmh) {
  const ratio = avgSpeedKmh / normalSpeedKmh;
  if (ratio >= FREE_RATIO) return 'free';
  if (ratio >= SLOW_RATIO) return 'slow';
  return 'congested';
}

async function recompute() {
  const result = await pool.query(
    `SELECT vehicle_id, route_id, speed_kmh,
            ST_Y(geom::geometry) AS lat, ST_X(geom::geometry) AS lng
     FROM location_pings
     WHERE recorded_at > NOW() - make_interval(mins => $1)
       AND speed_kmh IS NOT NULL`,
    [WINDOW_MINUTES],
  );

  // Group pings by segment
  const buckets = new Map(); // segmentId -> { speeds: [], vehicles: Set }
  for (const row of result.rows) {
    const segment = network.locateSegment(row.route_id, row.lat, row.lng);
    if (!segment) continue;
    if (!buckets.has(segment.segmentId)) {
      buckets.set(segment.segmentId, { speeds: [], vehicles: new Set() });
    }
    const b = buckets.get(segment.segmentId);
    b.speeds.push(Number(row.speed_kmh));
    b.vehicles.add(row.vehicle_id);
  }

  const next = new Map();
  for (const segment of network.getSegments()) {
    const b = buckets.get(segment.segmentId);
    const vehicleCount = b ? b.vehicles.size : 0;
    let avgSpeedKmh = null;
    let status = 'unknown';
    if (b && b.speeds.length > 0) {
      avgSpeedKmh = Number((b.speeds.reduce((a, s) => a + s, 0) / b.speeds.length).toFixed(1));
      if (vehicleCount >= MIN_VEHICLES) status = classify(avgSpeedKmh, segment.normalSpeedKmh);
    }
    next.set(segment.segmentId, {
      segmentId: segment.segmentId,
      routeId: segment.routeId,
      avgSpeedKmh,
      normalSpeedKmh: segment.normalSpeedKmh,
      status,
      vehicleCount,
    });
  }

  // Push changes and raise alerts for newly congested segments
  for (const seg of next.values()) {
    const prev = latest.get(seg.segmentId);
    if (!prev || prev.status !== seg.status || prev.vehicleCount !== seg.vehicleCount) {
      realtime.toDashboards('segment:status', seg);
    }
    const becameCongested = seg.status === 'congested' && prev?.status !== 'congested';
    const lastAlert = lastAlertAt.get(seg.segmentId) || 0;
    if (becameCongested && Date.now() - lastAlert > ALERT_COOLDOWN_MS) {
      lastAlertAt.set(seg.segmentId, Date.now());
      const s = network.getSegment(seg.segmentId);
      await createAlert({
        kind: 'congestion',
        routeId: seg.routeId,
        segmentId: seg.segmentId,
        lat: s.toStop.lat,
        lng: s.toStop.lng,
        message: `Heavy traffic between ${s.fromStop.name} and ${s.toStop.name} (avg ${seg.avgSpeedKmh} km/h, normal ${seg.normalSpeedKmh} km/h)`,
      }).catch(err => console.error('Failed to create congestion alert:', err));
    }
  }

  latest = next;
  updatedAt = new Date().toISOString();
}

function start() {
  const run = () => recompute().catch(err => console.error('Congestion check failed:', err.message));
  run();
  timer = setInterval(run, RECOMPUTE_EVERY_MS);
  console.log(
    `Congestion detection running every ${RECOMPUTE_EVERY_MS / 1000}s over the last ${WINDOW_MINUTES} min`,
  );
}

function stop() {
  if (timer) clearInterval(timer);
}

module.exports = {
  start,
  stop,
  recompute,
  getStatus: () => ({ updatedAt, segments: Array.from(latest.values()) }),
};
