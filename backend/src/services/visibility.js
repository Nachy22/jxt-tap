const network = require('./network');
const vehicles = require('./vehicles');
const occupancy = require('./occupancy');
const realtime = require('../realtime');
const { createAlert } = require('./alerts');
const { sendSmsAlertToRoute } = require('./sms');
const { gsm7 } = require('./hazards');

const PUBLIC_STALENESS_SEC = Number(process.env.PUBLIC_STALENESS_SEC || process.env.COMMUTER_STALENESS_SEC || 180);
const BUNCHING_THRESHOLD_SEC = Number(process.env.HEADWAY_BUNCHING_THRESHOLD_SEC || 180);
const GAP_THRESHOLD_SEC = Number(process.env.HEADWAY_GAP_THRESHOLD_SEC || 900);
const EVENT_COOLDOWN_MS = Number(process.env.HEADWAY_EVENT_COOLDOWN_MS || 10 * 60 * 1000);
const MIN_SPEED_KMH = Number(process.env.HEADWAY_MIN_SPEED_KMH || 5);

const OCCUPANCY_STATES = ['empty', 'seats', 'standing', 'full'];
const FORBIDDEN_PUBLIC_FIELDS = [
  'driverId',
  'driver_id',
  'driverName',
  'driver_name',
  'phone',
  'phoneNumber',
  'phone_number',
  'conductorPhone',
  'conductor_phone',
  'cardId',
  'card_id',
  'cardUid',
  'card_uid',
  'fare',
  'fareAmount',
  'fare_amount',
  'revenue',
  'earnings',
];

const eventState = new Map();

function num(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function ageSeconds(timestamp, now = Date.now()) {
  if (!timestamp) return null;
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.round((now - parsed) / 1000));
}

function safeOccupancyState(value) {
  return OCCUPANCY_STATES.includes(value) ? value : 'unknown';
}

function sanitizeOccupancy(occ, { stale = false } = {}) {
  return {
    state: safeOccupancyState(occ?.state || occ?.occupancy_state),
    estimated_load: Math.max(0, Math.round(num(occ?.estimated_load ?? occ?.estimatedLoad, 0))),
    source: occ?.source === 'manual' ? 'manual' : 'estimate',
    is_stale: Boolean(occ?.is_stale ?? stale),
  };
}

function sanitizePosition(vehicle) {
  const lat = num(vehicle?.lat);
  const lng = num(vehicle?.lng);
  if (lat === null || lng === null) return null;
  return { lat, lng };
}

function sanitizeVehicle(vehicle, extras = {}) {
  const updatedAt = vehicle?.lastSeen || vehicle?.updated_at || vehicle?.updatedAt || null;
  const ageSec = ageSeconds(updatedAt);
  const stale = ageSec === null || ageSec > PUBLIC_STALENESS_SEC;
  const output = {
    vehicle_id: String(vehicle?.vehicleId || vehicle?.vehicle_id || ''),
    route_id: String(vehicle?.routeId || vehicle?.route_id || ''),
    direction: ['forward', 'reverse'].includes(vehicle?.direction) ? vehicle.direction : 'unknown',
    position: sanitizePosition(vehicle),
    eta_minutes: extras.eta_minutes ?? null,
    occupancy: sanitizeOccupancy(extras.occupancy, { stale }),
    updated_at: updatedAt,
    age_sec: ageSec,
    ...extras.safeExtras,
  };
  return output;
}

function stripForbiddenFields(value) {
  if (Array.isArray(value)) return value.map(stripForbiddenFields);
  if (!value || typeof value !== 'object') return value;
  const output = {};
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_PUBLIC_FIELDS.includes(key)) continue;
    output[key] = stripForbiddenFields(child);
  }
  return output;
}

function metresBetweenLngLat(a, b) {
  const lat1 = a[1];
  const kx = Math.cos((lat1 * Math.PI) / 180);
  return Math.hypot((b[0] - a[0]) * kx, b[1] - a[1]) * 111_320;
}

function routeCumulativeDistances(route) {
  const coords = route?.coordinates || [];
  const distances = [0];
  for (let i = 1; i < coords.length; i += 1) {
    distances.push(distances[i - 1] + metresBetweenLngLat(coords[i - 1], coords[i]));
  }
  return distances;
}

function routeDistanceAtPos(route, pos) {
  const coords = route?.coordinates || [];
  if (coords.length < 2 || pos === null || !Number.isFinite(pos)) return null;
  const cumulative = routeCumulativeDistances(route);
  const clamped = Math.max(0, Math.min(coords.length - 1, pos));
  const idx = Math.min(Math.floor(clamped), coords.length - 2);
  const frac = clamped - idx;
  return cumulative[idx] + (cumulative[idx + 1] - cumulative[idx]) * frac;
}

