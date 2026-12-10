const { randomUUID } = require('crypto');
const pool = require('../db');
const network = require('./network');
const realtime = require('../realtime');
const vehicles = require('./vehicles');
const { createAlert } = require('./alerts');
const { sendSmsAlertToRoute } = require('./sms');

const HAZARD_TYPES = ['accident', 'flooding', 'roadblock', 'broken_road', 'police_stop'];
const SEVERITIES = ['moderate', 'severe'];
const HAZARD_TTL_MS = Number(process.env.HAZARD_TTL_MS || 30 * 60 * 1000);
const HAZARD_CONFIRM_EXTEND_MS = Number(process.env.HAZARD_CONFIRM_EXTEND_MS || HAZARD_TTL_MS);
const HAZARD_EXPIRE_CHECK_MS = Number(process.env.HAZARD_EXPIRE_CHECK_MS || 30 * 1000);
const ROUGHNESS_RETENTION_DAYS = Number(process.env.ROUGHNESS_RETENTION_DAYS || 90);
const ROAD_QUALITY_WINDOW_DAYS = Number(process.env.ROAD_QUALITY_WINDOW_DAYS || 90);
const ROUGHNESS_MIN_SPIKES = Number(process.env.ROUGHNESS_MIN_SPIKES || 2);
const ROUGHNESS_MIN_VEHICLES = Number(process.env.ROUGHNESS_MIN_VEHICLES || 2);
const HAZARD_REQUIRE_ACTIVE_SHIFT = process.env.HAZARD_REQUIRE_ACTIVE_SHIFT !== 'false';

const HAZARD_LABELS = {
  accident: 'Accident',
  flooding: 'Flooding',
  roadblock: 'Roadblock',
  broken_road: 'Broken road',
  police_stop: 'Police stop',
};

let timer = null;
let pruneTimer = null;

