process.env.DATABASE_URL ||= 'postgres://localhost/jxttap_test';

const test = require('node:test');
const assert = require('node:assert/strict');
const congestion = require('../src/services/congestion');
const network = require('../src/services/network');

test('moderate/severe congestion has separate raise and clear thresholds', () => {
  let result = congestion.nextCongestionState({ previousState: 'cleared', ratio: 0.54, quorumOrSustained: true });
  assert.deepEqual(result, { state: 'active', severity: 'moderate' });

  result = congestion.nextCongestionState({ previousState: 'active', previousSeverity: 'moderate', ratio: 0.6, quorumOrSustained: true });
  assert.equal(result.state, 'active');

  result = congestion.nextCongestionState({ previousState: 'active', previousSeverity: 'moderate', ratio: 0.69, quorumOrSustained: true });
  assert.equal(result.state, 'active');

  result = congestion.nextCongestionState({ previousState: 'active', previousSeverity: 'moderate', ratio: congestion.CLEAR_RATIO, quorumOrSustained: true });
  assert.equal(result.state, 'cleared');
});

test('hysteresis test: noisy ratio crossings do not flap', () => {
  let state = { state: 'active', severity: 'moderate' };
  const noisyRatios = [0.56, 0.53, 0.58, 0.52, 0.57, 0.54, 0.59, 0.53, 0.69, 0.56, 0.68];
  const states = [];
  for (const ratio of noisyRatios) {
    state = congestion.nextCongestionState({
      previousState: state.state,
      previousSeverity: state.severity,
      ratio,
      quorumOrSustained: true,
    });
    states.push(state.state);
  }
  assert.equal(states[0], 'active');
  assert.equal(states.slice(1).includes('cleared'), false);

  state = congestion.nextCongestionState({ ...state, ratio: 0.8, quorumOrSustained: true });
  assert.equal(state.state, 'cleared');
});

test('severity escalates, de-escalates, then clears', () => {
  let result = congestion.nextCongestionState({ previousState: 'active', previousSeverity: 'moderate', ratio: 0.3, quorumOrSustained: true });
  assert.equal(result.severity, 'severe');

  result = congestion.nextCongestionState({ previousState: 'active', previousSeverity: 'severe', ratio: 0.55, quorumOrSustained: true });
  assert.equal(result.severity, 'moderate');

  result = congestion.nextCongestionState({ previousState: 'active', previousSeverity: 'moderate', ratio: 0.7, quorumOrSustained: true });
  assert.equal(result.state, 'cleared');
});

test('quorum can be replaced by sustained slowdown', () => {
  const result = congestion.nextCongestionState({ previousState: 'cleared', ratio: 0.3, quorumOrSustained: true });
  assert.equal(result.state, 'active');
  const noQuorum = congestion.nextCongestionState({ previousState: 'cleared', ratio: 0.3, quorumOrSustained: false });
  assert.equal(noQuorum.state, 'cleared');
});

test('SMS is single-segment GSM-7 ASCII and includes delay + ETA', () => {
  const message = congestion.congestionSmsMessage({
    where: 'Bole-Megenagna',
    severity: 'severe',
    estimatedDelayMin: 12,
    nextStopEtaMin: 8,
  });
  assert.ok(message.length <= 160);
  assert.equal(/[^\x20-\x7E]/.test(message), false);
  assert.ok(message.includes('~12m delay'));
  assert.ok(message.includes('Next stop ETA +8m'));
  assert.ok(message.includes('Bole-Megenagna'));
  assert.equal(congestion.gsm7('Amharic አማርኛ — test'), 'Amharic   test');
});

test('stop geofence check finds pings inside a GTFS-style stop', () => {
  network.load();
  const route = network.getRoute('R1');
  assert.ok(route?.stops.length);
  const stop = route.stops[0];
  assert.equal(congestion.nearAnyStop('R1', stop.lat, stop.lng), true);
});

test('Ethio Telecom Direct adapter posts configured bulk SMS fields and reads provider id', async () => {
  const sms = require('../src/services/sms');
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };
  let captured = null;

  process.env.ETHIO_TELECOM_DIRECT_BASE_URL = 'https://ethio.example/bulk-sms';
  process.env.ETHIO_TELECOM_DIRECT_API_KEY = 'test-key';
  process.env.ETHIO_TELECOM_DIRECT_SENDER = 'JxtTap';
  process.env.ETHIO_TELECOM_DIRECT_RECIPIENT_FIELD = 'msisdn';
  process.env.ETHIO_TELECOM_DIRECT_MESSAGE_FIELD = 'text';
  global.fetch = async (url, options) => {
    captured = { url, options };
    return { ok: true, text: async () => JSON.stringify({ messageId: 'et-123' }) };
  };

  try {
    const message = 'JxtTap: Heavy traffic ahead (Bole-Megenagna), ~12m delay. Next stop ETA +8m.';
    const result = await sms.sendViaEthioTelecomDirect('+251911111111', message);
    assert.equal(result.providerMessageId, 'et-123');
    assert.equal(captured.url, 'https://ethio.example/bulk-sms');
    assert.equal(captured.options.method, 'POST');
    assert.equal(captured.options.headers.Authorization, 'Bearer test-key');
    assert.equal(captured.options.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(captured.options.body), {
      msisdn: '+251911111111',
      text: message,
      sender: 'JxtTap',
    });
    assert.ok(message.length <= 160);
    assert.equal(/[^\x20-\x7E]/.test(message), false);
  } finally {
    global.fetch = originalFetch;
    process.env = originalEnv;
  }
});

