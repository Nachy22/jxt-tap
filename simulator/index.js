/**
 * JxtTap 2.0 Minibus Simulator
 *
 * Reads data/routes.geojson and simulates minibuses moving along routes,
 * sending batched GPS pings (/api/v1/pings) and trip events (/api/v1/events)
 * conforming to API_CONTRACT.md.
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const INCIDENT_SUBTYPES = ['accident', 'jam', 'roadblock', 'police_check'];
const BUSES_PER_ROUTE = 5;
const SLOWDOWN_AFTER_MS = Number(process.env.SIM_SLOWDOWN_MS || 60000);
const INCIDENT_AT_MS = Number(process.env.SIM_INCIDENT_AT_MS || 60000);
const INCIDENT_COOLDOWN_MS = 180000; // at least 3 minutes between random incidents
const RARE_INCIDENT_CHANCE_PER_TICK = 0.005;

function parseArgs(argv) {
  const opts = {
    baseUrl: process.env.BASE_URL || 'http://localhost:3000',
    intervalMs: Number(process.env.SIM_INTERVAL_MS || 5000),
    dryRun: false,
    once: false,
    routesPath: path.resolve(__dirname, '..', 'data', 'routes.geojson'),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--once') opts.once = true;
    else if (arg === '--url' && argv[i + 1]) opts.baseUrl = argv[++i];
    else if (arg === '--interval' && argv[i + 1]) opts.intervalMs = Number(argv[++i]);
    else if (arg === '--routes' && argv[i + 1]) opts.routesPath = path.resolve(argv[++i]);
  }
  return opts;
}

function loadRoutes(routesPath) {
  const raw = fs.readFileSync(routesPath, 'utf8');
  const geojson = JSON.parse(raw);
  const routesById = new Map();

  for (const feature of geojson.features || []) {
    const props = feature.properties || {};
    if (props.kind === 'route' && feature.geometry?.type === 'LineString') {
      routesById.set(props.routeId, {
        routeId: props.routeId,
        name: props.name,
        normalSpeedKmh: props.normalSpeedKmh || 30,
        coordinates: feature.geometry.coordinates, // [lng, lat]
        stops: [],
      });
    }
  }

  for (const feature of geojson.features || []) {
    const props = feature.properties || {};
    if (props.kind === 'stop' && feature.geometry?.type === 'Point') {
      const route = routesById.get(props.routeId);
      if (route) {
        route.stops.push({
          stopId: props.stopId,
          name: props.name,
          order: props.order,
          lng: feature.geometry.coordinates[0],
          lat: feature.geometry.coordinates[1],
        });
      }
    }
  }

  for (const route of routesById.values()) {
    route.stops.sort((a, b) => a.order - b.order);
  }

  return Array.from(routesById.values());
}

function haversineKm([lng1, lat1], [lng2, lat2]) {
  const toRad = d => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function interpolatePosition(coords, progress) {
  if (coords.length === 0) return { lat: 0, lng: 0 };
  if (coords.length === 1) return { lng: coords[0][0], lat: coords[0][1] };

  const clamped = Math.max(0, Math.min(1, progress));
  const scaled = clamped * (coords.length - 1);
  const idx = Math.min(Math.floor(scaled), coords.length - 2);
  const frac = scaled - idx;

  const [lng1, lat1] = coords[idx];
  const [lng2, lat2] = coords[idx + 1];
  return {
    lng: Number((lng1 + (lng2 - lng1) * frac).toFixed(6)),
    lat: Number((lat1 + (lat2 - lat1) * frac).toFixed(6)),
  };
}

function nearestStop(route, lat, lng, thresholdKm = 0.25) {
  let best = null;
  let bestDist = Infinity;
  for (const stop of route.stops) {
    const d = haversineKm([lng, lat], [stop.lng, stop.lat]);
    if (d < bestDist) {
      bestDist = d;
      best = stop;
    }
  }
  return bestDist <= thresholdKm ? best : null;
}

function createFleet(routes, busesPerRoute = BUSES_PER_ROUTE) {
  const fleet = [];
  let busNum = 1;

  for (const route of routes) {
    for (let i = 0; i < busesPerRoute; i += 1) {
      const vehicleId = `BUS-${String(busNum++).padStart(2, '0')}`;
      fleet.push({
        vehicleId,
        route,
        progress: (i / busesPerRoute) * 0.85,
        direction: i % 2 === 0 ? 1 : -1,
        isFull: false,
        lastStopId: null,
        congestionBias: 0.9 + (i % 3) * 0.05,
      });
    }
  }
  return fleet;
}

function stepFleet(fleet, intervalMs, elapsedMs = 0, simState = {}) {
  const now = new Date().toISOString();
  const pings = [];
  const events = [];
  const isSlowdownPhase = elapsedMs >= SLOWDOWN_AFTER_MS;

  for (const bus of fleet) {
    const { route } = bus;
    // Start traffic normal across all routes; after SLOWDOWN_AFTER_MS, slow down the second half
    const inSlowZone = isSlowdownPhase && bus.progress > 0.45;
    const speedFactor = inSlowZone
      ? 0.12 + Math.random() * 0.15
      : bus.congestionBias * (0.9 + Math.random() * 0.2);
    const speedKmh = Number((route.normalSpeedKmh * speedFactor).toFixed(1));

    // Advance progress proportionally to speed and interval
    const routeApproxKm = 7.5;
    const deltaProgress = ((speedKmh * (intervalMs / 3600000)) / routeApproxKm) * bus.direction;
    bus.progress += deltaProgress;
    if (bus.progress >= 1) {
      bus.progress = 1;
      bus.direction = -1;
    } else if (bus.progress <= 0) {
      bus.progress = 0;
      bus.direction = 1;
    }

    const { lat, lng } = interpolatePosition(route.coordinates, bus.progress);

    pings.push({
      ping_id: randomUUID(),
      vehicleId: bus.vehicleId,
      routeId: route.routeId,
      lat,
      lng,
      speedKmh,
      timestamp: now,
      source: 'sim',
    });

    const stop = nearestStop(route, lat, lng);
    if (stop && stop.stopId !== bus.lastStopId) {
      bus.lastStopId = stop.stopId;

      const stopIdx = route.stops.findIndex(s => s.stopId === stop.stopId);
      const alightStop = route.stops[Math.min(stopIdx + 1, route.stops.length - 1)];

      // Simulate 1-3 boardings at each stop
      const boardings = 1 + Math.floor(Math.random() * 3);
      for (let b = 0; b < boardings; b += 1) {
        const isCash = Math.random() < 0.22;
        events.push({
          vehicleId: bus.vehicleId,
          routeId: route.routeId,
          type: isCash ? 'cash_fare' : 'tap',
          subtype: null,
          stopId: stop.stopId,
          alightStopId: alightStop?.stopId || null,
          toStopId: alightStop?.stopId || null,
          lat,
          lng,
          timestamp: now,
          source: 'sim',
        });
      }

      // Occasional full / seats_available transition at stops
      if (!bus.isFull && Math.random() < 0.25) {
        bus.isFull = true;
        events.push({
          vehicleId: bus.vehicleId,
          routeId: route.routeId,
          type: 'full',
          subtype: null,
          stopId: stop.stopId,
          lat,
          lng,
          timestamp: now,
          source: 'sim',
        });
      } else if (bus.isFull && Math.random() < 0.4) {
        bus.isFull = false;
        events.push({
          vehicleId: bus.vehicleId,
          routeId: route.routeId,
          type: 'seats_available',
          subtype: null,
          stopId: stop.stopId,
          lat,
          lng,
          timestamp: now,
          source: 'sim',
        });
      }
    }
  }

  // Trigger one scheduled incident at a set time, then keep random incidents very rare
  const canTriggerScheduled =
    !simState.scheduledIncidentSent && elapsedMs >= INCIDENT_AT_MS && fleet.length > 0;
  const canTriggerRare =
    simState.scheduledIncidentSent &&
    elapsedMs - (simState.lastIncidentAtMs ?? -Infinity) >= INCIDENT_COOLDOWN_MS &&
    Math.random() < RARE_INCIDENT_CHANCE_PER_TICK &&
    fleet.length > 0;

  if (canTriggerScheduled || canTriggerRare) {
    const bus = canTriggerScheduled
      ? fleet.find(b => b.progress > 0.45) || fleet[0]
      : fleet[Math.floor(Math.random() * fleet.length)];
    const { lat, lng } = interpolatePosition(bus.route.coordinates, bus.progress);
    const subtype = canTriggerScheduled
      ? 'jam'
      : INCIDENT_SUBTYPES[Math.floor(Math.random() * INCIDENT_SUBTYPES.length)];

    events.push({
      vehicleId: bus.vehicleId,
      routeId: bus.route.routeId,
      type: 'incident',
      subtype,
      stopId: null,
      lat,
      lng,
      timestamp: now,
      source: 'sim',
    });

    if (canTriggerScheduled) simState.scheduledIncidentSent = true;
    simState.lastIncidentAtMs = elapsedMs;
  }

  return { pings, events };
}

async function postJson(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`POST ${url} failed (${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

async function runTick(opts, fleet, startTimeMs, simState) {
  const elapsedMs = Date.now() - startTimeMs;
  const { pings, events } = stepFleet(fleet, opts.intervalMs, elapsedMs, simState);

  if (opts.dryRun) {
    console.log(`[dry-run] ${new Date().toISOString()} | pings=${pings.length}, events=${events.length}`);
    console.log(JSON.stringify({ pings: pings.slice(0, 2), events: events.slice(0, 2) }, null, 2));
    return;
  }

  const base = opts.baseUrl.replace(/\/$/, '');
  try {
    const pingRes = await postJson(`${base}/api/v1/pings`, { pings });
    let eventAccepted = 0;
    if (events.length > 0) {
      const evRes = await postJson(`${base}/api/v1/events`, { events });
      eventAccepted = evRes.accepted || events.length;
    }
    console.log(
      `[sim] ${new Date().toISOString()} | sent pings=${pingRes.accepted}, events=${eventAccepted}`,
    );
  } catch (err) {
    console.error(`[sim] error: ${err.message}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const routes = loadRoutes(opts.routesPath);
  if (routes.length === 0) {
    throw new Error(`No routes found in ${opts.routesPath}`);
  }
  const fleet = createFleet(routes);
  const startTimeMs = Date.now();
  const simState = {
    scheduledIncidentSent: false,
    lastIncidentAtMs: -Infinity,
  };
  console.log(
    `Loaded ${routes.length} routes and ${fleet.length} simulated buses. Target: ${opts.baseUrl} (interval=${opts.intervalMs}ms, dryRun=${opts.dryRun})`,
  );

  const base = opts.baseUrl.replace(/\/$/, '');
  if (!opts.dryRun) {
    await Promise.all(
      fleet.map(bus => postJson(`${base}/api/v1/vehicles/${encodeURIComponent(bus.vehicleId)}/shift`, { active: true })),
    );
  }

  await runTick(opts, fleet, startTimeMs, simState);
  if (opts.once) {
    if (!opts.dryRun) {
      await Promise.all(
        fleet.map(bus => postJson(`${base}/api/v1/vehicles/${encodeURIComponent(bus.vehicleId)}/shift`, { active: false })),
      );
    }
    return;
  }

  setInterval(() => {
    runTick(opts, fleet, startTimeMs, simState);
  }, opts.intervalMs);

  const stopShifts = () => {
    if (opts.dryRun) return;
    Promise.all(
      fleet.map(bus => postJson(`${base}/api/v1/vehicles/${encodeURIComponent(bus.vehicleId)}/shift`, { active: false })),
    ).finally(() => process.exit(0));
  };
  process.once('SIGINT', stopShifts);
  process.once('SIGTERM', stopShifts);
}

if (require.main === module) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { loadRoutes, createFleet, stepFleet, parseArgs };
