// JxtTap 2.0: last known position and full/seats status of each bus, kept in memory
// so live updates can be pushed instantly. GET /api/v1/vehicles reads the database instead.
const realtime = require('../realtime');

const positions = new Map(); // vehicleId -> vehicle object (API_CONTRACT.md 5.3)
const statuses = new Map(); // vehicleId -> 'full' | 'seats_available'

function push(vehicleId) {
  const v = positions.get(vehicleId);
  if (v) realtime.toDashboards('vehicle:position', v);
}

function updatePosition(ping) {
  const current = positions.get(ping.vehicleId);
  // Ignore stale or duplicate pings (offline syncs can arrive out of order).
  if (current && Date.parse(current.lastSeen) > Date.parse(ping.timestamp)) return;
  positions.set(ping.vehicleId, {
    vehicleId: ping.vehicleId,
    routeId: ping.routeId,
    lat: ping.lat,
    lng: ping.lng,
    speedKmh: typeof ping.speedKmh === 'number' ? ping.speedKmh : null,
    status: statuses.get(ping.vehicleId) || 'seats_available',
    lastSeen: ping.timestamp,
    source: ping.source === 'sim' ? 'sim' : 'device',
  });
  push(ping.vehicleId);
}

function updateStatus(vehicleId, status) {
  statuses.set(vehicleId, status);
  const v = positions.get(vehicleId);
  if (v && v.status !== status) {
    v.status = status;
    push(vehicleId);
  }
}

module.exports = { updatePosition, updateStatus };