test('hazard SMS is GSM-7 ASCII, <=160 chars, type + severity + ahead location', () => {
  const hazards = require('../src/services/hazards');
  const message = hazards.hazardSmsMessage({
    type: 'broken_road',
    severity: 'moderate',
    where: 'Bole-Megenagna',
  });
  assert.ok(message.length <= 160);
  assert.equal(/[^\x20-\x7E]/.test(message), false);
  assert.ok(message.includes('Broken road ahead'));
  assert.ok(message.includes('Bole-Megenagna'));
  assert.ok(message.includes('moderate'));
});

test('road quality marks rough only after repeated spikes from multiple vehicles', async () => {
  const hazards = require('../src/services/hazards');
  const pool = require('../src/db');
  const originalQuery = pool.query;
  const segmentId = network.getSegments()[0].segmentId;
  pool.query = async () => ({
    rows: [{
      route_segment_id: segmentId,
      sample_count: 4,
      vehicle_count: 2,
      avg_intensity: 1.4,
      max_intensity: 2,
      last_updated_at: new Date().toISOString(),
    }],
  });
  try {
    const quality = (await hazards.getRoadQuality()).find(item => item.segmentId === segmentId);
    assert.equal(quality.road_quality, 'rough');
    assert.equal(typeof quality.road_quality_score, 'number');
    assert.equal(quality.road_quality_sample_count, 4);
    assert.equal(quality.vehicle_count, 2);
  } finally {
    pool.query = originalQuery;
  }
});

test('cleared congestion history records event duration', async () => {
  const pool = require('../src/db');
  const originalQuery = pool.query;
  const historyInserts = [];
  let livePings = [];
  network.load();

  const segment = network.getSegments()[0];
  const route = network.getRoute(segment.routeId);
  let point = null;
  for (let i = segment.startIdx; i <= segment.endIdx; i += 1) {
    const [lng, lat] = route.coordinates[i];
    if (
      network.locateSegment(segment.routeId, lat, lng)?.segmentId === segment.segmentId &&
      !congestion.nearAnyStop(segment.routeId, lat, lng)
    ) {
      point = { lat, lng };
      break;
    }
  }
  assert.ok(point);

  pool.query = async (sql, params = []) => {
    if (sql.includes('FROM location_pings') && sql.includes('make_interval(days')) return { rows: [] };
    if (sql.includes('FROM location_pings') && sql.includes('make_interval(mins')) return { rows: livePings };
    if (sql.includes('INSERT INTO alerts')) {
      return {
        rows: [{
          id: 1,
          kind: 'congestion',
          subtype: null,
          route_id: params[2],
          segment_id: params[3],
          lat: null,
          lng: null,
          message: params[7],
          created_at: new Date(),
        }],
      };
    }
    if (sql.includes('INSERT INTO segment_state_history')) {
      historyInserts.push({ sql, params });
      return { rows: [] };
    }
    if (sql.includes('FROM sms_messages')) return { rows: [] };
    if (sql.includes('FROM devices')) return { rows: [] };
    return { rows: [] };
  };

  try {
    await congestion.rebuildBaselines();
    livePings = ['BUS-A', 'BUS-B'].map(vehicleId => ({
      vehicle_id: vehicleId,
      route_id: segment.routeId,
      speed_kmh: 1,
      recorded_at: new Date().toISOString(),
      lat: point.lat,
      lng: point.lng,
    }));
    await congestion.recompute();
    await new Promise(resolve => setTimeout(resolve, 25));
    livePings = ['BUS-A', 'BUS-B'].map(vehicleId => ({
      vehicle_id: vehicleId,
      route_id: segment.routeId,
      speed_kmh: 30,
      recorded_at: new Date().toISOString(),
      lat: point.lat,
      lng: point.lng,
    }));
    await congestion.recompute();

    const cleared = historyInserts.find(item => item.params[2] === 'cleared');
    assert.ok(cleared);
    assert.ok(cleared.params[9] >= 20, `durationMs=${cleared.params[9]}`);
  } finally {
    pool.query = originalQuery;
  }
});
