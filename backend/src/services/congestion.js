// JxtTap congestion engine v2: historical baselines, dwell filtering,
// hysteresis, stale-data handling, sustained slowdowns and state history.
const pool = require('../db');
const network = require('./network');
const realtime = require('../realtime');
const { createAlert } = require('./alerts');
const { sendSmsAlertToRoute } = require('./sms');
const vehicles = require('./vehicles');

const WINDOW_MINUTES = Number(process.env.CONGESTION_WINDOW_MINUTES || 5);
const RECOMPUTE_EVERY_MS = Number(process.env.CONGESTION_RECOMPUTE_MS || 15000);
const MIN_VEHICLES = Number(process.env.CONGESTION_MIN_VEHICLES || 2);
const SUSTAINED_SLOWDOWN_MS = Number(process.env.CONGESTION_SUSTAINED_SLOWDOWN_MS || 5 * 60 * 1000);
const STOP_GEOFENCE_RADIUS_M = Number(process.env.CONGESTION_STOP_GEOFENCE_RADIUS_M || 35);
const BASELINE_DAYS = Number(process.env.CONGESTION_BASELINE_DAYS || 90);
const BASELINE_MIN_SAMPLES = Number(process.env.CONGESTION_BASELINE_MIN_SAMPLES || 5);
const HISTORY_DAYS = Number(process.env.CONGESTION_HISTORY_DAYS || 90);
const LOCAL_TIMEZONE = process.env.LOCAL_TIMEZONE || 'Africa/Addis_Ababa';

// Raise and clear at different ratios so noisy GPS input does not flap.
const RAISE_MODERATE_RATIO = Number(process.env.CONGESTION_RAISE_MODERATE_RATIO || 0.55);
const RAISE_SEVERE_RATIO = Number(process.env.CONGESTION_RAISE_SEVERE_RATIO || 0.35);
const CLEAR_RATIO = Number(process.env.CONGESTION_CLEAR_RATIO || 0.7);
const CLEAR_SEVERE_TO_MODERATE_RATIO = Number(process.env.CONGESTION_CLEAR_SEVERE_TO_MODERATE_RATIO || 0.5);
const FREE_RATIO = CLEAR_RATIO;
const SLOW_RATIO = RAISE_MODERATE_RATIO;
const ALERT_COOLDOWN_MS = Number(process.env.CONGESTION_ALERT_COOLDOWN_MS || 10 * 60 * 1000);

let latest = new Map(); // segmentId -> segment status object
let updatedAt = null;
let baselines = new Map(); // `${segmentId}|${hour}|${dow}` -> km/h
let timer = null;
let inFlightRecompute = null;
let lastBaselineRebuildAt = 0;
const slowSince = new Map(); // segmentId -> first slowdown timestamp
const activeSince = new Map(); // segmentId -> first active timestamp
const sentAlerts = new Map(); // key -> timestamp, per process dedupe supplements DB caps

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function metresBetween(aLat, aLng, bLat, bLng) {
  const kx = Math.cos((aLat * Math.PI) / 180);
  return Math.hypot((bLng - aLng) * kx, bLat - aLat) * 111_320;
}

function hourDay(timestamp) {
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: LOCAL_TIMEZONE,
    weekday: 'short',
    hour: 'numeric',
    hour12: false,
  }).formatToParts(date);
  const weekday = parts.find(p => p.type === 'weekday')?.value || 'Sun';
  const hour = Number(parts.find(p => p.type === 'hour')?.value || 0) % 24;
  const day = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[weekday] ?? 0;
  return { hourOfDay: hour, dayOfWeek: day };
}

function baselineKey(segmentId, timestamp = new Date()) {
  const { hourOfDay, dayOfWeek } = hourDay(timestamp);
  return `${segmentId}|${hourOfDay}|${dayOfWeek}`;
}

function baselineFor(segment, timestamp = new Date()) {
  return num(baselines.get(baselineKey(segment.segmentId, timestamp)), num(segment.normalSpeedKmh, 30)) ||
    num(segment.normalSpeedKmh, 30);
}

