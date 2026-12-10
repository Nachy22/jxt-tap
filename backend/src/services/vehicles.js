// JxtTap 2.0: last known position and full/seats status of each bus, kept in memory
// so live updates can be pushed instantly. GET /api/v1/vehicles reads the database instead.
const realtime = require('../realtime');

const positions = new Map(); // vehicleId -> vehicle object (API_CONTRACT.md 5.3)
const statuses = new Map(); // vehicleId -> 'full' | 'seats_available'
const shifts = new Map(); // vehicleId -> true while Start Trip active
const { locateSegment, getRouteProgress } = require('./network');

function push(vehicleId) {
  const v = positions.get(vehicleId);
  if (v) realtime.toDashboards('vehicle:position', v);
}

function updatePosition(ping) {
  const current = positions.get(ping.vehicleId);
  if (current && Date.parse(current.lastSeen) > Date.parse(ping.timestamp)) return;
  let currentSegmentId = null;
  try {
    currentSegmentId = locateSegment(
      ping.routeId,
      ping.lat,
      ping.lng,
    )?.segmentId || null;
  } catch {
    currentSegmentId = null;
  }

  let routeProgress = null;
  try {
    routeProgress = getRouteProgress(ping.routeId, ping.lat, ping.lng);
  } catch {
    routeProgress = null;
  }

  let direction = current?.direction || 'unknown';
  if (typeof routeProgress === 'number' && typeof current?.routeProgress === 'number') {
    const delta = routeProgress - current.routeProgress;
    if (delta > 0.02) direction = 'forward';
    else if (delta < -0.02) direction = 'reverse';
  } else if (ping.heading === 0) {
    direction = current?.direction || 'unknown';
  }

  positions.set(ping.vehicleId, {
    vehicleId: ping.vehicleId,
    routeId: ping.routeId,
    lat: ping.lat,
    lng: ping.lng,
    speedKmh: typeof ping.speedKmh === 'number' ? ping.speedKmh : null,
    heading: typeof ping.heading === 'number' ? ping.heading : null,
    accuracy: typeof ping.accuracy === 'number' ? ping.accuracy : null,
    currentSegmentId,
    routeProgress,
    direction,
    lastStopId: current?.lastStopId || null,
    status: statuses.get(ping.vehicleId) || 'seats_available',
    lastSeen: ping.timestamp,
    source: ping.source === 'sim' ? 'sim' : 'device',
  });
  push(ping.vehicleId);
}

function updateLastStop(vehicleId, routeId, stopId) {
  if (!vehicleId || !stopId) return;
  const current = positions.get(vehicleId);
  const vehicle = current || {
    vehicleId,
    routeId,
    lat: null,
    lng: null,
    currentSegmentId: null,
    status: statuses.get(vehicleId) || 'seats_available',
  };
  vehicle.routeId = vehicle.routeId || routeId;
  vehicle.lastStopId = stopId;
  positions.set(vehicleId, vehicle);
}

function updateStatus(vehicleId, status) {
  statuses.set(vehicleId, status);
  const v = positions.get(vehicleId);
  if (v && v.status !== status) {
    v.status = status;
    push(vehicleId);
  }
}

function setShift(vehicleId, active) {
  if (!vehicleId) return;
  if (active) shifts.set(vehicleId, true);
  else shifts.delete(vehicleId);
}

function isShiftActive(vehicleId) {
  return shifts.get(vehicleId) === true;
}

function getVehicle(vehicleId) {
  return positions.get(vehicleId) || null;
}

function getAllVehicles() {
  return Array.from(positions.values());
}

function isAhead(vehicleId, targetSegmentId) {
  const vehicle = getVehicle(vehicleId);
  if (!vehicle || !targetSegmentId) return false;
  const route = require('./network').getRoute(vehicle.routeId);
  const segments = route?.segments || [];
  const targetIdx = segments.findIndex(s => s.segmentId === targetSegmentId);
  if (targetIdx < 0) return false;

  let currentIdx = -1;
  const current = locateSegment(vehicle.routeId, vehicle.lat, vehicle.lng);
  if (current) currentIdx = segments.findIndex(s => s.segmentId === current.segmentId);
  if (currentIdx < 0 && vehicle.currentSegmentId) currentIdx = segments.findIndex(s => s.segmentId === vehicle.currentSegmentId);
  if (currentIdx < 0 && vehicle.lastStopId) currentIdx = segments.findIndex(s => s.fromStop.stopId === vehicle.lastStopId);
  if (currentIdx < 0) return false;
  if (currentIdx > targetIdx) return false;

  if (typeof vehicle.heading === 'number') {
    const target = segments[targetIdx];
    const kx = Math.cos((target.fromStop.lat * Math.PI) / 180);
    const bearing = Math.atan2(
      (target.toStop.lng - target.fromStop.lng) * kx,
      target.toStop.lat - target.fromStop.lat,
    ) * 180 / Math.PI;
    const heading = (vehicle.heading + 360) % 360;
    const targetBearing = (((bearing + 360) % 360) + 360) % 360;
    let diff = Math.abs(heading - targetBearing);
    if (diff > 180) diff = 360 - diff;
    if (diff > 90) return false;
  }
  return true;
}

module.exports = {
  updatePosition,
  updateLastStop,
  updateStatus,
  setShift,
  isShiftActive,
  getVehicle,
  getAllVehicles,
  isAhead,
};