function isNum(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function hazardError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function recordedAtFrom(payload) {
  const raw = payload.recorded_at || payload.recordedAt || payload.timestamp || new Date().toISOString();
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

function vehicleIdFrom(payload) {
  return payload.reporter_vehicle_id || payload.vehicle_id || payload.vehicleId || null;
}

function severityFor(type, requested) {
  if (SEVERITIES.includes(requested)) return requested;
  return ['accident', 'flooding'].includes(type) ? 'severe' : 'moderate';
}

function gsm7(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '');
}

function hazardSmsMessage({ type, severity, where }) {
  const label = HAZARD_LABELS[type] || 'Hazard';
  const safeWhere = gsm7(where || 'ahead').slice(0, 45).trim();
  const body = `JxtTap: ${label} ahead (${safeWhere}), ${severity}. Slow down.`;
  return body.length <= 160 ? body : body.slice(0, 157).trimEnd() + '...';
}

function whereForSegment(routeSegmentId, routeId) {
  const segment = routeSegmentId ? network.getSegment(routeSegmentId) : null;
  if (segment) return `${segment.fromStop.name}-${segment.toStop.name}`;
  const route = routeId ? network.getRoute(routeId) : null;
  return route?.name || routeSegmentId || 'ahead';
}

function apiHazard(row) {
  if (!row) return null;
  return {
    hazard_id: row.hazard_id,
    event_id: row.event_id,
    type: row.type,
    location: row.location || null,
    lat: row.lat == null ? null : Number(row.lat),
    lng: row.lng == null ? null : Number(row.lng),
    route_id: row.route_id,
    route_segment_id: row.route_segment_id || null,
    severity: row.severity,
    reporter_vehicle_id: row.reporter_vehicle_id || null,
    recorded_at: row.recorded_at,
    received_at: row.received_at,
    expires_at: row.expires_at,
    cleared_at: row.cleared_at || null,
    confirmation_count: Number(row.confirmation_count || 0),
    hazardId: row.hazard_id,
    routeId: row.route_id,
    routeSegmentId: row.route_segment_id || null,
    recordedAt: row.recorded_at,
    receivedAt: row.received_at,
    expiresAt: row.expires_at,
    clearedAt: row.cleared_at || null,
    confirmationCount: Number(row.confirmation_count || 0),
    reporterVehicleId: row.reporter_vehicle_id || null,
  };
}

function routeSegmentIdFor(routeId, lat, lng, explicitSegmentId = null) {
  let inferred = null;
  try {
    inferred = network.locateSegment(routeId, lat, lng)?.segmentId || null;
  } catch {
    inferred = null;
  }
  if (inferred) return inferred;
  return explicitSegmentId && network.getSegment(explicitSegmentId) ? explicitSegmentId : null;
}

async function dispatchHazardSms(hazard) {
  const routeSegmentId = hazard.route_segment_id;
  if (!routeSegmentId || !hazard.route_id) return;

  const label = HAZARD_LABELS[hazard.type] || 'Hazard';
  const where = whereForSegment(routeSegmentId, hazard.route_id);
  const smsMessage = hazardSmsMessage({ type: hazard.type, severity: hazard.severity, where });
  const alert = await createAlert({
    kind: 'incident',
    subtype: `hazard_${hazard.type}`,
    routeId: hazard.route_id,
    segmentId: routeSegmentId,
    lat: hazard.lat,
    lng: hazard.lng,
    message: `${label} reported ahead on ${where}`,
    smsMessage,
    deliverSms: false,
  });
  const alertId = Number(String(alert.alertId || '').replace(/\D/g, '')) || null;
  await sendSmsAlertToRoute(hazard.route_id, {
    ...alert,
    id: alertId,
    smsMessage,
  }, {
    uniquePerEvent: true,
    recipientFilter: recipient => {
      if (HAZARD_REQUIRE_ACTIVE_SHIFT && !vehicles.isShiftActive(recipient.vehicle_id)) return false;
      return vehicles.isAhead(recipient.vehicle_id, routeSegmentId);
    },
  });
}

async function emitAndSms(hazard, eventName, sendSms = true) {
  realtime.toDashboards(eventName, hazard);
  if (sendSms && eventName === 'hazard:created') {
    try {
      await dispatchHazardSms(hazard);
    } catch (err) {
      console.error('Failed to dispatch hazard SMS:', err);
    }
  }
}

async function createHazard(payload = {}) {
  const type = String(payload.type || payload.hazard_type || '').trim();
  if (!HAZARD_TYPES.includes(type)) throw hazardError(`type must be one of ${HAZARD_TYPES.join(', ')}`);

  const lat = Number(payload.lat);
  const lng = Number(payload.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw hazardError('lat and lng are required numbers');
  const routeId = payload.route_id || payload.routeId || payload.route;
  if (!routeId) throw hazardError('route_id is required');

  const recordedAt = recordedAtFrom(payload);
  const expiresAt = new Date(Date.parse(recordedAt) + HAZARD_TTL_MS).toISOString();
  const eventId = String(payload.event_id || payload.eventId || payload.hazard_id || randomUUID());
  const routeSegmentId = routeSegmentIdFor(
    String(routeId),
    lat,
    lng,
    payload.route_segment_id || payload.routeSegmentId || payload.segmentId || null,
  );

  const result = await pool.query(
    `INSERT INTO hazards
       (event_id, type, location, route_id, route_segment_id, severity, reporter_vehicle_id, recorded_at, expires_at)
     VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3::float8, $4::float8), 4326)::geography,
             $5, $6, $7, $8, $9::timestamptz, $10::timestamptz)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING hazard_id, event_id, type, route_id, route_segment_id, severity, reporter_vehicle_id,
               recorded_at, received_at, expires_at, cleared_at, confirmation_count,
               ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng`,
    [
      eventId,
      type,
      lng,
      lat,
      String(routeId),
      routeSegmentId,
      severityFor(type, payload.severity),
      vehicleIdFrom(payload),
      recordedAt,
      expiresAt,
    ],
  );

  if (result.rows.length > 0) {
    const hazard = apiHazard(result.rows[0]);
    await emitAndSms(hazard, 'hazard:created');
    return { hazard, duplicate: false };
  }

  const existing = await pool.query(
    `SELECT hazard_id, event_id, type, route_id, route_segment_id, severity, reporter_vehicle_id,
            recorded_at, received_at, expires_at, cleared_at, confirmation_count,
            ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng
     FROM hazards WHERE event_id = $1`,
    [eventId],
  );
  return { hazard: apiHazard(existing.rows[0]), duplicate: true };
}

async function confirmHazard(hazardId, payload = {}) {
  if (!hazardId) throw hazardError('hazard id is required');
  const confirmEventId = String(
    payload.confirm_event_id || payload.confirmEventId || payload.event_id || payload.eventId || randomUUID(),
  );
  const vehicleId = payload.vehicle_id || payload.vehicleId || payload.reporter_vehicle_id || null;
  if (!vehicleId) throw hazardError('vehicle_id is required');
  const recordedAt = recordedAtFrom(payload);

  const current = await pool.query(
    `SELECT hazard_id, event_id, type, route_id, route_segment_id, severity, reporter_vehicle_id,
            recorded_at, received_at, expires_at, cleared_at, confirmation_count,
            ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng
     FROM hazards WHERE hazard_id = $1::uuid`,
    [hazardId],
  );
  if (current.rows.length === 0) throw hazardError('Hazard not found', 404);

  const duplicate = await pool.query(
    `SELECT 1 FROM hazard_confirmations WHERE hazard_id = $1::uuid AND confirm_event_id = $2`,
    [hazardId, confirmEventId],
  );
  if (duplicate.rows.length > 0) {
    return { hazard: apiHazard(current.rows[0]), duplicate: true };
  }
  if (current.rows[0].cleared_at) throw hazardError('Hazard is no longer active', 409);

  const priorVehicle = await pool.query(
    `SELECT 1 FROM hazard_confirmations WHERE hazard_id = $1::uuid AND vehicle_id = $2 LIMIT 1`,
    [hazardId, String(vehicleId)],
  );

  await pool.query(
    `INSERT INTO hazard_confirmations (hazard_id, confirm_event_id, vehicle_id, recorded_at)
     VALUES ($1::uuid, $2, $3, $4::timestamptz)
     ON CONFLICT (hazard_id, confirm_event_id) DO NOTHING`,
    [hazardId, confirmEventId, String(vehicleId), recordedAt],
  );

  if (priorVehicle.rows.length === 0) {
    await pool.query(
      `UPDATE hazards
       SET expires_at = expires_at + make_interval(secs => $2::float8)
       WHERE hazard_id = $1::uuid AND cleared_at IS NULL`,
      [hazardId, Math.max(0, HAZARD_CONFIRM_EXTEND_MS / 1000)],
    );
  }

  const updated = await pool.query(
    `UPDATE hazards
     SET confirmation_count = (SELECT COUNT(DISTINCT vehicle_id) FROM hazard_confirmations WHERE hazard_id = $1::uuid AND vehicle_id IS NOT NULL)
     WHERE hazard_id = $1::uuid
     RETURNING hazard_id, event_id, type, route_id, route_segment_id, severity, reporter_vehicle_id,
               recorded_at, received_at, expires_at, cleared_at, confirmation_count,
               ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng`,
    [hazardId],
  );

  const hazard = apiHazard(updated.rows[0]);
  await emitAndSms(hazard, 'hazard:confirmed', false);
  return { hazard, duplicate: false };
}

async function listHazards({ includeCleared = true, routeId = null } = {}) {
  await expireHazards();
  const params = [includeCleared];
  const filters = ['($1::boolean OR cleared_at IS NULL)'];
  if (routeId) {
    params.push(String(routeId));
    filters.push(`route_id = $${params.length}`);
  }

  const result = await pool.query(
    `SELECT hazard_id, event_id, type, route_id, route_segment_id, severity, reporter_vehicle_id,
            recorded_at, received_at, expires_at, cleared_at, confirmation_count,
            ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng
     FROM hazards
     WHERE ${filters.join(' AND ')}
     ORDER BY COALESCE(cleared_at, recorded_at) DESC`,
    params,
  );
  return result.rows.map(apiHazard);
}

async function expireHazards() {
  const result = await pool.query(
    `UPDATE hazards
     SET cleared_at = COALESCE(cleared_at, now())
     WHERE cleared_at IS NULL AND expires_at <= now()
     RETURNING hazard_id, event_id, type, route_id, route_segment_id, severity, reporter_vehicle_id,
               recorded_at, received_at, expires_at, cleared_at, confirmation_count,
               ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng`,
  );
  for (const row of result.rows) realtime.toDashboards('hazard:expired_or_cleared', apiHazard(row));
  return result.rows.map(apiHazard);
}

async function ingestRoughness(events) {
  if (!Array.isArray(events)) throw hazardError('events must be an array');
  const accepted = [];
  const duplicates = [];

  for (const event of events) {
    const eventId = String(event.event_id || event.eventId || event.id || randomUUID());
    const vehicleId = event.vehicle_id || event.vehicleId || event.vehicle;
    const routeId = event.route_id || event.routeId || event.route;
    const lat = Number(event.lat);
    const lng = Number(event.lng);
    if (!eventId || !vehicleId || !routeId || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw hazardError('each roughness event needs event_id, vehicle_id, route_id, lat and lng');
    }

    const routeSegmentId = routeSegmentIdFor(
      String(routeId),
      lat,
      lng,
      event.route_segment_id || event.routeSegmentId || event.segmentId || null,
    );
    const speedKmh = event.speed_kmh == null && event.speedKmh == null ? null : Number(event.speed_kmh ?? event.speedKmh);
    const verticalAcceleration = Number(
      event.vertical_acceleration_mps2 ??
      event.verticalAccelerationMps2 ??
      event.acceleration_mps2 ??
      event.accelerationMps2 ??
      event.acceleration ??
      0,
    );
    const intensity = Math.max(0, Number(event.intensity ?? event.roughness_score ?? event.roughnessScore ?? 0));
    const recordedAt = recordedAtFrom(event);
    const source = event.source === 'sim' ? 'sim' : 'device';

    const result = await pool.query(
      `INSERT INTO roughness_spikes
         (event_id, vehicle_id, route_id, route_segment_id, location, speed_kmh,
          vertical_acceleration_mps2, intensity, recorded_at, source)
       VALUES ($1, $2, $3, $4, ST_SetSRID(ST_MakePoint($5::float8, $6::float8), 4326)::geography,
               $7, $8, $9, $10::timestamptz, $11)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [
        eventId,
        String(vehicleId),
        String(routeId),
        routeSegmentId,
        lng,
        lat,
        speedKmh === null || Number.isFinite(speedKmh) ? speedKmh : null,
        Number.isFinite(verticalAcceleration) ? verticalAcceleration : 0,
        recordedAt,
        source,
      ],
    );
    if (result.rows.length > 0) accepted.push(eventId);
    else duplicates.push(eventId);
  }

  return { accepted: accepted.length, duplicates: duplicates.length };
}

async function getRoadQuality() {
  let rows = [];
  try {
    const result = await pool.query(
      `SELECT route_segment_id,
              COUNT(*)::int AS sample_count,
              COUNT(DISTINCT vehicle_id)::int AS vehicle_count,
              COALESCE(AVG(intensity), 0) AS avg_intensity,
              COALESCE(MAX(intensity), 0) AS max_intensity,
              MAX(recorded_at) AS last_updated_at
       FROM roughness_spikes
       WHERE route_segment_id IS NOT NULL
         AND recorded_at > NOW() - make_interval(days => $1::int)
         AND recorded_at <= NOW()
       GROUP BY route_segment_id`,
      [ROAD_QUALITY_WINDOW_DAYS],
    );
    rows = result.rows;
  } catch (err) {
    console.error('Failed to read road quality:', err.message);
  }

  const bySegment = new Map(rows.map(row => [row.route_segment_id, row]));
  const segmentIds = new Set(network.getSegments().map(segment => segment.segmentId));
  for (const row of rows) if (row.route_segment_id) segmentIds.add(row.route_segment_id);

  return Array.from(segmentIds).map(segmentId => {
    const row = bySegment.get(segmentId);
    const sampleCount = Number(row?.sample_count || 0);
    const vehicleCount = Number(row?.vehicle_count || 0);
    const avgIntensity = num(row?.avg_intensity, 0);
    const rough = sampleCount >= ROUGHNESS_MIN_SPIKES && vehicleCount >= ROUGHNESS_MIN_VEHICLES;
    const score = sampleCount === 0
      ? 0
      : clamp(Math.round(100 - sampleCount * 4 - avgIntensity * 15), 0, 100);
    const roadQuality = sampleCount === 0 ? 'unknown' : rough ? 'rough' : score >= 90 ? 'good' : 'fair';
    return {
      segmentId,
      road_quality: roadQuality,
      roadQuality,
      road_quality_score: score,
      roadQualityScore: score,
      road_quality_sample_count: sampleCount,
      roadQualitySampleCount: sampleCount,
      sample_count: sampleCount,
      sampleCount,
      vehicle_count: vehicleCount,
      vehicleCount,
      road_quality_last_updated_at: row?.last_updated_at || null,
      roadQualityLastUpdatedAt: row?.last_updated_at || null,
      last_update_age_seconds: row?.last_updated_at
        ? Math.max(0, Math.round((Date.now() - new Date(row.last_updated_at).getTime()) / 1000))
        : null,
    };
  });
}

async function getRoadQualityBySegment() {
  const list = await getRoadQuality();
  return new Map(list.map(item => [item.segmentId, item]));
}

async function pruneRoughness() {
  await pool.query(
    `DELETE FROM roughness_spikes WHERE recorded_at < NOW() - make_interval(days => $1::int)`,
    [ROUGHNESS_RETENTION_DAYS],
  );
}

async function spatialRoughnessClusters({ minVehicles = ROUGHNESS_MIN_VEHICLES, epsDegrees = 0.0005 } = {}) {
  const result = await pool.query(
    `WITH clustered AS (
       SELECT event_id, vehicle_id, route_id, route_segment_id, recorded_at,
              ST_ClusterDBSCAN(location::geometry, $1::float8, 1) OVER (PARTITION BY route_id ORDER BY recorded_at) AS cluster_id
       FROM roughness_spikes
       WHERE recorded_at > NOW() - make_interval(days => $2::int)
         AND recorded_at <= NOW()
     )
     SELECT route_id, cluster_id,
            COUNT(*)::int AS sample_count,
            COUNT(DISTINCT vehicle_id)::int AS vehicle_count,
            MAX(recorded_at) AS last_updated_at
     FROM clustered
     GROUP BY route_id, cluster_id
     HAVING COUNT(DISTINCT vehicle_id) >= $3::int`,
    [epsDegrees, ROAD_QUALITY_WINDOW_DAYS, minVehicles],
  );
  return result.rows;
}

function start() {
  const run = () => expireHazards().catch(err => console.error('Hazard expiry failed:', err.message));
  run();
  timer = setInterval(run, HAZARD_EXPIRE_CHECK_MS);
  const prune = () => pruneRoughness().catch(err => console.error('Roughness prune failed:', err.message));
  prune();
  pruneTimer = setInterval(prune, 24 * 60 * 60 * 1000);
  pruneTimer.unref?.();
}

function stop() {
  if (timer) clearInterval(timer);
  if (pruneTimer) clearInterval(pruneTimer);
  timer = null;
  pruneTimer = null;
}

module.exports = {
  HAZARD_TYPES,
  HAZARD_LABELS,
  createHazard,
  confirmHazard,
  listHazards,
  expireHazards,
  ingestRoughness,
  getRoadQuality,
  getRoadQualityBySegment,
  pruneRoughness,
  spatialRoughnessClusters,
  hazardSmsMessage,
  gsm7,
  start,
  stop,
};