function nearAnyStop(routeId, lat, lng) {
  const route = network.getRoute(routeId);
  if (!route) return false;
  return route.stops.some(stop => metresBetween(lat, lng, stop.lat, stop.lng) <= STOP_GEOFENCE_RADIUS_M);
}

function isSlowRatio(ratio) {
  return ratio < CLEAR_RATIO;
}

function nextCongestionState({ previousState = 'cleared', previousSeverity = null, ratio, quorumOrSustained }) {
  const safeRatio = num(ratio, 1);
  const active = previousState === 'active';
  const canRaise = Boolean(quorumOrSustained);

  if (previousState === 'unknown') {
    if (canRaise && safeRatio < RAISE_MODERATE_RATIO) {
      return { state: 'active', severity: safeRatio < RAISE_SEVERE_RATIO ? 'severe' : 'moderate' };
    }
    return { state: 'cleared', severity: null };
  }

  if (!active) {
    if (canRaise && safeRatio < RAISE_MODERATE_RATIO) {
      return { state: 'active', severity: safeRatio < RAISE_SEVERE_RATIO ? 'severe' : 'moderate' };
    }
    return { state: 'cleared', severity: null };
  }

  if (safeRatio >= CLEAR_RATIO) return { state: 'cleared', severity: null };

  let severity = previousSeverity || 'moderate';
  if (safeRatio < RAISE_SEVERE_RATIO) severity = 'severe';
  else if (safeRatio >= CLEAR_SEVERE_TO_MODERATE_RATIO) severity = 'moderate';
  else if (previousSeverity === 'severe') severity = 'severe';
  else severity = 'moderate';

  return { state: 'active', severity };
}

function classify(avgSpeedKmh, normalSpeedKmh) {
  const ratio = avgSpeedKmh / normalSpeedKmh;
  if (ratio >= FREE_RATIO) return 'free';
  if (ratio >= SLOW_RATIO) return 'slow';
  return 'congested';
}

function estimatedDelayMin(segment, avgSpeedKmh, baselineSpeedKmh) {
  if (!segment || !avgSpeedKmh || avgSpeedKmh <= 0 || !baselineSpeedKmh) return 0;
  // No map matching: estimate extra time on this segment from speed loss only.
  // Segment length is approximated from consecutive stop coordinates when absent.
  let segmentKm = num(segment.lengthKm, 0);
  if (!segmentKm) {
    segmentKm = metresBetween(
      segment.fromStop.lat,
      segment.fromStop.lng,
      segment.toStop.lat,
      segment.toStop.lng,
    ) / 1000;
  }
  const normalMinutes = (segmentKm / baselineSpeedKmh) * 60;
  const actualMinutes = (segmentKm / Math.max(avgSpeedKmh, 1)) * 60;
  return Math.max(0, Math.round(actualMinutes - normalMinutes));
}

function nextStopEtaMin(segment, avgSpeedKmh) {
  let segmentKm = num(segment.lengthKm, 0);
  if (!segmentKm) {
    segmentKm = metresBetween(segment.fromStop.lat, segment.fromStop.lng, segment.toStop.lat, segment.toStop.lng) / 1000;
  }
  const speed = Math.max(num(avgSpeedKmh, 1), 1);
  return Math.max(0, Math.round((segmentKm / speed) * 60));
}

function gsm7(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '');
}

function congestionSmsMessage({ where, severity, estimatedDelayMin: delayMin, nextStopEtaMin: etaMin }) {
  const label = severity === 'severe' ? 'Heavy traffic' : 'Moderate traffic';
  const safeWhere = gsm7(where || 'ahead').slice(0, 45).trim();
  const body = `JxtTap: ${label} ahead (${safeWhere}), ~${Math.max(0, delayMin || 0)}m delay. Next stop ETA +${Math.max(0, etaMin || 0)}m.`;
  return body.length <= 160 ? body : body.slice(0, 157).trimEnd() + '...';
}