function routeDistanceForStop(route, stop) {
  if (!route || !stop) return null;
  const pos = network.getRouteProgress(route.routeId, stop.lat, stop.lng);
  return routeDistanceAtPos(route, pos);
}

function targetStopIndex(route, stopSeqRaw) {
  const stops = route?.stops || [];
  if (stops.length === 0) return -1;
  if (stopSeqRaw === undefined || stopSeqRaw === null || stopSeqRaw === '') return 0;
  const asNumber = Number(stopSeqRaw);
  if (Number.isFinite(asNumber)) {
    const byOrder = stops.findIndex(stop => Number(stop.order) === asNumber);
    if (byOrder >= 0) return byOrder;
    const zeroBased = stops.findIndex((_, idx) => idx === asNumber || idx + 1 === asNumber);
    if (zeroBased >= 0) return zeroBased;
  }
  const byId = stops.findIndex(stop => stop.stopId === String(stopSeqRaw));
  if (byId >= 0) return byId;
  return Math.max(0, Math.min(stops.length - 1, Number.isFinite(asNumber) ? asNumber - 1 : 0));
}

function vehicleRouteDistance(vehicle, route) {
  const pos = network.getRouteProgress(vehicle.routeId, vehicle.lat, vehicle.lng);
  return routeDistanceAtPos(route, pos);
}

function vehicleDirection(vehicle) {
  return vehicle?.direction === 'reverse' ? 'reverse' : 'forward';
}

function speedMps(vehicle, route) {
  const reported = num(vehicle?.speedKmh, null);
  const kmh = reported !== null && reported >= MIN_SPEED_KMH
    ? reported
    : num(route?.normalSpeedKmh, 30);
  return Math.max(1, kmh / 3.6);
}

function etaMinutes(vehicle, route, targetIdx, direction = 'forward') {
  if (!route || targetIdx < 0) return null;
  const stop = route.stops[targetIdx];
  const currentDist = vehicleRouteDistance(vehicle, route);
  const stopDist = routeDistanceForStop(route, stop);
  if (currentDist === null || stopDist === null) return null;

  let remainingM = 0;
  if (direction === 'reverse') {
    remainingM = currentDist - stopDist;
  } else {
    remainingM = stopDist - currentDist;
  }
  if (remainingM < -5) return null;
  remainingM = Math.max(0, remainingM);
  return Math.max(0, Math.round((remainingM / speedMps(vehicle, route)) * 10) / 10);
}

function approachingStop(vehicle, route, targetIdx, direction) {
  if (!route || targetIdx < 0) return false;
  const currentDist = vehicleRouteDistance(vehicle, route);
  const stopDist = routeDistanceForStop(route, route.stops[targetIdx]);
  if (currentDist === null || stopDist === null) return false;
  return direction === 'reverse' ? currentDist >= stopDist - 5 : currentDist <= stopDist + 5;
}

function conductorSmsMessage(kind, ahead, behind, eventName = kind) {
  let body = '';
  if (eventName === 'cleared' || eventName === 'headway:cleared') body = 'JxtTap: Spacing recovered.';
  else   if (kind === 'bunching_ahead') {
    const gapMin = ahead?.gap_sec == null ? null : Math.max(0, Math.round(ahead.gap_sec / 60));
    const occ = (ahead?.occupancy?.state || 'unknown').replace(/_/g, ' ');
    body = `JxtTap: Bus ahead${gapMin == null ? '' : ` is ${gapMin} min away`} and ${occ}. Slow down.`;
  } else if (kind === 'gap_behind') {
    body = 'JxtTap: Large headway gap. Speed up only if safe.';
  } else body = 'JxtTap: Headway notice.';
  const safe = gsm7(body);
  return safe.length <= 160 ? safe : safe.slice(0, 157).trimEnd() + '...';
}

function publicVehiclesForRoute(routeId, { stopSeq = null, direction = 'forward' } = {}, occupancyRows = []) {
  const route = network.getRoute(routeId);
  if (!route) return { route_id: routeId, vehicles: [], stop_seq: stopSeq, direction };

  const occupancyByVehicle = new Map(occupancyRows.map(row => [row.vehicleId || row.vehicle_id, row]));
  const targetIdx = targetStopIndex(route, stopSeq);
  const dir = direction === 'reverse' ? 'reverse' : 'forward';

  const output = vehicles.getAllVehicles()
    .filter(vehicle => vehicle.routeId === routeId)
    .filter(vehicle => vehicleDirection(vehicle) === dir || vehicle.direction === 'unknown')
    .filter(vehicle => vehicleRouteDistance(vehicle, route) !== null)
    .filter(vehicle => stopSeq == null || approachingStop(vehicle, route, targetIdx, dir))
    .map(vehicle => sanitizeVehicle(vehicle, {
      eta_minutes: etaMinutes(vehicle, route, targetIdx, dir),
      occupancy: occupancyByVehicle.get(vehicle.vehicleId),
    }))
    .sort((a, b) => (a.eta_minutes ?? Infinity) - (b.eta_minutes ?? Infinity));

  return stripForbiddenFields({
    route_id: routeId,
    stop_seq: targetIdx >= 0 ? route.stops[targetIdx]?.order ?? targetIdx + 1 : null,
    stop_id: targetIdx >= 0 ? route.stops[targetIdx]?.stopId || null : null,
    direction: dir,
    vehicles: output,
  });
}

