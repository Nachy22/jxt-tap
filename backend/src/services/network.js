// JxtTap 2.0: the route network, loaded from data/routes.geojson (shared with the
// simulator and dashboard). Works out which stop-to-stop segment a GPS point is on.
const fs = require('fs');
const path = require('path');

const ROUTES_PATH =
  process.env.ROUTES_GEOJSON_PATH ||
  path.resolve(__dirname, '..', '..', '..', 'data', 'routes.geojson');

// GPS points further than this from their route are ignored (e.g. a bus on a detour)
const MAX_OFF_ROUTE_METRES = 300;
const METRES_PER_DEGREE = 111320;

let geojson = null;
const routes = new Map(); // routeId -> { routeId, name, normalSpeedKmh, coordinates, stops, segments }
const segmentsById = new Map(); // segmentId -> segment
const stopsById = new Map(); // stopId -> stop

const pad = n => String(n).padStart(2, '0');

// Same rule as the dashboard: a stop sits at the route point closest to it
function closestCoordIndex(coords, [lng, lat]) {
  let bestIdx = 0;
  let bestDist = Infinity;
  coords.forEach(([cLng, cLat], idx) => {
    const d = (cLng - lng) ** 2 + (cLat - lat) ** 2;
    if (d < bestDist) {
      bestDist = d;
      bestIdx = idx;
    }
  });
  return bestIdx;
}

function load() {
  geojson = JSON.parse(fs.readFileSync(ROUTES_PATH, 'utf8'));
  routes.clear();
  segmentsById.clear();
  stopsById.clear();

  for (const f of geojson.features || []) {
    const p = f.properties || {};
    if (p.kind === 'route' && f.geometry?.type === 'LineString') {
      routes.set(p.routeId, {
        routeId: p.routeId,
        name: p.name,
        normalSpeedKmh: p.normalSpeedKmh || 30,
        coordinates: f.geometry.coordinates, // [lng, lat]
        stops: [],
        segments: [],
      });
    }
  }

  for (const f of geojson.features || []) {
    const p = f.properties || {};
    if (p.kind === 'stop' && f.geometry?.type === 'Point' && routes.has(p.routeId)) {
      const stop = {
        stopId: p.stopId,
        routeId: p.routeId,
        name: p.name,
        order: p.order,
        lng: f.geometry.coordinates[0],
        lat: f.geometry.coordinates[1],
      };
      routes.get(p.routeId).stops.push(stop);
      stopsById.set(stop.stopId, stop);
    }
  }

  for (const route of routes.values()) {
    route.stops.sort((a, b) => a.order - b.order);
    for (let i = 0; i < route.stops.length - 1; i += 1) {
      const from = route.stops[i];
      const to = route.stops[i + 1];
      const idxA = closestCoordIndex(route.coordinates, [from.lng, from.lat]);
      const idxB = closestCoordIndex(route.coordinates, [to.lng, to.lat]);
      const segment = {
        segmentId: `${route.routeId}-S${pad(from.order)}-S${pad(to.order)}`,
        routeId: route.routeId,
        fromStop: from,
        toStop: to,
        startIdx: Math.min(idxA, idxB),
        endIdx: Math.max(idxA, idxB),
        normalSpeedKmh: route.normalSpeedKmh,
      };
      route.segments.push(segment);
      segmentsById.set(segment.segmentId, segment);
    }
  }

  console.log(
    `Route network loaded: ${routes.size} routes, ${segmentsById.size} segments (${ROUTES_PATH})`,
  );
}

// Position of a GPS point along its route, as a fractional route-point index,
// plus its distance from the route in metres
function positionOnRoute(route, lat, lng) {
  const coords = route.coordinates;
  const kx = Math.cos((lat * Math.PI) / 180); // shrink longitude to match latitude scale
  let best = { pos: 0, distM: Infinity };

  for (let i = 0; i < coords.length - 1; i += 1) {
    const ax = coords[i][0] * kx;
    const ay = coords[i][1];
    const bx = coords[i + 1][0] * kx;
    const by = coords[i + 1][1];
    const px = lng * kx;
    const py = lat;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    const distM = Math.hypot(px - (ax + t * dx), py - (ay + t * dy)) * METRES_PER_DEGREE;
    if (distM < best.distM) best = { pos: i + t, distM };
  }
  return best;
}

function getRouteProgress(routeId, lat, lng) {
  const route = routes.get(routeId);
  if (!route || route.coordinates.length < 2) return null;
  const { pos, distM } = positionOnRoute(route, lat, lng);
  if (distM > MAX_OFF_ROUTE_METRES) return null;
  return pos;
}

// Returns the segment a GPS point is on, or null if it is off the route
function locateSegment(routeId, lat, lng) {
  const route = routes.get(routeId);
  if (!route || route.coordinates.length < 2) return null;

  const { pos, distM } = positionOnRoute(route, lat, lng);
  if (distM > MAX_OFF_ROUTE_METRES) return null;

  return (
    route.segments.find(s => s.endIdx > s.startIdx && pos >= s.startIdx && pos <= s.endIdx) ||
    null
  );
}

module.exports = {
  load,
  getGeoJson: () => geojson,
  getRoute: routeId => routes.get(routeId),
  getRoutes: () => Array.from(routes.values()),
  getSegments: () => Array.from(segmentsById.values()),
  getSegment: segmentId => segmentsById.get(segmentId),
  getStop: stopId => stopsById.get(stopId),
  locateSegment,
  getRouteProgress,
};