function segmentAhead(vehicle, targetSegmentId) {
  if (!vehicle || !targetSegmentId) return false;
  const routeId = vehicle.routeId;
  const route = network.getRoute(routeId);
  const segments = route?.segments || [];
  const targetIdx = segments.findIndex(s => s.segmentId === targetSegmentId);
  if (targetIdx < 0) return false;

  let currentIdx = -1;
  const current = network.locateSegment(routeId, vehicle.lat, vehicle.lng);
  if (current) currentIdx = segments.findIndex(s => s.segmentId === current.segmentId);

  if (currentIdx < 0 && vehicle.lastStopId) {
    currentIdx = segments.findIndex(s => s.fromStop.stopId === vehicle.lastStopId);
  }
  if (currentIdx < 0 && vehicle.currentSegmentId) {
    currentIdx = segments.findIndex(s => s.segmentId === vehicle.currentSegmentId);
  }
  if (currentIdx < 0) return false;
  if (currentIdx > targetIdx) return false; // already passed

  if (typeof vehicle.heading === 'number') {
    const target = segments[targetIdx];
    const kx = Math.cos((target.fromStop.lat * Math.PI) / 180);
    const bearing = Math.atan2(
      (target.toStop.lng - target.fromStop.lng) * kx,
      target.toStop.lat - target.fromStop.lat,
    ) * 180 / Math.PI;
    const heading = ((vehicle.heading + 360) % 360);
    const bearingDeg = (((bearing + 360) % 360) + 360) % 360;
    let diff = Math.abs(heading - bearingDeg);
    if (diff > 180) diff = 360 - diff;
    if (diff > 90) return false; // opposite direction
  }

  return true;
}

async function rebuildBaselines() {
  const result = await pool.query(
    `SELECT vehicle_id, route_id, speed_kmh, recorded_at,
            ST_Y(geom::geometry) AS lat, ST_X(geom::geometry) AS lng
     FROM location_pings
     WHERE recorded_at > NOW() - make_interval(days => $1::int)
       AND recorded_at <= NOW()
       AND speed_kmh IS NOT NULL`,
    [BASELINE_DAYS],
  );

  const buckets = new Map();
  for (const row of result.rows) {
    const lat = Number(row.lat);
    const lng = Number(row.lng);
    if (nearAnyStop(row.route_id, lat, lng)) continue;
    const segment = network.locateSegment(row.route_id, lat, lng);
    if (!segment) continue;
    const speed = Number(row.speed_kmh);
    if (!Number.isFinite(speed) || speed < 0) continue;
    const key = baselineKey(segment.segmentId, row.recorded_at);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(speed);
  }

  const next = new Map();
  for (const [key, speeds] of buckets.entries()) {
    if (speeds.length < BASELINE_MIN_SAMPLES) continue;
    next.set(key, Number((speeds.reduce((a, s) => a + s, 0) / speeds.length).toFixed(2)));
  }
  baselines = next;

  for (const [key, speed] of next.entries()) {
    const [segmentId, hour, dow] = key.split('|');
    await pool.query(
      `INSERT INTO segment_baselines (segment_id, hour_of_day, day_of_week, avg_speed_kmh, sample_count, updated_at)
       VALUES ($1, $2::int, $3::int, $4, $5, now())
       ON CONFLICT (segment_id, hour_of_day, day_of_week)
       DO UPDATE SET avg_speed_kmh = EXCLUDED.avg_speed_kmh, sample_count = EXCLUDED.sample_count, updated_at = now()`,
      [segmentId, Number(hour), Number(dow), speed, speedsCount(buckets.get(key) || [])],
    );
  }

  lastBaselineRebuildAt = Date.now();
}

function speedsCount(value) {
  return Array.isArray(value) ? value.length : 0;
}

async function loadStoredBaselines() {
  try {
    const result = await pool.query(`SELECT segment_id, hour_of_day, day_of_week, avg_speed_kmh FROM segment_baselines`);
    for (const row of result.rows) {
      baselines.set(`${row.segment_id}|${row.hour_of_day}|${row.day_of_week}`, Number(row.avg_speed_kmh));
    }
  } catch (err) {
    console.error('Failed to load congestion baselines:', err.message);
  }
}