function neighborsForVehicle(vehicleId) {
  const vehicle = vehicles.getVehicle(vehicleId);
  if (!vehicle || !vehicle.routeId) return { ahead: null, behind: null, bunching_ahead: false, gap_behind: true, sms_preview: conductorSmsMessage('gap_behind') };
  const route = network.getRoute(vehicle.routeId);
  if (!route) return { ahead: null, behind: null, bunching_ahead: false, gap_behind: true, sms_preview: conductorSmsMessage('gap_behind') };

  const direction = vehicleDirection(vehicle);
  const currentDist = vehicleRouteDistance(vehicle, route);
  if (currentDist === null) return { ahead: null, behind: null, bunching_ahead: false, gap_behind: true, sms_preview: conductorSmsMessage('gap_behind') };

  const routeVehicles = vehicles.getAllVehicles()
    .filter(other => other.vehicleId !== vehicleId)
    .filter(other => other.routeId === vehicle.routeId)
    .filter(other => vehicleDirection(other) === direction || other.direction === 'unknown')
    .map(other => ({ vehicle: other, routeDistance: vehicleRouteDistance(other, route) }))
    .filter(item => item.routeDistance !== null);

  const speed = speedMps(vehicle, route);
  const makeNeighbor = (item, gapM) => {
    if (!item) return null;
    const gapSec = Math.max(0, Math.round((gapM / speed) * 10) / 10);
    return {
      ...sanitizeVehicle(item.vehicle),
      gap_sec: gapSec,
    };
  };

  let ahead = null;
  let behind = null;
  if (direction === 'reverse') {
    const aheadCandidates = routeVehicles
      .filter(item => item.routeDistance < currentDist - 0.5)
      .sort((a, b) => b.routeDistance - a.routeDistance);
    const behindCandidates = routeVehicles
      .filter(item => item.routeDistance > currentDist + 0.5)
      .sort((a, b) => a.routeDistance - b.routeDistance);
    if (aheadCandidates[0]) ahead = makeNeighbor(aheadCandidates[0], currentDist - aheadCandidates[0].routeDistance);
    if (behindCandidates[0]) behind = makeNeighbor(behindCandidates[0], behindCandidates[0].routeDistance - currentDist);
  } else {
    const aheadCandidates = routeVehicles
      .filter(item => item.routeDistance > currentDist + 0.5)
      .sort((a, b) => a.routeDistance - b.routeDistance);
    const behindCandidates = routeVehicles
      .filter(item => item.routeDistance < currentDist - 0.5)
      .sort((a, b) => b.routeDistance - a.routeDistance);
    if (aheadCandidates[0]) ahead = makeNeighbor(aheadCandidates[0], aheadCandidates[0].routeDistance - currentDist);
    if (behindCandidates[0]) behind = makeNeighbor(behindCandidates[0], currentDist - behindCandidates[0].routeDistance);
  }

  const bunchingAhead = Boolean(ahead && ahead.gap_sec <= BUNCHING_THRESHOLD_SEC);
  const gapBehind = !behind || (behind.gap_sec ?? Infinity) >= GAP_THRESHOLD_SEC;
  const smsPreview = bunchingAhead
    ? conductorSmsMessage('bunching_ahead', ahead, behind)
    : conductorSmsMessage('gap_behind', ahead, behind);

  return stripForbiddenFields({
    vehicle_id: String(vehicleId),
    route_id: vehicle.routeId,
    direction,
    ahead,
    behind,
    gap_sec_ahead: ahead?.gap_sec ?? null,
    gap_sec_behind: behind?.gap_sec ?? null,
    bunching_ahead: bunchingAhead,
    gap_behind: gapBehind,
    sms_preview: smsPreview,
    updated_at: vehicle.lastSeen || null,
    age_sec: ageSeconds(vehicle.lastSeen),
  });
}

