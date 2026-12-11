const fs = require('fs');
const { randomUUID } = require('crypto');

function parseArgs(argv) {
  const opts = { baseUrl: 'http://localhost:3000', speedFactor: 1 };
  const input = argv[0];
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === '--url') opts.baseUrl = argv[++i];
    else if (argv[i] === '--speed') opts.speedFactor = Number(argv[++i]) || 1;
  }
  return { ...opts, input };
}

async function postJson(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`POST ${url} failed (${res.status}): ${await res.text()}`);
  return res.json();
}

function timestampOf(item) {
  return item.timestamp || item.recorded_at || item.recordedAt || new Date().toISOString();
}

async function replay() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.input) throw new Error('Usage: node replay.js recording.json [--url http://localhost:3000] [--speed 4]');

  const recording = JSON.parse(fs.readFileSync(opts.input, 'utf8'));
  const rawPings = recording.pings || (Array.isArray(recording) ? recording : []);
  if (rawPings.length === 0) throw new Error('No pings found in recording');

  const base = opts.baseUrl.replace(/\/$/, '');
  const vehicleIds = [...new Set(rawPings.map(p => p.vehicleId || p.vehicle_id).filter(Boolean))];
  for (const vehicleId of vehicleIds) {
    await postJson(`${base}/api/v1/vehicles/${encodeURIComponent(vehicleId)}/shift`, { active: true });
  }

  const pings = rawPings
    .map(p => ({ ...p, source: 'sim' }))
    .sort((a, b) => Date.parse(timestampOf(a)) - Date.parse(timestampOf(b)));

  const originalStartMs = Date.parse(timestampOf(pings[0]));
  const replayStartMs = Date.now();

  try {
    for (let i = 0; i < pings.length; i += 1) {
      const originalMs = Date.parse(timestampOf(pings[i]));
      const scheduledMs = replayStartMs + ((originalMs - originalStartMs) / opts.speedFactor);
      const sleepMs = scheduledMs - Date.now();
      if (sleepMs > 0) await new Promise(resolve => setTimeout(resolve, sleepMs));

      const replayAt = new Date(scheduledMs).toISOString();
      const ping = {
        ...pings[i],
        ping_id: randomUUID(),
        vehicleId: pings[i].vehicleId || pings[i].vehicle_id,
        routeId: pings[i].routeId || pings[i].route_id,
        speedKmh: pings[i].speedKmh ?? pings[i].speed_kmh ?? pings[i].speed,
        timestamp: replayAt,
      };
      delete ping.recorded_at;
      await postJson(`${base}/api/v1/pings`, { pings: [ping] });
    }
  } finally {
    for (const vehicleId of vehicleIds) {
      await postJson(`${base}/api/v1/vehicles/${encodeURIComponent(vehicleId)}/shift`, { active: false }).catch(() => {});
    }
  }
}

replay().catch(err => {
  console.error(err.message);
  process.exit(1);
});