async function insertHistory({ segmentId, routeId, eventType, fromState, toState, severity, avgSpeedKmh, baselineSpeedKmh, vehicleCount, durationMs }) {
  try {
    await pool.query(
      `INSERT INTO segment_state_history
         (segment_id, route_id, event_type, from_state, to_state, severity, avg_speed_kmh, baseline_speed_kmh, vehicle_count, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [segmentId, routeId, eventType, fromState || null, toState || null, severity || null, avgSpeedKmh ?? null, baselineSpeedKmh ?? null, vehicleCount || 0, durationMs || 0],
    );
  } catch (err) {
    console.error('Failed to insert congestion history:', err.message);
  }
}

async function pruneCongestionData() {
  await pool.query(`DELETE FROM segment_state_history WHERE created_at < NOW() - make_interval(days => $1::int)`, [HISTORY_DAYS]);
  await pool.query(`DELETE FROM location_pings WHERE recorded_at < NOW() - make_interval(days => $1::int)`, [HISTORY_DAYS]);
  await pool.query(`DELETE FROM segment_baselines WHERE updated_at < NOW() - make_interval(days => $1::int)`, [HISTORY_DAYS]);
}

async function recomputeOnce() {
  if (Date.now() - lastBaselineRebuildAt > Number(process.env.CONGESTION_BASELINE_REBUILD_MS || 60 * 60 * 1000)) {
    await rebuildBaselines().catch(err => console.error('Congestion baseline rebuild failed:', err.message));
  }

  const result = await pool.query(
    `SELECT vehicle_id, route_id, speed_kmh, recorded_at,
            ST_Y(geom::geometry) AS lat, ST_X(geom::geometry) AS lng
     FROM location_pings
     WHERE recorded_at > NOW() - make_interval(mins => $1::int)
       AND recorded_at <= NOW()
       AND speed_kmh IS NOT NULL`,
    [WINDOW_MINUTES],
  );

  const buckets = new Map();
  for (const row of result.rows) {
    const lat = Number(row.lat);
    const lng = Number(row.lng);
    if (nearAnyStop(row.route_id, lat, lng)) continue;
    const segment = network.locateSegment(row.route_id, lat, lng);
    if (!segment) continue;
    if (!buckets.has(segment.segmentId)) buckets.set(segment.segmentId, { speeds: [], vehicles: new Set(), recordedAt: [] });
    const b = buckets.get(segment.segmentId);
    const speed = Number(row.speed_kmh);
    if (!Number.isFinite(speed) || speed < 0) continue;
    b.speeds.push(speed);
    b.vehicles.add(row.vehicle_id);
    b.recordedAt.push(new Date(row.recorded_at).getTime());
  }

  const next = new Map();
  const now = Date.now();

  for (const segment of network.getSegments()) {
    const b = buckets.get(segment.segmentId);
    const prev = latest.get(segment.segmentId);
    const previousActiveSince =
      activeSince.get(segment.segmentId) ||
      (prev?.activeSince ? Date.parse(prev.activeSince) : null) ||
      null;
    const vehicleCount = b ? b.vehicles.size : 0;
    let avgSpeedKmh = null;
    let state = 'unknown';
    let severity = null;
    let ratio = null;
    let estimatedDelay = 0;
    let eta = 0;
    const baselineSpeedKmh = baselineFor(segment, new Date(now));
    let status = 'unknown';

    if (b && b.speeds.length > 0) {
      avgSpeedKmh = Number((b.speeds.reduce((a, s) => a + s, 0) / b.speeds.length).toFixed(1));
      ratio = avgSpeedKmh / baselineSpeedKmh;
      const quorum = vehicleCount >= MIN_VEHICLES;
      const slow = isSlowRatio(ratio);

      if (slow) {
        if (!slowSince.has(segment.segmentId)) slowSince.set(segment.segmentId, now);
      } else {
        slowSince.delete(segment.segmentId);
      }
      const sustained = slow && now - (slowSince.get(segment.segmentId) || now) >= SUSTAINED_SLOWDOWN_MS;
      const transition = nextCongestionState({
        previousState: prev?.state || (prev?.status === 'congested' || prev?.status === 'slow' ? 'active' : prev?.status === 'free' ? 'cleared' : 'unknown'),
        previousSeverity: prev?.severity || null,
        ratio,
        quorumOrSustained: quorum || sustained,
      });

      state = transition.state;
      severity = transition.severity;
      status = state === 'active' ? (severity === 'severe' ? 'congested' : 'slow') : state === 'cleared' ? 'free' : 'unknown';
      estimatedDelay = estimatedDelayMin(segment, avgSpeedKmh, baselineSpeedKmh);
      eta = nextStopEtaMin(segment, avgSpeedKmh);
      if (state === 'active' && !activeSince.has(segment.segmentId)) activeSince.set(segment.segmentId, now);
      if (state !== 'active') activeSince.delete(segment.segmentId);
    } else {
      slowSince.delete(segment.segmentId);
      activeSince.delete(segment.segmentId);
    }

  const activeSinceValue = activeSince.get(segment.segmentId);
  const lastTelemetryAt = b?.recordedAt.length
    ? new Date(Math.max(...b.recordedAt)).toISOString()
    : prev?.lastTelemetryAt || null;
  const out = {
    segmentId: segment.segmentId,
      routeId: segment.routeId,
      avgSpeedKmh,
      normalSpeedKmh: segment.normalSpeedKmh,
      baselineSpeedKmh: Number(baselineSpeedKmh.toFixed(1)),
      baselineSource: baselines.has(baselineKey(segment.segmentId, new Date(now))) ? 'historical' : 'route_normal',
      status,
      state,
      severity,
      vehicleCount,
      speedRatio: ratio === null ? null : Number(ratio.toFixed(3)),
      estimatedDelayMin: estimatedDelay,
      nextStopEtaMin: eta,
      lastTelemetryAt,
      telemetryAgeSeconds: lastTelemetryAt ? Math.max(0, Math.round((now - new Date(lastTelemetryAt).getTime()) / 1000)) : null,
      activeSince: activeSinceValue ? new Date(activeSinceValue).toISOString() : null,
      updatedAt: new Date(now).toISOString(),
    };

    const changed =
      !prev ||
      prev.state !== out.state ||
      prev.severity !== out.severity ||
      prev.vehicleCount !== out.vehicleCount ||
      prev.avgSpeedKmh !== out.avgSpeedKmh ||
      prev.status !== out.status;

    if (changed) realtime.toDashboards('segment:status', out);

    if (out.state === 'active' && prev?.state !== 'active') {
      realtime.toDashboards('congestion:raised', out);
      await insertHistory({
        segmentId: out.segmentId, routeId: out.routeId, eventType: 'raised',
        fromState: prev?.state || 'unknown', toState: out.state, severity: out.severity,
        avgSpeedKmh: out.avgSpeedKmh, baselineSpeedKmh: out.baselineSpeedKmh, vehicleCount: out.vehicleCount,
      });
      await createCongestionAlert(segment, out, 'raised');
    } else if (out.state === 'active' && prev?.state === 'active' && prev.severity !== out.severity) {
      realtime.toDashboards('congestion:updated', out);
      await insertHistory({
        segmentId: out.segmentId, routeId: out.routeId, eventType: 'escalated',
        fromState: prev.state, toState: out.state, severity: out.severity,
        avgSpeedKmh: out.avgSpeedKmh, baselineSpeedKmh: out.baselineSpeedKmh, vehicleCount: out.vehicleCount,
      });
      await createCongestionAlert(segment, out, 'updated');
    } else if (out.state === 'active' && prev?.state === 'active' && changed) {
      realtime.toDashboards('congestion:updated', out);
    }

    if (out.state === 'unknown' && prev?.state && prev.state !== 'unknown') {
      realtime.toDashboards('segment:status', out);
      await insertHistory({
        segmentId: out.segmentId, routeId: out.routeId, eventType: 'unknown',
        fromState: prev.state, toState: out.state, severity: prev.severity,
        avgSpeedKmh: out.avgSpeedKmh, baselineSpeedKmh: out.baselineSpeedKmh, vehicleCount: out.vehicleCount,
      });
    }

    if (out.state === 'cleared' && prev?.state === 'active') {
      const durationMs = previousActiveSince ? Math.max(0, now - previousActiveSince) : 0;
      realtime.toDashboards('congestion:cleared', out);
      await insertHistory({
        segmentId: out.segmentId, routeId: out.routeId, eventType: 'cleared',
        fromState: prev.state, toState: out.state, severity: prev.severity,
        avgSpeedKmh: out.avgSpeedKmh, baselineSpeedKmh: out.baselineSpeedKmh, vehicleCount: out.vehicleCount, durationMs,
      });
      if (process.env.CONGESTION_CLEAR_SMS === 'true') {
        await createCongestionClear(
          segment,
          out,
          previousActiveSince ? new Date(previousActiveSince).toISOString() : null,
        );
      }
    }

    next.set(segment.segmentId, out);
  }

  latest = next;
  updatedAt = new Date().toISOString();
}

async function recompute() {
  if (inFlightRecompute) return inFlightRecompute;
  inFlightRecompute = recomputeOnce().finally(() => {
    inFlightRecompute = null;
  });
  return inFlightRecompute;
}

function recipientFilterForSegment(segmentId, { requireActive = process.env.CONGESTION_REQUIRE_ACTIVE_SHIFT !== 'false' } = {}) {
  return recipient => {
    const vehicleId = recipient.vehicle_id;
    if (requireActive && !vehicles.isShiftActive(vehicleId)) return false;
    return vehicles.isAhead(vehicleId, segmentId);
  };
}

async function recipientFilterForActive(segmentId, eventStartedAt = null) {
  let receivedDeviceIds = [];
  try {
    const params = [segmentId];
    const eventFilter = [];
    if (eventStartedAt) {
      params.push(eventStartedAt);
      eventFilter.push(`AND s.created_at >= $${params.length}::timestamptz`);
    }
    const result = await pool.query(
      `SELECT DISTINCT s.device_id
       FROM sms_messages s
       JOIN alerts a ON a.id = s.alert_id
       WHERE a.kind = 'congestion'
         AND a.segment_id = $1
         AND a.message LIKE 'Heavy traffic between%'
         AND s.status <> 'failed'
         ${eventFilter.join(' ')}`,
      params,
    );
    receivedDeviceIds = result.rows.map(row => row.device_id);
  } catch (err) {
    console.error('Failed to check active recipients:', err.message);
  }

  const approaching = recipientFilterForSegment(segmentId);
  return recipient => approaching(recipient) && !receivedDeviceIds.includes(recipient.device_id);
}

async function recipientFilterForClear(segmentId, eventStartedAt = null) {
  let receivedDeviceIds = [];
  try {
    const params = [segmentId];
    const eventFilter = [];
    if (eventStartedAt) {
      params.push(eventStartedAt);
      eventFilter.push(`AND s.created_at >= $${params.length}::timestamptz`);
    }
    const result = await pool.query(
      `SELECT DISTINCT s.device_id
       FROM sms_messages s
       JOIN alerts a ON a.id = s.alert_id
       WHERE a.kind = 'congestion'
         AND a.segment_id = $1
         AND a.message LIKE 'Heavy traffic between%'
         AND s.status <> 'failed'
         AND s.created_at > NOW() - interval '6 hours'
         ${eventFilter.join(' ')}`,
      params,
    );
    receivedDeviceIds = result.rows.map(row => row.device_id);
  } catch (err) {
    console.error('Failed to check cleared recipients:', err.message);
  }

  const approaching = recipientFilterForSegment(segmentId);
  return recipient => receivedDeviceIds.includes(recipient.device_id) && approaching(recipient);
}

async function dispatchTargetedCongestionSms({ segment, seg, smsMessage, eventType, kind = 'congestion', eventStartedAt = null }) {
  try {
    const alert = await createAlert({
      kind,
      routeId: seg.routeId,
      segmentId: seg.segmentId,
      lat: segment.toStop.lat,
      lng: segment.toStop.lng,
      message: eventType === 'cleared'
        ? `Traffic clear between ${segment.fromStop.name} and ${segment.toStop.name}`
        : `Heavy traffic between ${segment.fromStop.name} and ${segment.toStop.name}`,
      smsMessage,
      deliverSms: false,
    });
    const alertId = Number(String(alert.alertId || '').replace(/\D/g, '')) || null;
    const recipientFilter = eventType === 'cleared'
      ? await recipientFilterForClear(seg.segmentId, eventStartedAt)
      : recipientFilterForSegment(seg.segmentId);
    await sendSmsAlertToRoute(seg.routeId, {
      ...alert,
      id: alertId,
      kind,
      smsMessage,
    }, { recipientFilter });
  } catch (err) {
    console.error('Failed to dispatch targeted congestion SMS:', err);
  }
}

async function createCongestionAlert(segment, seg, eventType) {
  const key = `${seg.segmentId}|${eventType}|${seg.severity}`;
  const last = sentAlerts.get(key) || 0;
  if (Date.now() - last < ALERT_COOLDOWN_MS) return;
  sentAlerts.set(key, Date.now());

  const where = `${segment.fromStop.name}-${segment.toStop.name}`;
  const smsMessage = congestionSmsMessage({
    where,
    severity: seg.severity,
    estimatedDelayMin: seg.estimatedDelayMin,
    nextStopEtaMin: seg.nextStopEtaMin,
  });

  try {
    const alert = await createAlert({
      kind: 'congestion',
      routeId: seg.routeId,
      segmentId: seg.segmentId,
      lat: segment.toStop.lat,
      lng: segment.toStop.lng,
      message: `Heavy traffic between ${segment.fromStop.name} and ${segment.toStop.name} (avg ${seg.avgSpeedKmh} km/h, baseline ${seg.baselineSpeedKmh} km/h)`,
      smsMessage,
      deliverSms: false,
    });
    const alertId = Number(String(alert.alertId || '').replace(/\D/g, '')) || null;
    await sendSmsAlertToRoute(seg.routeId, {
      ...alert,
      id: alertId,
      kind: 'congestion',
      smsMessage,
    }, { recipientFilter: await recipientFilterForActive(seg.segmentId, seg.activeSince || null) });
  } catch (err) {
    console.error('Failed to create congestion alert:', err);
  }
}

async function createCongestionClear(segment, seg, eventStartedAt = null) {
  const smsMessage = `JxtTap: Clear ahead (${gsm7(`${segment.fromStop.name}-${segment.toStop.name}`).slice(0, 48)}).`.slice(0, 160);
  await dispatchTargetedCongestionSms({ segment, seg, smsMessage, eventType: 'cleared', eventStartedAt });
}

function start() {
  const run = () => recompute().catch(err => console.error('Congestion check failed:', err.message));
  loadStoredBaselines().then(run);
  timer = setInterval(run, RECOMPUTE_EVERY_MS);
  const prune = () => pruneCongestionData().catch(err => console.error('Congestion prune failed:', err.message));
  prune();
  setInterval(prune, 24 * 60 * 60 * 1000).unref();
  console.log(`Congestion v2 running every ${RECOMPUTE_EVERY_MS / 1000}s; live window ${WINDOW_MINUTES} min`);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  start,
  stop,
  recompute,
  rebuildBaselines,
  pruneCongestionData,
  getStatus: () => ({ updatedAt, segments: Array.from(latest.values()) }),
  // pure helpers exposed for tests
  classify,
  nextCongestionState,
  congestionSmsMessage,
  gsm7,
  nearAnyStop,
  segmentAhead,
  estimatedDelayMin,
  nextStopEtaMin,
  hourDay,
  baselineKey,
  RAISE_MODERATE_RATIO,
  RAISE_SEVERE_RATIO,
  CLEAR_RATIO,
  CLEAR_SEVERE_TO_MODERATE_RATIO,
  MIN_VEHICLES,
  SUSTAINED_SLOWDOWN_MS,
};