async function enrichNeighbors(vehicleId, neighbors, occupancyRows = []) {
  const occupancyByVehicle = new Map(occupancyRows.map(row => [row.vehicleId || row.vehicle_id, row]));
  const enrich = item => {
    if (!item) return null;
    return { ...item, occupancy: sanitizeOccupancy(occupancyByVehicle.get(item.vehicle_id)) };
  };
  return stripForbiddenFields({
    ...neighbors,
    ahead: enrich(neighbors.ahead),
    behind: enrich(neighbors.behind),
  });
}

async function dispatchConductorNotice(vehicleId, eventName, payload) {
  const vehicle = vehicles.getVehicle(vehicleId);
  if (!vehicle?.routeId) return;
  const message = conductorSmsMessage(eventName === 'cleared' ? 'gap_behind' : eventName, payload.ahead, payload.behind, eventName === 'cleared' ? 'cleared' : eventName);
  realtime.toRouteDrivers(vehicle.routeId, 'headway:notice', { ...payload, vehicle_id: vehicleId, event: eventName, sms_preview: message });

  if (!vehicles.isShiftActive(vehicleId)) return;
  try {
    const alert = await createAlert({
      kind: 'incident',
      subtype: eventName === 'cleared' ? 'headway_cleared' : `headway_${eventName}`,
      routeId: vehicle.routeId,
      message: eventName === 'cleared' ? 'Headway spacing recovered' : payload.sms_preview || message,
      smsMessage: eventName === 'cleared' ? 'JxtTap: Spacing recovered.' : message,
      deliverSms: false,
    });
    const alertId = Number(String(alert.alertId || '').replace(/\D/g, '')) || null;
    await sendSmsAlertToRoute(vehicle.routeId, {
      ...alert,
      id: alertId,
      smsMessage: eventName === 'cleared' ? 'JxtTap: Spacing recovered.' : message,
    }, {
      uniquePerEvent: true,
      recipientFilter: recipient => recipient.vehicle_id === vehicleId && vehicles.isShiftActive(recipient.vehicle_id),
    });
  } catch (err) {
    console.error('Failed to dispatch headway SMS:', err);
  }
}

async function evaluateHeadwayEvents(vehicleId, occupancyRows = []) {
  const neighbors = await enrichNeighbors(vehicleId, neighborsForVehicle(vehicleId), occupancyRows);
  const events = ['bunching_ahead', 'gap_behind'];
  const now = Date.now();

  for (const eventName of events) {
    const key = `${vehicleId}:${eventName}`;
    const active = neighbors[eventName] === true;
    const prev = eventState.get(key) || { active: false, lastSentAt: 0 };
    const cooledDown = now - (prev.lastSentAt || 0) >= EVENT_COOLDOWN_MS;
    eventState.set(key, { ...prev, active });

    if (active && !prev.active && cooledDown) {
      await dispatchConductorNotice(vehicleId, eventName, neighbors);
      eventState.set(key, { active: true, lastSentAt: now });
    } else if (active && prev.active && cooledDown) {
      await dispatchConductorNotice(vehicleId, eventName, neighbors);
      eventState.set(key, { active: true, lastSentAt: now });
    } else if (!active && prev.active) {
      await dispatchConductorNotice(vehicleId, 'cleared', { ...neighbors, event: eventName });
      eventState.set(key, { active: false, lastSentAt: prev.lastSentAt || 0 });
    }
  }

  return neighbors;
}

let timer = null;
let evaluating = false;

async function evaluateAllHeadways() {
  if (evaluating) return;
  evaluating = true;
  try {
    const occupancyRows = await occupancy.getAllOccupancy();
    const vehicleIds = vehicles.getAllVehicles().map(vehicle => vehicle.vehicleId).filter(Boolean);
    for (const vehicleId of vehicleIds) await evaluateHeadwayEvents(vehicleId, occupancyRows);
  } catch (err) {
    console.error('Headway evaluation failed:', err.message);
  } finally {
    evaluating = false;
  }
}

function start(intervalMs = Number(process.env.HEADWAY_EVALUATE_MS || 15_000)) {
  const run = () => { evaluateAllHeadways().catch(() => {}); };
  run();
  timer = setInterval(run, intervalMs);
  return timer;
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  PUBLIC_STALENESS_SEC,
  BUNCHING_THRESHOLD_SEC,
  GAP_THRESHOLD_SEC,
  EVENT_COOLDOWN_MS,
  sanitizeVehicle,
  sanitizeOccupancy,
  stripForbiddenFields,
  publicVehiclesForRoute,
  neighborsForVehicle,
  enrichNeighbors,
  evaluateHeadwayEvents,
  evaluateAllHeadways,
  conductorSmsMessage,
  start,
  stop,
  ageSeconds,
  FORBIDDEN_PUBLIC_FIELDS,
};
